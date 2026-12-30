//! The live Onshape link (migration 0347): one board here and three tabs of one Onshape document, kept the same.
//!
//! In the document: "<board> data.json" (what the board is, as JSON), "Junction features" (a Feature Studio,
//! `onshape/junction.fs`, that imports it) and "<board>" (a Part Studio whose first feature builds the board from it).
//! What changed on either side, and which change becomes a proposal, is worked out by the editor's own modules in the
//! person's headless editor (web/domains/pcb/mcp/onshape-sync.ts); this module holds the accounts, makes and removes
//! links, talks to Onshape, counts every call, and starts the sync by itself.
//!
//! Account of the signed-in person (`onshape_accounts`; credentials are sealed and never sent back):
//! - `GET /api/me/onshape`, `PUT /api/me/onshape/keys {accessKey, secretKey, baseUrl?, allowance?}`,
//!   `PATCH /api/me/onshape {allowance}`, `DELETE /api/me/onshape`
//! - `GET /api/onshape/oauth/start?next=`, `GET /api/onshape/oauth/callback` (with ONSHAPE_CLIENT_ID and
//!   ONSHAPE_CLIENT_SECRET; the redirect address to register is `{origin}/api/onshape/oauth/callback`)
//!
//! Link of one board (viewers see it, editors change it, its owner or whoever manages the project removes it):
//! - `GET /api/projects/{id}/onshape?doc=`, `POST /api/projects/{id}/onshape/link`,
//!   `PATCH|DELETE /api/projects/{id}/onshape/{linkId}`, `POST .../{linkId}/sync`
//! - for the sync itself: `POST .../{linkId}/data`, `POST .../{linkId}/read`, `POST .../{linkId}/relink`,
//!   `GET|PUT .../{linkId}/state`
//! - `POST /api/onshape/webhook/{linkId}/{secret}`: Onshape says the document changed.
//!
//! Calls use the link owner's account.  Onshape allows an account a number of calls a year (2,500 on most plans), so
//! every answer that counts there (2xx and 3xx) is counted here, per account, link and day; nothing is sent once the
//! year's number is used, and the automatic sync also stops at the link's own daily number.
//!
//! Automatic sync: one task per server looks every few seconds for links whose board changed since the last sync
//! (its newest edit number against `synced_seq`: no hook on the edits, so boards without a link cost nothing and
//! every way of editing counts) or whose document changed (the webhook).  After 45 s of quiet, at least 5 min after
//! the last automatic one, it takes the link's lease and runs the same sync as its owner would.  A failure is tried
//! again after 5 min, 30 min, 3 h and then once a day, and shown.
//!
//! For tests: KC_ONSHAPE_TEST_BASE (a stand-in's http address in place of Onshape), KC_ONSHAPE_QUIET_S,
//! KC_ONSHAPE_MIN_GAP_S, KC_ONSHAPE_RETRY_S (the first pause after a failure; the others are 6, 36 and 288 times it).

use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::Duration;

use axum::body::{Body, Bytes};
use axum::extract::{Path, Query, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Redirect, Response};
use axum::routing::{get, patch, post, put};
use axum::{Json, Router};
use axum_extra::extract::cookie::{Cookie, CookieJar, SameSite};
use base64::Engine;
use chrono::{DateTime, Utc};
use reqwest::Method;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use sqlx::Row;
use uuid::Uuid;

use crate::auth::{self, AuthUser};
use crate::error::{AppError, AppResult};
use crate::persist::{self, User};
use crate::AppState;

/// The Feature Studio's text, with `{{STD}}`, `{{DATA_EID}}` and `{{DATA_MV}}` to fill in.
const FEATURES: &str = include_str!("../onshape/junction.fs");
/// The function Onshape evaluates in the Part Studio to say what the board is there.
const READBACK: &str = include_str!("../onshape/readback.fs");
const FEATURE_TYPE: &str = "junctionBoard";
const FEATURES_TAB: &str = "Junction features";
/// The board feature's own switches (junction.fs): both on.
const SWITCHES: [&str; 2] = ["keepouts", "connectors"];

const DEFAULT_BASE: &str = "https://cad.onshape.com";
const DEFAULT_ALLOWANCE: i32 = 2500;
/// Calls an automatic sync normally needs: look, send, look again.
const SYNC_CALLS: i64 = 3;
const MAX_JSON: usize = 24 * 1024 * 1024;
const MAX_DATA: usize = 16 * 1024 * 1024;
const JSON_TYPE: &str = "application/json;charset=UTF-8; qs=0.09";
const TIMEOUT: Duration = Duration::from_secs(120);
const MAX_HOPS: usize = 5;
/// The longest Retry-After waited out inside a call; a longer one is an answer to the person.
const MAX_WAIT_S: u64 = 20;
/// How long one sync may hold a link.
const LEASE_S: i32 = 360;
/// A change Onshape reports this soon after our own write is most likely that write.
const ECHO_S: i32 = 30;
/// Edits of these items alone never change what the mechanical side sees.
const NOT_MECHANICAL: [&str; 9] = ["PCB_TRACK", "PCB_ARC", "PCB_VIA", "PCB_TEXT", "PCB_TEXTBOX", "PCB_TABLE", "PCB_REFERENCE_IMAGE", "PCB_DRILL_MAP", "PCB_MARKER"];

pub fn routes() -> Router<AppState> {
    Router::new()
        .route("/api/me/onshape", get(my_account).patch(set_allowance).delete(disconnect))
        .route("/api/me/onshape/keys", put(put_keys))
        .route("/api/onshape/oauth/start", get(oauth_start))
        .route("/api/onshape/oauth/callback", get(oauth_callback))
        .route("/api/onshape/webhook/{link}/{secret}", post(webhook))
        .route("/api/projects/{id}/onshape", get(project_link))
        .route("/api/projects/{id}/onshape/link", post(make_link))
        .route("/api/projects/{id}/onshape/{link}", patch(set_options).delete(remove_link))
        .route("/api/projects/{id}/onshape/{link}/sync", post(sync_now))
        .route("/api/projects/{id}/onshape/{link}/data", post(put_data))
        .route("/api/projects/{id}/onshape/{link}/read", post(read_back))
        .route("/api/projects/{id}/onshape/{link}/relink", post(relink_now))
        .route("/api/projects/{id}/onshape/{link}/state", get(get_state).put(put_state))
}

// ------------------------------------------------------------------ small things

fn api(status: StatusCode, code: &'static str, msg: impl Into<String>) -> AppError {
    AppError::Api(status, code, msg.into())
}

fn bad(msg: impl Into<String>) -> AppError {
    AppError::BadRequest(msg.into())
}

/// The stand-in tests run against, instead of Onshape.
fn test_base() -> Option<&'static str> {
    static B: OnceLock<Option<String>> = OnceLock::new();
    B.get_or_init(|| std::env::var("KC_ONSHAPE_TEST_BASE").ok().map(|v| v.trim().trim_end_matches('/').to_string()).filter(|v| !v.is_empty())).as_deref()
}

fn seconds(name: &str, default: f64) -> f64 {
    std::env::var(name).ok().and_then(|v| v.parse::<f64>().ok()).filter(|v| *v >= 0.0 && v.is_finite()).unwrap_or(default)
}

/// Onshape's ids: 24 hex digits.
pub(crate) fn is_id(s: &str) -> bool {
    s.len() == 24 && s.bytes().all(|b| b.is_ascii_hexdigit())
}

/// A host of Onshape's: `cad.onshape.com` or a company's `<name>.onshape.com`.
fn onshape_host(host: &str) -> bool {
    let h = host.to_ascii_lowercase();
    let Some(sub) = h.strip_suffix(".onshape.com") else { return false };
    !sub.is_empty() && sub.len() <= 63 && sub.split('.').all(|l| !l.is_empty() && !l.starts_with('-') && !l.ends_with('-') && l.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-'))
}

/// The address of an account's Onshape: https, an onshape.com host, nothing else in it.
fn clean_base(raw: Option<&str>) -> AppResult<String> {
    let raw = raw.map(str::trim).filter(|s| !s.is_empty()).unwrap_or(DEFAULT_BASE);
    let text = if raw.contains("://") { raw.to_string() } else { format!("https://{raw}") };
    let url = reqwest::Url::parse(&text).map_err(|_| bad("The address of your Onshape is not a web address."))?;
    if let Some(t) = test_base() {
        if text.trim_end_matches('/').starts_with(t) {
            return Ok(t.to_string());
        }
    }
    let host = url.host_str().unwrap_or("");
    if url.scheme() != "https" || !onshape_host(host) || url.port().is_some() || !url.username().is_empty() || url.password().is_some() {
        return Err(bad("The address of your Onshape is https://cad.onshape.com, or https://<company>.onshape.com for a company with its own."));
    }
    Ok(format!("https://{}", host.to_ascii_lowercase()))
}

/// What an Onshape address names: the site, the document and its workspace (None: the document's own default).
fn parse_address(raw: &str) -> AppResult<(String, String, Option<String>)> {
    let what = "Paste the address of the Onshape document as the browser shows it: https://cad.onshape.com/documents/...";
    let url = reqwest::Url::parse(raw.trim()).map_err(|_| bad(what))?;
    let base = match (test_base(), format!("{}://{}{}", url.scheme(), url.host_str().unwrap_or(""), url.port().map(|p| format!(":{p}")).unwrap_or_default())) {
        (Some(t), here) if here == t => here,
        (_, here) => clean_base(Some(&here)).map_err(|_| bad(what))?,
    };
    let seg: Vec<&str> = url.path_segments().map(|s| s.filter(|p| !p.is_empty()).collect()).unwrap_or_default();
    if seg.first() != Some(&"documents") || !seg.get(1).is_some_and(|d| is_id(d)) {
        return Err(bad(what));
    }
    let doc = seg[1].to_ascii_lowercase();
    match (seg.get(2), seg.get(3)) {
        (None, _) => Ok((base, doc, None)),
        (Some(&"w"), Some(w)) if is_id(w) => Ok((base, doc, Some(w.to_ascii_lowercase()))),
        (Some(&"v"), _) | (Some(&"m"), _) => Err(bad("That address shows a saved version of the document, which cannot change. Open the document's workspace (Main) and copy its address.")),
        _ => Err(bad(what)),
    }
}

fn clean_name(raw: &str) -> AppResult<String> {
    let n: String = raw.chars().map(|c| if c.is_control() { ' ' } else { c }).collect();
    let n: String = n.split_whitespace().collect::<Vec<_>>().join(" ").chars().take(100).collect();
    if n.is_empty() { Err(bad("The board needs a name in Onshape.")) } else { Ok(n) }
}

fn hex(b: &[u8]) -> String {
    b.iter().map(|x| format!("{x:02x}")).collect()
}

fn hash_of(text: &str) -> String {
    hex(&Sha256::digest(text.as_bytes()))
}

/// Equal without telling, by the time it takes, where they differ.
fn same_secret(a: &str, b: &str) -> bool {
    a.len() == b.len() && a.bytes().zip(b.bytes()).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0
}

/// A request body that may be left out.
fn body_of<T: serde::de::DeserializeOwned + Default>(b: &Bytes) -> AppResult<T> {
    if b.iter().all(u8::is_ascii_whitespace) {
        return Ok(T::default());
    }
    serde_json::from_slice(b).map_err(|e| bad(format!("The request is not what this address takes: {e}")))
}

/// Onshape writes some answers as `{type, typeName, message: {...}}` and newer ones flat: the inner object either way.
fn inner(v: &Value) -> &Value {
    match v.get("message") {
        Some(m) if m.is_object() => m,
        _ => v,
    }
}

fn text<'a>(v: &'a Value, key: &str) -> &'a str {
    v.get(key).and_then(Value::as_str).unwrap_or("")
}

// ------------------------------------------------------------------ the account

struct Account {
    kind: String,
    base: String,
    account: String,
    name: String,
    allowance: i32,
    connected_at: DateTime<Utc>,
    problem: Option<String>,
}

async fn account(state: &AppState, user_id: i64) -> AppResult<Option<Account>> {
    let r = sqlx::query("SELECT kind, base_url, account, name, allowance, connected_at, problem FROM onshape_accounts WHERE user_id = $1")
        .bind(user_id).fetch_optional(&state.pool).await?;
    Ok(r.map(|r| Account {
        kind: r.get("kind"), base: r.get("base_url"), account: r.get("account"), name: r.get("name"), allowance: r.get("allowance"),
        connected_at: r.get("connected_at"), problem: r.get("problem"),
    }))
}

/// What an account's calls are counted under.  With API keys they are the account's own.  With "Connect with Onshape"
/// Onshape charges them to the owner of this server's Onshape app (until that app is in Onshape's App Store), so they
/// are kept apart.
fn count_key(kind: &str, account: &str) -> String {
    if kind == "oauth" { format!("oauth:{account}") } else { account.to_string() }
}

/// ONSHAPE_APP_ALLOWANCE: how many calls a year everybody who connected through this server's Onshape app may use
/// together (not set: Onshape itself says when they are used up).
fn app_allowance() -> Option<i64> {
    std::env::var("ONSHAPE_APP_ALLOWANCE").ok().and_then(|v| v.trim().parse().ok()).filter(|n| *n > 0)
}

/// Counted calls of an account: in the last 365 days (Onshape's year starts on a day it does not tell) and today (UTC).
async fn used(state: &AppState, user_id: i64, account: &str) -> AppResult<(i64, i64)> {
    let r = sqlx::query(
        "SELECT COALESCE(SUM(n), 0)::bigint AS year, COALESCE(SUM(n) FILTER (WHERE day = (now() AT TIME ZONE 'utc')::date), 0)::bigint AS today
         FROM onshape_calls WHERE user_id = $1 AND account = $2 AND day > (now() AT TIME ZONE 'utc')::date - 365")
        .bind(user_id).bind(account).fetch_one(&state.pool).await?;
    Ok((r.get("year"), r.get("today")))
}

async fn account_json(state: &AppState, user_id: i64) -> AppResult<Value> {
    let Some(a) = account(state, user_id).await? else { return Ok(Value::Null) };
    let (year, today) = used(state, user_id, &count_key(&a.kind, &a.account)).await?;
    Ok(json!({
        "kind": a.kind, "name": a.name, "baseUrl": a.base, "allowance": a.allowance, "usedYear": year, "usedToday": today,
        "connectedAt": a.connected_at.to_rfc3339(), "problem": a.problem,
    }))
}

async fn me_json(state: &AppState, user_id: i64) -> AppResult<Json<Value>> {
    Ok(Json(json!({ "oauth": oauth_app().is_some(), "account": account_json(state, user_id).await? })))
}

async fn my_account(State(state): State<AppState>, AuthUser(user): AuthUser) -> AppResult<Json<Value>> {
    me_json(&state, user.id).await
}

fn clean_allowance(n: i64) -> AppResult<i32> {
    if (1..=10_000_000).contains(&n) { Ok(n as i32) } else { Err(bad("The number of calls a year is between 1 and 10,000,000.")) }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct KeysBody {
    access_key: String,
    secret_key: String,
    base_url: Option<String>,
    allowance: Option<i64>,
}

fn clean_key(raw: &str, what: &str) -> AppResult<String> {
    let k = raw.trim();
    if k.is_empty() || k.len() > 200 || !k.bytes().all(|b| b.is_ascii_graphic() && b != b':') {
        return Err(bad(format!("The {what} key is not complete. Copy it from Onshape again: letters and digits, without spaces.")));
    }
    Ok(k.to_string())
}

/// `PUT /api/me/onshape/keys`: try the keys (one call), then keep them.
async fn put_keys(State(state): State<AppState>, AuthUser(user): AuthUser, Json(b): Json<KeysBody>) -> AppResult<Json<Value>> {
    let access = clean_key(&b.access_key, "access")?;
    let secret = clean_key(&b.secret_key, "secret")?;
    let base = clean_base(b.base_url.as_deref())?;
    let allowance = b.allowance.map(clean_allowance).transpose()?;
    let plain = format!("{access}:{secret}");
    let header = format!("Basic {}", base64::engine::general_purpose::STANDARD.encode(plain.as_bytes()));
    let (id, name) = who(&base, &header).await?.ok_or_else(|| api(StatusCode::CONFLICT, "onshape_signin",
        "Onshape does not accept these keys. Check that both were copied completely, and that they were made at the address given here."))?;
    keep_account(&state, user.id, "keys", plain.as_bytes(), None, None, &base, &id, &name, allowance).await?;
    count(&state, user.id, &count_key("keys", &id), None).await;
    after_connect(&state, user.id);
    me_json(&state, user.id).await
}

/// Whose credentials these are: (id, name) at Onshape; None when it does not accept them.
async fn who(base: &str, header: &str) -> AppResult<Option<(String, String)>> {
    let base = test_base().unwrap_or(base);
    let r = http().get(format!("{base}/api/v6/users/sessioninfo")).header("authorization", header).header("accept", JSON_TYPE)
        .timeout(Duration::from_secs(30)).send().await.map_err(unreachable)?;
    let status = r.status().as_u16();
    match status {
        200 => {}
        // nobody signed in: an empty answer
        204 | 401 | 403 => return Ok(None),
        402 => return Err(over_limit(header.starts_with("Bearer"))),
        429 => return Err(busy(None)),
        s => return Err(api(StatusCode::SERVICE_UNAVAILABLE, "onshape_error", format!("Onshape answered with error {s}. Try again in a few minutes."))),
    }
    let v: Value = serde_json::from_slice(&limited(r, 1024 * 1024).await?).unwrap_or(Value::Null);
    let id = text(&v, "id").to_string();
    if id.is_empty() {
        return Ok(None);
    }
    let name = match text(&v, "name").trim() {
        "" => format!("{} {}", text(&v, "firstName"), text(&v, "lastName")).trim().to_string(),
        n => n.to_string(),
    };
    Ok(Some((id, name.chars().take(120).collect())))
}

#[allow(clippy::too_many_arguments)]
async fn keep_account(state: &AppState, user_id: i64, kind: &str, secret: &[u8], refresh: Option<&str>, expires: Option<DateTime<Utc>>, base: &str, account: &str, name: &str, allowance: Option<i32>) -> AppResult<()> {
    let sealed = crate::github::seal(state, secret)?;
    let sealed_refresh = refresh.map(|r| crate::github::seal(state, r.as_bytes())).transpose()?;
    sqlx::query(
        "INSERT INTO onshape_accounts (user_id, kind, sealed, sealed_refresh, expires_at, base_url, account, name, allowance)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, COALESCE($9, $10))
         ON CONFLICT (user_id) DO UPDATE SET kind = EXCLUDED.kind, sealed = EXCLUDED.sealed, sealed_refresh = EXCLUDED.sealed_refresh,
            expires_at = EXCLUDED.expires_at, base_url = EXCLUDED.base_url, name = EXCLUDED.name,
            allowance = CASE WHEN $9::int IS NOT NULL THEN $9 WHEN onshape_accounts.account = EXCLUDED.account THEN onshape_accounts.allowance ELSE $10 END,
            account = EXCLUDED.account, connected_at = now(), problem = NULL")
        .bind(user_id).bind(kind).bind(&sealed).bind(&sealed_refresh).bind(expires).bind(base).bind(account).bind(name).bind(allowance).bind(DEFAULT_ALLOWANCE)
        .execute(&state.pool).await?;
    Ok(())
}

/// An account that is back: its links' sign-in trouble is over, and a webhook lost with the old sign-in is made again.
fn after_connect(state: &AppState, user_id: i64) {
    let state = state.clone();
    tokio::spawn(async move {
        let _ = sqlx::query("UPDATE onshape_links SET problem = NULL, problem_code = NULL, failures = 0, retry_at = NULL WHERE owner_id = $1 AND problem_code = 'onshape_signin'")
            .bind(user_id).execute(&state.pool).await;
        let ids: Vec<Uuid> = sqlx::query_scalar("SELECT id FROM onshape_links WHERE owner_id = $1 AND webhook_id IS NULL ORDER BY created_at DESC LIMIT 20")
            .bind(user_id).fetch_all(&state.pool).await.unwrap_or_default();
        for id in ids {
            if let Ok(Some(link)) = link_row(&state, id).await {
                if let Err(e) = register_webhook(&state, &link).await {
                    tracing::info!("onshape: webhook of link {id} not made again: {e}");
                    break;
                }
            }
        }
    });
}

#[derive(Deserialize)]
struct AllowanceBody {
    allowance: i64,
}

async fn set_allowance(State(state): State<AppState>, AuthUser(user): AuthUser, Json(b): Json<AllowanceBody>) -> AppResult<Json<Value>> {
    let n = clean_allowance(b.allowance)?;
    let done = sqlx::query("UPDATE onshape_accounts SET allowance = $2 WHERE user_id = $1").bind(user.id).bind(n).execute(&state.pool).await?.rows_affected();
    if done == 0 {
        return Err(not_connected());
    }
    me_json(&state, user.id).await
}

/// `DELETE /api/me/onshape`: forget the credentials.  The person's links stay, and wait for an account; their
/// webhooks are taken away at Onshape first, because nobody could do it afterwards.
async fn disconnect(State(state): State<AppState>, AuthUser(user): AuthUser) -> AppResult<Json<Value>> {
    let hooks: Vec<(Uuid, String)> = sqlx::query_as("SELECT id, webhook_id FROM onshape_links WHERE owner_id = $1 AND webhook_id IS NOT NULL LIMIT 50")
        .bind(user.id).fetch_all(&state.pool).await?;
    for (id, hook) in hooks {
        let c = Client::new(&state, user.id, Some(id));
        if c.delete(&format!("/api/v6/webhooks/{hook}")).await.is_err() {
            break;
        }
        sqlx::query("UPDATE onshape_links SET webhook_id = NULL, webhook_hash = NULL WHERE id = $1").bind(id).execute(&state.pool).await?;
    }
    sqlx::query("DELETE FROM onshape_accounts WHERE user_id = $1").bind(user.id).execute(&state.pool).await?;
    me_json(&state, user.id).await
}

// ------------------------------------------------------------------ OAuth

fn oauth_app() -> Option<(String, String)> {
    let get = |k: &str| std::env::var(k).ok().map(|v| v.trim().to_string()).filter(|v| !v.is_empty());
    Some((get("ONSHAPE_CLIENT_ID")?, get("ONSHAPE_CLIENT_SECRET")?))
}

fn oauth_url(path: &str) -> String {
    format!("{}{path}", test_base().unwrap_or("https://oauth.onshape.com"))
}

const OAUTH_COOKIE: &str = "kc_onshape_state";
const OAUTH_KIND: &str = "onshape";

/// A connection under way: whose it is, and where the browser goes afterwards.
#[derive(Serialize, Deserialize)]
struct PendingOauth {
    user_id: i64,
    next: String,
    redirect: String,
}

#[derive(Deserialize)]
struct StartQuery {
    next: Option<String>,
}

/// `GET /api/onshape/oauth/start`: on to Onshape's consent page.  The state is random, works once within ten minutes,
/// and only comes back in this browser (a cookie) for this person (checked in the callback).
async fn oauth_start(State(state): State<AppState>, headers: HeaderMap, jar: CookieJar, Query(q): Query<StartQuery>) -> AppResult<Response> {
    let next = auth::sanitize_next(q.next.as_deref());
    let Some(user) = auth::user_from_jar(&state, &jar).await else {
        let back = format!("/api/onshape/oauth/start?next={}", auth::urlencode(&next));
        return Ok(Redirect::to(&format!("/signin?next={}", auth::urlencode(&back))).into_response());
    };
    let Some((client_id, _)) = oauth_app() else {
        return Ok(Redirect::to(&with_query(&next, "onshape_error", "This server has no Onshape sign-in. Connect with API keys instead.")).into_response());
    };
    let redirect = format!("{}/api/onshape/oauth/callback", crate::oauth::origin_of(&state, &headers).trim_end_matches('/'));
    let token = auth::random_token();
    auth::pending_put(&state, OAUTH_KIND, &token, &PendingOauth { user_id: user.id, next, redirect: redirect.clone() }).await?;
    let url = format!("{}?response_type=code&client_id={}&redirect_uri={}&state={}", oauth_url("/oauth/authorize"), auth::urlencode(&client_id), auth::urlencode(&redirect), auth::urlencode(&token));
    let cookie = Cookie::build((OAUTH_COOKIE, token)).path("/api/onshape/oauth").http_only(true).same_site(SameSite::Lax).secure(redirect.starts_with("https://")).build();
    Ok((CookieJar::new().add(cookie), Redirect::to(&url)).into_response())
}

/// A relative address with one more query value.
fn with_query(path: &str, key: &str, value: &str) -> String {
    let (head, frag) = match path.split_once('#') { Some((h, f)) => (h, format!("#{f}")), None => (path, String::new()) };
    format!("{head}{}{key}={}{frag}", if head.contains('?') { '&' } else { '?' }, auth::urlencode(value))
}

#[derive(Deserialize)]
struct CallbackQuery {
    code: Option<String>,
    state: Option<String>,
    error: Option<String>,
}

async fn oauth_callback(State(state): State<AppState>, jar: CookieJar, Query(q): Query<CallbackQuery>) -> AppResult<Response> {
    let token = q.state.unwrap_or_default();
    let ours = !token.is_empty() && jar.get(OAUTH_COOKIE).is_some_and(|c| same_secret(c.value(), &token));
    let pending: Option<PendingOauth> = if ours { auth::pending_take(&state, OAUTH_KIND, &token).await? } else { None };
    let user = auth::user_from_jar(&state, &jar).await;
    let done = CookieJar::new().add(Cookie::build((OAUTH_COOKIE, "")).path("/api/onshape/oauth").max_age(time::Duration::ZERO).build());
    let (Some(p), Some(user)) = (pending, user) else {
        return Err(bad("This Onshape sign-in was started in another window or took too long. Start it again from Junction."));
    };
    if p.user_id != user.id {
        return Err(bad("This Onshape sign-in was started by another Junction account. Start it again from Junction."));
    }
    let to = match finish_oauth(&state, &p, q.code, q.error).await {
        Ok(()) => with_query(&p.next, "onshape", "ok"),
        Err(AppError::Db(e)) => return Err(AppError::Db(e)),
        Err(e) => with_query(&p.next, "onshape_error", &e.to_string()),
    };
    Ok((done, Redirect::to(&to)).into_response())
}

async fn finish_oauth(state: &AppState, p: &PendingOauth, code: Option<String>, error: Option<String>) -> AppResult<()> {
    if let Some(e) = error {
        return Err(bad(if e == "access_denied" { "Onshape was not connected: access was not allowed.".to_string() } else { format!("Onshape did not connect the account ({}).", e.chars().take(80).collect::<String>()) }));
    }
    let code = code.filter(|c| !c.is_empty()).ok_or_else(|| bad("Onshape did not say whether access was allowed. Try again."))?;
    let t = token_request(&[("grant_type", "authorization_code"), ("code", &code), ("redirect_uri", &p.redirect)]).await?
        .ok_or_else(|| api(StatusCode::CONFLICT, "onshape_signin", "Onshape did not accept this sign-in. Try again."))?;
    let (id, name) = who(DEFAULT_BASE, &format!("Bearer {}", t.access)).await?
        .ok_or_else(|| api(StatusCode::CONFLICT, "onshape_signin", "Onshape connected the account but does not say whose it is. Try again."))?;
    keep_account(state, p.user_id, "oauth", t.access.as_bytes(), t.refresh.as_deref(), Some(t.expires), DEFAULT_BASE, &id, &name, None).await?;
    count(state, p.user_id, &count_key("oauth", &id), None).await;
    after_connect(state, p.user_id);
    Ok(())
}

struct Tokens {
    access: String,
    refresh: Option<String>,
    expires: DateTime<Utc>,
}

/// Ask Onshape's token address; None when it refuses the code or the refresh token.
async fn token_request(fields: &[(&str, &str)]) -> AppResult<Option<Tokens>> {
    let (id, secret) = oauth_app().ok_or_else(|| api(StatusCode::CONFLICT, "onshape_signin", "This server has no Onshape sign-in any more. Connect with API keys instead."))?;
    let mut form: Vec<(&str, &str)> = fields.to_vec();
    form.push(("client_id", &id));
    form.push(("client_secret", &secret));
    let r = http().post(oauth_url("/oauth/token")).header("accept", "application/json").form(&form).timeout(Duration::from_secs(20)).send().await.map_err(unreachable)?;
    let status = r.status().as_u16();
    if matches!(status, 400 | 401 | 403) {
        return Ok(None);
    }
    if !(200..300).contains(&status) {
        return Err(api(StatusCode::SERVICE_UNAVAILABLE, "onshape_error", format!("Onshape's sign-in answered with error {status}. Try again in a few minutes.")));
    }
    let v: Value = serde_json::from_slice(&limited(r, 1024 * 1024).await?).unwrap_or(Value::Null);
    let access = text(&v, "access_token").to_string();
    if access.is_empty() {
        return Ok(None);
    }
    let secs = v.get("expires_in").and_then(|e| e.as_i64().or_else(|| e.as_str().and_then(|s| s.parse().ok()))).unwrap_or(3600).clamp(30, 30 * 24 * 3600);
    Ok(Some(Tokens { access, refresh: Some(text(&v, "refresh_token").to_string()).filter(|r| !r.is_empty()), expires: Utc::now() + chrono::Duration::seconds(secs) }))
}

// ------------------------------------------------------------------ the client

fn http() -> &'static reqwest::Client {
    static C: OnceLock<reqwest::Client> = OnceLock::new();
    C.get_or_init(|| {
        let b = reqwest::Client::builder().redirect(reqwest::redirect::Policy::none()).connect_timeout(Duration::from_secs(10)).timeout(TIMEOUT).user_agent("Junction");
        // the stand-in is on this machine
        if test_base().is_some() { b.no_proxy() } else { b }.build().expect("http client")
    })
}

/// The answer's body, refused beyond `max`.
async fn limited(mut r: reqwest::Response, max: usize) -> AppResult<Vec<u8>> {
    let mut out = Vec::new();
    while let Some(chunk) = r.chunk().await.map_err(unreachable)? {
        if out.len() + chunk.len() > max {
            return Err(api(StatusCode::CONFLICT, "onshape_too_large", format!("Onshape's answer is larger than {} MB, more than Junction takes.", max / (1024 * 1024))));
        }
        out.extend_from_slice(&chunk);
    }
    Ok(out)
}

fn unreachable(e: reqwest::Error) -> AppError {
    tracing::info!("onshape: {}", e.without_url());
    api(StatusCode::SERVICE_UNAVAILABLE, "onshape_unreachable", "Onshape did not answer. Try again in a few minutes.")
}

fn not_connected() -> AppError {
    api(StatusCode::CONFLICT, "onshape_signin", "Connect your Onshape account first.")
}

/// Onshape's 402: the year's calls are used up.
fn over_limit(oauth: bool) -> AppError {
    api(StatusCode::CONFLICT, "onshape_limit", if oauth {
        "Onshape says all the API calls of this server's Onshape sign-in are used up for this year. Connect with API keys of your own instead: they count for your own plan."
    } else {
        "Onshape says this account has used all the API calls of its plan for this year. Everything in Junction stays as it is; the link goes on when Onshape allows calls again."
    })
}

fn busy(wait: Option<u64>) -> AppError {
    api(StatusCode::CONFLICT, "onshape_busy", match wait {
        Some(s) if s >= 60 => format!("Onshape asks to wait: too many requests at once. Try again in about {} minutes.", s.div_ceil(60)),
        _ => "Onshape asks to wait: too many requests at once. Try again in a minute.".to_string(),
    })
}

/// Onshape's own words for a failure, when it gives any.
fn reason(body: &[u8]) -> Option<String> {
    let v: Value = serde_json::from_slice(body).ok()?;
    let m = text(&v, "message").trim();
    if m.is_empty() { None } else { Some(m.trim_end_matches('.').chars().filter(|c| !c.is_control()).take(300).collect()) }
}

/// One of Onshape's own addresses, where the sign-in may go.
fn own(url: &reqwest::Url) -> bool {
    if let Some(t) = test_base() {
        return url.as_str().starts_with(&format!("{t}/")) || url.as_str() == t;
    }
    url.scheme() == "https" && url.port().is_none() && url.host_str().is_some_and(onshape_host)
}

async fn count(state: &AppState, user_id: i64, account: &str, link: Option<Uuid>) {
    let r = sqlx::query(
        "INSERT INTO onshape_calls (user_id, account, link_id, day, n) VALUES ($1, $2, $3, (now() AT TIME ZONE 'utc')::date, 1)
         ON CONFLICT (user_id, account, link_id, day) DO UPDATE SET n = onshape_calls.n + 1")
        .bind(user_id).bind(account).bind(link.unwrap_or(Uuid::nil())).execute(&state.pool).await;
    if let Err(e) = r {
        tracing::error!("onshape: a call was not counted: {e}");
    }
}

/// Calls to Onshape as one account, counted for one link.
struct Client<'a> {
    state: &'a AppState,
    user_id: i64,
    link: Option<Uuid>,
    /// The link's project: other people of it use its owner's account only while the owner may edit it too.
    project: Option<Uuid>,
    calls: AtomicU32,
}

struct Credentials {
    header: String,
    base: String,
    /// what its calls are counted under (`count_key`)
    account: String,
    allowance: i32,
    oauth: bool,
    /// the credentials as stored, to tell later whether they are still the same
    sealed: Vec<u8>,
}

impl<'a> Client<'a> {
    fn new(state: &'a AppState, user_id: i64, link: Option<Uuid>) -> Client<'a> {
        Client { state, user_id, link, project: None, calls: AtomicU32::new(0) }
    }

    fn of(state: &'a AppState, link: &Link) -> Client<'a> {
        Client { project: Some(link.project_id), ..Client::new(state, link.owner_id, Some(link.id)) }
    }

    /// Calls counted since this client was made.
    fn calls(&self) -> u32 {
        self.calls.load(Ordering::Relaxed)
    }

    async fn missing_account(&self) -> AppError {
        if self.link.is_none() {
            return not_connected();
        }
        let login: Option<String> = sqlx::query_scalar("SELECT login FROM users WHERE id = $1").bind(self.user_id).fetch_optional(&self.state.pool).await.ok().flatten();
        api(StatusCode::CONFLICT, "onshape_signin", format!("This link uses the Onshape account of {}, which is not connected to Junction any more. They can connect it again, or someone else can link the board.", login.unwrap_or_else(|| "someone who left".into())))
    }

    /// The Authorization header, with an OAuth token that is still good (`refused`: the sealed one Onshape has just
    /// refused, whatever its time says; when somebody has renewed it meanwhile theirs is used).
    async fn credentials(&self, refused: Option<&[u8]>) -> AppResult<Credentials> {
        let row = sqlx::query("SELECT kind, sealed, base_url, account, allowance, expires_at < now() + interval '5 minutes' AS stale FROM onshape_accounts WHERE user_id = $1")
            .bind(self.user_id).fetch_optional(&self.state.pool).await?;
        let Some(row) = row else { return Err(self.missing_account().await) };
        let oauth = row.get::<String, _>("kind") == "oauth";
        let sealed: Vec<u8> = row.get("sealed");
        let secret = if oauth && (refused == Some(&sealed[..]) || row.get::<Option<bool>, _>("stale").unwrap_or(false)) {
            self.refresh(refused).await?
        } else {
            match crate::github::unseal_str(self.state, &sealed) {
                Some(s) => s,
                // sealed under another server key
                None => return Err(self.signed_out().await),
            }
        };
        let header = if oauth { format!("Bearer {secret}") } else { format!("Basic {}", base64::engine::general_purpose::STANDARD.encode(secret.as_bytes())) };
        Ok(Credentials { header, base: test_base().map(str::to_string).unwrap_or_else(|| row.get("base_url")), account: count_key(&row.get::<String, _>("kind"), &row.get::<String, _>("account")), allowance: row.get("allowance"), oauth, sealed })
    }

    /// A new access token.  Every refresh also gives a new refresh token and ends the old one, so only one may run at
    /// a time: the account's row is locked meanwhile, and whoever waited for it takes what the other one got.
    async fn refresh(&self, refused: Option<&[u8]>) -> AppResult<String> {
        let mut tx = self.state.pool.begin().await?;
        let row = sqlx::query("SELECT sealed, sealed_refresh, expires_at < now() + interval '5 minutes' AS stale FROM onshape_accounts WHERE user_id = $1 AND kind = 'oauth' FOR UPDATE")
            .bind(self.user_id).fetch_optional(&mut *tx).await?;
        let Some(row) = row else { return Err(self.missing_account().await) };
        let sealed: Vec<u8> = row.get("sealed");
        let still_good = match refused { Some(old) => old != &sealed[..], None => !row.get::<Option<bool>, _>("stale").unwrap_or(false) };
        if still_good {
            if let Some(t) = crate::github::unseal_str(self.state, &sealed) {
                return Ok(t);
            }
        }
        let refresh = row.get::<Option<Vec<u8>>, _>("sealed_refresh").and_then(|b| crate::github::unseal_str(self.state, &b));
        let got = match &refresh { Some(r) => token_request(&[("grant_type", "refresh_token"), ("refresh_token", r)]).await?, None => None };
        let Some(t) = got else {
            tx.rollback().await?;
            return Err(self.signed_out().await);
        };
        sqlx::query("UPDATE onshape_accounts SET sealed = $2, sealed_refresh = COALESCE($3, sealed_refresh), expires_at = $4, problem = NULL WHERE user_id = $1")
            .bind(self.user_id).bind(crate::github::seal(self.state, t.access.as_bytes())?)
            .bind(t.refresh.as_deref().map(|r| crate::github::seal(self.state, r.as_bytes())).transpose()?).bind(t.expires)
            .execute(&mut *tx).await?;
        tx.commit().await?;
        Ok(t.access)
    }

    /// Onshape does not accept the account's credentials any more: say so on the account too.
    async fn signed_out(&self) -> AppError {
        let text = "Onshape does not accept this account's sign-in any more. Connect it again.";
        let _ = sqlx::query("UPDATE onshape_accounts SET problem = $2 WHERE user_id = $1").bind(self.user_id).bind(text).execute(&self.state.pool).await;
        api(StatusCode::CONFLICT, "onshape_signin", text)
    }

    /// Nothing is sent once the year's calls are used up: a refused call would only hide why.
    async fn within_allowance(&self, c: &Credentials) -> AppResult<()> {
        let (year, _) = used(self.state, self.user_id, &c.account).await?;
        if year >= c.allowance as i64 {
            return Err(api(StatusCode::CONFLICT, "onshape_limit", format!(
                "Junction has used the {} calls a year set for this Onshape account. Raise the number in the Onshape account's settings if your plan has more.", c.allowance)));
        }
        if let (true, Some(most)) = (c.oauth, app_allowance()) {
            let all: i64 = sqlx::query_scalar("SELECT COALESCE(SUM(n), 0)::bigint FROM onshape_calls WHERE account LIKE 'oauth:%' AND day > (now() AT TIME ZONE 'utc')::date - 365").fetch_one(&self.state.pool).await?;
            if all >= most {
                return Err(over_limit(true));
            }
        }
        Ok(())
    }

    /// One request, redirects followed by hand: the sign-in goes to Onshape's own addresses only (files are handed
    /// out from presigned storage addresses, which must not see it).
    async fn send(&self, method: Method, path: &str, body: Option<(&str, &[u8])>, accept: &str, max: usize) -> AppResult<Vec<u8>> {
        if let Some(p) = self.project {
            owner_edits(self.state, self.user_id, p).await?;
        }
        let mut refused: Option<Vec<u8>> = None;
        let mut waited = false;
        // what only reads may be asked twice (evaluating the read-back is a POST)
        let mut again = method == Method::GET || path.contains("/featurescript?");
        loop {
            let c = self.credentials(refused.as_deref()).await?;
            self.within_allowance(&c).await?;
            let mut url = reqwest::Url::parse(&format!("{}{path}", c.base)).map_err(|_| bad("That is not an Onshape address."))?;
            let (mut m, mut b) = (method.clone(), body);
            let mut hops = 0;
            let r = loop {
                let ours = own(&url);
                if !ours && test_base().is_none() {
                    crate::secrets::vet_url(url.as_str()).await?;
                }
                let mut rq = http().request(m.clone(), url.clone()).header("accept", accept);
                if ours {
                    rq = rq.header("authorization", &c.header);
                }
                if let Some((kind, bytes)) = b {
                    rq = rq.header("content-type", kind).body(bytes.to_vec());
                }
                let r = rq.send().await.map_err(unreachable)?;
                let s = r.status().as_u16();
                if ours && (200..400).contains(&s) {
                    self.calls.fetch_add(1, Ordering::Relaxed);
                    count(self.state, self.user_id, &c.account, self.link).await;
                }
                let to = if matches!(s, 301 | 302 | 303 | 307 | 308) { r.headers().get("location").and_then(|l| l.to_str().ok()).and_then(|l| url.join(l).ok()) } else { None };
                let Some(to) = to else { break r };
                hops += 1;
                if hops > MAX_HOPS {
                    return Err(api(StatusCode::SERVICE_UNAVAILABLE, "onshape_error", "Onshape sent the request around in circles. Try again in a few minutes."));
                }
                if matches!(s, 301..=303) && m != Method::GET {
                    m = Method::GET;
                    b = None;
                }
                url = to;
            };
            let s = r.status().as_u16();
            let wait = r.headers().get("retry-after").and_then(|v| v.to_str().ok()).and_then(|v| v.trim().parse::<u64>().ok());
            match s {
                200..=299 => {
                    if c.oauth {
                        let _ = sqlx::query("UPDATE onshape_accounts SET problem = NULL WHERE user_id = $1 AND problem IS NOT NULL").bind(self.user_id).execute(&self.state.pool).await;
                    }
                    return limited(r, max).await;
                }
                401 if c.oauth && refused.is_none() => {
                    refused = Some(c.sealed);
                    continue;
                }
                401 => return Err(self.signed_out().await),
                402 => return Err(over_limit(c.oauth)),
                429 => {
                    let s = wait.unwrap_or(2);
                    if waited || s > MAX_WAIT_S {
                        return Err(busy(wait));
                    }
                    waited = true;
                    tokio::time::sleep(Duration::from_secs(s.max(1))).await;
                    continue;
                }
                408 | 499 | 500..=599 if again => {
                    // Onshape answers so while a document is busy
                    again = false;
                    tokio::time::sleep(Duration::from_secs(wait.unwrap_or(1).clamp(1, 10))).await;
                    continue;
                }
                _ => {}
            }
            let why = reason(&limited(r, 256 * 1024).await.unwrap_or_default());
            return Err(match s {
                403 => api(StatusCode::FORBIDDEN, "onshape_no_access", "The Onshape account may not open or change this document. Its owner in Onshape can share it with that account, with the right to edit. API keys also need the right to read and write documents."),
                404 => api(StatusCode::NOT_FOUND, "onshape_no_access", "Onshape has no such document or tab for this account: it was deleted, or it is not shared with that account."),
                409 => api(StatusCode::CONFLICT, "onshape_conflict", format!("Onshape refused: {}.", why.unwrap_or_else(|| "it is in conflict with what is there".into()))),
                408 | 499 | 500..=599 => api(StatusCode::SERVICE_UNAVAILABLE, "onshape_unreachable", format!("Onshape has a problem of its own (error {s}). Try again in a few minutes.")),
                _ => api(StatusCode::SERVICE_UNAVAILABLE, "onshape_error", match why { Some(w) => format!("Onshape refused (error {s}): {w}."), None => format!("Onshape refused with error {s}.") }),
            });
        }
    }

    async fn json(&self, method: Method, path: &str, body: Option<&Value>) -> AppResult<Value> {
        let bytes = body.map(|b| serde_json::to_vec(b).unwrap_or_default());
        let out = self.send(method, path, bytes.as_deref().map(|b| (JSON_TYPE, b)), JSON_TYPE, MAX_JSON).await?;
        // a delete answers with nothing, or with something that is not JSON
        Ok(serde_json::from_slice(&out).unwrap_or(Value::Null))
    }

    async fn get(&self, path: &str) -> AppResult<Value> {
        self.json(Method::GET, path, None).await
    }

    async fn post(&self, path: &str, body: &Value) -> AppResult<Value> {
        self.json(Method::POST, path, Some(body)).await
    }

    async fn delete(&self, path: &str) -> AppResult<Value> {
        self.json(Method::DELETE, path, None).await
    }

    /// Upload a file into a tab: a new one (`path` ends with the workspace) or the one the path names.
    async fn upload(&self, path: &str, name: &str, data: &[u8]) -> AppResult<Value> {
        let (kind, body) = multipart(name, data);
        let out = self.send(Method::POST, path, Some((&kind, &body)), JSON_TYPE, MAX_JSON).await?;
        Ok(serde_json::from_slice(&out).unwrap_or(Value::Null))
    }
}

/// A multipart form with the file and the fields Onshape's file tabs take.
fn multipart(name: &str, data: &[u8]) -> (String, Vec<u8>) {
    let boundary = format!("junction-{}", Uuid::new_v4().simple());
    let safe: String = name.chars().map(|c| if c == '"' || c == '\\' || c.is_control() { '_' } else { c }).collect();
    let mut out = Vec::with_capacity(data.len() + 1024);
    for (field, value) in [("encodedFilename", safe.as_str()), ("storeInDocument", "true")] {
        out.extend_from_slice(format!("--{boundary}\r\nContent-Disposition: form-data; name=\"{field}\"\r\n\r\n{value}\r\n").as_bytes());
    }
    out.extend_from_slice(format!("--{boundary}\r\nContent-Disposition: form-data; name=\"file\"; filename=\"{safe}\"\r\nContent-Type: application/json\r\n\r\n").as_bytes());
    out.extend_from_slice(data);
    out.extend_from_slice(format!("\r\n--{boundary}--\r\n").as_bytes());
    (format!("multipart/form-data; boundary={boundary}"), out)
}

// ------------------------------------------------------------------ links

/// A board's link, as stored.
#[derive(Clone)]
pub(crate) struct Link {
    pub(crate) id: Uuid,
    pub(crate) project_id: Uuid,
    pub(crate) doc_id: Uuid,
    pub(crate) owner_id: i64,
    pub(crate) owner_login: String,
    pub(crate) owner_name: Option<String>,
    pub(crate) name: String,
    pub(crate) base_url: String,
    pub(crate) document_id: String,
    pub(crate) workspace_id: String,
    pub(crate) data_tab: String,
    pub(crate) feature_tab: String,
    pub(crate) studio_tab: String,
    fs_hash: String,
    auto: bool,
    parts: String,
    min_height: f64,
    daily_cap: i32,
    rev: i64,
    synced_seq: i64,
    sent_at: Option<DateTime<Utc>>,
    checked_at: Option<DateTime<Utc>>,
    changed_at: Option<DateTime<Utc>>,
    echo_at: Option<DateTime<Utc>>,
    webhook_id: Option<String>,
    waiting: Option<String>,
    problem: Option<String>,
    problem_code: Option<String>,
    failures: i32,
}

const LINK_SELECT: &str = "SELECT l.id, l.project_id, l.doc_id, l.owner_id, u.login AS owner_login, u.name AS owner_name, l.name, l.base_url, l.document_id, l.workspace_id,
    l.data_tab, l.feature_tab, l.studio_tab, l.fs_hash, l.auto, l.parts, l.min_height, l.daily_cap, l.rev, l.synced_seq, l.sent_at, l.checked_at, l.changed_at, l.echo_at,
    l.webhook_id, l.waiting, l.problem, l.problem_code, l.failures FROM onshape_links l JOIN users u ON u.id = l.owner_id";

fn link_of(r: &sqlx::postgres::PgRow) -> Link {
    Link {
        id: r.get("id"), project_id: r.get("project_id"), doc_id: r.get("doc_id"), owner_id: r.get("owner_id"), owner_login: r.get("owner_login"), owner_name: r.get("owner_name"),
        name: r.get("name"), base_url: r.get("base_url"), document_id: r.get("document_id"), workspace_id: r.get("workspace_id"), data_tab: r.get("data_tab"),
        feature_tab: r.get("feature_tab"), studio_tab: r.get("studio_tab"), fs_hash: r.get("fs_hash"), auto: r.get("auto"), parts: r.get("parts"), min_height: r.get("min_height"),
        daily_cap: r.get("daily_cap"), rev: r.get("rev"), synced_seq: r.get("synced_seq"), sent_at: r.get("sent_at"), checked_at: r.get("checked_at"), changed_at: r.get("changed_at"),
        echo_at: r.get("echo_at"), webhook_id: r.get("webhook_id"), waiting: r.get("waiting"), problem: r.get("problem"), problem_code: r.get("problem_code"), failures: r.get("failures"),
    }
}

async fn link_row(state: &AppState, id: Uuid) -> AppResult<Option<Link>> {
    let r = sqlx::query(&format!("{LINK_SELECT} WHERE l.id = $1")).bind(id).fetch_optional(&state.pool).await?;
    Ok(r.as_ref().map(link_of))
}

async fn viewer(state: &AppState, user_id: i64, project: Uuid) -> AppResult<String> {
    persist::effective_role(&state.pool, user_id, project).await?.ok_or(AppError::NotFound)
}

async fn editor(state: &AppState, user_id: i64, project: Uuid) -> AppResult<()> {
    if viewer(state, user_id, project).await? == "editor" {
        Ok(())
    } else {
        Err(api(StatusCode::FORBIDDEN, "edit_denied", "Only an editor of the project can do that."))
    }
}

/// A link's owner still edits the project: whoever left it does not lend their Onshape account to those who stayed.
async fn owner_edits(state: &AppState, owner: i64, project: Uuid) -> AppResult<()> {
    if persist::effective_role(&state.pool, owner, project).await?.as_deref() == Some("editor") {
        return Ok(());
    }
    let login: Option<String> = sqlx::query_scalar("SELECT login FROM users WHERE id = $1").bind(owner).fetch_optional(&state.pool).await?;
    Err(api(StatusCode::CONFLICT, "onshape_signin", format!("This link uses the Onshape account of {}, who can no longer edit this project. Someone who manages the project can remove the link; then link the board again.", login.unwrap_or_else(|| "someone who left".into()))))
}

/// The link of an address in the REST interface, for somebody who may see the project (`edit`: change it).  One that
/// belongs to another project is not there.
pub(crate) async fn link_for(state: &AppState, user_id: i64, project: Uuid, link: Uuid, edit: bool) -> AppResult<Link> {
    if edit { editor(state, user_id, project).await? } else { viewer(state, user_id, project).await?; }
    link_row(state, link).await?.filter(|l| l.project_id == project).ok_or(AppError::NotFound)
}

/// One counted call to Onshape as the link's owner (`path` starts with /api/).
pub(crate) async fn call(state: &AppState, link: &Link, method: Method, path: &str, body: Option<Value>) -> AppResult<Value> {
    let c = Client::of(state, link);
    noted(state, link, c.json(method, path, body.as_ref()).await).await
}

/// A file from Onshape, at most `max` bytes of it.
pub(crate) async fn download(state: &AppState, link: &Link, path: &str, max: usize) -> AppResult<Vec<u8>> {
    let c = Client::of(state, link);
    noted(state, link, c.send(Method::GET, path, None, "*/*", max).await).await
}

/// What `onshape/readback.fs` says of a Part Studio of the link's document (section 3 of the contract).
pub(crate) async fn read_studio(state: &AppState, link: &Link, element: &str) -> AppResult<Value> {
    if !is_id(element) {
        return Err(bad("That is not a tab of an Onshape document."));
    }
    let c = Client::of(state, link);
    noted(state, link, evaluate(&c, link, element).await).await.map(|(v, _)| v)
}

/// Keep a failure of Onshape's side on the link, where people and the automatic sync see it; an answer ends the trouble
/// it disproves.
async fn noted<T>(state: &AppState, link: &Link, r: AppResult<T>) -> AppResult<T> {
    match &r {
        Err(AppError::Api(status, code, msg)) if code.starts_with("onshape_") && *code != "onshape_busy" => {
            let code = if *code == "onshape_no_access" && *status == StatusCode::NOT_FOUND { "deleted" } else { code };
            set_problem(state, link.id, Some((code, msg))).await;
        }
        Ok(_) if matches!(link.problem_code.as_deref(), Some("onshape_unreachable" | "onshape_error" | "onshape_limit" | "onshape_signin")) => set_problem(state, link.id, None).await,
        _ => {}
    }
    r
}

async fn set_problem(state: &AppState, link: Uuid, problem: Option<(&str, &str)>) {
    let r = sqlx::query("UPDATE onshape_links SET problem = $2, problem_code = $3 WHERE id = $1 AND (problem IS DISTINCT FROM $2 OR problem_code IS DISTINCT FROM $3)")
        .bind(link).bind(problem.map(|p| p.1)).bind(problem.map(|p| p.0)).execute(&state.pool).await;
    if let Err(e) = r {
        tracing::error!("onshape: a problem of link {link} was not kept: {e}");
    }
}

/// How the board stands to its last sync: its newest edit number, and since when a change that matters to the
/// mechanical side waits (None: nothing does).
struct Edits {
    head: i64,
    since: Option<DateTime<Utc>>,
}

async fn edits_after(state: &AppState, doc: Uuid, synced: i64) -> AppResult<Edits> {
    let head = persist::head_seq(&state.pool, doc).await?;
    if head <= synced {
        return Ok(Edits { head, since: None });
    }
    let r = sqlx::query(
        "SELECT count(*) AS n, max(o.created_at) AS last, max(o.created_at) FILTER (WHERE EXISTS (
             SELECT 1 FROM jsonb_array_elements(CASE jsonb_typeof(o.changes) WHEN 'array' THEN o.changes ELSE '[{}]'::jsonb END) c
             WHERE NOT (COALESCE(c->>'typeName', '') = ANY($3)))) AS relevant
         FROM ops o WHERE o.doc_id = $1 AND o.seq > $2")
        .bind(doc).bind(synced).bind(NOT_MECHANICAL.map(str::to_string).to_vec()).fetch_one(&state.pool).await?;
    // edits that are no longer in the journal, or a restore that put a whole file in: what changed cannot be told
    let since = if r.get::<i64, _>("n") < head - synced { Some(r.get::<Option<DateTime<Utc>>, _>("last").unwrap_or_default()) } else { r.get("relevant") };
    Ok(Edits { head, since })
}

/// Calls of one link: (today, all of them).
async fn link_calls(state: &AppState, link: Uuid) -> AppResult<(i64, i64)> {
    let r = sqlx::query("SELECT COALESCE(SUM(n) FILTER (WHERE day = (now() AT TIME ZONE 'utc')::date), 0)::bigint AS today, COALESCE(SUM(n), 0)::bigint AS total FROM onshape_calls WHERE link_id = $1")
        .bind(link).fetch_one(&state.pool).await?;
    Ok((r.get("today"), r.get("total")))
}

/// Whether what an automatic sync normally needs still fits into the link's daily number.
fn fits(today: i64, cap: i64) -> bool {
    today + SYNC_CALLS.min(cap.max(1)) <= cap
}

impl Link {
    /// Onshape reported a change since the board was last looked at there: somebody's, or (`echo_at`) most likely our own.
    fn changed(&self) -> Option<DateTime<Utc>> {
        self.changed_at.max(self.echo_at).filter(|t| self.checked_at.is_none_or(|c| *t > c))
    }

    fn url(&self) -> String {
        format!("{}/documents/{}/w/{}/e/{}", self.base_url, self.document_id, self.workspace_id, self.studio_tab)
    }
}

async fn link_json(state: &AppState, l: &Link, viewer: i64) -> AppResult<Value> {
    let (today, total) = link_calls(state, l.id).await?;
    let unsent = edits_after(state, l.doc_id, l.synced_seq).await?.since.is_some();
    // the second look after our own write is nothing a person waits for
    let theirs = l.changed_at.is_some_and(|t| l.checked_at.is_none_or(|c| t > c));
    let waiting = if l.problem.is_some() {
        Some("trouble")
    } else if l.waiting.is_some() {
        Some("review")
    } else if (unsent || theirs) && l.auto && !fits(today, l.daily_cap as i64) {
        Some("cap")
    } else if unsent {
        Some("send")
    } else {
        None
    };
    let at = |t: Option<DateTime<Utc>>| t.map(|t| t.to_rfc3339());
    Ok(json!({
        "id": l.id, "docId": l.doc_id, "name": l.name, "url": l.url(), "documentId": l.document_id, "workspaceId": l.workspace_id,
        "dataTab": l.data_tab, "featureTab": l.feature_tab, "studioTab": l.studio_tab,
        "owner": { "login": l.owner_login, "name": l.owner_name.clone().filter(|n| !n.trim().is_empty()).unwrap_or_else(|| l.owner_login.clone()), "me": l.owner_id == viewer },
        "auto": l.auto, "parts": l.parts, "minHeight": l.min_height, "dailyCap": l.daily_cap,
        "sentAt": at(l.sent_at), "checkedAt": at(l.checked_at), "changedInOnshapeAt": at(l.changed_at),
        "waiting": waiting, "problem": l.problem, "problemCode": l.problem_code,
        "callsToday": today, "callsTotal": total, "webhook": l.webhook_id.is_some(),
    }))
}

async fn link_answer(state: &AppState, id: Uuid, viewer: i64) -> AppResult<Json<Value>> {
    let l = link_row(state, id).await?.ok_or(AppError::NotFound)?;
    Ok(Json(json!({ "link": link_json(state, &l, viewer).await? })))
}

#[derive(Deserialize)]
struct DocQuery {
    doc: Option<Uuid>,
}

/// `GET /api/projects/{id}/onshape?doc=`: the board's link (without `doc` the project's first), and the person's own account.
async fn project_link(State(state): State<AppState>, AuthUser(user): AuthUser, Path(id): Path<Uuid>, Query(q): Query<DocQuery>) -> AppResult<Json<Value>> {
    viewer(&state, user.id, id).await?;
    let r = sqlx::query(&format!("{LINK_SELECT} WHERE l.project_id = $1 AND ($2::uuid IS NULL OR l.doc_id = $2) ORDER BY l.created_at LIMIT 1"))
        .bind(id).bind(q.doc).fetch_optional(&state.pool).await?;
    let link = match r.as_ref().map(link_of) { Some(l) => link_json(&state, &l, user.id).await?, None => Value::Null };
    Ok(Json(json!({ "link": link, "account": account_json(&state, user.id).await?, "oauth": oauth_app().is_some() })))
}

// ------------------------------------------------------------------ making a link

#[derive(Deserialize)]
struct Target {
    new: Option<NewDocument>,
    url: Option<String>,
}

#[derive(Deserialize, Default)]
struct NewDocument {
    #[serde(default)]
    public: bool,
}

#[derive(Deserialize, Default, Clone)]
#[serde(rename_all = "camelCase")]
struct Options {
    auto: Option<bool>,
    parts: Option<String>,
    min_height: Option<f64>,
    daily_cap: Option<i64>,
}

impl Options {
    fn check(&self) -> AppResult<()> {
        if self.parts.as_deref().is_some_and(|p| !matches!(p, "all" | "tall" | "none")) {
            return Err(bad("parts is all, tall or none."));
        }
        if self.min_height.is_some_and(|h| !(0.0..=1000.0).contains(&h)) {
            return Err(bad("The height is between 0 and 1000 mm."));
        }
        if self.daily_cap.is_some_and(|c| !(0..=100_000).contains(&c)) {
            return Err(bad("The number of calls a day is between 0 and 100,000."));
        }
        Ok(())
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct MakeBody {
    doc_id: Uuid,
    name: String,
    target: Target,
    data: String,
    state: Value,
    /// Parts went out with an estimated height because their 3D models had not been read yet.
    #[serde(default)]
    rough: bool,
    #[serde(default)]
    options: Options,
}

/// The JSON tab's text is what `junction.fs` reads; anything else would only fail in Onshape.
fn check_data(text: &str) -> AppResult<()> {
    if text.len() > MAX_DATA {
        return Err(bad("The board's data is larger than Onshape takes."));
    }
    let v: Value = serde_json::from_str(text).map_err(|e| bad(format!("The board's data is not JSON: {e}")))?;
    if text_starts(&v, "format", "junction-board/") { Ok(()) } else { Err(bad("The board's data has no junction-board format.")) }
}

fn text_starts(v: &Value, key: &str, with: &str) -> bool {
    v.get(key).and_then(Value::as_str).is_some_and(|s| s.starts_with(with))
}

/// What a link under construction has made in Onshape, to be taken away again when a later step fails.
#[derive(Default)]
struct Made {
    document: Option<String>,
    elements: Vec<String>,
}

/// Boards being linked right now on this server: a second press must not make a second document.
fn making() -> &'static Mutex<HashSet<Uuid>> {
    static M: OnceLock<Mutex<HashSet<Uuid>>> = OnceLock::new();
    M.get_or_init(|| Mutex::new(HashSet::new()))
}

struct Making(Uuid);
impl Drop for Making {
    fn drop(&mut self) {
        making().lock().unwrap().remove(&self.0);
    }
}

/// `POST /api/projects/{id}/onshape/link`.  Runs as a task of its own: a browser that goes away half-way must not leave
/// half a link in Onshape.
async fn make_link(State(state): State<AppState>, AuthUser(user): AuthUser, Path(id): Path<Uuid>, Json(b): Json<MakeBody>) -> AppResult<Json<Value>> {
    editor(&state, user.id, id).await?;
    b.options.check()?;
    check_data(&b.data)?;
    if !b.state.is_object() {
        return Err(bad("state is the sync's own record, an object."));
    }
    let doc = persist::get_document(&state.pool, b.doc_id).await?.filter(|d| d.project_id == id).ok_or(AppError::NotFound)?;
    if doc.doc_type != "kicad_pcb" {
        return Err(bad("Only a board can be linked to Onshape."));
    }
    if account(&state, user.id).await?.is_none() {
        return Err(not_connected());
    }
    if !making().lock().unwrap().insert(b.doc_id) {
        return Err(api(StatusCode::CONFLICT, "onshape_busy", "This board is being linked to Onshape right now."));
    }
    let guard = Making(b.doc_id);
    let taken: Option<Uuid> = sqlx::query_scalar("SELECT id FROM onshape_links WHERE doc_id = $1").bind(b.doc_id).fetch_optional(&state.pool).await?;
    if taken.is_some() {
        return Err(linked_already());
    }
    let task = tokio::spawn(async move {
        let _guard = guard;
        build_link(&state, &user, id, b).await
    });
    task.await.map_err(|e| anyhow::anyhow!("making an Onshape link stopped: {e}"))?
}

fn linked_already() -> AppError {
    api(StatusCode::CONFLICT, "onshape_linked", "This board is already linked to an Onshape document. Remove that link first.")
}

/// A failed step of making a link, said with what was being done; the code stays.
fn at_step(what: &str, e: AppError) -> AppError {
    match e {
        AppError::Api(status, code, msg) => AppError::Api(status, code, format!("{what} did not work. {msg}")),
        AppError::BadRequest(msg) => AppError::BadRequest(format!("{what} did not work. {msg}")),
        e => e,
    }
}

async fn build_link(state: &AppState, user: &User, project: Uuid, b: MakeBody) -> AppResult<Json<Value>> {
    let id = Uuid::new_v4();
    let c = Client::new(state, user.id, Some(id));
    let mut made = Made::default();
    match build_steps(state, user, project, &b, id, &c, &mut made).await {
        Ok(link) => {
            // without it the link works by hand, and still sends by itself: no reason to give up what was made
            if let Err(e) = register_webhook(state, &link).await {
                tracing::info!("onshape: link {id} has no webhook: {e}");
            }
            if let Some(team) = crate::teams::team_of_project(&state.pool, project).await? {
                crate::teams::audit(&state.pool, team, Some(user.id), "onshape.link", &link.name, json!({ "project": project, "document": link.document_id })).await;
            }
            link_answer(state, id, user.id).await
        }
        Err(e) => {
            undo_making(&c, &made).await;
            Err(e)
        }
    }
}

async fn undo_making(c: &Client<'_>, made: &Made) {
    let mut gone = Vec::new();
    match &made.document {
        // the document is ours alone: it goes as a whole
        Some(d) => gone.push(format!("/api/v6/documents/{d}")),
        None => gone.extend(made.elements.iter().rev().cloned()),
    }
    for path in gone {
        if let Err(e) = c.delete(&path).await {
            tracing::warn!("onshape: {path} of a link that was not made is still there: {e}");
        }
    }
}

#[allow(clippy::too_many_arguments)]
async fn build_steps(state: &AppState, user: &User, project: Uuid, b: &MakeBody, id: Uuid, c: &Client<'_>, made: &mut Made) -> AppResult<Link> {
    let name = clean_name(&b.name)?;
    // `data` was made from the board as it is now; what is edited while the link is being made counts as changed since
    let head = persist::head_seq(&state.pool, b.doc_id).await?;
    let acc = account(state, user.id).await?.ok_or_else(not_connected)?;
    let (base, d, w) = match (&b.target.new, &b.target.url) {
        (_, Some(url)) if !url.trim().is_empty() => {
            let (base, d, w) = parse_address(url)?;
            let w = check_document(c, &d, w, &acc.name).await?;
            (base, d, w)
        }
        (Some(new), _) => {
            let v = c.post("/api/v6/documents", &json!({ "name": name, "isPublic": new.public, "description": "The board of a Junction project, kept up to date by Junction." })).await
                .map_err(|e| match e {
                    AppError::Api(_, "onshape_conflict", _) if !new.public => api(StatusCode::CONFLICT, "onshape_public_only",
                        "This Onshape plan only makes public documents: anyone on Onshape can find and copy them. Make the document public, or link one you already have."),
                    e => at_step("Making the document in Onshape", e),
                })?;
            let d = text(&v, "id").to_string();
            let w = v.get("defaultWorkspace").map(|w| text(w, "id").to_string()).unwrap_or_default();
            if is_id(&d) {
                made.document = Some(d.clone());
            }
            if !is_id(&d) || !is_id(&w) {
                return Err(api(StatusCode::SERVICE_UNAVAILABLE, "onshape_error", "Onshape made a document but does not say which. Try again in a few minutes."));
            }
            (test_base().map(str::to_string).unwrap_or(acc.base), d, w)
        }
        _ => return Err(bad("target is { new: { public } } or { url }.")),
    };
    let tab = |v: &Value, what: &str| -> AppResult<String> {
        let e = text(v, "id").to_string();
        if is_id(&e) { Ok(e) } else { Err(api(StatusCode::SERVICE_UNAVAILABLE, "onshape_error", format!("{what} did not work. Onshape gave no tab for it. Try again in a few minutes."))) }
    };
    let element = |e: &str| format!("/api/v6/elements/d/{d}/w/{w}/e/{e}");

    let step = "Putting the board's data into Onshape";
    let v = c.upload(&format!("/api/v6/blobelements/d/{d}/w/{w}"), &data_name(&name), b.data.as_bytes()).await.map_err(|e| at_step(step, e))?;
    let data_tab = tab(&v, step)?;
    made.elements.push(element(&data_tab));
    let data_mv = match text(&v, "microversionId") {
        "" => microversion(c, &d, &w, &data_tab).await.map_err(|e| at_step(step, e))?,
        mv => mv.to_string(),
    };

    let step = "Making the Junction feature in Onshape";
    let v = c.post(&format!("/api/v6/featurestudios/d/{d}/w/{w}"), &json!({ "name": FEATURES_TAB })).await.map_err(|e| at_step(step, e))?;
    let feature_tab = tab(&v, step)?;
    made.elements.push(element(&feature_tab));
    write_features(c, &d, &w, &feature_tab, &data_tab, &data_mv).await.map_err(|e| at_step(step, e))?;
    let specs = c.get(&format!("/api/v6/featurestudios/d/{d}/w/{w}/e/{feature_tab}/featurespecs")).await.map_err(|e| at_step(step, e))?;
    let spec = board_spec(&specs).ok_or_else(|| api(StatusCode::SERVICE_UNAVAILABLE, "onshape_error", format!("{step} did not work. Onshape could not read it{}.", notices(&specs).first().map(|n| format!(": {n}")).unwrap_or_default())))?;

    let step = "Making the Part Studio in Onshape";
    let v = c.post(&format!("/api/v9/partstudios/d/{d}/w/{w}"), &json!({ "name": name })).await.map_err(|e| at_step(step, e))?;
    let studio_tab = tab(&v, step)?;
    made.elements.push(element(&studio_tab));

    let step = "Building the board in Onshape";
    let call = json!({ "btType": "BTFeatureDefinitionCall-1406", "feature": {
        "btType": "BTMFeature-134", "featureType": FEATURE_TYPE, "namespace": namespace(spec, &feature_tab), "name": "Junction board", "suppressed": false, "parameters": parameters(spec),
    } });
    let v = c.post(&format!("/api/v9/partstudios/d/{d}/w/{w}/e/{studio_tab}/features"), &call).await.map_err(|e| at_step(step, e))?;
    let feature_id = v.get("feature").map(|f| text(inner(f), "featureId").to_string()).unwrap_or_default();
    let status = v.get("featureState").map(|f| text(inner(f), "featureStatus").to_string()).unwrap_or_default();

    sqlx::query(
        "INSERT INTO onshape_links (id, project_id, doc_id, owner_id, name, base_url, document_id, workspace_id, data_tab, feature_tab, studio_tab, feature_id, fs_hash,
            auto, parts, min_height, daily_cap, state, synced_seq, sent_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, COALESCE($14, true), COALESCE($15, 'all'), COALESCE($16, 0), COALESCE($17, 40), $18, $19, now())")
        .bind(id).bind(project).bind(b.doc_id).bind(user.id).bind(&name).bind(&base).bind(&d).bind(&w).bind(&data_tab).bind(&feature_tab).bind(&studio_tab)
        .bind(&feature_id).bind(features_hash()).bind(b.options.auto).bind(b.options.parts.as_deref()).bind(b.options.min_height).bind(b.options.daily_cap.map(|c| c as i32))
        .bind(&b.state).bind(synced_to(head, 0, b.rough, false)).execute(&state.pool).await
        .map_err(|e| if e.as_database_error().is_some_and(|d| d.is_unique_violation()) { linked_already() } else { e.into() })?;
    let link = link_row(state, id).await?.ok_or(AppError::NotFound)?;
    if status == "ERROR" {
        // the board did not come out: the reason is in the read-back (one more call), and the link would be no use
        let why = match evaluate(c, &link, &studio_tab).await {
            Ok((read, notes)) => problem_of(&read).map(|p| p.1).or_else(|| notes.first().cloned()),
            Err(_) => None,
        };
        sqlx::query("DELETE FROM onshape_links WHERE id = $1").bind(id).execute(&state.pool).await?;
        return Err(api(StatusCode::CONFLICT, "onshape_feature", format!("{step} did not work. {}", why.unwrap_or_else(|| "Onshape reports an error in the Junction feature.".into()))));
    }
    Ok(link)
}

fn data_name(board: &str) -> String {
    // the ending is what makes Onshape offer the file as jsonData
    format!("{} data.json", board.replace(['/', '\\'], "-"))
}

/// A document the person pasted: open to this account, with the right to edit; its workspace when the address has none.
async fn check_document(c: &Client<'_>, d: &str, w: Option<String>, account: &str) -> AppResult<String> {
    let v = c.get(&format!("/api/v6/documents/{d}")).await.map_err(|e| match e {
        AppError::Api(s, "onshape_no_access", _) => api(s, "onshape_no_access", format!("The Onshape account {account} cannot open that document. Share it with that account in Onshape, with the right to edit, or paste the address of one of its own.")),
        e => e,
    })?;
    let may = v.get("permissionSet").and_then(Value::as_array).map(|p| p.iter().any(|x| matches!(x.as_str(), Some("WRITE" | "OWNER" | "FULL"))));
    let may = may.or_else(|| v.get("permission").and_then(Value::as_str).map(|p| matches!(p, "WRITE" | "OWNER" | "FULL")));
    if may == Some(false) {
        return Err(api(StatusCode::FORBIDDEN, "onshape_no_access", format!("The Onshape account {account} can look at that document but not change it. Share it with that account with the right to edit, or paste the address of one of its own.")));
    }
    let own = v.get("defaultWorkspace").map(|w| text(w, "id").to_string()).filter(|w| is_id(w));
    w.or(own).ok_or_else(|| bad("Open the document in Onshape and copy its address from the browser: it then also names the workspace."))
}

/// The element microversion a tab is at now.
async fn microversion(c: &Client<'_>, d: &str, w: &str, e: &str) -> AppResult<String> {
    let v = c.get(&format!("/api/v6/documents/d/{d}/w/{w}/elements?elementId={e}")).await?;
    v.as_array().into_iter().flatten().find(|x| text(x, "id") == e).map(|x| text(x, "microversionId").to_string()).filter(|m| !m.is_empty())
        .ok_or_else(|| api(StatusCode::NOT_FOUND, "onshape_no_access", "The board's data tab is gone from the Onshape document."))
}

/// The FeatureScript version a new Feature Studio starts with: `FeatureScript 2796;`.
fn std_version(contents: &str) -> Option<String> {
    let at = contents.find("FeatureScript")? + "FeatureScript".len();
    let n: String = contents[at..].trim_start().chars().take_while(char::is_ascii_digit).collect();
    if n.is_empty() { None } else { Some(n) }
}

fn fill(template: &str, std: &str, data_tab: &str, data_mv: &str) -> String {
    template.replace("{{STD}}", std).replace("{{DATA_EID}}", data_tab).replace("{{DATA_MV}}", data_mv)
}

fn features_hash() -> &'static str {
    static H: OnceLock<String> = OnceLock::new();
    H.get_or_init(|| hash_of(FEATURES))
}

/// The Feature Studio's text, as this server has it, importing the data tab at `data_mv` (two calls).
async fn write_features(c: &Client<'_>, d: &str, w: &str, e: &str, data_tab: &str, data_mv: &str) -> AppResult<()> {
    let path = format!("/api/v6/featurestudios/d/{d}/w/{w}/e/{e}");
    let now = c.get(&path).await?;
    let std = std_version(text(&now, "contents")).ok_or_else(|| api(StatusCode::SERVICE_UNAVAILABLE, "onshape_error", "Onshape gave no FeatureScript version for the Feature Studio."))?;
    let contents = fill(FEATURES, &std, data_tab, data_mv);
    if text(&now, "contents") == contents {
        return Ok(());
    }
    let mut body = json!({ "contents": contents, "rejectMicroversionSkew": false });
    for k in ["serializationVersion", "sourceMicroversion"] {
        if let Some(v) = now.get(k).filter(|v| !v.is_null()) {
            body[k] = v.clone();
        }
    }
    c.post(&path, &body).await?;
    Ok(())
}

/// The board feature among a Feature Studio's specs.
fn board_spec(specs: &Value) -> Option<&Value> {
    let list = specs.get("featureSpecs").or_else(|| specs.get("specs")).unwrap_or(specs).as_array()?;
    list.iter().map(inner).find(|s| text(s, "featureType") == FEATURE_TYPE)
}

fn namespace(spec: &Value, feature_tab: &str) -> String {
    match text(spec, "namespace") {
        "" => format!("e{feature_tab}::m{}", text(spec, "sourceMicroversionId")),
        n => n.to_string(),
    }
}

/// An object of Onshape's with its type: newer answers have it in the object (`btType`), older ones around it.
fn typed(v: &Value) -> (String, Value) {
    let i = inner(v);
    match (text(i, "btType"), text(v, "typeName")) {
        ("", "") => (String::new(), i.clone()),
        ("", name) => {
            let kind = match v.get("type").and_then(Value::as_i64) { Some(n) => format!("{name}-{n}"), None => name.to_string() };
            let mut o = i.clone();
            o["btType"] = json!(kind);
            (kind, o)
        }
        (kind, _) => (kind.to_string(), i.clone()),
    }
}

/// Every parameter of the feature at its default: one left out is not filled in by Onshape, it fails the feature.
fn parameters(spec: &Value) -> Vec<Value> {
    let mut out: Vec<Value> = Vec::new();
    for (kind, p) in spec.get("parameters").and_then(Value::as_array).into_iter().flatten().map(typed) {
        let id = text(&p, "parameterId");
        if id.is_empty() {
            continue;
        }
        let given = p.get("defaultValue").filter(|d| d.is_object()).map(typed).filter(|(k, _)| k.contains("BTMParameter"));
        let mut v = match given {
            Some((_, d)) => d,
            None if kind.contains("Quantity") => json!({ "btType": "BTMParameterQuantity-147", "expression": "0 mm" }),
            None if kind.contains("Boolean") => json!({ "btType": "BTMParameterBoolean-144", "value": p.get("defaultValue").and_then(Value::as_bool).unwrap_or(false) }),
            None if kind.contains("Enum") => json!({ "btType": "BTMParameterEnum-145", "enumName": text(&p, "enumName"), "value": p.get("options").and_then(|o| o.get(0)).cloned().unwrap_or(json!("")) }),
            None if kind.contains("String") => json!({ "btType": "BTMParameterString-149", "value": p.get("defaultValue").and_then(Value::as_str).unwrap_or("") }),
            None if kind.contains("Query") => json!({ "btType": "BTMParameterQueryList-148", "queries": [] }),
            None if kind.contains("Array") => json!({ "btType": "BTMParameterArray-2025", "items": [] }),
            None => continue,
        };
        if text(&v, "btType").contains("Enum") && text(&v, "namespace").is_empty() && !text(&p, "namespace").is_empty() {
            v["namespace"] = p["namespace"].clone();
        }
        v["parameterId"] = json!(id);
        out.push(v);
    }
    for id in SWITCHES {
        if !out.iter().any(|p| text(p, "parameterId") == id) {
            out.push(json!({ "btType": "BTMParameterBoolean-144", "parameterId": id, "value": true }));
        }
    }
    out
}

/// What Onshape says beside an answer: the texts of its notices, errors first.
fn notices(v: &Value) -> Vec<String> {
    let mut out: Vec<(bool, String)> = Vec::new();
    for n in v.get("notices").and_then(Value::as_array).into_iter().flatten() {
        let i = inner(n);
        let t = [text(i, "message"), text(n, "message"), text(i, "code")].into_iter().find(|t| !t.is_empty()).unwrap_or("");
        if !t.is_empty() {
            let level = [text(i, "level"), text(n, "level")].concat();
            out.push((!level.contains("ERROR"), t.chars().take(500).collect()));
        }
    }
    out.sort_by_key(|(late, _)| *late);
    out.into_iter().map(|(_, t)| t).collect()
}

/// Evaluate the read-back in a Part Studio (one call): what it says, and Onshape's notices.
async fn evaluate(c: &Client<'_>, link: &Link, element: &str) -> AppResult<(Value, Vec<String>)> {
    // at the end of the feature list, also when someone there has rolled it back
    let path = format!("/api/v6/partstudios/d/{}/w/{}/e/{element}/featurescript?rollbackBarIndex=-1", link.document_id, link.workspace_id);
    let v = c.post(&path, &json!({ "script": READBACK, "queries": {} })).await?;
    let notes = notices(&v);
    let said = v.get("result").map(inner).and_then(|r| r.get("value")).and_then(Value::as_str);
    match said.and_then(|s| serde_json::from_str::<Value>(s).ok()) {
        Some(read) if read.is_object() => Ok((read, notes)),
        _ => Err(api(StatusCode::SERVICE_UNAVAILABLE, "onshape_readback", format!("Onshape could not say what the board is there{}.", notes.first().map(|n| format!(": {}", n.trim_end_matches('.'))).unwrap_or_default()))),
    }
}

/// What a read-back reports as wrong with the whole board: (code, sentence).
fn problem_of(read: &Value) -> Option<(&'static str, String)> {
    let first = || read.get("problems").and_then(Value::as_array).and_then(|p| p.first()).map(|p| text(p, "t").to_string()).filter(|t| !t.is_empty());
    match text(read, "status") {
        "missing" => Some(("deleted", "The board is gone from its Part Studio in Onshape: the Junction board feature was deleted. Undo that in Onshape, or remove the link and make it again.".into())),
        "error" => Some(("feature", format!("The Junction board feature fails in Onshape{}.", first().map(|t| format!(": {}", t.trim_end_matches('.'))).unwrap_or_default()))),
        _ => None,
    }
}

// ------------------------------------------------------------------ what the sync uses

#[derive(Deserialize)]
struct DataBody {
    text: String,
    #[allow(dead_code)]
    seq: Option<i64>,
}

/// `POST .../{linkId}/data {text, seq}`: write the JSON tab (one call; three more once, when this server has a newer
/// Feature Studio than the document).
async fn put_data(State(state): State<AppState>, AuthUser(user): AuthUser, Path((id, link)): Path<(Uuid, Uuid)>, Json(b): Json<DataBody>) -> AppResult<Json<Value>> {
    let link = link_for(&state, user.id, id, link, true).await?;
    check_data(&b.text)?;
    let c = Client::of(&state, &link);
    noted(&state, &link, write_data(&state, &c, &link, &b.text).await).await?;
    Ok(Json(json!({ "ok": true, "calls": c.calls() })))
}

async fn write_data(state: &AppState, c: &Client<'_>, link: &Link, data: &str) -> AppResult<()> {
    let (d, w) = (&link.document_id, &link.workspace_id);
    let v = c.upload(&format!("/api/v6/blobelements/d/{d}/w/{w}/e/{}", link.data_tab), &data_name(&link.name), data.as_bytes()).await?;
    sqlx::query("UPDATE onshape_links SET sent_at = now() WHERE id = $1").bind(link.id).execute(&state.pool).await?;
    if link.fs_hash != features_hash() {
        let mv = match text(&v, "microversionId") { "" => microversion(c, d, w, &link.data_tab).await?, mv => mv.to_string() };
        write_features(c, d, w, &link.feature_tab, &link.data_tab, &mv).await?;
        sqlx::query("UPDATE onshape_links SET fs_hash = $2, sent_at = now() WHERE id = $1").bind(link.id).bind(features_hash()).execute(&state.pool).await?;
    }
    Ok(())
}

/// Point the Feature Studio's import at the data tab as it is now (up to three calls).  Onshape keeps an import from
/// the same document up to date by itself; this is for when it did not.
async fn relink(state: &AppState, c: &Client<'_>, link: &Link) -> AppResult<()> {
    let (d, w) = (&link.document_id, &link.workspace_id);
    let mv = microversion(c, d, w, &link.data_tab).await?;
    write_features(c, d, w, &link.feature_tab, &link.data_tab, &mv).await?;
    sqlx::query("UPDATE onshape_links SET fs_hash = $2, sent_at = now() WHERE id = $1").bind(link.id).bind(features_hash()).execute(&state.pool).await?;
    Ok(())
}

async fn relink_now(State(state): State<AppState>, AuthUser(user): AuthUser, Path((id, link)): Path<(Uuid, Uuid)>) -> AppResult<Json<Value>> {
    let link = link_for(&state, user.id, id, link, true).await?;
    let c = Client::of(&state, &link);
    noted(&state, &link, relink(&state, &c, &link).await).await?;
    Ok(Json(json!({ "ok": true, "calls": c.calls() })))
}

#[derive(Deserialize, Default)]
struct ReadBody {
    /// The number of the data just written: when the feature still shows an older one, the import is linked again.
    seq: Option<i64>,
}

/// `POST .../{linkId}/read {seq?}`: what the board is in Onshape now (one call).
async fn read_back(State(state): State<AppState>, AuthUser(user): AuthUser, Path((id, link)): Path<(Uuid, Uuid)>, body: Bytes) -> AppResult<Json<Value>> {
    let link = link_for(&state, user.id, id, link, true).await?;
    let b: ReadBody = body_of(&body)?;
    let c = Client::of(&state, &link);
    let mut relinked = false;
    // what is changed there from now on may not be in the answer
    let mut from = db_now(&state).await?;
    let (mut read, mut notes) = noted(&state, &link, evaluate(&c, &link, &link.studio_tab).await).await?;
    let old = |read: &Value| b.seq.is_some_and(|s| text(read, "status") != "missing" && read.get("seq").and_then(Value::as_i64).is_some_and(|n| n < s));
    if old(&read) {
        noted(&state, &link, relink(&state, &c, &link).await).await?;
        relinked = true;
        from = db_now(&state).await?;
        (read, notes) = noted(&state, &link, evaluate(&c, &link, &link.studio_tab).await).await?;
    }
    sqlx::query("UPDATE onshape_links SET checked_at = GREATEST(checked_at, $2) WHERE id = $1").bind(link.id).bind(from).execute(&state.pool).await?;
    let problem = problem_of(&read);
    set_problem(&state, link.id, problem.as_ref().map(|(c, t)| (*c, t.as_str()))).await;
    Ok(Json(json!({ "read": read, "notices": notes, "relinked": relinked, "calls": c.calls() })))
}

/// `GET .../{linkId}/state`: the sync's record (viewers too: the window compares it with the board).
async fn get_state(State(state): State<AppState>, AuthUser(user): AuthUser, Path((id, link)): Path<(Uuid, Uuid)>) -> AppResult<Json<Value>> {
    let l = link_for(&state, user.id, id, link, false).await?;
    let r = sqlx::query("SELECT state, rev FROM onshape_links WHERE id = $1").bind(l.id).fetch_one(&state.pool).await?;
    Ok(Json(json!({ "state": r.get::<Value, _>("state"), "rev": r.get::<i64, _>("rev"), "link": link_json(&state, &l, user.id).await? })))
}

#[derive(Deserialize)]
struct StateBody {
    state: Value,
    rev: i64,
    /// Whether a change from Onshape waits for someone here to review it ("review" or null); left out: as it was.
    #[serde(default, deserialize_with = "present")]
    waiting: Option<Option<String>>,
}

/// A field that is there but null, told apart from one that is not there.
fn present<'de, D: serde::Deserializer<'de>>(d: D) -> Result<Option<Option<String>>, D::Error> {
    Option::<String>::deserialize(d).map(Some)
}

/// `PUT .../{linkId}/state {state, rev, waiting?}`: refused when somebody else wrote it since (409 `stale`).
async fn put_state(State(state): State<AppState>, AuthUser(user): AuthUser, Path((id, link)): Path<(Uuid, Uuid)>, Json(b): Json<StateBody>) -> AppResult<Json<Value>> {
    let l = link_for(&state, user.id, id, link, true).await?;
    if !b.state.is_object() {
        return Err(bad("state is an object."));
    }
    if b.waiting.as_ref().is_some_and(|w| w.as_deref().is_some_and(|w| w != "review")) {
        return Err(bad("waiting is \"review\" or null."));
    }
    let rev: Option<i64> = sqlx::query_scalar("UPDATE onshape_links SET state = $3, rev = rev + 1, waiting = CASE WHEN $4 THEN $5 ELSE waiting END WHERE id = $1 AND rev = $2 RETURNING rev")
        .bind(l.id).bind(b.rev).bind(&b.state).bind(b.waiting.is_some()).bind(b.waiting.flatten()).fetch_optional(&state.pool).await?;
    match rev {
        Some(rev) => Ok(Json(json!({ "rev": rev }))),
        None => Err(api(StatusCode::CONFLICT, "stale", "Another sync of this board finished first. Sync again.")),
    }
}

// ------------------------------------------------------------------ options, removal

/// `PATCH /api/projects/{id}/onshape/{linkId}`.
async fn set_options(State(state): State<AppState>, AuthUser(user): AuthUser, Path((id, link)): Path<(Uuid, Uuid)>, Json(b): Json<Options>) -> AppResult<Json<Value>> {
    let l = link_for(&state, user.id, id, link, true).await?;
    b.check()?;
    // other parts to send: the board counts as changed; the automatic sync switched on starts without an old pause
    sqlx::query(
        "UPDATE onshape_links SET auto = COALESCE($2, auto), parts = COALESCE($3, parts), min_height = COALESCE($4, min_height), daily_cap = COALESCE($5, daily_cap),
            synced_seq = CASE WHEN ($3 IS NOT NULL AND $3 <> parts) OR ($4 IS NOT NULL AND $4 <> min_height) THEN -1 ELSE synced_seq END,
            failures = CASE WHEN $2 THEN 0 ELSE failures END, retry_at = CASE WHEN $2 THEN NULL ELSE retry_at END
         WHERE id = $1")
        .bind(l.id).bind(b.auto).bind(b.parts.as_deref()).bind(b.min_height).bind(b.daily_cap.map(|c| c as i32)).execute(&state.pool).await?;
    link_answer(&state, l.id, user.id).await
}

#[derive(Deserialize)]
struct RemoveQuery {
    tabs: Option<String>,
}

/// `DELETE /api/projects/{id}/onshape/{linkId}?tabs=keep|delete`: whoever made the link, or manages the project.  What
/// cannot be taken away in Onshape (no access any more) does not keep the link here; the answer says so.
async fn remove_link(State(state): State<AppState>, AuthUser(user): AuthUser, Path((id, link)): Path<(Uuid, Uuid)>, Query(q): Query<RemoveQuery>) -> AppResult<Json<Value>> {
    let l = link_for(&state, user.id, id, link, false).await?;
    if l.owner_id != user.id && !crate::access::manages(&state.pool, user.id, id).await? {
        return Err(api(StatusCode::FORBIDDEN, "edit_denied", format!("Only {} (who made the link) or someone who manages the project can remove it.", l.owner_login)));
    }
    let tabs = match q.tabs.as_deref() { None | Some("keep") => false, Some("delete") => true, _ => return Err(bad("tabs is keep or delete.")) };
    let c = Client::of(&state, &l);
    let mut left: Option<String> = None;
    // the webhook is ours to take away, also when its owner has left the project
    let own = Client::new(&state, l.owner_id, Some(l.id));
    if let Some(h) = &l.webhook_id {
        // one that cannot be taken away now is tried again later (onshape_webhooks_gone)
        if gone(own.delete(&format!("/api/v6/webhooks/{h}")).await).is_ok() {
            sqlx::query("UPDATE onshape_links SET webhook_id = NULL WHERE id = $1").bind(l.id).execute(&state.pool).await?;
        }
    }
    if tabs {
        for e in [&l.studio_tab, &l.feature_tab, &l.data_tab] {
            if let Err(e) = gone(c.delete(&format!("/api/v6/elements/d/{}/w/{}/e/{e}", l.document_id, l.workspace_id)).await) {
                left = Some(format!("The link is removed, but its tabs are still in Onshape. {e}"));
                break;
            }
        }
    }
    sqlx::query("DELETE FROM onshape_links WHERE id = $1").bind(l.id).execute(&state.pool).await?;
    if let Some(team) = crate::teams::team_of_project(&state.pool, id).await? {
        crate::teams::audit(&state.pool, team, Some(user.id), "onshape.unlink", &l.name, json!({ "project": id, "tabs": if tabs { "delete" } else { "keep" } })).await;
    }
    Ok(Json(json!({ "ok": true, "note": left })))
}

/// Something to be deleted that is not there any more is as good as deleted.
fn gone(r: AppResult<Value>) -> AppResult<()> {
    match r {
        Ok(_) => Ok(()),
        Err(AppError::Api(s, "onshape_no_access", _)) if s == StatusCode::NOT_FOUND => Ok(()),
        Err(e) => Err(e),
    }
}

// ------------------------------------------------------------------ the webhook

/// Where Onshape can reach this server from outside, if it can (or a test's stand-in on the same machine).
fn hook_base(state: &AppState) -> Option<String> {
    let base = state.cfg.public_url.trim_end_matches('/');
    if test_base().is_some() {
        return Some(base.to_string());
    }
    let url = reqwest::Url::parse(base).ok()?;
    let host = url.host_str()?.trim_matches(|c| c == '[' || c == ']');
    let public = match host.parse::<std::net::IpAddr>() {
        Ok(ip) => crate::datasheet::public(ip),
        Err(_) => host.contains('.') && ![".local", ".internal", ".localhost"].iter().any(|e| host.ends_with(e)),
    };
    if url.scheme() == "https" && public { Some(base.to_string()) } else { None }
}

/// Ask Onshape to say when the document changes, tab by tab (collapsed into one event, a change of the board could hide
/// behind one of another tab).  Onshape tries the address at once and drops a webhook it cannot reach without saying
/// so: the link has one when that call has come in (`hook_event`).
async fn register_webhook(state: &AppState, link: &Link) -> AppResult<()> {
    let Some(base) = hook_base(state) else { return Ok(()) };
    let secret = format!("{}{}", auth::random_token(), auth::random_token());
    sqlx::query("UPDATE onshape_links SET webhook_id = NULL, webhook_hash = $2 WHERE id = $1").bind(link.id).bind(hash_of(&secret)).execute(&state.pool).await?;
    let c = Client::of(state, link);
    let v = c.post("/api/v6/webhooks", &json!({
        "events": ["onshape.model.lifecycle.changed"], "options": { "collapseEvents": false }, "url": format!("{base}/api/onshape/webhook/{}/{secret}", link.id),
        "documentId": link.document_id, "isTransient": false, "name": format!("Junction: {}", link.name),
    })).await?;
    if !is_hook(text(&v, "id")) {
        return Err(api(StatusCode::SERVICE_UNAVAILABLE, "onshape_error", "Onshape gave no webhook."));
    }
    // normally there already; a moment later when the two calls cross
    for _ in 0..15 {
        let there: Option<Option<String>> = sqlx::query_scalar("SELECT webhook_id FROM onshape_links WHERE id = $1").bind(link.id).fetch_optional(&state.pool).await?;
        if there.flatten().is_some() {
            return Ok(());
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    Err(api(StatusCode::SERVICE_UNAVAILABLE, "onshape_error", format!("Onshape does not reach this server at {base}, so changes there are noticed at the next sync only.")))
}

fn is_hook(id: &str) -> bool {
    !id.is_empty() && id.len() <= 100 && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

/// A link that lost its webhook (or never had one) gets it with a sync, tried once a day.
fn webhook_again(state: &AppState, link: &Link) {
    static TRIED: OnceLock<Mutex<HashMap<Uuid, std::time::Instant>>> = OnceLock::new();
    if link.webhook_id.is_some() || hook_base(state).is_none() {
        return;
    }
    let mut tried = TRIED.get_or_init(|| Mutex::new(HashMap::new())).lock().unwrap();
    if tried.get(&link.id).is_some_and(|t| t.elapsed() < Duration::from_secs(24 * 3600)) {
        return;
    }
    tried.insert(link.id, std::time::Instant::now());
    let (state, link) = (state.clone(), link.clone());
    tokio::spawn(async move {
        if let Err(e) = register_webhook(&state, &link).await {
            tracing::info!("onshape: link {} still has no webhook: {e}", link.id);
        }
    });
}

/// `POST /api/onshape/webhook/{linkId}/{secret}`: always 200, at once and to everybody (Onshape stops calling an address
/// that fails, and a stranger learns nothing); what it means is looked at afterwards.
async fn webhook(State(state): State<AppState>, Path((link, secret)): Path<(String, String)>, body: Body) -> StatusCode {
    let Ok(link) = link.parse::<Uuid>() else { return StatusCode::OK };
    if secret.len() != 44 {
        return StatusCode::OK;
    }
    let body = axum::body::to_bytes(body, 64 * 1024).await.unwrap_or_default();
    tokio::spawn(async move {
        if let Err(e) = hook_event(&state, link, &secret, &body).await {
            tracing::warn!("onshape: webhook of link {link}: {e}");
        }
    });
    StatusCode::OK
}

async fn hook_event(state: &AppState, link: Uuid, secret: &str, body: &[u8]) -> AppResult<()> {
    let row = sqlx::query("SELECT webhook_hash, studio_tab FROM onshape_links WHERE id = $1").bind(link).fetch_optional(&state.pool).await?;
    let Some(row) = row else { return Ok(()) };
    if !row.get::<Option<String>, _>("webhook_hash").is_some_and(|h| same_secret(&h, &hash_of(secret))) {
        return Ok(());
    }
    let v: Value = serde_json::from_slice(body).unwrap_or(Value::Null);
    // whatever it says: it came through, so this webhook works
    let id = text(&v, "webhookId");
    if is_hook(id) && text(&v, "event") != "webhook.unregister" {
        sqlx::query("UPDATE onshape_links SET webhook_id = $2 WHERE id = $1 AND webhook_id IS DISTINCT FROM $2").bind(link).bind(id).execute(&state.pool).await?;
    }
    match text(&v, "event") {
        "webhook.register" | "webhook.ping" => return Ok(()),
        "webhook.unregister" => {
            sqlx::query("UPDATE onshape_links SET webhook_id = NULL, webhook_hash = NULL WHERE id = $1").bind(link).execute(&state.pool).await?;
            return Ok(());
        }
        _ => {}
    }
    // a change in another tab (the enclosure someone models beside the board, or what Junction itself writes) is no
    // reason to read the board: every look costs one of the year's calls
    let element = text(&v, "elementId");
    if !element.is_empty() && element != row.get::<String, _>("studio_tab") {
        return Ok(());
    }
    // right after our own write it is most likely that write, which the sync has already looked at: it is looked at
    // once more later, but not shown as somebody's change
    sqlx::query(
        "UPDATE onshape_links SET echo_at = CASE WHEN sent_at > now() - make_interval(secs => $2) THEN now() ELSE echo_at END,
            changed_at = CASE WHEN sent_at > now() - make_interval(secs => $2) THEN changed_at ELSE now() END WHERE id = $1")
        .bind(link).bind(ECHO_S as f64).execute(&state.pool).await?;
    Ok(())
}

// ------------------------------------------------------------------ the sync

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct SyncBody {
    send: Option<bool>,
    check: Option<bool>,
    enclosure: Option<Enclosure>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Enclosure {
    element_id: Option<String>,
    #[serde(rename = "type")]
    kind: Option<String>,
}

/// `POST .../{linkId}/sync {send?, check?}`: the sync in the person's headless editor, and what it says.  With
/// `enclosure: {elementId, type}` it brings the enclosure in instead.
async fn sync_now(State(state): State<AppState>, AuthUser(user): AuthUser, Path((id, link)): Path<(Uuid, Uuid)>, body: Bytes) -> AppResult<Json<Value>> {
    let l = link_for(&state, user.id, id, link, true).await?;
    let b: SyncBody = body_of(&body)?;
    if let Some(e) = b.enclosure {
        let mut args = json!({ "project": id, "action": "onshape", "do": "enclosure", "doc": l.doc_id, "link": l.id });
        if let Some(t) = e.element_id {
            if !is_id(&t) {
                return Err(bad("That is not a tab of an Onshape document."));
            }
            args["tab"] = json!(t);
        }
        if let Some(k) = e.kind {
            args["type"] = json!(k);
        }
        return tool(&state, &user, &l, args).await.map(Json);
    }
    // someone else (or the automatic sync) may be at it: their turn first
    let mut lease = None;
    for _ in 0..90 {
        lease = take_lease(&state, l.id).await?;
        if lease.is_some() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(500)).await;
    }
    let Some(lease) = lease else {
        return Err(api(StatusCode::CONFLICT, "onshape_busy", "This board is being synced right now. Try again in a minute."));
    };
    let (send, check) = (b.send.unwrap_or(true), b.check.unwrap_or(true));
    let task = tokio::spawn(async move {
        let r = run_sync(&state, &user, &l, send, check).await;
        drop_lease(&state, l.id, lease).await;
        r
    });
    task.await.map_err(|e| anyhow::anyhow!("an Onshape sync stopped: {e}"))?.map(Json)
}

/// Hold the link for one sync, on whichever server it runs.
async fn take_lease(state: &AppState, link: Uuid) -> AppResult<Option<Uuid>> {
    let lease = Uuid::new_v4();
    let got = sqlx::query("UPDATE onshape_links SET lease = $2, lease_until = now() + make_interval(secs => $3) WHERE id = $1 AND (lease_until IS NULL OR lease_until < now())")
        .bind(link).bind(lease).bind(LEASE_S as f64).execute(&state.pool).await?.rows_affected() > 0;
    Ok(got.then_some(lease))
}

async fn drop_lease(state: &AppState, link: Uuid, lease: Uuid) {
    let _ = sqlx::query("UPDATE onshape_links SET lease = NULL, lease_until = NULL WHERE id = $1 AND lease = $2").bind(link).bind(lease).execute(&state.pool).await;
}

/// How often the automatic sync comes back for part heights whose 3D models are still being read.
const HEIGHT_TRIES: i64 = 4;

/// The edit number a board counts as synced up to.  Below 0 it is due again whatever its edits say: some part heights are
/// still estimates (`rough`).  It counts down while a sync brings no new ones, so that a model nobody can read does not
/// keep it going.
fn synced_to(head: i64, before: i64, rough: bool, sent: bool) -> i64 {
    let next = if sent { -1 } else { before.min(0) - 1 };
    if rough && next >= -HEIGHT_TRIES { next } else { head }
}

/// The sync itself, and what it leaves on the link.
async fn run_sync(state: &AppState, user: &User, link: &Link, send: bool, check: bool) -> AppResult<Value> {
    let head = persist::head_seq(&state.pool, link.doc_id).await?;
    let from = db_now(state).await?;
    let args = json!({ "project": link.project_id, "action": "onshape", "do": "sync", "doc": link.doc_id, "link": link.id, "send": send, "check": check });
    let out = tool(state, user, link, args).await?;
    let rough = out.get("rough").and_then(Value::as_bool) == Some(true);
    let head = synced_to(head, link.synced_seq, rough, out.get("sent").and_then(Value::as_i64).unwrap_or(0) > 0);
    sqlx::query("UPDATE onshape_links SET synced_seq = CASE WHEN $3 THEN $2 ELSE synced_seq END, checked_at = CASE WHEN $4 THEN GREATEST(checked_at, $5) ELSE checked_at END, failures = 0, retry_at = NULL,
            problem = CASE WHEN problem_code IN ('deleted', 'feature') THEN problem END, problem_code = CASE WHEN problem_code IN ('deleted', 'feature') THEN problem_code END WHERE id = $1")
        .bind(link.id).bind(head).bind(send).bind(check).bind(from).execute(&state.pool).await?;
    webhook_again(state, link);
    Ok(out)
}

/// The database's time: what is compared with its `now()` must not come from this machine's clock.
async fn db_now(state: &AppState) -> AppResult<DateTime<Utc>> {
    Ok(sqlx::query_scalar("SELECT now()").fetch_one(&state.pool).await?)
}

/// Run the exchange tool for this link as this person.  A failure on Onshape's side comes back with its own code.
async fn tool(state: &AppState, user: &User, link: &Link, args: Value) -> AppResult<Value> {
    let r = crate::mcp::run_for(state, user, "mcad_exchange", args).await;
    let msg = match r {
        Ok(v) => return Ok(v),
        Err(m) => m,
    };
    tracing::info!("onshape: link {}: {msg}", link.id);
    // the endpoints the tool used have kept what went wrong; one from before counts when the tool says the same
    let now = link_row(state, link.id).await?;
    let code = now.filter(|n| n.problem != link.problem || n.problem.as_deref().is_some_and(|p| msg.contains(p))).and_then(|n| n.problem_code);
    let code = match code.as_deref() {
        Some("onshape_limit") => "onshape_limit",
        Some("onshape_signin") => "onshape_signin",
        Some("onshape_no_access") | Some("deleted") => "onshape_no_access",
        Some("onshape_unreachable") => "onshape_unreachable",
        _ if msg.contains("Onshape asks to wait") => "onshape_busy",
        _ => "onshape_sync",
    };
    Err(api(StatusCode::CONFLICT, code, msg))
}

/// Look for links to sync, for as long as the server runs.
pub fn start(state: AppState) {
    let quiet = seconds("KC_ONSHAPE_QUIET_S", 45.0);
    let gap = seconds("KC_ONSHAPE_MIN_GAP_S", 300.0);
    let tick = Duration::from_secs_f64((quiet / 4.0).clamp(0.25, 5.0));
    // each run is a headless editor of the owner's: a few at a time
    let slots = std::sync::Arc::new(tokio::sync::Semaphore::new(3));
    tokio::spawn(async move {
        let mut chores = tokio::time::Instant::now() + Duration::from_secs_f64((quiet * 2.0).clamp(1.0, 60.0));
        loop {
            tokio::time::sleep(tick).await;
            match due(&state, quiet, gap).await {
                Ok(list) => {
                    for (link, send, check) in list {
                        let Ok(slot) = slots.clone().try_acquire_owned() else { break };
                        let state = state.clone();
                        tokio::spawn(async move {
                            let _slot = slot;
                            if let Err(e) = automatic(&state, link, send, check, gap).await {
                                tracing::warn!("onshape: automatic sync: {e}");
                            }
                        });
                    }
                }
                Err(e) => tracing::warn!("onshape: looking for boards to sync: {e}"),
            }
            if tokio::time::Instant::now() >= chores {
                chores = tokio::time::Instant::now() + Duration::from_secs_f64((quiet * 2.0).clamp(1.0, 60.0));
                if let Err(e) = remove_gone_webhooks(&state).await {
                    tracing::warn!("onshape: removing webhooks: {e}");
                }
            }
        }
    });
}

/// Links whose automatic sync is due: (link, send, check).  Those at their day's number (`fits`) are left out by the
/// query: they would keep the others from their turn until midnight.
async fn due(state: &AppState, quiet: f64, gap: f64) -> AppResult<Vec<(Link, bool, bool)>> {
    let rows = sqlx::query(&format!(
        "{LINK_SELECT} JOIN projects p ON p.id = l.project_id JOIN documents d ON d.id = l.doc_id
         WHERE l.auto AND p.deleted_at IS NULL AND d.path NOT LIKE '.trash.collab/%'
           AND (l.lease_until IS NULL OR l.lease_until < now()) AND (l.retry_at IS NULL OR l.retry_at <= now())
           AND (l.auto_at IS NULL OR l.auto_at <= now() - make_interval(secs => $1))
           AND (SELECT COALESCE(SUM(c.n), 0) FROM onshape_calls c WHERE c.link_id = l.id AND c.day = (now() AT TIME ZONE 'utc')::date) + LEAST({SYNC_CALLS}, GREATEST(l.daily_cap, 1)) <= l.daily_cap
           AND (GREATEST(l.changed_at, l.echo_at) > COALESCE(l.checked_at, 'epoch'::timestamptz)
                OR l.synced_seq < GREATEST((SELECT max(seq) FROM ops WHERE doc_id = l.doc_id), (SELECT max(seq) FROM snapshots WHERE doc_id = l.doc_id)))
         ORDER BY l.auto_at NULLS FIRST LIMIT 200"))
        .bind(gap).fetch_all(&state.pool).await?;
    let still = Utc::now() - chrono::Duration::milliseconds((quiet * 1000.0) as i64);
    let mut out = Vec::new();
    for l in rows.iter().map(link_of) {
        let edits = edits_after(state, l.doc_id, l.synced_seq).await?;
        if edits.since.is_none() && edits.head > l.synced_seq {
            // only tracks, vias and texts: nothing to tell the mechanical side
            sqlx::query("UPDATE onshape_links SET synced_seq = $2 WHERE id = $1 AND synced_seq = $3").bind(l.id).bind(edits.head).bind(l.synced_seq).execute(&state.pool).await?;
        }
        let changed = l.changed();
        let Some(last) = edits.since.max(changed) else { continue };
        if last > still {
            continue;
        }
        let send = edits.since.is_some();
        // without a webhook nobody says that something changed there: look each time; with one at least once a day,
        // because Onshape ends a webhook without a word when this server was away for long
        let check = changed.is_some() || l.webhook_id.is_none() || l.checked_at.is_none_or(|t| t < Utc::now() - chrono::Duration::hours(24));
        out.push((l, send, check));
    }
    Ok(out)
}

fn retry_after(failures: i32) -> f64 {
    let first = seconds("KC_ONSHAPE_RETRY_S", 300.0);
    // 5 min, 30 min, 3 h; what is still broken then is looked at once a day, or it would use up the year's calls by itself
    match failures { i32::MIN..=1 => first, 2 => first * 6.0, 3 => first * 36.0, _ => first * 288.0 }
}

async fn automatic(state: &AppState, link: Link, send: bool, check: bool, gap: f64) -> AppResult<()> {
    // taken only if no other server has started the same one meanwhile
    let lease = Uuid::new_v4();
    let got = sqlx::query("UPDATE onshape_links SET lease = $2, lease_until = now() + make_interval(secs => $3), auto_at = now()
             WHERE id = $1 AND auto AND (lease_until IS NULL OR lease_until < now()) AND (auto_at IS NULL OR auto_at <= now() - make_interval(secs => $4)) AND (retry_at IS NULL OR retry_at <= now())")
        .bind(link.id).bind(lease).bind(LEASE_S as f64).bind(gap).execute(&state.pool).await?.rows_affected() > 0;
    if !got {
        return Ok(());
    }
    let r = async {
        let owner = persist::get_user(&state.pool, link.owner_id).await?.ok_or(AppError::NotFound)?;
        owner_edits(state, owner.id, link.project_id).await?;
        run_sync(state, &owner, &link, send, check).await
    }.await;
    if let Err(e) = &r {
        let (msg, code) = match e {
            AppError::Api(_, code, m) => (m.clone(), *code),
            AppError::Db(_) | AppError::Other(_) => ("The automatic sync stopped unexpectedly. It is tried again later.".to_string(), "onshape_sync"),
            e => (e.to_string(), "onshape_sync"),
        };
        let wait = retry_after(link.failures + 1);
        sqlx::query("UPDATE onshape_links SET failures = failures + 1, retry_at = now() + make_interval(secs => $2), problem = CASE WHEN problem_code IN ('deleted', 'feature') THEN problem ELSE $3 END,
                problem_code = CASE WHEN problem_code IN ('deleted', 'feature') THEN problem_code ELSE $4 END WHERE id = $1")
            .bind(link.id).bind(wait).bind(&msg).bind(code).execute(&state.pool).await?;
    }
    drop_lease(state, link.id, lease).await;
    Ok(())
}

/// Webhooks whose link went with its project, document or account are taken away at Onshape too, with their owner's
/// account while it is there; otherwise they only knock at an address that answers everybody the same.
async fn remove_gone_webhooks(state: &AppState) -> AppResult<()> {
    let rows: Vec<(String, i64, i32)> = sqlx::query_as(
        "UPDATE onshape_webhooks_gone SET tries = tries + 1, next_at = now() + make_interval(hours => tries + 1)
         WHERE webhook_id IN (SELECT webhook_id FROM onshape_webhooks_gone WHERE next_at <= now() ORDER BY next_at LIMIT 10 FOR UPDATE SKIP LOCKED)
         RETURNING webhook_id, owner_id, tries").fetch_all(&state.pool).await?;
    for (hook, owner, tries) in rows {
        let known = account(state, owner).await?.is_some();
        let done = !known || gone(Client::new(state, owner, None).delete(&format!("/api/v6/webhooks/{hook}")).await).is_ok();
        if done || tries >= 5 {
            sqlx::query("DELETE FROM onshape_webhooks_gone WHERE webhook_id = $1").bind(&hook).execute(&state.pool).await?;
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    const D: &str = "0123456789abcdef01234567";
    const W: &str = "89abcdef0123456789abcdef";

    #[test]
    fn heights_still_to_come() {
        assert_eq!(synced_to(7, 3, false, true), 7);
        assert_eq!(synced_to(7, 3, true, false), -1);    // models are still being read: due again
        assert_eq!(synced_to(7, -1, true, false), -2);
        assert_eq!(synced_to(7, -3, true, true), -1);    // some came: it is worth going on
        assert_eq!(synced_to(7, -4, true, false), 7);    // nothing for the fourth time
        assert_eq!(synced_to(7, -2, false, false), 7);
    }

    #[test]
    fn onshape_addresses() {
        assert_eq!(clean_base(None).unwrap(), "https://cad.onshape.com");
        assert_eq!(clean_base(Some("  ")).unwrap(), "https://cad.onshape.com");
        assert_eq!(clean_base(Some("CAD.onshape.com")).unwrap(), "https://cad.onshape.com");
        assert_eq!(clean_base(Some("https://acme.onshape.com/documents/x")).unwrap(), "https://acme.onshape.com");
        for no in ["http://cad.onshape.com", "https://onshape.com", "https://cad.onshape.com.evil.example", "https://evilonshape.com", "https://cad.onshape.com:444", "https://a:b@cad.onshape.com", "https://-x.onshape.com", "https://..onshape.com", "file:///etc/passwd", "https://127.0.0.1"] {
            assert!(clean_base(Some(no)).is_err(), "{no}");
        }
    }

    #[test]
    fn document_addresses() {
        let (base, d, w) = parse_address(&format!(" https://cad.onshape.com/documents/{D}/w/{W}/e/{D}?renderMode=0#x ")).unwrap();
        assert_eq!((base.as_str(), d.as_str(), w.as_deref()), ("https://cad.onshape.com", D, Some(W)));
        assert_eq!(parse_address(&format!("https://acme.onshape.com/documents/{D}")).unwrap(), ("https://acme.onshape.com".into(), D.into(), None));
        // a saved version cannot change: said with what to do instead
        assert!(parse_address(&format!("https://cad.onshape.com/documents/{D}/v/{W}/e/{D}")).unwrap_err().to_string().contains("saved version"));
        for no in ["", "cad.onshape.com", "https://cad.onshape.com/", "https://cad.onshape.com/documents", "https://cad.onshape.com/documents/12/w/34", &format!("https://evil.example/documents/{D}/w/{W}"), &format!("https://cad.onshape.com/documents/{D}/w/zz")] {
            assert!(parse_address(no).is_err(), "{no}");
        }
    }

    #[test]
    fn the_feature_studio_text() {
        assert_eq!(std_version("FeatureScript 2796;\nimport(path : \"onshape/std/common.fs\", version : \"2796.0\");").as_deref(), Some("2796"));
        assert_eq!(std_version("// nothing"), None);
        assert_eq!(fill("FeatureScript {{STD}}; import(path : \"{{DATA_EID}}\", version : \"{{DATA_MV}}\"); {{STD}}", "9", "e1", "m1"), "FeatureScript 9; import(path : \"e1\", version : \"m1\"); 9");
        // the real text has the three places and names the feature this file asks for
        let all = fill(FEATURES, "9", D, W);
        assert!(!all.contains("{{") && all.contains(D) && all.contains(W) && all.contains(FEATURE_TYPE), "junction.fs has not what is filled in");
        assert!(READBACK.contains("function") && SWITCHES.iter().all(|s| FEATURES.contains(&format!("definition.{s} is boolean"))));
        assert_eq!(data_name("Main/board v2"), "Main-board v2 data.json");
    }

    #[test]
    fn a_feature_with_every_parameter() {
        let specs = json!({ "featureSpecs": [
            { "message": { "featureType": "other" } },
            { "type": 129, "message": { "featureType": "junctionBoard", "sourceMicroversionId": "m9", "parameters": [
                { "message": { "btType": "BTParameterSpecQuantity-173", "parameterId": "minHeight", "defaultValue": { "message": { "btType": "BTMParameterQuantity-147", "expression": "3 mm" } } } },
                { "type": 170, "typeName": "BTParameterSpecBoolean", "message": { "parameterId": "keepouts", "defaultValue": { "type": 144, "typeName": "BTMParameterBoolean", "message": { "value": true } } } },
                { "btType": "BTParameterSpecEnum-171", "parameterId": "which", "enumName": "Which", "namespace": "n1", "options": ["ALL", "TALL"] },
                { "btType": "BTParameterSpecString-175", "parameterId": "note" },
                { "btType": "BTParameterSpecQuery-174", "parameterId": "bodies" },
                { "btType": "BTParameterSpecArray-2600", "parameterId": "rows" },
                { "btType": "Unknown", "parameterId": "x" },
                { "btType": "BTParameterSpecBoolean-170", "parameterId": "" } ] } } ] });
        let spec = board_spec(&specs).unwrap();
        assert_eq!(namespace(spec, "e5"), "ee5::mm9");
        let p = parameters(spec);
        // the switch the specs do not name is there too
        assert_eq!(p.iter().map(|x| text(x, "parameterId")).collect::<Vec<_>>(), ["minHeight", "keepouts", "which", "note", "bodies", "rows", "connectors"]);
        assert_eq!((text(&p[1], "btType"), &p[6]), ("BTMParameterBoolean-144", &json!({ "btType": "BTMParameterBoolean-144", "parameterId": "connectors", "value": true })));
        assert_eq!((text(&p[0], "expression"), p[1]["value"].as_bool(), text(&p[2], "value"), text(&p[2], "namespace"), text(&p[3], "value")), ("3 mm", Some(true), "ALL", "n1", ""));
        assert_eq!(namespace(&json!({ "namespace": "given" }), "e5"), "given");
        assert!(board_spec(&json!({ "featureSpecs": [] })).is_none() && board_spec(&json!({})).is_none());
    }

    #[test]
    fn a_file_as_a_form() {
        let (kind, body) = multipart("a\"b\r\n.json", b"{}");
        let boundary = kind.strip_prefix("multipart/form-data; boundary=").unwrap();
        let t = String::from_utf8(body).unwrap();
        assert!(t.ends_with(&format!("\r\n\r\n{{}}\r\n--{boundary}--\r\n")) && t.contains("filename=\"a_b__.json\"") && t.contains("name=\"encodedFilename\""), "{t}");
        assert_eq!(t.matches(&format!("--{boundary}")).count(), 4);
    }

    #[test]
    fn what_a_read_back_reports() {
        assert_eq!(problem_of(&json!({ "status": "ok" })), None);
        assert_eq!(problem_of(&json!({ "status": "missing" })).unwrap().0, "deleted");
        assert_eq!(problem_of(&json!({ "status": "error", "problems": [{ "k": "", "t": "The outline crosses itself." }] })).unwrap(), ("feature", "The Junction board feature fails in Onshape: The outline crosses itself.".to_string()));
        assert_eq!(notices(&json!({ "notices": [{ "message": { "level": "INFO", "message": "slow" } }, { "level": "ERROR", "message": "bad line" }, {}] })), ["bad line", "slow"]);
    }

    #[test]
    fn small_things() {
        assert_eq!(with_query("/p/x?a=1#link", "onshape", "ok"), "/p/x?a=1&onshape=ok#link");
        assert_eq!(with_query("/p/x", "onshape_error", "Not allowed."), format!("/p/x?onshape_error={}", auth::urlencode("Not allowed.")));
        assert!(same_secret("abc", "abc") && !same_secret("abc", "abd") && !same_secret("abc", "ab") && !same_secret("", "a"));
        assert_eq!((clean_name(" a\n b\t").unwrap().as_str(), clean_name(" \u{7} ").is_err()), ("a b", true));
        assert!(clean_key("abcDEF123", "access").is_ok() && clean_key("ab c", "access").is_err() && clean_key("a:b", "access").is_err() && clean_key("", "secret").is_err());
        assert!(check_data("{\"format\":\"junction-board/1\"}").is_ok() && check_data("{}").is_err() && check_data("[").is_err());
        assert_eq!((count_key("keys", "a1"), count_key("oauth", "a1")), ("a1".to_string(), "oauth:a1".to_string()));
        assert_eq!(body_of::<ReadBody>(&Bytes::from_static(b" \n")).unwrap().seq, None);
        assert_eq!(body_of::<ReadBody>(&Bytes::from_static(b"{\"seq\":7}")).unwrap().seq, Some(7));
        assert!(body_of::<ReadBody>(&Bytes::from_static(b"{")).is_err());
    }

    #[test]
    fn numbers_of_calls_and_pauses() {
        assert!(fits(0, 40) && fits(37, 40) && !fits(38, 40) && !fits(0, 0));
        // a number below what one sync needs still allows the day's first
        assert!(fits(0, 2) && !fits(1, 2));
        assert_eq!([1, 2, 3, 4, 40].map(retry_after), [300.0, 1800.0, 10800.0, 86400.0, 86400.0]);
        assert!(Options { daily_cap: Some(-1), ..Default::default() }.check().is_err() && Options { parts: Some("some".into()), ..Default::default() }.check().is_err() && Options { min_height: Some(f64::NAN), ..Default::default() }.check().is_err() && Options::default().check().is_ok());
    }

    #[test]
    fn a_field_that_is_null_is_not_one_left_out() {
        let b = |t: &str| serde_json::from_str::<StateBody>(t).unwrap().waiting;
        assert_eq!(b("{\"state\":{},\"rev\":1}"), None);
        assert_eq!(b("{\"state\":{},\"rev\":1,\"waiting\":null}"), Some(None));
        assert_eq!(b("{\"state\":{},\"rev\":1,\"waiting\":\"review\"}"), Some(Some("review".into())));
    }
}
