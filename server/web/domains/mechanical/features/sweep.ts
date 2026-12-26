// sweep.ts — the Sweep feature: the closed regions of a sketch carried along a path (sketch curves, edges or a
// reference curve such as a helix), as a new body, added, or removed.  Picking one curve of a sketch path picks
// the curves joined to it.  A path with sharp corners is swept with rounded or mitred corners.  Faces:
// `<id>:start:<region>`, `<id>:end:<region>`, and `<id>:side:<entity>` for the faces swept by each profile
// curve (`~2`, `~3` along a path of several pieces).  kernel/ops/sweep-pipe.ts does the sweeping.
import { defineFeature } from "../core/feature";
import type { EvalContext } from "../kernel/types";
import { pathWire } from "../kernel/ops/sweep-path";
import { sweepRegion } from "../kernel/ops/sweep-pipe";
import { applyOperation, operationFields, type Operation } from "../kernel/ops/sweep-apply";
import { isSurface, sweepSurface, withSurfaceType } from "../kernel/ops/surface-sweeps";
import type { RefTarget } from "./_refs";
import type { ProfileValue } from "./_profile";
import { resolveProfile } from "../kernel/ops/profile";
import { applyMode, needsSections, plainControl, sweepSections, thinRegion, type SweepControl, type SweepOrientation } from "../kernel/ops/sweep-sections";
import { axisOf } from "../kernel/ops/ref-geom";

/* eslint-disable @typescript-eslint/no-explicit-any */

export interface SweepParams {
  [key: string]: any;
  /** "surface": a sheet from the sketch's curves instead of a solid from its regions (kernel/ops/surface-sweeps.ts) */
  bodyType?: "solid" | "surface";
  /** the sketch and its regions, and / or flat faces of bodies (features/_profile.ts) */
  profile: ProfileValue | null;
  path: RefTarget[];
  corners: "round" | "sharp";
  /** how the profile is held as it travels: following the path, keeping its orientation, one direction locked, or turned towards a guide curve */
  orientation?: SweepOrientation;
  lockDirection?: RefTarget[]; guide?: RefTarget[];
  /** degrees the profile turns about the path by its end, and its size there relative to its start */
  twist?: number; endScale?: number;
  /** a wall along the profile's outline instead of the whole region */
  thin?: boolean; thickness?: number;
  operation: Operation;
  targets: string[];
}

export default defineFeature<SweepParams>({
  type: "sweep",
  title: "Sweep",
  icon: '<path class="f" d="M5 14.5c7 0 4.5-10.5 13-10.5h2v6h-2c-4.5 0-2 10.5-13 10.5z"/><path d="M5 14.5c7 0 4.5-10.5 13-10.5h2v6h-2c-4.5 0-2 10.5-13 10.5"/><ellipse cx="5" cy="17.5" rx="2" ry="3"/>',
  toolbarOrder: 24, toolbarSection: "solid", toolbarKeep: 80,
  defaults: () => ({ bodyType: "solid", profile: null, path: [], corners: "round", orientation: "normal", lockDirection: [], guide: [], twist: 0, endScale: 1, thin: false, thickness: 1, operation: "new", targets: [] }),
  schema: withSurfaceType([
    { key: "profile", label: "Profile", kind: "profile", faces: true, hint: "A sketch (then its regions), or flat faces of a part." },
    { key: "path", label: "Path", kind: "refs", of: ["edge"], datums: ["curve"], sketch: true, hint: "A sketch curve (the curves joined to it come too), edges, or a curve." },
    { key: "corners", label: "Corners", kind: "enum", options: [{ value: "round", label: "Round" }, { value: "sharp", label: "Sharp" }], hint: "How the profile turns where the path has a sharp corner." },
    { key: "orientation", label: "Profile control", kind: "enum", options: [{ value: "normal", label: "Follow path" }, { value: "keep", label: "Keep orientation" }, { value: "lock", label: "Lock direction" }, { value: "guide", label: "Follow guide" }], hint: "Follow path: the profile turns with the path. Keep orientation: it stays parallel to where it started. Lock direction: it turns only about the picked direction. Follow guide: it stays turned towards a second curve." },
    { key: "lockDirection", label: "Direction", kind: "refs", of: ["edge", "face"], single: true, datums: ["axis", "plane"], planes: true, hint: "A straight edge, an axis, or a flat face (its normal).", visible: (p) => p.orientation === "lock" },
    { key: "guide", label: "Guide", kind: "refs", of: ["edge"], datums: ["curve"], sketch: true, hint: "A second curve running beside the path.", visible: (p) => p.orientation === "guide" },
    { key: "twist", label: "Twist", kind: "number", unit: "deg", step: 15, hint: "How far the profile has turned about the path when it reaches the end.", visible: (p) => p.orientation !== "lock" && p.orientation !== "guide" },
    { key: "endScale", label: "Scale at the end", kind: "number", unit: "none", min: 0.01, step: 0.1, hint: "The profile's size at the end of the path, relative to the start (1: unchanged). It grows or shrinks about the path.", visible: (p) => p.orientation !== "lock" && p.orientation !== "guide" },
    { key: "thin", label: "Thin", kind: "boolean", hint: "A wall along the profile's outline instead of the whole region." },
    { key: "thickness", label: "Wall thickness", kind: "number", unit: "mm", min: 0.001, step: 0.5, hint: "Measured into the profile.", visible: (p) => !!p.thin },
    ...operationFields,
  ], ["operation", "targets", "thin", "thickness", "twist", "endScale"]),

  evaluate(ctx: EvalContext, p: SweepParams) {
    if (isSurface(p)) {
      const c = sweepControl(ctx, { ...p, twist: 0, endScale: 1 });
      return sweepSurface(ctx, p, plainControl(c) ? undefined : (ps, origin, normal) => applyMode(ctx, ps, c, origin, normal));
    }
    const path = Array.isArray(p.path) ? p.path : [];
    const { regions, sketchId } = resolveProfile(ctx, p.profile, "sweep");
    if (sketchId && path.some((t) => t.kind === "sketch" && t.feature === sketchId)) throw ctx.fail("The path must be in a different sketch from the profile.");
    const spine = pathWire(ctx, path);
    const control = sweepControl(ctx, p);
    const tools = regions.map((region) => {
      const r = p.thin ? { ...region, ...thinRegion(ctx, region, Number(p.thickness)) } : region;
      if (needsSections(control)) return sweepSections(ctx, spine, r, control);
      return sweepRegion(ctx, spine, r, p.corners === "sharp" ? "sharp" : "round", plainControl(control) ? undefined : (ps) => applyMode(ctx, ps, control, region.frame.origin, region.frame.normal));
    });
    applyOperation(ctx, tools, p.operation, p.targets, regions.map((r) => (regions.length > 1 ? r.id : undefined)));
  },
});

/** What the parameters say about how the profile is held, turned and scaled along the path. */
export function sweepControl(ctx: EvalContext, p: SweepParams): SweepControl {
  const orientation: SweepOrientation = p.orientation === "keep" || p.orientation === "lock" || p.orientation === "guide" ? p.orientation : "normal";
  const fixed = orientation === "lock" || orientation === "guide";
  const one = <T,>(v: T[] | T | null | undefined): T | null => (Array.isArray(v) ? v[0] ?? null : v ?? null);
  return {
    orientation,
    lock: orientation === "lock" ? axisOf(ctx, one(p.lockDirection), "direction to lock").dir : null,
    guide: orientation === "guide" ? pathWire(ctx, Array.isArray(p.guide) ? p.guide : []) : null,
    twist: fixed ? 0 : Number(p.twist) || 0,
    scale: fixed ? 1 : p.endScale === undefined || p.endScale === null ? 1 : Number(p.endScale),
  };
}
