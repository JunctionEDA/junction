// library/block-layout.ts — ours: the board layout that belongs with a schematic selection, for "Save as Block" from
// the schematic.  A design block keeps its schematic and its board (KiCad's .kicad_block); KiCad saves each from its
// own editor.  Saving from the schematic here also takes, from the project's board, the footprints of the selected
// symbols (by reference) and the copper that is theirs alone: tracks, arcs, vias and zones on a net one of those
// footprints has, lying inside the footprints' area (plus a margin).  Long runs out of the area and copper of other
// parts are left out, so connections out of the block stay ratsnest when it is placed again.
// No DOM: the caller hands in the parsed board (KiCadCanvas.parseDoc) and turns the ids into text (clipboardText).
// Desktop twin: PCB_EDIT_FRAME::SaveBlockLayout in pcbnew/pcb_design_block_utils.cpp.

type Box = [number, number, number, number];
const COPPER_KINDS = new Set(["segment", "arc", "via", "zone"]);

/** The net an item or pad is on, as a key that matches within one board (a name, or "#<code>" in numbered boards). */
export function netKey(node: SNode): string {
  for (const c of node) {
    if (!Array.isArray(c) || c[0] !== "net") continue;
    if (typeof c[1] === "number") return c[1] > 0 ? "#" + c[1] : "";
    return String(c[1] ?? "");
  }
  return "";
}

const grow = (b: Box | null, o: Box): Box => (b ? [Math.min(b[0], o[0]), Math.min(b[1], o[1]), Math.max(b[2], o[2]), Math.max(b[3], o[3])] : [o[0], o[1], o[2], o[3]]);
const inside = (o: Box, b: Box): boolean => o[0] >= b[0] && o[1] >= b[1] && o[2] <= b[2] && o[3] <= b[3];

export interface BlockLayoutPick {
  /** the footprints of the references, then the copper that goes with them */
  ids: string[];
  footprints: number;
  copper: number;
  /** references with no footprint on the board */
  missing: string[];
  /** the middle of the footprints' area, the block's origin */
  center: [number, number];
}

/** The layout of these references on a board, or null when none of them is on it. */
export function pickBlockLayout(doc: { items: Map<string, KItem> }, refs: Iterable<string>, margin = 1.5): BlockLayoutPick | null {
  const want = new Set([...refs].filter((r) => r && !r.startsWith("#")));
  const fps: KItem[] = [];
  for (const it of doc.items.values()) if (it.kind === "footprint" && want.has(String(it.ref || ""))) fps.push(it);
  if (!fps.length) return null;
  let area: Box | null = null;
  const nets = new Set<string>();
  for (const fp of fps) {
    if (fp.bbox) area = grow(area, fp.bbox as Box);
    for (const c of fp.node) if (Array.isArray(c) && c[0] === "pad") { const k = netKey(c as SNode); if (k) nets.add(k); }
  }
  if (!area) return null;
  const box: Box = [area[0] - margin, area[1] - margin, area[2] + margin, area[3] + margin];
  const copper: string[] = [];
  for (const it of doc.items.values()) {
    if (!COPPER_KINDS.has(it.kind) || !it.bbox) continue;
    const k = netKey(it.node);
    if (k && nets.has(k) && inside(it.bbox as Box, box)) copper.push(it.id);
  }
  const found = new Set(fps.map((f) => String(f.ref || "")));
  return {
    ids: fps.map((f) => f.id).concat(copper), footprints: fps.length, copper: copper.length,
    missing: [...want].filter((r) => !found.has(r)).sort(), center: [(area[0] + area[2]) / 2, (area[1] + area[3]) / 2],
  };
}
