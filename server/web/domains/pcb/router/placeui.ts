// Auto place — the editor side: Tools ▸ Auto Place Footprints….  Runs only when someone asks for it; the moves go
// through the editor's ordinary commit: one undo step, sent to everyone in the session as normal edits.
import { place, placeCandidates, placementChanges, PlaceOptions, PlaceResult, type PlaceCandidate } from "./place";
import { refOf } from "./route";
import "../../../shared/components/kselect";   // <k-select>, the themed drop-down these use in place of <select>

/* eslint-disable @typescript-eslint/no-explicit-any */
const root = globalThis as any;
const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? "" : "s"}`;
export interface AutoplaceSummary { moved: number; parts: number; groups: number; score: PlaceResult["score"] | null; ids: string[] }

/** Place and commit (headless; also the entry point for other tools).  `refs` limits it to those footprints. */
export function autoplace(ctx: any, opts: PlaceOptions & { refs?: string[] } = {}): AutoplaceSummary {
  const K = ctx.K || root.KiCadCanvas, P = root.PcbTools; const doc = ctx.doc; const none: AutoplaceSummary = { moved: 0, parts: 0, groups: 0, score: null, ids: [] };
  if (!doc || ctx.viewOnly) return none;
  const o: PlaceOptions = { footprints: opts.footprints, outline: opts.outline, spacing: opts.spacing, grid: opts.grid };
  if (!o.footprints && opts.refs && opts.refs.length) o.footprints = opts.refs.map((ref) => ({ ref }));
  const res = place(K, P, doc, P.designSettings(ctx.designSettings || null), o);
  const changes = placementChanges(K, P, doc, res.placements); const ids: string[] = changes.map((c: any) => c.id);
  if (changes.length) ctx.commit(changes, "auto place");
  if (ctx.requestRender) ctx.requestRender();
  return { moved: changes.length, parts: res.placements.length, groups: res.groups.length, score: res.score, ids };
}
/**
 * The placement from the C++ core (pcbnew/analysis/autoplace.cpp, kind autoplace: what the desktop's Auto Place runs)
 * when the engine runs, else null and the caller places with the TypeScript twin (the two agree:
 * tools/wasm-engine/compare/tools-compare.cjs ONLY=place).
 */
// the editor bundle's engine bridge (this module is bundled apart, in autoroute.js: never import engine/bridge here)
type EngineApi = { analysis(r: Record<string, unknown>): Promise<Record<string, unknown> | null>; hasAnalysis(kind: string): boolean };
const engineApi = (): EngineApi | null => { try { return (root.CollabEditor && root.CollabEditor.engine && root.CollabEditor.engine.hasAnalysis) ? root.CollabEditor.engine as EngineApi : null; } catch { return null; } };
const engineHasAnalysis = (kind: string): boolean => { const e = engineApi(); return !!e && e.hasAnalysis(kind); };
const engineAnalysis = async (r: { kind: string; [k: string]: unknown }): Promise<Record<string, unknown> | null> => { const e = engineApi(); return e ? e.analysis(r) : null; };
async function enginePlace(o: PlaceOptions): Promise<PlaceResult | null> {
  if (!engineHasAnalysis("autoplace")) return null;
  const a = await engineAnalysis({ kind: "autoplace", ...(o as Record<string, unknown>) });
  return a && !a.error && Array.isArray(a.placements) ? a as unknown as PlaceResult : null;
}
async function engineCandidates(o: PlaceOptions, n: number): Promise<PlaceCandidate[] | null> {
  if (!engineHasAnalysis("autoplace")) return null;
  const a = await engineAnalysis({ kind: "autoplace", ...(o as Record<string, unknown>), candidates: n });
  return a && !a.error && Array.isArray(a.candidates) ? a.candidates as PlaceCandidate[] : null;
}

/** autoplace for the dialog: the engine's placement when it runs, the same commit either way. */
export async function autoplaceShared(ctx: any, opts: PlaceOptions & { refs?: string[] } = {}): Promise<AutoplaceSummary> {
  const K = ctx.K || root.KiCadCanvas, P = root.PcbTools; const doc = ctx.doc; const none: AutoplaceSummary = { moved: 0, parts: 0, groups: 0, score: null, ids: [] };
  if (!doc || ctx.viewOnly) return none;
  const o: PlaceOptions = { footprints: opts.footprints, outline: opts.outline, spacing: opts.spacing, grid: opts.grid };
  if (!o.footprints && opts.refs && opts.refs.length) o.footprints = opts.refs.map((ref) => ({ ref }));
  const res = await enginePlace(o);
  if (!res) return autoplace(ctx, opts);
  const changes = placementChanges(K, P, doc, res.placements); const ids: string[] = changes.map((c: any) => c.id);
  if (changes.length) ctx.commit(changes, "auto place");
  if (ctx.requestRender) ctx.requestRender();
  return { moved: changes.length, parts: res.placements.length, groups: res.groups.length, score: res.score, ids };
}

export function placeSummaryText(s: AutoplaceSummary): string {
  if (!s.parts) return "Auto place: no footprints to place";
  let t = `Auto place: ${plural(s.moved, "footprint")} moved in ${plural(s.groups, "group")}`;
  if (s.score) { t += `, ${s.score.ratsnest.toFixed(0)} mm of connections left to route`; const bad = s.score.overlaps + s.score.outside; if (bad) t += ` — ${plural(bad, "footprint")} could not be fitted cleanly`; }
  return t;
}

const FIELD = "font:inherit;background:var(--panel);color:inherit;border:1px solid var(--line);border-radius:var(--r-2);padding:3px 5px";
/** Tools ▸ Auto Place Footprints…: the command behind the menu entry. */
export function openPlace(ctx: any): boolean {
  if (!ctx || !ctx.doc) return false; if (ctx.viewOnly) { ctx.toast("View-only access"); return true; }
  const KD = root.KDialogs, P = root.PcbTools, K = ctx.K || root.KiCadCanvas; if (!KD || typeof document === "undefined") { ctx.toast("Auto place: dialogs are unavailable here"); return true; }
  const doc = ctx.doc; const all: string[] = [], sel: string[] = []; const ids: Set<string> = P.selectionIds(ctx);
  for (const it of doc.items.values()) if (it.kind === "footprint") { const r = refOf(K, it.node); if (!r) continue; all.push(r); if (ids.has(it.id)) sel.push(r); }
  if (!all.length) { ctx.toast("Auto place: the board has no footprints"); return true; }
  const hasOutline = !!P.boardOutline(doc).outline; let scope: HTMLSelectElement, spacing: HTMLInputElement, cands: HTMLInputElement;
  const row = (body: HTMLElement, label: string, control: HTMLElement) => { const r = document.createElement("label"); r.style.cssText = "display:grid;grid-template-columns:150px 1fr;gap:8px;align-items:center;margin:4px 0"; const s = document.createElement("span"); s.textContent = label; r.append(s, control); body.appendChild(r); };
  const note = (body: HTMLElement, text: string) => { const p = document.createElement("p"); p.className = "note"; p.style.margin = "6px 0"; p.textContent = text; body.appendChild(p); };
  KD.open({
    title: "Auto Place Footprints", width: 470, okLabel: "Place",
    build(body: HTMLElement) {
      scope = document.createElement("k-select"); scope.dataset.k = "scope"; scope.style.cssText = FIELD;
      scope.add(new Option(`All unlocked footprints (${all.length})`, "all"));
      if (sel.length) { scope.add(new Option(`Selected footprints (${sel.length})`, "sel")); scope.value = "sel"; }
      row(body, "Place", scope);
      spacing = document.createElement("input"); spacing.type = "number"; spacing.min = "0"; spacing.step = "0.05"; spacing.value = "0.5"; spacing.dataset.k = "spacing"; spacing.style.cssText = FIELD + ";width:90px;justify-self:start";
      row(body, "Spacing (mm)", spacing);
      cands = document.createElement("input"); cands.type = "number"; cands.min = "1"; cands.max = "8"; cands.step = "1"; cands.value = "1"; cands.dataset.k = "candidates"; cands.style.cssText = FIELD + ";width:90px;justify-self:start";
      row(body, "Candidates", cands);
      note(body, "Small parts are gathered around the larger part they connect to, each group is laid out as a tight block, and the blocks are then placed and rotated where their connections are shortest. Footprints that are not being placed, and parts nothing connects to such as mounting holes, stay where they are and are kept clear of.");
      note(body, "Candidates above 1 runs the placement that many ways (spacing and board fill changed), ranks the results by the length left to route, clashes and area, and lets you pick one.");
      note(body, hasOutline ? "Parts are kept inside the board outline. Tracks already attached to a footprint are not moved with it." : "The board has no outline yet: parts are placed in an area sized for them, and you can draw the outline around the result.");
    },
    ok() {
      const sp = Math.max(0, +spacing.value || 0); const n = Math.max(1, Math.min(8, Math.floor(+cands.value || 1)));
      if (n > 1) { void showCandidates(ctx, { footprints: scope.value === "sel" ? sel.map((ref) => ({ ref })) : undefined, spacing: sp }, n); return undefined; }
      void autoplaceShared(ctx, { refs: scope.value === "sel" ? sel : undefined, spacing: sp }).then((s) => ctx.toast(placeSummaryText(s), 6000));
      return undefined;
    },
  });
  return true;
}

/** The ranked candidates of Auto Place Footprints: a table best first; the chosen row is committed as one undo step. */
async function showCandidates(ctx: any, base: PlaceOptions, n: number): Promise<void> {
  const KD = root.KDialogs, P = root.PcbTools, K = ctx.K || root.KiCadCanvas; const doc = ctx.doc;
  const list: PlaceCandidate[] = (await engineCandidates(base, n)) || placeCandidates(K, P, doc, P.designSettings(ctx.designSettings || null), base, n);
  if (!list.length) { ctx.toast("Auto place: no candidate could be placed"); return; }
  let pick = 0; const rows: HTMLTableRowElement[] = [];
  const mark = () => rows.forEach((r, i) => { r.style.background = i === pick ? "var(--sel-soft)" : ""; });
  KD.open({ title: "Placement Candidates", width: 620, okLabel: "Place",
    build(body: HTMLElement) {
      const p = document.createElement("p"); p.className = "note"; p.style.margin = "0 0 8px"; p.textContent = `${list.length} placements, best first. Cost is the ratsnest length plus 50 mm for each clash or part off the board and a little for the area.`; body.append(p);
      const t = document.createElement("table"); t.style.cssText = "width:100%;border-collapse:collapse;font-size:12px";
      const cell = (tr: HTMLElement, text: string, num = false, th = false) => { const c = document.createElement(th ? "th" : "td"); c.textContent = text; c.style.cssText = `padding:3px 6px;border-bottom:1px solid var(--line);text-align:${num ? "right" : "left"}${num ? ";font-family:var(--mono,monospace)" : ""}`; tr.append(c); };
      const head = document.createElement("tr"); for (const h of ["Rank", "Choice", "Cost", "Ratsnest (mm)", "Clashes", "Outside", "Area (mm²)"]) cell(head, h, false, true); t.append(head);
      list.forEach((c, i) => {
        const tr = document.createElement("tr"); tr.style.cursor = "pointer"; tr.dataset.rank = String(c.rank);
        const s = c.result.score; cell(tr, String(c.rank), true); cell(tr, c.choice); cell(tr, c.cost.toFixed(1), true); cell(tr, s.ratsnest.toFixed(0), true); cell(tr, String(s.overlaps + s.courtyardClashes), true); cell(tr, String(s.outside), true); cell(tr, s.area.toFixed(0), true);
        tr.addEventListener("click", () => { pick = i; mark(); }); rows.push(tr); t.append(tr);
      });
      body.append(t); mark();
    },
    ok() {
      const c = list[pick]; const changes = placementChanges(K, P, doc, c.result.placements);
      if (changes.length) ctx.commit(changes, "auto place"); if (ctx.requestRender) ctx.requestRender();
      ctx.toast(placeSummaryText({ moved: changes.length, parts: c.result.placements.length, groups: c.result.groups.length, score: c.result.score, ids: changes.map((x: any) => x.id) }) + ` (candidate ${c.rank}: ${c.choice})`, 6000);
      return undefined;
    } });
}
