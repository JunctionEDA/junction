// studio.ts — Move board part in a part studio: what a session (session.ts) needs of it, and one session per studio.
//
// The boards are those the studio's Board features show (board/link.ts `movable`).  A click on the model is measured
// by the kernel (the "aim" service) before the part goes there, so it goes to the hole's axis and not to where the
// pointer happened to be.  The move is a step of the part studio's undo history, although the document it changed is
// the board.
import type { Json } from "../../../shared/itemdoc/itemdoc";
import type { RefTarget } from "../features/_refs";
import { toolsChanged } from "../core/tool";
import { boardLinkOf } from "../board/link";
import type { BodyResult } from "../kernel/protocol";
import { refsOfSelection } from "../ui/crossprobe";
import type { PartStudio } from "../ui/studio";
import type { Pick } from "../viewport/modelview";
import { moveKey } from "./keys";
import { meant, type Aimed } from "./place";
import { MovePointer } from "./pointer";
import { MoveSession, type MoveHost } from "./session";
import { describeAim } from "./words";

interface Open { session: MoveSession; pointer: MovePointer }
const open = new WeakMap<PartStudio, Open>();
/** The move that is going on in a studio, or null. */
export const moveOf = (studio: PartStudio): MoveSession | null => open.get(studio)?.session || null;

/** A pick of the view as something the kernel can look up; a word when there is no such thing. */
function targetOf(p: Pick): RefTarget | string {
  if (p.kind === "plane") return { kind: "plane", plane: p.plane };
  if (p.kind === "datum") return p.datum === "curve" ? "A curve has no one place to line up with: pick a point, an axis or a plane." : { kind: "datum", feature: p.featureId };
  if (p.kind === "sketch") return p.entity ? { kind: "sketch", feature: p.featureId, entity: p.entity } : "Click a line, a circle or a point of the sketch, not the area inside it.";
  return { kind: p.kind, body: p.body, name: p.name };
}

/** Start moving a board part (`start`: which one; else what is selected; else the person is asked).  Null, with a word, when there is no board. */
export function startMove(studio: PartStudio, start?: { board: string; part: string }): MoveSession | null {
  const link = boardLinkOf(studio), boards = link?.movable() || [];
  if (!link || !boards.length) { studio.host.toast("No board is shown in this part studio. Add one with Board, then move its parts here.", 4000); return null; }
  open.get(studio)?.session.close();
  if (studio.getState().editing) studio.cancelFeature();
  const from = start || selected(studio);
  const hadKeys = studio.keyHandler;
  let asked = 0;

  const taker = (hit: Pick | null): boolean => {
    if (!hit) return true;                                 // a click past the model changes nothing
    const mesh = hit.kind === "face" || hit.kind === "edge" || hit.kind === "vertex" ? studio.getState().bodies.find((b) => b.id === hit.body)?.mesh : undefined;
    const p: Pick = mesh && (hit.kind === "edge" || hit.kind === "vertex") ? { ...hit, ...meant(mesh, hit.kind, hit.name) } : hit;
    const target = targetOf(p);
    if (typeof target === "string") { studio.host.toast(target, 3500); return true; }
    const n = ++asked;
    studio.kernel.call<Json>("aim", { target }).then((answer) => {
      const g = answer as unknown as Aimed;
      if (n !== asked || moveOf(studio) !== session) return;
      const s = studio.getState(), named = (id: string) => s.features.find((f) => f.id === id)?.name || "";
      const owner = p.kind === "plane" ? `${p.plane[0].toUpperCase()}${p.plane.slice(1)} plane` : p.kind === "datum" || p.kind === "sketch" ? named(p.featureId) || (p.kind === "sketch" ? "the sketch" : "Reference") : s.bodies.find((b) => b.id === p.body)?.name || "";
      session.take(describeAim(p.kind, g, owner), g, p);
    }, (e) => { if (n === asked && moveOf(studio) === session) studio.host.toast((e as Error).message || String(e), 4000); });
    return true;
  };
  const host: MoveHost = {
    viewport: studio.viewport,
    boards: () => link.movable(),
    subscribe: (fn) => { const a = link.subscribe(fn), b = studio.subscribe(watch); return () => { a(); b(); }; },
    listen: (on) => { studio.view.pickTaker = on ? taker : studio.view.pickTaker === taker ? null : studio.view.pickTaker; if (!on) asked++; },
    hides: (ev, distance) => studio.view.depthAt(ev, (b: BodyResult) => !link.owns(b.createdBy)) < distance - 1e-3,
    units: () => studio.getState().units,
    record: (step) => { studio.commit([], { outside: step }); },
    toast: (text, ms) => studio.host.toast(text, ms),
    closed: () => {
      const o = open.get(studio); if (o && o.session === session) { o.pointer.close(); open.delete(studio); }
      if (studio.keyHandler === keys) studio.keyHandler = hadKeys;
      studio.view.pickThrough = null;
      studio.view.setPaneMarks([], []);
      stopMarks();
      moved(studio);
    },
  };
  // a feature or a sketch that is opened takes the view over
  const watch = () => { const s = studio.getState(); if (s.editing || s.sketch || s.past) session.close(); };
  const keys = (ev: KeyboardEvent): boolean => moveKey(session, ev);
  const session: MoveSession = new MoveSession(host, {});
  // what it is lined up with stays marked; the part's box at its old place is not in the way of a click
  const mark = () => {
    const s = session.getState(), h = s.held?.pick as Pick | undefined;
    studio.view.setPaneMarks(h ? [h] : [], []);
    const own = s.part && s.board ? `${s.board}:part:${s.name}:` : "";
    studio.view.pickThrough = own && session.moved ? (name) => name.includes(own) : null;
  };
  const stopMarks = session.subscribe(mark);
  open.set(studio, { session, pointer: new MovePointer(session) });
  studio.keyHandler = keys;
  studio.select([]);
  if (from) session.choose(from.board, from.part); else session.arm("part");
  moved(studio);
  return session;
}

/** The one part of a board the selection is on, as a part of a board shown here. */
function selected(studio: PartStudio): { board: string; part: string } | null {
  const { boards, refs } = refsOfSelection(studio);
  return refs.length === 1 ? partNamed(studio, refs[0], boards) : null;
}
/** The footprint with a reference on a board shown here (`boards`: document ids; any when empty). */
export function partNamed(studio: PartStudio, ref: string, boards: readonly string[] = []): { board: string; part: string } | null {
  for (const b of boardLinkOf(studio)?.movable() || []) {
    if (boards.length && !boards.includes(b.docId)) continue;
    for (const [id, i] of b.reader()?.doc.items || []) if (i.kind === "footprint" && i.ref === ref) return { board: b.key, part: id };
  }
  return null;
}

// ---- what shows a session (the overlay panel, the toolbar button) is told when one starts or ends
const watchers = new Set<() => void>();
let version = 0;
function moved(_studio: PartStudio): void { version++; for (const fn of Array.from(watchers)) fn(); toolsChanged(); }
export const subscribeMoves = (fn: () => void): (() => void) => { watchers.add(fn); return () => { watchers.delete(fn); }; };
export const movesVersion = (): number => version;
