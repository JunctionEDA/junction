// node server/static/tests/odb.test.js — the ODB++ writer (server/web/domains/pcb/fab/odb.ts) on KiCad's demo boards.
// Every job is read back with a small ODB++ reader written here from the format's record layouts, and checked
// against the board model and against the Gerber and drill files the same bundle writes: record counts, symbol and
// attribute tables, the net / subnet / feature links of eda/data, components and their toeprints, surface winding.
// `npm run build` must have produced static/dist/fab.js and static/kicad-canvas.js first.
"use strict";
const assert = require("assert");
const fs = require("fs");
const path = require("path");
require(path.join(__dirname, "..", "kicad-canvas.js"));
require(path.join(__dirname, "..", "dist", "fab.js"));
const K = globalThis.KiCadCanvas, F = globalThis.KiCadFab;

let passed = 0, failed = 0;
function test(name, fn) { try { fn(); passed++; console.log("  ok  ", name); } catch (e) { failed++; console.error("FAIL", name + ":", e.message); } }

const demos = path.join(__dirname, "..", "..", "..", "demos");
const BOARDS = [["pic_programmer", "pic_programmer.kicad_pcb"], ["ecc83", "ecc83-pp_v2.kicad_pcb"], ["kit-dev-coldfire-xilinx_5213", "kit-dev-coldfire-xilinx_5213.kicad_pcb"], ["royalblue54L_feather", "RoyalBlue54L-Feather.kicad_pcb"]];

/** A features file: symbols, attribute names and texts, and the records with their attributes. */
function readFeatures(text) {
  const out = { units: "", count: -1, syms: [], names: [], texts: [], recs: [] };
  const lines = text.split("\n"); let cur = null;
  for (const line of lines) {
    if (!line || line[0] === "#") continue;
    let m;
    if ((m = /^UNITS=(\w+)$/.exec(line))) out.units = m[1];
    else if ((m = /^F (\d+)$/.exec(line))) out.count = Number(m[1]);
    else if ((m = /^\$(\d+) (\S+)$/.exec(line))) { assert.strictEqual(Number(m[1]), out.syms.length, "symbol numbers run from 0"); out.syms.push(m[2]); }
    else if ((m = /^@(\d+) (\S+)$/.exec(line))) { assert.strictEqual(Number(m[1]), out.names.length); out.names.push(m[2]); }
    else if ((m = /^&(\d+) (.*)$/.exec(line))) { assert.strictEqual(Number(m[1]), out.texts.length); out.texts.push(m[2]); }
    else if (/^[LAPS] /.test(line)) {
      const semi = line.indexOf(";"); assert(semi > 0, "a record carries its attribute field: " + line);
      const f = line.slice(0, semi).trim().split(" "); const attrs = {};
      const tail = line.slice(semi + 1);
      if (tail !== ";") for (const a of tail.split(",")) { const [id, v] = a.split("="); assert(/^\d+$/.test(id), "attribute id in " + line); attrs[out.names[Number(id)]] = v === undefined ? true : v; assert(out.names[Number(id)], "attribute " + id + " is in the table"); }
      cur = { t: f[0], f, attrs, contours: [] }; out.recs.push(cur);
    } else if (/^OB /.test(line)) { const f = line.split(" "); cur.contours.push({ kind: f[3], begin: [Number(f[1]), Number(f[2])], pts: [], closed: false }); }
    else if (/^OS /.test(line)) { const f = line.split(" "); cur.contours[cur.contours.length - 1].pts.push([Number(f[1]), Number(f[2])]); }
    else if (line === "OE") cur.contours[cur.contours.length - 1].closed = true;
    else if (line === "SE") cur = null;
    else throw new Error("unknown line in a features file: " + line);
  }
  return out;
}
const shoelace = (pts) => { let a = 0; for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) a += pts[j][0] * pts[i][1] - pts[i][0] * pts[j][1]; return a / 2; };
/** matrix/matrix: its STEP and LAYER blocks. */
function readMatrix(text) {
  const blocks = []; let cur = null;
  for (const line of text.split("\n")) {
    let m;
    if ((m = /^(\w+) \{$/.exec(line))) { cur = { kind: m[1] }; blocks.push(cur); }
    else if (line === "}") cur = null;
    else if ((m = /^ {4}(\w+)=(.*)$/.exec(line))) cur[m[1]] = m[2];
    else assert.strictEqual(line, "", "matrix line: " + line);
  }
  return blocks;
}

for (const [dir, file] of BOARDS) {
  const full = path.join(demos, dir, file);
  if (!fs.existsSync(full)) continue;
  const text = fs.readFileSync(full, "utf8"); const doc = K.parseDoc(text, "kicad_pcb");
  const ctx = { doc, setup: text, projectName: dir, date: new Date(2026, 0, 2, 3, 4, 5) };
  const job = F.odb(ctx, {}); const model = F.model(ctx);
  const files = new Map(job.files.map((f) => [f.path, f.text]));
  const matrix = readMatrix(files.get("matrix/matrix"));
  const layers = matrix.filter((b) => b.kind === "LAYER");
  const feats = new Map(layers.map((l) => [l.NAME, readFeatures(files.get(`steps/pcb/layers/${l.NAME}/features`))]));
  const pads = model.footprints.reduce((n, fp) => n + fp.pads.length, 0);

  test(`${dir}: the tree is an ODB++ job`, () => {
    for (const p of ["matrix/matrix", "matrix/stackup.xml", "misc/info", "misc/userattr", "misc/metadata.xml", "fonts/standard", "steps/pcb/stephdr", "steps/pcb/profile", "steps/pcb/attrlist", "steps/pcb/eda/data", "steps/pcb/netlists/cadnet/netlist"]) assert(files.has(p), p);
    assert(/^JOB_NAME=job\nUNITS=MM\nODB_VERSION_MAJOR=8\nODB_VERSION_MINOR=1\n/.test(files.get("misc/info")));
    assert(/CREATION_DATE=20260102\.030405\n/.test(files.get("misc/info")));
    assert(files.get("fonts/standard").startsWith("\nXSIZE  0.302000\nYSIZE  0.302000\nOFFSET 0.000000\nCHAR !\n"));
    assert.strictEqual((files.get("fonts/standard").match(/^CHAR /gm) || []).length, (files.get("fonts/standard").match(/^ECHAR$/gm) || []).length);
    for (const d of ["input", "symbols", "user", "wheels"]) assert(job.dirs.includes(d), d);
  });

  test(`${dir}: the matrix names every layer once, in rows from 1, with ids below MAX_UID`, () => {
    const step = matrix.filter((b) => b.kind === "STEP"); assert.strictEqual(step.length, 1); assert.strictEqual(step[0].NAME, "pcb");
    const maxUid = Number(/MAX_UID=(\d+)/.exec(files.get("misc/info"))[1]);
    const ids = new Set([step[0].ID]);
    layers.forEach((l, i) => {
      assert.strictEqual(Number(l.ROW), i + 1); assert(/^[a-z0-9_+.\-]{1,64}$/.test(l.NAME), l.NAME);
      assert(!ids.has(l.ID), "ids are unique"); ids.add(l.ID); assert(Number(l.ID) <= maxUid);
      assert(files.has(`steps/pcb/layers/${l.NAME}/attrlist`), l.NAME + " has an attrlist");
    });
    assert.strictEqual(new Set(layers.map((l) => l.NAME)).size, layers.length);
    const copper = layers.filter((l) => /^(SIGNAL|POWER_GROUND|MIXED)$/.test(l.TYPE));
    assert.strictEqual(copper.length, model.copper.length, "one row per copper layer");
    // copper and dielectric alternate between the outer layers
    const stack = layers.filter((l) => /^(SIGNAL|POWER_GROUND|MIXED|DIELECTRIC)$/.test(l.TYPE)).map((l) => (l.TYPE === "DIELECTRIC" ? "d" : "c")).join("");
    assert(/^c(d+c)+$/.test(stack), stack);
    // a drill or rout span names copper rows; a mask, paste or legend row refers to its side's copper
    const byName = new Map(layers.map((l) => [l.NAME, l])), byId = new Map(layers.map((l) => [l.ID, l]));
    for (const l of layers) {
      if (l.TYPE === "DRILL" || l.TYPE === "ROUT") { assert(copper.includes(byName.get(l.START_NAME)), l.NAME + " starts on copper"); assert(copper.includes(byName.get(l.END_NAME))); }
      if (l.REF) assert(copper.includes(byId.get(l.REF)));
      if (l.DIELECTRIC_TYPE === "CORE") { assert(copper.includes(byId.get(l.CU_TOP))); assert(copper.includes(byId.get(l.CU_BOTTOM))); }
    }
  });

  test(`${dir}: every features file counts its records and refers to its own tables`, () => {
    for (const [name, f] of feats) {
      assert.strictEqual(f.units, "MM"); assert.strictEqual(f.count, f.recs.length, name);
      for (const r of f.recs) {
        if (r.t === "L") { assert.strictEqual(r.f.length, 8, r.f.join(" ")); assert(Number(r.f[5]) < f.syms.length); assert(/^r\d/.test(f.syms[Number(r.f[5])])); assert(/^[PN]$/.test(r.f[6])); }
        if (r.t === "A") { assert.strictEqual(r.f.length, 11); assert(Number(r.f[7]) < f.syms.length); assert(/^[YN]$/.test(r.f[10]));
          const [xs, ys, xe, ye, xc, yc] = r.f.slice(1, 7).map(Number); assert(Math.abs(Math.hypot(xs - xc, ys - yc) - Math.hypot(xe - xc, ye - yc)) < 2e-3, "an arc's ends are as far from its centre"); }
        if (r.t === "P") { assert.strictEqual(r.f.length, 8); assert(Number(r.f[3]) < f.syms.length); assert.strictEqual(r.f[6], "8"); const a = Number(r.f[7]); assert(a >= 0 && a < 360); }
        if (r.t === "S") {
          assert(r.contours.length >= 1); assert.strictEqual(r.contours[0].kind, "I");
          for (const c of r.contours) {
            assert(c.closed && c.pts.length >= 3);
            assert.deepStrictEqual(c.pts[c.pts.length - 1], c.begin, "a contour ends where it begins");
            // Y points up in the job: an island runs clockwise (negative shoelace area), a hole the other way
            const a = shoelace(c.pts); assert(c.kind === "I" ? a < 0 : a > 0, `${name}: ${c.kind} contour winding`);
          }
        }
        for (const k of Object.keys(r.attrs)) if (k === ".string" || k === ".geometry") assert(Number(r.attrs[k]) < f.texts.length);
      }
      for (const s of f.syms) assert(/^(r|rect|oval)[0-9.x]+(xr[0-9.]+)?$/.test(s), "a standard symbol name: " + s);
    }
  });

  test(`${dir}: copper layers hold what the Gerbers hold`, () => {
    const g = F.plotGerbers(ctx, { layers: model.copper });
    const rows = layers.filter((l) => /^(SIGNAL|POWER_GROUND|MIXED)$/.test(l.TYPE));
    model.copper.forEach((layer, i) => {
      const prims = g.prims.get(layer), f = feats.get(rows[i].NAME);
      const n = (k) => prims.filter((p) => k.includes(p.k) && (p.w === undefined || p.w > 0 || p.k !== "seg")).length;
      assert.strictEqual(f.recs.filter((r) => r.t === "L").length, prims.filter((p) => p.k === "seg" && p.w > 0).length, layer + " lines");
      assert.strictEqual(f.recs.filter((r) => r.t === "A").length, prims.filter((p) => p.k === "arc" && p.w > 0).length, layer + " arcs");
      assert.strictEqual(f.recs.filter((r) => r.t === "P").length, n(["circle", "rect", "oval", "roundrect"]), layer + " flashes");
      assert.strictEqual(f.recs.filter((r) => r.t === "S").length, n(["region", "poly", "rpoly"]), layer + " surfaces");
      // a flash sits where the Gerber flashes it, Y turned up
      const flashes = prims.filter((p) => ["circle", "rect", "oval", "roundrect"].includes(p.k)), ps = f.recs.filter((r) => r.t === "P");
      flashes.forEach((p, k) => { assert(Math.abs(Number(ps[k].f[1]) - p.x) < 1e-6 && Math.abs(Number(ps[k].f[2]) + p.y) < 1e-6); });
    });
  });

  // eda/data
  const eda = files.get("steps/pcb/eda/data").split("\n");
  const lyr = eda.find((l) => l.startsWith("LYR")).split(" ").slice(1);
  const nets = []; const pkgs = [];
  for (const line of eda) {
    if (line.startsWith("NET ")) nets.push({ name: line.split(" ")[1], subnets: [] });
    else if (line.startsWith("SNT ")) nets[nets.length - 1].subnets.push({ head: line.slice(4), fids: [] });
    else if (line.startsWith("FID ")) { const s = nets[nets.length - 1].subnets; s[s.length - 1].fids.push(line.split(" ").slice(1)); }
    else if (line.startsWith("PKG ")) pkgs.push({ name: line.split(" ")[1], pins: [] });
    else if (line.startsWith("PIN ")) pkgs[pkgs.length - 1].pins.push(line.split(" ")[1]);
  }
  const subs = nets.flatMap((n) => n.subnets);

  test(`${dir}: eda/data links every pad, track, via and zone fill to features that exist`, () => {
    assert.strictEqual(nets[0].name, "$NONE$"); assert.strictEqual(new Set(nets.map((n) => n.name)).size, nets.length, "net names are unique");
    for (const n of nets) assert(/^[\x21-\x3a\x3c-\x7e]+$/.test(n.name), n.name);
    assert.strictEqual(subs.filter((s) => s.head.startsWith("TOP ")).length, pads, "one toeprint subnet per pad");
    assert.strictEqual(subs.filter((s) => s.head === "TRC").length, model.tracks.length);
    assert.strictEqual(subs.filter((s) => s.head === "VIA").length, model.vias.length);
    const typeOf = new Map(layers.map((l) => [l.NAME, l.TYPE])); const seen = new Set();
    for (const s of subs) for (const [kind, li, fi] of s.fids) {
      const name = lyr[Number(li)]; assert(name, "layer index " + li); const f = feats.get(name); assert(f, name);
      assert(Number(fi) < f.recs.length, `feature ${fi} of ${name}`);
      if (kind === "C") assert(/^(SIGNAL|POWER_GROUND|MIXED)$/.test(typeOf.get(name)), "a copper feature id is on a copper layer");
      else { assert.strictEqual(kind, "H"); assert(typeOf.get(name) === "DRILL" || typeOf.get(name) === "DOCUMENT"); }
      const key = name + ":" + fi; assert(!seen.has(key), "a feature belongs to one subnet"); seen.add(key);
      if (s.head === "TRC") assert(/^[LA]$/.test(f.recs[Number(fi)].t)); if (s.head === "VIA") assert.strictEqual(f.recs[Number(fi)].t, "P"); if (s.head.startsWith("PLN")) assert.strictEqual(f.recs[Number(fi)].t, "S");
    }
    // every track is on its copper layer once, every drilled via has one hole and a pad on each end layer it is flashed on
    for (const s of subs.filter((x) => x.head === "TRC")) assert.strictEqual(s.fids.length, 1);
    for (const s of subs.filter((x) => x.head === "VIA")) assert.strictEqual(s.fids.filter((x) => x[0] === "H" && typeOf.get(lyr[Number(x[1])]) === "DRILL").length, 1);
    // every feature of a copper layer that came from a pad, track, via or fill with a net is claimed
    const zoneFills = model.fills.filter((f) => /\.Cu$/.test(f.layer)).length;
    assert.strictEqual(subs.filter((s) => s.head.startsWith("PLN")).reduce((n, s) => n + s.fids.length, 0), zoneFills, "every zone fill outline is in a plane subnet");
  });

  test(`${dir}: components name their package, pins, nets and subnets`, () => {
    let comps = 0;
    for (const l of layers.filter((x) => x.TYPE === "COMPONENT")) {
      const lines = files.get(`steps/pcb/layers/${l.NAME}/components`).split("\n"); const side = l.NAME.endsWith("top") ? "T" : "B";
      let index = -1, pkg = null, toe = 0; const names = new Set();
      for (const line of lines) {
        const f = line.split(" ");
        if (f[0] === "CMP") {
          index++; toe = 0; comps++; pkg = pkgs[Number(f[1])]; assert(pkg, "package " + f[1]);
          assert.strictEqual(f[5], side === "T" ? "N" : "M"); assert(!names.has(f[6]), "designators are unique on a side"); names.add(f[6]);
          const a = Number(f[4]); assert(a >= 0 && a < 360);
        } else if (f[0] === "TOP") {
          assert.strictEqual(pkg.pins[Number(f[1])], f[8], "the toeprint is its package pin");
          const net = nets[Number(f[6])]; assert(net, "net " + f[6]); const s = net.subnets[Number(f[7])]; assert(s, "subnet " + f[7]);
          assert.strictEqual(s.head, `TOP ${side} ${index} ${toe}`, "the subnet points back at this toeprint"); toe++;
        }
      }
    }
    const withBody = model.footprints.filter((fp) => fp.pads.length || /\.CrtYd"/.test(JSON.stringify(fp.node)) || fp.node.some((g) => Array.isArray(g) && g[0] === "model")).length;
    assert.strictEqual(comps, withBody, "one CMP per footprint that is a part");
    for (const p of pkgs) assert(p.name && !/\s/.test(p.name));
  });

  test(`${dir}: drill layers hold the holes of the drill files, with a tool for each size`, () => {
    const drl = F.drillFiles(ctx, {}); const holes = (re) => drl.filter((d) => re.test(d.name)).reduce((n, d) => n + d.holes, 0);
    const count = (plated) => layers.filter((l) => l.TYPE === "DRILL" && l.NAME.startsWith(plated ? "drill_plated" : "drill_non-plated")).reduce((n, l) => n + feats.get(l.NAME).recs.length, 0);
    assert.strictEqual(count(true), holes(/-PTH\./), "plated holes"); assert.strictEqual(count(false), holes(/-NPTH\./), "unplated holes");
    for (const l of layers.filter((x) => x.TYPE === "DRILL")) {
      const tools = files.get(`steps/pcb/layers/${l.NAME}/tools`); const f = feats.get(l.NAME);
      const sizes = new Set((tools.match(/DRILL_SIZE=([0-9.]+)/g) || []).map((s) => s.slice(11)));
      for (const r of f.recs) { const s = f.syms[Number(r.t === "L" ? r.f[5] : r.f[3])]; assert(sizes.has(s.slice(1)), `${l.NAME}: a tool of ${s}`); assert(".drill" in r.attrs); }
      assert.strictEqual((tools.match(/^TOOLS \{$/gm) || []).length, sizes.size);
    }
  });

  test(`${dir}: the netlist names the nets of its points, and the profile is the board outline`, () => {
    const lines = files.get("steps/pcb/netlists/cadnet/netlist").split("\n"); const named = new Map();
    let points = 0;
    for (const line of lines) {
      let m2;
      if ((m2 = /^\$(\d+) (\S+)$/.exec(line))) named.set(m2[1], m2[2]);
      else if (/^\d+ /.test(line)) { const f = line.split(" "); assert(named.has(f[0]), "net " + f[0]); assert.strictEqual(named.get(f[0]), nets[Number(f[0])].name); assert(/^[TDB]$/.test(f[4])); points++; }
    }
    assert(points >= model.vias.filter((v) => v.type === "through").length);
    const prof = readFeatures(files.get("steps/pcb/profile").replace(/^F (\d+)\n/m, "F $1\n"));
    assert.strictEqual(prof.recs.length, 1); assert.strictEqual(prof.recs[0].t, "S");
    const box = prof.recs[0].contours[0].pts.reduce((b, p) => [Math.min(b[0], p[0]), Math.min(b[1], p[1]), Math.max(b[2], p[0]), Math.max(b[3], p[1])], [Infinity, Infinity, -Infinity, -Infinity]);
    const edge = F.plotGerbers(ctx, { layers: ["Edge.Cuts"] }).prims.get("Edge.Cuts"); let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
    for (const p of edge) for (const poly of F.primPolys(Object.assign({}, p, { w: 1e-6 }))) for (const q of poly) { x0 = Math.min(x0, q[0]); x1 = Math.max(x1, q[0]); y0 = Math.min(y0, q[1]); y1 = Math.max(y1, q[1]); }
    assert(Math.abs(box[0] - x0) < 0.02 && Math.abs(box[2] - x1) < 0.02 && Math.abs(box[1] + y1) < 0.02 && Math.abs(box[3] + y0) < 0.02, "the profile's box is the Edge.Cuts box");
    const rout = feats.get("rout"); assert(rout.recs.length >= 3); for (const r of rout.recs) assert(".rout_chain" in r.attrs);
  });
}

test("numbers are written as KiCad's FormatTrimmedDecimal writes them, and inches scale every length", () => {
  const full = path.join(demos, "pic_programmer", "pic_programmer.kicad_pcb"); if (!fs.existsSync(full)) return;
  const text = fs.readFileSync(full, "utf8"); const ctx = { doc: K.parseDoc(text, "kicad_pcb"), setup: text, date: new Date(2026, 0, 2) };
  const mm = new Map(F.odb(ctx, {}).files.map((f) => [f.path, f.text])), inch = new Map(F.odb(ctx, { inch: true }).files.map((f) => [f.path, f.text]));
  assert(/^UNITS=INCH$/m.test(inch.get("misc/info"))); assert(/^\.board_thickness=1600\.0$/m.test(mm.get("steps/pcb/attrlist")));
  assert(/^\.board_thickness=62\.992126$/m.test(inch.get("steps/pcb/attrlist")));   // mils
  const a = /^L (\S+) (\S+)/m.exec(mm.get("steps/pcb/layers/rout/features")), b = /^L (\S+) (\S+)/m.exec(inch.get("steps/pcb/layers/rout/features"));
  assert(Math.abs(Number(a[1]) / 25.4 - Number(b[1])) < 1e-6);
  for (const t of mm.values()) assert(!/\d\.\d*00( |\n|$)/.test(t.replace(/^(LINE|XSIZE|YSIZE|OFFSET|CREATION_DATE|SAVE_DATE).*$/gm, "")), "no number ends in two zeros");
  const low = F.odb(ctx, { precision: 1 }); assert(low.warnings.some((w) => /below the minimum of 3/.test(w)));
});

test("the origin choice moves every coordinate, and a product name is written to misc/info", () => {
  const [dir, file] = BOARDS[3]; const full = path.join(demos, dir, file); if (!fs.existsSync(full)) return;
  let text = fs.readFileSync(full, "utf8"); assert(/\(setup\b/.test(text));
  text = text.replace(/\(aux_axis_origin [^)]*\)\s*/, "").replace(/\(grid_origin [^)]*\)\s*/, "").replace(/\(setup\b/, "(setup (aux_axis_origin 100 80) (grid_origin 12.5 7.5)");
  const ctx = { doc: K.parseDoc(text, "kicad_pcb"), setup: text, date: new Date(2026, 0, 2) };
  const job = (o) => new Map(F.odb(ctx, o).files.map((f) => [f.path, f.text]));
  const abs = job({}), aux = job({ origin: "aux" }), grid = job({ origin: "grid", productName: "My board (rev 2)" });
  const firstPad = (m, p) => { const r = /^P (\S+) (\S+) /m.exec(m.get(p)); return [Number(r[1]), Number(r[2])]; };
  const layer = [...abs.keys()].find((k) => /layers\/[^/]+\/features$/.test(k) && /^P /m.test(abs.get(k)));
  const a = firstPad(abs, layer), b = firstPad(aux, layer), c = firstPad(grid, layer);
  assert(Math.abs(a[0] - b[0] - 100) < 1e-6 && Math.abs(a[1] - b[1] + 80) < 1e-6, `aux: ${a} ${b}`);
  assert(Math.abs(a[0] - c[0] - 12.5) < 1e-6 && Math.abs(a[1] - c[1] + 7.5) < 1e-6, `grid: ${a} ${c}`);
  const net = (m) => { const r = /^\d+ \S+ (\S+) (\S+) [TBD] /m.exec(m.get("steps/pcb/netlists/cadnet/netlist")); return [Number(r[1]), Number(r[2])]; };
  assert(Math.abs(net(abs)[0] - net(aux)[0] - 100) < 1e-6 && Math.abs(net(abs)[1] - net(aux)[1] + 80) < 1e-6, "netlist points move too");
  const cmp = (m) => { const k = [...m.keys()].find((x) => /comp_\+_top\/components$/.test(x)); const r = /^CMP \d+ (\S+) (\S+) /m.exec(m.get(k)); return [Number(r[1]), Number(r[2])]; };
  assert(Math.abs(cmp(abs)[0] - cmp(aux)[0] - 100) < 1e-6 && Math.abs(cmp(abs)[1] - cmp(aux)[1] + 80) < 1e-6, "components move too");
  assert(!/PRODUCT_MODEL_NAME/.test(abs.get("misc/info")));
  assert(/^PRODUCT_MODEL_NAME=\S+$/m.test(grid.get("misc/info")), grid.get("misc/info"));
});

// audit-b: fonts/standard is odb_fonts1 << odb_fonts2 << std::endl (one newline at the end); net names go through
// ODB::UniqueNames over every board net; misc/metadata.xml follows METADATA_FIELDS (counter_bore and countersink lead
// the Header, Bare Cu for a board with no finish, named stackup colours, Steps only after Requirements)
test("audit-b: font file, unique net names and metadata.xml as PCB_IO_ODBPP writes them", () => {
  const [dir, file] = BOARDS[0]; let text = fs.readFileSync(path.join(demos, dir, file), "utf8");
  const ctx = { doc: K.parseDoc(text, "kicad_pcb"), setup: text, date: new Date(2026, 0, 2) };
  const job = new Map(F.odb(ctx, {}).files.map((f) => [f.path, f.text]));
  const font = job.get("fonts/standard");
  assert(font.startsWith("\nXSIZE  0.302000\n"), "starts as odb_fonts1"); assert(font.endsWith("0.100000 0.150000 P R 0.012000\nECHAR\n"), JSON.stringify(font.slice(-40)));
  const md = job.get("misc/metadata.xml");
  const names = [...md.matchAll(/<node name="(\w+)"/g)].map((x) => x[1]);
  assert.deepStrictEqual(names.slice(0, 4), ["counter_bore", "countersink", "edge_connectors", "layer_count"], names.join(","));
  assert(/<node name="surface_finish_pads" display="Surface Finish Pads" value="[^"]+"\/>/.test(md), "a finish is always written (BOARD_STACKUP's default is None)");
  assert(md.indexOf("<Requirements") < md.indexOf("<Steps"), "Steps follow Requirements");
  // UniqueNames: nets "N_", "N;" and "N__2" have the legal bases N_, N_, N__2 -> N_, N__3, N__2 (a suffix never takes
  // a name another net has as its own base)
  const m = F.model(ctx); const codes = [...m.doc.nets.keys()].filter((c) => c > 0).sort((x, y) => x - y);
  const [n1, n2, n3] = codes.slice(0, 3).map((c) => m.doc.nets.get(c));
  for (const [from, to] of [[n1, "N_"], [n2, "N;"], [n3, "N__2"]]) text = text.split(`"${from}"`).join(`"${to}"`);
  const ctx2 = { doc: K.parseDoc(text, "kicad_pcb"), setup: text, date: new Date(2026, 0, 2) };
  const eda = new Map(F.odb(ctx2, {}).files.map((f) => [f.path, f.text])).get("steps/pcb/eda/data");
  const netNames = [...eda.matchAll(/^NET (\S+) ;;$/gm)].map((x) => x[1]);
  assert.deepStrictEqual(netNames.slice(0, 4), ["$NONE$", "N_", "N__3", "N__2"], netNames.slice(0, 4).join(","));
});

test("merge: anonymised nets go through CreateEntity's loop (NET_<ordinal> by net code, undeclared nets too), metadata gated, cadnet gated", () => {
  const [dir, file] = BOARDS[0]; const text = fs.readFileSync(path.join(demos, dir, file), "utf8");
  const ctx = { doc: K.parseDoc(text, "kicad_pcb"), setup: text, date: new Date(2026, 0, 2) };
  const m = F.model(ctx); const declared = [...m.doc.nets.keys()].filter((c) => c > 0).length;
  const job = F.odb(ctx, { anonymizeNets: true });
  const eda = new Map(job.files.map((f) => [f.path, f.text])).get("steps/pcb/eda/data");
  const netNames = [...eda.matchAll(/^NET (\S+) ;;$/gm)].map((x) => x[1]);
  assert.strictEqual(netNames[0], "$NONE$");
  assert(netNames.length - 1 >= declared, "every declared net is written");
  netNames.slice(1).forEach((n, i) => assert.strictEqual(n, `NET_${i + 1}`, n));
  const noMeta = F.odb(ctx, { boardMetadata: false });
  assert(!noMeta.files.some((f) => f.path === "misc/metadata.xml"), "m_boardMetadata off: no metadata.xml");
  assert(job.files.some((f) => f.path === "misc/metadata.xml"));
  assert.strictEqual(job.files.find((f) => f.path === "fonts/standard").text.slice(-7), "\nECHAR\n", "one std::endl");
  const noNet = F.odb(ctx, { sections: new Set(["F", "S"]) });
  assert(!noNet.dirs.includes("steps/pcb/netlists/cadnet"), "PHYSICAL_NET not included: no cadnet folder");
  assert(job.dirs.includes("steps/pcb/netlists/cadnet"));
});

// a four-layer board with a backdrilled via, post-machined holes, a via in a pad, a net tie and an arc in the outline
const DRILL_BOARD = `(kicad_pcb (version 20250324) (generator "pcbnew")
 (general (thickness 1.6))
 (layers (0 "F.Cu" signal) (4 "In1.Cu" signal) (6 "In2.Cu" signal) (2 "B.Cu" signal) (1 "F.Mask" user) (3 "B.Mask" user) (5 "F.SilkS" user) (7 "B.SilkS" user) (25 "Edge.Cuts" user) (31 "F.CrtYd" user))
 (setup (pad_to_mask_clearance 0))
 (net 0 "") (net 1 "A") (net 2 "B")
 (footprint "lib:TIE" (layer "F.Cu") (uuid "00000000-0000-0000-0000-000000000001") (at 10 10)
  (net_tie_pad_groups "1,2")
  (pad "1" smd rect (at -1 0) (size 1 1) (layers "F.Cu" "F.Mask") (net 1 "A") (uuid "00000000-0000-0000-0000-000000000011"))
  (pad "2" smd rect (at 1 0) (size 1 1) (layers "F.Cu" "F.Mask") (net 2 "B") (uuid "00000000-0000-0000-0000-000000000012"))
  (fp_poly (pts (xy -1 -0.2) (xy 1 -0.2) (xy 1 0.2) (xy -1 0.2)) (stroke (width 0) (type solid)) (fill yes) (layer "F.Cu") (uuid "00000000-0000-0000-0000-000000000013"))
 )
 (footprint "lib:TH" (layer "F.Cu") (uuid "00000000-0000-0000-0000-000000000002") (at 20 10)
  (pad "1" thru_hole circle (at 0 0) (size 2 2) (drill 1) (layers "*.Cu" "*.Mask") (net 1 "A") (front_post_machining countersink (size 1.5) (depth 0.3) (angle 90)) (uuid "00000000-0000-0000-0000-000000000021"))
 )
 (via (at 9 10) (size 0.6) (drill 0.3) (layers "F.Cu" "B.Cu") (net 1) (uuid "00000000-0000-0000-0000-000000000031"))
 (via (at 30 10) (size 0.6) (drill 0.3) (layers "F.Cu" "B.Cu") (backdrill (size 0.5) (layers "B.Cu" "In2.Cu")) (back_post_machining counterbore (size 0.8) (depth 0.2)) (net 2) (uuid "00000000-0000-0000-0000-000000000032"))
 (gr_line (start 0 0) (end 40 0) (stroke (width 0.1) (type solid)) (layer "Edge.Cuts") (uuid "00000000-0000-0000-0000-000000000041"))
 (gr_line (start 40 0) (end 40 20) (stroke (width 0.1) (type solid)) (layer "Edge.Cuts") (uuid "00000000-0000-0000-0000-000000000042"))
 (gr_arc (start 40 20) (mid 20 30) (end 0 20) (stroke (width 0.1) (type solid)) (layer "Edge.Cuts") (uuid "00000000-0000-0000-0000-000000000043"))
 (gr_line (start 0 20) (end 0 0) (stroke (width 0.1) (type solid)) (layer "Edge.Cuts") (uuid "00000000-0000-0000-0000-000000000044"))
 (gr_circle (center 35 15) (end 36 15) (stroke (width 0.1) (type solid)) (layer "Edge.Cuts") (uuid "00000000-0000-0000-0000-000000000045"))
)`;
test("drill model: backdrill layer, via-in-pad and post-machining attributes, net-tie shortf, rout arcs, package hull", () => {
  const ctx = { doc: K.parseDoc(DRILL_BOARD, "kicad_pcb"), setup: DRILL_BOARD, date: new Date(2026, 0, 2) };
  const files = new Map(F.odb(ctx, {}).files.map((f) => [f.path, f.text]));
  // AddDrillMatrixLayer: the backdrill span B.Cu -> In2.Cu is "drill1", ADD_TYPE=BACKDRILL, after the through span
  const matrix = files.get("matrix/matrix");
  assert(/TYPE=DRILL\n    ADD_TYPE=BACKDRILL\n    NAME=drill1\n/.test(matrix), "backdrill row");
  assert(matrix.indexOf("NAME=drill_plated_f.cu-b.cu") < matrix.indexOf("NAME=drill1"), "DRILL_SPAN order");
  assert.strictEqual(files.get("steps/pcb/layers/drill1/attrlist"), "UNITS=MM\n.drill_layer_direction=bottom2top\n.backdrill_penetrate_stop_layer=in1.cu\n");
  assert(/TYPE=NON_PLATED\n    TYPE2=BLIND\n/.test(files.get("steps/pcb/layers/drill1/tools")), "BLIND tool");
  const bd = readFeatures(files.get("steps/pcb/layers/drill1/features"));
  assert.strictEqual(bd.recs.length, 1); assert.strictEqual(bd.recs[0].attrs[".drill"], "1", "a backdrill is NON_PLATED");
  assert.strictEqual(bd.syms[0], "r500.0");
  // the plated layer: net by net, no-footprint items first; ViaInPad; addPostMachiningAttributes
  const pl = readFeatures(files.get("steps/pcb/layers/drill_plated_f.cu-b.cu/features"));
  assert.deepStrictEqual(pl.recs.map((r) => r.f[1] + "," + r.f[2]), ["9.0,-10.0", "20.0,-10.0", "30.0,-10.0"]);
  assert.strictEqual(pl.recs[0].attrs[".via_in_pad"], true, "the via sits in pad 1");
  assert.strictEqual(pl.recs[2].attrs[".via_in_pad"], undefined);
  assert.strictEqual(pl.recs[1].attrs.post_machining_top, "0", "countersink");
  assert.strictEqual(pl.recs[1].attrs.post_machining_top_diameter, "1500.000");
  assert.strictEqual(pl.recs[1].attrs.post_machining_top_depth, "300.000");
  assert.strictEqual(pl.recs[1].attrs.post_machining_top_angle, "90.0");
  assert.strictEqual(pl.recs[2].attrs.post_machining_bottom, "1", "counterbore");
  assert.strictEqual(pl.recs[2].attrs.post_machining_bottom_angle, undefined, "a counterbore has no angle");
  // CollectNetTieShorts: the net tie's copper polygon touches pads of nets A and B in one group
  const eda = files.get("steps/pcb/eda/data");
  const ids = [...eda.matchAll(/^NET (\S+) ;;;;ID=(\d+)$/gm)].map((x) => [x[1], Number(x[2])]);
  assert.deepStrictEqual(ids.map((x) => x[0]), ["$NONE$", "A", "B"]);
  const shortf = files.get("steps/pcb/eda/shortf").split("\n");
  assert.strictEqual(shortf[0], "UNITS=MM");
  assert.strictEqual(shortf[2], `SRTF ${ids[1][1]} ${ids[2][1]};ID=${ids[2][1] + 1}`);
  assert(/^FID C 0 \d+$/.test(shortf[3]), shortf[3]);
  const fcu = readFeatures(files.get("steps/pcb/layers/f.cu/features"));
  assert.strictEqual(fcu.recs[Number(shortf[3].split(" ")[3])].t, "S", "the short's feature is the tie's surface");
  // AddRoutContour with arcs: the outline's arc and the circle cut-out stay arcs
  const rout = readFeatures(files.get("steps/pcb/layers/rout/features"));
  assert.deepStrictEqual(rout.recs.map((r) => r.t), ["L", "L", "A", "L", "A"]);
  assert.deepStrictEqual(rout.recs[2].f.slice(1, 7), ["40.0", "-20.0", "0.0", "-20.0", "20.0", "-5.0"]);
  assert.strictEqual(rout.recs[4].f[1] + rout.recs[4].f[2], rout.recs[4].f[3] + rout.recs[4].f[4], "a 360 degree arc ends where it starts");
  // AddPackage: GetBoundingBox from the anchor's 0.25 mm box and the pads; the outline is GetBoundingHull
  assert(/^PKG TIE 2\.0 -1\.50 -0\.50 1\.50 0\.50 ;;\nCT\nOB -1\.50 -0\.50 I\nOS -1\.50 0\.50\nOS 1\.50 0\.50\nOS 1\.50 -0\.50\n/m.test(eda), "net tie package");
  assert(/^PKG TH 1\.0 -1\.0 -1\.0 1\.0 1\.0 ;;$/m.test(eda), "a round pad's box is its circle");
});

// the TGZ choice of Export ODB++: the system's own tar must unpack exactly the job's files
(async () => {
  const name = "the tgz archive unpacks to the job's files with tar";
  try {
    const os = require("os"), cp = require("child_process");
    const [dir, file] = BOARDS[3]; const text = fs.readFileSync(path.join(demos, dir, file), "utf8"); const ctx = { doc: K.parseDoc(text, "kicad_pcb"), setup: text, date: new Date(2026, 0, 2) }; const job = F.odb(ctx, {});
    const enc = new TextEncoder();
    const long = { name: "steps/pcb/layers/" + "x".repeat(60) + "/" + "y".repeat(70) + "/features", data: enc.encode("long path\n") };
    const entries = job.dirs.map((d) => ({ name: d + "/", data: new Uint8Array(0) })).concat(job.files.map((f) => ({ name: f.path, data: enc.encode(f.text) })), [long]);
    const tgz = await F.gzip(F.tar(entries));
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "odb-tgz-"));
    fs.writeFileSync(path.join(tmp, "job.tgz"), tgz); fs.mkdirSync(path.join(tmp, "out"));
    cp.execFileSync("tar", ["xzf", path.join(tmp, "job.tgz"), "-C", path.join(tmp, "out")]);
    for (const f of job.files) assert.strictEqual(fs.readFileSync(path.join(tmp, "out", f.path), "utf8"), f.text, f.path);
    for (const d of job.dirs) assert(fs.statSync(path.join(tmp, "out", d)).isDirectory(), d);
    assert.strictEqual(fs.readFileSync(path.join(tmp, "out", long.name), "utf8"), "long path\n");
    fs.rmSync(tmp, { recursive: true, force: true });
    passed++; console.log("  ok  ", name);
  } catch (e) { failed++; console.error("FAIL", name + ":", e.message); }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
