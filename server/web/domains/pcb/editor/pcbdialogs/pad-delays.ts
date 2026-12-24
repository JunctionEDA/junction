// pcbdialogs/pad-delays.ts — ours (forum request "FPGA and MCU pin planning"): File > Import > Pad-to-Die Delays...
// A vendor's package delay / length table (per-ball flight times, as FPGA vendors publish them) written to a
// footprint's pads as (die_delay ps) and (die_length mm), the Pad To Die Delay / Length that length tuning and the Net
// Inspector already count.  The footprint is the selected one (on a board) or the one open (in the Footprint Editor);
// canvas/pin-planning.ts reads the table.  One undoable "Import Pad-to-Die Delays".
import { E } from "../state";
import * as PP from "../../canvas/pin-planning";
import { checkField, ensureCss, form, h, messageBox, openDialog, selectField } from "./ui";

const K = (): KiCadCanvasApi => KiCadCanvas;

function pickCsv(): Promise<{ name: string; text: string } | null> {
  return new Promise((resolve) => {
    const input = document.createElement("input"); input.type = "file"; input.accept = ".csv,.tsv,.txt"; input.style.display = "none";
    let settled = false;
    const done = (v: { name: string; text: string } | null): void => { if (settled) return; settled = true; input.remove(); resolve(v); };
    input.addEventListener("change", () => { const f = input.files && input.files[0]; if (!f) { done(null); return; } f.text().then((text) => done({ name: f.name, text }), () => done(null)); });
    input.addEventListener("cancel", () => done(null));
    document.body.append(input); input.click();
  });
}

export async function importPadDelays(ctx: ToolCtx): Promise<void> {
  const doc = E.kdoc as KDoc | null;
  if (!doc || doc.type !== "pcb") return;
  if (E.viewOnly) { ctx.toast("View-only access"); return; }
  const fps = Array.from(doc.items.values()).filter((it) => it.kind === "footprint");
  if (!fps.length) { messageBox("Import Pad-to-Die Delays", "There is no footprint to give the delays to."); return; }
  const picked = Array.from(ctx.selection || []).map((id) => doc.items.get(id)).find((it) => it && it.kind === "footprint");
  const f = await pickCsv(); if (!f) return;
  const table = PP.readTable(f.text);
  const delays = table ? PP.padDelays(table) : [];
  if (!delays.length) { messageBox("Import Pad-to-Die Delays", `'${f.name}' has no pad delays: the table needs a pin or ball column and a delay (ps or ns) or length (mm, mil) column.`); return; }
  ensureCss();
  const part = selectField<string>((picked || fps[0]!).id, fps.map((it) => [it.id, it.ref || String((it as { libId?: string }).libId || "Footprint")] as [string, string]), { key: "pdd-part", onChange: () => preview() });
  const useD = checkField(delays.some((d) => d.delayPs !== undefined), "Pad to die delay", { key: "pdd-d", onChange: () => preview() });
  const useL = checkField(delays.some((d) => d.lengthMm !== undefined), "Pad to die length", { key: "pdd-l", onChange: () => preview() });
  const clear = checkField(false, "Clear the values of pads the table does not list", { key: "pdd-clear", onChange: () => preview() });
  const summary = h("p");
  let node: SNode | null = null;
  function preview(): void {
    const fp = doc!.items.get(part.get()); if (!fp) return;
    node = (K().cloneNode as (n: SNode) => SNode)(fp.node);
    const r = PP.applyPadDelays(node, delays, { clear: clear.get(), delays: useD.get(), lengths: useL.get() });
    summary.textContent = `${r.pads} pad${r.pads === 1 ? "" : "s"} of ${fp.ref || "the footprint"} take a value from ${delays.length} table row${delays.length === 1 ? "" : "s"}` +
      (r.missing.length ? `; ${r.missing.length} not on this footprint (${r.missing.slice(0, 8).join(", ")}${r.missing.length > 8 ? ", ..." : ""}).` : ".");
    ctx.setHighlight(new Set([fp.id])); ctx.requestRender();
  }
  openDialog({ title: `Import Pad-to-Die Delays from ${f.name}`, width: 560, okLabel: "Import", persist: true,
    build(body) {
      body.append(h("div", null, form([["Footprint:", part.el]]), useD.el, useL.el, clear.el, summary)); preview();
    },
    ok: () => {
      const fp = doc.items.get(part.get());
      if (fp && node && K().serialize(node) !== K().serialize(fp.node)) ctx.commit([K().replaceChange(doc, { ...fp, node, geom: [], bbox: null })] as never[], "Import Pad-to-Die Delays");
      ctx.setHighlight(null); ctx.requestRender(); return true;
    },
    cancel: () => { ctx.setHighlight(null); ctx.requestRender(); return true; } });
}
