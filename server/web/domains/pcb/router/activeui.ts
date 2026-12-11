// ActiveRoute and Route Multiple Tracks — the editor side.  ActiveRoute: the person selects pads, tracks or footprints
// (or picks ratsnest lines with pcb-tools/active-tool.ts) and the board engine routes those connections at once, group
// by group (pcbnew/analysis/active_route.cpp, the kind active_route: the same C++ the desktop runs).  Route Multiple
// Tracks: a group of tracks follows the cursor from the selected pads (sketch_route's open ended lanes).  The results
// go through the editor's ordinary commit, one undo step.  Nothing here plans anything.
import "../../../shared/components/kselect";

/* eslint-disable @typescript-eslint/no-explicit-any */
const root = globalThis as any;
const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? "" : "s"}`;
const CHUNK = 600;
type Pt = [number, number];
type EngineApi = { analysis(r: Record<string, unknown>): Promise<Record<string, unknown> | null>; hasAnalysis(kind: string): boolean };
const engineApi = (): EngineApi | null => { try { return (root.CollabEditor && root.CollabEditor.engine && root.CollabEditor.engine.hasAnalysis) ? root.CollabEditor.engine as EngineApi : null; } catch { return null; } };
const NO_ENGINE = "runs on the board engine, which is not loaded in this editor yet. Try again in a moment.";
const bareNet = (n: string) => n.replace(/^\//, "");

export interface ActiveConnection { net: string; from: Pt; to: Pt; from_ref?: string; from_pad?: string; to_ref?: string; to_pad?: string; length?: number }
export interface ActiveRouteOptions { nets?: string[]; refs?: string[]; pads?: [string, string][]; at?: Pt[]; cross?: Pt[]; connections?: { net: string; from: Pt; to: Pt }[]; layers?: string[]; guide?: Pt[]; gap?: number; width?: number; vias?: boolean; time_ms?: number }
export interface ActiveRouteResult { items: any[]; total: number; routed: number; failed: { net: string; reason: string }[]; groups?: { layer: string; nets: string[]; width: number; gap: number; centre: Pt[]; total: number; routed: number }[]; segments?: number; vias?: number; notes?: string[]; error?: string }

// ---------------------------------------------------------------- settings (Route ▸ ActiveRoute Settings…)
export interface ActiveRouteSettings { layersOff: string[]; vias: boolean; gap: number }
const KEY = "jx.activeRoute";
export function activeRouteSettings(): ActiveRouteSettings {
  try { const s = JSON.parse(localStorage.getItem(KEY) || "{}"); return { layersOff: Array.isArray(s.layersOff) ? s.layersOff.map(String) : [], vias: !!s.vias, gap: typeof s.gap === "number" && s.gap > 0 ? Math.min(10, s.gap) : 0 }; } catch { return { layersOff: [], vias: false, gap: 0 }; }
}
function saveSettings(s: ActiveRouteSettings): void { try { localStorage.setItem(KEY, JSON.stringify(s)); } catch { /* private mode */ } }
const copperOf = (doc: any): string[] => (doc.copper && doc.copper.length ? doc.copper : ["F.Cu", "B.Cu"]);
const activeLayer = (): string | undefined => { try { const l = root.CollabTools.pcb.state.layer; return typeof l === "string" && /\.Cu$/.test(l) ? l : undefined; } catch { return undefined; } };
/** The layers ActiveRoute may use: the active one first, then the rest of the stack, without those switched off. */
function allowedLayers(doc: any): string[] {
  const s = activeRouteSettings(); const off = new Set(s.layersOff); const out: string[] = []; const a = activeLayer();
  if (a && !off.has(a)) out.push(a);
  for (const l of copperOf(doc)) if (!off.has(l) && !out.includes(l)) out.push(l);
  return out;
}

// ---------------------------------------------------------------- what the selection picks
function refOfNode(K: any, node: any): string {
  if (K.fpRef) return K.fpRef(node);
  for (const c of node) if (Array.isArray(c) && c[0] === "property" && K.str(c[1]) === "Reference") return K.str(c[2]);
  for (const c of node) if (Array.isArray(c) && c[0] === "fp_text" && K.str(c[1]) === "reference") return K.str(c[2]);
  return "";
}
const xy = (K: any, n: any): Pt | null => (n && n.length >= 3 ? [K.num(n[1]), K.num(n[2])] : null);
/** The selection as the engine's narrowing of the board's open connections; null with nothing that carries one. */
export function selectionPicks(ctx: any): { refs?: string[]; pads?: [string, string][]; at?: Pt[] } | null {
  const P = root.PcbTools, K = ctx.K || root.KiCadCanvas, doc = ctx.doc; const refs: string[] = [], pads: [string, string][] = [], at: Pt[] = [];
  const pcb = root.CollabTools && root.CollabTools.pcb;
  for (const key of (pcb && pcb.selectedPadKeys ? pcb.selectedPadKeys() : []) as string[]) {
    const i = key.lastIndexOf("#"); const it = doc.items.get(key.slice(0, i)); if (!it) continue;
    const pad = K.kids(it.node, "pad")[+key.slice(i + 1)]; if (pad) pads.push([refOfNode(K, it.node), K.str(pad[1])]);
  }
  for (const id of P.selectionIds(ctx) as Set<string>) {
    const it = doc.items.get(id); if (!it) continue;
    if (it.kind === "footprint") { const r = refOfNode(K, it.node); if (r) refs.push(r); }
    else if (it.kind === "segment" || it.kind === "arc") { for (const k of ["start", "end"]) { const p = xy(K, K.kid(it.node, k)); if (p) at.push(p); } }
    else if (it.kind === "via") { const p = xy(K, K.kid(it.node, "at")); if (p) at.push(p); }
  }
  if (!refs.length && !pads.length && !at.length) return null;
  return { refs: refs.length ? refs : undefined, pads: pads.length ? pads : undefined, at: at.length ? at : undefined };
}

/** The engine's plan as the editor's changes. */
function changesOf(ctx: any, items: any[]): any[] {
  const P = root.PcbTools, doc = ctx.doc; const table = P.netTable(doc);
  const netObj = (name: string) => (name ? table.byName.get(name) || { code: 0, name } : null);
  return items.map((i) => P.addedChange(doc, i.kind === "via"
    ? P.viaNode(doc, i.x, i.y, i.size, i.drill, netObj(i.netName), i.span && i.span.length ? i.span : null)
    : P.segmentNode(doc, [i.x1, i.y1], [i.x2, i.y2], i.width, i.layer, netObj(i.netName)), netObj(i.netName)));
}
function commit(ctx: any, items: any[], what: string): void {
  const changes = changesOf(ctx, items);
  for (let i = 0; i < changes.length; i += CHUNK) ctx.commit(changes.slice(i, i + CHUNK), what);
  if (ctx.requestRender) ctx.requestRender();
}

/** The board's open connections, narrowed by what is given (headless). */
export async function activeConnections(ctx: any, o: ActiveRouteOptions = {}): Promise<ActiveConnection[] | null> {
  const e = engineApi(); if (!e || !e.hasAnalysis("active_route") || !ctx.doc) return null;
  const a = await e.analysis({ kind: "active_route", info: true, ...(o as Record<string, unknown>) }) as any;
  return a && Array.isArray(a.connections) ? a.connections as ActiveConnection[] : null;
}
/** Route the picked connections and commit (headless: also what other tools call).  Null when the engine cannot run it. */
export async function activeRoute(ctx: any, o: ActiveRouteOptions): Promise<ActiveRouteResult | null> {
  const e = engineApi(); if (!e || !e.hasAnalysis("active_route") || !ctx.doc || ctx.viewOnly) return null;
  const doc = ctx.doc;
  const a = await e.analysis({ kind: "active_route", ...(o as Record<string, unknown>) }) as unknown as ActiveRouteResult | null;
  if (!a) return null;
  if (a.error && !(a.items && a.items.length)) return a;
  if (doc !== (ctx.liveDoc ? ctx.liveDoc() : doc)) return Object.assign(a, { items: [], error: "The board changed while the route was planned; nothing was laid." });
  commit(ctx, a.items || [], "active route");
  return a;
}
export function activeRouteText(r: ActiveRouteResult): string {
  if (r.error && !(r.items && r.items.length)) return `ActiveRoute: ${r.error}`;
  let t = `ActiveRoute: ${r.routed} of ${plural(r.total, "connection")} routed in ${plural((r.groups || []).length, "group")}, ${plural(r.segments || 0, "track segment")}, ${plural(r.vias || 0, "via")}`;
  if (r.failed && r.failed.length) t += `. Left open: ${r.failed.slice(0, 4).map((f) => bareNet(f.net)).join(", ")}${r.failed.length > 4 ? "…" : ""}`;
  return t;
}
function report(what: string, r: { routed: number; total: number; failed: { net: string; reason: string }[] }, word: string): void {
  const KD = root.KDialogs; if (!KD || typeof document === "undefined") return;
  KD.open({ title: `${what} finished`, width: 460, okLabel: "Close",
    build(body: HTMLElement) {
      const p = document.createElement("p"); p.className = "note"; p.style.margin = "6px 0"; p.textContent = `${r.routed} of ${plural(r.total, word)} routed. Undo takes the whole run back. These are still open:`; body.appendChild(p);
      const box = document.createElement("div"); box.dataset.k = "open-list"; box.style.cssText = "max-height:180px;overflow:auto;border:1px solid var(--line);border-radius:var(--r-2);background:var(--panel);font-size:12px;padding:4px 6px";
      for (const f of r.failed) { const d = document.createElement("div"); d.textContent = `${bareNet(f.net)}: ${f.reason}`; box.appendChild(d); }
      body.appendChild(box);
    } });
}

/** Route ▸ ActiveRoute (Shift+A) and Route ▸ ActiveRoute Along a Guide. */
export function openActiveRoute(ctx: any, o: { guide?: boolean } = {}): boolean {
  const what = "ActiveRoute";
  if (!ctx || !ctx.doc) return false; if (ctx.viewOnly) { ctx.toast("View-only access"); return true; }
  const e = engineApi(); if (!e || !e.hasAnalysis("active_route")) { ctx.toast(`${what} ${NO_ENGINE}`); return true; }
  const P = root.PcbTools; if (!P || !P.pickConnectionsInteractively || !P.sketchInteractively) { ctx.toast("The board tools are still loading"); return true; }
  const s = activeRouteSettings(); const layers = allowedLayers(ctx.doc);
  if (!layers.length) { ctx.toast("ActiveRoute: every copper layer is switched off in ActiveRoute Settings", 6000); return true; }
  const base: ActiveRouteOptions = { layers, vias: s.vias, gap: s.gap > 0 ? s.gap : undefined };
  const run = (pick: ActiveRouteOptions) => {
    const go = (guide?: Pt[]) => {
      ctx.toast(`${what}: routing…`, 60000);
      void activeRoute(ctx, { ...base, ...pick, guide }).then((r) => {
        if (!r) { ctx.toast(`${what} ${NO_ENGINE}`); return; }
        ctx.toast(activeRouteText(r), 7000);
        if (r.failed && r.failed.length && r.items && r.items.length) report(what, r, "connection");
      }).catch((err) => { console.warn(err); ctx.toast(`${what} failed: ${err && err.message ? err.message : err}`); });
    };
    if (!o.guide) { go(); return; }
    setTimeout(() => P.sketchInteractively(ctx, { prompt: "Draw the guide the connections follow: drag a line, or click its corners", done: (pts: Pt[] | null) => { if (pts) go(pts); } }), 0);
  };
  const sel = selectionPicks(ctx);
  void activeConnections(ctx, { ...base, ...(sel || {}) }).then((list) => {
    if (!list) { ctx.toast(`${what} ${NO_ENGINE}`); return; }
    if (!list.length) { ctx.toast(sel ? "ActiveRoute: nothing selected has a connection left to route" : "ActiveRoute: every connection of the board is already routed", 5000); return; }
    if (sel) { run(sel); return; }   // the selection names the connections: they are routed at once
    P.pickConnectionsInteractively(ctx, { connections: list.map((c) => ({ net: c.net, from: c.from, to: c.to })), done: (picked: { net: string; from: Pt; to: Pt }[] | null) => { if (picked && picked.length) run({ connections: picked }); } });
  }).catch((err) => { console.warn(err); ctx.toast(`${what} failed: ${err && err.message ? err.message : err}`); });
  return true;
}

const FIELD = "font:inherit;background:var(--panel);color:inherit;border:1px solid var(--line);border-radius:var(--r-2);padding:3px 5px";
/** Route ▸ ActiveRoute Settings…: the layers, vias, the gap. */
export function openActiveRouteSettings(ctx: any): boolean {
  if (!ctx || !ctx.doc) return false;
  const KD = root.KDialogs; if (!KD || typeof document === "undefined") { ctx.toast("The board tools are still loading"); return true; }
  const s = activeRouteSettings(); const copper = copperOf(ctx.doc); const boxes: HTMLInputElement[] = []; let vias: HTMLInputElement, gap: HTMLInputElement;
  KD.open({ title: "ActiveRoute Settings", width: 440, okLabel: "OK",
    build(body: HTMLElement) {
      const p = document.createElement("p"); p.className = "note"; p.style.margin = "6px 0";
      p.textContent = "ActiveRoute lays the picked connections on these layers. A group is tried first on the layer its pads are on; the active layer wins a tie."; body.appendChild(p);
      const list = document.createElement("div"); list.style.cssText = "max-height:200px;overflow:auto;border:1px solid var(--line);border-radius:var(--r-2);background:var(--panel);padding:4px 8px;margin:6px 0";
      for (const name of copper) {
        const l = document.createElement("label"); l.style.cssText = "display:flex;gap:8px;align-items:center;margin:3px 0";
        const b = document.createElement("input"); b.type = "checkbox"; b.checked = !s.layersOff.includes(name); b.dataset.k = `layer:${name}`; boxes.push(b);
        const t = document.createElement("span"); t.textContent = name; l.append(b, t); list.appendChild(l);
      }
      body.appendChild(list);
      const lv = document.createElement("label"); lv.style.cssText = "display:flex;gap:8px;align-items:center;margin:6px 0";
      vias = document.createElement("input"); vias.type = "checkbox"; vias.checked = s.vias; vias.dataset.k = "vias";
      const tv = document.createElement("span"); tv.textContent = "Allow vias (off: a connection that cannot stay on one layer is left open)"; lv.append(vias, tv); body.appendChild(lv);
      const lg = document.createElement("label"); lg.style.cssText = "display:grid;grid-template-columns:1fr 90px;gap:8px;align-items:center;margin:6px 0";
      const tg = document.createElement("span"); tg.textContent = "Gap between tracks of a group (mm, 0 = the clearance)";
      gap = document.createElement("input"); gap.type = "number"; gap.min = "0"; gap.step = "0.05"; gap.value = String(s.gap); gap.dataset.k = "gap"; gap.style.cssText = FIELD; lg.append(tg, gap); body.appendChild(lg);
    },
    ok() {
      const off = copper.filter((_, i) => !boxes[i]!.checked);
      if (off.length === copper.length) { ctx.toast("ActiveRoute needs at least one layer", 5000); return false; }
      saveSettings({ layersOff: off, vias: vias.checked, gap: Math.max(0, Math.min(10, +gap.value || 0)) });
      return undefined;
    } });
  return true;
}

// ---------------------------------------------------------------- Route Multiple Tracks
export interface MultiRouteResult { items: any[]; total: number; routed: number; failed: { net: string; reason: string }[]; segments?: number; vias?: number; open_end?: boolean; bus?: { layer: string; nets: string[]; width: number; gap: number; centre: Pt[] }; members?: any[]; error?: string }
/** Where each selected net may start: the selected pads, the ends of the selected tracks, a selected footprint's pads. */
export function multiRouteStarts(ctx: any): { nets: string[]; from: Record<string, Pt[]> } {
  const P = root.PcbTools, K = ctx.K || root.KiCadCanvas, doc = ctx.doc; const table = P.netTable(doc); const from: Record<string, Pt[]> = {};
  const add = (netNode: any, p: Pt | null) => { const k = table.key(netNode); if (!k || !p) return; (from[k] = from[k] || []).push(p); };
  const padsBy = new Map<any, any[]>(); const padAt = (it: any, index: number): Pt | null => { let ps = padsBy.get(it); if (!ps) { ps = P.padsOf(it) as any[]; padsBy.set(it, ps); } const q = ps[index]; return q ? [q.x, q.y] : null; };
  const pcb = root.CollabTools && root.CollabTools.pcb;
  for (const key of (pcb && pcb.selectedPadKeys ? pcb.selectedPadKeys() : []) as string[]) {
    const i = key.lastIndexOf("#"); const it = doc.items.get(key.slice(0, i)); if (!it) continue;
    const pad = K.kids(it.node, "pad")[+key.slice(i + 1)]; if (pad) add(P.netOf(pad), padAt(it, +key.slice(i + 1)));
  }
  const poured = new Set<string>(); for (const it of doc.items.values()) if (it.kind === "zone") { const k = table.key(P.netOf(it.node)); if (k) poured.add(k); }
  let rats: any[] | null = null;
  for (const id of P.selectionIds(ctx) as Set<string>) {
    const it = doc.items.get(id); if (!it) continue;
    if (it.kind === "footprint") {
      rats = rats || P.ratsnest(doc, P.netlist(doc)) /* worked out now: the engine's answer may still be the one from before the last change */; const open = new Set<string>(); for (const l of rats!) if ((l.ids[0] === id || l.ids[1] === id) && !poured.has(l.net)) open.add(l.net);
      K.kids(it.node, "pad").forEach((pad: any, index: number) => { const k = table.key(P.netOf(pad)); if (k && open.has(k)) add(P.netOf(pad), padAt(it, index)); });
    } else if (it.kind === "segment" || it.kind === "arc") { for (const k of ["start", "end"]) add(P.netOf(it.node), xy(K, K.kid(it.node, k))); }
    else if (it.kind === "via") add(P.netOf(it.node), xy(K, K.kid(it.node, "at")));
  }
  return { nets: Object.keys(from), from };
}
/** Plan (not commit) the group along a path: the preview while the cursor moves, and the last word when it ends. */
export async function multiRoutePlan(o: { nets: string[]; from: Record<string, Pt[]>; path: Pt[]; layer?: string; gap?: number; final?: boolean; vias?: boolean; layers?: string[] }): Promise<MultiRouteResult | null> {
  const e = engineApi(); if (!e || !e.hasAnalysis("sketch_route")) return null;
  const r: Record<string, unknown> = { kind: "sketch_route", mode: "auto", nets: o.nets, from: o.from, path: o.path, layer: o.layer, gap: o.gap && o.gap > 0 ? o.gap : undefined };
  if (o.final) { r.open_end = "auto"; r.stitch = false; r.vias = !!o.vias; r.layers = o.vias && o.layers && o.layers.length ? o.layers : (o.layer ? [o.layer] : undefined); }
  else { r.open_end = true; r.finish = false; }
  return await e.analysis(r) as unknown as MultiRouteResult | null;
}
/** Route ▸ Route Multiple Tracks: the selected pads or track ends are routed together, the group following the cursor. */
export function openRouteMultiple(ctx: any): boolean {
  const what = "Route Multiple Tracks";
  if (!ctx || !ctx.doc) return false; if (ctx.viewOnly) { ctx.toast("View-only access"); return true; }
  const e = engineApi(); if (!e || !e.hasAnalysis("active_route")) { ctx.toast(`${what} ${NO_ENGINE}`); return true; }   // (active_route: an engine new enough for open ended lanes)
  const P = root.PcbTools; if (!P || !P.followInteractively) { ctx.toast("The board tools are still loading"); return true; }
  const { nets, from } = multiRouteStarts(ctx);
  if (!nets.length) { ctx.toast("Route Multiple Tracks: select the pads or the track ends to start from first", 5000); return true; }
  const s = activeRouteSettings(); const doc = ctx.doc; const layer = activeLayer() || copperOf(doc)[0]!;
  let gap = s.gap, shownGap = s.gap, busy = false, waiting: Pt[] | null = null, alive = true;
  const plan = (path: Pt[]) => {
    if (!alive) return;
    if (busy) { waiting = path; return; }   // one plan at a time; the newest path waits its turn, the ones between are dropped
    busy = true;
    void multiRoutePlan({ nets, from, path, layer, gap }).then((a) => {
      if (!alive || !a) return;
      const laid = (a.members || []).filter((m: any) => m.lane).length; if (a.bus && typeof a.bus.gap === "number") shownGap = a.bus.gap;
      P.followShow(a.items || [], `${laid} of ${plural(nets.length, "net")}, gap ${shownGap.toFixed(2)} mm. Click a corner, double-click or Enter to finish; , and . change the gap`);
    }).catch(() => undefined).then(() => { busy = false; if (waiting && alive) { const w = waiting; waiting = null; plan(w); } });
  };
  let lastPath: Pt[] = [];
  P.followInteractively(ctx, {
    moved: (path: Pt[]) => { lastPath = path; if (path.length) plan(path); },
    gap: (step: number) => { gap = Math.max(0, Math.min(10, shownGap + 0.05 * step)); if (lastPath.length) plan(lastPath); },
    done: (path: Pt[] | null) => {
      alive = false; if (!path || !path.length) return;
      ctx.toast(`${what}: routing…`, 60000);
      void multiRoutePlan({ nets, from, path, layer, gap, final: true, vias: s.vias, layers: allowedLayers(doc) }).then((a) => {
        if (!a) { ctx.toast(`${what} ${NO_ENGINE}`); return; }
        if (!(a.items && a.items.length)) { ctx.toast(`${what}: ${a.error || "no room for the tracks along that way"}`, 7000); return; }
        if (doc !== (ctx.liveDoc ? ctx.liveDoc() : doc)) { ctx.toast(`${what}: the board changed while the route was planned; nothing was laid.`, 7000); return; }
        commit(ctx, a.items, "route multiple tracks");
        let t = `${what}: ${a.routed} of ${plural(a.total, "net")} laid, ${plural(a.segments || 0, "track segment")}${a.open_end ? ", ends left open where you stopped" : ", joined to the pads at the end"}`;
        if (a.failed && a.failed.length) t += `. ${bareNet(a.failed[0]!.net)}: ${a.failed[0]!.reason}`;
        ctx.toast(t, 7000);
      }).catch((err) => { console.warn(err); ctx.toast(`${what} failed: ${err && err.message ? err.message : err}`); });
    } });
  return true;
}
