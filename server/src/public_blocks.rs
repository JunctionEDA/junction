//! Design blocks shared publicly (forum request "public sharing of design blocks", like Altium's public reuse blocks):
//! a copy of a block from a project's design block library (its schematic and / or board text and its .json fields)
//! that anyone can search, preview and add to a library of their own.  One per owner and name: publishing again
//! replaces it.  Reading needs no account; publishing, adding (which counts a use) and taking down do.
//!
//! - `GET    /api/public/design-blocks?q=&owner=&limit=` — `{blocks: [{id, name, description, keywords, owner, has_sch,
//!   has_pcb, license, uses, updated_at}]}`, newest first, or by how well name, keywords and description match q.
//! - `GET    /api/public/design-blocks/{id}` — one block with its `sch`, `pcb` and `meta` texts.
//! - `POST   /api/public/design-blocks` — `{name, description?, keywords?, sch?, pcb?, meta?, license?}`: publish.
//! - `POST   /api/public/design-blocks/{id}/use` — counts one more use (the editor calls it when a block is added).
//! - `DELETE /api/public/design-blocks/{id}` — its owner or an admin takes it down.

use axum::extract::{Path, Query, State};
use axum::Json;
use serde::Deserialize;
use serde_json::{json, Value};
use sqlx::Row;
use uuid::Uuid;

use crate::auth::{AuthUser, MaybeAuthUser};
use crate::error::{AppError, AppResult};
use crate::AppState;

/// The largest schematic or board text a public block may have.
pub const MAX_TEXT_BYTES: usize = 4 * 1024 * 1024;
/// The request body cap (both texts and the fields).
pub const MAX_BODY_BYTES: usize = 2 * MAX_TEXT_BYTES + 256 * 1024;
const LICENSES: &[&str] = &["CC-BY-4.0", "CC-BY-SA-4.0", "CC0-1.0", "MIT", "CERN-OHL-P-2.0", "CERN-OHL-S-2.0", "CERN-OHL-W-2.0"];

#[derive(Deserialize)]
pub struct ListQuery {
    #[serde(default)]
    pub q: Option<String>,
    #[serde(default)]
    pub owner: Option<String>,
    #[serde(default)]
    pub limit: Option<i64>,
}

#[derive(Deserialize)]
pub struct Publish {
    pub name: String,
    #[serde(default)]
    pub description: String,
    #[serde(default)]
    pub keywords: String,
    #[serde(default)]
    pub sch: Option<String>,
    #[serde(default)]
    pub pcb: Option<String>,
    #[serde(default)]
    pub meta: Option<String>,
    #[serde(default)]
    pub license: Option<String>,
}

/// A design block name as KiCad allows it in a library (a file name stem).
pub fn valid_name(name: &str) -> bool {
    let n = name.trim();
    !n.is_empty() && n.len() <= 120 && !n.starts_with('.') && !n.contains("..")
        && n.chars().all(|c| !c.is_control() && !"/\\:*?\"<>|".contains(c))
}

/// The text kept for a block's schematic or board: it must be that kind of KiCad file.
pub fn check_text(text: &Option<String>, head: &str, what: &str) -> Result<(), String> {
    let Some(t) = text else { return Ok(()) };
    if t.len() > MAX_TEXT_BYTES { return Err(format!("the {what} is larger than {} MB", MAX_TEXT_BYTES / 1024 / 1024)); }
    if !t.trim_start().starts_with(head) { return Err(format!("the {what} is not a KiCad {what} file")); }
    Ok(())
}

/// How well a block matches the words of a search: name over keywords over description (0 = not at all).
pub fn score(q: &str, name: &str, keywords: &str, description: &str) -> i32 {
    let (name, keywords, description) = (name.to_lowercase(), keywords.to_lowercase(), description.to_lowercase());
    let mut total = 0;
    for w in q.split_whitespace().map(str::to_lowercase) {
        let s = if name == w { 8 } else if name.contains(&w) { 5 } else if keywords.split_whitespace().any(|k| k == w) { 4 }
            else if keywords.contains(&w) { 3 } else if description.contains(&w) { 1 } else { 0 };
        if s == 0 { return 0; }
        total += s;
    }
    total
}

fn row_json(r: &sqlx::postgres::PgRow, full: bool) -> Value {
    let sch: Option<String> = r.get("sch");
    let pcb: Option<String> = r.get("pcb");
    let updated: chrono::DateTime<chrono::Utc> = r.get("updated_at");
    let mut v = json!({
        "id": r.get::<Uuid, _>("id"), "name": r.get::<String, _>("name"), "description": r.get::<String, _>("description"),
        "keywords": r.get::<String, _>("keywords"), "owner": r.get::<String, _>("login"), "license": r.get::<String, _>("license"),
        "uses": r.get::<i32, _>("uses"), "has_sch": sch.is_some(), "has_pcb": pcb.is_some(), "updated_at": updated.to_rfc3339(),
    });
    if full {
        v["sch"] = json!(sch);
        v["pcb"] = json!(pcb);
        v["meta"] = json!(r.get::<Option<String>, _>("meta"));
    }
    v
}

const COLUMNS: &str = "b.id, b.name, b.description, b.keywords, b.sch, b.pcb, b.meta, b.license, b.uses, b.updated_at, u.login";

/// `GET /api/public/design-blocks`
pub async fn list(State(state): State<AppState>, Query(q): Query<ListQuery>) -> AppResult<Json<Value>> {
    let limit = q.limit.unwrap_or(60).clamp(1, 200) as usize;
    let rows = sqlx::query(&format!("SELECT {COLUMNS} FROM public_design_blocks b JOIN users u ON u.id = b.owner_id
                                     WHERE ($1::text IS NULL OR lower(u.login) = lower($1)) ORDER BY b.updated_at DESC LIMIT 2000"))
        .bind(q.owner.as_deref().filter(|s| !s.is_empty()))
        .fetch_all(&state.pool).await.map_err(|e| anyhow::anyhow!("public blocks: {e}"))?;
    let words = q.q.as_deref().map(str::trim).filter(|s| !s.is_empty());
    let mut found: Vec<(i32, Value)> = rows.iter().filter_map(|r| {
        let s = match words { Some(w) => score(w, &r.get::<String, _>("name"), &r.get::<String, _>("keywords"), &r.get::<String, _>("description")), None => 1 };
        (s > 0).then(|| (s, row_json(r, false)))
    }).collect();
    if words.is_some() { found.sort_by(|a, b| b.0.cmp(&a.0)); }
    Ok(Json(json!({ "blocks": found.into_iter().take(limit).map(|(_, v)| v).collect::<Vec<_>>() })))
}

/// `GET /api/public/design-blocks/{id}`
pub async fn get_one(State(state): State<AppState>, Path(id): Path<Uuid>) -> AppResult<Json<Value>> {
    let r = sqlx::query(&format!("SELECT {COLUMNS} FROM public_design_blocks b JOIN users u ON u.id = b.owner_id WHERE b.id = $1"))
        .bind(id).fetch_optional(&state.pool).await.map_err(|e| anyhow::anyhow!("public block: {e}"))?
        .ok_or(AppError::NotFound)?;
    Ok(Json(row_json(&r, true)))
}

/// `POST /api/public/design-blocks`
pub async fn publish(State(state): State<AppState>, AuthUser(user): AuthUser, Json(p): Json<Publish>) -> AppResult<Json<Value>> {
    if !valid_name(&p.name) { return Err(AppError::BadRequest("give the block a name that could be a file name".into())); }
    if p.sch.is_none() && p.pcb.is_none() { return Err(AppError::BadRequest("a design block needs its schematic, its board or both".into())); }
    check_text(&p.sch, "(kicad_sch", "schematic").map_err(AppError::BadRequest)?;
    check_text(&p.pcb, "(kicad_pcb", "board").map_err(AppError::BadRequest)?;
    let license = p.license.as_deref().unwrap_or("CC-BY-4.0");
    if !LICENSES.contains(&license) { return Err(AppError::BadRequest(format!("the license is one of {}", LICENSES.join(", ")))); }
    let meta = p.meta.filter(|m| m.len() <= 256 * 1024);
    let description: String = p.description.chars().take(2000).collect();
    let keywords: String = p.keywords.chars().take(400).collect();
    let id: Uuid = sqlx::query_scalar(
        "INSERT INTO public_design_blocks (owner_id, name, description, keywords, sch, pcb, meta, license)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
         ON CONFLICT (owner_id, name) DO UPDATE SET description = EXCLUDED.description, keywords = EXCLUDED.keywords,
             sch = EXCLUDED.sch, pcb = EXCLUDED.pcb, meta = EXCLUDED.meta, license = EXCLUDED.license, updated_at = now()
         RETURNING id")
        .bind(user.id).bind(p.name.trim()).bind(description).bind(keywords).bind(p.sch).bind(p.pcb).bind(meta).bind(license)
        .fetch_one(&state.pool).await.map_err(|e| anyhow::anyhow!("publish block: {e}"))?;
    Ok(Json(json!({ "id": id, "name": p.name.trim(), "owner": user.login, "license": license })))
}

/// `POST /api/public/design-blocks/{id}/use`
pub async fn used(State(state): State<AppState>, MaybeAuthUser(_user): MaybeAuthUser, Path(id): Path<Uuid>) -> AppResult<Json<Value>> {
    let n = sqlx::query("UPDATE public_design_blocks SET uses = uses + 1 WHERE id = $1").bind(id)
        .execute(&state.pool).await.map_err(|e| anyhow::anyhow!("block use: {e}"))?.rows_affected();
    if n == 0 { return Err(AppError::NotFound); }
    Ok(Json(json!({ "ok": true })))
}

/// `DELETE /api/public/design-blocks/{id}`
pub async fn remove(State(state): State<AppState>, AuthUser(user): AuthUser, Path(id): Path<Uuid>) -> AppResult<Json<Value>> {
    let owner: Option<i64> = sqlx::query_scalar("SELECT owner_id FROM public_design_blocks WHERE id = $1").bind(id)
        .fetch_optional(&state.pool).await.map_err(|e| anyhow::anyhow!("public block: {e}"))?;
    let Some(owner) = owner else { return Err(AppError::NotFound) };
    if owner != user.id && !crate::plugins::is_admin(&user.login) { return Err(AppError::Forbidden); }
    sqlx::query("DELETE FROM public_design_blocks WHERE id = $1").bind(id).execute(&state.pool).await
        .map_err(|e| anyhow::anyhow!("take down block: {e}"))?;
    Ok(Json(json!({ "ok": true })))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn names_texts_and_search() {
        assert!(valid_name("LDO 3V3") && valid_name("usb-c_power"));
        assert!(!valid_name("") && !valid_name("../x") && !valid_name("a/b") && !valid_name(".hidden"));
        assert!(check_text(&Some("(kicad_sch (version 1))".into()), "(kicad_sch", "schematic").is_ok());
        assert!(check_text(&Some("(kicad_pcb)".into()), "(kicad_sch", "schematic").is_err());
        assert!(check_text(&None, "(kicad_pcb", "board").is_ok());
        assert_eq!(score("ldo", "LDO", "", ""), 8);
        assert!(score("ldo 3v3", "LDO_3V3", "regulator", "") > score("regulator", "LDO_3V3", "regulator", ""));
        assert_eq!(score("buck", "LDO", "regulator", "linear"), 0);
        assert_eq!(score("usb power", "USB-C sink", "power pd", ""), 5 + 4);
    }
}
