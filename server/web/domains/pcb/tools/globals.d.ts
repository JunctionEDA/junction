// tools/globals.d.ts — the global object as the classic tool scripts built from web/domains/pcb/tools/<name>/ see it
// (static/kicad-dialogs.js, props.js, ...): window in the browser, globalThis under node.  The scripts
// talk to each other and to the chrome only through these globals; web/domains/pcb/globals.d.ts holds the chrome's
// (consumer-side) view of the same objects.

/** kicad-canvas.js as the tool scripts use it: the chrome's contract plus the helpers it does not name. */
interface ToolsCanvasApi extends KiCadCanvasApi {
  buildGeom(doc: KDoc, item: KItem): void;
  strokeLine(text: string, italic?: boolean): { strokes: number[][]; advance: number };
  strokeOrigin(width: number, h: string, v: string, penX: number, penY: number): [number, number];
  geomHit(g: KGeom, x: number, y: number, tol: number): boolean;
  /** show_hidden_fields as last drawn: a hidden net label is pickable only while it shows (canvas/hit.ts) */
  hitPrefs: { hiddenLabels: boolean };
  /** Deep copy of a node that keeps the reader's record of which atoms were quoted (JSON would drop it). */
  cloneNode<T>(node: T): T;
  /** KiCad's symbol transform [x1, y1, x2, y2] for (at … rot) + (mirror …) (web/domains/pcb/canvas/geom-sch.ts) */
  symbolTransform(rot: number, mirror: string): number[];
  /** A node's text effects (web/domains/pcb/canvas/sexpr.ts). */
  effectsOf(node: SNode): { size: number; sizeX: number; thick: number; hide: boolean; just: string[]; mirror: boolean; bold: boolean; italic: boolean; face?: string };
  /** The circle arc through three points; null when they are collinear. */
  arcFrom3(p0: readonly number[], pm: readonly number[], p1: readonly number[]): { x: number; y: number; r: number; a0: number; a1: number; anticlockwise: boolean } | null;
  /** A cubic bezier flattened into points. */
  bezierPts(p: number[][], segs?: number): number[][];
  /** Stroke-font text width (mm). */
  textWidth(text: string, size: number, thick: number): number;
  /** SCH_CONNECTION::ConfigureFromLabel of a bus label (web/domains/pcb/canvas/busname.ts): its net members, aliases expanded. */
  /** LIB_SYMBOL::GetUnitDisplayNames: the (unit_name …) of each unit (web/domains/pcb/canvas/geom-sch.ts). */
  unitDisplayNames(lib: SNode | null | undefined): Map<number, string>;
  /** LIB_SYMBOL::LetterSubReference( unit, first ): A..Z, then AA.. */
  letterSubReference(unit: number, initial: number): string;
  busConnection(label: string, aliases?: Map<string, string[]> | Record<string, string[]> | null): { type: "vector" | "group"; prefix: string; members: { local: string; full: string; vectorIndex: number; nested: boolean }[]; aliases: { name: string; members: string[] }[] } | null;
}

/** window.CollabTools as the tool scripts fill it: one entry per script. */
interface ToolsCollab {
  props?: import("./props/index").PropsApi;
  sch?: SchToolModule;
  pcb?: PcbToolModule;
}

interface ToolsRoot {
  KiCadCanvas: ToolsCanvasApi;
  CollabTools: ToolsCollab;
  KDialogs: import("./kicad-dialogs/index").KDialogsModule & {
    /** a yes / no question as a KiCad dialog, where the chrome provides one */
    confirm?(title: string, text: string): Promise<boolean>;
  };
  /** web/domains/pcb/editor/library.ts: the Choose Symbol dialogs the place tools hand over to, and its after-placement hook. */
  KiCadLibrary?: { toolChooser?(ctx: ToolCtx, which: "place" | "power"): boolean; afterPlace?(ctx: ToolCtx, item: KItem | null, which?: string): void; chooseAndPlace?(kind: "symbol" | "footprint", opts?: Record<string, unknown>): unknown };
  /** web/domains/pcb/editor: the editor state; the tools ask its Selection Filter whether an item may be picked, and the board
   *  tools read the live editor state (the former app.js script-scope lets) through it. */
  CollabEditor?: {
    pickAllowed?(item: KItem): boolean;
    /** SCH_PIN::HitTest with no slop (m_PinSymbolSize / 4): a pin the Selection Filter takes is exactly under mm. */
    pinExactAt?(mm: [number, number]): boolean;
    /** dialogs/sync-units.ts toggleAttribute: SetAttribute over the items and the other units of multi-unit parts. */
    toggleAttribute?(ctx: unknown, items: KItem[], isOn: (node: SNode) => boolean, set: (node: SNode, on: boolean) => SNode): boolean;
    /** dialogs/sync-units.ts selectUnit: SCH_EDIT_FRAME::SelectUnit over the hierarchy (the "Unit Already Placed" question);
     *  `write`: the symbol is being placed (edit flags set), so its new node goes there and only a swapped holder is committed. */
    selectUnit?(ctx: unknown, item: KItem, unit: number, write?: (node: SNode) => void): boolean;
    tool?: string; DOC_TYPE?: string; kdoc?: KDoc | null; zoom?: number; selected?: { id: string; x: number; y: number; rot?: number } | null;
    selection?: Set<string> | null; hiddenLayers?: Set<string> | null; overrideLocks?: boolean; units?: string;
    /** the editor's own footprint drag (a group drag carries every footprint) */
    drag?: { moved?: boolean; group?: { fp: { id: string } }[] | null; fp?: { id: string } | null } | null;
    /** editor/crossprobe.ts: a net highlighted (or cleared, no names) by the user goes to the other editor */
    hooks?: { netHighlighted?(names: string[]): void; showPane?(name: string, show?: boolean): void };
    /** editor/hotkeys.ts: run one KiCad action by id, as its menu entry does (ACTIONS::zoomFitSelection …). */
    hotkeys?: { runKicadAction?(id: string): boolean };
    /** canvas RenderOpts: the board renderer's settings (the constraint shadow sets go here). */
    renderOpts?: Record<string, unknown>;
  };
  /** web/domains/pcb/editor: the chrome's store (the board tools read the view and whether a context menu is up). */
  CollabApp?: { getState(): { view?: string; contextMenu?: unknown } };
  /** web/domains/pcb/editor/tablecells.ts: the table cell editing; the schematic Draw Table hands its new table to the dialog. */
  CollabTableCells?: { newSchTableDialog?(ctx: ToolCtx, node: SNode, done: (node: SNode | null) => void): boolean };
  /** web/domains/pcb/router (static/dist/autoroute.js): the autorouter and placer dialogs. */
  PcbAutoRouter?: { open?(ctx: ToolCtx): boolean; openPlace?(ctx: ToolCtx): boolean; openSketchRoute?(ctx: ToolCtx, o: { bus?: boolean }): boolean; openSketchPlace?(ctx: ToolCtx): boolean; openActiveRoute?(ctx: ToolCtx, o: { guide?: boolean }): boolean; openActiveRouteSettings?(ctx: ToolCtx): boolean; openRouteMultiple?(ctx: ToolCtx): boolean };
  /** web/domains/pcb/editor/pcbdialogs: the zone filler. */
  PcbZoneFill?: { fillAll(ctx: ToolCtx): boolean; fillSelected(ctx: ToolCtx): boolean };
  /** pcb-tools.js' geometry and node builders, for the node tests. */
  PcbTools?: unknown;
  localStorage?: Storage;
  dispatchEvent?(ev: Event): boolean;
}
