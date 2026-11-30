// pcbdialogs/clearance-matrix-model — the clearance matrix as rules (no DOM): what Inspect > Clearance Matrix...
// writes, and what the MCP's get_constraints / set_constraints read and write.  See clearance-matrix.ts.
import { managedBlock, withManagedBlock } from "./fab-capabilities-model";

export const MATRIX_BEGIN = "# --- Junction clearance matrix: begin (written by Clearance Matrix; edit there, not here) ---";
export const MATRIX_END = "# --- Junction clearance matrix: end ---";

/** One cell: two net class names (in either order) and the clearance between them, mm. */
export interface MatrixCell { a: string; b: string; mm: number }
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
