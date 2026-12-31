//! The headless editors behind the MCP endpoint.
//!
//! Reading a design as components and nets, checking it and changing it is done by the web
//! editor's own modules (web/domains/pcb/ai, the schematic and board tools, the autorouter): TypeScript
//! that works on a parsed document.  This server never parses a KiCad file, so for MCP it
//! runs those modules in Node (web/domains/pcb/mcp/host.ts, built into static/dist/mcp-host.js and
//! embedded here), in processes that belong to the person using the endpoint: started on
//! their first tool call and gone after a few minutes of silence.  A process holds the
//! documents the person's calls touched, joined over the collaboration socket like any
//! editor, and takes one call at a time.
//!
//! Processes per person, not one for everybody: a call can be an autoroute that computes
//! for minutes, and it must not hold up anyone else's.  Several per person, because one
//! person often has several assistants at work: with a single process a three-line edit of
//! a part waited behind a board script until its client gave up.  Each process is a lane:
//!
//! - a call goes to a lane that is free, a new one is started only when none is;
//! - long work (a script, a route, a field simulation) may take half of the lanes at most, so
//!   there is always one that only quick calls use;
//! - two calls that change the same thing never run side by side, they keep their order, and
//!   a copy (an export, a checkpoint) is taken after the changes that came before it;
//! - a call on a model goes back to the lane that built it last, when that one is free (`Call::home`);
//! - a call whose caller has gone before its turn came is dropped, one that has begun is
//!   left to finish and holds its lane until it does (`Turn`).

use std::collections::HashMap;
use std::path::PathBuf;
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicU8, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use serde_json::Value;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, ChildStdin, Command};
use tokio::sync::{oneshot, Notify};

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
    /// The call was taken back before it had begun (`Turn::take_back`).
    TakenBack,
}

impl std::fmt::Display for HostError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            HostError::Unavailable(why) => write!(f, "The design tools cannot run on this server: {why}"),
            HostError::Busy => write!(f, "The server is working on too many designs at once. Try again in a minute."),
            HostError::TimedOut => write!(f, "The tool ran out of time and was stopped. If it was routing or placing, ask for less at once or give it a smaller time_s."),
            HostError::Died => write!(f, "The design tools stopped unexpectedly. Try the call again."),
            HostError::TakenBack => write!(f, "{TAKEN_BACK}"),
        }
    }
}

/// What is said of a call that was cancelled, or whose caller went away, while it waited for its turn.
pub const TAKEN_BACK: &str = "CANCELLED: The call was taken back before it had begun. Nothing was changed.";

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

/// How long a call may be expected to keep its process: a script, a route or a simulation computes for
/// minutes, everything else answers in seconds.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Work {
    Quick,
    Long,
}

/// What the pool has to know about a call besides the request itself.  The keys are paths, "<project>/design/<PCB
/// folder>/<document>", or with `*` at the end everything below that point (a script may change any sheet of its PCB).
#[derive(Clone, Debug)]
pub struct Call {
    pub work: Work,
    /// What the call changes, when it changes something.  Two calls of one person that change the same thing run one
    /// after the other, in the order they came: a client that gave up on an edit and sends it again, or an assistant
    /// that sends two edits of one board at once, gets what it got with a single process.
    pub writes: Option<String>,
    /// What the call takes a copy of (an export, a checkpoint): it goes after the changes of it that came before,
    /// and no change waits for it.
    pub after: Option<String>,
    /// What the process that had such a call last still has: a model it built, which takes a while, or the marks it
    /// put on somebody's canvas.  The call goes there when that process is free.
    pub home: Option<String>,
}

/// Whether two calls change the same thing.
pub fn clash(a: &Option<String>, b: &Option<String>) -> bool {
    let (Some(a), Some(b)) = (a, b) else { return false };
    let within = |all: &str, one: &str| all.strip_suffix('*').is_some_and(|prefix| one.starts_with(prefix));
    a == b || within(a, b) || within(b, a)
}

impl Call {
    pub fn quick() -> Self {
        Call { work: Work::Quick, writes: None, after: None, home: None }
    }

    /// Whether this call has to wait for one that came before it and changes `writes`.
    fn follows(&self, writes: &Option<String>) -> bool {
        clash(writes, &self.writes) || clash(writes, &self.after)
    }
}

/// Where a call stands: it waits for a lane, it has begun, or it was taken back before it had.  One value that is
/// changed in one step from both sides, so a call that was taken back never runs, and of one that runs nobody is
/// told that nothing was changed.
#[derive(Default)]
pub struct Turn {
    state: AtomicU8,
    since: OnceLock<Instant>,
    /// The task the call is made in, when it has one of its own (mcp.rs run_tool).
    task: OnceLock<tokio::task::AbortHandle>,
}

const WAITING: u8 = 0;
const BEGUN: u8 = 1;
const TAKEN: u8 = 2;

impl Turn {
    /// The call goes ahead.  False when it was taken back meanwhile: it must not run.
    pub fn begin(&self) -> bool {
        let may = self.state.compare_exchange(WAITING, BEGUN, Ordering::SeqCst, Ordering::SeqCst).unwrap_or_else(|now| now) != TAKEN;
        if may {
            let _ = self.since.set(Instant::now());
        }
        may
    }

    /// Take the call back.  False when it has begun: then it runs to its end.
    pub fn take_back(&self) -> bool {
        let taken = self.state.compare_exchange(WAITING, TAKEN, Ordering::SeqCst, Ordering::SeqCst).is_ok();
        if let (true, Some(task)) = (taken, self.task.get()) {
            task.abort();
        }
        taken
    }

    pub fn begun(&self) -> bool {
        self.state.load(Ordering::SeqCst) == BEGUN
    }

    /// Since when it runs: what it is billed for, not the time it waited.
    pub fn since(&self) -> Option<Instant> {
        self.since.get().copied()
    }

    pub fn runs_in(&self, task: tokio::task::AbortHandle) {
        let _ = self.task.set(task);
    }
}

tokio::task_local! {
    /// The turn of the call made inside this scope.  Without one the call simply runs.
    pub static TURN: Arc<Turn>;
}

struct Host {
    stdin: tokio::sync::Mutex<ChildStdin>,
    pending: Pending,
    alive: Arc<AtomicBool>,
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

    /// Send one request and wait for its answer.  The caller has the process to itself.
    async fn ask(&self, id: u64, mut request: Value, limit: Duration) -> Result<Value, HostError> {
        request["id"] = id.into();
        let (tx, rx) = oneshot::channel();
        self.pending.lock().unwrap().insert(id, tx);
        let mut line = request.to_string();
        line.push('\n');
        // a process that hangs reads nothing either: handing it the request has the same limit as waiting for its answer
        let until = tokio::time::Instant::now() + limit;
        let written = tokio::time::timeout_at(until, async {
            let mut stdin = self.stdin.lock().await;
            stdin.write_all(line.as_bytes()).await?;
            stdin.flush().await
        });
        match written.await {
            Ok(Ok(())) => {}
            Ok(Err(_)) => {
                self.stop();
                return Err(HostError::Died);
            }
            Err(_) => {
                self.stop();
                return Err(HostError::TimedOut);
            }
        }
        match tokio::time::timeout_at(until, rx).await {
            Ok(Ok(reply)) => Ok(reply),
            Ok(Err(_)) => Err(HostError::Died),
            Err(_) => {
                // The process computes and hears nothing meanwhile: stop it, the next call starts a fresh one.
                self.stop();
                Err(HostError::TimedOut)
            }
        }
    }
}

/// The call a lane is running.
struct Now {
    call: Call,
    tool: String,
    since: Instant,
}

struct Lane {
    id: u64,
    host: Arc<Host>,
    now: Option<Now>,
    last_used: Instant,
    /// Another lane has changed something since this one's last call: the short-lived copies of documents its process
    /// keeps besides the ones it holds open may be older than that, and it is told so (`othersWorked`).
    stale: bool,
}

/// A call waiting for a lane, in the order the calls came.
struct Waiter {
    ticket: u64,
    call: Call,
}

#[derive(Default)]
struct Person {
    /// The first one is the longest running, and the one a call prefers: its documents are open.
    lanes: Vec<Lane>,
    waiting: Vec<Waiter>,
    /// Which lane had a call with this `Call::home` last.
    homes: HashMap<String, u64>,
    /// The PCB of each project the person's calls worked on last, for a call that names none: whichever lane runs it.
    last_pcb: HashMap<String, String>,
}

impl Person {
    /// The free lane a call may take now, a place for a new one, or neither (it waits).
    fn place(&self, ticket: u64, call: &Call, per_person: usize) -> Place {
        let running = || self.lanes.iter().filter_map(|l| l.now.as_ref());
        let held = |c: &Call| running().any(|n| c.follows(&n.call.writes));
        if held(call) {
            return Place::Wait;
        }
        for w in self.waiting.iter().filter(|w| w.ticket < ticket) {
            // An earlier change of the same thing goes first, and so does an earlier call that could take the same
            // lane.  One that waits for a change itself, running or before it in the line, could not take one now.
            let stuck = held(&w.call) || self.waiting.iter().any(|v| v.ticket < w.ticket && w.call.follows(&v.call.writes));
            if call.follows(&w.call.writes) || (w.call.work == call.work && !stuck) {
                return Place::Wait;
            }
        }
        if call.work == Work::Long && per_person > 1 && running().filter(|n| n.call.work == Work::Long).count() >= per_person / 2 {
            return Place::Wait;
        }
        let home = call.home.as_ref().and_then(|h| self.homes.get(h));
        let free = |l: &Lane| l.now.is_none();
        match self.lanes.iter().position(|l| free(l) && Some(&l.id) == home).or_else(|| self.lanes.iter().position(free)) {
            Some(at) => Place::Free(at),
            None if self.lanes.len() < per_person => Place::Start,
            None => Place::Wait,
        }
    }
}

#[derive(Debug, PartialEq, Eq)]
enum Place {
    Free(usize),
    Start,
    Wait,
}

/// The program a lane runs: Node with the embedded host, or another one in a test.
struct Program {
    node: String,
    script: Option<PathBuf>,
}

pub struct HostPool {
    people: Mutex<HashMap<i64, Person>>,
    /// Told whenever a lane is freed or a waiting call goes away.
    freed: Notify,
    next_id: AtomicU64,
    program: Program,
    /// Processes in all (`MCP_MAX_HOSTS`).
    max: usize,
    /// Processes of one person (`KC_MCP_HOSTS_PER_USER`, default 4).
    per_person: usize,
    /// Processes that fit into this machine's memory when every one of them has grown to its full size: beyond that
    /// nobody gets a second one.
    fit: usize,
    /// A person's process is stopped after this long without a call (`KC_MCP_HOST_IDLE_S`, default 300 s).
    /// Each one holds a Node heap of a few hundred megabytes once it has loaded a board, and before this
    /// they were only stopped to make room for a 25th person, so every person who had used the tools
    /// since the last deploy kept one: the server's memory grew by that much for good.
    idle_limit: Duration,
}

/// A second and later process of one person is there for a busy moment: it goes sooner.
const EXTRA_IDLE: Duration = Duration::from_secs(120);

/// How many processes of a gigabyte (`--max-old-space-size` below) fit beside this server and what else it runs: into
/// the limit of its container, else into the machine.
fn fit_into_memory() -> usize {
    let read = |path: &str| std::fs::read_to_string(path).unwrap_or_default();
    let machine = read("/proc/meminfo").lines().find_map(|l| l.strip_prefix("MemTotal:")?.trim().strip_suffix(" kB")?.trim().parse::<u64>().ok()).map(|kb| kb << 10);
    let limit = ["/sys/fs/cgroup/memory.max", "/sys/fs/cgroup/memory/memory.limit_in_bytes"].iter().find_map(|p| read(p).trim().parse::<u64>().ok());
    match limit.into_iter().chain(machine).min() {
        Some(bytes) => ((bytes >> 30) as usize).saturating_sub(1).max(1),
        None => usize::MAX,
    }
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

fn env_number(name: &str, default: u64) -> u64 {
    std::env::var(name).ok().and_then(|v| v.trim().parse().ok()).filter(|n| *n > 0).unwrap_or(default)
}

/// A call's place among those waiting; dropped (its turn came, or its caller went away) it leaves the line.
struct Waiting<'a> {
    pool: &'a HostPool,
    person: i64,
    ticket: u64,
}

impl Drop for Waiting<'_> {
    fn drop(&mut self) {
        if let Some(p) = self.pool.people.lock().unwrap().get_mut(&self.person) {
            p.waiting.retain(|w| w.ticket != self.ticket);
        }
        self.pool.freed.notify_waiters();
    }
}

/// A lane given to a call.  Dropped when the call is over, which frees the lane, or forgets it when its process is gone.
struct Given {
    pool: &'static HostPool,
    person: i64,
    lane: u64,
    host: Arc<Host>,
}

impl Drop for Given {
    fn drop(&mut self) {
        if let Some(p) = self.pool.people.lock().unwrap().get_mut(&self.person) {
            let mut changed = false;
            if let Some(l) = p.lanes.iter_mut().find(|l| l.id == self.lane) {
                changed = l.now.take().is_some_and(|n| n.call.writes.is_some());
                l.last_used = Instant::now();
            }
            if changed {
                p.lanes.iter_mut().filter(|l| l.id != self.lane).for_each(|l| l.stale = true);
            }
            let alive = self.host.alive.load(Ordering::Relaxed);
            p.lanes.retain(|l| l.id != self.lane || alive);
        }
        self.pool.freed.notify_waiters();
    }
}

impl HostPool {
    pub fn new() -> Self {
        // KC_MCP_HOST_JS: a mcp-host.js on disk (harness-sandbox.js beside it) instead of the embedded one, so that a
        // change of the tools can be tried without building the server again
        let script = std::env::var_os("KC_MCP_HOST_JS").map(PathBuf::from).filter(|p| p.is_file());
        let pool = Self::with(Program { node: node_binary(), script }, env_number("MCP_MAX_HOSTS", 24) as usize, env_number("KC_MCP_HOSTS_PER_USER", 4) as usize, Duration::from_secs(env_number("KC_MCP_HOST_IDLE_S", 300)));
        HostPool { fit: fit_into_memory(), ..pool }
    }

    fn with(program: Program, max: usize, per_person: usize, idle_limit: Duration) -> Self {
        HostPool { people: Mutex::new(HashMap::new()), freed: Notify::new(), next_id: AtomicU64::new(1), program, max, per_person, fit: usize::MAX, idle_limit }
    }

    /// The server's own work (a journal folded into a file) runs as a person with a negative id: one process, as
    /// nobody waits for it.
    fn lanes_of(&self, person: i64) -> usize {
        if person < 0 { 1 } else { self.per_person }
    }

    /// Stop every process that has had no call for longer than the idle limit (and forget dead ones).
    /// The next call of that person starts a fresh one, which reads the design again.
    pub fn stop_idle(&self) -> usize {
        let mut people = self.people.lock().unwrap();
        let mut stopped = 0;
        for p in people.values_mut() {
            let mut kept = 0;
            p.lanes.retain(|l| {
                let limit = if kept == 0 { self.idle_limit } else { self.idle_limit.min(EXTRA_IDLE) };
                let alive = l.host.alive.load(Ordering::Relaxed);
                if l.now.is_none() && (!alive || l.last_used.elapsed() > limit) {
                    l.host.stop();
                    stopped += 1;
                    return false;
                }
                kept += 1;
                true
            });
        }
        // what a person worked on last is kept for as long as they have a process
        people.retain(|_, p| !p.lanes.is_empty() || !p.waiting.is_empty());
        drop(people);
        if stopped > 0 {
            self.freed.notify_waiters();   // there may be memory for a second process of somebody now
        }
        stopped
    }

    /// How many processes are running, and their process ids (for the admin page's memory figures).
    pub fn pids(&self) -> Vec<u32> {
        self.people.lock().unwrap().values().flat_map(|p| p.lanes.iter()).filter_map(|l| l.host.child.lock().unwrap().as_ref().and_then(Child::id)).collect()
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

    fn spawn(&self) -> Result<Arc<Host>, HostError> {
        let script = match &self.program.script {
            Some(path) => path,
            None => script_path().map_err(HostError::Unavailable)?,
        };
        let mut child = Command::new(&self.program.node)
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

        Ok(Arc::new(Host { stdin: tokio::sync::Mutex::new(stdin), pending, alive, child: Mutex::new(Some(child)) }))
    }

    /// Give the call a lane if it may have one now; `None`: it waits for one.
    fn give(&'static self, person: i64, ticket: u64, call: &Call, request: &mut Value) -> Result<Option<Given>, HostError> {
        let mut people = self.people.lock().unwrap();
        for p in people.values_mut() {
            p.lanes.retain(|l| l.now.is_some() || l.host.alive.load(Ordering::Relaxed));
        }
        let at = match people.entry(person).or_default().place(ticket, call, self.lanes_of(person)) {
            Place::Wait => return Ok(None),
            Place::Free(at) => at,
            Place::Start => {
                let all = people.values().map(|p| p.lanes.len()).sum::<usize>();
                if people[&person].lanes.is_empty() {
                    // their first: a second one of somebody who does not need it now goes for it when memory is
                    // short, and any that is quiet when no more are allowed
                    let room = if all >= self.fit { make_room(&mut people, true) } else { false };
                    if all >= self.max && !room && !make_room(&mut people, false) {
                        return Err(HostError::Busy);
                    }
                } else if all >= self.fit.min(self.max - self.max / 4) && !make_room(&mut people, true) {
                    // no second one when they may not all fit into the memory, or when the last quarter of the
                    // places is left, which is for people who have none: they wait for one of their own
                    return Ok(None);
                }
                let host = self.spawn()?;
                let lanes = &mut people.get_mut(&person).expect("entered above").lanes;
                lanes.push(Lane { id: self.next_id.fetch_add(1, Ordering::Relaxed), host, now: None, last_used: Instant::now(), stale: false });
                lanes.len() - 1
            }
        };
        let p = people.get_mut(&person).expect("entered above");
        let changing = p.lanes.iter().any(|l| l.now.as_ref().is_some_and(|n| n.call.writes.is_some()));
        let lane = &mut p.lanes[at];
        if std::mem::take(&mut lane.stale) || changing {
            request["othersWorked"] = true.into();
        }
        if let Some(pcb) = request["project"]["projectId"].as_str().and_then(|id| p.last_pcb.get(id)) {
            request["lastPcb"] = pcb.clone().into();
        }
        let id = lane.id;
        lane.now = Some(Now { call: call.clone(), tool: request["tool"].as_str().unwrap_or("").to_string(), since: Instant::now() });
        let host = lane.host.clone();
        if let Some(home) = &call.home {
            if p.homes.len() > 200 {
                p.homes.clear();
            }
            p.homes.insert(home.clone(), id);
        }
        Ok(Some(Given { pool: self, person, lane: id, host }))
    }

    /// The calls of this person that are running, longest first: the tool and for how many seconds.
    pub fn running(&self, person: i64) -> Vec<(String, u64)> {
        let people = self.people.lock().unwrap();
        let mut out: Vec<(String, u64)> = people.get(&person).map(|p| p.lanes.iter().filter_map(|l| l.now.as_ref()).map(|n| (n.tool.clone(), n.since.elapsed().as_secs())).collect()).unwrap_or_default();
        out.sort_by_key(|x| std::cmp::Reverse(x.1));
        out
    }

    /// Run one tool call in a process of this person and wait for its answer.  Dropped while it waits for a lane,
    /// the call is never made; dropped later, it runs to its end (or its time limit) and keeps its lane until then.
    pub async fn call(&'static self, person: i64, mut request: Value, limit: Duration, call: Call) -> Result<Value, HostError> {
        let turn = TURN.try_with(Clone::clone).ok();
        let given = {
            let ticket = self.next_id.fetch_add(1, Ordering::Relaxed);
            self.people.lock().unwrap().entry(person).or_default().waiting.push(Waiter { ticket, call: call.clone() });
            let _line = Waiting { pool: self, person, ticket };
            loop {
                // listening before looking, so that a lane freed in between is not missed
                let freed = self.freed.notified();
                tokio::pin!(freed);
                freed.as_mut().enable();
                if let Some(given) = self.give(person, ticket, &call, &mut request)? {
                    break given;
                }
                freed.await;
            }
        };
        if turn.is_some_and(|t| !t.begin()) {
            return Err(HostError::TakenBack);   // the lane goes to the next one in line
        }
        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        let project = request["project"]["projectId"].as_str().map(str::to_string);
        // A task of its own: the process works on the call whether or not the caller is still there, so the lane is
        // not free, and the time limit not off, before it is done.
        let run = tokio::spawn(async move {
            let reply = given.host.ask(id, request, limit).await;
            if let (Ok(r), Some(project)) = (&reply, project) {
                if let Some(pcb) = r["lastPcb"].as_str() {
                    if let Some(p) = given.pool.people.lock().unwrap().get_mut(&given.person) {
                        p.last_pcb.insert(project, pcb.to_string());
                    }
                }
            }
            drop(given);
            reply
        });
        run.await.unwrap_or(Err(HostError::Died))
    }
}

/// Stop a process nobody uses now: the one quiet the longest, a second or third one of somebody before the only one
/// of anybody (`extra`: none but those).  Not of a person who has calls in line: they are about to take it.
fn make_room(people: &mut HashMap<i64, Person>, extra: bool) -> bool {
    let quiet = people
        .iter()
        .filter(|(_, p)| p.waiting.is_empty() && (p.lanes.len() > 1 || !extra))
        .flat_map(|(id, p)| p.lanes.iter().filter(|l| l.now.is_none()).map(move |l| (p.lanes.len() == 1, l.last_used, *id, l.id)))
        .min();
    let Some((_, _, person, lane)) = quiet else { return false };
    let lanes = &mut people.get_mut(&person).expect("found above").lanes;
    if let Some(at) = lanes.iter().position(|l| l.id == lane) {
        lanes.remove(at).host.stop();
    }
    true
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn call(work: Work, writes: Option<&str>) -> Call {
        Call { work, writes: writes.map(str::to_string), after: None, home: None }
    }

    /// A stand-in for the headless editor: it answers `sleep` after `ms` with its process id, blocking like a real
    /// computation does, and says what it was told besides.
    fn pool(per_person: usize, max: usize) -> Option<&'static HostPool> {
        pool_in(per_person, max, usize::MAX)
    }

    fn pool_in(per_person: usize, max: usize, fit: usize) -> Option<&'static HostPool> {
        if !std::process::Command::new(node_binary()).arg("--version").output().is_ok_and(|o| o.status.success()) {
            eprintln!("skipped: no node on this machine");
            return None;
        }
        static N: AtomicU64 = AtomicU64::new(0);
        let script = std::env::temp_dir().join(format!("kc-fake-host-{}-{}.js", std::process::id(), N.fetch_add(1, Ordering::Relaxed)));
        std::fs::write(&script, r#"
            const block = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
            require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
              const r = JSON.parse(line), a = r.args || {};
              if (a.mark) require("node:fs").appendFileSync(a.mark, a.n + "\n");
              if (a.ms) block(a.ms);
              if (a.die) process.exit(1);
              process.stdout.write(JSON.stringify({ id: r.id, ok: true, lastPcb: a.pcb, result: { pid: process.pid, n: a.n, lastPcb: r.lastPcb, othersWorked: !!r.othersWorked, at: Date.now() } }) + "\n");
            });
        "#).unwrap();
        let pool = HostPool::with(Program { node: node_binary(), script: Some(script) }, max, per_person, Duration::from_secs(300));
        Some(Box::leak(Box::new(HostPool { fit, ..pool })))
    }

    fn sleep(ms: u64) -> Value {
        json!({ "tool": "sleep", "project": { "projectId": "p" }, "args": { "ms": ms } })
    }
    const LIMIT: Duration = Duration::from_secs(20);

    #[test]
    fn what_changes_the_same_thing() {
        let k = |s: &str| Some(s.to_string());
        assert!(clash(&k("design/p/a/board"), &k("design/p/a/board")));
        assert!(clash(&k("design/p/a/*"), &k("design/p/a/board")) && clash(&k("design/p/a/board"), &k("design/p/a/*")));
        assert!(clash(&k("design/p/a/*"), &k("design/p/a/*")));
        assert!(!clash(&k("design/p/a/*"), &k("design/p/b/board")));
        assert!(!clash(&k("design/p/a/one.kicad_sch"), &k("design/p/a/two.kicad_sch")));
        assert!(!clash(&None, &None) && !clash(&None, &k("design/p/a/*")));
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_quick_call_does_not_wait_behind_long_ones() {
        let Some(pool) = pool(4, 24) else { return };
        pool.call(1, sleep(0), LIMIT, Call::quick()).await.unwrap();
        // more long calls than there are lanes for them: two run, two wait
        let long: Vec<_> = (0..4).map(|_| tokio::spawn(pool.call(1, sleep(3000), LIMIT, call(Work::Long, None)))).collect();
        tokio::time::sleep(Duration::from_millis(300)).await;
        assert_eq!(pool.running(1).len(), 2, "half of the lanes at most");
        for _ in 0..3 {
            let began = Instant::now();
            pool.call(1, sleep(0), LIMIT, Call::quick()).await.unwrap();
            assert!(began.elapsed() < Duration::from_millis(1500), "waited {:?}", began.elapsed());
        }
        for l in long {
            l.await.unwrap().unwrap();
        }
        assert!(pool.pids().len() <= 4);
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn no_more_processes_than_allowed_and_none_without_need() {
        let Some(pool) = pool(3, 24) else { return };
        let a = pool.call(1, sleep(0), LIMIT, Call::quick()).await.unwrap()["result"]["pid"].clone();
        let b = pool.call(1, sleep(0), LIMIT, Call::quick()).await.unwrap()["result"]["pid"].clone();
        assert_eq!(a, b, "one call at a time needs one process");
        let all: Vec<_> = (0..12).map(|_| tokio::spawn(pool.call(1, sleep(100), LIMIT, Call::quick()))).collect();
        let mut pids = std::collections::HashSet::new();
        for c in all {
            pids.insert(c.await.unwrap().unwrap()["result"]["pid"].as_u64().unwrap());
        }
        assert_eq!(pids.len(), 3);
        // the server's own work keeps to one process
        let own: Vec<_> = (0..4).map(|_| tokio::spawn(pool.call(-5, sleep(50), LIMIT, Call::quick()))).collect();
        for c in own {
            c.await.unwrap().unwrap();
        }
        assert_eq!(pool.pids().len(), 4);
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn changes_of_one_document_keep_their_order() {
        let Some(pool) = pool(4, 24) else { return };
        let done = Arc::new(Mutex::new(Vec::new()));
        let mut all = Vec::new();
        for (n, key, ms, work) in [(0, "design/p/a/*", 1500, Work::Long), (1, "design/p/a/board", 200, Work::Quick), (2, "design/p/a/board", 0, Work::Quick), (3, "design/p/b/board", 0, Work::Quick)] {
            let done = done.clone();
            all.push(tokio::spawn(async move {
                pool.call(1, sleep(ms), LIMIT, call(work, Some(key))).await.unwrap();
                done.lock().unwrap().push(n);
            }));
            tokio::time::sleep(Duration::from_millis(60)).await;
        }
        for c in all {
            c.await.unwrap();
        }
        assert_eq!(*done.lock().unwrap(), vec![3, 0, 1, 2]);
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_caller_that_goes_away() {
        let Some(pool) = pool(1, 24) else { return };
        let (running, waiting) = (Arc::new(Turn::default()), Arc::new(Turn::default()));
        // gone while the call runs: the lane stays taken until the process is done with it, so the next call's own
        // time limit does not run while it waits
        let first = tokio::spawn(TURN.scope(running.clone(), pool.call(1, sleep(1500), LIMIT, Call::quick())));
        tokio::time::sleep(Duration::from_millis(500)).await;
        assert!(running.begun() && running.since().is_some() && !running.take_back(), "it runs to its end");
        first.abort();
        // gone while it waits: never made
        let second = tokio::spawn(TURN.scope(waiting.clone(), pool.call(1, sleep(5000), LIMIT, Call::quick())));
        waiting.runs_in(second.abort_handle());
        tokio::time::sleep(Duration::from_millis(100)).await;
        assert!(waiting.take_back() && waiting.since().is_none());
        let began = Instant::now();
        pool.call(1, sleep(0), Duration::from_millis(700), Call::quick()).await.expect("the wait is not part of its limit");
        assert!(began.elapsed() < Duration::from_secs(4), "the call nobody waited for was made");
        assert!(second.await.unwrap_err().is_cancelled());
        assert_eq!(pool.pids().len(), 1);
    }

    /// Taking a call back and its lane coming free happen at the same moment: it is made, or it is taken back.
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn a_call_is_made_or_taken_back_never_both() {
        let Some(pool) = pool(1, 24) else { return };
        let mark = std::env::temp_dir().join(format!("kc-fake-mark-{}", std::process::id()));
        let _ = std::fs::remove_file(&mark);
        let mut taken = Vec::new();
        for n in 0..400u64 {
            let before = tokio::spawn(pool.call(1, sleep(0), LIMIT, Call::quick()));
            let turn = Arc::new(Turn::default());
            let request = json!({ "tool": "x", "args": { "mark": mark, "n": n } });
            let it = tokio::spawn(TURN.scope(turn.clone(), pool.call(1, request, LIMIT, Call::quick())));
            // without the task to stop, as when the call goes ahead just before it could be
            if n % 2 == 0 {
                turn.runs_in(it.abort_handle());
            }
            tokio::time::sleep(Duration::from_micros((n * 37) % 400)).await;
            if turn.take_back() {
                taken.push(n.to_string());
            }
            before.await.unwrap().unwrap();
            match it.await {
                Ok(Err(HostError::TakenBack)) | Err(_) => assert!(!turn.begun()),
                end => assert!(end.unwrap().is_ok() && turn.begun()),
            }
        }
        let made = std::fs::read_to_string(&mark).unwrap_or_default();
        let made: Vec<&str> = made.lines().collect();
        assert_eq!(made.len() + taken.len(), 400);
        assert!(!taken.iter().any(|n| made.contains(&n.as_str())));
        let _ = std::fs::remove_file(&mark);
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_quick_call_passes_an_edit_that_waits_for_a_waiting_script() {
        let Some(pool) = pool(4, 24) else { return };
        let mut all = Vec::new();
        // two scripts run, a third waits for them, and an edit of the third one's board waits for that
        for (ms, work, key) in [(2500, Work::Long, "p/design/a/*"), (2500, Work::Long, "p/design/b/*"), (0, Work::Long, "p/design/c/*"), (0, Work::Quick, "p/design/c/c.kicad_pcb")] {
            all.push(tokio::spawn(pool.call(1, sleep(ms), LIMIT, call(work, Some(key)))));
            tokio::time::sleep(Duration::from_millis(150)).await;
        }
        let began = Instant::now();
        pool.call(1, sleep(0), LIMIT, Call::quick()).await.unwrap();
        pool.call(1, sleep(0), LIMIT, call(Work::Quick, Some("p/design/d/d.kicad_pcb"))).await.unwrap();
        assert!(began.elapsed() < Duration::from_millis(1200), "waited {:?}", began.elapsed());
        assert!(!all[2].is_finished() && !all[3].is_finished());
        for c in all {
            c.await.unwrap().unwrap();
        }
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_copy_is_taken_after_the_changes_before_it_and_holds_nothing_up() {
        let Some(pool) = pool(4, 24) else { return };
        // Hold the write until the unrelated work actually finishes, even on a slow runner.
        let write = pool.give(1, 0, &call(Work::Long, Some("p/design/a/*")), &mut sleep(0)).unwrap().unwrap();
        let checkpoint = pool.call(1, sleep(0), LIMIT, Call { after: Some("p/*".into()), ..Call::quick() });
        tokio::pin!(checkpoint);
        // Poll the checkpoint first so it really is in line ahead of the unrelated calls.
        tokio::select! {
            biased;
            r = &mut checkpoint => panic!("copy passed an active change: {r:?}"),
            _ = async {} => {}
        }
        let other = async {
            pool.call(1, sleep(0), LIMIT, Call { after: Some("p/cad/plate.jpart".into()), ..Call::quick() }).await.unwrap();
            pool.call(1, sleep(0), LIMIT, call(Work::Quick, Some("p/cad/plate.jpart"))).await.unwrap();
        };
        tokio::select! {
            biased;
            r = &mut checkpoint => panic!("copy passed an active change: {r:?}"),
            r = tokio::time::timeout(LIMIT, other) => r.expect("independent work waited behind the copy"),
        }
        drop(write);
        tokio::time::timeout(LIMIT, checkpoint).await.unwrap().unwrap();
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_model_goes_back_to_the_lane_that_built_it() {
        let Some(pool) = pool(4, 24) else { return };
        let on = |model: &str| Call { home: Some(model.into()), ..Call::quick() };
        let pid = |r: Value| r["result"]["pid"].as_u64().unwrap();
        let busy = tokio::spawn(pool.call(1, sleep(700), LIMIT, Call::quick()));
        tokio::time::sleep(Duration::from_millis(200)).await;
        let built = pid(pool.call(1, sleep(0), LIMIT, on("plate")).await.unwrap());
        let first = pid(busy.await.unwrap().unwrap());
        assert_ne!(built, first);
        assert_eq!(pid(pool.call(1, sleep(0), LIMIT, Call::quick()).await.unwrap()), first, "any other call prefers the first one");
        assert_eq!(pid(pool.call(1, sleep(0), LIMIT, on("plate")).await.unwrap()), built);
        // not at the price of waiting for it
        let busy = tokio::spawn(pool.call(1, sleep(700), LIMIT, on("plate")));
        tokio::time::sleep(Duration::from_millis(200)).await;
        assert_eq!(pid(pool.call(1, sleep(0), LIMIT, on("plate")).await.unwrap()), first);
        assert_eq!(pid(busy.await.unwrap().unwrap()), built);
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_process_that_hangs_or_dies_is_replaced() {
        let Some(pool) = pool(1, 24) else { return };
        assert!(matches!(pool.call(1, sleep(10_000), Duration::from_millis(400), Call::quick()).await, Err(HostError::TimedOut)));
        pool.call(1, sleep(0), LIMIT, Call::quick()).await.expect("a fresh process");
        let dies = json!({ "tool": "x", "args": { "die": true } });
        assert!(matches!(pool.call(1, dies, LIMIT, Call::quick()).await, Err(HostError::Died)));
        pool.call(1, sleep(0), LIMIT, Call::quick()).await.expect("a fresh process");
        assert!(pool.running(1).is_empty());
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn lanes_share_what_the_person_worked_on() {
        let Some(pool) = pool(2, 24) else { return };
        let on = |pcb: &str, ms: u64| json!({ "tool": "x", "project": { "projectId": "p" }, "args": { "pcb": pcb, "ms": ms } });
        let r = pool.call(1, on("Motor", 0), LIMIT, Call::quick()).await.unwrap();
        assert_eq!((&r["result"]["lastPcb"], &r["result"]["othersWorked"]), (&Value::Null, &json!(false)));
        let r = pool.call(1, sleep(0), LIMIT, Call::quick()).await.unwrap();
        assert_eq!((&r["result"]["lastPcb"], &r["result"]["othersWorked"]), (&json!("Motor"), &json!(false)));
        // the first lane is busy with a change: the second one learns both
        let busy = tokio::spawn(pool.call(1, sleep(800), LIMIT, call(Work::Long, Some("p/design/a/*"))));
        tokio::time::sleep(Duration::from_millis(200)).await;
        let r = pool.call(1, sleep(0), LIMIT, call(Work::Quick, Some("p/design/b/b.kicad_pcb"))).await.unwrap();
        assert_eq!((&r["result"]["lastPcb"], &r["result"]["othersWorked"]), (&json!("Motor"), &json!(true)));
        // and the first one of what the second changed meanwhile, once
        let r = busy.await.unwrap().unwrap();
        assert_eq!(r["result"]["othersWorked"], false);
        for told in [true, false] {
            let r = pool.call(1, sleep(0), LIMIT, Call::quick()).await.unwrap();
            assert_eq!(r["result"]["othersWorked"], told);
        }
        // a call that changes nothing is no news to the other lane
        let busy = tokio::spawn(pool.call(1, sleep(500), LIMIT, Call::quick()));
        tokio::time::sleep(Duration::from_millis(200)).await;
        for told in [true, false] {   // still the script above, for the second lane
            let r = pool.call(1, sleep(0), LIMIT, Call::quick()).await.unwrap();
            assert_eq!(r["result"]["othersWorked"], told);
        }
        busy.await.unwrap().unwrap();
        // another person's calls know nothing of it
        let r = pool.call(2, sleep(0), LIMIT, Call::quick()).await.unwrap();
        assert_eq!((&r["result"]["lastPcb"], &r["result"]["othersWorked"]), (&Value::Null, &json!(false)));
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_full_server_stops_an_idle_process_or_says_it_is_busy() {
        let Some(pool) = pool(4, 2) else { return };
        pool.call(1, sleep(0), LIMIT, Call::quick()).await.unwrap();
        let a = tokio::spawn(pool.call(2, sleep(1500), LIMIT, Call::quick()));
        tokio::time::sleep(Duration::from_millis(200)).await;
        let b = tokio::spawn(pool.call(3, sleep(1500), LIMIT, Call::quick()));   // the first person's idle one goes
        tokio::time::sleep(Duration::from_millis(200)).await;
        assert_eq!(pool.pids().len(), 2);
        assert!(matches!(pool.call(4, sleep(0), LIMIT, Call::quick()).await, Err(HostError::Busy)));
        pool.call(2, sleep(0), LIMIT, Call::quick()).await.expect("waits for a lane of their own");
        a.await.unwrap().unwrap();
        b.await.unwrap().unwrap();
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_full_server_leaves_a_person_the_process_they_wait_for() {
        let Some(pool) = pool(4, 1) else { return };
        let first = tokio::spawn(pool.call(1, sleep(400), LIMIT, call(Work::Quick, Some("k"))));
        tokio::time::sleep(Duration::from_millis(150)).await;
        let second = tokio::spawn(pool.call(1, sleep(0), LIMIT, call(Work::Quick, Some("k"))));
        tokio::time::sleep(Duration::from_millis(30)).await;
        // somebody else keeps asking meanwhile, and gets the place once nobody waits for it
        let other = tokio::spawn(async move {
            loop {
                match pool.call(2, sleep(0), LIMIT, Call::quick()).await {
                    Err(HostError::Busy) => tokio::task::yield_now().await,
                    end => return end.is_ok(),
                }
            }
        });
        first.await.unwrap().unwrap();
        second.await.unwrap().expect("it waited its turn");
        assert!(other.await.unwrap());
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn no_more_second_processes_than_fit_into_the_memory() {
        assert!(fit_into_memory() >= 1);
        let Some(pool) = pool_in(4, 24, 3) else { return };
        let at_work = |person: i64, n: usize| (0..n).map(|_| tokio::spawn(pool.call(person, sleep(700), LIMIT, Call::quick()))).collect::<Vec<_>>();
        let nap = || tokio::time::sleep(Duration::from_millis(250));
        let first = at_work(1, 4);
        nap().await;
        assert_eq!(pool.pids().len(), 3, "the fourth call waits for one of the three");
        // everybody has one, whether or not there is memory for it: nobody is turned away before the server is full
        let second = at_work(2, 2);
        nap().await;
        assert_eq!((pool.pids().len(), pool.running(2).len()), (4, 1));
        for c in first.into_iter().chain(second) {
            c.await.unwrap().unwrap();
        }
        // the first person's quiet ones go for somebody who has work
        let third = at_work(3, 1);
        nap().await;
        assert_eq!(pool.pids().len(), 4);
        for c in third {
            c.await.unwrap().unwrap();
        }
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_nearly_full_server_starts_no_second_process_for_anybody() {
        let Some(pool) = pool(4, 4) else { return };
        let busy: Vec<_> = (1..=3).map(|person| tokio::spawn(pool.call(person, sleep(900), LIMIT, Call::quick()))).collect();
        tokio::time::sleep(Duration::from_millis(250)).await;
        let more = tokio::spawn(pool.call(1, sleep(0), LIMIT, Call::quick()));
        tokio::time::sleep(Duration::from_millis(150)).await;
        assert_eq!(pool.pids().len(), 3, "the last place is for somebody who has none");
        pool.call(4, sleep(0), LIMIT, Call::quick()).await.unwrap();
        assert!(!more.is_finished());
        more.await.unwrap().unwrap();
        for c in busy {
            c.await.unwrap().unwrap();
        }
    }
}
