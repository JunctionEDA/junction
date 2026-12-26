// sim/live/index.ts — Simulate, a mode of the schematic editor (sim-modernize spec, "Product shape"): showing the
// Simulation pane (Inspect > Simulate, the toolbar's simulator button) turns the mode on; closing it turns it off.
// The pane's host is the dock's "sim" pane (shared/components/Dock.tsx, #simLiveHost); the classic simulator window
// (sim/frame.ts) stays under Inspect > Classic Simulator.
import { E, isSch, requestRender, store } from "../../dialogs/editor";
import { clearOperatingPoints } from "../op-overlay";
import { installCanvas, clearHover } from "./canvas";
import { mountPane, paneMounted } from "./pane";
import { cursorMoved } from "./run";
import { L, changed } from "./state";

const HOST = "simLiveHost";
function sync(): void {
  const panes = (E as unknown as { panes?: Record<string, boolean> }).panes || {};
  const want = !!panes.sim && isSch() && !!E.kdoc;
  if (want === L.on) { if (want && !paneMounted()) mountWhenReady(); return; }
  L.on = want;
  if (want) { installCanvas(); mountWhenReady(); if (L.plot) cursorMoved(); }
  else { clearHover(); if (L.plot) clearOperatingPoints(); }
  changed(); requestRender();
}
let tries = 0;
function mountWhenReady(): void {
  const host = document.getElementById(HOST);
  if (host) { tries = 0; void mountPane(host); return; }
  if (tries++ < 60) requestAnimationFrame(mountWhenReady);
}
let installed = false;
export function installSimLive(): void {
  if (installed || typeof window === "undefined") return; installed = true;
  store.subscribe(() => sync());
  // the pane's state for the UI tests (scripts/sim-live-ui.mjs)
  (window as unknown as { __simLive?: typeof L }).__simLive = L;
  sync();
}
