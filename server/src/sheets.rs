//! Removing a schematic sheet file that the hierarchy no longer uses.
//!
//! Drawing a sheet makes its file at once (the web editor's Draw Sheet), and deleting the sheet used to leave the
//! file behind: the hierarchy no longer showed it, but the project still had it, so GitHub sync, downloads and the
//! file list kept a sheet nobody could reach.  When the editor deletes the last sheet that names a file it asks
//! here; the file goes only if no other schematic of the project names it (read live: the stored file with the
//! edits made since laid over it) and it is not the root or a top-level sheet.  The answer carries the file's
//! content so the editor's Undo can put it back.

use std::collections::HashMap;

use axum::extract::{Path, Query, State};
use axum::response::{IntoResponse, Response};
use axum::Json;
use serde_json::{json, Value};
use uuid::Uuid;

use crate::auth::AuthUser;
use crate::error::{AppError, AppResult};
use crate::persist::{self, Document};
use crate::AppState;

/// The closing parenthesis of the list that opens at `start`, quotes respected.
fn block_end(text: &str, start: usize) -> Option<usize> {
    let (mut depth, mut quoted, mut escaped) = (0i32, false, false);
    for (off, ch) in text[start..].char_indices() {
        if quoted {
            match ch {
                _ if escaped => escaped = false,
                '\\' => escaped = true,
                '"' => quoted = false,
                _ => {}
            }
            continue;
        }
        match ch {
            '"' => quoted = true,
            '(' => depth += 1,
            ')' => {
                depth -= 1;
                if depth == 0 {
                    return Some(start + off + 1);
                }
            }
            _ => {}
        }
    }
    None
}

/// A quoted string at the start of `rest` (after whitespace), unescaped, and what follows it.
fn quoted(rest: &str) -> Option<(String, &str)> {
    let t = rest.trim_start().strip_prefix('"')?;
    let mut out = String::new();
    let mut chars = t.char_indices();
    while let Some((i, c)) = chars.next() {
        match c {
            '\\' => {
                if let Some((_, n)) = chars.next() {
                    out.push(n);
                }
            }
            '"' => return Some((out, &t[i + 1..])),
            _ => out.push(c),
        }
    }
    None
}

/// The `(property "Sheetfile" "…")` (or KiCad 5's `Sheet file`) of one sheet block.
fn sheet_file_of(block: &str) -> Option<String> {
    let mut idx = 0usize;
    while let Some(rel) = block[idx..].find("(property") {
        let p = idx + rel + "(property".len();
        if let Some((name, rest)) = quoted(&block[p..]) {
            if name.eq_ignore_ascii_case("sheetfile") || name.eq_ignore_ascii_case("sheet file") {
                return quoted(rest).map(|(v, _)| v.replace('\\', "/"));
            }
        }
        idx = p;
    }
    None
}

/// The first `(uuid "…")` of a block.
fn uuid_of(block: &str) -> Option<String> {
    block.find("(uuid").and_then(|p| quoted(&block[p + 5..]).map(|(v, _)| v))
}

/// Every `(sheet …)` of a schematic text (not `sheet_instances`, not inside `lib_symbols`): uuid → its file.
pub fn sheet_files(text: &str) -> HashMap<String, String> {
    let mut out = HashMap::new();
    let lib = text.find("(lib_symbols").and_then(|p| block_end(text, p).map(|e| (p, e)));
    let mut idx = 0usize;
    while let Some(rel) = text[idx..].find("(sheet") {
        let start = idx + rel;
        let after = text[start + "(sheet".len()..].chars().next();
        if !after.is_some_and(|c| c.is_whitespace() || c == ')') || lib.is_some_and(|(a, b)| start > a && start < b) {
            idx = start + "(sheet".len();
            continue;
        }
        let Some(end) = block_end(text, start) else { break };
        let block = &text[start..end];
        if let (Some(id), Some(file)) = (uuid_of(block), sheet_file_of(block)) {
            out.insert(id, file);
        }
        idx = end;
    }
    out
}

/// The sheets of a document as they stand now: its stored file's, with every edit made since laid over it (an
/// added or changed sheet names its file in the edit's text; a removed one is gone).
pub async fn live_sheet_files(pool: &sqlx::PgPool, doc: &Document) -> AppResult<HashMap<String, String>> {
    let (seq, mut sheets) = match persist::latest_snapshot(pool, doc.id).await? {
        Some((seq, content)) => (seq, sheet_files(&String::from_utf8_lossy(&content))),
        None => (0, HashMap::new()),
    };
    for op in persist::ops_since(pool, doc.id, seq).await? {
        apply_op(&mut sheets, &op.changes);
    }
    Ok(sheets)
}

/// One op's changes over the sheet map.
fn apply_op(sheets: &mut HashMap<String, String>, changes: &Value) {
    let Some(list) = changes.as_array() else { return };
    for c in list {
        let Some(id) = c.get("id").and_then(Value::as_str) else { continue };
        let kind = c.get("kind").and_then(Value::as_str).unwrap_or("");
        if kind == "REMOVED" {
            sheets.remove(id);
            continue;
        }
        let text = c.get("sexpr").or_else(|| c.get("itemSexpr")).and_then(Value::as_str).unwrap_or("");
        if text.is_empty() {
            continue; // a property-only change does not rename a sheet's file here
        }
        match sheet_files(text).into_values().next() {
            Some(file) => {
                sheets.insert(id.to_string(), file);
            }
            None if text.trim_start().starts_with("(sheet") => {}
            None => {
                sheets.remove(id);
            }
        }
    }
}

/// `rel` from the folder `dir`, with `.` and `..` resolved.
pub fn join(dir: &str, rel: &str) -> String {
    let mut out: Vec<&str> = Vec::new();
    for p in dir.split('/').chain(rel.split('/')) {
        match p {
            "" | "." => {}
            ".." if out.last().is_some_and(|x| *x != "..") => {
                out.pop();
            }
            p => out.push(p),
        }
    }
    out.join("/")
}

fn dir_of(path: &str) -> &str {
    path.rfind('/').map(|i| &path[..i]).unwrap_or("")
}

/// The top-level sheets for one PCB, in the order KiCad opens them. Ignore a
/// missing entry instead of matching its basename in another folder.
fn roots(docs: &[&Document], projects: &HashMap<Uuid, String>) -> Vec<String> {
    let sheets: Vec<&Document> = docs.iter().copied().filter(|d| d.doc_type == "kicad_sch").collect();
    let fallback = || sheets.iter().min_by_key(|d| (d.path.matches('/').count(), d.path.len()));
    let mut out = Vec::new();
    for pro in docs.iter().filter(|d| d.doc_type == "kicad_pro") {
        let start = out.len();
        if let Some(v) = projects.get(&pro.id).and_then(|t| serde_json::from_str::<Value>(t).ok()) {
            for e in v.pointer("/schematic/top_level_sheets").and_then(Value::as_array).into_iter().flatten() {
                let Some(f) = e.get("filename").and_then(Value::as_str) else { continue };
                let f = f.replace('\\', "/");
                if f.is_empty() || f.starts_with('/') || f.contains(':') {
                    continue;
                }
                let path = join(dir_of(&pro.path), &f);
                if sheets.iter().any(|d| d.path == path) {
                    out.push(path);
                }
            }
        }
        // A matching project/schematic pair must never be automatically pruned,
        // even while a separate list of top-level sheets is being edited.
        let named = format!("{}.kicad_sch", pro.path.trim_end_matches(".kicad_pro"));
        if sheets.iter().any(|d| d.path == named) {
            if !out.contains(&named) {
                out.push(named);
            }
        } else if out.len() == start {
            if let Some(d) = fallback() {
                out.push(d.path.clone());
            }
        }
    }
    if out.is_empty() {
        out.extend(fallback().map(|d| d.path.clone()));
    }
    out
}

/// Only read project files that own the requested sheet. All paths stay relative
/// to the whole Junction project so equal names on sibling PCBs never alias.
async fn board_roots(pool: &sqlx::PgPool, docs: &[Document], doc: &Document) -> AppResult<Vec<String>> {
    let pcb = crate::transfer::pcb_documents(docs, doc);
    if !pcb.iter().any(|d| d.id == doc.id && d.path == doc.path) {
        return Err(AppError::NotFound);
    }
    let mut projects = HashMap::new();
    for pro in pcb.iter().filter(|d| d.doc_type == "kicad_pro") {
        if let Some((_, bytes)) = persist::latest_snapshot(pool, pro.id).await? {
            projects.insert(pro.id, String::from_utf8_lossy(&bytes).into_owned());
        }
    }
    Ok(roots(&pcb, &projects))
}

pub(crate) async fn root_for(pool: &sqlx::PgPool, docs: &[Document], doc: &Document) -> AppResult<Document> {
    let roots = board_roots(pool, docs, doc).await?;
    docs.iter().find(|d| roots.first() == Some(&d.path)).cloned().ok_or(AppError::NotFound)
}

#[derive(serde::Deserialize)]
pub struct ExpectedSheet {
    path: Option<String>,
}

/// POST /api/docs/{id}/remove-unused-sheet: delete a sheet file no schematic of the project names any more.
/// `{ ok: true, path, content }` when it was removed (content for the editor's Undo), else `{ ok: false, reason }`.
pub async fn remove_unused_sheet(
    State(state): State<AppState>,
    AuthUser(user): AuthUser,
    Path(doc_id): Path<Uuid>,
    Query(expected): Query<ExpectedSheet>,
) -> AppResult<Response> {
    let doc = persist::get_document(&state.pool, doc_id).await?.ok_or(AppError::NotFound)?;
    let role = persist::effective_role(&state.pool, user.id, doc.project_id).await?.ok_or(AppError::Forbidden)?;
    if role != "editor" {
        return Err(AppError::Forbidden);
    }
    if doc.doc_type != "kicad_sch" {
        return Err(AppError::BadRequest("only a schematic sheet is removed here".into()));
    }
    let kept = |reason: String| Ok(Json(json!({ "ok": false, "reason": reason })).into_response());
    let docs = persist::project_documents(&state.pool, doc.project_id).await?;
    if expected.path.as_ref().is_some_and(|p| *p != doc.path) {
        return kept("the sheet moved".into());
    }
    if board_roots(&state.pool, &docs, &doc).await?.contains(&doc.path) {
        return kept(format!("{} is a top-level sheet", doc.path));
    }
    for other in docs.iter().filter(|d| d.doc_type == "kicad_sch" && d.id != doc.id) {
        let dir = dir_of(&other.path);
        if live_sheet_files(&state.pool, other).await?.values().any(|f| join(dir, f) == doc.path) {
            return kept(format!("{} still uses it", other.path));
        }
    }
    // the file as it stands, for Undo: its edits folded in first; a file whose edits cannot be folded stays
    if persist::latest_snapshot_seq(&state.pool, doc.id).await? < persist::head_seq(&state.pool, doc.id).await? {
        if let Err(why) = crate::compact::fold(&state.pool, &doc).await {
            return kept(format!("its edits could not be saved: {why}"));
        }
        if persist::latest_snapshot_seq(&state.pool, doc.id).await? < persist::head_seq(&state.pool, doc.id).await? {
            return kept("its latest edits are not saved yet".into());
        }
    }
    let content = persist::latest_snapshot(&state.pool, doc.id)
        .await?
        .map(|(_, c)| String::from_utf8_lossy(&c).into_owned())
        .unwrap_or_default();
    // A concurrent rename or transfer invalidates the hierarchy checks above.
    let removed = sqlx::query("DELETE FROM documents WHERE id = $1 AND project_id = $2 AND path = $3")
        .bind(doc.id)
        .bind(doc.project_id)
        .bind(&doc.path)
        .execute(&state.pool)
        .await?;
    if removed.rows_affected() == 0 {
        return kept("the sheet moved or was already removed".into());
    }
    crate::http::notify_docs(&state, doc.project_id, &user, "deleted", doc.id, &doc.path, &doc.doc_type, None).await;
    Ok(Json(json!({ "ok": true, "docId": doc.id, "path": doc.path, "content": content })).into_response())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn doc(path: &str, doc_type: &str) -> Document {
        Document { id: Uuid::new_v4(), project_id: Uuid::nil(), path: path.into(), doc_type: doc_type.into() }
    }

    #[test]
    fn finds_sheet_files_outside_the_library() {
        let t = r#"(kicad_sch (lib_symbols (symbol "x" (sheet "no"))) (sheet (at 1 2) (uuid "a") (property "Sheetname" "P") (property "Sheetfile" "sub/power.kicad_sch")) (sheet_instances (path "/" (page "1"))) (sheet (uuid "b") (property "Sheet file" "..\\ram.kicad_sch")))"#;
        let m = sheet_files(t);
        assert_eq!(m.len(), 2);
        assert_eq!(m["a"], "sub/power.kicad_sch");
        assert_eq!(m["b"], "../ram.kicad_sch");
    }

    #[test]
    fn ops_add_and_remove_sheets() {
        let mut m = sheet_files(r#"(kicad_sch (sheet (uuid "a") (property "Sheetfile" "a.kicad_sch")))"#);
        apply_op(&mut m, &json!([{ "id": "b", "kind": "ADDED", "sexpr": "(sheet (at 0 0) (uuid \"b\") (property \"Sheetfile\" \"untitled.kicad_sch\"))" }]));
        assert_eq!(m.get("b").map(String::as_str), Some("untitled.kicad_sch"));
        apply_op(&mut m, &json!([{ "id": "b", "kind": "REMOVED", "properties": [] }]));
        assert!(!m.contains_key("b"));
        apply_op(&mut m, &json!([{ "id": "a", "kind": "MODIFIED", "sexpr": "(sheet (uuid \"a\") (property \"Sheetfile\" \"ram.kicad_sch\"))" }]));
        assert_eq!(m["a"], "ram.kicad_sch");
    }

    #[test]
    fn roots_follow_the_project_file() {
        let docs = vec![doc("forus.kicad_pro", "kicad_pro"), doc("forus.kicad_sch", "kicad_sch"), doc("a.kicad_sch", "kicad_sch")];
        let pcb = crate::transfer::pcb_documents(&docs, &docs[1]);
        assert_eq!(roots(&pcb, &HashMap::new()), vec!["forus.kicad_sch"]);
        let pro = r#"{"schematic":{"top_level_sheets":[{"filename":"a.kicad_sch"},{"filename":"forus.kicad_sch"}]}}"#;
        assert_eq!(roots(&pcb, &HashMap::from([(docs[0].id, pro.into())])), vec!["a.kicad_sch", "forus.kicad_sch"]);
        assert_eq!(join("hw", "../x/./y.kicad_sch"), "x/y.kicad_sch");
    }

    #[test]
    fn protects_top_level_files_in_each_pcb_even_with_identical_names() {
        let docs = [
            doc("main.kicad_pro", "kicad_pro"),
            doc("main.kicad_sch", "kicad_sch"),
            doc("power.kicad_sch", "kicad_sch"),
            doc("daughter/main.kicad_pro", "kicad_pro"),
            doc("daughter/main.kicad_sch", "kicad_sch"),
            doc("daughter/power.kicad_sch", "kicad_sch"),
            doc("daughter/sub/power.kicad_sch", "kicad_sch"),
        ];
        let text = r#"{"schematic":{"top_level_sheets":[{"filename":"sub\\power.kicad_sch"}]}}"#;
        let projects = HashMap::from([(docs[3].id, text.into())]);
        let main = crate::transfer::pcb_documents(&docs, &docs[2]);
        assert_eq!(roots(&main, &projects), ["main.kicad_sch"]);
        let daughter = crate::transfer::pcb_documents(&docs, &docs[6]);
        assert_eq!(roots(&daughter, &projects), ["daughter/sub/power.kicad_sch", "daughter/main.kicad_sch"]);
        assert_eq!(roots(&daughter, &HashMap::new()), ["daughter/main.kicad_sch"]);
    }

    #[test]
    fn missing_top_level_sheet_falls_back_inside_its_own_board() {
        let docs = [
            doc("a/main.kicad_pro", "kicad_pro"),
            doc("a/main.kicad_sch", "kicad_sch"),
            doc("b/main.kicad_pro", "kicad_pro"),
            doc("b/nested/main.kicad_sch", "kicad_sch"),
            doc("b/top.kicad_sch", "kicad_sch"),
            doc("loose.kicad_sch", "kicad_sch"),
        ];
        let text = r#"{"schematic":{"top_level_sheets":[{"filename":"main.kicad_sch"},{"filename":"../a/main.kicad_sch"}]}}"#;
        let projects = HashMap::from([(docs[2].id, text.into())]);
        let b = crate::transfer::pcb_documents(&docs, &docs[3]);
        assert_eq!(roots(&b, &projects), ["b/top.kicad_sch"]);
        let loose = crate::transfer::pcb_documents(&docs, &docs[5]);
        assert_eq!(roots(&loose, &projects), ["loose.kicad_sch"]);
        assert_eq!(join("", "../power.kicad_sch"), "../power.kicad_sch");
    }

    #[test]
    fn project_preview_prefers_the_schematic_beside_its_project_file() {
        let docs = [
            doc("aux/main.kicad_sch", "kicad_sch"),
            doc("pcb/main.kicad_pro", "kicad_pro"),
            doc("pcb/main.kicad_sch", "kicad_sch"),
        ];
        assert_eq!(crate::http::root_schematic(&docs).unwrap().id, docs[2].id);
    }
}
