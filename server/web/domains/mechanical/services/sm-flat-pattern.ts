// sm-flat-pattern.ts — the flat pattern of every sheet metal model as the last regeneration left it: each
// connected piece laid flat (outline and holes, bend lines, forms), its bend table, and the DXF a person
// downloads (kernel/ops/sheetmetal-ops.ts `flatPattern`, `flatDxf`).
//
//   const r = await kernel.call("sm-flat-pattern", { dxf?: true, scale?: 1, insunits?: 4, extents?: false, table?: true })
//
// In the DXF: the outline on CUT, holes on CUT_INNER, bend lines on BEND_UP and BEND_DOWN, with `extents` the
// two lines each bend lies between on BEND_EXTENT, form centres on FORM, and (unless `table` is false) the bend
// table as text on BEND_TABLE.  Every piece also says its bends as data (FlatBend) and how much of it overlaps.
import type { Json } from "../../../shared/itemdoc/itemdoc";
import { defineService } from "../kernel/service";
import { EXTRA, type SMStore } from "../kernel/ops/sheetmetal";
import { flatDxf, flatPattern } from "../kernel/ops/sheetmetal-ops";

export default defineService({
  name: "sm-flat-pattern",
  run(ctx, raw) {
    const a = (raw || {}) as { dxf?: boolean; scale?: number; insunits?: number; extents?: boolean; table?: boolean };
    const store = (ctx.state.extras?.[EXTRA] || {}) as SMStore;
    // what laying flat makes in the kernel (moved faces, bend strips, their union) is only read here, so it is
    // freed when the answer is ready: the panel asks again on every change of the bodies
    const made: { delete(): void }[] = [];
    const keep = <T extends { delete(): void }>(x: T): T => { made.push(x); return x; };
    let models;
    try {
      models = Object.values(store).map((m) => {
        const pieces = flatPattern(ctx.k, m, keep).map((p) => ({
          ...p, name: Object.keys(m.roots).length > 1 ? `${m.name} (${p.root})` : m.name,
          dxf: a.dxf ? flatDxf(p, m.name, { scale: a.scale || 1, insunits: a.insunits || 4, extents: !!a.extents, table: a.table !== false, thickness: m.thickness, material: m.material }) : undefined,
        }));
        return { id: m.id, name: m.name, thickness: m.thickness, radius: m.radius, k: m.k, material: m.material || "", finished: m.finished, pieces };
      });
    } finally {
      for (const o of made.reverse()) { try { o.delete(); } catch (e) { /* already gone */ } }
    }
    return { models } as unknown as Json;
  },
});
