// configurations.ts — configurations of a part studio (and of an assembly): one document, several variants.
//
// A configuration INPUT is an item of the document (CONTRACT.md "Unknown items": an older reader keeps it and
// builds the document as it is stored, which is the model with no configuration applied):
//
//   { id: "cfg:<uuid>", type: "config-input", name: "Size", kind: "list" | "checkbox" | "number", order,
//     options: { "<option id>": { name: "Small", order } },        list: its choices
//     min?, max?, unit?: "mm" | "deg" | "",                        number: its range, and what the number is
//     variable?: "size",                                           the name its value has in expressions
//     default?: <option id> | true | 12,                           what a view or an instance that says nothing gets
//     columns: { "<column id>": { order, target, … } },            what the input drives: the table's columns
//     values: { "<option id>": { "<column id>": <cell> } } }       the table: one row per option, one cell per column
//
// A checkbox has the two rows "true" and "false".  A number has no table: its value is a variable.  Every
// input's value is a variable of the document's scope (document/variables.ts `variablesOf`), under `variable` (or
// its name made into one): a number's value with its unit, a checkbox 1 or 0, a list the place of the chosen
// option (1 is the first).  So any expression, and any `suppressIf` condition, can follow an input directly.
//
// A column says what a row's cell sets (`target`):
//   { target: "param", feature, key }           a parameter of a feature: a number (mm, degrees), an expression
//                                               string for a number parameter, or any other value the parameter takes
//   { target: "dimension", feature, constraint } a driving dimension of a sketch: a number or an expression
//   { target: "variable", variable }            a variable of the document (its id): the expression it has
//   { target: "suppress", feature }             true: the feature is not built; false: it is
// and, in an assembly (assembly/document/format.ts applies them):
//   { target: "suppress", instance } · { target: "configuration", instance } (the cell is that instance's choice)
//   · { target: "mate", mate, key } (a number of a mate)
// A cell that is absent leaves the document's own value.  Each cell, each option's name and each column is its
// own path, so two people filling in different cells both win (CONTRACT.md "Changes").
//
// A CHOICE is `{ <input id>: <option id> | boolean | number }`.  It is not in the document: a part studio's page
// keeps one per person (`setViewConfiguration`), an assembly instance stores the one it uses
// (`source.configuration`), an assistant's call names one.  `studioInputs` (document/inputs.ts) applies it:
// `configuredFeatures` to the features and, through `variablesOf`, `configuredVariables` to the variables.
import { addedChange, byOrder, newId, orderBetween, removedChange, type Item, type ItemChange, type ItemDoc, type Json, type JsonObject } from "../../../shared/itemdoc/itemdoc";
import type { SketchData } from "../sketch/format";
import type { FeatureItem } from "./format";
import { EXPR_KEY, UNIT_KEY, nameProblem, setVariableConfigurer, type VariableItem } from "./variables";

export const CONFIG_INPUT_TYPE = "config-input";
export type ConfigKind = "list" | "checkbox" | "number";
export type ConfigTarget =
  | { target: "param"; feature: string; key: string }
  | { target: "dimension"; feature: string; constraint: string }
  | { target: "variable"; variable: string }
  | { target: "suppress"; feature?: string; instance?: string }
  | { target: "configuration"; instance: string }
  | { target: "mate"; mate: string; key: string };
export type ConfigColumn = ConfigTarget & { order?: string };

export interface ConfigInput extends Item {
  type: "config-input"; name: string; kind: ConfigKind; order: string;
  options?: { [id: string]: { name: string; order?: string } };
  min?: number; max?: number; unit?: string; variable?: string;
  default?: string | boolean | number;
  columns?: { [id: string]: ConfigColumn & JsonObject };
  values?: { [option: string]: { [column: string]: Json } };
}
/** What is chosen for each input, by input id: a list's option id, a checkbox's state, a number. */
export type ConfigChoice = { [input: string]: string | boolean | number };

const isInput = (i: Item | undefined): i is ConfigInput => !!i && i.type === CONFIG_INPUT_TYPE && typeof i.name === "string" && (i.kind === "list" || i.kind === "checkbox" || i.kind === "number");
const isObj = (v: unknown): v is JsonObject => typeof v === "object" && v !== null && !Array.isArray(v);

/** The configuration inputs of a document, in order.  None: the document has no configurations. */
export function configInputsOf(doc: ItemDoc): ConfigInput[] {
  const out: ConfigInput[] = [];
  for (const i of doc.items.values()) if (isInput(i)) out.push(i);
  return byOrder(out);
}
export const hasConfigurations = (doc: ItemDoc): boolean => { for (const i of doc.items.values()) if (i.type === CONFIG_INPUT_TYPE) return true; return false; };

/** The rows of an input's table, in order: a list's options, a checkbox's two states; none for a number. */
export function optionsOf(input: ConfigInput): { id: string; name: string }[] {
  if (input.kind === "checkbox") return [{ id: "false", name: "Off" }, { id: "true", name: "On" }];
  if (input.kind !== "list" || !isObj(input.options)) return [];
  const rows = Object.keys(input.options).filter((id) => isObj(input.options![id])).map((id) => ({ id, name: String(input.options![id].name ?? id), order: typeof input.options![id].order === "string" ? (input.options![id].order as string) : "" }));
  return byOrder(rows).map((r) => ({ id: r.id, name: r.name }));
}
/** The columns of an input's table, in order. */
export function columnsOf(input: ConfigInput): (ConfigColumn & { id: string })[] {
  if (!isObj(input.columns)) return [];
  const rows = Object.keys(input.columns).filter((id) => isObj(input.columns![id]) && typeof input.columns![id].target === "string").map((id) => ({ ...(input.columns![id] as ConfigColumn), id, order: typeof input.columns![id].order === "string" ? (input.columns![id].order as string) : "" }));
  return byOrder(rows);
}

/** The name an input's value has in expressions: `variable`, or its name with what a variable cannot hold taken out. */
export function variableNameOf(input: ConfigInput): string {
  if (typeof input.variable === "string" && !nameProblem(input.variable)) return input.variable;
  const n = input.name.trim().replace(/[^A-Za-z0-9_]+/g, "_").replace(/^(\d)/, "_$1");
  return n && !nameProblem(n) ? n : `cfg_${ident(input.id)}`;
}
const ident = (id: string): string => id.replace(/[^A-Za-z0-9]+/g, "_");
/** The name of the variable a configured sketch dimension is given (a dimension follows variables: document/variables.ts). */
const dimensionVariable = (column: string): string => `cfg_${ident(column)}`;

/** What an input has when nothing is chosen: its `default` if that is still valid, else the first option, off, or the least number. */
export function defaultOf(input: ConfigInput): string | boolean | number {
  if (input.kind === "checkbox") return input.default === true;
  if (input.kind === "number") return clamp(input, typeof input.default === "number" ? input.default : typeof input.min === "number" ? input.min : 0);
  const options = optionsOf(input);
  return typeof input.default === "string" && options.some((o) => o.id === input.default) ? input.default : options.length ? options[0].id : "";
}
const clamp = (input: ConfigInput, v: number): number => Math.min(typeof input.max === "number" ? input.max : Infinity, Math.max(typeof input.min === "number" ? input.min : -Infinity, v));

/** A choice made whole: every input of the document has a valid value (what is missing or no longer valid is the default). */
export function resolveChoice(doc: ItemDoc, choice: unknown): ConfigChoice {
  const c = isObj(choice) ? choice : {}, out: ConfigChoice = {};
  for (const input of configInputsOf(doc)) {
    const v = c[input.id];
    if (input.kind === "checkbox") out[input.id] = typeof v === "boolean" ? v : defaultOf(input);
    else if (input.kind === "number") out[input.id] = typeof v === "number" && Number.isFinite(v) ? clamp(input, v) : defaultOf(input);
    else out[input.id] = typeof v === "string" && optionsOf(input).some((o) => o.id === v) ? v : defaultOf(input);
  }
  return out;
}

/**
 * A choice in the fewest words: only what differs from the defaults, inputs in id order.  Two choices that build
 * the same model have the same key; the default configuration's is "".  What caches, hashes and the bill of
 * materials tell configurations apart by.
 */
export function choiceKey(doc: ItemDoc, choice: unknown): string {
  const full = resolveChoice(doc, choice), parts: string[] = [];
  for (const input of configInputsOf(doc)) if (full[input.id] !== defaultOf(input)) parts.push(`${input.id}=${String(full[input.id])}`);
  return parts.sort().join("&");
}
/** The choice with the defaults left out (what an instance stores); null when it is the default configuration. */
export function minimalChoice(doc: ItemDoc, choice: unknown): ConfigChoice | null {
  const full = resolveChoice(doc, choice), out: ConfigChoice = {};
  for (const input of configInputsOf(doc)) if (full[input.id] !== defaultOf(input)) out[input.id] = full[input.id];
  return Object.keys(out).length ? out : null;
}

/** A choice as a person reads it: "Large, Ribs, Length 120" (empty for a document with no inputs). */
export function choiceLabel(doc: ItemDoc, choice: unknown): string {
  const full = resolveChoice(doc, choice), parts: string[] = [];
  for (const input of configInputsOf(doc)) {
    const v = full[input.id];
    if (input.kind === "list") { const o = optionsOf(input).find((x) => x.id === v); if (o) parts.push(o.name); }
    else if (input.kind === "checkbox") { if (v === true) parts.push(input.name); }
    else parts.push(`${input.name} ${v}`);
  }
  return parts.join(", ");
}

/**
 * A choice given in words, as an assistant or a link gives it: "Size=Large, Ribs=true, Length=120", or an object
 * by input name or id.  An option is named by its name or id.  `errors` says what was not understood, with what
 * there is to choose from.
 */
export function parseChoice(doc: ItemDoc, spec: unknown): { choice: ConfigChoice; errors: string[] } {
  const inputs = configInputsOf(doc), choice: ConfigChoice = {}, errors: string[] = [];
  let pairs: [string, unknown][] = [];
  if (typeof spec === "string") pairs = spec.split(/[,;&]/).map((p) => p.trim()).filter(Boolean).map((p) => { const at = p.search(/[=:]/); return at < 0 ? [p, true] : [p.slice(0, at).trim(), p.slice(at + 1).trim()]; });
  else if (isObj(spec)) pairs = Object.entries(spec);
  else if (spec !== undefined && spec !== null) errors.push("A configuration is a string like \"Size=Large, Ribs=true\" or an object by input name.");
  const said = () => (inputs.length ? `The inputs are: ${inputs.map((i) => (i.kind === "list" ? `${i.name} (${optionsOf(i).map((o) => o.name).join(" | ")})` : i.kind === "checkbox" ? `${i.name} (true | false)` : `${i.name} (number${typeof i.min === "number" ? ` from ${i.min}` : ""}${typeof i.max === "number" ? ` to ${i.max}` : ""})`)).join(", ")}.` : "This document has no configuration inputs.");
  for (const [k, raw] of pairs) {
    const q = k.toLowerCase();
    let input = inputs.find((i) => i.id === k || i.name.toLowerCase() === q || variableNameOf(i).toLowerCase() === q);
    let v: unknown = raw;
    // a bare word names an option of some list ("Large") or a checkbox ("Ribs")
    if (!input && raw === true) { input = inputs.find((i) => i.kind === "list" && optionsOf(i).some((o) => o.name.toLowerCase() === q)); if (input) v = k; }
    if (!input) { errors.push(`There is no configuration input "${k}". ${said()}`); continue; }
    if (input.kind === "checkbox") {
      const t = typeof v === "string" ? v.toLowerCase() : v;
      if (t === true || t === "true" || t === "on" || t === "yes" || t === "1" || t === 1) choice[input.id] = true;
      else if (t === false || t === "false" || t === "off" || t === "no" || t === "0" || t === 0) choice[input.id] = false;
      else errors.push(`"${input.name}" is a checkbox: true or false.`);
    } else if (input.kind === "number") {
      const n = typeof v === "number" ? v : typeof v === "string" && v.trim() !== "" ? Number(v) : NaN;
      if (!Number.isFinite(n)) errors.push(`"${input.name}" takes a number.`);
      else if (clamp(input, n) !== n) errors.push(`"${input.name}" goes from ${input.min ?? "-∞"} to ${input.max ?? "∞"}.`);
      else choice[input.id] = n;
    } else {
      const t = String(v).toLowerCase(), o = optionsOf(input).find((x) => x.id === v || x.name.toLowerCase() === t);
      if (o) choice[input.id] = o.id; else errors.push(`"${input.name}" has no option "${String(v)}". Its options are: ${optionsOf(input).map((x) => x.name).join(", ") || "(none)"}.`);
    }
  }
  return { choice, errors };
}

// ---------------------------------------------------------------- the choice in view

const inView = new WeakMap<ItemDoc, ConfigChoice>();
/** The configuration a document is looked at in here: per page and person, never stored in the document.  null: the defaults. */
export function setViewConfiguration(doc: ItemDoc, choice: ConfigChoice | null): void { if (choice) inView.set(doc, choice); else inView.delete(doc); }
export const viewConfigurationOf = (doc: ItemDoc): ConfigChoice | null => inView.get(doc) || null;

// ---------------------------------------------------------------- applying a choice

/** The cells of the rows a choice selects, with their columns, in input order (a later input wins where two set the same thing). */
function chosenCells(doc: ItemDoc, choice: unknown): { column: ConfigColumn & { id: string }; value: Json }[] {
  const full = resolveChoice(doc, choice), out: { column: ConfigColumn & { id: string }; value: Json }[] = [];
  for (const input of configInputsOf(doc)) {
    if (input.kind === "number") continue;
    const row = isObj(input.values) ? input.values[String(full[input.id])] : undefined;
    if (!isObj(row)) continue;
    for (const column of columnsOf(input)) { const value = row[column.id]; if (value !== undefined && value !== null) out.push({ column, value }); }
  }
  return out;
}
/** The cells a choice selects whose column has one of these targets: what an assembly applies (assembly/document/format.ts). */
export function chosenValues(doc: ItemDoc, choice: unknown): { column: ConfigColumn & { id: string }; value: Json }[] { return chosenCells(doc, choice === undefined ? viewConfigurationOf(doc) : choice); }

/**
 * The document's own variables as a configuration leaves them: a variable a chosen row gives another expression
 * has it, and every input's value (and every configured sketch dimension) is a variable after them.  A
 * variable of the document with the name of an input's variable is hidden by it.
 */
export function configuredVariables(doc: ItemDoc, locals: VariableItem[], choice?: unknown): VariableItem[] {
  if (!hasConfigurations(doc)) return locals;
  const use = choice === undefined ? viewConfigurationOf(doc) : choice;
  const full = resolveChoice(doc, use), added: VariableItem[] = [];
  let out = locals;
  for (const { column, value } of chosenCells(doc, use)) {
    if (column.target === "variable") out = out.map((v) => (v.id === column.variable ? { ...v, expr: String(value), config: true as const } : v));
    else if (column.target === "dimension" && (typeof value === "number" || typeof value === "string")) added.push({ id: `cfgdim:${column.id}`, type: "variable", name: dimensionVariable(column.id), expr: String(value), order: "~", config: true });
  }
  for (const input of configInputsOf(doc)) {
    const v = full[input.id], name = variableNameOf(input);
    const expr = input.kind === "number" ? `${v}${input.unit === "mm" || input.unit === "deg" ? ` ${input.unit}` : ""}` : input.kind === "checkbox" ? (v ? "1" : "0") : String(optionsOf(input).findIndex((o) => o.id === v) + 1);
    added.push({ id: `cfgvar:${input.id}`, type: "variable", name, expr, order: "~", config: true });
  }
  const names = new Set(added.map((v) => v.name));
  return [...out.filter((v) => !names.has(v.name)), ...added];
}
setVariableConfigurer(configuredVariables);

/** The features as a configuration leaves them: parameters, sketch dimensions and suppression set by the chosen rows. */
export function configuredFeatures(doc: ItemDoc, features: FeatureItem[], choice?: unknown): FeatureItem[] {
  if (!hasConfigurations(doc)) return features;
  const cells = chosenCells(doc, choice === undefined ? viewConfigurationOf(doc) : choice).filter((c) => "feature" in c.column && typeof c.column.feature === "string");
  if (!cells.length) return features;
  const by = new Map<string, typeof cells>();
  for (const c of cells) { const id = (c.column as { feature: string }).feature; by.set(id, [...(by.get(id) || []), c]); }
  return features.map((f) => {
    const mine = by.get(f.id);
    if (!mine) return f;
    let next: FeatureItem = f, params: JsonObject | null = null;
    const edit = (): JsonObject => (params = params || { ...f.params });
    for (const { column, value } of mine) {
      if (column.target === "suppress") { next = { ...next }; if (value === true) next.suppressed = true; else delete next.suppressed; }
      else if (column.target === "param") {
        const p = edit(), exprs: JsonObject = { ...(isObj(p[EXPR_KEY]) ? (p[EXPR_KEY] as JsonObject) : {}) }, units: JsonObject = { ...(isObj(p[UNIT_KEY]) ? (p[UNIT_KEY] as JsonObject) : {}) };
        delete exprs[column.key]; delete units[column.key];
        // a number parameter given as text is an expression: evaluated with the variables like one typed in the dialog
        if (typeof value === "string" && typeof f.params[column.key] === "number") exprs[column.key] = value; else p[column.key] = value;
        p[EXPR_KEY] = exprs; p[UNIT_KEY] = units;
      } else if (column.target === "dimension") {
        const sketch = edit().sketch as unknown as SketchData | undefined, c = sketch && sketch.constraints ? sketch.constraints[column.constraint] : undefined;
        // the dimension follows a variable that holds the cell's value, so the sketch is solved with it (document/variables.ts)
        if (sketch && c) edit().sketch = { ...sketch, constraints: { ...sketch.constraints, [column.constraint]: { ...c, expr: dimensionVariable(column.id) } } } as unknown as JsonObject;
      }
    }
    return params ? { ...next, params } : next;
  });
}

// ---------------------------------------------------------------- edits (changes only; commit them like any edit)

export type ConfigEdit = { ok: true; changes: ItemChange[]; id: string } | { ok: false; error: string };
const fail = (error: string): ConfigEdit => ({ ok: false, error });
const shortId = (): string => newId().replace(/-/g, "").slice(0, 10);
const lastOrder = (rows: { order?: unknown }[]): string | null => { const o = rows.map((r) => (typeof r.order === "string" ? r.order : "")).sort(); return o.length ? o[o.length - 1] : null; };

/** A new input, at the end.  A list starts with the options named (at least one: "Default"). */
export function addConfigInput(doc: ItemDoc, o: { name: string; kind: ConfigKind; options?: string[]; min?: number; max?: number; unit?: string; default?: string | boolean | number; variable?: string }): ConfigEdit {
  const name = (o.name || "").trim(), inputs = configInputsOf(doc);
  if (!name) return fail("A configuration input needs a name.");
  if (inputs.some((i) => i.name.toLowerCase() === name.toLowerCase())) return fail(`There is already a configuration input called "${name}".`);
  if (o.variable !== undefined) { const why = nameProblem(o.variable); if (why) return fail(why); }
  const item: ConfigInput = { id: `cfg:${shortId()}`, type: "config-input", name, kind: o.kind, order: orderBetween(lastOrder(inputs), null), ...(o.variable ? { variable: o.variable } : {}) };
  if (o.kind === "list") {
    const names = (o.options && o.options.length ? o.options : ["Default"]).map((n) => String(n).trim()).filter(Boolean);
    if (new Set(names.map((n) => n.toLowerCase())).size !== names.length) return fail("Two options have the same name.");
    item.options = {}; let order: string | null = null;
    for (const n of names) { order = orderBetween(order, null); item.options[shortId()] = { name: n, order }; }
    const def = typeof o.default === "string" ? optionsOf(item).find((x) => x.name.toLowerCase() === String(o.default).toLowerCase() || x.id === o.default) : undefined;
    if (o.default !== undefined && !def) return fail(`"${String(o.default)}" is not one of the options.`);
    if (def) item.default = def.id;
    item.columns = {}; item.values = {};
  } else if (o.kind === "checkbox") {
    if (o.default === true) item.default = true;
    item.columns = {}; item.values = {};
  } else {
    if (typeof o.min === "number") item.min = o.min;
    if (typeof o.max === "number") item.max = o.max;
    if (typeof item.min === "number" && typeof item.max === "number" && item.min > item.max) return fail("The least value is more than the greatest.");
    item.unit = o.unit === "deg" || o.unit === "" ? o.unit : "mm";
    if (typeof o.default === "number") item.default = clamp(item, o.default);
  }
  return { ok: true, changes: [addedChange(item)], id: item.id };
}

/** Change an input's name, default, range or variable name. */
export function setConfigInput(doc: ItemDoc, id: string, patch: { name?: string; default?: string | boolean | number | null; min?: number | null; max?: number | null; unit?: string; variable?: string | null }): ConfigEdit {
  const input = doc.items.get(id);
  if (!isInput(input)) return fail("That configuration input no longer exists.");
  const props: { path: string[]; value?: Json; del?: true }[] = [];
  const set = (key: string, v: Json | null | undefined) => { if (v === undefined) return; if (v === null) { if (input[key] !== undefined) props.push({ path: [key], del: true }); } else if (input[key] !== v) props.push({ path: [key], value: v }); };
  if (patch.name !== undefined) { const n = patch.name.trim(); if (!n) return fail("A configuration input needs a name."); if (configInputsOf(doc).some((i) => i.id !== id && i.name.toLowerCase() === n.toLowerCase())) return fail(`There is already a configuration input called "${n}".`); set("name", n); }
  if (patch.variable) { const why = nameProblem(patch.variable); if (why) return fail(why); }
  set("variable", patch.variable); set("min", patch.min); set("max", patch.max);
  if (patch.unit !== undefined) set("unit", patch.unit === "deg" || patch.unit === "" ? patch.unit : "mm");
  if (patch.default !== undefined) {
    let d: Json | null = patch.default;
    if (d !== null && input.kind === "list") { const o = optionsOf(input).find((x) => x.id === d || x.name.toLowerCase() === String(d).toLowerCase()); if (!o) return fail(`"${String(d)}" is not one of the options of "${input.name}".`); d = o.id; }
    if (d !== null && input.kind === "checkbox" && typeof d !== "boolean") return fail(`"${input.name}" is a checkbox: its default is true or false.`);
    if (d !== null && input.kind === "number" && typeof d !== "number") return fail(`"${input.name}" takes a number.`);
    set("default", d);
  }
  return { ok: true, changes: props.length ? [{ id, kind: "MODIFIED", typeName: CONFIG_INPUT_TYPE, props }] : [], id };
}

export function deleteConfigInput(doc: ItemDoc, id: string): ItemChange[] { const input = doc.items.get(id); return isInput(input) ? [removedChange(input)] : []; }

/** Add an option (a row) to a list input, or rename one; `option` is an option's id or name. */
export function setConfigOption(doc: ItemDoc, inputId: string, o: { option?: string; name: string }): ConfigEdit {
  const input = doc.items.get(inputId);
  if (!isInput(input) || input.kind !== "list") return fail("Only a list input has options.");
  const name = (o.name || "").trim(), options = optionsOf(input);
  if (!name) return fail("An option needs a name.");
  const has = o.option !== undefined ? options.find((x) => x.id === o.option || x.name.toLowerCase() === String(o.option).toLowerCase()) : undefined;
  if (o.option !== undefined && !has) return fail(`"${input.name}" has no option "${o.option}".`);
  if (options.some((x) => x !== has && x.name.toLowerCase() === name.toLowerCase())) return fail(`"${input.name}" already has an option "${name}".`);
  if (has) return { ok: true, id: has.id, changes: has.name === name ? [] : [{ id: inputId, kind: "MODIFIED", typeName: CONFIG_INPUT_TYPE, props: [{ path: ["options", has.id, "name"], value: name }] }] };
  const id = shortId(), order = orderBetween(lastOrder(Object.values(input.options || {})), null);
  return { ok: true, id, changes: [{ id: inputId, kind: "MODIFIED", typeName: CONFIG_INPUT_TYPE, props: [{ path: ["options", id], value: { name, order } }] }] };
}
/** Remove an option and its row.  The last one stays. */
export function deleteConfigOption(doc: ItemDoc, inputId: string, option: string): ConfigEdit {
  const input = doc.items.get(inputId);
  if (!isInput(input) || input.kind !== "list") return fail("Only a list input has options.");
  const options = optionsOf(input), has = options.find((x) => x.id === option || x.name.toLowerCase() === option.toLowerCase());
  if (!has) return fail(`"${input.name}" has no option "${option}".`);
  if (options.length < 2) return fail("A list keeps at least one option.");
  const props: { path: string[]; del: true }[] = [{ path: ["options", has.id], del: true }];
  if (isObj(input.values) && input.values[has.id] !== undefined) props.push({ path: ["values", has.id], del: true });
  if (input.default === has.id) props.push({ path: ["default"], del: true });
  return { ok: true, id: has.id, changes: [{ id: inputId, kind: "MODIFIED", typeName: CONFIG_INPUT_TYPE, props }] };
}

const sameTarget = (a: ConfigTarget, b: ConfigTarget): boolean => {
  const x = a as unknown as { [k: string]: unknown }, y = b as unknown as { [k: string]: unknown };
  return ["target", "feature", "key", "constraint", "variable", "instance", "mate"].every((k) => x[k] === y[k]);
};
/** The column of an input's table that drives `target`, made when there is none yet. */
export function configColumn(doc: ItemDoc, inputId: string, target: ConfigTarget): ConfigEdit {
  const input = doc.items.get(inputId);
  if (!isInput(input)) return fail("That configuration input no longer exists.");
  if (input.kind === "number") return fail(`"${input.name}" is a number: it has no table. Use its variable, ${variableNameOf(input)}, in an expression.`);
  const columns = columnsOf(input), has = columns.find((c) => sameTarget(c, target));
  if (has) return { ok: true, id: has.id, changes: [] };
  const id = shortId();
  return { ok: true, id, changes: [{ id: inputId, kind: "MODIFIED", typeName: CONFIG_INPUT_TYPE, props: [{ path: ["columns", id], value: { ...(target as unknown as JsonObject), order: orderBetween(lastOrder(columns), null) } }] }] };
}
/** Remove a column and its cells. */
export function deleteConfigColumn(doc: ItemDoc, inputId: string, column: string): ItemChange[] {
  const input = doc.items.get(inputId);
  if (!isInput(input) || !isObj(input.columns) || input.columns[column] === undefined) return [];
  const props: { path: string[]; del: true }[] = [{ path: ["columns", column], del: true }];
  for (const row of Object.keys(isObj(input.values) ? input.values : {})) if (isObj(input.values![row]) && input.values![row][column] !== undefined) props.push({ path: ["values", row, column], del: true });
  return [{ id: inputId, kind: "MODIFIED", typeName: CONFIG_INPUT_TYPE, props }];
}
/** Set one cell of an input's table (`undefined` or null: empty it, so the document's own value shows through). */
export function setConfigCell(doc: ItemDoc, inputId: string, option: string, column: string, value: Json | undefined): ItemChange[] {
  const input = doc.items.get(inputId);
  if (!isInput(input)) return [];
  const row = isObj(input.values) && isObj(input.values[option]) ? input.values[option] : null;
  if (value === undefined || value === null) return row && row[column] !== undefined ? [{ id: inputId, kind: "MODIFIED", typeName: CONFIG_INPUT_TYPE, props: [{ path: ["values", option, column], del: true }] }] : [];
  if (row && JSON.stringify(row[column]) === JSON.stringify(value)) return [];
  // the first cell of a row (or of the table) makes the map it lies in: one path, the cell's own
  return [{ id: inputId, kind: "MODIFIED", typeName: CONFIG_INPUT_TYPE, props: [!isObj(input.values) ? { path: ["values"], value: { [option]: { [column]: value } } } : !row ? { path: ["values", option], value: { [column]: value } } : { path: ["values", option, column], value }] }];
}

/** The inputs and their tables as an assistant reads them; `label` names a column's target. */
export function configurationsJson(doc: ItemDoc, label: (c: ConfigColumn) => string = (c) => JSON.stringify(c)): JsonObject[] {
  return configInputsOf(doc).map((input) => {
    const out: JsonObject = { name: input.name, kind: input.kind, variable: variableNameOf(input) };
    if (input.kind === "number") { if (typeof input.min === "number") out.min = input.min; if (typeof input.max === "number") out.max = input.max; if (input.unit) out.unit = input.unit; out.default = defaultOf(input); return out; }
    const options = optionsOf(input), columns = columnsOf(input), def = defaultOf(input);
    out.default = input.kind === "list" ? options.find((o) => o.id === def)?.name ?? "" : def;
    out.drives = columns.map(label);
    const rows: JsonObject = {};
    for (const o of options) {
      const row = isObj(input.values) && isObj(input.values[o.id]) ? input.values[o.id] : {}, cells: JsonObject = {};
      for (const c of columns) if (row[c.id] !== undefined && row[c.id] !== null) cells[label(c)] = row[c.id];
      rows[input.kind === "checkbox" ? o.id : o.name] = cells;
    }
    out.rows = rows;
    return out;
  });
}
