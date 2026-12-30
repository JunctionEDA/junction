// draw.ts — the engine behind every sketch tool that draws a shape by clicking points: line, rectangles,
// circle, arcs, slot, point.  A tool file under tools/ names a `ShapeSpec` (sketch/shapes.ts); this supplies
// what they all share:
//   • snapping with inference (sketch/infer.ts) and the hints that show what a click will tie together;
//   • the rubber band;
//   • numeric input (sketch/hud.ts): the measures of the shape being drawn are shown at the pointer, and typing a
//     number sets the first of them (Tab moves to the next, Enter draws the shape).  A typed measure becomes a
//     driving dimension, as it would had it been added afterwards, whichever click it was typed for;
//   • clicks that pick a curve of the sketch instead of placing a point (a circle that touches two lines);
//   • one undo step per shape, and chaining (a line starts where the last one ended);
//   • a sketch that changes under a half-drawn shape: what the shape was tied to is looked up again.
//
// It replaces the two-point engine in sketch/drawing.ts, which knew nothing of constraints.
import type { Vec2 } from "../core/geometry";
import type { PartStudio } from "../ui/studio";
import { sketchEditor, type SketchEditor } from "./editor";
import type { SketchData, SketchEntity } from "./format";
import { Measures, type Field, type Texts, type Typed } from "./hud";
import { gridStep, nearestOn, snap, type Snap, type SnapContext } from "./infer";
import type { Draft } from "./model";
import { placeTexts } from "./place";
import { dist, isDimension, mid, pointAt, resolveEntity } from "./refs";

export type { Field, Texts, Typed } from "./hud";

export interface ShapeSpec {
  /** the tool's id */
  id: string;
  /** how many clicks make one shape */
  clicks: number;
  /** what to do next, given how many points are down */
  hint(n: number): string;
  /** press, drag, release draws a two-click shape in one stroke */
  drag?: boolean;
  /** how the next point snaps (the start of the stroke, the line it continues from, …) */
  context?(pts: Snap[], data: SketchData, chain: string | null): Partial<SnapContext>;
  /**
   * The click that comes after `n` picks a curve instead of placing a point: which entities it may pick.  Its Snap has
   * the curve in `on` and the place on it in `p`; the curve is lit under the pointer and stays lit once picked.
   */
  picks?(n: number): ((e: SketchEntity) => boolean) | null;
  /** Whether a click may be the next point; a string is why not.  `typed`: what was typed for this click. */
  accept?(pts: Snap[], next: Snap, data: SketchData, typed: Typed): true | string;
  /** the measures to show, with the pointer at `cursor` */
  fields?(pts: Snap[], cursor: Vec2, data: SketchData): Field[];
  /** where the pointer has to be for the typed measures to hold (the Snap that is placed has where it was in `asked`) */
  constrain?(pts: Snap[], cursor: Vec2, typed: Typed, data: SketchData): Vec2;
  /**
   * A click that lands on nothing, moved a little so that the measure it sets is a round number (a width across, an
   * angle, a radius): free points go to a grid, and off the level that gives no round widths.  `p` is where the
   * pointer is, `step` a tidy length at this zoom.  Null: the grid will do.
   */
  tidy?(pts: Snap[], p: Vec2, step: number, data: SketchData): Vec2 | null;
  /** the rubber band: polylines in sketch coordinates */
  preview(pts: Snap[], cursor: Snap, data: SketchData, typed?: Typed): Vec2[][];
  /** places to mark in what `preview` drew last (where a circle touches), besides the points that are down */
  dots?(): Vec2[];
  /**
   * Add the shape to the draft.  False: the points make nothing.  `next` starts the following shape (a chain).
   * `typed` has the values typed for any of the clicks, `texts` what was typed for those that were more than a number.
   */
  build(draft: Draft, pts: Snap[], typed: Typed, chain: string | null, texts?: Texts): { next?: Snap[]; chain?: string } | false;
  /** the tool was reset (a shape was finished or abandoned) */
  reset?(): void;
  /**
   * A shape of any number of clicks (a spline): `clicks` is the most it takes, Enter builds it from `min` or more,
   * and `done` says when a click finishes it at once (a click back on its first point).
   */
  min?: number;
  done?(pts: Snap[]): boolean;
  /** A key of the tool's own (an option it toggles); true when taken.  The hint is shown again. */
  key?(ev: KeyboardEvent, pts: Snap[]): boolean;
}

/**
 * A point of a half-drawn shape, in the sketch as it is now: where its point went when somebody else moved it, and
 * without its tie when what it was tied to is gone (it stays where it was clicked).
 */
function current(s: Snap, data: SketchData): Snap {
  if (s.point) { const p = pointAt(data, s.point); return p ? { ...s, p } : { ...s, point: undefined }; }
  if (s.midpoint) { const l = resolveEntity(data, s.midpoint); return l && l.kind === "line" ? { ...s, p: mid(l.a, l.b) } : { ...s, midpoint: undefined }; }
  return s.on && !data.entities[s.on] ? { ...s, on: undefined } : s;
}

/**
 * What a click tied the new shape to can say what the sketch says already: a circle that touches both sides of a
 * slot, drawn about a point that is held midway between them.  A constraint that adds nothing is left out, and a
 * typed measure that adds nothing is kept as a reference dimension, as the Dimension tool does.
 */
function dropSpare(ed: SketchEditor, d: Draft, before: SketchData): void {
  const mine = Object.keys(d.data.constraints).filter((id) => !(id in before.constraints));
  if (!mine.some((id) => d.data.constraints[id].refs.some((r) => r.entity in before.entities))) return;
  const base = ed.getState().redundant.length;
  let now = ed.check(d.data);
  for (const id of mine.reverse()) {
    if (!now || !now.ok || now.redundant.length <= base) return;
    const c = d.data.constraints[id];
    if (isDimension(c)) d.data.constraints[id] = { ...c, driving: false }; else d.unconstrain(id);
    const without = ed.check(d.data);
    if (without && without.ok && without.dof === now.dof && without.redundant.length < now.redundant.length) now = without;
    else d.data.constraints[id] = c;
  }
}

export function startDrawTool(studio: PartStudio, spec: ShapeSpec): void {
  const ed = sketchEditor(studio);
  if (!ed.getState().open) return;
  ed.select([]);
  let pts: Snap[] = [];
  // the measures of the click that comes next, and what was typed for the clicks before it
  const now = new Measures(ed);
  let held: Typed = {}, heldTexts: Texts = {};
  let chain: string | null = null;
  let pressed: { x: number; y: number; fresh: boolean } | null = null;
  let cursor: Snap | null = null;
  let seen = ed.getState().data;

  /** The curves picked so far stay lit. */
  const light = () => { if (!spec.picks) return; ed.setHover(null); ed.select(pts.filter((s, i) => spec.picks!(i) && s.on).map((s) => s.on!)); };
  const reset = (next: Snap[] = [], nextChain: string | null = null) => { pts = next; chain = nextChain; now.clear(); held = {}; heldTexts = {}; spec.reset?.(); light(); ed.setHint(spec.hint(pts.length)); };

  /** The sketch may have changed since the last event (somebody else, an undo): see to what the points down were tied to. */
  const catchUp = () => {
    const data = ed.getState().data; if (data === seen) return;
    seen = data;
    // a picked curve that is gone has to be picked again, and so has what came after it
    const lost = pts.findIndex((s, i) => !!spec.picks?.(i) && !(s.on && data.entities[s.on]));
    if (lost >= 0) { pts = pts.slice(0, lost); now.clear(); }
    pts = pts.map((s, i) => (spec.picks?.(i) ? s : current(s, data)));
    light(); ed.setHint(spec.hint(pts.length));
  };

  const at = (ev: { clientX: number; clientY: number }): Snap | null => {
    const raw = ed.planePoint(ev); if (!raw) return null;
    catchUp();
    const data = ed.getState().data, pick = spec.picks?.(pts.length);
    if (pick) {
      const t = ed.hit(ev, { boxes: false, points: false, skip: new Set(Object.keys(data.entities).filter((id) => !pick(data.entities[id]))) });
      const r = t && resolveEntity(data, t.id), q = r && nearestOn(r, raw);
      return { p: q ? q.p : raw, on: q ? t!.id : undefined, hints: [], guides: [] };
    }
    let s = snap(raw, { data, px: ed.px, ...(spec.context ? spec.context(pts, data, chain) : {}) });
    if (pts.length && spec.tidy && !Object.keys(now.typed).length && !s.hints.length) { const p = spec.tidy(pts, raw, gridStep(ed.px), data); if (p) s = { ...s, p }; }
    if (pts.length && spec.constrain && Object.keys(now.typed).length) {
      const p = spec.constrain(pts, s.p, now.typed, data);
      // a typed measure moves the point off whatever it snapped onto; the direction it took is kept
      if (dist(p, s.p) > 1e-9) s = { p, asked: s.p, hints: s.hints.filter((h) => h.kind === "horizontal" || h.kind === "vertical" || h.kind === "perpendicular"), guides: [], horizontal: s.horizontal, vertical: s.vertical, perpendicularTo: s.perpendicularTo };
    }
    return s;
  };

  const fields = (): Field[] => (pts.length && spec.fields && cursor ? spec.fields(pts, cursor.p, ed.getState().data) : []);
  const show = (ev: { clientX: number; clientY: number } | null) => {
    if (!cursor) { ed.setPreview(null); now.show(null, []); return; }
    const data = ed.getState().data, picking = !!spec.picks?.(pts.length);
    const lines = pts.length ? spec.preview(pts, cursor, data, now.typed) : [];
    ed.setPreview({ lines, points: [...(picking ? [] : [cursor.p]), ...pts.filter((_, i) => !spec.picks?.(i)).map((p) => p.p), ...(pts.length && spec.dots ? spec.dots() : [])], hints: cursor.hints, guides: cursor.guides });
    if (spec.picks) ed.setHover((picking && cursor.on) || null);
    ed.setHint(spec.hint(pts.length));
    now.show(ev, fields());
  };

  const place = (s: Snap): boolean => {
    const ok = spec.accept ? spec.accept(pts, s, ed.getState().data, now.typed) : true;
    if (ok !== true) { studio.host.toast(ok, 3500); return false; }
    pts = [...pts, s];
    if (pts.length < spec.clicks && !spec.done?.(pts)) { held = { ...held, ...now.typed }; heldTexts = { ...heldTexts, ...now.texts }; now.clear(); light(); ed.setHint(spec.hint(pts.length)); return true; }
    return finish();
  };
  /** Build the shape from the points down. */
  const finish = (): boolean => {
    let made: { next?: Snap[]; chain?: string } | false = false;
    const done = ed.edit((d) => {
      const before = ed.getState().data;
      made = spec.build(d, pts, { ...held, ...now.typed }, chain, { ...heldTexts, ...now.texts });
      if (!made) return false;
      dropSpare(ed, d, before);
      placeTexts(d.data, before, ed.px);
      return undefined;
    });
    const m = made as { next?: Snap[]; chain?: string } | false;
    if (done && m) reset(m.next || [], m.chain || null);
    else pts = pts.slice(0, -1);   // the click made nothing (a zero-length line): wait for another
    return done;
  };

  ed.useTool(spec.id, {
    down(ev) {
      pressed = { x: ev.clientX, y: ev.clientY, fresh: pts.length === 0 };
      if (!now.take(fields())) return;
      const s = at(ev); if (!s) return;
      cursor = s;
      place(s);
      cursor = at(ev);
      show(ev);
    },
    move(ev) { cursor = at(ev); show(ev); },
    up(ev) {
      const p = pressed; pressed = null;
      if (spec.drag && p && p.fresh && pts.length === 1 && Math.hypot(ev.clientX - p.x, ev.clientY - p.y) > 6) { const s = at(ev); if (s) { place(s); cursor = at(ev); show(ev); } }
    },
    key(ev) {
      if (ev.ctrlKey || ev.metaKey || ev.altKey) return false;
      catchUp();
      const last = ed.lastPointer;
      const refresh = () => { if (last) cursor = at(last); show(last); };
      if (ev.key === "Escape") {
        if (now.any) { now.clear(); refresh(); return true; }
        if (pts.length) { reset(); refresh(); return true; }
        return false;   // the editor puts the tool down
      }
      if (ev.key === "Enter") {
        if (!pts.length) return false;
        if (spec.min && pts.length >= spec.min && !now.typing) { finish(); refresh(); return true; }
        if (!now.take(fields())) return true;
        if (Object.keys(now.typed).length && last) { const s = at(last); if (s) { cursor = s; place(s); } refresh(); return true; }
        reset(); refresh();   // Enter with nothing typed ends a chain
        return true;
      }
      if (!now.typing && spec.key && spec.key(ev, pts)) { ed.setHint(spec.hint(pts.length)); refresh(); return true; }
      if (now.key(ev, fields())) { refresh(); return true; }
      if (ev.key !== "Backspace" && ev.key !== "Delete") return false;
      // Backspace takes back the curve picked last; neither key deletes what is lit because it was picked
      if (spec.picks && ev.key === "Backspace" && pts.length) { pts = pts.slice(0, -1); light(); refresh(); }
      return pts.length > 0 || !!spec.picks;
    },
    stop() { now.remove(); ed.setPreview(null); if (spec.picks) ed.setHover(null); },
  }, spec.hint(0));
}

