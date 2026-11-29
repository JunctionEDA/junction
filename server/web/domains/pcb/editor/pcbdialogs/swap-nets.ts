// pcbdialogs/swap-nets — EDIT_TOOL::SwapPadNets and SwapGateNets (pcbnew/tools/edit_tool_move_fct.cpp) in the board
// editor: the selected pads in selection order, the plan from pcb-tools (swap-nets.ts), PromptConnectedPadDecision's
// question when unselected pads would change ("Ignore Unselected Pads" / "Swap All Connected Pads" / Cancel), then the
// commit.  The GATE_SWAP_MENU's "Swap with %s" rows run Swap Gate Nets with the unit's name.
import { E } from "../state";
import { messageBox } from "./ui";

interface Plan { label: string; unselectedPads: { key: string; ref: string; number: string }[] }
type PlanResult = Plan | { error: string } | null;
interface SwapApi {
  swapPadNetsPlan(doc: KDoc, keys: string[]): PlanResult;
  swapGateNetsPlan(doc: KDoc, keys: string[], target?: string): PlanResult;
  applyNetSwap(doc: KDoc, plan: Plan, include: boolean, override: boolean): { changes: KChange[]; label: string } | { error: string };
  gateSwapState(doc: KDoc, keys: string[]): { multiple: boolean; targets: string[] };
}
const PT = (): { swapNets: SwapApi; state: { padSel: string | null; padAlso: { anchor: string; keys: string[] } | null; route: unknown } } =>
  (window as unknown as { PcbTools: ReturnType<typeof PT> }).PcbTools;

/** The pads picked on their own, oldest first (GetItemsSortedBySelectionOrder). */
export function selectedPadsInOrder(): string[] {
  const s = PT().state; if (!s || !s.padSel) return [];
  const also = s.padAlso && s.padAlso.anchor === s.padSel ? s.padAlso.keys.filter((k) => k !== s.padSel) : [];
  return [s.padSel, ...also].reverse();
}

function run(ctx: ToolCtx, plan: PlanResult, title: string): void {
  if (!plan) return;
  if ("error" in plan) { ctx.toast(plan.error); return; }
  const doc = ctx.doc as KDoc, P = PT();
  const finish = (include: boolean): void => {
    const r = P.swapNets.applyNetSwap(doc, plan, include, !!E.overrideLocks);
    if ("error" in r) { ctx.toast(r.error); return; }
    if (r.changes.length) ctx.commit(r.changes, r.label);
    ctx.requestRender();
  };
  if (!plan.unselectedPads.length) { finish(true); return; }
  // PromptConnectedPadDecision: Yes = ignore the unselected pads (the default), No = swap them too
  const details = "Connected tracks, vias, and other non-zone copper items will still swap nets even if you ignore the unselected pads.\n \nUnselected pads:\n"
    + plan.unselectedPads.map((p) => `  • ${p.ref || "<no reference designator>"}:${p.number}`).join("\n");
  messageBox(title, `${plan.unselectedPads.length} unselected pad(s) are connected to these nets. How do you want to proceed?\n\n${details}`,
    [{ label: "Cancel" }, { label: "Swap All Connected Pads", fn: () => finish(true) }, { label: "Ignore Unselected Pads", fn: () => finish(false) }], 0);
}
const board = (ctx: ToolCtx): boolean => !!ctx.doc && ctx.doc.type === "pcb" && !ctx.viewOnly && !(ctx.doc as KDoc).fpEditor;

/** EDIT_TOOL::SwapPadNets: two or more selected pads; the router being active rings the bell instead. */
export function swapPadNets(ctx: ToolCtx): void {
  if (!board(ctx) || PT().state.route) return;
  run(ctx, PT().swapNets.swapPadNetsPlan(ctx.doc as KDoc, selectedPadsInOrder()), "Swap Pad Nets");
}
/** EDIT_TOOL::SwapGateNets: the selected pads' units of one multi-gate footprint, or one unit and `target` by name. */
export function swapGateNets(ctx: ToolCtx, target?: string): void {
  if (!board(ctx) || PT().state.route) return;
  run(ctx, PT().swapNets.swapGateNetsPlan(ctx.doc as KDoc, selectedPadsInOrder(), target), "Swap Gate Nets");
}
/** The context menu's gate swap conditions and the GATE_SWAP_MENU's rows. */
export function gateSwapMenuState(): { multiple: boolean; targets: string[] } {
  const P = PT(); if (!P || !P.swapNets || !E.kdoc || (E.kdoc as KDoc).type !== "pcb") return { multiple: false, targets: [] };
  return P.swapNets.gateSwapState(E.kdoc as KDoc, selectedPadsInOrder());
}
