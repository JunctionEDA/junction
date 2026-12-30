// sketch-kit.js — one bundle for the sketcher tests that need the kernel and the solver together (sketches
// that follow the model are solved in the engine): the kernel's index, the solver's loader, and the sketch and
// MCP modules, so they all share one copy of every module.  As cad-load.js / sketch-load.js otherwise.
"use strict";
const fs = require("node:fs");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { execFileSync } = require("node:child_process");
const server = path.join(__dirname, "..", "..");
const esbuild = require(path.join(server, "node_modules", "esbuild"));

execFileSync(process.execPath, [path.join(server, "scripts", "gen-cad-registry.mjs")]);
const entry = `
export * from "./kernel/index";
export { loadSolver } from "./sketch/solver/load";
export * as follow from "./sketch/follow";
export * as pattern from "./sketch/pattern";
export * as ops from "./sketch/ops";
export * as refs from "./sketch/refs";
export { findRegions } from "./sketch/planar";
export { Draft } from "./sketch/model";
export * as mcp from "./mcp/model";
export * as mcpSketch from "./mcp/sketch";
export * as reference from "./mcp/reference";
export * as transform from "./sketch/transform";
export * as infer from "./sketch/infer";
export * as shapes from "./sketch/shapes";
export * as curveShapes from "./sketch/curve-shapes";
export * as touching from "./sketch/tangent-circles";
export * as place from "./sketch/place";
export * as dims from "./sketch/dims";
export { curvePoints } from "./sketch/format";
export * as format from "./document/format";
export * as inputs from "./document/inputs";
export * as itemdoc from "../../shared/itemdoc/itemdoc";
`;
const b = esbuild.buildSync({
  stdin: { contents: entry, resolveDir: path.join(server, "web", "domains", "mechanical"), loader: "ts" }, bundle: true, format: "cjs", write: false, logLevel: "silent", platform: "node", jsx: "automatic",
  define: { "import.meta.url": JSON.stringify(pathToFileURL(__filename).href) },
});
const M = { exports: {} }; new Function("module", "exports", "require", b.outputFiles[0].text)(M, M.exports, require);
const K = M.exports;

let kernel;
/** The OpenCascade kernel, started once. */
async function boot() {
  if (kernel) return kernel;
  const init = (await import("replicad-opencascadejs")).default;
  const oc = await init({ wasmBinary: fs.readFileSync(path.join(server, "node_modules", "replicad-opencascadejs", "dist", "replicad_single.wasm")) });
  kernel = new K.Kernel(oc);
  return kernel;
}

const pt = (x, y) => ({ type: "point", x, y });
/** A rectangle's entities: points <p>1..4 (counter-clockwise from x0,y0) and lines <p>a..d. */
const rect = (x0, y0, x1, y1, p) => ({
  [`${p}1`]: pt(x0, y0), [`${p}2`]: pt(x1, y0), [`${p}3`]: pt(x1, y1), [`${p}4`]: pt(x0, y1),
  [`${p}a`]: { type: "line", a: `${p}1`, b: `${p}2` }, [`${p}b`]: { type: "line", a: `${p}2`, b: `${p}3` }, [`${p}c`]: { type: "line", a: `${p}3`, b: `${p}4` }, [`${p}d`]: { type: "line", a: `${p}4`, b: `${p}1` },
});
const sketch = (id, entities, plane = { kind: "plane", plane: "top" }, constraints = {}) => ({ id, type: "sketch", name: id, suppressed: false, params: { plane, sketch: { version: 1, entities, constraints } } });
const extrude = (id, sk, o = {}) => ({ id, type: "extrude", name: id, suppressed: false, params: { profile: { sketch: sk, regions: null }, operation: "new", endType: "blind", depth: 10, flip: false, targets: [], ...o } });

module.exports = { K, boot, pt, rect, sketch, extrude, server };
