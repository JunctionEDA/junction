// parts/reliability.ts — a parts-count reliability prediction (Altium's and Cadence's reliability / MTBF reports, after
// the parts-count method of MIL-HDBK-217F and the reference failure rates of Siemens SN 29500): every part gets a
// base failure rate for its class at the reference temperature (40 °C), scaled by the Arrhenius factor for the
// ambient and by the environment, plus its solder joints; the sum is the board's failure rate in FIT (failures in
// 10^9 hours) and its MTBF.  The rates are typical values for commercial parts, so the result ranks the parts that
// limit the board and compares designs; it is not a qualification figure.  Used by review_design (rule
// "reliability"), Inspect > Reliability Analysis and the harness (Board.reliability / Schematic.reliability).

export interface RelPart { ref: string; value: string; lib: string; footprint?: string; pins: number; fields?: Record<string, string>; dnp?: boolean; tht?: boolean }
export interface RelOptions { ambient_c?: number; environment?: string; mission_h?: number; target_mtbf_h?: number; overrides?: Record<string, number> }
export interface RelRow { ref: string; class: string; base_fit: number; pi_t: number; pi_e: number; joints: number; fit: number; share: number; source: string }
export interface RelResult { parts: number; fit: number; mtbf_h: number; mtbf_years: number; mission_h: number; reliability: number; ambient_c: number; environment: string;
  by_class: { class: string; parts: number; fit: number; share: number }[]; rows: RelRow[]; skipped: string[]; findings: { rule: string; level: "error" | "warning" | "note"; message: string; items?: string[] }[] }

/** Base failure rate (FIT at 40 °C, ground benign) and activation energy (eV) per class. */
const CLASSES: Record<string, { fit: number; ea: number; label: string }> = {
  resistor: { fit: 0.2, ea: 0.2, label: "Resistor" }, resistor_network: { fit: 0.6, ea: 0.2, label: "Resistor network" }, potentiometer: { fit: 10, ea: 0.3, label: "Potentiometer" },
  cap_ceramic: { fit: 0.5, ea: 0.3, label: "Ceramic capacitor" }, cap_tantalum: { fit: 2, ea: 0.4, label: "Tantalum capacitor" }, cap_electrolytic: { fit: 6, ea: 0.5, label: "Aluminium electrolytic capacitor" }, cap_film: { fit: 1, ea: 0.3, label: "Film capacitor" },
  inductor: { fit: 0.8, ea: 0.3, label: "Inductor / ferrite" }, transformer: { fit: 5, ea: 0.3, label: "Transformer" },
  diode: { fit: 1, ea: 0.4, label: "Diode" }, diode_power: { fit: 3, ea: 0.4, label: "Rectifier / Schottky / TVS" }, led: { fit: 2, ea: 0.4, label: "LED" },
  transistor: { fit: 2, ea: 0.5, label: "Small-signal transistor" }, transistor_power: { fit: 8, ea: 0.5, label: "Power transistor / MOSFET" },
  ic_logic: { fit: 3, ea: 0.5, label: "Logic / interface IC" }, ic_analog: { fit: 8, ea: 0.5, label: "Analog IC / op-amp" }, ic_power: { fit: 15, ea: 0.6, label: "Regulator / power IC" },
  ic_mcu: { fit: 20, ea: 0.5, label: "Microcontroller / processor / FPGA" }, ic_memory: { fit: 10, ea: 0.5, label: "Memory" }, module: { fit: 50, ea: 0.5, label: "RF or sensor module" },
  crystal: { fit: 8, ea: 0.3, label: "Crystal" }, oscillator: { fit: 15, ea: 0.4, label: "Oscillator" },
  connector: { fit: 0.4, ea: 0.1, label: "Connector (per contact)" }, switch: { fit: 6, ea: 0.1, label: "Switch / button" }, relay: { fit: 25, ea: 0.3, label: "Relay" },
  fuse: { fit: 3, ea: 0.2, label: "Fuse / PTC" }, battery: { fit: 40, ea: 0.5, label: "Battery / holder" }, other: { fit: 5, ea: 0.4, label: "Other" },
};
/** Environment factor π_E (MIL-HDBK-217F parts-count environments, rounded). */
export const ENVIRONMENTS: Record<string, { pi: number; label: string }> = {
  ground_benign: { pi: 1, label: "Ground, benign (office, lab)" }, ground_fixed: { pi: 2, label: "Ground, fixed (industrial, outdoor enclosure)" },
  ground_mobile: { pi: 4, label: "Ground, mobile (vehicles, handheld)" }, naval: { pi: 5, label: "Naval, sheltered" }, airborne: { pi: 6, label: "Airborne, inhabited" },
  automotive: { pi: 8, label: "Automotive, under the hood" }, space: { pi: 0.5, label: "Space, flight" },
};
const JOINT_FIT = { smd: 0.02, tht: 0.04 };
const K_BOLTZ = 8.617e-5, T_REF = 40;

const has = (re: RegExp, ...s: (string | undefined)[]) => s.some((x) => x && re.test(x));
/** The reliability class of a part from its reference, value, library id and footprint. */
export function classOf(p: RelPart): { cls: string; source: string } {
  const ref = p.ref.toUpperCase(), all = `${p.value} ${p.lib} ${p.footprint || ""}`;
  const f = p.fields || {}; const given = f["Reliability Class"] || f["Reliability"]; if (given && CLASSES[given]) return { cls: given, source: "Reliability Class field" };
  const pre = (/^[A-Z]+/.exec(ref) || [""])[0];
  if (pre === "R" || pre === "RN") return has(/array|network|RN\d|x4|4x/i, all) || pre === "RN" ? { cls: "resistor_network", source: "reference" } : has(/pot|trim/i, all) ? { cls: "potentiometer", source: "value" } : { cls: "resistor", source: "reference" };
  if (pre === "RV" || pre === "VR") return { cls: "potentiometer", source: "reference" };
  if (pre === "C") {
    if (has(/CP_|Elec|electrolytic|CAP_?ALU|_Radial|CP_Elec|aluminium|aluminum/i, p.lib, p.footprint, p.value)) return { cls: "cap_electrolytic", source: "library / footprint" };
    if (has(/tant|CP_Tantalum|TAJ|T491|T520|_Tantalum/i, all)) return { cls: "cap_tantalum", source: "library / footprint" };
    if (has(/film|MKT|MKP|_Film/i, all)) return { cls: "cap_film", source: "library / footprint" };
    return { cls: "cap_ceramic", source: "reference" };
  }
  if (pre === "L" || pre === "FB") return { cls: "inductor", source: "reference" };
  if (pre === "T" || pre === "TR") return { cls: "transformer", source: "reference" };
  if (pre === "D" || pre === "LED") {
    if (pre === "LED" || has(/^LED|LED_|:LED|WS28|SK68|APA10/i, p.value, p.lib)) return { cls: "led", source: "library" };
    return has(/schottky|SS\d|SMAJ|SMBJ|TVS|1N54|1N40|MBR|STPS|rectifier|zener|SMF/i, all) ? { cls: "diode_power", source: "value" } : { cls: "diode", source: "reference" };
  }
  if (pre === "Q" || pre === "M") return has(/D2PAK|DPAK|TO-220|TO-252|TO-263|PowerPAK|SO-8|PDFN|SON|DFN|CSD|IRF|AO4|SI4|power/i, p.footprint, p.value, p.lib) ? { cls: "transistor_power", source: "footprint" } : { cls: "transistor", source: "reference" };
  if (pre === "Y" || pre === "X" || pre === "XTAL") return has(/osc|TCXO|VCXO|SiT|ASE|ASDM/i, all) || p.pins >= 4 && has(/osc/i, all) ? { cls: "oscillator", source: "value" } : { cls: "crystal", source: "reference" };
  if (pre === "J" || pre === "P" || pre === "CN" || pre === "CON" || pre === "X" || pre === "USB") return { cls: "connector", source: "reference" };
  if (pre === "SW" || pre === "S" || pre === "BTN") return { cls: "switch", source: "reference" };
  if (pre === "K" || pre === "RL") return { cls: "relay", source: "reference" };
  if (pre === "F" || pre === "PTC") return { cls: "fuse", source: "reference" };
  if (pre === "BT" || pre === "B" || pre === "BAT") return { cls: "battery", source: "reference" };
  if (pre === "U" || pre === "IC" || pre === "A" || pre === "MOD" || pre === "M") {
    if (has(/ESP32-|ESP8266|WROOM|WROVER|nRF52\d+-?mod|module|RFM\d|SX12|BME|BMP|MPU|ICM|SIM\d{3}|NINA|BM\d{2}|E73|_Module|RF_Module/i, all)) return { cls: "module", source: "library" };
    if (has(/STM32|ATSAM|ATMEGA|ATTINY|RP2040|RP2350|ESP32|nRF5|PIC\d|MSP430|LPC\d|iCE40|ECP5|XC7|GD32|CH5\d|CH32|EFM32|SAMD|IMX|FPGA|MCU|Processor/i, all)) return { cls: "ic_mcu", source: "value" };
    if (has(/flash|eeprom|sram|dram|ddr|W25Q|AT24|IS62|MX25|24LC|25LC|AT25|psram|memory/i, all)) return { cls: "ic_memory", source: "value" };
    if (has(/LDO|regulator|buck|boost|TPS|LM1117|AMS1117|AP2112|MP\d{4}|LT\d{4}|TLV7|XC62|charger|BQ\d|MCP738|power|converter|Regulator_/i, all)) return { cls: "ic_power", source: "value" };
    if (has(/opamp|op-amp|OPA\d|LM358|TL07|MCP60|AD8|INA\d|comparator|ADC|DAC|Amplifier_|Analog|LMV|TLV9/i, all)) return { cls: "ic_analog", source: "value" };
    return { cls: "ic_logic", source: "reference" };
  }
  return { cls: "other", source: "no class from the reference" };
}

/** The prediction for a set of parts.  ambient_c is the board's operating temperature (default 40 °C); a part's own
 *  "Temperature" field overrides it for that part; "FIT" or "Failure Rate" fields override the base rate. */
export function reliability(parts: RelPart[], o: RelOptions = {}): RelResult {
  const ambient = Number.isFinite(o.ambient_c) ? Number(o.ambient_c) : 40;
  const envKey = o.environment && ENVIRONMENTS[o.environment] ? o.environment : "ground_benign"; const piE = ENVIRONMENTS[envKey]!.pi;
  const mission = o.mission_h && o.mission_h > 0 ? o.mission_h : 5 * 8760;
  const rows: RelRow[] = []; const skipped: string[] = [];
  const piT = (ea: number, t: number) => Math.exp((ea / K_BOLTZ) * (1 / (T_REF + 273.15) - 1 / (t + 273.15)));
  for (const p of parts) {
    if (p.dnp) { skipped.push(`${p.ref} (do not populate)`); continue; }
    if (/^#/.test(p.ref) || /^(TP|MH|H|FID|NT|JP|SB|G|LOGO)\d/i.test(p.ref)) { skipped.push(`${p.ref} (no part fitted)`); continue; }
    const { cls, source } = classOf(p); const c = CLASSES[cls]!;
    const f = p.fields || {}; const fitField = Number(String(f.FIT || f["Failure Rate"] || "").replace(/\s*FIT$/i, ""));
    let base = o.overrides && typeof o.overrides[p.ref] === "number" ? o.overrides[p.ref]! : Number.isFinite(fitField) && fitField > 0 ? fitField : c.fit;
    let src = o.overrides && typeof o.overrides[p.ref] === "number" ? "given" : Number.isFinite(fitField) && fitField > 0 ? "FIT field" : source;
    if (cls === "connector" && !(Number.isFinite(fitField) && fitField > 0)) { base = c.fit * Math.max(1, p.pins); src += `, ${p.pins} contacts`; }
    if (cls === "ic_mcu" || cls === "ic_logic" || cls === "ic_memory") base += 0.02 * Math.max(0, p.pins - 8);
    const t = Number(String(f.Temperature || f["Operating Temperature"] || "").replace(/\s*°?C$/i, "")); const temp = Number.isFinite(t) && String(f.Temperature || "").trim() ? t : ambient;
    const pt = piT(c.ea, temp); const joints = Math.max(1, p.pins) * (p.tht ? JOINT_FIT.tht : JOINT_FIT.smd);
    rows.push({ ref: p.ref, class: c.label, base_fit: +base.toFixed(3), pi_t: +pt.toFixed(3), pi_e: piE, joints: +joints.toFixed(3), fit: (base * pt + joints) * piE, share: 0, source: src });
  }
  const total = rows.reduce((s, r) => s + r.fit, 0);
  for (const r of rows) r.share = total ? r.fit / total : 0;
  rows.sort((a, b) => b.fit - a.fit);
  const byClass = new Map<string, { parts: number; fit: number }>();
  for (const r of rows) { const e = byClass.get(r.class) || { parts: 0, fit: 0 }; e.parts++; e.fit += r.fit; byClass.set(r.class, e); }
  const mtbf = total > 0 ? 1e9 / total : Infinity;
  const res: RelResult = { parts: rows.length, fit: +total.toFixed(2), mtbf_h: Math.round(mtbf), mtbf_years: +(mtbf / 8760).toFixed(1), mission_h: mission, reliability: +Math.exp(-total * 1e-9 * mission).toFixed(5), ambient_c: ambient, environment: ENVIRONMENTS[envKey]!.label,
    by_class: Array.from(byClass.entries()).map(([k, v]) => ({ class: k, parts: v.parts, fit: +v.fit.toFixed(2), share: +(total ? v.fit / total : 0).toFixed(3) })).sort((a, b) => b.fit - a.fit),
    rows: rows.map((r) => Object.assign(r, { fit: +r.fit.toFixed(3), share: +r.share.toFixed(4) })), skipped, findings: [] };
  const F = res.findings;
  F.push({ rule: "reliability.mtbf", level: "note", message: `Predicted ${res.fit} FIT for ${res.parts} parts at ${ambient} °C, ${res.environment.toLowerCase()}: MTBF ${res.mtbf_h.toLocaleString("en-US")} h (${res.mtbf_years} years), ${(res.reliability * 100).toFixed(2)} % surviving ${Math.round(mission / 8760 * 10) / 10} years. Parts-count method with typical commercial rates; it ranks what limits the board.` });
  if (o.target_mtbf_h && mtbf < o.target_mtbf_h) F.push({ rule: "reliability.target", level: "error", message: `The predicted MTBF (${res.mtbf_h.toLocaleString("en-US")} h) is below the target of ${o.target_mtbf_h.toLocaleString("en-US")} h. The largest contributors are listed under reliability.hotspot.`, items: rows.slice(0, 6).map((r) => r.ref) });
  const top = rows.filter((r) => r.share >= 0.2);
  if (top.length) F.push({ rule: "reliability.hotspot", level: "warning", message: `${top.map((r) => `${r.ref} (${r.class.toLowerCase()}, ${(r.share * 100).toFixed(0)} %)`).join(", ")} ${top.length === 1 ? "carries" : "carry"} a fifth or more of the board's failure rate: a better grade, a lower temperature or derating there moves the MTBF most.`, items: top.map((r) => r.ref) });
  const elec = rows.filter((r) => r.class.startsWith("Aluminium"));
  if (elec.length) F.push({ rule: "reliability.electrolytic", level: "warning", message: `Aluminium electrolytic capacitors wear out (their life halves for every 10 °C): ${elec.map((r) => r.ref).join(", ")}. Check the rated life at the ripple current and temperature, or use ceramic or polymer parts.`, items: elec.map((r) => r.ref) });
  if (ambient > 70) F.push({ rule: "reliability.temperature", level: "warning", message: `At ${ambient} °C every semiconductor fails ${rows.length ? (rows.find((r) => /IC|transistor/i.test(r.class))?.pi_t ?? piT(0.5, ambient)).toFixed(1) : "several"} times as often as at 40 °C; check each part's temperature range and derating.` });
  const unknown = rows.filter((r) => r.class === "Other");
  if (unknown.length) F.push({ rule: "reliability.unclassified", level: "note", message: `No class could be read for ${unknown.map((r) => r.ref).join(", ")}; they count as ${CLASSES.other!.fit} FIT. Give them a "Reliability Class" or "FIT" field.`, items: unknown.map((r) => r.ref) });
  return res;
}

export const RELIABILITY_CLASSES = Object.fromEntries(Object.entries(CLASSES).map(([k, v]) => [k, { label: v.label, fit: v.fit, ea: v.ea }]));

/* eslint-disable @typescript-eslint/no-explicit-any */
/** The parts of a sheet (its symbols, a multi-unit part once, power symbols left out) or of the board (its
 *  footprints with their pad count and whether any pad is through-hole), as the prediction reads them. */
export function reliabilityParts(doc: any): RelPart[] {
  const W = globalThis as any; const k = W.KiCadCanvas; const out: RelPart[] = [];
  const props = (node: any): Record<string, string> => { const f: Record<string, string> = {}; for (const pr of k.kids(node, "property")) f[k.str(pr[1])] = k.str(pr[2]); return f; };
  if (doc.type === "sch") {
    const s = W.CollabTools && W.CollabTools.sch; if (!s) throw new Error("The schematic tools are not loaded.");
    const seen = new Set<string>();
    for (const it of doc.items.values() as Iterable<any>) {
      if (it.kind !== "symbol") continue;
      let power = false; try { power = !!s._.isPowerSymbol(doc, it.lib || ""); } catch { power = /^power:/i.test(it.lib || ""); }
      if (power || !it.ref || seen.has(it.ref)) continue; seen.add(it.ref);
      const f = props(it.node); let pins = 2; try { pins = s._.symbolPins(doc, it).length; } catch { /* keep two */ }
      const dnp = k.kid(it.node, "dnp");
      out.push({ ref: it.ref, value: it.value || "", lib: it.lib || "", footprint: f.Footprint || "", pins, fields: f, dnp: !!(dnp && k.str(dnp[1]) === "yes") });
    }
  } else {
    const P = W.PcbTools; if (!P) throw new Error("The board tools are not loaded.");
    for (const it of doc.items.values() as Iterable<any>) {
      if (it.kind !== "footprint" || !it.ref) continue;
      const pads = P.padsOf(it).filter((p: any) => p.number && p.type !== "np_thru_hole");
      const attr = k.kid(it.node, "attr"); const flags: string[] = attr ? attr.slice(1).map((x: any) => k.str(x)) : [];
      if (flags.includes("board_only") && !pads.length) continue;
      out.push({ ref: it.ref, value: it.value || "", lib: it.lib || "", footprint: it.lib || "", pins: new Set(pads.map((p: any) => p.number)).size, fields: props(it.node), dnp: flags.includes("dnp"), tht: pads.some((p: any) => p.type === "thru_hole") });
    }
  }
  return out;
}
