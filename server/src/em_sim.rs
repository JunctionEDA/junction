//! Electromagnetic simulation of a board region with openEMS (https://github.com/thliebig/openEMS, GPLv3, the FDTD
//! solver the Docker image builds from source): an antenna's match and radiation, or a controlled-impedance feed
//! between two ports.
//!
//! The model is read out of the board by whoever asks (the web editor, or the headless editor behind MCP and the
//! Python harness: web/domains/pcb/sim/em-model.ts), so the server never parses a board here; it queues the run,
//! runs `em/junction_em.py` (embedded below) in a work folder with a time limit, follows its progress and keeps the
//! answer for a while.
//!
//! Routes (signed in, and allowed to open the document's project):
//! * `POST /api/docs/{id}/em` `{ model }` — queue a run; answers `{ job, queued }`.  One run per person at a time.
//! * `GET /api/em/{job}` — `{ state: queued|running|done|failed|cancelled, phase, progress (0..1), mesh?, log, result?, error? }`.
//! * `DELETE /api/em/{job}` — stop it.
//! * `GET /api/em` — whether this server can run openEMS at all: `{ available, version? }`.
//!
//! Environment: KC_EM_PYTHON (the interpreter with openEMS's Python modules; default /opt/openEMS/venv/bin/python,
//! else python3), KC_EM_JOBS (runs at once, default 1), KC_EM_THREADS (threads per run, default all),
//! KC_EM_TIMEOUT_S (default 1800).  Jobs live in this replica's memory for two hours.

use std::collections::{HashMap, VecDeque};
use std::process::Stdio;
use std::sync::{Arc, LazyLock, Mutex};
use std::time::{Duration, Instant};

use axum::extract::{Path, State};
use axum::http::StatusCode;
use axum::routing::{get, post};
use axum::{Json, Router};
use serde::Deserialize;
use serde_json::{json, Value};
use tokio::io::{AsyncBufReadExt, BufReader};
use uuid::Uuid;

use crate::access::{self, Viewer};
use crate::error::{AppError, AppResult};
use crate::kicad_check::WorkDir;
use crate::{persist, AppState};

const RUNNER: &str = include_str!("../em/junction_em.py");
const KEEP: Duration = Duration::from_secs(2 * 3600);
const LOG_LINES: usize = 40;
/// The most copper polygon points one model may carry (a whole board's pours fit well inside).
const MAX_POINTS: usize = 400_000;

pub fn routes() -> Router<AppState> {
    Router::new()
        .route("/api/docs/{id}/em", post(start))
        .route("/api/em", get(available))
        .route("/api/em/{job}", get(status).delete(cancel))
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum JobState {
    Queued,
    Running,
    Done,
    Failed,
    Cancelled,
}

impl JobState {
    fn as_str(self) -> &'static str {
        match self {
            JobState::Queued => "queued",
            JobState::Running => "running",
            JobState::Done => "done",
            JobState::Failed => "failed",
            JobState::Cancelled => "cancelled",
        }
    }
    fn finished(self) -> bool {
        matches!(self, JobState::Done | JobState::Failed | JobState::Cancelled)
    }
}

struct Job {
    owner: i64,
    doc: Uuid,
    state: JobState,
    phase: String,
    progress: f64,
    mesh: Option<Value>,
    log: VecDeque<String>,
    result: Option<Value>,
    error: Option<String>,
    created: Instant,
    started: Option<Instant>,
    ended: Option<Instant>,
    /// how far down the run's energy must fall before openEMS stops (dB, positive)
    end_db: f64,
    peak_seen: bool,
    stop: Arc<tokio::sync::Notify>,
}

static JOBS: LazyLock<Mutex<HashMap<Uuid, Job>>> = LazyLock::new(|| Mutex::new(HashMap::new()));
static RUNS: LazyLock<tokio::sync::Semaphore> = LazyLock::new(|| {
    tokio::sync::Semaphore::new(std::env::var("KC_EM_JOBS").ok().and_then(|v| v.parse().ok()).filter(|n: &usize| *n > 0).unwrap_or(1))
});

fn python() -> String {
    if let Ok(p) = std::env::var("KC_EM_PYTHON") {
        if !p.trim().is_empty() {
            return p;
        }
    }
    let venv = "/opt/openEMS/venv/bin/python";
    if std::path::Path::new(venv).exists() { venv.to_string() } else { "python3".to_string() }
}

/// Whether openEMS can be imported here, and its version: asked once.
async fn probe() -> Option<String> {
    static V: tokio::sync::OnceCell<Option<String>> = tokio::sync::OnceCell::const_new();
    V.get_or_init(|| async {
        let out = tokio::time::timeout(
            Duration::from_secs(20),
            tokio::process::Command::new(python())
                .args(["-c", "import openEMS, CSXCAD; from importlib.metadata import version as v\ntry: print(v('openEMS'))\nexcept Exception: print('installed')"])
                .stdin(Stdio::null())
                .output(),
        )
        .await
        .ok()?
        .ok()?;
        out.status.success().then(|| String::from_utf8_lossy(&out.stdout).trim().to_string())
    })
    .await
    .clone()
}

fn prune(jobs: &mut HashMap<Uuid, Job>) {
    jobs.retain(|_, j| !j.state.finished() || j.ended.map(|e| e.elapsed() < KEEP).unwrap_or(true));
}

async fn available() -> Json<Value> {
    match probe().await {
        Some(v) => Json(json!({ "available": true, "version": v })),
        None => Json(json!({ "available": false })),
    }
}

#[derive(Deserialize)]
struct StartBody {
    model: Value,
}

/// The model's own sanity limits, before anything is queued.
fn check_model(m: &Value) -> AppResult<f64> {
    let bad = |s: &str| Err(AppError::BadRequest(s.to_string()));
    let obj = match m.as_object() {
        Some(o) => o,
        None => return bad("model must be an object"),
    };
    let fmin = obj.get("fmin").and_then(Value::as_f64).unwrap_or(0.0);
    let fmax = obj.get("fmax").and_then(Value::as_f64).unwrap_or(0.0);
    if !(fmin > 0.0 && fmax > fmin && fmax <= 100e9) {
        return bad("the sweep (fmin, fmax) must lie between 0 and 100 GHz");
    }
    if obj.get("ports").and_then(Value::as_array).map(|p| p.is_empty()).unwrap_or(true) {
        return bad("the model has no port");
    }
    let region = obj.get("region").and_then(Value::as_array);
    if region.map(|r| r.len() != 4 || r.iter().any(|v| !v.as_f64().map(f64::is_finite).unwrap_or(false))).unwrap_or(true) {
        return bad("region must be [x0, y0, x1, y1] in mm");
    }
    let mut points = 0usize;
    for c in obj.get("copper").and_then(Value::as_array).into_iter().flatten() {
        for p in c.get("polys").and_then(Value::as_array).into_iter().flatten() {
            points += p.as_array().map(Vec::len).unwrap_or(0);
        }
    }
    if points > MAX_POINTS {
        return Err(AppError::BadRequest(format!("the model has {points} copper points; {MAX_POINTS} at most (simulate a smaller region)")));
    }
    // the model may ask for its own end criterion (a feed check settles for -30 dB), within the qualities' range
    if let Some(db) = obj.get("end_db").and_then(Value::as_f64) {
        return Ok(db.clamp(20.0, 60.0));
    }
    Ok(match obj.get("quality").and_then(Value::as_str).unwrap_or("normal") {
        "draft" => 30.0,
        "fine" => 50.0,
        _ => 40.0,
    })
}

async fn start(State(state): State<AppState>, viewer: Viewer, Path(id): Path<Uuid>, Json(body): Json<StartBody>) -> AppResult<(StatusCode, Json<Value>)> {
    let owner = viewer.user_id().ok_or(AppError::Unauthorized)?;
    let doc = persist::get_document(&state.pool, id).await?.ok_or(AppError::NotFound)?;
    access::resolve(&state.pool, &viewer, doc.project_id).await?.ok_or(AppError::NotFound)?;
    let end_db = check_model(&body.model)?;
    if probe().await.is_none() {
        return Err(AppError::Api(StatusCode::NOT_IMPLEMENTED, "no_openems", "This server cannot run openEMS (it is not installed here).".into()));
    }
    let job = Uuid::new_v4();
    let stop = Arc::new(tokio::sync::Notify::new());
    let queued = {
        let mut jobs = JOBS.lock().unwrap();
        prune(&mut jobs);
        if let Some((other, _)) = jobs.iter().find(|(_, j)| j.owner == owner && !j.state.finished()) {
            return Err(AppError::Api(StatusCode::TOO_MANY_REQUESTS, "em_busy", format!("You already have a simulation running ({other}). Wait for it or stop it first.")));
        }
        let ahead = jobs.values().filter(|j| !j.state.finished()).count();
        jobs.insert(job, Job { owner, doc: id, state: JobState::Queued, phase: "queued".into(), progress: 0.0, mesh: None, log: VecDeque::new(), result: None, error: None,
            created: Instant::now(), started: None, ended: None, end_db, peak_seen: false, stop: stop.clone() });
        ahead
    };
    tokio::spawn(run(job, body.model, stop));
    Ok((StatusCode::ACCEPTED, Json(json!({ "job": job, "queued": queued }))))
}

fn update(job: Uuid, f: impl FnOnce(&mut Job)) {
    if let Some(j) = JOBS.lock().unwrap().get_mut(&job) {
        f(j);
    }
}

fn finish(job: Uuid, st: JobState, result: Option<Value>, error: Option<String>) {
    update(job, |j| {
        if j.state.finished() {
            return;
        }
        j.state = st;
        j.result = result;
        j.error = error;
        j.ended = Some(Instant::now());
        if st == JobState::Done {
            j.progress = 1.0;
            j.phase = "done".into();
        }
    });
}

/// One line of the runner's output into the job's progress.
fn follow(j: &mut Job, line: &str) {
    let line = line.trim_end();
    if line.is_empty() {
        return;
    }
    if let Some(rest) = line.strip_prefix("JEM ") {
        let (what, arg) = rest.split_once(' ').unwrap_or((rest, ""));
        match what {
            "phase" => {
                j.phase = arg.to_string();
                j.progress = j.progress.max(match arg {
                    "model" => 0.02,
                    "solve" => 0.08,
                    "ports" => 0.92,
                    "farfield" => 0.95,
                    _ => 0.0,
                });
            }
            "mesh" => j.mesh = serde_json::from_str(arg).ok(),
            "error" => j.error = Some(serde_json::from_str::<String>(arg).unwrap_or_else(|_| arg.to_string())),
            _ => {}
        }
    } else if line.contains("Timestep:") && line.contains("dB)") {
        // "[@ 12s] Timestep: 4446 || Speed: ... || Energy: ~6.67e-16 (- 4.93dB)": the energy rises to its peak (0 dB)
        // and then falls towards the end criterion
        if let Some(db) = line.rsplit_once('(').and_then(|(_, t)| t.trim_end_matches(')').trim_end_matches("dB").replace(['-', ' '], "").parse::<f64>().ok()) {
            if db > 0.5 {
                j.peak_seen = true;
            }
            if j.peak_seen {
                let solved = (db / j.end_db).clamp(0.0, 1.0);
                j.progress = j.progress.max(0.08 + 0.84 * solved);
            }
        }
    }
    if j.log.len() >= LOG_LINES {
        j.log.pop_front();
    }
    j.log.push_back(line.chars().take(300).collect());
}

async fn run(job: Uuid, model: Value, stop: Arc<tokio::sync::Notify>) {
    let permit = tokio::select! {
        p = RUNS.acquire() => match p { Ok(p) => p, Err(_) => return finish(job, JobState::Failed, None, Some("the queue is closed".into())) },
        _ = stop.notified() => return finish(job, JobState::Cancelled, None, None),
    };
    update(job, |j| {
        j.state = JobState::Running;
        j.phase = "starting".into();
        j.started = Some(Instant::now());
    });
    let work = WorkDir(std::env::temp_dir().join(format!("junction-em-{job}")));
    let res = async {
        tokio::fs::create_dir_all(&work.0).await?;
        tokio::fs::write(work.0.join("junction_em.py"), RUNNER).await?;
        tokio::fs::write(work.0.join("model.json"), serde_json::to_vec(&model)?).await?;
        anyhow::Ok(())
    }
    .await;
    if let Err(e) = res {
        return finish(job, JobState::Failed, None, Some(format!("could not prepare the run: {e}")));
    }
    let timeout = Duration::from_secs(std::env::var("KC_EM_TIMEOUT_S").ok().and_then(|v| v.parse().ok()).unwrap_or(1800));
    let mut cmd = tokio::process::Command::new(python());
    cmd.arg("-I").arg(work.0.join("junction_em.py")).arg(work.0.join("model.json")).arg(work.0.join("sim"))
        .current_dir(&work.0)
        .env("PYTHONUNBUFFERED", "1")
        .env("JEM_THREADS", std::env::var("KC_EM_THREADS").unwrap_or_default())
        .env("MPLBACKEND", "Agg")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    let mut child = match cmd.spawn() {
        Ok(c) => c,
        Err(e) => return finish(job, JobState::Failed, None, Some(format!("openEMS could not be started: {e}"))),
    };
    let out = child.stdout.take().map(|s| BufReader::new(s).lines());
    let err = child.stderr.take().map(|s| BufReader::new(s).lines());
    async fn pump<R: tokio::io::AsyncRead + Unpin>(job: Uuid, lines: Option<tokio::io::Lines<BufReader<R>>>) {
        if let Some(mut lines) = lines {
            while let Ok(Some(l)) = lines.next_line().await {
                update(job, |j| follow(j, &l));
            }
        }
    }
    let read = async move { tokio::join!(pump(job, out), pump(job, err)); };
    let outcome = tokio::select! {
        r = async { read.await; child.wait().await } => Some(r),
        _ = tokio::time::sleep(timeout) => None,
        _ = stop.notified() => { let _ = child.kill().await; return finish(job, JobState::Cancelled, None, None); }
    };
    drop(permit);
    match outcome {
        None => {
            let _ = child.kill().await;
            finish(job, JobState::Failed, None, Some(format!("the simulation did not finish in {} minutes and was stopped; use a lower quality or a smaller region", timeout.as_secs() / 60)))
        }
        Some(Ok(status)) if status.success() => match tokio::fs::read(work.0.join("sim").join("result.json")).await.ok().and_then(|b| serde_json::from_slice::<Value>(&b).ok()) {
            Some(v) => finish(job, JobState::Done, Some(v), None),
            None => finish(job, JobState::Failed, None, Some("openEMS finished without a result".into())),
        },
        Some(r) => {
            let said = JOBS.lock().unwrap().get(&job).and_then(|j| j.error.clone().or_else(|| j.log.back().cloned()));
            finish(job, JobState::Failed, None, Some(said.unwrap_or_else(|| format!("openEMS stopped ({r:?})"))))
        }
    }
}

fn view(id: Uuid, j: &Job) -> Value {
    let secs = |a: Option<Instant>, b: Option<Instant>| a.map(|a| b.unwrap_or_else(Instant::now).duration_since(a).as_secs_f64().round());
    json!({
        "job": id, "document": j.doc, "state": j.state.as_str(), "phase": j.phase, "progress": (j.progress * 1000.0).round() / 1000.0,
        "mesh": j.mesh, "log": j.log.iter().rev().take(8).rev().collect::<Vec<_>>(), "result": j.result, "error": j.error,
        "waited_s": secs(Some(j.created), j.started.or(j.ended)), "ran_s": secs(j.started, j.ended),
    })
}

fn mine(viewer: &Viewer, job: Uuid) -> AppResult<i64> {
    let me = viewer.user_id().ok_or(AppError::Unauthorized)?;
    let jobs = JOBS.lock().unwrap();
    match jobs.get(&job) {
        Some(j) if j.owner == me => Ok(me),
        _ => Err(AppError::NotFound),
    }
}

async fn status(viewer: Viewer, Path(job): Path<Uuid>) -> AppResult<Json<Value>> {
    mine(&viewer, job)?;
    let jobs = JOBS.lock().unwrap();
    Ok(Json(view(job, jobs.get(&job).ok_or(AppError::NotFound)?)))
}

async fn cancel(viewer: Viewer, Path(job): Path<Uuid>) -> AppResult<Json<Value>> {
    mine(&viewer, job)?;
    let stop = JOBS.lock().unwrap().get(&job).map(|j| (j.stop.clone(), j.state));
    if let Some((stop, st)) = stop {
        if !st.finished() {
            stop.notify_one();
            // a queued run waits on the queue's permit and notices at once; a running one is killed by its task
        }
    }
    Ok(Json(json!({ "job": job, "stopping": true })))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn job(end_db: f64) -> Job {
        Job { owner: 1, doc: Uuid::nil(), state: JobState::Running, phase: String::new(), progress: 0.0, mesh: None, log: VecDeque::new(), result: None, error: None,
            created: Instant::now(), started: None, ended: None, end_db, peak_seen: false, stop: Arc::new(tokio::sync::Notify::new()) }
    }

    #[test]
    fn progress_follows_the_energy() {
        let mut j = job(40.0);
        follow(&mut j, "JEM phase solve");
        assert!((j.progress - 0.08).abs() < 1e-9);
        follow(&mut j, "[@        4s] Timestep:         1170 || Speed:  184.7 MC/s (  270 TS/s) || Energy: ~3.45e-20 (- 0.00dB)");
        assert!((j.progress - 0.08).abs() < 1e-9, "the energy is still rising");
        follow(&mut j, "[@       12s] Timestep:         4446 || Speed:  320.1 MC/s (  468 TS/s) || Energy: ~6.67e-16 (-20.00dB)");
        assert!((j.progress - (0.08 + 0.84 * 0.5)).abs() < 1e-6, "{}", j.progress);
        follow(&mut j, r#"JEM mesh {"cells": 10}"#);
        assert_eq!(j.mesh.as_ref().and_then(|m| m.get("cells")).and_then(Value::as_i64), Some(10));
        follow(&mut j, r#"JEM error "no port""#);
        assert_eq!(j.error.as_deref(), Some("no port"));
    }

    #[test]
    fn models_are_checked() {
        let ok = json!({ "fmin": 1e9, "fmax": 3e9, "ports": [{}], "region": [0, 0, 10, 10], "quality": "draft" });
        assert_eq!(check_model(&ok).unwrap(), 30.0);
        assert!(check_model(&json!({ "fmin": 3e9, "fmax": 1e9, "ports": [{}], "region": [0, 0, 1, 1] })).is_err());
        assert!(check_model(&json!({ "fmin": 1e9, "fmax": 3e9, "ports": [], "region": [0, 0, 1, 1] })).is_err());
        assert!(check_model(&json!({ "fmin": 1e9, "fmax": 3e9, "ports": [{}], "region": [0, 0, 1] })).is_err());
    }
}
