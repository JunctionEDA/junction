// ViewCubeControl.tsx — the view cube in the top right corner of the viewport (R3): it turns with the model, says
// which way is up, and is the quickest way to a standard view.  Drawn flat in Junction's chrome: theme tokens, 1px
// hairlines, Plex labels, the accent under the pointer as in a menu, KiCad's axis colours; no bevelled shading.
//
//   a face, an edge or a corner        look at the model from there (animated); the region under the pointer lights up
//   the four triangles around it       turn the view 90° about the screen's horizontal or vertical axis
//   the two curved arrows above it     roll the view 90° about the line of sight (left: counter-clockwise)
//   a drag on the cube                 turns the view, as a right drag in the viewport does
//   the house at its top left          the home view (Home): the opening view, zoomed to fit
//   ← → at its bottom left             the camera's previous and next view (Alt+← →; viewport/camhistory.ts)
//   the cube with ▼ below it           the view menu: the standard views, zoom, projection, display mode,
//                                      section view, planes, named views, and how the scene is drawn (the
//                                      ground shadow, the contact shading, the drift after an orbit: this
//                                      person's, shared/viewport3d/viewprefs.ts)
//
// The cube is page elements turned with CSS 3D (not part of the WebGL scene), so the browser hit-tests it and
// every region is a button: 6 faces, 12 bevelled edges and 8 corner facets, each `data-from` the direction it
// looks from (a face also `data-view`: top, front, …, and `data-face`).  The shading follows the camera, every
// frame, from the region's normal, in three flat steps.  The axis triad (X red, Y green, Z blue: KiCad's 3D viewer's)
// is drawn over the cube from its back bottom left corner.  Front is −Y, Right +X, Top +Z: the part studio's frame (core/geometry.ts).
//
// This is the cube on any Viewport3D, with the standard views, zoom to fit and the projection in its menu (an
// assembly mounts it through api.ts); ViewCube.tsx is the part studio's, whose menu has the rest.
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import * as THREE from "three";
import { cx } from "../../../shared/util";
import { tokenColor, type Viewport3D } from "../../../shared/viewport3d/viewport3d";
import { getViewPrefs, setViewPrefs, subscribeViewPrefs } from "../../../shared/viewport3d/viewprefs";
import { viewCss, viewDark } from "../../../shared/viewport3d/look";
import { cameraHistory } from "../viewport/camhistory";
import { MenuPanel, type MenuRow } from "./Menu";
import { tipHandlers } from "./Tip";
import { ALT, BIG_STEP, MOD, NUMBERED_VIEWS, STEP, goHome, viewShortcut } from "./viewkeys";

/** The whole control, the cube's edge, how deep its bevels are (CSS pixels), and where its middle is in the control. */
const BOX = 184, SIZE = 88, BEVEL = 6, MID: [number, number] = [BOX / 2, BOX / 2 + 4];
const H = SIZE / 2, F = H - BEVEL;
/**
 * How far a corner's or an edge's zone reaches into each face it touches (pixels from the face's border): a
 * corner is not only its little bevel but the square of each of its three faces next to it, and an edge is its
 * bevel and a strip of each of its two faces, so the eight corners are as easy to hit as the faces.  With the bevel,
 * a corner's zone reaches BEVEL + ZONE = 25 px into each face from the cube's border (over a quarter of the face's
 * edge), an edge's strip as deep; what is left of a face, its middle, is the face's own (a 2 × (F − ZONE) = 42 px
 * square, nearly half the face).
 */
const ZONE = 18, G = F - ZONE;
/** How far the triad's arrows reach past the cube. */
const REACH = 6;

type V = [number, number, number];
const add = (a: V, b: V, k = 1): V => [a[0] + b[0] * k, a[1] + b[1] * k, a[2] + b[2] * k];
const mul = (a: V, k: number): V => [a[0] * k, a[1] * k, a[2] * k];
const dot = (a: V, b: V) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const crossV = (a: V, b: V): V => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const unit = (a: V): V => mul(a, 1 / Math.hypot(a[0], a[1], a[2]));
/** −0 is 0: `from` is a key and an attribute. */
const clean = (a: V): V => a.map((v) => (v === 0 ? 0 : v)) as V;

/** The faces: which way each looks (its outward normal), and the model directions of its text's right and down. */
const FACES: { view: string; label: string; n: V; right: V; down: V }[] = [
  { view: "top", label: "Top", n: [0, 0, 1], right: [1, 0, 0], down: [0, -1, 0] },
  { view: "bottom", label: "Bottom", n: [0, 0, -1], right: [1, 0, 0], down: [0, 1, 0] },
  { view: "front", label: "Front", n: [0, -1, 0], right: [1, 0, 0], down: [0, 0, -1] },
  { view: "back", label: "Back", n: [0, 1, 0], right: [-1, 0, 0], down: [0, 0, -1] },
  { view: "right", label: "Right", n: [1, 0, 0], right: [0, 1, 0], down: [0, 0, -1] },
  { view: "left", label: "Left", n: [-1, 0, 0], right: [0, -1, 0], down: [0, 0, -1] },
];
const AXES: V[] = [[1, 0, 0], [0, 1, 0], [0, 0, 1]];

/** One flat polygon of the cube, in model directions (pixels): its normal, its right, and how it is shaded. */
interface Piece {
  n: V; right: V; poly: V[];
  /** a bevel's two faces, for the shading across its strip */
  faces?: [V, V];
  /** the sides of a face's piece that are the face's border (drawn as a thin line): left, right, top, bottom */
  rim?: [boolean, boolean, boolean, boolean];
}
/** One clickable zone of the cube: a face's middle, an edge, or a corner; `from` is the direction it looks from. */
interface Region {
  key: string; kind: "face" | "edge" | "corner"; from: V; name: string;
  pieces: Piece[];
  face?: (typeof FACES)[number];
}

/** The name of the faces a direction is between: "Front Right Top" (front or back, then left or right, then top or bottom). */
function nameOf(from: V): string {
  const parts: string[] = [];
  for (const axis of [1, 0, 2]) if (from[axis]) parts.push(FACES.find((f) => f.n[axis] === Math.sign(from[axis]))!.label);
  return parts.join(" ");
}

function regions(): Region[] {
  const zones = new Map<string, Region>();
  const zone = (from: V): Region => {
    const f = clean(from), key = f.join(","), count = f.filter((v) => v !== 0).length;
    let r = zones.get(key);
    if (!r) {
      const kind = count === 1 ? "face" : count === 2 ? "edge" : "corner";
      const face = kind === "face" ? FACES.find((x) => x.n.join() === key) : undefined;
      r = { key: kind === "face" ? face!.view : (kind === "edge" ? "e" : "c") + key, kind, from: f, name: nameOf(f), pieces: [], face };
      zones.set(key, r);
    }
    return r;
  };
  // a face's flat part is nine pieces: its middle, a strip along each edge, a square at each corner
  const span = [[-F, -G], [-G, G], [G, F]];
  for (const f of FACES) {
    const c = mul(f.n, H);
    for (const iu of [-1, 0, 1]) for (const iw of [-1, 0, 1]) {
      const [u0, u1] = span[iu + 1], [w0, w1] = span[iw + 1];
      const poly: V[] = [[u0, w0], [u1, w0], [u1, w1], [u0, w1]].map(([u, w]) => add(add(c, f.right, u), f.down, w));
      zone(add(add(f.n, f.right, iu), f.down, iw)).pieces.push({ n: f.n, right: f.right, poly, rim: [iu < 0, iu > 0, iw < 0, iw > 0] });
    }
  }
  // an edge between two faces: a strip along the axis they share, bevelled at 45°; its ends belong to the corners
  for (let i = 0; i < 3; i++) for (let j = i + 1; j < 3; j++) for (const si of [1, -1]) for (const sj of [1, -1]) {
    const a = mul(AXES[i], si), b = mul(AXES[j], sj), e = AXES[3 - i - j], n = unit(add(a, b));
    for (const [k, [e0, e1]] of span.entries()) {
      const poly: V[] = [add(add(mul(a, H), b, F), e, e0), add(add(mul(a, H), b, F), e, e1), add(add(mul(a, F), b, H), e, e1), add(add(mul(a, F), b, H), e, e0)];
      zone(add(add(a, b), e, k - 1)).pieces.push({ n, right: e, poly, faces: [a, b] });
    }
  }
  // a corner's own bevel: the triangle where three bevels meet
  for (const sx of [1, -1]) for (const sy of [1, -1]) for (const sz of [1, -1]) {
    const s: V = [sx, sy, sz];
    const poly: V[] = [0, 1, 2].map((k) => s.map((v, m) => v * (m === k ? H : F)) as V);
    zone(s).pieces.push({ n: unit(s), right: unit(add(poly[1], poly[0], -1)), poly });
  }
  // faces first, then edges, then corners (the order the tests and the screen reader meet them)
  const rank = { face: 0, edge: 1, corner: 2 };
  return Array.from(zones.values()).sort((x, y) => rank[x.kind] - rank[y.kind]);
}
const REGIONS = regions();

/**
 * The CSS that puts a flat polygon of the cube in place: the element's box, its matrix (its right, its down —
 * right × normal, which the page's flipped y turns into the outward side — the normal, and its top left corner),
 * and the clip to the polygon.  `grow` widens it a little past its outline, so that two pieces side by side leave
 * no hairline between them; `lift` puts it that far in front of its plane (a face's name, over its pieces).
 */
function layout(r: { n: V; right: V; poly: V[] }, grow = 0.8, lift = 0): { width: number; height: number; transform: string; clip: string; down: V } {
  const down = crossV(r.right, r.n);
  const cu = r.poly.reduce((t, p) => t + dot(p, r.right), 0) / r.poly.length, cw = r.poly.reduce((t, p) => t + dot(p, down), 0) / r.poly.length;
  const uw = r.poly.map((p) => {
    const u = dot(p, r.right), w = dot(p, down), d = Math.hypot(u - cu, w - cw) || 1;
    return [u + ((u - cu) / d) * grow, w + ((w - cw) / d) * grow];
  });
  const u0 = Math.min(...uw.map((p) => p[0])), u1 = Math.max(...uw.map((p) => p[0])), w0 = Math.min(...uw.map((p) => p[1])), w1 = Math.max(...uw.map((p) => p[1]));
  const n = r.n, tl = add(add(mul(n, dot(r.poly[0], n) + lift), r.right, u0), down, w0);
  const transform = `matrix3d(${r.right.join(",")},0,${down.join(",")},0,${n.join(",")},0,${tl.join(",")},1)`;
  const clip = `polygon(${uw.map(([u, w]) => `${(u - u0).toFixed(2)}px ${(w - w0).toFixed(2)}px`).join(",")})`;
  return { width: u1 - u0, height: w1 - w0, transform, clip, down };
}

/** The standard view a zone gives, if it gives one: a face's, or the isometric view from the front right top corner. */
function zoneView(r: Region): (typeof NUMBERED_VIEWS)[number] | null {
  if (r.face) return r.face.view as (typeof NUMBERED_VIEWS)[number];
  return r.from.join(",") === "1,-1,1" ? "iso" : null;
}

/** Look at the model from the direction `from` (a face's normal, or the sum of two or three for an edge or corner). */
function lookFrom(viewport: Viewport3D, from: V): void {
  const dir = new THREE.Vector3(...from).negate();
  const flat = Math.abs(from[0]) < 1e-9 && Math.abs(from[1]) < 1e-9;
  viewport.lookAlong(dir, flat ? new THREE.Vector3(0, from[2] > 0 ? 1 : -1, 0) : new THREE.Vector3(0, 0, 1));
  viewport.canvas.focus();
}

/**
 * The cube's colours, from the theme: flat, as the rest of the chrome.  Its faces are the panel colour with a
 * faint tone by the way each faces the light (so the cube still reads as a cube), the bevels a step darker, the
 * borders 1px hairlines (--line-2), the names ink-2; the region under the pointer is filled with the accent and
 * its name is --on-accent, as the row under the pointer in a menu.
 */
function palette() {
  const panel = tokenColor("--panel"), bench = tokenColor("--bench"), dark = panel.getHSL({ h: 0, s: 0, l: 0 }).l < 0.5;
  const base = dark ? tokenColor("--paper").lerp(tokenColor("--line-2"), 0.35) : panel.clone().lerp(bench, 0.5);
  const rgb = (c: THREE.Color) => { const t = { r: 0, g: 0, b: 0 }; c.getRGB(t, THREE.SRGBColorSpace); return [t.r, t.g, t.b].map((v) => Math.round(v * 255)); };
  const css = (c: THREE.Color) => "#" + c.getHexString(THREE.SRGBColorSpace);
  // what stands on the backdrop itself (the arrows, the buttons, the triad) takes the backdrop's colours (look.ts)
  return { onView: viewCss("--ink-3"), onViewHover: viewCss("--ink"), viewDark: viewDark(), base: rgb(base), dark, hover: css(tokenColor("--accent")), onHover: css(tokenColor("--on-accent")), text: css(tokenColor("--ink-2")), edgeLine: css(tokenColor("--line-2")) };
}
const LIGHT = new THREE.Vector3(-0.35, 0.6, 0.72).normalize();
/** The menu button's fallback glyph, when the icon set has no "ui:view-cube". */
const ICON = '<path d="M12 3.500l7.500 4.200v8.600L12 20.500l-7.500-4.200V7.700z"/><path d="M4.500 7.700L12 12l7.500-4.300M12 12v8.500"/>';
/**
 * KiCad's 3D viewer's axis colours (3d-viewer/3d_rendering/opengl: X red, Y green, Z blue), a little brighter on
 * a dark backdrop (the studio backdrop in the dark theme) so the blue still reads.  Drawing on a canvas-like overlay, so literals.
 */
const AXIS_COLOR = { light: ["#d50000", "#008f00", "#0030e6"], dark: ["#ff4040", "#3fcf3f", "#5b7cff"] };

/** A row of the view menu: its label, whether it is ticked (null: an action), what it runs; `key` its shortcut, `why` why it cannot run now, `attr` its `data-view-item`. */
export type ViewMenuRow = (label: string, on: boolean | null, run: () => void, o?: { key?: string; why?: string | null; attr?: string; icon?: string }) => MenuRow;
/** What the view menu adds to the standard views, zoom to fit and the projection. */
export interface ViewMenuParts { row: ViewMenuRow; head: (text: string) => MenuRow }

export interface ViewCubeOptions {
  viewport: Viewport3D;
  /** zoom to fit (F) */
  fit: () => void;
  /** the projection as the editor keeps it (default: the viewport's own) */
  perspective?: boolean;
  setPerspective?: (on: boolean) => void;
  /** rows after "Zoom to fit" */
  zoom?: (m: ViewMenuParts) => MenuRow[];
  /** sections after the projection */
  more?: (m: ViewMenuParts) => MenuRow[];
  /** what the menu button's tooltip lists */
  hint?: string;
}

/** The view cube on a viewport: the cube, the triad, the arrows, the camera's back and forward, and the view menu. */
export function ViewCubeControl({ viewport, fit, perspective, setPerspective, zoom, more, hint }: ViewCubeOptions) {
  const cube = useRef<HTMLDivElement>(null);
  const triad = useRef<SVGSVGElement>(null);
  const els = useRef(new Map<string, HTMLElement>());
  const labels = useRef(new Map<string, HTMLElement>());
  const hovered = useRef<string | null>(null);
  const [hinted, setHinted] = useState<Region | null>(null);
  const paintRef = useRef<() => void>(() => {});
  const [menu, setMenu] = useState(false);
  const scenePrefs = useSyncExternalStore(subscribeViewPrefs, getViewPrefs);
  const [ownPersp, setOwnPersp] = useState(viewport.projection === "perspective");
  const persp = perspective ?? ownPersp;
  const setPersp = setPerspective ?? ((on: boolean) => { viewport.setProjection(on ? "perspective" : "orthographic"); setOwnPersp(on); });
  const history = cameraHistory(viewport);
  const steps = useSyncExternalStore((fn) => history.subscribe(fn), () => `${history.counts.back}/${history.counts.forward}`);
  const [back, ahead] = steps.split("/").map(Number);
  const [ink, setInk] = useState({ dark: false, on: "", hover: "" });

  // the cube follows the camera: its matrix is the camera's turn, with y flipped for the page (y runs down); each
  // region is toned for the way it faces now, and the triad is drawn over it
  useEffect(() => {
    let p = palette();
    const tellInk = () => setInk({ dark: p.viewDark, on: p.onView, hover: p.onViewHover });
    tellInk();
    const readTheme = () => { p = palette(); tellInk(); };
    const inv = new THREE.Quaternion(), nv = new THREE.Vector3();
    const paint = () => {
      const el = cube.current; if (!el) return;
      inv.copy(viewport.camera.quaternion).invert();
      const m = new THREE.Matrix4().makeRotationFromQuaternion(inv).elements;
      // model (x, y, z) → camera (x, y, z) → page (x, −y, z): negate the second row
      el.style.transform = `matrix3d(${m[0]},${-m[1]},${m[2]},0,${m[4]},${-m[5]},${m[6]},0,${m[8]},${-m[9]},${m[10]},0,0,0,0,1)`;
      // flat tones: three steps by facing, never a gradient
      const tone = (n: V, bevel: boolean): string => {
        const facing = Math.max(0, nv.set(...n).applyQuaternion(inv).dot(LIGHT));
        const k = (p.dark ? 0.9 : 0.94) + (p.dark ? 0.1 : 0.06) * Math.round(facing * 3) / 3 - (bevel ? 0.05 : 0);
        return `rgb(${p.base.map((c) => Math.round(Math.min(255, c * k))).join(",")})`;
      };
      for (const r of REGIONS) {
        const over = hovered.current === r.key;
        r.pieces.forEach((pc, i) => {
          const e = els.current.get(`${r.key}/${i}`); if (!e) return;
          e.style.background = over ? p.hover : tone(pc.n, !pc.rim);
          e.style.borderColor = p.edgeLine;
        });
      }
      for (const [view, e] of labels.current) e.style.color = hovered.current === view ? p.onHover : p.text;
      // the triad: from the back bottom left corner along +X, +Y and +Z, past the cube
      const svg = triad.current;
      if (svg) {
        const at = (q: V) => { nv.set(...q).applyQuaternion(inv); return [MID[0] + nv.x, MID[1] - nv.y]; };
        const o: V = [-H, H, -H], [ox, oy] = at(o);
        AXES.forEach((ax, i) => {
          const len = SIZE + REACH;
          const [x, y] = at(add(o, ax, len)), [lx, ly] = at(add(o, ax, len + 8));
          const line = svg.querySelector(`[data-axis="${i}"]`) as SVGLineElement | null, text = svg.querySelector(`[data-axis-label="${i}"]`) as SVGTextElement | null;
          if (line) { line.setAttribute("x1", ox.toFixed(1)); line.setAttribute("y1", oy.toFixed(1)); line.setAttribute("x2", x.toFixed(1)); line.setAttribute("y2", y.toFixed(1)); }
          if (text) { text.setAttribute("x", lx.toFixed(1)); text.setAttribute("y", ly.toFixed(1)); }
        });
      }
    };
    paintRef.current = paint;
    const theme = () => { readTheme(); paint(); };
    viewport.onFrame.push(paint);
    viewport.onTheme.push(theme);
    paint();
    return () => {
      for (const list of [viewport.onFrame, viewport.onTheme]) { const i = list.indexOf(list === viewport.onFrame ? paint : theme); if (i >= 0) list.splice(i, 1); }
    };
  }, [viewport]);
  useEffect(() => {
    if (!menu) return;
    const away = () => setMenu(false);
    document.addEventListener("pointerdown", away);
    return () => document.removeEventListener("pointerdown", away);
  }, [menu]);

  // a drag on the cube turns the view; a click that did not move is the region's
  const dragged = useRef<{ x: number; y: number; moved: boolean } | null>(null);
  const cubeDown = (ev: React.PointerEvent) => {
    if (ev.button !== 0) return;
    dragged.current = { x: ev.clientX, y: ev.clientY, moved: false };
    const move = (e: PointerEvent) => {
      const d = dragged.current; if (!d) return;
      const dx = e.clientX - d.x, dy = e.clientY - d.y;
      if (!d.moved && Math.hypot(dx, dy) < 4) return;
      d.moved = true; d.x = e.clientX; d.y = e.clientY;
      viewport.rotateBy(-dx * 0.012, -dy * 0.012, false);
    };
    const up = () => { document.removeEventListener("pointermove", move, true); document.removeEventListener("pointerup", up, true); setTimeout(() => { dragged.current = null; }, 0); };
    document.addEventListener("pointermove", move, true); document.addEventListener("pointerup", up, true);
  };
  const clicked = (r: Region) => { if (dragged.current && dragged.current.moved) return; lookFrom(viewport, r.from); };
  const hover = (r: Region | null) => { hovered.current = r ? r.key : null; setHinted(r); paintRef.current(); };
  // a zone is pieces in several planes (a corner: its bevel, the ends of three edges, a square of three faces), held
  // by one element that the pieces' hits bubble to; the browser hit-tests the pieces in 3D, so what is in front wins
  const region = (r: Region) => {
    const f = r.face;
    const label = f ? `${f.label} view` : `View from the ${r.name} ${r.kind}`;
    return (
      <div key={r.key} role="button" tabIndex={-1} aria-label={label} data-from={r.from.join(",")} data-region={r.kind} data-name={r.name}
        data-view={f ? f.view : undefined} data-face={f ? f.view : undefined}
        className="absolute left-0 top-0 outline-none [transform-style:preserve-3d]"
        onPointerEnter={() => hover(r)} onPointerLeave={() => { if (hovered.current === r.key) hover(null); }}
        onPointerDown={cubeDown} onClick={() => clicked(r)}>
        {r.pieces.map((pc, i) => {
          const l = layout(pc), rim = pc.rim;
          return (
            <div key={i} data-piece className="absolute left-0 top-0 pointer-events-auto cursor-pointer [backface-visibility:hidden] [transform-origin:0_0] border-solid border-transparent"
              style={{ width: l.width, height: l.height, transform: l.transform, clipPath: rim ? undefined : l.clip, borderWidth: rim ? [rim[2], rim[1], rim[3], rim[0]].map((on) => (on ? "1px" : "0")).join(" ") : 0 }}
              ref={(e) => { if (e) els.current.set(`${r.key}/${i}`, e); else els.current.delete(`${r.key}/${i}`); }} />
          );
        })}
      </div>
    );
  };
  // a face's name, in front of its pieces (it takes no clicks: the piece under it does)
  const faceLabel = (f: (typeof FACES)[number]) => {
    const c = mul(f.n, H), poly: V[] = [[-F, -F], [F, -F], [F, F], [-F, F]].map(([u, w]) => add(add(c, f.right, u), f.down, w));
    const l = layout({ n: f.n, right: f.right, poly }, 0, 0.6);
    return (
      <div key={"label-" + f.view} aria-hidden="true" data-face-label={f.view} className="absolute left-0 top-0 pointer-events-none [backface-visibility:hidden] [transform-origin:0_0] flex items-center justify-center text-[13px] font-medium leading-none"
        style={{ width: l.width, height: l.height, transform: l.transform }} ref={(e) => { if (e) labels.current.set(f.view, e); else labels.current.delete(f.view); }}>{f.label}</div>
    );
  };
  // what the arrows do is 90° at a time
  const Q = Math.PI / 2;
  const turn = (yaw: number, pitch: number, roll = 0) => () => { viewport.rotateBy(yaw * Q, pitch * Q, true, roll * Q); viewport.canvas.focus(); };
  const ARROW = "absolute appearance-none border-0 m-0 p-0 bg-transparent cursor-pointer text-[var(--cube-ink)] hover:text-[var(--cube-ink-hover)] flex items-center justify-center";
  const tri = (label: string, arrow: string, points: string, style: React.CSSProperties, yaw: number, pitch: number) => (
    <button type="button" tabIndex={-1} className={ARROW} style={{ width: 18, height: 18, ...style }} aria-label={label} data-turn={label} {...tipHandlers({ title: label, shortcut: `Shift+${arrow}`, hint: `Turns the view ${BIG_STEP}°. ${arrow} alone turns it ${STEP}°.` })} onClick={turn(yaw, pitch)}>
      <svg width="12" height="12" viewBox="0 0 14 14" aria-hidden="true"><polygon points={points} fill="currentColor" /></svg>
    </button>
  );
  const rollArrow = (label: string, ccw: boolean, style: React.CSSProperties) => (
    <button type="button" tabIndex={-1} className={ARROW} style={{ width: 24, height: 24, ...style }} aria-label={label} data-turn={label} {...tipHandlers({ title: label, shortcut: `${MOD}+Shift+${ccw ? "←" : "→"}`, hint: `Rolls the view ${BIG_STEP}° about the line of sight. ${MOD}+${ccw ? "←" : "→"} rolls it ${STEP}°.` })} onClick={turn(0, 0, ccw ? 1 : -1)}>
      <svg width="18" height="18" viewBox="0 0 22 22" aria-hidden="true" style={{ transform: ccw ? undefined : "scaleX(-1)" }}>
        <path d="M17.500 15.500A7.500 7.500 0 1 0 6 6.300" fill="none" stroke="currentColor" strokeWidth="1.600" strokeLinecap="square" />
        <polygon points="3,4.500 9.500,3.500 7,9.500" fill="currentColor" />
      </svg>
    </button>
  );
  // the camera's own history (R4): back and forward through the views it came to rest in, never the model's undo
  const camStep = (label: string, fwd: boolean, count: number) => (
    <button type="button" tabIndex={-1} className={cx("absolute appearance-none m-0 p-0 w-[22px] h-[22px] flex items-center justify-center bg-transparent border border-transparent text-[var(--cube-ink)] enabled:hover:border-accent enabled:hover:bg-tb-hover enabled:hover:text-ink disabled:opacity-40 cursor-pointer disabled:cursor-default")}
      style={{ left: fwd ? 26 : 2, bottom: 0 }} disabled={!count} aria-label={label} data-camera-step={fwd ? "forward" : "back"} data-camera-count={count}
      {...tipHandlers({ title: label, shortcut: `${ALT}+${fwd ? "→" : "←"}`, hint: count ? `${count} ${count === 1 ? "view" : "views"} ${fwd ? "ahead" : "back"}. The camera's own history: undo never moves it.` : undefined, why: count ? null : fwd ? "No later view" : "No earlier view yet" })}
      onClick={() => { if (fwd) history.forward(); else history.back(); viewport.canvas.focus(); }}>
      <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true" style={{ transform: fwd ? "scaleX(-1)" : undefined }}><path d="M13 8H3.500M7.500 3.500L3 8l4.500 4.500" fill="none" stroke="currentColor" strokeWidth="1.500" /></svg>
    </button>
  );

  const row: ViewMenuRow = (label, on, run, o = {}) => ({ label, run: () => { run(); viewport.canvas.focus(); }, key: o.key, why: o.why, attr: o.attr || label, checked: on === null ? undefined : !!on, icon: o.icon });
  const head = (text: string): MenuRow => ({ head: text });
  const STANDARD = [["iso", "Isometric"], ["front", "Front"], ["back", "Back"], ["left", "Left"], ["right", "Right"], ["top", "Top"], ["bottom", "Bottom"]] as const;
  const parts: ViewMenuParts = { row, head };
  const low = viewport.look.quality.level === "low" ? "Left out on this graphics hardware" : null;
  const rows: MenuRow[] = [
    head("Views"),
    ...STANDARD.map(([v, label]) => row(label, null, () => viewport.setView(v), { key: viewShortcut(v), attr: "std-" + v, icon: "view:" + v })),
    null, head("Camera"),
    row("Previous view", null, () => history.back(), { key: `${ALT}+←`, attr: "camera-back", why: back ? null : "No earlier view yet" }),
    row("Next view", null, () => history.forward(), { key: `${ALT}+→`, attr: "camera-forward", why: ahead ? null : "No later view" }),
    null, head("Zoom"),
    row("Home view", null, () => goHome(viewport, fit), { key: "Home", attr: "home" }),
    row("Zoom to fit", null, fit, { key: "F", attr: "fit", icon: "view:fit" }),
    ...(zoom ? zoom(parts) : []),
    null, head("Projection"),
    row("Orthographic", !persp, () => setPersp(false)),
    row("Perspective", persp, () => setPersp(true)),
    ...(more ? more(parts) : []),
    null, head("Scene"),
    row("KiCad 3D viewer background", scenePrefs.backdrop === "kicad", () => setViewPrefs({ backdrop: scenePrefs.backdrop === "kicad" ? "studio" : "kicad" }), { attr: "scene-backdrop" }),
    row("Ground shadow", scenePrefs.ground, () => setViewPrefs({ ground: !scenePrefs.ground }), { attr: "scene-ground", why: low }),
    row("Contact shading", scenePrefs.ao, () => setViewPrefs({ ao: !scenePrefs.ao }), { attr: "scene-contact", why: low }),
    row("Orbit inertia", scenePrefs.inertia, () => setViewPrefs({ inertia: !scenePrefs.inertia }), { attr: "scene-inertia" }),
  ];
  const axis = ink.dark ? AXIS_COLOR.dark : AXIS_COLOR.light;
  return (
    <div className="cad-viewcube v3-views absolute top-1 right-1 z-[2] select-none pointer-events-none [&_button]:pointer-events-auto [&_.cad-view-menu]:pointer-events-auto" style={{ width: BOX, height: BOX, ["--cube-ink" as string]: ink.on, ["--cube-ink-hover" as string]: ink.hover }} onPointerDown={(ev) => ev.stopPropagation()} data-projection={persp ? "perspective" : "orthographic"}>
      <div className="absolute" style={{ left: MID[0], top: MID[1], perspective: 1600 }}>
        <div ref={cube} className="[transform-style:preserve-3d]" data-cube data-size={SIZE} data-bevel={BEVEL} data-zone={ZONE}>{REGIONS.map(region)}{FACES.map(faceLabel)}</div>
      </div>
      <svg ref={triad} className="absolute inset-0 pointer-events-none overflow-visible" width={BOX} height={BOX} aria-hidden="true" data-triad>
        {AXES.map((_, i) => <line key={i} data-axis={i} stroke={axis[i]} strokeWidth="1.500" strokeLinecap="square" />)}
        {AXES.map((_, i) => <text key={i} data-axis-label={i} fill={axis[i]} fontSize="11" fontWeight="600" textAnchor="middle" dominantBaseline="central" style={{ fontFamily: "var(--mono)" }}>{"XYZ"[i]}</text>)}
      </svg>
      {hinted ? (
        // what a click will do, before it is done: the zone under the pointer, by name, with its key when it has one
        <div className="absolute right-1 flex items-center gap-2 h-6 px-2 rounded-md border border-line bg-panel shadow-panel text-sm text-ink whitespace-nowrap pointer-events-none" style={{ top: BOX - 2 }} data-cube-hint={hinted.key}>
          <span>{hinted.face ? `${hinted.face.label} view` : <><span className="font-medium">{hinted.name}</span> {hinted.kind}</>}</span>
          {zoneView(hinted) ? <span className="kbd">{viewShortcut(zoneView(hinted)!)}</span> : null}
        </div>
      ) : null}
      {tri("Turn up", "↑", "7,2 13,11 1,11", { left: MID[0] - 9, top: -2 }, 0, -1)}
      {tri("Turn down", "↓", "1,3 13,3 7,12", { left: MID[0] - 9, top: BOX - 19 }, 0, 1)}
      {tri("Turn left", "←", "2,7 11,1 11,13", { left: 2, top: MID[1] - 9 }, -1, 0)}
      {tri("Turn right", "→", "3,1 12,7 3,13", { left: BOX - 20, top: MID[1] - 9 }, 1, 0)}
      {rollArrow("Roll left", true, { left: 10, top: 6 })}
      {rollArrow("Roll right", false, { left: BOX - 34, top: 6 })}
      <button type="button" tabIndex={-1} className={ARROW + " border border-transparent hover:border-accent hover:bg-tb-hover"} style={{ left: 2, top: BOX - 50, width: 22, height: 22 }} aria-label="Home view" data-view-home
        {...tipHandlers({ title: "Home view", shortcut: "Home", hint: "The view the part studio opens in, zoomed to fit." })} onClick={() => { goHome(viewport, fit); viewport.canvas.focus(); }}>
        <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true"><path d="M2.500 7.500L8 2.500l5.500 5M4 6.500V13.500h3V10h2v3.500h3V6.500" fill="none" stroke="currentColor" strokeWidth="1.300" strokeLinejoin="round" /></svg>
      </button>
      {camStep("Previous view", false, back)}
      {camStep("Next view", true, ahead)}
      <button type="button" tabIndex={-1} className={cx("absolute appearance-none m-0 px-0.5 flex items-center gap-0.5 h-[22px] bg-transparent border cursor-pointer text-[var(--cube-ink)] hover:border-accent hover:bg-tb-hover hover:text-ink", menu ? "border-accent bg-tb-press text-ink" : "border-transparent")} style={{ right: 2, bottom: 0 }}
        aria-label="View options" aria-haspopup="menu" aria-expanded={menu} data-view-menu {...tipHandlers({ title: "View options", hint: hint || "Standard views, camera history, zoom to fit, projection." })} onClick={() => setMenu(!menu)}>
        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.400" strokeLinejoin="round" aria-hidden="true" dangerouslySetInnerHTML={{ __html: ICON }} />
        <svg width="7" height="7" viewBox="0 0 10 10" aria-hidden="true"><polygon points="1,3 9,3 5,8" fill="currentColor" /></svg>
      </button>
      {menu ? (
        <MenuPanel rows={rows} className="cad-view-menu absolute right-0 top-full mt-1 z-[50] w-64 max-h-[70vh]" itemAttr="data-view-item" label="View options" onClose={() => setMenu(false)} />
      ) : null}
    </div>
  );
}
