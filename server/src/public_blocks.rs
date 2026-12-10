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
//! - `PATCH  /api/public/design-blocks/{id}` — `{name?, description?, keywords?, category?, visibility?, team_id?}`: its
//!   owner changes it (visibility private / team / public; team needs team_id of a team they are in).
//! - `POST   /api/public/design-blocks/{id}/copy` — a private copy in the caller's own library ("Add to my library").
//!
//! Since the Library (src/library.rs) a block is private, shared with a team or public; only public ones are listed
//! here and in the Community tab.  Junction's own starter blocks (library/starter-blocks.json) are public, owned by
//! "Junction", and read-only.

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
    #[serde(default)]
    pub visibility: Option<String>,
    #[serde(default)]
    pub team_id: Option<Uuid>,
    #[serde(default)]
    pub parts: Option<i32>,
    #[serde(default)]
    pub category: Option<String>,
}

#[derive(Deserialize)]
pub struct Patch {
    #[serde(default)]
    pub name: Option<String>,
    #[serde(default)]
    pub description: Option<String>,
    #[serde(default)]
    pub keywords: Option<String>,
    #[serde(default)]
    pub category: Option<String>,
    #[serde(default)]
    pub visibility: Option<String>,
    #[serde(default)]
    pub team_id: Option<Uuid>,
}

pub const VISIBILITIES: &[&str] = &["private", "team", "public"];

/// One of Junction's starter blocks: shipped with the server, public, read-only.
#[derive(Deserialize, Clone)]
pub struct Starter {
    pub id: Uuid,
    pub name: String,
    #[serde(default)]
    pub description: String,
    #[serde(default)]
    pub keywords: String,
    #[serde(default)]
    pub category: String,
    #[serde(default)]
    pub sch: Option<String>,
    #[serde(default)]
    pub pcb: Option<String>,
    #[serde(default)]
    pub meta: Option<String>,
    #[serde(default)]
    pub parts: i32,
}

/// The starter blocks, parsed once.
pub fn starters() -> &'static [Starter] {
    static S: std::sync::OnceLock<Vec<Starter>> = std::sync::OnceLock::new();
    S.get_or_init(|| serde_json::from_str(include_str!("../library/starter-blocks.json")).unwrap_or_default())
}

pub fn starter_json(b: &Starter, full: bool) -> Value {
    let mut v = json!({
        "id": b.id, "name": b.name, "description": b.description, "keywords": b.keywords, "category": b.category,
        "owner": "Junction", "official": true, "license": "CC0-1.0", "uses": 0, "visibility": "public", "mine": false,
        "has_sch": b.sch.is_some(), "has_pcb": b.pcb.is_some(), "parts": b.parts, "updated_at": "2026-12-10T00:00:00Z",
    });
    if full { v["sch"] = json!(b.sch); v["pcb"] = json!(b.pcb); v["meta"] = json!(b.meta); }
    v
}

/// The number of symbols with a reference in a block's schematic (power symbols, "#PWR", not counted), for the card.
pub fn count_parts(sch: Option<&str>) -> i32 {
    let Some(t) = sch else { return 0 };
    // the placed symbols only: the lib_symbols section holds each symbol's definition, which has a Reference too
    let (mut a, mut b) = (0, 0);
    if let Some(start) = t.find("(lib_symbols") {
        let mut depth = 0i32; let mut in_str = false; let mut esc = false;
        for (i, c) in t[start..].char_indices() {
            if in_str { if esc { esc = false } else if c == '\\' { esc = true } else if c == '"' { in_str = false } continue; }
            match c { '"' => in_str = true, '(' => depth += 1, ')' => { depth -= 1; if depth == 0 { a = start; b = start + i + 1; break; } } _ => {} }
        }
    }
    let rest = format!("{}{}", &t[..a], &t[b..]);
    let key = "(property \"Reference\" \"";
    let refs: std::collections::BTreeSet<&str> = rest.match_indices(key).filter_map(|(i, m)| {
        let v = &rest[i + m.len()..]; let v = &v[..v.find('"').unwrap_or(0)];
        if v.is_empty() || v.starts_with('#') { None } else { Some(v) }
    }).collect();
    refs.len() as i32
}

/// Whether this person may read a block: public ones, their own, and team ones of a team they are in.
pub async fn can_read(state: &AppState, user: Option<&crate::persist::User>, owner: i64, visibility: &str, team: Option<Uuid>) -> AppResult<bool> {
    if visibility == "public" { return Ok(true); }
    let Some(u) = user else { return Ok(false) };
    if u.id == owner { return Ok(true); }
    if visibility == "team" {
        if let Some(t) = team { return Ok(crate::teams::role_in(&state.pool, t, u.id).await.map_err(|e| anyhow::anyhow!("team role: {e}"))?.is_some()); }
    }
    Ok(false)
}

/// The visibility and team a person asked for, checked: team needs a team they are a member of.
pub async fn check_visibility(state: &AppState, user: &crate::persist::User, visibility: &str, team: Option<Uuid>) -> AppResult<Option<Uuid>> {
    if !VISIBILITIES.contains(&visibility) { return Err(AppError::BadRequest("visibility is private, team or public".into())); }
    if visibility != "team" { return Ok(None); }
    let Some(t) = team else { return Err(AppError::BadRequest("pick the team to share it with".into())) };
    if crate::teams::role_in(&state.pool, t, user.id).await.map_err(|e| anyhow::anyhow!("team role: {e}"))?.is_none() {
        return Err(AppError::Forbidden);
    }
    Ok(Some(t))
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

pub fn row_json(r: &sqlx::postgres::PgRow, full: bool) -> Value {
    let sch: Option<String> = r.get("sch");
    let pcb: Option<String> = r.get("pcb");
    let updated: chrono::DateTime<chrono::Utc> = r.get("updated_at");
    let mut v = json!({
        "id": r.get::<Uuid, _>("id"), "name": r.get::<String, _>("name"), "description": r.get::<String, _>("description"),
        "keywords": r.get::<String, _>("keywords"), "owner": r.get::<String, _>("login"), "license": r.get::<String, _>("license"),
        "uses": r.get::<i32, _>("uses"), "has_sch": sch.is_some(), "has_pcb": pcb.is_some(), "updated_at": updated.to_rfc3339(),
        "visibility": r.get::<String, _>("visibility"), "team_id": r.get::<Option<Uuid>, _>("team_id"), "parts": r.get::<i32, _>("parts"),
        "category": r.get::<String, _>("category"), "official": false,
    });
    if full {
        v["sch"] = json!(sch);
        v["pcb"] = json!(pcb);
        v["meta"] = json!(r.get::<Option<String>, _>("meta"));
    }
    v
}

pub const COLUMNS: &str = "b.id, b.owner_id, b.name, b.description, b.keywords, b.sch, b.pcb, b.meta, b.license, b.uses, b.updated_at, b.visibility, b.team_id, b.parts, b.category, u.login";

/// `GET /api/public/design-blocks`
pub async fn list(State(state): State<AppState>, Query(q): Query<ListQuery>) -> AppResult<Json<Value>> {
    let limit = q.limit.unwrap_or(60).clamp(1, 200) as usize;
    let rows = sqlx::query(&format!("SELECT {COLUMNS} FROM public_design_blocks b JOIN users u ON u.id = b.owner_id
                                     WHERE b.visibility = 'public' AND ($1::text IS NULL OR lower(u.login) = lower($1)) ORDER BY b.updated_at DESC LIMIT 2000"))
        .bind(q.owner.as_deref().filter(|s| !s.is_empty()))
        .fetch_all(&state.pool).await.map_err(|e| anyhow::anyhow!("public blocks: {e}"))?;
    let words = q.q.as_deref().map(str::trim).filter(|s| !s.is_empty());
    let mut found: Vec<(i32, Value)> = rows.iter().filter_map(|r| {
        let s = match words { Some(w) => score(w, &r.get::<String, _>("name"), &r.get::<String, _>("keywords"), &r.get::<String, _>("description")), None => 1 };
        (s > 0).then(|| (s, row_json(r, false)))
    }).collect();
    if q.owner.as_deref().is_none_or(|o| o.is_empty() || o.eq_ignore_ascii_case("junction")) {
        for b in starters() {
            let s = match words { Some(w) => score(w, &b.name, &b.keywords, &b.description), None => 1 };
            if s > 0 { found.push((s, starter_json(b, false))); }
        }
    }
    if words.is_some() { found.sort_by_key(|x| std::cmp::Reverse(x.0)); }
    Ok(Json(json!({ "blocks": found.into_iter().take(limit).map(|(_, v)| v).collect::<Vec<_>>() })))
}

/// `GET /api/public/design-blocks/{id}`
pub async fn get_one(State(state): State<AppState>, MaybeAuthUser(user): MaybeAuthUser, Path(id): Path<Uuid>) -> AppResult<Json<Value>> {
    if let Some(b) = starters().iter().find(|b| b.id == id) { return Ok(Json(starter_json(b, true))); }
    let r = sqlx::query(&format!("SELECT {COLUMNS} FROM public_design_blocks b JOIN users u ON u.id = b.owner_id WHERE b.id = $1"))
        .bind(id).fetch_optional(&state.pool).await.map_err(|e| anyhow::anyhow!("public block: {e}"))?
        .ok_or(AppError::NotFound)?;
    let owner: i64 = r.get("owner_id");
    if !can_read(&state, user.as_ref(), owner, &r.get::<String, _>("visibility"), r.get("team_id")).await? { return Err(AppError::NotFound); }
    let mut v = row_json(&r, true);
    v["mine"] = json!(user.as_ref().is_some_and(|u| u.id == owner));
    Ok(Json(v))
}

/// `POST /api/public/design-blocks`
pub async fn publish(State(state): State<AppState>, AuthUser(user): AuthUser, Json(p): Json<Publish>) -> AppResult<Json<Value>> {
    if !valid_name(&p.name) { return Err(AppError::BadRequest("give the block a name that could be a file name".into())); }
    if p.sch.is_none() && p.pcb.is_none() { return Err(AppError::BadRequest("a design block needs its schematic, its board or both".into())); }
    check_text(&p.sch, "(kicad_sch", "schematic").map_err(AppError::BadRequest)?;
    check_text(&p.pcb, "(kicad_pcb", "board").map_err(AppError::BadRequest)?;
    let license = p.license.as_deref().unwrap_or("CC-BY-4.0");
    if !LICENSES.contains(&license) { return Err(AppError::BadRequest(format!("the license is one of {}", LICENSES.join(", ")))); }
    let visibility = p.visibility.as_deref().unwrap_or("public").to_string();
    let team = check_visibility(&state, &user, &visibility, p.team_id).await?;
    let parts = p.parts.unwrap_or_else(|| count_parts(p.sch.as_deref())).max(0);
    let category: String = p.category.unwrap_or_default().chars().take(60).collect();
    let meta = p.meta.filter(|m| m.len() <= 256 * 1024);
    let description: String = p.description.chars().take(2000).collect();
    let keywords: String = p.keywords.chars().take(400).collect();
    let id: Uuid = sqlx::query_scalar(
        "INSERT INTO public_design_blocks (owner_id, name, description, keywords, sch, pcb, meta, license, visibility, team_id, parts, category)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
         ON CONFLICT (owner_id, name) DO UPDATE SET description = EXCLUDED.description, keywords = EXCLUDED.keywords,
             sch = EXCLUDED.sch, pcb = EXCLUDED.pcb, meta = EXCLUDED.meta, license = EXCLUDED.license, visibility = EXCLUDED.visibility,
             team_id = EXCLUDED.team_id, parts = EXCLUDED.parts, category = EXCLUDED.category, updated_at = now()
         RETURNING id")
        .bind(user.id).bind(p.name.trim()).bind(description).bind(keywords).bind(p.sch).bind(p.pcb).bind(meta).bind(license)
        .bind(&visibility).bind(team).bind(parts).bind(category)
        .fetch_one(&state.pool).await.map_err(|e| anyhow::anyhow!("publish block: {e}"))?;
    Ok(Json(json!({ "id": id, "name": p.name.trim(), "owner": user.login, "license": license, "visibility": visibility })))
}

/// `POST /api/public/design-blocks/{id}/use`
pub async fn used(State(state): State<AppState>, MaybeAuthUser(_user): MaybeAuthUser, Path(id): Path<Uuid>) -> AppResult<Json<Value>> {
    if starters().iter().any(|b| b.id == id) { return Ok(Json(json!({ "ok": true }))); }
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

/// `PATCH /api/public/design-blocks/{id}`
pub async fn patch(State(state): State<AppState>, AuthUser(user): AuthUser, Path(id): Path<Uuid>, Json(p): Json<Patch>) -> AppResult<Json<Value>> {
    let r = sqlx::query("SELECT owner_id, name, description, keywords, category, visibility, team_id FROM public_design_blocks WHERE id = $1")
        .bind(id).fetch_optional(&state.pool).await.map_err(|e| anyhow::anyhow!("block: {e}"))?.ok_or(AppError::NotFound)?;
    if r.get::<i64, _>("owner_id") != user.id { return Err(AppError::Forbidden); }
    let name = p.name.map(|n| n.trim().to_string()).unwrap_or_else(|| r.get("name"));
    if !valid_name(&name) { return Err(AppError::BadRequest("give the block a name that could be a file name".into())); }
    let visibility = p.visibility.unwrap_or_else(|| r.get("visibility"));
    let team = check_visibility(&state, &user, &visibility, p.team_id.or(r.get("team_id"))).await?;
    let description: String = p.description.unwrap_or_else(|| r.get("description")).chars().take(2000).collect();
    let keywords: String = p.keywords.unwrap_or_else(|| r.get("keywords")).chars().take(400).collect();
    let category: String = p.category.unwrap_or_else(|| r.get("category")).chars().take(60).collect();
    sqlx::query("UPDATE public_design_blocks SET name = $2, description = $3, keywords = $4, category = $5, visibility = $6, team_id = $7, updated_at = now() WHERE id = $1")
        .bind(id).bind(&name).bind(description).bind(keywords).bind(category).bind(&visibility).bind(team)
        .execute(&state.pool).await.map_err(|e| match e {
            sqlx::Error::Database(d) if d.is_unique_violation() => AppError::BadRequest(format!("you already have a block named {name}")),
            e => anyhow::anyhow!("update block: {e}").into(),
        })?;
    Ok(Json(json!({ "ok": true, "id": id, "name": name, "visibility": visibility })))
}

/// The first of "name", "name 2", "name 3"... this owner has no block called.
async fn free_name(state: &AppState, owner: i64, name: &str) -> AppResult<String> {
    let taken: Vec<String> = sqlx::query_scalar("SELECT name FROM public_design_blocks WHERE owner_id = $1").bind(owner)
        .fetch_all(&state.pool).await.map_err(|e| anyhow::anyhow!("block names: {e}"))?;
    Ok(free_name_among(&taken, name))
}
pub fn free_name_among(taken: &[String], name: &str) -> String {
    if !taken.iter().any(|t| t == name) { return name.to_string(); }
    (2..).map(|i| format!("{name} {i}")).find(|n| !taken.iter().any(|t| t == n)).unwrap()
}

/// `POST /api/public/design-blocks/{id}/copy` — a private copy in my library.
pub async fn copy(State(state): State<AppState>, AuthUser(user): AuthUser, Path(id): Path<Uuid>) -> AppResult<Json<Value>> {
    let (name, description, keywords, category, sch, pcb, meta, license, parts) = if let Some(b) = starters().iter().find(|b| b.id == id) {
        (b.name.clone(), b.description.clone(), b.keywords.clone(), b.category.clone(), b.sch.clone(), b.pcb.clone(), b.meta.clone(), "CC0-1.0".to_string(), b.parts)
    } else {
        let r = sqlx::query(&format!("SELECT {COLUMNS} FROM public_design_blocks b JOIN users u ON u.id = b.owner_id WHERE b.id = $1"))
            .bind(id).fetch_optional(&state.pool).await.map_err(|e| anyhow::anyhow!("block: {e}"))?.ok_or(AppError::NotFound)?;
        if !can_read(&state, Some(&user), r.get("owner_id"), &r.get::<String, _>("visibility"), r.get("team_id")).await? { return Err(AppError::NotFound); }
        sqlx::query("UPDATE public_design_blocks SET uses = uses + 1 WHERE id = $1 AND owner_id <> $2").bind(id).bind(user.id)
            .execute(&state.pool).await.map_err(|e| anyhow::anyhow!("block use: {e}"))?;
        (r.get("name"), r.get("description"), r.get("keywords"), r.get("category"), r.get("sch"), r.get("pcb"), r.get("meta"), r.get("license"), r.get("parts"))
    };
    let name = free_name(&state, user.id, &name).await?;
    let new_id: Uuid = sqlx::query_scalar(
        "INSERT INTO public_design_blocks (owner_id, name, description, keywords, sch, pcb, meta, license, visibility, parts, category, source_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'private', $9, $10, $11) RETURNING id")
        .bind(user.id).bind(&name).bind(description).bind(keywords).bind(sch).bind(pcb).bind(meta).bind(license).bind(parts).bind(category).bind(id)
        .fetch_one(&state.pool).await.map_err(|e| anyhow::anyhow!("copy block: {e}"))?;
    Ok(Json(json!({ "id": new_id, "name": name })))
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

    #[test]
    fn copies_parts_and_starters() {
        let taken = vec!["LDO".to_string(), "LDO 2".to_string()];
        assert_eq!(free_name_among(&taken, "LDO"), "LDO 3");
        assert_eq!(free_name_among(&taken, "Buck"), "Buck");
        let sch = r##"(symbol (property "Reference" "U1") ) (symbol (property "Reference" "#PWR01")) (symbol (property "Reference" "C1"))"##;
        assert_eq!(count_parts(Some(sch)), 2);
        let with_defs = r##"(kicad_sch (lib_symbols (symbol "Device:C" (property "Reference" "C") (property "Value" "C \"x\""))) (symbol (property "Reference" "C1")) (symbol (property "Reference" "C1")))"##;
        assert_eq!(count_parts(Some(with_defs)), 1);
        for b in starters() {
            assert!(valid_name(&b.name), "starter name {}", b.name);
            assert!(check_text(&b.sch, "(kicad_sch", "schematic").is_ok() && check_text(&b.pcb, "(kicad_pcb", "board").is_ok(), "starter {}", b.name);
        }
        let ids: std::collections::HashSet<_> = starters().iter().map(|b| b.id).collect();
        assert_eq!(ids.len(), starters().len());
    }
}
