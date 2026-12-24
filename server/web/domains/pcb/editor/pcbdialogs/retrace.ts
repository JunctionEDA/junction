// pcbdialogs/retrace — Route > Retrace Selected... : fit the selected tracks (or every track, or the nets picked here)
// to the rules as they stand now, keeping their paths (pcb-tools/retrace.ts has the method).  The dialog previews
// each width and pair gap that changes and each change left out because it would break a clearance, then applies
// the lot as one undoable commit.
import { E } from "../state";
import { centerOn } from "../../dialogs/editor";
import { checkField, ensureCss, h, messageBox, openDialog, radioBox } from "./ui";

interface Row { id: string; net: string; layer: string; what: "width" | "gap"; from: number; to: number }
interface Skip { id: string; net: string; layer: string; what: "width" | "gap"; reason: string }
interface Plan { changes: KChange[]; rows: Row[]; skipped: Skip[]; label: string; tracks: number; pairs: number }
interface Api { retraceForCtx(ctx: ToolCtx, o: { ids?: string[] | null; nets?: string[] | null; widths?: boolean; gaps?: boolean }): Plan }
const PT = (): { retrace?: Api } | null => (window as unknown as { PcbTools?: { retrace?: Api } }).PcbTools || null;

const CSS = `
.rtr{display:flex;flex-direction:column;gap:8px;min-width:0}
.rtr .list{border:1px solid var(--line);overflow:auto;max-height:320px;min-height:120px}
.rtr table{width:100%;border-collapse:collapse;font-size:var(--fs-sm)}
.rtr th,.rtr td{padding:3px 6px;border-bottom:1px solid var(--line);text-align:left}
.rtr td.n{text-align:right;font-family:var(--mono);white-space:nowrap}
.rtr tbody tr{cursor:pointer} .rtr tbody tr:hover{background:var(--sel-soft)}
.rtr .note{color:var(--ink-3);font-size:var(--fs-2xs);margin:2px 0}
.rtr .warn{color:var(--warn)}
.rtr .opts{display:flex;gap:16px;flex-wrap:wrap;align-items:flex-start}
`;
let cssDone = false;
function css(): void { if (cssDone || typeof document === "undefined") return; cssDone = true; const s = document.createElement("style"); s.textContent = CSS; document.head.append(s); }
const mm = (v: number): string => `${(Math.round(v * 1000) / 1000).toFixed(3)} mm`;

export function openRetrace(ctx: ToolCtx): void {
  const doc = E.kdoc as KDoc | null;
  if (!doc || doc.type !== "pcb" || (doc as KDoc).fpEditor) { ctx.toast("Retrace needs a board"); return; }
  const api = PT(); if (!api || !api.retrace) { ctx.toast("The board tools are still loading"); return; }
  ensureCss(); css();
  const sel = Array.from(ctx.selection || []).filter((id) => { const it = doc.items.get(id); return it && (it.kind === "segment" || it.kind === "arc"); });
  const scope = radioBox("Scope", ["Selected tracks", "The selected tracks' nets", "Every track on the board"], sel.length ? 0 : 2, { key: "scope", onChange: () => preview() });
  if (!sel.length) { scope.enableItem(0, false); scope.enableItem(1, false); }
  const widths = checkField(true, "Track widths (custom rules, else the net class; pairs take the pair width)", { key: "widths" });
  const gaps = checkField(true, "Differential pair gaps (coupled runs move apart or together)", { key: "gaps" });
  const result = h("div", { class: "list", "data-k": "result" });
  const summary = h("p", { "data-k": "summary" });
  let plan: Plan | null = null;

  const optsNow = () => {
    const nets = scope.get() === 1 ? Array.from(new Set(sel.map((id) => { const n = K().kid(doc.items.get(id)!.node, "net"); return n ? String(n[n.length - 1]) : ""; }).filter(Boolean))) : null;
    return { ids: scope.get() === 0 ? sel : null, nets, widths: widths.get(), gaps: gaps.get() };
  };
  function preview(): void {
    plan = api!.retrace!.retraceForCtx(ctx, optsNow());
    const lines: HTMLElement[] = [];
    for (const r of plan.rows) {
      const tr = h("tr", { "data-id": r.id }, h("td", null, r.what === "width" ? "Width" : "Pair gap"), h("td", null, r.net), h("td", null, r.layer), h("td", { class: "n" }, mm(r.from)), h("td", { class: "n" }, "→ " + mm(r.to)));
      tr.addEventListener("click", () => focus(r.id)); lines.push(tr);
    }
    for (const r of plan.skipped) {
      const tr = h("tr", { "data-id": r.id, class: "warn" }, h("td", null, r.what === "width" ? "Width" : "Pair gap"), h("td", null, r.net), h("td", null, r.layer), h("td", { colspan: "2" }, "kept: " + r.reason));
      tr.addEventListener("click", () => focus(r.id)); lines.push(tr);
    }
    result.replaceChildren(lines.length ? h("table", null, h("thead", null, h("tr", null, h("th", null, "Change"), h("th", null, "Net"), h("th", null, "Layer"), h("th", null, "Now"), h("th", null, "Rule"))), h("tbody", null, ...lines))
      : h("p", { class: "note", style: "padding:8px" }, "Every track already matches the rules."));
    const nw = plan.rows.filter((r) => r.what === "width").length, ng = plan.rows.filter((r) => r.what === "gap").length;
    summary.textContent = `${plan.tracks} track${plan.tracks === 1 ? "" : "s"} checked: ${nw} width${nw === 1 ? "" : "s"} and ${ng} pair gap${ng === 1 ? "" : "s"} change${plan.skipped.length ? `, ${plan.skipped.length} kept because the change would break a clearance` : ""}.`;
    ctx.setHighlight(new Set(plan.rows.map((r) => r.id).concat(plan.skipped.map((r) => r.id)))); ctx.requestRender();
  }
  function focus(id: string): void {
    const it = doc!.items.get(id); if (!it) return; const a = K().kid(it.node, "start"), b = K().kid(it.node, "end");
    if (a && b) centerOn((Number(a[1]) + Number(b[1])) / 2, (Number(a[2]) + Number(b[2])) / 2);
  }
  for (const f of [widths.input, gaps.input]) f.addEventListener("change", preview);

  openDialog({ title: "Retrace", width: 760, okLabel: "Retrace", persist: true,
    build(body) {
      body.append(h("div", { class: "rtr" },
        h("p", { class: "note" }, "Fit routed copper to the rules as they stand now, keeping each track's path. Use it after changing a net class or a custom rule."),
        h("div", { class: "opts" }, scope.el, h("div", null, widths.el, gaps.el)), summary, result));
      preview();
    },
    ok: () => {
      if (E.viewOnly) { messageBox("Retrace", "This board is read-only."); return false; }
      if (plan && plan.changes.length) ctx.commit(plan.changes, plan.label);
      ctx.setHighlight(null); ctx.requestRender(); return true;
    },
    cancel: () => { ctx.setHighlight(null); ctx.requestRender(); return true; } });
}
const K = (): { kid(n: SNode, k: string): SNode | undefined } => (window as unknown as { KiCadCanvas: { kid(n: SNode, k: string): SNode | undefined } }).KiCadCanvas;
