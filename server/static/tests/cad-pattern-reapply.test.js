// Node test for a pattern's "Rebuild each copy" (features/_pattern.ts reapply, kernel/ops/pattern-core.ts
// reapplyFeatures, kernel/regen.ts ctx.rerun): each copy is built again where it lands.
// Run: node server/static/tests/cad-pattern-reapply.test.js
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const server = path.join(__dirname, "..", "..");
const esbuild = require(path.join(server, "node_modules", "esbuild"));

execFileSync(process.execPath, [path.join(server, "scripts", "gen-cad-registry.mjs")]);
const bundle = esbuild.buildSync({ entryPoints: [path.join(server, "web", "domains", "mechanical", "kernel", "index.ts")], bundle: true, format: "cjs", write: false, logLevel: "silent", platform: "node" });
const M = { exports: {} }; new Function("module", "exports", "require", bundle.outputFiles[0].text)(M, M.exports, require);
const K = M.exports;

let kernel;
async function boot() {
  if (kernel) return kernel;
  const init = (await import("replicad-opencascadejs")).default;
  const oc = await init({ wasmBinary: fs.readFileSync(path.join(server, "node_modules", "replicad-opencascadejs", "dist", "replicad_single.wasm")) });
  kernel = new K.Kernel(oc);
  return kernel;
}
const rect = (x0, y0, x1, y1, p) => ({
  [`${p}1`]: { type: "point", x: x0, y: y0 }, [`${p}2`]: { type: "point", x: x1, y: y0 }, [`${p}3`]: { type: "point", x: x1, y: y1 }, [`${p}4`]: { type: "point", x: x0, y: y1 },
  [`${p}a`]: { type: "line", a: `${p}1`, b: `${p}2` }, [`${p}b`]: { type: "line", a: `${p}2`, b: `${p}3` }, [`${p}c`]: { type: "line", a: `${p}3`, b: `${p}4` }, [`${p}d`]: { type: "line", a: `${p}4`, b: `${p}1` },
});
const circle = (x, y, r, p) => ({ [`${p}c`]: { type: "point", x, y }, [`${p}`]: { type: "circle", center: `${p}c`, r } });
const top = { kind: "plane", plane: "top" };
const sketch = (id, entities, plane = top) => ({ id, type: "sketch", name: id, suppressed: false, params: { plane, sketch: { version: 1, entities, constraints: {} } } });
const extrude = (id, sk, o = {}) => ({ id, type: "extrude", name: id, suppressed: false, params: { profile: { sketch: sk, regions: null }, operation: "new", endType: "blind", depth: 10, flip: false, targets: [], ...o } });
const feature = (id, type, params) => ({ id, type, name: id, suppressed: false, params });
const statuses = (r) => r.features.map((f) => `${f.id}:${f.status}${f.message ? " (" + f.message + ")" : ""}`);
const allOk = (r) => assert.ok(r.features.every((f) => f.status === "ok"), statuses(r).join("\n"));
const near = (a, b, eps = 1e-4) => assert.ok(Math.abs(a - b) <= eps * Math.max(1, Math.abs(b)), `${a} is not ${b}`);
const xDir = { kind: "edge", body: "e1", name: "" };

/** A 100 × 60 plate 5 thick with a step up to 15 over x 0..50, and a Ø6 peg dropped from z = 30 to the next face at x = 10. */
const model = (reapply) => [
  sketch("s1", rect(0, 0, 100, 60, "p")), extrude("e1", "s1", { depth: 5 }),
  sketch("s2", rect(0, 0, 50, 60, "q")), extrude("e2", "s2", { depth: 15, operation: "add" }),
  feature("pl", "plane", { method: "offset", ref: top, distance: 30, flip: false }),
  sketch("s3", circle(10, 30, 3, "c"), { kind: "datum", feature: "pl" }),
  extrude("peg", "s3", { operation: "add", endType: "upToNext", flip: true }),
  feature("lp", "linear-pattern", { of: "features", features: ["peg"], bodies: [], merge: false, reapply, direction: { kind: "plane", plane: "right" }, spacing: 30, count: 3, flip: false, second: false, direction2: null, spacing2: 10, count2: 2, flip2: false, skip: "" }),
];
const BASE = 100 * 60 * 5 + 50 * 60 * 10, PEG = Math.PI * 9;

async function run(features) {
  const k = await boot(), engine = new K.RegenEngine(k, K.FEATURES);
  const r = await engine.regenerate(features, features.length);
  return { k, engine, r };
}

test("copying moves the seed's result: the peg past the step hangs in the air", async () => {
  const { engine, r } = await run(model(false));
  allOk(r);
  assert.equal(engine.state.bodies.length, 2, "the third peg is a piece of its own, 10 mm above the plate");
});

test("rebuild each copy: the peg past the step reaches down to the plate", async () => {
  const { k, engine, r } = await run(model(true));
  allOk(r);
  assert.equal(engine.state.bodies.length, 1);
  near(k.volume(engine.state.bodies[0].shape), BASE + (15 + 15 + 25) * PEG);
  const names = engine.state.bodies[0].topo.faces.map((f) => f.name);
  assert.ok(names.some((n) => n.startsWith("lp:i3.1:peg")), "the third copy's faces are named under the pattern");
});

test("rebuild each copy: a fillet seed finds the edge under each copy", async () => {
  // three square bosses; the fillet rounds a vertical edge of the first; the pattern rebuilds it on each boss
  const feats = [
    sketch("s1", rect(0, 0, 100, 60, "p")), extrude("e1", "s1", { depth: 5 }),
    sketch("s2", { ...rect(5, 5, 15, 15, "a"), ...rect(35, 5, 45, 15, "b"), ...rect(65, 5, 75, 15, "c") }), extrude("e2", "s2", { depth: 15, operation: "add" }),
  ];
  const first = await run(feats);
  allOk(first.r);
  const body = first.engine.state.bodies[0];
  // the vertical edge of the first boss at (15, 15)
  const edge = body.topo.edges.find((e) => { const c = first.k.centre(e.shape, "edge"); return Math.abs(c[0] - 15) < 1e-6 && Math.abs(c[1] - 15) < 1e-6 && Math.abs(c[2] - 10) < 1e-6; });
  assert.ok(edge, "found the boss edge");
  feats.push(feature("f", "fillet", { edges: [{ kind: "edge", body: body.id, name: edge.name }], radius: 2, propagate: false }));
  feats.push(feature("lp", "linear-pattern", { of: "features", features: ["f"], bodies: [], merge: false, reapply: true, direction: { kind: "plane", plane: "right" }, spacing: 30, count: 3, flip: false, second: false, direction2: null, spacing2: 10, count2: 2, flip2: false, skip: "" }));
  const { k, engine, r } = await run(feats);
  allOk(r);
  const before = 100 * 60 * 5 + 3 * 100 * 10;
  const cut = (4 - Math.PI) * 10;   // a 2 mm round on a 10 mm tall corner takes (4 − π) mm² × 10
  near(k.volume(engine.state.bodies[0].shape), before - 3 * cut);
});
