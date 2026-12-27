// frame-cut-list.ts — the cut lists of the part studio as the last regeneration left them: one table per Cut
// list feature, or, with none, one of every frame part (kernel/ops/cutlist.ts).
//
//   const r = await kernel.call("frame-cut-list", { csv?: true, totals?: false })   → { tables: [{ name, rows, totals, stock, csv? }] }
// (`totals`: the CSV ends with a line of totals)
//
// A row: item, qty, description, kind, length, the two end cuts (angle1/angle2 in degrees from square, end1/end2
// square | mitre | cope | trim), mass (kg each, from the part's own volume and its material's density),
// totalLength, totalMass, tag, bodies.  totals: parts, members, length (of the members), mass.  stock: the
// members' total length by profile.
import type { Json } from "../../../shared/itemdoc/itemdoc";
import { defineService } from "../kernel/service";
import { FRAME_EXTRA, type FrameStore } from "../kernel/ops/frame";
import { cutCsv, cutRows, cutTotals, stockLengths } from "../kernel/ops/cutlist";
import { CUTLIST_EXTRA, type CutListTable } from "../features/frame-cut-list";

export default defineService({
  name: "frame-cut-list",
  run(ctx, raw) {
    const a = (raw || {}) as { csv?: boolean; totals?: boolean };
    const store = (ctx.state.extras?.[FRAME_EXTRA] || {}) as FrameStore;
    const lists = Object.values((ctx.state.extras?.[CUTLIST_EXTRA] || {}) as { [id: string]: CutListTable });
    const live = new Map(ctx.state.bodies.map((b) => [b.id, b.name]));
    const nameOf = (id: string) => live.get(id) || id;
    const shapes = new Map(ctx.state.bodies.map((b) => [b.id, b.shape]));
    const volumeOf = (id: string): number => { const sh = shapes.get(id); return sh ? ctx.k.volume(sh) : 0; };
    const tables = (lists.length ? lists : [{ feature: "", name: "All frame parts", bodies: Object.keys(store) }]).map((t) => {
      const rows = cutRows(t.bodies.filter((b) => store[b] && live.has(b)).map((b) => store[b]), nameOf, volumeOf);
      return { feature: t.feature, name: t.name, rows, totals: cutTotals(rows), stock: stockLengths(rows), csv: a.csv ? cutCsv(rows, "mm", 1, !!a.totals) : undefined };
    }).filter((t) => t.rows.length || t.feature);
    return { tables } as unknown as Json;
  },
});
