// kibis — KIBIS (eeschema/sim/kibis/kibis.cpp, ibis_parser.cpp): an IBIS model turned into a SPICE subcircuit for
// one pin of a component, as SPICE_GENERATOR_IBIS::IbisDevice writes it to the netlist.
//
//   * a device (KIBIS_DEVICE, an input): the pin's package R / L / C, the die's C_comp and its GND / POWER clamps
//     (IVtable::Spice, XSPICE pwl sources) on the [Voltage Range] supply;
//   * a driver (KIBIS_DRIVER_DC / _RECT / _PRBS): the same with the pullup and pulldown tables switched by the KU / KD
//     coefficients over time: from the [Ramp] for a model without a [Rising Waveform] / [Falling Waveform] pair
//     (KIBIS_PIN::getKuKdNoWaveform), else solved by ngspice from one or two waveform pairs in the deck KIBIS writes
//     for it (getKuKdOneWaveform / getKuKdTwoWaveforms, kuKdDeck here); the netlist writer hands that deck to
//     ngspice and reads back the file its `write` leaves (KibisRun, getKuKdFromFile);
//   * differential (Sim.Ibis.Diff): the two of them in one subcircuit (writeSpiceDiffDriver / writeSpiceDiffDevice).

/** IBIS_CORNER: typ, min, max. */
type Corner = 0 | 1 | 2;
type TMM = [number, number, number];
export interface IvEntry { V: number; I: TMM }
interface Dvdt { dv: number; dt: number }
interface VtEntry { t: number; V: TMM }
/** IbisWaveform: the V-T table and its fixture (R_dut / L_dut / C_dut stay 0: readWaveform stores them over the
 *  fixture's own R / L / C). */
export interface IbisWaveform { table: VtEntry[]; R_dut: number; L_dut: number; C_dut: number; R_fixture: number; L_fixture: number; C_fixture: number; V_fixture: number; V_fixture_min: number; V_fixture_max: number }
export interface IbisModelData {
  name: string; type: string;
  cComp: TMM; voltageRange: TMM;
  pulldown: IvEntry[]; pullup: IvEntry[]; gndClamp: IvEntry[]; powerClamp: IvEntry[];
  rampR: [Dvdt, Dvdt, Dvdt]; rampF: [Dvdt, Dvdt, Dvdt];
  rising: IbisWaveform[]; falling: IbisWaveform[];
  /** the [Model]'s other subparameters (Vinh, Vinl, Vmeas, Rref, Vref, Cref …) by lower-case name, typ value */
  params?: Record<string, number>;
}
export interface IbisPinData { number: string; signal: string; model: string; R: number; L: number; C: number }
export interface IbisComponentData { name: string; pins: IbisPinData[]; R: TMM; L: TMM; C: TMM }
export interface KibisFile { components: IbisComponentData[]; models: IbisModelData[]; selectors: Map<string, string[]> }

const NA = NaN;
/** IbisParser::parseDouble: a number, then an optional scale letter (M is mega); NA is no value. */
function num(s: string | undefined): number {
  if (s === undefined || s === "NA") return NA;
  const m = /^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?/.exec(s); if (!m) return NA;
  let v = Number(m[0]);
  const scale: Record<string, number> = { T: 1e12, G: 1e9, M: 1e6, k: 1e3, m: 1e-3, u: 1e-6, n: 1e-9, p: 1e-12, f: 1e-15 };
  const c = s[m[0].length]; if (c && scale[c] !== undefined) v *= scale[c];
  return v;
}
const tmm = (t: string[]): TMM => [num(t[0]), num(t[1]), num(t[2])];
/** IbisParser::parseDvdt: "dV/dt" (each with its scale), NA for none. */
function dvdt(s: string | undefined): Dvdt { if (!s || s === "NA") return { dv: NA, dt: NA }; const i = s.indexOf("/"); return i < 0 ? { dv: NA, dt: NA } : { dv: num(s.slice(0, i)), dt: num(s.slice(i + 1)) }; }
/** compareIbisWord: keywords match whatever their case, a space and an underscore alike. */
const key = (s: string): string => s.trim().toLowerCase().replace(/[ _]+/g, "_");

const WAVEFORM_SUBPARAMS: [string, "R_fixture" | "L_fixture" | "C_fixture" | "V_fixture" | "V_fixture_min" | "V_fixture_max"][] = [
  ["R_fixture", "R_fixture"], ["L_fixture", "L_fixture"], ["C_fixture", "C_fixture"], ["V_fixture", "V_fixture"], ["V_fixture_min", "V_fixture_min"],
  ["V_fixture_max", "V_fixture_max"], ["R_dut", "R_fixture"], ["L_dut", "L_fixture"], ["C_dut", "C_fixture"],
];

/** The parts of an IBIS file KIBIS uses: components (package, pins), models (type, C_comp, voltage range, the IV
 *  tables, the ramp) and model selectors. */
export function parseKibis(text: string): KibisFile {
  const out: KibisFile = { components: [], models: [], selectors: new Map() };
  let comment = "|", section = "", comp: IbisComponentData | null = null, model: IbisModelData | null = null, selector: string[] | null = null;
  let pinCols: string[] = [];
  let wf: IbisWaveform | null = null;
  for (const raw0 of text.replace(/\r\n?/g, "\n").split("\n")) {
    const ci = raw0.indexOf(comment); const raw = ci >= 0 ? raw0.slice(0, ci) : raw0;
    const kw = /^\s*\[([^\]]+)\]\s*(.*)$/.exec(raw);
    if (kw) {
      section = key(kw[1]); const arg = kw[2].trim();
      if (section === "comment_char") { const c = arg.charAt(0); if (c) comment = c; section = ""; continue; }
      if (section === "component") { comp = { name: arg, pins: [], R: [NA, NA, NA], L: [NA, NA, NA], C: [NA, NA, NA] }; out.components.push(comp); }
      else if (section === "model") {
        model = { name: arg.split(/\s+/)[0], type: "", cComp: [NA, NA, NA], voltageRange: [NA, NA, NA], pulldown: [], pullup: [], gndClamp: [], powerClamp: [], rampR: [dvdt(""), dvdt(""), dvdt("")], rampF: [dvdt(""), dvdt(""), dvdt("")], rising: [], falling: [] };
        out.models.push(model);
      } else if (section === "model_selector") { selector = []; out.selectors.set(arg.split(/\s+/)[0], selector); }
      else if (section === "pin") pinCols = arg.split(/\s+/).map((c) => c.toLowerCase());
      else if (section === "voltage_range" && model) model.voltageRange = tmm(arg.split(/\s+/));
      else if ((section === "rising_waveform" || section === "falling_waveform") && model) {
        // IbisParser::readWaveform: a new waveform at its keyword
        wf = { table: [], R_dut: 0, L_dut: 0, C_dut: 0, R_fixture: 0, L_fixture: 0, C_fixture: 0, V_fixture: 0, V_fixture_min: 0, V_fixture_max: 0 };
        (section === "rising_waveform" ? model.rising : model.falling).push(wf);
      }
      continue;
    }
    const t = raw.trim().split(/\s+/).filter(Boolean); if (!t.length) continue;
    if (section === "package" && comp) {
      const k = t[0].toLowerCase();
      if (k === "r_pkg") comp.R = tmm(t.slice(1)); else if (k === "l_pkg") comp.L = tmm(t.slice(1)); else if (k === "c_pkg") comp.C = tmm(t.slice(1));
    } else if (section === "pin" && comp && t.length >= 3) {
      const col = (n: string): number => { const i = pinCols.indexOf(n); return i < 0 ? NA : num(t[i + 1]); };
      comp.pins.push({ number: t[0], signal: t[1], model: t[2], R: col("r_pin"), L: col("l_pin"), C: col("c_pin") });
    } else if (section === "model_selector" && selector) selector.push(t[0]);
    else if (section === "model" && model) {
      const k = key(t[0]);
      if (k === "model_type") model.type = key(t.slice(1).join(" "));
      else if (k === "c_comp") model.cComp = tmm(t.slice(1));
      else if (t.length >= 2) { const v = num(t[1].replace(/^=/, "") || t[2]); if (!Number.isNaN(v)) (model.params || (model.params = {}))[k] = v; }
    } else if (model && (section === "pulldown" || section === "pullup" || section === "gnd_clamp" || section === "power_clamp")) {
      const e = { V: num(t[0]), I: tmm(t.slice(1)) };
      if (Number.isNaN(e.V)) continue;
      (section === "pulldown" ? model.pulldown : section === "pullup" ? model.pullup : section === "gnd_clamp" ? model.gndClamp : model.powerClamp).push(e);
    } else if ((section === "rising_waveform" || section === "falling_waveform") && wf) {
      // readWaveform: a subparameter "name = value" from the line's first column (R_dut, L_dut and C_dut are read
      // into the fixture's R, L and C), else a V-T table row (readVTtableEntry: the time, then typ [min [max]])
      let done = false;
      for (const [name, field] of WAVEFORM_SUBPARAMS) {
        if (!raw.startsWith(name)) continue;
        const m = /^\s*=\s*(\S+)/.exec(raw.slice(name.length)); if (!m) continue;
        const v = num(m[1]); if (Number.isNaN(v) && m[1] !== "NA") continue;
        wf[field] = v; done = true; break;
      }
      const ok = (w: string | undefined): boolean => w !== undefined && (w === "NA" || !Number.isNaN(num(w)));
      if (!done && ok(t[0]) && ok(t[1])) wf.table.push({ t: num(t[0]), V: tmm(t.slice(1)) });
    } else if (section === "ramp" && model) {
      const k = t[0].toLowerCase();
      if (k === "dv/dt_r") model.rampR = [dvdt(t[1]), dvdt(t[2]), dvdt(t[3])];
      else if (k === "dv/dt_f") model.rampF = [dvdt(t[1]), dvdt(t[2]), dvdt(t[3])];
    }
  }
  return out;
}

/** IBIS_BASE::doubleToString: std::scientific, six decimals ("5.000000e+00"). */
export function sci(x: number): string {
  if (Number.isNaN(x)) return "nan";
  if (!Number.isFinite(x)) return x > 0 ? "inf" : "-inf";
  const [m, e] = x.toExponential(6).split("e"); const n = Number(e);
  return `${m}e${n < 0 ? "-" : "+"}${String(Math.abs(n)).padStart(2, "0")}`;
}
/** IVtable::Spice: an XSPICE pwl source between two nodes (its current negated when asked), the points of the
 *  corner that has a value there. */
function ivSpice(table: IvEntry[], n: number, p1: string, p2: string, negate: boolean, modelName: string, corner: Corner): string {
  if (!table.length) return "";
  const pts = table.filter((e) => !Number.isNaN(e.I[corner]));
  let r = `a${n} %vd(${p1} ${p2}) %id(${negate ? p2 : p1} ${negate ? p1 : p2}) ${modelName}\n\n.model ${modelName} pwl(\n+ x_array=[`;
  for (const e of pts) r += sci(e.V) + "\n+";
  r += "]\n+ y_array=[";
  for (const e of pts) r += sci(e.I[corner]) + "\n+";
  return r + "]\n+ input_domain=0.05 fraction=TRUE)\n\n";
}

export interface KibisParams { supply: Corner; rpin: Corner; lpin: Corner; cpin: Corner; ccomp: Corner }
/** KIBIS_PARAMETER::SetCornerFromString: "MIN" and "MAX" as written, anything else typical. */
export const corner = (s: string): Corner => (s === "MIN" ? 1 : s === "MAX" ? 2 : 0);
export type KibisWave =
  | { kind: "none" } | { kind: "high_z" } | { kind: "stuck_high" } | { kind: "stuck_low" }
  | { kind: "rect"; ton: number; toff: number; delay: number; cycles: number }
  | { kind: "prbs"; bitrate: number; delay: number; bits: number };

const DRIVER_TYPES = new Set(["output", "i/o", "3-state", "open_drain", "i/o_open_drain", "open_sink", "i/o_open_sink", "open_source", "i/o_open_source", "output_ecl", "i/o_ecl", "3-state_ecl"]);
const DEVICE_TYPES = new Set(["input", "i/o", "i/o_open_drain", "i/o_open_sink", "i/o_open_source", "i/o_ecl"]);

/** KIBIS_MODEL::SpiceDie (no submodels): the supply, C_comp, the clamps, and for a driver the KU / KD weighted
 *  pullup and pulldown. */
function spiceDie(m: IbisModelData, p: KibisParams, i: number, driver: boolean): string {
  const s = p.supply;
  let r = `\nVPWR POWER GND ${sci(m.voltageRange[s])}\nCCPOMP DIE${i} GND ${sci(m.cComp[p.ccomp])}\n`;
  if (m.gndClamp.length) r += ivSpice(m.gndClamp, i * 4 + 1, `DIE${i}`, `GC_GND${i}`, false, `GC${i}`, s) + `VmeasGC${i} GND GC_GND${i} 0\n`;
  if (m.powerClamp.length) r += ivSpice(m.powerClamp, i * 4 + 2, `PC_PWR${i}`, `DIE${i}`, true, `PC${i}`, s) + `VmeasPC${i} POWER PC_PWR${i} 0\n`;
  if (driver && m.pulldown.length) r += ivSpice(m.pulldown, i * 4 + 3, `DIEBUFF${i}`, `PD_GND${i}`, false, `PD${i}`, s) + `VmeasPD GND PD_GND${i} 0\nBKD GND DIE${i} i=( i(VmeasPD) * v(KD) )\n`;
  if (driver && m.pullup.length) r += ivSpice(m.pullup, i * 4 + 4, `PU_PWR${i}`, `DIEBUFF${i}`, false, `PU${i}`, s) + `VmeasPU POWER PU_PWR${i} 0\nBKU POWER DIE${i} i=( -i(VmeasPU) * v(KU) )\n`;
  if (driver && (m.pullup.length || m.pulldown.length)) r += `BDIEBUFF DIEBUFF${i} GND v=v(DIE${i})\n`;
  return r;
}

/** One pin of a component with its model, ready to write. */
export interface KibisPin { comp: IbisComponentData; pin: IbisPinData; model: IbisModelData }
/** KIBIS::GetComponent, KIBIS_COMPONENT::GetPin, KIBIS::GetModel: the pin and model, or the error KiCad gives. */
export function findKibisPin(f: KibisFile, compName: string, pinName: string, modelName: string): KibisPin | string {
  const comp = f.components.find((c) => c.name === compName); if (!comp) return `Could not find IBIS component '${compName}'`;
  const pin = comp.pins.find((p) => p.number === pinName); if (!pin) return `Could not find IBIS pin '${pinName}' in component '${compName}'`;
  const model = f.models.find((m) => m.name === modelName); if (!model) return `Could not find IBIS model '${modelName}'`;
  return { comp, pin, model };
}
/** KIBIS_PIN's R / L / C: the [Pin] row's value at every corner, else the [Package] one. */
function pinRlc(k: KibisPin, which: "R" | "L" | "C", c: Corner): number { const v = k.pin[which]; return Number.isNaN(v) ? k.comp[which][c] : v; }
function pinHead(k: KibisPin, p: KibisParams): string {
  return `RPIN 1 PIN ${sci(pinRlc(k, "R", p.rpin))}\nLPIN DIE0 1 ${sci(pinRlc(k, "L", p.lpin))}\nCPIN PIN GND ${sci(pinRlc(k, "C", p.cpin))}\n`;
}

/** KIBIS_WAVEFORM_*::GenerateBitSequence and SimplifyBitSequence. */
function bitSequence(w: KibisWave, inverted: boolean): [number, number][] {
  const bits: [number, number][] = [];
  if (w.kind === "rect") {
    for (let i = 0; i < w.cycles; i++) { bits.push([inverted ? 0 : 1, (w.ton + w.toff) * i + w.delay]); bits.push([inverted ? 1 : 0, (w.ton + w.toff) * i + w.delay + w.ton]); }
  } else if (w.kind === "prbs") {
    if (w.bitrate === 0) return bits;
    const poly = 0b1100000, period = 1 / w.bitrate; let lfsr = 0x12, t = 0, n = 0;
    do { const lsb = lfsr & 1; bits.push([(inverted ? 1 : 0) ^ lsb ? 1 : 0, t]); lfsr >>= 1; if (lsb) lfsr ^= poly; t += period; } while (++n < w.bits);
  }
  const out: [number, number][] = []; let prev = -1;
  for (const b of bits) { if (b[0] !== prev) out.push(b); prev = b[0]; }
  return out;
}
/** KIBIS_WAVEFORM_RECTANGULAR / _PRBS::Check( dvdtTypMinMax, dvdtTypMinMax ): the reports KiCad gives (errors) against the ramp. */
function checkWave(w: KibisWave, m: IbisModelData, report: (msg: string) => void): void {
  if (w.kind === "rect") {
    if (w.cycles < 1) report("Number of cycles should be greater than 0.");
    if (w.ton <= 0) report("ON time should be greater than 0.");
    if (w.toff <= 0) report("OFF time should be greater than 0.");
    if (m.rampR.some((d) => w.ton < d.dt / 0.6)) report("Rising edge is longer than ON time.");
    if (m.rampF.some((d) => w.toff < d.dt / 0.6)) report("Falling edge is longer than OFF time.");
  } else if (w.kind === "prbs") {
    if (w.bitrate <= 0) report("Bitrate should be greater than 0.");
    if (w.bits <= 0) report("Number of bits should be greater than 0.");
    if (w.bitrate && 1 / w.bitrate < m.rampR[0].dt / 0.6 + m.rampF[0].dt / 0.6) report("Bitrate is too high for rising / falling edges");
  }
}
/** KIBIS_WAVEFORM_RECTANGULAR / _PRBS::Check( IbisWaveform*, IbisWaveform* ): against the waveforms' last times. */
function checkWaveTables(w: KibisWave, rising: IbisWaveform, falling: IbisWaveform, report: (msg: string, sev: "error" | "warning") => void): void {
  const last = (x: IbisWaveform): number => (x.table.length ? x.table[x.table.length - 1].t : NaN);
  if (w.kind === "rect") {
    if (w.cycles < 1) report("Number of cycles should be greater than 0.", "error");
    if (w.ton <= 0) report("ON time should be greater than 0.", "error");
    if (w.toff <= 0) report("OFF time should be greater than 0.", "error");
    if (w.ton < last(rising)) report("Rising edge is longer than on time.", "warning");
    if (w.toff < last(falling)) report("Falling edge is longer than off time.", "warning");
  } else if (w.kind === "prbs") {
    if (w.bitrate <= 0) report("Bitrate should be greater than 0.", "error");
    if (w.bits <= 0) report("Number of bits should be greater than 0.", "error");
    if (w.bitrate && 1 / w.bitrate < last(rising) + last(falling)) report("Bitrate could be too high for rising / falling edges", "warning");
  }
}
/** KIBIS_WAVEFORM::GetDuration: RECTANGULAR ( ton + toff ) × cycles, PRBS bits / bitrate, else 1. */
const duration = (w: KibisWave): number => (w.kind === "rect" ? (w.ton + w.toff) * w.cycles : w.kind === "prbs" ? w.bits / w.bitrate : 1);

interface KuKd { t: number[]; ku: number[]; kd: number[] }
/** KIBIS_PIN::getKuKdNoWaveform: KU and KD from the bit sequence, each edge taking the ramp's 20-80 % time / 0.6. */
function kuKdNoWaveform(m: IbisModelData, p: KibisParams, w: KibisWave, inverted: boolean, report: (msg: string) => void): KuKd {
  const t: number[] = [], ku: number[] = [], kd: number[] = [];
  if (w.kind === "rect" || w.kind === "prbs") {
    checkWave(w, m, report);
    for (const [b, at] of bitSequence(w, inverted)) {
      ku.push(b ? 0 : 1); kd.push(b ? 1 : 0); t.push(at);
      ku.push(b ? 1 : 0); kd.push(b ? 0 : 1); t.push(at + (b ? m.rampR[p.supply].dt : m.rampF[p.supply].dt) / 0.6);
    }
  } else if (w.kind === "stuck_high") { ku.push(inverted ? 0 : 1); kd.push(inverted ? 1 : 0); t.push(0); }
  else if (w.kind === "stuck_low") { ku.push(inverted ? 1 : 0); kd.push(inverted ? 0 : 1); t.push(0); }
  else { ku.push(0); kd.push(0); t.push(0); }
  return { t, ku, kd };
}

/** KIBIS_MODEL::waveformPairs: every rising waveform with every falling one measured in the same fixture. */
export function waveformPairs(m: IbisModelData): [IbisWaveform, IbisWaveform][] {
  const pairs: [IbisWaveform, IbisWaveform][] = [];
  for (const a of m.rising) for (const b of m.falling) {
    if (a.R_fixture === b.R_fixture && a.L_fixture === b.L_fixture && a.C_fixture === b.C_fixture && a.V_fixture === b.V_fixture
      && a.V_fixture_min === b.V_fixture_min && a.V_fixture_max === b.V_fixture_max) pairs.push([a, b]);
  }
  return pairs;
}
/** std::vector::at: out of range throws. */
function at<T>(v: T[], i: number): T { if (i < 0 || i >= v.length) throw new Error("vector::_M_range_check"); return v[i]; }
/** KIBIS_MODEL::TrimWaveform: the table moved so that it starts at 0 V in every corner (a two-point table gives an
 *  empty one, a shorter one an error and an empty one). */
function trimWaveform(w: IbisWaveform, report: (msg: string, sev: "error" | "warning") => void): IbisWaveform {
  const out: IbisWaveform = { ...w, table: [] };
  const n = w.table.length;
  if (n < 2) { report("waveform has less than two points", "error"); return out; }
  const dc = w.table[0].V;
  if (n === 2) return out;
  out.table = w.table.map((e) => ({ t: e.t, V: [e.V[0] - dc[0], e.V[1] - dc[1], e.V[2] - dc[2]] as TMM }));
  return out;
}
/** KIBIS_MODEL::generateSquareWave: one PWL stimulus per edge (the trimmed edge waveform at the bit's time), summed
 *  by a B source over the first bit's DC level. */
function generateSquareWave(node1: string, node2: string, bits: [number, number][], pair: [IbisWaveform, IbisWaveform], p: KibisParams,
  report: (msg: string, sev: "error" | "warning") => void): string {
  const supply = p.supply;
  let simul = "";
  const stimuliIndex: number[] = [];
  const risingWF = trimWaveform(pair[0], report), fallingWF = trimWaveform(pair[1], report);
  const back = (x: IbisWaveform): VtEntry => at(x.table, x.table.length - 1);
  const deltaR = back(risingWF).V[supply] - at(risingWF.table, 0).V[supply];
  const deltaF = back(fallingWF).V[supply] - at(fallingWF.table, 0).V[supply];
  // Ideally, delta should be equal to zero.  It can be different from zero if the falling waveform does not start
  // were the rising one ended.
  const delta = deltaR + deltaF;
  let i = 0, prevBit = 2;
  for (const [bit, timing] of bits) {
    if (bit !== prevBit) {
      const WF = bit === 1 ? risingWF : fallingWF;
      stimuliIndex.push(i);
      simul += `Vstimuli${i} stimuli${i} ${node2} pwl ( \n+`;
      if (i !== 0) {
        simul += "0 0 ";
        const e0 = at(WF.table, 0), e1 = at(WF.table, 1);
        simul += sci(e0.t + timing - (e1.t - e0.t)) + " 0\n+";
      }
      for (const e of WF.table) simul += `${sci(e.t + timing)} ${sci(e.V[supply] - delta)}\n+`;
      simul += ")\n";
    }
    i++;
    prevBit = bit;
  }
  simul += `bin ${node1} ${node2} v=(`;
  for (const ii of stimuliIndex) simul += ` v( stimuli${ii} ) +\n+`;
  // Depending on the first bit, we add a different DC value: the first value of the first bit
  simul += sci(at((bits.length > 0 && bits[0][0] === 0 ? pair[1] : pair[0]).table, 0).V[supply]);
  return simul + ")\n";
}
/** KIBIS_PIN::addDie: the clamps and the pullup / pulldown tables of the die, unswitched, for the KU / KD deck. */
function addDie(m: IbisModelData, p: KibisParams, i: number): string {
  const s = p.supply;
  let r = "";
  if (m.gndClamp.length) r += ivSpice(m.gndClamp, i * 4 + 1, `DIE${i}`, `GC_GND${i}`, false, `GC${i}`, s);
  if (m.powerClamp.length) r += ivSpice(m.powerClamp, i * 4 + 2, `PC_PWR${i}`, `DIE${i}`, true, `PC${i}`, s);
  if (m.pulldown.length) r += ivSpice(m.pulldown, i * 4 + 3, `DIE${i}`, `PD_GND${i}`, false, `PD${i}`, s);
  if (m.pullup.length) r += ivSpice(m.pullup, i * 4 + 4, `PU_PWR${i}`, `DIE${i}`, false, `PU${i}`, s);
  return r;
}
/** KIBIS_PIN::KuKdDriver: the die driven by the waveform pair's square wave, as subcircuit DRIVER<index>. */
function kuKdDriver(m: IbisModelData, pair: [IbisWaveform, IbisWaveform], p: KibisParams, w: KibisWave, inverted: boolean, index: number,
  report: (msg: string, sev: "error" | "warning") => void): string {
  const supply = p.supply;
  let simul = "*THIS IS NOT A VALID SPICE MODEL.\n*This part is intended to be executed by Kibis internally.\n*You should not be able to read this.\n\n";
  simul += `.SUBCKT DRIVER${index} POWER GND PIN \n`;     // 1: POWER, 2:GND, 3:PIN
  simul += "Vdummy 2 PIN 0\n";
  if (pair[0].R_dut !== 0 || pair[0].L_dut !== 0 || pair[0].C_dut !== 0) report("Kibis does not support DUT values yet. https://ibis.org/summits/nov16a/chen.pdf", "warning");
  simul += "\nCCPOMP 2 GND " + sci(m.cComp[p.ccomp]) + "\n";
  const [risingWF, fallingWF] = pair;
  if (w.kind === "rect" || w.kind === "prbs") {
    checkWaveTables(w, risingWF, fallingWF, report);
    simul += generateSquareWave("DIE0", "GND", bitSequence(w, inverted), pair, p, report);
  } else if (w.kind === "stuck_high") simul += `Vsig DIE0 GND ${sci(at((inverted ? risingWF : fallingWF).table, 0).V[supply])}\n`;
  else if (w.kind === "stuck_low") simul += `Vsig DIE0 GND ${sci(at((inverted ? fallingWF : risingWF).table, 0).V[supply])}\n`;
  simul += addDie(m, p, 0);
  return simul + "\n.ENDS DRIVER\n\n";
}
/** Where KIBIS has ngspice write KU and KD: KIBIS::m_cacheDir (PATHS::GetUserCachePath()/ibis/) + "temp_output.spice",
 *  in the simulator's own file system. */
export const KIBIS_OUTPUT_FILE = "/ibis/temp_output.spice";
/** The transient and the control block that close both decks. */
function deckTail(w: KibisWave, plot: boolean): string {
  let simul = w.kind === "prbs" || w.kind === "rect" ? `.tran 0.1n ${sci(duration(w))}\n` : ".tran 0.5 1 \n";
  simul += ".control run \nset filetype=ascii\nrun \n";
  if (plot) simul += "plot v(KU) v(KD)\n";
  return simul + `write '${KIBIS_OUTPUT_FILE}' v(KU) v(KD)\nquit\n.endc \n.end \n`;
}
const fixture = (n: string, a: string, b: string, c: string, wf: IbisWaveform): string =>
  `Lfixture${n} ${a} ${b} ${sci(wf.L_fixture)}\nRfixture${n} ${b} ${c} ${sci(wf.R_fixture)}\nCfixture${n} ${b} 0 ${sci(wf.C_fixture)}\nVfixture${n} ${c} 0 ${sci(wf.V_fixture)}\n`;
/** KIBIS_PIN::getKuKdOneWaveform's deck: the driver in the pair's fixture, KU (and KD) solved from its currents. */
function kuKdOneWaveformDeck(m: IbisModelData, pair: [IbisWaveform, IbisWaveform], p: KibisParams, w: KibisWave, inverted: boolean,
  report: (msg: string, sev: "error" | "warning") => void): string {
  let simul = kuKdDriver(m, pair, p, w, inverted, 0, report);
  simul += "\n x1 3 0 1 DRIVER0 \n";
  simul += `VCC 3 0 ${sci(m.voltageRange[p.supply])}\n`;
  simul += fixture("", "1", "4", "5", pair[0]);
  simul += "VmeasIout x1.DIE0 x1.2 0\nVmeasPD 0 x1.PD_GND0 0\nVmeasPU x1.PU_PWR0 3 0\nVmeasPC x1.PC_PWR0 3 0\nVmeasGC 0 x1.GC_GND0 0\n";
  const pu = m.pullup.length > 0, pd = m.pulldown.length > 0;
  if (pu && pd) {
    report("Model has only one waveform pair, reduced accuracy", "warning");
    simul += "Bku KU 0 v=( (i(VmeasIout)-i(VmeasPC)-i(VmeasGC)-i(VmeasPD) )/(i(VmeasPU)-i(VmeasPD)))\nBkd KD 0 v=(1-v(KU))\n";
  } else if (!pu && pd) simul += "Bku KD 0 v=( ( i(VmeasIout)+i(VmeasPC)+i(VmeasGC) )/(i(VmeasPD)))\nBkd KU 0 v=0\n";
  else if (pu && !pd) simul += "Bku KU 0 v=( ( i(VmeasIout)+i(VmeasPC)+i(VmeasGC) )/(i(VmeasPU)))\nBkd KD 0 v=0\n";
  else report("Driver needs at least a pullup or a pulldown", "error");
  return simul + deckTail(w, false);
}
/** KIBIS_PIN::getKuKdTwoWaveforms' deck: two drivers in the two pairs' fixtures, KU and KD from the 2 × 2 system. */
function kuKdTwoWaveformsDeck(m: IbisModelData, pair1: [IbisWaveform, IbisWaveform], pair2: [IbisWaveform, IbisWaveform], p: KibisParams, w: KibisWave,
  inverted: boolean, report: (msg: string, sev: "error" | "warning") => void): string {
  let simul = kuKdDriver(m, pair1, p, w, inverted, 0, report) + kuKdDriver(m, pair2, p, w, inverted, 1, report);
  simul += "\n x1 3 0 1 DRIVER0 \n";
  simul += `VCC 3 0 ${sci(m.voltageRange[p.supply])}\n`;
  simul += fixture("0", "1", "4", "5", pair1[0]);
  simul += "VmeasIout0 x1.2 x1.DIE0 0\nVmeasPD0 0 x1.PD_GND0 0\nVmeasPU0 x1.PU_PWR0 3 0\nVmeasPC0 x1.PC_PWR0 3 0\nVmeasGC0 0 x1.GC_GND0 0\n";
  simul += "\n x2 3 0 7 DRIVER1 \n";
  simul += fixture("1", "7", "8", "9", pair2[0]);
  simul += "VmeasIout1 x2.2 x2.DIE0 0\nVmeasPD1 0 x2.PD_GND0 0\nVmeasPU1 x2.PU_PWR0 3 0\nVmeasPC1 x2.PC_PWR0 3 0\nVmeasGC1 0 x2.GC_GND0 0\n";
  const pu = m.pullup.length > 0, pd = m.pulldown.length > 0;
  if (pu && pd) {
    simul += "Bku KU 0 v=(  ( i(VmeasPD1) * ( i(VmeasIout0) + i(VmeasPC0) + i(VmeasGC0) ) - i(VmeasPD0) * ( i(VmeasIout1) + i(VmeasPC1) + i(VmeasGC1) )  )/ ( i(VmeasPU1) * i(VmeasPD0) - i(VmeasPU0) * i(VmeasPD1)  ) )\n";
    simul += "Bkd KD 0 v=(  ( i(VmeasPU1) * ( i(VmeasIout0) + i(VmeasPC0) + i(VmeasGC0) ) - i(VmeasPU0) * ( i(VmeasIout1) + i(VmeasPC1) + i(VmeasGC1) )  )/ ( i(VmeasPD1) * i(VmeasPU0) - i(VmeasPD0) * i(VmeasPU1)  ) )\n";
  } else if (!pu && pd) {
    report("There are two waveform pairs, but only one transistor. More equations than unknowns.", "warning");
    simul += "Bku KD 0 v=( ( i(VmeasIout0)+i(VmeasPC0)+i(VmeasGC0) )/(i(VmeasPD0)))\nBkd KU 0 v=0\n";
  } else if (pu && !pd) {
    report("There are two waveform pairs, but only one transistor. More equations than unknowns.", "warning");
    simul += "Bku KU 0 v=( ( i(VmeasIout)+i(VmeasPC)+i(VmeasGC) )/(i(VmeasPU)))\nBkd KD 0 v=0\n";
  } else report("Driver needs at least a pullup or a pulldown", "error");
  return simul + deckTail(w, true);
}
/** std::stod: the longest number at the start (after white space), or a throw. */
function stod(line: string): number {
  const m = /^[ \t\n\v\f\r]*([+-]?(?:inf(?:inity)?|nan(?:\([0-9A-Za-z_]*\))?|0x[0-9a-f]*\.?[0-9a-f]*(?:p[+-]?\d+)?|(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?))/i.exec(line);
  if (!m) throw new Error("stod");
  const w = m[1].toLowerCase(), neg = w.startsWith("-"), body = w.replace(/^[+-]/, "");
  let v: number;
  if (body.startsWith("inf")) v = Infinity;
  else if (body.startsWith("nan")) v = NaN;
  else if (body.startsWith("0x")) { const [mant, exp] = body.slice(2).split("p"); const [ip, fp = ""] = mant.split("."); v = (parseInt(ip || "0", 16) + (fp ? parseInt(fp, 16) / 16 ** fp.length : 0)) * 2 ** Number(exp || 0); }
  else { v = Number(body); if (!Number.isFinite(v)) throw new Error("stod"); }
  return neg ? -v : v;
}
/**
 * KIBIS_PIN::getKuKdFromFile after ngspice ran the deck: the ascii raw file `write` left, read past its "Values:"
 * line as time (after the point's index and a tab), KU and KD, a point at every third line.  `file` is null when
 * there is none.
 */
export function kuKdFromFile(file: string | null, report: (msg: string, sev: "error" | "warning") => void): KuKd {
  const ku: number[] = [], kd: number[] = [], t: number[] = [];
  if (file !== null) {
    const lines = file.split("\n"); if (lines.length && lines[lines.length - 1] === "") lines.pop();
    let k = 0, found = false;
    // skip ngspice output header
    while (k < lines.length) { if (lines[k++].includes("Values:")) { found = true; break; } }
    if (!found) report("Missing 'Values:' tag in temporary file", "error");
    let i = 0, tv = 0, kuv = 0;
    try {
      for (; k < lines.length; k++) {
        let line = lines[k];
        if (line === "") continue;
        switch (i) {
          case 0: line = line.slice(line.search(/\t/) + 1); tv = stod(line); break;
          case 1: kuv = stod(line); break;
          case 2: { const kdv = stod(line); ku.push(kuv); kd.push(kdv); t.push(tv); break; }
          default: report("Error while reading temporary file", "error");
        }
        i = (i + 1) % 3;
      }
    } catch { report("Error while reading temporary file", "error"); }
  } else report("Error while creating temporary output file", "error");
  return { t, ku, kd };
}

/**
 * How the netlist writer runs KIBIS's KU / KD decks: the text of the file the deck's `write` left
 * (KIBIS_OUTPUT_FILE), null when ngspice wrote none, undefined when it has not been run yet (the writer then runs
 * every deck it was handed and writes the netlist again: KiCad runs ngspice in the middle of writing it).
 */
export type KibisRun = (deck: string) => string | null | undefined;
/** The deck a driver would have run, given to the writer's KibisRun: thrown out of the subcircuit's writer when it has not run yet. */
export class KibisPending extends Error { constructor(readonly deck: string) { super("pending KIBIS deck"); } }
/** KIBIS_ACCURACY: KIBIS_PARAMETER::m_accuracy, LEVEL_2 for every netlist. */
const ACCURACY = 2;

/** KIBIS_PIN::writeSpiceDriver. */
function driver(k: KibisPin, name: string, p: KibisParams, w: KibisWave, inverted: boolean, report: (msg: string, sev: "error" | "warning" | "info") => void, run?: KibisRun): string | null {
  const m = k.model;
  if (!DRIVER_TYPES.has(m.type)) { report(m.type === "series" || m.type === "series_switch" ? "Series and Series_switch models are passive devices, not drivers." : "Invalid model type for a driver.", "error"); return null; }
  let r = `\n*Driver model generated by Kicad using Ibis data. \n*Pin number: ${k.pin.number}\n*Signal name: ${k.pin.signal}\n*Model: ${m.name}\n.SUBCKT ${name} GND PIN \n\n` + pinHead(k, p);
  const pairs = waveformPairs(m);
  let kk: KuKd;
  const rep = (msg: string, sev: "error" | "warning"): void => report(msg, sev);
  if (pairs.length < 1 || ACCURACY <= 0) {
    if (ACCURACY > 0) report("Model has no waveform pair, using [Ramp] instead, poor accuracy", "info");
    kk = kuKdNoWaveform(m, p, w, inverted, (msg) => report(msg, "error"));
  } else if (w.kind === "none") {
    // getKuKdOneWaveform / getKuKdTwoWaveforms for KIBIS_WAVEFORM_TYPE::NONE
    kk = { t: [0], ku: [0], kd: [0] };
  } else {
    if (pairs.length > 2 && ACCURACY > 1) report("Model has more than 2 waveform pairs, using the first two.", "warning");
    const deck = pairs.length === 1 || ACCURACY <= 1 ? kuKdOneWaveformDeck(m, pairs[0], p, w, inverted, rep) : kuKdTwoWaveformsDeck(m, pairs[0], pairs[1], p, w, inverted, rep);
    const out = run ? run(deck) : undefined;
    if (out === undefined) throw new KibisPending(deck);
    // getKuKdFromFile: the output file is removed before the run (there is none: a warning) and after it
    report("Cannot remove temporary output file", "warning");
    kk = kuKdFromFile(out, rep);
    if (out === null) report("Cannot remove temporary output file", "warning");
  }
  r += "Vku KU GND pwl ( " + kk.t.map((x, i) => `${sci(x)} ${sci(kk.ku[i])} `).join("") + ") \n";
  r += "Vkd KD GND pwl ( " + kk.t.map((x, i) => `${sci(x)} ${sci(kk.kd[i])} `).join("") + ") \n";
  return r + spiceDie(m, p, 0, true) + "\n.ENDS DRIVER\n\n";
}
/** KIBIS_PIN::writeSpiceDevice. */
function device(k: KibisPin, name: string, p: KibisParams, report: (msg: string, sev: "error" | "warning" | "info") => void): string | null {
  const m = k.model;
  if (!DEVICE_TYPES.has(m.type)) { report(m.type === "series" || m.type === "series_switch" ? "Series models are not written by this exporter." : "Invalid model type for a device", "error"); return null; }
  return `*Device model generated by Kicad using Ibis data.\n.SUBCKT ${name} GND PIN\n\n\n` + pinHead(k, p) + spiceDie(m, p, 0, false) + "\n.ENDS DEVICE\n\n";
}

/** SPICE_GENERATOR_IBIS::IbisDevice: the subcircuit text for the item (named `name`), or null after a report. */
export function kibisSubckt(k: KibisPin, name: string, p: KibisParams, kind: "device" | "driver", wave: KibisWave, diff: boolean,
  report: (msg: string, sev: "error" | "warning" | "info") => void, run?: KibisRun): string | null {
  try { return ibisDevice(k, name, p, kind, wave, diff, report, run); }
  catch (e) {
    // a deck not run yet goes up to the netlist writer; a table too short for the deck is KIBIS's std::out_of_range
    if (e instanceof KibisPending) throw e;
    report((e as Error).message, "error"); return null;
  }
}
function ibisDevice(k: KibisPin, name: string, p: KibisParams, kind: "device" | "driver", wave: KibisWave, diff: boolean,
  report: (msg: string, sev: "error" | "warning" | "info") => void, run?: KibisRun): string | null {
  if (kind === "device") {
    if (!diff) return device(k, name, p, report);
    // writeSpiceDiffDevice (writeSpiceDevice replaces what it is given, so the result is the N half's subcircuit)
    const a = device(k, name + "_P", p, report), b = device(k, name + "_N", p, report);
    if (a === null || b === null) return null;
    return b + `\nx1 GND PIN_P ${name}_P \nx2 GND PIN_N ${name}_N \n\n\n.ENDS ${name}\n\n`;
  }
  if (!diff) return driver(k, name, p, wave, false, report, run);
  if (wave.kind === "none") return null;
  const a = driver(k, name + "_P", p, wave, false, report, run), b = driver(k, name + "_N", p, wave, true, report, run);
  if (a === null || b === null) return null;
  return `\n*Differential driver model generated by Kicad using Ibis data. \n.SUBCKT ${name} GND PIN_P PIN_N\n\n` + a + b + `\nx1 GND PIN_P ${name}_P \nx2 GND PIN_N ${name}_N \n\n\n.ENDS ${name}\n\n`;
}
