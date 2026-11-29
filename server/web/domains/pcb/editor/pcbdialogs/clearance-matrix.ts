// pcbdialogs/clearance-matrix — Inspect > Clearance Matrix... : the clearance between every pair of net classes in
// one grid, as Altium's clearance matrix sets it.  KiCad has a clearance per net class (the larger of the two wins)
// and leaves pair-by-pair values to hand-written custom rules; this writes those rules.
//
// A cell left empty adds nothing: the net classes' own clearances apply.  A filled cell becomes one rule
//   (rule "Clearance matrix: HV to Default" (constraint clearance (min 1.5mm))
//     (condition "A.hasNetclass('HV') && B.hasNetclass('Default')"))
// in a marked block of the board's .kicad_dru (fab-capabilities-model.ts withManagedBlock), after the person's own
// rules so the matrix has the last word.  KiCad tries a two-item rule both ways round, so one rule covers a pair.
import { E } from "../state";
import { canWriteProject, liveDocument, loadProjectFile, projectDoc, saveTextDocument } from "../projectfile";
import { ensureCss, fmtLen, h, openDialog, parseLen, unitName } from "./ui";
import { managedBlock, withManagedBlock } from "./fab-capabilities-model";

export const MATRIX_BEGIN = "# --- Junction clearance matrix: begin (written by Clearance Matrix; edit there, not here) ---";
export const MATRIX_END = "# --- Junction clearance matrix: end ---";

/** One cell: two net class names (in either order) and the clearance between them, mm. */
export interface MatrixCell { a: string; b: string; mm: number }
const key = (a: string, b: string): string => [a, b].sort().join("\u0000");
const q = (s: string): string => s.replace(/\\/g, "\\\\").replace(/'/g, "\\'");

/** The block's rules for the filled cells, net classes in the order given. */
export function matrixRules(cells: MatrixCell[]): string {
  return cells.filter((c) => c.mm > 0).map((c) =>
    `(rule "Clearance matrix: ${c.a} to ${c.b}"\n\t(constraint clearance (min ${Math.round(c.mm * 10000) / 10000}mm))\n\t(condition "A.hasNetclass('${q(c.a)}') && B.hasNetclass('${q(c.b)}')"))`).join("\n");
}

/** The cells a rules file's matrix block holds. */
export function readMatrix(dru: string | null | undefined): MatrixCell[] {
  const block = managedBlock(dru, MATRIX_BEGIN, MATRIX_END); const out: MatrixCell[] = [];
  const re = /\(constraint clearance \(min ([\d.]+)mm\)\)\s*\(condition "A\.hasNetclass\('((?:[^'\\]|\\.)*)'\) && B\.hasNetclass\('((?:[^'\\]|\\.)*)'\)"\)/g;
  let m: RegExpExecArray | null;
  const un = (s: string): string => s.replace(/\\(.)/g, "$1");
  while ((m = re.exec(block))) out.push({ a: un(m[2]), b: un(m[3]), mm: Number(m[1]) });
  return out;
}

/** The rules file with the matrix replaced (empty: the block taken out). */
export const withMatrix = (dru: string | null | undefined, cells: MatrixCell[]): string => {
  const rules = matrixRules(cells);
  return withManagedBlock(dru, MATRIX_BEGIN, MATRIX_END, rules || null);
};

/** The project's net classes with their own clearances (Default first). */
export function netclassesOf(pro: unknown): { name: string; clearance: number | null }[] {
  let j: { net_settings?: { classes?: { name: string; clearance?: number }[] } } = {};
  try { j = typeof pro === "string" ? JSON.parse(pro) : (pro || {}) as typeof j; } catch { j = {}; }
  const list = (j.net_settings && j.net_settings.classes) || [];
  const out = list.map((c) => ({ name: c.name, clearance: typeof c.clearance === "number" ? c.clearance : null }));
  if (!out.some((c) => c.name === "Default")) out.unshift({ name: "Default", clearance: 0.2 });
  return [...out.filter((c) => c.name === "Default"), ...out.filter((c) => c.name !== "Default")];
}

const CSS = `
.cmx-wrap{overflow:auto;max-height:60vh}
.cmx{border-collapse:collapse;font-size:var(--fs-sm)}
.cmx th,.cmx td{border:1px solid var(--line);padding:2px}
.cmx th{background:var(--bench);font-weight:500;padding:3px 8px;white-space:nowrap}
.cmx td input{width:72px;border:0;background:transparent;text-align:right;font-family:var(--mono);padding:3px 4px;color:var(--ink)}
.cmx td input:focus{outline:1px solid var(--sel)}
.cmx td.off{background:var(--bench)}
.cmx td.set input{color:var(--teal);font-weight:600}
`;

export async function openClearanceMatrix(ctx: ToolCtx): Promise<void> {
  if (!E.kdoc || E.kdoc.type !== "pcb") { ctx.toast("The Clearance Matrix needs a board"); return; }
  ensureCss();
  const ro = !canWriteProject() || !!E.viewOnly;
  const pro = (await loadProjectFile()) || E.proSettings;
  const classes = netclassesOf(pro);
  const dru = projectDoc("design_rules");
  let druText = E.druText || "";
  if (dru) { try { druText = (await liveDocument(dru.docId)).file; } catch { /* the cached copy stands */ } }
  const cells = new Map<string, MatrixCell>(); for (const c of readMatrix(druText)) cells.set(key(c.a, c.b), c);
  const inputs: { a: string; b: string; el: HTMLInputElement }[] = [];

  const table = h("table", { class: "cmx", "data-k": "matrix" });
  table.append(h("tr", null, h("th", null, ""), ...classes.map((c) => h("th", { title: c.clearance !== null ? `${c.name}: its own clearance is ${fmtLen(c.clearance)} ${unitName()}` : c.name }, c.name))));
  classes.forEach((row, i) => {
    const tr = h("tr", null, h("th", { style: "text-align:left" }, row.name));
    classes.forEach((col, j) => {
      if (j < i) { tr.append(h("td", { class: "off" })); return; }
      const have = cells.get(key(row.name, col.name));
      const own = Math.max(row.clearance || 0, col.clearance || 0);
      const el = h("input", { type: "text", value: have ? fmtLen(have.mm) : "", placeholder: own ? fmtLen(own) : "", disabled: ro, "data-a": row.name, "data-b": col.name, title: `${row.name} to ${col.name}${own ? ` (without a value here: ${fmtLen(own)} ${unitName()} from the net classes)` : ""}` }) as HTMLInputElement;
      const td = h("td", { class: have ? "set" : "" }, el);
      el.addEventListener("input", () => { td.className = el.value.trim() ? "set" : ""; });
      inputs.push({ a: row.name, b: col.name, el }); tr.append(td);
    });
    table.append(tr);
  });

  openDialog({ title: "Clearance Matrix", width: Math.min(1100, 220 + classes.length * 90), readOnly: ro, okLabel: "Save",
    build(body) {
      body.append(h("style", null, CSS),
        h("p", { class: "pd-note" }, `Clearance (${unitName()}) between copper of two net classes. An empty cell uses the larger of the two net classes' own clearances (shown greyed). Saved as custom rules, which DRC, the router and zone fills follow.`),
        h("div", { class: "cmx-wrap" }, table));
    },
    ok() {
      if (ro) return true;
      const next: MatrixCell[] = [];
      for (const it of inputs) {
        const t = it.el.value.trim(); if (!t) continue;
        const v = parseLen(t); if (!(v > 0)) { it.el.focus(); ctx.toast(`${it.a} to ${it.b}: enter a clearance above zero`); return false; }
        next.push({ a: it.a, b: it.b, mm: v });
      }
      const text = withMatrix(druText, next);
      void (async () => {
        let ok = false;
        if (dru) ok = await saveTextDocument(dru.docId, text, { id: "rules", kind: "MODIFIED", typeName: "DESIGN_RULES_FILE", properties: [{ name: "text", after: { type: "string", v: text } }] });
        else {
          const api = E.api as { saveCustomRules?(p: string, t: string): Promise<boolean> } | null;
          const board = (projectDoc("kicad_pcb") || projectDoc("pcb")); const path = board ? board.path.replace(/\.kicad_pcb$/i, ".kicad_dru") : "board.kicad_dru";
          ok = api && api.saveCustomRules ? await api.saveCustomRules(path, text) : false;
        }
        if (!ok) { ctx.toast("Could not save the clearance matrix"); return; }
        E.druText = text; ctx.requestRender();
        ctx.toast(next.length ? `Clearance matrix saved: ${next.length} rule${next.length === 1 ? "" : "s"}` : "Clearance matrix cleared");
      })();
      return true;
    } });
}
