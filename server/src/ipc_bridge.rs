//! The server side of "Junction for stock KiCad": the plugin that lets someone running unmodified KiCad 10 join an
//! online project live (server/kicad-plugin).
//!
//! Stock KiCad's IPC API carries board items as protobuf messages; Junction's documents and ops carry them as
//! s-expressions.  `POST /api/ipc/convert` turns one into the other with KiCad's own code, in a headless
//! `kicad-cli api-server` from the Junction release (ipc/worker.py), and lays an edit made in stock KiCad onto the
//! document's own copy of the item (merge::merge_item_edit), so attributes the API cannot carry are never lost.
//!
//! `GET /download/kicad-plugin` hands out the plugin as a zip for KiCad's Plugin and Content Manager
//! ("Install from File...").
//!
//! Environment: KC_IPC_PYTHON (an interpreter with protobuf and pynng; default /opt/ipc-venv/bin/python, else
//! python3), KC_IPC_DIR (the folder with worker.py; default /usr/local/share/kicad-collab/ipc, else ./ipc),
//! JUNCTION_KICAD_CLI (default /opt/junction/kicad-cli).

use std::io::Write as _;
use std::process::Stdio;
use std::sync::OnceLock;
use std::time::Duration;

use axum::http::{header, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use serde::Deserialize;
use serde_json::{json, Value};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, ChildStdin, ChildStdout};
use tokio::sync::Mutex;

use crate::auth::AuthUser;
use crate::error::{AppError, AppResult};
use crate::lenient_json::LenientJson;
use crate::merge;

/// Body limit for a convert request (a refilled zone on a dense board is several MB of polygons).
pub const MAX_BODY_BYTES: usize = 96 * 1024 * 1024;
const MAX_ITEMS: usize = 20_000;

struct Worker {
    child: Child,
    stdin: ChildStdin,
    stdout: BufReader<ChildStdout>,
}

fn worker_slot() -> &'static Mutex<Option<Worker>> {
    static SLOT: OnceLock<Mutex<Option<Worker>>> = OnceLock::new();
    SLOT.get_or_init(|| Mutex::new(None))
}

fn python() -> String {
    if let Ok(p) = std::env::var("KC_IPC_PYTHON") {
        return p;
    }
    let venv = "/opt/ipc-venv/bin/python";
    if std::path::Path::new(venv).exists() { venv.to_string() } else { "python3".to_string() }
}

fn worker_dir() -> std::path::PathBuf {
    if let Ok(d) = std::env::var("KC_IPC_DIR") {
        return d.into();
    }
    let installed = std::path::Path::new("/usr/local/share/kicad-collab/ipc");
    if installed.join("worker.py").exists() {
        return installed.to_path_buf();
    }
    std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("ipc")
}

fn spawn() -> std::io::Result<Worker> {
    let mut child = tokio::process::Command::new(python())
        .arg("-I")
        .arg(worker_dir().join("worker.py"))
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::inherit())
        .kill_on_drop(true)
        .spawn()?;
    let stdin = child.stdin.take().ok_or_else(|| std::io::Error::other("no stdin"))?;
    let stdout = BufReader::new(child.stdout.take().ok_or_else(|| std::io::Error::other("no stdout"))?);
    Ok(Worker { child, stdin, stdout })
}

/// One request to the worker; it is started on first use and again after it fails.
async fn call(req: &Value) -> Result<Value, String> {
    let mut slot = worker_slot().lock().await;
    for attempt in 0..2 {
        if slot.as_mut().map(|w| w.child.try_wait().ok().flatten().is_some()).unwrap_or(true) {
            *slot = Some(spawn().map_err(|e| format!("the converter could not start: {e}"))?);
        }
        let w = slot.as_mut().expect("worker just started");
        let mut line = serde_json::to_string(req).map_err(|e| e.to_string())?;
        line.push('\n');
        let res = async {
            w.stdin.write_all(line.as_bytes()).await?;
            w.stdin.flush().await?;
            let mut out = String::new();
            w.stdout.read_line(&mut out).await?;
            Ok::<String, std::io::Error>(out)
        };
        match tokio::time::timeout(Duration::from_secs(180), res).await {
            Ok(Ok(out)) if !out.trim().is_empty() => {
                let v: Value = serde_json::from_str(&out).map_err(|e| format!("the converter answered badly: {e}"))?;
                if let Some(err) = v.get("error").and_then(Value::as_str) {
                    return Err(err.to_string());
                }
                return Ok(v);
            }
            _ => {
                // dead or stuck: start a fresh one and try once more
                if let Some(mut w) = slot.take() {
                    let _ = w.child.start_kill();
                }
                if attempt == 1 {
                    return Err("the converter stopped answering".into());
                }
            }
        }
    }
    Err("the converter stopped answering".into())
}

#[derive(Deserialize)]
pub struct ProtoItem {
    #[serde(rename = "type")]
    type_url: String,
    value: String,
}

#[derive(Deserialize)]
pub struct EditedItem {
    #[serde(flatten)]
    after: ProtoItem,
    /// The item as the plugin's copy had it before the edit (absent for a new item).
    #[serde(default)]
    before: Option<ProtoItem>,
    /// The item as the document has it (absent for a new item).
    #[serde(default)]
    current: Option<String>,
}

#[derive(Deserialize)]
pub struct ConvertRequest {
    /// File format version of the texts going in and coming out.
    version: i64,
    /// The document's top-level settings (layers, setup, net declarations): everything that is not an item.
    #[serde(default)]
    header: String,
    /// Items (s-expressions) to turn into IPC API messages.
    #[serde(default, rename = "toProto")]
    to_proto: Vec<String>,
    /// Items edited in stock KiCad, to turn into the document's s-expressions.
    #[serde(default, rename = "toSexpr")]
    to_sexpr: Vec<EditedItem>,
}

fn any_json(p: &ProtoItem) -> Value {
    json!({ "type": p.type_url, "value": p.value })
}

fn texts_by_id(v: &Value) -> std::collections::HashMap<String, String> {
    v.get("items")
        .and_then(Value::as_array)
        .map(|a| {
            a.iter()
                .filter_map(|x| Some((x.get("id")?.as_str()?.to_string(), x.get("sexpr")?.as_str()?.to_string())))
                .collect()
        })
        .unwrap_or_default()
}

/// `POST /api/ipc/convert`
pub async fn convert(AuthUser(_user): AuthUser, LenientJson(req): LenientJson<ConvertRequest>) -> AppResult<Json<Value>> {
    if req.to_proto.len() + req.to_sexpr.len() > MAX_ITEMS {
        return Err(AppError::BadRequest(format!("at most {MAX_ITEMS} items at once")));
    }
    if !(19_000_000..=30_000_000).contains(&req.version) {
        return Err(AppError::BadRequest("version must be a board file format version".into()));
    }
    let failed = |e: String| AppError::Api(StatusCode::SERVICE_UNAVAILABLE, "converter_unavailable", e);

    let mut proto = Value::Array(Vec::new());
    if !req.to_proto.is_empty() {
        let v = call(&json!({ "op": "to_proto", "version": req.version, "header": req.header, "items": req.to_proto }))
            .await
            .map_err(failed)?;
        proto = v.get("items").cloned().unwrap_or(Value::Array(Vec::new()));
    }

    let mut sexpr = Vec::new();
    if !req.to_sexpr.is_empty() {
        let afters: Vec<Value> = req.to_sexpr.iter().map(|e| any_json(&e.after)).collect();
        let after = texts_by_id(
            &call(&json!({ "op": "to_sexpr", "version": req.version, "header": req.header, "items": afters }))
                .await
                .map_err(failed)?,
        );
        let befores: Vec<Value> = req.to_sexpr.iter().filter_map(|e| e.before.as_ref().map(any_json)).collect();
        let before = if befores.is_empty() {
            Default::default()
        } else {
            texts_by_id(
                &call(&json!({ "op": "to_sexpr", "version": req.version, "header": req.header, "items": befores }))
                    .await
                    .map_err(failed)?,
            )
        };
        // the converter's answers are keyed by id; walk them in the request's order
        let ids: Vec<Option<String>> = req
            .to_sexpr
            .iter()
            .map(|e| id_of_proto(&e.after))
            .collect();
        for (e, id) in req.to_sexpr.iter().zip(ids) {
            let Some(id) = id else { continue };
            let Some(a) = after.get(&id) else { continue };
            let b = before.get(&id);
            let (text, merged) = match (b, e.current.as_deref()) {
                (Some(b), Some(cur)) => match merge::merge_item_edit(b, cur, a) {
                    Some(m) => (m, true),
                    None => (a.clone(), false),
                },
                _ => (a.clone(), false),
            };
            let zone_fill = match (b, a.starts_with("(zone")) {
                (Some(b), true) => b != a && merge::same_except(b, a, &["filled_polygon", "filled_polygons", "fill_segments"]),
                _ => false,
            };
            sexpr.push(json!({ "id": id, "sexpr": text, "merged": merged, "zoneFill": zone_fill }));
        }
    }
    Ok(Json(json!({ "proto": proto, "sexpr": sexpr, "version": req.version })))
}

/// The item id inside a packed message: every board item message has `id` (field 1, a KIID whose field 1 is the
/// string) except the footprint instance, whose id is field 1 as well.  Read just that much of the protobuf.
fn id_of_proto(p: &ProtoItem) -> Option<String> {
    use base64::Engine as _;
    let bytes = base64::engine::general_purpose::STANDARD.decode(&p.value).ok()?;
    let outer = field_bytes(&bytes, 1)?;
    let inner = field_bytes(outer, 1)?;
    String::from_utf8(inner.to_vec()).ok()
}

/// The first length-delimited field `num` of a protobuf message.
fn field_bytes(buf: &[u8], num: u64) -> Option<&[u8]> {
    let mut i = 0;
    let varint = |i: &mut usize| -> Option<u64> {
        let mut v = 0u64;
        let mut shift = 0;
        loop {
            let b = *buf.get(*i)?;
            *i += 1;
            v |= u64::from(b & 0x7f) << shift;
            if b & 0x80 == 0 {
                return Some(v);
            }
            shift += 7;
            if shift > 63 {
                return None;
            }
        }
    };
    while i < buf.len() {
        let key = varint(&mut i)?;
        let (field, wire) = (key >> 3, key & 7);
        match wire {
            0 => {
                varint(&mut i)?;
            }
            1 => i += 8,
            5 => i += 4,
            2 => {
                let len = varint(&mut i)? as usize;
                let end = i.checked_add(len)?;
                let data = buf.get(i..end)?;
                if field == num {
                    return Some(data);
                }
                i = end;
            }
            _ => return None,
        }
    }
    None
}

// ---------------------------------------------------------------- the plugin as a zip

type Files = &'static [(&'static str, &'static [u8])];

const PLUGIN: Files = &[
    ("plugins/plugin.json", include_bytes!("../kicad-plugin/plugins/plugin.json")),
    ("plugins/requirements.txt", include_bytes!("../kicad-plugin/plugins/requirements.txt")),
    ("plugins/junction_live.py", include_bytes!("../kicad-plugin/plugins/junction_live.py")),
    ("plugins/junction_bridge/__init__.py", include_bytes!("../kicad-plugin/plugins/junction_bridge/__init__.py")),
    ("plugins/junction_bridge/account.py", include_bytes!("../kicad-plugin/plugins/junction_bridge/account.py")),
    ("plugins/junction_bridge/sexpr.py", include_bytes!("../kicad-plugin/plugins/junction_bridge/sexpr.py")),
    ("plugins/junction_bridge/board.py", include_bytes!("../kicad-plugin/plugins/junction_bridge/board.py")),
    ("plugins/junction_bridge/session.py", include_bytes!("../kicad-plugin/plugins/junction_bridge/session.py")),
    ("plugins/junction_bridge/panel.py", include_bytes!("../kicad-plugin/plugins/junction_bridge/panel.py")),
    ("plugins/icon-light.png", include_bytes!("../kicad-plugin/plugins/icon-light.png")),
    ("plugins/icon-dark.png", include_bytes!("../kicad-plugin/plugins/icon-dark.png")),
    ("plugins/LICENSE", include_bytes!("../kicad-plugin/LICENSE")),
    ("resources/icon.png", include_bytes!("../kicad-plugin/resources/icon.png")),
];

const METADATA: &str = include_str!("../kicad-plugin/metadata.json");

pub fn plugin_zip() -> Option<Vec<u8>> {
    let mut zip = zip::ZipWriter::new(std::io::Cursor::new(Vec::new()));
    let opts = zip::write::SimpleFileOptions::default().compression_method(zip::CompressionMethod::Deflated).unix_permissions(0o644);
    zip.start_file("metadata.json", opts).ok()?;
    zip.write_all(METADATA.as_bytes()).ok()?;
    for (path, bytes) in PLUGIN {
        zip.start_file(*path, opts).ok()?;
        zip.write_all(bytes).ok()?;
    }
    Some(zip.finish().ok()?.into_inner())
}

/// `GET /download/kicad-plugin`
pub async fn download_plugin() -> Response {
    match plugin_zip() {
        Some(bytes) => (
            [
                (header::CONTENT_TYPE, "application/zip".to_string()),
                (header::CONTENT_DISPOSITION, "attachment; filename=\"Junction-for-KiCad.zip\"".to_string()),
                (header::CACHE_CONTROL, "no-cache".to_string()),
            ],
            bytes,
        )
            .into_response(),
        None => (StatusCode::INTERNAL_SERVER_ERROR, "the plugin could not be packed").into_response(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_the_item_id_from_a_packed_message() {
        // Track { id: KIID { value: "abc" } }
        let msg = [0x0a, 0x05, 0x0a, 0x03, b'a', b'b', b'c', 0x10, 0x01];
        use base64::Engine as _;
        let p = ProtoItem { type_url: "t".into(), value: base64::engine::general_purpose::STANDARD.encode(msg) };
        assert_eq!(id_of_proto(&p).as_deref(), Some("abc"));
    }

    #[test]
    fn every_plugin_file_is_in_the_zip() {
        let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("kicad-plugin");
        let mut want = Vec::new();
        let mut stack = vec![root.clone()];
        while let Some(d) = stack.pop() {
            for e in std::fs::read_dir(&d).unwrap() {
                let p = e.unwrap().path();
                if p.is_dir() {
                    if p.file_name().unwrap() != "__pycache__" && p.file_name().unwrap() != "tests" {
                        stack.push(p);
                    }
                    continue;
                }
                let rel = p.strip_prefix(&root).unwrap().to_string_lossy().replace('\\', "/");
                if rel.ends_with(".pyc") || rel == "metadata.json" || rel == "README.md" {
                    continue;
                }
                want.push(if rel == "LICENSE" { "plugins/LICENSE".to_string() } else { rel });
            }
        }
        let mut have: Vec<String> = PLUGIN.iter().map(|(p, _)| p.to_string()).collect();
        want.sort();
        have.sort();
        assert_eq!(want, have);
        let bytes = plugin_zip().unwrap();
        let mut z = zip::ZipArchive::new(std::io::Cursor::new(bytes)).unwrap();
        assert!(z.by_name("metadata.json").is_ok());
        assert!(z.by_name("plugins/plugin.json").is_ok());
        let meta: Value = serde_json::from_str(METADATA).unwrap();
        assert_eq!(meta["type"], "plugin");
    }

    #[test]
    fn a_stock_edit_keeps_what_the_api_cannot_carry() {
        // the document's footprint has a model the API copy lacks; the stock user moved it
        let current = "(footprint \"R\" (layer \"F.Cu\") (uuid \"f\") (at 1 2) (model \"r.step\" (offset (xyz 0 0 0))) (pad \"1\" smd rect (at 0 0) (uuid \"p\")))";
        let before = "(footprint \"R\"\n\t(layer \"F.Cu\")\n\t(uuid \"f\")\n\t(at 1 2)\n\t(pad \"1\" smd rect\n\t\t(at 0 0)\n\t\t(uuid \"p\")\n\t)\n)";
        let after = "(footprint \"R\"\n\t(layer \"F.Cu\")\n\t(uuid \"f\")\n\t(at 5 6)\n\t(pad \"1\" smd rect\n\t\t(at 0 0)\n\t\t(uuid \"p\")\n\t)\n)";
        let m = merge::merge_item_edit(before, current, after).unwrap();
        assert!(m.contains("(at 5 6)"), "{m}");
        assert!(m.contains("(model \"r.step\""), "{m}");
        assert!(!m.contains("(at 1 2)"), "{m}");
    }

    #[test]
    fn a_refill_is_told_apart_from_an_outline_change() {
        let a = "(zone (net \"GND\") (uuid \"z\") (polygon (pts (xy 0 0) (xy 1 0) (xy 1 1))) (filled_polygon (layer \"F.Cu\") (pts (xy 0 0))))";
        let b = "(zone (net \"GND\") (uuid \"z\") (polygon (pts (xy 0 0) (xy 1 0) (xy 1 1))) (filled_polygon (layer \"F.Cu\") (pts (xy 0 1))))";
        let c = "(zone (net \"GND\") (uuid \"z\") (polygon (pts (xy 0 0) (xy 2 0) (xy 1 1))) (filled_polygon (layer \"F.Cu\") (pts (xy 0 1))))";
        assert!(merge::same_except(a, b, &["filled_polygon"]));
        assert!(!merge::same_except(a, c, &["filled_polygon"]));
    }
}
