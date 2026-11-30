// pcbdialogs/off-grid — Inspect > Off-Grid Items... : footprints, vias, track ends and (optionally) board graphics
// that are not on the grid, each one a click away on the canvas, with Fix Selected / Fix All as one undoable step
// each (pcb-tools/off-grid.ts has the method; Align to Grid on a selection uses the same rules).
import { E } from "../state";
import { centerOn } from "../../dialogs/editor";
import { checkField, download, ensureCss, form, h, lenField, messageBox, openDialog, unitLabel } from "./ui";

interface Row { id: string; kind: string; name: string; x: number; y: number; dx: number; dy: number; layer?: string }
interface Opts { grid: [number, number]; tolerance?: number; footprints?: boolean; vias?: boolean; tracks?: boolean; graphics?: boolean }
interface Api {
  offGridReport(doc: KDoc, o: Opts): { rows: Row[]; checked: number; grid: [number, number]; origin: number[] };
  fixOffGridChanges(doc: KDoc, rows: Row[], o: Opts): KChange[];
  offGridCsv(rows: Row[]): string;
}
const PT = (): { offGrid?: Api } | null => (window as unknown as { PcbTools?: { offGrid?: Api } }).PcbTools || null;

const CSS = `
.ogd{display:flex;flex-direction:column;gap:8px;min-width:0}
.ogd .cols{display:grid;grid-template-columns:230px minmax(0,1fr);gap:12px}
.ogd .list{border:1px solid var(--line);overflow:auto;max-height:360px;min-height:200px}
.ogd table{width:100%;border-collapse:collapse;font-size:var(--fs-sm)}
.ogd th,.ogd td{padding:3px 6px;border-bottom:1px solid var(--line);text-align:left}
.ogd th{position:sticky;top:0;background:var(--panel)}
.ogd tbody tr{cursor:pointer} .ogd tbody tr:hover{background:var(--sel-soft)} .ogd tbody tr.on{background:var(--sel-soft)}
.ogd .note{color:var(--ink-3);font-size:var(--fs-2xs);margin:2px 0}
.ogd .btns{display:flex;gap:6px;flex-wrap:wrap}
@media (max-width:720px){.ogd .cols{grid-template-columns:1fr}}
`;
let cssDone = false;
function css(): void { if (cssDone || typeof document === "undefined") return; cssDone = true; const s = document.createElement("style"); s.textContent = CSS; document.head.append(s); }
const KEY = "kc.offGrid";
interface Saved { tolerance: number; footprints: boolean; vias: boolean; tracks: boolean; graphics: boolean }
function load(): Saved { const d: Saved = { tolerance: 0.001, footprints: true, vias: true, tracks: true, graphics: false }; try { const j = JSON.parse(localStorage.getItem(KEY) || "null"); return j && typeof j === "object" ? Object.assign(d, j) : d; } catch { return d; } }
function save(s: Saved): void { try { localStorage.setItem(KEY, JSON.stringify(s)); } catch { /* private window */ } }
const f = (v: number) => String(Math.round(v * 10000) / 10000);
const KIND: Record<string, string> = { footprint: "Footprint", via: "Via", track_end: "Track end" };

export function openOffGrid(ctx: ToolCtx): void {
  const doc = E.kdoc as KDoc | null;
  if (!doc || doc.type !== "pcb") { ctx.toast("Off-Grid Items needs a board"); return; }
  const api = PT(); if (!api || !api.offGrid) { ctx.toast("The board tools are still loading"); return; }
  ensureCss(); css();
  const T = api.offGrid; const ro = !!E.viewOnly; const S = load();
  const gx = E.gridPitch > 0 ? E.gridPitch : 0.1, gyv = (E as unknown as { gridPitchY?: number }).gridPitchY;
  const gridX = lenField(gx, { key: "gridX", min: 0.0001, onChange: () => refresh() });
  const gridY = lenField(gyv && gyv > 0 ? gyv : gx, { key: "gridY", min: 0.0001, onChange: () => refresh() });
  const tol = lenField(S.tolerance, { key: "tolerance", min: 0, onChange: () => refresh() });
  const fps = checkField(S.footprints, "Footprints", { key: "footprints", onChange: () => refresh() });
  const vias = checkField(S.vias, "Vias", { key: "vias", onChange: () => refresh() });
  const tracks = checkField(S.tracks, "Track ends (not on a pad or via)", { key: "tracks", onChange: () => refresh() });
  const gfx = checkField(S.graphics, "Board graphics and text", { key: "graphics", onChange: () => refresh() });
  const summary = h("p", { "data-k": "summary" });
  const list = h("div", { class: "list", "data-k": "rows" });
  const opts = (): Opts => ({ grid: [gridX.get(), gridY.get()], tolerance: tol.get(), footprints: fps.get(), vias: vias.get(), tracks: tracks.get(), graphics: gfx.get() });
  let rows: Row[] = []; const picked = new Set<number>();

  function refresh(): void {
    const o = opts(); save({ tolerance: o.tolerance!, footprints: !!o.footprints, vias: !!o.vias, tracks: !!o.tracks, graphics: !!o.graphics });
    const rep = T.offGridReport(doc as KDoc, o); rows = rep.rows; picked.clear();
    summary.textContent = rows.length ? `${rows.length} of ${rep.checked} item${rep.checked === 1 ? "" : "s"} checked are off the ${f(o.grid[0])} × ${f(o.grid[1])} grid.` : `All ${rep.checked} item${rep.checked === 1 ? " is" : "s are"} on the ${f(o.grid[0])} × ${f(o.grid[1])} grid.`;
    const trs = rows.map((r, i) => {
      const tr = h("tr", { "data-id": r.id }, h("td", null, KIND[r.kind] || r.name), h("td", null, r.kind === "footprint" ? r.name : r.layer || ""), h("td", null, `${f(r.x)}, ${f(r.y)}`), h("td", null, `${f(-r.dx)}, ${f(-r.dy)}`));
      tr.addEventListener("click", (ev) => {
        if (!(ev as MouseEvent).shiftKey && !(ev as MouseEvent).ctrlKey && !(ev as MouseEvent).metaKey) { picked.clear(); list.querySelectorAll("tr.on").forEach((x) => x.classList.remove("on")); }
        if (picked.has(i)) { picked.delete(i); tr.classList.remove("on"); } else { picked.add(i); tr.classList.add("on"); }
        ctx.setHighlight(new Set([...picked].map((j) => rows[j].id))); ctx.requestRender(); centerOn(r.x, r.y);
      });
      return tr;
    });
    list.replaceChildren(trs.length ? h("table", null, h("thead", null, h("tr", null, h("th", null, "Item"), h("th", null, "Ref / layer"), h("th", null, "Position"), h("th", null, "Off by"))), h("tbody", null, ...trs))
      : h("p", { class: "note", style: "padding:8px" }, "Nothing is off the grid."));
  }
  const fix = (all: boolean): void => {
    if (ro) { messageBox("Off-Grid Items", "This board is read-only."); return; }
    const which = all ? rows : [...picked].map((i) => rows[i]);
    if (!which.length) { messageBox("Off-Grid Items", "Pick the rows to fix first (Shift or Ctrl adds to the pick), or use Fix All."); return; }
    const ch = T.fixOffGridChanges(doc as KDoc, which, opts());
    if (ch.length) ctx.commit(ch, "Fix Off-Grid Items");
    ctx.setHighlight(null); refresh(); ctx.requestRender();
  };
  const exportCsv = (): void => download(`${String((doc as unknown as { name?: string }).name || "board").replace(/\.kicad_pcb$/, "")}-off-grid.csv`, T.offGridCsv(rows), "text/csv");

  openDialog({ title: "Off-Grid Items", width: 820, okLabel: "Close", persist: true,
    build(body) {
      const btn = (label: string, k: string, fn: () => void, off = false) => { const b = h("button", { type: "button", class: "btn", "data-k": k }, label) as HTMLButtonElement; b.disabled = off; b.addEventListener("click", fn); return b; };
      body.append(h("div", { class: "ogd" },
        h("p", { class: "note" }, "Items whose position is not on the grid, measured from the grid origin. A track end on a pad or a via is where it has to be and is not listed. Fixing moves a footprint, via or graphic by its anchor, and a track end together with the other track ends at the same point."),
        h("div", { class: "cols" },
          h("div", null, form([["Grid X", gridX.el, unitLabel()], ["Grid Y", gridY.el, unitLabel()], ["Tolerance", tol.el, unitLabel()]]), fps.el, vias.el, tracks.el, gfx.el,
            h("div", { class: "btns", style: "margin-top:8px" }, btn("Fix Selected", "fixSel", () => fix(false), ro), btn("Fix All", "fixAll", () => fix(true), ro), btn("Export...", "export", exportCsv))),
          h("div", null, summary, list))));
      refresh();
    },
    ok: () => { ctx.setHighlight(null); ctx.requestRender(); return true; },
    cancel: () => { ctx.setHighlight(null); ctx.requestRender(); return true; } });
}
