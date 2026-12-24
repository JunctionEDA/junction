// editor/part-marks.ts — a mark on every schematic symbol whose vendor part is obsolete, end of life, not recommended
// for new designs, or out of stock (Altium's obsolete component control; KiCad has none).
//
// The symbols' vendor fields (LCSC, Mouser, DigiKey, Farnell part numbers, the way the BOM reads them) are scanned a
// few times a second at most; parts not yet known are asked of POST /api/parts/status in one batch, and the answers
// are kept for the session.  Each part at risk gets a round badge at the top right of its symbol's body: red for
// obsolete / last time buy / no or too little stock, amber for NRND / discontinued / low stock.  Hovering the badge
// says why.  Nothing is drawn for parts that are fine, for guests (who cannot ask the vendors), or on the board.
import { E, isSch, requestRender } from "../dialogs/editor";
import { overlayHooks } from "./overlays";
import { state } from "./appstore";
import { worldMm, stage } from "./view";
import { fieldsOf, vendorRef } from "../parts/bom";
import { partHealth, type Health } from "../parts/lifecycle";
import type { PartStatus } from "../parts/api";

type Known = PartStatus | "pending" | "failed";
const known = new Map<string, Known>();
interface Mark { id: string; ref: string; key: string; need: number; health: Health }
let marks: Mark[] = [];
let lastScan = 0, scanDoc: unknown = null, scanSize = -1, asking = false, stopped = false;
let pending: { vendor: string; id: string }[] = [];
/** where each mark was last painted (document mm), for the hover tip */
let painted: { x: number; y: number; r: number; mark: Mark }[] = [];

interface KApi { kids(n: unknown, k: string): unknown[][]; str(v: unknown): string }
const K = (): KApi | null => (window as unknown as { KiCadCanvas?: KApi }).KiCadCanvas || null;
interface SchMod { _?: { bodyBox?: (d: unknown, it: unknown) => number[] | null } }
const schMod = (): SchMod | null => { const t = (window as unknown as { CollabTools?: { sch?: SchMod } }).CollabTools; return t && t.sch ? t.sch : null; };

/** Turn the marks off and on (View > Show Part Lifecycle Marks); on by default. */
export function setPartMarks(on: boolean): void { try { localStorage.setItem("kc.partMarks", on ? "1" : "0"); } catch { /* private window */ } requestRender(); }
export function partMarksOn(): boolean { try { return localStorage.getItem("kc.partMarks") !== "0"; } catch { return true; } }

/** The symbols with a vendor part, how many of each part the sheet uses, and the ones at risk. */
function scan(): void {
  const k = K(); const doc = E.kdoc as { items?: Map<string, { id: string; kind: string; node: unknown; ref?: string }> } | null;
  if (!k || !doc || !doc.items) { marks = []; return; }
  const syms: { id: string; ref: string; key: string; vendor: string; vid: string }[] = [];
  const count = new Map<string, number>();
  for (const it of doc.items.values()) {
    if (it.kind !== "symbol") continue;
    const f = fieldsOf(k as never, it.node as never); const ref = f.Reference || it.ref || "";
    if (!ref || ref.startsWith("#")) continue;
    const v = vendorRef(f); if (!v.vendor) continue;
    const id = v.vendor === "lcsc" ? v.vendorId.toUpperCase() : v.vendorId; const key = `${v.vendor}:${id}`;
    syms.push({ id: it.id, ref, key, vendor: v.vendor, vid: id }); count.set(key, (count.get(key) || 0) + 1);
  }
  const next: Mark[] = [];
  for (const s of syms) {
    const got = known.get(s.key);
    if (got === undefined) { known.set(s.key, "pending"); pending.push({ vendor: s.vendor, id: s.vid }); continue; }
    if (got === "pending" || got === "failed" || got.error) continue;
    const need = count.get(s.key) || 1;
    const health = partHealth({ lifecycle: got.lifecycle || "", stock: got.stock === undefined ? null : got.stock, vendor_name: got.vendor_name || "" }, need);
    if (health.severity === "bad" || health.severity === "warn") next.push({ id: s.id, ref: s.ref, key: s.key, need, health });
  }
  marks = next;
  if (pending.length && !asking) void ask();
}

async function ask(): Promise<void> {
  asking = true;
  const batch = pending.splice(0, 300);
  try {
    const r = await fetch("/api/parts/status", { method: "POST", credentials: "same-origin", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ items: batch }) });
    if (r.status === 401 || r.status === 403) { stopped = true; return; }
    const j = r.ok ? await r.json() as { parts?: PartStatus[] } : { parts: [] };
    const seen = new Set<string>();
    for (const p of j.parts || []) { const key = `${p.vendor}:${p.vendor === "lcsc" ? p.id.toUpperCase() : p.id}`; known.set(key, p); seen.add(key); }
    for (const b of batch) { const key = `${b.vendor}:${b.id}`; if (!seen.has(key)) known.set(key, "failed"); }
  } catch {
    for (const b of batch) known.delete(`${b.vendor}:${b.id}`);   // offline: ask again on a later scan
  } finally {
    asking = false; lastScan = 0; requestRender();
  }
}

const COLORS = { bad: "#D7263D", warn: "#E0A100" };

function draw(ctx: CanvasRenderingContext2D): void {
  painted = [];
  if (stopped || !state.me || !isSch() || !E.kdoc || !partMarksOn()) return;
  const now = Date.now(); const items = (E.kdoc as { items: Map<string, unknown> }).items;
  if (now - lastScan > 1500 || scanDoc !== E.kdoc || scanSize !== items.size) { lastScan = now; scanDoc = E.kdoc; scanSize = items.size; scan(); }
  if (!marks.length) return;
  const m = ctx.getTransform(); const px = 1 / Math.max(1e-9, Math.hypot(m.a, m.b));
  const r = Math.max(0.6, 7 * px);   // seven screen pixels, never under 0.6 mm
  const sm = schMod(); const bodyBox = sm && sm._ && sm._.bodyBox;
  ctx.save(); ctx.setLineDash([]);
  for (const mk of marks) {
    const it = items.get(mk.id) as { bbox?: number[] | null } | undefined; if (!it) continue;
    let b: number[] | null | undefined = null;
    if (bodyBox) { try { b = bodyBox(E.kdoc, it); } catch { b = null; } }
    b = b || it.bbox; if (!b) continue;
    const x = b[2], y = b[1];
    ctx.beginPath(); ctx.arc(x, y, r, 0, Math.PI * 2);
    ctx.fillStyle = COLORS[mk.health.severity as "bad" | "warn"]; ctx.fill();
    ctx.lineWidth = r * 0.18; ctx.strokeStyle = "#FFFFFF"; ctx.stroke();
    // the "!" drawn as a bar and a dot, so it needs no font
    ctx.fillStyle = "#FFFFFF";
    ctx.fillRect(x - r * 0.13, y - r * 0.58, r * 0.26, r * 0.72);
    ctx.beginPath(); ctx.arc(x, y + r * 0.45, r * 0.15, 0, Math.PI * 2); ctx.fill();
    painted.push({ x, y, r, mark: mk });
  }
  ctx.restore();
}

/** The badge under the pointer says why (the canvas' title, as the stage shows any tip). */
function hover(ev: MouseEvent): void {
  if (!painted.length) { if (stage.dataset.partTip) { stage.removeAttribute("title"); delete stage.dataset.partTip; } return; }
  const [x, y] = worldMm(ev);
  const hit = painted.find((p) => Math.hypot(p.x - x, p.y - y) <= p.r * 1.3);
  if (hit) {
    const k = known.get(hit.mark.key); const from = k && typeof k === "object" && k.lifecycle_from ? ` (status from ${k.lifecycle_from})` : "";
    const tip = `${hit.mark.ref}: ${hit.mark.health.why}${from}. See the BOM for alternatives.`;
    if (stage.title !== tip) { stage.title = tip; stage.dataset.partTip = "1"; }
  } else if (stage.dataset.partTip) { stage.removeAttribute("title"); delete stage.dataset.partTip; }
}

let installed = false;
export function installPartMarks(): void {
  if (installed) return; installed = true;
  overlayHooks.push(draw);
  stage.addEventListener("mousemove", hover);
}

/** For the tests: what the marks would show for the open sheet, and the status cache. */
export const _partMarks = { scan: () => { scan(); return marks; }, known, reset: () => { known.clear(); marks = []; pending = []; stopped = false; } };
