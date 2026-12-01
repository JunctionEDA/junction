// fab-stackups.test.ts — the manufacturer stackups (fab-stackups.ts): `npm run test:fabstackups`.
// Every stackup must make a whole KiCad stack (one dielectric per copper gap, rows with material, Er and loss), its
// published total must match the layers (within the fab's own rounding), and applying one must replace the stack.
import { BOARD_TYPES, OPTION_KEYS, buildOptions, matchFabOptions, resolveFabOptions, FAB_STACKUPS, VENDORS, applyFabStackup, buildThickness, colorCss, flexPartOf, layerCount, CHECKED } from "./fab-stackups";

declare const process: { exit(code: number): void };
let passed = 0, failed = 0;
function test(name: string, fn: () => void): void { try { fn(); passed++; console.log("  ok   " + name); } catch (e) { failed++; console.log("  FAIL " + name + "\n       " + String((e as Error).stack || e).split("\n").slice(0, 6).join("\n       ")); } }
function ok(c: unknown, msg: string): void { if (!c) throw new Error(msg); }

test("every stackup is a whole stack with its source and date", () => {
  const ids = new Set<string>();
  for (const b of FAB_STACKUPS) {
    ok(!ids.has(b.id), `duplicate id ${b.id}`); ids.add(b.id);
    ok(b.copper.length >= 2 && b.copper.length % 2 === 0, `${b.id}: KiCad copper count ${b.copper.length}`);
    ok(b.gaps.length === b.copper.length - 1, `${b.id}: ${b.gaps.length} gaps for ${b.copper.length} copper`);
    ok(/^https:\/\//.test(b.source) && b.checked === CHECKED, `${b.id}: source/date`);
    ok(VENDORS.some((v) => v.name === b.vendor), `${b.id}: vendor ${b.vendor}`);
  }
  ok(FAB_STACKUPS.length > 150, `only ${FAB_STACKUPS.length} stackups`);
});

test("each fab's published total is the sum of its layers (within 10 % or 0.03 mm)", () => {
  for (const b of FAB_STACKUPS) {
    if (b.vendor === "JLCPCB" && b.type === "rigid" && b.copper.length > 2) continue;   // the impedance page gives no totals
    if (b.vendor === "PCBWay" && b.type === "rigid" && b.copper.length > 2) continue;   // laminated thickness before plating and mask
    const t = buildThickness(b), tol = Math.max(0.03, b.nominal * 0.1);
    ok(Math.abs(t - b.nominal) <= tol, `${b.id}: stack ${t} mm, nominal ${b.nominal} mm`);
  }
});

test("flex: every layer count the fabs publish is there, coverlay instead of mask", () => {
  const counts = (v: string) => [...new Set(FAB_STACKUPS.filter((b) => b.vendor === v && b.type === "flex").map(layerCount))].sort((a, b) => a - b).join(",");
  ok(counts("JLCPCB") === "1,2,4", `JLCPCB flex ${counts("JLCPCB")}`);
  ok(counts("PCBWay") === "1,2,4,6,8,10,12,14,16", `PCBWay flex ${counts("PCBWay")}`);
  const b = FAB_STACKUPS.find((x) => x.id === "PCBWay 4L polyimide")!;
  const L = applyFabStackup(b, []);
  const mask = L.find((l) => l.name === "F.Mask")!;
  ok(/coverlay/i.test(mask.material || "") && mask.color === "Yellow" && mask.epsilonR === 3.5, `coverlay row ${JSON.stringify(mask)}`);
  ok(L.filter((l) => l.type === "copper").length === 4, "four copper rows");
  ok(L.filter((l) => /^dielectric/.test(l.name)).every((l) => l.material && l.epsilonR && l.lossTangent !== undefined && l.color === "Polyimide"), "dielectrics filled in");
});

test("applying replaces the stack: no FR4 left from a rigid board, thickness of the flex", () => {
  const rigid = applyFabStackup(FAB_STACKUPS.find((x) => x.id === "JLCPCB 2L 1.6 mm · 1 oz copper")!, [], { mask: "Black", silk: "White" });
  ok(rigid.find((l) => l.name === "dielectric 1")!.material === "FR4", "rigid FR4 core");
  ok(rigid.find((l) => l.name === "F.Mask")!.color === "Black" && rigid.find((l) => l.name === "B.SilkS")!.color === "White", "colours");
  const b = FAB_STACKUPS.find((x) => x.id === "JLCPCB 2L polyimide 25 µm · 0.5 oz")!;
  const L = applyFabStackup(b, rigid);
  ok(!L.some((l) => /FR4/.test(l.material || "")), "FR4 is gone");
  ok(Math.abs(buildThickness(b) - 0.116) < 1e-6, `JLC 2L 0.5 oz is ${buildThickness(b)}`);
  ok(L.find((l) => l.name === "F.SilkS")!.material === rigid.find((l) => l.name === "F.SilkS")!.material, "silkscreen material kept");
});

test("a 1-layer flex keeps an empty B.Cu and no bottom coverlay", () => {
  const b = FAB_STACKUPS.find((x) => x.id === "JLCPCB 1L polyimide 25 µm · 0.5 oz")!;
  const L = applyFabStackup(b, []);
  ok(layerCount(b) === 1 && L.find((l) => l.name === "B.Cu")!.thickness === 0 && L.find((l) => l.name === "B.Mask")!.thickness === 0, "empty bottom");
  ok(Math.abs(buildThickness(b) - 0.0705) < 1e-6, `${buildThickness(b)}`);
});

test("rigid-flex hands its flex part to Rigid-Flex Setup", () => {
  const b = FAB_STACKUPS.find((x) => x.type === "rigid-flex")!;
  const f = flexPartOf(b)!;
  ok(f.layers.join(",") === "In1.Cu,In2.Cu" && f.core === 0.051 && f.coverlayTop === 0.0275, JSON.stringify(f));
});

test("every colour a fab offers draws a swatch", () => {
  for (const v of VENDORS) for (const c of [...v.mask, ...v.silk, ...(v.coverlay || [])]) ok(colorCss(c), `${v.name}: ${c}`);
});

test("order options: every stackup of every fab is reachable from the dropdowns, and every combination resolves", () => {
  for (const b of FAB_STACKUPS) {
    const o = buildOptions(b), picks = Object.fromEntries(OPTION_KEYS.map(([k]) => [k, o[k][0]]));
    ok(resolveFabOptions(b.vendor, b.type, picks).build === b, `${b.id} is not reachable`);
  }
  // walk every value of every dropdown in order: each choice still resolves to a build that has it
  for (const v of VENDORS) for (const [t] of BOARD_TYPES) {
    const walk = (picks: Record<string, string>, depth: number): void => {
      const r = resolveFabOptions(v.name, t, picks); if (!r.builds.length) return;
      ok(r.build, `${v.name} ${t} ${JSON.stringify(picks)} resolves to nothing`);
      const d = r.dims[depth]; if (!d) return;
      for (const x of d.values) {
        const next = { ...picks, [d.key]: x }, r2 = resolveFabOptions(v.name, t, next);
        ok(r2.build && buildOptions(r2.build)[d.key][0] === x, `${v.name} ${t} ${d.key}=${x}`);
        walk(next, depth + 1);
      }
    };
    walk({}, 0);
  }
});

test("order options: PCBWay 4-layer offers residual copper, JLCPCB 4-layer the impedance stackups", () => {
  const p = resolveFabOptions("PCBWay", "rigid", { layers: "4 layers", thickness: "1.6 mm", outer: "1 oz" });
  ok(p.dims.map((d) => d.key).join(",") === "layers,thickness,outer,inner,residual", p.dims.map((d) => d.key).join(","));
  ok(p.dims.find((d) => d.key === "residual")!.values.join(",") === "30%,50%,70%", "residual values");
  ok(p.dims.find((d) => d.key === "thickness")!.values.join(",") === "0.4 mm,0.6 mm,0.8 mm,1 mm,1.2 mm,1.6 mm,2 mm,2.4 mm", "4L thicknesses");
  const j = resolveFabOptions("JLCPCB", "rigid", { layers: "4 layers" });
  ok(j.dims.find((d) => d.key === "build")!.values.length === 18, "JLC 4L impedance stackups");
  const m = matchFabOptions("pcbway", "rigid", { layers: 4, thickness: 1.0, outer: "2 oz", residual: "50" });
  ok("build" in m && m.build.id === "PCBWay 4L #27 · 50% residual copper", JSON.stringify(m));
  const e = matchFabOptions("PCBWay", "rigid", { layers: 4, thickness: 1.6 });
  ok("error" in e && /outer/.test(e.error), JSON.stringify(e));
  ok("error" in matchFabOptions("PCBWay", "rigid", { layers: 4, thickness: 0.3 }), "0.3 mm is not offered");
});

console.log(`\nfab-stackups: ${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
