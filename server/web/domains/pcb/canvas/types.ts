// kicad-canvas — the shapes the canvas modules share: points and boxes in mm, the text effects of a node,
// the geometry primitives buildGeom produces and the painters draw, and the document / item records.
// Type-only: nothing here exists at run time.

/** A point in mm, [x, y] (a copy of a node's (at x y rot) may carry the angle as a third entry). */
export type Pt = number[];
/** A box in mm, [x0, y0, x1, y1]. */
export type Box = number[];
/** One atom or child list of an s-expression node. */
export type SAtom = SNode[number];

/** (effects (font (size h w) (thickness t) bold italic (face …)) (justify …) hide) as effectsOf reads it. */
export interface TextEffects {
  size: number; sizeX: number; thick: number; hide: boolean; just: string[]; mirror: boolean; bold: boolean; italic: boolean;
  /** an outline (TrueType) font by name */
  face?: string;
  /** (effects (font (color r g b a))): EDA_TEXT::GetTextColor as css, absent when COLOR4D::UNSPECIFIED (alpha 0) */
  color?: string;
  /** (effects (font (line_spacing n))): EDA_TEXT::GetLineSpacing, absent when 1 */
  lineSpacing?: number;
}

/** A centre / radius / start and end angle arc through three points (arcFrom3). */
export interface Arc3 { x: number; y: number; r: number; a0: number; a1: number; anticlockwise: boolean }

/** strokeOf: the width, colour and dash of a (stroke …). */
export interface StrokeInfo { w: number; color: string | null; dash: boolean; type: string | null }

/** fillOf: none | outline | background | color | solid, and the colour of a (fill (color …)). */
export interface FillInfo { type: string; color: string | null }

/** boxOf: an axis-aligned box and its angle. */
export interface BoxRot { x0: number; y0: number; x1: number; y1: number; rot: number }

// ---------------------------------------------------------------- geometry
// One primitive of an item's geometry (item.geom): what buildGeom produces and render / hit / export read.
// The shape fields depend on `t`; the flags in GeomFlags say what the primitive belongs to (a track, a
// pad, a zone fill …) and how it is painted.  Type aliases, not interfaces, so a primitive still fits the
// chrome's loose KGeom view (globals.d.ts).

/** The flags and paint attributes any primitive may carry. */
export type GeomFlags = {
  layer: string;
  /** stroke width (line, poly, circle, arc), pen width (text) or width (rect, pad, image) */
  w: number;
  z?: number;
  color?: string | null;
  fill?: string | null;
  noStroke?: boolean;
  /** a filled sector (arcs: the via hole halves); read off circles too */
  pie?: boolean;
  /** a pie half of a via hole: the copper layer whose colour it shows (the painter maps it through the live theme) */
  holeLayer?: string;
  cap?: string;
  dash?: boolean; dashType?: string;
  /** opacity the painters multiply in */
  alpha?: number;
  net?: number;
  track?: boolean; via?: boolean; hole?: boolean; npth?: boolean; point?: boolean;
  /** a via's ring: its size, type, layer pair, and whether it carries the net label; a via hole's plating ring (circles only) */
  viaSize?: number; viaType?: string; viaLayers?: string[]; viaLabel?: boolean; wallR?: number; wallColor?: string;
  /** a via's solder mask opening; the copper layers a via's hole crosses */
  viaMask?: boolean; viaSpan?: string[];
  /** a via ring / pad copper shape on a layer its padstack drops where nothing connects (FlashLayer, remove_unused_layers) */
  unusedLayer?: boolean;
  /** a backdrill or post-machining indicator (dashed circle) */
  indicator?: boolean;
  /** a pad copper shape or hole: the pad is on a front / back layer (LAYER_FOOTPRINTS_FR / BK decide it) */
  padFront?: boolean; padBack?: boolean;
  /** a shape's solder mask opening (a copy on the mask layer), a PCB_SHAPE's geometry, a copper graphic segment with a net */
  maskCopy?: boolean; gfxShape?: boolean; netSeg?: boolean;
  /** a hatch line of a shape's hatched fill */
  hatchLine?: boolean;
  /** a footprint text whose raw text is ${REFERENCE} / ${VALUE} */
  varRole?: string;
  /** a rule area's outline */
  ruleArea?: boolean; /** a track's solder mask opening */ trackMask?: boolean;
  /** a primitive of a footprint pad, its index among the footprint's pads, number, type and net name */
  pad?: boolean; padIndex?: number; padNumber?: string; padType?: string; netName?: string;
  /** a board graphic that also opens the solder mask, and its margin (plotting) */
  maskLayer?: string; maskMargin?: number;
  /** a label that is not selectable geometry and stays out of the item's box (pad numbers / net names) */
  noBox?: boolean;
  /** a pad label, and which one: the net name or the number */
  padText?: boolean; padNet?: boolean; padNum?: boolean;
  /** a pad label on LAYER_PAD_NETNAMES (several copper layers): NETNAMES_LAYER_ID_START's colour, never inverted */
  padPth?: boolean;
  /** pad labels: the two-line layout (number and net), whether the pad has both, whether its net label is the "x" / "*" mark */
  padPair?: boolean; padBoth?: boolean; padMark?: boolean;
  /** a pad label: the index of its pad among the footprint's pads */
  labelPad?: number;
  /** the points of a polygon (PolyGeom; optional on the others, which some readers probe for) */
  pts?: Pt[];
  zoneFill?: boolean; zoneOutline?: boolean; teardrop?: boolean; zoneUnfilled?: boolean; zoneClearance?: number; zoneHatch?: boolean;
  /** a field of a symbol / footprint, by name */
  field?: string;
  /** a hidden field kept for the showHiddenText option */
  hiddenText?: boolean;
  /** a hidden net label's own text / flag (effects hide): drawn in LAYER_HIDDEN under show_hidden_fields, else not at all */
  hiddenLabel?: boolean;
  /** a hidden schematic field: the colour it is drawn in when forced visible (EDA_ITEM::SetForceVisible, Find) */
  shownColor?: string;
  /** pcbnew group membership (render's group numbers) */
  group?: number[] | number;
  fp?: string;
  id?: string;
  /** a footprint graphic's primitive: the uuid of the fp_* child that drew it */
  fpChild?: string;
  /** painter caches on the record, rebuilt with the geometry: its Path2D, its box (render's per-geometry cull) */
  _p?: Path2D | null; _bb?: Box | null;
  /** the pin (number, or sheet pin name) a primitive of a symbol / sheet draws: a net highlight brightens single pins */
  pinNo?: string;
  /** a schematic's excluded-from-simulation marker (drawn under markSimExclusions) */
  simMarker?: boolean;
  /** schematic: the colour of the wide net class highlight pass under this wire / bus / bus entry (render.ts netStyled) */
  ncColor?: string | null;
  /** a PCB_DIMENSION_BASE's lines and text: the sketch graphics mode draws them as hairlines (PCB_PAINTER outline_mode) */
  dim?: boolean;
  /** hatch fill lines: no selection shadow of their own */
  noShadow?: boolean;
};

export type LineGeom = GeomFlags & { t: "line"; x1: number; y1: number; x2: number; y2: number };
/**
 * dashBreaks: the vertices where a dashed outline restarts its pattern (STROKE_PARAMS::Stroke strokes the SHAPE_SEGMENTs and
 * SHAPE_ARCs of EDA_SHAPE::MakeEffectiveShapes one by one); without it the pattern runs on across the vertices (a line chain).
 */
export type PolyGeom = GeomFlags & { t: "poly"; pts: Pt[]; close?: boolean; dashBreaks?: number[] };
export type RectGeom = GeomFlags & { t: "rect"; x: number; y: number; h: number; wd?: number; rot?: number };
export type CircleGeom = GeomFlags & { t: "circle"; x: number; y: number; r: number };
export type ArcGeom = GeomFlags & { t: "arc"; x: number; y: number; r: number; a0: number; a1: number; anticlockwise: boolean };
export type PadGeom = GeomFlags & { t: "pad"; x: number; y: number; h: number; rot: number; shape: string; rr: number;
  pts?: Pt[]; chamfer?: number; chamferCorners?: string[] };
export type TextGeom = GeomFlags & {
  t: "text"; x: number; y: number; text: string; bars?: [number, number][] | null; size: number; rot: number; h: string; v: string;
  sizeX?: number; bold?: boolean; italic?: boolean; mirror?: boolean; face?: string;
  /** EDA_TEXT::GetLineSpacing: the interline of a multi-line text is multiplied by it (1 when absent) */
  lineSpacing?: number;
  /** the marked-up source: the stroke painter lays out ~{} _{} ^{} itself */
  raw?: string;
  multiline?: boolean; knockout?: boolean | number[]; layoutW?: number;
  /** a later line (1, 2, …) of a multi-line text: it belongs to the record of line 0 before it (one EDA_TEXT box) */
  lineNo?: number;
  padMin?: number; padLayers?: string[]; minPx?: number;
  /** an outline-font text's stored render cache (board coordinates) and where the text was when it was noted */
  outline?: { node: SNode; x: number; y: number; rot: number; shown: string; upright?: boolean };
  /** the first line of a text set in an outline font: the one its outlines (stored, or drawn from the font file) go out with */
  outlineFirst?: boolean;
  /** an outline-font text as a whole (every line, its anchor): what a plot lays out from the font file */
  block?: { x: number; y: number; rot: number; text: string; upright?: boolean };
  /** a board text (PCB_TEXT / PCB_FIELD) a DXF plot may write as a TEXT entity (DXF_PLOTTER::plotOneLineOfText): its bold flag */
  dxfText?: { bold: boolean };
  /** a footprint text's own position (EDA_TEXT::GetTextPos, board coordinates): where its umbilical line starts */
  textPos?: Pt;
  /** an outline-font text: its whole block and this line's place in it (outline-text.ts outlineLayout) */
  olBlock?: import("./outline-text").OutlineBlock;
};
export type ImageGeom = GeomFlags & { t: "image"; x: number; y: number; h: number; rot?: number;
  entry: ImageEntry; pxMm: number; scale: number; opacity?: number };

/** A decoded image (tables-images imageEntry): its data URL, pixel size and PPI, and the bitmap once it loads. */
export interface ImageEntry { key: string; id: string; url: string; mime: string; w: number; h: number; ppi: number; legacyPpi?: number; img: HTMLImageElement | null; loaded: boolean; failed: boolean }

/** One primitive of an item's geometry. */
export type Geom = LineGeom | PolyGeom | RectGeom | CircleGeom | ArcGeom | PadGeom | TextGeom | ImageGeom;

// ---------------------------------------------------------------- documents
/** One item of a document (doc.items): the chrome's KItem with the canvas's geometry and the fields the builders set. */
export interface Item extends Omit<KItem, "geom" | "hiddenGeom" | "bbox"> {
  geom: Geom[];
  /** hidden fields / text, drawn only under the showHiddenText option */
  hiddenGeom?: Geom[] | null;
  bbox: Box | null;
  /** the schematic theme its geometry was built under */
  schTheme?: string;
  /** the hatched shapes among its geometry, for the knockouts (geom-pcb.ts ensureHatchKnockouts) */
  hatchSrcs?: { outline: Pt[]; type: string; w: number; color: string; layer: string; z: number }[];
  /** the font generation (outline-text.ts FONT_GEN) its outline-font text was laid out under; undefined without any */
  fontGen?: number;
  /** a board outline item (Edge.Cuts) */
  edge?: boolean;
  unit?: number; page?: string; net?: number; scale?: number; viaType?: string;
  /** a via or plated pad with copper layers it may leave out where nothing connects (geoms tagged unusedLayer) */
  unusedFlash?: boolean;
}

/** The drawing-sheet context the title block resolves (sheet.ts sheetTextVars). */
export interface SheetContext {
  page: Pt; paper?: string; portrait?: boolean; titleBlock?: Record<string, string>; pageNumber?: string; sheetCount?: number;
  fileName?: string; filePath?: string; fileRoot?: string; sheetName?: string; sheetPath?: string; projectName?: string; vcsHash?: string; vcsShortHash?: string;
  projectVars?: Record<string, string> | null; kicadVersion?: string; sheetLayer?: string; sheetVars?: Record<string, string> | null;
  isFirstPage?: boolean;
  /** the displayed sheet instance's path ("/<root uuid>/<sheet uuid>…"): the symbols show that instance's reference and unit */
  instancePath?: string | null;
  /** the project's field name templates: a ${NAME} of one a symbol lacks reads as empty */
  templateFieldNames?: string[] | null;
  /** the session's current design variant (${VARIANT}, empty for the default) and its description (${VARIANT_DESC}) */
  variantName?: string; variantDesc?: string;
  /** the document's own (kicad_wks …), parsed; null for KiCad's built-in sheet */
  drawingSheet?: import("./sheet").DrawingSheet | null;
}

/** A parsed document (parseDoc): the chrome's KDoc with the canvas's items and the fields parseDoc and the app fill in. */
/** SCHEMATIC_SETTINGS' intersheet reference options and SCHEMATIC::GetPageRefsMap for the open sheet (the editor fills it). */
export interface IntersheetRefs { show: boolean; ownPage: boolean; short: boolean; prefix: string; suffix: string;
  /** global label text -> the virtual page numbers it is on */ pages: Record<string, number[]>;
  /** virtual page number -> the page number shown (GetVirtualPageToSheetPagesMap) */ names: Record<number, string>;
  /** the open sheet's virtual page number */ current: number }
export interface Doc extends Omit<KDoc, "items" | "bbox" | "page">, SheetContext {
  items: Map<string, Item>;
  intersheetRefs?: IntersheetRefs | null;
  bbox: Box | null;
  page: Pt;
  schTheme?: string;
  /** the geometry generation its hatch knockouts were worked out at (geom-pcb.ts ensureHatchKnockouts) */
  hatchSig?: string;
  /** the font generation its items were last brought up to (geom.ts ensureFontGeom) */
  fontGen?: number;
  version: number;
  uuid?: string;
  auxOrigin?: [number, number]; gridOrigin?: [number, number];
  stackup?: SNode | null;
  /** the board file's (setup …) and (general …) sections as they stand (a stackup edit starts from them) */
  setupNode?: SNode | null; generalNode?: SNode | null;
  /** a board's (net_chains …): the nets' chains and terminal pads (canvas/net-chains.ts parseBoardChains) */
  netChainsNode?: SNode | null;
  /** the board's (property "k" "v") entries (BOARD::m_properties) */ boardProperties?: Record<string, string>;
  /** board net name -> code (geom-pcb netCode), and the last code handed out */
  netCodes?: Map<string, number>; netSeq?: number;
  /** schematic settings the app reads from the project (junction size …) */
  schSettings?: { junctionDiameter?: number; [k: string]: unknown } | null;
  path?: string;
  /** the file's top-level (embedded_files …), as read */
  /** (embedded_fonts yes|no): the board's or the root schematic's GetAreFontsEmbedded() */
  embeddedFonts?: boolean;
  embeddedFiles?: SNode | null;
  /** a library footprint open in the Footprint Editor (footprint-doc.ts): its header and what it was read from */
  fpEditor?: boolean; fpState?: import("./footprint-doc").FpDocState;
  /**
   * Board-level items the file holds after another item with the same uuid (a board that needs Tools > Repair
   * Board).  The first one keeps the id in `items`, as the desktop resolves it; a removal of that id takes the
   * next one in its place (applyChange), as removing one of two items with an id on the desktop leaves the other.
   */
  dupItems?: { id: string; node: SNode }[];
}

/** Where the builders put geometry: an item, or a scratch record whose primitives go elsewhere (hidden pins …). */
export type GeomSink = { geom: Geom[]; bbox: Box | null };

/** Maps a node's own coordinates to the sheet / board (mm). */
export type Tf = (x: number, y: number) => Pt;

/** The options textGeom / textLines / transformedText take: fields copied onto the text, plus the layout switches. */
export type TextExtra = Partial<Omit<TextGeom, "t">> & {
  /** default justification when the node names none */
  defH?: string; defV?: string;
  /** keep the angle as given (pcbnew draws any angle) */
  pcb?: boolean;
  /** the footprint keep-upright rule */
  upright?: boolean;
  /** how KiCad positions an outline-font text (OutlineBlock.kind): an SCH_TEXT and its schematic text offset, or a field */
  olKind?: "text" | "field"; olLift?: number;
  /** a symbol's own text placed like a field but keeping its horizontal justification line by line (not centred) */
  olKeepH?: boolean;
};

/** One wire-format change as applyChange reads it: the chrome's KChange, or a peer's with the item text under itemSexpr. */
export interface WireChange { id: string; kind: string; typeName?: string; sexpr?: string; itemSexpr?: string; properties?: KChange["properties"] }

/** A change the tools layer sends: a KChange plus the board extras boardChangeExtras adds (net names, group members). */
export type OutChange = KChange & { netName?: string; padNets?: Record<string, string>; groupMembers?: string[] };

// ---------------------------------------------------------------- painting
/** A 2D context the painters draw on: the screen's, or an offscreen one (zone previews, PNG export). */
export type Ctx2D = CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;
/** A canvas the offscreen helpers make (KiCadCanvas.createCanvas): OffscreenCanvas, a <canvas>, or a test stub. */
export interface AnyCanvas {
  width: number; height: number; getContext(id: "2d"): Ctx2D | null;
  /** OffscreenCanvas's encoder */
  convertToBlob?(options?: { type?: string; quality?: number }): Promise<Blob>;
  /** a <canvas>'s encoder */
  toBlob?(callback: (blob: Blob | null) => void, type?: string, quality?: number): void;
}
/** What tracePath / tracePad draw into: a context, a Path2D, or export.ts's SvgPath. */
export type PathSink = Pick<CanvasPath, "moveTo" | "lineTo" | "closePath" | "rect" | "arc">;
/** The document → device matrix [a, b, c, d, e, f] of setTransform. */
export type Mat = number[];
/** The view render() draws: css px per mm at zoom 1, the zoom, the pan (css px), the mm origin and the device pixel ratio. */
export interface View { ppm: number; zoom: number; panX: number; panY: number; x0: number; y0: number; dpr?: number }
/** A DRC / ERC marker. */
export interface Marker { x: number; y: number; severity?: string; text?: string; selected?: boolean; brightened?: boolean; [k: string]: unknown }
/** One unrouted connection of the ratsnest (mm). */
export interface RatsLine { net: number; name?: string; a: number[] | null; b: number[] | null }
/** The Appearance ▸ Objects state: rows hidden, rows shown (anchors / locked shadow), per-row opacity. */
export interface ObjectsOpt { hide?: Set<string>; show?: Set<string>; opacity?: Record<string, number> }
/** render()'s options (see its comment for each). */
export interface RenderOpts {
  hidden?: Set<string>; grid?: number; /** the grid's Y pitch (grid is X); grid when absent */ gridY?: number; gridStyle?: string; gridMinSpacing?: number; gridLineWidth?: number; gridShowMajor?: boolean; gridOrigin?: number[] | null; gridColor?: string;
  gridAxes?: boolean; gridAxesColor?: string; frame?: boolean;
  /** pcbnew: m_ForceShowFieldsWhenFPSelected (on unless false); m_UseViaColorForNormalTHPadstacks */
  forceShowFields?: boolean; viaColorForTHPads?: boolean;
  /** board: the grid items (PCB_GRID_ITEM, Appearance ▸ Grids, LAYER_SUBGRIDS); false hides them; their colour */
  subgrids?: boolean; gridItemColor?: string;
  selected?: Set<string> | null; highlight?: Set<string> | null; lockedIds?: Set<string> | null;
  /** LAYER_CONSTRAINT_SHADOW (PCB_RENDER_SETTINGS::SetConstrainedItems / SetHighlightedConstraintMembers): the items a geometric
   *  constraint binds, and the selected constraint's members drawn brighter with twice the margin */
  constrainedIds?: Set<string> | null; constraintHighlightIds?: Set<string> | null;
  /** schematic items brightened by a cross-probe (EDA_ITEM::IsBrightened), named as `highlight` names them */ schBrightened?: Set<string> | null;
  showHiddenPins?: boolean; showHiddenText?: boolean; /** eeschema's View > Show Hidden Fields (not pcbnew's hidden text) */ showHiddenFields?: boolean; /** "id#field:Name" of hidden schematic fields drawn as if shown (EDA_ITEM::SetForceVisible: Find's matches) */ forceVisible?: Set<string> | null; zoneOutline?: boolean; padNumbers?: boolean;
  /** GetShowPageLimits (m_ShowPageLimits / eeschema's show_page_limits): the paper outline; on unless false */ pageLimits?: boolean;
  /** PCB_VIEWERS_SETTINGS_BASE m_ViewersDisplay.m_DisplayGraphicsFill / m_DisplayTextFill off (View > Sketch Graphic Items, Sketch Text Items) */ sketchGraphics?: boolean; sketchText?: boolean;
  /** PCB_DISPLAY_OPTIONS m_RatsnestThickness: the ratsnest line width in pixels (0.5) */ ratsnestThickness?: number;
  outlinePads?: boolean; outlineTracks?: boolean; outlineVias?: boolean;
  highContrast?: boolean; activeLayer?: string | null; inactiveHide?: boolean;
  /** board: Preferences ▸ Display ▸ "dimming factor for high contrast mode" (appearance.hicontrast_dimming_factor, 0.8) */
  hcDimming?: number;
  /** board: items repainted brightened (EDA_ITEM::IsBrightened: Clarify Selection hover, the interactive delete tool) */
  brightened?: Set<string> | null;
  /** board: F.SilkS default line width (mm): the locked item shadow margin is 4× it */
  silkLineWidth?: number;
  /** board: the board outline loops filled in LAYER_BOARD_OUTLINE_AREA (Appearance ▸ Board Area Shadow) */
  boardArea?: number[][][] | null;
  /** board: the entered group's member ids; everything else is drawn at outsideGroupOpacity */
  enteredGroup?: Set<string> | null; outsideGroupOpacity?: number;
  ids?: Set<string> | string[] | null; skip?: Set<string> | null;
  /**
   * ours: told, as the pass goes, which slot of the drawing order and which item what is drawn next belongs to: `z` and
   * `phase` place it (a layer's own pass, its net names, the ratsnest over it …), `owner` is the item ("" for what no one
   * item draws: the sheet, the ratsnest, the markers).  The WebGL board keeps an item's drawing by it (gl-board.ts).
   */
  trace?: ((z: number, phase: number, owner: string, lit: boolean) => void) | null;
  /**
   * ours, with trace: a highlight brightens what it names but leaves the rest its own colour (the WebGL board darkens
   * that itself, so a highlight that comes or goes changes only the items it names); `lit` tells which is which
   */
  highlightNoDark?: boolean;
  /** ours: a track pattern ("stripes", "dashes", "dots") by item id, drawn over the track (Appearance > Nets) */
  netPatterns?: Map<string, string> | null;
  /** ours: draw order within a layer, item id → rank (canvas/draw-order.ts) */
  drawOrder?: Map<string, number> | null;
  netColors?: Map<number, string> | null; netNames?: boolean; netNamesMode?: number; zoneFill?: boolean; flip?: boolean; viewRot?: number; viewRotAt?: number[] | null;
  ratsnest?: RatsLine[] | null; ratsnestNets?: Set<number> | null; markers?: Marker[] | null;
  /** board: the editor's live ratsnest (RATSNEST_VIEW_ITEM), its lines by colour, drawn in the LAYER_RATSNEST slot; `thickness` in pixels */
  liveRatsnest?: { batches: { color: string; lines: { a: number[]; b: number[] }[] }[]; curved: boolean; thickness: number } | null;
  layerColors?: Map<string, string> | null; objects?: ObjectsOpt | null;
  /** Appearance > Objects colours the user changed (ratsnest, drcWarnings, drcErrors, drcExclusions, anchors, boardArea, drawingSheet, grid) */
  objectColors?: Record<string, string> | null;
  itemColors?: Map<string, string | string[]> | null;
  /** the schematic item with a hyperlink under the cursor (SCH_ITEM::SetIsRollover): its text in LAYER_HOVERED, underlined */
  rollover?: string | null;
  /** with `rollover`: only this text geometry, and only this url run of it ([start, end) of its source), is hovered
   *  (FONT::drawMarkup with a mouse position: the url node under the cursor in LAYER_HOVERED, underlined) */
  rolloverGeom?: object | null; rolloverRun?: { start: number; end: number } | null;
  /** [x0, y0, x1, y1] device px: repaint only that part */
  region?: number[] | null;
  /** css colour under the drawing, or false for none */
  background?: string | false | null;
  /** drawn over what the canvas already holds (a tool preview): with background false nothing is cleared */
  overlay?: boolean;
  /** schematic: local labels whose connection point dangles (a selected one shows no anchor) */
  dangling?: Set<string> | null;
  /** schematic: items being moved whole ("parentMoving": their fields show no anchors) */
  moving?: Set<string> | null;
  /** schematic View-menu display options (EESCHEMA_SETTINGS appearance) */
  showDirectiveLabels?: boolean; markSimExclusions?: boolean; showErcErrors?: boolean; showErcWarnings?: boolean; showErcExclusions?: boolean;
  /** schematic: EESCHEMA_SETTINGS selection.selection_thickness / highlight_thickness (3 / 2), fill_shapes (off) and draw_selected_children (on) */
  selThickness?: number; hlThickness?: number; selFill?: boolean; selChildren?: boolean;
  /** schematic: the entered group's id (SCH_GROUP::IsEntered: its box is drawn) */
  schEnteredGroup?: string | null;
  /** schematic: each connected item's effective net class style, by item id (colour, wire / bus width in mm, line style) */
  schNetStyle?: Map<string, SchNetStyle> | null;
  /** schematic: the highlighted net chain (SCH_PAINTER): its wires tinted in the chain's colour, and the terminal pins'
   *  circles ("symbolId#pin:<number>" at x, y mm; the chain's colour, null for the brightened pin colour Brightened( 0.5 )) */
  schNetChain?: { wires: Map<string, string>; terminals: { key: string; x: number; y: number; color: string | null }[] } | null;
  /** board: PCB_PAINTER's highlighted net chain (m_highlightedNetChain): the net codes of its nets and its colour override
   *  (BOARD::GetNetChainColor, null when the board has none); `terminals`: the terminal pads (by uuid) of the highlighted
   *  nets, true when the pad's net is on the highlighted chain */
  pcbNetChain?: { nets: Set<number>; color: string | null; terminals: Map<string, boolean> } | null;
  /** schematic: selection.highlight_netclass_colors: wires in the layer colour over a wider translucent pass in the class colour (thickness in mils, alpha 0..1) */
  netclassHighlight?: { thickness: number; alpha: number } | null;
}
/** NETCLASS::GetSchematicColor / GetWireWidth / GetBusWidth / GetLineStyle of an item's effective net class. */
export interface SchNetStyle { color?: string | null; wireWidth?: number; busWidth?: number; dashType?: string | null }
/** renderSvg / renderPng options: render()'s, plus the export area and format. */
export interface ExportOpts extends RenderOpts {
  /** the schematic colour theme to export in (KiCad Default unless given) */
  colorTheme?: string;
  /** a board colour theme's board namespace to export a board PNG in (KiCad Default unless given) */
  boardColors?: Record<string, string> | null;
  /** [x0, y0, x1, y1] mm: the export area */
  bbox?: number[] | null;
  /** mm around the area */
  margin?: number;
  /** mm: the width zero-width strokes get (SVG) */
  hairline?: number;
  dpi?: number; maxPixels?: number;
  /** the image MIME type and encoder quality (PNG) */
  type?: string; quality?: number;
}
/** A text record the text painters draw: item text, or a drawing-sheet field (which is on no layer). */
export type DrawTextG = Omit<TextGeom, "layer"> & { layer?: string };
/** A via's copper ring (buildViaGeom): a circle with the via's size, type and layer pair. */
export type ViaRingGeom = CircleGeom & { viaSize: number; viaType: string; viaLayers: string[] };
