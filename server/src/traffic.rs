//! What the server sends out, counted since it started: HTTP response bodies by route (after compression,
//! so the figures are what leaves the machine) and WebSocket messages.  Shown on the admin statistics
//! (`/api/admin/stats` → `traffic`), so a rise in the host's network egress can be traced to what caused it.

use std::collections::HashMap;
use std::pin::Pin;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::task::{Context, Poll};

use axum::body::{Body, Bytes};
use axum::response::Response;
use serde_json::{json, Value};

#[derive(Default)]
struct Counter {
    requests: AtomicU64,
    bytes: AtomicU64,
}

/// At most this many routes are told apart; the rest are counted as "other".
const MAX_ROUTES: usize = 300;

fn routes() -> &'static Mutex<HashMap<String, Arc<Counter>>> {
    static R: OnceLock<Mutex<HashMap<String, Arc<Counter>>>> = OnceLock::new();
    R.get_or_init(Default::default)
}

static WS_MESSAGES: AtomicU64 = AtomicU64::new(0);
static WS_BYTES: AtomicU64 = AtomicU64::new(0);

/// One message sent down a WebSocket.
pub fn ws_sent(bytes: usize) {
    WS_MESSAGES.fetch_add(1, Ordering::Relaxed);
    WS_BYTES.fetch_add(bytes as u64, Ordering::Relaxed);
}

/// A path with its ids taken out, so `/api/docs/<uuid>/file` and every other document count as one route.
fn route_of(path: &str) -> String {
    let mut out = String::new();
    for (i, seg) in path.split('/').filter(|s| !s.is_empty()).enumerate() {
        if i >= 4 {
            out.push_str("/…");
            break;
        }
        out.push('/');
        let id_like = seg.len() >= 16 && seg.chars().filter(|c| c.is_ascii_hexdigit() || *c == '-').count() * 10 >= seg.len() * 9
            || seg.chars().all(|c| c.is_ascii_digit());
        // static files keep their names (a large bundle is exactly what this should show)
        if id_like && !path.starts_with("/static/") {
            out.push_str(":id");
        } else {
            out.extend(seg.chars().take(48));
        }
    }
    if out.is_empty() {
        out.push('/');
    }
    out
}

fn counter_for(path: &str) -> Arc<Counter> {
    let key = route_of(path);
    let mut r = routes().lock().unwrap();
    if let Some(c) = r.get(&key) {
        return c.clone();
    }
    let key = if r.len() >= MAX_ROUTES { "other".to_string() } else { key };
    r.entry(key).or_default().clone()
}

/// Counts each response body as it is sent.  Sits outside the compression layer.
pub async fn count(req: axum::extract::Request, next: axum::middleware::Next) -> Response {
    let counter = counter_for(req.uri().path());
    counter.requests.fetch_add(1, Ordering::Relaxed);
    let res = next.run(req).await;
    let (parts, body) = res.into_parts();
    Response::from_parts(parts, Body::new(Counted { inner: body, counter }))
}

struct Counted {
    inner: Body,
    counter: Arc<Counter>,
}

impl http_body::Body for Counted {
    type Data = Bytes;
    type Error = axum::Error;

    fn poll_frame(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Option<Result<http_body::Frame<Bytes>, axum::Error>>> {
        let polled = Pin::new(&mut self.inner).poll_frame(cx);
        if let Poll::Ready(Some(Ok(frame))) = &polled {
            if let Some(data) = frame.data_ref() {
                self.counter.bytes.fetch_add(data.len() as u64, Ordering::Relaxed);
            }
        }
        polled
    }

    fn is_end_stream(&self) -> bool {
        self.inner.is_end_stream()
    }

    fn size_hint(&self) -> http_body::SizeHint {
        self.inner.size_hint()
    }
}

/// The counts so far, largest first.
pub fn snapshot() -> Value {
    let mut rows: Vec<(String, u64, u64)> = routes()
        .lock()
        .unwrap()
        .iter()
        .map(|(k, c)| (k.clone(), c.requests.load(Ordering::Relaxed), c.bytes.load(Ordering::Relaxed)))
        .collect();
    rows.sort_by(|a, b| b.2.cmp(&a.2));
    let http_bytes: u64 = rows.iter().map(|r| r.2).sum();
    json!({
        "since": started().to_rfc3339(),
        "httpBytes": http_bytes,
        "wsMessages": WS_MESSAGES.load(Ordering::Relaxed),
        "wsBytes": WS_BYTES.load(Ordering::Relaxed),
        "routes": rows.iter().take(40).map(|(k, n, b)| json!({ "route": k, "requests": n, "bytes": b })).collect::<Vec<_>>(),
    })
}

pub fn started() -> chrono::DateTime<chrono::Utc> {
    static AT: OnceLock<chrono::DateTime<chrono::Utc>> = OnceLock::new();
    *AT.get_or_init(chrono::Utc::now)
}

/// Resident memory of this server and of every other process in its container (Node tool hosts,
/// kicad-cli, openEMS), from /proc.  Empty off Linux.
pub fn memory() -> Value {
    let me = std::process::id();
    let mut procs = Vec::new();
    if let Ok(dir) = std::fs::read_dir("/proc") {
        for e in dir.flatten() {
            let Some(pid) = e.file_name().to_str().and_then(|s| s.parse::<u32>().ok()) else { continue };
            let Ok(status) = std::fs::read_to_string(format!("/proc/{pid}/status")) else { continue };
            let field = |name: &str| status.lines().find_map(|l| l.strip_prefix(name)).map(str::trim).unwrap_or("");
            let rss_kb: u64 = field("VmRSS:").split_whitespace().next().and_then(|v| v.parse().ok()).unwrap_or(0);
            if rss_kb == 0 {
                continue;
            }
            procs.push(json!({ "pid": pid, "name": field("Name:"), "rssMb": rss_kb / 1024, "self": pid == me }));
        }
    }
    procs.sort_by_key(|p| std::cmp::Reverse(p["rssMb"].as_u64().unwrap_or(0)));
    let total: u64 = procs.iter().map(|p| p["rssMb"].as_u64().unwrap_or(0)).sum();
    json!({
        "totalRssMb": total,
        "toolHosts": crate::mcp::hosts().pids().len(),
        "processes": procs,
    })
}
