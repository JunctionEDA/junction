// configure.ts — the assistant's `configure` edit: a configuration input of a part studio (mcp/model.ts) or of an
// assembly (assembly/mcp/more.ts), its options, and what each option sets.  Both documents keep them the same way
// (document/configurations.ts); what a cell can drive is the document's own, so the caller answers that.
//
//   { op: "configure", input, kind?, options?, default?, min?, max?, unit?, rename?, set?, remove_option?, delete? }
import { applyChanges, type ItemChange, type ItemDoc, type Json, type JsonObject } from "../../../shared/itemdoc/itemdoc";
import * as cfg from "../document/configurations";

export interface ConfigureEnv {
  /** what a key of `set` drives, or why it drives nothing */
  target(key: string): cfg.ConfigTarget | string;
  /** a cell as it is stored (null: emptied), or what is wrong with it */
  cell(target: cfg.ConfigTarget, value: Json): { value: Json } | string;
  /** whether an input can be a number (its value is a variable: a document without variables has no use for one) */
  numbers: boolean;
}
export type ConfigurePlan = { ok: true; changes: ItemChange[]; done: string; drives: cfg.ConfigTarget[] } | { ok: false; error: string };

const isObject = (v: unknown): v is JsonObject => typeof v === "object" && v !== null && !Array.isArray(v);
const num = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

export function planConfigure(start: ItemDoc, e: JsonObject, env: ConfigureEnv): ConfigurePlan {
  const no = (error: string): ConfigurePlan => ({ ok: false, error });
  if (typeof e.input !== "string" || !e.input.trim()) return no("input is required: the configuration input's name");
  const work: ItemDoc = { ...start, head: { ...start.head }, items: new Map(start.items) }, changes: ItemChange[] = [], drives: cfg.ConfigTarget[] = [];
  const take = (cs: ItemChange[]): void => { applyChanges(work, cs); changes.push(...cs); };
  let wrong = "";
  const run = (r: cfg.ConfigEdit): boolean => { if (!r.ok) { wrong = r.error; return false; } take(r.changes); return true; };
  const q = e.input.trim().toLowerCase();
  const inputOf = () => cfg.configInputsOf(work).find((i) => i.id === e.input || i.name.toLowerCase() === q);
  let input = inputOf();
  if (e.delete === true) {
    if (!input) return no(`there is no configuration input "${e.input}"`);
    take(cfg.deleteConfigInput(work, input.id));
    return { ok: true, changes, drives, done: `deleted configuration input "${input.name}"` };
  }
  const kinds = env.numbers ? "list, checkbox or number" : "list or checkbox";
  const said: string[] = [];
  if (!input) {
    const kind = e.kind === "checkbox" || (e.kind === "number" && env.numbers) || e.kind === "list" ? e.kind : e.kind === undefined ? "list" : null;
    if (!kind) return no(`kind is ${kinds}`);
    if (!run(cfg.addConfigInput(work, { name: e.input.trim(), kind: kind as cfg.ConfigKind, options: Array.isArray(e.options) ? e.options.map(String) : undefined, min: num(e.min) ? e.min : undefined, max: num(e.max) ? e.max : undefined, unit: typeof e.unit === "string" ? e.unit : undefined, default: e.default as never, variable: typeof e.variable === "string" ? e.variable : undefined }))) return no(wrong);
    input = inputOf()!; said.push(`added (${kind})`);
  } else {
    if (e.kind !== undefined && e.kind !== input.kind) return no(`"${input.name}" is a ${input.kind}; an input's kind cannot be changed. Delete it and add another`);
    for (const o of Array.isArray(e.options) ? e.options.map(String) : []) if (!cfg.optionsOf(input).some((x) => x.name.toLowerCase() === o.trim().toLowerCase())) { if (!run(cfg.setConfigOption(work, input.id, { name: o }))) return no(wrong); input = inputOf()!; said.push(`option "${o}"`); }
    const patch: Parameters<typeof cfg.setConfigInput>[2] = {};
    if (typeof e.rename === "string") patch.name = e.rename;
    if (e.default !== undefined) patch.default = e.default as never;
    if (e.min !== undefined) patch.min = num(e.min) ? e.min : null;
    if (e.max !== undefined) patch.max = num(e.max) ? e.max : null;
    if (typeof e.unit === "string") patch.unit = e.unit;
    if (typeof e.variable === "string") patch.variable = e.variable;
    if (Object.keys(patch).length) { const r = cfg.setConfigInput(work, input.id, patch); if (!run(r)) return no(wrong); if (r.ok && r.changes.length) said.push("changed"); }
  }
  const id = input.id, now = () => cfg.configInputsOf(work).find((i) => i.id === id)!;
  input = now();
  if (typeof e.remove_option === "string") { if (!run(cfg.deleteConfigOption(work, id, e.remove_option))) return no(wrong); said.push(`removed option "${e.remove_option}"`); input = now(); }
  if (e.set !== undefined) {
    if (!isObject(e.set)) return no("set is { <option>: { <target>: <value> } }");
    let cells = 0;
    for (const [name, row] of Object.entries(e.set)) {
      const t = name.trim().toLowerCase(), check = input.kind === "checkbox";
      const option = cfg.optionsOf(input).find((x) => x.id === name || x.name.toLowerCase() === t || (check && ((x.id === "true" && (t === "on" || t === "yes")) || (x.id === "false" && (t === "off" || t === "no")))));
      if (!option) return no(`"${input.name}" has no ${check ? "state" : "option"} "${name}". It has: ${cfg.optionsOf(input).map((x) => (check ? x.id : x.name)).join(", ") || "(none: it is a number, use its variable)"}`);
      if (!isObject(row)) return no(`set.${name} is { <target>: <value> }`);
      for (const [key, value] of Object.entries(row)) {
        const target = env.target(key);
        if (typeof target === "string") return no(`${key}: ${target}`);
        const cell = value === null || value === undefined ? { value: null } : env.cell(target, value);
        if (typeof cell === "string") return no(`${key}: ${cell}`);
        const col = cfg.configColumn(work, id, target);
        if (!run(col) || !col.ok) return no(wrong);
        take(cfg.setConfigCell(work, id, option.id, col.id, cell.value)); cells++;
        drives.push(target);
      }
    }
    said.push(`${cells} cell${cells === 1 ? "" : "s"} set`);
  }
  return { ok: true, changes, drives, done: `configuration input "${now().name}": ${said.join(", ") || "nothing to change"}` };
}
