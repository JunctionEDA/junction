// pcb-tools/engine-route.ts — the interactive router and the track dragger on KiCad's own engine.
//
// With the KiCad engine running (on by default; engine/bridge.ts) the Route tools and the inline
// drag do not run the TypeScript router: every event of ROUTER_TOOL's loop goes to the engine as one command
// (pcbnew/router/pns_headless_session.cpp: KiCad's PNS router on the engine's board, the same code the desktop
// runs) and the answer says what to show: the head, the lines the shove pushed, the collisions, the items to
// leave out, the sizes.  A routing commit comes back as the collaboration protocol's wire changes and is
// committed to the document as one undo step, so collaborators, undo and the tests see it like any edit.
//
// The engine lives in a worker, so commands are asynchronous: they run strictly in order and pointer moves
// that pile up behind a running command are folded into the latest one.  S.route (or S.drag) holds a stand-in
// marked `engine` while the engine routes, so the rest of the tools see "the router is busy" as before.
import type { NetRef, PcbCtx, Pt, Route, TrackDrag, ViaPlan } from "./types";
type KChange = Parameters<PcbCtx["commit"]>[0][number];
import { highlightIds } from "./actions";
import { appGlobal, editorState, netlistCached, sizesOf } from "./app-state";
import { copperOf } from "./dialogs";
import { netHighlightIds, netTable } from "./netlist";
import { ring } from "./overlay";
import { MAGNETIC_NEVER, magneticOption } from "./snap-pairs";
import { CLEARANCE_MODE, HALO_COLOR, HALO_FILL_ALPHA, HALO_STROKE_ALPHA, S, saturated } from "./state";
import { color } from "./util";

/** One thing the router shows (PNS_HEADLESS_IFACE::DisplayItem): lengths in nm. */
export interface EnginePreviewItem {
  k: "line" | "via" | "solid" | "path" | "rat"; layer?: string; layer2?: string; w?: number; pts?: number[]; clr?: number; head?: boolean; coll?: boolean; semi?: boolean; edit?: boolean;
  id?: string; net?: string; arc?: number[]; at?: [number, number]; d?: number; drill?: number; polys?: number[][]; importance?: number;
}
/** PNS_HEADLESS_SESSION::status. */
export interface EngineAnswer {
  ok: boolean; state: "idle" | "route" | "drag" | "tune"; activeLayer: string; error?: string; finished?: boolean; changes?: KChange[];
  cursor?: [number, number]; startItem?: string; endItem?: string; layer?: string; placingVia?: boolean; nets?: string[];
  sizes?: { width: number; widthSource: string; clearance: number; clearanceSource: string; viaDiameter: number; viaDrill: number; dpWidth: number; dpGap: number; dpWidthSource: string; dpGapSource: string };
  start?: [number, number]; end?: [number, number]; placed?: boolean; violatesDrc?: boolean;
  preview?: { items: EnginePreviewItem[]; hidden: string[] };
}
type Cmd = Record<string, unknown> & { op: string };
/** The engine's ratsnest (jx_ratsnest): per edge [net code, x1, y1, x2, y2, visible] in nm, and each end's item. */
export interface EngineRatsnestAnswer { names: Record<string, string>; edges: number[]; ends?: [string, string, string[]][]; unconnected: number }
interface EngineApi { usable?(): boolean; route?(cmd: Cmd): Promise<EngineAnswer | null>; ratsnest?(): Promise<EngineRatsnestAnswer | null> }

const NM = 1e6;
const nm = (v: number) => Math.round(v * NM);
const mm = (v: number) => v / NM;
const api = (): EngineApi | null => appGlobal(() => (editorState() as unknown as { engine?: EngineApi }).engine || null, null);
/** A stand-in for tests: the engine API to use instead of the editor's (null puts the editor's back). */
let apiOverride: EngineApi | null = null;
export function setEngineRouterApi(a: EngineApi | null) { apiOverride = a; }
const engine = (): EngineApi | null => apiOverride || api();

/** Whether the Route tools and the inline drag run on KiCad's engine. */
export function engineRouting(): boolean { const a = engine(); return !!(a && a.route && a.usable && a.usable()); }
/** The engine's ratsnest of the board as it is now (after the changes still on their way), or null. */
export async function engineRatsnestNow(): Promise<EngineRatsnestAnswer | null> { const a = engine(); return a && a.ratsnest ? a.ratsnest() : null; }
/** S.route is the engine's stand-in. */
export const engineRoute = (rt: Route | null | undefined): boolean => !!(rt && (rt as { engine?: boolean }).engine);
/** S.drag is the engine's stand-in. */
export const engineDrag = (d: TrackDrag | null | undefined): boolean => !!(d && d.engine);

const X = {
  queue: [] as { cmd: Cmd; ctx: PcbCtx; done(a: EngineAnswer | null): void; raw?: boolean }[],
  running: false,
  /** a start or a drag was sent and is not answered yet: further clicks wait for it */
  starting: false,
  /** the engine is routing or dragging */
  active: false,
  last: null as EngineAnswer | null,
  /** the pointer as the tools last saw it: the raw position and the modifier keys (the engine snaps itself) */
  raw: null as Pt | null, shift: false, ctrl: false,
  /** the rest of this route joins the previous undo step (ROUTER::ContinueFromEnd: APPEND_UNDO) */
  amend: false,
  originalLayer: null as string | null,
  /** the context of the last command (for a cancel that comes without one) */
  ctx: null as PcbCtx | null,
  keepHighlight: false,
  clickT: 0, clickAt: [0, 0] as Pt,
  /** what the engine last showed with no route going (a refused start's collisions) */
  idlePreview: null as EngineAnswer["preview"] | null,
};
const DBL_MS = 350;

/** The pointer for the next command (the tools call this on every move and press). */
export function engineNotePointer(raw: Pt | null, ev?: { shiftKey?: boolean; ctrlKey?: boolean; metaKey?: boolean } | null) {
  if (raw) X.raw = raw.slice();
  if (ev) { X.shift = !!ev.shiftKey; X.ctrl = !!(ev.ctrlKey || ev.metaKey); }
}

/** ROUTING_SETTINGS by its parameter names, as the Interactive Router Settings dialog holds them. */
function settingsOf(): Record<string, number | boolean> {
  const out: Record<string, number | boolean> = {};
  for (const [k, v] of Object.entries(S.rs as unknown as Record<string, unknown>)) if (typeof v === "boolean" || (typeof v === "number" && isFinite(v))) out[k] = v;
  return out;
}
/** What the desktop keeps in the frame: the active layer and pair, the layers shown, the grid, magnetic snapping, the size selection. */
function editorOf(ctx: PcbCtx): Record<string, unknown> {
  const R = sizesOf(ctx); const copper = copperOf(ctx.doc);
  const hidden = appGlobal(() => editorState()!.hiddenLayers as Set<string> | null, null);
  const ro = appGlobal(() => (editorState() as unknown as { renderOpts?: { highContrast?: boolean } }).renderOpts || null, null);
  const gx = ctx.gridPitch || 0, gy = ctx.gridPitchY || gx;
  const active = (S.route && engineRoute(S.route) ? R.activeLayer : null) || S.layer || R.activeLayer || copper[0];
  const out: Record<string, unknown> = {
    activeLayer: active, layerPair: [R.layerPair[0], R.layerPair[1]],
    visibleLayers: copper.filter((l) => !(hidden && hidden.has(l))),
    highContrast: !!(ro && ro.highContrast),
    magneticPads: magneticOption("pads") !== MAGNETIC_NEVER, magneticTracks: magneticOption("tracks") !== MAGNETIC_NEVER,
    trackIndex: R.trackIndex, viaIndex: R.viaIndex, useCustomTrackVia: !!R.useCustomTrackVia,
    customTrackWidth: nm(R.customTrackWidth), customViaSize: nm(R.customVia.diameter), customViaDrill: nm(R.customVia.drill),
    diffPairIndex: R.diffPairIndex, useCustomDiffPair: !!R.useCustomDiffPair,
    customDiffPair: { width: nm(R.customDiffPair.width), gap: nm(R.customDiffPair.gap), viaGap: nm(R.diffPairViaGapSameAsGap ? R.customDiffPair.gap : R.customDiffPair.via_gap) },
    useConnectedWidth: !!R.useConnectedWidth, tempOverride: !!R.tempOverride,
  };
  if (gx > 0) out.grid = { size: [nm(gx), nm(gy)], origin: [nm(R.gridOrigin[0]), nm(R.gridOrigin[1])], snap: true };
  return out;
}
function pointer(p?: Pt | null): Record<string, unknown> {
  const q = p || X.raw; const out: Record<string, unknown> = { shift: X.shift, ctrl: X.ctrl, noGrid: X.ctrl };
  if (q) { out.x = nm(q[0]); out.y = nm(q[1]); }
  return out;
}

/**
 * Queue one command.  A "move" that is still waiting is replaced by a newer one (the mouse only matters where it
 * is now).  The answer has been applied to the tools' state when the promise resolves.
 */
export function engineSend(ctx: PcbCtx, cmd: Cmd, at?: Pt | null, o?: { raw?: boolean } | null): Promise<EngineAnswer | null> {
  const full: Cmd = Object.assign({}, pointer(at), cmd, { settings: settingsOf(), editor: editorOf(ctx) });
  X.ctx = ctx; const raw = !!(o && o.raw);
  return new Promise((done) => {
    const tail = X.queue[X.queue.length - 1];
    // a pointer move still waiting is replaced by the newer one (the tuner's moves and hovers too)
    const moving = (c: Cmd) => c.op === "move" || (c.op === "tune" && (c.step === "move" || c.step === "hover"));
    if (moving(cmd) && tail && tail.cmd.op === cmd.op && moving(tail.cmd) && tail.cmd.step === cmd.step) { tail.done(null); X.queue[X.queue.length - 1] = { cmd: full, ctx, done, raw }; }
    else X.queue.push({ cmd: full, ctx, done, raw });
    void pump();
  });
}
async function pump(): Promise<void> {
  if (X.running) return; X.running = true;
  try {
    while (X.queue.length) {
      const job = X.queue.shift()!; const e = engine();
      // a move queued behind the click that ended the route has nothing to move
      if (job.cmd.op === "move" && !X.active && !X.starting) { job.done(null); continue; }
      let a: EngineAnswer | null = null;
      try { a = e && e.route ? await e.route(job.cmd) : null; } catch (err) { console.warn("engine route:", err); a = null; }
      if (!job.raw) try { apply(job.ctx, job.cmd, a); } catch (err) { console.warn("engine route:", err); }
      job.done(a);
    }
  } finally { X.running = false; }
}
/** Commands still waiting or running. */
export const engineRouteBusy = () => X.running || X.queue.length > 0;
/** Resolves when every queued command has been answered (the tests wait on this). */
export async function engineRouteSettled(): Promise<void> { while (X.running || X.queue.length) await new Promise((r) => setTimeout(r, 0)); }

function netRef(ctx: PcbCtx, name: string | undefined): NetRef {
  if (!name) return { code: 0, name: "" } as NetRef;
  return netTable(ctx.doc).byName.get(name) || ({ code: 0, name } as NetRef);
}
function highlight(ctx: PcbCtx, keys: string[]) {
  const ids = new Set<string>(); const nl = netlistCached(ctx.doc);
  for (const k of keys) if (k) for (const id of netHighlightIds(ctx.doc, k, nl)) ids.add(id);
  if (ids.size) highlightIds(ctx, ids);
}
function unhighlight(ctx: PcbCtx, key: string) {
  if (X.keepHighlight && key && S.highlightNet === key) highlightIds(ctx, netHighlightIds(ctx.doc, key, netlistCached(ctx.doc)));
  else { S.highlightNet = null; highlightIds(ctx, null); }
}

/** The engine's answer onto the tools' state: commit what the router committed, then show what it shows. */
function apply(ctx: PcbCtx, cmd: Cmd, a: EngineAnswer | null) {
  const starting = cmd.op === "start" || cmd.op === "drag";
  if (starting) X.starting = false;
  if (!a) {   // the engine is gone: the stand-ins go with it
    if (X.active || starting) ctx.toast("The KiCad engine stopped. Start the route again.");
    drop(ctx, null); return;
  }
  if (a.changes && a.changes.length && !ctx.viewOnly) {
    // the engine's commit rebuilt the teardrops of what it routed and sent them along (SKIP_TEARDROPS here)
    ctx.commit(Object.assign(a.changes, { skipTeardrops: true }), "Routing", X.amend ? { amend: true } : undefined);
    if (cmd.op === "continue") X.amend = true;   // HasPlacedAnything: what follows joins this undo step
  } else if (cmd.op === "continue" && a.state === "route" && X.amend) X.amend = true;
  if (a.error) ctx.toast(a.error);
  X.last = a;
  const R = sizesOf(ctx);
  if (a.state === "route") {
    X.idlePreview = null;
    const nets = a.nets || []; const net = netRef(ctx, nets[0]); const dp = cmd.mode === "diffpair" || (S.route && engineRoute(S.route) ? !!S.route.dp : nets.length > 1);
    const sz = a.sizes; const width = sz ? mm(dp ? sz.dpWidth : sz.width) : 0;
    const start: Pt = a.start ? [mm(a.start[0]), mm(a.start[1])] : [0, 0], end: Pt = a.end ? [mm(a.end[0]), mm(a.end[1])] : start.slice();
    const cur: Pt = a.cursor ? [mm(a.cursor[0]), mm(a.cursor[1])] : end.slice();
    let rt = S.route && engineRoute(S.route) ? S.route : null;
    if (!rt) {
      X.active = true; X.keepHighlight = !!net.name && S.highlightNet === net.name;
      rt = { start: start.slice(), startLayer: a.layer || S.layer, startKind: a.startItem ? "item" : null, last: start, target: end, cursor: cur, head: [start.slice()], els: [], reached: true,
        net, netKey: net.name || "", layer: a.layer || S.layer, width, diagFirst: false, clickT: X.clickT, clickAt: X.clickAt.slice(), stages: [], split: null, startIds: [], ratline: null, placingVia: null,
        chained: false, collisions: null, shove: null, tracer: null as unknown as Route["tracer"], keepHighlight: X.keepHighlight, originalLayer: X.originalLayer || S.layer } as Route;
      (rt as { engine?: boolean }).engine = true;
      S.route = rt;
    }
    rt.last = start; rt.target = end; rt.cursor = cur; rt.head = [start.slice(), end.slice()];
    rt.net = net; rt.netKey = net.name || ""; rt.width = width; rt.layer = a.layer || rt.layer;
    rt.dp = dp; if (dp && nets[1]) { rt.netN = netRef(ctx, nets[1]); rt.netKeyN = nets[1]; }
    rt.placingVia = a.placingVia ? ({ type: "through", toLayer: a.activeLayer, span: [], diameter: sz ? mm(sz.viaDiameter) : 0, drill: sz ? mm(sz.viaDrill) : 0 } as ViaPlan) : null;
    if (sz) { rt.clearance = mm(sz.clearance); rt.clearanceSource = sz.clearanceSource; rt.widthSource = dp ? sz.dpWidthSource : sz.widthSource; }
    (rt as { placed?: boolean }).placed = !!a.placed;
    // the frame's active layer is the layer a via leads to; the route itself is on its own layer
    S.layer = rt.layer; if (R.activeLayer !== a.activeLayer) R.setActiveLayer(a.activeLayer);
    highlight(ctx, [rt.netKey, rt.netKeyN || ""]);
  } else if (a.state === "drag") {
    X.idlePreview = null; X.active = true;
    const D = S.drag && engineDrag(S.drag) ? S.drag : null;
    if (D) {
      if (a.cursor) D.cursor = [mm(a.cursor[0]), mm(a.cursor[1])]; D.violatesDrc = !!a.violatesDrc;
      if (cmd.op === "drag" && D.pendingMove) { D.pendingMove = null; void engineSend(ctx, { op: "move" }); }   // the mouse moved while the drag was starting
    }
  } else {
    X.idlePreview = !a.ok && a.preview && a.preview.items.length ? a.preview : null;
    drop(ctx, a);
  }
  ctx.requestRender();
}
/** route-selected.ts's next route, handed over at load (RouteSelected: the next item when one ends). */
let routeDone: ((ctx: PcbCtx) => unknown) | null = null;
export function setEngineRouteDone(fn: (ctx: PcbCtx) => unknown) { routeDone = fn; }
/** The route or drag is over (finished, cancelled, refused or lost): the stand-ins go, the frame's layer comes back. */
function drop(ctx: PcbCtx, a: EngineAnswer | null) {
  const R = sizesOf(ctx); const rt = S.route && engineRoute(S.route) ? S.route : null; const D = S.drag && engineDrag(S.drag) ? S.drag : null;
  const was = X.active; X.active = false; X.amend = false;
  if (rt) {
    S.route = null;
    const back = (a && a.activeLayer) || rt.originalLayer || S.layer;   // finishInteractive: SetActiveLayer( m_originalActiveLayer )
    S.layer = back; R.setActiveLayer(back);
    unhighlight(ctx, rt.netKey); R.endRoute();
    if (S.routeQueue && routeDone) { const next = routeDone; Promise.resolve().then(() => next(ctx)); }   // RouteSelected: the next one
  }
  if (D) { S.drag = null; unhighlight(ctx, String(D.netKey || "")); if (D.tool) ctx.setTool("select"); }
  if (was || rt || D) X.last = a && !a.ok ? a : null;
  X.originalLayer = null;
}

// ---------------------------------------------------------------- the Route tools (ROUTER_TOOL::MainLoop / performRouting)
/** A click of the Route tools: the start of a route, or the next corner (a double click ends it). */
export function engineRouteClick(ctx: PcbCtx, raw: Pt | null, opts?: { enter?: boolean } | null) {
  S.violations = null;
  const now = Date.now(); const p = raw || X.raw; if (!p) return;
  if (X.starting) return;
  if (!S.route) {
    X.starting = true; X.originalLayer = S.layer; X.amend = false; X.clickT = now; X.clickAt = p.slice();
    void engineSend(ctx, { op: "start", mode: S.modTool === "routediff" ? "diffpair" : "single" }, p);
    return;
  }
  const dbl = !(opts && opts.enter) && now - X.clickT < DBL_MS && Math.hypot(p[0] - X.clickAt[0], p[1] - X.clickAt[1]) < 0.3;
  X.clickT = now; X.clickAt = p.slice();
  void engineSend(ctx, { op: dbl ? "finish" : "fix" }, p);
}
/** The pointer moved while routing or dragging. */
export function engineRouteMove(ctx: PcbCtx) {
  if (!X.active || !X.raw) return;
  void engineSend(ctx, { op: "move" });
}
/** End (End / double click fix the head first), Escape, Backspace, F, Ctrl+E, / while routing. */
export function engineRouteOp(ctx: PcbCtx, op: "finish" | "cancel" | "undo" | "attemptFinish" | "continue" | "posture" | "sizes" | "refresh", extra?: Record<string, unknown>): boolean {
  if (!X.active && !X.starting) return false;
  if (op === "cancel") { S.violations = null; S.routeQueue = null; }
  void engineSend(ctx, Object.assign({ op }, extra || {}));
  return true;
}
/** V and the via commands while routing: arm (or take off) a via; `target` is the layer it leads to. */
export function engineRouteVia(ctx: PcbCtx, type?: string, target?: string | null): boolean {
  if (!X.active) return false;
  const cmd: Cmd = { op: "via", type: type || "through" }; if (target) cmd.target = target;
  void engineSend(ctx, cmd); return true;
}
/** A layer change while routing (handleLayerSwitch): `to` is a layer name, "next", "prev" or "toggle". */
export function engineRouteLayer(ctx: PcbCtx, to: string): boolean {
  if (!X.active) return false;
  void engineSend(ctx, { op: "layer", to }); return true;
}
/** The tools dropped the route or the drag themselves (another tool, a document switch): the engine lets go too. */
export function engineRouteGuard(ctx: PcbCtx | null) {
  if (!X.active || X.starting || !ctx) return;
  const held = (S.route && engineRoute(S.route)) || (S.drag && engineDrag(S.drag));
  if (held) return;
  X.active = false; X.amend = false; X.last = null;
  void engineSend(ctx, { op: "cancel" });
}

/** cancelOps: the tools put everything down at once (Escape, another tool, a document switch); the router ends too. */
export function engineLetGo(ctx: PcbCtx | null) {
  if (!X.active && !X.starting) return;
  if (S.drag && engineDrag(S.drag) && S.drag.ending) return;   // the drag's fix or cancel is on its way: the engine ends it itself
  X.active = false; X.amend = false; X.last = null; X.idlePreview = null;
  const c = ctx || X.ctx; if (c) void engineSend(c, { op: "cancel" });
}

// ---------------------------------------------------------------- ROUTER_TOOL::InlineDrag
/** Start dragging tracks / vias (the nearest to the grab point leads); `how` as inline-drag.ts's. */
export function engineBeginDrag(ctx: PcbCtx, ids: string[], grab: Pt, free: boolean, how: string, netKey: string): boolean {
  if (X.starting || X.active) return false;
  X.starting = true; X.keepHighlight = !!netKey && S.highlightNet === netKey;
  S.violations = null;
  const D = { subs: [], tool: how === "tool", bySelect: how !== "tool", moved: false, cursor: grab.slice(), appSel: how === "app", engine: true, netKey } as unknown as TrackDrag;
  S.drag = D; if (netKey) highlight(ctx, [netKey]);
  void engineSend(ctx, { op: "drag", ids, mode: free ? "free" : "45" }, grab).then((a) => {
    if (a && a.state === "drag") return;
    if (S.drag === D) { S.drag = null; unhighlight(ctx, netKey); if (D.tool) ctx.setTool("select"); ctx.requestRender(); }
  });
  return true;
}
export function engineDragMove(ctx: PcbCtx, raw: Pt) {
  const D = S.drag; if (!D || !engineDrag(D)) return;
  X.raw = raw.slice(); D.moved = true;
  if (X.active) void engineSend(ctx, { op: "move" });
  else D.pendingMove = raw.slice();
}
/** The drag ends: commit (Ctrl commits one in violation, as the desktop's forced fix) or put everything back. */
export function engineFinishDrag(ctx: PcbCtx, commit: unknown, force: boolean): boolean {
  const D = S.drag; if (!D || !engineDrag(D)) return false;
  const go = commit && D.moved && !ctx.viewOnly;
  if (force) X.ctrl = true;
  // the button is up: until the engine answers, the stand-in is not a drag by the mouse button any more (the editor
  // would read the next pointer move as a lost release and cancel a drag that has already ended)
  const bySelect = D.bySelect; D.bySelect = false; D.ending = true;
  void engineSend(ctx, { op: go ? "fix" : "cancel" }).then((a) => {
    D.ending = false;
    // a refused fix leaves the dragger running on the desktop until the next click; a drag by the mouse button has none, so it is let go
    if (a && a.state === "drag" && bySelect) void engineSend(ctx, { op: "cancel" });
    if (D.appSel && ctx.setSelection && ctx.selection) ctx.setSelection(Array.from(ctx.selection));
  });
  return !!go;
}

// ---------------------------------------------------------------- the preview (ROUTER_PREVIEW_ITEM)
const clearanceMode = () => (typeof S.trackClearance === "number" ? S.trackClearance : CLEARANCE_MODE.ROUTING_VIA);
function strokePts(c: CanvasRenderingContext2D, pts: number[]) {
  if (pts.length < 4) return; c.beginPath(); c.moveTo(mm(pts[0]), mm(pts[1]));
  for (let i = 2; i + 1 < pts.length; i += 2) c.lineTo(mm(pts[i]), mm(pts[i + 1]));
  c.stroke();
}
function pathPolys(c: CanvasRenderingContext2D, polys: number[][]) {
  c.beginPath();
  for (const pts of polys) { if (pts.length < 6) continue; c.moveTo(mm(pts[0]), mm(pts[1])); for (let i = 2; i + 1 < pts.length; i += 2) c.lineTo(mm(pts[i]), mm(pts[i + 1])); c.closePath(); }
}
/** The layer (or net) colour of a preview item (ROUTER_PREVIEW_ITEM::getLayerColor). */
function itemColor(it: EnginePreviewItem): string {
  const layer = it.layer || "F.Cu";
  if (it.net && S.netColorMode === "all" && S.ratsnestColors && /\.Cu$/.test(layer)) { const c = S.ratsnestColors.get(it.net); if (c) return c; }
  return color(layer);
}
/** What the engine's router shows: the head saturated, the rest at 0.8, collisions green over a clearance halo. */
export function drawEngineRoute(c: CanvasRenderingContext2D, ctx: PcbCtx, px: number) {
  const pv = X.active && X.last && X.last.preview ? X.last.preview : X.idlePreview; if (!pv) return;
  drawEnginePreview(c, pv, px);
}
/** The router's preview items (ROUTER_PREVIEW_ITEM): the route, a drag, the tuner's tuned path. */
export function drawEnginePreview(c: CanvasRenderingContext2D, pv: NonNullable<EngineAnswer["preview"]>, px: number) {
  const mode = clearanceMode(); const drag = !!(S.drag && engineDrag(S.drag));
  c.save(); c.lineCap = "round"; c.lineJoin = "round";
  for (const it of pv.items) {
    const clr = mm(it.clr || 0);
    if (it.k === "line" && it.pts) {
      const w = Math.max(mm(it.w || 0), px);
      if (it.coll) {   // ROUTER::markViolations: the obstacle with its clearance halo, in green
        c.globalAlpha = HALO_FILL_ALPHA; c.strokeStyle = HALO_COLOR; c.lineWidth = w + 2 * clr; strokePts(c, it.pts);
        c.globalAlpha = 1; c.strokeStyle = "#00FF00"; c.lineWidth = w; strokePts(c, it.pts); continue;
      }
      const halo = it.head ? mode >= CLEARANCE_MODE.ROUTING : drag && it.edit ? mode >= CLEARANCE_MODE.ROUTING_EDITING : false;
      if (halo && clr > 0) { c.globalAlpha = HALO_STROKE_ALPHA; c.strokeStyle = HALO_COLOR; c.lineWidth = w + 2 * clr; strokePts(c, it.pts); }
      c.globalAlpha = it.semi ? 0.6 : 0.8; c.strokeStyle = it.head ? saturated(itemColor(it)) : itemColor(it); c.lineWidth = w; strokePts(c, it.pts);
    } else if (it.k === "via" && it.at) {
      const at: Pt = [mm(it.at[0]), mm(it.at[1])], d = mm(it.d || 0), drill = mm(it.drill || 0);
      if (it.coll) { c.globalAlpha = HALO_FILL_ALPHA; c.fillStyle = HALO_COLOR; c.beginPath(); c.arc(at[0], at[1], d / 2 + clr, 0, 2 * Math.PI); c.fill(); c.globalAlpha = 1; c.strokeStyle = "#00FF00"; c.lineWidth = Math.max((d - drill) / 2, px); ring(c, at, (d + drill) / 4); continue; }
      if ((it.head || it.edit) && clr > 0 && mode >= CLEARANCE_MODE.ROUTING_VIA) { c.globalAlpha = HALO_FILL_ALPHA; c.fillStyle = HALO_COLOR; c.beginPath(); c.arc(at[0], at[1], d / 2 + clr, 0, 2 * Math.PI); c.fill(); }
      c.globalAlpha = 0.8; c.strokeStyle = "rgb(179, 179, 179)"; c.lineWidth = Math.max((d - drill) / 2, px); ring(c, at, (d + drill) / 4);
    } else if (it.k === "solid" && it.polys) {
      if (it.coll && clr > 0) { c.globalAlpha = HALO_FILL_ALPHA; c.strokeStyle = HALO_COLOR; c.lineWidth = 2 * clr; pathPolys(c, it.polys); c.stroke(); c.fillStyle = HALO_COLOR; c.fill(); }
      c.globalAlpha = it.coll ? 1 : it.semi ? 0.4 : 0.8; c.fillStyle = it.coll ? "#00FF00" : itemColor(it); pathPolys(c, it.polys);
      if (it.layer === "Edge.Cuts") { c.strokeStyle = c.fillStyle as string; c.lineWidth = Math.max(px, 0.05); c.stroke(); } else c.fill();
    } else if (it.k === "path" && it.pts) {
      c.globalAlpha = 0.8; c.strokeStyle = (it.importance || 0) >= 1 ? "rgb(255, 255, 0)" : "rgb(255, 255, 255)"; c.lineWidth = px; strokePts(c, it.pts);
    } else if (it.k === "rat" && it.pts && S.showRatsnest) {
      c.globalAlpha = 1; c.strokeStyle = S.ratsnestColors && it.net && S.netColorMode && S.netColorMode !== "off" && S.ratsnestColors.get(it.net) || "rgba(128, 252, 255, 0.75)"; c.lineWidth = px; strokePts(c, it.pts);
    }
  }
  c.restore();
}
/** The board items the canvas leaves out while the router shows them elsewhere (ROUTER_IFACE::HideItem). */
export function engineHiddenIds(): Set<string> | null {
  if (!X.active || !X.last || !X.last.preview || !X.last.preview.hidden.length) return null;
  return new Set(X.last.preview.hidden);
}
/** The last answer (the status bar's sizes, the tests). */
export const engineRouteState = () => X.last;
