//! A project the browser keeps in step with a folder on the person's own computer
//! (web/platform/localfolder).  The folder and its git repository live only in the browser;
//! here is the project's side: what each file is now, laid out as KiCad saves it, with the
//! git blob id the browser compares against the folder, and taking a file the folder
//! changed (an edit outside, a branch switched) back in as the project's new content.

use axum::body::Bytes;
use axum::extract::{Path, Query, State};
use axum::http::{header, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use serde::Deserialize;
use serde_json::{json, Value};
use uuid::Uuid;

use crate::auth::AuthUser;
use crate::error::{AppError, AppResult};
use crate::github::{access, blob_sha, freshen, local_files, snapshot_file};
use crate::http::{allowed_file, doc_type_for, MAX_FILE_BYTES};
use crate::persist;
use crate::AppState;

fn require_editor(a: &crate::github::Access) -> AppResult<()> {
    if a.role != "editor" {
        return Err(AppError::Api(StatusCode::FORBIDDEN, "forbidden", "Only editors can keep a project in step with a folder.".into()));
    }
    Ok(())
}

/// A path inside the project as the folder names it: relative, no `..`, a file a project may hold.
pub(crate) fn clean_path(p: &str) -> AppResult<String> {
    let p = p.trim();
    let bad = p.is_empty()
        || p.len() > 400
        || p.starts_with('/')
        || p.contains('\\')
        || p.split('/').any(|s| s.is_empty() || s == "." || s == "..")
        || p.chars().any(|c| c.is_control());
    if bad || !allowed_file(p) {
        return Err(AppError::BadRequest(format!("{p} is not a file a project can hold.")));
    }
    Ok(p.to_string())
}

/// GET: every file of the project as it is now, with its git blob id.  Edits newer than a
/// file's last save are folded in first, so the ids are of the design as it stands.
pub async fn files(State(state): State<AppState>, AuthUser(user): AuthUser, Path(id): Path<Uuid>) -> AppResult<Json<Value>> {
    access(&state, &user, id).await?;
    freshen(&state, id).await?;
    crate::compact::fold_project(&state.pool, id).await;
    let local = local_files(&state, id).await?;
    let out: Vec<Value> = local
        .iter()
        .map(|(path, f)| json!({ "path": path, "sha": f.sha, "size": f.size, "docType": f.doc.doc_type, "unsavedEdits": f.unsaved_ops }))
        .collect();
    Ok(Json(json!({ "files": out })))
}

#[derive(Deserialize)]
pub struct PathQuery {
    pub path: String,
}

/// GET: one file's bytes as `files` described them.
pub async fn file(State(state): State<AppState>, AuthUser(user): AuthUser, Path(id): Path<Uuid>, Query(q): Query<PathQuery>) -> AppResult<Response> {
    access(&state, &user, id).await?;
    let doc = persist::project_documents(&state.pool, id).await?.into_iter().find(|d| d.path == q.path).ok_or(AppError::NotFound)?;
    let (_, content) = snapshot_file(&state, &doc).await?.ok_or(AppError::NotFound)?;
    let mut r = ([(header::CONTENT_TYPE, "application/octet-stream")], content).into_response();
    r.headers_mut().insert("cache-control", header::HeaderValue::from_static("no-store"));
    Ok(r)
}

/// PUT: the folder's copy of a file becomes the project's.  What it replaces is kept in History
/// first; a file the project does not have yet is added.
pub async fn put_file(
    State(state): State<AppState>,
    AuthUser(user): AuthUser,
    Path(id): Path<Uuid>,
    Query(q): Query<PathQuery>,
    body: Bytes,
) -> AppResult<Json<Value>> {
    let a = access(&state, &user, id).await?;
    require_editor(&a)?;
    let path = clean_path(&q.path)?;
    if body.len() as u64 > MAX_FILE_BYTES {
        return Err(AppError::BadRequest(format!("{path} is too large.")));
    }
    let docs = persist::project_documents(&state.pool, id).await?;
    match docs.into_iter().find(|d| d.path == path) {
        Some(doc) => {
            let same = snapshot_file(&state, &doc).await?.is_some_and(|(_, c)| blob_sha(&c) == blob_sha(&body));
            if same {
                return Ok(Json(json!({ "ok": true, "action": "unchanged" })));
            }
            crate::versions::keep_doc(&state.pool, id, user.id, "Before taking the local folder's copy", &doc).await?;
            crate::versions::reset_to_content(&state, user.id, doc.id, &body).await?;
            Ok(Json(json!({ "ok": true, "action": "updated" })))
        }
        None => {
            let doc = persist::create_document(&state.pool, id, &path, doc_type_for(&path)).await?;
            persist::insert_snapshot(&state.pool, doc.id, 0, &body, None, Some(user.id)).await?;
            Ok(Json(json!({ "ok": true, "action": "added", "docId": doc.id })))
        }
    }
}

/// DELETE: a file the folder no longer has leaves the project (kept so it can be restored).
pub async fn delete_file(State(state): State<AppState>, AuthUser(user): AuthUser, Path(id): Path<Uuid>, Query(q): Query<PathQuery>) -> AppResult<Json<Value>> {
    let a = access(&state, &user, id).await?;
    require_editor(&a)?;
    let Some(doc) = persist::project_documents(&state.pool, id).await?.into_iter().find(|d| d.path == q.path) else {
        return Ok(Json(json!({ "ok": true, "action": "absent" })));
    };
    crate::versions::keep_doc(&state.pool, id, user.id, "Before the local folder removed it", &doc).await?;
    persist::delete_document(&state.pool, doc.id).await?;
    Ok(Json(json!({ "ok": true, "action": "removed" })))
}

#[cfg(test)]
mod tests {
    use super::clean_path;

    #[test]
    fn paths_stay_inside_the_project() {
        assert_eq!(clean_path("board.kicad_pcb").unwrap(), "board.kicad_pcb");
        assert_eq!(clean_path("sub/sheet.kicad_sch").unwrap(), "sub/sheet.kicad_sch");
        for bad in ["", "/etc/x.kicad_sch", "../x.kicad_sch", "a//b.kicad_sch", "a\\b.kicad_sch", "./x.kicad_sch", "notes.exe"] {
            assert!(clean_path(bad).is_err(), "{bad}");
        }
    }
}
