// cadprobe.ts — cross-probing between the board editor and the part studios built round its board, as KiCad
// cross-probes between the schematic and the board (domains/pcb/editor/crossprobe.ts), carried over a tab switch.
//
// The two editors never run at once in a window (switching tabs closes one and opens the other), so a probe is a
// note left for the next editor: what was selected (footprints by reference) and on which boards.  The board or
// schematic editor leaves one whenever its selection changes ("to cad"); a part studio takes it when it opens and
// has built the boards (mechanical/ui/crossprobe.ts), selects those parts and, for an explicit "Show in part
// studio", zooms to them.  The other way round the part studio leaves one ("to pcb") and the board editor takes it
// when it has drawn the board (domains/pcb/editor/cad-links.ts).
//
// The note lives in sessionStorage: it survives the page load that opening another PCB causes, and stays in
// this window.  A note is taken once, and is too old to take after a few minutes.
export interface CadProbe {
  /** the editor it is for */
  to: "cad" | "pcb";
  /** the boards (document ids) the references are on; empty: any board of the project */
  boards: string[];
  /** reference designators ("J1") */
  refs: string[];
  /** asked for by a menu entry ("Show in part studio" / "Show in board"), not just a selection */
  explicit: boolean;
  /** when it was left, ms */
  at: number;
}

const KEY = (to: CadProbe["to"]): string => "kui.cadprobe." + to;
const MAX_AGE_MS = 5 * 60 * 1000;
const EXPLICIT_HOLD_MS = 3000;

/** Leave a probe for the next editor; no references removes the one there is. */
export function leaveProbe(p: Omit<CadProbe, "at">): void {
  try {
    // a menu entry's probe is not undone by the selection the editor reports as it closes for the switch
    const had = peekProbe(p.to);
    if (!p.explicit && had && had.explicit && Date.now() - had.at < EXPLICIT_HOLD_MS) return;
    if (!p.refs.length) { sessionStorage.removeItem(KEY(p.to)); return; }
    sessionStorage.setItem(KEY(p.to), JSON.stringify({ ...p, at: Date.now() }));
  } catch (e) { /* storage off: nothing is carried */ }
}

/** The probe left for this editor, without taking it. */
export function peekProbe(to: CadProbe["to"], now = Date.now()): CadProbe | null {
  try {
    const raw = sessionStorage.getItem(KEY(to)); if (!raw) return null;
    const p = JSON.parse(raw) as CadProbe;
    if (!p || p.to !== to || !Array.isArray(p.refs) || !Array.isArray(p.boards) || now - (p.at || 0) > MAX_AGE_MS) return null;
    return p;
  } catch (e) { return null; }
}

/** Take the probe for this editor when it concerns one of `boards` (or any board), so it is used once. */
export function takeProbe(to: CadProbe["to"], boards: readonly string[]): CadProbe | null {
  const p = peekProbe(to);
  if (!p || (p.boards.length && boards.length && !p.boards.some((b) => boards.includes(b)))) return null;
  try { sessionStorage.removeItem(KEY(to)); } catch (e) { /* storage off */ }
  return p;
}

/** A reference as the Board feature names a part (`J1`, or `R?~1a2b3c4d` for references two footprints share). */
export const refOfPart = (part: string): string => part.replace(/~[0-9a-f]{8}$/i, "");

/**
 * The part a face, edge or vertex name of a Board feature's bodies is on, with the feature: names look like
 * `<f>:part:J1:top`, `<f>:hole:J3:2` (mechanical/board/README.md "Names"); an edge's name joins two faces'.
 */
export function partOfName(name: string): { feature: string; ref: string } | null {
  const m = /(?:^|[(|])([^:|()]+):(?:part|hole):([^:|()]+)/i.exec(name);
  return m ? { feature: m[1], ref: refOfPart(m[2]) } : null;
}
