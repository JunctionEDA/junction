// chamfer.ts — the pointer side of the three chamfer tools: cut a corner of the sketch with a straight line.  They
// differ in what holds the cut: one distance both ways, a distance each way, or a distance and the angle of the cut.
// The geometry is `chamfer` in sketch/ops.ts.
//
// The corner under the pointer is shown as it will be cut, with its dimensions, so a click makes what is on screen.
// The numbers stand at the pointer (sketch/hud.ts), can be typed at any time and stay from one corner to the next.
// The first number belongs to the side the pointer is on; X gives it to the other side.  A corner can also be named by
// its two sides, one click each: the first one clicked gets the first number.
import type { Vec2 } from "../core/geometry";
import type { PartStudio } from "../ui/studio";
import { sketchEditor } from "./editor";
import type { SketchConstraint, SketchData } from "./format";
import { Measures, kept, type Field, type Kept } from "./hud";
import { Draft } from "./model";
import { apply, applyEach } from "./modify";
import { chamfer, cornerSides } from "./ops";
import { placeTexts } from "./place";
import { dist, mid, pointAt } from "./refs";

export type ChamferForm = "equal" | "distances" | "angle";

/** The numbers of each form, kept from one corner to the next. */
const NUMBERS: { [form in ChamferForm]: { key: string; label: string; unit: "mm" | "deg"; kept: Kept }[] } = {
  equal: [{ key: "distance", label: "D", unit: "mm", kept: { value: 2 } }],
  distances: [{ key: "distance", label: "D1", unit: "mm", kept: { value: 4 } }, { key: "distance2", label: "D2", unit: "mm", kept: { value: 2 } }],
  angle: [{ key: "distance", label: "D", unit: "mm", kept: { value: 3 } }, { key: "angle", label: "∠", unit: "deg", kept: { value: 30 } }],
};
const HINT: { [form in ChamferForm]: string } = {
  equal: "Click a corner to cut it straight. Type a number to change the distance.",
  distances: "Click a corner. D1 goes along the side you point at: X swaps the sides, Tab goes to the other number.",
  angle: "Click a corner. D goes along the side you point at, and the angle starts from it: X swaps the sides, Tab goes to the angle.",
};
/** How near a corner the pointer has to be on one of its sides to mean that corner, in pixels. */
const NEAR = 48;

/** A corner to cut, and the side its first number goes along (null: the one drawn first). */
interface Mark { corner: string; along: string | null }

export function runChamfer(studio: PartStudio, toolId: string, form: ChamferForm = "equal"): void {
  const ed = sketchEditor(studio);
  if (!ed.getState().open) return;
  const numbers = NUMBERS[form], now = new Measures(ed);
  const fields = (): Field[] => numbers.map((n) => ({ key: n.key, label: n.label, unit: n.unit, value: kept(ed, n.kept, n.unit === "deg").value }));

  const cut = (d: Draft, m: Mark): string | null => {
    const v = Object.fromEntries(numbers.map((n) => [n.key, kept(ed, n.kept, n.unit === "deg")])), texts: { [key: string]: string } = {};
    for (const [key, k] of Object.entries(v)) if (k.text) texts[key] = k.text;
    if (form === "equal" && texts.distance) texts.distance2 = texts.distance;
    const before = { ...d.data, entities: { ...d.data.entities }, constraints: { ...d.data.constraints } };
    const why = chamfer(d, m.corner, v.distance.value, (v.distance2 || v.distance).value, { along: along(d.data, m), ...(form === "angle" ? { angle: v.angle.value } : {}), texts });
    // the distances back from the corner stand beside its sides on the outside: there is nothing there, and each is seen to belong to its side
    if (!why) placeTexts(d.data, before, ed.px, (c) => outward(d.data, before, m.corner, c));
    return why;
  };
  /** The side the first number goes along.  An angle can only be measured from a straight side, whichever is pointed at. */
  const along = (data: SketchData, m: Mark): string | undefined => {
    const sides = cornerSides(data, m.corner); if (!sides) return undefined;
    const i = m.along === sides[1] ? 1 : 0;
    return form === "angle" && data.entities[sides[i]].type === "arc" && data.entities[sides[1 - i]].type === "line" ? sides[1 - i] : sides[i];
  };

  // ---- corners that were selected before the tool was taken are cut at once: points, or the two sides of one
  {
    const { data, selection } = ed.getState(), curves = selection.filter((id) => data.entities[id] && data.entities[id].type !== "point");
    const pre: Mark[] = selection.filter((id) => data.entities[id]?.type === "point").map((corner) => ({ corner, along: null }));
    if (!pre.length && curves.length === 2) { const c = shared(data, curves[0], curves[1]); if (c) pre.push({ corner: c, along: curves[0] }); }
    ed.select([]);
    applyEach(ed, pre, cut);
  }

  let mark: Mark | null = null;            // the corner the pointer means
  let side: string | null = null;          // the side of it that was pointed at last
  let first: string | null = null;         // a side that was clicked, waiting for the other one
  let shown: { of: string; data: SketchData; draft: SketchData | null; line: string | null; inner: Vec2 | null; why: string | null } | null = null;

  /** What the pointer means: a corner, or only a curve (its corners are too far away). */
  const under = (ev: { clientX: number; clientY: number }): { corner?: string; side?: string; other?: string } => {
    ed.showDraft(null);                    // it is looked for in the sketch as it is, not as it would be cut
    const data = ed.getState().data;
    if (first && !data.entities[first]) { first = null; ed.select([]); }
    const t = ed.hit(ev, { boxes: false }); if (!t) return {};
    if (t.kind === "point") return { corner: t.id, ...(first && cornerSides(data, t.id)?.includes(first) ? { side: first } : {}) };
    const near = cornersOf(data, t.id).map((p) => ({ p, d: dist(pointAt(data, p)!, t.p) })).sort((a, b) => a.d - b.d);
    if (first && first !== t.id) { const c = near.find((n) => cornerSides(data, n.p)!.includes(first!)); if (c) return { corner: c.p, side: first }; }
    // on a side as far as it would be cut back, or a little way along it when that is short on screen
    const reach = Math.max(NEAR * ed.px, 1.2 * Math.max(...numbers.filter((n) => n.unit === "mm").map((n) => n.kept.value)));
    return near[0] && near[0].d <= reach ? { corner: near[0].p, side: t.id } : near[0] ? { other: t.id } : {};
  };

  const refresh = (ev: { clientX: number; clientY: number } | null): { corner?: string; other?: string } => {
    const u = ev ? under(ev) : {}, data = ed.getState().data;
    if (!u.corner) { mark = null; side = null; }
    else if (!mark || mark.corner !== u.corner) { side = u.side || null; mark = { corner: u.corner, along: side }; }
    else if (u.side && u.side !== side) { side = u.side; mark = { ...mark, along: side }; }   // pointing at a side says which, whatever X said before
    let why: string | null = null;
    if (mark && cornerSides(data, mark.corner)) {
      const of = JSON.stringify([mark, fields().map((f) => f.value)]);
      if (!shown || shown.of !== of || shown.data !== data) {
        const d = new Draft(data), no = cut(d, mark);
        shown = { of, data, draft: no ? null : d.data, line: cutLine(d.data, data, mark.corner), inner: cutMiddle(d.data, data, mark.corner), why: no };
      }
      why = shown.why;
      ed.showDraft(shown.draft);
      ed.setHover(shown.draft ? shown.line : mark.corner);
    } else { shown = null; ed.setHover(u.other || null); }
    ed.setHint(why || (first ? "Click the other side of that corner. Esc lets go of the first one." : HINT[form]));
    // the panel at the pointer goes to the inside of the corner, clear of the numbers on the outside
    const p = mark && shown?.inner && ed.screenOf(pointAt(data, mark.corner)!), m = p && ed.screenOf(shown!.inner!);
    now.show(ev, fields(), p && m ? { x: m.x - p.x, y: m.y - p.y } : undefined);
    return u;
  };

  /** Take what is being typed; false when it is no value, which has been said. */
  const take = (): boolean => {
    if (!now.take(fields())) return false;
    for (const n of numbers) {
      const v = now.typed[n.key]; if (v === undefined) continue;
      if (n.unit === "deg" && !(v > 0 && v < 180)) { studio.host.toast("The angle of a chamfer is between 0 and 180 degrees.", 3000); continue; }
      n.kept.value = v; n.kept.text = now.texts[n.key];
    }
    now.typed = {}; now.texts = {};
    return true;
  };

  ed.useTool(toolId, {
    move(ev) { refresh(ev); },
    down(ev) {
      if (!take()) return;
      now.clear();                         // what is typed next is the first number again
      const u = refresh(ev);
      if (mark) {
        const m = mark;
        ed.showDraft(null); shown = null;
        if (apply(ed, (d) => cut(d, m))) { mark = null; side = null; if (first) { first = null; ed.select([]); } }
      } else if (u.other) { first = u.other === first ? null : u.other; ed.select(first ? [first] : []); }
      refresh(ev);
    },
    key(ev) {
      if (ev.ctrlKey || ev.metaKey || ev.altKey) return false;
      const last = ed.lastPointer;
      if (ev.key === "Escape") {
        if (now.typing) now.drop(); else if (first) { first = null; ed.select([]); } else return false;   // the editor puts the tool down
        refresh(last); return true;
      }
      if (ev.key === "Enter") { if (!now.typing) return false; if (take()) now.clear(); refresh(last); return true; }
      if (form !== "equal" && !now.typing && ev.key.toLowerCase() === "x") {
        const sides = mark && cornerSides(ed.getState().data, mark.corner);
        if (mark && sides) { mark = { ...mark, along: mark.along === sides[1] ? sides[0] : sides[1] }; refresh(last); }
        return true;
      }
      if (now.key(ev, fields())) {
        if (!now.typing) take();           // Tab: what was typed holds from here on
        refresh(last);
        return true;
      }
      if (ev.key !== "Backspace" && ev.key !== "Delete") return false;
      // Backspace lets go of the side that was clicked; neither key deletes it, though it is lit
      if (first && ev.key === "Backspace") { first = null; ed.select([]); refresh(last); }
      return true;
    },
    stop() { now.remove(); ed.showDraft(null); ed.setHover(null); },
  }, HINT[form]);
}

/** The line that a chamfer added across a corner. */
const cutLine = (data: SketchData, before: SketchData, corner: string): string | null => Object.keys(data.entities).find((id) => { const e = data.entities[id]; return !(id in before.entities) && e.type === "line" && e.a !== corner && e.b !== corner; }) || null;
/** The middle of that line. */
function cutMiddle(data: SketchData, before: SketchData, corner: string): Vec2 | null {
  const id = cutLine(data, before, corner), e = id && data.entities[id]; if (!e || e.type !== "line") return null;
  const a = pointAt(data, e.a), b = pointAt(data, e.b); return a && b && mid(a, b);
}
/** For a distance back from the corner, the way square to its side that leads away from the cut. */
function outward(data: SketchData, before: SketchData, corner: string, c: SketchConstraint): Vec2 | null {
  const p = pointAt(data, corner), q = c.type === "distance" && c.refs[0].entity === corner && pointAt(data, c.refs[1]?.entity), m = cutMiddle(data, before, corner); if (!p || !q || !m) return null;
  const l = dist(p, q) || 1, n: Vec2 = [-(q[1] - p[1]) / l, (q[0] - p[0]) / l];
  return (m[0] - p[0]) * n[0] + (m[1] - p[1]) * n[1] > 0 ? [-n[0], -n[1]] : n;
}

/** The corners a line or an arc makes with another one, at its ends. */
function cornersOf(data: SketchData, id: string): string[] {
  const e = data.entities[id], ends = e?.type === "line" ? [e.a, e.b] : e?.type === "arc" ? [e.start, e.end] : [];
  return ends.filter((p) => cornerSides(data, p)?.includes(id));
}
/** The corner two curves make. */
const shared = (data: SketchData, a: string, b: string): string | undefined => cornersOf(data, a).find((p) => cornerSides(data, p)!.includes(b));
