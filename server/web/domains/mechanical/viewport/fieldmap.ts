// fieldmap.ts — a number per mesh vertex drawn as colour on the part studio's bodies: the simulation's stress,
// deflection and safety factor (simulation/session.ts), and the manufacturing checks' overhang, reach and web
// width (services/check-*.ts).  One ramp and one layer for all of them, so they read the same.
//
// The layer draws a coloured copy of each body's triangles over the body (it shares the body's index and
// normals; the colour comes from a ramp texture, by each vertex's place on it), so whatever else dresses the body (appearance, section, hidden parts) is left alone.  A body is
// coloured only while the mesh on screen is the one the numbers were worked out on (its `rev`, and the same
// vertex count); a vertex with no number (NaN: no material found, not a cut wall) takes a neutral grey.
// A deformed shape moves the copy's vertices from rest towards `deformed`; while it is moved, the body itself is
// not drawn (its edges would be at rest).
import * as THREE from "three";
import type { Viewport3D } from "../../../shared/viewport3d/viewport3d";
import type { ModelView } from "./modelview";

// ---------------------------------------------------------------- the ramp (canvas colours, not theme tokens)
/** Low to high: deep blue, blue, teal, green, yellow, red, as the usual stress plot, evenly bright enough to read. */
const STOPS: [number, number, number][] = [[0.17, 0.24, 0.62], [0.18, 0.5, 0.82], [0.21, 0.76, 0.71], [0.56, 0.82, 0.31], [0.95, 0.76, 0.18], [0.84, 0.19, 0.12]];
/** what a vertex with no number is drawn in */
export const NEUTRAL: [number, number, number] = [0.6, 0.6, 0.63];

/** The ramp's colour at t (0..1), linear RGB-ish components 0..1. */
export function ramp(t: number): [number, number, number] {
  const x = Math.max(0, Math.min(1, Number.isFinite(t) ? t : 0)) * (STOPS.length - 1);
  const i = Math.min(STOPS.length - 2, Math.floor(x)), f = x - i, a = STOPS[i], b = STOPS[i + 1];
  return [a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f, a[2] + (b[2] - a[2]) * f];
}
/** The ramp as a CSS colour, for the legend's canvas. */
export function rampCss(t: number): string { const c = ramp(t); return `rgb(${Math.round(c[0] * 255)},${Math.round(c[1] * 255)},${Math.round(c[2] * 255)})`; }
export const NEUTRAL_CSS = `rgb(${NEUTRAL.map((v) => Math.round(v * 255)).join(",")})`;

/** Where a value falls on the ramp: 0 at `min`, 1 at `max` (the other way round when `invert`: low is bad). */
export function rampAt(v: number, min: number, max: number, invert = false, steps = 0): number {
  let t = max > min ? (v - min) / (max - min) : 0.5;
  t = Math.max(0, Math.min(1, t));
  if (steps > 1) t = Math.min(steps - 1, Math.floor(t * steps)) / (steps - 1);
  return invert ? 1 - t : t;
}

/** One RGB triple per value (sRGB components, for a vertex colour attribute that three.js reads as linear). */
export function fieldColors(values: ArrayLike<number>, min: number, max: number, invert = false, steps = 0): Float32Array {
  const out = new Float32Array(values.length * 3);
  const lin = (c: number) => (c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4));
  for (let i = 0; i < values.length; i++) {
    const v = values[i];
    const c = Number.isFinite(v) ? ramp(rampAt(v, min, max, invert, steps)) : NEUTRAL;
    out[i * 3] = lin(c[0]); out[i * 3 + 1] = lin(c[1]); out[i * 3 + 2] = lin(c[2]);
  }
  return out;
}

/**
 * Where each value sits on the ramp texture (`rampTexture`), as a uv pair per value: the number is what is
 * interpolated across a triangle, not its colour, so a triangle that spans the range shows the ramp in order
 * rather than a blend of its corners.  NaN goes to the texture's neutral end.
 */
export function fieldUVs(values: ArrayLike<number>, min: number, max: number, invert = false, steps = 0): Float32Array {
  const out = new Float32Array(values.length * 2);
  for (let i = 0; i < values.length; i++) {
    const v = values[i];
    out[i * 2] = Number.isFinite(v) ? rampAt(v, min, max, invert, steps) * RAMP_END : 1;
    out[i * 2 + 1] = 0.5;
  }
  return out;
}
/** the part of the ramp texture that is the ramp; the rest is the neutral colour */
const RAMP_TEXELS = 240, TEXELS = 256, RAMP_END = (RAMP_TEXELS - 0.5) / TEXELS;
/** The ramp as a 1D texture (sRGB), its last texels neutral; banded when `steps` is over 1. */
export function rampTexture(steps = 0): THREE.DataTexture {
  const data = new Uint8Array(TEXELS * 4);
  for (let i = 0; i < TEXELS; i++) {
    let c = NEUTRAL;
    if (i < RAMP_TEXELS) { let t = (i + 0.5) / TEXELS / RAMP_END; t = Math.min(1, t); if (steps > 1) t = Math.min(steps - 1, Math.floor(t * steps)) / (steps - 1); c = ramp(t); }
    data[i * 4] = Math.round(c[0] * 255); data[i * 4 + 1] = Math.round(c[1] * 255); data[i * 4 + 2] = Math.round(c[2] * 255); data[i * 4 + 3] = 255;
  }
  const tex = new THREE.DataTexture(data, TEXELS, 1, THREE.RGBAFormat);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.magFilter = steps > 1 ? THREE.NearestFilter : THREE.LinearFilter; tex.minFilter = tex.magFilter;
  tex.wrapS = THREE.ClampToEdgeWrapping; tex.needsUpdate = true;
  return tex;
}

/** The range of the finite values of several arrays ([0, 0] when there is none). */
export function finiteRange(arrays: readonly (ArrayLike<number> | null | undefined)[]): [number, number] {
  let lo = Infinity, hi = -Infinity;
  for (const a of arrays) if (a) for (let i = 0; i < a.length; i++) { const v = a[i]; if (Number.isFinite(v)) { if (v < lo) lo = v; if (v > hi) hi = v; } }
  return lo <= hi ? [lo, hi] : [0, 0];
}

/** Round tick values between min and max for a legend (about `count`). */
export function legendTicks(min: number, max: number, count = 5): number[] {
  if (!(max > min)) return [min];
  const raw = (max - min) / Math.max(1, count - 1), mag = Math.pow(10, Math.floor(Math.log10(raw)));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((s) => s >= raw) || raw;
  const out: number[] = [];
  for (let v = Math.ceil(min / step) * step; v <= max + step * 1e-6; v += step) out.push(Math.abs(v) < step * 1e-9 ? 0 : v);
  return out;
}

// ---------------------------------------------------------------- the layer
export interface FieldBody { body: string; rev: number; values?: Float32Array | null; deformed?: Float32Array | null }
export interface FieldPaint {
  bodies: readonly FieldBody[];
  min: number; max: number;
  /** low is bad (a safety factor, a web width): the ramp runs red to blue */
  invert?: boolean;
  /** bands instead of a smooth ramp (0: smooth) */
  steps?: number;
}

interface Copy { body: string; rev: number; mesh: THREE.Mesh; rest: Float32Array; deformed: Float32Array | null; position: THREE.BufferAttribute }

export class FieldLayer {
  readonly group = new THREE.Group();
  private paint: FieldPaint | null = null;
  private copies = new Map<string, Copy>();
  private material = new THREE.MeshStandardMaterial({ side: THREE.DoubleSide, roughness: 0.62, metalness: 0, polygonOffset: true, polygonOffsetFactor: -1, polygonOffsetUnits: -1 });
  private textures = new Map<number, THREE.DataTexture>();
  /** how far the copies are moved towards `deformed` */
  private amount = 0;
  private animating = 0;
  private hiddenBodies = new Set<string>();
  /** the bodies that are coloured now, as `body@rev` (for tests and the legend) */
  shown: string[] = [];

  /** `restore` puts the bodies' own display back after the layer hid them (appearance-display's apply). */
  constructor(readonly view: ModelView, readonly viewport: Viewport3D, private readonly restore: () => void) {
    this.group.name = "field-map";
    viewport.scene.add(this.group);
    view.onBodies.push(() => this.rebuild());
  }

  /** Colour the bodies by these numbers (null: draw them as they are). */
  set(paint: FieldPaint | null): void { this.paint = paint; this.rebuild(); }

  /** How far the copy is moved towards the deformed shape: 0 at rest, 1 deformed (−1 the other way, for a mode). */
  setDeform(t: number): void {
    this.amount = t;
    this.place();
  }
  get deform(): number { return this.amount; }

  /** Swing between −1 and 1, about once a second and a half (a mode shape); off leaves it at `rest`. */
  setAnimate(on: boolean, rest = 1): void {
    if (on === !!this.animating) { if (!on) this.setDeform(rest); return; }
    if (!on) { cancelAnimationFrame(this.animating); this.animating = 0; this.setDeform(rest); return; }
    const t0 = performance.now();
    const step = () => { this.amount = Math.sin(((performance.now() - t0) / 1600) * Math.PI * 2); this.place(); this.animating = requestAnimationFrame(step); };
    this.animating = requestAnimationFrame(step);
  }
  get animated(): boolean { return !!this.animating; }

  /** Build the coloured copies again for the bodies on screen (after a regeneration, or new numbers). */
  rebuild(): void {
    for (const c of this.copies.values()) { this.group.remove(c.mesh); c.mesh.geometry.dispose(); }
    this.copies.clear();
    this.shown = [];
    const p = this.paint;
    if (p) {
      const steps = p.steps && p.steps > 1 ? p.steps : 0;
      if (!this.textures.has(steps)) this.textures.set(steps, rampTexture(steps));
      const tex = this.textures.get(steps)!;
      if (this.material.map !== tex) { this.material.map = tex; this.material.needsUpdate = true; }
    }
    if (p) for (const fb of p.bodies) {
      const o = this.view.bodyObjects(fb.body); if (!o || !o.result.mesh || !fb.values) continue;
      const m = o.result.mesh, n = m.positions.length / 3;
      // the numbers belong to the mesh at `rev`: a body rebuilt since keeps its own look
      if (o.result.rev !== fb.rev || fb.values.length !== n) continue;
      const g = new THREE.BufferGeometry();
      const position = new THREE.BufferAttribute(new Float32Array(m.positions), 3);
      position.setUsage(THREE.DynamicDrawUsage);
      g.setAttribute("position", position);
      g.setAttribute("normal", o.mesh.geometry.getAttribute("normal"));
      g.setIndex(o.mesh.geometry.getIndex());
      g.setAttribute("uv", new THREE.BufferAttribute(fieldUVs(fb.values, p.min, p.max, p.invert, p.steps), 2));
      g.computeBoundingSphere();
      const mesh = new THREE.Mesh(g, this.material);
      mesh.raycast = () => {};   // picking goes to the body underneath
      mesh.renderOrder = 1;
      mesh.userData.field = fb.body;
      this.group.add(mesh);
      this.copies.set(fb.body, { body: fb.body, rev: fb.rev, mesh, rest: m.positions, deformed: fb.deformed && fb.deformed.length === m.positions.length ? fb.deformed : null, position });
      this.shown.push(`${fb.body}@${fb.rev}`);
    }
    this.place();
  }

  /** Move the copies, follow the bodies' visibility and clipping, and hide a body while its copy is moved. */
  private place(): void {
    const moved = new Set<string>();
    for (const c of this.copies.values()) {
      const o = this.view.bodyObjects(c.body);
      c.mesh.visible = !!o && o.group.visible;
      const mat = o ? (Array.isArray(o.mesh.material) ? o.mesh.material[0] : o.mesh.material) : null;
      this.material.clippingPlanes = mat && mat.clippingPlanes ? mat.clippingPlanes : null;
      const a = c.position.array as Float32Array, t = this.amount;
      if (c.deformed && t !== 0) {
        for (let i = 0; i < a.length; i++) a[i] = c.rest[i] + (c.deformed[i] - c.rest[i]) * t;
        moved.add(c.body);
      } else a.set(c.rest);
      c.position.needsUpdate = true;
      c.mesh.geometry.computeBoundingSphere();
    }
    // the body's own triangles and edges stay at rest: while the copy is moved they are not drawn
    let restore = false;
    for (const id of this.hiddenBodies) if (!moved.has(id)) restore = true;
    for (const id of moved) { const o = this.view.bodyObjects(id); if (o) { o.mesh.visible = false; o.edges.visible = false; } }
    this.hiddenBodies = moved;
    if (restore) this.restore();
    this.viewport.invalidate();
  }

  /** Called when something else re-dressed the bodies: hide again what is moved. */
  reapplyHidden(): void { for (const id of this.hiddenBodies) { const o = this.view.bodyObjects(id); if (o) { o.mesh.visible = false; o.edges.visible = false; } } }

  dispose(): void {
    if (this.animating) cancelAnimationFrame(this.animating);
    this.animating = 0;
    this.paint = null; this.rebuild();
    this.viewport.scene.remove(this.group);
    this.material.dispose();
    for (const t of this.textures.values()) t.dispose();
  }
}
