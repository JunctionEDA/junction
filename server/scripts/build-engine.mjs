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

// ---------------------------------------------------------------- the desktop's engine bundle
// The desktop runs the same two modules in its engine host (tools/engine-host, wasmtime).  wasmtime takes C++
// exceptions in the current encoding of the wasm exception-handling proposal (exnref) and not the older one the
// browser build still uses, so the host's copy goes through binaryen's translate-to-exnref pass, which rewrites
// only the try/catch instructions.  The .js files go along for their EM_ASM table.  manifest.json names every file
// by its SHA-256; the server signs it when it starts (src/engine_bundle.rs, ENGINE_SIGNING_KEY).
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { gzipSync, constants as zc } from "node:zlib";
{
  const pyo = out, dout = join(root, "static", "dist", "engine-desktop");
  const opt = join(root, "node_modules", ".bin", process.platform === "win32" ? "wasm-opt.cmd" : "wasm-opt");
  if (!existsSync(join(pyo, "junction-sch-engine.wasm"))) { console.log("build-engine: no schematic engine, so no desktop bundle"); process.exit(0); }
  if (!existsSync(opt)) { console.log("build-engine: binaryen is not installed (npm ci), so no desktop bundle"); process.exit(0); }
  mkdirSync(dout, { recursive: true });
  const FEATURES = ["--enable-exception-handling", "--enable-reference-types", "--enable-bulk-memory", "--enable-bulk-memory-opt", "--enable-nontrapping-float-to-int",
    "--enable-sign-ext", "--enable-mutable-globals", "--enable-multivalue", "--enable-threads", "--enable-simd", "--enable-call-indirect-overlong"];
  const files = {};
  for (const stem of ["junction-engine", "junction-sch-engine"]) {
    const r = spawnSync(opt, [...FEATURES, "--translate-to-exnref", join(pyo, stem + ".wasm"), "-o", join(dout, stem + ".wasm")], { stdio: "inherit" });
    if (r.status !== 0) { console.error("build-engine: wasm-opt failed on " + stem); process.exit(1); }
    copyFileSync(join(pyo, stem + ".js"), join(dout, stem + ".js"));
  }
  for (const f of ["junction-engine.js", "junction-engine.wasm", "junction-sch-engine.js", "junction-sch-engine.wasm"]) {
    const b = readFileSync(join(dout, f));
    files[f] = { sha256: createHash("sha256").update(b).digest("hex"), size: b.length };
    // served gzip-compressed to a desktop that asks for it (every curl can unpack gzip)
    writeFileSync(join(dout, f + ".gz"), gzipSync(b, { level: zc.Z_BEST_COMPRESSION }));
  }
  const meta = JSON.parse(readFileSync(join(src, "build-meta.json"), "utf8")), sch = JSON.parse(readFileSync(join(src, "sch-build-meta.json"), "utf8"));
  // the version names the engines' interfaces and the bytes of both modules
  const id = createHash("sha256").update(files["junction-engine.wasm"].sha256 + files["junction-sch-engine.wasm"].sha256).digest("hex").slice(0, 12);
  const manifest = { format: 1, version: `${meta.abi}.${sch.abi}-${id}`, abi: meta.abi, sch_abi: sch.abi, kicad: meta.kicad || "10.99.0",
    built: meta.built || "", files };
  writeFileSync(join(dout, "manifest.json"), JSON.stringify(manifest, null, 2));
  // the same name for the engines the server itself runs (engine/node.ts answers it as the engine build)
  writeFileSync(join(pyo, "engine-build.json"), JSON.stringify({ version: manifest.version, built: manifest.built }));
  console.log("build-engine: desktop bundle", manifest.version);
}
