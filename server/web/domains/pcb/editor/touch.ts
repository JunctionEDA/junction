// touch.ts — the editor canvas on a phone or tablet.
//
// KiCad has no touch model, so the mouse model in gestures.ts would read one finger as a held left button and draw a
// selection box under it.  On a touch screen the canvas behaves as map viewers do instead:
//
//  · one finger dragged pans the view
//  · two fingers pinch-zoom about their midpoint and pan with it
//  · a tap is a left click where the finger landed (selects, places a wire point, drops a moving item ...), two quick
//    taps are a double click (properties, enter a sheet)
//  · a finger held still opens the context menu (the right click a phone has no button for)
//
// Every touch pointer on the stage is taken here, in the window's capture phase ahead of every other editor listener,
// and only taps reach the tools — replayed as a mouse click — so no tool ever starts a selection box or a drag from a
// finger.  Mouse and pen input are left alone.
import { E } from "./state";
import { breakFollow, sendPresence } from "./peers";
import { applyView, requestZoomEnd, stage as stageRaw, zoomBy as zoomByRaw } from "./view";
import { isPastDragThreshold } from "../tools/drag-threshold";

const stage = stageRaw as HTMLElement;
const zoomBy = zoomByRaw as unknown as (factor: number, cx?: number, cy?: number) => void;

/** Stage children that keep their own touch handling (panels, chips, tool strips drawn over the canvas). */
const OWN_TOUCH = "#cmtPanel, #signinOverlay, #pcbChip, [data-schtools], .kc-open-tabs, input, textarea, select, button, [contenteditable]";
const LONG_PRESS_MS = 500;
const DBL_TAP_MS = 400, DBL_TAP_PX = 24;
/** The pointer id the replayed clicks carry (Chrome's mouse pointer id). */
const MOUSE_ID = 1;

type Pt = { x: number; y: number };
const touches = new Map<number, Pt>();
let gesture: { mode: "tap" | "pan" | "pinch"; start: Pt; t: number; target: Element; mid?: Pt; dist?: number; timer?: number } | null = null;
let lastTap: { x: number; y: number; t: number } | null = null;
/** When the last finger lifted: the browser's own compatibility mouse events and dblclick after it are dropped. */
let touchEndedAt = -1e9;
let replaying = false;

function fire(target: Element, type: string, p: Pt, button: number, buttons: number): void {
  const init = { clientX: p.x, clientY: p.y, screenX: p.x, screenY: p.y, button, buttons, bubbles: true, cancelable: true, composed: true, view: window, detail: 1 };
  const ev = type.startsWith("pointer")
    ? new PointerEvent(type, { ...init, pointerId: MOUSE_ID, pointerType: "mouse", isPrimary: true, width: 1, height: 1, pressure: buttons ? 0.5 : 0 })
    : new MouseEvent(type, { ...init, detail: type === "dblclick" ? 2 : 1 });
  replaying = true;
  try { target.dispatchEvent(ev); } finally { replaying = false; }
}
function targetAt(p: Pt, fallback: Element): Element {
  const t = document.elementFromPoint(p.x, p.y);
  return t && stage.contains(t) ? t : fallback;
}

/** A tap: the mouse's hover, press and release at the finger, and the double click of a second quick tap. */
function replayTap(p: Pt, target: Element, now: number): void {
  const t = targetAt(p, target);
  fire(t, "pointermove", p, -1, 0);
  fire(t, "pointerdown", p, 0, 1);
  fire(targetAt(p, t), "pointerup", p, 0, 0);
  fire(targetAt(p, t), "click", p, 0, 0);
  const lt = lastTap;
  if (lt && now - lt.t < DBL_TAP_MS && Math.hypot(p.x - lt.x, p.y - lt.y) < DBL_TAP_PX) {
    lastTap = null; fire(targetAt(p, t), "dblclick", p, 0, 0);
  } else lastTap = { x: p.x, y: p.y, t: now };
}

/** A finger held still: the right button's click (the context menu). */
function longPress(): void {
  const g = gesture; if (!g || g.mode !== "tap") return;
  gesture = null; lastTap = null;
  const t = targetAt(g.start, g.target);
  fire(t, "pointermove", g.start, -1, 0);
  fire(t, "pointerdown", g.start, 2, 2);
  fire(targetAt(g.start, t), "pointerup", g.start, 2, 0);
  if (navigator.vibrate) try { navigator.vibrate(10); } catch { /* not allowed */ }
}

function twoFingers(): { mid: Pt; dist: number } {
  const [a, b] = [...touches.values()];
  return { mid: { x: (a!.x + b!.x) / 2, y: (a!.y + b!.y) / 2 }, dist: Math.max(1, Math.hypot(a!.x - b!.x, a!.y - b!.y)) };
}
function panView(dx: number, dy: number): void {
  if (!dx && !dy) return;
  E.viewTouched = true; E.panX += dx; E.panY += dy; breakFollow(); applyView();
}
function clearTimer(): void { if (gesture && gesture.timer !== undefined) { clearTimeout(gesture.timer); gesture.timer = undefined; } }
function mine(ev: PointerEvent): boolean { return !replaying && ev.pointerType === "touch" && touches.has(ev.pointerId); }

function onDown(ev: PointerEvent): void {
  if (replaying || ev.pointerType !== "touch") return;
  const t = ev.target;
  if (!(t instanceof Element) || !stage.contains(t) || t.closest(OWN_TOUCH)) return;
  ev.stopImmediatePropagation(); ev.preventDefault();
  try { stage.setPointerCapture(ev.pointerId); } catch { /* not active */ }
  const p = { x: ev.clientX, y: ev.clientY };
  touches.set(ev.pointerId, p);
  if (touches.size === 1) {
    gesture = { mode: "tap", start: p, t: ev.timeStamp, target: t };
    gesture.timer = window.setTimeout(longPress, LONG_PRESS_MS);
  } else if (touches.size === 2 && gesture) {
    clearTimer(); gesture.mode = "pinch"; Object.assign(gesture, twoFingers());
  } else if (!gesture) {
    // a second finger after a long press (or a third): pinch with the first two
    if (touches.size >= 2) gesture = { mode: "pinch", start: p, t: ev.timeStamp, target: t, ...twoFingers() };
  }
}

function onMove(ev: PointerEvent): void {
  if (!mine(ev)) return;
  ev.stopImmediatePropagation(); ev.preventDefault();
  const prev = touches.get(ev.pointerId)!, p = { x: ev.clientX, y: ev.clientY };
  touches.set(ev.pointerId, p);
  const g = gesture; if (!g) return;
  if (g.mode === "pinch") {
    if (touches.size < 2) return;
    const now = twoFingers(), r = stage.getBoundingClientRect();
    if (g.dist && g.mid) {
      const f = now.dist / g.dist;
      if (Math.abs(f - 1) > 1e-3) zoomBy(f, g.mid.x - r.left, g.mid.y - r.top);
      panView(now.mid.x - g.mid.x, now.mid.y - g.mid.y);
    }
    g.mid = now.mid; g.dist = now.dist;
    return;
  }
  if (g.mode === "tap") {
    if (!isPastDragThreshold(p.x - g.start.x, p.y - g.start.y, ev.timeStamp - g.t)) return;
    clearTimer(); g.mode = "pan"; lastTap = null;
    stage.classList.add("panning");
    panView(p.x - g.start.x, p.y - g.start.y);
    return;
  }
  panView(p.x - prev.x, p.y - prev.y);
}

function onUp(ev: PointerEvent, cancelled: boolean): void {
  if (!mine(ev)) return;
  ev.stopImmediatePropagation(); ev.preventDefault();
  touches.delete(ev.pointerId);
  try { stage.releasePointerCapture(ev.pointerId); } catch { /* not captured */ }
  const g = gesture;
  if (touches.size === 0) {
    touchEndedAt = performance.now();
    gesture = null; stage.classList.remove("panning");
    if (!g) return;
    clearTimer();
    if (g.mode === "tap" && !cancelled) replayTap({ x: ev.clientX, y: ev.clientY }, g.target, ev.timeStamp);
    else if (g.mode !== "tap") { requestZoomEnd(); sendPresence(null); }
    return;
  }
  // one finger left of a pinch carries on as a pan
  if (g && g.mode === "pinch" && touches.size === 1) { g.mode = "pan"; g.mid = undefined; g.dist = undefined; requestZoomEnd(); }
}

/** Wire the touch layer: call before any other window capture listener of the editor is registered. */
export function installTouch(): void {
  window.addEventListener("pointerdown", onDown, true);
  window.addEventListener("pointermove", onMove, true);
  window.addEventListener("pointerup", (ev) => onUp(ev, false), true);
  window.addEventListener("pointercancel", (ev) => onUp(ev, true), true);
  // the browser's own mouse events and double click that follow a touch (compatibility events) are not the replay's
  const fromTouch = (ev: Event) => {
    if (replaying || !ev.isTrusted || !(ev.target instanceof Element) || !stage.contains(ev.target) || ev.target.closest(OWN_TOUCH)) return;
    const sc = (ev as MouseEvent & { sourceCapabilities?: { firesTouchEvents?: boolean } }).sourceCapabilities;
    if ((sc && sc.firesTouchEvents) || touches.size || performance.now() - touchEndedAt < 800) { ev.stopImmediatePropagation(); ev.preventDefault(); }
  };
  for (const type of ["mousedown", "mouseup", "click", "dblclick", "contextmenu"]) window.addEventListener(type, fromTouch, true);
  // a tap is replayed with the mouse's pointer id, which a phone may not have: capturing it is a no-op there
  const set = stage.setPointerCapture.bind(stage), rel = stage.releasePointerCapture.bind(stage);
  stage.setPointerCapture = (id: number) => { try { set(id); } catch (e) { if (!replaying && id !== MOUSE_ID) throw e; } };
  stage.releasePointerCapture = (id: number) => { try { rel(id); } catch (e) { if (!replaying && id !== MOUSE_ID) throw e; } };
}
