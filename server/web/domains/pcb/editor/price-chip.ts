// editor/price-chip.ts — View > Show Part Prices: a small chip by the one selected part (footprint on the board,
// symbol on a sheet) with its unit price at the quantity to build and the stock across distributors, coloured by its
// supply risk (Flux's live pricing on the canvas).  The chip's words come from parts/price-chip.ts, the twin of
// VENDOR_BOM::PriceChip that the desktop's PRICE_CHIP draws from, so both apps show the same line for a part.
// Prices are asked of POST /api/parts/quote one part at a time, after the selection has settled, and kept for the
// session.  Guests (who cannot ask the vendors) see no chip.
import { E, isSch, requestRender } from "../dialogs/editor";
import { overlayHooks } from "./overlays";
import { state } from "./appstore";
import { selectionHooks, selectionIds } from "./gestures";
import { worldMm, stage } from "./view";
import { collect, fieldsOf } from "../parts/bom";
import { priceChip, priceChipItem, type PriceChip } from "../parts/price-chip";
import type { LineQuote } from "../parts/supply";

const KEY = "kc.partPrices";
type Known = LineQuote | "pending" | "failed";
const known = new Map<string, Known>();
let stopped = false, timer = 0;
interface Shown { id: string; ref: string; chip: PriceChip; box: number[] }
let shown: Shown | null = null;
let painted: { x0: number; y0: number; x1: number; y1: number } | null = null;

interface KApi { kids(n: unknown, k: string): unknown[][]; str(v: unknown): string }
const K = (): KApi | null => (window as unknown as { KiCadCanvas?: KApi }).KiCadCanvas || null;
interface SchMod { _?: { bodyBox?: (d: unknown, it: unknown) => number[] | null } }
const schMod = (): SchMod | null => { const t = (window as unknown as { CollabTools?: { sch?: SchMod } }).CollabTools; return t && t.sch ? t.sch : null; };

export function partPricesOn(): boolean { try { return localStorage.getItem(KEY) !== "0"; } catch { return true; } }
export function setPartPrices(on: boolean): void { try { localStorage.setItem(KEY, on ? "1" : "0"); } catch { /* private window */ } update(); requestRender(); }

type Item = { id: string; kind: string; node: unknown; ref?: string; bbox?: number[] | null };
/** The one selected part, its fields, and how many the sheet or board uses (the chip prices that many). */
function selected(): { it: Item; fields: Record<string, string>; qty: number } | null {
  const k = K(); const doc = E.kdoc as { items?: Map<string, Item> } | null;
  if (!k || !doc || !doc.items) return null;
  const ids = selectionIds(); if (ids.length !== 1) return null;   // the editor's selection and the board tools' own picks
  const it = doc.items.get(ids[0]);
  if (!it || it.kind !== (isSch() ? "symbol" : "footprint")) return null;
  const fields = fieldsOf(k as never, it.node as never), ref = fields.Reference || it.ref || "";
  if (!ref || ref.startsWith("#")) return null;
  let qty = 1;
  try { const line = collect(k as never, doc as never, isSch()).find((l) => l.refs.includes(ref)); if (line) qty = line.refs.length; } catch { qty = 1; }
  return { it, fields, qty };
}

function update(): void {
  clearTimeout(timer); timer = 0;
  const s = partPricesOn() && !stopped && state.me ? selected() : null;
  if (!s) { if (shown) { shown = null; requestRender(); } return; }
  const item = priceChipItem(s.fields, "chip"), key = item ? JSON.stringify(item) : "";
  const got = key ? known.get(key) : undefined;
  const line = got && typeof got === "object" ? got : undefined;
  let chip = priceChip(s.fields, line, s.qty);
  if (got === "failed") chip = { ...chip, state: "unpriced", level: "none", text: "Price unavailable", why: "the distributors did not answer" };
  shown = { id: s.it.id, ref: s.fields.Reference || s.it.ref || "", chip, box: [] };
  requestRender();
  if (item && got === undefined) timer = window.setTimeout(() => void ask(key, item), 250);   // once the selection settles
}

async function ask(key: string, item: object): Promise<void> {
  if (known.has(key)) return;
  known.set(key, "pending");
  try {
    const r = await fetch("/api/parts/quote", { method: "POST", credentials: "same-origin", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ items: [item] }) });
    if (r.status === 401 || r.status === 403) { stopped = true; known.delete(key); return; }
    const j = r.ok ? await r.json() as { lines?: LineQuote[] } : { lines: [] };
    const line = (j.lines || []).find((l) => l.key === "chip") || (j.lines || [])[0];
    known.set(key, line || "failed");
  } catch { known.set(key, "failed"); }
  update();
}

const DOT: Record<string, string> = { low: "#3FB950", medium: "#E0A100", none: "#8B8B8B" };

function draw(ctx: CanvasRenderingContext2D): void {
  painted = null;
  if (!shown || !E.kdoc) return;
  const items = (E.kdoc as { items: Map<string, Item> }).items, it = items.get(shown.id);
  if (!it) { shown = null; return; }
  let b: number[] | null | undefined = null;
  const bodyBox = isSch() ? schMod()?._?.bodyBox : undefined;
  if (bodyBox) { try { b = bodyBox(E.kdoc, it); } catch { b = null; } }
  b = b || it.bbox; if (!b) return;
  const m = ctx.getTransform(); const px = (window.devicePixelRatio || 1) / Math.max(1e-9, Math.hypot(m.a, m.b));   // one CSS pixel in mm
  const text = shown.chip.text, pad = 5 * px, dot = 3.5 * px, h = 18 * px;
  ctx.save(); ctx.setLineDash([]);
  ctx.font = `${12 * px}px Inter, system-ui, sans-serif`; ctx.textBaseline = "middle";
  const w = pad * 3 + dot * 2 + ctx.measureText(text).width;
  const x0 = b[2] - w, y0 = b[1] - h - 4 * px;   // above the part, right edges in line
  ctx.fillStyle = "rgba(24,24,27,0.92)"; ctx.strokeStyle = "rgba(255,255,255,0.18)"; ctx.lineWidth = px;
  ctx.beginPath(); (ctx as CanvasRenderingContext2D & { roundRect?: (x: number, y: number, w: number, h: number, r: number) => void }).roundRect?.(x0, y0, w, h, 4 * px) ?? ctx.rect(x0, y0, w, h);
  ctx.fill(); ctx.stroke();
  ctx.beginPath(); ctx.arc(x0 + pad + dot, y0 + h / 2, dot, 0, Math.PI * 2); ctx.fillStyle = DOT[shown.chip.level] || "#D7263D"; ctx.fill();
  ctx.fillStyle = "#F4F4F5"; ctx.fillText(text, x0 + pad * 2 + dot * 2, y0 + h / 2 + 0.5 * px);
  ctx.restore();
  painted = { x0, y0, x1: x0 + w, y1: y0 + h };
}

/** Hovering the chip says why (the part, its distributor, and what makes it a risk). */
function hover(ev: MouseEvent): void {
  if (!painted || !shown) { if (stage.dataset.priceTip) { stage.removeAttribute("title"); delete stage.dataset.priceTip; } return; }
  const [x, y] = worldMm(ev);
  if (x >= painted.x0 && x <= painted.x1 && y >= painted.y0 && y <= painted.y1) {
    const c = shown.chip, what = [c.mpn, c.manufacturer].filter(Boolean).join(" by ");
    const tip = `${shown.ref}${what ? ` (${what})` : ""} for ${c.qty}: ${c.why || c.text}`;
    if (stage.title !== tip) { stage.title = tip; stage.dataset.priceTip = "1"; }
  } else if (stage.dataset.priceTip) { stage.removeAttribute("title"); delete stage.dataset.priceTip; }
}

let installed = false;
export function installPriceChip(): void {
  if (installed) return; installed = true;
  overlayHooks.push(draw);
  selectionHooks.push(update);
  stage.addEventListener("mousemove", hover);
  (window as unknown as { KcPriceChip?: unknown }).KcPriceChip = _priceChip;   // for the UI tests
}

/** For the tests: the chip for the selection now, and the quote cache. */
export const _priceChip = { update: () => { update(); return shown && shown.chip; }, shown: () => shown && shown.chip, known, reset: () => { known.clear(); shown = null; stopped = false; } };
