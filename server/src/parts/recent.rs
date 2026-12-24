//! Recently used vendor parts: the parts a person placed lately, newest first.
//!
//! The web Vendor Parts dialog, the web and desktop symbol/footprint choosers and the MCP
//! `find_parts` tool all read the same list, so a part placed in one place is one click
//! away in every other.  A row is only a reference (vendor + vendor part number); the
//! listing comes from the `parts` cache, so nothing is fetched to show the list.

use axum::extract::{Query, State};
use axum::Json;
use serde::Deserialize;
use serde_json::{json, Value};

use super::{check_vendor, clean_id, info_of, vendors, PartRow, PART_COLS};
use crate::auth::AuthUser;
use crate::error::{AppError, AppResult};
use crate::lenient_json::LenientJson;
use crate::AppState;

/// How many parts a person's list keeps.
pub const KEEP: i64 = 50;

#[derive(Deserialize)]
pub struct RecentQuery {
    #[serde(default)]
    limit: Option<i64>,
}

/// The recent list as search-result rows (the shape of /api/parts/search), newest first.
pub async fn recent_rows(state: &AppState, user_id: i64, limit: i64) -> AppResult<Vec<Value>> {
    let cols = PART_COLS.split(", ").map(|c| format!("p.{c}")).collect::<Vec<_>>().join(", ");
    let rows: Vec<RecentRow> = sqlx::query_as::<_, RecentRow>(&format!(
        "SELECT {cols}, r.used_at FROM recent_parts r JOIN parts p ON p.vendor = r.vendor AND p.vendor_id = r.vendor_id \
         WHERE r.user_id = $1 ORDER BY r.used_at DESC LIMIT $2"
    ))
    .bind(user_id)
    .bind(limit.clamp(1, KEEP))
    .fetch_all(&state.pool)
    .await?;
    Ok(rows
        .iter()
        .map(|RecentRow { part: row, used_at }| {
            let info = info_of(row);
            let mut v = serde_json::to_value(&info).unwrap_or_else(|_| json!({}));
            v["vendor_name"] = json!(vendors::vendor_label(&row.vendor));
            v["cached"] = json!(row.cad_raw.is_some());
            v["used_at"] = json!(used_at.to_rfc3339());
            v
        })
        .collect())
}

#[derive(sqlx::FromRow)]
struct RecentRow {
    #[sqlx(flatten)]
    part: PartRow,
    used_at: chrono::DateTime<chrono::Utc>,
}

/// Put a part at the top of a person's list (and drop what falls off the end).
pub async fn remember(state: &AppState, user_id: i64, vendor: &str, id: &str) -> AppResult<()> {
    let vendor = check_vendor(vendor)?;
    let id = clean_id(vendor, id)?;
    // only a part the cache knows can be listed (its listing comes from there)
    let known: Option<i64> = sqlx::query_scalar("SELECT id FROM parts WHERE vendor = $1 AND vendor_id = $2").bind(vendor).bind(&id).fetch_optional(&state.pool).await?;
    if known.is_none() {
        return Err(AppError::NotFound);
    }
    sqlx::query(
        "INSERT INTO recent_parts (user_id, vendor, vendor_id) VALUES ($1, $2, $3) \
         ON CONFLICT (user_id, vendor, vendor_id) DO UPDATE SET used_at = now()",
    )
    .bind(user_id)
    .bind(vendor)
    .bind(&id)
    .execute(&state.pool)
    .await?;
    sqlx::query(
        "DELETE FROM recent_parts WHERE user_id = $1 AND (vendor, vendor_id) NOT IN \
         (SELECT vendor, vendor_id FROM recent_parts WHERE user_id = $1 ORDER BY used_at DESC LIMIT $2)",
    )
    .bind(user_id)
    .bind(KEEP)
    .execute(&state.pool)
    .await?;
    Ok(())
}

/// GET /api/parts/recent?limit= — the parts this person placed lately, newest first.
pub async fn list(State(state): State<AppState>, AuthUser(user): AuthUser, Query(q): Query<RecentQuery>) -> AppResult<Json<Value>> {
    let results = recent_rows(&state, user.id, q.limit.unwrap_or(20)).await?;
    Ok(Json(json!({ "results": results })))
}

#[derive(Deserialize)]
pub struct RecentBody {
    vendor: String,
    id: String,
}

/// POST /api/parts/recent {vendor, id} — a part was placed: it goes to the top of the list.
pub async fn add(State(state): State<AppState>, AuthUser(user): AuthUser, LenientJson(body): LenientJson<RecentBody>) -> AppResult<Json<Value>> {
    remember(&state, user.id, &body.vendor, &body.id).await?;
    Ok(Json(json!({ "ok": true })))
}

#[derive(Deserialize)]
pub struct ForgetQuery {
    #[serde(default)]
    vendor: Option<String>,
    #[serde(default)]
    id: Option<String>,
}

/// DELETE /api/parts/recent[?vendor=&id=] — forget one part, or clear the whole list.
pub async fn forget(State(state): State<AppState>, AuthUser(user): AuthUser, Query(q): Query<ForgetQuery>) -> AppResult<Json<Value>> {
    match (q.vendor.as_deref(), q.id.as_deref()) {
        (Some(v), Some(id)) => {
            let v = check_vendor(v)?;
            let id = clean_id(v, id)?;
            sqlx::query("DELETE FROM recent_parts WHERE user_id = $1 AND vendor = $2 AND vendor_id = $3").bind(user.id).bind(v).bind(&id).execute(&state.pool).await?;
        }
        (None, None) => {
            sqlx::query("DELETE FROM recent_parts WHERE user_id = $1").bind(user.id).execute(&state.pool).await?;
        }
        _ => return Err(AppError::BadRequest("give both vendor and id, or neither".into())),
    }
    Ok(Json(json!({ "ok": true })))
}
