// pcbdialogs/constraint-manager — Inspect > Constraint Manager… (and Route > Tune Match Group…): every rule of the board
// in one spreadsheet, as Cadence's Constraint Manager shows them, with the measured value beside each constraint.
//
// Worksheets: Physical (track width min / opt / max, via size, the pairs' gap and uncoupled length), Spacing
// (clearance; class to class in the Clearance Matrix), Electrical (a length or delay window, via count, a pair's
// phase), Topology (net chains: their nets through the series parts, terminal pads, the trunk and the longest stub),
// Match Groups (members, tolerance, target, each member's delta, Tune Group).  Rows: net classes, net chains,
// differential pairs, nets.  An empty cell shows what applies there now (the net class's value) greyed.
//
// Net class widths, clearances, via sizes and gaps are the project's net classes (.kicad_pro), as Board Setup edits
// them; everything else is the model in pcb-tools/constraint-manager.ts, saved as KiCad custom rules in a marked
// block of the .kicad_dru.  The dialog is modeless: the board stays usable, and Tune Group's meanders are a normal
// undo step on the board whether or not the dialog's edits are saved.
import { E } from "../state";
import { adoptProjectFile, canWriteProject, liveDocument, loadProjectFile, projectDoc, saveProjectFile, saveTextDocument } from "../projectfile";
import { editProject, type ProjectEdit } from "../../canvas/project-file";
import { ensureCss, fmtLen, h, openDialog, parseLen, subDialog, unitName, type DialogApi } from "./ui";
import { openClearanceMatrix } from "./clearance-matrix";
import { toolCtx } from "../tools";
import { engineAnalysis, engineHasAnalysis } from "../../engine/bridge";

type Unit = "mm" | "ps";
interface MOM { min?: number | null; opt?: number | null; max?: number | null }
type Kind = "class" | "chain" | "pair" | "net";
interface CmObject { kind: Kind; name: string; width?: MOM | null; clearance?: number | null; viaDiameter?: number | null; viaDrill?: number | null; gap?: MOM | null; uncoupled?: number | null; length?: MOM | null; lengthUnit?: Unit; viaCount?: number | null; stub?: number | null; phase?: number | null; phaseUnit?: Unit; current?: number | null; tempRise?: number | null }
interface CmMember { kind: "net" | "pair" | "chain"; name: string }
interface CmGroup { name: string; members: CmMember[]; tolerance: number; unit: Unit; target?: { kind: "longest" } | { kind: "member"; name: string } | { kind: "value"; value: number } | null }
interface CmModel { v: 1; objects: CmObject[]; groups: CmGroup[] }
interface Actual { length: number; delay: number; vias: number; routed: boolean; phase?: number; phaseDelay?: number; status?: string; maxStub?: number; nets?: string[]; terminals?: string[] }
interface GroupStatus { target: number; targetFrom: string; native: boolean; ok: boolean; missing: string[]; entries: { member: CmMember; label: string; value: number; delta: number; ok: boolean }[] }
interface TuneReport { group: string; unit: Unit; target: number; targetFrom: string; tolerance: number; patterns: number; ok: boolean; lines: { member: string; net: string; before: number; after: number; ok: boolean; note?: string }[] }
interface CmApi {
  readModel(dru: string | null): CmModel; withModel(dru: string | null, m: CmModel): string; pruneModel(m: CmModel): CmModel;
  boardActuals(doc: KDoc, s: unknown): { ld: unknown; nets: Map<string, unknown>; names: string[]; net(n: string): Actual; pairs: { base: string; P: string; N: string; actual: Actual }[]; chainRows: { name: string; actual: Actual }[] };
  groupStatus(doc: KDoc, ld: unknown, m: CmModel, g: CmGroup, nets: Map<string, unknown>): GroupStatus;
  pairName(p: { base: string; P: string; N: string }): string; pairLabel(name: string): string;
  windowCheck(v: number, w: MOM | null | undefined, unit?: Unit): string; groupIsNative(m: CmModel, g: CmGroup): boolean;
  tuneGroup(ctx: unknown, name: string, m: CmModel, opts?: Record<string, number>): TuneReport;
  currentMarkers(doc: KDoc, s: unknown, m: CmModel, counts?: Map<string, number>): unknown[]; currentFor(doc: KDoc, s: unknown, m: CmModel, net: string): CmObject | null;
}
interface PcbToolsLike { constraintManager: CmApi; designSettings(src: unknown): { netclasses: Record<string, Record<string, number>> }; netclassOf(s: unknown, net: string): Record<string, number | undefined>; netclassName(s: unknown, net: string): string }
/** A themed <k-select> (never a browser select) with its options, the one valued `v` chosen. */
function kselect(options: [string, string][], v: string, attrs: Record<string, unknown>): HTMLSelectElement {
  const el = h("k-select" as "select", attrs as never) as HTMLSelectElement;
  for (const [val, label] of options) { const o = h("option", { value: val }, label); if (val === v) o.selected = true; el.append(o); }
  return el;
}
const PT = (): PcbToolsLike => (window as unknown as { PcbTools: PcbToolsLike }).PcbTools;

const CSS = `
.cmg{display:flex;flex-direction:column;gap:6px;min-height:0;flex:1 1 auto}
.cmg-bar{display:flex;gap:8px;align-items:center;flex-wrap:wrap}
.cmg-bar input[type=text]{width:220px}
.cmg-wrap{overflow:auto;flex:1 1 auto;min-height:220px;max-height:58vh;border:1px solid var(--line)}
.cmg table{border-collapse:separate;border-spacing:0;font-size:var(--fs-sm);width:max-content}
.cmg th,.cmg td{border-right:1px solid var(--line);border-bottom:1px solid var(--line);padding:0 2px;white-space:nowrap;height:22px}
.cmg thead th{position:sticky;top:0;background:var(--bench);font-weight:500;padding:3px 8px;z-index:2}
.cmg thead tr.sub th{top:23px;font-weight:400;color:var(--ink-2)}
.cmg td.obj{position:sticky;left:0;background:var(--panel);padding:0 8px;min-width:170px;z-index:1}
.cmg tr.sec td{background:var(--bench);font-weight:600;cursor:pointer;padding:3px 8px}
.cmg tr.sec td .n{color:var(--ink-3);font-weight:400;margin-left:6px}
.cmg td input,.cmg td k-select{width:74px;border:0;background:transparent;text-align:right;font-family:var(--mono);padding:2px 4px;color:var(--ink);font-size:var(--fs-sm)}
.cmg td k-select{display:inline-block;width:84px;text-align:left;padding:2px 20px 2px 6px;font-family:var(--font)}
.cmg tr.sec td .lbl{position:sticky;left:8px}
.cmg td input:focus{outline:1px solid var(--sel)}
.cmg td input.set{color:var(--teal);font-weight:600}
.cmg td input.bad{outline:1px solid var(--err)}
.cmg td.na{background:var(--bench)}
.cmg td.act{font-family:var(--mono);text-align:right;padding:0 6px;color:var(--ink-2)}
.cmg td.act.ok{color:var(--teal)}
.cmg td.act.fail{color:var(--err);font-weight:600}
.cmg td.txt{padding:0 6px;color:var(--ink-2)}
.cmg-groups{display:grid;grid-template-columns:minmax(260px,1fr) 2fr;gap:8px;min-height:0;flex:1 1 auto}
.cmg-glist .g{padding:4px 8px;border-bottom:1px solid var(--line);cursor:pointer;display:flex;gap:6px;align-items:center}
.cmg-glist .g.on{background:var(--sel-soft)}
.cmg-glist .g .st{margin-left:auto;font-size:var(--fs-sm)}
.cmg-glist .g .st.ok{color:var(--teal)} .cmg-glist .g .st.fail{color:var(--err)}
.cmg-form{display:grid;grid-template-columns:auto 1fr auto 1.4fr;gap:4px 8px;align-items:center;margin-bottom:6px}
.cmg-form input,.cmg-form k-select{width:100%}
.cmg-pick{max-height:46vh;overflow:auto;border:1px solid var(--line);padding:2px 0}
.cmg-pick label{display:flex;gap:6px;padding:1px 8px;align-items:center}
.cmg-pick .hd{font-weight:600;padding:4px 8px;background:var(--bench)}
.cmg-report{font-size:var(--fs-sm);color:var(--ink-2);margin-top:4px;white-space:pre-wrap}
`;

const SECTIONS: [Kind, string][] = [["class", "Net Classes"], ["chain", "Net Chains"], ["pair", "Differential Pairs"], ["net", "Nets"]];
const mmText = (v: number | null | undefined) => (typeof v === "number" ? fmtLen(v) : "");
const psText = (v: number | null | undefined) => (typeof v === "number" ? String(Math.round(v * 1000) / 1000) : "");
const valText = (v: number | null | undefined, u: Unit) => (u === "ps" ? psText(v) : mmText(v));
const r4 = (v: number) => Math.round(v * 1e4) / 1e4;
const shown = (v: number, u: Unit) => (u === "ps" ? `${v.toFixed(2)} ps` : `${fmtLen(r4(v))} ${unitName()}`);

/** What the dialog edits: the model, and the project's net class values. */
interface Session { model: CmModel; classes: Record<string, Record<string, number | null>>; classRaw: Record<string, unknown>[]; proText: string | null; druText: string; dru: ReturnType<typeof projectDoc>; dirty: boolean }

let openApi: DialogApi | null = null;
export async function openConstraintManager(ctx: ToolCtx, page?: "groups"): Promise<void> {
  if (!E.kdoc || E.kdoc.type !== "pcb") { ctx.toast("The Constraint Manager needs a board"); return; }
  if (openApi) { try { openApi.close(); } catch { /* already gone */ } openApi = null; }
  ensureCss();
  const P = PT(); const CMA = P && P.constraintManager;
  if (!CMA) { ctx.toast("The board tools are still loading"); return; }
  const ro = !canWriteProject() || !!E.viewOnly;
  const proText = ((await loadProjectFile()) || E.proSettings || null) as string | null;
  const dru = projectDoc("design_rules");
  let druText = E.druText || "";
  if (dru) { try { druText = (await liveDocument(dru.docId)).file; } catch { /* the cached copy stands */ } }
  let pro: { net_settings?: { classes?: Record<string, unknown>[] } } = {};
  try { pro = proText ? JSON.parse(proText) : {}; } catch { pro = {}; }
  const classRaw = ((pro.net_settings && pro.net_settings.classes) || []).map((c) => Object.assign({}, c));
  if (!classRaw.some((c) => c.name === "Default")) classRaw.unshift({ name: "Default" });
  const classes: Session["classes"] = {};
  for (const c of classRaw) { const n = String(c.name); classes[n] = {}; for (const k of ["track_width", "clearance", "via_diameter", "via_drill", "diff_pair_gap"]) classes[n][k] = typeof c[k] === "number" ? c[k] as number : null; }
  const S: Session = { model: CMA.readModel(druText), classes, classRaw, proText, druText, dru, dirty: false };
  const settings = () => P.designSettings(E.proSettings || null);
  let A = CMA.boardActuals(E.kdoc as KDoc, settings());
  const refreshActuals = () => { if (E.kdoc) A = CMA.boardActuals(E.kdoc as KDoc, settings()); };

  // ---------------------------------------------------------------- model access
  const find = (kind: Kind, name: string) => S.model.objects.find((o) => o.kind === kind && o.name === name) || null;
  const obj = (kind: Kind, name: string) => { let o = find(kind, name); if (!o) { o = { kind, name }; S.model.objects.push(o); } return o; };
  const rows = (kind: Kind): { name: string; label: string; actual?: Actual; nets: string[] }[] => {
    if (kind === "class") return classRaw.map((c) => ({ name: String(c.name), label: String(c.name), nets: [] }));
    if (kind === "chain") return A.chainRows.map((c) => ({ name: c.name, label: c.name, actual: c.actual, nets: c.actual.nets || [] }));
    if (kind === "pair") return A.pairs.map((p) => ({ name: CMA.pairName(p), label: CMA.pairLabel(CMA.pairName(p)), actual: p.actual, nets: [p.P, p.N] }));
    return A.names.map((n) => ({ name: n, label: n, actual: A.net(n), nets: [n] }));
  };
  /** The net class value a row inherits (its first net's class), for the greyed placeholder. */
  const inherit = (kind: Kind, r: { name: string; nets: string[] }, key: string): number | null => {
    if (kind === "class") return null;
    const n = r.nets[0]; if (!n) return null; const v = P.netclassOf(settings(), n)[key]; return typeof v === "number" ? v : null;
  };

  // ---------------------------------------------------------------- cells
  const touch = () => { S.dirty = true; };
  /** The row being built: an edit in one of its cells builds it again (its Actual columns follow the new window). */
  let curRefresh: (() => void) | null = null;
  /** An editable number cell: a length in the user's units, a delay in ps, or a count. */
  function cell(get: () => number | null | undefined, set: (v: number | null) => void, o: { unit?: Unit | (() => Unit); int?: boolean; plain?: boolean; ph?: number | null; title?: string } = {}): HTMLElement {
    const unit = () => (typeof o.unit === "function" ? o.unit() : o.unit || "mm");
    const txt = (v: number | null | undefined) => (v == null ? "" : o.int ? String(Math.trunc(v)) : o.plain ? String(Math.round(v * 1000) / 1000) : valText(v, unit()));
    const refreshRow = curRefresh;
    const el = h("input", { type: "text", value: txt(get()), disabled: ro, placeholder: o.ph != null ? (o.int || o.plain ? String(o.ph) : valText(o.ph, unit())) : "", title: o.title || "" }) as HTMLInputElement;
    const mark = () => el.classList.toggle("set", !!el.value.trim());
    mark();
    el.addEventListener("change", () => {
      const t = el.value.trim(); el.classList.remove("bad");
      if (!t) { set(null); mark(); touch(); if (refreshRow) setTimeout(refreshRow, 0); return; }
      const v = o.int ? parseInt(t, 10) : o.plain || unit() === "ps" ? parseFloat(t) : parseLen(t);
      if (!isFinite(v) || v < 0) { el.classList.add("bad"); ctx.toast("Enter a value of zero or more"); return; }
      set(v); mark(); touch(); if (refreshRow) setTimeout(refreshRow, 0);
    });
    (el as HTMLInputElement & { refresh?(): void }).refresh = () => { el.value = txt(get()); mark(); };
    return h("td", null, el);
  }
  const na = () => h("td", { class: "na", title: "Does not apply here" });
  const momCell = (o: () => CmObject, field: "width" | "gap" | "length", part: "min" | "opt" | "max", extra: { unit?: Unit | (() => Unit); ph?: number | null } = {}) =>
    cell(() => { const m = (find(o().kind, o().name) || {} as CmObject)[field]; return m ? m[part] : null; }, (v) => { const ob = o(); const m = Object.assign({}, ob[field] || {}); m[part] = v; ob[field] = m; }, extra);
  const proCell = (name: string, key: string) => cell(() => S.classes[name][key], (v) => { S.classes[name][key] = v; });
  const actualCell = (text: string, why: string | null) => h("td", { class: "act" + (why === null ? "" : why ? " fail" : " ok"), title: why || "" }, text);

  // ---------------------------------------------------------------- the worksheets
  let filter = "", onlySet = false;
  const collapsed = new Set<Kind>(A.names.length > 150 ? ["net"] : []);
  const pages: { el: HTMLElement; render(): void }[] = [];
  function sheet(head: (string | [string, string[]])[], kinds: Kind[], row: (kind: Kind, r: ReturnType<typeof rows>[number]) => HTMLElement[] | null): { el: HTMLElement; render(): void } {
    const wrap = h("div", { class: "cmg-wrap" });
    const render = () => {
      const t = h("table");
      const top = h("tr"), sub = h("tr", { class: "sub" }); let anySub = false;
      top.append(h("th", { rowspan: "2", style: "left:0;z-index:3;text-align:left" }, "Object"));
      for (const c of head) {
        if (typeof c === "string") top.append(h("th", { rowspan: "2" }, c));
        else { anySub = true; top.append(h("th", { colspan: String(c[1].length) }, c[0])); for (const s of c[1]) sub.append(h("th", null, s)); }
      }
      const thead = h("thead", null, top); if (anySub) thead.append(sub); else top.querySelectorAll("th").forEach((x) => x.removeAttribute("rowspan"));
      t.append(thead); const body = h("tbody"); t.append(body);
      const cols = head.reduce((a, c) => a + (typeof c === "string" ? 1 : c[1].length), 1);
      for (const [kind, title] of SECTIONS) {
        if (!kinds.includes(kind)) continue;
        const all = rows(kind);
        const list = all.filter((r) => (!filter || r.label.toLowerCase().includes(filter) || r.nets.some((n) => n.toLowerCase().includes(filter))) && (!onlySet || (kind === "class" ? true : !!find(kind, r.name))));
        const sec = h("tr", { class: "sec", "data-k": `sec-${kind}` }, h("td", { colspan: String(cols) }, h("span", { class: "lbl" }, (collapsed.has(kind) && !filter ? "▸ " : "▾ ") + title, h("span", { class: "n" }, String(list.length)))));
        sec.addEventListener("click", () => { if (collapsed.has(kind)) collapsed.delete(kind); else collapsed.add(kind); render(); });
        body.append(sec);
        if (collapsed.has(kind) && !filter) continue;
        if (!all.length) { body.append(h("tr", null, h("td", { class: "txt", colspan: String(cols) }, kind === "chain" ? "No net chains: make them in the schematic (Net Chain… on a series part's net)." : kind === "pair" ? "No differential pairs: nets whose names end in P / N or + / -." : "None"))); continue; }
        for (const r of list) {
          let tr: HTMLElement | null = null;
          const build = (): HTMLElement | null => {
            const prev = curRefresh; curRefresh = refresh;
            try { const cells = row(kind, r); return cells ? h("tr", { "data-k": `${kind}:${r.label}` }, h("td", { class: "obj", title: r.nets.join(", ") }, r.label), ...cells) : null; } finally { curRefresh = prev; }
          };
          function refresh(): void {
            if (!tr || !tr.isConnected) return;
            const act = document.activeElement, td = act && tr.contains(act) ? act.closest("td") : null, col = td ? [...tr.children].indexOf(td) : -1;
            const nt = build(); if (!nt) return; tr.replaceWith(nt); tr = nt;
            if (col >= 0) { const f = nt.children[col] && nt.children[col].querySelector("input,select") as HTMLElement | null; if (f) f.focus(); }
          }
          tr = build(); if (!tr) continue; body.append(tr);
        }
      }
      wrap.replaceChildren(t);
    };
    render();
    return { el: wrap, render };
  }

  const physical = () => sheet([["Track width", ["Min", "Opt", "Max"]], ["Via", ["Diameter", "Drill"]], ["Diff pair gap", ["Min", "Opt", "Max"]], "Max uncoupled"], ["class", "chain", "pair", "net"], (kind, r) => {
    const o = () => obj(kind, r.name);
    if (kind === "class") return [momCell(o, "width", "min"), proCell(r.name, "track_width"), momCell(o, "width", "max"), proCell(r.name, "via_diameter"), proCell(r.name, "via_drill"),
      momCell(o, "gap", "min"), proCell(r.name, "diff_pair_gap"), momCell(o, "gap", "max"), cell(() => (find(kind, r.name) || {} as CmObject).uncoupled, (v) => { o().uncoupled = v; })];
    const w = (p: "min" | "opt" | "max") => momCell(o, "width", p, { ph: p === "opt" ? inherit(kind, r, "track_width") : null });
    const via = kind === "chain" ? [na(), na()] : [cell(() => (find(kind, r.name) || {} as CmObject).viaDiameter, (v) => { o().viaDiameter = v; }, { ph: inherit(kind, r, "via_diameter") }), cell(() => (find(kind, r.name) || {} as CmObject).viaDrill, (v) => { o().viaDrill = v; }, { ph: inherit(kind, r, "via_drill") })];
    const dp = kind === "pair" ? [momCell(o, "gap", "min"), momCell(o, "gap", "opt", { ph: inherit(kind, r, "diff_pair_gap") }), momCell(o, "gap", "max"), cell(() => (find(kind, r.name) || {} as CmObject).uncoupled, (v) => { o().uncoupled = v; })] : [na(), na(), na(), na()];
    return [w("min"), w("opt"), w("max"), ...via, ...dp];
  });
  const spacing = () => sheet(["Clearance", "Net class"], ["class", "chain", "pair", "net"], (kind, r) => {
    if (kind === "class") return [proCell(r.name, "clearance"), h("td", { class: "txt" }, "")];
    const o = () => obj(kind, r.name);
    return [cell(() => (find(kind, r.name) || {} as CmObject).clearance, (v) => { o().clearance = v; }, { ph: inherit(kind, r, "clearance") }), h("td", { class: "txt" }, r.nets[0] ? P.netclassName(settings(), r.nets[0]) : "")];
  });
  // ours: current-carrying capacity: the copper too small for the current (IPC-2221), counted per row
  let curBad: Map<string, number> | null = null;
  const currentBad = (): Map<string, number> => {
    if (curBad) return curBad; curBad = new Map();
    try { CMA.currentMarkers(E.kdoc as KDoc, settings(), CMA.pruneModel(S.model), curBad); } catch { /* shown blank */ }
    return curBad;
  };
  const curAct = (kind: Kind, r: { nets: string[]; name: string }) => {
    const ob = find(kind, r.name); const st = settings(); const nets = (kind === "class" ? A.names : r.nets).filter((n) => { const g = CMA.currentFor(E.kdoc as KDoc, st, CMA.pruneModel(S.model), n); return g && g.kind === kind && g.name === r.name; });
    if (!ob || typeof ob.current !== "number" || !nets.length) return h("td", { class: "act" }, "");
    const bad = nets.reduce((a, n) => a + (currentBad().get(n) || 0), 0);
    return actualCell(bad ? `${bad} too small` : "OK", bad ? `${bad} track${bad === 1 ? "" : "s"} or via${bad === 1 ? "" : "s"} cannot carry ${ob.current} A (IPC-2221, ${ob.tempRise || 10} K rise)` : "");
  };
  const electrical = () => { curBad = null; return sheet(["Unit", ["Length / delay", ["Min", "Opt", "Max", "Actual"]], ["Vias", ["Max", "Actual"]], ["Phase (P to N)", ["Tolerance", "Actual"]], ["Current", ["A", "Rise (K)", "Actual"]]], ["class", "chain", "pair", "net"], (kind, r) => {
    const o = () => obj(kind, r.name);
    const unit = (): Unit => ((find(kind, r.name) || {} as CmObject).lengthUnit || "mm");
    const sel = kselect([["mm", unitName()], ["ps", "ps"]], unit(), { disabled: ro });
    const lens = (["min", "opt", "max"] as const).map((p) => momCell(o, "length", p, { unit }));
    const rr = curRefresh;
    sel.addEventListener("change", () => { o().lengthUnit = sel.value as Unit; touch(); if (rr) setTimeout(rr, 0); });
    const a = r.actual;
    const lenAct = () => { if (!a || kind === "class") return h("td", { class: "act" }, ""); const u = unit(); const v = u === "ps" ? a.delay : a.length; const why = CMA.windowCheck(v, (find(kind, r.name) || {} as CmObject).length, u);
      return actualCell(a.routed ? shown(v, u) : "unrouted", (find(kind, r.name) || {} as CmObject).length ? why : null); };
    const viaAct = () => { if (!a || kind === "class") return h("td", { class: "act" }, ""); const mx = (find(kind, r.name) || {} as CmObject).viaCount; return actualCell(String(a.vias), typeof mx === "number" ? (a.vias > mx ? `${a.vias} vias, at most ${mx}` : "") : null); };
    const phase = kind === "pair" ? [cell(() => (find(kind, r.name) || {} as CmObject).phase, (v) => { o().phase = v; o().phaseUnit = (find(kind, r.name) || {} as CmObject).phaseUnit || unit(); }, { unit: () => (find(kind, r.name) || {} as CmObject).phaseUnit || unit() }),
      (() => { const pu = (find(kind, r.name) || {} as CmObject).phaseUnit || unit(); const v = pu === "ps" ? a!.phaseDelay || 0 : a!.phase || 0; const t = (find(kind, r.name) || {} as CmObject).phase; return actualCell(shown(v, pu), typeof t === "number" ? (v > t + 1e-6 ? `${shown(v, pu)} apart, at most ${shown(t, pu)}` : "") : null); })()] : [na(), na()];
    const cur = [cell(() => (find(kind, r.name) || {} as CmObject).current, (v) => { o().current = v; curBad = null; }, { plain: true, title: "The current every track and via of this copper must carry" }),
      cell(() => (find(kind, r.name) || {} as CmObject).tempRise, (v) => { o().tempRise = v; curBad = null; }, { plain: true, ph: 10, title: "Temperature rise allowed, K" }), curAct(kind, r)];
    return [h("td", null, sel), ...lens, lenAct(), cell(() => (find(kind, r.name) || {} as CmObject).viaCount, (v) => { o().viaCount = v; }, { int: true }), viaAct(), ...phase, ...cur];
  }); };
  const topology = () => sheet(["Nets (through series parts)", "Terminals", "Topology", "Trunk", ["Stub", ["Max", "Longest"]]], ["chain"], (kind, r) => {
    const a = r.actual!; const o = () => obj(kind, r.name);
    const status = a.status === "OK" ? "Daisy chain" : a.status === "NO_TERMINAL_PADS" ? "No terminal pads" : a.status === "DISCONNECTED" ? "Not connected" : a.status === "CYCLE_DETECTED" ? "Has a loop" : "Not routed";
    const mx = (find(kind, r.name) || {} as CmObject).stub;
    return [h("td", { class: "txt" }, (a.nets || []).join(" → ")), h("td", { class: "txt" }, (a.terminals || []).join(" → ") || "—"), actualCell(status, a.status === "OK" ? "" : typeof mx === "number" ? "The chain is no path between its terminal pads, so its stubs cannot be measured" : null),
      h("td", { class: "act" }, a.routed ? shown(a.length, "mm") : "unrouted"), cell(() => mx, (v) => { o().stub = v; }),
      actualCell(a.status === "OK" ? shown(a.maxStub || 0, "mm") : "—", typeof mx === "number" && a.status === "OK" ? ((a.maxStub || 0) > mx + 1e-6 ? "Longer than the maximum stub" : "") : null)];
  });

  // ---------------------------------------------------------------- match groups
  let curGroup = 0; let lastReport = "";
  const groupsEl = h("div", { class: "cmg-groups" });
  const memberLabel = (m: CmMember) => (m.kind === "pair" ? CMA.pairLabel(m.name) + " (pair)" : m.kind === "chain" ? m.name + " (chain)" : m.name);
  const status = (g: CmGroup): GroupStatus | null => { try { return CMA.groupStatus(E.kdoc as KDoc, A.ld, CMA.pruneModel(S.model), g, A.nets); } catch { return null; } };
  function pickMembers(g: CmGroup, done: () => void) {
    const ticks: { m: CmMember; el: HTMLInputElement; text: string }[] = [];
    subDialog(`Members of ${g.name}`, 520, (body) => {
      const pat = h("input", { type: "text", placeholder: "Tick by pattern: DQ* or DDR_DQ?", style: "width:100%;margin-bottom:6px", "data-k": "pattern" }) as HTMLInputElement;
      const list = h("div", { class: "cmg-pick" });
      const add = (kind: CmMember["kind"], name: string, label: string) => {
        const el = h("input", { type: "checkbox" }) as HTMLInputElement; el.checked = g.members.some((x) => x.kind === kind && x.name === name);
        ticks.push({ m: { kind, name }, el, text: label }); list.append(h("label", null, el, label));
      };
      if (A.pairs.length) { list.append(h("div", { class: "hd" }, "Differential pairs")); for (const p of A.pairs) add("pair", CMA.pairName(p), `${CMA.pairLabel(CMA.pairName(p))}  (${p.P}, ${p.N})`); }
      if (A.chainRows.length) { list.append(h("div", { class: "hd" }, "Net chains")); for (const c of A.chainRows) add("chain", c.name, `${c.name}  (${(c.actual.nets || []).join(", ")})`); }
      list.append(h("div", { class: "hd" }, "Nets")); for (const n of A.names) add("net", n, n);
      pat.addEventListener("keydown", (ev) => {
        if (ev.key !== "Enter") return; ev.preventDefault(); ev.stopPropagation();
        const re = new RegExp("^" + pat.value.trim().replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".") + "$", "i");
        for (const t of ticks) if (re.test(t.m.kind === "pair" ? CMA.pairLabel(t.m.name) : t.m.name)) t.el.checked = true;
      });
      body.append(h("p", { class: "pd-note" }, "Press Enter in the pattern box to tick the names it matches (* any text, ? one character). A pair's member is the pair as a whole, a chain's the whole chain through its series parts."), pat, list);
    }, () => { g.members = ticks.filter((t) => t.el.checked).map((t) => t.m); touch(); done(); }, { key: "cm-members" });
  }
  function renderGroups() {
    const groups = S.model.groups; if (curGroup >= groups.length) curGroup = Math.max(0, groups.length - 1);
    const list = h("div", { class: "cmg-glist cmg-wrap", "data-k": "group-list" });
    groups.forEach((g, i) => {
      const st = status(g); const n = st ? st.entries.filter((e) => !e.ok).length + st.missing.length : 0;
      const row = h("div", { class: "g" + (i === curGroup ? " on" : ""), "data-k": `group:${g.name}` }, h("span", null, g.name), h("span", { style: "color:var(--ink-3)" }, `${g.members.length}`),
        h("span", { class: "st " + (st && st.ok ? "ok" : "fail") }, st ? (st.ok ? "matched" : `${n} out`) : ""));
      row.addEventListener("click", () => { curGroup = i; renderGroups(); }); list.append(row);
    });
    if (!groups.length) list.append(h("div", { class: "g", style: "color:var(--ink-3);cursor:default" }, "No match groups yet"));
    const add = h("button", { class: "btn", type: "button", disabled: ro, "data-k": "new-group" }, "New Group…");
    add.addEventListener("click", () => {
      // the nets of the board's selection start the group (Cadence's Create Match Group from the selection)
      const sel = new Set<string>(); const doc = E.kdoc as KDoc & { items: Map<string, KItem> };
      const ids = E.selected instanceof Set ? [...E.selected] : Array.isArray(E.selected) ? E.selected as string[] : [];
      for (const id of ids) { const it = doc.items.get(String(id)); const nn = it && (KiCadCanvas as unknown as { str(x: unknown): string }).str(((it.node as unknown[]).find((x) => Array.isArray(x) && x[0] === "net") as unknown[] || [])[1]); if (nn) sel.add(nn); }
      let name = "Group " + (groups.length + 1); while (groups.some((g) => g.name === name)) name += "'";
      const members: CmMember[] = [];
      for (const p of A.pairs) if (sel.has(p.P) || sel.has(p.N)) { members.push({ kind: "pair", name: CMA.pairName(p) }); sel.delete(p.P); sel.delete(p.N); }
      for (const n of sel) if (A.names.includes(n)) members.push({ kind: "net", name: n });
      groups.push({ name, members, tolerance: 0.5, unit: "mm" }); curGroup = groups.length - 1; touch(); renderGroups();
      if (!members.length) pickMembers(groups[curGroup], renderGroups);
    });
    const left = h("div", { style: "display:flex;flex-direction:column;gap:6px;min-height:0" }, list, h("div", null, add));
    const right = h("div", { style: "display:flex;flex-direction:column;min-height:0" });
    const g = groups[curGroup];
    if (g) {
      const st = status(g);
      const name = h("input", { type: "text", value: g.name, disabled: ro, "data-k": "group-name" }) as HTMLInputElement;
      name.addEventListener("change", () => { const v = name.value.trim(); if (!v || groups.some((x) => x !== g && x.name === v)) { name.value = g.name; ctx.toast("Group names must be unique and not empty"); return; } g.name = v; touch(); renderGroups(); });
      const unit = kselect([["mm", `Length (${unitName()})`], ["ps", "Delay (ps)"]], g.unit, { disabled: ro, "data-k": "group-unit" });
      unit.addEventListener("change", () => { g.unit = unit.value as Unit; touch(); renderGroups(); });
      const tol = h("input", { type: "text", value: valText(g.tolerance, g.unit), disabled: ro, "data-k": "group-tolerance" }) as HTMLInputElement;
      tol.addEventListener("change", () => { const v = g.unit === "ps" ? parseFloat(tol.value) : parseLen(tol.value); if (!(v >= 0)) { tol.classList.add("bad"); return; } g.tolerance = v; touch(); renderGroups(); });
      const tsel = kselect([["longest", "The longest member"], ["value", "A value"], ...g.members.map((m, i): [string, string] => ["m" + i, memberLabel(m)])],
        !g.target || g.target.kind === "longest" ? "longest" : g.target.kind === "value" ? "value" : "m" + Math.max(0, g.members.findIndex((m) => g.target && g.target.kind === "member" && m.name === g.target.name)), { disabled: ro, "data-k": "group-target" });
      const tval = h("input", { type: "text", value: g.target && g.target.kind === "value" ? valText(g.target.value, g.unit) : "", disabled: ro || tsel.value !== "value", "data-k": "group-value" }) as HTMLInputElement;
      tsel.addEventListener("change", () => { const v = tsel.value; g.target = v === "longest" ? null : v === "value" ? { kind: "value", value: st ? st.target : 0 } : { kind: "member", name: g.members[+v.slice(1)].name }; touch(); renderGroups(); });
      tval.addEventListener("change", () => { const v = g.unit === "ps" ? parseFloat(tval.value) : parseLen(tval.value); if (!(v > 0)) { tval.classList.add("bad"); return; } g.target = { kind: "value", value: v }; touch(); renderGroups(); });
      const form = h("div", { class: "cmg-form" }, h("label", null, "Name"), name, h("label", null, "Match"), unit, h("label", null, "Tolerance (±)"), tol, h("label", null, "Target"), h("div", { style: "display:grid;grid-template-columns:1.6fr 1fr;gap:4px" }, tsel, tval));
      const t = h("table"); t.append(h("thead", null, h("tr", null, h("th", { style: "text-align:left" }, "Member"), h("th", null, "Net"), h("th", null, "Actual"), h("th", null, "Delta"), h("th", null, "Status"))));
      const tb = h("tbody"); t.append(tb);
      if (st) {
        for (const e of st.entries) tb.append(h("tr", { "data-k": `member:${e.label}` }, h("td", { class: "obj" }, memberLabel(e.member)), h("td", { class: "txt" }, e.label), h("td", { class: "act" }, shown(e.value, g.unit)),
          h("td", { class: "act" }, (e.delta >= 0 ? "+" : "") + (g.unit === "ps" ? e.delta.toFixed(2) + " ps" : fmtLen(r4(e.delta)) + " " + unitName())), actualCell(e.ok ? "OK" : e.delta > 0 ? "Too long" : "Too short", e.ok ? "" : `Outside ±${shown(g.tolerance, g.unit)} of the target`)));
        for (const m of st.missing) tb.append(h("tr", null, h("td", { class: "obj" }, m), h("td", { class: "txt", colspan: "4" }, "not routed or not on the board")));
      }
      const members = h("button", { class: "btn", type: "button", disabled: ro, "data-k": "group-members" }, "Members…");
      members.addEventListener("click", () => pickMembers(g, renderGroups));
      const del = h("button", { class: "btn", type: "button", disabled: ro, "data-k": "group-delete" }, "Delete Group");
      del.addEventListener("click", () => { groups.splice(curGroup, 1); touch(); renderGroups(); });
      const tune = h("button", { class: "btn primary", type: "button", disabled: ro || !g.members.length, "data-k": "group-tune", title: "Add meanders to every member short of the target (pairs as pairs, then their phase); one undo step" }, "Tune Group");
      tune.addEventListener("click", async () => {
        const c = toolCtx(); let rep: TuneReport | null = null;
        // the shared C++ tuner (bus_tune.cpp, the desktop's) when the board engine has it: it plans on a copy of the
        // board and answers with the patterns as changes, made here as one undo step
        if (engineHasAnalysis("tune_group")) {
          const a = await engineAnalysis({ kind: "tune_group", group: g.name, model: CMA.pruneModel(S.model) as unknown as Record<string, unknown> });
          if (a && typeof a.error === "string") { ctx.toast(a.error); return; }
          if (a && Array.isArray(a.changes)) {
            const changes = a.changes as unknown[];
            if (changes.length) (c as unknown as { commit(ch: unknown[], label: string): void }).commit(changes, "Tune Match Group");
            rep = a as unknown as TuneReport;
          }
        }
        if (!rep) try { rep = CMA.tuneGroup(c, g.name, CMA.pruneModel(S.model)); } catch (e) { ctx.toast(String((e as Error).message || e)); return; }
        refreshActuals();
        const bad = rep.lines.filter((l) => !l.ok);
        lastReport = `Tune Group: ${rep.patterns} tuning pattern${rep.patterns === 1 ? "" : "s"} added; target ${shown(rep.target, rep.unit)} (from ${rep.targetFrom}).` + (bad.length ? "\n" + bad.map((l) => `${l.net}: ${l.note}`).join("\n") : " Every member is within the tolerance.");
        ctx.toast(rep.ok ? `${g.name}: every member within ±${shown(g.tolerance, g.unit)}` : `${g.name}: ${bad.length} member${bad.length === 1 ? "" : "s"} still outside the tolerance`);
        renderAll();
      });
      const note = st && !st.native ? "Checked by Junction's DRC (a chain, a named target or a fixed value is not a KiCad skew rule)." : "Written as a KiCad skew rule: the desktop DRC checks it too.";
      right.append(form, h("div", { class: "cmg-wrap", style: "max-height:40vh" }, t), h("div", { class: "cmg-bar", style: "margin-top:6px" }, members, del, h("span", { style: "flex:1" }), tune), h("div", { class: "cmg-report", "data-k": "tune-report" }, lastReport), h("p", { class: "pd-note" }, note));
    } else right.append(h("p", { class: "pd-note" }, "A match group holds nets, pairs and chains whose lengths (or delays) must agree within a tolerance: a memory bus, a parallel interface. Select their tracks on the board and press New Group…, or pick the members by name."));
    groupsEl.replaceChildren(left, right);
  }
  function renderAll() { for (const p of pages) p.render(); renderGroups(); }

  // ---------------------------------------------------------------- the dialog
  const save = async (): Promise<boolean> => {
    const text = CMA.withModel(S.druText, CMA.pruneModel(S.model));
    let ok = true;
    if (text !== S.druText) {
      if (S.dru) ok = await saveTextDocument(S.dru.docId, text, { id: "rules", kind: "MODIFIED", typeName: "DESIGN_RULES_FILE", properties: [{ name: "text", after: { type: "string", v: text } }] });
      else {
        const api = E.api as { saveCustomRules?(p: string, t: string): Promise<boolean> } | null;
        const board = projectDoc("kicad_pcb") || projectDoc("pcb"); const path = board ? board.path.replace(/\.kicad_pcb$/i, ".kicad_dru") : "board.kicad_dru";
        ok = api && api.saveCustomRules ? await api.saveCustomRules(path, text) : false;
      }
      if (ok) { E.druText = text; S.druText = text; }
    }
    // the net classes' own values
    const classesOut = S.classRaw.map((c) => { const n = String(c.name), v = S.classes[n], out = Object.assign({}, c); for (const k of Object.keys(v)) { if (v[k] == null) { if (k !== "clearance" && k !== "track_width") delete out[k]; } else out[k] = v[k]; } return out; });
    if (S.proText && JSON.stringify(classesOut) !== JSON.stringify(S.classRaw)) {
      let res: { text: string; changed: ProjectEdit[] } | null = null;
      try { res = editProject(S.proText, [{ path: ["net_settings", "classes"], value: classesOut as never }]); } catch { res = null; }
      if (res && res.changed.length) { const okP = await saveProjectFile(res.text, res.changed); if (okP) { adoptProjectFile(res.text); S.proText = res.text; S.classRaw = classesOut; } ok = ok && okP; }
    }
    if (ok) S.dirty = false;
    ctx.toast(ok ? "Constraint Manager: saved" : "Constraint Manager: could not save every change");
    ctx.requestRender();
    return ok;
  };
  const bar = () => {
    const f = h("input", { type: "text", placeholder: "Filter by name", "data-k": "filter" }) as HTMLInputElement;
    f.addEventListener("input", () => { filter = f.value.trim().toLowerCase(); for (const p of pages) p.render(); });
    const only = h("input", { type: "checkbox", "data-k": "only-set" }) as HTMLInputElement;
    only.addEventListener("change", () => { onlySet = only.checked; for (const p of pages) p.render(); });
    const mtx = h("button", { class: "btn", type: "button", title: "Clearance between two net classes" }, "Clearance Matrix…"); mtx.addEventListener("click", () => { void openClearanceMatrix(ctx); });
    const re = h("button", { class: "btn", type: "button", title: "Measure the board again" }, "Refresh"); re.addEventListener("click", () => { refreshActuals(); renderAll(); });
    return h("div", { class: "cmg-bar" }, f, h("label", null, only, " Only rows with constraints"), h("span", { style: "flex:1" }), re, mtx);
  };
  const ws = [physical(), spacing(), electrical(), topology()]; pages.push(...ws); const barEl = bar();
  const labels = ["Physical", "Spacing", "Electrical", "Topology"];
  renderGroups();
  openApi = openDialog({ title: "Constraint Manager", width: 1180, height: 760, readOnly: ro, okLabel: "Save", modeless: true, noEnter: true,
    extra: ro ? [] : [{ label: "Apply", fn: () => { void save(); } }],
    build(body) {
      body.append(h("style", null, CSS));
      const nb = h("div", { class: "pd-tabs" }), host = h("div", { class: "cmg" });
      const show = (i: number) => { nb.querySelectorAll(".pd-tab").forEach((t, k) => t.classList.toggle("on", k === i)); host.replaceChildren(...(i < 4 ? [barEl, ws[i].el] : [groupsEl])); };
      [...labels, "Match Groups"].forEach((l, i) => { const t = h("button", { class: "pd-tab", type: "button", "data-k": `tab-${l}` }, l); t.addEventListener("click", () => show(i)); nb.append(t); });
      body.append(nb, host, h("p", { class: "pd-note", style: "margin-top:6px" }, `Lengths in ${unitName()}, delays in ps. Empty cells use what applies there now (greyed). Saved as KiCad custom rules (a marked block of the rules file) and the project's net classes, which the DRC, the router and the length tuner follow.`));
      show(page === "groups" ? 4 : 0);
    },
    ok() { if (!ro) void save(); openApi = null; return true; },
    cancel() { openApi = null; return true; } });
}
