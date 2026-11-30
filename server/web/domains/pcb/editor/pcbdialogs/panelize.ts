// pcbdialogs/panelize — File > Fabrication Outputs > Panelize (Board Array)...: the board repeated nx by ny times with
// rails, tabs, mouse bites or V-scores, fiducials and tooling holes (pcb-tools/panelize.ts), previewed as the panel's
// outline, then downloaded as a .kicad_pcb or added to the project as a new board the fab outputs take as it is.
import { E } from "../state";
import { state } from "../appstore";
import { api } from "../util";
import { liveDocument } from "../projectfile";
import { fileStem } from "../download";
import { checkField, download, ensureCss, form, h, lenField, messageBox, openDialog, selectField, spinField, textField, unitLabel } from "./ui";

interface Report { text: string; width: number; height: number; boards: number; tabs: number; holes: number; vscores: number; board_size: [number, number]; warnings: string[] }
interface Api {
  panelize(doc: KDoc, file: string | null, o: Record<string, unknown>): Report;
  panelPreview(text: string): { lines: [number, number, number, number, string][]; holes: [number, number, number][]; box: [number, number, number, number] };
}
const PT = (): { panelize?: Api } | null => (window as unknown as { PcbTools?: { panelize?: Api } }).PcbTools || null;
const KEY = "kc.panelize";
const CSS = `.pnl{display:grid;grid-template-columns:300px minmax(0,1fr);gap:12px;min-width:0}
.pnl .pv{border:1px solid var(--line);background:var(--canvas, var(--bench));min-height:300px;display:flex;align-items:center;justify-content:center}
.pnl .pv svg{width:100%;height:340px}
.pnl .st{color:var(--ink-2);font-size:var(--fs-sm);margin:4px 0} .pnl .warn{color:var(--warn);font-size:var(--fs-sm)}
.pnl .btns{display:flex;gap:6px;flex-wrap:wrap;margin-top:8px}
@media (max-width:760px){.pnl{grid-template-columns:1fr}}`;
let cssDone = false;
function css(): void { if (cssDone || typeof document === "undefined") return; cssDone = true; const s = document.createElement("style"); s.textContent = CSS; document.head.append(s); }
const SVGNS = "http://www.w3.org/2000/svg";

export function openPanelize(ctx: ToolCtx): void {
  const doc = E.kdoc as KDoc | null;
  if (!doc || doc.type !== "pcb" || (doc as KDoc).fpEditor) { ctx.toast("Panelize needs a board"); return; }
  const P = PT(); if (!P || !P.panelize) { ctx.toast("The board tools are still loading"); return; }
  ensureCss(); css();
  let saved: Record<string, unknown> = {}; try { saved = JSON.parse(localStorage.getItem(KEY) || "{}") || {}; } catch { saved = {}; }
  const sv = <T,>(k: string, d: T): T => (saved[k] === undefined ? d : saved[k] as T);
  const nx = spinField(sv("nx", 2), { min: 1, max: 40, key: "nx", onChange: () => refresh() });
  const ny = spinField(sv("ny", 2), { min: 1, max: 40, key: "ny", onChange: () => refresh() });
  const sep = selectField<string>(sv("separation", "tabs"), [["tabs", "Tabs (milled channels)"], ["mousebites", "Mouse bites"], ["vscore", "V-score"]], { key: "sep", onChange: () => refresh() });
  const spacing = lenField(sv("spacing", 2), { key: "spacing", min: 0, onChange: () => refresh() });
  const rails = selectField<string>(sv("rails", "tb"), [["tb", "Top and bottom"], ["lr", "Left and right"], ["all", "All four sides"], ["none", "None"]], { key: "rails", onChange: () => refresh() });
  const railW = lenField(sv("rail_width", 5), { key: "railW", min: 0, onChange: () => refresh() });
  const tabW = lenField(sv("tab_width", 3), { key: "tabW", min: 0, onChange: () => refresh() });
  const tabsPer = spinField(sv("tabs_per_edge", 0), { min: 0, max: 8, key: "tabsPer", onChange: () => refresh() });
  const fids = selectField<string>(sv("fiducials", ""), [["", "Automatic"], ["top", "Top side"], ["both", "Both sides"], ["none", "None"]], { key: "fids", onChange: () => refresh() });
  const tooling = checkField(sv("tooling_holes", true), "Tooling holes on the rails", { key: "tooling", onChange: () => refresh() });
  const toolD = lenField(sv("tooling_drill", 2), { key: "toolD", min: 0, onChange: () => refresh() });
  const stem = (fileStem().stem || "board").split("/").pop()!;
  const name = textField(`${stem}-panel`, { key: "name" });
  const status = h("div", { class: "st", "data-k": "status" }); const warn = h("div", { class: "warn", "data-k": "warnings" });
  const pv = h("div", { class: "pv", "data-k": "preview" });
  let file: string | null = null; let rep: Report | null = null;
  const opts = (): Record<string, unknown> => ({ nx: nx.get(), ny: ny.get(), separation: sep.get(), spacing: spacing.get(), rails: rails.get(), rail_width: railW.get(), tab_width: tabW.get(),
    tabs_per_edge: tabsPer.get() || undefined, fiducials: fids.get() || undefined, tooling_holes: tooling.get(), tooling_drill: toolD.get(), name: stem });
  function refresh(): void {
    const o = opts(); try { localStorage.setItem(KEY, JSON.stringify(o)); } catch { /* private window */ }
    try { rep = P!.panelize!.panelize(E.kdoc as KDoc, file, o); }
    catch (e) { rep = null; status.textContent = (e as Error).message; warn.textContent = ""; pv.replaceChildren(); return; }
    status.textContent = `${rep.boards} boards of ${rep.board_size[0]} x ${rep.board_size[1]} mm on a ${rep.width} x ${rep.height} mm panel` + (rep.tabs ? `, ${rep.tabs} tabs` : "") + (rep.holes ? `, ${rep.holes} mouse bite holes` : "") + (rep.vscores ? `, ${rep.vscores} V-score lines` : "");
    warn.textContent = rep.warnings.join(" ");
    const v = P!.panelize!.panelPreview(rep.text); const [x0, y0, x1, y1] = v.box; const m = 4;
    const svg = document.createElementNS(SVGNS, "svg"); svg.setAttribute("viewBox", `${x0 - m} ${y0 - m} ${x1 - x0 + 2 * m} ${y1 - y0 + 2 * m}`);
    const sw = Math.max(0.15, (x1 - x0) / 400);
    for (const [a, b, c, d, l] of v.lines) { const ln = document.createElementNS(SVGNS, "line"); ln.setAttribute("x1", String(a)); ln.setAttribute("y1", String(b)); ln.setAttribute("x2", String(c)); ln.setAttribute("y2", String(d));
      ln.setAttribute("stroke", l === "Edge.Cuts" ? "var(--layer-edge, #d0d2cd)" : "var(--layer-cmts, #7aa1ff)"); ln.setAttribute("stroke-width", String(l === "Edge.Cuts" ? sw : sw * 0.8)); if (l !== "Edge.Cuts") ln.setAttribute("stroke-dasharray", `${sw * 4} ${sw * 3}`); svg.append(ln); }
    for (const [cx, cy, r] of v.holes) { const c = document.createElementNS(SVGNS, "circle"); c.setAttribute("cx", String(cx)); c.setAttribute("cy", String(cy)); c.setAttribute("r", String(r)); c.setAttribute("fill", "var(--ink-2)"); svg.append(c); }
    pv.replaceChildren(svg);
  }
  const fileName = () => `${name.get().trim().replace(/\.kicad_pcb$/i, "") || stem + "-panel"}.kicad_pcb`;
  const save = async (): Promise<void> => {
    if (!rep) return; const proj = state.project as { projectId?: string } | null;
    if (E.viewOnly || !proj || !proj.projectId) { messageBox("Panelize", "You can't add files to this project. Download the panel instead."); return; }
    try {
      const made = await api(`/api/projects/${proj.projectId}/docs`, { method: "POST", body: JSON.stringify({ path: fileName() }) }) as { docId?: string; existing?: boolean };
      if (!made.docId) throw new Error("The server did not make the file.");
      if (made.existing) { messageBox("Panelize", `${fileName()} is already in the project. Choose another name.`); return; }
      const r = await fetch(`/api/docs/${made.docId}/snapshots?seq=0`, { method: "POST", credentials: "same-origin", headers: { "content-type": "application/octet-stream" }, body: rep.text });
      if (!r.ok) throw new Error(`The server refused the file (${r.status}).`);
      messageBox("Panelize", `${fileName()} was added to the project. Open it to plot its Gerbers or to edit the panel.`);
    } catch (e) { messageBox("Panelize", (e as Error).message); }
  };
  openDialog({ title: "Panelize (Board Array)", width: 980, okLabel: "Close", persist: true,
    build(body) {
      const btn = (label: string, k: string, fn: () => void) => { const b = h("button", { type: "button", class: "btn", "data-k": k }, label); b.addEventListener("click", fn); return b; };
      body.append(h("div", { class: "pnl" },
        h("div", null,
          form([["Columns", nx.el], ["Rows", ny.el], ["Separation", sep.el], ["Spacing", spacing.el, unitLabel()], ["Rails", rails.el], ["Rail width", railW.el, unitLabel()],
            ["Tab width", tabW.el, unitLabel()], ["Tabs per edge", tabsPer.el, "0: automatic"], ["Fiducials", fids.el], ["Tooling hole", toolD.el, unitLabel()], ["File name", name.el]]),
          tooling.el,
          h("div", { class: "btns" }, btn("Download Panel...", "download", () => { if (rep) download(fileName(), rep.text, "application/octet-stream"); }), btn("Add to Project", "save", () => { void save(); }))),
        h("div", null, pv, status, warn)));
      refresh();
      // the source file's header (setup, stackup, title block) comes from the server: redraw with it once it is here
      const docId = state.docId as string | null;
      if (docId) void liveDocument(docId).then((l) => { file = l.file || null; refresh(); }).catch(() => undefined);
    } });
}
