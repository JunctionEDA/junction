// pcbdialogs/testpoints — Tools > Testpoint Manager... : the probe rules (side, smallest pad, pitch, edge and part
// clearance), every net with its test points or why it has none, Assign Missing (one point per net, as one undoable
// commit), Clear, and the report as CSV (pcb-tools/testpoints.ts has the method).
import { E } from "../state";
import { engineAnalysis, engineHasAnalysis } from "../../engine/bridge";
import { centerOn } from "../../dialogs/editor";
import { checkField, download, ensureCss, form, h, lenField, messageBox, openDialog, selectField, unitLabel } from "./ui";

type Side = "top" | "bottom" | "both";
interface Point { kind: string; id: string; ref: string; pad: string; index: number; x: number; y: number; sides: string[]; size: number; assigned: boolean; problems: string[] }
interface NetRow { net: string; pads: number; status: "covered" | "missing" | "unreachable"; points: Point[]; candidates: Point[]; problems: string[] }
interface Report { nets: NetRow[]; covered: number; missing: number; unreachable: number; total: number }
interface Rules { side: Side; minSize: number; minPitch: number; edgeClearance: number; partClearance: number; componentPads: boolean; skipSinglePad: boolean }
interface Api {
  testpointReport(doc: KDoc, r: Partial<Rules>): Report;
  assignTestpoints(doc: KDoc, r: Partial<Rules>, o?: { nets?: string[] | null }): { changes: KChange[]; picked: { net: string; point: Point }[]; left: { net: string; reason: string }[]; label: string };
  clearTestpoints(doc: KDoc, o?: { nets?: string[] | null; vias?: boolean }): { changes: KChange[]; label: string; count: number };
  testpointChanges(doc: KDoc, picked: { net: string; point: Point }[], side: Side): KChange[];
  testpointCsv(r: Report): string;
  DEFAULT_TP_RULES: Rules;
}
const PT = (): { testpoints?: Api } | null => (window as unknown as { PcbTools?: { testpoints?: Api } }).PcbTools || null;

const CSS = `
.tpm{display:flex;flex-direction:column;gap:8px;min-width:0}
.tpm .cols{display:grid;grid-template-columns:260px minmax(0,1fr);gap:12px}
.tpm .list{border:1px solid var(--line);overflow:auto;max-height:360px;min-height:200px}
.tpm table{width:100%;border-collapse:collapse;font-size:var(--fs-sm)}
.tpm th,.tpm td{padding:3px 6px;border-bottom:1px solid var(--line);text-align:left;vertical-align:top}
.tpm th{position:sticky;top:0;background:var(--panel)}
.tpm tbody tr{cursor:pointer} .tpm tbody tr:hover{background:var(--sel-soft)}
.tpm .ok{color:var(--ok, var(--ink-2))} .tpm .miss{color:var(--warn)} .tpm .bad{color:var(--err, var(--warn))}
.tpm .note{color:var(--ink-3);font-size:var(--fs-2xs);margin:2px 0}
.tpm .btns{display:flex;gap:6px;flex-wrap:wrap}
@media (max-width:760px){.tpm .cols{grid-template-columns:1fr}}
`;
let cssDone = false;
function css(): void { if (cssDone || typeof document === "undefined") return; cssDone = true; const s = document.createElement("style"); s.textContent = CSS; document.head.append(s); }
const KEY = "kc.testpointRules";
function loadRules(d: Rules): Rules { try { const j = JSON.parse(localStorage.getItem(KEY) || "null"); return j && typeof j === "object" ? Object.assign({}, d, j) : Object.assign({}, d); } catch { return Object.assign({}, d); } }
function saveRules(r: Rules): void { try { localStorage.setItem(KEY, JSON.stringify(r)); } catch { /* private window */ } }
const where = (p: Point): string => p.kind === "via" ? `via (${p.x}, ${p.y})` : `${p.ref}.${p.pad}`;

export function openTestpointManager(ctx: ToolCtx): void {
  const doc = E.kdoc as KDoc | null;
  if (!doc || doc.type !== "pcb" || (doc as KDoc).fpEditor) { ctx.toast("The Testpoint Manager needs a board"); return; }
  const api = PT(); if (!api || !api.testpoints) { ctx.toast("The board tools are still loading"); return; }
  ensureCss(); css();
  const T = api.testpoints; const ro = !!E.viewOnly; const R = loadRules(T.DEFAULT_TP_RULES);
  const side = selectField<Side>(R.side, [["bottom", "Bottom (bed of nails)"], ["top", "Top"], ["both", "Both sides (flying probe)"]], { key: "side", onChange: () => refresh() });
  const minSize = lenField(R.minSize, { key: "minSize", min: 0, onChange: () => refresh() });
  const minPitch = lenField(R.minPitch, { key: "minPitch", min: 0, onChange: () => refresh() });
  const edge = lenField(R.edgeClearance, { key: "edge", min: 0, onChange: () => refresh() });
  const part = lenField(R.partClearance, { key: "part", min: 0, onChange: () => refresh() });
  const smd = checkField(R.componentPads, "Allow a part's own SMD pads", { key: "componentPads", onChange: () => refresh() });
  const single = checkField(R.skipSinglePad, "Skip nets with one pad", { key: "skipSingle", onChange: () => refresh() });
  const summary = h("p", { "data-k": "summary" });
  const list = h("div", { class: "list", "data-k": "nets" });
  const rules = (): Rules => ({ side: side.get(), minSize: minSize.get(), minPitch: minPitch.get(), edgeClearance: edge.get(), partClearance: part.get(), componentPads: smd.get(), skipSinglePad: single.get() });
  let rep: Report | null = null;

  // the plan comes from the C++ core (pcbnew/analysis/testpoints.cpp, the desktop's dialog) when the engine runs, else
  // from the TypeScript twin; the two give the same answer (tools/wasm-engine/compare/tools-compare.cjs)
  let seq = 0;
  async function report(r: Rules): Promise<Report> {
    if (engineHasAnalysis("testpoints")) {
      const a = await engineAnalysis({ kind: "testpoints", rules: r as unknown as Record<string, unknown> });
      if (a && !a.error) return a as unknown as Report;
    }
    return T.testpointReport(doc as KDoc, r);
  }
  function refresh(): void {
    const r = rules(); saveRules(r); const my = ++seq;
    void report(r).then((got) => { if (my === seq) show(r, got); });
  }
  function show(r: Rules, got: Report): void {
    rep = got;
    summary.textContent = `${rep.total} net${rep.total === 1 ? "" : "s"}: ${rep.covered} covered, ${rep.missing} without a test point, ${rep.unreachable} that nothing on the ${r.side === "both" ? "board" : r.side} can reach.`;
    const rows = rep.nets.map((n) => {
      const cls = n.status === "covered" ? "ok" : n.status === "missing" ? "miss" : "bad";
      const pts = n.points.map(where).join(", ") || (n.candidates.length ? `— (${n.candidates.length} candidate${n.candidates.length === 1 ? "" : "s"}, best ${where(n.candidates[0])})` : "—");
      const tr = h("tr", { "data-net": n.net }, h("td", null, n.net), h("td", { class: cls }, n.status === "covered" ? "Covered" : n.status === "missing" ? "No test point" : "Unreachable"), h("td", null, pts), h("td", { class: "note" }, n.problems.slice(0, 2).join("; ")));
      tr.addEventListener("click", () => { const p = n.points[0] || n.candidates[0]; ctx.setHighlight(new Set([...n.points, ...n.candidates].map((q) => q.id))); ctx.requestRender(); if (p) centerOn(p.x, p.y); });
      return tr;
    });
    list.replaceChildren(rows.length ? h("table", null, h("thead", null, h("tr", null, h("th", null, "Net"), h("th", null, "Status"), h("th", null, "Test points"), h("th", null, "Notes"))), h("tbody", null, ...rows))
      : h("p", { class: "note", style: "padding:8px" }, "The board has no nets yet."));
  }
  const assign = (): void => {
    if (ro) { messageBox("Testpoint Manager", "This board is read-only."); return; }
    void (async () => {
    const R0 = rules(); let r: { changes: KChange[]; picked: { net: string; point: Point }[]; left: { net: string; reason: string }[]; label: string } | null = null;
    if (engineHasAnalysis("testpoints")) {
      const a = await engineAnalysis({ kind: "testpoints", rules: R0 as unknown as Record<string, unknown>, assign: true });
      const as = a && !a.error ? a.assign as { picked: { net: string; point: Point }[]; left: { net: string; reason: string }[]; label: string } | undefined : undefined;
      if (as) r = { ...as, changes: T.testpointChanges(doc as KDoc, as.picked, R0.side) };
    }
    if (!r) r = T.assignTestpoints(doc as KDoc, R0);
    if (r.changes.length) ctx.commit(r.changes, r.label);
    refresh();
    const left = r.left.length ? ` ${r.left.length} net${r.left.length === 1 ? "" : "s"} still have none: ${r.left.slice(0, 6).map((l) => `${l.net} (${l.reason})`).join("; ")}${r.left.length > 6 ? "; …" : ""}.` : "";
    messageBox("Testpoint Manager", `${r.picked.length} test point${r.picked.length === 1 ? "" : "s"} assigned.${left}`);
    })();
  };
  const clear = (): void => {
    if (ro) { messageBox("Testpoint Manager", "This board is read-only."); return; }
    const c = T.clearTestpoints(doc as KDoc, { vias: true }); if (c.changes.length) ctx.commit(c.changes, c.label); refresh();
  };
  const exportCsv = (): void => { if (rep) download(`${String((doc as unknown as { name?: string }).name || "board").replace(/\.kicad_pcb$/, "")}-testpoints.csv`, T.testpointCsv(rep), "text/csv"); };

  openDialog({ title: "Testpoint Manager", width: 940, okLabel: "Close", persist: true,
    build(body) {
      const btn = (label: string, k: string, fn: () => void, off = false) => { const b = h("button", { type: "button", class: "btn", "data-k": k }, label) as HTMLButtonElement; b.disabled = off; b.addEventListener("click", fn); return b; };
      body.append(h("div", { class: "tpm" },
        h("p", { class: "note" }, "A test point is a pad marked \"Test point pad\" (Pad Properties, Fabrication property), a TestPoint footprint, or a via left open in the solder mask on the probe side. Assign gives every net that has none its best point: a test pad, then a through-hole pad, then a via."),
        h("div", { class: "cols" },
          h("div", null, form([["Probe side", side.el], ["Smallest pad", minSize.el, unitLabel()], ["Pitch", minPitch.el, unitLabel()], ["From board edge", edge.el, unitLabel()], ["From other parts", part.el, unitLabel()]]), smd.el, single.el,
            h("div", { class: "btns", style: "margin-top:8px" }, btn("Assign Missing", "assign", assign, ro), btn("Clear All", "clear", clear, ro), btn("Export Report...", "export", exportCsv))),
          h("div", null, summary, list))));
      refresh();
    },
    ok: () => { ctx.setHighlight(null); ctx.requestRender(); return true; },
    cancel: () => { ctx.setHighlight(null); ctx.requestRender(); return true; } });
}
