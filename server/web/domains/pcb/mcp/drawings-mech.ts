// mcp/drawings-mech.ts — the mechanical half of the `drawings` tool (drawings.ts): drawings of a part studio or an
// assembly.  What the views, dimensions and tables read from the model is gathered here (drawing/mech/generate.ts)
// from the model the host builds (deps.model: mechanical/mcp/drawing-model.ts), then the pages are drawn as every
// drawing's are.
import type { Item, ItemDoc, Json, JsonObject } from "../../../shared/itemdoc/itemdoc";
import * as F from "../drawing/format";
import { DIM_KINDS, GDT_SYMBOLS, MECH_OBJECT_TYPES, ORIENTATIONS, isMechType, isModelRef, isViewType, modelOf, type ModelRef } from "../drawing/mech/format";
import { MechCache, generateMech, type DrawingModel, type MechData } from "../drawing/mech/generate";
import { placePoint } from "../drawing/mech/geometry";
import type { ModelSize } from "../drawing/mech/template";
import { ToolError } from "../ai/design";

const W = globalThis as any;

export interface Entry { docId: string; path: string; docType: string }
export type ModelSource = (entry: Entry) => Promise<DrawingModel>;

/** The properties each mechanical object type takes (beside name, sheet, x, y, w). */
export const MECH_KEYS: Record<string, string[]> = {
  model_view: ["model", "orientation", "frame", "scale", "bodies", "hidden", "tangent", "label", "showScale", "crop", "explode", "flat", "flatBody"],
  projected_view: ["of", "direction", "hidden", "tangent", "label", "showScale", "crop"],
  model_section: ["of", "a", "b", "flip", "letter", "hatch", "uncut", "scale", "hidden", "tangent", "label", "showScale", "aligned"],
  model_detail: ["of", "center", "radius", "scale", "letter", "label", "tangent"],
  aux_view: ["of", "edge", "flip", "scale", "hidden", "tangent", "label", "showScale"],
  model_dim: ["view", "kind", "a", "b", "direction", "offset", "angle", "precision", "tol", "prefix", "suffix", "text", "size"],
  center_mark: ["view", "at", "size"],
  centerline: ["view", "a", "b"],
  leader_note: ["view", "at", "text", "symbol", "value", "size"],
  gdt_frame: ["view", "at", "symbol", "tolerance", "diameter", "modifier", "datums", "size"],
  datum_tag: ["view", "at", "letter"],
  hole_callout: ["view", "at", "text", "precision", "size"],
  model_bom: ["model", "title", "columns", "topLevel"],
  balloon: ["view", "part", "target"],
  hole_table: ["view", "origin", "title"],
  revision_table: ["rows", "title"],
  cut_list: ["model", "title"],
  bend_table: ["view", "title"],
};
export const MECH_SNAKE: Record<string, string> = { top_level: "topLevel", flat_body: "flatBody" };

export const mechNote = "Mechanical views: x, y is where the middle of the view sits on the page (a projected view keeps in line with its parent, so only the other coordinate moves it). A view's own coordinates u, v are model millimetres in its plane (u right, v up): a section's a and b, a detail's center, a crop. Annotations name what they hang on with an Attach: { edge | face | vertex: <geometry name>, part?, at?: start | end | mid | center }, { box: top_left | top_right | bottom_left | bottom_right | left | right | top | bottom | center } (the box round the view: overall sizes) or { point: [u, v] }; action view_geometry lists a view's named edges, vertices and holes. A dimension reads its value from the model and follows it; one whose geometry is gone is reported as dangling.";

export function mechCatalog(): unknown {
  return {
    mechanical_object_types: MECH_OBJECT_TYPES.map((o) => ({ type: o.type, note: o.note, props: MECH_KEYS[o.type], defaults: F.defaultsFor(o.type) })),
    orientations: ORIENTATIONS, dimension_kinds: DIM_KINDS, gdt_symbols: GDT_SYMBOLS,
    tolerance: "tol: { type: sym, plus } (±), { type: dev, plus, minus }, { type: limits, plus, minus } or { type: fit, fit: \"H7\" }",
  };
}

/** Whether a drawing draws a model (so its pages need the kernel). */
export const isMechDrawing = (d: ItemDoc): boolean => isModelRef(d.items.get(F.DRAWING_ITEM_ID)?.model) || [...d.items.values()].some((i) => isMechType(i.type));

const caches = new Map<string, MechCache>();
/** What a drawing's mechanical items read from their models; null for a drawing of a board alone. */
export async function mechData(docId: string, d: ItemDoc, docs: Entry[], model: ModelSource | undefined): Promise<MechData | null> {
  if (!isMechDrawing(d)) return null;
  let cache = caches.get(docId); if (!cache) { cache = new MechCache(); caches.set(docId, cache); if (caches.size > 24) caches.delete(caches.keys().next().value as string); }
  return generateMech(d, async (ref) => {
    const entry = docs.find((x) => x.docId === ref.docId);
    if (!entry) return `The ${ref.kind === "assembly" ? "assembly" : "part studio"} this drawing is of (${ref.path || ref.docId}) is no longer in the project.`;
    if (!model) return "Part studios and assemblies are not built here, so the views of the model are not drawn.";
    return model(entry);
  }, cache);
}

/** A board context for a drawing with no board: an empty board, so the sheet frame and title block are drawn. */
export function emptyBoardContext(projectName: string): any {
  const text = "(kicad_pcb (version 20241229) (generator \"pcbnew\") (generator_version \"9.0\") (general (thickness 1.6)) (paper \"A4\") (layers (0 \"F.Cu\" signal) (2 \"B.Cu\" signal) (25 \"Edge.Cuts\" user)) (setup (pad_to_mask_clearance 0)) (net 0 \"\"))";
  return { doc: W.KiCadCanvas.parseDoc(text, "kicad_pcb"), setup: text, projectName };
}

/** The part studio or assembly an argument names. */
export function findModel(docs: Entry[], name: unknown): { entry: Entry; ref: ModelRef } {
  const models = docs.filter((d) => d.docType === "part_studio" || d.docType === "assembly");
  const listed = models.map((d) => d.path).join(", ") || "(none)";
  if (typeof name !== "string" || !name.trim()) { if (models.length === 1) return refOf(models[0]); throw new ToolError(`Say which part studio or assembly the drawing is of (model): ${listed}.`); }
  const q = name.trim().toLowerCase(), base = (p: string) => (p.split("/").pop() || p).toLowerCase();
  const hit = models.find((d) => d.docId === name || d.path.toLowerCase() === q || base(d.path) === q) || models.filter((d) => base(d.path).replace(/\.(jpart|jasm)$/, "") === q.replace(/\.(jpart|jasm)$/, ""))[0];
  if (!hit) throw new ToolError(`There is no part studio or assembly "${name}". There ${models.length === 1 ? "is" : "are"}: ${listed}.`);
  return refOf(hit);
}
const refOf = (entry: Entry): { entry: Entry; ref: ModelRef } => ({ entry, ref: { docId: entry.docId, kind: entry.docType === "assembly" ? "assembly" : "part", path: entry.path } });

/** The model's box and, for an assembly, its instances: what a new drawing is laid out for. */
export function modelSize(m: DrawingModel): ModelSize {
  let box: ModelSize["box"] = null;
  const owners = new Map<string, string>();
  for (const p of m.parts()) {
    if (!owners.has(p.owner)) owners.set(p.owner, p.name);
    const b = p.mesh && p.mesh.bbox; if (!b || b.length < 6) continue;
    for (const x of [b[0], b[3]]) for (const y of [b[1], b[4]]) for (const z of [b[2], b[5]]) {
      const q = placePoint(p.transform, x, y, z);
      box = box ? [Math.min(box[0], q[0]), Math.min(box[1], q[1]), Math.min(box[2], q[2]), Math.max(box[3], q[0]), Math.max(box[4], q[1]), Math.max(box[5], q[2])] : [q[0], q[1], q[2], q[0], q[1], q[2]];
    }
  }
  return { box, instances: m.kind === "assembly" ? [...owners].map(([id, name]) => ({ id, name })) : undefined };
}

const r3 = (v: number): number => Math.round(v * 1000) / 1000;
/** A view's named geometry, for an assistant to attach dimensions and annotations to. */
export function viewGeometry(d: ItemDoc, data: MechData, view: Item, o: { limit?: number; hidden?: boolean } = {}): unknown {
  const g = data.views[view.id];
  if (!g) throw new ToolError(`${view.name || view.id} is not drawn${data.problems.length ? ": " + data.problems[0] : ""}.`);
  const limit = Math.max(1, Math.min(400, o.limit || 120));
  const edges = g.edges.filter((e) => (e.visible || o.hidden === true) && (e.name || e.face));
  const seen = new Set<string>(); const rows: JsonObject[] = [];
  for (const e of edges) {
    const key = `${e.part}|${e.name || e.face}|${e.visible}`; if (seen.has(key)) continue; seen.add(key);
    const n = e.pts.length;
    const row: JsonObject = { ...(e.name ? { edge: e.name } : { face: e.face as string }), ...(Object.keys(g.parts).length > 1 ? { part: e.part } : {}), is: e.kind === "outline" ? "silhouette" : e.geom, ...(e.visible ? {} : { hidden: true }) };
    if (e.c && e.r) { row.center = [r3(e.c[0]), r3(e.c[1])]; row.radius = r3(e.r); } else { row.from = [r3(e.pts[0]), r3(e.pts[1])]; row.to = [r3(e.pts[n - 2]), r3(e.pts[n - 1])]; }
    rows.push(row);
  }
  void d;
  return {
    view: view.name || view.id, box_mm: g.box ? g.box.map(r3) : null,
    edges: rows.slice(0, limit), more_edges: rows.length > limit ? rows.length - limit : undefined,
    holes: g.holes.map((h) => ({ face: h.face, center: [r3(h.c[0]), r3(h.c[1])], diameter: r3(h.d), depth: r3(h.depth), through: h.through, thread: h.callout })),
    vertices: g.vertices.slice(0, 60).map((v) => ({ vertex: v.name, at: [r3(v.p[0]), r3(v.p[1])] })),
    note: "u, v in model millimetres of the view plane. Attach with { edge } (a straight edge's length needs no b), { face } (a hole or a cylinder: radius, diameter, centre mark, callout), { vertex }, { box } or { point }.",
  };
}

/** What a mechanical object says in `get`: nothing more than its props; `view` and `of` are kept as ids. */
export function modelLine(d: ItemDoc, data: MechData | null): unknown {
  const set = d.items.get(F.DRAWING_ITEM_ID), ref = set && isModelRef(set.model) ? set.model : null;
  if (!ref) return undefined;
  const p = data ? data.props[ref.docId] : undefined;
  return { document: ref.path || ref.docId, kind: ref.kind, projection: set!.projection === "first" ? "first" : "third", ...(p ? { name: p.name, material: p.material, mass_kg: typeof p.mass === "number" ? r3(p.mass) : undefined } : {}), problem: data && data.missing[ref.docId] ? data.missing[ref.docId] : undefined };
}
export { isMechType, isViewType, modelOf, isModelRef };
export type { Json };
