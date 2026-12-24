// pcbdialogs/body-clearance — Inspect > 3D Body Clearance...: the parts' 3D bodies checked against each other (Altium's
// Component Clearance rule in 3D) and, on a rigid-flex board, the board folded at its bend areas with the parts that
// meet each other or the board once it is folded.  The Folded View page draws the folded board; yaw and pitch turn it.
// mech/body3d.ts has the geometry.
import { E } from "../state";
import { centerOn } from "../../dialogs/editor";
import { bodyClearance, bodyParts, boardThickness, foldModel, foldedClashes, foldedSvg, type BodyClash, type BodyPart, type FoldModel } from "../../mech/body3d";
import { ensureCss, form, h, lenField, notebook, openDialog, spinField, unitLabel } from "./ui";

interface Rf { rigidFlexModel(doc: unknown, pro: unknown): { bends: { id: string; name: string; poly: [number, number][]; spec: { radius: number; angle: number; inner: "top" | "bottom" }; line: { a: [number, number]; b: [number, number] } | null }[] } | null }
const RF = (): Rf | null => (window as unknown as { PcbTools?: { rigidFlex?: Rf } }).PcbTools?.rigidFlex || null;
const CSS = `.bcl{display:flex;flex-direction:column;gap:8px;min-width:0}
.bcl .list{border:1px solid var(--line);overflow:auto;max-height:340px;min-height:160px}
.bcl table{width:100%;border-collapse:collapse;font-size:var(--fs-sm)} .bcl th,.bcl td{padding:3px 6px;border-bottom:1px solid var(--line);text-align:left}
.bcl th{position:sticky;top:0;background:var(--panel)} .bcl tbody tr{cursor:pointer} .bcl tbody tr:hover{background:var(--sel-soft)}
.bcl .err{color:var(--err, var(--warn))} .bcl .wrn{color:var(--warn)} .bcl .st{color:var(--ink-2);font-size:var(--fs-sm)}
.bcl .pic{border:1px solid var(--line);background:var(--bench);display:flex;justify-content:center;min-height:300px} .bcl .pic svg{max-width:100%;height:auto;max-height:420px}
.bcl .row{display:flex;gap:12px;align-items:center;flex-wrap:wrap}`;
let cssDone = false;
function css(): void { if (cssDone || typeof document === "undefined") return; cssDone = true; const s = document.createElement("style"); s.textContent = CSS; document.head.append(s); }

export function openBodyClearance(ctx: ToolCtx): void {
  const doc = E.kdoc as KDoc | null;
  if (!doc || doc.type !== "pcb" || (doc as KDoc).fpEditor) { ctx.toast("3D Body Clearance needs a board"); return; }
  ensureCss(); css();
  const clearance = lenField(0.25, { key: "clearance", min: 0, onChange: () => run() });
  const yaw = spinField(-35, { min: -180, max: 180, step: 15, wrap: true, key: "yaw", onChange: () => draw() });
  const pitch = spinField(35, { min: -90, max: 90, step: 15, key: "pitch", onChange: () => draw() });
  const status = h("div", { class: "st", "data-k": "status" }); const list = h("div", { class: "list", "data-k": "clashes" });
  const pic = h("div", { class: "pic", "data-k": "folded" }); const foldNote = h("div", { class: "st", "data-k": "foldNote" });
  let parts: BodyPart[] = [], fm: FoldModel | null = null, folded: BodyClash[] = [];
  const thick = boardThickness(doc);
  function run(): void {
    const d = E.kdoc as KDoc; parts = bodyParts(d, thick);
    let bends: NonNullable<ReturnType<Rf["rigidFlexModel"]>>["bends"] = [];
    try { const m = RF()?.rigidFlexModel(d, (E as { proSettings?: unknown }).proSettings || null); bends = m ? m.bends : []; } catch { bends = []; }
    fm = bends.length ? foldModel(d, bends, thick) : null;
    const flat = bodyClearance(parts, clearance.get()); folded = fm ? foldedClashes(fm, parts, clearance.get()) : [];
    const all = [...flat, ...folded]; const est = parts.filter((p) => p.source === "estimate").length;
    status.textContent = `${parts.length} part bodies: ${all.filter((c) => c.kind === "collision").length} collisions, ${all.filter((c) => c.kind === "clearance").length} under the clearance` + (fm ? " (flat and folded)" : "") + (est ? `. ${est} heights are estimated from the courtyard; a Height field or a 3D model makes them exact.` : ".");
    const rows = all.map((c) => {
      const tr = h("tr", null, h("td", { class: c.kind === "collision" ? "err" : "wrn" }, c.kind === "collision" ? "Collision" : "Clearance"), h("td", null, c.side === "folded" ? "Folded" : c.side === "bottom" ? "Bottom" : "Top"),
        h("td", null, `${c.a}${c.b === "board" ? "" : " / " + c.b}`), h("td", null, `${c.gap} mm`), h("td", null, c.text));
      tr.addEventListener("click", () => { ctx.setHighlight(new Set(c.ids)); ctx.requestRender(); const p = parts.find((q) => q.id === c.ids[0]); if (p) centerOn(p.x, p.y); });
      return tr;
    });
    list.replaceChildren(rows.length ? h("table", null, h("thead", null, h("tr", null, ...["", "Side", "Parts", "Gap", "Message"].map((t) => h("th", null, t)))), h("tbody", null, ...rows)) : h("p", { class: "st", style: "padding:8px" }, "No part body comes closer than the clearance."));
    ctx.setHighlight(new Set(all.flatMap((c) => c.ids))); ctx.requestRender();
    draw();
  }
  function draw(): void {
    if (!fm) { pic.replaceChildren(h("p", { class: "st", style: "padding:16px" }, "This board has no bend areas. Place > Rigid-Flex > Draw Bend Area marks where it folds.")); foldNote.textContent = ""; return; }
    const cs = getComputedStyle(document.documentElement); const tok = (n: string, d: string) => (cs.getPropertyValue(n).trim() || d);
    pic.innerHTML = foldedSvg(fm, parts, { yaw: yaw.get(), pitch: pitch.get(), width: 760, clashes: folded, colors: { board: /^#[0-9a-f]{6}$/i.test(tok("--board-3d", "")) ? tok("--board-3d", "") : "#2f6b3a" } });
    foldNote.textContent = `${fm.bends.length} bend${fm.bends.length === 1 ? "" : "s"}; the largest rigid piece stays flat.` + (fm.warnings.length ? " " + fm.warnings.join(" ") : "");
  }
  openDialog({ title: "3D Body Clearance", width: 880, okLabel: "Close", persist: true,
    build(body) {
      const nb = notebook([
        { label: "Clearance", build: (p: HTMLElement) => p.append(h("div", { class: "bcl" }, h("div", { class: "row" }, form([["Clearance", clearance.el, unitLabel()]])), status, list)) },
        { label: "Folded View", build: (p: HTMLElement) => p.append(h("div", { class: "bcl" }, h("div", { class: "row" }, form([["Turn", yaw.el, "°"], ["Tilt", pitch.el, "°"]])), pic, foldNote)) },
      ]);
      body.append(nb.el); run();
    },
    ok: () => { ctx.setHighlight(null); ctx.requestRender(); return true; },
    cancel: () => { ctx.setHighlight(null); ctx.requestRender(); return true; } });
}
