// board-enclosure.ts — Enclosure from Board: the two-part case the board editor's Tools > Enclosure from Board
// fits to a board, built from the plan's recipe.
//
// The plan is the shared C++ core's (pcbnew/analysis/enclosure.cpp, engine analysis kind "enclosure"): it decides
// the walls, standoffs, posts, openings and vents, and hands them over as a list of extrusions (a polygon swept
// between two heights, or a cylinder), each added to or cut from a body, in order.  This feature only builds that
// list with the kernel, exactly as the desktop builds it with OpenCASCADE (enclosure_occ.cpp); it decides nothing.
//
// The recipe is in board millimetres (Y down) with z up from the board's back face; the bodies come out with Y up,
// in the frame of the board's STEP export.  `printable` lays them out for a printer instead: the base on its
// floor, the lid turned over onto its top.
//
// Made by the board editor (pcbdialogs/enclosure.ts), not from the toolbar.  Names: `<id>:<body>:<n>:…`.
import { defineFeature } from "../core/feature";
import type { Frame } from "../core/geometry";
import type { NamedResult } from "../kernel/occ";
import type { EvalContext } from "../kernel/types";
import { circle, cut, extruded, fuse, poly, type V2 } from "../kernel/ops/cf-hw";

/* eslint-disable @typescript-eslint/no-explicit-any */

export interface RecipeShape { type: "prism" | "cylinder"; pts?: V2[]; holes?: V2[][]; x?: number; y?: number; r?: number; z0: number; z1: number }
export interface RecipeOp { op: "add" | "cut"; role: string; ref?: string; shape: RecipeShape }
export interface RecipeBody { name: string; ops: RecipeOp[] }

export interface BoardEnclosureParams {
  [key: string]: any;
  /** the plan's `bodies` */
  bodies: RecipeBody[];
  /** the plan's z.bottom and z.top, for laying the bodies out to print */
  bottom: number; top: number;
  printable: boolean;
  /** laid out to print: how far the lid stands beside the base, along X (0: both at the board's place) */
  spread?: number;
}

/** Board millimetres (Y down, z from the back face) into the part studio, for one body. */
export function enclosureFrame(body: string, p: { bottom: number; top: number; printable?: boolean; spread?: number }): Frame {
  if (p.printable && body === "Lid") return { origin: [Number(p.spread) || 0, 0, p.top], x: [1, 0, 0], y: [0, 1, 0], normal: [0, 0, -1] };
  if (p.printable) return { origin: [0, 0, -p.bottom], x: [1, 0, 0], y: [0, -1, 0], normal: [0, 0, 1] };
  return { origin: [0, 0, 0], x: [1, 0, 0], y: [0, -1, 0], normal: [0, 0, 1] };
}

export default defineFeature<BoardEnclosureParams>({
  type: "board-enclosure",
  title: "Enclosure from board",
  icon: '<path class="f" d="M3 10l5-3h13v9l-5 3H3z"/><path d="M3 10l5-3h13v9l-5 3H3zM3 10h13l5-3M16 10v9"/><rect class="s" x="6" y="11.5" width="8" height="2" rx="0.5"/>',
  hint: "The case Tools > Enclosure from Board fitted to a board: base and lid",
  keywords: "enclosure case housing board pcb box standoffs openings connectors lid",
  toolbar: false,
  defaults: () => ({ bodies: [], bottom: 0, top: 0, printable: false, spread: 0 }),
  schema: [
    { key: "printable", label: "Laid out to print", kind: "boolean", hint: "The base on its floor and the lid turned over onto its top." },
  ],

  evaluate(ctx: EvalContext, p: BoardEnclosureParams) {
    const bodies = Array.isArray(p.bodies) ? p.bodies : [];
    if (!bodies.length) throw ctx.fail("The enclosure has no plan. Make it again from the board: Tools > Enclosure from Board.");
    const id = ctx.feature.id;
    for (const b of bodies) {
      const f = enclosureFrame(b.name, p);
      const key = String(b.name || "body").toLowerCase().replace(/[^a-z0-9]+/g, "-");
      let shape: NamedResult | null = null;
      (b.ops || []).forEach((op, n) => {
        const s = op.shape;
        if (!s || !(s.z1 > s.z0)) return;
        const prefix = `${id}:${key}:${op.role}${op.ref ? ":" + op.ref : ""}:${n}`;
        let tool: NamedResult;
        if (s.type === "cylinder") tool = extruded(ctx, f, circle([Number(s.x), Number(s.y)], Number(s.r)), [], s.z0, s.z1 - s.z0, prefix);
        else {
          if (!Array.isArray(s.pts) || s.pts.length < 3) return;
          tool = extruded(ctx, f, poly(s.pts), (s.holes || []).filter((h) => h.length >= 3).map((h) => poly(h)), s.z0, s.z1 - s.z0, prefix);
        }
        if (!shape) { if (op.op === "add") shape = tool; return; }
        shape = op.op === "add" ? fuse(ctx, shape, tool) : cut(ctx, shape, tool);
      });
      if (shape) ctx.addBody((shape as NamedResult).shape, (shape as NamedResult).names, { suffix: key, name: b.name });
    }
  },
});
