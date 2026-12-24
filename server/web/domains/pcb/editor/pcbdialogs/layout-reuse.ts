// pcbdialogs/layout-reuse.ts — Tools > Reuse Past Layout...: how the selected chip was placed on the person's other
// boards (with its decoupling capacitors, crystal and the rest of its cluster), applied here (Zuken's Smart Design
// Reuse).  Finding the boards is the server's (GET /api/layout-reuse/search), reading each cluster and planning the
// moves the shared C++ core's (pcbnew/analysis/layout_reuse.cpp via ai/layout-reuse.ts); the desktop's
// DIALOG_LAYOUT_REUSE shows the same answer.  Apply is one undoable commit (apply_changes op reuse_layout).
import { E } from "../state";
import { checkField, ensureCss, form, h, lenField, messageBox, openDialog, selectField } from "./ui";
import { findLayouts, type ReuseAnswer, type ReuseCandidate } from "../../ai/layout-reuse";
import { buildProposal } from "../../ai/proposals";

const KEY = "kui.layoutReuse.options";
const CSS = `
.reuse{display:grid;grid-template-columns:minmax(0,1.1fr) minmax(0,1fr);gap:12px;min-width:0}
.reuse .note{color:var(--ink-3);font-size:var(--fs-2xs);margin:2px 0}
.reuse .warn{color:var(--warn);font-size:var(--fs-2xs);margin:2px 0}
.reuse table{width:100%;border-collapse:collapse;font-size:var(--fs-sm)}
.reuse th,.reuse td{padding:3px 6px;border-bottom:1px solid var(--line);text-align:left;white-space:nowrap}
.reuse td.n,.reuse th.n{text-align:right}
.reuse tr[data-i]{cursor:pointer}
.reuse tr.on{background:var(--sel, rgba(80,140,255,.15))}
.reuse .list{border:1px solid var(--line);overflow:auto;max-height:260px}
.reuse canvas{width:100%;height:260px;display:block;border:1px solid var(--line);background:var(--paper)}
@media (max-width:760px){.reuse{grid-template-columns:1fr}}
`;
let cssDone = false;
function css(): void { if (cssDone || typeof document === "undefined") return; cssDone = true; const s = document.createElement("style"); s.textContent = CSS; document.head.append(s); }

interface Saved { radius?: number; routing?: boolean; online?: boolean; self?: boolean }
function saved(): Saved { try { const j = JSON.parse(localStorage.getItem(KEY) || "{}"); return j && typeof j === "object" ? j : {}; } catch { return {}; } }

/** The footprints worth reusing a layout round (more pads than a cluster part has), by reference. */
function chips(doc: KDoc): { id: string; ref: string; label: string; pads: number }[] {
  const K = (window as any).KiCadCanvas;
  const out: { id: string; ref: string; label: string; pads: number }[] = [];
  for (const it of doc.items.values() as Iterable<any>) {
    if (it.kind !== "footprint" || !it.ref) continue;
    const pads = new Set(K.kids(it.node, "pad").map((p: any) => K.str(p[1])).filter((n: string) => n)).size;
    const v = K.kids(it.node, "property").find((p: any) => K.str(p[1]) === "Value");
    out.push({ id: it.id, ref: it.ref, pads, label: `${it.ref}  ${v ? K.str(v[2]) : ""}  (${String(K.str(it.node[1])).split(":").pop()})` });
  }
  return out.sort((a, b) => a.ref.localeCompare(b.ref, undefined, { numeric: true }));
}

function drawPlan(cv: HTMLCanvasElement, doc: KDoc, chipId: string, c: ReuseCandidate | null): void {
  const dpr = window.devicePixelRatio || 1, W = cv.clientWidth || 360, H = cv.clientHeight || 260;
  cv.width = W * dpr; cv.height = H * dpr;
  const g = cv.getContext("2d"); if (!g) return;
  g.setTransform(dpr, 0, 0, dpr, 0, 0); g.clearRect(0, 0, W, H);
  if (!c) return;
  const K = (window as any).KiCadCanvas;
  const cs = getComputedStyle(cv), ink = cs.getPropertyValue("--ink").trim() || "#222", ink3 = cs.getPropertyValue("--ink-3").trim() || "#888";
  const chip = doc.items.get(chipId) as any; const box = chip ? chip.bbox : null;
  const pts: number[][] = [];
  if (box) pts.push([box[0], box[1]], [box[2], box[3]]);
  for (const m of c.plan.moves) pts.push([m.x, m.y]);
  for (const t of c.plan.tracks) pts.push(t.start, t.end);
  for (const v of c.plan.vias) pts.push(v.at);
  if (!pts.length) return;
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const p of pts) { x0 = Math.min(x0, p[0]); y0 = Math.min(y0, p[1]); x1 = Math.max(x1, p[0]); y1 = Math.max(y1, p[1]); }
  x0 -= 2; y0 -= 2; x1 += 2; y1 += 2;
  const s = Math.min(W / Math.max(x1 - x0, 1e-3), H / Math.max(y1 - y0, 1e-3));
  const ox = (W - (x1 - x0) * s) / 2 - x0 * s, oy = (H - (y1 - y0) * s) / 2 - y0 * s;
  const X = (x: number) => ox + x * s, Y = (y: number) => oy + y * s;
  if (box) { g.strokeStyle = ink; g.lineWidth = 1; g.strokeRect(X(box[0]), Y(box[1]), (box[2] - box[0]) * s, (box[3] - box[1]) * s); }
  g.lineCap = "round";
  for (const t of c.plan.tracks) {
    g.strokeStyle = t.layer === "F.Cu" ? "rgb(200,52,52)" : t.layer === "B.Cu" ? "rgb(77,127,196)" : "rgb(194,194,0)";
    g.lineWidth = Math.max(1, t.width * s);
    g.beginPath(); g.moveTo(X(t.start[0]), Y(t.start[1]));
    if (t.mid) g.quadraticCurveTo(X(2 * t.mid[0] - (t.start[0] + t.end[0]) / 2), Y(2 * t.mid[1] - (t.start[1] + t.end[1]) / 2), X(t.end[0]), Y(t.end[1]));
    else g.lineTo(X(t.end[0]), Y(t.end[1]));
    g.stroke();
  }
  for (const v of c.plan.vias) { g.beginPath(); g.arc(X(v.at[0]), Y(v.at[1]), Math.max(2, (v.size / 2) * s), 0, 2 * Math.PI); g.fillStyle = "rgb(180,180,180)"; g.fill(); g.strokeStyle = ink3; g.lineWidth = 1; g.stroke(); }
  g.font = "10px var(--sans, sans-serif)"; g.textAlign = "center"; g.textBaseline = "middle";
  for (const m of c.plan.moves) {
    const it = [...doc.items.values()].find((x: any) => x.kind === "footprint" && x.ref === m.ref) as any;
    const b = it ? it.bbox : null;
    let hw = b ? (b[2] - b[0]) / 2 : 0.6, hh = b ? (b[3] - b[1]) / 2 : 0.4;
    const cur = it ? (K.atOf(it.node)[2] || 0) : 0; const turn = Math.abs(((m.rotation - cur) % 180 + 180) % 180);
    if (turn > 45 && turn < 135) [hw, hh] = [hh, hw];
    g.strokeStyle = "rgb(0,150,120)"; g.lineWidth = 1; g.strokeRect(X(m.x - hw), Y(m.y - hh), 2 * hw * s, 2 * hh * s);
    g.fillStyle = ink; g.fillText(m.ref, X(m.x), Y(m.y + hh) + 7);
  }
}

export function openLayoutReuse(ctx: ToolCtx): void {
  const doc = E.kdoc as KDoc | null;
  if (!doc || doc.type !== "pcb" || (doc as any).fpEditor) { ctx.toast("Reuse Past Layout needs a board"); return; }
  ensureCss(); css();
  const list = chips(doc);
  // the chip: the selected footprint, else the first with many pads
  const sel = Array.from(ctx.selection || []).map((id) => list.find((c) => c.id === id)).find(Boolean);
  const first = sel || list.find((c) => c.pads > 8) || list[0];
  if (!first) { ctx.toast("The board has no footprints"); return; }
  const o = { radius: 6, routing: true, online: true, self: true, ...saved() };
  const chip = selectField<string>(first.ref, list.filter((c) => c.pads > 8 || c === first).map((c) => [c.ref, c.label] as [string, string]), { key: "chip" });
  const radius = lenField(o.radius, { key: "radius", units: "mm" });
  const routing = checkField(o.routing !== false, "Bring tracks and vias", { key: "routing" });
  const online = checkField(o.online !== false, "My other projects", { key: "online" });
  const self = checkField(o.self !== false, "This board", { key: "self" });
  const rows = h("tbody", null);
  const table = h("div", { class: "list", "data-k": "candidates" }, h("table", null,
    h("thead", null, h("tr", null, h("th", null, "Board"), h("th", null, "Chip"), h("th", { class: "n" }, "Parts"), h("th", { class: "n" }, "Tracks"), h("th", { class: "n" }, "Vias"), h("th", { class: "n" }, "Match"))), rows));
  const status = h("p", { class: "note", "data-k": "status" }, "Searching…");
  const details = h("div", { "data-k": "details" });
  const cv = h("canvas", { "data-k": "preview" }) as HTMLCanvasElement;
  let answer: ReuseAnswer | null = null, pick = -1, seq = 0, busy = false, api: { close(): void } | null = null;

  const chipId = (): string => (list.find((c) => c.ref === chip.get()) || first).id;
  function show(): void {
    const c = answer && pick >= 0 ? answer.candidates[pick] : null;
    for (const tr of Array.from(rows.children)) tr.classList.toggle("on", Number((tr as HTMLElement).dataset.i) === pick);
    drawPlan(cv, doc!, chipId(), c);
    if (!c) { details.replaceChildren(); return; }
    const p = c.plan, out: HTMLElement[] = [];
    out.push(h("p", { class: "note" }, `${p.matched} of ${p.members} parts matched; ${p.moves.length} to move, ${p.tracks.length} track${p.tracks.length === 1 ? "" : "s"} and ${p.vias.length} via${p.vias.length === 1 ? "" : "s"} to add${p.mirrored ? " (mirrored: the chips are on different sides)" : ""}.`));
    for (const u of p.unmatched) out.push(h("p", { class: "warn" }, `No part for ${u.ref} (${u.value}): ${u.why}.`));
    if (p.left.length) out.push(h("p", { class: "note" }, `Wired to the chip here but not in that layout: ${p.left.join(", ")}.`));
    for (const ov of p.overlaps) out.push(h("p", { class: "warn" }, `${ov.ref} would land on ${ov.with}.`));
    if (p.conflicts.length) out.push(h("p", { class: "warn" }, `${p.conflicts.length} new piece${p.conflicts.length === 1 ? "" : "s"} of copper come too close to other nets; run DRC after.`));
    for (const n of p.notes) out.push(h("p", { class: "note" }, n));
    details.replaceChildren(...out);
    ctx.setHighlight(new Set(p.moves.map((m) => [...doc!.items.values()].find((x: any) => x.kind === "footprint" && x.ref === m.ref)).filter(Boolean).map((x: any) => x.id)));
    ctx.requestRender();
  }

  async function search(): Promise<void> {
    const my = ++seq; answer = null; pick = -1; rows.replaceChildren(); details.replaceChildren(); status.textContent = "Searching your boards…"; show();
    const opts = { radius: radius.get(), routing: routing.get(), online: online.get(), self: self.get() };
    try { localStorage.setItem(KEY, JSON.stringify(opts)); } catch { /* private mode */ }
    let a: ReuseAnswer;
    try { a = await findLayouts(doc!, { ref: chip.get(), ...opts, max: 20 }, ctx.docId); }
    catch (e) { if (my === seq) status.textContent = e instanceof Error ? e.message : String(e); return; }
    if (my !== seq) return;
    answer = a;
    rows.replaceChildren(...a.candidates.map((c, i) => {
      const tr = h("tr", { "data-i": String(i) }, h("td", null, c.source.name), h("td", null, c.ref), h("td", { class: "n" }, `${c.matched} / ${c.members}`), h("td", { class: "n" }, String(c.tracks)), h("td", { class: "n" }, String(c.vias)), h("td", { class: "n" }, `${c.score}%`));
      tr.addEventListener("click", () => { pick = i; show(); });
      return tr;
    }));
    const skipped = a.skipped.slice(0, 4).map((s) => `${s.source}${s.ref ? " " + s.ref : ""}: ${s.why}`);
    status.textContent = a.candidates.length ? `${a.candidates.length} layout${a.candidates.length === 1 ? "" : "s"} of ${chip.get()} found${a.searched !== undefined ? ` in ${a.searched} board${a.searched === 1 ? "" : "s"}` : ""}.${a.online ? ` (${a.online})` : ""}`
      : `No other layout of ${chip.get()} was found.${skipped.length ? " " + skipped.join("; ") + "." : ""}${a.online ? ` (${a.online})` : ""}`;
    pick = a.candidates.length ? 0 : -1; show();
  }

  async function apply(): Promise<boolean> {
    const c = answer && pick >= 0 ? answer.candidates[pick] : null;
    if (!c || busy) return false;
    if (E.viewOnly) { messageBox("Reuse Past Layout", "This board is read-only."); return false; }
    busy = true;
    try {
      const prop = await buildProposal({ title: `Reuse the layout of ${chip.get()}`, edits: [{ op: "reuse_layout", ref: chip.get(), template: c.template, routing: routing.get(), anyway: true }] });
      ctx.commit(prop.changes, `Reuse Layout of ${chip.get()} from ${c.source.name}`);
      ctx.setHighlight(null); ctx.requestRender();
      ctx.toast(prop.lines.map((l) => l.text).join("; "));
      return true;
    } catch (e) { messageBox("Reuse Past Layout", e instanceof Error ? e.message : String(e)); return false; }
    finally { busy = false; }
  }

  chip.input.addEventListener("change", () => void search());
  for (const f of [routing, online, self]) f.input.addEventListener("change", () => void search());
  radius.input.addEventListener("change", () => void search());

  openDialog({ title: "Reuse Past Layout", width: 900, persist: true, okLabel: "Apply Layout", cancelLabel: "Close",
    build(body, a) {
      api = a;
      body.append(h("div", { class: "reuse" },
        h("div", null,
          h("p", { class: "note" }, "Place the chip's decoupling capacitors, crystal and other small parts the way they sat round the same chip on another board, with their tracks and vias. Each part there is matched to the part here wired to the same pins of the chip."),
          form([["Chip:", chip.el], ["Cluster radius:", radius.el, "mm"]]), h("div", null, online.el, self.el, routing.el), status, table),
        h("div", null, cv, details)));
      void search();
    },
    ok: () => { void apply().then((done) => { if (done) api?.close(); }); return false; },
    cancel: () => { ctx.setHighlight(null); ctx.requestRender(); return true; } });
}
