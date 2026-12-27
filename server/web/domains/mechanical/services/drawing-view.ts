// drawing-view.ts — the "drawing-view" service: a view of the model for a drawing sheet (kernel/ops/hlr.ts): the
// edges of bodies projected onto a view plane with the hidden ones found, and, for a section view, the bodies cut
// by a plane with the outlines of the cut faces.
//
//   await kernel.call("drawing-view", { frame: { x, y, z }, bodies?: [ids] | null, hidden?: true,
//                                       section?: { origin, normal, uncut? }, deflection? })
//   → { edges: [{ part, visible, kind, geom, pts, c?, r? }], box, cuts, problems, ms }      (HlrResult)
//
// `frame` is the view plane: x to the right of the paper, y up, z towards the eye; a point p is drawn at
// (p · x, p · y) in model millimetres.  Reference bodies are left out unless they are named.
//
// An assembly's instances live in several workers, so they are sent as shapes: `shapes: [{ id, key, brep?,
// transform }]` (BRep text from "body-brep", cached by key as the interference service caches them).  A caller in
// the same process as the kernel (the assistant's host, a node test) passes `parts: [{ id, shape, transform }]`.
import type { Json } from "../../../shared/itemdoc/itemdoc";
import type { Vec3 } from "../core/geometry";
import type { Kernel } from "../kernel/occ";
import { defineService } from "../kernel/service";
import { hlrView, type HlrFrame, type HlrOptions, type HlrPart, type HlrResult } from "../kernel/ops/hlr";
import type { ModelState } from "../kernel/types";
import { shapeFrom } from "./_measure-kernel";

/* eslint-disable @typescript-eslint/no-explicit-any */

export interface DrawingViewArgs {
  frame: HlrFrame;
  bodies?: string[] | null;
  hidden?: boolean;
  section?: { origin: Vec3; normal: Vec3; uncut?: string[] } | null;
  deflection?: number;
  shapes?: { id: string; key: string; brep?: string; transform?: number[] | null }[];
  parts?: HlrPart[];
}

const isVec = (v: unknown): v is Vec3 => Array.isArray(v) && v.length === 3 && v.every((x) => typeof x === "number" && Number.isFinite(x));
const len = (v: Vec3) => Math.hypot(v[0], v[1], v[2]);

/** The view of a model's bodies, of shapes sent as text, or of shapes of this process. */
export function drawingView(k: Kernel, state: ModelState | null, a: DrawingViewArgs, fail: (m: string) => Error = (m) => new Error(m)): HlrResult {
  const f = a && a.frame;
  if (!f || !isVec(f.x) || !isVec(f.y) || !isVec(f.z) || len(f.x) < 1e-9 || len(f.z) < 1e-9) throw fail("A view needs a frame: x (right), y (up) and z (towards the eye).");
  if (a.section && (!isVec(a.section.origin) || !isVec(a.section.normal) || len(a.section.normal) < 1e-9)) throw fail("A section needs an origin and a normal.");
  let parts: HlrPart[];
  if (a.parts) parts = a.parts;
  else if (a.shapes) parts = a.shapes.map((s) => ({ id: s.id, shape: shapeFrom(k, s.key, s.brep), transform: s.transform || null }));
  else {
    const wanted = a.bodies && a.bodies.length ? new Set(a.bodies) : null;
    parts = (state ? state.bodies : []).filter((b) => (wanted ? wanted.has(b.id) : !b.reference)).map((b) => ({ id: b.id, shape: b.shape }));
  }
  const o: HlrOptions = { hidden: a.hidden !== false, section: a.section || null, deflection: a.deflection };
  return hlrView(k, parts, f, o);
}

export default defineService({
  name: "drawing-view",
  run(ctx, args) {
    return drawingView(ctx.k, ctx.state, (args || {}) as unknown as DrawingViewArgs, (m) => ctx.fail(m)) as unknown as Json;
  },
});
