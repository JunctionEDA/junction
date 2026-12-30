// render-parts.mjs — pictures of generated standard parts, for whoever draws one: builds the part studios with the
// real kernel and writes one PNG, a row per part and a column per view, in the parts' own colours.
//
//   node scripts/render-parts.mjs <parts.json> <out.png> [views] [width]
//   node scripts/render-parts.mjs static/tests/fixtures/models3d/catalog/ucp.json /tmp/ucp.png iso,front,top
//
// <parts.json> is a list of { id, title, studio }, as the catalogue's fixtures are.
import { createRequire } from "node:module";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
const require = createRequire(import.meta.url);
const here = path.dirname(fileURLToPath(import.meta.url));
const { load, server } = require(path.join(here, "..", "static", "tests", "cad-load.js"));
const K = load("domains/mechanical/kernel/index.ts"), I = load("shared/itemdoc/itemdoc.ts"), IN = load("domains/mechanical/document/inputs.ts");
const R = load("domains/mechanical/mcp/render.ts"), A = load("domains/mechanical/document/appearance-items.ts");

const [file, out, viewList = "iso,front,top", width = "1500"] = process.argv.slice(2);
if (!file || !out) { console.error("render-parts.mjs <parts.json> <out.png> [iso,front,top] [width]"); process.exit(1); }
const views = viewList.split(",");
const init = (await import("replicad-opencascadejs")).default;
const oc = await init({ wasmBinary: fs.readFileSync(path.join(server, "node_modules", "replicad-opencascadejs", "dist", "replicad_single.wasm")) });
const kernel = new K.Kernel(oc);
const rgb = (hex) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
const rows = [];
for (const p of JSON.parse(fs.readFileSync(file, "utf8"))) {
  const doc = I.parseItemDoc(p.studio, "part-studio"), looks = A.looksOf(doc);
  const { features, rollback } = IN.studioInputs(doc, {});
  const engine = new K.RegenEngine(kernel, K.FEATURES), at = Date.now();
  const r = await engine.regenerate(features, rollback);
  for (const f of r.features) if (f.status !== "ok") console.log(`${p.id}: ${f.id} ${f.status}: ${f.message || ""}`);
  console.log(`${p.id}  ${p.title}  ${Date.now() - at} ms  ${r.bodies.length} body(ies)  box ${r.bodies.map((b) => b.mesh.bbox.map((n) => +n.toFixed(2)).join(" ")).join(" | ")}`);
  const meshes = r.bodies.map((b) => b.mesh);
  if (!meshes.length) continue;
  const vertexColors = r.bodies.map((b) => {
    const look = looks[b.id] || {}, base = rgb(look.color || "#b9bec4"), m = b.mesh, c = new Uint8Array(m.positions.length);
    for (let i = 0; i < c.length; i += 3) c.set(base, i);
    m.faces.names.forEach((n, i) => { const own = A.faceColorOf(look.faces, n); if (own) for (let t = m.faces.start[i]; t < m.faces.start[i] + m.faces.count[i]; t++) c.set(rgb(own), m.indices[t] * 3); });
    return c;
  });
  rows.push(R.renderSheet(meshes, views, { width: Number(width), vertexColors, background: 0xffffff }));
  engine.dispose();
}
const W = Math.max(...rows.map((r) => r.width)), H = rows.reduce((h, r) => h + r.height + 6, 0), rgba = new Uint8Array(W * H * 4).fill(255);
let y = 0;
for (const r of rows) { for (let j = 0; j < r.height; j++) rgba.set(r.rgba.subarray(j * r.width * 4, (j + 1) * r.width * 4), (y + j) * W * 4); y += r.height + 6; }
fs.writeFileSync(out, R.encodePng({ width: W, height: H, rgba }));
console.log(`${out}: ${W} × ${H}`);
