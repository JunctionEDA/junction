// camhistory.ts — where the camera has been, apart from the model's undo (R4): every view the camera came to rest
// in (after an orbit, a pan, a zoom, a standard view, a fit) is kept, and Alt+← / Alt+→ (the buttons beside the
// view cube) step back and forward through them, as a browser does through pages.  Going back never changes the
// model and undo never moves the camera.
//
// One history per Viewport3D, made the first time it is asked for (`cameraHistory(viewport)`), so the part studio
// and the assembly both have it through the view cube and the view keys.
import type { CameraState, Viewport3D } from "../../../shared/viewport3d/viewport3d";

/** How long the camera must stay still for a view to count as one it came to rest in (ms). */
const SETTLE = 450;
/** How many views are kept. */
const KEEP = 50;

function same(a: CameraState, b: CameraState): boolean {
  const near = (x: number, y: number, tol: number) => Math.abs(x - y) <= tol;
  const scale = Math.max(1, ...a.target.map(Math.abs));
  const dq = Math.abs(a.quaternion[0] * b.quaternion[0] + a.quaternion[1] * b.quaternion[1] + a.quaternion[2] * b.quaternion[2] + a.quaternion[3] * b.quaternion[3]);
  return dq > 0.99999 && a.target.every((v, i) => near(v, b.target[i], scale * 1e-4)) && near(Math.log(a.zoom), Math.log(b.zoom), 1e-3) && a.projection === b.projection;
}

export class CameraHistory {
  private list: CameraState[] = [];
  private at = -1;
  private seen: CameraState | null = null;
  private timer = 0;
  /** a state we are going to (back or forward): when the camera comes to rest there it is not a new view */
  private going: CameraState | null = null;
  private readonly listeners = new Set<() => void>();
  private readonly frame = () => this.onFrame();

  constructor(private readonly viewport: Viewport3D) {
    viewport.onFrame.push(this.frame);
    this.list = [viewport.cameraState()]; this.at = 0;
  }

  dispose(): void {
    clearTimeout(this.timer);
    const i = this.viewport.onFrame.indexOf(this.frame); if (i >= 0) this.viewport.onFrame.splice(i, 1);
  }

  get canBack(): boolean { return this.at > 0; }
  get canForward(): boolean { return this.at < this.list.length - 1; }
  /** How many views there are behind and ahead (for the buttons' tooltips and the tests). */
  get counts(): { back: number; forward: number } { return { back: this.at, forward: this.list.length - 1 - this.at }; }

  back(): boolean { return this.go(-1); }
  forward(): boolean { return this.go(1); }

  subscribe(fn: () => void): () => void { this.listeners.add(fn); return () => { this.listeners.delete(fn); }; }
  private tell(): void { for (const fn of Array.from(this.listeners)) fn(); }

  private go(step: number): boolean {
    this.settleNow();
    const to = this.at + step;
    if (to < 0 || to >= this.list.length) return false;
    this.at = to;
    this.going = this.list[to];
    this.viewport.setCameraState(this.list[to]);
    this.tell();
    return true;
  }

  /** Each frame: has the camera moved since the last one?  When it then stays still for a moment, that is a view. */
  private onFrame(): void {
    const now = this.viewport.cameraState();
    if (this.seen && same(now, this.seen)) return;
    this.seen = now;
    clearTimeout(this.timer);
    this.timer = window.setTimeout(() => this.settle(), SETTLE);
  }
  private settleNow(): void { if (this.timer) { clearTimeout(this.timer); this.timer = 0; this.settle(); } }
  private settle(): void {
    this.timer = 0;
    if (this.viewport.navigating) { this.timer = window.setTimeout(() => this.settle(), SETTLE); return; }
    const now = this.viewport.cameraState();
    if (this.going && same(now, this.going)) { this.going = null; return; }
    this.going = null;
    if (same(now, this.list[this.at])) return;
    // a new view: what was ahead of the current one is dropped, as a browser drops the pages after a new link
    this.list = this.list.slice(0, this.at + 1);
    this.list.push(now);
    if (this.list.length > KEEP) this.list.splice(0, this.list.length - KEEP);
    this.at = this.list.length - 1;
    this.tell();
  }
}

const histories = new WeakMap<Viewport3D, CameraHistory>();
/** The camera history of a viewport (made on first use). */
export function cameraHistory(viewport: Viewport3D): CameraHistory {
  let h = histories.get(viewport);
  if (!h) { h = new CameraHistory(viewport); histories.set(viewport, h); }
  return h;
}
