//! Teams (enterprise plan, phase 1): a team owns projects, and its members reach every team
//! project without being added one by one.  Owners and admins edit and manage every team
//! project; members get the team's member role (editor unless the team says otherwise);
//! guests get only what each project gives them.  access.rs folds the team grant into a
//! project's access, so every endpoint that already checks access honours it.
//!
//! - `GET    /api/teams` — the teams I am in
//! - `POST   /api/teams` — `{name}`; the creator is its owner
//! - `GET    /api/teams/{id}` — the team, its members, open invites (admins), plan and usage
//! - `PATCH  /api/teams/{id}` — admins: `{name?, memberRole?, joinDomain?}`
//! - `DELETE /api/teams/{id}` — owners; its projects go back to their owners
//! - `POST   /api/teams/{id}/invites` — admins: `{invitee?, role?}` → `{token, url}`
//! - `DELETE /api/teams/{id}/invites/{token}` — admins
//! - `POST   /api/teams/join/{token}` — accept an invite
//! - `PATCH  /api/teams/{id}/members/{user}` — admins: `{role}` (only owners make owners)
//! - `DELETE /api/teams/{id}/members/{user}` — admins, or anyone leaving
//! - `PUT    /api/projects/{id}/team` — `{teamId: uuid | null}`: move a project into or out of a team
//! - `GET    /api/teams/{id}/audit?days=` — admins: what happened in the team (30 days on Team)
//!
//! Every membership change asks billing.rs to bring the subscription's seat count up to date.

use axum::extract::{Path, Query, State};
use axum::Json;
use serde::Deserialize;
use serde_json::{json, Value};
use sqlx::{PgPool, Row};
use uuid::Uuid;

use crate::auth::AuthUser;
use crate::error::{AppError, AppResult};
use crate::AppState;

pub const TEAM_ROLES: &[&str] = &["owner", "admin", "member", "guest"];
/// Days of team audit the Team plan shows (the enterprise service keeps more).
pub const AUDIT_DAYS: i64 = 30;

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum TeamRole {
    Guest,
    Member,
    Admin,
    Owner,
}

impl TeamRole {
    pub fn parse(s: &str) -> Option<TeamRole> {
        match s {
            "guest" => Some(TeamRole::Guest),
            "member" => Some(TeamRole::Member),
            "admin" => Some(TeamRole::Admin),
            "owner" => Some(TeamRole::Owner),
            _ => None,
        }
    }
    pub fn as_str(self) -> &'static str {
        match self {
            TeamRole::Guest => "guest",
            TeamRole::Member => "member",
            TeamRole::Admin => "admin",
            TeamRole::Owner => "owner",
        }
    }
    pub fn manages(self) -> bool {
        self >= TeamRole::Admin
    }
}

/// A team name as kept, or why not.
pub fn clean_name(name: &str) -> Result<String, String> {
    let n = name.split_whitespace().collect::<Vec<_>>().join(" ");
    if n.chars().count() < 2 {
        return Err("give the team a name of at least 2 characters".into());
    }
    if n.chars().count() > 64 {
        return Err("keep the team name under 64 characters".into());
    }
    Ok(n)
}

/// The URL part made from a team name: lowercase letters, digits and dashes.
pub fn slugify(name: &str) -> String {
    let mut out = String::new();
    for c in name.chars().flat_map(|c| c.to_lowercase()) {
        if c.is_ascii_alphanumeric() {
            out.push(c);
        } else if !out.ends_with('-') && !out.is_empty() {
            out.push('-');
        }
    }
    let out = out.trim_end_matches('-').to_string();
    if out.is_empty() { "team".into() } else { out.chars().take(40).collect() }
}

/// An e-mail domain for "anyone at this domain may join", or why not; empty turns it off.
pub fn clean_domain(d: &str) -> Result<String, String> {
    let d = d.trim().trim_start_matches('@').to_lowercase();
    if d.is_empty() {
        return Ok(d);
    }
    const PUBLIC: &[&str] = &["gmail.com", "googlemail.com", "outlook.com", "hotmail.com", "live.com", "yahoo.com", "icloud.com", "me.com", "proton.me", "protonmail.com", "aol.com", "gmx.com", "qq.com", "163.com"];
    let ok = d.contains('.') && !d.starts_with('.') && !d.ends_with('.') && d.chars().all(|c| c.is_ascii_alphanumeric() || c == '.' || c == '-');
    if !ok {
        return Err("give a domain such as example.com".into());
    }
    if PUBLIC.contains(&d.as_str()) {
        return Err(format!("{d} is a public mail service: anyone could join; invite people instead"));
    }
    Ok(d)
}

/// The caller's role in a live team, or None.
pub async fn role_in(pool: &PgPool, team_id: Uuid, user_id: i64) -> Result<Option<TeamRole>, sqlx::Error> {
    let r: Option<String> = sqlx::query_scalar(
        "SELECT m.role FROM team_members m JOIN teams t ON t.id = m.team_id
         WHERE m.team_id = $1 AND m.user_id = $2 AND t.deleted_at IS NULL",
    )
    .bind(team_id)
    .bind(user_id)
    .fetch_optional(pool)
    .await?;
    Ok(r.as_deref().and_then(TeamRole::parse))
}

/// `role_in`, refusing with 404 for outsiders and 403 below `at_least`.
pub async fn require(pool: &PgPool, team_id: Uuid, user_id: i64, at_least: TeamRole) -> AppResult<TeamRole> {
    match role_in(pool, team_id, user_id).await? {
        None => Err(AppError::NotFound),
        Some(r) if r < at_least => Err(AppError::Forbidden),
        Some(r) => Ok(r),
    }
}

/// Note something in the team's audit view.  Never fails the action it records.
pub async fn audit(pool: &PgPool, team_id: Uuid, actor: Option<i64>, action: &str, target: &str, meta: Value) {
    if let Err(e) = sqlx::query("INSERT INTO team_audit (team_id, actor_id, action, target, meta) VALUES ($1, $2, $3, $4, $5)")
        .bind(team_id)
        .bind(actor)
        .bind(action)
        .bind(target)
        .bind(&meta)
        .execute(pool)
        .await
    {
        tracing::warn!("team audit {action}: {e}");
    }
    // Team webhooks (teamhooks.rs): every audit event may fire one.
    crate::teamhooks::enqueue(pool, team_id, actor, action, target, &meta).await;
}

/// The team a project belongs to (its root's, for a branch).
pub async fn team_of_project(pool: &PgPool, project_id: Uuid) -> Result<Option<Uuid>, sqlx::Error> {
    sqlx::query_scalar(
        "SELECT r.team_id FROM projects p JOIN projects r ON r.id = COALESCE(p.parent_id, p.id) WHERE p.id = $1",
    )
    .bind(project_id)
    .fetch_optional(pool)
    .await
    .map(Option::flatten)
}

pub async fn list(State(state): State<AppState>, AuthUser(user): AuthUser) -> AppResult<Json<Value>> {
    let rows = sqlx::query(
        "SELECT t.id, t.name, t.slug, t.plan, m.role,
                (SELECT COUNT(*) FROM team_members x JOIN users xu ON xu.id = x.user_id WHERE x.team_id = t.id AND xu.bot_team_id IS NULL) AS members,
                (SELECT COUNT(*) FROM projects p WHERE p.team_id = t.id AND p.deleted_at IS NULL AND p.parent_id IS NULL) AS projects
         FROM team_members m JOIN teams t ON t.id = m.team_id
         WHERE m.user_id = $1 AND t.deleted_at IS NULL ORDER BY lower(t.name)",
    )
    .bind(user.id)
    .fetch_all(&state.pool)
    .await?;
    let teams: Vec<Value> = rows
        .iter()
        .map(|r| {
            json!({ "id": r.get::<Uuid, _>("id"), "name": r.get::<String, _>("name"), "slug": r.get::<String, _>("slug"),
                    "plan": r.get::<String, _>("plan"), "role": r.get::<String, _>("role"),
                    "members": r.get::<i64, _>("members"), "projects": r.get::<i64, _>("projects") })
        })
        .collect();
    Ok(Json(json!({ "teams": teams })))
}

#[derive(Deserialize)]
pub struct CreateBody {
    pub name: String,
}

pub async fn create(State(state): State<AppState>, AuthUser(user): AuthUser, Json(b): Json<CreateBody>) -> AppResult<Json<Value>> {
    let name = clean_name(&b.name).map_err(AppError::BadRequest)?;
    crate::tokens::refuse_bots(&state.pool, user.id).await?;
    let owned: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM teams t JOIN team_members m ON m.team_id = t.id
         WHERE m.user_id = $1 AND m.role = 'owner' AND t.deleted_at IS NULL",
    )
    .bind(user.id)
    .fetch_one(&state.pool)
    .await?;
    if owned >= 20 {
        return Err(AppError::BadRequest("you own 20 teams already; delete one first".into()));
    }
    let base = slugify(&name);
    let mut tx = state.pool.begin().await?;
    let mut slug = base.clone();
    for n in 2..200 {
        let taken: bool = sqlx::query_scalar("SELECT EXISTS (SELECT 1 FROM teams WHERE slug = $1)").bind(&slug).fetch_one(&mut *tx).await?;
        if !taken {
            break;
        }
        slug = format!("{base}-{n}");
    }
    let id: Uuid = sqlx::query_scalar("INSERT INTO teams (name, slug, created_by) VALUES ($1, $2, $3) RETURNING id")
        .bind(&name)
        .bind(&slug)
        .bind(user.id)
        .fetch_one(&mut *tx)
        .await?;
    sqlx::query("INSERT INTO team_members (team_id, user_id, role) VALUES ($1, $2, 'owner')").bind(id).bind(user.id).execute(&mut *tx).await?;
    tx.commit().await?;
    audit(&state.pool, id, Some(user.id), "team.create", &name, json!({})).await;
    Ok(Json(json!({ "id": id, "name": name, "slug": slug })))
}

pub async fn get_one(State(state): State<AppState>, AuthUser(user): AuthUser, Path(id): Path<Uuid>) -> AppResult<Json<Value>> {
    let me = require(&state.pool, id, user.id, TeamRole::Guest).await?;
    let t = sqlx::query("SELECT name, slug, plan, plan_note, member_role, join_domain, created_at FROM teams WHERE id = $1")
        .bind(id)
        .fetch_one(&state.pool)
        .await?;
    let members: Vec<Value> = sqlx::query(
        "SELECT u.id, u.login, u.name, u.avatar_url, m.role, m.joined_at FROM team_members m JOIN users u ON u.id = m.user_id
         WHERE m.team_id = $1 AND u.bot_team_id IS NULL
         ORDER BY CASE m.role WHEN 'owner' THEN 0 WHEN 'admin' THEN 1 WHEN 'member' THEN 2 ELSE 3 END, lower(u.login)",
    )
    .bind(id)
    .fetch_all(&state.pool)
    .await?
    .iter()
    .map(|r| {
        json!({ "id": r.get::<i64, _>("id"), "login": r.get::<String, _>("login"), "name": r.get::<Option<String>, _>("name"),
                "avatarUrl": r.get::<Option<String>, _>("avatar_url"), "role": r.get::<String, _>("role"),
                "joinedAt": r.get::<chrono::DateTime<chrono::Utc>, _>("joined_at").to_rfc3339() })
    })
    .collect();
    let invites: Vec<Value> = if me.manages() {
        sqlx::query(
            "SELECT token, invitee, role, expires_at FROM team_invites
             WHERE team_id = $1 AND accepted_by IS NULL AND revoked_at IS NULL AND expires_at > now() ORDER BY created_at DESC",
        )
        .bind(id)
        .fetch_all(&state.pool)
        .await?
        .iter()
        .map(|r| {
            let token: String = r.get("token");
            json!({ "token": token, "url": invite_url(&state, &token), "invitee": r.get::<String, _>("invitee"),
                    "role": r.get::<String, _>("role"), "expiresAt": r.get::<chrono::DateTime<chrono::Utc>, _>("expires_at").to_rfc3339() })
        })
        .collect()
    } else {
        vec![]
    };
    let projects: Vec<Value> = sqlx::query(
        "SELECT p.id, p.name, u.login AS owner FROM projects p JOIN users u ON u.id = p.owner_id
         WHERE p.team_id = $1 AND p.deleted_at IS NULL AND p.parent_id IS NULL ORDER BY lower(p.name)",
    )
    .bind(id)
    .fetch_all(&state.pool)
    .await?
    .iter()
    .map(|r| json!({ "id": r.get::<Uuid, _>("id"), "name": r.get::<String, _>("name"), "owner": r.get::<String, _>("owner") }))
    .collect();
    let billing = crate::billing::summary(&state, id).await?;
    Ok(Json(json!({
        "id": id, "name": t.get::<String, _>("name"), "slug": t.get::<String, _>("slug"),
        "plan": t.get::<String, _>("plan"), "planNote": t.get::<String, _>("plan_note"),
        "memberRole": t.get::<String, _>("member_role"), "joinDomain": t.get::<String, _>("join_domain"),
        "createdAt": t.get::<chrono::DateTime<chrono::Utc>, _>("created_at").to_rfc3339(),
        "myRole": me.as_str(), "members": members, "invites": invites, "projects": projects, "billing": billing,
    })))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EditBody {
    pub name: Option<String>,
    pub member_role: Option<String>,
    pub join_domain: Option<String>,
}

pub async fn edit(State(state): State<AppState>, AuthUser(user): AuthUser, Path(id): Path<Uuid>, Json(b): Json<EditBody>) -> AppResult<Json<Value>> {
    require(&state.pool, id, user.id, TeamRole::Admin).await?;
    let name = b.name.as_deref().map(clean_name).transpose().map_err(AppError::BadRequest)?;
    if let Some(r) = &b.member_role {
        if !["viewer", "commenter", "editor"].contains(&r.as_str()) {
            return Err(AppError::BadRequest("memberRole is viewer, commenter or editor".into()));
        }
    }
    let domain = b.join_domain.as_deref().map(clean_domain).transpose().map_err(AppError::BadRequest)?;
    sqlx::query(
        "UPDATE teams SET name = COALESCE($2, name), member_role = COALESCE($3, member_role), join_domain = COALESCE($4, join_domain)
         WHERE id = $1",
    )
    .bind(id)
    .bind(&name)
    .bind(&b.member_role)
    .bind(&domain)
    .execute(&state.pool)
    .await?;
    if b.member_role.is_some() {
        state.access_changed();
    }
    audit(&state.pool, id, Some(user.id), "team.settings", "", json!({ "name": name, "memberRole": b.member_role, "joinDomain": domain })).await;
    Ok(Json(json!({ "ok": true })))
}

pub async fn remove(State(state): State<AppState>, AuthUser(user): AuthUser, Path(id): Path<Uuid>) -> AppResult<Json<Value>> {
    require(&state.pool, id, user.id, TeamRole::Owner).await?;
    if crate::billing::has_live_subscription(&state.pool, id).await? {
        return Err(AppError::Api(axum::http::StatusCode::CONFLICT, "subscription_active",
            "cancel the team's subscription first (Billing, Manage subscription)".into()));
    }
    let mut tx = state.pool.begin().await?;
    sqlx::query("UPDATE projects SET team_id = NULL WHERE team_id = $1").bind(id).execute(&mut *tx).await?;
    sqlx::query("UPDATE teams SET deleted_at = now() WHERE id = $1").bind(id).execute(&mut *tx).await?;
    tx.commit().await?;
    audit(&state.pool, id, Some(user.id), "team.delete", "", json!({})).await;
    state.access_changed();
    Ok(Json(json!({ "ok": true })))
}

fn invite_url(state: &AppState, token: &str) -> String {
    format!("{}/teams/join/{token}", state.cfg.site_url.trim_end_matches('/'))
}

#[derive(Deserialize)]
pub struct InviteBody {
    #[serde(default)]
    pub invitee: String,
    #[serde(default)]
    pub role: Option<String>,
}

pub async fn invite(State(state): State<AppState>, AuthUser(user): AuthUser, Path(id): Path<Uuid>, Json(b): Json<InviteBody>) -> AppResult<Json<Value>> {
    require(&state.pool, id, user.id, TeamRole::Admin).await?;
    let role = b.role.unwrap_or_else(|| "member".into());
    if !["admin", "member", "guest"].contains(&role.as_str()) {
        return Err(AppError::BadRequest("role is admin, member or guest".into()));
    }
    let invitee = b.invitee.trim().trim_start_matches('@').to_string();
    if invitee.len() > 254 {
        return Err(AppError::BadRequest("invitee is too long".into()));
    }
    let open: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM team_invites WHERE team_id = $1 AND accepted_by IS NULL AND revoked_at IS NULL AND expires_at > now()",
    )
    .bind(id)
    .fetch_one(&state.pool)
    .await?;
    if open >= 200 {
        return Err(AppError::BadRequest("200 invites are open already; revoke some first".into()));
    }
    let token = crate::auth::random_token();
    sqlx::query("INSERT INTO team_invites (token, team_id, invitee, role, created_by) VALUES ($1, $2, $3, $4, $5)")
        .bind(&token)
        .bind(id)
        .bind(&invitee)
        .bind(&role)
        .bind(user.id)
        .execute(&state.pool)
        .await?;
    audit(&state.pool, id, Some(user.id), "invite.create", &invitee, json!({ "role": role })).await;
    Ok(Json(json!({ "token": token, "url": invite_url(&state, &token), "role": role, "invitee": invitee })))
}

pub async fn revoke_invite(State(state): State<AppState>, AuthUser(user): AuthUser, Path((id, token)): Path<(Uuid, String)>) -> AppResult<Json<Value>> {
    require(&state.pool, id, user.id, TeamRole::Admin).await?;
    let n = sqlx::query("UPDATE team_invites SET revoked_at = now() WHERE team_id = $1 AND token = $2 AND accepted_by IS NULL AND revoked_at IS NULL")
        .bind(id)
        .bind(&token)
        .execute(&state.pool)
        .await?
        .rows_affected();
    if n == 0 {
        return Err(AppError::NotFound);
    }
    audit(&state.pool, id, Some(user.id), "invite.revoke", "", json!({})).await;
    Ok(Json(json!({ "ok": true })))
}

/// Whether an invite addressed to `invitee` may be taken by this person (an empty invitee
/// is a link for anyone who has it).
pub fn invite_fits(invitee: &str, login: &str, email: Option<&str>) -> bool {
    let i = invitee.trim().to_lowercase();
    i.is_empty() || i == login.to_lowercase() || email.map(|e| e.to_lowercase() == i).unwrap_or(false)
}

pub async fn join(State(state): State<AppState>, AuthUser(user): AuthUser, Path(token): Path<String>) -> AppResult<Json<Value>> {
    crate::tokens::refuse_bots(&state.pool, user.id).await?;
    let row = sqlx::query(
        "SELECT i.team_id, i.invitee, i.role, t.name FROM team_invites i JOIN teams t ON t.id = i.team_id
         WHERE i.token = $1 AND i.accepted_by IS NULL AND i.revoked_at IS NULL AND i.expires_at > now() AND t.deleted_at IS NULL",
    )
    .bind(&token)
    .fetch_optional(&state.pool)
    .await?
    .ok_or(AppError::NotFound)?;
    let team_id: Uuid = row.get("team_id");
    if !invite_fits(row.get::<String, _>("invitee").as_str(), &user.login, user.email.as_deref()) {
        return Err(AppError::Api(axum::http::StatusCode::FORBIDDEN, "invite_for_someone_else",
            "this invite is for someone else; sign in as them or ask the team for a new one".into()));
    }
    let policy: Value = sqlx::query_scalar("SELECT policies FROM teams WHERE id = $1").bind(team_id).fetch_one(&state.pool).await?;
    let policy = crate::access::Policies::from_json(&policy);
    if !policy.invite_ok(user.email.as_deref()) {
        return Err(AppError::Api(axum::http::StatusCode::FORBIDDEN, "policy",
            format!("this team takes only people with an email at {}", policy.invite_domains.join(", "))));
    }
    let role: String = row.get("role");
    let current = role_in(&state.pool, team_id, user.id).await?;
    let mut tx = state.pool.begin().await?;
    // Joining never lowers a role someone already has.
    if current.map(|c| c < TeamRole::parse(&role).unwrap_or(TeamRole::Member)).unwrap_or(true) {
        sqlx::query(
            "INSERT INTO team_members (team_id, user_id, role) VALUES ($1, $2, $3)
             ON CONFLICT (team_id, user_id) DO UPDATE SET role = EXCLUDED.role",
        )
        .bind(team_id)
        .bind(user.id)
        .bind(&role)
        .execute(&mut *tx)
        .await?;
    }
    // A link for anyone stays usable; one addressed to a person is spent.
    sqlx::query("UPDATE team_invites SET accepted_by = $2 WHERE token = $1 AND invitee <> ''").bind(&token).bind(user.id).execute(&mut *tx).await?;
    tx.commit().await?;
    audit(&state.pool, team_id, Some(user.id), "member.join", &user.login, json!({ "role": role })).await;
    state.access_changed();
    crate::billing::sync_seats(&state, team_id).await;
    Ok(Json(json!({ "ok": true, "teamId": team_id, "name": row.get::<String, _>("name") })))
}

#[derive(Deserialize)]
pub struct MemberBody {
    pub role: String,
}

/// An API token's bot is changed through its token (tokens.rs), never as a member.
async fn not_a_bot(pool: &PgPool, member: i64) -> AppResult<()> {
    if crate::tokens::bot_of(pool, member).await?.is_some() {
        return Err(AppError::BadRequest("that is an API token's account: revoke the token instead".into()));
    }
    Ok(())
}

async fn owners(pool: &PgPool, team_id: Uuid) -> Result<i64, sqlx::Error> {
    sqlx::query_scalar("SELECT COUNT(*) FROM team_members WHERE team_id = $1 AND role = 'owner'").bind(team_id).fetch_one(pool).await
}

pub async fn set_member(
    State(state): State<AppState>,
    AuthUser(user): AuthUser,
    Path((id, member)): Path<(Uuid, i64)>,
    Json(b): Json<MemberBody>,
) -> AppResult<Json<Value>> {
    let me = require(&state.pool, id, user.id, TeamRole::Admin).await?;
    let new = TeamRole::parse(&b.role).ok_or_else(|| AppError::BadRequest(format!("role is one of {}", TEAM_ROLES.join(", "))))?;
    not_a_bot(&state.pool, member).await?;
    let old = role_in(&state.pool, id, member).await?.ok_or(AppError::NotFound)?;
    // Admins manage members and guests; only owners touch owners and admins, or make them.
    if me < TeamRole::Owner && (old >= TeamRole::Admin || new >= TeamRole::Admin) {
        return Err(AppError::Forbidden);
    }
    if old == TeamRole::Owner && new != TeamRole::Owner && owners(&state.pool, id).await? <= 1 {
        return Err(AppError::BadRequest("a team keeps at least one owner; make someone else owner first".into()));
    }
    sqlx::query("UPDATE team_members SET role = $3 WHERE team_id = $1 AND user_id = $2").bind(id).bind(member).bind(new.as_str()).execute(&state.pool).await?;
    audit(&state.pool, id, Some(user.id), "member.role", &member.to_string(), json!({ "from": old.as_str(), "to": new.as_str() })).await;
    state.access_changed();
    crate::billing::sync_seats(&state, id).await;
    Ok(Json(json!({ "ok": true })))
}

pub async fn remove_member(State(state): State<AppState>, AuthUser(user): AuthUser, Path((id, member)): Path<(Uuid, i64)>) -> AppResult<Json<Value>> {
    let me = role_in(&state.pool, id, user.id).await?.ok_or(AppError::NotFound)?;
    let old = role_in(&state.pool, id, member).await?.ok_or(AppError::NotFound)?;
    let leaving = member == user.id;
    if !leaving {
        not_a_bot(&state.pool, member).await?;
    }
    if !leaving && (!me.manages() || (me < TeamRole::Owner && old >= TeamRole::Admin)) {
        return Err(AppError::Forbidden);
    }
    if old == TeamRole::Owner && owners(&state.pool, id).await? <= 1 {
        return Err(AppError::BadRequest("a team keeps at least one owner; make someone else owner first".into()));
    }
    sqlx::query("DELETE FROM team_members WHERE team_id = $1 AND user_id = $2").bind(id).bind(member).execute(&state.pool).await?;
    audit(&state.pool, id, Some(user.id), if leaving { "member.leave" } else { "member.remove" }, &member.to_string(), json!({ "role": old.as_str() })).await;
    state.access_changed();
    crate::billing::sync_seats(&state, id).await;
    Ok(Json(json!({ "ok": true })))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MoveBody {
    pub team_id: Option<Uuid>,
}

/// Move a project into a team (its manager, who must be an owner, admin or member of the
/// team) or out of one (its manager; the project goes back to its owner alone).
pub async fn move_project(
    State(state): State<AppState>,
    AuthUser(user): AuthUser,
    Path(project): Path<Uuid>,
    Json(b): Json<MoveBody>,
) -> AppResult<Json<Value>> {
    let access = crate::access::resolve_for(&state.pool, Some(user.id), &[], project).await?.ok_or(AppError::NotFound)?;
    if !access.can_manage() {
        return Err(AppError::Forbidden);
    }
    let parent: Option<Uuid> = sqlx::query_scalar("SELECT parent_id FROM projects WHERE id = $1").bind(project).fetch_one(&state.pool).await?;
    if parent.is_some() {
        return Err(AppError::BadRequest("a branch belongs to its project's team; move the project instead".into()));
    }
    let from = team_of_project(&state.pool, project).await?;
    if let Some(t) = b.team_id {
        require(&state.pool, t, user.id, TeamRole::Member).await?;
        crate::billing::check_project_room(&state, t).await?;
        let policy: Value = sqlx::query_scalar("SELECT policies FROM teams WHERE id = $1").bind(t).fetch_one(&state.pool).await?;
        let public: bool = sqlx::query_scalar("SELECT public FROM projects WHERE id = $1").bind(project).fetch_one(&state.pool).await?;
        if public && crate::access::Policies::from_json(&policy).no_public {
            return Err(AppError::Api(axum::http::StatusCode::FORBIDDEN, "policy", "this team keeps its projects private: make the project private first".into()));
        }
        if from != Some(t) {
            let size = crate::billing::project_bytes(&state.pool, project).await?;
            crate::billing::check_storage(&state.pool, crate::billing::Storage::Team(t), size).await?;
        }
    }
    sqlx::query("UPDATE projects SET team_id = $2 WHERE id = $1").bind(project).bind(b.team_id).execute(&state.pool).await?;
    if let Some(f) = from {
        audit(&state.pool, f, Some(user.id), "project.leave", &project.to_string(), json!({})).await;
    }
    if let Some(t) = b.team_id {
        audit(&state.pool, t, Some(user.id), "project.join", &project.to_string(), json!({})).await;
    }
    state.access_changed();
    for t in [from, b.team_id].into_iter().flatten() {
        crate::billing::sync_seats(&state, t).await;
    }
    Ok(Json(json!({ "ok": true, "teamId": b.team_id })))
}

#[derive(Deserialize)]
pub struct AuditQuery {
    #[serde(default)]
    pub days: Option<i64>,
    #[serde(default)]
    pub action: Option<String>,
}

pub async fn audit_log(
    State(state): State<AppState>,
    AuthUser(user): AuthUser,
    Path(id): Path<Uuid>,
    Query(q): Query<AuditQuery>,
) -> AppResult<Json<Value>> {
    require(&state.pool, id, user.id, TeamRole::Admin).await?;
    if !crate::billing::entitlements(&state.pool, id).await?.audit {
        return Err(AppError::Api(axum::http::StatusCode::PAYMENT_REQUIRED, "plan_required", "the audit view comes with the Team plan".into()));
    }
    let days = q.days.unwrap_or(AUDIT_DAYS).clamp(1, AUDIT_DAYS);
    let rows = sqlx::query(
        "SELECT a.id, a.action, a.target, a.meta, a.created_at, u.login FROM team_audit a LEFT JOIN users u ON u.id = a.actor_id
         WHERE a.team_id = $1 AND a.created_at > now() - make_interval(days => $2::int)
           AND ($3::text IS NULL OR a.action LIKE $3 || '%')
         ORDER BY a.created_at DESC LIMIT 1000",
    )
    .bind(id)
    .bind(days as i32)
    .bind(q.action.as_deref())
    .fetch_all(&state.pool)
    .await?;
    let events: Vec<Value> = rows
        .iter()
        .map(|r| {
            json!({ "id": r.get::<i64, _>("id"), "action": r.get::<String, _>("action"), "target": r.get::<String, _>("target"),
                    "meta": r.get::<Value, _>("meta"), "actor": r.get::<Option<String>, _>("login"),
                    "at": r.get::<chrono::DateTime<chrono::Utc>, _>("created_at").to_rfc3339() })
        })
        .collect();
    Ok(Json(json!({ "days": days, "events": events })))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn team_roles_are_ordered() {
        assert!(TeamRole::Guest < TeamRole::Member && TeamRole::Member < TeamRole::Admin && TeamRole::Admin < TeamRole::Owner);
        for r in TEAM_ROLES {
            assert_eq!(TeamRole::parse(r).unwrap().as_str(), *r);
        }
        assert!(TeamRole::Admin.manages() && !TeamRole::Member.manages());
    }

    #[test]
    fn names_slugs_and_domains() {
        assert_eq!(clean_name("  Acme   Robotics ").unwrap(), "Acme Robotics");
        assert!(clean_name("x").is_err());
        assert_eq!(slugify("Acme Robotics, Inc."), "acme-robotics-inc");
        assert_eq!(slugify("!!!"), "team");
        assert_eq!(clean_domain("@Acme.com").unwrap(), "acme.com");
        assert_eq!(clean_domain("").unwrap(), "");
        assert!(clean_domain("gmail.com").is_err());
        assert!(clean_domain("not a domain").is_err());
    }

    #[test]
    fn invites_fit_their_invitee() {
        assert!(invite_fits("", "anyone", None));
        assert!(invite_fits("Alice", "alice", None));
        assert!(invite_fits("a@acme.com", "bob", Some("A@acme.com")));
        assert!(!invite_fits("alice", "bob", Some("bob@acme.com")));
    }
}
