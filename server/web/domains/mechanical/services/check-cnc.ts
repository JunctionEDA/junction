// check-cnc.ts — the "check-cnc" service: can a 3-axis mill make a body from a list of setups?  Inside corners
// sharper than the cutter, inside radii under its radius, pockets too deep for it, surfaces no setup reaches
// (undercuts), holes along no setup, thin walls (services/_manufacture.ts cncCheck).
//
//   await kernel.call("check-cnc", { bodies?: [ids], setups?: [[x, y, z] | "z", …], tool_diameter?, max_depth_ratio?,
//                                    min_wall?, values?: true })
//   → { setups, limits, bodies: [{ body, rev, sharp_corners: [{ edge, faces, at, length, along_tool }],
//       tight_radii: [{ face, radius, at }], min_internal_radius, pockets: [{ face, depth, ratio, at }],
//       unreachable: [{ face, area, at }], unreachable_area, min_wall, min_wall_at,
//       findings: [{ kind, severity, text, face?, at?, value?, limit? }], values? }] }
//
// A setup is the direction from the part to the spindle ("z": the tool comes down from above).  `values` is a
// Float32Array per vertex of the body's mesh at that `rev`: 1 where no setup's tool reaches the surface, else 0.
import type { Json } from "../../../shared/itemdoc/itemdoc";
import { defineService } from "../kernel/service";
import { bodiesAsked, directionOf, meshOf } from "./_analysis";
import { cncCheck, type CncOptions } from "./_manufacture";

export default defineService({
  name: "check-cnc",
  run(ctx, args) {
    const a = (args || {}) as Omit<CncOptions, "setups"> & { body?: string; bodies?: string[] | null; values?: boolean; setups?: unknown[] };
    const setups = (Array.isArray(a.setups) && a.setups.length ? a.setups : ["z"]).map((s) => directionOf(ctx, s));
    const bodies = bodiesAsked(ctx, a).filter((b) => !b.sheet).map((body) => {
      const { values, ...r } = cncCheck(meshOf(ctx, body), { ...a, setups });
      return { body: body.id, rev: body.rev, ...r, ...(a.values ? { values } : {}) };
    });
    return { setups: bodies[0] ? bodies[0].setups : setups, limits: bodies[0] ? bodies[0].limits : null, bodies } as unknown as Json;
  },
});
