// web/domains/pcb/sim/em-run — the simulate_em tool, shared by the MCP host (the server's openEMS queue,
// src/em_sim.rs) and the harness's local engine (openEMS on this computer): the board read out as a model
// (em-model.ts), the run started and followed, and its answer put in words (em-result.ts).
/* eslint-disable @typescript-eslint/no-explicit-any */
import type { FabContext } from "../fab";
import { EmError, emModel, type EmOptions, type EmPlan } from "./em-model";
import { emPlotSvg, emVerdict, type EmResult } from "./em-result";
import { solveFeed } from "./em-line";
import { writeTouchstone } from "./si-channel";

export interface EmIO {
  /** POST a JSON body, answer the parsed reply (throw with the server's message on failure) */
  post(path: string, body: unknown): Promise<any>;
  get(path: string): Promise<any>;
  del(path: string): Promise<any>;
  sleep(ms: number): Promise<void>;
  /** how the plot writes its labels (the MCP picture draws them as stroke-font paths: the server has no fonts) */
  text?: (s: string, x: number, y: number, size: number, anchor: "start" | "middle" | "end", fill: string) => string;
}

/** What the person or the model passes (the tool's arguments). */
export interface EmArgs {
  antenna?: string; net?: string; source?: string; load?: string; mode?: "auto" | "antenna" | "line";
  band_ghz?: [number, number]; fmin_ghz?: number; fmax_ghz?: number; quality?: "draft" | "normal" | "fine";
  margin_mm?: number; whole_board?: boolean; farfield?: boolean; z0?: number;
  /** seconds to wait for the answer before handing back the job to ask about later (0: start and return) */
  wait_s?: number;
  /** a run started earlier: its progress or its answer */
  job?: string;
  /** stop that run */
  stop?: boolean;
  /** only read the board out (what would be simulated, and the model's size); nothing is run */
  model_only?: boolean;
  /** "auto" (default): a feed check (mode line) is solved as transmission lines at once, an antenna in 3D by openEMS;
   *  "openems" runs the 3D solve for a feed too (minutes); "line" never runs openEMS */
  engine?: "auto" | "line" | "openems";
  /** "touchstone": also write the S-parameters as a Touchstone file (.s1p, or .s2p for a feed between two ports:
   *  openEMS then drives the second port in a run of its own for S12 and S22) */
  output?: "summary" | "touchstone";
}

/** The answer's S-parameters as a Touchstone file, when it has them. */
export function emTouchstone(res: EmResult, title: string): { name: string; text: string } | null {
  const sp = res.sparams; if (!sp || !sp.s11 || !sp.s11.length) return null;
  const two = sp.ports === 2 && sp.s21 && sp.s12 && sp.s22;
  const s = res.f.map((_, k) => (two ? [[sp.s11[k], sp.s12![k]], [sp.s21![k], sp.s22![k]]] : [[sp.s11[k]]]) as [number, number][][]);
  const base = title.replace(/[^\w.-]+/g, "_").replace(/^_+|_+$/g, "") || "board";
  const text = writeTouchstone({ ports: two ? 2 : 1, z0: sp.z0, f: res.f, s }, [`${title}`, `Junction simulate_em, engine ${(res.info && res.info.engine) || "openems"}, reference ${sp.z0} ohm`, two ? "S11 S21 S12 S22" : "S11"]);
  return { name: `${base}.s${two ? 2 : 1}p`, text };
}

const runs = new Map<string, { what: EmPlan["what"]; notes: string[]; title: string; touchstone?: boolean }>();

export function emOptions(a: EmArgs): EmOptions {
  const band = Array.isArray(a.band_ghz) && a.band_ghz.length === 2 && a.band_ghz[1] > a.band_ghz[0] ? [a.band_ghz[0] * 1e9, a.band_ghz[1] * 1e9] as [number, number] : undefined;
  const q = a.quality === "draft" || a.quality === "fine" ? a.quality : "normal";
  return { antenna: a.antenna || undefined, net: a.net || undefined, source: a.source || undefined, load: a.load || undefined, mode: a.mode || "auto", band,
    fmin: a.fmin_ghz ? a.fmin_ghz * 1e9 : undefined, fmax: a.fmax_ghz ? a.fmax_ghz * 1e9 : undefined, quality: q,
    margin: typeof a.margin_mm === "number" ? a.margin_mm : undefined, whole_board: typeof a.whole_board === "boolean" ? a.whole_board : undefined,
    farfield: a.farfield, z0: a.z0 };
}

/** A few S11 points over the sweep, for a reader without the picture. */
function table(res: EmResult): { ghz: number; s11_db: number; s21_db?: number; zin: string }[] {
  const n = res.f.length, out: any[] = []; const step = Math.max(1, Math.floor(n / 12));
  for (let i = 0; i < n; i += step) out.push({ ghz: Math.round(res.f[i] / 1e6) / 1000, s11_db: res.s11_db[i], s21_db: res.s21_db ? res.s21_db[i] : undefined, zin: `${Math.round(res.zin_re[i] * 10) / 10}${res.zin_im[i] < 0 ? "-" : "+"}j${Math.abs(Math.round(res.zin_im[i] * 10) / 10)}` });
  return out;
}

function answer(job: string, st: any, io: EmIO, wantTs = false): { result: any; svg?: string; touchstone?: { name: string; text: string } } {
  const res: EmResult = st.result; const kept = runs.get(job);
  const mode = (res.info && res.info.mode) || (kept ? kept.what.mode : "antenna");
  const v = emVerdict(res, mode, 50);
  const title = (kept && kept.title) || (res.info && res.info.title) || "openEMS";
  return {
    result: { job, state: "done", ok: v.ok, verdict: v.verdict, matching_network: v.match, summary: res.summary, simulated: kept ? kept.what : undefined,
      mesh: { cells: res.info && res.info.cells, fine_cell_mm: res.info && res.info.fine_cell_mm, seconds: res.info && res.info.seconds, quality: res.info && res.info.quality,
        coarsened: res.info && res.info.coarsened ? "The cell budget of this quality made the mesh coarser than asked; quality \"fine\" resolves more." : undefined },
      sweep: table(res), notes: kept && kept.notes.length ? kept.notes : undefined,
      solver: "openEMS (FDTD, https://github.com/thliebig/openEMS), copper as perfect conductor, dielectric losses from the stackup's loss tangent." },
    svg: emPlotSvg(res, `${title}: ${mode === "antenna" ? "antenna match" : "feed"} (openEMS)`, io.text),
    touchstone: wantTs || (kept && kept.touchstone) ? emTouchstone(res, title) || undefined : undefined,
  };
}

function pending(job: string, st: any): { result: any } {
  return { result: { job, state: st.state, phase: st.phase, progress: st.progress, mesh: st.mesh || undefined, queued_s: st.state === "queued" ? st.waited_s : undefined, running_s: st.ran_s || undefined,
    note: `Still ${st.state === "queued" ? "waiting for the solver" : "solving"} (${Math.round((st.progress || 0) * 100)} %). Call simulate_em with job "${job}" (and wait_s) for the answer; do not start it again.` } };
}

/** Follow one run until it ends or `waitS` runs out. */
async function follow(io: EmIO, job: string, waitS: number, wantTs = false): Promise<{ result: any; svg?: string; touchstone?: { name: string; text: string } }> {
  const until = Date.now() + waitS * 1000; let st: any;
  for (;;) {
    st = await io.get(`/api/em/${job}`);
    if (st.state === "done") return answer(job, st, io, wantTs);
    if (st.state === "failed") throw new EmError(`The simulation failed: ${st.error || "openEMS stopped"}.${st.log && st.log.length ? ` Its last words: ${st.log.slice(-2).join(" / ")}` : ""}`);
    if (st.state === "cancelled") return { result: { job, state: "cancelled" } };
    if (Date.now() >= until) return pending(job, st);
    await io.sleep(Math.min(3000, Math.max(200, until - Date.now())));
  }
}

/** simulate_em: read the board out, run openEMS on it, and say what it found. */
export async function simulateEm(ctx: FabContext, docId: string, a: EmArgs, io: EmIO): Promise<{ result: any; svg?: string; touchstone?: { name: string; text: string } }> {
  const wantTs = a.output === "touchstone";
  const waitS = Math.max(0, Math.min(1500, a.wait_s == null ? 240 : Number(a.wait_s) || 0));
  if (a.job) {
    if (a.stop) { await io.del(`/api/em/${a.job}`); return { result: { job: a.job, stopping: true } }; }
    return follow(io, a.job, waitS, wantTs);
  }
  const plan = emModel(ctx, emOptions(a));
  if (a.model_only) {
    const m = plan.model;
    return { result: { simulated: plan.what, notes: plan.notes.length ? plan.notes : undefined, model: { title: m.title, mode: m.mode, region: m.region, ports: m.ports.map((p) => p.label), lumped: m.lumped.map((l) => `${l.ref} ${l.value}`),
      vias: m.vias.length, copper_polygons: m.copper.reduce((s, c) => s + c.polys.length, 0), sweep_ghz: [m.fmin / 1e9, m.fmax / 1e9], quality: m.quality, dielectrics: m.dielectrics } } };
  }
  const engine = a.engine || "auto";
  if (plan.model.mode === "line" && engine !== "openems") {
    if (!plan.circuit) {
      if (engine === "line") throw new EmError("The feed could not be followed from the source pad to the second port track by track, so it cannot be solved as a line; engine \"openems\" solves it in 3D.");
    } else { const la = lineAnswer(plan, io); return wantTs ? Object.assign(la, { touchstone: emTouchstone(la.res, plan.model.title) || undefined }) : la; }
  }
  if (plan.model.mode !== "line" && engine === "line") throw new EmError("An antenna radiates: only the 3D solve (openEMS) can say how well. Leave engine out, or pass \"openems\".");
  const avail = await io.get("/api/em").catch(() => ({ available: false }));
  if (!avail || !avail.available) throw new EmError("openEMS is not installed where this runs, so nothing can be simulated here. (model_only: true still shows what would be simulated.)");
  if (wantTs) plan.model.touchstone = true;
  const started = await io.post(`/api/docs/${docId}/em`, { model: plan.model });
  runs.set(started.job, { what: plan.what, notes: plan.notes, title: plan.model.title, touchstone: wantTs });
  if (runs.size > 50) runs.delete(runs.keys().next().value as string);
  const out = await follow(io, started.job, waitS, wantTs);
  out.result = Object.assign({ simulated: plan.what }, out.result);
  if (out.result.state !== "done" && plan.notes.length) out.result.notes = plan.notes;
  return out;
}

/** A feed solved as transmission lines, here and now (em-line.ts). */
export function lineAnswer(plan: EmPlan, io: Pick<EmIO, "text">, dark = false): { result: any; svg?: string; res: EmResult } {
  const m = plan.model; const t0 = Date.now();
  const { result: res, sections } = solveFeed(plan.circuit!, m.fmin, m.fmax, m.band, 401);
  res.info = { mode: "line", engine: "line", title: m.title, seconds: Math.round((Date.now() - t0) / 100) / 10 };
  const v = emVerdict(res, "line", m.z0);
  const notes = plan.notes.concat(plan.circuit!.notes);
  return { res, result: { state: "done", ok: v.ok, verdict: v.verdict, matching_network: v.match, summary: res.summary, simulated: plan.what, engine: "transmission line",
    sections, parts: plan.circuit!.elements.filter((e) => e.kind !== "line").map((e) => e.kind === "via" ? `via ${e.at}` : `${e.kind} ${e.ref}${e.short ? " (link)" : e.open ? " (open)" : ""}`),
    sweep: table(res), notes: notes.length ? notes : undefined,
    solver: "Each track's cross-section by the 2D field solver (its gap to the pour, the planes under it, the stackup), cascaded as lossy transmission lines with the vias and parts; engine \"openems\" runs the full 3D solve." },
    svg: emPlotSvg(res, `${m.title}: feed (transmission line)`, io.text, dark) };
}

export { EmError };
