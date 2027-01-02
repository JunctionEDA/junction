//! The assistant's `folders` tool (mcp.rs): create and organize a project's folders over the MCP, as a person
//! does on the project's Home tab (web/platform/doctabs/actions.ts), with the same rules.
//!
//! A folder is a part of the documents' paths (shell.rs).  One that holds nothing yet is a `folder` item of the
//! project's own document, which this module edits from the server: the op goes into the ops table like anyone's
//! (persist::insert_ops_atomic) and the document's actor hands it to everybody who has the project open, the way
//! ws.rs relays a client's `op_multi`.
//!
//! **What a move can break.**  Part studios, assemblies and the other item documents are found by id, so they can
//! go anywhere.  A board finds its 3D models by path, a schematic its sub-sheets and simulation models, a library
//! table its libraries and a project file its drawing sheet: a move that takes one of those away from a document
//! that stays is refused with the names, unless `force` is given.

use std::collections::{BTreeSet, HashSet};

use serde_json::{json, Value};
use uuid::Uuid;

use crate::doc_trash::{self, RemoveRequest, RestoreRequest};
use crate::http::{doc_is_movable, is_local_state_path, notify_docs};
use crate::persist::{self, Document};
use crate::shell::{clean_folder, ensure_shell_core, folder_name, in_folder, move_folder_core, set_paths};
use crate::AppState;

const MAX_DOCUMENTS: usize = 200;

fn internal<E: std::fmt::Display>(e: E) -> String {
    tracing::error!("mcp folders: {e}");
    "The server could not finish the folder change.".to_string()
}

pub(crate) fn dir_of(path: &str) -> &str {
    path.rsplit_once('/').map_or("", |(d, _)| d)
}

pub(crate) fn base_of(path: &str) -> &str {
    path.rsplit('/').next().unwrap_or(path)
}

pub(crate) fn join(folder: &str, name: &str) -> String {
    if folder.is_empty() { name.to_string() } else { format!("{folder}/{name}") }
}

/// The empty folders a project's own document (its text) keeps: (item id, path).
fn folder_items(text: &str) -> Vec<(String, String)> {
    let Ok(doc) = serde_json::from_str::<Value>(text) else { return Vec::new() };
    doc["items"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|it| it["type"] == "folder")
        .filter_map(|it| Some((it["id"].as_str()?.to_string(), it["path"].as_str().filter(|p| !p.is_empty())?.to_string())))
        .collect()
}

/// A project's folders as its Home tab knows them.
struct Tree {
    /// every folder on the way to a document or an empty folder
    folders: BTreeSet<String>,
    /// the folders that are a PCB's own (they hold a `.kicad_pro`)
    pcbs: Vec<String>,
    /// the empty folders' items: (id, path)
    items: Vec<(String, String)>,
}

impl Tree {
    fn new(docs: &[Document], items: Vec<(String, String)>) -> Tree {
        let mut folders = BTreeSet::new();
        for start in docs.iter().filter(|d| listed(d)).map(|d| dir_of(&d.path)).chain(items.iter().map(|(_, p)| p.as_str())) {
            let mut dir = start;
            while !dir.is_empty() && folders.insert(dir.to_string()) {
                dir = dir_of(dir);
            }
        }
        let pcbs = docs.iter().filter(|d| listed(d) && d.doc_type == "kicad_pro").map(|d| dir_of(&d.path).to_string()).filter(|d| !d.is_empty()).collect();
        Tree { folders, pcbs, items }
    }

    /// `asked` as the project spells it: a folder that is there in another letter case is the same folder (Windows
    /// and macOS keep one), so "enclosure/New" in a project with "Enclosure" is "Enclosure/New".
    fn settle(&self, asked: &str) -> String {
        let mut at = String::new();
        for seg in asked.split('/').filter(|s| !s.is_empty()) {
            let next = join(&at, seg);
            let low = next.to_lowercase();
            at = if self.folders.contains(&next) { next } else { self.folders.iter().find(|f| f.to_lowercase() == low).cloned().unwrap_or(next) };
        }
        at
    }

    /// The PCB folder `folder` is, or is inside of.
    fn pcb_of(&self, folder: &str) -> Option<&str> {
        self.pcbs.iter().find(|d| d.as_str() == folder || in_folder(folder, d)).map(String::as_str)
    }

    /// A folder that is there, by its path in any letter case.
    fn existing(&self, args: &Value, key: &str) -> Result<String, String> {
        let asked = args[key].as_str().unwrap_or("").trim().replace('\\', "/");
        if asked.trim_matches('/').is_empty() {
            return Err(format!("{key} is required: the folder's path, as action list shows it."));
        }
        let path = self.settle(&asked);
        if self.folders.contains(&path) {
            return Ok(path);
        }
        let mine: Vec<&str> = self.folders.iter().filter(|f| !self.pcbs.iter().any(|d| in_folder(f, d))).take(20).map(String::as_str).collect();
        Err(format!("There is no folder \"{asked}\" in this project. {}", if mine.is_empty() { "It has no folders yet.".to_string() } else { format!("Its folders: {}.", mine.join(", ")) }))
    }
}

/// What the Home tab lists: neither bookkeeping (the trash) nor the project's own document.
fn listed(d: &Document) -> bool {
    !is_local_state_path(&d.path) && d.doc_type != "project_shell"
}

/// A folder path to make: each part a name a file system takes.
fn asked_path(args: &Value, key: &str) -> Result<String, String> {
    let raw = args[key].as_str().unwrap_or("").replace('\\', "/");
    let mut parts = Vec::new();
    for seg in raw.split('/').map(str::trim).filter(|s| !s.is_empty() && *s != ".") {
        parts.push(folder_name(seg).ok_or_else(|| format!("\"{seg}\" cannot be a folder's name (80 characters at most, and not only dots)."))?);
    }
    if parts.is_empty() {
        return Err(format!("{key} is required: a folder path like \"Enclosure/Fasteners\"."));
    }
    let path = parts.join("/");
    clean_folder(&path).filter(|p| *p == path).ok_or_else(|| format!("\"{path}\" is not a folder a project can hold."))
}

/// The changes to the empty folders' items when `from` becomes `to`.  An item whose new place holds something
/// already (`filled`), or already has an item, is not needed any more.
fn moved_items(items: &[(String, String)], from: &str, to: &str, filled: impl Fn(&str) -> bool) -> Vec<Value> {
    let mut have: HashSet<String> = items.iter().filter(|(_, p)| p != from && !in_folder(p, from)).map(|(_, p)| p.to_lowercase()).collect();
    let mut out = Vec::new();
    for (id, p) in items {
        if p != from && !in_folder(p, from) {
            continue;
        }
        let new = format!("{to}{}", &p[from.len()..]);
        if filled(&new) || !have.insert(new.to_lowercase()) {
            out.push(json!({ "id": id, "kind": "REMOVED", "typeName": "folder" }));
        } else {
            out.push(json!({ "id": id, "kind": "MODIFIED", "typeName": "folder", "props": [{ "path": ["path"], "value": new }] }));
        }
    }
    out
}

fn forgotten(items: &[(String, String)], gone: impl Fn(&str) -> bool) -> Vec<Value> {
    items.iter().filter(|(_, p)| gone(p)).map(|(id, _)| json!({ "id": id, "kind": "REMOVED", "typeName": "folder" })).collect()
}

/// The words other documents find this one by: its file name; for a footprint its library's folder; None when it
/// is found by id or by no document at all.
pub(crate) fn path_key(d: &Document) -> Option<String> {
    if crate::itemdoc::is_item_doc(&d.doc_type) || matches!(d.doc_type.as_str(), "lib_table" | "kicad_pro" | "kicad_pcb") {
        return None;
    }
    if d.doc_type == "footprint" {
        return Some(base_of(dir_of(&d.path)).to_string()).filter(|l| l.ends_with(".pretty"));
    }
    Some(base_of(&d.path).to_string()).filter(|b| b.len() > 4)
}

/// Sheetfile properties, a footprint's (sheetfile ...) and a project's top-level
/// sheets all give a quoted path. Resolve it from the file that names it. A bare
/// name on one PCB must never hold a same-named sheet on another PCB in place.
fn sheet_paths(d: &Document, docs: &[Document], text: &str) -> HashSet<String> {
    let dir = dir_of(&d.path);
    let project = docs.iter().filter(|p| p.doc_type == "kicad_pro").map(|p| dir_of(&p.path))
        .filter(|p| in_folder(&d.path, p)).max_by_key(|p| p.len()).unwrap_or(dir);
    let mut out = HashSet::new();
    // text_now appends pending changes as JSON, where a quoted path in an
    // S-expression ends in an escaped quote. Repeated separators collapse in join.
    for part in text.split('"').skip(1) {
        let file = part.trim_end_matches('\\');
        if !file.rsplit_once('.').is_some_and(|(_, ext)| ext.eq_ignore_ascii_case("kicad_sch")) {
            continue;
        }
        let path = file.replace('\\', "/");
        let (base, rel) = match path.strip_prefix("${KIPRJMOD}/") {
            Some(rel) => (project, rel),
            None if path.starts_with('/') => ("", path.as_str()),
            None => (dir, path.as_str()),
        };
        out.insert(crate::sheets::join(base, rel).to_lowercase());
    }
    out
}

/// The documents that find one of `going` by its path and stay where they are: ["Main/Main.kicad_pcb uses
/// 3d/plug.step"].
async fn path_users(state: &AppState, docs: &[Document], going: &[&Document]) -> Vec<String> {
    let named: Vec<(&Document, String)> = going.iter().filter_map(|d| Some((*d, path_key(d)?))).collect();
    if named.is_empty() {
        return Vec::new();
    }
    let ids: HashSet<Uuid> = going.iter().map(|d| d.id).collect();
    let moving_sheets = named.iter().any(|(d, _)| d.doc_type == "kicad_sch");
    let mut out = Vec::new();
    for d in docs.iter().filter(|d| !ids.contains(&d.id) && listed(d)) {
        if !matches!(d.doc_type.as_str(), "kicad_pcb" | "kicad_sch" | "kicad_pro" | "footprint" | "lib_table") {
            continue;
        }
        let Some(text) = doc_trash::text_now(state, d).await else { continue };
        let sheets = moving_sheets.then(|| sheet_paths(d, docs, &text));
        for (g, key) in &named {
            let used = if g.doc_type == "kicad_sch" {
                sheets.as_ref().is_some_and(|s| s.contains(&g.path.to_lowercase()))
            } else {
                text.contains(key.as_str())
            };
            if used {
                out.push(format!("{} uses {}", d.path, g.path));
            }
        }
    }
    out
}

fn refuse_users(users: &[String]) -> Result<(), String> {
    if users.is_empty() {
        return Ok(());
    }
    let more = if users.len() > 10 { format!("; and {} more", users.len() - 10) } else { String::new() };
    Err(format!(
        "Nothing was moved: these find a file by its path and would lose it: {}{more}. Leave those files where they are, or pass force once the person agreed and then correct the paths.",
        users.iter().take(10).cloned().collect::<Vec<_>>().join("; ")
    ))
}

/// The project's empty folders, for get_project.
pub(crate) async fn empty_folders(state: &AppState, docs: &[Document]) -> Vec<String> {
    let Some(shell) = docs.iter().find(|d| d.doc_type == "project_shell") else { return Vec::new() };
    let items = folder_items(&doc_trash::text_now(state, shell).await.unwrap_or_default());
    items.into_iter().map(|(_, p)| p).filter(|p| !docs.iter().any(|d| listed(d) && in_folder(&d.path, p))).collect()
}

/// Journal one op on the project's own document and hand it to everybody who has it open.
async fn commit(state: &AppState, user: i64, doc: Uuid, changes: Vec<Value>) -> Result<(), String> {
    if changes.is_empty() {
        return Ok(());
    }
    commit_ops(state, user, "server:folders", &[(doc, Value::Array(changes))]).await.map_err(internal)
}

/// Journal an edit the server makes itself, one op on each document, and hand each to everybody who has it open.
pub(crate) async fn commit_ops(state: &AppState, user: i64, client: &str, edits: &[(Uuid, Value)]) -> persist::DbResult<()> {
    let op = format!("{client}:{}", Uuid::new_v4());
    if let persist::MultiCommit::Done(seqs) = persist::insert_ops_atomic(&state.pool, user, client, &op, edits).await? {
        for (d, seq) in seqs {
            let msg = json!({ "t": "op", "d": d, "seq": seq });
            if let Some(tx) = state.registry.existing(d) {
                let _ = tx.send(crate::doc_actor::DocMsg::Relay(msg.clone())).await;
            }
            if state.relay.others_alive() {
                state.relay.publish(msg);
            }
        }
    }
    Ok(())
}

pub(crate) async fn run(state: &AppState, user: &persist::User, project: Uuid, project_name: &str, docs: &[Document], args: &Value) -> Result<Value, String> {
    let shell = docs.iter().find(|d| d.doc_type == "project_shell");
    let text = match shell {
        Some(d) => doc_trash::text_now(state, d).await.unwrap_or_default(),
        None => String::new(),
    };
    let tree = Tree::new(docs, folder_items(&text));
    let flag = |key: &str| args[key].as_bool().unwrap_or(false);
    let inside = |f: &str| -> Vec<&Document> { docs.iter().filter(|d| listed(d) && in_folder(&d.path, f)).collect() };

    match args["action"].as_str().unwrap_or("") {
        "list" => {
            let direct = |f: &str| docs.iter().filter(|d| listed(d) && dir_of(&d.path) == f).count();
            let folders: Vec<Value> = tree
                .folders
                .iter()
                .filter(|f| !tree.pcbs.iter().any(|d| in_folder(f, d)))
                .map(|f| {
                    let mut o = json!({ "path": f, "files": direct(f) });
                    if tree.pcbs.contains(f) {
                        o["pcb"] = json!(true);
                    }
                    o
                })
                .collect();
            Ok(json!({ "project": project_name, "folders": folders, "files_at_root": direct("") }))
        }

        "create" => {
            let path = tree.settle(&asked_path(args, "path")?);
            if let Some(d) = tree.pcb_of(&path) {
                return Err(format!("\"{d}\" is a PCB's own folder and holds only that PCB's files. Make the folder beside it."));
            }
            if tree.folders.contains(&path) {
                return Ok(json!({ "ok": true, "path": path, "created": false, "note": "The project already has this folder." }));
            }
            if let Some(d) = docs.iter().find(|d| d.path.to_lowercase() == path.to_lowercase()) {
                return Err(format!("\"{}\" is a file of this project, so a folder cannot have that path.", d.path));
            }
            let doc = match shell {
                Some(d) => d.id,
                None => ensure_shell_core(state, user, project).await.map_err(|e| e.to_string())?.0.id,
            };
            let id = format!("folder:{}", Uuid::new_v4());
            commit(state, user.id, doc, vec![json!({ "id": id, "kind": "ADDED", "typeName": "folder", "item": { "id": id, "type": "folder", "path": path } })]).await?;
            Ok(json!({ "ok": true, "path": path, "created": true }))
        }

        "move" => {
            let from = tree.existing(args, "from")?;
            let asked = asked_path(args, "to")?;
            // the parent as the project spells it, the folder's own name as it was asked for: that may be all that changes
            let to = join(&tree.settle(dir_of(&asked)), base_of(&asked));
            if to == from {
                return Ok(json!({ "ok": true, "path": to, "moved": [], "note": "The folder is there already." }));
            }
            if in_folder(&to.to_lowercase(), &from.to_lowercase()) {
                return Err("A folder cannot be moved into itself.".into());
            }
            if let Some(d) = tree.pcb_of(&from).filter(|d| *d != from) {
                return Err(format!("\"{from}\" is part of the PCB \"{d}\" and moves only with it."));
            }
            let renamed = to.to_lowercase() == from.to_lowercase();
            let there = tree.settle(&to);
            if let Some(d) = tree.pcb_of(&there).filter(|_| !renamed) {
                return Err(format!("\"{d}\" is a PCB's own folder; nothing else can go in it."));
            }
            let going = inside(&from);
            if !flag("force") {
                refuse_users(&path_users(state, docs, &going).await)?;
            }
            if going.is_empty() && !renamed && docs.iter().any(|d| listed(d) && (d.path.to_lowercase() == to.to_lowercase() || in_folder(&d.path.to_lowercase(), &to.to_lowercase()))) {
                return Err(format!("This project already has \"{to}\"."));
            }
            let mut moved = Vec::new();
            if !going.is_empty() {
                // a PCB's own three files are named like its folder
                let plan = move_folder_core(state, user, project, &from, &to, tree.pcbs.contains(&from)).await.map_err(|e| e.to_string())?;
                moved = plan.iter().filter_map(|(id, path)| Some(json!({ "from": going.iter().find(|d| d.id == *id)?.path, "path": path }))).collect();
            }
            if let Some(s) = shell {
                let filled = |f: &str| moved.iter().any(|m| m["path"].as_str().is_some_and(|p| in_folder(p, f)));
                let mut changes = moved_items(&tree.items, &from, &to, filled);
                if !going.is_empty() && !renamed {
                    // an empty folder that stood at the new place has something in it now
                    changes.extend(forgotten(&tree.items, |p| p.to_lowercase() == to.to_lowercase()));
                }
                commit(state, user.id, s.id, changes).await?;
            }
            Ok(json!({ "ok": true, "from": from, "path": to, "moved": moved }))
        }

        "move_documents" => {
            let Some(raw) = args["to"].as_str() else { return Err("to is required: the folder the documents go into (\"\" for the project's root).".into()) };
            let to = if raw.trim().trim_matches('/').is_empty() { String::new() } else { tree.settle(&asked_path(args, "to")?) };
            if let Some(d) = tree.pcb_of(&to) {
                return Err(format!("\"{d}\" is a PCB's own folder; nothing else can go in it."));
            }
            let names: Vec<&str> = args["documents"].as_array().into_iter().flatten().filter_map(Value::as_str).collect();
            if names.is_empty() {
                return Err("documents is required: the exact paths of the documents to move, as get_project lists them.".into());
            }
            if names.len() > MAX_DOCUMENTS {
                return Err(format!("At most {MAX_DOCUMENTS} documents move in one call."));
            }
            let mut plan: Vec<(&Document, String)> = Vec::new();
            let mut already = Vec::new();
            for name in names {
                let d = doc_trash::exact(docs, name)?;
                if let Some(pcb) = tree.pcb_of(dir_of(&d.path)) {
                    return Err(format!("\"{}\" belongs to the PCB \"{pcb}\" and moves only with it (action move, from \"{pcb}\").", d.path));
                }
                if !listed(d) || !doc_is_movable(&d.doc_type) {
                    return Err(format!("\"{}\" belongs to the PCB at the project's root and stays there.", d.path));
                }
                let path = join(&to, base_of(&d.path));
                if path == d.path {
                    already.push(d.path.clone());
                } else if !plan.iter().any(|(p, _)| p.id == d.id) {
                    plan.push((d, path));
                }
            }
            let ids: HashSet<Uuid> = plan.iter().map(|(d, _)| d.id).collect();
            let mut taken: HashSet<String> = docs.iter().filter(|d| !ids.contains(&d.id)).map(|d| d.path.to_lowercase()).collect();
            for (_, p) in &plan {
                if !taken.insert(p.to_lowercase()) {
                    return Err(format!("Nothing was moved: two documents would be at \"{p}\". Rename or move one of them somewhere else first."));
                }
            }
            let going: Vec<&Document> = plan.iter().map(|(d, _)| *d).collect();
            if !flag("force") {
                refuse_users(&path_users(state, docs, &going).await)?;
            }
            set_paths(state, project, &plan.iter().map(|(d, p)| (d.id, p.clone())).collect::<Vec<_>>()).await.map_err(|e| e.to_string())?;
            match plan.as_slice() {
                [] => {}
                [(d, p)] => notify_docs(state, project, user, "renamed", d.id, p, &d.doc_type, Some(&d.path)).await,
                [(d, _), ..] => {
                    let place = if to.is_empty() { "the project's root" } else { to.as_str() };
                    notify_docs(state, project, user, "renamed", d.id, place, "folder", Some(&format!("{} files", plan.len()))).await;
                }
            }
            if let Some(s) = shell.filter(|_| !plan.is_empty()) {
                commit(state, user.id, s.id, forgotten(&tree.items, |p| p == to)).await?;
            }
            // a folder whose last document left is gone from Home, unless it was made as an empty one
            let stays = |f: &str| tree.items.iter().any(|(_, p)| p == f || in_folder(p, f)) || f == to || in_folder(&to, f) || inside(f).iter().any(|d| !ids.contains(&d.id));
            let emptied: BTreeSet<&str> = going.iter().map(|d| dir_of(&d.path)).filter(|f| !f.is_empty() && !stays(f)).collect();
            let mut out = json!({ "ok": true, "to": to, "moved": plan.iter().map(|(d, p)| json!({ "from": d.path, "path": p })).collect::<Vec<_>>() });
            if !already.is_empty() {
                out["already_there"] = json!(already);
            }
            if !emptied.is_empty() {
                out["emptied"] = json!(emptied);
                out["note"] = json!("The emptied folders are gone from Home; create makes one again.");
            }
            Ok(out)
        }

        "delete" => {
            let path = tree.existing(args, "path")?;
            if let Some(d) = tree.pcb_of(&path) {
                return Err(format!("\"{d}\" is a PCB's own folder. create_pcb with action remove takes a whole PCB away."));
            }
            let boards: Vec<&str> = tree.pcbs.iter().filter(|d| in_folder(d, &path)).map(String::as_str).collect();
            let dry = flag("dry_run");
            if !boards.is_empty() && !flag("force") && !dry {
                return Err(format!("Nothing was deleted: \"{path}\" holds {} ({}). Pass force once the person agreed to remove {} too.",
                    if boards.len() == 1 { "a whole PCB" } else { "whole PCBs" }, boards.join(", "), if boards.len() == 1 { "it" } else { "them" }));
            }
            let mut out = if inside(&path).is_empty() {
                if dry { json!({ "dry_run": true, "documents": [] }) } else { json!({ "removed": [] }) }
            } else {
                let req = RemoveRequest { folder: Some(path.clone()), dry_run: dry, force: flag("force"), any: true, ..Default::default() };
                doc_trash::remove_core(state, user, project, &req).await.map_err(|e| e.to_string())?
            };
            if !boards.is_empty() {
                out["pcbs"] = json!(boards);
            }
            if !dry {
                out["ok"] = json!(true);
                if out["batch"].is_string() {
                    out["restore"] = json!("folders with action restore and this batch puts the documents back");
                }
                if let Some(s) = shell {
                    commit(state, user.id, s.id, forgotten(&tree.items, |p| p == path || in_folder(p, &path))).await?;
                }
            }
            out["folder"] = json!(path);
            Ok(out)
        }

        "restore" => {
            let batch = args["batch"].as_str().and_then(|b| Uuid::parse_str(b.trim()).ok()).ok_or("batch is required: the id action delete returned.")?;
            doc_trash::restore_core(state, user, project, &RestoreRequest { batch, paths: Vec::new(), dry_run: flag("dry_run") }).await.map_err(|e| e.to_string())
        }

        other => Err(format!("action must be list, create, move, move_documents, delete or restore, not \"{other}\".")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn doc(path: &str) -> Document {
        Document { id: Uuid::new_v4(), project_id: Uuid::nil(), path: path.into(), doc_type: crate::http::doc_type_for(path).into() }
    }

    fn items(paths: &[&str]) -> Vec<(String, String)> {
        paths.iter().enumerate().map(|(i, p)| (format!("folder:{i}"), p.to_string())).collect()
    }

    #[test]
    fn a_tree_has_the_folders_on_the_way_and_the_empty_ones() {
        let docs = [doc("Case/Lids/top.jpart"), doc("Main/Main.kicad_pro"), doc("Main/sheets/power.kicad_sch"), doc(".trash.collab/x/Old/gone.jpart"), doc("project.jproj")];
        let t = Tree::new(&docs, items(&["Notes/2026"]));
        assert_eq!(t.folders.iter().map(String::as_str).collect::<Vec<_>>(), ["Case", "Case/Lids", "Main", "Main/sheets", "Notes", "Notes/2026"]);
        assert_eq!(t.pcbs, ["Main"]);
        assert_eq!(t.pcb_of("Main/sheets"), Some("Main"));
        assert_eq!(t.pcb_of("Mainboard"), None);
        assert_eq!(t.pcb_of(""), None);
    }

    #[test]
    fn a_folder_is_found_in_any_letter_case_and_keeps_its_spelling() {
        let t = Tree::new(&[doc("Case/Lids/top.jpart")], Vec::new());
        assert_eq!(t.settle("case/lids"), "Case/Lids");
        assert_eq!(t.settle("CASE/New one"), "Case/New one");
        assert_eq!(t.existing(&json!({ "path": "/case/" }), "path").unwrap(), "Case");
        let no = t.existing(&json!({ "path": "Cases" }), "path").unwrap_err();
        assert!(no.contains("Case, Case/Lids"), "{no}");
        assert!(t.existing(&json!({}), "path").is_err());
    }

    #[test]
    fn a_new_folder_gets_names_a_file_system_takes() {
        let ask = |p: &str| asked_path(&json!({ "path": p }), "path");
        assert_eq!(ask(" Rev: A / Lids ").unwrap(), "Rev_ A/Lids");
        assert_eq!(ask("a\\b//c/./d").unwrap(), "a/b/c/d");
        for bad in ["", "/", "..", "a/../b", ".trash.collab", "x-backups"] {
            assert!(ask(bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn the_empty_folders_follow_a_move() {
        let have = items(&["Old", "Old/In", "Else", "Older"]);
        let paths = |c: &[Value]| c.iter().map(|x| format!("{} {}", x["kind"].as_str().unwrap(), x["props"][0]["value"].as_str().unwrap_or("-"))).collect::<Vec<_>>();
        assert_eq!(paths(&moved_items(&have, "Old", "New", |_| false)), ["MODIFIED New", "MODIFIED New/In"]);
        // the place it goes to has an item of its own, or holds documents now
        assert_eq!(paths(&moved_items(&have, "Old", "Else", |_| false)), ["REMOVED -", "MODIFIED Else/In"]);
        assert_eq!(paths(&moved_items(&have, "Old", "New", |f| f == "New")), ["REMOVED -", "MODIFIED New/In"]);
        assert_eq!(forgotten(&have, |p| p == "Else").len(), 1);
    }

    #[test]
    fn only_files_found_by_path_can_be_lost_by_a_move() {
        assert_eq!(path_key(&doc("3d/plug.step")).as_deref(), Some("plug.step"));
        assert_eq!(path_key(&doc("sheets/power.kicad_sch")).as_deref(), Some("power.kicad_sch"));
        assert_eq!(path_key(&doc("libs/conn.pretty/usb.kicad_mod")).as_deref(), Some("conn.pretty"));
        for by_id in ["Case/lid.jpart", "Rig.jasm", "Main/Main.kicad_pcb", "fp-lib-table"] {
            assert_eq!(path_key(&doc(by_id)), None, "{by_id}");
        }
    }

    #[test]
    fn moving_a_pcb_does_not_take_a_same_named_sheet_from_another_board() {
        let other = "flight/01-flight/01_power.kicad_sch";
        let docs = [doc("main.kicad_pro"), doc("flight/flight.kicad_pro"), doc(other)];
        let root = doc("main.kicad_sch");
        let board = doc("main.kicad_pcb");
        let schematic = sheet_paths(&root, &docs, r#"(sheet (property "Sheetfile" "01-FPGA/01_power.kicad_sch"))"#);
        let pcb = sheet_paths(&board, &docs, r#"(footprint "x" (sheetfile "01_power.kicad_sch"))"#);
        assert!(schematic.contains("01-fpga/01_power.kicad_sch"));
        assert!(!schematic.contains(other));
        assert!(!pcb.contains(other));
        let sibling = sheet_paths(&doc("control/main.kicad_sch"), &docs, r#"(property "Sheet file" "01-flight/01_power.kicad_sch")"#);
        assert!(!sibling.contains(other));
    }

    #[test]
    fn moving_a_sheet_still_protects_exact_and_cross_folder_references() {
        let docs = [doc("main/main.kicad_pro"), doc("flight/flight.kicad_pro")];
        let sheet = doc("main/sub/logic.kicad_sch");
        let board = doc("main/main.kicad_pcb");
        let target = "flight/sheets/power.kicad_sch";
        let link = r#"(sheet (property "Sheetfile" "../../Flight/./sheets/power.kicad_sch"))"#;
        let pending = json!([{"kind": "ADDED", "sexpr": link}]).to_string();
        assert!(sheet_paths(&sheet, &docs, link).contains(target));
        assert!(sheet_paths(&sheet, &docs, &pending).contains(target));
        assert!(sheet_paths(&sheet, &docs, r#"(property "Sheet file" "${KIPRJMOD}/../Flight/sheets/power.kicad_sch")"#).contains(target));
        assert!(sheet_paths(&board, &docs, r#"(sheetfile "..\\Flight\\sheets\\power.kicad_sch")"#).contains(target));
        assert!(sheet_paths(&docs[1], &docs, r#"{"top_level_sheets":[{"filename":"sheets/power.kicad_sch"}]}"#).contains(target));
        assert!(sheet_paths(&sheet, &docs, r#"(property "Sheetfile" "power.kicad_sch")"#).contains("main/sub/power.kicad_sch"));
    }

    #[test]
    fn the_items_of_the_projects_document_are_read() {
        let text = r#"{"junction":"project","version":1,"items":[
{"id":"folder:1","type":"folder","path":"Case"},
{"id":"folder:2","type":"folder","path":""},
{"id":"project","type":"project"},
{"id":"tab:x","type":"tab","order":"V"}
]}"#;
        assert_eq!(folder_items(text), [("folder:1".to_string(), "Case".to_string())]);
        assert!(folder_items("").is_empty());
    }
}
