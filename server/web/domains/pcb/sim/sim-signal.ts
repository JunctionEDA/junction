// sim/sim-signal — SIM_SIGNAL (eeschema/sim/sim_signal_utils.cpp): the text handling of the simulator's signal
// expressions and measurement commands, line by line: device voltages V(R1) (DeviceVoltageExpression,
// ExpandDeviceVoltages), net names quoted for ngspice (QuoteNetNames), the .meas helpers (IsMeasVector,
// MeasurableSignal, SplitMeasurement) and ExtractSignalRefs.  Also the device-voltage table of
// SIMULATOR_FRAME_UI::rebuildDeviceVoltages and the multi-run steps of SIMULATOR_FRAME_UI::calculateMultiRunSteps
// (simulator_frame_ui.cpp).  Pure: no frame state, so the classic window and the simulation pane share it.

/** Which part of a complex signal a plotted row shows (SIM_SIGNAL::PART). */
export type Part = "value" | "gain" | "phase" | "amplitude";

/** DEVICE_VECTOR_PREFIX: the vector name prefix for the voltage across a component, "kicad_vdev3". */
export const DEVICE_VECTOR_PREFIX = "kicad_vdev";
/** SIMULATOR_FRAME_UI::deviceVectorName. */
export const deviceVectorName = (id: number): string => `${DEVICE_VECTOR_PREFIX}${id}`;

// isIdentChar: wxIsalnum || '_'
const isIdentChar = (c: string | undefined): boolean => c !== undefined && /^[\p{L}\p{N}_]$/u.test(c);
const isAlpha = (c: string | undefined): boolean => c !== undefined && /^\p{L}$/u.test(c);
const isSpace = (c: string | undefined): boolean => c !== undefined && /^\s$/.test(c);
// isGround: "GND" in any case, or "0"
const isGround = (net: string): boolean => net.toUpperCase() === "GND" || net === "0";

/** IsDerivedSignalVector: a vector KiCad derives with a let command, "user3" or "kicad_vdev3", in any case. */
export function isDerivedSignalVector(vectorName: string): boolean {
  const lower = vectorName.toLowerCase();
  let digits: string;
  if (lower.startsWith("user")) digits = lower.slice(4);
  else if (lower.startsWith(DEVICE_VECTOR_PREFIX)) digits = lower.slice(DEVICE_VECTOR_PREFIX.length);
  else return false;
  return digits !== "" && /^[0-9]+$/.test(digits);
}

/** IsSingleVoltageRef: a single V(...) reference, not a compound expression. */
export function isSingleVoltageRef(expression: string): boolean {
  if (expression.length < 4 || !expression.toUpperCase().startsWith("V(")) return false;
  let depth = 0;
  for (let ii = 1; ii < expression.length; ++ii) {
    if (expression[ii] === "(") depth++;
    else if (expression[ii] === ")" && --depth === 0) return ii === expression.length - 1;
  }
  return false;
}

/** IsMeasVector: a .meas function takes the signal as it is (a vector name, or a V(), VDB(), VM(), VP(), VR(), VI(),
 *  I() reference). */
export function isMeasVector(signal: string): boolean {
  const refs = new Set(["V", "VDB", "VM", "VP", "VR", "VI", "I"]);
  const open = signal.indexOf("(");
  if (open < 0) return signal !== "" && !/[ +\-*/^,<>=]/.test(signal);
  if (!refs.has(signal.slice(0, open).toUpperCase())) return false;
  let depth = 0, quoted = false;
  for (let ii = open; ii < signal.length; ++ii) {
    if (signal[ii] === '"') quoted = !quoted;
    else if (quoted) continue;
    else if (signal[ii] === "(") depth++;
    else if (signal[ii] === ")" && --depth === 0) return ii === signal.length - 1;
  }
  return false;
}

/** MeasurableSignal: the signal a measurement reads so that it matches what is plotted; null for a phase. */
export function measurableSignal(base: string, part: Part): string | null {
  switch (part) {
    case "phase": return null;
    case "gain": return isSingleVoltageRef(base) ? "vdb" + base.slice(1) : "db(" + base + ")";
    case "amplitude": return "mag(" + base + ")";
    default: return base;
  }
}

/** SplitMeasurement: "MAX V(out) from=1m to=2m" into its function, signal and trailing parameters.  Parameters start at
 *  the first whitespace-delimited "name=" outside quotes and parentheses, so ">=" stays part of the signal. */
export function splitMeasurement(cmdIn: string): { func: string; signal: string; params: string } {
  const cmd = cmdIn.replace(/^\s+/, "").replace(/\s+$/, "");
  const space = cmd.search(/[ \t]/);
  if (space < 0) return { func: cmd, signal: "", params: "" };
  const func = cmd.slice(0, space);
  const rest = cmd.slice(space).replace(/^\s+/, "");
  const len = rest.length;
  let paramStart = -1, depth = 0, quoted = false;
  for (let ii = 0; ii < len && paramStart < 0; ++ii) {
    const ch = rest[ii];
    if (ch === '"') quoted = !quoted;
    if (quoted || ch === '"') continue;
    if (ch === "(") depth++;
    else if (ch === ")") depth--;
    else if (depth === 0 && ii > 0 && isSpace(rest[ii - 1]) && isAlpha(ch)) {
      let jj = ii;
      while (jj < len && isIdentChar(rest[jj])) jj++;
      while (jj < len && isSpace(rest[jj])) jj++;
      // "==" is a comparison, not an assignment
      if (jj < len && rest[jj] === "=" && (jj + 1 === len || rest[jj + 1] !== "=")) paramStart = ii;
    }
  }
  const signal = (paramStart < 0 ? rest : rest.slice(0, paramStart)).replace(/\s+$/, "");
  const params = paramStart < 0 ? "" : rest.slice(paramStart).replace(/\s+$/, "");
  return { func, signal, params };
}

/** ExpandDeviceVoltages: V(R1), VDB(R1), VM(R1), ... replaced by the part's terminal voltage expression.  deviceExprs
 *  maps a reference ("R1") to its expression ("V(a) - V(b)"); matching ignores case, inserted text is not rescanned. */
export function expandDeviceVoltages(expression: string, deviceExprs: Map<string, string>): string {
  if (!deviceExprs.size) return expression;
  // VDB(R1), VM(R1), ... wrap the difference in the ngspice function they stand for
  const forms: [string, string][] = [["VDB(", "db"], ["VM(", "mag"], ["VP(", "ph"], ["VR(", "real"], ["VI(", "imag"], ["V(", ""]];
  const byUpper = new Map<string, string>();
  for (const [ref, expr] of deviceExprs) byUpper.set(ref.toUpperCase(), expr);
  const upper = expression.toUpperCase(), len = expression.length;
  let result = "", quoted = false;
  for (let ii = 0; ii < len;) {
    if (expression[ii] === '"') quoted = !quoted;
    let matched = false;
    if (!quoted && (ii === 0 || !isIdentChar(expression[ii - 1]))) {
      for (const [prefix, fn] of forms) {
        if (upper.substr(ii, prefix.length) !== prefix) continue;
        const open = ii + prefix.length, close = expression.indexOf(")", open);
        if (close < 0) break;
        const ref = upper.slice(open, close).trim();
        const e = byUpper.get(ref);
        if (e === undefined) break;
        result += fn + "(" + e + ")"; ii = close + 1; matched = true;
        break;
      }
    }
    if (!matched) result += expression[ii++];
  }
  return result;
}

/** QuoteNetNames: every whole occurrence of a net name that ngspice would otherwise read as an expression, quoted.
 *  Matching ignores case (ngspice node names do); the text keeps the user's spelling; names already in quotes stay. */
export function quoteNetNames(expression: string, netnames: string[]): string {
  const len = expression.length;
  const mask: boolean[] = new Array(len).fill(false), userQuoted: boolean[] = new Array(len).fill(false);
  const lower = expression.toLowerCase();
  const isNetnameChar = (c: string | undefined): boolean => c !== undefined && /^[0-9A-Za-z_/+\-~.]$/.test(c);
  let inQuote = false;
  for (let ii = 0; ii < len; ++ii) { if (expression[ii] === '"') inQuote = !inQuote; userQuoted[ii] = inQuote || expression[ii] === '"'; }
  for (const netname of netnames) {
    if (!netname) continue;
    const needle = netname.toLowerCase();
    let pos = lower.indexOf(needle);
    while (pos >= 0) {
      const end = pos + needle.length;
      // whole names only, so not "IN" in "SIN(" nor "A" in net "A-B"
      const whole = (pos === 0 || !isNetnameChar(expression[pos - 1])) && (end === len || !isNetnameChar(expression[end]));
      if (whole && !userQuoted[pos]) for (let ii = pos; ii < end; ++ii) mask[ii] = true;
      pos = lower.indexOf(needle, pos + 1);
    }
  }
  let quoted = "", open = false;
  for (let ii = 0; ii < len; ++ii) { if (mask[ii] !== open) { quoted += '"'; open = mask[ii]; } quoted += expression[ii]; }
  if (open) quoted += '"';
  return quoted;
}

/** ParensBalanced: every parenthesis outside quotes closed in order. */
export function parensBalanced(expression: string): boolean {
  let depth = 0, inQuote = false;
  for (const ch of expression) {
    // quoted net names may hold parentheses
    if (ch === '"') { inQuote = !inQuote; continue; }
    if (inQuote) continue;
    if (ch === "(") depth++;
    else if (ch === ")" && --depth < 0) return false;
  }
  return depth === 0;
}

/** ExtractSignalRefs: the V(), I() and P() references of an expression, unquoted; V(a,b) gives one per node, ground
 *  left out; VDB(), VM(), VP(), VR(), VI() count as voltages. */
export function extractSignalRefs(expression: string): string[] {
  const refs: string[] = [], len = expression.length;
  for (let ii = 0; ii < len; ++ii) {
    // whole identifiers only: the 'v' in "div(" is not a voltage
    if (ii > 0 && isIdentChar(expression[ii - 1])) continue;
    const prefix = expression[ii].toUpperCase();
    if (prefix !== "V" && prefix !== "I" && prefix !== "P") continue;
    let open = ii + 1;
    // only voltages have VDB(), VM(), VP(), VR() and VI(); "im(" is ngspice's imaginary part
    if (prefix === "V") {
      for (const variant of ["DB", "M", "P", "R", "I"]) {
        const after = open + variant.length;
        if (after < len && expression.substr(open, variant.length).toUpperCase() === variant && expression[after] === "(") { open = after; break; }
      }
    }
    if (open >= len || expression[open] !== "(") continue;
    const args: string[] = []; let arg = "", depth = 0, inQuote = false, jj = open;
    for (; jj < len; ++jj) {
      const ch = expression[jj];
      if (ch === '"') inQuote = !inQuote;
      // quoted net names may hold parentheses and commas
      if (inQuote || ch === '"') { arg += ch; continue; }
      if (ch === "(") { if (++depth === 1) continue; }
      else if (ch === ")") { if (--depth === 0) { args.push(arg); break; } }
      else if (ch === "," && depth === 1) { args.push(arg); arg = ""; continue; }
      arg += ch;
    }
    for (let each of args) {
      each = each.replace(/"/g, "").trim();
      if (!each || isGround(each)) continue;
      refs.push(prefix + "(" + each + ")");
    }
    ii = jj;
  }
  return refs;
}

/** DeviceVoltageExpression: the voltage across a two-terminal part in its model's pin order (the sign of I() and
 *  P()).  modelPins: the symbol pin numbers in the order the model declares its terminals; pinNumbers / pinNetNames:
 *  the item's symbol pins and their SPICE nets, parallel.  "" when the part has no voltage across it. */
export function deviceVoltageExpression(modelPins: string[], pinNumbers: string[], pinNetNames: string[]): string {
  if (modelPins.length !== 2) return "";
  const nets: string[] = [];
  for (let ii = 0; ii < 2; ++ii) {
    const index = pinNumbers.indexOf(modelPins[ii]);
    if (index < 0 || index >= pinNetNames.length) return "";
    nets.push(pinNetNames[index]);
  }
  const [netA, netB] = nets;
  if (!netA || !netB || netA === netB) return "";
  if (isGround(netA) && isGround(netB)) return "";
  if (isGround(netB)) return `V(${netA})`;
  if (isGround(netA)) return `-V(${netB})`;
  return `V(${netA}) - V(${netB})`;
}

/** An item of the netlist as rebuildDeviceVoltages reads it (spice-netlist SimItemInfo has these). */
export interface DeviceItem { name: string; enabled: boolean; pins: { symbolPin: string }[]; pinNumbers?: string[]; pinNetNames?: string[] }
/** The device voltages of a circuit, kept across netlist changes so existing traces stay valid
 *  (m_deviceVoltageIdRegistry / m_nextDeviceVoltageId). */
export class DeviceVoltages {
  /** "V(R1)" → id */
  ids = new Map<string, number>();
  /** id → "V(a) - V(b)" */
  exprs = new Map<number, string>();
  private registry = new Map<string, number>();
  private nextId = 0;
  /** SIMULATOR_FRAME_UI::rebuildDeviceVoltages: every enabled two-pin part, unless a net of the same name owns V(ref). */
  rebuild(items: DeviceItem[], nets: string[]): void {
    this.ids.clear(); this.exprs.clear();
    // ngspice node names ignore case
    const netsLower = new Set(nets.map((n) => n.toLowerCase()));
    for (const item of items) {
      // only enabled two-pin parts have a voltage across them
      if (!item.enabled || item.pins.length !== 2 || !item.pinNumbers || !item.pinNetNames) continue;
      // model pin order, so V(D1) is anode minus cathode like I(D1) and P(D1)
      const expr = deviceVoltageExpression(item.pins.map((p) => p.symbolPin), item.pinNumbers, item.pinNetNames);
      if (!expr) continue;
      const name = `V(${item.name})`;
      // a net named "R1" owns V(R1)
      if (netsLower.has(item.name.toLowerCase())) continue;
      let id = this.registry.get(name);
      if (id === undefined) { id = this.nextId++; this.registry.set(name, id); }
      this.ids.set(name, id); this.exprs.set(id, expr);
    }
  }
  /** The "V(R1)" signals, by name (std::map order). */
  names(): string[] { return [...this.ids.keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)); }
  /** "V(R1)" (any case) → its id, or null. */
  idOf(signal: string): number | null { for (const [n, id] of this.ids) if (n.toUpperCase() === signal.toUpperCase()) return id; return null; }
  /** SIMULATOR_FRAME_UI::expandDeviceVoltages. */
  expand(expression: string): string {
    const m = new Map<string, string>();
    for (const [name, id] of this.ids) { const e = this.exprs.get(id); if (e !== undefined) m.set(name.slice(2, -1), e); }
    return expandDeviceVoltages(expression, m);
  }
  /** ensureDeviceVoltage's command for every device: `let kicad_vdevN = <quoted expression>`. */
  lets(netnames: string[]): string[] {
    return [...this.ids.values()].sort((a, b) => a - b).map((id) => `let ${deviceVectorName(id)} = ${quoteNetNames(this.exprs.get(id) || "", netnames)}`);
  }
}

/** The nets QuoteNetNames looks for (SIMULATOR_FRAME_UI::rebuildSignalsList's m_netnames): every net but ground and
 *  the unconnected ones. */
export function quotableNets(nets: string[]): string[] {
  return nets.filter((n) => !(n.toUpperCase() === "GND" || n === "0" || n.startsWith("unconnected-_")));
}

/** SIMULATOR_FRAME_UI::calculateMultiRunSteps: every combination of the multi-run tuners' values (each from its min to
 *  its max in max(2, steps) even steps), the first tuner slowest, at most `limit` of them
 *  (ADVANCED_CFG::m_SimulatorMultiRunCombinationLimit, 12 by default). */
export function multiRunSteps(tuners: { min: number; max: number; steps: number }[], limit = 12): number[][] {
  const steps: number[][] = [];
  if (!tuners.length) return steps;
  const tunerValues = tuners.map((t) => {
    const stepCount = Math.max(2, t.steps | 0), increment = (t.max - t.min) / (stepCount - 1);
    return Array.from({ length: stepCount }, (_, ii) => t.min + increment * ii);
  });
  limit = Math.max(1, limit);
  const current = new Array<number>(tuners.length).fill(0);
  const generate = (depth: number): void => {
    if (steps.length >= limit) return;
    if (depth === tuners.length) { steps.push(current.slice()); return; }
    for (const value of tunerValues[depth]) { current[depth] = value; generate(depth + 1); if (steps.length >= limit) return; }
  };
  generate(0);
  return steps;
}

/** measurementFunctions(): the functions whose argument is a plain signal (WHEN, FIND, TRIG ... have their own syntax). */
export const MEASUREMENT_FUNCTIONS = ["MIN", "MAX", "AVG", "RMS", "PP", "MIN_AT", "MAX_AT", "INTEG"];

/** SIMULATOR_FRAME_UI::UpdateMeasurement's commands for one row: a measurement of a simple function over an expression
 *  (or a device voltage, or anything ngspice's .meas does not take as it is) first evaluates it into
 *  meas_signal_<row>.  spiceSignal maps a signal to its ngspice spelling (user-defined signals, device voltages). */
export function measurementCommands(text: string, simTypeShort: string, row: number, spiceSignal: (s: string) => string, netnames: string[]): { lets: string[]; meas: string; result: string } {
  const resultName = `meas_result_${row}`;
  let measExpr = text;
  // our syntax is different from ngspice's for power signals (UpdateMeasurement's measureParamsRegEx)
  const m = /^ *([a-zA-Z_]+) +([a-zA-Z]*)\(([^)]+)\)/.exec(text);
  if (m && m[2].toUpperCase().startsWith("P")) measExpr = m[1].toUpperCase() + " " + m[3] + ":power";
  const lets: string[] = [];
  const { func, signal, params } = splitMeasurement(measExpr);
  const simple = MEASUREMENT_FUNCTIONS.some((f) => f.toUpperCase() === func.toUpperCase());
  if (simple && signal) {
    let spiceSig = spiceSignal(signal);
    // MEAS takes a single vector, not an expression
    if (spiceSig !== signal || !isMeasVector(signal)) {
      if (!isDerivedSignalVector(spiceSig)) {
        const vector = `meas_signal_${row}`;
        lets.push(`let ${vector} = ${quoteNetNames(spiceSig, netnames)}`);
        spiceSig = vector;
      }
      measExpr = func + " " + spiceSig + (params ? " " + params : "");
    }
  }
  return { lets, meas: `meas ${simTypeShort} ${resultName} ${measExpr}`, result: resultName };
}
