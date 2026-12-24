// press-gestures — two selection-tool gestures of the board canvas that are decided between the press and the
// release, kept apart from the DOM so they can be driven as the canvas drives them:
//  · the Footprint Editor's plain click on nothing while edit points are picked (PCB_POINT_EDITOR sees the click
//    first: pickHandleAt on nothing drops the picks and leaves the selection; a drag becomes an area pick, or the
//    selection box that then replaces the selection);
//  · a geometric-constraint badge click (PCB_SELECTION_TOOL::Main on IsClick( BUT_LEFT ): SelectConstraintAt, else
//    ClearConstraintSelection), judged on the release with no drag between.
import { isPastDragThreshold } from "../tools/drag-threshold";

type Pt2 = [number, number];
export interface PressEvent { clientX: number; clientY: number; timeStamp?: number; pointerId?: number; button?: number; shiftKey?: boolean; ctrlKey?: boolean; metaKey?: boolean; altKey?: boolean }
const moved = (a: { x: number; y: number; t?: number }, ev: PressEvent): boolean =>
  isPastDragThreshold(ev.clientX - a.x, ev.clientY - a.y, a.t === undefined || ev.timeStamp === undefined ? undefined : ev.timeStamp - a.t);

/** What the pick-drop press needs from the canvas. */
export interface PickDropHost {
  /** a board document in the Footprint Editor, the selection tool, a document drawn */
  applies(): boolean;
  /** the number of picked edit points (blockPicks) */
  picks(): number;
  /** block anchor editing's own answer to a click or a drag from `at` (blockGesture): true when it took it */
  gesture(kind: "click" | "drag", at: Pt2, ev: PressEvent): boolean;
  /** the press left the selection; a drag that becomes a selection box clears it then */
  clearSelection(): void;
}
export interface PickDropPress { at: Pt2; x: number; y: number; t?: number; asked: boolean; boxed: boolean }
/** The press on nothing (`modifier`: a selection modifier is held): a pending pick drop (the selection is not touched), or null. */
export function pickDropPress(h: PickDropHost, at: Pt2, ev: PressEvent, modifier: boolean): PickDropPress | null {
  if (modifier || !h.applies() || h.picks() <= 0) return null;
  return { at, x: ev.clientX, y: ev.clientY, asked: false, boxed: false };
}
/** A move: once past the drag threshold, an area pick (block anchor editing took it: "area") or the selection box ("box"). */
export function pickDropMove(h: PickDropHost, p: PickDropPress, ev: PressEvent): "pending" | "area" | "box" {
  if (p.asked) return p.boxed ? "box" : "area";
  if (!moved(p, ev)) return "pending";
  p.asked = true;
  if (h.gesture("drag", p.at, ev)) return "area";
  p.boxed = true; h.clearSelection(); return "box";
}
/** The release: a click (no drag between) drops the picks and keeps the selection; true when it was that click. */
export function pickDropRelease(h: PickDropHost, p: PickDropPress, ev: PressEvent): boolean {
  if (p.asked || moved(p, ev)) return false;
  h.gesture("click", p.at, ev); return true;
}

/** What the badge click needs: the constraint tools (CONSTRAINT_EDIT_TOOL) and the canvas around them. */
export interface BadgeHost {
  /** a board in the selection tool */
  applies(): boolean;
  selectConstraintAt(at: Pt2): boolean;
  clearConstraintSelection(): boolean;
  /** a badge was selected: the board selection is cleared and the panels follow */
  selected(): void;
  repaint(): void;
}
export interface BadgePress { id: number; x: number; y: number; t?: number; at: Pt2 }
/** IsClick / IsDrag for the badge: the press only notes where it was. */
export class BadgeClick {
  private press: BadgePress | null = null;
  constructor(private host: BadgeHost) {}
  pending(): BadgePress | null { return this.press; }
  down(at: Pt2, ev: PressEvent): void {
    this.press = null;
    if ((ev.button ?? 0) !== 0 || !this.host.applies()) return;
    this.press = { id: ev.pointerId ?? 0, x: ev.clientX, y: ev.clientY, t: ev.timeStamp, at };
  }
  /** IsDrag: a drag from the badge is no badge click */
  move(ev: PressEvent): void { const p = this.press; if (p && (ev.pointerId ?? 0) === p.id && moved(p, ev)) this.press = null; }
  cancel(): void { this.press = null; }
  /**
   * The release (IsClick): the badge under it is selected, else the badge selection goes.  Any modifier: the IsClick
   * branch of PCB_SELECTION_TOOL::Main runs SelectConstraintAt before it looks at a modifier.
   */
  up(ev: PressEvent): "selected" | "cleared" | "none" {
    const p = this.press; this.press = null;
    if (!p || (ev.pointerId ?? 0) !== p.id || (ev.button ?? 0) !== 0 || !this.host.applies() || moved(p, ev)) return "none";
    if (this.host.selectConstraintAt(p.at)) { this.host.selected(); return "selected"; }
    if (this.host.clearConstraintSelection()) this.host.repaint();
    return "cleared";
  }
}
