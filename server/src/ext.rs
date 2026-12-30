//! The open extension API: how an enterprise service (junction-enterprise, a separate program under its own licence)
//! works with this server without being linked into it.  Everything here is plain HTTP and documented in
//! server/docs/extension-api.md, so anyone may write such a service.
//!
//! Configured by `KC_ENTERPRISE_URL` (where the service listens, e.g. http://junction-enterprise:8200) and `KC_ENTERPRISE_SECRET` (a
//! shared secret, 32+ characters).  Without them nothing here is reachable and the hooks do nothing.
//!
//! The service calls the server (`/api/ext/v1/...`, `Authorization: Bearer <KC_ENTERPRISE_SECRET>`):
//! - `GET  audit?after=<id>&limit=` — every team's audit events in order, to archive, export and stream to a SIEM.
//! - `POST users` — find or make the account for an identity (a SAML connection's or SCIM's); `PATCH users/{id}`
//!   changes name and email or deactivates it (`active: false`: no more sign-in, no token works); `GET users/{id}`.
//! - `POST sessions` `{userId, next}` — a one-time sign-in link for that account (after SAML sign-in).
//! - `GET teams`, `GET teams/{id}`, `PUT|DELETE teams/{id}/members/{user}` (role, customRole), `GET|PUT
//!   teams/{id}/policies`, `GET|PUT teams/{id}/roles`, `PUT teams/{id}/sso-domains`.
//! - `GET projects/{id}`, `GET projects/{id}/files` — the project and the newest stored copy of each file.
//! - `POST projects/{id}/releases` `{userId, revision, notes}` — release as that person once approved.
//!
//! The server calls the service:
//! - `GET  {KC_ENTERPRISE_URL}/v1/licence` — what the licence covers (cached for five minutes), shown to admins.
//! - `POST {KC_ENTERPRISE_URL}/v1/hooks/release` — before a release: `{allow, reason, url}`; a held release answers 409
//!   `approval_required` with the link to the approval.  When the service cannot be reached, releases of team
//!   projects wait (503) rather than slip past an approval.
//! - `/enterprise/*` in the browser is passed through to the service, with `X-Junction-User: <id>:<login>:<unix>:<hmac>`
//!   (HMAC-SHA256 under the shared secret) naming the signed-in person, so its pages share this site and session.
use std::sync::Mutex;
use std::time::{Duration, Instant};

use axum::body::Bytes;
use axum::extract::{FromRequestParts, Path, Query, State};
use axum::http::request::Parts;
use axum::http::{HeaderMap, Method, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post, put};
use axum_extra::extract::cookie::CookieJar;
use axum::{Json, Router};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sqlx::Row;
use uuid::Uuid;

use crate::access::Policies;
use crate::auth;
use crate::error::{AppError, AppResult};
use crate::persist::{self, User};
use crate::teams::TeamRole;
use crate::AppState;

const KIND_EXT_LOGIN: &str = "ext_login";

pub struct Enterprise {
    pub url: String,
    pub secret: String,
}

/// The enterprise service, when one is configured.
pub fn configured() -> Option<Enterprise> {
    let url = std::env::var("KC_ENTERPRISE_URL").ok().filter(|v| !v.trim().is_empty())?;
    let secret = std::env::var("KC_ENTERPRISE_SECRET").ok().filter(|v| v.len() >= 32)?;
    Some(Enterprise { url: url.trim_end_matches('/').to_string(), secret })
}

fn same(a: &[u8], b: &[u8]) -> bool {
    a.len() == b.len() && a.iter().zip(b).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0
}

/// The person `X-Junction-User` names: `<id>:<login>:<unix>:<hex hmac of the first three>`.
pub fn sign_user(secret: &str, id: i64, login: &str, now: i64) -> String {
    let head = format!("{id}:{login}:{now}");
    let mac = crate::secrets::hmac_sha256(secret.as_bytes(), head.as_bytes());
    format!("{head}:{}", mac.iter().map(|b| format!("{b:02x}")).collect::<String>())
}

/// Extractor: a call from the enterprise service.
pub struct ExtCaller;

impl FromRequestParts<AppState> for ExtCaller {
    type Rejection = AppError;
    async fn from_request_parts(parts: &mut Parts, _: &AppState) -> Result<Self, Self::Rejection> {
        let enterprise = configured().ok_or(AppError::NotFound)?;
        let got = parts.headers.get(axum::http::header::AUTHORIZATION).and_then(|v| v.to_str().ok()).and_then(|v| v.strip_prefix("Bearer ")).unwrap_or("");
        if same(got.as_bytes(), enterprise.secret.as_bytes()) { Ok(ExtCaller) } else { Err(AppError::Unauthorized) }
    }
}

pub fn routes() -> Router<AppState> {
    Router::new()
        .route("/api/ext/v1/health", get(health))
        .route("/api/ext/v1/audit", get(audit))
        .route("/api/ext/v1/users", post(upsert_user))
        .route("/api/ext/v1/users/{id}", get(get_user).patch(patch_user))
        .route("/api/ext/v1/sessions", post(session))
        .route("/api/ext/v1/teams", get(teams))
        .route("/api/ext/v1/teams/{id}", get(team))
        .route("/api/ext/v1/teams/{id}/members/{user}", put(set_member).delete(remove_member))
        .route("/api/ext/v1/teams/{id}/policies", get(get_policies).put(put_policies))
        .route("/api/ext/v1/teams/{id}/roles", get(get_roles).put(put_roles))
        .route("/api/ext/v1/teams/{id}/sso-domains", get(get_sso_domains).put(put_sso_domains))
        .route("/api/ext/v1/projects/{id}", get(project))
        .route("/api/ext/v1/projects/{id}/files", get(files))
        .route("/api/ext/v1/projects/{id}/releases", post(release))
        .route("/auth/ext/{code}", get(ext_login))
        .route("/api/enterprise", get(enterprise))
        .route("/enterprise", get(proxy).post(proxy))
        .route("/enterprise/{*rest}", get(proxy).post(proxy).put(proxy).patch(proxy).delete(proxy))
}

async fn health(_: ExtCaller) -> Json<Value> {
    Json(json!({ "ok": true, "api": 1, "version": env!("CARGO_PKG_VERSION") }))
}

#[derive(Deserialize)]
pub struct AuditQuery {
    #[serde(default)]
    after: i64,
    limit: Option<i64>,
}

async fn audit(_: ExtCaller, State(state): State<AppState>, Query(q): Query<AuditQuery>) -> AppResult<Json<Value>> {
    let rows = sqlx::query(
        "SELECT a.id, a.team_id, a.action, a.target, a.meta, a.created_at, a.actor_id, u.login, u.email
         FROM team_audit a LEFT JOIN users u ON u.id = a.actor_id WHERE a.id > $1 ORDER BY a.id LIMIT $2",
    )
    .bind(q.after)
    .bind(q.limit.unwrap_or(500).clamp(1, 5000))
    .fetch_all(&state.pool)
    .await?;
    let events: Vec<Value> = rows
        .iter()
        .map(|r| json!({ "id": r.get::<i64, _>("id"), "teamId": r.get::<Uuid, _>("team_id"), "action": r.get::<String, _>("action"),
                         "target": r.get::<String, _>("target"), "meta": r.get::<Value, _>("meta"),
                         "actor": { "id": r.get::<Option<i64>, _>("actor_id"), "login": r.get::<Option<String>, _>("login"), "email": r.get::<Option<String>, _>("email") },
                         "at": r.get::<chrono::DateTime<chrono::Utc>, _>("created_at").to_rfc3339() }))
        .collect();
    let last = events.last().and_then(|e| e["id"].as_i64()).unwrap_or(q.after);
    Ok(Json(json!({ "events": events, "next": last })))
}

fn user_json(u: &User, disabled: bool) -> Value {
    json!({ "id": u.id, "login": u.login, "name": u.name, "email": u.email, "active": !disabled })
}

async fn disabled(state: &AppState, id: i64) -> AppResult<bool> {
    Ok(sqlx::query_scalar::<_, bool>("SELECT disabled_at IS NOT NULL FROM users WHERE id = $1").bind(id).fetch_optional(&state.pool).await?.unwrap_or(false))
}

#[derive(Deserialize)]
pub struct UpsertUser {
    /// `saml:<connection>` or `scim`.
    provider: String,
    subject: String,
    email: Option<String>,
    name: Option<String>,
    /// The identity provider vouches for the email (SAML and SCIM from a company's own directory do).
    /// Only for a domain the service proved the company owns; links an existing account with that email.
    #[serde(default)]
    email_verified: bool,
}

async fn upsert_user(_: ExtCaller, State(state): State<AppState>, Json(b): Json<UpsertUser>) -> AppResult<Json<Value>> {
    let ok = b.provider == "scim" || (b.provider.strip_prefix("saml:").is_some_and(|c| !c.is_empty() && c.len() <= 63 && c.chars().all(|x| x.is_ascii_lowercase() || x.is_ascii_digit() || x == '-')));
    if !ok || b.subject.trim().is_empty() || b.subject.len() > 512 {
        return Err(AppError::BadRequest("provider is saml:<connection> or scim, and subject is the person's id there".into()));
    }
    // A server admin's account is never taken over through a company's directory.
    let mut trusted = b.email_verified;
    if let (true, Some(e)) = (trusted, b.email.as_deref()) {
        let logins: Vec<String> = sqlx::query_scalar("SELECT login FROM users WHERE lower(email) = lower($1)").bind(e.trim()).fetch_all(&state.pool).await?;
        if logins.iter().any(|l| crate::plugins::is_admin(l)) {
            trusted = false;
        }
    }
    let info = crate::oidc::UserInfo { sub: b.subject.trim().to_string(), email: b.email.clone(), email_verified: Some(trusted), name: b.name.clone(), picture: None };
    let user = crate::oidc::account_for_provider(&state.pool, &b.provider, &info, trusted).await?;
    if trusted {
        if let Some(e) = b.email.as_deref() {
            persist::fill_pending_grants(&state.pool, user.id, &user.login, &[e.to_string()]).await?;
        }
    }
    let off = disabled(&state, user.id).await?;
    Ok(Json(user_json(&user, off)))
}

async fn get_user(_: ExtCaller, State(state): State<AppState>, Path(id): Path<i64>) -> AppResult<Json<Value>> {
    let u = persist::get_user(&state.pool, id).await?.ok_or(AppError::NotFound)?;
    let teams = sqlx::query("SELECT team_id, role, custom_role FROM team_members WHERE user_id = $1").bind(id).fetch_all(&state.pool).await?;
    let mut j = user_json(&u, disabled(&state, id).await?);
    j["teams"] = teams.iter().map(|r| json!({ "teamId": r.get::<Uuid, _>("team_id"), "role": r.get::<String, _>("role"), "customRole": r.get::<Option<String>, _>("custom_role") })).collect();
    j["admin"] = json!(crate::plugins::is_admin(&u.login));
    Ok(Json(j))
}

#[derive(Deserialize)]
pub struct PatchUser {
    active: Option<bool>,
    name: Option<String>,
    email: Option<String>,
}

async fn patch_user(_: ExtCaller, State(state): State<AppState>, Path(id): Path<i64>, Json(b): Json<PatchUser>) -> AppResult<Json<Value>> {
    persist::get_user(&state.pool, id).await?.ok_or(AppError::NotFound)?;
    sqlx::query(
        "UPDATE users SET name = COALESCE($2, name), email = COALESCE($3, email),
                          disabled_at = CASE WHEN $4::bool IS NULL THEN disabled_at WHEN $4 THEN NULL ELSE COALESCE(disabled_at, now()) END
         WHERE id = $1",
    )
    .bind(id)
    .bind(b.name.as_deref())
    .bind(b.email.as_deref())
    .bind(b.active)
    .execute(&state.pool)
    .await?;
    if b.active == Some(false) {
        // Their live sessions on documents go too.
        state.access_changed();
    }
    let u = persist::get_user(&state.pool, id).await?.ok_or(AppError::NotFound)?;
    Ok(Json(user_json(&u, disabled(&state, id).await?)))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionBody {
    user_id: i64,
    next: Option<String>,
}

#[derive(Serialize, Deserialize)]
struct PendingExt {
    user_id: i64,
    next: String,
}

async fn session(_: ExtCaller, State(state): State<AppState>, Json(b): Json<SessionBody>) -> AppResult<Json<Value>> {
    persist::get_user(&state.pool, b.user_id).await?.ok_or(AppError::NotFound)?;
    if disabled(&state, b.user_id).await? {
        return Err(AppError::Api(StatusCode::FORBIDDEN, "user_disabled", "that account is deactivated".into()));
    }
    let code = auth::random_token();
    auth::pending_put(&state, KIND_EXT_LOGIN, &code, &PendingExt { user_id: b.user_id, next: auth::sanitize_next(b.next.as_deref()) }).await?;
    Ok(Json(json!({ "url": format!("{}/auth/ext/{code}", state.cfg.public_url.trim_end_matches('/')) })))
}

/// The one-time link a session hands out: sets the session cookie, then on to `next`.
async fn ext_login(State(state): State<AppState>, Path(code): Path<String>, jar: CookieJar) -> AppResult<Response> {
    let p: PendingExt = auth::pending_take(&state, KIND_EXT_LOGIN, &code).await?.ok_or_else(|| AppError::BadRequest("that sign-in link was used or has expired".into()))?;
    let user = persist::get_user(&state.pool, p.user_id).await?.ok_or(AppError::NotFound)?;
    crate::demo::ensure_quietly(&state, user.id).await;
    auth::finish_login(&state, jar, user, auth::PendingLogin { next: p.next, desktop: None, return_origin: None, connect: None }).await
}

/// SSO enforcement: where someone with this email must sign in instead (their company's SAML connection).
pub async fn sso_required(state: &AppState, email: Option<&str>, next: &str) -> AppResult<Option<String>> {
    if configured().is_none() {
        return Ok(None);
    }
    let Some(domain) = email.and_then(|e| e.rsplit_once('@')).map(|(_, d)| d.trim().to_ascii_lowercase()) else { return Ok(None) };
    let hit: Option<String> = sqlx::query_scalar("SELECT connection FROM sso_domains WHERE domain = $1 AND enforce").bind(&domain).fetch_optional(&state.pool).await?;
    Ok(hit.map(|c| format!("/enterprise/saml/{}/start?next={}", auth::urlencode(&c), auth::urlencode(next))))
}

/// Whether an account was turned off (SCIM).
pub async fn is_disabled(pool: &sqlx::PgPool, id: i64) -> Result<bool, sqlx::Error> {
    Ok(sqlx::query_scalar::<_, bool>("SELECT disabled_at IS NOT NULL FROM users WHERE id = $1").bind(id).fetch_optional(pool).await?.unwrap_or(false))
}

async fn teams(_: ExtCaller, State(state): State<AppState>) -> AppResult<Json<Value>> {
    let rows = sqlx::query("SELECT id, name, slug, policies FROM teams WHERE deleted_at IS NULL ORDER BY lower(name)").fetch_all(&state.pool).await?;
    Ok(Json(json!({ "teams": rows.iter().map(|r| json!({ "id": r.get::<Uuid, _>("id"), "name": r.get::<String, _>("name"), "slug": r.get::<String, _>("slug") })).collect::<Vec<_>>() })))
}

async fn team(_: ExtCaller, State(state): State<AppState>, Path(id): Path<Uuid>) -> AppResult<Json<Value>> {
    let t = sqlx::query("SELECT name, slug, policies FROM teams WHERE id = $1 AND deleted_at IS NULL").bind(id).fetch_optional(&state.pool).await?.ok_or(AppError::NotFound)?;
    let members = sqlx::query(
        "SELECT u.id, u.login, u.name, u.email, m.role, m.custom_role, u.disabled_at IS NOT NULL AS off FROM team_members m JOIN users u ON u.id = m.user_id WHERE m.team_id = $1 ORDER BY lower(u.login)",
    )
    .bind(id)
    .fetch_all(&state.pool)
    .await?;
    let projects = sqlx::query("SELECT id, name FROM projects WHERE team_id = $1 AND deleted_at IS NULL AND parent_id IS NULL ORDER BY lower(name)").bind(id).fetch_all(&state.pool).await?;
    Ok(Json(json!({
        "id": id, "name": t.get::<String, _>("name"), "slug": t.get::<String, _>("slug"), "policies": Policies::from_json(&t.get::<Value, _>("policies")).to_json(),
        "members": members.iter().map(|r| json!({ "id": r.get::<i64, _>("id"), "login": r.get::<String, _>("login"), "name": r.get::<Option<String>, _>("name"),
            "email": r.get::<Option<String>, _>("email"), "role": r.get::<String, _>("role"), "customRole": r.get::<Option<String>, _>("custom_role"), "active": !r.get::<bool, _>("off") })).collect::<Vec<_>>(),
        "projects": projects.iter().map(|r| json!({ "id": r.get::<Uuid, _>("id"), "name": r.get::<String, _>("name") })).collect::<Vec<_>>(),
    })))
}

async fn team_exists(state: &AppState, id: Uuid) -> AppResult<()> {
    let ok: bool = sqlx::query_scalar("SELECT EXISTS (SELECT 1 FROM teams WHERE id = $1 AND deleted_at IS NULL)").bind(id).fetch_one(&state.pool).await?;
    if ok { Ok(()) } else { Err(AppError::NotFound) }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MemberBody {
    role: String,
    custom_role: Option<String>,
}

async fn set_member(_: ExtCaller, State(state): State<AppState>, Path((id, user)): Path<(Uuid, i64)>, Json(b): Json<MemberBody>) -> AppResult<Json<Value>> {
    team_exists(&state, id).await?;
    persist::get_user(&state.pool, user).await?.ok_or(AppError::NotFound)?;
    let role = TeamRole::parse(&b.role).ok_or_else(|| AppError::BadRequest("role is owner, admin, member or guest".into()))?;
    let custom = b.custom_role.as_deref().map(str::trim).filter(|c| !c.is_empty());
    if let Some(c) = custom {
        let ok: bool = sqlx::query_scalar("SELECT EXISTS (SELECT 1 FROM team_roles WHERE team_id = $1 AND name = $2)").bind(id).bind(c).fetch_one(&state.pool).await?;
        if !ok {
            return Err(AppError::BadRequest(format!("the team has no role {c}")));
        }
    }
    let was: Option<String> = sqlx::query_scalar("SELECT role FROM team_members WHERE team_id = $1 AND user_id = $2").bind(id).bind(user).fetch_optional(&state.pool).await?;
    if was.as_deref() == Some("owner") && role != TeamRole::Owner {
        let owners: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM team_members WHERE team_id = $1 AND role = 'owner'").bind(id).fetch_one(&state.pool).await?;
        if owners <= 1 {
            return Err(AppError::Api(StatusCode::CONFLICT, "last_owner", "a team keeps at least one owner".into()));
        }
    }
    sqlx::query(
        "INSERT INTO team_members (team_id, user_id, role, custom_role) VALUES ($1, $2, $3, $4)
         ON CONFLICT (team_id, user_id) DO UPDATE SET role = EXCLUDED.role, custom_role = EXCLUDED.custom_role",
    )
    .bind(id).bind(user).bind(role.as_str()).bind(custom)
    .execute(&state.pool)
    .await?;
    crate::teams::audit(&state.pool, id, None, if was.is_some() { "member.role" } else { "member.join" }, &user.to_string(),
        json!({ "from": was, "to": role.as_str(), "customRole": custom, "via": "directory" })).await;
    state.access_changed();
    crate::billing::sync_seats(&state, id).await;
    Ok(Json(json!({ "ok": true })))
}

async fn remove_member(_: ExtCaller, State(state): State<AppState>, Path((id, user)): Path<(Uuid, i64)>) -> AppResult<Json<Value>> {
    let was: Option<String> = sqlx::query_scalar("SELECT role FROM team_members WHERE team_id = $1 AND user_id = $2").bind(id).bind(user).fetch_optional(&state.pool).await?;
    let Some(was) = was else { return Err(AppError::NotFound) };
    if was == "owner" {
        let owners: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM team_members WHERE team_id = $1 AND role = 'owner'").bind(id).fetch_one(&state.pool).await?;
        if owners <= 1 {
            return Err(AppError::Api(StatusCode::CONFLICT, "last_owner", "a team keeps at least one owner".into()));
        }
    }
    sqlx::query("DELETE FROM team_members WHERE team_id = $1 AND user_id = $2").bind(id).bind(user).execute(&state.pool).await?;
    crate::teams::audit(&state.pool, id, None, "member.remove", &user.to_string(), json!({ "role": was, "via": "directory" })).await;
    state.access_changed();
    crate::billing::sync_seats(&state, id).await;
    Ok(Json(json!({ "ok": true })))
}

async fn get_policies(_: ExtCaller, State(state): State<AppState>, Path(id): Path<Uuid>) -> AppResult<Json<Value>> {
    let v: Value = sqlx::query_scalar("SELECT policies FROM teams WHERE id = $1 AND deleted_at IS NULL").bind(id).fetch_optional(&state.pool).await?.ok_or(AppError::NotFound)?;
    Ok(Json(Policies::from_json(&v).to_json()))
}

async fn put_policies(_: ExtCaller, State(state): State<AppState>, Path(id): Path<Uuid>, Json(b): Json<Value>) -> AppResult<Json<Value>> {
    team_exists(&state, id).await?;
    let p = Policies::from_json(&b);
    if p.invite_domains.len() > 50 || p.invite_domains.iter().any(|d| !d.contains('.') || d.len() > 253) {
        return Err(AppError::BadRequest("inviteDomains is up to 50 domains such as acme.com".into()));
    }
    let v = p.to_json();
    sqlx::query("UPDATE teams SET policies = $2 WHERE id = $1").bind(id).bind(&v).execute(&state.pool).await?;
    crate::teams::audit(&state.pool, id, None, "team.policies", "", v.clone()).await;
    state.access_changed();
    Ok(Json(v))
}

async fn get_roles(_: ExtCaller, State(state): State<AppState>, Path(id): Path<Uuid>) -> AppResult<Json<Value>> {
    team_exists(&state, id).await?;
    let rows = sqlx::query("SELECT name, base_role, can_share, can_copy, can_release, can_manage, description FROM team_roles WHERE team_id = $1 ORDER BY name").bind(id).fetch_all(&state.pool).await?;
    Ok(Json(json!({ "roles": rows.iter().map(|r| json!({ "name": r.get::<String, _>("name"), "baseRole": r.get::<String, _>("base_role"),
        "share": r.get::<bool, _>("can_share"), "copy": r.get::<bool, _>("can_copy"), "release": r.get::<bool, _>("can_release"),
        "manage": r.get::<bool, _>("can_manage"), "description": r.get::<String, _>("description") })).collect::<Vec<_>>() })))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RoleDef {
    name: String,
    base_role: String,
    #[serde(default)]
    share: bool,
    #[serde(default)]
    copy: bool,
    #[serde(default)]
    release: bool,
    #[serde(default)]
    manage: bool,
    #[serde(default)]
    description: String,
}

/// Replace the team's custom roles.  Members holding a role that is gone go back to the team's member role.
async fn put_roles(_: ExtCaller, State(state): State<AppState>, Path(id): Path<Uuid>, Json(b): Json<Vec<RoleDef>>) -> AppResult<Json<Value>> {
    team_exists(&state, id).await?;
    if b.len() > 50 {
        return Err(AppError::BadRequest("up to 50 roles".into()));
    }
    for r in &b {
        let n = r.name.trim();
        if n.is_empty() || n.len() > 40 || ["owner", "admin", "member", "guest", "viewer", "commenter", "editor"].contains(&n.to_ascii_lowercase().as_str()) {
            return Err(AppError::BadRequest(format!("\"{n}\" cannot be a custom role's name")));
        }
        if !["viewer", "commenter", "editor"].contains(&r.base_role.as_str()) {
            return Err(AppError::BadRequest("baseRole is viewer, commenter or editor".into()));
        }
    }
    let mut tx = state.pool.begin().await?;
    sqlx::query("DELETE FROM team_roles WHERE team_id = $1").bind(id).execute(&mut *tx).await?;
    for r in &b {
        sqlx::query("INSERT INTO team_roles (team_id, name, base_role, can_share, can_copy, can_release, can_manage, description) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)")
            .bind(id).bind(r.name.trim()).bind(&r.base_role).bind(r.share).bind(r.copy).bind(r.release).bind(r.manage).bind(r.description.trim())
            .execute(&mut *tx).await?;
    }
    sqlx::query("UPDATE team_members m SET custom_role = NULL WHERE m.team_id = $1 AND m.custom_role IS NOT NULL
                 AND NOT EXISTS (SELECT 1 FROM team_roles r WHERE r.team_id = m.team_id AND r.name = m.custom_role)")
        .bind(id).execute(&mut *tx).await?;
    tx.commit().await?;
    crate::teams::audit(&state.pool, id, None, "team.roles", "", json!({ "roles": b.iter().map(|r| r.name.trim()).collect::<Vec<_>>() })).await;
    state.access_changed();
    crate::billing::sync_seats(&state, id).await;
    Ok(Json(json!({ "ok": true, "roles": b.len() })))
}

async fn get_sso_domains(_: ExtCaller, State(state): State<AppState>, Path(id): Path<Uuid>) -> AppResult<Json<Value>> {
    let rows = sqlx::query("SELECT domain, connection, enforce FROM sso_domains WHERE team_id = $1 ORDER BY domain").bind(id).fetch_all(&state.pool).await?;
    Ok(Json(json!({ "domains": rows.iter().map(|r| json!({ "domain": r.get::<String, _>("domain"), "connection": r.get::<String, _>("connection"), "enforce": r.get::<bool, _>("enforce") })).collect::<Vec<_>>() })))
}

#[derive(Deserialize)]
pub struct SsoDomain {
    domain: String,
    connection: String,
    #[serde(default)]
    enforce: bool,
}

/// Replace the team's SSO domains.  A domain belongs to one team.
async fn put_sso_domains(_: ExtCaller, State(state): State<AppState>, Path(id): Path<Uuid>, Json(b): Json<Vec<SsoDomain>>) -> AppResult<Json<Value>> {
    team_exists(&state, id).await?;
    let mut tx = state.pool.begin().await?;
    sqlx::query("DELETE FROM sso_domains WHERE team_id = $1").bind(id).execute(&mut *tx).await?;
    for d in &b {
        let domain = crate::teams::clean_domain(&d.domain).map_err(AppError::BadRequest)?;
        let conn = d.connection.trim();
        if domain.is_empty() || conn.is_empty() || conn.len() > 63 || !conn.chars().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-') {
            return Err(AppError::BadRequest("each entry is {domain, connection, enforce}".into()));
        }
        let other: Option<Uuid> = sqlx::query_scalar("SELECT team_id FROM sso_domains WHERE domain = $1").bind(&domain).fetch_optional(&mut *tx).await?;
        if other.is_some() {
            return Err(AppError::Api(StatusCode::CONFLICT, "domain_taken", format!("{domain} already signs in through another team")));
        }
        sqlx::query("INSERT INTO sso_domains (domain, team_id, connection, enforce) VALUES ($1, $2, $3, $4)").bind(&domain).bind(id).bind(d.connection.trim()).bind(d.enforce).execute(&mut *tx).await?;
    }
    tx.commit().await?;
    crate::teams::audit(&state.pool, id, None, "team.sso", "", json!({ "domains": b.iter().map(|d| json!({ "domain": d.domain, "enforce": d.enforce })).collect::<Vec<_>>() })).await;
    Ok(Json(json!({ "ok": true })))
}

async fn project(_: ExtCaller, State(state): State<AppState>, Path(id): Path<Uuid>) -> AppResult<Json<Value>> {
    let r = sqlx::query("SELECT p.id, p.name, p.team_id, p.owner_id, u.login FROM projects p JOIN users u ON u.id = p.owner_id WHERE p.id = $1 AND p.deleted_at IS NULL")
        .bind(id).fetch_optional(&state.pool).await?.ok_or(AppError::NotFound)?;
    let releases = sqlx::query("SELECT revision, state, created_at FROM project_releases WHERE project_id = $1 ORDER BY created_at DESC").bind(id).fetch_all(&state.pool).await?;
    Ok(Json(json!({ "id": id, "name": r.get::<String, _>("name"), "teamId": r.get::<Option<Uuid>, _>("team_id"),
        "owner": { "id": r.get::<i64, _>("owner_id"), "login": r.get::<String, _>("login") },
        "releases": releases.iter().map(|x| json!({ "revision": x.get::<String, _>("revision"), "state": x.get::<String, _>("state"), "at": x.get::<chrono::DateTime<chrono::Utc>, _>("created_at").to_rfc3339() })).collect::<Vec<_>>() })))
}

#[derive(Deserialize)]
pub struct FilesQuery {
    /// A released revision: the files as they were kept at that release.
    release: Option<String>,
}

/// The newest stored copy of each file, or with `?release=` the copy kept at that release.  The server
/// keeps whole copies (snapshots) plus the edits after them and does not replay edits itself, so each
/// file says `exact: false` when edits came after the copy it returns.
async fn files(_: ExtCaller, State(state): State<AppState>, Path(id): Path<Uuid>, Query(q): Query<FilesQuery>) -> AppResult<Json<Value>> {
    if let Some(rev) = q.release.as_deref() {
        let vid: Option<Uuid> = sqlx::query_scalar("SELECT version_id FROM project_releases WHERE project_id = $1 AND revision = $2")
            .bind(id).bind(rev.trim()).fetch_optional(&state.pool).await?.flatten();
        let Some(vid) = vid else { return Err(AppError::NotFound) };
        let rows = sqlx::query("SELECT vd.doc_id, vd.path, vd.snap_seq, vd.seq, d.doc_type FROM version_docs vd JOIN documents d ON d.id = vd.doc_id WHERE vd.version_id = $1 AND d.project_id = $2 ORDER BY vd.path")
            .bind(vid).bind(id).fetch_all(&state.pool).await?;
        let mut out = Vec::new();
        for r in rows {
            let doc: Uuid = r.get("doc_id");
            let (snap, seq): (i64, i64) = (r.get("snap_seq"), r.get("seq"));
            let content = persist::snapshot_at(&state.pool, doc, snap).await?.map(|b| String::from_utf8_lossy(&b).into_owned());
            out.push(json!({ "docId": doc, "path": r.get::<String, _>("path"), "docType": r.get::<String, _>("doc_type"), "seq": seq, "snapSeq": snap, "exact": snap == seq, "content": content }));
        }
        return Ok(Json(json!({ "release": rev.trim(), "files": out })));
    }
    let docs = persist::project_documents(&state.pool, id).await?;
    let mut out = Vec::new();
    for d in docs {
        let content = persist::latest_snapshot(&state.pool, d.id).await?.map(|(seq, b)| (seq, String::from_utf8_lossy(&b).into_owned()));
        let head = persist::head_seq(&state.pool, d.id).await?;
        out.push(json!({ "docId": d.id, "path": d.path, "docType": d.doc_type, "seq": content.as_ref().map(|c| c.0), "exact": content.as_ref().is_some_and(|c| c.0 >= head), "content": content.map(|c| c.1) }));
    }
    Ok(Json(json!({ "files": out })))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReleaseBody {
    user_id: i64,
    revision: String,
    #[serde(default)]
    notes: String,
}

async fn release(_: ExtCaller, State(state): State<AppState>, Path(id): Path<Uuid>, Json(b): Json<ReleaseBody>) -> AppResult<Json<Value>> {
    let user = persist::get_user(&state.pool, b.user_id).await?.ok_or(AppError::NotFound)?;
    let out = crate::lifecycle::release_approved(&state, &user, id, &b.revision, &b.notes).await?;
    if let Some(team) = crate::teams::team_of_project(&state.pool, id).await? {
        crate::teams::audit(&state.pool, team, Some(user.id), "release.create", &b.revision, json!({ "project": id, "approved": true })).await;
    }
    Ok(Json(out))
}

/// For the web app: whether an enterprise service is attached, what its licence covers, and where its
/// admin pages are.  Licence details go to server admins and team owners and admins only.
async fn enterprise(State(state): State<AppState>, crate::auth::AuthUser(user): crate::auth::AuthUser) -> AppResult<Json<Value>> {
    if configured().is_none() {
        return Ok(Json(json!({ "enabled": false })));
    }
    let manages: bool = sqlx::query_scalar("SELECT EXISTS (SELECT 1 FROM team_members WHERE user_id = $1 AND role IN ('owner', 'admin'))").bind(user.id).fetch_one(&state.pool).await?;
    let admin = manages || crate::plugins::is_admin(&user.login);
    let lic = if admin { licence().await } else { None };
    Ok(Json(json!({ "enabled": true, "admin": admin, "adminUrl": "/enterprise/admin", "licence": lic })))
}

// ---------- the server calling the service ----------

static LICENCE: Mutex<Option<(Instant, Value)>> = Mutex::new(None);

/// What the service's licence covers (`{valid, licensee, features, seats, expires}`), cached five minutes.
pub async fn licence() -> Option<Value> {
    let enterprise = configured()?;
    if let Some((at, v)) = LICENCE.lock().ok()?.as_ref() {
        if at.elapsed() < Duration::from_secs(300) {
            return Some(v.clone());
        }
    }
    let v: Value = reqwest::Client::new().get(format!("{}/v1/licence", enterprise.url)).bearer_auth(&enterprise.secret).timeout(Duration::from_secs(5)).send().await.ok()?.json().await.ok()?;
    if let Ok(mut g) = LICENCE.lock() {
        *g = Some((Instant::now(), v.clone()));
    }
    Some(v)
}

/// Before a release: ask the service whether it may go out now.  `Some(err)` holds it.
pub async fn release_gate(state: &AppState, project: Uuid, user: &User, revision: &str, notes: &str) -> AppResult<Option<AppError>> {
    let Some(enterprise) = configured() else { return Ok(None) };
    let Some(team) = crate::teams::team_of_project(&state.pool, project).await? else { return Ok(None) };
    let body = json!({ "projectId": project, "teamId": team, "revision": revision.trim(), "notes": notes, "user": { "id": user.id, "login": user.login } });
    let resp = reqwest::Client::new().post(format!("{}/v1/hooks/release", enterprise.url)).bearer_auth(&enterprise.secret).json(&body).timeout(Duration::from_secs(15)).send().await;
    let answer: Option<Value> = match resp {
        Ok(r) if r.status().is_success() => r.json().await.ok(),
        // No approvals in this service, or its licence does not cover them: nothing to wait for.
        Ok(r) if matches!(r.status().as_u16(), 402 | 404) => return Ok(None),
        _ => None,
    };
    let Some(a) = answer else {
        return Ok(Some(AppError::Api(StatusCode::SERVICE_UNAVAILABLE, "approval_service_unreachable",
            "The approval service did not answer, so the release waits. Try again in a moment.".into())));
    };
    if a.get("allow").and_then(Value::as_bool).unwrap_or(false) {
        return Ok(None);
    }
    let reason = a.get("reason").and_then(Value::as_str).unwrap_or("This release needs approval first.");
    let url = a.get("url").and_then(Value::as_str).map(|u| format!(" {u}")).unwrap_or_default();
    Ok(Some(AppError::Api(StatusCode::CONFLICT, "approval_required", format!("{reason}{url}"))))
}

/// After any release of a team project: tell the service (`POST {Enterprise}/v1/hooks/released`), in the background.
pub fn released(state: &AppState, project: Uuid, user_id: i64, revision: &str) {
    let Some(enterprise) = configured() else { return };
    let (pool, revision) = (state.pool.clone(), revision.to_string());
    tokio::spawn(async move {
        let Ok(Some(team)) = crate::teams::team_of_project(&pool, project).await else { return };
        let body = json!({ "projectId": project, "teamId": team, "revision": revision, "userId": user_id });
        for wait in [0u64, 2, 10, 60] {
            tokio::time::sleep(Duration::from_secs(wait)).await;
            match reqwest::Client::new().post(format!("{}/v1/hooks/released", enterprise.url)).bearer_auth(&enterprise.secret).json(&body).timeout(Duration::from_secs(15)).send().await {
                Ok(r) if r.status().is_success() || matches!(r.status().as_u16(), 402 | 404) => return,
                _ => {}
            }
        }
        tracing::warn!("the enterprise service did not hear of release {revision} of {project}");
    });
}

/// `/enterprise/*`: the service's own pages and endpoints, on this site, with the signed-in person named.
async fn proxy(State(state): State<AppState>, crate::auth::MaybeAuthUser(user): crate::auth::MaybeAuthUser, method: Method, headers: HeaderMap, uri: axum::http::Uri, body: Bytes) -> AppResult<Response> {
    let Some(enterprise) = configured() else { return Err(AppError::NotFound) };
    let path = uri.path_and_query().map(|p| p.as_str()).unwrap_or("/enterprise");
    let mut rb = reqwest::Client::builder().redirect(reqwest::redirect::Policy::none()).build().map_err(|e| anyhow::anyhow!("{e}"))?
        .request(reqwest::Method::from_bytes(method.as_str().as_bytes()).map_err(|_| AppError::BadRequest("method".into()))?, format!("{}{}", enterprise.url, path))
        .timeout(Duration::from_secs(60));
    for h in ["content-type", "accept", "user-agent"] {
        if let Some(v) = headers.get(h).and_then(|v| v.to_str().ok()) {
            rb = rb.header(h, v);
        }
    }
    // The person signed in here (session cookie, or a Junction token as the assistant sends) is named to the
    // service; a bearer token that is not ours (a SCIM client's, a part-library token) is the service's business.
    match user {
        Some(user) => rb = rb.header("x-junction-user", sign_user(&enterprise.secret, user.id, &user.login, chrono::Utc::now().timestamp())),
        None if path.starts_with("/enterprise/scim/") || path.starts_with("/enterprise/api/") => {
            if let Some(v) = headers.get(axum::http::header::AUTHORIZATION).and_then(|v| v.to_str().ok()) {
                rb = rb.header("authorization", v);
            }
        }
        None => {}
    }
    rb = rb.header("x-junction-origin", state.cfg.public_url.trim_end_matches('/'));
    let r = rb.body(body).send().await.map_err(|e| AppError::Api(StatusCode::BAD_GATEWAY, "enterprise_unreachable", format!("the enterprise service did not answer: {e}")))?;
    let status = StatusCode::from_u16(r.status().as_u16()).unwrap_or(StatusCode::BAD_GATEWAY);
    let mut out = axum::http::Response::builder().status(status);
    for h in ["content-type", "location", "content-disposition", "cache-control"] {
        if let Some(v) = r.headers().get(h) {
            out = out.header(h, v.as_bytes());
        }
    }
    let bytes = r.bytes().await.map_err(|e| anyhow::anyhow!("{e}"))?;
    Ok(out.body(axum::body::Body::from(bytes)).map_err(|e| anyhow::anyhow!("{e}"))?.into_response())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn user_header_is_signed() {
        let h = sign_user("s".repeat(32).as_str(), 7, "ann", 1_700_000_000);
        let parts: Vec<&str> = h.split(':').collect();
        assert_eq!(&parts[..3], &["7", "ann", "1700000000"]);
        assert_eq!(parts[3].len(), 64);
        assert_ne!(h, sign_user("t".repeat(32).as_str(), 7, "ann", 1_700_000_000));
    }

    #[test]
    fn compare_is_exact() {
        assert!(same(b"abc", b"abc"));
        assert!(!same(b"abc", b"abd"));
        assert!(!same(b"abc", b"abcd"));
    }
}
