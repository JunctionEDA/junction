// node tools/wasm-engine/compare/reuse-price-test.cjs — Reuse Past Layout and the price chip, on the native engine
// twin junction_engine (the same C++ the wasm engine runs).
//
//   price    RUNS random quote lines (seeded) for parts with every kind of part field: analysis kind price_chip
//            (VENDOR_BOM::PriceChip, common/collab/vendor_bom.cpp) against the web editor's twin
//            (server/web/domains/pcb/parts/price-chip.ts, bundled here with esbuild), field by field
//   reuse    a source board with a 10-pad chip, two decoupling capacitors and their tracks and a via; a target board
//            with the same chip turned 180 degrees and its capacitors elsewhere: analysis kind layout_reuse finds the
//            layout, matches each capacitor by the chip pin it is wired to (not by its reference), puts it where the
//            source had it turned with the chip, and brings the tracks and via along; the same chip on the back
//            mirrors the layout; a template from an earlier answer applies the same plan
//
//   RUNS=n   random price lines (default 300)      JX_ENGINE_BIN   the native twin (default build/pcbnew/junction_engine)
"use strict";
const fs = require("fs"), path = require("path"), os = require("os"), assert = require("assert/strict"), { spawnSync } = require("child_process");
const ROOT = path.join(__dirname, "..", "..", "..");
const BIN = process.env.JX_ENGINE_BIN || path.join(ROOT, "build", "pcbnew", "junction_engine");
const RUNS = +(process.env.RUNS || 300);

const entry = path.join(os.tmpdir(), "jx-price-entry.ts"), out = path.join(os.tmpdir(), "jx-price.cjs");
fs.writeFileSync(entry, `export * from ${JSON.stringify(path.join(ROOT, "server", "web", "domains", "pcb", "parts", "price-chip.ts"))};\n`);
const esb = spawnSync(path.join(ROOT, "server", "node_modules", ".bin", "esbuild"), [entry, "--bundle", "--platform=node", "--format=cjs", "--log-level=error", `--outfile=${out}`], { encoding: "utf8" });
if (esb.status !== 0) throw new Error("esbuild: " + esb.stderr);
const T = require(out);

function engine(board, requests) {
  const file = path.join(os.tmpdir(), `jx-reuse-${process.pid}.kicad_pcb`); fs.writeFileSync(file, board);
  const lines = [JSON.stringify({ fn: "load", path: file }), ...requests.map((r) => JSON.stringify({ fn: "analysis", request: r }))];
  const p = spawnSync(BIN, [], { input: lines.join("\n") + "\n", encoding: "utf8", maxBuffer: 1 << 30, env: { ...process.env, LC_ALL: "C.UTF-8" } });
  if (p.status !== 0 && !p.stdout) throw new Error("engine failed: " + (p.stderr || "").slice(-2000));
  const o = p.stdout.trim().split("\n").filter((l) => l.startsWith("{") || /^\d+$/.test(l));
  if (o[0] !== "1") throw new Error("engine could not load the board: " + o[0] + "\n" + (p.stderr || "").slice(-1500));
  return o.slice(1).map((l) => JSON.parse(l));
}

let passed = 0, failed = 0;
function test(name, fn) { try { fn(); passed++; console.log("ok   " + name); } catch (e) { failed++; console.log("FAIL " + name + "\n     " + String(e && e.stack || e).split("\n").slice(0, 8).join("\n     ")); } }
const near = (a, b, eps = 1e-3, what = "") => assert.ok(Math.abs(a - b) <= eps, `${what} ${a} is not ${b}`);

// ------------------------------------------------------------------ boards
let uid = 1;
const U = () => `00000000-0000-4000-8000-${String(uid++).padStart(12, "0")}`;
const prop = (k, v, hide = true) => `(property "${k}" "${v}" (at 0 0 0) (layer "F.Fab")${hide ? " (hide yes)" : ""} (uuid "${U()}") (effects (font (size 1 1) (thickness 0.15))))`;
function chip(ref, x, y, rot, layer, nets) {
  // ten pads: 1-5 down the left at x -2.5, 6-10 up the right at x 2.5, 1 mm apart
  const L = layer === "B.Cu" ? "B" : "F";
  const pads = [];
  for (let i = 0; i < 10; i++) {
    // a footprint on the back is stored flipped (left for right), as KiCad saves it
    const px = (i < 5 ? -2.5 : 2.5) * (layer === "B.Cu" ? -1 : 1), py = i < 5 ? -2 + i : 2 - (i - 5);
    const n = nets[i + 1];
    pads.push(`(pad "${i + 1}" smd rect (at ${px} ${py} ${rot}) (size 0.8 0.5) (layers "${L}.Cu" "${L}.Mask")${n ? ` (net ${n[0]} "${n[1]}")` : ""} (uuid "${U()}"))`);
  }
  return `(footprint "Package_SO:TEST-10" (layer "${layer}") (uuid "${U()}") (at ${x} ${y} ${rot}) ${prop("Reference", ref, false)} ${prop("Value", "CHIP")} (attr smd) ${pads.join(" ")})`;
}
function cap(ref, x, y, rot, layer, n1, n2, extra = "") {
  const L = layer === "B.Cu" ? "B" : "F";
  const pad = (num, px, n) => `(pad "${num}" smd rect (at ${px} 0 ${rot}) (size 0.6 0.6) (layers "${L}.Cu" "${L}.Mask")${n ? ` (net ${n[0]} "${n[1]}")` : ""} (uuid "${U()}"))`;
  return `(footprint "Capacitor_SMD:C_0402_1005Metric" (layer "${layer}") (uuid "${U()}") (at ${x} ${y} ${rot}) ${prop("Reference", ref, false)} ${prop("Value", "100n")} ${extra} (attr smd) ${pad("1", -0.5, n1)} ${pad("2", 0.5, n2)})`;
}
const seg = (a, b, layer, n) => `(segment (start ${a[0]} ${a[1]}) (end ${b[0]} ${b[1]}) (width 0.25) (layer "${layer}") (net ${n[0]}) (uuid "${U()}"))`;
const via = (p, n) => `(via (at ${p[0]} ${p[1]}) (size 0.6) (drill 0.3) (layers "F.Cu" "B.Cu") (net ${n[0]}) (uuid "${U()}"))`;
const NETS = { VCC: [1, "VCC"], V2: [2, "V2"], GND: [3, "GND"], SIG: [4, "SIG"] };
const board = (body) => `(kicad_pcb (version 20241229) (generator "pcbnew") (generator_version "9.0")
  (general (thickness 1.6)) (paper "A4")
  (layers (0 "F.Cu" signal) (2 "B.Cu" signal) (5 "F.SilkS" user "F.Silkscreen") (7 "B.SilkS" user "B.Silkscreen") (1 "F.Mask" user) (3 "B.Mask" user) (25 "Edge.Cuts" user) (35 "F.Fab" user) (37 "B.Fab" user))
  (setup (pad_to_mask_clearance 0))
  (net 0 "") (net 1 "VCC") (net 2 "V2") (net 3 "GND") (net 4 "SIG")
  (gr_rect (start 0 0) (end 100 80) (stroke (width 0.1) (type default)) (fill no) (layer "Edge.Cuts") (uuid "${U()}"))
  ${body}
)
`;
const chipNets = { 1: NETS.VCC, 2: NETS.GND, 3: NETS.SIG, 6: NETS.V2, 7: NETS.GND };

// ------------------------------------------------------------------ price chip
let seed = 7; const r = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
const int = (a, b) => a + Math.floor(r() * (b - a + 1)), pick = (a) => a[Math.floor(r() * a.length)];
const VENDORS = [["lcsc", "LCSC"], ["mouser", "Mouser"], ["digikey", "DigiKey"], ["farnell", "Farnell"]];
const offer = (v) => ({ vendor: v[0], vendor_name: r() < 0.9 ? v[1] : "", vendor_id: "X" + int(1, 999), mpn: "MPN" + int(1, 30), manufacturer: "Maker", url: r() < 0.5 ? "https://x/p" : "", stock: r() < 0.15 ? null : int(0, 5) * Math.pow(10, int(0, 5)),
  prices: Array.from({ length: int(0, 4) }, () => ({ qty: pick([1, 10, 100, 1000, 0]), price: r() < 0.05 ? 0 : +(r() * 30).toFixed(int(1, 5)), currency: pick(["USD", "USD", "EUR", "GBP", "CNY", "CAD", "SEK"]) })),
  lifecycle: pick(["", "Active", "NRND", "Obsolete", "Last Time Buy", "Preliminary"]), lead_weeks: r() < 0.5 ? null : pick([0, 4, 9, 13, 27, 52]) });
const FIELD_SETS = [
  {}, { MPN: "GRM155R71C104KA88D", Manufacturer: "Murata" }, { LCSC: "C1525" }, { "Mouser": "81-GRM155R71C104KA8D" }, { MPN: "X1", LCSC: "c99" },
  { MPN: "X2", "Part Choices": "LCSC:C25804; MPN:RC0603FR-0710KL" }, { DigiKey: "490-1234-1-ND", Manufacturer: "Murata" }, { Farnell: "123456" },
];

test("price chip: the engine's price_chip and the web editor's twin agree on every field", () => {
  const caps = FIELD_SETS.map((f, i) => cap(`C${i + 1}`, 10 + i * 3, 10, 0, "F.Cu", null, null, Object.entries(f).map(([k, v]) => prop(k, v)).join(" ")));
  caps.push(cap("C20", 10, 20, 0, "F.Cu", null, null, prop("MPN", "GRM155R71C104KA88D") + " " + prop("Manufacturer", "Murata")));   // a second of C2's part: qty 2
  const reqs = [], ts = [];
  for (let n = 0; n < RUNS; n++) {
    const i = int(0, FIELD_SETS.length - 1), ref = `C${i + 1}`;
    const line = r() < 0.1 ? undefined : { key: "chip", mpn: r() < 0.5 ? "" : "Q" + n, manufacturer: r() < 0.5 ? "" : "M", offers: Array.from({ length: int(0, 5) }, () => offer(pick(VENDORS))), errors: [] };
    const qty = r() < 0.5 ? 0 : int(1, 5000), boards = int(1, 20);
    reqs.push({ kind: "price_chip", ref, ...(line ? { quote: { lines: [line] } } : {}), qty, boards });
    const fields = { Reference: ref, Value: "100n", Footprint: "Capacitor_SMD:C_0402_1005Metric", Datasheet: "", Description: "", ...FIELD_SETS[i] };
    const count = ref === "C2" ? 2 : 1;
    ts.push(T.priceChip(fields, line, qty > 0 ? qty : count * boards));
  }
  const got = engine(board(caps.join("\n  ")), reqs);
  let bad = 0;
  got.forEach((g, n) => {
    delete g.ref;
    const a = JSON.parse(JSON.stringify(ts[n]));
    const walk = (x, y, at) => {
      if (typeof x === "number" && typeof y === "number") return Math.abs(x - y) <= 1e-9 * Math.max(1, Math.abs(x)) ? true : (console.log(`    run ${n}${at}: ts ${x} / c++ ${y}`), false);
      if (x === undefined && y === null || x === null && y === undefined) return true;
      if (x === null || y === null || typeof x !== "object" || typeof y !== "object") return x === y ? true : (console.log(`    run ${n}${at}: ts ${JSON.stringify(x)} / c++ ${JSON.stringify(y)}`), false);
      for (const k of new Set([...Object.keys(x), ...Object.keys(y)])) if (!walk(x[k], y[k], `${at}.${k}`)) return false;
      return true;
    };
    if (!walk(a, g, "")) bad++;
  });
  assert.equal(bad, 0, `${bad} of ${RUNS} chips differ`);
  const states = new Set(got.map((g) => g.state));
  for (const s of ["none", "ask", "unpriced", "priced"]) assert.ok(states.has(s), `no ${s} chip among the runs`);
  assert.equal(T.moneyText(0.0123, "usd"), "$0.0123"); assert.equal(T.moneyText(1.5, "EUR"), "€1.500"); assert.equal(T.moneyText(12.5, "SEK"), "12.50 SEK");
});

// ------------------------------------------------------------------ layout reuse
// source: U1 at (20,20); C1 (VCC, pin 1) left of the chip with a track to pin 1; C2 (V2, pin 6) right of it with a
// track to its pad and a via; C3 on SIG (pin 3) 30 mm away, outside the cluster
const SRC = board([
  chip("U1", 20, 20, 0, "F.Cu", chipNets),
  cap("C1", 15, 18, 0, "F.Cu", NETS.GND, NETS.VCC),
  cap("C2", 25, 24, 90, "F.Cu", NETS.GND, NETS.V2),
  cap("C3", 50, 20, 0, "F.Cu", NETS.SIG, NETS.GND),
  seg([15.5, 18], [17.5, 18], "F.Cu", NETS.VCC),
  seg([22.5, 22], [25, 22], "F.Cu", NETS.V2), seg([25, 22], [25, 23.5], "F.Cu", NETS.V2),
  via([26, 22], NETS.V2), seg([25, 22], [26, 22], "F.Cu", NETS.V2),
].join("\n  "));
// target: U7 at (60,40) turned 180; its capacitors (named the other way round) parked at the edge
const TGT = (layer = "F.Cu") => board([
  chip("U7", 60, 40, 180, layer, chipNets),
  cap("C9", 90, 70, 0, "F.Cu", NETS.GND, NETS.VCC),
  cap("C8", 90, 74, 0, "F.Cu", NETS.GND, NETS.V2),
].join("\n  "));

test("layout reuse: finds the chip's layout on the other board and matches parts by the chip pins they are on", () => {
  const [a] = engine(TGT(), [{ kind: "layout_reuse", anchor: "U7", sources: [{ id: "src", name: "Source board", pcb: SRC }], radius: 6 }]);
  assert.ok(!a.error, a.error);
  assert.equal(a.anchor.ref, "U7");
  assert.deepEqual([...a.anchor.parts].sort(), ["C8", "C9"]);
  assert.equal(a.candidates.length, 1, JSON.stringify(a.skipped));
  const c = a.candidates[0];
  assert.equal(c.ref, "U1"); assert.equal(c.source.name || c.source, c.source.name ? "Source board" : c.source);
  assert.equal(c.members, 2, "C3 is outside the cluster");
  assert.equal(c.matched, 2);
  const m = Object.fromEntries(c.plan.moves.map((x) => [x.ref, x]));
  // turned 180 round the chip: C1's (-5,-2) from U1 is (+5,+2) from U7, and it takes C1's place, as C9 (VCC)
  near(m.C9.x, 65, 1e-3, "C9 x"); near(m.C9.y, 42, 1e-3, "C9 y"); near(((m.C9.rotation % 360) + 360) % 360, 180, 1e-3, "C9 rotation");
  near(m.C8.x, 55, 1e-3, "C8 x"); near(m.C8.y, 36, 1e-3, "C8 y"); near(((m.C8.rotation % 360) + 360) % 360, 270, 1e-3, "C8 rotation");
  if (process.env.VERBOSE) console.log(JSON.stringify({ tracks: c.tracks, vias: c.vias, copper: c.template.copper, notes: c.plan.notes }, null, 1));
  assert.equal(c.plan.tracks.length, 4, JSON.stringify(c.plan.tracks));
  const t = c.plan.tracks.find((x) => x.net === "VCC");
  const ends = [t.start, t.end].map((p) => p.map((v) => +v.toFixed(3)).join(",")).sort();
  assert.deepEqual(ends, ["62.5,42", "64.5,42"]);
  assert.equal(c.plan.vias.length, 1); near(c.plan.vias[0].at[0], 54); near(c.plan.vias[0].at[1], 38);
  assert.equal(c.plan.overlaps.length, 0); assert.equal(c.plan.unmatched.length, 0);
});

test("layout reuse: the template from an answer applies the same plan; routing:false leaves the copper", () => {
  const [a] = engine(TGT(), [{ kind: "layout_reuse", anchor: "U7", sources: [{ id: "src", name: "Source board", pcb: SRC }] }]);
  const [b, c] = engine(TGT(), [{ kind: "layout_reuse", anchor: "U7", template: a.candidates[0].template }, { kind: "layout_reuse", anchor: "U7", template: a.candidates[0].template, routing: false }]);
  assert.ok(b.plan, JSON.stringify(b).slice(0, 300));
  assert.deepEqual(b.plan.moves, a.candidates[0].plan.moves);
  assert.equal(b.plan.tracks.length, 4);
  assert.equal(c.plan.tracks.length, 0); assert.equal(c.plan.vias.length, 0); assert.equal(c.plan.moves.length, 2);
});

test("layout reuse: a chip on the back mirrors the layout onto the back", () => {
  const [a] = engine(TGT("B.Cu"), [{ kind: "layout_reuse", anchor: "U7", sources: [{ id: "src", name: "Source board", pcb: SRC }] }]);
  assert.equal(a.candidates.length, 1, JSON.stringify(a.skipped));
  const p = a.candidates[0].plan;
  assert.ok(p.mirrored);
  for (const m of p.moves) assert.equal(m.side, "back");
  assert.ok(p.tracks.every((t) => t.layer === "B.Cu"), JSON.stringify(p.tracks.map((t) => t.layer)));
  // the chip's pin 1 is mirrored too (the back chip's pin 1 is at 57.5, 42): VCC's capacitor still sits 2.5 mm from it,
  // and V2's 2.5 mm across and 2 mm along from pin 6 (62.5, 38)
  const m = Object.fromEntries(p.moves.map((x) => [x.ref, x]));
  near(Math.hypot(m.C9.x - 57.5, m.C9.y - 42), 2.5, 1e-3, "C9 from pin 1");
  near(Math.hypot(m.C8.x - 62.5, m.C8.y - 38), Math.hypot(2.5, 2), 1e-3, "C8 from pin 6");
  const [b] = engine(TGT("B.Cu"), [{ kind: "layout_reuse", anchor: "U7", sources: [] , self: false }]);
  assert.equal(b.candidates.length, 0);
});
console.log(`\n${passed} passed, ${failed} failed`); process.exit(failed ? 1 : 0);
