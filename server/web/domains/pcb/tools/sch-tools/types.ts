// sch-tools/types.ts — the shapes the schematic tools work with: points and boxes in mm, the editor
// context app.js hands every hook (its toolCtx() seam, plus the optional extras some callers add), and
// the module state S with the in-flight operations it holds.
import type { OtherDoc, SheetReader } from "./sheet-instances";

/** A point in mm, [x, y] (a copy of a node's (at x y rot) may carry the angle as a third entry). */
export type Pt = number[];
/** A box in mm, [x0, y0, x1, y1]. */
export type Box = number[];
/** One atom or child list of an s-expression node. */
export type SAtom = SNode[number];
/** A node a builder makes: the keyword, then atoms and child lists. */
export type NodeOrNull = SNode | null;

/** A project document as the chrome lists it (ctx.docs). */
export interface SchDocEntry { docId: string; path: string; docType: string; [k: string]: unknown }

/** The clipboard bridge app.js may hand over: the system clipboard, read sync or async. */
export interface SchClipboard { set?(text: string, ids?: string[]): void; get?(): string | null | undefined; read?(): Promise<string | null | undefined> | null | undefined; /** the picture the last read found (no text beside it) */ image?(): Promise<Uint8Array | null> }

/** An ERC finding (app.js renders the markers). */
export interface ErcMarker { x: number; y: number; severity: string; text: string; ids: string[]; code: string; [k: string]: unknown }

/** The net-highlight engine the chrome registers (web/domains/pcb/editor/schnets.ts). */
export interface NetHighlighter {
  highlightPick(ctx: SchCtx, pick: unknown): void;
  clear(ctx: SchCtx): void;
  active(): boolean;
  docChanged(ctx: SchCtx, sameDoc: boolean): void;
  wireDriverName?(wireId: string): string;
  labelDefaults?(): { textSize: number; intersheetRefsShow: boolean };
  /** the project's bus aliases (.kicad_pro schematic.bus_aliases): name -> member texts */
  busAliases?(): Record<string, string[]> | null;
  /** Next / Previous Net Item through the Net Navigator's tree (SelectNextPrevNetNavigatorItem); false when it cannot step */
  stepNetItem?(ctx: SchCtx, dir: number): boolean;
}

/** The context app.js hands every hook: its toolCtx(), with a document loaded, plus what some callers add. */
export interface SchCtx extends ToolCtx {
  doc: KDoc;
  /** grid snap of a point (any [x, y] the tools hold) */
  snap(mm: Pt): [number, number];
  /** the document's movable items (K.movableItems) */
  items: { id: string }[];
  docs: SchDocEntry[];
  project: { projectId?: string; name?: string } | null;
  api(path: string, opts?: RequestInit): Promise<Record<string, unknown>>;
  setSelection?(ids: Iterable<string>): void;
  clipboard?: SchClipboard;
  setMarkers?(markers: ErcMarker[]): void;
  /** Sheetfile (or docId / path) -> parsed doc or its text, for ERC and sheet pins. */
  sheetDocs?: Map<string, KDoc | string> | Record<string, KDoc | string>;
  parentSheetPins?: unknown;
  /** the sub-sheet document a sheet symbol names, read from the project (the editor caches it in sheetDocs) */
  loadSheetDoc?(sheet: KItem): Promise<KDoc | null>;
  /**
   * SCH_MOVE_TOOL::moveSelectionToSheet's other half: the sub-sheet a sheet symbol names is read, `build` returns the
   * changes that add the dropped items to it, and they are submitted to that document as part of the undo step the
   * open sheet's commit just pushed.
   */
  dropIntoSheet?(sheet: KItem, label: string, build: (sub: KDoc) => KChange[]): void;
  /** A project schematic named by a Sheetfile relative to the project path `from`, read as it is now (sheet-instances.ts). */
  readSheetFile?: SheetReader;
  /** the hierarchy the editor knows: every sheet path by files, the sheets read so far, every path's KIID path and file */
  sheetHierarchy?(): { paths: string[][]; docs: Map<string, KDoc>; instances?: { file: string; path: string }[] } | null;
  /**
   * One commit over this sheet and other files of the project (the server's op_multi): `build` reads what it needs and
   * returns this sheet's changes and the other files'; nothing is committed when it returns null, and an Error it throws
   * is shown.
   */
  commitWithSheets?(label: string, build: (read: SheetReader) => Promise<{ here: KChange[]; others: OtherDoc[] } | null>): void;
  pageNumber?: number;
  docPath?: string;
  cursor?: Pt;
  warpCursor?(p: Pt): void;
}

/** One end of a net line that follows a drag: the line, which point, and its points before the drag. */
export interface LineEnd { item: KItem; index: number; orig: Pt[] }
/** An item riding on a dragged line (label, junction, entry, no-connect) and its position before the drag. */
export interface Rider { item: KItem; orig: Pt; node0?: SNode; base?: SNode }
/** A connection point of the moved items: the line ends it stretches, the stub wire it grows, the no-connects it carries. */
export interface Anchor { p: Pt; ends: LineEnd[]; stub: { from: Pt; kind: string; split?: KItem } | null; followers: Rider[] }
/** A wire cut by Break / Slice: the part that keeps the start, the copy that runs on, and the cut point. */
export interface BreakCut { head: KItem; tail: KItem; p: Pt }
/** A Break / Slice in flight: the items it split on this client only, until the click that commits. */
export interface BreakJob { mode: string; label: string; orig: Map<string, SNode | null>; local: Set<string>; clicks: number }
/** S.drag: a connected drag (or move) of one item or a multi-selection. */
/**
 * A line selected by one end (SCH_MOVE_TOOL): that end moves; `attach` is what holds its other end (the
 * m_lineConnectionCache orthoLineDrag reads): the lines ending there, a junction, a pin or anything else.
 */
export interface PartialLine { item: KItem; index: number; orig: Pt[] }
/** One entry of m_lineConnectionCache: a line, a junction, a label on the line, or anything else attached (all unset). */
export interface OrthoConn { line?: OrthoLine; junction?: boolean; label?: KItem }
/**
 * A line of the drag simulation (SCH_MOVE_TOOL::orthoLineDrag): a document line (`item`, `orig` its points before the
 * drag) or one the drag created (`isNew`).  `sel` is the end that follows the drag (STARTPOINT 0 / ENDPOINT 1, -1 none),
 * `stored` the vector StoreAngle kept, `cache` its m_lineConnectionCache entry (null: no entry), `off` how far the
 * selected end has gone from `p0`, `target` where the drag wants it for a total offset.
 */
export interface OrthoLine {
  item: KItem | null; kind: string; pts: Pt[]; orig: Pt[] | null; sel: number; isNew: boolean; stored: Pt;
  cache: OrthoConn[] | null; cache0: OrthoConn[] | null; dead?: boolean; p0: Pt; off: Pt; target?: (dx: number, dy: number) => Pt;
}
/** SPECIAL_CASE_LABEL_INFO: a label kept on the line a drag stretches. */
export interface OrthoLabel { item: KItem; orig: Pt; pos: Pt; line: OrthoLine; line0: OrthoLine; ls: Pt; le: Pt; track: boolean; owner: OrthoLine }
/** The state orthoLineDrag keeps between mouse events (the moves are incremental and path dependent). */
export interface OrthoSim { src: Anchor[]; lines: OrthoLine[]; drag: OrthoLine[]; labels: OrthoLabel[]; byId: Map<string, OrthoLine>; at: Pt; map?: (p: Pt) => Pt; grid: number; /** lineGrid.y (grid is its x) */ gridY?: number }
export interface SchDrag {
  /** orig: the node before the drag; base: orig turned / mirrored by R / X / Y pressed during the drag (handleMoveToolActions) */
  items: { item: KItem; kind: string; orig: SNode; base?: SNode }[];
  item: KItem; kind: string; orig: SNode | null;
  anchor0: Pt; grab: Pt; last: Pt; applied: Pt; moved: boolean; byPointer: boolean;
  riders: Rider[]; anchors: Anchor[]; preview: { kind: string; pts: Pt[] }[];
  /** "free" for a break's stretch */
  mode?: string;
  brk?: BreakJob;
  restoreMode?: string;
  /** SCH_DRAG_NET_COLLISION_MONITOR's state for this move */
  collision?: import("./collision").NetCollision | null;
  /** "undo" when Ctrl+Z ended it */
  cancel?: string;
  /** a paste / duplicate in flight: the ids of the items that only exist on this client */
  local?: Set<string>;
  pasted?: boolean; libs?: string[]; label?: string;
  /** a paste in flight's caller: told whether it was placed (a placed design block's repeated placement) */
  after?: (placed: boolean) => void;
  /** a paste with sheets: the other files' part of its commit (clipboard.ts pastedSheetSync), awaited before it commits */
  othersFor?: Promise<OtherDoc[]> | null;
  /** a Duplicate of a hover selection: the placed copy is not left selected */
  hover?: boolean;
  /** the lines selected by one end only: SCH_MOVE_TOOL moves that end alone (index into the point list) */
  ends?: PartialLine[];
  /** the turns and mirrors taken during the drag, as one point map about the drag's reference point (pre-drag frame) */
  mapPt?: (p: Pt) => Pt;
  /** the moved items' connection points before the first turn (the cleanup looks there too) */
  touched0?: Pt[];
  /** the arrow keys' axis lock (tools/axis-lock.ts) */
  axis?: import("../axis-lock").AxisLockState;
  /** the orthoLineDrag state of the stretched lines, built on the first move */
  sim?: OrthoSim | null;
  /** the connectable grid pitch (mm): how far before the moved end a bend is put */
  grid?: number;
  /** GetGridSize().y of that grid (grid is its x) */
  gridY?: number;
  /** the unselected labels lying on a line the drag stretches (m_specialCaseLabels) */
  onLine?: { item: KItem; orig: Pt; line: KItem }[];
  /** the junctions the move made redundant (recordRedundantJunctions): hidden while it lasts, migrated at the end */
  hiddenJunctions?: { item: KItem; line: KItem; index: number }[];
  /** MOVE mode: the sheet the selection would be dropped into (findTargetSheet) */
  hoverSheet?: KItem | null;
  /** whether Ctrl was down at the last pointer move (a graphics-only selection drops into a sheet only with Ctrl) */
  lastCtrl?: boolean;
  /** Ctrl was down when the paste began: the grid stays on until it is released (SCH_MOVE_TOOL's gridSnapDisabled rule) */
  ctrlAtStart?: boolean;
  /** the smart guides of the last frame (tools/smart-guides.ts) and their index of the items around */
  smart?: import("../smart-guides").SmartGuideResult | null;
  smartIdx?: unknown;
}
/** S.wire: the wire / bus / line being drawn. */
export interface SchWire { kind: string; segs: Pt[][]; cur: Pt; quitOnDraw: boolean; stroke: SNode | null }
/** S.carry: an item riding on the cursor until a click places it. */
export interface SchCarry { kind: string; node: SNode; item: KItem | null; pos: Pt | null; size?: Pt;
  /** a global / hierarchical label's auto-rotation as its Properties dialog set it while it rode the cursor (else the remembered one) */
  autoRotate?: boolean }
/** S.draw: a graphic shape being drawn (pts are the fixed clicks, cur the cursor); await while a dialog is up. */
export interface SchDraw {
  shape: string; pts: Pt[]; cur: Pt; await?: boolean;
  /** a sheet started by a pointer press: where (client px), so a release after a drag ends it (startedWithDrag) */
  press?: Pt | null;
  /** an arc: its ARC_GEOM_MANAGER, whether the first click happened, whether its start came from a tangent seed, the last click (nm) */
  arc?: import("../arc-geom").ArcGeom; started?: boolean; chainSeeded?: boolean; clickSeeded?: boolean; lastClick?: Pt;
}
/** The editable points of an item (point editor) and the segments between them. */
export interface EditPoints { pts: Pt[]; lines: number[][]; guides: number[][]; circles?: number[] }
/** An item that follows a point edit: a connected line end, a label or a no-connect on the edited point. */
export interface EditFollower { item: KItem; orig: SNode; end?: number; at?: Pt; index?: number }
/** S.pedit: a point-editor drag in flight. */
export interface PointEdit { item: KItem; ep: EditPoints; idx: number; orig: SNode; followers: EditFollower[]; start: Pt; moved: boolean; last: Pt;
  /** the cursor itself (not snapped) at the last move: the arc's mid handle follows it */
  raw?: Pt;
  /** a reference image's transform origin offset when the edit began (REFERENCE_IMAGE::m_transformOriginOffset) */
  imgOrigin0?: Pt;
  /** the image's unrotated size (mm) when the edit began */
  imgSize0?: Pt }
/** S.sheetJob: a sheet file being created on the server. */
export interface SheetJob { doc: KDoc; promise: Promise<KItem | null> | null }
/** A sheet pin from a hierarchical label riding the sheet's edge (SCH_DRAWING_TOOLS::TwoClickPlace, isSheetPin). */
export interface SheetPinPlace { sheetId: string; name: string; shape: string; node: SNode; item: KItem | null; p: Pt; side: string;
  /** SCH_MOVE_TOOL on a selected SCH_SHEET_PIN: the sheet as it was, the pin's index in it, whether a held button carries
   *  it (released = placed) and whether the wires on it follow (drag) */
  move?: { orig: SNode; index: number; byPointer: boolean; drag: boolean; at0: Pt } }
/** S.unfold: the label and entry a bus unfold placed while its wire is drawn. */
export interface UnfoldJob { labelId: string; entryId: string; origin: Pt; placed: boolean }
/** An item placed last, for Insert (repeat). */
export interface Placed { kind: string; node: SNode }

/** The module state: one in-progress operation at a time, plus a selection of our own. */
// a type alias rather than an interface: it is handed over as ToolModule.state, a Record<string, unknown>
export type SchState = {
  ctx: SchCtx | null; tool: string; wire: SchWire | null; carry: SchCarry | null; drag: SchDrag | null;
  /** a press on a wire, label, ...: a drag moves it, or draws a selection box when nothing was selected before (box) */
  pending: { item: KItem; mm: Pt; box?: boolean; client?: [number, number]; t?: number } | null; sel: string | null; hover: string | null;
  cursor: Pt | null; cursorClient: Pt | null; prompt: HTMLElement | null; picker: HTMLElement | null; dom: boolean;
  draw: SchDraw | null; highlight: Set<string> | null; sheetJob: SheetJob | null; imageWait: boolean;
  /** Place > Import Sheet "Place as sheet" (SCH_ACTIONS::drawSheetFromFile): the next drawn sheet's name and file */
  sheetPreset?: { name: string; file: string; armed?: boolean;
    /** drawSheetFromDesignBlock: the block's schematic for the new file, its fields (hidden user fields on the sheet),
     *  the group to put the sheet in (place as group) and the undo label */
    seed?: string; fields?: [string, string][]; group?: { name: string; libId: string } | null; label?: string;
    /** told whether a sheet was placed (repeated placement) */
    after?: (placed: boolean) => void } | null;
  pedit?: PointEdit | null;
  netHL?: NetHighlighter | null;
  dragMode: string; mouseDragMode: string; lineMode: string; posture: boolean;
  /** eeschema input.esc_clears_net_highlight (default on) */ escClearsNetHighlight?: boolean;
  autoStartWires: boolean; autoPress?: { mm: Pt; client: Pt; mods: { shiftKey?: boolean; ctrlKey?: boolean; altKey?: boolean; metaKey?: boolean } } | null; autoCursor?: string | null;
  /** the anchor the magnetic snap holds (EE_GRID_HELPER m_snapItem): kept until the cursor leaves its snap-out range */ snapItem?: Pt | null;
  dragEndedAt?: number; wireEndedAt?: number; forceFollow?: boolean; internalSwitch?: boolean; multi?: Set<string> | null; otherRefs?: Iterable<string> | null; /** the other sheets' annotated units (reference, library symbol, value, unit), so a unit can join a package another sheet holds */ otherUnits?: { ref: string; lib: string; value: string; unit: number }[] | null;
  showDangling?: boolean; docGen: number;
  /** the lines selected by one end only (STARTPOINT / ENDPOINT): id -> that end's index, 0 start, 1 end */
  selEnds?: Map<string, number> | null;
  /** each reference image's transform origin offset from its centre (mm): REFERENCE_IMAGE keeps it in memory only */
  imgOrigin?: Map<string, Pt>;
  /** the modifier keys of the last pointer move (Shift turns the magnetic snap and its indicator off) */
  mods?: Mods | null;
  /** the stage cursor the drag-collision WARNING cursor replaced */
  collisionCursor?: string | null;
  labelQueue?: SNode[] | null;
  /** COMMON_SETTINGS input.immediate_actions (on unless "First hotkey selects tool" is ticked); a tool being started by its hotkey */
  immediateActions?: boolean; viaHotkey?: boolean;
  /** Place Next Symbol Unit (placeOneOnly): the uuid of the carried symbol whose drop ends the Place Symbol tool */
  placeOne?: string | null;
  /** EESCHEMA_SETTINGS m_Drawing: new_power_symbols, default_sheet_border_color / default_sheet_background_color, default_line_thickness (mils) */
  /** m_Drawing.arc_edit_mode (ARC_EDIT_MODE): keep centre adjust radius / keep endpoints or start direction / keep centre and radius */
  arcEditMode?: "center" | "endpoints" | "radius";
  newPowerSymbols?: "default" | "global" | "local"; sheetBorder?: string; sheetBackground?: string; defaultLineThickness?: number;
  /** TOOLS_HOLDER::GetMoveWarpsCursor (Preferences > Common > Warp mouse to anchor of moved object) */ moveWarpsCursor?: boolean;
  /** Place Sheet Pins: the sheet the tool works on (the selected one, else the first clicked) and the pin on the cursor */
  pinSheet?: string | null; pinPlace?: SheetPinPlace | null;
  lastLabelShape?: string; lastFlagShape?: string; lastAutoRotate?: boolean; autoRotateIds?: Set<string>;
  lastTextH?: string; lastTextV?: string; lastTextBold?: boolean; lastTextItalic?: boolean; lastTextVertical?: boolean; lastTextSpin?: number;
  // commands
  markers: ErcMarker[]; markersDoc: KDoc | null; lastPlaced: Placed[] | null; repeatOffset: Pt; repeatIncrement: number;
  annotateAuto: boolean;
  /** the project's annotation settings (SCHEMATIC_SETTINGS): annotate_start_num, annotation.method (0 first free, 1 sheet x 100, 2 sheet x 1000), annotation.sort_order (1: by Y) */
  annotation?: { startNum: number; method: number; sortY: boolean } | null;
  /** the page numbers of every sheet instance of the hierarchy, from the editor (null: not known) */
  hierarchyPages?: (() => string[] | null) | null;
  /** the project's REFDES_TRACKER (reuse_designators, used_designators) */
  refTracker?: { reuse: boolean; used: Set<string> } | null;
  autoplace?: { enable: boolean; justify: boolean; align: boolean }; unfold: UnfoldJob | null; docRef: KDoc | null;
  /** busUnfoldPersistentSettings.label_spin_style: the rotation (0 / 90 / 180 / 270) the next bus unfold's label gets */
  unfoldSpin?: number;
};

/** The modifier keys of a pointer or key event (a synthetic one may carry only some). */
export interface Mods { shiftKey?: boolean; ctrlKey?: boolean; altKey?: boolean; metaKey?: boolean }

/** The fields of a canvas geometry primitive the hit tests read (KGeom keeps them untyped). */
export interface SchGeom extends KGeom {
  x1: number; y1: number; x2: number; y2: number; pts: Pt[]; close?: boolean;
  x: number; y: number; r: number; w: number; h: number; a0: number; a1: number; anticlockwise?: boolean; noStroke?: boolean;
}

/** A line that is not in the document yet (a wire being drawn), for the junction analysis. */
export interface PreviewLine { kind: string; a: Pt; b: Pt }

/** What the tools read from a pointer event; a test (or a synthetic call) may hand over only some of it. */
export type PtrEvent = Partial<Pick<PointerEvent, "clientX" | "clientY" | "button" | "buttons" | "detail" | "pointerId" | "timeStamp" | "shiftKey" | "ctrlKey" | "altKey" | "metaKey">>;

/** The canvas geometry primitives the overlay repaints (KGeom keeps their fields untyped), by kind. */
interface PaintBase { w?: number; wd?: number; color: string; fill?: string; layer: string }
export type PaintGeom =
  | PaintBase & { t: "line"; x1: number; y1: number; x2: number; y2: number }
  | PaintBase & { t: "poly"; pts: Pt[]; close?: boolean }
  | PaintBase & { t: "circle"; x: number; y: number; r: number }
  | PaintBase & { t: "arc"; x: number; y: number; r: number; a0: number; a1: number; anticlockwise?: boolean }
  | PaintBase & { t: "rect"; x: number; y: number; w: number; h: number }
  | PaintBase & { t: "text"; x: number; y: number; rot?: number; size: number; h: CanvasTextAlign; v: string; text: string };
