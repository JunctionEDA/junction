// FeatureDialog.tsx — the Properties pane's form for a feature being made or edited, generated from the feature
// type's schema (core/feature.ts ParamField).  A feature file never writes form code: it lists its fields.
//
// The form edits a draft (studio.getState().editing); the model previews it; Accept commits it as one change.
// The frame is DialogShell (head: icon, name, type; foot: Cancel left, Accept right); the fields are laid out by
// ui/fields.ts fieldGroups in KiCad's boxes: Selection, Parameters, then an option's own box whose title is its
// check box, those behind "More options" (badged when one of them is set) when a feature has several.
//
// How it behaves (ui/fields.ts holds the rules, studio.ts applies them):
//   • a field that takes geometry listens while it is active (outlined, and saying what to click): every click in
//     the model adds to it, a click on something it holds takes that out, a click on nothing changes nothing.
//     What it holds are chips, each with a ×, all with Clear, and stays highlighted on the model;
//   • a number shows the document's unit, takes any unit typed with it ("1 in", "25.4 mm"), expressions and
//     variables, and shows what an expression comes to under it; ↑ and ↓ step it and dragging its label scrubs
//     it (Shift: a tenth of a step, Ctrl: ten steps);
//   • Tab goes down the form, Esc puts the active field down and then cancels, Enter accepts;
//   • a feature that failed says why at the top, in plain words, with what to do (FailureCallout).
import { useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import type { JsonObject } from "../../../shared/itemdoc/itemdoc";
import { cx } from "../../../shared/util";
import { Select } from "../../../shared/components/Select";
import type { ParamField } from "../core/feature";
import { DEFAULT_PLANES, type DefaultPlaneId } from "../core/geometry";
import { suppressItems } from "../document/folders";
import { columnsOf, configInputsOf, type ConfigInput } from "../document/configurations";
import { subscribeViewConfiguration, viewChoice } from "../document/live";
import { fieldFactor, fieldText, fieldUnit, num, parseField, quantityOf, type Units } from "../document/units";
import { EXPR_KEY, UNIT_KEY, exprUnitsOf, exprsOf, lookupOf, variableValues, variablesOf } from "../document/variables";
import { targetsIn } from "../features/_refs";
import { makeProfile, profileFaces } from "../features/_profile";
import type { Pick } from "../viewport/modelview";
import { BendRowsField } from "./BendRowsField";
import { CadIcon } from "./CadIcon";
import { FilterSelect } from "./FilterList";
import { DialogShell, GRID_LABEL, GRID_ROW, PaneBox } from "./DialogShell";
import { describeKinds, explainFailure, fieldGroups, heldItems, nextEmptyField, pickKindsFor, scrubber, stepScale, takesPicks, type HeldItem } from "./fields";
import { useStudio } from "./hooks";
import { awaitsPlane, featureDef, type PartStudio } from "./studio";
import { tipHandlers } from "./Tip";
import { FEATURE_EXTRAS } from "./feature-extras";

/** The step ↑, ↓ and scrubbing move a number by, in the unit the field shows. */
function stepOf(field: Extract<ParamField, { kind: "number" }>, u: Units): number {
  const q = quantityOf(field.unit);
  if (q === "length") return u.length === "mm" ? (field.step ?? 1) : u.length === "cm" ? 0.1 : u.length === "m" ? 0.001 : u.length === "in" ? 0.0625 : 0.01;
  if (q === "angle") return u.angle === "deg" ? (field.step ?? 1) : 0.01;
  return field.step ?? 1;
}

const INPUT = "input h-6 min-h-0 py-0 px-1.5 text-sm";

function NumberField({ studio, field, params, mark }: { studio: PartStudio; field: Extract<ParamField, { kind: "number" }>; params: JsonObject; mark?: ReactNode }) {
  const u = useStudio(studio, (s) => s.units);
  const q = quantityOf(field.unit), factor = fieldFactor(q, u);
  const value = params[field.key];
  const exprs = exprsOf(params), expr: string | undefined = exprs[field.key];
  const shown = expr ?? (typeof value === "number" ? fieldText(value, q, u) : "");
  const [text, setText] = useState(shown);
  const [scrubbing, setScrubbing] = useState(false);
  const lookup = lookupOf(variableValues(studio.doc ? variablesOf(studio.doc) : []));
  // an expression keeps the unit its bare numbers were typed in, so changing the document's units changes no size
  const pinned = expr !== undefined ? exprUnitsOf(params)[field.key] : undefined;
  const read = (t: string) => parseField(t, q, expr !== undefined && t === expr && q !== "none" ? { ...u, ...(q === "length" ? { length: (pinned || "mm") as Units["length"] } : { angle: (pinned || "deg") as Units["angle"] }) } : u, lookup);
  useEffect(() => { if (text !== shown && read(text)?.value !== value) setText(shown); /* the draft changed elsewhere, or the units did */ }, [value, expr, u]);   // eslint-disable-line react-hooks/exhaustive-deps
  const ok = (v: number | null | undefined): v is number => v !== null && v !== undefined && Number.isFinite(v) && (field.min === undefined || v >= field.min - 1e-9) && (field.max === undefined || v <= field.max + 1e-9);
  const clampShown = (v: number) => { const lo = field.min !== undefined ? field.min / factor : -Infinity, hi = field.max !== undefined ? field.max / factor : Infinity; return Math.min(hi, Math.max(lo, v)); };
  const typed = read(text), bad = !typed || !ok(typed.value);
  const commit = (t: string) => {
    setText(t);
    const r = parseField(t, q, u, lookup); if (!r || !ok(r.value)) return;
    const nextExpr = { ...exprs }, nextUnit = { ...exprUnitsOf(params) };
    delete nextExpr[field.key]; delete nextUnit[field.key];
    if (r.isExpression) {
      nextExpr[field.key] = t.trim();
      const unit = q === "length" ? u.length : q === "angle" ? u.angle : "";
      if (unit && unit !== "mm" && unit !== "deg") nextUnit[field.key] = unit;
    }
    studio.setDraft({ params: { [field.key]: r.value, [EXPR_KEY]: Object.keys(nextExpr).length ? nextExpr : null, [UNIT_KEY]: Object.keys(nextUnit).length ? nextUnit : null } });
  };
  const step = stepOf(field, u);
  /** Move the value by `n` steps: only a plain number steps; an expression is the person's own. */
  const nudge = (n: number) => {
    if (!typed || typed.isExpression) return;
    const next = Math.round((typed.value / factor + n * step) * 1e6) / 1e6;
    if (ok(next * factor)) commit(num(next, 6));
  };
  const scrub = (ev: React.PointerEvent<HTMLElement>) => {
    if (ev.button !== 0 || !typed || typed.isExpression) return;
    ev.preventDefault();
    const target = ev.currentTarget, id = ev.pointerId;
    const move = scrubber(typed.value / factor, step);
    let last = ev.clientX;
    try { target.setPointerCapture(id); } catch (e) { /* an old browser: the window's events do */ }
    setScrubbing(true);
    const onMove = (e: PointerEvent) => {
      const v = clampShown(move(e.clientX - last, e)); last = e.clientX;
      if (ok(v * factor)) commit(num(v, 6));
    };
    const up = () => { window.removeEventListener("pointermove", onMove); window.removeEventListener("pointerup", up); window.removeEventListener("pointercancel", up); document.body.style.cursor = ""; setScrubbing(false); };
    document.body.style.cursor = "ew-resize";
    window.addEventListener("pointermove", onMove); window.addEventListener("pointerup", up); window.addEventListener("pointercancel", up);
  };
  const unit = fieldUnit(q, u);
  const isExpr = !!typed && typed.isExpression && !bad;
  return (
    <div className={GRID_ROW} data-field={field.key}>
      <span className={cx(GRID_LABEL, "cursor-ew-resize hover:text-ink", scrubbing && "text-ink")} data-scrub={field.key}
        {...tipHandlers({ title: field.label, hint: `${field.hint ? field.hint + " " : ""}Drag to change it (Shift: fine, Ctrl: coarse), or use ↑ and ↓ in the box.` })} onPointerDown={scrub}>{field.label}{mark}</span>
      <span className="flex flex-col min-w-0">
        <span className="flex items-center gap-1 h-6">
          <input className={cx(INPUT, "mono w-full", bad && "bad")} inputMode="decimal" value={text} data-param={field.key} aria-label={field.label} aria-invalid={bad || undefined}
            title={bad ? "This does not come to a number the field can take." : undefined}
            onChange={(ev) => commit(ev.target.value)}
            onKeyDown={(ev) => { if (ev.key === "ArrowUp" || ev.key === "ArrowDown") { ev.preventDefault(); ev.stopPropagation(); nudge((ev.key === "ArrowUp" ? 1 : -1) * stepScale(ev)); } }} />
          {unit ? <span className="flex-none w-6 text-ink-3 font-mono text-xs" data-unit={unit}>{unit}</span> : null}
        </span>
        {isExpr ? <span className="mono text-xs text-ink-3 leading-4 pl-1.5 truncate" data-evaluated={field.key}>= {fieldText(typed!.value, q, u)}{unit ? ` ${unit}` : ""}</span> : null}
        {bad && text.trim() ? <span className="text-xs text-err leading-4 pl-1.5" data-field-error={field.key}>{field.min !== undefined && typed && typed.value < field.min ? `At least ${fieldText(field.min, q, u)}${unit ? " " + unit : ""}` : field.max !== undefined && typed && typed.value > field.max ? `At most ${fieldText(field.max, q, u)}${unit ? " " + unit : ""}` : "Not a number or a known expression"}</span> : null}
      </span>
    </div>
  );
}

/** What a field waiting for a click asks for: "Click edges or faces in the model". */
const askFor = (field: ParamField): string => {
  if (field.kind === "bodies") return "Click a part in the model";
  if (field.kind === "plane") return "Click a plane or a flat face";
  const what = describeKinds(pickKindsFor(field));
  return field.kind === "refs" && field.single ? `Click one of the ${what} in the model` : `Click ${what} in the model`;
};

/**
 * A field filled by clicking in the model: its picks are chips with a × each; while it listens it is outlined
 * and says what to click.  A click on it (or the keyboard reaching it with Tab) makes it the one that listens.
 */
function PickField({ studio, param, armed, items, empty, prompt, onArm, onClear, onRemove, single, children }: {
  studio: PartStudio; param: string; armed: boolean; items: HeldItem[]; empty: string; prompt: string; onArm(on?: boolean): void; onClear?(): void; onRemove?(index: number): void; single?: boolean; children?: React.ReactNode;
}) {
  const light = (item: HeldItem | null) => studio.view.setFeatureHover(item && item.pick ? [{ ...item.pick, point: [0, 0, 0] } as Pick] : null);
  useEffect(() => () => studio.view.setFeatureHover(null), [studio]);
  // "Edge 1 of Part 1", "Edge 2 of Part 1": the part once, in the tooltip, when every chip is of the same part
  const of = items.length > 1 ? / of .+$/.exec(items[0].label)?.[0] : undefined;
  const short = (label: string) => (of && items.every((i) => i.label.endsWith(of)) ? label.slice(0, -of.length) : label);
  const tip = tipHandlers({ title: armed ? "Listening" : "Click to choose", hint: armed ? "Click in the model to add; click a chosen one to take it out. Esc stops." : "Then click in the model." });
  return (
    <div role="button" tabIndex={0} aria-pressed={armed} aria-label={armed ? prompt : `${empty}: click to choose`}
      className={cx("flex flex-col min-w-0 rounded-sm border bg-panel cursor-pointer outline-none", armed ? "border-blue shadow-[0_0_0_1px_var(--color-blue)]" : "border-line hover:border-line-2 focus-visible:border-blue")}
      data-param={param} data-pick-field={param} data-armed={armed || undefined} data-count={items.length}
      {...tip} onClick={() => onArm()} onFocus={(ev) => { tip.onFocus(ev); if (!armed && ev.target === ev.currentTarget && ev.currentTarget.matches(":focus-visible")) onArm(true); }}
      onKeyDown={(ev) => { if (ev.key === " " && ev.target === ev.currentTarget) { ev.preventDefault(); onArm(); } }}>
      {items.length ? (
        <div className="flex flex-wrap gap-1 p-1 max-h-32 overflow-y-auto" role="list">
          {items.map((item, i) => (
            <span key={item.key} role="listitem" className="group inline-flex items-center max-w-full h-5 pl-1.5 rounded-sm border border-line-2 bg-paper text-sm hover:bg-sel-soft" data-held={item.key} data-chip
              onPointerEnter={() => light(item)} onPointerLeave={() => light(null)}>
              <span className="truncate" title={item.label}>{short(item.label)}</span>
              {onRemove ? <button type="button" tabIndex={-1} className="appearance-none bg-transparent border-0 m-0 ml-0.5 p-0 w-4 h-4 flex items-center justify-center text-ink-3 hover:text-ink cursor-pointer [font-family:inherit]" aria-label={`Remove ${item.label}`} data-held-remove onClick={(ev) => { ev.stopPropagation(); light(null); onRemove(i); }}>×</button> : <span className="w-1.5" />}
            </span>
          ))}
          {armed && !single ? <span className="inline-flex items-center h-5 px-1 text-xs text-ink-2" data-pick-prompt>Click to add more</span> : null}
        </div>
      ) : <span className={cx("px-1.5 py-[3px] leading-4 min-h-[22px]", armed ? "text-ink" : "text-ink-3")} data-pick-prompt={armed || undefined}>{armed ? prompt : empty}</span>}
      {!single && items.length > 1 && onClear ? (
        <div className="flex items-center gap-1 px-1.5 h-5 border-t border-line text-xs text-ink-2">
          <span className="flex-1 mono" data-held-count>{items.length} chosen</span>
          <button type="button" tabIndex={-1} className="btn sm ghost h-4 min-h-0 px-1 text-xs" data-held-clear onClick={(ev) => { ev.stopPropagation(); onClear(); }}>Clear</button>
        </div>
      ) : null}
      {children}
    </div>
  );
}

const PLANE_SEG = "seg [&>button]:h-6 [&>button]:min-h-0 [&>button]:px-2 [&>button]:text-sm";

/** Fields that need a control of their own, by `<feature type>:<key>`. */
const OWN_CONTROLS: { [typeKey: string]: (p: { studio: PartStudio; params: JsonObject }) => JSX.Element } = {
  "sm-table:table": BendRowsField,
};
/** An enum this long, or with groups, is a list with a filter box and captions (ui/FilterList.tsx). */
const LONG_LIST = 12;

/** What drives a field from a configuration: the input and the value it has in the configuration in view. */
export interface ConfigMark { input: string; value: string; option: string }
/**
 * The fields of feature `featureId` that a configuration input's table drives, with the input, its option in view
 * and the value (`suppressed` for a suppression column).  Pure: static/tests/cad-fields.test.js checks it.
 */
export function configMarks(inputs: readonly ConfigInput[], featureId: string, choice: { [input: string]: string | boolean | number }): Map<string, ConfigMark> {
  const out = new Map<string, ConfigMark>();
  for (const input of inputs) {
    if (input.kind === "number") continue;
    const now = choice[input.id];
    const option = input.kind === "checkbox" ? (now === true ? "true" : "false") : String(now ?? "");
    const optionName = input.kind === "checkbox" ? (now === true ? "on" : "off") : (input.options && input.options[option]?.name) || option;
    for (const c of columnsOf(input)) {
      const col = c as { target: string; feature?: string; key?: string };
      if (col.feature !== featureId) continue;
      const v = input.values && input.values[option] ? input.values[option][c.id] : undefined;
      if (v === undefined || v === null) continue;
      const key = col.target === "param" ? col.key! : col.target === "suppress" ? "suppressed" : null;
      if (key) out.set(key, { input: input.name, option: optionName, value: String(v) });
    }
  }
  return out;
}
function MarkOf({ m }: { m: ConfigMark | undefined }) {
  if (!m) return null;
  return <span className="pill info ml-1 align-middle" data-configured={m.input} {...tipHandlers({ title: `Set by ${m.input}`, hint: `The configuration input ${m.input} drives this field: ${m.value} in ${m.option}, the configuration in view. Its table is in the Configurations panel.` })}>{m.input}</span>;
}

function Field({ studio, field, params, mark }: { studio: PartStudio; field: ParamField; params: JsonObject; mark?: ConfigMark }) {
  const armed = useStudio(studio, (s) => s.editing?.field === field.key);
  const featureType = useStudio(studio, (s) => s.editing?.draft.featureType);
  const features = useStudio(studio, (s) => s.features);
  const bodies = useStudio(studio, (s) => s.bodies);
  const draftId = useStudio(studio, (s) => s.editing?.draft.id);
  if (field.kind === "number") return <NumberField studio={studio} field={field} params={params} mark={<MarkOf m={mark} />} />;
  const Own = OWN_CONTROLS[`${featureType}:${field.key}`];
  if (Own) {
    return (
      <div className="flex flex-col gap-0.5 min-w-0" data-field={field.key}>
        <span className="text-ink-2 truncate leading-5" {...(field.hint ? tipHandlers({ title: field.label, hint: field.hint }) : {})}>{field.label}<MarkOf m={mark} /></span>
        <Own studio={studio} params={params} />
      </div>
    );
  }
  const value = params[field.key];
  const set = (v: JsonObject[string]) => studio.setDraft({ params: { [field.key]: v } });
  const arm = (on?: boolean) => studio.setField((on ?? !armed) ? field.key : null);
  const names = { feature: (id: string) => features.find((f) => f.id === id)?.name, body: (id: string) => bodies.find((b) => b.id === id)?.name };
  const prompt = askFor(field);
  const tip = field.hint ? tipHandlers({ title: field.label, hint: field.hint }) : {};
  if (field.kind === "boolean") {
    // KiCad: a check box with its words beside it, in the value column
    return (
      <label className={cx(GRID_ROW, "cursor-pointer")} data-field={field.key} {...tip}>
        <span />
        <span className="flex items-center gap-1.5 h-6 min-w-0"><input type="checkbox" className="m-0" checked={value === undefined ? field.unset === true : !!value} data-param={field.key} aria-label={field.label} onChange={(ev) => set(ev.target.checked)} /><span className="truncate">{field.label}</span><MarkOf m={mark} /></span>
      </label>
    );
  }
  let control: JSX.Element;
  switch (field.kind) {
    case "text": control = <input className={cx(INPUT, "w-full")} value={String(value ?? "")} data-param={field.key} aria-label={field.label} onChange={(ev) => set(ev.target.value)} />; break;
    case "enum":
      control = field.options.length > LONG_LIST || field.options.some((o) => o.group)
        ? <FilterSelect className={cx(INPUT, "w-full")} value={String(value ?? "")} data={{ param: field.key }} label={field.label} onChange={(v) => set(v)} options={field.options} />
        : field.options.length <= 4
        ? <span className={cx(PLANE_SEG, "max-w-full justify-self-start self-start")} data-param={field.key}>{field.options.map((o) => <button key={o.value} type="button" className={cx(value === o.value && "on")} aria-pressed={value === o.value} onClick={() => set(o.value)}>{o.label}</button>)}</span>
        : <Select className={cx(INPUT, "w-full")} value={String(value ?? "")} data={{ param: field.key }} label={field.label} onChange={(v) => set(v)} options={field.options.map((o) => ({ value: o.value, label: o.label }))} />;
      break;
    case "profile": {
      const me = features.findIndex((f) => f.id === draftId);
      const sketches = features.filter((f, i) => f.featureType === "sketch" && (me < 0 || i < me));
      const cur = (value as { sketch?: string } | null)?.sketch || "";
      // which of the sketch's regions are used: all of them, or the ones clicked in the viewport
      const chosen = (value as { regions?: string[] | null } | null)?.regions || null;
      const all = cur ? (studio.getState().sketches.find((v) => v.featureId === cur)?.regions.length ?? 0) : 0;
      const used = chosen ? chosen.length : all;
      // a field that takes faces lists them under the sketch as chips, as a refs field does
      const faces = field.faces ? profileFaces(value) : [];
      const faceItems = field.faces ? heldItems(field, value, names) : [];
      control = (
        <span className="flex flex-col gap-1 min-w-0">
          <span className={cx("flex rounded-sm", armed && "shadow-[0_0_0_1px_var(--color-blue)]")} data-pick-field={field.key} data-armed={armed || undefined} onFocus={() => { if (!armed) studio.setField(field.key); }}>
            <Select className={cx(INPUT, "w-full")} value={cur} data={{ param: field.key }} label={field.label}
              onChange={(v) => set(makeProfile(v || null, null, faces))}
              options={[{ value: "", label: field.faces ? (faces.length ? "No sketch" : sketches.length ? "Click a sketch or a face" : "Click a flat face") : sketches.length ? "Click a sketch" : "Draw a sketch first" }, ...sketches.map((f) => ({ value: f.id, label: f.name }))]} />
          </span>
          {field.faces && (faceItems.length || armed) ? (
            <PickField studio={studio} param={`${field.key}.faces`} armed={armed} items={faceItems} empty="Or click flat faces" prompt={cur ? "Click regions or flat faces in the model" : "Click a sketch or flat faces in the model"} onArm={arm}
              onClear={() => set(makeProfile(cur || null, chosen, []))} onRemove={(i) => studio.clearField(field.key, i)} />
          ) : null}
          {cur && all > 1 ? (
            <span className="flex items-center gap-1.5 text-xs text-ink-2" data-regions={chosen ? chosen.join(" ") : "all"}>
              <span className="flex-1 mono">{chosen ? `${used} of ${all} regions` : `All ${all} regions`}{armed ? <span className="font-sans">: click a region to choose</span> : ""}</span>
              {chosen ? <button type="button" className="btn sm ghost h-5 min-h-0 px-1" data-act="all-regions" onClick={() => set(makeProfile(cur, null, faces))}>All</button>
                : !armed ? <button type="button" className="btn sm ghost h-5 min-h-0 px-1" data-act="pick-regions" onClick={() => studio.setField(field.key)}>Choose</button> : null}
            </span>
          ) : null}
        </span>
      );
      break;
    }
    case "plane": {
      const items = heldItems(field, value, names);
      const now = items[0]?.key;
      control = (
        <span className="flex flex-col gap-1 min-w-0">
          <PickField studio={studio} param={field.key} armed={armed} items={items} empty="Select a plane or planar face" prompt={prompt} onArm={arm} single />
          <span className={cx(PLANE_SEG, "self-start")}>{(Object.keys(DEFAULT_PLANES) as DefaultPlaneId[]).map((id) => <button key={id} type="button" data-plane={id} className={cx(now === `plane:${id}` && "on")} onClick={() => studio.fillField(field.key, { kind: "plane", plane: id, point: [0, 0, 0] })}>{DEFAULT_PLANES[id].title}</button>)}</span>
        </span>
      );
      break;
    }
    case "refs": {
      const refs = targetsIn(value);
      const items = heldItems(field, value, names);
      control = <PickField studio={studio} param={field.key} armed={armed} items={items} empty={`Click here, then ${describeKinds(pickKindsFor(field))}`} prompt={prompt} onArm={arm} onClear={() => studio.clearField(field.key)} onRemove={(i) => studio.clearField(field.key, i)} single={field.single} />;
      if (field.planes) {
        // the default planes are often behind the model: offer them as buttons too
        const add = (id: DefaultPlaneId) => { const t = { kind: "plane", plane: id }; set(field.single ? t : [...refs.filter((r) => !(r.kind === "plane" && r.plane === id)), t]); };
        control = (
          <span className="flex flex-col gap-1 min-w-0">
            {control}
            <span className={cx(PLANE_SEG, "self-start")}>{(Object.keys(DEFAULT_PLANES) as DefaultPlaneId[]).map((id) => <button key={id} type="button" data-plane={id} className={cx(refs.some((r) => r.kind === "plane" && r.plane === id) && "on")} onClick={() => add(id)}>{DEFAULT_PLANES[id].title}</button>)}</span>
          </span>
        );
      }
      break;
    }
    case "features": {
      const me = features.findIndex((f) => f.id === draftId);
      const ids = Array.isArray(value) ? (value as string[]) : [];
      const offered = features.filter((f, i) => (me < 0 || i < me) && (!field.types || field.types.includes(f.featureType)) && !(field.exclude || []).includes(f.featureType));
      control = (
        <span className="flex flex-col max-h-32 overflow-y-auto rounded-sm border border-line bg-panel py-0.5" data-param={field.key}>
          {offered.length ? offered.map((f) => {
            const at = ids.indexOf(f.id);
            return (
              <button key={f.id} type="button" data-feature-option={f.id} aria-pressed={at >= 0} className={cx("appearance-none border-0 m-0 [font-family:inherit] text-sm flex items-center gap-1.5 h-6 text-left px-1.5 cursor-pointer", at >= 0 ? "bg-sel text-ink" : "bg-transparent text-ink-2 hover:bg-sel-soft")}
                onPointerEnter={() => studio.setHoverFeature(f.id)} onPointerLeave={() => studio.setHoverFeature(null)}
                onClick={() => set(at >= 0 ? ids.filter((x) => x !== f.id) : [...ids, f.id])}>
                <span className="w-3 font-mono text-xs text-ink-3">{at >= 0 ? at + 1 : ""}</span><span className="truncate">{f.name}</span>
              </button>
            );
          }) : <span className="px-1.5 text-ink-3">Nothing above this feature to choose.</span>}
        </span>
      );
      break;
    }
    case "document": {
      const docs = studio.host.docs.filter((d) => field.docTypes.includes(d.docType));
      const title = (path: string) => (path.split("/").pop() || path).replace(/\.[^.]+$/, "");
      control = (
        <Select className={cx(INPUT, "w-full")} value={typeof value === "string" ? value : ""} data={{ param: field.key }} label={field.label} onChange={(v) => set(v || null)}
          options={[{ value: "", label: docs.length ? "Choose…" : "The project has none" }, ...docs.map((d) => ({ value: d.docId, label: title(d.path) }))]} />
      );
      break;
    }
    case "bodies": {
      const items = heldItems(field, value, names);
      control = <PickField studio={studio} param={field.key} armed={armed} items={items} empty="Every part" prompt={prompt} onArm={arm} onClear={() => studio.clearField(field.key)} onRemove={(i) => studio.clearField(field.key, i)} />;
      break;
    }
  }
  // a row of choices too long for the column beside the label goes under it, the full width of the pane
  // and so does a list of picks: chips need the room
  const wide = (field.kind === "enum" && field.options.length <= 4 && field.options.reduce((n, o) => n + o.label.length + 3, 0) > 22) || field.kind === "features"
    || field.kind === "bodies" || field.kind === "profile" || (field.kind === "refs" && !field.single);
  return (
    <label className={wide ? "flex flex-col gap-0.5 min-w-0" : GRID_ROW} data-field={field.key} onClick={(ev) => { if (field.kind !== "text") ev.preventDefault(); }}>
      <span className={wide ? "text-ink-2 truncate leading-5" : GRID_LABEL} {...tip}>{field.label}<MarkOf m={mark} /></span>
      {control}
    </label>
  );
}

// remembered for the session: a person who opened More options once wants to see them
let moreOpen = false;

function MoreOptions({ count, children }: { count: number; children: React.ReactNode }) {
  const [open, setOpen] = useState(moreOpen);
  return (
    <div className="flex flex-col gap-2" data-more={open ? "open" : "shut"}>
      <button type="button" className="appearance-none bg-transparent border-0 m-0 p-0 [font-family:inherit] text-sm flex items-center gap-1.5 h-6 text-ink-2 hover:text-ink cursor-pointer text-left" aria-expanded={open} data-more-toggle
        onClick={() => { moreOpen = !open; setOpen(!open); }}>
        <span className={cx("ktw", !open && "shut")} aria-hidden="true" />
        <span>More options</span>
        {count && !open ? <span className="pill info" data-more-badge={count} {...tipHandlers({ title: `${count} set`, hint: "Options in here are not as a new feature has them." })}>{count} set</span> : null}
      </button>
      {open ? children : null}
    </div>
  );
}

/**
 * The cause of a failed feature in plain words, with what to do about it, and the kernel's text behind Details
 * (DESIGN 3.4).  `editing`: the feature's own form is open (Edit is not offered, Re-pick arms the field).
 */
export function FailureCallout({ studio, featureId, editing }: { studio: PartStudio; featureId: string; editing: boolean }) {
  const report = useStudio(studio, (s) => s.reports[featureId]);
  const canEdit = useStudio(studio, (s) => s.canEdit);
  const feature = useStudio(studio, (s) => (s.editing?.draft.id === featureId ? s.editing.draft : s.features.find((f) => f.id === featureId)));
  if (!report || report.status !== "error" || !feature) return null;
  const def = featureDef(feature.featureType);
  const f = explainFailure(report.message);
  const firstPick = def?.schema.find((x) => takesPicks(x) && (!x.visible || x.visible(feature.params)));
  const later = () => { if (studio.getState().editing) studio.cancelFeature(); };
  const repick = () => {
    if (!firstPick) return;
    if (!editing) studio.editFeature(featureId);
    const e = studio.getState().editing;
    const key = e && def ? (nextEmptyField(def.schema, e.draft.params) || firstPick.key) : firstPick.key;
    studio.setField(key);
  };
  const btn = "btn sm h-6 min-h-0 px-2";
  return (
    <div className="callout err m-0 flex flex-col gap-1.5 text-sm" role="alert" data-feature-error={featureId}>
      <span className="flex items-start gap-1.5"><span className="flex-none" aria-label="Error"><CadIcon id="ui:error" size={16} /></span><span className="flex-1 min-w-0" data-failure-says>{f.says}</span></span>
      <span className="flex flex-wrap gap-1" data-failure-actions>
        {firstPick && canEdit ? <button type="button" className={btn} data-fix="repick" {...tipHandlers({ title: "Re-pick", hint: "Choose the geometry again: the field listens for clicks in the model." })} onClick={repick}>Re-pick</button> : null}
        {!editing && canEdit ? <button type="button" className={btn} data-fix="edit" onClick={() => studio.editFeature(featureId)}>Edit</button> : null}
        {canEdit ? <button type="button" className={btn} data-fix="suppress" {...tipHandlers({ title: "Suppress", hint: "Leave the feature out of the model, and keep it in the list to fix later." })} onClick={() => { later(); const doc = studio.doc; if (doc) { const c = suppressItems(doc, [featureId], true); if (c.length) studio.commit(c); } }}>Suppress</button> : null}
        <button type="button" className={btn} data-fix="rollback" {...tipHandlers({ title: "Roll back here", hint: "Put the rollback bar above this feature, so the model is built as far as the feature before it." })} onClick={() => { later(); studio.rollTo(featureId); }}>Roll back here</button>
        <button type="button" className={btn} data-show-problem {...tipHandlers({ title: "Show", hint: "Zoom to what the feature made, or to where it would be." })} onClick={() => studio.zoomToFeature(featureId)}>Show</button>
      </span>
      {f.details ? (
        <details className="text-xs text-ink-2" data-failure-details>
          <summary className="cursor-pointer select-none">Details</summary>
          <pre className="m-0 mt-1 whitespace-pre-wrap break-words font-mono text-xs text-ink-2">{f.details}</pre>
        </details>
      ) : null}
    </div>
  );
}

let configTick = 0;
const subscribeConfig = (fn: () => void): (() => void) => subscribeViewConfiguration(() => { configTick++; fn(); });
const NO_MARKS = new Map<string, ConfigMark>();
function marksFor(studio: PartStudio, featureId: string | undefined): Map<string, ConfigMark> {
  const doc = studio.doc;
  if (!doc || !featureId) return NO_MARKS;
  const inputs = configInputsOf(doc);
  return inputs.length ? configMarks(inputs, featureId, viewChoice(studio)) : NO_MARKS;
}

export function FeatureDialog({ studio }: { studio: PartStudio }) {
  const editing = useStudio(studio, (s) => s.editing);
  const report = useStudio(studio, (s) => (s.editing ? s.reports[s.editing.draft.id] : undefined));
  const later = useStudio(studio, (s) => (s.editing && !s.editing.isNew ? s.features.findIndex((f) => f.id === s.editing!.draft.id) < s.rollback - 1 : false));
  const body = useRef<HTMLDivElement>(null);
  // the configuration in view: which fields an input's table drives (marked, and saying which input)
  useSyncExternalStore(subscribeConfig, () => configTick);
  useStudio(studio, (s) => s.features);   // a new list on every change of the document
  const marks = marksFor(studio, editing?.draft.id);
  // a new sketch that waits for its plane has the sketch's own form (SketchDialog.tsx)
  if (!editing || awaitsPlane({ editing })) return null;
  const def = featureDef(editing.draft.featureType);
  const params = editing.draft.params;
  const failed = !!report && report.status === "error";
  // a new feature that has not been given its geometry yet is not in error: it is waiting, and says for what
  const waiting = failed && editing.isNew && !!def && nextEmptyField(def.schema, params) !== null;
  // a feature with a box of its own (feature-extras.tsx) leaves out the fields the box draws
  const extra = FEATURE_EXTRAS[editing.draft.featureType];
  const schema = def ? (extra?.replaces ? def.schema.filter((f) => !extra.replaces!.includes(f.key)) : def.schema) : [];
  const { groups, changed } = def ? fieldGroups(schema, params, def.defaults() as JsonObject) : { groups: [], changed: [] };
  const box = (g: (typeof groups)[number]) => (
    <PaneBox key={g.id} title={g.title} attrs={{ "data-box": g.id }}
      check={g.toggle ? { key: g.toggle.key, on: !!params[g.toggle.key], set: (on) => studio.setDraft({ params: { [g.toggle!.key]: on } }), hint: g.toggle.hint } : undefined}>
      {g.fields.map((f) => <Field key={f.key} studio={studio} field={f} params={params} mark={marks.get(f.key)} />)}
    </PaneBox>
  );
  const main = groups.filter((g) => !g.advanced), more = groups.filter((g) => g.advanced);
  return (
    <DialogShell className="cad-dialog" iconId={`f:${editing.draft.featureType}`} icon={def?.icon} name={editing.draft.name} type={def ? `${def.title}${editing.isNew ? "" : " · editing"}` : editing.draft.featureType}
      onName={(name) => studio.setDraft({ name })} attrs={{ "data-feature": editing.draft.featureType }}
      onAccept={() => studio.acceptFeature()} onCancel={() => studio.cancelFeature()} acceptAttrs={{ "data-accept": true }} cancelAttrs={{ "data-cancel": true }}
      acceptTip={{ title: "Accept", shortcut: "Enter", hint: "Keep the feature as it is previewed." }} cancelTip={{ title: "Cancel", shortcut: "Esc", hint: "Close and change nothing." }}
      onKeyDown={(ev) => {
        // Esc puts the listening field down first, then cancels
        if (ev.key === "Escape") { ev.preventDefault(); ev.stopPropagation(); if (editing.field) studio.setField(null); else studio.cancelFeature(); }
      }}
      top={(failed && !waiting) || marks.get("suppressed") ? <>
        {failed && !waiting ? <FailureCallout studio={studio} featureId={editing.draft.id} editing /> : null}
        {marks.get("suppressed") ? <div className="callout m-0 text-sm" data-configured-suppressed={marks.get("suppressed")!.input}>{marks.get("suppressed")!.value === "true" ? "Suppressed" : "Not suppressed"} in {marks.get("suppressed")!.option}, by the configuration input {marks.get("suppressed")!.input}.</div> : null}
      </> : null}
      footNote={editing.field ? <span data-listening={editing.field}>Listening</span> : null}
      extra={later ? (
        <button type="button" className={cx("btn sm ghost flex-none h-6 min-h-0 px-1.5 text-xs", editing.final && "on")} aria-pressed={!!editing.final} data-final {...tipHandlers({ title: "Final", hint: "Show the finished model, with every later feature built, instead of the model as far as this feature." })} onClick={() => studio.setFinal(!editing.final)}>Final</button>
      ) : null}>
      <div ref={body} className="contents">
        {def ? main.map(box) : <p className="note m-0">This Junction does not know the feature type “{editing.draft.featureType}”.</p>}
        {def && extra ? extra.render(studio) : null}
        {more.length ? <MoreOptions count={changed.length}>{more.map(box)}</MoreOptions> : null}
        {report && report.info && !failed ? <p className="note m-0 text-sm" role="status" data-feature-info>{report.info}</p> : null}
        {report && report.message && (waiting || !failed) ? (
          <div className={cx("callout m-0 text-sm", !waiting && "warn")} role="status" data-waiting={waiting || undefined}>{report.message}</div>
        ) : null}
      </div>
    </DialogShell>
  );
}
