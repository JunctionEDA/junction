// The Simulation panel: structural studies of the part studio (simulation/).  A study is what is held
// (constraints), what pushes (loads) and how fine the mesh is; it is stored in the document as a "study" item
// (simulation/study.ts) and worked out by the worker when Run is pressed (simulation/session.ts).  An entry takes
// its faces straight from the model (its Pick button: click faces, Esc or Done ends), or from what is selected
// ("Use selection", or the Add list with faces selected); hovering an entry lights its faces.  The answer is
// drawn in the model (viewport/fieldshow.tsx: the colour map of the chosen field or mode, the deformed shape, the
// marks of the loads and the held faces, the largest stress and deflection) and given in numbers here.
import { useEffect, useState } from "react";
import { cx } from "../../../shared/util";
import { Select } from "../../../shared/components/Select";
import { definePanel } from "../core/tool";
import { mm, num } from "../inspect/measure-format";
import { useStore } from "../inspect/store";
import { simulationOf, type ShownResult, type SimulationSession } from "../simulation/session";
import { addStudy, CONSTRAINT_TYPES, DEFAULT_ELEMENTS, editStudy, LOAD_TYPES, MAX_ELEMENTS, newEntry, removeStudy, studiesOf, type ConstraintType, type FaceRef, type LoadType, type StudyItem } from "../simulation/study";
import { useStudio } from "../ui/hooks";
import { type PartStudio } from "../ui/studio";
import { studioExtensions } from "../ui/extensions";
import { fieldShowOf, legendNumber } from "../viewport/fieldshow";
import { pickKey, type Pick } from "../viewport/modelview";
import { FIELDS, simulationSource, studyMarks } from "./_sim-source";
import { CELL_INPUT, EmptyLine, PaneActions, PaneBody, PropGroup, PropRow, StateDot } from "./_grid";

const TITLES: { [k: string]: string } = { fixed: "Fixed", sliding: "Sliding", direction: "Held in one direction", force: "Force", pressure: "Pressure", bearing: "Bearing load", moment: "Moment", gravity: "Gravity" };
const HINTS: { [k: string]: string } = {
  fixed: "The faces cannot move at all", sliding: "The faces slide in their own plane and cannot leave it", direction: "The faces cannot move along one direction",
  force: "Newtons in all, spread evenly over the faces", pressure: "MPa, pushing into the material", bearing: "Newtons, pressed onto the side of a round face that faces the force", moment: "Newton metres about the faces' centre", gravity: "m/s² on every part's own weight",
};
const VECTORS: { [k: string]: { key: "force" | "moment" | "acceleration" | "direction"; unit: string } } = { force: { key: "force", unit: "N" }, bearing: { key: "force", unit: "N" }, moment: { key: "moment", unit: "N·m" }, gravity: { key: "acceleration", unit: "m/s²" }, direction: { key: "direction", unit: "" } };
const sig = (v: number, digits = 4): string => (Number.isFinite(v) ? String(Number(v.toPrecision(digits))) : "–");
/** X, Y, Z of a force, with what is a rounding error beside the largest of them written as 0 */
const reaction = (f: number[]): string[] => { const top = Math.max(...f.map(Math.abs)); return f.map((v) => (Math.abs(v) < top * 1e-6 ? "0" : sig(v, 3))); };
const at = (p: number[]): string => p.map((v) => num(v, 2)).join(", ");
const facePick = (f: FaceRef): Pick => ({ kind: "face", body: f.body, name: f.name, point: [0, 0, 0] });

type Entry = { id: string; type: string; faces?: FaceRef[]; [k: string]: unknown };

// Keep the viewport's map in step with the study's answer, whether the panel is open or not.
studioExtensions.push((studio) => {
  const sim = simulationOf(studio), show = fieldShowOf(studio);
  let shownResult: ShownResult | null = null, shownKey = "";
  const update = () => {
    const s = sim.getState(), study = sim.current();
    const r = s.result && study && s.of === study.id ? s.result : null;
    if (!r) { if (shownResult) { shownResult = null; shownKey = ""; show.setSource("simulation", null); } return; }
    const key = JSON.stringify([s.field, s.mode, study ? [study.constraints, study.loads, study.kind] : null]);
    if (r === shownResult && key === shownKey) return;
    const fresh = r !== shownResult;
    shownResult = r; shownKey = key;
    show.setSource("simulation", simulationSource(study, r, r.field || s.field, r.mode ?? s.mode), { front: fresh });
  };
  const offSim = sim.subscribe(update), offStudio = studio.subscribe(update);
  return () => { offSim(); offStudio(); };
});

// ---------------------------------------------------------------- the panel
/** A number that is committed when the cell is left or Enter is pressed. */
function NumberCell({ value, onCommit, label, disabled, unit }: { value: number; onCommit(v: number): void; label: string; disabled?: boolean; unit?: string }) {
  return <>
    <input key={String(value)} type="number" className={CELL_INPUT} defaultValue={String(value)} aria-label={label} title={label} disabled={disabled}
      onBlur={(e) => { const v = Number(e.target.value); if (e.target.value !== "" && Number.isFinite(v) && v !== value) onCommit(v); }}
      onKeyDown={(e) => { if (e.key === "Enter") (e.target as HTMLInputElement).blur(); }} />
    {unit ? <span className="flex-none text-ink-3 pr-1">{unit}</span> : null}
  </>;
}

/** A small word button inside a grid row or a group's caption. */
export function CellButton({ title, onClick, disabled, on, attrs, children }: { title?: string; onClick(): void; disabled?: boolean; on?: boolean; attrs?: { [k: string]: string | number | boolean | undefined }; children: React.ReactNode }) {
  return (
    <button type="button" className={cx("appearance-none m-0 flex-none h-[18px] px-1 border rounded-none text-xs leading-none cursor-pointer disabled:cursor-default disabled:opacity-40",
      on ? "border-accent bg-tb-on-hover text-ink" : "border-line bg-panel text-ink-2 hover:border-accent hover:bg-tb-hover")}
      title={title} aria-pressed={on === undefined ? undefined : on} disabled={disabled} onClick={(ev) => { ev.stopPropagation(); onClick(); }} {...attrs}>{children}</button>
  );
}

interface Picking { list: "constraints" | "loads"; id: string }

function EntryRows({ studio, study, list, entry, canEdit, picked, picking, setPicking, hover }: { studio: PartStudio; study: StudyItem; list: "constraints" | "loads"; entry: Entry; canEdit: boolean; picked: FaceRef[]; picking: boolean; setPicking(on: boolean): void; hover(on: boolean): void }) {
  const change = (edit: (e: Entry) => void) => { if (studio.doc) studio.commit(editStudy(studio.doc, study.id, (s) => { const e = (s[list] as unknown as Entry[]).find((x) => x.id === entry.id); if (e) edit(e); })); };
  const remove = () => { if (picking) setPicking(false); if (studio.doc) studio.commit(editStudy(studio.doc, study.id, (s) => { s[list] = (s[list] as unknown as Entry[]).filter((x) => x.id !== entry.id) as never; })); };
  const faces = entry.faces || [], vector = VECTORS[entry.type], value = vector ? ((entry[vector.key] as number[] | undefined) || [0, 0, 0]) : null;
  const types = list === "constraints" ? CONSTRAINT_TYPES : LOAD_TYPES.filter((t) => (entry.type === "gravity") === (t === "gravity"));
  return (
    <div role="listitem" className={cx("border-b border-line", picking && "shadow-[inset_2px_0_0_var(--color-blue)] bg-sel-soft/40")} data-entry={entry.id} data-type={entry.type} data-picking={picking ? "1" : undefined}
      onMouseEnter={() => hover(true)} onMouseLeave={() => hover(false)}>
      <PropRow label={<span title={HINTS[entry.type]}>{TITLES[entry.type]}</span>} sans attrs={{ "data-entry-head": entry.id }}>
        <Select className="input h-[20px] min-h-0 py-0 text-sm flex-1 min-w-0 border-0 rounded-none bg-transparent" value={entry.type} disabled={!canEdit || types.length < 2} label="Kind" title={HINTS[entry.type]}
          options={types.map((t) => ({ value: t, label: TITLES[t] }))} onChange={(t) => change((e) => { Object.assign(e, { ...newEntry(t as ConstraintType | LoadType, e.faces || []), id: e.id }); })} />
        <CellButton title="Remove" onClick={remove} disabled={!canEdit} attrs={{ "aria-label": `Remove ${TITLES[entry.type]}` }}>×</CellButton>
      </PropRow>
      {entry.type !== "gravity" ? (
        <PropRow label="Faces" minor sans>
          <button type="button" className={cx("flex-1 min-w-0 truncate text-left bg-transparent border-0 p-0 cursor-pointer", !faces.length && "text-err")} title="Select these faces in the model" data-faces={faces.length}
            onClick={() => studio.select(faces.map(facePick))}>{faces.length ? `${faces.length} face${faces.length === 1 ? "" : "s"}` : "None yet"}</button>
          <CellButton title={picking ? "Stop taking faces (Esc)" : "Click faces in the model to add or take them out"} on={picking} disabled={!canEdit} onClick={() => setPicking(!picking)} attrs={{ "data-pick-faces": entry.id }}>{picking ? "Done" : "Pick"}</CellButton>
          <CellButton title={picked.length ? "Put it on the faces selected in the model" : "Select faces in the model first"} disabled={!canEdit || !picked.length} onClick={() => change((e) => { e.faces = picked; })} attrs={{ "data-use-selection": true }}>Use selection</CellButton>
        </PropRow>
      ) : null}
      {picking ? <div className="pl-[30px] pr-1 py-0.5 text-xs text-ink-2" role="status">Click faces in the model to add them, or a chosen one to take it out. Esc ends.</div> : null}
      {vector && value ? (["X", "Y", "Z"] as const).map((axis, i) => (
        <PropRow key={axis} label={axis} minor title={HINTS[entry.type]}>
          <NumberCell value={value[i]} disabled={!canEdit} unit={vector.unit} label={`${TITLES[entry.type]} ${axis}${vector.unit ? `, ${vector.unit}` : ""}`} onCommit={(v) => change((e) => { const next = [...value]; next[i] = v; e[vector.key] = next; })} />
        </PropRow>
      )) : null}
      {entry.type === "pressure" ? (
        <PropRow label="Pressure" minor title={HINTS.pressure}>
          <NumberCell value={typeof entry.pressure === "number" ? entry.pressure : 0} disabled={!canEdit} unit="MPa" label="Pressure, MPa" onCommit={(v) => change((e) => { e.pressure = v; })} />
        </PropRow>
      ) : null}
    </div>
  );
}

function Row({ label, value, title, onClick, on, attrs }: { label: string; value: string; title?: string; onClick?(): void; on?: boolean; attrs?: { [k: string]: string | number | boolean | undefined } }) {
  return <PropRow label={on ? <span className="font-semibold">{label}</span> : label} title={title} onClick={onClick} attrs={{ "data-key": label, ...(on ? { "aria-selected": true, "data-on": "1" } : {}), ...attrs }}>{on ? <span className="font-semibold">{value}</span> : value}</PropRow>;
}

/** Take faces for an entry straight from the model while `picking` is set. */
function usePickFaces(studio: PartStudio, study: StudyItem | null, picking: Picking | null, stop: () => void): void {
  useEffect(() => {
    if (!picking || !study) return;
    const view = studio.view;
    const take = (p: Pick | null): boolean => {
      if (!p || p.kind !== "face" || !studio.doc) return true;   // a click on nothing, or not a face, is swallowed
      const face: FaceRef = { body: p.body, name: p.name };
      studio.commit(editStudy(studio.doc, study.id, (s) => {
        const e = (s[picking.list] as unknown as Entry[]).find((x) => x.id === picking.id); if (!e) return;
        const now = e.faces || [];
        e.faces = now.some((f) => f.body === face.body && f.name === face.name) ? now.filter((f) => !(f.body === face.body && f.name === face.name)) : [...now, face];
      }));
      return true;
    };
    view.pickTaker = take;
    view.setFilter(["face"]);
    const onKey = (ev: KeyboardEvent) => { if (ev.key === "Escape") { ev.preventDefault(); ev.stopPropagation(); stop(); } };
    window.addEventListener("keydown", onKey, true);
    return () => {
      if (view.pickTaker === take) view.pickTaker = null;
      if (!studio.getState().editing) view.setFilter(null);
      window.removeEventListener("keydown", onKey, true);
    };
  }, [studio, study?.id, picking?.list, picking?.id]);   // eslint-disable-line react-hooks/exhaustive-deps
}

function Results({ studio, sim, r, field, mode, busy }: { studio: PartStudio; sim: SimulationSession; r: ShownResult; field: string; mode: number; busy: boolean }) {
  const show = fieldShowOf(studio);
  const front = useStore(show, (x) => x.front);
  const bodies = useStudio(studio, (x) => x.bodies);
  const name = (id: string): string => bodies.find((b) => b.id === id)?.name || id;
  const onModel = front === "simulation";
  const tone = r.quality.level === "good" ? "ok" : r.quality.level === "fair" ? "warn" : "err";
  const yields = r.materials.filter((m) => m.yield);
  return (
    <PropGroup id="sim-results" title="Results" attrs={{ "data-results": r.kind }}
      right={<label className="flex items-center gap-1 text-ink-2" title="Colour the model by the result"><input type="checkbox" className="m-0 accent-blue" checked={onModel} data-sim-show onChange={(e) => show.showOwner(e.target.checked ? "simulation" : null)} />Show in model</label>}>
      {r.kind === "static" && r.max ? <>
        <PropRow label="Colour by" sans>
          <Select className="input h-[20px] min-h-0 py-0 text-sm w-full border-0 rounded-none bg-transparent" value={field} disabled={busy} label="Colour the model by" data={{ "sim-field": field }}
            options={FIELDS.map((f) => ({ value: f.id, label: f.label, disabled: f.id === "safety" && !yields.length, title: f.id === "safety" && !yields.length ? "Give the parts a material with a yield strength" : undefined }))}
            onChange={(v) => { show.showOwner("simulation"); void sim.run({ field: v }); }} />
        </PropRow>
        <Row label="Largest stress" value={`${sig(r.max.vonMises.value)} MPa`} title={`Von Mises, on ${name(r.max.vonMises.body)}${r.max.vonMises.face ? ` (${r.max.vonMises.face})` : ""} at ${at(r.max.vonMises.at)}`} />
        <Row label="Largest deflection" value={mm(r.max.displacement.value)} title={`On ${name(r.max.displacement.body)} at ${at(r.max.displacement.at)}`} />
        {r.max.safety ? <Row label="Lowest safety factor" value={r.max.safety.value >= 1000 ? "over 1000" : sig(r.max.safety.value, 3)} title={`Yield strength over stress, on ${name(r.max.safety.body)} at ${at(r.max.safety.at)}`} /> : null}
        {(r.reactions || []).map((x, i) => <Row key={x.constraint} label={`Reaction ${i + 1}`} value={`${reaction(x.force).join(", ")} N`} title={`What the ${TITLES[x.type] || x.type} constraint holds back, X Y Z`} />)}
      </> : null}
      {r.kind === "modal" && r.frequencies ? r.frequencies.map((f, i) => (
        <Row key={i} label={`Mode ${i + 1}`} value={`${sig(f, 5)} Hz`} on={mode === i} title="Show this mode in the model" attrs={{ "data-mode": i }}
          onClick={() => { show.showOwner("simulation"); if (mode !== i || !onModel) void sim.run({ mode: i }); }} />
      )) : null}
      {r.scale !== undefined ? <Row label="Deformed scale" value={r.kind === "modal" ? `largest ${legendNumber(r.scale)} mm` : `×${legendNumber(r.scale)}`} title="How much larger than the real movement the deformed shape is drawn" /> : null}
      <Row label="Elements" value={`${r.solver.elements} (${num(r.solver.cell, 2)} mm)`} title={`${r.solver.unknowns} unknowns, ${r.solver.iterations} iterations, ${num(r.solver.ms.total / 1000, 1)} s`} />
      <PropRow label="Mesh quality" sans title={r.quality.hint} attrs={{ "data-quality": r.quality.level }}>
        <StateDot tone={tone} /><span className="truncate">{r.quality.level === "good" ? "Good" : r.quality.level === "fair" ? "Fair" : "Coarse"}</span>
      </PropRow>
      {r.quality.level !== "good" ? <div className="pl-[18px] pr-1 py-0.5 text-xs text-ink-2 border-b border-line-soft">{r.quality.hint}</div> : null}
      {r.kind === "static" && r.max?.safety && r.max.safety.value < 1 ? <div className="flex items-center gap-1 pl-[18px] pr-1 py-0.5 text-xs text-err border-b border-line-soft" role="alert"><StateDot tone="err" />The stress is over the yield strength: the part would bend for good.</div> : null}
      {r.kind === "modal" && r.free ? <div className="pl-[18px] pr-1 py-0.5 text-xs text-ink-2 border-b border-line-soft">{r.free} rigid motion{r.free === 1 ? " is" : "s are"} free; their zero frequencies are left out.</div> : null}
      {r.warnings.map((w, i) => <div key={i} className="flex items-center gap-1 pl-[18px] pr-1 py-0.5 text-xs text-ink-2 border-b border-line-soft"><StateDot tone="warn" />{w}</div>)}
    </PropGroup>
  );
}

function Simulation({ studio }: { studio: PartStudio }) {
  const sim = simulationOf(studio);
  const s = useStore(sim, (x) => x);
  useStudio(studio, (x) => x.features);   // the document changed
  useStudio(studio, (x) => x.units);
  const canEdit = useStudio(studio, (x) => x.canEdit);
  const selection = useStudio(studio, (x) => x.selection);
  const [adding, setAdding] = useState("");
  const [picking, setPicking] = useState<Picking | null>(null);
  const [hovered, setHovered] = useState<string | null>(null);
  const doc = studio.doc, studies = studiesOf(doc), study = sim.current();
  const picked: FaceRef[] = selection.filter((p) => p.kind === "face").map((p) => { const f = p as { body: string; name: string }; return { body: f.body, name: f.name }; });
  const r = s.result && study && s.of === study.id ? s.result : null;
  const constraints = ((study?.constraints || []) as unknown as Entry[]), loads = ((study?.loads || []) as unknown as Entry[]);
  const all = [...constraints, ...loads];
  const pickingEntry = picking ? all.find((e) => e.id === picking.id) || null : null;
  const hoverEntry = hovered ? all.find((e) => e.id === hovered) || null : null;

  usePickFaces(studio, study, pickingEntry ? picking : null, () => setPicking(null));
  // the faces of the entry being picked for, and of the one under the pointer, in the model
  const strongKey = pickingEntry ? JSON.stringify(pickingEntry.faces || []) : "", softKey = hoverEntry && hoverEntry !== pickingEntry ? JSON.stringify(hoverEntry.faces || []) : "";
  useEffect(() => {
    const strong = pickingEntry ? (pickingEntry.faces || []).map(facePick) : [], soft = hoverEntry && hoverEntry !== pickingEntry ? (hoverEntry.faces || []).map(facePick) : [];
    studio.view.setPaneMarks(strong, soft.filter((p) => !strong.some((q) => pickKey(q) === pickKey(p))));
  }, [studio, strongKey, softKey]);   // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => () => studio.view.setPaneMarks([], []), [studio]);
  // the study's marks stay in the model while it is set up here
  const marksKey = study ? JSON.stringify([study.id, study.kind, study.constraints, study.loads]) : "";
  useEffect(() => {
    const show = fieldShowOf(studio);
    show.setSetupMarks("simulation", studyMarks(sim.current(), null));
    return () => show.setSetupMarks("simulation", null);
  }, [studio, marksKey]);   // eslint-disable-line react-hooks/exhaustive-deps

  const create = (kind: "static" | "modal") => { if (!doc) return; const { changes, id } = addStudy(doc, kind); studio.commit(changes); sim.show(id); };
  const edit = (fn: (x: StudyItem) => void) => { if (doc && study) studio.commit(editStudy(doc, study.id, fn)); };
  const add = (type: string) => {
    setAdding("");
    if (!type || !study) return;
    if (study.kind === "modal" && !(CONSTRAINT_TYPES as readonly string[]).includes(type)) return;   // a frequency study has no loads
    const entry = newEntry(type as ConstraintType | LoadType, picked);
    const list = (CONSTRAINT_TYPES as readonly string[]).includes(type) ? "constraints" : "loads";
    edit((x) => { (list === "constraints" ? x.constraints : x.loads).push(entry); });
    // nothing was selected: start taking faces for it straight away
    if (!picked.length && type !== "gravity") setPicking({ list, id: String(entry.id) });
  };
  const settings = (study?.settings || {}) as { elements?: number; modes?: number };

  if (!study) return (
    <PaneBody attrs={{ "data-simulation": "none" }}>
      <EmptyLine>A study says what holds the model and what pushes on it, and works out the stress, the deflection and the safety factor, or the frequencies it rings at.</EmptyLine>
      <PaneActions>
        <CellButton disabled={!canEdit} onClick={() => create("static")} attrs={{ "data-new-study": "static" }}>New stress study</CellButton>
        <CellButton disabled={!canEdit} onClick={() => create("modal")} attrs={{ "data-new-study": "modal" }}>New modal study</CellButton>
      </PaneActions>
    </PaneBody>
  );

  const entryRows = (list: "constraints" | "loads", e: Entry) => (
    <EntryRows key={e.id} studio={studio} study={study} list={list} entry={e} canEdit={canEdit} picked={picked}
      picking={picking?.id === e.id} setPicking={(on) => setPicking(on ? { list, id: e.id } : null)}
      hover={(on) => setHovered((h) => (on ? e.id : h === e.id ? null : h))} />
  );
  return (
    <PaneBody attrs={{ "data-simulation": s.busy ? "busy" : r ? (s.stale ? "stale" : "ready") : "idle", "data-study": study.id }}>
      <PropGroup id="sim-study" title="Study"
        right={<>
          <CellButton title="New stress study" disabled={!canEdit} onClick={() => create("static")} attrs={{ "data-new-study": "static" }}>+</CellButton>
          <CellButton title="Delete this study" disabled={!canEdit} onClick={() => { if (doc) { setPicking(null); studio.commit(removeStudy(doc, study.id)); sim.clear(); } }} attrs={{ "aria-label": "Delete this study" }}>×</CellButton>
        </>}>
        <PropRow label="Study" sans>
          <Select className="input h-[20px] min-h-0 py-0 text-sm w-full border-0 rounded-none bg-transparent" value={study.id} label="Study" options={studies.map((x) => ({ value: x.id, label: x.name }))} onChange={(id) => { setPicking(null); sim.show(id); }} />
        </PropRow>
        <PropRow label="Kind" sans>
          <Select className="input h-[20px] min-h-0 py-0 text-sm w-full border-0 rounded-none bg-transparent" value={study.kind} disabled={!canEdit} label="Kind of study" data={{ "study-kind": study.kind }}
            options={[{ value: "static", label: "Stress (static)" }, { value: "modal", label: "Frequencies (modal)" }]} onChange={(k) => edit((x) => { x.kind = k === "modal" ? "modal" : "static"; })} />
        </PropRow>
        <PropRow label="Elements" title="How many elements the mesh aims for. More is sharper and slower." attrs={{ "data-key": "elements-setting" }}>
          <NumberCell value={settings.elements || DEFAULT_ELEMENTS[study.kind]} disabled={!canEdit} label="Number of elements" onCommit={(v) => edit((x) => { x.settings = { ...x.settings, elements: Math.max(500, Math.min(MAX_ELEMENTS[study.kind], Math.round(v))) }; })} />
        </PropRow>
        {study.kind === "modal" ? (
          <PropRow label="Modes" title="How many natural frequencies to find">
            <NumberCell value={settings.modes || 6} disabled={!canEdit} label="Number of modes" onCommit={(v) => edit((x) => { x.settings = { ...x.settings, modes: Math.max(1, Math.min(20, Math.round(v))) }; })} />
          </PropRow>
        ) : null}
      </PropGroup>

      <div role="list" aria-label="Constraints and loads">
        <PropGroup id="sim-held" title="Held" right={<span className="mono text-ink-3">{constraints.length || ""}</span>}>
          {constraints.map((c) => entryRows("constraints", c))}
          {!constraints.length ? <EmptyLine>{study.kind === "modal" ? "Nothing: the model rings free." : "Nothing yet. Add Fixed, then click the faces that are bolted or clamped."}</EmptyLine> : null}
        </PropGroup>
        {study.kind === "static" ? (
          <PropGroup id="sim-loads" title="Loads" right={<span className="mono text-ink-3">{loads.length || ""}</span>}>
            {loads.map((l) => entryRows("loads", l))}
            {!loads.length ? <EmptyLine>Nothing yet. Add a force or a pressure, then click the faces it pushes on.</EmptyLine> : null}
          </PropGroup>
        ) : null}
      </div>
      <PaneActions>
        <Select className="input h-6 text-xs flex-1 min-w-0" value={adding} disabled={!canEdit} label="Add a constraint or a load" data={{ add: "entry" }}
          options={[{ value: "", label: picked.length ? `Add on ${picked.length} selected face${picked.length === 1 ? "" : "s"}…` : "Add…" },
            ...CONSTRAINT_TYPES.map((t) => ({ value: t, label: TITLES[t], title: HINTS[t], group: "Held" })),
            ...(study.kind === "static" ? LOAD_TYPES.map((t) => ({ value: t, label: TITLES[t], title: HINTS[t], group: "Loads" })) : [])]}
          onChange={add} />
      </PaneActions>
      <PaneActions className="border-b border-line">
        <button type="button" className="btn sm primary" disabled={s.busy} data-run onClick={() => { setPicking(null); fieldShowOf(studio).showOwner("simulation"); void sim.run(); }}>{s.busy ? "Running…" : r && s.stale ? "Run again" : "Run"}</button>
        {s.busy ? <span className="spinner" aria-hidden /> : null}
        {r && s.stale && !s.busy ? <span className="flex items-center gap-1 text-xs text-ink-2"><StateDot tone="warn" />The model or the study changed since.</span> : null}
      </PaneActions>
      {s.error ? <div className="flex items-center gap-1 px-1.5 py-1 text-xs text-err border-b border-line" role="alert" data-error><StateDot tone="err" />{s.error}</div> : null}
      {r ? <Results studio={studio} sim={sim} r={r} field={r.field || s.field} mode={r.mode ?? s.mode} busy={s.busy} /> : null}
    </PaneBody>
  );
}

export default definePanel({
  id: "simulation", title: "Simulation", side: "right", order: 25, open: false,
  count: (studio) => studiesOf(studio.doc).length || null,
  render: (studio) => <Simulation studio={studio} />,
});
