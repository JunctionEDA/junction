// onshape-link.test.js — the live link between a board and an Onshape Part Studio: the data sent (pcb-tools/onshape.ts
// boardData), the read-back (the example files of onshape/test/fixtures), what changed on which side, the review, and
// the steps of a sync (mcp/onshape-sync.ts) against a small Part Studio of its own.  No network.
// Run: node server/static/tests/onshape-link.test.js
"use strict";
const path = require("path"), assert = require("assert/strict"), fs = require("fs");
const { load, server } = require("./cad-load");
require(path.join(__dirname, "..", "kicad-canvas.js"));
const K = globalThis.KiCadCanvas, IU = 1e6;
const tools = load("domains/pcb/tools/pcb-tools/index.ts"), P = tools.PcbTools || tools.default || globalThis.PcbTools, O = P.onshape, X = P.mcadIdx;
let passed = 0, failed = 0; const queue = [];
const test = (name, fn) => queue.push([name, fn]);
const near = (a, b, tol = 1e-3) => Math.abs(a - b) <= tol;
const RAD = Math.PI / 180, r4 = (v) => { const x = Math.round(v * 1e4) / 1e4; return x === 0 ? 0 : x; };

// ---------------------------------------------------------------- the example files

/** The points of an edge list, arcs as chords. */
function points(edge) {
  const out = []; edge.forEach((e, i) => {
    const a = edge[(i + edge.length - 1) % edge.length]; if (e.length < 4) { out.push([e[0], e[1]]); return; }
    const g = K.arcFrom3([a[0], a[1]], [e[2], e[3]], [e[0], e[1]]), n = 24, s = Math.atan2(a[1] - g.y, a[0] - g.x), up = (v) => ((v % (2 * Math.PI)) + 2 * Math.PI) % (2 * Math.PI);
    let sw = up(Math.atan2(e[1] - g.y, e[0] - g.x) - s); if (up(Math.atan2(e[3] - g.y, e[2] - g.x) - s) > sw) sw -= 2 * Math.PI;
    for (let k = 1; k < n; k++) out.push([g.x + g.r * Math.cos(s + sw * k / n), g.y + g.r * Math.sin(s + sw * k / n)]); out.push([e[0], e[1]]);
  }); return out;
}
const ring = (o) => (o.circle ? Array.from({ length: 48 }, (_, i) => [o.circle[0] + o.circle[2] * Math.cos(i * Math.PI / 24), o.circle[1] + o.circle[2] * Math.sin(i * Math.PI / 24)]) : points(o.edge));
/** The items a data text was made of, and the numbers its sides have when boardData writes them again. */
function fromData(data) {
  const o = data.origin, B = (p) => O.toBoard(p, o), items = [];
  if (data.pcb.circle || data.pcb.edge.length) items.push({ key: "BOARD", kind: "board", name: "Board", poly: ring(data.pcb).map(B), thickness: data.pcb.t });
  for (const c of data.cutouts) items.push({ key: c.key, kind: "cutout", name: c.key, poly: ring(c).map(B) });
  for (const h of data.holes) { const [x, y] = B([h.x, h.y]); items.push({ key: h.key, kind: "hole", name: h.name, x, y, d: h.d, plated: h.plated, owner: h.key.split("#")[0] }); }
  for (const p of data.parts) { const [x, y] = B([p.x, p.y]); items.push({ key: p.key, kind: "component", name: p.name, x, y, rot: p.rot, side: p.side, height: p.h, poly: points(p.edge).map(([u, v]) => (p.side === "top" ? [u, -v] : [u, v])) }); }
  for (const k of data.keepouts) items.push({ key: k.key, kind: "keepout", name: k.name, keepout: k.kind, z0: r4(k.z0 - data.pcb.t), z1: r4(k.z1 - data.pcb.t), poly: ring(k).map(B) });
  return items;
}
/** Side numbers of `was` as the numbers of the same sides in `now`. */
function renumber(was, now) {
  const end = (E, i) => [E[(i + E.length - 1) % E.length].slice(0, 2), E[i].slice(0, 2)], same = (p, q) => near(p[0], q[0]) && near(p[1], q[1]);
  return (i) => { if (i < 0) return i; const [a, b] = end(was, i); for (let j = 0; j < now.length; j++) { const [c, d] = end(now, j); if ((same(a, c) && same(b, d)) || (same(a, d) && same(b, c))) return j; } return 9999; };
}
const DIR = path.join(server, "onshape", "test", "fixtures");
function fixture(name) {
  const f = JSON.parse(fs.readFileSync(path.join(DIR, name + ".json"), "utf8")), items = fromData(f.data), state = { ...stateOf(items, f.data.origin), seq: f.data.seq }, now = JSON.parse(O.boardData(state.base, { origin: f.data.origin, name: "Test", seq: f.data.seq }));
  const read = O.parseRead(JSON.stringify(f.read)), at = renumber(f.data.pcb.edge || [], now.pcb.edge || []); read.pcb.sides = read.pcb.sides.map((s) => [at(s[0]), ...s.slice(1)]);
  read.parts = read.parts.map(([k, v]) => { if (v === 0) return [k, 0]; const a = f.data.parts.find((p) => p.key === k), b = now.parts.find((p) => p.key === k), to = renumber(a.edge, b.edge); return [k, v.map((s) => [to(s[0]), ...s.slice(1)])]; });
  return { ...f, items, state, now, read, ev: () => O.evaluate(read, state) };
}
const stateOf = (items, origin) => ({ v: 1, seq: 1, origin, writer: O.WRITER, base: O.sentItems(items), edits: {}, made: [], adopted: {}, turnedDown: {}, held: null, notes: [], sending: null });
const U1 = "a1111111-0000-4000-8000-000000000001", J1 = "a1111111-0000-4000-8000-000000000002", C1 = "a1111111-0000-4000-8000-000000000003", L1 = "a1111111-0000-4000-8000-000000000004", KO = "b2222222-0000-4000-8000-000000000001";
/** The keys whose item is another one than it was built as. */
const differs = (ev, st) => st.base.filter((b) => { const e = ev.items.get(b.key); return !e || !O.sameItem(e, b); }).map((b) => b.key);

test("example files: what is written for a board is what the examples have", () => {
  const { data, now } = fixture("plain"), round = fixture("round-board");
  for (const k of ["format", "seq", "origin", "holes"]) assert.deepEqual(now[k], data[k], k);
  const set = (E) => E.map((e) => e.map((v) => v.toFixed(3)).join()).sort();
  assert.deepEqual(set(now.pcb.edge.map((e) => e.slice(0, 2))), set(data.pcb.edge.map((e) => e.slice(0, 2)))); assert.equal(now.pcb.edge.filter((e) => e.length === 4).length, 1, "the round corner is one arc");
  assert.deepEqual(now.parts.map((p) => [p.key, p.x, p.y, p.rot, p.side, p.h, set(p.edge)]), data.parts.map((p) => [p.key, p.x, p.y, p.rot, p.side, p.h, set(p.edge)]));
  assert.deepEqual(now.keepouts.map((k) => [k.key, k.kind, k.z0, k.z1, set(k.edge)]), data.keepouts.map((k) => [k.key, k.kind, k.z0, k.z1, set(k.edge)]));
  assert.deepEqual(round.now.pcb.circle, round.data.pcb.circle); assert.equal(round.now.pcb.t, 1); assert.equal(round.now.cutouts.filter((c) => c.circle).length, 1); assert.equal(round.now.cutouts.find((c) => c.edge).edge.filter((e) => e.length === 4).length, 2, "the slot has two round ends");
});
test("example files: nothing changed in Onshape reads as nothing changed", () => {
  for (const n of ["plain", "round-board", "enclosure-added", "pocket-cut", "board-thicker", "two-boards"]) { const f = fixture(n), ev = f.ev(); assert.deepEqual(differs(ev, f.state), [], n); assert.deepEqual(ev.made, [], n); assert.equal(ev.unread.size, 0, n); }
  assert.match(fixture("pocket-cut").ev().info.join(), /pocket/); assert.match(fixture("board-thicker").ev().problems[0].text, /2 mm thick in Onshape and 1.6 mm in Junction/); assert.equal(fixture("two-boards").ev().problems.length, 1);
});
test("example files: every moved part is where the example says, to 0.001 mm and 0.01 degrees", () => {
  let n = 0;
  for (const file of fs.readdirSync(DIR)) {
    const f = fixture(file.replace(".json", "")); if (f.name === "all-moved") continue; const ev = f.ev();
    for (const [k, p] of Object.entries(f.places)) {
      if (!p) { assert.ok(ev.unread.has(k), `${f.name}: ${k} has no place on the board`); continue; }
      const e = ev.items.get(k), [x, y] = O.toStudio([e.x, e.y], f.data.origin); assert.ok(near(x, p.x) && near(y, p.y) && near(((e.rot - p.rot + 540) % 360) - 180, 0, 0.01) && e.side === p.side, `${f.name}: ${JSON.stringify([x, y, e.rot, e.side])} instead of ${JSON.stringify(p)}`); n++;
    }
  }
  assert.ok(n >= 6, `${n} places`);
});
test("example files: board and parts moved together are not moved at all; the board alone is a mistake that is told", () => {
  const all = fixture("all-moved"), ev = all.ev(); assert.deepEqual(differs(ev, all.state), []); assert.deepEqual(ev.problems, []); assert.equal(ev.unread.size, 0);
  const alone = fixture("board-moved"), e2 = alone.ev(); assert.deepEqual(differs(e2, alone.state), []); assert.match(e2.problems[0].text, /without its parts/);
});
test("example files: cuts, tabs, fillets, holes and slots", () => {
  let f = fixture("corner-cut"), ev = f.ev(); assert.deepEqual(differs(ev, f.state), ["BOARD"]); assert.match(O.changeText("changed", ev.items.get("BOARD"), f.state.base[0]), /^The outline was cut near \(\d/);
  f = fixture("corners-rounded"); ev = f.ev(); assert.deepEqual(differs(ev, f.state), ["BOARD"]); assert.ok(ev.items.get("BOARD").poly.length > 40, "round corners come as short chords, as Junction reads its own");
  f = fixture("tab-added"); ev = f.ev(); assert.deepEqual(differs(ev, f.state), ["BOARD"]); assert.match(O.changeText("changed", ev.items.get("BOARD"), f.state.base[0]), /extended/);
  f = fixture("cutout-filled"); ev = f.ev(); assert.equal(ev.items.get("CUTOUT_1"), null); assert.deepEqual(differs(ev, f.state), ["CUTOUT_1"]);
  f = fixture("hole-filled"); ev = f.ev(); assert.equal(ev.items.get("h1#1"), null); assert.deepEqual(differs(ev, f.state), ["h1#1"]);
  f = fixture("hole-drilled"); ev = f.ev(); assert.deepEqual(differs(ev, f.state), []); assert.deepEqual(ev.made.map((m) => [m.key, m.kind, m.d, ...O.toStudio([m.x, m.y], f.data.origin)]), [["ONSHAPE_HOLE_1", "hole", 2.5, 30, 8]]);
  f = fixture("hole-moved"); ev = f.ev(); const h = ev.items.get("h1#1"); assert.deepEqual([h.d, ...O.toStudio([h.x, h.y], f.data.origin)], [3.4, 5.5, 3.5]); assert.deepEqual(ev.made, []);
  f = fixture("slot-cut"); ev = f.ev(); assert.deepEqual(ev.made.map((m) => [m.key, m.kind]), [["ONSHAPE_CUTOUT_1", "cutout"]]); assert.equal(O.boardData([ev.made[0]], { origin: f.data.origin, name: "", seq: 1 }).match(/"cutouts":\[\{"key":"ONSHAPE_CUTOUT_1","edge":(\[.*?\]\])/)[1].split("],[").length, 4, "two lines and two arcs again");
});
test("example files: keep-outs made, moved and deleted there; parts deleted, tilted, lifted, left out", () => {
  let f = fixture("keepout-made"), ev = f.ev(); assert.deepEqual(ev.made.map((m) => [m.key, m.name, m.keepout, m.z0, m.z1, m.poly.length]), [["ONSHAPE_KEEPOUT_FKeep01", "Boss", "component", 0, 10, 4]]); assert.deepEqual(differs(ev, f.state), []);
  f = fixture("keepout-moved"); ev = f.ev(); assert.deepEqual(differs(ev, f.state), [KO]); f = fixture("keepout-deleted"); assert.equal(f.ev().items.get(KO), null);
  f = fixture("part-deleted"); assert.equal(f.ev().items.get(C1), null);
  f = fixture("part-tilted"); ev = f.ev(); assert.match(ev.problems[0].text, /^U1 was tilted/); assert.deepEqual(differs(ev, f.state), []); f = fixture("part-lifted"); assert.match(f.ev().problems[0].text, /^L1 is 2 mm off the board/);
  f = fixture("bad-items"); ev = f.ev(); assert.deepEqual([...ev.unread], [J1], "a part that could not be built is not a deleted one"); assert.ok(!f.now.parts.some((p) => p.key === C1), "a part of no height is not sent");
  f = fixture("many-changes"); ev = f.ev(); assert.deepEqual(differs(ev, f.state).sort(), [U1, "BOARD"].sort()); assert.deepEqual(ev.made.map((m) => m.key), ["ONSHAPE_HOLE_1", "ONSHAPE_KEEPOUT_FKeep01"]);
});
test("parts with round sides: arcs where two sides still meet at an angle, chords for a round can; both are found again wherever they are put", () => {
  const arc = (cx, cy, r, from, to, n = 12) => Array.from({ length: n + 1 }, (_, i) => { const a = (from + (to - from) * i / n) * RAD; return [cx + r * Math.cos(a), cy + r * Math.sin(a)]; });
  const item = (poly, side = "top", rot = 0) => ({ key: "p", kind: "component", name: "Y1", x: 110, y: 80, rot, side, height: 3, poly }), kinds = (g) => g.edge.map((e) => e.length).join(""), O0 = [100, 90];
  const crystal = arc(3, 0, 2, -90, 90).concat(arc(-3, 0, 2, 90, 270)), can = arc(0, 0, 4, 0, 345, 23), lens = arc(0, -3, 5, 36.87, 143.13).concat(arc(0, 3, 5, 216.87, 323.13)), dee = arc(0, 0, 3, -90, 90);
  assert.equal([...kinds(O.partGeom(item(crystal), O0))].sort().join(""), "2244"); assert.match(kinds(O.partGeom(item(can), O0)), /^2+$/); assert.match(kinds(O.partGeom(item(lens), O0)), /^2+$/, "the ends of both its arcs lie on one line"); assert.match(kinds(O.partGeom(item(dee), O0)), /^2+$/);
  for (const [poly, side, rot] of [[crystal, "top", 20], [crystal, "bottom", -75], [can, "top", 10], [lens, "bottom", 0], [dee, "top", 179]]) {
    const st = stateOf([item(poly, side, rot)], O0), s = new Studio(O.boardData(st.base, { origin: O0, name: "", seq: 1 }).replace('"pcb":{"key":"BOARD","t":1.6,"edge":[]}', '"pcb":{"key":"BOARD","t":1.6,"edge":[[50,0],[50,30],[0,30],[0,0]]}'));
    s.move("Y1", 2.5, -1.25, 33.3, side === "top"); const e = O.evaluate(O.parseRead(s.read()), st).items.get("p"); assert.ok(O.sameItem(e, { ...st.base[0], x: 112.5, y: 81.25, rot: rot + 33.3, side: "bottom" }), JSON.stringify([e.x, e.y, e.rot, e.side]));
  }
});
test("example files: a board that is gone or in pieces keeps everything", () => {
  for (const [n, t] of [["board-deleted", /is gone in Onshape/], ["board-split", /in 2 pieces/]]) { const f = fixture(n), ev = f.ev(); assert.match(ev.problems[0].text, t); assert.deepEqual(differs(ev, f.state), []); assert.ok(ev.unread.has("BOARD") && ev.unread.has("h1#1")); assert.deepEqual(ev.made, []); }
});

// ---------------------------------------------------------------- a small Part Studio of our own

const S = load("domains/pcb/mcp/onshape-sync.ts");
const r7 = (v) => Math.round(v * 1e7) / 1e7;
const at = (f, [x, y]) => { const c = Math.cos(f.a * RAD), s = Math.sin(f.a * RAD), v = f.m * y; return [f.o[0] + x * c - v * s, f.o[1] + x * s + v * c]; };
const over = (f, g) => ({ o: at(f, g.o), a: f.a + f.m * g.a, m: f.m * g.m });
/** What Onshape does: builds the board from the JSON tab, then the features somebody added, in their order. */
class Studio {
  constructor(text) { this.text = text; this.features = []; this.writes = 0; this.reads = 0; }
  model() {
    const d = JSON.parse(this.text), circle = (c) => (c.circle ? { c: c.circle } : { p: points(c.edge) });
    const m = { d, t: d.pcb.t, F: { o: [0, 0], a: 0, m: 1 }, outline: d.pcb.edge ? points(d.pcb.edge) : null, inner: d.cutouts.map((c) => ({ k: c.key, ...circle(c) })).concat(d.holes.map((h) => ({ k: h.key, c: [h.x, h.y, h.d / 2] }))),
      parts: d.parts.map((p) => ({ ...p, F: { o: [p.x, p.y], a: p.rot, m: p.side === "bottom" ? -1 : 1 } })), keepouts: d.keepouts.map((k) => ({ k: k.key, name: k.name, kind: k.kind, z: [k.z0, k.z1], p: points(k.edge), same: 1 })) };
    for (const f of this.features) f(m); return m;
  }
  read() {
    this.reads++; const m = this.model(), P = (p) => at(m.F, p).map(r4), ringEdges = (r) => (r.c ? [["C", ...P([r.c[0], r.c[1]]), r4(r.c[2])]] : r.p.map((p, i) => ["L", ...P(p), ...P(r.p[(i + 1) % r.p.length])])), shuffle = (l) => l.map((e, i) => (i % 2 && e[0] === "L" ? ["L", e[3], e[4], e[1], e[2]] : e)).reverse();
    const E = m.d.pcb.edge, on = (a, b, p) => Math.abs((b[0] - a[0]) * (p[1] - a[1]) - (b[1] - a[1]) * (p[0] - a[0])) / Math.hypot(b[0] - a[0], b[1] - a[1]) < 1e-6, faces = shuffle(ringEdges({ p: m.outline }).concat(m.inner.flatMap(ringEdges)));
    const sides = E.flatMap((e, i) => { const a = E[(i + E.length - 1) % E.length], b = e; if (e.length > 2) return []; const j = m.outline.findIndex((p, k) => on(a, b, p) && on(a, b, m.outline[(k + 1) % m.outline.length])); if (j < 0) return []; const l = Math.hypot(b[0] - a[0], b[1] - a[1]), n = at({ ...m.F, o: [0, 0] }, [(b[1] - a[1]) / l, -(b[0] - a[0]) / l]), q = m.outline[j], u = m.outline[(j + 1) % m.outline.length]; return [[i, r7(n[0]), r7(n[1]), 0, ...P([(q[0] + u[0]) / 2, (q[1] + u[1]) / 2]), r4(m.t / 2)]]; });
    const face = (p, id) => { const f = p.F, top = f.m > 0, z = (v) => r4((top ? m.t : 0) + (top ? 1 : -1) * v + (p.dz || 0)); if (id < 0) return [id, 0, 0, (id === -1) === top ? 1 : -1, ...f.o.map(r4), z(id === -1 ? p.h : 0)]; const b = p.edge[id], a = p.edge[(id + p.edge.length - 1) % p.edge.length], l = Math.hypot(b[0] - a[0], b[1] - a[1]), n = at({ ...f, o: [0, 0] }, [(b[1] - a[1]) / l, -(b[0] - a[0]) / l]); return [id, r7(n[0]), r7(n[1]), 0, ...at(f, [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2]).map(r4), z(p.h / 2)]; };
    const still = (p) => !p.dz && near(p.F.o[0], p.x, 1e-9) && near(p.F.o[1], p.y, 1e-9) && near(p.F.a, p.rot, 1e-9) && (p.F.m > 0) === (p.side === "top");
    return { v: 1, seq: m.d.seq, status: "ok", problems: [], pcb: { n: 1, z: [0, m.t], top: faces, bottom: faces, sides }, parts: m.parts.map((p) => [p.key, still(p) ? 0 : [face(p, -1), face(p, 0), face(p, 1)]]), keepouts: m.keepouts.map((k) => (k.same ? { k: k.k, same: 1 } : { k: k.k || "", id: k.id, name: k.name, kind: k.kind, z: k.z, edge: ringEdges(k) })), others: [] };
  }
  // the features of the person in Onshape; each can be taken out again by the function it returns
  add(f) { this.features.push(f); return () => { this.features.splice(this.features.indexOf(f), 1); }; }
  part(ref, fn) { return this.add((m) => { const p = m.parts.find((x) => x.name === ref); if (p) p.F = fn(p.F); }); }
  move(ref, dx, dy, rot = 0, flip = false) { return this.part(ref, (F) => ({ o: [F.o[0] + dx, F.o[1] + dy], a: F.a + rot, m: flip ? -F.m : F.m })); }       // Junction move part, a plain Transform
  turnAbout(ref, x, y, rot) { return this.part(ref, (F) => over({ o: at({ o: [x, y], a: rot, m: 1 }, [-x, -y]), a: rot, m: 1 }, F)); }                              // about an axis that stays in the studio
  hung(ref, dx, dy, rot = 0) { return this.part(ref, (F) => over(F, { o: [dx, dy], a: rot, m: 1 })); }                                                            // along the part's own edges
  hold(ref, x, y, rot) { return this.part(ref, (F) => ({ o: [x, y], a: rot, m: F.m })); }                                                                         // mated to a place
  lift(ref, dz) { return this.add((m) => { m.parts.find((x) => x.name === ref).dz = dz; }); }
  drop(key) { return this.add((m) => { m.parts = m.parts.filter((p) => p.name !== key); m.keepouts = m.keepouts.filter((k) => k.name !== key); }); }
  drill(x, y, d) { return this.add((m) => { if (!m.inner.some((i) => i.c && Math.hypot(i.c[0] - x, i.c[1] - y) < 1e-3 && Math.abs(i.c[2] - d / 2) < 1e-3)) m.inner.push({ c: [x, y, d / 2] }); }); }
  opening(p) { return this.add((m) => m.inner.push({ p })); }
  fill(key) { return this.add((m) => { m.inner = m.inner.filter((i) => i.k !== key); }); }
  /** Cut off everything with a·x + b·y > c. */
  cut(a, b, c) { return this.add((m) => { const v = (p) => a * p[0] + b * p[1] - c, out = [], P = m.outline; P.forEach((p, i) => { const q = P[(i + 1) % P.length], u = v(p), w = v(q); if (u <= 1e-9) out.push(p); if ((u < -1e-9 && w > 1e-9) || (u > 1e-9 && w < -1e-9)) out.push([p[0] + (q[0] - p[0]) * u / (u - w), p[1] + (q[1] - p[1]) * u / (u - w)]); }); m.outline = out; m.inner = m.inner.filter((i) => !i.c || v(i.c) <= 0); }); }
  keepout(id, name, p) { return this.add((m) => m.keepouts.push({ id, name, kind: "component", z: [m.t, m.t + 8], p })); }
  everything(dx, dy, rot) { return this.add((m) => { const T = { o: [dx, dy], a: rot, m: 1 }; m.F = over(T, m.F); for (const p of m.parts) p.F = over(T, p.F); }); }
}

// ---------------------------------------------------------------- a board, its project file and its link

const fp = (ref, lib, place, side, extra) => `(footprint "${lib}" (layer "${side}") (uuid "fp-${ref}") (at ${place})
  (property "Reference" "${ref}" (at 0 -1.5) (layer "${side[0]}.SilkS") (uuid "r-${ref}") (effects (font (size 1 1) (thickness 0.15)))) (property "Height" "2" (at 0 0) (layer "F.Fab") (hide yes) (uuid "h-${ref}") (effects (font (size 1 1)))) ${extra})`;
const court = (w, h, side, ref) => `(fp_poly (pts (xy ${-w / 2} ${-h / 2}) (xy ${w / 2} ${-h / 2}) (xy ${w / 2} ${h / 3}) (xy ${w / 3} ${h / 2}) (xy ${-w / 2} ${h / 2})) (stroke (width 0.05) (type solid)) (fill no) (layer "${side}.CrtYd") (uuid "cy-${ref}"))`;
const hole = (ref, x, y, d) => `(footprint "MountingHole:MountingHole_${d}mm" (layer "F.Cu") (uuid "fp-${ref}") (at ${x} ${y}) (property "Reference" "${ref}" (at 0 -1.5) (layer "F.SilkS") (uuid "r-${ref}") (effects (font (size 1 1) (thickness 0.15)))) (pad "" np_thru_hole circle (at 0 0) (size ${d} ${d}) (drill ${d}) (layers "*.Cu" "*.Mask") (uuid "p-${ref}")))`;
const outlineOf = (pts) => `(gr_poly (pts ${pts.map((p) => `(xy ${p[0]} ${p[1]})`).join(" ")}) (stroke (width 0.05) (type default)) (fill no) (layer "Edge.Cuts") (uuid "edge"))`;
/** 50 x 30 mm from (100, 60): U1 and J1 on top, C1 below, a hole, a square cutout, a keep-out.  In the studio (0, 0) is the lower left corner. */
const BOARD = (edge = outlineOf([[100, 60], [150, 60], [150, 90], [100, 90]])) => `(kicad_pcb (version 20260728) (generator "pcbnew") (general (thickness 1.6))
 (layers (0 "F.Cu" signal) (2 "B.Cu" signal) (25 "Edge.Cuts" user) (31 "F.CrtYd" user) (29 "B.CrtYd" user) (5 "F.SilkS" user) (7 "B.SilkS" user))
 (net 0 "") ${edge}
 (gr_rect (start 138 78) (end 142 82) (stroke (width 0.05) (type default)) (fill no) (layer "Edge.Cuts") (uuid "cut"))
 ${fp("U1", "Package_SO:SOIC-8", "110 70 90", "F.Cu", court(7, 5, "F", "U1"))} ${fp("J1", "Connector:USB", "125 84 30", "F.Cu", court(9, 6, "F", "J1"))} ${fp("C1", "Capacitor_SMD:C_0402", "120 70 -40", "B.Cu", court(2, 1, "B", "C1"))} ${hole("H1", 104, 64, 3.2)}
 (zone (net 0) (net_name "") (layers "F.Cu" "B.Cu") (uuid "ko") (name "Antenna") (hatch edge 0.5) (connect_pads (clearance 0)) (min_thickness 0.25)
  (keepout (tracks not_allowed) (vias not_allowed) (pads allowed) (copperpour not_allowed) (footprints not_allowed)) (fill (thermal_gap 0.5) (thermal_bridge_width 0.5)) (polygon (pts (xy 130 60) (xy 146 60) (xy 146 68) (xy 130 68)))))`;
let clock = Date.UTC(2026, 11, 29, 12, 0, 0);
class World {
  constructor(o = {}) {
    this.board = K.parseDoc(o.text || BOARD(), "kicad_pcb"); this.link = { id: "l", docId: "main", name: "Main", url: "https://cad.onshape.com/documents/d/w/w/e/e", auto: false, parts: "all", minHeight: 0, dailyCap: 60, ...(o.link || {}) };
    const s = O.startLink(this.board, { name: "Main", parts: this.link.parts, minHeight: this.link.minHeight }); this.on = new Studio(s.data); this.state = s.state; this.rev = 1; this.x = { ...X.EMPTY_STATE }; this.log = []; this.waiting = null;
    const w = this, copy = (v) => JSON.parse(JSON.stringify(v));
    this.env = { O, X, doc: "main", boardName: (d) => d + ".kicad_pcb", now: () => new Date(clock += 1000),
      board: async () => { if (w.beforeBoard) w.beforeBoard(); return { items: X.idxItems(w.board, { heights: w.heights }), notes: [], late: w.late }; }, exchange: async () => copy(w.x), keep: async (f) => { const n = f(copy(w.x)); if (n) w.x = X.exchangeState({ junction: { mcad_exchange: copy(n) } }); },
      load: async () => ({ state: copy(w.state), rev: w.rev, link: { ...w.link } }), save: async (s, rev, waiting) => { if (rev !== w.rev) throw Object.assign(new Error("Another sync of this board finished first. Sync again."), { code: "stale" }); w.state = copy(s); w.waiting = waiting; w.log.push("save"); return ++w.rev; },
      read: async () => { w.log.push("read"); if (w.onRead) w.onRead(); return { read: w.answer ? w.answer(w.on.read()) : w.on.read(), calls: 1 }; }, write: async (text) => { w.log.push("write"); if (w.onWrite) w.onWrite(text); w.on.text = text; w.on.writes++; return { calls: 1 }; } };
  }
  items() { return X.idxItems(this.board); }
  item(name) { return this.items().find((i) => i.name === name); }
  apply(ps) { const r = X.applyProposals(this.board, ps); for (const c of r.changes) K.applyChange(this.board, c, IU); return r; }
  put(name, to) { const was = this.item(name); const r = this.apply([{ id: "x", applicable: true, kind: to ? "changed" : "removed", itemKind: was.kind, name, text: "", refs: {}, was, item: to ? { ...was, ...to } : null }]); assert.equal(r.skipped.length, 0); }
  sync(o) { return S.syncLink(this.env, o); }
  /** Answer the review as the assistant's tool and the window do: { name: true | "reason" }; what is not named is turned down. */
  async answer2(take = {}) {
    const box = this.x.inbox; assert.ok(box && box.from === "Onshape", "a review waits"); await S.claimReview(this.env, box.date);
    const ps = X.proposalsFor(this.board, X.readIdx(box.idx)), yes = (p) => take === true || take[p.name] === true, r = this.apply(ps.filter(yes)), failed = new Set(r.skipped.map((q) => q.p.id));
    this.x = X.exchangeState({ junction: { mcad_exchange: X.afterProposal(this.board, this.x, ps.map((p) => ({ p, accepted: yes(p) && !failed.has(p.id), comment: yes(p) ? undefined : typeof take[p.name] === "string" ? take[p.name] : "Rejected in ECAD" }))) } });
    return ps;
  }
  /** Sync, answer, sync: the whole way of a change. */
  async settle(take) { const a = await this.sync(); assert.equal(a.waiting, "review", a.text); await this.answer2(take); return this.sync(); }
  /** Where Onshape and the board differ (nothing: every part, hole, outline and keep-out is where the board has it). */
  diff() {
    const m = this.on.model(), [ox, oy] = this.state.origin, out = [], P = (x, y) => [x - ox, oy - y], items = O.sentItems(this.items(), this.link), of = (k) => items.filter((i) => i.kind === k), num = (v) => +v.toFixed(3);
    for (const i of of("component")) { const p = m.parts.find((q) => q.key === i.key), [x, y] = P(i.x, i.y); if (!p) { out.push(`${i.name} is not there`); continue; } if (!near(p.F.o[0], x, 0.006) || !near(p.F.o[1], y, 0.006) || !near((((p.F.a - i.rot) % 360) + 540) % 360 - 180, 0, 0.02) || (p.F.m > 0) !== (i.side === "top")) out.push(`${i.name} is at ${num(p.F.o[0])}, ${num(p.F.o[1])}, ${num(p.F.a)}, ${p.F.m > 0 ? "top" : "bottom"} there and at ${num(x)}, ${num(y)}, ${i.rot}, ${i.side} here`); }
    for (const p of m.parts) if (!of("component").some((i) => i.key === p.key)) out.push(`${p.name} is only there`);
    const holes = m.inner.filter((i) => i.c), want = of("hole").map((i) => [...P(i.x, i.y), i.d / 2]); for (const h of want) { const n = holes.filter((q) => near(q.c[0], h[0], 0.006) && near(q.c[1], h[1], 0.006) && near(q.c[2], h[2], 0.006)).length; if (n !== 1) out.push(`the hole at ${h.map(num)} is ${n} times there`); } if (holes.length !== want.length) out.push(`${holes.length} holes there, ${want.length} here`);
    const shape = (p) => ({ key: "", kind: "cutout", name: "", poly: p.map(([x, y]) => [x + ox, oy - y]) }), has = (i, l) => l.some((p) => O.sameItem(shape(p), { ...i, kind: "cutout" }));
    if (!has(of("board")[0], [m.outline])) out.push("the outline differs"); const cuts = m.inner.filter((i) => i.p).map((i) => i.p); if (cuts.length !== of("cutout").length || !of("cutout").every((c) => has(c, cuts))) out.push("the cutouts differ");
    if (m.keepouts.length !== of("keepout").length || !of("keepout").every((c) => has(c, m.keepouts.map((k) => k.p)))) out.push(`keep-outs: ${m.keepouts.map((k) => k.name)} there, ${of("keepout").map((k) => k.name)} here`);
    return out;
  }
  same(what) { assert.deepEqual(this.diff(), [], what); }
  notes() { return JSON.parse(this.on.text).notes; }
}
/** A sync that finds nothing to do any more: one call, nothing sent, nothing asked. */
async function calm(w, what = "") { const r = await w.sync(); assert.deepEqual([r.calls, r.sent, r.waiting], [1, 0, null], `${what} ${r.text}`); return r; }

test("board and link: units are millimetres, Y up, the lower left corner is 0, 0; nothing changed is one call", async () => {
  const w = new World(), d = JSON.parse(w.on.text); assert.deepEqual([d.format, d.seq, d.board, d.origin, d.pcb.t], ["junction-board/1", 1, "Main", [100, 90], 1.6]);
  assert.deepEqual(d.parts.map((p) => [p.name, p.x, p.y, p.rot, p.side, p.h]), [["U1", 10, 20, 90, "top", 2], ["J1", 25, 6, 30, "top", 2], ["C1", 20, 20, -40, "bottom", 2]]); assert.deepEqual(d.holes.map((h) => [h.x, h.y, h.d]), [[4, 26, 3.2]]); assert.deepEqual(d.keepouts.map((k) => [k.kind, k.z0, k.z1]), [["component", -25, 26.6]]);
  w.same(); const r = await calm(w); assert.ok(r.in_step); assert.equal(r.text, "Onshape and the board are the same.");
});
test("the board changes: it is sent once, read once more, and everything is where the board has it", async () => {
  const w = new World(); w.put("U1", { x: 113, y: 72.5, rot: 45 }); w.put("C1", { x: 121, side: "top", rot: 10 }); w.put("H1", { x: 105 }); w.put("Antenna", null);
  const r = await w.sync(); assert.deepEqual([r.sent, r.calls, r.in_step, w.on.writes], [4, 3, true, 1]); assert.match(r.text, /^Sent to Onshape: U1, C1, hole H1 and keep-out Antenna\./); w.same(); await calm(w);
});
for (const [name, edit] of [["moved and turned about itself", (w) => w.on.move("U1", 3, -2, 35)], ["turned about an axis in space", (w) => w.on.turnAbout("U1", 5, 5, 20)], ["moved along its own edges", (w) => w.on.hung("U1", 2, 1, 15)], ["flipped", (w) => w.on.move("U1", 1, 0, 0, true)], ["(on the bottom) moved and turned", (w) => w.on.move("C1", 3, -2, 35), "C1"], ["(on the bottom) moved along its own edges", (w) => w.on.hung("C1", 1, 0.5, 90), "C1"]].map((c) => [c[0], [c[1], c[2] || "U1"]])) {
  test(`a part ${name} in Onshape: taken, then moved again here, then the feature is deleted`, async () => {
    const [fn, ref] = edit, w = new World(), was = w.item(ref), undo = fn(w), a = await w.sync(); assert.deepEqual([a.waiting, a.calls, a.sent, a.proposals.length], ["review", 1, 0, 1]); assert.match(a.text, new RegExp(`1 change made in Onshape waits for review: ${ref} was `)); assert.equal(w.item(ref).x, was.x, "nothing moves before that");
    const again = await w.sync(); assert.deepEqual([again.calls, again.waiting, again.proposals], [1, "review", a.proposals], "waiting, it is not asked a second time");
    await w.answer2(true); assert.notDeepEqual([w.item(ref).x, w.item(ref).rot, w.item(ref).side], [was.x, was.rot, was.side]); w.same("taken"); await calm(w, "taken"); w.same("not moved twice"); await calm(w);
    w.put(ref, { x: 112, y: 76, rot: -70 }); const b = await w.sync(); assert.ok(b.calls <= 5 && b.waiting === null, b.text); w.same("follows the board"); await calm(w, "followed");
    w.put(ref, { x: 116, y: 80, rot: 10, side: was.side === "top" ? "bottom" : "top" }); const c = await w.sync(); assert.equal(c.waiting, null, c.text); assert.ok(c.calls <= 5); w.same("on the other side too"); await calm(w);
    undo(); const d = await w.sync(); assert.equal(d.waiting, null, "a deleted feature is no question"); w.same("the board's place stays"); await calm(w, "without the feature");
  });
}
test("a part held at a place in Onshape cannot follow the board: said there and here, never asked again", async () => {
  const w = new World(); w.on.hold("U1", 12, 12, 0); await w.settle(true); w.same(); w.put("U1", { x: 130, y: 70 }); const r = await w.sync(); assert.ok(r.calls <= 5); assert.equal(r.waiting, null, r.text); assert.match(r.text, /U1 does not follow the board/); assert.match(w.notes().join(), /U1 is held at its place by a feature here/); const again = await w.sync(); assert.deepEqual([again.calls, again.waiting, again.sent], [1, null, 0]);
});
test("a part move turned down: the part goes back in Onshape with the reason, and is not asked again until it is another move", async () => {
  const w = new World(); const undo = w.on.move("C1", 0, 3, 0); await w.sync(); await w.answer2({ C1: "The battery is there" }); assert.equal(w.item("C1").y, 70); const r = await w.sync(); assert.match(r.text, /Turned down, and said so in Onshape: C1 was moved 3 mm up/); w.same("back where the board has it");
  assert.deepEqual(w.notes(), ["Turned down in Junction: C1 was moved 3 mm up. Reason: The battery is there."]); await calm(w); w.on.move("C1", 1.5, 0); const b = await w.sync(); assert.equal(b.waiting, "review"); assert.match(b.text, /C1 was moved 1.5 mm right/); await w.answer2(true); await w.sync(); w.same(); await calm(w); undo(); const c = await w.sync(); assert.equal(c.waiting, "review", "the first move deleted later moves the part again"); await w.answer2({}); await w.sync(); w.same("the board stays"); await calm(w); });
test("a hole drilled in Onshape: taken once; moved here it is sent as the board's own, and the note says what to delete", async () => {
  const w = new World(), n = w.items().filter((i) => i.kind === "hole").length, undo = w.on.drill(30, 25, 2.5); const a = await w.sync(); assert.match(a.text, /A new 2.5 mm hole at \(130, 65\)/); await w.answer2(true); assert.equal(w.items().filter((i) => i.kind === "hole").length, n + 1); await calm(w, "taken"); w.same("one hole, not two");
  const h = w.items().find((i) => i.kind === "hole" && near(i.x, 130)); K.applyChange(w.board, X.applyProposals(w.board, [{ id: "x", applicable: true, kind: "changed", itemKind: "hole", was: h, item: { ...h, x: 133, y: 66 }, name: "", text: "", refs: {} }]).changes[0], IU);
  const b = await w.sync(); assert.equal(b.waiting, null, b.text); assert.equal(b.sent, 1); assert.match(w.notes().join(), /The 2.5 mm hole at \(30, 25\) was changed in Junction. Delete the feature that makes it here/); await calm(w, "no endless question"); assert.deepEqual(w.diff(), ["3 holes there, 2 here"]); undo(); await w.sync(); w.same("deleted there"); assert.deepEqual(w.notes(), []); await calm(w);
});
test("a hole drilled in Onshape and turned down, or deleted here after it was taken: not asked again, told there", async () => {
  const w = new World(), undo = w.on.drill(30, 25, 2.5); await w.sync(); await w.answer2({}); await w.sync(); assert.match(w.notes().join(), /^Turned down in Junction: a new 2.5 mm hole at \(30, 25\)\.$/); await calm(w); undo(); await w.sync(); assert.deepEqual(w.notes(), []); w.same();
  w.on.drill(20, 25, 2); await w.settle(true); const h = w.items().find((i) => i.kind === "hole" && near(i.x, 120)); w.apply([{ id: "x", applicable: true, kind: "removed", itemKind: "hole", was: h, item: null, name: "", text: "", refs: {} }]); const r = await w.sync(); assert.equal(r.waiting, null, r.text); assert.match(w.notes().join(), /was removed in Junction. Delete the feature/); await calm(w);
});
test("a hole of the board moved or filled in Onshape", async () => {
  const w = new World(); w.on.fill("fp-H1#0"); w.on.drill(6, 26, 3.2); const a = await w.sync(); assert.equal(a.proposals.length, 1, a.text); assert.match(a.text, /Hole H1 was moved 2 mm right/); await w.answer2(true); assert.equal(w.item("H1").x, 106); await calm(w); w.same();
  const v = new World(); v.on.fill("fp-H1#0"); const b = await v.settle(true); assert.equal(v.item("H1"), undefined); assert.equal(b.waiting, null, b.text); v.same(); await calm(v);
});
test("the outline cut in Onshape: taken, turned down, and next to a change made here", async () => {
  const cut = (w) => w.on.cut(1, 1, 70); let w = new World(); cut(w); let a = await w.sync(); assert.match(a.text, /The outline was cut near \(145, 65\)/); await w.answer2(true); assert.equal(w.items()[0].poly.length, 5); await calm(w, "taken"); w.same("cut once"); w.put("Board", { poly: w.items()[0].poly.map(([x, y]) => [x, y === 90 ? 94 : y]) }); await w.sync(); w.same("the board goes on"); await calm(w);
  w = new World(); const undo = cut(w); await w.sync(); await w.answer2({ Board: "The label goes there" }); await w.sync(); assert.equal(w.items()[0].poly.length, 4); assert.match(w.notes().join(), /Turned down in Junction: the outline was cut near \(45, 25\).*Reason: The label goes there\./); await calm(w); undo(); await w.sync(); w.same(); assert.deepEqual(w.notes(), []); await calm(w);
  w = new World(); cut(w); w.put("Board", { poly: [[97, 60], [150, 60], [150, 90], [97, 90]] }); a = await w.sync(); assert.equal(a.waiting, "review"); await w.answer2(true); const P = w.items()[0].poly; assert.equal(P.length, 5); assert.equal(Math.min(...P.map((p) => p[0])), 97, "both changes are on the board"); await w.sync(); w.same("both"); await calm(w);
  w = new World(); cut(w); w.put("Board", { poly: [[100, 60], [148, 60], [148, 90], [100, 90]] }); a = await w.sync(); assert.equal(a.waiting, "review"); assert.match(X.proposalsFor(w.board, X.readIdx(w.x.inbox.idx))[0].text, /both sides changed it in the same place/); await w.answer2({}); await w.sync(); await calm(w);
});
test("a keep-out made in Onshape is taken once and not sent back; an opening too", async () => {
  const w = new World(); w.on.keepout("Fk1", "Boss", [[30, 10], [36, 10], [36, 16], [30, 16]]); w.on.opening([[6, 4], [12, 4], [12, 8], [6, 8]]); const a = await w.sync(); assert.equal(a.proposals.length, 2, a.text); await w.answer2(true); assert.equal(w.items().filter((i) => i.kind === "keepout").length, 2); assert.equal(w.items().filter((i) => i.kind === "cutout").length, 2); await calm(w, "taken"); w.same(); await calm(w);
  w.put("U1", { x: 111 }); await w.sync(); w.same("still not sent back"); await calm(w);
});
test("a keep-out put below the board in Onshape is one below the board here too; what it keeps out can change as well", async () => {
  const w = new World(), band = (k) => [k.z0, k.z1, k.keepout].join(), was = w.item("Antenna"); w.on.add((m) => { const k = m.keepouts[0]; delete k.same; k.z = [-25, 0]; });
  await w.settle(true); const now = w.item("Antenna"); assert.equal(band(now), `-26.6,-1.6,${was.keepout}`); assert.deepEqual(now.poly, was.poly); assert.equal((await w.sync()).waiting, null);
  w.put("Antenna", { z0: 0, z1: 25, keepout: "via" }); assert.equal(band(w.item("Antenna")), "0,25,via"); w.put("Antenna", { keepout: "other" }); assert.equal(band(w.item("Antenna")), "0,25,via", "a CAD tool that does not say what is kept out changes nothing of that");
});
test("a new baseline for an add-in leaves what waits from Onshape, and the answer to it, alone", async () => {
  const w = new World(), baseline = () => { w.x = X.exchangeState({ junction: { mcad_exchange: X.baselineExport(w.board, w.x).state } }); }; w.on.move("U1", 3, 0); assert.equal((await w.sync()).waiting, "review");
  baseline(); assert.equal(w.x.inbox.from, "Onshape"); await w.answer2({ U1: "it blocks the screw" }); baseline(); const r = await w.sync(); assert.equal(r.waiting, null, r.text); w.same(); assert.match(w.notes().join(), /it blocks the screw/); assert.equal(w.x.baseline.items.length, w.items().length);
});
test("a part deleted in Onshape stays on the board, is said, and does not come back by itself", async () => {
  const w = new World(), undo = w.on.drop("C1"), r = await w.sync(); assert.deepEqual([r.calls, r.sent, r.waiting], [1, 0, null]); assert.match(r.text, /C1 was deleted in Onshape. The board keeps it/); w.put("C1", { x: 122 }); await w.sync(); assert.deepEqual(w.diff(), ["C1 is not there"]); undo(); await w.sync(); w.same();
});
test("what does not stand on the board (a test point, a solder jumper) is not sent, whatever the options say", () => {
  const items = [["TP1", 0], ["U1", 1.5], ["R1", 0.4], ["X1", undefined]].map(([name, height]) => ({ key: name, kind: "component", name, x: 0, y: 0, rot: 0, side: "top", height, poly: [[-1, -1], [1, -1], [1, 1], [-1, 1]] })), sent = (o) => O.sentItems(items, o).map((i) => i.name).join();
  assert.equal(sent(), "U1,R1,X1"); assert.equal(sent({ parts: "tall", minHeight: 0 }), "U1,R1"); assert.equal(sent({ parts: "tall", minHeight: 1 }), "U1"); assert.equal(sent({ parts: "none" }), "");
});
test("a part's real height goes out once its 3D model is read, and stays when the model cannot be read the next time", () => {
  const edge = { key: "BOARD", kind: "board", name: "Board", thickness: 1.6, poly: [[100, 60], [150, 60], [150, 90], [100, 90]] }, part = (height, more) => ({ key: "p", kind: "component", name: "J1", pkg: "Connector:USB", x: 110, y: 70, rot: 0, side: "top", height, poly: [[-2, -2], [2, -2], [2, 2], [-2, 2]], ...more });
  const guess = part(3.5, { heightGuess: true }), real = part(4.1, { heightFrom: "model" }), go = (s, it) => O.plan(s, null, [edge, it], { now: new Date(clock) }), first = stateOf([edge, guess], [100, 90]), p = go(first, real), then = { ...first, base: p.base };
  assert.ok(p.send); assert.equal(p.base.find((i) => i.key === "p").height, 4.1); assert.equal(go(first, guess).send, false); assert.equal(go(then, real).send, false); assert.equal(go(then, guess).send, false);
  assert.ok(go(then, { ...guess, pkg: "Connector:Other" }).send, "another package on the board: the estimate is all that is known"); assert.ok(go(then, part(5)).send, "a height somebody typed counts");
});
test("linked before a 3D model was read: the link says so, the window calls the height one to come and no change, and a sync brings it", async () => {
  const given = '(property "Height" "2" (at 0 0) (layer "F.Fab") (hide yes) (uuid "h-U1") (effects (font (size 1 1))))', text = BOARD().replace(given, '(model "${KICAD9_3DMODEL_DIR}/Package_SO.3dshapes/SOIC-8.step" (offset (xyz 0 0 0)) (scale (xyz 1 1 1)) (rotate (xyz 0 0 0)))'); assert.notEqual(text, BOARD());
  const w = new World({ text }), heights = new Map([["fp-U1", 1.75]]), rough = (b, o) => O.startLink(b, { name: "Main", ...o }).rough, todo = () => { const d = O.unsent(w.board, w.state, { ...w.link, heights }); return [d.changed.map((c) => `${c.now.name} ${c.what}`), d.added.length + d.removed.length, d.measured.map((i) => i.name)]; };
  assert.deepEqual([rough(w.board), rough(w.board, { heights }), rough(new World().board)], [true, false, false]); assert.deepEqual(todo(), [[], 0, ["U1"]]);
  w.put("U1", { x: 112 }); assert.deepEqual(todo(), [["U1 moved from (110, 70) to (112, 70) mm"], 0, []], "moved as well: a change like any other"); w.put("U1", { x: 110 });
  w.late = true; const none = await w.sync(); assert.deepEqual([none.sent, none.rough], [0, true], "still being read: once more later"); w.heights = heights; const r = await w.sync(); assert.deepEqual([r.sent, r.rough], [1, true]); assert.equal(JSON.parse(w.on.text).parts.find((p) => p.name === "U1").h, 1.75);
  w.late = false; const last = await calm(w); assert.ok(!("rough" in last)); assert.deepEqual(todo(), [[], 0, []]);
});
test("parts left out by the link's options are not parts deleted in Onshape", async () => {
  const w = new World({ link: { parts: "tall", minHeight: 2.5 } }); assert.deepEqual(JSON.parse(w.on.text).parts, []); await calm(w); w.put("U1", { x: 111 }); await calm(w, "a small part moved is nothing for Onshape"); w.link.parts = "all"; const r = await w.sync(); assert.equal(r.sent, 3); w.same(); w.on.move("U1", 1, 1); w.link.parts = "none"; const n = await w.sync(); assert.equal(n.waiting, null, n.text); assert.deepEqual(w.on.model().parts, []); await calm(w); });
test("no outline: a link needs one, and later the last one is kept until it is closed again", async () => {
  assert.throws(() => O.startLink(K.parseDoc(BOARD(" ").replace(/\(gr_rect[^\n]*/, ""), "kicad_pcb"), { name: "x" }), /no closed outline yet/); const w = new World(), edge = w.board.items.get("edge"); w.board.items.delete("edge"); w.put("U1", { x: 111 });   // the cutout is the largest shape now const r = await w.sync(); assert.match(r.text, /no closed outline now/); assert.equal(r.in_step, false); assert.equal(w.on.model().outline.length, 4); assert.equal(w.on.model().inner.filter((i) => i.p).length, 1, "the cutout stays with it"); const cut = w.board.items.get("cut"); w.board.items.delete("cut"); await w.sync(); assert.equal(w.on.model().inner.filter((i) => i.p).length, 1); w.board.items.set("cut", cut); w.board.items.set("edge", edge); await w.sync(); w.same(); await calm(w);
});
test("a turn of 179.99999 degrees is half a turn; 0.004 mm and 0.008 degrees are nothing", async () => {
  const w = new World(); w.on.turnAbout("J1", 25, 6, 179.99999); const a = await w.sync(); assert.equal(a.waiting, "review"); await w.answer2(true); assert.deepEqual([w.item("J1").rot, w.item("J1").x, w.item("J1").y], [-150, 125, 84]); await calm(w); w.on.move("J1", 0.004, -0.003, 0.008); await calm(w, "noise"); w.on.fill("fp-H1#0"); w.on.drill(4.003, 26, 3.204); await calm(w, "a hole");
});
test("a part tilted or off the board, a board moved alone: said, told in Onshape, the board stays", async () => {
  const w = new World(); const undo = w.on.lift("J1", 1); const r = await w.sync(); assert.equal(r.waiting, null); assert.match(r.text, /J1 is 1 mm off the board in Onshape/); assert.match(w.notes().join(), /J1 is 1 mm off the board here/); w.put("J1", { x: 127 }); await w.sync(); undo(); await w.sync(); w.same("it followed all the time"); assert.deepEqual(w.notes(), []);
});
test("everything moved together in Onshape, a quarter turn: nothing to ask, and the board goes on being sent", async () => {
  const w = new World(); w.on.everything(60, 5, 90); await calm(w); w.put("U1", { x: 115, rot: 0 }); const r = await w.sync(); assert.equal(r.waiting, null, r.text); assert.equal(r.sent, 1); const m = w.on.model(), p = m.parts.find((q) => q.name === "U1"), back = at({ o: [-5, 60], a: -90, m: 1 }, p.F.o); assert.ok(near(back[0], 15) && near(back[1], 20), `${back}`); await calm(w);
  w.on.move("U1", 0, 4); const c = await w.sync(); assert.match(c.text, /U1 was moved 4 mm right/, "a move is told as seen on the board"); await w.answer2(true); await calm(w);
});

test("two people answer the same review: the first counts, nothing moves twice", async () => {
  const w = new World(); w.on.move("U1", 2, 0); await w.sync(); const date = w.x.inbox.date; await S.claimReview(w.env, date); await assert.rejects(S.claimReview(w.env, date), /Somebody else has just answered/); assert.equal(w.item("U1").x, 110);
  clock += 120000; await w.answer2(true); assert.equal(w.item("U1").x, 112, "one who went away does not hold it for ever"); await assert.rejects(S.claimReview(w.env, date), /Somebody else/); await calm(w); w.same();
});
test("a sync cut short anywhere is finished by the next one", async () => {
  const w = new World(); w.put("U1", { x: 113 }); w.onWrite = () => { throw new Error("The connection was lost."); }; await assert.rejects(w.sync(), /connection was lost/); assert.ok(w.state.sending); w.onWrite = null; let r = await w.sync(); assert.equal(r.sent, 1); assert.equal(r.calls, 3); w.same("it had not arrived"); await calm(w);
  w.put("U1", { x: 114 }); w.onWrite = (t) => { w.on.text = t; throw new Error("The connection was lost."); }; await assert.rejects(w.sync(), /connection was lost/); w.onWrite = null; r = await calm(w, "it had arrived"); w.same(); assert.equal(w.state.sending, null);
  w.put("U1", { x: 115 }); w.state.sending = { seq: w.state.seq + 1, base: w.state.base, notes: [], at: new Date(clock).toISOString() }; await assert.rejects(w.sync(), /being synced right now/); clock += 100000; await w.sync(); w.same();
});
test("two syncs at once: one goes on from what the other did", async () => {
  const w = new World(); w.put("U1", { x: 113 }); let once = true; w.onRead = () => { if (once) { once = false; w.rev++; } }; const r = await w.sync(); assert.equal(r.sent, 1); assert.equal(w.on.writes, 1, "sent once"); w.same(); await calm(w);
});
test("the board is edited while Onshape answers: what goes out is the board as it is then", async () => {
  const w = new World(); w.put("U1", { x: 113 }); let n = 0; w.beforeBoard = () => { if (++n === 2) w.put("U1", { x: 119 }); }; await w.sync(); w.beforeBoard = null; w.same(); assert.equal(w.on.writes, 1); await calm(w);
});
test("another tool's proposal, or one for another board of the project, is never replaced", async () => {
  for (const [inbox, who] of [[{ file: "f.idx", date: "2026-12-01T00:00:00.000Z", from: "Fusion 360", changes: 1, idx: "<x/>" }, /Fusion 360/], [{ file: "f.idx", date: "2026-12-01T00:00:00.000Z", from: "Onshape", doc: "side", changes: 1, idx: "<x/>" }, /side\.kicad_pcb/]]) {
    const w = new World(); w.x = { ...w.x, baseline: { date: "d", sequence: 3, items: [] }, sequence: 3, inbox }; w.on.move("U1", 2, 0); const r = await w.sync(); assert.equal(r.waiting, "review"); assert.match(r.text, who); assert.deepEqual(w.x.inbox, inbox); w.x = { ...w.x, inbox: null }; await w.sync(); assert.equal(w.x.inbox.from, "Onshape"); await w.answer2(true); assert.deepEqual([w.x.baseline.sequence, w.x.sequence, w.x.baseline.items.length], [3, 3, 0], "the add-ins' baseline is not touched"); await calm(w);
  }
});
test("a project without a project file: the board still goes out, and what cannot be reviewed is said", async () => {
  const w = new World(); w.env.keep = null; const undo = w.on.move("U1", 3, 0); w.put("J1", { x: 126 }); const r = await w.sync();
  assert.equal(r.sent, 1, r.text); assert.equal(r.waiting, null); assert.match(r.text, /1 change made in Onshape cannot be reviewed here: U1 was moved 3 mm right\. The project has no \.kicad_pro file to keep it in/); assert.deepEqual(w.diff().map((d) => d.slice(0, 2)), ["U1"]); undo(); await w.sync(); w.same();
});
test("the change is taken back in Onshape before anybody answered: the review goes away", async () => {
  const w = new World(), undo = w.on.move("U1", 2, 0); await w.sync(); undo(); await calm(w); assert.ok(!w.x.inbox); w.same();
});
test("the board does the same as the change that waits: nothing is left to ask", async () => {
  const w = new World(); w.on.move("U1", 2, 0); await w.sync(); w.put("U1", { x: 112 }); await calm(w); assert.ok(!w.x.inbox); w.same();
});
test("an accepted review undone here: its changes wait again, and can be turned down then", async () => {
  const w = new World(); w.on.move("U1", 2, 0); await w.sync(); const x0 = w.x; await w.answer2(true); await calm(w); w.put("U1", { x: 110 }); w.x = { ...x0 }; const r = await w.sync(); assert.equal(r.waiting, "review", r.text); assert.equal(r.sent, 0); await w.answer2({ U1: "No" }); await w.sync(); w.same(); await calm(w);
});
test("look only, and send only", async () => {
  const w = new World(); w.on.move("U1", 2, 0); w.put("J1", { x: 127 }); const a = await w.sync({ send: false }); assert.deepEqual([a.sent, a.waiting, w.on.writes, a.in_step], [0, "review", 0, false]); assert.match(a.text, /Not in Onshape yet: J1\./); const b = await w.sync({ check: false }); assert.deepEqual([b.sent, b.calls, b.waiting], [1, 2, "review"]); const c = await w.sync({ check: false }); assert.deepEqual([c.sent, c.calls], [0, 0], "nothing to send is no call at all"); await w.answer2(true); await calm(w); w.same();
});
test("the board feature is missing or fails in Onshape: said, nothing is taken for deleted", async () => {
  const w = new World(); w.answer = (r) => ({ ...r, status: "missing", seq: 0, parts: [], pcb: { n: 0, z: [0, 0], top: [], bottom: [], sides: [] }, keepouts: [] }); let r = await w.sync(); assert.match(r.text, /gone from its Part Studio/); assert.equal(r.in_step, false); assert.ok(!w.x.inbox); assert.equal(w.on.writes, 0);
  w.answer = (q) => ({ ...q, status: "error", problems: [{ k: "", t: "The outline crosses itself" }], parts: [], keepouts: [] }); r = await w.sync(); assert.match(r.text, /fails in Onshape: The outline crosses itself\./); assert.ok(!w.x.inbox); w.put("U1", { x: 112 }); r = await w.sync(); assert.equal(w.on.writes, 1, "a changed board may repair it"); w.answer = null; await calm(w); w.same();
});
test("Onshape shows older data (a version was restored there): the board goes out again before anything is taken", async () => {
  const w = new World(), old = w.on.text; w.put("U1", { x: 113 }); await w.sync(); w.on.text = old; const r = await w.sync(); assert.equal(r.waiting, null, r.text); assert.equal(w.on.writes, 2); assert.match(r.text, /sent to Onshape again/); w.same(); await calm(w);
});
test("sides are known by their number: data written by another version of this code goes out again first", async () => {
  const w = new World(); w.state.writer = 0; const r = await w.sync(); assert.equal(w.on.writes, 1, r.text); w.same(); await calm(w);
});
test("status asks Onshape nothing and says what waits and what is to be sent", async () => {
  const w = new World(); w.on.move("U1", 2, 0); await w.sync(); w.put("J1", { x: 127 }); const n = w.on.reads, r = await S.linkStatus(w.env); assert.equal(w.on.reads, n); assert.equal(r.to_send, 1); assert.equal(r.waiting, "review"); assert.match(r.text, /Not in Onshape yet: J1\. 1 change made in Onshape waits for review/);
  const d = O.unsent(w.board, w.state, w.link); assert.deepEqual([d.changed.map((c) => c.now.name), d.added.length, d.removed.length], [["J1"], 0, 0]);
});
test("reading the same data twice, and a hundred different syncs, never drift", async () => {
  const w = new World(); w.on.move("U1", 1.2345, -0.7654, 12.34); w.on.hung("C1", 0.333, 0.111, -7.77); await w.settle(true); for (let i = 0; i < 100; i++) { if (i % 3) w.put(i % 2 ? "U1" : "C1", { x: 110 + (i % 7) * 1.111, y: 65 + (i % 5) * 1.237, rot: (i * 37.77) % 180 }); const r = await w.sync(); assert.equal(r.waiting, null, `${i}: ${r.text}`); w.same(`round ${i}`); } await calm(w);
});

(async () => { for (const [name, fn] of queue) { try { await fn(); passed++; console.log("  ok   " + name); } catch (e) { failed++; console.log("  FAIL " + name + "\n       " + (e.stack || String(e)).split("\n").slice(0, 14).join("\n       ")); } }
  console.log(`\n${passed} passed, ${failed} failed`); process.exit(failed ? 1 : 0); })();
