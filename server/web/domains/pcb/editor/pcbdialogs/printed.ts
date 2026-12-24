// pcbdialogs/printed — Tools > Printed Electronics... : the board as printed electronics (pcb-tools/printed.ts):
// conductive inks printed in layers with no core between them, so a crossing of two nets on different layers needs
// printed dielectric under it.  The dialog turns the mode on (junction.printed_electronics in the .kicad_pro, after
// which DRC through run_checks reports uncovered crossings), lists every crossing and draws the missing patches.
import { E } from "../state";
import { saveProject, type JsonObj } from "../../dialogs/project";
import { checkField, ensureCss, errorMessage, form, h, lenField, messageBox, openDialog, selectField } from "./ui";

interface Crossing { x: number; y: number; layers: [string, string]; nets: [string, string]; ids: [string, string]; half: number; covered: boolean }
interface Api { printedSettings(pro: unknown): { enabled: boolean; layer: string; margin: number }; printed: { crossovers(doc: KDoc, s: unknown): Crossing[]; dielectricPatchNodes(doc: KDoc, s: unknown): { nodes: SNode[]; crossings: Crossing[] } }; addedChange(doc: KDoc, n: SNode): KChange }
const PT = (): Api | null => { const p = (window as unknown as { PcbTools?: Partial<Api> }).PcbTools; return p && p.printed ? p as Api : null; };

export function openPrinted(ctx: ToolCtx): void {
  const doc = E.kdoc as KDoc | null;
  if (!doc || doc.type !== "pcb" || (doc as KDoc).fpEditor) { ctx.toast("Printed Electronics needs a board"); return; }
  const P = PT(); if (!P) { ctx.toast("The board tools are still loading"); return; }
  ensureCss();
  const pro = (E as unknown as { proSettings?: unknown }).proSettings || null; const was = P.printedSettings(pro);
  const users = Array.from((doc.layers as Map<string, { type: string }>).keys()).filter((l) => !/\.Cu$/.test(l));
  const on = checkField(was.enabled, "This board is printed electronics: check that every crossing has dielectric under it", { key: "pe-on" });
  const layer = selectField<string>(users.includes(was.layer) ? was.layer : (users.find((l) => /^User\./.test(l)) || users[0] || "User.1"), users.map((l) => [l, l] as [string, string]), { key: "pe-layer", onChange: () => run() });
  const margin = lenField(was.margin, { key: "pe-margin", min: 0, onChange: () => run() });
  const summary = h("p"), list = h("div", { style: "border:1px solid var(--line);max-height:240px;overflow:auto;font-size:var(--fs-sm)" });
  let found: Crossing[] = [];
  function run(): void {
    found = P!.printed.crossovers(doc!, { layer: layer.get(), margin: margin.get() });
    const open = found.filter((c) => !c.covered);
    summary.textContent = `${found.length} crossing${found.length === 1 ? "" : "s"} of different nets on different layers, ${open.length} without dielectric.`;
    list.replaceChildren(...found.slice(0, 400).map((c) => { const row = h("div", { style: "padding:2px 6px;cursor:pointer;border-bottom:1px solid var(--line)" + (c.covered ? "" : ";color:var(--err,#d1242f)") }, `${c.covered ? "Covered" : "Needs dielectric"}: ${c.nets[0] || "(no net)"} (${c.layers[0]}) × ${c.nets[1] || "(no net)"} (${c.layers[1]}) at ${c.x.toFixed(2)}, ${c.y.toFixed(2)}`);
      row.addEventListener("click", () => { ctx.setHighlight(new Set(c.ids)); ctx.requestRender(); }); return row; }));
    ctx.setHighlight(new Set(open.flatMap((c) => c.ids))); ctx.requestRender();
  }
  async function saveSettings(): Promise<void> {
    if (E.viewOnly) return;
    const next = { enabled: on.get(), dielectric_layer: layer.get(), margin: margin.get() };
    if (next.enabled === was.enabled && next.dielectric_layer === was.layer && next.margin === was.margin) return;
    try { await saveProject((p) => { const j = (p.junction || (p.junction = {})) as JsonObj; j.printed_electronics = next; }, "printed electronics"); }
    catch (e) { errorMessage(`The setting was not saved: ${e instanceof Error ? e.message : String(e)}`); }
  }
  openDialog({ title: "Printed Electronics", width: 640, okLabel: "Save", persist: true,
    extra: [{ label: "Add Dielectric Patches", fn: () => {
      if (E.viewOnly) { messageBox("Printed Electronics", "This board is read-only."); return; }
      const r = P.printed.dielectricPatchNodes(doc, { layer: layer.get(), margin: margin.get() });
      if (!r.nodes.length) { messageBox("Printed Electronics", "Every crossing already has dielectric under it."); return; }
      ctx.commit(r.nodes.map((n) => P.addedChange(doc, n)), "Add Dielectric Patches"); run();
    } }],
    build(body) {
      body.append(h("p", { class: "pd-note" }, "Conductive ink layers are printed one over another. Where two nets cross on different layers, a printed dielectric patch must separate them. Patches are filled shapes or zones on the dielectric layer, the wider trace plus the margin on every side."),
        on.el, form([["Dielectric layer:", layer.el], ["Margin:", margin.el, "mm"]]), summary, list);
      run();
    },
    ok: () => { void saveSettings(); ctx.setHighlight(null); ctx.requestRender(); return true; },
    cancel: () => { ctx.setHighlight(null); ctx.requestRender(); return true; } });
}
