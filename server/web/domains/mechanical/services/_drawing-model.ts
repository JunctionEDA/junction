// _drawing-model.ts — a model as a drawing reads it (pcb/drawing/mech/generate.ts DrawingModel), for a caller in
// the same process as the kernel: the assistant's host and the node tests.  It is given the parts where they stand
// (a part studio's bodies, an assembly's instances: each a kernel shape, its tessellation and a placement) and
// answers a view with the kernel's hidden line removal (drawing-view.ts), the holes of a part studio's bodies
// (drawing-holes.ts), its cut lists and flat patterns.  The page's editor does the same through its workers.
import type { Json } from "../../../shared/itemdoc/itemdoc";
import type { Vec3 } from "../core/geometry";
import type { Kernel } from "../kernel/occ";
import type { BodyMesh } from "../kernel/protocol";
import type { HlrFrame, HlrResult } from "../kernel/ops/hlr";
import type { ModelState, Shape } from "../kernel/types";
import { holesOf, type DrawingHole } from "./drawing-holes";
import { drawingView } from "./drawing-view";
import cutListService from "./frame-cut-list";
import flatService from "./sm-flat-pattern";

/* eslint-disable @typescript-eslint/no-explicit-any */

export interface DrawingPart { id: string; name: string; body: string; owner: string; mesh: BodyMesh | null; shape: Shape | null; transform: number[] | null }
export interface DrawingModelOptions {
  kind: "part" | "assembly";
  name: string;
  /** changes when the model does */
  revision: string;
  parts: DrawingPart[];
  /** a part studio's model as built: its holes, cut lists and flat patterns are read from it */
  state?: ModelState | null;
  /** an assembly's saved exploded views: an offset per instance */
  explodes?: { id: string; name: string; offsets: { [instance: string]: number[] } }[];
  bom?: () => Promise<any[]>;
  props?: () => Promise<any>;
  /** a thread or other callout a hole's wall carries, by body and face name */
  callouts?: (body: string, face: string) => string | undefined;
}

const moved = (t: number[] | null, d: number[] | undefined): number[] | null => {
  if (!d || d.length !== 3 || !(d[0] || d[1] || d[2])) return t;
  const m = t && t.length === 12 ? t.slice() : [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0];
  m[3] += d[0]; m[7] += d[1]; m[11] += d[2];
  return m;
};

export function drawingModel(k: Kernel, o: DrawingModelOptions) {
  const explodeOf = (name?: string) => (name ? (o.explodes || []).find((e) => e.id === name || e.name === name) : undefined);
  const placedParts = (explode?: string): DrawingPart[] => {
    const e = explodeOf(explode);
    return e ? o.parts.map((p) => ({ ...p, transform: moved(p.transform, e.offsets[p.owner] || e.offsets[p.id]) })) : o.parts;
  };
  const ctx = () => ({ oc: k.oc, k, state: o.state as ModelState, fail: (m: string) => new Error(m) });
  return {
    kind: o.kind, name: o.name, revision: o.revision,
    parts: (explode?: string) => placedParts(explode).map((p) => ({ id: p.id, name: p.name, owner: p.owner, body: p.body, mesh: p.mesh, transform: p.transform })),
    async view(frame: HlrFrame, req: { parts?: string[] | null; hidden: boolean; section?: { origin: Vec3; normal: Vec3; uncut?: string[] } | null; explode?: string }): Promise<HlrResult> {
      const want = req.parts && req.parts.length ? new Set(req.parts) : null;
      const parts = placedParts(req.explode).filter((p) => p.shape && (!want || want.has(p.id))).map((p) => ({ id: p.id, shape: p.shape as Shape, transform: p.transform }));
      return k.withScope(() => drawingView(k, null, { frame, parts, hidden: req.hidden, section: req.section || null }));
    },
    async holes(): Promise<(Omit<DrawingHole, "body"> & { part: string; callout?: string })[]> {
      if (!o.state) return [];
      const out: (Omit<DrawingHole, "body"> & { part: string; callout?: string })[] = [];
      for (const p of o.parts) {
        const body = o.state.bodies.find((b) => b.id === p.body); if (!body) continue;
        for (const h of holesOf(k, body)) out.push({ part: p.id, face: h.face, center: h.center, axis: h.axis, diameter: h.diameter, depth: h.depth, through: h.through, callout: o.callouts ? o.callouts(h.body, h.face) : undefined });
      }
      return out;
    },
    bom: o.bom, props: o.props,
    async cutLists(): Promise<any[]> {
      if (!o.state) return [];
      const r = (await cutListService.run(ctx(), {} as Json)) as any;
      return (r.tables || []).map((t: any) => ({ name: t.name, rows: t.rows }));
    },
    async flats(): Promise<any[]> {
      if (!o.state) return [];
      const r = (await k.withScope(() => flatService.run(ctx(), {} as Json))) as any;
      return (r.models || []).map((m: any) => ({ id: m.id, name: m.name, thickness: m.thickness, pieces: m.pieces.map((p: any) => ({ name: p.name, body: p.body, curves: p.curves, bends: p.bends, bbox: p.bbox })) }));
    },
  };
}
