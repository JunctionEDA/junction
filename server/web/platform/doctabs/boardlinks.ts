// boardlinks.ts — which mechanical documents use which board, so the tab bar can keep a board, its schematic and
// the enclosure that is built round it together (DocTabs.tsx), the Home tab can say "Enclosure · uses
// rp2040-devboard" (projecthome), and a part studio's tab can say when its board changed since it last rebuilt.
//
// What a document uses is read from the document itself, as the board editor's "Used in" button does
// (domains/pcb/editor/cad-usage.ts): a part studio names a board in a feature's `board` parameter (the Board
// feature, board-reference) and in a board-link item (the board follows the studio, boardlink/format.ts); an
// assembly names boards and other CAD documents in its instances' `source` (assembly/document/format.ts).  An
// assembly that instances a part studio that uses a board uses that board too.
//
// Cost: one request for the project's file list (`/files`, which says when each document last changed), then the
// stored text and the edits since of each CAD document that changed since it was last read.  Nothing is read
// again for a document whose `updatedAt` is the same.
//
// Server seam: `/api/projects/{id}/files` could carry each document's `uses` (the server already finds them for
// the trash, src/doc_trash.rs `dependents`); then `usesOf` would run there and this file would read the field.
//
// "Changed since it last rebuilt": a part studio that is open follows its board live (mechanical/board/link.ts),
// so it can only fall behind while it is closed.  The open studio notes, after each rebuild, the board's
// `updatedAt` as the file list had it then (`noteBuilt`, called by mechanical/ui/crossprobe.ts); the tab bar
// compares that with the board's `updatedAt` now.  The note is this browser's (localStorage): a studio never
// opened here has no note and shows no mark.  A server-side record of the board seq each studio last built from
// would make it everybody's.
import { applyChanges, parseItemDoc, type ItemChange } from "../../shared/itemdoc/itemdoc";
import type { DocEntry } from "../../shared/store";
import { rawFetch } from "../documents/rawfetch";
import type { ProjectElement } from "./elements";
import type { ProjectFile } from "./api";

/** What one CAD document refers to: boards (document ids) and other documents it instances (part studios, assemblies). */
export interface DocUses { boards: string[]; docs: string[] }
export const CAD_USER_TYPES = ["part_studio", "assembly"];
const NO_USES: DocUses = { boards: [], docs: [] };

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => !!v && typeof v === "object" && !Array.isArray(v);

/** What the items of a part studio or an assembly name. */
export function usesOfItems(items: Iterable<Obj>): DocUses {
  const boards = new Set<string>(), docs = new Set<string>();
  for (const it of items) {
    if (it.type === "feature" && isObj(it.params) && typeof it.params.board === "string" && it.params.board) boards.add(it.params.board);
    else if (it.type === "board-link" && typeof it.board === "string" && it.board) boards.add(it.board);
    else if (it.type === "instance" && isObj(it.source) && typeof it.source.docId === "string") (it.source.kind === "board" ? boards : docs).add(it.source.docId);
  }
  return { boards: Array.from(boards), docs: Array.from(docs) };
}

/** What a stored part studio or assembly names (its text, with `changes` applied on top). */
export function usesOf(text: string, changes: readonly ItemChange[] = []): DocUses {
  try {
    const doc = parseItemDoc(text);
    if (changes.length) applyChanges(doc, changes);
    return usesOfItems(doc.items.values() as Iterable<Obj>);
  } catch (e) { return NO_USES; }
}

/** Every board a document uses, directly or through what it instances (cycles are cut). */
export function boardsUsedBy(docId: string, uses: ReadonlyMap<string, DocUses>, seen = new Set<string>()): string[] {
  if (seen.has(docId)) return [];
  seen.add(docId);
  const u = uses.get(docId); if (!u) return [];
  const out = new Set(u.boards);
  for (const d of u.docs) for (const b of boardsUsedBy(d, uses, seen)) out.add(b);
  return Array.from(out);
}

/**
 * The PCB each CAD element belongs with: the first PCB in tab order with a board it uses.  Elements that use no
 * board are not in the map.  `elements` is the tab order.
 */
export function boardOwners(elements: readonly ProjectElement[], uses: ReadonlyMap<string, DocUses>): Map<string, string> {
  const pcbs = elements.filter((e) => e.pcb);
  const out = new Map<string, string>();
  for (const e of elements) {
    if (e.pcb || !CAD_USER_TYPES.includes(e.type)) continue;
    const boards = new Set(boardsUsedBy(e.key, uses));
    if (!boards.size) continue;
    const p = pcbs.find((x) => x.pcb!.boards.some((b) => boards.has(b.docId)));
    if (p) out.set(e.key, p.key);
  }
  return out;
}

/** The CAD elements of each PCB, in tab order. */
export function boardGroups<E extends { key: string }>(elements: readonly E[], owners: ReadonlyMap<string, string>): Map<string, E[]> {
  const out = new Map<string, E[]>();
  for (const e of elements) { const p = owners.get(e.key); if (p) { const l = out.get(p) || []; l.push(e); out.set(p, l); } }
  return out;
}

// ---------------------------------------------------------------- "the board changed since this studio rebuilt"
const BUILT_KEY = (studio: string): string => "kui.boardbuilt." + studio;
/** The board's `updatedAt` when the studio last rebuilt with it, per board: this browser's note. */
export function builtOf(studio: string): Record<string, string> {
  try { const v = JSON.parse(localStorage.getItem(BUILT_KEY(studio)) || "{}"); return isObj(v) ? (v as Record<string, string>) : {}; } catch (e) { return {}; }
}
/** Note that `studio` has just rebuilt with these boards as they were at `updatedAt` (from the file list). */
export function noteBuilt(studio: string, boards: Record<string, string>): void {
  try {
    const now = { ...builtOf(studio), ...boards };
    localStorage.setItem(BUILT_KEY(studio), JSON.stringify(now));
    window.dispatchEvent(new CustomEvent(BUILT_EVENT, { detail: { studio } }));
  } catch (e) { /* a private window keeps no notes */ }
}
export const BUILT_EVENT = "kc-board-built";

/**
 * The boards of `studio` that changed after it last rebuilt with them, by this browser's note.  A board the note
 * has never seen is not counted (nothing is known about it), and neither is a studio that is open now (it follows
 * its board live).
 */
export function staleBoards(studio: string, boards: readonly string[], updatedAt: ReadonlyMap<string, string | null>, built: Record<string, string>): string[] {
  const out: string[] = [];
  for (const b of boards) {
    const was = built[b], now = updatedAt.get(b);
    if (was && now && Date.parse(now) > Date.parse(was)) out.push(b);
  }
  void studio;
  return out;
}

// ---------------------------------------------------------------- reading the documents
interface Cached { at: string | null; uses: DocUses }
export interface BoardLinksState { projectId: string | null; uses: Map<string, DocUses>; updatedAt: Map<string, string | null>; version: number }

async function readCurrent(docId: string): Promise<DocUses> {
  const f = rawFetch();
  const r = await f(`/api/docs/${docId}/content`);
  if (!r.ok) return NO_USES;
  const text = await r.text(), seq = Number(r.headers.get("x-snapshot-seq")) || 0, head = Number(r.headers.get("x-head-seq")) || 0;
  let changes: ItemChange[] = [];
  if (head > seq) {
    const o = await f(`/api/docs/${docId}/ops?since=${seq}`).then((x) => (x.ok ? x.json() : { ops: [] })).catch(() => ({ ops: [] }));
    for (const op of ((o as { ops?: { changes?: ItemChange[] }[] }).ops || [])) changes = changes.concat(op.changes || []);
  }
  return usesOf(text, changes);
}

/** The project's board relations, read once and kept up to date by `refresh`. */
class BoardLinks {
  private cache = new Map<string, Cached>();
  private subs = new Set<() => void>();
  private running: Promise<void> | null = null;
  private again = false;
  state: BoardLinksState = { projectId: null, uses: new Map(), updatedAt: new Map(), version: 0 };

  subscribe = (fn: () => void): (() => void) => { this.subs.add(fn); return () => { this.subs.delete(fn); }; };
  get = (): BoardLinksState => this.state;
  private emit(): void { for (const fn of Array.from(this.subs)) fn(); }
  /** Tell the subscribers again (a studio wrote a new note). */
  poke(): void { this.state = { ...this.state, version: this.state.version + 1 }; this.emit(); }

  /** Read the file list and whatever CAD document changed since it was last read. */
  refresh(projectId: string): Promise<void> {
    if (this.running) { this.again = true; return this.running; }
    this.running = this.read(projectId).finally(() => {
      this.running = null;
      if (this.again) { this.again = false; void this.refresh(projectId); }
    });
    return this.running;
  }

  private async read(projectId: string): Promise<void> {
    if (this.state.projectId !== projectId) { this.cache.clear(); this.state = { projectId, uses: new Map(), updatedAt: new Map(), version: this.state.version + 1 }; }
    let files: ProjectFile[];
    try {
      const r = await rawFetch()(`/api/projects/${projectId}/files`, { headers: { "content-type": "application/json" } });
      if (!r.ok) return;
      files = ((await r.json()) as { files?: ProjectFile[] }).files || [];
    } catch (e) { return; }
    const updatedAt = new Map(files.map((f) => [f.docId, f.updatedAt] as [string, string | null]));
    const cad = files.filter((f) => CAD_USER_TYPES.includes(f.docType));
    await Promise.all(cad.map(async (f) => {
      const had = this.cache.get(f.docId);
      if (had && had.at === f.updatedAt) return;
      try { this.cache.set(f.docId, { at: f.updatedAt, uses: await readCurrent(f.docId) }); } catch (e) { /* a document that cannot be read uses nothing */ }
    }));
    for (const id of Array.from(this.cache.keys())) if (!updatedAt.has(id)) this.cache.delete(id);
    if (this.state.projectId !== projectId) return;   // another project was opened meanwhile
    const uses = new Map(Array.from(this.cache.entries()).map(([id, c]) => [id, c.uses] as [string, DocUses]));
    this.state = { projectId, uses, updatedAt, version: this.state.version + 1 };
    this.emit();
  }
}

export const boardLinks = new BoardLinks();
if (typeof window !== "undefined") window.addEventListener(BUILT_EVENT, () => boardLinks.poke());

/** The board relations of the documents in `docs` (for the tests: no fetching). */
export function relationsOf(elements: readonly ProjectElement<DocEntry>[], uses: ReadonlyMap<string, DocUses>): { owners: Map<string, string>; groups: Map<string, ProjectElement<DocEntry>[]> } {
  const owners = boardOwners(elements, uses);
  return { owners, groups: boardGroups(elements, owners) };
}

/** "uses rp2040-devboard": the boards an element uses, by their PCB's name. */
export function usesText(key: string, elements: readonly ProjectElement<DocEntry>[], uses: ReadonlyMap<string, DocUses>): string {
  const boards = new Set(boardsUsedBy(key, uses));
  if (!boards.size) return "";
  const names = elements.filter((e) => e.pcb && e.pcb.boards.some((b) => boards.has(b.docId))).map((e) => e.name);
  return names.length ? "uses " + names.join(", ") : "";
}

/** What the shell offers the board editor (another bundle) about the board relations: `window.JunctionBoardLinks`. */
export interface BoardLinksApi {
  /** the part studios and assemblies that use this board, in tab order */
  studiosUsing(board: string): { docId: string; name: string; type: string }[];
  /** read the relations again */
  refresh(): Promise<void>;
  /** a new part studio with a Board feature showing this board, opened ("+" menu's path) */
  newStudioWithBoard(board: string): Promise<boolean>;
}
declare global { interface Window { JunctionBoardLinks?: BoardLinksApi } }
