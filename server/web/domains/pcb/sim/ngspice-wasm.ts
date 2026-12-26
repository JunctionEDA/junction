// sim/ngspice-wasm — the one thing the simulator's copy of the netlist and of every library it includes needs before
// the WebAssembly ngspice (scripts/ngspice-wasm/build.sh, plugins/spice.ts) reads it: line ends.  A library saved
// with lone carriage returns reads as one line in a file system that does not translate them.  The build is ngspice
// 45.2 with XSPICE, as KiCad bundles it, so POLY sources (spice2poly) and model parameters a device does not have
// ("unrecognized parameter (x) - ignored") read as on the desktop.  The netlist KiCad's exporter writes (Export
// Netlist, Show SPICE Netlist) is left as it is.

/** A netlist or library with "\n" line ends. */
export function forWasmNgspice(text: string, _warn?: (message: string) => void): string {
  return text.replace(/\r\n?/g, "\n");
}

/** The files a netlist or library makes ngspice read, as ngspice's inp_readall does: `.include <file>` (`.inc`), and
 *  `.lib <file> <section>` (a `.lib <name>` alone opens a section of the library it is in), quoted or not. */
export function includedFiles(text: string): string[] {
  const out: string[] = [];
  for (const m of text.replace(/\r\n?/g, "\n").matchAll(/^[ \t]*\.(include|inc|lib)[ \t]+(?:"([^"]*)"|'([^']*)'|([^\s"']+))([ \t]+[^\s*;]+)?/gim)) {
    const p = m[2] ?? m[3] ?? m[4] ?? "";
    if (!p || (m[1].toLowerCase() === "lib" && !m[5])) continue;
    if (!out.includes(p)) out.push(p);
  }
  return out;
}
/** Where ngspice finds an included file (inp_pathresolve_at): an absolute path as it is, else relative to the folder
 *  of the file that includes it; "." and ".." folded. */
export function resolveIncluded(fromFile: string, p: string): string {
  if (p.startsWith("/")) return p;
  const parts = fromFile.split("/").slice(0, -1);
  for (const seg of p.split("/")) { if (seg === "" || seg === ".") continue; if (seg === "..") { if (parts.length > 1) parts.pop(); } else parts.push(seg); }
  const r = parts.join("/");
  return r.startsWith("/") ? r : "/" + r;
}
/** What this build cannot run (scripts/ngspice-wasm/README.md), said before a run instead of ngspice's own "no such
 *  command" or "dynamic linking not enabled": OSDI models (pre_osdi / osdi load native libraries), d_cosim (its
 *  Verilog / VHDL co-simulation libraries) and code model libraries of one's own (codemodel <lib>.cm). */
export function wasmUnsupported(text: string): string[] {
  const t = text.replace(/\r\n?/g, "\n"), out: string[] = [];
  if (/^[ \t]*(?:pre_)?osdi\b/im.test(t)) out.push("OSDI (Verilog-A) models cannot be loaded by the web simulator's ngspice: WebAssembly cannot load native libraries. Run this simulation in the desktop app.");
  if (/^[ \t]*\.model[ \t]+\S+[ \t]+d_cosim\b/im.test(t)) out.push("d_cosim (Verilog / VHDL co-simulation) is not part of the web simulator's ngspice. Run this simulation in the desktop app.");
  for (const m of t.matchAll(/^[ \t]*codemodel[ \t]+(\S+)/gim)) out.push(`Code model library '${m[1].replace(/^["']|["']$/g, "")}' cannot be loaded by the web simulator's ngspice; only its built-in libraries (analog, digital, spice2poly, xtradev, xtraevt, table, tlines) are available.`);
  return out;
}
