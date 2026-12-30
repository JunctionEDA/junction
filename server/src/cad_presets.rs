//! CAD presets: what a person makes once in Mechanical CAD and uses again in any project (migration 0310), like
//! the drawing templates (a title block, a border and an arrangement of views) and the sheet metal rules.
//!
//! The server keeps the JSON the app wrote and does not look inside it; `kind` says what it is.  A preset is its
//! owner's alone, or shared with one team they are in: the team's members list it and use it, its owner changes it.
//!
//! - `GET    /api/cad/presets?kind=&full=1`: `{presets: [{id, kind, name, description, owner, owner_id, mine, team_id,
//!   team, updated_at, data?}]}`, mine and my teams', by name (`data` with `full=1`).  `mine` says whether the
//!   caller may change it.
//! - `GET    /api/cad/presets/{id}`: one preset with its `data`.
//! - `POST   /api/cad/presets`: `{kind, name, description?, data, team_id?, replace?}`.  A name of mine that is
//!   taken, whatever its letters' case, is refused (409 `name_taken`) unless `replace` is true: that one is
//!   written over then and keeps its id.
//! - `PATCH  /api/cad/presets/{id}`: `{name?, description?, data?, team_id?}` (`team_id: null` stops sharing it).
//! - `DELETE /api/cad/presets/{id}`: its owner deletes it.
//!
//! An id stays the same when a preset is renamed or written over, so a document can say which one it came from.
//! The page and the assistant's host call this through web/shared/cad-presets.ts.  A new kind is one more word in
//! `KINDS`.

use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use axum::Json;
use serde::Deserialize;
use serde_json::{json, Value};
use sqlx::Row;
use uuid::Uuid;

use crate::auth::AuthUser;
use crate::error::{AppError, AppResult};
use crate::AppState;

/// What may be kept, and what a person calls it.
pub const KINDS: &[(&str, &str)] = &[("drawing_template", "drawing template"), ("sheet_metal_rule", "sheet metal rule")];
/// A drawing template may carry a logo; nothing a person draws by hand comes near this.
pub const MAX_BODY_BYTES: usize = 8 * 1024 * 1024;

#[derive(Deserialize)]
pub struct ListQuery {
    #[serde(default)]
    pub kind: Option<String>,
    #[serde(default)]
    pub full: Option<String>,
}

#[derive(Deserialize)]
pub struct Create {
    pub kind: String,
    pub name: String,
    #[serde(default)]
    pub description: String,
    pub data: Value,
    #[serde(default)]
    pub team_id: Option<Uuid>,
    #[serde(default)]
    pub replace: bool,
}

/// The word for a kind in a message, or None when it is not one.
fn kind_name(kind: &str) -> Option<&'static str> {
    KINDS.iter().find(|(k, _)| *k == kind).map(|(_, n)| *n)
}

/// A preset's name as it is kept: trimmed, on one line, not too long to read in a list.
fn clean_name(name: &str) -> Result<String, String> {
    let n = name.split_whitespace().collect::<Vec<_>>().join(" ");
    if n.is_empty() { return Err("give it a name".into()); }
    if n.chars().count() > 120 { return Err("the name is longer than 120 characters".into()); }
    if n.chars().any(char::is_control) { return Err("the name has a character that cannot be shown".into()); }
    Ok(n)
}

/// The team a preset is shared with, checked: one its owner is a member of.
async fn check_team(state: &AppState, user: i64, team: Option<Uuid>) -> AppResult<Option<Uuid>> {
    let Some(t) = team else { return Ok(None) };
    match crate::teams::role_in(&state.pool, t, user).await? {
        Some(_) => Ok(Some(t)),
        None => Err(AppError::BadRequest("you are not in that team".into())),
    }
}

fn row_json(r: &sqlx::postgres::PgRow, me: i64, full: bool) -> Value {
    let updated: chrono::DateTime<chrono::Utc> = r.get("updated_at");
    let mut v = json!({
        "id": r.get::<Uuid, _>("id"), "kind": r.get::<String, _>("kind"), "name": r.get::<String, _>("name"),
        "description": r.get::<String, _>("description"), "owner": r.get::<String, _>("login"), "owner_id": r.get::<i64, _>("owner_id"), "mine": r.get::<i64, _>("owner_id") == me,
        "team_id": r.get::<Option<Uuid>, _>("team_id"), "team": r.get::<Option<String>, _>("team"), "updated_at": updated.to_rfc3339(),
    });
    if full { v["data"] = r.get::<Value, _>("data"); }
    v
}

const SELECT: &str = "SELECT p.id, p.owner_id, p.team_id, p.kind, p.name, p.description, p.data, p.updated_at, u.login, t.name AS team
    FROM cad_presets p JOIN users u ON u.id = p.owner_id LEFT JOIN teams t ON t.id = p.team_id AND t.deleted_at IS NULL";
/// Mine, or shared with a team I am in ($1 is me).
const READABLE: &str = "(p.owner_id = $1 OR p.team_id IN (SELECT m.team_id FROM team_members m JOIN teams x ON x.id = m.team_id WHERE m.user_id = $1 AND x.deleted_at IS NULL))";

/// `GET /api/cad/presets`
pub async fn list(State(state): State<AppState>, AuthUser(user): AuthUser, Query(q): Query<ListQuery>) -> AppResult<Json<Value>> {
    let kind = q.kind.as_deref().filter(|k| !k.is_empty());
    if let Some(k) = kind { if kind_name(k).is_none() { return Err(AppError::BadRequest(format!("there are no presets of the kind {k}"))); } }
    let full = q.full.as_deref().is_some_and(|v| v != "0" && v != "false");
    let rows = sqlx::query(&format!("{SELECT} WHERE {READABLE} AND ($2::text IS NULL OR p.kind = $2) ORDER BY lower(p.name), p.created_at LIMIT 1000"))
        .bind(user.id).bind(kind).fetch_all(&state.pool).await?;
    Ok(Json(json!({ "presets": rows.iter().map(|r| row_json(r, user.id, full)).collect::<Vec<_>>() })))
}

/// `GET /api/cad/presets/{id}`
pub async fn get_one(State(state): State<AppState>, AuthUser(user): AuthUser, Path(id): Path<Uuid>) -> AppResult<Json<Value>> {
    let r = sqlx::query(&format!("{SELECT} WHERE {READABLE} AND p.id = $2")).bind(user.id).bind(id)
        .fetch_optional(&state.pool).await?.ok_or(AppError::NotFound)?;
    Ok(Json(row_json(&r, user.id, true)))
}

/// `POST /api/cad/presets`
pub async fn create(State(state): State<AppState>, AuthUser(user): AuthUser, Json(b): Json<Create>) -> AppResult<Json<Value>> {
    let Some(word) = kind_name(&b.kind) else { return Err(AppError::BadRequest(format!("kind is one of {}", KINDS.iter().map(|k| k.0).collect::<Vec<_>>().join(", ")))) };
    let name = clean_name(&b.name).map_err(AppError::BadRequest)?;
    if !b.data.is_object() { return Err(AppError::BadRequest("data is a JSON object".into())); }
    let team = check_team(&state, user.id, b.team_id).await?;
    let description: String = b.description.trim().chars().take(2000).collect();
    let id: Option<Uuid> = sqlx::query_scalar(&format!(
        "INSERT INTO cad_presets (owner_id, team_id, kind, name, description, data) VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (owner_id, kind, lower(name)) DO {} RETURNING id",
        if b.replace { "UPDATE SET name = EXCLUDED.name, team_id = EXCLUDED.team_id, description = EXCLUDED.description, data = EXCLUDED.data, updated_at = now()" } else { "NOTHING" }))
        .bind(user.id).bind(team).bind(&b.kind).bind(&name).bind(&description).bind(&b.data)
        .fetch_optional(&state.pool).await?;
    let Some(id) = id else { return Err(AppError::Api(StatusCode::CONFLICT, "name_taken", format!("you already have a {word} called {name}"))) };
    Ok(Json(json!({ "id": id, "kind": b.kind, "name": name, "team_id": team })))
}

/// `PATCH /api/cad/presets/{id}`
pub async fn patch(State(state): State<AppState>, AuthUser(user): AuthUser, Path(id): Path<Uuid>, Json(b): Json<Value>) -> AppResult<Json<Value>> {
    let r = sqlx::query(&format!("{SELECT} WHERE {READABLE} AND p.id = $2")).bind(user.id).bind(id)
        .fetch_optional(&state.pool).await?.ok_or(AppError::NotFound)?;
    if r.get::<i64, _>("owner_id") != user.id { return Err(AppError::Forbidden); }
    let kind: String = r.get("kind");
    let name = match b.get("name").and_then(Value::as_str) { Some(n) => clean_name(n).map_err(AppError::BadRequest)?, None => r.get("name") };
    let description: String = match b.get("description").and_then(Value::as_str) { Some(d) => d.trim().chars().take(2000).collect(), None => r.get("description") };
    let data = match b.get("data") { Some(d) if d.is_object() => d.clone(), Some(_) => return Err(AppError::BadRequest("data is a JSON object".into())), None => r.get("data") };
    let team = match b.get("team_id") {
        None => r.get("team_id"),
        Some(Value::Null) => None,
        Some(v) => check_team(&state, user.id, Some(v.as_str().and_then(|s| s.parse().ok()).ok_or_else(|| AppError::BadRequest("team_id names a team".into()))?)).await?,
    };
    sqlx::query("UPDATE cad_presets SET name = $2, description = $3, data = $4, team_id = $5, updated_at = now() WHERE id = $1")
        .bind(id).bind(&name).bind(description).bind(data).bind(team).execute(&state.pool).await.map_err(|e| match e {
            sqlx::Error::Database(d) if d.is_unique_violation() => AppError::Api(StatusCode::CONFLICT, "name_taken", format!("you already have a {} called {name}", kind_name(&kind).unwrap_or("preset"))),
            e => e.into(),
        })?;
    Ok(Json(json!({ "ok": true, "id": id, "name": name, "team_id": team })))
}

/// `DELETE /api/cad/presets/{id}`
pub async fn remove(State(state): State<AppState>, AuthUser(user): AuthUser, Path(id): Path<Uuid>) -> AppResult<Json<Value>> {
    let owner: Option<i64> = sqlx::query_scalar(&format!("SELECT p.owner_id FROM cad_presets p WHERE {READABLE} AND p.id = $2"))
        .bind(user.id).bind(id).fetch_optional(&state.pool).await?;
    match owner { None => return Err(AppError::NotFound), Some(o) if o != user.id => return Err(AppError::Forbidden), _ => {} }
    sqlx::query("DELETE FROM cad_presets WHERE id = $1").bind(id).execute(&state.pool).await?;
    Ok(Json(json!({ "ok": true })))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn names_and_kinds() {
        assert_eq!(clean_name("  A3   with\n logo ").unwrap(), "A3 with logo");
        assert!(clean_name("   ").is_err());
        assert!(clean_name(&"x".repeat(121)).is_err());
        assert_eq!(kind_name("drawing_template"), Some("drawing template"));
        assert_eq!(kind_name("sheet_metal_rule"), Some("sheet metal rule"));
        assert!(kind_name("anything").is_none());
    }
}
