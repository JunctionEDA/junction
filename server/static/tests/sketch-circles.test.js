// Node test for the circles drawn by other things than a centre and a radius: on a diameter, and touching two or three
// lines, circles or arcs (sketch/tangent-circles.ts); the tools that draw them (sketch/curve-shapes.ts) on the real
// constraint solver; and the same circles as an assistant asks for them (mcp/sketch.ts).
// Run: node server/static/tests/sketch-circles.test.js
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { K, pt, near, c, line, sk, dist, xy, at, off, resized, dragged, click, draw, of, dims, dimId, asked, emptyDoc, build } = require("./sketch-draw-kit.js");

const T = K.touching, TAU = Math.PI * 2;
const L = (a, b) => ({ kind: "line", id: "", a, b }), O = (o, r) => ({ kind: "circle", id: "", c: o, r });
/** How far a circle is from touching a curve: a line at its radius, a circle beside, inside or round it. */
const miss = (k, q) => (q.kind === "line" ? Math.abs(off(q, k.c) - k.r) : Math.min(Math.abs(dist(k.c, q.c) - (k.r + q.r)), Math.abs(dist(k.c, q.c) - Math.abs(k.r - q.r))));
const radii = (all) => all.map((k) => k.r).sort((a, b) => a - b);

// ---------------------------------------------------------------- which circles there are

test("the circles that touch three lines or three circles: all of them, with the sizes they are known to have", () => {
  // a 3-4-5 triangle: the circle inside has radius 1, and the three outside it 2, 3 and 6
  const all = T.touchingThree(L([0, 0], [4, 0]), L([4, 0], [0, 3]), L([0, 3], [0, 0]));
  radii(all).forEach((r, i) => near(r, [1, 2, 3, 6][i], 1e-12)); assert.equal(all.length, 4);
  // two parallel lines and one across them: one circle on either side of it
  assert.deepEqual(T.touchingThree(L([0, 0], [40, 0]), L([0, 10], [40, 10]), L([35, -5], [35, 20])).map((k) => k.c.map((v) => Math.round(v * 1e9) / 1e9)).sort(), [[30, 5], [40, 5]]);
  // three circles of radius 6, 20 from the middle: eight, from the one between them to the one round them all
  const three = [0, 1, 2].map((i) => O([20 * Math.cos((i * TAU) / 3), 20 * Math.sin((i * TAU) / 3)], 6)), eight = T.touchingThree(...three);
  assert.equal(eight.length, 8); near(radii(eight)[0], 14, 1e-12); near(radii(eight)[7], 26, 1e-12);
  // three coins that touch each other: the small one between them and the ring round them
  const coins = [O([0, 0], 1), O([2, 0], 1), O([1, Math.sqrt(3)], 1)], r = radii(T.touchingThree(...coins));
  for (const want of [2 / Math.sqrt(3) - 1, 2 / Math.sqrt(3) + 1]) assert.ok(r.some((v) => Math.abs(v - want) < 1e-9), `a circle of ${want} among ${r}`);
  // none: three parallel lines, circles inside one another
  assert.equal(T.touchingThree(L([0, 0], [40, 0]), L([0, 10], [40, 10]), L([0, 30], [40, 30])).length, 0);
  assert.equal(T.touchingThree(O([0, 0], 8), O([1, 0], 14), O([0, 1], 22)).length, 0);
});

test("a circle is found again from what touches it, of every kind and size, by three curves, by two and a point, and by two and a radius", () => {
  let seed = 7;
  const rnd = (a = 0, b = 1) => { seed = (seed * 1103515245 + 12345) % 2147483648; return a + ((b - a) * seed) / 2147483648; };
  /** A curve that touches the circle at the angle t: a line, or a circle beside it, inside it or round it. */
  const touching = (k, t, kind) => {
    const u = [Math.cos(t), Math.sin(t)], p = [k.c[0] + u[0] * k.r, k.c[1] + u[1] * k.r];
    if (kind === "line") { const [f, g] = [k.r * rnd(0.2, 3), k.r * rnd(-0.1, 3)]; return L([p[0] - u[1] * f, p[1] + u[0] * f], [p[0] + u[1] * g, p[1] - u[0] * g]); }
    const r = kind === "round" ? k.r * rnd(1.2, 5) : k.r * rnd(0.05, kind === "inside" ? 0.8 : 4), d = kind === "beside" ? k.r + r : k.r - r;
    return O([k.c[0] + u[0] * d, k.c[1] + u[1] * d], r);
  };
  const kinds = ["line", "beside", "inside", "round"], seen = new Set();
  for (let n = 0; n < 600; n++) {
    const size = 10 ** rnd(-3, 4), k = { c: [size * rnd(-20, 20), size * rnd(-20, 20)], r: size * rnd(0.5, 2) };
    const t = [rnd(0, TAU)]; t.push(t[0] + rnd(0.5, 2.5)); t.push(t[1] + rnd(0.5, 2.5));
    const what = t.map(() => kinds[Math.floor(rnd(0, 4))]), curves = t.map((a, i) => touching(k, a, what[i])), on = [k.c[0] + k.r * Math.cos(t[2]), k.c[1] + k.r * Math.sin(t[2])];
    seen.add(what.join());
    const same = (x) => dist(x.c, k.c) + Math.abs(x.r - k.r) < 1e-6 * k.r, say = `case ${n}: ${what.join(", ")}`;
    const three = T.touchingThree(...curves), two = T.touchingTwoThrough(curves[0], curves[1], on), sized = T.touchingTwoOfRadius(curves[0], curves[1], k.r);
    for (const [how, all] of [["three curves", three], ["two and a point", two], ["two and a radius", sized]]) {
      assert.equal(all.filter(same).length, 1, `${say}: once by ${how}`);
      for (const x of all) for (const q of how === "three curves" ? curves : curves.slice(0, 2)) assert.ok(miss(x, q) < 1e-6 * Math.max(x.r, k.r), `${say}: each circle found by ${how} touches them (${miss(x, q)})`);
    }
    for (const x of two) assert.ok(Math.abs(dist(x.c, on) - x.r) < 1e-6 * Math.max(x.r, k.r), `${say}: passes through the point`);
    for (const x of sized) near(x.r, k.r, 1e-12);
    // where it touches is on both
    const mine = three.find(same); mine.at.forEach((p, i) => { assert.ok(dist(p, [k.c[0] + k.r * Math.cos(t[i]), k.c[1] + k.r * Math.sin(t[i])]) < 1e-5 * k.r, `${say}: touches where it was made to`); });
    // picked where it touches, with the pointer on its far side, this is the circle that is meant
    const far = [k.c[0] - k.r * Math.cos((t[0] + t[1]) / 2), k.c[1] - k.r * Math.sin((t[0] + t[1]) / 2)];
    assert.ok(same(T.touchingTwo(curves[0], curves[1], mine.at.slice(0, 2), far)), `${say}: chosen by the picks and the pointer`);
    assert.ok(same(T.nearestPicks(three, curves, mine.at)[0]), `${say}: chosen by three picks`);
  }
  assert.ok(seen.size > 55, `${seen.size} of the 64 mixtures came up`);
});

test("two parallel lines, or two circles on one centre, leave no choice of size", () => {
  const a = L([0, 0], [60, 0]), b = L([5, 24], [70, 24]);
  assert.equal(T.fixedPair(a, b), "parallel"); assert.equal(T.fixedPair(a, L([80, 0], [90, 0])), "same"); assert.equal(T.fixedPair(a, L([0, 0], [0, 5])), null);
  const k = T.touchingTwo(a, b, [[20, 0], [20, 24]], [33, 5]); near(k.r, 12); assert.deepEqual(k.c, [33, 12]);
  const big = O([3, 4], 30), small = O([3, 4], 10);
  assert.equal(T.fixedPair(big, small), "concentric"); assert.equal(T.fixedPair(big, O([3, 4], 30)), "same"); assert.equal(T.fixedPair(big, O([5, 4], 10)), null); assert.equal(T.fixedPair(big, a), null);
  near(T.touchingTwo(big, small, [[33, 4], [13, 4]], [8, 14]).r, 10);     // both picked on one side: between them
  near(T.touchingTwo(big, small, [[33, 4], [-7, 4]], [8, 14]).r, 20);     // on opposite sides: round the inner one
  assert.equal(T.touchingTwo(big, small, [[33, 4], [13, 4]], [3, 4]), null, "the centre is no direction");
});

// ---------------------------------------------------------------- the 2-point circle

const { circle2, circle3, tangentCircle } = K.curveShapes;

test("2-point circle: free ends make a plain circle; a typed diameter is its dimension", async () => {
  let m = await draw(circle2, sk(), [click(1, 2), click(31, 12)]);
  assert.equal(m.freedoms, 3); assert.deepEqual(of(m, "line"), []);
  let k = at(m.data, of(m, "circle")[0]); near(k.r, Math.hypot(30, 10) / 2, 1e-6); assert.deepEqual(k.c, [16, 7]);
  assert.equal(of(m, "point").length, 1, "no points are left where it was clicked: a Hole would drill them");
  m = await draw(circle2, sk(), [click(1, 2), click(31, 12, {}, { diameter: 25 }, { diameter: "width / 2" })]);
  assert.equal(m.freedoms, 2); assert.deepEqual(dims(m.data), ["diameter width / 2"]); near(at(m.data, of(m, "circle")[0]).r, 12.5);
  assert.match((await draw(circle2, sk(), [click(3, 4), click(3, 4)])).refused, /same place/);
});

test("2-point circle: two existing points stay the ends of its diameter, whatever moves", async () => {
  const two = sk({ a: pt(3, 4), b: pt(33, 14) });
  const m = await draw(circle2, two, [click(3, 4, { point: "a" }), click(33, 14, { point: "b" })]);
  assert.equal(m.freedoms, 0, "the two points say all there is to say");
  const id = of(m, "circle")[0];
  for (const to of [[33, -30], [-20, 8], [4, 4.5]]) {
    const d = await dragged(m.data, "b", to), k = at(d, id), [a, b] = [xy(d, "a"), xy(d, "b")];
    near(dist(b, to), 0, 1e-4); near(k.r, dist(a, b) / 2, 1e-7); near(dist(k.c, [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2]), 0, 1e-7);
  }
  // the origin is such a point too, and the pointer level or straight above it keeps the diameter that way
  const o = await draw(circle2, sk(), [click(0, 0, { origin: true }), click(0, 40, { vertical: true }, { diameter: 40 })]);
  assert.equal(o.freedoms, 0); near(at(o.data, of(o, "circle")[0]).c[1], 20);
  const big = await resized(o.data, dimId(o.data, "diameter", 40), 60); near(at(big, of(o, "circle")[0]).c[1], 30); near(at(big, of(o, "circle")[0]).c[0], 0, 1e-9);
  // an end on a line slides along it, an end in the middle of one stays in its middle: the diameter is drawn then
  const wall = sk({ a: pt(3, 4), u: pt(30, -20), v: pt(34, 40), l: line("u", "v") });
  const q = K.infer.nearestOn(at(wall, "l"), [31, 10]).p, s = await draw(circle2, wall, [click(3, 4, { point: "a" }), click(q[0], q[1], { on: "l" })]);
  assert.equal(s.freedoms, 1); assert.equal(of(s, "line", true).length, 1);
  const mid = await draw(circle2, wall, [click(3, -14), click(32, 10, { midpoint: "l" })]);
  assert.equal(mid.freedoms, 2);
  const swung = await dragged(mid.data, "v", [50, 44]), k = at(swung, of(mid, "circle")[0]), [u, v] = [xy(swung, "u"), xy(swung, "v")];
  near(dist(k.c, [(u[0] + v[0]) / 2, (u[1] + v[1]) / 2]), k.r, 1e-6, "it still passes through the middle of the line");
});

test("3-point circle: refused in words when there is none", async () => {
  assert.match((await draw(circle3, sk(), [click(0, 0), click(5, 5), click(9, 9)])).refused, /in one line/);
  assert.match((await draw(circle3, sk(), [click(0, 0), click(5, 5), click(5, 5)])).refused, /same place/);
  const m = await draw(circle3, sk(), [click(10, 0), click(0, 10), click(-10, 0)]);
  near(at(m.data, of(m, "circle")[0]).r, 10); assert.equal(m.freedoms, 6);
});

// ---------------------------------------------------------------- circles that touch what is drawn

/** Two walls at a right angle that stay where they are, a point between them, one on the lower wall, and a third line across. */
const CORNER = sk({ l1: pt(0, 0), l2: pt(60, 0), l: line("l1", "l2"), m1: pt(0, 0), m2: pt(0, 60), m: line("m1", "m2"), P: pt(20, 26), Q: pt(15, 0), w1: pt(50, 0), w2: pt(0, 50), w: line("w1", "w2") },
  { q: c("coincident", ["Q", "l"]), ...Object.fromEntries(["l1", "l2", "m1", "m2"].map((id) => ["f" + id, c("fix", [id])])) });
const LOW = click(20, 0, { on: "l" }), LEFT = click(0, 20, { on: "m" });
const the = (m) => at(m.data, of(m, "circle")[0]);

test("a circle that touches two lines: through the pointer, of a typed radius, through a point, on a third line, at a given place", async () => {
  // the corner's circle through (18, 18): its centre is r from both walls and r from there
  const r = 18 / (1 + Math.SQRT1_2);
  let m = await draw(tangentCircle(2), CORNER, [LOW, LEFT, click(18, 18)]), k = the(m);
  near(k.r, r); near(k.c[0], r); near(k.c[1], r); assert.equal(m.freedoms, 1, "only its size is open");
  // dragged, it keeps touching both
  const bigger = await dragged(m.data, m.data.entities[of(m, "circle")[0]].center, [25, 24]), b = at(bigger, of(m, "circle")[0]);
  assert.ok(b.r > 20, `it grew (${b.r})`); near(b.c[0], b.r, 1e-6); near(b.c[1], b.r, 1e-6);
  m = await draw(tangentCircle(2), CORNER, [LOW, LEFT, click(18, 18, {}, { radius: 7 }, { radius: "wall * 2" })]);
  assert.deepEqual(the(m).c.map((v) => Math.round(v * 1e6) / 1e6), [7, 7]); assert.equal(m.freedoms, 0); assert.deepEqual(dims(m.data), ["radius wall * 2"]);
  // with the pointer below the wall the circle of that radius is there
  assert.deepEqual(the(await draw(tangentCircle(2), CORNER, [LOW, LEFT, click(18, -8, {}, { radius: 7 })])).c.map((v) => Math.round(v * 1e6) / 1e6), [7, -7]);
  // through a point that is there
  m = await draw(tangentCircle(2), CORNER, [LOW, LEFT, click(20, 26, { point: "P" })]); assert.equal(m.freedoms, 0); near(dist(the(m).c, [20, 26]), the(m).r);
  // on another line: it touches that one as well
  m = await draw(tangentCircle(2), CORNER, [LOW, LEFT, click(26, 24, { on: "w" })]); assert.equal(m.freedoms, 0); near(off(at(m.data, "w"), the(m).c), the(m).r, 1e-7);
  // at a point of one of the two: it touches it just there, and follows it
  m = await draw(tangentCircle(2), CORNER, [LOW, LEFT, click(15, 0, { point: "Q" })]); assert.equal(m.freedoms, 0); near(the(m).r, 15);
  const slid = await dragged(m.data, "Q", [22, 0]); near(xy(slid, "Q")[0], 22, 1e-4); near(at(slid, of(m, "circle")[0]).r, xy(slid, "Q")[0], 1e-6);
  // in the corner itself there is no room
  assert.match((await draw(tangentCircle(2), CORNER, [LOW, LEFT, click(0, 0, { point: "l1" })])).refused, /No circle through/);
});

test("a circle that touches two circles: the picks say whether it goes between them, round both or round one", async () => {
  const pair = sk({ ac: pt(0, 0), a: { type: "circle", center: "ac", r: 10 }, bc: pt(50, 0), b: { type: "circle", center: "bc", r: 15 } });
  const run = async (p, q, to) => { const m = await draw(tangentCircle(2), pair, [click(p[0], p[1], { on: "a" }), click(q[0], q[1], { on: "b" }), click(to[0], to[1])]), k = the(m); return { m, da: dist(k.c, [0, 0]), db: dist(k.c, [50, 0]), r: k.r }; };
  let x = await run([10, 0], [35, 0], [24, 4]); near(x.da, x.r + 10, 1e-7); near(x.db, x.r + 15, 1e-7); assert.equal(x.m.freedoms, 1);
  x = await run([-10, 0], [65, 0], [25, 45]); near(x.da, x.r - 10, 1e-7); near(x.db, x.r - 15, 1e-7);
  x = await run([-10, 0], [35, 0], [12, 22]); near(x.da, x.r - 10, 1e-7); near(x.db, x.r + 15, 1e-7);
  assert.match((await draw(tangentCircle(2), pair, [click(10, 0, { on: "a" }), click(35, 0, { on: "b" }), click(22, 20, {}, { radius: 4.5 })])).refused, /No circle of radius 4.5 mm touches both/);
});

test("a circle between parallel lines or rings has their size, and only its place is open", async () => {
  const rails = sk({ l1: pt(0, 0), l2: pt(60, 0), l: line("l1", "l2"), m1: pt(5, 24), m2: pt(70, 24), m: line("m1", "m2"), M: pt(20, 12) }, { p: c("parallel", ["l", "m"]) });
  const spec = tangentCircle(2), m = await draw(spec, rails, [click(20, 0, { on: "l" }), click(20, 24, { on: "m" }), click(33, 5)]);
  assert.deepEqual([...the(m).c, the(m).r], [33, 12, 12]); assert.equal(m.freedoms, 1);
  assert.deepEqual(spec.fields([LOW.s, click(20, 24, { on: "m" }).s], [33, 5], rails), [], "no radius is asked for");
  const rings = sk({ o: pt(0, 0), a: { type: "circle", center: "o", r: 30 }, b: { type: "circle", center: "o", r: 10 } });
  near(the(await draw(tangentCircle(2), rings, [click(30, 0, { on: "a" }), click(10, 1, { on: "b" }), click(5, 14)])).r, 10);
  near(the(await draw(tangentCircle(2), rings, [click(30, 0, { on: "a" }), click(-10, 1, { on: "b" }), click(5, 14)])).r, 20);
});

test("a click with nothing under it gives a circle of a round size, and a pick that says nothing new is refused", async () => {
  const spec = tangentCircle(2), pts = [LOW.s, LEFT.s];
  for (const [p, step] of [[[18.3, 17.9], 1], [[31, 22], 5], [[4.21, 3.97], 0.1]]) {
    const q = spec.tidy(pts, p, step, CORNER), k = T.touchingTwo(at(CORNER, "l"), at(CORNER, "m"), [[20, 0], [0, 20]], q);
    near(k.r / step, Math.round(k.r / step), 1e-6, `the radius for ${p}`); assert.ok(dist(p, q) < 2 * step, `and near the pointer (${dist(p, q)})`);
  }
  assert.match((await draw(tangentCircle(2), CORNER, [LOW, click(30, 0, { on: "l" })])).refused, /picked already/);
  const inLine = sk({ a: pt(0, 0), b: pt(10, 0), l: line("a", "b"), d: pt(20, 0), e: pt(30, 0), m: line("d", "e") });
  assert.match((await draw(tangentCircle(2), inLine, [click(5, 0, { on: "l" }), click(25, 0, { on: "m" })])).refused, /in one line/);
  assert.match((await draw(tangentCircle(3), CORNER, [click(5, 5)])).refused, /Click a line, a circle or an arc/);
});

test("a circle that touches three: the one the picks mean, X for the others, and the one that is shown is made", async () => {
  const tri = sk({ a: pt(0, 0), b: pt(40, 0), d: pt(10, 30), l: line("a", "b"), m: line("b", "d"), n: line("d", "a") });
  const picks = [click(15, 0, { on: "l" }), click(25, 15, { on: "m" }), click(4, 12, { on: "n" })];
  let m = await draw(tangentCircle(3), tri, picks), k = the(m);
  assert.equal(m.freedoms, 0); for (const id of ["l", "m", "n"]) near(off(at(m.data, id), k.c), k.r, 1e-7);
  assert.ok(k.c[1] > 0 && k.c[1] < 30 && off(at(tri, "l"), k.c) < 15, "the one inside the triangle");
  // it stays inside when a corner is pulled out
  const pulled = await dragged(m.data, "d", [30, 50]), i = at(pulled, of(m, "circle")[0]); for (const id of ["l", "m", "n"]) near(off(at(pulled, id), i.c), i.r, 1e-6);
  // X goes round the four of them and comes back to the first
  const spec = tangentCircle(3), pts = picks.slice(0, 2).map((x) => x.s), last = picks[2].s, seen = [];
  spec.preview(pts, last, tri); for (let n = 0; n < 5; n++) { seen.push(spec.dots()[0].map((v) => v.toFixed(3)).join()); assert.equal(spec.key({ key: "x" }, pts), true); spec.preview(pts, last, tri); }
  assert.equal(new Set(seen).size, 4); assert.equal(seen[4], seen[0]); assert.match(spec.hint(2), /4 circles touch all three: X shows the next/);
  const want = spec.dots()[0], d = new K.Draft(tri); assert.equal(spec.accept(pts, last, tri, {}), true); assert.ok(spec.build(d, [...pts, last], {}, null));
  const made = Object.keys(d.data.entities).find((id) => d.data.entities[id].type === "circle"); assert.ok(dist(at(d.data, made).c, want) < 1e-6, "the circle on screen is the one that is made");
  assert.match((await draw(tangentCircle(3), sk({ ...tri.entities, u: pt(0, -9), v: pt(40, -9), p: line("u", "v"), x: pt(0, -20), y: pt(40, -20), q: line("x", "y") }), [picks[0], click(20, -9, { on: "p" }), click(20, -20, { on: "q" })])).refused, /No circle touches all three/);
});

test("arcs are touched as circles are, and the circle keeps to them when they are resized", async () => {
  const s = Math.SQRT1_2 * 20, arcs = sk({ o: pt(0, 0), a: pt(s, -s), b: pt(s, s), k: { type: "arc", center: "o", start: "a", end: "b" }, u: pt(60, -30), v: pt(60, 30), w: line("u", "v") }, { r: c("radius", ["k"], { value: 20 }), f: c("fix", ["o"]), fu: c("fix", ["u"]), fv: c("fix", ["v"]) });
  const m = await draw(tangentCircle(2), arcs, [click(20, 0, { on: "k" }), click(60, 2, { on: "w" }), click(40, 0, {}, { radius: 24 })]), id = of(m, "circle")[0];
  near(dist(the(m).c, [0, 0]), 44, 1e-7); near(the(m).c[0], 36, 1e-7); assert.equal(m.freedoms, 0);
  const wide = at(await resized(m.data, "r", 26), id); near(dist(wide.c, [0, 0]), 50, 1e-7); near(wide.c[0], 36, 1e-7);
});

// ---------------------------------------------------------------- as an assistant asks for them

const box = { type: "rectangle", x1: 0, y1: 0, x2: 40, y2: 30 };
const held = (x) => { assert.equal(x.problem, undefined); assert.equal(x.report.fully_defined, true, JSON.stringify(x.report)); assert.equal(x.report.redundant, undefined); return x.sketch; };

test("an assistant's circles: on a diameter, through three points, and tangent to what is drawn", async () => {
  let s = held(await asked({ define: true, shapes: [{ type: "circle", through: [[0, 0], [10, 4]] }, { type: "circle", through: [[10, 0], [0, 10], [-10, 0]] }] }));
  assert.deepEqual([s.entities.p1.x, s.entities.p1.y], [5, 2]); near(s.entities.c1.r, Math.hypot(10, 4) / 2); near(s.entities.c2.r, 10); near(s.entities.p2.x, 0);
  // in the corner of a rectangle: tangent to both sides, and its radius is the dimension
  let x = await asked({ define: true, shapes: [box, { type: "circle", tangent: ["l1", "l2"], r: 6 }] }); s = held(x);
  assert.deepEqual([s.entities.p5.x, s.entities.p5.y, s.entities.c1.r], [34, 6, 6]); assert.equal(x.report.shapes[1], "circle: p5 | c1 | tangent k1 k2");
  assert.deepEqual([s.constraints.k1, s.constraints.k2], [c("tangent", ["l1", "c1"]), c("tangent", ["l2", "c1"])]);
  const wider = await resized(s, dimId(s, "distance", 40), 50); near(wider.entities.p5.x, 44); near(wider.entities.c1.r, 6);
  // without define it is tangent all the same, and the rest is free
  x = await asked({ shapes: [box, { type: "circle", tangent: ["l1", "l2"], r: 6 }] }); assert.equal(Object.keys(x.sketch.constraints).length, 2); assert.equal(x.report.redundant, undefined);
  // three sides; two that face each other, which give its size
  s = held(await asked({ define: true, shapes: [box, { type: "circle", tangent: ["l1", "l2", "l3"] }] })); assert.deepEqual([s.entities.p5.x, s.entities.p5.y, s.entities.c1.r], [25, 15, 15]);
  s = held(await asked({ define: true, shapes: [box, { type: "circle", tangent: ["l1", "l3"], near: [12, 3] }] })); assert.deepEqual([s.entities.p5.x, s.entities.p5.y, s.entities.c1.r], [12, 15, 15]);
  // the triangle's inner circle is the one on its sides; one outside it is named by its place
  const tri = { type: "polygon", points: [[0, 0], [4, 0], [0, 3]] };
  near(held(await asked({ define: true, shapes: [tri, { type: "circle", tangent: ["l1", "l2", "l3"] }] })).entities.c1.r, 1);
  near(held(await asked({ define: true, shapes: [tri, { type: "circle", tangent: ["l1", "l2", "l3"], near: [5, 6] }] })).entities.c1.r, 6);
});

test("an assistant's tangent circle where the radius only just fits, and between rings: held once, not twice", async () => {
  const two = [{ type: "circle", cx: 0, cy: 0, r: 5 }, { type: "circle", cx: 30, cy: 0, r: 8 }];
  let s = held(await asked({ define: true, shapes: [...two, { type: "circle", tangent: ["c1", "c2"], r: 8.5 }] })); assert.deepEqual([s.entities.p3.x, s.entities.p3.y, s.entities.c3.r], [13.5, 0, 8.5]);
  held(await asked({ define: true, shapes: [{ type: "line", x1: -20, y1: 0, x2: 20, y2: 0 }, { type: "circle", cx: 3, cy: 20, r: 10 }, { type: "circle", tangent: ["l1", "c1"], r: 5 }] }));
  const rings = [{ type: "circle", cx: 3, cy: 4, r: 5 }, { type: "circle", cx: 3, cy: 4, r: 15 }];
  near(held(await asked({ define: true, shapes: [...rings, { type: "circle", tangent: ["c1", "c2"], near: [20, 20] }] })).entities.c3.r, 5);
  near(held(await asked({ define: true, shapes: [...rings, { type: "circle", tangent: ["c1", "c2"], near: [20, 20], r: 10 }] })).entities.c3.r, 10);
});

test("an assistant is told which circles there are when more than one fits, and why when none does", async () => {
  const no = async (shapes, words) => { const x = await asked({ shapes }); assert.match(x.problem || "(it was made)", words); return x.problem; };
  const two = [{ type: "circle", cx: 0, cy: 0, r: 5 }, { type: "circle", cx: 30, cy: 0, r: 8 }], three = [0, 1, 2].map((i) => ({ type: "circle", cx: 20 * Math.cos((i * TAU) / 3), cy: 20 * Math.sin((i * TAU) / 3), r: 6 }));
  const said = await no([...two, { type: "circle", tangent: ["c1", "c2"], r: 40 }], /^edit 1 \(add\): shape 3: 8 circles of radius 40 touch c1 and c2, centred at .*: give near: \[x, y\], about where the centre is$/);
  // each place it names picks that circle
  for (const [, x, y] of said.matchAll(/\((-?[\d.]+), (-?[\d.]+)\)/g)) { const s = held(await asked({ define: true, shapes: [...two, { type: "circle", tangent: ["c1", "c2"], r: 40, near: [Number(x), Number(y)] }] })); near(s.entities.p3.x, Number(x), 1e-3); near(s.entities.p3.y, Number(y), 1e-3); }
  await no([...three, { type: "circle", tangent: ["c1", "c2", "c3"] }], /8 circles touch c1, c2 and c3, centred at \(0, 0\) with radius 14; .*\(0, 0\) with radius 26: give near/);
  await no([...three, { type: "circle", tangent: ["c1", "c2", "c3"], near: [0, 0] }], /2 circles .* fit that alike, .*give r as well, about its radius/);
  near(held(await asked({ define: true, shapes: [...three, { type: "circle", tangent: ["c1", "c2", "c3"], near: [0, 0], r: 25 }] })).entities.c4.r, 26);
  await no([...two, { type: "circle", tangent: ["c1", "c2"], r: 4 }], /17 apart, so r has to be at least 8.5/);
  await no([...two, { type: "circle", tangent: ["c1", "c2"] }], /leave the size open: give r/);
  await no([box, { type: "circle", tangent: ["l2", "l4"] }], /are parallel: give near/);
  await no([box, { type: "circle", tangent: ["l2", "l4"], near: [12, 3], r: 7 }], /has the radius 20: leave r out/);
  await no([box, { type: "circle", tangent: ["l1", "l9"], r: 6 }], /no "l9" for the circle to touch\. The lines, circles and arcs there are: l1, l2, l3, l4/);
  await no([box, { type: "circle", tangent: ["l1", "p2"], r: 6 }], /cannot be tangent to "p2" \(point\)/);
  await no([box, { type: "circle", tangent: ["l1", "l1"], r: 6 }], /named twice/);
  await no([{ type: "polyline", points: [[0, 0], [10, 0], [20, 0]] }, { type: "circle", tangent: ["l1", "l2"], r: 6 }], /in one line, so they say the same/);
  await no([{ type: "line", x1: 0, y1: 0, x2: 40, y2: 0 }, { type: "line", x1: 0, y1: 10, x2: 40, y2: 10 }, { type: "line", x1: 0, y1: 30, x2: 40, y2: 30 }, { type: "circle", tangent: ["l1", "l2", "l3"] }], /no circle touches all of l1, l2 and l3/);
  await no([box, { type: "circle", tangent: ["l1"], r: 6 }], /two or three ids/); await no([box, { type: "circle", tangent: ["l1", "l2"], r: -6 }], /radius above zero/); await no([box, { type: "circle", tangent: ["l1", "l2"], r: 6, near: 5 }], /near is \[x, y\]/);
  await no([box, { type: "circle", tangent: ["l1", "l2"], cx: 1, cy: 2, r: 6 }], /not by two of them/);
  await no([{ type: "circle", through: [[0, 0], [1, 1], [2, 2]] }], /in one line/); await no([{ type: "circle", through: [[1, 1], [1, 1]] }], /same point/); await no([{ type: "circle", through: [[1, 1]] }], /two ends of a diameter/); await no([{ type: "circle", through: [[0, 0], [1, 1]], r: 4 }], /leave r out/);
});

test("a tangent circle added to a sketch that is there, extruded by the kernel, keeps to the lines it was given", async () => {
  // a boss in the corner of a frame of construction lines
  const doc = emptyDoc();
  const b = await build(doc, [
    { op: "add", type: "sketch", name: "Boss", ref: "s", plane: "top", define: true, shapes: [{ ...box, construction: true }], tools: [{ tool: "add", define: true, shapes: [{ type: "circle", tangent: ["l2", "l3"], r: 4 }] }] },
    { op: "add", type: "extrude", name: "Body", params: { profile: "$s", depth: 5 } },
  ]);
  assert.equal(b.plan.sketches.Boss.fully_defined, true); assert.match(b.plan.sketches.Boss.tools[0], /^add: c1 \| constraints k\d+ \(tangent\) k\d+ \(tangent\) d\d+ \(radius\)$/);
  near(b.volume("Body"), Math.PI * 16 * 5, 1e-9);
  const s = b.sketch("Boss"), more = await build(doc, [{ op: "set", feature: "Boss", constraints: [{ id: dimId(s, "distance", 40), value: 60 }, { id: dimId(s, "radius", 4), value: 6 }] }]);
  const k = at(more.sketch("Boss"), "c1");
  near(more.volume("Body"), Math.PI * 36 * 5, 1e-9); near(k.c[0], 54, 1e-7); near(k.c[1], 24, 1e-7);
});
