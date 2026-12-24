//! Fabrication packages shared with a manufacturer (migration 0285; Altium's "share with a manufacturer"): a member
//! who can edit the project stores the package (the Fabrication Outputs ZIP: Gerbers, drill, placement, BOM) and gets
//! a link the fab opens without an account.  The page shows the board's summary and the person's note and offers the
//! download; the link stops working when it expires (30 days by default, at most 180) or is revoked.

use axum::body::Bytes;
use axum::extract::{Path, Query, State};
use axum::http::{header, StatusCode};
use axum::response::{Html, IntoResponse, Response};
use axum::routing::{delete, get, post};
use axum::{Json, Router};
use serde::Deserialize;
use serde_json::{json, Value};
use sqlx::Row;
use uuid::Uuid;

use crate::access;
use crate::auth::AuthUser;
use crate::error::{AppError, AppResult};
use crate::AppState;

const MAX_BYTES: usize = 40 * 1024 * 1024;
const MAX_DAYS: i32 = 180;

pub fn routes() -> Router<AppState> {
    Router::new()
        .route("/api/projects/{id}/fab-shares", post(create).get(list))
        .route("/api/fab-shares/{token}", delete(revoke))
        .route("/fab/{token}", get(page))
        .route("/fab/{token}/download", get(download))
}

#[derive(Deserialize)]
struct CreateQuery {
    name: String,
    #[serde(default)]
    days: Option<i32>,
    #[serde(default)]
    note: Option<String>,
    /// The board's summary as JSON (size, copper layers, holes, parts, the fab preset).
    #[serde(default)]
    summary: Option<String>,
}

/// Whether the person may hand the project's files to someone outside it: an editor or the owner.
async fn may_share(state: &AppState, user_id: i64, project: Uuid) -> AppResult<()> {
    match access::resolve_for(&state.pool, Some(user_id), &[], project).await? {
        Some(a) if a.can_edit() => Ok(()),
        Some(_) => Err(AppError::Api(StatusCode::FORBIDDEN, "share_denied", "Only an editor can share the fabrication files.".into())),
        None => Err(AppError::NotFound),
    }
}

fn safe_name(name: &str) -> String {
    let base = name.rsplit(['/', '\\']).next().unwrap_or("");
    let clean: String = base.chars().filter(|c| !c.is_control() && *c != '"').take(120).collect();
    let clean = clean.trim().trim_start_matches('.').to_string();
    if clean.is_empty() { "fabrication.zip".into() } else { clean }
}

/// The summary kept with a share: only plain numbers and short strings from what the client sent.
fn clean_summary(raw: Option<&str>) -> Value {
    let v: Value = raw.and_then(|s| serde_json::from_str(s).ok()).unwrap_or(json!({}));
    let mut out = serde_json::Map::new();
    if let Value::Object(m) = v {
        for (k, x) in m.into_iter().take(24) {
            if k.len() > 32 { continue; }
            match x {
                Value::Number(_) | Value::Bool(_) => { out.insert(k, x); }
                Value::String(s) => { out.insert(k, Value::String(s.chars().take(200).collect())); }
                _ => {}
            }
        }
    }
    Value::Object(out)
}

fn share_json(state: &AppState, r: &sqlx::postgres::PgRow) -> Value {
    let token: String = r.get("token");
    json!({
        "token": token,
        "url": format!("{}/fab/{}", state.cfg.site_url, token),
        "name": r.get::<String, _>("name"),
        "note": r.get::<String, _>("note"),
        "summary": r.get::<Value, _>("summary"),
        "createdAt": r.get::<chrono::DateTime<chrono::Utc>, _>("created_at").to_rfc3339(),
        "expiresAt": r.get::<chrono::DateTime<chrono::Utc>, _>("expires_at").to_rfc3339(),
        "revoked": r.get::<Option<chrono::DateTime<chrono::Utc>>, _>("revoked_at").is_some(),
        "downloads": r.get::<i32, _>("downloads"),
        "bytes": r.get::<i32, _>("size"),
    })
}

/// `POST /api/projects/{id}/fab-shares?name=board.zip&days=30&note=…&summary={…}` with the ZIP as the body.
async fn create(State(state): State<AppState>, AuthUser(user): AuthUser, Path(id): Path<Uuid>, Query(q): Query<CreateQuery>, body: Bytes) -> AppResult<Json<Value>> {
    may_share(&state, user.id, id).await?;
    if body.is_empty() || body.len() > MAX_BYTES {
        return Err(AppError::BadRequest("the package is empty or larger than 40 MB".into()));
    }
    let days = q.days.unwrap_or(30).clamp(1, MAX_DAYS);
    let note: String = q.note.unwrap_or_default().chars().take(2000).collect();
    let token = crate::auth::random_token();
    let row = sqlx::query(
        "INSERT INTO fab_shares (token, project_id, name, bytes, summary, note, created_by, expires_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, now() + make_interval(days => $8))
         RETURNING token, name, note, summary, created_at, expires_at, revoked_at, downloads, octet_length(bytes) AS size")
        .bind(&token).bind(id).bind(safe_name(&q.name)).bind(&body[..]).bind(clean_summary(q.summary.as_deref())).bind(&note).bind(user.id).bind(days)
        .fetch_one(&state.pool).await?;
    Ok(Json(share_json(&state, &row)))
}

/// `GET /api/projects/{id}/fab-shares`: the project's shares, newest first (members who can edit).
async fn list(State(state): State<AppState>, AuthUser(user): AuthUser, Path(id): Path<Uuid>) -> AppResult<Json<Value>> {
    may_share(&state, user.id, id).await?;
    let rows = sqlx::query(
        "SELECT token, name, note, summary, created_at, expires_at, revoked_at, downloads, octet_length(bytes) AS size
         FROM fab_shares WHERE project_id = $1 ORDER BY created_at DESC LIMIT 50")
        .bind(id).fetch_all(&state.pool).await?;
    Ok(Json(json!({ "shares": rows.iter().map(|r| share_json(&state, r)).collect::<Vec<_>>() })))
}

/// `DELETE /api/fab-shares/{token}`: the link stops working at once.
async fn revoke(State(state): State<AppState>, AuthUser(user): AuthUser, Path(token): Path<String>) -> AppResult<Json<Value>> {
    let row = sqlx::query("SELECT project_id FROM fab_shares WHERE token = $1").bind(&token).fetch_optional(&state.pool).await?.ok_or(AppError::NotFound)?;
    may_share(&state, user.id, row.get("project_id")).await?;
    sqlx::query("UPDATE fab_shares SET revoked_at = COALESCE(revoked_at, now()) WHERE token = $1").bind(&token).execute(&state.pool).await?;
    Ok(Json(json!({ "ok": true })))
}

/// The share as the fab sees it, or None when the link is unknown, expired or revoked.
async fn live(state: &AppState, token: &str) -> AppResult<Option<sqlx::postgres::PgRow>> {
    if token.len() > 64 { return Ok(None); }
    Ok(sqlx::query(
        "SELECT s.token, s.name, s.note, s.summary, s.created_at, s.expires_at, s.revoked_at, s.downloads, octet_length(s.bytes) AS size, p.name AS project
         FROM fab_shares s JOIN projects p ON p.id = s.project_id
         WHERE s.token = $1 AND s.revoked_at IS NULL AND s.expires_at > now()")
        .bind(token).fetch_optional(&state.pool).await?)
}

fn esc(s: &str) -> String {
    s.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;").replace('"', "&quot;")
}

/// The rows of the summary table, in a fixed order with friendly names.
fn summary_rows(s: &Value) -> String {
    const KEYS: [(&str, &str); 9] = [("size", "Board size"), ("copperLayers", "Copper layers"), ("thickness", "Thickness"), ("finish", "Finish"), ("holes", "Holes"),
        ("slots", "Slots"), ("parts", "Parts"), ("bomLines", "BOM lines"), ("preset", "Prepared for")];
    let mut out = String::new();
    for (k, label) in KEYS {
        let v = match s.get(k) { Some(Value::String(x)) if !x.is_empty() => x.clone(), Some(Value::Number(n)) => n.to_string(), _ => continue };
        out.push_str(&format!("<tr><th>{}</th><td>{}</td></tr>", label, esc(&v)));
    }
    out
}

/// `GET /fab/{token}`: the page the manufacturer opens.
async fn page(State(state): State<AppState>, Path(token): Path<String>) -> AppResult<Response> {
    let Some(r) = live(&state, &token).await? else {
        return Ok((StatusCode::NOT_FOUND, Html(gone_page())).into_response());
    };
    let project: String = r.get("project");
    let name: String = r.get("name");
    let note: String = r.get("note");
    let size: i32 = r.get("size");
    let expires = r.get::<chrono::DateTime<chrono::Utc>, _>("expires_at").format("%Y-%m-%d").to_string();
    let rows = summary_rows(&r.get::<Value, _>("summary"));
    let html = format!(r#"<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex"><title>{project} fabrication files</title><style>{CSS}</style></head><body><main>
<p class="k">Fabrication files shared from Junction</p><h1>{project}</h1>
{note_html}<table>{rows}<tr><th>Package</th><td>{name} ({kb} KB)</td></tr><tr><th>Link valid until</th><td>{expires}</td></tr></table>
<a class="btn" href="/fab/{token}/download" data-k="download">Download fabrication files</a>
<p class="s">Gerber RS-274X (X2), Excellon drill, component placement and bill of materials, as made by Junction's Fabrication Outputs.</p>
</main></body></html>"#,
        project = esc(&project), name = esc(&name), kb = (size + 1023) / 1024, expires = expires, rows = rows, token = esc(&token), CSS = CSS,
        note_html = if note.trim().is_empty() { String::new() } else { format!("<blockquote>{}</blockquote>", esc(&note).replace('\n', "<br>")) });
    Ok(([(header::CACHE_CONTROL, "no-store"), (header::X_FRAME_OPTIONS, "DENY")], Html(html)).into_response())
}

fn gone_page() -> String {
    format!(r#"<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>Link expired</title><style>{CSS}</style></head>
<body><main><p class="k">Junction</p><h1>This link has expired</h1><p class="s">The fabrication files shared here are no longer available. Ask the designer for a new link.</p></main></body></html>"#)
}

/// `GET /fab/{token}/download`: the package itself, counted.
async fn download(State(state): State<AppState>, Path(token): Path<String>) -> AppResult<Response> {
    if live(&state, &token).await?.is_none() {
        return Ok((StatusCode::NOT_FOUND, Html(gone_page())).into_response());
    }
    let r = sqlx::query("UPDATE fab_shares SET downloads = downloads + 1 WHERE token = $1 RETURNING name, bytes").bind(&token).fetch_one(&state.pool).await?;
    let name: String = r.get("name");
    Ok(([(header::CONTENT_TYPE, "application/zip".to_string()), (header::CONTENT_DISPOSITION, format!("attachment; filename=\"{name}\"")), (header::CACHE_CONTROL, "no-store".to_string())],
        r.get::<Vec<u8>, _>("bytes")).into_response())
}

const CSS: &str = "*{box-sizing:border-box}body{margin:0;background:#0b0b0c;color:#ececec;font:15px/1.5 system-ui,-apple-system,Segoe UI,sans-serif}
main{max-width:560px;margin:0 auto;padding:56px 16px}.k{color:#8a8a8f;font-size:13px;margin:0 0 6px}h1{font-size:26px;margin:0 0 20px;font-weight:600}
table{width:100%;border-collapse:collapse;margin:0 0 24px}th,td{text-align:left;padding:7px 0;border-bottom:1px solid #222;font-weight:400}th{color:#8a8a8f;width:42%}
blockquote{margin:0 0 20px;padding:10px 14px;border-left:2px solid #444;color:#cfcfcf;background:#141416}
.btn{display:inline-block;background:#ececec;color:#0b0b0c;text-decoration:none;padding:10px 18px;border-radius:6px;font-weight:600}.s{color:#8a8a8f;font-size:13px;margin-top:18px}
@media (prefers-color-scheme:light){body{background:#fff;color:#111}th,td{border-color:#e6e6e6}blockquote{background:#f6f6f6;border-color:#ccc;color:#333}.btn{background:#111;color:#fff}}";

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_summary_keeps_only_plain_values() {
        let s = clean_summary(Some(r#"{"size":"50 x 40 mm","copperLayers":4,"evil":{"x":1},"preset":"JLCPCB"}"#));
        assert_eq!(s, json!({"size": "50 x 40 mm", "copperLayers": 4, "preset": "JLCPCB"}));
        assert_eq!(clean_summary(Some("not json")), json!({}));
        let rows = summary_rows(&json!({"size": "<b>", "copperLayers": 2}));
        assert!(rows.contains("&lt;b&gt;") && rows.find("Board size") < rows.find("Copper layers"));
    }

    #[test]
    fn names_are_plain_file_names() {
        assert_eq!(safe_name("../x/board.zip"), "board.zip");
        assert_eq!(safe_name(""), "fabrication.zip");
    }
}
