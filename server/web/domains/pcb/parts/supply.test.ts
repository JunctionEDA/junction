// supply.test.ts — live BOM pricing and supply risk (supply.ts) and the ERP / PLM templates (bom-templates.ts).
// Run: npm run test:supply
import { bestOffer, priceOffer, summarize, supplyRisk, quoteItems, type Offer } from "./supply";
import { BUILTIN_TEMPLATES, cleanTemplate, fill, ipnOf, plmLines, renderTemplate, templatesOf, templateJson } from "./bom-templates";
import type { BomLine } from "./bom";
import { matchTarget, rankMatches } from "./bom-match";
import { defaultPartFilters, matchesPart, selectedVendors } from "../library/part-filters";

declare const require: (m: string) => unknown;
declare const process: { exit(code: number): void };
const assert = require("assert/strict") as { equal(a: unknown, b: unknown, m?: string): void; deepEqual(a: unknown, b: unknown, m?: string): void; ok(v: unknown, m?: string): void };

let passed = 0, failed = 0;
function test(name: string, fn: () => void): void { try { fn(); passed++; console.log("  ok   " + name); } catch (e) { failed++; console.log("  FAIL " + name + "\n       " + String((e as Error).stack || e).split("\n").slice(0, 10).join("\n       ")); } }

const offer = (vendor: string, stock: number | null, prices: [number, number][], o: Partial<Offer> = {}): Offer => ({
  vendor, vendor_name: vendor.toUpperCase(), vendor_id: `${vendor}-1`, mpn: "X1", manufacturer: "Maker", description: "", package: "", category: "", datasheet: "", image: "", url: "", stock,
  prices: prices.map(([qty, price]) => ({ qty, price, currency: o.prices && o.prices[0] ? o.prices[0].currency : "USD" })), attributes: {}, assembly: "", lifecycle: "", ...o, ...(o.prices ? {} : {}) } as Offer);

test("part search can combine suppliers without changing the saved hidden list or the next dialog", () => {
  const f = defaultPartFilters(), hidden = new Set(["mouser"]);
  f.kicad = false;
  f.vendors = ["lcsc", "digikey"];
  assert.deepEqual(selectedVendors(f, hidden, "STM32"), ["lcsc", "digikey"]);
  assert.deepEqual(selectedVendors(f, hidden, " c25804 "), ["lcsc"]);
  hidden.add("lcsc");
  assert.deepEqual(selectedVendors(f, hidden, "C25804"), []);
  assert.deepEqual(selectedVendors(f, hidden, "STM32"), ["digikey"]);
  f.vendors = [];
  assert.deepEqual(selectedVendors(f, hidden), []);
  assert.deepEqual([...hidden], ["mouser", "lcsc"]);
  assert.equal(defaultPartFilters().kicad, true);
  assert.deepEqual(selectedVendors(defaultPartFilters(), hidden), ["digikey", "farnell"]);
});

test("LCSC assembly filters distinguish Basic, Preferred, Extended and unknown without filtering DigiKey", () => {
  const f = defaultPartFilters();
  f.vendors = ["lcsc", "digikey"];
  const matches = (assembly?: string) => matchesPart(f, { vendor: "lcsc", assembly });
  assert.equal(matches(), true);
  for (const selected of [["basic"], ["extended"], ["preferred"], ["basic", "extended"]]) {
    f.assembly = selected;
    assert.deepEqual(["basic", "preferred", "extended"].filter(matches), selected);
    assert.equal(matches(), false);
    assert.equal(matches(""), false);
    assert.equal(matchesPart(f, { vendor: "digikey" }), true);
    assert.equal(matchesPart(f, { vendor: "mouser" }), false);
  }
});

test("an offer is priced at the break for the quantity, buying at least the first break", () => {
  const o = offer("mouser", 1000, [[1, 0.1], [100, 0.05], [1000, 0.02]]);
  assert.deepEqual([priceOffer(o, 10).unit, priceOffer(o, 10).total], [0.1, 1]);
  assert.equal(priceOffer(o, 150).unit, 0.05);
  const reel = offer("digikey", 50000, [[5000, 0.004]]);
  const p = priceOffer(reel, 10); assert.equal(p.buy, 5000); assert.equal(p.total, 20);
  assert.equal(priceOffer(o, 2000).covers, false);
});

test("the best offer is the cheapest that covers the order, else the deepest stock", () => {
  const a = offer("lcsc", 20, [[1, 0.01]]), b = offer("mouser", 5000, [[1, 0.05]]), c = offer("digikey", 9000, [[1, 0.04]]);
  assert.equal(bestOffer([a, b, c], 100)!.offer.vendor, "digikey", "LCSC is cheaper but short");
  assert.equal(bestOffer([a, b, c], 10)!.offer.vendor, "lcsc");
  assert.equal(bestOffer([a], 100)!.offer.vendor, "lcsc", "nobody covers it: the most stock");
  assert.equal(bestOffer([], 1), null);
  // currencies are compared in dollars
  const gbp = offer("farnell", 1000, [[1, 0.035]], { prices: [{ qty: 1, price: 0.035, currency: "GBP" }] });
  assert.equal(bestOffer([gbp, offer("mouser", 1000, [[1, 0.04]])], 10)!.offer.vendor, "mouser", "£0.035 is more than $0.04");
});

test("supply risk: stock depth, lead time, single source, lifecycle", () => {
  const deep = [offer("lcsc", 100000, [[1, 0.01]]), offer("mouser", 50000, [[1, 0.01]]), offer("digikey", 80000, [[1, 0.01]])];
  const r0 = supplyRisk(deep, 100, 1); assert.equal(r0.score, 0); assert.equal(r0.level, "low"); assert.equal(r0.distributors, 3);
  assert.equal(supplyRisk(deep, 100, 0).score, 10, "no approved alternate");
  const one = supplyRisk([offer("mouser", 300, [[1, 1]], { lead_weeks: 30 })], 100, 0);
  assert.deepEqual(one.factors.map((f) => f.code).sort(), ["lead_time", "no_alternate", "single_distributor", "thin_stock"]);
  assert.equal(one.score, 15 + 40 + 15 + 10, "under five builds of stock doubles the lead time's weight");
  assert.equal(one.level, "critical");
  const obs = supplyRisk([offer("digikey", 1e6, [[1, 1]], { lifecycle: "Obsolete" })], 10, 1);
  assert.ok(obs.factors.some((f) => f.code === "lifecycle" && f.points === 40)); assert.equal(obs.level, "high");
  const none = supplyRisk([], 10, 0); assert.equal(none.score, 70); assert.equal(none.level, "critical");
  const zero = supplyRisk([offer("lcsc", 0, [[1, 1]])], 10, 1); assert.ok(zero.factors.some((f) => f.code === "no_stock"));
});

test("summarize: best mix, each distributor alone, risk spread", () => {
  const quotes = [
    { key: "a", mpn: "A", manufacturer: "", errors: [], offers: [offer("lcsc", 1000, [[1, 0.01]]), offer("mouser", 1000, [[1, 0.02]])] },
    { key: "b", mpn: "B", manufacturer: "", errors: [], offers: [offer("mouser", 10, [[1, 1]])] },
  ];
  const s = summarize([{ key: "a", need: 10, alternates: 1, chosen: true }, { key: "b", need: 5, alternates: 0, chosen: true }, { key: "c", need: 1, alternates: 0, chosen: false }], quotes);
  assert.ok(Math.abs(s.best_total_usd - (0.1 + 5)) < 1e-9); assert.equal(s.priced, 2); assert.equal(s.unpriced, 1);
  const m = s.by_vendor.find((v) => v.vendor === "mouser")!; assert.equal(m.lines, 2); assert.ok(Math.abs(m.total - 5.2) < 1e-9);
  assert.equal(s.by_vendor.find((v) => v.vendor === "lcsc")!.lines, 1);
  assert.equal(s.risk.low + s.risk.medium + s.risk.high + s.risk.critical, 2, "a line with no part chosen is not scored");
});

test("quote items: the line's MPN and the vendor part it names", () => {
  assert.deepEqual(quoteItems([{ key: "k", mpn: "M", manufacturer: "Mk", vendor: "lcsc", vendorId: "C1" }, { key: "z", mpn: "", manufacturer: "", vendor: null, vendorId: "" }]),
    [{ key: "k", mpn: "M", manufacturer: "Mk", vendor: "lcsc", id: "C1" }]);
});

const line = (refs: string[], o: Partial<BomLine> = {}): BomLine => ({ key: refs[0], refs, ids: [], value: "10k", footprint: "Resistor_SMD:R_0402_1005Metric", vendor: "lcsc", vendorId: "C25744", mpn: "RC0402FR-0710KL", manufacturer: "YAGEO", part: null, err: "", loading: false, elsewhere: [], fields: { "Part Number": "100-0001", Tolerance: "1%" }, ...o });

const unassigned = { ids: ["1"], vendor: null, vendorId: "", mpn: "", manufacturer: "" };
test("LCSC matching requires the component value and case, enough stock and an active listing", () => {
  const target = matchTarget(line(["C2"], { ...unassigned, value: "100 nF", footprint: "Capacitor_SMD:C_0603_1608Metric_Pad1.08x0.95mm_HandSolder" }))!;
  assert.equal(target.query, "100nF 0603");
  const cap = offer("lcsc", 4, [[1, 0.02]], { vendor_id: "C1", description: "0.1µF 50V X7R", package: "0603(1608 Metric)", assembly: "extended" });
  const basic = { ...cap, assembly: "basic", vendor_id: "C2", description: "", attributes: { Capacitance: "100nF" } };
  const wrong = [{ description: "1100nF" }, { description: "100pF" }, { category: "Diodes" }, { package: "0402" },
    { package: "0603 Metric" }, { stock: 3 }, { stock: null }, { vendor: "digikey" }, { lifecycle: "Obsolete" }];
  assert.deepEqual(rankMatches(target, [cap, basic, ...wrong.map(o => ({ ...cap, ...o }))], 4).map(p => p.vendor_id), ["C2", "C1"]);
});
test("RKM, scaled units, manufacturer codes and ambiguous lines", () => {
  const hit = offer("lcsc", 10, [], { vendor_id: "C5", package: "0402", description: "4.7kΩ" });
  const t = matchTarget(line(["R1"], { ...unassigned, value: "4k7" }))!;
  assert.equal(t.query, "4.7kΩ 0402");
  assert.equal(rankMatches(t, [hit, { ...hit, description: "47kΩ" }, { ...hit, category: "Inductors" }], 1).length, 1);
  assert.equal(rankMatches(t, [hit], 1, "Other").length, 0);
  assert.equal(matchTarget(line(["L3"], { ...unassigned, value: "2u2", footprint: "L_0805_2012Metric" }))!.query, "2.2uH 0805");
  assert.equal(matchTarget(line(["C2"], { ...unassigned, value: "220uF", footprint: "CP_Axial_L18.0mm_D6.5mm_P25.00mm" })), null);
  const ic = matchTarget(line(["U1"], { ...unassigned, value: "LM358", mpn: "LM358DR", footprint: "SOIC-8_3.9x4.9mm_P1.27mm" }))!;
  const chip = { ...hit, package: "SOIC-8", mpn: "LM358DR" };
  assert.deepEqual(rankMatches(ic, [chip, { ...chip, mpn: "LM358" }, { ...chip, package: "SOIC-16" }], 1), [chip]);
  for (const o of [{ vendor: "digikey" }, { ids: [] }, { footprint: "" }, { footprint: "R_Array_0402" }, { value: "10K 1%" }, { value: "DNP" }])
    assert.equal(matchTarget(line(["R1"], { ...unassigned, ...o })), null);
});

test("Auto Match LCSC uses the symbol or part name and checks the value and package together", () => {
  const soic = { ...unassigned, footprint: "Package_SO:SOIC-8_3.9x4.9mm_P1.27mm" };
  const ic = offer("lcsc", 32, [], { vendor_id: "C12", mpn: "LM358DR", package: "SOIC-8" });
  for (const identity of [
    { name: "Amplifier:LM358DR", value: "Op amp" },
    { fields: { "Part Name": "LM358DR" }, value: "" },
    { name: "LM358", value: "LM358DR" },
    { value: "LM358DR" },
  ]) {
    const t = matchTarget(line(["U1"], { ...soic, ...identity }))!;
    assert.equal(t.query, "LM358DR");
    assert.deepEqual(rankMatches(t, [ic, { ...ic, package: "TSSOP-8" }, { ...ic, mpn: "LM358D" }], 1), [ic]);
  }
  const r = { ...unassigned, value: "10K", name: "RC0402FR-0710KL" };
  const resistor = offer("lcsc", 20, [], { vendor_id: "C25744", mpn: r.name, package: "0402", description: "10kΩ" });
  const t = matchTarget(line(["R1"], r))!;
  assert.deepEqual(rankMatches(t, [resistor, { ...resistor, mpn: "OTHER" }, { ...resistor, description: "1kΩ" }], 1), [resistor]);
  assert.equal(matchTarget(line(["R1"], { ...unassigned, value: "", name: "4K7" }))?.query, "4.7KΩ 0402");
  assert.equal(matchTarget(line(["R1"], { ...r, name: "20k" })), null);
  assert.equal(matchTarget(line(["U1"], { ...soic, name: "LM358DR", value: "NE555" })), null);
  assert.equal(matchTarget(line(["U1"], { ...soic, name: "LM358DR", value: "DNP" })), null);
});

test("templates: tokens, fields, quoting, one row per reference, SAP numbering", () => {
  const ls = [line(["R1", "R2"]), line(["U1"], { value: "RP2040", mpn: "RP2040", manufacturer: "Raspberry Pi", vendor: null, vendorId: "", fields: { IPN: "200-7" }, footprint: "Package_DFN_QFN:QFN-56" })];
  assert.equal(fill("{value} {field:Tolerance} {ipn}", ls[0], 0, 1), "10k 1% 100-0001");
  assert.equal(ipnOf(ls[1]), "200-7");
  const erp = renderTemplate(BUILTIN_TEMPLATES.find((t) => t.id === "erp-generic")!, ls, 3).split("\r\n");
  assert.equal(erp[0], "Line,Item Number,Description,Manufacturer,Manufacturer Part Number,Quantity,Unit of Measure,Reference Designators");
  assert.equal(erp[1], '1,100-0001,10k RC0402FR-0710KL,YAGEO,RC0402FR-0710KL,2,EA,"R1,R2"');
  const sap = renderTemplate(BUILTIN_TEMPLATES.find((t) => t.id === "sap-cs01")!, ls).split("\r\n");
  assert.equal(sap[1], "0010\tL\t100-0001\t2\tST\tR1 R2"); assert.equal(sap[2].split("\t")[0], "0020");
  const per = renderTemplate(BUILTIN_TEMPLATES.find((t) => t.id === "pick-per-ref")!, ls).split("\r\n").filter(Boolean);
  assert.equal(per.length, 4); assert.ok(per[2].startsWith("R2,10k,R_0402_1005Metric"));
  assert.equal(renderTemplate(BUILTIN_TEMPLATES.find((t) => t.id === "duro-csv")!, ls).split("\r\n")[2].split(",")[2], "Integrated Circuit");
});

test("project templates: cleaned, kept in the project file, replace a built-in of the same id", () => {
  assert.equal(cleanTemplate({ name: "x", columns: [] }), null);
  const t = cleanTemplate({ name: "Our ERP", delimiter: "tab", columns: [{ header: "PN", value: "{ipn}" }, { header: "", value: "dropped" }] })!;
  assert.equal(t.id, "our-erp"); assert.equal(t.delimiter, "\t"); assert.equal(t.columns.length, 1);
  const list = templatesOf({ junction: { bom_templates: [templateJson(t), { id: "sap-cs01", name: "Our SAP", columns: [{ header: "A", value: "{mpn}" }] }] } });
  assert.ok(list.some((x) => x.id === "our-erp" && !x.builtin));
  assert.equal(list.filter((x) => x.id === "sap-cs01").length, 1); assert.equal(list.find((x) => x.id === "sap-cs01")!.name, "Our SAP");
  assert.equal(templatesOf(null).length, BUILTIN_TEMPLATES.length);
});

test("PLM lines: number, refs, quantity, the internal part number and description", () => {
  const p = plmLines([line(["R1", "R2"])]);
  assert.deepEqual(p[0], { line: 1, refs: ["R1", "R2"], qty: 2, ipn: "100-0001", mpn: "RC0402FR-0710KL", manufacturer: "YAGEO", description: "10k RC0402FR-0710KL", value: "10k", footprint: "R_0402_1005Metric" });
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
