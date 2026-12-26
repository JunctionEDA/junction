// web/domains/pcb/fab — fabrication outputs from the browser: Gerbers, drill files, a bill of materials and a
// pick-and-place file from the open board, in one click, packaged the way a fabricator's upload form wants
// them.  This entry builds static/dist/fab.js (npm run build:fab), loaded on demand by the editor
// (File > Fabrication Outputs) and exposed as window.KiCadFab for plugins and the node tests.
//
// It needs kicad-canvas loaded first (KiCadCanvas.strokeLine / strokeOrigin / dashPattern: text is plotted
// with the same stroke font the canvas draws) and a board document parsed by KiCadCanvas.parseDoc.  The
// (setup …) section of the board — solder mask and paste clearances, via tenting, the drill / place origin —
// is passed beside the document, because the editor's document keeps items only.
import { boardFinish, boardHeader, stackupRows, stackupThickness } from "../canvas/board-setup";
import { emModel, type EmOptions } from "../sim/em-model";
import { siCheck, siSummary, type SiOptions } from "../sim/si-check";
import { irBestLayer, irDrop, irMapSvg, irRange, irSummary, ramp, type IrOptions } from "../sim/ir-drop";
import { backdrillEdits, supplyNets, checkSignalIntegrity } from "../sim/integrity-run";
import { siWaveform, waveSummary, wavePlotSvg, xtalkPlotSvg, type WaveOptions } from "../sim/si-wave";
import { siChannel, channelSummary, eyePlotSvg, parseTouchstone, writeTouchstone, amiParams, type ChannelOptions } from "../sim/si-channel";
import { ddrTiming, ddrSummary, type DdrOptions } from "../sim/si-ddr";
import { emOptions, emTouchstone, lineAnswer, type EmArgs } from "../sim/em-run";
import { pdnAc, pdnBrief, pdnPlotSvg, type PdnOptions } from "../sim/pdn-ac";
import { edgeLines } from "../sim/integrity-base";
import { railCandidates, thermal, thermalMapSvg, thermalRange, thermalSummary, type ThermalOptions } from "../sim/thermal";
import { kid, str } from "../canvas/sexpr";
import { expandTextVars } from "../canvas/sheet";
import { type DrillFile, type DrillOptions, boardHoles, drillFiles } from "./drill";
import { type GerberAttrs, projectGuid, sameCoordinatesKey, writeGerber } from "./gerber";
import { type BoardModel, type FabDoc, type Node, DEFAULT_VARIANT, boardModel, boardVariantNames, isCopper } from "./model";
import { type BomLine, type BomOptions, type Placement, type PlacementOptions, bom, bomCsv, placementAscii, placementCsv, placements, refCompare } from "./parts";
import { PlotLog, type PlotOptions, centrePoints, plotFile, renderCacheFor } from "./plot";
import { type FabPreset, PRESETS, presetById, jlcPlacement } from "./presets";
import { primPolys } from "./poly";
import { type EmbeddedOut, embeddedNotes, embeddedOut } from "./cavities";
import { type Prim, type Pt } from "./prims";
import { outlineText } from "./outline-font";
import { loadHinter, preloadHinter, hinterReady, hintedGlyph, hintedCharIndex } from "./freetype";
import { type ZipEntry, archiveSources, crc32, gzip, tar, zip } from "./zip";
import { drillJob, drillReport, markerParts } from "./drilljob";
import { pnpFileName, pnpGerber } from "./pnp";
import { plotBoard, pluginPlot, plotFileName, outputPath } from "./plotjob";
import { writeSvg } from "./svg";
import { writePdf } from "./pdf";
import { newDrawing } from "../drawing/format";
import { anchorsOf as drawingAnchorsOf, boardToPage as drawingBoardToPage, pageToBoard as drawingPageToBoard, boardFacts as drawingBoardFacts, bomLines as drawingBomLines, renderDrawing, type DrawingInfo, type RenderOptions as DrawingRenderOptions } from "./drawing";
import { parseItemDoc, type ItemDoc } from "../../../shared/itemdoc/itemdoc";
import { renderHarness, diagramPlacing as harnessDiagramPlacing } from "./harness-drawing";
import { renderSystem } from "./system-drawing";
import { writePs } from "./ps";
import { dxfTextString, writeDxf } from "./dxf";
import { paintPage, writePng } from "./raster";
import { gerberJobFile } from "./gbrjob";
import { boardPage } from "./pageplot";
import { type FillProgress, type FillRules, type ZoneFillResult, ZoneFiller, filledZoneNode, polyArea, storedFill, zoneDefaultOffsets } from "./zonefill";

import { statAreas } from "./stats";
import { meshVrml, vrmlModels, writeVrml, type VrmlOptions, type VrmlStackItem } from "./vrml";
import { type OdbLayerOverride, type OdbMatrixRow, type OdbResult, legalEntityName, odbDefaultSections, odbJobSections, odbPreviewReferenceName, odbSectionKeyForSelection, odbVariantNames, overridableLayerTypes, sectionSetFromKey, writeOdb } from "./odb";
import { cmpFile, d356, footprintReport, legacyBom } from "./reports";
import { writeHyperlynx } from "./hyperlynx";
import { type Ipc2581Options, type Ipc2581Result, type RigidFlexOut, MODES as IPC_MODES, SECTION_KEYS as IPC_SECTION_KEYS, optionalSections as ipcOptionalSections, recommendedSections as ipcRecommendedSections, requiredSections as ipcRequiredSections, resolveSections as ipcResolveSections, writeIpc2581 } from "./ipc2581";
/** simulate_em without the 3D run (em-run.ts): what is simulated, the model, the feed's cascade and, for a feed, its
 *  transmission-line answer.  The C++ core's "em" analysis answers the same (tools/wasm-engine/compare). */
function emPlan(ctx: FabContext, a: EmArgs & { engine?: string }): Record<string, unknown> {
  const plan = emModel(ctx, emOptions(a));
  const out: Record<string, unknown> = { simulated: plan.what, notes: plan.notes, model: plan.model };
  if (plan.circuit) out.circuit = plan.circuit;
  if (plan.model.mode === "line" && plan.circuit && a.engine !== "openems") { const la = lineAnswer(plan, {}); out.answer = Object.assign({}, la.result, { res: la.res }); }
  else out.needs_3d = true;
  return out;
}

export const VERSION_SUFFIX = "-web";

// ---------------------------------------------------------------- layer names
/** BOARD::GetStandardLayerName: the names KiCad shows (and uses in plot file names) for the canonical ones. */
const DISPLAY: { [k: string]: string } = { "F.Adhes": "F.Adhesive", "B.Adhes": "B.Adhesive", "F.SilkS": "F.Silkscreen", "B.SilkS": "B.Silkscreen", "Dwgs.User": "User.Drawings", "Cmts.User": "User.Comments",
  "Eco1.User": "User.Eco1", "Eco2.User": "User.Eco2", "F.CrtYd": "F.Courtyard", "B.CrtYd": "B.Courtyard" };
const PROTEL: { [k: string]: string } = { "F.Cu": "gtl", "B.Cu": "gbl", "F.Adhes": "gta", "B.Adhes": "gba", "F.Paste": "gtp", "B.Paste": "gbp", "F.SilkS": "gto", "B.SilkS": "gbo", "F.Mask": "gts", "B.Mask": "gbs", "Edge.Cuts": "gm1" };

/** The layer's name as the user sees it: the board's own name for it, or KiCad's standard one. */
export function layerDisplayName(doc: FabDoc, layer: string): string {
  const info = doc.layers.get(layer);
  return (info && info.userName) || DISPLAY[layer] || layer;
}
/** GetGerberProtelExtension: gtl, gbl, g1 … for inner copper (g + CopperLayerToOrdinal: In1.Cu is g1), gto, gts, gm1 …; gbr for everything else. */
export function protelExtension(layer: string, copper: string[]): string {
  if (PROTEL[layer]) return PROTEL[layer];
  const n = /^In(\d+)\.Cu$/.exec(layer);
  if (n && copper.includes(layer)) return "g" + Number(n[1]);
  return "gbr";
}
/** %TF.FileFunction and %TF.FilePolarity of a layer (GetGerberFileFunctionAttribute). */
export function layerAttrs(layer: string, copper: string[]): GerberAttrs {
  const side = layer.startsWith("B.") ? "Bot" : "Top";
  const i = copper.indexOf(layer);
  if (i >= 0) return { fileFunction: `Copper,L${i + 1},${i === 0 ? "Top" : i === copper.length - 1 ? "Bot" : "Inr"}`, polarity: "Positive" };
  if (/\.Adhes$/.test(layer)) return { fileFunction: `Glue,${side}`, polarity: "Positive" };
  if (/\.Paste$/.test(layer)) return { fileFunction: `Paste,${side}`, polarity: "Positive" };
  if (/\.SilkS$/.test(layer)) return { fileFunction: `Legend,${side}`, polarity: "Positive" };
  if (/\.Mask$/.test(layer)) return { fileFunction: `Soldermask,${side}`, polarity: "Negative" };
  if (layer === "Edge.Cuts") return { fileFunction: "Profile,NP", polarity: "" };
  if (/\.Fab$/.test(layer)) return { fileFunction: `AssemblyDrawing,${side}`, polarity: "" };
  if (layer === "Dwgs.User") return { fileFunction: "OtherDrawing,Comment", polarity: "" };
  if (layer === "Cmts.User") return { fileFunction: "Other,Comment", polarity: "" };
  if (layer === "Eco1.User") return { fileFunction: "Other,ECO1", polarity: "" };
  if (layer === "Eco2.User") return { fileFunction: "Other,ECO2", polarity: "" };
  return { fileFunction: "Other,User", polarity: "" };
}
/** The layers of the board a plot can be made of, in KiCad's plot order. */
export function plottableLayers(doc: FabDoc): string[] {
  const order = ["F.Cu", "B.Cu", "F.Adhes", "B.Adhes", "F.Paste", "B.Paste", "F.SilkS", "B.SilkS", "F.Mask", "B.Mask", "Dwgs.User", "Cmts.User", "Eco1.User", "Eco2.User", "Edge.Cuts", "Margin", "F.CrtYd", "B.CrtYd", "F.Fab", "B.Fab"];
  const names = [...doc.layers.keys()];
  const inner = names.filter((l) => isCopper(l) && l !== "F.Cu" && l !== "B.Cu").sort((a, b) => parseInt(a.slice(2), 10) - parseInt(b.slice(2), 10));
  const rest = names.filter((l) => !isCopper(l) && !order.includes(l));
  const all = ["F.Cu", ...inner, ...order.slice(1), ...rest];
  return doc.layers.size ? all.filter((l) => doc.layers.has(l)) : all;
}

// ---------------------------------------------------------------- one call per kind of output
export interface FabContext {
  doc: FabDoc;
  /** The board's (setup …) node, or the board file's text to read it from. */
  setup?: Node | string | null;
  /** Used for file names and %TF.ProjectId. */
  projectName?: string;
  /** Creation date; defaults to now. */
  date?: Date;
  /** The design variant the outputs are made for (the dialogs' Design variant); empty or "< Default >" for none. */
  variant?: string;
  /** A rigid-flex board's regions, bends and stiffeners (pcb-tools rigidFlexModel); null or absent for a rigid board. */
  rigidFlex?: RigidFlexOut | null;
  /** Cavities and embedded parts (pcb-tools embeddedModel, with heights); read from the board when absent. */
  embedded?: EmbeddedOut | null;
}
export interface OutFile { name: string; text: string; layer?: string }

function setupNode(setup: Node | string | null | undefined): Node | null {
  if (!setup) return null;
  if (typeof setup === "string") return (boardHeader(setup).setup as Node | null) || null;
  return setup;
}
/** The (setup …) node of a context. */
export function setupOf(ctx: FabContext): Node | null { return setupNode(ctx.setup); }
/** ExpandTextVars( GetTitleBlock().GetRevision(), GetProject(), FOR_GUI ): the revision with the project's text variables expanded. */
export function revisionOf(ctx: FabContext): string {
  const rev = (ctx.doc.titleBlock && ctx.doc.titleBlock.rev) || "";
  const vars = (ctx.doc as unknown as { projectVars?: Record<string, unknown> | null }).projectVars || null;
  return expandTextVars(rev, (t: string) => { const v = vars ? vars[t] : undefined; return v === undefined || v === null ? null : String(v); });
}
/** The board's own PCB_PLOT_PARAMS::GetUseAuxOrigin: (setup (pcbplotparams (useauxorigin yes))). */
export function boardUsesAuxOrigin(ctx: FabContext): boolean {
  const s = setupOf(ctx) as unknown as unknown[] | null;
  const pp = s ? kid(s, "pcbplotparams") : null; const v = pp ? kid(pp, "useauxorigin") : null;
  return !!v && /^(yes|true)$/.test(str(v[1]));
}
/** BOARD_STACKUP::BuildBoardThicknessFromStackup of the board's (stackup …); null when it has none (the default stackup) */
export function boardStackupThickness(ctx: FabContext): number | null { const rows = stackupRows(setupOf(ctx) as unknown as SNode | null); return rows.length ? stackupThickness(rows) : null; }
function boardSpecs(ctx: FabContext) {
  const setup = setupOf(ctx) as unknown as SNode | null;
  const finish = boardFinish(setup).copperFinish;
  return { thickness: boardStackupThickness(ctx) || ctx.doc.thickness || null, finish: finish === "None" ? null : finish,
    layers: stackupRows(setup) };
}
/** The board model for a context (read afresh: the document may have changed since the last call). */
export function modelOf(ctx: FabContext): BoardModel { return boardModel(ctx.doc, setupNode(ctx.setup), ctx.variant); }
function isoDate(d: Date): string {
  const p = (n: number): string => String(Math.abs(n)).padStart(2, "0"); const off = -d.getTimezoneOffset();
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}${off >= 0 ? "+" : "-"}${p(Math.floor(Math.abs(off) / 60))}:${p(Math.abs(off) % 60)}`;
}
function kicadVersion(doc: FabDoc): string { return String((doc as unknown as { kicadVersion?: string }).kicadVersion || "10.99") + VERSION_SUFFIX; }
export function projectNameOf(ctx: FabContext): string {
  const raw = ctx.projectName || ctx.doc.projectName || (ctx.doc.fileName || "").replace(/\.kicad_pcb$/i, "") || "board";
  return raw.replace(/[\\/:*?"<>|]+/g, "_").trim() || "board";
}

export interface GerberJobOptions extends Partial<PlotOptions> {
  layers?: string[];
  useProtelExtensions?: boolean; useGerberX2?: boolean; useAuxOrigin?: boolean;
  precision?: 5 | 6;
}
export interface GerberResult { files: OutFile[]; warnings: string[]; prims: Map<string, Prim[]> }

/** Gerber files for the given layers (default: copper, paste, legend, mask, outline). */
export function plotGerbers(ctx: FabContext, o: GerberJobOptions = {}): GerberResult {
  const m = modelOf(ctx); const log = new PlotLog(); const name = projectNameOf(ctx);
  const layers = o.layers || PRESETS[0].layers(plottableLayers(ctx.doc), m.copper);
  const plot: PlotOptions = { plotReference: o.plotReference !== false, plotValue: o.plotValue !== false, subtractMaskFromSilk: !!o.subtractMaskFromSilk, forceTentVias: o.forceTentVias, commonLayers: o.commonLayers,
    hideDnpOnFab: o.hideDnpOnFab, sketchDnpOnFab: o.sketchDnpOnFab, crossoutDnpOnFab: o.crossoutDnpOnFab };
  const date = isoDate(ctx.date || new Date());
  const origin: Pt = o.useAuxOrigin ? m.settings.auxOrigin : [0, 0];
  const rev = revisionOf(ctx) || "rev?";
  const files: OutFile[] = []; const prims = new Map<string, Prim[]>();
  for (const layer of layers) {
    const ps = plotFile(m, layer, plot, log); prims.set(layer, ps);
    const text = writeGerber(ps, layerAttrs(layer, m.copper), { x2: o.useGerberX2 !== false, origin, software: `KiCad,Pcbnew,${kicadVersion(ctx.doc)}`, date, project: { name, guid: projectGuid(name + ".kicad_pcb"), rev }, sameCoordinates: sameCoordinatesKey(!!o.useAuxOrigin, m.settings.auxOrigin), precision: o.precision });
    const ext = o.useProtelExtensions ? protelExtension(layer, m.copper) : "gbr";
    files.push({ name: `${name}-${layerDisplayName(ctx.doc, layer).replace(/\./g, "_")}.${ext}`, text, layer });
  }
  if (m.unfilledZones) log.warn(`${m.unfilledZones} copper zone${m.unfilledZones > 1 ? "s have" : " has"} no fill stored in the board. Fill them with Edit > Fill All Zones before ordering.`);
  return { files, warnings: [...log.messages], prims };
}

export interface DrillJobOptions { metric?: boolean; zeros?: DrillOptions["zeros"]; merge?: boolean; minimalHeader?: boolean; mirrorY?: boolean; ovalMode?: "route" | "g85"; useAuxOrigin?: boolean; extension?: string }
/** Excellon drill files. */
export function drill(ctx: FabContext, o: DrillJobOptions = {}): DrillFile[] {
  const m = modelOf(ctx);
  return drillFiles(m, projectNameOf(ctx), { metric: o.metric !== false, zeros: o.zeros || "decimal", merge: !!o.merge, minimalHeader: !!o.minimalHeader, mirrorY: !!o.mirrorY, ovalMode: o.ovalMode || "route",
    origin: o.useAuxOrigin ? m.settings.auxOrigin : [0, 0], software: `KiCad ${kicadVersion(ctx.doc)}`, softwareAttr: `Kicad,Pcbnew,${kicadVersion(ctx.doc)}`, date: isoDate(ctx.date || new Date()) }, o.extension || "drl");
}

const PLACEMENT_DEFAULTS: PlacementOptions = { side: "both", smdOnly: false, excludeThroughHole: false, excludeDnp: false, useAuxOrigin: false, negateBottomX: false };
/** Placement rows (mm, Y up). */
export function positions(ctx: FabContext, o: Partial<PlacementOptions> = {}): Placement[] { return placements(modelOf(ctx), Object.assign({}, PLACEMENT_DEFAULTS, o)); }
/** Bill of materials lines. */
export function billOfMaterials(ctx: FabContext, o: Partial<BomOptions> = {}): BomLine[] { return bom(modelOf(ctx), { excludeDnp: !!o.excludeDnp }); }

// ---------------------------------------------------------------- the package
export interface PackageOptions {
  preset?: string;
  /** Overrides of the preset. */
  layers?: string[]; useAuxOrigin?: boolean; subtractMaskFromSilk?: boolean; plotReference?: boolean; plotValue?: boolean; forceTentVias?: boolean;
  mergeDrill?: boolean; excludeDnp?: boolean; includeBom?: boolean; includePlacement?: boolean;
}
export interface PackageFile { name: string; data: Uint8Array | string; kind: "gerber" | "drill" | "bom" | "placement" | "archive"; layer?: string; note?: string }
export interface FabPackage {
  preset: FabPreset; name: string;
  /** The flat list: every Gerber and drill file, the BOM and the placement file. */
  files: PackageFile[];
  /** What to download: the same files, with the Gerbers and drill files in the inner archive when the preset has one. */
  bundle: PackageFile[];
  warnings: string[];
  summary: { layers: number; copperLayers: number; holes: number; platedHoles: number; slots: number; parts: number; placed: number; bomLines: number; width: number; height: number };
  prims: Map<string, Prim[]>;
}

/** The box of the board outline's centre lines, what a fabricator quotes the board size from. */
function outlineBox(edge: Prim[] | undefined): [number, number, number, number] | null {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const [x, y] of centrePoints(edge || [])) { if (x < x0) x0 = x; if (y < y0) y0 = y; if (x > x1) x1 = x; if (y > y1) y1 = y; }
  return x1 >= x0 ? [x0, y0, x1, y1] : null;
}

/** Everything a fabricator needs, by preset. */
export async function buildPackage(ctx: FabContext, o: PackageOptions = {}): Promise<FabPackage> {
  const preset = presetById(o.preset || "jlcpcb"); const m = modelOf(ctx); const name = projectNameOf(ctx);
  const useAux = o.useAuxOrigin ?? preset.useAuxOrigin;
  const layers = o.layers || preset.layers(plottableLayers(ctx.doc), m.copper);
  const g = plotGerbers(ctx, { layers, useProtelExtensions: preset.protelExtensions, useGerberX2: preset.x2, useAuxOrigin: useAux, subtractMaskFromSilk: o.subtractMaskFromSilk ?? preset.subtractMaskFromSilk,
    plotReference: o.plotReference ?? preset.plotReference, plotValue: o.plotValue ?? preset.plotValue, forceTentVias: o.forceTentVias });
  const d = drill(ctx, { metric: preset.drill.metric, zeros: preset.drill.zeros, merge: o.mergeDrill ?? preset.drill.merge, minimalHeader: preset.drill.minimalHeader, ovalMode: preset.drill.ovalMode, useAuxOrigin: useAux });
  const warnings = g.warnings.slice();
  const files: PackageFile[] = [];
  for (const f of g.files) files.push({ name: f.name, data: f.text, kind: "gerber", layer: f.layer });
  for (const f of d) { if (!f.holes && /-NPTH\./.test(f.name) && preset.id !== "kicad") continue; files.push({ name: f.name, data: f.text, kind: "drill", note: `${f.holes} hole${f.holes === 1 ? "" : "s"}, ${f.tools.length} tool${f.tools.length === 1 ? "" : "s"}` }); }
  // a rigid-flex board: its regions as a drawing Gerber, the fab notes, and the IPC-2581 (revision C) that carries the
  // flex stackups, stiffeners and bends in a form a CAM tool reads
  if (ctx.rigidFlex && (ctx.rigidFlex.zones.length || ctx.rigidFlex.bends.length)) {
    const rf = ctx.rigidFlex, prims: Prim[] = [], ring = (P: Pt[]): void => { for (let i = 0; i < P.length; i++) { const a = P[i], b = P[(i + 1) % P.length]; prims.push({ k: "seg", x1: a[0], y1: a[1], x2: b[0], y2: b[1], w: 0.1 }); } };
    for (const z of rf.zones) ring(z.poly);
    for (const t of rf.stiffeners) ring(t.poly);
    for (const b of rf.bends) { ring(b.poly); if (b.line) prims.push({ k: "seg", x1: b.line.a[0], y1: b.line.a[1], x2: b.line.b[0], y2: b.line.b[1], w: 0.2 }); }
    const date = isoDate(ctx.date || new Date());
    files.push({ name: `${name}-RigidFlex.gbr`, data: writeGerber(prims, { fileFunction: "Other,Rigid-flex regions bends and stiffeners", polarity: "Positive" }, { x2: preset.x2, origin: useAux ? m.settings.auxOrigin : [0, 0], software: `KiCad,Pcbnew,${kicadVersion(ctx.doc)}`, date, project: { name, guid: projectGuid(name + ".kicad_pcb"), rev: revisionOf(ctx) }, sameCoordinates: sameCoordinatesKey(useAux, m.settings.auxOrigin) }), kind: "gerber", note: "Flex regions, stiffeners and bend lines" });
    files.push({ name: `${name}-RigidFlex.txt`, data: rigidFlexReadme(rf).join("\n") + "\n", kind: "gerber", note: "Rigid-flex stackups and bends, for the order form" });
    try {
      const x = ipc2581(ctx, { rev: "C", inch: false, precision: 6, mode: "USERDEF", sections: new Set(IPC_SECTION_KEYS.split("")), anonymizeNets: false, omitRefDes: false, internalId: "", mpn: "MPN", mfg: "Manufacturer", distPn: "", dist: "", bomRev: "" });
      if (!x.errors.length) files.push({ name: `${name}-IPC2581.xml`, data: x.xml, kind: "gerber", note: "IPC-2581C with the flex stackup zones and bend areas" });
      else warnings.push(...x.errors);
    } catch (e) { warnings.push(`The IPC-2581 file could not be written: ${(e as Error).message}`); }
    warnings.push(`Rigid-flex board: order it as rigid-flex and send ${name}-IPC2581.xml and ${name}-RigidFlex.txt with the Gerbers (${rf.zones.length} flex region${rf.zones.length === 1 ? "" : "s"}, ${rf.bends.length} bend${rf.bends.length === 1 ? "" : "s"}).`);
  }
  // cavities and embedded parts: an outline drawing of every cavity, one depth-routing Gerber per side and depth for
  // the open ones, the notes, and the embedded parts' placement for the fabricator (they are not in the assembly files)
  let emb: EmbeddedOut | null = null; try { emb = ctx.embedded !== undefined ? ctx.embedded : embeddedOut(ctx.doc as never); } catch { emb = null; }
  if (emb && (emb.cavities.length || emb.parts.length)) {
    const date = isoDate(ctx.date || new Date()), common = { x2: preset.x2, origin: (useAux ? m.settings.auxOrigin : [0, 0]) as Pt, software: `KiCad,Pcbnew,${kicadVersion(ctx.doc)}`, date, project: { name, guid: projectGuid(name + ".kicad_pcb"), rev: revisionOf(ctx) }, sameCoordinates: sameCoordinatesKey(useAux, m.settings.auxOrigin) };
    if (emb.cavities.length) {
      const prims: Prim[] = [];
      for (const c of emb.cavities) for (let i = 0; i < c.poly.length; i++) { const a = c.poly[i], b = c.poly[(i + 1) % c.poly.length]; prims.push({ k: "seg", x1: a[0], y1: a[1], x2: b[0], y2: b[1], w: 0.1 }); }
      files.push({ name: `${name}-Cavities.gbr`, data: writeGerber(prims, { fileFunction: "Other,Cavity outlines", polarity: "Positive" }, common), kind: "gerber", note: `${emb.cavities.length} cavit${emb.cavities.length === 1 ? "y" : "ies"}` });
      const groups = new Map<string, { side: "top" | "bottom"; mill: number; polys: Pt[][] }>();
      for (const c of emb.cavities) {
        if (!c.spec.open || !c.depth || c.depth.mill === null || c.poly.length < 3) continue;
        const key = `${c.depth.side}:${c.depth.mill.toFixed(3)}`, g = groups.get(key) || { side: c.depth.side, mill: c.depth.mill, polys: [] }; g.polys.push(c.poly); groups.set(key, g);
      }
      for (const g of groups.values()) {
        const depth = String(Math.round(g.mill * 1000) / 1000);
        files.push({ name: `${name}-Depthrout-${g.side === "top" ? "Top" : "Bot"}-${depth}mm.gbr`, data: writeGerber(g.polys.map((pts) => ({ k: "region", pts } as Prim)), { fileFunction: `Depthrout,${g.side === "top" ? "Top" : "Bot"}`, polarity: "Positive" }, common),
          kind: "gerber", note: `Depth-controlled routing from the ${g.side} side, ${depth} mm deep (to the floor copper)` });
      }
      files.push({ name: `${name}-Cavities.txt`, data: embeddedNotes(emb).join("\n") + "\n", kind: "gerber", note: "Cavity layers, depths and embedded parts, for the order form" });
    }
    if (emb.parts.length) {
      const rowsE = placements(m, { side: "both", smdOnly: false, excludeThroughHole: false, excludeDnp: o.excludeDnp ?? preset.excludeDnp, useAuxOrigin: useAux, negateBottomX: false, embedded: "only" });
      const layerOf = new Map(emb.parts.map((p) => [p.ref, p.layer] as [string, string]));
      const csv = ["Ref,Val,Package,PosX,PosY,Rot,Layer,Facing"].concat(rowsE.map((r) => [r.ref, r.value, r.pkg].map((v) => `"${String(v).replace(/"/g, '""')}"`).concat([r.x.toFixed(6), r.y.toFixed(6), r.rot.toFixed(6), layerOf.get(r.ref) || "", r.side === "bottom" ? "down" : "up"]).join(",")));
      files.push({ name: `${name}-Embedded-pos.csv`, data: csv.join("\n") + "\n", kind: "placement", note: `${rowsE.length} embedded part${rowsE.length === 1 ? "" : "s"}, placed by the fabricator` });
    }
    warnings.push(`Embedded components: order the board with cavities and send ${name}-Cavities.txt${emb.parts.length ? ` and ${name}-Embedded-pos.csv` : ""} with the Gerbers (${emb.cavities.length} cavit${emb.cavities.length === 1 ? "y" : "ies"}, ${emb.parts.length} embedded part${emb.parts.length === 1 ? "" : "s"}, left out of the assembly files).`);
  }
  const excludeDnp = o.excludeDnp ?? preset.excludeDnp;
  const rows = placements(m, { side: "both", smdOnly: false, excludeThroughHole: false, excludeDnp, useAuxOrigin: useAux, negateBottomX: false });
  const lines = bom(m, { excludeDnp });
  const origin: Pt = useAux ? m.settings.auxOrigin : [0, 0];
  if (o.includeBom !== false && lines.length) files.push({ name: preset.gerberArchive ? preset.bomName : `${name}-${preset.bomName}`, data: preset.bomCsv(lines, m), kind: "bom", note: `${lines.length} line${lines.length === 1 ? "" : "s"}` });
  if (o.includePlacement !== false && rows.length) {
    if (preset.placementFiles) {
      const d0 = ctx.date || new Date(); const p2 = (n: number): string => String(n).padStart(2, "0");
      const local = `${d0.getFullYear()}-${p2(d0.getMonth() + 1)}-${p2(d0.getDate())}T${p2(d0.getHours())}:${p2(d0.getMinutes())}:${p2(d0.getSeconds())}`;
      for (const f of preset.placementFiles(rows, name, local, kicadVersion(ctx.doc))) files.push({ name: f.name, data: f.data, kind: "placement", note: `${f.data.split("\n").filter((l) => l && !l.startsWith("#")).length} part(s)` });
    } else files.push({ name: preset.gerberArchive ? preset.placementName : `${name}-${preset.placementName}`, data: preset.placementCsv(rows, m, origin), kind: "placement", note: `${rows.length} part${rows.length === 1 ? "" : "s"}` });
  }

  // checks a fabricator's form would bounce
  const holes = boardHoles(m);
  const edge = g.prims.get("Edge.Cuts");
  if (layers.includes("Edge.Cuts") && (!edge || !edge.length)) warnings.push("The board has no outline on Edge.Cuts. A fabricator cannot cut a board without one.");
  if (useAux && !m.settings.auxOrigin[0] && !m.settings.auxOrigin[1]) warnings.push("No drill / place origin is set, so coordinates are measured from the page corner. That is fine for ordering; set one with Place > Drill/Place File Origin for tidier numbers.");
  if (preset.id === "jlcpcb" && lines.some((l) => !l.lcsc && !l.dnp)) warnings.push(`${lines.filter((l) => !l.lcsc && !l.dnp).length} BOM line(s) have no LCSC part number. JLCPCB's assembly page will ask you to pick those parts by hand; add an "LCSC Part #" field to skip that.`);
  if (preset.id === "pcbway" && lines.some((l) => !l.mpn && !l.lcsc && !l.dnp)) warnings.push(`${lines.filter((l) => !l.mpn && !l.lcsc && !l.dnp).length} BOM line(s) have no manufacturer part number ("MPN" field). PCBWay quotes assembly from it.`);

  let bundle = files;
  if (preset.gerberArchive) {
    const inner = await zip(files.filter((f) => f.kind === "gerber" || f.kind === "drill").map((f) => ({ name: f.name, data: f.data })), ctx.date);
    bundle = [{ name: preset.gerberArchive, data: inner, kind: "archive", note: "Gerbers and drill files: upload this one to the order page" } as PackageFile].concat(files.filter((f) => f.kind === "bom" || f.kind === "placement"));
  }
  const bb = outlineBox(edge) || ctx.doc.bbox || [0, 0, 0, 0];
  return { preset, name, files, bundle, warnings, prims: g.prims,
    summary: { layers: g.files.length, copperLayers: m.copper.length, holes: holes.length, platedHoles: holes.filter((h) => h.plated).length, slots: holes.filter((h) => h.slot).length,
      parts: m.footprints.length, placed: rows.length, bomLines: lines.length, width: bb[2] - bb[0], height: bb[3] - bb[1] } };
}

/** The whole package as one archive: <name>-<preset>.zip. */
export async function packageZip(pkg: FabPackage, when?: Date): Promise<{ name: string; data: Uint8Array }> {
  const entries: ZipEntry[] = pkg.bundle.map((f) => ({ name: f.name, data: f.data }));
  return { name: `${pkg.name}-${pkg.preset.id === "kicad" ? "fabrication" : pkg.preset.id}.zip`, data: await zip(entries, when) };
}

/** PCBWay's plugin sends a flat archive with the board files and assembly files. */
async function pcbwayQuoteZip(ctx: FabContext, pkg: FabPackage): Promise<Uint8Array> {
  const setup = setupOf(ctx);
  const specs = boardSpecs(ctx);
  const date = ctx.date || new Date();
  const entries: ZipEntry[] = pkg.files.map(({ name, data }) => ({ name, data }));
  entries.push({ name: `${pkg.name}.d356`, data: reports.d356(ctx, false) });
  entries.push({ name: `${pkg.name}-job.gbrjob`, data: gerberJobFile({
    m: modelOf(ctx), setup, files: pkg.files.flatMap(({ name, layer }) => layer ? [{ name, layer }] : []),
    projectName: pkg.name, guid: projectGuid(pkg.name + ".kicad_pcb"), rev: revisionOf(ctx), version: kicadVersion(ctx.doc),
    date: isoDate(date), thickness: specs.thickness ?? undefined, edge: pkg.prims.get("Edge.Cuts"),
    layerName: (l) => layerDisplayName(ctx.doc, l),
  }) });
  return zip(entries, date);
}

/**
 * ZONE_FILLER::Fill for the zones `ids` (every board zone when null): per zone, the fill outlines and island
 * flags per layer.  Null when the progress reporter cancelled it.
 */
export function fillZones(ctx: FabContext, rules: FillRules, ids: string[] | null, prog?: FillProgress): Promise<ZoneFillResult[] | null> {
  return new ZoneFiller(modelOf(ctx), rules.hatchOffsets ? rules : { ...rules, hatchOffsets: zoneDefaultOffsets(setupNode(ctx.setup)) }).fill(ids, prog);
}

/**
 * The stackup EXPORTER_PCB_VRML reads its colours from: the board's own, or BOARD_STACKUP::BuildDefaultStackupList's
 * (silk screen and solder mask of the enabled layers, one dielectric between each copper pair and at least one), each
 * item's colour "Not specified" unless the file names one.
 */
function vrmlStack(ctx: FabContext): { stackup: VrmlStackItem[]; finish: string } {
  const setup = setupNode(ctx.setup); const rows = stackupRows(setup as unknown as SNode | null);
  const kindOf = (layer: string, dielectric: boolean): VrmlStackItem["kind"] => (dielectric ? "dielectric" : /^[FB]\.SilkS$/.test(layer) ? "silk" : /^[FB]\.Mask$/.test(layer) ? "mask" : "other");
  const ns = (c: string): string => c || "Not specified";
  let stackup: VrmlStackItem[];
  if (rows.length) stackup = rows.filter((r) => !r.sub).map((r) => ({ kind: kindOf(r.layer, r.id !== ""), layer: r.layer, color: ns(r.color) }));
  else {
    const m = modelOf(ctx); const has = (l: string): boolean => m.doc.layers.has(l);
    stackup = [];
    for (const l of ["F.SilkS", "F.Mask"]) if (has(l)) stackup.push({ kind: kindOf(l, false), layer: l, color: "Not specified" });
    for (let i = 0; i < Math.max(1, m.copper.length - 1); i++) stackup.push({ kind: "dielectric", layer: "", color: "Not specified" });
    for (const l of ["B.Mask", "B.SilkS"]) if (has(l)) stackup.push({ kind: kindOf(l, false), layer: l, color: "Not specified" });
  }
  return { stackup, finish: boardFinish(setup as unknown as SNode | null).copperFinish || "None" };
}

/** The board as an ODB++ job (PCB_IO_ODBPP): text files by their path under the job folder. */
export interface OdbJobOptions {
  inch?: boolean; precision?: number; origin?: "absolute" | "aux" | "grid";
  /** the product name as typed (GenLegalEntityName makes the PRODUCT_MODEL_NAME of it) */
  productName?: string;
  /** odbJobOptions: the data set's sections, or those of the Customize... key; null writes every section */
  sections?: Set<string> | null;
  boardMetadata?: boolean; anonymizeNets?: boolean; mpnField?: string; layerOverrides?: OdbLayerOverride[];
}
/** BOARD::GetVariantNames: the board's variants in the order its file holds them. */
export function boardVariantList(ctx: FabContext): string[] {
  const d = ctx.doc as unknown as { boardSetup?: { variants?: Node | null }; variantsNode?: Node | null };
  const vs = (d.boardSetup && d.boardSetup.variants) || d.variantsNode || (typeof ctx.setup === "string" ? (boardHeader(ctx.setup).variants as Node | null) || null : null); const out: string[] = [];
  for (const v of (vs ? vs.slice(1) : []) as unknown[]) if (Array.isArray(v) && v[0] === "variant") { const nm = (v as Node[]).find((x) => Array.isArray(x) && x[0] === "name") as Node | undefined; const s = nm ? String(nm[1]) : ""; if (s && !out.includes(s)) out.push(s); }
  return out;
}
const odbOptions = (ctx: FabContext, o: OdbJobOptions) => ({ inch: !!o.inch, precision: o.precision, origin: o.origin, productModelName: o.productName ? legalEntityName(o.productName) : "",
  sections: o.sections || null, boardMetadata: o.boardMetadata !== false, anonymizeNets: !!o.anonymizeNets, mpnField: o.mpnField || "", layerOverrides: o.layerOverrides || [],
  variantNames: boardVariantList(ctx), variant: ctx.variant && ctx.variant.toLowerCase() !== DEFAULT_VARIANT.toLowerCase() ? ctx.variant : "",
  layers: plottableLayers(ctx.doc), nameOf: (l: string) => layerDisplayName(ctx.doc, l), version: kicadVersion(ctx.doc), date: ctx.date || new Date() });
/** The board as an ODB++ job (PCB_IO_ODBPP::Export over ODB_EXPORT_OPTIONS). */
export function odb(ctx: FabContext, o: OdbJobOptions = {}): OdbResult {
  return writeOdb(modelOf(ctx), setupNode(ctx.setup), odbOptions(ctx, o));
}
/** PreviewOdbMatrix: the matrix rows of the job, the layer overrides left out (the Layers grid shows its own). */
export function odbMatrix(ctx: FabContext, o: OdbJobOptions = {}): OdbMatrixRow[] {
  return writeOdb(modelOf(ctx), setupNode(ctx.setup), { ...odbOptions(ctx, { ...o, layerOverrides: [] }), matrixOnly: true }).matrix || [];
}

/** The board as an IPC-2581 file (PCB_IO_IPC2581). */
export function ipc2581(ctx: FabContext, o: Omit<Ipc2581Options, "layers" | "nameOf" | "boardName" | "version" | "date">): Ipc2581Result {
  return writeIpc2581(modelOf(ctx), setupNode(ctx.setup), { rigidFlex: ctx.rigidFlex || null, ...o, layers: plottableLayers(ctx.doc), nameOf: (l) => layerDisplayName(ctx.doc, l), boardName: projectNameOf(ctx), version: kicadVersion(ctx.doc), date: ctx.date || new Date() });
}
export const odbSections = { legalEntityName, defaults: odbDefaultSections, jobSections: odbJobSections, keyForSelection: odbSectionKeyForSelection, fromKey: sectionSetFromKey, overridableTypes: overridableLayerTypes, referenceName: odbPreviewReferenceName, variantNames: odbVariantNames };
export const ipc2581Sections = { MODES: IPC_MODES, KEYS: IPC_SECTION_KEYS, optional: ipcOptionalSections, required: ipcRequiredSections, recommended: ipcRecommendedSections, resolve: ipcResolveSections };

/** File > Export > Footprint Association (.cmp) File, File > Fabrication Outputs > IPC-D-356, Footprint Report and legacy BOM. */
export const reports = {
  cmp: (ctx: FabContext): string => cmpFile(modelOf(ctx), ctx.date || new Date()),
  legacyBom: (ctx: FabContext): string | null => legacyBom(modelOf(ctx)),
  footprintReport: (ctx: FabContext, mm: boolean, bbox: [number, number]): string => footprintReport(modelOf(ctx), { mm, date: ctx.date || new Date(), version: kicadVersion(ctx.doc), bbox }),
  d356: (ctx: FabContext, skipUnconnected: boolean): string => { const m = modelOf(ctx); return d356(m, { job: projectNameOf(ctx), auxOrigin: m.settings.auxOrigin, skipUnconnected }); },
  /** File > Export > Hyperlynx (ExportBoardToHyperlynxFile) */
  hyperlynx: (ctx: FabContext, fileName: string) => writeHyperlynx(modelOf(ctx), setupOf(ctx), { fileName, layerName: (l) => layerDisplayName(ctx.doc, l) }),
};

/** File > Fabrication Outputs > Assembly Drawing (PDF): one page per side with parts, parts tables and a title block. */
/** File > Fabrication Outputs > Assembly Drawing (PDF): the drawing documents' own "Assembly drawing" template, laid
 *  out for this board and rendered as those drawings are (KiCad's drawing sheet, its font and title block). */
function assemblyDrawing(ctx: FabContext): ItemDoc {
  const tb = (ctx.doc.titleBlock || {}) as { title?: string };
  return newDrawing("assembly", drawingBoard(ctx), { title: tb.title || ctx.projectName || "" });
}
export function assemblyPdf(ctx: FabContext): Uint8Array { return drawingPdf(ctx, assemblyDrawing(ctx)); }
/** What a drawing document reads of the board beside the board itself: thickness, finish, (setup …), project name. */
function drawingInfo(ctx: FabContext): DrawingInfo {
  const specs = boardSpecs(ctx);
  return { projectName: ctx.projectName, thickness: specs.thickness, finish: specs.finish, setup: setupOf(ctx) as unknown as SNode | null };
}
const drawingDoc = (d: ItemDoc | string): ItemDoc => (typeof d === "string" ? parseItemDoc(d, "drawing") : d);
/** The pages of a drawing document (web/domains/pcb/drawing), drawn from the board of the context. */
export function drawing(ctx: FabContext, d: ItemDoc | string, o: DrawingRenderOptions = {}) { return renderDrawing(drawingDoc(d), modelOf(ctx), drawingInfo(ctx), o); }
/** A drawing document as a PDF. */
export function drawingPdf(ctx: FabContext, d: ItemDoc | string, o: DrawingRenderOptions = {}): Uint8Array {
  const dd = drawingDoc(d); const r = renderDrawing(dd, modelOf(ctx), drawingInfo(ctx), o);
  const set = dd.items.get("drawing") as { title?: string } | undefined;
  return writePdf({ pages: r.pages, creator: "PCBNEW", title: (set && set.title) || `${projectNameOf(ctx)} drawing`, subject: "Fabrication and assembly drawing", date: ctx.date || new Date() });
}
/** The board facts a new drawing is laid out for (drawing/format.ts TemplateBoard), and the notes' variables. */
export function drawingBoard(ctx: FabContext) {
  const m = modelOf(ctx); const f = drawingBoardFacts(m, drawingInfo(ctx));
  const D = (globalThis as unknown as { KiCadCanvas?: { drillModel?: { boardProfile(d: unknown): unknown; buildChartModel(d: unknown, p: unknown, s: unknown): { groups: unknown[] }; enumerateDrillSpans(d: unknown): unknown; boardStackup(d: unknown): unknown[] } } }).KiCadCanvas?.drillModel;
  let groups = 0, stack = 0;
  try { if (D) { const doc = ctx.doc as unknown; groups = D.buildChartModel(doc, D.boardProfile(doc), D.enumerateDrillSpans(doc)).groups.length; stack = D.boardStackup(doc).length; } } catch { /* the template guesses */ }
  // a section through the most holes: the board y where the most hole centres line up (0.25 mm bins)
  const bins = new Map<number, number>(); const bin = (y: number) => { const k = Math.round(y * 4); bins.set(k, (bins.get(k) || 0) + 1); };
  for (const v of m.vias) if (v.drill > 0) bin(v.y);
  for (const fp of m.footprints) for (const p of fp.pads) if (p.drill && p.drill.w > 0) bin(p.y);
  let sectionAt: number | null = null, best = 0; for (const [k, n] of bins) if (n > best) { best = n; sectionAt = k / 4; }
  return { box: f.box, top: f.top, bottom: f.bottom, drillGroups: groups, stackRows: stack, bomLines: drawingBomLines(m, "all").length, cavities: (() => { try { const e = embeddedOut(ctx.doc as never); return e ? e.cavities.length : 0; } catch { return 0; } })(), bomTop: drawingBomLines(m, "top").length, bomBottom: drawingBomLines(m, "bottom").length, sectionAt, facts: f };
}
/** The points of the board a drawing's dimension can be tied to. */
export function drawingAnchors(ctx: FabContext) { return drawingAnchorsOf(modelOf(ctx)); }
export const api = { renderSystem, renderHarness, harnessDiagramPlacing, drawing, drawingPdf, drawingBoard, drawingAnchors, drawingPageToBoard, drawingBoardToPage, siCheck: (ctx: FabContext, o?: SiOptions) => siCheck(ctx, o), siSummary,
  siWaveform: (ctx: FabContext, o: WaveOptions) => siWaveform(modelOf(ctx), o), waveSummary, wavePlotSvg, xtalkPlotSvg, siChannel: (ctx: FabContext | null, o: ChannelOptions) => siChannel(ctx ? modelOf(ctx) : null, o), channelSummary, eyePlotSvg,
  ddrTiming: (ctx: FabContext, o?: DdrOptions) => ddrTiming(modelOf(ctx), o), ddrSummary, parseTouchstone, writeTouchstone, amiParams, emTouchstone, checkSignalIntegrity, irDrop: (ctx: FabContext, o: IrOptions) => irDrop(ctx, o), pdnAc: (ctx: FabContext, o: PdnOptions) => pdnAc(modelOf(ctx), o), pdnPlotSvg, pdnBrief, irMapSvg, irSummary, irBestLayer, irRange, irRamp: ramp, backdrillEdits, thermal: (ctx: FabContext, o: ThermalOptions) => thermal(ctx, o), thermalMapSvg, thermalRange, thermalSummary, railCandidates: (ctx: FabContext) => railCandidates(modelOf(ctx)),
  supplyNets: (ctx: FabContext) => supplyNets(modelOf(ctx)), edgeLines: (ctx: FabContext) => edgeLines(modelOf(ctx)), assemblyPdf, assemblyPages: (ctx: FabContext) => drawing(ctx, assemblyDrawing(ctx)).pages, emModel: (ctx: FabContext, o: EmOptions) => emModel(ctx, o), emPlan,  statAreas: (ctx: FabContext, o: Parameters<typeof statAreas>[1]) => ({ ...statAreas(modelOf(ctx), o), stackupThickness: boardStackupThickness(ctx) }), odb, ipc2581, ipc2581Sections, reports, outlineText, loadHinter, preloadHinter, hinterReady, hintedGlyph, hintedCharIndex, odbMatrix, odbSections, boardVariantList, vrmlModels: (ctx: FabContext) => vrmlModels(modelOf(ctx)), writeVrml: (ctx: FabContext, o: VrmlOptions, meshOf: Parameters<typeof writeVrml>[2]) => writeVrml(modelOf(ctx), { ...vrmlStack(ctx), ...o }, meshOf), meshVrml, plotBoard, pluginPlot, drillJob, drillReport, markerParts, pnpGerber, pnpFileName, DEFAULT_VARIANT, variantNames: (variants: Node | null | undefined): string[] => boardVariantNames(variants || null, refCompare), writeSvg, writePdf, writePs, writeDxf, dxfTextString, writePng, paintPage, gerberJobFile, boardPage, plotFileName, outputPath, fillZones, filledZoneNode, storedFill, polyArea, PRESETS, presetById, plottableLayers, layerDisplayName, layerAttrs, protelExtension, model: modelOf, plotGerbers, drillFiles: drill, positions, bom: billOfMaterials, placementCsv, placementAscii, bomCsv,
  jlcPlacement, buildPackage, packageZip, boardSpecs, pcbwayQuoteZip, zip, tar, gzip, crc32, archiveSources, legalEntityName, writeGerber, primPolys };
export type KiCadFabApi = typeof api & { open?: () => void };
// the canvas stores a text's outlines with it when it writes the item (canvas/export.ts ensureRenderCaches)
{ const C = (globalThis as unknown as { KiCadCanvas?: { setRenderCacheWriter?(fn: typeof renderCacheFor): void } }).KiCadCanvas; if (C && C.setRenderCacheWriter) C.setRenderCacheWriter(renderCacheFor); }
(globalThis as unknown as { KiCadFab: KiCadFabApi }).KiCadFab = Object.assign((globalThis as unknown as { KiCadFab?: KiCadFabApi }).KiCadFab || {}, api);
// FreeType for the outline fonts' hinting (fab/freetype.ts): fetched as soon as the writers are, in a page
if (typeof document !== "undefined") void preloadHinter();

/** The rigid-flex notes a fab's order form asks for: each flex stackup, region, stiffener and bend. */
export function rigidFlexReadme(rf: RigidFlexOut): string[] {
  const f = (v: number): string => String(Math.round(v * 1000) / 1000), um = (v: number): string => String(Math.round(v * 1e4) / 10);
  const out = ["RIGID-FLEX FABRICATION NOTES", "", "Rigid areas: the board stackup (see the Gerber job file / IPC-2581 Primary_Stackup).", "Flex regions, stiffeners and bend lines: the RigidFlex Gerber drawing; full stackups in IPC-2581 (StackupZone, BendArea).", ""];
  const seen = new Set<string>();
  for (const z of rf.zones) {
    const t = z.stackup;
    if (!seen.has(t.name)) { seen.add(t.name); out.push(`Flex stackup "${t.name}"${t.dynamic ? " (dynamic flex)" : ""}: copper ${t.layers.join(", ")} at ${um(t.copper)} um each, ${t.coreMaterial} core ${um(t.core)} um (Er ${t.epsilonR}), ${t.coverlayMaterial} ${um(t.coverlayTop)} um top / ${um(t.coverlayBottom)} um bottom; total ${f(z.thickness)} mm.`); }
  }
  for (const z of rf.zones) out.push(`Flex region "${z.name}": ${z.poly.length} corners, from (${f(z.poly[0][0])}, ${f(z.poly[0][1])}) mm.`);
  for (const t of rf.stiffeners) out.push(`Stiffener: ${t.spec.material} ${f(t.spec.thickness)} mm on the ${t.spec.side}.`);
  rf.bends.forEach((b, i) => out.push(`Bend ${i + 1}: inner radius ${f(b.spec.radius)} mm, ${f(b.spec.angle)} degrees, inside of the bend on the ${b.spec.inner}${b.line ? `, bend line (${f(b.line.a[0])}, ${f(b.line.a[1])}) to (${f(b.line.b[0])}, ${f(b.line.b[1])}) mm` : ""}.`));
  out.push("", "Coordinates are board coordinates in mm (Y down), as in the design files.");
  return out;
}
