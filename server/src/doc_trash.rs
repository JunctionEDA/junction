//! Removing whole documents from a project safely: part studios (`.jpart`), assemblies (`.jasm`), stored 3D models
//! (`.step`, `.stp`) and PCB folders, as an assistant asks over MCP (`cad_remove_documents`, `cad_trash`,
//! `create_pcb` action remove) and as the tab bar and the Home tab do (`any: true`: every kind of document and
//! folder; web/platform/doctabs/actions.ts).  Nothing empties the trash by itself: a document stays in it until
//! someone restores it or deletes it for good.
//!
//!   POST /api/projects/{id}/docs/remove    {paths?, folder?, dry_run?, force?, permanent?, confirm?, any?}
//!   GET  /api/projects/{id}/doc-trash      what is in the project's trash, by batch
//!   POST /api/projects/{id}/doc-trash/restore {batch, paths?}
//!   POST /api/projects/{id}/doc-trash/purge   {batch?, all?, confirm: true}
//!
//! **Trash, not delete.**  A removed document keeps its id, history, comments and previews: it is moved under the
//! project's bookkeeping folder `.trash.collab/<batch>/<path>` (a path `is_local_state_path` calls bookkeeping, so
//! no listing, export, sync or upload ever shows or takes it) and recorded in `doc_trash`.  Restoring moves it back.
//! Only `permanent` with `confirm: true`, or a purge with `confirm: true`, deletes for good.
//!
//! **Exact paths.**  A path must name a document of the project exactly (letter case included); a near miss is
//! refused with what is there.  A folder must be a PCB folder (one holding a `.kicad_pro`).
//!
//! **Dependencies.**  Before anything moves, every other part studio, assembly, system and harness of the project is
//! read as it stands now (its stored file with the edits since folded in) and every board, footprint and schematic
//! as stored, and each one that names a document being removed (by id, or by path or file name for a 3D model) is
//! reported.  A removal that would break such a reference is refused unless `force` is given; `dry_run` reports
//! everything and changes nothing.

use axum::extract::{Path, State};
use axum::response::{IntoResponse, Response};
use axum::Json;
use serde::Deserialize;
use serde_json::{json, Value};
use sqlx::Row;
use uuid::Uuid;

use crate::auth::AuthUser;
use crate::error::{AppError, AppResult};
use crate::http::notify_docs;
use crate::lenient_json::LenientJson;
use crate::persist::{self, Document};
use crate::AppState;

/// Where trashed documents live inside their project (bookkeeping: see `http::is_local_state_path`).
pub(crate) const TRASH_DIR: &str = ".trash.collab";

/// The document types this removes one by one.
fn removable(doc_type: &str) -> bool {
    matches!(doc_type, "part_studio" | "assembly" | "model3d")
}

/// A path the person names: exactly a document's, or an error saying what is there.
pub(crate) fn exact<'a>(docs: &'a [Document], path: &str) -> Result<&'a Document, String> {
    let want = path.trim().replace('\\', "/");
    if let Some(d) = docs.iter().find(|d| d.path == want) {
        return Ok(d);
    }
    let low = want.to_lowercase();
    let base = low.rsplit('/').next().unwrap_or(&low).to_string();
    let near: Vec<&str> = docs.iter().filter(|d| { let p = d.path.to_lowercase(); p == low || p.rsplit('/').next() == Some(base.as_str()) }).map(|d| d.path.as_str()).take(5).collect();
    if near.is_empty() {
        Err(format!("there is no document “{want}” in this project"))
    } else {
        Err(format!("there is no document “{want}” in this project (paths are exact; did you mean {}?)", near.iter().map(|p| format!("“{p}”")).collect::<Vec<_>>().join(", ")))
    }
}

/// The documents a removal takes: the named ones, or a PCB folder with everything in it.
pub(crate) fn plan_targets<'a>(docs: &'a [Document], paths: &[String], folder: Option<&str>) -> Result<Vec<&'a Document>, String> {
    let mut out: Vec<&Document> = Vec::new();
    if let Some(f) = folder {
        let f = f.trim().trim_matches('/');
        if f.is_empty() {
            return Err("the project's root is not a folder that can be removed".into());
        }
        let inside: Vec<&Document> = docs.iter().filter(|d| d.path.starts_with(&format!("{f}/"))).collect();
        if inside.is_empty() {
            return Err(format!("there is no folder “{f}” in this project (paths are exact)"));
        }
        if !inside.iter().any(|d| d.doc_type == "kicad_pro" && !d.path[f.len() + 1..].contains('/')) {
            return Err(format!("“{f}” is not a PCB folder (it holds no .kicad_pro of its own); remove its part studios, assemblies and models by path"));
        }
        if inside.iter().any(|d| d.doc_type == "project_shell") {
            return Err("that folder holds the project's own document".into());
        }
        out.extend(inside);
    }
    for p in paths {
        let d = exact(docs, p)?;
        if !removable(&d.doc_type) {
            return Err(format!("“{}” is a {}; this removes part studios (.jpart), assemblies (.jasm) and 3D models (.step, .stp){}", d.path, d.doc_type,
                if matches!(d.doc_type.as_str(), "kicad_pro" | "kicad_sch" | "kicad_pcb") { ", and a whole PCB by its folder" } else { "" }));
        }
        if !out.iter().any(|x| x.id == d.id) {
            out.push(d);
        }
    }
    if out.is_empty() {
        return Err("name the documents to remove (paths) or a PCB folder (folder)".into());
    }
    Ok(out)
}

/// The documents a removal from the project's own pages takes (`any`: the tab bar and the Home tab): any folder
/// with everything in it, and any document that can be deleted on its own (a PCB's schematic, board and project
/// file go with the PCB's folder; the project's own document never goes).
pub(crate) fn plan_any<'a>(docs: &'a [Document], paths: &[String], folder: Option<&str>) -> Result<Vec<&'a Document>, String> {
    let mut out: Vec<&Document> = Vec::new();
    if let Some(f) = folder {
        let f = f.trim().trim_matches('/');
        if f.is_empty() {
            return Err("the project's root is not a folder that can be removed".into());
        }
        let prefix = format!("{f}/");
        out.extend(docs.iter().filter(|d| d.path.starts_with(&prefix)));
        if out.is_empty() {
            return Err(format!("there is no folder “{f}” in this project (paths are exact)"));
        }
        if out.iter().any(|d| d.doc_type == "project_shell") {
            return Err("that folder holds the project's own document".into());
        }
    }
    for p in paths {
        let d = exact(docs, p)?;
        if matches!(d.doc_type.as_str(), "kicad_pro" | "kicad_sch" | "kicad_pcb" | "project_shell") {
            return Err(format!("“{}” is a {}; it goes with the PCB it belongs to (remove the PCB's folder)", d.path, d.doc_type));
        }
        if !out.iter().any(|x| x.id == d.id) {
            out.push(d);
        }
    }
    if out.is_empty() {
        return Err("name the documents to remove (paths) or a folder (folder)".into());
    }
    Ok(out)
}

/// Whether `text` names `target`: by id always; a 3D model also by its path or file name (a footprint's model line).
pub(crate) fn mentions(text: &str, target: &Document) -> bool {
    if text.contains(&target.id.to_string()) {
        return true;
    }
    if target.doc_type == "model3d" {
        let base = target.path.rsplit('/').next().unwrap_or(&target.path);
        return text.contains(&target.path) || (base.len() > 4 && text.contains(base));
    }
    false
}

/// A document as it stands: an item document folded, anything else its newest stored file and the ops' text after it.
pub(crate) async fn text_now(state: &AppState, d: &Document) -> Option<String> {
    let (seq, bytes) = persist::latest_snapshot(&state.pool, d.id).await.ok()??;
    let file = String::from_utf8(bytes).ok()?;
    let ops = persist::ops_since(&state.pool, d.id, seq).await.ok().unwrap_or_default();
    if crate::itemdoc::is_item_doc(&d.doc_type) {
        let changes: Vec<&Value> = ops.iter().map(|o| &o.changes).collect();
        return crate::itemdoc::fold_text(&file, &changes).ok().or(Some(file));
    }
    let mut out = file;
    for o in &ops {
        out.push('\n');
        out.push_str(&o.changes.to_string());
    }
    Some(out)
}

/// Every other document that names one of `targets`: [{document, doc_type, references: [paths]}].
async fn dependents(state: &AppState, docs: &[Document], targets: &[&Document]) -> Vec<Value> {
    let mut out = Vec::new();
    for d in docs {
        if targets.iter().any(|t| t.id == d.id) {
            continue;
        }
        let readable = crate::itemdoc::is_item_doc(&d.doc_type) && d.doc_type != "project_shell"
            || matches!(d.doc_type.as_str(), "kicad_pcb" | "kicad_sch" | "footprint");
        if !readable {
            continue;
        }
        // only boards and footprints can name a 3D model; only item documents can name a part studio or assembly
        let relevant: Vec<&&Document> = targets.iter().filter(|t| t.doc_type == "model3d" || crate::itemdoc::is_item_doc(&d.doc_type)).collect();
        if relevant.is_empty() {
            continue;
        }
        let Some(text) = text_now(state, d).await else { continue };
        let refs: Vec<&str> = relevant.iter().filter(|t| mentions(&text, t)).map(|t| t.path.as_str()).collect();
        if !refs.is_empty() {
            out.push(json!({ "document": d.path, "doc_type": d.doc_type, "references": refs }));
        }
    }
    out
}

async fn editor(state: &AppState, user: &persist::User, project: Uuid) -> AppResult<()> {
    match persist::effective_role(&state.pool, user.id, project).await? {
        Some(role) if role == "editor" => Ok(()),
        _ => Err(AppError::Forbidden),
    }
}

#[derive(Deserialize, Default)]
pub struct RemoveRequest {
    #[serde(default)]
    pub paths: Vec<String>,
    #[serde(default)]
    pub folder: Option<String>,
    #[serde(default)]
    pub dry_run: bool,
    /// remove although other documents name what is removed (they will show it as missing)
    #[serde(default)]
    pub force: bool,
    /// delete for good instead of the trash; needs `confirm`
    #[serde(default)]
    pub permanent: bool,
    #[serde(default)]
    pub confirm: bool,
    /// only when no document has been edited since it was made (an assistant taking back its own create_pcb)
    #[serde(default)]
    pub untouched: bool,
    /// from the project's own pages: any document that can be deleted on its own and any folder (`plan_any`),
    /// not only part studios, assemblies, 3D models and PCB folders
    #[serde(default)]
    pub any: bool,
}

/// POST /api/projects/{id}/docs/remove
pub async fn remove(
    State(state): State<AppState>,
    AuthUser(user): AuthUser,
    Path(id): Path<Uuid>,
    LenientJson(req): LenientJson<RemoveRequest>,
) -> AppResult<Response> {
    editor(&state, &user, id).await?;
    Ok(Json(remove_core(&state, &user, id, &req).await?).into_response())
}

/// The removal itself: the route above and the assistant's `folders` tool (mcp_folders.rs).  Access is the
/// caller's to check.
pub(crate) async fn remove_core(state: &AppState, user: &persist::User, id: Uuid, req: &RemoveRequest) -> AppResult<Value> {
    let docs = persist::project_documents(&state.pool, id).await?;
    let planned = if req.any { plan_any(&docs, &req.paths, req.folder.as_deref()) } else { plan_targets(&docs, &req.paths, req.folder.as_deref()) };
    let targets = planned.map_err(AppError::BadRequest)?;
    let deps = dependents(state, &docs, &targets).await;
    let mut edited = Vec::new();
    if req.untouched {
        for t in &targets {
            let ops: i64 = sqlx::query_scalar("SELECT count(*) FROM ops WHERE doc_id = $1").bind(t.id).fetch_one(&state.pool).await?;
            let snaps: i64 = sqlx::query_scalar("SELECT count(*) FROM snapshots WHERE doc_id = $1").bind(t.id).fetch_one(&state.pool).await?;
            if ops > 0 || snaps > 1 {
                edited.push(t.path.clone());
            }
        }
    }
    let listed: Vec<Value> = targets.iter().map(|t| json!({ "path": t.path, "doc_type": t.doc_type, "docId": t.id })).collect();
    let action = if req.permanent { "delete permanently" } else { "move to the project's trash" };
    let mut blocked: Vec<String> = Vec::new();
    if !deps.is_empty() && !req.force {
        blocked.push(format!("{} other document(s) name what would be removed; remove them too, or pass force", deps.len()));
    }
    if !edited.is_empty() {
        blocked.push(format!("edited since it was made: {}", edited.join(", ")));
    }
    if req.permanent && !req.confirm {
        blocked.push("permanent deletion cannot be undone: pass confirm: true once the person has agreed".into());
    }
    if req.dry_run || !blocked.is_empty() {
        if !req.dry_run {
            return Err(AppError::BadRequest(format!("nothing was removed: {}. {}", blocked.join("; "),
                if deps.is_empty() { String::new() } else { format!("Dependents: {}", deps.iter().map(|d| format!("{} -> {}", d["document"].as_str().unwrap_or(""), d["references"])).collect::<Vec<_>>().join("; ")) })));
        }
        return Ok(json!({ "dry_run": true, "action": action, "documents": listed, "dependents": deps, "blocked": blocked }));
    }

    let batch = Uuid::new_v4();
    let mut tx = state.pool.begin().await?;
    for t in &targets {
        if req.permanent {
            sqlx::query("DELETE FROM documents WHERE id = $1").bind(t.id).execute(&mut *tx).await?;
        } else {
            sqlx::query("UPDATE documents SET path = $2 WHERE id = $1").bind(t.id).bind(format!("{TRASH_DIR}/{batch}/{}", t.path)).execute(&mut *tx).await?;
            sqlx::query("INSERT INTO doc_trash (doc_id, project_id, batch, path, doc_type, removed_by) VALUES ($1, $2, $3, $4, $5, $6)")
                .bind(t.id).bind(id).bind(batch).bind(&t.path).bind(&t.doc_type).bind(user.id).execute(&mut *tx).await?;
        }
    }
    tx.commit().await?;
    for t in &targets {
        notify_docs(state, id, user, "deleted", t.id, &t.path, &t.doc_type, None).await;
    }
    Ok(json!({ "removed": listed, "permanent": req.permanent, "batch": (!req.permanent).then_some(batch), "dependents": deps,
               "restore": (!req.permanent).then(|| format!("restore with batch {batch}")) }))
}

/// GET /api/projects/{id}/doc-trash
pub async fn list(State(state): State<AppState>, AuthUser(user): AuthUser, Path(id): Path<Uuid>) -> AppResult<Response> {
    editor(&state, &user, id).await?;
    let rows = sqlx::query(
        "SELECT t.batch, t.path, t.doc_type, t.doc_id, t.removed_at, COALESCE(u.login, '') AS login
         FROM doc_trash t LEFT JOIN users u ON u.id = t.removed_by WHERE t.project_id = $1 ORDER BY t.removed_at DESC, t.path")
        .bind(id).fetch_all(&state.pool).await?;
    let mut batches: Vec<Value> = Vec::new();
    for r in rows {
        let batch: Uuid = r.get("batch");
        let item = json!({ "path": r.get::<String, _>("path"), "doc_type": r.get::<String, _>("doc_type"), "docId": r.get::<Uuid, _>("doc_id") });
        if let Some(b) = batches.iter_mut().find(|b| b["batch"] == json!(batch)) {
            b["documents"].as_array_mut().unwrap().push(item);
        } else {
            batches.push(json!({ "batch": batch, "removed_at": r.get::<chrono::DateTime<chrono::Utc>, _>("removed_at"), "by": r.get::<String, _>("login"), "documents": [item] }));
        }
    }
    Ok(Json(json!({ "batches": batches })).into_response())
}

#[derive(Deserialize)]
pub struct RestoreRequest {
    pub batch: Uuid,
    /// only these of the batch (their original paths)
    #[serde(default)]
    pub paths: Vec<String>,
    #[serde(default)]
    pub dry_run: bool,
}

/// POST /api/projects/{id}/doc-trash/restore
pub async fn restore(
    State(state): State<AppState>,
    AuthUser(user): AuthUser,
    Path(id): Path<Uuid>,
    LenientJson(req): LenientJson<RestoreRequest>,
) -> AppResult<Response> {
    editor(&state, &user, id).await?;
    Ok(Json(restore_core(&state, &user, id, &req).await?).into_response())
}

/// The restoring itself: the route above and the assistant's `folders` tool (mcp_folders.rs).  Access is the
/// caller's to check.
pub(crate) async fn restore_core(state: &AppState, user: &persist::User, id: Uuid, req: &RestoreRequest) -> AppResult<Value> {
    let rows = sqlx::query("SELECT doc_id, path, doc_type FROM doc_trash WHERE project_id = $1 AND batch = $2 ORDER BY path")
        .bind(id).bind(req.batch).fetch_all(&state.pool).await?;
    if rows.is_empty() {
        return Err(AppError::BadRequest(format!("there is no batch {} in this project's trash", req.batch)));
    }
    let mut chosen: Vec<(Uuid, String, String)> = rows.iter().map(|r| (r.get("doc_id"), r.get("path"), r.get("doc_type"))).collect();
    if !req.paths.is_empty() {
        for p in &req.paths {
            if !chosen.iter().any(|c| &c.1 == p) {
                return Err(AppError::BadRequest(format!("“{p}” is not in that batch")));
            }
        }
        chosen.retain(|c| req.paths.contains(&c.1));
    }
    let docs = persist::project_documents(&state.pool, id).await?;
    let clashes: Vec<String> = chosen.iter().filter(|c| docs.iter().any(|d| d.path.to_lowercase() == c.1.to_lowercase())).map(|c| c.1.clone()).collect();
    if !clashes.is_empty() {
        return Err(AppError::BadRequest(format!("nothing was restored: the project has a document at {} now; rename or remove it first", clashes.join(", "))));
    }
    let listed: Vec<Value> = chosen.iter().map(|c| json!({ "path": c.1, "doc_type": c.2, "docId": c.0 })).collect();
    if req.dry_run {
        return Ok(json!({ "dry_run": true, "restore": listed }));
    }
    let mut tx = state.pool.begin().await?;
    for (doc, path, _) in &chosen {
        sqlx::query("UPDATE documents SET path = $2 WHERE id = $1 AND project_id = $3").bind(doc).bind(path).bind(id).execute(&mut *tx).await?;
        sqlx::query("DELETE FROM doc_trash WHERE doc_id = $1").bind(doc).execute(&mut *tx).await?;
    }
    tx.commit().await?;
    for (doc, path, doc_type) in &chosen {
        notify_docs(state, id, user, "added", *doc, path, doc_type, None).await;
    }
    Ok(json!({ "restored": listed }))
}

#[derive(Deserialize)]
pub struct PurgeRequest {
    #[serde(default)]
    pub batch: Option<Uuid>,
    #[serde(default)]
    pub all: bool,
    #[serde(default)]
    pub confirm: bool,
}

/// POST /api/projects/{id}/doc-trash/purge: delete trashed documents for good.
pub async fn purge(
    State(state): State<AppState>,
    AuthUser(user): AuthUser,
    Path(id): Path<Uuid>,
    LenientJson(req): LenientJson<PurgeRequest>,
) -> AppResult<Response> {
    editor(&state, &user, id).await?;
    if req.batch.is_none() && !req.all {
        return Err(AppError::BadRequest("name a batch, or all: true".into()));
    }
    let ids: Vec<Uuid> = sqlx::query_scalar("SELECT doc_id FROM doc_trash WHERE project_id = $1 AND ($2::uuid IS NULL OR batch = $2)")
        .bind(id).bind(req.batch).fetch_all(&state.pool).await?;
    if !req.confirm {
        return Err(AppError::BadRequest(format!("{} document(s) would be deleted for good, which cannot be undone: pass confirm: true once the person has agreed", ids.len())));
    }
    let mut tx = state.pool.begin().await?;
    for d in &ids {
        // the trash row goes with the document (ON DELETE CASCADE)
        sqlx::query("DELETE FROM documents WHERE id = $1 AND project_id = $2").bind(d).bind(id).execute(&mut *tx).await?;
    }
    tx.commit().await?;
    Ok(Json(json!({ "purged": ids.len() })).into_response())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn doc(path: &str) -> Document {
        Document { id: Uuid::new_v4(), project_id: Uuid::nil(), path: path.into(), doc_type: crate::http::doc_type_for(path).into() }
    }

    #[test]
    fn paths_are_exact_and_only_3d_documents_or_pcb_folders_go() {
        let docs = vec![doc("Lid.jpart"), doc("arm/Arm.jasm"), doc("models/m3.step"), doc("Main/Main.kicad_pro"), doc("Main/Main.kicad_pcb"),
                        doc("Main/sub/x.kicad_sch"), doc("notes/readme.md"), doc("project.jproj")];
        assert_eq!(plan_targets(&docs, &["Lid.jpart".into(), "models/m3.step".into()], None).unwrap().len(), 2);
        let near = plan_targets(&docs, &["lid.jpart".into()], None).unwrap_err();
        assert!(near.contains("did you mean “Lid.jpart”"), "{near}");
        assert!(plan_targets(&docs, &["Arm.jasm".into()], None).unwrap_err().contains("arm/Arm.jasm"));
        assert!(plan_targets(&docs, &["Main/Main.kicad_pcb".into()], None).unwrap_err().contains("by its folder"));
        assert!(plan_targets(&docs, &[], None).is_err());
        // a PCB folder takes everything in it, sub-folders too
        assert_eq!(plan_targets(&docs, &[], Some("Main")).unwrap().len(), 3);
        assert!(plan_targets(&docs, &[], Some("notes")).unwrap_err().contains("not a PCB folder"));
        assert!(plan_targets(&docs, &[], Some("main")).is_err(), "folders are exact too");
        // named twice, taken once
        assert_eq!(plan_targets(&docs, &["Lid.jpart".into(), "Lid.jpart".into()], None).unwrap().len(), 1);
    }

    #[test]
    fn the_projects_own_pages_remove_any_loose_document_and_any_folder() {
        let docs = vec![doc("Lid.jpart"), doc("notes/readme.md"), doc("notes/deep/a.step"), doc("Main/Main.kicad_pro"), doc("Main/Main.kicad_pcb"), doc("project.jproj")];
        assert_eq!(plan_any(&docs, &["notes/readme.md".into(), "Lid.jpart".into()], None).unwrap().len(), 2);
        assert_eq!(plan_any(&docs, &[], Some("notes")).unwrap().len(), 2);
        assert_eq!(plan_any(&docs, &[], Some("Main")).unwrap().len(), 2);
        assert!(plan_any(&docs, &["Main/Main.kicad_pcb".into()], None).unwrap_err().contains("PCB"));
        assert!(plan_any(&docs, &["project.jproj".into()], None).is_err());
        assert!(plan_any(&docs, &[], Some("nowhere")).is_err());
        assert!(plan_any(&docs, &[], None).is_err());
    }

    #[test]
    fn references_are_found_by_id_and_models_by_path() {
        let part = doc("Lid.jpart");
        let model = doc("models/m3.step");
        assert!(mentions(&format!("{{\"source\":{{\"kind\":\"part\",\"docId\":\"{}\"}}}}", part.id), &part));
        assert!(!mentions("{\"source\":{\"kind\":\"part\",\"docId\":\"x\"}}", &part));
        assert!(mentions("(model \"${KIPRJMOD}/models/m3.step\")", &model));
        assert!(mentions("{\"file\":{\"name\":\"m3.step\"}}", &model));
        assert!(!mentions("(model \"other.step\")", &model));
    }

    #[test]
    fn the_trash_is_bookkeeping() {
        assert!(crate::http::is_local_state_path(&format!("{TRASH_DIR}/x/Lid.jpart")));
    }
}
