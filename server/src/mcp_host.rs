//! The headless editors behind the MCP endpoint.
//!
//! Reading a design as components and nets, checking it and changing it is done by the web
//! editor's own modules (web/domains/pcb/ai, the schematic and board tools, the autorouter): TypeScript
//! that works on a parsed document.  This server never parses a KiCad file, so for MCP it
//! runs those modules in Node (web/domains/pcb/mcp/host.ts, built into static/dist/mcp-host.js and
//! embedded here): one process per person using the endpoint, started on their first tool
//! call and gone after a quarter of an hour of silence.  A process holds the documents the
//! person's calls touched, joined over the collaboration socket like any editor, and takes
//! one call at a time.
//!
//! One process per person, not one for everybody: a call can be an autoroute that computes
//! for minutes, and it must not hold up anyone else's.

use std::collections::HashMap;
use std::path::PathBuf;
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use serde_json::Value;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, ChildStdin, Command};
use tokio::sync::oneshot;

const HOST_JS: &str = include_str!("../static/dist/mcp-host.js");
/// The process a run_python script runs in (web/domains/pcb/harness/sandbox.ts); the host starts it from beside itself.
const SANDBOX_JS: &str = include_str!("../static/dist/harness-sandbox.js");

#[derive(Debug)]
pub enum HostError {
    /// Node is not installed, or the program could not be started.
    Unavailable(String),
    /// Every slot is taken by a call that is still running.
    Busy,
    /// The call ran past its time limit and its process was stopped.
    TimedOut,
    /// The process ended before it answered.
    Died,
}

impl std::fmt::Display for HostError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            HostError::Unavailable(why) => write!(f, "The design tools cannot run on this server: {why}"),
            HostError::Busy => write!(f, "The server is working on too many designs at once. Try again in a minute."),
            HostError::TimedOut => write!(f, "The tool ran out of time and was stopped. If it was routing or placing, ask for less at once or give it a smaller time_s."),
            HostError::Died => write!(f, "The design tools stopped unexpectedly. Try the call again."),
        }
    }
}

type Pending = Arc<Mutex<HashMap<u64, oneshot::Sender<Value>>>>;

// ------------------------------------------------------------------ a call as a job
//
// A long call (an autoroute, a placement, a script of them) tells what it is doing while it
// computes: the host writes { run, event } lines between its answers (host.ts runHooks), kept
// here by run.  A stop or a cancel goes the other way as a small file the host looks for,
// because its process is busy for the whole computation and reads nothing meanwhile.

/// What a running call has told so far.
struct JobState {
    user: i64,
    progress: Option<Value>,
    log: std::collections::VecDeque<String>,
    lines: u64,
    asked: Option<&'static str>,
}

fn jobs() -> &'static Mutex<HashMap<String, JobState>> {
    static JOBS: OnceLock<Mutex<HashMap<String, JobState>>> = OnceLock::new();
    JOBS.get_or_init(|| Mutex::new(HashMap::new()))
}

fn job_file(run: &str) -> PathBuf {
    let clean: String = run.chars().filter(|c| c.is_ascii_alphanumeric()).collect();
    std::env::temp_dir().join(format!("junction-run-{clean}.ctl"))
}

/// A call starts as a run of this person.
pub fn job_begin(run: &str, user: i64) {
    let _ = std::fs::remove_file(job_file(run));
    jobs().lock().unwrap().insert(run.to_string(), JobState { user, progress: None, log: Default::default(), lines: 0, asked: None });
}

/// The run is over (answered, collected or forgotten).
pub fn job_end(run: &str) {
    jobs().lock().unwrap().remove(run);
    let _ = std::fs::remove_file(job_file(run));
}

fn job_event(run: &str, event: &Value) {
    let mut all = jobs().lock().unwrap();
    let Some(job) = all.get_mut(run) else { return };
    match event["type"].as_str() {
        Some("log") => {
            if let Some(line) = event["line"].as_str() {
                job.lines += 1;
                job.log.push_back(line.chars().take(400).collect());
                while job.log.len() > 200 {
                    job.log.pop_front();
                }
            }
        }
        Some("progress") => job.progress = Some(event.clone()),
        _ => {}
    }
}

/// Where a run is: its last progress event, how many log lines it has said and the last `tail`
/// of them.  None when the run is not this person's or is over.
pub fn job_snapshot(run: &str, user: i64, tail: usize) -> Option<Value> {
    let all = jobs().lock().unwrap();
    let job = all.get(run).filter(|j| j.user == user)?;
    let skip = job.log.len().saturating_sub(tail);
    Some(serde_json::json!({
        "progress": job.progress,
        "log_lines": job.lines,
        "log": job.log.iter().skip(skip).collect::<Vec<_>>(),
        "asked": job.asked,
    }))
}

/// Ask a running call to stop and keep what it has (`keep`) or to cancel.  False when there is
/// no such run of this person.
pub fn job_control(run: &str, user: i64, keep: bool) -> bool {
    let mut all = jobs().lock().unwrap();
    let Some(job) = all.get_mut(run).filter(|j| j.user == user) else { return false };
    // a cancel is never softened into a stop afterwards
    if job.asked == Some("cancel") {
        return true;
    }
    let what = if keep { "stop" } else { "cancel" };
    job.asked = Some(what);
    std::fs::write(job_file(run), what).is_ok()
}

struct Host {
    /// Held for the length of a call: the process runs one at a time, and a call's time
    /// limit must start when it starts running, not while it waits behind a long one.
    gate: tokio::sync::Mutex<()>,
    stdin: tokio::sync::Mutex<ChildStdin>,
    pending: Pending,
    alive: Arc<AtomicBool>,
    last_used: Mutex<Instant>,
    /// Dropping the child stops the process (kill_on_drop).
    child: Mutex<Option<Child>>,
}

impl Host {
    fn stop(&self) {
        self.alive.store(false, Ordering::Relaxed);
        if let Some(mut child) = self.child.lock().unwrap().take() {
            #[cfg(unix)]
            if let Some(pid) = child.id() {
                // SAFETY: a plain signal to the process group this process leads
                unsafe { libc::kill(-(pid as i32), libc::SIGKILL) };
            }
            let _ = child.start_kill();
        }
        self.pending.lock().unwrap().clear();
    }

    fn idle(&self) -> bool {
        self.gate.try_lock().is_ok() && self.pending.lock().unwrap().is_empty()
    }
}

pub struct HostPool {
    hosts: Mutex<HashMap<i64, Arc<Host>>>,
    next_id: AtomicU64,
    max: usize,
    /// A person's process is stopped after this long without a call (`KC_MCP_HOST_IDLE_S`, default 300 s).
    /// Each one holds a Node heap of a few hundred megabytes once it has loaded a board, and before this
    /// they were only stopped to make room for a 25th person, so every person who had used the tools
    /// since the last deploy kept one: the server's memory grew by that much for good.
    idle_limit: Duration,
}

fn node_binary() -> String {
    std::env::var("KC_NODE").ok().filter(|s| !s.trim().is_empty()).unwrap_or_else(|| "node".into())
}

/// The embedded program, written out once per server process.
fn script_path() -> Result<&'static PathBuf, String> {
    static PATH: OnceLock<Result<PathBuf, String>> = OnceLock::new();
    PATH.get_or_init(|| {
        let dir = std::env::temp_dir().join(format!("kc-mcp-{}", std::process::id()));
        std::fs::create_dir_all(&dir).map_err(|e| format!("no temporary directory ({e})"))?;
        let path = dir.join("mcp-host.js");
        std::fs::write(&path, HOST_JS).map_err(|e| format!("the tool program could not be written ({e})"))?;
        std::fs::write(dir.join("harness-sandbox.js"), SANDBOX_JS).map_err(|e| format!("the tool program could not be written ({e})"))?;
        Ok(path)
    })
    .as_ref()
    .map_err(Clone::clone)
}

impl HostPool {
    pub fn new() -> Self {
        let max = std::env::var("MCP_MAX_HOSTS").ok().and_then(|v| v.parse().ok()).filter(|n| *n > 0).unwrap_or(24);
        let idle_s = std::env::var("KC_MCP_HOST_IDLE_S").ok().and_then(|v| v.parse().ok()).filter(|n| *n > 0).unwrap_or(300);
        HostPool { hosts: Mutex::new(HashMap::new()), next_id: AtomicU64::new(1), max, idle_limit: Duration::from_secs(idle_s) }
    }

    /// Stop every process that has had no call for longer than the idle limit (and forget dead ones).
    /// The next call of that person starts a fresh one, which reads the design again.
    pub fn stop_idle(&self) -> usize {
        let mut hosts = self.hosts.lock().unwrap();
        let before = hosts.len();
        hosts.retain(|_, h| {
            if !h.alive.load(Ordering::Relaxed) {
                return false;
            }
            let quiet = h.last_used.lock().unwrap().elapsed() > self.idle_limit;
            if quiet && h.idle() {
                h.stop();
                return false;
            }
            true
        });
        before - hosts.len()
    }

    /// How many processes are running, and their process ids (for the admin page's memory figures).
    pub fn pids(&self) -> Vec<u32> {
        self.hosts.lock().unwrap().values().filter_map(|h| h.child.lock().unwrap().as_ref().and_then(Child::id)).collect()
    }

    /// Check for idle processes once a minute for as long as the server runs.
    pub fn start_reaper(&'static self) {
        tokio::spawn(async move {
            let mut tick = tokio::time::interval(Duration::from_secs(60));
            tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
            loop {
                tick.tick().await;
                let n = self.stop_idle();
                if n > 0 {
                    tracing::info!("mcp host: stopped {n} idle process(es)");
                }
            }
        });
    }

    async fn spawn(&self) -> Result<Arc<Host>, HostError> {
        let script = script_path().map_err(HostError::Unavailable)?;
        let mut child = Command::new(node_binary())
            // An autoroute of a dense board allocates a lot; the default heap of a small container is not enough.
            .arg("--max-old-space-size=1024")
            .arg(script)
            // run_python needs the Python runtime; without it that one tool says so and the rest work
            .env("KC_PYODIDE_DIR", crate::pcm::runtime_dir().and_then(|d| d.canonicalize().ok()).map(|d| d.into_os_string()).unwrap_or_default())
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true)
            // its own process group, so stopping it also stops a run_python sandbox it started
            .process_group(0)
            .spawn()
            .map_err(|e| HostError::Unavailable(format!("Node.js could not be started ({e}). Install node 22 or set KC_NODE to its path.")))?;
        let stdin = child.stdin.take().expect("piped stdin");
        let stdout = child.stdout.take().expect("piped stdout");
        let stderr = child.stderr.take().expect("piped stderr");
        let pending: Pending = Arc::new(Mutex::new(HashMap::new()));
        let alive = Arc::new(AtomicBool::new(true));

        tokio::spawn({
            let pending = pending.clone();
            let alive = alive.clone();
            async move {
                let mut lines = BufReader::new(stdout).lines();
                while let Ok(Some(line)) = lines.next_line().await {
                    let Ok(msg) = serde_json::from_str::<Value>(&line) else { continue };
                    if let (Some(run), Some(event)) = (msg.get("run").and_then(Value::as_str), msg.get("event")) {
                        job_event(run, event);
                        continue;
                    }
                    let Some(id) = msg.get("id").and_then(Value::as_u64) else { continue };
                    if let Some(tx) = pending.lock().unwrap().remove(&id) {
                        let _ = tx.send(msg);
                    }
                }
                // The process is gone: whoever is still waiting learns it by their sender being dropped.
                alive.store(false, Ordering::Relaxed);
                pending.lock().unwrap().clear();
            }
        });
        tokio::spawn(async move {
            let mut lines = BufReader::new(stderr).lines();
            while let Ok(Some(line)) = lines.next_line().await {
                tracing::debug!("mcp host: {line}");
            }
        });

        Ok(Arc::new(Host {
            gate: tokio::sync::Mutex::new(()),
            stdin: tokio::sync::Mutex::new(stdin),
            pending,
            alive,
            last_used: Mutex::new(Instant::now()),
            child: Mutex::new(Some(child)),
        }))
    }

    async fn host_for(&self, user_id: i64) -> Result<Arc<Host>, HostError> {
        {
            let mut hosts = self.hosts.lock().unwrap();
            hosts.retain(|_, h| h.alive.load(Ordering::Relaxed));
            if let Some(h) = hosts.get(&user_id) {
                return Ok(h.clone());
            }
            if hosts.len() >= self.max {
                // Make room by stopping the process that has been quiet the longest.
                let quiet = hosts
                    .iter()
                    .filter(|(_, h)| h.idle())
                    .min_by_key(|(_, h)| *h.last_used.lock().unwrap())
                    .map(|(id, _)| *id);
                match quiet {
                    Some(id) => {
                        if let Some(h) = hosts.remove(&id) {
                            h.stop();
                        }
                    }
                    None => return Err(HostError::Busy),
                }
            }
        }
        let host = self.spawn().await?;
        let mut hosts = self.hosts.lock().unwrap();
        // Two first calls of one person can race here; the second process is dropped and stops.
        Ok(hosts.entry(user_id).or_insert(host).clone())
    }

    /// Run one tool call in the person's process and wait for its answer.
    pub async fn call(&self, user_id: i64, mut request: Value, limit: Duration) -> Result<Value, HostError> {
        let mut host = self.host_for(user_id).await?;
        let mut running = host.gate.lock().await;
        if !host.alive.load(Ordering::Relaxed) {
            // It was stopped while this call waited its turn (the one ahead timed out).
            drop(running);
            host = self.host_for(user_id).await?;
            running = host.gate.lock().await;
        }
        let _running = running;
        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        request["id"] = id.into();
        let (tx, rx) = oneshot::channel();
        host.pending.lock().unwrap().insert(id, tx);
        *host.last_used.lock().unwrap() = Instant::now();

        let mut line = request.to_string();
        line.push('\n');
        let written = {
            let mut stdin = host.stdin.lock().await;
            match stdin.write_all(line.as_bytes()).await {
                Ok(()) => stdin.flush().await,
                Err(e) => Err(e),
            }
        };
        if written.is_err() {
            host.stop();
            self.hosts.lock().unwrap().retain(|_, h| !Arc::ptr_eq(h, &host));
            return Err(HostError::Died);
        }
        match tokio::time::timeout(limit, rx).await {
            Ok(Ok(reply)) => {
                *host.last_used.lock().unwrap() = Instant::now();
                Ok(reply)
            }
            Ok(Err(_)) => Err(HostError::Died),
            Err(_) => {
                // Calls are run one after another, so a call that never returns blocks the
                // person's next ones: stop the process, the next call starts a fresh one.
                host.stop();
                self.hosts.lock().unwrap().retain(|_, h| !Arc::ptr_eq(h, &host));
                Err(HostError::TimedOut)
            }
        }
    }
}
