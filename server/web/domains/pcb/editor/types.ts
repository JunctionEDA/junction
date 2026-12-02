// editor/types.ts — shapes the editor modules share: the presence protocol (ws.rs / the desktop's
// collab tools), as this client sends it and reads it back from peers.  Type-only: no runtime code.

/** One peer's presence state; coordinates are internal units (nm). */
export interface PresenceState {
  /** ours: the viewer's pinned rulers, [ax, ay, bx, by] in nm (pinned-rulers.ts) */
  rulers?: number[][];
  /** ours: the open sheet and board tabs (open-tabs.ts), "sheet:<name>" / "board:<name>" */
  tabs?: string[];
  /** ours: the symbol pins selected on their own (SCH_PIN_T), [symbol id, pin number], for get_selection */
  pins?: string[][];
  cursor?: number[];
  /** ours: the viewer's board view turn (View > Rotate View), degrees counter-clockwise; absent when not turned */
  turn?: number;
  /** [x, y, w, h] of what the peer is looking at */
  viewport?: number[];
  /** the sender's round trip to the server, ms: for diagnostics */
  rtt?: number;
  /** the sender's clock (performance.now(), ms) when it sent this: receivers replay the pointer at the pace it moved */
  ts?: number;
  /** in-flight wire segments: x1, y1, x2, y2, width */
  ghost?: number[][];
  selection?: string[];
  selectionParts?: string[];
  highlight?: string[];
  highlightNets?: string[];
  /** BOX2I(origin, size) per selected id */
  boxes?: number[][];
  /** each selected item's anchor, paired with `selection` */
  at?: (number[] | null)[];
  sheetFile?: string;
  presenting?: boolean;
  /** a schematic drag's stretched wires: uuid, x1, y1, x2, y2, width, layer */
  dragLines?: [string, number, number, number, number, number?, string?][];
  dragAdded?: string[];
  /** an assistant pointing at its selection (MCP highlight): what it says about it, and when the mark goes (epoch ms) */
  ai?: { note?: string; what?: string; until?: number };
  /** cursor chat: what the peer is typing (or just said) beside their pointer (chat.ts) */
  say?: string;
  /** what they are doing ("Routing", "Running checks"), shown beside their name (presence-activity.ts) */
  activity?: string;
  /** their tab is in the background */
  away?: boolean;
  /** how long the tab has been in the background, ms (peer-groups.ts drops long-gone tabs) */
  awayMs?: number;
  /** the property field they are typing in */
  editing?: { id: string; field: string };
}

export interface PeerUser { name?: string; login?: string; color?: string;
  /** the account (0 for a guest) and the kind of client ("web", "mcp" for an assistant, else a desktop editor): one person's tabs and apps group by it (peer-groups.ts) */ userId?: number; client?: string }

/** An entry of the presence map (E.peerState), keyed by client id. */
export interface PeerEntry { user?: PeerUser | null; state?: PresenceState | null }

/** Items a peer is dragging, drawn translucent where the peer holds them (drawCanvas). */
export interface PeerGhost { ids: Set<string>; dx: number; dy: number; hideOnly?: boolean }

/** A symbol / footprint as the editor lists it (E.items): positions in internal units. */
export type { ItemSummary } from "../../../shared/store";
/** A hierarchical sheet on the open schematic (E.sheets): positions and size in internal units. */
export type SheetEntry = import("../../../shared/store").SheetSummary & { page?: string };

/** A box / lasso selection in progress (E.boxSel). */
export interface BoxSel { start: number[]; cur: number[]; startClient: number[]; lasso?: boolean; pts: number[][]; add?: boolean; mode?: string;
  /** a schematic lasso after the button came up: clicks add points until a double click finishes it */ live?: boolean;
  /** a board lasso after its first drag: it stays open, taking corners by clicks, until a double-click closes it (SelectPolyArea) */ open?: boolean;
  /** a Ctrl press with m_CtrlClickHighlight: released without a drag it highlights the net under the press */ clickHighlight?: boolean;
  /** the Footprint Editor's press on nothing with edit points picked: a click drops the picks only, a box drag clears the selection first */ pickDrop?: import("./press-gestures").PickDropPress | null;
  /** block anchor editing was offered this drag already (pcb-tools/block-drag.ts AreaPickStarts) */ blockAsked?: boolean;
  /** a press with a modifier: released without a drag it runs selectPoint with that mode (index.ts modifierClick) */ modClick?: { mode: "add" | "toggle" | "remove"; ev: { shiftKey: boolean; ctrlKey: boolean; metaKey: boolean; altKey?: boolean; clientX: number; clientY: number; button: number; pointerId: number; pointerType: string } } }

/** One step on the undo / redo lists (tools.ts): what was applied and how to take it back. */
export interface UndoEntry {
  label: string; changes: KChange[]; inverse: KChange[];
  /** a tentative step's redo list, kept aside until it is placed or cancelled */
  heldRedo?: UndoEntry[];
  /** one commit over several sheets: the other sheets' undo / redo */
  undoOthers?(): void; redoOthers?(): void;
  /** the other documents one atomic commit wrote (an op_multi): undone and redone with this one in one op_multi again */
  others?: OtherDocChanges[];
}
/** One other document's part of an atomic commit over several documents (net.ts sendOp, the server's op_multi). */
export interface OtherDocChanges { docId: string; changes: KChange[]; inverse: KChange[]; path?: string }

/** A change commit's options (tools.ts commitChanges). */
/** newSheet: the commit adds a sheet whose file joined the project (Draw Sheet / Import Sheet Copy). */
/** others: what the same commit writes into other documents of the project, journalled with it in one transaction. */
export interface CommitOpts { amend?: boolean; discard?: boolean; tentative?: boolean; newSheet?: boolean; /** Cut: the sheets' files stay (editor/sheet-prune.ts) */ cut?: boolean; others?: OtherDocChanges[]; /** applied and sent with no undo step (a setting KiCad does not undo) */ noUndo?: boolean }

/** An op of ours the server has not acknowledged yet (E.pendingOps, keyed by clientOpId). */
/** `also`: an op_multi's parts on other documents, sent again with it on a replay. */
export interface PendingOp { docId: string | null; changes: KChange[]; also?: { docId: string; changes: KChange[] }[] }

/** A server `error` frame (ws.rs): its code, and for a refused op the op's id and our role. */
export interface ServerError { code?: string; clientOpId?: string; role?: string; docId?: string }

/** A change as it travels (net.ts / doc.ts applyChanges): an item change, or a document-level one (Page Settings). */
export type WireChange = KChange & { docProps?: { paper?: unknown; titleBlock?: unknown; pageNumber?: unknown }; itemSexpr?: string };

/** One plot colour of the desktop-pushed SVG render (E.layers, keyed by the colour's hex). */
export interface SvgLayer { name: string; nodes: (HTMLElement | SVGElement)[]; visible: boolean }

/** What a menu entry or button hands its action: the clicked control, or its rectangle. */
export type ActionAnchor = Element | import("../../../shared/store").Anchor | null | undefined;
/** A chrome action handler (actions.ts HANDLERS): the chrome passes the clicked control's rectangle; hotkeys pass nothing. */
export type ActionHandler = (anchor?: import("../../../shared/store").Anchor | null) => unknown;
