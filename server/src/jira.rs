//! Jira link (migration 0295): a project's work items in Jira, beside its comments.
//!
//! - `GET    /api/projects/{id}/jira` — the linked issues, with their status refreshed when older than 5 minutes.
//! - `POST   /api/projects/{id}/jira/link` `{key, commentId?}` — link an issue that exists.
//! - `POST   /api/projects/{id}/jira/issues` `{summary, description?, projectKey?, issueType?, commentId?}` — make an
//!   issue in Jira (Jira Cloud REST v3) and link it; made from a comment thread, it links back to the thread.
//! - `DELETE /api/projects/{id}/jira/{key}` — unlink (the issue stays in Jira).
//!
//! The project's secrets hold the connection (secrets.rs, set by an editor): JIRA_URL (https://acme.atlassian.net),
//! JIRA_EMAIL and JIRA_API_TOKEN (basic auth, as Atlassian's API tokens work), JIRA_PROJECT (the default project
//! key for new issues).  Anyone who can see the project sees its links; editors link, make and unlink.  On the hosted
//! service the link comes with the Team plan (billing.rs features.jira).
use axum::extract::{Path, State};
use axum::http::StatusCode;
use axum::routing::{delete, get, post};
use axum::{Json, Router};
use serde::Deserialize;
use serde_json::{json, Value};
use sqlx::Row;
use uuid::Uuid;

use crate::auth::AuthUser;
use crate::error::{AppError, AppResult};
use crate::persist::{self, User};
use crate::AppState;

pub fn routes() -> Router<AppState> {
    Router::new()
        .route("/api/projects/{id}/jira", get(list))
        .route("/api/projects/{id}/jira/link", post(link))
        .route("/api/projects/{id}/jira/issues", post(create))
        .route("/api/projects/{id}/jira/{key}", delete(unlink))
}

fn bad(msg: impl Into<String>) -> AppError {
    AppError::BadRequest(msg.into())
}

/// An issue key: PROJECT-123.
pub fn clean_key(s: &str) -> AppResult<String> {
    let k = s.trim().to_ascii_uppercase();
    let ok = k.split_once('-').is_some_and(|(p, n)| {
        !p.is_empty() && p.len() <= 20 && p.chars().next().is_some_and(|c| c.is_ascii_alphabetic())
            && p.chars().all(|c| c.is_ascii_alphanumeric() || c == '_') && !n.is_empty() && n.len() <= 10 && n.chars().all(|c| c.is_ascii_digit())
    });
    if ok { Ok(k) } else { Err(bad("A Jira issue key looks like ABC-123.")) }
}

async fn role(state: &AppState, user: &User, project: Uuid) -> AppResult<String> {
    persist::effective_role(&state.pool, user.id, project).await?.ok_or(AppError::NotFound)
}

async fn plan_allows(state: &AppState, project: Uuid) -> AppResult<()> {
    if crate::billing::project_entitlements(&state.pool, project).await?.jira {
        Ok(())
    } else {
        Err(AppError::Api(StatusCode::PAYMENT_REQUIRED, "plan_required", "The Jira link comes with the Team plan. Move the project into a team on the Team plan".into()))
    }
}

struct Conn {
    base: reqwest::Url,
    email: String,
    token: String,
    project: Option<String>,
}

async fn conn(state: &AppState, project: Uuid) -> AppResult<Conn> {
    let get = |n: &'static str| crate::secrets::secret_value(state, project, n);
    let (url, email, token) = (get("JIRA_URL").await?, get("JIRA_EMAIL").await?, get("JIRA_API_TOKEN").await?);
    let (Some(url), Some(email), Some(token)) = (url, email, token) else {
        return Err(AppError::Api(StatusCode::CONFLICT, "jira_not_set_up",
            "Set the project secrets JIRA_URL, JIRA_EMAIL and JIRA_API_TOKEN first (Project secrets, editors only).".into()));
    };
    let base = crate::secrets::vet_url(&url).await?;
    Ok(Conn { base, email, token, project: get("JIRA_PROJECT").await?.filter(|p| !p.trim().is_empty()) })
}

impl Conn {
    fn url(&self, path: &str) -> String {
        format!("{}{}", self.base.as_str().trim_end_matches('/'), path)
    }
    fn browse(&self, key: &str) -> String {
        self.url(&format!("/browse/{key}"))
    }
    async fn send(&self, rb: reqwest::RequestBuilder) -> AppResult<Value> {
        let r = rb
            .basic_auth(&self.email, Some(&self.token))
            .header(reqwest::header::ACCEPT, "application/json")
            .timeout(std::time::Duration::from_secs(20))
            .send()
            .await
            .map_err(|e| AppError::Api(StatusCode::BAD_GATEWAY, "jira_unreachable", format!("Jira did not answer: {e}")))?;
        let status = r.status();
        let body: Value = r.json().await.unwrap_or(Value::Null);
        if status == reqwest::StatusCode::NOT_FOUND {
            return Err(AppError::Api(StatusCode::NOT_FOUND, "jira_not_found", "Jira has no such issue, or this account cannot see it.".into()));
        }
        if status == reqwest::StatusCode::UNAUTHORIZED || status == reqwest::StatusCode::FORBIDDEN {
            return Err(AppError::Api(StatusCode::BAD_GATEWAY, "jira_denied", "Jira refused the JIRA_EMAIL and JIRA_API_TOKEN secrets.".into()));
        }
        if !status.is_success() {
            let why = body.get("errorMessages").and_then(Value::as_array).and_then(|a| a.first()).and_then(Value::as_str)
                .map(str::to_string)
                .or_else(|| body.get("errors").map(|e| e.to_string()))
                .unwrap_or_else(|| status.to_string());
            return Err(AppError::Api(StatusCode::BAD_GATEWAY, "jira_error", format!("Jira answered: {why}")));
        }
        Ok(body)
    }
    async fn issue(&self, http: &reqwest::Client, key: &str) -> AppResult<(String, String)> {
        let j = self.send(http.get(self.url(&format!("/rest/api/3/issue/{key}?fields=summary,status")))).await?;
        let summary = j.pointer("/fields/summary").and_then(Value::as_str).unwrap_or("").to_string();
        let status = j.pointer("/fields/status/name").and_then(Value::as_str).unwrap_or("").to_string();
        Ok((summary, status))
    }
}

/// Plain text as Atlassian Document Format: one paragraph per line.
pub fn adf(text: &str) -> Value {
    let paras: Vec<Value> = text
        .lines()
        .map(|l| if l.trim().is_empty() { json!({ "type": "paragraph", "content": [] }) } else { json!({ "type": "paragraph", "content": [{ "type": "text", "text": l }] }) })
        .collect();
    json!({ "type": "doc", "version": 1, "content": paras })
}

fn row_json(r: &sqlx::postgres::PgRow) -> Value {
    json!({ "key": r.get::<String, _>("issue_key"), "url": r.get::<String, _>("issue_url"), "summary": r.get::<String, _>("summary"),
            "status": r.get::<String, _>("status"), "commentId": r.get::<Option<i64>, _>("comment_id"),
            "linkedBy": r.get::<Option<String>, _>("login"), "linkedAt": r.get::<chrono::DateTime<chrono::Utc>, _>("created_at").to_rfc3339() })
}

async fn rows(state: &AppState, project: Uuid) -> AppResult<Vec<sqlx::postgres::PgRow>> {
    Ok(sqlx::query(
        "SELECT j.issue_key, j.issue_url, j.summary, j.status, j.comment_id, j.created_at, j.refreshed_at, u.login
         FROM jira_links j LEFT JOIN users u ON u.id = j.created_by WHERE j.project_id = $1 ORDER BY j.created_at DESC",
    )
    .bind(project)
    .fetch_all(&state.pool)
    .await?)
}

pub async fn list(State(state): State<AppState>, AuthUser(user): AuthUser, Path(id): Path<Uuid>) -> AppResult<Json<Value>> {
    role(&state, &user, id).await?;
    let mut list = rows(&state, id).await?;
    // Statuses go stale in Jira's own time: refresh what is older than five minutes, best effort.
    let stale: Vec<String> = list
        .iter()
        .filter(|r| chrono::Utc::now() - r.get::<chrono::DateTime<chrono::Utc>, _>("refreshed_at") > chrono::Duration::minutes(5))
        .map(|r| r.get("issue_key"))
        .collect();
    let mut connected = false;
    if let Ok(c) = conn(&state, id).await {
        connected = true;
        if !stale.is_empty() {
            let http = reqwest::Client::new();
            for k in stale.iter().take(50) {
                if let Ok((summary, status)) = c.issue(&http, k).await {
                    sqlx::query("UPDATE jira_links SET summary = $3, status = $4, refreshed_at = now() WHERE project_id = $1 AND issue_key = $2")
                        .bind(id).bind(k).bind(&summary).bind(&status).execute(&state.pool).await?;
                }
            }
            list = rows(&state, id).await?;
        }
    }
    Ok(Json(json!({ "connected": connected, "links": list.iter().map(row_json).collect::<Vec<_>>() })))
}

async fn editor_with_plan(state: &AppState, user: &User, id: Uuid) -> AppResult<Conn> {
    if role(state, user, id).await? != "editor" {
        return Err(AppError::Api(StatusCode::FORBIDDEN, "edit_denied", "Only an editor of the project can do that.".into()));
    }
    plan_allows(state, id).await?;
    conn(state, id).await
}

async fn comment_of(state: &AppState, project: Uuid, comment: Option<i64>) -> AppResult<Option<i64>> {
    let Some(c) = comment else { return Ok(None) };
    let ok: bool = sqlx::query_scalar("SELECT EXISTS (SELECT 1 FROM comments c LEFT JOIN documents d ON d.id = c.doc_id WHERE c.id = $1 AND COALESCE(c.project_id, d.project_id) = $2)")
        .bind(c).bind(project).fetch_one(&state.pool).await?;
    if ok { Ok(Some(c)) } else { Err(bad("That comment is not in this project.")) }
}

async fn store(state: &AppState, project: Uuid, user: i64, key: &str, url: &str, summary: &str, status: &str, comment: Option<i64>) -> AppResult<Value> {
    let r = sqlx::query(
        "INSERT INTO jira_links (project_id, issue_key, issue_url, summary, status, comment_id, created_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         ON CONFLICT (project_id, issue_key) DO UPDATE SET summary = EXCLUDED.summary, status = EXCLUDED.status,
              comment_id = COALESCE(EXCLUDED.comment_id, jira_links.comment_id), refreshed_at = now()
         RETURNING issue_key, issue_url, summary, status, comment_id, created_at, refreshed_at, NULL::text AS login",
    )
    .bind(project).bind(key).bind(url).bind(summary).bind(status).bind(comment).bind(user)
    .fetch_one(&state.pool)
    .await?;
    if let Some(team) = crate::teams::team_of_project(&state.pool, project).await? {
        crate::teams::audit(&state.pool, team, Some(user), "jira.link", key, json!({ "project": project })).await;
    }
    Ok(row_json(&r))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LinkBody {
    pub key: String,
    pub comment_id: Option<i64>,
}

pub async fn link(State(state): State<AppState>, AuthUser(user): AuthUser, Path(id): Path<Uuid>, Json(b): Json<LinkBody>) -> AppResult<Json<Value>> {
    let key = clean_key(&b.key)?;
    let c = editor_with_plan(&state, &user, id).await?;
    let comment = comment_of(&state, id, b.comment_id).await?;
    let (summary, status) = c.issue(&reqwest::Client::new(), &key).await?;
    Ok(Json(store(&state, id, user.id, &key, &c.browse(&key), &summary, &status, comment).await?))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateBody {
    pub summary: String,
    #[serde(default)]
    pub description: String,
    pub project_key: Option<String>,
    pub issue_type: Option<String>,
    pub comment_id: Option<i64>,
}

pub async fn create(State(state): State<AppState>, AuthUser(user): AuthUser, Path(id): Path<Uuid>, Json(b): Json<CreateBody>) -> AppResult<Json<Value>> {
    let summary = b.summary.trim().replace('\n', " ");
    if summary.is_empty() || summary.chars().count() > 255 {
        return Err(bad("An issue needs a summary of 1 to 255 characters."));
    }
    let c = editor_with_plan(&state, &user, id).await?;
    let comment = comment_of(&state, id, b.comment_id).await?;
    let pkey = b.project_key.as_deref().map(str::trim).filter(|s| !s.is_empty()).map(str::to_string).or(c.project.clone())
        .ok_or_else(|| bad("Say which Jira project (projectKey), or set the JIRA_PROJECT secret."))?;
    let project = persist::get_project(&state.pool, id).await?.ok_or(AppError::NotFound)?;
    let back = match comment {
        Some(cid) => format!("{}/p/{id}?comment={cid}", state.cfg.site_url.trim_end_matches('/')),
        None => format!("{}/p/{id}", state.cfg.site_url.trim_end_matches('/')),
    };
    let text = format!("{}\n\nFrom Junction, project \"{}\": {back}", b.description.trim(), project.name);
    let body = json!({ "fields": {
        "project": { "key": pkey.to_ascii_uppercase() },
        "summary": summary,
        "issuetype": { "name": b.issue_type.as_deref().filter(|s| !s.trim().is_empty()).unwrap_or("Task") },
        "description": adf(text.trim_start()),
    }});
    let http = reqwest::Client::new();
    let made = c.send(http.post(c.url("/rest/api/3/issue")).json(&body)).await?;
    let key = made.get("key").and_then(Value::as_str).ok_or_else(|| AppError::Api(StatusCode::BAD_GATEWAY, "jira_error", "Jira made no issue key".into()))?;
    let key = clean_key(key)?;
    let (summary, status) = c.issue(&http, &key).await.unwrap_or((summary, String::new()));
    Ok(Json(store(&state, id, user.id, &key, &c.browse(&key), &summary, &status, comment).await?))
}

pub async fn unlink(State(state): State<AppState>, AuthUser(user): AuthUser, Path((id, key)): Path<(Uuid, String)>) -> AppResult<Json<Value>> {
    if role(&state, &user, id).await? != "editor" {
        return Err(AppError::Api(StatusCode::FORBIDDEN, "edit_denied", "Only an editor of the project can do that.".into()));
    }
    let key = clean_key(&key)?;
    let n = sqlx::query("DELETE FROM jira_links WHERE project_id = $1 AND issue_key = $2").bind(id).bind(&key).execute(&state.pool).await?.rows_affected();
    if n == 0 {
        return Err(AppError::NotFound);
    }
    if let Some(team) = crate::teams::team_of_project(&state.pool, id).await? {
        crate::teams::audit(&state.pool, team, Some(user.id), "jira.unlink", &key, json!({ "project": id })).await;
    }
    Ok(Json(json!({ "ok": true })))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keys() {
        assert_eq!(clean_key(" hw-12 ").unwrap(), "HW-12");
        assert_eq!(clean_key("A1_B-7").unwrap(), "A1_B-7");
        assert!(clean_key("12-3").is_err());
        assert!(clean_key("HW-").is_err());
        assert!(clean_key("HW-1/../x").is_err());
    }

    #[test]
    fn adf_paragraphs() {
        let d = adf("one\n\ntwo");
        assert_eq!(d["content"].as_array().unwrap().len(), 3);
        assert_eq!(d["content"][2]["content"][0]["text"], "two");
    }
}
