// assembly-context.ts — the Assembly context feature: editing a part in the context of an assembly (Onshape's
// "Edit in context").  The other parts of the assembly are shown in this part studio, standing where they stand
// relative to the part being edited, as reference geometry: they can be picked (sketch on a face of the lid,
// extrude up to the bracket, project its holes) but no feature fuses with or cuts them, and they are not parts
// of this studio (no mass, not exported, not listed).
//
// The feature stores the assembly and the instance, and a SNAPSHOT of the placements (`items`, made by the
// assembly's Edit in context: ../../assembly/document/context.ts contextItems); the parts' shapes are read live
// from their part studios, as a Derived feature reads its source (`$sources`, added for the worker by
// document/derived-sources.ts DerivedFeed; never stored).  So the context parts follow their own edits, but
// moving them in the assembly changes nothing here until the context is updated (Edit in context again, or the
// assistant's `edit_in_context`): what this part is built against does not shift under it while it is edited.
// Two parts edited around each other each hold the other's place in history (`seq`): where following a part live
// would lead back to the one being built, it is read as it was then.
// Another part of this same part studio (`self`: the second of two brackets) is shown as it is at this place in
// the list, from the features above, so it never depends on what is modelled against it.
//
// Names: a context body is `<feature id>:<instance path>`, its faces `<feature id>:<instance path>:d(<the
// face's name in its studio>)`, so a sketch on one keeps its face while that part is edited.
import { defineFeature } from "../core/feature";
import { ShapeIndex } from "../kernel/occ";
import type { FeatureInput } from "../kernel/protocol";
import type { EvalContext } from "../kernel/types";

/* eslint-disable @typescript-eslint/no-explicit-any */

export const ASSEMBLY_CONTEXT_FEATURE = "assembly-context";

export interface ContextItemParam { instance: string; name: string; docId: string; body: string; configuration?: { [input: string]: string | boolean | number }; /** a part of this part studio, standing somewhere else in the assembly */ self?: boolean; /** its part studio's place in history when the snapshot was made */ seq?: number; matrix: number[] }
export interface AssemblyContextParams {
  [key: string]: any;
  /** the assembly's document id, and its name when the snapshot was made */
  assembly: string | null;
  assemblyName?: string;
  /** the instance being edited (its id in the assembly) and its name */
  instance: string;
  instanceName?: string;
  items: ContextItemParam[];
  /** when the snapshot was made (ISO time) */
  updated?: string;
  /** what the snapshot could not show */
  notes?: string[];
  /** the parts' part studios as worker input, by `sourceKey` (added for the worker; never stored) */
  $sources?: { [key: string]: { features: FeatureInput[]; rollback: number } };
  $sourceErrors?: { [key: string]: string };
}

/** What tells two builds of a part studio apart: the document and the configuration. */
export function sourceKey(docId: string, configuration?: { [input: string]: unknown } | null): string {
  const c = configuration && typeof configuration === "object" ? configuration : {};
  const keys = Object.keys(c).sort();
  return keys.length ? `${docId}@${keys.map((k) => `${k}=${String(c[k])}`).join("&")}` : docId;
}

export default defineFeature<AssemblyContextParams>({
  type: ASSEMBLY_CONTEXT_FEATURE,
  title: "Assembly context",
  hint: "The other parts of an assembly, where they stand around this part, to model against. Made by Edit in context in the assembly.",
  keywords: "in context edit in context assembly context top-down reference parts around",
  icon: '<rect x="2.5" y="9" width="7" height="7" rx="1"/><rect x="14.5" y="9" width="7" height="7" rx="1"/><rect class="f" x="8.5" y="3" width="7" height="7" rx="1"/><rect x="8.5" y="3" width="7" height="7" rx="1"/><path d="M6 18.5h12" stroke-dasharray="2 2"/>',
  toolbar: false,
  defaults: () => ({ assembly: null, instance: "", items: [] }),
  schema: [
    { key: "assembly", label: "Assembly", kind: "document", docTypes: ["assembly"], hint: "The assembly this part is edited in. Right-click the part there and choose Edit in context to update where the other parts stand." },
    { key: "instanceName", label: "Editing", kind: "text", hint: "The instance of this part the context is seen from." },
  ],

  async evaluate(ctx: EvalContext, p: AssemblyContextParams) {
    if (!p.assembly) throw ctx.fail("Open the assembly, right-click this part and choose Edit in context.");
    const items = Array.isArray(p.items) ? p.items : [];
    if (!items.length) { ctx.warn((p.notes && p.notes.length ? p.notes.join(" ") + " " : "") + "The assembly has no other parts to show."); return; }
    const oc = ctx.oc as any, k = ctx.k, id = ctx.feature.id;
    const sources = p.$sources || {}, errors = p.$sourceErrors || {};
    const waiting = new Set<string>(), broken = new Map<string, string>(), lost: string[] = [], later: string[] = [];
    let shown = 0;
    for (const it of items) {
      if (!it || typeof it.docId !== "string" || !Array.isArray(it.matrix) || it.matrix.length !== 12) continue;
      let body = it.self ? ctx.body(it.body) : undefined;
      if (it.self && !body) { later.push(it.name); continue; }
      if (!body) {
        const key = sourceKey(it.docId, it.configuration);
        if (errors[key]) { broken.set(it.name, errors[key]); continue; }
        const src = sources[key];
        if (!src) { waiting.add(it.name); continue; }
        body = (await ctx.build(src.features, src.rollback, key)).state.bodies.find((b) => b.id === it.body);
        if (!body) { lost.push(it.name); continue; }
      }
      const m = it.matrix.map(Number);
      const trsf = ctx.tmp(new oc.gp_Trsf());
      trsf.SetValues(m[0], m[1], m[2], m[3], m[4], m[5], m[6], m[7], m[8], m[9], m[10], m[11]);
      const mk = ctx.own(new oc.BRepBuilderAPI_Transform(body.shape, trsf, true, false));
      const shape = ctx.own(mk.Shape());
      const index = new ShapeIndex<string>(k);
      for (const f of body.topo.faces) index.add(ctx.own(mk.ModifiedShape(f.shape)), `${id}:${it.instance}:d(${f.name})`);
      ctx.addBody(shape, (f) => index.get(f) ?? null, { suffix: it.instance, name: it.name, reference: true });
      shown++;
    }
    const say: string[] = [];
    if (waiting.size) say.push(`Still reading ${waiting.size === 1 ? "the part studio of" : "the part studios of"} ${Array.from(waiting).slice(0, 4).join(", ")}${waiting.size > 4 ? ", …" : ""}.`);
    for (const [name, why] of broken) say.push(`${name}: ${why}`);
    if (lost.length) say.push(`No longer in their part studios: ${lost.slice(0, 4).join(", ")}${lost.length > 4 ? ", …" : ""}.`);
    if (later.length) say.push(`${later.slice(0, 4).join(", ")}${later.length > 4 ? ", …" : ""}: made further down the list than this feature. Drag it below them to see ${later.length === 1 ? "it" : "them"}.`);
    if (p.notes && p.notes.length) say.push(...p.notes);
    if (say.length) ctx.warn(say.join(" "));
    ctx.info(`${shown} part${shown === 1 ? "" : "s"} of ${p.assemblyName || "the assembly"} around ${p.instanceName || "this part"}${p.updated ? `, placed as they stood ${p.updated.slice(0, 16).replace("T", " ")} UTC` : ""}.`);
  },
});
