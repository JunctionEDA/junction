// Node test for a file that replaces an earlier version of itself (web/domains/mechanical/kernel/ops/
// exchange-match.ts, the Import feature's `names`), with the real OpenCascade build: the case of a board is written
// to STEP, changed, listed in another order or in metres, and read again.  Every body and face that is still there
// must keep its name and be found where it now is, and one that is gone must leave its name to nobody.
// Run: node server/static/tests/cad-exchange-match.test.js
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const server = path.join(__dirname, "..", "..");
const esbuild = require(path.join(server, "node_modules", "esbuild"));

execFileSync(process.execPath, [path.join(server, "scripts", "gen-cad-registry.mjs")]);
const entry = `export * from "./kernel/index"; export * as Step from "./kernel/ops/exchange-step"; export * as Match from "./kernel/ops/exchange-match";`;
const bundle = esbuild.buildSync({ stdin: { contents: entry, resolveDir: path.join(server, "web", "domains", "mechanical"), loader: "ts" }, bundle: true, format: "cjs", write: false, logLevel: "silent", platform: "node" });
const M = { exports: {} }; new Function("module", "exports", "require", bundle.outputFiles[0].text)(M, M.exports, require);
const K = M.exports;

let kernel;
async function boot() {
  if (kernel) return kernel;
  const init = (await import("replicad-opencascadejs")).default;
  const oc = await init({ wasmBinary: fs.readFileSync(path.join(server, "node_modules", "replicad-opencascadejs", "dist", "replicad_single.wasm")), print: () => {}, printErr: () => {} });
  kernel = new K.Kernel(oc);
  return kernel;
}
const files = new Map();
globalThis.__junctionProjectFile = (f) => files.get(f.docId) || null;

const rect = (x0, y0, x1, y1, p) => ({
  [`${p}1`]: { type: "point", x: x0, y: y0 }, [`${p}2`]: { type: "point", x: x1, y: y0 }, [`${p}3`]: { type: "point", x: x1, y: y1 }, [`${p}4`]: { type: "point", x: x0, y: y1 },
  [`${p}a`]: { type: "line", a: `${p}1`, b: `${p}2` }, [`${p}b`]: { type: "line", a: `${p}2`, b: `${p}3` }, [`${p}c`]: { type: "line", a: `${p}3`, b: `${p}4` }, [`${p}d`]: { type: "line", a: `${p}4`, b: `${p}1` },
});
const circle = (id, x, y, r) => ({ [`${id}c`]: { type: "point", x, y }, [id]: { type: "circle", center: `${id}c`, r } });
const feature = (id, type, params) => ({ id, type, name: id, suppressed: false, params });
const sketch = (id, entities) => feature(id, "sketch", { plane: { kind: "plane", plane: "top" }, sketch: { version: 1, entities, constraints: {} } });
const extrude = (id, sk, o = {}) => feature(id, "extrude", { profile: { sketch: sk, regions: null }, operation: "new", endType: "blind", depth: 10, flip: false, targets: [], ...o });

/** A case around a board of 40 by 30: a base with a pocket and screw holes, a lid on top of it, a standoff in it. */
function caseOf(o = {}) {
  const { width = 40, height = 8, holeX = 5, third = false, lid = true, standoff = false, lidFirst = false } = o;
  const base = [
    sketch("s1", rect(-2, -2, width + 2, 32, "r")), extrude("base", "s1", { depth: height }),
    sketch("s2", rect(0, 0, width, 30, "p")), extrude("pocket", "s2", { operation: "remove", depth: height - 2, startType: "offset", startOffset: 2, targets: ["base"] }),
    sketch("s3", { ...circle("h1", holeX, 5, 1.6), ...circle("h2", 35, 25, 1.6), ...(third ? circle("h3", 20, 15, 1.6) : {}) }), extrude("holes", "s3", { operation: "remove", depth: 50, targets: ["base"] }),
  ];
  const top = lid ? [sketch("s4", rect(-2, -2, width + 2, 32, "l")), extrude("lid", "s4", { depth: 2 }), feature("up", "transform", { bodies: ["lid"], dx: 0, dy: 0, dz: height, axis: "z", axisEdge: null, angle: 0, copy: false })] : [];
  const post = standoff ? [sketch("s5", circle("p1", 20, 25, 3)), extrude("post", "s5", { depth: 4 })] : [];
  return lidFirst ? [...top, ...base, ...post] : [...base, ...top, ...post];
}
async function engineOf(features) {
  const k = await boot(), engine = new K.RegenEngine(k, K.FEATURES), r = await engine.regenerate(features, features.length);
  return { k, engine, r, bodies: engine.state.bodies };
}
/** The case as a STEP file; `names` calls its parts something, else they are "Part 1", "Part 2"… in the order they were made. */
async function fileOf(id, o = {}, names = null) {
  const { k, engine, r, bodies } = await engineOf(caseOf(o));
  assert.ok(r.features.every((f) => f.status === "ok"), JSON.stringify(r.features.filter((f) => f.status !== "ok")));
  files.set(id, K.Step.writeStep(k, bodies.map((b) => ({ id: b.id, name: (names && names[b.id]) || b.name, shape: b.shape })), { unit: o.unit || "mm" }));
  engine.dispose();
}
const importOf = (docId, names) => feature("case", "import", { file: { docId, path: `models/${docId}`, name: docId }, split: "solids", ...(names ? { names } : {}) });
const read = async (docId, names, more = []) => engineOf([importOf(docId, names), ...more]);
const asBodies = (x) => x.bodies.map((b) => ({ id: b.id, name: b.name, shape: b.shape, faces: b.topo.faces }));
/** Where each named face is: its middle, rounded. */
const places = (x) => Object.fromEntries(x.bodies.flatMap((b) => b.topo.faces.map((f) => [f.name, x.k.centre(f.shape, "face").map((v) => Math.round(v * 10) / 10)])));
/** One version replaces another, as the enclosure from Onshape does it. */
async function replace(was, now, before) {
  const a = await read(was, before), b = await read(now);
  const match = K.Match.matchImport(a.k, "case", asBodies(a), asBodies(b), before || null);
  const c = await read(now, match.names);
  assert.equal(c.r.features[0].status, "ok");
  const out = { match, was: places(a), now: places(c), bodies: c.bodies.map((x) => [x.id, x.name]), volumes: c.bodies.map((x) => Math.round(c.k.volume(x.shape))), before: a.bodies.map((x) => [x.id, x.name]) };
  assert.equal(new Set(c.bodies.flatMap((x) => x.topo.faces.map((f) => f.name))).size, c.bodies.reduce((n, x) => n + x.topo.faces.length, 0), "no two faces have one name");
  a.engine.dispose(); b.engine.dispose(); c.engine.dispose();
  return out;
}
/** Every face of the first version is still there, and moved as `move` says (by default not at all). */
function allKept(r, move = (at) => [at]) {
  for (const [name, at] of Object.entries(r.was)) {
    assert.ok(r.now[name], `${name} is still there`);
    const want = move(at, name);
    assert.ok(want.some((w) => w.every((v, i) => v === null || Math.abs(v - r.now[name][i]) <= 0.15)), `${name} was at ${at} and is at ${r.now[name]}, not at ${want.join(" or ")}`);
  }
}

test("face numbers are kept as ranges", () => {
  const { packNumbers, unpackNumbers } = K.Match;
  assert.equal(packNumbers([1, 2, 3, 9, 7, 8]), "1-3,9,7-8");
  assert.deepEqual(unpackNumbers("1-3,9,7-8"), [1, 2, 3, 9, 7, 8]);
  assert.deepEqual([packNumbers([]), unpackNumbers(""), unpackNumbers("x,4-2,5")], ["", [], [5]]);
});

test("the same model in millimetres and in metres is the same: nothing to do", async () => {
  await fileOf("mm"); await fileOf("m", { unit: "m" });
  assert.match(new TextDecoder().decode(files.get("mm")), /SI_UNIT\(\.MILLI\.,\.METRE\.\)/);
  assert.match(new TextDecoder().decode(files.get("m")), /SI_UNIT\(\$,\.METRE\.\)/);
  const r = await replace("mm", "m");
  assert.equal(r.match.same, true); assert.deepEqual(r.match.faces, { kept: 19, lost: 0, added: 0 });
  assert.deepEqual(r.now, r.was);
  assert.deepEqual(r.bodies, [["case:s1", "Part 1"], ["case:s2", "Part 2"]]);
});

test("solids in another order keep their ids, also when their default names went to one another", async () => {
  await fileOf("mm"); await fileOf("turned", { lidFirst: true });
  const r = await replace("mm", "turned");
  assert.deepEqual(r.match.solids, [1, 0]); assert.equal(r.match.same, false, "the names changed places");
  assert.deepEqual(r.bodies, [["case:s2", "Part 1"], ["case:s1", "Part 2"]]);
  assert.equal(r.volumes[0], 44 * 34 * 2, "case:s2 is the lid");
  allKept(r);
});

test("a wider and higher case with a hole moved, in metres and in another order: every face keeps its name", async () => {
  await fileOf("mm"); await fileOf("grown", { width: 50, height: 12, holeX: 9, lidFirst: true, unit: "m" });
  const r = await replace("mm", "grown");
  assert.deepEqual([r.match.solids, r.match.gone, r.match.faces], [[1, 0], [], { kept: 19, lost: 0, added: 0 }]);
  // the right walls and the middle of everything went with the width, the rim and the lid with the height; the floor stayed
  allKept(r, ([x, y, z], name) => {
    const X = x > 39 ? x + 10 : Math.abs(x - 20) < 0.5 ? 25 : x === 5 ? 9 : x;
    return [[X, y, name.startsWith("case:s2") || z === 8 ? z + 4 : z > 3 ? z + 2 : z]];
  });
});

test("one more hole gets a number of its own, one hole less leaves its number to nobody, also two versions later", async () => {
  await fileOf("mm"); await fileOf("three", { third: true });
  const more = await replace("mm", "three");
  assert.deepEqual(more.match.faces, { kept: 19, lost: 0, added: 1 }); allKept(more);
  const added = Object.keys(more.now).filter((n) => !(n in more.was));
  assert.deepEqual(added, ["case:s1:f14"]); assert.deepEqual(more.now["case:s1:f14"].slice(0, 2), [20, 15]);
  // back to two holes: the third one's name goes, the others stay
  const less = await replace("three", "mm", more.match.names);
  assert.deepEqual(less.match.faces, { kept: 19, lost: 1, added: 0 });
  assert.ok(!("case:s1:f14" in less.now)); assert.deepEqual(less.now, more.was);
  // and a new one is not taken for the old one
  const again = await replace("mm", "three", less.match.names);
  assert.deepEqual(Object.keys(again.now).filter((n) => !(n in more.was)), ["case:s1:f15"]);
});

test("a part that is gone, and one that is new", async () => {
  await fileOf("mm", {}, { base: "Base", lid: "Lid" }); await fileOf("other", { lid: false, standoff: true, height: 10 }, { base: "Base", post: "Post" });
  const r = await replace("mm", "other");
  assert.deepEqual([r.match.solids, r.match.gone], [[0, -1], [1]]);
  assert.deepEqual(r.bodies, [["case:s1", "Base"], ["case:s3", "Post"]]);
  // the lid comes back later: a new part, its old number is not given again
  const back = await replace("other", "mm", r.match.names);
  assert.deepEqual(back.bodies, [["case:s1", "Base"], ["case:s4", "Lid"]]);
});

test("one body stays the feature's own body when parts are added, and is the feature's again when they go", async () => {
  await fileOf("base", { lid: false }); await fileOf("mm");
  const r = await replace("base", "mm");
  assert.deepEqual(r.before, [["case", "Part 1"]]); assert.deepEqual(r.bodies, [["case", "Part 1"], ["case:s2", "Part 2"]]);
  const alone = await replace("mm", "base", r.match.names);
  assert.deepEqual(alone.bodies, [["case", "Part 1"]]); allKept({ was: Object.fromEntries(Object.entries(alone.was).filter(([n]) => n.startsWith("case:s1:"))), now: alone.now });
});

test("a fillet and a hole drawn on the old file work on the new one, and fail when their face is gone", async () => {
  await fileOf("mm"); await fileOf("grown", { width: 50, height: 12, holeX: 9, lidFirst: true, unit: "m" }); await fileOf("three", { third: true });
  const a = await read("mm"), lid = a.bodies[1];
  // the edge between the lid's top (z = 10) and its right wall (x = 42), by the names of the two faces
  const top = lid.topo.faces.find((f) => Math.abs(a.k.centre(f.shape, "face")[2] - 10) < 1e-6), wall = lid.topo.faces.find((f) => Math.abs(a.k.centre(f.shape, "face")[0] - 42) < 1e-6);
  const edge = lid.topo.edges.find((e) => e.name.includes(top.name) && e.name.includes(wall.name));
  const fillet = feature("round", "fillet", { edges: [{ body: lid.id, kind: "edge", name: edge.name }], radius: 1, tangent: false });
  const first = await read("mm", null, [fillet]);
  assert.deepEqual(first.r.features.map((f) => f.status), ["ok", "ok"], JSON.stringify(first.r.features));
  const names = (await replace("mm", "grown")).match.names;
  const second = await read("grown", names, [fillet]);
  assert.deepEqual(second.r.features.map((f) => f.status), ["ok", "ok"], JSON.stringify(second.r.features));
  const body = second.bodies.find((b) => b.id === "case:s2"), round = body.topo.faces.map((f) => second.k.centre(f.shape, "face")).find((c) => c[0] > 51 && c[0] < 52 && c[2] > 13 && c[2] < 14);
  assert.ok(round, "the rounded edge is on the lid's right side, at its new height and width");
  assert.equal(body.topo.faces.length, 7);
  // by its place in the file alone the edge would be looked for on the wrong body
  const blind = await read("grown", null, [fillet]);
  const there = blind.bodies.find((b) => b.id === "case:s2");
  assert.ok(blind.r.features[1].status === "error" || !there.topo.faces.map((f) => blind.k.centre(f.shape, "face")).some((c) => c[0] > 51 && c[0] < 52 && c[2] > 13 && c[2] < 14));
  // a hole of the case that is gone: the feature that used it says so
  const three = await read("three"), hole = three.bodies[0].topo.faces.find((f) => { const c = three.k.centre(f.shape, "face"); return Math.hypot(c[0] - 20, c[1] - 15, c[2] - 1) < 1e-6; });
  const rim = three.bodies[0].topo.edges.find((e) => e.name.includes(hole.name));
  const chamfer = feature("bevel", "chamfer", { edges: [{ body: "case:s1", kind: "edge", name: rim.name }], distance: 0.3 });
  const before = await read("three", null, [chamfer]);
  assert.deepEqual(before.r.features.map((f) => f.status), ["ok", "ok"], JSON.stringify(before.r.features));
  const gone = (await replace("three", "mm")).match.names, last = await read("mm", gone, [chamfer]);
  assert.equal(last.r.features[1].status, "error", JSON.stringify(last.r.features[1]));
  for (const x of [a, first, second, blind, three, before, last]) x.engine.dispose();
});

test("the names hold when the import comes from the browser's cache", async () => {
  await fileOf("mm"); await fileOf("turned", { lidFirst: true, third: true });
  const { match, now } = await replace("mm", "turned");
  const kept = new Map(), before = globalThis.__junctionProjectFile;
  globalThis.__junctionImportCache = { get: async (key) => kept.get(key) || null, set: async (key, v) => { kept.set(key, JSON.parse(JSON.stringify(v))); } };
  try {
    (await read("turned", match.names)).engine.dispose();
    globalThis.__junctionProjectFile = () => { throw new Error("read again"); };
    const again = await read("turned", match.names);
    assert.equal(again.r.features[0].status, "ok", JSON.stringify(again.r.features)); assert.deepEqual(places(again), now);
    again.engine.dispose();
  } finally { delete globalThis.__junctionImportCache; globalThis.__junctionProjectFile = before; }
});
