// sketch-draw-kit.js — what the tests of the sketch's drawing tools share (sketch-circles, sketch-slots,
// sketch-chamfers): a shape of sketch/shapes.ts or sketch/curve-shapes.ts drawn click by click, as the engine in
// sketch/draw.ts does it, and solved by the real solver; and an assistant's sketch edits, built by the real kernel.
"use strict";
const assert = require("node:assert/strict");
const { K, boot, pt, rect } = require("./sketch-kit.js");

const near = (a, b, eps = 1e-6, what = "") => assert.ok(Math.abs(a - b) <= eps * Math.max(1, Math.abs(b)), `${what ? what + ": " : ""}${a} is not ${b}`);
const c = (type, refs, extra = {}) => ({ type, refs: refs.map((r) => (typeof r === "string" ? { entity: r } : r)), ...extra });
const line = (a, b, extra = {}) => ({ type: "line", a, b, ...extra });
const sk = (entities = {}, constraints = {}) => ({ version: 1, entities, constraints });
const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);
const xy = (data, id) => [data.entities[id].x, data.entities[id].y];
/** A line, circle or arc of a sketch with its places worked out. */
const at = (data, id) => K.refs.resolveEntity(data, id);
/** How far a point is from a whole line or circle. */
const off = (k, p) => (k.kind === "line" ? Math.abs((k.b[0] - k.a[0]) * (p[1] - k.a[1]) - (k.b[1] - k.a[1]) * (p[0] - k.a[0])) / dist(k.a, k.b) : Math.abs(dist(k.c, p) - k.r));

let solver;
const solving = async () => (solver = solver || await K.loadSolver());
/** Solve a sketch, which has to work out. */
async function solved(data) { const r = (await solving()).solve(data); assert.ok(r.ok, `the sketch solves (${r.conflicting.join()})`); return r; }
/** The sketch with a dimension given another value, solved. */
async function resized(data, id, value) { return (await solved({ ...data, constraints: { ...data.constraints, [id]: { ...data.constraints[id], value } } })).data; }
/** The sketch as it follows a point that is dragged, step by step as a pointer goes. */
async function dragged(data, point, to, steps = 12) {
  const s = await solving(), from = xy(data, point); let d = data;
  for (let i = 1; i <= steps; i++) { const r = s.solve(d, { drag: [{ point, to: [from[0] + ((to[0] - from[0]) * i) / steps, from[1] + ((to[1] - from[1]) * i) / steps] }] }); if (r.ok) d = r.data; }
  return (await solved(d)).data;
}

/** A click: where it is, what it lands on (point, origin, on, midpoint, horizontal, vertical), and what was typed for it. */
const click = (x, y, on = {}, typed = {}, texts = {}) => ({ s: { p: [x, y], hints: [], guides: [], ...on }, typed, texts });
/**
 * Draw a shape in a sketch.  `refused`: what the tool says to a click it does not take.  Otherwise the sketch as the
 * tool leaves it (`drawn`) and solved (`data`), what is new in it, and how many freedoms it added.
 */
async function draw(spec, from, clicks) {
  const s = await solving(), before = s.solve(from), pts = [];
  let typed = {}, texts = {};
  spec.reset?.();
  for (const k of clicks) {
    let p = k.s;
    if (pts.length && spec.constrain && Object.keys(k.typed).length) { const q = spec.constrain(pts, p.p, k.typed, from); if (dist(q, p.p) > 1e-9) p = { ...p, p: q, asked: p.p, point: undefined, on: undefined, midpoint: undefined, origin: undefined }; }
    if (pts.length) spec.preview(pts, p, from, k.typed);
    const ok = spec.accept ? spec.accept(pts, p, from, k.typed) : true;
    if (ok !== true) return { refused: ok };
    pts.push(p); typed = { ...typed, ...k.typed }; texts = { ...texts, ...k.texts };
  }
  const d = new K.Draft(from);
  if (!spec.build(d, pts, typed, null, texts)) return { refused: "(it makes nothing)" };
  const r = await solved(d.data), made = Object.keys(d.data.entities).filter((id) => !(id in from.entities));
  let moved = 0, size = 1e-3;
  for (const [id, e] of Object.entries(d.data.entities)) if (e.type === "point") { moved = Math.max(moved, dist([e.x, e.y], xy(r.data, id))); size = Math.max(size, Math.hypot(e.x, e.y)); }
  assert.ok(moved < 1e-6 * size, `${spec.id}: it is drawn where the solver wants it (${moved})`);
  assert.deepEqual(r.redundant, [], `${spec.id}: nothing is said twice (${r.redundant.map((id) => K.refs.constraintText(d.data, id)).join("; ")})`);
  return { drawn: d.data, data: r.data, made, freedoms: r.dof - before.dof, dof: r.dof };
}
/** The entities of a type a shape made (`construction`: those that are, or are not). */
const of = (m, type, construction) => m.made.filter((id) => m.data.entities[id].type === type && (construction === undefined || !!m.data.entities[id].construction === construction));
/** The dimensions of a sketch as "type value", or with what was typed. */
const dims = (data) => Object.values(data.constraints).filter((k) => K.refs.isDimension(k) && k.driving !== false).map((k) => `${k.type} ${k.expr || Math.round(k.value * 1e6) / 1e6}`).sort();
const dimId = (data, type, value) => { const id = Object.keys(data.constraints).find((i) => data.constraints[i].type === type && Math.abs(data.constraints[i].value - value) < 1e-6); assert.ok(id, `there is a ${type} of ${value}`); return id; };

// ---------------------------------------------------------------- an assistant's sketch, and the kernel
const emptyDoc = () => K.itemdoc.parseItemDoc(K.format.newPartStudioText(), "part-studio");
/** What an edit would do, with the solver running. */
async function plan(doc, edits) { return K.mcp.planEdits(doc, K.FEATURES, edits, { solver: await solving() }); }
/** The sketch an assistant gets for these keys of an "add" edit; the problems when it is refused. */
async function asked(keys) {
  const p = await plan(emptyDoc(), [{ op: "add", type: "sketch", name: "S", plane: "top", ...keys }]);
  return p.problems.length ? { problem: p.problems.join(" | ") } : { sketch: p.changes[0].item.params.sketch, report: p.sketches.S };
}
/** Make edits and build the document: the volume of the body a feature made. */
async function build(doc, edits) {
  const p = await plan(doc, edits);
  assert.deepEqual(p.problems, []);
  K.itemdoc.applyChanges(doc, p.changes);
  const k = await boot(); K.setSolverLoader(K.loadSolver);
  const engine = new K.RegenEngine(k, K.FEATURES), input = K.inputs.studioInputs(doc), result = await engine.regenerate(input.features, input.rollback), all = K.format.featuresOf(doc);
  for (const r of result.features) assert.equal(r.status, "ok", `${all.find((f) => f.id === r.id).name}: ${r.message || r.status}`);
  return { plan: p, volume: (name) => k.volume(engine.state.bodies.find((b) => b.createdBy === all.find((x) => x.name === name).id).shape), sketch: (name) => all.find((f) => f.name === name).params.sketch };
}

module.exports = { K, pt, rect, near, c, line, sk, dist, xy, at, off, solving, solved, resized, dragged, click, draw, of, dims, dimId, emptyDoc, plan, asked, build };
