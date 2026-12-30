// keys.ts — the keys while a board part is being moved, the board editor's own: R turns it a quarter turn
// counter-clockwise (Shift+R the other way), F turns it over, the arrows move it a step (Shift: a tenth of one),
// Enter moves it for good, Esc stops listening for a click first and then puts it back.
import * as THREE from "three";
import type { Pt } from "../../pcb/exports/board-geometry";
import { faceHeight, stopAt, toModel } from "./place";
import type { MoveSession } from "./session";

/** The axis of the board (with its sign) that points most nearly that way on the screen. */
function boardWay(s: MoveSession, sx: number, sy: number): Pt | null {
  const pose = s.pose(), at = s.at(), to = s.getState().to; if (!pose || !at || !to) return null;
  const vp = s.host.viewport, h = faceHeight(pose, to.side), px = vp.pixelSize() * 100;
  const on = (p: Pt) => vp.project(new THREE.Vector3(...toModel(pose, p, h))), o = on(at);
  let best: Pt | null = null, most = 1e-6;
  for (const w of [[1, 0], [-1, 0], [0, 1], [0, -1]] as Pt[]) {
    const q = on([at[0] + w[0] * px, at[1] + w[1] * px]), d = (q.x - o.x) * sx + (q.y - o.y) * sy;
    if (d > most) { most = d; best = w; }
  }
  return best;
}

/** One arrow key: a step that way, to the next round place. */
export function nudge(s: MoveSession, sx: number, sy: number, fine: boolean): void {
  const w = boardWay(s, sx, sy), at = s.at(); if (!w || !at) return;
  const step = s.step() * (fine ? 0.1 : 1);
  s.moveTo([w[0] ? stopAt(at[0] + w[0] * step, step, false) : at[0], w[1] ? stopAt(at[1] + w[1] * step, step, false) : at[1]]);
}

/** True when the key was the session's. */
export function moveKey(s: MoveSession, ev: KeyboardEvent): boolean {
  if (ev.ctrlKey || ev.metaKey || ev.altKey) return false;
  const st = s.getState();
  if (ev.key === "Escape") { if (st.arm === "target") s.arm(null); else s.close(); return true; }
  if (ev.key === "Enter") { void s.accept(); return true; }
  if (!st.part) return false;
  switch (ev.key.toLowerCase()) {
    case "r": s.turnBy(ev.shiftKey ? -90 : 90); return true;
    case "f": s.flip(); return true;
    case "arrowright": nudge(s, 1, 0, ev.shiftKey); return true;
    case "arrowleft": nudge(s, -1, 0, ev.shiftKey); return true;
    case "arrowdown": nudge(s, 0, 1, ev.shiftKey); return true;
    case "arrowup": nudge(s, 0, -1, ev.shiftKey); return true;
  }
  return false;
}
