// Node test for the catalogue of standard parts (server/src/models3d/catalog): every sample part of every family
// is built by the real kernel, and what comes out is one solid of the size its drawing says, with every feature
// built.  The part studios are the fixtures the Rust test `catalog::tests::fixtures_are_current` keeps in step
// with the generator (tests/fixtures/models3d/catalog/<family>.json).
//
//   node server/static/tests/models3d-catalog.test.js
//   ONLY=ucp,nema node …            some families
//   SHOW=1 …                        prints each part's size, volume and time
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { load, server } = require("./cad-load");
const K = load("domains/mechanical/kernel/index.ts");
const I = load("shared/itemdoc/itemdoc.ts");
const IN = load("domains/mechanical/document/inputs.ts");
const C = load("domains/assembly/connectors/infer.ts");

const DIR = path.join(__dirname, "fixtures", "models3d", "catalog");
const only = process.env.ONLY ? process.env.ONLY.split(",") : null;

let kernel;
async function boot() {
  if (kernel) return kernel;
  const init = (await import("replicad-opencascadejs")).default;
  const oc = await init({ wasmBinary: fs.readFileSync(path.join(server, "node_modules", "replicad-opencascadejs", "dist", "replicad_single.wasm")) });
  kernel = new K.Kernel(oc);
  return kernel;
}
/** The volume a closed triangle mesh encloses. */
function volume(mesh) {
  const p = mesh.positions, ix = mesh.indices;
  let v = 0;
  for (let i = 0; i < ix.length; i += 3) {
    const a = ix[i] * 3, b = ix[i + 1] * 3, c = ix[i + 2] * 3;
    v += p[a] * (p[b + 1] * p[c + 2] - p[b + 2] * p[c + 1]) - p[a + 1] * (p[b] * p[c + 2] - p[b + 2] * p[c]) + p[a + 2] * (p[b] * p[c + 1] - p[b + 1] * p[c]);
  }
  return v / 6;
}

for (const file of fs.readdirSync(DIR).filter((f) => f.endsWith(".json")).sort()) {
  const family = file.slice(0, -5);
  if (only && !only.includes(family)) continue;
  for (const p of JSON.parse(fs.readFileSync(path.join(DIR, file), "utf8"))) {
    test(`${p.id}: ${p.title}`, async () => {
      const doc = I.parseItemDoc(p.studio, "part-studio");
      const { features, rollback } = IN.studioInputs(doc, {});
      const engine = new K.RegenEngine(await boot(), K.FEATURES);
      const at = Date.now();
      const r = await engine.regenerate(features, rollback);
      const ms = Date.now() - at;
      try {
        for (const f of r.features) assert.equal(f.status, "ok", `${f.id}: ${f.message || f.status}`);
        assert.equal(r.bodies.length, 1, `one body, not ${r.bodies.length}: ${r.bodies.map((b) => b.id).join(", ")}`);
        const mesh = r.bodies[0].mesh, v = volume(mesh);
        if (process.env.SHOW) console.log(`${p.id}  ${ms} ms  ${Math.round(v)} mm³  ${mesh.faces.names.length} faces  box ${mesh.bbox.map((n) => Math.round(n * 100) / 100).join(" ")}`);
        // The box the drawing gives and the one the kernel measures (it meshes curves, so its own is a touch smaller)
        for (let i = 0; i < 6; i++) assert.ok(Math.abs(mesh.bbox[i] - p.bbox[i]) < 0.06, `side ${"x y z -x -y -z".split(" ")[i]} is at ${mesh.bbox[i].toFixed(3)}, drawn at ${p.bbox[i].toFixed(3)} (kernel ${mesh.bbox.map((n) => n.toFixed(2))}, drawn ${p.bbox.map((n) => n.toFixed(2))})`);
        assert.ok(v > 0.5, `it encloses a volume (${v})`);
        assert.ok(mesh.faces.names.some((name) => C.connectorOf(mesh, { kind: "face", name })), "it has a face to mate on");
        assert.ok(ms < 20000, `it takes ${ms} ms to build`);
      } finally { engine.dispose(); }
    });
  }
}
