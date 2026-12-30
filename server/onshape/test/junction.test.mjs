// junction.test.mjs: Junction's Onshape features and the read-back, run without Onshape (see fs/).
//   node --test server/onshape/test/junction.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { fixtures, sameRead } from "./compare-read.mjs";
import { studioFor, readback, missing, edit, source } from "./fs-run.mjs";
import { STD, get, map, str, show } from "./fs/run.mjs";
import { parse } from "./fs/parse.mjs";
import { FsArr, FsMap, entries } from "./fs/values.mjs";

const why = await missing(), all = fixtures(), copy = (o) => structuredClone(o), plain = () => copy(all.find((f) => f.name === "plain").data);
const it = (name, f) => test(name, { skip: why || false }, f);
const readOf = (ps) => { const g = ps.evaluate(readback()); assert.ok(g.result, JSON.stringify(g.notices)); return JSON.parse(g.result); };
const [U1, J1, C1, L1] = plain().parts.map((p) => p.key);

for (const f of all) it(`example ${f.name}: ${f.about}`, async () => { assert.deepEqual(sameRead(f.read, readOf(await studioFor(f)), f), []); });

// ---------------------------------------------------------------- what an enclosure hangs on
/** Where the faces of an item come from: what a reference of another feature holds on to. */
const history = (ps, key) => ps.byKey(key).flatMap((b) => [b.hist, ...b.faces.map((f) => `${show(f.attrs.get("junctionFace"))} ${f.hist}`)]).sort();
const holeWall = (ps, key) => ps.byKey("BOARD")[0].faces.map((f) => f.hist).filter((h) => h.includes(key)).sort();
it("references survive: other items added, removed and moved change no identity", async () => {
  const was = await studioFor({ data: plain() }), d = plain(), square = [[-1, -1], [1, -1], [1, 1], [-1, 1]];
  d.parts.unshift({ key: "new-1", name: "R1", x: 5, y: 10, rot: 0, side: "top", h: 1, edge: square }); d.parts = d.parts.filter((p) => p.key !== J1); d.parts.push({ key: "new-2", name: "R2", x: 20, y: 15, rot: 0, side: "top", h: 1, edge: square });
  const c1 = d.parts.find((p) => p.key === C1); Object.assign(c1, { x: 12, y: 8, rot: 33, h: 1.1 }); d.parts.reverse();
  d.holes.unshift({ key: "h0#1", name: "H0", x: 20, y: 3, d: 2, plated: false }); d.holes = d.holes.filter((h) => h.key !== "h2#1"); d.cutouts.unshift({ key: "CUTOUT_9", edge: [[7, 5], [7, 7], [5, 7], [5, 5]] }); d.keepouts.unshift({ key: "k0", name: "New", kind: "via", z0: 1.6, z1: 5, edge: [[4, 0], [4, 4], [0, 4], [0, 0]] }); d.seq = 13;
  const now = await studioFor({ data: d }), numbered = (l) => l.filter((h) => !h.startsWith("undefined"));
  for (const key of [U1, C1, L1, d.keepouts[1].key]) assert.deepEqual(history(now, key), history(was, key), key);
  assert.deepEqual(numbered(history(now, "BOARD")), numbered(history(was, "BOARD")));
  for (const key of ["h1-1", "h3-1", "CUTOUT_1"]) { assert.ok(holeWall(was, key).length); assert.deepEqual(holeWall(now, key), holeWall(was, key), key); }
  const points = (ps) => ps.bodies((b) => b.type === "MATE_CONNECTOR").map((b) => b.hist); for (const h of ["origin", "h1-1", "h3-1"]) assert.ok(points(now).some((x) => x.endsWith(h)) && points(was).some((x) => x.endsWith(h)));
});
it("references survive: a changed outline renames no side that is still there", async () => {
  const was = await studioFor({ data: plain() }), sides = (ps) => ps.byKey("BOARD")[0].faces.filter((f) => f.attrs.get("junctionFace") !== undefined).map((f) => { const n = ps.kernel.surface(f).at(0, 0).n; return [f.hist, ps.kernel.surface(f).type === "PLANE" ? n.map((v) => Math.round(v * 1000) / 1000 + 0).join() : "round"]; });
  const old = new Map(sides(was)), same = (now, lost = []) => { const m = new Map(sides(now)); for (const [h, n] of old) { if (lost.includes(n)) continue; assert.equal(m.get(h), n, h); } };
  const cut = plain(); cut.pcb.edge = [[34, 0], [40, 6], [40, 30], [3, 30], [0, 27, 0.8787, 29.1213], [0, 0]]; same(await studioFor({ data: cut }));           // a corner cut off
  const notch = plain(); notch.pcb.edge = [[40, 0], [40, 10], [36, 10], [36, 16], [40, 16], [40, 30], [3, 30], [0, 27, 0.8787, 29.1213], [0, 0]]; same(await studioFor({ data: notch }));   // a notch in a side
  const longer = plain(); longer.pcb.edge = [[55, 0], [55, 30], [3, 30], [0, 27, 0.8787, 29.1213], [0, 0]]; same(await studioFor({ data: longer }));         // a longer board
  const turned = plain(); turned.pcb.edge = [...turned.pcb.edge.slice(2), ...turned.pcb.edge.slice(0, 2)]; same(await studioFor({ data: turned }));           // the loop starts elsewhere
  const square = plain(); square.pcb.edge = [[40, 0], [40, 30], [0, 30], [0, 0]]; same(await studioFor({ data: square }), ["round"]);                       // a round corner gone
});

// ---------------------------------------------------------------- big boards
it("500 parts, 60 holes: two operations a part, one boolean", async () => {
  const d = plain(); d.parts = Array.from({ length: 500 }, (_, i) => ({ key: `b0000000-0000-4000-8000-${String(i).padStart(12, "0")}`, name: "R" + i, x: 2 + (i % 25) * 1.5, y: 2 + Math.floor(i / 25) * 1.3, rot: (i * 37) % 360, side: i % 3 ? "top" : "bottom", h: 0.5 + (i % 7) / 4, edge: [[-0.8, -0.5], [0.8, -0.5], [0.8, 0.5], [-0.8, 0.5]] }));   // they overlap
  d.holes = Array.from({ length: 60 }, (_, i) => ({ key: `h${i}#1`, name: "H" + i, x: 1 + (i % 20) * 1.9, y: 5 + Math.floor(i / 20) * 9, d: 1, plated: true }));
  const t = Date.now(), ps = await studioFor({ data: d }), built = Date.now() - t, n = (k) => ps.kernel.ops.filter((o) => o.kind === k).length;
  assert.equal(ps.board.status, "OK", ps.board.message); assert.equal(n("extrude"), 503); assert.equal(n("sketch"), 503); assert.equal(n("boolean"), 1); assert.equal(n("transform") + n("pattern"), 0); assert.equal(n("deleteBodies"), 1); assert.equal(n("mateConnector"), 61);
  const r = readOf(ps); assert.equal(r.parts.length, 500); assert.ok(r.parts.every((p) => p[1] === 0)); assert.equal(r.pcb.top.filter((e) => e[0] === "C").length, 60);
  console.log(`  500 parts: ${ps.kernel.ops.length} operations, built in ${built} ms, read in ${Date.now() - t - built} ms, ${ps.studio.queries} queries`);
});

// ---------------------------------------------------------------- odd data
const odd = {
  "a part's outline crosses itself": [(d) => { d.parts[0].edge = [[-4, -3], [4, 3], [4, -3], [-4, 3]]; }, "U1"],
  "a part's outline touches itself": [(d) => { d.parts[0].edge = [[4, 0], [4, 4], [0, 0], [-4, 4], [-4, 0], [0, 0]]; }, "U1"],
  "a part without height": [(d) => { d.parts[0].h = 0; }, "U1"], "a part whose height is no number": [(d) => { d.parts[0].h = null; }, "U1"], "a part with two points": [(d) => { d.parts[0].edge = [[1, 1], [0, 0]]; }, "U1"],
  "a part without an outline": [(d) => { delete d.parts[0].edge; }, "U1"], "a part without a place": [(d) => { d.parts[0].x = null; }, "U1"], "a part with a broken point": [(d) => { d.parts[0].edge[1] = [2]; }, "U1"],
  "a hole without size": [(d) => { d.holes[0].d = 0; }, "H1"], "a cutout that is no loop": [(d) => { d.cutouts[0].edge = [[1, 1]]; }, "cutout"], "a keep-out upside down": [(d) => { d.keepouts[0].z1 = 0; }, "Antenna"], "a keep-out that crosses itself": [(d) => { d.keepouts[0].edge = [[30, 20], [38, 28], [38, 20], [30, 28]]; }, "Antenna"],
  "the outline crosses itself": [(d) => { d.pcb.edge = [[40, 30], [40, 0], [0, 30], [0, 0]]; }, "outline"], "the outline is broken": [(d) => { d.pcb.edge = [[40, 30], null, [0, 30], [0, 0]]; }, "outline"],
};
for (const [name, [change, says]] of Object.entries(odd)) it(`odd data, ${name}: a warning with the name, everything else is there`, async () => {
  const d = plain(); change(d); const ps = await studioFor({ data: d }), r = readOf(ps); assert.equal(ps.board.status, "WARNING"); assert.ok(ps.board.message.includes(says), ps.board.message); assert.equal(r.status, "ok"); assert.equal(r.problems.length, 1); assert.ok(r.problems[0].k);
  assert.equal(r.parts.length, says === "U1" ? 3 : 4); assert.equal(r.pcb.n, says === "outline" ? 0 : 1);
});
it("odd data that is fine: touching and overlapping outlines, same keys, steps of nothing, straight arcs, strange names", async () => {
  const d = plain(); d.board = 'Bo"ard \\ 2\nµ'; const [u] = d.parts;
  d.parts.push({ ...copy(u), key: "side-by-side", name: "U2", rot: 0, x: 24 }, { ...copy(u), key: "side-by-side-2", name: "U3", rot: 0, x: 28 }, { ...copy(u), key: "on top", name: "U4 \"x\"" }, { ...copy(u), key: u.key, name: "twin" }, { ...copy(u), key: "", name: "" }, { ...copy(u), key: "Ünïcode key #7 (a.b)", name: "U5", x: -30 });
  d.parts.push({ key: "steps", name: "U6", x: 5, y: 5, rot: 0, side: "top", h: 1, edge: [[2, 0], [2, 0], [2, 2, 2.0001, 1], [1, 2], [0, 2], [0, 0.0001], [0, 0]] }, { key: "round", name: "U7", x: 5, y: 5, rot: 0, side: "top", h: 1, edge: [[0, 2, 1, 1], [0, 0, -1, 1]] });
  d.holes.push({ key: "h4#1", name: "H4", x: 4.5, y: 3.5, d: 3.2 }, { key: "h5#1", name: "H5", x: 0, y: 12, d: 3 }, { key: "h6#1", name: "H6", x: 100, y: 100, d: 3 }, { key: "h7#1", name: "H7", x: 11, y: 11, d: 1 }, { key: "h1#1", name: "H1 again", x: 3.5, y: 3.5, d: 3.2 });
  d.cutouts.push({ key: "CUTOUT_2", edge: [[14, 10], [14, 12], [12, 12], [12, 10]] }, { key: "CUTOUT_3", circle: [30, 5, 2] }, { key: "CUTOUT_4", edge: [[45, 12], [45, 14], [38, 14], [38, 12]] });
  const ps = await studioFor({ data: d }), r = readOf(ps); assert.equal(ps.board.status, "OK", ps.board.message); assert.equal(r.problems.length, 0); assert.equal(r.parts.length, 11); assert.ok(r.parts.every((p) => p[1] === 0), JSON.stringify(r.parts)); assert.equal(r.pcb.n, 1);
  assert.equal(ps.kernel.ops.filter((o) => o.kind === "boolean").length, 1);
});
it("a data tab that is empty, no board, or from another program: a warning, status error", async () => {
  for (const data of [undefined, {}, [], "text", { format: 3 }, { format: "something/1" }]) { const ps = await studioFor({ data, edits: [] }), r = readOf(ps); assert.equal(ps.board.status, "WARNING"); assert.equal(r.status, "error"); assert.equal(r.seq, 0); assert.match(ps.board.message, /Send the board from Junction again/); assert.equal(ps.bodies().length, 0); }
  const ps = await studioFor({ data: { ...plain(), format: "junction-board/12" } }); assert.match(ps.board.message, /Update Junction/);
});
it("a cutout as big as the board leaves no board, and says so in the read-back", async () => { const d = plain(); d.cutouts = [{ key: "CUTOUT_1", edge: [[50, -5], [50, 40], [-5, 40], [-5, -5]] }]; const ps = await studioFor({ data: d }), r = readOf(ps); assert.equal(r.pcb.n, 0); assert.equal(r.parts.length, 4); });
it("notes and problems share one message that stays short", async () => {
  const d = plain(); d.notes = ["Turned down in Junction: the cut at (12, 0)."]; let ps = await studioFor({ data: d }); assert.deepEqual([ps.board.status, ps.board.message], ["INFO", d.notes[0]]);
  d.notes = ["Turned down in Junction: the 4,7 µF part Ünit. " + "Reason: it is in the way. ".repeat(12)]; ps = await studioFor({ data: d }); assert.equal(ps.board.status, "INFO"); assert.match(ps.board.message, /^Turned down in Junction: the 4,7 \?F part \?nit\. .*\.\.\.$/);
  d.parts = Array.from({ length: 40 }, (_, i) => ({ ...d.parts[0], key: "p" + i, name: "U" + i, h: 0 })); ps = await studioFor({ data: d }); assert.equal(ps.board.status, "WARNING"); assert.ok(ps.board.message.length <= 200); assert.match(ps.board.message, /And \d+ more\.$/); assert.equal(readOf(ps).problems.length, 40);
});
it("the feature's switches: without keep-outs they still read back as unchanged", async () => {
  const ps = await studioFor({ data: plain(), options: { keepouts: false, connectors: false } }), r = readOf(ps); assert.deepEqual(r.keepouts, all.find((f) => f.name === "plain").read.keepouts); assert.equal(ps.bodies((b) => b.type === "MATE_CONNECTOR").length, 0); assert.equal(ps.bodies((b) => b.type === "SOLID").length, 5);
});
it("names, colours, connectors: what the person sees", async () => {
  const ps = await studioFor({ data: plain() }), named = (k) => ps.byKey(k)[0].props; assert.equal(named("BOARD").get("NAME"), "mcad-link-test"); assert.equal(named(U1).get("NAME"), "U1"); const ko = ps.byKey(plain().keepouts[0].key)[0]; assert.equal(ko.props.get("NAME"), "Keep-out: Antenna"); assert.ok(get(ko.props.get("APPEARANCE"), "alpha") < 0.5); assert.equal(get(named(U1).get("APPEARANCE"), "alpha"), 1);
  const at = ps.bodies((b) => b.type === "MATE_CONNECTOR").map((b) => b.cs.o.map((v) => Math.round(v * 1e4) / 1e4)); assert.deepEqual(at, [[0, 0, 0], [3.5, 3.5, 1.6], [3.5, 23.5, 1.6], [36.5, 26.5, 1.6]]); assert.ok(ps.bodies((b) => b.type === "MATE_CONNECTOR").every((b) => b.owner === ps.byKey("BOARD")[0])); assert.equal(ps.bodies((b) => b.sketch).length, 0);
});

it("parts with round sides: unmoved ones read as unmoved, moved ones by the lines between the ends of their arcs", async () => {
  const d = plain(), oblong = { key: "oblong", name: "Y1", x: 12, y: 4, rot: 20, side: "top", h: 3, edge: [[4, -2], [4, 2, 6, 0], [-4, 2], [-4, -2, -6, 0]] }, bean = { ...copy(oblong), key: "bean", name: "Y2", x: 28, y: 12, side: "bottom", edge: [[4, -2], [4, 2, 2.5, 0], [-4, 2], [-4, -2, -6, 0]] }, can = { ...copy(oblong), key: "can", name: "C9", x: 22, y: 20, edge: [[3, 0, 0, -3], [-3, 0, 0, 3]] };
  d.parts.push(oblong, bean, can); const was = readOf(await studioFor({ data: d })); for (const k of ["oblong", "bean", "can"]) assert.equal(was.parts.find((p) => p[0] === k)[1], 0, k);
  const now = readOf(await studioFor({ data: d, edits: [{ op: "transform", key: "oblong", dx: 2, dy: 1, rotZ: 30 }, { op: "transform", key: "bean", dx: -1.5, rotZ: -10 }, { op: "transform", key: "can", dx: 1 }, { op: "transform", key: C1, dy: 1 }] })), f = (k) => now.parts.find((p) => p[0] === k)[1], near = (a, b) => assert.ok(Math.abs(a - b) < 6e-4, `${a} ${b}`);
  // the place worked out from three planes, as the server's side does it
  const place = (p, faces) => { const [cap, s1, s2] = faces, edge = (i) => { const a = p.edge[(i + p.edge.length - 1) % p.edge.length], b = p.edge[i], l = Math.hypot(b[0] - a[0], b[1] - a[1]); return { u: (b[1] - a[1]) / l, v: -(b[0] - a[0]) / l, a }; }, z = cap[3], turn = (s) => { const e = edge(s[0]), n = s.slice(1, 3), zn = [-z * n[1], z * n[0]]; return Math.atan2(e.u * n[1] - e.v * zn[1], e.u * n[0] - e.v * zn[0]) * 180 / Math.PI; }, off = (s) => { const e = edge(s[0]); return s[1] * s[4] + s[2] * s[5] - e.u * e.a[0] - e.v * e.a[1]; }, det = s1[1] * s2[2] - s1[2] * s2[1]; near(turn(s1), turn(s2)); return [(off(s1) * s2[2] - off(s2) * s1[2]) / det, (s1[1] * off(s2) - s2[1] * off(s1)) / det, turn(s1), z]; };
  for (const [p, want] of [[oblong, [14, 5, 50, 1]], [bean, [26.5, 12, 10, -1]], [d.parts.find((x) => x.key === C1), [10, 21, 90, -1]]]) { assert.equal(f(p.key).length, 3); place(p, f(p.key)).forEach((v, i) => near(v, want[i])); }
  assert.notEqual(f("can"), 0);
});
it("a boolean that fails for all holes at once is done one by one, and only the bad one is named", async () => {
  const d = plain(), bad = "cutone|h2-1", ps = await studioFor({ data: d, failing: (kind, id) => kind === "boolean" && (id.includes("|cut|") || id.includes(bad)) }), r = readOf(ps); assert.equal(ps.board.status, "WARNING"); assert.equal(ps.board.message, "H2 could not be cut out of the board."); assert.equal(r.pcb.n, 1); assert.equal(r.pcb.top.filter((e) => e[0] === "C").length, 2); assert.equal(ps.bodies((b) => b.type === "SOLID").length, 6); assert.deepEqual(r.problems, [{ k: "h2#1", t: "H2 could not be cut out of the board." }]);
});
it("a part whose operation fails is named, the others are built", async () => { const ps = await studioFor({ data: plain(), failing: (kind, id) => kind === "extrude" && id.includes(J1) }), r = readOf(ps); assert.match(ps.board.message, /^J1: /); assert.equal(r.parts.length, 3); });

// ---------------------------------------------------------------- a board that came in by Derived
it("bodies of a Junction board without its feature (Derived): missing, but everything is read", async () => {
  const ps = await studioFor({ data: plain(), edits: [{ op: "box", min: [-2, -2, -6], max: [42, 32, -3] }] }); ps.studio.vars.clear(); const r = readOf(ps), w = all.find((f) => f.name === "plain").read; assert.equal(r.status, "missing"); assert.equal(r.seq, 0); assert.equal(r.others.length, 1); assert.deepEqual(sameRead({ ...w, status: "missing", seq: 0, others: [{ id: "*", box: [-2, -2, -6, 42, 32, -3] }] }, r, { data: plain() }), []);
});

// ---------------------------------------------------------------- the two features for the person
const lens = (m, k) => get(m, k) instanceof FsArr ? get(m, k).a.map((v) => Math.round(get(v, "value") * 1e6) / 1e3) : Math.round(get(get(m, k), "value") * 1e6) / 1e3;
it("Junction move part: arrows, turning, flipping, and what the arrows do", async () => {
  const ps = await studioFor({ data: plain(), edits: [{ op: "transform", key: U1, dx: 2, dy: -1, rotZ: 15 }] }), part = () => ps.query(ps.byKey(U1)), def = (o = {}) => map({ part: part(), dx: ps.mm(o.dx || 0), dy: ps.mm(o.dy || 0), turn: ps.deg(o.turn || 0), flip: !!o.flip });
  let r = ps.feature("junctionMovePart", def({ dx: 1, dy: 3, turn: 90 })); assert.equal(r.status, "OK", r.thrown); assert.equal(ps.studio.params.get(r.id).get("partName"), "U1"); const m = ps.studio.manipulators.get(r.id); assert.deepEqual(entries(m).map((e) => e[0]).sort(), ["dx", "dy", "flip", "turn"]);
  assert.deepEqual(lens(get(m, "dx"), "base"), [22, 17, 1.6]); assert.equal(lens(get(m, "dx"), "offset"), 1); assert.deepEqual(lens(get(m, "dy"), "base"), [23, 14, 1.6]); assert.deepEqual(lens(get(m, "turn"), "axisOrigin"), [23, 17, 1.6]); assert.equal(get(get(m, "flip"), "flipped"), false);
  const pulled = map({ dx: new FsMap(new Map(get(m, "dx").m).set("soffset", ["offset", ps.mm(-4)]), get(m, "dx").tag), flip: new FsMap(new Map(get(m, "flip").m).set("sflipped", ["flipped", true]), get(m, "flip").tag) }), change = ps.module.own.get("movePartManipulators"), d2 = ps.I.call(ps.I.stdFn("feature.fs", "defineFeature") && { __proto__: Object.getPrototypeOf(ps.I.stdFn("feature.fs", "defineFeature")), name: "change", cands: change.map((c) => ps.I.closure(c)) }, [ps.studio.value, def({ dx: 1, dy: 3, turn: 90 }), pulled], "test"); assert.equal(lens(d2, "dx"), -4); assert.equal(lens(d2, "dy"), 3); assert.equal(get(d2, "flip"), true);
  // from the top to the bottom and back is where it was
  const top = await studioFor({ data: plain(), edits: [{ op: "movePart", key: U1, dx: 0, dy: 0, rot: 0, flip: true }, { op: "movePart", key: U1, dx: 0, dy: 0, rot: 0, flip: true }] }); assert.equal(readOf(top).parts.find((p) => p[0] === U1)[1], 0);
});
it("Junction move part refuses what is no part of the board, in words", async () => {
  const ps = await studioFor({ data: plain(), edits: [{ op: "box", min: [0, 0, 20], max: [5, 5, 25] }] }), def = (list) => map({ part: ps.query(list), dx: ps.mm(0), dy: ps.mm(0), turn: ps.deg(0), flip: false });
  for (const list of [ps.byKey("BOARD"), ps.bodies((b) => b.type === "SOLID" && !ps.mark(b)), []]) { const r = ps.feature("junctionMovePart", def(list)); assert.equal(r.status, "ERROR"); assert.match(r.message, /Pick a part of the Junction board/); assert.deepEqual(r.faulty, ["part"]); }
  assert.deepEqual(readOf(ps).parts.map((p) => p[1]), [0, 0, 0, 0]);
});
it("Junction keep-out: every side, from any parallel plane, and what it refuses", async () => {
  const square = [[5, 12], [9, 12], [9, 16], [5, 16]];
  for (const [side, z] of [["top", [1.6, 11.6]], ["bottom", [-10, 0]], ["both", [-10, 11.6]]]) { const ps = await studioFor({ data: plain(), edits: [{ op: "keepout", id: "FKo", name: "Boss", kind: "via", poly: square, side, height: 10 }] }), k = readOf(ps).keepouts.find((x) => !x.k); assert.deepEqual([k.id, k.name, k.kind, k.z, k.edge.length], ["FKo", "Boss", "via", z, 4]); assert.equal(lens(get(ps.studio.manipulators.get("FKo"), "height"), "offset"), 10); }
  const ps = await studioFor({ data: plain(), edits: [{ op: "box", min: [10, 2, 30], max: [14, 6, 34] }] }), box = ps.bodies((b) => b.type === "SOLID" && !ps.mark(b))[0], faces = box.faces, up = faces.find((f) => ps.kernel.surface(f).at(0, 0).n[2] > 0.9), side = faces.find((f) => ps.kernel.surface(f).at(0, 0).n[0] > 0.9), def = (f) => map({ area: ps.query(f ? [f] : []), kind: ps.enumOf("KeepoutKind", "COMPONENT"), side: ps.enumOf("KeepoutSide", "TOP"), height: ps.mm(3), name: "" });
  assert.equal(ps.feature("junctionKeepout", def(up), "FUp").status, "OK"); assert.deepEqual(readOf(ps).keepouts.find((k) => !k.k), { k: "", id: "FUp", name: "Keep-out", kind: "component", z: [1.6, 4.6], edge: readOf(ps).keepouts.find((k) => !k.k).edge });
  let r = ps.feature("junctionKeepout", def(side)); assert.equal(r.status, "ERROR"); assert.match(r.message, /parallel to the board/); r = ps.feature("junctionKeepout", def(null)); assert.equal(r.status, "ERROR"); assert.match(r.message, /Pick a region/);
});

// ---------------------------------------------------------------- the dialogs
it("the dialogs: every field has a name and a hint, defaults pass, choices have names", async () => {
  const ps = await studioFor({ data: plain() }), I = ps.I, ast = ps.module.ast, leaves = (e) => e.k === "bin" ? [...leaves(e.l), ...leaves(e.r)] : e.k === "paren" ? leaves(e.e) : [e], evalIn = (e) => {
    if (e.k === "map") e = { ...e, entries: e.entries.map(([k, v]) => k.v === "Filter" ? [k, { k: "array", items: leaves(v), at: v.at }] : [k, v]) };   // a filter is no condition: only its names count
    ps.scriptAst = { file: "junction.fs", version: ps.std, imports: ps.module.imports, decls: [{ k: "const", name: "script", exported: true, e, at: e.at }] }; const m = ps.module, d = { k: "const", name: "x", e, at: e.at, module: m }; return I.constant(d); };
  const features = ast.decls.filter((d) => d.ann && evalIn(d.ann).m.has("sFeature Type Name")); assert.deepEqual(features.map((d) => str(get(evalIn(d.ann), "Feature Type Name"))), ["Junction board", "Junction keep-out", "Junction move part"]);
  for (const f of features) {
    const ann = evalIn(f.ann); assert.ok(str(get(ann, "Feature Type Description")).length > 40); for (const k of ["Manipulator Change Function", "Editing Logic Function"]) if (get(ann, k)) assert.ok(ast.decls.some((d) => d.exported && d.name === get(ann, k)), get(ann, k));
    const fields = f.e.args[0].pre.body; assert.ok(fields.length >= 2);
    for (const s of fields) { assert.ok(s.annotation, s.at); const a = evalIn(s.annotation); assert.ok(str(get(a, "Name")), s.at); assert.ok(str(get(a, "Description"))?.length > 10, `${s.at}: no hint`); for (const [k] of entries(a)) assert.ok(["Name", "Description", "Default", "Filter", "MaxNumberOfPicks", "UIHint", "MaxLength"].includes(str(k)), `${s.at}: ${str(k)}`); }
  }
  for (const d of ast.decls.filter((x) => x.k === "enum")) for (const v of d.values) assert.ok(v.ann && str(get(evalIn(v.ann), "Name")), d.name + "." + v.name);
});
it("no name of ours is taken by the standard library", () => {
  const names = new Map(); for (const l of fs.readFileSync(path.join(STD, "names.txt"), "utf8").split("\n")) { const [f, n] = l.split(": "); for (const x of (n || "").split(" ")) if (x) names.set(x, f); }
  for (const d of parse(source().replaceAll("{{STD}}", "2960"), "junction.fs").decls) assert.ok(!names.has(d.name), `${d.name} is in ${names.get(d.name)}`);
});
it("an unknown builtin stops the run by its name", async () => { const ps = await studioFor({ data: plain() }); assert.throws(() => ps.evaluate(`function(context is Context, queries) { try silent { @opNothingLikeThis(context); } return "x"; }`), /@opNothingLikeThis is not written/); });
it("the read-back changes nothing and needs nothing of Junction's tab", async () => { const ps = await studioFor({ data: plain() }), n = ps.kernel.ops.length, r = JSON.stringify(readOf(ps)); assert.equal(JSON.stringify(readOf(ps)), r); assert.equal(ps.kernel.ops.length, n); assert.ok(!/\bimport\b|\{\{/.test(readback())); });
