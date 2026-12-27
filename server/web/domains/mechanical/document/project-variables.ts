// project-variables.ts — variables of the whole project: defined once, usable in every part studio of it.
//
// They live in the project's own document (project.jproj, platform/doctabs/shell.ts), one item each, beside the
// tab order and the project's custom features: shared live with everybody in the project, versioned with it.
//
//   { id: "pvar:<uuid>", type: "project-variable", name: "wall", expr: "2.4 mm", order }
//
// A part studio's expressions see them through `variablesOf(doc)` (document/variables.ts): the project's first,
// then the document's own, and a variable of the document hides a project variable of the same name
// (`shadowed`).  A project variable's value is worked out among the project's variables only, so it is the same
// in every part studio.  Nothing is copied into the part studios: every builder evaluates expressions again
// (document/inputs.ts studioInputs), so changing a project variable rebuilds whatever is open, and what is not
// open is right the next time it is built.  The numbers stored beside the expressions in a part studio are then
// the ones of the last edit made there: readers that do not evaluate expressions see those.
//
// On a page the project's document is window.JunctionShell.  Where there is none (the assistant's host, a test)
// the caller binds them to the document it builds: `bindProjectVariables(doc, projectVariablesOf(items))`.
import { addedChange, byOrder, newId, orderBetween, removedChange, type Item, type ItemChange } from "../../../shared/itemdoc/itemdoc";
import { PROJECT_VARIABLE_TYPE, nameProblem, namesIn, projectVariablesOf, variableValues, type VariableItem } from "./variables";

export { PROJECT_VARIABLE_TYPE, bindProjectVariables, projectVariablesFor, projectVariablesOf } from "./variables";

const isMine = (it: Item): boolean => it.type === PROJECT_VARIABLE_TYPE && typeof it.name === "string";
const renameIn = (text: string, from: string, to: string) => text.replace(new RegExp(`(^|[^A-Za-z0-9_])${from}(?![A-Za-z0-9_])`, "g"), (_m, pre) => `${pre}${to}`);

export type ProjectVariableEdit = { ok: true; changes: ItemChange[]; added: boolean } | { ok: false; error: string };

/**
 * Add a project variable, or change the one called `name`: its expression and/or its name (a rename is carried
 * into the other project variables' expressions; part studios that use the old name keep their last numbers).
 * The expression must come to a value among the project's variables.
 */
export function setProjectVariable(items: Iterable<Item>, name: string, patch: { expr?: string; rename?: string }): ProjectVariableEdit {
  const all = Array.from(items), vars = projectVariablesOf(all);
  const clean = name.trim().replace(/^#/, ""), has = vars.find((v) => v.name === clean);
  const to = patch.rename !== undefined && patch.rename.trim() ? patch.rename.trim().replace(/^#/, "") : clean;
  const expr = patch.expr !== undefined ? patch.expr.trim() : has ? has.expr : "";
  const why = !has || to !== clean ? nameProblem(to, vars.filter((v) => v !== has).map((v) => v.name)) : null;
  if (why) return { ok: false, error: why };
  if (!expr) return { ok: false, error: "A project variable needs a value: a number or an expression." };
  const after: VariableItem[] = vars.filter((v) => v !== has).map((v) => (has && to !== clean && namesIn(v.expr).includes(clean) ? { ...v, expr: renameIn(v.expr, clean, to) } : v));
  const id = has ? has.id : `pvar:${newId()}`;
  after.push({ id, type: "variable", name: to, expr, order: "~", project: true });
  const vv = variableValues(after);
  if (vv.errors.has(id)) return { ok: false, error: `“${expr}” has no value: ${vv.errors.get(id)}` };
  if (!has) {
    const last = byOrder(all.filter(isMine) as (Item & { order?: string })[]).pop();
    return { ok: true, added: true, changes: [addedChange({ id, type: PROJECT_VARIABLE_TYPE, name: to, expr, order: orderBetween(last && typeof last.order === "string" ? last.order : null, null) })] };
  }
  const changes: ItemChange[] = [];
  const props: { path: string[]; value: string }[] = [];
  if (to !== clean) props.push({ path: ["name"], value: to });
  if (expr !== has.expr) props.push({ path: ["expr"], value: expr });
  if (props.length) changes.push({ id, kind: "MODIFIED", typeName: PROJECT_VARIABLE_TYPE, props });
  if (to !== clean) for (const v of vars) if (v !== has && namesIn(v.expr).includes(clean)) changes.push({ id: v.id, kind: "MODIFIED", typeName: PROJECT_VARIABLE_TYPE, props: [{ path: ["expr"], value: renameIn(v.expr, clean, to) }] });
  return { ok: true, added: false, changes };
}

export function deleteProjectVariable(items: Iterable<Item>, name: string): ItemChange[] {
  const clean = name.trim().replace(/^#/, "");
  for (const it of items) if (isMine(it) && it.name === clean) return [removedChange(it)];
  return [];
}

/** The project's variables as an assistant reads them: name, expression, value. */
export function projectVariablesJson(items: Iterable<Item>): { name: string; expr: string; value?: number; error?: string }[] {
  const vars = projectVariablesOf(items), vv = variableValues(vars);
  return vars.map((v) => (vv.values.has(v.name) && !vv.errors.has(v.id) ? { name: v.name, expr: v.expr, value: vv.values.get(v.name)! } : { name: v.name, expr: v.expr, error: vv.errors.get(v.id) || "It has no value." }));
}

// ---------------------------------------------------------------- the page: the project's own document, live

interface ShellLike { getState(): { items: Item[]; live: boolean; version: number }; subscribe(fn: () => void): () => void; commit(changes: ItemChange[]): void }
const shell = (): ShellLike | null => (typeof window !== "undefined" && (window as unknown as { JunctionShell?: ShellLike }).JunctionShell) || null;

/** Whether this page has the project's document at all (false outside the project shell). */
export const projectAvailable = (): boolean => !!shell();
/** The items of the project's own document (empty when the project has none yet). */
export const projectItems = (): Item[] => { const s = shell(); return s ? s.getState().items : []; };
/** Write to the project's document (it is made first when the project has none).  False when it cannot be reached. */
export function commitProject(changes: ItemChange[]): boolean { const s = shell(); if (!s) return false; if (changes.length) s.commit(changes); return true; }

/**
 * Call `fn` whenever the project's variables change (a name, an expression, one added or gone): what rebuilds a
 * part studio that is open, here or in an assembly.  Returns how to stop.  Does nothing where there is no shell.
 */
export function watchProjectVariables(fn: () => void): () => void {
  const s = shell();
  if (!s) return () => {};
  const key = () => JSON.stringify(projectVariablesOf(s.getState().items).map((v) => [v.name, v.expr]));
  let last = key();
  return s.subscribe(() => { const now = key(); if (now !== last) { last = now; fn(); } });
}
