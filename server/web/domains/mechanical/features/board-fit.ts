// board-fit.ts — the Board fit check: do the board's parts have room in the model around them?
//
// It makes no geometry.  Every part envelope of the Board features before it (their `<f>:parts` reference body,
// one solid per part) is held against the bodies of the model (the enclosure): a part that runs into a body, or
// comes closer to one than the clearance, is named in the feature's note; the laminate itself is checked for
// running into a body (it may touch: it rests on its standoffs).  As the Board feature follows the board, the
// check runs again whenever a part is moved, grows, or is added in the board editor, and the note is always
// about the board as it is now.  With nothing wrong it says how much room the tightest part has.
//
// The result is also kept as data under the model's extras ("board-fit", by feature id) for the assistant's
// tools.  Envelopes are boxes or cylinders around each part (board/README.md), so a clash is "the part's
// envelope", which errs on the safe side.
import { defineFeature } from "../core/feature";
import type { Vec3 } from "../core/geometry";
import type { Body, EvalContext, Shape } from "../kernel/types";

/* eslint-disable @typescript-eslint/no-explicit-any */

export interface BoardFitParams {
  [key: string]: any;
  /** the Board features to check; empty means every one before this feature */
  boards: string[];
  /** the bodies the parts must clear; empty means every body */
  targets: string[];
  /** the least room a part must have to a body */
  clearance: number;
  /** also check that the laminate does not run into a body */
  laminate: boolean;
}

/** One finding: a part (or "board" for the laminate) against a body. */
export interface BoardFitFinding { board: string; part: string; body: string; kind: "collides" | "close"; distance: number; overlap?: number }
export interface BoardFitResult { clearance: number; parts: number; bodies: number; findings: BoardFitFinding[]; nearest: { part: string; body: string; distance: number } | null }

/** Where the Board features of a model say that they are there (set by features/board-reference.ts). */
export const BOARD_FEATURES_EXTRA = "board-features";
export const BOARD_FIT_EXTRA = "board-fit";

type Box = [Vec3, Vec3];
const fmt = (v: number): string => String(Math.round(v * 100) / 100);

export default defineFeature<BoardFitParams>({
  type: "board-fit",
  title: "Board fit",
  icon: '<rect x="2.5" y="4.5" width="19" height="15" rx="1.5"/><rect class="f" x="6" y="9" width="12" height="6" rx="0.8"/><rect x="6" y="9" width="12" height="6" rx="0.8"/><path class="s" d="M2.5 12H6M18 12h3.5M4 10.8L5.4 12 4 13.2M20 10.8L18.6 12l1.4 1.2"/>',
  hint: "Checks that the board's parts clear the bodies around them, as the board is edited",
  keywords: "board fit check clearance collision interference enclosure pcb parts room",
  toolbarOrder: 18, toolbarSection: "board", toolbarMenu: "Board", toolbarKeep: 60,
  defaults: () => ({ boards: [], targets: [], clearance: 0.1, laminate: true }),
  schema: [
    { key: "boards", label: "Boards", kind: "features", types: ["board-reference"], hint: "Leave empty for every board in the part studio." },
    { key: "targets", label: "Against", kind: "bodies", hint: "The bodies the parts must clear. Leave empty for every body." },
    { key: "clearance", label: "Clearance", kind: "number", unit: "mm", min: 0, step: 0.05, hint: "A part closer to a body than this is reported." },
    { key: "laminate", label: "Check the board itself", kind: "boolean", hint: "Report a body that runs into the laminate (touching is fine)." },
  ],

  evaluate(ctx: EvalContext, p: BoardFitParams) {
    const oc = ctx.oc as any, k = ctx.k, id = ctx.feature.id;
    const clearance = Math.max(0, Number(p.clearance) || 0);
    const known = ctx.extra<string[]>(BOARD_FEATURES_EXTRA) || [];
    const boards = Array.isArray(p.boards) && p.boards.length ? p.boards : known;
    if (!boards.length) throw ctx.fail("Board fit needs a board in the part studio: add a Board feature before it.");
    const wanted = Array.isArray(p.targets) ? p.targets : [];
    const targets: Body[] = wanted.length ? wanted.map((b) => ctx.body(b)).filter((b): b is Body => !!b && !b.reference) : ctx.bodies().slice();
    if (!targets.length) throw ctx.fail("There is no body to check the board against.");

    const boxOf = (shape: Shape): Box => {
      const box = ctx.tmp(new oc.Bnd_Box());
      oc.BRepBndLib.Add(shape, box, false);
      return [k.xyz(ctx.tmp(box.CornerMin())), k.xyz(ctx.tmp(box.CornerMax()))];
    };
    /** how far apart two boxes are (0 when they overlap or touch) */
    const gap = (a: Box, b: Box): number => {
      let s = 0;
      for (let i = 0; i < 3; i++) { const d = Math.max(a[0][i] - b[1][i], b[0][i] - a[1][i], 0); s += d * d; }
      return Math.sqrt(s);
    };
    const distance = (a: Shape, b: Shape): number => {
      const d = ctx.tmp(new oc.BRepExtrema_DistShapeShape());
      d.LoadS1(a); d.LoadS2(b); d.Perform(ctx.tmp(new oc.Message_ProgressRange()));
      return d.IsDone() ? d.Value() : Infinity;
    };
    /** the volume two solids share */
    const overlap = (a: Shape, b: Body): number => {
      try { return Math.max(0, k.volume(k.boolean("common", { shape: a, faces: [] }, { shape: b.shape, faces: b.topo.faces }, id, ctx.tmp).shape)); }
      catch (e) { return 0; }
    };
    const boxes = targets.map((t) => boxOf(t.shape));

    const findings: BoardFitFinding[] = [];
    let nearest: BoardFitResult["nearest"] = null, parts = 0;
    const hold = (board: string, part: string, shape: Shape, touching: boolean): void => {
      const mine = boxOf(shape);
      targets.forEach((t, i) => {
        const far = gap(mine, boxes[i]);
        if (far > clearance + 1e-9 && (touching || (nearest && far >= nearest.distance))) return;   // too far to matter
        // shapes whose boxes overlap may run into each other: the shared volume says so even for one wholly inside the other
        const shared = far <= 1e-9 ? overlap(shape, t) : 0;
        if (shared > 1e-3) { findings.push({ board, part, body: t.name, kind: "collides", distance: 0, overlap: Math.round(shared * 100) / 100 }); if (!touching) nearest = { part, body: t.name, distance: 0 }; return; }
        if (touching) return;
        const d = distance(shape, t.shape);
        if (!nearest || d < nearest.distance) nearest = { part, body: t.name, distance: Math.round(d * 1000) / 1000 };
        if (d < clearance - 1e-6) findings.push({ board, part, body: t.name, kind: "close", distance: Math.round(d * 1000) / 1000 });
      });
    };
    for (const f of boards) {
      const partsBody = ctx.body(`${f}:parts`), laminate = ctx.body(`${f}:board`);
      if (!partsBody && !laminate) throw ctx.fail("A board to check is no longer there, or failed to build. Choose the boards again.");
      if (partsBody) {
        const prefix = `${f}:part:`;
        for (const solid of k.solids(partsBody.shape)) {
          // a part's faces are named `<f>:part:<part>:<side>`; the solid is the part its faces name
          let name = "";
          for (const face of k.sub(solid, "face")) {
            const n = partsBody.topo.faces.find((x) => x.shape.IsSame(face))?.name || "";
            if (n.startsWith(prefix)) { name = n.slice(prefix.length).replace(/:[^:]*$/, ""); break; }
          }
          parts++;
          hold(f, name || `part ${parts}`, solid, false);
        }
      }
      if (laminate && p.laminate !== false) hold(f, "board", laminate.shape, true);
    }

    const order = (a: BoardFitFinding, b: BoardFitFinding): number => (a.kind === b.kind ? a.distance - b.distance || (a.part < b.part ? -1 : 1) : a.kind === "collides" ? -1 : 1);
    findings.sort(order);
    const result: BoardFitResult = { clearance, parts, bodies: targets.length, findings, nearest };
    ctx.setExtra(BOARD_FIT_EXTRA, { ...(ctx.extra<{ [id: string]: BoardFitResult }>(BOARD_FIT_EXTRA) || {}), [id]: result });
    if (findings.length) {
      const say = (x: BoardFitFinding): string => x.part === "board" ? `the board itself runs into ${x.body}`
        : x.kind === "collides" ? `${x.part} runs into ${x.body} (${fmt(x.overlap || 0)} mm³)` : `${x.part} is ${fmt(x.distance)} mm from ${x.body}`;
      const shown = findings.slice(0, 8).map(say).join("; ");
      ctx.warn(`The board does not fit (${fmt(clearance)} mm clearance wanted): ${shown}${findings.length > 8 ? `; and ${findings.length - 8} more` : ""}.`);
    } else {
      const n = nearest as BoardFitResult["nearest"];
      ctx.info(`The board fits: ${parts} ${parts === 1 ? "part clears" : "parts clear"} ${targets.length === 1 ? targets[0].name : `the ${targets.length} bodies`} by at least ${fmt(clearance)} mm${n ? ` (tightest: ${n.part}, ${fmt(n.distance)} mm from ${n.body})` : ""}.`);
    }
  },
});
