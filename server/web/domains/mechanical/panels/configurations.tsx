// The Configurations panel: the part studio's configuration inputs, the configuration this person looks at, and
// each input's table (document/configurations.ts).  Choosing a value changes the model HERE only (it is kept in
// this browser, never in the document); the inputs and the tables are the document's and are shared.
//
// Drawn as the other panes' grids (panels/_grid.tsx): a category row per input (its name, which can be edited,
// its chooser and ×), under a list or a checkbox its table, one row per option and one column per thing it
// drives.  Add column opens a list with a filter box (ui/FilterList.tsx) of everything a column can drive,
// under the feature it belongs to: each feature's fields, its sketch dimensions, Suppressed, and the variables.
// It ends in configColumn(doc, input, target).
import { useState, useSyncExternalStore } from "react";
import type { Json } from "../../../shared/itemdoc/itemdoc";
import { cx } from "../../../shared/util";
import { Select } from "../../../shared/components/Select";
import { CloseMark } from "../../../shared/components/Icon";
import { definePanel } from "../core/tool";
import * as cfg from "../document/configurations";
import { featuresOf } from "../document/format";
import { setViewChoice, subscribeViewConfiguration, viewChoice } from "../document/live";
import { localVariablesOf } from "../document/variables";
import { FilterPopup, type ListOption } from "../ui/FilterList";
import { useStudio } from "../ui/hooks";
import { featureDef, type PartStudio } from "../ui/studio";
import { tipHandlers } from "../ui/Tip";
import { CELL_INPUT, EmptyLine, PaneActions, PaneBody, PropGroup } from "./_grid";
import type { ItemDoc } from "../../../shared/itemdoc/itemdoc";

let tick = 0;
const subscribe = (fn: () => void): (() => void) => subscribeViewConfiguration(() => { tick++; fn(); });

const DIMENSIONS = new Set(["distance", "radius", "diameter", "angle"]);
type SketchLike = { constraints?: { [id: string]: { type?: string; value?: unknown; driving?: boolean } } };

/** What a column drives, in words. */
function columnLabel(doc: ItemDoc, c: cfg.ConfigColumn): string {
  if (c.target === "variable") return `#${localVariablesOf(doc).find((v) => v.id === c.variable)?.name || "?"}`;
  const f = "feature" in c && c.feature ? featuresOf(doc).find((x) => x.id === c.feature) : undefined;
  if (c.target === "suppress") return `${f ? f.name : "?"} suppressed`;
  if (c.target === "param") return `${f ? f.name : "?"} · ${(f && featureDef(f.featureType)?.schema.find((x) => x.key === c.key)?.label) || c.key}`;
  if (c.target === "dimension") {
    const t = f ? (f.params.sketch as SketchLike | undefined)?.constraints?.[c.constraint]?.type : undefined;
    return `${f ? f.name : "?"} · ${t ? `${t} ${c.constraint}` : c.constraint}`;
  }
  return c.target;
}

/**
 * Everything a column of a table can drive, as entries of the filter list: grouped by feature (its fields that
 * hold a value, its sketch dimensions, Suppressed), then the variables.  The value is the target as JSON; one
 * that is a column already is greyed.
 */
export function columnTargets(doc: ItemDoc, taken: readonly cfg.ConfigColumn[]): ListOption[] {
  const out: ListOption[] = [];
  const keys = ["target", "feature", "key", "constraint", "variable", "instance", "mate"];
  const has = (t: cfg.ConfigTarget) => taken.some((c) => keys.every((k) => (c as unknown as { [k: string]: unknown })[k] === (t as unknown as { [k: string]: unknown })[k]));
  const add = (group: string, label: string, t: cfg.ConfigTarget, hint?: string) => out.push({ value: JSON.stringify(t), label, group, hint: has(t) ? "Already a column of this table" : hint, disabled: has(t) });
  for (const f of featuresOf(doc)) {
    const def = featureDef(f.featureType);
    for (const field of def?.schema || []) {
      if (field.kind !== "number" && field.kind !== "boolean" && field.kind !== "enum" && field.kind !== "text") continue;
      add(f.name, field.label, { target: "param", feature: f.id, key: field.key }, field.kind === "enum" ? field.options.map((o) => o.value).join(", ") : field.kind);
    }
    const sk = f.featureType === "sketch" ? (f.params.sketch as SketchLike | undefined) : undefined;
    for (const [id, c] of Object.entries(sk?.constraints || {}).sort((a, b) => a[0].localeCompare(b[0], undefined, { numeric: true }))) {
      if (!c || !DIMENSIONS.has(String(c.type)) || typeof c.value !== "number" || c.driving === false) continue;
      add(f.name, `${c.type} ${id}`, { target: "dimension", feature: f.id, constraint: id }, "sketch dimension");
    }
    add(f.name, "Suppressed", { target: "suppress", feature: f.id }, "true or false");
  }
  for (const v of localVariablesOf(doc)) add("Variables", `#${v.name}`, { target: "variable", variable: v.id }, v.expr);
  return out;
}

/** A cell as typed: a number, true / false, or text (an expression, an option of an enum). */
const cellOf = (text: string): Json | undefined => { const t = text.trim(); return !t ? undefined : t === "true" ? true : t === "false" ? false : /^[-+]?(\d+\.?\d*|\.\d+)$/.test(t) ? Number(t) : t; };

function Cell({ value, disabled, label, onCommit, className }: { value: Json | undefined; disabled: boolean; label: string; onCommit(v: Json | undefined): void; className?: string }) {
  const [text, setText] = useState<string | null>(null);
  const shown = value === undefined || value === null ? "" : String(value);
  return <input className={cx(CELL_INPUT, className)} value={text ?? shown} disabled={disabled} aria-label={label} placeholder="—"
    onChange={(ev) => setText(ev.target.value)} onBlur={() => { if (text !== null && text !== shown) onCommit(cellOf(text)); setText(null); }}
    onKeyDown={(ev) => { ev.stopPropagation(); if (ev.key === "Enter") (ev.target as HTMLInputElement).blur(); else if (ev.key === "Escape") { setText(null); (ev.target as HTMLInputElement).blur(); } }} />;
}

const TH = "px-1 h-[20px] font-semibold text-left whitespace-nowrap border-b border-r border-line-soft bg-bench";
const TD = "h-[21px] whitespace-nowrap border-b border-r border-line-soft";
const X_BTN = "appearance-none bg-transparent border border-transparent m-0 p-0 flex-none grid place-items-center w-[18px] h-[18px] text-ink-3 cursor-pointer hover:border-accent hover:bg-tb-hover hover:text-ink disabled:hidden";

/** The chooser of the configuration in view for one input: a list's drop-down, a checkbox, or a number. */
export function InputChooser({ studio, input, compact }: { studio: PartStudio; input: cfg.ConfigInput; compact?: boolean }) {
  const choice = viewChoice(studio), now = choice[input.id];
  const choose = (v: string | boolean | number) => setViewChoice(studio, { ...choice, [input.id]: v });
  const label = `${input.name}: configuration in view`;
  if (input.kind === "list") return <Select className={cx("min-w-0", compact ? "max-w-[10rem]" : "max-w-[9rem]")} value={String(now)} label={label} data={{ "config-choice": input.name }} options={cfg.optionsOf(input).map((o) => ({ value: o.id, label: o.name }))} onChange={(v) => choose(v)} />;
  if (input.kind === "checkbox") return <label className="flex items-center gap-1 cursor-pointer">{compact ? <span className="truncate">{input.name}</span> : null}<input type="checkbox" className="m-0" checked={now === true} aria-label={label} data-config-choice={input.name} onChange={(ev) => choose(ev.target.checked)} /></label>;
  return <span className="w-[64px] inline-flex border border-line rounded-sm bg-panel"><Cell value={now as number} disabled={false} label={label} className="text-right" onCommit={(v) => { if (typeof v === "number") choose(v); }} /></span>;
}

function Input({ studio, input, canEdit }: { studio: PartStudio; input: cfg.ConfigInput; canEdit: boolean }) {
  const doc = studio.doc!;
  const options = cfg.optionsOf(input), columns = cfg.columnsOf(input);
  const [picker, setPicker] = useState<DOMRect | null>(null);
  const [name, setName] = useState<string | null>(null);
  const run = (r: cfg.ConfigEdit) => { if (!r.ok) studio.host.toast(r.error, 5000); else if (r.changes.length) studio.commit(r.changes); return r.ok; };
  const rename = () => { const n = name?.trim(); setName(null); if (n && n !== input.name) run(cfg.setConfigInput(doc, input.id, { name: n })); };
  const title = (
    <span className="flex items-center gap-1 min-w-0" title={`In expressions: ${cfg.variableNameOf(input)}`}>
      <input className={cx(CELL_INPUT, "font-semibold font-sans w-[9rem]")} value={name ?? input.name} disabled={!canEdit} aria-label="Input name" onClick={(ev) => ev.stopPropagation()}
        onChange={(ev) => setName(ev.target.value)} onBlur={rename} onKeyDown={(ev) => { ev.stopPropagation(); if (ev.key === "Enter") (ev.target as HTMLInputElement).blur(); else if (ev.key === "Escape") { setName(null); (ev.target as HTMLInputElement).blur(); } }} />
      <span className="font-normal text-ink-3 text-xs">{input.kind}</span>
    </span>
  );
  return (
    <PropGroup id={`config-${input.id}`} title={title} attrs={{ role: "listitem", "data-config-input": input.name }}
      right={<><InputChooser studio={studio} input={input} />
        <button type="button" className={X_BTN} disabled={!canEdit} aria-label={`Delete ${input.name}`} {...tipHandlers({ title: "Delete input", hint: "Delete this input and its table. The features keep the values they have in the document." })} onClick={() => studio.commit(cfg.deleteConfigInput(doc, input.id))}><CloseMark /></button></>}>
      {input.kind === "number" ? (
        <p className="note m-0 px-[18px] py-1 text-xs">Use <span className="mono">{cfg.variableNameOf(input)}</span> in any number{typeof input.min === "number" || typeof input.max === "number" ? ` (${input.min ?? "…"} to ${input.max ?? "…"})` : ""}.</p>
      ) : (
        <>
          <div className="overflow-x-auto" data-config-table>
            <table className="border-collapse text-sm min-w-full">
              <thead><tr className="text-ink">
                <th className={cx(TH, "pl-[18px]")}>Option</th>
                {columns.map((c) => (
                  <th key={c.id} className={TH} data-config-column={columnLabel(doc, c)}>
                    <span className="flex items-center gap-0.5">{columnLabel(doc, c)}{canEdit ? <button type="button" className={X_BTN} aria-label={`Remove column ${columnLabel(doc, c)}`} onClick={() => studio.commit(cfg.deleteConfigColumn(doc, input.id, c.id))}><CloseMark /></button> : null}</span>
                  </th>
                ))}
                {!columns.length ? <th className={cx(TH, "font-normal text-ink-3")}>No columns yet</th> : null}
              </tr></thead>
              <tbody>
                {options.map((o) => (
                  <tr key={o.id} data-config-row={o.name} className="group">
                    <td className={cx(TD, "pl-[14px] min-w-[7rem]")}>
                      <span className="flex items-center">
                        {input.kind === "list"
                          ? <Cell value={o.name} disabled={!canEdit} label="Option name" className="font-sans" onCommit={(v) => { if (v !== undefined) run(cfg.setConfigOption(doc, input.id, { option: o.id, name: String(v) })); }} />
                          : <span className="px-1">{o.name}</span>}
                        {input.kind === "list" && options.length > 1 && canEdit ? <button type="button" className={cx(X_BTN, "opacity-0 group-hover:opacity-100 focus-visible:opacity-100")} aria-label={`Delete option ${o.name}`} onClick={() => run(cfg.deleteConfigOption(doc, input.id, o.id))}><CloseMark /></button> : null}
                      </span>
                    </td>
                    {columns.map((c) => <td key={c.id} className={cx(TD, "min-w-16")}><Cell value={(input.values && input.values[o.id] && input.values[o.id][c.id]) as Json | undefined} disabled={!canEdit} label={`${o.name}: ${columnLabel(doc, c)}`} onCommit={(v) => studio.commit(cfg.setConfigCell(doc, input.id, o.id, c.id, v))} /></td>)}
                    {!columns.length ? <td className={TD} /> : null}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <PaneActions>
            <button type="button" className="btn sm" disabled={!canEdit} aria-haspopup="dialog" aria-expanded={!!picker} data-add-config-column
              {...tipHandlers({ title: "Add column", hint: "Choose what this input drives: a field of a feature, a sketch dimension, whether a feature is suppressed, or a variable." })}
              onClick={(ev) => setPicker(picker ? null : ev.currentTarget.getBoundingClientRect())}>Add column</button>
            {input.kind === "list" ? <button type="button" className="btn sm" disabled={!canEdit} data-add-config-option onClick={() => { let n = options.length + 1; while (options.some((o) => o.name === `Option ${n}`)) n++; run(cfg.setConfigOption(doc, input.id, { name: `Option ${n}` })); }}>Add option</button> : null}
          </PaneActions>
          {picker ? (
            <FilterPopup options={columnTargets(doc, columns)} anchor={picker} label="What it drives" empty="Nothing in this part studio matches" attrs={{ "data-config-picker": input.name }}
              onClose={() => setPicker(null)} onPick={(v) => run(cfg.configColumn(doc, input.id, JSON.parse(v) as cfg.ConfigTarget))} />
          ) : null}
        </>
      )}
    </PropGroup>
  );
}

function Configurations({ studio }: { studio: PartStudio }) {
  useStudio(studio, (s) => s.features);   // a new list on every change of the document
  useSyncExternalStore(subscribe, () => tick);
  const canEdit = useStudio(studio, (s) => s.canEdit);
  const doc = studio.doc;
  if (!doc) return null;
  const inputs = cfg.configInputsOf(doc);
  const add = (kind: cfg.ConfigKind) => {
    const stem = kind === "list" ? "Size" : kind === "checkbox" ? "Option" : "Length";
    let name = stem; for (let n = 2; inputs.some((i) => i.name.toLowerCase() === name.toLowerCase()); n++) name = `${stem} ${n}`;
    const r = cfg.addConfigInput(doc, kind === "list" ? { name, kind, options: ["Default"] } : kind === "number" ? { name, kind, min: 0, max: 100, default: 10 } : { name, kind });
    if (r.ok) studio.commit(r.changes); else studio.host.toast(r.error, 5000);
  };
  const label = cfg.choiceLabel(doc, viewChoice(studio));
  return (
    <PaneBody attrs={{ role: "list", "aria-label": "Configurations" }}>
      {inputs.length ? (
        <div className="flex items-center gap-1 h-[21px] pl-[18px] pr-1 border-b border-line-soft text-ink-2" data-config-view>
          <span className="flex-1 min-w-0 truncate">Showing: <span className="text-ink">{label || "the default configuration"}</span></span>
          {cfg.choiceKey(doc, viewChoice(studio)) ? <button type="button" className="btn sm h-[18px] min-h-0 px-1.5 text-xs" onClick={() => setViewChoice(studio, null)}>Default</button> : null}
        </div>
      ) : null}
      {inputs.map((i) => <Input key={i.id} studio={studio} input={i} canEdit={canEdit} />)}
      {!inputs.length ? <EmptyLine>No configurations. Add an input to make variants of this part studio: a list of sizes, a checkbox for an optional feature, a number with a range.</EmptyLine> : null}
      <PaneActions>
        <button type="button" className="btn sm" disabled={!canEdit} data-add-config="list" onClick={() => add("list")}>Add list</button>
        <button type="button" className="btn sm" disabled={!canEdit} data-add-config="checkbox" onClick={() => add("checkbox")}>Add checkbox</button>
        <button type="button" className="btn sm" disabled={!canEdit} data-add-config="number" onClick={() => add("number")}>Add number</button>
      </PaneActions>
    </PaneBody>
  );
}

export default definePanel({
  id: "configurations", title: "Configurations", side: "right", order: 11, open: (studio) => !!studio.doc && cfg.hasConfigurations(studio.doc),
  count: (studio) => (studio.doc ? cfg.configInputsOf(studio.doc).length || null : null),
  render: (studio) => <Configurations studio={studio} />,
});
