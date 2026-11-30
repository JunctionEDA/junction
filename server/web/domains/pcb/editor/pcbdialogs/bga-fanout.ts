// pcbdialogs/bga-fanout — Route > Fanout BGA... : dogbone fanout of a grid-array footprint (pcb-tools/bga-fanout.ts
// has the method).  The dialog picks the footprint (the selected one, else the first BGA), the rings left to escape
// on the surface, via in pad and the via size, previews the vias and the balls skipped with why, and commits the
// tracks and vias as one undoable step.
import { E } from "../state";
import { checkField, ensureCss, form, h, lenField, messageBox, openDialog, selectField, spinField } from "./ui";

interface Grid { pitchX: number; pitchY: number; cols: number; rows: number; balls: number }
interface Plan { ref: string; grid: Grid | null; changes: KChange[]; vias: number; inPad: number; skipped: Record<string, string>; note?: string }
interface Api { bgaFootprints(doc: KDoc): { id: string; ref: string; grid: Grid }[]; bgaFanout(doc: KDoc, fp: unknown, s: unknown, o: Record<string, unknown>): Plan }
const PT = (): { bgaFanout?: Api; designSettings(src: unknown): unknown } | null => (window as unknown as { PcbTools?: { bgaFanout?: Api; designSettings(src: unknown): unknown } }).PcbTools || null;

const CSS = `
.bgf{display:flex;flex-direction:column;gap:8px;min-width:0}
.bgf .list{border:1px solid var(--line);overflow:auto;max-height:220px;min-height:80px;font-size:var(--fs-sm)}
.bgf .list div{padding:2px 6px;border-bottom:1px solid var(--line)}
.bgf .note{color:var(--ink-3);font-size:var(--fs-2xs);margin:2px 0}
`;
let cssDone = false;
function css(): void { if (cssDone || typeof document === "undefined") return; cssDone = true; const s = document.createElement("style"); s.textContent = CSS; document.head.append(s); }

export function openBgaFanout(ctx: ToolCtx): void {
  const doc = E.kdoc as KDoc | null;
  if (!doc || doc.type !== "pcb" || (doc as KDoc).fpEditor) { ctx.toast("Fanout BGA needs a board"); return; }
  const P = PT(); const api = P && P.bgaFanout; if (!P || !api) { ctx.toast("The board tools are still loading"); return; }
  const bgas = api.bgaFootprints(doc);
  if (!bgas.length) { messageBox("Fanout BGA", "There is no grid-array footprint on this board."); return; }
  ensureCss(); css();
  const sel = Array.from(ctx.selection || []).map((id) => bgas.find((b) => b.id === id)).find(Boolean);
  const part = selectField<string>((sel || bgas[0]!).id, bgas.map((b) => [b.id, `${b.ref}  (${b.grid.cols} x ${b.grid.rows}, ${b.grid.pitchX} mm pitch)`] as [string, string]), { key: "bga-part", onChange: () => preview() });
  const rings = spinField(1, { min: 0, max: 6, step: 1, digits: 0, key: "bga-rings", onChange: () => preview() });
  const inPad = checkField(false, "Via in pad where no via fits between the balls", { key: "bga-vip", onChange: () => preview() });
  const s = P.designSettings((E as unknown as { proSettings?: unknown }).proSettings || null) as { viaDiameter: number; viaDrill: number };
  const vsize = lenField(s.viaDiameter, { key: "bga-vs", onChange: () => preview() }), vdrill = lenField(s.viaDrill, { key: "bga-vd", onChange: () => preview() });
  const summary = h("p"), list = h("div", { class: "list" });
  let plan: Plan | null = null;
  function preview(): void {
    const fp = doc!.items.get(part.get()); if (!fp) return;
    plan = api!.bgaFanout(doc!, fp, P!.designSettings((E as unknown as { proSettings?: unknown }).proSettings || null), { skipRings: rings.get(), viaInPad: inPad.get(), viaSize: vsize.get(), viaDrill: vdrill.get() });
    const sk = Object.entries(plan.skipped);
    summary.textContent = `${plan.ref}: ${plan.vias} via${plan.vias === 1 ? "" : "s"}${plan.inPad ? ` (${plan.inPad} in pad)` : ""}, ${sk.length} ball${sk.length === 1 ? "" : "s"} left out.`;
    list.replaceChildren(...(sk.length ? sk.slice(0, 300).map(([pad, why]) => h("div", null, `${plan!.ref}.${pad}: ${why}`)) : [h("div", null, "Every ball with a net gets a via.")]));
    ctx.setHighlight(new Set([fp.id])); ctx.requestRender();
  }
  openDialog({ title: "Fanout BGA", width: 560, okLabel: "Fanout", persist: true,
    build(body) {
      body.append(h("div", { class: "bgf" },
        h("p", { class: "note" }, "A dogbone per ball: a short 45° track to a via between four balls, pointing away from the package centre. The outer rings escape on the surface; their supply and ground balls still get a via."),
        form([["Footprint:", part.el], ["Rings left for surface escape:", rings.el], ["Via diameter:", vsize.el, "mm"], ["Via hole:", vdrill.el, "mm"]]), inPad.el, summary, list));
      preview();
    },
    ok: () => {
      if (E.viewOnly) { messageBox("Fanout BGA", "This board is read-only."); return false; }
      if (plan && plan.changes.length) ctx.commit(plan.changes, "Fanout BGA");
      ctx.setHighlight(null); ctx.requestRender(); return true;
    },
    cancel: () => { ctx.setHighlight(null); ctx.requestRender(); return true; } });
}
