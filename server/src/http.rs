use std::io::{Cursor, Read, Write};

use axum::extract::{Multipart, Path, Query, State};
use axum::http::{header, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use serde::Deserialize;
use serde_json::json;
use uuid::Uuid;
use zip::write::SimpleFileOptions;

use crate::access::{self, Role, Viewer};
use crate::auth::{self, AuthUser};
use crate::error::{AppError, AppResult};
use crate::lenient_json::LenientJson;
use crate::persist;
use crate::AppState;

pub(crate) const MAX_FILES: usize = 200;
pub(crate) const MAX_FILE_BYTES: u64 = 200 * 1024 * 1024;
pub(crate) const MAX_TOTAL_BYTES: u64 = 500 * 1024 * 1024;
/// The request body the upload routes read: every file of a project plus the multipart framing.
pub(crate) const MAX_UPLOAD_BODY_BYTES: usize = MAX_TOTAL_BYTES as usize + 8 * 1024 * 1024;
/// One file sent on its own (a saved document's snapshot).
pub(crate) const MAX_FILE_BODY_BYTES: usize = MAX_FILE_BYTES as usize + 1024 * 1024;

fn megabytes(bytes: u64) -> String {
    format!("{:.1} MB", bytes as f64 / 1048576.0)
}

/// "board.kicad_pcb is 120.3 MB; one file can be at most 100 MB."
fn file_too_large(path: &str, bytes: u64) -> String {
    format!("{path} is {}; one file of an online project can be at most {} MB.", megabytes(bytes), MAX_FILE_BYTES / 1048576)
}

fn project_too_large() -> String {
    format!("The project's files add up to more than {} MB, the most an online project can hold. Leave out 3D models that are not needed, or split the project.", MAX_TOTAL_BYTES / 1048576)
}

/// GET /api/limits: what an upload may hold, so a client can say so before sending anything.
pub async fn limits() -> Json<serde_json::Value> {
    Json(json!({ "maxFiles": MAX_FILES, "maxFileBytes": MAX_FILE_BYTES, "maxTotalBytes": MAX_TOTAL_BYTES,
                 "maxUploadBytes": MAX_UPLOAD_BODY_BYTES }))
}

/// File names KiCad projects legitimately contain: design files, project-local
/// libraries, 3D models and library tables.
pub(crate) fn allowed_file(name: &str) -> bool {
    let base = name.rsplit('/').next().unwrap_or(name);
    if matches!(base, "sym-lib-table" | "fp-lib-table" | "design-block-lib-table") {
        return true;
    }
    if design_block_file(name) {
        return true;
    }
    let ext = base.rsplit('.').next().unwrap_or("");
    // Touchstone S-parameter files (.s1p ... .s99p): a channel or a part's network, for the signal-integrity tools
    let e = ext.to_ascii_lowercase();
    if e.len() >= 3 && e.starts_with('s') && e.ends_with('p') && e[1..e.len() - 1].chars().all(|c| c.is_ascii_digit()) {
        return true;
    }
    matches!(
        ext.to_ascii_lowercase().as_str(),
        "kicad_pro" | "kicad_sch" | "kicad_pcb" | "kicad_prl" | "kicad_sym" | "kicad_mod"
            | "kicad_dru" | "kicad_wks" | "step" | "stp" | "wrl" | "wrz"
            // triangle meshes a part studio imports (web/domains/mechanical/features/import-mesh.ts)
            | "stl" | "obj" | "3mf"
            // SPICE / IBIS simulation model libraries (DIALOG_SIM_MODEL's "Browse Models" filter, and the
            // other names KiCad's demos include: amplifier-ac's 2n2222.model, Simulation_SPICE.sp)
            | "lib" | "sub" | "cir" | "mod" | "model" | "sp" | "spice" | "ibs"
            // IBIS-AMI parameter files a model's [Algorithmic Model] names
            | "ami"
            // XSPICE digital state files a model names (up-down-counter's state-3bit-count.in)
            | "in"
            // CvPcb footprint association (equivalence) files (DIALOG_CONFIG_EQUFILES)
            | "equ"
            // database libraries (DATABASE_LIB's .kicad_dbl) and the SQLite part databases they may name (dblib.rs)
            | "kicad_dbl" | "sqlite" | "sqlite3"
            // the simulator's workbook (SIMULATOR_FRAME_UI::SaveWorkbook, <project>.wbk)
            | "wbk"
            // Junction's own documents: a part studio, an assembly and the project's own document (JSON item
            // documents, itemdoc.rs; shell.rs)
            | "jpart" | "jasm" | "jproj"
            // a drawing document (Draftsman-style fabrication and assembly drawings of a board, web/domains/pcb/drawing)
            | "jdrw"
            // a drawing of a part studio or an assembly: the same document, opened in a tab of its own
            // (web/domains/pcb/drawing/mech/editor)
            | "jmdw"
            // a multi-board system and a cable harness (web/domains/pcb/system)
            | "jsys" | "jhar"
    )
}

/// A file of a KiCad design block (DESIGN_BLOCK_IO): `<lib>.kicad_blocks/<name>.kicad_block/<name>.kicad_sch`, its
/// `.kicad_pcb` and its `.json` metadata (description, keywords, default fields).  The design block libraries a
/// project's design-block-lib-table names live in the project like its other libraries; their files are library
/// files, not the project's own sheets and boards.
pub(crate) fn design_block_file(path: &str) -> bool {
    let mut parts: Vec<&str> = path.split('/').collect();
    let Some(base) = parts.pop() else { return false };
    let Some(dir) = parts.last() else { return false };
    let Some(stem) = dir.strip_suffix(".kicad_block") else { return false };
    let ext = base.rsplit_once('.').map(|(_, e)| e.to_ascii_lowercase()).unwrap_or_default();
    !stem.is_empty() && matches!(ext.as_str(), "kicad_sch" | "kicad_pcb" | "json")
}

/// Auto-detected document class, from the file name.  Editors join only the types
/// they know; everything else just rides along in the archive.
pub(crate) fn doc_type_for(path: &str) -> &'static str {
    let base = path.rsplit('/').next().unwrap_or(path);
    if matches!(base, "sym-lib-table" | "fp-lib-table" | "design-block-lib-table") {
        return "lib_table";
    }
    if design_block_file(path) {
        return "design_block";
    }
    match base.rsplit('.').next().unwrap_or("").to_ascii_lowercase().as_str() {
        "kicad_sch" => "kicad_sch",
        "kicad_pcb" => "kicad_pcb",
        "kicad_pro" => "kicad_pro",
        "kicad_sym" => "symbol_lib",
        "kicad_mod" => "footprint",
        "kicad_wks" => "worksheet",
        "kicad_dru" => "design_rules",
        "kicad_dbl" => "database_lib",
        "jpart" => "part_studio",
        "jasm" => "assembly",
        "jproj" => "project_shell",
        "jdrw" => "drawing",
        "jmdw" => "model_drawing",
        "jsys" => "system",
        "jhar" => "harness",
        "step" | "stp" | "wrl" | "wrz" => "model3d",
        "lib" | "sub" | "cir" | "mod" | "model" | "sp" | "spice" | "ibs" => "spice_model",
        _ => "other",
    }
}

/// A path inside a project's own bookkeeping: `<name>.collab/` (sync bases, journals),
/// `<name>-backups/`, `.history/` or `.git/`.  Never project content.
pub(crate) fn is_local_state_path(name: &str) -> bool {
    name.split('/').any(|dir| {
        dir.ends_with(".collab") || dir.ends_with("-backups") || dir == ".history" || dir == ".git"
    })
}

pub(crate) fn safe_zip_name(name: &str) -> Option<String> {
    let name = name.replace('\\', "/");
    if name.is_empty()
        || name.ends_with('/')
        || name.starts_with('/')
        || name.contains("..")
        || name.contains(':')
        || name.chars().any(char::is_control)
    {
        return None;
    }
    // "a//b" and "a/./b" name the same file as "a/b": store one spelling, or two
    // documents of a project end up pointing at one local file.
    let parts: Vec<&str> = name.split('/').filter(|s| !s.is_empty() && *s != ".").collect();
    if parts.is_empty() {
        return None;
    }
    Some(parts.join("/"))
}

/// Drop a directory every file shares ("board/board.kicad_pro" -> "board.kicad_pro"),
/// but only when the project file itself sits inside it: nested sheet folders
/// of a project uploaded from its root must keep their paths.
fn strip_common_dir<T>(files: Vec<(String, T)>) -> Vec<(String, T)> {
    let Some(first) = files.first().and_then(|(n, _)| n.split_once('/').map(|(d, _)| d.to_string()))
    else {
        return files;
    };
    let prefix = format!("{first}/");
    let all_inside = files.iter().all(|(n, _)| n.starts_with(&prefix));
    let has_root_pro = files.iter().any(|(n, _)| !n.contains('/') && n.ends_with(".kicad_pro"));
    if !all_inside || has_root_pro {
        return files;
    }
    strip_common_dir(
        files.into_iter().map(|(n, b)| (n[prefix.len()..].to_string(), b)).collect(),
    )
}

// ---------- Projects ----------

/// The folder an upload is spooled into, removed when the request ends however it ends.
struct SpoolDir(std::path::PathBuf);
impl SpoolDir {
    fn new() -> std::io::Result<Self> {
        let dir = std::env::temp_dir().join(format!("junction-upload-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&dir)?;
        Ok(Self(dir))
    }
    fn next(&self, n: usize) -> std::path::PathBuf { self.0.join(n.to_string()) }
}
impl Drop for SpoolDir {
    fn drop(&mut self) { let _ = std::fs::remove_dir_all(&self.0); }
}

/// The folder a non-KiCad conversion wrote into, removed once the project is stored.
struct ConvertedWork(std::path::PathBuf);
impl Drop for ConvertedWork {
    fn drop(&mut self) { let _ = std::fs::remove_dir_all(&self.0); }
}

/// Write one multipart part to `to` as it arrives, at most `cap` bytes.  Ok(None) when the part
/// is larger: the rest of it has been read and dropped, so the request can still be answered
/// with a sentence instead of a closed connection.
async fn spool_field(mut field: axum::extract::multipart::Field<'_>, to: &std::path::Path, cap: u64) -> AppResult<Option<u64>> {
    use tokio::io::AsyncWriteExt;
    let mut out = tokio::fs::File::create(to).await.map_err(|e| anyhow::anyhow!("upload spool: {e}"))?;
    let (mut len, mut over) = (0u64, false);
    while let Some(chunk) = field.chunk().await.map_err(|e| AppError::BadRequest(format!("file read failed: {e}")))? {
        len += chunk.len() as u64;
        if len > cap { over = true; continue; }
        out.write_all(&chunk).await.map_err(|e| anyhow::anyhow!("upload spool: {e}"))?;
    }
    out.flush().await.map_err(|e| anyhow::anyhow!("upload spool: {e}"))?;
    Ok(if over { None } else { Some(len) })
}

pub async fn create_project(
    State(state): State<AppState>,
    AuthUser(user): AuthUser,
    mut multipart: Multipart,
) -> AppResult<Response> {
    // Nothing of an upload is held in memory: each file is written to a spool folder as it
    // arrives (a zip is unpacked there entry by entry) and read back one at a time when it is
    // stored, so a 200 MB board costs one copy of itself, not one per step.
    crate::billing::check_storage(&state.pool, crate::billing::Storage::Owner(user.id), 0).await?;
    let spool = SpoolDir::new().map_err(|e| anyhow::anyhow!("upload spool: {e}"))?;
    let mut spooled = 0usize;
    let mut archive: Option<std::path::PathBuf> = None;
    let mut archive_name: Option<String> = None;
    let mut name: Option<String> = None;
    // A team to make the project in (`team` part: its id); an API token's bot always makes it in its own team.
    let mut team_field: Option<String> = None;
    // "Private" ticked at creation (a `private` part of "1"/"true"/"on"); else the project is public.
    let mut private = false;
    // Files that may be another tool's design (EasyEDA, Altium, Eagle, ... by extension, or a .json / .xml / .txt /
    // .zip whose content decides); converted to a KiCad project below when the upload holds no KiCad design.
    let mut easyeda: Vec<(String, std::path::PathBuf)> = Vec::new();
    // Loose files (the web's folder / multi-file upload): each `file` part
    // carries its project-relative path as the part's file name.
    let mut loose: Vec<(String, std::path::PathBuf)> = Vec::new();
    let mut loose_bytes: u64 = 0;
    let mut skipped: Vec<String> = Vec::new();
    // The first reason to refuse the upload.  The rest of the body is still read (and dropped),
    // so the client gets the reason rather than a connection closed under it.
    let mut refused: Option<String> = None;
    while let Some(field) = multipart
        .next_field()
        .await
        .map_err(|e| AppError::BadRequest(format!("bad multipart: {e}")))?
    {
        match field.name() {
            Some("archive") => {
                archive_name = field.file_name().map(str::to_string);
                let to = spool.next(spooled);
                spooled += 1;
                match spool_field(field, &to, if refused.is_some() { 0 } else { MAX_TOTAL_BYTES }).await? {
                    Some(_) => archive = Some(to),
                    None => { refused.get_or_insert_with(project_too_large); }
                }
            }
            Some("name") => name = field.text().await.ok(),
            Some("team") => team_field = field.text().await.ok().map(|t| t.trim().to_string()).filter(|t| !t.is_empty()),
            Some("private") => {
                private = matches!(field.text().await.unwrap_or_default().trim(), "1" | "true" | "on" | "yes")
            }
            Some("file") => {
                let raw = field.file_name().unwrap_or("").to_string();
                let Some(path) = safe_zip_name(&raw) else {
                    return Err(AppError::BadRequest(format!("unsafe file path: {raw}")));
                };
                let maybe_easyeda = refused.is_none() && !is_local_state_path(&path) && !allowed_file(&path)
                    && crate::nonkicad_import::may_be_source(&path);
                if maybe_easyeda {
                    if loose.len() + easyeda.len() >= MAX_FILES {
                        refused = Some(format!("too many files (max {MAX_FILES})"));
                        continue;
                    }
                    let to = spool.next(spooled);
                    spooled += 1;
                    match spool_field(field, &to, MAX_FILE_BYTES).await? {
                        Some(len) => {
                            loose_bytes += len;
                            if loose_bytes > MAX_TOTAL_BYTES { refused = Some(project_too_large()); }
                            easyeda.push((path, to));
                        }
                        None => { refused.get_or_insert_with(|| file_too_large(&path, MAX_FILE_BYTES + 1)); }
                    }
                    continue;
                }
                if refused.is_some() || is_local_state_path(&path) || !allowed_file(&path) {
                    if refused.is_none() && !is_local_state_path(&path) { skipped.push(path); }
                    let mut field = field;
                    while field.chunk().await.map_err(|e| AppError::BadRequest(format!("file read failed: {e}")))?.is_some() {}
                    continue;
                }
                if loose.len() >= MAX_FILES {
                    refused = Some(format!("too many files (max {MAX_FILES})"));
                    continue;
                }
                let to = spool.next(spooled);
                spooled += 1;
                let mut probe = field;
                let mut declared = 0u64;
                // spool_field drops what is over the cap; the size it would have had is counted here
                let len = {
                    use tokio::io::AsyncWriteExt;
                    let mut out = tokio::fs::File::create(&to).await.map_err(|e| anyhow::anyhow!("upload spool: {e}"))?;
                    while let Some(chunk) = probe.chunk().await.map_err(|e| AppError::BadRequest(format!("file read failed: {e}")))? {
                        declared += chunk.len() as u64;
                        if declared <= MAX_FILE_BYTES { out.write_all(&chunk).await.map_err(|e| anyhow::anyhow!("upload spool: {e}"))?; }
                    }
                    out.flush().await.map_err(|e| anyhow::anyhow!("upload spool: {e}"))?;
                    declared
                };
                if len > MAX_FILE_BYTES {
                    refused = Some(file_too_large(&path, len));
                    continue;
                }
                loose_bytes += len;
                if loose_bytes > MAX_TOTAL_BYTES {
                    refused = Some(project_too_large());
                    continue;
                }
                loose.push((path, to));
            }
            _ => {}
        }
    }
    if let Some(reason) = refused {
        return Err(AppError::BadRequest(reason));
    }

    // Other tools' designs: a zip that is one, or loose files with no KiCad design beside them, become the KiCad
    // project the desktop's File > Import Non-KiCad Project makes from them.
    if let Some(at) = archive.as_ref() {
        let probe = at.clone();
        let is_eda = tokio::task::spawn_blocking(move || crate::nonkicad_import::zip_is_source(&probe)).await.unwrap_or(false);
        if is_eda {
            easyeda.push((archive_name.clone().unwrap_or_else(|| "project.zip".into()), at.clone()));
            archive = None;
        }
    }
    let (eda_sources, eda_other): (Vec<_>, Vec<_>) = {
        let candidates = std::mem::take(&mut easyeda);
        tokio::task::spawn_blocking(move || {
            candidates.into_iter().partition(|(n, at): &(String, std::path::PathBuf)| crate::nonkicad_import::is_source(n, at))
        })
        .await
        .map_err(|e| anyhow::anyhow!("easyeda probe: {e}"))?
    };
    skipped.extend(eda_other.into_iter().map(|(n, _)| n));
    let has_kicad_design = loose.iter().any(|(n, _)| {
        let l = n.to_ascii_lowercase();
        l.ends_with(".kicad_pro") || l.ends_with(".kicad_sch") || l.ends_with(".kicad_pcb")
    });
    let mut converted_from: Option<serde_json::Value> = None;
    let mut _converted_work: Option<ConvertedWork> = None;
    if !eda_sources.is_empty() && archive.is_none() && !has_kicad_design {
        let suggested = name
            .as_deref()
            .map(str::trim)
            .filter(|n| !n.is_empty())
            .map(str::to_string)
            .unwrap_or_else(|| {
                // a project folder's index names it better than the first of its sheet files
                let lead = eda_sources
                    .iter()
                    .find(|(n, _)| n.to_ascii_lowercase().ends_with(".eprj3"))
                    .unwrap_or(&eda_sources[0]);
                crate::nonkicad_import::project_name_for(&lead.0)
            });
        let converted = crate::nonkicad_import::convert(&eda_sources, &suggested).await.map_err(AppError::BadRequest)?;
        if name.as_deref().map(str::trim).unwrap_or("").is_empty() {
            name = Some(suggested);
        }
        converted_from = Some(json!({
            "format": crate::nonkicad_import::format_name(&eda_sources),
            "files": eda_sources.iter().map(|(n, _)| n.clone()).collect::<Vec<_>>(),
            "notes": converted.notes,
        }));
        loose = converted.files;
        _converted_work = Some(ConvertedWork(converted.work));
    } else {
        skipped.extend(eda_sources.into_iter().map(|(n, _)| n));
    }

    let files: Vec<(String, std::path::PathBuf)> = if let Some(archive) = archive {
        // Unzip + validate off the async runtime, each entry into its own spool file.
        let dir = spool.0.clone();
        let first = spooled;
        let (files, zip_skipped) = tokio::task::spawn_blocking(
            move || -> Result<(Vec<(String, std::path::PathBuf)>, Vec<String>), String> {
                let file = std::fs::File::open(&archive).map_err(|e| e.to_string())?;
                let mut zip =
                    zip::ZipArchive::new(std::io::BufReader::new(file)).map_err(|e| e.to_string())?;
                if zip.len() > MAX_FILES {
                    return Err(format!("too many files (max {MAX_FILES})"));
                }
                let mut out = Vec::new();
                let mut skipped = Vec::new();
                let mut budget = MAX_TOTAL_BYTES;
                for i in 0..zip.len() {
                    let mut f = zip.by_index(i).map_err(|e| e.to_string())?;
                    if f.is_dir() {
                        continue;
                    }
                    let Some(name) = safe_zip_name(f.name()) else {
                        return Err(format!("unsafe path in archive: {}", f.name()));
                    };
                    // People zip whole project folders: the sync folder, backups and local
                    // history hold copies of the design (a `<name>.collab/base/x.kicad_pcb`
                    // once became a second board document of a project), so those
                    // directories are skipped.
                    if is_local_state_path(&name) {
                        continue;
                    }
                    // Anything that is not a KiCad project file (a README, gerbers, a
                    // .DS_Store) is left out rather than failing the whole upload.
                    if !allowed_file(&name) {
                        skipped.push(name);
                        continue;
                    }
                    // f.size() is attacker-declared header metadata, not a decode
                    // limit — cap the reader itself or a zip bomb fills the disk.
                    let cap = MAX_FILE_BYTES.min(budget);
                    let declared = f.size();
                    let to = dir.join((first + i).to_string());
                    let mut dest = std::fs::File::create(&to).map_err(|e| e.to_string())?;
                    let wrote = std::io::copy(&mut (&mut f).take(cap + 1), &mut dest).map_err(|e| e.to_string())?;
                    if wrote > cap {
                        return Err(if cap < MAX_FILE_BYTES { project_too_large() }
                                   else { file_too_large(&name, declared.max(wrote)) });
                    }
                    budget -= wrote;
                    out.push((name, to));
                }
                Ok((out, skipped))
            },
        )
        .await
        .map_err(|e| anyhow::anyhow!("unzip task failed: {e}"))?
        .map_err(AppError::BadRequest)?;
        skipped.extend(zip_skipped);
        files
    } else if !loose.is_empty() || !skipped.is_empty() {
        loose
    } else {
        return Err(AppError::BadRequest("missing 'archive' field".into()));
    };

    // A zipped or dropped folder puts everything under one top-level directory
    // ("myboard/myboard.kicad_pro"); documents are stored project-relative.
    let files = strip_common_dir(files);
    // Two files that differ only in case cannot both exist in a working copy on
    // Windows or macOS, and the same path twice has no meaning at all.
    {
        let mut seen = std::collections::HashSet::new();
        for (path, _) in &files {
            if !seen.insert(path.to_lowercase()) {
                return Err(AppError::BadRequest(format!("duplicate file: {path}")));
            }
        }
    }
    if files.is_empty() {
        return Err(AppError::BadRequest(
            "no KiCad project files found (expected .kicad_pro, .kicad_sch, .kicad_pcb, …)".into(),
        ));
    }

    let name = name.map(|n| n.trim().to_string()).filter(|n| !n.is_empty());
    if let Some(n) = &name {
        checked_name(n)?;
    }
    let project_name = name
        .or_else(|| {
            files.iter().find(|(n, _)| n.ends_with(".kicad_pro")).map(|(n, _)| {
                n.rsplit('/').next().unwrap_or(n).trim_end_matches(".kicad_pro").trim().to_string()
            })
        })
        // A file called ".kicad_pro" or "  .kicad_pro" gives no usable name.
        .filter(|n| !n.is_empty() && checked_name(n).is_ok())
        .unwrap_or_else(|| "untitled".to_string());
    let project_name: String = project_name.chars().take(MAX_NAME_CHARS).collect();

    let bot = crate::tokens::bot_of(&state.pool, user.id).await?;
    let team: Option<Uuid> = match (&bot, team_field.as_deref()) {
        (Some((_, scope)), _) if scope == "read" => return Err(AppError::Api(axum::http::StatusCode::FORBIDDEN, "token_scope", "a read-only API token cannot make projects".into())),
        (Some((t, _)), _) => Some(*t),
        (None, Some(t)) => Some(Uuid::parse_str(t).map_err(|_| AppError::BadRequest("team is a team's id".into()))?),
        (None, None) => None,
    };
    if let Some(t) = team {
        crate::teams::require(&state.pool, t, user.id, crate::teams::TeamRole::Member).await?;
        crate::billing::check_project_room(&state, t).await?;
        let policy: serde_json::Value = sqlx::query_scalar("SELECT policies FROM teams WHERE id = $1").bind(t).fetch_one(&state.pool).await?;
        if crate::access::Policies::from_json(&policy).no_public {
            private = true;
        }
    }
    let project = persist::create_project(&state.pool, user.id, &project_name, !private).await?;
    if let Some(t) = team {
        sqlx::query("UPDATE projects SET team_id = $2 WHERE id = $1").bind(project.id).bind(t).execute(&state.pool).await?;
    }
    let mut docs = Vec::new();
    // Libraries and 3D models the project names as its own and did not bring along.
    let mut lacking = crate::projectlibs::MissingScan::default();
    for (path, at) in &files {
        let stored = async {
            let content = tokio::fs::read(at).await.map_err(sqlx::Error::Io)?;
            lacking.add(path, &content);
            let doc =
                persist::create_document(&state.pool, project.id, path, doc_type_for(path)).await?;
            persist::insert_snapshot(&state.pool, doc.id, 0, &content, None, Some(user.id)).await?;
            Ok::<_, sqlx::Error>(doc)
        }
        .await;
        match stored {
            Ok(doc) => {
                docs.push(json!({ "docId": doc.id, "path": doc.path, "docType": doc.doc_type }))
            }
            Err(e) => {
                // Never leave half a project behind.
                let _ = persist::delete_project(&state.pool, project.id).await;
                return Err(e.into());
            }
        }
    }

    let missing = lacking.finish();
    if let Some(t) = team {
        crate::teams::audit(&state.pool, t, Some(user.id), "project.create", &project.id.to_string(), json!({ "project": project.id, "name": project.name })).await;
        state.access_changed();
    }

    Ok(Json(json!({
        "projectId": project.id, "name": project.name, "docs": docs, "skipped": skipped, "missing": missing,
        "converted": converted_from, "teamId": team,
    }))
    .into_response())
}

/// Every project the caller owns or is a member of — the "online files" list.
pub async fn list_projects(
    State(state): State<AppState>,
    AuthUser(user): AuthUser,
) -> AppResult<Response> {
    // Sign-in already made the Devboard Demo; this catches an account whose copy failed then.
    crate::demo::ensure_quietly(&state, user.id).await;
    let mut list = persist::list_projects_for_user(&state.pool, user.id).await?;
    // An API token's bot: its team's projects, with its scope's role (access.rs).
    if let Some((team, scope)) = crate::tokens::bot_of(&state.pool, user.id).await? {
        list.retain(|p| p.team_id == Some(team));
        for p in &mut list {
            p.role = if scope == "read" { "viewer".into() } else { "editor".into() };
        }
    }
    let ids: Vec<Uuid> = list.iter().map(|p| p.id).collect();
    let linked = crate::github::linked_repos(&state.pool, &ids).await?;
    let projects: Vec<_> = list
        .into_iter()
        .map(|p| {
            json!({
                "github": linked.get(&p.id),
                "projectFiles": p.project_files,
                "projectId": p.id, "name": p.name,
                "description": p.description,
                "ownerId": p.owner_id, "ownerLogin": p.owner_login,
                "ownerAvatarUrl": p.owner_avatar_url,
                "role": p.role, "public": p.public, "canCopy": p.can_copy, "docCount": p.doc_count,
                "memberCount": p.member_count, "starred": p.starred, "teamId": p.team_id, "teamName": p.team_name,
                "createdAt": p.created_at.to_rfc3339(),
                "updatedAt": p.updated_at.to_rfc3339(),
            })
        })
        .collect();
    Ok(Json(json!({ "projects": projects })).into_response())
}

const MAX_NAME_CHARS: usize = 120;

pub(crate) fn checked_name(name: &str) -> AppResult<()> {
    if name.chars().count() > MAX_NAME_CHARS {
        return Err(AppError::BadRequest(format!("name too long ({MAX_NAME_CHARS} characters max)")));
    }
    // "." and ".." would become a folder name on a collaborator's disk.
    if name.chars().all(|c| c == '.' || c == ' ') {
        return Err(AppError::BadRequest("name must contain a letter or a digit".into()));
    }
    if name.chars().any(char::is_control) {
        return Err(AppError::BadRequest("name must not contain control characters".into()));
    }
    Ok(())
}

#[derive(Deserialize)]
pub struct UpdateProjectRequest {
    pub name: Option<String>,
    pub public: Option<bool>,
    pub description: Option<String>,
}

pub async fn update_project(
    State(state): State<AppState>,
    AuthUser(user): AuthUser,
    Path(id): Path<Uuid>,
    LenientJson(req): LenientJson<UpdateProjectRequest>,
) -> AppResult<Response> {
    let project = persist::get_project(&state.pool, id).await?.ok_or(AppError::NotFound)?;
    // The owner, or an owner or admin of the team that owns it (teams.rs).
    if project.owner_id != user.id && !access::manages(&state.pool, user.id, id).await? {
        return Err(AppError::Forbidden);
    }
    let name = req.name.as_deref().map(str::trim);
    if name == Some("") {
        return Err(AppError::BadRequest("name must not be blank".into()));
    }
    if let Some(n) = name {
        checked_name(n)?;
    }
    let description = req.description.as_deref().map(str::trim);
    if description.is_some_and(|d| d.len() > 2000) {
        return Err(AppError::BadRequest("description too long (2000 chars max)".into()));
    }
    if name.is_none() && req.public.is_none() && description.is_none() {
        return Err(AppError::BadRequest("nothing to update".into()));
    }
    if req.public == Some(true) && access::policies_of_project(&state.pool, id).await?.no_public {
        return Err(policy_denied("This project's team keeps its projects private."));
    }
    persist::update_project(&state.pool, id, name, req.public, description).await?;
    if req.public.is_some() {
        state.access_changed();
    }
    Ok(Json(json!({ "ok": true })).into_response())
}

/// The public gallery: no auth, opt-in projects only.
pub async fn gallery(State(state): State<AppState>) -> AppResult<Response> {
    let projects: Vec<_> = persist::list_public_projects(&state.pool, 100)
        .await?
        .into_iter()
        .map(|e| {
            json!({ "projectId": e.id, "name": e.name, "description": e.description,
                    "ownerLogin": e.owner_login, "ownerAvatarUrl": e.owner_avatar_url, "docCount": e.doc_count,
                    "updatedAt": e.updated_at.to_rfc3339() })
        })
        .collect();
    Ok(Json(json!({ "projects": projects })).into_response())
}

/// Copy a visible project into the caller's account ("Make a copy"): every document as it is now, with the parts,
/// boards and drawings naming each other's copies (transfer.rs).
pub async fn clone_project(
    State(state): State<AppState>,
    // AuthUser takes the web's cookie and the desktop's bearer token alike.
    AuthUser(user): AuthUser,
    Viewer { links, .. }: Viewer,
    Path(id): Path<Uuid>,
) -> AppResult<Response> {
    let project = persist::get_project(&state.pool, id).await?.ok_or(AppError::NotFound)?;

    let access = access::resolve(&state.pool, &Viewer { user: Some(user.clone()), links },
                                 id)
        .await?
        .ok_or(AppError::NotFound)?;
    if !access.can_copy() {
        return Err(AppError::Api(
            StatusCode::FORBIDDEN,
            "copy_disabled",
            "The owner of this project does not let viewers make copies.".into(),
        ));
    }

    let size = crate::billing::project_bytes(&state.pool, id).await?;
    crate::billing::check_storage(&state.pool, crate::billing::Storage::Owner(user.id), size).await?;
    let name = format!("{} (copy)", project.name);
    // A copy is as public as what it was copied from: a private project's copy stays private.
    let clone = persist::create_project(&state.pool, user.id, &name, project.public).await?;

    if !project.description.is_empty() {
        persist::update_project(&state.pool, clone.id, None, None, Some(&project.description))
            .await?;
    }

    let docs = persist::project_documents(&state.pool, id).await?;
    let plan: Vec<(&persist::Document, String)> = docs.iter().map(|d| (d, d.path.clone())).collect();
    if let Err(e) = crate::transfer::copy_now(&state, user.id, clone.id, &plan, "cloned").await {
        // no half of a project is left behind
        let _ = sqlx::query("DELETE FROM projects WHERE id = $1").bind(clone.id).execute(&state.pool).await;
        return Err(e);
    }

    Ok(Json(json!({ "projectId": clone.id, "name": name })).into_response())
}

/// Previews can carry a client-pushed SVG (upload_preview), which is attacker-controlled content
/// served from our own origin.  An SVG opened as a top-level document runs its `<script>`, so every
/// preview response is served non-executable: `sandbox` (a unique opaque origin, no scripts, no
/// plugins), `nosniff`, and `inline` disposition.  These are ignored when the SVG is drawn in an
/// `<img>` (where it never scripts anyway), so normal thumbnails are unaffected.
const SVG_CSP: &str = "sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src data:";
fn svg_response(cache: &'static str, svg: Vec<u8>) -> Response {
    (
        [
            (header::CONTENT_TYPE, "image/svg+xml"),
            (header::CACHE_CONTROL, cache),
            (header::CONTENT_SECURITY_POLICY, SVG_CSP),
            (header::X_CONTENT_TYPE_OPTIONS, "nosniff"),
            (header::CONTENT_DISPOSITION, "inline"),
        ],
        svg,
    )
        .into_response()
}

/// Render (and cache) an SVG preview of a project's board via kicad-cli.
/// Available to members always, and to everyone for public projects.
pub async fn preview_svg(
    State(state): State<AppState>,
    jar: axum_extra::extract::CookieJar,
    Path(id): Path<Uuid>,
    Query(q): Query<PreviewQuery>,
) -> AppResult<Response> {
    access::resolve(&state.pool, &Viewer::from_jar(&state, &jar).await, id)
        .await?
        .ok_or(AppError::Forbidden)?;

    let Some(kicad_cli) = state.cfg.kicad_cli.clone() else {
        // No renderer on this server: serve the latest client-pushed preview.
        let docs = persist::project_documents(&state.pool, id).await?;
        // Board first.  A project with no board, or whose board has nothing on it yet (nobody
        // pushes a picture of an empty board), shows its root sheet.
        let fit = q.fit.unwrap_or(true);
        let mut svg = None;
        // A project of mechanical parts alone shows its first part studio or assembly (dockind.rs).
        let others = docs.iter().filter(|d| !d.doc_type.starts_with("kicad_") && crate::dockind::of(&d.doc_type).thumbnail);
        for doc in docs.iter().find(|d| d.doc_type == "kicad_pcb").into_iter().chain(root_schematic(&docs)).chain(others) {
            if let Some((_seq, found)) = persist::get_preview(&state.pool, doc.id, fit).await? {
                svg = Some(found);
                break;
            }
        }
        let Some(svg) = svg else {
            return Err(AppError::NotFound);
        };

        // not "public": a private project's picture must not sit in a shared cache
        return Ok(svg_response("private, max-age=60", svg));
    };

    let docs = persist::project_documents(&state.pool, id).await?;
    let doc = docs
        .iter()
        .find(|d| d.doc_type == "kicad_pcb")
        .ok_or_else(|| AppError::BadRequest("project has no board to preview".into()))?;

    let (seq, content) =
        persist::latest_snapshot(&state.pool, doc.id).await?.ok_or(AppError::NotFound)?;

    let fit = q.fit.unwrap_or(true);
    let cache_dir = std::path::Path::new(&state.cfg.render_cache_dir);
    let cache_file = cache_dir.join(format!(
        "{}-{}-{}.svg",
        doc.id,
        seq,
        if fit { "fit" } else { "page" }
    ));

    if let Ok(bytes) = tokio::fs::read(&cache_file).await {
        return Ok(svg_response("private, max-age=60", bytes));
    }

    tokio::fs::create_dir_all(cache_dir)
        .await
        .map_err(|e| anyhow::anyhow!("render cache dir: {e}"))?;

    let work = cache_dir.join(format!("work-{}", Uuid::new_v4()));
    tokio::fs::create_dir_all(&work).await.map_err(|e| anyhow::anyhow!("workdir: {e}"))?;
    let board_file = work.join("board.kicad_pcb");
    tokio::fs::write(&board_file, &content)
        .await
        .map_err(|e| anyhow::anyhow!("write board: {e}"))?;
    let out_file = work.join("out.svg");

    let mut cmd = tokio::process::Command::new(&kicad_cli);
    cmd.arg("pcb")
        .arg("export")
        .arg("svg")
        .args(["--layers", "F.Cu,B.Cu,Edge.Cuts,F.SilkS"])
        .arg("--exclude-drawing-sheet");
    if fit {
        cmd.arg("--fit-page-to-board");
    }
    cmd.arg("-o").arg(&out_file).arg(&board_file);

    let status = tokio::time::timeout(std::time::Duration::from_secs(60), cmd.status())
        .await
        .map_err(|_| anyhow::anyhow!("kicad-cli timed out"))?
        .map_err(|e| anyhow::anyhow!("kicad-cli spawn: {e}"))?;

    let svg = if status.success() {
        tokio::fs::read(&out_file).await.map_err(|e| anyhow::anyhow!("read svg: {e}"))?
    } else {
        let _ = tokio::fs::remove_dir_all(&work).await;
        return Err(AppError::Other(anyhow::anyhow!("kicad-cli render failed")));
    };

    let _ = tokio::fs::write(&cache_file, &svg).await;
    let _ = tokio::fs::remove_dir_all(&work).await;

    Ok(svg_response("private, max-age=60", svg))
}

/// Best-effort footprint index for the web viewer's hit-testing: uuid, lib id
/// and position scraped from the latest board snapshot.  This is a read-only
/// convenience for the browser — the authoritative document semantics still
/// live entirely in the editors.
/// Project summary for the web app: public projects for anyone, private
/// ones for members.  Carries the docs so the client can join the board.
pub async fn project_info(
    State(state): State<AppState>,
    who: Viewer,
    Path(id): Path<Uuid>,
) -> AppResult<Response> {
    let project = persist::get_project(&state.pool, id).await?.ok_or(AppError::NotFound)?;
    
    let access = access::resolve(&state.pool, &who, id).await?.ok_or(AppError::NotFound)?;
    let viewer = who.user;
    let owner = persist::get_user(&state.pool, project.owner_id).await?;
    let all_docs = persist::project_documents(&state.pool, id).await?;
    let ids: Vec<Uuid> = all_docs.iter().map(|d| d.id).collect();
    let rendered: std::collections::HashSet<Uuid> =
        persist::docs_with_previews(&state.pool, &ids).await?.into_iter().collect();
    let docs: Vec<_> = all_docs
        
        .iter()
        .map(|d| json!({ "docId": d.id, "path": d.path, "docType": d.doc_type,
                         "hasPreview": rendered.contains(&d.id) }))
        .collect();
    Ok(Json(json!({
        "projectId": project.id, "name": project.name, "description": project.description,
        "public": project.public, "ownerId": project.owner_id,
        "ownerLogin": owner.map(|o| o.login).unwrap_or_default(),
        "role": access.role_str(), "docs": docs,
        // What the interface should offer; the server decides again on every request.
        "can": access.can_json(),
        "isOwner": access.owner, "isMember": access.member,
        "permissions": access.settings.to_json(),
        "viewer": viewer.map(|u| json!({ "id": u.id, "login": u.login })),
    }))
    .into_response())
}

/// The root sheet of a project: the schematic whose file name matches the
/// project, else the shortest path (a top-level sheet beats a nested one).
pub(crate) fn root_schematic(docs: &[persist::Document]) -> Option<&persist::Document> {
    let mut sheets: Vec<&persist::Document> = docs.iter().filter(|d| d.doc_type == "kicad_sch").collect();
    if let Some(pro) = docs.iter().find(|d| d.doc_type == "kicad_pro") {
        let path = format!("{}.kicad_sch", pro.path.trim_end_matches(".kicad_pro"));
        if let Some(d) = sheets.iter().find(|d| d.path == path) {
            return Some(d);
        }
    }
    sheets.sort_by_key(|d| (d.path.matches('/').count(), d.path.len()));
    sheets.first().copied()
}

async fn doc_with_access(
    state: &AppState,
    jar: &axum_extra::extract::CookieJar,
    doc_id: Uuid,
) -> AppResult<persist::Document> {
    let doc = persist::get_document(&state.pool, doc_id).await?.ok_or(AppError::NotFound)?;
    access::resolve(&state.pool, &Viewer::from_jar(state, jar).await, doc.project_id)
        .await?
        .ok_or(AppError::Forbidden)?;
    Ok(doc)
}

/// Per-document preview (a board or one schematic sheet), client-pushed by
/// the desktop editors.  Either fit variant serves when only one exists.
pub async fn doc_preview_svg(
    State(state): State<AppState>,
    jar: axum_extra::extract::CookieJar,
    Path(doc_id): Path<Uuid>,
    Query(q): Query<PreviewQuery>,
) -> AppResult<Response> {
    let doc = doc_with_access(&state, &jar, doc_id).await?;
    let fit = q.fit.unwrap_or(true);
    let preview = match persist::get_preview(&state.pool, doc.id, fit).await? {
        Some(p) => Some(p),
        None => persist::get_preview(&state.pool, doc.id, !fit).await?,
    };
    let Some((_seq, svg)) = preview else { return Err(AppError::NotFound) };
    // private, not public: a private document's preview must not sit in a shared cache
    Ok(svg_response("private, max-age=60", svg))
}

/// Balanced-paren block starting at `start`; `None` if unbalanced.
fn sexpr_block(text: &str, start: usize) -> Option<&str> {
    let mut depth = 0i32;
    for (off, ch) in text[start..].char_indices() {
        match ch {
            '(' => depth += 1,
            ')' => {
                depth -= 1;
                if depth == 0 {
                    return Some(&text[start..start + off + 1]);
                }
            }
            _ => {}
        }
    }
    None
}

/// The next quoted string after optional whitespace, and what follows it.
/// (Editors serialize with varying whitespace: `(property  "Reference"`.)
fn next_quoted(rest: &str) -> Option<(&str, &str)> {
    let t = rest.trim_start().strip_prefix('"')?;
    let end = t.find('"')?;
    Some((&t[..end], &t[end + 1..]))
}

/// The quoted string following `key` (e.g. `(uuid`), whitespace-tolerant.
fn quoted_after<'a>(block: &'a str, key: &str) -> Option<&'a str> {
    block.find(key).and_then(|p| next_quoted(&block[p + key.len()..]).map(|(v, _)| v))
}

/// The value of the `(property "<name>" "<value>" ...)` entry called `name`.
fn prop_value<'a>(block: &'a str, name: &str) -> Option<&'a str> {
    let mut idx = 0usize;
    while let Some(rel) = block[idx..].find("(property") {
        let p = idx + rel + "(property".len();
        if let Some((n, rest)) = next_quoted(&block[p..]) {
            if n == name {
                return next_quoted(rest).map(|(v, _)| v);
            }
        }
        idx = p;
    }
    None
}

/// Numbers inside the `(key n n n)` list, whitespace-tolerant.
fn nums_after(block: &str, key: &str) -> Vec<f64> {
    match block.find(key) {
        Some(p) => {
            let rest = &block[p + key.len()..];
            match rest.find(')') {
                Some(close) => rest[..close].split_whitespace().filter_map(|n| n.parse().ok()).collect(),
                None => Vec::new(),
            }
        }
        None => Vec::new(),
    }
}

/// Schematic sheet contents for the web editor: placed symbols (with
/// reference/value) and hierarchical sheets, scraped from the latest
/// snapshot.  Coordinates are in millimetres as written in the file.
pub async fn doc_items(
    State(state): State<AppState>,
    jar: axum_extra::extract::CookieJar,
    Path(doc_id): Path<Uuid>,
) -> AppResult<Response> {
    let doc = doc_with_access(&state, &jar, doc_id).await?;
    if doc.doc_type != "kicad_sch" {
        return Err(AppError::BadRequest("items are only scraped for schematic sheets".into()));
    }
    let (seq, content) =
        persist::latest_snapshot(&state.pool, doc.id).await?.ok_or(AppError::NotFound)?;
    let text = String::from_utf8_lossy(&content);

    // Library definitions live in one big (lib_symbols ...) block; skip it.
    let lib_span = text
        .find("(lib_symbols")
        .and_then(|p| sexpr_block(&text, p).map(|b| (p, p + b.len())));
    let in_lib = |pos: usize| lib_span.is_some_and(|(a, b)| pos >= a && pos < b);

    let mut symbols = Vec::new();
    let mut sheets = Vec::new();
    let mut idx = 0usize;
    while let Some(rel) = text[idx..].find("(s") {
        let start = idx + rel;
        let rest = &text[start..];
        let head = if rest.starts_with("(symbol") { "symbol" } else if rest.starts_with("(sheet") { "sheet" } else { "" };
        if head.is_empty() || in_lib(start) {
            idx = start + 2;
            continue;
        }
        let Some(block) = sexpr_block(&text, start) else { break };
        let body = block[1 + head.len()..].trim_start();
        // Placed symbols open with (lib_id ...); sheets with (at ...).  Anything
        // else (lib definitions, sheet_instances) is not ours.
        if head == "symbol" && body.starts_with("(lib_id") {
            let at = nums_after(block, "(at");
            symbols.push(json!({
                "id": quoted_after(block, "(uuid").unwrap_or(""),
                "lib": quoted_after(block, "(lib_id").unwrap_or(""),
                "ref": prop_value(block, "Reference").unwrap_or(""),
                "value": prop_value(block, "Value").unwrap_or(""),
                "x": at.first().copied().unwrap_or(0.0),
                "y": at.get(1).copied().unwrap_or(0.0),
                "rot": at.get(2).copied().unwrap_or(0.0),
            }));
        } else if head == "sheet" && body.starts_with("(at") {
            let at = nums_after(block, "(at");
            let size = nums_after(block, "(size");
            sheets.push(json!({
                "id": quoted_after(block, "(uuid").unwrap_or(""),
                "name": prop_value(block, "Sheetname").unwrap_or(""),
                "file": prop_value(block, "Sheetfile").unwrap_or(""),
                "x": at.first().copied().unwrap_or(0.0),
                "y": at.get(1).copied().unwrap_or(0.0),
                "w": size.first().copied().unwrap_or(0.0),
                "h": size.get(1).copied().unwrap_or(0.0),
            }));
        }
        idx = start + block.len();
    }

    Ok(Json(json!({ "seq": seq, "symbols": symbols, "sheets": sheets })).into_response())
}

/// `?doc=`: which board, in a project that has several PCBs.  Without it, the project's first board.
#[derive(Deserialize)]
pub struct BoardItemsQuery {
    pub doc: Option<Uuid>,
}

pub async fn board_items(
    State(state): State<AppState>,
    jar: axum_extra::extract::CookieJar,
    Path(id): Path<Uuid>,
    Query(q): Query<BoardItemsQuery>,
) -> AppResult<Response> {
    access::resolve(&state.pool, &Viewer::from_jar(&state, &jar).await, id)
        .await?
        .ok_or(AppError::Forbidden)?;

    let docs = persist::project_documents(&state.pool, id).await?;
    let doc = docs
        .iter()
        .find(|d| d.doc_type == "kicad_pcb" && q.doc.is_none_or(|want| d.id == want))
        .ok_or_else(|| AppError::BadRequest("project has no board".into()))?;

    let (seq, content) =
        persist::latest_snapshot(&state.pool, doc.id).await?.ok_or(AppError::NotFound)?;
    let text = String::from_utf8_lossy(&content);

    let mut items = Vec::new();
    let mut idx = 0usize;

    while let Some(rel) = text[idx..].find("(footprint \"") {
        let start = idx + rel;
        // Balanced-paren scan for the block end.
        let mut depth = 0i32;
        let mut end = start;
        for (off, ch) in text[start..].char_indices() {
            match ch {
                '(' => depth += 1,
                ')' => {
                    depth -= 1;
                    if depth == 0 {
                        end = start + off + 1;
                        break;
                    }
                }
                _ => {}
            }
        }
        if end <= start {
            break;
        }
        let block = &text[start..end];
        idx = end;

        let lib = block
            .strip_prefix("(footprint \"")
            .and_then(|r| r.split('"').next())
            .unwrap_or("")
            .to_string();
        let uuid = block
            .find("(uuid \"")
            .and_then(|p| block[p + 7..].split('"').next())
            .unwrap_or("")
            .to_string();
        // Two position forms exist in the wild: newer generators write
        // "(transform (translate x y) ...)", older ones "(at x y [rot])".
        // For the legacy form the first "(at" in the block is the
        // footprint's own — header fields precede all children.
        let parse_nums = |rest: &str| -> Vec<f64> {
            match rest.find(')') {
                Some(close) => rest[..close]
                    .split_whitespace()
                    .filter_map(|n| n.parse().ok())
                    .collect(),
                None => Vec::new(),
            }
        };
        // Newer generators: (transform (translate x y) (rotate r)); legacy: (at x y [r]).
        let (at, rot) = if let Some(p) = block.find("(translate ") {
            let pair = parse_nums(&block[p + 11..]);
            let rot = block
                .find("(rotate ")
                .map(|rp| parse_nums(&block[rp + 8..]))
                .and_then(|v| v.first().copied())
                .unwrap_or(0.0);
            (
                (pair.len() >= 2).then(|| (pair[0], pair[1])),
                rot,
            )
        } else if let Some(p) = block.find("(at ") {
            let nums = parse_nums(&block[p + 4..]);
            (
                (nums.len() >= 2).then(|| (nums[0], nums[1])),
                nums.get(2).copied().unwrap_or(0.0),
            )
        } else {
            (None, 0.0)
        };

        if let (false, Some((x_mm, y_mm))) = (uuid.is_empty(), at) {
            items.push(json!({
                "id": uuid,
                "lib": lib,
                "x": (x_mm * 1e6) as i64,
                "y": (y_mm * 1e6) as i64,
                "rot": rot,
            }));
        }
    }

    Ok(Json(json!({ "docId": doc.id, "seq": seq, "footprints": items })).into_response())
}

/// What a thread is pinned to, as the clients send it.
#[derive(Deserialize)]
pub struct AnchorRequest {
    /// "item" (a part, a track … by uuid), "net", or "document" for a thread about the document as a whole.
    pub kind: String,
    /// The item's uuid, or the net's name; none for "document".
    #[serde(default)]
    pub id: String,
    /// What a person calls it: "R1", "GND".
    #[serde(default)]
    pub label: String,
    /// For a net: the uuid of the item the thread was started on.
    pub item: Option<String>,
}

impl AnchorRequest {
    fn checked(self) -> AppResult<persist::CommentAnchor> {
        let id = self.id.trim().to_string();
        let label = self.label.trim().to_string();
        let item = self.item.map(|s| s.trim().to_string()).filter(|s| !s.is_empty());
        if self.kind == "document" {
            return Ok(persist::CommentAnchor { kind: self.kind, ..Default::default() });
        }
        if self.kind != "item" && self.kind != "net" {
            return Err(AppError::BadRequest("anchor kind must be item, net or document".into()));
        }
        if id.is_empty() || id.len() > 300 || label.len() > 300 || item.as_ref().is_some_and(|s| s.len() > 100) {
            return Err(AppError::BadRequest("bad anchor".into()));
        }
        Ok(persist::CommentAnchor { kind: self.kind, id, label, item })
    }
}

#[derive(Deserialize)]
pub struct NewCommentRequest {
    pub body: String,
    #[serde(default)]
    pub x: i64,
    #[serde(default)]
    pub y: i64,
    #[serde(rename = "parentId")]
    pub parent_id: Option<i64>,
    /// The part or net a new thread is about; replies have none.
    pub anchor: Option<AnchorRequest>,
    /// Make the new thread a task (Altium's Tasks): an assignee, a state, a due date.
    pub task: Option<TaskRequest>,
}

/// A comment task: `assignee` is a login with access to the project ("" or null leaves it unassigned), `state` is
/// todo, in_progress or done, `due` an ISO date (YYYY-MM-DD, "" for none).
#[derive(Deserialize, Default, Clone)]
pub struct TaskRequest {
    pub assignee: Option<String>,
    pub state: Option<String>,
    pub due: Option<String>,
}

/// A checked task: the assignee's user id, the state, and the due date.
async fn checked_task(
    state: &AppState,
    project_id: Uuid,
    t: &TaskRequest,
    was: Option<&persist::Comment>,
) -> Result<(Option<i64>, String, Option<chrono::NaiveDate>), AppError> {
    let task_state = match t.state.as_deref() {
        None => was.and_then(|c| c.task_state.clone()).unwrap_or_else(|| "todo".into()),
        Some(s @ ("todo" | "in_progress" | "done")) => s.to_string(),
        Some(_) => return Err(AppError::BadRequest("a task's state is todo, in_progress or done".into())),
    };
    let assignee = match t.assignee.as_deref().map(str::trim) {
        None => was.and_then(|c| c.assignee_id),
        Some("") => None,
        Some(login) => {
            let user = persist::find_user_by_login(&state.pool, login.trim_start_matches('@')).await?
                .ok_or_else(|| AppError::BadRequest(format!("there is no user {login}")))?;
            // the assignee must be able to answer: comment on the project, not only view it
            if !access::resolve_for(&state.pool, Some(user.id), &[], project_id).await?.is_some_and(|a| a.can_comment()) {
                return Err(AppError::BadRequest(format!("{login} cannot comment on this project; share it with them first")));
            }
            Some(user.id)
        }
    };
    let due = match t.due.as_deref().map(str::trim) {
        None => was.and_then(|c| c.due_on),
        Some("") => None,
        Some(d) => Some(chrono::NaiveDate::parse_from_str(d, "%Y-%m-%d")
            .map_err(|_| AppError::BadRequest("a task's due date is YYYY-MM-DD".into()))?),
    };
    Ok((assignee, task_state, due))
}

#[derive(Deserialize)]
pub struct UpdateCommentRequest {
    pub resolved: Option<bool>,
    /// New text (the author only).
    pub body: Option<String>,
    /// Move the thread's pin: a new position, and optionally a new anchor.
    pub x: Option<i64>,
    pub y: Option<i64>,
    pub anchor: Option<AnchorRequest>,
    /// true drops the anchor, leaving the thread pinned to its position.
    #[serde(default)]
    pub unpin: bool,
    /// Make the thread a task, or change its assignee, state or due date.
    pub task: Option<TaskRequest>,
    /// true makes a task a plain comment again.
    #[serde(default, rename = "clearTask")]
    pub clear_task: bool,
}

/// Where a thread is: on a document of a project, or (no document) about the project as a whole.
struct CommentPlace {
    project_id: Uuid,
    doc: Option<persist::Document>,
}

impl CommentPlace {
    async fn on_doc(state: &AppState, doc_id: Uuid) -> Result<Self, AppError> {
        let doc = persist::get_document(&state.pool, doc_id).await?.ok_or(AppError::NotFound)?;
        Ok(Self { project_id: doc.project_id, doc: Some(doc) })
    }

    async fn on_project(state: &AppState, project_id: Uuid) -> Result<Self, AppError> {
        persist::get_project(&state.pool, project_id).await?.ok_or(AppError::NotFound)?;
        Ok(Self { project_id, doc: None })
    }

    async fn of(state: &AppState, comment: &persist::Comment) -> Result<Self, AppError> {
        match (comment.doc_id, comment.project_id) {
            (Some(doc_id), _) => Self::on_doc(state, doc_id).await,
            (None, Some(project_id)) => Self::on_project(state, project_id).await,
            (None, None) => Err(AppError::NotFound), // the table's own check rules this out
        }
    }
}

/// Tell everyone who can see it that a comment changed.
///
/// A thread pinned to a place is news on its document (`comment`), as it always was.  One about the whole document
/// or the whole project has no place: it goes to every open document of the project as `project_comment`, a message
/// of its own, because a client that knows only `comment` would draw a pin for it at the corner of the page.
async fn announce_comment(state: &AppState, project_id: Uuid, doc_id: Option<Uuid>, unpinned: bool, payload: serde_json::Value) {
    use crate::doc_actor::DocMsg;
    if let (Some(doc_id), false) = (doc_id, unpinned) {
        state.doc_event(doc_id, DocMsg::Comment { payload }).await;
        return;
    }
    // the comment is stored: news that cannot be sent is not a failed request
    let Ok(docs) = persist::project_documents(&state.pool, project_id).await else { return };
    for d in docs {
        let payload = json!({ "type": "project_comment", "docId": d.id, "projectId": project_id, "comment": payload });
        state.doc_event(d.id, DocMsg::Notice { payload }).await;
    }
}

/// Comment access (access.rs): anyone who can see the project reads its comments;
/// writing one (a new thread, a reply, resolving) takes the commenter role or more,
/// and an account to write it as.
async fn comment_access(
    state: &AppState,
    viewer: &Viewer,
    project_id: Uuid,
    write: bool,
) -> Result<Option<persist::User>, AppError> {
    let access = access::resolve(&state.pool, viewer, project_id).await?.ok_or(AppError::Forbidden)?;

    if write && !access.can_comment() {
        return Err(if viewer.user.is_none() {
            AppError::Unauthorized
        } else {
            AppError::Api(
                StatusCode::FORBIDDEN,
                "comment_denied",
                "You can view this project but not comment on it.".into(),
            )
        });
    }

    Ok(viewer.user.clone())
}

#[derive(Deserialize)]
pub struct CommentsQuery {
    /// Also the threads about the document as a whole (`anchor.kind` "document").  They have no place on it, and the
    /// released desktop apps draw a pin for every thread they are given, so a client has to ask for them.
    #[serde(default)]
    pub all: bool,
}

/// GET /api/docs/{id}/comments: the threads pinned on the document; `?all=true` those about all of it as well.
pub async fn list_comments(
    State(state): State<AppState>,
    viewer: Viewer,
    Path(doc_id): Path<Uuid>,
    Query(q): Query<CommentsQuery>,
) -> AppResult<Response> {
    let place = CommentPlace::on_doc(&state, doc_id).await?;
    comment_access(&state, &viewer, place.project_id, false).await?;

    let comments: Vec<_> = persist::list_comments(&state.pool, doc_id, q.all)
        .await?
        .iter()
        .map(persist::Comment::to_json)
        .collect();

    Ok(Json(json!({ "comments": comments })).into_response())
}

/// Every thread of a project: those about the project as a whole (`docId` null), and those of every document.
pub async fn list_project_comments(
    State(state): State<AppState>,
    viewer: Viewer,
    Path(project_id): Path<Uuid>,
) -> AppResult<Response> {
    // The same rule as one document's comments: whoever can see the project reads them.
    persist::get_project(&state.pool, project_id).await?.ok_or(AppError::NotFound)?;
    access::resolve(&state.pool, &viewer, project_id).await?.ok_or(AppError::Forbidden)?;
    let docs = persist::project_documents(&state.pool, project_id).await?;

    let comments: Vec<_> = persist::list_project_comments(&state.pool, project_id)
        .await?
        .iter()
        .map(persist::Comment::to_json)
        .collect();
    let docs: Vec<_> = docs
        .iter()
        .map(|d| json!({ "docId": d.id, "path": d.path, "docType": d.doc_type }))
        .collect();

    Ok(Json(json!({ "comments": comments, "docs": docs })).into_response())
}

/// POST /api/docs/{id}/comments: a new thread on a document, or a reply to one of its threads.
pub async fn create_comment(
    State(state): State<AppState>,
    viewer: Viewer,
    Path(doc_id): Path<Uuid>,
    LenientJson(req): LenientJson<NewCommentRequest>,
) -> AppResult<Response> {
    let place = CommentPlace::on_doc(&state, doc_id).await?;
    let user = comment_access(&state, &viewer, place.project_id, true).await?.ok_or(AppError::Forbidden)?;

    // A reply inherits its thread; it must reference a root on the same doc.
    if let Some(parent_id) = req.parent_id {
        let parent =
            persist::get_comment(&state.pool, parent_id).await?.ok_or(AppError::NotFound)?;

        if parent.doc_id != Some(doc_id) || parent.parent_id.is_some() {
            return Err(AppError::BadRequest("parentId must be a root comment here".into()));
        }
    }

    add_comment(&state, place, user, req).await
}

/// POST /api/projects/{id}/comments: a new thread about the project as a whole, pinned to nothing; or a reply to any
/// thread of the project, which goes where its thread is.
pub async fn create_project_comment(
    State(state): State<AppState>,
    viewer: Viewer,
    Path(project_id): Path<Uuid>,
    LenientJson(req): LenientJson<NewCommentRequest>,
) -> AppResult<Response> {
    let mut place = CommentPlace::on_project(&state, project_id).await?;
    let user = comment_access(&state, &viewer, project_id, true).await?.ok_or(AppError::Forbidden)?;

    if let Some(parent_id) = req.parent_id {
        let parent = persist::get_comment(&state.pool, parent_id).await?.ok_or(AppError::NotFound)?;
        place = CommentPlace::of(&state, &parent).await?;
        if place.project_id != project_id {
            return Err(AppError::NotFound);
        }
        if parent.parent_id.is_some() {
            return Err(AppError::BadRequest("parentId must be a thread's first comment".into()));
        }
    } else if req.anchor.is_some() || req.x != 0 || req.y != 0 {
        return Err(AppError::BadRequest("a comment about the project is pinned to nothing; post it on the document it is about to pin it".into()));
    }

    add_comment(&state, place, user, req).await
}

/// Write a comment at a place the caller has checked, and tell everyone.
async fn add_comment(
    state: &AppState,
    place: CommentPlace,
    user: persist::User,
    req: NewCommentRequest,
) -> AppResult<Response> {
    let CommentPlace { project_id, doc } = place;

    let body = req.body.trim();

    if body.is_empty() || body.len() > 4000 {
        return Err(AppError::BadRequest("comment must be 1-4000 characters".into()));
    }

    // Only a thread's root is pinned to something.
    let anchor = match (req.anchor, req.parent_id) {
        (Some(a), None) => Some(a.checked()?),
        _ => None,
    };
    // about the whole document: no place on it
    let (x, y) = if anchor.as_ref().is_some_and(|a| a.kind == "document") { (0, 0) } else { (req.x, req.y) };

    let task = match (&req.task, req.parent_id) {
        (Some(t), None) => Some(checked_task(state, project_id, t, None).await?),
        (Some(_), Some(_)) => return Err(AppError::BadRequest("only a thread's first comment can be a task".into())),
        _ => None,
    };

    let doc_id = doc.as_ref().map(|d| d.id);
    let mut comment = persist::insert_comment(&state.pool, project_id, doc_id, req.parent_id, user.id, x, y, body,
                                              anchor.as_ref())
        .await?;
    if let Some((assignee, task_state, due)) = task {
        persist::set_comment_task(&state.pool, comment.id, assignee, Some(&task_state), due).await?;
        comment = persist::get_comment(&state.pool, comment.id).await?.ok_or(AppError::NotFound)?;
    }

    let unpinned = persist::comment_is_unpinned(&state.pool, &comment).await?;
    announce_comment(state, project_id, doc_id, unpinned, json!({ "action": "added", "comment": comment.to_json() })).await;
    if let Some(team) = crate::teams::team_of_project(&state.pool, project_id).await? {
        crate::teams::audit(&state.pool, team, Some(user.id), "comment.create", &comment.id.to_string(),
            json!({ "project": project_id, "doc": doc_id, "path": doc.as_ref().map(|d| &d.path), "reply": req.parent_id.is_some(), "body": body.chars().take(500).collect::<String>() })).await;
    }

    Ok(Json(comment.to_json()).into_response())
}

pub async fn update_comment(
    State(state): State<AppState>,
    viewer: Viewer,
    Path(id): Path<i64>,
    LenientJson(req): LenientJson<UpdateCommentRequest>,
) -> AppResult<Response> {
    let comment = persist::get_comment(&state.pool, id).await?.ok_or(AppError::NotFound)?;
    let project_id = CommentPlace::of(&state, &comment).await?.project_id;
    let user = comment_access(&state, &viewer, project_id, true).await?.ok_or(AppError::Forbidden)?;
    let unpinned = persist::comment_is_unpinned(&state.pool, &comment).await?;

    let mut any = false;

    // Anyone who can comment may make a thread a task, assign it, or move it along (Altium's Tasks).
    if req.task.is_some() || req.clear_task {
        if comment.parent_id.is_some() {
            return Err(AppError::BadRequest("only a thread's first comment can be a task".into()));
        }
        match &req.task {
            Some(t) if !req.clear_task => {
                let (assignee, task_state, due) = checked_task(&state, project_id, t, Some(&comment)).await?;
                persist::set_comment_task(&state.pool, id, assignee, Some(&task_state), due).await?;
            }
            _ => { persist::set_comment_task(&state.pool, id, None, None, None).await?; }
        }
        any = true;
    }

    // Anyone who can comment may resolve/unresolve (the Figma model).
    if let Some(resolved) = req.resolved {
        persist::set_comment_resolved(&state.pool, id, resolved).await?;
        any = true;
    }

    // The text belongs to its author.
    if let Some(body) = &req.body {
        if comment.author_id != user.id {
            return Err(AppError::Forbidden);
        }
        let body = body.trim();
        if body.is_empty() || body.len() > 4000 {
            return Err(AppError::BadRequest("comment must be 1-4000 characters".into()));
        }
        persist::update_comment_body(&state.pool, id, body).await?;
        any = true;
    }

    // Anyone who can comment may move a thread's pin (to another part, a net, or a bare spot).
    if req.anchor.is_some() || req.unpin || req.x.is_some() || req.y.is_some() {
        if comment.parent_id.is_some() {
            return Err(AppError::BadRequest("only a thread's first comment is pinned".into()));
        }
        // a pinned thread stays pinned and an unpinned one unpinned: clients keep the two apart
        if unpinned || req.anchor.as_ref().is_some_and(|a| a.kind == "document") {
            return Err(AppError::BadRequest(
                "a thread about the whole project or document has no pin to move; start a new one at the place".into(),
            ));
        }
        let anchor = match req.anchor {
            Some(a) => Some(a.checked()?),
            None if req.unpin => None,
            None => comment.anchor_kind.clone().map(|kind| persist::CommentAnchor {
                kind,
                id: comment.anchor_id.clone().unwrap_or_default(),
                label: comment.anchor_label.clone().unwrap_or_default(),
                item: comment.anchor_item.clone(),
            }),
        };
        persist::set_comment_anchor(&state.pool, id, req.x.unwrap_or(comment.x_nm),
                                    req.y.unwrap_or(comment.y_nm), anchor.as_ref())
            .await?;
        any = true;
    }

    if !any {
        return Err(AppError::BadRequest("nothing to update".into()));
    }

    let updated = persist::get_comment(&state.pool, id).await?.ok_or(AppError::NotFound)?;

    announce_comment(&state, project_id, updated.doc_id, unpinned, json!({ "action": "updated", "comment": updated.to_json() })).await;

    Ok(Json(updated.to_json()).into_response())
}

pub async fn delete_comment(
    State(state): State<AppState>,
    viewer: Viewer,
    Path(id): Path<i64>,
) -> AppResult<Response> {
    let comment = persist::get_comment(&state.pool, id).await?.ok_or(AppError::NotFound)?;
    // Taking a comment back needs no right to write new ones: its author may, whatever
    // their role is now, and so may the owner.
    let project_id = CommentPlace::of(&state, &comment).await?.project_id;
    let user = comment_access(&state, &viewer, project_id, false).await?.ok_or(AppError::Forbidden)?;
    let owner_id =
        persist::get_project(&state.pool, project_id).await?.map(|p| p.owner_id);

    if comment.author_id != user.id && owner_id != Some(user.id) {
        return Err(AppError::Forbidden);
    }

    // asked before it is gone: a reply is where its thread is
    let unpinned = persist::comment_is_unpinned(&state.pool, &comment).await?;
    persist::delete_comment(&state.pool, id).await?;

    announce_comment(&state, project_id, comment.doc_id, unpinned,
                     json!({ "action": "deleted", "comment": { "id": id, "docId": comment.doc_id, "projectId": comment.project_id } }))
        .await;

    Ok(Json(json!({ "ok": true })).into_response())
}

#[derive(Deserialize)]
pub struct PreviewQuery {
    pub fit: Option<bool>,
}

#[derive(Deserialize)]
pub struct DeleteQuery {
    #[serde(default)]
    pub permanent: bool,
}

/// Owner deletes the whole project.  By default it goes to the Trash, where it
/// can be restored for 30 days; `?permanent=true` destroys it at once.  Either
/// way it is gone for every collaborator immediately.  Live doc actors are not
/// kicked — their next durable write fails and clients surface the error; the
/// actors reap themselves once idle.
pub async fn delete_project(
    State(state): State<AppState>,
    AuthUser(user): AuthUser,
    Path(id): Path<Uuid>,
    Query(q): Query<DeleteQuery>,
) -> AppResult<Response> {
    match persist::get_project(&state.pool, id).await? {
        Some(project) => {
            if project.owner_id != user.id {
                return Err(AppError::Forbidden);
            }
            if let Some(team) = crate::teams::team_of_project(&state.pool, id).await? {
                crate::teams::audit(&state.pool, team, Some(user.id), "project.delete", &id.to_string(),
                    json!({ "project": id, "name": project.name, "permanent": q.permanent })).await;
            }
            if q.permanent {
                persist::delete_project(&state.pool, id).await?;
            } else {
                persist::trash_project(&state.pool, id).await?;
            }
        }
        // Already in the Trash: only a permanent delete has anything left to do.
        None => {
            if !q.permanent || !persist::purge_trashed_project(&state.pool, id, user.id).await? {
                return Err(AppError::NotFound);
            }
        }
    }
    // Only now: a socket that looked its role up before the change landed would
    // otherwise keep the old one (ws.rs).
    state.access_changed();
    Ok(Json(json!({ "ok": true, "trashed": !q.permanent })).into_response())
}

/// GET /api/trash: the caller's deleted projects that can still be restored.
pub async fn list_trash(
    State(state): State<AppState>,
    AuthUser(user): AuthUser,
) -> AppResult<Response> {
    let projects: Vec<_> = persist::list_trash(&state.pool, user.id)
        .await?
        .into_iter()
        .map(|p| {
            json!({
                "projectId": p.id, "name": p.name, "docCount": p.doc_count,
                "deletedAt": p.deleted_at.to_rfc3339(),
                "purgeAt": (p.deleted_at + chrono::Duration::days(30)).to_rfc3339(),
            })
        })
        .collect();
    Ok(Json(json!({ "projects": projects })).into_response())
}

/// POST /api/projects/{id}/undelete: take a project back out of the Trash.
pub async fn undelete_project(
    State(state): State<AppState>,
    AuthUser(user): AuthUser,
    Path(id): Path<Uuid>,
) -> AppResult<Response> {
    if persist::restore_project(&state.pool, id, user.id).await? {
        Ok(Json(json!({ "ok": true })).into_response())
    } else {
        Err(AppError::NotFound)
    }
}

/// PUT / DELETE /api/projects/{id}/star: pin a project to the top of the
/// caller's own list.  Stars are per user and need access to the project.
pub async fn star_project(
    State(state): State<AppState>,
    AuthUser(user): AuthUser,
    Path(id): Path<Uuid>,
) -> AppResult<Response> {
    persist::get_project(&state.pool, id).await?.ok_or(AppError::NotFound)?;
    persist::effective_role(&state.pool, user.id, id).await?.ok_or(AppError::Forbidden)?;
    persist::set_star(&state.pool, user.id, id, true).await?;
    Ok(Json(json!({ "ok": true, "starred": true })).into_response())
}

pub async fn unstar_project(
    State(state): State<AppState>,
    AuthUser(user): AuthUser,
    Path(id): Path<Uuid>,
) -> AppResult<Response> {
    persist::set_star(&state.pool, user.id, id, false).await?;
    Ok(Json(json!({ "ok": true, "starred": false })).into_response())
}

#[derive(Deserialize)]
pub struct TransferRequest {
    #[serde(rename = "userId")]
    pub user_id: i64,
}

/// POST /api/projects/{id}/transfer: the owner hands the project to a member
/// and stays on as an editor.
pub async fn transfer_project(
    State(state): State<AppState>,
    AuthUser(user): AuthUser,
    Path(id): Path<Uuid>,
    LenientJson(req): LenientJson<TransferRequest>,
) -> AppResult<Response> {
    let project = persist::get_project(&state.pool, id).await?.ok_or(AppError::NotFound)?;
    if project.owner_id != user.id {
        return Err(AppError::Forbidden);
    }
    if req.user_id == user.id {
        return Err(AppError::BadRequest("you already own this project".into()));
    }
    if persist::transfer_ownership(&state.pool, id, user.id, req.user_id).await? {
        state.access_changed();
        Ok(Json(json!({ "ok": true })).into_response())
    } else {
        Err(AppError::BadRequest("only someone who already has access can become the owner".into()))
    }
}

#[derive(Deserialize)]
pub struct BlankProjectRequest {
    pub name: String,
    /// "pcb": start with a KiCad project in its own folder.  "empty": an empty project (the project shell's).  Absent:
    /// as the creator's Mechanical CAD setting says (`blank_template`).
    #[serde(default)]
    pub template: Option<String>,
    /// "Private" ticked at creation; new projects are public otherwise.
    #[serde(default)]
    pub private: Option<bool>,
    #[serde(default)]
    pub public: Option<bool>,
}

/// A name that is safe as the stem of the project's files.
pub(crate) fn file_stem_for(name: &str) -> String {
    let stem: String = name
        .chars()
        .map(|c| if c.is_alphanumeric() || matches!(c, '-' | '_' | '.' | ' ') { c } else { '_' })
        .collect();
    let stem: String = stem.trim().trim_matches('.').replace(' ', "_").replace("..", "_").chars().take(64).collect();
    let stem = stem.trim_end_matches('.');
    if stem.is_empty() {
        "untitled".into()
    } else if crate::shell::valid_pcb_name(stem) {
        stem.into()
    } else {
        // A project title may be a reserved directory or device name. Keep its
        // display name and give the new folder and files a portable spelling.
        format!("_{}_", stem.chars().take(62).collect::<String>())
    }
}

/// The three files of a new, empty KiCad project named `stem`, as KiCad's project manager writes them for
/// File > New Project (KICAD_MANAGER_FRAME::CreateNewProject), in the KiCad 9 file format so every client can open
/// them; an editor upgrades the format only when content needs it.  The names have no folder.
pub(crate) fn pcb_stub_files(stem: &str) -> Vec<(String, Vec<u8>)> {
    let pro = serde_json::to_vec_pretty(&json!({
        // vias 0.4 / 0.25 mm by default (the person's choice), with the board minimums that let them pass
        "board": { "design_settings": { "defaults": {}, "diff_pair_dimensions": [], "drc_exclusions": [],
                                         "rules": { "min_via_diameter": 0.4, "min_through_hole_diameter": 0.25, "min_via_annular_width": 0.075 },
                                         "track_widths": [], "via_dimensions": [] } },
        "boards": [],
        "libraries": { "pinned_footprint_libs": [], "pinned_symbol_libs": [] },
        "meta": { "filename": format!("{stem}.kicad_pro"), "version": 1 },
        "net_settings": { "classes": [{ "name": "Default", "bus_width": 12, "clearance": 0.2, "diff_pair_gap": 0.25, "diff_pair_via_gap": 0.25,
            "diff_pair_width": 0.2, "line_style": 0, "microvia_diameter": 0.3, "microvia_drill": 0.1, "pcb_color": "rgba(0, 0, 0, 0.000)",
            "schematic_color": "rgba(0, 0, 0, 0.000)", "track_width": 0.2, "via_diameter": 0.4, "via_drill": 0.25, "wire_width": 6 }], "meta": { "version": 0 } },
        "pcbnew": { "page_layout_descr_file": "" },
        "sheets": [],
        "text_variables": {}
    }))
    .unwrap();
    // A document never loaded is written at the current format version (SEXPR_SCHEMATIC_FILE_VERSION,
    // SEXPR_BOARD_FILE_VERSION) with this KiCad's GetMajorMinorVersion() as generator_version.
    let generator_version = crate::projectlibs::kicad_generator_version();
    let sch = format!(
        "(kicad_sch\n\t(version {})\n\t(generator \"eeschema\")\n\t(generator_version \"{}\")\n\t(uuid \"{}\")\n\t(paper \"A4\")\n\t(lib_symbols)\n\t(sheet_instances\n\t\t(path \"/\"\n\t\t\t(page \"1\")\n\t\t)\n\t)\n\t(embedded_fonts no)\n)\n",
        crate::projectlibs::kicad_format_version("SEXPR_SCHEMATIC_FILE_VERSION"),
        generator_version,
        Uuid::new_v4()
    );
    // The header KiCad writes for a new board: without the layer table there is no copper to route on.
    let pcb_head = format!(
        "(kicad_pcb\n\t(version {})\n\t(generator \"pcbnew\")\n\t(generator_version \"{}\")\n",
        crate::projectlibs::kicad_format_version("SEXPR_BOARD_FILE_VERSION"),
        generator_version
    );
    let pcb = concat!(
        "\t(general\n\t\t(thickness 1.6)\n\t\t(legacy_teardrops no)\n\t)\n\t(paper \"A4\")\n\t(layers\n",
        "\t\t(0 \"F.Cu\" signal)\n\t\t(2 \"B.Cu\" signal)\n\t\t(9 \"F.Adhes\" user \"F.Adhesive\")\n\t\t(11 \"B.Adhes\" user \"B.Adhesive\")\n",
        "\t\t(13 \"F.Paste\" user)\n\t\t(15 \"B.Paste\" user)\n\t\t(5 \"F.SilkS\" user \"F.Silkscreen\")\n\t\t(7 \"B.SilkS\" user \"B.Silkscreen\")\n",
        "\t\t(1 \"F.Mask\" user)\n\t\t(3 \"B.Mask\" user)\n\t\t(17 \"Dwgs.User\" user \"User.Drawings\")\n\t\t(19 \"Cmts.User\" user \"User.Comments\")\n",
        "\t\t(21 \"Eco1.User\" user \"User.Eco1\")\n\t\t(23 \"Eco2.User\" user \"User.Eco2\")\n\t\t(25 \"Edge.Cuts\" user)\n\t\t(27 \"Margin\" user)\n",
        "\t\t(31 \"F.CrtYd\" user \"F.Courtyard\")\n\t\t(29 \"B.CrtYd\" user \"B.Courtyard\")\n\t\t(35 \"F.Fab\" user)\n\t\t(33 \"B.Fab\" user)\n\t)\n",
        "\t(setup\n\t\t(pad_to_mask_clearance 0)\n\t\t(allow_soldermask_bridges_in_footprints no)\n\t\t(tenting front back)\n\t)\n",
        "\t(embedded_fonts no)\n)\n"
    );

    vec![
        (format!("{stem}.kicad_pro"), pro),
        (format!("{stem}.kicad_sch"), sch.into_bytes()),
        (format!("{stem}.kicad_pcb"), format!("{pcb_head}{pcb}").into_bytes()),
    ]
}

/// Which template a blank project with none named starts from.  The project shell (a Home tab, several PCBs, part
/// studios and assemblies) comes with Mechanical CAD (web/shared/cad.ts): a person who has it on gets an empty
/// project, which opens on its Home tab. The PCB editor starts with one PCB in its own folder.
pub(crate) fn blank_template(cad: bool) -> &'static str {
    if cad { "empty" } else { "pcb" }
}

/// A project starts with its first PCB alongside any later ones. Keep the
/// filenames inside the KiCad files relative to the PCB's own directory.
fn first_pcb_files(name: &str) -> Vec<(String, Vec<u8>)> {
    let stem = file_stem_for(name);
    pcb_stub_files(&stem).into_iter().map(|(file, data)| (format!("{stem}/{file}"), data)).collect()
}

/// POST /api/projects/blank {name, template?}: start a project online.  `template: "pcb"` is a KiCad project in
/// its own folder (a project file, a schematic and a board), which is also what an assistant's `create_project` asks
/// for.  `template: "empty"` is an empty project that opens on its Home tab, where a PCB, a part studio or an
/// assembly is one click (web/platform/projecthome); its one document is the project's own (`project.jproj`,
/// shell.rs): the order of the tabs, the folders, and the room everybody in the project meets in.  With no
/// template, the creator's Mechanical CAD setting chooses (`blank_template`).
pub async fn create_blank_project(
    State(state): State<AppState>,
    AuthUser(user): AuthUser,
    LenientJson(req): LenientJson<BlankProjectRequest>,
) -> AppResult<Response> {
    let name = req.name.trim();
    if name.is_empty() {
        return Err(AppError::BadRequest("give the project a name".into()));
    }
    checked_name(name)?;
    let template = match req.template.as_deref() {
        None | Some("") => blank_template(persist::cad_enabled(&state.pool, user.id).await?),
        Some(other) => other,
    };
    let files = match template {
        "empty" => vec![(crate::shell::SHELL_PATH.to_string(), crate::shell::SHELL_TEXT.as_bytes().to_vec())],
        "pcb" => first_pcb_files(name),
        other => return Err(AppError::BadRequest(format!("unknown template: {other}"))),
    };
    let project = persist::create_project(&state.pool, user.id, name, persist::public_unless_private(req.private, req.public)).await?;
    let mut docs = Vec::new();
    for (path, content) in files {
        let doc = persist::create_document(&state.pool, project.id, &path, doc_type_for(&path)).await?;
        persist::insert_snapshot(&state.pool, doc.id, 0, &content, None, Some(user.id)).await?;
        docs.push(json!({ "docId": doc.id, "path": doc.path, "docType": doc.doc_type }));
    }
    Ok(Json(json!({ "projectId": project.id, "name": project.name, "docs": docs })).into_response())
}

pub async fn get_project(
    State(state): State<AppState>,
    AuthUser(user): AuthUser,
    Path(id): Path<Uuid>,
) -> AppResult<Response> {
    let project = persist::get_project(&state.pool, id).await?.ok_or(AppError::NotFound)?;
    let access = access::require(&state.pool, &Viewer::user(&user), id).await?;
    let docs = persist::project_documents(&state.pool, id).await?;
    let docs: Vec<_> = docs
        .iter()
        .map(|d| json!({ "docId": d.id, "path": d.path, "docType": d.doc_type }))
        .collect();
    Ok(Json(json!({
        "projectId": project.id, "name": project.name, "ownerId": project.owner_id,
        "role": access.role_str(), "docs": docs,
        "can": access.can_json(), "isOwner": access.owner,
        "permissions": access.settings.to_json(),
    }))
    .into_response())
}

/// The folders an archived project sits in when it reaches `up` levels above itself:
/// the last `up` folders of its place in the repository, else its own name.
pub(crate) fn archive_home(subdir: &str, project: &str, up: usize) -> Vec<String> {
    let clean = |s: &str| -> String {
        let t: String = s.chars().map(|c| if c.is_alphanumeric() || "-_. ".contains(c) { c } else { '_' }).collect();
        let t = t.trim().trim_matches('.').to_string();
        if t.is_empty() { "project".into() } else { t }
    };
    let mut home: Vec<String> = subdir.split('/').filter(|s| !s.is_empty()).map(clean).collect();
    if home.is_empty() {
        home.push(clean(project));
    }
    while home.len() < up {
        home.insert(0, "shared".into());
    }
    home.split_off(home.len() - up)
}

/// Where a project path lands in an archive whose project folder is `home`.
pub(crate) fn archive_place(home: &[String], path: &str) -> String {
    let mut at: Vec<&str> = home.iter().map(String::as_str).collect();
    for seg in path.split('/') {
        match seg {
            "" | "." => {}
            ".." => {
                at.pop();
            }
            s => at.push(s),
        }
    }
    at.join("/")
}

pub async fn download_archive(
    State(state): State<AppState>,
    AuthUser(user): AuthUser,
    Path(id): Path<Uuid>,
) -> AppResult<Response> {
    let project = persist::get_project(&state.pool, id).await?.ok_or(AppError::NotFound)?;
    let access = access::require(&state.pool, &Viewer::user(&user), id).await?;
    if !access.can_copy() {
        return Err(AppError::Api(
            StatusCode::FORBIDDEN,
            "copy_disabled",
            "The owner of this project does not let viewers download it.".into(),
        ));
    }

    // the files as the design is now, not as the last desktop save left them
    crate::compact::fold_project(&state.pool, id).await;
    let docs = persist::project_documents(&state.pool, id).await?;
    let mut entries: Vec<(String, Vec<u8>)> = Vec::new();
    let mut manifest_docs = serde_json::Map::new();
    for d in &docs {
        if let Some((seq, content)) = persist::latest_snapshot(&state.pool, d.id).await? {
            manifest_docs.insert(
                d.path.clone(),
                json!({ "docId": d.id, "docType": d.doc_type, "snapshotSeq": seq }),
            );
            entries.push((d.path.clone(), content));
        }
    }
    let manifest = json!({
        "projectId": project.id,
        "name": project.name,
        "server": state.cfg.public_url,
        "docs": manifest_docs,
    });
    entries.push(("collab-manifest.json".into(), serde_json::to_vec_pretty(&manifest).unwrap()));
    // a project library the tables name and the project was uploaded without: written back from
    // the schematics' own copies of its symbols, as a file of the download only (not a document)
    let rebuilt = crate::projectlibs::rebuild_symbol_libraries(&entries);
    entries.extend(rebuilt);
    // A project that shares files from outside its folder (GitHub sync brings a library at
    // `../lib/…` along) is archived one level up: the project in a folder named as in its
    // repository, the shared files beside it, so every `${KIPRJMOD}/../…` reference works
    // where it is unpacked and nothing is ever written above that place.
    let up = entries.iter().map(|(p, _)| p.split('/').take_while(|s| *s == "..").count()).max().unwrap_or(0);
    if up > 0 {
        let subdir: Option<String> = sqlx::query_scalar("SELECT subdir FROM project_github WHERE project_id = $1")
            .bind(id)
            .fetch_optional(&state.pool)
            .await?;
        let home = archive_home(subdir.as_deref().unwrap_or(""), &project.name, up);
        for (name, _) in entries.iter_mut() {
            *name = archive_place(&home, name);
        }
    }

    let zip_bytes = tokio::task::spawn_blocking(move || -> Result<Vec<u8>, String> {
        let mut writer = zip::ZipWriter::new(Cursor::new(Vec::new()));
        let opts = SimpleFileOptions::default();
        for (name, content) in entries {
            writer.start_file(name, opts).map_err(|e| e.to_string())?;
            writer.write_all(&content).map_err(|e| e.to_string())?;
        }
        Ok(writer.finish().map_err(|e| e.to_string())?.into_inner())
    })
    .await
    .map_err(|e| anyhow::anyhow!("zip task failed: {e}"))?
    .map_err(|e| AppError::Other(anyhow::anyhow!(e)))?;

    Ok((
        [
            (header::CONTENT_TYPE, "application/zip".to_string()),
            (
                header::CONTENT_DISPOSITION,
                format!("attachment; filename=\"{}.zip\"", project.name.replace('"', "")),
            ),
        ],
        zip_bytes,
    )
        .into_response())
}

// ---------- Share links & invites ----------
//
// Who may do what here (access.rs): the owner manages everything.  When the project's
// "editors can share" setting is on, an editor may also invite people and make links,
// never above editor, and may take back the invites and links they made themselves.
// Changing or removing someone who is already in stays with the owner.

/// The caller's access, refused unless they may share the project.
fn policy_denied(msg: &str) -> AppError {
    AppError::Api(StatusCode::FORBIDDEN, "policy", msg.to_string())
}

async fn sharing_access(state: &AppState, user: &persist::User, id: Uuid) -> AppResult<access::Access> {
    let access = access::resolve(&state.pool, &Viewer::user(user), id).await?.ok_or(AppError::NotFound)?;
    if !access.can_share() {
        return Err(AppError::Forbidden);
    }
    Ok(access)
}

async fn owner_only(state: &AppState, user: &persist::User, id: Uuid) -> AppResult<persist::Project> {
    let project = persist::get_project(&state.pool, id).await?.ok_or(AppError::NotFound)?;
    // The owner, or an owner or admin of the team that owns it (teams.rs).
    if project.owner_id != user.id && !access::manages(&state.pool, user.id, id).await? {
        return Err(AppError::Forbidden);
    }
    Ok(project)
}

fn link_json(state: &AppState, l: &persist::ActiveLink, me: i64, is_owner: bool) -> serde_json::Value {
    json!({
        "token": l.token,
        "url": format!("{}/j/{}", state.cfg.site_url, l.token),
        "role": l.role,
        "label": l.label,
        "uses": l.uses,
        "createdBy": l.created_by_login,
        "canRevoke": is_owner || l.created_by == me,
        "createdAt": l.created_at.to_rfc3339(),
        "expiresAt": l.expires_at.map(|t| t.to_rfc3339()),
    })
}

#[derive(Deserialize)]
pub struct CreateLinkRequest {
    pub role: Option<String>,
    #[serde(rename = "expiresInDays")]
    pub expires_in_days: Option<i64>,
    pub label: Option<String>,
}

pub async fn create_link(
    State(state): State<AppState>,
    AuthUser(user): AuthUser,
    Path(id): Path<Uuid>,
    LenientJson(req): LenientJson<CreateLinkRequest>,
) -> AppResult<Response> {
    sharing_access(&state, &user, id).await?;
    if access::policies_of_project(&state.pool, id).await?.no_share_links {
        return Err(policy_denied("This project's team does not allow share links."));
    }
    let role = Role::checked(req.role.as_deref().unwrap_or("editor"))?;
    let expires_at = match req.expires_in_days {
        Some(d) if (1..=3650).contains(&d) => Some(
            chrono::Utc::now()
                .checked_add_signed(chrono::Duration::days(d))
                .ok_or_else(|| AppError::BadRequest("expiresInDays is out of range".into()))?,
        ),
        Some(_) => {
            return Err(AppError::BadRequest("expiresInDays must be between 1 and 3650".into()))
        }
        None => None,
    };
    let label = req.label.as_deref().map(str::trim).filter(|l| !l.is_empty());
    if label.is_some_and(|l| l.chars().count() > 80 || l.chars().any(char::is_control)) {
        return Err(AppError::BadRequest("label too long (80 characters max)".into()));
    }
    let token = auth::random_token();
    persist::create_share_link(&state.pool, &token, id, role.as_str(), user.id, expires_at, label).await?;
    Ok(Json(json!({
        "token": token,
        "url": format!("{}/j/{}", state.cfg.site_url, token),
        "role": role.as_str(),
        "label": label,
        "expiresAt": expires_at.map(|t| t.to_rfc3339()),
    }))
    .into_response())
}

pub async fn revoke_link(
    State(state): State<AppState>,
    AuthUser(user): AuthUser,
    Path(token): Path<String>,
) -> AppResult<Response> {
    if persist::revoke_share_link(&state.pool, &token, user.id).await? {
        // Someone looking through the link (not joined) loses the project now.
        state.access_changed();
        Ok(Json(json!({ "ok": true })).into_response())
    } else {
        Err(AppError::NotFound)
    }
}

/// Signed-in user claims a share link (web flow); KiCad claims via ws hello.
pub async fn claim_link(
    State(state): State<AppState>,
    AuthUser(user): AuthUser,
    Path(token): Path<String>,
) -> AppResult<Response> {
    let link = persist::get_valid_share_link(&state.pool, &token)
        .await?
        .ok_or(AppError::NotFound)?;
    // The owner opening their own link must not become a member of their own project.
    let project = persist::get_project(&state.pool, link.project_id).await?.ok_or(AppError::NotFound)?;
    if project.owner_id == user.id {
        return Ok(Json(json!({ "projectId": link.project_id, "role": "editor" })).into_response());
    }
    persist::claim_share_link(&state.pool, user.id, &link).await?;
    state.access_changed();
    let role = persist::effective_role(&state.pool, user.id, link.project_id)
        .await?
        .unwrap_or_else(|| link.role.clone());
    Ok(Json(json!({ "projectId": link.project_id, "role": role })).into_response())
}

/// POST /api/projects/{id}/join: someone who is looking at the project through a
/// share link they opened (not yet a member) joins it with that link's role.
pub async fn join_opened(
    State(state): State<AppState>,
    AuthUser(user): AuthUser,
    Viewer { links, .. }: Viewer,
    Path(id): Path<Uuid>,
) -> AppResult<Response> {
    let project = persist::get_project(&state.pool, id).await?.ok_or(AppError::NotFound)?;
    if project.owner_id != user.id {
        let link = access::best_opened_link(&state.pool, &links, id).await?.ok_or(AppError::NotFound)?;
        persist::claim_share_link(&state.pool, user.id, &link).await?;
        state.access_changed();
    }
    let role = persist::effective_role(&state.pool, user.id, id).await?.ok_or(AppError::NotFound)?;
    Ok(Json(json!({ "projectId": id, "role": role })).into_response())
}

/// Who has access.  Any member can read the list (so collaborators can see who
/// else is in the project); pending invites are shown to whoever may share.
pub async fn list_members(
    State(state): State<AppState>,
    AuthUser(user): AuthUser,
    Path(id): Path<Uuid>,
) -> AppResult<Response> {
    let project = persist::get_project(&state.pool, id).await?.ok_or(AppError::NotFound)?;
    let access = access::resolve(&state.pool, &Viewer::user(&user), id).await?;
    // A public project gives everyone a role, which is not membership.
    let Some(access) = access.filter(|a| a.member) else {
        return Err(AppError::Forbidden);
    };
    let rows = persist::list_members(&state.pool, id).await?;
    let owner = persist::get_user(&state.pool, project.owner_id).await?;
    let members: Vec<_> = rows
        .into_iter()
        .map(|m| json!({ "userId": m.id, "login": m.login, "avatarUrl": m.avatar_url, "role": m.role }))
        .collect();
    let pending: Vec<_> = if access.can_share() {
        persist::list_pending_invites(&state.pool, id)
            .await?
            .into_iter()
            .filter(|i| access.owner || i.4 == Some(user.id))
            .map(|(perm_id, login, email, role, _)| {
                json!({ "inviteId": perm_id, "login": login, "email": email, "role": role })
            })
            .collect()
    } else {
        Vec::new()
    };
    Ok(Json(json!({
        "ownerId": project.owner_id,
        "owner": owner.map(|o| json!({ "userId": o.id, "login": o.login, "avatarUrl": o.avatar_url })),
        "canManage": access.can_manage(),
        "canShare": access.can_share(),
        "myRole": access.role_str(),
        "permissions": access.settings.to_json(),
        "members": members, "pending": pending,
    }))
    .into_response())
}

#[derive(Deserialize)]
pub struct RoleRequest {
    pub role: String,
}

/// PATCH /api/projects/{id}/members/{userId}: the owner changes a member's role.
/// Like removal, it reaches a live socket within about a second.
pub async fn set_member_role(
    State(state): State<AppState>,
    AuthUser(user): AuthUser,
    Path((id, member_id)): Path<(Uuid, i64)>,
    LenientJson(req): LenientJson<RoleRequest>,
) -> AppResult<Response> {
    owner_only(&state, &user, id).await?;
    let role = Role::checked(&req.role)?;
    if persist::set_member_role(&state.pool, id, member_id, role.as_str()).await? {
        state.access_changed();
        Ok(Json(json!({ "ok": true })).into_response())
    } else {
        Err(AppError::NotFound)
    }
}

/// PATCH /api/projects/{id}/invites/{inviteId}: change what a pending invite grants.
pub async fn set_invite_role(
    State(state): State<AppState>,
    AuthUser(user): AuthUser,
    Path((id, invite_id)): Path<(Uuid, i64)>,
    LenientJson(req): LenientJson<RoleRequest>,
) -> AppResult<Response> {
    let access = sharing_access(&state, &user, id).await?;
    let role = Role::checked(&req.role)?;
    let only_by = if access.owner { None } else { Some(user.id) };
    if persist::set_invite_role(&state.pool, id, invite_id, role.as_str(), only_by).await? {
        Ok(Json(json!({ "ok": true })).into_response())
    } else {
        Err(AppError::NotFound)
    }
}

/// GET /api/projects/{id}/links: the share links that still work, so whoever may
/// share can see what is out there and turn it off.
pub async fn list_links(
    State(state): State<AppState>,
    AuthUser(user): AuthUser,
    Path(id): Path<Uuid>,
) -> AppResult<Response> {
    let access = sharing_access(&state, &user, id).await?;
    let links: Vec<_> = persist::list_share_links(&state.pool, id)
        .await?
        .iter()
        // An editor who may share sees the links they made, not the owner's.
        .filter(|l| access.owner || l.created_by == user.id)
        .map(|l| link_json(&state, l, user.id, access.owner))
        .collect();
    Ok(Json(json!({ "links": links })).into_response())
}

pub async fn revoke_invite(
    State(state): State<AppState>,
    AuthUser(user): AuthUser,
    Path((id, invite_id)): Path<(Uuid, i64)>,
) -> AppResult<Response> {
    let access = sharing_access(&state, &user, id).await?;
    let only_by = if access.owner { None } else { Some(user.id) };
    if persist::delete_pending_invite(&state.pool, id, invite_id, only_by).await? {
        Ok(Json(json!({ "ok": true })).into_response())
    } else {
        Err(AppError::NotFound)
    }
}

pub async fn remove_member(
    State(state): State<AppState>,
    AuthUser(user): AuthUser,
    Path((id, member_id)): Path<(Uuid, i64)>,
) -> AppResult<Response> {
    owner_only(&state, &user, id).await?;
    if persist::remove_member(&state.pool, id, member_id).await? {
        // Live sockets look their role up again on their next message (ws.rs).
        state.access_changed();
        Ok(Json(json!({ "ok": true })).into_response())
    } else {
        Err(AppError::NotFound)
    }
}

/// POST /api/projects/{id}/leave: a member drops their own access.  The owner
/// cannot leave (delete the project instead).
pub async fn leave_project(
    State(state): State<AppState>,
    AuthUser(user): AuthUser,
    Path(id): Path<Uuid>,
) -> AppResult<Response> {
    let project = persist::get_project(&state.pool, id).await?.ok_or(AppError::NotFound)?;
    if project.owner_id == user.id {
        return Err(AppError::BadRequest(
            "the owner cannot leave a project; delete it instead".into(),
        ));
    }
    persist::remove_member(&state.pool, id, user.id).await?;
    state.access_changed();
    Ok(Json(json!({ "ok": true })).into_response())
}

#[derive(Deserialize)]
pub struct InviteRequest {
    pub login: Option<String>,
    pub email: Option<String>,
    pub role: Option<String>,
}

pub async fn invite(
    State(state): State<AppState>,
    AuthUser(user): AuthUser,
    Path(id): Path<Uuid>,
    LenientJson(req): LenientJson<InviteRequest>,
) -> AppResult<Response> {
    let project = persist::get_project(&state.pool, id).await?.ok_or(AppError::NotFound)?;
    sharing_access(&state, &user, id).await?;
    if req.login.is_none() && req.email.is_none() {
        return Err(AppError::BadRequest("provide login or email".into()));
    }
    let role = Role::checked(req.role.as_deref().unwrap_or("editor"))?;
    let role = role.as_str();

    // If the invitee already has an account, grant access immediately instead
    // of parking a pending row they would only pick up at next sign-in.
    let existing = match (&req.login, &req.email) {
        (Some(login), _) => persist::find_user_by_login(&state.pool, login).await?,
        (None, Some(email)) => persist::find_user_by_email(&state.pool, email).await?,
        (None, None) => None,
    };
    let policy = access::policies_of_project(&state.pool, id).await?;
    let email = existing.as_ref().and_then(|u| u.email.clone()).or_else(|| req.email.clone());
    if !policy.invite_ok(email.as_deref()) {
        return Err(policy_denied(&format!("This project's team invites only people with an email at {}.", policy.invite_domains.join(", "))));
    }

    if let Some(invitee) = existing {
        if invitee.id == project.owner_id {
            return Err(AppError::BadRequest("that user owns this project".into()));
        }
        // Never downgrades: only the owner lowers a role (set_member_role).
        persist::grant_role(&state.pool, id, invitee.id, role).await?;
        state.access_changed();
        let now = persist::effective_role(&state.pool, invitee.id, id).await?;
        return Ok(Json(json!({
            "ok": true, "status": "granted",
            "userId": invitee.id, "login": invitee.login,
            "role": now.unwrap_or_else(|| role.to_string()),
        }))
        .into_response());
    }

    persist::add_invite(&state.pool, id, req.login.as_deref(), req.email.as_deref(), role, user.id)
        .await?;
    Ok(Json(json!({ "ok": true, "status": "pending", "role": role })).into_response())
}

#[derive(Deserialize)]
pub struct PermissionsRequest {
    #[serde(rename = "publicRole")]
    pub public_role: Option<String>,
    #[serde(rename = "editorsCanShare")]
    pub editors_can_share: Option<bool>,
    #[serde(rename = "viewersCanCopy")]
    pub viewers_can_copy: Option<bool>,
    #[serde(rename = "linksRequireSignin")]
    pub links_require_signin: Option<bool>,
}

/// GET /api/projects/{id}/permissions: the project's permission settings and what
/// the caller may do, for anyone who can see the project.
pub async fn get_permissions(
    State(state): State<AppState>,
    viewer: Viewer,
    Path(id): Path<Uuid>,
) -> AppResult<Response> {
    let access = access::require(&state.pool, &viewer, id).await?;
    Ok(Json(json!({
        "role": access.role_str(), "isOwner": access.owner, "isMember": access.member,
        "can": access.can_json(), "permissions": access.settings.to_json(),
    }))
    .into_response())
}

/// PATCH /api/projects/{id}/permissions: the owner changes the permission settings.
pub async fn set_permissions(
    State(state): State<AppState>,
    AuthUser(user): AuthUser,
    Path(id): Path<Uuid>,
    LenientJson(req): LenientJson<PermissionsRequest>,
) -> AppResult<Response> {
    owner_only(&state, &user, id).await?;
    let public_role = match req.public_role.as_deref() {
        Some(r) => match Role::parse(r) {
            Some(r @ (Role::Viewer | Role::Commenter)) => Some(r.as_str()),
            _ => return Err(AppError::BadRequest("publicRole must be viewer or commenter".into())),
        },
        None => None,
    };
    if public_role.is_none()
        && req.editors_can_share.is_none()
        && req.viewers_can_copy.is_none()
        && req.links_require_signin.is_none()
    {
        return Err(AppError::BadRequest("nothing to update".into()));
    }
    persist::update_project_permissions(
        &state.pool,
        id,
        public_role,
        req.editors_can_share,
        req.viewers_can_copy,
        req.links_require_signin,
    )
    .await?;
    // Open sockets look their role up again: a visitor's may just have changed.
    state.access_changed();
    let access = access::require(&state.pool, &Viewer::user(&user), id).await?;
    Ok(Json(json!({ "ok": true, "permissions": access.settings.to_json() })).into_response())
}

// ---------- User search (share-dialog typeahead) ----------

#[derive(Deserialize)]
pub struct UserSearchQuery {
    pub q: String,
}

/// Prefix search over server accounts, topped up with GitHub user search when
/// OAuth credentials are configured — so the share dialog can find people who
/// have never signed in here, the way GitHub's collaborator picker does.
pub async fn search_users(
    State(state): State<AppState>,
    AuthUser(_user): AuthUser,
    Query(q): Query<UserSearchQuery>,
) -> AppResult<Response> {
    const MAX_RESULTS: usize = 8;

    let query = q.q.trim();
    if query.len() < 2 || query.len() > 64 {
        return Ok(Json(json!({ "users": [] })).into_response());
    }

    let mut out: Vec<serde_json::Value> = Vec::new();
    let mut seen: std::collections::HashSet<String> = std::collections::HashSet::new();

    for u in persist::search_users(&state.pool, query, MAX_RESULTS as i64).await? {
        seen.insert(u.login.to_lowercase());
        out.push(json!({
            "login": u.login, "name": u.name, "avatarUrl": u.avatar_url,
            "userId": u.id, "source": "server",
        }));
    }

    if out.len() < MAX_RESULTS {
        if let (Some(client_id), Some(client_secret)) =
            (&state.cfg.github_client_id, &state.cfg.github_client_secret)
        {
            if let Some(items) = github_user_search(query, client_id, client_secret).await {
                for item in items {
                    if out.len() >= MAX_RESULTS {
                        break;
                    }
                    if seen.insert(item.login.to_lowercase()) {
                        out.push(json!({
                            "login": item.login, "name": serde_json::Value::Null,
                            "avatarUrl": item.avatar_url, "userId": serde_json::Value::Null,
                            "source": "github",
                        }));
                    }
                }
            }
        }
    }

    Ok(Json(json!({ "users": out })).into_response())
}

#[derive(Deserialize)]
struct GithubSearchUser {
    login: String,
    avatar_url: Option<String>,
}

#[derive(Deserialize)]
struct GithubSearchResponse {
    #[serde(default)]
    items: Vec<GithubSearchUser>,
}

/// Best-effort: any failure (rate limit, timeout) just means fewer results.
async fn github_user_search(
    query: &str,
    client_id: &str,
    client_secret: &str,
) -> Option<Vec<GithubSearchUser>> {
    let http = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(5))
        .build()
        .ok()?;
    let resp = http
        .get("https://api.github.com/search/users")
        .query(&[("q", format!("{query} in:login")), ("per_page", "10".into())])
        // OAuth-app basic auth lifts the anonymous search rate limit.
        .basic_auth(client_id, Some(client_secret))
        .header(reqwest::header::USER_AGENT, "kicad-collab-server")
        .header(reqwest::header::ACCEPT, "application/vnd.github+json")
        .send()
        .await
        .ok()?;
    if !resp.status().is_success() {
        return None;
    }
    resp.json::<GithubSearchResponse>().await.ok().map(|r| r.items)
}

// ---------- Snapshots ----------

#[derive(Deserialize)]
pub struct SnapshotQuery {
    pub seq: i64,
    /// An explicit save (the Footprint Editor's Save): everyone with the project open is told,
    /// so their "modified" marks and library caches follow.  Freshness snapshots leave it out.
    #[serde(default)]
    pub saved: Option<bool>,
}

/// Latest snapshot bytes for one document (members only) — the receiver-side
/// download when a peer adds a new sheet file mid-session.
pub async fn doc_content(
    State(state): State<AppState>,
    viewer: Viewer,
    Path(doc_id): Path<Uuid>,
) -> AppResult<Response> {
    let doc = persist::get_document(&state.pool, doc_id).await?.ok_or(AppError::NotFound)?;
    // Readable by members, and by anyone for a public project (the web editor
    // draws the document itself, signed in or not).
    // A share link that was opened in this browser counts as well (access.rs).
    if access::resolve(&state.pool, &viewer, doc.project_id).await?.is_none() {
        return Err(if viewer.user.is_some() { AppError::Forbidden } else { AppError::Unauthorized });
    }

    let Some((seq, content)) = persist::latest_snapshot(&state.pool, doc_id).await? else {
        return Err(AppError::NotFound);
    };

    let mut response = (
        [(axum::http::header::CONTENT_TYPE, "application/octet-stream")],
        content,
    )
        .into_response();
    response.headers_mut().insert(
        axum::http::HeaderName::from_static("x-snapshot-seq"),
        axum::http::HeaderValue::from_str(&seq.to_string()).unwrap(),
    );
    // edits made since that snapshot are not in the text: the editor fetches them when this is ahead (web/domains/pcb/editor/doc.ts)
    let head = persist::head_seq(&state.pool, doc_id).await.unwrap_or(seq);
    response.headers_mut().insert(
        axum::http::HeaderName::from_static("x-head-seq"),
        axum::http::HeaderValue::from_str(&head.to_string()).unwrap(),
    );
    Ok(response)
}

#[derive(Deserialize)]
pub struct FirstDocQuery {
    /// The document a link names (`?doc=` on the editor's address), when it names one.
    pub doc: Option<Uuid>,
}

/// The text of the document a project opens on, so the page can ask for it at the same moment it
/// asks for the project (web/domains/pcb/editor/boot.ts) instead of after: the document a link names, else the
/// root schematic, else the board.  The choice is the editor's own (web/domains/pcb/editor/bootpick.ts), and the
/// editor checks `x-doc-id` against it, so a disagreement costs one request, never a wrong sheet.
pub async fn first_doc_content(
    State(state): State<AppState>,
    viewer: Viewer,
    Path(id): Path<Uuid>,
    Query(q): Query<FirstDocQuery>,
) -> AppResult<Response> {
    if access::resolve(&state.pool, &viewer, id).await?.is_none() {
        return Err(if viewer.user.is_some() { AppError::Forbidden } else { AppError::Unauthorized });
    }
    let docs = persist::project_documents(&state.pool, id).await?;
    let shown = |d: &&persist::Document| d.doc_type == "kicad_pcb" || d.doc_type == "kicad_sch";
    let doc = q.doc.and_then(|want| docs.iter().filter(shown).find(|d| d.id == want))
        .or_else(|| root_schematic(&docs))
        .or_else(|| docs.iter().filter(|d| d.doc_type == "kicad_pcb").min_by(|a, b| a.path.cmp(&b.path)))
        .ok_or(AppError::NotFound)?;
    let Some((seq, content)) = persist::latest_snapshot(&state.pool, doc.id).await? else {
        return Err(AppError::NotFound);
    };
    let mut response = ([(header::CONTENT_TYPE, "application/octet-stream")], content).into_response();
    let value = |s: String| axum::http::HeaderValue::from_str(&s).unwrap();
    response.headers_mut().insert(axum::http::HeaderName::from_static("x-snapshot-seq"), value(seq.to_string()));
    response.headers_mut().insert(axum::http::HeaderName::from_static("x-doc-id"), value(doc.id.to_string()));
    let head = persist::head_seq(&state.pool, doc.id).await.unwrap_or(seq);
    response.headers_mut().insert(axum::http::HeaderName::from_static("x-head-seq"), value(head.to_string()));
    // a board needs the board tools, which the page then starts fetching at once (web/domains/pcb/editor/boot.ts)
    response.headers_mut().insert(axum::http::HeaderName::from_static("x-doc-type"), value(doc.doc_type.clone()));
    Ok(response)
}

#[derive(Deserialize)]
pub struct NewDocRequest {
    pub path: String,
    #[serde(rename = "docType")]
    pub doc_type: Option<String>,
}

/// Add a document to an existing project mid-session — a hierarchical sheet
/// created during live editing needs a server doc for its new file.  The
/// caller uploads the initial content as snapshot 0 afterwards.  Idempotent:
/// an existing doc at the same path is returned as-is.
pub async fn create_doc(
    State(state): State<AppState>,
    AuthUser(user): AuthUser,
    Path(id): Path<Uuid>,
    LenientJson(req): LenientJson<NewDocRequest>,
) -> AppResult<Response> {
    let role = persist::effective_role(&state.pool, user.id, id)
        .await?
        .ok_or(AppError::Forbidden)?;
    if role != "editor" {
        return Err(AppError::Forbidden);
    }

    let Some(path) = safe_zip_name(&req.path) else {
        return Err(AppError::BadRequest("bad path".into()));
    };
    if !allowed_file(&path) {
        return Err(AppError::BadRequest("file type not allowed".into()));
    }

    // The same rules as an upload: nothing from a project's own bookkeeping, and no
    // second file that differs from an existing one only in case.
    if is_local_state_path(&path) {
        return Err(AppError::BadRequest("that path is not part of a project".into()));
    }
    let documents = persist::project_documents(&state.pool, id).await?;
    for existing in &documents {
        if existing.path == path {
            return Ok(Json(json!({ "docId": existing.id, "path": existing.path,
                                   "docType": existing.doc_type, "existing": true }))
                .into_response());
        }
        if existing.path.to_lowercase() == path.to_lowercase() {
            return Err(AppError::BadRequest(format!("duplicate file: {}", existing.path)));
        }
    }
    if documents.len() >= MAX_FILES {
        return Err(AppError::BadRequest(format!("too many files (max {MAX_FILES})")));
    }

    let doc_type = req.doc_type.unwrap_or_else(|| doc_type_for(&path).to_string());
    let doc = persist::create_document(&state.pool, id, &path, &doc_type).await?;
    notify_docs(&state, id, &user, "added", doc.id, &doc.path, &doc.doc_type, None).await;

    Ok(Json(json!({ "docId": doc.id, "path": doc.path, "docType": doc.doc_type,
                    "existing": false }))
        .into_response())
}

/// Tell everyone who has the project open that its list of documents changed (a document was added, renamed
/// or deleted), so their tabs follow without asking.  Each socket has joined documents, not the project, so the
/// notice goes to every open document of the project (`also`: one that is no longer in the list).
#[allow(clippy::too_many_arguments)]
pub(crate) async fn notify_docs(state: &AppState, project_id: Uuid, user: &persist::User, change: &str, doc_id: Uuid, path: &str,
                     doc_type: &str, from: Option<&str>) {
    let Ok(docs) = persist::project_documents(&state.pool, project_id).await else { return };
    let n = Uuid::new_v4();
    let mut ids: Vec<Uuid> = docs.iter().map(|d| d.id).collect();
    if !ids.contains(&doc_id) {
        ids.push(doc_id);
    }
    for id in ids {
        // `addedDocId`: what the schematic editor reads to open a new sheet (as notify_docs_added sends it)
        let added = (change == "added").then_some(doc_id);
        let payload = json!({ "type": "docs", "docId": id, "projectId": project_id, "n": n, "change": change, "from": from,
                              "addedDocId": added,
                              "doc": { "docId": doc_id, "path": path, "docType": doc_type },
                              "by": { "userId": user.id, "login": user.login, "name": user.name } });
        state.doc_event(id, crate::doc_actor::DocMsg::Notice { payload }).await;
    }
}

/// Tell every open document of a project that a file joined it (a sheet drawn by somebody else): the web
/// editors read the project's file list again, so the new sheet opens and shows in the hierarchy without a reload.
/// Sent when the document is made and again when its first content arrives.
pub async fn notify_docs_added(state: &AppState, project_id: Uuid, doc_id: Uuid) {
    if let Ok(docs) = persist::project_documents(&state.pool, project_id).await {
        for d in docs {
            let payload = json!({ "type": "docs", "docId": d.id, "addedDocId": doc_id, "projectId": project_id });
            state.doc_event(d.id, crate::doc_actor::DocMsg::Notice { payload }).await;
        }
    }
}

/// A parent sheet's links changed. Editors on that document already receive the committed op.
pub async fn notify_sheet_changed(state: &AppState, project_id: Uuid, parent: Uuid) {
    if let Ok(docs) = persist::project_documents(&state.pool, project_id).await {
        for d in docs.iter().filter(|d| d.id != parent && d.doc_type == "kicad_sch") {
            let payload = json!({ "type": "hierarchy", "docId": d.id, "parentDocId": parent });
            state.doc_event(d.id, crate::doc_actor::DocMsg::Notice { payload }).await;
        }
    }
}

/// The document types a client may delete or move: library files (a footprint, a symbol library, a library table,
/// a 3D model, a drawing sheet), other loose files, and the part studios and assemblies the document tabs create,
/// rename and delete.  A project's own schematic, board and project file stay put.
pub(crate) fn doc_is_movable(doc_type: &str) -> bool {
    // the project's own document (shell.rs) stays where it is
    matches!(doc_type, "footprint" | "symbol_lib" | "lib_table" | "model3d" | "worksheet" | "spice_model" | "design_block" | "database_lib" | "other")
        || (crate::itemdoc::is_item_doc(doc_type) && doc_type != "project_shell")
}

/// DELETE /api/docs/{id}: the Footprint Editor's Delete Footprint (and the same for other library files).
pub async fn delete_doc(
    State(state): State<AppState>,
    AuthUser(user): AuthUser,
    Path(doc_id): Path<Uuid>,
) -> AppResult<Response> {
    let doc = persist::get_document(&state.pool, doc_id).await?.ok_or(AppError::NotFound)?;
    let role = persist::effective_role(&state.pool, user.id, doc.project_id)
        .await?
        .ok_or(AppError::Forbidden)?;
    if role != "editor" {
        return Err(AppError::Forbidden);
    }
    if !doc_is_movable(&doc.doc_type) {
        return Err(AppError::BadRequest(format!("a {} cannot be deleted here", doc.doc_type)));
    }
    let deleted = persist::delete_document(&state.pool, doc_id).await?;
    if deleted {
        notify_docs(&state, doc.project_id, &user, "deleted", doc_id, &doc.path, &doc.doc_type, None).await;
    }
    Ok(Json(json!({ "ok": deleted, "docId": doc_id })).into_response())
}

#[derive(Deserialize)]
pub struct MoveDocRequest {
    pub path: String,
}

/// PATCH /api/docs/{id} {path}: rename or move a library file inside its project (same file type).
pub async fn move_doc(
    State(state): State<AppState>,
    AuthUser(user): AuthUser,
    Path(doc_id): Path<Uuid>,
    LenientJson(req): LenientJson<MoveDocRequest>,
) -> AppResult<Response> {
    let doc = persist::get_document(&state.pool, doc_id).await?.ok_or(AppError::NotFound)?;
    let role = persist::effective_role(&state.pool, user.id, doc.project_id)
        .await?
        .ok_or(AppError::Forbidden)?;
    if role != "editor" {
        return Err(AppError::Forbidden);
    }
    if !doc_is_movable(&doc.doc_type) {
        return Err(AppError::BadRequest(format!("a {} cannot be moved here", doc.doc_type)));
    }
    let Some(path) = safe_zip_name(&req.path) else {
        return Err(AppError::BadRequest("bad path".into()));
    };
    if !allowed_file(&path) || is_local_state_path(&path) {
        return Err(AppError::BadRequest("file type not allowed".into()));
    }
    if doc_type_for(&path) != doc.doc_type {
        return Err(AppError::BadRequest("a file keeps its type when it moves".into()));
    }
    for existing in persist::project_documents(&state.pool, doc.project_id).await? {
        if existing.id != doc_id && existing.path.to_lowercase() == path.to_lowercase() {
            return Err(AppError::BadRequest(format!("duplicate file: {}", existing.path)));
        }
    }
    let moved = persist::rename_document(&state.pool, doc_id, &path).await?.ok_or(AppError::NotFound)?;
    notify_docs(&state, doc.project_id, &user, "renamed", moved.id, &moved.path, &moved.doc_type, Some(&doc.path)).await;
    Ok(Json(json!({ "ok": true, "docId": moved.id, "path": moved.path, "docType": moved.doc_type })).into_response())
}

#[derive(Deserialize)]
pub struct RenamedFile {
    pub from: String,
    pub to: String,
}

#[derive(Deserialize)]
pub struct RenamedFilesRequest {
    pub renames: Vec<RenamedFile>,
}

/// POST /api/projects/{id}/renamed {renames: [{from, to}]}: files of a local copy were
/// renamed on disk (the desktop app sees its board or schematic under a new name).  Each
/// document takes the new path and stays the same document, so its history, comments and
/// GitHub link follow; nothing is copied and nothing is deleted.  A rename that was
/// already made is skipped, so the call can be repeated.
pub async fn renamed_files(
    State(state): State<AppState>,
    AuthUser(user): AuthUser,
    Path(id): Path<Uuid>,
    LenientJson(req): LenientJson<RenamedFilesRequest>,
) -> AppResult<Response> {
    let role = persist::effective_role(&state.pool, user.id, id).await?.ok_or(AppError::Forbidden)?;
    if role != "editor" {
        return Err(AppError::Forbidden);
    }
    if req.renames.len() > 200 {
        return Err(AppError::BadRequest("too many renames at once".into()));
    }
    let mut done = Vec::new();
    for r in &req.renames {
        let Some(to) = safe_zip_name(&r.to) else {
            return Err(AppError::BadRequest(format!("bad path: {}", r.to)));
        };
        if !allowed_file(&to) || is_local_state_path(&to) {
            return Err(AppError::BadRequest(format!("file type not allowed: {to}")));
        }
        let docs = persist::project_documents(&state.pool, id).await?;
        let taken = docs.iter().any(|d| d.path.eq_ignore_ascii_case(&to));
        let Some(doc) = docs.iter().find(|d| d.path == r.from) else {
            if taken {
                continue; // made before
            }
            return Err(AppError::BadRequest(format!("the project has no file at {}", r.from)));
        };
        if taken && !doc.path.eq_ignore_ascii_case(&to) {
            return Err(AppError::BadRequest(format!("the project already has a file at {to}")));
        }
        if doc_type_for(&to) != doc.doc_type {
            return Err(AppError::BadRequest("a file keeps its type when it is renamed".into()));
        }
        if let Some(moved) = persist::rename_document(&state.pool, doc.id, &to).await? {
            done.push(json!({ "docId": moved.id, "from": r.from, "path": moved.path, "docType": moved.doc_type }));
        }
    }
    Ok(Json(json!({ "ok": true, "renamed": done })).into_response())
}

#[derive(Deserialize)]
pub struct PreviewUploadQuery {
    pub seq: i64,
    #[serde(default)]
    pub fit: bool,
}

/// Editors push their own SVG render of the board here (they have the real
/// plotter; the server has no KiCad).  Newest seq wins per variant.
pub async fn upload_preview(
    State(state): State<AppState>,
    AuthUser(user): AuthUser,
    Path(doc_id): Path<Uuid>,
    Query(q): Query<PreviewUploadQuery>,
    body: axum::body::Bytes,
) -> AppResult<Response> {
    let doc = persist::get_document(&state.pool, doc_id).await?.ok_or(AppError::NotFound)?;
    let role = persist::effective_role(&state.pool, user.id, doc.project_id)
        .await?
        .ok_or(AppError::Forbidden)?;
    if role != "editor" {
        return Err(AppError::Forbidden);
    }
    if body.len() > 8 * 1024 * 1024 {
        return Err(AppError::BadRequest("preview too large (8 MB max)".into()));
    }
    let head = body.iter().take(512).copied().collect::<Vec<u8>>();
    let head_text = String::from_utf8_lossy(&head);
    if !head_text.trim_start().starts_with("<?xml") && !head_text.trim_start().starts_with("<svg")
    {
        return Err(AppError::BadRequest("body must be an SVG document".into()));
    }
    // Defence in depth: the preview is served non-executable (svg_response), but a plotted board
    // never contains script or external references, so refuse an SVG that carries any — it could
    // only be an attempt to turn a stored preview into active content.
    if svg_has_active_content(&body) {
        return Err(AppError::BadRequest("a board preview must not contain scripts or external references".into()));
    }
    persist::upsert_preview(&state.pool, doc_id, q.fit, q.seq, &body).await?;
    Ok(Json(json!({ "ok": true, "docId": doc_id, "seq": q.seq, "fit": q.fit }))
        .into_response())
}

/// Whether an SVG body carries anything that could execute or fetch when the document is opened
/// directly: a script element, an inline event handler, a `javascript:`/`data:text/html` URL, or a
/// foreignObject.  KiCad's board plotter emits none of these, so their presence marks a tampered
/// preview.  A deliberately loose, case-insensitive scan — it errs toward rejecting.
fn svg_has_active_content(body: &[u8]) -> bool {
    let text = String::from_utf8_lossy(body).to_ascii_lowercase();
    text.contains("<script")
        || text.contains("<foreignobject")
        || text.contains("javascript:")
        || text.contains("<!entity")
        || text.contains("<iframe")
        || text.contains("<use")
        // an inline event handler: on<name>= (onload=, onclick=, …)
        || text.match_indices("on").any(|(i, _)| {
            let rest = &text[i + 2..];
            let name_end = rest.find(|c: char| !c.is_ascii_alphabetic()).unwrap_or(rest.len());
            name_end > 0 && rest[name_end..].trim_start().starts_with('=')
        })
}

pub async fn upload_snapshot(
    State(state): State<AppState>,
    AuthUser(user): AuthUser,
    Path(doc_id): Path<Uuid>,
    Query(q): Query<SnapshotQuery>,
    body: axum::body::Bytes,
) -> AppResult<Response> {
    let doc = persist::get_document(&state.pool, doc_id).await?.ok_or(AppError::NotFound)?;
    let role = persist::effective_role(&state.pool, user.id, doc.project_id)
        .await?
        .ok_or(AppError::Forbidden)?;
    if role != "editor" {
        return Err(AppError::Forbidden);
    }
    let head = persist::head_seq(&state.pool, doc_id).await?;
    let latest = persist::latest_snapshot_seq(&state.pool, doc_id).await?;
    if q.seq > head {
        return Err(AppError::BadRequest(format!("seq {} is beyond head {head}", q.seq)));
    }
    if q.seq < latest {
        return Err(AppError::BadRequest(format!("seq {} is older than snapshot {latest}", q.seq)));
    }
    // Insert-only: a snapshot at this seq may already exist (another client
    // answered the same freshness request, or this seq is a named checkpoint,
    // which an update would silently clobber — that corrupted a restore once).
    let written =
        persist::insert_snapshot_new(&state.pool, doc_id, q.seq, &body, Some(user.id)).await?;
    if written && q.seq == 0 {
        // a new file's first content (after POST /api/projects/{id}/docs): peers that cached it empty read it again
        notify_docs_added(&state, doc.project_id, doc_id).await;
    }
    if q.saved == Some(true) {
        // Tell every open document of the project (each socket joins one document): the saved
        // document's own editors clear their '*', the others drop what they cached of it.
        if let Ok(docs) = persist::project_documents(&state.pool, doc.project_id).await {
            for d in docs {
                let payload = json!({ "type": "saved", "docId": d.id, "savedDocId": doc_id, "projectId": doc.project_id,
                                      "seq": q.seq, "by": user.login });
                state.doc_event(d.id, crate::doc_actor::DocMsg::Notice { payload }).await;
            }
        }
    }
    Ok(Json(json!({ "ok": true, "docId": doc_id, "seq": q.seq, "written": written }))
        .into_response())
}

pub async fn get_snapshot(
    State(state): State<AppState>,
    AuthUser(user): AuthUser,
    Viewer { links, .. }: Viewer,
    Path((doc_id, seq)): Path<(Uuid, i64)>,
) -> AppResult<Response> {
    let doc = persist::get_document(&state.pool, doc_id).await?.ok_or(AppError::NotFound)?;
    access::require(&state.pool, &Viewer { user: Some(user), links }, doc.project_id).await?;

    let content = persist::snapshot_at(&state.pool, doc_id, seq).await?.ok_or(AppError::NotFound)?;

    Ok(([(header::CONTENT_TYPE, "application/octet-stream")], content).into_response())
}

pub async fn healthz(State(state): State<AppState>) -> AppResult<&'static str> {
    sqlx::query("SELECT 1").execute(&state.pool).await?;
    Ok("ok")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn first_pcb_uses_one_folder_and_relative_kicad_filenames() {
        let files = first_pcb_files("E2E blank: one/two");
        let stem = "E2E_blank__one_two";
        assert_eq!(files.len(), 3);
        for ((path, _), kind) in files.iter().zip(["kicad_pro", "kicad_sch", "kicad_pcb"]) {
            assert_eq!(path, &format!("{stem}/{stem}.{kind}"));
            assert_eq!(doc_type_for(path), kind);
        }
        let pro: serde_json::Value = serde_json::from_slice(&files[0].1).unwrap();
        assert_eq!(pro["meta"]["filename"], format!("{stem}.kicad_pro"));
        assert!(pcb_stub_files(stem).iter().all(|(name, _)| !name.contains('/')));
    }

    #[test]
    fn first_pcb_does_not_use_a_reserved_folder() {
        for name in ["Main.collab", "Rev..B", "..", "Motor-backups", "Unit.kicad_block", "COM1", "nul.a", "Aux"] {
            let stem = file_stem_for(name);
            assert!(crate::shell::valid_pcb_name(&stem), "{name}");
            // A later sheet is created through POST /docs, which checks the entire path.
            for path in [format!("{stem}/{stem}.kicad_sch"), format!("{stem}/power.kicad_sch")] {
                assert_eq!(safe_zip_name(&path).as_ref(), Some(&path));
                assert!(!is_local_state_path(&path));
                assert!(allowed_file(&path));
                assert_eq!(doc_type_for(&path), "kicad_sch");
            }
        }
    }

    #[test]
    fn preview_svg_rejects_active_content() {
        // a real plotted preview passes
        assert!(!svg_has_active_content(br#"<?xml version="1.0"?><svg xmlns="http://www.w3.org/2000/svg"><rect width="4" height="4" style="fill:#000"/><text>R1</text></svg>"#));
        // the ways an SVG can run or fetch when opened directly
        assert!(svg_has_active_content(br#"<svg><script>alert(1)</script></svg>"#));
        assert!(svg_has_active_content(br#"<svg onload="alert(1)"><rect/></svg>"#));
        assert!(svg_has_active_content(br#"<svg><a href="javascript:alert(1)">x</a></svg>"#));
        assert!(svg_has_active_content(br#"<svg><foreignObject><body xmlns="http://www.w3.org/1999/xhtml"><img src=x onerror=alert(1)></body></foreignObject></svg>"#));
        assert!(svg_has_active_content(br#"<svg><image onload="x()"/></svg>"#));
        assert!(svg_has_active_content(b"<svg><iframe src=\"//evil\"></iframe></svg>"));
        assert!(svg_has_active_content(b"<svg><use href=\"//evil#x\"/></svg>"));
        // the attributes KiCad's plotter actually emits (which contain "on" mid-word) are not handlers
        assert!(!svg_has_active_content(br#"<svg><text font-family="sans" font-size="2" transform="rotate(90)">R1</text></svg>"#));
    }

    #[test]
    fn design_block_files_are_library_files() {
        for p in ["blocks.kicad_blocks/amp.kicad_block/amp.kicad_sch", "lib/blocks.kicad_blocks/amp.kicad_block/amp.kicad_pcb",
                  "blocks.kicad_blocks/amp.kicad_block/amp.json"] {
            assert!(allowed_file(p), "{p}");
            assert_eq!(doc_type_for(p), "design_block", "{p}");
        }
        assert!(doc_is_movable("design_block"));
        // JSON anywhere else is still refused, and a project's own sheet stays a schematic
        assert!(!allowed_file("notes.json") && !allowed_file("x.kicad_blocks/notes.json") && !allowed_file(".kicad_block/a.json"));
        assert_eq!(doc_type_for("amp.kicad_sch"), "kicad_sch");
        assert_eq!(doc_type_for("x.kicad_block/sub/amp.kicad_sch"), "kicad_sch");
    }

    #[test]
    fn archive_layout_for_shared_files() {
        let home = archive_home("hardware/keybit", "Keybit", 1);
        assert_eq!(home, vec!["keybit"]);
        assert_eq!(archive_place(&home, "keybit.kicad_pro"), "keybit/keybit.kicad_pro");
        assert_eq!(archive_place(&home, "../lib/lcsc.kicad_sym"), "lib/lcsc.kicad_sym");
        let home = archive_home("hardware/keybit", "Keybit", 2);
        assert_eq!(archive_place(&home, "../../common/x.kicad_sym"), "common/x.kicad_sym");
        assert_eq!(archive_place(&home, "../lib/x.kicad_sym"), "hardware/lib/x.kicad_sym");
        // not linked, or linked at the repository root: named after the project
        assert_eq!(archive_home("", "My: board", 1), vec!["My_ board"]);
        assert_eq!(archive_place(&archive_home("", "a", 2), "../../x"), "x");
        assert_eq!(archive_place(&archive_home("", "a", 2), "a.kicad_pro"), "shared/a/a.kicad_pro");
    }

    #[test]
    fn zip_name_safety() {
        assert_eq!(safe_zip_name("main.kicad_sch").as_deref(), Some("main.kicad_sch"));
        assert_eq!(safe_zip_name("sub\\sheet.kicad_sch").as_deref(), Some("sub/sheet.kicad_sch"));
        assert!(safe_zip_name("../evil.kicad_sch").is_none());
        assert!(safe_zip_name("a/../evil.kicad_sch").is_none());
        assert!(safe_zip_name("/abs.kicad_sch").is_none());
        assert!(safe_zip_name("C:\\evil.kicad_sch").is_none());
        assert!(safe_zip_name("dir/").is_none());
    }

    #[test]
    fn file_whitelist() {
        assert!(allowed_file("main.kicad_sch"));
        assert!(allowed_file("boards/rev2.kicad_pcb"));
        assert!(allowed_file("sym-lib-table"));
        assert!(!allowed_file("evil.exe"));
        assert!(allowed_file("rectifier.wbk"));
        assert!(!allowed_file("notes.txt"));
        assert!(allowed_file("models/opamp.lib") && allowed_file("spice/q.SUB") && allowed_file("x.ibs"));
        assert!(allowed_file("footprints.equ") && allowed_file("libs/Passives.EQU"));
        assert_eq!(doc_type_for("libs/company.kicad_dbl"), "database_lib");
        assert_eq!(doc_type_for("models/opamp.lib"), "spice_model");
        assert_eq!(doc_type_for("sim/test.CIR"), "spice_model");
        assert!(allowed_file("2n2222.model") && allowed_file("Simulation_SPICE.sp") && allowed_file("state-3bit-count.in"));
        assert_eq!(doc_type_for("2n2222.model"), "spice_model");
        assert_eq!(doc_type_for("Enclosure.jpart"), "part_studio");
        assert_eq!(doc_type_for("cad/Product.JASM"), "assembly");
        assert!(allowed_file("Enclosure.jpart") && allowed_file("Product.jasm") && allowed_file("drawings/Fabrication.jdrw"));
        assert_eq!(doc_type_for("drawings/Fabrication.JDRW"), "drawing");
        assert!(allowed_file("drawings/Bracket.jmdw"));
        assert_eq!(doc_type_for("drawings/Bracket.jmdw"), "model_drawing");
        assert_eq!(doc_type_for("Product.jsys"), "system");
        assert_eq!(doc_type_for("cables/Display.JHAR"), "harness");
        assert!(allowed_file("Product.jsys") && allowed_file("cables/Display.jhar"));
        assert!(doc_is_movable("part_studio") && doc_is_movable("assembly") && !doc_is_movable("kicad_pcb"));
        // a blank project: the PCB editor's three files, or with Mechanical CAD on the project shell's empty one
        assert_eq!(blank_template(false), "pcb");
        assert_eq!(blank_template(true), "empty");
    }

    /// The extraction loop must bound the decoder, not trust the header's
    /// declared uncompressed size (which a zip bomb lies about).
    #[test]
    fn zip_extraction_is_bounded_by_the_decoder() {
        use std::io::Write;

        // ~40 MB of zeros: compresses tiny, exceeds the per-file cap when read.
        let payload = vec![0u8; 40 * 1024 * 1024];
        let mut zip = zip::ZipWriter::new(Cursor::new(Vec::new()));
        zip.start_file("bomb.kicad_pcb", zip::write::SimpleFileOptions::default()).unwrap();
        zip.write_all(&payload).unwrap();
        let archive = zip.finish().unwrap().into_inner();

        // Extract with a deliberately small cap, mirroring the handler's loop.
        let cap: u64 = 1024;
        let mut zr = zip::ZipArchive::new(Cursor::new(archive)).unwrap();
        let mut f = zr.by_index(0).unwrap();
        // f.size() is the (here honest, but attacker-controlled) header value —
        // the guard must come from the reader instead.
        let mut buf = Vec::new();
        (&mut f).take(cap + 1).read_to_end(&mut buf).unwrap();
        assert!(buf.len() as u64 > cap, "reader cap must trigger the too-large branch");
        assert_eq!(buf.len() as u64, cap + 1, "must stop at the cap, not decode 40MB");
    }
}
