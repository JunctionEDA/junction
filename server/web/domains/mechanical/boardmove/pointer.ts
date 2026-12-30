// pointer.ts — the pointer over the view while a board part is being moved: a part is chosen by a click on it, and
// the chosen one is dragged by its body.
//
// It listens on the element around the canvas, in the capture phase, so it sees a press before the editor that owns
// the view does, and takes only what is its own: a press on the part being moved, or any left click while a part is
// being chosen.  Everything else (turning and zooming the view, a click on what the part should line up with) goes
// on to the editor untouched.
//
// A drag slides the part along the board, keeping under the pointer the point it was caught by.  Seen nearly edge
// on, where a pixel is a long way along the board, it slides across the view instead.  In line with something of
// the model it stays on that line.
import type * as THREE from "three";
import type { Pt } from "../../pcb/exports/board-geometry";
import { boardToolsReady, inPart, partOutline, placeOf } from "../../pcb/exports/board-move";
import { pointInPolygon } from "../../pcb/exports/board-geometry";
import { cross, dot, length, normalize, type Vec3 } from "../core/geometry";
import type { MovableBoard } from "./board";
import { aimed, alongLine, atHeight, stopAt, throughFace, toBoard } from "./place";
import type { MoveHost, MoveSession } from "./session";

type Ev = { clientX: number; clientY: number };
const vec = (v: THREE.Vector3): Vec3 => [v.x, v.y, v.z];
/** flatter than this against the board (the cosine to its normal) and a drag slides across the view */
const EDGE_ON = 0.14;

/**
 * A part that slides along the board under the pointer: caught at the board point `from`, `h` over the board's back,
 * it keeps that point under the pointer.  `line` is the way it can go when it cannot go freely, and `k` where on it
 * it was caught.
 */
export interface Slide { h: number; from: Pt; at: Pt; line: Pt | null; k: number; moved: boolean; x: number; y: number }

export function startSlide(s: MoveSession, ev: Ev, from: Pt, h: number): Slide | null {
  const pose = s.pose(), at = s.at(); if (!pose || !at) return null;
  const ray = s.host.viewport.ray(ev), way = vec(ray.direction), n = pose.frame.normal, a = s.aim(), held = s.getState().held;
  let line: Pt | null = held && held.mode === "line" && a && a.line ? a.line : null;
  if (!line && Math.abs(dot(way, n)) < EDGE_ON) {
    const across = normalize(cross(way, n));
    line = [dot(across, pose.frame.x), -dot(across, pose.frame.y)];
  }
  const k = line ? alongLine(pose, h, from, line, vec(ray.origin), way) : 0;
  return { h, from, at, line: k === null ? null : line, k: k || 0, moved: false, x: ev.clientX, y: ev.clientY };
}
export function slideTo(s: MoveSession, d: Slide, ev: Ev & { altKey: boolean }): void {
  if (!d.moved && Math.hypot(ev.clientX - d.x, ev.clientY - d.y) < 3) return;
  const pose = s.pose(); if (!pose) return;
  const ray = s.host.viewport.ray(ev), from = vec(ray.origin), way = vec(ray.direction), step = s.step();
  let to: Pt | null = null;
  if (d.line) {
    const k = alongLine(pose, d.h, d.from, d.line, from, way);
    if (k !== null) {
      const raw: Pt = [d.at[0] + d.line[0] * (k - d.k), d.at[1] + d.line[1] * (k - d.k)], a = s.aim();
      // along the line, by steps from what it is in line with (or, across the view, from where it was)
      const zero = a && a.line && s.getState().held?.mode === "line" ? aimed(a, "on", raw) : d.at;
      const t = stopAt((raw[0] - zero[0]) * d.line[0] + (raw[1] - zero[1]) * d.line[1], step, ev.altKey);
      to = [zero[0] + d.line[0] * t, zero[1] + d.line[1] * t];
    }
  } else {
    const p = atHeight(pose, d.h, from, way);
    if (p) to = [stopAt(d.at[0] + p[0] - d.from[0], step, ev.altKey), stopAt(d.at[1] + p[1] - d.from[1], step, ev.altKey)];
  }
  if (!to) return;
  d.moved = true;
  s.setDragging("part");
  s.moveTo(to);
}

/** The part under the pointer: its body first, then (parts with no body, holes) the outline it has on the face that is seen. */
export function partUnder(host: Pick<MoveHost, "viewport" | "boards" | "hides">, ev: Ev): { board: string; part: string; distance: number } | null {
  const ray = host.viewport.ray(ev), from = vec(ray.origin), way = vec(ray.direction);
  let best: { board: MovableBoard; part: string; distance: number } | null = null;
  const boards = host.boards();
  for (const b of boards) { const hit = b.display.partAt(ray); if (hit && (!best || hit.distance < best.distance)) best = { board: b, part: hit.id, distance: hit.distance }; }
  if (!best && boardToolsReady()) {
    let small = Infinity;
    for (const b of boards) {
      const pose = b.pose(), doc = b.reader()?.doc; if (!pose || !doc) continue;
      const side = dot(way, pose.frame.normal) < 0 ? "front" : "back", p = throughFace(pose, side, from, way); if (!p) continue;
      for (const [id, i] of doc.items) {
        if (i.kind !== "footprint") continue;
        const at = placeOf(i); if (at.side !== side) continue;
        const o = partOutline(i), [x, y] = inPart(at, p);
        if (o.length < 3 || !pointInPolygon(o, x, y)) continue;
        let area = 0; for (let k = 0, j = o.length - 1; k < o.length; j = k++) area += o[j][0] * o[k][1] - o[k][0] * o[j][1];
        if (Math.abs(area) < small) { small = Math.abs(area); best = { board: b, part: id, distance: distanceTo(pose, p, side === "front" ? pose.thickness : 0, from) }; }
      }
    }
  }
  return best && !host.hides(ev, best.distance, best.board) ? { board: best.board.key, part: best.part, distance: best.distance } : null;
}
function distanceTo(pose: { frame: { origin: Vec3; x: Vec3; y: Vec3; normal: Vec3 }; origin: Pt }, p: Pt, h: number, from: Vec3): number {
  const f = pose.frame, u = p[0] - pose.origin[0], v = pose.origin[1] - p[1];
  return length([0, 1, 2].map((i) => f.origin[i] + u * f.x[i] + v * f.y[i] + h * f.normal[i] - from[i]) as Vec3);
}

export class MovePointer {
  private drag: { id: number; slide: Slide } | null = null;
  private click: { x: number; y: number } | null = null;
  private readonly el: HTMLElement;
  private readonly canvas: HTMLCanvasElement;

  constructor(private readonly s: MoveSession) {
    this.el = s.host.viewport.host; this.canvas = s.host.viewport.canvas;
    this.el.addEventListener("pointerdown", this.down, true);
    this.el.addEventListener("pointermove", this.move, true);
    this.el.addEventListener("pointerup", this.up, true);
    this.el.addEventListener("pointercancel", this.up, true);
  }
  close(): void {
    this.el.removeEventListener("pointerdown", this.down, true); this.el.removeEventListener("pointermove", this.move, true);
    this.el.removeEventListener("pointerup", this.up, true); this.el.removeEventListener("pointercancel", this.up, true);
    this.cursor("");
  }

  private cursor(c: string): void { if (this.canvas.style.cursor !== c) this.canvas.style.cursor = c; }
  /** The editor's own highlight goes while the pointer is over the part (it would light the part where it was). */
  private quiet(): void { this.canvas.dispatchEvent(new PointerEvent("pointerleave")); }

  /** Where the pointer's line of sight meets the part being moved, as it is drawn now; null: not on it, or hidden. */
  private onPart(ev: Ev): { point: Vec3; distance: number } | null {
    const st = this.s.getState(), b = this.s.board(), pose = b?.pose(); if (!st.part || !b || !pose || !st.to) return null;
    const ray = this.s.host.viewport.ray(ev), hit = b.display.partAt(ray, st.part);
    let point: Vec3, distance: number;
    if (hit) { point = vec(hit.point); distance = hit.distance; }
    else {
      // a part with no body is caught by its outline, from the side it is on
      const i = this.s.item(), from = vec(ray.origin), way = vec(ray.direction);
      if (!i || !boardToolsReady() || b.display.hasBody(st.part) || (dot(way, pose.frame.normal) < 0) !== (st.to.side === "front")) return null;
      const p = throughFace(pose, st.to.side, from, way); if (!p) return null;
      const o = partOutline(i), q = inPart(st.to, p), mirrored = placeOf(i).side !== st.to.side;
      if (!pointInPolygon(o, q[0], mirrored ? -q[1] : q[1])) return null;
      const h = st.to.side === "front" ? pose.thickness : 0;
      distance = distanceTo(pose, p, h, from);
      point = [from[0] + way[0] * distance, from[1] + way[1] * distance, from[2] + way[2] * distance];
    }
    return this.s.host.hides(ev, distance, b) ? null : { point, distance };
  }

  private down = (ev: PointerEvent): void => {
    if (ev.button !== 0 || ev.target !== this.canvas) return;
    const st = this.s.getState();
    if (st.arm === "part" || !st.part) { this.click = { x: ev.clientX, y: ev.clientY }; this.canvas.focus(); ev.stopPropagation(); return; }
    const hit = this.onPart(ev), pose = this.s.pose();
    if (!hit || !pose) return;
    ev.stopPropagation(); ev.preventDefault();
    this.canvas.focus();
    const { p, h } = toBoard(pose, hit.point), slide = startSlide(this.s, ev, p, h); if (!slide) return;
    this.drag = { id: ev.pointerId, slide };
    try { this.canvas.setPointerCapture(ev.pointerId); } catch (e) { /* a synthetic event has no pointer to capture */ }
    this.quiet(); this.cursor("grabbing");
  };

  private move = (ev: PointerEvent): void => {
    const d = this.drag;
    if (!d) {
      if (ev.buttons || ev.target !== this.canvas || this.s.host.viewport.navigating) return;
      const st = this.s.getState();
      if (st.arm === "part" || !st.part) {
        const over = partUnder(this.s.host, ev);
        this.s.setOver(over ? { board: over.board, part: over.part } : null);
        ev.stopPropagation(); this.cursor(over ? "pointer" : "");
        return;
      }
      if (this.onPart(ev)) { ev.stopPropagation(); this.quiet(); this.cursor("grab"); } else this.cursor("");
      return;
    }
    if (ev.pointerId !== d.id) return;
    ev.stopPropagation();
    slideTo(this.s, d.slide, ev);
  };

  private up = (ev: PointerEvent): void => {
    const d = this.drag;
    if (d) {
      if (ev.pointerId !== d.id) return;
      this.drag = null;
      ev.stopPropagation();
      try { this.canvas.releasePointerCapture(ev.pointerId); } catch (e) { /* already let go */ }
      this.s.setDragging(null); this.cursor("grab");
      return;
    }
    const c = this.click; this.click = null;
    if (!c || ev.button !== 0) return;
    ev.stopPropagation();
    if (Math.hypot(ev.clientX - c.x, ev.clientY - c.y) >= 5) return;
    const hit = partUnder(this.s.host, ev);
    if (hit) { this.cursor(""); this.s.choose(hit.board, hit.part); }
    else this.s.host.toast("There is no part of a board there. Click one, or choose it from the list.", 3000);
  };
}
