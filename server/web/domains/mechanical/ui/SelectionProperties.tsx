// SelectionProperties.tsx — the Properties pane when nothing is being edited: what is selected, as KiCad's
// Properties panel shows it (a caption, then name | value rows in categories, wxPropertyGrid's look).
//
//   a feature (a row of the feature list)  its type, state and key parameters, and Edit; when it failed, why
//                                           and what to do (FeatureDialog's FailureCallout)
//   a part (every face of one body)         name, material, the feature that made it, volume, area and mass
//   a face, an edge, a corner               what it is, the part and the feature that made it, and the
//                                           measurement the worker makes of the selection anyway (area, length)
//   several things                          how many of each, and their total area or length
//
// It draws nothing while a feature or a sketch has the pane (FeatureDialog, SketchDialog), so the three can be
// mounted one after the other.
import { useEffect, useState, type ReactNode } from "react";
import type { JsonObject } from "../../../shared/itemdoc/itemdoc";
import { cx } from "../../../shared/util";
import type { ParamField } from "../core/feature";
import { DEFAULT_PLANES } from "../core/geometry";
import { materialOf } from "../document/mass-materials";
import { exprsOf } from "../document/variables";
import { fieldText, fieldUnit, quantityOf } from "../document/units";
import type { FeatureItem } from "../document/format";
import { targetsIn } from "../features/_refs";
import { profileFaces, profileSketch } from "../features/_profile";
import { kg, mm2, mm3, readout } from "../inspect/measure-format";
import { measureOf } from "../inspect/measure-session";
import { useStore } from "../inspect/store";
import type { MassBody } from "../services/mass-properties";
import type { Pick as ModelPick } from "../viewport/modelview";
import { CadIcon } from "./CadIcon";
import { FailureCallout } from "./FeatureDialog";
import { useStudio } from "./hooks";
import { featureDef, type PartStudio, type StudioState } from "./studio";

const CAPTION = "flex-none flex items-center gap-1.5 px-[5px] min-h-[26px] overflow-hidden whitespace-nowrap";

/** wxPropertyGrid: a category's header row and its name | value rows. */
function Category({ name, children }: { name: string; children: ReactNode }) {
  const [open, setOpen] = useState(true);
  return (
    <div data-prop-category={name}>
      <div className="flex items-center gap-1 h-[20px] px-1 bg-bench border-b border-line font-semibold cursor-default select-none" onClick={() => setOpen(!open)}>
        <span className={cx("ktw", !open && "shut")} aria-hidden="true" /><span className="truncate">{name}</span>
      </div>
      {open ? children : null}
    </div>
  );
}
function Row({ name, value, mono = true, attr }: { name: string; value: ReactNode; mono?: boolean; attr?: string }) {
  return (
    <div className="grid grid-cols-[minmax(0,45%)_minmax(0,1fr)] h-[21px] border-b border-line-soft" data-prop-row={attr || name}>
      <span className="pl-[18px] pr-1 leading-[20px] truncate border-r border-line-soft text-ink-2" title={name}>{name}</span>
      <span className={cx("px-1 leading-[20px] truncate text-ink", mono && "font-mono text-xs")} data-prop-value={attr || name} title={typeof value === "string" ? value : undefined}>{value}</span>
    </div>
  );
}

const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
const plural = (n: number, one: string, many = one + "s") => `${n} ${n === 1 ? one : many}`;

/** A parameter as the pane shows it: a number in the document's unit (with its expression), a choice's words. */
export function paramText(field: ParamField, params: JsonObject, s: Pick<StudioState, "units" | "features" | "bodies">): string | null {
  const v = params[field.key];
  switch (field.kind) {
    case "number": {
      if (typeof v !== "number") return null;
      const q = quantityOf(field.unit), unit = fieldUnit(q, s.units);
      const expr = exprsOf(params)[field.key];
      const shown = `${fieldText(v, q, s.units)}${unit ? (unit === "°" ? unit : " " + unit) : ""}`;
      return expr ? `${expr} = ${shown}` : shown;
    }
    case "boolean": return (v === undefined ? field.unset === true : v) ? "Yes" : "No";
    case "text": return typeof v === "string" && v ? v : null;
    case "enum": return field.options.find((o) => o.value === v)?.label ?? (v === undefined || v === null ? null : String(v));
    case "refs": {
      const t = targetsIn(v);
      if (!t.length) return "None";
      const count: { [k: string]: number } = {};
      for (const r of t) count[r.kind] = (count[r.kind] || 0) + 1;
      return Object.entries(count).map(([k, n]) => plural(n, k === "vertex" ? "vertex" : k, k === "vertex" ? "vertices" : k + "s")).join(", ");
    }
    case "profile": {
      const sk = profileSketch(v), faces = profileFaces(v).length;
      const name = sk ? s.features.find((f) => f.id === sk)?.name || "A missing sketch" : "";
      return [name, faces ? plural(faces, "face") : ""].filter(Boolean).join(", ") || "None";
    }
    case "plane": {
      const p = v as { kind?: string; plane?: string; feature?: string } | null;
      if (!p) return "None";
      return p.kind === "plane" ? `${DEFAULT_PLANES[p.plane as keyof typeof DEFAULT_PLANES]?.title || p.plane} plane` : p.kind === "datum" ? s.features.find((f) => f.id === p.feature)?.name || "A missing plane" : "A face";
    }
    case "bodies": { const ids = Array.isArray(v) ? (v as string[]) : []; return ids.length ? ids.map((id) => s.bodies.find((b) => b.id === id)?.name || "A missing part").join(", ") : "Every part"; }
    case "features": { const ids = Array.isArray(v) ? (v as string[]) : []; return ids.length ? plural(ids.length, "feature") : "None"; }
    default: return null;
  }
}

/** The feature whose id a face's or an edge's name begins with, or carries (kernel/occ.ts carryNames). */
export function madeBy(name: string, features: readonly FeatureItem[]): FeatureItem | undefined {
  const head = name.split(":")[0];
  return features.find((f) => f.id === head) || features.find((f) => name.includes(f.id));
}

function FeatureProperties({ studio, feature }: { studio: PartStudio; feature: FeatureItem }) {
  const s = useStudio(studio, (x) => x);
  const report = s.reports[feature.id];
  const def = featureDef(feature.featureType);
  const at = s.features.findIndex((f) => f.id === feature.id);
  const state = feature.suppressed ? "Suppressed" : at >= s.rollback ? "Rolled back" : report?.status === "error" ? "Failed" : report?.status === "warning" ? "Built, with a warning" : report ? "Built" : "Not built yet";
  const fields = def ? def.schema.filter((f) => !f.visible || f.visible(feature.params)) : [];
  const rows = fields.map((f) => ({ f, text: paramText(f, feature.params, s) })).filter((r) => r.text !== null).slice(0, 12);
  const made = s.bodies.filter((b) => b.createdBy === feature.id);
  return (
    <>
      <div className={CAPTION} data-prop-title>
        <CadIcon id={`f:${feature.featureType}`} fallback={def?.icon} size={16} />
        <span className="flex-1 min-w-0 truncate font-semibold">{feature.name}</span>
        {s.canEdit ? <button type="button" className="btn sm h-6 min-h-0 px-2" data-selection-edit={feature.id} onClick={() => studio.editFeature(feature.id)}>Edit</button> : null}
      </div>
      {report?.status === "error" && !feature.suppressed && at < s.rollback ? <div className="px-[5px] pb-1.5"><FailureCallout studio={studio} featureId={feature.id} editing={false} /></div> : null}
      <div className="flex-auto min-h-0 overflow-auto border-t border-line">
        <Category name="Basic properties">
          <Row name="Type" value={def?.title || feature.featureType} mono={false} attr="type" />
          <Row name="Name" value={feature.name} mono={false} attr="name" />
          <Row name="State" value={<span className={cx("font-sans text-sm", report?.status === "error" && "text-err")}>{state}</span>} attr="state" />
          {report?.ms !== undefined ? <Row name="Rebuild time" value={`${Math.round(report.ms)} ms`} attr="ms" /> : null}
          {made.length ? <Row name="Parts made" value={made.map((b) => b.name).join(", ")} mono={false} attr="made" /> : null}
        </Category>
        {rows.length ? (
          <Category name="Parameters">
            {rows.map((r) => <Row key={r.f.key} name={r.f.label} value={r.text} mono={r.f.kind === "number"} attr={r.f.key} />)}
          </Category>
        ) : null}
        {report?.message && report.status !== "error" ? <p className="note m-0 px-[5px] py-1.5 text-sm">{report.message}</p> : null}
      </div>
    </>
  );
}

/** The volume, area and mass of a body, from the worker (as the parts list's Properties dialog has them). */
function useMass(studio: PartStudio, body: string | null, rev: number): MassBody | null {
  const [m, setM] = useState<MassBody | null>(null);
  useEffect(() => {
    let live = true;
    setM(null);
    if (!body) return;
    const mat = materialOf(studio.doc, body);
    studio.kernel.call("mass-properties", { bodies: [body], density: mat ? { [body]: mat.density } : {} } as never)
      .then((r) => { const part = (r as unknown as { parts?: MassBody[] }).parts?.[0]; if (live && part) setM(part); }, () => { /* busy: the pane does without */ });
    return () => { live = false; };
  }, [studio, body, rev]);
  return m;
}

function PartProperties({ studio, bodyId }: { studio: PartStudio; bodyId: string }) {
  const s = useStudio(studio, (x) => x);
  const body = s.bodies.find((b) => b.id === bodyId);
  const m = useMass(studio, body && !body.reference ? bodyId : null, body?.rev ?? 0);
  if (!body) return null;
  const made = s.features.find((f) => f.id === body.createdBy);
  const mat = materialOf(studio.doc, bodyId);
  const kind = body.reference ? "Reference geometry" : body.sheet ? "Surface" : "Part";
  return (
    <>
      <div className={CAPTION} data-prop-title><CadIcon id={body.sheet ? "ui:surface" : "ui:part"} size={16} /><span className="truncate font-semibold">{body.name}</span></div>
      <div className="flex-auto min-h-0 overflow-auto border-t border-line">
        <Category name="Basic properties">
          <Row name="Type" value={kind} mono={false} attr="type" />
          <Row name="Name" value={body.name} mono={false} attr="name" />
          {made ? <Row name="Made by" value={made.name} mono={false} attr="made-by" /> : null}
          {!body.sheet && !body.reference ? <Row name="Material" value={mat ? `${mat.name} (${mat.density} g/cm³)` : "None"} mono={false} attr="material" /> : null}
          {body.mesh ? <Row name="Faces" value={String(body.mesh.faces.names.length)} attr="faces" /> : null}
        </Category>
        <Category name="Mass properties">
          {m ? <>
            {!body.sheet ? <Row name="Volume" value={mm3(m.volume)} attr="volume" /> : null}
            <Row name="Surface area" value={mm2(m.area)} attr="area" />
            {m.mass !== null ? <Row name="Mass" value={kg(m.mass)} attr="mass" /> : <Row name="Mass" value={<span className="font-sans text-sm text-ink-3">Assign a material</span>} attr="mass" />}
          </> : <Row name="Volume" value={<span className="font-sans text-sm text-ink-3">{body.reference ? "Not measured" : "Measuring…"}</span>} attr="volume" />}
        </Category>
      </div>
    </>
  );
}

const pickWord = (p: ModelPick): string => p.kind === "vertex" ? "corner" : p.kind === "plane" ? "plane" : p.kind === "datum" ? (p.datum === "curve" ? "curve" : p.datum) : p.kind === "sketch" ? (p.region ? "sketch region" : "sketch curve") : p.kind;

function GeometryProperties({ studio, picks }: { studio: PartStudio; picks: readonly ModelPick[] }) {
  const s = useStudio(studio, (x) => x);
  const measure = measureOf(studio);
  const result = useStore(measure, (m) => m.result);
  const busy = useStore(measure, (m) => m.busy);
  const shown = readout(result);
  const one = picks.length === 1 ? picks[0] : null;
  const bodyOf = (p: ModelPick) => ("body" in p ? s.bodies.find((b) => b.id === p.body) : undefined);
  const featureOf = (p: ModelPick) => ("body" in p ? madeBy(p.name, s.features) || s.features.find((f) => f.id === bodyOf(p)?.createdBy) : "featureId" in p ? s.features.find((f) => f.id === p.featureId) : undefined);
  const title = one ? (shown.title && "body" in one ? shown.title : cap(pickWord(one))) : `${picks.length} selected`;
  const counts: { [k: string]: number } = {};
  for (const p of picks) counts[pickWord(p)] = (counts[pickWord(p)] || 0) + 1;
  const parts = Array.from(new Set(picks.map((p) => bodyOf(p)?.name).filter(Boolean)));
  const f = one ? featureOf(one) : undefined;
  return (
    <>
      <div className={CAPTION} data-prop-title><span className="truncate font-semibold">{title}</span>{busy ? <span className="text-xs text-ink-3">measuring…</span> : null}</div>
      <div className="flex-auto min-h-0 overflow-auto border-t border-line">
        <Category name="Basic properties">
          {one ? <Row name="Type" value={cap(pickWord(one))} mono={false} attr="type" /> : Object.entries(counts).map(([k, n]) => <Row key={k} name={cap(k === "corner" ? "corners" : k + "s")} value={String(n)} attr={`count-${k}`} />)}
          {one && one.kind === "plane" ? <Row name="Plane" value={`${DEFAULT_PLANES[one.plane]?.title || one.plane}`} mono={false} attr="plane" /> : null}
          {parts.length ? <Row name={parts.length === 1 ? "Part" : "Parts"} value={parts.join(", ")} mono={false} attr="part" /> : null}
          {f ? <Row name="Made by" value={f.name} mono={false} attr="made-by" /> : null}
        </Category>
        {shown.rows.length ? (
          <Category name="Measurement">
            {shown.rows.filter((r) => !r.minor).map((r) => <Row key={r.key} name={r.label} value={r.text} attr={r.key} />)}
          </Category>
        ) : null}
      </div>
    </>
  );
}

/** What is selected, for the Properties pane; nothing while a feature or a sketch is being edited. */
export function SelectionProperties({ studio }: { studio: PartStudio }) {
  const busy = useStudio(studio, (s) => !!s.editing || !!s.sketch);
  const picks = useStudio(studio, (s) => s.selection);
  const featureIds = useStudio(studio, (s) => s.selectedFeatures);
  const features = useStudio(studio, (s) => s.features);
  const bodies = useStudio(studio, (s) => s.bodies);
  if (busy) return null;
  let content: ReactNode;
  // every face of one body: the part
  const body = picks.length && picks.every((p) => p.kind === "face" && p.body === (picks[0] as { body: string }).body) ? bodies.find((b) => b.id === (picks[0] as { body: string }).body) : undefined;
  const whole = !!body && !!body.mesh && picks.length === body.mesh.faces.names.length && picks.length > 1;
  if (whole) content = <PartProperties studio={studio} bodyId={body!.id} />;
  else if (picks.length) content = <GeometryProperties studio={studio} picks={picks} />;
  else if (featureIds.length === 1 && features.find((f) => f.id === featureIds[0])) content = <FeatureProperties studio={studio} feature={features.find((f) => f.id === featureIds[0])!} />;
  else if (featureIds.length > 1) {
    content = (
      <>
        <div className={CAPTION} data-prop-title><span className="font-semibold">{featureIds.length} features selected</span></div>
        <div className="flex-auto min-h-0 overflow-auto border-t border-line">
          <Category name="Selected">{featureIds.map((id) => { const f = features.find((x) => x.id === id); return f ? <Row key={id} name={featureDef(f.featureType)?.title || f.featureType} value={f.name} mono={false} attr={id} /> : null; })}</Category>
        </div>
      </>
    );
  } else content = <div className={CAPTION} data-prop-title>No objects selected</div>;
  return <div className="cad-selection-props flex flex-col min-h-0 h-full bg-paper text-sm text-ink" data-selection-props={whole ? "part" : picks.length ? "geometry" : featureIds.length ? "feature" : "none"}>{content}</div>;
}
