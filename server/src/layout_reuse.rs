//! Reuse a past layout (Tools > Reuse Past Layout..., MCP layout_reuse): the boards of a person's other projects that
//! hold the same chip, so the editor can show how it was placed there (with its decoupling capacitors, crystal and
//! the rest of its cluster) and apply that placement here.  The server only finds the boards; reading the cluster
//! and planning the moves is the shared C++ core's (pcbnew/analysis/layout_reuse.cpp, analysis kind
//! "layout_reuse"), run by the web editor's engine, the MCP host's engine or the desktop app.
//!
//! GET /api/layout-reuse/search?footprint=<lib:name or name>&value=&exclude=<doc id>&limit=&text=1
//!   -> { sources: [ { project_id, project_name, doc_id, path, refs: [...], updated_at, text? } ], searched }

use axum::extract::{Query, State};
use axum::Json;
use serde::Deserialize;
use serde_json::{json, Value};
use uuid::Uuid;

use crate::auth::AuthUser;
use crate::error::{AppError, AppResult};
use crate::persist;
use crate::AppState;

/// Projects looked at, newest first: enough for a person's own history, few enough to answer quickly.
const MAX_PROJECTS: usize = 200;
/// Board text handed back in one answer (the boards are read by the caller's engine).
const MAX_TEXT_BYTES: usize = 48 * 1024 * 1024;

#[derive(Deserialize)]
pub struct SearchQuery {
    /// The chip's footprint: "Package_QFP:LQFP-48_7x7mm_P0.5mm" or just its name.  Library nicknames differ
    /// between projects, so the name alone decides.
    footprint: String,
    /// The chip's value ("STM32F042F6P6"): a board with a part of this value counts too when its footprint has
    /// another name (the same chip drawn by another library).
    #[serde(default)]
    value: Option<String>,
    /// A board to leave out (the one open): its other instances are the caller's to read.
    #[serde(default)]
    exclude: Option<Uuid>,
    /// Boards to answer, 1..=20 (8).
    #[serde(default)]
    limit: Option<usize>,
    /// 1: answer each board's text as well.
    #[serde(default)]
    text: Option<u8>,
    /// Only these projects (comma separated ids).
    #[serde(default)]
    projects: Option<String>,
}

/// The name part of a footprint id ("lib:name" -> "name").
fn item_name(fpid: &str) -> &str {
    fpid.rsplit_once(':').map(|(_, n)| n).unwrap_or(fpid)
}

/// The first quoted string after `key` in `block` (`(property "Reference" "U3"` -> U3).
fn quoted_after<'a>(block: &'a str, key: &str) -> Option<&'a str> {
    let at = block.find(key)? + key.len();
    let rest = block[at..].trim_start();
    let rest = rest.strip_prefix('"')?;
    let mut end = 0;
    let bytes = rest.as_bytes();
    while end < bytes.len() {
        if bytes[end] == b'\\' {
            end += 2;
            continue;
        }
        if bytes[end] == b'"' {
            return Some(&rest[..end]);
        }
        end += 1;
    }
    None
}

/// The references of the footprints on a board whose footprint name is `name`, or whose value is `value`.
pub fn matching_refs(text: &str, name: &str, value: Option<&str>) -> Vec<String> {
    let mut out = Vec::new();
    let mut idx = 0usize;
    while let Some(rel) = text[idx..].find("(footprint \"") {
        let start = idx + rel;
        let mut depth = 0i32;
        let mut end = start;
        let mut in_str = false;
        let mut esc = false;
        for (off, ch) in text[start..].char_indices() {
            if in_str {
                if esc {
                    esc = false;
                } else if ch == '\\' {
                    esc = true;
                } else if ch == '"' {
                    in_str = false;
                }
                continue;
            }
            match ch {
                '"' => in_str = true,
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
        let fpid = quoted_after(block, "(footprint").unwrap_or("");
        let reference = quoted_after(block, "(property \"Reference\"").or_else(|| quoted_after(block, "(fp_text reference")).unwrap_or("");
        let val = quoted_after(block, "(property \"Value\"").or_else(|| quoted_after(block, "(fp_text value")).unwrap_or("");
        let same_name = !name.is_empty() && item_name(fpid).eq_ignore_ascii_case(name);
        let same_value = value.is_some_and(|v| !v.trim().is_empty() && v.trim() != "~" && val.trim().eq_ignore_ascii_case(v.trim()));
        if (same_name || same_value) && !reference.is_empty() {
            out.push(reference.to_string());
        }
    }
    out
}

pub async fn search(State(state): State<AppState>, AuthUser(user): AuthUser, Query(q): Query<SearchQuery>) -> AppResult<Json<Value>> {
    let name = item_name(q.footprint.trim()).to_string();
    let value = q.value.as_deref().map(str::trim).filter(|v| !v.is_empty() && *v != "~").map(str::to_string);
    if name.is_empty() && value.is_none() {
        return Err(AppError::BadRequest("footprint is the chip's footprint (library:name)".into()));
    }
    let limit = q.limit.unwrap_or(8).clamp(1, 20);
    let want_text = q.text == Some(1);
    let only: Option<Vec<Uuid>> = q.projects.as_deref().map(|s| s.split(',').filter_map(|p| Uuid::parse_str(p.trim()).ok()).collect());

    let mut list = persist::list_projects_for_user(&state.pool, user.id).await?;
    // an API token's bot sees its team's projects only (as GET /api/projects)
    if let Some((team, _)) = crate::tokens::bot_of(&state.pool, user.id).await? {
        list.retain(|p| p.team_id == Some(team));
    }
    if let Some(only) = &only {
        list.retain(|p| only.contains(&p.id));
    }
    list.sort_by_key(|a| std::cmp::Reverse(a.updated_at));
    list.truncate(MAX_PROJECTS);

    // a cheap test on the bytes before the board is read as text: the name or the value appears in it
    let needles: Vec<Vec<u8>> = [Some(format!(":{name}\"")), Some(format!("\"{name}\"")), value.as_ref().map(|v| format!("\"{v}\""))]
        .into_iter()
        .flatten()
        .filter(|n| n.len() > 3)
        .map(|n| n.to_ascii_lowercase().into_bytes())
        .collect();

    let mut sources = Vec::new();
    let mut searched = 0usize;
    let mut bytes = 0usize;
    'projects: for p in &list {
        let docs = persist::project_documents(&state.pool, p.id).await?;
        for d in docs.iter().filter(|d| d.doc_type == "kicad_pcb" && Some(d.id) != q.exclude) {
            let Some((_, content)) = persist::latest_snapshot(&state.pool, d.id).await? else { continue };
            searched += 1;
            let lower = content.to_ascii_lowercase();
            if !needles.iter().any(|n| lower.windows(n.len()).any(|w| w == n.as_slice())) {
                continue;
            }
            let text = String::from_utf8_lossy(&content);
            let refs = matching_refs(&text, &name, value.as_deref());
            if refs.is_empty() {
                continue;
            }
            let mut row = json!({
                "project_id": p.id, "project_name": p.name, "doc_id": d.id, "path": d.path,
                "refs": refs, "updated_at": p.updated_at.to_rfc3339(), "role": p.role,
            });
            if want_text && bytes + content.len() <= MAX_TEXT_BYTES {
                bytes += content.len();
                row["text"] = json!(text);
            }
            sources.push(row);
            if sources.len() >= limit {
                break 'projects;
            }
        }
    }
    Ok(Json(json!({ "sources": sources, "searched": searched, "footprint": name, "value": value })))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn finds_by_name_and_value() {
        let board = r#"(kicad_pcb
  (footprint "Package_QFP:LQFP-48_7x7mm_P0.5mm" (layer "F.Cu")
    (property "Reference" "U3" (at 0 0 0))
    (property "Value" "STM32F042C6T6" (at 0 0 0)))
  (footprint "Capacitor_SMD:C_0402_1005Metric" (layer "F.Cu")
    (property "Reference" "C1" (at 0 0 0))
    (property "Value" "100n" (at 0 0 0)))
  (footprint "my:QFP48" (layer "F.Cu")
    (property "Reference" "U9" (at 0 0 0))
    (property "Value" "stm32f042c6t6" (at 0 0 0)))
)"#;
        assert_eq!(matching_refs(board, "LQFP-48_7x7mm_P0.5mm", None), vec!["U3"]);
        assert_eq!(matching_refs(board, "LQFP-48_7x7mm_P0.5mm", Some("STM32F042C6T6")), vec!["U3", "U9"]);
        assert_eq!(matching_refs(board, "nothing", None), Vec::<String>::new());
        assert_eq!(item_name("a:b"), "b");
        assert_eq!(quoted_after(r#"(property "Value" "a\"b")"#, "(property \"Value\""), Some(r#"a\"b"#));
    }
}
