// check-sheet.ts — the "check-sheet" service: a body as a part cut from sheet (laser, water jet, punch, router):
// holes narrower than the sheet is thick, slots and notches too narrow, strips of material too narrow to
// survive, edges that are not square to the sheet (services/_manufacture.ts sheetCheck).
//
//   await kernel.call("check-sheet", { bodies?: [ids], thickness?, min_hole_ratio?, min_slot_ratio?, min_web_ratio?, values?: true })
//   → { bodies: [{ body, rev, thickness, normal, limits: { min_hole, min_slot, min_web }, holes: [{ face, diameter, at }],
//       slots: [{ face, width, at }], min_web, min_web_at, findings: [{ kind, severity, text, face?, at?, value?, limit? }], values? }] }
//
// The ratios are multiples of the thickness (1 each).  `values` is a Float32Array per vertex of the body's mesh at
// that `rev`: on a cut wall, the millimetres of material behind it; NaN elsewhere.
import type { Json } from "../../../shared/itemdoc/itemdoc";
import { defineService } from "../kernel/service";
import { bodiesAsked, meshOf } from "./_analysis";
import { sheetCheck, type SheetOptions } from "./_manufacture";

export default defineService({
  name: "check-sheet",
  run(ctx, args) {
    const a = (args || {}) as SheetOptions & { body?: string; bodies?: string[] | null; values?: boolean };
    const bodies = bodiesAsked(ctx, a).filter((b) => !b.sheet).map((body) => {
      const { values, ...r } = sheetCheck(meshOf(ctx, body), a);
      return { body: body.id, rev: body.rev, ...r, ...(a.values ? { values } : {}) };
    });
    return { bodies } as unknown as Json;
  },
});
