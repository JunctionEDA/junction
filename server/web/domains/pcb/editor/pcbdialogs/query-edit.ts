// pcbdialogs/query-edit — Edit > Query and Batch Edit... (Altium's Find Similar Objects with the PCB List panel): a
// KiCad rule expression over A, every item it matches in a list (click a row to show it, Select Matches to make them
// the selection), and one property set on all of them as a single undoable commit.  pcb-tools/query.ts has the engine;
// the query language is the one Find by Properties and the custom rules use.
import { E } from "../state";
import { selectionChanged, toolCtx } from "../gestures";
import { centerOn } from "../../dialogs/editor";
import { kicadActionAvailable, runKicadAction } from "../hotkeys";
import { checkField, download, ensureCss, form, h, lenField, messageBox, openDialog, selectField, textField, unitLabel } from "./ui";

interface Row { id: string; kind: string; ref?: string; pad?: string; net?: string; layer?: string; x?: number; y?: number; width?: number; size?: number; drill?: number; value?: string; locked?: boolean; text?: string }
interface Api {
  queryItems(doc: KDoc, s: unknown, expr: string): { rows: Row[]; ids: string[]; errors: string[] };
  batchEdit(doc: KDoc, t: { ids: string[]; pads?: { id: string; pad: string }[] }, props: Record<string, unknown>): { changes: KChange[]; edited: string[]; skipped: { id: string; kind: string; why: string }[]; label: string };
  queryCsv(rows: Row[]): string;
}
interface Tools { query?: Api; designSettings(p: unknown): unknown; applySelection?(ctx: ToolCtx, ids: string[]): void }
const PT = (): Tools | null => (window as unknown as { PcbTools?: Tools }).PcbTools || null;

type Prop = "width" | "layer" | "net" | "via_diameter" | "via_drill" | "locked" | "value" | "field" | "dnp" | "exclude_from_bom" | "text_size" | "zone_priority" | "zone_clearance" | "pad_property";
const PROPS: [Prop, string][] = [["width", "Track / line width"], ["layer", "Layer"], ["net", "Net"], ["via_diameter", "Via diameter"], ["via_drill", "Via hole"], ["locked", "Locked"],
  ["value", "Footprint value"], ["field", "Footprint field"], ["dnp", "Do not populate"], ["exclude_from_bom", "Exclude from BOM"], ["text_size", "Text size"],
  ["zone_priority", "Zone priority"], ["zone_clearance", "Zone clearance"], ["pad_property", "Pad fabrication property"]];
const LEN: Prop[] = ["width", "via_diameter", "via_drill", "text_size", "zone_clearance"];
const BOOL: Prop[] = ["locked", "dnp", "exclude_from_bom"];
const EXAMPLES: [string, string][] = [["", "Examples..."], ["A.Type == 'Via'", "All vias"], ["A.Type == 'Track' && A.Width < 0.2mm", "Tracks under 0.2 mm"], ["A.NetClass == 'Power'", "Items in net class Power"],
  ["A.Type == 'Pad' && A.Pad_Type == 'SMD' && A.Layer == 'F.Cu'", "Top SMD pads"], ["A.Type == 'Footprint' && A.Value == '100nF'", "100nF footprints"], ["A.insideCourtyard('U1')", "Items in U1's courtyard"], ["A.Type == 'Zone'", "All zones"]];
const KEY = "kc.queryEdit";
const CSS = `.qbe{display:flex;flex-direction:column;gap:8px;min-width:0}
.qbe .qrow{display:flex;gap:6px;align-items:center} .qbe .qrow input{flex:1;font-family:var(--mono, monospace)}
.qbe .list{border:1px solid var(--line);overflow:auto;max-height:320px;min-height:160px}
.qbe table{width:100%;border-collapse:collapse;font-size:var(--fs-sm)}
.qbe th,.qbe td{padding:3px 6px;border-bottom:1px solid var(--line);text-align:left;white-space:nowrap}
.qbe th{position:sticky;top:0;background:var(--panel)} .qbe tbody tr{cursor:pointer} .qbe tbody tr:hover{background:var(--sel-soft)}
.qbe .st{color:var(--ink-3);font-size:var(--fs-2xs)} .qbe .err{color:var(--err, var(--warn))}
.qbe .edit{display:flex;gap:6px;align-items:center;flex-wrap:wrap}`;
let cssDone = false;
function css(): void { if (cssDone || typeof document === "undefined") return; cssDone = true; const s = document.createElement("style"); s.textContent = CSS; document.head.append(s); }
const r3 = (v: number | undefined) => v === undefined || !isFinite(v) ? "" : String(Math.round(v * 1000) / 1000);

export function openQueryEdit(ctx: ToolCtx): void {
  const doc = E.kdoc as KDoc | null;
  if (!doc || doc.type !== "pcb") { ctx.toast("Query and Batch Edit needs a board"); return; }
  const P = PT(); if (!P || !P.query) { ctx.toast("The board tools are still loading"); return; }
  ensureCss(); css();
  const Q = P.query; const ro = !!E.viewOnly;
  let last = ""; try { last = localStorage.getItem(KEY) || ""; } catch { /* private window */ }
  const query = textField(last, { key: "query", placeholder: "A.Type == 'Via' && A.NetClass == 'Power'" });
  const examples = selectField<string>("", EXAMPLES, { key: "examples", onChange: (v) => { if (v) { query.set(v); run(); } } });
  const status = h("div", { class: "st", "data-k": "status" });
  const list = h("div", { class: "list", "data-k": "rows" });
  const prop = selectField<Prop>("width", PROPS, { key: "prop", ro, onChange: () => showValue() });
  const lenV = lenField(0.25, { key: "len", min: 0 });
  const txtV = textField("", { key: "text" });
  const fieldName = textField("MPN", { key: "fieldName", placeholder: "Field name" });
  const boolV = checkField(true, "Yes", { key: "bool" });
  const valueBox = h("span", { class: "edit" });
  const showValue = (): void => {
    const p = prop.get();
    valueBox.replaceChildren(...(LEN.includes(p) ? [lenV.el, unitLabel()] : BOOL.includes(p) ? [boolV.el] : p === "field" ? [fieldName.el, txtV.el] : [txtV.el]));
  };
  let res: { rows: Row[]; ids: string[]; errors: string[] } = { rows: [], ids: [], errors: [] };

  function run(): void {
    const expr = query.get().trim(); try { localStorage.setItem(KEY, expr); } catch { /* private window */ }
    res = Q.queryItems(E.kdoc as KDoc, P!.designSettings((E as { proSettings?: unknown }).proSettings || null), expr);
    if (res.errors.length) { status.className = "st err"; status.textContent = res.errors.join("\n"); list.replaceChildren(); return; }
    status.className = "st"; status.textContent = `${res.rows.length} item${res.rows.length === 1 ? "" : "s"} matched`;
    const rows = res.rows.slice(0, 2000).map((r) => {
      const tr = h("tr", null, h("td", null, r.kind), h("td", null, r.ref ? r.ref + (r.pad ? "." + r.pad : "") : ""), h("td", null, r.net || ""), h("td", null, r.layer || ""),
        h("td", null, r3(r.width ?? r.size)), h("td", null, r3(r.drill)), h("td", null, r.value || r.text || ""), h("td", null, r.locked ? "yes" : ""));
      tr.addEventListener("click", () => { ctx.setHighlight(new Set([r.id])); ctx.requestRender(); if (r.x !== undefined && r.y !== undefined) centerOn(r.x, r.y); });
      return tr;
    });
    list.replaceChildren(h("table", null, h("thead", null, h("tr", null, ...["Type", "Reference", "Net", "Layer", "Width / Size", "Hole", "Value / Text", "Locked"].map((t) => h("th", null, t)))), h("tbody", null, ...rows)));
    ctx.setHighlight(new Set(res.ids)); ctx.requestRender();
  }
  const selectMatches = (): void => {
    if (!res.ids.length) return; const t = toolCtx() as ToolCtx;
    if (P.applySelection) P.applySelection(t, res.ids);
    selectionChanged(); if (kicadActionAvailable("zoomFitSelection")) runKicadAction("zoomFitSelection");
  };
  const apply = (): void => {
    if (ro) { messageBox("Query and Batch Edit", "This board is read-only."); return; }
    if (!res.ids.length) { messageBox("Query and Batch Edit", "Run a query that matches something first."); return; }
    const p = prop.get(); const props: Record<string, unknown> = {};
    if (LEN.includes(p)) props[p] = lenV.get(); else if (BOOL.includes(p)) props[p] = boolV.get();
    else if (p === "field") { const n = fieldName.get().trim(); if (!n) { messageBox("Query and Batch Edit", "Give the field a name."); return; } props.fields = { [n]: txtV.get() }; }
    else if (p === "zone_priority") { const n = Number(txtV.get()); if (!Number.isInteger(n) || n < 0) { messageBox("Query and Batch Edit", "The priority is a whole number, 0 or more."); return; } props[p] = n; }
    else props[p] = txtV.get().trim();
    try {
      const r = Q.batchEdit(E.kdoc as KDoc, { ids: res.ids, pads: res.rows.filter((x) => x.kind === "pad" && x.pad).map((x) => ({ id: x.id, pad: x.pad! })) }, props);
      if (r.changes.length) ctx.commit(r.changes, r.label);
      const why = [...new Set(r.skipped.map((s) => s.why))];
      status.className = "st"; status.textContent = `${r.edited.length} item${r.edited.length === 1 ? "" : "s"} changed` + (r.skipped.length ? `, ${r.skipped.length} left as they were (${why.slice(0, 3).join("; ")})` : "");
      const keep = status.textContent; run(); status.textContent = keep;
    } catch (e) { messageBox("Query and Batch Edit", (e as Error).message); }
  };
  openDialog({ title: "Query and Batch Edit", width: 900, okLabel: "Close", persist: true, noEnter: true,
    build(body) {
      const btn = (label: string, k: string, fn: () => void, off = false) => { const b = h("button", { type: "button", class: "btn", "data-k": k }, label) as HTMLButtonElement; b.disabled = off; b.addEventListener("click", fn); return b; };
      query.input.addEventListener("keydown", (ev) => { if ((ev as KeyboardEvent).key === "Enter") { ev.preventDefault(); run(); } });
      showValue();
      body.append(h("div", { class: "qbe" },
        h("div", { class: "qrow" }, query.el, btn("Run Query", "run", run), examples.el), status,
        list,
        h("div", { class: "qrow" }, btn("Select Matches", "select", selectMatches), btn("Export CSV...", "csv", () => download("query.csv", Q.queryCsv(res.rows), "text/csv"))),
        form([["Set", prop.el], ["To", valueBox]]),
        h("div", { class: "qrow" }, btn("Apply to Matches", "apply", apply, ro))));
      if (last) run();
    },
    ok: () => { ctx.setHighlight(null); ctx.requestRender(); return true; },
    cancel: () => { ctx.setHighlight(null); ctx.requestRender(); return true; } });
}
