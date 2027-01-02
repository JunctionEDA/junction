// store.ts — the contract between the editor core (static/app.js) and the React chrome.
//
// app.js owns the document, the websocket, the canvas and pointer handling; it
// publishes what the chrome needs on `window.CollabApp` as a small observable
// store ({ getState, subscribe, dispatch }).  The chrome never mutates state:
// every user intent goes back through dispatch(action) and app.js updates the
// store, which re-renders whichever components selected the changed slice.
import { useSyncExternalStore } from "react";
import type { GridDef } from "./units";

// ---------------------------------------------------------------- state slices
export type Editor = "sch" | "pcb";
export type DocType = "kicad_pcb" | "kicad_sch" | "footprint";
export type Units = "mm" | "in" | "mil";
export type ConnStatus = "offline" | "connecting" | "live" | "error" | "idle";

export interface User {
  id: number; login: string; name?: string | null; avatarUrl?: string | null; admin?: boolean;
  /** Mechanical CAD (part studios, assemblies, the board link) is turned on for this person; read it with cadEnabled() (shared/cad.ts) */
  cad?: boolean;
}

export interface DocEntry { docId: string; path: string; docType: string; hasPreview?: boolean }

/** What a person may do on a project; `join` is the role an opened share link offers someone who is not a member yet. */
export interface ProjectCan { edit: boolean; comment: boolean; copy: boolean; share: boolean; manage: boolean; join?: string | null }
export interface ProjectInfo {
  projectId: string; name: string; ownerLogin: string; ownerId?: number;
  /**
   * `docs` is what the schematic and board editor may see: the documents of the PCB it works on, with paths
   * relative to that PCB's folder (web/platform/doctabs/pcbs.ts).  `allDocs` is every document of the project
   * with its real path: what the tabs, the Home tab and the other domains' editors read.  In a project that is
   * one PCB at its root they are the same list.
   */
  role?: string | null; docs: DocEntry[]; allDocs?: DocEntry[]; isPublic?: boolean;
  /** the PCB the schematic and board editor is working on, if any */
  pcb?: { key: string; dir: string; name: string } | null;
  can?: ProjectCan; isOwner?: boolean; isMember?: boolean;
}

/** A movable item (footprint / symbol) as app.js tracks it: positions in internal units. */
export interface ItemSummary {
  id: string; ref?: string; value?: string; lib?: string; layer?: string;
  x: number; y: number; rot?: number; bbox?: number[] | null;
}
export interface SheetSummary { id: string; name?: string; file: string; x: number; y: number; w: number; h: number }

export interface LayerRow { key: string; name: string; color: string; count: number }

export interface Peer { cid: string; name: string; color: string; presenting?: boolean; /** "Routing", "away", … (editor/presence-activity.ts) */ activity?: string; /** "<item>|<property row>" they are typing in */ editing?: string }
/** Somebody in another document of the project (the Collaborators list is the project's): where they are. */
export interface ElsewherePeer { cid: string; name: string; color: string; docId: string; path: string }

/** What a comment thread is pinned to: a part or other item (by uuid) or a net (by name). */
/** What a thread is pinned to.  "document": nothing, it is about the document as a whole (its x and y are no place). */
export interface CommentAnchor { kind: "item" | "net" | "document"; id: string; label: string; item?: string | null }
export interface Comment {
  /** projectId only on a thread about the project as a whole, whose docId is null */
  id: number; docId?: string | null; projectId?: string | null; parentId?: number | null; body: string; authorId?: number; authorLogin: string; createdAt: string; editedAt?: string | null;
  resolved?: boolean; x: number; y: number; anchor?: CommentAnchor | null;
  /** a task (Altium's Tasks): its state, assignee and due date */
  task?: { state: "todo" | "in_progress" | "done"; assigneeId?: number | null; assignee?: string | null; due?: string | null } | null;
}
/** Where a chat message points: a part or other item, a net, or a spot, on one of the project's documents (nm). */
export interface ChatLink {
  docId: string; path?: string; kind: "item" | "net" | "pin" | "pad" | "field" | "spot"; id: string; label: string; x: number; y: number;
  /** a net's item (an unnamed net is found through it) */
  item?: string | null;
  /** exactly what was selected: item uuids, "<fp>#<pad>", "pin:<symbol>#<number>", "field:<item>#<name>" */
  sel?: string[];
  /** the selection's box on the writer's screen, nm */
  bbox?: number[] | null;
}
/** One message of the project chat (server/src/chat.rs). */
export interface ChatMessage {
  id: number; projectId: string; authorId: number; authorLogin: string; authorName?: string | null; authorAvatar?: string | null;
  body: string; link?: ChatLink | null; createdAt: string; editedAt?: string | null;
  /** still on its way to the server (shown greyed until it arrives) */
  pending?: boolean;
}
/** The project chat: its messages (oldest first), where this person left off, and what the composer will link. */
export interface ChatState {
  projectId: string | null; messages: ChatMessage[]; loading: boolean; more: boolean; error: string | null;
  lastReadId: number; unread: number; canWrite: boolean;
  /** the link the composer attaches to the next message (the selection, or the view's centre) */
  link: ChatLink | null;
}
/** The threads of another document of the project (the Comments pane lists them under the open document's). */
export interface DocComments { docId: string; path: string; comments: Comment[] }

export interface CheckpointGroup { name: string; at: string; docs: number }

// ---- version history and branches (web/domains/pcb/editor/versions.ts, server/src/versions.rs) ----
/** A document inside a kept version: its snapshot and the last op laid over it. */
export interface VersionDoc { docId: string; path: string; snapSeq: number; seq: number }
/** A point of the project's history that is kept for good.  `auto` ones the server kept by itself before a restore or a merge. */
export interface VersionInfo { id: string; name: string | null; description: string; kind: "named" | "auto"; createdAt: string; author: User | null; docs: VersionDoc[] }
/** One person working on one file without a long pause (or a restore / merge that rewrote it). */
export interface HistoryRun { docId: string; path: string; from: number; to: number; count: number; kind: "edit" | "restore" | "merge"; author: User; startedAt: string; endedAt: string }
export interface BranchInfo {
  projectId: string; name: string; description: string; createdAt: string; updatedAt: string; mergedAt: string | null;
  createdBy: User | null; ahead: number; behind: number; docs: DocEntry[];
}
/** A point in one document's history. */
export interface HistoryAt { docId: string; seq: number }
/** The earlier state on screen while the timeline is open. */
export interface HistoryView {
  /** The original project point. The displayed file can have an entirely different sequence. */
  anchor: HistoryAt;
  docId: string; seq: number; head: number; floor: number; loading: boolean; playing: boolean; error: string | null;
  /** when that edit was made (ms) and by whom, once the document's edit index has loaded */
  at: number | null; who: string | null;
  /** the kept version that sits exactly here, if any */
  versionId: string | null;
  /** kept versions of this document, for the ticks on the scrubber */
  marks: { versionId: string; seq: number; name: string; named: boolean }[];
}
export type VersionDialog =
  | { kind: "save"; at?: HistoryAt }
  | { kind: "rename"; versionId: string; name: string; description: string }
  | { kind: "restore"; versionId?: string; at?: HistoryAt; label: string }
  | { kind: "deleteVersion"; versionId: string; label: string }
  | { kind: "branches" }
  | { kind: "newBranch"; versionId?: string; at?: HistoryAt; from: string }
  | { kind: "renameBranch"; projectId: string; name: string; description: string }
  | { kind: "deleteBranch"; projectId: string; name: string }
  | { kind: "merge"; projectId: string; name: string; direction: "into_main" | "from_main" };
export interface VersionsState {
  loading: boolean; error: string | null; busy: boolean;
  list: VersionInfo[]; runs: HistoryRun[];
  docs: { docId: string; path: string; docType: string; head: number; floor: number }[];
  branches: BranchInfo[]; main: { projectId: string; name: string } | null;
  /** set when the open project is a branch */
  parentId: string | null; branchName: string | null;
  view: HistoryView | null; dialog: VersionDialog | null;
}
export type VersionsCmd =
  | { cmd: "refresh" }
  | { cmd: "dialog"; dialog: VersionDialog | null }
  | { cmd: "view"; docId: string; seq: number }
  | { cmd: "viewVersion"; versionId: string }
  | { cmd: "step"; by: number }
  | { cmd: "play"; on: boolean }
  | { cmd: "exit" }
  | { cmd: "save"; name: string; description: string; at?: HistoryAt }
  | { cmd: "rename"; versionId: string; name: string; description: string }
  | { cmd: "delete"; versionId: string }
  | { cmd: "restore"; versionId?: string; at?: HistoryAt; label: string }
  | { cmd: "newBranch"; name: string; description: string; versionId?: string; at?: HistoryAt; open: boolean }
  | { cmd: "openBranch"; projectId: string }
  | { cmd: "renameBranch"; projectId: string; name: string; description: string }
  | { cmd: "deleteBranch"; projectId: string }
  | { cmd: "merge"; projectId: string; direction: "into_main" | "from_main"; replace: boolean; prefer: "incoming" | "current" }
  | { cmd: "compare" };

/** A tool a module (CollabTools.sch / .pcb) registers: icon is inline SVG markup for a 24×24 stroke glyph. */
export interface ModuleTool { id: string; label: string; key?: string; icon?: string; cursor?: string }

/** A menu action a module publishes (CollabTools.<m>.actions); app.js runs it with the tool context. */
export interface ModuleAction { id: string; label: string; key?: string | null; menu?: string | null }

export interface RenderOpts {
  showHiddenPins?: boolean; highContrast?: boolean; outlinePads?: boolean; outlineVias?: boolean;
  outlineTracks?: boolean; zoneOutline?: boolean; activeLayer?: string;
}

/** One enabled board layer for the active-layer selector: KiCad's name, the board's own label and the theme colour. */
export interface RoutingLayer { name: string; label: string; color: string; copper: boolean }
/** The board editor's routing controls (pcbnew's aux toolbar): the size choices, what is selected and the layer pair. */
export interface RoutingState {
  /** "Track: use netclass width", then one entry per pre-defined width — index = BOARD_DESIGN_SETTINGS::m_trackWidthIndex */
  trackLabels: string[]; trackIndex: number;
  viaLabels: string[]; viaIndex: number;
  /** BOARD_DESIGN_SETTINGS::UseCustomTrackViaSize(): both choices show no entry */
  custom?: boolean;
  /** BOARD_DESIGN_SETTINGS::m_ViaStackPresets' names (.kicad_pro board.design_settings.via_stack_presets) and the one in use */
  viaStacks: string[]; viaStackIndex: number;
  layers: RoutingLayer[]; layerPair: [string, string];
}

export type PopoverKind = "desktop" | "about" | "share" | "kicad";
export interface Anchor { left: number; top: number; right: number; bottom: number }
export interface PopoverState {
  kind: PopoverKind; anchor?: Anchor | null;
  title?: string; why?: string;          // desktop
  url?: string;                          // share
}

/**
 * One row of the right-click menu.  The editor (web/domains/pcb/editor/contextmenu.ts) decides which rows KiCad would show
 * and whether each runs here; the chrome (components/ContextMenu.tsx) takes label, icon and hotkey from the
 * generated spec by the action's C++ name unless the row carries its own.
 */
export interface CtxItem {
  sep?: boolean;
  /** TOOL_ACTION name as in the C++ ("SCH_ACTIONS::rotateCCW") */
  act?: string;
  label?: string; icon?: string; key?: string;
  /** a check item, and whether it is ticked */
  check?: boolean; checked?: boolean;
  /** why the row is dimmed; absent when it runs here */
  why?: string;
  /** dispatch({ type: "contextMenu", run }) runs the row */
  run?: number;
  /** document item the row stands for: hovering the row brightens it (Clarify Selection); several ids joined by "\n" */
  hover?: string;
  /** the label's &-mnemonic: typing it picks the row (Clarify Selection's "&1", "Select &All", "Show &More Choices...") */
  mnemonic?: string;
  sub?: CtxItem[];
}
export interface ContextMenuState { id: number; x: number; y: number; title?: string; items: CtxItem[] }

/** A footprint library of the project as the Libraries pane lists it. */
export interface FpLibRow {
  name: string; uri: string; footprints: { name: string; docId: string; path: string; descr?: string }[];
  /** fp-lib-table description; a library outside the project (the official ones) is read-only and its footprints load on expand */
  descr?: string; readOnly?: boolean; loaded?: boolean;
  /** kept at the top of the tree (Pin Library) */
  pinned?: boolean;
}
/** Help > Make an LED Board: what the open project has so far, worked out by the editor (editor/tutorial.ts). */
export interface TutorialFacts {
  /** a resistor, an LED and a connector are on the schematic */
  r: boolean; led: boolean; conn: boolean;
  /** how many of those three have every pin wired to another part (each pin on its own net) */
  wired: number;
  /** all three annotated (no "?") and with a footprint */
  named: boolean; footprints: boolean;
  /** how many of them the board has; the schematic holds changes the board lacks */
  onBoard: number; stale: boolean;
  /** an outline on Edge.Cuts; how many of the three footprints sit inside it; connections left to route */
  outline: boolean; inside: number; open: number | null;
}

export interface AppState {
  /** "editor" is KiCad's frame (schematic, board); "cad" is a document a domain's own editor draws (web/platform/documents/host.ts) */
  view: "home" | "editor" | "cad";
  /** which page of the home view is showing, and a counter bumped on every visit (web/platform/home) */
  homeTab?: "projects" | "explore" | "trash" | "time" | "ideas" | "teams" | "library";
  homeTick?: number;
  me: User | null;
  project: ProjectInfo | null;
  role: string | null;
  canJoin: boolean;
  viewOnly: boolean;
  /** May write comments: the commenter role or more, signed in. */
  canComment: boolean;
  /** Not signed in: looking at a public project or through a share link. */
  guest: boolean;
  /** What the server says this person may do on the open project (server/src/access.rs). */
  can: ProjectCan | null;
  /** save: whether this person's edits are on the server yet (editor/save-status.ts) */
  connection: { status: ConnStatus; text: string; edits: number; save?: { state: "saving" | "saved" | "waiting" | ""; unsent: number; savedAt: number } };
  viewport: {
    zoom: number; cursor: [number, number]; origin: [number, number]; polar: boolean; units: Units;
    /** the imperial unit last used (COMMON_TOOLS::m_imperialUnit): Ctrl+U goes back to it, and metric lists show it second */
    lastImperial: Units;
    /** the view's zoom as KiCad states it (GAL::GetZoomFactor), for the aux toolbar's zoom choice */
    kzoom: number;
    /** PCB_BASE_FRAME::GetOriginTransforms: the user origin the board's status bar counts from and its axis senses
        (Preferences > PCB Editor > Origins & Axes); absent: the page origin, X right, Y down */
    userOrigin?: [number, number]; invertX?: boolean; invertY?: boolean;
    gridOn: boolean; gridPitch: number; /** the current grid's Y (GRID::y; gridPitch is its X) */ gridPitchY?: number; /** grid.last_size_idx (-1: not a list entry) */ gridIdx?: number;
    /** the grids of Preferences > Grids in their order (GRID_SETTINGS::grids), shown with gridChoiceText in the user units */
    gridChoices: GridDef[];
    snapOn: boolean;
    crosshair: "small" | "full" | "45"; selMode: "rect" | "lasso";
    lineMode: "free" | "90" | "45" | null; dragMode: "drag" | "move" | null;
    renderOpts: RenderOpts; activeLayer: string;
  };
  document: {
    editor: Editor | null; docType: DocType | null; docId: string | null; doc: DocEntry | null;
    docs: DocEntry[]; rootDocId: string | null; sheets: SheetSummary[];
    layers: LayerRow[]; hiddenLayers: string[]; copperLayers: LayerRow[];
    items: ItemSummary[]; hasDoc: boolean; notice: string | null;
    /** bumped on every applied change (the Properties island and the Objects tab re-read on it) */
    version: number;
  };
  selection: { ids: string[]; primary: ItemSummary | null; field: { id: string; name: string } | null; version: number };
  peers: { list: Peer[]; follow: string | null; followCursor?: boolean; presenting?: boolean; elsewhere?: ElsewherePeer[] };
  comments: Comment[];
  /** the comments on the project's other documents, and the thread whose card is open on the canvas */
  otherComments?: DocComments[];
  /** the comments about the project as a whole: on no document, pinned to nothing */
  projectComments?: Comment[];
  openThread?: number | null;
  /** the project chat (web/domains/pcb/editor/chat.ts) */
  chat?: ChatState;
  history: { groups: CheckpointGroup[]; loading: boolean; error: string | null };
  versions: VersionsState;
  tool: { current: string; appTools: string[]; moduleTools: ModuleTool[]; moduleActions: ModuleAction[]; handled: string[] };
  /** KiCad toggle actions that are "on" (toggleGrid, togglePolarCoords, showProperties, …) */
  toggles: Record<string, boolean>;
  /** the current item of each split-button group ("Units" → "millimetersUnits") */
  groupCurrent: Record<string, string>;
  /** selection-filter categories that are enabled (missing = enabled) */
  filter: Record<string, boolean>;
  /** the Selection Filter boxes that just turned a click away (they flash); n counts the flashes */
  filterFlash?: { keys: string[]; n: number } | null;
  panes: Record<string, boolean>;
  undo: { undo: number; redo: number };
  /** the Footprint Editor (web/domains/pcb/editor/fpedit.ts): the project's footprint libraries and the open footprint's title */
  fpLibs?: { libs: FpLibRow[]; current: string | null; version: number };
  fpTitle?: { label: string; modified: boolean; fromBoard: boolean };
  /** mode: a module's own note (not shown); constraint: status field 7, EDA_DRAW_FRAME::DisplayConstraintsMsg */
  status: { message: string; mode: string; constraint: string };
  /** EDA_MSG_PANEL: the columns (title over value) of the selection's GetMsgPanelInfo, the board summary or the router */
  msgPanel: { items: { title: string; value: string }[] };
  /** the infobar: `ms` 0 stays until closed (WX_INFOBAR::ShowMessage), otherwise it goes after `ms` (ShowMessageFor); `severity` picks the icon */
  toast: { id: number; text: string; ms: number; link?: { text: string; run: () => void }; severity?: "info" | "warning" | "error" } | null;
  popover: PopoverState | null;
  contextMenu: ContextMenuState | null;
  routing: RoutingState;
  /** the toolbar's "Current variant": this client's session choice ("" = default) and GetVariantNamesForUI */
  variant?: { current: string; names: string[]; sch: boolean };
  /** things waiting on the person, action id -> why (editor/attention.ts): a red dot on that toolbar button and a pill in the menu bar */
  attention?: Record<string, string>;
  /** what the LED board tutorial watches for in the open project (editor/tutorial.ts), while it runs */
  tutorial?: TutorialFacts;
}

// ---------------------------------------------------------------- actions (chrome → app.js)
export type AppAction =
  | { type: "action"; id: string; anchor?: Anchor | null }
  | { type: "setTool"; tool: string }
  | { type: "setGroupCurrent"; group: string; id: string }
  | { type: "showPane"; pane: string; show?: boolean }
  | { type: "openDoc"; docId: string }
  /** the project's documents changed (a tab was added, renamed or deleted): the new list, and the one to open, if any */
  | { type: "projectDocs"; docs: DocEntry[]; open?: string }
  | { type: "enterSheet"; file: string }
  | { type: "setLayerVisible"; key: string; visible: boolean }
  | { type: "setActiveLayer"; layer: string }
  | { type: "setTrackWidth"; index: number | "edit" }
  | { type: "setViaSize"; index: number | "edit" }
  | { type: "setViaStack"; index: number | "edit" }
  | { type: "setGrid"; pitch: number; index?: number }
  /** the aux toolbar's zoom choice: "auto" fits the screen, a number is a KiCad zoom factor (zoom_defines.h) */
  | { type: "setZoom"; zoom: number | "auto" }
  | { type: "setFilter"; key: string; on: boolean }
  | { type: "follow"; cid: string | null; cursor?: boolean }
  /** a collaborator on another sheet or board: open it and follow them there */
  | { type: "goToPeer"; docId: string; cid: string }
  | { type: "present" }
  | { type: "openThread"; id: number; docId?: string }
  /** start a thread about the project as a whole; `done` says whether it went through */
  | { type: "commentOnProject"; body: string; done: (ok: boolean) => void }
  /** start a comment thread on an item of the open document, or at a place (mm) */
  | { type: "commentOn"; itemId?: string; at?: [number, number]; body?: string }
  /** the project chat: send a message (with the composer's link), edit or delete one, go to a link, mark read, attach a link */
  | { type: "chat"; cmd: "send"; body: string }
  | { type: "chat"; cmd: "edit"; id: number; body: string }
  | { type: "chat"; cmd: "delete"; id: number }
  | { type: "chat"; cmd: "goto"; link: ChatLink }
  | { type: "chat"; cmd: "read" }
  | { type: "chat"; cmd: "older" }
  | { type: "chat"; cmd: "attach"; on: boolean }
  /** open the Compare window (web/platform/review); a and b are VersionRefs, see web/platform/review/sources.ts */
  | { type: "compare"; a?: unknown; b?: unknown; docId?: string }
  | { type: "selectItem"; id: string }
  | { type: "restore"; name: string }
  | ({ type: "versions" } & VersionsCmd)
  | { type: "popover"; popover: PopoverState | null }
  /** turn Mechanical CAD on or off for the signed-in person (PUT /api/me/cad); the store's `me` follows (shared/cad.ts) */
  | { type: "setCad"; on: boolean }
  /** the right-click menu: run a row (then it closes), brighten a row's item, or just close */
  | { type: "contextMenu"; run?: number; hover?: string | null }
  | { type: "toastDone"; id: number }
  /** the toolbar's Current variant combo (onVariantSelected): a variant name, "< Default >", or the schematic's
   *  "Add New Design Variant..." entry */
  | { type: "setVariant"; name: string };

export interface CollabAppApi {
  getState(): AppState;
  subscribe(fn: (state: AppState) => void): () => void;
  dispatch(action: AppAction): void;
  /** Imperative island: draws the Properties panel (props.js) into `el` for the current selection. */
  renderProps(el: HTMLElement): void;
  /** How many items are selected right now (the app's selection plus the tool module's own): menus grey out on 0. */
  selectionCount?(): number;
  /** What the actions' enable and check conditions read (domains/pcb/tables.ts conditionWhy). */
  actionState?(): import("../domains/pcb/tables").ActionState;
}

declare global {
  interface Window { CollabApp?: CollabAppApi }
}

// ---------------------------------------------------------------- React binding
const EMPTY: AppState = {
  view: "home", me: null, project: null, role: null, canJoin: false, viewOnly: true, canComment: false, guest: false, can: null,
  connection: { status: "offline", text: "offline", edits: 0 },
  viewport: { zoom: 1, cursor: [0, 0], origin: [0, 0], polar: false, units: "mm", lastImperial: "mil", kzoom: 1, gridOn: true, gridPitch: 1.27, gridChoices: [], snapOn: true,
    crosshair: "small", selMode: "rect", lineMode: null, dragMode: null, renderOpts: {}, activeLayer: "" },
  document: { editor: null, docType: null, docId: null, doc: null, docs: [], rootDocId: null, sheets: [], layers: [], hiddenLayers: [], copperLayers: [], items: [], hasDoc: false, notice: null, version: 0 },
  selection: { ids: [], primary: null, field: null, version: 0 },
  peers: { list: [], follow: null }, comments: [], history: { groups: [], loading: false, error: null },
  versions: { loading: false, error: null, busy: false, list: [], runs: [], docs: [], branches: [], main: null, parentId: null, branchName: null, view: null, dialog: null },
  tool: { current: "select", appTools: [], moduleTools: [], moduleActions: [], handled: [] },
  toggles: {}, groupCurrent: {}, filter: {}, panes: {}, undo: { undo: 0, redo: 0 }, status: { message: "", mode: "", constraint: "" }, msgPanel: { items: [] }, toast: null, popover: null, contextMenu: null,
  routing: { trackLabels: [], trackIndex: 0, viaLabels: [], viaIndex: 0, viaStacks: [], viaStackIndex: 0, layers: [], layerPair: ["F.Cu", "B.Cu"] },
};

function app(): CollabAppApi | undefined { return window.CollabApp; }
function subscribe(fn: () => void): () => void { const a = app(); return a ? a.subscribe(fn) : () => {}; }
function getState(): AppState { const a = app(); return a ? a.getState() : EMPTY; }
/** The state right now, for a read that needs no subscription of its own. */
export const appState = getState;

/** Select a slice of the app state; the component re-renders when the selected value changes (Object.is). */
export function useApp<T>(selector: (s: AppState) => T): T {
  return useSyncExternalStore(subscribe, () => selector(getState()), () => selector(EMPTY));
}
export function dispatch(action: AppAction): void { const a = app(); if (a) a.dispatch(action); }
export function anchorOf(el: Element | null | undefined): Anchor | null {
  if (!el) return null;
  const r = el.getBoundingClientRect();
  return { left: r.left, top: r.top, right: r.right, bottom: r.bottom };
}
