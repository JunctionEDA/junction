// PointProbe.tsx — the board's Point Analysis pane (the desktop's PANEL_POINT_PROBE, docked at the bottom): an island
// whose contents the editor bundle draws (web/domains/pcb/editor/pcbdialogs/point-probe.ts, window.PcbPointProbe), so
// the pane keeps its rows, plot and pinned probes while hidden like the other docked panes.
import { useEffect, useRef } from "react";

export function PointProbePane() {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = ref.current; if (!el) return;
    const api = (window as unknown as { PcbPointProbe?: { mount(el: HTMLElement): void } }).PcbPointProbe;
    if (api) api.mount(el);
  }, []);
  return <div ref={ref} className="kbody flex flex-col min-h-0 flex-auto bg-paper text-sm" id="pointProbePane" />;
}
