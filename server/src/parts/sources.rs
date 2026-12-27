//! Which part sources a person sees in part search: KiCad's libraries (the global library
//! table's libraries in the symbol and footprint choosers) and each vendor.  Someone who
//! buys only from DigiKey turns the others off once, and every chooser (web and desktop),
//! the Vendor Parts dialog's "All vendors" search and the MCP `find_parts` tool follow it.
//! Turned-off vendors are not asked at all, so their search time goes too.

use std::collections::HashSet;

use axum::extract::State;
use axum::Json;
use serde::Deserialize;
use serde_json::{json, Value};

use super::VENDORS;
use crate::auth::AuthUser;
use crate::error::{AppError, AppResult};
use crate::lenient_json::LenientJson;
use crate::AppState;

/// The source id of KiCad's own (global table) libraries.
pub const KICAD: &str = "kicad";

/// Every source a person can turn off, in the order the menus list them.
pub fn all() -> Vec<&'static str> {
    std::iter::once(KICAD).chain(VENDORS.iter().copied()).collect()
}

/// The sources this person turned off.
pub async fn hidden(state: &AppState, user_id: i64) -> AppResult<HashSet<String>> {
    let rows: Vec<String> = sqlx::query_scalar("SELECT source FROM hidden_part_sources WHERE user_id = $1").bind(user_id).fetch_all(&state.pool).await?;
    Ok(rows.into_iter().collect())
}

fn reply(hidden: &HashSet<String>) -> Value {
    let list: Vec<&str> = all().into_iter().filter(|s| hidden.contains(*s)).collect();
    let shown: Vec<&str> = all().into_iter().filter(|s| !hidden.contains(*s)).collect();
    json!({ "hidden": list, "shown": shown })
}

/// GET /api/parts/sources — {hidden: [...], shown: [...]} ("kicad", "lcsc", "mouser", "digikey", "farnell").
pub async fn get(State(state): State<AppState>, AuthUser(user): AuthUser) -> AppResult<Json<Value>> {
    Ok(Json(reply(&hidden(&state, user.id).await?)))
}

#[derive(Deserialize)]
pub struct SourcesBody {
    /// The sources to leave out; or `shown`, the ones to keep (the rest are left out).
    #[serde(default)]
    hidden: Option<Vec<String>>,
    #[serde(default)]
    shown: Option<Vec<String>>,
}

/// PUT /api/parts/sources {hidden: [...]} or {shown: [...]} — what part search leaves out.  At least
/// one vendor stays on (with none, a vendor search would have nobody to ask).
pub async fn put(State(state): State<AppState>, AuthUser(user): AuthUser, LenientJson(body): LenientJson<SourcesBody>) -> AppResult<Json<Value>> {
    let known = all();
    let check = |list: &[String]| -> AppResult<HashSet<String>> {
        let mut out = HashSet::new();
        for s in list {
            let s = s.trim().to_ascii_lowercase();
            if !known.contains(&s.as_str()) {
                return Err(AppError::BadRequest(format!("unknown part source \"{s}\" (one of {})", known.join(", "))));
            }
            out.insert(s);
        }
        Ok(out)
    };
    let hide: HashSet<String> = match (&body.hidden, &body.shown) {
        (Some(h), None) => check(h)?,
        (None, Some(s)) => {
            let keep = check(s)?;
            known.iter().filter(|k| !keep.contains(**k)).map(|k| k.to_string()).collect()
        }
        _ => return Err(AppError::BadRequest("send either hidden or shown: a list of part sources".into())),
    };
    if VENDORS.iter().all(|v| hide.contains(*v)) {
        return Err(AppError::BadRequest("Keep at least one vendor in part search.".into()));
    }
    let mut tx = state.pool.begin().await?;
    sqlx::query("DELETE FROM hidden_part_sources WHERE user_id = $1").bind(user.id).execute(&mut *tx).await?;
    for s in &hide {
        sqlx::query("INSERT INTO hidden_part_sources (user_id, source) VALUES ($1, $2)").bind(user.id).bind(s).execute(&mut *tx).await?;
    }
    tx.commit().await?;
    Ok(Json(reply(&hide)))
}
