// pcbdialogs/panelize — File > Fabrication Outputs > Panelize (Board Array)...: this board, and other boards of the
// project or from a file, each repeated columns by rows (yin-yang optional) on a panel with rails, tabs, mouse bites
// or V-scores, fiducials, tooling holes and dimensions, previewed as the panel's outline with the panel checks, then
// downloaded as a .kicad_pcb or added to the project as a new board the fab outputs take as it is.
//
// The panel is made by the board engine (kind "panelize", pcbnew/analysis/panelize.cpp), the same code as the
// desktop dialog and the MCP.  Without the engine the older single-board panelizer (pcb-tools/panelize.ts) stands
// in: one board, no checks.
import { E } from "../state";
import { state } from "../appstore";
import { api } from "../util";
import { liveDocument, projectDocs } from "../projectfile";
import { fileStem } from "../download";
import { engineAnalysis, engineHasAnalysis } from "../../engine/bridge";
import { checkField, download, ensureCss, form, h, lenField, messageBox, openDialog, selectField, spinField, textField, unitLabel } from "./ui";

interface Check { severity: "error" | "warning"; code: string; text: string; x: number; y: number; board: number }
interface Copy { n: number; board: number; name: string; box: [number, number, number, number]; rotated: boolean; tabs: number }
interface Preview { lines: [number, number, number, number, string][]; holes: [number, number, number][]; box: [number, number, number, number] }
interface Report { text: string; width: number; height: number; boards: number; tabs: number; holes: number; vscores: number; board_size: [number, number]; board_sizes?: [number, number][];
  warnings: string[]; checks?: Check[]; copies?: Copy[]; errors?: number; preview?: Preview }
interface Api {
  panelize(doc: KDoc, file: string | null, o: Record<string, unknown>): Report;
  panelPreview(text: string): Preview;
}
const PT = (): { panelize?: Api } | null => (window as unknown as { PcbTools?: { panelize?: Api } }).PcbTools || null;
const KEY = "kc.panelize";
const CSS = `.pnl{display:grid;grid-template-columns:330px minmax(0,1fr);gap:12px;min-width:0}
.pnl .pv{border:1px solid var(--line);background:var(--canvas, var(--bench));min-height:300px;display:flex;align-items:center;justify-content:center}
.pnl .pv svg{width:100%;height:340px}
.pnl .st{color:var(--ink-2);font-size:var(--fs-sm);margin:4px 0} .pnl .warn{color:var(--warn);font-size:var(--fs-sm)}
.pnl .btns{display:flex;gap:6px;flex-wrap:wrap;margin-top:8px}
.pnl .bl{border:1px solid var(--line);margin-bottom:6px;max-height:120px;overflow:auto}
.pnl .bl div{display:flex;justify-content:space-between;gap:8px;padding:2px 6px;cursor:default;font-size:var(--fs-sm)}
.pnl .bl div.sel{background:var(--sel, var(--accent-soft, rgba(80,120,255,.18)))}
.pnl .ck{max-height:140px;overflow:auto;font-size:var(--fs-sm);margin-top:6px}
.pnl .ck .e{color:var(--danger, #d33)} .pnl .ck .w{color:var(--warn)} .pnl .ck div{padding:1px 0}
.pnl .row{display:flex;gap:6px;align-items:center;margin:4px 0;flex-wrap:wrap}
@media (max-width:760px){.pnl{grid-template-columns:1fr}}`;
let cssDone = false;
function css(): void { if (cssDone || typeof document === "undefined") return; cssDone = true; const s = document.createElement("style"); s.textContent = CSS; document.head.append(s); }
const SVGNS = "http://www.w3.org/2000/svg";

interface Entry { name: string; docId: string | null; text: string | null; nx: number; ny: number; yinyang: boolean }

/** The board's text with every edit applied, as the server holds it. */
async function boardText(docId: string): Promise<string> {
  const r = await fetch(`/api/docs/${docId}/content?v=${Date.now()}`, { credentials: "same-origin" });
  if (!r.ok) throw new Error(`The board could not be read (${r.status}).`);
  return r.text();
}

export function openPanelize(ctx: ToolCtx): void {
  const doc = E.kdoc as KDoc | null;
  if (!doc || doc.type !== "pcb" || (doc as KDoc).fpEditor) { ctx.toast("Panelize needs a board"); return; }
  const useEngine = engineHasAnalysis("panelize");
  const P = PT(); if (!useEngine && (!P || !P.panelize)) { ctx.toast("The board tools are still loading"); return; }
  ensureCss(); css();
  let saved: Record<string, unknown> = {}; try { saved = JSON.parse(localStorage.getItem(KEY) || "{}") || {}; } catch { saved = {}; }
  const sv = <T,>(k: string, d: T): T => (saved[k] === undefined ? d : saved[k] as T);
  const stem = (fileStem().stem || "board").split("/").pop()!;
  const entries: Entry[] = [{ name: stem, docId: null, text: null, nx: sv("nx", 2), ny: sv("ny", 2), yinyang: sv("yinyang", false) }];
  let selected = 0;
  const nx = spinField(entries[0].nx, { min: 1, max: 40, key: "nx", onChange: () => entryChanged() });
  const ny = spinField(entries[0].ny, { min: 1, max: 40, key: "ny", onChange: () => entryChanged() });
  const yy = checkField(entries[0].yinyang, "Yin-yang (every other copy turned 180°)", { key: "yinyang", onChange: () => entryChanged() });
  const arrange = selectField<string>(sv("arrange", "row"), [["row", "Side by side"], ["column", "One under the other"]], { key: "arrange", onChange: () => refresh() });
  const sep = selectField<string>(sv("separation", "tabs"), [["tabs", "Tabs (milled channels)"], ["mousebites", "Mouse bites"], ["vscore", "V-score"]], { key: "sep", onChange: () => refresh() });
  const spacing = lenField(sv("spacing", 2), { key: "spacing", min: 0, onChange: () => refresh() });
  const rails = selectField<string>(sv("rails", "tb"), [["tb", "Top and bottom"], ["lr", "Left and right"], ["all", "All four sides"], ["none", "None"]], { key: "rails", onChange: () => refresh() });
  const railW = lenField(sv("rail_width", 5), { key: "railW", min: 0, onChange: () => refresh() });
  const tabW = lenField(sv("tab_width", 3), { key: "tabW", min: 0, onChange: () => refresh() });
  const tabsPer = spinField(sv("tabs_per_edge", 0), { min: 0, max: 8, key: "tabsPer", onChange: () => refresh() });
  const fids = selectField<string>(sv("fiducials", ""), [["", "Automatic"], ["top", "Top side"], ["both", "Both sides"], ["none", "None"]], { key: "fids", onChange: () => refresh() });
  const tooling = checkField(sv("tooling_holes", true), "Tooling holes on the rails", { key: "tooling", onChange: () => refresh() });
  const toolD = lenField(sv("tooling_drill", 2), { key: "toolD", min: 0, onChange: () => refresh() });
  const dims = checkField(sv("dimensions", true), "Dimensions on User.Drawings", { key: "dims", onChange: () => refresh() });
  const mill = lenField(sv("mill_diameter", 2), { key: "mill", min: 0, onChange: () => refresh() });
  const maxSize = lenField(sv("max_size", 480), { key: "maxSize", min: 0, onChange: () => refresh() });
  const name = textField(`${stem}-panel`, { key: "name" });
  const status = h("div", { class: "st", "data-k": "status" }); const warn = h("div", { class: "warn", "data-k": "warnings" });
  const checksEl = h("div", { class: "ck", "data-k": "checks" });
  const pv = h("div", { class: "pv", "data-k": "preview" });
  const boardList = h("div", { class: "bl", "data-k": "boards" });
  const addSel = h("k-select", { "data-k": "addBoard" }) as HTMLSelectElement;
  let file: string | null = null; let rep: Report | null = null; let seq = 0;

  const others = projectDocs().filter((d) => d.docType === "pcb" && d.docId !== state.docId && /\.kicad_pcb$/i.test(d.path));
  const fillAdd = (): void => {
    addSel.replaceChildren(h("option", { value: "" }, "Add a board…"));
    for (const d of others) addSel.append(h("option", { value: d.docId }, d.path.split("/").pop() || d.path));
    addSel.append(h("option", { value: "@file" }, "From a file…"));
  };
  const drawBoards = (): void => {
    boardList.replaceChildren(...entries.map((e, i) => {
      const sz = rep && rep.board_sizes && rep.board_sizes[i] ? `${rep.board_sizes[i][0]} x ${rep.board_sizes[i][1]} mm` : "";
      const el = h("div", { class: i === selected ? "sel" : "", "data-k": `board-${i}` }, h("span", null, e.name + (i === 0 ? " (this board)" : "")), h("span", null, `${e.nx} x ${e.ny}${e.yinyang ? " YY" : ""}  ${sz}`));
      el.addEventListener("click", () => { selected = i; nx.set(e.nx); ny.set(e.ny); yy.set(e.yinyang); drawBoards(); });
      return el;
    }));
  };
  function entryChanged(): void { const e = entries[selected]; if (!e) return; e.nx = nx.get(); e.ny = ny.get(); e.yinyang = yy.get(); drawBoards(); refresh(); }
  const addEntry = (e: Entry): void => { entries.push(e); selected = entries.length - 1; nx.set(e.nx); ny.set(e.ny); yy.set(e.yinyang); drawBoards(); refresh(); };
  addSel.addEventListener("change", () => {
    const v = addSel.value; addSel.value = ""; if (!v) return;
    if (v === "@file") {
      const inp = h("input", { type: "file", accept: ".kicad_pcb" }) as HTMLInputElement;
      inp.addEventListener("change", () => { const f = inp.files && inp.files[0]; if (!f) return; void f.text().then((t) => addEntry({ name: f.name.replace(/\.kicad_pcb$/i, ""), docId: null, text: t, nx: 1, ny: 1, yinyang: false })); });
      inp.click(); return;
    }
    const d = others.find((x) => x.docId === v); if (!d) return;
    void boardText(d.docId).then((t) => addEntry({ name: (d.path.split("/").pop() || d.path).replace(/\.kicad_pcb$/i, ""), docId: d.docId, text: t, nx: 1, ny: 1, yinyang: false }))
      .catch((e) => messageBox("Panelize", (e as Error).message));
  });
  const removeBtn = h("button", { type: "button", class: "btn", "data-k": "removeBoard" }, "Remove");
  removeBtn.addEventListener("click", () => { if (selected <= 0) return; entries.splice(selected, 1); selected = 0; nx.set(entries[0].nx); ny.set(entries[0].ny); yy.set(entries[0].yinyang); drawBoards(); refresh(); });

  const opts = (): Record<string, unknown> => ({ separation: sep.get(), spacing: spacing.get(), rails: rails.get(), rail_width: railW.get(), tab_width: tabW.get(),
    tabs_per_edge: tabsPer.get() || undefined, fiducials: fids.get() || undefined, tooling_holes: tooling.get(), tooling_drill: toolD.get(), name: name.get().trim() || stem,
    arrange: arrange.get(), dimensions: dims.get(), checks: { mill_diameter: mill.get(), max_width: maxSize.get(), max_height: maxSize.get() } });
  const draw = (): void => {
    if (!rep) return;
    const r = rep;
    status.textContent = `${r.boards} boards on a ${r.width} x ${r.height} mm panel` + (r.tabs ? `, ${r.tabs} tabs` : "") + (r.holes ? `, ${r.holes} mouse bite holes` : "") + (r.vscores ? `, ${r.vscores} V-score lines` : "");
    warn.textContent = r.warnings.join(" ");
    checksEl.replaceChildren(...(r.checks || []).map((c) => h("div", { class: c.severity === "error" ? "e" : "w" }, `${c.severity === "error" ? "Error" : "Warning"}${c.board ? ` (board ${c.board})` : ""}: ${c.text}`)));
    if (useEngine && !(r.checks || []).length) checksEl.append(h("div", null, "Panel checks: nothing found."));
    const v = r.preview || P!.panelize!.panelPreview(r.text); const [x0, y0, x1, y1] = v.box; const m = 4;
    const svg = document.createElementNS(SVGNS, "svg"); svg.setAttribute("viewBox", `${x0 - m} ${y0 - m} ${x1 - x0 + 2 * m} ${y1 - y0 + 2 * m}`);
    const sw = Math.max(0.15, (x1 - x0) / 400);
    for (const c of r.copies || []) {
      const [a, b, cc, d] = c.box; const rc = document.createElementNS(SVGNS, "rect");
      rc.setAttribute("x", String(a)); rc.setAttribute("y", String(b)); rc.setAttribute("width", String(cc - a)); rc.setAttribute("height", String(d - b)); rc.setAttribute("fill", "var(--accent-soft, rgba(90,160,110,.18))"); svg.append(rc);
      const t = document.createElementNS(SVGNS, "text"); t.setAttribute("x", String(a + sw * 6)); t.setAttribute("y", String(b + sw * 14)); t.setAttribute("font-size", String(sw * 12)); t.setAttribute("fill", "var(--ink-2)");
      t.textContent = `${c.n}${c.rotated ? " ↻" : ""}`; svg.append(t);
    }
    for (const [a, b, c, d, l] of v.lines) { const ln = document.createElementNS(SVGNS, "line"); ln.setAttribute("x1", String(a)); ln.setAttribute("y1", String(b)); ln.setAttribute("x2", String(c)); ln.setAttribute("y2", String(d));
      ln.setAttribute("stroke", l === "Edge.Cuts" ? "var(--layer-edge, #d0d2cd)" : "var(--layer-cmts, #7aa1ff)"); ln.setAttribute("stroke-width", String(l === "Edge.Cuts" ? sw : sw * 0.8)); if (l !== "Edge.Cuts") ln.setAttribute("stroke-dasharray", `${sw * 4} ${sw * 3}`); svg.append(ln); }
    for (const [cx, cy, rr] of v.holes) { const c = document.createElementNS(SVGNS, "circle"); c.setAttribute("cx", String(cx)); c.setAttribute("cy", String(cy)); c.setAttribute("r", String(rr)); c.setAttribute("fill", "var(--ink-2)"); svg.append(c); }
    pv.replaceChildren(svg);
    drawBoards();
  };
  const fail = (msg: string): void => { rep = null; status.textContent = msg; warn.textContent = ""; checksEl.replaceChildren(); pv.replaceChildren(); };
  function refresh(): void {
    const o = opts();
    try { localStorage.setItem(KEY, JSON.stringify({ ...o, nx: entries[0].nx, ny: entries[0].ny, yinyang: entries[0].yinyang, mill_diameter: mill.get(), max_size: maxSize.get(), checks: undefined, name: undefined })); } catch { /* private window */ }
    if (useEngine) {
      const my = ++seq; status.textContent = "Making the panel…";
      const boards = entries.map((e) => ({ name: e.name, nx: e.nx, ny: e.ny, yinyang: e.yinyang, ...(e.text ? { text: e.text } : {}) }));
      void engineAnalysis({ kind: "panelize", ...o, boards }).then((a) => {
        if (my !== seq) return;
        if (!a) { fail("The board engine is not running."); return; }
        if (typeof a.error === "string") { fail(a.error); return; }
        rep = a as unknown as Report; draw();
      }).catch((e) => { if (my === seq) fail((e as Error).message); });
      return;
    }
    try { rep = P!.panelize!.panelize(E.kdoc as KDoc, file, { ...o, nx: entries[0].nx, ny: entries[0].ny }); }
    catch (e) { fail((e as Error).message); return; }
    draw();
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
  openDialog({ title: "Panelize (Board Array)", width: 1000, okLabel: "Close", persist: true,
    build(body) {
      const btn = (label: string, k: string, fn: () => void) => { const b = h("button", { type: "button", class: "btn", "data-k": k }, label); b.addEventListener("click", fn); return b; };
      fillAdd();
      const boardsBlock = useEngine
        ? h("div", null, boardList, h("div", { class: "row" }, "Columns", nx.el, "Rows", ny.el), yy.el, h("div", { class: "row" }, addSel, removeBtn), form([["Blocks", arrange.el]]))
        : h("div", null, form([["Columns", nx.el], ["Rows", ny.el]]), h("div", { class: "st" }, "Several boards and the panel checks need the board engine."));
      body.append(h("div", { class: "pnl" },
        h("div", null,
          boardsBlock,
          form([["Separation", sep.el], ["Spacing", spacing.el, unitLabel()], ["Rails", rails.el], ["Rail width", railW.el, unitLabel()],
            ["Tab width", tabW.el, unitLabel()], ["Tabs per edge", tabsPer.el, "0: automatic"], ["Fiducials", fids.el], ["Tooling hole", toolD.el, unitLabel()],
            ...(useEngine ? [["Router bit", mill.el, unitLabel()], ["Largest panel", maxSize.el, unitLabel()]] as [string, HTMLElement, HTMLElement][] : []), ["File name", name.el]]),
          tooling.el, ...(useEngine ? [dims.el] : []),
          h("div", { class: "btns" }, btn("Download Panel...", "download", () => { if (rep) download(fileName(), rep.text, "application/octet-stream"); }), btn("Add to Project", "save", () => { void save(); }))),
        h("div", null, pv, status, warn, checksEl)));
      drawBoards(); refresh();
      // the older panelizer takes the source file's header (setup, stackup, title block) from the server
      const docId = state.docId as string | null;
      if (!useEngine && docId) void liveDocument(docId).then((l) => { file = l.file || null; refresh(); }).catch(() => undefined);
    } });
}
