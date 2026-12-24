// timing-vision.ts — View > Timing Vision and View > Dynamic Shape Voiding (Allegro's timing vision and dynamic
// shapes).  Timing Vision colours every net with a length or delay rule by its margin (pcb-tools/timing-vision.ts
// paints it in the overlay pass) and shows a small legend with the nets that are short or long; Dynamic Shape
// Voiding is the Preferences' "Automatically refill zones" (ZONE_FILLER_TOOL::ZoneFillDirty after every edit) on a
// menu toggle, so pours void around new copper as you route.
import { E } from "./state";
import { setToggles } from "./appstore";
import { requestRender } from "./view";
import { prefs, savePrefs, clonePrefs } from "../dialogs/prefs";
import { toast } from "./util";

interface NetTiming { net: string; state: "ok" | "near" | "short" | "long"; value: number; unit: string; min: number | null; max: number | null }
interface Api { set(on: boolean): void; get(): boolean; netTimings(doc: KDoc, s: unknown, rules: string | null): NetTiming[]; timingSettings(src: unknown): unknown; TIMING_COLORS: Record<string, string> }
const TV = (): Api | null => ((window as unknown as { PcbTools?: { timingVision?: Api } }).PcbTools || {}).timingVision || null;
const KEY = "junction.timingVision";
let legend: HTMLDivElement | null = null; let legendTimer = 0;

function drawLegend(): void {
  const api = TV(); const doc = E.kdoc as KDoc | null;
  if (!api || !api.get() || !doc || doc.type !== "pcb") { if (legend) legend.style.display = "none"; return; }
  let rows: NetTiming[] = []; try { rows = api.netTimings(doc, api.timingSettings(E.proSettings || null), E.druText || null); } catch { rows = []; }
  if (!legend) {
    legend = document.createElement("div"); legend.dataset.k = "timingLegend";
    legend.style.cssText = "position:fixed;right:12px;bottom:40px;z-index:30;background:var(--panel);border:1px solid var(--line);border-radius:var(--r-2);padding:6px 9px;font-size:var(--fs-2xs);color:var(--ink);max-width:300px;max-height:40vh;overflow:auto;box-shadow:0 2px 8px rgba(0,0,0,.15)";
    document.body.append(legend);
  }
  const C = api.TIMING_COLORS; const sw = (c: string) => `<i style="display:inline-block;width:10px;height:10px;border-radius:2px;background:${c};margin-right:5px;vertical-align:-1px"></i>`;
  const bad = rows.filter((r) => r.state !== "ok");
  const esc = (s: string) => s.replace(/[&<>]/g, (x) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" } as Record<string, string>)[x]);
  legend.innerHTML = `<b style="display:block;margin-bottom:3px">Timing Vision</b>` + (rows.length
    ? `${sw(C.ok)}in range ${rows.length - bad.length} &nbsp; ${sw(C.short)}short or near ${bad.filter((r) => r.state !== "long").length} &nbsp; ${sw(C.long)}long ${bad.filter((r) => r.state === "long").length}`
      + bad.slice(0, 12).map((r) => `<div>${sw(C[r.state])}${esc(r.net)}: ${r.value} ${r.unit} (${r.min ?? "–"} to ${r.max ?? "–"})</div>`).join("")
    : "No net has a length or delay rule. Set them in Inspect > Constraint Manager.");
  legend.style.display = "";
}
const scheduleLegend = (): void => { window.clearTimeout(legendTimer); legendTimer = window.setTimeout(drawLegend, 250); };

export function setTimingVision(on: boolean): void {
  const api = TV(); if (!api) { toast("The board tools are still loading"); return; }
  api.set(on); try { localStorage.setItem(KEY, on ? "1" : "0"); } catch { /* not kept */ }
  setToggles({ timingVision: on, "module:timingVision": on }); requestRender(); drawLegend();
}
export function toggleTimingVision(): void { const api = TV(); setTimingVision(!(api && api.get())); }

export function setShapeVoiding(on: boolean): void {
  const p = clonePrefs(); p.pcbEditing.autoRefillZones = on; savePrefs(p);
  setToggles({ dynamicShapeVoiding: on, "module:dynamicShapeVoiding": on });
  toast(on ? "Zones refill after every edit" : "Zones refill only when you ask (B)");
}
export const toggleShapeVoiding = (): void => setShapeVoiding(!prefs().pcbEditing.autoRefillZones);

let installed = false;
export function installTimingVision(): void {
  if (installed) return; installed = true;
  let on = false; try { on = localStorage.getItem(KEY) === "1"; } catch { on = false; }
  const api = TV(); if (api) api.set(on);
  setToggles({ timingVision: on, "module:timingVision": on, dynamicShapeVoiding: !!prefs().pcbEditing.autoRefillZones, "module:dynamicShapeVoiding": !!prefs().pcbEditing.autoRefillZones });
  // the legend follows the board (the measures are cached per board revision, so a quiet board costs nothing)
  window.setInterval(() => { if (TV()?.get()) scheduleLegend(); }, 1500);
}
