// node tools/wasm-engine/compare/bom-compare.cjs [board.kicad_pcb ...] — the vendor BOM in the C++ core
// (common/collab/vendor_bom.cpp, analysis kind vendor_bom, run by the native engine twin junction_engine) against the
// web editor's TypeScript (server/web/domains/pcb/parts: bom.ts, lifecycle.ts, bom-checks.ts, supply.ts, bundled here
// with esbuild).
//
//   synthetic   RUNS random BOMs (seeded): lines with vendor parts, fetch errors, part choices, values, footprints and
//               offers from four distributors in several currencies; every line's health, the totals, risk counts and
//               text, the checks, both CSV files, the quote items, the supply summary, the alternates ranked for a
//               line, the fields that switch a line, the lifecycle wordings and Part Choices parsing
//   boards      each board's lines (bom.ts collect on the footprints) and the whole answer on them
//
//   RUNS=n            synthetic BOMs (default 400)      SEED=n   the first seed (default 1)
//   JX_ENGINE_BIN     the native twin (default build/pcbnew/junction_engine)
"use strict";
const fs = require("fs"), path = require("path"), os = require("os"), { spawnSync } = require("child_process");
const ROOT = path.join(__dirname, "..", "..", "..");
const BIN = process.env.JX_ENGINE_BIN || path.join(ROOT, "build", "pcbnew", "junction_engine");
const RUNS = +(process.env.RUNS || 400), SEED = +(process.env.SEED || 1);

const P = path.join(ROOT, "server", "web", "domains", "pcb", "parts");
const entry = path.join(os.tmpdir(), "jx-bom-entry.ts"), out = path.join(os.tmpdir(), "jx-bom.cjs");
fs.writeFileSync(entry, ["bom", "lifecycle", "bom-checks", "supply"].map((m) => `export * from ${JSON.stringify(path.join(P, m + ".ts"))};`).join("\n") + "\n");
const esb = spawnSync(path.join(ROOT, "server", "node_modules", ".bin", "esbuild"), [entry, "--bundle", "--platform=node", "--format=cjs", "--log-level=error", `--outfile=${out}`], { encoding: "utf8" });
if (esb.status !== 0) throw new Error("esbuild: " + esb.stderr);
const T = require(out);

function native(board, requests) {
  if (process.env.JX_BOM_BIN) {   // a bare driver of vendor_bom.cpp (one request per line, no board): the synthetic part only
    const p = spawnSync(process.env.JX_BOM_BIN, [], { input: requests.map((r) => JSON.stringify(r)).join("\n") + "\n", encoding: "utf8", maxBuffer: 1 << 30 });
    return p.stdout.trim().split("\n").map((l) => JSON.parse(l));
  }
  const lines = [JSON.stringify({ fn: "load", path: path.resolve(board) }), ...requests.map((r) => JSON.stringify({ fn: "analysis", request: { kind: "vendor_bom", ...r } }))];
  const p = spawnSync(BIN, [], { input: lines.join("\n") + "\n", encoding: "utf8", maxBuffer: 1 << 30, env: { ...process.env, LC_ALL: "C.UTF-8" } });
  if (p.status !== 0 && !p.stdout) throw new Error("engine failed: " + (p.stderr || "").slice(-2000));
  const o = p.stdout.trim().split("\n").filter((l) => l.startsWith("{") || /^\d+$/.test(l));
  if (o[0] !== "1") throw new Error("engine could not load " + board + ": " + o[0]);
  return o.slice(1).map((l) => JSON.parse(l));
}

let fails = 0, checks = 0;
const diff = (msg) => { fails++; if (fails < 300) console.log("    DIFF " + msg); };
// numbers within a part in a billion (sums of prices in another order), else exactly; objects by key
function same(a, b, where) {
  checks++;
  const walk = (x, y, at) => {
    if (typeof x === "number" && typeof y === "number") { if (Math.abs(x - y) > 1e-9 * Math.max(1, Math.abs(x))) { diff(`${where}${at}: ts ${x} / c++ ${y}`); return false; } return true; }
    if (x === null || y === null || typeof x !== "object" || typeof y !== "object") { if (x !== y && !(x === undefined && y === null) && !(x === null && y === undefined)) { diff(`${where}${at}: ts ${JSON.stringify(x)} / c++ ${JSON.stringify(y)}`); return false; } return true; }
    if (Array.isArray(x) !== Array.isArray(y)) { diff(`${where}${at}: array / object`); return false; }
    if (Array.isArray(x)) { if (x.length !== y.length) { diff(`${where}${at}: ${x.length} / ${y.length} entries\n      ts  ${JSON.stringify(x).slice(0, 400)}\n      c++ ${JSON.stringify(y).slice(0, 400)}`); return false; } return x.every((v, i) => walk(v, y[i], `${at}[${i}]`)); }
    const keys = new Set([...Object.keys(x), ...Object.keys(y)]);
    for (const k of keys) if (!walk(x[k], y[k], `${at}.${k}`)) return false;
    return true;
  };
  return walk(a, b, "");
}

// ------------------------------------------------------------------ the TypeScript side of one request

function tsAnswer(req, lines) {
  const boards = Math.max(1, req.boards || 1);
  if (req.parts) for (const l of lines) { if (!l.vendor) continue; const p = req.parts[`${l.vendor}:${l.vendorId}`]; if (!p) continue; if (p.error) l.err = p.error; else l.part = p; }
  const counts = T.riskCounts(lines.map((l) => ({ part: l.part, need: l.refs.length * boards })));
  const o = { lines, health: lines.map((l) => T.partHealth(l.part, l.refs.length * boards)), totals: T.totals(lines, boards), risk_counts: counts, risk_text: T.riskText(counts),
    checks: T.bomChecks(lines, boards), jlc_csv: T.jlcCsv(lines), full_csv: T.fullCsv(lines, boards), quote_items: T.quoteItems(lines) };
  if (req.quotes) o.supply = T.summarize(lines.map((l) => ({ key: l.key, need: l.refs.length * boards, alternates: T.parseChoices(l.choices).length, chosen: !!(l.vendor || l.mpn) })), req.quotes);
  if (req.rank && lines[req.rank.line]) { o.alternate_query = T.alternateQuery(lines[req.rank.line]); o.ranked = T.rankAlternates(lines[req.rank.line], req.rank.hits, boards); }
  if (req.switch && lines[req.switch.line]) o.switched = T.switchFields(lines[req.switch.line], req.switch.fields, req.switch.next);
  if (req.lifecycles) o.lifecycles = req.lifecycles.map(T.lifecycleOf);
  if (typeof req.choices === "string") o.parsed_choices = T.parseChoices(req.choices);
  return o;
}

// ------------------------------------------------------------------ random BOMs

function rng(seed) { let s = seed >>> 0 || 1; return () => { s ^= s << 13; s >>>= 0; s ^= s >>> 17; s ^= s << 5; s >>>= 0; return s / 4294967296; }; }
function synthetic(seed) {
  const r = rng(seed * 7919 + 13), pick = (a) => a[Math.floor(r() * a.length)], int = (a, b) => a + Math.floor(r() * (b - a + 1));
  const VENDORS = [["lcsc", "LCSC"], ["mouser", "Mouser"], ["digikey", "DigiKey"], ["farnell", "Farnell"]];
  const LIFE = ["", "Active", "Not For New Designs", "Last Time Buy", "Obsolete", "End of Life", "NO_LONGER_STOCKED", "NO_LONGER_MANUFACTURED", "STOCKED", "Preliminary", "New Product", "Discontinued at Digi-Key", "DIRECT_SHIP", "eol", "NRND", "sample", "weird"];
  const CUR = ["USD", "USD", "EUR", "GBP", "CNY", "JPY", "XYZ", ""];
  const SIZES = ["0402", "0603", "0805", "1206", ""];
  const values = ["10k", "100nF", "4.7µF", "1kΩ", "220 Ohm", "", "~", "STM32F103", "10K", "100nf"];
  const offer = (vendor) => ({ vendor: vendor[0], vendor_name: r() < 0.9 ? vendor[1] : "", vendor_id: "X" + int(1, 999), mpn: "MPN" + int(1, 30), manufacturer: "Maker", description: "a part, with \"quotes\"", package: pick(SIZES) + (r() < 0.3 ? " (1005 Metric)" : ""), category: "", datasheet: r() < 0.5 ? "https://x/ds.pdf" : "", image: "", url: "", stock: r() < 0.15 ? null : int(0, 5) * Math.pow(10, int(0, 5)), prices: Array.from({ length: int(0, 4) }, () => ({ qty: pick([1, 10, 100, 1000, 0, -1]), price: r() < 0.05 ? 0 : +(r() * 3).toFixed(int(1, 5)), currency: pick(CUR) })), attributes: {}, assembly: "", lifecycle: pick(LIFE), lead_weeks: r() < 0.5 ? null : pick([0, 4, 9, 13, 27, 52]) });
  const n = int(0, 14); const lines = []; const parts = {}; const quotes = [];
  for (let i = 0; i < n; i++) {
    const v = r() < 0.75 ? pick(VENDORS) : null; const vid = v ? (v[0] === "lcsc" ? "C" : "P") + int(1, 40) : "";
    const refs = Array.from({ length: int(1, 6) }, () => pick(["R", "C", "U", "L", "D", "FB", "J"]) + int(1, 120));
    const sz = pick(SIZES); const fp = r() < 0.2 ? "" : pick(["Resistor_SMD:R_", "Capacitor_SMD:C_", "Lib:X_"]) + (sz ? sz + "_1005Metric" : "SOIC-8");
    const mpn = r() < 0.6 ? "MPN" + int(1, 30) : "";
    const choices = r() < 0.4 ? pick(["Mouser:603-RC0402; DigiKey:311-10.0K", "MPN:ERJ-2RKF", "LCSC:C25744\nfoo", "jlc=C1; ~ ;MPN:X", "Unknown:abc", "MPN:" + mpn]) : undefined;
    const line = { key: v ? `${v[0]}:${vid}` : `?${pick(values)}|${fp}|${mpn}`, refs: [...new Set(refs)].sort((a, b) => a.localeCompare(b, "en", { numeric: true })), ids: [], value: pick(values), footprint: fp, vendor: v ? v[0] : null, vendorId: vid, mpn, manufacturer: r() < 0.5 ? "Maker" : "", part: null, err: "", loading: false, elsewhere: [], ...(choices ? { choices } : {}), fields: {} };
    lines.push(line);
    if (v && r() < 0.85) parts[`${v[0]}:${vid}`] = r() < 0.1 ? { error: "not found at " + v[1] } : offer(v);
    if (r() < 0.8) quotes.push({ key: line.key, mpn, manufacturer: "", offers: Array.from({ length: int(0, 5) }, () => offer(pick(VENDORS))), errors: [] });
  }
  const hits = Array.from({ length: int(0, 10) }, () => offer(pick(VENDORS)));
  return { boards: pick([1, 1, 2, 5, 10, 100, 1000]), lines, parts, quotes, rank: { line: 0, hits }, switch: { line: n ? int(0, n - 1) : 0, fields: { LCSC: "C99", MPN: "NEW1", Manufacturer: "Maker" }, next: { vendor: "lcsc", id: "C99", mpn: "NEW1" } },
    lifecycles: LIFE.concat(["End-of-Life", "not recommended", "last_time_buy", "  Obsolete  "]), choices: pick(["a; b", "Mouser:1;digi-key=2\nMPN: 3", "", "~"]) };
}

// ------------------------------------------------------------------ run

const boards = process.env.JX_BOM_BIN ? [] : process.argv.slice(2);
const anchor = boards[0] || path.join(ROOT, "demos", "pic_programmer", "pic_programmer.kicad_pcb");
console.log(`synthetic: ${RUNS} BOMs from seed ${SEED}`);
const reqs = Array.from({ length: RUNS }, (_, i) => synthetic(SEED + i));
const cpp = native(anchor, reqs);
reqs.forEach((req, i) => {
  const ts = tsAnswer(JSON.parse(JSON.stringify(req)), JSON.parse(JSON.stringify(req.lines)));
  const c = cpp[i]; if (c.error) { checks++; diff(`seed ${SEED + i}: c++ error ${c.error}`); return; }
  for (const k of Object.keys(ts)) same(ts[k], c[k], `seed ${SEED + i} ${k}`);
});

require(path.join(ROOT, "server", "static", "kicad-canvas.js"));
const K = globalThis.KiCadCanvas;
for (const b of boards) {
  const doc = K.parseDoc(fs.readFileSync(b, "utf8"), "kicad_pcb");
  const lines = T.collect(K, doc, false);
  const [c] = native(b, [{ boards: 3 }]);
  console.log(`  ${path.basename(b)}: ${lines.length} lines / c++ ${c.lines ? c.lines.length : c.error}`);
  // the fields object: the same names and values (the order of an object's keys is not a BOM matter)
  same(lines.map((l) => ({ ...l, fields: undefined })), (c.lines || []).map((l) => ({ ...l, fields: undefined })), `${path.basename(b)} lines`);
  // KiCad does not keep ki_fp_filters or a footprint's "Footprint" property as fields, and it names the
  // free texts of KiCad 5 boards FieldN; the web reads the raw property nodes. Neither feeds a BOM line.
  const kept = (f) => Object.fromEntries(Object.entries(f || {}).filter(([k]) => !/^ki_|^Footprint$|^Field\d+$/.test(k)));
  same(lines.map((l) => kept(l.fields)), (c.lines || []).map((l) => kept(l.fields)), `${path.basename(b)} fields`);
  const ts = tsAnswer({ boards: 3 }, lines);
  for (const k of Object.keys(ts)) if (k !== "lines") same(ts[k], c[k], `${path.basename(b)} ${k}`);
}

console.log(`\n${checks} checks, ${fails} difference${fails === 1 ? "" : "s"}`);
process.exit(fails ? 1 : 0);
