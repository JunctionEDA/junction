//! Reading live sheet references for hierarchy copies and unused-file removal.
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

/// Read lists one level at a time. A schematic can contain a large library and
/// embedded files. Skip them without building a tree or recursing on file input.
fn block_end(text: &str) -> Option<usize> {
    let (mut depth, mut quoted, mut escaped, mut comment) = (0usize, false, false, false);
    for (i, ch) in text.bytes().enumerate() {
        if comment {
            comment = !matches!(ch, b'\r' | b'\n');
        } else if quoted {
            match ch {
                _ if escaped => escaped = false,
                b'\\' => escaped = true,
                b'"' => quoted = false,
                _ => {}
            }
        } else {
            match ch {
                b'#' => comment = text[..i].trim_end_matches([' ', '\t']).ends_with(['\n', '\r']),
                b'"' => quoted = true,
                b'(' => depth += 1,
                b')' => {
                    depth -= 1;
                    if depth == 0 {
                        return Some(i + 1);
                    }
                }
                _ => {}
            }
        }
    }
    None
}

/// DSNLEXER treats # as a comment only at the beginning of a line.
fn skip_blank(mut text: &str) -> &str {
    loop {
        let next = text.trim_start();
        if !next.starts_with('#') || !text[..text.len() - next.len()].contains(['\n', '\r']) {
            return next;
        }
        text = next.trim_start_matches(|c| c != '\n' && c != '\r');
    }
}

/// The head and the contents of the next list. Only the root, its children
/// and a sheet symbol's own children are traversed.
fn next_list<'a>(rest: &mut &'a str) -> Result<Option<(&'a str, &'a str)>, String> {
    let text = skip_blank(rest);
    if text.is_empty() {
        return Ok(None);
    }
    if !text.starts_with('(') {
        return Err("Expected a schematic list".into());
    }
    let end = block_end(text).ok_or("Incomplete schematic list")?;
    let inner = skip_blank(&text[1..end - 1]);
    let head = inner.split([' ', '\t', '\r', '\n', '(', '"']).next().unwrap_or("");
    if head.is_empty() {
        return Err("Missing schematic list name".into());
    }
    *rest = &text[end..];
    Ok(Some((head, &inner[head.len()..])))
}

/// Only ordinary quoting is valid in the names and paths we resolve. Never
/// drop a backslash from an unfamiliar escape and pick a different file.
fn quoted(rest: &str) -> Option<(String, &str)> {
    let t = skip_blank(rest).strip_prefix('"')?;
    let mut out = String::new();
    let mut chars = t.char_indices();
    while let Some((i, c)) = chars.next() {
        match c {
            '\\' => match chars.next()?.1 {
                ch @ ('\\' | '"') => out.push(ch),
                _ => return None,
            },
            '"' => return Some((out, &t[i + 1..])),
            _ => out.push(c),
        }
    }
    None
}

fn sheet_file_key(key: &str) -> bool {
    key.eq_ignore_ascii_case("sheetfile") || key.eq_ignore_ascii_case("sheet file")
}

fn sheet_link(mut body: &str, change_id: Option<&str>) -> Result<(String, String), String> {
    let (mut id, mut file) = (None, None);
    while let Some((name, args)) = next_list(&mut body)? {
        match name {
            "uuid" => {
                let arg = args.trim();
                let uuid = if arg.starts_with('"') {
                    let (uuid, tail) = quoted(arg).ok_or("Unreadable sheet UUID")?;
                    if !skip_blank(tail).is_empty() {
                        return Err("Malformed sheet UUID".into());
                    }
                    uuid
                } else {
                    arg.to_string() // KiCad 6 and 7
                };
                if uuid.is_empty() || uuid.contains(['(', ')', '"']) || uuid.contains(char::is_whitespace) || id.is_some() {
                    return Err("Missing or ambiguous sheet UUID".into());
                }
                id = Some(uuid);
            }
            "property" => {
                let (key, rest) = quoted(args).ok_or("Unreadable sheet property")?;
                if sheet_file_key(&key) {
                    let (value, tail) = quoted(rest).ok_or("Unreadable Sheetfile property")?;
                    let tail = skip_blank(tail);
                    if value.trim().is_empty() || file.is_some() || !(tail.is_empty() || tail.starts_with('(')) {
                        return Err("Empty or ambiguous Sheetfile property".into());
                    }
                    file = Some(value.replace('\\', "/"));
                }
            }
            _ => {}
        }
    }
    // applyChange supplies the change's id when its item has none.
    let id = id.or_else(|| change_id.map(str::to_owned)).ok_or("A sheet is missing its UUID")?;
    let file = file.ok_or_else(|| format!("Sheet {id} is missing its Sheetfile property"))?;
    Ok((id, file))
}

/// A saved schematic is one kicad_sch list. The clipboard format used for
/// changes can also be bare items, optionally preceded by (lib_symbols ...).
fn read_links(text: &str, document: bool, change_id: Option<&str>) -> Result<HashMap<String, String>, String> {
    let mut rest = text.trim_start_matches('\u{feff}');
    if rest.trim_start().starts_with('#') {
        rest = rest.trim_start().trim_start_matches(|c| c != '\n' && c != '\r');
    }
    let mut out = HashMap::new();
    let first = next_list(&mut rest)?.ok_or("Empty schematic data")?;
    let mut item = match first {
        ("kicad_sch", body) if skip_blank(rest).is_empty() => {
            rest = body;
            next_list(&mut rest)?
        }
        ("kicad_sch", _) => return Err("Unexpected data after schematic".into()),
        _ if document => return Err("Expected a kicad_sch schematic".into()),
        _ => Some(first),
    };
    while let Some((name, body)) = item {
        if name == "sheet" {
            let (id, file) = sheet_link(body, change_id)?;
            if out.insert(id, file).is_some() {
                return Err("Two sheet symbols share a UUID".into());
            }
        }
        item = next_list(&mut rest)?;
    }
    Ok(out)
}

/// All direct sheet symbols, keyed by UUID. Missing or ambiguous links must
/// stop a transfer or deletion before it can lose a referenced file.
pub(crate) fn checked_sheet_files(text: &str) -> Result<HashMap<String, String>, String> {
    read_links(text, true, None)
}

/// Best-effort lookup for callers that also accept individual item fragments.
#[cfg_attr(not(test), allow(dead_code))]
pub fn sheet_files(text: &str) -> HashMap<String, String> {
    read_links(text, false, None).unwrap_or_default()
}

/// The sheets of a document as they stand now: its stored file's, with every edit made since laid over it.
pub async fn live_sheet_files(pool: &sqlx::PgPool, doc: &Document) -> AppResult<HashMap<String, String>> {
    let invalid = |why: String| AppError::BadRequest(format!("Could not check the sheets in {}: {why}", doc.path));
    let (seq, mut sheets) = match persist::latest_snapshot(pool, doc.id).await? {
        Some((seq, content)) => {
            let text = std::str::from_utf8(&content).map_err(|_| invalid("Invalid UTF-8".into()))?;
            (seq, checked_sheet_files(text).map_err(invalid)?)
        }
        None => (0, HashMap::new()),
    };
    for op in persist::ops_since(pool, doc.id, seq).await? {
        checked_apply_op(&mut sheets, &op.changes).map_err(invalid)?;
    }
    Ok(sheets)
}

/// Match canvas/ops.ts: removals name the item, fragments replace it, and
/// property-only position edits leave its Sheetfile untouched.
pub(crate) fn checked_apply_op(sheets: &mut HashMap<String, String>, changes: &Value) -> Result<(), String> {
    for c in changes.as_array().ok_or("Invalid schematic change list")? {
        if c.get("docProps").is_some_and(Value::is_object) {
            continue;
        }
        let id = c.get("id").and_then(Value::as_str).filter(|s| !s.trim().is_empty()).ok_or("Missing change id")?;
        let kind = c.get("kind").and_then(Value::as_str).unwrap_or("").to_ascii_uppercase();
        if kind == "REMOVED" {
            sheets.remove(id);
            continue;
        }
        let sheet = c.get("typeName").and_then(Value::as_str) == Some("SCH_SHEET");
        let text = ["sexpr", "itemSexpr"].into_iter().filter_map(|key| c.get(key)?.as_str()).find(|s| !s.is_empty());
        let Some(text) = text else {
            if sheet || sheets.contains_key(id) {
                let props = c.get("properties").and_then(Value::as_array);
                if kind != "MODIFIED" || !sheets.contains_key(id) || props.is_none_or(|p| p.is_empty()) {
                    return Err(format!("Missing sheet data for {id}"));
                }
                if props.into_iter().flatten().filter_map(|p| p["name"].as_str()).any(sheet_file_key) {
                    return Err(format!("Cannot resolve the Sheetfile edit for {id} without its sheet data"));
                }
            }
            continue;
        };
        let mut links = read_links(text, false, Some(id))?;
        if let Some(file) = links.remove(id) {
            sheets.insert(id.to_string(), file);
        } else if sheet || !links.is_empty() {
            return Err(format!("Sheet change does not match {id}"));
        } else {
            sheets.remove(id);
        }
    }
    Ok(())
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
        let sheets = match live_sheet_files(&state.pool, other).await {
            Err(AppError::BadRequest(why)) => return kept(why),
            result => result?,
        };
        if sheets.values().any(|f| join(dir, f) == doc.path) {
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
    fn reads_only_sheet_symbols_and_their_own_properties() {
        let text = r#"# leading comment
            (kicad_sch (version 20211123)
            # (sheet (uuid commented) (property "Sheetfile" "hidden.kicad_sch"))
            (text "Ask about (sheet (uuid fake) (property \"Sheetfile\" \"fake.kicad_sch\"))")
            (lib_symbols (symbol "nested" (sheet (uuid lib) (property "Sheetfile" "lib.kicad_sch"))))
            (sheet (pin "SCL" (uuid pin)) (uuid 14c7ef21-bc31-44e1-bde0-253ad6df10b6)
                (property "Sheet name" "P (A)") (property "Sheet file" "sub\\power (A).kicad_sch"))
            (sheet (uuid "b") (property "Sheetfile" "sub/power (A).kicad_sch"))
            (sheet_instances (path "/" (page "1"))))"#;
        let m = checked_sheet_files(text).unwrap();
        assert_eq!(m.len(), 2);
        assert_eq!(m["14c7ef21-bc31-44e1-bde0-253ad6df10b6"], "sub/power (A).kicad_sch");
        assert_eq!(m["b"], "sub/power (A).kicad_sch");
        assert!(checked_sheet_files("(kicad_sch)").unwrap().is_empty());
    }

    #[test]
    fn refuses_unreadable_or_ambiguous_sheet_links() {
        for text in [
            "", "(kicad_pcb)", "(kicad_sch (text \"unterminated))", "(kicad_sch (sheet_instances)", "(kicad_sch) (sheet)",
            r#"(kicad_sch (sheet (pin "SCL" (uuid pin)) (property "Sheetfile" "missing-id.kicad_sch")))"#,
            r#"(kicad_sch (sheet (uuid a) (property "Sheetname" "power")))"#,
            r#"(kicad_sch (sheet (uuid a) (property "Sheetfile" "")))"#,
            r#"(kicad_sch (sheet (uuid a) (property "Sheetfile" "a" "b")))"#,
            r#"(kicad_sch (sheet (uuid a) (property "Sheetfile" "a") (property "Sheet file" "b")))"#,
            r#"(kicad_sch (sheet (uuid a) (property "Sheetfile" "a")) (sheet (uuid "a") (property "Sheetfile" "b")))"#,
        ] {
            assert!(checked_sheet_files(text).is_err(), "{text}");
        }
    }

    #[test]
    fn ops_add_change_and_remove_sheets() {
        let mut m = checked_sheet_files(r#"(kicad_sch (sheet (uuid "a") (property "Sheetfile" "a.kicad_sch")))"#).unwrap();
        checked_apply_op(&mut m, &json!([
            {"id": "b", "kind": "ADDED", "sexpr": "(sheet (at 0 0) (uuid \"b\") (property \"Sheetfile\" \"untitled.kicad_sch\"))"},
            {"id": "a", "kind": "MODIFIED", "sexpr": "", "itemSexpr": "(kicad_sch (sheet (uuid a) (property \"Sheetfile\" \"ram.kicad_sch\")))"},
            {"id": "a", "kind": "MODIFIED", "typeName": "SCH_SHEET", "properties": [{"name": "Position X", "after": {"v": 1}}]},
            {"id": "note", "kind": "ADDED", "sexpr": "(text \"Here is a (sheet)\" (uuid note))"},
            {"id": "c", "kind": "ADDED", "sexpr": "(sheet (property \"Sheetfile\" \"new.kicad_sch\"))"}
        ])).unwrap();
        assert_eq!(m.len(), 3);
        assert_eq!(m["a"], "ram.kicad_sch");
        assert_eq!(m["b"], "untitled.kicad_sch");
        assert_eq!(m["c"], "new.kicad_sch");
        checked_apply_op(&mut m, &json!([{"id": "b", "kind": "REMOVED", "properties": []}])).unwrap();
        assert!(!m.contains_key("b"));
    }

    #[test]
    fn ops_do_not_silently_lose_a_sheet_on_malformed_edits() {
        let mut m = HashMap::from([("a".to_string(), "a.kicad_sch".to_string())]);
        for change in [
            json!({"id": "a", "kind": "MODIFIED", "sexpr": "(sheet (uuid a))"}),
            json!({"id": "a", "kind": "MODIFIED", "sexpr": "(sheet (uuid a)"}),
            json!({"id": "a", "kind": "MODIFIED", "sexpr": "(sheet (uuid other) (property \"Sheetfile\" \"other.kicad_sch\"))"}),
            json!({"id": "a", "kind": "MODIFIED", "properties": [{"name": "Sheetfile", "after": {"v": "other.kicad_sch"}}]}),
            json!({"id": "b", "kind": "ADDED", "typeName": "SCH_SHEET"}),
        ] {
            assert!(checked_apply_op(&mut m, &json!([change])).is_err());
            assert_eq!(m["a"], "a.kicad_sch");
        }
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
