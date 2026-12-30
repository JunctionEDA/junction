//! Which documents name which: a part studio its Derived sources and its board, an assembly the part studios of its
//! instances, a drawing its model, a system its boards.
//!
//! Every item document (itemdoc.rs) names another one by its id, as a string of its own under some key (`docId`,
//! `source`, `board`, …).  When it is held to a point of that document's history, the number stands in the same
//! object, under `version` (an assembly's pinned part), `at` (a Derived feature) or `seq` (an imported file, a part
//! in an Assembly context).  Nothing here knows the features: a new kind of reference that keeps to those two rules
//! is covered.
//!
//!   refs_of(text)       the documents a file names, and the points it holds them to
//!   repoint(text, ids)  the same file naming other documents: what a copy needs (transfer.rs)
//!   refresh(pool)       reads the documents that changed since they were last read into the table `doc_refs`
//!   refresh_points(…)   the same for the points of their history that are kept: before pruning
//!   users_of(pool, …)   who names a document, in every project
//!
//! `doc_refs` is what lets a part be used by another project: `persist::prune` keeps the points of a document's
//! history that something is held to, and moving or deleting one can say who uses it elsewhere.

use std::collections::{BTreeSet, HashMap};

use serde_json::Value;
use sqlx::{PgConnection, PgPool, Row};
use uuid::Uuid;

use crate::persist::{self, DbResult, Document};

pub(crate) type Ids = HashMap<Uuid, Uuid>;

/// A document another one names.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub(crate) struct Ref {
    pub doc: Uuid,
    /// the point of its history it is held to; None: it is followed as it changes
    pub seq: Option<i64>,
    /// it says where something was made, and nothing is lost without it (an Assembly context's assembly)
    pub weak: bool,
}

/// The document ids written in `text`, with where each starts.
fn uuids(text: &str) -> impl Iterator<Item = (usize, Uuid)> + '_ {
    let b = text.as_bytes();
    let mut i = 0;
    std::iter::from_fn(move || {
        while i + 36 <= b.len() {
            let at = i;
            if b[at + 8] == b'-' && b[at + 13] == b'-' && b[at + 18] == b'-' && b[at + 23] == b'-' {
                if let Ok(id) = Uuid::try_parse_ascii(&b[at..at + 36]) {
                    i += 36;
                    return Some((at, id));
                }
            }
            i += 1;
        }
        None
    })
}

/// `text` with every document id that `ids` knows replaced by the one it stands for.  None: it names none of them.
pub(crate) fn repoint(text: &str, ids: &Ids) -> Option<String> {
    if ids.is_empty() {
        return None;
    }
    let mut out = String::new();
    let mut from = 0;
    for (at, id) in uuids(text) {
        let Some(to) = ids.get(&id) else { continue };
        out.push_str(&text[from..at]);
        out.push_str(&to.to_string());
        from = at + 36;
    }
    if from == 0 {
        return None;
    }
    out.push_str(&text[from..]);
    Some(out)
}

/// The point of its history an object holds what it names to.  A file stored whole starts at 0, so a `seq` of 0 is
/// a point like any other; the other two are 0 when nothing is held.
fn held_to(o: &serde_json::Map<String, Value>) -> Option<i64> {
    [("version", 1), ("at", 1), ("seq", 0)].iter().find_map(|(k, least)| {
        let n = match o.get(*k) {
            Some(Value::Number(n)) => n.as_i64(),
            Some(Value::String(s)) if !s.is_empty() && s.len() < 18 && s.bytes().all(|c| c.is_ascii_digit()) => s.parse().ok(),
            _ => None,
        };
        n.filter(|n| n >= least)
    })
}

/// What an item document names, each once.  Any id counts: which of them are documents is the caller's to know.
pub(crate) fn refs_of(text: &str) -> Vec<Ref> {
    fn walk(v: &Value, context: bool, out: &mut BTreeSet<Ref>) {
        let id = |s: &str| (s.len() == 36).then(|| Uuid::try_parse(s).ok()).flatten();
        match v {
            Value::Object(o) => {
                let seq = held_to(o);
                let context = context || o.get("featureType").is_some_and(|t| t == "assembly-context");
                for (k, x) in o {
                    match x.as_str().and_then(id) {
                        Some(doc) => {
                            out.insert(Ref { doc, seq, weak: context && k == "assembly" });
                        }
                        None => walk(x, context, out),
                    }
                }
            }
            Value::Array(l) => {
                for x in l {
                    match x.as_str().and_then(id) {
                        Some(doc) => {
                            out.insert(Ref { doc, seq: None, weak: false });
                        }
                        None => walk(x, context, out),
                    }
                }
            }
            _ => {}
        }
    }
    let mut out = BTreeSet::new();
    if let Ok(doc) = serde_json::from_str::<Value>(text) {
        walk(&doc, false, &mut out);
    }
    out.into_iter().collect()
}

/// The changes that make an item document name the documents of `ids` instead: one per item that names one, each
/// setting only the parts of the item that do.
pub(crate) fn repoint_changes(text: &str, ids: &Ids) -> Vec<Value> {
    let Some(items) = crate::itemmerge::items_of(text) else { return Vec::new() };
    let mut out = Vec::new();
    for (id, item) in &items {
        let Some(o) = item.as_object() else { continue };
        let props: Vec<Value> = o
            .iter()
            .filter(|(k, _)| k.as_str() != "id")
            .filter_map(|(k, v)| {
                let new: Value = serde_json::from_str(&repoint(&v.to_string(), ids)?).ok()?;
                Some(serde_json::json!({ "path": [k], "value": new }))
            })
            .collect();
        if !props.is_empty() {
            out.push(serde_json::json!({ "id": id, "kind": "MODIFIED", "typeName": item["type"], "props": props }));
        }
    }
    out
}

const HEAD: &str = "GREATEST(COALESCE((SELECT MAX(o.seq) FROM ops o WHERE o.doc_id = d.id), 0),
                             COALESCE((SELECT MAX(s.seq) FROM snapshots s WHERE s.doc_id = d.id), 0))";

/// Read every item document that changed since it was last read, and note what it names.  Cheap when little did.
pub(crate) async fn refresh(pool: &PgPool) -> DbResult<usize> {
    let kinds: Vec<&str> = crate::itemdoc::ITEM_DOCS.to_vec();
    let docs: Vec<Document> = sqlx::query_as(&format!(
        "SELECT d.id, d.project_id, d.path, d.doc_type FROM documents d
          WHERE d.doc_type = ANY($1) AND d.refs_seq IS DISTINCT FROM {HEAD}"
    ))
    .bind(&kinds)
    .fetch_all(pool)
    .await?;
    let mut read = 0;
    for d in &docs {
        match refresh_doc(pool, d).await {
            Ok(()) => read += 1,
            // one that cannot be read keeps what was noted of it
            Err(e) => tracing::warn!(doc = %d.id, "what it names was not read: {e}"),
        }
    }
    Ok(read)
}

async fn refresh_doc(pool: &PgPool, d: &Document) -> DbResult<()> {
    let Some((snap, bytes)) = persist::latest_snapshot(pool, d.id).await? else { return Ok(()) };
    let ops = persist::ops_since(pool, d.id, snap).await?;
    let seq = ops.last().map_or(snap, |o| o.seq);
    let file = String::from_utf8_lossy(&bytes);
    let text = crate::itemdoc::fold_text(&file, &ops.iter().map(|o| &o.changes).collect::<Vec<_>>()).unwrap_or_else(|_| file.into_owned());
    let mut tx = pool.begin().await?;
    note(&mut tx, d.id, 0, &text).await?;
    sqlx::query("UPDATE documents SET refs_seq = $2 WHERE id = $1").bind(d.id).bind(seq).execute(&mut *tx).await?;
    tx.commit().await
}

/// Write down what `doc` names, as it is (`at` 0) or was at a point of its history.
async fn note(conn: &mut PgConnection, doc: Uuid, at: i64, text: &str) -> DbResult<()> {
    let refs: Vec<Ref> = refs_of(text).into_iter().filter(|r| r.doc != doc).collect();
    sqlx::query("DELETE FROM doc_refs WHERE doc_id = $1 AND at = $2").bind(doc).bind(at).execute(&mut *conn).await?;
    if refs.is_empty() {
        return Ok(());
    }
    sqlx::query(
        "INSERT INTO doc_refs (doc_id, at, to_doc, seq, weak)
         SELECT $1, $2, r.doc, r.seq, bool_and(r.weak) FROM UNNEST($3::uuid[], $4::bigint[], $5::boolean[]) AS r(doc, seq, weak)
          WHERE EXISTS (SELECT 1 FROM documents t WHERE t.id = r.doc) GROUP BY r.doc, r.seq",
    )
    .bind(doc)
    .bind(at)
    .bind(refs.iter().map(|r| r.doc).collect::<Vec<_>>())
    .bind(refs.iter().map(|r| r.seq.unwrap_or(-1)).collect::<Vec<_>>())
    .bind(refs.iter().map(|r| r.weak).collect::<Vec<_>>())
    .execute(&mut *conn)
    .await?;
    Ok(())
}

/// What item documents named at the points of their history that are kept: a version of the project, or a point
/// something is held to.  Each is read once (history does not change) and marked with a row of its own that names
/// itself.  Call `refresh` first.
pub(crate) async fn refresh_points(pool: &PgPool) -> DbResult<usize> {
    let kinds: Vec<&str> = crate::itemdoc::ITEM_DOCS.to_vec();
    // points nothing is held to any more
    sqlx::query(
        "DELETE FROM doc_refs r WHERE r.at > 0
            AND NOT EXISTS (SELECT 1 FROM version_docs v WHERE v.doc_id = r.doc_id AND v.seq = r.at)
            AND NOT EXISTS (SELECT 1 FROM doc_refs p WHERE p.to_doc = r.doc_id AND p.seq = r.at AND NOT (p.doc_id = r.doc_id AND p.at = r.at))",
    )
    .execute(pool)
    .await?;
    let mut read = 0;
    loop {
        let points: Vec<(Uuid, i64)> = sqlx::query_as(
            "SELECT p.doc_id, p.seq FROM (SELECT to_doc AS doc_id, seq FROM doc_refs WHERE seq > 0 UNION SELECT doc_id, seq FROM version_docs WHERE seq > 0) p
               JOIN documents d ON d.id = p.doc_id
              WHERE d.doc_type = ANY($1)
                AND NOT EXISTS (SELECT 1 FROM doc_refs m WHERE m.doc_id = p.doc_id AND m.at = p.seq AND m.to_doc = p.doc_id)
              LIMIT 500",
        )
        .bind(&kinds)
        .fetch_all(pool)
        .await?;
        if points.is_empty() {
            return Ok(read);
        }
        for (doc, seq) in points {
            // one that cannot be read any more is marked all the same, so it is not tried for ever
            let text = crate::transfer::text_at(pool, doc, seq).await.unwrap_or_default();
            let mut tx = pool.begin().await?;
            note(&mut tx, doc, seq, &text).await?;
            sqlx::query("INSERT INTO doc_refs (doc_id, at, to_doc, seq, weak) VALUES ($1, $2, $1, $2, TRUE)").bind(doc).bind(seq).execute(&mut *tx).await?;
            tx.commit().await?;
            read += 1;
        }
    }
}

/// A document that names another, wherever it is.
#[derive(Debug, Clone)]
pub(crate) struct User {
    pub doc: Uuid,
    pub path: String,
    pub doc_type: String,
    pub project: Uuid,
    pub to: Uuid,
    /// the point of its history it is held to; None: it is followed as it changes
    pub seq: Option<i64>,
}

/// Who names one of `docs` (their own project included), leaving out what is in a trash.  Call `refresh` first.
pub(crate) async fn users_of(pool: &PgPool, docs: &[Uuid]) -> DbResult<Vec<User>> {
    let rows = sqlx::query(
        "SELECT r.doc_id, r.to_doc, r.seq, d.path, d.doc_type, d.project_id
           FROM doc_refs r JOIN documents d ON d.id = r.doc_id JOIN projects p ON p.id = d.project_id
          WHERE r.to_doc = ANY($1) AND r.at = 0 AND NOT r.weak AND p.deleted_at IS NULL AND d.path NOT LIKE '.trash.collab/%'
          ORDER BY d.path, r.seq",
    )
    .bind(docs)
    .fetch_all(pool)
    .await?;
    Ok(rows
        .into_iter()
        .map(|r| User { doc: r.get("doc_id"), path: r.get("path"), doc_type: r.get("doc_type"), project: r.get("project_id"), to: r.get("to_doc"), seq: Some(r.get::<i64, _>("seq")).filter(|s| *s >= 0) })
        .collect())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    const A: &str = "11111111-1111-4111-8111-111111111111";
    const B: &str = "22222222-2222-4222-8222-222222222222";
    const C: &str = "33333333-3333-4333-8333-333333333333";
    fn u(s: &str) -> Uuid {
        s.parse().unwrap()
    }
    fn item_doc(items: Value) -> String {
        json!({ "junction": "assembly", "version": 1, "items": items }).to_string()
    }

    #[test]
    fn what_a_document_names_and_the_points_it_is_held_to() {
        let text = item_doc(json!([
            { "id": "i1", "type": "instance", "source": { "kind": "part", "docId": A, "body": "b", "version": "12" } },
            { "id": "i2", "type": "instance", "source": { "kind": "part", "docId": A, "body": "b" } },
            { "id": "f1", "type": "feature", "featureType": "derived", "params": { "source": B, "at": 7 } },
            { "id": "f2", "type": "feature", "featureType": "import-file", "params": { "file": { "docId": C, "seq": 3, "path": "a.step" } } },
        ]));
        let r = |d: &str, seq: Option<i64>| Ref { doc: u(d), seq, weak: false };
        assert_eq!(refs_of(&text), vec![r(A, None), r(A, Some(12)), r(B, Some(7)), r(C, Some(3))]);
        // the first version of a stored file is number 0; "at": 0 and an empty version hold to nothing
        let text = item_doc(json!([
            { "id": "f", "type": "feature", "params": { "file": { "docId": C, "seq": 0 } } },
            { "id": "g", "type": "feature", "params": { "source": B, "at": 0 } },
            { "id": "i", "type": "instance", "source": { "docId": A, "version": "" } },
        ]));
        assert_eq!(refs_of(&text), vec![r(A, None), r(B, None), r(C, Some(0))]);
        assert!(refs_of("not json").is_empty() && refs_of(&item_doc(json!([]))).is_empty());
    }

    #[test]
    fn an_assembly_context_only_remembers_its_assembly() {
        let text = item_doc(json!([{ "id": "f", "type": "feature", "featureType": "assembly-context",
            "params": { "assembly": A, "items": [{ "docId": B, "seq": 4 }] } }]));
        assert_eq!(refs_of(&text), vec![Ref { doc: u(A), seq: None, weak: true }, Ref { doc: u(B), seq: Some(4), weak: false }]);
        // the same key anywhere else is a reference like any other
        let cam = item_doc(json!([{ "id": "s", "type": "setup", "assembly": A }]));
        assert_eq!(refs_of(&cam), vec![Ref { doc: u(A), seq: None, weak: false }]);
    }

    #[test]
    fn a_copy_names_the_copies() {
        let ids: Ids = [(u(A), u(B))].into();
        let text = format!("é {{\"docId\":\"{A}\",\"tab:{A}\":1,\"other\":\"{C}\"}}");
        assert_eq!(repoint(&text, &ids).unwrap(), format!("é {{\"docId\":\"{B}\",\"tab:{B}\":1,\"other\":\"{C}\"}}"));
        assert!(repoint(&format!("{{\"docId\":\"{C}\"}}"), &ids).is_none());
        assert!(repoint(&text, &Ids::new()).is_none());
        // something with the dashes of an id that is not one, right before one
        let near = format!("zzzzzzzz-zzzz-zzzz-zzzz-zzzz{A}");
        assert_eq!(repoint(&near, &ids).unwrap(), format!("zzzzzzzz-zzzz-zzzz-zzzz-zzzz{B}"));
    }

    #[test]
    fn repointing_as_an_edit_touches_only_what_names_one() {
        let ids: Ids = [(u(A), u(B))].into();
        let text = item_doc(json!([
            { "id": "i1", "type": "instance", "name": "Lid", "source": { "kind": "part", "docId": A, "body": "b" }, "transform": [1, 0] },
            { "id": "i2", "type": "instance", "name": "Box", "source": { "kind": "part", "docId": C, "body": "b" } },
        ]));
        let ch = repoint_changes(&text, &ids);
        assert_eq!(ch, vec![json!({ "id": "i1", "kind": "MODIFIED", "typeName": "instance",
            "props": [{ "path": ["source"], "value": { "kind": "part", "docId": B, "body": "b" } }] })]);
        let after = crate::itemdoc::fold_text(&text, &[&json!(ch)]).unwrap();
        assert_eq!(refs_of(&after).iter().map(|r| r.doc).collect::<Vec<_>>(), vec![u(B), u(C)]);
    }
}
