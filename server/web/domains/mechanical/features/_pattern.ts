// _pattern.ts — the fields every pattern and the mirror share: copy features or bodies, and which.
import type { ParamField } from "../core/feature";
import type { EvalContext } from "../kernel/types";
import { patternBodies, patternFeatures, reapplyFeatures, type Instance } from "../kernel/ops/pattern-core";

/* eslint-disable @typescript-eslint/no-explicit-any */

/** Feature types that make no material, so there is nothing of them to copy. */
export const NOT_COPYABLE = ["sketch", "plane", "axis", "point", "helix", "mate-connector", "fit-spline", "projected-curve", "bridging-curve", "composite-curve", "intersection-curve", "trim-curve", "isocline", "routing-curve"];

export interface CopyParams { of: "features" | "bodies"; features: string[]; bodies: string[]; merge: boolean; reapply?: boolean }

export const copyDefaults = (): CopyParams => ({ of: "features", features: [], bodies: [], merge: false });

export const copyFields = (verb: string, o: { reapply?: boolean } = {}): ParamField[] => [
  { key: "of", label: verb, kind: "enum", options: [{ value: "features", label: "Features" }, { value: "bodies", label: "Bodies" }] },
  { key: "features", label: "Features", kind: "features", exclude: NOT_COPYABLE, hint: "The features whose result is copied, as they are in the list above this one.", visible: (p) => p.of !== "bodies" },
  { key: "reapply", label: "Rebuild each copy", kind: "boolean", hint: "Build the features again at every copy, so each copy fits where it lands (an extrusion up to the next face, a fillet on the edge it meets there). Off: every copy is the seed's result, moved.", visible: (p) => !!o.reapply && p.of !== "bodies" },
  { key: "bodies", label: "Bodies", kind: "bodies", hint: "Leave empty for every body.", visible: (p) => p.of === "bodies" },
  { key: "merge", label: "Join to the original", kind: "boolean", hint: "Join each copy to the body it copies, instead of making new bodies.", visible: (p) => p.of === "bodies" },
];

/**
 * Where each pattern feature put its copies (the original left out), as 12 numbers a copy (a 3 × 4 matrix by
 * rows, in the part studio's space), kept in the model's extras by feature id.  An assembly's feature pattern
 * reads them, so hardware set in the first hole follows the holes when the pattern's numbers change.
 */
export const PATTERN_EXTRA = "pattern-places";
export type PatternPlaces = { [feature: string]: number[][] };
function recordPlaces(ctx: EvalContext, instances: readonly Instance[]): void {
  const clean = (v: number) => (Math.abs(v) < 1e-12 ? 0 : Math.round(v * 1e9) / 1e9);
  const places = instances.map((inst) => { const t: number[] = []; for (let r = 1; r <= 3; r++) for (let c = 1; c <= 4; c++) t.push(clean(inst.trsf.Value(r, c))); return t; });
  ctx.setExtra(PATTERN_EXTRA, { ...(ctx.extra<PatternPlaces>(PATTERN_EXTRA) || {}), [ctx.feature.id]: places });
}

/** Run the copy part of a pattern, once its instances are known. */
export function copyInstances(ctx: EvalContext, p: CopyParams & { [k: string]: any }, instances: Instance[], noun: string, reflect = false): void | Promise<void> {
  if (!reflect) recordPlaces(ctx, instances);
  if (p.of !== "bodies" && p.reapply) {
    if (reflect) throw ctx.fail("A mirror copies what the features did; it cannot rebuild them mirrored. Turn off Rebuild each copy.");
    return reapplyFeatures(ctx, Array.isArray(p.features) ? p.features : [], instances, { noun });
  }
  if (p.of === "bodies") patternBodies(ctx, Array.isArray(p.bodies) ? p.bodies : [], instances, { reflect, merge: !!p.merge });
  else patternFeatures(ctx, Array.isArray(p.features) ? p.features : [], instances, { reflect, noun });
}

/** A whole number of copies, at least one, with a sentence when it is not. */
export function countOf(ctx: EvalContext, n: unknown, what: string): number {
  const v = Number(n);
  if (!Number.isFinite(v) || v < 1 || Math.round(v) !== v) throw ctx.fail(`The ${what} must be a whole number, one or more.`);
  if (v > 2000) throw ctx.fail(`The ${what} is too large (at most 2000).`);
  return v;
}
