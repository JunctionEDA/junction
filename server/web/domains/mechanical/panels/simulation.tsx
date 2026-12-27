// The Simulation panel: structural studies of the part studio (simulation/).  A study is what is held
// (constraints), what pushes (loads) and how fine the mesh is; it is stored in the document as a "study" item
// (simulation/study.ts) and worked out by the worker when Run is pressed (simulation/session.ts).  Faces are
// given the way the rest of the part studio gives them to a command: select them in the model, then add the
// constraint or load, or press an entry's "Use selection".  The answer is numbers here: the largest stress and
// deflection and where, the lowest safety factor, the reactions, the frequencies.
import { useState } from "react";
import { cx } from "../../../shared/util";
import { Select } from "../../../shared/components/Select";
import { definePanel } from "../core/tool";
import { mm, num } from "../inspect/measure-format";
import { useStore } from "../inspect/store";
import { simulationOf } from "../simulation/session";
import { addStudy, CONSTRAINT_TYPES, DEFAULT_ELEMENTS, editStudy, LOAD_TYPES, MAX_ELEMENTS, newEntry, removeStudy, studiesOf, type ConstraintType, type FaceRef, type LoadType, type StudyItem } from "../simulation/study";
import { useStudio } from "../ui/hooks";
import type { PartStudio } from "../ui/studio";
import type { Pick } from "../viewport/modelview";

const TITLES: { [k: string]: string } = { fixed: "Fixed", sliding: "Sliding", direction: "Held in one direction", force: "Force", pressure: "Pressure", bearing: "Bearing load", moment: "Moment", gravity: "Gravity" };
const HINTS: { [k: string]: string } = {
  fixed: "The faces cannot move at all", sliding: "The faces slide in their own plane and cannot leave it", direction: "The faces cannot move along one direction",
  force: "Newtons in all, spread evenly over the faces", pressure: "MPa, pushing into the material", bearing: "Newtons, pressed onto the side of a round face that faces the force", moment: "Newton metres about the faces' centre", gravity: "m/s² on every part's own weight",
};
const VECTORS: { [k: string]: { key: "force" | "moment" | "acceleration" | "direction"; unit: string } } = { force: { key: "force", unit: "N" }, bearing: { key: "force", unit: "N" }, moment: { key: "moment", unit: "N·m" }, gravity: { key: "acceleration", unit: "m/s²" }, direction: { key: "direction", unit: "" } };
const sig = (v: number, digits = 4): string => (Number.isFinite(v) ? String(Number(v.toPrecision(digits))) : "–");
const at = (p: number[]): string => p.map((v) => num(v, 2)).join(", ");

/** A number that is committed when the field is left or Enter is pressed. */
function NumberField({ value, onCommit, label, disabled, className }: { value: number; onCommit(v: number): void; label: string; disabled?: boolean; className?: string }) {
  return (
    <input key={String(value)} type="number" className={cx("input mono h-6 text-xs min-w-0", className)} defaultValue={String(value)} aria-label={label} title={label} disabled={disabled}
      onBlur={(e) => { const v = Number(e.target.value); if (e.target.value !== "" && Number.isFinite(v) && v !== value) onCommit(v); }}
      onKeyDown={(e) => { if (e.key === "Enter") (e.target as HTMLInputElement).blur(); }} />
  );
}

type Entry = { id: string; type: string; faces?: FaceRef[]; [k: string]: unknown };

function EntryRow({ studio, study, list, entry, canEdit, picked }: { studio: PartStudio; study: StudyItem; list: "constraints" | "loads"; entry: Entry; canEdit: boolean; picked: FaceRef[] }) {
  const change = (edit: (e: Entry) => void) => { if (studio.doc) studio.commit(editStudy(studio.doc, study.id, (s) => { const e = (s[list] as unknown as Entry[]).find((x) => x.id === entry.id); if (e) edit(e); })); };
  const remove = () => { if (studio.doc) studio.commit(editStudy(studio.doc, study.id, (s) => { s[list] = (s[list] as unknown as Entry[]).filter((x) => x.id !== entry.id) as never; })); };
  const faces = entry.faces || [], vector = VECTORS[entry.type], value = vector ? ((entry[vector.key] as number[] | undefined) || [0, 0, 0]) : null;
  const types = list === "constraints" ? CONSTRAINT_TYPES : LOAD_TYPES.filter((t) => (entry.type === "gravity") === (t === "gravity"));
  return (
    <div role="listitem" className="flex flex-col gap-1 px-1.5 py-1 border-t border-line" data-entry={entry.id} data-type={entry.type}>
      <div className="flex items-center gap-1">
        <Select className="input h-6 text-xs flex-1 min-w-0" value={entry.type} disabled={!canEdit || types.length < 2} label="Kind" title={HINTS[entry.type]}
          options={types.map((t) => ({ value: t, label: TITLES[t] }))} onChange={(t) => change((e) => { Object.assign(e, { ...newEntry(t as ConstraintType | LoadType, e.faces || []), id: e.id }); })} />
        <button type="button" className="btn sm ghost px-1" disabled={!canEdit} title="Remove" aria-label={`Remove ${TITLES[entry.type]}`} onClick={remove}>×</button>
      </div>
      {entry.type !== "gravity" ? (
        <div className="flex items-center gap-1 text-xs">
          <button type="button" className={cx("btn sm ghost px-1 flex-1 justify-start truncate", !faces.length && "text-err")} title="Show these faces in the model" data-faces={faces.length}
            onClick={() => studio.select(faces.map((f) => ({ kind: "face", body: f.body, name: f.name, point: [0, 0, 0] }) as Pick))}>{faces.length ? `${faces.length} face${faces.length === 1 ? "" : "s"}` : "No faces yet"}</button>
          <button type="button" className="btn sm px-1.5" disabled={!canEdit || !picked.length} title={picked.length ? "Put it on the faces selected in the model" : "Select faces in the model first"} data-use-selection onClick={() => change((e) => { e.faces = picked; })}>Use selection</button>
        </div>
      ) : null}
      {vector && value ? (
        <div className="flex items-center gap-1 text-xs text-ink-2" title={HINTS[entry.type]}>
          {(["X", "Y", "Z"] as const).map((axis, i) => <NumberField key={axis} className="flex-1" value={value[i]} disabled={!canEdit} label={`${TITLES[entry.type]} ${axis}${vector.unit ? `, ${vector.unit}` : ""}`} onCommit={(v) => change((e) => { const next = [...value]; next[i] = v; e[vector.key] = next; })} />)}
          <span className="w-8 text-ink-3">{vector.unit}</span>
        </div>
      ) : null}
      {entry.type === "pressure" ? (
        <div className="flex items-center gap-1 text-xs text-ink-2" title={HINTS.pressure}>
          <NumberField className="flex-1" value={typeof entry.pressure === "number" ? entry.pressure : 0} disabled={!canEdit} label="Pressure, MPa" onCommit={(v) => change((e) => { e.pressure = v; })} />
          <span className="w-8 text-ink-3">MPa</span>
        </div>
      ) : null}
    </div>
  );
}

function Row({ label, value, title }: { label: string; value: string; title?: string }) {
  return <tr title={title} data-key={label}><td className="py-0.5 text-ink-2">{label}</td><td className="py-0.5 text-right mono text-ink">{value}</td></tr>;
}

function Simulation({ studio }: { studio: PartStudio }) {
  const sim = simulationOf(studio);
  const s = useStore(sim, (x) => x);
  useStudio(studio, (x) => x.features);   // the document changed
  useStudio(studio, (x) => x.units);
  const canEdit = useStudio(studio, (x) => x.canEdit);
  const bodies = useStudio(studio, (x) => x.bodies);
  const selection = useStudio(studio, (x) => x.selection);
  const [adding, setAdding] = useState("");
  const doc = studio.doc, studies = studiesOf(doc), study = sim.current();
  const picked: FaceRef[] = selection.filter((p) => p.kind === "face").map((p) => { const f = p as { body: string; name: string }; return { body: f.body, name: f.name }; });
  const create = (kind: "static" | "modal") => { if (!doc) return; const { changes, id } = addStudy(doc, kind); studio.commit(changes); sim.show(id); };
  const edit = (fn: (x: StudyItem) => void) => { if (doc && study) studio.commit(editStudy(doc, study.id, fn)); };
  const add = (type: string) => {
    setAdding("");
    if (!type || !study) return;
    const entry = newEntry(type as ConstraintType | LoadType, picked);
    edit((x) => { ((CONSTRAINT_TYPES as readonly string[]).includes(type) ? x.constraints : x.loads).push(entry); });
  };
  const name = (id: string): string => bodies.find((b) => b.id === id)?.name || id;
  const r = s.result && study && s.of === study.id ? s.result : null;
  const settings = (study?.settings || {}) as { elements?: number; modes?: number };

  if (!study) return (
    <div className="flex flex-col gap-2 p-2 text-sm" data-simulation="none">
      <p className="note m-0 text-xs">A study says what holds the model and what pushes on it, and works out the stress, the deflection and the safety factor, or the frequencies it rings at.</p>
      <div className="flex gap-1">
        <button type="button" className="btn sm" disabled={!canEdit} data-new-study="static" onClick={() => create("static")}>New stress study</button>
        <button type="button" className="btn sm" disabled={!canEdit} data-new-study="modal" onClick={() => create("modal")}>New modal study</button>
      </div>
    </div>
  );

  const constraints = (study.constraints || []) as unknown as Entry[], loads = (study.loads || []) as unknown as Entry[];
  return (
    <div className="flex flex-col gap-2 py-2 text-sm" data-simulation={s.busy ? "busy" : r ? (s.stale ? "stale" : "ready") : "idle"} data-study={study.id}>
      <div className="flex items-center gap-1 px-2">
        <Select className="input h-6 text-xs flex-1 min-w-0" value={study.id} label="Study" options={studies.map((x) => ({ value: x.id, label: x.name }))} onChange={(id) => sim.show(id)} />
        <button type="button" className="btn sm ghost px-1" disabled={!canEdit} title="New stress study" data-new-study="static" onClick={() => create("static")}>+</button>
        <button type="button" className="btn sm ghost px-1" disabled={!canEdit} title="Delete this study" aria-label="Delete this study" onClick={() => { if (doc) { studio.commit(removeStudy(doc, study.id)); sim.clear(); } }}>×</button>
      </div>
      <div className="seg flex mx-2" role="radiogroup" aria-label="Kind of study">
        {(["static", "modal"] as const).map((k) => <button key={k} type="button" role="radio" aria-checked={study.kind === k} disabled={!canEdit} className={cx("flex-1", study.kind === k && "on")} onClick={() => edit((x) => { x.kind = k; })}>{k === "static" ? "Stress" : "Frequencies"}</button>)}
      </div>

      <div role="list" aria-label="Constraints and loads">
        <div className="px-2 text-xs text-ink-3">Held</div>
        {constraints.map((c) => <EntryRow key={c.id} studio={studio} study={study} list="constraints" entry={c} canEdit={canEdit} picked={picked} />)}
        {!constraints.length ? <p className="note px-2 m-0 text-xs">{study.kind === "modal" ? "Nothing: the model rings free." : "Nothing yet. Select the faces that are bolted or clamped, then add Fixed."}</p> : null}
        {study.kind === "static" ? <>
          <div className="px-2 pt-2 text-xs text-ink-3">Loads</div>
          {loads.map((l) => <EntryRow key={l.id} studio={studio} study={study} list="loads" entry={l} canEdit={canEdit} picked={picked} />)}
          {!loads.length ? <p className="note px-2 m-0 text-xs">Nothing yet. Select the faces that are pushed on, then add a force or a pressure.</p> : null}
        </> : null}
      </div>
      <div className="flex items-center gap-1 px-2">
        <Select className="input h-6 text-xs flex-1 min-w-0" value={adding} disabled={!canEdit} label="Add a constraint or a load" data={{ add: "entry" }}
          options={[{ value: "", label: picked.length ? `Add on ${picked.length} selected face${picked.length === 1 ? "" : "s"}…` : "Add…" },
            ...CONSTRAINT_TYPES.map((t) => ({ value: t, label: TITLES[t], title: HINTS[t], group: "Held" })),
            ...(study.kind === "static" ? LOAD_TYPES.map((t) => ({ value: t, label: TITLES[t], title: HINTS[t], group: "Loads" })) : [])]}
          onChange={add} />
      </div>

      <div className="flex items-center gap-1.5 px-2 text-xs text-ink-2">
        <span className="flex-1" title="How many elements the mesh aims for. More is sharper and slower.">Elements</span>
        <NumberField className="w-20" value={settings.elements || DEFAULT_ELEMENTS[study.kind]} disabled={!canEdit} label="Number of elements" onCommit={(v) => edit((x) => { x.settings = { ...x.settings, elements: Math.max(500, Math.min(MAX_ELEMENTS[study.kind], Math.round(v))) }; })} />
        {study.kind === "modal" ? <>
          <span>Modes</span>
          <NumberField className="w-12" value={settings.modes || 6} disabled={!canEdit} label="Number of modes" onCommit={(v) => edit((x) => { x.settings = { ...x.settings, modes: Math.max(1, Math.min(20, Math.round(v))) }; })} />
        </> : null}
      </div>
      <div className="flex items-center gap-2 px-2">
        <button type="button" className="btn sm primary" disabled={s.busy} data-run onClick={() => void sim.run()}>{s.busy ? "Running…" : r && s.stale ? "Run again" : "Run"}</button>
        {s.busy ? <span className="spinner" aria-hidden /> : null}
        {r && s.stale && !s.busy ? <span className="text-xs text-warn">The model or the study changed since.</span> : null}
      </div>
      {s.error ? <p className="callout err m-0 mx-2 text-xs" role="alert" data-error>{s.error}</p> : null}

      {r && r.kind === "static" && r.max ? (
        <div className="border-t border-line pt-1.5 px-2" data-results="static">
          <table className="w-full border-collapse text-xs" aria-label="Results">
            <tbody>
              <Row label="Largest stress" value={`${sig(r.max.vonMises.value)} MPa`} title={`Von Mises, on ${name(r.max.vonMises.body)}${r.max.vonMises.face ? ` (${r.max.vonMises.face})` : ""} at ${at(r.max.vonMises.at)}`} />
              <Row label="Largest deflection" value={mm(r.max.displacement.value)} title={`On ${name(r.max.displacement.body)} at ${at(r.max.displacement.at)}`} />
              {r.max.safety ? <Row label="Lowest safety factor" value={r.max.safety.value >= 1000 ? "over 1000" : sig(r.max.safety.value, 3)} title={`Yield strength over stress, on ${name(r.max.safety.body)} at ${at(r.max.safety.at)}`} /> : null}
              {(r.reactions || []).map((x, i) => <Row key={x.constraint} label={`Reaction ${i + 1}`} value={`${x.force.map((v) => sig(v, 3)).join(", ")} N`} title={`What the ${TITLES[x.type] || x.type} constraint holds back, X Y Z`} />)}
              <Row label="Elements" value={`${r.solver.elements} (${num(r.solver.cell, 2)} mm)`} title={`${r.solver.unknowns} unknowns, ${r.solver.iterations} iterations, ${num(r.solver.ms.total / 1000, 1)} s`} />
            </tbody>
          </table>
          {r.max.safety && r.max.safety.value < 1 ? <p className="callout err m-0 mt-1 text-xs">The stress is over the yield strength: the part would bend for good.</p> : null}
        </div>
      ) : null}
      {r && r.kind === "modal" && r.frequencies ? (
        <div className="border-t border-line pt-1.5 px-2" data-results="modal">
          <table className="w-full border-collapse text-xs" aria-label="Natural frequencies">
            <tbody>
              {r.frequencies.map((f, i) => <Row key={i} label={`Mode ${i + 1}`} value={`${sig(f, 5)} Hz`} />)}
              <Row label="Elements" value={`${r.solver.elements} (${num(r.solver.cell, 2)} mm)`} title={`${r.solver.unknowns} unknowns, ${num(r.solver.ms.total / 1000, 1)} s`} />
            </tbody>
          </table>
          {r.free ? <p className="note m-0 mt-1 text-xs">{r.free} rigid motion{r.free === 1 ? " is" : "s are"} free; their zero frequencies are left out.</p> : null}
        </div>
      ) : null}
      {r ? <p className={cx("m-0 px-2 text-xs", r.quality.level === "good" ? "text-ink-3" : "text-warn")} data-quality={r.quality.level}>{r.quality.hint}</p> : null}
      {r ? r.warnings.map((w, i) => <p key={i} className="callout warn m-0 mx-2 text-xs">{w}</p>) : null}
    </div>
  );
}

export default definePanel({
  id: "simulation", title: "Simulation", side: "right", order: 25, open: false,
  count: (studio) => studiesOf(studio.doc).length || null,
  render: (studio) => <Simulation studio={studio} />,
});
