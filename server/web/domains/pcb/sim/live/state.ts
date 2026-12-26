// sim/live/state.ts — what the Simulate pane and its canvas layer share: the circuit as last netlisted, the last run's
// results, the plot cursor, the probes, the engine's estimates and wire currents, and what the pointer is over.
import type { RawPlot, CircuitItem } from "../sim-logic";
import type { SimItemInfo } from "../spice-netlist";
import type { EstimatedPart, WireSegment } from "./engine-api";
import { defaultForm, type LiveForm, type LiveType, type Probe } from "./live-logic";

export type Hover =
  | { kind: "wire"; id: string; net: string; at: [number, number]; client: [number, number] }
  | { kind: "pin"; ref: string; pin: string; net: string; at: [number, number]; client: [number, number] }
  | { kind: "body"; ref: string; id: string; at: [number, number]; client: [number, number] };

export const L = {
  /** the mode is on: the pane is shown on a schematic */
  on: false,
  form: defaultForm() as LiveForm,
  /** "Estimate missing models" (on by default here; the classic window and kicad-cli keep it off) */
  estimate: true,
  netlist: "",
  /** the deck of the last run, as ngspice read it */
  deck: "",
  /** what the netlister reported as errors (a part with no model) */
  netlistErrors: [] as string[],
  items: [] as SimItemInfo[],
  circuit: { items: [], nets: [], directives: [] } as { items: CircuitItem[]; nets: string[]; directives: string[] },
  /** the schematic's own simulation directive, the analysis the strip starts with */
  schCommand: "",
  plot: null as RawPlot | null,
  ranType: null as LiveType | null,
  /** the plot cursor (time, frequency or swept value); null for an operating point */
  cursorX: null as number | null,
  probes: [] as Probe[],
  /** the engine's estimated models, by reference */
  estimates: new Map<string, EstimatedPart>(),
  /** the wire currents at the cursor, from the engine (null: none asked yet or the engine has none) */
  segments: null as WireSegment[] | null,
  /** the engine answered the last wire-current or estimate request (false: it cannot, so arrows and estimates are off) */
  engine: null as boolean | null,
  running: false,
  status: "",
  hover: null as Hover | null,
  /** the datasheet facts the last run read (ref -> power facts), handed to the engine's net states too */
  facts: {} as Record<string, unknown>,
  /** the probe rows whose net states are open (by signal) */
  expanded: new Set<string>(),
};
export const listeners = { changed: new Set<() => void>() };
export function changed(): void { for (const f of Array.from(listeners.changed)) { try { f(); } catch (e) { console.warn(e); } } }
