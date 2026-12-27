// MsgPanel.tsx — KiCad's message panel (common/widgets/msgpanel.cpp EDA_MSG_PANEL) under the viewport, as the board
// editor has it (shared/components/MsgPanel.tsx: the same classes): columns of an upper and a lower text, two
// lines high even when empty.
//
// In a part studio it says what is selected (or, with nothing selected, what is under the pointer; with nothing
// there either, the studio): its name, its type, the feature that made it, and what the measurement of the
// selection already knows (area, length, radius…).  Everything is read from state the studio already has: no
// kernel call is made for it, on hover or otherwise.
import { readout } from "../inspect/measure-format";
import { measureOf } from "../inspect/measure-session";
import { useStore } from "../inspect/store";
import type { Pick } from "../viewport/modelview";
import { useStudio } from "./hooks";
import { featureDef, type PartStudio } from "./studio";
import { MsgPanel, type MsgItem } from "./Bar";

export { MsgPanel, type MsgItem };

const cap = (t: string) => t.charAt(0).toUpperCase() + t.slice(1);
const PLANES: { [id: string]: string } = { top: "Top", front: "Front", right: "Right" };

/** The columns for one pick. */
function describe(studio: PartStudio, p: Pick): MsgItem[] {
  const s = studio.getState();
  const featureName = (id: string) => s.features.find((f) => f.id === id)?.name || "";
  if (p.kind === "plane") return [{ title: "Plane", value: PLANES[p.plane] || p.plane }, { title: "Type", value: "Default plane" }];
  if (p.kind === "datum") return [{ title: "Feature", value: featureName(p.featureId) }, { title: "Type", value: `Reference ${p.datum}` }];
  if (p.kind === "sketch") {
    return [{ title: "Sketch", value: featureName(p.featureId) }, { title: "Type", value: p.region ? "Sketch region" : p.entity ? "Sketch curve" : "Sketch" }];
  }
  const body = s.bodies.find((b) => b.id === p.body);
  const made = body ? s.features.find((f) => f.id === body.createdBy) : undefined;
  const out: MsgItem[] = [{ title: body?.sheet ? "Surface" : body?.reference ? "Reference" : "Part", value: body?.name || p.body }, { title: "Type", value: cap(p.kind) }];
  if (made) out.push({ title: "Made by", value: `${made.name} (${featureDef(made.featureType)?.title || made.featureType})` });
  return out;
}

export function StudioMsgPanel({ studio }: { studio: PartStudio }) {
  const selection = useStudio(studio, (s) => s.selection);
  const hover = useStudio(studio, (s) => s.hover);
  const selectedFeature = useStudio(studio, (s) => s.selectedFeature);
  const features = useStudio(studio, (s) => s.features);
  const bodies = useStudio(studio, (s) => s.bodies);
  const units = useStudio(studio, (s) => s.units);
  const reports = useStudio(studio, (s) => s.reports);
  const sketch = useStudio(studio, (s) => s.sketch);
  const editing = useStudio(studio, (s) => s.editing);
  const m = measureOf(studio);
  const result = useStore(m, (x) => x.result);
  const measured = useStore(m, (x) => x.items.length);
  let items: MsgItem[];
  if (editing) {
    const def = featureDef(editing.draft.featureType);
    items = [{ title: editing.isNew ? "New feature" : "Editing", value: editing.draft.name }, { title: "Type", value: def?.title || editing.draft.featureType }];
    if (editing.field && def) { const f = def.schema.find((x) => x.key === editing.field); if (f) items.push({ title: "Waiting for", value: f.label }); }
  } else if (sketch) {
    const f = features.find((x) => x.id === sketch.featureId);
    items = [{ title: "Sketch", value: f?.name || "" }];
    if (selection.length) items.push({ title: "Selected", value: String(selection.length) });
  } else if (selection.length === 1) {
    items = describe(studio, selection[0]);
  } else if (selection.length > 1) {
    const kinds = new Map<string, number>();
    for (const p of selection) kinds.set(p.kind, (kinds.get(p.kind) || 0) + 1);
    items = [{ title: "Selected", value: String(selection.length) }, ...Array.from(kinds, ([k, n]) => ({ title: cap(k) + (n === 1 ? "" : "s"), value: String(n) }))];
  } else if (selectedFeature) {
    const f = features.find((x) => x.id === selectedFeature);
    const r = reports[selectedFeature];
    items = f ? [{ title: "Feature", value: f.name }, { title: "Type", value: featureDef(f.featureType)?.title || f.featureType }, { title: "Status", value: f.suppressed ? "Suppressed" : r ? (r.status === "ok" ? "Built" : r.message ? `${cap(r.status)}: ${r.message}` : cap(r.status)) : "" }] : [];
  } else if (hover) {
    items = describe(studio, hover);
  } else {
    const parts = bodies.filter((b) => !b.reference && !b.sheet).length;
    items = [{ title: "Part studio", value: studio.doc ? (studio.host.doc.path.split("/").pop() || "").replace(/\.jpart$/, "") : "" }, { title: "Features", value: String(features.length) }, { title: "Parts", value: String(parts) }, { title: "Units", value: `${units.length}, ${units.angle}` }];
  }
  // what the measurement of the selection already knows (inspect/measure-session.ts measures it as it changes)
  if (!editing && !sketch && selection.length && measured === selection.length) {
    for (const row of readout(result).rows.filter((r) => !r.minor).slice(0, 5)) items.push({ title: row.label, value: row.text });
  }
  return <MsgPanel items={items} />;
}
