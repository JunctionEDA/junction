// board-openings.ts — the Board openings feature: an opening in a wall for every connector of a board that looks
// at it, in one feature, following the board.
//
// Pick a flat face of the wall (inside or outside; the lid's face for what looks up).  Every part of the Board
// features that stands within `reach` of that face and is a connector, a switch or an LED by its reference
// (J, P, CN, USB, X; SW, S, BTN; D, LED), or every part named in `parts`, gets an opening: the part's envelope as
// the wall sees it (the Board feature's `<f>:parts` body: the 3D model's extent, else the courtyard), grown by
// the clearance.  The shape is chosen by what the part is (a stadium for a USB-C sized slot, a round hole for a
// round part, a tactile switch or an LED's light pipe, else a rectangle with a corner radius) and each part can
// be overridden: `overrides` is text ("J1: stadium, clearance 0.3; SW1: round; D1: skip; J2: rectangle, radius 1,
// width 12, height 6, dx 0, dy 1") or the same as an object ({ J1: { shape: "stadium", clearance: 0.3 } }).
//
// It FOLLOWS the board because it reads the Board feature's solids each time it is built, and the Board feature
// is rebuilt whenever the board changes (board/README.md): a connector that moves takes its opening along, one
// swapped for another footprint gets an opening of the new size, one removed loses its opening, one added near
// the wall gets one.  Nothing is stored about the parts but the overrides, by reference designator.
//
// What it made is kept as data under the model's extras (BOARD_OPENINGS_EXTRA, by feature id) for the
// `board-openings` service, the assistant and a dialog: each opening's part, shape, size, centre and direction.
// Names: `<id>:<part>:side:<n>`, `:start`, `:end` on the walls of each opening.
import type { TopoDS_Face } from "replicad-opencascadejs";
import { defineFeature } from "../core/feature";
import { type GeomRef, type Vec3 } from "../core/geometry";
import { ShapeIndex } from "../kernel/occ";
import type { Body, EvalContext, NamedShape, Shape } from "../kernel/types";
import { BOARD_FEATURES_EXTRA } from "./board-fit";

/* eslint-disable @typescript-eslint/no-explicit-any */

export type OpeningShape = "rectangle" | "stadium" | "round";
export type PartKind = "connector" | "switch" | "led" | "other";
export interface OpeningOverride { shape?: OpeningShape; clearance?: number; radius?: number; width?: number; height?: number; dx?: number; dy?: number; skip?: boolean }
export interface BoardOpeningsParams {
  [key: string]: any;
  /** the Board features whose parts get openings; empty: every one before this feature */
  boards: string[];
  /** a flat face of the wall the openings go through */
  wall: GeomRef | null;
  /** which parts: "auto" (connectors, switches and LEDs near the wall), "all" (every part near it) */
  include: "auto" | "all";
  /** reference designators, separated by commas or spaces; when given, exactly these get openings wherever they stand */
  parts: string;
  /** how near the wall a part's envelope must come to get an opening (include auto or all) */
  reach: number;
  clearance: number;
  /** "auto", or one shape for every opening */
  shape: "auto" | OpeningShape;
  /** corner radius of rectangular openings */
  radius: number;
  /** the hole for an LED's light pipe; 0: the LED's own envelope */
  lightPipe: number;
  /** how far past the wall's face the cut goes; 0: through every body in the way */
  depth: number;
  /** how far behind the part's front the cut starts */
  back: number;
  /** per part: text or an object by reference designator */
  overrides: string | { [part: string]: OpeningOverride };
  targets: string[];
}

/** One opening as it was made. */
export interface BoardOpening {
  board: string; part: string; kind: PartKind; shape: OpeningShape;
  /** across the wall: along the wall face's own x and y */
  width: number; height: number; radius: number;
  /** the middle of the opening on the wall's face, and the way it is cut (from the board outwards) */
  centre: Vec3; direction: Vec3;
  /** how far the part's front is from the wall's face (negative: it reaches into the wall) */
  gap: number;
  cut: boolean;
}
export interface BoardOpeningsResult { wall: string; openings: BoardOpening[]; skipped: { part: string; why: string }[] }
export const BOARD_OPENINGS_EXTRA = "board-openings";

const SHAPES: OpeningShape[] = ["rectangle", "stadium", "round"];
const r3 = (v: number): number => { const x = Math.round(v * 1e3) / 1e3; return Object.is(x, -0) ? 0 : x; };

/** What a part is, from its reference designator: "J3" a connector, "SW1" a switch, "D2" an LED. */
export function partKind(ref: string): PartKind {
  const lead = (ref.match(/^[A-Za-z_]+/) || [""])[0].toUpperCase();
  if (["J", "P", "CN", "CON", "CONN", "X", "XS", "USB", "JP", "HDMI", "RJ", "SD", "TF", "BAT"].includes(lead)) return "connector";
  if (["SW", "S", "BTN", "BUTTON", "KEY", "K", "ENC", "RV"].includes(lead)) return "switch";
  if (["D", "LED", "DS", "LD"].includes(lead)) return "led";
  return "other";
}

/** The overrides as an object, from text ("J1: stadium, clearance 0.3; D1: skip") or an object; `problems` says what was not understood. */
export function parseOverrides(v: unknown): { by: { [part: string]: OpeningOverride }; problems: string[] } {
  const by: { [part: string]: OpeningOverride } = {}, problems: string[] = [];
  const num = (x: unknown): number | undefined => (typeof x === "number" && Number.isFinite(x) ? x : typeof x === "string" && x.trim() !== "" && Number.isFinite(Number(x)) ? Number(x) : undefined);
  if (v && typeof v === "object" && !Array.isArray(v)) {
    for (const [part, raw] of Object.entries(v as { [k: string]: any })) {
      if (!raw || typeof raw !== "object") { problems.push(`${part}: an override is { shape, clearance, radius, width, height, dx, dy, skip }`); continue; }
      const o: OpeningOverride = {};
      if (raw.shape !== undefined) { if (SHAPES.includes(raw.shape)) o.shape = raw.shape; else problems.push(`${part}: shape is rectangle, stadium or round`); }
      for (const k of ["clearance", "radius", "width", "height", "dx", "dy"] as const) if (raw[k] !== undefined) { const n = num(raw[k]); if (n === undefined) problems.push(`${part}: ${k} is a number`); else o[k] = n; }
      if (raw.skip === true) o.skip = true;
      by[part.trim()] = o;
    }
    return { by, problems };
  }
  if (typeof v !== "string" || !v.trim()) return { by, problems };
  for (const entry of v.split(/[;\n]+/)) {
    if (!entry.trim()) continue;
    const cut = entry.indexOf(":");
    if (cut < 0) { problems.push(`"${entry.trim()}": write "J1: stadium, clearance 0.3"`); continue; }
    const part = entry.slice(0, cut).trim(), o: OpeningOverride = {};
    for (const word of entry.slice(cut + 1).split(",")) {
      const w = word.trim().toLowerCase();
      if (!w) continue;
      const m = w.match(/^(clearance|radius|width|height|dx|dy)\s*=?\s*(-?[\d.]+)$/);
      if (w === "skip" || w === "none") o.skip = true;
      else if (w === "rect" || w === "rectangle") o.shape = "rectangle";
      else if (w === "stadium" || w === "slot" || w === "obround") o.shape = "stadium";
      else if (w === "round" || w === "circle" || w === "hole") o.shape = "round";
      else if (m && Number.isFinite(Number(m[2]))) o[m[1] as "clearance"] = Number(m[2]);
      else problems.push(`${part}: "${word.trim()}" is not understood (rectangle, stadium, round, skip, clearance 0.3, radius 1, width 12, height 6, dx 1, dy 1)`);
    }
    if (part) by[part] = o;
  }
  return { by, problems };
}

/** The shape an opening gets when nothing says otherwise. */
export function autoShape(kind: PartKind, ref: string, width: number, height: number, round: boolean): OpeningShape {
  const lo = Math.min(width, height), hi = Math.max(width, height);
  if (round || kind === "led") return "round";
  if (kind === "switch") return hi / Math.max(lo, 1e-9) < 1.25 ? "round" : "rectangle";
  if (kind === "connector" && (/^USB/i.test(ref) || (hi / Math.max(lo, 1e-9) >= 2.2 && lo <= 4.5))) return "stadium";
  return "rectangle";
}

export default defineFeature<BoardOpeningsParams>({
  type: "board-openings",
  title: "Board openings",
  icon: '<rect x="2.5" y="4.5" width="19" height="15" rx="1.5"/><rect class="f" x="5" y="9.5" width="6" height="4" rx="2"/><rect x="5" y="9.5" width="6" height="4" rx="2"/><rect class="f" x="13" y="9" width="3.5" height="5" rx="0.6"/><rect x="13" y="9" width="3.5" height="5" rx="0.6"/><circle class="s" cx="19" cy="11.5" r="1.2"/>',
  hint: "Openings in a wall for every connector, switch and LED of the board that looks at it; they follow the board",
  keywords: "board openings connector cutout usb barrel jack header switch button led light pipe enclosure wall port follow",
  toolbarOrder: 16.5, toolbarSection: "board", toolbarMenu: "Board", toolbarKeep: 60,
  defaults: () => ({ boards: [], wall: null, include: "auto", parts: "", reach: 3, clearance: 0.5, shape: "auto", radius: 0.5, lightPipe: 3, depth: 0, back: 1, overrides: "", targets: [] }),
  schema: [
    { key: "wall", label: "Wall", kind: "refs", of: ["face"], single: true, hint: "A flat face of the wall the openings go through: inside or outside. The lid's face for parts that look up." },
    { key: "boards", label: "Boards", kind: "features", types: ["board-reference"], hint: "Leave empty for every board in the part studio." },
    { key: "include", label: "Parts", kind: "enum", options: [{ value: "auto", label: "Connectors, switches, LEDs" }, { value: "all", label: "Every part near the wall" }], visible: (p) => !String(p.parts || "").trim() },
    { key: "parts", label: "Only these", kind: "text", hint: "Reference designators (J1, SW2): exactly these get openings, wherever they stand. Leave empty to take the parts near the wall." },
    { key: "reach", label: "Within", kind: "number", unit: "mm", min: 0, step: 0.5, hint: "A part whose envelope comes this near the wall's face gets an opening.", visible: (p) => !String(p.parts || "").trim() },
    { key: "clearance", label: "Clearance", kind: "number", unit: "mm", min: 0, step: 0.1 },
    { key: "shape", label: "Shape", kind: "enum", options: [{ value: "auto", label: "By the part" }, { value: "rectangle", label: "Rectangle" }, { value: "stadium", label: "Stadium" }, { value: "round", label: "Round" }] },
    { key: "radius", label: "Corner radius", kind: "number", unit: "mm", min: 0, step: 0.1, hint: "Of rectangular openings." },
    { key: "lightPipe", label: "LED hole", kind: "number", unit: "mm", min: 0, step: 0.5, hint: "The round hole over an LED, for a light pipe; 0 for the LED's own size." },
    { key: "depth", label: "Past the face", kind: "number", unit: "mm", min: 0, step: 1, hint: "How far past the wall's face the cut goes; 0 cuts through everything in the way." },
    { key: "back", label: "Start behind", kind: "number", unit: "mm", min: 0, step: 0.5, hint: "Start the cut this far behind the part's front." },
    { key: "overrides", label: "Per part", kind: "text", hint: "For example: J1: stadium, clearance 0.3; SW1: round; D1: skip; J2: rectangle, radius 1, width 12, height 6, dx 0, dy 1" },
    { key: "targets", label: "Bodies to cut", kind: "bodies", hint: "Leave empty for every body." },
  ],

  evaluate(ctx: EvalContext, p: BoardOpeningsParams) {
    const oc = ctx.oc as any, k = ctx.k, id = ctx.feature.id;
    if (!p.wall) throw ctx.fail("Pick a flat face of the wall the openings go through.");
    const known = ctx.extra<string[]>(BOARD_FEATURES_EXTRA) || [];
    const boards = Array.isArray(p.boards) && p.boards.length ? p.boards : known;
    if (!boards.length) throw ctx.fail("Board openings needs a board in the part studio: add a Board feature before it.");
    const res = ctx.resolve(p.wall);
    if (res.kind !== "face") throw ctx.fail("Pick a face of the wall.");
    const frame = k.faceFrame(res.shape as TopoDS_Face);
    if (!frame) throw ctx.fail("The wall's face must be flat. Pick a planar one.");
    const X = frame.x, Y = frame.y, N = frame.normal;
    const dotv = (a: Vec3, b: Vec3): number => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
    const clearance = Math.max(0, Number(p.clearance) || 0), back = Math.max(0, Number(p.back) || 0), reach = Math.max(0, Number(p.reach) || 0);
    const over = parseOverrides(p.overrides);
    const only = String(p.parts || "").split(/[\s,;]+/).map((s) => s.trim()).filter(Boolean);
    const onlyLow = only.map((s) => s.toLowerCase());

    const boxOf = (shape: Shape): Vec3[] => {
      const box = ctx.tmp(new oc.Bnd_Box());
      oc.BRepBndLib.Add(shape, box, false);
      const a = k.xyz(ctx.tmp(box.CornerMin())), b = k.xyz(ctx.tmp(box.CornerMax())), out: Vec3[] = [];
      for (const x of [a[0], b[0]]) for (const y of [a[1], b[1]]) for (const z of [a[2], b[2]]) out.push([x, y, z]);
      return out;
    };

    // every part of the boards as the wall sees it
    interface Seen { board: string; part: string; round: boolean; u0: number; u1: number; v0: number; v1: number; front: number; d: Vec3 }
    const seen: Seen[] = [];
    for (const f of boards) {
      const partsBody = ctx.body(`${f}:parts`), laminate = ctx.body(`${f}:board`);
      if (!partsBody && !laminate) throw ctx.fail("A board is no longer there, or failed to build. Choose the boards again.");
      if (!partsBody) continue;
      // the way out: from the board towards the wall's face
      const mid: Vec3 = [0, 0, 0], corners = boxOf((laminate || partsBody).shape);
      for (const c of corners) { mid[0] += c[0] / 8; mid[1] += c[1] / 8; mid[2] += c[2] / 8; }
      const out = dotv([frame.origin[0] - mid[0], frame.origin[1] - mid[1], frame.origin[2] - mid[2]], N) >= 0 ? 1 : -1;
      const d: Vec3 = [N[0] * out, N[1] * out, N[2] * out];
      const prefix = `${f}:part:`;
      for (const solid of k.solids(partsBody.shape)) {
        let name = "", round = false, axis: Vec3 | null = null;
        for (const face of k.sub(solid, "face")) {
          const n = partsBody.topo.faces.find((x) => x.shape.IsSame(face))?.name || "";
          if (!n.startsWith(prefix)) continue;
          if (!name) name = n.slice(prefix.length).replace(/:[^:]*$/, "");
          if (/:side$/.test(n)) round = true;
          if (/:top$/.test(n)) { const ff = k.faceFrame(face as TopoDS_Face); if (ff) axis = ff.normal; }
        }
        if (!name) continue;
        let pts: Vec3[] = k.sub(solid, "vertex").map((v) => k.vertexPoint(v));
        if (round || pts.length < 8) pts = boxOf(solid);
        const s: Seen = { board: f, part: name, round: round && !!axis && Math.abs(dotv(axis, d)) > 0.999, u0: Infinity, u1: -Infinity, v0: Infinity, v1: -Infinity, front: -Infinity, d };
        for (const q of pts) { const u = dotv(q, X), v = dotv(q, Y), w = dotv(q, d); if (u < s.u0) s.u0 = u; if (u > s.u1) s.u1 = u; if (v < s.v0) s.v0 = v; if (v > s.v1) s.v1 = v; if (w > s.front) s.front = w; }
        seen.push(s);
      }
    }
    seen.sort((a, b) => (a.part < b.part ? -1 : a.part > b.part ? 1 : 0));

    const wanted = Array.isArray(p.targets) ? p.targets : [];
    const targetsNow = (): Body[] => (wanted.length ? wanted.map((b) => ctx.body(b)).filter((b): b is Body => !!b && !b.reference) : ctx.bodies().slice());
    if (!targetsNow().length) throw ctx.fail("There is no body to cut the openings in.");

    const openings: BoardOpening[] = [], skipped: { part: string; why: string }[] = [];
    const lowNames = new Set(seen.map((s) => s.part.toLowerCase()));
    for (const name of only) if (!lowNames.has(name.toLowerCase())) skipped.push({ part: name, why: "is not on the board (or is lower than the Board feature's \"Parts from\")" });
    for (const name of Object.keys(over.by)) if (!lowNames.has(name.toLowerCase())) skipped.push({ part: name, why: "has an override but is not on the board" });
    const overrideOf = (part: string): OpeningOverride => { const key = Object.keys(over.by).find((x) => x.toLowerCase() === part.toLowerCase()); return key ? over.by[key] : {}; };

    for (const s of seen) {
      const ov = overrideOf(s.part), kind = partKind(s.part);
      const plane = dotv(frame.origin, s.d), gap = plane - s.front;
      if (only.length) { if (!onlyLow.includes(s.part.toLowerCase())) continue; }
      else {
        if (gap > reach + 1e-9) continue;
        if (p.include !== "all" && kind === "other" && !Object.keys(ov).length) continue;
      }
      if (ov.skip) { skipped.push({ part: s.part, why: "skipped by its override" }); continue; }
      const c = ov.clearance !== undefined ? Math.max(0, ov.clearance) : clearance;
      const w0 = s.u1 - s.u0, h0 = s.v1 - s.v0;
      let shape: OpeningShape = ov.shape || (p.shape !== "auto" && SHAPES.includes(p.shape as OpeningShape) ? (p.shape as OpeningShape) : autoShape(kind, s.part, w0, h0, s.round));
      let width = ov.width !== undefined ? ov.width : w0 + 2 * c, height = ov.height !== undefined ? ov.height : h0 + 2 * c;
      if (shape === "round") {
        const pipe = Number(p.lightPipe) || 0;
        const dia = ov.width !== undefined ? ov.width : kind === "led" && pipe > 0 && !ov.shape && !s.round ? pipe : Math.max(w0, h0) + 2 * c;
        width = dia; height = dia;
      }
      if (!(width > 1e-6) || !(height > 1e-6)) { skipped.push({ part: s.part, why: "its envelope is too small to make an opening from" }); continue; }
      let radius = shape === "round" ? width / 2 : shape === "stadium" ? Math.min(width, height) / 2 : Math.max(0, ov.radius !== undefined ? ov.radius : Number(p.radius) || 0);
      if (shape === "rectangle") radius = Math.min(radius, Math.min(width, height) / 2 - 1e-6);
      if (shape === "stadium" && Math.abs(width - height) < 1e-6) shape = "round";
      const cu = (s.u0 + s.u1) / 2 + (ov.dx || 0), cv = (s.v0 + s.v1) / 2 + (ov.dy || 0);

      // the tool: that outline from behind the part's front (or the wall's face, whichever is nearer the board) outwards
      const start = Math.min(s.front, plane) - back;
      let end = plane + Math.max(0, Number(p.depth) || 0);
      if (!(Number(p.depth) > 0)) { for (const b of targetsNow()) for (const q of boxOf(b.shape)) end = Math.max(end, dotv(q, s.d) + 1); }
      const len = end - start;
      if (!(len > 1e-6)) { skipped.push({ part: s.part, why: "the wall is behind it" }); continue; }
      const at = (u: number, v: number): Vec3 => [X[0] * u + Y[0] * v + s.d[0] * start, X[1] * u + Y[1] * v + s.d[1] * start, X[2] * u + Y[2] * v + s.d[2] * start];
      const P = (u: number, v: number) => ctx.tmp(k.pnt(at(cu + u, cv + v)));
      const dirD = ctx.tmp(k.dir(s.d)), dirX = ctx.tmp(k.dir(X));
      const mw = ctx.tmp(new oc.BRepBuilderAPI_MakeWire());
      const sides: { edge: any; name: string }[] = [];
      const key = `${id}:${s.part}`;
      const addEdge = (e: any): void => { mw.Add(ctx.tmp(e)); sides.push({ edge: ctx.tmp(mw.Edge()), name: `${key}:side:${sides.length}` }); };
      const line = (a: [number, number], b: [number, number]): void => { if (Math.hypot(a[0] - b[0], a[1] - b[1]) > 1e-9) addEdge(ctx.tmp(new oc.BRepBuilderAPI_MakeEdge(P(a[0], a[1]), P(b[0], b[1]))).Edge()); };
      const arc = (a: [number, number], m: [number, number], b: [number, number]): void => {
        const mk = ctx.tmp(new oc.GC_MakeArcOfCircle(P(a[0], a[1]), P(m[0], m[1]), P(b[0], b[1])));
        if (mk.IsDone()) addEdge(ctx.tmp(new oc.BRepBuilderAPI_MakeEdge(ctx.tmp(mk.Value()))).Edge()); else line(a, b);
      };
      if (shape === "round") addEdge(ctx.tmp(new oc.BRepBuilderAPI_MakeEdge(ctx.tmp(new oc.gp_Circ(ctx.tmp(new oc.gp_Ax2(P(0, 0), dirD, dirX)), width / 2)))).Edge());
      else {
        const a = width / 2, b = height / 2, r = radius, q = r * (1 - Math.SQRT1_2);
        // counter-clockwise from the bottom side; each corner an arc through its middle
        line([-a + r, -b], [a - r, -b]);
        if (r > 1e-9) arc([a - r, -b], [a - q, -b + q], [a, -b + r]);
        line([a, -b + r], [a, b - r]);
        if (r > 1e-9) arc([a, b - r], [a - q, b - q], [a - r, b]);
        line([a - r, b], [-a + r, b]);
        if (r > 1e-9) arc([-a + r, b], [-a + q, b - q], [-a, b - r]);
        line([-a, b - r], [-a, -b + r]);
        if (r > 1e-9) arc([-a, -b + r], [-a + q, -b + q], [-a + r, -b]);
      }
      if (!mw.IsDone()) { skipped.push({ part: s.part, why: "its outline could not be closed" }); continue; }
      const pln = ctx.tmp(new oc.gp_Pln(ctx.tmp(new oc.gp_Ax3(P(0, 0), dirD, dirX))));
      const mf = ctx.tmp(new oc.BRepBuilderAPI_MakeFace(pln, ctx.tmp(mw.Wire()), true));
      if (!mf.IsDone()) { skipped.push({ part: s.part, why: "its outline could not be made into a face" }); continue; }
      const prism = ctx.own(new oc.BRepPrimAPI_MakePrism(ctx.tmp(mf.Face()), ctx.tmp(k.vec([s.d[0] * len, s.d[1] * len, s.d[2] * len])), false, true));
      prism.Build();
      if (!prism.IsDone()) { skipped.push({ part: s.part, why: "the opening could not be built" }); continue; }
      const tool = ctx.own(prism.Shape());
      const named = new ShapeIndex<string>(k);
      named.add(ctx.tmp(prism.FirstShape()), `${key}:start`);
      named.add(ctx.tmp(prism.LastShape()), `${key}:end`);
      for (const sd of sides) for (const f of k.list(prism.Generated(sd.edge))) if (!named.has(f)) named.add(f, sd.name);
      const toolFaces: NamedShape[] = k.namedFaces(tool, (f) => named.get(f) ?? null, id);

      let cut = false;
      for (const body of targetsNow()) {
        const r = k.boolean("cut", { shape: body.shape, faces: body.topo.faces }, { shape: tool, faces: toolFaces }, id, ctx.own);
        const was = k.volume(body.shape), now = k.volume(r.shape);
        if (Math.abs(was - now) <= 1e-9 * Math.max(1, was)) continue;
        cut = true;
        const solids = k.solids(r.shape);
        if (!solids.length) { ctx.removeBody(body); continue; }
        ctx.replaceBody(body, solids[0], r.names);
        solids.slice(1).forEach((sol, i) => ctx.addBody(sol, r.names, { suffix: `${s.part}.${body.id}.piece${i + 2}`, name: `${body.name} (${i + 2})` }));
      }
      const centre: Vec3 = [X[0] * cu + Y[0] * cv + s.d[0] * plane, X[1] * cu + Y[1] * cv + s.d[1] * plane, X[2] * cu + Y[2] * cv + s.d[2] * plane];
      openings.push({ board: s.board, part: s.part, kind, shape, width: r3(width), height: r3(height), radius: r3(radius), centre: [r3(centre[0]), r3(centre[1]), r3(centre[2])], direction: [r3(s.d[0]), r3(s.d[1]), r3(s.d[2])], gap: r3(gap), cut });
    }

    const result: BoardOpeningsResult = { wall: res.name, openings, skipped };
    ctx.setExtra(BOARD_OPENINGS_EXTRA, { ...(ctx.extra<{ [id: string]: BoardOpeningsResult }>(BOARD_OPENINGS_EXTRA) || {}), [id]: result });
    const sayOne = (o: BoardOpening): string => `${o.part} (${o.shape === "round" ? `round ${o.width}` : `${o.shape} ${o.width} x ${o.height}`})`;
    const notes: string[] = [...over.problems.map((m) => `Per part: ${m}.`), ...skipped.filter((x) => !/skipped by/.test(x.why)).map((x) => `${x.part} ${x.why}.`)];
    const missed = openings.filter((o) => !o.cut);
    if (missed.length) notes.push(`${missed.map((o) => o.part).join(", ")}: nothing was cut (the opening does not reach a body).`);
    if (!openings.length) notes.unshift(only.length ? "No opening was made." : `No ${p.include === "all" ? "part" : "connector, switch or LED"} of the board comes within ${reach} mm of that face: nothing to open. Pick the wall they look at, give more reach, or name the parts.`);
    if (notes.length) ctx.warn(notes.join(" "));
    if (openings.length) ctx.info(`${openings.length} ${openings.length === 1 ? "opening" : "openings"}: ${openings.slice(0, 10).map(sayOne).join(", ")}${openings.length > 10 ? `, and ${openings.length - 10} more` : ""}. They follow the board.`);
  },
});
