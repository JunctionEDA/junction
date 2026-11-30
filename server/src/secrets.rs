//! Project secrets and PLM webhooks (migration 0288).
//!
//! - Secrets: a name and a value an editor sets for the project, sealed with the server's key (AES-GCM, the same
//!   sealing as GitHub tokens) and never sent back: the API lists names and when they changed.  Database libraries
//!   (`dblib.rs`) read their passwords from them (`${secret:NAME}` in a .kicad_dbl), webhooks their signing keys.
//! - Webhooks (Altium's PLM integration): an https endpoint that gets a JSON POST when the project is released
//!   (`release`) or a release is made obsolete (`release_state`), so Arena, Windchill, Teamcenter or any PLM can
//!   take the release in.  Each delivery is signed with HMAC-SHA256 of the body under the named secret
//!   (`X-Junction-Signature: sha256=<hex>`), and the hook keeps its last status for the dialog.

use std::time::Duration;

use axum::extract::{Path, State};
use axum::http::StatusCode;
use axum::routing::{get, patch, post, put};
use axum::{Json, Router};
use serde::Deserialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use sqlx::Row;
use uuid::Uuid;

use crate::auth::AuthUser;
use crate::error::{AppError, AppResult};
use crate::persist::{self, User};
use crate::AppState;

pub fn routes() -> Router<AppState> {
    Router::new()
        .route("/api/projects/{id}/secrets", get(list_secrets))
        .route("/api/projects/{id}/secrets/{name}", put(set_secret).delete(delete_secret))
        .route("/api/projects/{id}/webhooks", get(list_hooks).post(create_hook))
        .route("/api/webhooks/{hid}", patch(update_hook).delete(delete_hook))
        .route("/api/webhooks/{hid}/test", post(test_hook))
}

const EVENTS: [&str; 2] = ["release", "release_state"];

fn bad(msg: impl Into<String>) -> AppError {
    AppError::BadRequest(msg.into())
}

async fn role(state: &AppState, user: &User, project: Uuid) -> AppResult<String> {
    persist::effective_role(&state.pool, user.id, project).await?.ok_or(AppError::NotFound)
}

pub(crate) async fn editor(state: &AppState, user: &User, project: Uuid) -> AppResult<()> {
    if role(state, user, project).await? == "editor" {
        Ok(())
    } else {
        Err(AppError::Api(StatusCode::FORBIDDEN, "edit_denied", "Only an editor of the project can do that.".into()))
    }
}

/// A secret's name: letters, digits and _ (as an environment variable), at most 64.
pub(crate) fn secret_name(s: &str) -> AppResult<String> {
    let s = s.trim();
    if s.is_empty() || s.len() > 64 || !s.chars().all(|c| c.is_ascii_alphanumeric() || c == '_') {
        return Err(bad("A secret's name is letters, digits and _ (DB_PASSWORD), at most 64."));
    }
    Ok(s.to_string())
}

/// The value of a project secret, unsealed; None when there is none (or it was sealed under another key).
pub(crate) async fn secret_value(state: &AppState, project: Uuid, name: &str) -> AppResult<Option<String>> {
    let blob: Option<Vec<u8>> = sqlx::query_scalar("SELECT sealed FROM project_secrets WHERE project_id = $1 AND name = $2")
        .bind(project).bind(name).fetch_optional(&state.pool).await?;
    Ok(blob.and_then(|b| crate::github::unseal(state, &b)).and_then(|v| String::from_utf8(v).ok()))
}

/// Every `${secret:NAME}` in a text replaced by the project's secret; a missing one is an error naming it.
pub(crate) async fn expand_secrets(state: &AppState, project: Uuid, text: &str) -> AppResult<String> {
    let mut out = String::new();
    let mut rest = text;
    while let Some(at) = rest.find("${secret:") {
        out.push_str(&rest[..at]);
        let tail = &rest[at + 9..];
        let end = tail.find('}').ok_or_else(|| bad("A ${secret:NAME} reference is not closed."))?;
        let name = secret_name(&tail[..end])?;
        let v = secret_value(state, project, &name).await?.ok_or_else(|| bad(format!("The project has no secret {name}: add it in Project Secrets.")))?;
        out.push_str(&v);
        rest = &tail[end + 1..];
    }
    out.push_str(rest);
    Ok(out)
}

/// `GET /api/projects/{id}/secrets`: the names and when they changed (editors; values never leave the server).
async fn list_secrets(State(state): State<AppState>, AuthUser(user): AuthUser, Path(id): Path<Uuid>) -> AppResult<Json<Value>> {
    editor(&state, &user, id).await?;
    let rows = sqlx::query("SELECT s.name, s.updated_at, u.login FROM project_secrets s LEFT JOIN users u ON u.id = s.updated_by WHERE s.project_id = $1 ORDER BY s.name")
        .bind(id).fetch_all(&state.pool).await?;
    Ok(Json(json!({ "secrets": rows.iter().map(|r| json!({
        "name": r.get::<String, _>("name"), "updatedAt": r.get::<chrono::DateTime<chrono::Utc>, _>("updated_at").to_rfc3339(), "updatedBy": r.get::<Option<String>, _>("login"),
    })).collect::<Vec<_>>() })))
}

#[derive(Deserialize)]
struct SecretBody {
    value: String,
}

/// `PUT /api/projects/{id}/secrets/{name}` {value} (editors).
async fn set_secret(State(state): State<AppState>, AuthUser(user): AuthUser, Path((id, name)): Path<(Uuid, String)>, Json(req): Json<SecretBody>) -> AppResult<Json<Value>> {
    editor(&state, &user, id).await?;
    let name = secret_name(&name)?;
    if req.value.is_empty() || req.value.len() > 8192 {
        return Err(bad("A secret's value is 1 to 8192 characters."));
    }
    let sealed = crate::github::seal(&state, req.value.as_bytes())?;
    sqlx::query("INSERT INTO project_secrets (project_id, name, sealed, updated_by) VALUES ($1, $2, $3, $4)
                 ON CONFLICT (project_id, name) DO UPDATE SET sealed = EXCLUDED.sealed, updated_by = EXCLUDED.updated_by, updated_at = now()")
        .bind(id).bind(&name).bind(&sealed).bind(user.id).execute(&state.pool).await?;
    crate::dblib::forget_project(id);
    Ok(Json(json!({ "name": name, "saved": true })))
}

/// `DELETE /api/projects/{id}/secrets/{name}` (editors).
async fn delete_secret(State(state): State<AppState>, AuthUser(user): AuthUser, Path((id, name)): Path<(Uuid, String)>) -> AppResult<Json<Value>> {
    editor(&state, &user, id).await?;
    let name = secret_name(&name)?;
    let n = sqlx::query("DELETE FROM project_secrets WHERE project_id = $1 AND name = $2").bind(id).bind(&name).execute(&state.pool).await?.rows_affected();
    if n == 0 {
        return Err(AppError::NotFound);
    }
    crate::dblib::forget_project(id);
    Ok(Json(json!({ "deleted": name })))
}

// ---------------------------------------------------------------- webhooks

fn hook_json(r: &sqlx::postgres::PgRow) -> Value {
    json!({
        "id": r.get::<i64, _>("id"), "name": r.get::<String, _>("name"), "url": r.get::<String, _>("url"), "events": r.get::<Vec<String>, _>("events"),
        "secret": r.get::<Option<String>, _>("secret_name"), "enabled": r.get::<bool, _>("enabled"),
        "lastStatus": r.get::<Option<i32>, _>("last_status"), "lastError": r.get::<Option<String>, _>("last_error"),
        "lastAt": r.get::<Option<chrono::DateTime<chrono::Utc>>, _>("last_at").map(|t| t.to_rfc3339()),
    })
}
const HOOK_COLS: &str = "id, name, url, events, secret_name, enabled, last_status, last_error, last_at";

/// An endpoint a hook may call: https on a public address (http and private ones only with KC_WEBHOOK_ALLOW_LOCAL=1, for the test rig and self-hosting).
async fn vet_url(raw: &str) -> AppResult<reqwest::Url> {
    let url = reqwest::Url::parse(raw.trim()).map_err(|_| bad("The webhook address is not a URL."))?;
    let local = matches!(std::env::var("KC_WEBHOOK_ALLOW_LOCAL").as_deref(), Ok("1"));
    match url.scheme() {
        "https" => {}
        "http" if local => {}
        _ => return Err(bad("The webhook address must be an https link.")),
    }
    let host = url.host_str().ok_or_else(|| bad("The webhook address has no host."))?.to_string();
    if !local {
        let port = url.port_or_known_default().unwrap_or(443);
        let addrs: Vec<std::net::SocketAddr> = tokio::net::lookup_host((host.trim_matches(|c| c == '[' || c == ']'), port)).await.map(|a| a.collect()).unwrap_or_default();
        if addrs.is_empty() || !addrs.iter().all(|a| crate::datasheet::public(a.ip())) {
            return Err(bad(format!("{host} is not a public address the server may call.")));
        }
    }
    Ok(url)
}

fn events_of(v: &Option<Vec<String>>) -> AppResult<Vec<String>> {
    let list = v.clone().unwrap_or_else(|| vec!["release".into()]);
    for e in &list {
        if !EVENTS.contains(&e.as_str()) {
            return Err(bad(format!("{e} is not an event (release, release_state).")));
        }
    }
    Ok(list)
}

#[derive(Deserialize)]
struct NewHook {
    url: String,
    #[serde(default)]
    name: String,
    events: Option<Vec<String>>,
    secret: Option<String>,
}

async fn list_hooks(State(state): State<AppState>, AuthUser(user): AuthUser, Path(id): Path<Uuid>) -> AppResult<Json<Value>> {
    editor(&state, &user, id).await?;
    let rows = sqlx::query(&format!("SELECT {HOOK_COLS} FROM project_webhooks WHERE project_id = $1 ORDER BY id")).bind(id).fetch_all(&state.pool).await?;
    Ok(Json(json!({ "webhooks": rows.iter().map(hook_json).collect::<Vec<_>>(), "events": EVENTS })))
}

async fn create_hook(State(state): State<AppState>, AuthUser(user): AuthUser, Path(id): Path<Uuid>, Json(req): Json<NewHook>) -> AppResult<Json<Value>> {
    editor(&state, &user, id).await?;
    let url = vet_url(&req.url).await?;
    let events = events_of(&req.events)?;
    let secret = match req.secret.as_deref().filter(|s| !s.trim().is_empty()) { Some(s) => Some(secret_name(s)?), None => None };
    let n: i64 = sqlx::query_scalar("SELECT count(*) FROM project_webhooks WHERE project_id = $1").bind(id).fetch_one(&state.pool).await?;
    if n >= 10 {
        return Err(bad("A project has at most 10 webhooks."));
    }
    let hid: i64 = sqlx::query_scalar("INSERT INTO project_webhooks (project_id, name, url, events, secret_name, created_by) VALUES ($1, $2, $3, $4, $5, $6) RETURNING id")
        .bind(id).bind(req.name.trim().chars().take(80).collect::<String>()).bind(url.as_str()).bind(&events).bind(secret.as_deref()).bind(user.id)
        .fetch_one(&state.pool).await?;
    let r = sqlx::query(&format!("SELECT {HOOK_COLS} FROM project_webhooks WHERE id = $1")).bind(hid).fetch_one(&state.pool).await?;
    Ok(Json(hook_json(&r)))
}

#[derive(Deserialize)]
struct HookPatch {
    url: Option<String>,
    name: Option<String>,
    events: Option<Vec<String>>,
    secret: Option<String>,
    enabled: Option<bool>,
}

async fn hook_project(state: &AppState, hid: i64) -> AppResult<Uuid> {
    sqlx::query_scalar("SELECT project_id FROM project_webhooks WHERE id = $1").bind(hid).fetch_optional(&state.pool).await?.ok_or(AppError::NotFound)
}

async fn update_hook(State(state): State<AppState>, AuthUser(user): AuthUser, Path(hid): Path<i64>, Json(req): Json<HookPatch>) -> AppResult<Json<Value>> {
    let pid = hook_project(&state, hid).await?;
    editor(&state, &user, pid).await?;
    let url = match req.url.as_deref() { Some(u) => Some(vet_url(u).await?.to_string()), None => None };
    let events = if req.events.is_some() { Some(events_of(&req.events)?) } else { None };
    // "" clears the signing secret
    let secret: Option<Option<String>> = match req.secret.as_deref() { Some(s) if s.trim().is_empty() => Some(None), Some(s) => Some(Some(secret_name(s)?)), None => None };
    sqlx::query("UPDATE project_webhooks SET url = COALESCE($2, url), name = COALESCE($3, name), events = COALESCE($4, events),
                 secret_name = CASE WHEN $5 THEN $6 ELSE secret_name END, enabled = COALESCE($7, enabled) WHERE id = $1")
        .bind(hid).bind(url).bind(req.name.as_deref().map(|n| n.trim().chars().take(80).collect::<String>())).bind(events)
        .bind(secret.is_some()).bind(secret.flatten()).bind(req.enabled).execute(&state.pool).await?;
    let r = sqlx::query(&format!("SELECT {HOOK_COLS} FROM project_webhooks WHERE id = $1")).bind(hid).fetch_one(&state.pool).await?;
    Ok(Json(hook_json(&r)))
}

async fn delete_hook(State(state): State<AppState>, AuthUser(user): AuthUser, Path(hid): Path<i64>) -> AppResult<Json<Value>> {
    let pid = hook_project(&state, hid).await?;
    editor(&state, &user, pid).await?;
    sqlx::query("DELETE FROM project_webhooks WHERE id = $1").bind(hid).execute(&state.pool).await?;
    Ok(Json(json!({ "deleted": hid })))
}

/// `POST /api/webhooks/{hid}/test`: send a `ping` now and answer with what the endpoint said.
async fn test_hook(State(state): State<AppState>, AuthUser(user): AuthUser, Path(hid): Path<i64>) -> AppResult<Json<Value>> {
    let pid = hook_project(&state, hid).await?;
    editor(&state, &user, pid).await?;
    let body = json!({ "event": "ping", "project": project_info(&state, pid).await?, "sentAt": chrono::Utc::now().to_rfc3339() });
    let (status, err) = deliver(&state, hid, &body).await;
    Ok(Json(json!({ "status": status, "error": err, "ok": status.is_some_and(|s| (200..300).contains(&s)) })))
}

/// HMAC-SHA256 (RFC 2104) of a body under a key.
pub(crate) fn hmac_sha256(key: &[u8], body: &[u8]) -> [u8; 32] {
    let mut k = [0u8; 64];
    if key.len() > 64 {
        k[..32].copy_from_slice(&Sha256::digest(key));
    } else {
        k[..key.len()].copy_from_slice(key);
    }
    let mut ipad = Sha256::new();
    ipad.update(k.iter().map(|b| b ^ 0x36).collect::<Vec<u8>>());
    ipad.update(body);
    let inner = ipad.finalize();
    let mut opad = Sha256::new();
    opad.update(k.iter().map(|b| b ^ 0x5c).collect::<Vec<u8>>());
    opad.update(inner);
    opad.finalize().into()
}

async fn project_info(state: &AppState, pid: Uuid) -> AppResult<Value> {
    let name: Option<String> = sqlx::query_scalar("SELECT name FROM projects WHERE id = $1").bind(pid).fetch_optional(&state.pool).await?.flatten();
    Ok(json!({ "id": pid, "name": name, "url": format!("{}/p/{}", state.cfg.site_url, pid) }))
}

/// One delivery: POST the body (signed when the hook names a secret), 10 s at most; the result is kept on the hook.
async fn deliver(state: &AppState, hid: i64, body: &Value) -> (Option<i32>, Option<String>) {
    let row = match sqlx::query("SELECT project_id, url, secret_name FROM project_webhooks WHERE id = $1").bind(hid).fetch_optional(&state.pool).await {
        Ok(Some(r)) => r,
        _ => return (None, Some("the webhook is gone".into())),
    };
    let pid: Uuid = row.get("project_id");
    let text = serde_json::to_vec(body).unwrap_or_default();
    let result: Result<i32, String> = async {
        let url = vet_url(&row.get::<String, _>("url")).await.map_err(|e| e.to_string())?;
        let client = reqwest::Client::builder().timeout(Duration::from_secs(10)).redirect(reqwest::redirect::Policy::none()).build().map_err(|e| e.to_string())?;
        let mut req = client.post(url).header("content-type", "application/json").header("user-agent", "Junction-Webhook/1")
            .header("x-junction-event", body.get("event").and_then(Value::as_str).unwrap_or("ping")).header("x-junction-delivery", Uuid::new_v4().to_string());
        if let Some(name) = row.get::<Option<String>, _>("secret_name") {
            let key = secret_value(state, pid, &name).await.map_err(|e| e.to_string())?.ok_or_else(|| format!("the signing secret {name} is not set"))?;
            let mac = hmac_sha256(key.as_bytes(), &text);
            req = req.header("x-junction-signature", format!("sha256={}", mac.iter().map(|b| format!("{b:02x}")).collect::<String>()));
        }
        let res = req.body(text).send().await.map_err(|e| format!("could not reach the endpoint: {}", e.without_url()))?;
        Ok(res.status().as_u16() as i32)
    }.await;
    let (status, err) = match result { Ok(s) if (200..300).contains(&s) => (Some(s), None), Ok(s) => (Some(s), Some(format!("the endpoint answered {s}"))), Err(e) => (None, Some(e)) };
    let _ = sqlx::query("UPDATE project_webhooks SET last_status = $2, last_error = $3, last_at = now() WHERE id = $1").bind(hid).bind(status).bind(err.as_deref()).execute(&state.pool).await;
    (status, err)
}

/// Send an event to the project's enabled hooks that take it, in the background.
pub(crate) fn fire(state: &AppState, pid: Uuid, event: &'static str, payload: Value) {
    let state = state.clone();
    tokio::spawn(async move {
        let hooks: Vec<i64> = match sqlx::query_scalar("SELECT id FROM project_webhooks WHERE project_id = $1 AND enabled AND $2 = ANY(events)").bind(pid).bind(event).fetch_all(&state.pool).await {
            Ok(h) => h,
            Err(_) => return,
        };
        if hooks.is_empty() {
            return;
        }
        let project = project_info(&state, pid).await.unwrap_or(Value::Null);
        let mut body = json!({ "event": event, "project": project, "sentAt": chrono::Utc::now().to_rfc3339() });
        if let (Some(b), Some(p)) = (body.as_object_mut(), payload.as_object()) {
            for (k, v) in p {
                b.insert(k.clone(), v.clone());
            }
        }
        for h in hooks {
            let (status, _) = deliver(&state, h, &body).await;
            if !status.is_some_and(|s| (200..300).contains(&s)) {
                // one retry after a pause for an endpoint that was briefly away
                tokio::time::sleep(Duration::from_secs(20)).await;
                let _ = deliver(&state, h, &body).await;
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hmac_matches_rfc4231_case_2() {
        let mac = hmac_sha256(b"Jefe", b"what do ya want for nothing?");
        let hex: String = mac.iter().map(|b| format!("{b:02x}")).collect();
        assert_eq!(hex, "5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843");
    }

    #[test]
    fn secret_names() {
        assert!(secret_name("DB_PASSWORD").is_ok());
        assert!(secret_name("db pass").is_err());
        assert!(secret_name("").is_err());
    }
}
