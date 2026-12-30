// Move board part: a part of a board that stands in the assembly, put somewhere else from here; the board follows.
//
// The session, its dialog, the arrows over the part, the pointer and the keys are the part studio's
// (mechanical/boardmove).  This file is what they need of an assembly (`MoveHost`): the board instances on screen
// (viewport/boards.ts `movable`), what is clicked as a place to line up with (an instance's connector frame, or the
// modelling worker's word where a mesh does not tell: a countersink, a fillet), and one step of the assembly's undo
// history for the move, although the document that changed is the board.
//
// A board that stands in the assembly twice shows the move in both places: it is one board.
import { createElement } from "react";
import { DEFAULT_UNITS, MOVE_ICON, MovePane, MovePointer, MoveSession, describeAim, meant, moveKey, partUnder, type Aimed, type MoveHost } from "../../mechanical/api-ui";
import type { Json } from "../../../shared/itemdoc/itemdoc";
import type { Vec3 } from "../../mechanical/api";
import { defineAssemblyTool } from "../core/tool";
import { configurationOf, pinOf } from "../document/format";
import { connectorOf } from "../connectors/infer";
import type { MateFrame } from "../solver/types";
import type { AssemblyEditor } from "../ui/assembly";
import type { AssemblyPick } from "../viewport/scene";

const PANE = "move-board-part";
const ASK = "Click what the part should line up with: a hole, an edge, a face or a corner. Or drag the part.";
const running = new WeakMap<AssemblyEditor, MoveSession>();
/** The move that is going on in an assembly, or null. */
export const boardMoveOf = (a: AssemblyEditor): MoveSession | null => running.get(a) || null;

const boardsOf = (a: AssemblyEditor) => a.boards.movable((id) => a.getState().instances.find((i) => i.id === id)?.name || "Board");

/** Is another instance in front of a board there (a closed lid)? */
function hides(a: AssemblyEditor, ev: { clientX: number; clientY: number }, distance: number): boolean {
  const others = new Set(a.getState().instances.filter((i) => i.source.kind !== "board").map((i) => i.id));
  const hit = others.size ? a.scene.pick(ev, { faces: true, only: others }) : null; if (!hit) return false;
  const o = a.viewport.ray(ev).origin;
  return Math.hypot(hit.point[0] - o.x, hit.point[1] - o.y, hit.point[2] - o.z) < distance - 1e-3;
}

/** The part of a board under a point of the window, for the right-click menu; null: none there, or something in front of it. */
export function boardPartAt(a: AssemblyEditor, x: number, y: number): { board: string; part: string; name: string } | null {
  const boards = boardsOf(a);
  const hit = partUnder({ viewport: a.viewport, boards: () => boards, hides: (ev, d) => hides(a, ev, d) }, { clientX: x, clientY: y });
  const item = hit && boards.find((b) => b.key === hit.board)?.reader()?.doc.items.get(hit.part);
  return hit && item ? { board: hit.board, part: hit.part, name: item.ref || "this part" } : null;
}

/** A connector of a piece, where the piece stands. */
function placedFrame(t: readonly number[], f: MateFrame): MateFrame {
  const turn = (v: Vec3): Vec3 => [t[0] * v[0] + t[1] * v[1] + t[2] * v[2], t[4] * v[0] + t[5] * v[1] + t[6] * v[2], t[8] * v[0] + t[9] * v[1] + t[10] * v[2]], o = turn(f.o);
  return { ...f, o: [o[0] + t[3], o[1] + t[7], o[2] + t[11]], x: turn(f.x), y: turn(f.y), z: turn(f.z) };
}
/** What was clicked was a round edge's own seam point, or a round wall's seam: the edge or the wall is meant. */
function whole(a: AssemblyEditor, pick: AssemblyPick, frame: MateFrame): { pick: AssemblyPick; frame: MateFrame } {
  if (pick.kind === "face") return { pick, frame };
  const piece = a.placed().find((p) => p.item.id === pick.instance)?.pieces.find((p) => p.id === pick.piece);
  const m = piece && meant(piece.mesh, pick.kind, pick.name), f = piece && m && m.name !== pick.name ? connectorOf(piece.mesh, m) : null;
  return piece && m && f ? { pick: { ...pick, ...m }, frame: placedFrame(piece.transform, f) } : { pick, frame };
}

/** What was clicked, as a place and a direction in assembly space. */
async function aimedAt(a: AssemblyEditor, pick: AssemblyPick, frame: MateFrame): Promise<Aimed> {
  switch (frame.surface) {
    case "plane": return { kind: "face", at: frame.o, way: frame.z };
    case "cylinder": case "circle": return { kind: "axis", at: frame.o, way: frame.z };
    case "line": return { kind: "edge", at: frame.o, way: frame.z };
    case "point": return { kind: "point", at: frame.o, way: null };
  }
  const i = a.getState().instances.find((x) => x.id === pick.instance), t = a.transformOf(pick.instance);
  const handle = i && a.sources.handle(i.source.kind, i.source.docId);
  if (!i || !t || !handle || i.source.kind === "assembly") throw new Error("That face has no one place or axis to line up with. Click a round edge of it, a corner or a flat face.");
  const kernel = (configurationOf(i.source) || pinOf(i.source)) && handle.kernelFor ? await handle.kernelFor(i.source) : handle.ensureKernel ? await handle.ensureKernel() : null;
  if (!kernel) throw new Error("That part could not be measured. Click a round edge of it, a corner or a flat face.");
  const g = await kernel.call<Json>("aim", { target: { kind: pick.kind, body: pick.piece, name: pick.name } }) as unknown as Aimed;
  const turn = (v: Vec3): Vec3 => [t[0] * v[0] + t[1] * v[1] + t[2] * v[2], t[4] * v[0] + t[5] * v[1] + t[6] * v[2], t[8] * v[0] + t[9] * v[1] + t[10] * v[2]];
  const p = turn(g.at);
  return { kind: g.kind, at: [p[0] + t[3], p[1] + t[7], p[2] + t[11]], way: g.way && turn(g.way) };
}

/** Start moving a part of a board (`start`: which one, else the person is asked to click it). */
export function startBoardMove(a: AssemblyEditor, start?: { board: string; part: string }): MoveSession | null {
  if (!boardsOf(a).length) { a.host.toast("No board is shown in this assembly. Insert one of the project's boards first.", 4000); return null; }
  boardMoveOf(a)?.close();
  let asked = 0;
  const ours = () => a.getState().picking?.prompt === ASK;
  const host: MoveHost = {
    viewport: a.viewport,
    boards: () => boardsOf(a),
    subscribe: (fn) => {
      let was = a.getState();
      const off = a.subscribe(() => {
        const s = a.getState(), before = was; was = s;
        if (s.instances !== before.instances || s.instanceInfo !== before.instanceInfo) fn();
        // another tool asks for clicks of its own
        if (before.picking?.prompt === ASK && s.picking !== before.picking && !ours() && session.getState().arm === "target") session.arm(null);
      });
      a.boards.drawn.add(fn);
      return () => { off(); a.boards.drawn.delete(fn); };
    },
    listen: (on) => {
      asked++;
      if (!on) { if (ours()) a.pick(null); return; }
      a.pick(ASK, (hit, at) => {
        const { pick, frame } = whole(a, hit, at), n = ++asked, name = a.getState().instances.find((i) => i.id === pick.instance)?.name || "";
        aimedAt(a, pick, frame).then(
          (g) => { if (n === asked && boardMoveOf(a) === session) session.take(describeAim(pick.kind, g, name), g, frame); },
          (e) => { if (n === asked && boardMoveOf(a) === session) a.host.toast(e instanceof Error ? e.message : String(e), 4000); },
        );
        return true;
      });
    },
    hides: (ev, distance) => hides(a, ev, distance),
    units: () => DEFAULT_UNITS,
    record: (step) => { a.session.commit([], { outside: step }); },
    toast: (text, ms) => a.host.toast(text, ms),
    closed: () => {
      if (boardMoveOf(a) === session) running.delete(a);
      pointer.close(); marks();
      if (a.keyHandler === keys) a.keyHandler = hadKeys;
      a.scene.pickThrough = null; a.setToolMarks([]);
      if (a.getState().pane?.id === PANE) a.closePane();
    },
  };
  const hadKeys = a.keyHandler, keys = (ev: KeyboardEvent): boolean => moveKey(session, ev);
  const session: MoveSession = new MoveSession(host);
  const pointer = new MovePointer(session);
  let marked: unknown = null;
  const marks = session.subscribe(() => {
    const s = session.getState(), held = (s.held?.pick as MateFrame | undefined) || null;
    if (held !== marked) { marked = held; a.setToolMarks(held ? [held] : []); }
    // the part's box where it was is not in the way of a click
    a.scene.pickThrough = s.part && session.moved ? (instance, name) => instance === s.board && name.includes(`:part:${s.name}:`) : null;
  });
  running.set(a, session);
  a.select(null);
  a.setPane({ id: PANE, title: "Move board part", render: () => createElement(MovePane, { session }), close: () => session.close() });
  a.keyHandler = keys;
  if (start) session.choose(start.board, start.part); else session.arm("part");
  a.viewport.canvas.focus();
  return session;
}

export default defineAssemblyTool({
  id: "move-board-part", title: "Move board part", hint: "Move, turn or flip a part of a board from the assembly: drag it, or line it up with a hole, an edge or a face. The board follows.",
  section: "connect", order: 50, keep: 45, icon: MOVE_ICON,
  keywords: "pcb circuit component connector footprint place align drag rotate flip",
  disabled: (a) => (a.getState().past ? "This is an earlier version" : a.getState().instances.some((i) => i.source.kind === "board" && !i.hidden && !i.suppressed) ? null : "Insert a board first"),
  active: (a) => a.getState().pane?.id === PANE,
  run: (a) => { const s = boardMoveOf(a); if (s) s.close(); else startBoardMove(a); },
});
