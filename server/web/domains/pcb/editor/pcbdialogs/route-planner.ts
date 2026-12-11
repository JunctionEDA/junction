// pcbdialogs/route-planner — Route > Route Planner... : the open connections as a person routing by hand needs to see
// them before the first track.  The planning is the C++ core's (pcbnew/analysis/autoroute/ar_router_planner.cpp, kind
// "route_plan", the desktop's DIALOG_ROUTE_PLANNER and the MCP's plan_routes run the same): the order to route in
// (pairs and critical nets first, then the fewest ways through), each connection's corridor from the router's coarse
// plan, the connections that cannot be made even alone with what stands in their way, the congested tile borders,
// and a probe line that lists what blocks it and where a via fits.  Nothing is laid.
import { E } from "../state";
import { centerOn } from "../../dialogs/editor";
import { overlayHooks } from "../overlays";
import { visibleRectNm } from "../view";
import { engineAnalysis, engineHasAnalysis, engineSync, engineUsable } from "../../engine/bridge";
import { checkField, ensureCss, form, h, numField, openDialog, selectField, textField } from "./ui";

type Pt = [number, number];
interface Blocker { what: string; at: Pt; layer: string; pad?: string; net?: string; gap?: number; need?: number }
interface Conn {
  order?: number; net: string; from: string; to: string; from_at: Pt; to_at: Pt; mm: number; width: number; clearance: number;
  alone: string; alone_mm?: number; alone_vias?: number; difficulty: number; closed_end?: string; corridor?: [number, number, string][];
  corridor_mm?: number; corridor_vias?: number; over_mm?: number; why?: string[]; straight_line?: { layer: string; blocked_by: Blocker[] }; detail?: string;
}
interface Hot { at: Pt; layer: string; over_mm: number; nets: string[] }
interface Probe { from: Pt; to: Pt; error?: string; clear_on?: string[]; blocked?: { layer: string; blocked_by: Blocker[] }[]; via_sites?: Pt[] }
export interface RoutePlan {
  open: number; in_scope: number; routes_alone: number; blocked_alone: number; sealed: number; not_tried: number;
  tile: number; overflow_mm: number; grid: number; layers: string[]; order: Conn[]; blocked: Conn[]; hot: Hot[]; probes?: Probe[]; ms: number; cut?: number; error?: string;
}

const CSS = `
.rpl{display:flex;flex-direction:column;gap:8px;min-width:0}
.rpl .cols{display:grid;grid-template-columns:250px minmax(0,1fr);gap:12px}
.rpl .list{border:1px solid var(--line);overflow:auto;max-height:230px;min-height:60px}
.rpl table{width:100%;border-collapse:collapse;font-size:var(--fs-sm)}
.rpl th,.rpl td{padding:3px 6px;border-bottom:1px solid var(--line);text-align:left;vertical-align:top}
.rpl th{position:sticky;top:0;background:var(--panel)}
.rpl tbody tr{cursor:pointer} .rpl tbody tr:hover,.rpl tbody tr.on{background:var(--sel-soft)}
.rpl .note{color:var(--ink-3);font-size:var(--fs-2xs);margin:2px 0}
.rpl h4{margin:6px 0 2px;font-size:var(--fs-sm)}
.rpl .sum{font-size:var(--fs-sm);line-height:1.5}
@media (max-width:760px){.rpl .cols{grid-template-columns:1fr}}
`;
let cssDone = false;
function css(): void { if (cssDone || typeof document === "undefined") return; cssDone = true; const s = document.createElement("style"); s.textContent = CSS; document.head.append(s); }
const KEY = "kc.routePlanner";
interface Saved { scope: string; nets: string; time: number; show: boolean; all: boolean }
function load(): Saved { const d: Saved = { scope: "board", nets: "", time: 4, show: true, all: true }; try { const j = JSON.parse(localStorage.getItem(KEY) || "null"); return j && typeof j === "object" ? Object.assign(d, j) : d; } catch { return d; } }
function save(s: Saved): void { try { localStorage.setItem(KEY, JSON.stringify(s)); } catch { /* private window */ } }
const f2 = (v: number | undefined): string => (typeof v === "number" ? String(Math.round(v * 100) / 100) : "");

/** Green for an easy connection, through amber, to red for the hardest (the desktop's difficultyColour). */
export function difficultyRgb(d: number, a: number): string {
  const t = Math.max(0, Math.min(1, d / 90));
  return t < 0.5 ? `rgba(${Math.round(60 + t * 2 * 185)},190,90,${a})` : `rgba(245,${Math.round(190 - (t - 0.5) * 2 * 130)},60,${a})`;
}
export function blockerText(b: Blocker): string {
  let s = b.pad ? `pad ${b.pad}` : b.what === "track" || b.what === "via" || b.what === "pour" ? `${b.what} of ${b.net || "no net"}` : b.what;
  if (b.gap !== undefined && b.need !== undefined) s += ` (${f2(b.gap)} of ${f2(b.need)} mm)`;
  return s;
}

interface Overlay { plan: RoutePlan; show: boolean; all: boolean; sel: { list: "order" | "blocked" | "hot"; i: number } | null }
let ov: Overlay | null = null; let hooked = false;

function drawPlan(g: CanvasRenderingContext2D): void {
  const o = ov; if (!o || !o.show) return;
  const p = o.plan;
  const line = (pts: Pt[], color: string, w: number): void => { if (pts.length < 2) return; g.strokeStyle = color; g.lineWidth = w; g.lineCap = "round"; g.lineJoin = "round"; g.beginPath(); g.moveTo(pts[0][0], pts[0][1]); for (const q of pts.slice(1)) g.lineTo(q[0], q[1]); g.stroke(); };
  const ring = (at: Pt, r: number, color: string, w: number, cross = false): void => {
    g.strokeStyle = color; g.lineWidth = w; g.beginPath(); g.arc(at[0], at[1], r, 0, Math.PI * 2); g.stroke();
    if (cross) { const k = r * 0.7; g.beginPath(); g.moveTo(at[0] - k, at[1] - k); g.lineTo(at[0] + k, at[1] + k); g.moveTo(at[0] + k, at[1] - k); g.lineTo(at[0] - k, at[1] + k); g.stroke(); }
  };
  g.save();
  p.order.forEach((c, i) => {
    const sel = !!o.sel && o.sel.list === "order" && o.sel.i === i;
    if (!sel && !o.all) return;
    const pts: Pt[] = [c.from_at, ...(c.corridor || []).map((q) => [q[0], q[1]] as Pt), c.to_at];
    line(pts, difficultyRgb(c.difficulty, sel ? 1 : 0.55), sel ? 0.35 : 0.15);
    if (sel) { ring(c.from_at, 0.6, difficultyRgb(c.difficulty, 1), 0.12); ring(c.to_at, 0.6, difficultyRgb(c.difficulty, 1), 0.12); }
  });
  p.blocked.forEach((c, i) => {
    const sel = !!o.sel && o.sel.list === "blocked" && o.sel.i === i;
    line([c.from_at, c.to_at], "rgba(230,60,60,0.95)", sel ? 0.3 : 0.12);
    for (const b of (c.straight_line && c.straight_line.blocked_by) || []) ring(b.at, sel ? 0.7 : 0.45, "rgba(230,60,60,0.95)", sel ? 0.14 : 0.08, true);
  });
  p.hot.forEach((x, i) => { const sel = !!o.sel && o.sel.list === "hot" && o.sel.i === i; if (sel || o.all) ring(x.at, sel ? 1.0 : 0.6, "rgba(245,120,30,0.9)", sel ? 0.2 : 0.1); });
  for (const pr of p.probes || []) {
    if (pr.error) continue;
    line([pr.from, pr.to], "rgba(90,160,240,0.95)", 0.2);
    for (const per of pr.blocked || []) for (const b of per.blocked_by) ring(b.at, 0.5, "rgba(230,60,60,0.95)", 0.1, true);
    for (const v of pr.via_sites || []) ring(v, 0.35, "rgba(80,200,120,0.95)", 0.1);
  }
  g.restore();
}

function parseXY(t: string): Pt | null {
  const m = t.replace(/;/g, ",").split(",").map((s) => Number(s.trim()));
  return m.length >= 2 && m.slice(0, 2).every((v) => isFinite(v)) && t.trim() ? [m[0], m[1]] : null;
}

/** The request the dialog sends (exported for the tests). */
export function plannerRequest(o: { scope: string; ref?: string; box?: [number, number, number, number]; nets: string; time: number; from?: string; to?: string; layer?: string }): Record<string, unknown> {
  const rq: Record<string, unknown> = { kind: "route_plan", time_s: Math.max(0, Math.min(120, o.time || 0)) };
  if (o.scope === "part" && o.ref) rq.ref = o.ref;
  if (o.scope === "view" && o.box) rq.box = o.box;
  const nets = o.nets.split(",").map((s) => s.trim()).filter(Boolean);
  if (nets.length) rq.nets = nets;
  const a = o.from ? parseXY(o.from) : null, b = o.to ? parseXY(o.to) : null;
  if (a && b) rq.probes = [Object.assign({ from: a, to: b }, o.layer && o.layer.trim() ? { layer: o.layer.trim() } : {})];
  return rq;
}

export function openRoutePlanner(ctx: ToolCtx): void {
  const doc = E.kdoc as KDoc | null;
  if (!doc || doc.type !== "pcb" || (doc as KDoc).fpEditor) { ctx.toast("Route Planner needs a board"); return; }
  ensureCss(); css();
  if (!hooked) { hooked = true; overlayHooks.push(drawPlan); }
  const S = load();
  const rr = (): void => { try { ctx.requestRender(); } catch { /* the canvas is not up */ } };
  const scope = selectField<string>(S.scope, [["board", "Whole board"], ["part", "Of the selected footprint"], ["view", "In the visible area"]], { key: "rp-scope" });
  const nets = textField(S.nets, { key: "rp-nets", placeholder: "Net names, comma separated (empty: every net)" });
  const time = numField(S.time, { key: "rp-time", digits: 1 });
  const from = textField("", { key: "rp-from", placeholder: "x, y (mm)" });
  const to = textField("", { key: "rp-to", placeholder: "x, y (mm)" });
  const layer = textField("", { key: "rp-layer", placeholder: "F.Cu (empty: every copper layer)" });
  const show = checkField(S.show, "Show on the board", { key: "rp-show", onChange: (v) => { S.show = v; save(S); if (ov) ov.show = v; rr(); } });
  const all = checkField(S.all, "Draw every corridor (else the selected one)", { key: "rp-all", onChange: (v) => { S.all = v; save(S); if (ov) ov.all = v; rr(); } });
  const summary = h("div", { class: "sum", "data-k": "summary" }, "Planning…");
  const orderEl = h("div", { class: "list", "data-k": "order" });
  const blockedEl = h("div", { class: "list", "data-k": "blocked" });
  const hotEl = h("div", { class: "list", "data-k": "hot" });

  const table = (heads: string[], rows: HTMLElement[][], list: "order" | "blocked" | "hot", focus: (i: number) => Pt, empty: string): HTMLElement => {
    if (!rows.length) return h("p", { class: "note", style: "padding:6px" }, empty);
    const trs = rows.map((cells, i) => {
      const tr = h("tr", null, ...cells.map((c) => h("td", null, c)));
      tr.addEventListener("click", () => {
        document.querySelectorAll(".rpl tr.on").forEach((x) => x.classList.remove("on")); tr.classList.add("on");
        if (ov) ov.sel = { list, i }; const at = focus(i); centerOn(at[0], at[1]); rr();
      });
      return tr;
    });
    return h("table", null, h("thead", null, h("tr", null, ...heads.map((x) => h("th", null, x)))), h("tbody", null, ...trs));
  };
  const span = (t: string, color?: string): HTMLElement => h("span", color ? { style: `color:${color}` } : null, t);

  function show_(p: RoutePlan): void {
    ov = { plan: p, show: show.get(), all: all.get(), sel: null };
    const mid = (c: Conn): Pt => [(c.from_at[0] + c.to_at[0]) / 2, (c.from_at[1] + c.to_at[1]) / 2];
    orderEl.replaceChildren(table(["#", "Net", "From → To", "mm", "Alone", "Difficulty", "Why"], p.order.map((c) => [
      span(String(c.order || "")), span(c.net), span(`${c.from} → ${c.to}`), span(f2(c.mm)),
      span(c.alone === "routes" ? `${f2(c.alone_mm)} mm, ${c.alone_vias || 0} via(s)` : c.alone),
      span(String(c.difficulty), difficultyRgb(c.difficulty, 1)), span((c.why || []).join("; ")),
    ]), "order", (i) => mid(p.order[i]), "Nothing to route in scope."));
    blockedEl.replaceChildren(table(["Net", "From → To", "Layer", "In the way"], p.blocked.map((c) => [
      span(c.net), span(`${c.from} → ${c.to}`), span(c.straight_line ? c.straight_line.layer : ""),
      span(c.straight_line && c.straight_line.blocked_by.length ? c.straight_line.blocked_by.map(blockerText).join(", ") : c.detail || "no way out of a pad"),
    ]), "blocked", (i) => mid(p.blocked[i]), "Every connection in scope can be made alone."));
    hotEl.replaceChildren(table(["At", "Layer", "Over (mm)", "Nets"], p.hot.map((x) => [span(`${f2(x.at[0])}, ${f2(x.at[1])}`), span(x.layer), span(f2(x.over_mm)), span(x.nets.join(", "))]),
      "hot", (i) => p.hot[i].at, "The coarse plan fits every connection."));
    const parts: (string | HTMLElement)[] = [];
    if (!p.in_scope) parts.push("Nothing to route here: every connection in scope is made.");
    else {
      parts.push(h("b", null, `${p.in_scope} open connection(s)`), `: ${p.routes_alone} route alone on the board as it stands, ${p.blocked_alone} are blocked and ${p.sealed} have a closed-in pad.`);
      if (p.not_tried) parts.push(` ${p.not_tried} were not tried in the time given.`);
      parts.push(h("br"), p.overflow_mm > 0 ? `The coarse plan cannot fit everything: ${f2(p.overflow_mm)} mm of track over capacity in ${p.hot.length} place(s). Use another layer there, or widen the channel.` : "The coarse plan fits every connection on the board's layers.");
    }
    for (const pr of p.probes || []) {
      parts.push(h("br"), h("b", null, "Probe: "));
      if (pr.error) { parts.push(pr.error); continue; }
      if (pr.clear_on && pr.clear_on.length) parts.push(`clear on ${pr.clear_on.join(", ")}. `);
      for (const per of pr.blocked || []) parts.push(`On ${per.layer}: ${per.blocked_by.map(blockerText).join(", ")}. `);
      if (pr.via_sites && pr.via_sites.length) parts.push(`A via fits at ${f2(pr.via_sites[0][0])}, ${f2(pr.via_sites[0][1])}.`);
    }
    parts.push(h("br"), h("span", { class: "note" }, `Tiles of ${f2(p.tile)} mm, grid ${f2(p.grid)} mm, ${p.ms} ms.`));
    summary.replaceChildren(...parts);
    rr();
  }

  async function plan(): Promise<void> {
    Object.assign(S, { scope: scope.get(), nets: nets.get(), time: time.get() }); save(S);
    let ref: string | undefined; let box: [number, number, number, number] | undefined;
    if (S.scope === "part") {
      const refs = (ctx as unknown as { selectionRefs?: () => string[] }).selectionRefs ? (ctx as unknown as { selectionRefs: () => string[] }).selectionRefs() : [];
      ref = refs[0];
      if (!ref) { summary.textContent = "Select a footprint first, or plan the whole board."; return; }
    } else if (S.scope === "view") {
      const r = visibleRectNm(); if (r) box = [r[0] / E.IU, r[1] / E.IU, (r[0] + r[2]) / E.IU, (r[1] + r[3]) / E.IU];
    }
    summary.textContent = "Planning…";
    try {
      if (engineUsable() && !engineHasAnalysis("route_plan")) await engineSync();
      if (!engineHasAnalysis("route_plan")) throw new Error("The Route Planner runs on the board engine, which is not loaded here yet. Reload the editor with the engine on, or use the desktop app (Route > Route Planner).");
      const a = (await engineAnalysis(plannerRequest({ scope: S.scope, ref, box, nets: S.nets, time: S.time, from: from.get(), to: to.get(), layer: layer.get() }) as { kind: string })) as unknown as RoutePlan | null;
      if (!a) throw new Error("The board engine could not plan this board.");
      if (a.error) throw new Error(a.error);
      show_(a);
    } catch (e) { ov = null; rr(); summary.replaceChildren(h("div", { style: "color:var(--danger, #c33)" }, e instanceof Error ? e.message : String(e))); }
  }

  openDialog({ title: "Route Planner", width: 1080, okLabel: "Close", persist: true,
    build(body) {
      const btn = h("button", { type: "button", class: "btn", "data-k": "plan" }, "Plan") as HTMLButtonElement;
      btn.addEventListener("click", () => { void plan(); });
      body.append(h("div", { class: "rpl" },
        h("div", { class: "cols" },
          h("div", null,
            form([["Connections:", scope.el], ["Only nets:", nets.el], ["Search time:", time.el, "s"]]),
            h("h4", null, "Probe a line"), form([["From:", from.el], ["To:", to.el], ["Layer:", layer.el]]),
            show.el, all.el, h("div", { style: "margin-top:6px" }, btn),
            h("p", { class: "note" }, "Nothing is laid. The planner reads the board as the router does, plans every open connection on a coarse grid of tiles and tries each one alone on the board as it stands. Route in the order given: pairs and critical nets first, then the connections with the fewest ways through. A connection that cannot be made even alone needs something moved first; the straight line between its pads says what is in the way.")),
          h("div", null, summary, h("h4", null, "Route order"), orderEl, h("h4", null, "Blocked: needs something moved"), blockedEl, h("h4", null, "Congested (the plan could not fit)"), hotEl))));
      void plan();
    },
    ok: () => { ov = null; rr(); return true; },
    cancel: () => { ov = null; rr(); return true; } });
}
