// sim/live/run.ts — a run of the Simulate pane: the project's SPICE netlist (editor/export-netlist.ts, or the
// schematic engine's with estimated models inserted), ngspice in its worker (plugins/spice.ts, as the classic
// simulator frame runs it), the raw results, then the canvas values at the cursor and the engine's wire currents.
import { E } from "../../dialogs/editor";
import { projectSpiceNetlist } from "../../editor/export-netlist";
import { currentInstance, sheetHierarchy } from "../../editor/schnets";
import { engineDatasheet } from "../../engine/bridge";
import { openWorker as openSpice, type WorkerSpiceSession } from "../../plugins/spice";
import { NGSPICE_URL } from "../ngspice-url";
import { forWasmNgspice } from "../ngspice-wasm";
import { stageIncludes } from "../frame";
import { clearOperatingPoints, setOperatingPoints, setSimItems } from "../op-overlay";
import { OPT_SAVE_EVENTS, OPT_SAVE_I, OPT_SAVE_P, OPT_SAVE_V, readCircuit, readRaw } from "../sim-logic";
import type { SimItemInfo } from "../spice-netlist";
import { isSimError, normalizeItems, schEngineSim, simEngineAvailable, type EngineItem } from "./engine-api";
import { commandOf, fftCommands, pinCurrents, unmodelled, readAt, sampleIndices, scaleOf, signalAt, type Reading } from "./live-logic";
import { L, changed } from "./state";
import { clearStates } from "./states";

const SIM_OPTS = OPT_SAVE_V | OPT_SAVE_I | OPT_SAVE_P | OPT_SAVE_EVENTS;
/** NGSPICE::GetSettingCommands: the project's compatibility mode (schematic.ngspice.model_mode; LTspice/PSpice when
 *  the project names no workbook, as SIMULATOR_FRAME starts). */
const COMPAT_COMMANDS: string[][] = [[], ["unset ngbehavior"], ["set ngbehavior=psa"], ["set ngbehavior=lta"], ["set ngbehavior=ltpsa"], ["set ngbehavior=hsa"]];
function compatCommands(): string[] {
  try {
    const j = JSON.parse(String(E.proSettings || "{}")) as { schematic?: { ngspice?: { model_mode?: number; workbook_filename?: string } } };
    const n = (j.schematic && j.schematic.ngspice) || {};
    const mode = n.workbook_filename && typeof n.model_mode === "number" && n.model_mode >= 0 && n.model_mode <= 5 ? n.model_mode : 4;
    return COMPAT_COMMANDS[mode];
  } catch { return COMPAT_COMMANDS[4]; }
}
const noPrompts = (s: string): string => s.replace(/^\s*ngspice \d+ -> ?$/gm, "").replace(/(?:ngspice \d+ -> )+/g, "");

function status(s: string): void { L.status = s; changed(); }

// ---------------------------------------------------------------- the circuit
/** The schematic's netlist and items (and its directive, for the strip's first analysis). */
export async function loadCircuit(): Promise<void> {
  let items: SimItemInfo[] = [];
  const msgs: string[] = [];
  const withCmd = (await projectSpiceNetlist(SIM_OPTS | 0x0400, (m, sev) => { if (sev === "error") msgs.push(m); }, false, (l) => { items = l; })) || "";
  L.netlistErrors = msgs;
  const dirs = readCircuit(withCmd).directives.filter((d) => /^\.(ac|dc|tran|op|noise)\b/i.test(d));
  L.schCommand = dirs[0] || "";
  L.netlist = (await projectSpiceNetlist(SIM_OPTS, () => undefined)) || "";
  L.items = items;
  L.circuit = readCircuit(L.netlist);
  clearStates();
  const byName = new Map(items.map((x) => [x.name.toLowerCase(), x]));
  for (const it of L.circuit.items) { const x = byName.get(it.name.toLowerCase()); if (x) it.currents = x.currents; }
}

// ---------------------------------------------------------------- estimated models (the engine's, from the datasheets)
interface SymInfo { ref: string; value: string; footprint: string; datasheet: string; hasModel: boolean }
function symbols(): SymInfo[] {
  const K = (window as unknown as { KiCadCanvas?: { kids(n: unknown, k: string): unknown[][]; str(v: unknown): string } }).KiCadCanvas; if (!K) return [];
  const h = sheetHierarchy(); const docs = h ? Array.from(h.docs.values()) : E.kdoc ? [E.kdoc] : [];
  const out = new Map<string, SymInfo>();
  for (const d of docs as unknown as { items: Map<string, { kind: string; node: unknown[] }> }[]) for (const it of d.items.values()) {
    if (it.kind !== "symbol") continue;
    const props = new Map(K.kids(it.node, "property").map((p) => [K.str(p[1]), K.str(p[2])] as [string, string]));
    const ref = props.get("Reference") || ""; if (!ref || ref.startsWith("#") || out.has(ref)) continue;
    out.set(ref, { ref, value: props.get("Value") || "", footprint: props.get("Footprint") || "", datasheet: props.get("Datasheet") || "",
      hasModel: ["Sim.Device", "Sim.Library", "Sim.Name", "Sim.Type"].some((k) => !!props.get(k)) });
  }
  return Array.from(out.values());
}
const factsCache = new Map<string, unknown>();
/** The power facts of the parts with no model and a datasheet link (common/datasheet/datasheet_power.cpp on the
 *  schematic engine, the PDFs fetched by the server's /api/datasheet/pdf): at most 8, kept by address. */
async function datasheetFacts(): Promise<Record<string, unknown>> {
  const want = symbols().filter((s) => !s.hasModel && /^https?:\/\//i.test(s.datasheet) && !/^(R|C|L|J|TP|H|MH)\d/i.test(s.ref)).slice(0, 8);
  const out: Record<string, unknown> = {};
  let n = 0;
  for (const s of want) {
    status(`Reading datasheets (${++n}/${want.length})...`);
    const key = `${s.datasheet}|${s.value}|${s.footprint}`;
    let f = factsCache.get(key);
    if (f === undefined) {
      f = null;
      try {
        const r = await fetch("/api/datasheet/pdf", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ url: s.datasheet }) });
        if (r.ok) { const a = await engineDatasheet({ op: "power", mpn: s.value, footprint: s.footprint }, await r.arrayBuffer()); if (a && typeof a.error !== "string") f = a; }
      } catch { f = null; }
      factsCache.set(key, f);
    }
    if (f) out[s.ref] = f;
  }
  return out;
}
/** The engine's netlist items of the estimated parts take the place of the project netlist's (which had no model). */
function mergeItems(items: Record<string, EngineItem> | undefined): void {
  for (const [ref, it] of Object.entries(normalizeItems(items))) {
    const row: SimItemInfo = { ref, name: it.name, enabled: true, currents: it.currents || [], pins: it.pins || [], tunerValue: "", tunerCommand: null, tunerPot: false, device: "estimated", typeField: "" };
    const k = L.items.findIndex((x) => x.ref === ref); if (k >= 0) L.items[k] = row; else L.items.push(row);
  }
}
/** The netlist with estimated models (and the estimates), when the engine can make it; null keeps the project's. */
async function estimatedNetlist(): Promise<string | null> {
  L.estimates.clear();
  if (!L.estimate || !simEngineAvailable()) return null;
  const datasheets = await datasheetFacts();
  L.facts = datasheets;
  status("Estimating missing models...");
  const est = await schEngineSim({ op: "estimate", datasheets });
  if (isSimError(est)) { L.engine = false; return null; }
  for (const p of est.parts || []) if (p.estimated && (p as { simulated?: boolean }).simulated !== false) L.estimates.set(p.ref, p);
  mergeItems(est.items);
  let text = est.netlist || null;
  if (!text && L.estimates.size) {
    const nl = await schEngineSim({ op: "netlist", estimate: true });
    if (!isSimError(nl)) {
      text = nl.netlist;
      mergeItems(nl.items);
      for (const p of nl.parts || []) if (p.estimated && (p as { simulated?: boolean }).simulated !== false) L.estimates.set(p.ref, p);
    }
  }
  if (!text) return null;
  // the saves the pane reads (SIM_OPTS) when the engine's netlist does not carry them
  if (!/^\.save\s+all/im.test(text)) text = text.replace(/^\.end\s*$/im, ".save all\n.probe alli\n.end");
  return text;
}

// ---------------------------------------------------------------- ngspice
let spice: WorkerSpiceSession | null = null;
async function session(): Promise<WorkerSpiceSession> {
  if (spice && spice.dead) spice = null;
  if (!spice) {
    status("Loading ngspice...");
    spice = await openSpice(NGSPICE_URL, (p) => status(p.text || `${p.analysis} ${Math.round(p.permille / 10)}%`));
    await spice.exec(["set noaskquit", "set nomoremode"]);
  }
  return spice;
}
export function stopRun(): void { if (L.running && spice) spice.halt(); }
export function closeSession(): void { if (spice) { try { spice.close(); } catch { /* gone */ } spice = null; } }

/** Run the strip's analysis; the results land in L.plot and on the canvas. */
export async function runAnalysis(): Promise<void> {
  if (L.running) return;
  const cmd = commandOf(L.form);
  if (typeof cmd !== "string") { status(cmd.error); return; }
  L.running = true; changed();
  try {
    status("Building the netlist...");
    if (!simEngineAvailable()) L.engine = false;
    await loadCircuit();
    const est = await estimatedNetlist();
    const missing = est ? unmodelled(L.items).filter((r) => !L.estimates.has(r)) : unmodelled(L.items);
    if (missing.length) {
      const who = missing.slice(0, 3).join(", ") + (missing.length > 3 ? ` and ${missing.length - 3} more` : "");
      status(`${who} ${missing.length > 1 ? "have" : "has"} no simulation model. ${L.estimate && !simEngineAvailable() ? "This build cannot estimate models: g" : "G"}ive ${missing.length > 1 ? "them a model" : "it a model"} in Symbol Properties > Simulation Model, or exclude ${missing.length > 1 ? "them" : "it"} from simulation.`);
      return;
    }
    const net = (est || L.netlist).replace(/\r/g, "");
    if (!net.trim()) { status("The schematic has no simulation netlist: place parts with SPICE models first."); return; }
    if (est) { L.circuit = readCircuit(est); setSimItems(L.items); }
    else setSimItems(L.items);
    const cir = net.replace(/^\.end\s*$/m, cmd + "\n.end");
    L.deck = cir;
    const sp = await session();
    status("Simulating...");
    await stageIncludes(sp, cir);
    sp.write("/sim.cir", forWasmNgspice(cir.replace(/^(\s*\.include\s+")(?!\/)/gim, "$1/")));
    await sp.exec(["destroy all", "remcirc"]).catch(() => undefined);
    const r = await sp.exec([...compatCommands(), "source /sim.cir", "run"]);
    if (r.halted) { status("Simulation stopped."); return; }
    if (L.form.type === "FFT") await sp.exec(fftCommands(L.circuit.nets));
    sp.remove("/out.raw");
    await sp.exec(["set filetype=binary", "write /out.raw"]);
    const raw = await sp.read("/out.raw");
    const plot = raw ? readRaw(raw).pop() || null : null;
    if (!plot || !plot.vectors.length) {
      if (!est && L.netlistErrors.length) { status(L.netlistErrors[0] + (L.estimate ? "" : " Turn on Estimate missing models, or give the part a model.")); return; }
      const err = r.err.filter((e) => e.trim() && !/^(Note|Warning)/.test(e)).slice(-1)[0] || noPrompts(r.out).trim().split("\n").slice(-1)[0] || "";
      status("The simulation produced no results" + (err ? ": " + err : "."));
      return;
    }
    L.plot = plot; L.ranType = L.form.type;
    const xs = scaleOf(plot);
    L.cursorX = xs && xs.length ? xs[Math.floor((xs.length - 1) / 2)] : null;
    // a wire segment's current probe is the engine's, sample by sample: those of the last run are gone
    for (const p of L.probes) p.samples = undefined;
    status("");
    cursorMoved();
    void refreshSegmentProbes();
  } catch (e) {
    status("Error: " + (e instanceof Error ? e.message : String(e)));
  } finally { L.running = false; changed(); }
}

// ---------------------------------------------------------------- the cursor
/** A reading of a signal at the cursor. */
export const readSignal = (signal: string): Reading | null => signalAt(L.plot, signal, L.cursorX);

let segBusy = false, segAgain = false;
/** The cursor moved (or a run finished): the schematic's operating-point texts take the values at the cursor
 *  (op-overlay.ts), and the engine is asked for the wire currents there. */
export function cursorMoved(): void {
  const plot = L.plot; if (!plot) return;
  const xs = scaleOf(plot), vectors: { name: string; value: number }[] = [];
  for (const v of plot.vectors) {
    if (xs && v.re === xs) continue;
    const r = readAt(v, xs, L.cursorX); if (r && Number.isFinite(r.value)) vectors.push({ name: v.name, value: r.value });
  }
  if (L.ranType === "NOISE") clearOperatingPoints(); else setOperatingPoints(vectors);
  changed();
  void askSegments();
}
async function askSegments(): Promise<void> {
  if (segBusy) { segAgain = true; return; }
  if (!L.plot || L.ranType === "NOISE" || !simEngineAvailable()) { L.segments = null; return; }
  segBusy = true;
  try {
    do {
      segAgain = false;
      const pins = pinCurrents(L.items, readSignal);
      const inst = currentInstance();
      const a = await schEngineSim({ op: "wire_currents", sheet: inst ? inst.human : "/", pins });
      if (isSimError(a)) { L.segments = null; L.engine = false; }
      else { L.segments = a.segments || []; L.engine = true; }
      changed();
    } while (segAgain);
  } finally { segBusy = false; }
}

/** The samples of each wire-segment probe (one engine request per sample, at most 200 over the run). */
export async function refreshSegmentProbes(): Promise<void> {
  const plot = L.plot; if (!plot) return;
  const xs = scaleOf(plot), inst = currentInstance();
  for (const p of L.probes) {
    if (p.kind !== "W" || p.samples) continue;
    const uuid = p.signal.slice(2, -1);
    const idx = xs ? sampleIndices(xs.length, 200) : [0];
    const vals = new Float64Array(idx.length), at = new Float64Array(idx.length);
    let ok = true;
    for (let k = 0; k < idx.length; k++) {
      const x = xs ? xs[idx[k]] : null;
      const pins = pinCurrents(L.items, (s) => signalAt(plot, s, x));
      const a = await schEngineSim({ op: "wire_currents", sheet: inst ? inst.human : "/", pins });
      if (isSimError(a)) { ok = false; break; }
      const seg = (a.segments || []).find((s) => s.uuid === uuid);
      vals[k] = seg ? seg.current * seg.dir : NaN; at[k] = x ?? 0;
    }
    if (!ok) { L.engine = false; continue; }
    p.samples = vals; p.sampleXs = at;
    changed();
  }
}
