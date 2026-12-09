// Autorouter — the editor side: the Route ▸ Autoroute… command, its dialog, the progress window with a live
// preview, and the commit.  The router only ever runs when someone asks for it, and what it lays down goes through
// the editor's ordinary commit: one undo step, sent to everyone in the session as normal edits.
import { Router, RouteOptions, RouteResult, routeRuns } from "./route";
import { PROVENANCE } from "./weights";
import "../../../shared/components/kselect";   // <k-select>, the themed drop-down these use in place of <select>

/* eslint-disable @typescript-eslint/no-explicit-any */
const root = globalThis as any;
const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? "" : "s"}`;
const CHUNK = 600;   // changes per commit: keeps one edit message well under the server's size limit

/** What the pours option planned for one net (the engine's result.pours). */
export interface PourReport { net: string; role: string; layers: string[]; current?: number; source?: string; width?: number; laidWidth?: number; viasWanted?: number; viasPlaced?: number; stitchVias?: number; plane?: string; notes?: string[] }
export interface AutorouteSummary { pours?: PourReport[]; zones?: number; total: number; routed: number; failed: { net: string; a: [number, number]; b: [number, number] }[]; segments: number; vias: number; length: number; ms: number; zoneEnds: number; zoneCovered: number; dropped: number; cancelled: boolean; ids: string[]; pairs?: any[]; impedance?: any[]; matched?: any[]; refillAsked?: boolean }
type EngineItem = { kind: string; x?: number; y?: number; size?: number; drill?: number; span?: string[]; x1?: number; y1?: number; x2?: number; y2?: number; width?: number; layer?: string; netName: string; conn: number };
type EngineJob = { done: Promise<Record<string, unknown> | null>; stop(): void; cancel(): void };
/** What the board engine's router tells while it runs (pcbnew/analysis/analysis_job.h). */
export interface RouteEvent { type: string; stage?: string; run?: number; pass?: number; done?: number; total?: number; routed?: number; net?: string; line?: string; best?: boolean; items?: EngineItem[] }
interface Running { router: Router; cancelled: boolean; done: boolean; job?: EngineJob | null; items?: EngineItem[] | null }
let running: Running | null = null;

const docStamp = (doc: any) => { let v = 0; try { v = root.CollabApp.getState().document.version; } catch (e) { /* node, tests */ } return v + ":" + doc.items.size; };
const settingsOf = (ctx: any) => root.PcbTools.designSettings(ctx.designSettings || null);

/** The nets of the selected items (footprint pads, tracks, vias, zones). */
function selectedNets(ctx: any): string[] {
  const P = root.PcbTools, K = ctx.K || root.KiCadCanvas; const ids: Set<string> = P.selectionIds(ctx); const out = new Set<string>(); if (!ids.size) return [];
  const table = P.netTable(ctx.doc);
  for (const id of ids) {
    const it = ctx.doc.items.get(id); if (!it) continue;
    if (it.kind === "footprint") { for (const p of K.kids(it.node, "pad")) { const k = table.key(P.netOf(p)); if (k) out.add(k); } }
    else { const k = table.key(P.netOf(it.node)); if (k) out.add(k); }
  }
  return Array.from(out);
}

// the editor bundle's engine bridge (this module is bundled apart, in autoroute.js: never import engine/bridge here)
type EngineApi = { analysis(r: Record<string, unknown>): Promise<Record<string, unknown> | null>; analysisJob?(r: Record<string, unknown>, onEvent?: (e: Record<string, unknown>) => void): EngineJob; hasAnalysis(kind: string): boolean };
const engineApi = (): EngineApi | null => { try { return (root.CollabEditor && root.CollabEditor.engine && root.CollabEditor.engine.hasAnalysis) ? root.CollabEditor.engine as EngineApi : null; } catch { return null; } };
/** Whether the board engine runs the shared C++ router (pcbnew/analysis/autoroute: what the desktop's Autoroute runs;
 *  the two lay the same tracks: tools/wasm-engine/compare/autoroute-compare.cjs). */
export const engineRoutes = (): boolean => { const e = engineApi(); return !!e && e.hasAnalysis("autoroute"); };

/** The route from the board engine as the editor's changes, or null when the engine cannot run it. */
async function engineRun(ctx: any, opts: RouteOptions, me?: Running, onEvent?: (e: RouteEvent) => void, fresh?: () => boolean): Promise<{ res: RouteResult; changes: any[] } | null> {
  const e = engineApi(); if (!e || !e.hasAnalysis("autoroute")) return null;
  let a: Record<string, unknown> | null;
  if (e.analysisJob && me) {
    // as a job: the run tells where it is and what each pass laid (drawn as the live preview), and can be stopped
    const job = e.analysisJob({ kind: "autoroute", options: opts as Record<string, unknown>, iterations: true }, (ev) => {
      const r = ev as unknown as RouteEvent;
      if (r.type === "iteration" && Array.isArray(r.items)) { me.items = r.items; if (ctx.requestRender) ctx.requestRender(); }
      if (onEvent) onEvent(r);
    });
    me.job = job;
    if (me.cancelled) job.cancel();
    try { a = await job.done; } finally { me.job = null; me.items = null; }
  } else a = await e.analysis({ kind: "autoroute", options: opts as Record<string, unknown> });
  // an option the engine refuses by name is the caller's mistake: it is said, not papered over by the other router
  if (a && a.error && a.code === "INVALID_PARAM") throw Object.assign(new Error(String(a.error)), { code: "INVALID_PARAM", field: a.field });
  if (!a || a.error || a.cancelled || !Array.isArray(a.items)) return null;
  // the board changed while the engine routed, or nothing is to be laid: no item is made (making one puts it in
  // the document, so this is asked before, never after)
  if ((me && me.cancelled) || (fresh && !fresh())) return null;
  const P = root.PcbTools, doc = ctx.doc; const table = P.netTable(doc);
  const netObj = (name: string) => (name ? table.byName.get(name) || { code: 0, name } : null);
  const changes = (a.items as EngineItem[]).map((i) => P.addedChange(doc, i.kind === "via"
    ? P.viaNode(doc, i.x!, i.y!, i.size!, i.drill!, netObj(i.netName), i.span && i.span.length ? i.span : null)
    : P.segmentNode(doc, [i.x1!, i.y1!], [i.x2!, i.y2!], i.width!, i.layer!, netObj(i.netName)), netObj(i.netName)));
  // the pours the engine planned (pours option): one zone per outline and layer, filled after the commit
  const zones = Array.isArray(a.zones) ? (a.zones as any[]) : [];
  for (const z of zones) changes.push(P.addedChange(doc, P.pourZoneNode(doc, z, netObj(z.netName)), netObj(z.netName)));
  return { res: Object.assign(a as unknown as RouteResult, { zoneCount: zones.length }), changes };
}

/**
 * Route and commit.  `ui` receives progress; resolves with what happened.  Nothing is committed when cancelled.
 * This is also the entry point for other tools (pass no ui for a headless run).
 */
export async function autoroute(ctx: any, opts: RouteOptions = {}, ui?: { progress(p: { done: number; total: number; routed: number; pass: number; net: string }): void; log?(line: string): void }): Promise<AutorouteSummary> {
  const K = ctx.K || root.KiCadCanvas, P = root.PcbTools; const doc = ctx.doc;
  const empty: AutorouteSummary = { total: 0, routed: 0, failed: [], segments: 0, vias: 0, length: 0, ms: 0, zoneEnds: 0, zoneCovered: 0, dropped: 0, cancelled: false, ids: [] };
  if (!doc || ctx.viewOnly || running) return empty;
  const stamp = docStamp(doc); const me: Running = running = { router: null as unknown as Router, cancelled: false, done: false };
  // the board engine's router when it has one, unless the board changed while it ran (the TypeScript twin then routes,
  // and re-checks its tracks against the changed board)
  if (engineRoutes()) {
    let got: { res: RouteResult; changes: any[] } | null = null;
    try {
      got = await engineRun(ctx, opts, me, (ev) => {
        if (!ui) return;
        if (ev.type === "progress" && ev.stage === "pass") ui.progress({ done: ev.done || 0, total: ev.total || 0, routed: ev.routed || 0, pass: ev.pass || 0, net: ev.net || "" });
        else if (ev.type === "log" && ev.line && ui.log) ui.log(ev.line);
      }, () => docStamp(doc) === stamp && doc === (ctx.liveDoc ? ctx.liveDoc() : doc));
    } catch (e) {
      if ((e as { code?: string }).code === "INVALID_PARAM") { me.done = true; if (running === me) running = null; throw e; }
      console.warn("autoroute engine", e);
    }
    if (me.cancelled) { me.done = true; if (running === me) running = null; return Object.assign(empty, { cancelled: true }); }
    if (got) {
      me.done = true; if (running === me) running = null;
      const r = got.res; const ids: string[] = got.changes.map((c: any) => c.id);
      for (let i = 0; i < got.changes.length; i += CHUNK) ctx.commit(got.changes.slice(i, i + CHUNK), "autoroute");
      if (ctx.requestRender) ctx.requestRender();
      // the new pours are filled at once, in the run's own undo step, so the connections they make show as made and
      // one undo takes the whole run back
      const zoneCount = (r as any).zoneCount || 0;
      if (zoneCount && root.PcbZoneFill && typeof root.PcbZoneFill.run === "function") {
        const zoneIds = ids.filter((id) => { const it = doc.items.get(id); return !!it && it.kind === "zone"; });
        try { await root.PcbZoneFill.run(ctx, { ids: zoneIds, title: null, label: "autoroute", amend: true }); } catch (e) { console.warn("autoroute fill", e); }
      }
      return { pours: (r as any).pours || undefined, zones: zoneCount, refillAsked: zoneCount > 0, total: r.total, routed: r.routed, failed: r.failed, segments: r.segments, vias: r.vias, length: r.length, ms: r.ms, zoneEnds: r.zoneEnds, zoneCovered: r.zoneCovered, dropped: 0, cancelled: false, ids, pairs: r.pairs || [], impedance: r.impedance || [], matched: r.matched || [] };
    }
  }
  let res: RouteResult, router: Router;
  try {
    // with escapes, a second run follows a first that left pins boxed in (not one that was stopped)
    const it = routeRuns(K, P, doc, settingsOf(ctx), opts, (r) => { me.router = r; }); let step = it.next(); let last = Date.now();
    while (!step.done) {
      if (Date.now() - last > 40) { if (ui) ui.progress(step.value); if (ctx.requestRender) ctx.requestRender(); await new Promise((r) => setTimeout(r, 0)); last = Date.now(); }
      step = it.next();
    }
    res = step.value.result; router = step.value.router;
  } finally { me.done = true; if (running === me) running = null; }
  if (me.cancelled) { if (ctx.requestRender) ctx.requestRender(); return Object.assign(empty, { cancelled: true, total: res.total }); }
  let dropped = 0;
  if (docStamp(doc) !== stamp || doc !== (ctx.liveDoc ? ctx.liveDoc() : doc)) { dropped = router.revalidate(); res = router.result(); }
  const changes = res.items.map((i) => P.addedChange(doc, i.node, i.net)); const ids: string[] = changes.map((c: any) => c.id);
  for (let i = 0; i < changes.length; i += CHUNK) ctx.commit(changes.slice(i, i + CHUNK), "autoroute");
  if (ctx.requestRender) ctx.requestRender();
  // The zones are refilled by the editor's own filler when Automatically refill zones is on (the commits above
  // mark them dirty); otherwise Fill All Zones (B) completes the connections that rely on them.
  const refill = false;
  (empty as any).refillAsked = refill;
  return { refillAsked: refill, total: res.total, routed: res.routed, failed: res.failed, segments: res.segments, vias: res.vias, length: res.length, ms: res.ms, zoneEnds: res.zoneEnds, zoneCovered: res.zoneCovered, dropped, cancelled: false, ids, pairs: res.pairs || [], impedance: res.impedance || [], matched: res.matched || [] };
}

/** One line for the status toast. */
export function summaryText(s: AutorouteSummary): string {
  if (s.cancelled) return "Autoroute cancelled — nothing was changed";
  if (!s.total) return "Autoroute: nothing to route — every connection in scope is already made";
  let t = `Autoroute: ${s.routed} of ${plural(s.total, "connection")} routed, ${plural(s.segments, "track segment")}, ${plural(s.vias, "via")}`;
  if (s.failed.length) t += ` — ${s.failed.length} left unrouted`;
  const pairs = s.pairs || [], zs = s.impedance || [], ms = s.matched || [];
  if (pairs.length) { const c = pairs.filter((p: any) => p.coupled).length; t += `. ${c} of ${plural(pairs.length, "differential pair")} coupled`; }
  if (zs.length) { const a = zs.filter((z: any) => z.applied).length; t += `. Impedance: ${a} of ${plural(zs.length, "net group")} sized from the stackup${a < zs.length ? " (the rest need a width this board cannot carry)" : ""}`; }
  if (ms.length) { const all = ms.reduce((n: number, g: any) => n + g.members.length, 0), ok = ms.reduce((n: number, g: any) => n + g.members.filter((m: any) => m.matched).length, 0); t += `. Length matching: ${ok} of ${all} within tolerance`; }
  return t;
}

// ---------------------------------------------------------------- dialogs
const FIELD = "font:inherit;background:var(--panel);color:inherit;border:1px solid var(--line);border-radius:var(--r-2);padding:3px 5px";
function row(body: HTMLElement, label: string, control: HTMLElement): void {
  const r = document.createElement("label"); r.style.cssText = "display:grid;grid-template-columns:150px 1fr;gap:8px;align-items:center;margin:4px 0";
  const s = document.createElement("span"); s.textContent = label; r.append(s, control); body.appendChild(r);
}
function note(body: HTMLElement, text: string): HTMLElement { const p = document.createElement("p"); p.className = "note"; p.style.margin = "6px 0"; p.textContent = text; body.appendChild(p); return p; }
function check(on: boolean, key: string): HTMLInputElement { const i = document.createElement("input"); i.type = "checkbox"; i.checked = on; i.dataset.k = key; i.style.cssText = "width:auto;justify-self:start"; return i; }

const EFFORT: Record<string, { label: string; passes: number; timeMs: number }> = {
  fast: { label: "Fast — one pass, up to 20 s", passes: 1, timeMs: 20000 },
  normal: { label: "Normal — three passes, up to 1 min", passes: 3, timeMs: 60000 },
  thorough: { label: "Thorough — six passes, up to 4 min", passes: 6, timeMs: 240000 },
};

function openDialog(ctx: any): boolean {
  const KD = root.KDialogs, P = root.PcbTools; if (!KD || typeof document === "undefined") { ctx.toast("Autoroute: dialogs are unavailable here"); return true; }
  const doc = ctx.doc; const copper: string[] = doc.copper.length ? doc.copper : ["F.Cu", "B.Cu"];
  const rats = P.ratsnest(doc); const sel = selectedNets(ctx); const selSet = new Set(sel); const selCount = rats.filter((l: any) => selSet.has(l.net)).length;
  if (!rats.length) { ctx.toast("Autoroute: the board has no unrouted connections"); return true; }
  const s = settingsOf(ctx); const dflt = P.netclassOf(s, "");
  let scope: HTMLSelectElement, effort: HTMLSelectElement, vias: HTMLInputElement, rip: HTMLInputElement, zones: HTMLInputElement, pours: HTMLInputElement | null = null; const layerBoxes: [string, HTMLInputElement][] = [];
  KD.open({
    title: "Autoroute", width: 470, okLabel: "Route",
    build(body: HTMLElement) {
      scope = document.createElement("k-select"); scope.dataset.k = "scope"; scope.style.cssText = FIELD;
      scope.add(new Option(`All unrouted nets (${plural(rats.length, "connection")})`, "all"));
      if (selCount) { scope.add(new Option(`Nets of the selection (${plural(selCount, "connection")})`, "sel")); scope.value = "sel"; }
      row(body, "Route", scope);
      const lbox = document.createElement("div"); lbox.style.cssText = "display:flex;flex-wrap:wrap;gap:4px 12px";
      for (const name of copper) {
        const on = (doc.layers.get(name) || { type: "signal" }).type !== "power"; const c = check(on, "layer:" + name); layerBoxes.push([name, c]);
        const l = document.createElement("label"); l.style.cssText = "display:inline-flex;align-items:center;gap:4px"; l.append(c, document.createTextNode(name)); lbox.appendChild(l);
      }
      row(body, "Layers", lbox);
      vias = check(copper.length > 1, "vias"); row(body, "Place vias", vias);
      rip = check(true, "rip"); row(body, "Rip up and retry", rip);
      zones = check(true, "zones"); row(body, "Connect to zones", zones);
      // the engine plans ground and high-current supply pours itself; on by default on a board with no copper pour yet
      if (engineRoutes()) {
        const poured = [...doc.items.values()].some((it: any) => it.kind === "zone" && !root.KiCadCanvas.kid(it.node, "keepout") && !root.KiCadCanvas.kid(it.node, "attr") && (it.net || (root.KiCadCanvas.kid(it.node, "net") || [])[1]));
        pours = check(!poured, "pours"); pours.title = "Pour the ground on the outer layers (and the first inner layer), give each supply that carries a high current (Constraint Manager current, or a wide net class) a pour round a track as wide as its current needs or an inner plane, with via arrays and stitching vias.";
        const l = document.createElement("label"); l.style.cssText = "display:inline-flex;align-items:center;gap:4px"; l.append(pours, document.createTextNode("Ground and high-current supplies")); row(body, "Add pours", l);
      }
      effort = document.createElement("k-select"); effort.dataset.k = "effort"; effort.style.cssText = FIELD;
      for (const [k, e] of Object.entries(EFFORT)) effort.add(new Option(e.label, k)); effort.value = "normal";
      row(body, "Effort", effort);
      note(body, `Track width, clearance and via size come from each net's class in Board Setup (Default: ${dflt.track_width} mm tracks, ${dflt.clearance} mm clearance, ${dflt.via_diameter}/${dflt.via_drill} mm vias). Existing tracks are kept and never moved.`);
      const n = PROVENANCE.boards.reduce((a, b) => a + b.connections, 0);
      if (n) note(body, `Rule-based line-probe router; its route scoring was fitted on ${n} hand-routed connections from ${PROVENANCE.boards.length} open hardware boards.`);
    },
    ok() {
      const layers = layerBoxes.filter(([, c]) => c.checked).map(([nm]) => nm); if (!layers.length) { ctx.toast("Autoroute: pick at least one layer"); return false; }
      const e = EFFORT[effort.value] || EFFORT.normal;
      const opts: RouteOptions = { nets: scope.value === "sel" ? sel : null, layers, allowVias: vias.checked, ripUp: rip.checked, zones: zones.checked || !!(pours && pours.checked), passes: e.passes, timeMs: e.timeMs };
      if (pours && pours.checked) opts.pours = true;
      setTimeout(() => runWithProgress(ctx, opts), 0);
      return undefined;
    },
  });
  return true;
}

function runWithProgress(ctx: any, opts: RouteOptions): void {
  const KD = root.KDialogs; let bar: HTMLElement, text: HTMLElement, step: HTMLElement, finished = false;
  KD.open({
    title: "Autorouting…", width: 420, okLabel: "Stop and keep",
    build(body: HTMLElement) {
      text = note(body, "Reading the board…");
      const track = document.createElement("div"); track.style.cssText = "height:8px;border:1px solid var(--line);border-radius:var(--r-3);background:var(--panel);overflow:hidden;margin:8px 0";
      bar = document.createElement("div"); bar.style.cssText = "height:100%;width:0;background:var(--blue);transition:width .1s"; track.appendChild(bar); body.appendChild(track);
      step = note(body, ""); step.style.cssText += ";min-height:2.6em;color:var(--muted,inherit);font-size:12px";
      note(body, "Stop and keep lays down what is routed so far. Cancel changes nothing.");
    },
    ok() { if (running && running.job) running.job.stop(); if (running && running.router) running.router.stopped = true; if (!finished && text) text.textContent = "Stopping: keeping what is routed so far…"; return finished ? undefined : false; },
    cancel() { if (running && !finished) { running.cancelled = true; if (running.job) running.job.cancel(); if (running.router) running.router.stopped = true; } },
  });
  // let the window paint before the grid is built
  setTimeout(() => {
    autoroute(ctx, opts, { progress(p) { bar.style.width = (100 * p.done / Math.max(1, p.total)).toFixed(1) + "%"; text.textContent = `Pass ${p.pass + 1}: ${p.routed} of ${plural(p.total, "connection")} routed — ${p.net}`; },
      // the engine's log, a line per step (the sealed pads it found before routing, each pass, the repair, the self-check)
      log(line) { if (step) step.textContent = line.length > 150 ? line.slice(0, 149) + "…" : line; } })
      .then((s) => { finished = true; if (KD.close) KD.close(); ctx.toast(summaryText(s), 6000); if (!s.cancelled && s.total) report(ctx, s); })
      .catch((e) => { finished = true; if (KD.close) KD.close(); console.warn(e); ctx.toast("Autoroute failed: " + (e && e.message ? e.message : e)); });
  }, 30);
}

function report(ctx: any, s: AutorouteSummary): void {
  const KD = root.KDialogs; if (!s.failed.length && !s.zoneEnds && !s.zoneCovered && !s.dropped && !(s.pours && s.pours.length)) return;
  KD.open({
    title: "Autoroute finished", width: 460, okLabel: "Close",
    build(body: HTMLElement) {
      note(body, `${s.routed} of ${plural(s.total, "connection")} routed with ${plural(s.segments, "track segment")} and ${plural(s.vias, "via")} (${s.length.toFixed(1)} mm) in ${(s.ms / 1000).toFixed(1)} s. Undo takes the whole run back.`);
      if ((s.zoneEnds || s.zoneCovered) && !s.zones) note(body, `${plural(s.zoneEnds + s.zoneCovered, "connection")} rely on a copper zone of their net (${s.zoneEnds} reach it through a new via). Refill the zones (Edit > Fill All Zones, B) to complete them.`);
      if (s.pours && s.pours.length) {
        note(body, `Pours: ${plural(s.zones || 0, "zone")} added and filled.`);
        const box = document.createElement("div"); box.style.cssText = "max-height:180px;overflow:auto;border:1px solid var(--line);border-radius:var(--r-2);background:var(--panel);font:12px var(--mono);padding:4px 6px";
        for (const p of s.pours) {
          const d = document.createElement("div");
          d.textContent = `${p.net}: ${p.layers.length ? p.layers.join(", ") : "not poured"}` + (p.role === "power" ? ` — ${(p.current || 0).toFixed(2)} A (${p.source}), ${(p.width || 0).toFixed(2)} mm wide${p.viasWanted ? `, ${p.viasPlaced} of ${p.viasWanted} array vias` : ""}` : "") + (p.stitchVias ? `, ${plural(p.stitchVias, "stitching via")}` : "");
          box.appendChild(d);
          for (const n of p.notes || []) { const e = document.createElement("div"); e.style.paddingLeft = "16px"; e.textContent = n; box.appendChild(e); }
        }
        body.appendChild(box);
      }
      if (s.dropped) note(body, `The board changed while routing: ${plural(s.dropped, "route")} no longer fitted and were left out.`);
      if (s.failed.length) {
        note(body, `${plural(s.failed.length, "connection")} could not be routed within the design rules and are still shown in the ratsnest:`);
        const box = document.createElement("div"); box.style.cssText = "max-height:180px;overflow:auto;border:1px solid var(--line);border-radius:var(--r-2);background:var(--panel);font:12px var(--mono);padding:4px 6px";
        for (const f of s.failed) { const d = document.createElement("div"); d.textContent = `${f.net}  (${f.a[0].toFixed(2)}, ${f.a[1].toFixed(2)}) → (${f.b[0].toFixed(2)}, ${f.b[1].toFixed(2)})`; box.appendChild(d); }
        body.appendChild(box);
      }
    },
  });
}

// ---------------------------------------------------------------- live preview
function drawPreview(c: CanvasRenderingContext2D, K: any): void {
  // the board engine's run: what its last pass laid (the "iteration" events of the job)
  const items = running && !running.done ? running.items : null;
  if (items) {
    c.save(); c.lineCap = "round"; c.lineJoin = "round"; c.globalAlpha = 0.8;
    for (const i of items) {
      if (i.kind === "via") { c.fillStyle = "#ECECEC"; c.beginPath(); c.arc(i.x!, i.y!, (i.size || 0.6) / 2, 0, Math.PI * 2); c.fill(); }
      else { c.strokeStyle = (K.PCB_COLORS && K.PCB_COLORS[i.layer || ""]) || "#C83434"; c.lineWidth = i.width || 0.2; c.beginPath(); c.moveTo(i.x1!, i.y1!); c.lineTo(i.x2!, i.y2!); c.stroke(); }
    }
    c.restore(); return;
  }
  const r = running && !running.done ? running.router : null; if (!r) return; const G = r.G;
  c.save(); c.lineCap = "round"; c.lineJoin = "round"; c.globalAlpha = 0.8;
  for (const conn of r.conns) {
    if (!conn.nodes) continue;
    for (const o of conn.shapes) {
      const sh = o.shape; const layer = G.layers[o.layers[0]];
      if (sh.t === "seg") { c.strokeStyle = (K.PCB_COLORS && K.PCB_COLORS[layer]) || "#C83434"; c.lineWidth = sh.r * 2; c.beginPath(); c.moveTo(sh.a[0], sh.a[1]); c.lineTo(sh.b[0], sh.b[1]); c.stroke(); }
      else if (sh.t === "circle") { c.fillStyle = "#ECECEC"; c.beginPath(); c.arc(sh.x, sh.y, sh.r, 0, Math.PI * 2); c.fill(); }
    }
  }
  c.restore();
}

/** Route ▸ Autoroute…: the command behind the menu entry. */
export function open(ctx: any): boolean {
  if (!ctx || !ctx.doc) return false; if (ctx.viewOnly) { ctx.toast("View-only access"); return true; } if (running) { ctx.toast("The autorouter is already running"); return true; }
  return openDialog(ctx);
}
export function install(): void {
  const pcb = root.CollabTools && root.CollabTools.pcb; if (!pcb || pcb.autorouteInstalled) return;
  try {
    const draw = pcb.drawOverlay; pcb.autorouteInstalled = true;
    pcb.drawOverlay = function (c: CanvasRenderingContext2D, view: any, ctx: any) { if (draw) draw.call(pcb, c, view, ctx); try { drawPreview(c, (ctx && ctx.K) || root.KiCadCanvas); } catch (e) { /* a preview must never break the canvas */ } };
  } catch (e) { /* no preview, the router still works */ }
}
