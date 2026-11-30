// hud.ts — View > Board Insight HUD (Altium's Board Insight heads-up display): a small box beside the cursor that
// says what copper is under it, its net, net class, layer and size, the net's routed length, and the nearest copper
// of another net with the clearance the rules ask for (red when it is closer).  pcb-tools/hud.ts answers the lines;
// this draws them, at most once a frame, and only while the pointer is over the board canvas.
import { E } from "./state";
import { setToggles } from "./appstore";
import { pxPerMm, stage } from "./view";

interface HudRow { k: string; v: string; warn?: boolean }
interface HudInfo { title: string; rows: HudRow[]; ids: string[] }
interface Api { hudInfo(doc: KDoc, s: unknown, x: number, y: number, o: { layer?: string | null; slop?: number; units?: string }): HudInfo | null }
interface Pt { hud?: Api; designSettings(src: unknown): unknown }
const PT = (): Pt | null => (window as unknown as { PcbTools?: Pt }).PcbTools || null;

const KEY = "junction.boardInsightHud";
let on = false; let box: HTMLDivElement | null = null; let pending = false; let lastClient: [number, number] | null = null;
let settingsFor: { src: unknown; s: unknown } | null = null;

const CSS = `
.kc-hud{position:fixed;z-index:40;pointer-events:none;background:color-mix(in srgb,var(--panel) 88%,transparent);border:1px solid var(--line);
  border-radius:var(--r-2);padding:4px 7px;font-size:var(--fs-2xs);line-height:1.35;color:var(--ink);box-shadow:0 2px 8px rgba(0,0,0,.18);max-width:320px}
.kc-hud b{display:block;font-weight:600;margin-bottom:1px}
.kc-hud table{border-collapse:collapse} .kc-hud td{padding:0 6px 0 0;white-space:nowrap} .kc-hud td:first-child{color:var(--ink-3)}
.kc-hud td.w{color:var(--danger,#d33);font-weight:600}
`;

function ensureBox(): HTMLDivElement {
  if (box) return box;
  const st = document.createElement("style"); st.textContent = CSS; document.head.append(st);
  box = document.createElement("div"); box.className = "kc-hud"; box.dataset.k = "boardInsightHud"; box.style.display = "none"; document.body.append(box);
  return box;
}
const hide = (): void => { if (box) box.style.display = "none"; };

function draw(): void {
  pending = false;
  const doc = E.kdoc as KDoc | null; const P = PT();
  if (!on || !doc || doc.type !== "pcb" || !P || !P.hud || !E.lastCursorMm || !lastClient) { hide(); return; }
  if (!settingsFor || settingsFor.src !== E.proSettings) settingsFor = { src: E.proSettings, s: P.designSettings(E.proSettings || null) };
  let info: HudInfo | null = null;
  try { info = P.hud.hudInfo(doc, settingsFor.s, E.lastCursorMm[0], E.lastCursorMm[1], { layer: E.activeLayer || null, slop: Math.max(0.02, 4 / Math.max(pxPerMm(), 0.01)), units: E.units }); } catch { info = null; }
  if (!info) { hide(); return; }
  const b = ensureBox();
  const rows = info.rows.map((r) => `<tr><td>${esc(r.k)}</td><td${r.warn ? ' class="w"' : ""}>${esc(r.v)}</td></tr>`).join("");
  b.innerHTML = `<b>${esc(info.title)}</b><table>${rows}</table>`;
  b.style.display = "";
  // beside the cursor, kept inside the window
  const [cx, cy] = lastClient; const w = b.offsetWidth, h = b.offsetHeight;
  b.style.left = `${Math.min(cx + 18, window.innerWidth - w - 6)}px`; b.style.top = `${Math.min(cy + 18, window.innerHeight - h - 6)}px`;
}
const esc = (s: string): string => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" } as Record<string, string>)[c]);
const schedule = (): void => { if (!pending) { pending = true; requestAnimationFrame(draw); } };

export function setBoardInsightHud(v: boolean): void {
  on = v; try { localStorage.setItem(KEY, v ? "1" : "0"); } catch { /* not kept */ }
  setToggles({ boardInsightHud: v, "module:boardInsightHud": v });
  if (v) schedule(); else hide();
}
export const toggleBoardInsightHud = (): void => setBoardInsightHud(!on);

let installed = false;
export function installBoardInsightHud(): void {
  if (installed || typeof document === "undefined") return; installed = true;
  try { on = localStorage.getItem(KEY) === "1"; } catch { on = false; }
  setToggles({ boardInsightHud: on, "module:boardInsightHud": on });
  stage.addEventListener("pointermove", (ev) => { lastClient = [ev.clientX, ev.clientY]; if (on) schedule(); });
  stage.addEventListener("pointerleave", () => { lastClient = null; hide(); });
  stage.addEventListener("pointerdown", () => hide());
}
