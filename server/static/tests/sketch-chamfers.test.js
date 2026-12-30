// Node test for the chamfers of the sketch: the same distance both ways, a distance each way, and a distance with the
// angle of the cut (`chamfer` in sketch/ops.ts), on the real constraint solver, at corners of lines and of arcs, of
// every opening and size; what a cut corner still means to the rest of the sketch (which a fillet has in common); where
// the numbers are put (sketch/place.ts); and an assistant's chamfers, built by the real kernel.
// Run: node server/static/tests/sketch-chamfers.test.js
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { K, pt, near, c, line, sk, dist, xy, at, solving, solved, resized, dragged, click, dims, dimId, emptyDoc, plan, asked, build } = require("./sketch-draw-kit.js");

const { chamfer, fillet, cornerSides } = K.ops, RAD = Math.PI / 180;
const cos = (u, v) => (u[0] * v[0] + u[1] * v[1]) / (Math.hypot(...u) * Math.hypot(...v)), way = (p, q) => [q[0] - p[0], q[1] - p[1]];

/**
 * Cut a corner in a sketch and solve it.  Whatever the corner, nothing that was there moves, nothing is said twice,
 * the cut is drawn where the solver wants it, and the sketch is as free as it was: what is new is all dimensioned.
 */
async function cut(from, op, say = "") {
  const s = await solving(), base = s.solve(from), d = new K.Draft(from), why = op(d);
  assert.equal(why, null, say);
  const r = await solved(d.data); let size = 1e-3;
  for (const e of Object.values(from.entities)) if (e.type === "point") size = Math.max(size, Math.hypot(e.x, e.y));
  for (const [id, e] of Object.entries(from.entities)) if (e.type === "point" && d.data.entities[id]) assert.ok(dist(xy(r.data, id), [e.x, e.y]) < 1e-6 * size, `${say}: ${id} stays where it is`);
  for (const [id, e] of Object.entries(d.data.entities)) if (e.type === "point") assert.ok(dist(xy(r.data, id), [e.x, e.y]) < 1e-6 * size, `${say}: ${id} is drawn where the solver wants it`);
  assert.ok(r.redundant.length <= base.redundant.length, `${say}: nothing is said twice (${r.redundant.map((id) => K.refs.constraintText(d.data, id)).join("; ")})`);
  assert.equal(r.dof, base.dof, `${say}: as free as it was`);
  const made = Object.keys(d.data.entities).filter((id) => !(id in from.entities)), id = made.find((x) => { const e = d.data.entities[x]; return e.type === "line" && from.entities[e.a] === undefined && from.entities[e.b] === undefined; });
  return { data: r.data, drawn: d.data, made, id };
}
/** What a cut measures, from where its ends are alone: how far each is from the corner, and its angle to the way back to it. */
function measured(data, corner, id) {
  const p = xy(data, corner), { a, b } = at(data, id);
  return { a: dist(p, a), b: dist(p, b), angle: Math.acos(cos(way(a, p), way(a, b))) / RAD, ends: [a, b] };
}
/** The three chamfers of a corner, of a size that suits it. */
async function three(name, from, corner, size = 3) {
  const is = async (how, op, a, b, angle) => { const say = `${name}, ${how}`, k = await cut(from, op, say), m = measured(k.data, corner, k.id); near(m.a, a, 1e-6, say); if (b) near(m.b, b, 1e-6, say); if (angle) near(m.angle, angle, 1e-6, say); return k; };
  await is("equal", (d) => chamfer(d, corner, size), size, size);
  await is("two distances", (d) => chamfer(d, corner, (size * 5) / 3, size), (size * 5) / 3, size);
  return is("distance and angle", (d) => chamfer(d, corner, (size * 5) / 3, 0, { angle: 30 }), (size * 5) / 3, null, 30);
}

const SIDES = { ab: line("a", "b"), bc: line("b", "c"), cd: line("c", "d"), da: line("d", "a") }, SQUARED = { o: c("coincident", ["a", "$origin"]), h1: c("horizontal", ["ab"]), v1: c("vertical", ["bc"]), h2: c("horizontal", ["cd"]), v2: c("vertical", ["da"]) };
const plate = (w = 40, h = 25) => sk({ a: pt(0, 0), b: pt(w, 0), c: pt(w, h), d: pt(0, h), ...SIDES }, { ...SQUARED, w: c("distance", ["ab"], { value: w }), h: c("distance", ["bc"], { value: h }) });
/** A shape as its tool draws it, solved. */
async function shape(spec, ...clicks) { spec.reset?.(); const d = new K.Draft(sk()); spec.build(d, clicks.map((p) => click(...p).s), {}, null); return (await solved(d.data)).data; }
const cornersOf = (data) => Object.keys(data.entities).filter((id) => cornerSides(data, id));

test("a corner is cut the same both ways, by a distance each way, or by a distance and an angle, and the rest of the sketch keeps its hold", async () => {
  await three("a plate with its two sizes", plate(), "c"); await three("its other corner", plate(), "a");
  const square = sk(plate(40, 40).entities, { ...SQUARED, e: c("equal", ["ab", "bc"]), w: c("distance", ["ab"], { value: 40 }) });
  for (const p of ["a", "b", "c", "d"]) await three(`a square held by equal sides, ${p}`, square, p);
  // a centre rectangle has a construction diagonal to two of its corners, and a hexagon is held by equal sides on a circle
  const centred = await shape(K.shapes.centerRectangle, [0, 0], [20, 12]), hex = await shape(K.curveShapes.polygon(false), [0, 0], [20, 0]);
  assert.equal(cornersOf(centred).length, 4); assert.equal(cornersOf(hex).length, 6);
  for (const p of cornersOf(centred)) await three(`a centre rectangle, ${xy(centred, p)}`, centred, p);
  for (const p of cornersOf(hex)) await three(`a hexagon, ${p}`, hex, p);
  // two ends that are only held together are one corner, whichever is named; so is one held on the origin
  const tied = sk({ a: pt(0, 0), b: pt(30, 0), b2: pt(30, 0), c: pt(35, 22), ab: line("a", "b"), bc: line("b2", "c") }, { t: c("coincident", ["b", "b2"]) });
  await three("two ends held together", tied, "b"); await three("the other of them", tied, "b2");
  await three("a corner on the origin", sk({ a: pt(0, 0), b: pt(30, 0), c: pt(5, 22), ab: line("a", "b"), ac: line("a", "c") }, { t: c("coincident", ["a", "$origin"]), h: c("horizontal", ["ab"]) }), "a");
  // construction lines make a corner of their own, and the cut is construction too
  const thin = sk({ a: pt(0, 0), b: pt(30, 0), c: pt(5, 22), ab: line("a", "b", { construction: true }), ac: line("a", "c", { construction: true }) }), k = await cut(thin, (d) => chamfer(d, "a", 4));
  assert.equal(k.data.entities[k.id].construction, true);
});

test("a corner of any opening and any size", async () => {
  for (const deg of [4, 30, 60, 89, 90, 91, 135, 149]) { const t = deg * RAD; await three(`${deg} degrees`, sk({ a: pt(0, 0), b: pt(200, 0), c: pt(200 * Math.cos(t), 200 * Math.sin(t)), ab: line("a", "b"), ac: line("c", "a") }), "a", 2); }
  for (const k of [0.001, 1000]) await three(`a plate ${k} times the size`, plate(40 * k, 25 * k), "c", 3 * k);
  // the cut is on the inside of the corner whichever way its sides were drawn
  for (const [ab, ac] of [[line("a", "b"), line("a", "c")], [line("b", "a"), line("a", "c")], [line("b", "a"), line("c", "a")]]) for (const y of [22, -22]) { const k = await three("drawn another way", sk({ a: pt(1, 2), b: pt(31, 2), c: pt(6, 2 + y), ab, ac }), "a"), m = measured(k.data, "a", k.id); for (const [x, q] of m.ends) assert.ok(x >= 1 - 1e-9 && (q - 2) * y >= -1e-9, `${x}, ${q}`); }
});

test("a chamfer is held by dimensions that each change what they say", async () => {
  const held = (k) => { const e = k.data.entities, far = (id) => { const l = e[id], p = l.a === "b" || l.a === "d" ? l.b : l.a; return [e[p].x, e[p].y]; }; return { bc: far("bc"), cd: far("cd") }; };
  const of = (k, data) => measured(data, "c", k.id);
  let k = await cut(plate(), (d) => chamfer(d, "c", 5, 3)); assert.deepEqual(dims(k.data), ["distance 25", "distance 3", "distance 40", "distance 5"]);
  let m = of(k, await resized(k.data, dimId(k.data, "distance", 5), 9)); near(m.a, 9); near(m.b, 3); m = of(k, await resized(k.data, dimId(k.data, "distance", 3), 12)); near(m.a, 5); near(m.b, 12);
  k = await cut(plate(), (d) => chamfer(d, "c", 5, 0, { angle: 30 })); assert.deepEqual(dims(k.data), ["angle 30", "distance 25", "distance 40", "distance 5"]);
  near(of(k, k.data).b, 5 * Math.tan(30 * RAD)); m = of(k, await resized(k.data, dimId(k.data, "angle", 30), 55)); near(m.a, 5); near(m.angle, 55); near(m.b, 5 * Math.tan(55 * RAD)); m = of(k, await resized(k.data, dimId(k.data, "distance", 5), 8)); near(m.a, 8); near(m.angle, 30);
  // the first number runs along the side it is given for: the one drawn first when none is named
  assert.deepEqual(held(await cut(plate(), (d) => chamfer(d, "c", 5, 2))), { bc: [40, 20], cd: [38, 25] });
  assert.deepEqual(held(await cut(plate(), (d) => chamfer(d, "c", 5, 2, { along: "bc" }))), { bc: [40, 20], cd: [38, 25] });
  assert.deepEqual(held(await cut(plate(), (d) => chamfer(d, "c", 5, 2, { along: "cd" }))), { bc: [40, 23], cd: [35, 25] });
  const turned = held(await cut(plate(), (d) => chamfer(d, "c", 5, 0, { along: "cd", angle: 60 }))); assert.deepEqual(turned.cd, [35, 25]); near(turned.bc[1], 25 - 5 * Math.tan(60 * RAD));
  // what was typed stays in the dimension it was typed for
  k = await cut(plate(), (d) => chamfer(d, "c", 5, 2, { texts: { distance: "wall * 2", distance2: "0.5 wall" } })); assert.deepEqual(dims(k.data), ["distance 0.5 wall", "distance 25", "distance 40", "distance wall * 2"]);
  k = await cut(plate(), (d) => chamfer(d, "c", 5, 0, { angle: 30, texts: { angle: "turn / 2" } })); assert.deepEqual(dims(k.data), ["angle turn / 2", "distance 25", "distance 40", "distance 5"]);
});

test("a cut corner is still the corner to what was said about its sides", async () => {
  for (const [name, op] of [["fillet", (d, p) => fillet(d, p, 3)], ["chamfer", (d, p) => chamfer(d, p, 5, 3)], ["chamfer at an angle", (d, p) => chamfer(d, p, 5, 0, { angle: 30 })]]) {
    // the plate's width is still measured to where the corner was, and changing it takes the cut along
    let k = await cut(plate(), (d) => op(d, "c"), name); const wide = await resized(k.data, "w", 60), high = await resized(k.data, "h", 33);
    near(xy(wide, "b")[0], 60); near(xy(high, "d")[1], 33);
    for (const [data, p] of [[wide, [60, 25]], [high, [40, 33]]]) { near(dist(xy(data, "c"), p), 0, 1e-6, `${name}: the corner`); if (name === "fillet") near(at(data, k.made.find((id) => data.entities[id].type === "arc")).r, 3); else near(measured(data, "c", k.id).a, 5); }
    // the middle of a side is the middle of the whole side
    const mid = sk({ a: pt(0, 0), b: pt(30, 0), c: pt(5, 22), m: pt(15, 0), n: pt(15, 9), ab: line("a", "b"), ac: line("a", "c"), mn: line("m", "n") }, { k1: c("midpoint", ["m", "ab"]), k2: c("distance", ["ab"], { value: 30 }) });
    k = await cut(mid, (d) => op(d, "a"), `${name}, a side with a point in its middle`);
    const long = await resized(k.data, "k2", 44), [p, q, m] = ["a", "b", "m"].map((x) => xy(long, x)); near(dist(p, q), 44); near(dist(m, [(p[0] + q[0]) / 2, (p[1] + q[1]) / 2]), 0);
    // a side named by its end at the corner still means the corner
    const ends = sk({ a: pt(0, 0), b: pt(30, 0), c: pt(5, 22), q: pt(-9, 0), r: pt(-9, 14), ab: line("a", "b"), ac: line("a", "c"), qr: line("q", "r") }, { l: c("distance", [{ entity: "ab", at: "start" }, "q"], { value: 9 }), l2: c("distance", [{ entity: "ac", at: "start" }, "r"], { value: Math.hypot(9, 14) }) });
    k = await cut(ends, (d) => op(d, "a"), `${name}, a side named by its end`); assert.ok(k.data.constraints.l.refs.some((r) => r.entity === "a"));
    // equal sides stay equal, cut or not
    const square = sk(plate(40, 40).entities, { ...SQUARED, e: c("equal", ["ab", "bc"]), w: c("distance", ["ab"], { value: 40 }) });
    k = await cut(square, (d) => op(d, "b"), `${name}, equal sides`); const more = await resized(k.data, "w", 50); near(dist(xy(more, "a"), xy(more, "d")), 50); near(dist(xy(more, "c"), xy(more, "d")), 50);
  }
});

test("a chamfered plate that is pulled about stays a chamfered plate", async () => {
  const free = sk(plate().entities, SQUARED);
  for (const o of [[5, 3, {}], [5, 0, { angle: 30 }]]) { const k = await cut(free, (d) => chamfer(d, "c", ...o)), data = await dragged(k.data, "b", [58, 0]), m = measured(data, "c", k.id); near(xy(data, "b")[0], 58, 1e-4); near(m.a, 5); if (o[2].angle) near(m.angle, 30); else near(m.b, 3); near(xy(data, "c")[0], 58, 1e-4); }
});

test("a line and an arc, and two arcs, are cut too: a distance is straight from the corner", async () => {
  const r = Math.hypot(30, 0), high = -80 + Math.sqrt(6400 - r * r), w = Math.sqrt(525);
  const dShape = sk({ o: pt(0, 0), a: pt(0, -20), b: pt(0, 20), l: line("b", "a"), k: { type: "arc", center: "o", start: "a", end: "b" } }), shallow = sk({ o: pt(0, -80), a: pt(-30, high), b: pt(30, high), e: pt(30, -40), l: line("b", "e"), k: { type: "arc", center: "o", start: "b", end: "a" } });
  const lens = sk({ o: pt(0, -10), q: pt(0, 10), a: pt(-w, 0), b: pt(w, 0), k: { type: "arc", center: "o", start: "b", end: "a" }, n: { type: "arc", center: "q", start: "a", end: "b" } });
  const sized = { ...lens, constraints: { r1: c("radius", ["k"], { value: 25 }), r2: c("equal", ["k", "n"]), al: c("arclength", ["k"], { value: 25 * 2 * Math.acos(10 / 25) }) } };
  for (const [name, given, corner] of [["a D", dShape, "a"], ["the other end of it", dShape, "b"], ["a shallow arc and a line", shallow, "b"], ["a lens", lens, "a"], ["a lens with its sizes", sized, "b"]]) {
    const from = (await solved(given)).data, sides = cornerSides(from, corner), straight = sides.find((id) => from.entities[id].type === "line");
    for (const [a, b] of [[4, 4], [5, 3]]) for (const along of sides) { const k = await cut(from, (d) => chamfer(d, corner, a, b, { along }), `${name}, ${a} and ${b} along ${along}`), m = measured(k.data, corner, k.id); near(m.a, a); near(m.b, b); const on = at(k.data, along); near(on.kind === "line" ? Math.min(dist(on.a, m.ends[0]), dist(on.b, m.ends[0])) : Math.min(dist(on.s, m.ends[0]), dist(on.en, m.ends[0])), 0, 1e-6, "its first end is on the side it was given for"); }
    if (straight) { const k = await cut(from, (d) => chamfer(d, corner, 5, 0, { along: straight, angle: 25 }), `${name}, at an angle`), m = measured(k.data, corner, k.id); near(m.a, 5); near(m.angle, 25); const big = measured(await resized(k.data, dimId(k.data, "angle", 25), 32), corner, k.id); near(big.angle, 32); near(big.a, 5); }
    const d = new K.Draft(from); assert.match(chamfer(d, corner, 5, 0, { along: "k", angle: 25 }), /measured from a straight side/); assert.deepEqual(d.data, from);
  }
  assert.match(fillet(new K.Draft(dShape), "a", 3), /corner where two lines meet/);
});

test("what cannot be cut is refused in words, and the sketch is left alone", () => {
  const no = (op, words, from = plate()) => { const d = new K.Draft(from), was = JSON.stringify(from), why = op(d); assert.match(why || "(it was cut)", words); assert.equal(JSON.stringify(d.data), was, String(words)); };
  for (const v of [0, -2, NaN]) no((d) => chamfer(d, "c", v), /more than zero/); no((d) => chamfer(d, "c", 2, -1), /more than zero/); no((d) => fillet(d, "c", 0), /more than zero/);
  no((d) => chamfer(d, "c", 25, 2), /too large for this corner/); no((d) => chamfer(d, "c", 5, 40), /too large/); no((d) => fillet(d, "c", 25), /too large/); no((d) => chamfer(d, "c", 5, 0, { angle: 85 }), /too large/);
  no((d) => chamfer(d, "c", 5, 0, { angle: 90 }), /never reaches the other side. Use a smaller angle/); for (const a of [0, 180, -10, NaN]) no((d) => chamfer(d, "c", 5, 0, { angle: a }), /between 0 and 180 degrees/);
  no((d) => chamfer(d, "c", 5, 2, { along: "ab" }), /one of the two sides of that corner/);
  for (const p of ["$origin", "ab", "zz"]) no((d) => chamfer(d, p, 5), /Click a corner where two lines or arcs meet/);
  no((d) => chamfer(d, "b", 2), /Click a corner/, sk({ a: pt(0, 0), b: pt(5, 0), ab: line("a", "b") }));
  no((d) => chamfer(d, "a", 2), /Click a corner/, sk({ a: pt(0, 0), b: pt(9, 0), e: pt(0, 9), f: pt(-9, -9), ab: line("a", "b"), ac: line("a", "e"), ad: line("a", "f") }));
  no((d) => chamfer(d, "a", 2), /do not make a corner/, sk({ a: pt(0, 0), b: pt(9, 0), e: pt(-9, 0), ab: line("a", "b"), ac: line("a", "e") }));
  no((d) => chamfer(d, "a", 2), /run on smoothly into each other/, sk({ o: pt(0, 5), a: pt(0, 0), b: pt(-9, 0), e: pt(5, 5), ab: line("b", "a"), k: { type: "arc", center: "o", start: "a", end: "e" } }));
  const model = sk(Object.fromEntries(Object.entries(plate().entities).map(([id, e]) => [id, e.type === "line" ? { ...e, projected: true, from: { kind: "edge", body: "B", name: "E" } } : e]))); no((d) => chamfer(d, "c", 2), /follows the model/, model); no((d) => fillet(d, "c", 2), /follows the model/, model);
});

test("a corner that a pattern repeats is cut without letting the copies go", async () => {
  const d = new K.Draft(sk(plate(10, 8).entities)); assert.equal(typeof K.pattern.linearPattern(d, ["ab", "bc", "cd", "da"], 3, 20, 0), "object");
  const id = Object.keys(d.data.constraints)[0], copy = d.data.constraints[id].map.c[0];
  for (const p of ["c", copy]) for (const op of [(x) => fillet(x, p, 2), (x) => chamfer(x, p, 2), (x) => chamfer(x, p, 3, 0, { angle: 30 })]) assert.ok((await cut(d.data, op, `the corner ${p}`)).data.constraints[id], "the pattern is still there");
});

test("the numbers of a chamfer stand on the side they are asked to, clear of what is drawn", async () => {
  const from = plate(), d = new K.Draft(from); assert.equal(chamfer(d, "c", 5, 3), null);
  const mine = Object.values(d.data.constraints).filter((k) => !Object.values(from.constraints).includes(k) && k.type === "distance" && k.refs[0].entity === "c"), out = (k) => (k.value === 5 ? [1, 0] : [0, 1]);
  assert.equal(mine.length, 2); K.place.placeTexts(d.data, from, 0.1, (k) => (k.refs[0].entity === "c" ? out(k) : null));
  for (const id of Object.keys(d.data.constraints)) { const k = d.data.constraints[id]; if (from.constraints[id] || k.type !== "distance") continue; const { label } = K.dims.drawDimension(d.data, k, 0.1); assert.ok(k.value === 5 ? label[0] > 41 && label[1] > 20 && label[1] < 25 : label[1] > 26 && label[0] > 37 && label[0] < 40, `${k.value} at ${label}`); }
});

// ---------------------------------------------------------------- as an assistant asks for them

test("an assistant's chamfer steps: two distances or an angle, along a side it names, fully defined with define: true", async () => {
  const RECT = { type: "rectangle", x1: 0, y1: 0, x2: 40, y2: 25 }, get = async (...tools) => asked({ define: true, shapes: [RECT], tools });
  for (const [step, a, b] of [[{ distance: 4 }, 4, 4], [{ distance: 5, distance2: 2 }, 5, 2], [{ distance: 6, angle: 30 }, 6, 6 * Math.tan(30 * RAD)]]) for (const along of [undefined, "l1", "l2"]) {
    const r = await get({ tool: "chamfer", corner: "p2", ...step, ...(along ? { along } : {}) }); assert.equal(r.problem, undefined); assert.equal(r.report.fully_defined, true); assert.equal(r.report.redundant, undefined);
    const e = r.sketch.entities, l = (id, k) => e[e[id][k]]; near(40 - l("l1", "b").x, along === "l2" ? b : a); near(l("l2", "a").y, along === "l2" ? a : b);
  }
  // several corners in one edit, and a fillet beside them
  const all = await get({ tool: "chamfer", corner: "p1", distance: 4 }, { tool: "chamfer", corner: "p2", distance: 5, distance2: 2 }, { tool: "chamfer", corner: "p3", distance: 6, angle: 30 }, { tool: "fillet", corner: "p4", radius: 3 }); assert.equal(all.problem, undefined); assert.equal(all.report.fully_defined, true);
  const no = async (step, words) => assert.match((await get({ tool: "chamfer", corner: "p2", distance: 5, ...step })).problem || "(it was made)", words);
  await no({ distance2: 2, angle: 30 }, /distance2 or angle, not both/); await no({ along: "l3" }, /along is the side distance runs along: l1 or l2 at this corner/); await no({ angle: "30" }, /angle is a number \(degrees\)/); await no({ distance2: "2 mm" }, /distance2 is a number \(mm\)/);
  await no({ distance: undefined }, /needs distance/); await no({ angle: 120 }, /never reaches/); await no({ distance: 60 }, /too large/); await no({ corner: "l1" }, /corner must be the id of a point/);
});

test("chamfered profiles built by the kernel, and resized through their dimensions, with exact volumes", async () => {
  const doc = emptyDoc(), T = 4;
  const b = await build(doc, [
    { op: "add", type: "sketch", name: "Plate", ref: "s", plane: "top", define: true, shapes: [{ type: "rectangle", x1: 0, y1: 0, x2: 40, y2: 25 }], tools: [{ tool: "chamfer", corner: "p1", distance: 4 }, { tool: "chamfer", corner: "p2", distance: 5, distance2: 2 }, { tool: "chamfer", corner: "p3", distance: 6, angle: 30, along: "l3" }] },
    { op: "add", type: "extrude", name: "Body", params: { profile: "$s", depth: T } },
    // the corner of a straight side and half a circle
    { op: "add", type: "sketch", name: "Dee", ref: "d", plane: "top", entities: { o: pt(100, 0), a: pt(100, -20), b: pt(100, 20), l: line("b", "a"), k: { type: "arc", center: "o", start: "a", end: "b" } }, tools: [{ tool: "chamfer", corner: "a", distance: 5, distance2: 3, along: "l" }] },
    { op: "add", type: "extrude", name: "Half", params: { profile: "$d", depth: T } },
  ]);
  const area = (a2) => 40 * 25 - (4 * 4) / 2 - (5 * a2) / 2 - (6 * 6 * Math.tan(30 * RAD)) / 2; near(b.volume("Body"), area(2) * T, 1e-9);
  // between the arc and the cut the corner loses the triangle, less the sliver of circle that bulges past the arc's chord
  const turn = 2 * Math.asin(3 / 40), sliver = (400 * (turn - Math.sin(turn))) / 2, open = Math.PI / 2 - turn / 2; near(b.volume("Half"), ((Math.PI * 400) / 2 - (5 * 3 * Math.sin(open)) / 2 - sliver) * T, 1e-9);
  const s = b.sketch("Plate"), id = Object.keys(s.constraints).find((k) => s.constraints[k].type === "distance" && !s.constraints[k].axis && s.constraints[k].value === 2);
  near((await build(doc, [{ op: "set", feature: "Plate", constraints: [{ id, value: 7 }] }])).volume("Body"), area(7) * T, 1e-9);
  const bad = await plan(doc, [{ op: "set", feature: "Plate", constraints: [{ id, value: 90 }] }]); assert.ok(bad.problems.length || bad.sketches.Plate, "a value that turns the plate inside out does not throw");
});
