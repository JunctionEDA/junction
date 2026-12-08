//! Gerber files turned into an editable board (forum request "import Gerber and ODB++ into an editable board"):
//! the desktop's own converter, kicad-cli `gerber convert pcb` (gerbview/gerber_to_board.cpp over GerbView's
//! File > Export to PCB Editor), finds each file's layer from its X2 attributes, its KiCad or Protel name or its
//! extension, rebuilds tracks, arcs, copper shapes and vias, and gives the copper its nets when an IPC-D-356
//! netlist comes with the files.  ODB++ already comes in through the non-KiCad import (nonkicad_import.rs).
//!
//! - `POST /api/projects/{id}/import/gerbers` — `{files: [{name, data}], netlist?: {name, data}, layers?:
//!   {"<file name>": "<layer>" | "drill" | "skip"}, name?, dry_run?}` with `data` base64.  Answers `{ok, path?,
//!   docId?, copper_layers, nets, net_conflicts, unplaced_test_points, files: [{file, layer, message}]}`; the board
//!   is a new document of the project (`<name>.kicad_pcb`, never over an existing one).  `dry_run` reports the
//!   layers and nets without storing anything.

use std::path::{Path as FsPath, PathBuf};
use std::time::Duration;

use axum::extract::{Path, State};
use axum::Json;
use base64::Engine;
use serde::Deserialize;
use serde_json::{json, Value};
use uuid::Uuid;

use crate::auth::AuthUser;
use crate::error::{AppError, AppResult};
use crate::{persist, AppState};

/// The request body cap: a Gerber set of a large board, base64.
pub const MAX_BODY_BYTES: usize = 80 * 1024 * 1024;
const MAX_FILES: usize = 60;
const CONVERT_TIMEOUT: Duration = Duration::from_secs(180);
/// One conversion at a time: it holds every layer's copper in memory.
static CONVERTING: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(1);

#[derive(Deserialize)]
pub struct GerberFile {
    pub name: String,
    pub data: String,
}

#[derive(Deserialize)]
pub struct GerberRequest {
    pub files: Vec<GerberFile>,
    #[serde(default)]
    pub netlist: Option<GerberFile>,
    #[serde(default)]
    pub layers: std::collections::BTreeMap<String, String>,
    #[serde(default)]
    pub name: Option<String>,
    #[serde(default)]
    pub dry_run: bool,
}

/// A file name kept for the work folder: its last path part, plain characters only.
pub fn safe_name(name: &str) -> Option<String> {
    let base = name.replace('\\', "/");
    let base = base.rsplit('/').next().unwrap_or("").trim();
    let clean: String = base.chars().map(|c| if c.is_ascii_alphanumeric() || "_-+.,()= ".contains(c) { c } else { '_' }).collect();
    let ok = !clean.is_empty() && clean.len() <= 160 && !clean.starts_with('.') && clean != "..";
    ok.then_some(clean)
}

/// A layer as the request may give it: a KiCad layer name ("F.Cu", "In2.Cu", "Edge.Cuts"), "drill" or "skip".
pub fn valid_layer(layer: &str) -> bool {
    let l = layer.trim();
    !l.is_empty() && l.len() <= 24 && l.chars().all(|c| c.is_ascii_alphanumeric() || c == '.' || c == '_')
}

/// The board's file name for `name` (a project-relative `.kicad_pcb` path that no document has yet).
pub fn board_path(name: &str, taken: &[String]) -> String {
    let stem: String = name.trim().trim_end_matches(".kicad_pcb").chars()
        .map(|c| if c.is_ascii_alphanumeric() || "_-+".contains(c) { c } else { '_' }).collect();
    let stem = if stem.trim_matches('_').is_empty() { "gerber-import".to_string() } else { stem };
    let mut path = format!("{stem}.kicad_pcb");
    let mut n = 2;
    while taken.iter().any(|t| t.eq_ignore_ascii_case(&path)) {
        path = format!("{stem}-{n}.kicad_pcb");
        n += 1;
    }
    path
}

struct Converted {
    report: Value,
    board: Option<Vec<u8>>,
}

async fn convert(req: &GerberRequest) -> Result<Converted, String> {
    let Some(cli) = crate::nonkicad_import::cli() else {
        return Err("this server has no KiCad engine to convert Gerber files with".into());
    };
    let _turn = CONVERTING.acquire().await.map_err(|_| "the converter is shutting down".to_string())?;
    let work = std::env::temp_dir().join(format!("gerber2pcb-{}", Uuid::new_v4()));
    let result = convert_in(&cli, &work, req).await;
    let _ = tokio::fs::remove_dir_all(&work).await;
    result
}

async fn convert_in(cli: &str, work: &FsPath, req: &GerberRequest) -> Result<Converted, String> {
    let input = work.join("in");
    let home = work.join("home");
    for d in [&input, &home] {
        tokio::fs::create_dir_all(d).await.map_err(|e| format!("work folder: {e}"))?;
    }
    let b64 = base64::engine::general_purpose::STANDARD;
    let mut args: Vec<PathBuf> = Vec::new();
    let mut used = std::collections::HashSet::new();
    for f in &req.files {
        let Some(name) = safe_name(&f.name) else { return Err(format!("{} is not a usable file name", f.name)) };
        if !used.insert(name.to_ascii_lowercase()) { continue; }
        let bytes = b64.decode(f.data.trim()).map_err(|_| format!("{name} is not base64"))?;
        let at = input.join(&name);
        tokio::fs::write(&at, bytes).await.map_err(|e| format!("work folder: {e}"))?;
        args.push(at);
    }
    let output = work.join("board.kicad_pcb");
    let mut cmd = tokio::process::Command::new(cli);
    cmd.arg("gerber").arg("convert").arg("pcb").arg("--json").arg("-o").arg(&output);
    if let Some(n) = &req.netlist {
        let bytes = b64.decode(n.data.trim()).map_err(|_| "the netlist is not base64".to_string())?;
        let at = work.join("netlist.ipc");
        tokio::fs::write(&at, bytes).await.map_err(|e| format!("work folder: {e}"))?;
        cmd.arg("--netlist").arg(at);
    }
    for (file, layer) in &req.layers {
        let (Some(file), true) = (safe_name(file), valid_layer(layer)) else { return Err(format!("{file} = {layer} is not a file and a layer")) };
        cmd.arg("--layer").arg(format!("{file}={}", layer.trim()));
    }
    cmd.args(&args)
        .env("HOME", &home)
        .env("XDG_CONFIG_HOME", home.join(".config"))
        .env("XDG_CACHE_HOME", home.join(".cache"))
        .env("XDG_DATA_HOME", home.join(".local/share"))
        .current_dir(work)
        .stdin(std::process::Stdio::null())
        .kill_on_drop(true);
    let out = match tokio::time::timeout(CONVERT_TIMEOUT, cmd.output()).await {
        Ok(Ok(o)) => o,
        Ok(Err(e)) => return Err(format!("the KiCad engine could not be run: {e}")),
        Err(_) => return Err("the conversion took too long and was stopped".into()),
    };
    let text = format!("{}\n{}", String::from_utf8_lossy(&out.stdout), String::from_utf8_lossy(&out.stderr));
    let report = json_report(&text);
    if report.is_none() && (text.contains("Unknown") || text.contains("unknown") || text.contains("unrecognized") || text.contains("Usage")) {
        return Err("this server's KiCad engine is older than the Gerber importer; it comes with the next desktop release".into());
    }
    let report = report.unwrap_or_else(|| json!({ "ok": false, "error": last_line(&text) }));
    let board = if out.status.success() { tokio::fs::read(&output).await.ok() } else { None };
    if board.as_ref().is_some_and(|b| !b.starts_with(b"(kicad_pcb")) {
        return Err("the converter wrote something that is not a board".into());
    }
    Ok(Converted { report, board })
}

/// The JSON object kicad-cli printed (its reporter may add lines around it).
fn json_report(text: &str) -> Option<Value> {
    let start = text.find('{')?;
    let end = text.rfind('}')?;
    (end > start).then(|| serde_json::from_str::<Value>(&text[start..=end]).ok()).flatten()
}

fn last_line(text: &str) -> String {
    text.lines().map(str::trim).filter(|l| !l.is_empty() && !l.contains("Gtk-") && !l.contains("dbus")).last().unwrap_or("unknown error").to_string()
}

/// `POST /api/projects/{id}/import/gerbers`
pub async fn import_gerbers(State(state): State<AppState>, AuthUser(user): AuthUser, Path(id): Path<Uuid>,
                            Json(req): Json<GerberRequest>) -> AppResult<Json<Value>> {
    let role = persist::effective_role(&state.pool, user.id, id).await?.ok_or(AppError::Forbidden)?;
    if role != "editor" { return Err(AppError::Forbidden); }
    let room = crate::billing::storage_of_project(&state.pool, id).await?;
    crate::billing::check_storage(&state.pool, room, 0).await?;
    if req.files.is_empty() || req.files.len() > MAX_FILES {
        return Err(AppError::BadRequest(format!("give 1 to {MAX_FILES} Gerber and drill files")));
    }
    let converted = convert(&req).await.map_err(AppError::BadRequest)?;
    let mut report = converted.report;
    let Some(board) = converted.board else {
        let why = report.get("error").and_then(Value::as_str).filter(|s| !s.is_empty()).unwrap_or("the files could not be turned into a board").to_string();
        return Err(AppError::BadRequest(why));
    };
    if req.dry_run {
        report["output"] = Value::Null;
        return Ok(Json(report));
    }
    let docs = persist::project_documents(&state.pool, id).await?;
    let taken: Vec<String> = docs.iter().map(|d| d.path.clone()).collect();
    let name = req.name.clone().filter(|n| !n.trim().is_empty()).unwrap_or_else(|| "gerber-import".into());
    let path = board_path(&name, &taken);
    let doc = persist::create_document(&state.pool, id, &path, "kicad_pcb").await?;
    persist::insert_snapshot(&state.pool, doc.id, 0, &board, None, Some(user.id)).await?;
    crate::http::notify_docs(&state, id, &user, "added", doc.id, &doc.path, &doc.doc_type, None).await;
    report["output"] = Value::Null;
    report["path"] = json!(path);
    report["docId"] = json!(doc.id);
    Ok(Json(report))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn names_layers_paths() {
        assert_eq!(safe_name("gerbers/board-F_Cu.gbr").as_deref(), Some("board-F_Cu.gbr"));
        assert_eq!(safe_name("C:\\out\\top.GTL").as_deref(), Some("top.GTL"));
        assert_eq!(safe_name("../.."), None);
        assert_eq!(safe_name("a$b.drl").as_deref(), Some("a_b.drl"));
        assert!(valid_layer("F.Cu") && valid_layer("In2.Cu") && valid_layer("drill") && valid_layer("skip"));
        assert!(!valid_layer("F.Cu;rm") && !valid_layer(""));
        assert_eq!(board_path("My board", &[]), "My_board.kicad_pcb");
        assert_eq!(board_path("x.kicad_pcb", &["x.kicad_pcb".into(), "X-2.kicad_pcb".into()]), "x-3.kicad_pcb");
        assert_eq!(board_path("///", &[]), "gerber-import.kicad_pcb");
        let r = json_report("Loading\n{\n  \"ok\": true, \"nets\": 3\n}\nDone").unwrap();
        assert_eq!(r["nets"], 3);
    }
}
