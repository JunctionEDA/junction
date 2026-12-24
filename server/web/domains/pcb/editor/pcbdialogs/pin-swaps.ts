// pcbdialogs/pin-swaps — Tools > Optimize Pin and Gate Swaps... : let the parts' interchangeable pins (their Swap
// Groups field) and gates (the footprint's units) take the nets that make the connections shortest, which uncrosses
// the ratsnest before routing (pcb-tools/pin-swap.ts has the method).  The dialog lists the footprints that can
// swap, previews the plan (the pads that change are highlighted, with the length before and after), applies it as one
// undoable commit, and then offers Update Schematic from PCB so the schematic follows (as pin swaps, unit swaps or
// relabelled nets: that dialog's own options).
import { E } from "../state";
import { engineAnalysis, engineHasAnalysis } from "../../engine/bridge";
import { centerOn } from "../../dialogs/editor";
import { checkField, ensureCss, h, messageBox, openDialog } from "./ui";

interface SwapMove { key: string; ref: string; pad: string; from: string; to: string }
interface SwapSummary { ref: string; id: string; kind: "pins" | "gates"; group: string; before: number; after: number; moves: number; skipped: string[] }
interface SwapResult { moves: SwapMove[]; summary: SwapSummary[]; before: number; after: number; plan: unknown }
interface SwapGroup { name: string; pins: string[] }
interface PinSwapApi {
  optimizeSwaps(doc: KDoc, o: { ids?: string[]; pins?: boolean; gates?: boolean }): SwapResult;
  optimizeSwapsChanges(doc: KDoc, r: SwapResult, override?: boolean): { changes: KChange[]; label: string } | { error: string };
  swapGroupsOf(fp: KItem): SwapGroup[];
  swapGroupProblems(doc: KDoc): { id: string; ref: string; message: string }[];
  swapResultFromMoves(doc: KDoc, r: { moves: SwapMove[]; summary: SwapSummary[]; before: number; after: number }): SwapResult;
}
interface SwapNetsApi { footprintUnits(fp: KItem): { name: string; pins: string[] }[] }
const PT = (): { pinSwap?: PinSwapApi; swapNets?: SwapNetsApi } | null => (window as unknown as { PcbTools?: { pinSwap?: PinSwapApi; swapNets?: SwapNetsApi } }).PcbTools || null;

const CSS = `
.psw{display:flex;flex-direction:column;gap:8px;min-width:0}
.psw .cols{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1.4fr);gap:12px;min-height:280px}
.psw .list{border:1px solid var(--line);overflow:auto;max-height:340px}
.psw .list label{display:flex;gap:6px;align-items:center;padding:4px 8px;border-bottom:1px solid var(--line);font-size:var(--fs-sm)}
.psw .list label small{color:var(--ink-3);margin-left:auto;text-align:right}
.psw table{width:100%;border-collapse:collapse;font-size:var(--fs-sm)}
.psw th,.psw td{padding:3px 6px;border-bottom:1px solid var(--line);text-align:left}
.psw td.n{text-align:right;font-family:var(--mono);white-space:nowrap}
.psw tbody tr{cursor:pointer} .psw tbody tr:hover{background:var(--sel-soft)}
.psw .note{color:var(--ink-3);font-size:var(--fs-2xs);margin:2px 0}
.psw .warn{color:var(--warn);font-size:var(--fs-2xs)}
@media (max-width:760px){.psw .cols{grid-template-columns:1fr}}
`;
let cssDone = false;
function css(): void { if (cssDone || typeof document === "undefined") return; cssDone = true; const s = document.createElement("style"); s.textContent = CSS; document.head.append(s); }

const mm = (v: number): string => `${(Math.round(v * 10) / 10).toFixed(1)} mm`;
const refOf = (it: KItem): string => String((it as { ref?: string }).ref || "");

/** The footprints that can swap anything: a Swap Groups field, or two units of the same pin count. */
export function swappableFootprints(doc: KDoc): { id: string; ref: string; groups: SwapGroup[]; gates: number }[] {
  const api = PT(); if (!api || !api.pinSwap || !api.swapNets) return [];
  const out: { id: string; ref: string; groups: SwapGroup[]; gates: number }[] = [];
  for (const it of (doc.items as Map<string, KItem>).values()) {
    if (it.kind !== "footprint") continue;
    const groups = api.pinSwap.swapGroupsOf(it), units = api.swapNets.footprintUnits(it);
    const sizes = new Map<number, number>(); for (const u of units) sizes.set(u.pins.length, (sizes.get(u.pins.length) || 0) + 1);
    const gates = Array.from(sizes.entries()).filter(([n, c]) => n > 0 && c > 1).reduce((a, [, c]) => a + c, 0);
    if (groups.length || gates) out.push({ id: it.id, ref: refOf(it), groups, gates });
  }
  return out.sort((a, b) => a.ref.localeCompare(b.ref, undefined, { numeric: true }));
}

export function openPinSwaps(ctx: ToolCtx): void {
  const doc = E.kdoc as KDoc | null;
  if (!doc || doc.type !== "pcb" || (doc as KDoc).fpEditor) { ctx.toast("Optimize Pin and Gate Swaps needs a board"); return; }
  const api = PT(); if (!api || !api.pinSwap) { ctx.toast("The board tools are still loading"); return; }
  ensureCss(); css();
  const ro = !!E.viewOnly;
  const parts = swappableFootprints(doc);
  const picked = Array.from(ctx.selection || []).filter((id) => parts.some((p) => p.id === id));
  const selected = new Set<string>(picked.length ? picked : parts.map((p) => p.id));
  const pins = checkField(true, "Swap pins within swap groups", { key: "pins" });
  const gates = checkField(true, "Swap gates (units with the same pin count)", { key: "gates" });
  const list = h("div", { class: "list", "data-k": "parts" });
  const result = h("div", { "data-k": "result" });
  const problems = api.pinSwap.swapGroupProblems(doc);
  let plan: SwapResult | null = null;

  list.replaceChildren(...(parts.length ? parts.map((p) => {
    const cb = h("input", { type: "checkbox", "data-id": p.id }) as HTMLInputElement; cb.checked = selected.has(p.id);
    cb.addEventListener("change", () => { if (cb.checked) selected.add(p.id); else selected.delete(p.id); preview(); });
    const what = [p.groups.length ? `${p.groups.length} swap group${p.groups.length === 1 ? "" : "s"} (${p.groups.map((g) => `${g.name}: ${g.pins.length}`).join(", ")})` : "", p.gates ? `${p.gates} swappable gates` : ""].filter(Boolean).join(" · ");
    return h("label", null, cb, h("b", null, p.ref || "?"), h("small", null, what));
  }) : [h("p", { class: "note", style: "padding:8px" }, "No footprint can swap anything yet. Give a symbol a \"Swap Groups\" field (for example IO: 1-8, 11; ADC: A1-A4), run Update PCB from Schematic, and its pins in one group may trade nets. Units of a multi-unit symbol with the same pin count swap as gates.")]));

  const highlight = (keys: string[]): void => {
    const ids = new Set<string>(keys.map((k) => k.slice(0, k.lastIndexOf("#"))));
    ctx.setHighlight(ids.size ? ids : null); ctx.requestRender();
  };
  // the plan comes from the C++ core (pcbnew/analysis/pin_swap.cpp, what the desktop's dialog runs) when the engine
  // runs, else from the TypeScript twin (the two agree: tools/wasm-engine/compare/tools-compare.cjs)
  let seq = 0;
  async function optimize(o: { ids: string[]; pins: boolean; gates: boolean }): Promise<SwapResult> {
    if (engineHasAnalysis("pin_swap")) {
      const a = await engineAnalysis({ kind: "pin_swap", ...o });
      if (a && !a.error) return api!.pinSwap!.swapResultFromMoves(doc as KDoc, a as unknown as { moves: SwapMove[]; summary: SwapSummary[]; before: number; after: number });
    }
    return api!.pinSwap!.optimizeSwaps(doc as KDoc, o);
  }
  function preview(): void {
    const my = ++seq;
    if (!selected.size) { plan = null; show(); return; }
    void optimize({ ids: Array.from(selected), pins: pins.get(), gates: gates.get() }).then((r) => { if (my !== seq) return; plan = r; show(); });
  }
  function show(): void {
    if (!plan || !plan.moves.length) {
      const skipped = plan ? plan.summary.filter((s) => s.skipped.length) : [];
      result.replaceChildren(h("p", { class: "note", "data-k": "summary" }, selected.size ? "Every connection is already as short as the swaps allow." : "Pick the parts to optimise."),
        ...skipped.map((s) => h("p", { class: "warn" }, `${s.ref} ${s.group}: ${s.skipped.length} pin${s.skipped.length === 1 ? "" : "s"} already routed, left as they are (${s.skipped.slice(0, 8).join(", ")})`)));
      highlight([]); return;
    }
    const rows = plan.moves.map((m) => {
      const tr = h("tr", { "data-key": m.key }, h("td", null, m.ref), h("td", null, m.pad), h("td", null, m.from), h("td", null, "→ " + m.to));
      tr.addEventListener("click", () => {
        const fp = (doc as KDoc).items.get(m.key.slice(0, m.key.lastIndexOf("#"))) as KItem | undefined;
        highlight([m.key]); if (fp) centerOn((fp as { x?: number }).x || 0, (fp as { y?: number }).y || 0);
      });
      return tr;
    });
    result.replaceChildren(
      h("p", { "data-k": "summary" }, `${plan.moves.length} pad${plan.moves.length === 1 ? "" : "s"} change net. Connection length ${mm(plan.before)} → ${mm(plan.after)}.`),
      ...plan.summary.filter((s) => s.moves || s.skipped.length).map((s) => h("p", { class: "note" }, `${s.ref} ${s.kind === "gates" ? "gates" : `group ${s.group}`}: ${mm(s.before)} → ${mm(s.after)}${s.skipped.length ? `; ${s.skipped.length} routed pin${s.skipped.length === 1 ? "" : "s"} kept (${s.skipped.slice(0, 6).join(", ")})` : ""}`)),
      h("table", { "data-k": "moves" }, h("thead", null, h("tr", null, h("th", null, "Part"), h("th", null, "Pad"), h("th", null, "Net now"), h("th", null, "New net"))), h("tbody", null, ...rows)));
    highlight(plan.moves.map((m) => m.key));
  }
  pins.input.addEventListener("change", preview); gates.input.addEventListener("change", preview);

  const apply = (): boolean => {
    if (ro) { messageBox("Optimize Pin and Gate Swaps", "This board is read-only."); return false; }
    if (!plan || !plan.moves.length) { ctx.setHighlight(null); return true; }
    const r = api!.pinSwap!.optimizeSwapsChanges(doc as KDoc, plan, !!E.overrideLocks);
    if ("error" in r) { messageBox("Optimize Pin and Gate Swaps", r.error); return false; }
    ctx.commit(r.changes, r.label); ctx.setHighlight(null); ctx.requestRender();
    const n = plan.moves.length;
    messageBox("Optimize Pin and Gate Swaps", `${n} pad${n === 1 ? "" : "s"} changed net on the board. Update the schematic now so its pins carry the same nets? Update Schematic from PCB shows every change first (keep "Net names" and the pin and unit swap options ticked).`,
      [{ label: "Later" }, { label: "Update Schematic from PCB...", fn: () => { const app = (window as unknown as { CollabApp?: { dispatch(a: unknown): void } }).CollabApp; if (app) setTimeout(() => app.dispatch({ type: "action", id: "updateSchematicFromPcb" }), 0); } }], 0);
    return true;
  };

  openDialog({ title: "Optimize Pin and Gate Swaps", width: 860, okLabel: "Apply Swaps", persist: true,
    build(body) {
      body.append(h("div", { class: "psw" },
        h("p", { class: "note" }, "Interchangeable pins and gates take the nets that keep each connection shortest, so the ratsnest stops crossing before you route. Only pads with nothing routed to them move."),
        problems.length ? h("div", { "data-k": "problems" }, ...problems.map((p) => h("p", { class: "warn" }, p.message))) : null,
        h("div", { class: "cols" }, h("div", null, h("div", { class: "note" }, "Parts"), list, pins.el, gates.el), h("div", null, h("div", { class: "note" }, "Changes"), result))));
      preview();
    },
    ok: apply,
    cancel: () => { ctx.setHighlight(null); ctx.requestRender(); return true; } });
}
