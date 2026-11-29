// pcbdialogs/fab-capabilities-model — what each fab can make on its standard process, and the design rules that hold
// a board to it (Altium's DFM pre-checks; KiCad leaves the numbers to you).  Nothing here touches the DOM: the dialog
// is ./fab-capabilities.
//
// Applying a fab writes two things:
//   - Board Setup > Constraints minimums (board.design_settings.rules in the .kicad_pro), so the ordinary DRC, the
//     router and the size choices respect them;
//   - a block of custom rules in the board's .kicad_dru for what the minimums cannot say (pad annular ring, NPTH
//     drill, pad-to-pad hole spacing, silk to pads, solder mask web), between two marker comments so applying
//     another fab replaces it and the person's own rules around it stay as they are.
//
// The numbers are the fabs' published standard-process minimums (their capability pages, read 2026-11-29). Fabs
// change them; the dialog links each page.

/** One fab process. Lengths in mm; null where the fab publishes no figure. */
export interface FabProcess {
  id: string; fab: string; name: string; url: string;
  track: number; clearance: number; viaDrill: number; viaDiameter: number;
  /** via annular ring (pad minus drill, halved) */
  viaAnnular: number;
  /** plated through-hole pad annular ring */
  pthAnnular: number;
  /** hole edge to hole edge between vias, and between pad holes */
  holeToHole: number; padHoleToHole: number | null;
  holeToCopper: number | null;
  edge: number; npthDrill: number | null;
  silkWidth: number; textHeight: number | null; silkToPad: number | null; maskWeb: number | null;
  notes: string;
}

export const FAB_PROCESSES: FabProcess[] = [
  { id: "jlcpcb-2", fab: "JLCPCB", name: "JLCPCB, 1-2 layers", url: "https://jlcpcb.com/capabilities/pcb-capabilities",
    track: 0.1, clearance: 0.1, viaDrill: 0.15, viaDiameter: 0.25, viaAnnular: 0.05, pthAnnular: 0.18, holeToHole: 0.2, padHoleToHole: 0.45, holeToCopper: null,
    edge: 0.2, npthDrill: 0.5, silkWidth: 0.15, textHeight: 1.0, silkToPad: 0.15, maskWeb: 0.1,
    notes: "Drills under 0.3 mm and tracks under 0.127 mm cost extra on 2-layer boards. The edge figure is for routed edges; V-scored edges need 0.4 mm." },
  { id: "jlcpcb-4", fab: "JLCPCB", name: "JLCPCB, 4-6 layers", url: "https://jlcpcb.com/capabilities/pcb-capabilities",
    track: 0.09, clearance: 0.09, viaDrill: 0.15, viaDiameter: 0.25, viaAnnular: 0.05, pthAnnular: 0.15, holeToHole: 0.2, padHoleToHole: 0.45, holeToCopper: 0.2,
    edge: 0.2, npthDrill: 0.5, silkWidth: 0.15, textHeight: 1.0, silkToPad: 0.15, maskWeb: 0.1,
    notes: "Inner-layer copper keeps 0.2 mm from via holes and 0.3 mm from plated pad holes. V-scored edges need 0.4 mm." },
  { id: "pcbway", fab: "PCBWay", name: "PCBWay, standard", url: "https://www.pcbway.com/capabilities.html",
    track: 0.1, clearance: 0.1, viaDrill: 0.15, viaDiameter: 0.45, viaAnnular: 0.15, pthAnnular: 0.15, holeToHole: 0.25, padHoleToHole: null, holeToCopper: null,
    edge: 0.25, npthDrill: null, silkWidth: 0.15, textHeight: 0.8, silkToPad: null, maskWeb: null,
    notes: "Drills under 0.2 mm cost extra. PCBWay publishes no standard figure for via pads, hole spacing or edge clearance: the via pad is the drill plus its 0.15 mm annular ring, and spacing and edge are its advanced-process numbers." },
  { id: "oshpark-2", fab: "OSH Park", name: "OSH Park, 2 layers", url: "https://docs.oshpark.com/services/two-layer/",
    track: 0.1524, clearance: 0.1524, viaDrill: 0.254, viaDiameter: 0.508, viaAnnular: 0.127, pthAnnular: 0.127, holeToHole: 0.127, padHoleToHole: null, holeToCopper: null,
    edge: 0.381, npthDrill: null, silkWidth: 0.127, textHeight: null, silkToPad: null, maskWeb: 0.1016,
    notes: "6 mil tracks and spaces, 10 mil drills, 5 mil annular rings, 15 mil from the edge." },
  { id: "oshpark-4", fab: "OSH Park", name: "OSH Park, 4 layers", url: "https://docs.oshpark.com/services/four-layer/",
    track: 0.127, clearance: 0.127, viaDrill: 0.254, viaDiameter: 0.4572, viaAnnular: 0.1016, pthAnnular: 0.1016, holeToHole: 0.127, padHoleToHole: null, holeToCopper: 0.254,
    edge: 0.381, npthDrill: null, silkWidth: 0.127, textHeight: null, silkToPad: null, maskWeb: 0.1016,
    notes: "5 mil tracks and spaces, 10 mil drills, 4 mil annular rings, 15 mil from the edge." },
];
export const fabById = (id: string): FabProcess | undefined => FAB_PROCESSES.find((f) => f.id === id);

/** The process that fits a board best: the fab named in its stackup or title block, by copper layer count. */
export function suggestProcess(copperLayers: number, hint = ""): FabProcess {
  const h = hint.toLowerCase(); const multi = copperLayers > 2;
  if (/pcbway/.test(h)) return fabById("pcbway")!;
  if (/osh ?park/.test(h)) return fabById(multi ? "oshpark-4" : "oshpark-2")!;
  return fabById(multi ? "jlcpcb-4" : "jlcpcb-2")!;
}

/** One value the fab sets, as the dialog lists it: what it is, the fab's figure, and the board's figure now. */
export interface CapRow { key: string; label: string; value: number | null; current: number | null; tighter: boolean }

/** The .kicad_pro rule keys the minimums go to, with the process field each one takes. */
const PROJECT_KEYS: [string, keyof FabProcess, string][] = [
  ["min_track_width", "track", "Minimum track width"],
  ["min_clearance", "clearance", "Minimum clearance"],
  ["min_through_hole_diameter", "viaDrill", "Minimum through hole"],
  ["min_via_diameter", "viaDiameter", "Minimum via diameter"],
  ["min_via_annular_width", "viaAnnular", "Minimum via annular width"],
  ["min_hole_to_hole", "holeToHole", "Minimum hole to hole"],
  ["min_hole_clearance", "holeToCopper", "Minimum hole clearance"],
  ["min_copper_edge_clearance", "edge", "Copper to edge clearance"],
  ["min_text_height", "textHeight", "Minimum text height"],
  ["min_text_thickness", "silkWidth", "Minimum text thickness"],
];

/** The rows of the dialog's table: each minimum with the board's current value; `tighter` when the board allows less. */
export function capRows(p: FabProcess, rules: Record<string, unknown>): CapRow[] {
  return PROJECT_KEYS.map(([key, field, label]) => {
    const v = p[field] as number | null; const cur = typeof rules[key] === "number" ? rules[key] as number : null;
    return { key, label, value: v, current: cur, tighter: v !== null && (cur === null || cur < v - 1e-9) };
  });
}

/** The .kicad_pro edits that set the fab's minimums: [path, value] pairs under board.design_settings.rules. */
export function projectEdits(p: FabProcess): { path: string[]; value: number }[] {
  const out: { path: string[]; value: number }[] = [];
  for (const [key, field] of PROJECT_KEYS) { const v = p[field] as number | null; if (v !== null) out.push({ path: ["board", "design_settings", "rules", key], value: v }); }
  return out;
}

const mm = (v: number): string => `${Math.round(v * 10000) / 10000}mm`;
export const BLOCK_BEGIN = "# --- Junction fab rules: begin (written by Fab Capabilities; edit there, not here) ---";
export const BLOCK_END = "# --- Junction fab rules: end ---";

export interface AssemblyRules { partSpacing: number }

/** The custom rules for what the Constraints minimums cannot say. */
export function fabRules(p: FabProcess, asm?: AssemblyRules | null): string {
  const r: string[] = [`# ${p.name}: ${p.url}`];
  const rule = (name: string, body: string) => r.push(`(rule "${name}"\n\t${body})`);
  rule(`${p.fab}: pad annular ring`, `(constraint annular_width (min ${mm(p.pthAnnular)}))\n\t(condition "A.Type == 'Pad'")`);
  if (p.npthDrill !== null) rule(`${p.fab}: NPTH drill`, `(constraint hole_size (min ${mm(p.npthDrill)}))\n\t(condition "A.Type == 'Pad' && !A.isPlated()")`);
  if (p.padHoleToHole !== null) rule(`${p.fab}: pad hole spacing`, `(constraint hole_to_hole (min ${mm(p.padHoleToHole)}))\n\t(condition "A.Type == 'Pad' && B.Type == 'Pad'")`);
  if (p.silkToPad !== null) rule(`${p.fab}: silkscreen to pads`, `(layer outer)\n\t(constraint silk_clearance (min ${mm(p.silkToPad)}))`);
  if (p.maskWeb !== null) rule(`${p.fab}: solder mask web`, `(constraint solder_mask_sliver (min ${mm(p.maskWeb)}))`);
  rule(`${p.fab}: silkscreen line width`, `(layer outer)\n\t(constraint line_width (min ${mm(p.silkWidth)}))\n\t(condition "A.Layer == '?.Silkscreen'")`);
  if (asm && asm.partSpacing > 0) rule("Assembly: part to part spacing", `(constraint courtyard_clearance (min ${mm(asm.partSpacing)}))`);
  return r.join("\n");
}

/** The rules file with a marked block put in place of the last one (or added at the end), the rest untouched;
 *  a null block takes it out. */
export function withManagedBlock(dru: string | null | undefined, begin: string, end: string, block: string | null): string {
  let text = dru || "";
  const b = text.indexOf(begin), e = b >= 0 ? text.indexOf(end, b) : -1;
  if (b >= 0 && e >= 0) text = (text.slice(0, b).replace(/\n+$/, "\n") + text.slice(e + end.length).replace(/^\n+/, "")).replace(/\n{3,}/g, "\n\n");
  if (!/^\s*\(version\s+\d+\)/.test(text)) text = "(version 1)\n" + text.replace(/^\s+/, "");
  if (!block) return text.replace(/\s+$/, "") + "\n";
  return text.replace(/\s+$/, "") + "\n\n" + begin + "\n" + block + "\n" + end + "\n";
}
/** The rules file with the fab block put in place of the last one. */
export const withFabBlock = (dru: string | null | undefined, block: string | null): string => withManagedBlock(dru, BLOCK_BEGIN, BLOCK_END, block);
/** The text between a block's markers, "" when there is none. */
export function managedBlock(dru: string | null | undefined, begin: string, end: string): string {
  const t = dru || ""; const b = t.indexOf(begin); if (b < 0) return ""; const e = t.indexOf(end, b); return t.slice(b + begin.length, e < 0 ? t.length : e);
}

/** The fab named in the rules file's block, if any (the dialog opens on it). */
export function appliedFab(dru: string | null | undefined): FabProcess | null {
  const t = dru || ""; const b = t.indexOf(BLOCK_BEGIN); if (b < 0) return null;
  const m = /^# (.+?): https?:/m.exec(t.slice(b + BLOCK_BEGIN.length));
  return m ? FAB_PROCESSES.find((f) => f.name === m[1]) || null : null;
}
