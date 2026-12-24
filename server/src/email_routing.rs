//! The site's email addresses (hello@, support@, ...) on the admin page, through Cloudflare Email Routing.
//!
//! Cloudflare receives mail for the site's domain and forwards each address to a real inbox (a "route").  A
//! forwarding inbox must be verified once: Cloudflare mails it a link when it is first added.  Nothing here
//! stores mail or sends any.  Administrators only (`KC_ADMINS`).
//!
//! Settings (environment):
//! - `KC_CLOUDFLARE_API_TOKEN`: an API token with Zone > Email Routing Rules: Edit, Zone > DNS: Edit,
//!   Zone > Zone Settings: Edit, Zone > Zone: Read and Account > Email Routing Addresses: Edit, for the site's zone.
//! - `KC_EMAIL_DOMAIN` (optional): the domain; by default the host of `SITE_URL`.
//! - `KC_CLOUDFLARE_ZONE_ID`, `KC_CLOUDFLARE_ACCOUNT_ID` (optional): otherwise looked up from the domain.
//! - `KC_CLOUDFLARE_API_BASE` (tests only): another API root than https://api.cloudflare.com/client/v4.
//!
//! - `GET    /api/admin/email` — whether it is set up, the routes, the catch-all and the forwarding inboxes
//! - `POST   /api/admin/email/enable` — turn Email Routing on (Cloudflare adds its MX and SPF records)
//! - `POST   /api/admin/email/routes` — `{address, forward_to, name?}`: a new address
//! - `PATCH  /api/admin/email/routes/{id}` — `{forward_to?, enabled?}`
//! - `DELETE /api/admin/email/routes/{id}`
//! - `PUT    /api/admin/email/catch-all` — `{enabled, forward_to?}`: every other address (drop when off)
//! - `POST   /api/admin/email/destinations` — `{email}`: add a forwarding inbox (Cloudflare sends the link)
//! - `DELETE /api/admin/email/destinations/{id}`

use std::sync::Mutex;

use axum::extract::{Path, State};
use axum::http::StatusCode;
use axum::routing::{delete, get, patch, post, put};
use axum::{Json, Router};
use serde::Deserialize;
use serde_json::{json, Value};

use crate::auth::AuthUser;
use crate::error::{AppError, AppResult};
use crate::AppState;

pub fn routes() -> Router<AppState> {
    Router::new()
        .route("/api/admin/email", get(overview))
        .route("/api/admin/email/enable", post(enable))
        .route("/api/admin/email/routes", post(create_route))
        .route("/api/admin/email/routes/{id}", patch(update_route).delete(delete_route))
        .route("/api/admin/email/catch-all", put(set_catch_all))
        .route("/api/admin/email/destinations", post(add_destination))
        .route("/api/admin/email/destinations/{id}", delete(delete_destination))
}

fn admin_only(user: &crate::persist::User) -> AppResult<()> {
    if crate::plugins::is_admin(&user.login) {
        Ok(())
    } else {
        Err(AppError::Api(StatusCode::FORBIDDEN, "not_admin", "only this server's administrators can do this".into()))
    }
}

fn env(name: &str) -> Option<String> {
    std::env::var(name).ok().map(|s| s.trim().to_string()).filter(|s| !s.is_empty())
}

/// The mail domain: `KC_EMAIL_DOMAIN`, else the host of `SITE_URL` (without `www.` and a port).
pub fn domain_of(site_url: &str) -> String {
    if let Some(d) = env("KC_EMAIL_DOMAIN") {
        return d.to_ascii_lowercase();
    }
    let host = site_url.split("://").nth(1).unwrap_or(site_url).split(['/', ':']).next().unwrap_or("");
    host.trim_start_matches("www.").to_ascii_lowercase()
}

/// A plain check of an address: one `@`, a local part of letters, digits and `. _ + -`, a dotted domain.
pub fn valid_email(s: &str) -> bool {
    let Some((local, dom)) = s.split_once('@') else { return false };
    valid_local(local)
        && dom.len() <= 253
        && dom.contains('.')
        && !dom.starts_with('.')
        && !dom.ends_with('.')
        && !dom.contains("..")
        && dom.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '.')
}

fn valid_local(local: &str) -> bool {
    !local.is_empty()
        && local.len() <= 64
        && !local.starts_with('.')
        && !local.ends_with('.')
        && !local.contains("..")
        && local.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '+' | '-'))
}

/// `hello` or `hello@domain` -> `hello@domain`; another domain is refused.
pub fn full_address(given: &str, domain: &str) -> Result<String, String> {
    let g = given.trim().to_ascii_lowercase();
    let (local, dom) = match g.split_once('@') {
        Some((l, d)) => (l.to_string(), d.to_string()),
        None => (g.clone(), domain.to_string()),
    };
    if dom != domain {
        return Err(format!("Addresses here end in @{domain}."));
    }
    if !valid_local(&local) {
        return Err("Use letters, digits and . _ + - before the @.".into());
    }
    Ok(format!("{local}@{domain}"))
}

struct Cf {
    http: reqwest::Client,
    base: String,
    token: String,
    domain: String,
}

/// The zone and account of the domain, once looked up.
static IDS: Mutex<Option<(String, String, String)>> = Mutex::new(None);

impl Cf {
    fn from_env(state: &AppState) -> Option<Cf> {
        Some(Cf {
            http: reqwest::Client::builder().timeout(std::time::Duration::from_secs(20)).build().ok()?,
            base: env("KC_CLOUDFLARE_API_BASE").unwrap_or_else(|| "https://api.cloudflare.com/client/v4".into()).trim_end_matches('/').to_string(),
            token: env("KC_CLOUDFLARE_API_TOKEN")?,
            domain: domain_of(&state.cfg.site_url),
        })
    }

    async fn call(&self, method: reqwest::Method, path: &str, body: Option<Value>) -> AppResult<Value> {
        let mut req = self.http.request(method, format!("{}{}", self.base, path)).bearer_auth(&self.token);
        if let Some(b) = body {
            req = req.json(&b);
        }
        let resp = req.send().await.map_err(|e| AppError::Api(StatusCode::BAD_GATEWAY, "cloudflare_unreachable", format!("Cloudflare could not be reached: {e}")))?;
        let status = resp.status();
        let j: Value = resp.json().await.unwrap_or(Value::Null);
        if status.is_success() && j["success"].as_bool() != Some(false) {
            return Ok(j["result"].clone());
        }
        let msg = j["errors"]
            .as_array()
            .map(|e| e.iter().filter_map(|x| x["message"].as_str()).collect::<Vec<_>>().join("; "))
            .filter(|m| !m.is_empty())
            .unwrap_or_else(|| format!("Cloudflare answered {status}"));
        let code = if status == StatusCode::FORBIDDEN || status == StatusCode::UNAUTHORIZED { "cloudflare_token" } else { "cloudflare" };
        let hint = if code == "cloudflare_token" { " (check the token's permissions: Email Routing Rules, Email Routing Addresses, DNS, Zone Settings and Zone Read)" } else { "" };
        Err(AppError::Api(StatusCode::BAD_GATEWAY, code, format!("Cloudflare, while {}: {msg}{hint}", step_of(path))))
    }

    /// (zone id, account id) of the domain.
    async fn ids(&self) -> AppResult<(String, String)> {
        if let (Some(z), Some(a)) = (env("KC_CLOUDFLARE_ZONE_ID"), env("KC_CLOUDFLARE_ACCOUNT_ID")) {
            return Ok((z, a));
        }
        if let Some((d, z, a)) = IDS.lock().unwrap().clone() {
            if d == self.domain {
                return Ok((z, a));
            }
        }
        let zones = self.call(reqwest::Method::GET, &format!("/zones?name={}", self.domain), None).await?;
        let z = zones.as_array().and_then(|a| a.first()).ok_or_else(|| {
            AppError::Api(StatusCode::BAD_GATEWAY, "cloudflare_zone", format!("The Cloudflare token cannot see a zone named {}.", self.domain))
        })?;
        let zone = env("KC_CLOUDFLARE_ZONE_ID").unwrap_or_else(|| z["id"].as_str().unwrap_or_default().to_string());
        let account = env("KC_CLOUDFLARE_ACCOUNT_ID").unwrap_or_else(|| z["account"]["id"].as_str().unwrap_or_default().to_string());
        *IDS.lock().unwrap() = Some((self.domain.clone(), zone.clone(), account.clone()));
        Ok((zone, account))
    }

    async fn destinations(&self, account: &str) -> AppResult<Vec<Value>> {
        let r = self.call(reqwest::Method::GET, &format!("/accounts/{account}/email/routing/addresses?per_page=50"), None).await?;
        Ok(r.as_array().cloned().unwrap_or_default())
    }

    /// Adds the inbox unless Cloudflare already has it; true when it is verified.
    async fn ensure_destination(&self, account: &str, email: &str) -> AppResult<bool> {
        for d in self.destinations(account).await? {
            if d["email"].as_str().map(|e| e.eq_ignore_ascii_case(email)) == Some(true) {
                return Ok(!d["verified"].is_null());
            }
        }
        self.call(reqwest::Method::POST, &format!("/accounts/{account}/email/routing/addresses"), Some(json!({ "email": email }))).await?;
        Ok(false)
    }
}

/// What a call to Cloudflare was doing, for its error message.
fn step_of(path: &str) -> &'static str {
    if path.starts_with("/zones?") {
        "finding the zone (Zone: Read)"
    } else if path.contains("/email/routing/addresses") {
        "reading or changing the forwarding inboxes (Account: Email Routing Addresses)"
    } else if path.contains("/email/routing/rules") {
        "reading or changing the addresses (Zone: Email Routing Rules)"
    } else if path.ends_with("/email/routing/dns") {
        "turning Email Routing on (Zone: Zone Settings Edit and DNS Edit)"
    } else {
        "reading the Email Routing settings (Zone: Zone Settings)"
    }
}

fn need_cf(state: &AppState) -> AppResult<Cf> {
    Cf::from_env(state).ok_or_else(|| {
        AppError::Api(StatusCode::SERVICE_UNAVAILABLE, "email_not_configured", "Email addresses need KC_CLOUDFLARE_API_TOKEN on the server.".into())
    })
}

/// A Cloudflare rule as the page shows it; None for rules that are not one literal address.
pub fn route_of(r: &Value) -> Option<Value> {
    let m = r["matchers"].as_array()?.first()?;
    if m["type"] != "literal" || m["field"] != "to" {
        return None;
    }
    let action = r["actions"].as_array().and_then(|a| a.first()).cloned().unwrap_or(Value::Null);
    Some(json!({
        "id": r["id"],
        "address": m["value"],
        "name": r["name"],
        "enabled": r["enabled"].as_bool().unwrap_or(true),
        "action": action["type"],
        "forwardTo": action["value"].as_array().cloned().unwrap_or_default(),
    }))
}

fn catch_all_of(r: &Value) -> Value {
    let action = r["actions"].as_array().and_then(|a| a.first()).cloned().unwrap_or(Value::Null);
    json!({
        "enabled": r["enabled"].as_bool().unwrap_or(false),
        "action": action["type"],
        "forwardTo": action["value"].as_array().cloned().unwrap_or_default(),
    })
}

/// GET /api/admin/email
async fn overview(State(state): State<AppState>, AuthUser(user): AuthUser) -> AppResult<Json<Value>> {
    admin_only(&user)?;
    let domain = domain_of(&state.cfg.site_url);
    let Some(cf) = Cf::from_env(&state) else {
        return Ok(Json(json!({ "configured": false, "domain": domain })));
    };
    let (zone, account) = cf.ids().await?;
    let settings = cf.call(reqwest::Method::GET, &format!("/zones/{zone}/email/routing"), None).await?;
    let rules = cf.call(reqwest::Method::GET, &format!("/zones/{zone}/email/routing/rules?per_page=50"), None).await?;
    let catch_all = cf.call(reqwest::Method::GET, &format!("/zones/{zone}/email/routing/rules/catch_all"), None).await.unwrap_or(Value::Null);
    let dests = cf.destinations(&account).await?;
    let mut routes: Vec<Value> = rules.as_array().map(|a| a.iter().filter_map(route_of).collect()).unwrap_or_default();
    routes.sort_by(|a, b| a["address"].as_str().cmp(&b["address"].as_str()));
    Ok(Json(json!({
        "configured": true,
        "domain": domain,
        "enabled": settings["enabled"].as_bool().unwrap_or(false),
        "status": settings["status"],
        "routes": routes,
        "catchAll": catch_all_of(&catch_all),
        "destinations": dests.iter().map(|d| json!({ "id": d["id"], "email": d["email"], "verified": !d["verified"].is_null() })).collect::<Vec<_>>(),
    })))
}

/// POST /api/admin/email/enable (no `name`: Cloudflare takes that only for a subdomain)
async fn enable(State(state): State<AppState>, AuthUser(user): AuthUser) -> AppResult<Json<Value>> {
    admin_only(&user)?;
    let cf = need_cf(&state)?;
    let (zone, _) = cf.ids().await?;
    let r = cf.call(reqwest::Method::POST, &format!("/zones/{zone}/email/routing/dns"), Some(json!({}))).await?;
    Ok(Json(json!({ "enabled": r["enabled"].as_bool().unwrap_or(true), "status": r["status"] })))
}

#[derive(Deserialize)]
struct NewRoute {
    address: String,
    forward_to: String,
    #[serde(default)]
    name: Option<String>,
}

fn check_inbox(s: &str) -> AppResult<String> {
    let s = s.trim().to_string();
    if valid_email(&s) {
        Ok(s)
    } else {
        Err(AppError::BadRequest(format!("\"{s}\" is not an email address.")))
    }
}

/// POST /api/admin/email/routes
async fn create_route(State(state): State<AppState>, AuthUser(user): AuthUser, Json(b): Json<NewRoute>) -> AppResult<Json<Value>> {
    admin_only(&user)?;
    let cf = need_cf(&state)?;
    let address = full_address(&b.address, &cf.domain).map_err(AppError::BadRequest)?;
    let inbox = check_inbox(&b.forward_to)?;
    if inbox.eq_ignore_ascii_case(&address) {
        return Err(AppError::BadRequest("An address cannot forward to itself.".into()));
    }
    let (zone, account) = cf.ids().await?;
    let rules = cf.call(reqwest::Method::GET, &format!("/zones/{zone}/email/routing/rules?per_page=50"), None).await?;
    if rules.as_array().map(|a| a.iter().filter_map(route_of).any(|r| r["address"] == address.as_str())) == Some(true) {
        return Err(AppError::Api(StatusCode::CONFLICT, "exists", format!("{address} already exists.")));
    }
    let verified = cf.ensure_destination(&account, &inbox).await?;
    let name = b.name.filter(|n| !n.trim().is_empty()).unwrap_or_else(|| format!("{address} (Junction admin)"));
    let r = cf
        .call(
            reqwest::Method::POST,
            &format!("/zones/{zone}/email/routing/rules"),
            Some(json!({
                "name": name.chars().take(256).collect::<String>(),
                "enabled": true,
                "matchers": [{ "type": "literal", "field": "to", "value": address }],
                "actions": [{ "type": "forward", "value": [inbox] }],
            })),
        )
        .await?;
    tracing::info!("admin {} created email route {address} -> {inbox}", user.login);
    Ok(Json(json!({ "route": route_of(&r), "inboxVerified": verified })))
}

#[derive(Deserialize)]
struct RouteChange {
    #[serde(default)]
    forward_to: Option<String>,
    #[serde(default)]
    enabled: Option<bool>,
}

/// PATCH /api/admin/email/routes/{id}
async fn update_route(State(state): State<AppState>, AuthUser(user): AuthUser, Path(id): Path<String>, Json(b): Json<RouteChange>) -> AppResult<Json<Value>> {
    admin_only(&user)?;
    let cf = need_cf(&state)?;
    let id = safe_id(&id)?;
    let (zone, account) = cf.ids().await?;
    let cur = cf.call(reqwest::Method::GET, &format!("/zones/{zone}/email/routing/rules/{id}"), None).await?;
    let mut rule = json!({ "name": cur["name"], "enabled": cur["enabled"], "matchers": cur["matchers"], "actions": cur["actions"], "priority": cur["priority"] });
    let mut verified = None;
    if let Some(f) = b.forward_to {
        let inbox = check_inbox(&f)?;
        verified = Some(cf.ensure_destination(&account, &inbox).await?);
        rule["actions"] = json!([{ "type": "forward", "value": [inbox] }]);
    }
    if let Some(e) = b.enabled {
        rule["enabled"] = json!(e);
    }
    let r = cf.call(reqwest::Method::PUT, &format!("/zones/{zone}/email/routing/rules/{id}"), Some(rule)).await?;
    Ok(Json(json!({ "route": route_of(&r), "inboxVerified": verified })))
}

/// DELETE /api/admin/email/routes/{id}
async fn delete_route(State(state): State<AppState>, AuthUser(user): AuthUser, Path(id): Path<String>) -> AppResult<Json<Value>> {
    admin_only(&user)?;
    let cf = need_cf(&state)?;
    let id = safe_id(&id)?;
    let (zone, _) = cf.ids().await?;
    cf.call(reqwest::Method::DELETE, &format!("/zones/{zone}/email/routing/rules/{id}"), None).await?;
    tracing::info!("admin {} deleted email route {id}", user.login);
    Ok(Json(json!({ "deleted": id })))
}

#[derive(Deserialize)]
struct CatchAll {
    enabled: bool,
    #[serde(default)]
    forward_to: Option<String>,
}

/// PUT /api/admin/email/catch-all
async fn set_catch_all(State(state): State<AppState>, AuthUser(user): AuthUser, Json(b): Json<CatchAll>) -> AppResult<Json<Value>> {
    admin_only(&user)?;
    let cf = need_cf(&state)?;
    let (zone, account) = cf.ids().await?;
    let mut verified = None;
    let actions = match b.forward_to.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        Some(f) if b.enabled => {
            let inbox = check_inbox(f)?;
            verified = Some(cf.ensure_destination(&account, &inbox).await?);
            json!([{ "type": "forward", "value": [inbox] }])
        }
        None if b.enabled => return Err(AppError::BadRequest("Say which inbox the catch-all forwards to.".into())),
        _ => json!([{ "type": "drop" }]),
    };
    let r = cf
        .call(
            reqwest::Method::PUT,
            &format!("/zones/{zone}/email/routing/rules/catch_all"),
            Some(json!({ "name": "Catch-all (Junction admin)", "enabled": b.enabled, "matchers": [{ "type": "all" }], "actions": actions })),
        )
        .await?;
    Ok(Json(json!({ "catchAll": catch_all_of(&r), "inboxVerified": verified })))
}

#[derive(Deserialize)]
struct NewDestination {
    email: String,
}

/// POST /api/admin/email/destinations
async fn add_destination(State(state): State<AppState>, AuthUser(user): AuthUser, Json(b): Json<NewDestination>) -> AppResult<Json<Value>> {
    admin_only(&user)?;
    let cf = need_cf(&state)?;
    let inbox = check_inbox(&b.email)?;
    let (_, account) = cf.ids().await?;
    let verified = cf.ensure_destination(&account, &inbox).await?;
    Ok(Json(json!({ "email": inbox, "verified": verified })))
}

/// DELETE /api/admin/email/destinations/{id}
async fn delete_destination(State(state): State<AppState>, AuthUser(user): AuthUser, Path(id): Path<String>) -> AppResult<Json<Value>> {
    admin_only(&user)?;
    let cf = need_cf(&state)?;
    let id = safe_id(&id)?;
    let (_, account) = cf.ids().await?;
    cf.call(reqwest::Method::DELETE, &format!("/accounts/{account}/email/routing/addresses/{id}"), None).await?;
    Ok(Json(json!({ "deleted": id })))
}

/// Cloudflare ids are hex; anything else never reaches their URL.
fn safe_id(id: &str) -> AppResult<String> {
    if !id.is_empty() && id.len() <= 64 && id.chars().all(|c| c.is_ascii_alphanumeric()) {
        Ok(id.to_string())
    } else {
        Err(AppError::BadRequest("That is not a Cloudflare id.".into()))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn addresses() {
        assert_eq!(full_address("Hello", "junctioneda.com").unwrap(), "hello@junctioneda.com");
        assert_eq!(full_address("sales@junctioneda.com", "junctioneda.com").unwrap(), "sales@junctioneda.com");
        assert!(full_address("x@gmail.com", "junctioneda.com").is_err());
        assert!(full_address("a b", "junctioneda.com").is_err());
        assert!(full_address(".x", "junctioneda.com").is_err());
        assert!(valid_email("me.name+tag@gmail.com"));
        assert!(!valid_email("me@localhost"));
        assert!(!valid_email("me@@x.com"));
        assert!(!valid_email("nobody"));
    }

    #[test]
    fn domain_from_site_url() {
        if env("KC_EMAIL_DOMAIN").is_none() {
            assert_eq!(domain_of("https://junctioneda.com"), "junctioneda.com");
            assert_eq!(domain_of("https://www.Example.org:8443/x"), "example.org");
        }
    }

    #[test]
    fn rules_read() {
        let r = json!({ "id": "abc", "name": "n", "enabled": true, "matchers": [{ "type": "literal", "field": "to", "value": "hello@x.com" }],
            "actions": [{ "type": "forward", "value": ["me@gmail.com"] }] });
        let v = route_of(&r).unwrap();
        assert_eq!(v["address"], "hello@x.com");
        assert_eq!(v["forwardTo"][0], "me@gmail.com");
        assert!(route_of(&json!({ "matchers": [{ "type": "all" }] })).is_none());
        assert!(safe_id("../zones").is_err());
        assert!(step_of("/zones?name=x").contains("Zone: Read"));
        assert!(step_of("/accounts/a/email/routing/addresses").contains("Account"));
        assert_eq!(safe_id("a1b2").unwrap(), "a1b2");
    }
}
