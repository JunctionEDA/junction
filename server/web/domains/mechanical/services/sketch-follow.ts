// sketch-follow.ts — a sketch brought up to the model it follows, for the sketcher when a sketch is opened and
// for anything that wants the entities as the model now makes them:
// `await kernel.call("sketch-follow", { data, frame, feature? })` → `{ data, changed, lost, unsolved }`.
//
// The entities that follow the model (sketch/follow.ts: Use, Intersection, Silhouette, Pierce) are put where
// their sources are in the model as it was just before `feature` (the sketch itself) was built, or as the last
// regeneration left it.  What the Sketch feature does on every rebuild (kernel/ops/sketch-follow.ts), as an answer.
import type { Frame } from "../core/geometry";
import { followSketch } from "../kernel/ops/sketch-follow";
import { defineService } from "../kernel/service";
import type { SketchData } from "../sketch/format";

/* eslint-disable @typescript-eslint/no-explicit-any */

export default defineService({
  name: "sketch-follow",
  async run(ctx, args) {
    const a = args as unknown as { data?: SketchData; frame?: Frame; feature?: string } | null;
    if (!a || !a.data || !a.frame) throw ctx.fail("Nothing to follow.");
    const state = (a.feature && ctx.before ? ctx.before(a.feature) : null) || ctx.state;
    const scope = ctx.k.scope;
    try { return (await followSketch(ctx.oc, ctx.k, state, a.frame, a.data)) as any; } finally { ctx.k.scope = scope; }
  },
});
