// pcbdialogs/layout-candidates.ts — Tools > Layout Candidates...: Auto Place run several ways (a seed that changes
// the order the blocks go down in, and the spacing), every result scored (length left to route, crossings, routing
// congestion, clashes, area) and drawn small, side by side with the board as it stands.  One can be applied to the
// board (one undo step), and any of them saved as branches of the project (each branch starts with that placement as
// its first edit), opened, compared with main in the Compare window, and merged from History like any branch.
// The placements, the scores and the small drawings are the shared C++ core's (pcbnew/analysis/layout_candidates.cpp,
// kind "layout_candidates": the desktop's DIALOG_LAYOUT_CANDIDATES and the MCP's layout_candidates show the same).
import { E } from "../state";
import { state } from "../appstore";
import { engineAnalysis, engineHasAnalysis } from "../../engine/bridge";
import { ensureCss, form, h, messageBox, numField, openDialog, selectField, spinField } from "./ui";

export interface CandidateMetrics { ratsnest: number; connections: number; crossings: number; peak: number; overflow: number; clashes: number; outside: number; area: number; fill: number; longest: number }
export interface CandidatePreview { parts: (string | number)[][]; lines: number[][]; hot: number[][]; box: number[] }
export interface CandidatePlacement { ref: string; id: string; x: number; y: number; rot: number; side: "front" | "back"; group: string }
export interface LayoutCandidate { rank: number; name: string; choice: string; seed: number; spacing: number; cost: number; score: number; metrics: CandidateMetrics; placements: CandidatePlacement[]; groups: number; preview?: CandidatePreview }
export interface CandidatesAnswer { candidates: LayoutCandidate[]; current: { cost: number; score: number; metrics: CandidateMetrics; preview?: CandidatePreview }; outline: number[][]; weights: Record<string, number>; error?: string; cancelled?: boolean }

const CSS = `
.lcand{display:flex;flex-direction:column;gap:8px;min-width:0}
.lcand .opts{display:flex;gap:14px;flex-wrap:wrap;align-items:flex-end}
.lcand .note{color:var(--ink-3);font-size:var(--fs-2xs);margin:2px 0}
.lcand .cards{display:grid;grid-template-columns:repeat(auto-fill,minmax(210px,1fr));gap:10px;overflow:auto;max-height:min(58vh,560px);padding:2px}
.lcand .card{border:1px solid var(--line);border-radius:var(--r-2,4px);padding:6px;cursor:pointer;background:var(--panel);display:flex;flex-direction:column;gap:4px;min-width:0}
.lcand .card.on{outline:2px solid var(--accent,#4c8dff);outline-offset:-1px}
.lcand .card.cur{cursor:default}
.lcand .card canvas{width:100%;height:150px;display:block;background:var(--paper);border:1px solid var(--line)}
.lcand .card .hd{display:flex;justify-content:space-between;align-items:baseline;gap:6px;font-size:var(--fs-sm)}
.lcand .card .hd b{font-size:var(--fs-md,14px)}
.lcand .card .sub{color:var(--ink-3);font-size:var(--fs-2xs);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.lcand .card table{width:100%;border-collapse:collapse;font-size:var(--fs-2xs)}
.lcand .card td{padding:1px 2px} .lcand .card td.n{text-align:right;font-family:var(--mono,monospace)}
.lcand .card td.best{color:var(--ok,#1a7f37);font-weight:600} .lcand .card td.bad{color:var(--err,#d1242f)}
.lcand .card label{display:flex;gap:4px;align-items:center;font-size:var(--fs-2xs)}
.lcand .card .br{font-size:var(--fs-2xs);color:var(--ok,#1a7f37)}
.lcand .row{display:flex;gap:6px;flex-wrap:wrap;align-items:center}
`;
let cssDone = false;
function css(): void { ensureCss(); if (cssDone || typeof document === "undefined") return; cssDone = true; const s = document.createElement("style"); s.textContent = CSS; document.head.append(s); }

interface KApi { kid(n: unknown, k: string): unknown[] | null; str(v: unknown): string; atOf(n: unknown): [number, number, number] }
interface PApi { transformChanges(doc: unknown, ids: string[], fn: (node: unknown) => unknown): KChange[]; flipNode(node: unknown, x: number, doc: unknown): void; rotateNode(node: unknown, x: number, y: number, deg: number): void; translateNode(node: unknown, dx: number, dy: number): void }
const KC = (): KApi => (window as unknown as { KiCadCanvas: KApi }).KiCadCanvas;
const PT = (): PApi | null => (window as unknown as { PcbTools?: PApi }).PcbTools || null;

/** The wire changes that move the footprints to a candidate's placements (router/place.ts placementChanges). */
export function candidateChanges(doc: KDoc, placements: CandidatePlacement[]): KChange[] {
  const K = KC(), P = PT(); if (!P) return [];
  const norm = (d: number): number => ((Math.round(d * 1e6) / 1e6) % 360 + 360) % 360;
  const out: KChange[] = [];
  for (const pl of placements) {
    const it = doc.items.get(pl.id) as { id: string; kind: string } | undefined; if (!it || it.kind !== "footprint") continue;
    out.push(...P.transformChanges(doc, [it.id], (node) => {
      const layer = K.kid(node, "layer"); const back = !!layer && K.str(layer[1]) === "B.Cu"; let [x, y, rot] = K.atOf(node);
      if ((pl.side === "back") !== back) { P.flipNode(node, x, doc); [x, y, rot] = K.atOf(node); }
      const turn = norm(pl.rot - rot); if (turn) P.rotateNode(node, x, y, turn);
      if (Math.abs(pl.x - x) > 1e-9 || Math.abs(pl.y - y) > 1e-9) P.translateNode(node, pl.x - x, pl.y - y);
      return Math.abs(pl.x - x) > 1e-9 || Math.abs(pl.y - y) > 1e-9 || turn !== 0 || (pl.side === "back") !== back;
    }));
  }
  return out;
}

/** One candidate (or the board as it stands) drawn into a canvas: outline, parts, connections, busy cells. */
export function drawCandidate(cv: HTMLCanvasElement, p: CandidatePreview | undefined, outline: number[][]): void {
  const dpr = window.devicePixelRatio || 1, W = cv.clientWidth || 200, H = cv.clientHeight || 150;
  cv.width = W * dpr; cv.height = H * dpr;
  const g = cv.getContext("2d"); if (!g || !p) return;
  g.setTransform(dpr, 0, 0, dpr, 0, 0); g.clearRect(0, 0, W, H);
  const cs = getComputedStyle(cv), ink = cs.getPropertyValue("--ink").trim() || "#222", ink3 = cs.getPropertyValue("--ink-3").trim() || "#888";
  let x0 = p.box[0], y0 = p.box[1], x1 = p.box[2], y1 = p.box[3];
  for (const q of p.parts) for (let i = 2; i < q.length; i += 2) { x0 = Math.min(x0, +q[i]); x1 = Math.max(x1, +q[i]); y0 = Math.min(y0, +q[i + 1]); y1 = Math.max(y1, +q[i + 1]); }
  if (!(x1 > x0) || !(y1 > y0)) return;
  const s = Math.min((W - 12) / (x1 - x0), (H - 12) / (y1 - y0)), ox = (W - (x1 - x0) * s) / 2 - x0 * s, oy = (H - (y1 - y0) * s) / 2 - y0 * s;
  const X = (x: number) => x * s + ox, Y = (y: number) => y * s + oy;
  for (const c of p.hot) { g.fillStyle = `rgba(220,50,40,${Math.min(0.55, 0.12 + 0.3 * (c[3] - 0.5))})`; g.fillRect(X(c[0]), Y(c[1]), c[2] * s, c[2] * s); }
  g.strokeStyle = ink; g.lineWidth = 1.2; g.beginPath();
  if (outline.length >= 3) { outline.forEach((q, i) => (i ? g.lineTo(X(q[0]), Y(q[1])) : g.moveTo(X(q[0]), Y(q[1])))); g.closePath(); }
  else g.rect(X(p.box[0]), Y(p.box[1]), (p.box[2] - p.box[0]) * s, (p.box[3] - p.box[1]) * s);
  g.stroke();
  g.strokeStyle = "rgba(60,130,240,.55)"; g.lineWidth = 0.6; g.beginPath();
  for (const l of p.lines) { g.moveTo(X(l[0]), Y(l[1])); g.lineTo(X(l[2]), Y(l[3])); }
  g.stroke();
  for (const q of p.parts) {
    g.beginPath(); for (let i = 2; i < q.length; i += 2) (i === 2 ? g.moveTo(X(+q[i]), Y(+q[i + 1])) : g.lineTo(X(+q[i]), Y(+q[i + 1]))); g.closePath();
    g.setLineDash(q[1] ? [3, 2] : []); g.strokeStyle = q[1] ? ink3 : ink; g.lineWidth = 0.9; g.fillStyle = q[1] ? "rgba(90,110,200,.10)" : "rgba(200,60,50,.12)"; g.fill(); g.stroke();
  }
  g.setLineDash([]);
}

const METRICS: [keyof CandidateMetrics, string, (v: number) => string][] = [
  ["ratsnest", "To route", (v) => v.toFixed(0) + " mm"], ["crossings", "Crossings", (v) => String(v)], ["peak", "Busiest spot", (v) => Math.round(v * 100) + " %"],
  ["overflow", "Over capacity", (v) => v.toFixed(1) + " %"], ["clashes", "Clashes", (v) => String(v)], ["outside", "Off board", (v) => String(v)], ["area", "Area", (v) => v.toFixed(0) + " mm²"],
];

interface Saved { count: number; seed: number; spacing: number; wr: number; wx: number; wc: number; wa: number }
const KEY = "kc.layoutCandidates";
function saved(): Saved { const d: Saved = { count: 4, seed: 1, spacing: 0.5, wr: 1, wx: 1, wc: 1, wa: 1 }; try { const j = JSON.parse(localStorage.getItem(KEY) || "null"); return j && typeof j === "object" ? Object.assign(d, j) : d; } catch { return d; } }

async function call(path: string, method: string, body?: unknown): Promise<any> {
  const r = await fetch(path, { method, credentials: "same-origin", headers: body === undefined ? {} : { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
  const t = await r.text(); let j: any = null; try { j = t ? JSON.parse(t) : null; } catch { j = null; }
  if (!r.ok) throw new Error((j && j.message) || `The server refused the request (${r.status}).`);
  return j;
}

/** What a branch made from a candidate is called and described as. */
export function candidateBranch(c: LayoutCandidate): { name: string; description: string } {
  const m = c.metrics;
  return { name: `Layout ${c.name}`, description: `Layout candidate ${c.name} (${c.choice}): score ${c.score}, ${m.ratsnest.toFixed(0)} mm to route, ${m.crossings} crossings, busiest spot ${Math.round(m.peak * 100)} %, ${m.clashes} clashes.` };
}

export function openLayoutCandidates(ctx: ToolCtx): void {
  const doc = E.kdoc as KDoc | null;
  if (!doc || doc.type !== "pcb" || (doc as { fpEditor?: boolean }).fpEditor) { ctx.toast("Layout Candidates needs a board"); return; }
  if (!engineHasAnalysis("layout_candidates")) { messageBox("Layout Candidates", "Layout Candidates runs on the board engine, which is not loaded here (Preferences > Board Engine, or the desktop app)."); return; }
  css();
  const ro = !!E.viewOnly, S = saved();
  const all: string[] = [], sel: string[] = [];
  for (const it of doc.items.values() as Iterable<{ id: string; kind: string; ref?: string }>) if (it.kind === "footprint" && it.ref) { all.push(it.ref); if (ctx.selection && ctx.selection.has(it.id)) sel.push(it.ref); }
  if (!all.length) { ctx.toast("Layout Candidates: the board has no footprints"); return; }
  const scope = selectField<string>(sel.length > 1 ? "sel" : "all", sel.length > 1 ? [["all", `All unlocked footprints (${all.length})`], ["sel", `Selected footprints (${sel.length})`]] : [["all", `All unlocked footprints (${all.length})`]], { key: "scope" });
  const count = spinField(S.count, { min: 2, max: 12, key: "count" }), seed = spinField(S.seed, { min: 1, max: 9999, key: "seed" }), spacing = numField(S.spacing, { key: "spacing", digits: 2 });
  const wr = numField(S.wr, { key: "w-ratsnest", digits: 1 }), wx = numField(S.wx, { key: "w-crossings", digits: 1 }), wc = numField(S.wc, { key: "w-congestion", digits: 1 }), wa = numField(S.wa, { key: "w-area", digits: 1 });
  const cards = h("div", { class: "cards" }), status = h("p", { class: "note" }, "Generate runs Auto Place several ways and scores each result. Nothing on the board changes until you apply one.");
  const actions = h("div", { class: "row" });
  let ans: CandidatesAnswer | null = null, pick = -1, busy = false;
  const keep = new Set<string>();                       // candidates ticked for Save as Branches
  const branches = new Map<string, { projectId: string; docId: string | null }>();   // candidate name -> its branch
  const pid = String((state.project && state.project.projectId) || ""), docId = state.doc ? String(state.doc.docId || "") : "";

  const btn = (label: string, fn: () => void, enabled = true, key?: string): HTMLButtonElement => { const b = h("button", { class: "btn", type: "button", onclick: fn, "data-k": key || null }, label) as HTMLButtonElement; b.disabled = !enabled; return b; };
  function renderButtons(): void {
    const c = ans && pick >= 0 ? ans.candidates[pick] : null, br = c ? branches.get(c.name) : null;
    actions.replaceChildren(
      btn(busy ? "Working..." : ans ? "Generate Again" : "Generate", () => void generate(), !busy, "generate"),
      btn("Apply to Board", apply, !busy && !ro && !!c, "apply"),
      btn(`Save as Branches${keep.size ? ` (${keep.size})` : ""}`, () => void saveBranches(), !busy && !ro && !!pid && keep.size > 0, "branches"),
      btn("Compare with Main...", () => { if (br) compare(c!, br); }, !!br && !!br.docId, "compare"),
      btn("Open Branch", () => { if (br) window.open(`/p/${br.projectId}/edit${br.docId ? `?doc=${br.docId}` : ""}`, "_blank"); }, !!br, "open-branch"));
  }
  function compare(c: LayoutCandidate, br: { projectId: string; docId: string | null }): void {
    const review = (window as unknown as { CollabReview?: { openCompare?(o: unknown): void } }).CollabReview;
    if (!review || !review.openCompare) { ctx.toast("Compare is not available in this build"); return; }
    review.openCompare({ a: { kind: "at", docId, seq: "head", label: "main" }, b: { kind: "at", docId: br.docId, seq: "head", label: `Layout ${c.name}` } });
  }
  function card(title: string, sub: string, score: number, m: CandidateMetrics, preview: CandidatePreview | undefined, i: number, c: LayoutCandidate | null): HTMLElement {
    const cv = h("canvas");
    const best = (k: keyof CandidateMetrics): number => Math.min(...ans!.candidates.map((x) => x.metrics[k] as number));
    const rows = METRICS.map(([k, label, fmt]) => h("tr", null, h("td", null, label), h("td", { class: "n" + (c && (m[k] as number) <= best(k) + 1e-9 ? " best" : "") + ((k === "clashes" || k === "outside") && m[k] > 0 ? " bad" : "") }, fmt(m[k] as number))));
    const el = h("div", { class: "card" + (c ? "" : " cur") + (i === pick ? " on" : ""), "data-candidate": c ? c.name : "current" },
      h("div", { class: "hd" }, h("b", null, title), h("span", null, `score ${score}`)), h("div", { class: "sub", title: sub }, sub), cv, h("table", null, ...rows));
    if (c) {
      const tick = h("input", { type: "checkbox", checked: keep.has(c.name), "data-k": "keep-" + c.name }) as HTMLInputElement;
      tick.addEventListener("click", (ev) => { ev.stopPropagation(); if (tick.checked) keep.add(c.name); else keep.delete(c.name); renderButtons(); });
      const br = branches.get(c.name);
      el.append(br ? h("div", { class: "br" }, `Saved as branch "Layout ${c.name}"`) : h("label", null, tick, "Keep as a branch"));
      el.addEventListener("click", () => { pick = i; for (const x of Array.from(cards.children)) x.classList.toggle("on", x === el); renderButtons(); });
    }
    requestAnimationFrame(() => drawCandidate(cv, preview, ans ? ans.outline : []));
    return el;
  }
  function render(): void {
    if (!ans) { cards.replaceChildren(); renderButtons(); return; }
    cards.replaceChildren(card("Board now", "as it stands", ans.current.score, ans.current.metrics, ans.current.preview, -2, null),
      ...ans.candidates.map((c, i) => card(`${c.rank}. Layout ${c.name}`, c.choice, c.score, c.metrics, c.preview, i, c)));
    renderButtons();
  }
  async function generate(): Promise<void> {
    if (busy) return;
    const o = { count: Math.round(count.get()), seed: Math.round(seed.get()), spacing: Math.max(0, spacing.get() || 0), wr: wr.get(), wx: wx.get(), wc: wc.get(), wa: wa.get() };
    try { localStorage.setItem(KEY, JSON.stringify(o)); } catch { /* private window */ }
    busy = true; status.textContent = `Placing ${o.count} ways...`; renderButtons();
    try {
      const a = await engineAnalysis({ kind: "layout_candidates", count: o.count, seed: o.seed, spacing: o.spacing, footprints: scope.get() === "sel" ? sel.map((ref) => ({ ref })) : undefined,
        weights: { ratsnest: o.wr, crossings: o.wx, congestion: o.wc, area: o.wa } }) as unknown as CandidatesAnswer | null;
      if (!a || a.error || !Array.isArray(a.candidates)) { status.textContent = (a && a.error) || "The board engine did not answer."; return; }
      ans = a; pick = a.candidates.length ? 0 : -1; keep.clear(); branches.clear();
      const b = a.candidates[0];
      status.textContent = b ? `${a.candidates.length} candidates, best first. Layout ${b.name} leaves ${b.metrics.ratsnest.toFixed(0)} mm to route with ${b.metrics.crossings} crossings (the board now: ${a.current.metrics.ratsnest.toFixed(0)} mm, ${a.current.metrics.crossings} crossings). Green is the best figure of each row; red cells are where routing would be tight.` : "No candidate could be placed.";
    } finally { busy = false; render(); }
  }
  function apply(): void {
    const c = ans && pick >= 0 ? ans.candidates[pick] : null; if (!c || !E.kdoc) return;
    const changes = candidateChanges(E.kdoc as KDoc, c.placements);
    if (changes.length) ctx.commit(changes, `layout candidate ${c.name}`); ctx.requestRender();
    ctx.toast(`Layout ${c.name} applied: ${changes.length} footprint${changes.length === 1 ? "" : "s"} moved, ${c.metrics.ratsnest.toFixed(0)} mm left to route`, 6000);
  }
  async function saveBranches(): Promise<void> {
    if (!ans || !E.kdoc || busy) return;
    busy = true; renderButtons(); const made: string[] = [], errs: string[] = [];
    for (const c of ans.candidates) {
      if (!keep.has(c.name) || branches.has(c.name)) continue;
      const changes = candidateChanges(E.kdoc as KDoc, c.placements);
      if (!changes.length) { errs.push(`Layout ${c.name}: it moves nothing`); continue; }
      const nm = candidateBranch(c); let name = nm.name;
      try {
        let r: any = null;
        for (let n = 1; n < 30 && !r; n++) {
          try { r = await call(`/api/projects/${pid}/branches`, "POST", { name, description: nm.description, edits: [{ docId, changes }] }); }
          catch (e) { if (e instanceof Error && /already a branch/i.test(e.message)) name = `${nm.name} (${n + 1})`; else throw e; }
        }
        if (!r) throw new Error("no free branch name");
        const twin = Array.isArray(r.docs) ? r.docs.find((d: any) => d.from === docId) : null;
        branches.set(c.name, { projectId: r.projectId, docId: twin ? String(twin.docId) : null }); keep.delete(c.name); made.push(name);
      } catch (e) { errs.push(`Layout ${c.name}: ${e instanceof Error ? e.message : String(e)}`); }
    }
    busy = false; render();
    status.textContent = (made.length ? `Saved ${made.length === 1 ? "branch" : "branches"} ${made.join(", ")}. Pick one and Compare with Main, open it, or merge it from History > Branches. ` : "") + errs.join(" ");
  }
  openDialog({ title: "Layout Candidates", width: 980, noOk: true, modeless: true, persist: "layoutCandidates",
    build(body) {
      body.append(h("div", { class: "lcand" },
        h("div", { class: "opts" }, form([["Place:", scope.el], ["Candidates:", count.el], ["Spacing (mm):", spacing.el], ["Seed:", seed.el]]),
          form([["Weight, length to route:", wr.el], ["Weight, crossings:", wx.el], ["Weight, congestion:", wc.el], ["Weight, area:", wa.el]])),
        status, cards, actions,
        h("p", { class: "note" }, !pid ? "Branches are kept for online projects." : "Tick candidates and Save as Branches to keep them side by side: each branch is the project with that placement, ready to route, compare and merge.")));
      render();
    }, ok: () => true });
}
