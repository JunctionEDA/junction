//! Vendor parts and saved part libraries.
//!
//! A part is a *reference*: a vendor (LCSC, Mouser, DigiKey), that vendor's part
//! number and the manufacturer's part number.  That is all a saved library
//! stores.  What the vendor says about the part — description, stock, prices,
//! and for LCSC the schematic symbol, footprint and 3D model — is fetched on
//! demand and kept in a server-wide cache (`parts`), so
//!
//!   * a library stays a short list that never goes stale by itself,
//!   * a part is fetched once however many people and libraries use it,
//!   * and a library still opens, places and exports when the vendor is down:
//!     the cached copy is served, marked stale, until a refetch succeeds.
//!
//! Placing a part embeds its symbol or footprint in the schematic or board, as
//! KiCad always does, so a design never depends on this cache either.
//!
//! Drawings come from EasyEDA, which shares LCSC's catalogue (easyeda.rs
//! converts them to KiCad's formats).  Mouser and DigiKey publish part data
//! only; a part from either borrows the drawings of the LCSC listing with the
//! same manufacturer part number when there is one.

pub mod easyeda;
pub mod standard;
pub mod step_fit;
pub mod model_fit;
pub mod tidy;
pub mod passive;
pub mod recent;
pub mod sources;
pub mod transistor;
pub mod value;
pub mod vendors;

use std::io::{Cursor, Write};

use aes_gcm::aead::{Aead, KeyInit};
use aes_gcm::{Aes256Gcm, Nonce};
use axum::extract::{Path, Query, State};
use axum::http::{header, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use chrono::{DateTime, Utc};
use serde::Deserialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use sqlx::Row;
use uuid::Uuid;

use crate::auth::AuthUser;
use crate::error::{AppError, AppResult};
use crate::lenient_json::LenientJson;
use crate::persist::{self, User};
use crate::AppState;

use vendors::{ErrKind, Keys, PartInfo, VendorErr, VENDORS};

/// Stock and prices older than this are refetched when the part is next asked for.
const INFO_TTL_HOURS: i64 = 24;
/// How long a "no LCSC listing has this manufacturer part number" answer stands.
const CAD_RECHECK_DAYS: i64 = 7;
/// The library nickname drawings carry when they are not placed from a saved library.
const DEFAULT_LIB: &str = "LCSC";
/// An LCSC part EasyEDA had no drawings for is asked about again after this long.
const UNDRAWN_RECHECK_HOURS: i64 = 24;

fn api_err(status: StatusCode, code: &'static str, msg: impl Into<String>) -> AppError {
    AppError::Api(status, code, msg.into())
}

impl From<VendorErr> for AppError {
    fn from(e: VendorErr) -> Self {
        match e.kind {
            ErrKind::Unreachable => api_err(StatusCode::BAD_GATEWAY, "vendor_unreachable", e.message),
            ErrKind::NotFound => api_err(StatusCode::NOT_FOUND, "part_not_found", e.message),
            ErrKind::NotConfigured => api_err(StatusCode::CONFLICT, "vendor_not_configured", e.message),
            ErrKind::Rejected => api_err(StatusCode::CONFLICT, "vendor_rejected_key", e.message),
            ErrKind::Other => api_err(StatusCode::BAD_GATEWAY, "vendor_error", e.message),
        }
    }
}

fn check_vendor(v: &str) -> AppResult<&'static str> {
    VENDORS.iter().copied().find(|k| *k == v).ok_or_else(|| AppError::BadRequest(format!("unknown vendor \"{v}\"")))
}

/// A vendor part number as stored: trimmed, LCSC numbers upper-cased.
fn clean_id(vendor: &str, id: &str) -> AppResult<String> {
    let id = id.trim();
    if id.is_empty() || id.len() > 120 || id.chars().any(|c| c.is_control()) {
        return Err(AppError::BadRequest("missing or malformed part number".into()));
    }
    if vendor == "lcsc" {
        let up = id.to_ascii_uppercase();
        if !vendors::is_lcsc_id(&up) {
            return Err(AppError::BadRequest("an LCSC part number looks like C8734".into()));
        }
        return Ok(up);
    }
    Ok(id.to_string())
}

// ------------------------------------------------------------------ vendor credentials

fn cipher(state: &AppState) -> Aes256Gcm {
    let key = Sha256::digest(format!("kc-vendor-key:{}", state.cfg.jwt_secret).as_bytes());
    Aes256Gcm::new_from_slice(&key).expect("32-byte key")
}

fn seal(state: &AppState, plain: &str) -> AppResult<Vec<u8>> {
    let nonce: [u8; 12] = rand::random();
    let mut blob = nonce.to_vec();
    blob.extend(
        cipher(state)
            .encrypt(Nonce::from_slice(&nonce), plain.as_bytes())
            .map_err(|_| anyhow::anyhow!("vendor key encryption failed"))?,
    );
    Ok(blob)
}

fn unseal(state: &AppState, blob: &[u8]) -> Option<String> {
    if blob.len() < 13 {
        return None;
    }
    let plain = cipher(state).decrypt(Nonce::from_slice(&blob[..12]), &blob[12..]).ok()?;
    String::from_utf8(plain).ok()
}

/// The user's own credentials, without the server-wide fallbacks.
async fn user_keys(state: &AppState, user_id: i64) -> AppResult<Keys> {
    let mut keys = Keys::default();
    let rows = sqlx::query("SELECT vendor, secret FROM vendor_keys WHERE user_id = $1").bind(user_id).fetch_all(&state.pool).await?;
    for r in rows {
        let vendor: String = r.get("vendor");
        let blob: Vec<u8> = r.get("secret");
        let Some(v) = unseal(state, &blob).and_then(|p| serde_json::from_str::<Value>(&p).ok()) else { continue };
        let g = |k: &str| v.get(k).and_then(Value::as_str).unwrap_or("").to_string();
        match vendor.as_str() {
            "mouser" if !g("api_key").is_empty() => keys.mouser = Some(g("api_key")),
            "digikey" if !g("client_id").is_empty() && !g("client_secret").is_empty() => keys.digikey = Some((g("client_id"), g("client_secret"))),
            "farnell" if !g("api_key").is_empty() => keys.farnell = Some((g("api_key"), vendors::farnell_store(&g("store")))),
            _ => {}
        }
    }
    Ok(keys)
}

async fn keys_for(state: &AppState, user_id: i64) -> AppResult<Keys> {
    Ok(user_keys(state, user_id).await?.with_server_defaults())
}

/// GET /api/parts/vendors — the vendors, and which of them this user can search.
pub async fn list_vendors(State(state): State<AppState>, AuthUser(user): AuthUser) -> AppResult<Json<Value>> {
    let own = user_keys(&state, user.id).await?;
    let all = own.clone().with_server_defaults();
    let hidden = sources::hidden(&state, user.id).await?;
    let entry = |id: &str, name: &str, note: &str, fields: Value, signup: &str| {
        json!({
            "id": id, "name": name, "note": note, "fields": fields, "signup": signup,
            "configured": all.has(id),
            "key_source": if id == "lcsc" { Value::Null } else if own.has(id) { json!("yours") } else if all.has(id) { json!("server") } else { Value::Null },
            "drawings": id == "lcsc",
            // part search leaves it out (GET/PUT /api/parts/sources)
            "shown": !hidden.contains(id),
        })
    };
    Ok(Json(json!({ "vendors": [
        entry("lcsc", "LCSC / JLCPCB", "Symbols, footprints and 3D models included. No key needed.", json!([]), ""),
        entry("mouser", "Mouser", "Part data, stock and prices. Drawings are matched from LCSC by manufacturer part number.",
              json!([{ "id": "api_key", "label": "Search API key" }]), "https://www.mouser.com/api-search/"),
        entry("digikey", "DigiKey", "Part data, stock and prices. Drawings are matched from LCSC by manufacturer part number.",
              json!([{ "id": "client_id", "label": "Client ID" }, { "id": "client_secret", "label": "Client secret" }]), "https://developer.digikey.com/"),
        entry("farnell", "Farnell / Newark / element14", "Part data, stock and prices from the store you name. Drawings are matched from LCSC by manufacturer part number.",
              json!([{ "id": "api_key", "label": "Product Search API key" }, { "id": "store", "label": "Store (uk.farnell.com, www.newark.com, au.element14.com, …)", "optional": true }]), "https://partner.element14.com/"),
    ], "kicad_shown": !hidden.contains(sources::KICAD) })))
}

/// PUT /api/parts/keys/{vendor} — store the user's own credentials for a vendor.
pub async fn put_key(State(state): State<AppState>, AuthUser(user): AuthUser, Path(vendor): Path<String>, LenientJson(body): LenientJson<Value>) -> AppResult<Json<Value>> {
    let vendor = check_vendor(&vendor)?;
    let g = |k: &str| body.get(k).and_then(Value::as_str).unwrap_or("").trim().to_string();
    let secret = match vendor {
        "mouser" => {
            if g("api_key").is_empty() {
                return Err(AppError::BadRequest("Enter the Mouser Search API key.".into()));
            }
            json!({ "api_key": g("api_key") })
        }
        "digikey" => {
            if g("client_id").is_empty() || g("client_secret").is_empty() {
                return Err(AppError::BadRequest("Enter both the DigiKey client ID and the client secret.".into()));
            }
            json!({ "client_id": g("client_id"), "client_secret": g("client_secret") })
        }
        "farnell" => {
            if g("api_key").is_empty() {
                return Err(AppError::BadRequest("Enter the Farnell Product Search API key.".into()));
            }
            let store = vendors::farnell_store(&g("store"));
            if store.is_empty() {
                return Err(AppError::BadRequest("The store must be a host name such as uk.farnell.com or www.newark.com.".into()));
            }
            json!({ "api_key": g("api_key"), "store": store })
        }
        _ => return Err(AppError::BadRequest("LCSC needs no key.".into())),
    };
    // Try the credentials before keeping them, so a typo is caught here and not at the next search.
    let mut probe = Keys::default();
    match vendor {
        "mouser" => probe.mouser = Some(g("api_key")),
        "farnell" => probe.farnell = Some((g("api_key"), vendors::farnell_store(&g("store")))),
        _ => probe.digikey = Some((g("client_id"), g("client_secret"))),
    }
    let verified = match vendors::search(vendor, &probe, "STM32F103C8T6", 1).await {
        Ok(_) => true,
        Err(e) if e.kind == ErrKind::Rejected => return Err(e.into()),
        // unreachable right now: keep the key, say it could not be checked
        Err(_) => false,
    };
    sqlx::query(
        "INSERT INTO vendor_keys (user_id, vendor, secret) VALUES ($1, $2, $3)
         ON CONFLICT (user_id, vendor) DO UPDATE SET secret = EXCLUDED.secret, updated_at = now()",
    )
    .bind(user.id)
    .bind(vendor)
    .bind(seal(&state, &secret.to_string())?)
    .execute(&state.pool)
    .await?;
    Ok(Json(json!({ "ok": true, "verified": verified })))
}

/// DELETE /api/parts/keys/{vendor}
pub async fn delete_key(State(state): State<AppState>, AuthUser(user): AuthUser, Path(vendor): Path<String>) -> AppResult<Json<Value>> {
    let vendor = check_vendor(&vendor)?;
    sqlx::query("DELETE FROM vendor_keys WHERE user_id = $1 AND vendor = $2").bind(user.id).bind(vendor).execute(&state.pool).await?;
    Ok(Json(json!({ "ok": true })))
}

// ------------------------------------------------------------------ the cache

#[derive(Debug, Clone, sqlx::FromRow)]
struct PartRow {
    vendor: String,
    vendor_id: String,
    info: Value,
    info_fetched_at: Option<DateTime<Utc>>,
    cad_raw: Option<Value>,
    cad_vendor: Option<String>,
    cad_vendor_id: Option<String>,
    cad_checked_at: Option<DateTime<Utc>>,
}

const PART_COLS: &str = "vendor, vendor_id, info, info_fetched_at, cad_raw, cad_vendor, cad_vendor_id, cad_checked_at";

async fn load_part(state: &AppState, vendor: &str, id: &str) -> AppResult<Option<PartRow>> {
    Ok(sqlx::query_as::<_, PartRow>(&format!("SELECT {PART_COLS} FROM parts WHERE vendor = $1 AND vendor_id = $2"))
        .bind(vendor)
        .bind(id)
        .fetch_optional(&state.pool)
        .await?)
}

async fn store_part(state: &AppState, info: &PartInfo, cad_raw: Option<&Value>) -> AppResult<()> {
    if !info.image.is_empty() {
        // the photo is fetched while its link is good; the part does not wait for it
        let (state, vendor, id, url) = (state.clone(), info.vendor.clone(), info.vendor_id.clone(), info.image.clone());
        tokio::spawn(async move {
            let _ = cache_image(&state, &vendor, &id, &url, false).await;
        });
    }
    let mut stored = info.clone();
    // JLCPCB's image links are signed for half an hour; a cached copy would only ever be a dead link.
    if stored.vendor == "lcsc" {
        stored.image.clear();
    }
    sqlx::query(
        "INSERT INTO parts (vendor, vendor_id, mpn, manufacturer, info, info_fetched_at, cad_raw, cad_fetched_at, fp_name)
         VALUES ($1, $2, $3, $4, $5, now(), $6, CASE WHEN $6::jsonb IS NULL THEN NULL ELSE now() END, $7)
         ON CONFLICT (vendor, vendor_id) DO UPDATE SET
           mpn = EXCLUDED.mpn, manufacturer = EXCLUDED.manufacturer, info = EXCLUDED.info, info_fetched_at = now(),
           cad_raw = COALESCE(EXCLUDED.cad_raw, parts.cad_raw),
           fp_name = CASE WHEN EXCLUDED.cad_raw IS NULL THEN parts.fp_name ELSE EXCLUDED.fp_name END,
           cad_fetched_at = CASE WHEN EXCLUDED.cad_raw IS NULL THEN parts.cad_fetched_at ELSE now() END",
    )
    .bind(&stored.vendor)
    .bind(&stored.vendor_id)
    .bind(&stored.mpn)
    .bind(&stored.manufacturer)
    .bind(serde_json::to_value(&stored).unwrap_or(Value::Null))
    .bind(cad_raw)
    .bind(cad_raw.and_then(fp_name_of))
    .execute(&state.pool)
    .await?;
    Ok(())
}

/// The footprint name a cached vendor drawing converts to.
fn fp_name_of(raw: &Value) -> Option<String> {
    easyeda::convert(raw).ok()?.footprint.map(|f| f.name)
}

/// A vendor footprint by the name a placed symbol's Footprint field gives it ("LCSC:<name>",
/// or "<saved library nickname>:<name>"), as .kicad_mod text, from the cached vendor drawings.
/// Rows cached before footprint names were recorded get theirs filled in on the way.
pub async fn footprint_by_name(state: &AppState, lib: &str, name: &str) -> Option<String> {
    async fn find(state: &AppState, name: &str) -> Option<PartRow> {
        sqlx::query_as::<_, PartRow>(&format!("SELECT {PART_COLS} FROM parts WHERE fp_name = $1 AND cad_raw IS NOT NULL ORDER BY cad_fetched_at DESC NULLS LAST LIMIT 1"))
            .bind(name)
            .fetch_optional(&state.pool)
            .await
            .ok()
            .flatten()
    }
    let mut row = find(state, name).await;
    if row.is_none() {
        let pending: Vec<(String, String, Value)> =
            sqlx::query_as("SELECT vendor, vendor_id, cad_raw FROM parts WHERE fp_name IS NULL AND cad_raw IS NOT NULL LIMIT 2000")
                .fetch_all(&state.pool)
                .await
                .ok()?;
        if !pending.is_empty() {
            for (vendor, id, raw) in pending {
                // "" marks a drawing without a footprint, so it is not converted again
                let n = fp_name_of(&raw).unwrap_or_default();
                let _ = sqlx::query("UPDATE parts SET fp_name = $3 WHERE vendor = $1 AND vendor_id = $2").bind(&vendor).bind(&id).bind(&n).execute(&state.pool).await;
            }
            row = find(state, name).await;
        }
    }
    let row = row?;
    let info = info_of(&row);
    let d = drawings(&info, &row, &lib_nick(Some(lib)))?;
    d.footprint
}

fn fresh(at: Option<DateTime<Utc>>, hours: i64) -> bool {
    at.is_some_and(|t| Utc::now() - t < chrono::Duration::hours(hours))
}

/// Ask the vendor about one part and cache the answer.
async fn fetch_part(state: &AppState, keys: &Keys, vendor: &str, id: &str) -> Result<(), VendorErr> {
    let stored = if vendor == "lcsc" {
        let raw = match vendors::easyeda_component(id).await {
            Ok(raw) => raw,
            // LCSC sells parts EasyEDA has no drawings for: keep what the search knows about it, and
            // that it has none, so neither the search nor the chooser asks EasyEDA again for a while
            Err(e) if e.kind == ErrKind::NotFound => {
                let hit = vendors::search("lcsc", keys, id, 5).await.ok().and_then(|h| h.into_iter().find(|h| h.vendor_id == id));
                let Some(info) = hit else { return Err(e) };
                store_part(state, &info, None).await.map_err(|_| VendorErr { kind: ErrKind::Other, message: "The part could not be saved.".into() })?;
                mark_undrawn(state, "lcsc", id).await;
                return Ok(());
            }
            Err(e) => return Err(e),
        };
        let conv = easyeda::convert(&raw).ok();
        let mut info = vendors::lcsc_info_from_easyeda(id, &raw, conv.as_ref());
        // EasyEDA knows the part and its drawings; JLCPCB's search knows the datasheet, the
        // attributes and the price breaks.  Best effort: the part stands without them.
        if let Ok(hits) = vendors::search("lcsc", keys, id, 5).await {
            if let Some(h) = hits.into_iter().find(|h| h.vendor_id == id) {
                if info.manufacturer.is_empty() {
                    info.manufacturer = h.manufacturer;
                }
                if info.description.is_empty() || h.description.len() > info.description.len() {
                    info.description = h.description;
                }
                if !h.datasheet.is_empty() {
                    info.datasheet = h.datasheet;
                }
                if !h.image.is_empty() {
                    info.image = h.image;
                }
                if h.prices.len() > info.prices.len() {
                    info.prices = h.prices;
                }
                if h.stock.is_some() {
                    info.stock = h.stock;
                }
                if !h.assembly.is_empty() {
                    info.assembly = h.assembly;
                }
                info.category = h.category;
                info.attributes = h.attributes;
                if !h.package.is_empty() && info.package.is_empty() {
                    info.package = h.package;
                }
            }
        }
        store_part(state, &info, Some(&raw)).await
    } else {
        let mut info = vendors::fetch_info(vendor, keys, id).await?;
        info.vendor_id = id.to_string();
        store_part(state, &info, None).await
    };
    stored.map_err(|_| VendorErr { kind: ErrKind::Other, message: "The part could not be saved.".into() })
}

/// Remember that EasyEDA has no drawings for an LCSC part (its `cad_checked_at`, unused otherwise for LCSC rows).
async fn mark_undrawn(state: &AppState, vendor: &str, id: &str) {
    let _ = sqlx::query("UPDATE parts SET cad_checked_at = now() WHERE vendor = $1 AND vendor_id = $2 AND cad_raw IS NULL")
        .bind(vendor)
        .bind(id)
        .execute(&state.pool)
        .await;
}

/// Whether a search hit comes with a symbol and a footprint, as the chooser would show them:
/// `Some(false)` only when that is known, `None` when it could not be found out just now.
/// `listed`: the LCSC parts EasyEDA's library search lists for the same text (None when it
/// could not be asked), which answers for most LCSC hits without a request of their own.
async fn has_drawings(state: &AppState, keys: &Keys, hit: &PartInfo, listed: Option<&std::collections::HashSet<String>>) -> Option<bool> {
    let mut have = load_part(state, &hit.vendor, &hit.vendor_id).await.ok()?;
    if hit.vendor == "lcsc" {
        if have.as_ref().is_some_and(|r| r.cad_raw.is_some()) || listed.is_some_and(|l| l.contains(&hit.vendor_id)) {
            return Some(true);
        }
        // EasyEDA's list stops after a few dozen parts: past that, ask about this one (within
        // the background budget; when EasyEDA cannot be asked now, nothing is known)
        if listed.is_some_and(|l| l.len() >= vendors::EASYEDA_LIST_CAP) && !have.as_ref().is_some_and(|r| fresh(r.cad_checked_at, UNDRAWN_RECHECK_HOURS)) {
            match vendors::BACKGROUND_CHECK.scope(true, vendors::easyeda_component(&hit.vendor_id)).await {
                Ok(raw) => {
                    store_part(state, hit, Some(&raw)).await.ok()?;
                    return Some(true);
                }
                Err(e) if e.kind == ErrKind::NotFound => {
                    store_part(state, hit, None).await.ok()?;
                    mark_undrawn(state, "lcsc", &hit.vendor_id).await;
                    have = load_part(state, &hit.vendor, &hit.vendor_id).await.ok()?;
                }
                Err(_) => return None,
            }
        }
        // Not in EasyEDA's library: KiCad's own footprint by package may still do (below).
        // Without EasyEDA's list nothing is known yet.
        if listed.is_none() && !have.as_ref().is_some_and(|r| fresh(r.cad_checked_at, UNDRAWN_RECHECK_HOURS)) {
            return None;
        }
    }
    // A hit not seen before is kept on what the search says about it, as never fetched (so
    // opening it asks the vendor), so an LCSC twin is looked up only once.
    if have.is_none() {
        sqlx::query("INSERT INTO parts (vendor, vendor_id, mpn, manufacturer, info, info_fetched_at) VALUES ($1, $2, $3, $4, $5, NULL) ON CONFLICT (vendor, vendor_id) DO NOTHING")
            .bind(&hit.vendor)
            .bind(&hit.vendor_id)
            .bind(&hit.mpn)
            .bind(&hit.manufacturer)
            .bind(serde_json::to_value(hit).unwrap_or(Value::Null))
            .execute(&state.pool)
            .await
            .ok()?;
        have = load_part(state, &hit.vendor, &hit.vendor_id).await.ok()?;
    }
    let row = have?;
    let info = info_of(&row);
    // An LCSC hit EasyEDA does not list has no drawings of its own: no request for them
    let src = if row.vendor == "lcsc" {
        None
    } else {
        // A Mouser/DigiKey/Farnell part's LCSC twin, asked of EasyEDA within the background budget
        vendors::BACKGROUND_CHECK.scope(true, cad_source(state, keys, &row, &info)).await.ok()?
    };
    let view = part_view(state, keys, &row, src.as_ref(), DEFAULT_LIB, None).await;
    let cad = &view["cad"];
    Some(!cad["symbol"].is_null() && !cad["footprint"].is_null())
}

async fn drawn_within(state: &AppState, keys: &Keys, hit: PartInfo, listed: Option<std::collections::HashSet<String>>) -> Option<bool> {
    tokio::time::timeout(std::time::Duration::from_secs(15), has_drawings(state, keys, &hit, listed.as_ref())).await.ok().flatten()
}

/// The cached part, fetched or refreshed as needed.  The bool says the copy is
/// stale: older than it should be because the vendor could not be asked.
async fn ensure_part(state: &AppState, keys: &Keys, vendor: &str, id: &str, refresh: bool) -> AppResult<(PartRow, Option<String>)> {
    let have = load_part(state, vendor, id).await?;
    let wants_fetch = match &have {
        None => true,
        Some(row) => refresh || !fresh(row.info_fetched_at, INFO_TTL_HOURS) || (vendor == "lcsc" && row.cad_raw.is_none() && !fresh(row.cad_checked_at, UNDRAWN_RECHECK_HOURS)),
    };
    if !wants_fetch {
        return Ok((have.unwrap(), None));
    }
    match fetch_part(state, keys, vendor, id).await {
        Ok(()) => Ok((load_part(state, vendor, id).await?.ok_or(AppError::NotFound)?, None)),
        Err(e) => match have {
            // the reference outlives the vendor's bad day
            Some(row) if e.kind != ErrKind::NotFound || row.cad_raw.is_some() => Ok((row, Some(e.message))),
            _ => Err(e.into()),
        },
    }
}

/// Where a part's drawings come from: itself for LCSC, else the LCSC listing with
/// the same manufacturer part number (looked up once, then remembered).
async fn cad_source(state: &AppState, keys: &Keys, row: &PartRow, info: &PartInfo) -> AppResult<Option<PartRow>> {
    if row.vendor == "lcsc" {
        return Ok(row.cad_raw.is_some().then(|| row.clone()));
    }
    let mut target = row.cad_vendor_id.clone().filter(|_| row.cad_vendor.as_deref() == Some("lcsc"));
    if target.is_none() && !fresh(row.cad_checked_at, CAD_RECHECK_DAYS * 24) && !info.mpn.is_empty() {
        match vendors::find_lcsc_by_mpn(&info.mpn).await {
            Ok(found) => {
                target = found.map(|f| f.vendor_id);
                sqlx::query("UPDATE parts SET cad_vendor = $3, cad_vendor_id = $4, cad_checked_at = now() WHERE vendor = $1 AND vendor_id = $2")
                    .bind(&row.vendor)
                    .bind(&row.vendor_id)
                    .bind(target.as_ref().map(|_| "lcsc"))
                    .bind(&target)
                    .execute(&state.pool)
                    .await?;
            }
            Err(_) => return Ok(None), // not recorded: asked again next time
        }
    }
    let Some(lcsc_id) = target else { return Ok(None) };
    match ensure_part(state, keys, "lcsc", &lcsc_id, false).await {
        Ok((src, _)) if src.cad_raw.is_some() => Ok(Some(src)),
        _ => Ok(None),
    }
}

fn info_of(row: &PartRow) -> PartInfo {
    let mut info: PartInfo = serde_json::from_value(row.info.clone()).unwrap_or_default();
    info.vendor = row.vendor.clone();
    info.vendor_id = row.vendor_id.clone();
    if standard::is_packaging(&info.package) {
        info.package.clear(); // rows cached when Mouser's "Packaging" was taken for the package
    }
    info
}

/// The Value a placed part carries: what a passive is ("220Ω", "100nF"), else its
/// manufacturer part number, else `fallback`.
pub fn display_value(info: &PartInfo, fallback: &str) -> String {
    value::component_value(info).unwrap_or_else(|| if info.mpn.is_empty() { fallback.to_string() } else { info.mpn.clone() })
}

/// Vendors that were asked for a part's package and had none, and when: not asked again for a day.
static NO_PACKAGE: std::sync::Mutex<Option<std::collections::HashMap<String, std::time::Instant>>> = std::sync::Mutex::new(None);

/// Mouser does not say what package a part comes in.  DigiKey does, for the same
/// manufacturer part number; the answer is kept on the part.
async fn package_from_digikey(state: &AppState, keys: &Keys, info: &mut PartInfo) {
    if info.vendor == "digikey" || info.mpn.is_empty() || !keys.has("digikey") {
        return;
    }
    let memo = format!("{}:{}", info.vendor, info.vendor_id);
    {
        let mut g = NO_PACKAGE.lock().unwrap_or_else(|e| e.into_inner());
        let m = g.get_or_insert_with(Default::default);
        if m.get(&memo).is_some_and(|t| t.elapsed() < std::time::Duration::from_secs(86_400)) {
            return;
        }
    }
    let found = match vendors::search("digikey", keys, &info.mpn, 5).await {
        Ok(hits) => hits.into_iter().find(|h| h.mpn.eq_ignore_ascii_case(&info.mpn) && !h.package.is_empty()),
        Err(_) => return, // DigiKey did not answer: ask again next time
    };
    let Some(dk) = found else {
        NO_PACKAGE.lock().unwrap_or_else(|e| e.into_inner()).get_or_insert_with(Default::default).insert(memo, std::time::Instant::now());
        return;
    };
    info.package = dk.package.clone();
    if let Some(sdp) = dk.attributes.get("Supplier Device Package") {
        info.attributes.entry("Supplier Device Package".into()).or_insert_with(|| sdp.clone());
    }
    if info.category.is_empty() {
        info.category = dk.category.clone();
    }
    let patch = json!({ "package": info.package, "attributes": info.attributes, "category": info.category });
    let _ = sqlx::query("UPDATE parts SET info = info || $3 WHERE vendor = $1 AND vendor_id = $2").bind(&info.vendor).bind(&info.vendor_id).bind(&patch).execute(&state.pool).await;
}

/// The fields a placed symbol carries so the part can be found, ordered and refetched.
fn part_fields(info: &PartInfo, cad_lcsc: Option<&str>) -> Vec<(String, String)> {
    let mut f = vec![("MPN".to_string(), info.mpn.clone()), ("Manufacturer".to_string(), info.manufacturer.clone())];
    f.push((vendors::vendor_label(&info.vendor).to_string(), info.vendor_id.clone()));
    if info.vendor != "lcsc" {
        if let Some(c) = cad_lcsc {
            f.push(("LCSC".to_string(), c.to_string()));
        }
    }
    f.retain(|(_, v)| !v.is_empty());
    f
}

struct Drawings {
    source_id: String,
    conv: easyeda::Converted,
    symbol: Option<String>,
    footprint: Option<String>,
}

/// Convert the cached vendor drawing data into KiCad library items for library `lib`.
fn drawings(info: &PartInfo, src: &PartRow, lib: &str) -> Option<Drawings> {
    let raw = src.cad_raw.as_ref()?;
    let hint = format!("{} {} {}", info.description, info.category, info.mpn);
    let conv = easyeda::convert_hinted(raw, easyeda::tidy_enabled(), &hint).ok()?;
    let fields = part_fields(info, Some(&src.vendor_id));
    let fp_ref = conv.footprint.as_ref().map(|f| format!("{lib}:{}", f.name)).unwrap_or_default();
    let datasheet = if info.datasheet.is_empty() { conv.datasheet.clone() } else { info.datasheet.clone() };
    let value = display_value(info, &conv.name);
    let symbol = conv.symbol.as_ref().map(|s| easyeda::symbol_sexpr(s, &conv.prefix, &value, &fp_ref, &datasheet, &info.description, &fields));
    let footprint = conv.footprint.as_ref().map(|f| {
        let model = f.model.as_ref().map(|m| format!("${{KICAD_COLLAB_3DMODELS}}/{lib}.3dshapes/{}.step", easyeda::lib_name(if m.title.is_empty() { &f.name } else { &m.title })));
        easyeda::footprint_sexpr(f, &value, &info.description, &format!("{} {}", info.vendor_id, info.mpn).trim().to_string(), model.as_deref())
    });
    Some(Drawings { source_id: src.vendor_id.clone(), conv, symbol, footprint })
}

fn lib_nick(raw: Option<&str>) -> String {
    let n = easyeda::lib_name(raw.unwrap_or(DEFAULT_LIB));
    if n.is_empty() || n == "PART" && raw.is_none_or(|r| r.trim().is_empty()) {
        DEFAULT_LIB.into()
    } else {
        n
    }
}

///
/// A part no vendor has drawings for takes them from KiCad's standard library, matched by
/// its package ([`standard`]).
async fn part_view(state: &AppState, keys: &Keys, row: &PartRow, src: Option<&PartRow>, lib: &str, stale: Option<String>) -> Value {
    let mut info = info_of(row);
    let d = src.and_then(|s| drawings(&info, s, lib));
    let field_list = part_fields(&info, d.as_ref().map(|d| d.source_id.as_str()));
    if info.package.is_empty() {
        match src.filter(|_| d.is_some()) {
            Some(s) => info.package = info_of(s).package, // the LCSC twin's
            None => package_from_digikey(state, keys, &mut info).await,
        }
    }
    let fallback = if d.is_none() { standard::cad(&info, lib, &field_list).await } else { None };
    let fields: serde_json::Map<String, Value> = field_list.into_iter().map(|(k, v)| (k, json!(v))).collect();
    let cad = d.map(|d| {
        let model_qs = format!("vendor={}&id={}", row.vendor, urlencode(&row.vendor_id));
        json!({
            "source": { "vendor": "lcsc", "vendor_id": d.source_id },
            "lib": lib,
            "reference": d.conv.prefix,
            "symbol": d.conv.symbol.as_ref().zip(d.symbol.as_ref()).map(|(s, sexpr)| json!({
                "name": s.name, "lib_id": format!("{lib}:{}", s.name), "sexpr": sexpr, "units": s.units, "pins": s.pins,
            })),
            "footprint": d.conv.footprint.as_ref().zip(d.footprint.as_ref()).map(|(f, sexpr)| json!({
                "name": f.name, "fpid": format!("{lib}:{}", f.name), "sexpr": sexpr, "pads": f.pads, "through_hole": f.through_hole,
            })),
            "model": d.conv.footprint.as_ref().and_then(|f| f.model.as_ref()).map(|m| json!({
                "title": m.title, "url": format!("/api/parts/model.step?{model_qs}"),
            })),
        })
    });
    let mut v = serde_json::to_value(&info).unwrap_or_else(|_| json!({}));
    let o = v.as_object_mut().expect("part info is an object");
    o.insert("vendor_name".into(), json!(vendors::vendor_label(&info.vendor)));
    o.insert("cad".into(), cad.or(fallback).unwrap_or(Value::Null));
    o.insert("fields".into(), Value::Object(fields));
    // LCSC's cached parts keep no link (it expires), but LCSC has a photo of nearly every part
    let photo = (row.vendor == "lcsc" || !info.image.is_empty()).then(|| format!("/api/parts/image?vendor={}&id={}", row.vendor, urlencode(&row.vendor_id)));
    o.insert("photo".into(), json!(photo));
    o.insert("value".into(), json!(value::component_value(&info).unwrap_or_else(|| info.mpn.clone())));
    o.insert("fetched_at".into(), json!(row.info_fetched_at));
    o.insert("stale".into(), json!(stale.is_some()));
    o.insert("stale_reason".into(), json!(stale));
    v
}

fn urlencode(s: &str) -> String {
    let mut o = String::new();
    for b in s.bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~') {
            o.push(b as char);
        } else {
            o.push_str(&format!("%{b:02X}"));
        }
    }
    o
}

// ------------------------------------------------------------------ search and fetch

#[derive(Deserialize)]
pub struct SearchQuery {
    #[serde(default)]
    q: String,
    #[serde(default)]
    vendor: Option<String>,
    #[serde(default)]
    limit: Option<usize>,
    /// 1: only parts that come with a symbol and a footprint (what the part choosers show)
    #[serde(default)]
    drawn: Option<String>,
    /// 1: asked by a part chooser, which lists only the vendors this person keeps in part search
    /// (sources.rs) even when it names one.  The desktop app's choosers are the only places it
    /// names a vendor, so a request from it counts as one too.
    #[serde(default)]
    chooser: Option<String>,
    /// Comma-separated JLCPCB classes. Omitting this includes parts without a known class.
    #[serde(default)]
    assembly: Option<String>,
}

fn assembly_classes(value: Option<&str>) -> AppResult<Vec<&str>> {
    let Some(value) = value else { return Ok(Vec::new()) };
    let classes: Vec<_> = value.split(',').collect();
    if classes.iter().any(|c| !matches!(*c, "basic" | "preferred" | "extended")) {
        return Err(AppError::BadRequest("Choose basic, preferred or extended for LCSC assembly.".into()));
    }
    Ok(classes)
}

// Filter the larger LCSC page before limiting results or asking EasyEDA for drawings.
// A different distributor's listing may have LCSC drawings but has no JLCPCB class.
fn filter_assembly(results: &mut Vec<PartInfo>, classes: &[&str], limit: usize) {
    if classes.is_empty() {
        return;
    }
    let mut kept = 0;
    results.retain(|part| {
        if part.vendor != "lcsc" {
            return true;
        }
        if kept >= limit || !classes.contains(&part.assembly.as_str()) {
            return false;
        }
        kept += 1;
        true
    });
}

/// GET /api/parts/search?q=&vendor=lcsc|mouser|digikey|all
pub async fn search(State(state): State<AppState>, AuthUser(user): AuthUser, headers: axum::http::HeaderMap, Query(q): Query<SearchQuery>) -> AppResult<Json<Value>> {
    let text = q.q.trim().to_string();
    if text.len() < 2 {
        return Err(AppError::BadRequest("Type at least two characters to search.".into()));
    }
    if text.len() > 200 {
        return Err(AppError::BadRequest("That search is too long.".into()));
    }
    let limit = q.limit.unwrap_or(25).clamp(1, 50);
    let assembly = assembly_classes(q.assembly.as_deref())?;
    let keys = keys_for(&state, user.id).await?;
    let which = q.vendor.as_deref().unwrap_or("all");
    let from_desktop = headers.get(axum::http::header::USER_AGENT).and_then(|v| v.to_str().ok()).is_some_and(|ua| ua.starts_with("KiCad/"));
    // The vendors this person turned off are not asked by "all" or by a chooser (sources.rs)
    let hidden = sources::hidden(&state, user.id).await?;
    let skip_hidden = which == "all" || truthy(&q.chooser) || from_desktop;
    let mut wanted: Vec<&str> = if which == "all" { VENDORS.iter().copied().filter(|v| keys.has(v)).collect() } else { vec![check_vendor(which)?] };
    let skipped: Vec<&str> = if skip_hidden { wanted.iter().copied().filter(|v| hidden.contains(*v)).collect() } else { Vec::new() };
    wanted.retain(|v| !skipped.contains(v));
    if wanted.is_empty() {
        return Ok(Json(json!({ "query": text, "results": [], "errors": [], "hidden": 0, "skipped": skipped })));
    }

    let mut results: Vec<PartInfo> = Vec::new();
    let mut errors: Vec<Value> = Vec::new();

    // A bare LCSC number names one part: answer with exactly that part, and nothing else, whether
    // or not it is found (other vendors' keyword search on "C1551932" finds only noise).
    let mut one_part = false;
    if vendors::is_lcsc_id(&text) && wanted.contains(&"lcsc") {
        let id = text.to_ascii_uppercase();
        match ensure_part(&state, &keys, "lcsc", &id, false).await {
            Ok((row, _)) => results.push(info_of(&row)),
            Err(AppError::Api(_, code, msg)) if code != "part_not_found" => errors.push(json!({ "vendor": "lcsc", "code": code, "message": msg })),
            Err(AppError::Api(..)) => {}
            Err(e) => return Err(e),
        }
        one_part = true;
    }

    if !one_part {
        let calls = wanted.iter().map(|v| {
            let keys = &keys;
            let text = &text;
            let page = if *v == "lcsc" && !assembly.is_empty() { 100 } else { limit };
            async move { (*v, vendors::search(v, keys, text, page).await) }
        });
        for (vendor, res) in futures_util::future::join_all(calls).await {
            match res {
                Ok(hits) => results.extend(hits),
                Err(e) => {
                    let app: AppError = e.into();
                    if let AppError::Api(_, code, msg) = app {
                        errors.push(json!({ "vendor": vendor, "code": code, "message": msg }));
                    }
                }
            }
        }
    }

    filter_assembly(&mut results, &assembly, limit);
    // The choosers list only parts that can be placed with a symbol and a footprint.  A part that
    // could not be checked just now (a vendor's bad moment) stays: opening it says why.
    let mut hidden_count = 0usize;
    // Desktop apps from before `drawn` (2.4.1) search only from their choosers: they get the same list.
    let drawn = truthy(&q.drawn) || (q.drawn.is_none() && from_desktop);
    if drawn && !results.is_empty() {
        use futures_util::StreamExt;
        let (state_ref, keys_ref) = (&state, &keys);
        // One request to EasyEDA's library search answers for the LCSC hits
        let listed = if results.iter().any(|r| r.vendor == "lcsc") { vendors::easyeda_drawn(&text).await.ok() } else { None };
        // A distributor lists one part several times (cut tape, reel, Digi-Reel): they share their
        // drawings (the LCSC listing of the same MPN), so only the first of them is looked up
        let twin_key = |r: &PartInfo| (r.vendor != "lcsc" && !r.mpn.trim().is_empty()).then(|| (r.vendor.clone(), vendors::norm_mpn(&r.mpn)));
        let mut first_of: std::collections::HashMap<(String, String), usize> = std::collections::HashMap::new();
        let mut asked: Vec<usize> = Vec::new();
        let leader: Vec<usize> = results
            .iter()
            .enumerate()
            .map(|(i, r)| match twin_key(r) {
                Some(k) => *first_of.entry(k).or_insert_with(|| {
                    asked.push(i);
                    i
                }),
                None => {
                    asked.push(i);
                    i
                }
            })
            .collect();
        let answers: Vec<Option<bool>> = futures_util::stream::iter(asked.iter().copied().map(|i| drawn_within(state_ref, keys_ref, results[i].clone(), listed.clone())))
            .buffered(6)
            .collect()
            .await;
        let by_index: std::collections::HashMap<usize, Option<bool>> = asked.iter().copied().zip(answers).collect();
        let verdicts: Vec<Option<bool>> = leader.iter().map(|l| by_index.get(l).copied().flatten()).collect();
        let before = results.len();
        let mut keep = verdicts.into_iter();
        results.retain(|_| keep.next().flatten() != Some(false));
        hidden_count = before - results.len();
    }
    // Which hits are already cached with drawings (so the list can say so without a fetch).
    let ids: Vec<String> = results.iter().filter(|r| r.vendor == "lcsc").map(|r| r.vendor_id.clone()).collect();
    let cached: Vec<String> = if ids.is_empty() {
        Vec::new()
    } else {
        sqlx::query_scalar("SELECT vendor_id FROM parts WHERE vendor = 'lcsc' AND cad_raw IS NOT NULL AND vendor_id = ANY($1)")
            .bind(&ids)
            .fetch_all(&state.pool)
            .await?
    };
    let out: Vec<Value> = results
        .iter()
        .map(|r| {
            let mut v = serde_json::to_value(r).unwrap_or_else(|_| json!({}));
            v["vendor_name"] = json!(vendors::vendor_label(&r.vendor));
            v["cached"] = json!(r.vendor == "lcsc" && cached.contains(&r.vendor_id));
            v
        })
        .collect();
    Ok(Json(json!({ "query": text, "results": out, "errors": errors, "hidden": hidden_count, "skipped": skipped })))
}

#[derive(Deserialize)]
pub struct PartQuery {
    vendor: String,
    id: String,
    #[serde(default)]
    refresh: Option<String>,
    #[serde(default)]
    lib: Option<String>,
    /// model.step: the file lined up for the footprint's (model …) entry (step_fit)
    #[serde(default)]
    fit: Option<String>,
}

fn truthy(v: &Option<String>) -> bool {
    matches!(v.as_deref(), Some("1") | Some("true") | Some("yes"))
}

/// GET /api/parts/part?vendor=&id=[&refresh=1][&lib=Nickname] — one part, with its
/// KiCad symbol and footprint when the vendor (or its LCSC twin) has drawings.
pub async fn get_part(State(state): State<AppState>, AuthUser(user): AuthUser, Query(q): Query<PartQuery>) -> AppResult<Json<Value>> {
    let vendor = check_vendor(&q.vendor)?;
    let id = clean_id(vendor, &q.id)?;
    let keys = keys_for(&state, user.id).await?;
    let (row, stale) = ensure_part(&state, &keys, vendor, &id, truthy(&q.refresh)).await?;
    let info = info_of(&row);
    let src = cad_source(&state, &keys, &row, &info).await?;
    if let Some(d) = src.as_ref().and_then(|s| drawings(&info, s, DEFAULT_LIB)) {
        remember_model(&state, &d).await;
    }
    Ok(Json(part_view(&state, &keys, &row, src.as_ref(), &lib_nick(q.lib.as_deref()), stale).await))
}

#[derive(Deserialize)]
pub struct StatusBody {
    #[serde(default)]
    items: Vec<StatusItem>,
}
#[derive(Deserialize)]
pub struct StatusItem {
    vendor: String,
    id: String,
}

/// Lifecycle memo for parts whose vendor gives none (LCSC): DigiKey's status for the same
/// manufacturer part number, by "vendor:id", kept a day.
static LIFECYCLE_MEMO: std::sync::Mutex<Option<std::collections::HashMap<String, (String, std::time::Instant)>>> = std::sync::Mutex::new(None);

/// The lifecycle of a part whose own vendor says nothing about it, from DigiKey (by MPN) when this user can ask it.
async fn lifecycle_elsewhere(keys: &Keys, info: &PartInfo) -> Option<String> {
    if !info.lifecycle.is_empty() || info.mpn.is_empty() || info.vendor == "digikey" || !keys.has("digikey") {
        return None;
    }
    let memo = format!("{}:{}", info.vendor, info.vendor_id);
    {
        let g = LIFECYCLE_MEMO.lock().unwrap_or_else(|e| e.into_inner());
        if let Some((v, t)) = g.as_ref().and_then(|m| m.get(&memo)) {
            if t.elapsed() < std::time::Duration::from_secs(86_400) {
                return if v.is_empty() { None } else { Some(v.clone()) };
            }
        }
    }
    let found = match vendors::search("digikey", keys, &info.mpn, 5).await {
        Ok(hits) => hits.into_iter().find(|h| h.mpn.eq_ignore_ascii_case(&info.mpn)).map(|h| h.lifecycle).unwrap_or_default(),
        Err(_) => return None,
    };
    LIFECYCLE_MEMO.lock().unwrap_or_else(|e| e.into_inner()).get_or_insert_with(Default::default).insert(memo, (found.clone(), std::time::Instant::now()));
    if found.is_empty() { None } else { Some(found) }
}

async fn status_of(state: &AppState, keys: &Keys, vendor: &'static str, id: String) -> Value {
    match ensure_part(state, keys, vendor, &id, false).await {
        Ok((row, stale)) => {
            let info = info_of(&row);
            let other = lifecycle_elsewhere(keys, &info).await;
            json!({ "vendor": vendor, "id": id, "vendor_name": vendors::vendor_label(vendor), "mpn": info.mpn, "manufacturer": info.manufacturer,
                "lifecycle": other.clone().unwrap_or_else(|| info.lifecycle.clone()), "lifecycle_from": if other.is_some() { "DigiKey" } else { "" },
                "stock": info.stock, "stale": stale.is_some() })
        }
        Err(e) => json!({ "vendor": vendor, "id": id, "error": e.to_string() }),
    }
}

/// POST /api/parts/status {items: [{vendor, id}]} — what the schematic's part marks and the BOM need to know
/// about each part, without its drawings: lifecycle (the vendor's wording; for an LCSC part, DigiKey's for the same
/// MPN when it can be asked), stock and MPN.  At most 300 parts; a part that cannot be fetched comes back with
/// `error` set.
pub async fn part_status(State(state): State<AppState>, AuthUser(user): AuthUser, LenientJson(body): LenientJson<StatusBody>) -> AppResult<Json<Value>> {
    if body.items.len() > 300 {
        return Err(AppError::BadRequest("at most 300 parts at a time".into()));
    }
    let keys = keys_for(&state, user.id).await?;
    let mut seen = std::collections::HashSet::new();
    let items: Vec<(&'static str, String)> = body
        .items
        .iter()
        .filter_map(|it| {
            let v = check_vendor(&it.vendor).ok()?;
            let id = clean_id(v, &it.id).ok()?;
            seen.insert(format!("{v}:{id}")).then_some((v, id))
        })
        .collect();
    let keys = std::sync::Arc::new(keys);
    let mut out: Vec<Value> = Vec::with_capacity(items.len());
    for chunk in items.chunks(6) {
        let jobs = chunk.iter().cloned().map(|(vendor, id)| {
            let (state, keys) = (state.clone(), keys.clone());
            async move { status_of(&state, &keys, vendor, id).await }
        });
        out.extend(futures_util::future::join_all(jobs).await);
    }
    Ok(Json(json!({ "parts": out })))
}

#[derive(Deserialize)]
pub struct QuoteBody {
    #[serde(default)]
    items: Vec<QuoteItem>,
    /// only these vendors (default: every vendor this person can ask)
    #[serde(default)]
    vendors: Option<Vec<String>>,
    /// ask the vendors again instead of answering from the last half hour's answers
    #[serde(default)]
    refresh: bool,
}
#[derive(Deserialize, Clone)]
pub struct QuoteItem {
    #[serde(default)]
    key: String,
    #[serde(default)]
    mpn: String,
    #[serde(default)]
    manufacturer: String,
    #[serde(default)]
    vendor: Option<String>,
    #[serde(default)]
    id: Option<String>,
}

/// What each vendor said about a manufacturer part number, by "vendor\nMPN", kept half an hour: a BOM is quoted
/// again and again while people pick parts, and the vendors' request limits are small.
type QuoteMemo = std::collections::HashMap<String, (Vec<PartInfo>, std::time::Instant)>;
static QUOTE_MEMO: std::sync::Mutex<Option<QuoteMemo>> = std::sync::Mutex::new(None);
const QUOTE_TTL: std::time::Duration = std::time::Duration::from_secs(1800);

async fn offers_by_mpn(keys: &Keys, vendor: &'static str, mpn: &str, refresh: bool) -> Result<Vec<PartInfo>, AppError> {
    let memo = format!("{vendor}\n{}", vendors::norm_mpn(mpn));
    if !refresh {
        let g = QUOTE_MEMO.lock().unwrap_or_else(|e| e.into_inner());
        if let Some((v, t)) = g.as_ref().and_then(|m| m.get(&memo)) {
            if t.elapsed() < QUOTE_TTL {
                return Ok(v.clone());
            }
        }
    }
    let want = vendors::norm_mpn(mpn);
    let hits: Vec<PartInfo> = vendors::search(vendor, keys, mpn, 10).await.map_err(AppError::from)?.into_iter().filter(|h| vendors::norm_mpn(&h.mpn) == want).collect();
    let mut g = QUOTE_MEMO.lock().unwrap_or_else(|e| e.into_inner());
    let m = g.get_or_insert_with(Default::default);
    if m.len() > 20_000 {
        m.retain(|_, (_, t)| t.elapsed() < QUOTE_TTL);
    }
    m.insert(memo, (hits.clone(), std::time::Instant::now()));
    Ok(hits)
}

/// Two makers' names name the same company when one's first word starts the other ("Texas Instruments" / "TI" do
/// not; "Murata" / "Murata Electronics" do).  An empty name agrees with anything.
fn same_maker(a: &str, b: &str) -> bool {
    let w = |s: &str| s.split(|c: char| !c.is_ascii_alphanumeric()).find(|t| !t.is_empty()).unwrap_or("").to_ascii_lowercase();
    let (x, y) = (w(a), w(b));
    x.is_empty() || y.is_empty() || x.starts_with(&y) || y.starts_with(&x)
}

async fn quote_item(state: &AppState, keys: &Keys, it: QuoteItem, wanted: &[&'static str], refresh: bool) -> Value {
    let mut offers: Vec<PartInfo> = Vec::new();
    let mut errors: Vec<Value> = Vec::new();
    let mut mpn = it.mpn.trim().to_string();
    let mut maker = it.manufacturer.trim().to_string();
    // the part the line names: always an offer, and the MPN to look for elsewhere when the line has none
    if let (Some(v), Some(id)) = (it.vendor.as_deref(), it.id.as_deref()) {
        if let (Ok(v), Ok(id)) = (check_vendor(v), clean_id(v, id).or_else(|_| Err(()))) {
            match ensure_part(state, keys, v, &id, refresh).await {
                Ok((row, _)) => {
                    let info = info_of(&row);
                    if mpn.is_empty() {
                        mpn = info.mpn.clone();
                    }
                    if maker.is_empty() {
                        maker = info.manufacturer.clone();
                    }
                    offers.push(info);
                }
                Err(AppError::Api(_, code, msg)) => errors.push(json!({ "vendor": v, "code": code, "message": msg })),
                Err(e) => errors.push(json!({ "vendor": v, "code": "error", "message": e.to_string() })),
            }
        }
    }
    if mpn.len() >= 2 && mpn.len() <= 120 {
        let calls = wanted.iter().map(|v| {
            let mpn = mpn.clone();
            async move { (*v, offers_by_mpn(keys, v, &mpn, refresh).await) }
        });
        for (vendor, res) in futures_util::future::join_all(calls).await {
            match res {
                Ok(hits) => {
                    for h in hits.into_iter().filter(|h| same_maker(&h.manufacturer, &maker)).take(3) {
                        if !offers.iter().any(|o| o.vendor == h.vendor && o.vendor_id.eq_ignore_ascii_case(&h.vendor_id)) {
                            offers.push(h);
                        }
                    }
                }
                Err(AppError::Api(_, code, msg)) => errors.push(json!({ "vendor": vendor, "code": code, "message": msg })),
                Err(e) => errors.push(json!({ "vendor": vendor, "code": "error", "message": e.to_string() })),
            }
        }
    }
    let offers: Vec<Value> = offers
        .iter()
        .map(|o| {
            let mut v = serde_json::to_value(o).unwrap_or_else(|_| json!({}));
            v["vendor_name"] = json!(vendors::vendor_label(&o.vendor));
            for k in ["attributes", "image", "category"] {
                if let Some(m) = v.as_object_mut() {
                    m.remove(k);
                }
            }
            v
        })
        .collect();
    json!({ "key": it.key, "mpn": mpn, "manufacturer": maker, "offers": offers, "errors": errors })
}

/// POST /api/parts/quote {items: [{key, mpn, manufacturer, vendor, id}], vendors?, refresh?} — live pricing and
/// availability of a BOM across distributors: for each line, the part it names and every listing of its
/// manufacturer part number at each vendor this person can ask (LCSC always; Mouser, DigiKey and Farnell with an
/// API key), with stock, price breaks, lifecycle and lead time.  The browser and the MCP score the supply risk
/// from these (web/domains/pcb/parts/supply.ts).  At most 300 lines.
pub async fn quote(State(state): State<AppState>, AuthUser(user): AuthUser, LenientJson(body): LenientJson<QuoteBody>) -> AppResult<Json<Value>> {
    if body.items.len() > 300 {
        return Err(AppError::BadRequest("at most 300 BOM lines at a time".into()));
    }
    let keys = keys_for(&state, user.id).await?;
    let wanted: Vec<&'static str> = VENDORS
        .iter()
        .copied()
        .filter(|v| keys.has(v))
        .filter(|v| body.vendors.as_ref().is_none_or(|l| l.iter().any(|x| x.eq_ignore_ascii_case(v))))
        .collect();
    let skipped: Vec<&'static str> = VENDORS.iter().copied().filter(|v| !keys.has(v)).collect();
    let keys = std::sync::Arc::new(keys);
    let mut out: Vec<Value> = Vec::with_capacity(body.items.len());
    for chunk in body.items.chunks(4) {
        let jobs = chunk.iter().cloned().map(|it| {
            let (state, keys, wanted) = (state.clone(), keys.clone(), wanted.clone());
            async move { quote_item(&state, &keys, it, &wanted, body.refresh).await }
        });
        out.extend(futures_util::future::join_all(jobs).await);
    }
    Ok(Json(json!({
        "lines": out,
        "vendors": wanted,
        "not_configured": skipped,
        "quoted_at": chrono::Utc::now().to_rfc3339(),
    })))
}

/// The footprints Junction writes name their model ${KICAD_COLLAB_3DMODELS}/<lib>.3dshapes/<name>.step: kept here by
/// that name, so a desktop app that meets the path can ask for the file (GET /api/parts/model-file).
async fn remember_model(state: &AppState, d: &Drawings) {
    let Some(f) = d.conv.footprint.as_ref() else { return };
    let Some(m) = f.model.as_ref() else { return };
    let name = easyeda::lib_name(if m.title.is_empty() { &f.name } else { &m.title });
    let xyz = |v: [f64; 3]| v.iter().map(|n| format!("{n}")).collect::<Vec<_>>().join(",");
    // the footprint as model_fit reads it: pads and holes, and the entry the model is placed by
    let check = easyeda::footprint_sexpr(f, "", "", "", Some("model.step"));
    let _ = sqlx::query(
        "INSERT INTO part_model_names (name, uuid, model_offset, model_rotate, outline_center, fit_footprint) VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (name) DO UPDATE SET uuid = EXCLUDED.uuid, model_offset = EXCLUDED.model_offset, model_rotate = EXCLUDED.model_rotate, outline_center = EXCLUDED.outline_center,
           fit_footprint = EXCLUDED.fit_footprint",
    )
    .bind(&name)
    .bind(&m.uuid)
    .bind(xyz(m.offset))
    .bind(xyz(m.rotate))
    .bind(m.outline_center.map(|c| c.to_vec()))
    .bind(check)
    .execute(&state.pool)
    .await;
}

/// A model's row of part_model_names: what the footprint that names it carries, and model_fit's check of it.
#[derive(sqlx::FromRow)]
struct ModelRow {
    uuid: String,
    model_offset: String,
    model_rotate: String,
    outline_center: Option<Vec<f64>>,
    fit_footprint: Option<String>,
    fit_key: Option<String>,
    fit_rotate: Option<String>,
    fit_move: Option<String>,
}

fn xyz_of(s: &str) -> [f64; 3] {
    let n: Vec<f64> = s.split(',').filter_map(|v| v.trim().parse().ok()).collect();
    if n.len() == 3 { [n[0], n[1], n[2]] } else { [0.0; 3] }
}

/// The model a Junction footprint names as `name`, by its row: the vendor's file, the file lined up for the
/// footprint's (model …) entry, and that entry's offset and turn.
struct NamedModel {
    raw: Vec<u8>,
    fitted: Vec<u8>,
    offset: [f64; 3],
    rotate: [f64; 3],
}

/// The file a Junction footprint's model path names (`<name>.step`), as GET /api/parts/model-file serves it; None
/// when no part with that model was ever opened here, or the vendor no longer has the file.
pub(crate) async fn model_file_named(state: &AppState, name: &str) -> Option<Vec<u8>> {
    named_model(state, name).await.ok().map(|m| m.fitted)
}

/// The model named `name` lined up for its footprint (step_fit), and, when the vendor's numbers put it beside the
/// footprint's pads, turned and moved onto them (model_fit).  The check runs once per model and footprint, the
/// first time the file is asked for, and is kept in the row.
async fn named_model(state: &AppState, name: &str) -> AppResult<NamedModel> {
    let row = sqlx::query_as::<_, ModelRow>(
        "SELECT uuid, model_offset, model_rotate, outline_center, fit_footprint, fit_key, fit_rotate, fit_move FROM part_model_names WHERE name = $1",
    )
    .bind(name)
    .fetch_optional(&state.pool)
    .await?
    .ok_or(AppError::NotFound)?;
    let (offset, rotate) = (xyz_of(&row.model_offset), xyz_of(&row.model_rotate));
    let center: Option<[f64; 2]> = row.outline_center.clone().and_then(|v| v.try_into().ok());
    let raw = model_bytes(state, &row.uuid).await?;
    let fitted = step_fit::fitted(&raw, offset, rotate, center);
    let Some(footprint) = row.fit_footprint.filter(|_| model_fit::axis_aligned(rotate)) else {
        return Ok(NamedModel { raw, fitted, offset, rotate });
    };
    let key = model_fit::key(&row.uuid, &row.model_offset, &row.model_rotate, center, &footprint);
    let fix = if row.fit_key.as_deref() == Some(key.as_str()) {
        match (row.fit_rotate.as_deref(), row.fit_move.as_deref()) {
            (Some(r), Some(t)) => Some(model_fit::FileFix { rotate: xyz_of(r), t: xyz_of(t) }),
            _ => None,
        }
    } else {
        let bytes = fitted.clone();
        let outcome = tokio::task::spawn_blocking(move || model_fit::solve(&footprint, &bytes)).await.unwrap_or(model_fit::Outcome::Unreadable);
        let xyz = |v: [f64; 3]| v.iter().map(|n| format!("{n}")).collect::<Vec<_>>().join(",");
        let (fix, note) = match outcome {
            model_fit::Outcome::Corrected(fix, note) => (Some(fix), note),
            model_fit::Outcome::Fits(note) => (None, note),
            model_fit::Outcome::Unreadable => (None, "the model could not be checked".to_string()),
        };
        if fix.is_some() {
            tracing::info!(model = name, "3D model corrected: {note}");
        }
        let _ = sqlx::query("UPDATE part_model_names SET fit_key = $2, fit_rotate = $3, fit_move = $4, fit_note = $5 WHERE name = $1")
            .bind(name)
            .bind(&key)
            .bind(fix.map(|f| xyz(f.rotate)))
            .bind(fix.map(|f| xyz(f.t)))
            .bind(&note)
            .execute(&state.pool)
            .await;
        fix
    };
    let fitted = match fix {
        Some(f) => step_fit::corrected(&fitted, f.rotate, f.t),
        None => fitted,
    };
    Ok(NamedModel { raw, fitted, offset, rotate })
}

#[derive(Deserialize)]
pub struct ModelFileQuery {
    name: String,
    /// "fit" (default): lined up for the entry Junction writes; "placed": as EasyEDA places it, for an entry with no
    /// offset (easyeda2kicad's .wrl); "raw": the vendor's file as it is (easyeda2kicad's .step)
    #[serde(default, rename = "as")]
    form: Option<String>,
}

/// GET /api/parts/model-file?name=<name>[&as=fit|placed|raw] — the STEP file a Junction footprint names as
/// ${KICAD_COLLAB_3DMODELS}/<lib>.3dshapes/<name>.step, lined up for that footprint's (model …) entry; also the vendor
/// model behind an easyeda2kicad path (${EASYEDA2KICAD}/easyeda2kicad.3dshapes/<name>.wrl|.step), for a desktop app
/// that does not have that folder.
pub async fn get_model_file(State(state): State<AppState>, AuthUser(_user): AuthUser, Query(q): Query<ModelFileQuery>) -> AppResult<Response> {
    let name = q.name.trim().trim_end_matches(".step").trim_end_matches(".STEP");
    if name.is_empty() || name.len() > 200 {
        return Err(AppError::NotFound);
    }
    let model = named_model(&state, name).await?;
    let bytes = match q.form.as_deref() {
        Some("raw") => model.raw,
        // the lined-up file with the vendor's turn and offset built in
        Some("placed") => step_fit::corrected(&model.fitted, model.rotate, model.offset),
        _ => model.fitted,
    };
    Ok((
        [
            (header::CONTENT_TYPE, "model/step".to_string()),
            (header::CONTENT_DISPOSITION, format!("attachment; filename=\"{name}.step\"")),
            (header::CACHE_CONTROL, "private, max-age=86400".to_string()),
        ],
        bytes,
    )
        .into_response())
}

#[derive(Deserialize)]
pub struct CadLink {
    #[serde(default)]
    lcsc: Option<String>,
}

/// PUT /api/parts/cad?vendor=&id= {lcsc: "C8734" | null} — say which LCSC listing's
/// drawings stand in for a Mouser or DigiKey part (null: look it up again).
pub async fn link_cad(State(state): State<AppState>, AuthUser(user): AuthUser, Query(q): Query<PartQuery>, LenientJson(body): LenientJson<CadLink>) -> AppResult<Json<Value>> {
    let vendor = check_vendor(&q.vendor)?;
    if vendor == "lcsc" {
        return Err(AppError::BadRequest("An LCSC part uses its own drawings.".into()));
    }
    let id = clean_id(vendor, &q.id)?;
    let keys = keys_for(&state, user.id).await?;
    let (row, _) = ensure_part(&state, &keys, vendor, &id, false).await?;
    let target = match body.lcsc.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        Some(c) => {
            let c = clean_id("lcsc", c)?;
            let (src, _) = ensure_part(&state, &keys, "lcsc", &c, false).await?;
            if src.cad_raw.is_none() {
                return Err(api_err(StatusCode::NOT_FOUND, "part_not_found", format!("LCSC has no drawings for {c}.")));
            }
            Some(c)
        }
        None => None,
    };
    sqlx::query("UPDATE parts SET cad_vendor = $3, cad_vendor_id = $4, cad_checked_at = $5 WHERE vendor = $1 AND vendor_id = $2")
        .bind(&row.vendor)
        .bind(&row.vendor_id)
        .bind(target.as_ref().map(|_| "lcsc"))
        .bind(&target)
        .bind(target.as_ref().map(|_| Utc::now()))
        .execute(&state.pool)
        .await?;
    let row = load_part(&state, vendor, &id).await?.ok_or(AppError::NotFound)?;
    let info = info_of(&row);
    let src = cad_source(&state, &keys, &row, &info).await?;
    Ok(Json(part_view(&state, &keys, &row, src.as_ref(), &lib_nick(q.lib.as_deref()), None).await))
}

/// For the assemblies' supplier search (models3d): what a vendor says about one part, and the name of its
/// 3D model when it (or its LCSC twin) has one.
pub(crate) async fn model_summary(state: &AppState, user_id: i64, vendor: &str, id: &str) -> AppResult<(PartInfo, Option<String>)> {
    let vendor = check_vendor(vendor)?;
    let id = clean_id(vendor, id)?;
    let keys = keys_for(state, user_id).await?;
    let (row, _) = ensure_part(state, &keys, vendor, &id, false).await?;
    let info = info_of(&row);
    let src = cad_source(state, &keys, &row, &info).await?;
    let model = src.as_ref().and_then(|s| drawings(&info, s, DEFAULT_LIB)).and_then(|d| d.conv.footprint.and_then(|f| f.model.map(|m| if m.title.is_empty() { f.name } else { m.title })));
    Ok((info, model))
}

/// For the assemblies' supplier search: the vendor's own STEP file of a part, in the vendor's frame.
pub(crate) async fn model_step(state: &AppState, user_id: i64, vendor: &str, id: &str) -> AppResult<(PartInfo, Vec<u8>)> {
    let vendor = check_vendor(vendor)?;
    let id = clean_id(vendor, id)?;
    let keys = keys_for(state, user_id).await?;
    let (row, _) = ensure_part(state, &keys, vendor, &id, false).await?;
    let info = info_of(&row);
    let src = cad_source(state, &keys, &row, &info).await?.ok_or(AppError::NotFound)?;
    let d = drawings(&info, &src, DEFAULT_LIB).ok_or(AppError::NotFound)?;
    let model = d.conv.footprint.as_ref().and_then(|f| f.model.clone()).ok_or(AppError::NotFound)?;
    Ok((info, model_bytes(state, &model.uuid).await?))
}

/// For the assemblies' supplier search: a text search of one vendor with this user's keys.
pub(crate) async fn search_vendor(state: &AppState, user_id: i64, vendor: &str, q: &str, limit: usize) -> AppResult<Vec<PartInfo>> {
    let keys = keys_for(state, user_id).await?;
    Ok(vendors::search(check_vendor(vendor)?, &keys, q, limit).await?)
}

/// The STEP model behind a part's footprint, fetched once and kept.
async fn model_bytes(state: &AppState, uuid: &str) -> AppResult<Vec<u8>> {
    if let Some(bytes) = sqlx::query_scalar::<_, Vec<u8>>("SELECT step FROM part_models WHERE uuid = $1").bind(uuid).fetch_optional(&state.pool).await? {
        return Ok(bytes);
    }
    let bytes = vendors::easyeda_step(uuid).await?;
    sqlx::query("INSERT INTO part_models (uuid, step) VALUES ($1, $2) ON CONFLICT (uuid) DO NOTHING").bind(uuid).bind(&bytes).execute(&state.pool).await?;
    Ok(bytes)
}

/// Parts the vendor has no photo of, and when that was found: not asked again for a day.
static NO_IMAGE: std::sync::Mutex<Option<std::collections::HashMap<String, std::time::Instant>>> = std::sync::Mutex::new(None);

async fn cached_image(state: &AppState, vendor: &str, id: &str) -> AppResult<Option<(String, Vec<u8>)>> {
    Ok(sqlx::query_as::<_, (String, Vec<u8>)>("SELECT content_type, bytes FROM part_images WHERE vendor = $1 AND vendor_id = $2")
        .bind(vendor)
        .bind(id)
        .fetch_optional(&state.pool)
        .await?)
}

/// Fetch the photo at `url` and keep it for the part, unless one is kept already (or `replace`).
async fn cache_image(state: &AppState, vendor: &str, id: &str, url: &str, replace: bool) -> Result<(String, Vec<u8>), VendorErr> {
    if !replace {
        if let Ok(Some(have)) = cached_image(state, vendor, id).await {
            return Ok(have);
        }
    }
    let (ctype, bytes) = vendors::fetch_image(url).await?;
    let _ = sqlx::query(
        "INSERT INTO part_images (vendor, vendor_id, content_type, bytes) VALUES ($1, $2, $3, $4)
         ON CONFLICT (vendor, vendor_id) DO UPDATE SET content_type = EXCLUDED.content_type, bytes = EXCLUDED.bytes, fetched_at = now()",
    )
    .bind(vendor)
    .bind(id)
    .bind(&ctype)
    .bind(&bytes)
    .execute(&state.pool)
    .await;
    Ok((ctype, bytes))
}

/// GET /api/parts/image?vendor=&id= — the vendor's product photo of a part, fetched once and kept.
pub async fn get_image(State(state): State<AppState>, AuthUser(user): AuthUser, Query(q): Query<PartQuery>) -> AppResult<Response> {
    let vendor = check_vendor(&q.vendor)?;
    let id = clean_id(vendor, &q.id)?;
    let reply = |(ctype, bytes): (String, Vec<u8>)| ([(header::CONTENT_TYPE, ctype), (header::CACHE_CONTROL, "private, max-age=604800".to_string())], bytes).into_response();
    if let Some(have) = cached_image(&state, vendor, &id).await? {
        return Ok(reply(have));
    }
    let memo = format!("{vendor}:{id}");
    if NO_IMAGE.lock().unwrap_or_else(|e| e.into_inner()).get_or_insert_with(Default::default).get(&memo).is_some_and(|t| t.elapsed() < std::time::Duration::from_secs(86_400)) {
        return Err(AppError::NotFound);
    }
    let keys = keys_for(&state, user.id).await?;
    let (row, _) = ensure_part(&state, &keys, vendor, &id, false).await?;
    let mut url = info_of(&row).image;
    if url.is_empty() && vendor == "lcsc" {
        // LCSC's links expire, so the cached part keeps none: ask for a fresh one
        if let Ok(hits) = vendors::search("lcsc", &keys, &id, 5).await {
            url = hits.into_iter().find(|h| h.vendor_id == id).map(|h| h.image).unwrap_or_default();
        }
    }
    let got = if url.is_empty() { Err(VendorErr { kind: ErrKind::NotFound, message: String::new() }) } else { cache_image(&state, vendor, &id, &url, false).await };
    match got {
        Ok(img) => Ok(reply(img)),
        Err(e) => {
            if e.kind == ErrKind::NotFound {
                NO_IMAGE.lock().unwrap_or_else(|e| e.into_inner()).get_or_insert_with(Default::default).insert(memo, std::time::Instant::now());
            }
            Err(AppError::NotFound)
        }
    }
}

/// GET /api/parts/model.step?vendor=&id=
///
/// The STEP file is the vendor's own, in its own frame; `X-Model-Offset` and `X-Model-Rotate` ("x,y,z", millimetres and
/// degrees as a KiCad (model …) entry writes them) say where it sits on the footprint the vendor's data describes, so a
/// footprint that names the part's model by another path (easyeda2kicad's ${EASYEDA2KICAD}/….3dshapes, with the offset
/// baked into its own copy) can still be drawn with it.
pub async fn get_model(State(state): State<AppState>, AuthUser(user): AuthUser, Query(q): Query<PartQuery>) -> AppResult<Response> {
    let vendor = check_vendor(&q.vendor)?;
    let id = clean_id(vendor, &q.id)?;
    let keys = keys_for(&state, user.id).await?;
    let (row, _) = ensure_part(&state, &keys, vendor, &id, false).await?;
    let info = info_of(&row);
    let src = cad_source(&state, &keys, &row, &info).await?.ok_or(AppError::NotFound)?;
    let d = drawings(&info, &src, DEFAULT_LIB).ok_or(AppError::NotFound)?;
    remember_model(&state, &d).await;
    let model = d.conv.footprint.as_ref().and_then(|f| f.model.clone()).ok_or(AppError::NotFound)?;
    // fit=<n>: the number only changes the address, so a browser does not keep a file lined up the old way
    let bytes = if q.fit.as_deref().is_some_and(|v| !v.is_empty() && v != "0") {
        let f = d.conv.footprint.as_ref().ok_or(AppError::NotFound)?;
        named_model(&state, &easyeda::lib_name(if model.title.is_empty() { &f.name } else { &model.title })).await?.fitted
    } else {
        model_bytes(&state, &model.uuid).await?
    };
    let name = easyeda::lib_name(if model.title.is_empty() { &id } else { &model.title });
    let xyz = |v: [f64; 3]| v.iter().map(|n| format!("{n}")).collect::<Vec<_>>().join(",");
    Ok((
        [
            (header::CONTENT_TYPE, "model/step".to_string()),
            (header::CONTENT_DISPOSITION, format!("attachment; filename=\"{name}.step\"")),
            (header::CACHE_CONTROL, "private, max-age=86400".to_string()),
            (header::HeaderName::from_static("x-model-offset"), xyz(model.offset)),
            (header::HeaderName::from_static("x-model-rotate"), xyz(model.rotate)),
        ],
        bytes,
    )
        .into_response())
}

// ------------------------------------------------------------------ saved libraries

#[derive(Debug, Clone, sqlx::FromRow)]
struct LibRow {
    id: Uuid,
    owner_id: i64,
    project_id: Option<Uuid>,
    name: String,
    description: String,
    updated_at: DateTime<Utc>,
    visibility: String,
    team_id: Option<Uuid>,
}

#[derive(Clone, Copy, PartialEq)]
enum Access {
    View,
    Edit,
}

/// The library, if this user may see it; with whether they may change it.
async fn library_for(state: &AppState, user: &User, id: Uuid) -> AppResult<(LibRow, Access)> {
    let lib = sqlx::query_as::<_, LibRow>("SELECT id, owner_id, project_id, name, description, updated_at, visibility, team_id FROM part_libraries WHERE id = $1")
        .bind(id)
        .fetch_optional(&state.pool)
        .await?
        .ok_or(AppError::NotFound)?;
    if lib.owner_id == user.id {
        return Ok((lib, Access::Edit));
    }
    if let Some(pid) = lib.project_id {
        match persist::effective_role(&state.pool, user.id, pid).await?.as_deref() {
            Some("editor") => return Ok((lib, Access::Edit)),
            Some(_) => return Ok((lib, Access::View)),
            None => {}
        }
    }
    // the Library: public part libraries are anybody's to read and copy, team ones their team's
    if lib.visibility == "public" {
        return Ok((lib, Access::View));
    }
    if let (true, Some(t)) = (lib.visibility == "team", lib.team_id) {
        if crate::teams::role_in(&state.pool, t, user.id).await?.is_some() {
            return Ok((lib, Access::View));
        }
    }
    Err(AppError::NotFound)
}

fn clean_name(raw: &str) -> AppResult<String> {
    let n = raw.trim();
    if n.is_empty() || n.len() > 80 {
        return Err(AppError::BadRequest("Give the library a name of up to 80 characters.".into()));
    }
    Ok(n.to_string())
}

#[derive(Deserialize)]
pub struct LibListQuery {
    #[serde(default)]
    project: Option<Uuid>,
}

/// GET /api/libraries[?project=<id>] — my libraries, plus those shared through
/// projects I belong to (all of them, or just the named project's).
pub async fn list_libraries(State(state): State<AppState>, AuthUser(user): AuthUser, Query(q): Query<LibListQuery>) -> AppResult<Json<Value>> {
    let rows = sqlx::query(
        "SELECT l.id, l.owner_id, l.project_id, l.name, l.description, l.updated_at, u.login AS owner_login, p.name AS project_name,
                (SELECT count(*) FROM part_library_items i WHERE i.library_id = l.id) AS items,
                CASE WHEN l.owner_id = $1 OR p.owner_id = $1 OR perm.role = 'editor' THEN true ELSE false END AS can_edit
         FROM part_libraries l
         JOIN users u ON u.id = l.owner_id
         LEFT JOIN projects p ON p.id = l.project_id
         LEFT JOIN permissions perm ON perm.project_id = l.project_id AND perm.user_id = $1
         WHERE (l.owner_id = $1 OR p.owner_id = $1 OR perm.role IS NOT NULL)
           AND ($2::uuid IS NULL OR l.project_id = $2 OR l.owner_id = $1)
         ORDER BY (l.project_id IS NOT DISTINCT FROM $2 AND $2::uuid IS NOT NULL) DESC, lower(l.name)",
    )
    .bind(user.id)
    .bind(q.project)
    .fetch_all(&state.pool)
    .await?;
    let libs: Vec<Value> = rows
        .iter()
        .map(|r| {
            json!({
                "id": r.get::<Uuid, _>("id"), "name": r.get::<String, _>("name"), "description": r.get::<String, _>("description"),
                "project_id": r.get::<Option<Uuid>, _>("project_id"), "project_name": r.get::<Option<String>, _>("project_name"),
                "owner_login": r.get::<String, _>("owner_login"), "mine": r.get::<i64, _>("owner_id") == user.id,
                "items": r.get::<i64, _>("items"), "can_edit": r.get::<bool, _>("can_edit"), "updated_at": r.get::<DateTime<Utc>, _>("updated_at"),
            })
        })
        .collect();
    Ok(Json(json!({ "libraries": libs })))
}

#[derive(Deserialize)]
pub struct LibBody {
    #[serde(default)]
    name: Option<String>,
    #[serde(default)]
    description: Option<String>,
    /// Present and null detaches the library from its project; absent leaves it alone.
    #[serde(default, deserialize_with = "double_option")]
    project_id: Option<Option<Uuid>>,
    /// The Library: private, team (with team_id) or public.
    #[serde(default)]
    visibility: Option<String>,
    #[serde(default)]
    team_id: Option<Uuid>,
}

fn double_option<'de, D, T>(d: D) -> Result<Option<Option<T>>, D::Error>
where
    D: serde::Deserializer<'de>,
    T: Deserialize<'de>,
{
    Option::<T>::deserialize(d).map(Some)
}

async fn may_share_with(state: &AppState, user: &User, project: Uuid) -> AppResult<()> {
    match persist::effective_role(&state.pool, user.id, project).await?.as_deref() {
        Some("editor") => Ok(()),
        _ => Err(api_err(StatusCode::FORBIDDEN, "forbidden", "Only an editor of that project can share a library with it.")),
    }
}

/// POST /api/libraries {name, description?, project_id?}
pub async fn create_library(State(state): State<AppState>, AuthUser(user): AuthUser, LenientJson(body): LenientJson<LibBody>) -> AppResult<Json<Value>> {
    let name = clean_name(body.name.as_deref().unwrap_or(""))?;
    let project = body.project_id.flatten();
    if let Some(pid) = project {
        may_share_with(&state, &user, pid).await?;
    }
    let id: Uuid = sqlx::query_scalar("INSERT INTO part_libraries (owner_id, project_id, name, description) VALUES ($1, $2, $3, $4) RETURNING id")
        .bind(user.id)
        .bind(project)
        .bind(&name)
        .bind(body.description.as_deref().unwrap_or("").trim())
        .fetch_one(&state.pool)
        .await?;
    library_json(&state, &user, id).await
}

/// PATCH /api/libraries/{id}
pub async fn update_library(State(state): State<AppState>, AuthUser(user): AuthUser, Path(id): Path<Uuid>, LenientJson(body): LenientJson<LibBody>) -> AppResult<Json<Value>> {
    let (lib, access) = library_for(&state, &user, id).await?;
    if access != Access::Edit {
        return Err(AppError::Forbidden);
    }
    let name = match body.name.as_deref() {
        Some(n) => clean_name(n)?,
        None => lib.name.clone(),
    };
    let project = match body.project_id {
        Some(p) => {
            // moving a library between projects, or out of one, is its owner's call
            if lib.owner_id != user.id {
                return Err(api_err(StatusCode::FORBIDDEN, "forbidden", "Only the library's owner can change who it is shared with."));
            }
            if let Some(pid) = p {
                may_share_with(&state, &user, pid).await?;
            }
            p
        }
        None => lib.project_id,
    };
    let (visibility, team) = match body.visibility.as_deref() {
        Some(v) => {
            if lib.owner_id != user.id {
                return Err(api_err(StatusCode::FORBIDDEN, "forbidden", "Only the library's owner can change who it is shared with."));
            }
            (v.to_string(), crate::public_blocks::check_visibility(&state, &user, v, body.team_id.or(lib.team_id)).await?)
        }
        None => (lib.visibility.clone(), lib.team_id),
    };
    sqlx::query("UPDATE part_libraries SET name = $2, description = $3, project_id = $4, visibility = $5, team_id = $6, updated_at = now() WHERE id = $1")
        .bind(id)
        .bind(&name)
        .bind(body.description.as_deref().map(str::trim).unwrap_or(&lib.description))
        .bind(project)
        .bind(&visibility)
        .bind(team)
        .execute(&state.pool)
        .await?;
    library_json(&state, &user, id).await
}

/// DELETE /api/libraries/{id} — the owner only.  The parts stay in the cache.
pub async fn delete_library(State(state): State<AppState>, AuthUser(user): AuthUser, Path(id): Path<Uuid>) -> AppResult<Json<Value>> {
    let (lib, _) = library_for(&state, &user, id).await?;
    if lib.owner_id != user.id {
        return Err(api_err(StatusCode::FORBIDDEN, "forbidden", "Only the library's owner can delete it."));
    }
    sqlx::query("DELETE FROM part_libraries WHERE id = $1").bind(id).execute(&state.pool).await?;
    Ok(Json(json!({ "ok": true })))
}

/// POST /api/libraries/{id}/copy — "Add to my library": a private copy of a library this person can read.
pub async fn copy_library(State(state): State<AppState>, AuthUser(user): AuthUser, Path(id): Path<Uuid>) -> AppResult<Json<Value>> {
    let (lib, _) = library_for(&state, &user, id).await?;
    let taken: Vec<String> = sqlx::query_scalar("SELECT name FROM part_libraries WHERE owner_id = $1").bind(user.id).fetch_all(&state.pool).await?;
    let name = crate::public_blocks::free_name_among(&taken, &lib.name);
    let mut tx = state.pool.begin().await?;
    let new_id: Uuid = sqlx::query_scalar("INSERT INTO part_libraries (owner_id, name, description) VALUES ($1, $2, $3) RETURNING id")
        .bind(user.id)
        .bind(&name)
        .bind(&lib.description)
        .fetch_one(&mut *tx)
        .await?;
    sqlx::query(
        "INSERT INTO part_library_items (library_id, vendor, vendor_id, mpn, manufacturer, note, added_by)
         SELECT $1, vendor, vendor_id, mpn, manufacturer, note, $2 FROM part_library_items WHERE library_id = $3",
    )
    .bind(new_id)
    .bind(user.id)
    .bind(id)
    .execute(&mut *tx)
    .await?;
    if lib.owner_id != user.id {
        sqlx::query("UPDATE part_libraries SET uses = uses + 1 WHERE id = $1").bind(id).execute(&mut *tx).await?;
    }
    tx.commit().await?;
    library_json(&state, &user, new_id).await
}

async fn library_json(state: &AppState, user: &User, id: Uuid) -> AppResult<Json<Value>> {
    let (lib, access) = library_for(state, user, id).await?;
    let rows = sqlx::query(
        "SELECT i.id, i.vendor, i.vendor_id, i.mpn, i.manufacturer, i.note, i.added_at,
                p.info, p.info_fetched_at, (p.cad_raw IS NOT NULL OR p.cad_vendor_id IS NOT NULL) AS has_cad
         FROM part_library_items i
         LEFT JOIN parts p ON p.vendor = i.vendor AND p.vendor_id = i.vendor_id
         WHERE i.library_id = $1
         ORDER BY i.added_at, i.id",
    )
    .bind(id)
    .fetch_all(&state.pool)
    .await?;
    let items: Vec<Value> = rows
        .iter()
        .map(|r| {
            let vendor: String = r.get("vendor");
            let info: Option<Value> = r.get("info");
            let info: PartInfo = info.and_then(|v| serde_json::from_value(v).ok()).unwrap_or_default();
            json!({
                "id": r.get::<Uuid, _>("id"), "vendor": vendor, "vendor_name": vendors::vendor_label(&vendor),
                "vendor_id": r.get::<String, _>("vendor_id"), "mpn": r.get::<String, _>("mpn"), "manufacturer": r.get::<String, _>("manufacturer"),
                "note": r.get::<String, _>("note"), "added_at": r.get::<DateTime<Utc>, _>("added_at"),
                // what the cache holds for the reference right now (absent until first fetched)
                "cached": r.get::<Option<DateTime<Utc>>, _>("info_fetched_at").is_some(),
                "fetched_at": r.get::<Option<DateTime<Utc>>, _>("info_fetched_at"),
                "has_cad": r.get::<Option<bool>, _>("has_cad").unwrap_or(false),
                "description": info.description, "package": info.package, "stock": info.stock, "prices": info.prices,
                "datasheet": info.datasheet, "url": info.url, "assembly": info.assembly,
            })
        })
        .collect();
    let project_name: Option<String> = match lib.project_id {
        Some(pid) => sqlx::query_scalar("SELECT name FROM projects WHERE id = $1").bind(pid).fetch_optional(&state.pool).await?,
        None => None,
    };
    Ok(Json(json!({
        "id": lib.id, "name": lib.name, "nickname": easyeda::lib_name(&lib.name), "description": lib.description,
        "project_id": lib.project_id, "project_name": project_name,
        "mine": lib.owner_id == user.id, "can_edit": access == Access::Edit, "updated_at": lib.updated_at, "items": items,
        "visibility": lib.visibility, "team_id": lib.team_id,
    })))
}

/// GET /api/libraries/{id}
pub async fn get_library(State(state): State<AppState>, AuthUser(user): AuthUser, Path(id): Path<Uuid>) -> AppResult<Json<Value>> {
    library_json(&state, &user, id).await
}

#[derive(Deserialize)]
pub struct ItemBody {
    vendor: String,
    vendor_id: String,
    #[serde(default)]
    note: Option<String>,
}

/// POST /api/libraries/{id}/items {vendor, vendor_id, note?} — add a reference.
/// The part is fetched into the cache first, so a typo never lands in a library.
pub async fn add_item(State(state): State<AppState>, AuthUser(user): AuthUser, Path(id): Path<Uuid>, LenientJson(body): LenientJson<ItemBody>) -> AppResult<Json<Value>> {
    let (_, access) = library_for(&state, &user, id).await?;
    if access != Access::Edit {
        return Err(AppError::Forbidden);
    }
    let vendor = check_vendor(&body.vendor)?;
    let vid = clean_id(vendor, &body.vendor_id)?;
    let keys = keys_for(&state, user.id).await?;
    let (row, _) = ensure_part(&state, &keys, vendor, &vid, false).await?;
    let info = info_of(&row);
    // resolve the drawings now so the library shows straight away whether the part can be placed
    let _ = cad_source(&state, &keys, &row, &info).await?;
    sqlx::query(
        "INSERT INTO part_library_items (library_id, vendor, vendor_id, mpn, manufacturer, note, added_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         ON CONFLICT (library_id, vendor, vendor_id) DO UPDATE SET mpn = EXCLUDED.mpn, manufacturer = EXCLUDED.manufacturer,
           note = CASE WHEN EXCLUDED.note = '' THEN part_library_items.note ELSE EXCLUDED.note END",
    )
    .bind(id)
    .bind(vendor)
    .bind(&vid)
    .bind(&info.mpn)
    .bind(&info.manufacturer)
    .bind(body.note.as_deref().unwrap_or("").trim())
    .bind(user.id)
    .execute(&state.pool)
    .await?;
    sqlx::query("UPDATE part_libraries SET updated_at = now() WHERE id = $1").bind(id).execute(&state.pool).await?;
    library_json(&state, &user, id).await
}

#[derive(Deserialize)]
pub struct NoteBody {
    note: String,
}

/// PATCH /api/libraries/{id}/items/{item}
pub async fn update_item(State(state): State<AppState>, AuthUser(user): AuthUser, Path((id, item)): Path<(Uuid, Uuid)>, LenientJson(body): LenientJson<NoteBody>) -> AppResult<Json<Value>> {
    let (_, access) = library_for(&state, &user, id).await?;
    if access != Access::Edit {
        return Err(AppError::Forbidden);
    }
    let note: String = body.note.trim().chars().take(500).collect();
    sqlx::query("UPDATE part_library_items SET note = $3 WHERE library_id = $1 AND id = $2").bind(id).bind(item).bind(note).execute(&state.pool).await?;
    library_json(&state, &user, id).await
}

/// DELETE /api/libraries/{id}/items/{item}
pub async fn remove_item(State(state): State<AppState>, AuthUser(user): AuthUser, Path((id, item)): Path<(Uuid, Uuid)>) -> AppResult<Json<Value>> {
    let (_, access) = library_for(&state, &user, id).await?;
    if access != Access::Edit {
        return Err(AppError::Forbidden);
    }
    sqlx::query("DELETE FROM part_library_items WHERE library_id = $1 AND id = $2").bind(id).bind(item).execute(&state.pool).await?;
    sqlx::query("UPDATE part_libraries SET updated_at = now() WHERE id = $1").bind(id).execute(&state.pool).await?;
    library_json(&state, &user, id).await
}

async fn library_refs(state: &AppState, id: Uuid) -> AppResult<Vec<(String, String)>> {
    let rows = sqlx::query("SELECT vendor, vendor_id FROM part_library_items WHERE library_id = $1 ORDER BY added_at, id").bind(id).fetch_all(&state.pool).await?;
    Ok(rows.iter().map(|r| (r.get("vendor"), r.get("vendor_id"))).collect())
}

/// POST /api/libraries/{id}/refresh — refetch every part the library names.
pub async fn refresh_library(State(state): State<AppState>, AuthUser(user): AuthUser, Path(id): Path<Uuid>) -> AppResult<Json<Value>> {
    library_for(&state, &user, id).await?;
    let keys = keys_for(&state, user.id).await?;
    let mut refreshed = 0;
    let mut failed: Vec<Value> = Vec::new();
    for (vendor, vid) in library_refs(&state, id).await? {
        match ensure_part(&state, &keys, &vendor, &vid, true).await {
            Ok((_, None)) => refreshed += 1,
            Ok((_, Some(why))) => failed.push(json!({ "vendor": vendor, "vendor_id": vid, "message": why, "kept": true })),
            Err(AppError::Api(_, _, msg)) => failed.push(json!({ "vendor": vendor, "vendor_id": vid, "message": msg, "kept": false })),
            Err(e) => return Err(e),
        }
    }
    let Json(lib) = library_json(&state, &user, id).await?;
    Ok(Json(json!({ "refreshed": refreshed, "failed": failed, "library": lib })))
}

/// GET /api/libraries/{id}/export.zip — the library as KiCad reads it:
/// `<Name>.kicad_sym`, `<Name>.pretty/*.kicad_mod`, `<Name>.3dshapes/*.step`.
/// Every reference is resolved through the cache, fetching what is missing.
pub async fn export_library(State(state): State<AppState>, AuthUser(user): AuthUser, Path(id): Path<Uuid>, Query(q): Query<ExportQuery>) -> AppResult<Response> {
    let (lib, _) = library_for(&state, &user, id).await?;
    let keys = keys_for(&state, user.id).await?;
    let nick = easyeda::lib_name(&lib.name);
    let with_models = !matches!(q.models.as_deref(), Some("0") | Some("false") | Some("no"));

    let mut symbols: Vec<String> = Vec::new();
    let mut sym_names: Vec<String> = Vec::new();
    let mut footprints: Vec<(String, String)> = Vec::new();
    let mut models: Vec<(String, Vec<u8>)> = Vec::new();
    let mut notes: Vec<String> = Vec::new();

    for (vendor, vid) in library_refs(&state, id).await? {
        let label = format!("{} {vid}", vendors::vendor_label(&vendor));
        let row = match ensure_part(&state, &keys, &vendor, &vid, false).await {
            Ok((row, _)) => row,
            Err(AppError::Api(_, _, msg)) => {
                notes.push(format!("{label}: left out — {msg}"));
                continue;
            }
            Err(e) => return Err(e),
        };
        let info = info_of(&row);
        let Some(src) = cad_source(&state, &keys, &row, &info).await? else {
            notes.push(format!("{label} ({}): left out — no symbol or footprint is available for it.", info.mpn));
            continue;
        };
        let Some(d) = drawings(&info, &src, &nick) else {
            notes.push(format!("{label} ({}): left out — its drawings could not be converted.", info.mpn));
            continue;
        };
        if let (Some(s), Some(sexpr)) = (&d.conv.symbol, &d.symbol) {
            if !sym_names.contains(&s.name) {
                sym_names.push(s.name.clone());
                symbols.push(sexpr.clone());
            }
        } else {
            notes.push(format!("{label} ({}): no schematic symbol.", info.mpn));
        }
        if let (Some(f), Some(sexpr)) = (&d.conv.footprint, &d.footprint) {
            if !footprints.iter().any(|(n, _)| n == &f.name) {
                footprints.push((f.name.clone(), sexpr.clone()));
                if let (true, Some(m)) = (with_models, &f.model) {
                    let name = easyeda::lib_name(if m.title.is_empty() { &f.name } else { &m.title });
                    if !models.iter().any(|(n, _)| n == &name) {
                        remember_model(&state, &d).await;
                        match named_model(&state, &name).await {
                            // lined up for the footprint's (model …) entry, as KiCad reads it (step_fit), and seated
                            // on its pads when the vendor's numbers miss them (model_fit)
                            Ok(model) => models.push((name, model.fitted)),
                            Err(_) => notes.push(format!("{label} ({}): its 3D model could not be fetched.", info.mpn)),
                        }
                    }
                }
            }
        } else {
            notes.push(format!("{label} ({}): no footprint.", info.mpn));
        }
    }

    let sym_file = format!(
        "(kicad_symbol_lib\n\t(version 20241209)\n\t(generator \"kicad-collab-parts\")\n\t(generator_version \"9.0\")\n{}\n)\n",
        symbols.iter().map(|s| format!("\t{s}")).collect::<Vec<_>>().join("\n")
    );
    let readme = format!(
        "{name} — a Junction part library\n\
         ==========================================\n\n\
         {symbols} symbols, {fps} footprints, {models} 3D models.\n\n\
         To use it in KiCad:\n\
         \x20 1. Preferences > Manage Symbol Libraries > add  {nick}.kicad_sym  with the nickname  {nick}\n\
         \x20 2. Preferences > Manage Footprint Libraries > add the folder  {nick}.pretty  with the nickname  {nick}\n\
         \x20 3. Preferences > Configure Paths > add  KICAD_COLLAB_3DMODELS  pointing at the folder that holds  {nick}.3dshapes\n\n\
         The nickname matters: each symbol's Footprint field reads \"{nick}:<footprint>\".\n\
         Symbols carry the vendor part number, manufacturer part number and manufacturer as fields, for the BOM.\n\
         {notes}",
        name = lib.name,
        symbols = symbols.len(),
        fps = footprints.len(),
        models = models.len(),
        notes = if notes.is_empty() { String::new() } else { format!("\nNotes\n-----\n{}\n", notes.join("\n")) },
    );

    let zipped = tokio::task::spawn_blocking(move || -> anyhow::Result<Vec<u8>> {
        let mut zip = zip::ZipWriter::new(Cursor::new(Vec::new()));
        let opts = zip::write::SimpleFileOptions::default().compression_method(zip::CompressionMethod::Deflated);
        zip.start_file(format!("{nick}.kicad_sym"), opts)?;
        zip.write_all(sym_file.as_bytes())?;
        for (name, sexpr) in &footprints {
            zip.start_file(format!("{nick}.pretty/{name}.kicad_mod"), opts)?;
            zip.write_all(sexpr.as_bytes())?;
            zip.write_all(b"\n")?;
        }
        for (name, bytes) in &models {
            zip.start_file(format!("{nick}.3dshapes/{name}.step"), opts)?;
            zip.write_all(bytes)?;
        }
        zip.start_file("README.txt", opts)?;
        zip.write_all(readme.as_bytes())?;
        Ok(zip.finish()?.into_inner())
    })
    .await
    .map_err(|e| anyhow::anyhow!("zip task failed: {e}"))??;

    let file = easyeda::lib_name(&lib.name);
    Ok((
        [(header::CONTENT_TYPE, "application/zip".to_string()), (header::CONTENT_DISPOSITION, format!("attachment; filename=\"{file}.zip\""))],
        zipped,
    )
        .into_response())
}

#[derive(Deserialize)]
pub struct ExportQuery {
    #[serde(default)]
    models: Option<String>,
}

#[test]
fn assembly_filters_lcsc_before_limiting_and_keeps_other_distributors() {
    let hit = |vendor: &str, class: &str| PartInfo { vendor: vendor.into(), assembly: class.into(), ..Default::default() };
    let parts = vec![hit("lcsc", ""), hit("lcsc", "preferred"), hit("lcsc", "extended"), hit("lcsc", "basic"), hit("digikey", "")];
    let select = |query, limit| {
        let mut hits = parts.clone();
        filter_assembly(&mut hits, &assembly_classes(query).unwrap(), limit);
        hits.into_iter().map(|part| format!("{}/{}", part.vendor, part.assembly)).collect::<Vec<_>>()
    };
    assert_eq!(select(None, 25).len(), parts.len());
    assert_eq!(select(Some("basic"), 1), ["lcsc/basic", "digikey/"]);
    assert_eq!(select(Some("preferred"), 1), ["lcsc/preferred", "digikey/"]);
    assert_eq!(select(Some("basic,extended"), 2), ["lcsc/extended", "lcsc/basic", "digikey/"]);
    assert_eq!(select(Some("basic,extended"), 1), ["lcsc/extended", "digikey/"]);
    assert!(assembly_classes(Some("basic,")).is_err());
    assert!(assembly_classes(Some("other")).is_err());
}

    #[test]
    fn makers_match_loosely() {
        assert!(same_maker("Murata", "Murata Electronics"));
        assert!(same_maker("", "Yageo"));
        assert!(same_maker("YAGEO", "Yageo Corporation"));
        assert!(!same_maker("Texas Instruments", "Microchip"));
    }
