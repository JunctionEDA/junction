// pcbdialogs/ar-inspect — Inspect > AR Inspect: the board drawn over the live camera (InspectAR-style), for bring-up
// and rework at the bench, on a phone or a laptop camera.  The camera feed goes behind the editor's canvas, which
// draws the board without its background at a chosen opacity; the person lines the drawing up with the real board by
// panning and zooming as usual (pinch on a phone), flips it to see the bottom, and finds a part or a net, which is
// highlighted and centred.  Freeze holds the current camera frame so the phone can be put down.
import { E } from "../state";
import { centerOn } from "../comments";
import { ensureCss, h } from "./ui";

interface ArState { video: HTMLVideoElement; stream: MediaStream; panel: HTMLElement; stage: HTMLElement; was: { bg: unknown; grid: boolean; opacity: string; isolation: string; canvasBg: string } }
let ar: ArState | null = null;

export const arActive = (): boolean => !!ar;

/** Parts and nets matching a search, for the AR panel (exact reference first, then reference / value / net prefixes). */
export function arMatches(doc: KDoc, text: string, limit = 12): { kind: "part" | "net"; label: string; id?: string; net?: string; x?: number; y?: number }[] {
  const q = text.trim().toLowerCase(); if (!q) return [];
  const out: { kind: "part" | "net"; label: string; id?: string; net?: string; x?: number; y?: number; score: number }[] = [];
  for (const it of (doc.items as Map<string, KItem>).values()) {
    if (it.kind !== "footprint") continue;
    const ref = (it.ref || "").toLowerCase(), val = (it.value || "").toLowerCase();
    const score = ref === q ? 0 : ref.startsWith(q) ? 1 : val.includes(q) ? 3 : -1;
    if (score >= 0) out.push({ kind: "part", label: `${it.ref || "?"}  ${it.value || ""}`, id: it.id, x: it.x, y: it.y, score });
  }
  const nets = (doc as unknown as { nets?: Map<number, string> }).nets;
  if (nets) for (const name of nets.values()) {
    const n = String(name || ""), l = n.toLowerCase().replace(/^\//, ""); if (!n) continue;
    const score = l === q ? 0 : l.startsWith(q) ? 2 : l.includes(q) ? 4 : -1;
    if (score >= 0) out.push({ kind: "net", label: `net ${n}`, net: n, score });
  }
  return out.sort((a, b) => a.score - b.score || a.label.localeCompare(b.label)).slice(0, limit).map(({ score: _s, ...r }) => r);
}

function stop(ctx: ToolCtx | null): void {
  if (!ar) return;
  for (const t of ar.stream.getTracks()) t.stop();
  ar.video.remove(); ar.panel.remove();
  const opts = E.renderOpts as Record<string, unknown>;
  if (ar.was.bg === undefined) delete opts.background; else opts.background = ar.was.bg;
  E.gridOn = ar.was.grid;
  const canvas = ar.stage.querySelector("canvas"); if (canvas) { canvas.style.opacity = ar.was.opacity; canvas.style.background = ar.was.canvasBg; }
  ar.stage.style.isolation = ar.was.isolation;
  ar = null;
  if (ctx) { ctx.setHighlight(null); ctx.requestRender(); }
}

export async function toggleArInspect(ctx: ToolCtx): Promise<void> {
  if (ar) { stop(ctx); return; }
  const doc = E.kdoc as KDoc | null;
  if (!doc || doc.type !== "pcb" || (doc as KDoc).fpEditor) { ctx.toast("AR Inspect needs a board"); return; }
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) { ctx.toast("This browser has no camera access (it needs https)", 4000); return; }
  let stream: MediaStream;
  try { stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: "environment" }, width: { ideal: 1920 }, height: { ideal: 1080 } }, audio: false }); }
  catch (e) { ctx.toast(`The camera could not be opened: ${e instanceof Error ? e.message : String(e)}`, 5000); return; }
  ensureCss();
  const stage = ctx.stage, canvas = stage.querySelector("canvas") as HTMLCanvasElement | null;
  const opts = E.renderOpts as Record<string, unknown>;
  const was = { bg: opts.background, grid: !!E.gridOn, opacity: canvas ? canvas.style.opacity : "", isolation: stage.style.isolation, canvasBg: canvas ? canvas.style.background : "" };
  const video = h("video", { autoplay: "", muted: "", playsinline: "", style: "position:absolute;inset:0;width:100%;height:100%;object-fit:cover;z-index:-1;pointer-events:none" }) as HTMLVideoElement;
  video.muted = true; video.srcObject = stream;
  stage.style.isolation = "isolate"; stage.prepend(video); void video.play().catch(() => { /* autoplay needs the tap that started it */ });
  opts.background = false; E.gridOn = false;
  if (canvas) { canvas.style.background = "transparent"; canvas.style.opacity = "0.6"; }

  const search = h("input", { type: "search", placeholder: "Part or net (U3, GND)", style: "width:100%" }) as HTMLInputElement;
  const hits = h("div", { style: "max-height:160px;overflow:auto" });
  const opacity = h("input", { type: "range", min: "0.1", max: "1", step: "0.05", value: "0.6", style: "flex:1" }) as HTMLInputElement;
  const btn = (label: string, fn: () => void) => { const b = h("button", { class: "btn", type: "button" }, label); b.addEventListener("click", fn); return b; };
  let frozen = false;
  const freeze = btn("Freeze", () => { frozen = !frozen; if (frozen) video.pause(); else void video.play(); freeze.textContent = frozen ? "Live" : "Freeze"; });
  const panel = h("div", { class: "ar-panel", style: "position:absolute;right:8px;top:8px;z-index:20;width:min(280px,calc(100% - 16px));background:var(--panel,#1b1b1b);color:var(--ink,#eee);border:1px solid var(--line);border-radius:6px;padding:8px;display:flex;flex-direction:column;gap:6px;font-size:var(--fs-sm)" },
    h("b", null, "AR Inspect"),
    h("div", { style: "opacity:.75" }, "Pan and zoom until the drawing sits on the real board."),
    search, hits,
    h("label", { style: "display:flex;gap:6px;align-items:center" }, "Opacity", opacity),
    h("div", { style: "display:flex;gap:4px;flex-wrap:wrap" },
      btn("Flip", () => { const o = E.renderOpts as Record<string, unknown>; o.flip = !o.flip; ctx.requestRender(); }),
      freeze,
      btn("Clear", () => { search.value = ""; hits.replaceChildren(); ctx.setHighlight(null); ctx.requestRender(); }),
      btn("Exit", () => stop(ctx))));
  opacity.addEventListener("input", () => { if (canvas) canvas.style.opacity = opacity.value; });
  search.addEventListener("input", () => {
    const list = arMatches(doc, search.value);
    hits.replaceChildren(...list.map((m) => { const row = h("div", { style: "padding:3px 4px;cursor:pointer;border-bottom:1px solid var(--line)" }, m.label);
      row.addEventListener("click", () => {
        if (m.kind === "part" && m.id) { ctx.setHighlight(new Set([m.id])); if (m.x !== undefined && m.y !== undefined) centerOn(m.x, m.y); }
        else if (m.net) ctx.setHighlight(new Set(), [m.net]);
        ctx.requestRender();
      }); return row; }));
  });
  stage.append(panel);
  ar = { video, stream, panel, stage, was };
  // the camera stops when its track ends (another app took it, the tab lost permission)
  for (const t of stream.getTracks()) t.addEventListener("ended", () => stop(ctx));
  ctx.requestRender();
}
