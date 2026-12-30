// Handles.tsx — what Move board part draws over the view: the part's outline where it is to go (and, dashed, where
// it was), an arrow along each axis of the board, a ring to turn it by, and what it is lined up with.
//
// Drawn over the canvas, like the feature dialogs' drag arrows (ui/DragHandles.tsx), so it can be caught through a
// lid that hides the board.  The arrows point the way the board editor's numbers grow: X to the right of the sheet,
// Y down it.  A drag goes by round steps (ui/drag-snap.ts), a turn by 5° holding on to the eighths; Alt lets both go
// freely.
import * as THREE from "three";
import { useEffect, useRef, useSyncExternalStore } from "react";
import type { Pt } from "../../pcb/exports/board-geometry";
import { boardToolsReady, flippedSpot, onBoard, partName, partOutline, placeOf, turn180, type PartPlace } from "../../pcb/exports/board-move";
import type { Vec3 } from "../core/geometry";
import { formatAngle, formatLength } from "../document/units";
import { alongLine, faceHeight, stopAt, stopTurn, throughFace, toModel, type BoardPose } from "./place";
import { slideTo, startSlide, type Slide } from "./pointer";
import type { MoveSession } from "./session";

/** how far from the point the arrows start, how long they are, their heads, and the ring's radius (CSS px) */
const GAP = 7, LENGTH = 46, HEAD = 12, RING = 74;
const AXES = { x: { line: [1, 0] as Pt, color: "var(--err)" }, y: { line: [0, 1] as Pt, color: "var(--wire)" } };
type Axis = keyof typeof AXES;
const vec = (v: THREE.Vector3): Vec3 => [v.x, v.y, v.z];

interface Drag { what: Axis | "turn" | "part"; pointer: number; at: Pt; k: number; angle: number; rot: number; /** by its middle: it goes along the board under the pointer */ slide?: Slide }

/** The outline of the part being moved, on the board, for a place of it. */
function outlineAt(s: MoveSession, at: PartPlace): Pt[] {
  const i = s.item(); if (!i || !boardToolsReady()) return [];
  const turned = placeOf(i).side !== at.side;
  return partOutline(i).map((p) => onBoard(at, turned ? flippedSpot(p) : p));
}

export function Handles({ session }: { session: MoveSession }) {
  const st = useSyncExternalStore(session.subscribe, session.getState);
  const svg = useRef<SVGSVGElement>(null);
  const drag = useRef<Drag | null>(null);
  const vp = session.host.viewport;

  // ---- where everything is on the screen: again on every frame the view draws, and after every change
  const paint = useRef<() => void>(() => undefined);
  paint.current = () => {
    const el = svg.current; if (!el) return;
    const c = vp.canvas.getBoundingClientRect(), r = el.getBoundingClientRect(), ox = c.left - r.left, oy = c.top - r.top, px = vp.pixelSize();
    const part = (name: string) => el.querySelector<SVGGraphicsElement>(`[data-move-${name}]`);
    const on = (name: string, show: boolean): SVGGraphicsElement | null => { const g = part(name); if (g) g.style.display = show ? "" : "none"; return show ? g : null; };
    const screen = (pose: BoardPose, p: Pt, h: number): { x: number; y: number } => { const q = vp.project(new THREE.Vector3(...toModel(pose, p, h))); return { x: q.x + ox, y: q.y + oy }; };
    const path = (pose: BoardPose, pts: Pt[], h: number, close = true): string => pts.map((p, i) => { const q = screen(pose, p, h); return `${i ? "L" : "M"}${q.x.toFixed(1)} ${q.y.toFixed(1)}`; }).join("") + (close && pts.length ? "Z" : "");
    const s = session.getState(), pose = session.pose(), to = s.to, from = s.from, at = session.at();

    // a part under the pointer while one is being chosen
    const over = s.over ? session.host.boards().find((b) => b.key === s.over!.board) : null, oi = over && s.over ? over.reader()?.doc.items.get(s.over.part) : null, op = over?.pose();
    const og = on("over", !!oi && !!op && boardToolsReady());
    if (og && oi && op) {
      const p = placeOf(oi), h = faceHeight(op, p.side), q = screen(op, [p.x, p.y], h);
      og.querySelector("path")!.setAttribute("d", path(op, partOutline(oi).map((v) => onBoard(p, v)), h));
      const text = og.querySelector("text")!; text.textContent = partName(oi);
      og.querySelector("rect")!.setAttribute("width", String(text.textContent.length * 7.2 + 14));
      og.querySelector("g")!.setAttribute("transform", `translate(${q.x + 12} ${q.y - 24})`);
    }
    const live = !!pose && !!to && !!from && !!at && !!s.part;
    if (!live || !pose || !to || !from || !at) { for (const n of ["was", "now", "line", "aim", "x", "y", "ring", "knob", "spot", "label"]) on(n, false); return; }
    const h = faceHeight(pose, to.side);
    on("was", session.moved)?.querySelectorAll("path").forEach((p) => p.setAttribute("d", path(pose, outlineAt(session, from), faceHeight(pose, from.side))));
    on("now", true)?.querySelectorAll("path").forEach((p) => p.setAttribute("d", path(pose, outlineAt(session, to), h)));

    // what it is lined up with: the place itself, and the line it stays on
    const a = session.aim(), line = !!a && s.held?.mode === "line" && !!a.line;
    if (a && a.line && line) {
      const k = (at[0] - a.at[0]) * a.line[0] + (at[1] - a.at[1]) * a.line[1], more = 26 * px, lo = Math.min(0, k) - more, hi = Math.max(0, k) + more;
      on("line", true)?.querySelectorAll("path").forEach((p) => p.setAttribute("d", path(pose, [[a.at[0] + a.line![0] * lo, a.at[1] + a.line![1] * lo], [a.at[0] + a.line![0] * hi, a.at[1] + a.line![1] * hi]], h, false)));
    } else on("line", false);
    const ag = on("aim", !!a); if (ag && a) { const q = screen(pose, a.at, h); ag.setAttribute("transform", `translate(${q.x} ${q.y})`); }

    const o = screen(pose, at, h);
    on("spot", true)?.setAttribute("transform", `translate(${o.x} ${o.y})`);
    for (const axis of ["x", "y"] as Axis[]) {
      const g = part(axis); if (!g) continue;
      const l = AXES[axis].line, b = screen(pose, [at[0] + l[0] * px * 100, at[1] + l[1] * px * 100], h), len = Math.hypot(b.x - o.x, b.y - o.y), flat = len < 14;
      // seen end on there is no direction on the screen to drag along
      g.style.display = flat ? "none" : "";
      g.setAttribute("transform", `translate(${o.x} ${o.y}) rotate(${(Math.atan2(b.y - o.y, b.x - o.x) * 180) / Math.PI})`);
    }
    // the ring lies on the board; edge on it is a line, and there is nothing to turn by
    const n = pose.frame.normal, look = vp.ray({ clientX: c.left + o.x - ox, clientY: c.top + o.y - oy }).direction, tilt = Math.abs(look.x * n[0] + look.y * n[1] + look.z * n[2]);
    const round = (rad: number): Pt => [at[0] + Math.cos(rad) * RING * px, at[1] - Math.sin(rad) * RING * px];
    const rg = on("ring", tilt > 0.2); if (rg) { const pts: Pt[] = []; for (let i = 0; i < 64; i++) pts.push(round((i / 64) * 2 * Math.PI)); rg.querySelectorAll("path").forEach((p) => p.setAttribute("d", path(pose, pts, h))); }
    const kg = on("knob", tilt > 0.2); if (kg) { const q = screen(pose, round((to.rot * Math.PI) / 180), h); kg.setAttribute("transform", `translate(${q.x} ${q.y})`); }

    // the numbers, while it is dragged
    const lg = on("label", !!s.dragging);
    if (lg && s.dragging) {
      const u = session.host.units(), text = lg.querySelector("text")!;
      text.textContent = s.dragging === "turn" ? formatAngle(to.rot, u) : s.dragging === "x" ? `X ${formatLength(at[0], u)}` : s.dragging === "y" ? `Y ${formatLength(at[1], u)}` : `X ${formatLength(at[0], u)}  Y ${formatLength(at[1], u)}`;
      lg.querySelector("rect")!.setAttribute("width", String(text.textContent.length * 7.2 + 14));
      lg.setAttribute("transform", `translate(${o.x + 16} ${o.y - 24})`);
    }
  };
  useEffect(() => {
    const f = () => paint.current();
    vp.onFrame.push(f);
    return () => { const i = vp.onFrame.indexOf(f); if (i >= 0) vp.onFrame.splice(i, 1); };
  }, [vp]);
  useEffect(() => { paint.current(); });

  // ---- the drags
  const angleAt = (ev: { clientX: number; clientY: number }, about: Pt): number | null => {
    const pose = session.pose(), to = session.getState().to; if (!pose || !to) return null;
    const ray = vp.ray(ev), p = throughFace(pose, to.side, vec(ray.origin), vec(ray.direction));
    return p && Math.hypot(p[0] - about[0], p[1] - about[1]) > 1e-6 ? (Math.atan2(about[1] - p[1], p[0] - about[0]) * 180) / Math.PI : null;
  };
  const down = (what: Drag["what"]) => (ev: React.PointerEvent<SVGGElement>) => {
    const pose = session.pose(), to = session.getState().to, at = session.at();
    if (ev.button !== 0 || !pose || !to || !at) return;
    let k: number | null = 0, angle: number | null = 0, slide: Slide | null = null;
    if (what === "part") { slide = startSlide(session, ev, throughFace(pose, to.side, vec(vp.ray(ev).origin), vec(vp.ray(ev).direction)) || at, faceHeight(pose, to.side)); if (!slide) return; }
    else if (what === "turn") angle = angleAt(ev, at);
    else { const ray = vp.ray(ev); k = alongLine(pose, faceHeight(pose, to.side), at, AXES[what].line, vec(ray.origin), vec(ray.direction)); }
    if (k === null || angle === null) return;
    ev.preventDefault(); ev.stopPropagation();
    ev.currentTarget.setPointerCapture(ev.pointerId);
    ev.currentTarget.dataset.dragging = "1";
    drag.current = { what, pointer: ev.pointerId, at, k, angle, rot: to.rot, ...(slide ? { slide } : {}) };
    session.setDragging(what);
  };
  const move = (ev: React.PointerEvent<SVGGElement>) => {
    const d = drag.current, pose = session.pose(), to = session.getState().to; if (!d || ev.pointerId !== d.pointer || !pose || !to) return;
    if (d.slide) { slideTo(session, d.slide, ev); return; }
    if (d.what === "turn") { const a = angleAt(ev, d.at); if (a !== null) session.setAngle(stopTurn(turn180(d.rot + a - d.angle), ev.altKey)); return; }
    const axis: Axis = d.what === "x" ? "x" : "y", i = axis === "x" ? 0 : 1, ray = vp.ray(ev);
    const k = alongLine(pose, faceHeight(pose, to.side), d.at, AXES[axis].line, vec(ray.origin), vec(ray.direction)); if (k === null) return;
    const v = stopAt(d.at[i] + k - d.k, session.step(), ev.altKey);
    if (i) session.setY(v); else session.setX(v);
  };
  const up = (ev: React.PointerEvent<SVGGElement>) => {
    const d = drag.current; if (!d || ev.pointerId !== d.pointer) return;
    drag.current = null;
    delete ev.currentTarget.dataset.dragging;
    try { ev.currentTarget.releasePointerCapture(ev.pointerId); } catch (x) { /* already let go */ }
    session.setDragging(null);
    vp.canvas.focus();
  };
  const grab = (what: Drag["what"]) => ({ onPointerDown: down(what), onPointerMove: move, onPointerUp: up, onPointerCancel: up });
  const shaft = `M${GAP} 0H${GAP + LENGTH - HEAD + 1}`, head = `M${GAP + LENGTH} 0l${-HEAD} ${-HEAD * 0.48}v${HEAD * 0.96}z`;
  const chip = (<><rect x={0} y={0} height={22} rx={4} fill="var(--ink)" /><text x={7} y={15} fontSize={12} fill="var(--paper)" className="mono" style={{ whiteSpace: "pre" }} /></>);
  return (
    <svg ref={svg} className="cad-move-handles absolute inset-0 w-full h-full pointer-events-none overflow-visible" aria-hidden="true" data-moving={st.part || undefined}>
      <g data-move-over style={{ display: "none" }}><path fill="var(--blue)" fillOpacity={0.12} stroke="var(--blue)" strokeWidth={1.5} strokeLinejoin="round" /><g>{chip}</g></g>
      <g data-move-was style={{ display: "none" }}><path fill="none" stroke="var(--paper)" strokeWidth={3} strokeOpacity={0.7} /><path fill="none" stroke="var(--ink-2)" strokeWidth={1} strokeDasharray="4 3" /></g>
      <g data-move-line style={{ display: "none" }}><path fill="none" stroke="var(--paper)" strokeWidth={3.5} strokeOpacity={0.8} /><path fill="none" stroke="var(--blue)" strokeWidth={1.25} strokeDasharray="12 3 2 3" /></g>
      <g data-move-now style={{ display: "none" }}><path fill="none" stroke="var(--paper)" strokeWidth={4} strokeOpacity={0.8} strokeLinejoin="round" /><path fill="none" stroke="var(--blue)" strokeWidth={1.75} strokeLinejoin="round" /></g>
      <g data-move-aim style={{ display: "none" }}><path d="M-7 0H7M0 -7V7" stroke="var(--paper)" strokeWidth={4} strokeLinecap="round" /><path d="M-7 0H7M0 -7V7" stroke="var(--blue)" strokeWidth={1.5} strokeLinecap="round" /></g>
      <g data-move-ring style={{ display: "none" }}><path fill="none" stroke="var(--paper)" strokeWidth={3} strokeOpacity={0.7} /><path fill="none" stroke="var(--blue)" strokeWidth={1} strokeOpacity={0.8} /></g>
      {(["x", "y"] as Axis[]).map((a) => (
        <g key={a} {...{ [`data-move-${a}`]: "" }} className="cad-drag-handle pointer-events-auto cursor-grab" style={{ display: "none" }} {...grab(a)}>
          <title>{`Drag along the board's ${a.toUpperCase()}. Hold Alt to drag without steps.`}</title>
          <rect x={GAP + 3} y={-11} width={LENGTH + 1} height={22} fill="transparent" />
          <path d={shaft} fill="none" strokeLinecap="round" stroke="var(--paper)" strokeWidth={6} /><path d={head} stroke="var(--paper)" strokeWidth={3} strokeLinejoin="round" fill="var(--paper)" />
          <path d={shaft} fill="none" strokeLinecap="round" stroke={AXES[a].color} strokeWidth={3} /><path d={head} fill={AXES[a].color} />
        </g>
      ))}
      <g data-move-knob className="cad-drag-handle pointer-events-auto cursor-grab" style={{ display: "none" }} {...grab("turn")}>
        <title>Drag to turn the part. Hold Alt to turn without steps.</title>
        <circle r={13} fill="transparent" /><circle r={7} fill="var(--blue)" stroke="var(--paper)" strokeWidth={2} />
      </g>
      <g data-move-spot className="cad-drag-handle pointer-events-auto cursor-grab" style={{ display: "none" }} {...grab("part")}>
        <title>Drag to slide the part along the board. Hold Alt to drag without steps.</title>
        <circle r={GAP + 4} fill="transparent" /><circle r={4} fill="var(--paper)" stroke="var(--blue)" strokeWidth={2} />
      </g>
      <g data-move-label style={{ display: "none" }}>{chip}</g>
    </svg>
  );
}
