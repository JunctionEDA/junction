// The Configurations panel: the part studio's configuration inputs, the configuration this person looks at, and
// each input's table (document/configurations.ts).  Choosing a value changes the model HERE only (it is kept in
// this browser, never in the document); the inputs and the tables are the document's and are shared.
//
// Minimal on purpose (the look belongs to ui/): a row per input with its chooser, and under a list or a checkbox
// its table, one row per option and one column per thing it drives.  A column is added by naming its target:
// "<feature>.<parameter>", "<feature>.suppressed", "<sketch>.<dimension id>" or "#<variable>".
import { useState, useSyncExternalStore } from "react";
import type { Json } from "../../../shared/itemdoc/itemdoc";
import { definePanel } from "../core/tool";
import * as cfg from "../document/configurations";
import { featuresOf } from "../document/format";
import { setViewChoice, subscribeViewConfiguration, viewChoice } from "../document/live";
import { localVariablesOf } from "../document/variables";
import { useStudio } from "../ui/hooks";
import { Select } from "../../../shared/components/Select";
import { featureDef, type PartStudio } from "../ui/studio";

let tick = 0;
const subscribe = (fn: () => void): (() => void) => subscribeViewConfiguration(() => { tick++; fn(); });

/** What a column drives, in words; and the target a person typed, or why it is none. */
function columnLabel(studio: PartStudio, c: cfg.ConfigColumn): string {
  const doc = studio.doc!;
  if (c.target === "variable") return `#${localVariablesOf(doc).find((v) => v.id === c.variable)?.name || "?"}`;
  const f = "feature" in c && c.feature ? featuresOf(doc).find((x) => x.id === c.feature) : undefined;
  if (c.target === "suppress") return `${f ? f.name : "?"} suppressed`;
  if (c.target === "param") return `${f ? f.name : "?"} · ${(f && featureDef(f.featureType)?.schema.find((x) => x.key === c.key)?.label) || c.key}`;
  if (c.target === "dimension") return `${f ? f.name : "?"} · ${c.constraint}`;
  return c.target;
}
function targetOf(studio: PartStudio, text: string): cfg.ConfigTarget | string {
  const doc = studio.doc!, t = text.trim();
  if (t.startsWith("#")) { const v = localVariablesOf(doc).find((x) => x.name === t.slice(1)); return v ? { target: "variable", variable: v.id } : `There is no variable “${t.slice(1)}” in this part studio.`; }
  const at = t.lastIndexOf(".");
  if (at <= 0) return "Name what the input drives: “Extrude 1.depth”, “Rib.suppressed”, “Sketch 1.<dimension>” or “#variable”.";
  const name = t.slice(0, at).trim().toLowerCase(), key = t.slice(at + 1).trim();
  const f = featuresOf(doc).find((x) => x.name.toLowerCase() === name);
  if (!f) return `There is no feature “${t.slice(0, at)}”.`;
  if (key === "suppressed") return { target: "suppress", feature: f.id };
  const field = featureDef(f.featureType)?.schema.find((x) => x.key === key || x.label.toLowerCase() === key.toLowerCase());
  if (field) return { target: "param", feature: f.id, key: field.key };
  const sketch = f.featureType === "sketch" ? (f.params.sketch as { constraints?: { [id: string]: { value?: unknown } } } | undefined) : undefined;
  if (sketch && sketch.constraints && sketch.constraints[key] && typeof sketch.constraints[key].value === "number") return { target: "dimension", feature: f.id, constraint: key };
  return `“${f.name}” has no parameter “${key}”.`;
}
/** A cell as typed: a number, true / false, or text (an expression, an option of an enum). */
const cellOf = (text: string): Json | undefined => { const t = text.trim(); return !t ? undefined : t === "true" ? true : t === "false" ? false : /^[-+]?(\d+\.?\d*|\.\d+)$/.test(t) ? Number(t) : t; };

function Cell({ value, disabled, label, onCommit }: { value: Json | undefined; disabled: boolean; label: string; onCommit(v: Json | undefined): void }) {
  const [text, setText] = useState<string | null>(null);
  const shown = value === undefined || value === null ? "" : String(value);
  return <input className="input mono h-6 min-w-0 w-full" value={text ?? shown} disabled={disabled} aria-label={label} placeholder="—"
    onChange={(ev) => setText(ev.target.value)} onBlur={() => { if (text !== null && text !== shown) onCommit(cellOf(text)); setText(null); }}
    onKeyDown={(ev) => { if (ev.key === "Enter") (ev.target as HTMLInputElement).blur(); else if (ev.key === "Escape") { setText(null); (ev.target as HTMLInputElement).blur(); } }} />;
}

function Input({ studio, input, canEdit }: { studio: PartStudio; input: cfg.ConfigInput; canEdit: boolean }) {
  const doc = studio.doc!, choice = viewChoice(studio), now = choice[input.id];
  const options = cfg.optionsOf(input), columns = cfg.columnsOf(input);
  const [open, setOpen] = useState(false);
  const choose = (v: string | boolean | number) => setViewChoice(studio, { ...choice, [input.id]: v });
  const run = (r: cfg.ConfigEdit) => { if (!r.ok) studio.host.toast(r.error, 5000); else if (r.changes.length) studio.commit(r.changes); return r.ok; };
  const addColumn = () => {
    const text = window.prompt("What does it drive?  “Extrude 1.depth”, “Rib.suppressed”, “Sketch 1.<dimension id>” or “#variable”");
    if (!text) return;
    const target = targetOf(studio, text);
    if (typeof target === "string") studio.host.toast(target, 6000); else run(cfg.configColumn(doc, input.id, target));
  };
  return (
    <div role="listitem" data-config-input={input.name} className="px-1.5 py-1 border-b border-line">
      <div className="flex items-center gap-1.5">
        <span className="flex-1 min-w-0 truncate font-medium" title={`In expressions: ${cfg.variableNameOf(input)}`}>{input.name}</span>
        {input.kind === "list" ? (
          <Select className="input h-6 min-w-0 max-w-[55%]" value={String(now)} label={`${input.name}: configuration in view`} options={options.map((o) => ({ value: o.id, label: o.name }))} onChange={(v) => choose(v)} />
        ) : input.kind === "checkbox" ? (
          <input type="checkbox" checked={now === true} aria-label={`${input.name}: configuration in view`} onChange={(ev) => choose(ev.target.checked)} />
        ) : (
          <Cell value={now as number} disabled={false} label={`${input.name}: configuration in view`} onCommit={(v) => { if (typeof v === "number") choose(v); }} />
        )}
        {input.kind !== "number" ? <button type="button" className="btn sm ghost px-1" aria-expanded={open} title="Its table: what each option sets" onClick={() => setOpen(!open)}>{open ? "▾" : "▸"}</button> : null}
        <button type="button" className="btn sm ghost px-1" disabled={!canEdit} aria-label={`Delete ${input.name}`} title="Delete this input and its table" onClick={() => studio.commit(cfg.deleteConfigInput(doc, input.id))}>×</button>
      </div>
      {input.kind === "number" ? <p className="note m-0 text-xs">Use <span className="mono">{cfg.variableNameOf(input)}</span> in any number{typeof input.min === "number" || typeof input.max === "number" ? ` (${input.min ?? "…"} to ${input.max ?? "…"})` : ""}.</p> : null}
      {open && input.kind !== "number" ? (
        <div className="overflow-x-auto pt-1" data-config-table>
          <table className="text-xs w-full">
            <thead><tr>
              <th className="text-left font-normal text-ink-3 pr-1">Option</th>
              {columns.map((c) => <th key={c.id} className="text-left font-normal text-ink-3 pr-1 whitespace-nowrap">{columnLabel(studio, c)}{canEdit ? <button type="button" className="btn sm ghost px-0.5" aria-label="Remove column" onClick={() => studio.commit(cfg.deleteConfigColumn(doc, input.id, c.id))}>×</button> : null}</th>)}
            </tr></thead>
            <tbody>
              {options.map((o) => (
                <tr key={o.id} data-config-row={o.name}>
                  <td className="pr-1 whitespace-nowrap">{input.kind === "list"
                    ? <Cell value={o.name} disabled={!canEdit} label="Option name" onCommit={(v) => { if (v !== undefined) run(cfg.setConfigOption(doc, input.id, { option: o.id, name: String(v) })); }} />
                    : o.name}</td>
                  {columns.map((c) => <td key={c.id} className="pr-1 min-w-16"><Cell value={(input.values && input.values[o.id] && input.values[o.id][c.id]) as Json | undefined} disabled={!canEdit} label={`${o.name}: ${columnLabel(studio, c)}`} onCommit={(v) => studio.commit(cfg.setConfigCell(doc, input.id, o.id, c.id, v))} /></td>)}
                </tr>
              ))}
            </tbody>
          </table>
          <div className="flex gap-1 pt-1">
            <button type="button" className="btn sm" disabled={!canEdit} data-add-config-column onClick={addColumn}>Add column</button>
            {input.kind === "list" ? <button type="button" className="btn sm" disabled={!canEdit} data-add-config-option onClick={() => { let n = options.length + 1; while (options.some((o) => o.name === `Option ${n}`)) n++; run(cfg.setConfigOption(doc, input.id, { name: `Option ${n}` })); }}>Add option</button> : null}
          </div>
        </div>
      ) : null}
    </div>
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
    <div className="flex flex-col py-1 text-sm" role="list" aria-label="Configurations">
      {inputs.length ? <div className="px-2 pb-1 text-xs text-ink-3" data-config-view>Showing: {label || "the default configuration"}{cfg.choiceKey(doc, viewChoice(studio)) ? <button type="button" className="btn sm ghost px-1 ml-1" onClick={() => setViewChoice(studio, null)}>Default</button> : null}</div> : null}
      {inputs.map((i) => <Input key={i.id} studio={studio} input={i} canEdit={canEdit} />)}
      {!inputs.length ? <p className="note px-2 m-0">No configurations. Add an input to make variants of this part studio: a list of sizes, a checkbox for an optional feature, a number with a range.</p> : null}
      <div className="flex flex-wrap gap-1 px-1.5 pt-1">
        <button type="button" className="btn sm" disabled={!canEdit} data-add-config="list" onClick={() => add("list")}>Add list</button>
        <button type="button" className="btn sm" disabled={!canEdit} data-add-config="checkbox" onClick={() => add("checkbox")}>Add checkbox</button>
        <button type="button" className="btn sm" disabled={!canEdit} data-add-config="number" onClick={() => add("number")}>Add number</button>
      </div>
    </div>
  );
}

export default definePanel({
  id: "configurations", title: "Configurations", side: "right", order: 11, open: (studio) => !!studio.doc && cfg.hasConfigurations(studio.doc),
  count: (studio) => (studio.doc ? cfg.configInputsOf(studio.doc).length || null : null),
  render: (studio) => <Configurations studio={studio} />,
});
