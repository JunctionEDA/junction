// ai/layout-reuse.ts — Reuse a past layout (Tools > Reuse Past Layout..., MCP layout_reuse, apply_changes op
// reuse_layout): the boards of the person's other projects that hold the same chip come from the server
// (GET /api/layout-reuse/search, src/layout_reuse.rs); reading each one's cluster round the chip and planning where
// the parts here go is the shared C++ core's (pcbnew/analysis/layout_reuse.cpp, analysis kind "layout_reuse"), run
// by the page's board engine or the MCP host's.  Nothing here decides a placement.
import { ED, K, ToolError } from "./design";

export interface ReuseMove { ref: string; x: number; y: number; rotation: number; side: "front" | "back"; from: string; fit_mm: number }
export interface ReuseTrack { start: [number, number]; end: [number, number]; mid?: [number, number]; width: number; layer: string; net: string }
export interface ReuseVia { at: [number, number]; size: number; drill: number; net: string; layers: [string, string]; via_type: string }
export interface ReusePlan {
  moves: ReuseMove[]; tracks: ReuseTrack[]; vias: ReuseVia[];
  unmatched: { ref: string; footprint: string; value: string; why: string }[]; left: string[];
  overlaps: { ref: string; with: string }[]; conflicts: { net: string; layer: string; at: [number, number]; with: string; with_net: string }[];
  notes: string[]; matched: number; members: number; mirrored: boolean; turn: number; fit_mm: number; pairs: Record<string, string>;
}
export interface ReuseCandidate {
  source: { id: string; name: string; self: boolean }; ref: string; footprint: string; value: string; score: number;
  members: number; matched: number; tracks: number; vias: number; template: unknown; plan: ReusePlan;
}
export interface ReuseAnswer {
  error?: string;
  anchor: { ref: string; footprint: string; value: string; side: string; parts: string[] };
  candidates: ReuseCandidate[]; skipped: { source: string; ref?: string; why: string }[];
  searched?: number; online?: string;
}
export interface ReuseOptions {
  /** the chip here */ ref: string;
  /** a template from an earlier answer: plan it, no search */ template?: unknown;
  radius?: number; routing?: boolean; self?: boolean; online?: boolean; projects?: string[]; max?: number;
  /** board texts the caller has already (desktop-picked files, tests) */ sources?: { id?: string; name?: string; pcb: string; refs?: string[] }[];
}

/** The page's or the MCP host's board engine, or null. */
function engineRunner(): ((r: Record<string, unknown>) => Promise<Record<string, unknown> | null>) | null {
  const ed = ED(); if (!ed) return null;
  if (typeof ed.engineAnalysis === "function") return ed.engineAnalysis;
  if (ed.engine && typeof ed.engine.hasAnalysis === "function" && ed.engine.hasAnalysis("layout_reuse") && typeof ed.engine.analysis === "function") return ed.engine.analysis;
  return null;
}

/** The footprint id and value of a footprint on the board, by reference. */
function chipOf(doc: any, ref: string): { fpid: string; value: string } {
  const k = K();
  for (const it of doc.items.values() as Iterable<any>) {
    if (it.kind !== "footprint" || it.ref !== ref) continue;
    const fpid = typeof it.node[1] === "string" ? k.str(it.node[1]) : "";
    const v = k.kids(it.node, "property").find((p: any) => k.str(p[1]) === "Value");
    return { fpid, value: v ? k.str(v[2]) : "" };
  }
  throw new ToolError(`there is no ${ref} on the board`);
}

/** The person's other boards that hold the chip, with their text (GET /api/layout-reuse/search). */
export async function searchBoards(fpid: string, value: string, exclude: string | null, projects?: string[], limit = 12): Promise<{ sources: { id: string; name: string; pcb: string; refs: string[] }[]; searched: number; error?: string }> {
  const q = new URLSearchParams({ footprint: fpid, value, text: "1", limit: String(limit) });
  if (exclude) q.set("exclude", exclude);
  if (projects && projects.length) q.set("projects", projects.join(","));
  let r: Response;
  try { r = await fetch(`/api/layout-reuse/search?${q}`, { credentials: "same-origin" }); } catch { return { sources: [], searched: 0, error: "the server could not be reached" }; }
  if (r.status === 401) return { sources: [], searched: 0, error: "sign in to look in your other projects" };
  if (!r.ok) return { sources: [], searched: 0, error: `the server refused the search (${r.status})` };
  const j: any = await r.json();
  const sources = (Array.isArray(j.sources) ? j.sources : []).filter((s: any) => typeof s.text === "string")
    .map((s: any) => ({ id: String(s.doc_id), name: `${s.project_name} / ${s.path}`, pcb: s.text as string, refs: Array.isArray(s.refs) ? s.refs.map(String) : [] }));
  return { sources, searched: Number(j.searched) || 0 };
}

/**
 * The candidates for the chip `ref` on this board: its other layouts on the person's boards (and this one), each
 * with the plan of what would move and what copper would come along.  With `template`, only that one's plan.
 */
export async function findLayouts(doc: any, o: ReuseOptions, docId: string | null): Promise<ReuseAnswer> {
  const run = engineRunner();
  if (!run) throw new ToolError("Reuse Past Layout runs on the board engine, which is not loaded here (Preferences > Board Engine, or the desktop app)");
  const chip = chipOf(doc, o.ref);
  const request: Record<string, unknown> = { kind: "layout_reuse", anchor: o.ref, radius: o.radius, routing: o.routing !== false, self: o.self !== false, max: o.max };
  let online: string | undefined, searched: number | undefined;
  if (o.template) request.template = o.template;
  else {
    const sources: unknown[] = [...(o.sources || [])];
    if (o.online !== false) {
      const s = await searchBoards(chip.fpid, chip.value, docId, o.projects);
      sources.push(...s.sources); searched = s.searched; online = s.error;
    }
    request.sources = sources;
  }
  const a = await run(request);
  if (!a) throw new ToolError("this build of the board engine has no layout reuse yet; reload the page");
  if (typeof a.error === "string") throw new ToolError(a.error);
  if (o.template) return { anchor: a.anchor as ReuseAnswer["anchor"], candidates: [{ source: { id: "", name: "the template", self: false }, ref: "", footprint: "", value: "", score: 0, members: (a.plan as ReusePlan).members, matched: (a.plan as ReusePlan).matched, tracks: (a.plan as ReusePlan).tracks.length, vias: (a.plan as ReusePlan).vias.length, template: o.template, plan: a.plan as ReusePlan }], skipped: [] };
  return Object.assign(a as unknown as ReuseAnswer, { searched, online });
}

/** The candidate an edit names: an index into the answer, or a source (id, name, or "this board") and chip ref. */
export function pickCandidate(ans: ReuseAnswer, which: unknown): ReuseCandidate {
  const list = ans.candidates || [];
  if (!list.length) {
    const why = (ans.skipped || []).slice(0, 4).map((s) => `${s.source}${s.ref ? " " + s.ref : ""}: ${s.why}`).join("; ");
    throw new ToolError(`no other layout of ${ans.anchor.ref} was found${why ? ` (${why})` : ""}${ans.online ? `; ${ans.online}` : ""}`);
  }
  if (which === undefined || which === null) return list[0];
  if (typeof which === "number") { const c = list[which]; if (!c) throw new ToolError(`candidate is 0..${list.length - 1}`); return c; }
  if (typeof which === "object") {
    const w = which as { source?: string; document?: string; ref?: string };
    const s = String(w.source || w.document || "").toLowerCase();
    const c = list.find((x) => (!s || x.source.id.toLowerCase() === s || x.source.name.toLowerCase().includes(s)) && (!w.ref || x.ref === w.ref));
    if (!c) throw new ToolError(`no candidate matches ${JSON.stringify(which)}; candidates: ${list.map((x, i) => `${i} ${x.source.name} ${x.ref}`).join(", ")}`);
    return c;
  }
  throw new ToolError("candidate is an index from layout_reuse find, or {source, ref}");
}

/** One line for a candidate. */
export function candidateLine(c: ReuseCandidate): string {
  return `${c.source.name} ${c.ref}: ${c.matched} of ${c.members} part${c.members === 1 ? "" : "s"} matched, ${c.plan.moves.length} to move, ${c.plan.tracks.length} track${c.plan.tracks.length === 1 ? "" : "s"} and ${c.plan.vias.length} via${c.plan.vias.length === 1 ? "" : "s"} to add`;
}
