//! `/download/{os}`: a stable link to the desktop app's newest release file for one platform.
//!
//! The site's download buttons point here instead of at a file name with a version in it, so they
//! never go stale after a release.  The newest release on GitHub is looked up at most every ten
//! minutes; when GitHub cannot be reached, or the platform has no file, the visitor lands on the
//! releases page instead.

use std::sync::Mutex;
use std::time::{Duration, Instant};

use axum::extract::{Path, State};
use axum::http::header;
use axum::response::{IntoResponse, Redirect, Response};

use crate::AppState;

/// The public repository the desktop app is released from.
pub const REPO: &str = "JunctionEDA/junction";
const TTL: Duration = Duration::from_secs(600);

#[derive(Clone, Default)]
struct Release {
    tag: String,       // "v2.2.0"
    published: String, // ISO date
    page: String,      // the release's page on GitHub
    assets: Vec<(String, String)>, // (file name, download address)
    /// (file name, size, SHA-256 hex) as GitHub reports them; a file without a digest is not offered as an update
    digests: Vec<(String, u64, String)>,
}

struct Cached {
    at: Instant,
    release: Release,
}

static CACHE: Mutex<Option<Cached>> = Mutex::new(None);

/// Which release file belongs to a platform: its name ends with the platform's suffix.
fn suffix(os: &str) -> Option<&'static str> {
    match os {
        "macos" | "mac" | "osx" => Some("-macos.dmg"),
        "windows" | "win" => Some("-windows-x64.exe"),
        "linux" => Some("-linux-x64.tar.gz"),
        _ => None,
    }
}

fn pick(assets: &[(String, String)], suffix: &str) -> Option<String> {
    assets.iter().find(|(name, _)| name.starts_with("Junction-") && name.ends_with(suffix)).map(|(_, url)| url.clone())
}

async fn latest_assets(state: &AppState) -> Option<Vec<(String, String)>> {
    latest_release(state).await.map(|r| r.assets)
}

async fn latest_release(state: &AppState) -> Option<Release> {
    if let Some(c) = CACHE.lock().ok()?.as_ref() {
        if c.at.elapsed() < TTL {
            return Some(c.release.clone());
        }
    }
    let http = reqwest::Client::builder()
        .user_agent("junction-server")
        .connect_timeout(Duration::from_secs(5))
        .timeout(Duration::from_secs(10))
        .build()
        .ok()?;
    let url = format!("{}/repos/{REPO}/releases/latest", state.cfg.github_api_url.trim_end_matches('/'));
    let fetched = async {
        let v: serde_json::Value = http.get(&url).header("Accept", "application/vnd.github+json").send().await.ok()?.error_for_status().ok()?.json().await.ok()?;
        let assets: Vec<(String, String)> = v["assets"]
            .as_array()?
            .iter()
            .filter_map(|a| Some((a["name"].as_str()?.to_string(), a["browser_download_url"].as_str()?.to_string())))
            .collect();
        let digests: Vec<(String, u64, String)> = v["assets"]
            .as_array()?
            .iter()
            .filter_map(|a| {
                let sha = a["digest"].as_str()?.strip_prefix("sha256:")?;
                (sha.len() == 64 && sha.bytes().all(|c| c.is_ascii_hexdigit())).then(|| (a["name"].as_str().unwrap_or_default().to_string(), a["size"].as_u64().unwrap_or(0), sha.to_ascii_lowercase()))
            })
            .collect();
        Some(Release {
            tag: v["tag_name"].as_str()?.to_string(),
            published: v["published_at"].as_str().unwrap_or_default().to_string(),
            page: v["html_url"].as_str().unwrap_or_default().to_string(),
            assets,
            digests,
        })
    }
    .await;
    match fetched {
        Some(release) => {
            if let Ok(mut c) = CACHE.lock() {
                *c = Some(Cached { at: Instant::now(), release: release.clone() });
            }
            Some(release)
        }
        // GitHub is down or rate limited: keep using what we had, however old.
        None => CACHE.lock().ok()?.as_ref().map(|c| c.release.clone()),
    }
}

/// GET /download/{os} (macos, windows, linux): redirect to that platform's newest release file.
pub async fn download(State(state): State<AppState>, Path(os): Path<String>) -> Response {
    let fallback = format!("https://github.com/{REPO}/releases/latest");
    let target = match suffix(&os.to_ascii_lowercase()) {
        Some(sfx) => latest_assets(&state).await.and_then(|a| pick(&a, sfx)).unwrap_or(fallback),
        None => fallback,
    };
    ([(header::CACHE_CONTROL, "no-store")], Redirect::to(&target)).into_response()
}

/// GET /api/desktop/latest: what the desktop app's update check asks at start-up.
///
/// `{version, release_date, details_url, downloads_url}`, the newest release's version without the
/// leading "v".  `downloads_url` is the stable `/download/{os}` link when the caller names its
/// platform (`?platform=macos|windows|linux`), else the releases page.  The app compares the version
/// with its own and only then shows its notice, so this never says whether an update is needed.
/// 503 when GitHub has never answered.
pub async fn latest(
    State(state): State<AppState>,
    axum::extract::Query(q): axum::extract::Query<std::collections::HashMap<String, String>>,
) -> Response {
    let Some(r) = latest_release(&state).await else {
        return (axum::http::StatusCode::SERVICE_UNAVAILABLE, [(header::CACHE_CONTROL, "no-store")], "release info unavailable").into_response();
    };
    let base = state.cfg.site_url.trim_end_matches('/');
    let platform = q.get("platform").map(|p| p.to_ascii_lowercase());
    let downloads_url = match platform.as_deref().and_then(|p| suffix(p).map(|_| p.to_string())) {
        Some(p) => format!("{base}/download/{p}"),
        None => format!("https://github.com/{REPO}/releases/latest"),
    };
    let details_url = if r.page.is_empty() { format!("https://github.com/{REPO}/releases/latest") } else { r.page.clone() };
    let body = serde_json::json!({
        "version": version_of(&r.tag),
        "release_date": r.published,
        "details_url": details_url,
        "downloads_url": downloads_url,
    });
    ([(header::CACHE_CONTROL, "public, max-age=300")], axum::Json(body)).into_response()
}

/// GET /api/desktop/update?platform=macos|windows|linux: the newest release's file for one platform, for the desktop's
/// automatic update (kicad/desktop_update.cpp).  `{manifest, signature}`: `manifest` is JSON text naming the version,
/// the file, its address, size and SHA-256 (GitHub's digest of the release asset), and `signature` is base64 Ed25519
/// over "junction-desktop-update\n" + that text under ENGINE_SIGNING_KEY, the key engine bundles are signed with
/// (junction-engine-host verify-update checks it, tools/engine-host/src/update.rs).  The prefix keeps an update
/// manifest from ever passing for an engine bundle's.  404 when there is nothing to offer; DESKTOP_UPDATES_PAUSED=1
/// stops offering (the desktop then only shows its notice).
pub async fn update(
    State(state): State<AppState>,
    axum::extract::Query(q): axum::extract::Query<std::collections::HashMap<String, String>>,
) -> Response {
    let none = |code: axum::http::StatusCode, msg: &'static str| (code, [(header::CACHE_CONTROL, "no-store")], msg).into_response();
    if std::env::var("DESKTOP_UPDATES_PAUSED").as_deref() == Ok("1") {
        return none(axum::http::StatusCode::NOT_FOUND, "desktop updates are paused");
    }
    let Ok(key) = std::env::var("ENGINE_SIGNING_KEY") else {
        return none(axum::http::StatusCode::NOT_FOUND, "this server does not sign desktop updates");
    };
    let platform = q.get("platform").map(|p| p.to_ascii_lowercase()).unwrap_or_default();
    let Some(sfx) = suffix(&platform) else {
        return none(axum::http::StatusCode::BAD_REQUEST, "unknown platform");
    };
    let Some(r) = latest_release(&state).await else {
        return none(axum::http::StatusCode::SERVICE_UNAVAILABLE, "release info unavailable");
    };
    match update_offer(&r, &platform, sfx, &key) {
        Some(body) => ([(header::CACHE_CONTROL, "public, max-age=300")], axum::Json(body)).into_response(),
        None => none(axum::http::StatusCode::NOT_FOUND, "the newest release has no signed file for this platform"),
    }
}

/// The text signed for a desktop update is this prefix followed by the manifest.
pub const UPDATE_DOMAIN: &str = "junction-desktop-update\n";

fn update_offer(r: &Release, platform: &str, sfx: &str, key: &str) -> Option<serde_json::Value> {
    let (file, size, sha) = r.digests.iter().find(|(name, size, _)| name.starts_with("Junction-") && name.ends_with(sfx) && *size > 0)?;
    let url = pick(&r.assets, sfx)?;
    if !url.starts_with("https://") {
        return None;
    }
    let manifest = serde_json::json!({
        "format": 1,
        "kind": "desktop-update",
        "version": version_of(&r.tag),
        "platform": platform,
        "file": file,
        "url": url,
        "size": size,
        "sha256": sha,
        "released": r.published,
        "notes": r.page,
    });
    let text = manifest.to_string();
    let signature = crate::engine_bundle::sign(format!("{UPDATE_DOMAIN}{text}").as_bytes(), key)?;
    Some(serde_json::json!({ "manifest": text, "signature": signature }))
}

/// "v2.2.0" -> "2.2.0".
fn version_of(tag: &str) -> &str {
    tag.strip_prefix('v').or_else(|| tag.strip_prefix('V')).unwrap_or(tag)
}

/// GET /download: the releases page, where every platform's file is listed.
pub async fn releases() -> Response {
    Redirect::to(&format!("https://github.com/{REPO}/releases/latest")).into_response()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn picks_each_platform_file() {
        let assets: Vec<(String, String)> = ["Junction-2.1.4-linux-x64.tar.gz", "Junction-2.1.4-macos.dmg", "Junction-2.1.4-windows-x64.exe"]
            .iter()
            .map(|n| (n.to_string(), format!("https://example.test/{n}")))
            .collect();
        assert_eq!(pick(&assets, suffix("macos").unwrap()).unwrap(), "https://example.test/Junction-2.1.4-macos.dmg");
        assert_eq!(pick(&assets, suffix("windows").unwrap()).unwrap(), "https://example.test/Junction-2.1.4-windows-x64.exe");
        assert_eq!(pick(&assets, suffix("linux").unwrap()).unwrap(), "https://example.test/Junction-2.1.4-linux-x64.tar.gz");
        assert!(suffix("amiga").is_none());
    }

    #[test]
    fn signs_an_update_offer() {
        use base64::Engine as _;
        use ed25519_dalek::{Signature, SigningKey, Verifier};
        let b64 = base64::engine::general_purpose::STANDARD;
        let sk = SigningKey::from_bytes(&[3u8; 32]);
        let sha = "ab".repeat(32);
        let r = Release {
            tag: "v9.9.9".into(),
            published: "2026-12-26T00:00:00Z".into(),
            page: "https://github.com/x/releases/tag/v9.9.9".into(),
            assets: vec![("Junction-9.9.9-macos.dmg".into(), "https://example.test/Junction-9.9.9-macos.dmg".into())],
            digests: vec![("Junction-9.9.9-macos.dmg".into(), 42, sha.clone())],
        };
        let body = update_offer(&r, "macos", suffix("macos").unwrap(), &b64.encode(sk.to_bytes())).unwrap();
        let text = body["manifest"].as_str().unwrap();
        let m: serde_json::Value = serde_json::from_str(text).unwrap();
        assert_eq!(m["version"], "9.9.9");
        assert_eq!(m["kind"], "desktop-update");
        assert_eq!(m["sha256"], sha);
        assert_eq!(m["size"], 42);
        let sig = Signature::from_slice(&b64.decode(body["signature"].as_str().unwrap()).unwrap()).unwrap();
        assert!(sk.verifying_key().verify(format!("{UPDATE_DOMAIN}{text}").as_bytes(), &sig).is_ok());
        assert!(sk.verifying_key().verify(text.as_bytes(), &sig).is_err(), "the bare manifest is not what is signed");
        assert!(update_offer(&r, "windows", suffix("windows").unwrap(), &b64.encode(sk.to_bytes())).is_none());
    }

    #[test]
    fn version_drops_the_v() {
        assert_eq!(version_of("v2.2.0"), "2.2.0");
        assert_eq!(version_of("2.2.0"), "2.2.0");
    }
}
