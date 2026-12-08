//! Org API tokens (Enterprise plan; migration 0297): a token a team's owners and admins make for scripts,
//! CI and other services.  Each token acts as its own bot: an account that is no person, a member of the
//! team and of nothing else, so it reaches the team's projects and only those (access.rs refuses a bot
//! every other project, public ones included).
//!
//! - `jt_` and 43 random characters, shown once; only its SHA-256 is kept, with the first 8 characters to
//!   tell tokens apart.  Sent as `Authorization: Bearer jt_…` to the REST API and the MCP endpoint.
//! - Scopes: `read` (viewer on team projects), `write` (editor; may also make projects, which go into the
//!   team), `admin` (manages team projects and the team like a team admin; only owners make these).
//! - Optional expiry; last use is kept (to the minute).  Revoking takes the bot out of the team and turns
//!   its account off at once.  A bot never makes tokens, makes or joins teams, and takes no paid seat.
//! - Audit: `token.create`, `token.revoke`, and `token.use` on a token's first use.
//!
//! - `GET    /api/teams/{id}/tokens` — admins
//! - `POST   /api/teams/{id}/tokens` — admins: `{name, scope, expiresInDays?}` → `{token, …}` (the only time it shows)
//! - `DELETE /api/teams/{id}/tokens/{tid}` — admins (owners for an admin token)

use axum::extract::{Path, State};
use axum::http::StatusCode;
use axum::routing::{delete, get};
use axum::{Json, Router};
use base64::Engine;
use serde::Deserialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use sqlx::{PgPool, Row};
use uuid::Uuid;

use crate::auth::AuthUser;
use crate::error::{AppError, AppResult};
use crate::persist::User;
use crate::teams::{self, TeamRole};
use crate::AppState;

pub const PREFIX: &str = "jt_";
pub const SCOPES: &[&str] = &["read", "write", "admin"];
const MAX_LIVE: i64 = 50;

pub fn routes() -> Router<AppState> {
    Router::new()
        .route("/api/teams/{id}/tokens", get(list).post(create))
        .route("/api/teams/{id}/tokens/{tid}", delete(revoke))
}

pub fn hash(token: &str) -> String {
    Sha256::digest(token.as_bytes()).iter().map(|b| format!("{b:02x}")).collect()
}

/// A new token: `jt_` and 32 random bytes, base64url.
pub fn mint() -> String {
    let bytes: [u8; 32] = rand::random();
    format!("{PREFIX}{}", base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(bytes))
}

/// The team role a token's bot holds for a scope.
pub fn team_role(scope: &str) -> TeamRole {
    if scope == "admin" { TeamRole::Admin } else { TeamRole::Member }
}

/// The team and scope of a bot account, or None for a person.
pub async fn bot_of(pool: &PgPool, user_id: i64) -> Result<Option<(Uuid, String)>, sqlx::Error> {
    let r = sqlx::query("SELECT bot_team_id, bot_scope FROM users WHERE id = $1 AND bot_team_id IS NOT NULL")
        .bind(user_id)
        .fetch_optional(pool)
        .await?;
    Ok(r.map(|r| (r.get("bot_team_id"), r.get::<Option<String>, _>("bot_scope").unwrap_or_else(|| "read".into()))))
}

/// Refuse what only a person may do (make tokens, make or join teams).
pub async fn refuse_bots(pool: &PgPool, user_id: i64) -> AppResult<()> {
    if bot_of(pool, user_id).await?.is_some() {
        return Err(AppError::Api(StatusCode::FORBIDDEN, "token_denied", "an API token cannot do this; sign in as a person".into()));
    }
    Ok(())
}

fn plan_required() -> AppError {
    AppError::Api(StatusCode::PAYMENT_REQUIRED, "plan_required", "API tokens come with the Enterprise plan".into())
}

/// What a `jt_` bearer token stands for: its bot, the scope and the token's name.  Unknown, revoked and
/// expired tokens, and those of a team that is gone, are refused as unauthenticated.
pub async fn authenticate(pool: &PgPool, token: &str) -> AppResult<(User, String, String)> {
    let row = sqlx::query(
        "SELECT k.id, k.team_id, k.bot_user_id, k.scope, k.name FROM team_tokens k JOIN teams t ON t.id = k.team_id
         WHERE k.token_hash = $1 AND k.revoked_at IS NULL AND (k.expires_at IS NULL OR k.expires_at > now()) AND t.deleted_at IS NULL",
    )
    .bind(hash(token))
    .fetch_optional(pool)
    .await?
    .ok_or(AppError::Unauthorized)?;
    let (id, team): (i64, Uuid) = (row.get("id"), row.get("team_id"));
    if !crate::billing::entitlements(pool, team).await?.api_tokens {
        return Err(plan_required());
    }
    let user = crate::persist::get_user(pool, row.get("bot_user_id")).await?.ok_or(AppError::Unauthorized)?;
    if crate::ext::is_disabled(pool, user.id).await? {
        return Err(AppError::Unauthorized);
    }
    let name: String = row.get("name");
    let first = sqlx::query("UPDATE team_tokens SET last_used_at = now() WHERE id = $1 AND last_used_at IS NULL").bind(id).execute(pool).await?.rows_affected() > 0;
    if first {
        teams::audit(pool, team, Some(user.id), "token.use", &name, json!({ "token": id, "first": true })).await;
    } else {
        sqlx::query("UPDATE team_tokens SET last_used_at = now() WHERE id = $1 AND last_used_at < now() - interval '1 minute'").bind(id).execute(pool).await?;
    }
    Ok((user, row.get("scope"), name))
}

/// A person who manages the team, on a plan with tokens.
async fn manager(state: &AppState, team: Uuid, user: &User) -> AppResult<TeamRole> {
    let me = teams::require(&state.pool, team, user.id, TeamRole::Admin).await?;
    refuse_bots(&state.pool, user.id).await?;
    if !crate::billing::entitlements(&state.pool, team).await?.api_tokens {
        return Err(plan_required());
    }
    Ok(me)
}

fn token_json(r: &sqlx::postgres::PgRow) -> Value {
    let t = |c: &str| r.get::<Option<chrono::DateTime<chrono::Utc>>, _>(c).map(|d| d.to_rfc3339());
    json!({
        "id": r.get::<i64, _>("id"), "name": r.get::<String, _>("name"), "scope": r.get::<String, _>("scope"),
        "prefix": format!("{PREFIX}{}", r.get::<String, _>("prefix")), "bot": r.get::<String, _>("bot_login"), "botId": r.get::<i64, _>("bot_user_id"),
        "createdBy": r.get::<Option<String>, _>("creator"), "createdAt": t("created_at"), "expiresAt": t("expires_at"),
        "lastUsedAt": t("last_used_at"), "revokedAt": t("revoked_at"),
        "expired": r.get::<bool, _>("expired"),
    })
}

const TOKEN_SELECT: &str = "SELECT k.id, k.name, k.scope, k.prefix, k.bot_user_id, b.login AS bot_login, c.login AS creator, k.created_at, k.expires_at,
        k.last_used_at, k.revoked_at, COALESCE(k.expires_at <= now(), false) AS expired
    FROM team_tokens k JOIN users b ON b.id = k.bot_user_id LEFT JOIN users c ON c.id = k.created_by";

async fn list(State(state): State<AppState>, AuthUser(user): AuthUser, Path(id): Path<Uuid>) -> AppResult<Json<Value>> {
    manager(&state, id, &user).await?;
    let rows = sqlx::query(&format!("{TOKEN_SELECT} WHERE k.team_id = $1 ORDER BY k.revoked_at IS NOT NULL, k.created_at DESC LIMIT 200"))
        .bind(id)
        .fetch_all(&state.pool)
        .await?;
    Ok(Json(json!({ "tokens": rows.iter().map(token_json).collect::<Vec<_>>(), "scopes": SCOPES })))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct NewToken {
    #[serde(default)]
    name: String,
    #[serde(default)]
    scope: Option<String>,
    #[serde(default)]
    expires_in_days: Option<i64>,
}

async fn create(State(state): State<AppState>, AuthUser(user): AuthUser, Path(id): Path<Uuid>, Json(b): Json<NewToken>) -> AppResult<Json<Value>> {
    let me = manager(&state, id, &user).await?;
    let name = b.name.split_whitespace().collect::<Vec<_>>().join(" ");
    if name.is_empty() || name.chars().count() > 64 {
        return Err(AppError::BadRequest("give the token a name of 1 to 64 characters (what it is for, such as CI)".into()));
    }
    let scope = b.scope.unwrap_or_else(|| "read".into());
    if !SCOPES.contains(&scope.as_str()) {
        return Err(AppError::BadRequest("scope is read, write or admin".into()));
    }
    if scope == "admin" && me < TeamRole::Owner {
        return Err(AppError::Api(StatusCode::FORBIDDEN, "owner_only", "only the team's owners make admin tokens".into()));
    }
    let expires = match b.expires_in_days {
        None | Some(0) => None,
        Some(d) if (1..=3650).contains(&d) => Some(chrono::Utc::now() + chrono::Duration::days(d)),
        Some(_) => return Err(AppError::BadRequest("expiresInDays is 1 to 3650 (or leave it out: no expiry)".into())),
    };
    let live: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM team_tokens WHERE team_id = $1 AND revoked_at IS NULL").bind(id).fetch_one(&state.pool).await?;
    if live >= MAX_LIVE {
        return Err(AppError::BadRequest(format!("a team has at most {MAX_LIVE} tokens; revoke some first")));
    }
    let slug: String = sqlx::query_scalar("SELECT slug FROM teams WHERE id = $1").bind(id).fetch_one(&state.pool).await?;
    let token = mint();
    let prefix: String = token[PREFIX.len()..PREFIX.len() + 8].to_string();
    // An underscore: a login GitHub could never hand out, so a bot never shadows a person.
    let login = format!("{}_bot_{:06x}", slug.chars().take(24).collect::<String>(), rand::random::<u32>() & 0xff_ffff);
    let mut tx = state.pool.begin().await?;
    let bot: i64 = sqlx::query_scalar(
        "INSERT INTO users (github_id, login, name, demo_seeded, bot_team_id, bot_scope)
         VALUES (nextval('oidc_user_github_id'), $1, $2, true, $3, $4) RETURNING id",
    )
    .bind(&login)
    .bind(format!("{name} (API token)"))
    .bind(id)
    .bind(&scope)
    .fetch_one(&mut *tx)
    .await?;
    sqlx::query("INSERT INTO team_members (team_id, user_id, role) VALUES ($1, $2, $3)").bind(id).bind(bot).bind(team_role(&scope).as_str()).execute(&mut *tx).await?;
    let tid: i64 = sqlx::query_scalar(
        "INSERT INTO team_tokens (team_id, bot_user_id, name, prefix, token_hash, scope, created_by, expires_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id",
    )
    .bind(id)
    .bind(bot)
    .bind(&name)
    .bind(&prefix)
    .bind(hash(&token))
    .bind(&scope)
    .bind(user.id)
    .bind(expires)
    .fetch_one(&mut *tx)
    .await?;
    tx.commit().await?;
    teams::audit(&state.pool, id, Some(user.id), "token.create", &name, json!({ "token": tid, "scope": scope, "prefix": format!("{PREFIX}{prefix}"), "expiresAt": expires.map(|e| e.to_rfc3339()) })).await;
    state.access_changed();
    let r = sqlx::query(&format!("{TOKEN_SELECT} WHERE k.id = $1")).bind(tid).fetch_one(&state.pool).await?;
    let mut out = token_json(&r);
    out["token"] = json!(token);
    Ok(Json(out))
}

async fn revoke(State(state): State<AppState>, AuthUser(user): AuthUser, Path((id, tid)): Path<(Uuid, i64)>) -> AppResult<Json<Value>> {
    let me = manager(&state, id, &user).await?;
    let row = sqlx::query("SELECT name, scope, bot_user_id FROM team_tokens WHERE id = $1 AND team_id = $2 AND revoked_at IS NULL")
        .bind(tid)
        .bind(id)
        .fetch_optional(&state.pool)
        .await?
        .ok_or(AppError::NotFound)?;
    let scope: String = row.get("scope");
    if scope == "admin" && me < TeamRole::Owner {
        return Err(AppError::Api(StatusCode::FORBIDDEN, "owner_only", "only the team's owners revoke admin tokens".into()));
    }
    let bot: i64 = row.get("bot_user_id");
    let mut tx = state.pool.begin().await?;
    sqlx::query("UPDATE team_tokens SET revoked_at = now() WHERE id = $1").bind(tid).execute(&mut *tx).await?;
    sqlx::query("DELETE FROM team_members WHERE team_id = $1 AND user_id = $2").bind(id).bind(bot).execute(&mut *tx).await?;
    sqlx::query("UPDATE users SET disabled_at = now() WHERE id = $1 AND disabled_at IS NULL").bind(bot).execute(&mut *tx).await?;
    tx.commit().await?;
    let name: String = row.get("name");
    teams::audit(&state.pool, id, Some(user.id), "token.revoke", &name, json!({ "token": tid, "scope": scope })).await;
    state.access_changed();
    Ok(Json(json!({ "ok": true, "revoked": tid })))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tokens_look_right() {
        let t = mint();
        assert!(t.starts_with("jt_") && t.len() == 3 + 43);
        assert_ne!(mint(), t);
        assert_eq!(hash("jt_x").len(), 64);
        assert_eq!(hash("jt_x"), hash("jt_x"));
        assert_eq!(team_role("admin"), TeamRole::Admin);
        assert_eq!(team_role("write"), TeamRole::Member);
        assert_eq!(team_role("read"), TeamRole::Member);
    }
}
