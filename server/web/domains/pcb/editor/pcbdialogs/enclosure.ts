// pcbdialogs/enclosure.ts — Tools > Enclosure from Board...: a two-part case fitted to the board in one step (the
// EasyEDA Pro "generate enclosure" gap).  The plan is the shared C++ core's (pcbnew/analysis/enclosure.cpp, engine
// analysis kind "enclosure"; the desktop's DIALOG_ENCLOSURE shows the same one): walls at a gap round the board
// outline, a standoff under every mounting hole and a post over it in the lid, the lid on a locating lip, an opening
// in the wall in front of every connector at the edge, heights from the parts' 3D bodies.  This dialog shows it (a
// top view and a section), lets the person change the numbers and leave openings out, and then:
//   - Download STEP / STL: the part studio's kernel, headless (mechanical/api.ts KernelClient), builds the plan's
//     recipe with the board-enclosure feature and writes the files.  Works with Mechanical CAD off too.
//   - Open as Part Studio (Mechanical CAD on): a .jpart in the project's Enclosure/ folder holding the board, that
//     feature with this dialog's numbers as its parameters, and a Board fit check.  The case there follows the
//     board: it is planned again when the outline, a mounting hole or a part changes (mechanical/board/enclosure-follow.ts).
import { E } from "../state";
import { state } from "../appstore";
import { engineAnalysis, engineHasAnalysis, engineUsable } from "../../engine/bridge";
import { cadEnabled } from "../../../../shared/cad";
import { KernelClient, enclosureStudioItems } from "../../../mechanical/api";
import { allDocs, openDoc, refreshDocs } from "../doc";
import { download, fileStem } from "../download";
import { checkField, ensureCss, form, h, lenField, messageBox, openDialog, selectField } from "./ui";

type P2 = [number, number];
interface EnclosureOptions { wall: number; floor: number; gap: number; topClearance: number; bottomClearance: number; minStandoff: number; lip: boolean; lipHeight: number; lipClearance: number; screw: string; lidScrews: boolean; openings: boolean; openingClearance: number; edgeReach: number; vents: boolean; ventWidth: number; ventPitch: number; skip: string[] }
interface Hole { ref: string; x: number; y: number; drill: number; screw: string; standoff: number; post: number; tap: number; clearance: number; length: number }
interface Opening { ref: string; side: string; x: number; y: number; along: P2; out: P2; width: number; height: number; z0: number; z1: number; overhang: boolean; bodies: string[] }
interface RecipeOp { op: "add" | "cut"; role: string; ref?: string; shape: { type: string; pts?: P2[]; holes?: P2[][]; x?: number; y?: number; r?: number; z0: number; z1: number } }
export interface EnclosurePlan {
  error?: string;
  options: EnclosureOptions; size: [number, number, number]; bbox: [number, number, number, number]; thickness: number;
  z: { bottom: number; floorTop: number; boardBottom: number; boardTop: number; split: number; ceiling: number; top: number };
  standoffHeight: number; tallest: { top: number; topRef: string; bottom: number; bottomRef: string };
  board: P2[][]; inner: P2[][]; outer: P2[][]; holes: Hole[]; openings: Opening[]; vents: number;
  screws: { size: string; length: number; count: number }; warnings: string[];
  bodies?: { name: string; ops: RecipeOp[] }[];
}

const KEY = "kui.enclosure.options";
const CSS = `
.encl{display:grid;grid-template-columns:minmax(230px,0.8fr) minmax(0,1.6fr);gap:12px;min-width:0}
.encl .note{color:var(--ink-3);font-size:var(--fs-2xs);margin:2px 0}
.encl .warn{color:var(--warn);font-size:var(--fs-2xs);margin:2px 0}
.encl .list{border:1px solid var(--line);overflow:auto;max-height:150px}
.encl .list label{display:flex;gap:6px;align-items:center;padding:3px 8px;border-bottom:1px solid var(--line);font-size:var(--fs-sm)}
.encl .list label small{color:var(--ink-3);margin-left:auto}
.encl canvas{width:100%;display:block;border:1px solid var(--line);background:var(--paper)}
.encl .sum{font-size:var(--fs-sm);margin:0 0 6px}
@media (max-width:760px){.encl{grid-template-columns:1fr}}
`;
let cssDone = false;
function css(): void { if (cssDone || typeof document === "undefined") return; cssDone = true; const s = document.createElement("style"); s.textContent = CSS; document.head.append(s); }

const fmt = (v: number): string => String(Math.round(v * 100) / 100);

function savedOptions(): Partial<EnclosureOptions> {
  try { const j = JSON.parse(localStorage.getItem(KEY) || "{}"); return j && typeof j === "object" ? j : {}; } catch { return {}; }
}

/** The plan from the board engine (C++ core), or an error a person can act on. */
export async function planEnclosure(options: Partial<EnclosureOptions>, recipe = true): Promise<EnclosurePlan | { error: string }> {
  if (!engineUsable()) return { error: "Enclosure from Board runs on the board engine, which is off or not loaded in this browser. Turn it on in Preferences > Board Engine, or use the desktop app." };
  const a = await engineAnalysis({ kind: "enclosure", options, recipe });
  if (!a) return { error: engineHasAnalysis("enclosure") ? "The board engine did not answer." : "This build of the board engine has no enclosure planner yet; reload the page." };
  return a as unknown as EnclosurePlan;
}

/** Build the plan's recipe with the part studio's kernel and write STEP (both bodies) or STL (one per body). */
export async function enclosureFiles(plan: EnclosurePlan, format: "step" | "stl"): Promise<{ name: string; data: Uint8Array }[]> {
  if (!plan.bodies) throw new Error("The plan has no recipe.");
  const client = new KernelClient();
  try {
    const params = { bodies: plan.bodies, bottom: plan.z.bottom, top: plan.z.top, printable: format === "stl" };
    const r = await client.regenerate([{ id: "enclosure", type: "board-enclosure", name: "Enclosure", suppressed: false, params: params as never }], 1);
    if (!r) throw new Error("The modelling worker did not answer.");
    const failed = r.features.find((f) => f.status === "error");
    if (failed) throw new Error(failed.message || "The enclosure could not be built.");
    if (format === "step") {
      const s = (await client.call("export-step", { format: "step", schema: "AP214", unit: "mm" } as never)) as unknown as { data: Uint8Array };
      return [{ name: "enclosure.step", data: s.data }];
    }
    const out: { name: string; data: Uint8Array }[] = [];
    for (const b of r.bodies) {
      const s = (await client.call("export-mesh", { format: "stl", resolution: "fine", unit: "mm", bodies: [b.id] } as never)) as unknown as { data: Uint8Array };
      out.push({ name: `enclosure-${String(b.name).toLowerCase()}.stl`, data: s.data });
    }
    return out;
  } finally { client.dispose(); }
}

/**
 * A part studio's text holding the enclosure of `board` (a document id): the board itself, the enclosure feature
 * with the plan's options, which follows the board, and the Board fit check.  Without a board, the plan's copy alone.
 */
export function enclosureStudioText(plan: EnclosurePlan, name: string, board: string | null = null): string {
  const sorted = (v: unknown): string => Array.isArray(v) ? "[" + v.map(sorted).join(",") + "]"
    : v && typeof v === "object" ? "{" + Object.keys(v).sort().map((k) => JSON.stringify(k) + ":" + sorted((v as Record<string, unknown>)[k])).join(",") + "}" : JSON.stringify(v);
  const items = [...enclosureStudioItems(plan, board, null, name).map((it) => (it.id === "enclosure" ? { ...it, id: crypto.randomUUID() } : it)),
    { id: "studio", rollback: null, type: "studio", units: "mm" }].sort((a, b) => (a.id < b.id ? -1 : 1));
  return '{"junction":"part-studio","version":1,"items":[\n' + items.map(sorted).join(",\n") + "\n]}\n";
}

function drawTop(cv: HTMLCanvasElement, p: EnclosurePlan): void {
  const dpr = window.devicePixelRatio || 1, W = cv.clientWidth || 520, H = cv.clientHeight || 300;
  cv.width = W * dpr; cv.height = H * dpr;
  const g = cv.getContext("2d"); if (!g) return;
  g.setTransform(dpr, 0, 0, dpr, 0, 0); g.clearRect(0, 0, W, H);
  const cs = getComputedStyle(cv), ink = cs.getPropertyValue("--ink").trim() || "#222", ink3 = cs.getPropertyValue("--ink-3").trim() || "#888", paper = cs.getPropertyValue("--paper").trim() || "#fff";
  const [x0, y0, x1, y1] = p.bbox, m = 14;
  const s = Math.min((W - 2 * m) / Math.max(x1 - x0, 1e-3), (H - 2 * m) / Math.max(y1 - y0, 1e-3));
  const ox = (W - (x1 - x0) * s) / 2 - x0 * s, oy = (H - (y1 - y0) * s) / 2 - y0 * s;
  const X = (x: number) => ox + x * s, Y = (y: number) => oy + y * s;
  const path = (polys: P2[][]) => { g.beginPath(); for (const q of polys) q.forEach((pt, i) => (i ? g.lineTo(X(pt[0]), Y(pt[1])) : g.moveTo(X(pt[0]), Y(pt[1])))); g.closePath(); };
  path(p.outer); g.fillStyle = ink3; g.globalAlpha = 0.55; g.fill(); g.globalAlpha = 1;
  path(p.inner); g.fillStyle = paper; g.fill();
  path(p.board); g.fillStyle = "rgba(40,150,90,0.35)"; g.fill(); g.strokeStyle = "rgb(30,120,70)"; g.lineWidth = 1; g.stroke();
  for (const b of p.bodies || []) for (const op of b.ops) if (op.role === "vent" && op.shape.pts) { path([op.shape.pts]); g.strokeStyle = ink3; g.stroke(); }
  for (const hh of p.holes) {
    g.beginPath(); g.arc(X(hh.x), Y(hh.y), Math.max(2, (Math.max(hh.post, hh.standoff) / 2) * s), 0, 2 * Math.PI); g.fillStyle = "rgb(230,170,50)"; g.fill();
    g.beginPath(); g.arc(X(hh.x), Y(hh.y), Math.max(1, ((hh.clearance || hh.drill) / 2) * s), 0, 2 * Math.PI); g.fillStyle = paper; g.fill();
  }
  const reach = p.options.gap + p.options.wall + 0.6;
  g.font = "11px var(--sans, sans-serif)"; g.textAlign = "center"; g.textBaseline = "middle";
  for (const o of p.openings) {
    const hw = o.width / 2, a = o.along, n = o.out;
    g.beginPath();
    g.moveTo(X(o.x - a[0] * hw), Y(o.y - a[1] * hw)); g.lineTo(X(o.x + a[0] * hw), Y(o.y + a[1] * hw));
    g.lineTo(X(o.x + a[0] * hw + n[0] * reach), Y(o.y + a[1] * hw + n[1] * reach)); g.lineTo(X(o.x - a[0] * hw + n[0] * reach), Y(o.y - a[1] * hw + n[1] * reach));
    g.closePath(); g.fillStyle = "rgb(220,70,70)"; g.fill();
    g.fillStyle = ink; g.fillText(o.ref, X(o.x + n[0] * (reach + 2)), Y(o.y + n[1] * (reach + 2)));
  }
}

function drawSide(cv: HTMLCanvasElement, p: EnclosurePlan): void {
  const dpr = window.devicePixelRatio || 1, W = cv.clientWidth || 520, H = cv.clientHeight || 110;
  cv.width = W * dpr; cv.height = H * dpr;
  const g = cv.getContext("2d"); if (!g) return;
  g.setTransform(dpr, 0, 0, dpr, 0, 0); g.clearRect(0, 0, W, H);
  const [x0, , x1] = p.bbox, z = p.z, w = p.options.wall, m = 10;
  const s = Math.min((W - 2 * m) / Math.max(x1 - x0, 1e-3), (H - 2 * m) / Math.max(z.top - z.bottom, 1e-3));
  const ox = (W - (x1 - x0) * s) / 2 - x0 * s, oy = (H - (z.top - z.bottom) * s) / 2 + z.top * s;
  const R = (a: number, z0: number, b: number, z1: number, c: string) => { g.fillStyle = c; g.fillRect(ox + a * s, oy - z1 * s, Math.max(1, (b - a) * s), Math.max(1, (z1 - z0) * s)); };
  const base = "rgb(160,166,176)", lid = "rgb(140,160,195)";
  R(x0, z.bottom, x1, z.floorTop, base); R(x0, z.bottom, x0 + w, z.split, base); R(x1 - w, z.bottom, x1, z.split, base);
  R(x0, z.ceiling, x1, z.top, lid); R(x0, z.split, x0 + w, z.top, lid); R(x1 - w, z.split, x1, z.top, lid);
  for (const hh of p.holes) { R(hh.x - hh.standoff / 2, z.floorTop, hh.x + hh.standoff / 2, 0, base); if (hh.post) R(hh.x - hh.post / 2, z.boardTop, hh.x + hh.post / 2, z.ceiling, lid); }
  let bx0 = Infinity, bx1 = -Infinity; for (const q of p.board) for (const pt of q) { bx0 = Math.min(bx0, pt[0]); bx1 = Math.max(bx1, pt[0]); }
  R(bx0, 0, bx1, z.boardTop, "rgb(40,150,90)");
  g.strokeStyle = "rgb(220,70,70)"; g.setLineDash([4, 3]); g.beginPath(); g.moveTo(ox + x0 * s, oy - z.split * s); g.lineTo(ox + x1 * s, oy - z.split * s); g.stroke(); g.setLineDash([]);
}

export function summaryOf(p: EnclosurePlan): string {
  const parts = [`Outside ${fmt(p.size[0])} × ${fmt(p.size[1])} × ${fmt(p.size[2])} mm.`, `Standoffs ${fmt(p.standoffHeight)} mm high under ${p.holes.length} hole${p.holes.length === 1 ? "" : "s"}.`,
    `Room above the board ${fmt(p.z.ceiling - p.z.boardTop)} mm (tallest ${p.tallest.topRef || "none"}).`];
  if (p.screws.size) parts.push(`Screws: ${p.screws.count} × ${p.screws.size} × ${p.screws.length ? fmt(p.screws.length) : "?"} mm.`);
  if (p.openings.length) parts.push(`${p.openings.length} opening${p.openings.length === 1 ? "" : "s"}.`);
  if (p.vents) parts.push(`${p.vents} vent slots.`);
  return parts.join(" ");
}

export function openEnclosure(ctx: ToolCtx): void {
  const doc = E.kdoc as KDoc | null;
  if (!doc || doc.type !== "pcb" || (doc as KDoc).fpEditor) { ctx.toast("Enclosure from Board needs a board"); return; }
  ensureCss(); css();
  const o = { wall: 2, floor: 2, gap: 0.5, topClearance: 2, bottomClearance: 1, minStandoff: 3, lip: true, lipHeight: 2, screw: "auto", lidScrews: true, openings: true, openingClearance: 0.5, vents: false, ...savedOptions() };
  const skip = new Set<string>(Array.isArray(o.skip) ? o.skip : []);
  const wall = lenField(o.wall, { key: "wall", units: "mm" }), floor = lenField(o.floor, { key: "floor", units: "mm" }), gap = lenField(o.gap, { key: "gap", units: "mm" });
  const above = lenField(o.topClearance, { key: "above", units: "mm" }), below = lenField(o.bottomClearance, { key: "below", units: "mm" }), standoff = lenField(o.minStandoff, { key: "standoff", units: "mm" });
  const screw = selectField<string>(o.screw, [["auto", "To fit the holes"], ["M2", "M2"], ["M2.5", "M2.5"], ["M3", "M3"], ["M4", "M4"]], { key: "screw" });
  const lip = checkField(!!o.lip, "Locating lip", { key: "lip" }), lipHeight = lenField(o.lipHeight, { key: "lipHeight", units: "mm" });
  const lidScrews = checkField(!!o.lidScrews, "Screw the lid through the board", { key: "lidScrews" });
  const vents = checkField(!!o.vents, "Vent slots in the lid", { key: "vents" });
  const openings = checkField(!!o.openings, "Openings for the parts at the edge", { key: "openings" });
  const clearance = lenField(o.openingClearance, { key: "openingClearance", units: "mm" });
  const list = h("div", { class: "list", "data-k": "openings" });
  const sum = h("p", { class: "sum", "data-k": "summary" }, "Planning…");
  const warns = h("div", { "data-k": "warnings" });
  const top = h("canvas", { style: "height:300px", "data-k": "top" }) as HTMLCanvasElement;
  const side = h("canvas", { style: "height:110px;margin-top:6px", "data-k": "side" }) as HTMLCanvasElement;
  let plan: EnclosurePlan | null = null, seq = 0, busy = false;

  const options = (): EnclosureOptions => ({ wall: wall.get(), floor: floor.get(), gap: gap.get(), topClearance: above.get(), bottomClearance: below.get(), minStandoff: standoff.get(),
    lip: lip.get(), lipHeight: lipHeight.get(), lipClearance: 0.2, screw: screw.get(), lidScrews: lidScrews.get(), openings: openings.get(), openingClearance: clearance.get(), edgeReach: 1, vents: vents.get(), ventWidth: 2, ventPitch: 4, skip: Array.from(skip) });

  async function refresh(): Promise<void> {
    const my = ++seq, opts = options();
    try { localStorage.setItem(KEY, JSON.stringify(opts)); } catch { /* private mode */ }
    // every candidate opening (nothing skipped) for the list, then the plan itself
    const [all, r] = await Promise.all([planEnclosure({ ...opts, skip: [] }, false), planEnclosure(opts, true)]);
    if (my !== seq) return;
    if ("error" in r && r.error) { plan = null; sum.textContent = r.error; warns.replaceChildren(); list.replaceChildren(); return; }
    plan = r as EnclosurePlan;
    const cands = "error" in all && all.error ? plan.openings : (all as EnclosurePlan).openings;
    list.replaceChildren(...(cands.length ? cands.map((op) => {
      const cb = h("input", { type: "checkbox", "data-ref": op.ref }) as HTMLInputElement; cb.checked = !skip.has(op.ref); cb.disabled = !openings.get();
      cb.addEventListener("change", () => { if (cb.checked) skip.delete(op.ref); else skip.add(op.ref); void refresh(); });
      return h("label", null, cb, h("b", null, op.ref), h("small", null, `${op.side}, ${fmt(op.width)} × ${fmt(op.height)} mm${op.overhang ? ", over the edge" : ""}`));
    }) : [h("p", { class: "note", style: "padding:6px 8px" }, "No connector sits at the board edge.")]));
    sum.textContent = summaryOf(plan);
    warns.replaceChildren(...plan.warnings.map((w) => h("p", { class: "warn" }, w)));
    drawTop(top, plan); drawSide(side, plan);
  }
  for (const f of [wall, floor, gap, above, below, standoff, lipHeight, clearance]) f.input.addEventListener("change", () => void refresh());
  for (const f of [lip, lidScrews, vents, openings]) f.input.addEventListener("change", () => void refresh());
  screw.input.addEventListener("change", () => void refresh());

  const stem = (): string => (fileStem().stem || "board") + "-enclosure";
  async function exportAs(format: "step" | "stl"): Promise<void> {
    if (!plan || busy) return;
    busy = true; sum.textContent = `Building the ${format.toUpperCase()}… (the modelling kernel loads the first time)`;
    try {
      const files = await enclosureFiles(plan, format);
      for (const f of files) download(new Blob([f.data as BlobPart], { type: "application/octet-stream" }), f.name.replace(/^enclosure/, stem()));
      sum.textContent = summaryOf(plan);
    } catch (e) { messageBox("Enclosure from Board", e instanceof Error ? e.message : String(e)); sum.textContent = summaryOf(plan); }
    finally { busy = false; }
  }
  async function openStudio(): Promise<void> {
    const pid = state.project?.projectId;
    if (!plan || busy) return;
    if (!pid) { messageBox("Enclosure from Board", "A part studio is made in an online project: open one first, or download the STEP."); return; }
    if (E.viewOnly) { messageBox("Enclosure from Board", "This project is read-only."); return; }
    busy = true;
    try {
      const { uploadFile } = await import("../../../../platform/doctabs/api");
      const made = await uploadFile(pid, "Enclosure", `${stem()}.jpart`, new Blob([enclosureStudioText(plan, "Enclosure from board", state.docId || null)], { type: "application/json" }));
      await refreshDocs();
      const d = allDocs().find((x) => x.docId === made.docId); if (d) await openDoc(d);
    } catch (e) { messageBox("Enclosure from Board", e instanceof Error ? e.message : String(e)); }
    finally { busy = false; }
  }

  const extra = [{ label: "Download STEP", fn: () => void exportAs("step") }, { label: "Download STL", fn: () => void exportAs("stl") }];
  if (cadEnabled()) extra.push({ label: "Open as Part Studio", fn: () => void openStudio() });
  openDialog({ title: "Enclosure from Board", width: 920, persist: true, noOk: true, cancelLabel: "Close", extra,
    build(body) {
      body.append(h("div", { class: "encl" },
        h("div", null,
          h("p", { class: "note" }, "A base and a lid fitted to the board outline: a standoff under every mounting hole, a post over it in the lid (one screw holds lid, board and base), and an opening in front of every connector at the edge. Heights come from the parts' 3D bodies; the STEP lines up with the board's own STEP export."),
          form([["Wall:", wall.el, "mm"], ["Floor and top:", floor.el, "mm"], ["Gap to the board:", gap.el, "mm"], ["Room above parts:", above.el, "mm"], ["Room below parts:", below.el, "mm"], ["Lowest standoff:", standoff.el, "mm"], ["Screws:", screw.el]]),
          lip.el, form([["Lip height:", lipHeight.el, "mm"]]), lidScrews.el, vents.el, openings.el, form([["Around each part:", clearance.el, "mm"]]), list),
        h("div", null, sum, warns, top, side)));
      void refresh();
    },
    cancel: () => true });
}
