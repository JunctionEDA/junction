//! Design lifecycle (migration 0286): what Altium keeps in its managed content server and Project Releaser and
//! Cadence in its library revisions, for a Junction project.
//!
//! - Item revisions: a design block (its sheet, board and metadata) or a library part (a symbol or footprint's
//!   s-expression) saved as revision 1, 2, ... with a lifecycle state (draft, released, obsolete).  Saving what the
//!   latest revision already holds makes no new one.
//! - Releases: a revision name ("A", "1.2") tied to a named version the server keeps for good, frozen with the
//!   checks it passed and, when given, the fabrication share link of the package that went out.
//! - Requirements: REQ-1 ... with the parts, nets, rules, documents or measurements that meet them, and a status.
//! - Where used: the person's projects whose schematics or boards place a library part, read from the stored files.

use std::collections::BTreeMap;

use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::routing::{get, patch};
use axum::{Json, Router};
use serde::Deserialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use sqlx::Row;
use uuid::Uuid;

use crate::auth::AuthUser;
use crate::persist::User;
use crate::error::{AppError, AppResult};
use crate::persist;
use crate::AppState;

pub fn routes() -> Router<AppState> {
    Router::new()
        .route("/api/projects/{id}/revisions", get(list_revisions).post(create_revision))
        .route("/api/revisions/{rid}", get(get_revision).patch(update_revision))
        .route("/api/projects/{id}/releases", get(list_releases).post(create_release))
        .route("/api/releases/{rid}", patch(update_release))
        .route("/api/projects/{id}/requirements", get(list_requirements).post(create_requirement))
        .route("/api/requirements/{rid}", patch(update_requirement).delete(delete_requirement))
        .route("/api/projects/{id}/requirements/results", get(assertion_results).post(save_assertion_results))
        .route("/api/where-used", get(where_used))
}

const KINDS: [&str; 3] = ["block", "symbol", "footprint"];
const STATES: [&str; 3] = ["draft", "released", "obsolete"];
const REQ_STATUS: [&str; 4] = ["open", "met", "failed", "waived"];
const LINK_KINDS: [&str; 5] = ["ref", "net", "rule", "document", "measure"];
const MAX_CONTENT: usize = 8 * 1024 * 1024;

fn bad(msg: impl Into<String>) -> AppError {
    AppError::BadRequest(msg.into())
}

async fn role(state: &AppState, user: &User, project: Uuid) -> AppResult<String> {
    persist::effective_role(&state.pool, user.id, project).await?.ok_or(AppError::NotFound)
}

async fn editor(state: &AppState, user: &User, project: Uuid) -> AppResult<()> {
    if role(state, user, project).await? == "editor" {
        Ok(())
    } else {
        Err(AppError::Api(StatusCode::FORBIDDEN, "edit_denied", "Only an editor of the project can do that.".into()))
    }
}

fn clip(s: &str, n: usize) -> String {
    s.trim().chars().take(n).collect()
}

/// An item id is "library:name": both parts present, no control characters, at most 200 characters.
fn item_id(s: &str) -> AppResult<String> {
    let s = s.trim();
    match s.split_once(':') {
        Some((lib, name)) if !lib.is_empty() && !name.is_empty() && s.len() <= 200 && !s.chars().any(char::is_control) => Ok(s.to_string()),
        _ => Err(bad("item is \"library:name\".")),
    }
}

fn hash_of(content: &Value) -> String {
    // the key order of a JSON object is kept as sent: hash a canonical form so the same files hash alike
    fn canon(v: &Value) -> Value {
        match v {
            Value::Object(m) => Value::Object(m.iter().map(|(k, v)| (k.clone(), canon(v))).collect::<BTreeMap<_, _>>().into_iter().collect()),
            Value::Array(a) => Value::Array(a.iter().map(canon).collect()),
            x => x.clone(),
        }
    }
    let text = serde_json::to_string(&canon(content)).unwrap_or_default();
    Sha256::digest(text.as_bytes()).iter().map(|b| format!("{b:02x}")).collect()
}

fn ts(r: &sqlx::postgres::PgRow, col: &str) -> String {
    r.get::<chrono::DateTime<chrono::Utc>, _>(col).to_rfc3339()
}

// ---------------------------------------------------------------- item revisions

fn revision_json(r: &sqlx::postgres::PgRow, with_content: bool) -> Value {
    let mut v = json!({
        "id": r.get::<i64, _>("id"), "kind": r.get::<String, _>("kind"), "item": r.get::<String, _>("item"),
        "revision": r.get::<i32, _>("revision"), "state": r.get::<String, _>("state"), "note": r.get::<String, _>("note"),
        "hash": r.get::<String, _>("hash"), "author": r.get::<Option<String>, _>("author"), "createdAt": ts(r, "created_at"),
    });
    if with_content {
        v["content"] = r.get::<Value, _>("content");
    }
    v
}

const REV_COLS: &str = "r.id, r.kind, r.item, r.revision, r.state, r.note, r.hash, r.created_at, u.login AS author";

#[derive(Deserialize)]
struct RevQuery {
    kind: Option<String>,
    item: Option<String>,
    #[serde(default)]
    content: bool,
}

/// `GET /api/projects/{id}/revisions?kind=block&item=lib:name`: the revisions, newest first (every member).
async fn list_revisions(State(state): State<AppState>, AuthUser(user): AuthUser, Path(id): Path<Uuid>, Query(q): Query<RevQuery>) -> AppResult<Json<Value>> {
    role(&state, &user, id).await?;
    let content = if q.content { ", r.content" } else { "" };
    let rows = sqlx::query(&format!(
        "SELECT {REV_COLS}{content} FROM item_revisions r LEFT JOIN users u ON u.id = r.created_by
         WHERE r.project_id = $1 AND ($2::text IS NULL OR r.kind = $2) AND ($3::text IS NULL OR r.item = $3)
         ORDER BY r.item, r.revision DESC LIMIT 500"))
        .bind(id).bind(q.kind.as_deref()).bind(q.item.as_deref().map(str::trim))
        .fetch_all(&state.pool).await?;
    Ok(Json(json!({ "revisions": rows.iter().map(|r| revision_json(r, q.content)).collect::<Vec<_>>() })))
}

#[derive(Deserialize)]
struct NewRevision {
    kind: String,
    item: String,
    content: Value,
    #[serde(default)]
    note: String,
    #[serde(default)]
    state: Option<String>,
}

/// `POST /api/projects/{id}/revisions`: the next revision of a block or part (editors).  The same content as the
/// latest revision makes none: the answer is that revision with "unchanged": true.
async fn create_revision(State(state): State<AppState>, AuthUser(user): AuthUser, Path(id): Path<Uuid>, Json(req): Json<NewRevision>) -> AppResult<Json<Value>> {
    editor(&state, &user, id).await?;
    let kind = req.kind.trim();
    if !KINDS.contains(&kind) {
        return Err(bad("kind is block, symbol or footprint."));
    }
    let item = item_id(&req.item)?;
    if !req.content.is_object() || req.content.as_object().is_some_and(|m| m.is_empty()) {
        return Err(bad("content is the item's files: {sch, pcb, json} for a block, {text} for a part."));
    }
    if serde_json::to_string(&req.content).map(|s| s.len()).unwrap_or(0) > MAX_CONTENT {
        return Err(bad("The item is larger than 8 MB."));
    }
    let st = req.state.as_deref().unwrap_or("released");
    if !STATES.contains(&st) {
        return Err(bad("state is draft, released or obsolete."));
    }
    let hash = hash_of(&req.content);
    let mut tx = state.pool.begin().await?;
    // one writer at a time per item, so two saves cannot take the same number
    sqlx::query("SELECT pg_advisory_xact_lock(hashtext($1 || $2 || $3))").bind(id.to_string()).bind(kind).bind(&item).execute(&mut *tx).await?;
    if let Some(last) = sqlx::query(&format!(
        "SELECT {REV_COLS} FROM item_revisions r LEFT JOIN users u ON u.id = r.created_by
         WHERE r.project_id = $1 AND r.kind = $2 AND r.item = $3 ORDER BY r.revision DESC LIMIT 1"))
        .bind(id).bind(kind).bind(&item).fetch_optional(&mut *tx).await?
    {
        if last.get::<String, _>("hash") == hash {
            tx.commit().await?;
            let mut v = revision_json(&last, false);
            v["unchanged"] = json!(true);
            return Ok(Json(v));
        }
    }
    let row = sqlx::query(
        "INSERT INTO item_revisions (project_id, kind, item, revision, state, content, hash, note, created_by)
         VALUES ($1, $2, $3, COALESCE((SELECT MAX(revision) FROM item_revisions WHERE project_id = $1 AND kind = $2 AND item = $3), 0) + 1, $4, $5, $6, $7, $8)
         RETURNING id")
        .bind(id).bind(kind).bind(&item).bind(st).bind(&req.content).bind(&hash).bind(clip(&req.note, 2000)).bind(user.id)
        .fetch_one(&mut *tx).await?;
    let rid: i64 = row.get("id");
    tx.commit().await?;
    let r = sqlx::query(&format!("SELECT {REV_COLS} FROM item_revisions r LEFT JOIN users u ON u.id = r.created_by WHERE r.id = $1"))
        .bind(rid).fetch_one(&state.pool).await?;
    Ok(Json(revision_json(&r, false)))
}

async fn revision_project(state: &AppState, rid: i64) -> AppResult<Uuid> {
    sqlx::query_scalar("SELECT project_id FROM item_revisions WHERE id = $1").bind(rid).fetch_optional(&state.pool).await?.ok_or(AppError::NotFound)
}

/// `GET /api/revisions/{rid}`: one revision with its content (every member).
async fn get_revision(State(state): State<AppState>, AuthUser(user): AuthUser, Path(rid): Path<i64>) -> AppResult<Json<Value>> {
    role(&state, &user, revision_project(&state, rid).await?).await?;
    let r = sqlx::query(&format!("SELECT {REV_COLS}, r.content FROM item_revisions r LEFT JOIN users u ON u.id = r.created_by WHERE r.id = $1"))
        .bind(rid).fetch_one(&state.pool).await?;
    Ok(Json(revision_json(&r, true)))
}

#[derive(Deserialize)]
struct RevisionPatch {
    state: Option<String>,
    note: Option<String>,
}

/// `PATCH /api/revisions/{rid}` {state, note}: move a revision through its lifecycle (editors).
async fn update_revision(State(state): State<AppState>, AuthUser(user): AuthUser, Path(rid): Path<i64>, Json(req): Json<RevisionPatch>) -> AppResult<Json<Value>> {
    editor(&state, &user, revision_project(&state, rid).await?).await?;
    if let Some(s) = req.state.as_deref() {
        if !STATES.contains(&s) {
            return Err(bad("state is draft, released or obsolete."));
        }
    }
    sqlx::query("UPDATE item_revisions SET state = COALESCE($2, state), note = COALESCE($3, note) WHERE id = $1")
        .bind(rid).bind(req.state.as_deref()).bind(req.note.as_deref().map(|n| clip(n, 2000))).execute(&state.pool).await?;
    let r = sqlx::query(&format!("SELECT {REV_COLS} FROM item_revisions r LEFT JOIN users u ON u.id = r.created_by WHERE r.id = $1"))
        .bind(rid).fetch_one(&state.pool).await?;
    Ok(Json(revision_json(&r, false)))
}

// ---------------------------------------------------------------- releases

fn release_json(state: &AppState, r: &sqlx::postgres::PgRow) -> Value {
    let token: Option<String> = r.get("fab_token");
    json!({
        "id": r.get::<i64, _>("id"), "revision": r.get::<String, _>("revision"), "state": r.get::<String, _>("state"), "notes": r.get::<String, _>("notes"),
        "versionId": r.get::<Option<Uuid>, _>("version_id"), "checks": r.get::<Value, _>("checks"),
        "fabLink": token.map(|t| format!("{}/fab/{}", state.cfg.site_url, t)), "author": r.get::<Option<String>, _>("author"), "createdAt": ts(r, "created_at"),
    })
}
const REL_COLS: &str = "r.id, r.revision, r.state, r.notes, r.version_id, r.checks, r.fab_token, r.created_at, u.login AS author";

/// `GET /api/projects/{id}/releases`: newest first (every member).
async fn list_releases(State(state): State<AppState>, AuthUser(user): AuthUser, Path(id): Path<Uuid>) -> AppResult<Json<Value>> {
    role(&state, &user, id).await?;
    let rows = sqlx::query(&format!("SELECT {REL_COLS} FROM project_releases r LEFT JOIN users u ON u.id = r.created_by WHERE r.project_id = $1 ORDER BY r.created_at DESC LIMIT 200"))
        .bind(id).fetch_all(&state.pool).await?;
    Ok(Json(json!({ "releases": rows.iter().map(|r| release_json(&state, r)).collect::<Vec<_>>() })))
}

#[derive(Deserialize)]
struct NewRelease {
    revision: String,
    #[serde(default)]
    notes: String,
    #[serde(default)]
    checks: Value,
    #[serde(default, rename = "fabToken")]
    fab_token: Option<String>,
}

/// `POST /api/projects/{id}/releases`: keep the project as it is now as the named version "Release <revision>"
/// and record the release with the checks it passed (editors).  A revision name is used once per project.
async fn create_release(State(state): State<AppState>, AuthUser(user): AuthUser, Path(id): Path<Uuid>, Json(req): Json<NewRelease>) -> AppResult<Json<Value>> {
    editor(&state, &user, id).await?;
    let access = crate::access::resolve(&state.pool, &crate::access::Viewer::user(&user), id).await?.ok_or(AppError::NotFound)?;
    if !access.can_release() {
        return Err(AppError::Api(StatusCode::FORBIDDEN, "release_denied", "Your role in this project's team does not release projects.".into()));
    }
    // An enterprise service may hold releases for approval (ext.rs; junction-enterprise's approval workflows).
    if let Some(held) = crate::ext::release_gate(&state, id, &user, &req.revision, &req.notes).await? {
        return Err(held);
    }
    let out = release_now(&state, &user, id, req).await?;
    if let Some(team) = crate::teams::team_of_project(&state.pool, id).await? {
        crate::teams::audit(&state.pool, team, Some(user.id), "release.create", out["revision"].as_str().unwrap_or(""), json!({ "project": id, "release": out["id"], "revision": out["revision"], "state": out["state"] })).await;
    }
    Ok(Json(out))
}

/// Release as `user` without asking the gate: the enterprise service, once a release is approved.
pub(crate) async fn release_approved(state: &AppState, user: &User, id: Uuid, revision: &str, notes: &str) -> AppResult<Value> {
    release_now(state, user, id, NewRelease { revision: revision.into(), notes: notes.into(), checks: json!({}), fab_token: None }).await
}

async fn release_now(state: &AppState, user: &User, id: Uuid, req: NewRelease) -> AppResult<Value> {
    let state = state.clone();
    let user = user.clone();
    let rev = clip(&req.revision, 40);
    if rev.is_empty() || rev.chars().any(char::is_control) {
        return Err(bad("A release needs a revision name, such as A or 1.0."));
    }
    let taken: bool = sqlx::query_scalar("SELECT EXISTS (SELECT 1 FROM project_releases WHERE project_id = $1 AND revision = $2)").bind(id).bind(&rev).fetch_one(&state.pool).await?;
    if taken {
        return Err(AppError::Api(StatusCode::CONFLICT, "release_exists", format!("Revision {rev} is already released; give the next one a new name.")));
    }
    if let Some(t) = req.fab_token.as_deref() {
        let ok: bool = sqlx::query_scalar("SELECT EXISTS (SELECT 1 FROM fab_shares WHERE token = $1 AND project_id = $2)").bind(t).bind(id).fetch_one(&state.pool).await?;
        if !ok {
            return Err(bad("fabToken is not a share of this project."));
        }
    }
    let notes = clip(&req.notes, 4000);
    let vid = crate::versions::keep_named(&state, &user, id, &format!("Release {rev}"), &notes).await?;
    let checks = if req.checks.is_object() { req.checks.clone() } else { json!({}) };
    let rid: i64 = sqlx::query_scalar(
        "INSERT INTO project_releases (project_id, revision, version_id, notes, checks, fab_token, created_by) VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id")
        .bind(id).bind(&rev).bind(vid).bind(&notes).bind(&checks).bind(req.fab_token.as_deref()).bind(user.id)
        .fetch_one(&state.pool).await?;
    let r = sqlx::query(&format!("SELECT {REL_COLS} FROM project_releases r LEFT JOIN users u ON u.id = r.created_by WHERE r.id = $1")).bind(rid).fetch_one(&state.pool).await?;
    let out = release_json(&state, &r);
    // PLM: the project's webhooks hear of the release (secrets.rs)
    crate::secrets::fire(&state, id, "release", json!({ "release": out }));
    // An enterprise service hears of every team release, approved through it or not (ext.rs).
    crate::ext::released(&state, id, user.id, &rev);
    Ok(out)
}

#[derive(Deserialize)]
struct ReleasePatch {
    state: Option<String>,
    notes: Option<String>,
}

/// `PATCH /api/releases/{rid}` {state: released | obsolete, notes} (editors).  The files of a release never change.
async fn update_release(State(state): State<AppState>, AuthUser(user): AuthUser, Path(rid): Path<i64>, Json(req): Json<ReleasePatch>) -> AppResult<Json<Value>> {
    let pid: Uuid = sqlx::query_scalar("SELECT project_id FROM project_releases WHERE id = $1").bind(rid).fetch_optional(&state.pool).await?.ok_or(AppError::NotFound)?;
    editor(&state, &user, pid).await?;
    if let Some(s) = req.state.as_deref() {
        if s != "released" && s != "obsolete" {
            return Err(bad("state is released or obsolete."));
        }
    }
    sqlx::query("UPDATE project_releases SET state = COALESCE($2, state), notes = COALESCE($3, notes) WHERE id = $1")
        .bind(rid).bind(req.state.as_deref()).bind(req.notes.as_deref().map(|n| clip(n, 4000))).execute(&state.pool).await?;
    let r = sqlx::query(&format!("SELECT {REL_COLS} FROM project_releases r LEFT JOIN users u ON u.id = r.created_by WHERE r.id = $1")).bind(rid).fetch_one(&state.pool).await?;
    let out = release_json(&state, &r);
    if req.state.is_some() {
        crate::secrets::fire(&state, pid, "release_state", json!({ "release": out }));
        if let Some(team) = crate::teams::team_of_project(&state.pool, pid).await? {
            crate::teams::audit(&state.pool, team, Some(user.id), "release.state", out["revision"].as_str().unwrap_or(""),
                json!({ "project": pid, "release": out["id"], "revision": out["revision"], "state": out["state"] })).await;
        }
    }
    Ok(Json(out))
}

// ---------------------------------------------------------------- requirements

fn requirement_json(r: &sqlx::postgres::PgRow) -> Value {
    json!({
        "id": r.get::<i64, _>("id"), "key": r.get::<String, _>("key"), "title": r.get::<String, _>("title"), "text": r.get::<String, _>("text"),
        "status": r.get::<String, _>("status"), "links": r.get::<Value, _>("links"), "verification": r.get::<String, _>("verification"),
        "assertion": r.get::<String, _>("assertion"), "result": r.get::<Option<Value>, _>("result"),
        "author": r.get::<Option<String>, _>("author"), "createdAt": ts(r, "created_at"), "updatedAt": ts(r, "updated_at"),
    })
}
const REQ_COLS: &str = "r.id, r.key, r.title, r.text, r.status, r.links, r.verification, r.assertion, r.result, r.created_at, r.updated_at, u.login AS author";

/// The links of a requirement as sent, checked: at most 100, each {kind, target, note?}.
fn clean_links(v: &Value) -> AppResult<Value> {
    let Some(list) = v.as_array() else { return Err(bad("links is a list of {kind, target}.")) };
    if list.len() > 100 {
        return Err(bad("A requirement links to 100 items at most."));
    }
    let mut out = Vec::new();
    for l in list {
        let kind = l["kind"].as_str().unwrap_or("").trim();
        let target = l["target"].as_str().unwrap_or("").trim();
        if !LINK_KINDS.contains(&kind) || target.is_empty() || target.len() > 300 {
            return Err(bad("Each link is {kind: ref | net | rule | document | measure, target}."));
        }
        let mut o = json!({ "kind": kind, "target": target });
        if let Some(n) = l["note"].as_str() {
            if !n.trim().is_empty() {
                o["note"] = json!(clip(n, 500));
            }
        }
        if !out.contains(&o) {
            out.push(o);
        }
    }
    Ok(Value::Array(out))
}

/// `GET /api/projects/{id}/requirements` (every member), in key order.
async fn list_requirements(State(state): State<AppState>, AuthUser(user): AuthUser, Path(id): Path<Uuid>) -> AppResult<Json<Value>> {
    role(&state, &user, id).await?;
    let rows = sqlx::query(&format!("SELECT {REQ_COLS} FROM requirements r LEFT JOIN users u ON u.id = r.created_by WHERE r.project_id = $1
        ORDER BY substring(r.key from '^[^0-9]*'), NULLIF(substring(r.key from '[0-9]+'), '')::bigint NULLS LAST, r.key LIMIT 2000"))
        .bind(id).fetch_all(&state.pool).await?;
    Ok(Json(json!({ "requirements": rows.iter().map(requirement_json).collect::<Vec<_>>() })))
}

#[derive(Deserialize)]
struct NewRequirement {
    key: Option<String>,
    title: String,
    #[serde(default)]
    text: String,
    #[serde(default)]
    status: Option<String>,
    #[serde(default)]
    links: Option<Value>,
    #[serde(default)]
    verification: String,
    /// Checks the board engine measures, one per line ("length USB_DP <= 50 mm").
    #[serde(default)]
    assertion: String,
}

/// `POST /api/projects/{id}/requirements` (editors): key REQ-n (the next number) unless one is given.
async fn create_requirement(State(state): State<AppState>, AuthUser(user): AuthUser, Path(id): Path<Uuid>, Json(req): Json<NewRequirement>) -> AppResult<Json<Value>> {
    editor(&state, &user, id).await?;
    let title = clip(&req.title, 300);
    if title.is_empty() {
        return Err(bad("A requirement needs a title."));
    }
    let status = req.status.as_deref().unwrap_or("open");
    if !REQ_STATUS.contains(&status) {
        return Err(bad("status is open, met, failed or waived."));
    }
    let links = match &req.links { Some(v) => clean_links(v)?, None => json!([]) };
    let mut tx = state.pool.begin().await?;
    sqlx::query("SELECT pg_advisory_xact_lock(hashtext('req' || $1))").bind(id.to_string()).execute(&mut *tx).await?;
    let key = match req.key.as_deref().map(|k| clip(k, 40)).filter(|k| !k.is_empty()) {
        Some(k) if !k.chars().any(char::is_whitespace) => k,
        Some(_) => return Err(bad("A requirement key has no spaces (REQ-12, PWR-3).")),
        None => {
            let n: i64 = sqlx::query_scalar("SELECT COALESCE(MAX(NULLIF(substring(key from '^REQ-([0-9]+)$'), '')::bigint), 0) + 1 FROM requirements WHERE project_id = $1")
                .bind(id).fetch_one(&mut *tx).await?;
            format!("REQ-{n}")
        }
    };
    let taken: bool = sqlx::query_scalar("SELECT EXISTS (SELECT 1 FROM requirements WHERE project_id = $1 AND key = $2)").bind(id).bind(&key).fetch_one(&mut *tx).await?;
    if taken {
        return Err(AppError::Api(StatusCode::CONFLICT, "requirement_exists", format!("There is already a requirement {key}.")));
    }
    let rid: i64 = sqlx::query_scalar("INSERT INTO requirements (project_id, key, title, text, status, links, verification, created_by, assertion) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING id")
        .bind(id).bind(&key).bind(&title).bind(clip(&req.text, 8000)).bind(status).bind(&links).bind(clip(&req.verification, 2000)).bind(user.id).bind(clip_lines(&req.assertion, 4000))
        .fetch_one(&mut *tx).await?;
    tx.commit().await?;
    let r = sqlx::query(&format!("SELECT {REQ_COLS} FROM requirements r LEFT JOIN users u ON u.id = r.created_by WHERE r.id = $1")).bind(rid).fetch_one(&state.pool).await?;
    Ok(Json(requirement_json(&r)))
}

#[derive(Deserialize)]
struct RequirementPatch {
    title: Option<String>,
    text: Option<String>,
    status: Option<String>,
    links: Option<Value>,
    verification: Option<String>,
    assertion: Option<String>,
}

/// `PATCH /api/requirements/{rid}` (editors): any of title, text, status, links (the whole list), verification,
/// assertion (changing it forgets the last result: it was measured against other checks).
async fn update_requirement(State(state): State<AppState>, AuthUser(user): AuthUser, Path(rid): Path<i64>, Json(req): Json<RequirementPatch>) -> AppResult<Json<Value>> {
    let pid: Uuid = sqlx::query_scalar("SELECT project_id FROM requirements WHERE id = $1").bind(rid).fetch_optional(&state.pool).await?.ok_or(AppError::NotFound)?;
    editor(&state, &user, pid).await?;
    if let Some(s) = req.status.as_deref() {
        if !REQ_STATUS.contains(&s) {
            return Err(bad("status is open, met, failed or waived."));
        }
    }
    if let Some(t) = req.title.as_deref() {
        if t.trim().is_empty() {
            return Err(bad("A requirement needs a title."));
        }
    }
    let links = match &req.links { Some(v) => Some(clean_links(v)?), None => None };
    sqlx::query("UPDATE requirements SET title = COALESCE($2, title), text = COALESCE($3, text), status = COALESCE($4, status), links = COALESCE($5, links),
                 verification = COALESCE($6, verification),
                 result = CASE WHEN $7::text IS NOT NULL AND $7 <> assertion THEN NULL ELSE result END,
                 assertion = COALESCE($7, assertion), updated_at = now() WHERE id = $1")
        .bind(rid).bind(req.title.as_deref().map(|t| clip(t, 300))).bind(req.text.as_deref().map(|t| clip(t, 8000))).bind(req.status.as_deref())
        .bind(links).bind(req.verification.as_deref().map(|t| clip(t, 2000))).bind(req.assertion.as_deref().map(|t| clip_lines(t, 4000)))
        .execute(&state.pool).await?;
    let r = sqlx::query(&format!("SELECT {REQ_COLS} FROM requirements r LEFT JOIN users u ON u.id = r.created_by WHERE r.id = $1")).bind(rid).fetch_one(&state.pool).await?;
    Ok(Json(requirement_json(&r)))
}

async fn delete_requirement(State(state): State<AppState>, AuthUser(user): AuthUser, Path(rid): Path<i64>) -> AppResult<Json<Value>> {
    let pid: Uuid = sqlx::query_scalar("SELECT project_id FROM requirements WHERE id = $1").bind(rid).fetch_optional(&state.pool).await?.ok_or(AppError::NotFound)?;
    editor(&state, &user, pid).await?;
    sqlx::query("DELETE FROM requirements WHERE id = $1").bind(rid).execute(&state.pool).await?;
    Ok(Json(json!({ "ok": true })))
}

// ---------------------------------------------------------------- design assertions

/// Like `clip`, but the line breaks stay: an assertion is one check per line.
fn clip_lines(s: &str, max: usize) -> String {
    let t: String = s.replace("\r\n", "\n").trim().chars().filter(|c| *c == '\n' || !c.is_control()).take(max).collect();
    t
}

#[derive(Deserialize)]
struct AssertionResults {
    /// The board the checks were measured on and its sequence number then.
    #[serde(rename = "docId")]
    doc_id: Option<Uuid>,
    seq: Option<i64>,
    /// [{id, pass, lines: [{line, check, pass, measured?, unit, limit, detail}]}]
    results: Vec<Value>,
}

/// `POST /api/projects/{id}/requirements/results` (editors): what the board engine measured for the requirements
/// that carry assertions (the web editor after edits, the desktop after a save, the MCP design_assertions tool).
/// The status follows: met when every line passes, failed otherwise; a waived requirement stays waived.
async fn save_assertion_results(State(state): State<AppState>, AuthUser(user): AuthUser, Path(id): Path<Uuid>, Json(req): Json<AssertionResults>) -> AppResult<Json<Value>> {
    editor(&state, &user, id).await?;
    if req.results.len() > 2000 {
        return Err(bad("At most 2000 results at once."));
    }
    let mut saved = 0;
    for r in &req.results {
        let (Some(rid), Some(pass)) = (r["id"].as_i64(), r["pass"].as_bool()) else { continue };
        let lines: Vec<Value> = r["lines"].as_array().map(|l| l.iter().take(40).map(|x| {
            let mut o = json!({ "line": clip(x["line"].as_str().unwrap_or(""), 300), "check": clip(x["check"].as_str().unwrap_or(""), 30),
                "pass": x["pass"].as_bool().unwrap_or(false), "unit": clip(x["unit"].as_str().unwrap_or(""), 10),
                "limit": clip(x["limit"].as_str().unwrap_or(""), 80), "detail": clip(x["detail"].as_str().unwrap_or(""), 400) });
            if let Some(m) = x["measured"].as_f64() {
                o["measured"] = json!(m);
            }
            o
        }).collect()).unwrap_or_default();
        let result = json!({ "pass": pass, "lines": lines, "docId": req.doc_id, "seq": req.seq, "at": chrono::Utc::now().to_rfc3339(), "by": user.login });
        let n = sqlx::query("UPDATE requirements SET result = $3, status = CASE WHEN status = 'waived' THEN status WHEN $4 THEN 'met' ELSE 'failed' END, updated_at = now()
                             WHERE id = $1 AND project_id = $2 AND assertion <> ''")
            .bind(rid).bind(id).bind(&result).bind(pass).execute(&state.pool).await?.rows_affected();
        saved += n;
    }
    Ok(Json(json!({ "saved": saved })))
}

#[derive(Deserialize)]
struct ResultsQuery {
    /// `strict=1`: answer 409 unless every assertion has run and passed (for a CI step).
    #[serde(default)]
    strict: Option<String>,
}

/// `GET /api/projects/{id}/requirements/results` (every member): the assertions with their last outcome, and the
/// counts.  With `?strict=1` the answer is 409 `assertions_failed` unless all of them passed, so a CI job can gate on it.
async fn assertion_results(State(state): State<AppState>, AuthUser(user): AuthUser, Path(id): Path<Uuid>, Query(q): Query<ResultsQuery>) -> AppResult<Response> {
    role(&state, &user, id).await?;
    let rows = sqlx::query("SELECT id, key, title, status, assertion, result FROM requirements WHERE project_id = $1 AND assertion <> '' ORDER BY id")
        .bind(id).fetch_all(&state.pool).await?;
    let (mut passed, mut failed, mut never, mut waived) = (0, 0, 0, 0);
    let list: Vec<Value> = rows.iter().map(|r| {
        let result = r.get::<Option<Value>, _>("result");
        let status = r.get::<String, _>("status");
        if status == "waived" { waived += 1 } else {
            match result.as_ref().and_then(|v| v["pass"].as_bool()) { Some(true) => passed += 1, Some(false) => failed += 1, None => never += 1 }
        }
        json!({ "id": r.get::<i64, _>("id"), "key": r.get::<String, _>("key"), "title": r.get::<String, _>("title"), "status": status,
                "assertion": r.get::<String, _>("assertion"), "result": result })
    }).collect();
    let body = json!({ "assertions": list, "passed": passed, "failed": failed, "notRun": never, "waived": waived, "ok": failed == 0 && never == 0 });
    let strict = q.strict.as_deref().is_some_and(|s| s == "1" || s == "true");
    if strict && (failed > 0 || never > 0) {
        return Ok((StatusCode::CONFLICT, Json(json!({ "code": "assertions_failed", "message": format!("{failed} failed, {never} not run yet."), "summary": body }))).into_response());
    }
    Ok(Json(body).into_response())
}

// ---------------------------------------------------------------- where used

#[derive(Deserialize)]
struct WhereQuery {
    item: String,
    kind: Option<String>,
}

/// The references placed with a library part in one file's text: symbols by `(lib_id "X")`, footprints by
/// `(footprint "X"`, each followed by its Reference property.
pub fn uses_in(text: &str, item: &str, footprint: bool) -> Vec<String> {
    let needle = if footprint { format!("(footprint \"{item}\"") } else { format!("(lib_id \"{item}\")") };
    let mut refs = Vec::new();
    let mut at = 0;
    while let Some(i) = text[at..].find(&needle) {
        let start = at + i + needle.len();
        // the Reference of this instance: the first one after it, before the next instance starts
        let rest = &text[start..];
        let end = rest.find(if footprint { "(footprint \"" } else { "(lib_id \"" }).unwrap_or(rest.len());
        let span = &rest[..end];
        let r = span.find("(property \"Reference\" \"").map(|j| {
            let s = &span[j + 23..];
            s[..s.find('"').unwrap_or(0)].to_string()
        });
        refs.push(r.unwrap_or_else(|| "?".into()));
        at = start;
    }
    refs
}

/// `GET /api/where-used?item=Lib:Name&kind=symbol|footprint`: every project of the caller whose stored schematics
/// (symbols) or boards (footprints) place the part, with the references.  Read from each file's latest stored
/// snapshot: edits made in the last few minutes may not be counted yet.
async fn where_used(State(state): State<AppState>, AuthUser(user): AuthUser, Query(q): Query<WhereQuery>) -> AppResult<Json<Value>> {
    let item = item_id(&q.item)?;
    let footprint = q.kind.as_deref() == Some("footprint");
    let mut out = Vec::new();
    let mut files = 0usize;
    for p in persist::list_projects_for_user(&state.pool, user.id).await?.into_iter().take(300) {
        let mut docs = Vec::new();
        for d in persist::project_documents(&state.pool, p.id).await? {
            let ext = if footprint { ".kicad_pcb" } else { ".kicad_sch" };
            if !d.path.ends_with(ext) {
                continue;
            }
            files += 1;
            let Some((_, bytes)) = persist::latest_snapshot(&state.pool, d.id).await? else { continue };
            let text = String::from_utf8_lossy(&bytes);
            if !text.contains(&item) {
                continue;
            }
            let mut refs = uses_in(&text, &item, footprint);
            refs.sort();
            refs.dedup();
            if !refs.is_empty() {
                docs.push(json!({ "document": d.path, "refs": refs }));
            }
        }
        if !docs.is_empty() {
            out.push(json!({ "projectId": p.id, "project": p.name, "owner": p.owner_login, "documents": docs }));
        }
    }
    Ok(Json(json!({ "item": item, "kind": if footprint { "footprint" } else { "symbol" }, "projects": out, "filesRead": files })))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn finds_the_instances_and_their_references() {
        let sch = r#"(lib_symbols (symbol "Device:R" (pin))) (symbol (lib_id "Device:R") (at 1 2) (property "Reference" "R1" (at 0 0)))
            (symbol (lib_id "Device:C") (property "Reference" "C1")) (symbol (lib_id "Device:R") (property "Value" "1k") (property "Reference" "R7"))"#;
        assert_eq!(uses_in(sch, "Device:R", false), vec!["R1", "R7"]);
        let pcb = r#"(footprint "Resistor_SMD:R_0402" (layer "F.Cu") (property "Reference" "R1")) (footprint "Resistor_SMD:R_0603" (property "Reference" "R2"))"#;
        assert_eq!(uses_in(pcb, "Resistor_SMD:R_0402", true), vec!["R1"]);
        assert!(uses_in(pcb, "Device:R", false).is_empty());
    }

    #[test]
    fn content_hashes_ignore_key_order() {
        assert_eq!(hash_of(&json!({"sch": "a", "pcb": "b"})), hash_of(&json!({"pcb": "b", "sch": "a"})));
        assert_ne!(hash_of(&json!({"sch": "a"})), hash_of(&json!({"sch": "b"})));
    }

    #[test]
    fn ids_and_links_are_checked() {
        assert!(item_id("Lib:Part").is_ok());
        assert!(item_id("Part").is_err());
        assert!(clean_links(&json!([{ "kind": "ref", "target": "U1" }, { "kind": "ref", "target": "U1" }])).unwrap().as_array().unwrap().len() == 1);
        assert!(clean_links(&json!([{ "kind": "pin", "target": "U1.1" }])).is_err());
    }
}
