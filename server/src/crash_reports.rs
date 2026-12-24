//! Desktop crash reports (common/crash_log.cpp in the desktop app).  When the app crashes, or an error escapes an
//! event handler, it writes a short text report: a header of `key: value` lines (version, build, os, program, kind,
//! fatal, message, ...), then `--- recent actions` and `--- stack` sections.  It sends the reports on its next start,
//! without signing in.  Reports with the same fingerprint are one bug, which a maintainer marks open, fixed or ignored.
//!
//! - `POST /api/desktop/crash-reports` — the report as text/plain (at most 256 KB)
//! - `GET  /api/admin/crash-reports?status=&version=&q=&limit=` — bugs, most recent first, with counts (admins)
//! - `GET  /api/admin/crash-reports/{id}` — one report in full (admins)
//! - `GET  /api/admin/crash-reports/bugs/{fingerprint}` — one bug: its reports, newest first (admins)
//! - `PATCH /api/admin/crash-reports/bugs/{fingerprint}` — `{status?, note?, fixed_in?}` (admins)

use std::collections::HashMap;
use std::sync::Mutex;
use std::time::{Duration, Instant};

use axum::extract::{DefaultBodyLimit, Path, Query, State};
use axum::http::{HeaderMap, StatusCode};
use axum::routing::{get, post};
use axum::{Json, Router};
use serde::Deserialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use sqlx::Row;

use crate::auth::AuthUser;
use crate::error::{AppError, AppResult};
use crate::AppState;

pub const MAX_REPORT_BYTES: usize = 256 * 1024;
/// Reports one address may send in an hour, and all of them together: enough for a bad day, not for a flood.
const PER_ADDRESS_PER_HOUR: usize = 30;
const ALL_PER_HOUR: usize = 2000;
/// Reports kept for each bug (the newest); the count goes on.
const KEEP_PER_BUG: i64 = 50;
pub const STATUSES: &[&str] = &["open", "fixed", "ignored"];

pub fn routes() -> Router<AppState> {
    Router::new()
        .route("/api/desktop/crash-reports", post(submit).layer(DefaultBodyLimit::max(MAX_REPORT_BYTES + 4096)))
        .route("/api/admin/crash-reports", get(list))
        .route("/api/admin/crash-reports/{id}", get(get_one))
        .route("/api/admin/crash-reports/bugs/{fingerprint}", get(get_bug).patch(set_bug))
}

/// A report's header: the `key: value` lines before the first `---` line.
#[derive(Debug, Default, PartialEq)]
pub struct Header {
    pub kind: String,
    pub fatal: bool,
    pub message: String,
    pub version: String,
    pub build: String,
    pub os: String,
    pub program: String,
}

pub fn parse_header(report: &str) -> Option<Header> {
    let mut lines = report.lines();
    if !lines.next()?.starts_with("Junction crash report") {
        return None;
    }
    let mut h = Header::default();
    for line in lines {
        if line.starts_with("---") {
            break;
        }
        let Some((k, v)) = line.split_once(": ") else { continue };
        let v = clip(v.trim(), 2000);
        match k.trim() {
            "kind" => h.kind = clip(&v, 40),
            "fatal" => h.fatal = v == "yes",
            "message" => h.message = v,
            "version" => h.version = clip(&v, 40),
            "build" => h.build = clip(&v, 120),
            "os" => h.os = clip(&v, 200),
            "program" => h.program = clip(&v, 40),
            _ => {}
        }
    }
    Some(h)
}

fn clip(s: &str, max: usize) -> String {
    s.chars().filter(|c| !c.is_control()).take(max).collect()
}

/// The first frame of the stack that is Junction's own code (not the C library, the crash handler or wx's loop),
/// with its address offset taken out: the same crash in another run has the same top frame.
fn top_frame(report: &str) -> String {
    let Some((_, stack)) = report.split_once("--- stack\n") else { return String::new() };
    const SKIP: &[&str] = &["libsystem", "libc.so", "libc++", "libstdc++", "ntdll", "KERNELBASE", "kernel32", "crash_log", "CRASH_LOG", "_sigtramp", "__restore_rt", "backtrace", "abort", "raise", "pthread_kill", "libunwind", "ucrtbase", "VCRUNTIME"];
    stack
        .lines()
        .find(|l| !l.trim().is_empty() && !SKIP.iter().any(|s| l.contains(s)))
        .map(|l| normalise(l))
        .unwrap_or_default()
}

/// Numbers, hex addresses and quoted values out, so two reports of one bug match.
pub fn normalise(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut in_quote = false;
    let mut chars = s.chars().peekable();
    while let Some(c) = chars.next() {
        if c == '"' || c == '\'' {
            in_quote = !in_quote;
            out.push('"');
            continue;
        }
        if in_quote {
            continue;
        }
        if c == '0' && chars.peek() == Some(&'x') {
            chars.next();
            while chars.peek().is_some_and(|d| d.is_ascii_hexdigit()) {
                chars.next();
            }
            out.push('#');
            continue;
        }
        if c.is_ascii_digit() {
            while chars.peek().is_some_and(|d| d.is_ascii_digit() || *d == '.') {
                chars.next();
            }
            out.push('#');
            continue;
        }
        out.push(c);
    }
    out.split_whitespace().collect::<Vec<_>>().join(" ")
}

pub fn fingerprint(h: &Header, report: &str) -> String {
    let mut sha = Sha256::new();
    sha.update(h.kind.as_bytes());
    sha.update(b"\n");
    sha.update(normalise(&h.message).as_bytes());
    sha.update(b"\n");
    // a fatal crash's message is only the signal: its top frame says which bug
    if h.fatal {
        sha.update(top_frame(report).as_bytes());
    }
    sha.finalize()[..8].iter().map(|b| format!("{b:02x}")).collect()
}

struct Limits {
    window: Instant,
    all: usize,
    by_address: HashMap<String, usize>,
}

fn allowed(address: &str) -> bool {
    static LIMITS: Mutex<Option<Limits>> = Mutex::new(None);
    let mut guard = LIMITS.lock().unwrap_or_else(|e| e.into_inner());
    let l = guard.get_or_insert_with(|| Limits { window: Instant::now(), all: 0, by_address: HashMap::new() });
    if l.window.elapsed() > Duration::from_secs(3600) {
        *l = Limits { window: Instant::now(), all: 0, by_address: HashMap::new() };
    }
    let n = l.by_address.entry(address.to_string()).or_insert(0);
    if *n >= PER_ADDRESS_PER_HOUR || l.all >= ALL_PER_HOUR {
        return false;
    }
    *n += 1;
    l.all += 1;
    true
}

/// POST /api/desktop/crash-reports
pub async fn submit(State(state): State<AppState>, headers: HeaderMap, body: String) -> AppResult<(StatusCode, Json<Value>)> {
    if body.len() > MAX_REPORT_BYTES {
        return Err(AppError::Api(StatusCode::PAYLOAD_TOO_LARGE, "too_large", "a crash report is at most 256 KB".into()));
    }
    let Some(h) = parse_header(&body) else {
        return Err(AppError::BadRequest("not a Junction crash report".into()));
    };
    // only to count, never kept
    let address = headers
        .get("x-forwarded-for")
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.split(',').next())
        .unwrap_or("")
        .trim()
        .to_string();
    if !allowed(&address) {
        return Err(AppError::Api(StatusCode::TOO_MANY_REQUESTS, "too_many", "too many crash reports from here; the rest can wait".into()));
    }
    let fp = fingerprint(&h, &body);
    let report: String = body.chars().filter(|c| *c == '\n' || *c == '\t' || !c.is_control()).collect();
    let pool = &state.pool;
    let id: i64 = sqlx::query_scalar(
        "INSERT INTO crash_reports (fingerprint, kind, fatal, message, version, build, os, program, report)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING id",
    )
    .bind(&fp)
    .bind(&h.kind)
    .bind(h.fatal)
    .bind(&h.message)
    .bind(&h.version)
    .bind(&h.build)
    .bind(&h.os)
    .bind(&h.program)
    .bind(&report)
    .fetch_one(pool)
    .await?;
    // A fixed bug reported again from the version it was fixed in, or a later one, opens again.
    sqlx::query("INSERT INTO crash_bugs (fingerprint) VALUES ($1) ON CONFLICT (fingerprint) DO NOTHING").bind(&fp).execute(pool).await?;
    let fixed_in: Option<String> =
        sqlx::query_scalar("SELECT fixed_in FROM crash_bugs WHERE fingerprint = $1 AND status = 'fixed'").bind(&fp).fetch_optional(pool).await?;
    if let Some(fixed_in) = fixed_in {
        if reopens(&fixed_in, &h.version) {
            sqlx::query(
                "UPDATE crash_bugs SET status = 'open', updated_at = now(),
                     note = CASE WHEN note = '' THEN 'Seen again in ' || $2 ELSE note || ' · seen again in ' || $2 END
                 WHERE fingerprint = $1",
            )
            .bind(&fp)
            .bind(&h.version)
            .execute(pool)
            .await?;
        }
    }
    // Keep the newest reports of each bug; the old ones add nothing.
    sqlx::query(
        "DELETE FROM crash_reports WHERE fingerprint = $1 AND id NOT IN
         (SELECT id FROM crash_reports WHERE fingerprint = $1 ORDER BY id DESC LIMIT $2)",
    )
    .bind(&fp)
    .bind(KEEP_PER_BUG)
    .execute(pool)
    .await?;
    tracing::info!(id, fingerprint = %fp, kind = %h.kind, version = %h.version, "desktop crash report: {}", h.message);
    Ok((StatusCode::CREATED, Json(json!({ "id": id, "bug": fp }))))
}

/// Whether a report from `version` reopens a bug marked fixed in `fixed_in`: the same version or a later one
/// (an older install still crashing is expected).  Without a fixed-in version, any new report reopens it.
pub fn reopens(fixed_in: &str, version: &str) -> bool {
    let parts = |v: &str| -> Vec<u64> { v.split(|c: char| !c.is_ascii_digit()).filter(|p| !p.is_empty()).take(3).map(|p| p.parse().unwrap_or(0)).collect() };
    if fixed_in.trim().is_empty() {
        return true;
    }
    if version.trim().is_empty() {
        return false;
    }
    parts(version) >= parts(fixed_in)
}

fn require_admin(user: &crate::persist::User) -> AppResult<()> {
    if crate::plugins::is_admin(&user.login) {
        Ok(())
    } else {
        Err(AppError::Api(StatusCode::FORBIDDEN, "not_admin", "only this server's administrators can read crash reports".into()))
    }
}

#[derive(Deserialize)]
pub struct ListQuery {
    #[serde(default)]
    pub status: Option<String>,
    #[serde(default)]
    pub version: Option<String>,
    #[serde(default)]
    pub q: Option<String>,
    #[serde(default)]
    pub limit: Option<i64>,
}

/// The bugs, most recently reported first.  Also used by the admin dashboard's statistics.
pub async fn bugs(pool: &sqlx::PgPool, q: &ListQuery) -> AppResult<Value> {
    let limit = q.limit.unwrap_or(50).clamp(1, 500);
    let status = q.status.clone().filter(|s| STATUSES.contains(&s.as_str()));
    let rows = sqlx::query(
        "WITH g AS (
            SELECT fingerprint, count(*)::bigint AS reports, max(created_at) AS last_seen, min(created_at) AS first_seen,
                   max(id) AS latest, array_agg(DISTINCT version) AS versions, array_agg(DISTINCT split_part(os, ' ', 1)) AS systems,
                   count(*) FILTER (WHERE created_at > now() - interval '7 days')::bigint AS week
            FROM crash_reports
            WHERE ($2::text IS NULL OR version = $2)
            GROUP BY fingerprint)
         SELECT g.*, r.kind, r.fatal, r.message, r.program, COALESCE(b.status, 'open') AS status, COALESCE(b.note, '') AS note,
                COALESCE(b.fixed_in, '') AS fixed_in
         FROM g JOIN crash_reports r ON r.id = g.latest
         LEFT JOIN crash_bugs b ON b.fingerprint = g.fingerprint
         WHERE ($1::text IS NULL OR COALESCE(b.status, 'open') = $1)
           AND ($3::text IS NULL OR r.message ILIKE '%' || $3 || '%' OR r.report ILIKE '%' || $3 || '%')
         ORDER BY g.last_seen DESC LIMIT $4",
    )
    .bind(&status)
    .bind(q.version.as_deref().filter(|v| !v.is_empty()))
    .bind(q.q.as_deref().map(str::trim).filter(|v| !v.is_empty()))
    .bind(limit)
    .fetch_all(pool)
    .await?;
    let t = |r: &sqlx::postgres::PgRow, c: &str| r.get::<chrono::DateTime<chrono::Utc>, _>(c).to_rfc3339();
    let list: Vec<Value> = rows
        .iter()
        .map(|r| {
            json!({
                "bug": r.get::<String, _>("fingerprint"), "kind": r.get::<String, _>("kind"), "fatal": r.get::<bool, _>("fatal"),
                "message": r.get::<String, _>("message"), "program": r.get::<String, _>("program"),
                "reports": r.get::<i64, _>("reports"), "lastWeek": r.get::<i64, _>("week"),
                "firstSeen": t(r, "first_seen"), "lastSeen": t(r, "last_seen"), "latest": r.get::<i64, _>("latest"),
                "versions": r.get::<Vec<String>, _>("versions"), "systems": r.get::<Vec<String>, _>("systems"),
                "status": r.get::<String, _>("status"), "note": r.get::<String, _>("note"), "fixedIn": r.get::<String, _>("fixed_in"),
            })
        })
        .collect();
    let totals = sqlx::query(
        "SELECT count(*)::bigint, count(*) FILTER (WHERE created_at > now() - interval '7 days')::bigint,
                count(DISTINCT fingerprint)::bigint FROM crash_reports",
    )
    .fetch_one(pool)
    .await?;
    Ok(json!({
        "bugs": list,
        "reports": totals.get::<i64, _>(0), "reportsLastWeek": totals.get::<i64, _>(1), "distinctBugs": totals.get::<i64, _>(2),
    }))
}

/// GET /api/admin/crash-reports
pub async fn list(State(state): State<AppState>, AuthUser(user): AuthUser, Query(q): Query<ListQuery>) -> AppResult<Json<Value>> {
    require_admin(&user)?;
    Ok(Json(bugs(&state.pool, &q).await?))
}

fn report_json(r: &sqlx::postgres::PgRow, full: bool) -> Value {
    let mut v = json!({
        "id": r.get::<i64, _>("id"), "bug": r.get::<String, _>("fingerprint"), "kind": r.get::<String, _>("kind"),
        "fatal": r.get::<bool, _>("fatal"), "message": r.get::<String, _>("message"), "version": r.get::<String, _>("version"),
        "build": r.get::<String, _>("build"), "os": r.get::<String, _>("os"), "program": r.get::<String, _>("program"),
        "received": r.get::<chrono::DateTime<chrono::Utc>, _>("created_at").to_rfc3339(),
    });
    if full {
        v["report"] = json!(r.get::<String, _>("report"));
    }
    v
}

/// GET /api/admin/crash-reports/{id}
pub async fn get_one(State(state): State<AppState>, AuthUser(user): AuthUser, Path(id): Path<i64>) -> AppResult<Json<Value>> {
    require_admin(&user)?;
    let r = sqlx::query("SELECT * FROM crash_reports WHERE id = $1").bind(id).fetch_optional(&state.pool).await?.ok_or(AppError::NotFound)?;
    Ok(Json(report_json(&r, true)))
}

/// GET /api/admin/crash-reports/bugs/{fingerprint}
pub async fn get_bug(State(state): State<AppState>, AuthUser(user): AuthUser, Path(fp): Path<String>) -> AppResult<Json<Value>> {
    require_admin(&user)?;
    let rows = sqlx::query("SELECT * FROM crash_reports WHERE fingerprint = $1 ORDER BY id DESC LIMIT 50").bind(&fp).fetch_all(&state.pool).await?;
    if rows.is_empty() {
        return Err(AppError::NotFound);
    }
    let b = sqlx::query("SELECT status, note, fixed_in FROM crash_bugs WHERE fingerprint = $1").bind(&fp).fetch_optional(&state.pool).await?;
    Ok(Json(json!({
        "bug": fp,
        "status": b.as_ref().map(|r| r.get::<String, _>("status")).unwrap_or_else(|| "open".into()),
        "note": b.as_ref().map(|r| r.get::<String, _>("note")).unwrap_or_default(),
        "fixedIn": b.as_ref().map(|r| r.get::<String, _>("fixed_in")).unwrap_or_default(),
        "latest": report_json(&rows[0], true),
        "reports": rows.iter().map(|r| report_json(r, false)).collect::<Vec<_>>(),
    })))
}

#[derive(Deserialize)]
pub struct BugPatch {
    #[serde(default)]
    pub status: Option<String>,
    #[serde(default)]
    pub note: Option<String>,
    #[serde(default)]
    pub fixed_in: Option<String>,
}

/// PATCH /api/admin/crash-reports/bugs/{fingerprint}
pub async fn set_bug(State(state): State<AppState>, AuthUser(user): AuthUser, Path(fp): Path<String>, Json(p): Json<BugPatch>) -> AppResult<Json<Value>> {
    require_admin(&user)?;
    if let Some(s) = &p.status {
        if !STATUSES.contains(&s.as_str()) {
            return Err(AppError::BadRequest(format!("status is one of {}", STATUSES.join(", "))));
        }
    }
    let known: bool = sqlx::query_scalar("SELECT EXISTS (SELECT 1 FROM crash_reports WHERE fingerprint = $1)").bind(&fp).fetch_one(&state.pool).await?;
    if !known {
        return Err(AppError::NotFound);
    }
    let r = sqlx::query(
        "INSERT INTO crash_bugs (fingerprint, status, note, fixed_in) VALUES ($1, COALESCE($2, 'open'), COALESCE($3, ''), COALESCE($4, ''))
         ON CONFLICT (fingerprint) DO UPDATE SET status = COALESCE($2, crash_bugs.status), note = COALESCE($3, crash_bugs.note),
             fixed_in = COALESCE($4, crash_bugs.fixed_in), updated_at = now()
         RETURNING status, note, fixed_in",
    )
    .bind(&fp)
    .bind(&p.status)
    .bind(p.note.as_deref().map(|n| clip(n, 2000)))
    .bind(p.fixed_in.as_deref().map(|n| clip(n, 40)))
    .fetch_one(&state.pool)
    .await?;
    Ok(Json(json!({ "bug": fp, "status": r.get::<String, _>("status"), "note": r.get::<String, _>("note"), "fixedIn": r.get::<String, _>("fixed_in") })))
}

#[cfg(test)]
mod tests {
    use super::*;

    const SIGNAL: &str = "Junction crash report 1\nversion: 2.4.0\nbuild: 10.99.0-1-gabc\nos: macOS 15.1 64 bit\nprogram: pcbnew\nkind: signal\nfatal: yes\nmessage: SIGSEGV (invalid memory access)\n--- recent actions\n12:00:01 action: pcbnew.Control.boardSetup\n--- stack\n0   libkicommon.dylib  0x0000000100a1b2c3 CRASH_LOG::onFatalSignal(int) + 52\n1   libsystem_platform.dylib 0x00000001 _sigtramp + 56\n2   _pcbnew.kiface 0x000000010123abcd PANEL_SETUP_BOARD_STACKUP::onFabApply(wxCommandEvent&) + 120\n";

    #[test]
    fn header_is_read() {
        let h = parse_header(SIGNAL).unwrap();
        assert_eq!(h.kind, "signal");
        assert!(h.fatal);
        assert_eq!(h.version, "2.4.0");
        assert_eq!(h.program, "pcbnew");
        assert_eq!(h.message, "SIGSEGV (invalid memory access)");
        assert!(parse_header("hello").is_none());
    }

    #[test]
    fn same_bug_same_fingerprint() {
        let other = SIGNAL.replace("0x000000010123abcd", "0x0000000104567890").replace("+ 120", "+ 120").replace("2.4.0", "2.4.1");
        let a = fingerprint(&parse_header(SIGNAL).unwrap(), SIGNAL);
        let b = fingerprint(&parse_header(&other).unwrap(), &other);
        assert_eq!(a, b);
        let elsewhere = SIGNAL.replace("onFabApply", "onFabChoice");
        assert_ne!(a, fingerprint(&parse_header(&elsewhere).unwrap(), &elsewhere));
    }

    #[test]
    fn top_frame_skips_the_handler() {
        assert!(top_frame(SIGNAL).contains("PANEL_SETUP_BOARD_STACKUP::onFabApply"));
    }

    #[test]
    fn fixed_bugs_reopen_only_from_fixed_versions() {
        assert!(reopens("2.4.0", "2.4.0"));
        assert!(reopens("2.4.0", "2.5.1"));
        assert!(!reopens("2.4.0", "2.3.9"));
        assert!(reopens("", "2.3.0"));
    }

    #[test]
    fn messages_are_normalised() {
        assert_eq!(normalise("map::at at 0x7ffee1 index 42 of \"F.Cu\""), "map::at at # index # of \"\"");
    }
}
