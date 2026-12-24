// minimap.ts — the bird's-eye view (Allegro's World View, Altium's Board Insight overview): a small picture of the
// whole board or sheet in the canvas's bottom-right corner, with the part on screen framed.  Click or drag in it to
// move the view there; the wheel over it zooms the main view.  View > Show Minimap turns it on (kept per viewer).
// The picture is drawn again a moment after the document changes, never on every frame; the frame follows every
// pan and zoom.
import { E } from "./state";
import { contentBoxMm, isSch, mmW, mmX0, mmY0, stage, applyView, zoomBy, docToView, viewToDoc } from "./view";

const KEY = "kc.minimap";
const W = 220, H = 150, PAD = 6;
let el: HTMLCanvasElement | null = null, pic: HTMLCanvasElement | null = null;
let picBox: number[] | null = null, picFor: unknown = null, picTimer = 0, dragging = false;

export function minimapOn(): boolean { try { return localStorage.getItem(KEY) === "1"; } catch { return false; } }
export function setMinimap(on: boolean): void {
  try { localStorage.setItem(KEY, on ? "1" : "0"); } catch { /* private window */ }
  if (!on) { if (el) el.style.display = "none"; return; }
  ensure(); el!.style.display = ""; picFor = null; minimapFrame(true);
}
export function toggleMinimap(): boolean { const on = !minimapOn(); setMinimap(on); return on; }

function ensure(): void {
  if (el || typeof document === "undefined") return;
  el = document.createElement("canvas"); el.className = "kc-minimap"; el.title = "Minimap: click or drag to move the view";
  el.setAttribute("aria-label", "Minimap"); el.dataset.k = "minimap";
  Object.assign(el.style, { position: "absolute", right: "12px", bottom: "12px", width: W + "px", height: H + "px", zIndex: "6", border: "1px solid var(--line, #555)", borderRadius: "4px",
    background: "var(--panel, #1b1b1b)", boxShadow: "0 2px 10px rgba(0,0,0,.35)", cursor: "crosshair", touchAction: "none" });
  const dpr = window.devicePixelRatio || 1; el.width = Math.round(W * dpr); el.height = Math.round(H * dpr);
  el.addEventListener("pointerdown", (ev) => { ev.preventDefault(); ev.stopPropagation(); dragging = true; el!.setPointerCapture(ev.pointerId); goTo(ev); });
  el.addEventListener("pointermove", (ev) => { if (dragging) { ev.preventDefault(); goTo(ev); } });
  el.addEventListener("pointerup", (ev) => { dragging = false; try { el!.releasePointerCapture(ev.pointerId); } catch { /* not captured */ } });
  el.addEventListener("wheel", (ev) => { ev.preventDefault(); ev.stopPropagation(); zoomBy(ev.deltaY < 0 ? 1.25 : 0.8); }, { passive: false });
  el.addEventListener("contextmenu", (ev) => { ev.preventDefault(); ev.stopPropagation(); });
  stage.appendChild(el);
}

/** The minimap's mm → its pixels (CSS px), for the picture's box. */
function fit(box: number[]): { s: number; ox: number; oy: number } {
  const s = Math.min((W - 2 * PAD) / box[2], (H - 2 * PAD) / box[3]);
  return { s, ox: PAD + ((W - 2 * PAD) - box[2] * s) / 2 - box[0] * s, oy: PAD + ((H - 2 * PAD) - box[3] * s) / 2 - box[1] * s };
}
/** What the picture shows: the board's content (or the sheet), with a margin. */
function boxNow(): number[] {
  const b = contentBoxMm(); const m = Math.max(b[2], b[3]) * 0.04 + 1;
  return [b[0] - m, b[1] - m, b[2] + 2 * m, b[3] + 2 * m];
}
/** The view's rectangle in mm (x0, y0, x1, y1). */
export function viewRectMm(): number[] {
  const ppm = stage.clientWidth / mmW(); const z = E.zoom || 1;
  const x0 = mmX0() + (0 - E.panX) / (z * ppm), y0 = mmY0() + (0 - E.panY) / (z * ppm);
  const x1 = mmX0() + (stage.clientWidth - E.panX) / (z * ppm), y1 = mmY0() + (stage.clientHeight - E.panY) / (z * ppm);
  const q = [viewToDoc(x0, y0), viewToDoc(x1, y0), viewToDoc(x0, y1), viewToDoc(x1, y1)];
  return [Math.min(...q.map((p) => p[0])), Math.min(...q.map((p) => p[1])), Math.max(...q.map((p) => p[0])), Math.max(...q.map((p) => p[1]))];
}
/** The view's four corners in design mm (a turned view shows a turned frame). */
function viewQuadMm(): [number, number][] {
  const ppm = stage.clientWidth / mmW(); const z = E.zoom || 1;
  const x0 = mmX0() + (0 - E.panX) / (z * ppm), y0 = mmY0() + (0 - E.panY) / (z * ppm);
  const x1 = mmX0() + (stage.clientWidth - E.panX) / (z * ppm), y1 = mmY0() + (stage.clientHeight - E.panY) / (z * ppm);
  return [viewToDoc(x0, y0), viewToDoc(x1, y0), viewToDoc(x1, y1), viewToDoc(x0, y1)];
}
/** Centre the main view on a point (mm). */
export function centreView(x: number, y: number): void {
  const ppm = stage.clientWidth / mmW(); const z = E.zoom || 1; const [fx, fy] = docToView(x, y);
  E.panX = stage.clientWidth / 2 - z * (fx - mmX0()) * ppm; E.panY = stage.clientHeight / 2 - z * (fy - mmY0()) * ppm;
  E.viewTouched = true; applyView();
}
function goTo(ev: PointerEvent): void {
  if (!el || !picBox) return; const r = el.getBoundingClientRect(); const f = fit(picBox);
  centreView((ev.clientX - r.left - f.ox) / f.s, (ev.clientY - r.top - f.oy) / f.s);
}

function paintPicture(): void {
  const doc = E.kdoc as KDoc | null; if (!doc || !el) return;
  const dpr = window.devicePixelRatio || 1; pic = pic || document.createElement("canvas"); pic.width = el.width; pic.height = el.height;
  const box = boxNow(); picBox = box; const f = fit(box); const ctx = pic.getContext("2d")!;
  ctx.setTransform(1, 0, 0, 1, 0, 0); ctx.clearRect(0, 0, pic.width, pic.height);
  // KiCadCanvas.render's view: screen = ((mm - x0) * ppm * zoom + pan) * dpr
  const view = { ppm: f.s, zoom: 1, panX: f.ox + box[0] * f.s, panY: f.oy + box[1] * f.s, x0: box[0], y0: box[1], dpr };
  try {
    const opts = Object.assign({}, E.renderOpts || {}, { frame: isSch() ? undefined : false, hidden: E.hiddenLayers, grid: 0, gridY: 0, selected: null, highlight: null, markers: undefined, flip: false, viewRot: 0 });
    (KiCadCanvas as unknown as { render(d: KDoc, c: CanvasRenderingContext2D, v: unknown, o: unknown): void }).render(doc, ctx, view, opts);
  } catch (e) { console.warn("minimap", e); }
}

/** Called after each canvas frame: the picture again when the document changed (debounced), the view frame always. */
export function minimapFrame(docChanged: boolean): void {
  if (!minimapOn() || !E.kdoc) { if (el) el.style.display = "none"; return; }
  ensure(); if (!el) return; el.style.display = "";
  if (picFor !== E.kdoc || !pic) { picFor = E.kdoc; paintPicture(); }
  else if (docChanged && !picTimer) picTimer = window.setTimeout(() => { picTimer = 0; paintPicture(); drawFrame(); }, 400);
  drawFrame();
}
function drawFrame(): void {
  if (!el || !pic || !picBox) return;
  const dpr = window.devicePixelRatio || 1; const ctx = el.getContext("2d")!; ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.clearRect(0, 0, el.width, el.height); ctx.drawImage(pic, 0, 0);
  const f = fit(picBox); const q = viewQuadMm().map((p) => [(p[0] * f.s + f.ox) * dpr, (p[1] * f.s + f.oy) * dpr]);
  ctx.fillStyle = "rgba(255, 180, 58, 0.12)"; ctx.strokeStyle = "rgba(255, 180, 58, 0.95)"; ctx.lineWidth = 1.5 * dpr;
  ctx.beginPath(); ctx.moveTo(q[0][0], q[0][1]); for (let i = 1; i < 4; i++) ctx.lineTo(q[i][0], q[i][1]); ctx.closePath(); ctx.fill(); ctx.stroke();
}
