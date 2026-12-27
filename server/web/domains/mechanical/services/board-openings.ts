// board-openings.ts — the "board-openings" service: what the Board openings features of the model made, as the last
// regeneration left them (features/board-openings.ts), and which parts of the boards run into or come too near
// a given body (the keep-out a mechanical part makes for the board).
//
//   await kernel.call("board-openings", {})
//   → { features: { <feature id>: { wall, openings: [{ board, part, kind, shape, width, height, radius, centre, direction, gap, cut }], skipped: [{ part, why }] } } }
//   await kernel.call("board-openings", { keepout: { body: <body id>, clearance?: mm } })
//   → the same, and keepout: { body, clearance, parts, findings: [{ board, part, body, kind: "collides" | "close", distance, overlap? }], nearest }
//
// The keep-out is the Board fit check's (features/board-fit.ts: the same findings, the same envelopes) asked of one
// body without a feature: every part envelope of every Board feature against that body.
import type { Json } from "../../../shared/itemdoc/itemdoc";
import { defineService } from "../kernel/service";
import { BOARD_FEATURES_EXTRA, type BoardFitFinding, type BoardFitResult } from "../features/board-fit";
import { BOARD_OPENINGS_EXTRA } from "../features/board-openings";
import { minDistance } from "./_measure-kernel";

/* eslint-disable @typescript-eslint/no-explicit-any */

export default defineService({
  name: "board-openings",
  run(ctx, args) {
    const a = (args || {}) as { keepout?: { body?: string; clearance?: number } };
    const out: any = { features: (ctx.state.extras?.[BOARD_OPENINGS_EXTRA] || {}) as Json };
    if (a.keepout && typeof a.keepout.body === "string") {
      const k = ctx.k, body = ctx.state.bodies.find((b) => b.id === a.keepout!.body || b.name === a.keepout!.body);
      if (!body) throw ctx.fail("The body to keep the board's parts out of no longer exists.");
      const clearance = Math.max(0, Number(a.keepout.clearance) || 0);
      const boards = (ctx.state.extras?.[BOARD_FEATURES_EXTRA] || []) as string[];
      if (!boards.length) throw ctx.fail("There is no board in this part studio: add a Board feature.");
      const findings: BoardFitFinding[] = [];
      let nearest: BoardFitResult["nearest"] = null, parts = 0;
      for (const f of boards) {
        const partsBody = ctx.state.bodies.find((b) => b.id === `${f}:parts`);
        if (!partsBody) continue;
        const prefix = `${f}:part:`;
        for (const solid of k.solids(partsBody.shape)) {
          let name = "";
          for (const face of k.sub(solid, "face")) {
            const n = partsBody.topo.faces.find((x) => x.shape.IsSame(face))?.name || "";
            if (n.startsWith(prefix)) { name = n.slice(prefix.length).replace(/:[^:]*$/, ""); break; }
          }
          parts++;
          const part = name || `part ${parts}`;
          const d = minDistance(k, solid, body.shape);
          const far = d ? d.distance : Infinity;
          let shared = 0;
          if (far <= 1e-9) { try { shared = Math.max(0, k.volume(k.boolean("common", { shape: solid, faces: [] }, { shape: body.shape, faces: body.topo.faces }, "keepout", (o: any) => o).shape)); } catch (e) { shared = 0; } }
          if (shared > 1e-3) { findings.push({ board: f, part, body: body.name, kind: "collides", distance: 0, overlap: Math.round(shared * 100) / 100 }); nearest = { part, body: body.name, distance: 0 }; continue; }
          const dist = Math.round(far * 1000) / 1000;
          if (!nearest || dist < nearest.distance) nearest = { part, body: body.name, distance: dist };
          if (far < clearance - 1e-6) findings.push({ board: f, part, body: body.name, kind: "close", distance: dist });
        }
      }
      findings.sort((x, y) => (x.kind === y.kind ? x.distance - y.distance || (x.part < y.part ? -1 : 1) : x.kind === "collides" ? -1 : 1));
      out.keepout = { body: body.id, clearance, parts, bodies: 1, findings, nearest } as BoardFitResult & { body: string };
    }
    return out as Json;
  },
});
