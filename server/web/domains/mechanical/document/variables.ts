// variables.ts — variables of a part studio, and the expressions that use them.
//
// A variable is an item of the `.jpart` (CONTRACT.md "Unknown items": an older reader keeps it):
//
//   { id, type: "variable", name: "width", expr: "40 mm + 2 * wall", order }
//
// Any number field of a feature can hold an expression instead of a number.  The feature's params keep the
// number (so every reader, and the kernel, sees a plain value) and the text it came from, under the reserved
// key `$expr`:
//
//   params: { depth: 12.5, $expr: { depth: "width / 4 + 2.5" } }
//
// Before the features go to the worker, the page evaluates every `$expr` again with the current variables
// (`resolveInputs`), so a model always follows its variables, even when a stored number is stale.  Editing a
// variable also rewrites the stored numbers that depend on it, in the same change, so the file stays true.
//
// A sketch dimension typed as an expression (a constraint's `expr`, sketch/format.ts) follows the variables the
// same way, with one more step: the document stores a sketch solved, so a dimension that gets another value
// means the sketch is solved again (`followVariables`).  That needs the sketch solver, which is started with
// the first sketch that is opened or changed (sketch/solver/load.ts); until it has started a sketch keeps the
// shape it was stored with.  A sketch that cannot be solved with the new values keeps its shape and its values.
//
// Expressions: numbers with optional units (mm, cm, m, in, ft for lengths, all turned into millimetres; deg and
// rad for angles, turned into degrees), + − × ÷ ^ and brackets, variables by name ("width", or "#width" as
// Onshape writes them), the constant pi, and
// sin cos tan (of degrees), asin acos atan atan2 (in degrees), sqrt abs min max floor ceil round.
import { addedChange, byOrder, newId, orderBetween, removedChange, type Item, type ItemChange, type ItemDoc, type JsonObject } from "../../../shared/itemdoc/itemdoc";
import type { FeatureInput } from "../kernel/protocol";
import { tryEvaluate as trySketch } from "../sketch/expr";
import type { SketchConstraint, SketchData } from "../sketch/format";
import { sketchChange } from "../sketch/model";
import { startedSolver, type SketchSolver } from "../sketch/solver/solve";
import { STUDIO_ITEM_ID, isFeature } from "./format";

export const VARIABLE_TYPE = "variable";
/** The params key that holds the expressions a feature's numbers were typed as. */
export const EXPR_KEY = "$expr";

export interface VariableItem extends Item {
  type: "variable"; name: string; expr: string; order: string;
  /** not an item of this document: a variable of the project (document/project-variables.ts), usable in every part studio of it */
  project?: true;
  /** a project variable that a variable of the document itself hides (the document's own wins) */
  shadowed?: true;
  /** not an item of this document: the value of a configuration input, or a variable the configuration gives another value (document/configurations.ts) */
  config?: true;
}

export const isVariable = (i: Item | undefined): i is VariableItem => !!i && i.type === VARIABLE_TYPE && typeof i.name === "string";

/** The variables that are items of the document itself, in order: what its Variables panel edits. */
export function localVariablesOf(doc: ItemDoc): VariableItem[] {
  const out: VariableItem[] = [];
  for (const i of doc.items.values()) if (isVariable(i)) out.push(i);
  return byOrder(out);
}

// ---------------------------------------------------------------- the scope: what an expression of a document may name

/** The item type of a project variable, in the project's own document (project.jproj). */
export const PROJECT_VARIABLE_TYPE = "project-variable";
/** The project's variables among the items of its own document, in order, as variables of a scope (`project: true`). */
export function projectVariablesOf(items: Iterable<Item>): VariableItem[] {
  const mine: (Item & { order?: string })[] = [];
  for (const it of items) if (it.type === PROJECT_VARIABLE_TYPE && typeof it.name === "string" && typeof it.expr === "string") mine.push(it as Item & { order?: string });
  return byOrder(mine).map((it) => ({ id: it.id, type: "variable", name: it.name as string, expr: it.expr as string, order: typeof it.order === "string" ? it.order : "", project: true as const }));
}

const boundProject = new WeakMap<ItemDoc, readonly VariableItem[]>();
/**
 * Say which project variables a document sees, where there is no page to ask (the assistant's host, a test):
 * `projectVariablesOf(the project document's items)`.  It holds for that document object; null takes it back.
 */
export function bindProjectVariables(doc: ItemDoc, vars: readonly VariableItem[] | null): void { if (vars) boundProject.set(doc, vars); else boundProject.delete(doc); }

/** A copy of a document (a plan worked out on the side) sees the project variables its original does. */
export function inheritScope(from: ItemDoc, to: ItemDoc): void { const v = boundProject.get(from); if (v) boundProject.set(to, v); }

interface ShellLike { getState(): { items: Item[] } }
let shellItems: Item[] | null = null, shellVars: VariableItem[] = [];
/** The project variables a document sees: the ones bound to it, else the open project's (window.JunctionShell, platform/doctabs/shell.ts). */
export function projectVariablesFor(doc: ItemDoc | null | undefined): readonly VariableItem[] {
  const bound = doc ? boundProject.get(doc) : undefined;
  if (bound) return bound;
  const shell = typeof window !== "undefined" ? (window as unknown as { JunctionShell?: ShellLike }).JunctionShell : undefined;
  if (!shell) return [];
  const items = shell.getState().items;
  if (items !== shellItems) { shellItems = items; shellVars = items.length ? projectVariablesOf(items) : []; }
  return shellVars;
}

/** How a configuration changes the document's own variables (document/configurations.ts registers itself here). */
let configure: ((doc: ItemDoc, locals: VariableItem[], configuration: unknown) => VariableItem[]) | null = null;
export function setVariableConfigurer(fn: typeof configure): void { configure = fn; }

/**
 * Every variable an expression of the document may name, in order: the project's (`project`; `shadowed` when the
 * document has one of the same name, which wins), then the document's own as the configuration in view leaves
 * them (`config` marks what it adds).  `configuration` is a choice to use in place of the one in view.
 */
export function variablesOf(doc: ItemDoc, o: { configuration?: unknown } = {}): VariableItem[] {
  let locals = localVariablesOf(doc);
  if (configure) locals = configure(doc, locals, o.configuration);
  const project = projectVariablesFor(doc);
  if (!project.length) return locals;
  const names = new Set(locals.map((v) => v.name));
  return [...project.map((v) => (names.has(v.name) ? { ...v, shadowed: true as const } : v)), ...locals];
}

// ---------------------------------------------------------------- expressions

export class ExprError extends Error {}

const UNITS: { [u: string]: number } = { mm: 1, cm: 10, m: 1000, in: 25.4, ft: 304.8, deg: 1, rad: 180 / Math.PI };
const D2R = Math.PI / 180;
const FUNCS: { [f: string]: (...a: number[]) => number } = {
  sin: (x) => Math.sin(x * D2R), cos: (x) => Math.cos(x * D2R), tan: (x) => Math.tan(x * D2R),
  asin: (x) => Math.asin(x) / D2R, acos: (x) => Math.acos(x) / D2R, atan: (x) => Math.atan(x) / D2R, atan2: (y, x) => Math.atan2(y, x) / D2R,
  sqrt: Math.sqrt, abs: Math.abs, min: Math.min, max: Math.max, floor: Math.floor, ceil: Math.ceil, round: Math.round,
};
const CONSTS: { [c: string]: number } = { pi: Math.PI };

type Token = { t: "num"; v: number } | { t: "id"; v: string } | { t: "op"; v: string };

function tokens(text: string): Token[] {
  const out: Token[] = [];
  const re = /\s*(?:(\d+\.?\d*(?:[eE][-+]?\d+)?|\.\d+(?:[eE][-+]?\d+)?)|#?([A-Za-z_][A-Za-z0-9_]*)|(\*\*|[-+*/^(),×÷]))/y;
  let i = 0;
  while (i < text.length) {
    if (/^\s*$/.test(text.slice(i))) break;
    re.lastIndex = i;
    const m = re.exec(text);
    if (!m) throw new ExprError(`I do not understand “${text.slice(i).trim().slice(0, 12)}”.`);
    i = re.lastIndex;
    if (m[1] !== undefined) out.push({ t: "num", v: Number(m[1]) });
    else if (m[2] !== undefined) out.push({ t: "id", v: m[2] });
    else out.push({ t: "op", v: m[3] === "**" ? "^" : m[3] === "×" ? "*" : m[3] === "÷" ? "/" : m[3] });
  }
  return out;
}

/** The variable names an expression mentions (for dependencies and renames). */
export function namesIn(text: string): string[] {
  try { return Array.from(new Set(tokens(text).filter((t) => t.t === "id" && !FUNCS[t.v] && !CONSTS[t.v] && !(t.v in UNITS)).map((t) => t.v as string))); } catch (e) { return []; }
}

/** A value and whether it carries a unit: 0 a plain number, 1 a length (mm) or an angle (degrees). */
export interface Dimensioned { v: number; dim: 0 | 1 }
/** What a name stands for: a number (taken as carrying its unit already), a value with its dimension, or nothing. */
export type Lookup = (name: string) => number | Dimensioned | undefined;

/**
 * Evaluate an expression, keeping track of whether the result carries a unit.  `factor` is what a bare number
 * is worth where it stands for a quantity (25.4 in a length field of a document in inches): a bare number added
 * to a quantity is scaled by it ("2 + 1 mm" in inches is 51.8 mm), and so is a result that carries no unit at
 * all (`valueIn`).  With a factor of 1 this is plain arithmetic in millimetres and degrees.
 */
export function evaluateDim(text: string, lookup: Lookup = () => undefined, factor = 1): Dimensioned {
  const ts = tokens(String(text));
  if (!ts.length) throw new ExprError("The expression is empty.");
  let i = 0;
  const peek = () => ts[i];
  const isOp = (v: string) => { const t = ts[i]; return !!t && t.t === "op" && t.v === v; };
  const expect = (v: string) => { if (!isOp(v)) throw new ExprError(`Expected “${v}”.`); i++; };
  const top = (a: Dimensioned, b: Dimensioned): 0 | 1 => (a.dim || b.dim ? 1 : 0);
  const expr = (): Dimensioned => {
    let a = term();
    while (isOp("+") || isOp("-")) {
      const op = (ts[i++] as { v: string }).v; const b = term();
      // a bare number beside a quantity is in the unit of the place it was typed
      const av = a.dim || !b.dim ? a.v : a.v * factor, bv = b.dim || !a.dim ? b.v : b.v * factor;
      a = { v: op === "+" ? av + bv : av - bv, dim: top(a, b) };
    }
    return a;
  };
  // A unit follows a whole product, so "3/8 in" is three eighths of an inch; when the product already carries a
  // unit, it belongs to the number it stands behind ("10 mm / 2 mm").
  const unitNext = (): number | null => { const u = ts[i]; return u && u.t === "id" && u.v in UNITS && lookup(u.v) === undefined ? UNITS[u.v] : null; };
  const term = (): Dimensioned => {
    let a = unary();
    let f = unitNext();
    if (f !== null && !a.dim) { i++; a = { v: a.v * f, dim: 1 }; }
    while (isOp("*") || isOp("/")) {
      const op = (ts[i++] as { v: string }).v; let b = unary();
      f = unitNext();
      if (f !== null && a.dim && !b.dim) { i++; b = { v: b.v * f, dim: 1 }; f = null; }
      if (op === "/" && b.v === 0) throw new ExprError("The expression divides by zero.");
      a = op === "*" ? { v: a.v * b.v, dim: top(a, b) } : { v: a.v / b.v, dim: a.dim && !b.dim ? 1 : 0 };
      if (f !== null && !a.dim) { i++; a = { v: a.v * f, dim: 1 }; }
    }
    return a;
  };
  const unary = (): Dimensioned => {
    if (isOp("-")) { i++; const a = unary(); return { v: -a.v, dim: a.dim }; }
    if (isOp("+")) { i++; return unary(); }
    return power();
  };
  const power = (): Dimensioned => {
    const b = postfix();
    if (isOp("^")) { i++; return { v: Math.pow(b.v, unary().v), dim: b.dim }; }
    return b;
  };
  const postfix = (): Dimensioned => {
    const t = peek();
    if (!t) throw new ExprError("The expression ends too soon.");
    if (t.t === "num") {
      i++;
      return { v: t.v, dim: 0 };
    }
    if (t.t === "id") {
      i++;
      if (isOp("(")) {
        const f = FUNCS[t.v];
        if (!f) throw new ExprError(`There is no function called “${t.v}”.`);
        i++;
        const args: Dimensioned[] = [];
        if (!isOp(")")) { args.push(expr()); while (isOp(",")) { i++; args.push(expr()); } }
        expect(")");
        return { v: f(...args.map((a) => a.v)), dim: KEEPS_UNIT.has(t.v) && args.some((a) => a.dim) ? 1 : 0 };
      }
      const known = lookup(t.v);
      if (known !== undefined) return typeof known === "number" ? { v: known, dim: 1 } : known;
      if (t.v in CONSTS) return { v: CONSTS[t.v], dim: 0 };
      throw new ExprError(`There is no variable called “${t.v}”.`);
    }
    if (t.v === "(") { i++; const v = expr(); expect(")"); return v; }
    throw new ExprError(`Unexpected “${t.v}”.`);
  };
  const v = expr();
  if (i < ts.length) throw new ExprError(`Unexpected “${(ts[i] as { v: unknown }).v}”.`);
  if (!Number.isFinite(v.v)) throw new ExprError("The expression has no finite value.");
  return v;
}
const KEEPS_UNIT = new Set(["sqrt", "abs", "min", "max", "floor", "ceil", "round"]);

/** Evaluate an expression.  `lookup` gives a variable's value, or undefined when there is none by that name. */
export function evaluate(text: string, lookup: Lookup = () => undefined): number { return evaluateDim(text, lookup, 1).v; }

/**
 * What an expression typed into a field is worth, in millimetres or degrees: a result that carries no unit is
 * in the field's own unit (`factor` of them to the millimetre or degree).
 */
export function valueIn(text: string, lookup: Lookup, factor: number): number {
  const r = evaluateDim(text, lookup, factor);
  return Math.round((r.dim ? r.v : r.v * factor) * 1e9) / 1e9;
}

/** A plain number typed as text, as opposed to an expression. */
export const isPlainNumber = (text: string): boolean => /^\s*[-+]?(\d+\.?\d*|\.\d+)([eE][-+]?\d+)?\s*$/.test(text);

/** A name a variable may have: a letter or _, then letters, digits and _; not a function, unit or constant. */
export function nameProblem(name: string, taken: readonly string[] = []): string | null {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) return "A name starts with a letter and has only letters, digits and _.";
  if (FUNCS[name] || CONSTS[name] || name in UNITS) return `“${name}” is a function, unit or constant.`;
  if (taken.includes(name)) return `There is already a variable called “${name}”.`;
  return null;
}

/** The params key that says which unit the bare numbers of each expression were typed in ("in", "rad"); absent: mm, degrees. */
export const UNIT_KEY = "$unit";
/** How many millimetres (or degrees) one of a unit is; 1 for a unit this does not know. */
export const unitFactor = (unit: unknown): number => (typeof unit === "string" && unit in UNITS ? UNITS[unit] : 1);

/**
 * What a sketch dimension typed as text is worth, in millimetres (or degrees for an angle).  As a number field
 * reads it (document/units.ts `parseField`): a bare number is in the document's unit (`factor` of them to the
 * millimetre or degree), 1' 6" and 45° are read by the sketcher's reader, anything else is an expression with
 * variables.  Throws an ExprError a person can read.
 */
export function dimensionValue(text: string, angle: boolean, lookup: Lookup = () => undefined, factor = 1): number {
  const t = String(text).trim().replace(/(\d),(\d)/g, "$1.$2");
  if (!t) throw new ExprError("Type a value.");
  if (isPlainNumber(t)) return Math.round(Number(t) * factor * 1e9) / 1e9;
  const marks = /["'°]/.test(t);
  const sketch = () => trySketch(t, angle ? "angle" : "length", factor, lookup);
  if (marks) { const r = sketch(); if (r) return r.value; }
  try { return valueIn(t, lookup, factor); }
  catch (e) {
    // thou, mil and the like: units only the sketcher's reader knows
    const r = marks ? null : sketch();
    if (r) return r.value;
    throw e instanceof ExprError ? e : new ExprError(e instanceof Error ? e.message : String(e));
  }
}

const DIMENSIONS = new Set(["distance", "radius", "diameter", "angle"]);
/**
 * A driving dimension typed as an expression that names something (a variable): the ones that are evaluated
 * again.  "3/8 in + 2 mm" names nothing and is worth what it was when it was typed, whatever happens since.
 */
const typedDimension = (c: SketchConstraint | undefined): c is SketchConstraint & { expr: string } => !!c && DIMENSIONS.has(c.type) && c.driving !== false && typeof c.expr === "string" && namesIn(c.expr).length > 0;

/** What a bare number is worth in a document: millimetres to its length unit, degrees to its angle unit. */
export interface Factors { length: number; angle: number }
/** The factors of a part studio document (document/units.ts reads the same two keys of the studio item). */
export function factorsOf(doc: ItemDoc | null | undefined): Factors {
  const s = doc ? (doc.items.get(STUDIO_ITEM_ID) as { units?: unknown; angleUnits?: unknown } | undefined) : undefined;
  return { length: s && s.units !== "deg" && s.units !== "rad" ? unitFactor(s.units) : 1, angle: s && (s.angleUnits === "deg" || s.angleUnits === "rad") ? unitFactor(s.angleUnits) : 1 };
}

/**
 * The sketch with every dimension that was typed as an expression with variables given the value it has now.  The
 * same object when no value changes.  An expression that has no value (a variable that was deleted), or a value
 * a dimension cannot have, keeps the number it had.  The entities are not touched: see `followVariables`.
 */
export function dimensionValues(data: SketchData, lookup: Lookup, factors: Factors = { length: 1, angle: 1 }): SketchData {
  let constraints: SketchData["constraints"] | null = null;
  for (const id of Object.keys(data.constraints || {})) {
    const c = data.constraints[id];
    if (!typedDimension(c)) continue;
    const angle = c.type === "angle";
    let v: number;
    try { v = dimensionValue(c.expr, angle, lookup, angle ? factors.angle : factors.length); } catch (e) { continue; }
    if (!Number.isFinite(v) || v < 0 || (!angle && v === 0 && c.type !== "distance")) continue;
    if (typeof c.value === "number" && Math.abs(v - c.value) <= 1e-9) continue;
    constraints = constraints || { ...data.constraints };
    constraints[id] = { ...c, value: v };
  }
  return constraints ? { ...data, constraints } : data;
}

export interface Followed {
  /** the sketch to use: solved with the new values, or as it was */
  data: SketchData;
  /**
   * "same": no dimension has another value.  "solved": some have, and the sketch was solved with them.
   * "failed": the sketch cannot be solved with them, and is as it was.  "waiting": there is no solver yet.
   */
  state: "same" | "solved" | "failed" | "waiting";
  /** when it failed: the constraints that cannot all hold (may be none) */
  conflicting: string[];
}

/** A sketch brought up to date with the variables: its typed dimensions evaluated again, and solved. */
export function followVariables(data: SketchData, lookup: Lookup, factors: Factors, solver: SketchSolver | null | undefined): Followed {
  const next = dimensionValues(data, lookup, factors);
  if (next === data) return { data, state: "same", conflicting: [] };
  if (!solver) return { data, state: "waiting", conflicting: [] };
  let r;
  try { r = solver.solve(next); } catch (e) { return { data, state: "failed", conflicting: [] }; }
  return r.ok ? { data: r.data, state: "solved", conflicting: [] } : { data, state: "failed", conflicting: r.conflicting };
}

const sketchIn = (params: JsonObject | undefined): SketchData | null => {
  const s = params && (params.sketch as unknown as SketchData | undefined);
  return s && typeof s === "object" && !Array.isArray(s) && s.constraints && typeof s.constraints === "object" && s.entities && typeof s.entities === "object" ? s : null;
};
/** True when a sketch has a dimension that follows variables. */
const hasTyped = (s: SketchData): boolean => Object.keys(s.constraints).some((id) => typedDimension(s.constraints[id]));

/** True when some sketch of the document has a dimension that follows variables (so changing one needs the solver). */
export function sketchesFollow(doc: ItemDoc): boolean {
  for (const item of doc.items.values()) { if (!isFeature(item) || item.featureType !== "sketch") continue; const s = sketchIn(item.params); if (s && hasTyped(s)) return true; }
  return false;
}

export interface VariableValues {
  values: Map<string, number>;
  /** which variables carry a unit (a length or an angle); the others are plain numbers */
  dims: Map<string, 0 | 1>;
  /** variable id → why it has no value */
  errors: Map<string, string>;
}

/** Every variable's value.  A variable may use any other; a cycle is an error on each variable in it. */
export function variableValues(vars: readonly VariableItem[]): VariableValues {
  const errors = new Map<string, string>();
  // one level of the scope: its variables may use each other, and what the level below it (`base`) holds
  const level = (list: readonly VariableItem[], base: { values: Map<string, number>; dims: Map<string, 0 | 1> } | null) => {
    const byName = new Map<string, VariableItem>();
    for (const v of list) { if (byName.has(v.name)) errors.set(v.id, `There is already a variable called “${v.name}”.`); else byName.set(v.name, v); }
    const values = new Map<string, number>();
    const dims = new Map<string, 0 | 1>();
    const visiting = new Set<string>();
    const value = (name: string): Dimensioned | undefined => {
      if (values.has(name)) return { v: values.get(name)!, dim: dims.get(name) || 0 };
      const v = byName.get(name);
      if (!v) return base && base.values.has(name) ? { v: base.values.get(name)!, dim: base.dims.get(name) || 0 } : undefined;
      if (errors.has(v.id)) throw new ExprError(`“${name}” has no value.`);
      if (visiting.has(name)) throw new ExprError(`“${name}” is defined in terms of itself.`);
      visiting.add(name);
      try { const x = evaluateDim(v.expr, value, 1); values.set(name, x.v); dims.set(name, x.dim); return x; }
      catch (e) { errors.set(v.id, e instanceof Error ? e.message : String(e)); throw new ExprError(`“${name}” has no value.`); }
      finally { visiting.delete(name); }
    };
    for (const v of byName.values()) { try { value(v.name); } catch (e) { /* recorded */ } }
    return { values, dims };
  };
  // the project's variables have their values among themselves, whatever a document calls its own
  if (!vars.some((v) => v.project)) return { ...level(vars, null), errors };
  const project = level(vars.filter((v) => v.project), null);
  const own = level(vars.filter((v) => !v.project), project);
  const values = new Map(project.values), dims = new Map(project.dims);
  for (const [k, v] of own.values) values.set(k, v);
  for (const [k, d] of own.dims) dims.set(k, d);
  return { values, dims, errors };
}

/** How a field's expression looks a variable up: its value with its dimension. */
export function lookupOf(vv: { values: ReadonlyMap<string, number>; dims?: ReadonlyMap<string, 0 | 1> }): Lookup {
  return (name) => { const v = vv.values.get(name); return v === undefined ? undefined : { v, dim: vv.dims ? vv.dims.get(name) || 0 : 1 }; };
}

/** The units the expressions of a feature's params were typed in (key → unit). */
export function exprUnitsOf(params: JsonObject | undefined): { [key: string]: string } {
  const e = params && params[UNIT_KEY];
  return e && typeof e === "object" && !Array.isArray(e) ? (e as { [key: string]: string }) : {};
}

/** The expressions stored with a feature's params (key → text). */
export function exprsOf(params: JsonObject | undefined): { [key: string]: string } {
  const e = params && params[EXPR_KEY];
  return e && typeof e === "object" && !Array.isArray(e) ? (e as { [key: string]: string }) : {};
}

export interface ResolveOptions {
  /** the sketch solver; left out: the one that has started, if any (sketches wait for it as they are stored) */
  solver?: SketchSolver | null;
  /** what a bare number in a sketch dimension is worth (`factorsOf` the document) */
  factors?: Factors;
}

/**
 * The features with every expression evaluated again; a feature whose expression fails keeps its stored number.
 * A sketch with dimensions typed as expressions is solved again when one of them has another value.
 */
export function resolveInputs(inputs: FeatureInput[], values: ReadonlyMap<string, number>, dims?: ReadonlyMap<string, 0 | 1>, o: ResolveOptions = {}): FeatureInput[] {
  const lookup = lookupOf({ values, dims });
  const solver = o.solver !== undefined ? o.solver : startedSolver();
  return inputs.map((f) => {
    const ex = exprsOf(f.params);
    const keys = Object.keys(ex);
    const sketch = f.type === "sketch" ? sketchIn(f.params) : null;
    const followed = sketch && hasTyped(sketch) ? followVariables(sketch, lookup, o.factors || { length: 1, angle: 1 }, solver) : null;
    if (!keys.length && !(followed && followed.state === "solved")) return f;
    const params: JsonObject = { ...f.params };
    const units = exprUnitsOf(f.params);
    for (const key of keys) { try { params[key] = units[key] ? valueIn(ex[key], lookup, unitFactor(units[key])) : evaluate(ex[key], lookup); } catch (e) { /* keep the stored number */ } }
    if (followed && followed.state === "solved") params.sketch = followed.data as unknown as JsonObject;
    return { ...f, params };
  });
}

// ---------------------------------------------------------------- edits (changes only; commit them with studio.commit)

/** Changes that add a variable at the end of the list. */
export function addVariable(doc: ItemDoc, name: string, expr: string): { changes: ItemChange[]; variable: VariableItem } {
  const vars = localVariablesOf(doc);
  const variable: VariableItem = { id: newId(), type: "variable", name, expr, order: orderBetween(vars.length ? vars[vars.length - 1].order : null, null) };
  return { changes: [addedChange(variable)], variable };
}

/** A name not taken yet: "v1", "v2", … */
export function freeName(doc: ItemDoc, stem = "v"): string {
  const taken = new Set(localVariablesOf(doc).map((v) => v.name));
  for (let n = 1; ; n++) if (!taken.has(`${stem}${n}`)) return `${stem}${n}`;
}

const renameIn = (text: string, from: string, to: string) => text.replace(new RegExp(`(^|[^A-Za-z0-9_])${from}(?![A-Za-z0-9_])`, "g"), (_m, pre) => `${pre}${to}`);

export interface SetVariableOptions {
  /** the sketch solver; left out: the one that has started, if any */
  solver?: SketchSolver | null;
  /** filled with the sketches that could not follow: the feature's id, and the constraints that cannot all hold */
  failed?: { feature: string; conflicting: string[] }[];
  /** filled with the ids of the sketches that wait for the solver (they are solved at the next rebuild that has one) */
  waiting?: string[];
}

/**
 * Change a variable's name and/or expression.  A rename is carried into every expression that used the old name;
 * either way, the stored numbers of features that depend on the variable are brought up to date, and so are the
 * sketches with a dimension that depends on it: solved with the new value, in the same change.
 */
export function setVariable(doc: ItemDoc, id: string, patch: { name?: string; expr?: string }, o: SetVariableOptions = {}): ItemChange[] {
  const v = doc.items.get(id);
  if (!isVariable(v)) return [];
  const out: ItemChange[] = [];
  const props: { path: string[]; value: string }[] = [];
  const name = patch.name !== undefined ? patch.name.trim() : v.name;
  const expr = patch.expr !== undefined ? patch.expr : v.expr;
  if (name !== v.name) props.push({ path: ["name"], value: name });
  if (expr !== v.expr) props.push({ path: ["expr"], value: expr });
  if (!props.length) return [];
  out.push({ id, kind: "MODIFIED", typeName: VARIABLE_TYPE, props });
  const renamed = name !== v.name;
  // the variables as they will be, with the rename carried into the others' expressions
  // (what is stored follows the default configuration, whichever one is in view: every reader works the rest out)
  const vars = variablesOf(doc, { configuration: {} }).map((x) => {
    if (x.id === id) return { ...x, name, expr };
    if (renamed && !x.project && !x.config && namesIn(x.expr).includes(v.name)) {
      const next = renameIn(x.expr, v.name, name);
      out.push({ id: x.id, kind: "MODIFIED", typeName: VARIABLE_TYPE, props: [{ path: ["expr"], value: next }] });
      return { ...x, expr: next };
    }
    return x;
  });
  const vv = variableValues(vars), lookup = lookupOf(vv);
  const solver = o.solver !== undefined ? o.solver : startedSolver(), factors = factorsOf(doc);
  for (const item of doc.items.values()) {
    if (!isFeature(item)) continue;
    const ex = exprsOf(item.params), units = exprUnitsOf(item.params);
    const fprops: { path: string[]; value?: JsonObject[string]; del?: true }[] = [];
    for (const key of Object.keys(ex)) {
      let text = ex[key];
      if (renamed && namesIn(text).includes(v.name)) { text = renameIn(text, v.name, name); fprops.push({ path: ["params", EXPR_KEY, key], value: text }); }
      try { const n = units[key] ? valueIn(text, lookup, unitFactor(units[key])) : evaluate(text, lookup); if (n !== item.params[key]) fprops.push({ path: ["params", key], value: n }); } catch (e) { /* leave the stored number */ }
    }
    // a sketch: the rename in its dimensions' expressions, their values, and the shape those values give
    const stored = item.featureType === "sketch" ? sketchIn(item.params) : null;
    if (stored && hasTyped(stored)) {
      let next = stored;
      if (renamed) {
        const constraints = { ...stored.constraints };
        for (const cid of Object.keys(constraints)) { const c = constraints[cid]; if (typedDimension(c) && namesIn(c.expr).includes(v.name)) constraints[cid] = { ...c, expr: renameIn(c.expr, v.name, name) }; }
        next = { ...stored, constraints };
      }
      const f = followVariables(next, lookup, factors, solver);
      if (f.state === "failed") o.failed?.push({ feature: item.id, conflicting: f.conflicting });
      if (f.state === "waiting") o.waiting?.push(item.id);
      const change = sketchChange(item.id, stored, f.data);
      if (change && "props" in change) fprops.push(...(change.props as typeof fprops));
    }
    if (fprops.length) out.push({ id: item.id, kind: "MODIFIED", typeName: "feature", props: fprops });
  }
  return out;
}

export function deleteVariable(doc: ItemDoc, id: string): ItemChange[] {
  const v = doc.items.get(id);
  return isVariable(v) ? [removedChange(v)] : [];
}

/** Which features use a variable (by name), for the panel: in a number field, or in a sketch dimension. */
export function usersOf(doc: ItemDoc, name: string): string[] {
  const out: string[] = [];
  for (const item of doc.items.values()) {
    if (!isFeature(item)) continue;
    const sketch = item.featureType === "sketch" ? sketchIn(item.params) : null;
    if (Object.values(exprsOf(item.params)).some((t) => namesIn(t).includes(name))
      || (sketch && Object.keys(sketch.constraints).some((id) => { const c = sketch.constraints[id]; return typedDimension(c) && namesIn(c.expr).includes(name); }))) out.push(item.id);
  }
  return out;
}
