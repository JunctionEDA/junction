// node server/static/tests/engine-sync.test.js — the live-sync bridge between the web editor's document and KiCad's
// wasm engine (pcbnew/wasm_engine).
//
// The editor keeps the engine's BOARD in step by handing it every change its own document takes (engine/bridge.ts).
// This drives both from the same script of edits on real boards and checks, after every batch, that
//   1. the engine took every change (none refused),
//   2. every touched item reads back from the engine as the document holds it (same s-expression, numbers to 1 nm),
//      and removed items are gone,
//   3. the engine's item counts match the document's,
//   4. a DRC of the live board equals a DRC of the same board loaded fresh from the engine's own save.
// Skipped (exit 0) when the engine is not built: static/dist/pyodide/junction-engine.{js,wasm}, or JX_ENGINE_DIR.
"use strict";
const fs = require("fs"), path = require("path"), assert = require("assert");
process.env.JX_ENGINE_DIR = process.env.JX_ENGINE_DIR || path.join(__dirname, "..", "dist", "pyodide");
const ENG = require(path.join(__dirname, "..", "..", "..", "tools", "wasm-engine", "compare", "engine.cjs"));
if (!ENG.available()) { console.log("engine-sync: the wasm engine is not built here; skipped"); process.exit(0); }
require(path.join(__dirname, "..", "kicad-canvas.js"));
const K = globalThis.KiCadCanvas;

const REPO = path.join(__dirname, "..", "..", "..");
const BOARDS = (process.env.JX_SYNC_BOARDS ? process.env.JX_SYNC_BOARDS.split(":") : [
  "demos/pic_programmer/pic_programmer.kicad_pcb",
  "demos/stickhub/StickHub.kicad_pcb",
  "demos/video/video.kicad_pcb",
]).map((b) => (path.isAbsolute(b) ? b : path.join(REPO, b))).filter((b) => fs.existsSync(b));

// a small deterministic generator, so a failure can be replayed
let seed = 12345; const rnd = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; };
const pick = (a) => a[Math.floor(rnd() * a.length)];
const hex = (n) => { let o = ""; for (let i = 0; i < n; i++) o += Math.floor(rnd() * 16).toString(16); return o; };
const uuid = () => `${hex(8)}-${hex(4)}-4${hex(3)}-a${hex(3)}-${hex(12)}`;

/** Shift every (at|start|end|mid|center x y …) of a node tree by (dx, dy). */
function shift(node, dx, dy) {
  if (!Array.isArray(node)) return;
  if (["at", "start", "end", "mid", "center"].includes(node[0]) && typeof node[1] === "number" && typeof node[2] === "number") { node[1] = +(node[1] + dx).toFixed(6); node[2] = +(node[2] + dy).toFixed(6); return; }
  if (node[0] === "xy" && typeof node[1] === "number") { node[1] = +(node[1] + dx).toFixed(6); node[2] = +(node[2] + dy).toFixed(6); return; }
  for (const c of node) shift(c, dx, dy);
}
/** Two s-expressions equal up to number formatting (1 nm) and the keys the two writers order or default differently. */
function same(a, b, where) {
  if (Array.isArray(a) !== Array.isArray(b)) return `${where}: list vs atom (${JSON.stringify(a).slice(0, 60)} / ${JSON.stringify(b).slice(0, 60)})`;
  if (!Array.isArray(a)) {
    if (typeof a === "number" || typeof b === "number") return Math.abs(Number(a) - Number(b)) <= 1.5e-6 ? null : `${where}: ${a} != ${b}`;
    return String(a) === String(b) ? null : `${where}: ${a} != ${b}`;
  }
  return null;
}
const SKIP = new Set(["tstamp", "generator", "generator_version", "version", "render_cache", "filled_polygon", "fill_segments", "teardrops", "embedded_fonts", "sheetname", "sheetfile", "unlocked", "hide", "uuid_placeholder"]);
/** The geometry-bearing leaves of an item, as "path = value" lines, for a comparison that ignores child order. */
function leaves(node, pre, out) {
  if (!Array.isArray(node)) return;
  const key = String(node[0]); if (SKIP.has(key)) return;
  const atoms = node.slice(1).filter((c) => !Array.isArray(c)), lists = node.slice(1).filter(Array.isArray);
  const p = pre + "/" + key;
  if (atoms.length) out.push(p + " = " + atoms.map((v) => (typeof v === "number" ? (Math.round(v * 1e6) / 1e6).toString() : String(v))).join(" "));
  for (const c of lists) leaves(c, p, out);
}
function geometry(sexpr) {
  const root = K.parse(sexpr); const body = root && root[0] === "kicad_pcb" ? root.slice(1).filter((c) => Array.isArray(c) && !SKIP.has(c[0]) && c[0] !== "net")[0] : root;
  const out = []; leaves(body, "", out); return out.sort();
}
/** What must agree between the document's item and the engine's: where it is, its layer(s), net, size and identity. */
const CORE = /\/(at|start|end|mid|center|layer|layers|net|width|size|drill|uuid|xy|angle)\b.* = /;
/** `nets` maps the net numbers of an older file to names (KiCad writes names now); a footprint's place is (at x y r)
 *  in the files the web writes and (transform (translate x y) (rotate r) …) in the newest format KiCad writes. */
function coreOf(sexpr, nets) {
  const out = []; let tr = null, rot = "0"; const points = [];
  for (const l of geometry(sexpr)) {
    if (/\/(effects|font|stroke|model|property|fp_text)\//.test(l)) continue;
    let m;
    if ((m = /^\/footprint\/transform\/translate = (.*)$/.exec(l))) { tr = m[1]; continue; }
    if ((m = /^\/footprint\/transform\/rotate = (.*)$/.exec(l))) { rot = m[1]; continue; }
    if (/^\/footprint\/transform\//.test(l)) continue;
    if ((m = /^\/footprint\/at = (\S+) (\S+)(?: (\S+))?$/.exec(l))) { out.push(`/footprint/at = ${m[1]} ${m[2]} ${m[3] || "0"}`); continue; }
    if ((m = /^(.*\/net) = (\d+)(?: (.*))?$/.exec(l))) { out.push(`${m[1]} = ${m[3] !== undefined ? m[3] : (nets && nets.get(+m[2])) || ""}`); continue; }
    if ((m = /^\/footprint\/point\/at = (\S+) (\S+)$/.exec(l))) { points.push([+m[1], +m[2]]); continue; }
    if (CORE.test(l)) out.push(l);
  }
  if (tr !== null) out.push(`/footprint/at = ${tr} ${rot}`);
  // a footprint's points: board frame below 20260616 (what the web writes), footprint frame from then on
  const [tx, ty] = tr !== null ? tr.split(" ").map(Number) : [0, 0], a = tr !== null ? (+rot * Math.PI) / 180 : 0;
  for (const [x, y] of points) out.push(`/footprint/point/at = ${(tx + x * Math.cos(a) + y * Math.sin(a)).toFixed(5)} ${(ty - x * Math.sin(a) + y * Math.cos(a)).toFixed(5)}`);
  return [...new Set(out)].sort();   // KiCad drops a polygon corner written twice in a row
}

function docCounts(doc) { const c = { footprints: 0, tracks: 0, zones: 0 }; for (const it of doc.items.values()) { if (it.kind === "footprint") c.footprints++; else if (it.kind === "segment" || it.kind === "via" || it.kind === "arc") c.tracks++; else if (it.kind === "zone") c.zones++; } return c; }

let passed = 0, failed = 0;
const ok = (name) => { passed++; console.log("  ok  ", name); };
const bad = (name, e) => { failed++; console.error("FAIL", name + ":", e && e.message || e); };

(async () => {
  if (!BOARDS.length) { console.log("engine-sync: no boards found; skipped"); process.exit(0); }
  const e = await ENG.open(), fresh = await ENG.open();
  for (const file of BOARDS) {
    const name = path.basename(file); seed = +(process.env.JX_SEED || 12345);
    try {
      const text = fs.readFileSync(file, "utf8"), base = file.replace(/\.kicad_pcb$/, "");
      const side = { "board.kicad_pro": fs.existsSync(base + ".kicad_pro") ? fs.readFileSync(base + ".kicad_pro", "utf8") : null, "board.kicad_dru": fs.existsSync(base + ".kicad_dru") ? fs.readFileSync(base + ".kicad_dru", "utf8") : null };
      const doc = K.parseDoc(text, "kicad_pcb");
      e.load({ "board.kicad_pcb": text, ...side });
      const c0 = e.counts(), d0 = docCounts(doc);
      assert.deepStrictEqual({ footprints: c0.footprints, tracks: c0.tracks, zones: c0.zones }, d0, "counts after load");

      const touched = new Map();   // id → "live" | "gone"
      let refused = 0, sent = 0;
      for (let round = 0; round < 6; round++) {
        const items = [...doc.items.values()];
        const tracks = items.filter((it) => it.kind === "segment" || it.kind === "via" || it.kind === "arc");
        const fps = items.filter((it) => it.kind === "footprint");
        const gfx = items.filter((it) => /^gr_/.test(it.kind));
        const changes = [];
        const used = new Set();
        const take = (list) => { for (let k = 0; k < 8; k++) { const it = pick(list); if (it && !used.has(it.id)) { used.add(it.id); return it; } } return null; };
        // move tracks, vias and graphics
        for (let i = 0; i < 12 && tracks.length; i++) { const it = take(tracks); if (!it) continue; shift(it.node, +(rnd() * 0.4 - 0.2).toFixed(3), +(rnd() * 0.4 - 0.2).toFixed(3)); changes.push(K.replaceChange(doc, it)); touched.set(it.id, "live"); }
        for (let i = 0; i < 3 && gfx.length; i++) { const it = take(gfx); if (!it) continue; shift(it.node, 0.1, -0.1); changes.push(K.replaceChange(doc, it)); touched.set(it.id, "live"); }
        // move a footprint (its pads and texts move with it: only its own (at …) changes)
        for (let i = 0; i < 2 && fps.length; i++) { const it = take(fps); if (!it) continue; const at = K.kid(it.node, "at"); if (!at) continue; at[1] = +(at[1] + 0.25).toFixed(6); at[2] = +(at[2] - 0.25).toFixed(6); changes.push(K.replaceChange(doc, it)); touched.set(it.id, "live"); }
        // delete some tracks
        for (let i = 0; i < 4 && tracks.length; i++) { const it = take(tracks); if (!it) continue; changes.push(K.removeChange(it)); touched.set(it.id, "gone"); }
        // add copies of tracks under new ids
        for (let i = 0; i < 4 && tracks.length; i++) {
          const src = pick(tracks); if (!src || touched.get(src.id) === "gone") continue;
          const node = K.cloneNode(src.node); const u = K.kid(node, "uuid"); if (!u) continue; u[1] = uuid(); shift(node, 300, 0.3); // off the board: copies laid over other nets short them, and KiCad then connects arcs by heap order
          const it = K.createItem(doc, node); if (!it) continue; changes.push(K.addChange(doc, it)); touched.set(it.id, "live");
        }
        // the document takes them exactly as the editor's mutateDoc does; removals and replacements go through applyChange
        for (const c of changes) if (c.kind !== "ADDED") K.applyChange(doc, c, 1e6);
        const r = e.apply(JSON.parse(JSON.stringify(changes)));
        sent += changes.length; refused += r.failed.length;
        if (r.failed.length) console.error("   refused:", r.failed.slice(0, 3), changes.filter((c) => r.failed.includes(c.id)).map((c) => c.kind + " " + c.typeName).slice(0, 3));
      }
      assert.strictEqual(refused, 0, `${refused} of ${sent} changes refused`);

      let diffs = 0, first = "";
      for (const [id, state] of touched) {
        const got = e.item(id), it = doc.items.get(id);
        if (state === "gone" || !it) { if (got) { diffs++; first = first || `${id} should be gone`; } continue; }
        if (!got) { diffs++; first = first || `${id} (${it.kind}) missing in the engine`; continue; }
        const a = coreOf(K.serializeItem(doc, it), doc.nets), b = coreOf(got, null);
        if (a.join("\n") !== b.join("\n")) { diffs++; if (!first) { const sb = new Set(b), sa = new Set(a); first = `${id} (${it.kind}): doc-only ${JSON.stringify(a.filter((l) => !sb.has(l)).slice(0, 3))} engine-only ${JSON.stringify(b.filter((l) => !sa.has(l)).slice(0, 3))}`; } }
      }
      assert.strictEqual(diffs, 0, `${diffs} of ${touched.size} items differ; first: ${first}`);

      const c1 = e.counts(), d1 = docCounts(doc);
      assert.deepStrictEqual({ footprints: c1.footprints, tracks: c1.tracks, zones: c1.zones }, d1, "counts after the edits");

      const live = e.drc().report;
      fresh.load({ "board.kicad_pcb": e.save(), ...side });
      const cmp = ENG.compareReports(fresh.drc().report, live, { ratsnestByPos: true });
      assert.ok(cmp.identical, `DRC of the live board differs from a fresh load: fresh ${cmp.a}, live ${cmp.b}, same ${cmp.same}; FRESH ${cmp.onlyA.slice(0, 3).join(" || ")} LIVE ${cmp.onlyB.slice(0, 3).join(" || ")}`);
      ok(`${name}: ${sent} changes over ${touched.size} items, ${cmp.a} DRC markers identical to a fresh load`);
    } catch (err) { bad(name, err); }
  }
  console.log(`engine-sync: ${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((err) => { console.error(err); process.exit(1); });
