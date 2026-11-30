// Loads the built engine module in node.  JX_ENGINE_DIR names the folder with junction-engine.js / .wasm
// (default: server/static/dist/pyodide, where `npm run build` unpacks it).
"use strict";
const fs = require("fs"), path = require("path");
const DIR = process.env.JX_ENGINE_DIR || path.join(__dirname, "..", "..", "..", "server", "static", "dist", "pyodide");
exports.available = () => fs.existsSync(path.join(DIR, "junction-engine.js")) && fs.existsSync(path.join(DIR, "junction-engine.wasm"));
exports.open = async () => {
  const make = require(path.join(DIR, "junction-engine.js"));
  const M = await make({ print: () => {}, printErr: (s) => { if (process.env.JX_VERBOSE) console.error("[engine]", s); } });
  M.FS.mkdirTree("/work"); M.FS.mkdirTree("/fonts");
  if (!M.ccall("jx_init", "number", ["number"], [1])) throw new Error("engine init failed");
  const str = (n, t = [], a = []) => M.ccall(n, "string", t, a);
  return {
    M,
    version: () => JSON.parse(str("jx_version")),
    /** files: { "board.kicad_pcb": text, "board.kicad_pro"?: text, "board.kicad_dru"?: text } */
    load(files) { for (const [n, t] of Object.entries(files)) if (t != null) M.FS.writeFile("/work/" + n, t); else if (M.FS.analyzePath("/work/" + n).exists) M.FS.unlink("/work/" + n); if (!M.ccall("jx_load", "number", ["string"], ["/work/board.kicad_pcb"])) throw new Error("load failed"); },
    /** Font files for the board's text, by path; call before load(). */
    fonts(paths) { for (const f of paths) M.FS.writeFile("/fonts/" + path.basename(f), fs.readFileSync(f)); M.ccall("jx_fonts_changed", null, [], []); },
    loadPath(file) { const base = file.replace(/\.kicad_pcb$/, ""), files = {}; for (const ext of ["kicad_pcb", "kicad_pro", "kicad_dru", "pro"]) files["board." + ext] = fs.existsSync(base + "." + ext) ? fs.readFileSync(base + "." + ext, "utf8") : null; this.load(files); },
    apply: (changes) => JSON.parse(str("jx_apply", ["string"], [JSON.stringify(changes)])),
    item: (id) => str("jx_item", ["string"], [id]),
    conn: (id) => str("jx_conn", ["string"], [id]),
    counts: () => JSON.parse(str("jx_counts")),
    /** One command of the interactive router (pcbnew/router/pns_headless_session.cpp). */
    route: (cmd) => JSON.parse(str("jx_route", ["string"], [JSON.stringify(cmd)])),
    ratsnest: () => JSON.parse(str("jx_ratsnest")),
    /** teardrops: rebuild them first, as kicad-cli --refill-zones does (the web editor rebuilds its own) */
    fill: (teardrops = true) => JSON.parse(str("jx_fill", ["number"], [teardrops ? 1 : 0])),
    zoneChanges: () => JSON.parse(str("jx_zone_changes")),
    drc(o = {}) { const s = JSON.parse(str("jx_drc", ["string", "number", "number"], ["/work/drc.json", o.allTrackErrors ? 1 : 0, 0])); return { summary: s, report: JSON.parse(M.FS.readFile("/work/drc.json", { encoding: "utf8" })) }; },
    save() { if (!M.ccall("jx_save", "number", ["string"], ["/work/out.kicad_pcb"])) throw new Error("save failed"); return M.FS.readFile("/work/out.kicad_pcb", { encoding: "utf8" }); },
  };
};
/** A DRC report as a multiset of markers (type, severity, description, items with positions). */
// opts.ratsnestByPos: a missing connection is keyed by where its marker sits, not by the two items it names.
// Where several items end on one point KiCad names whichever comes first in board order, and a board that
// took live edits holds its items in a different order than the same board loaded from its file.
// opts.byPos: items are keyed by position alone.  A KiCad 5 board carries no ids for some items and gets random
// ones on every load, and a few checks (skew) name whichever item of a net sits first in a pointer-ordered set, so
// two runs of the desktop itself differ in those ids.
exports.markerKeys = (report, opts = {}) => {
  const out = new Map();
  for (const sec of ["violations", "unconnected_items"]) for (const v of report[sec] || []) {
    if (v.type === "lib_footprint_issues" || v.type === "lib_footprint_mismatch") continue;
    // an outline marker names the board itself, whose id is made up on load when the file carries none
    const items = (v.items || []).map((i) => `${v.type === "invalid_outline" || opts.byPos ? "" : i.uuid || ""}@${(+i.pos.x).toFixed(4)},${(+i.pos.y).toFixed(4)}`).sort().join("|");
    const where = opts.ratsnestByPos && sec === "unconnected_items" && v.pos ? `@${(+v.pos.x).toFixed(4)},${(+v.pos.y).toFixed(4)}` : items;
    const k = [v.type, v.severity, v.description, where].join("\t");
    out.set(k, (out.get(k) || 0) + 1);
  }
  return out;
};
exports.compareReports = (a, b, opts) => {
  const A = exports.markerKeys(a, opts), B = exports.markerKeys(b, opts); let same = 0, onlyA = [], onlyB = [];
  for (const [k, n] of A) { const m = B.get(k) || 0; same += Math.min(n, m); if (n > m) onlyA.push(k); }
  for (const [k, n] of B) { const m = A.get(k) || 0; if (n > m) onlyB.push(k); }
  const total = (M) => [...M.values()].reduce((x, y) => x + y, 0);
  const identical = onlyA.length === 0 && onlyB.length === 0;
  const identicalByPos = identical || (!(opts && opts.byPos) && exports.compareReports(a, b, { ...opts, byPos: true }).identical);
  return { a: total(A), b: total(B), same, onlyA, onlyB, identical, identicalByPos };
};
