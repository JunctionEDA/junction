// Sketch Route, Route Bus and Sketch Placement — the editor side.  The person draws a rough line over the board
// (pcb-tools/sketch-tool.ts); the board engine plans what follows it (pcbnew/analysis/sketch_route.cpp, the kinds
// sketch_route and sketch_place: the same C++ the desktop runs); the result goes through the editor's ordinary commit,
// one undo step, sent to everyone in the session as normal edits.  Nothing here plans anything.
import { placementChanges } from "./place";
import "../../../shared/components/kselect";   // <k-select>, the themed drop-down these use in place of <select>

/* eslint-disable @typescript-eslint/no-explicit-any */
const root = globalThis as any;
const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? "" : "s"}`;
const CHUNK = 600;
type Pt = [number, number];
// the editor bundle's engine bridge (this module is bundled apart, in autoroute.js: never import engine/bridge here)
type EngineApi = { analysis(r: Record<string, unknown>): Promise<Record<string, unknown> | null>; hasAnalysis(kind: string): boolean };
const engineApi = (): EngineApi | null => { try { return (root.CollabEditor && root.CollabEditor.engine && root.CollabEditor.engine.hasAnalysis) ? root.CollabEditor.engine as EngineApi : null; } catch { return null; } };
const NO_ENGINE = "runs on the board engine, which is not loaded in this editor yet. Try again in a moment.";

export interface SketchRouteResult { items: any[]; total: number; routed: number; failed: { net: string; reason: string }[]; segments?: number; vias?: number; bus?: { layer: string; nets: string[]; width: number; gap: number; centre: Pt[] }; members?: any[]; notes?: string[]; error?: string }
export interface SketchPlaceResult { mode: "line" | "area"; placements: { ref: string; id: string; x: number; y: number; rot: number; side: string }[]; unplaced: string[]; unknown: string[]; notes: string[]; error?: string }

/**
 * The nets the selection asks for: a pad picked on its own, a track or a via gives its net; a whole footprint gives
 * the nets that still have a connection to make at one of its pads, without the poured ones (a ground pad is the
 * pour's to connect).  Empty: the engine takes the connections whose ends lie at the ends of the sketch.
 */
export function sketchNets(ctx: any): string[] {
  const P = root.PcbTools, K = ctx.K || root.KiCadCanvas, doc = ctx.doc; const out = new Set<string>(); const table = P.netTable(doc);
  const pcb = root.CollabTools && root.CollabTools.pcb;
  for (const key of (pcb && pcb.selectedPadKeys ? pcb.selectedPadKeys() : []) as string[]) {
    const i = key.lastIndexOf("#"); const it = doc.items.get(key.slice(0, i)); if (!it) continue;
    const pad = K.kids(it.node, "pad")[+key.slice(i + 1)]; const k = pad ? table.key(P.netOf(pad)) : ""; if (k) out.add(k);
  }
  const ids: Set<string> = P.selectionIds(ctx); if (!ids.size) return Array.from(out);
  const poured = new Set<string>(); for (const it of doc.items.values()) if (it.kind === "zone") { const k = table.key(P.netOf(it.node)); if (k) poured.add(k); }
  let rats: any[] | null = null;
  for (const id of ids) {
    const it = doc.items.get(id); if (!it) continue;
    if (it.kind === "footprint") { rats = rats || P.ratsnest(doc); for (const l of rats!) if ((l.ids[0] === id || l.ids[1] === id) && !poured.has(l.net)) out.add(l.net); }
    else if (it.kind === "segment" || it.kind === "arc" || it.kind === "via") { const k = table.key(P.netOf(it.node)); if (k) out.add(k); }
  }
  return Array.from(out);
}

/** The engine's plan as the editor's changes. */
function changesOf(ctx: any, items: any[]): any[] {
  const P = root.PcbTools, doc = ctx.doc; const table = P.netTable(doc);
  const netObj = (name: string) => (name ? table.byName.get(name) || { code: 0, name } : null);
  return items.map((i) => P.addedChange(doc, i.kind === "via"
    ? P.viaNode(doc, i.x, i.y, i.size, i.drill, netObj(i.netName), i.span && i.span.length ? i.span : null)
    : P.segmentNode(doc, [i.x1, i.y1], [i.x2, i.y2], i.width, i.layer, netObj(i.netName)), netObj(i.netName)));
}

/** Route along a sketch and commit (headless: also what other tools call).  Null when the engine cannot run it. */
export async function sketchRoute(ctx: any, o: { path: Pt[]; nets?: string[]; layer?: string; mode?: "auto" | "bus" | "free"; gap?: number; width?: number }): Promise<SketchRouteResult | null> {
  const e = engineApi(); if (!e || !e.hasAnalysis("sketch_route") || !ctx.doc || ctx.viewOnly) return null;
  const doc = ctx.doc;
  const a = await e.analysis({ kind: "sketch_route", path: o.path, nets: o.nets && o.nets.length ? o.nets : undefined, layer: o.layer, mode: o.mode, gap: o.gap, width: o.width }) as unknown as SketchRouteResult | null;
  if (!a) return null;
  if (a.error && !(a.items && a.items.length)) return a;
  if (doc !== (ctx.liveDoc ? ctx.liveDoc() : doc)) return Object.assign(a, { items: [], error: "The board changed while the route was planned; nothing was laid." });
  const changes = changesOf(ctx, a.items || []);
  for (let i = 0; i < changes.length; i += CHUNK) ctx.commit(changes.slice(i, i + CHUNK), "sketch route");
  if (ctx.requestRender) ctx.requestRender();
  return a;
}
export function sketchRouteText(r: SketchRouteResult, bus: boolean): string {
  const what = bus ? "Route Bus" : "Sketch Route";
  if (r.error && !(r.items && r.items.length)) return `${what}: ${r.error}`;
  let t = `${what}: ${r.routed} of ${plural(r.total, "net")} routed, ${plural(r.segments || 0, "track segment")}, ${plural(r.vias || 0, "via")}`;
  if (r.failed && r.failed.length) t += `. Left open: ${r.failed.slice(0, 4).map((f) => f.net.replace(/^\//, "")).join(", ")}${r.failed.length > 4 ? "…" : ""}`;
  if (r.notes && r.notes.length) t += `. ${r.notes[0]}`;
  return t;
}
const activeLayer = (): string | undefined => { try { const l = root.CollabTools.pcb.state.layer; return typeof l === "string" && /\.Cu$/.test(l) ? l : undefined; } catch { return undefined; } };

/** Route ▸ Sketch Route and Route ▸ Route Bus: the same tool; a bus is asked for by selecting more than one net. */
export function openSketchRoute(ctx: any, o: { bus?: boolean } = {}): boolean {
  const what = o.bus ? "Route Bus" : "Sketch Route";
  if (!ctx || !ctx.doc) return false; if (ctx.viewOnly) { ctx.toast("View-only access"); return true; }
  const e = engineApi(); if (!e || !e.hasAnalysis("sketch_route")) { ctx.toast(`${what} ${NO_ENGINE}`); return true; }
  const P = root.PcbTools; if (!P || !P.sketchInteractively) { ctx.toast("The board tools are still loading"); return true; }
  const nets = sketchNets(ctx); const layer = activeLayer();
  if (o.bus && nets.length < 2) { ctx.toast("Route Bus: select the pads, tracks or footprints of two or more nets first", 5000); return true; }
  const prompt = nets.length ? `Draw the way for ${nets.length === 1 ? nets[0]!.replace(/^\//, "") : plural(nets.length, "net")}: drag a line, or click its corners` : "Draw from the pads to route to where they connect: drag a line, or click its corners";
  const start = (band: number) => P.sketchInteractively(ctx, { prompt, band, done: (pts: Pt[] | null) => {
    if (!pts) return;
    ctx.toast(`${what}: routing…`, 60000);
    void sketchRoute(ctx, { path: pts, nets, layer, mode: "auto" }).then((r) => {
      if (!r) { ctx.toast(`${what} ${NO_ENGINE}`); return; }
      ctx.toast(sketchRouteText(r, !!o.bus), 7000);
      if (r.failed && r.failed.length && r.items && r.items.length) report(what, r);
    }).catch((err) => { console.warn(err); ctx.toast(`${what} failed: ${err && err.message ? err.message : err}`); });
  } });
  // the band under the line is as wide as the lanes will be; the gesture does not wait for it
  let band = 0; start(band);
  if (nets.length) void e.analysis({ kind: "sketch_route", info: true, nets, layer }).then((a: any) => { if (a && a.bus && typeof a.bus.width === "number") { band = a.bus.width; if (P.sketchBand) P.sketchBand(band); } }).catch(() => undefined);
  return true;
}
function report(what: string, r: SketchRouteResult): void {
  const KD = root.KDialogs; if (!KD || typeof document === "undefined") return;
  KD.open({ title: `${what} finished`, width: 460, okLabel: "Close",
    build(body: HTMLElement) {
      const p = document.createElement("p"); p.className = "note"; p.style.margin = "6px 0"; p.textContent = `${r.routed} of ${plural(r.total, "net")} routed. Undo takes the whole run back. These are still open:`; body.appendChild(p);
      const box = document.createElement("div"); box.style.cssText = "max-height:180px;overflow:auto;border:1px solid var(--line);border-radius:var(--r-2);background:var(--panel);font-size:12px;padding:4px 6px";
      for (const f of r.failed) { const d = document.createElement("div"); d.textContent = `${f.net.replace(/^\//, "")}: ${f.reason}`; box.appendChild(d); }
      body.appendChild(box);
    } });
}

// ---------------------------------------------------------------- placement
/** The references of the selected footprints, in selection order. */
function selectedRefs(ctx: any): string[] {
  const P = root.PcbTools, K = ctx.K || root.KiCadCanvas, doc = ctx.doc; const out: string[] = [];
  for (const id of P.selectionIds(ctx) as Set<string>) { const it = doc.items.get(id); if (!it || it.kind !== "footprint") continue; const r = K.fpRef ? K.fpRef(it.node) : refOfNode(K, it.node); if (r) out.push(r); }
  return out;
}
function refOfNode(K: any, node: any): string {
  for (const c of node) if (Array.isArray(c) && c[0] === "property" && K.str(c[1]) === "Reference") return K.str(c[2]);
  for (const c of node) if (Array.isArray(c) && c[0] === "fp_text" && K.str(c[1]) === "reference") return K.str(c[2]);
  return "";
}
export interface SketchPlaceOptions { path: Pt[]; footprints: string[]; closed?: boolean; spacing?: number; rotate?: "keep" | "along" | "across"; angle_step?: number; order?: "path" | "ref" | "net"; grid?: number }
/** Place along a sketch and commit (headless).  Null when the engine cannot run it. */
export async function sketchPlace(ctx: any, o: SketchPlaceOptions): Promise<SketchPlaceResult | null> {
  const e = engineApi(); if (!e || !e.hasAnalysis("sketch_place") || !ctx.doc || ctx.viewOnly) return null;
  const P = root.PcbTools, K = ctx.K || root.KiCadCanvas, doc = ctx.doc;
  const a = await e.analysis({ kind: "sketch_place", ...(o as unknown as Record<string, unknown>) }) as unknown as SketchPlaceResult | null;
  if (!a || a.error || !Array.isArray(a.placements)) return a;
  if (doc !== (ctx.liveDoc ? ctx.liveDoc() : doc)) return Object.assign(a, { placements: [], error: "The board changed while the placement was planned; nothing was moved." });
  const changes = placementChanges(K, P, doc, a.placements as any);
  if (changes.length) ctx.commit(changes, "sketch placement");
  if (ctx.requestRender) ctx.requestRender();
  return a;
}
export function sketchPlaceText(r: SketchPlaceResult): string {
  if (r.error) return `Sketch Placement: ${r.error}`;
  let t = `Sketch Placement: ${plural(r.placements.length, "footprint")} placed ${r.mode === "area" ? "inside the loop" : "along the line"}`;
  if (r.notes && r.notes.length) t += `. ${r.notes[0]}`;
  return t;
}
const FIELD = "font:inherit;background:var(--panel);color:inherit;border:1px solid var(--line);border-radius:var(--r-2);padding:3px 5px";
let lastPlace: { spacing: number; rotate: string; step: string; order: string } = { spacing: 0.5, rotate: "keep", step: "45", order: "auto" };
/** Place ▸ Sketch Placement: its few settings, then the line (parts spread along it) or the loop (parts packed inside). */
export function openSketchPlace(ctx: any): boolean {
  if (!ctx || !ctx.doc) return false; if (ctx.viewOnly) { ctx.toast("View-only access"); return true; }
  const e = engineApi(); if (!e || !e.hasAnalysis("sketch_place")) { ctx.toast(`Sketch Placement ${NO_ENGINE}`); return true; }
  const P = root.PcbTools, KD = root.KDialogs; if (!P || !P.sketchInteractively || !KD || typeof document === "undefined") { ctx.toast("The board tools are still loading"); return true; }
  const refs = selectedRefs(ctx); if (!refs.length) { ctx.toast("Sketch Placement: select the footprints to place first", 5000); return true; }
  let spacing: HTMLInputElement, rotate: HTMLSelectElement, step: HTMLSelectElement, order: HTMLSelectElement;
  const row = (body: HTMLElement, label: string, control: HTMLElement) => { const r = document.createElement("label"); r.style.cssText = "display:grid;grid-template-columns:150px 1fr;gap:8px;align-items:center;margin:4px 0"; const s = document.createElement("span"); s.textContent = label; r.append(s, control); body.appendChild(r); };
  const select = (key: string, opts: [string, string][], value: string) => { const s = document.createElement("k-select") as unknown as HTMLSelectElement; s.dataset.k = key; s.style.cssText = FIELD; for (const [v, l] of opts) s.add(new Option(l, v)); s.value = value; return s; };
  KD.open({ title: "Sketch Placement", width: 460, okLabel: "Draw",
    build(body: HTMLElement) {
      spacing = document.createElement("input"); spacing.type = "number"; spacing.min = "0"; spacing.step = "0.05"; spacing.value = String(lastPlace.spacing); spacing.dataset.k = "spacing"; spacing.style.cssText = FIELD + ";width:90px;justify-self:start";
      row(body, "Spacing (mm)", spacing);
      rotate = select("rotate", [["keep", "Keep each part's rotation"], ["along", "Long side along the line"], ["across", "Long side across the line"]], lastPlace.rotate); row(body, "Rotation", rotate);
      step = select("step", [["90", "90°"], ["45", "45°"], ["15", "15°"], ["0", "Free"]], lastPlace.step); row(body, "Rotation step", step);
      order = select("order", [["auto", "Automatic"], ["path", "As they lie along the line now"], ["ref", "By reference"], ["net", "Connected parts next to each other"]], lastPlace.order); row(body, "Order", order);
      const p = document.createElement("p"); p.className = "note"; p.style.margin = "6px 0";
      p.textContent = `${plural(refs.length, "footprint")} selected. Draw a line and they are spread along it; draw a loop that ends where it began and they are packed inside it. Courtyards keep the spacing from each other and from the parts that stay.`; body.appendChild(p);
    },
    ok() {
      lastPlace = { spacing: Math.max(0, +spacing.value || 0), rotate: rotate.value, step: step.value, order: order.value };
      const opts = lastPlace;
      setTimeout(() => P.sketchInteractively(ctx, { prompt: `Draw a line or a loop for ${plural(refs.length, "footprint")}: drag, or click its corners`, canClose: true, done: (pts: Pt[] | null, closed: boolean) => {
        if (!pts) return;
        void sketchPlace(ctx, { path: pts, footprints: refs, closed, spacing: opts.spacing, rotate: opts.rotate as "keep", angle_step: +opts.step, order: opts.order === "auto" ? undefined : opts.order as "path" })
          .then((r) => { if (!r) ctx.toast(`Sketch Placement ${NO_ENGINE}`); else ctx.toast(sketchPlaceText(r), 7000); })
          .catch((err) => { console.warn(err); ctx.toast(`Sketch Placement failed: ${err && err.message ? err.message : err}`); });
      } }), 0);
      return undefined;
    } });
  return true;
}
