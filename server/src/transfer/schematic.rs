//! A schematic selected as a sheet rather than as a whole PCB. Preserve the
//! relative links between its files and never write an existing destination.
use super::{below, sheet_tree, Act, Along, CopyOf, Placed, Why};
use crate::error::{AppError, AppResult};
use crate::mcp_folders::{base_of, dir_of};
use crate::persist::{self, Document};
use crate::shell::in_folder;
use serde_json::{json, Value};
use sqlx::{PgConnection, PgPool};
use std::collections::HashMap;
use uuid::Uuid;

pub(super) struct Selection {
    path: String,
    filename: Option<String>,
}

impl Selection {
    pub(super) fn parse(args: &Value) -> Result<Option<Self>, String> {
        let Some(sheet) = args.get("sheet") else {
            if args.get("filename").is_some() {
                return Err("filename only applies to a single sheet. Give its source path in sheet.".into());
            }
            return Ok(None);
        };
        if ["documents", "folders"].iter().any(|key| args.get(key).is_some_and(|v| !v.as_array().is_some_and(Vec::is_empty)))
            || ["move", "force"].iter().any(|key| args.get(key).is_some_and(|v| v != false))
        {
            return Err("Use sheet alone to copy its schematic hierarchy. Use documents or folders separately for a whole PCB or a move.".into());
        }
        let path = sheet.as_str().filter(|p| !p.trim().is_empty()).ok_or("sheet must be the exact source .kicad_sch path from get_project.")?.to_owned();
        let filename = args.get("filename").map(|v| v.as_str().map(str::to_owned).ok_or("filename must be a .kicad_sch filename.")).transpose()?;
        if args.get("folder").is_some_and(|v| !v.is_string())
            || ["dry_run", "history"].iter().any(|key| args.get(key).is_some_and(|v| !v.is_boolean()))
        {
            return Err("Use a folder path and boolean values for dry_run and history.".into());
        }
        Ok(Some(Self { path, filename }))
    }
}

/// Walk only the linked sheets. Use the same snapshot and subsequent journal
/// entries that the desktop would download, including unsnapshotted edits.
pub(super) async fn gather(
    pool: &PgPool, docs: &[Document], into: &[Document], selection: &Selection, folder: &str,
    revisions: &mut HashMap<Uuid, i64>,
) -> AppResult<(Along, Vec<Placed>)> {
    let bad = AppError::BadRequest;
    let root = crate::doc_trash::exact(docs, &selection.path).map_err(bad)?;
    if root.doc_type != "kicad_sch" {
        return Err(bad("sheet must select a .kicad_sch document.".into()));
    }
    let mut along = Along::default();
    along.why.insert(root.id, Why::Asked);
    let mut todo = vec![root];
    let mut links = HashMap::new();
    let mut tx = pool.begin().await?;
    sqlx::query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY").execute(&mut *tx).await?;
    // Document IDs survive moves between projects. Check ownership in the same
    // snapshot as the bytes, even for a preview that never calls check_plan.
    let active: HashMap<Uuid, String> = sqlx::query_as::<_, (Uuid, String)>(
        "SELECT id, path FROM documents WHERE project_id = $1 AND doc_type = 'kicad_sch'")
        .bind(root.project_id).fetch_all(&mut *tx).await?.into_iter().collect();
    while let Some(d) = todo.pop() {
        if active.get(&d.id) != Some(&d.path) {
            return Err(bad("The source changed while preparing the copy. Preview again.".into()));
        }
        let (mut seq, bytes) = persist::snapshot_bytes(&mut *tx, d.id, persist::Which::Newest).await?
            .ok_or_else(|| bad(format!("{} has no saved file to copy.", d.path)))?;
        let text = std::str::from_utf8(&bytes).map_err(|_| bad(format!("{} is not a UTF-8 schematic.", d.path)))?;
        let invalid = |e: String| bad(format!("Cannot read the hierarchy in {}: {e}", d.path));
        let mut children = crate::sheets::checked_sheet_files(text).map_err(invalid)?;
        let ops: Vec<(i64, Value)> = sqlx::query_as("SELECT seq, changes FROM ops WHERE doc_id = $1 AND seq > $2 ORDER BY seq")
            .bind(d.id).bind(seq).fetch_all(&mut *tx).await?;
        for (n, changes) in ops {
            crate::sheets::checked_apply_op(&mut children, &changes).map_err(invalid)?;
            seq = n;
        }
        revisions.insert(d.id, seq);
        let mut files: Vec<_> = children.into_values().collect();
        files.sort();
        files.dedup();
        for file in &files {
            let child = sheet_tree::child(docs, root, d, file).map_err(bad)?;
            if let std::collections::hash_map::Entry::Vacant(entry) = along.why.entry(child.id) {
                entry.insert(Why::FoundBy(d.id));
                todo.push(child);
            }
        }
        links.insert(d.id, files);
    }
    tx.commit().await?;
    let plan = sheet_tree::plan(docs, into, root, folder, selection.filename.as_deref(), &links).map_err(bad)?;
    let placed = plan.into_iter().map(|(doc, path)| Placed { doc, path, act: Act::Copy }).collect();
    Ok((along, placed))
}

/// The access and storage checks run outside the write transaction. Reject
/// stale plans instead of silently copying a later, possibly different tree.
pub(super) async fn check_plan(
    db: &mut PgConnection, source: Uuid, target: Uuid, copies: &[CopyOf], into: &[Document],
    revisions: &HashMap<Uuid, i64>,
) -> AppResult<()> {
    // The database's unique key is case sensitive. Two sheet copies that
    // both read the destination listing must not both commit new paths
    // such as ADC.kicad_sch and adc.kicad_sch on a case-insensitive disk.
    sqlx::query("SET TRANSACTION ISOLATION LEVEL SERIALIZABLE").execute(&mut *db).await?;
    let current: Vec<(Uuid, String, i64)> = sqlx::query_as(
        "SELECT d.id, d.path, GREATEST(
           COALESCE((SELECT max(seq) FROM ops WHERE doc_id = d.id), 0),
           COALESCE((SELECT max(seq) FROM snapshots WHERE doc_id = d.id), 0))
         FROM documents d WHERE project_id = $1 AND d.id = ANY($2) AND doc_type = 'kicad_sch'")
        .bind(source).bind(revisions.keys().copied().collect::<Vec<_>>()).fetch_all(&mut *db).await?;
    let target_files: Vec<(Uuid, String)> = sqlx::query_as(
        "SELECT id, path FROM documents WHERE project_id = $1 AND path NOT LIKE '.trash.collab/%' ORDER BY path")
        .bind(target).fetch_all(&mut *db).await?;
    if target_files.iter().map(|(id, p)| (id, p)).ne(into.iter().map(|d| (&d.id, &d.path)))
        || current.len() != copies.len()
        || current.iter().any(|(id, path, seq)| revisions.get(id) != Some(seq)
            || !copies.iter().any(|c| c.src.id == *id && c.src.path == *path))
    {
        return Err(AppError::BadRequest("The source or destination changed while preparing the copy. Nothing was written. Preview again.".into()));
    }
    Ok(())
}

/// Linking the new file to a parent changes that schematic. Return the exact
/// next edit, allowing the agent to check names, placement and pins first.
pub(super) fn describe(out: &mut Value, into: &[Document], path: &str) {
    out["sheet"] = json!(path);
    out["linked"] = json!(false);
    out["next"] = json!("The copy is independent. To include it in a hierarchy, inspect the intended parent and use add_sheet with the copied file relative to that parent. Check duplicate references, global nets, sheet pins and ERC before PCB work.");
    let owner = into.iter().filter(|d| d.doc_type == "kicad_pro" && in_folder(path, dir_of(&d.path)))
        .max_by_key(|d| dir_of(&d.path).len());
    let Some(pro) = owner else { return };
    let parent = format!("{}.kicad_sch", pro.path.trim_end_matches(".kicad_pro"));
    if into.iter().any(|d| d.doc_type == "kicad_sch" && d.path == parent) {
        out["link_preview"] = json!({
            "project": out["to"]["project"], "document": parent, "dry_run": true,
            "title": format!("Link {}", base_of(path)),
            "edits": [{"op":"add_sheet", "file":below(path, dir_of(&parent)),
                       "name":base_of(path).rsplit_once('.').unwrap().0}]
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn explicit_sheet_never_becomes_a_whole_board_or_move() {
        for args in [
            json!({"sheet":true}), json!({"sheet":"x","move":true}), json!({"sheet":"x","documents":["y"]}),
            json!({"sheet":"x","folders":["board"]}), json!({"filename":"x.kicad_sch"}),
            json!({"sheet":"x","dry_run":"true"}), json!({"sheet":"x","folder":false}),
        ] {
            assert!(Selection::parse(&args).is_err());
        }
        assert!(Selection::parse(&json!({"documents":["x.kicad_sch"]})).unwrap().is_none());
    }
}
