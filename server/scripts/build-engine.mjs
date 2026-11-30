// scripts/build-engine.mjs — unpacks KiCad's wasm board engine for the web editor.
//
// The engine (pcbnew/wasm_engine, the desktop's own C++ built with Emscripten by tools/wasm-engine) is built ahead
// of time and kept brotli-compressed in vendor/junction-engine, as vendor/ngspice is.  This writes it beside the
// other runtimes in static/dist/pyodide, which the server serves as /static/pyodide/ (src/pcm.rs).
import { brotliDecompressSync } from "node:zlib";
import { existsSync, mkdirSync, readFileSync, writeFileSync, copyFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const src = join(root, "vendor", "junction-engine"), out = join(root, "static", "dist", "pyodide");
if (!existsSync(join(src, "junction-engine.wasm.br"))) { console.log("build-engine: vendor/junction-engine has no engine; the web editor keeps its own checks"); process.exit(0); }
mkdirSync(out, { recursive: true });
// both forms: the server hands the compressed file to a browser that takes brotli (src/pcm.rs runtime), Node reads the plain one
for (const f of ["junction-engine.wasm", "junction-engine.js"]) { writeFileSync(join(out, f), brotliDecompressSync(readFileSync(join(src, f + ".br")))); copyFileSync(join(src, f + ".br"), join(out, f + ".br")); }
copyFileSync(join(src, "build-meta.json"), join(out, "junction-engine.json"));
console.log("build-engine:", readFileSync(join(src, "build-meta.json"), "utf8").trim());
// the schematic half (eeschema/wasm_engine): netlists, BOM, plots, ERC and imports
if (existsSync(join(src, "junction-sch-engine.wasm.br"))) {
  for (const f of ["junction-sch-engine.wasm", "junction-sch-engine.js"]) { writeFileSync(join(out, f), brotliDecompressSync(readFileSync(join(src, f + ".br")))); copyFileSync(join(src, f + ".br"), join(out, f + ".br")); }
  copyFileSync(join(src, "sch-build-meta.json"), join(out, "junction-sch-engine.json"));
  console.log("build-engine:", readFileSync(join(src, "sch-build-meta.json"), "utf8").trim());
}
