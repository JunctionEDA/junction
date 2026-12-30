//! The enclosure from Onshape.  The linked document has the board in one Part Studio; people model the case around it
//! there, in another Part Studio, or in an assembly.  This module lists those tabs and exports one as a STEP file
//! without the board's own bodies; what becomes of the file is the editor's work (the mechanical CAD's
//! web/domains/assembly/mcp/onshape-enclosure.ts, run by `mcad_exchange {action:"onshape", do:"enclosure"}`).
//!
//! - `GET /api/projects/{id}/onshape/{linkId}/tabs` -> `{ tabs: [{ id, name, type: "partstudio"|"assembly", board }] }`
//! - `POST /api/projects/{id}/onshape/{linkId}/enclosure { elementId, type }` -> `{ exportId, name, bytes, place, lost?, skip, more }`,
//!   the file at `GET /api/exports/{exportId}`; or `{ pending: true }` when Onshape is not done after a minute and a
//!   half: the same request again waits for the same export.
//!   - `place`: where the board is in the file, as three rows of four numbers (a rotation, and a shift in mm) that take
//!     the board's own frame to the file's; null when that cannot be told, and `lost` says why ("absent", "tilted").
//!   - `skip`: names of the bodies in the file that are the board's (an assembly is exported whole), one per body.
//!   - `more`: the Part Studio has more parts than the read-back names, so some are not in the file.
//!
//! For tests: KC_ONSHAPE_STEP_PACE multiplies the pauses between two looks at an export (0.05: twenty times as fast).
//!
//! What it costs in calls: a Part Studio 1 to ask what is there (2 in a tab other than the board's, to see where the
//! board is), an assembly 2; then 1 to start, one for each time it is asked whether it is done (2 to 7), and the file.

use std::collections::{HashMap, HashSet};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

use axum::extract::{Path, State};
use axum::http::StatusCode;
use axum::routing::{get, post};
use axum::{Json, Router};
use reqwest::Method;
use serde::Deserialize;
use serde_json::{json, Value};
use uuid::Uuid;

use crate::auth::AuthUser;
use crate::error::{AppError, AppResult};
use crate::exports;
use crate::onshape::{self, Link};
use crate::AppState;

/// Seconds between one look at an export and the next: every look is a call that counts.
const PAUSES: [u64; 7] = [2, 3, 5, 8, 12, 20, 30];
/// How much of those seconds to wait: all of them, unless a test is in a hurry.
fn pace() -> f64 {
    static P: OnceLock<f64> = OnceLock::new();
    *P.get_or_init(|| std::env::var("KC_ONSHAPE_STEP_PACE").ok().and_then(|v| v.parse::<f64>().ok()).filter(|v| (0.0..=1.0).contains(v)).unwrap_or(1.0))
}
/// How long an export somebody waited for is worth going back to.
const REMEMBER: Duration = Duration::from_secs(30 * 60);
/// `onshape/readback.fs` names this many bodies that are not Junction's.
const MOST_OTHERS: usize = 50;

pub fn routes() -> Router<AppState> {
    Router::new()
        .route("/api/projects/{id}/onshape/{link}/tabs", get(tabs))
        .route("/api/projects/{id}/onshape/{link}/enclosure", post(enclosure))
}

fn api(status: StatusCode, code: &'static str, msg: impl Into<String>) -> AppError {
    AppError::Api(status, code, msg.into())
}

// ------------------------------------------------------------------ the tabs

#[derive(Clone, Copy, PartialEq, Eq, Debug, Deserialize)]
#[serde(rename_all = "lowercase")]
enum Kind {
    PartStudio,
    Assembly,
}

/// The tabs of a document an enclosure can be in, from Onshape's list of its elements.
fn tabs_of(elements: &Value, studio: &str) -> Vec<Value> {
    let mut out: Vec<Value> = elements.as_array().into_iter().flatten().filter_map(|e| {
        let id = e["id"].as_str().filter(|i| onshape::is_id(i))?;
        let kind = match e["elementType"].as_str()? {
            "PARTSTUDIO" => "partstudio",
            "ASSEMBLY" => "assembly",
            _ => return None,
        };
        Some(json!({ "id": id, "name": e["name"].as_str().unwrap_or("").trim(), "type": kind, "board": id == studio }))
    }).collect();
    // the board's own first: that is where most enclosures are
    out.sort_by_key(|t| t["board"] != json!(true));
    out
}

async fn tabs(State(state): State<AppState>, AuthUser(user): AuthUser, Path((id, link)): Path<(Uuid, Uuid)>) -> AppResult<Json<Value>> {
    let link = onshape::link_for(&state, user.id, id, link, true).await?;
    let path = format!("/api/v6/documents/d/{}/w/{}/elements?withThumbnails=false", link.document_id, link.workspace_id);
    let elements = onshape::call(&state, &link, Method::GET, &path, None).await?;
    Ok(Json(json!({ "tabs": tabs_of(&elements, &link.studio_tab) })))
}

// ------------------------------------------------------------------ where the board is

/// A rigid movement: three rows of a rotation and a shift (mm).
type Place = [f64; 12];
const AS_BUILT: Place = [1.0, 0.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 0.0, 1.0, 0.0];

/// First `b`, then `a`.
fn after(a: &Place, b: &Place) -> Place {
    let mut out = [0.0; 12];
    for r in 0..3 {
        for c in 0..4 {
            out[r * 4 + c] = (0..3).map(|k| a[r * 4 + k] * b[k * 4 + c]).sum::<f64>() + if c == 3 { a[r * 4 + 3] } else { 0.0 };
        }
    }
    out
}

/// Where Onshape says something is in an assembly: 16 numbers in rows, the shift in metres.  None when it is not a
/// rigid movement.
fn occurrence(m: &Value) -> Option<Place> {
    let n: Vec<f64> = m.as_array()?.iter().filter_map(Value::as_f64).collect();
    if n.len() != 16 || n.iter().any(|v| !v.is_finite()) {
        return None;
    }
    let p = [n[0], n[1], n[2], n[3] * 1000.0, n[4], n[5], n[6], n[7] * 1000.0, n[8], n[9], n[10], n[11] * 1000.0];
    let row = |i: usize| [p[i * 4], p[i * 4 + 1], p[i * 4 + 2]];
    let dot = |a: [f64; 3], b: [f64; 3]| a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
    let square = (0..3).all(|i| (0..3).all(|j| (dot(row(i), row(j)) - if i == j { 1.0 } else { 0.0 }).abs() < 1e-4));
    let (a, b, c) = (row(0), row(1), row(2));
    let turn = dot([a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]], c);
    (square && turn > 0.0).then_some(p)
}

#[derive(Debug, PartialEq)]
enum Board {
    At(Place),
    /// it is not in the tab
    Absent,
    /// it is there, but not lying flat, or with nothing straight to tell its turn by
    Tilted,
}

/// A straight side: its number, the way it faces and how far out it is.
struct Side {
    n: i64,
    face: [f64; 2],
    off: f64,
}

/// The straight sides of the outline as Junction sent it (the JSON tab's `pcb.edge`: a loop, counter-clockwise).
fn sides_sent(data: &Value) -> Vec<Side> {
    let Some(edge) = data["pcb"]["edge"].as_array() else { return Vec::new() };
    let end = |i: usize| -> Option<[f64; 2]> { Some([edge[i][0].as_f64()?, edge[i][1].as_f64()?]) };
    (0..edge.len()).filter_map(|i| {
        let (a, b) = (end((i + edge.len() - 1) % edge.len())?, end(i)?);
        let len = (b[0] - a[0]).hypot(b[1] - a[1]);
        if edge[i].as_array()?.len() != 2 || len < 1e-6 {
            return None;
        }
        let face = [(b[1] - a[1]) / len, (a[0] - b[0]) / len];
        Some(Side { n: i as i64, face, off: face[0] * a[0] + face[1] * a[1] })
    }).collect()
}

/// The board in a tab, held against the board as it was sent: by its straight sides, which keep their numbers there.
/// A side somebody moved on its own is outvoted by the others.
fn board_in(read: &Value, data: &Value) -> Board {
    let pcb = &read["pcb"];
    if pcb["n"].as_i64().unwrap_or(0) < 1 {
        return Board::Absent;
    }
    let num = |v: &Value| v.as_f64().unwrap_or(0.0);
    let (z0, z1) = (num(&pcb["z"][0]), num(&pcb["z"][1]));
    let sent = sides_sent(data);
    let mut seen: Vec<(&Side, [f64; 2], f64)> = Vec::new();
    let mut leaning = 0;
    for s in pcb["sides"].as_array().into_iter().flatten() {
        let v: Vec<f64> = s.as_array().into_iter().flatten().map(num).collect();
        if v.len() != 7 {
            continue;
        }
        if v[3].abs() > 1e-3 {
            leaning += 1;
            continue;
        }
        let Some(was) = sent.iter().find(|x| x.n == v[0] as i64) else { continue };
        seen.push((was, [v[1], v[2]], v[1] * v[4] + v[2] * v[5]));
    }
    // lying flat it has a face on top and is as high as it is thick.  Leaning it has none, and on its edge it is
    // higher, though some of its sides still face the way they did
    let faces = ["top", "bottom"].iter().any(|f| pcb[*f].as_array().is_some_and(|e| !e.is_empty()));
    if leaning > 0 && (!faces || (z1 - z0 - num(&data["pcb"]["t"])).abs() > 0.01) {
        return Board::Tilted;
    }
    // a round board: its middle says where it is; how far it is turned nobody can see
    if let (true, Some(c)) = (seen.is_empty(), data["pcb"]["circle"].as_array()) {
        let r = c.get(2).map_or(0.0, num);
        let round = ["top", "bottom"].iter().flat_map(|f| pcb[*f].as_array().into_iter().flatten()).find(|e| e[0] == "C" && (num(&e[3]) - r).abs() < 0.01);
        return match round {
            Some(e) => Board::At([1.0, 0.0, 0.0, num(&e[1]) - num(&c[0]), 0.0, 1.0, 0.0, num(&e[2]) - num(&c[1]), 0.0, 0.0, 1.0, z0]),
            None => Board::Tilted,
        };
    }
    let votes = |p: &Place| seen.iter().filter(|(was, face, off)| {
        let turned = [p[0] * was.face[0] + p[1] * was.face[1], p[4] * was.face[0] + p[5] * was.face[1]];
        (turned[0] - face[0]).hypot(turned[1] - face[1]) < 2e-3 && (was.off + face[0] * p[3] + face[1] * p[7] - off).abs() < 0.02
    }).count();
    let mut best = ([1.0, 0.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 0.0, 1.0, z0], 0);
    best.1 = votes(&best.0);
    for i in 0..seen.len() {
        for j in 0..seen.len() {
            let ((a, fa, da), (b, fb, db)) = (&seen[i], &seen[j]);
            let det = fa[0] * fb[1] - fa[1] * fb[0];
            // two sides that are not nearly parallel give the shift; the first one gives the turn
            if i == j || det.abs() < 0.2 {
                continue;
            }
            let x = ((da - a.off) * fb[1] - (db - b.off) * fa[1]) / det;
            let y = (fa[0] * (db - b.off) - fb[0] * (da - a.off)) / det;
            let (at, was) = (fa[1].atan2(fa[0]), a.face[1].atan2(a.face[0]));
            let (s, c) = (at - was).sin_cos();
            // turned over: seen from above it is mirrored, and its underside is the top
            let (sf, cf) = (at + was).sin_cos();
            for p in [[c, -s, 0.0, x, s, c, 0.0, y, 0.0, 0.0, 1.0, z0], [cf, sf, 0.0, x, sf, -cf, 0.0, y, 0.0, 0.0, -1.0, z1]] {
                let n = votes(&p);
                if n > best.1 {
                    best = (p, n);
                }
            }
        }
    }
    if best.1 * 2 > seen.len() { Board::At(best.0) } else { Board::Tilted }
}

/// Whether the board of its own studio is where the feature built it: then a part of it is, and it lies at z = 0.
fn untouched(read: &Value) -> bool {
    read["parts"].as_array().into_iter().flatten().any(|p| p[1] == json!(0)) && read["pcb"]["z"][0].as_f64().is_some_and(|z| z.abs() < 1e-3)
}

/// The JSON tab: the board as Junction sent it.
async fn sent_data(state: &AppState, link: &Link) -> AppResult<Value> {
    let path = format!("/api/v6/blobelements/d/{}/w/{}/e/{}", link.document_id, link.workspace_id, link.data_tab);
    let bytes = onshape::download(state, link, &path, 16 * 1024 * 1024).await?;
    Ok(serde_json::from_slice(&bytes).unwrap_or(Value::Null))
}

/// Where the board is in its own studio.  Without a board in it (its feature is off, or broken) the frame is still
/// the one it was built in.
async fn board_at_home(state: &AppState, link: &Link, read: &Value) -> AppResult<Board> {
    if untouched(read) || read["pcb"]["n"].as_i64().unwrap_or(0) < 1 {
        return Ok(Board::At(AS_BUILT));
    }
    Ok(board_in(read, &sent_data(state, link).await?))
}

// ------------------------------------------------------------------ the bodies that are not the board's

/// The bodies of a studio that are not Junction's: Onshape's ids for them.
fn others(read: &Value) -> Vec<String> {
    read["others"].as_array().into_iter().flatten().filter_map(|o| o["id"].as_str())
        // they go into one string with commas between them
        .filter(|i| !i.is_empty() && i.len() <= 64 && i.bytes().all(|b| b.is_ascii_graphic() && b != b','))
        .map(str::to_string).collect()
}

struct InAssembly {
    board: Board,
    /// a name for each of the board's own bodies in the assembly
    skip: Vec<String>,
    /// how many parts are not the board's
    theirs: usize,
}

/// What an assembly has of the board's studio, and of everything else.
fn in_assembly(def: &Value, link_document: &str, studio: &str, board: &str, theirs: &HashSet<String>) -> InAssembly {
    let mut known: HashMap<&str, &Value> = HashMap::new();
    let lists = std::iter::once(&def["rootAssembly"]).chain(def["subAssemblies"].as_array().into_iter().flatten());
    for i in lists.flat_map(|a| a["instances"].as_array().into_iter().flatten()) {
        if let Some(id) = i["id"].as_str() {
            known.insert(id, i);
        }
    }
    let mut out = InAssembly { board: Board::Absent, skip: Vec::new(), theirs: 0 };
    let mut sure = 0;
    for o in def["rootAssembly"]["occurrences"].as_array().into_iter().flatten() {
        let path: Vec<&Value> = o["path"].as_array().into_iter().flatten().filter_map(|p| p.as_str()).filter_map(|p| known.get(p).copied()).collect();
        let Some(i) = path.last().copied().filter(|i| i["type"] == "Part") else { continue };
        if path.iter().any(|p| p["suppressed"] == json!(true)) {
            continue;
        }
        let from_studio = i["elementId"] == studio && i["documentId"].as_str().is_none_or(|d| d == link_document);
        let ours = from_studio && !theirs.contains(i["partId"].as_str().unwrap_or(""));
        let name = part_name(i["name"].as_str().unwrap_or(""));
        if ours {
            out.skip.push(name.to_string());
        } else {
            out.theirs += 1;
        }
        // every part of a studio is placed by the studio's own frame: the board says it best, then anything of Junction's
        let weight = if ours && name == board { 3 } else if ours { 2 } else if from_studio { 1 } else { 0 };
        if weight > sure {
            sure = weight;
            out.board = occurrence(&o["transform"]).map_or(Board::Tilted, Board::At);
        }
    }
    out
}

/// "U1 <2>" is the second one of the part U1.
fn part_name(instance: &str) -> &str {
    match instance.trim().rsplit_once(" <") {
        Some((name, n)) if n.strip_suffix('>').is_some_and(|n| !n.is_empty() && n.bytes().all(|b| b.is_ascii_digit())) => name.trim(),
        _ => instance.trim(),
    }
}

// ------------------------------------------------------------------ the export

#[derive(Deserialize)]
struct EnclosureBody {
    #[serde(rename = "elementId")]
    element_id: String,
    #[serde(rename = "type")]
    kind: Kind,
}

/// An export Onshape was asked for: its number there, and what the answer says beside the file.
#[derive(Clone)]
struct Asked {
    export: String,
    name: String,
    answer: Value,
    at: Instant,
}

/// Exports that took longer than one request waits, by link and tab.
fn asked() -> &'static Mutex<HashMap<(Uuid, String), Asked>> {
    static A: OnceLock<Mutex<HashMap<(Uuid, String), Asked>>> = OnceLock::new();
    A.get_or_init(Default::default)
}

/// How an export stands, from Onshape's answer about it.
#[derive(Debug, PartialEq)]
enum Export {
    Working,
    /// the document and the file in it
    Done(String, String),
    Failed(String),
}

fn export_state(v: &Value, document: &str) -> Export {
    match v["requestState"].as_str().unwrap_or("") {
        "DONE" => {
            let file = v["resultExternalDataIds"].as_array().into_iter().flatten().find_map(Value::as_str).filter(|f| onshape::is_id(f));
            let doc = v["resultDocumentId"].as_str().filter(|d| onshape::is_id(d)).unwrap_or(document);
            match file {
                Some(f) => Export::Done(doc.to_string(), f.to_string()),
                None => Export::Failed("it made no file".into()),
            }
        }
        "FAILED" => {
            let why: String = v["failureReason"].as_str().unwrap_or("").trim().trim_end_matches('.').chars().filter(|c| !c.is_control()).take(300).collect();
            Export::Failed(if why.is_empty() { "it gave no reason".into() } else { why })
        }
        _ => Export::Working,
    }
}

fn nothing_there(kind: Kind) -> AppError {
    api(StatusCode::CONFLICT, "onshape_no_enclosure", match kind {
        Kind::PartStudio => "There is no part besides the board in this Part Studio in Onshape. Model the enclosure there, or choose the tab it is in.",
        Kind::Assembly => "There is no part besides the board in this assembly in Onshape. Choose the tab the enclosure is in.",
    })
}

/// Ask Onshape for the file, with everything the answer needs worked out first.
async fn ask(state: &AppState, link: &Link, b: &EnclosureBody) -> AppResult<Asked> {
    let at_home = b.element_id == link.studio_tab;
    let mut body = json!({ "formatName": "STEP", "storeInDocument": false, "flattenAssemblies": false });
    let (kind, board, skip, more) = match b.kind {
        Kind::PartStudio => {
            let read = onshape::read_studio(state, link, &b.element_id).await?;
            let ids = others(&read);
            if ids.is_empty() {
                return Err(nothing_there(b.kind));
            }
            let board = if at_home {
                board_at_home(state, link, &read).await?
            } else if read["pcb"]["n"].as_i64().unwrap_or(0) < 1 {
                Board::Absent
            } else {
                board_in(&read, &sent_data(state, link).await?)
            };
            body["partIds"] = json!(ids.join(","));
            ("partstudios", board, Vec::new(), ids.len() >= MOST_OTHERS)
        }
        Kind::Assembly => {
            let path = format!("/api/v6/assemblies/d/{}/w/{}/e/{}?includeMateFeatures=false&includeMateConnectors=false&includeNonSolids=false", link.document_id, link.workspace_id, b.element_id);
            let def = onshape::call(state, link, Method::GET, &path, None).await?;
            let home = onshape::read_studio(state, link, &link.studio_tab).await?;
            let found = in_assembly(&def, &link.document_id, &link.studio_tab, &link.name, &others(&home).into_iter().collect());
            if found.theirs == 0 {
                return Err(nothing_there(b.kind));
            }
            let board = match found.board {
                Board::At(p) => match board_at_home(state, link, &home).await? {
                    Board::At(q) => Board::At(after(&p, &q)),
                    other => other,
                },
                other => other,
            };
            ("assemblies", board, found.skip, false)
        }
    };
    let path = format!("/api/v6/{kind}/d/{}/w/{}/e/{}/translations", link.document_id, link.workspace_id, b.element_id);
    let v = onshape::call(state, link, Method::POST, &path, Some(body)).await?;
    let Some(export) = v["id"].as_str().filter(|i| onshape::is_id(i)) else {
        return Err(api(StatusCode::SERVICE_UNAVAILABLE, "onshape_error", "Onshape did not start the export. Try again in a few minutes."));
    };
    if let Export::Failed(why) = export_state(&v, &link.document_id) {
        return Err(failed(&why));
    }
    let mut answer = json!({ "place": null, "skip": skip, "more": more });
    match board {
        Board::At(p) => answer["place"] = json!(p),
        Board::Absent => answer["lost"] = json!("absent"),
        Board::Tilted => answer["lost"] = json!("tilted"),
    }
    let name = v["name"].as_str().map(str::trim).filter(|n| !n.is_empty()).unwrap_or("Enclosure").to_string();
    Ok(Asked { export: export.to_string(), name, answer, at: Instant::now() })
}

fn failed(why: &str) -> AppError {
    api(StatusCode::CONFLICT, "onshape_export", format!("Onshape could not write the STEP file: {why}."))
}

async fn enclosure(State(state): State<AppState>, AuthUser(user): AuthUser, Path((id, link)): Path<(Uuid, Uuid)>, Json(b): Json<EnclosureBody>) -> AppResult<Json<Value>> {
    let link = onshape::link_for(&state, user.id, id, link, true).await?;
    if !onshape::is_id(&b.element_id) {
        return Err(AppError::BadRequest("That is not a tab of an Onshape document.".into()));
    }
    let key = (link.id, b.element_id.clone());
    let before = {
        let mut all = asked().lock().unwrap();
        all.retain(|_, a| a.at.elapsed() < REMEMBER);
        all.get(&key).cloned()
    };
    // somebody waits for this one already, or waited and came back: no second export
    let job = match before {
        Some(a) => a,
        None => {
            let a = ask(&state, &link, &b).await?;
            asked().lock().unwrap().insert(key.clone(), a.clone());
            a
        }
    };
    let forget = || { asked().lock().unwrap().remove(&key); };
    for pause in PAUSES {
        tokio::time::sleep(Duration::from_secs_f64(pause as f64 * pace())).await;
        let v = match onshape::call(&state, &link, Method::GET, &format!("/api/v6/translations/{}", job.export), None).await {
            Ok(v) => v,
            // Onshape has no such export any more: the next try asks for a new one
            Err(e @ AppError::Api(StatusCode::NOT_FOUND, ..)) => {
                forget();
                return Err(e);
            }
            Err(e) => return Err(e),
        };
        match export_state(&v, &link.document_id) {
            Export::Working => continue,
            Export::Failed(why) => {
                forget();
                return Err(failed(&why));
            }
            Export::Done(doc, file) => {
                forget();
                let bytes = onshape::download(&state, &link, &format!("/api/v6/documents/d/{doc}/externaldata/{file}"), exports::MAX_BYTES).await?;
                if !bytes.starts_with(b"ISO-10303-21") {
                    return Err(failed("what it sent is not a STEP file"));
                }
                let (export, name) = exports::keep(&state, link.project_id, user.id, &format!("{}.step", job.name), &bytes).await?;
                let mut out = job.answer;
                out["exportId"] = json!(export);
                out["name"] = json!(name);
                out["bytes"] = json!(bytes.len());
                return Ok(Json(out));
            }
        }
    }
    Ok(Json(json!({ "pending": true })))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A board of 40 by 30 with one corner cut off: five straight sides, numbered as in the contract's example.
    fn board() -> Value {
        json!({ "pcb": { "t": 1.6, "edge": [[40, 0], [40, 30], [3, 30], [0, 27], [0, 0]] } })
    }

    /// The read-back of that board after a movement.
    fn seen(p: &Place, without: &[i64]) -> Value {
        let sides: Vec<Value> = sides_sent(&board()).iter().filter(|s| !without.contains(&s.n)).map(|s| {
            let at = [s.face[0] * s.off, s.face[1] * s.off, 0.8];
            let turn = |v: [f64; 3], shift: f64| -> Vec<f64> { (0..3).map(|r| p[r * 4] * v[0] + p[r * 4 + 1] * v[1] + p[r * 4 + 2] * v[2] + shift * p[r * 4 + 3]).collect() };
            let (n, q) = (turn([s.face[0], s.face[1], 0.0], 0.0), turn(at, 1.0));
            json!([s.n, n[0], n[1], n[2], q[0], q[1], q[2]])
        }).collect();
        let z = [p[11], p[10] * 1.6 + p[11]];
        json!({ "status": "ok", "pcb": { "n": 1, "z": [z[0].min(z[1]), z[0].max(z[1])], "top": [], "bottom": [], "sides": sides }, "parts": [], "others": [] })
    }

    fn close(b: Board, want: &Place) {
        match b {
            Board::At(p) => assert!(p.iter().zip(want).all(|(a, b)| (a - b).abs() < 1e-6), "{p:?} is not {want:?}"),
            other => panic!("{other:?}, not {want:?}"),
        }
    }

    #[test]
    fn the_sides_of_a_loop_face_outwards() {
        let s = sides_sent(&board());
        assert_eq!(s.iter().map(|s| s.n).collect::<Vec<_>>(), [0, 1, 2, 3, 4]);
        // edge 0 ends at (40, 0): the front one, facing -y at y = 0
        assert!((s[0].face[1] + 1.0).abs() < 1e-9 && s[0].off.abs() < 1e-9);
        assert!((s[1].face[0] - 1.0).abs() < 1e-9 && (s[1].off - 40.0).abs() < 1e-9);
        assert!((s[2].face[1] - 1.0).abs() < 1e-9 && (s[2].off - 30.0).abs() < 1e-9);
        assert!(s[3].face[0] < -0.7 && s[3].face[1] > 0.7);
        // arcs have no number of their own here
        assert_eq!(sides_sent(&json!({ "pcb": { "edge": [[40, 0], [40, 30], [3, 30], [0, 27, 0.8787, 29.1213], [0, 0]] } })).len(), 4);
        assert!(sides_sent(&json!({ "pcb": { "circle": [0, 0, 10] } })).is_empty());
    }

    #[test]
    fn a_board_is_found_wherever_it_was_put() {
        let data = board();
        close(board_in(&seen(&AS_BUILT, &[]), &data), &AS_BUILT);
        let moved = [1.0, 0.0, 0.0, -20.0, 0.0, 1.0, 0.0, 7.5, 0.0, 0.0, 1.0, 12.0];
        close(board_in(&seen(&moved, &[]), &data), &moved);
        let (s, c) = 37f64.to_radians().sin_cos();
        let turned = [c, -s, 0.0, 100.0, s, c, 0.0, -50.0, 0.0, 0.0, 1.0, 3.0];
        close(board_in(&seen(&turned, &[1]), &data), &turned);
        // half a turn, and turned over about its x axis: the underside is up
        let half = [-1.0, 0.0, 0.0, 40.0, 0.0, -1.0, 0.0, 30.0, 0.0, 0.0, 1.0, 0.0];
        close(board_in(&seen(&half, &[]), &data), &half);
        let over = [1.0, 0.0, 0.0, 5.0, 0.0, -1.0, 0.0, 30.0, 0.0, 0.0, -1.0, 1.6];
        close(board_in(&seen(&over, &[]), &data), &over);
    }

    #[test]
    fn one_side_that_was_moved_is_outvoted() {
        let mut read = seen(&AS_BUILT, &[]);
        read["pcb"]["sides"][1][4] = json!(45.0);
        close(board_in(&read, &board()), &AS_BUILT);
    }

    #[test]
    fn a_board_that_is_absent_or_not_flat_is_said_so() {
        assert_eq!(board_in(&json!({ "pcb": { "n": 0, "z": [0, 0], "top": [], "bottom": [], "sides": [] } }), &board()), Board::Absent);
        // as the read-back script itself answers for a board of 50 by 30 (onshape/test/fs-run.mjs): on its edge, where the
        // side that is up counts as its top and two sides face as before; and leaning by 30 degrees
        let data = json!({ "pcb": { "t": 1.6, "edge": [[50, 0], [50, 30], [0, 30], [0, 0]] } });
        let up = json!({ "pcb": { "n": 1, "z": [0, 30], "top": [["L", 50, 0, 50, -1.6], ["L", 0, 0, 0, -1.6], ["L", 50, 0, 0, 0], ["L", 50, -1.6, 0, -1.6]], "bottom": [["L", 0, 0, 0, -1.6]],
            "sides": [[0, 0, 0, -1, 25, -0.8, 0], [2, 0, 0, 1, 25, -0.8, 30], [1, 1, 0, 0, 50, -0.8, 15], [3, -1, 0, 0, 0, -0.8, 15]] } });
        assert_eq!(board_in(&up, &data), Board::Tilted);
        let leaning = json!({ "pcb": { "n": 1, "z": [0, 16.3856], "top": [], "bottom": [],
            "sides": [[0, 0, -0.8660254, -0.5, 25, -0.4, 0.6928], [2, 0, 0.8660254, 0.5, 25, 25.5808, 15.6928], [1, 1, 0, 0, 50, 12.5904, 8.1928], [3, -1, 0, 0, 0, 12.5904, 8.1928]] } });
        assert_eq!(board_in(&leaning, &data), Board::Tilted);
        // turned over it lies flat again
        let over = json!({ "pcb": { "n": 1, "z": [-1.6, 0], "top": [], "bottom": [], "sides": [[0, 0, 1, 0, 25, 0, -0.8], [2, 0, -1, 0, 25, -30, -0.8], [1, 1, 0, 0, 50, -15, -0.8], [3, -1, 0, 0, 0, -15, -0.8]] } });
        close(board_in(&over, &data), &[1.0, 0.0, 0.0, 0.0, 0.0, -1.0, 0.0, 0.0, 0.0, 0.0, -1.0, 0.0]);
    }

    #[test]
    fn the_examples_of_the_read_back_are_understood() {
        let read = |text: &str| -> (Value, Value) { let v: Value = serde_json::from_str(text).unwrap(); (v["read"].clone(), v["data"].clone()) };
        // the whole board turned by 90 degrees about its origin, then moved by (50, 10)
        let (moved, data) = read(include_str!("../onshape/test/fixtures/all-moved.json"));
        assert!(!untouched(&moved));
        close(board_in(&moved, &data), &[0.0, -1.0, 0.0, 50.0, 1.0, 0.0, 0.0, 10.0, 0.0, 0.0, 1.0, 0.0]);
        // a body beside it, and nothing else changed
        let (beside, data) = read(include_str!("../onshape/test/fixtures/enclosure-added.json"));
        assert!(untouched(&beside));
        close(board_in(&beside, &data), &AS_BUILT);
        let (none, data) = read(include_str!("../onshape/test/fixtures/feature-missing.json"));
        assert_eq!(board_in(&none, &data), Board::Absent);
    }

    #[test]
    fn a_round_board_is_found_by_its_middle() {
        let data = json!({ "pcb": { "circle": [20, 20, 20] } });
        let read = json!({ "pcb": { "n": 1, "z": [5, 6.6], "top": [["C", 3, 3, 1.6], ["C", 50, 20, 20]], "bottom": [], "sides": [] } });
        close(board_in(&read, &data), &[1.0, 0.0, 0.0, 30.0, 0.0, 1.0, 0.0, 0.0, 0.0, 0.0, 1.0, 5.0]);
    }

    #[test]
    fn a_board_with_a_part_in_its_place_is_not_looked_into() {
        let mut read = seen(&AS_BUILT, &[]);
        assert!(!untouched(&read));
        read["parts"] = json!([["a", []], ["b", 0]]);
        assert!(untouched(&read));
        read["pcb"]["z"] = json!([5, 6.6]);
        assert!(!untouched(&read));
    }

    #[test]
    fn the_tabs_are_part_studios_and_assemblies() {
        let (a, b, c) = ("0123456789abcdef01234567", "0123456789abcdef01234568", "0123456789abcdef01234569");
        let list = json!([{ "id": a, "name": "Assembly 1", "elementType": "ASSEMBLY" }, { "id": c, "name": "board data.json", "elementType": "BLOB" },
            { "id": b, "name": " mcad-link-test ", "elementType": "PARTSTUDIO" }, { "id": "../x", "name": "odd", "elementType": "PARTSTUDIO" }]);
        assert_eq!(tabs_of(&list, b), [json!({ "id": b, "name": "mcad-link-test", "type": "partstudio", "board": true }), json!({ "id": a, "name": "Assembly 1", "type": "assembly", "board": false })]);
        assert!(tabs_of(&Value::Null, b).is_empty());
    }

    #[test]
    fn only_ids_that_fit_one_string_are_asked_for() {
        assert_eq!(others(&json!({ "others": [{ "id": "JHD" }, { "id": "J,D" }, { "id": "" }, { "box": [] }, { "id": "KlH/+=" }] })), ["JHD", "KlH/+="]);
        assert!(others(&json!({})).is_empty());
    }

    #[test]
    fn an_assembly_says_where_the_board_is_and_what_is_its_own() {
        let (doc, studio, case) = ("d".repeat(24), "a".repeat(24), "b".repeat(24));
        let part = |id: &str, tab: &str, part: &str, name: &str| json!({ "id": id, "type": "Part", "name": name, "partId": part, "elementId": tab, "documentId": doc, "suppressed": false });
        // the case is in a sub-assembly, turned upright and moved: a quarter turn about x, 0.1 m along z
        let up = json!([1, 0, 0, 0.01, 0, 0, -1, 0, 0, 1, 0, 0.1, 0, 0, 0, 1]);
        let def = json!({
            "rootAssembly": { "instances": [part("i1", &studio, "JHD", "mcad-link-test <1>"), part("i2", &studio, "JHH", "U1 <1>"), part("i3", &studio, "JKD", "Standoff <1>"),
                { "id": "s1", "type": "Assembly", "name": "Case <1>", "elementId": "c".repeat(24), "documentId": doc, "suppressed": false },
                { "id": "i4", "type": "Part", "name": "U1 <2>", "partId": "JHH", "elementId": studio, "documentId": doc, "suppressed": true }],
                "occurrences": [{ "path": ["i2"], "transform": up }, { "path": ["i1"], "transform": up }, { "path": ["i3"], "transform": up }, { "path": ["i4"], "transform": up },
                    { "path": ["s1"], "transform": up }, { "path": ["s1", "i5"], "transform": [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1] }] },
            "subAssemblies": [{ "instances": [part("i5", &case, "JHD", "Lid <1>")] }]
        });
        let theirs: HashSet<String> = ["JKD".to_string()].into();
        let f = in_assembly(&def, &doc, &studio, "mcad-link-test", &theirs);
        assert_eq!((f.skip.as_slice(), f.theirs), (["U1".to_string(), "mcad-link-test".to_string()].as_slice(), 2));
        close(f.board, &[1.0, 0.0, 0.0, 10.0, 0.0, 0.0, -1.0, 0.0, 0.0, 1.0, 0.0, 100.0]);
        // without anything of the studio nobody knows where the board is
        let alone = in_assembly(&json!({ "rootAssembly": { "instances": [part("i5", &case, "JHD", "Lid <1>")], "occurrences": [{ "path": ["i5"], "transform": up }] } }), &doc, &studio, "x", &theirs);
        assert_eq!((alone.board, alone.theirs), (Board::Absent, 1));
    }

    #[test]
    fn a_movement_that_is_not_rigid_is_refused() {
        assert_eq!(occurrence(&json!([1, 0, 0, 0.0254, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1])), Some([1.0, 0.0, 0.0, 25.4, 0.0, 1.0, 0.0, 0.0, 0.0, 0.0, 1.0, 0.0]));
        assert!(occurrence(&json!([2, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1])).is_none());
        assert!(occurrence(&json!([-1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1])).is_none(), "a mirror image");
        assert!(occurrence(&json!([1, 0, 0])).is_none());
        let shift = [1.0, 0.0, 0.0, 5.0, 0.0, 1.0, 0.0, 0.0, 0.0, 0.0, 1.0, 0.0];
        let quarter = [0.0, -1.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 0.0, 0.0, 1.0, 0.0];
        assert_eq!(after(&quarter, &shift), [0.0, -1.0, 0.0, 0.0, 1.0, 0.0, 0.0, 5.0, 0.0, 0.0, 1.0, 0.0]);
    }

    #[test]
    fn the_names_of_instances_lose_their_number() {
        assert_eq!(["U1 <2>", "Case <left> <13>", "Lid", "Lid <a>", " Base <1> "].map(part_name), ["U1", "Case <left>", "Lid", "Lid <a>", "Base"]);
    }

    #[test]
    fn an_export_is_working_done_or_failed() {
        let (d, f) = ("d".repeat(24), "f".repeat(24));
        assert_eq!(export_state(&json!({ "requestState": "ACTIVE", "resultExternalDataIds": null }), &d), Export::Working);
        assert_eq!(export_state(&json!({ "requestState": "DONE", "resultExternalDataIds": [f], "resultDocumentId": null }), &d), Export::Done(d.clone(), f.clone()));
        assert_eq!(export_state(&json!({ "requestState": "DONE", "resultExternalDataIds": [] }), &d), Export::Failed("it made no file".into()));
        assert_eq!(export_state(&json!({ "requestState": "DONE", "resultExternalDataIds": ["../../x"] }), &d), Export::Failed("it made no file".into()));
        assert_eq!(export_state(&json!({ "requestState": "FAILED", "failureReason": "The part is faulty." }), &d), Export::Failed("The part is faulty".into()));
        assert!(PAUSES.iter().sum::<u64>() <= 90 && PAUSES.windows(2).all(|p| p[0] < p[1]));
    }
}
