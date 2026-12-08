//! Team webhooks (Enterprise plan; migration 0297): HTTPS endpoints a team's owners and admins register to hear
//! of what happens in the team.  Every team audit event can fire one (teams::audit calls `enqueue`), so
//! projects, releases, members, comments, invites, tokens and settings all reach the hooks that take them.
//!
//! - Events: the audit action, with a few given the names integrations expect: `project.created`,
//!   `project.moved` (`data.direction` in or out), `project.deleted`, `release.created`, `release.state`,
//!   `comment.created`; the rest keep the audit's name (`member.join`, `member.role`, `token.create`, …).
//!   A hook's filters are exact names, `prefix.*` or `*`.
//! - Signing: each hook has its own secret (`whsec_…`, shown when made or rotated).  Every POST carries
//!   `X-Junction-Timestamp: <unix seconds>` and `X-Junction-Signature: sha256=<hex HMAC-SHA256 of "<timestamp>.<body>">`,
//!   plus `X-Junction-Event` and `X-Junction-Delivery` (the delivery's id, the same on every retry).
//! - Deliveries are rows (`team_webhook_deliveries`), so retries survive a restart and any replica may send
//!   them: a failed attempt (not 2xx, or no answer in 10 s) is tried again after 1, 2, 4, … times the base delay
//!   (`KC_TEAMHOOK_BACKOFF_MS`, default one minute), `MAX_ATTEMPTS` in all.  A hook whose last `DISABLE_AFTER`
//!   deliveries all ran out of retries turns itself off (`webhook.disable` in the audit); turning it back on resets that.
//!
//! - `GET    /api/teams/{id}/webhooks` — admins: the hooks and the event names
//! - `POST   /api/teams/{id}/webhooks` — `{url, name?, events?}` → the hook and its `secret`
//! - `PATCH  /api/teams/{id}/webhooks/{hid}` — `{url?, name?, events?, enabled?, rotateSecret?}`
//! - `DELETE /api/teams/{id}/webhooks/{hid}`
//! - `POST   /api/teams/{id}/webhooks/{hid}/test` — send a `ping` now and answer with what the endpoint said
//! - `GET    /api/teams/{id}/webhooks/{hid}/deliveries` — the last 50 deliveries
//! - `POST   /api/teams/{id}/webhooks/{hid}/deliveries/{did}/redeliver` — send a delivery's payload again

use std::sync::OnceLock;
use std::time::{Duration, Instant};

use axum::extract::{Path, State};
use axum::http::StatusCode;
use axum::routing::{get, patch, post};
use axum::{Json, Router};
use serde::Deserialize;
use serde_json::{json, Value};
use sqlx::{PgPool, Row};
use tokio::sync::Notify;
use uuid::Uuid;

use crate::auth::AuthUser;
use crate::error::{AppError, AppResult};
use crate::persist::User;
use crate::teams::{self, TeamRole};
use crate::AppState;

pub const MAX_ATTEMPTS: i32 = 7;
pub const DISABLE_AFTER: i32 = 5;
const MAX_HOOKS: i64 = 20;
const BATCH: i64 = 20;

/// What the web app offers as filters.
pub const EVENTS: &[&str] = &[
    "*", "project.created", "project.moved", "project.deleted", "release.created", "release.state", "comment.created",
    "member.*", "invite.*", "team.*", "token.*", "webhook.*", "billing.*", "jira.*",
];

pub fn routes() -> Router<AppState> {
    Router::new()
        .route("/api/teams/{id}/webhooks", get(list).post(create))
        .route("/api/teams/{id}/webhooks/{hid}", patch(update).delete(remove))
        .route("/api/teams/{id}/webhooks/{hid}/test", post(test))
        .route("/api/teams/{id}/webhooks/{hid}/deliveries", get(deliveries))
        .route("/api/teams/{id}/webhooks/{hid}/deliveries/{did}/redeliver", post(redeliver))
}

fn backoff_ms() -> u64 {
    std::env::var("KC_TEAMHOOK_BACKOFF_MS").ok().and_then(|v| v.parse().ok()).filter(|&v: &u64| v >= 10).unwrap_or(60_000)
}

/// Milliseconds before the next try, after `done` failed attempts (1, 2, 4, … times the base).
pub fn retry_delay_ms(base: u64, done: i32) -> u64 {
    base.saturating_mul(1u64 << (done.clamp(1, 20) - 1))
}

/// The event name an audit action is sent as.
pub fn event_name(action: &str) -> &str {
    match action {
        "project.create" => "project.created",
        "project.join" | "project.leave" => "project.moved",
        "project.delete" => "project.deleted",
        "release.create" => "release.created",
        "comment.create" => "comment.created",
        a => a,
    }
}

/// Whether a hook's filters take an event (by its name or its audit action).
pub fn wants(filters: &[String], event: &str, action: &str) -> bool {
    filters.iter().any(|f| {
        let f = f.as_str();
        f == "*" || f == event || f == action
            || f.strip_suffix(".*").is_some_and(|p| event.strip_prefix(p).is_some_and(|r| r.starts_with('.')) || action.strip_prefix(p).is_some_and(|r| r.starts_with('.')))
    })
}

fn clean_filters(v: Option<Vec<String>>) -> AppResult<Vec<String>> {
    let list: Vec<String> = v.unwrap_or_else(|| vec!["*".into()]).into_iter().map(|s| s.trim().to_lowercase()).filter(|s| !s.is_empty()).collect();
    if list.is_empty() || list.len() > 30 {
        return Err(AppError::BadRequest("events is 1 to 30 event names, such as release.created, member.* or *".into()));
    }
    for f in &list {
        let body = f.strip_suffix(".*").unwrap_or(f);
        let ok = f == "*" || (f.len() <= 64 && !body.is_empty() && !body.starts_with('.') && !body.ends_with('.')
            && body.chars().all(|c| c.is_ascii_lowercase() || c == '.' || c == '_'));
        if !ok {
            return Err(AppError::BadRequest(format!("{f} is not an event filter (an event name, prefix.* or *)")));
        }
    }
    Ok(list)
}

fn wake() -> &'static Notify {
    static N: OnceLock<Notify> = OnceLock::new();
    N.get_or_init(Notify::new)
}

fn client() -> &'static reqwest::Client {
    static C: OnceLock<reqwest::Client> = OnceLock::new();
    C.get_or_init(|| reqwest::Client::builder().timeout(Duration::from_secs(10)).redirect(reqwest::redirect::Policy::none()).build().expect("http client"))
}

fn hex(b: &[u8]) -> String {
    b.iter().map(|x| format!("{x:02x}")).collect()
}

/// `sha256=<hex>` over `"<timestamp>.<body>"`.
pub fn signature(secret: &str, ts: i64, body: &[u8]) -> String {
    let mut msg = format!("{ts}.").into_bytes();
    msg.extend_from_slice(body);
    format!("sha256={}", hex(&crate::secrets::hmac_sha256(secret.as_bytes(), &msg)))
}

async fn payload(pool: &PgPool, team_id: Uuid, actor: Option<i64>, event: &str, action: &str, target: &str, data: Value) -> Result<Value, sqlx::Error> {
    let team = sqlx::query("SELECT name, slug FROM teams WHERE id = $1").bind(team_id).fetch_optional(pool).await?;
    let actor = match actor {
        Some(a) => sqlx::query("SELECT id, login, bot_team_id IS NOT NULL AS bot FROM users WHERE id = $1").bind(a).fetch_optional(pool).await?
            .map(|r| json!({ "id": r.get::<i64, _>("id"), "login": r.get::<String, _>("login"), "bot": r.get::<bool, _>("bot") })),
        None => None,
    };
    Ok(json!({
        "event": event, "action": action,
        "team": { "id": team_id, "name": team.as_ref().map(|t| t.get::<String, _>("name")), "slug": team.as_ref().map(|t| t.get::<String, _>("slug")) },
        "actor": actor, "target": target, "data": data, "occurredAt": chrono::Utc::now().to_rfc3339(),
    }))
}

async fn insert_delivery(pool: &PgPool, hook: i64, team: Uuid, event: &str, mut body: Value, status: &str) -> Result<Uuid, sqlx::Error> {
    let id = Uuid::new_v4();
    body["id"] = json!(id);
    sqlx::query("INSERT INTO team_webhook_deliveries (id, hook_id, team_id, event, payload, status) VALUES ($1, $2, $3, $4, $5, $6)")
        .bind(id).bind(hook).bind(team).bind(event).bind(&body).bind(status).execute(pool).await?;
    Ok(id)
}

/// Queue an audit event for the team's hooks that take it (teams::audit).  Never fails the action.
pub async fn enqueue(pool: &PgPool, team_id: Uuid, actor: Option<i64>, action: &str, target: &str, meta: &Value) {
    if let Err(e) = enqueue_inner(pool, team_id, actor, action, target, meta).await {
        tracing::warn!("team webhooks {action}: {e}");
    }
}

async fn enqueue_inner(pool: &PgPool, team_id: Uuid, actor: Option<i64>, action: &str, target: &str, meta: &Value) -> Result<(), sqlx::Error> {
    let hooks: Vec<(i64, Vec<String>)> = sqlx::query_as("SELECT id, events FROM team_webhooks WHERE team_id = $1 AND enabled").bind(team_id).fetch_all(pool).await?;
    let event = event_name(action);
    let take: Vec<i64> = hooks.into_iter().filter(|(_, f)| wants(f, event, action)).map(|(id, _)| id).collect();
    if take.is_empty() || !crate::billing::entitlements(pool, team_id).await?.webhooks {
        return Ok(());
    }
    let mut data = if meta.is_object() { meta.clone() } else { json!({ "meta": meta }) };
    match action {
        "project.join" => data["direction"] = json!("in"),
        "project.leave" => data["direction"] = json!("out"),
        _ => {}
    }
    let body = payload(pool, team_id, actor, event, action, target, data).await?;
    for h in take {
        insert_delivery(pool, h, team_id, event, body.clone(), "pending").await?;
    }
    wake().notify_one();
    Ok(())
}

/// One POST of a delivery: (HTTP status, error, milliseconds).
async fn send(state: &AppState, url: &str, sealed: &[u8], delivery: Uuid, event: &str, body: &Value) -> (Option<i32>, Option<String>, i32) {
    let started = Instant::now();
    let res: Result<i32, String> = async {
        let url = crate::secrets::vet_url(url).await.map_err(|e| e.to_string())?;
        let secret = crate::github::unseal_str(state, sealed).ok_or("the signing secret could not be read; rotate it")?;
        let bytes = serde_json::to_vec(body).map_err(|e| e.to_string())?;
        let ts = chrono::Utc::now().timestamp();
        let r = client().post(url)
            .header("content-type", "application/json").header("user-agent", "Junction-Webhook/1")
            .header("x-junction-event", event).header("x-junction-delivery", delivery.to_string())
            .header("x-junction-timestamp", ts.to_string()).header("x-junction-signature", signature(&secret, ts, &bytes))
            .body(bytes).send().await.map_err(|e| format!("could not reach the endpoint: {}", e.without_url()))?;
        Ok(r.status().as_u16() as i32)
    }
    .await;
    let ms = started.elapsed().as_millis().min(i32::MAX as u128) as i32;
    match res {
        Ok(s) if (200..300).contains(&s) => (Some(s), None, ms),
        Ok(s) => (Some(s), Some(format!("the endpoint answered {s}")), ms),
        Err(e) => (None, Some(e), ms),
    }
}

/// Start the sender: it wakes when an event is queued, and at least every half base delay (≤ 1 s) for retries.
pub fn start(state: AppState) {
    tokio::spawn(async move {
        let tick = Duration::from_millis((backoff_ms() / 2).clamp(50, 1000));
        let mut pruned = Instant::now() - Duration::from_secs(24 * 3600);
        loop {
            let _ = tokio::time::timeout(tick, wake().notified()).await;
            loop {
                match claim(&state.pool).await {
                    Ok(rows) => {
                        let n = rows.len() as i64;
                        for d in rows {
                            let state = state.clone();
                            tokio::spawn(async move { attempt(&state, d).await });
                        }
                        if n < BATCH {
                            break;
                        }
                    }
                    Err(e) => {
                        tracing::warn!("team webhooks: claiming deliveries: {e}");
                        break;
                    }
                }
            }
            if pruned.elapsed() > Duration::from_secs(24 * 3600) {
                pruned = Instant::now();
                let _ = sqlx::query("DELETE FROM team_webhook_deliveries WHERE created_at < now() - interval '30 days' AND status <> 'pending'").execute(&state.pool).await;
            }
        }
    });
}

struct Due {
    id: Uuid,
    hook: i64,
    event: String,
    payload: Value,
    attempts: i32,
}

/// Take due deliveries, leasing them for five minutes so no other replica sends them meanwhile.
async fn claim(pool: &PgPool) -> Result<Vec<Due>, sqlx::Error> {
    let rows = sqlx::query(
        "UPDATE team_webhook_deliveries SET next_attempt_at = now() + interval '5 minutes'
         WHERE id IN (SELECT id FROM team_webhook_deliveries WHERE status = 'pending' AND next_attempt_at <= now()
                      ORDER BY next_attempt_at LIMIT $1 FOR UPDATE SKIP LOCKED)
         RETURNING id, hook_id, event, payload, attempts",
    )
    .bind(BATCH)
    .fetch_all(pool)
    .await?;
    Ok(rows.iter().map(|r| Due { id: r.get("id"), hook: r.get("hook_id"), event: r.get("event"), payload: r.get("payload"), attempts: r.get("attempts") }).collect())
}

async fn attempt(state: &AppState, d: Due) {
    if let Err(e) = attempt_inner(state, d).await {
        tracing::warn!("team webhooks: delivery: {e}");
    }
}

async fn attempt_inner(state: &AppState, d: Due) -> Result<(), sqlx::Error> {
    let pool = &state.pool;
    let Some(hook) = sqlx::query("SELECT team_id, name, url, sealed_secret, enabled FROM team_webhooks WHERE id = $1").bind(d.hook).fetch_optional(pool).await? else {
        return Ok(());
    };
    if !hook.get::<bool, _>("enabled") {
        sqlx::query("UPDATE team_webhook_deliveries SET status = 'dead', last_error = 'the webhook is turned off' WHERE id = $1").bind(d.id).execute(pool).await?;
        return Ok(());
    }
    let (status, err, ms) = send(state, &hook.get::<String, _>("url"), &hook.get::<Vec<u8>, _>("sealed_secret"), d.id, &d.event, &d.payload).await;
    let attempts = d.attempts + 1;
    sqlx::query("UPDATE team_webhooks SET last_status = $2, last_error = $3, last_at = now() WHERE id = $1").bind(d.hook).bind(status).bind(err.as_deref()).execute(pool).await?;
    if err.is_none() {
        sqlx::query("UPDATE team_webhook_deliveries SET status = 'ok', attempts = $2, last_status = $3, last_error = NULL, duration_ms = $4, delivered_at = now() WHERE id = $1")
            .bind(d.id).bind(attempts).bind(status).bind(ms).execute(pool).await?;
        sqlx::query("UPDATE team_webhooks SET failures = 0 WHERE id = $1").bind(d.hook).execute(pool).await?;
        return Ok(());
    }
    if attempts < MAX_ATTEMPTS {
        let delay = retry_delay_ms(backoff_ms(), attempts) as f64 / 1000.0;
        sqlx::query("UPDATE team_webhook_deliveries SET attempts = $2, last_status = $3, last_error = $4, duration_ms = $5, next_attempt_at = now() + make_interval(secs => $6) WHERE id = $1")
            .bind(d.id).bind(attempts).bind(status).bind(err.as_deref()).bind(ms).bind(delay).execute(pool).await?;
        return Ok(());
    }
    sqlx::query("UPDATE team_webhook_deliveries SET status = 'dead', attempts = $2, last_status = $3, last_error = $4, duration_ms = $5 WHERE id = $1")
        .bind(d.id).bind(attempts).bind(status).bind(err.as_deref()).bind(ms).execute(pool).await?;
    let failures: i32 = sqlx::query_scalar("UPDATE team_webhooks SET failures = failures + 1 WHERE id = $1 RETURNING failures").bind(d.hook).fetch_one(pool).await?;
    if failures >= DISABLE_AFTER {
        let reason = format!("turned off after {failures} deliveries in a row failed every retry ({})", err.unwrap_or_default());
        let off = sqlx::query("UPDATE team_webhooks SET enabled = false, disabled_reason = $2 WHERE id = $1 AND enabled").bind(d.hook).bind(&reason).execute(pool).await?.rows_affected() > 0;
        if off {
            let team: Uuid = hook.get("team_id");
            teams::audit(pool, team, None, "webhook.disable", &hook.get::<String, _>("name"), json!({ "webhook": d.hook, "failures": failures })).await;
        }
    }
    Ok(())
}

// ---------------------------------------------------------------- endpoints

async fn manager(state: &AppState, team: Uuid, user: &User) -> AppResult<()> {
    teams::require(&state.pool, team, user.id, TeamRole::Admin).await?;
    if !crate::billing::entitlements(&state.pool, team).await?.webhooks {
        return Err(AppError::Api(StatusCode::PAYMENT_REQUIRED, "plan_required", "team webhooks come with the Enterprise plan".into()));
    }
    Ok(())
}

const HOOK_COLS: &str = "id, name, url, events, enabled, disabled_reason, failures, created_at, last_status, last_error, last_at";

fn hook_json(r: &sqlx::postgres::PgRow) -> Value {
    let t = |c: &str| r.get::<Option<chrono::DateTime<chrono::Utc>>, _>(c).map(|d| d.to_rfc3339());
    json!({
        "id": r.get::<i64, _>("id"), "name": r.get::<String, _>("name"), "url": r.get::<String, _>("url"), "events": r.get::<Vec<String>, _>("events"),
        "enabled": r.get::<bool, _>("enabled"), "disabledReason": r.get::<Option<String>, _>("disabled_reason"), "failures": r.get::<i32, _>("failures"),
        "createdAt": t("created_at"), "lastStatus": r.get::<Option<i32>, _>("last_status"), "lastError": r.get::<Option<String>, _>("last_error"), "lastAt": t("last_at"),
    })
}

async fn hook_row(state: &AppState, team: Uuid, hid: i64) -> AppResult<sqlx::postgres::PgRow> {
    sqlx::query(&format!("SELECT {HOOK_COLS} FROM team_webhooks WHERE id = $1 AND team_id = $2")).bind(hid).bind(team).fetch_optional(&state.pool).await?.ok_or(AppError::NotFound)
}

fn new_secret() -> String {
    let b: [u8; 24] = rand::random();
    format!("whsec_{}", hex(&b))
}

fn clip_name(n: &str) -> String {
    n.split_whitespace().collect::<Vec<_>>().join(" ").chars().take(80).collect()
}

async fn list(State(state): State<AppState>, AuthUser(user): AuthUser, Path(id): Path<Uuid>) -> AppResult<Json<Value>> {
    manager(&state, id, &user).await?;
    let rows = sqlx::query(&format!("SELECT {HOOK_COLS} FROM team_webhooks WHERE team_id = $1 ORDER BY id")).bind(id).fetch_all(&state.pool).await?;
    Ok(Json(json!({ "webhooks": rows.iter().map(hook_json).collect::<Vec<_>>(), "events": EVENTS, "maxAttempts": MAX_ATTEMPTS, "disableAfter": DISABLE_AFTER })))
}

#[derive(Deserialize)]
struct NewHook {
    url: String,
    #[serde(default)]
    name: String,
    events: Option<Vec<String>>,
}

async fn create(State(state): State<AppState>, AuthUser(user): AuthUser, Path(id): Path<Uuid>, Json(b): Json<NewHook>) -> AppResult<Json<Value>> {
    manager(&state, id, &user).await?;
    let url = crate::secrets::vet_url(&b.url).await?;
    let events = clean_filters(b.events)?;
    let n: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM team_webhooks WHERE team_id = $1").bind(id).fetch_one(&state.pool).await?;
    if n >= MAX_HOOKS {
        return Err(AppError::BadRequest(format!("a team has at most {MAX_HOOKS} webhooks")));
    }
    let secret = new_secret();
    let sealed = crate::github::seal(&state, secret.as_bytes())?;
    let name = clip_name(&b.name);
    let hid: i64 = sqlx::query_scalar("INSERT INTO team_webhooks (team_id, name, url, events, sealed_secret, created_by) VALUES ($1, $2, $3, $4, $5, $6) RETURNING id")
        .bind(id).bind(&name).bind(url.as_str()).bind(&events).bind(&sealed).bind(user.id).fetch_one(&state.pool).await?;
    teams::audit(&state.pool, id, Some(user.id), "webhook.create", if name.is_empty() { url.as_str() } else { &name }, json!({ "webhook": hid, "url": url.as_str(), "events": events })).await;
    let mut out = hook_json(&hook_row(&state, id, hid).await?);
    out["secret"] = json!(secret);
    Ok(Json(out))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct HookPatch {
    url: Option<String>,
    name: Option<String>,
    events: Option<Vec<String>>,
    enabled: Option<bool>,
    #[serde(default)]
    rotate_secret: bool,
}

async fn update(State(state): State<AppState>, AuthUser(user): AuthUser, Path((id, hid)): Path<(Uuid, i64)>, Json(b): Json<HookPatch>) -> AppResult<Json<Value>> {
    manager(&state, id, &user).await?;
    hook_row(&state, id, hid).await?;
    let url = match b.url.as_deref() { Some(u) => Some(crate::secrets::vet_url(u).await?.to_string()), None => None };
    let events = if b.events.is_some() { Some(clean_filters(b.events.clone())?) } else { None };
    let secret = b.rotate_secret.then(new_secret);
    let sealed = match &secret { Some(s) => Some(crate::github::seal(&state, s.as_bytes())?), None => None };
    sqlx::query(
        "UPDATE team_webhooks SET url = COALESCE($2, url), name = COALESCE($3, name), events = COALESCE($4, events),
            sealed_secret = COALESCE($5, sealed_secret), enabled = COALESCE($6, enabled),
            failures = CASE WHEN $6 THEN 0 ELSE failures END, disabled_reason = CASE WHEN $6 THEN NULL ELSE disabled_reason END
         WHERE id = $1",
    )
    .bind(hid).bind(url.as_deref()).bind(b.name.as_deref().map(clip_name)).bind(&events).bind(sealed).bind(b.enabled)
    .execute(&state.pool).await?;
    let r = hook_row(&state, id, hid).await?;
    teams::audit(&state.pool, id, Some(user.id), "webhook.update", &r.get::<String, _>("name"),
        json!({ "webhook": hid, "url": url, "events": events, "enabled": b.enabled, "rotated": secret.is_some() })).await;
    let mut out = hook_json(&r);
    if let Some(s) = secret {
        out["secret"] = json!(s);
    }
    Ok(Json(out))
}

async fn remove(State(state): State<AppState>, AuthUser(user): AuthUser, Path((id, hid)): Path<(Uuid, i64)>) -> AppResult<Json<Value>> {
    manager(&state, id, &user).await?;
    let r = hook_row(&state, id, hid).await?;
    sqlx::query("DELETE FROM team_webhooks WHERE id = $1").bind(hid).execute(&state.pool).await?;
    teams::audit(&state.pool, id, Some(user.id), "webhook.delete", &r.get::<String, _>("name"), json!({ "webhook": hid, "url": r.get::<String, _>("url") })).await;
    Ok(Json(json!({ "ok": true, "deleted": hid })))
}

/// A `ping` sent now, once (no retries, and it never counts towards turning the hook off).
async fn test(State(state): State<AppState>, AuthUser(user): AuthUser, Path((id, hid)): Path<(Uuid, i64)>) -> AppResult<Json<Value>> {
    manager(&state, id, &user).await?;
    hook_row(&state, id, hid).await?;
    let (url, sealed): (String, Vec<u8>) = sqlx::query_as("SELECT url, sealed_secret FROM team_webhooks WHERE id = $1").bind(hid).fetch_one(&state.pool).await?;
    let body = payload(&state.pool, id, Some(user.id), "ping", "ping", "", json!({ "webhook": hid })).await?;
    let did = insert_delivery(&state.pool, hid, id, "ping", body, "test").await?;
    let body: Value = sqlx::query_scalar("SELECT payload FROM team_webhook_deliveries WHERE id = $1").bind(did).fetch_one(&state.pool).await?;
    let (status, err, ms) = send(&state, &url, &sealed, did, "ping", &body).await;
    sqlx::query("UPDATE team_webhook_deliveries SET attempts = 1, last_status = $2, last_error = $3, duration_ms = $4, delivered_at = CASE WHEN $3 IS NULL THEN now() END WHERE id = $1")
        .bind(did).bind(status).bind(err.as_deref()).bind(ms).execute(&state.pool).await?;
    sqlx::query("UPDATE team_webhooks SET last_status = $2, last_error = $3, last_at = now() WHERE id = $1").bind(hid).bind(status).bind(err.as_deref()).execute(&state.pool).await?;
    Ok(Json(json!({ "ok": err.is_none(), "status": status, "error": err, "deliveryId": did, "durationMs": ms })))
}

async fn deliveries(State(state): State<AppState>, AuthUser(user): AuthUser, Path((id, hid)): Path<(Uuid, i64)>) -> AppResult<Json<Value>> {
    manager(&state, id, &user).await?;
    hook_row(&state, id, hid).await?;
    let rows = sqlx::query(
        "SELECT id, event, payload, status, attempts, next_attempt_at, last_status, last_error, duration_ms, created_at, delivered_at
         FROM team_webhook_deliveries WHERE hook_id = $1 ORDER BY created_at DESC LIMIT 50",
    )
    .bind(hid)
    .fetch_all(&state.pool)
    .await?;
    let out: Vec<Value> = rows.iter().map(|r| {
        let t = |c: &str| r.get::<Option<chrono::DateTime<chrono::Utc>>, _>(c).map(|d| d.to_rfc3339());
        let status: String = r.get("status");
        json!({
            "id": r.get::<Uuid, _>("id"), "event": r.get::<String, _>("event"), "status": status, "attempts": r.get::<i32, _>("attempts"),
            "nextAttemptAt": if status == "pending" { t("next_attempt_at") } else { None },
            "lastStatus": r.get::<Option<i32>, _>("last_status"), "lastError": r.get::<Option<String>, _>("last_error"),
            "durationMs": r.get::<Option<i32>, _>("duration_ms"), "createdAt": t("created_at"), "deliveredAt": t("delivered_at"),
            "payload": r.get::<Value, _>("payload"),
        })
    }).collect();
    Ok(Json(json!({ "deliveries": out })))
}

async fn redeliver(State(state): State<AppState>, AuthUser(user): AuthUser, Path((id, hid, did)): Path<(Uuid, i64, Uuid)>) -> AppResult<Json<Value>> {
    manager(&state, id, &user).await?;
    hook_row(&state, id, hid).await?;
    let (event, body): (String, Value) = sqlx::query_as("SELECT event, payload FROM team_webhook_deliveries WHERE id = $1 AND hook_id = $2")
        .bind(did).bind(hid).fetch_optional(&state.pool).await?.ok_or(AppError::NotFound)?;
    let new = insert_delivery(&state.pool, hid, id, &event, body, "pending").await?;
    wake().notify_one();
    Ok(Json(json!({ "ok": true, "deliveryId": new })))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn events_and_filters() {
        assert_eq!(event_name("project.join"), "project.moved");
        assert_eq!(event_name("release.create"), "release.created");
        assert_eq!(event_name("member.join"), "member.join");
        let f = |v: &[&str]| v.iter().map(|s| s.to_string()).collect::<Vec<_>>();
        assert!(wants(&f(&["*"]), "anything", "anything"));
        assert!(wants(&f(&["member.*"]), "member.join", "member.join"));
        assert!(!wants(&f(&["member.*"]), "members.join", "members.join"));
        assert!(wants(&f(&["project.moved"]), "project.moved", "project.leave"));
        assert!(wants(&f(&["project.leave"]), "project.moved", "project.leave"));
        assert!(!wants(&f(&["release.created"]), "release.state", "release.state"));
        assert!(clean_filters(Some(vec!["Member.*".into(), "release.created".into()])).is_ok());
        assert!(clean_filters(Some(vec!["*.x".into()])).is_err());
        assert!(clean_filters(Some(vec![])).is_err());
        assert_eq!(clean_filters(None).unwrap(), vec!["*"]);
    }

    #[test]
    fn backoff_doubles() {
        assert_eq!(retry_delay_ms(1000, 1), 1000);
        assert_eq!(retry_delay_ms(1000, 2), 2000);
        assert_eq!(retry_delay_ms(1000, 6), 32000);
    }

    #[test]
    fn signature_is_hmac_of_timestamp_and_body() {
        let s = signature("whsec_k", 1700000000, b"{}");
        let mut msg = b"1700000000.".to_vec();
        msg.extend_from_slice(b"{}");
        assert_eq!(s, format!("sha256={}", hex(&crate::secrets::hmac_sha256(b"whsec_k", &msg))));
    }
}
