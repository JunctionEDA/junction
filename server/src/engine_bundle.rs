//! The desktop's engine bundle: the two KiCad engine modules the web editor runs, as the desktop's engine host
//! (tools/engine-host) runs them, so a desktop takes the newest engine without a reinstall.
//!
//! scripts/build-engine.mjs writes the bundle (static/dist/engine-desktop: the modules, their .js files and
//! manifest.json naming each file's SHA-256).  When the server starts it signs manifest.json with Ed25519 under
//! ENGINE_SIGNING_KEY (base64 of the 32-byte secret; `junction-engine-host keygen` makes a pair, and the public half
//! is built into the host, tools/engine-host/src/bundle.rs).  Without the key no bundle is offered: a desktop keeps
//! the engine it was installed with.
//!
//!   GET /api/desktop/engine?abi=5&sch_abi=1&offer=2   what the desktop asks at start-up: the signed manifest and where the
//!                                                     files are, or 404 when there is nothing for its interfaces
//!   GET /api/desktop/engine/files/{name}              one file of the bundle (gzip-compressed when the caller takes it)

use std::path::PathBuf;
use std::sync::OnceLock;

use axum::extract::{Path, Query, State};
use axum::http::{header, HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use base64::Engine as _;
use ed25519_dalek::{Signer, SigningKey};
use serde_json::{json, Value};

use crate::AppState;

struct Bundle {
    dir: PathBuf,
    manifest_text: String,
    manifest: Value,
    signature: Option<String>,
}

fn bundle_dir() -> Option<PathBuf> {
    let tries: Vec<PathBuf> = vec![
        "static/dist/engine-desktop".into(),
        concat!(env!("CARGO_MANIFEST_DIR"), "/static/dist/engine-desktop").into(),
        "/usr/local/share/kicad-collab/engine-desktop".into(),
    ];
    tries.into_iter().find(|d| d.join("manifest.json").is_file())
}

/// base64 of an Ed25519 signature of `text` by the 32-byte secret `key_b64`.
pub fn sign(text: &[u8], key_b64: &str) -> Option<String> {
    let b64 = base64::engine::general_purpose::STANDARD;
    let key: [u8; 32] = b64.decode(key_b64.trim()).ok()?.try_into().ok()?;
    Some(b64.encode(SigningKey::from_bytes(&key).sign(text).to_bytes()))
}

fn bundle() -> Option<&'static Bundle> {
    static B: OnceLock<Option<Bundle>> = OnceLock::new();
    B.get_or_init(|| {
        let dir = bundle_dir()?;
        let manifest_text = std::fs::read_to_string(dir.join("manifest.json")).ok()?;
        let manifest: Value = serde_json::from_str(&manifest_text).ok()?;
        let signature = std::env::var("ENGINE_SIGNING_KEY").ok().and_then(|k| sign(manifest_text.as_bytes(), &k));
        if signature.is_none() {
            tracing::info!("desktop engine bundle {} is not offered: ENGINE_SIGNING_KEY is not set (or not a key)", manifest["version"]);
        }
        Some(Bundle { dir, manifest_text, manifest, signature })
    })
    .as_ref()
}

fn none(msg: &str) -> Response {
    (StatusCode::NOT_FOUND, [(header::CACHE_CONTROL, "public, max-age=300")], axum::Json(json!({ "error": msg }))).into_response()
}

/// GET /api/desktop/engine?abi=&sch_abi=&offer=2 (desktops without offer=2 crash on an offer: never offered one)
pub async fn manifest(State(state): State<AppState>, Query(q): Query<std::collections::HashMap<String, String>>) -> Response {
    // ENGINE_OFFER_PAUSED=1 stops offering without touching the signing key (kept for emergencies: desktops before 2.4.2 are never offered one, see offer=2 below)
    if std::env::var("ENGINE_OFFER_PAUSED").is_ok_and(|v| !v.is_empty() && v != "0") {
        return none("engine updates are paused");
    }
    // Desktops before 2.4.2 crash on any offer (they iterate a freed json temporary) and do not send offer=2.
    if q.get("offer").and_then(|v| v.parse::<u64>().ok()).unwrap_or(0) < 2 {
        return none("this desktop version takes engine updates once it is updated to 2.4.2 or later");
    }
    let Some(b) = bundle() else { return none("this server has no desktop engine") };
    let Some(sig) = &b.signature else { return none("this server does not sign engine bundles") };
    let want = |k: &str| q.get(k).and_then(|v| v.parse::<u64>().ok());
    let (abi, sch) = (b.manifest["abi"].as_u64().unwrap_or(0), b.manifest["sch_abi"].as_u64().unwrap_or(0));
    if want("abi").is_some_and(|w| w != abi) || want("sch_abi").is_some_and(|w| w != sch) {
        return (StatusCode::NOT_FOUND, [(header::CACHE_CONTROL, "public, max-age=300")],
            axum::Json(json!({ "error": "the engine here speaks other interfaces than this desktop; a newer desktop release takes it", "abi": abi, "sch_abi": sch }))).into_response();
    }
    let base = state.cfg.site_url.trim_end_matches('/');
    let mut files = serde_json::Map::new();
    if let Some(m) = b.manifest["files"].as_object() {
        for (name, e) in m {
            let sha = e["sha256"].as_str().unwrap_or("");
            files.insert(name.clone(), json!({ "sha256": sha, "size": e["size"], "url": format!("{base}/api/desktop/engine/files/{name}?v={}", &sha[..sha.len().min(16)]) }));
        }
    }
    let body = json!({
        "version": b.manifest["version"], "abi": abi, "sch_abi": sch, "kicad": b.manifest["kicad"],
        "manifest": b.manifest_text, "signature": sig, "files": files,
    });
    ([(header::CACHE_CONTROL, "public, max-age=300")], axum::Json(body)).into_response()
}

/// GET /api/desktop/engine/files/{name}
pub async fn file(Path(name): Path<String>, headers: HeaderMap) -> Response {
    let Some(b) = bundle() else { return StatusCode::NOT_FOUND.into_response() };
    if b.manifest["files"].get(&name).is_none() {
        return StatusCode::NOT_FOUND.into_response();
    }
    let kind = if name.ends_with(".wasm") { "application/wasm" } else { "application/javascript; charset=utf-8" };
    let takes_gzip = headers.get(header::ACCEPT_ENCODING).and_then(|v| v.to_str().ok()).is_some_and(|v| v.split(',').any(|e| e.trim().split(';').next() == Some("gzip")));
    if takes_gzip {
        if let Ok(body) = tokio::fs::read(b.dir.join(format!("{name}.gz"))).await {
            return ([(header::CONTENT_TYPE, kind), (header::CONTENT_ENCODING, "gzip"), (header::VARY, "Accept-Encoding"), (header::CACHE_CONTROL, "public, max-age=86400")], body).into_response();
        }
    }
    match tokio::fs::read(b.dir.join(&name)).await {
        Ok(body) => ([(header::CONTENT_TYPE, kind), (header::CACHE_CONTROL, "public, max-age=86400")], body).into_response(),
        Err(_) => StatusCode::NOT_FOUND.into_response(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use ed25519_dalek::{Signature, Verifier, VerifyingKey};

    #[test]
    fn signs_what_the_host_checks() {
        let b64 = base64::engine::general_purpose::STANDARD;
        let secret = [7u8; 32];
        let sig = sign(b"{\"format\":1}", &b64.encode(secret)).unwrap();
        let vk: VerifyingKey = SigningKey::from_bytes(&secret).verifying_key();
        let sig = Signature::from_slice(&b64.decode(sig).unwrap()).unwrap();
        assert!(vk.verify(b"{\"format\":1}", &sig).is_ok());
        assert!(sign(b"x", "not a key").is_none());
    }
}
