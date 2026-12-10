//! The Library: one search over design blocks and part libraries, the person's own ("mine": theirs, their teams', and
//! part libraries shared through their projects) or everybody's public ones plus Junction's starter blocks
//! ("community").  The home page's Library and the editors' Design Blocks pane (Community tab) read it.
//!
//! - `GET /api/library?scope=mine|community&kind=all|blocks|parts&q=&limit=` — `{items: [...]}`; a block item is the
//!   row of public_blocks::row_json plus `kind: "block"`, a part library item is `{kind: "parts", id, name,
//!   description, owner, items, sample: [mpn...], visibility, uses, mine, can_edit, updated_at}`.
//! - `POST /api/libraries/{id}/copy` (parts::copy_library) — "Add to my library" for a part library.

use axum::extract::{Query, State};
use axum::Json;
use serde::Deserialize;
use serde_json::{json, Value};
use sqlx::Row;
use uuid::Uuid;

use crate::auth::MaybeAuthUser;
use crate::error::{AppError, AppResult};
use crate::public_blocks::{row_json, score, starter_json, starters, COLUMNS};
use crate::AppState;

#[derive(Deserialize)]
pub struct LibraryQuery {
    #[serde(default)]
    pub scope: Option<String>,
    #[serde(default)]
    pub kind: Option<String>,
    #[serde(default)]
    pub q: Option<String>,
    #[serde(default)]
    pub limit: Option<i64>,
}

/// Newest first without a search; best match first (then newest) with one.
pub fn rank(mut found: Vec<(i32, String, Value)>, searching: bool, limit: usize) -> Vec<Value> {
    found.sort_by(|a, b| if searching { b.0.cmp(&a.0).then_with(|| b.1.cmp(&a.1)) } else { b.1.cmp(&a.1) });
    found.into_iter().take(limit).map(|(_, _, v)| v).collect()
}

/// `GET /api/library`
pub async fn search(State(state): State<AppState>, MaybeAuthUser(user): MaybeAuthUser, Query(q): Query<LibraryQuery>) -> AppResult<Json<Value>> {
    let mine = match q.scope.as_deref().unwrap_or("community") { "mine" => true, "community" => false, _ => return Err(AppError::BadRequest("scope is mine or community".into())) };
    let kind = q.kind.as_deref().unwrap_or("all");
    if !["all", "blocks", "parts"].contains(&kind) { return Err(AppError::BadRequest("kind is all, blocks or parts".into())); }
    if mine && user.is_none() { return Err(AppError::Unauthorized); }
    let uid = user.as_ref().map(|u| u.id).unwrap_or(-1);
    let words = q.q.as_deref().map(str::trim).filter(|s| !s.is_empty());
    let limit = q.limit.unwrap_or(120).clamp(1, 400) as usize;
    let sc = |n: &str, k: &str, d: &str| match words { Some(w) => score(w, n, k, d), None => 1 };
    let mut found: Vec<(i32, String, Value)> = Vec::new();

    if kind != "parts" {
        let filter = if mine {
            "(b.owner_id = $1 OR (b.visibility = 'team' AND b.team_id IN (SELECT team_id FROM team_members WHERE user_id = $1)))"
        } else { "b.visibility = 'public'" };
        let rows = sqlx::query(&format!("SELECT {COLUMNS} FROM public_design_blocks b JOIN users u ON u.id = b.owner_id WHERE {filter}
                                         ORDER BY b.updated_at DESC LIMIT 3000"))
            .bind(uid).fetch_all(&state.pool).await.map_err(|e| anyhow::anyhow!("library blocks: {e}"))?;
        for r in &rows {
            let s = sc(&r.get::<String, _>("name"), &format!("{} {}", r.get::<String, _>("keywords"), r.get::<String, _>("category")), &r.get::<String, _>("description"));
            if s == 0 { continue; }
            let mut v = row_json(r, false);
            v["kind"] = json!("block");
            v["mine"] = json!(r.get::<i64, _>("owner_id") == uid);
            found.push((s, v["updated_at"].as_str().unwrap_or("").to_string(), v));
        }
        if !mine {
            for b in starters() {
                let s = sc(&b.name, &format!("{} {}", b.keywords, b.category), &b.description);
                if s == 0 { continue; }
                let mut v = starter_json(b, false);
                v["kind"] = json!("block");
                // starter blocks come first when nothing is searched: they are the library's front shelf
                found.push((s, "9999".into(), v));
            }
        }
    }

    if kind != "blocks" {
        let filter = if mine {
            "(l.owner_id = $1 OR p.owner_id = $1 OR perm.role IS NOT NULL
              OR (l.visibility = 'team' AND l.team_id IN (SELECT team_id FROM team_members WHERE user_id = $1)))"
        } else { "l.visibility = 'public'" };
        let rows = sqlx::query(&format!(
            "SELECT l.id, l.owner_id, l.name, l.description, l.visibility, l.team_id, l.uses, l.updated_at, u.login,
                    (SELECT count(*) FROM part_library_items i WHERE i.library_id = l.id) AS items,
                    ARRAY(SELECT CASE WHEN i.mpn <> '' THEN i.mpn ELSE i.vendor_id END FROM part_library_items i WHERE i.library_id = l.id ORDER BY i.added_at LIMIT 6) AS sample,
                    (SELECT string_agg(i.mpn || ' ' || i.manufacturer || ' ' || i.note, ' ') FROM part_library_items i WHERE i.library_id = l.id) AS words,
                    CASE WHEN l.owner_id = $1 OR p.owner_id = $1 OR perm.role = 'editor' THEN true ELSE false END AS can_edit
             FROM part_libraries l JOIN users u ON u.id = l.owner_id
             LEFT JOIN projects p ON p.id = l.project_id
             LEFT JOIN permissions perm ON perm.project_id = l.project_id AND perm.user_id = $1
             WHERE {filter} ORDER BY l.updated_at DESC LIMIT 2000"))
            .bind(uid).fetch_all(&state.pool).await.map_err(|e| anyhow::anyhow!("library parts: {e}"))?;
        for r in &rows {
            let words_in: String = r.get::<Option<String>, _>("words").unwrap_or_default();
            let s = sc(&r.get::<String, _>("name"), &words_in, &r.get::<String, _>("description"));
            if s == 0 { continue; }
            let updated: chrono::DateTime<chrono::Utc> = r.get("updated_at");
            let v = json!({
                "kind": "parts", "id": r.get::<Uuid, _>("id"), "name": r.get::<String, _>("name"), "description": r.get::<String, _>("description"),
                "owner": r.get::<String, _>("login"), "items": r.get::<i64, _>("items"), "sample": r.get::<Vec<String>, _>("sample"),
                "visibility": r.get::<String, _>("visibility"), "team_id": r.get::<Option<Uuid>, _>("team_id"), "uses": r.get::<i32, _>("uses"),
                "mine": r.get::<i64, _>("owner_id") == uid, "can_edit": r.get::<bool, _>("can_edit"), "updated_at": updated.to_rfc3339(),
            });
            found.push((s, updated.to_rfc3339(), v));
        }
    }
    Ok(Json(json!({ "items": rank(found, words.is_some(), limit) })))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ranks_by_match_then_date() {
        let v = |n: &str| json!({ "name": n });
        let found = vec![(1, "2026-01-01".to_string(), v("old")), (5, "2025-01-01".to_string(), v("best")), (1, "2026-06-01".to_string(), v("new"))];
        let by_date: Vec<String> = rank(found.clone(), false, 10).iter().map(|x| x["name"].as_str().unwrap().to_string()).collect();
        assert_eq!(by_date, ["new", "old", "best"]);
        let by_match: Vec<String> = rank(found, true, 2).iter().map(|x| x["name"].as_str().unwrap().to_string()).collect();
        assert_eq!(by_match, ["best", "new"]);
    }
}
