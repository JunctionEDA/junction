//! The review belongs to one sheet revision. Taking a picture is not sign-off.
use super::{internal, AppState, Caller, ProjectCtx};
use serde_json::{json, Value};
use uuid::Uuid;

pub(super) async fn pending<'a>(db: impl sqlx::PgExecutor<'a>, project: &ProjectCtx) -> Result<Vec<Uuid>, String> {
    let sheets: Vec<_> = project.docs.iter().filter(|d| d.doc_type == "kicad_sch").map(|d| d.id).collect();
    if sheets.is_empty() { return Ok(vec![]); }
    let reviews: Vec<(Uuid, bool, bool)> = sqlx::query_as(
        "SELECT r.doc_id, r.agent_edited, r.inspected_seq IS NOT DISTINCT FROM GREATEST(
             COALESCE((SELECT MAX(seq) FROM ops WHERE doc_id = r.doc_id), 0),
             COALESCE((SELECT MAX(seq) FROM snapshots WHERE doc_id = r.doc_id), 0))
         FROM mcp_schematic_reviews r WHERE r.doc_id = ANY($1)")
        .bind(&sheets).fetch_all(db).await.map_err(internal)?;
    // Inspect the parent and every sibling on the affected PCB. Merely looking
    // at another project must not start a mandatory review there.
    let mut pending = Vec::new();
    for board in super::pcbs_of(project) {
        if !board.docs.iter().any(|d| reviews.iter().any(|&(id, edited, _)| id == d.id && edited)) {
            continue;
        }
        for sheet in board.docs.iter().filter(|d| d.doc_type == "kicad_sch") {
            if !reviews.iter().any(|&(id, _, current)| id == sheet.id && current) {
                pending.push(sheet.id);
            }
        }
    }
    Ok(pending)
}

fn observations(text: &str) -> Result<&str, String> {
    let text = text.trim();
    if !(24..=3000).contains(&text.chars().count()) || text.split_whitespace().count() < 4 {
        return Err("Describe what you inspected on this sheet and its close-ups. Include connection checks and how you resolved layout issues and ERC warnings.".into());
    }
    Ok(text)
}

pub(super) async fn record(
    state: &AppState, caller: &Caller, project: &ProjectCtx, reply: &Value, result: &mut Value,
    notes: Option<&str>, images: usize,
) -> Result<(), String> {
    let id = reply["verificationDocId"].as_str().and_then(|s| s.parse::<Uuid>().ok())
        .filter(|id| project.docs.iter().any(|d| d.id == *id && d.doc_type == "kicad_sch"))
        .ok_or("No verified sheet was returned. Run check_layout with verify true.")?;
    let seq = reply["verificationSeq"].as_i64().ok_or("Missing sheet revision.")?;
    if crate::persist::head_seq(&state.pool, id).await.map_err(internal)? != seq {
        return Err("The schematic changed during review. Check the current sheet again.".into());
    }
    if result["ready"] != true {
        result["pcb_review"] = json!({"passed":false, "next":"Resolve the reported errors and layout problems. Then run check_layout with verify true again."});
        return Ok(());
    }
    if !caller.can_write || project.role != "editor" {
        result["pcb_review"] = json!({"passed":false, "next":"Only an editor with write access can record the review."});
        return Ok(());
    }
    let pages = result["verification_pages"].as_i64().and_then(|n| i32::try_from(n).ok())
        .filter(|&n| n > 0).ok_or("Missing schematic review page count.")?;
    if let Some(notes) = notes {
        let notes = observations(notes)?;
        let confirmed = sqlx::query(
            "UPDATE mcp_schematic_reviews SET inspected_seq = $2, inspection = $5, inspected_at = now()
             WHERE doc_id = $1 AND viewed_seq = $2 AND viewed_by = $3 AND viewed_client = $4
               AND viewed_pages @> ARRAY(SELECT generate_series(1, $6::integer))")
            .bind(id).bind(seq).bind(caller.user.id).bind(&caller.client).bind(notes).bind(pages)
            .execute(&state.pool).await.map_err(internal)?;
        if confirmed.rows_affected() != 1 {
            return Err(format!("Inspect this revision first. Use check_layout with verify true, no inspection and verification_page from 1 to {pages}. Review every image and resolve issues before signing off."));
        }
        result["pcb_review"] = json!({"passed":true,"revision":seq,"inspection":notes});
    } else {
        let required = result["render_views"].as_array().map_or(0, Vec::len);
        if images == 0 || images != required {
            return Err("Not all required schematic views rendered. Retry the visual check.".into());
        }
        // A successful render alone must never release a pending sheet.
        let page = result["verification_page"].as_i64().and_then(|n| i32::try_from(n).ok())
            .filter(|n| (1..=pages).contains(n)).ok_or("Invalid schematic review page.")?;
        let seen: Vec<i32> = sqlx::query_scalar(
            "INSERT INTO mcp_schematic_reviews AS r (doc_id, viewed_seq, viewed_by, viewed_client, viewed_pages)
             VALUES ($1, $2, $3, $4, ARRAY[$5::integer]) ON CONFLICT (doc_id) DO UPDATE
             SET viewed_seq = $2, viewed_by = $3, viewed_client = $4,
                 viewed_pages = CASE WHEN r.viewed_seq = $2 AND r.viewed_by = $3 AND r.viewed_client = $4
                    THEN array_append(array_remove(r.viewed_pages, $5), $5) ELSE ARRAY[$5] END
             RETURNING viewed_pages")
            .bind(id).bind(seq).bind(caller.user.id).bind(&caller.client).bind(page)
            .fetch_one(&state.pool).await.map_err(internal)?;
        let remaining: Vec<_> = (1..=pages).filter(|n| !seen.contains(n)).collect();
        result["pcb_review"] = json!({"passed":false, "revision":seq,
            "remaining_pages":remaining,
            "next":"Inspect the entire sheet and all close-ups. Request each remaining verification_page with verify true. Review ERC warnings and confirm connectivity. Fix issues and render again. Then repeat check_layout with verify true and inspection describing what you checked."});
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::{observations, pending, ProjectCtx, Uuid};

    #[test]
    fn requires_actual_observations() {
        assert!(observations("   ").is_err());
        assert!(observations("yes").is_err());
        assert!(observations("Checked the I2C pull-ups and all dividers. The nets match and ERC is clean.").is_ok());
    }

    #[tokio::test]
    #[ignore = "requires TEST_DATABASE_URL with PostgreSQL temporary table access"]
    async fn review_tracks_siblings_proposals_and_revisions() -> anyhow::Result<()> {
        let pool = sqlx::PgPool::connect(&std::env::var("TEST_DATABASE_URL")?).await?;
        let mut tx = pool.begin().await?;
        sqlx::raw_sql(
            "CREATE TEMP TABLE users (id bigint PRIMARY KEY);
             CREATE TEMP TABLE documents (id uuid PRIMARY KEY, doc_type text);
             CREATE TEMP TABLE ops (doc_id uuid, seq bigint);
             CREATE TEMP TABLE snapshots (LIKE ops);
             CREATE TEMP TABLE mcp_changes (doc_id uuid);
             CREATE TEMP TABLE design_proposals (doc_id uuid, status text);
             SET LOCAL search_path TO pg_temp;",
        ).execute(&mut *tx).await?;
        // PostgreSQL requires an explicit schema for calls to temporary functions.
        let migration = include_str!("../../migrations/0348_schematic_reviews.sql")
            .replace("mark_schematic_for_review()", "pg_temp.mark_schematic_for_review()");
        sqlx::raw_sql(&migration).execute(&mut *tx).await?;

        let id = Uuid::new_v4();
        let mut project = ProjectCtx { id, name: String::new(), role: "editor".into(), docs: vec![] };
        for path in ["a/a.kicad_pro", "a/a.kicad_sch", "a/child.kicad_sch", "b/b.kicad_pro", "b/b.kicad_sch"] {
            let doc_type = path.rsplit_once('.').unwrap().1;
            let doc = crate::persist::Document { id: Uuid::new_v4(), project_id: id, path: path.into(), doc_type: doc_type.into() };
            sqlx::query("INSERT INTO documents VALUES ($1, $2)").bind(doc.id).bind(doc_type).execute(&mut *tx).await?;
            project.docs.push(doc);
        }
        let (parent, child, other) = (project.docs[1].id, project.docs[2].id, project.docs[4].id);
        sqlx::query("INSERT INTO mcp_schematic_reviews (doc_id, viewed_seq, viewed_pages) VALUES ($1, 0, '{1}')")
            .bind(parent).execute(&mut *tx).await?;
        sqlx::query("INSERT INTO design_proposals VALUES ($1, 'pending')").bind(other).execute(&mut *tx).await?;
        assert!(pending(&mut *tx, &project).await.unwrap().is_empty());

        sqlx::query("INSERT INTO mcp_changes VALUES ($1)").bind(parent).execute(&mut *tx).await?;
        assert_eq!(pending(&mut *tx, &project).await.unwrap(), [parent, child]);
        let cleared: bool = sqlx::query_scalar("SELECT viewed_seq IS NULL AND viewed_pages = '{}' FROM mcp_schematic_reviews WHERE doc_id = $1")
            .bind(parent).fetch_one(&mut *tx).await?;
        assert!(cleared);
        sqlx::query("UPDATE mcp_schematic_reviews SET inspected_seq = 0").execute(&mut *tx).await?;
        assert_eq!(pending(&mut *tx, &project).await.unwrap(), [child]);
        sqlx::query("INSERT INTO mcp_schematic_reviews (doc_id, inspected_seq) VALUES ($1, 0)").bind(child).execute(&mut *tx).await?;
        assert!(pending(&mut *tx, &project).await.unwrap().is_empty());

        sqlx::query("UPDATE design_proposals SET status = 'accepted'").execute(&mut *tx).await?;
        assert_eq!(pending(&mut *tx, &project).await.unwrap(), [other]);
        sqlx::query("INSERT INTO snapshots VALUES ($1, 1)").bind(child).execute(&mut *tx).await?;
        sqlx::query("INSERT INTO ops VALUES ($1, 2)").bind(parent).execute(&mut *tx).await?;
        assert_eq!(pending(&mut *tx, &project).await.unwrap(), [parent, child, other]);
        tx.rollback().await?;
        Ok(())
    }
}
