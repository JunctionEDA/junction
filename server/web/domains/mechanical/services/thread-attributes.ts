// thread-attributes.ts — what the threaded faces and the holes of the part studio carry, as the last
// regeneration left them: each tapped hole's and each external thread's designation, pitch, depth and class
// (features/_hole-standards.ts ThreadAttribute), with the body its face is on now, and each Hole feature's
// callout.  For drawings, exports and the assistant.
//
//   const r = await kernel.call("thread-attributes", {})   → { threads: [ThreadAttribute & { body }], holes: [HoleCallout] }
import type { Json } from "../../../shared/itemdoc/itemdoc";
import { defineService } from "../kernel/service";
import { HOLE_EXTRA, THREAD_EXTRA, type HoleStore, type ThreadStore } from "../features/_hole-standards";

export default defineService({
  name: "thread-attributes",
  run(ctx) {
    const store = (ctx.state.extras?.[THREAD_EXTRA] || {}) as ThreadStore;
    const holes = (ctx.state.extras?.[HOLE_EXTRA] || {}) as HoleStore;
    const where = new Map<string, string>();
    for (const b of ctx.state.bodies) for (const f of b.topo.faces) if (!where.has(f.name)) where.set(f.name, b.id);
    // a thread whose face is gone (the hole was cut away, the body deleted) is left out
    const threads = Object.values(store).filter((t) => where.has(t.face)).map((t) => ({ ...t, body: where.get(t.face)! }));
    return { threads, holes: Object.values(holes) } as unknown as Json;
  },
});
