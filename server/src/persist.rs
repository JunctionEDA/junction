use serde_json::Value;
use sqlx::{PgPool, Row};
use uuid::Uuid;

pub type DbResult<T> = Result<T, sqlx::Error>;

#[derive(Debug, Clone, sqlx::FromRow)]
pub struct User {
    pub id: i64,
    pub github_id: i64,
    pub login: String,
    pub name: Option<String>,
    pub email: Option<String>,
    pub avatar_url: Option<String>,
}

#[derive(Debug, Clone, sqlx::FromRow)]
pub struct Project {
    pub id: Uuid,
    pub owner_id: i64,
    pub name: String,
    pub public: bool,
    pub description: String,
}

#[derive(Debug, Clone, sqlx::FromRow)]
pub struct Document {
    pub id: Uuid,
    pub project_id: Uuid,
    pub path: String,
    pub doc_type: String,
}

#[derive(Debug, Clone, sqlx::FromRow)]
pub struct ShareLink {
    pub token: String,
    pub project_id: Uuid,
    pub role: String,
}

#[derive(Debug, Clone, sqlx::FromRow)]
pub struct OpRow {
    pub seq: i64,
    pub author_id: i64,
    pub client_id: String,
    pub changes: Value,
    /// The author's login (empty when the account is gone).
    pub login: String,
    /// The author's id for the op (an `op_multi`'s starts with [`MULTI_OP_PREFIX`]).
    pub client_op_id: String,
}

/// What an `op_multi`'s clientOpId starts with: the document actors ack such an op to its author when they first
/// read it from the table (doc_actor::catch_up), since it was not written through them.
pub const MULTI_OP_PREFIX: &str = "multi:";

/// What [`insert_ops_atomic`] did.
#[derive(Debug, PartialEq, Eq)]
pub enum MultiCommit {
    /// Every op went in: the seq each document's op took, in the order given.
    Done(Vec<(Uuid, i64)>),
    /// The commit is in the table already (a replay after a reconnect): the seq of the first document's op.
    Already(i64),
}

pub async fn get_user(pool: &PgPool, id: i64) -> DbResult<Option<User>> {
    sqlx::query_as::<_, User>(
        "SELECT id, github_id, login, name, email, avatar_url FROM users WHERE id = $1",
    )
    .bind(id)
    .fetch_optional(pool)
    .await
}

/// Whether a person has turned Mechanical CAD on (migration 0252; off by default).  A setting of the interface and
/// of the MCP tool list only: no document is refused or hidden because of it.
pub async fn cad_enabled(pool: &PgPool, user_id: i64) -> DbResult<bool> {
    let on: Option<bool> = sqlx::query_scalar("SELECT cad_enabled FROM users WHERE id = $1").bind(user_id).fetch_optional(pool).await?;
    Ok(on.unwrap_or(false))
}

/// Turn Mechanical CAD on or off for a person; returns the setting as stored.
pub async fn set_cad_enabled(pool: &PgPool, user_id: i64, on: bool) -> DbResult<bool> {
    sqlx::query_scalar("UPDATE users SET cad_enabled = $2 WHERE id = $1 RETURNING cad_enabled").bind(user_id).bind(on).fetch_one(pool).await
}

pub async fn upsert_user(
    pool: &PgPool,
    github_id: i64,
    login: &str,
    name: Option<&str>,
    email: Option<&str>,
    avatar_url: Option<&str>,
) -> DbResult<User> {
    sqlx::query_as::<_, User>(
        "INSERT INTO users (github_id, login, name, email, avatar_url, demo_seeded)
         VALUES ($1, $2, $3, $4, $5, false)
         ON CONFLICT (github_id) DO UPDATE
           SET login = EXCLUDED.login, name = EXCLUDED.name,
               email = EXCLUDED.email, avatar_url = EXCLUDED.avatar_url
         RETURNING id, github_id, login, name, email, avatar_url",
    )
    .bind(github_id)
    .bind(login)
    .bind(name)
    .bind(email)
    .bind(avatar_url)
    .fetch_one(pool)
    .await
}

/// Attach pending invite grants (by login or any verified email) to a user.
/// If the user already has a permissions row on a project, keep the higher role.
pub async fn fill_pending_grants(
    pool: &PgPool,
    user_id: i64,
    login: &str,
    verified_emails: &[String],
) -> DbResult<()> {
    let pending = sqlx::query(
        "SELECT id, project_id, role FROM permissions
         WHERE user_id IS NULL AND (invited_login = $1 OR invited_email = ANY($2))",
    )
    .bind(login)
    .bind(verified_emails)
    .fetch_all(pool)
    .await?;

    for row in pending {
        let perm_id: i64 = row.get("id");
        let project_id: Uuid = row.get("project_id");
        let role: String = row.get("role");
        let claimed = sqlx::query(
            "UPDATE permissions SET user_id = $1 WHERE id = $2 AND user_id IS NULL
               AND NOT EXISTS (SELECT 1 FROM permissions WHERE project_id = $3 AND user_id = $1)",
        )
        .bind(user_id)
        .bind(perm_id)
        .bind(project_id)
        .execute(pool)
        .await?;
        if claimed.rows_affected() == 0 {
            // User already has a row on this project: upgrade role if the invite is higher
            // (unless the owner set that role by hand).
            sqlx::query(
                "UPDATE permissions SET role = $3
                 WHERE project_id = $1 AND user_id = $2 AND NOT role_pinned
                   AND (CASE role WHEN 'editor' THEN 3 WHEN 'commenter' THEN 2 ELSE 1 END) < (CASE $3 WHEN 'editor' THEN 3 WHEN 'commenter' THEN 2 ELSE 1 END)",
            )
            .bind(project_id)
            .bind(user_id)
            .bind(&role)
            .execute(pool)
            .await?;
            sqlx::query("DELETE FROM permissions WHERE id = $1 AND user_id IS NULL")
                .bind(perm_id)
                .execute(pool)
                .await?;
        }
    }
    Ok(())
}

#[derive(Debug, Clone, sqlx::FromRow)]
pub struct ProjectListing {
    pub id: Uuid,
    pub name: String,
    pub owner_id: i64,
    pub owner_login: String,
    pub owner_avatar_url: Option<String>,
    pub description: String,
    pub role: String,
    pub public: bool,
    /// Whether this user may download or copy the project (access.rs).
    pub can_copy: bool,
    pub doc_count: i64,
    /// KiCad projects the desktop can open, including those in nested PCB folders.
    pub project_files: Vec<String>,
    pub member_count: i64,
    pub starred: bool,
    pub created_at: chrono::DateTime<chrono::Utc>,
    pub updated_at: chrono::DateTime<chrono::Utc>,
    /// The team that owns it (teams.rs), if any.
    pub team_id: Option<Uuid>,
    pub team_name: Option<String>,
}

/// Every project the user owns, has a claimed grant on, or reaches through a team, most recently
/// edited first. "Edited" is the newest op or snapshot in any of its docs.
pub async fn list_projects_for_user(pool: &PgPool, user_id: i64) -> DbResult<Vec<ProjectListing>> {
    sqlx::query_as::<_, ProjectListing>(
        "SELECT p.id, p.name, p.owner_id, u.login AS owner_login,
                u.avatar_url AS owner_avatar_url, p.description,
                CASE WHEN p.owner_id = $1 OR tm.role IN ('owner', 'admin') THEN 'editor'
                     ELSE (ARRAY['viewer', 'commenter', 'editor'])[GREATEST(
                         array_position(ARRAY['viewer', 'commenter', 'editor'], perm.role),
                         CASE WHEN tm.role = 'member' THEN array_position(ARRAY['viewer', 'commenter', 'editor'], t.member_role) END)]
                END AS role,
                p.public,
                (p.owner_id = $1 OR perm.role = 'editor' OR tm.role IN ('owner', 'admin')
                 OR (tm.role = 'member' AND t.member_role = 'editor') OR p.viewers_can_copy) IS TRUE AS can_copy,
                (SELECT COUNT(*) FROM documents d WHERE d.project_id = p.id AND d.path NOT LIKE '.trash.collab/%') AS doc_count,
                ARRAY(SELECT d.path FROM documents d
                      WHERE d.project_id = p.id AND d.doc_type = 'kicad_pro'
                        AND d.path NOT LIKE '.trash.collab/%'
                      ORDER BY lower(d.path), d.path) AS project_files,
                (SELECT COUNT(*) FROM permissions m WHERE m.project_id = p.id AND m.user_id IS NOT NULL AND m.user_id <> p.owner_id) AS member_count,
                EXISTS (SELECT 1 FROM project_stars st
                        WHERE st.project_id = p.id AND st.user_id = $1) AS starred,
                p.created_at,
                GREATEST(
                    p.created_at,
                    COALESCE((SELECT MAX(o.created_at) FROM ops o
                              JOIN documents d ON d.id = o.doc_id
                              WHERE d.project_id = p.id), p.created_at),
                    COALESCE((SELECT MAX(s.created_at) FROM snapshots s
                              JOIN documents d ON d.id = s.doc_id
                              WHERE d.project_id = p.id), p.created_at)
                ) AS updated_at,
                t.id AS team_id, t.name AS team_name
         FROM projects p
         JOIN users u ON u.id = p.owner_id
         LEFT JOIN permissions perm ON perm.project_id = p.id AND perm.user_id = $1
         LEFT JOIN teams t ON t.id = p.team_id AND t.deleted_at IS NULL
         LEFT JOIN team_members tm ON tm.team_id = t.id AND tm.user_id = $1
         WHERE (p.owner_id = $1 OR perm.user_id IS NOT NULL OR tm.role IN ('owner', 'admin', 'member'))
           AND p.deleted_at IS NULL AND p.parent_id IS NULL
         ORDER BY updated_at DESC",
    )
    .bind(user_id)
    .fetch_all(pool)
    .await
}

/// Change the per-project permission settings (migration 0110); `None` leaves one as it is.
pub async fn update_project_permissions(
    pool: &PgPool,
    id: Uuid,
    public_role: Option<&str>,
    editors_can_share: Option<bool>,
    viewers_can_copy: Option<bool>,
    links_require_signin: Option<bool>,
) -> DbResult<bool> {
    let res = sqlx::query(
        "UPDATE projects SET public_role = COALESCE($2, public_role),
                             editors_can_share = COALESCE($3, editors_can_share),
                             viewers_can_copy = COALESCE($4, viewers_can_copy),
                             links_require_signin = COALESCE($5, links_require_signin)
         WHERE id = $1",
    )
    .bind(id)
    .bind(public_role)
    .bind(editors_can_share)
    .bind(viewers_can_copy)
    .bind(links_require_signin)
    .execute(pool)
    .await?;
    Ok(res.rows_affected() > 0)
}

pub async fn update_project(
    pool: &PgPool,
    id: Uuid,
    name: Option<&str>,
    public: Option<bool>,
    description: Option<&str>,
) -> DbResult<bool> {
    let res = sqlx::query(
        "UPDATE projects SET name = COALESCE($2, name), public = COALESCE($3, public),
                             description = COALESCE($4, description)
         WHERE id = $1",
    )
    .bind(id)
    .bind(name)
    .bind(public)
    .bind(description)
    .execute(pool)
    .await?;
    Ok(res.rows_affected() > 0)
}

#[derive(Debug, Clone, sqlx::FromRow)]
pub struct GalleryEntry {
    pub id: Uuid,
    pub name: String,
    pub description: String,
    pub owner_login: String,
    pub owner_avatar_url: Option<String>,
    pub doc_count: i64,
    pub updated_at: chrono::DateTime<chrono::Utc>,
}

/// Gallery: every public project, most recently edited first.  "Edited" is
/// the newest op or snapshot in any of its docs, like the user listing.
pub async fn list_public_projects(pool: &PgPool, limit: i64) -> DbResult<Vec<GalleryEntry>> {
    sqlx::query_as::<_, GalleryEntry>(
        "SELECT p.id, p.name, p.description, u.login AS owner_login, u.avatar_url AS owner_avatar_url,
                (SELECT COUNT(*) FROM documents d WHERE d.project_id = p.id AND d.path NOT LIKE '.trash.collab/%') AS doc_count,
                GREATEST(
                    p.created_at,
                    COALESCE((SELECT MAX(o.created_at) FROM ops o
                              JOIN documents d ON d.id = o.doc_id
                              WHERE d.project_id = p.id), p.created_at),
                    COALESCE((SELECT MAX(s.created_at) FROM snapshots s
                              JOIN documents d ON d.id = s.doc_id
                              WHERE d.project_id = p.id), p.created_at)
                ) AS updated_at
         FROM projects p JOIN users u ON u.id = p.owner_id
         WHERE p.public AND p.deleted_at IS NULL AND p.parent_id IS NULL ORDER BY updated_at DESC LIMIT $1",
    )
    .bind(limit)
    .fetch_all(pool)
    .await
}

/// Delete for good.  Documents, ops, snapshots, permissions and share links all cascade.
pub async fn delete_project(pool: &PgPool, id: Uuid) -> DbResult<bool> {
    let res = sqlx::query("DELETE FROM projects WHERE id = $1").bind(id).execute(pool).await?;
    Ok(res.rows_affected() > 0)
}

/// Move a project to the Trash: it vanishes for everyone (get_project and
/// effective_role no longer see it) but nothing is destroyed until prune()
/// purges it 30 days later, so the owner can take the delete back.
pub async fn trash_project(pool: &PgPool, id: Uuid) -> DbResult<bool> {
    let res = sqlx::query("UPDATE projects SET deleted_at = now() WHERE id = $1 AND deleted_at IS NULL")
        .bind(id)
        .execute(pool)
        .await?;
    Ok(res.rows_affected() > 0)
}

pub async fn restore_project(pool: &PgPool, id: Uuid, owner_id: i64) -> DbResult<bool> {
    let res = sqlx::query(
        "UPDATE projects SET deleted_at = NULL
         WHERE id = $1 AND owner_id = $2 AND deleted_at IS NOT NULL",
    )
    .bind(id)
    .bind(owner_id)
    .execute(pool)
    .await?;
    Ok(res.rows_affected() > 0)
}

/// Purge one of the caller's trashed projects now instead of waiting for prune().
pub async fn purge_trashed_project(pool: &PgPool, id: Uuid, owner_id: i64) -> DbResult<bool> {
    let res = sqlx::query(
        "DELETE FROM projects WHERE id = $1 AND owner_id = $2 AND deleted_at IS NOT NULL",
    )
    .bind(id)
    .bind(owner_id)
    .execute(pool)
    .await?;
    Ok(res.rows_affected() > 0)
}

#[derive(Debug, Clone, sqlx::FromRow)]
pub struct TrashedProject {
    pub id: Uuid,
    pub name: String,
    pub doc_count: i64,
    pub deleted_at: chrono::DateTime<chrono::Utc>,
}

/// The caller's own trashed projects, most recently deleted first.
pub async fn list_trash(pool: &PgPool, owner_id: i64) -> DbResult<Vec<TrashedProject>> {
    sqlx::query_as::<_, TrashedProject>(
        "SELECT p.id, p.name, p.deleted_at,
                (SELECT COUNT(*) FROM documents d WHERE d.project_id = p.id AND d.path NOT LIKE '.trash.collab/%') AS doc_count
         FROM projects p
         WHERE p.owner_id = $1 AND p.deleted_at IS NOT NULL AND p.parent_id IS NULL
         ORDER BY p.deleted_at DESC",
    )
    .bind(owner_id)
    .fetch_all(pool)
    .await
}

pub async fn set_star(pool: &PgPool, user_id: i64, project_id: Uuid, on: bool) -> DbResult<()> {
    let sql = if on {
        "INSERT INTO project_stars (user_id, project_id) VALUES ($1, $2) ON CONFLICT DO NOTHING"
    } else {
        "DELETE FROM project_stars WHERE user_id = $1 AND project_id = $2"
    };
    sqlx::query(sql).bind(user_id).bind(project_id).execute(pool).await?;
    Ok(())
}

/// Hand a project to one of its members: they become the owner and the former
/// owner stays on as an editor.  One transaction, so the project is never
/// ownerless and nobody holds both a grant and the ownership.
pub async fn transfer_ownership(
    pool: &PgPool,
    project_id: Uuid,
    from_owner: i64,
    to_member: i64,
) -> DbResult<bool> {
    let mut tx = pool.begin().await?;
    let removed = sqlx::query("DELETE FROM permissions WHERE project_id = $1 AND user_id = $2")
        .bind(project_id)
        .bind(to_member)
        .execute(&mut *tx)
        .await?;
    if removed.rows_affected() == 0 {
        return Ok(false); // not a member: dropping tx rolls back
    }
    let moved = sqlx::query(
        "UPDATE projects SET owner_id = $3 WHERE id = $1 AND owner_id = $2 AND deleted_at IS NULL",
    )
    .bind(project_id)
    .bind(from_owner)
    .bind(to_member)
    .execute(&mut *tx)
    .await?;
    if moved.rows_affected() == 0 {
        return Ok(false);
    }
    sqlx::query("UPDATE projects SET owner_id = $2 WHERE parent_id = $1")
        .bind(project_id)
        .bind(to_member)
        .execute(&mut *tx)
        .await?;
    sqlx::query(
        "INSERT INTO permissions (project_id, user_id, role) VALUES ($1, $2, 'editor')
         ON CONFLICT (project_id, user_id) DO UPDATE SET role = 'editor'",
    )
    .bind(project_id)
    .bind(from_owner)
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(true)
}

/// Prefix match on login or display name, for the share-dialog typeahead.
pub async fn search_users(pool: &PgPool, query: &str, limit: i64) -> DbResult<Vec<User>> {
    let escaped =
        query.replace('\\', "\\\\").replace('%', "\\%").replace('_', "\\_");
    sqlx::query_as::<_, User>(
        "SELECT id, github_id, login, name, email, avatar_url FROM users
         WHERE lower(login) LIKE lower($1) || '%'
            OR lower(COALESCE(name, '')) LIKE lower($1) || '%'
         ORDER BY lower(login) LIMIT $2",
    )
    .bind(escaped)
    .bind(limit)
    .fetch_all(pool)
    .await
}

pub async fn find_user_by_login(pool: &PgPool, login: &str) -> DbResult<Option<User>> {
    sqlx::query_as::<_, User>(
        "SELECT id, github_id, login, name, email, avatar_url FROM users
         WHERE lower(login) = lower($1)
         ORDER BY id LIMIT 1",
    )
    .bind(login)
    .fetch_optional(pool)
    .await
}

pub async fn find_user_by_email(pool: &PgPool, email: &str) -> DbResult<Option<User>> {
    sqlx::query_as::<_, User>(
        "SELECT id, github_id, login, name, email, avatar_url FROM users
         WHERE lower(email) = lower($1)
         ORDER BY id LIMIT 1",
    )
    .bind(email)
    .fetch_optional(pool)
    .await
}

/// Grant a role directly (invitee already has an account), never downgrading.
pub async fn grant_role(pool: &PgPool, project_id: Uuid, user_id: i64, role: &str) -> DbResult<()> {
    sqlx::query(
        "INSERT INTO permissions (project_id, user_id, role)
         VALUES ($1, $2, $3)
         ON CONFLICT (project_id, user_id) DO UPDATE
           SET role = CASE WHEN (CASE permissions.role WHEN 'editor' THEN 3 WHEN 'commenter' THEN 2 ELSE 1 END) >= (CASE EXCLUDED.role WHEN 'editor' THEN 3 WHEN 'commenter' THEN 2 ELSE 1 END)
                           THEN permissions.role ELSE EXCLUDED.role END",
    )
    .bind(project_id)
    .bind(user_id)
    .bind(role)
    .execute(pool)
    .await?;
    Ok(())
}

/// Pending (unclaimed) invites on a project: (permission id, login, email, role, invited by).
pub async fn list_pending_invites(
    pool: &PgPool,
    project_id: Uuid,
) -> DbResult<Vec<(i64, Option<String>, Option<String>, String, Option<i64>)>> {
    let rows = sqlx::query(
        "SELECT id, invited_login, invited_email, role, created_by FROM permissions
         WHERE project_id = $1 AND user_id IS NULL
         ORDER BY id",
    )
    .bind(project_id)
    .fetch_all(pool)
    .await?;

    Ok(rows
        .into_iter()
        .map(|r| (r.get("id"), r.get("invited_login"), r.get("invited_email"), r.get("role"), r.get("created_by")))
        .collect())
}

/// Cancel a pending invite; with `only_by`, only one that user sent.
pub async fn delete_pending_invite(
    pool: &PgPool,
    project_id: Uuid,
    perm_id: i64,
    only_by: Option<i64>,
) -> DbResult<bool> {
    let res = sqlx::query(
        "DELETE FROM permissions WHERE id = $1 AND project_id = $2 AND user_id IS NULL
           AND ($3::bigint IS NULL OR created_by = $3)",
    )
    .bind(perm_id)
    .bind(project_id)
    .bind(only_by)
    .execute(pool)
    .await?;
    Ok(res.rows_affected() > 0)
}

/// Whether a new project is public: it is unless the request says `private: true` (or `public: false`).
pub fn public_unless_private(private: Option<bool>, public: Option<bool>) -> bool {
    !(private.unwrap_or(false) || public == Some(false))
}

/// A new project.  Projects are public (listed in Explore, visitors may only look) unless the creator
/// ticked "Private"; see `public_unless_private`.
pub async fn create_project(pool: &PgPool, owner_id: i64, name: &str, public: bool) -> DbResult<Project> {
    sqlx::query_as::<_, Project>(
        "INSERT INTO projects (owner_id, name, public) VALUES ($1, $2, $3)\n         RETURNING id, owner_id, name, public, description",
    )
    .bind(owner_id)
    .bind(name)
    .bind(public)
    .fetch_one(pool)
    .await
}

pub async fn get_project(pool: &PgPool, id: Uuid) -> DbResult<Option<Project>> {
    sqlx::query_as::<_, Project>(
        "SELECT p.id, p.owner_id, p.name, p.public, p.description FROM projects p
         WHERE p.id = $1 AND p.deleted_at IS NULL
           AND NOT EXISTS (SELECT 1 FROM projects r WHERE r.id = p.parent_id AND r.deleted_at IS NOT NULL)",
    )
        .bind(id)
        .fetch_optional(pool)
        .await
}

pub async fn create_document(
    pool: &PgPool,
    project_id: Uuid,
    path: &str,
    doc_type: &str,
) -> DbResult<Document> {
    sqlx::query_as::<_, Document>(
        "INSERT INTO documents (project_id, path, doc_type) VALUES ($1, $2, $3)
         RETURNING id, project_id, path, doc_type",
    )
    .bind(project_id)
    .bind(path)
    .bind(doc_type)
    .fetch_one(pool)
    .await
}

/// Remove a document and everything hanging off it (snapshots, ops, comments, previews: ON DELETE CASCADE).
pub async fn delete_document(pool: &PgPool, id: Uuid) -> DbResult<bool> {
    let res = sqlx::query("DELETE FROM documents WHERE id = $1").bind(id).execute(pool).await?;
    Ok(res.rows_affected() > 0)
}

/// Move a document to another path inside its project (a footprint renamed or moved to another library).
pub async fn rename_document(pool: &PgPool, id: Uuid, path: &str) -> DbResult<Option<Document>> {
    sqlx::query_as::<_, Document>(
        "UPDATE documents SET path = $2 WHERE id = $1 RETURNING id, project_id, path, doc_type",
    )
    .bind(id)
    .bind(path)
    .fetch_optional(pool)
    .await
}

pub async fn get_document(pool: &PgPool, id: Uuid) -> DbResult<Option<Document>> {
    sqlx::query_as::<_, Document>(
        "SELECT id, project_id, path, doc_type FROM documents WHERE id = $1",
    )
    .bind(id)
    .fetch_optional(pool)
    .await
}

pub async fn project_documents(pool: &PgPool, project_id: Uuid) -> DbResult<Vec<Document>> {
    sqlx::query_as::<_, Document>(
        // a document in the project's trash (doc_trash.rs) is not part of it until restored
        "SELECT id, project_id, path, doc_type FROM documents WHERE project_id = $1 AND path NOT LIKE '.trash.collab/%' ORDER BY path",
    )
    .bind(project_id)
    .fetch_all(pool)
    .await
}

/// Effective role of a signed-in user on a project ("editor", "commenter" or "viewer"):
/// the owner is an editor, a member has the role of their grant, and a public project
/// gives everyone else the role its owner chose for visitors.  See access.rs.
pub async fn effective_role(pool: &PgPool, user_id: i64, project_id: Uuid) -> DbResult<Option<String>> {
    Ok(crate::access::resolve_for(pool, Some(user_id), &[], project_id)
        .await?
        .map(|a| a.role_str().to_string()))
}

pub async fn create_share_link(
    pool: &PgPool,
    token: &str,
    project_id: Uuid,
    role: &str,
    created_by: i64,
    expires_at: Option<chrono::DateTime<chrono::Utc>>,
    label: Option<&str>,
) -> DbResult<()> {
    sqlx::query(
        "INSERT INTO share_links (token, project_id, role, created_by, expires_at, label)
         VALUES ($1, $2, $3, $4, $5, $6)",
    )
    .bind(token)
    .bind(project_id)
    .bind(role)
    .bind(created_by)
    .bind(expires_at)
    .bind(label)
    .execute(pool)
    .await?;
    Ok(())
}

/// A share link that is neither revoked nor expired.
pub async fn get_valid_share_link(pool: &PgPool, token: &str) -> DbResult<Option<ShareLink>> {
    sqlx::query_as::<_, ShareLink>(
        "SELECT sl.token, sl.project_id, sl.role FROM share_links sl
         JOIN projects p ON p.id = sl.project_id AND p.deleted_at IS NULL
         WHERE sl.token = $1 AND sl.revoked_at IS NULL
           AND (sl.expires_at IS NULL OR sl.expires_at > now())",
    )
    .bind(token)
    .fetch_optional(pool)
    .await
}

/// Turn a link off: its project's owner can, and so can whoever made it.
pub async fn revoke_share_link(pool: &PgPool, token: &str, by_user: i64) -> DbResult<bool> {
    let res = sqlx::query(
        "UPDATE share_links l SET revoked_at = now()
         FROM projects p
         WHERE l.token = $1 AND l.project_id = p.id AND (p.owner_id = $2 OR l.created_by = $2)
           AND l.revoked_at IS NULL",
    )
    .bind(token)
    .bind(by_user)
    .execute(pool)
    .await?;
    Ok(res.rows_affected() > 0)
}

/// Claim a share link: grant its role, never downgrading an existing one and never
/// overriding a role the owner set by hand.
pub async fn claim_share_link(pool: &PgPool, user_id: i64, link: &ShareLink) -> DbResult<()> {
    sqlx::query(
        "INSERT INTO permissions (project_id, user_id, role)
         VALUES ($1, $2, $3)
         ON CONFLICT (project_id, user_id) DO UPDATE
           SET role = CASE WHEN permissions.role_pinned
                             OR (CASE permissions.role WHEN 'editor' THEN 3 WHEN 'commenter' THEN 2 ELSE 1 END) >= (CASE EXCLUDED.role WHEN 'editor' THEN 3 WHEN 'commenter' THEN 2 ELSE 1 END)
                           THEN permissions.role ELSE EXCLUDED.role END",
    )
    .bind(link.project_id)
    .bind(user_id)
    .bind(&link.role)
    .execute(pool)
    .await?;
    sqlx::query("UPDATE share_links SET uses = uses + 1, last_used_at = now() WHERE token = $1")
        .bind(&link.token)
        .execute(pool)
        .await?;
    Ok(())
}

pub async fn add_invite(
    pool: &PgPool,
    project_id: Uuid,
    invited_login: Option<&str>,
    invited_email: Option<&str>,
    role: &str,
    created_by: i64,
) -> DbResult<()> {
    // No unique constraint covers pending rows (user_id is NULL), so guard
    // against duplicate invites here.
    sqlx::query(
        "INSERT INTO permissions (project_id, invited_login, invited_email, role, created_by)
         SELECT $1, $2, $3, $4, $5
         WHERE NOT EXISTS (
             SELECT 1 FROM permissions
             WHERE project_id = $1 AND user_id IS NULL
               AND invited_login IS NOT DISTINCT FROM $2
               AND invited_email IS NOT DISTINCT FROM $3
         )",
    )
    .bind(project_id)
    .bind(invited_login)
    .bind(invited_email)
    .bind(role)
    .bind(created_by)
    .execute(pool)
    .await?;
    Ok(())
}

// ---------- Snapshots & ops ----------

#[derive(Debug, Clone, sqlx::FromRow)]
pub struct Comment {
    pub id: i64,
    /// The document the thread is on; None for a thread about the project as a whole, which has `project_id` instead.
    pub doc_id: Option<Uuid>,
    pub project_id: Option<Uuid>,
    pub parent_id: Option<i64>,
    pub author_id: i64,
    pub author_login: String,
    pub x_nm: i64,
    pub y_nm: i64,
    pub body: String,
    pub resolved: bool,
    pub created_at: chrono::DateTime<chrono::Utc>,
    /// What the thread is pinned to (root comments only): 'item' or 'net'; 'document' for one about the document as
    /// a whole, which is pinned to nothing.
    pub anchor_kind: Option<String>,
    /// The item's uuid, or the net's name.
    pub anchor_id: Option<String>,
    pub anchor_label: Option<String>,
    /// For a net: the item the thread was started on.
    pub anchor_item: Option<String>,
    pub edited_at: Option<chrono::DateTime<chrono::Utc>>,
    /// A task (root comments only): who it is assigned to, its state and due date.
    pub assignee_id: Option<i64>,
    pub assignee_login: Option<String>,
    pub task_state: Option<String>,
    pub due_on: Option<chrono::NaiveDate>,
}

/// What a new thread is pinned to.
#[derive(Debug, Clone, Default)]
pub struct CommentAnchor {
    pub kind: String,
    pub id: String,
    pub label: String,
    pub item: Option<String>,
}

impl Comment {
    pub fn to_json(&self) -> serde_json::Value {
        serde_json::json!({
            "id": self.id,
            "docId": self.doc_id,
            // only a thread about the project as a whole names it: the others are their document's
            "projectId": self.project_id,
            "parentId": self.parent_id,
            "authorId": self.author_id,
            "authorLogin": self.author_login,
            "x": self.x_nm,
            "y": self.y_nm,
            "body": self.body,
            "resolved": self.resolved,
            "createdAt": self.created_at.to_rfc3339(),
            "editedAt": self.edited_at.map(|t| t.to_rfc3339()),
            "anchor": self.anchor_kind.as_ref().map(|kind| serde_json::json!({
                "kind": kind,
                "id": self.anchor_id,
                "label": self.anchor_label,
                "item": self.anchor_item,
            })),
            "task": self.task_state.as_ref().map(|state| serde_json::json!({
                "state": state,
                "assigneeId": self.assignee_id,
                "assignee": self.assignee_login,
                "due": self.due_on.map(|d| d.to_string()),
            })),
        })
    }
}

const COMMENT_COLS: &str = "c.id, c.doc_id, c.project_id, c.parent_id, c.author_id, u.login AS author_login,
                            c.x_nm, c.y_nm, c.body, c.resolved, c.created_at,
                            c.anchor_kind, c.anchor_id, c.anchor_label, c.anchor_item, c.edited_at,
                            c.assignee_id, asg.login AS assignee_login, c.task_state, c.due_on";
/// The assignee's login, joined beside the author's.
const ASSIGNEE_JOIN: &str = "LEFT JOIN users asg ON asg.id = c.assignee_id";

/// A document's comments, oldest first.  `whole`: also the threads about the document as a whole, which have no
/// place on it and so are not for a client that would draw a pin for each.
pub async fn list_comments(pool: &PgPool, doc_id: Uuid, whole: bool) -> DbResult<Vec<Comment>> {
    sqlx::query_as::<_, Comment>(&format!(
        "SELECT {COMMENT_COLS} FROM comments c JOIN users u ON u.id = c.author_id {ASSIGNEE_JOIN}
         LEFT JOIN comments root ON root.id = c.parent_id
         WHERE c.doc_id = $1 AND ($2 OR COALESCE(root.anchor_kind, c.anchor_kind) IS DISTINCT FROM 'document')
         ORDER BY c.id"
    ))
    .bind(doc_id)
    .bind(whole)
    .fetch_all(pool)
    .await
}

/// Whether a comment is about its whole document or the whole project, rather than pinned to a place: a root by its
/// own anchor, a reply by its root's.
pub async fn comment_is_unpinned(pool: &PgPool, c: &Comment) -> DbResult<bool> {
    if c.doc_id.is_none() {
        return Ok(true);
    }
    match c.parent_id {
        None => Ok(c.anchor_kind.as_deref() == Some("document")),
        Some(root) => sqlx::query_scalar("SELECT COALESCE((SELECT anchor_kind = 'document' FROM comments WHERE id = $1), FALSE)")
            .bind(root)
            .fetch_one(pool)
            .await,
    }
}

/// Add a comment: on a document (`doc_id`), or (None) on the project as a whole.
#[allow(clippy::too_many_arguments)]
pub async fn insert_comment(
    pool: &PgPool,
    project_id: Uuid,
    doc_id: Option<Uuid>,
    parent_id: Option<i64>,
    author_id: i64,
    x_nm: i64,
    y_nm: i64,
    body: &str,
    anchor: Option<&CommentAnchor>,
) -> DbResult<Comment> {
    sqlx::query_as::<_, Comment>(&format!(
        "WITH ins AS (
            INSERT INTO comments (doc_id, parent_id, author_id, x_nm, y_nm, body,
                                  anchor_kind, anchor_id, anchor_label, anchor_item, project_id)
            VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) RETURNING *
         )
         SELECT {COMMENT_COLS} FROM ins c JOIN users u ON u.id = c.author_id {ASSIGNEE_JOIN}"
    ))
    .bind(doc_id)
    .bind(parent_id)
    .bind(author_id)
    .bind(x_nm)
    .bind(y_nm)
    .bind(body)
    .bind(anchor.map(|a| a.kind.as_str()))
    .bind(anchor.map(|a| a.id.as_str()))
    .bind(anchor.map(|a| a.label.as_str()))
    .bind(anchor.and_then(|a| a.item.as_deref()))
    .bind(if doc_id.is_none() { Some(project_id) } else { None })
    .fetch_one(pool)
    .await
}

/// Every comment of a project, oldest first: those about the project as a whole and those of every document.
pub async fn list_project_comments(pool: &PgPool, project_id: Uuid) -> DbResult<Vec<Comment>> {
    sqlx::query_as::<_, Comment>(&format!(
        "SELECT {COMMENT_COLS} FROM comments c JOIN users u ON u.id = c.author_id {ASSIGNEE_JOIN}
         WHERE c.id IN (SELECT id FROM comments WHERE project_id = $1
                        UNION ALL
                        SELECT on_doc.id FROM comments on_doc JOIN documents d ON d.id = on_doc.doc_id WHERE d.project_id = $1)
         ORDER BY c.id"
    ))
    .bind(project_id)
    .fetch_all(pool)
    .await
}

/// Rewrite a comment's text (its author only; the caller checks).
pub async fn update_comment_body(pool: &PgPool, id: i64, body: &str) -> DbResult<bool> {
    let res = sqlx::query("UPDATE comments SET body = $2, edited_at = now() WHERE id = $1")
        .bind(id)
        .bind(body)
        .execute(pool)
        .await?;
    Ok(res.rows_affected() > 0)
}

/// Move a thread's pin: the position, and what it is pinned to (None unpins it).
pub async fn set_comment_anchor(
    pool: &PgPool,
    id: i64,
    x_nm: i64,
    y_nm: i64,
    anchor: Option<&CommentAnchor>,
) -> DbResult<bool> {
    let res = sqlx::query(
        "UPDATE comments SET x_nm = $2, y_nm = $3, anchor_kind = $4, anchor_id = $5,
                             anchor_label = $6, anchor_item = $7
         WHERE id = $1",
    )
    .bind(id)
    .bind(x_nm)
    .bind(y_nm)
    .bind(anchor.map(|a| a.kind.as_str()))
    .bind(anchor.map(|a| a.id.as_str()))
    .bind(anchor.map(|a| a.label.as_str()))
    .bind(anchor.and_then(|a| a.item.as_deref()))
    .execute(pool)
    .await?;
    Ok(res.rows_affected() > 0)
}

pub async fn get_comment(pool: &PgPool, id: i64) -> DbResult<Option<Comment>> {
    sqlx::query_as::<_, Comment>(&format!(
        "SELECT {COMMENT_COLS} FROM comments c JOIN users u ON u.id = c.author_id {ASSIGNEE_JOIN}
         WHERE c.id = $1"
    ))
    .bind(id)
    .fetch_optional(pool)
    .await
}

/// Make a thread's first comment a task, change it, or (state None) make it a plain comment again.
pub async fn set_comment_task(
    pool: &PgPool,
    id: i64,
    assignee_id: Option<i64>,
    state: Option<&str>,
    due_on: Option<chrono::NaiveDate>,
) -> DbResult<bool> {
    let res = sqlx::query(
        "UPDATE comments SET assignee_id = $2, task_state = $3, due_on = $4,
                             resolved = CASE WHEN $3 = 'done' THEN TRUE WHEN $3 IS NOT NULL AND task_state = 'done' THEN FALSE ELSE resolved END
         WHERE id = $1",
    )
    .bind(id)
    .bind(assignee_id)
    .bind(state)
    .bind(due_on)
    .execute(pool)
    .await?;
    Ok(res.rows_affected() > 0)
}

pub async fn set_comment_resolved(pool: &PgPool, id: i64, resolved: bool) -> DbResult<bool> {
    let res = sqlx::query("UPDATE comments SET resolved = $2 WHERE id = $1")
        .bind(id)
        .bind(resolved)
        .execute(pool)
        .await?;
    Ok(res.rows_affected() > 0)
}

pub async fn delete_comment(pool: &PgPool, id: i64) -> DbResult<bool> {
    let res = sqlx::query("DELETE FROM comments WHERE id = $1").bind(id).execute(pool).await?;
    Ok(res.rows_affected() > 0)
}

pub async fn insert_snapshot(
    pool: &PgPool,
    doc_id: Uuid,
    seq: i64,
    content: &[u8],
    name: Option<&str>,
    uploader_id: Option<i64>,
) -> DbResult<()> {
    let mut tx = pool.begin().await?;
    let blob = crate::blobs::put(&mut tx, content, Some(doc_id)).await?;
    sqlx::query(
        "INSERT INTO snapshots (doc_id, seq, blob, size, name, uploader_id)
         VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (doc_id, seq) DO UPDATE
           SET blob = EXCLUDED.blob,
               size = EXCLUDED.size,
               content = NULL,
               name = COALESCE(EXCLUDED.name, snapshots.name),
               uploader_id = EXCLUDED.uploader_id",
    )
    .bind(doc_id)
    .bind(seq)
    .bind(&blob)
    .bind(content.len() as i64)
    .bind(name)
    .bind(uploader_id)
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(())
}

/// A snapshot row written inside a caller's transaction (no name, never replaces a row).
pub async fn insert_snapshot_in(
    conn: &mut sqlx::PgConnection,
    doc_id: Uuid,
    seq: i64,
    content: &[u8],
    uploader_id: Option<i64>,
) -> DbResult<()> {
    let blob = crate::blobs::put(&mut *conn, content, Some(doc_id)).await?;
    sqlx::query("INSERT INTO snapshots (doc_id, seq, blob, size, uploader_id) VALUES ($1, $2, $3, $4, $5)")
        .bind(doc_id)
        .bind(seq)
        .bind(&blob)
        .bind(content.len() as i64)
        .bind(uploader_id)
        .execute(&mut *conn)
        .await?;
    Ok(())
}

/// Insert-only variant for client-driven snapshot uploads: never overwrites an
/// existing row — a snapshot at some seq, once written, is immutable (named
/// checkpoint rows especially must survive later freshness uploads racing in
/// at a stale seq).  Returns whether a row was written.
pub async fn insert_snapshot_new(
    pool: &PgPool,
    doc_id: Uuid,
    seq: i64,
    content: &[u8],
    uploader_id: Option<i64>,
) -> DbResult<bool> {
    let taken: bool = sqlx::query_scalar("SELECT EXISTS (SELECT 1 FROM snapshots WHERE doc_id = $1 AND seq = $2)")
        .bind(doc_id)
        .bind(seq)
        .fetch_one(pool)
        .await?;
    if taken {
        return Ok(false);
    }
    let mut tx = pool.begin().await?;
    let blob = crate::blobs::put(&mut tx, content, Some(doc_id)).await?;
    let res = sqlx::query(
        "INSERT INTO snapshots (doc_id, seq, blob, size, name, uploader_id)
         VALUES ($1, $2, $3, $4, NULL, $5)
         ON CONFLICT (doc_id, seq) DO NOTHING",
    )
    .bind(doc_id)
    .bind(seq)
    .bind(&blob)
    .bind(content.len() as i64)
    .bind(uploader_id)
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(res.rows_affected() > 0)
}

/// A stored file at `seq`, or the document's first (`Oldest`) or newest one, whichever column holds it.
pub async fn snapshot_bytes<'e, E: sqlx::PgExecutor<'e>>(ex: E, doc_id: Uuid, which: Which) -> DbResult<Option<(i64, Vec<u8>)>> {
    let pick = match which {
        Which::At(_) => "AND s.seq = $2",
        Which::Newest => "AND $2 = $2 ORDER BY s.seq DESC LIMIT 1",
        Which::Oldest => "AND $2 = $2 ORDER BY s.seq LIMIT 1",
    };
    let sql = format!("SELECT s.seq, {} FROM snapshots s {} WHERE s.doc_id = $1 {pick}", crate::blobs::COLS, crate::blobs::JOIN);
    let row = sqlx::query(&sql)
        .bind(doc_id)
        .bind(match which { Which::At(seq) => seq, _ => 0 })
        .fetch_optional(ex)
        .await?;
    match row {
        Some(r) => Ok(Some((r.get("seq"), crate::blobs::content_of(&r)?))),
        None => Ok(None),
    }
}

pub enum Which {
    At(i64),
    Newest,
    Oldest,
}

pub async fn latest_snapshot(pool: &PgPool, doc_id: Uuid) -> DbResult<Option<(i64, Vec<u8>)>> {
    Ok(snapshot_bytes(pool, doc_id, Which::Newest).await?.map(|(seq, content)| (seq, repair_private_properties(content))))
}

/// A library symbol's private field is `(property private "Name" "Value" …)`, the keyword a bare token.
/// The web writer used to quote it (fixed 2026-11-15), and KiCad refuses the whole schematic at
/// `(property "private" "Name" "Value"`: a field has one value, so a third string is a syntax error
/// ("Expecting '('").  Stored files that carry the quoted form are put right as they are read: nothing but
/// those two quote marks changes, and only where two more strings follow, which no real field can have.
pub fn repair_private_properties(content: Vec<u8>) -> Vec<u8> {
    const NEEDLE: &[u8] = b"(property \"private\"";
    if !(content.starts_with(b"(kicad_sch") || content.starts_with(b"(kicad_symbol_lib"))
        || !content.windows(NEEDLE.len()).any(|w| w == NEEDLE)
    {
        return content;
    }
    // the end of the quoted string that starts at `i`, or None
    fn string_end(c: &[u8], mut i: usize) -> Option<usize> {
        if c.get(i) != Some(&b'"') {
            return None;
        }
        i += 1;
        while i < c.len() {
            match c[i] {
                b'\\' => i += 2,
                b'"' => return Some(i + 1),
                _ => i += 1,
            }
        }
        None
    }
    fn skip_ws(c: &[u8], mut i: usize) -> usize {
        while i < c.len() && c[i].is_ascii_whitespace() {
            i += 1;
        }
        i
    }
    let mut out = Vec::with_capacity(content.len());
    let mut i = 0;
    while i < content.len() {
        if content[i..].starts_with(NEEDLE) {
            let after = i + NEEDLE.len();
            let two_strings = string_end(&content, skip_ws(&content, after))
                .and_then(|e| string_end(&content, skip_ws(&content, e)))
                .is_some();
            if two_strings && content.get(after).map_or(false, |b| b.is_ascii_whitespace()) {
                out.extend_from_slice(b"(property private");
                i = after;
                continue;
            }
        }
        out.push(content[i]);
        i += 1;
    }
    out
}

/// The same repair made permanent: every stored snapshot of a schematic or symbol library that carries the
/// quoted keyword is rewritten in place with only those quote marks removed.  Runs once at start-up; a store
/// with nothing to repair costs one query.  Returns how many snapshots changed.
pub async fn repair_stored_private_properties(pool: &PgPool) -> DbResult<usize> {
    // Files already moved to blobs were repaired before they moved, and every read repairs anyway; only
    // rows that still carry their whole file can be searched in SQL.
    let rows = sqlx::query(
        "SELECT s.doc_id, s.seq FROM snapshots s JOIN documents d ON d.id = s.doc_id
         WHERE (d.path LIKE '%.kicad_sch' OR d.path LIKE '%.kicad_sym') AND s.content IS NOT NULL
           AND position($1::bytea in s.content) > 0
         ORDER BY s.doc_id, s.seq",
    )
    .bind(&b"(property \"private\""[..])
    .fetch_all(pool)
    .await?;
    let mut changed = 0;
    for r in rows {
        let (doc_id, seq): (Uuid, i64) = (r.get("doc_id"), r.get("seq"));
        let before: Option<Vec<u8>> = sqlx::query_scalar("SELECT content FROM snapshots WHERE doc_id = $1 AND seq = $2")
            .bind(doc_id)
            .bind(seq)
            .fetch_optional(pool)
            .await?
            .flatten();
        let Some(before) = before else { continue };
        let after = repair_private_properties(before.clone());
        if after != before {
            sqlx::query("UPDATE snapshots SET content = $3 WHERE doc_id = $1 AND seq = $2 AND content IS NOT NULL")
                .bind(doc_id)
                .bind(seq)
                .bind(&after)
                .execute(pool)
                .await?;
            changed += 1;
            tracing::info!("private property keyword repaired in snapshot {doc_id} seq {seq} ({} quote marks)", before.len() - after.len());
        }
    }
    Ok(changed)
}

#[cfg(test)]
mod repair_tests {
    use super::repair_private_properties as fix;

    #[test]
    fn private_keyword_is_made_bare() {
        let bad = b"(kicad_sch\n\t(lib_symbols\n\t\t(symbol \"Device:Crystal_GND24\"\n\t\t\t(property \"private\" \"KLC_S3.3\" \"The \\\"rectangle\\\" (note)\"\n\t\t\t\t(at 0 -12.7 0)\n\t\t\t)\n\t\t)\n\t)\n)\n".to_vec();
        let good = String::from_utf8(fix(bad.clone())).unwrap();
        assert!(good.contains("(property private \"KLC_S3.3\" \"The \\\"rectangle\\\" (note)\"\n"));
        assert_eq!(good.len(), bad.len() - 2);
    }

    #[test]
    fn a_field_named_private_and_other_files_are_left_alone() {
        let field = b"(kicad_sch (symbol (property \"private\" \"yes\" (at 0 0 0))))".to_vec();
        assert_eq!(fix(field.clone()), field);
        let board = b"(kicad_pcb (footprint \"x\" (property \"private\" \"a\" \"b\")))".to_vec();
        assert_eq!(fix(board.clone()), board);
        let fixed = b"(kicad_sch (property private \"a\" \"b\"))".to_vec();
        assert_eq!(fix(fixed.clone()), fixed);
    }
}

pub async fn latest_snapshot_seq(pool: &PgPool, doc_id: Uuid) -> DbResult<i64> {
    let row = sqlx::query("SELECT COALESCE(MAX(seq), 0) AS seq FROM snapshots WHERE doc_id = $1")
        .bind(doc_id)
        .fetch_one(pool)
        .await?;
    Ok(row.get("seq"))
}

/// Upsert the latest client-rendered preview for one (doc, variant).
pub async fn upsert_preview(
    pool: &PgPool,
    doc_id: Uuid,
    fit: bool,
    seq: i64,
    svg: &[u8],
) -> DbResult<()> {
    sqlx::query(
        "INSERT INTO doc_previews (doc_id, fit, seq, svg) VALUES ($1, $2, $3, $4)
         ON CONFLICT (doc_id, fit) DO UPDATE
           SET seq = EXCLUDED.seq, svg = EXCLUDED.svg, created_at = now()
         WHERE doc_previews.seq <= EXCLUDED.seq",
    )
    .bind(doc_id)
    .bind(fit)
    .bind(seq)
    .bind(crate::blobs::pack(svg))
    .execute(pool)
    .await?;
    Ok(())
}

pub async fn get_preview(pool: &PgPool, doc_id: Uuid, fit: bool) -> DbResult<Option<(i64, Vec<u8>)>> {
    let row = sqlx::query("SELECT seq, svg FROM doc_previews WHERE doc_id = $1 AND fit = $2")
        .bind(doc_id)
        .bind(fit)
        .fetch_optional(pool)
        .await?;
    Ok(row.map(|r| (r.get("seq"), crate::blobs::unpack(r.get("svg")))))
}

pub async fn head_seq(pool: &PgPool, doc_id: Uuid) -> DbResult<i64> {
    let row = sqlx::query(
        "SELECT GREATEST(
            COALESCE((SELECT MAX(seq) FROM ops WHERE doc_id = $1), 0),
            COALESCE((SELECT MAX(seq) FROM snapshots WHERE doc_id = $1), 0)
         ) AS head",
    )
    .bind(doc_id)
    .fetch_one(pool)
    .await?;
    Ok(row.get("head"))
}

/// The lowest op seq still retained, if any ops exist.
pub async fn min_op_seq(pool: &PgPool, doc_id: Uuid) -> DbResult<Option<i64>> {
    let row = sqlx::query("SELECT MIN(seq) AS s FROM ops WHERE doc_id = $1")
        .bind(doc_id)
        .fetch_one(pool)
        .await?;
    Ok(row.get("s"))
}

pub async fn ops_since(pool: &PgPool, doc_id: Uuid, since: i64) -> DbResult<Vec<OpRow>> {
    sqlx::query_as::<_, OpRow>(
        "SELECT o.seq, o.author_id, o.client_id, o.changes, COALESCE(u.login, '') AS login, o.client_op_id
         FROM ops o LEFT JOIN users u ON u.id = o.author_id
         WHERE o.doc_id = $1 AND o.seq > $2 ORDER BY o.seq",
    )
    .bind(doc_id)
    .bind(since)
    .fetch_all(pool)
    .await
}

/// True when an op insert failed because another writer already holds that seq: with
/// several replicas the `(doc_id, seq)` primary key is what puts their ops in one order.
pub fn is_seq_taken(e: &sqlx::Error) -> bool {
    e.as_database_error()
        .is_some_and(|d| d.is_unique_violation() && d.constraint() == Some("ops_pkey"))
}

/// Insert an op at the given seq. Returns Ok(None) on success; if the
/// (client_id, client_op_id) pair was already used, returns the existing seq
/// (idempotent resubmit after reconnect).
pub async fn insert_op(
    pool: &PgPool,
    doc_id: Uuid,
    seq: i64,
    author_id: i64,
    client_id: &str,
    client_op_id: &str,
    base_seq: Option<i64>,
    changes: &Value,
) -> DbResult<Option<i64>> {
    let mut conn = pool.acquire().await?;
    insert_op_on(&mut conn, doc_id, seq, author_id, client_id, client_op_id, base_seq, changes).await
}

/// Take the document's sequencing lock for the length of a transaction and read the
/// newest seq in the op table.
///
/// With one replica the document's actor is the only writer and needs no lock.  With
/// several, each replica's actor would otherwise race for the next seq, and under a
/// burst the same one can lose every time; the lock queues them in arrival order, so
/// whoever holds it knows the head it read is the head it will write after.
pub async fn lock_sequence(pool: &PgPool, doc_id: Uuid) -> DbResult<(sqlx::Transaction<'static, sqlx::Postgres>, i64)> {
    let mut tx = pool.begin().await?;
    sqlx::query("SELECT pg_advisory_xact_lock(hashtextextended($1::text, 0))")
        .bind(doc_id)
        .execute(&mut *tx)
        .await?;
    let head: i64 = sqlx::query_scalar("SELECT COALESCE(MAX(seq), 0) FROM ops WHERE doc_id = $1")
        .bind(doc_id)
        .fetch_one(&mut *tx)
        .await?;
    Ok((tx, head))
}

/// [`insert_op`] on a connection the caller holds (inside [`lock_sequence`]'s transaction).
pub async fn insert_op_on(
    conn: &mut sqlx::PgConnection,
    doc_id: Uuid,
    seq: i64,
    author_id: i64,
    client_id: &str,
    client_op_id: &str,
    base_seq: Option<i64>,
    changes: &Value,
) -> DbResult<Option<i64>> {
    let res = sqlx::query(
        "INSERT INTO ops (doc_id, seq, author_id, client_id, client_op_id, base_seq, changes)
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         ON CONFLICT (doc_id, client_id, client_op_id) DO NOTHING",
    )
    .bind(doc_id)
    .bind(seq)
    .bind(author_id)
    .bind(client_id)
    .bind(client_op_id)
    .bind(base_seq)
    .bind(changes)
    .execute(&mut *conn)
    .await?;

    if res.rows_affected() > 0 {
        return Ok(None);
    }

    // Verify the author too: a re-ack for someone else's row would tell this
    // client its op committed when the changes were actually discarded.
    let row = sqlx::query(
        "SELECT seq FROM ops
         WHERE doc_id = $1 AND client_id = $2 AND client_op_id = $3 AND author_id = $4",
    )
    .bind(doc_id)
    .bind(client_id)
    .bind(client_op_id)
    .bind(author_id)
    .fetch_optional(&mut *conn)
    .await?;

    match row {
        Some(row) => Ok(Some(row.get("seq"))),
        None => Err(sqlx::Error::RowNotFound),
    }
}

/// The order an `op_multi` takes the documents' sequencing locks in: by id, so two commits over the same documents
/// never wait on each other crosswise.  The first document (the one the author has open) stays where the result
/// reports it, the order of `docs` is not changed.
pub fn lock_order(docs: &[Uuid]) -> Vec<Uuid> {
    let mut v = docs.to_vec();
    v.sort();
    v.dedup();
    v
}

/// Journal one op on each of several documents in one transaction (an `op_multi`): each takes its document's
/// sequencing lock (lock_order) and the seq after the newest op or snapshot, all under the one `client_op_id`.  A seq
/// another writer took meanwhile (a replica without the lock) rolls everything back and tries again.  Nothing is
/// written when the first document already has an op of that id from this client: the whole commit is there.
pub async fn insert_ops_atomic(
    pool: &PgPool,
    author_id: i64,
    client_id: &str,
    client_op_id: &str,
    ops: &[(Uuid, Value)],
) -> DbResult<MultiCommit> {
    let Some((first, _)) = ops.first() else { return Ok(MultiCommit::Done(Vec::new())) };
    let mut attempt = 0;
    loop {
        attempt += 1;
        let mut tx = pool.begin().await?;
        let had: Option<i64> = sqlx::query_scalar(
            "SELECT seq FROM ops WHERE doc_id = $1 AND client_id = $2 AND client_op_id = $3 AND author_id = $4",
        )
        .bind(first)
        .bind(client_id)
        .bind(client_op_id)
        .bind(author_id)
        .fetch_optional(&mut *tx)
        .await?;
        if let Some(seq) = had {
            return Ok(MultiCommit::Already(seq));
        }
        for doc in lock_order(&ops.iter().map(|(d, _)| *d).collect::<Vec<_>>()) {
            sqlx::query("SELECT pg_advisory_xact_lock(hashtextextended($1::text, 0))")
                .bind(doc)
                .execute(&mut *tx)
                .await?;
        }
        let mut done = Vec::with_capacity(ops.len());
        let mut failed = None;
        for (doc, changes) in ops {
            let head: i64 = sqlx::query_scalar(
                "SELECT GREATEST(COALESCE((SELECT MAX(seq) FROM ops WHERE doc_id = $1), 0),
                                 COALESCE((SELECT MAX(seq) FROM snapshots WHERE doc_id = $1), 0))",
            )
            .bind(doc)
            .fetch_one(&mut *tx)
            .await?;
            let res = sqlx::query(
                "INSERT INTO ops (doc_id, seq, author_id, client_id, client_op_id, base_seq, changes)
                 VALUES ($1, $2, $3, $4, $5, NULL, $6)",
            )
            .bind(doc)
            .bind(head + 1)
            .bind(author_id)
            .bind(client_id)
            .bind(client_op_id)
            .bind(changes)
            .execute(&mut *tx)
            .await;
            match res {
                Ok(_) => done.push((*doc, head + 1)),
                Err(e) => {
                    failed = Some(e);
                    break;
                }
            }
        }
        match failed {
            None => {
                tx.commit().await?;
                return Ok(MultiCommit::Done(done));
            }
            Some(e) if is_seq_taken(&e) && attempt < 50 => {
                drop(tx);
                continue;
            }
            Some(e) => return Err(e),
        }
    }
}

pub async fn remove_member(pool: &PgPool, project_id: Uuid, user_id: i64) -> DbResult<bool> {
    let res = sqlx::query("DELETE FROM permissions WHERE project_id = $1 AND user_id = $2")
        .bind(project_id)
        .bind(user_id)
        .execute(pool)
        .await?;
    Ok(res.rows_affected() > 0)
}

#[derive(Debug, Clone, sqlx::FromRow)]
pub struct Member {
    pub id: i64,
    pub login: String,
    pub avatar_url: Option<String>,
    pub role: String,
}

/// Members with a claimed grant (owner is implicit and not listed).
pub async fn list_members(pool: &PgPool, project_id: Uuid) -> DbResult<Vec<Member>> {
    sqlx::query_as::<_, Member>(
        "SELECT u.id, u.login, u.avatar_url, p.role FROM permissions p
         JOIN users u ON u.id = p.user_id
         WHERE p.project_id = $1
           AND p.user_id <> (SELECT owner_id FROM projects WHERE id = $1)
         ORDER BY u.login",
    )
    .bind(project_id)
    .fetch_all(pool)
    .await
}

/// Set a member's role exactly (unlike grant_role, this can downgrade).
pub async fn set_member_role(
    pool: &PgPool,
    project_id: Uuid,
    user_id: i64,
    role: &str,
) -> DbResult<bool> {
    let res = sqlx::query(
        // role_pinned: the owner chose this role, so a share link no longer raises it.
        "UPDATE permissions SET role = $3, role_pinned = true
         WHERE project_id = $1 AND user_id = $2
           AND user_id <> (SELECT owner_id FROM projects WHERE id = $1)",
    )
        .bind(project_id)
        .bind(user_id)
        .bind(role)
        .execute(pool)
        .await?;
    Ok(res.rows_affected() > 0)
}

/// Change the role a pending invite will grant once it is claimed.
pub async fn set_invite_role(
    pool: &PgPool,
    project_id: Uuid,
    perm_id: i64,
    role: &str,
    only_by: Option<i64>,
) -> DbResult<bool> {
    let res = sqlx::query(
        "UPDATE permissions SET role = $3 WHERE id = $1 AND project_id = $2 AND user_id IS NULL
           AND ($4::bigint IS NULL OR created_by = $4)",
    )
    .bind(perm_id)
    .bind(project_id)
    .bind(role)
    .bind(only_by)
    .execute(pool)
    .await?;
    Ok(res.rows_affected() > 0)
}

#[derive(Debug, Clone, sqlx::FromRow)]
pub struct ActiveLink {
    pub token: String,
    pub role: String,
    pub created_at: chrono::DateTime<chrono::Utc>,
    pub expires_at: Option<chrono::DateTime<chrono::Utc>>,
    pub label: Option<String>,
    pub uses: i64,
    pub created_by: i64,
    pub created_by_login: String,
}

/// Share links of a project that still work (neither revoked nor expired), newest first.
pub async fn list_share_links(pool: &PgPool, project_id: Uuid) -> DbResult<Vec<ActiveLink>> {
    sqlx::query_as::<_, ActiveLink>(
        "SELECT l.token, l.role, l.created_at, l.expires_at, l.label, l.uses, l.created_by,
                u.login AS created_by_login
         FROM share_links l JOIN users u ON u.id = l.created_by
         WHERE l.project_id = $1 AND l.revoked_at IS NULL
           AND (l.expires_at IS NULL OR l.expires_at > now())
         ORDER BY l.created_at DESC",
    )
    .bind(project_id)
    .fetch_all(pool)
    .await
}

pub async fn snapshot_at(pool: &PgPool, doc_id: Uuid, seq: i64) -> DbResult<Option<Vec<u8>>> {
    Ok(snapshot_bytes(pool, doc_id, Which::At(seq)).await?.map(|(_, content)| content))
}

/// Prune ops and unnamed snapshots that are safely behind snapshot coverage.
///
/// The full history (every op) is kept for 30 days so the timeline can be scrubbed
/// edit by edit; after that only what a kept version, a branch or a document held to a point of it still needs stays.
pub async fn prune(pool: &PgPool) -> DbResult<()> {
    // Projects that sat in the Trash for 30 days are gone for good.
    sqlx::query("DELETE FROM projects WHERE deleted_at < now() - interval '30 days'")
        .execute(pool)
        .await?;
    // what is held to a point of another document's history, before anything of a history goes
    crate::doc_refs::refresh(pool).await?;
    crate::doc_refs::refresh_points(pool).await?;
    sqlx::query(
        "DELETE FROM ops o
         WHERE o.created_at < now() - interval '30 days'
           AND o.seq <= COALESCE((SELECT MAX(s.seq) FROM snapshots s
                                  WHERE s.doc_id = o.doc_id AND s.name IS NULL), 0)
           -- a kept version is its snapshot plus these ops
           AND NOT EXISTS (SELECT 1 FROM version_docs v
                           WHERE v.doc_id = o.doc_id AND o.seq > v.snap_seq AND o.seq <= v.seq)
           -- a branch is merged by replaying what either side did since they last met
           AND NOT EXISTS (SELECT 1 FROM branch_docs b
                           WHERE (b.doc_id = o.doc_id AND o.seq > LEAST(b.merged_seq, b.fork_seq))
                              OR (b.parent_doc_id = o.doc_id AND o.seq > LEAST(b.synced_seq, b.fork_seq)))
           -- a point of its history another document is held to is the snapshot before it plus these ops
           AND NOT EXISTS (SELECT 1 FROM doc_refs r
                           WHERE r.to_doc = o.doc_id AND o.seq <= r.seq
                             AND o.seq > COALESCE((SELECT MAX(x.seq) FROM snapshots x WHERE x.doc_id = o.doc_id AND x.seq <= r.seq), -1))",
    )
    .execute(pool)
    .await?;
    sqlx::query(
        "DELETE FROM snapshots s
         WHERE s.name IS NULL
           AND s.created_at < now() - interval '30 days'
           AND s.seq < (SELECT MAX(s2.seq) FROM snapshots s2
                        WHERE s2.doc_id = s.doc_id AND s2.name IS NULL)
           AND NOT EXISTS (SELECT 1 FROM version_docs v
                           WHERE v.doc_id = s.doc_id AND v.snap_seq = s.seq)
           -- ops that are still kept need the snapshot they sit on
           AND NOT EXISTS (SELECT 1 FROM ops o WHERE o.doc_id = s.doc_id AND o.seq = s.seq + 1)
           -- a branch remembers where it started
           AND NOT EXISTS (SELECT 1 FROM branch_docs b
                           WHERE b.doc_id = s.doc_id AND s.seq <= b.fork_seq)
           AND NOT EXISTS (SELECT 1 FROM doc_refs r
                           WHERE r.to_doc = s.doc_id AND r.seq >= s.seq
                             AND s.seq = (SELECT MAX(x.seq) FROM snapshots x WHERE x.doc_id = s.doc_id AND x.seq <= r.seq))",
    )
    .execute(pool)
    .await?;
    // files nothing points at any more
    crate::blobs::sweep(pool).await?;
    crate::mcp::trim_undo(pool).await?;
    Ok(())
}


/// Doc ids (among `doc_ids`) that have at least one rendered preview.
pub async fn docs_with_previews(pool: &PgPool, doc_ids: &[Uuid]) -> DbResult<Vec<Uuid>> {
    let rows: Vec<Uuid> = sqlx::query_scalar(
        "SELECT DISTINCT doc_id FROM doc_previews WHERE doc_id = ANY($1)",
    )
    .bind(doc_ids)
    .fetch_all(pool)
    .await?;
    Ok(rows)
}

#[cfg(test)]
mod new_project_visibility {
    use super::public_unless_private;

    #[test]
    fn public_unless_private_was_ticked() {
        assert!(public_unless_private(None, None));
        assert!(public_unless_private(Some(false), None));
        assert!(public_unless_private(None, Some(true)));
        assert!(!public_unless_private(Some(true), None));
        assert!(!public_unless_private(None, Some(false)));
        assert!(!public_unless_private(Some(true), Some(true)));
    }
}
