// editor/field-guides.ts — smart guides for a dragged field text (a symbol's reference / value, a footprint's
// property texts), tools/smart-guides.ts.
//
// The texts being moved line up with the other field texts in view (their box edges and centres) and with the parts
// themselves (the schematic's symbol bodies, sheets and labels; the board's footprints, graphics and outline), as a
// part does when it is dragged.  Shift moves without them.  The guides are drawn by the editor's tool overlay: the
// schematic's sch state smartText, the board's PcbTools state smartDrag.
import { SmartGuides, mergeBox, type Box, type GuideTarget, type SmartGuideResult, type SmartGuideSettings } from "../tools/smart-guides";
import { E } from "./state";
import { isSch, pxPerMm, stage, worldMm } from "./view";

/** The board tools bundle (pcb-tools.js), loaded beside the editor. */
const PT = (): any => (window as unknown as { PcbTools?: unknown }).PcbTools;

type Pt = [number, number];
interface FieldRef { id: string; name: string }
interface FieldGuideState { key: string; guides: SmartGuides; moving: Box; result: SmartGuideResult | null }

const quadBox = (pts: readonly (readonly number[])[]): Box => {
  let b: Box | null = null; for (const p of pts) b = mergeBox(b, [p[0], p[1], p[0], p[1]]); return b || [0, 0, 0, 0];
};
/** The world box of one field's text, or null when it is not drawn. */
export function fieldTextBox(it: KItem, name: string): Box | null {
  const fb = KiCadCanvas.fieldBoxes(it, null).find((b) => b.name === name); return fb ? quadBox(fb.pts) : null;
}
function viewBox(): Box | null {
  try {
    const r = stage.getBoundingClientRect(); if (!r.width || !r.height) return null;
    const a = worldMm({ clientX: r.left, clientY: r.top }), b = worldMm({ clientX: r.right, clientY: r.bottom });
    return [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.max(a[0], b[0]), Math.max(a[1], b[1])];
  } catch { return null; }
}
const inView = (b: Box | null | undefined, v: Box | null) => !v || !b || !(b[2] < v[0] || b[0] > v[2] || b[3] < v[1] || b[1] > v[3]);

/** The guide settings of the editor in front (Preferences > Snapping > Smart Guides). */
function settings(): SmartGuideSettings | null {
  try {
    if (isSch()) { const sd = (CollabTools.sch as unknown as { _: { smartDrag: { schSmartGuideSettings(): SmartGuideSettings } } })._.smartDrag; return sd.schSmartGuideSettings(); }
    return PT().smartMove.pcbSmartGuideSettings() as SmartGuideSettings;
  } catch { return null; }
}
/** What the moving texts line up with: the other field texts and the parts, in view. */
function targets(doc: KDoc, moving: Set<string>, view: Box | null): GuideTarget[] {
  const out: GuideTarget[] = [];
  for (const it of doc.items.values()) {
    if (!it.geom || !inView(it.bbox, view)) continue;
    for (const fb of KiCadCanvas.fieldBoxes(it, null)) {
      if (moving.has(it.id + "|" + fb.name)) continue;
      const g = (fb as { geom?: { hidden?: boolean; text?: string } }).geom; if (g && (g.hidden || !g.text)) continue;
      out.push({ id: it.id + "|" + fb.name, box: quadBox(fb.pts) });
    }
  }
  try {
    if (isSch()) out.push(...(CollabTools.sch as unknown as { _: { smartDrag: { schGuideTargets(d: KDoc, m: Set<string>, v: Box | null): GuideTarget[] } } })._.smartDrag.schGuideTargets(doc, new Set(), view));
    else out.push(...(PT().smartMove.boardGuideTargets(doc, new Set(), view) as GuideTarget[]));
  } catch { /* the tools are not loaded */ }
  return out;
}

/**
 * One frame of a field drag: `raw` is the world offset under the cursor, `snapped` the editor's grid answer.
 * Returns the offset to apply (the guides' where they hold an axis) and keeps what they draw.
 */
export function fieldDragFrame(fd: { id: string; name: string; more?: unknown[]; smart?: FieldGuideState | null }, raw: Pt, snapped: Pt, shiftKey: boolean): Pt {
  const s = settings(), doc = E.kdoc as KDoc | null;
  if (fd.smart) fd.smart.result = null; publish(fd);
  if (!s || !s.enabled || shiftKey || !doc) return snapped;
  const view = viewBox(), key = view ? view.map((v) => v.toFixed(1)).join(",") : "all";
  if (!fd.smart || fd.smart.key !== key) {
    // the moving texts' box at offset zero: taken on the first frame, before the texts have moved
    let moving: Box | null = fd.smart ? fd.smart.moving : null;
    const refs: FieldRef[] = [{ id: fd.id, name: fd.name }, ...((fd.more || []) as FieldRef[])];
    if (!moving) for (const r of refs) { const it = doc.items.get(r.id); moving = mergeBox(moving, it ? fieldTextBox(it, r.name) : null); }
    if (!moving) return snapped;
    fd.smart = { key, guides: new SmartGuides(targets(doc, new Set(refs.map((r) => r.id + "|" + r.name)), view), s), moving, result: null };
  }
  const r = fd.smart.guides.solve({ box: fd.smart.moving }, { raw, fallback: snapped, threshold: s.thresholdPx / Math.max(1e-6, pxPerMm()) });
  if (r.snapped[0] || r.snapped[1] || r.candidates) fd.smart.result = r;
  publish(fd);
  return r.snapped[0] || r.snapped[1] ? [r.delta[0], r.delta[1]] : snapped;
}
/** Hands the guides to the overlay that draws them while the drag lasts. */
function publish(fd: { smart?: FieldGuideState | null }) {
  const result = fd.smart ? fd.smart.result : null, alive = () => !!E.fdrag;
  try {
    if (isSch()) (CollabTools.sch!.state as unknown as { smartText?: unknown }).smartText = { result, alive };
    else PT().state.smartDrag = { ids: "", idx: { key: "field" }, result, alive };
  } catch { /* the tools are not loaded */ }
}
