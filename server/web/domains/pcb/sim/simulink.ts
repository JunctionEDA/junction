// sim/simulink.ts — co-simulation with MATLAB Simulink (Altium's Simulink co-simulation): the circuit the simulator
// runs, written as a MATLAB script that builds it as a Simscape subsystem.  Resistors, capacitors, inductors and
// independent voltage and current sources (DC, and AC or SIN as an AC source) map to Simscape's foundation library;
// the probed nets come out of the subsystem as Simulink outports (voltage sensor, PS-Simulink converter) and the
// sources named as inputs become controlled sources driven by inports, so the circuit drops into a larger Simulink
// model.  Anything else in the netlist (semiconductors, subcircuits, behavioural sources) is listed in the script's
// header and in the result's `skipped`, because Simscape needs a block chosen for it by hand.
import { parseSpiceNumber } from "./sim-analysis";

export interface SimulinkOptions { model?: string; probes?: string[]; inputs?: string[] }
export interface SimulinkExport { script: string; model: string; blocks: number; nets: string[]; skipped: string[]; outputs: string[]; inputs: string[] }

interface El { name: string; kind: "R" | "C" | "L" | "V" | "I"; a: string; b: string; value: number; ac?: { amp: number; freq: number } }

const LIB = {
  R: "fl_lib/Electrical/Electrical Elements/Resistor", C: "fl_lib/Electrical/Electrical Elements/Capacitor", L: "fl_lib/Electrical/Electrical Elements/Inductor",
  VDC: "fl_lib/Electrical/Electrical Sources/DC Voltage Source", VAC: "fl_lib/Electrical/Electrical Sources/AC Voltage Source", IDC: "fl_lib/Electrical/Electrical Sources/DC Current Source", IAC: "fl_lib/Electrical/Electrical Sources/AC Current Source",
  VCTL: "fl_lib/Electrical/Electrical Sources/Controlled Voltage Source", ICTL: "fl_lib/Electrical/Electrical Sources/Controlled Current Source",
  GND: "fl_lib/Electrical/Electrical Elements/Electrical Reference", SOLVER: "nesl_utility/Solver Configuration",
  VSENSE: "fl_lib/Electrical/Electrical Sensors/Voltage Sensor", PS2SL: "nesl_utility/PS-Simulink Converter", SL2PS: "nesl_utility/Simulink-PS Converter",
};
const q = (s: string): string => "'" + s.replace(/'/g, "''") + "'";
const ident = (s: string): string => { const t = s.replace(/[^A-Za-z0-9_]/g, "_").replace(/^([^A-Za-z])/, "x$1"); return t.slice(0, 60) || "model"; };

/** The top-level two-terminal elements of a SPICE deck (continuation lines joined, subcircuit bodies left out). */
function elements(netlist: string): { els: El[]; skipped: string[] } {
  const raw = netlist.split("\n"); const lines: string[] = [];
  for (const l of raw) { if (/^\s*\+/.test(l) && lines.length) lines[lines.length - 1] += " " + l.replace(/^\s*\+/, ""); else lines.push(l); }
  const els: El[] = [], skipped: string[] = []; let depth = 0;
  for (const line of lines.slice(1)) {   // a deck's first line is its title
    const t = line.replace(/;.*$/, "").trim(); if (!t || t.startsWith("*")) continue;
    if (/^\.subckt\b/i.test(t)) { depth++; continue; } if (/^\.ends\b/i.test(t)) { depth = Math.max(0, depth - 1); continue; }
    if (depth || t.startsWith(".")) continue;
    const toks = t.split(/\s+/); const k = toks[0][0].toUpperCase();
    if ("RCL".includes(k) && toks.length >= 4) { const v = parseSpiceNumber(toks[3]); if (v !== null) { els.push({ name: toks[0], kind: k as "R" | "C" | "L", a: toks[1], b: toks[2], value: v }); continue; } }
    if ((k === "V" || k === "I") && toks.length >= 3) {
      const rest = toks.slice(3).join(" "); let dc = 0, ac: El["ac"];
      const dcm = rest.match(/\bdc\s+(\S+)/i) || (toks[3] && parseSpiceNumber(toks[3]) !== null ? [toks[3], toks[3]] : null); if (dcm) dc = parseSpiceNumber(String(dcm[1])) || 0;
      const sin = rest.match(/\bsin\s*\(\s*([^\s)]+)\s+([^\s)]+)\s+([^\s)]+)/i);
      if (sin) { dc = parseSpiceNumber(sin[1]) || 0; ac = { amp: parseSpiceNumber(sin[2]) || 0, freq: parseSpiceNumber(sin[3]) || 0 }; }
      if (/\b(pulse|pwl|exp|sffm|am)\s*\(/i.test(rest)) { skipped.push(`${toks[0]}: a ${rest.match(/\b(pulse|pwl|exp|sffm|am)/i)![1].toUpperCase()} source (drive it from an inport instead: inputs)`); }
      els.push({ name: toks[0], kind: k, a: toks[1], b: toks[2], value: dc, ac });
      continue;
    }
    skipped.push(`${toks[0]}: ${({ D: "a diode", Q: "a bipolar transistor", M: "a MOSFET", J: "a JFET", X: "a subcircuit", B: "a behavioural source", E: "a controlled source", F: "a controlled source", G: "a controlled source", H: "a controlled source", K: "a coupling", T: "a transmission line", S: "a switch", W: "a switch", U: "a digital part" } as Record<string, string>)[k] || "an element"} Simscape needs a block chosen for`);
  }
  return { els, skipped };
}

/** The MATLAB script that builds the circuit as a Simscape subsystem in a new Simulink model. */
export function simulinkScript(netlist: string, o: SimulinkOptions = {}): SimulinkExport {
  const model = ident(o.model || (netlist.split("\n")[0] || "").replace(/^\s*\*?\s*/, "") || "junction_circuit");
  const { els, skipped } = elements(netlist);
  const inputs = (o.inputs || []).map((s) => s.toUpperCase()).filter((n) => els.some((e) => e.name.toUpperCase() === n && (e.kind === "V" || e.kind === "I")));
  const nets = Array.from(new Set(els.flatMap((e) => [e.a, e.b])));
  const probes = (o.probes || []).map((p) => p.replace(/^v\((.*)\)$/i, "$1")).filter((p) => nets.includes(p) && p !== "0");
  const L: string[] = [];
  L.push(`% ${model}.m — generated by Junction from the schematic's simulation netlist.`, "% Run it in MATLAB with Simscape installed: it builds the circuit as the subsystem 'Circuit' of a new model.");
  L.push(`% Outports: ${probes.length ? probes.map((p) => `V(${p})`).join(", ") : "none (pass probes to add some)"}. Inports: ${inputs.length ? inputs.join(", ") : "none"}.`);
  if (skipped.length) { L.push("% Not built (add a Simscape block for each by hand):"); for (const s of skipped) L.push(`%   ${s}`); }
  L.push("", `model = ${q(model)};`, "if bdIsLoaded(model), close_system(model, 0); end", "new_system(model); open_system(model);",
    "load_system('fl_lib'); load_system('nesl_utility');",
    "sub = [model '/Circuit'];", "add_block('built-in/Subsystem', sub, 'Position', [200 100 420 300]);",
    "% the terminals of every net, joined in turn", "nets = containers.Map();",
    "function nets = jx_join(sub, nets, net, ph)", "  if isKey(nets, net), add_line(sub, nets(net), ph, 'autorouting', 'on'); else, nets(net) = ph; end", "end", "");
  let row = 0, blocks = 0;
  const pos = (): string => { const x = 40 + (row % 6) * 150, y = 40 + Math.floor(row / 6) * 120; row++; return `[${x} ${y} ${x + 50} ${y + 40}]`; };
  const fmt = (v: number): string => (Number.isFinite(v) ? String(+v.toPrecision(12)) : "0");
  for (const e of els) {
    const b = `[sub '/${ident(e.name)}']`; const isIn = inputs.includes(e.name.toUpperCase());
    let lib: string, params = "";
    if (e.kind === "R") { lib = LIB.R; params = `, 'R', ${q(fmt(e.value))}`; }
    else if (e.kind === "C") { lib = LIB.C; params = `, 'c', ${q(fmt(e.value))}`; }
    else if (e.kind === "L") { lib = LIB.L; params = `, 'l', ${q(fmt(e.value))}`; }
    else if (isIn) lib = e.kind === "V" ? LIB.VCTL : LIB.ICTL;
    else if (e.ac && e.ac.amp) { lib = e.kind === "V" ? LIB.VAC : LIB.IAC; params = `, 'amp', ${q(fmt(e.ac.amp))}, 'frequency', ${q(fmt(e.ac.freq))}`; if (e.value) skipped.push(`${e.name}: its DC offset ${fmt(e.value)} (add a DC source in series)`); }
    else { lib = e.kind === "V" ? LIB.VDC : LIB.IDC; params = e.kind === "V" ? `, 'v0', ${q(fmt(e.value))}` : `, 'i0', ${q(fmt(e.value))}`; }
    L.push(`add_block(${q(lib)}, ${b}, 'Position', ${pos()}${params});`, `p = get_param(${b}, 'PortHandles');`);
    blocks++;
    if (isIn) {
      // a controlled source: the physical signal in on LConn(1), + on LConn(2), - on RConn(1); an inport drives it through a converter
      const ip = `[sub '/in_${ident(e.name)}']`, cv = `[sub '/ps_${ident(e.name)}']`;
      L.push(`add_block('built-in/Inport', ${ip}, 'Position', ${pos()});`, `add_block(${q(LIB.SL2PS)}, ${cv}, 'Position', ${pos()});`,
        `add_line(sub, get_param(${ip}, 'PortHandles').Outport(1), get_param(${cv}, 'PortHandles').Inport(1), 'autorouting', 'on');`,
        `add_line(sub, get_param(${cv}, 'PortHandles').RConn(1), p.LConn(1), 'autorouting', 'on');`,
        `nets = jx_join(sub, nets, ${q(e.a)}, p.LConn(2)); nets = jx_join(sub, nets, ${q(e.b)}, p.RConn(1));`);
      blocks += 2;
    } else L.push(`nets = jx_join(sub, nets, ${q(e.a)}, p.LConn(1)); nets = jx_join(sub, nets, ${q(e.b)}, p.RConn(1));`);
  }
  if (nets.includes("0")) { L.push(`add_block(${q(LIB.GND)}, [sub '/Ground'], 'Position', ${pos()});`, "nets = jx_join(sub, nets, '0', get_param([sub '/Ground'], 'PortHandles').LConn(1));"); blocks++; }
  L.push(`add_block(${q(LIB.SOLVER)}, [sub '/Solver'], 'Position', ${pos()});`, "nets = jx_join(sub, nets, " + q(nets.includes("0") ? "0" : nets[0] || "0") + ", get_param([sub '/Solver'], 'PortHandles').RConn(1));"); blocks++;
  for (const p of probes) {
    const s = `[sub '/sense_${ident(p)}']`, c = `[sub '/out_${ident(p)}']`, op = `[sub '/V_${ident(p)}']`;
    // the sensor: + on LConn(1), the voltage out on RConn(1), - on RConn(2)
    L.push(`add_block(${q(LIB.VSENSE)}, ${s}, 'Position', ${pos()});`, `add_block(${q(LIB.PS2SL)}, ${c}, 'Position', ${pos()});`, `add_block('built-in/Outport', ${op}, 'Position', ${pos()});`,
      `ps = get_param(${s}, 'PortHandles'); nets = jx_join(sub, nets, ${q(p)}, ps.LConn(1)); nets = jx_join(sub, nets, '0', ps.RConn(2));`,
      `add_line(sub, ps.RConn(1), get_param(${c}, 'PortHandles').LConn(1), 'autorouting', 'on');`,
      `add_line(sub, get_param(${c}, 'PortHandles').Outport(1), get_param(${op}, 'PortHandles').Inport(1), 'autorouting', 'on');`);
    blocks += 3;
  }
  L.push("", "Simulink.BlockDiagram.arrangeSystem(sub);", "save_system(model);", `fprintf('Built %s: ${blocks} blocks, ${nets.length} nets.\\n', model);`, "");
  // MATLAB wants local functions at the end of a script file
  const fnStart = L.findIndex((l) => l.startsWith("function nets = jx_join")); const fn = L.splice(fnStart, 3);
  L.push(...fn);
  return { script: L.join("\n"), model, blocks, nets, skipped, outputs: probes.map((p) => `V(${p})`), inputs };
}
