// fab-stackups.test.ts — the manufacturer stackups (fab-stackups.ts): `npm run test:fabstackups`.
// Every stackup must make a whole KiCad stack (one dielectric per copper gap, rows with material, Er and loss), its
// published total must match the layers (within the fab's own rounding), and applying one must replace the stack.
import { FAB_STACKUPS, VENDORS, applyFabStackup, buildThickness, colorCss, flexPartOf, layerCount, CHECKED } from "./fab-stackups";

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

console.log(`\nfab-stackups: ${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
