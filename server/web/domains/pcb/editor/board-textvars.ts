// board-textvars.ts — BOARD::SynchronizeProperties (pcbnew/board.cpp) for the project's boards that this page has not
// open: `if( m_project && !m_project->IsNullProject() ) SetProperties( m_project->GetTextVars() )`.
//
// KiCad runs it on the board the PCB editor holds:
//   - on File > Save (PCB_EDIT_FRAME::SavePcbFile, files.cpp, when the .kicad_pro exists),
//   - after Board Setup's OK (PCB_EDIT_FRAME::RefreshProjectSettings),
//   - when Schematic Setup's OK changes the project (SCH_EDIT_FRAME::ShowSchematicSetupDialog ->
//     Kiway().CommonSettingsChanged( TEXTVARS_CHANGED ) -> PCB_BASE_FRAME::CommonSettingsChanged).
// In the browser the board can be open by this page, by another page of the same user or by other collaborators, or
// by nobody, so a board that is not the open document gets the same BOARD_SETUP change (canvas/board-setup.ts
// synchronizeProperties) as an op on its document: every editor that has it open applies it live, the stored file
// folds it in (mcp/compact.ts board_properties).  Like KiCad, no undo step.
import { sideSession, type SideResult } from "./side-session";
import { BOARD_PROPERTIES_PROP, BOARD_SETUP_TYPE, boardFileProperties, synchronizeProperties } from "../canvas/board-setup";

export interface ProjectDocRef { docId: string; path: string; docType: string }
type Op = { changes?: unknown[] };
type Change = { typeName?: string; properties?: { name?: string; after?: { v?: unknown } }[] };

/** The board's (property …) entries as its document stands: the stored file's, then each later board_properties edit. */
export function boardPropertiesNow(file: string, ops: Op[]): Record<string, string> {
  let props = boardFileProperties(file);
  for (const op of ops) for (const c of (Array.isArray(op.changes) ? op.changes : []) as Change[]) {
    if (!c || c.typeName !== BOARD_SETUP_TYPE) continue;
    for (const p of c.properties || []) if (p && p.name === BOARD_PROPERTIES_PROP && p.after && typeof p.after.v === "string") props = boardFileProperties("(kicad_pcb " + p.after.v + ")");
  }
  return props;
}

/** The project's text variables (.kicad_pro text_variables, PROJECT::GetTextVars), null when the file cannot be read. */
export function projectTextVars(proText: string): Record<string, unknown> | null {
  try {
    const j = JSON.parse(proText) as { text_variables?: unknown };
    const v = j && j.text_variables;
    return v && typeof v === "object" && !Array.isArray(v) ? v as Record<string, unknown> : {};
  } catch (e) { return null; }
}

export interface BoardSyncIo {
  /** the document's base: its stored text and the ops after it */
  read(docId: string): Promise<{ file: string | null; ops: Op[] }>;
  /** the .kicad_pro's text */
  readText(docId: string): Promise<string>;
  /** one op on the document */
  send(docId: string, changes: unknown[]): Promise<unknown>;
}
const defaultIo: BoardSyncIo = {
  read: (docId) => sideSession(docId).then((r: SideResult) => ({ file: r.file, ops: r.thenOps })),
  readText: async (docId) => { const r = await fetch(`/api/docs/${docId}/content`); if (!r.ok) throw new Error(String(r.status)); return r.text(); },
  send: (docId, changes) => sideSession(docId, changes),
};

/**
 * BOARD::SynchronizeProperties on every board of the project except `skip` (the board this page has open, which
 * projectfile.ts synchronizeBoardProperties handles in place).  A project without a .kicad_pro is a null project
 * for this purpose: nothing changes (IsNullProject, and SavePcbFile's projectFile.FileExists()).  Resolves to the
 * boards that were changed.
 */
export async function synchronizeProjectBoards(docs: ProjectDocRef[], opts: { skip?: string | null; proText?: string | null; io?: BoardSyncIo } = {}): Promise<string[]> {
  const io = opts.io || defaultIo;
  const pro = docs.find((d) => d.docType === "kicad_pro"); if (!pro) return [];
  const text = typeof opts.proText === "string" ? opts.proText : await io.readText(pro.docId).catch(() => null);
  const vars = text === null ? null : projectTextVars(text); if (!vars) return [];
  const done: string[] = [];
  for (const d of docs) {
    if (d.docType !== "kicad_pcb" || d.docId === opts.skip) continue;
    let base: { file: string | null; ops: Op[] };
    try { base = await io.read(d.docId); } catch (e) { continue; }
    if (base.file === null) continue;
    const change = synchronizeProperties(boardPropertiesNow(base.file, base.ops), vars);
    if (!change) continue;
    try { await io.send(d.docId, [change]); done.push(d.docId); } catch (e) { /* view-only, or the board went away */ }
  }
  return done;
}

/** The project's documents (GET /api/projects/{id}). */
export async function projectDocRefs(projectId: string): Promise<ProjectDocRef[]> {
  const r = await fetch(`/api/projects/${encodeURIComponent(projectId)}`, { credentials: "same-origin" });
  if (!r.ok) return [];
  const j = await r.json().catch(() => ({})) as { docs?: ProjectDocRef[] };
  return Array.isArray(j.docs) ? j.docs : [];
}

// ---------------------------------------------------------------- the open board

/** The board this page holds, as the hooks below see it (projectfile.ts builds it from the editor's state). */
export interface OpenBoard {
  doc: { type: string; boardProperties?: Record<string, string> } | null;
  /** the Footprint Editor's own document is a board too, with no project text variables of its own */
  footprintEditor: boolean;
  /** an open project (SETTINGS_MANAGER::LoadProject always makes a PROJECT for one) */
  inProject: boolean;
  /** this person may edit */
  editor: boolean;
  /** the project has its .kicad_pro */
  projectFile: boolean;
  /** that file's text, null when it has not been read */
  proText: string | null;
  /** the change, sent and applied (sendOp + applyChanges), no undo step */
  send(changes: unknown[]): void;
}

/**
 * BOARD::SynchronizeProperties on the open board: its (property …) entries become exactly the project's text
 * variables.  `projectFile`: only when the .kicad_pro exists (PCB_EDIT_FRAME::SavePcbFile's projectFile.FileExists()).
 * True when a change was sent.
 */
export function synchronizeOpenBoard(b: OpenBoard, opts: { projectFile?: boolean } = {}): boolean {
  const doc = b.doc;
  if (!doc || doc.type !== "pcb" || b.footprintEditor || !b.inProject || !b.editor) return false;
  if (opts.projectFile && !b.projectFile) return false;
  let vars: Record<string, unknown> = {};
  if (b.projectFile) {
    if (b.proText === null) return false;   // the project file has not been read yet: its variables are not known
    const v = projectTextVars(b.proText); if (!v) return false;
    vars = v;
  }
  const change = synchronizeProperties(doc.boardProperties, vars);
  if (!change) return false;
  b.send([change]);
  return true;
}

/** What a save of the project ("Save version…", File > Save) needs around it. */
export interface ProjectSaveHost<T> {
  /** the board this page has open, or null when it has none (a part studio, an assembly) */
  openBoard: OpenBoard | null;
  /** the open document, skipped by the side sync when it is that board */
  openDocId: string | null;
  docs: ProjectDocRef[];
  /** the open editor's own edits acknowledged (what the save then holds) */
  settle(): Promise<void>;
  /** keep the version */
  write(): Promise<T>;
  io?: BoardSyncIo;
}
/**
 * PCB_EDIT_FRAME::SavePcbFile (files.cpp): with the .kicad_pro there, saveProjectSettings(), then
 * BOARD::SynchronizeProperties, then the board is written.  A project version holds every board of the project, so
 * each one is synchronized first: the open one in place, the others through their documents.
 */
export async function saveProjectWithBoards<T>(h: ProjectSaveHost<T>): Promise<T> {
  const open = !!h.openBoard && !!h.openBoard.doc && h.openBoard.doc.type === "pcb" && !h.openBoard.footprintEditor;
  if (h.openBoard && synchronizeOpenBoard(h.openBoard, { projectFile: true })) await h.settle();
  const proText = h.openBoard && h.openBoard.proText !== null ? h.openBoard.proText : null;
  await synchronizeProjectBoards(h.docs, { skip: open ? h.openDocId : null, proText, io: h.io }).catch(() => []);
  return h.write();
}
