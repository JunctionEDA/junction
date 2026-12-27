// compare/scene.ts — placed solids in a viewport of their own, each in a colour and an opacity: what the
// Compare window's assembly view and the History drawer's earlier version are drawn with.  Nothing can be
// picked or moved; the view turns, pans and zooms as every viewport does.
import * as THREE from "three";
import { edgeColor, edgeLineMaterial, shadeEdges, studioSurface } from "../../../shared/viewport3d/look";
import { Viewport3D, tokenColor, type CameraState } from "../../../shared/viewport3d/viewport3d";
import type { BodyMesh } from "../../mechanical/api";

export interface PlacedSolid {
  mesh: BodyMesh;
  /** where it stands: the rows of a 3 × 4 matrix; null: where the mesh is */
  transform: readonly number[] | null;
  /** which group it belongs to: `paint` colours and fades by it */
  group: string;
}
export interface GroupPaint { color: THREE.Color; opacity: number }

interface Drawn { solid: PlacedSolid; mesh: THREE.Mesh; edges: THREE.LineSegments }

export class PlacedScene {
  readonly viewport: Viewport3D;
  private drawn: Drawn[] = [];
  private shared = new Map<BodyMesh, { g: THREE.BufferGeometry; e: THREE.BufferGeometry }>();
  private fitted = false;
  private painter: (group: string, dark: boolean) => GroupPaint | null = () => null;

  constructor(host: HTMLElement, camera?: CameraState) {
    this.viewport = new Viewport3D(host);
    if (camera) { this.viewport.setCameraState(camera, false); this.fitted = true; }
    this.viewport.onTheme.push(() => this.repaint());
  }

  private geometry(m: BodyMesh): { g: THREE.BufferGeometry; e: THREE.BufferGeometry } {
    let s = this.shared.get(m);
    if (!s) {
      const g = new THREE.BufferGeometry();
      g.setAttribute("position", new THREE.BufferAttribute(m.positions, 3));
      g.setAttribute("normal", new THREE.BufferAttribute(m.normals, 3));
      g.setIndex(new THREE.BufferAttribute(m.indices, 1));
      const e = new THREE.BufferGeometry(); e.setAttribute("position", new THREE.BufferAttribute(m.edges.positions, 3));
      shadeEdges(e, m);
      s = { g, e }; this.shared.set(m, s);
    }
    return s;
  }

  private clear(): void {
    for (const d of this.drawn) { this.viewport.scene.remove(d.mesh, d.edges); (d.mesh.material as THREE.Material).dispose(); (d.edges.material as THREE.Material).dispose(); }
    this.drawn = [];
  }

  /** Show these solids.  The view is framed on them the first time there is something to frame. */
  set(solids: readonly PlacedSolid[]): void {
    this.clear();
    const used = new Set<BodyMesh>();
    for (const solid of solids) {
      if (!solid.mesh || !solid.mesh.indices || !solid.mesh.indices.length) continue;
      used.add(solid.mesh);
      const { g, e } = this.geometry(solid.mesh);
      const mesh = new THREE.Mesh(g, studioSurface(new THREE.MeshStandardMaterial({ side: THREE.DoubleSide, transparent: true, polygonOffset: true, polygonOffsetFactor: 1, polygonOffsetUnits: 1 })));
      const edges = new THREE.LineSegments(e, edgeLineMaterial({ transparent: true }));
      mesh.userData.fit = true;
      const t = solid.transform;
      if (t && t.length === 12) for (const o of [mesh, edges]) { o.matrixAutoUpdate = false; o.matrix.set(t[0], t[1], t[2], t[3], t[4], t[5], t[6], t[7], t[8], t[9], t[10], t[11], 0, 0, 0, 1); o.matrixWorldNeedsUpdate = true; }
      this.viewport.scene.add(mesh, edges);
      this.drawn.push({ solid, mesh, edges });
    }
    for (const [m, s] of Array.from(this.shared)) if (!used.has(m)) { s.g.dispose(); s.e.dispose(); this.shared.delete(m); }
    this.viewport.scene.updateMatrixWorld(true);
    this.repaint();
    if (!this.fitted && this.drawn.length) { this.fitted = true; this.viewport.fit(undefined, false); }
  }

  /** How each group is drawn (null: not at all).  Called again when the theme changes. */
  paint(painter: (group: string, dark: boolean) => GroupPaint | null): void { this.painter = painter; this.repaint(); }

  private repaint(): void {
    const dark = tokenColor("--paper").getHSL({ h: 0, s: 0, l: 0 }).l < 0.5;
    for (const d of this.drawn) {
      const p = this.painter(d.solid.group, dark);
      const shown = !!p && p.opacity > 0.01;
      d.mesh.visible = shown; d.edges.visible = shown;
      if (!p) continue;
      const m = d.mesh.material as THREE.MeshStandardMaterial;
      m.color.copy(p.color); m.opacity = p.opacity; m.depthWrite = p.opacity > 0.98;
      const e = d.edges.material as THREE.LineBasicMaterial;
      e.color.copy(edgeColor(dark)); e.opacity = p.opacity;
    }
    this.viewport.invalidate();
  }

  dispose(): void { this.clear(); for (const s of this.shared.values()) { s.g.dispose(); s.e.dispose(); } this.shared.clear(); this.viewport.dispose(); }
}
