//! The newest release of the desktop app, as the site's download buttons and the app's own update check see it.
//!
//! `/download/{os}` is a stable link to that release's file for one system.  The site's download
//! buttons point here instead of at a file name with a version in it, so they never go stale after a
//! release.  The newest release on GitHub is looked up at most every ten minutes; when GitHub cannot
//! be reached, or the system has no file, the visitor lands on the releases page instead.
//!
//! `/api/desktop/latest` and `/api/desktop/update` are what the app asks.  Apps in the field ask
//! these for years: answers may gain fields, but the ones here must keep their meaning.  To withdraw
//! a bad release, mark it as a pre-release on GitHub (or delete it): everything here goes back to
//! the one before it within ten minutes.

use std::collections::HashMap;
use std::future::Future;
use std::time::{Duration, Instant};

use axum::extract::{Path, Query, State};
use axum::http::{header, StatusCode};
use axum::response::{IntoResponse, Redirect, Response};
use serde_json::{json, Value};
use tokio::sync::Mutex;

use crate::AppState;

/// The public repository the desktop app is released from.
pub const REPO: &str = "JunctionEDA/junction";
const TTL: Duration = Duration::from_secs(600);
/// How soon GitHub is asked again after it did not answer (it allows 60 questions an hour without a token).
const RETRY: Duration = Duration::from_secs(120);

#[derive(Clone, Debug, Default)]
struct Release {
    tag: String,       // "v2.2.0"
    published: String, // ISO date
    page: String,      // the release's page on GitHub
    files: Vec<File>,
}

/// One file of a release, uploaded in full.
#[derive(Clone, Debug, Default)]
struct File {
    name: String,
    url: String,
    size: u64,
    /// SHA-256 in hex as GitHub reports it.  Empty when it does not: such a file can be downloaded, but is not
    /// offered as an update.
    sha256: String,
}

struct Cache {
    release: Option<Release>,
    /// when GitHub is asked again
    next: Option<Instant>,
}

static CACHE: Mutex<Cache> = Mutex::const_new(Cache { release: None, next: None });

/// One system the app is released for: the processor its file is built for, and how the file's name ends.
#[derive(Debug, PartialEq)]
struct Target {
    os: &'static str,
    arch: &'static str,
    suffix: &'static str,
}

const TARGETS: [Target; 3] = [
    Target { os: "macos", arch: "arm64", suffix: "-macos.dmg" },
    Target { os: "windows", arch: "x86_64", suffix: "-windows-x64.exe" },
    Target { os: "linux", arch: "x86_64", suffix: "-linux-x64.tar.gz" },
];

/// The target for a system, and for a processor when the caller names one (else the system's first in the list).
fn target(os: &str, arch: Option<&str>) -> Option<&'static Target> {
    let os = os.to_ascii_lowercase();
    let os = match os.as_str() {
        "mac" | "osx" => "macos",
        "win" => "windows",
        other => other,
    };
    let arch = arch.map(str::to_ascii_lowercase).filter(|a| !a.is_empty());
    let arch = arch.as_deref().map(|a| match a {
        "aarch64" => "arm64",
        "x64" | "amd64" => "x86_64",
        other => other,
    });
    TARGETS.iter().find(|t| t.os == os && arch.is_none_or(|a| a == t.arch))
}

fn pick<'a>(r: &'a Release, t: &Target) -> Option<&'a File> {
    r.files.iter().find(|f| f.name.starts_with("Junction-") && f.name.ends_with(t.suffix))
}

/// GitHub's answer about its newest release.  None when it is not a published release: whatever was the newest
/// before stays it.  A file still being uploaded is left out, as if the release did not have it.
fn parse_release(v: &Value) -> Option<Release> {
    if v["draft"] == true || v["prerelease"] == true {
        return None;
    }
    let files = v["assets"]
        .as_array()?
        .iter()
        .filter(|a| a["state"].as_str().is_none_or(|s| s == "uploaded"))
        .filter_map(|a| {
            let sha = a["digest"].as_str().and_then(|d| d.strip_prefix("sha256:")).unwrap_or_default();
            let sha = if sha.len() == 64 && sha.bytes().all(|c| c.is_ascii_hexdigit()) { sha.to_ascii_lowercase() } else { String::new() };
            Some(File {
                name: a["name"].as_str()?.to_string(),
                url: a["browser_download_url"].as_str()?.to_string(),
                size: a["size"].as_u64().unwrap_or(0),
                sha256: sha,
            })
        })
        .collect();
    Some(Release {
        tag: v["tag_name"].as_str()?.to_string(),
        published: v["published_at"].as_str().unwrap_or_default().to_string(),
        page: v["html_url"].as_str().unwrap_or_default().to_string(),
        files,
    })
}

async fn fetch_latest(api: &str) -> Option<Release> {
    let http = reqwest::Client::builder()
        .user_agent("junction-server")
        .connect_timeout(Duration::from_secs(5))
        .timeout(Duration::from_secs(10))
        .build()
        .ok()?;
    let url = format!("{}/repos/{REPO}/releases/latest", api.trim_end_matches('/'));
    let v: Value = http.get(&url).header("Accept", "application/vnd.github+json").send().await.ok()?.error_for_status().ok()?.json().await.ok()?;
    parse_release(&v)
}

/// The cached release, or what `fetch` finds when it is time to ask again: one request asks, and those that come
/// meanwhile wait for its answer.  When GitHub is down, refuses (rate limit) or answers nonsense, the last good
/// answer stays, however old: it still names a real release and its files.
async fn cached(cache: &Mutex<Cache>, now: Instant, fetch: impl Future<Output = Option<Release>>) -> Option<Release> {
    let mut c = cache.lock().await;
    if c.next.is_none_or(|t| now >= t) {
        let found = fetch.await;
        c.next = Some(now + if found.is_some() { TTL } else { RETRY });
        c.release = found.or(c.release.take());
    }
    c.release.clone()
}

async fn latest_release(state: &AppState) -> Option<Release> {
    let fetch = async {
        let found = fetch_latest(&state.cfg.github_api_url).await;
        if found.is_none() {
            tracing::warn!("GitHub did not name the newest desktop release; desktops hear of the last one it named, if any");
        }
        found
    };
    cached(&CACHE, Instant::now(), fetch).await
}

fn releases_page() -> String {
    format!("https://github.com/{REPO}/releases/latest")
}

/// An answer that is not 200, with a sentence the app can show.
fn refuse(code: StatusCode, why: &str) -> Response {
    (code, [(header::CACHE_CONTROL, "no-store")], axum::Json(json!({ "error": why }))).into_response()
}

/// DESKTOP_UPDATES_PAUSED=1: desktops still hear of a new release but are not given it to install by themselves.
fn paused() -> bool {
    std::env::var("DESKTOP_UPDATES_PAUSED").is_ok_and(|v| !v.is_empty() && v != "0")
}

/// GET /download/{os} (macos, windows, linux): redirect to that system's newest release file.
pub async fn download(State(state): State<AppState>, Path(os): Path<String>) -> Response {
    let found = match target(&os, None) {
        Some(t) => latest_release(&state).await.and_then(|r| pick(&r, t).map(|f| f.url.clone())),
        None => None,
    };
    ([(header::CACHE_CONTROL, "no-store")], Redirect::to(&found.unwrap_or_else(releases_page))).into_response()
}

/// GET /api/desktop/latest?platform=macos|windows|linux[&arch=arm64|x86_64][&from=2.4.5]: what the desktop app's update
/// check asks at start-up, and once a day while it stays open.
///
/// `{version, release_date, details_url, downloads_url, automatic}`, the newest release's version without the leading "v".
/// `downloads_url` is the stable `/download/{os}` link when the caller names its platform, else the releases page.
/// `automatic` says whether `update` below hands that release out now.  While it does not (updates are paused, or
/// GitHub names no SHA-256 yet), the app offers the download page and holds back a copy it has ready.
/// The app compares the version with its own, so this never says whether an update is needed.  404 while the newest
/// release has no file for the platform or processor, 503 when GitHub has never answered.
pub async fn latest(State(state): State<AppState>, Query(q): Query<HashMap<String, String>>) -> Response {
    let key = std::env::var("ENGINE_SIGNING_KEY").ok();
    latest_answer(latest_release(&state).await.as_ref(), &q, &state.cfg.site_url, key.as_deref(), paused())
}

fn latest_answer(r: Option<&Release>, q: &HashMap<String, String>, site: &str, key: Option<&str>, paused: bool) -> Response {
    let Some(r) = r else {
        return refuse(StatusCode::SERVICE_UNAVAILABLE, "The newest release could not be looked up.");
    };
    let arch = q.get("arch").map(String::as_str);
    let system = q.get("platform").and_then(|p| target(p, None));
    let own = q.get("platform").and_then(|p| target(p, arch));
    if system.is_some() && own.is_none() {
        return refuse(StatusCode::NOT_FOUND, "There is no release for this computer's processor.");
    }
    let downloads_url = match own {
        // never announce a release this system cannot get yet
        Some(t) if pick(r, t).is_none() => return refuse(StatusCode::NOT_FOUND, "The newest release has no file for this system yet."),
        Some(t) => format!("{}/download/{}", site.trim_end_matches('/'), t.os),
        None => releases_page(),
    };
    let body = json!({
        "version": version_of(&r.tag),
        "release_date": r.published,
        "details_url": if r.page.is_empty() { releases_page() } else { r.page.clone() },
        "downloads_url": downloads_url,
        "automatic": !paused && own.zip(key).is_some_and(|(t, k)| update_offer(r, t, k).is_some()),
    });
    // no-store here and in update_answer: with copies kept on the way the two could name different releases
    ([(header::CACHE_CONTROL, "no-store")], axum::Json(body)).into_response()
}

/// GET /api/desktop/update?platform=macos|windows|linux[&arch=arm64|x86_64][&from=2.4.5]: the newest release's file
/// for one platform, for the desktop's automatic update (kicad/desktop_update.cpp).
///
/// `{manifest, signature}`: `manifest` is JSON text naming the version, the file, its address, size and SHA-256
/// (GitHub's digest of the release asset), and `signature` is base64 Ed25519 over "junction-desktop-update\n" + that
/// text under ENGINE_SIGNING_KEY, the key engine bundles are signed with (junction-engine-host verify-update checks
/// it, tools/engine-host/src/update.rs).  The prefix keeps an update manifest from ever passing for an engine
/// bundle's, or the other way round.
///
/// Anything but 200 is `{error}`, a sentence: 404 when there is nothing to offer this caller (updates are paused, no
/// file for its processor, a file GitHub gives no SHA-256 for), 503 when GitHub has never answered.  `from` is the
/// caller's version.  It is not used or stored: it is there so that an old version can one day be offered a release it
/// can still install.
pub async fn update(State(state): State<AppState>, Query(q): Query<HashMap<String, String>>) -> Response {
    let key = std::env::var("ENGINE_SIGNING_KEY").ok();
    update_answer(latest_release(&state).await.as_ref(), &q, key.as_deref(), paused())
}

fn update_answer(r: Option<&Release>, q: &HashMap<String, String>, key: Option<&str>, paused: bool) -> Response {
    if paused {
        return refuse(StatusCode::NOT_FOUND, "Automatic updates are paused.");
    }
    let Some(key) = key else {
        return refuse(StatusCode::NOT_FOUND, "This server does not sign updates.");
    };
    let platform = q.get("platform").map(String::as_str).unwrap_or_default();
    if target(platform, None).is_none() {
        return refuse(StatusCode::BAD_REQUEST, "Unknown platform.");
    }
    let Some(t) = target(platform, q.get("arch").map(String::as_str)) else {
        return refuse(StatusCode::NOT_FOUND, "There is no release for this computer's processor.");
    };
    let Some(r) = r else {
        return refuse(StatusCode::SERVICE_UNAVAILABLE, "The newest release could not be looked up.");
    };
    match update_offer(r, t, key) {
        Some(body) => ([(header::CACHE_CONTROL, "no-store")], axum::Json(body)).into_response(),
        None => refuse(StatusCode::NOT_FOUND, "The newest release has no file for this system yet."),
    }
}

/// The text signed for a desktop update is this prefix followed by the manifest.
pub const UPDATE_DOMAIN: &str = "junction-desktop-update\n";

fn update_offer(r: &Release, t: &Target, key: &str) -> Option<Value> {
    let version = version_of(&r.tag);
    let f = pick(r, t)?;
    // The file must be this version's: an older one attached by mistake would install, still be older than the
    // release, and be installed again and again.
    if f.name != format!("Junction-{version}{}", t.suffix) || f.size == 0 || f.sha256.is_empty() || !f.url.starts_with("https://") {
        return None;
    }
    let manifest = json!({
        "format": 1,
        "kind": "desktop-update",
        "version": version,
        "platform": t.os,
        "file": f.name,
        "url": f.url,
        "size": f.size,
        "sha256": f.sha256,
        "released": r.published,
        "notes": r.page,
    });
    let text = manifest.to_string();
    let signature = crate::engine_bundle::sign(format!("{UPDATE_DOMAIN}{text}").as_bytes(), key)?;
    Some(json!({ "manifest": text, "signature": signature }))
}

/// "v2.2.0" -> "2.2.0".
fn version_of(tag: &str) -> &str {
    tag.strip_prefix('v').or_else(|| tag.strip_prefix('V')).unwrap_or(tag)
}

/// GET /download: the releases page, where every platform's file is listed.
pub async fn releases() -> Response {
    Redirect::to(&releases_page()).into_response()
}

#[cfg(test)]
mod tests {
    use super::*;
    use base64::Engine as _;
    use ed25519_dalek::{Signature, SigningKey, Verifier};

    const B64: base64::engine::GeneralPurpose = base64::engine::general_purpose::STANDARD;

    fn key() -> SigningKey {
        SigningKey::from_bytes(&[3u8; 32])
    }

    fn secret() -> String {
        B64.encode(key().to_bytes())
    }

    /// GitHub's answer for release 9.9.9 with a file for each system.
    fn github() -> Value {
        let asset = |name: &str, n: u8| {
            json!({ "name": name, "state": "uploaded", "size": 40 + n as u64, "digest": format!("sha256:{}", format!("{n:02X}").repeat(32)),
                    "browser_download_url": format!("https://example.test/v9.9.9/{name}") })
        };
        json!({
            "tag_name": "v9.9.9", "draft": false, "prerelease": false, "published_at": "2026-12-26T00:00:00Z", "html_url": "https://example.test/tag/v9.9.9",
            "assets": [asset("Junction-9.9.9-linux-x64.tar.gz", 1), asset("Junction-9.9.9-macos.dmg", 2), asset("Junction-9.9.9-windows-x64.exe", 0xab)],
        })
    }

    fn release() -> Release {
        parse_release(&github()).unwrap()
    }

    fn q(pairs: &[(&str, &str)]) -> HashMap<String, String> {
        pairs.iter().map(|(k, v)| (k.to_string(), v.to_string())).collect()
    }

    async fn read(r: Response) -> (u16, Value) {
        let code = r.status().as_u16();
        assert_eq!(r.headers()[header::CACHE_CONTROL], "no-store");
        (code, serde_json::from_slice(&axum::body::to_bytes(r.into_body(), 1 << 20).await.unwrap()).unwrap())
    }

    #[test]
    fn picks_each_platform_file() {
        let r = release();
        let url = |os: &str| pick(&r, target(os, None).unwrap()).unwrap().url.clone();
        assert_eq!(url("macos"), "https://example.test/v9.9.9/Junction-9.9.9-macos.dmg");
        assert_eq!(url("Windows"), "https://example.test/v9.9.9/Junction-9.9.9-windows-x64.exe");
        assert_eq!(url("linux"), "https://example.test/v9.9.9/Junction-9.9.9-linux-x64.tar.gz");
        assert_eq!(target("osx", None).unwrap().os, "macos");
        assert_eq!(target("win", Some("amd64")).unwrap().os, "windows");
        assert_eq!(target("macos", Some("aarch64")), target("macos", None));
        assert_eq!(target("linux", Some("")), target("linux", None));
        assert!(target("macos", Some("x86_64")).is_none());
        assert!(target("windows", Some("arm64")).is_none());
        assert!(target("amiga", None).is_none());
    }

    #[tokio::test]
    async fn signs_an_update_offer() {
        for (os, arch, file, sha, size) in [
            ("macos", "arm64", "Junction-9.9.9-macos.dmg", "02", 42),
            ("windows", "x86_64", "Junction-9.9.9-windows-x64.exe", "ab", 40 + 0xab),
            ("linux", "x86_64", "Junction-9.9.9-linux-x64.tar.gz", "01", 41),
        ] {
            let (code, body) = read(update_answer(Some(&release()), &q(&[("platform", os), ("arch", arch), ("from", "2.4.5")]), Some(&secret()), false)).await;
            assert_eq!(code, 200, "{body}");
            let text = body["manifest"].as_str().unwrap();
            let m: Value = serde_json::from_str(text).unwrap();
            assert_eq!(m["format"], 1);
            assert_eq!(m["kind"], "desktop-update");
            assert_eq!(m["version"], "9.9.9");
            assert_eq!(m["platform"], os);
            assert_eq!(m["file"], file);
            assert_eq!(m["url"], format!("https://example.test/v9.9.9/{file}"));
            assert_eq!(m["sha256"], sha.repeat(32));
            assert_eq!(m["size"], size);
            assert!(!text.contains("2.4.5"), "nothing about the caller is signed");
            let sig = Signature::from_slice(&B64.decode(body["signature"].as_str().unwrap()).unwrap()).unwrap();
            assert!(key().verifying_key().verify(format!("{UPDATE_DOMAIN}{text}").as_bytes(), &sig).is_ok());
            assert!(key().verifying_key().verify(text.as_bytes(), &sig).is_err(), "the bare manifest is not what is signed");
        }
    }

    #[tokio::test]
    async fn refuses_with_a_sentence() {
        let r = release();
        let ask = |pairs: &[(&str, &str)], key: Option<&str>, paused: bool| read(update_answer(Some(&r), &q(pairs), key, paused));
        let k = secret();
        let k = Some(k.as_str());
        // without `arch` the system's file is offered
        assert_eq!(ask(&[("platform", "macos")], k, false).await.0, 200);
        for (got, code, why) in [
            (ask(&[("platform", "macos")], k, true).await, 404, "paused"),
            (ask(&[("platform", "macos")], None, false).await, 404, "sign"),
            (ask(&[("platform", "macos")], Some("not a key"), false).await, 404, "no file"),
            (ask(&[("platform", "macos"), ("arch", "x86_64")], k, false).await, 404, "processor"),
            (ask(&[("platform", "linux"), ("arch", "arm64")], k, false).await, 404, "processor"),
            (ask(&[("platform", "amiga")], k, false).await, 400, "Unknown"),
            (ask(&[], k, false).await, 400, "Unknown"),
            (read(update_answer(None, &q(&[("platform", "macos")]), k, false)).await, 503, "looked up"),
        ] {
            assert_eq!(got.0, code, "{}", got.1);
            assert!(got.1["error"].as_str().unwrap().contains(why), "{}", got.1);
        }
    }

    #[tokio::test]
    async fn never_offers_a_release_half_way() {
        let k = secret();
        let ask = |v: Value| {
            let k = k.clone();
            async move {
                let r = parse_release(&v).unwrap();
                let p = q(&[("platform", "windows")]);
                let latest = read(latest_answer(Some(&r), &p, "https://site.test", Some(&k), false)).await;
                let update = read(update_answer(Some(&r), &p, Some(&k), false)).await.0;
                // the app stages what is `automatic`, so that has to be true exactly when there is an offer
                assert_eq!(latest.1["automatic"] == true, update == 200);
                (latest.0, update)
            }
        };
        assert_eq!(ask(github()).await, (200, 200));
        // still uploading, or not there: not announced, not offered
        let mut v = github();
        v["assets"][2]["state"] = json!("starter");
        assert_eq!(ask(v).await, (404, 404));
        let mut v = github();
        v["assets"].as_array_mut().unwrap().pop();
        assert_eq!(ask(v).await, (404, 404));
        // no digest (yet), an empty file, another version's file, no https: can be fetched by hand, not by itself
        for (field, value) in [
            ("digest", Value::Null),
            ("digest", json!("sha256:12")),
            ("digest", json!(format!("sha512:{}", "ab".repeat(32)))),
            ("size", json!(0)),
            ("name", json!("Junction-9.9.8-windows-x64.exe")),
            ("browser_download_url", json!("http://example.test/x.exe")),
        ] {
            let mut v = github();
            v["assets"][2][field] = value.clone();
            assert_eq!(ask(v).await, (200, 404), "{field} {value}");
        }
        // a draft or a pre-release is not the newest release, whatever GitHub answers
        for field in ["draft", "prerelease"] {
            let mut v = github();
            v[field] = json!(true);
            assert!(parse_release(&v).is_none(), "{field}");
        }
        assert!(parse_release(&json!({ "message": "API rate limit exceeded" })).is_none());
    }

    #[tokio::test]
    async fn latest_names_the_release_and_where_to_get_it() {
        let r = release();
        let k = secret();
        let ask = |pairs: &[(&str, &str)]| read(latest_answer(Some(&r), &q(pairs), "https://site.test/", Some(&k), false));
        let (code, b) = ask(&[("platform", "macos"), ("arch", "arm64"), ("from", "2.4.5")]).await;
        assert_eq!(code, 200);
        assert_eq!(b, json!({ "version": "9.9.9", "release_date": "2026-12-26T00:00:00Z", "details_url": "https://example.test/tag/v9.9.9",
                              "downloads_url": "https://site.test/download/macos", "automatic": true }));
        let (code, b) = ask(&[("platform", "macos"), ("arch", "x86_64")]).await;
        assert!(code == 404 && b["error"].as_str().unwrap().contains("processor"), "{b}");
        // paused, or a server without a key: still announced, not handed out
        for (key, paused) in [(Some(k.as_str()), true), (None, false)] {
            let b = read(latest_answer(Some(&r), &q(&[("platform", "macos")]), "https://site.test", key, paused)).await.1;
            assert_eq!((&b["version"], &b["automatic"]), (&json!("9.9.9"), &json!(false)));
        }
        assert_eq!(ask(&[]).await.1["downloads_url"], releases_page());
        assert_eq!(read(latest_answer(None, &q(&[]), "https://site.test", Some(&k), false)).await.0, 503);
    }

    #[tokio::test]
    async fn keeps_the_last_answer_when_github_does_not_give_one() {
        let cache = Mutex::const_new(Cache { release: None, next: None });
        let t0 = Instant::now();
        let asked = std::cell::Cell::new(0);
        // what the app hears `s` seconds in, when GitHub would answer `github`
        let ask = |s: u64, github: Option<&str>| {
            let found = github.map(|t| Release { tag: t.into(), ..Default::default() });
            let (cache, asked) = (&cache, &asked);
            async move {
                let fetch = async {
                    asked.set(asked.get() + 1);
                    tokio::task::yield_now().await;
                    found
                };
                cached(cache, t0 + Duration::from_secs(s), fetch).await.map(|r| r.tag).unwrap_or_default()
            }
        };
        // never answered: nothing to say, and GitHub is left alone for two minutes
        assert_eq!(ask(0, None).await, "");
        assert_eq!(ask(119, Some("v1")).await, "");
        assert_eq!(ask(120, Some("v1")).await, "v1");
        // fresh for ten minutes
        assert_eq!(ask(719, Some("v2")).await, "v1");
        assert_eq!(asked.get(), 2);
        // down when it is time to ask again: the last answer stays
        assert_eq!(ask(720, None).await, "v1");
        assert_eq!(ask(839, Some("v2")).await, "v1");
        assert_eq!(ask(840, Some("v2")).await, "v2");
        assert_eq!(asked.get(), 4);
        // several at once: one asks
        assert_eq!(tokio::join!(ask(1440, Some("v3")), ask(1440, None), ask(1441, None)), ("v3".into(), "v3".into(), "v3".into()));
        assert_eq!(asked.get(), 5);
    }

    #[tokio::test]
    async fn asks_github_for_its_newest_release() {
        use axum::routing::get;
        let app = axum::Router::new()
            .route("/ok/repos/JunctionEDA/junction/releases/latest", get(|| async { axum::Json(github()) }))
            .route("/limited/repos/JunctionEDA/junction/releases/latest", get(|| async { (StatusCode::FORBIDDEN, axum::Json(json!({ "message": "API rate limit exceeded" }))) }))
            .route("/broken/repos/JunctionEDA/junction/releases/latest", get(|| async { "<html>Unicorn!</html>" }));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        assert_eq!(fetch_latest(&format!("{base}/ok/")).await.unwrap().tag, "v9.9.9");
        for bad in ["limited", "broken", "missing"] {
            assert!(fetch_latest(&format!("{base}/{bad}")).await.is_none(), "{bad}");
        }
    }

    #[test]
    fn version_drops_the_v() {
        assert_eq!(version_of("v2.2.0"), "2.2.0");
        assert_eq!(version_of("2.2.0"), "2.2.0");
    }
}
