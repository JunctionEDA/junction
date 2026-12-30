// fs-run.mjs: a Part Studio with Junction's board feature, edited as a person would, read back: with the FeatureScript
// of this folder, the real standard library and OpenCascade, without Onshape.
//
//   const { result, notices } = await evaluate({ json, script, edits })   what the evaluate endpoint would answer
//   const studio = await studioFor({ data, edits })                       the Part Studio itself, for the tests
//
// Edits (mm, degrees, studio frame, applied after the board feature):
//   { op: "transform", key | "*", dx, dy, dz, rotZ, rotX, about: [x, y], flip }   Onshape's Transform
//   { op: "movePart", key, dx, dy, rot, flip }                                    Junction move part
//   { op: "cut" | "add", poly | edge | circle, depth, from: "top" | "bottom" }    an Extrude on the board
//   { op: "hole", x, y, d }  { op: "fill", key }  { op: "fillet", corners, r }  { op: "thickness", t }  { op: "delete", key }
//   { op: "keepout", id, name, kind, poly | edge | circle, side, height }         Junction keep-out
//   { op: "box", min, max }  { op: "noBoard" }  { op: "secondBoard", dx }
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PartStudio, FsThrow, missing, map } from "./fs/run.mjs";
export { missing };

const here = path.dirname(fileURLToPath(import.meta.url)), folder = path.join(here, "..");
const read = (f) => fs.readFileSync(path.join(folder, f), "utf8");
export const source = () => read("junction.fs"), readback = () => read("readback.fs");
export const BOARD = { keepouts: true, connectors: true };

const BODIES = `qBodyType(args.key == "*" ? qHasAttribute(qEverything(EntityType.BODY), "junction") : qHasAttributeWithValueMatching("junction", { "k" : args.key }), BodyType.SOLID)`;
const PCB = `qBodyType(qHasAttributeWithValueMatching("junction", { "t" : "pcb" }), BodyType.SOLID)`;
const DRAW = `
    const sketch = newSketchOnPlane(context, id + "sketch", { "sketchPlane" : plane(vector(0, 0, args.z0) * millimeter, vector(0, 0, 1), vector(1, 0, 0)) });
    if (args.circle != undefined)
        skCircle(sketch, "circle", { "center" : vector(args.circle[0], args.circle[1]) * millimeter, "radius" : args.circle[2] * millimeter });
    else
    {
        var from = args.edge[size(args.edge) - 1];
        for (var i = 0; i < size(args.edge); i += 1)
        {
            const to = args.edge[i];
            const ends = { "start" : vector(from[0], from[1]) * millimeter, "end" : vector(to[0], to[1]) * millimeter };
            if (size(to) == 4)
                skArc(sketch, "e" ~ i, mergeMaps(ends, { "mid" : vector(to[2], to[3]) * millimeter }));
            else
                skLineSegment(sketch, "e" ~ i, ends);
            from = to;
        }
    }
    skSolve(sketch);`;
const EXTRUDE = `
    opExtrude(context, id + "extrude", { "entities" : qSketchRegion(id + "sketch"), "direction" : vector(0, 0, 1), "endBound" : BoundingType.BLIND, "endDepth" : (args.z1 - args.z0) * millimeter });
    opDeleteBodies(context, id + "away", { "entities" : qCreatedBy(id + "sketch", EntityType.BODY) });`;
const BOOLEAN = (kind, targets = PCB) => `
    opBoolean(context, id + "boolean", { "tools" : qCreatedBy(id + "extrude", EntityType.BODY), "targets" : ${targets}, "operationType" : BooleanOperationType.${kind} });`;
const fn = (body) => `function(context is Context, id is Id, args is map)\n{${body}\n}`;

const mat = (a, b) => a.map((r) => [0, 1, 2, 3].map((j) => r.reduce((s, v, k) => s + v * (k < 3 ? b[k][j] : j === 3 ? 1 : 0), 0)));
const I4 = [[1, 0, 0, 0], [0, 1, 0, 0], [0, 0, 1, 0]], on = (m, p, w = 1) => m.map((r) => r[0] * p[0] + r[1] * p[1] + r[2] * p[2] + r[3] * w);
/** Turned by `deg` about the axis `k` through `o`. */
function turn(o, k, deg) {
  const a = deg * Math.PI / 180, c = Math.cos(a), s = Math.sin(a), t = 1 - c, [x, y, z] = k, r = [[t * x * x + c, t * x * y - s * z, t * x * z + s * y], [t * x * y + s * z, t * y * y + c, t * y * z - s * x], [t * x * z - s * y, t * y * z + s * x, t * z * z + c]];
  return r.map((q, i) => [...q, o[i] - (q[0] * o[0] + q[1] * o[1] + q[2] * o[2])]);
}

/** One edit on a studio. */
export function edit(ps, e) {
  const d = ps.data, t = d.pcb.t, moved = ps.moved || (ps.moved = new Map()), key = e.key, run = (body, args = {}) => ps.custom(fn(body), args);
  const poly = (x) => x.circle ? { circle: x.circle } : { edge: x.edge || x.poly }, part = d.parts.find((p) => p.key === key);
  if (e.op === "transform" || e.op === "movePart") {
    // the part's own frame as it stands now
    const M = moved.get(key) || I4, a = (part ? part.rot : 0) * Math.PI / 180, own = part ? [part.x, part.y, part.side === "bottom" ? 0 : t] : [0, 0, 0], o = on(M, own), x = on(M, [Math.cos(a), Math.sin(a), 0], 0), about = e.about ? [...e.about, 0] : o;
    let m = I4; if (e.flip) m = mat(turn([o[0], o[1], t / 2], x, 180), m); if (e.rotX) m = mat(turn(about, x, e.rotX), m); const w = e.rotZ ?? e.rot; if (w) m = mat(turn(about, [0, 0, 1], w), m); m = m.map((r, i) => [r[0], r[1], r[2], r[3] + ([e.dx, e.dy, e.dz][i] || 0)]);
    if (key === "*") for (const p of [...d.parts.map((p) => p.key), d.pcb.key, ...d.keepouts.map((k) => k.key)]) moved.set(p, mat(m, moved.get(p) || I4)); else moved.set(key, mat(m, M));
    if (e.op === "movePart") return ps.feature("junctionMovePart", map({ part: ps.query(ps.byKey(key)), dx: ps.mm(e.dx || 0), dy: ps.mm(e.dy || 0), turn: ps.deg(e.rot || 0), flip: !!e.flip }));
    return run(`\n    opTransform(context, id + "transform", { "bodies" : ${BODIES}, "transform" : transform(matrix(args.m), vector(args.t) * millimeter) });`, { key, m: m.map((r) => r.slice(0, 3)), t: m.map((r) => r[3]) });
  }
  if (e.op === "cut") { const through = e.depth === undefined, up = e.from !== "bottom"; return run(DRAW + EXTRUDE + BOOLEAN("SUBTRACTION"), { ...poly(e), z0: through || !up ? -3 : t - e.depth, z1: through || up ? t + 3 : e.depth }); }
  if (e.op === "add") return run(DRAW + EXTRUDE + BOOLEAN("UNION"), { ...poly(e), z0: e.depth !== undefined && e.from === "bottom" ? -e.depth : e.depth === undefined ? 0 : t, z1: e.depth !== undefined ? (e.from === "bottom" ? 0 : t + e.depth) : t });
  if (e.op === "hole") return run(DRAW + EXTRUDE + BOOLEAN("SUBTRACTION"), { circle: [e.x, e.y, e.d / 2], z0: -3, z1: t + 3 });
  if (e.op === "fill") { const h = d.holes.find((h) => h.key === key), c = d.cutouts.find((c) => c.key === key); return run(DRAW + EXTRUDE + BOOLEAN("UNION"), { ...(h ? { circle: [h.x, h.y, h.d / 2] } : poly(c)), z0: 0, z1: t }); }
  if (e.op === "fillet") return run(`
    var edges = [];
    for (var corner in args.corners)
        edges = append(edges, qContainsPoint(qGeometry(qOwnedByBody(${PCB}, EntityType.EDGE), GeometryType.LINE), vector(corner[0], corner[1], args.z) * millimeter));
    opFillet(context, id + "fillet", { "entities" : qUnion(edges), "radius" : args.r * millimeter });`, { corners: e.corners, z: t / 2, r: e.r });
  if (e.op === "thickness") return run(`
    const top = qHasAttributeWithValue(qOwnedByBody(${PCB}, EntityType.FACE), "junctionFace", -1);
    opExtrude(context, id + "extrude", { "entities" : top, "direction" : vector(0, 0, 1), "endBound" : BoundingType.BLIND, "endDepth" : args.more * millimeter });${BOOLEAN("UNION", `qSubtraction(${PCB}, qCreatedBy(id + "extrude", EntityType.BODY))`)}`, { more: e.t - t });
  if (e.op === "delete") return run(`\n    opDeleteBodies(context, id + "delete", { "entities" : ${BODIES} });`, { key });
  if (e.op === "keepout") {
    const id = "S" + ps.n++; ps.custom(fn(DRAW), { ...poly(e), z0: 0 }, id);
    const area = ps.query(ps.bodies((b) => b.sketch && b.created[0] === id).flatMap((b) => b.faces));
    return ps.feature("junctionKeepout", map({ area, kind: ps.enumOf("KeepoutKind", e.kind.toUpperCase()), side: ps.enumOf("KeepoutSide", (e.side || "top").toUpperCase()), height: ps.mm(e.height), name: e.name }), e.id);
  }
  if (e.op === "box") return run(`\n    fCuboid(context, id + "box", { "corner1" : vector(args.min) * millimeter, "corner2" : vector(args.max) * millimeter });`, { min: e.min, max: e.max });
  if (e.op === "secondBoard") { const r = ps.feature("junctionBoard", map(BOARD)); run(`\n    opTransform(context, id + "transform", { "bodies" : qCreatedBy([args.id] as Id, EntityType.BODY), "transform" : transform(vector(args.dx, 0, 0) * millimeter) });`, { id: r.id, dx: e.dx }); return r; }
  if (e.op === "noBoard") return null;
  throw new Error(`unknown edit ${e.op}`);
}

/** The Part Studio after the board feature and the edits. `board`: the board feature's own result. */
export async function studioFor({ data, edits = [], src = source(), options = BOARD, failing = null }) {
  const ps = await PartStudio.open({ source: src, data }); ps.kernel.failing = failing;
  if (!edits.some((e) => e.op === "noBoard")) ps.board = ps.feature("junctionBoard", map(options), "FBoard1_0");
  ps.done = edits.map((e) => { const r = edit(ps, e); if (r && r.status === "ERROR") throw new Error(`${e.op}: ${r.message} ${r.thrown || ""}`); return r; }); return ps;
}

/** What POST .../featurescript answers for a studio with this data and these edits. */
export async function evaluate({ json, script = readback(), edits = [] }) {
  const ps = await studioFor({ data: typeof json === "string" ? (json.trim() ? JSON.parse(json) : undefined) : json, edits });
  return ps.evaluate(script);
}
export { FsThrow };
