// editor — ours (forum request "canvas rotation"): View > Rotate View.  The board view turns about the point in the middle of
// the screen, by quarter turns or by any angle; the design itself never changes (it is a view setting like Flip Board
// View, kept with the other display options, not sent to peers).  The view's whole map lives in viewturn.ts and in the
// painter's viewMatrix; this module only changes the angle and keeps the middle of the screen where it was.
import { store } from "./appstore";
import { E } from "./state";
import { applyView, isSch, mmX0, mmY0, mmW, requestRender, stage, worldMm } from "./view";
import { docToView, viewRotation } from "./viewturn";
import { promptText } from "../dialogs/dom";
import { toast } from "./util";

/** An angle wrapped to (-180, 180], rounded to a thousandth of a degree (the dialog's precision). */
export function normRotation(deg: number): number {
  let r = Math.round(Number(deg) * 1000) / 1000; if (!isFinite(r)) return 0;
  r = ((r % 360) + 360) % 360; if (r > 180) r -= 360; return Math.abs(r) < 1e-9 ? 0 : r;
}

/** Parse what a person typed into Rotate View: degrees, optionally with a ° sign or "deg". */
export function parseRotation(text: string): number | null {
  const m = /^\s*([-+]?\d+(?:\.\d+)?|[-+]?\.\d+)\s*(?:°|deg|degrees?)?\s*$/i.exec(String(text || ""));
  return m ? normRotation(Number(m[1])) : null;
}

/**
 * Turn the board view to `deg` degrees counter-clockwise (0 = as designed).  The design point in the middle of the
 * screen stays there: it becomes the point the view turns about, and the pan is set so it is drawn where it was.
 */
export function setViewRotation(deg: number): void {
  if (isSch() || !E.kdoc) return;
  const next = normRotation(deg);
  const sw = stage.clientWidth, sh = stage.clientHeight, sr = stage.getBoundingClientRect();
  const mid = sw && sh ? worldMm({ clientX: sr.left + sw / 2, clientY: sr.top + sh / 2 }) : null;
  const ro = E.renderOpts as { viewRot?: number; viewRotAt?: number[] | null };
  ro.viewRot = next; ro.viewRotAt = next ? (mid ? [mid[0], mid[1]] : ro.viewRotAt || null) : null;
  if (mid && sw) {
    const v = docToView(mid[0], mid[1]), ppm = sw / mmW();
    E.panX = sw / 2 - (v[0] - mmX0()) * ppm * E.zoom; E.panY = sh / 2 - (v[1] - mmY0()) * ppm * E.zoom;
  }
  E.viewTouched = true;
  store.slice("viewport", { renderOpts: Object.assign({}, E.renderOpts) });
  requestRender(); applyView();
}

/** Rotate View Counterclockwise / Clockwise: a quarter turn each way from where the view is. */
export function rotateViewBy(step: number): void { setViewRotation(viewRotation() + step); }

/** Rotate View...: any angle, typed. */
export async function rotateViewDialog(): Promise<void> {
  if (isSch() || !E.kdoc) { toast("Rotate View works in the PCB and Footprint editors"); return; }
  const v = await promptText("Rotate View", "View angle (degrees, counter-clockwise):", String(viewRotation()), (s) => parseRotation(s) !== null);
  if (v === null) return;
  const deg = parseRotation(v); if (deg !== null) setViewRotation(deg);
}

/** The status text the View menu and Cmd+K show for the current turn. */
export function viewRotationLabel(): string { const r = viewRotation(); return r ? `View turned ${r}°` : "View not turned"; }
