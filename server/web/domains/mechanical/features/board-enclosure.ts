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
// Following the board.  A feature that names its board (`board`, a document id) and has `follow` on is planned
// again whenever the board's outline, holes or parts change: board/enclosure-follow.ts asks the engine for a plan
// with this feature's options (wall, gap, lid, lip, vents, …) and lays the fresh recipe over `bodies` in the
// worker's input, with a transient `$follow` saying how that went.  The stored `bodies` are the last good plan
// (the page writes each fresh one back, with `builtFor`: the board change it was planned for), so a build where
// the engine cannot run (no engine on this server, a browser without it) still has the case as it last was, and
// says "Not following the board: …" on the feature.  A feature without `board` is a plain copy, as before.
//
// Made by the board editor (pcbdialogs/enclosure.ts) and the MCP tool enclosure_from_board, not from the toolbar.
// Names: `<id>:<body>:<n>:…`.
import { defineFeature } from "../core/feature";
import type { Frame } from "../core/geometry";
import type { NamedResult } from "../kernel/occ";
import type { EvalContext } from "../kernel/types";
import { circle, cut, extruded, fuse, poly, type V2 } from "../kernel/ops/cf-hw";
import { ENCLOSURE_OPTION_DEFAULTS, type EnclosureBuiltFor, type EnclosureFollowState } from "../board/enclosure-plan";

/* eslint-disable @typescript-eslint/no-explicit-any */

export interface RecipeShape { type: "prism" | "cylinder"; pts?: V2[]; holes?: V2[][]; x?: number; y?: number; r?: number; z0: number; z1: number }
export interface RecipeOp { op: "add" | "cut"; role: string; ref?: string; shape: RecipeShape }
export interface RecipeBody { name: string; ops: RecipeOp[] }

export interface BoardEnclosureParams {
  [key: string]: any;
  /** the board this case is fitted to (a document id), or null for a plain copy of a plan */
  board?: string | null;
  /** plan again when the board changes */
  follow?: boolean;
  /** references whose opening is left out, separated by commas or spaces */
  skip?: string;
  /** the plan's `bodies`: the last good plan when the board is followed */
  bodies: RecipeBody[];
  /** the plan's z.bottom and z.top, for laying the bodies out to print */
  bottom: number; top: number;
  printable: boolean;
  /** laid out to print: how far the lid stands beside the base, along X (0: both at the board's place) */
  spread?: number;
  builtFor?: EnclosureBuiltFor | null;
  $follow?: EnclosureFollowState;
}

/** Board millimetres (Y down, z from the back face) into the part studio, for one body. */
export function enclosureFrame(body: string, p: { bottom: number; top: number; printable?: boolean; spread?: number }): Frame {
  if (p.printable && body === "Lid") return { origin: [Number(p.spread) || 0, 0, p.top], x: [1, 0, 0], y: [0, 1, 0], normal: [0, 0, -1] };
  if (p.printable) return { origin: [0, 0, -p.bottom], x: [1, 0, 0], y: [0, -1, 0], normal: [0, 0, 1] };
  return { origin: [0, 0, 0], x: [1, 0, 0], y: [0, -1, 0], normal: [0, 0, 1] };
}

const follows = (p: { [key: string]: any }): boolean => typeof p.board === "string" && !!p.board && p.follow !== false;

export default defineFeature<BoardEnclosureParams>({
  type: "board-enclosure",
  title: "Enclosure from board",
  icon: '<path class="f" d="M3 10l5-3h13v9l-5 3H3z"/><path d="M3 10l5-3h13v9l-5 3H3zM3 10h13l5-3M16 10v9"/><rect class="s" x="6" y="11.5" width="8" height="2" rx="0.5"/>',
  hint: "The case Tools > Enclosure from Board fitted to a board: base and lid. It follows the board",
  keywords: "enclosure case housing board pcb box standoffs openings connectors lid",
  toolbar: false,
  defaults: () => ({ board: null, follow: true, ...ENCLOSURE_OPTION_DEFAULTS, skip: "", bodies: [], bottom: 0, top: 0, printable: false, spread: 0, builtFor: null }),
  schema: [
    { key: "board", label: "Board", kind: "document", docTypes: ["kicad_pcb"], hint: "The board this case is fitted to. Without one the case is a plain copy of a plan." },
    { key: "follow", label: "Follow the board", kind: "boolean", hint: "Plan the case again when the board's outline, mounting holes or parts change.", visible: (p) => typeof p.board === "string" && !!p.board },
    { key: "wall", label: "Wall", kind: "number", unit: "mm", min: 0.4, step: 0.5, visible: follows },
    { key: "floor", label: "Floor and top", kind: "number", unit: "mm", min: 0.4, step: 0.5, visible: follows },
    { key: "gap", label: "Gap to the board", kind: "number", unit: "mm", min: 0, step: 0.1, visible: follows },
    { key: "topClearance", label: "Room above parts", kind: "number", unit: "mm", min: 0, step: 0.5, visible: follows },
    { key: "bottomClearance", label: "Room below parts", kind: "number", unit: "mm", min: 0, step: 0.5, visible: follows },
    { key: "minStandoff", label: "Lowest standoff", kind: "number", unit: "mm", min: 0, step: 0.5, visible: follows },
    { key: "screw", label: "Screws", kind: "enum", options: [{ value: "auto", label: "To fit the holes" }, { value: "M2", label: "M2" }, { value: "M2.5", label: "M2.5" }, { value: "M3", label: "M3" }, { value: "M4", label: "M4" }], visible: follows },
    { key: "lidScrews", label: "Screw the lid through the board", kind: "boolean", visible: follows },
    { key: "lip", label: "Locating lip", kind: "boolean", visible: follows },
    { key: "lipHeight", label: "Lip height", kind: "number", unit: "mm", min: 0, step: 0.5, visible: (p) => follows(p) && p.lip !== false },
    { key: "openings", label: "Openings for the parts at the edge", kind: "boolean", visible: follows },
    { key: "openingClearance", label: "Around each part", kind: "number", unit: "mm", min: 0, step: 0.1, visible: (p) => follows(p) && p.openings !== false },
    { key: "skip", label: "No opening for", kind: "text", hint: "References whose opening is left out: J1, J3", visible: (p) => follows(p) && p.openings !== false },
    { key: "vents", label: "Vent slots in the lid", kind: "boolean", visible: follows },
    { key: "ventWidth", label: "Vent width", kind: "number", unit: "mm", min: 0.5, step: 0.5, visible: (p) => follows(p) && p.vents === true },
    { key: "ventPitch", label: "Vent spacing", kind: "number", unit: "mm", min: 1, step: 0.5, visible: (p) => follows(p) && p.vents === true },
    { key: "printable", label: "Laid out to print", kind: "boolean", hint: "The base on its floor and the lid turned over onto its top." },
  ],

  evaluate(ctx: EvalContext, p: BoardEnclosureParams) {
    const bodies = Array.isArray(p.bodies) ? p.bodies : [];
    if (!bodies.length && follows(p) && p.$follow && p.$follow.state === "planning") throw ctx.fail("The enclosure is being planned for the board. It appears as soon as the plan has arrived.");
    if (!bodies.length && follows(p) && p.$follow && p.$follow.state === "frozen") throw ctx.fail(`The enclosure has no plan yet and cannot be planned: ${p.$follow.note || "the board engine is not available here"}.`);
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
    // how following the board went: said on the feature, never a failure (the last good plan was built)
    const fs = p.$follow, notes: string[] = [];
    if (follows(p)) {
      if (fs && fs.state === "planning") { /* the plan is on its way: built as it last was, for a moment */ }
      else if (!fs || fs.state === "frozen") {
        const was = p.builtFor && typeof p.builtFor.seq === "number" ? ` The case is as it was planned for the board's change ${p.builtFor.seq}.` : " The case is as it was last planned.";
        notes.push(`Not following the board: ${(fs && fs.note) || "the board engine is not available here"}.${was}`);
      } else if (fs.state === "following") ctx.info(`Follows the board${typeof fs.seq === "number" && fs.seq > 0 ? ` (planned for its change ${fs.seq})` : ""}.`);
      for (const w of (fs && fs.warnings) || []) notes.push(w);
    } else if (typeof p.board === "string" && p.board) notes.push("Not following the board: Follow the board is off.");
    if (notes.length) ctx.warn(notes.join(" "));
  },
});
