// open-cleanup-core.ts — what KiCad does to a schematic in memory when it opens the project, kept the way KiCad keeps it.
// SCH_EDIT_FRAME::OpenProjectFiles (eeschema/files-io.cpp) runs FixupJunctionsAfterImport (root version below
// SEXPR_SCHEMATIC_IMPLIED_JUNCTIONS_VERSION) and RecalculateConnections( &dummy, GLOBAL_CLEANUP ) on every screen,
// then dummy.Push( …, SKIP_UNDO | SKIP_SET_DIRTY | … ): the screens are cleaned in memory, nothing goes on the undo
// list and the frame is not marked modified ("Don't include in commit or call OnModify").  SaveProject writes nothing
// while !IsContentModified(), and once something is changed it writes every screen, cleanup included.
// So here: a sheet shown in the editor gets its cleanup applied locally when it is opened (the user edits what
// KiCad's user edits) without sending anything; the first change the user commits carries every sheet's cleanup
// with it (the open sheet's ahead of the change in the same op, the other sheets' in the same op_multi), and from
// then on there is nothing pending.  A sheet nobody changes is never written because someone opened it.
// The bookkeeping, with the editor's state behind OpenCleanupHost (open-cleanup.ts wires it to the editor).
import { openCleanupChanges, type OpenContext } from "./rescue-symbols-logic";
import { setUuidSource } from "./sch-open-cleanup";

/** What the bookkeeping reads from the editor. */
export interface OpenCleanupHost {
  /** the project open (the records belong to one project) */
  projectKey(): string;
  /** the sheet shown */
  docId(): string | null;
  /** every sheet of the hierarchy read so far, as it is held (not changed here) */
  sheets(): { docId: string; doc: KDoc }[];
  /** how the project was opened, for a sheet (the root's version, the box settings, whether it was shown) */
  context(docId: string, original: (id: string) => KDoc | null): { ctx: OpenContext; displayed: number };
}
let host: OpenCleanupHost | null = null;
export function setOpenCleanupHost(h: OpenCleanupHost | null): void { host = h; }
const H = (): OpenCleanupHost => { if (!host) throw new Error("no open cleanup host"); return host; };

interface Rec { original: KDoc; changes: KChange[]; uuids: string[]; sent: boolean }
const recs = new Map<string, Rec>();
let session = "";
let swept = false;

const K = (): KiCadCanvasApi => (globalThis as unknown as { KiCadCanvas: KiCadCanvasApi }).KiCadCanvas;
function reset(): void { const p = H().projectKey(); if (p !== session) { recs.clear(); swept = false; session = p; } }

/** Runs `fn` with the cleanup's new KIIDs taken from the sheet's record (the same uuids every time the open's cleanup
 *  of that sheet is worked out, so the changes applied locally, sent, and folded into a Rescue agree). */
export function withSheetUuids<T>(docId: string, fn: () => T): T {
  const r = recs.get(docId); if (!r) return fn();
  let i = 0;
  setUuidSource(() => (i < r.uuids.length ? r.uuids[i++] : (r.uuids[i++] = K().newUuid())));
  try { return fn(); } finally { setUuidSource(null); }
}
/** The sheet's record: its cleanup worked out once, from the sheet as it was read. */
function record(docId: string, doc: KDoc): Rec {
  let r = recs.get(docId);
  if (r) return r;
  const uuids: string[] = [];
  let i = 0;
  setUuidSource(() => (uuids[i++] = K().newUuid()));
  let changes: KChange[] = [];
  try { const { ctx, displayed } = H().context(docId, (id) => recs.get(id)?.original || null); changes = openCleanupChanges(doc, displayed, ctx); }
  catch (e) { console.warn("open cleanup", e); }
  finally { setUuidSource(null); }
  r = { original: doc, changes, uuids, sent: !changes.length };
  recs.set(docId, r);
  return r;
}

/**
 * A schematic sheet was read for the editor: `original` is its content parsed apart from the document shown (the
 * order KiCad reads the file in, which its R-tree depends on: originalSheet).  Returns the open's cleanup while it is
 * pending, for the editor to apply to what it shows, locally.  A sheet whose cleanup was sent is worked out again
 * from what the server now holds.
 */
export function sheetOpened(docId: string, original: KDoc): KChange[] {
  reset();
  const prev = recs.get(docId);
  if (prev && prev.sent) recs.delete(docId);
  const r = record(docId, original);
  return r.sent ? [] : r.changes;
}
/** The sheet as read, before the open's cleanup was applied to it locally (null when it has none pending). */
export function originalSheet(docId: string): KDoc | null { const r = recs.get(docId); return r && !r.sent ? r.original : null; }

/**
 * The first change committed after the open carries the pending cleanup of every sheet read so far (SaveProject
 * writes every screen once anything changed): the sheet's own, to go ahead of the change in its op, and the others',
 * to go in the same op_multi.  So does any later change, for a sheet first read after the first one.
 */
export function takeOpenCleanup(docId: string): { mine: KChange[]; others: { docId: string; changes: KChange[] }[] } {
  reset();
  if (!swept) {
    swept = true;
    for (const sh of H().sheets()) if (!recs.has(sh.docId)) record(sh.docId, sh.doc);
  }
  let mine: KChange[] = [];
  const others: { docId: string; changes: KChange[] }[] = [];
  for (const [id, r] of recs) {
    if (r.sent) continue;
    r.sent = true;
    if (id === docId) mine = r.changes; else others.push({ docId: id, changes: r.changes });
  }
  return { mine, others };
}
/**
 * A Rescue works every screen out from the sheet as read (its change includes the open's cleanup and its own,
 * rescueProject's RecalculateConnections( GLOBAL_CLEANUP )).  A sheet other than the open one has nothing pending
 * any more; the open one's cleanup is already applied here and goes out ahead of the Rescue's change (takeOpenCleanup),
 * so it is left out of the changes applied.  Call for every screen before any is committed.
 */
export function foldedIntoRescue(docId: string, changes: KChange[]): KChange[] {
  const r = recs.get(docId); if (!r || r.sent) return changes;
  if (docId !== H().docId()) { r.sent = true; return changes; }
  const key = (c: KChange): string => c.id + "\u0000" + c.kind + "\u0000" + ((c as unknown as { sexpr?: string }).sexpr || "");
  const done = new Set(r.changes.map(key));
  return changes.filter((c) => !done.has(key(c)));
}
