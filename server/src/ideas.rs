//! The public ideas board (forum request "a public ideas board with voting", like Altium's BugCrunch and Cadence's
//! community ideas): anyone can read it at /ideas; signed-in people post ideas, vote for them (one vote each, which
//! they can take back) and comment; the maintainers (KC_ADMINS) mark each idea open, planned, started, done, declined
//! or a duplicate of another, with a note.  Its author can edit an idea while it is open, and take it down.
//!
//! - `GET    /api/ideas?q=&status=&area=&sort=top|new|updated&limit=` — `{ideas: [...], counts: {status: n}}`
//! - `GET    /api/ideas/{id}` — one idea with its comments
//! - `POST   /api/ideas` — `{title, body?, area?}`
//! - `PATCH  /api/ideas/{id}` — author: `{title?, body?, area?}`; maintainer: also `{status?, status_note?, duplicate_of?}`
//! - `DELETE /api/ideas/{id}` — its author or a maintainer
//! - `POST   /api/ideas/{id}/vote` — `{vote: true|false}`
//! - `POST   /api/ideas/{id}/comments` — `{body}`
//! - `DELETE /api/ideas/{id}/comments/{comment}` — its author or a maintainer

use axum::extract::{Path, Query, State};
use axum::Json;
use serde::Deserialize;
use serde_json::{json, Value};
use sqlx::Row;
use uuid::Uuid;

use crate::auth::{AuthUser, MaybeAuthUser};
use crate::error::{AppError, AppResult};
use crate::AppState;

pub const STATUSES: &[&str] = &["open", "planned", "started", "done", "declined", "duplicate"];
pub const AREAS: &[&str] = &["schematic", "pcb", "libraries", "simulation", "manufacturing", "collaboration", "web", "desktop", "ai", "other"];
/// Ideas one person may post in a day (the board is public; this keeps it readable).
const IDEAS_PER_DAY: i64 = 10;
const COMMENTS_PER_HOUR: i64 = 30;

#[derive(Deserialize)]
pub struct ListQuery {
    #[serde(default)]
    pub q: Option<String>,
    #[serde(default)]
    pub status: Option<String>,
    #[serde(default)]
    pub area: Option<String>,
    #[serde(default)]
    pub sort: Option<String>,
    #[serde(default)]
    pub limit: Option<i64>,
}

/// A title, body and area as the board keeps them, or why not.
pub fn clean_idea(title: &str, body: &str, area: Option<&str>) -> Result<(String, String, String), String> {
    let title = title.split_whitespace().collect::<Vec<_>>().join(" ");
    if title.chars().count() < 8 {
        return Err("say what the idea is in a title of at least 8 characters".into());
    }
    if title.chars().count() > 140 {
        return Err("keep the title under 140 characters; the details go in the description".into());
    }
    if body.chars().count() > 8000 {
        return Err("keep the description under 8000 characters".into());
    }
    let area = area.unwrap_or("other").trim().to_lowercase();
    if !AREAS.contains(&area.as_str()) {
        return Err(format!("the area is one of {}", AREAS.join(", ")));
    }
    Ok((title, body.trim().to_string(), area))
}

/// How well an idea matches a search (0 = not at all): title words over the description.
pub fn score(q: &str, title: &str, body: &str) -> i32 {
    crate::public_blocks::score(q, title, "", body)
}

const COLUMNS: &str = "i.id, i.title, i.body, i.area, i.status, i.status_note, i.duplicate_of, i.votes, i.comments, i.created_at, i.updated_at,
                       u.login AS author, u.avatar_url AS author_avatar";

fn idea_json(r: &sqlx::postgres::PgRow, voted: bool) -> Value {
    let t = |c: &str| r.get::<chrono::DateTime<chrono::Utc>, _>(c).to_rfc3339();
    json!({
        "id": r.get::<Uuid, _>("id"), "title": r.get::<String, _>("title"), "body": r.get::<String, _>("body"),
        "area": r.get::<String, _>("area"), "status": r.get::<String, _>("status"), "statusNote": r.get::<String, _>("status_note"),
        "duplicateOf": r.get::<Option<Uuid>, _>("duplicate_of"), "votes": r.get::<i32, _>("votes"), "comments": r.get::<i32, _>("comments"),
        "author": r.get::<Option<String>, _>("author"), "authorAvatar": r.get::<Option<String>, _>("author_avatar"),
        "createdAt": t("created_at"), "updatedAt": t("updated_at"), "voted": voted,
    })
}

async fn my_votes(state: &AppState, user: Option<i64>, ids: &[Uuid]) -> AppResult<std::collections::HashSet<Uuid>> {
    let Some(user) = user else { return Ok(Default::default()) };
    let rows: Vec<Uuid> = sqlx::query_scalar("SELECT idea_id FROM idea_votes WHERE user_id = $1 AND idea_id = ANY($2)")
        .bind(user).bind(ids).fetch_all(&state.pool).await.map_err(|e| anyhow::anyhow!("idea votes: {e}"))?;
    Ok(rows.into_iter().collect())
}

/// `GET /api/ideas`
pub async fn list(State(state): State<AppState>, MaybeAuthUser(user): MaybeAuthUser, Query(q): Query<ListQuery>) -> AppResult<Json<Value>> {
    let limit = q.limit.unwrap_or(100).clamp(1, 500) as usize;
    let order = match q.sort.as_deref() { Some("new") => "i.created_at DESC", Some("updated") => "i.updated_at DESC", _ => "i.votes DESC, i.created_at DESC" };
    let status = q.status.as_deref().filter(|s| !s.is_empty() && *s != "all");
    let area = q.area.as_deref().filter(|s| !s.is_empty() && *s != "all");
    let rows = sqlx::query(&format!(
        "SELECT {COLUMNS} FROM ideas i LEFT JOIN users u ON u.id = i.author_id
         WHERE ($1::text IS NULL OR i.status = $1) AND ($2::text IS NULL OR i.area = $2) ORDER BY {order} LIMIT 5000"))
        .bind(status).bind(area).fetch_all(&state.pool).await.map_err(|e| anyhow::anyhow!("ideas: {e}"))?;
    let words = q.q.as_deref().map(str::trim).filter(|s| !s.is_empty());
    let mut found: Vec<(i32, &sqlx::postgres::PgRow)> = rows.iter().filter_map(|r| {
        let s = match words { Some(w) => score(w, &r.get::<String, _>("title"), &r.get::<String, _>("body")), None => 1 };
        (s > 0).then_some((s, r))
    }).collect();
    if words.is_some() {
        found.sort_by(|a, b| b.0.cmp(&a.0));
    }
    found.truncate(limit);
    let ids: Vec<Uuid> = found.iter().map(|(_, r)| r.get("id")).collect();
    let mine = my_votes(&state, user.as_ref().map(|u| u.id), &ids).await?;
    let counts: Vec<(String, i64)> = sqlx::query_as("SELECT status, count(*) FROM ideas GROUP BY status").fetch_all(&state.pool).await
        .map_err(|e| anyhow::anyhow!("idea counts: {e}"))?;
    Ok(Json(json!({
        "ideas": found.iter().map(|(_, r)| { let mut v = idea_json(r, mine.contains(&r.get::<Uuid, _>("id"))); v["body"] = json!(excerpt(&r.get::<String, _>("body"))); v }).collect::<Vec<_>>(),
        "counts": counts.into_iter().collect::<std::collections::HashMap<_, _>>(),
        "statuses": STATUSES, "areas": AREAS,
        "maintainer": user.as_ref().is_some_and(|u| crate::plugins::is_admin(&u.login)),
    })))
}

/// The start of a description, for the list.
pub fn excerpt(body: &str) -> String {
    let t: String = body.chars().take(281).collect();
    if t.chars().count() > 280 { format!("{}…", t.chars().take(280).collect::<String>().trim_end()) } else { t }
}

async fn one(state: &AppState, id: Uuid) -> AppResult<sqlx::postgres::PgRow> {
    sqlx::query(&format!("SELECT {COLUMNS}, i.author_id FROM ideas i LEFT JOIN users u ON u.id = i.author_id WHERE i.id = $1"))
        .bind(id).fetch_optional(&state.pool).await.map_err(|e| anyhow::anyhow!("idea: {e}"))?.ok_or(AppError::NotFound)
}

/// `GET /api/ideas/{id}`
pub async fn get_one(State(state): State<AppState>, MaybeAuthUser(user): MaybeAuthUser, Path(id): Path<Uuid>) -> AppResult<Json<Value>> {
    let r = one(&state, id).await?;
    let voted = !my_votes(&state, user.as_ref().map(|u| u.id), &[id]).await?.is_empty();
    let mut v = idea_json(&r, voted);
    let comments = sqlx::query("SELECT c.id, c.body, c.created_at, u.login, u.avatar_url, c.author_id FROM idea_comments c LEFT JOIN users u ON u.id = c.author_id
                                WHERE c.idea_id = $1 ORDER BY c.created_at")
        .bind(id).fetch_all(&state.pool).await.map_err(|e| anyhow::anyhow!("idea comments: {e}"))?;
    let me = user.as_ref().map(|u| u.id);
    let admin = user.as_ref().is_some_and(|u| crate::plugins::is_admin(&u.login));
    v["commentList"] = json!(comments.iter().map(|c| json!({
        "id": c.get::<Uuid, _>("id"), "body": c.get::<String, _>("body"), "createdAt": c.get::<chrono::DateTime<chrono::Utc>, _>("created_at").to_rfc3339(),
        "author": c.get::<Option<String>, _>("login"), "authorAvatar": c.get::<Option<String>, _>("avatar_url"),
        "mine": me.is_some() && c.get::<Option<i64>, _>("author_id") == me,
    })).collect::<Vec<_>>());
    v["mine"] = json!(me.is_some() && r.get::<Option<i64>, _>("author_id") == me);
    v["maintainer"] = json!(admin);
    if let Some(dup) = r.get::<Option<Uuid>, _>("duplicate_of") {
        if let Ok(d) = one(&state, dup).await {
            v["duplicate"] = json!({ "id": dup, "title": d.get::<String, _>("title") });
        }
    }
    Ok(Json(v))
}

#[derive(Deserialize)]
pub struct NewIdea {
    pub title: String,
    #[serde(default)]
    pub body: String,
    #[serde(default)]
    pub area: Option<String>,
}

/// `POST /api/ideas`
pub async fn create(State(state): State<AppState>, AuthUser(user): AuthUser, Json(n): Json<NewIdea>) -> AppResult<Json<Value>> {
    let (title, body, area) = clean_idea(&n.title, &n.body, n.area.as_deref()).map_err(AppError::BadRequest)?;
    let today: i64 = sqlx::query_scalar("SELECT count(*) FROM ideas WHERE author_id = $1 AND created_at > now() - interval '1 day'")
        .bind(user.id).fetch_one(&state.pool).await.map_err(|e| anyhow::anyhow!("ideas: {e}"))?;
    if today >= IDEAS_PER_DAY && !crate::plugins::is_admin(&user.login) {
        return Err(AppError::BadRequest(format!("{IDEAS_PER_DAY} ideas a day is the limit; vote for or comment on the others meanwhile")));
    }
    let mut tx = state.pool.begin().await?;
    let id: Uuid = sqlx::query_scalar("INSERT INTO ideas (author_id, title, body, area, votes) VALUES ($1, $2, $3, $4, 1) RETURNING id")
        .bind(user.id).bind(&title).bind(&body).bind(&area).fetch_one(&mut *tx).await.map_err(|e| anyhow::anyhow!("new idea: {e}"))?;
    // Its author votes for it.
    sqlx::query("INSERT INTO idea_votes (idea_id, user_id) VALUES ($1, $2)").bind(id).bind(user.id).execute(&mut *tx).await?;
    tx.commit().await?;
    Ok(Json(json!({ "id": id, "title": title, "area": area, "votes": 1 })))
}

#[derive(Deserialize)]
pub struct EditIdea {
    #[serde(default)]
    pub title: Option<String>,
    #[serde(default)]
    pub body: Option<String>,
    #[serde(default)]
    pub area: Option<String>,
    #[serde(default)]
    pub status: Option<String>,
    #[serde(default)]
    pub status_note: Option<String>,
    #[serde(default)]
    pub duplicate_of: Option<Uuid>,
}

/// `PATCH /api/ideas/{id}`
pub async fn edit(State(state): State<AppState>, AuthUser(user): AuthUser, Path(id): Path<Uuid>, Json(e): Json<EditIdea>) -> AppResult<Json<Value>> {
    let r = one(&state, id).await?;
    let admin = crate::plugins::is_admin(&user.login);
    let author = r.get::<Option<i64>, _>("author_id") == Some(user.id);
    if e.title.is_some() || e.body.is_some() || e.area.is_some() {
        if !admin && !(author && r.get::<String, _>("status") == "open") {
            return Err(AppError::BadRequest("only its author can edit an idea, while it is still open".into()));
        }
        let (title, body, area) = clean_idea(
            e.title.as_deref().unwrap_or(&r.get::<String, _>("title")),
            e.body.as_deref().unwrap_or(&r.get::<String, _>("body")),
            Some(e.area.as_deref().unwrap_or(&r.get::<String, _>("area"))),
        ).map_err(AppError::BadRequest)?;
        sqlx::query("UPDATE ideas SET title = $2, body = $3, area = $4, updated_at = now() WHERE id = $1")
            .bind(id).bind(title).bind(body).bind(area).execute(&state.pool).await?;
    }
    if e.status.is_some() || e.status_note.is_some() || e.duplicate_of.is_some() {
        if !admin {
            return Err(AppError::Forbidden);
        }
        let status = e.status.clone().unwrap_or_else(|| r.get("status"));
        if !STATUSES.contains(&status.as_str()) {
            return Err(AppError::BadRequest(format!("the status is one of {}", STATUSES.join(", "))));
        }
        if status == "duplicate" && e.duplicate_of.is_none() && r.get::<Option<Uuid>, _>("duplicate_of").is_none() {
            return Err(AppError::BadRequest("say which idea this one duplicates (duplicate_of)".into()));
        }
        if e.duplicate_of == Some(id) {
            return Err(AppError::BadRequest("an idea cannot duplicate itself".into()));
        }
        if let Some(d) = e.duplicate_of {
            one(&state, d).await?;
        }
        let dup = if status == "duplicate" { e.duplicate_of.or_else(|| r.get("duplicate_of")) } else { None };
        let note: String = e.status_note.clone().unwrap_or_else(|| r.get("status_note")).chars().take(2000).collect();
        sqlx::query("UPDATE ideas SET status = $2, status_note = $3, duplicate_of = $4, updated_at = now() WHERE id = $1")
            .bind(id).bind(&status).bind(note).bind(dup).execute(&state.pool).await?;
        // A duplicate's voters count for the idea it duplicates.
        if let Some(d) = dup {
            sqlx::query("INSERT INTO idea_votes (idea_id, user_id) SELECT $2, user_id FROM idea_votes WHERE idea_id = $1 ON CONFLICT DO NOTHING")
                .bind(id).bind(d).execute(&state.pool).await?;
            sqlx::query("UPDATE ideas SET votes = (SELECT count(*) FROM idea_votes WHERE idea_id = $1) WHERE id = $1").bind(d).execute(&state.pool).await?;
        }
    }
    get_one(State(state), MaybeAuthUser(Some(user)), Path(id)).await
}

/// `DELETE /api/ideas/{id}`
pub async fn remove(State(state): State<AppState>, AuthUser(user): AuthUser, Path(id): Path<Uuid>) -> AppResult<Json<Value>> {
    let r = one(&state, id).await?;
    if r.get::<Option<i64>, _>("author_id") != Some(user.id) && !crate::plugins::is_admin(&user.login) {
        return Err(AppError::Forbidden);
    }
    sqlx::query("DELETE FROM ideas WHERE id = $1").bind(id).execute(&state.pool).await?;
    Ok(Json(json!({ "ok": true })))
}

#[derive(Deserialize)]
pub struct Vote {
    #[serde(default = "yes")]
    pub vote: bool,
}

fn yes() -> bool {
    true
}

/// `POST /api/ideas/{id}/vote`
pub async fn vote(State(state): State<AppState>, AuthUser(user): AuthUser, Path(id): Path<Uuid>, Json(v): Json<Vote>) -> AppResult<Json<Value>> {
    one(&state, id).await?;
    let mut tx = state.pool.begin().await?;
    if v.vote {
        sqlx::query("INSERT INTO idea_votes (idea_id, user_id) VALUES ($1, $2) ON CONFLICT DO NOTHING").bind(id).bind(user.id).execute(&mut *tx).await?;
    } else {
        sqlx::query("DELETE FROM idea_votes WHERE idea_id = $1 AND user_id = $2").bind(id).bind(user.id).execute(&mut *tx).await?;
    }
    let votes: i32 = sqlx::query_scalar("UPDATE ideas SET votes = (SELECT count(*) FROM idea_votes WHERE idea_id = $1) WHERE id = $1 RETURNING votes")
        .bind(id).fetch_one(&mut *tx).await?;
    tx.commit().await?;
    Ok(Json(json!({ "id": id, "votes": votes, "voted": v.vote })))
}

#[derive(Deserialize)]
pub struct NewComment {
    pub body: String,
}

/// `POST /api/ideas/{id}/comments`
pub async fn comment(State(state): State<AppState>, AuthUser(user): AuthUser, Path(id): Path<Uuid>, Json(c): Json<NewComment>) -> AppResult<Json<Value>> {
    one(&state, id).await?;
    let body = c.body.trim();
    if body.is_empty() || body.chars().count() > 4000 {
        return Err(AppError::BadRequest("a comment has 1 to 4000 characters".into()));
    }
    let recent: i64 = sqlx::query_scalar("SELECT count(*) FROM idea_comments WHERE author_id = $1 AND created_at > now() - interval '1 hour'")
        .bind(user.id).fetch_one(&state.pool).await?;
    if recent >= COMMENTS_PER_HOUR && !crate::plugins::is_admin(&user.login) {
        return Err(AppError::BadRequest("that is a lot of comments for one hour; try again later".into()));
    }
    let mut tx = state.pool.begin().await?;
    let cid: Uuid = sqlx::query_scalar("INSERT INTO idea_comments (idea_id, author_id, body) VALUES ($1, $2, $3) RETURNING id")
        .bind(id).bind(user.id).bind(body).fetch_one(&mut *tx).await?;
    sqlx::query("UPDATE ideas SET comments = comments + 1, updated_at = now() WHERE id = $1").bind(id).execute(&mut *tx).await?;
    tx.commit().await?;
    Ok(Json(json!({ "id": cid, "ok": true })))
}

/// `DELETE /api/ideas/{id}/comments/{comment}`
pub async fn remove_comment(State(state): State<AppState>, AuthUser(user): AuthUser, Path((id, cid)): Path<(Uuid, Uuid)>) -> AppResult<Json<Value>> {
    let author: Option<Option<i64>> = sqlx::query_scalar("SELECT author_id FROM idea_comments WHERE id = $1 AND idea_id = $2")
        .bind(cid).bind(id).fetch_optional(&state.pool).await?;
    let Some(author) = author else { return Err(AppError::NotFound) };
    if author != Some(user.id) && !crate::plugins::is_admin(&user.login) {
        return Err(AppError::Forbidden);
    }
    let mut tx = state.pool.begin().await?;
    sqlx::query("DELETE FROM idea_comments WHERE id = $1").bind(cid).execute(&mut *tx).await?;
    sqlx::query("UPDATE ideas SET comments = GREATEST(comments - 1, 0) WHERE id = $1").bind(id).execute(&mut *tx).await?;
    tx.commit().await?;
    Ok(Json(json!({ "ok": true })))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ideas_are_cleaned_and_searched() {
        let (t, b, a) = clean_idea("  Hidden   net labels  ", " name a wire\n", Some("Schematic")).unwrap();
        assert_eq!((t.as_str(), b.as_str(), a.as_str()), ("Hidden net labels", "name a wire", "schematic"));
        assert!(clean_idea("short", "", None).is_err());
        assert!(clean_idea(&"x".repeat(141), "", None).is_err());
        assert!(clean_idea("A good long title", "", Some("kitchen")).is_err());
        assert_eq!(clean_idea("A good long title", "", None).unwrap().2, "other");
        assert!(score("hidden label", "Hidden net labels", "") > score("label", "Hidden net labels", ""));
        assert_eq!(score("router", "Hidden net labels", "for busy sheets"), 0);
        assert_eq!(excerpt("short"), "short");
        assert!(excerpt(&"word ".repeat(100)).ends_with('…'));
    }
}
