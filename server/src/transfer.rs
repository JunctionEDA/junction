//! Copying and moving documents from one project to another, with their history: "Copy to project…" and "Move to
//! project…" on the Home tab and the tabs (web/platform/doctabs/transfer.ts), the assistant's `copy_to_project`
//! tool (mcp.rs), and the copying behind "Make a copy" of a project and Duplicate.
//!
//!   POST /api/projects/{id}/docs/transfer   {to, documents?, folders?, folder?, move?, history?, force?, dry_run?}
//!
//! **What comes along.**  A document that names another by its id (doc_refs.rs: a part studio its Derived
//! sources and its board, an assembly the parts of its instances) brings it, and what that one names, so nothing
//! in the other project reads from this one.  A board, a schematic or a project file is part of a PCB (shell.rs)
//! and brings the whole PCB; the 3D models, sheets and libraries a PCB finds by path outside its folder come too
//! and keep the place they have relative to it.  The ids inside a copy are the copies', in every stored file and
//! every edit, so the copy's whole history reads from the project it is in.
//!
//! **Where it lands.**  What was asked for goes into the target folder under its own name ("Lid 2" when that is
//! taken).  What comes along keeps its place next to it.  A part both projects have already, letter for letter
//! and at the same place (a standard screw, a supplier's STEP file), is used rather than copied again.
//!
//! **Moving** gives a document its new project and path and nothing else: its id, history, comments and links
//! stay.  What comes along moves too, unless something that stays behind uses it as well: then it is copied and the
//! moved document names the copy.  A move that takes something away from a document that stays is refused with the
//! names, unless `force`.

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet, VecDeque};

use axum::extract::{Path, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::Json;
use serde::Deserialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use sqlx::{PgConnection, PgPool, Row};
use uuid::Uuid;

use crate::access::{self, Viewer};
use crate::auth::AuthUser;
use crate::doc_refs::{refs_of, repoint, repoint_changes, Ids, Ref};
use crate::doc_trash::{self, exact};
use crate::error::{AppError, AppResult};
use crate::http::{is_local_state_path, notify_docs, safe_zip_name, MAX_FILES};
use crate::itemdoc::is_item_doc;
use crate::lenient_json::LenientJson;
use crate::mcp_folders::{base_of, dir_of, join, path_key};
use crate::persist::{self, DbResult, Document, User};
use crate::shell::{clean_folder, in_folder, restem};
use crate::AppState;

mod schematic;
mod sheet_tree;

// ------------------------------------------------------------------ the rows of a copy

/// How much of a document's history its copy has.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Depth {
    /// every stored file and every edit, under the numbers they have
    Full,
    /// the document as it is now, and the points of its history something else is held to
    Now,
}

/// A document to copy.
#[derive(Debug, Clone)]
pub(crate) struct CopyOf {
    pub src: Document,
    pub path: String,
    /// the points of its history that something in the copy is held to
    pub pins: BTreeSet<i64>,
}

/// Copy documents into a project, and make what they say of each other mean the copies.  `ids` may already know
/// documents that stand for others (one the target has already); it leaves knowing every copy.
pub(crate) async fn copy_documents(
    conn: &mut PgConnection,
    user: i64,
    into: Uuid,
    list: &[CopyOf],
    depth: Depth,
    label: &str,
    ids: &mut Ids,
) -> DbResult<Vec<Document>> {
    let mut made: Vec<Document> = Vec::with_capacity(list.len());
    for c in list {
        let doc: Document = sqlx::query_as(
            "INSERT INTO documents (project_id, path, doc_type) VALUES ($1, $2, $3) RETURNING id, project_id, path, doc_type",
        )
        .bind(into)
        .bind(&c.path)
        .bind(&c.src.doc_type)
        .fetch_one(&mut *conn)
        .await?;
        ids.insert(c.src.id, doc.id);
        made.push(doc);
    }
    for (c, doc) in list.iter().zip(&made) {
        copy_rows(&mut *conn, user, c, doc.id, depth, label).await?;
        if is_item_doc(&doc.doc_type) || doc.doc_type == "kicad_pro" {
            repoint_rows(&mut *conn, doc.id, ids).await?;
        }
    }
    Ok(made)
}

async fn copy_rows(conn: &mut PgConnection, user: i64, c: &CopyOf, to: Uuid, depth: Depth, label: &str) -> DbResult<()> {
    // Read first: what is written meanwhile is not part of the copy.
    let row = sqlx::query(
        "SELECT (SELECT MAX(seq) FROM snapshots WHERE doc_id = $1) AS newest, COALESCE((SELECT MAX(seq) FROM ops WHERE doc_id = $1), 0) AS op",
    )
    .bind(c.src.id)
    .fetch_one(&mut *conn)
    .await?;
    let newest: Option<i64> = row.get("newest");
    let head = row.get::<i64, _>("op").max(newest.unwrap_or(0));
    // a file stored whole each time (a STEP model, a library) has no edits: its versions are its stored files, and
    // an import holds on to one of them by its number
    let files = !crate::dockind::of(&c.src.doc_type).journalled();
    let mut snaps: BTreeSet<i64> = BTreeSet::new();
    let mut edits: Vec<(i64, i64)> = Vec::new();
    if depth == Depth::Now {
        for pin in c.pins.iter().filter(|p| **p <= head) {
            let base: Option<i64> = sqlx::query_scalar("SELECT MAX(seq) FROM snapshots WHERE doc_id = $1 AND seq <= $2").bind(c.src.id).bind(pin).fetch_one(&mut *conn).await?;
            if let Some(base) = base {
                snaps.insert(base);
                edits.push((base, *pin));
            }
        }
        if let Some(n) = newest {
            snaps.insert(n);
            edits.push((n, head));
        }
    }
    let all = depth == Depth::Full || (files && !c.pins.is_empty());
    let snaps: Vec<i64> = snaps.into_iter().collect();
    // the same stored files: both rows point at one blob (blobs.rs)
    sqlx::query(
        "INSERT INTO snapshots (doc_id, seq, content, blob, size, name, uploader_id, created_at)
         SELECT $2, seq, content, blob, size, CASE WHEN $6 AND seq = $7 THEN $8 ELSE name END,
                CASE WHEN $6 AND seq = $7 THEN $9 ELSE uploader_id END, CASE WHEN $6 AND seq = $7 THEN now() ELSE created_at END
           FROM snapshots WHERE doc_id = $1 AND seq <= $3 AND ($4 OR seq = ANY($5))",
    )
    .bind(c.src.id)
    .bind(to)
    .bind(head)
    .bind(all)
    .bind(&snaps)
    .bind(depth == Depth::Now)
    .bind(newest)
    .bind(label)
    .bind(user)
    .execute(&mut *conn)
    .await?;
    sqlx::query(
        "INSERT INTO ops (doc_id, seq, author_id, client_id, client_op_id, base_seq, changes, created_at)
         SELECT $2, o.seq, o.author_id, o.client_id, o.client_op_id, o.base_seq, o.changes, o.created_at FROM ops o
          WHERE o.doc_id = $1 AND o.seq <= $3
            AND ($4 OR EXISTS (SELECT 1 FROM UNNEST($5::bigint[], $6::bigint[]) AS r(a, b) WHERE o.seq > r.a AND o.seq <= r.b))",
    )
    .bind(c.src.id)
    .bind(to)
    .bind(head)
    .bind(depth == Depth::Full)
    .bind(edits.iter().map(|r| r.0).collect::<Vec<_>>())
    .bind(edits.iter().map(|r| r.1).collect::<Vec<_>>())
    .execute(&mut *conn)
    .await?;
    // the picture the Home tab shows, so a copy does not stand there blank until it is opened
    sqlx::query("INSERT INTO doc_previews (doc_id, fit, seq, svg) SELECT $2, fit, seq, svg FROM doc_previews WHERE doc_id = $1")
        .bind(c.src.id)
        .bind(to)
        .execute(&mut *conn)
        .await?;
    Ok(())
}

/// Every stored file and every edit of a copy names the copies.
async fn repoint_rows(conn: &mut PgConnection, doc: Uuid, ids: &Ids) -> DbResult<()> {
    let seqs: Vec<i64> = sqlx::query_scalar("SELECT seq FROM snapshots WHERE doc_id = $1 ORDER BY seq").bind(doc).fetch_all(&mut *conn).await?;
    for seq in seqs {
        let Some((_, bytes)) = persist::snapshot_bytes(&mut *conn, doc, persist::Which::At(seq)).await? else { continue };
        let Some(text) = std::str::from_utf8(&bytes).ok().and_then(|t| repoint(t, ids)) else { continue };
        let blob = crate::blobs::put(&mut *conn, text.as_bytes(), Some(doc)).await?;
        sqlx::query("UPDATE snapshots SET blob = $3, size = $4, content = NULL WHERE doc_id = $1 AND seq = $2")
            .bind(doc)
            .bind(seq)
            .bind(&blob)
            .bind(text.len() as i64)
            .execute(&mut *conn)
            .await?;
    }
    let mut after = i64::MIN;
    loop {
        let rows: Vec<(i64, String)> = sqlx::query_as("SELECT seq, changes::text FROM ops WHERE doc_id = $1 AND seq > $2 ORDER BY seq LIMIT 500")
            .bind(doc)
            .bind(after)
            .fetch_all(&mut *conn)
            .await?;
        let Some((last, _)) = rows.last() else { return Ok(()) };
        after = *last;
        let (seqs, texts): (Vec<i64>, Vec<String>) = rows.iter().filter_map(|(s, t)| Some((*s, repoint(t, ids)?))).unzip();
        if !seqs.is_empty() {
            sqlx::query("UPDATE ops SET changes = r.t::jsonb FROM UNNEST($2::bigint[], $3::text[]) AS r(s, t) WHERE ops.doc_id = $1 AND ops.seq = r.s")
                .bind(doc)
                .bind(&seqs)
                .bind(&texts)
                .execute(&mut *conn)
                .await?;
        }
    }
}

// ------------------------------------------------------------------ what comes along

/// Why a document is part of a transfer.
#[derive(Debug, Clone, PartialEq, Eq)]
enum Why {
    Asked,
    /// it belongs to the PCB in this folder
    Pcb(String),
    /// this document names it by its id
    UsedBy(Uuid),
    /// this board, schematic or library table finds it by its path
    FoundBy(Uuid),
}

/// The files that are the PCB: where one of them goes, all of it goes.  A library or a 3D model in a PCB's folder can
/// go somewhere on its own.
fn is_the_pcb(doc_type: &str) -> bool {
    matches!(doc_type, "kicad_pro" | "kicad_sch" | "kicad_pcb")
}

/// The kinds of file that make up a PCB at the project's root, where everything else of the project lies too.
fn of_kicad(doc_type: &str) -> bool {
    matches!(doc_type, "kicad_pro" | "kicad_sch" | "kicad_pcb" | "lib_table" | "footprint" | "symbol_lib" | "worksheet" | "design_rules" | "design_block" | "database_lib" | "spice_model")
}

/// The project the documents come from.
struct Source<'a> {
    docs: &'a [Document],
    by_id: HashMap<Uuid, &'a Document>,
    /// the folders that are a PCB's own; "" is a PCB at the project's root
    pcbs: Vec<String>,
}

impl<'a> Source<'a> {
    fn new(docs: &'a [Document]) -> Source<'a> {
        let mut pcbs: Vec<String> = Vec::new();
        for d in docs.iter().filter(|d| d.doc_type == "kicad_pro") {
            let dir = dir_of(&d.path).to_string();
            if !pcbs.contains(&dir) {
                pcbs.push(dir);
            }
        }
        // sheets and boards outside every PCB folder: they ride with the project's one PCB, else they are one at the root
        let stray = |d: &&Document| matches!(d.doc_type.as_str(), "kicad_sch" | "kicad_pcb") && !pcbs.iter().any(|p| in_folder(&d.path, p));
        if pcbs.len() != 1 && docs.iter().any(|d| stray(&d)) {
            pcbs.push(String::new());
        }
        Source { docs, by_id: docs.iter().map(|d| (d.id, d)).collect(), pcbs }
    }

    /// The folder of the PCB a document belongs to.
    fn pcb_of(&self, d: &Document) -> Option<&str> {
        let own = self.pcbs.iter().filter(|p| in_folder(&d.path, p)).max_by_key(|p| p.len()).map(String::as_str);
        match own {
            // at the root lies everything: only KiCad's own files are the PCB's
            Some("") if !of_kicad(&d.doc_type) => None,
            Some(p) => Some(p),
            None if matches!(d.doc_type.as_str(), "kicad_sch" | "kicad_pcb") => self.pcbs.first().map(String::as_str),
            None => None,
        }
    }

    fn pcb_docs(&self, dir: &str) -> Vec<&'a Document> {
        self.docs.iter().filter(|d| self.pcb_of(d) == Some(dir)).collect()
    }

    /// What a PCB at the project's root is called: like its project file, else like its root sheet or its board.
    fn root_name(&self) -> String {
        let mine = self.pcb_docs("");
        let stem = |ext: &str| mine.iter().filter(|d| d.path.ends_with(ext)).min_by_key(|d| d.path.len()).map(|d| base_of(&d.path).trim_end_matches(ext).to_string());
        stem(".kicad_pro").or_else(|| stem(".kicad_sch")).or_else(|| stem(".kicad_pcb")).unwrap_or_else(|| "PCB".into())
    }
}

/// Use the same folder ownership for the sheet hierarchy as for copying a PCB.
/// In particular a nested PCB owns its own sheets, even under a PCB at the root.
pub(crate) fn pcb_documents<'a>(docs: &'a [Document], doc: &Document) -> Vec<&'a Document> {
    let source = Source::new(docs);
    source.pcb_of(doc).map(|dir| source.pcb_docs(dir)).unwrap_or_default()
}

/// What was asked for, and everything it needs.
#[derive(Default)]
struct Along {
    /// each document once, what a document names before the document wherever that is possible
    order: Vec<Uuid>,
    why: HashMap<Uuid, Why>,
    pins: HashMap<Uuid, BTreeSet<i64>>,
    /// the PCBs among it, by their folders
    pcbs: BTreeSet<String>,
}

impl Along {
    /// The PCB a document goes with.
    fn pcb_of<'s>(&self, from: &'s Source<'_>, d: &Document) -> Option<&'s str> {
        from.pcb_of(d).filter(|p| self.pcbs.contains(*p))
    }
}

/// Reads the documents while a transfer is planned: the database, or a test's.
trait Texts {
    /// The text of a document at a point of its history; None: as it is now.
    async fn text(&self, d: &Document, at: Option<i64>) -> Option<String>;
    /// Whether the target's document says what the source's does, once the ids in that are the target's: now, and
    /// at each point something holds the source's to.
    async fn same(&self, source: &Document, target: &Document, held: &BTreeSet<i64>, ids: &Ids) -> bool;
}

struct Stored<'a>(&'a AppState);

impl Texts for Stored<'_> {
    async fn text(&self, d: &Document, at: Option<i64>) -> Option<String> {
        match at {
            None => doc_trash::text_now(self.0, d).await,
            Some(seq) => text_at(&self.0.pool, d.id, seq).await,
        }
    }

    async fn same(&self, source: &Document, target: &Document, held: &BTreeSet<i64>, ids: &Ids) -> bool {
        let none = Ids::new();
        let (a, b) = (words(self.0, source, ids).await, words(self.0, target, &none).await);
        if a.is_none() || a != b {
            return false;
        }
        for seq in held {
            let (a, b) = if is_item_doc(&source.doc_type) {
                let (a, b) = (text_at(&self.0.pool, source.id, *seq).await, text_at(&self.0.pool, target.id, *seq).await);
                (a.map(|t| repoint(&t, ids).unwrap_or(t).into_bytes()), b.map(String::into_bytes))
            } else {
                (blob_at(&self.0.pool, source.id, *seq).await, blob_at(&self.0.pool, target.id, *seq).await)
            };
            if a.is_none() || a != b {
                return false;
            }
        }
        true
    }
}

/// Which stored file (blobs.rs) a document stored whole was at a point of its history.
async fn blob_at(pool: &PgPool, doc: Uuid, seq: i64) -> Option<Vec<u8>> {
    sqlx::query_scalar::<_, Option<Vec<u8>>>("SELECT blob FROM snapshots WHERE doc_id = $1 AND seq <= $2 ORDER BY seq DESC LIMIT 1").bind(doc).bind(seq).fetch_optional(pool).await.ok()??
}

/// An item document as it was at a point of its history.
pub(crate) async fn text_at(pool: &PgPool, doc: Uuid, seq: i64) -> Option<String> {
    let base: Option<i64> = sqlx::query_scalar("SELECT MAX(seq) FROM snapshots WHERE doc_id = $1 AND seq <= $2").bind(doc).bind(seq).fetch_one(pool).await.ok()?;
    let file = String::from_utf8(persist::snapshot_at(pool, doc, base?).await.ok()??).ok()?;
    let changes: Vec<Value> = sqlx::query_scalar("SELECT changes FROM ops WHERE doc_id = $1 AND seq > $2 AND seq <= $3 ORDER BY seq").bind(doc).bind(base?).bind(seq).fetch_all(pool).await.ok()?;
    crate::itemdoc::fold_text(&file, &changes.iter().collect::<Vec<_>>()).ok().or(Some(file))
}

async fn gather(from: &Source<'_>, texts: &impl Texts, asked: &[Uuid]) -> Along {
    let mut along = Along::default();
    let mut names: HashMap<Uuid, Vec<Uuid>> = HashMap::new();
    // what is still to be read: a document as it is now (None), or as it was at a point something holds it to
    let mut queue: VecDeque<(Uuid, Option<i64>)> = VecDeque::new();
    let mut seen: HashSet<(Uuid, Option<i64>)> = HashSet::new();
    let mut scanned: HashSet<Uuid> = HashSet::new();

    fn add(from: &Source<'_>, along: &mut Along, queue: &mut VecDeque<(Uuid, Option<i64>)>, seen: &mut HashSet<(Uuid, Option<i64>)>, d: &Document, why: Why) {
        if d.doc_type == "project_shell" || along.why.contains_key(&d.id) {
            return;
        }
        along.why.insert(d.id, why);
        if seen.insert((d.id, None)) {
            queue.push_back((d.id, None));
        }
        if let Some(dir) = from.pcb_of(d).filter(|_| is_the_pcb(&d.doc_type)) {
            if along.pcbs.insert(dir.to_string()) {
                for m in from.pcb_docs(dir) {
                    add(from, along, queue, seen, m, Why::Pcb(dir.to_string()));
                }
            }
        }
    }
    for id in asked {
        if let Some(d) = from.by_id.get(id) {
            add(from, &mut along, &mut queue, &mut seen, d, Why::Asked);
        }
    }
    loop {
        while let Some((id, seq)) = queue.pop_front() {
            let d = from.by_id[&id];
            if !is_item_doc(&d.doc_type) {
                continue;
            }
            let Some(text) = texts.text(d, seq).await else { continue };
            for r in refs_of(&text) {
                let Some(t) = from.by_id.get(&r.doc).filter(|t| t.id != id && t.doc_type != "project_shell") else { continue };
                if r.weak {
                    continue;
                }
                names.entry(id).or_default().push(t.id);
                if let Some(at) = r.seq {
                    along.pins.entry(t.id).or_default().insert(at);
                    // what it named then comes too, though it may name something else now
                    if seen.insert((t.id, Some(at))) {
                        queue.push_back((t.id, Some(at)));
                    }
                }
                add(from, &mut along, &mut queue, &mut seen, t, Why::UsedBy(id));
            }
        }
        // the files KiCad's own find by path: outside every PCB's folder, or beside a PCB at the root
        let mut found: Vec<(&Document, Uuid)> = Vec::new();
        let readers: Vec<&Document> = along.why.keys().filter(|id| !scanned.contains(id)).filter_map(|id| from.by_id.get(id).copied()).filter(|d| finds_by_path(&d.doc_type)).collect();
        for d in readers {
            scanned.insert(d.id);
            let loose: Vec<(&Document, String)> = from.docs.iter().filter(|x| !along.why.contains_key(&x.id) && !is_item_doc(&x.doc_type) && from.pcb_of(x).is_none()).filter_map(|x| Some((x, path_key(x)?))).collect();
            if loose.is_empty() {
                continue;
            }
            let Some(text) = texts.text(d, None).await else { continue };
            found.extend(loose.into_iter().filter(|(_, key)| text.contains(key.as_str())).map(|(x, _)| (x, d.id)));
        }
        for (x, by) in &found {
            add(from, &mut along, &mut queue, &mut seen, x, Why::FoundBy(*by));
        }
        if queue.is_empty() && found.is_empty() {
            break;
        }
    }

    // what a document names first; a ring (two parts shaped round each other) is entered where it is met
    let mut left: Vec<Uuid> = along.why.keys().copied().collect();
    left.sort_by_key(|id| &from.by_id[id].path);
    let mut state: HashMap<Uuid, bool> = HashMap::new();
    for start in left {
        let mut stack = vec![(start, false)];
        while let Some((id, done)) = stack.pop() {
            if done {
                along.order.push(id);
                continue;
            }
            if state.insert(id, true).is_some() {
                continue;
            }
            stack.push((id, true));
            for n in names.get(&id).into_iter().flatten() {
                if !state.contains_key(n) {
                    stack.push((*n, false));
                }
            }
        }
    }
    along
}

/// The kinds of KiCad file that name others by path.
fn finds_by_path(doc_type: &str) -> bool {
    matches!(doc_type, "kicad_pcb" | "kicad_sch" | "kicad_pro" | "footprint" | "lib_table")
}

// ------------------------------------------------------------------ where it lands

/// The folders at a project's root that its assemblies share (suppliers/model.ts): what is in them stays in them.
const SHARED: [&str; 2] = ["Library parts", "models"];

/// The project the documents go into, as far as it is decided: its own documents and what is on its way.
struct Target<'a> {
    docs: &'a [Document],
    /// lower case
    taken: HashSet<String>,
    pcbs: Vec<String>,
}

impl<'a> Target<'a> {
    fn new(docs: &'a [Document]) -> Target<'a> {
        Target {
            docs,
            taken: docs.iter().map(|d| d.path.to_lowercase()).collect(),
            pcbs: docs.iter().filter(|d| d.doc_type == "kicad_pro").map(|d| dir_of(&d.path).to_string()).filter(|d| !d.is_empty()).collect(),
        }
    }
    fn at(&self, path: &str) -> Option<&'a Document> {
        let low = path.to_lowercase();
        self.docs.iter().find(|d| d.path.to_lowercase() == low)
    }
    fn has(&self, path: &str) -> bool {
        self.taken.contains(&path.to_lowercase())
    }
    fn has_folder(&self, folder: &str) -> bool {
        let f = folder.to_lowercase();
        self.taken.iter().any(|p| *p == f || in_folder(p, &f))
    }
    fn take(&mut self, path: &str) {
        self.taken.insert(path.to_lowercase());
    }
    fn in_pcb(&self, folder: &str) -> Option<&str> {
        self.pcbs.iter().find(|p| p.as_str() == folder || in_folder(folder, p)).map(String::as_str)
    }
    /// "Lid.jpart", or the first of "Lid 2.jpart", "Lid 3.jpart"… nobody has.
    fn free(&self, path: &str) -> String {
        if !self.has(path) {
            return path.to_string();
        }
        let (dir, base) = (dir_of(path), base_of(path));
        let (stem, ext) = base.rsplit_once('.').map_or((base, String::new()), |(s, e)| (s, format!(".{e}")));
        (2..).map(|i| join(dir, &format!("{stem} {i}{ext}"))).find(|p| !self.has(p)).unwrap()
    }
    fn free_folder(&self, folder: &str) -> String {
        if !self.has_folder(folder) {
            return folder.to_string();
        }
        (2..).map(|i| format!("{folder} {i}")).find(|p| !self.has_folder(p)).unwrap()
    }
}

/// A path as seen from one of the folders above it ("" is the project's root).
fn below<'p>(path: &'p str, folder: &str) -> &'p str {
    if folder.is_empty() { path } else { path.strip_prefix(folder).map_or(path, |r| r.trim_start_matches('/')) }
}

/// The deepest folder that contains both.
fn common<'p>(a: &'p str, b: &str) -> &'p str {
    let mut end = 0;
    let (mut x, mut y) = (a.split('/'), b.split('/'));
    while let (Some(p), Some(q)) = (x.next(), y.next()) {
        if p.is_empty() || p != q {
            break;
        }
        end += p.len() + usize::from(end > 0);
    }
    &a[..end]
}

/// What happens to one document.
#[derive(Debug, Clone, PartialEq, Eq)]
enum Act {
    Copy,
    Move,
    /// the target has the very same document already
    Reuse(Uuid),
}

#[derive(Debug, Clone)]
struct Placed {
    doc: Uuid,
    path: String,
    act: Act,
}

/// Something that lands as one folder.
#[derive(Debug, Clone, PartialEq, Eq)]
struct Unit {
    /// its folder in the source; "" is a PCB at the root
    folder: String,
    pcb: bool,
    asked: bool,
}

/// Where everything goes.
async fn place(from: &Source<'_>, into: &[Document], along: &Along, folders: &[String], folder: &str, texts: &impl Texts) -> Result<Vec<Placed>, String> {
    let mut target = Target::new(into);
    if let Some(p) = target.in_pcb(folder) {
        return Err(format!("“{p}” is a PCB's own folder in that project; nothing else can go in it"));
    }
    // the folders and PCBs that land whole
    let mut units: Vec<Unit> = Vec::new();
    for f in folders {
        if !units.iter().any(|u| u.folder == *f || in_folder(f, &u.folder)) {
            units.retain(|u| !in_folder(&u.folder, f));
            units.push(Unit { folder: f.clone(), pcb: from.pcbs.contains(f), asked: true });
        }
    }
    let mut pcbs: BTreeMap<&str, bool> = BTreeMap::new();
    for (id, why) in &along.why {
        if let Some(dir) = along.pcb_of(from, from.by_id[id]).filter(|d| !units.iter().any(|u| u.folder == *d || (!u.folder.is_empty() && in_folder(d, &u.folder)))) {
            *pcbs.entry(dir).or_default() |= *why == Why::Asked;
        }
    }
    units.extend(pcbs.into_iter().map(|(dir, asked)| Unit { folder: dir.to_string(), pcb: true, asked }));
    let unit_of = |d: &Document| -> Option<usize> {
        let pcb = along.pcb_of(from, d);
        units.iter().position(|u| if u.folder.is_empty() { pcb == Some("") || matches!(along.why.get(&d.id), Some(Why::FoundBy(_))) } else { in_folder(&d.path, &u.folder) || pcb == Some(u.folder.as_str()) && in_folder(&d.path, &u.folder) })
    };

    // what a PCB finds by path keeps its place relative to it: all of it hangs from one folder above them
    let loose: Vec<&Document> = along.order.iter().map(|id| from.by_id[id]).filter(|d| unit_of(d).is_none() && (matches!(along.why[&d.id], Why::FoundBy(_)) || along.pcb_of(from, d).is_some())).collect();
    let mut anchor: Option<String> = None;
    for d in &loose {
        let dir = dir_of(&d.path);
        anchor = Some(match anchor { None => dir.to_string(), Some(a) => common(&a, dir).to_string() });
    }
    if let Some(a) = anchor.as_mut() {
        for u in units.iter().filter(|u| !u.folder.is_empty() && from.pcbs.iter().any(|p| *p == u.folder || in_folder(p, &u.folder))) {
            *a = common(a, dir_of(&u.folder)).to_string();
        }
    }

    let mut out: Vec<Placed> = Vec::new();
    let mut ids = Ids::new();
    let nothing = BTreeSet::new();
    let held = |id: &Uuid| along.pins.get(id).unwrap_or(&nothing);
    // 1. the folders
    for u in &units {
        let mine: Vec<&Document> = along.order.iter().map(|id| from.by_id[id]).filter(|d| unit_of(d).is_some_and(|i| units[i] == *u)).collect();
        let (land, old) = if u.folder.is_empty() {
            let name = from.root_name();
            (join(folder, &name), name)
        } else {
            let hangs = match &anchor {
                Some(a) if from.pcbs.iter().any(|p| *p == u.folder || in_folder(p, &u.folder)) => a.as_str(),
                _ => dir_of(&u.folder),
            };
            (join(folder, below(&u.folder, hangs)), base_of(&u.folder).to_string())
        };
        if let Some(p) = target.in_pcb(dir_of(&land)) {
            return Err(format!("“{p}” is a PCB's own folder in that project; nothing else can go in it"));
        }
        let at = |to: &str| -> Vec<(&Document, String)> {
            mine.iter().map(|d| { let p = join(to, below(&d.path, &u.folder)); (*d, if u.pcb { restem(&p, to, &old) } else { p }) }).collect()
        };
        // a board that only comes along, and that the target has already
        if !u.asked && target.has_folder(&land) {
            let mut known = Vec::new();
            for (d, p) in at(&land) {
                match target.at(&p) {
                    Some(t) if t.doc_type == d.doc_type && texts.same(d, t, held(&d.id), &ids).await => known.push(Placed { doc: d.id, path: t.path.clone(), act: Act::Reuse(t.id) }),
                    _ => break,
                }
            }
            if known.len() == mine.len() {
                ids.extend(known.iter().filter_map(|k| match k.act { Act::Reuse(t) => Some((k.doc, t)), _ => None }));
                out.extend(known);
                continue;
            }
        }
        let to = target.free_folder(&land);
        for (d, p) in at(&to) {
            out.push(Placed { doc: d.id, path: p, act: Act::Copy });
        }
        for p in &out {
            target.take(&p.path);
        }
    }

    // 2. the documents on their own, what one names before the one
    let homes: Vec<&str> = along.why.iter().filter(|(_, w)| **w == Why::Asked).map(|(id, _)| from.by_id[id]).filter(|d| unit_of(d).is_none()).map(|d| dir_of(&d.path))
        .chain(units.iter().filter(|u| u.asked && !u.folder.is_empty()).map(|u| dir_of(&u.folder))).collect();
    for id in &along.order {
        let d = from.by_id[id];
        if unit_of(d).is_some() {
            continue;
        }
        match &along.why[id] {
            Why::Asked => {
                let library = (d.doc_type == "footprint").then(|| base_of(dir_of(&d.path))).filter(|l| l.ends_with(".pretty"));
                let path = join(&library.map_or(folder.to_string(), |l| join(folder, l)), base_of(&d.path));
                let path = target.free(&path);
                target.take(&path);
                out.push(Placed { doc: *id, path, act: Act::Copy });
            }
            Why::FoundBy(by) => {
                let path = join(folder, below(&d.path, anchor.as_deref().unwrap_or("")));
                match target.at(&path) {
                    Some(t) if t.doc_type == d.doc_type && texts.same(d, t, held(id), &ids).await => {
                        ids.insert(*id, t.id);
                        out.push(Placed { doc: *id, path: t.path.clone(), act: Act::Reuse(t.id) });
                    }
                    Some(_) => {
                        return Err(format!("{} finds “{}” by its path, and that project has another file at “{path}”. Choose a different folder", from.by_id[by].path, d.path));
                    }
                    None => {
                        target.take(&path);
                        out.push(Placed { doc: *id, path, act: Act::Copy });
                    }
                }
            }
            _ => {
                let shared = SHARED.iter().any(|s| in_folder(&d.path, s));
                let home = homes.iter().filter(|h| in_folder(&d.path, h)).max_by_key(|h| h.len()).copied().unwrap_or("");
                let mut path = if shared { d.path.clone() } else { join(folder, below(&d.path, home)) };
                if target.in_pcb(dir_of(&path)).is_some() {
                    path = join(folder, base_of(&d.path));
                }
                match target.at(&path) {
                    Some(t) if t.doc_type == d.doc_type && texts.same(d, t, held(id), &ids).await => {
                        ids.insert(*id, t.id);
                        out.push(Placed { doc: *id, path: t.path.clone(), act: Act::Reuse(t.id) });
                    }
                    _ => {
                        let path = target.free(&path);
                        target.take(&path);
                        out.push(Placed { doc: *id, path, act: Act::Copy });
                    }
                }
            }
        }
    }
    for p in &out {
        if !matches!(p.act, Act::Reuse(_)) && (safe_zip_name(&p.path).as_deref() != Some(p.path.as_str()) || is_local_state_path(&p.path)) {
            return Err(format!("“{}” is not a path a project can hold", p.path));
        }
    }
    Ok(out)
}

/// What a document says, with the ids in it replaced: two documents of the same words are the same document.
async fn words(state: &AppState, d: &Document, ids: &Ids) -> Option<Vec<u8>> {
    if is_item_doc(&d.doc_type) {
        let text = doc_trash::text_now(state, d).await?;
        return Some(Sha256::digest(repoint(&text, ids).unwrap_or(text).as_bytes()).to_vec());
    }
    let row = sqlx::query("SELECT s.seq, s.blob FROM snapshots s WHERE s.doc_id = $1 ORDER BY s.seq DESC LIMIT 1").bind(d.id).fetch_optional(&state.pool).await.ok()??;
    let mut h = Sha256::new();
    h.update(row.get::<Option<Vec<u8>>, _>("blob")?);
    for o in persist::ops_since(&state.pool, d.id, row.get("seq")).await.ok()? {
        h.update(o.changes.to_string().as_bytes());
    }
    Some(h.finalize().to_vec())
}

// ------------------------------------------------------------------ moving

/// Who uses what in the source project: (user, used).
async fn uses_in(from: &Source<'_>, texts: &impl Texts, going: &HashSet<Uuid>) -> Vec<(Uuid, Uuid)> {
    let keys: Vec<(&Document, String)> = going.iter().filter_map(|id| from.by_id.get(id)).filter_map(|d| Some((*d, path_key(d)?))).collect();
    let mut out = Vec::new();
    for d in from.docs.iter().filter(|d| d.doc_type != "project_shell") {
        if is_item_doc(&d.doc_type) {
            let Some(text) = texts.text(d, None).await else { continue };
            out.extend(refs_of(&text).into_iter().filter(|r: &Ref| !r.weak && r.doc != d.id && going.contains(&r.doc)).map(|r| (d.id, r.doc)));
        } else if finds_by_path(&d.doc_type) && !keys.is_empty() {
            let Some(text) = texts.text(d, None).await else { continue };
            out.extend(keys.iter().filter(|(g, k)| g.id != d.id && from.pcb_of(g).is_none_or(|p| Some(p) == from.pcb_of(d)) && text.contains(k.as_str())).map(|(g, _)| (d.id, g.id)));
        }
    }
    out.sort();
    out.dedup();
    out
}

/// Which of the documents leave: all of them, but for what only comes along and something that stays uses too.
/// Then what is left without something it uses: (the document that stays, the one it loses).
fn leaving(from: &Source<'_>, along: &Along, units: &[String], placed: &[Placed], uses: &[(Uuid, Uuid)]) -> (HashSet<Uuid>, Vec<(Uuid, Uuid)>) {
    let mut go: HashSet<Uuid> = placed.iter().filter(|p| !matches!(p.act, Act::Reuse(_))).map(|p| p.doc).collect();
    let asked: HashSet<Uuid> = go.iter().copied().filter(|id| along.why[id] == Why::Asked || units.iter().any(|u| in_folder(&from.by_id[id].path, u))).collect();
    let asked_pcbs: HashSet<&str> = asked.iter().filter_map(|id| along.pcb_of(from, from.by_id[id])).collect();
    let fixed = |id: &Uuid| asked.contains(id) || along.pcb_of(from, from.by_id[id]).is_some_and(|p| asked_pcbs.contains(p));
    loop {
        let stay: HashSet<Uuid> = uses.iter().filter(|(user, used)| !go.contains(user) && go.contains(used) && !fixed(used)).map(|(_, used)| *used).collect();
        if stay.is_empty() {
            break;
        }
        // a PCB stays as a whole
        let pcbs: HashSet<&str> = stay.iter().filter_map(|id| along.pcb_of(from, from.by_id[id])).collect();
        go.retain(|id| !stay.contains(id) && along.pcb_of(from, from.by_id[id]).is_none_or(|p| !pcbs.contains(p)));
    }
    let lost = uses.iter().filter(|(user, used)| !go.contains(user) && go.contains(used)).copied().collect();
    (go, lost)
}

// ------------------------------------------------------------------ the request

#[derive(Deserialize, Default)]
pub struct TransferRequest {
    /// Explicit MCP-only sheet selection. `documents` still selects the entire PCB.
    #[serde(skip)]
    sheet: Option<schematic::Selection>,
    /// the project it goes into; with `dry_run` none is one that is yet to be made
    pub to: Option<Uuid>,
    /// documents, by exact path or by id; a file of a PCB stands for the PCB
    #[serde(default)]
    pub documents: Vec<String>,
    /// folders, with everything in them
    #[serde(default)]
    pub folders: Vec<String>,
    /// the folder of the target it goes into ("": the root)
    #[serde(default)]
    pub folder: String,
    #[serde(default, rename = "move")]
    pub moves: bool,
    /// a copy brings the documents' history (the default); false: only what they are now
    pub history: Option<bool>,
    /// move although a document that stays loses what it uses, or a release holds what goes
    #[serde(default)]
    pub force: bool,
    #[serde(default)]
    pub dry_run: bool,
}

fn refused(code: &'static str, message: String) -> AppError {
    AppError::Api(StatusCode::CONFLICT, code, message)
}

/// A path that was free a moment ago is not any more: somebody added a file meanwhile.
fn clash(e: sqlx::Error) -> AppError {
    match e.as_database_error() {
        Some(d) if d.is_unique_violation() || d.code().as_deref() == Some("40001") =>
            refused("changed", "The other project changed meanwhile. Nothing was copied or moved; try again.".into()),
        _ => e.into(),
    }
}

/// POST /api/projects/{id}/docs/transfer
pub async fn transfer(
    State(state): State<AppState>,
    AuthUser(user): AuthUser,
    Viewer { links, .. }: Viewer,
    Path(id): Path<Uuid>,
    LenientJson(req): LenientJson<TransferRequest>,
) -> AppResult<Response> {
    Ok(Json(transfer_core(&state, &user, links, id, &req).await?).into_response())
}

/// The route above and the assistant's `copy_to_project` tool.  Checks what the person may do in both projects.
pub(crate) async fn transfer_core(state: &AppState, user: &User, links: Vec<String>, id: Uuid, req: &TransferRequest) -> AppResult<Value> {
    if req.to == Some(id) {
        return Err(AppError::BadRequest("that is the project it is in already: use Duplicate, or move it to another folder".into()));
    }
    let source = persist::get_project(&state.pool, id).await?.ok_or(AppError::NotFound)?;
    let here = access::resolve(&state.pool, &Viewer { user: Some(user.clone()), links }, id).await?.ok_or(AppError::NotFound)?;
    // the project it goes into: its name and who sees it
    let (to, target_name, target_public) = match req.to {
        Some(to) => {
            let target = persist::get_project(&state.pool, to).await?.ok_or(AppError::NotFound)?;
            let there = access::resolve(&state.pool, &Viewer::user(user), to).await?.ok_or(AppError::NotFound)?;
            if !there.can_edit() {
                return Err(AppError::Api(StatusCode::FORBIDDEN, "target_read_only", format!("You can look at “{}” but not change it, so nothing can be put there. Its owner can make you an editor.", target.name)));
            }
            (Some(to), target.name, there.settings.public)
        }
        None if req.dry_run => (None, String::new(), false),
        None => return Err(AppError::BadRequest("say which project it goes into (to)".into())),
    };
    if req.moves && !here.can_edit() {
        return Err(AppError::Api(StatusCode::FORBIDDEN, "source_read_only", format!("Moving takes documents out of “{}”, which you may not change. You can copy them instead.", source.name)));
    }
    if !here.can_copy() {
        return Err(AppError::Api(StatusCode::FORBIDDEN, "copy_disabled", "The owner of this project does not let viewers make copies.".into()));
    }
    if target_public && access::policies_of_project(&state.pool, id).await?.no_public {
        return Err(AppError::Api(StatusCode::FORBIDDEN, "policy", format!("The team of “{}” keeps its projects private, and “{target_name}” is public.", source.name)));
    }
    let branches: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM projects WHERE id = ANY($1) AND parent_id IS NOT NULL").bind([Some(id), to].into_iter().flatten().collect::<Vec<_>>()).fetch_one(&state.pool).await?;
    if req.moves && branches > 0 {
        return Err(AppError::BadRequest("a branch keeps the documents it started with: copy instead, or move them on the main line".into()));
    }

    let bad = AppError::BadRequest;
    let docs = persist::project_documents(&state.pool, id).await?;
    let into = match to { Some(to) => persist::project_documents(&state.pool, to).await?, None => Vec::new() };
    let from = Source::new(&docs);
    let folder = settle(&into, &clean_folder(req.folder.trim()).ok_or_else(|| bad(format!("“{}” is not a folder a project can hold", req.folder)))?);

    // what was asked for
    let mut folders: Vec<String> = Vec::new();
    let mut asked: Vec<Uuid> = Vec::new();
    for f in &req.folders {
        let f = clean_folder(f.trim()).filter(|f| !f.is_empty()).ok_or_else(|| bad(format!("“{f}” is not a folder of this project")))?;
        let inside: Vec<Uuid> = docs.iter().filter(|d| in_folder(&d.path, &f) && d.doc_type != "project_shell").map(|d| d.id).collect();
        if inside.is_empty() {
            return Err(bad(format!("“{}” has no folder “{f}” with documents in it", source.name)));
        }
        if let Some(p) = from.pcbs.iter().find(|p| !p.is_empty() && in_folder(&f, p)) {
            return Err(bad(format!("“{f}” is part of the PCB “{p}” and goes only with it")));
        }
        asked.extend(inside);
        folders.push(f);
    }
    for name in &req.documents {
        let d = match name.trim().parse::<Uuid>() {
            Ok(id) => *from.by_id.get(&id).ok_or(AppError::NotFound)?,
            Err(_) => exact(&docs, name).map_err(bad)?,
        };
        if d.doc_type == "project_shell" {
            return Err(bad("the project's own document stays with the project".into()));
        }
        asked.push(d.id);
    }
    if asked.is_empty() && req.sheet.is_none() {
        return Err(bad("name the documents or the folders to copy".into()));
    }

    let texts = Stored(state);
    let mut revisions = HashMap::new();
    let (along, mut placed) = if let Some(sheet) = &req.sheet {
        schematic::gather(&state.pool, &docs, &into, sheet, &folder, &mut revisions).await?
    } else {
        let along = gather(&from, &texts, &asked).await;
        let placed = place(&from, &into, &along, &folders, &folder, &texts).await.map_err(bad)?;
        (along, placed)
    };

    let mut blocked: Vec<String> = Vec::new();
    let mut warnings: Vec<String> = Vec::new();
    if req.moves {
        let going: HashSet<Uuid> = placed.iter().map(|p| p.doc).collect();
        let uses = uses_in(&from, &texts, &going).await;
        let (go, lost) = leaving(&from, &along, &folders, &placed, &uses);
        for p in placed.iter_mut().filter(|p| go.contains(&p.doc)) {
            p.act = Act::Move;
        }
        blocked.extend(lost.iter().map(|(user, used)| format!("{} uses {}", from.by_id[user].path, from.by_id[used].path)));
        blocked.sort();
        let held = sqlx::query(
            "SELECT DISTINCT r.revision, d.path FROM project_releases r JOIN version_docs v ON v.version_id = r.version_id JOIN documents d ON d.id = v.doc_id
              WHERE r.project_id = $1 AND v.doc_id = ANY($2) ORDER BY d.path, r.revision",
        )
        .bind(id)
        .bind(go.iter().copied().collect::<Vec<_>>())
        .fetch_all(&state.pool)
        .await?;
        blocked.extend(held.iter().map(|r| format!("release {} holds {}", r.get::<String, _>("revision"), r.get::<String, _>("path"))));
    }
    if target_public && !here.settings.public {
        warnings.push(format!("“{target_name}” is public: everybody can see what goes there."));
    }
    let new = placed.iter().filter(|p| !matches!(p.act, Act::Reuse(_))).count();
    if into.len() + new > MAX_FILES {
        return Err(bad(format!("“{target_name}” would hold {} files (max {MAX_FILES})", into.len() + new)));
    }

    let because = |id: &Uuid| -> Option<String> {
        match &along.why[id] {
            Why::Asked => None,
            Why::Pcb(dir) => Some(format!("part of the PCB {}", if dir.is_empty() { from.root_name() } else { base_of(dir).to_string() })),
            Why::UsedBy(by) | Why::FoundBy(by) => Some(format!("{} uses it", from.by_id[by].path)),
        }
    };
    let entry = |p: &Placed, done: Option<Uuid>| {
        let d = from.by_id[&p.doc];
        let mut o = json!({ "from": d.path, "path": p.path, "docType": d.doc_type, "action": match p.act { Act::Copy => "copy", Act::Move => "move", Act::Reuse(_) => "reuse" } });
        if let Some(b) = because(&p.doc) {
            o["because"] = json!(b);
        }
        if let Some(dir) = along.pcb_of(&from, d) {
            o["pcb"] = json!(if dir.is_empty() { from.root_name() } else { base_of(dir).to_string() });
        }
        if let Why::UsedBy(by) | Why::FoundBy(by) = &along.why[&p.doc] {
            o["usedBy"] = json!(from.by_id[by].path);
        }
        if let Some(id) = done {
            o["docId"] = json!(id);
        }
        o
    };
    // what was asked for first, then what comes along
    placed.sort_by_key(|p| (along.why[&p.doc] != Why::Asked, from.by_id[&p.doc].path.clone()));
    let mut out = json!({
        "from": { "project": id, "name": source.name },
        "to": { "project": to, "name": target_name, "folder": folder },
        "warnings": warnings,
    });
    let depth = if req.history.unwrap_or(true) && here.can_edit() { Depth::Full } else { Depth::Now };
    out["history"] = json!(req.moves || depth == Depth::Full);
    if req.dry_run {
        if req.sheet.is_some() {
            out["sheet"] = json!(&placed[0].path);
        }
        out["dry_run"] = json!(true);
        out["documents"] = Value::Array(placed.iter().map(|p| entry(p, None)).collect());
        out["blocked"] = json!(blocked);
        return Ok(out);
    }
    let to = to.expect("only a dry run has no target");
    if !blocked.is_empty() && !req.force {
        let more = if blocked.len() > 10 { format!("; and {} more", blocked.len() - 10) } else { String::new() };
        return Err(refused("in_use", format!("Nothing was moved: {}{more}. Copy instead, or pass force to move it all the same.", blocked.iter().take(10).cloned().collect::<Vec<_>>().join("; "))));
    }
    let adding: i64 = sqlx::query_scalar(
        "SELECT COALESCE(SUM(COALESCE(s.size, octet_length(s.content), 0)), 0)::bigint FROM UNNEST($1::uuid[]) AS d(id)
           JOIN LATERAL (SELECT size, content FROM snapshots x WHERE x.doc_id = d.id ORDER BY x.seq DESC LIMIT 1) s ON true",
    )
    .bind(placed.iter().filter(|p| !matches!(p.act, Act::Reuse(_))).map(|p| p.doc).collect::<Vec<_>>())
    .fetch_one(&state.pool)
    .await?;
    crate::billing::check_storage(&state.pool, crate::billing::storage_of_project(&state.pool, to).await?, adding).await?;

    // one transaction: all of it is there, or none
    let mut ids: Ids = placed.iter().filter_map(|p| match p.act { Act::Reuse(t) => Some((p.doc, t)), _ => None }).collect();
    let copies: Vec<CopyOf> = placed
        .iter()
        .filter(|p| p.act == Act::Copy)
        .map(|p| CopyOf { src: from.by_id[&p.doc].clone(), path: p.path.clone(), pins: along.pins.get(&p.doc).cloned().unwrap_or_default() })
        .collect();
    let moves: Vec<&Placed> = placed.iter().filter(|p| p.act == Act::Move).collect();
    let mut tx = state.pool.begin().await?;
    if req.sheet.is_some() {
        schematic::check_plan(&mut tx, id, to, &copies, &into, &revisions).await?;
    }
    for p in &moves {
        let there = sqlx::query("UPDATE documents SET project_id = $3, path = $4 WHERE id = $1 AND project_id = $2").bind(p.doc).bind(id).bind(to).bind(&p.path).execute(&mut *tx).await.map_err(clash)?;
        if there.rows_affected() != 1 {
            return Err(refused("changed", format!("“{}” changed while it was being moved. Try again.", from.by_id[&p.doc].path)));
        }
    }
    if !moves.is_empty() {
        let gone: Vec<Uuid> = moves.iter().map(|p| p.doc).collect();
        for sql in [
            // an assistant's changes to it are taken back where it is now, and proposals are answered there
            "UPDATE mcp_changes SET project_id = $2 WHERE doc_id = ANY($1)",
            "UPDATE design_proposals SET project_id = $2 WHERE doc_id = ANY($1)",
        ] {
            sqlx::query(sql).bind(&gone).bind(to).execute(&mut *tx).await?;
        }
        // to the source's branches it is gone, as if it was deleted
        sqlx::query("DELETE FROM branch_docs WHERE parent_doc_id = ANY($1)").bind(&gone).execute(&mut *tx).await?;
    }
    let made = copy_documents(&mut tx, user.id, to, &copies, depth, "copied", &mut ids).await.map_err(clash)?;
    if req.sheet.is_some() {
        // Copied schematics have new document IDs. Sign-off never crosses projects.
        sqlx::query("INSERT INTO mcp_schematic_reviews (doc_id, agent_edited) SELECT unnest($1::uuid[]), TRUE")
            .bind(made.iter().map(|d| d.id).collect::<Vec<_>>())
            .execute(&mut *tx).await.map_err(clash)?;
    }
    tx.commit().await.map_err(clash)?;

    // a document that moved while something it names was copied, or was there already, names that one now
    let mut edits: Vec<(Uuid, Value)> = Vec::new();
    if !ids.is_empty() {
        for p in &moves {
            let d = from.by_id[&p.doc];
            if let Some(text) = if is_item_doc(&d.doc_type) { doc_trash::text_now(state, d).await } else { None } {
                let changes = repoint_changes(&text, &ids);
                if !changes.is_empty() {
                    edits.push((p.doc, Value::Array(changes)));
                }
            }
        }
    }
    if !edits.is_empty() {
        crate::mcp_folders::commit_ops(state, user.id, "server:transfer", &edits).await?;
    }

    // everybody who has one of the projects open
    if !moves.is_empty() {
        state.access_changed();
    }
    let said = |one: &str| if req.sheet.is_some() || req.folders.len() + req.documents.len() == 1 { one.to_string() } else { format!("{} files", placed.len()) };
    if let Some(p) = moves.first() {
        let d = from.by_id[&p.doc];
        let (path, kind) = if moves.len() == 1 { (d.path.clone(), d.doc_type.as_str()) } else { (said(folders.first().map_or(d.path.as_str(), String::as_str)), "folder") };
        notify_docs(state, id, user, "deleted", p.doc, &path, kind, None).await;
    }
    let done = |p: &Placed| match p.act {
        Act::Move => Some(p.doc),
        Act::Copy => ids.get(&p.doc).copied(),
        Act::Reuse(t) => Some(t),
    };
    if let Some(p) = placed.iter().find(|p| !matches!(p.act, Act::Reuse(_))) {
        let d = from.by_id[&p.doc];
        let (path, kind) = if new == 1 { (p.path.clone(), d.doc_type.as_str()) } else { (said(if folder.is_empty() { &p.path } else { &folder }), "folder") };
        notify_docs(state, to, user, "added", done(p).unwrap_or(p.doc), &path, kind, None).await;
    }
    tracing::info!(from = %id, to = %to, copied = made.len(), moved = moves.len(), "documents transferred");
    out["ok"] = json!(true);
    if req.sheet.is_some() {
        schematic::describe(&mut out, &into, &placed[0].path);
    }
    out["documents"] = Value::Array(placed.iter().map(|p| entry(p, done(p))).collect());
    if !blocked.is_empty() {
        out["left_without"] = json!(blocked);
    }
    Ok(out)
}

/// The assistant's `copy_to_project` tool: the same as the route, answered in few words.
pub(crate) async fn run(state: &AppState, user: &User, from: Uuid, to: Uuid, args: &Value) -> Result<Value, String> {
    let names = |key: &str| -> Vec<String> {
        match &args[key] {
            Value::String(s) => vec![s.clone()],
            Value::Array(l) => l.iter().filter_map(Value::as_str).map(str::to_string).collect(),
            _ => Vec::new(),
        }
    };
    let flag = |key: &str| args[key].as_bool();
    let req = TransferRequest {
        sheet: schematic::Selection::parse(args)?,
        to: Some(to),
        documents: names("documents"),
        folders: names("folders"),
        folder: args["folder"].as_str().unwrap_or("").to_string(),
        moves: flag("move").unwrap_or(false),
        history: flag("history"),
        force: flag("force").unwrap_or(false),
        dry_run: flag("dry_run").unwrap_or(false),
    };
    let mut done = transfer_core(state, user, Vec::new(), from, &req).await;
    if matches!(&done, Err(AppError::Api(_, "changed", _))) {
        done = transfer_core(state, user, Vec::new(), from, &req).await;
    }
    let mut out = done.map_err(|e| match e {
        AppError::Db(_) | AppError::Other(_) => {
            tracing::error!("mcp copy_to_project: {e}");
            "The server could not finish this. Nothing was changed.".to_string()
        }
        AppError::NotFound => "A document named is not in the project.".to_string(),
        e => e.to_string(),
    })?;
    // what a model needs of each document: where it went, and why when it was not asked for
    const SHOWN: usize = 80;
    if let Some(list) = out["documents"].as_array_mut() {
        let more = list.len().saturating_sub(SHOWN);
        list.truncate(SHOWN);
        for d in list.iter_mut().filter_map(Value::as_object_mut) {
            // `because` says it in words
            for k in ["docId", "docType", "pcb", "usedBy"] {
                d.remove(k);
            }
        }
        if more > 0 {
            out["more_documents"] = json!(more);
        }
    }
    for key in ["warnings", "blocked"] {
        if out[key].as_array().is_some_and(Vec::is_empty) {
            out.as_object_mut().unwrap().remove(key);
        }
    }
    Ok(out)
}

/// `asked` as the project spells the folders it has: "case/New" in a project with "Case" is "Case/New".
fn settle(docs: &[Document], asked: &str) -> String {
    let mut at = String::new();
    for seg in asked.split('/').filter(|s| !s.is_empty()) {
        let next = join(&at, seg);
        let low = next.to_lowercase();
        at = docs.iter().map(|d| dir_of(&d.path)).filter(|d| d.len() >= next.len()).find_map(|d| {
            let head = d.get(..next.len())?;
            (head.to_lowercase() == low && (d.len() == next.len() || d.as_bytes()[next.len()] == b'/')).then(|| head.to_string())
        }).unwrap_or(next);
    }
    at
}

/// The points of their history that documents hold each other to.
async fn pins_among(texts: &impl Texts, docs: &[&Document]) -> HashMap<Uuid, BTreeSet<i64>> {
    let by_id: HashMap<Uuid, &Document> = docs.iter().map(|d| (d.id, *d)).collect();
    let mut pins: HashMap<Uuid, BTreeSet<i64>> = HashMap::new();
    let mut queue: Vec<(Uuid, Option<i64>)> = docs.iter().filter(|d| is_item_doc(&d.doc_type)).map(|d| (d.id, None)).collect();
    while let Some((id, at)) = queue.pop() {
        let Some(text) = texts.text(by_id[&id], at).await else { continue };
        for r in refs_of(&text) {
            let (Some(at), Some(t)) = (r.seq, by_id.get(&r.doc)) else { continue };
            if pins.entry(r.doc).or_default().insert(at) && is_item_doc(&t.doc_type) {
                queue.push((r.doc, Some(at)));
            }
        }
    }
    pins
}

/// Copy documents as they are now, each to its path, naming each other's copies ("Make a copy" of a project, and
/// Duplicate).
pub(crate) async fn copy_now(state: &AppState, user: i64, into: Uuid, plan: &[(&Document, String)], label: &str) -> AppResult<Vec<Document>> {
    let mut pins = pins_among(&Stored(state), &plan.iter().map(|(d, _)| *d).collect::<Vec<_>>()).await;
    let list: Vec<CopyOf> = plan.iter().map(|(d, path)| CopyOf { src: (*d).clone(), path: path.clone(), pins: pins.remove(&d.id).unwrap_or_default() }).collect();
    let mut tx = state.pool.begin().await?;
    let made = copy_documents(&mut tx, user, into, &list, Depth::Now, label, &mut Ids::new()).await?;
    tx.commit().await?;
    Ok(made)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A project for the planning above: documents by path, with what each says.
    #[derive(Default)]
    struct Project {
        id: Uuid,
        docs: Vec<Document>,
        text: HashMap<(Uuid, Option<i64>), String>,
    }

    impl Project {
        fn new() -> Project {
            Project { id: Uuid::new_v4(), ..Default::default() }
        }
        fn add(&mut self, path: &str, text: impl Into<String>) -> Uuid {
            let id = Uuid::new_v4();
            self.docs.push(Document { id, project_id: self.id, path: path.into(), doc_type: crate::http::doc_type_for(path).into() });
            self.text.insert((id, None), text.into());
            id
        }
        fn then(&mut self, doc: Uuid, at: i64, text: impl Into<String>) {
            self.text.insert((doc, Some(at)), text.into());
        }
        fn path(&self, id: Uuid) -> &str {
            &self.docs.iter().find(|d| d.id == id).unwrap().path
        }
    }

    /// Both projects of a transfer.
    struct Both<'a>(&'a Project, &'a Project);

    impl Texts for Both<'_> {
        async fn text(&self, d: &Document, at: Option<i64>) -> Option<String> {
            self.0.text.get(&(d.id, at)).or_else(|| self.1.text.get(&(d.id, at))).cloned()
        }
        async fn same(&self, source: &Document, target: &Document, held: &BTreeSet<i64>, ids: &Ids) -> bool {
            let mut at = vec![None];
            at.extend(held.iter().map(|s| Some(*s)));
            for p in at {
                let Some(a) = self.0.text.get(&(source.id, p)) else { return false };
                let Some(b) = self.1.text.get(&(target.id, p)) else { return false };
                if repoint(a, ids).as_ref().unwrap_or(a) != b {
                    return false;
                }
            }
            true
        }
    }

    fn studio(names: &[Uuid]) -> String {
        let items: Vec<Value> = names.iter().enumerate().map(|(i, n)| json!({ "id": format!("f{i}"), "type": "feature", "featureType": "derived", "params": { "source": n } })).collect();
        json!({ "junction": "part-studio", "version": 1, "items": items }).to_string()
    }
    fn assembly(parts: &[(Uuid, Option<i64>)]) -> String {
        let items: Vec<Value> = parts
            .iter()
            .enumerate()
            .map(|(i, (n, at))| {
                let mut source = json!({ "kind": "part", "docId": n, "body": "b" });
                if let Some(at) = at {
                    source["version"] = json!(at.to_string());
                }
                json!({ "id": format!("i{i}"), "type": "instance", "source": source })
            })
            .collect();
        json!({ "junction": "assembly", "version": 1, "items": items }).to_string()
    }

    /// A plan as lines, by source path: "Lid.jpart > Case/Lid.jpart", with " = " for one the target has already.
    async fn plan(from: &Project, into: &Project, folders: &[&str], documents: &[&str], folder: &str) -> Result<Vec<String>, String> {
        let (along, placed) = planned(from, into, folders, documents, folder).await?;
        let mut out: Vec<String> = placed.iter().map(|p| format!("{} {} {}", from.path(p.doc), if matches!(p.act, Act::Reuse(_)) { "=" } else { ">" }, p.path)).collect();
        assert_eq!(out.len(), along.why.len(), "everything has a place");
        out.sort();
        Ok(out)
    }
    async fn planned(from: &Project, into: &Project, folders: &[&str], documents: &[&str], folder: &str) -> Result<(Along, Vec<Placed>), String> {
        let source = Source::new(&from.docs);
        let folders: Vec<String> = folders.iter().map(|f| f.to_string()).collect();
        let mut asked: Vec<Uuid> = from.docs.iter().filter(|d| folders.iter().any(|f| in_folder(&d.path, f))).map(|d| d.id).collect();
        asked.extend(documents.iter().map(|p| exact(&from.docs, p).unwrap().id));
        let texts = Both(from, into);
        let along = gather(&source, &texts, &asked).await;
        let placed = place(&source, &into.docs, &along, &folders, folder, &texts).await?;
        Ok((along, placed))
    }

    #[tokio::test]
    async fn an_assembly_brings_its_parts_and_what_those_are_made_from() {
        let mut a = Project::new();
        let profile = a.add("Shapes/Profile.jpart", studio(&[]));
        let lid = a.add("Parts/Lid.jpart", studio(&[profile]));
        let base = a.add("Parts/Base.jpart", studio(&[]));
        a.add("Other.jpart", studio(&[]));
        a.add("Case.jasm", assembly(&[(lid, None), (base, None), (lid, None)]));
        let b = Project::new();
        assert_eq!(
            plan(&a, &b, &[], &["Case.jasm"], "").await.unwrap(),
            ["Case.jasm > Case.jasm", "Parts/Base.jpart > Parts/Base.jpart", "Parts/Lid.jpart > Parts/Lid.jpart", "Shapes/Profile.jpart > Shapes/Profile.jpart"]
        );
        // into a folder, and one part alone: what it is made from comes, the assembly that uses it does not
        assert_eq!(plan(&a, &b, &[], &["Parts/Lid.jpart"], "From A").await.unwrap(), ["Parts/Lid.jpart > From A/Lid.jpart", "Shapes/Profile.jpart > From A/Shapes/Profile.jpart"]);
        // what a document names comes before it, so its copy can name the copy
        let (along, _) = planned(&a, &b, &[], &["Case.jasm"], "").await.unwrap();
        let at = |id: Uuid| along.order.iter().position(|x| *x == id).unwrap();
        assert!(at(profile) < at(lid) && at(lid) < along.order.len() - 1, "{:?}", along.order.iter().map(|i| a.path(*i)).collect::<Vec<_>>());
    }

    #[tokio::test]
    async fn a_name_the_target_has_is_not_taken_from_it() {
        let mut a = Project::new();
        let lid = a.add("Lid.jpart", studio(&[]));
        a.add("Case.jasm", assembly(&[(lid, None)]));
        let mut b = Project::new();
        b.add("lid.jpart", "something else");
        b.add("Case.jasm", "another case");
        b.add("Case 2.jasm", "and another");
        assert_eq!(plan(&a, &b, &[], &["Case.jasm"], "").await.unwrap(), ["Case.jasm > Case 3.jasm", "Lid.jpart > Lid 2.jpart"]);
    }

    #[tokio::test]
    async fn what_both_projects_have_already_is_used_and_not_copied_again() {
        let mut a = Project::new();
        let step = a.add("models/M3.step", "STEP of a screw");
        let screw = a.add("Library parts/M3 screw.jpart", studio(&[step]));
        a.add("Case.jasm", assembly(&[(screw, None)]));
        let mut b = Project::new();
        let step_b = b.add("models/M3.step", "STEP of a screw");
        b.add("Library parts/M3 screw.jpart", studio(&[step_b]));
        // the shared folders stay at the root, whatever folder the assembly goes into
        assert_eq!(
            plan(&a, &b, &[], &["Case.jasm"], "New").await.unwrap(),
            ["Case.jasm > New/Case.jasm", "Library parts/M3 screw.jpart = Library parts/M3 screw.jpart", "models/M3.step = models/M3.step"]
        );
        // a screw that says something else is another screw, under another name
        let mut c = Project::new();
        c.add("Library parts/M3 screw.jpart", studio(&[]));
        assert_eq!(
            plan(&a, &c, &[], &["Case.jasm"], "").await.unwrap(),
            ["Case.jasm > Case.jasm", "Library parts/M3 screw.jpart > Library parts/M3 screw 2.jpart", "models/M3.step > models/M3.step"]
        );
        // what is asked for itself is copied even so: a copy is what was asked for
        assert_eq!(plan(&a, &b, &[], &["models/M3.step"], "models").await.unwrap(), ["models/M3.step > models/M3 2.step"]);
    }

    #[tokio::test]
    async fn a_part_held_to_a_point_brings_what_it_named_then() {
        let mut a = Project::new();
        let old = a.add("Old profile.jpart", studio(&[]));
        let new = a.add("New profile.jpart", studio(&[]));
        let lid = a.add("Lid.jpart", studio(&[new]));
        a.then(lid, 12, studio(&[old]));
        let case = a.add("Case.jasm", assembly(&[(lid, Some(12))]));
        let mut b = Project::new();
        let (along, placed) = planned(&a, &b, &[], &["Case.jasm"], "").await.unwrap();
        assert_eq!(placed.len(), 4);
        assert_eq!(along.pins, [(lid, BTreeSet::from([12]))].into());
        assert_eq!(along.why[&old], Why::UsedBy(lid));
        assert_eq!(along.why[&case], Why::Asked);
        // the target's own copy stands for it only when it says the same at that point too
        let (old_b, new_b) = (b.add("Old profile.jpart", studio(&[])), b.add("New profile.jpart", studio(&[])));
        let lid_b = b.add("Lid.jpart", studio(&[new_b]));
        assert!(plan(&a, &b, &[], &["Case.jasm"], "").await.unwrap().contains(&"Lid.jpart > Lid 2.jpart".to_string()));
        b.then(lid_b, 12, studio(&[old_b]));
        assert_eq!(
            plan(&a, &b, &[], &["Case.jasm"], "").await.unwrap(),
            ["Case.jasm > Case.jasm", "Lid.jpart = Lid.jpart", "New profile.jpart = New profile.jpart", "Old profile.jpart = Old profile.jpart"]
        );
        // the same among the documents of one project, for a copy of all of it
        let docs: Vec<&Document> = a.docs.iter().collect();
        assert_eq!(pins_among(&Both(&a, &b), &docs).await, [(lid, BTreeSet::from([12]))].into());
    }

    #[tokio::test]
    async fn two_parts_shaped_round_each_other_both_come() {
        let mut a = Project::new();
        let lid = a.add("Lid.jpart", "");
        let base = a.add("Base.jpart", studio(&[lid]));
        let rig = a.add("Rig.jasm", assembly(&[(lid, None)]));
        // the lid's context names the base and, weakly, the assembly it was made in
        let context = json!({ "junction": "part-studio", "version": 1, "items": [{ "id": "c", "type": "feature", "featureType": "assembly-context", "params": { "assembly": rig, "items": [{ "docId": base, "seq": 3 }] } }] }).to_string();
        a.text.insert((lid, None), context);
        let b = Project::new();
        assert_eq!(plan(&a, &b, &[], &["Lid.jpart"], "").await.unwrap(), ["Base.jpart > Base.jpart", "Lid.jpart > Lid.jpart"]);
    }

    #[tokio::test]
    async fn a_pcb_goes_whole_with_the_files_it_finds_by_path() {
        let mut a = Project::new();
        a.add("Boards/Main/Main.kicad_pro", "{}");
        a.add("Boards/Main/Main.kicad_sch", "(kicad_sch)");
        let board = a.add("Boards/Main/Main.kicad_pcb", "(kicad_pcb (model \"${KIPRJMOD}/../../models/usb.step\"))");
        a.add("models/usb.step", "usb");
        a.add("models/other.step", "other");
        a.add("Case.jpart", studio(&[board]));
        let b = Project::new();
        // the case names the board: the whole PCB comes, and its model keeps its place two folders above it
        assert_eq!(
            plan(&a, &b, &[], &["Case.jpart"], "").await.unwrap(),
            [
                "Boards/Main/Main.kicad_pcb > Boards/Main/Main.kicad_pcb",
                "Boards/Main/Main.kicad_pro > Boards/Main/Main.kicad_pro",
                "Boards/Main/Main.kicad_sch > Boards/Main/Main.kicad_sch",
                "Case.jpart > Case.jpart",
                "models/usb.step > models/usb.step",
            ]
        );
        // a file of a PCB stands for the PCB; under a taken name its own files are named like the copy
        let mut c = Project::new();
        c.add("Boards/Main/Main.kicad_pro", "{\"other\":1}");
        assert_eq!(
            plan(&a, &c, &[], &["Boards/Main/Main.kicad_sch"], "").await.unwrap(),
            [
                "Boards/Main/Main.kicad_pcb > Boards/Main 2/Main 2.kicad_pcb",
                "Boards/Main/Main.kicad_pro > Boards/Main 2/Main 2.kicad_pro",
                "Boards/Main/Main.kicad_sch > Boards/Main 2/Main 2.kicad_sch",
                "models/usb.step > models/usb.step",
            ]
        );
        // not into another PCB, and not over a file that says something else where it would be looked for
        assert!(plan(&a, &c, &[], &["Case.jpart"], "Boards/Main").await.unwrap_err().contains("PCB's own folder"));
        c.add("models/usb.step", "another plug");
        assert!(plan(&a, &c, &[], &["Boards/Main/Main.kicad_sch"], "").await.unwrap_err().contains("models/usb.step"));
    }

    #[tokio::test]
    async fn a_pcb_at_the_root_gets_a_folder_of_its_own() {
        let mut a = Project::new();
        a.add("Robot.kicad_pro", "{}");
        a.add("Robot.kicad_sch", "(kicad_sch)");
        a.add("Robot.kicad_pcb", "(kicad_pcb (model \"${KIPRJMOD}/models/usb.step\"))");
        a.add("models/usb.step", "usb");
        a.add("Arm.jpart", studio(&[]));
        let b = Project::new();
        assert_eq!(
            plan(&a, &b, &[], &["Robot.kicad_pcb"], "").await.unwrap(),
            ["Robot.kicad_pcb > Robot/Robot.kicad_pcb", "Robot.kicad_pro > Robot/Robot.kicad_pro", "Robot.kicad_sch > Robot/Robot.kicad_sch", "models/usb.step > Robot/models/usb.step"]
        );
        // the arm lies beside it and is not part of it
        assert_eq!(plan(&a, &b, &[], &["Arm.jpart"], "").await.unwrap(), ["Arm.jpart > Arm.jpart"]);
    }

    #[tokio::test]
    async fn a_library_or_a_model_of_a_pcb_can_go_alone() {
        let mut a = Project::new();
        a.add("Main/Main.kicad_pro", "{}");
        a.add("Main/Main.kicad_sch", "");
        a.add("Main/Main.kicad_pcb", "(model \"${KIPRJMOD}/models/usb.step\")");
        let usb = a.add("Main/models/usb.step", "usb");
        a.add("Main/Parts.kicad_sym", "(symbols)");
        a.add("Plug.jpart", studio(&[usb]));
        let b = Project::new();
        assert_eq!(plan(&a, &b, &[], &["Main/Parts.kicad_sym"], "").await.unwrap(), ["Main/Parts.kicad_sym > Parts.kicad_sym"]);
        assert_eq!(plan(&a, &b, &[], &["Plug.jpart"], "").await.unwrap(), ["Main/models/usb.step > Main/models/usb.step", "Plug.jpart > Plug.jpart"]);
        // but not taken away from the board that finds it there
        assert_eq!(moved(&a, &[], &["Main/models/usb.step"]).await.1, ["Main/Main.kicad_pcb uses Main/models/usb.step", "Plug.jpart uses Main/models/usb.step"]);
        // with the board asked for as well, it goes in its place in the PCB
        assert_eq!(plan(&a, &b, &[], &["Main/Main.kicad_pcb", "Main/models/usb.step"], "New").await.unwrap().len(), 5);
        assert!(plan(&a, &b, &[], &["Main/Main.kicad_pcb", "Main/models/usb.step"], "New").await.unwrap().contains(&"Main/models/usb.step > New/Main/models/usb.step".to_string()));
    }

    #[tokio::test]
    async fn a_folder_lands_whole_under_a_free_name() {
        let mut a = Project::new();
        let lid = a.add("Case/Parts/Lid.jpart", studio(&[]));
        let screw = a.add("Library parts/M3.jpart", studio(&[]));
        a.add("Case/Case.jasm", assembly(&[(lid, None), (screw, None)]));
        a.add("Case/notes.txt", "text");
        let mut b = Project::new();
        assert_eq!(
            plan(&a, &b, &["Case"], &[], "").await.unwrap(),
            ["Case/Case.jasm > Case/Case.jasm", "Case/Parts/Lid.jpart > Case/Parts/Lid.jpart", "Case/notes.txt > Case/notes.txt", "Library parts/M3.jpart > Library parts/M3.jpart"]
        );
        b.add("case/x.jpart", "");
        assert_eq!(plan(&a, &b, &["Case"], &[], "").await.unwrap()[0], "Case/Case.jasm > Case 2/Case.jasm");
        assert_eq!(plan(&a, &b, &["Case"], &[], "Old").await.unwrap()[0], "Case/Case.jasm > Old/Case/Case.jasm");
        // a folder inside one that goes anyway adds nothing
        assert_eq!(plan(&a, &b, &["Case/Parts", "Case"], &["Case/Case.jasm"], "").await.unwrap().len(), 4);
    }

    /// What a move takes: (what leaves, by path; what stays without something it uses).
    async fn moved(from: &Project, folders: &[&str], documents: &[&str]) -> (Vec<String>, Vec<String>) {
        let into = Project::new();
        let (along, placed) = planned(from, &into, folders, documents, "").await.unwrap();
        let (source, texts) = (Source::new(&from.docs), Both(from, &into));
        let uses = uses_in(&source, &texts, &placed.iter().map(|p| p.doc).collect()).await;
        let (go, lost) = leaving(&source, &along, &folders.iter().map(|f| f.to_string()).collect::<Vec<_>>(), &placed, &uses);
        let mut go: Vec<String> = go.iter().map(|id| from.path(*id).to_string()).collect();
        go.sort();
        let mut lost: Vec<String> = lost.iter().map(|(user, used)| format!("{} uses {}", from.path(*user), from.path(*used))).collect();
        lost.sort();
        (go, lost)
    }

    #[tokio::test]
    async fn a_move_leaves_what_something_else_still_uses() {
        let mut a = Project::new();
        let shape = a.add("Shape.jpart", studio(&[]));
        let screw = a.add("Screw.jpart", studio(&[shape]));
        let lid = a.add("Lid.jpart", studio(&[]));
        a.add("Case.jasm", assembly(&[(lid, None), (screw, None)]));
        a.add("Rig.jasm", assembly(&[(screw, None)]));
        // the lid goes with its case; the screw and the shape it is made from are copied, because the rig stays
        assert_eq!(moved(&a, &[], &["Case.jasm"]).await, (vec!["Case.jasm".to_string(), "Lid.jpart".into()], vec![]));
        // asked for itself it goes, and what stays without it is said
        let (go, lost) = moved(&a, &[], &["Case.jasm", "Screw.jpart"]).await;
        assert_eq!(go, ["Case.jasm", "Lid.jpart", "Screw.jpart", "Shape.jpart"]);
        assert_eq!(lost, ["Rig.jasm uses Screw.jpart"]);
        assert_eq!(moved(&a, &[], &["Lid.jpart"]).await.1, ["Case.jasm uses Lid.jpart"]);
        assert_eq!(moved(&a, &[], &["Case.jasm", "Rig.jasm"]).await.0.len(), 5, "nothing is left that uses them");
    }

    #[tokio::test]
    async fn a_board_moves_or_stays_whole() {
        let mut a = Project::new();
        a.add("Main/Main.kicad_pro", "{}");
        a.add("Main/Main.kicad_sch", "");
        let board = a.add("Main/Main.kicad_pcb", "(model \"${KIPRJMOD}/../models/usb.step\")");
        a.add("models/usb.step", "usb");
        a.add("Case.jpart", studio(&[board]));
        a.add("Stand.jpart", studio(&[board]));
        // the stand stays and names the board: all of the PCB, and its model, stay with it
        assert_eq!(moved(&a, &[], &["Case.jpart"]).await, (vec!["Case.jpart".to_string()], vec![]));
        let (go, lost) = moved(&a, &["Main"], &[]).await;
        assert_eq!(go, ["Main/Main.kicad_pcb", "Main/Main.kicad_pro", "Main/Main.kicad_sch", "models/usb.step"]);
        assert_eq!(lost, ["Case.jpart uses Main/Main.kicad_pcb", "Stand.jpart uses Main/Main.kicad_pcb"]);
    }

    #[test]
    fn folders_and_paths() {
        assert_eq!(common("Boards/Main", "Boards/Other"), "Boards");
        assert_eq!(common("Boards/Main", "Boards/Main/x"), "Boards/Main");
        assert_eq!(common("Board", "Boards"), "");
        assert_eq!(common("", "a"), "");
        assert_eq!(below("a/b/c.step", "a"), "b/c.step");
        assert_eq!(below("a/b", ""), "a/b");
        let mut p = Project::new();
        p.add("Case/New/a.jpart", "");
        assert_eq!(settle(&p.docs, "case/new/Deep"), "Case/New/Deep");
        assert_eq!(settle(&p.docs, "cas"), "cas");
        assert_eq!(settle(&p.docs, ""), "");
    }
}
