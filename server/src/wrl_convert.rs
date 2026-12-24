//! Replace for the VRML (.wrl/.wrz) model references nothing matched.
//!
//! When a board is opened, the web editor and the desktop point every VRML reference whose file is missing at the
//! STEP model of the same name (DIALOG_MIGRATE_3D_MODELS::AutoMigrateByFilename).  A reference left over has no
//! STEP file of that name anywhere, and usually no VRML file either: only a name.  This finds a model for it and
//! keeps it with the project as `3dshapes/<name>.step`, where the same name match then picks it up:
//!
//!   1. a VRML file of that name anywhere in the project, converted to STEP with kicad-cli's `pcb convert-model`
//!      (the C++ converter the desktop uses: pcbnew/exporters/step/mesh_to_step.cpp);
//!   2. KiCad's 3D library: the STEP model of that name, else the last branch that still had VRML files
//!      (`KICAD_LIBS_LEGACY_REF`, 9.0) as STEP, else its VRML file converted;
//!   3. the part's own STEP model from LCSC / EasyEDA, when the footprint names an LCSC part.
//!
//! - `POST /api/projects/{id}/models/wrl-to-step` — `{models: [{file, lcsc?}]}` (the reference as the footprint
//!   has it, and the footprint's LCSC part number); answers `{results: [{file, status, path?, source, detail?}]}`
//!   with status "converted", "library", "vendor", "exists" or "not_found".  Nothing in the board is changed here:
//!   the editor rewrites the references once the file is in the project.

use std::path::{Path as FsPath, PathBuf};
use std::time::Duration;

use axum::extract::{Path, State};
use axum::Json;
use serde::Deserialize;
use serde_json::{json, Value};
use uuid::Uuid;

use crate::auth::AuthUser;
use crate::error::{AppError, AppResult};
use crate::lenient_json::LenientJson;
use crate::{persist, AppState};

/// Most references one Replace converts.
const MAX_MODELS: usize = 40;
/// The longest one conversion may take (a dense connector is a few seconds).
const CONVERT_TIMEOUT: Duration = Duration::from_secs(120);
/// Two conversions at a time: each holds one model in OpenCascade.
static CONVERTING: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(2);
/// The folder the found models go to (the resolver's `${KIPRJMOD}/3dshapes`, which the name match scans).
pub const MODEL_DIR: &str = "3dshapes";

#[derive(Deserialize)]
pub struct WrlModel {
    pub file: String,
    #[serde(default)]
    pub lcsc: Option<String>,
}

#[derive(Deserialize)]
pub struct WrlRequest {
    pub models: Vec<WrlModel>,
}

/// The file name of a reference less its folders and its VRML extension: what the STEP file is named after.
pub fn model_stem(file: &str) -> Option<String> {
    let base = file.replace('\\', "/");
    let base = base.rsplit('/').next().unwrap_or("").to_string();
    let lower = base.to_ascii_lowercase();
    let stem = if lower.ends_with(".wrl") || lower.ends_with(".wrz") { &base[..base.len() - 4] } else { return None };
    let ok = !stem.is_empty() && stem.len() <= 200 && !stem.contains("..") && !stem.starts_with('.')
        && stem.chars().all(|c| c.is_ascii_alphanumeric() || "_-+.,()= ".contains(c));
    ok.then(|| stem.to_string())
}

/// `${KICAD<n>_3DMODEL_DIR}/<Lib>.3dshapes/<Name>.wrl` (any version, or the old KISYS3DMOD): the library and the name.
pub fn library_parts(file: &str) -> Option<(String, String)> {
    let f = file.replace('\\', "/");
    let rest = f.strip_prefix("${")?;
    let (var, rest) = rest.split_once('}')?;
    let is_lib = var == "KISYS3DMOD" || (var.starts_with("KICAD") && var.ends_with("_3DMODEL_DIR"));
    if !is_lib { return None; }
    let rest = rest.trim_start_matches('/');
    let (dir, name) = rest.rsplit_once('/')?;
    let lib = dir.strip_suffix(".3dshapes")?;
    if lib.contains('/') { return None; }
    Some((lib.to_string(), model_stem(name)?))
}

/// An LCSC part number as a footprint field holds it ("C2040", "c2040").
pub fn lcsc_number(v: &str) -> Option<String> {
    let v = v.trim();
    let digits = v.strip_prefix('C').or_else(|| v.strip_prefix('c'))?;
    (!digits.is_empty() && digits.len() <= 10 && digits.chars().all(|c| c.is_ascii_digit())).then(|| format!("C{digits}"))
}

/// Convert VRML bytes to STEP with kicad-cli.  Err carries a sentence for the person.
async fn convert(bytes: &[u8], ext: &str, stem: &str) -> Result<Vec<u8>, String> {
    let Some(cli) = crate::nonkicad_import::cli() else {
        return Err("this server has no KiCad engine to convert VRML models with".into());
    };
    let _slot = CONVERTING.acquire().await.map_err(|_| "the converter is shutting down".to_string())?;
    let work = std::env::temp_dir().join(format!("wrl2step-{}", Uuid::new_v4()));
    let result = convert_in(&cli, &work, bytes, ext, stem).await;
    let _ = tokio::fs::remove_dir_all(&work).await;
    result
}

async fn convert_in(cli: &str, work: &FsPath, bytes: &[u8], ext: &str, stem: &str) -> Result<Vec<u8>, String> {
    let home = work.join("home");
    tokio::fs::create_dir_all(&home).await.map_err(|e| format!("work folder: {e}"))?;
    let input: PathBuf = work.join(format!("model.{ext}"));
    let output: PathBuf = work.join(format!("{}.step", safe_file(stem)));
    tokio::fs::write(&input, bytes).await.map_err(|e| format!("work folder: {e}"))?;
    let mut cmd = tokio::process::Command::new(cli);
    cmd.arg("pcb").arg("convert-model").arg("-o").arg(&output).arg(&input)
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
    if !out.status.success() {
        let text = format!("{}\n{}", String::from_utf8_lossy(&out.stdout), String::from_utf8_lossy(&out.stderr));
        if text.contains("convert-model") && (text.contains("Unknown") || text.contains("unknown") || text.contains("unrecognized")) {
            return Err("this server's KiCad engine is older than the VRML converter; it comes with the next desktop release".into());
        }
        let why = text.lines().map(str::trim).filter(|l| !l.is_empty() && !l.contains("Gtk-") && !l.contains("dbus")).last().unwrap_or("unknown error").to_string();
        return Err(format!("the model could not be converted: {why}"));
    }
    let step = tokio::fs::read(&output).await.map_err(|_| "the converter wrote no STEP file".to_string())?;
    if !step.starts_with(b"ISO-10303-21") { return Err("the converter wrote something that is not a STEP file".into()); }
    Ok(step)
}

fn safe_file(stem: &str) -> String {
    stem.chars().map(|c| if c.is_ascii_alphanumeric() || "_-+.,()=".contains(c) { c } else { '_' }).collect()
}

/// One reference: where its model came from, or why there is none.
async fn find_one(state: &AppState, user: &persist::User, project_id: Uuid, docs: &[persist::Document], m: &WrlModel) -> AppResult<Value> {
    let Some(stem) = model_stem(&m.file) else {
        return Ok(json!({ "file": m.file, "status": "not_found", "source": "", "detail": "This is not a VRML (.wrl, .wrz) model file name." }));
    };
    let path = format!("{MODEL_DIR}/{stem}.step");
    if docs.iter().any(|d| d.path.eq_ignore_ascii_case(&path)) {
        return Ok(json!({ "file": m.file, "status": "exists", "path": path, "source": "already in the project" }));
    }
    let mut tried: Vec<String> = Vec::new();

    // 1. a VRML file of that name anywhere in the project
    let wanted = [format!("{stem}.wrl").to_ascii_lowercase(), format!("{stem}.wrz").to_ascii_lowercase()];
    if let Some(doc) = docs.iter().find(|d| wanted.contains(&d.path.rsplit('/').next().unwrap_or("").to_ascii_lowercase())) {
        if let Some((_, bytes)) = persist::latest_snapshot(&state.pool, doc.id).await? {
            let ext = if doc.path.to_ascii_lowercase().ends_with(".wrz") { "wrz" } else { "wrl" };
            match convert(&bytes, ext, &stem).await {
                Ok(step) => return store(state, user, project_id, m, &path, step, "converted", &format!("converted from the project's {}", doc.path)).await,
                Err(why) => tried.push(format!("{} is in the project but {why}", doc.path)),
            }
        }
    } else {
        tried.push("the project has no VRML file of that name".into());
    }

    // 2. KiCad's 3D library, the current branch and then the last one with VRML files
    if let Some((lib, name)) = library_parts(&m.file) {
        match crate::kicadlib::legacy_model(state, &lib, &name).await {
            Ok(Some((bytes, "step", r))) => {
                return store(state, user, project_id, m, &path, bytes, "library", &format!("KiCad's 3D library ({r}): {lib}.3dshapes/{name}.step")).await;
            }
            Ok(Some((bytes, ext, r))) => match convert(&bytes, ext, &stem).await {
                Ok(step) => return store(state, user, project_id, m, &path, step, "converted", &format!("converted from KiCad's 3D library ({r}): {lib}.3dshapes/{name}.{ext}")).await,
                Err(why) => tried.push(format!("KiCad's library ({r}) has {name}.{ext} but {why}")),
            },
            Ok(None) => tried.push(format!("KiCad's 3D library has no {lib}.3dshapes/{name} in any version")),
            Err(_) => tried.push("KiCad's library server could not be reached".into()),
        }
    }

    // 3. the part's own model from LCSC
    if let Some(id) = m.lcsc.as_deref().and_then(lcsc_number) {
        match crate::parts::model_step(state, user.id, "lcsc", &id).await {
            Ok((_, bytes)) if bytes.starts_with(b"ISO-10303-21") => {
                return store(state, user, project_id, m, &path, bytes, "vendor", &format!("LCSC's STEP model of {id}")).await;
            }
            _ => tried.push(format!("LCSC has no STEP model for {id}")),
        }
    }

    Ok(json!({ "file": m.file, "status": "not_found", "source": "", "detail": tried.join("; ") }))
}

#[allow(clippy::too_many_arguments)]
async fn store(state: &AppState, user: &persist::User, project_id: Uuid, m: &WrlModel, path: &str, step: Vec<u8>, status: &str, source: &str) -> AppResult<Value> {
    if step.len() > crate::models3d::MAX_MODEL_BYTES {
        return Ok(json!({ "file": m.file, "status": "not_found", "source": source, "detail": "The STEP model is larger than a project file may be." }));
    }
    let doc = persist::create_document(&state.pool, project_id, path, "model3d").await?;
    persist::insert_snapshot(&state.pool, doc.id, 0, &step, None, Some(user.id)).await?;
    crate::http::notify_docs(state, project_id, user, "added", doc.id, &doc.path, &doc.doc_type, None).await;
    Ok(json!({ "file": m.file, "status": status, "path": path, "source": source, "bytes": step.len() }))
}

/// `POST /api/projects/{id}/models/wrl-to-step`
pub async fn wrl_to_step(State(state): State<AppState>, AuthUser(user): AuthUser, Path(id): Path<Uuid>,
                         LenientJson(req): LenientJson<WrlRequest>) -> AppResult<Json<Value>> {
    let role = persist::effective_role(&state.pool, user.id, id).await?.ok_or(AppError::Forbidden)?;
    if role != "editor" { return Err(AppError::Forbidden); }
    if req.models.is_empty() || req.models.len() > MAX_MODELS {
        return Err(AppError::BadRequest(format!("give 1 to {MAX_MODELS} models")));
    }
    let mut results = Vec::new();
    let mut seen = std::collections::HashSet::new();
    for m in &req.models {
        if !seen.insert(m.file.clone()) { continue; }
        // the list again for each: a model stored for one reference is "exists" for a second of the same name
        let docs = persist::project_documents(&state.pool, id).await?;
        results.push(find_one(&state, &user, id, &docs, m).await?);
    }
    Ok(Json(json!({ "results": results })))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn stems_and_library_names() {
        assert_eq!(model_stem("/hardware/lib/lcsc.3dshapes/SOT-23-5_L2.9-W1.6.wrl").as_deref(), Some("SOT-23-5_L2.9-W1.6"));
        assert_eq!(model_stem("${KIPRJMOD}/x/Part.WRZ").as_deref(), Some("Part"));
        assert_eq!(model_stem("C:\\models\\a.wrl").as_deref(), Some("a"));
        assert_eq!(model_stem("a.step"), None);
        assert_eq!(model_stem("../.wrl"), None);
        assert_eq!(model_stem("bad/na$me.wrl"), None);
        assert_eq!(library_parts("${KICAD6_3DMODEL_DIR}/Package_SO.3dshapes/SOIC-8_3.9x4.9mm_P1.27mm.wrl"),
                   Some(("Package_SO".into(), "SOIC-8_3.9x4.9mm_P1.27mm".into())));
        assert_eq!(library_parts("${KISYS3DMOD}/Resistor_SMD.3dshapes/R_0603_1608Metric.wrl"),
                   Some(("Resistor_SMD".into(), "R_0603_1608Metric".into())));
        assert_eq!(library_parts("${KIPRJMOD}/lib.3dshapes/X.wrl"), None);
        assert_eq!(library_parts("${KICAD10_3DMODEL_DIR}/a/b.3dshapes/X.wrl"), None);
        assert_eq!(lcsc_number(" C2040 ").as_deref(), Some("C2040"));
        assert_eq!(lcsc_number("c12"), Some("C12".into()));
        assert_eq!(lcsc_number("2040"), None);
        assert_eq!(lcsc_number("C20x"), None);
    }
}
