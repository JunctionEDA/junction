// session.ts — Move board part: one part of a board, put somewhere else from the model.
//
// A session is what the dialog (MovePane.tsx), the arrows over the part (Handles.tsx), the pointer (pointer.ts) and
// the keys all talk to.  It holds the part, where it stands (`from`), where it is to go (`to`), the point of it that
// is being placed (`spot`) and what of the model it is lined up with (`held`); it shows the part there in the view
// while nothing has changed yet, says what would be wrong with it there, and on `accept` makes ONE change to the
// board, which everybody who has the board open sees like any other edit of it.
//
// It knows no editor: `MoveHost` is the part studio's side (boardmove/studio.ts) or the assembly's
// (assembly/tools/move-board-part.ts).
//
// What stays true whatever happens meanwhile:
//   • nothing is written before `accept`; `close` leaves the board as it was;
//   • somebody else may move the part while the dialog is open: `from` follows, and so does `to` until the person
//     has chosen a place;  a part that is deleted, or a board that is no longer shown, ends the session with a word;
//   • undo puts the part back only while it is still where this put it (`MoveStep`).
import type { OutsideStep } from "../../../shared/itemdoc/sync";
import type { Viewport3D } from "../../../shared/viewport3d/viewport3d";
import type { BoardItem, Pt } from "../../pcb/exports/board-geometry";
import {
  boardToolsReady, copyOfPart, flippedSpot, footprintsOf, isPart, isPartAs, loadBoardTools, lockText, moveNotes, movedItem, movePart, onBoard, partLock, partName, placeOf,
  restorePart, samePlace, tracksOn, turn180, type MoveNotes, type PartLock, type PartPlace, type PartSide,
} from "../../pcb/exports/board-move";
import { lengthFactor, type Units } from "../document/units";
import { snapStep } from "../ui/drag-snap";
import type { MovableBoard } from "./board";
import { aimMode, aimOf, aimed, isSquareTo, spotAt, squareTo, turnedOver, turnedTo, type Aim, type Aimed, type AimMode, type BoardPose } from "./place";
import { spotsOf, type SpotChoice } from "./spots";

export interface MoveHost {
  readonly viewport: Viewport3D;
  /** the boards the model shows now */
  boards(): MovableBoard[];
  /** told when one of them arrived, was edited, was put somewhere else or went */
  subscribe(fn: () => void): () => void;
  /** Start (or stop) giving clicks on the model to the session: it answers each with `take` or a word to the person. */
  listen(on: boolean): void;
  /** Is something of the model that is not this board in front of it there (a closed lid)? */
  hides(ev: { clientX: number; clientY: number }, distance: number, board: MovableBoard): boolean;
  /** the units lengths and angles are shown and typed in */
  units(): Units;
  /** Put a step into the document's undo history. */
  record(step: OutsideStep): void;
  toast(text: string, ms?: number): void;
  /** the session ended (OK, Cancel, or because its part went) */
  closed(): void;
}

/** What of the model the part is lined up with. */
export interface Held { /** "Round face of Lid" */ label: string; geometry: Aimed; mode: AimMode; /** the host's own pick, for its marks */ pick: unknown }

export interface MoveState {
  board: string | null; part: string | null;
  name: string;
  from: PartPlace | null; to: PartPlace | null;
  spot: string;
  /** what a click in the model chooses next */
  arm: "part" | "target" | null;
  held: Held | null;
  /** the lock on the part is known and it is moved all the same */
  anyway: boolean;
  lock: PartLock | null;
  /** track ends and vias on its pads: they stay where they are */
  tracks: number;
  /** what would be wrong with it at `to`; null while it stands where it stood or this is not known yet */
  notes: MoveNotes | null;
  /** the part under the pointer while one is being chosen */
  over: { board: string; part: string } | null;
  /** being dragged: the numbers are shown at the pointer */
  dragging: "part" | "x" | "y" | "turn" | null;
  tools: "loading" | "ready" | "failed";
}
const NOBODY: MoveState = { board: null, part: null, name: "", from: null, to: null, spot: "middle", arm: "part", held: null, anyway: false, lock: null, tracks: 0, notes: null, over: null, dragging: null, tools: "loading" };

const NOTES_AFTER_MS = 60;
const near = (a: Pt, b: Pt): boolean => Math.abs(a[0] - b[0]) < 1e-6 && Math.abs(a[1] - b[1]) < 1e-6;

export class MoveSession {
  private state: MoveState = NOBODY;
  private readonly listeners = new Set<() => void>();
  private readonly stop: () => void;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private rev = -1;
  private ended = false;

  constructor(readonly host: MoveHost, start: { board?: string | null; part?: string | null } = {}) {
    this.state = { ...NOBODY, tools: boardToolsReady() ? "ready" : "loading" };
    this.stop = host.subscribe(() => this.follow());
    if (this.state.tools === "loading") {
      loadBoardTools().then(() => { if (!this.ended) { this.set({ tools: "ready" }); this.learn(); this.show(); this.noteSoon(); } }, () => { if (!this.ended) this.set({ tools: "failed" }); });
    }
    if (start.board && start.part) this.choose(start.board, start.part);
  }

  getState = (): MoveState => this.state;
  subscribe = (fn: () => void): (() => void) => { this.listeners.add(fn); return () => { this.listeners.delete(fn); }; };
  private set(patch: Partial<MoveState>): void { this.state = { ...this.state, ...patch }; for (const fn of Array.from(this.listeners)) fn(); }

  // ---------------------------------------------------------------- what is there
  /** The step a dragged length goes by at this zoom, mm: 1, 2 or 5 of a round size in the units shown (ui/drag-snap.ts). */
  step(): number { const u = this.host.units(), f = lengthFactor(u.length); return snapStep(this.host.viewport.pixelSize() / f, u.places) * f; }
  board(): MovableBoard | null { const k = this.state.board; return k ? this.host.boards().find((b) => b.key === k) || null : null; }
  pose(): BoardPose | null { return this.board()?.pose() || null; }
  /** The footprint being moved, as the board has it now. */
  item(): BoardItem | null { const i = this.state.part ? this.board()?.reader()?.doc.items.get(this.state.part) : null; return isPart(i) ? i : null; }
  /** Every part of the boards shown, for the list: by board, in the order of their references. */
  parts(): { board: string; boardName: string; part: string; name: string; value: string }[] {
    const out: { board: string; boardName: string; part: string; name: string; value: string }[] = [];
    for (const b of this.host.boards()) {
      const doc = b.reader()?.doc; if (!doc) continue;
      const mine: typeof out = [];
      for (const [id, i] of doc.items) if (i.kind === "footprint") mine.push({ board: b.key, boardName: b.name, part: id, name: partName(i), value: i.ref ? i.value || "" : "" });
      mine.sort((x, y) => x.name.localeCompare(y.name, "en", { numeric: true }));
      out.push(...mine);
    }
    return out;
  }
  /** The points of the part it can be placed by. */
  spots(): SpotChoice[] { const i = this.item(); return i ? spotsOf(i) : []; }
  /** The chosen point, in the frame of the footprint as it stands at `to`. */
  spot(): Pt {
    const { spot, from, to } = this.state, s = this.spots().find((x) => x.value === spot)?.at || [0, 0];
    return from && to && from.side !== to.side ? flippedSpot(s) : [s[0], s[1]];
  }
  /** Where that point is on the board: what the X and Y fields show. */
  at(): Pt | null { const { to } = this.state; return to ? onBoard(to, this.spot()) : null; }
  /** Where it was. */
  was(): Pt | null { const { from, spot } = this.state, s = this.spots().find((x) => x.value === spot)?.at || [0, 0]; return from ? onBoard(from, s) : null; }
  aim(): Aim | null { const { held, to } = this.state, pose = this.pose(); return held && to && pose ? aimOf(pose, to.side, held.geometry) : null; }
  /** Does it stand (or would it) somewhere else? */
  get moved(): boolean { const { from, to } = this.state; return !!from && !!to && !samePlace(from, to); }
  /** Why OK cannot be pressed; "" when it can. */
  why(): string {
    const s = this.state, b = this.board();
    if (!s.part || !b) return "Choose a part of the board first";
    const no = b.readOnly(); if (no) return no;
    if (s.tools === "failed") return "The board tools could not be loaded. Reload the page and try again.";
    if (s.tools === "loading") return "The board tools are still loading";
    if (s.lock && !s.anyway) { const i = this.item(); return i ? lockText(i, s.lock) : ""; }
    if (!this.moved) return "The part is where it was: drag it, or click what it should line up with";
    return "";
  }

  // ---------------------------------------------------------------- choosing
  /** Take a part of a board.  False when there is no such part. */
  choose(board: string, part: string): boolean {
    const b = this.host.boards().find((x) => x.key === board), i = b?.reader()?.doc.items.get(part);
    if (!b || !isPart(i)) return false;
    this.leave();
    const from = placeOf(i);
    this.set({ ...NOBODY, tools: this.state.tools, board, part, name: partName(i), from, to: from, arm: null });
    this.rev = -1;
    this.learn();
    this.arm("target");
    return true;
  }
  /** What the next click in the model chooses. */
  arm(what: MoveState["arm"]): void {
    if (this.ended) return;
    const arm = what === "target" && !this.state.part ? "part" : what;
    this.set({ arm, over: null });
    this.host.listen(arm === "target");
  }
  setOver(over: MoveState["over"]): void { const o = this.state.over; if ((o?.part || "") !== (over?.part || "") || (o?.board || "") !== (over?.board || "")) this.set({ over }); }
  setSpot(value: string): void {
    if (!this.spots().some((s) => s.value === value)) return;
    this.set({ spot: value });
    if (this.state.held) this.lineUp(); else this.show();
  }
  setAnyway(anyway: boolean): void { this.set({ anyway }); }

  // ---------------------------------------------------------------- lining up with the model
  /** Something of the model was clicked: the part goes there. */
  take(label: string, geometry: Aimed, pick: unknown): void {
    const { to } = this.state, pose = this.pose();
    if (this.ended || !to || !pose) return;
    this.state = { ...this.state, held: { label, geometry, pick, mode: aimMode(aimOf(pose, to.side, geometry)) } };
    this.lineUp();
  }
  setMode(mode: AimMode): void { const h = this.state.held; if (!h || h.mode === mode) return; this.state = { ...this.state, held: { ...h, mode } }; this.lineUp(); }
  letGo(): void { if (this.state.held) this.set({ held: null }); }
  private lineUp(): void {
    const { held, to } = this.state, a = this.aim(), at = this.at();
    if (!held || !to || !a || !at) return;
    this.put(spotAt(to, this.spot(), aimed(a, held.mode, at)));
  }
  /** The angle that stands it square to what it is in line with; null when it is square already or nothing says. */
  squareAngle(): number | null { const a = this.aim(), { to } = this.state; return a?.line && to && !isSquareTo(to.rot, a.line) ? squareTo(to.rot, a.line) : null; }

  // ---------------------------------------------------------------- moving
  /** The chosen point goes to a board point.  Off the line it was in line with, the part is no longer lined up. */
  moveTo(p: Pt): void {
    const { to, held } = this.state; if (!to || !isFinite(p[0]) || !isFinite(p[1])) return;
    const a = this.aim();
    this.put(spotAt(to, this.spot(), p), held && a && !near(p, aimed(a, held.mode, p)) ? { held: null } : {});
  }
  setX(x: number): void { const at = this.at(); if (at) this.moveTo([x, at[1]]); }
  setY(y: number): void { const at = this.at(); if (at) this.moveTo([at[0], y]); }
  setAngle(rot: number): void { const { to } = this.state; if (to && isFinite(rot)) this.put(turnedTo(to, this.spot(), rot)); }
  turnBy(deg: number): void { const { to } = this.state; if (to) this.setAngle(to.rot + deg); }
  setSide(side: PartSide): void {
    const { to } = this.state; if (!to || to.side === side) return;
    this.put(turnedOver(to, this.spot()).place);
    // through a tilted hole the other face is met somewhere else
    if (this.state.held?.mode === "on") this.lineUp();
  }
  flip(): void { const { to } = this.state; if (to) this.setSide(to.side === "front" ? "back" : "front"); }
  /** Back to where it stands. */
  reset(): void { const { from } = this.state; if (from) this.put(from, { held: null }); }
  setDragging(dragging: MoveState["dragging"]): void { if (dragging !== this.state.dragging) this.set({ dragging }); }

  private put(to: PartPlace, patch: Partial<MoveState> = {}): void {
    const from = this.state.from, place: PartPlace = { ...to, rot: turn180(to.rot) };
    // a part put back where it stood stands exactly there (no last digit of its own)
    this.set({ ...patch, to: from && samePlace(from, place) ? from : place });
    this.show();
    this.noteSoon();
  }
  /** Draw the part where it is to go. */
  private show(): void {
    const { part, to } = this.state, b = this.board();
    if (!b || !part || !to) return;
    if (!this.moved) { b.display.tryPart(null); return; }
    b.display.tryPart(part, to, () => {
      const r = b.reader(), at = this.state.to; if (!r || !at || !boardToolsReady()) return null;
      const i = movedItem(r.doc, part, at);
      return i ? r.tried(i) : null;
    });
  }
  private noteSoon(): void {
    clearTimeout(this.timer);
    if (!this.moved) { if (this.state.notes) this.set({ notes: null }); return; }
    this.timer = setTimeout(() => {
      const { part, to } = this.state, doc = this.board()?.reader()?.doc;
      if (this.ended || !part || !to || !doc || !boardToolsReady() || !this.moved) return;
      this.set({ notes: moveNotes(doc, part, to, footprintsOf(doc)) });
    }, NOTES_AFTER_MS);
  }

  // ---------------------------------------------------------------- following the board
  /** The board or the model changed. */
  private follow(): void {
    if (this.ended) return;
    const s = this.state;
    if (!s.part) { this.set({}); return; }
    const b = this.board();
    if (!b) { this.end(`${s.name} was not moved: its board is no longer shown here.`); return; }
    const i = this.item();
    if (!i) { this.end(`${s.name} is no longer on the board.`); return; }
    const from = placeOf(i);
    if (s.from && !samePlace(from, s.from)) {
      // moved by somebody else: until a place has been chosen here, that is where it is
      const chosen = this.moved;
      this.state = { ...this.state, from, ...(chosen ? {} : { to: from }) };
    }
    this.learn();
    this.set({ name: partName(i) });
    this.show();
    this.noteSoon();
  }
  /** Read again what depends on the board: the lock, the tracks. */
  private learn(): void {
    const r = this.board()?.reader(), { part } = this.state;
    if (!r || !part || !boardToolsReady() || r.rev === this.rev) return;
    this.rev = r.rev;
    this.set({ lock: partLock(r.doc, part), tracks: tracksOn(r.doc, part) });
  }

  // ---------------------------------------------------------------- the end
  /**
   * Move the part on the board: one change, sent like an edit in the board editor, and one step of the undo
   * history here.  The dialog goes at once (the board is drawn with it already); a change the server refuses is
   * taken back and said.  Resolves when it is stored.
   */
  async accept(): Promise<boolean> {
    if (this.ended) return false;
    const why = this.why(), b = this.board(), s = this.state, r = b?.reader(), i = this.item();
    if (why || !b || !r || !i || !s.part || !s.to || !s.from) { if (why) this.host.toast(why.endsWith(".") ? why : `${why}.`, 3500); return false; }
    const m = movePart(r.doc, s.part, s.to, { anyway: s.anyway });
    if (!m.change || !m.node) { this.host.toast(m.why || `${s.name} is where it was.`, 4000); return false; }
    const before = copyOfPart(i);
    const step = new MoveStep(this.host, { docId: b.docId, part: s.part, name: s.name, before, after: m.node, from: s.from, to: s.to });
    const stored = b.write([m.change]);
    this.close();
    this.host.record(step);
    const w = await stored;
    if (w.ok) this.host.toast(`${s.name} was moved on ${b.name}.`, 2500);
    else { step.never = true; this.host.toast(`${s.name} was not moved. ${w.why}`, 6000); }
    return w.ok;
  }
  private end(word: string): void { this.host.toast(word, 4500); this.close(); }
  private leave(): void { clearTimeout(this.timer); this.board()?.display.tryPart(null); }
  /** Put everything back and stop; the board is as it was. */
  close(): void {
    if (this.ended) return;
    this.leave();
    this.ended = true;
    this.stop();
    this.host.listen(false);
    this.set({ arm: null, over: null, dragging: null });
    this.listeners.clear();
    this.host.closed();
  }
}

/** A move, for the undo history of the document it was made in. */
export class MoveStep implements OutsideStep {
  readonly label: string;
  /** the server never stored it: there is nothing to take back */
  never = false;
  constructor(private readonly host: Pick<MoveHost, "boards" | "toast">, private readonly m: { docId: string; part: string; name: string; before: SNode; after: SNode; from: PartPlace; to: PartPlace }) {
    this.label = `Move ${m.name} on the board`;
  }
  undo(): void { this.go(this.m.after, this.m.to, this.m.before, this.m.from); }
  redo(): void { this.go(this.m.before, this.m.from, this.m.after, this.m.to); }
  private go(now: SNode, nowAt: PartPlace, then: SNode, thenAt: PartPlace): void {
    // after the editor's own "Undone"
    const say = (text: string): void => { setTimeout(() => this.host.toast(text, 5000), 0); };
    const { name, part, docId } = this.m;
    if (this.never) return;
    const b = this.host.boards().find((x) => x.docId === docId), doc = b?.reader()?.doc;
    if (!b || !doc) { say(`${name} stays where it is: its board is no longer shown here.`); return; }
    const no = b.readOnly(); if (no) { say(`${name} stays where it is. ${no}`); return; }
    const item = doc.items.get(part);
    if (!isPart(item)) { say(`${name} is no longer on the board.`); return; }
    // untouched since: back to the letter;  something else of it was edited: only its place;  moved since: it is theirs
    const change = isPartAs(doc, part, now) ? restorePart(doc, part, then) : samePlace(placeOf(item), nowAt) ? movePart(doc, part, thenAt, { anyway: true }).change : null;
    if (!change) { say(`${name} was moved again since, so it stays where it is.`); return; }
    void b.write([change]).then((w) => { if (!w.ok) say(`${name} stays where it is. ${w.why}`); });
  }
}
