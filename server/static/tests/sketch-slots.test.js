// Node test for the slots of the sketch: centre to centre, by the far ends, along an arc by its centre or by three points
// (sketch/shapes.ts), and round a line or an arc that is there (sketch/ops.ts), on the real constraint solver; where the
// texts of their dimensions go (sketch/place.ts); and an assistant's slots, built by the real kernel.
// Run: node server/static/tests/sketch-slots.test.js
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { K, pt, near, c, line, sk, dist, xy, at, off, solved, resized, dragged, click, draw, of, dims, dimId, asked, emptyDoc, build } = require("./sketch-draw-kit.js");

const { slot, slotOverall, slotArcCenter, slotArc3 } = K.shapes;
const RAD = Math.PI / 180, polar = (o, r, deg) => [o[0] + r * Math.cos(deg * RAD), o[1] + r * Math.sin(deg * RAD)];

/** What a straight slot measures, from its outline alone: it has to be one, with round ends that run smoothly into its sides. */
function straight(data, ids) {
  const sides = ids.filter((id) => data.entities[id].type === "line" && !data.entities[id].construction).map((id) => at(data, id)), ends = ids.filter((id) => data.entities[id].type === "arc" && !data.entities[id].construction).map((id) => at(data, id));
  assert.equal(sides.length, 2); assert.equal(ends.length, 2);
  const w = 2 * ends[0].r, [p, q] = [ends[0].c, ends[1].c]; near(2 * ends[1].r, w, 1e-6, "round ends of one size");
  for (const s of sides) for (const e of ends) near(off(s, e.c), w / 2, 1e-6, "tangent sides");
  assert.equal(K.findRegions({ ...data, entities: Object.fromEntries(Object.entries(data.entities).filter(([id]) => ids.includes(id) || data.entities[id].type === "point")) }).regions.length, 1, "it encloses one region");
  return { width: w, length: dist(p, q), overall: dist(p, q) + w, angle: (Math.atan2(q[1] - p[1], q[0] - p[0]) / RAD + 360) % 180, ends: [p, q] };
}
/** The same for a slot along an arc: two sides on one centre, two round ends. */
function bent(data, ids) {
  const arcs = ids.filter((id) => data.entities[id].type === "arc" && !data.entities[id].construction).map((id) => at(data, id)); assert.equal(arcs.length, 4);
  const sides = arcs.filter((a) => arcs.some((b) => b !== a && dist(a.c, b.c) < 1e-9)).sort((a, b) => a.r - b.r), ends = arcs.filter((a) => !sides.includes(a)); assert.equal(sides.length, 2);
  const w = sides[1].r - sides[0].r, r = (sides[0].r + sides[1].r) / 2, o = sides[0].c;
  for (const e of ends) { near(2 * e.r, w, 1e-6, "round ends as wide as the slot"); near(dist(e.c, o), r, 1e-6, "in the middle of it"); }
  const { a0, a1 } = K.refs.arcSweep(o, sides[1].s, sides[1].en);
  assert.equal(K.findRegions({ ...data, entities: Object.fromEntries(Object.entries(data.entities).filter(([id]) => ids.includes(id) || data.entities[id].type === "point")) }).regions.length, 1, "it encloses one region");
  return { width: w, radius: r, turn: (a1 - a0) / RAD, centre: o };
}

const SIZES = [["level", [0, 0], [30, 0], 5], ["turned", [3, 4], [21, 33], 7], ["for a watch", [0.01, 0], [0.24, 0.1], 0.05], ["for a bridge", [0, 0], [8000, 3000], 900]];

test("Slot: from the middle of one end to the middle of the other, with a width, at any size", async () => {
  for (const [name, a, b, w] of SIZES) {
    const l = dist(a, b), u = [(b[0] - a[0]) / l, (b[1] - a[1]) / l], out = [b[0] - (u[1] * w) / 2, b[1] + (u[0] * w) / 2], level = name === "level" ? { horizontal: true } : {};
    let m = await draw(slot, sk(), [click(...a), click(...b, level), click(...out)]), s = straight(m.data, m.made);
    near(s.width, w, 1e-6, name); near(s.length, l, 1e-6, name); assert.equal(m.freedoms, name === "level" ? 4 : 5, `${name}: its place, its direction, its length and its width`); assert.deepEqual(dims(m.data), []);
    m = await draw(slot, sk(), [click(...a), click(...b, {}, { length: l * 1.5 }), click(...out, {}, { width: w * 2 }, { width: "wide" })]); s = straight(m.data, m.made);
    near(s.width, w * 2); near(s.length, l * 1.5); assert.equal(m.freedoms, 3); assert.equal(dims(m.data).length, 2); assert.ok(dims(m.data).includes("distance wide"));
  }
});

test("Overall slot: the clicks are its far ends, and its length is from one to the other", async () => {
  for (const [name, a, b, w] of SIZES) {
    const l = dist(a, b), u = [(b[0] - a[0]) / l, (b[1] - a[1]) / l], out = [b[0] - (u[1] * w) / 2, b[1] + (u[0] * w) / 2];
    let m = await draw(slotOverall, sk(), [click(...a), click(...b), click(...out)]), s = straight(m.data, m.made);
    near(s.overall, l, 1e-6, name); near(s.width, w, 1e-6, name); assert.equal(m.freedoms, 5);
    // its ends are where they were clicked
    for (const e of [a, b]) assert.ok(Math.min(...s.ends.map((p) => Math.abs(dist(p, e) - w / 2))) < 1e-6 * l, "the tip of a round end");
    m = await draw(slotOverall, sk(), [click(...a), click(...b, {}, { length: l }), click(...out, {}, { width: w })]);
    assert.equal(m.freedoms, 3); assert.deepEqual(dims(m.data), [`distance ${Math.round(l * 1e6) / 1e6}`, `distance ${w}`].sort());
    // made longer it is that long overall, and made wider it is no longer than it was
    const long = await resized(m.data, dimId(m.data, "distance", l), l * 2); near(straight(long, m.made).overall, l * 2); near(straight(long, m.made).width, w);
    const wide = await resized(m.data, dimId(m.data, "distance", w), w * 1.5); near(straight(wide, m.made).overall, l); near(straight(wide, m.made).width, w * 1.5);
  }
});

test("a straight slot keeps the direction it was drawn in: level, upright, or at a typed angle", async () => {
  for (const spec of [slot, slotOverall]) for (const t of [0, 30, 90, 135, 180, 210, 270, 300, -45, 390]) {
    // the pointer is somewhere else: what was typed counts
    const m = await draw(spec, sk(), [click(2, 1), click(...polar([2, 1], 33, t + 20), {}, { length: 40, angle: t }, { angle: "turn" }), click(...polar([2, 1], 20, t + 12), {}, { width: 8 })]), s = straight(m.data, m.made);
    near(((s.angle - t) % 180 + 180.0000001) % 180, 0, 1e-4, `${t} degrees`); assert.equal(m.freedoms, 2, `${t}: only its place is open`);
    near(spec === slot ? s.length : s.overall, 40);
    // it runs that way from its first end, not the other
    const far = s.ends.reduce((p, q) => (dist(p, [2, 1]) > dist(q, [2, 1]) ? p : q)), want = polar([2, 1], spec === slot ? 40 : 36, t); near(dist(far, want), 0, 1e-5);
    if (t % 90) {
      // the angle keeps what was typed, made to come to the same corner of 0 to 180 degrees
      const angle = Object.values(m.data.constraints).find((k) => k.type === "angle"); assert.ok(/turn/.test(angle.expr), angle.expr); assert.ok(angle.value > 0 && angle.value < 180);
      near(new Function(`return ${angle.expr.replace(/ deg/g, "").replace("turn", `(${t})`)}`)(), angle.value, 1e-9, angle.expr);
    } else assert.equal(dims(m.data).length, 2);
  }
  const m = await draw(slot, sk(), [click(2, 1), click(40, 1, { horizontal: true }), click(20, 5)]); assert.ok(Object.values(m.data.constraints).some((k) => k.type === "horizontal"));
});

test("a slot stays a slot when it is pulled about, and what it was drawn on stays tied", async () => {
  const P = sk({ p: pt(12, 6), e: pt(30, 0) }, { fp: c("fix", ["p"]) });
  for (const spec of [slot, slotOverall]) {
    const m = await draw(spec, P, [click(0, 0, { origin: true }), click(30, 0, { point: "e" }), click(12, 6, { point: "p" })]);
    assert.equal(m.freedoms, 0, "from the origin to a point, with a side through another: nothing is left open");
    near(straight(m.data, m.made).width, 12);
    const d = await dragged(m.data, "e", [36, 10]), s = straight(d, m.made); near(dist(xy(d, "e"), [36, 10]), 0, 1e-4);
    near(spec === slot ? s.length : s.overall, Math.hypot(36, 10), 1e-5); const u = [36 / Math.hypot(36, 10), 10 / Math.hypot(36, 10)]; near(s.width / 2, Math.abs(12 * u[1] - 6 * u[0]), 1e-5, "its side still passes through the point");
  }
  // an end pulled sideways turns it; its width is left alone when it is a dimension
  const m = await draw(slot, sk(), [click(0, 0, { origin: true }), click(30, 0), click(15, 4, {}, { width: 8 })]), end = of(m, "arc")[0];
  const d = await dragged(m.data, m.data.entities[end].center, [10, 30]); near(straight(d, m.made).width, 8, 1e-6);
});

test("Centre arc slot and 3-point arc slot: along an arc of any size and turn, both ways round", async () => {
  for (const [R, w, from, to] of [[20, 6, 0, 90], [20, 6, 17, 143], [50, 8, 30, 209.9], [12.3, 5.1, -40, 77], [25, 8, 170, 60], [100, 3, 84, 80], [0.2, 0.04, 10, 80], [9000, 700, 10, 80]]) {
    const o = [3 * R / 20, -2 * R / 20], say = `R ${R}, W ${w}, ${from} to ${to}`, out = polar(o, R + w / 2, 33);
    const check = (m, free) => { const s = bent(m.data, m.made); near(s.radius, R, 1e-5, say); near(s.width, w, 1e-5, say); near(s.turn, Math.abs(to - from), 1e-4, say); near(dist(s.centre, o), 0, 1e-5 * R, say); assert.equal(m.freedoms, free, say); };
    check(await draw(slotArcCenter(), sk(), [click(...o), click(...polar(o, R, from)), click(...polar(o, R * 1.3, to)), click(...out)]), 6);
    check(await draw(slotArcCenter(), sk(), [click(...o), click(...polar(o, R * 0.7, from), {}, { radius: R }), click(...polar(o, R * 1.3, to + 9), {}, { angle: Math.abs(to - from) }), click(...out, {}, { width: w })]), 3);
    const mid = polar(o, R, (from + to) / 2);
    check(await draw(slotArc3, sk(), [click(...polar(o, R, from)), click(...polar(o, R, to)), click(...mid), click(...polar(o, R - w / 2, 33))]), 6);
    check(await draw(slotArc3, sk(), [click(...polar(o, R, from)), click(...polar(o, R, to)), click(...mid, {}, { radius: R }), click(...polar(o, R - w / 2, 33), {}, { width: w })]), 4);
  }
});

test("an arc slot's radius, angle and width are dimensions that each change what they say", async () => {
  const m = await draw(slotArcCenter(), sk(), [click(0, 0, { origin: true }), click(20, 0, { horizontal: true }, { radius: 20 }, { radius: "big" }), click(3, 22, {}, { angle: 75 }), click(24, 4, {}, { width: 6 })]);
  assert.equal(m.freedoms, 0); assert.deepEqual(dims(m.data), ["angle 75", "distance 6", "radius big"]);
  let s = bent(await resized(m.data, dimId(m.data, "radius", 20), 32), m.made); near(s.radius, 32); near(s.width, 6); near(s.turn, 75, 1e-5);
  s = bent(await resized(m.data, dimId(m.data, "angle", 75), 140), m.made); near(s.radius, 20); near(s.turn, 140, 1e-5);
  s = bent(await resized(m.data, dimId(m.data, "distance", 6), 11), m.made); near(s.radius, 20); near(s.width, 11); near(s.turn, 75, 1e-5);
  // more than half a turn is typed as it is, and held by the angle on the other side
  const far = await draw(slotArcCenter(), sk(), [click(0, 0), click(20, 0), click(3, 22, {}, { angle: 250 }, { angle: "turn" }), click(24, 4, {}, { width: 6 })]);
  near(bent(far.data, far.made).turn, 250, 1e-5); assert.ok(dims(far.data).includes("angle 360 deg - (turn)"), dims(far.data).join());
});

test("an arc slot goes the way the pointer went, past half a turn too, and its ends are tied to what they land on", async () => {
  for (const [to, turn] of [[250, 250], [-250, 250], [180, 180], [-300, 300]]) {
    const spec = slotArcCenter(), o = click(0, 0), a = click(...polar([0, 0], 20, 10)), clicks = [o, a, click(...polar([0, 0], 20, 10 + to)), click(...polar([0, 0], 22, 30))];
    const real = spec.accept; let gone = false;
    spec.accept = (pts, next, data, typed) => { if (pts.length === 2 && !gone) { gone = true; for (let q = 0; q <= Math.abs(to); q += 10) spec.preview(pts, click(...polar([0, 0], 22, 10 + Math.sign(to) * q)).s, data); } return real(pts, next, data, typed); };
    const m = await draw(spec, sk(), clicks); near(bent(m.data, m.made).turn, turn, 1e-4, `${to} degrees round`);
  }
  const wall = sk({ u: pt(-5, 15), v: pt(40, 15), l: line("u", "v"), q: pt(3, 30), z: pt(0, 20) }, { fu: c("fix", ["u"]), fv: c("fix", ["v"]), fq: c("fix", ["q"]) }), first = [click(0, 0, { origin: true }), click(20, 0, { horizontal: true })], side = click(22, 5);
  let m = await draw(slotArcCenter(), wall, [...first, click(14, 15, { on: "l" }), side]); assert.equal(m.freedoms, 2, "its radius and its width"); near(at(m.data, of(m, "arc", true)[0]).en[1], 15, 1e-6, "its end is on the line");
  m = await draw(slotArcCenter(), wall, [...first, click(3, 30, { point: "q" }), side]); assert.equal(m.freedoms, 2); near(bent(m.data, m.made).turn, Math.atan2(30, 3) / RAD, 1e-5, "it goes round to the point");
  m = await draw(slotArcCenter(), wall, [...first, click(0, 20, { point: "z" }), side]); assert.equal(m.freedoms, 1, "the point is its end: only the width is open"); assert.ok(of(m, "arc", true).every((id) => ["start", "end"].some((k) => m.data.entities[id][k] === "z")));
  m = await draw(slotArc3, wall, [click(-5, 15, { point: "u" }), click(40, 15, { point: "v" }), click(3, 30, { point: "q" }), click(4, 26)]); assert.equal(m.freedoms, 1, "through three points: its width is all that is open"); near(dist(at(m.data, of(m, "arc", true)[0]).c, [3, 30]), at(m.data, of(m, "arc", true)[0]).r, 1e-6);
});

test("a slot that cannot be is refused in words, before anything is made", async () => {
  const no = async (spec, clicks, words) => assert.match((await draw(spec, sk(), clicks)).refused || "(it was made)", words);
  await no(slot, [click(5, 5), click(5, 5)], /two ends are in the same place/); await no(slot, [click(0, 0), click(30, 0), click(12, 0)], /to one side/);
  await no(slotOverall, [click(0, 0), click(30, 0), click(12, 15)], /longer than it is wide: this one is 30 mm long/); await no(slotOverall, [click(0, 0), click(30, 0), click(12, 4, {}, { width: 40 })], /longer than it is wide/);
  await no(slotArcCenter(), [click(0, 0), click(0, 0)], /needs a radius/); await no(slotArcCenter(), [click(0, 0), click(20, 0), click(0, 20), click(41, 0)], /too wide for its radius: at 20 mm the width has to be less than 40 mm/);
  await no(slotArcCenter(), [click(0, 0), click(20, 0), click(20, 0)], /same place/); await no(slotArcCenter(), [click(0, 0), click(20, 0), click(0, 20, {}, { angle: 360 })], /less than all the way round/);
  await no(slotArcCenter(), [click(0, 0), click(20, 0), click(0, 20, {}, { angle: 350 }), click(24, 0)], /run into each other/);
  await no(slotArc3, [click(0, 0), click(20, 0), click(10, 0)], /in one line/); await no(slotArc3, [click(0, 0), click(20, 0), click(10, 3, {}, { radius: 8 })], /20 mm apart, so the radius has to be at least 10 mm/);
  await no(slotArc3, [click(0, 0), click(20, 0), click(10, 5), click(10, 5)], /to one side/);
});

test("a free click gives a round width, and an arc slot whole degrees", () => {
  const s = (x, y) => click(x, y).s, w = (a, b, p) => 2 * off({ kind: "line", a, b }, p);
  for (const [p, step] of [[[17.3, 21.9], 1], [[4, 30], 5], [[12.11, 9.97], 0.1]]) { const q = slot.tidy([s(3, 4), s(21, 33)], p, step), got = w([3, 4], [21, 33], q) / step; near(got, Math.round(got), 1e-6, `the width for ${p}`); assert.ok(dist(p, q) <= step / 2 + 1e-9); }
  const spec = slotArcCenter(), q = spec.tidy([s(3, 4), s(23, 5)], [9, 21.7], 1, sk()), turn = (Math.atan2(q[1] - 4, q[0] - 3) - Math.atan2(1, 20)) / RAD; near(turn, Math.round(turn), 1e-6);
  assert.equal(spec.tidy([s(3, 4)], [9, 21], 1, sk()), null, "the radius is on the grid already");
  const b = slotArc3.tidy([s(0, 0), s(40, 0), s(20, 12)], [21, 17.23], 1, sk()), k = K.shapes.circumcentre([0, 0], [40, 0], [20, 12]); near(2 * Math.abs(dist(b, k) - dist(k, [0, 0])), 10, 1e-9);
});

test("Slot from curve: round a line and round arcs of many sizes, nothing is said twice and the curve does not move", async () => {
  for (const [r, w, a0, a1] of [[20, 6, 0, 90], [20, 1, 10, 100], [35, 9, 200, 340], [8, 5, 30, 150], [100, 12, -20, 25], [50, 4, 90, 330]]) {
    const o = [4, -7], from = sk({ o: pt(...o), a: pt(...polar(o, r, a0)), b: pt(...polar(o, r, a1)), k: { type: "arc", center: "o", start: "a", end: "b" } }), before = (await solved(from)).dof, d = new K.Draft(from);
    assert.equal(K.ops.slotAround(d, "k", w, "wide"), null); const s = await solved(d.data), made = Object.keys(d.data.entities).filter((id) => !(id in from.entities));
    assert.deepEqual(s.redundant, [], `R ${r}, W ${w}`); assert.equal(s.dof, before); assert.deepEqual(dims(s.data), ["distance wide"]);
    for (const id of ["o", "a", "b"]) assert.ok(dist(xy(s.data, id), xy(from, id)) < 1e-6);
    const b = bent(s.data, made); near(b.radius, r, 1e-6); near(b.width, w, 1e-6); near(b.turn, a1 - a0, 1e-5);
    // with the curve held, another width is all that changes
    const still = { ...s.data, constraints: { ...s.data.constraints, fo: c("fix", ["o"]), fa: c("fix", ["a"]) } }, wide = bent(await resized(still, dimId(still, "distance", w), w * 1.4), made); near(wide.width, w * 1.4, 1e-6); near(wide.radius, r, 1e-6);
  }
});

test("the texts of a slot's dimensions are put clear of its outline and of the constraint signs", async () => {
  const px = 0.1, seen = [];   // mm to a pixel
  for (const [spec, clicks] of [[slot, [click(0, 0), click(30, 0, { horizontal: true }, { length: 30 }), click(15, 4, {}, { width: 8 })]], [slotOverall, [click(0, 0), click(26, 15, {}, { length: 30, angle: 30 }), click(15, 14, {}, { width: 8 })]], [slotArcCenter(), [click(0, 0), click(20, 0, {}, { radius: 20 }), click(0, 20, {}, { angle: 90 }), click(23, 1, {}, { width: 6 })]]]) {
    const m = await draw(spec, sk(), clicks), data = { ...m.data, constraints: { ...m.data.constraints } }; K.place.placeTexts(data, sk(), px);
    const outline = m.made.filter((id) => data.entities[id].type !== "point" && !data.entities[id].construction).flatMap((id) => { const l = K.curvePoints(data, data.entities[id], 48); return l.slice(1).map((q, i) => [l[i], q]); }); assert.ok(outline.length > 40, "there is an outline to look at");
    const texts = Object.values(data.constraints).filter((k) => K.refs.isDimension(k)).map((k) => ({ k, at: K.dims.drawDimension(data, k, px).label, half: (K.dims.dimensionText(data, k).length * 7 * px) / 2 }));
    assert.equal(texts.length, dims(data).length);
    for (const { k, at: p, half } of texts) for (const [a, b] of outline) for (let t = 0; t <= 1; t += 0.02) { const q = [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t]; assert.ok(Math.abs(q[0] - p[0]) > half || Math.abs(q[1] - p[1]) > 7 * px, `${spec.id}: the text of ${k.type} ${k.value} at ${p} is clear of the outline at ${q}`); }
    for (const a of texts) for (const b of texts) if (a !== b) assert.ok(Math.abs(a.at[0] - b.at[0]) > a.half + b.half || Math.abs(a.at[1] - b.at[1]) > 14 * px, `${spec.id}: the texts of ${a.k.type} and ${b.k.type} are apart`);
    // left where dimensions put them by themselves, one of them is not
    seen.push(...texts.filter((t) => t.k.label));
  }
  assert.ok(seen.length, "some of them had to be moved");
});

// ---------------------------------------------------------------- as an assistant asks for them

const held = (x) => { assert.equal(x.problem, undefined); assert.equal(x.report.fully_defined, true, JSON.stringify(x.report)); assert.equal(x.report.redundant, undefined); return x.sketch; };
const all = (s) => Object.keys(s.entities);

test("an assistant's slots are held by their width and length, not by pinned points", async () => {
  for (const [x1, y1, x2, y2] of [[0, 0, 30, 0], [5, 15, 5, -15], [3, -4, 28, 9], [3, -4, -9, 20], [-10, 0, 14.5, 0.3]]) for (const overall of [false, true]) {
    const s = held(await asked({ define: true, shapes: [{ type: "slot", x1, y1, x2, y2, width: 8, ...(overall ? { overall: true } : {}) }] })), m = straight(s, all(s)), l = Math.hypot(x2 - x1, y2 - y1);
    near(m.width, 8); near(overall ? m.overall : m.length, l, 1e-6);
    assert.ok(!Object.values(s.constraints).some((k) => k.type === "fix")); assert.deepEqual(Object.values(s.constraints).filter((k) => k.type === "distance" && !k.axis).map((k) => Math.round(k.value * 1e6) / 1e6).sort((a, b) => a - b), [8, Math.round(l * 1e6) / 1e6]);
    const long = straight(await resized(s, dimId(s, "distance", l), l + 6), all(s)); near(overall ? long.overall : long.length, l + 6, 1e-6); near(long.width, 8);
  }
});

test("an assistant's arc slots: about a centre, and through three points either way round", async () => {
  for (const [start, end] of [[0, 90], [10, 80], [-30, 210], [300, 20], [90, 180]]) {
    const s = held(await asked({ define: true, shapes: [{ type: "arc_slot", cx: 4, cy: 7, r: 20, start, end, width: 5 }] })), m = bent(s, all(s));
    near(m.radius, 20); near(m.width, 5); near(m.turn, ((end - start) % 360 + 360) % 360, 1e-5); assert.ok(!Object.values(s.constraints).some((k) => k.type === "fix"));
    const wide = bent(await resized(s, dimId(s, "distance", 5), 7), all(s)); near(wide.width, 7); near(wide.radius, 20);
  }
  for (const through of [[[140, 0], [150, 6], [160, 0]], [[160, 0], [150, 6], [140, 0]]]) { const s = held(await asked({ define: true, shapes: [{ type: "arc_slot", through, width: 5 }] })), m = bent(s, all(s)), r = (100 + 36) / 12; near(m.radius, r, 1e-6); near(m.centre[1], 6 - r, 1e-6); near(m.turn, (2 * Math.asin(10 / r)) / RAD, 1e-5); }
  near(bent(held(await asked({ define: true, shapes: [{ type: "arc_slot", through: [[-5, 0], [0, 20], [5, 0]], width: 3 }] })), Object.keys((await asked({ shapes: [{ type: "arc_slot", through: [[-5, 0], [0, 20], [5, 0]], width: 3 }] })).sketch.entities)).radius, 10.625);
});

test("an assistant's slot that cannot be is refused with what it needs", async () => {
  const no = async (shape, words) => assert.match((await asked({ shapes: [shape] })).problem || "(it was made)", words);
  await no({ type: "slot", x1: 0, y1: 0, x2: 10, y2: 0, width: 10, overall: true }, /longer than it is wide: its far ends are 10 apart/); await no({ type: "slot", x1: 0, y1: 0, x2: 0, y2: 0, width: 1 }, /same point; draw a circle/); await no({ type: "slot", x1: 0, y1: 0, x2: 9, y2: 0 }, /width above zero/);
  await no({ type: "arc_slot", through: [[0, 0], [5, 3], [10, 0]] }, /needs a width/); await no({ type: "arc_slot", through: [[0, 0], [5, 0], [10, 0]], width: 2 }, /draw a slot instead/); await no({ type: "arc_slot", through: [[0, 0], [5, 0]], width: 2 }, /its start, a point on it, its end/);
  await no({ type: "arc_slot", cx: 0, cy: 0, r: 10, start: 0, end: 350, width: 4 }, /run into each other/); await no({ type: "arc_slot", cx: 0, cy: 0, r: 10, start: 0, end: 360, width: 4 }, /for a ring draw two circles/); await no({ type: "arc_slot", cx: 0, cy: 0, r: 10, start: 0, end: 90, width: 20 }, /less than twice the radius of its centre line \(20\)/); await no({ type: "arc_slot", cx: 0, cy: 0, width: 4 }, /needs cx, cy, r .*or through/);
});

test("slots cut through a plate by the kernel, resized through their dimensions, with exact volumes", async () => {
  const doc = emptyDoc(), W = 6, plate = 100 * 60;
  const b = await build(doc, [
    { op: "add", type: "sketch", name: "Plate", ref: "s", plane: "top", define: true, shapes: [
      { type: "rectangle", x1: 0, y1: 0, x2: 100, y2: 60 }, { type: "slot", x1: 10, y1: 10, x2: 40, y2: 10, width: W, overall: true }, { type: "slot", x1: 10, y1: 24, x2: 34, y2: 42, width: W },
      { type: "arc_slot", cx: 70, cy: 20, r: 20, start: 20, end: 110, width: W }] },
    { op: "add", type: "extrude", name: "Body", params: { profile: "$s", depth: 3 } },
  ]);
  const cap = (Math.PI * W * W) / 4, arc = 20 * (Math.PI / 2) * W + cap;
  near(b.volume("Body"), (plate - ((30 - W) * W + cap) - (30 * W + cap) - arc) * 3, 1e-7);
  const s = b.sketch("Plate"), long = Object.keys(s.constraints).find((id) => s.constraints[id].mode === "max"); near(s.constraints[long].value, 30);
  const more = await build(doc, [{ op: "set", feature: "Plate", constraints: [{ id: long, value: 44 }] }]);
  near(more.volume("Body"), (plate - ((44 - W) * W + cap) - (30 * W + cap) - arc) * 3, 1e-7);
});
