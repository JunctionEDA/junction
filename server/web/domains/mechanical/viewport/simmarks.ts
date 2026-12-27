// simmarks.ts — what a study or a check says about the model, drawn in it: arrows for forces, pressures and
// gravity, a turning arrow for a moment, a symbol on held faces, and labelled dots at the extremes (the largest
// stress, the largest deflection) or at a finding.  Faces are found by their stable names on the meshes on
// screen; a face that is gone draws nothing.  Labels are small DOM tags over the canvas, placed every frame.
import * as THREE from "three";
import { dotMaterial } from "../../../shared/viewport3d/look";
import { tokenColor as viewColor } from "../../../shared/viewport3d/viewport3d";
import type { Viewport3D } from "../../../shared/viewport3d/viewport3d";
import type { Vec3 } from "../core/geometry";
import type { ModelView } from "./modelview";

export interface MarkFace { body: string; name: string }
export type Mark =
  /** a force (or bearing load) spread over faces: one arrow per face, ending on it */
  | { kind: "force"; faces: MarkFace[]; dir: Vec3 }
  /** a pressure: arrows into each face */
  | { kind: "pressure"; faces: MarkFace[] }
  /** a moment about the faces' centre: an arrow along the axis with a turning ring */
  | { kind: "moment"; faces: MarkFace[]; axis: Vec3 }
  /** gravity on every part: one arrow beside the model */
  | { kind: "gravity"; dir: Vec3 }
  /** a held face: fixed (a cone into the face), sliding (a ring on it), held in one direction (a double arrow) */
  | { kind: "held"; type: "fixed" | "sliding" | "direction"; faces: MarkFace[]; dir?: Vec3 }
  /** a dot with a tag */
  | { kind: "dot"; at: Vec3; label: string; tone?: "mark" | "ink" };

/** Where a face is: its area-weighted centre and mean outward normal on the mesh on screen, or null. */
export function faceFrame(view: ModelView, f: MarkFace): { centre: THREE.Vector3; normal: THREE.Vector3 } | null {
  const o = view.bodyObjects(f.body), m = o?.result.mesh; if (!m) return null;
  const i = m.faces.names.indexOf(f.name); if (i < 0 || !m.faces.count[i]) return null;
  const c = new THREE.Vector3(), n = new THREE.Vector3(), a = new THREE.Vector3(), b = new THREE.Vector3(), d = new THREE.Vector3(), e1 = new THREE.Vector3(), e2 = new THREE.Vector3();
  let area = 0;
  for (let k = m.faces.start[i], end = k + m.faces.count[i]; k + 2 < end; k += 3) {
    const p = m.positions, i0 = m.indices[k] * 3, i1 = m.indices[k + 1] * 3, i2 = m.indices[k + 2] * 3;
    a.set(p[i0], p[i0 + 1], p[i0 + 2]); b.set(p[i1], p[i1 + 1], p[i1 + 2]); d.set(p[i2], p[i2 + 1], p[i2 + 2]);
    const cr = e1.subVectors(b, a).cross(e2.subVectors(d, a)), w = cr.length() / 2;
    if (!(w > 0)) continue;
    area += w; c.addScaledVector(a.add(b).add(d).multiplyScalar(1 / 3), w); n.add(cr);
  }
  if (!(area > 0)) return null;
  c.multiplyScalar(1 / area);
  if (n.lengthSq() < 1e-18) n.set(0, 0, 1); else n.normalize();
  return { centre: c, normal: n };
}

export class MarkLayer {
  readonly group = new THREE.Group();
  private marks: Mark[] = [];
  private tags: { el: HTMLDivElement; at: THREE.Vector3 }[] = [];
  private tagHost: HTMLDivElement;
  private readonly onFrame = () => this.placeTags();

  constructor(readonly view: ModelView, readonly viewport: Viewport3D) {
    this.group.name = "field-marks";
    viewport.scene.add(this.group);
    this.tagHost = document.createElement("div");
    this.tagHost.className = "cad-field-tags absolute inset-0 pointer-events-none overflow-hidden z-[1]";
    viewport.host.appendChild(this.tagHost);
    viewport.onFrame.push(this.onFrame);
    viewport.onTheme.push(() => this.draw());
    view.onBodies.push(() => this.draw());
  }

  set(marks: readonly Mark[]): void { this.marks = marks.slice(); this.draw(); }

  private clear(): void {
    for (const o of this.group.children.slice()) {
      this.group.remove(o);
      o.traverse((x) => { const m = x as THREE.Mesh; if (m.geometry) m.geometry.dispose(); const mat = m.material as THREE.Material | undefined; if (mat && mat.dispose) mat.dispose(); });
    }
    for (const t of this.tags) t.el.remove();
    this.tags = [];
  }

  private draw(): void {
    this.clear();
    if (!this.marks.length) { this.viewport.invalidate(); return; }
    const box = this.view.bodiesBox(), size = box.isEmpty() ? 50 : Math.max(5, box.getSize(new THREE.Vector3()).length());
    const L = size * 0.11;
    const load = viewColor("--ink"), held = viewColor("--teal"), mark = viewColor("--mark");
    const arrow = (tip: THREE.Vector3, dir: THREE.Vector3, len: number, color: THREE.Color) => {
      const d = dir.clone().normalize(); if (d.lengthSq() < 0.5) return;
      const from = tip.clone().addScaledVector(d, -len);
      const h = new THREE.ArrowHelper(d, from, len, color.getHex(), len * 0.28, len * 0.14);
      for (const c of h.children) { const m = (c as THREE.Mesh).material as THREE.Material; m.depthTest = false; m.transparent = true; (c as THREE.Object3D).renderOrder = 20; }
      this.group.add(h);
    };
    const faces = (list: MarkFace[]) => list.map((f) => faceFrame(this.view, f)).filter((x): x is { centre: THREE.Vector3; normal: THREE.Vector3 } => !!x);
    for (const m of this.marks) {
      if (m.kind === "force") for (const f of faces(m.faces)) arrow(f.centre, new THREE.Vector3(...m.dir), L, load);
      else if (m.kind === "pressure") for (const f of faces(m.faces)) arrow(f.centre, f.normal.clone().negate(), L * 0.8, load);
      else if (m.kind === "moment") {
        const fs = faces(m.faces); if (!fs.length) continue;
        const c = fs.reduce((s, f) => s.add(f.centre), new THREE.Vector3()).multiplyScalar(1 / fs.length);
        const ax = new THREE.Vector3(...m.axis).normalize(); if (ax.lengthSq() < 0.5) continue;
        arrow(c.clone().addScaledVector(ax, L), ax, L, load);
        // a ring three quarters round the axis, with a head at its end: the way it turns
        const u = Math.abs(ax.z) < 0.9 ? new THREE.Vector3(0, 0, 1).cross(ax).normalize() : new THREE.Vector3(1, 0, 0).cross(ax).normalize(), v = ax.clone().cross(u);
        const r = L * 0.35, at = c.clone().addScaledVector(ax, L * 0.6), pts: THREE.Vector3[] = [];
        for (let i = 0; i <= 36; i++) { const a = (i / 36) * Math.PI * 1.5; pts.push(at.clone().addScaledVector(u, Math.cos(a) * r).addScaledVector(v, Math.sin(a) * r)); }
        const ring = new THREE.Line(new THREE.BufferGeometry().setFromPoints(pts), new THREE.LineBasicMaterial({ color: load, depthTest: false, transparent: true }));
        ring.renderOrder = 20; this.group.add(ring);
        const end = pts[pts.length - 1], tangent = end.clone().sub(pts[pts.length - 2]).normalize();
        arrow(end.clone().addScaledVector(tangent, r * 0.5), tangent, r * 0.5, load);
      } else if (m.kind === "gravity") {
        const d = new THREE.Vector3(...m.dir); if (d.lengthSq() < 1e-12) continue;
        const c = box.isEmpty() ? new THREE.Vector3() : box.getCenter(new THREE.Vector3());
        // beside the model, so it is not hidden inside it
        const side = box.isEmpty() ? 0 : box.getSize(new THREE.Vector3()).x * 0.5 + L * 0.6;
        arrow(c.clone().add(new THREE.Vector3(side, 0, 0)).addScaledVector(d.clone().normalize(), L * 0.75), d, L * 1.5, load);
        this.tag(c.clone().add(new THREE.Vector3(side, 0, 0)).addScaledVector(d.clone().normalize(), -L * 0.85), "g", "ink");
      } else if (m.kind === "held") {
        for (const f of faces(m.faces)) {
          const s = L * 0.32;
          if (m.type === "fixed") {
            // a cone standing on the face, point first: "held here"
            const g = new THREE.ConeGeometry(s * 0.45, s, 12); g.translate(0, -s / 2, 0);
            const cone = new THREE.Mesh(g, new THREE.MeshBasicMaterial({ color: held, depthTest: false, transparent: true, opacity: 0.9 }));
            cone.position.copy(f.centre); cone.quaternion.setFromUnitVectors(new THREE.Vector3(0, -1, 0), f.normal);
            cone.renderOrder = 20; this.group.add(cone);
            const base = new THREE.Mesh(new THREE.CylinderGeometry(s * 0.7, s * 0.7, s * 0.08, 16), new THREE.MeshBasicMaterial({ color: held, depthTest: false, transparent: true, opacity: 0.9 }));
            base.position.copy(f.centre).addScaledVector(f.normal, s * 1.05); base.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), f.normal);
            base.renderOrder = 20; this.group.add(base);
          } else if (m.type === "sliding") {
            // a roller on the face: it may slide along it
            const ball = new THREE.Mesh(new THREE.SphereGeometry(s * 0.35, 14, 10), new THREE.MeshBasicMaterial({ color: held, depthTest: false, transparent: true, opacity: 0.9 }));
            ball.position.copy(f.centre).addScaledVector(f.normal, s * 0.35); ball.renderOrder = 20; this.group.add(ball);
          } else {
            const d = m.dir ? new THREE.Vector3(...m.dir).normalize() : f.normal.clone();
            arrow(f.centre.clone().addScaledVector(d, s * 1.2), d, s * 1.2, held);
            arrow(f.centre.clone().addScaledVector(d, -s * 1.2), d.clone().negate(), s * 1.2, held);
          }
        }
      } else if (m.kind === "dot") {
        const p = new THREE.Points(new THREE.BufferGeometry().setFromPoints([new THREE.Vector3(...m.at)]), dotMaterial(m.tone === "ink" ? load : mark, 11));
        p.renderOrder = 21; p.raycast = () => {};
        (p.material as THREE.PointsMaterial).depthTest = false;
        this.group.add(p);
        this.tag(new THREE.Vector3(...m.at), m.label, m.tone || "mark");
      }
    }
    this.group.traverse((o) => { o.raycast = () => {}; });
    this.placeTags();
    this.viewport.invalidate();
  }

  private tag(at: THREE.Vector3, text: string, _tone: "mark" | "ink"): void {
    const el = document.createElement("div");
    el.className = "cad-field-tag absolute left-0 top-0 whitespace-nowrap px-1 leading-[16px] text-xs mono bg-panel text-ink border border-line shadow-sm";
    el.textContent = text;
    el.dataset.fieldTag = text;
    this.tagHost.appendChild(el);
    this.tags.push({ el, at });
  }
  private placeTags(): void {
    for (const t of this.tags) {
      const p = this.viewport.project(t.at);
      t.el.style.transform = `translate(${Math.round(p.x + 8)}px, ${Math.round(p.y - 8)}px)`;
    }
  }

  dispose(): void {
    this.marks = []; this.clear();
    const i = this.viewport.onFrame.indexOf(this.onFrame); if (i >= 0) this.viewport.onFrame.splice(i, 1);
    this.tagHost.remove();
    this.viewport.scene.remove(this.group);
  }
}
