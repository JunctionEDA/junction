// engine/bridge.ts — keeps KiCad's wasm engine (worker.ts) in step with the open board.
//
// The engine owns a C++ BOARD; the editor owns the document everything on the page reads.  They are kept the
// same by sending the engine exactly what the document takes:
//
//   opened from text   engineReset(text)   the text is held until the engine is first wanted, then read once
//   every change       engineNote(changes) local edits, remote ops, undo, proposals: all pass doc.ts mutateDoc
//                                          and all are the wire changes of the collaboration protocol, which the
//                                          engine applies with the desktop's own applier (PCB_COLLAB::ApplyItemChange)
//   board setup        a BOARD_SETUP change replaces header sections; the engine re-reads its own board with them
//   project files      the .kicad_pro and .kicad_dru are compared before each run and re-read when they changed
//
// So an edit costs the engine one item, not a reload.  Changes wait in a queue and go to the worker in one
// message before a run, or when the page is idle.  If the engine refuses a change the item is sent again whole
// from the document (or removed when the document no longer has it); if that fails too the engine is set aside
// for this document and the callers fall back to what they did before it existed.
//
// The engine is how the board editor checks, fills, routes, tunes and rebuilds teardrops: it is always on.  Only
// when it cannot run here (a browser without WebAssembly exceptions, a server without the engine files, a board it
// refused) do the callers fall back to what they did before it existed; the `?engine=ts` page parameter forces that
// for a diagnosis.
//
// The person's own edits are "local": the engine rebuilds the teardrops of the copper they touch, as the desktop's
// commit does, and hands those back (EngineHost.teardrops) for the document to take into the same undo step.
import type { WireChange } from "../canvas/types";
import { importProjectSteps, type JobAnswer, type JobFile, type SchSimRequest } from "./jobfs";
export type { JobAnswer, JobFile } from "./jobfs";
/** What the bridge needs of a document: its items by id. */
export interface EngineDoc { items: Map<string, unknown> }

export interface EngineDrcReport { violations?: unknown[]; unconnected_items?: unknown[]; schematic_parity?: unknown[]; kicad_version?: string; coordinate_units?: string }
export interface EngineHost {
  /** The open document (null when none), to send an item again whole. */
  doc(): EngineDoc | null;
  /** One item of the document as a wire fragment. */
  serializeItem(id: string): string | null;
  /** The project's .kicad_pro and .kicad_dru as they are now (null when the project has none). */
  projectFiles(): Promise<{ pro: string | null; dru: string | null }>;
  /** The font files of the document's text, by "<face>__<b><i>.ttf" (the faces the project has a file for). */
  fonts?(): Promise<Record<string, ArrayBuffer>>;
  /** Where junction-engine.js and .wasm are served from, with a trailing slash. */
  base: string;
  /** The worker script. */
  workerUrl: string;
  /** The worker script of the schematic engine (sch-worker.ts). */
  schWorkerUrl?: string;
  /**
   * The project's schematic as it is now, for a schematic job: every sheet, the project file and what else the job
   * reads (a drawing sheet, the symbol library table), by path relative to the project, and the root sheet's path.
   */
  schProject?(): Promise<{ root: string; files: Record<string, string | ArrayBuffer> } | null>;
  /**
   * Library footprints by LIB_ID ("Lib:Name"), for the schematic jobs' pin maps: the files the host could get, by
   * path "<nick>.pretty/<name>.kicad_mod".
   */
  footprintFiles?(ids: string[]): Promise<Record<string, string>>;
  /** Teardrops the engine rebuilt for a local edit: the document takes them into the edit's undo step. */
  teardrops?(changes: WireChange[]): void;
}

type Phase = "off" | "base" | "loading" | "live" | "failed";
interface Reply { id: number; ok: boolean; error?: string; [k: string]: unknown }

const S = {
  host: null as EngineHost | null,
  worker: null as Worker | null,
  /** Bumped when the board is reopened or the engine stopped: a sync of an older generation that fails was cut short, not broken. */
  gen: 0,
  nextId: 1,
  waiting: new Map<number, { ok(r: Reply): void; fail(e: Error): void }>(),
  /** what a running job tells before its answer (worker messages { id, event }), by message id */
  events: new Map<number, (event: Record<string, unknown>) => void>(),
  phase: "off" as Phase,
  baseText: null as string | null,
  queue: [] as WireChange[],
  /** for each queued change, whether it is the person's own edit (the engine rebuilds its teardrops) */
  local: [] as boolean[],
  /** the next engineNote is the person's own commit (engineMarkLocal) */
  nextLocal: false,
  header: {} as Record<string, string>,
  files: { pro: null as string | null, dru: null as string | null },
  /** font files the engine already has, by name */
  fonts: new Set<string>(),
  going: null as Promise<boolean> | null,
  /** zones the engine itself just produced (id → fragment): the document's copy of them is not sent back */
  echo: new Map<string, string>(),
  /** items the engine's router just removed: the document's removal of them is not sent back */
  echoGone: new Set<string>(),
  /** the engine's router holds a route or a drag: document changes wait until it ends (KiCad's board does not change under a router either) */
  routing: false,
  idle: 0,
  /** the analyses this engine build answers (jx_version's "analyses"; an older build has none) */
  analyses: new Set<string>(),
  stats: { loads: 0, reloads: 0, applied: 0, healed: 0, failed: 0, lastLoadMs: 0 },
};

// The page parameter as the page was opened with it: the editor rewrites the address once the board is open.
const ASKED = ((): string | null => { try { return typeof location !== "undefined" ? new URLSearchParams(location.search).get("engine") : null; } catch (e) { return null; } })();
/** Whether the board editor runs on KiCad's engine: always, unless the page was opened with `?engine=ts`. */
export function engineEnabled(): boolean { return ASKED !== "ts"; }
/** Kept for callers of the old switch: the engine cannot be switched off any more (stopping it only drops its board). */
export function setEngineEnabled(on: boolean): void { if (!on) engineStop(); }
/** The changes the document takes next are the person's own edit (commitChanges): their teardrops come from the engine. */
export function engineMarkLocal(): void { S.nextLocal = true; queueMicrotask(() => { S.nextLocal = false; }); }

export function installEngine(host: EngineHost): void { S.host = host; }
/** What the bridge has done, for the status line and the tests. */
export function engineStats(): typeof S.stats & { phase: Phase; queued: number } { return { ...S.stats, phase: S.phase, queued: S.queue.length }; }

function send(msg: Record<string, unknown>, transfer?: Transferable[], onEvent?: (event: Record<string, unknown>) => void): Promise<Reply> {
  const w = S.worker; if (!w) return Promise.reject(new Error("no engine worker"));
  const id = S.nextId++;
  if (onEvent) S.events.set(id, onEvent);
  return new Promise<Reply>((ok, fail) => { S.waiting.set(id, { ok, fail }); w.postMessage({ id, ...msg }, transfer || []); })
    .finally(() => { S.events.delete(id); })
    .then((r) => { if (!r.ok) throw new Error(r.error || "engine error"); return r; });
}
function startWorker(): void {
  if (S.worker || !S.host) return;
  const w = new Worker(S.host.workerUrl, { name: "junction-engine" });
  w.onmessage = (ev: MessageEvent) => {
    const r = ev.data as Reply;
    if (r.event) { const f = S.events.get(r.id); if (f) { try { f(r.event as Record<string, unknown>); } catch (e) { console.warn("engine job event:", e); } } return; }
    const p = S.waiting.get(r.id); if (p) { S.waiting.delete(r.id); p.ok(r); }
  };
  w.onerror = (ev) => { ev.preventDefault(); failAll(new Error(ev.message || "engine worker failed")); S.phase = S.phase === "off" ? "off" : "failed"; };
  S.worker = w;
}
function failAll(e: Error): void { for (const p of S.waiting.values()) p.fail(e); S.waiting.clear(); if (S.worker) { S.worker.terminate(); S.worker = null; } }
/** Stop the engine and forget its board (the editor left the board, or the engine was switched off). */
export function engineStop(): void { S.gen++; failAll(new Error("engine stopped")); S.fonts.clear(); S.phase = "off"; S.baseText = null; S.queue = []; S.local = []; S.header = {}; S.going = null; S.echo.clear(); S.echoGone.clear(); S.routing = false; }

/** The board was (re)opened from `text`: the engine starts over from it. */
export function engineReset(text: string): void {
  if (!engineEnabled() || !S.host) { if (S.phase !== "off") engineStop(); return; }
  S.gen++; failAll(new Error("document replaced"));   // a fresh worker: the old board's memory goes with it
  S.fonts.clear();
  S.phase = "base"; S.baseText = text; S.queue = []; S.local = []; S.header = {}; S.going = null; S.echo.clear(); S.echoGone.clear(); S.routing = false;
  whenIdle();
}

/** Changes the document just took, in order. */
export function engineNote(changes: readonly WireChange[] | null | undefined): void {
  const local = S.nextLocal; S.nextLocal = false;
  if (S.phase === "off" || S.phase === "failed" || !changes) return;
  let any = false;
  for (const c of changes) {
    if (!c) continue;
    if (c.typeName === "BOARD_SETUP") { for (const p of c.properties || []) if (p && p.after && typeof p.after.v === "string" && (p.name === "general" || p.name === "layers" || p.name === "setup")) S.header[p.name] = p.after.v; continue; }
    if (c.sexpr && S.echo.get(c.id) === c.sexpr) { S.echo.delete(c.id); continue; }
    if (c.kind === "REMOVED" && S.echoGone.delete(c.id)) continue;
    S.queue.push(c); S.local.push(local); any = true;
  }
  // the person's edit: its teardrops are wanted soon, not when the page is next idle
  if (local && any && S.phase === "live" && typeof window !== "undefined") window.setTimeout(() => { void engineSync(); }, 0);
  else whenIdle();
}

function whenIdle(): void {
  if (S.idle || typeof window === "undefined") return;
  const go = (): void => { S.idle = 0; void engineSync(); };
  const ric = (window as unknown as { requestIdleCallback?: (f: () => void, o?: { timeout: number }) => number }).requestIdleCallback;
  S.idle = ric ? ric(go, { timeout: 1500 }) : window.setTimeout(go, 300);
}

/** Bring the engine's board up to the document.  False when the engine cannot be used for this document. */
export function engineSync(): Promise<boolean> {
  if (S.going) return S.going.then(() => engineSync0());
  return engineSync0();
}
function engineSync0(): Promise<boolean> {
  const gen = S.gen;
  const p = sync().catch((e: unknown) => { if (gen !== S.gen) return false; console.warn("engine:", e); S.phase = "failed"; S.stats.failed++; failAll(e instanceof Error ? e : new Error(String(e))); return false; });
  S.going = p; void p.then(() => { if (S.going === p) S.going = null; });
  return p;
}
async function sync(): Promise<boolean> {
  const host = S.host; if (!host || S.phase === "off" || S.phase === "failed") return false;
  if (S.phase === "base") {
    const text = S.baseText; if (text === null) return false;
    S.phase = "loading"; startWorker();
    // the build's hash names the engine files, so a new engine is fetched and an unchanged one comes from the cache
    let v = ""; try { const meta = await (await fetch(host.base + "junction-engine.json", { cache: "no-cache" })).json() as { sha256?: string }; v = String(meta.sha256 || "").slice(0, 16); } catch (e) { throw new Error("this server has no engine"); }
    const booted = await send({ t: "boot", base: host.base, v });
    S.analyses = new Set(((booted.version as { analyses?: string[] } | undefined) || {}).analyses || []);
    const files = await host.projectFiles();
    if (S.phase !== "loading") return false;   // the document was replaced meanwhile
    const fonts = await newFonts();
    if (S.phase !== "loading") return false;
    const r = await send({ t: "load", files: { "board.kicad_pcb": text, "board.kicad_pro": files.pro, "board.kicad_dru": files.dru }, fonts });
    S.files = files; S.baseText = null; S.phase = "live"; S.stats.loads++; S.stats.lastLoadMs = Number(r.ms) || 0;
  }
  if (S.phase !== "live") return false;
  if (S.routing) return true;
  while (S.queue.length) {
    // one run of changes that are all local or all not (a local run rebuilds the teardrops of what it touches)
    const local = S.local[0]; let n = 1; while (n < S.queue.length && S.local[n] === local) n++;
    const batch = S.queue.slice(0, n), flags = S.local.slice(0, n); S.queue = S.queue.slice(n); S.local = S.local.slice(n);
    const r = await send({ t: "apply", changes: batch, local });
    if (r.busy) { S.queue = batch.concat(S.queue); S.local = flags.concat(S.local); S.routing = true; return true; }
    S.stats.applied += Number(r.applied) || 0;
    const failed = (r.failed as string[] | undefined) || [];
    if (failed.length && !(await heal(failed))) throw new Error(`engine refused ${failed.length} change(s)`);
    const td = (r.changes as WireChange[] | undefined) || [];
    if (td.length) { noteEcho(td); if (S.host && S.host.teardrops) S.host.teardrops(td); }
  }
  if (Object.keys(S.header).length) { const header = S.header; S.header = {}; await send({ t: "reload", header }); S.stats.reloads++; }
  return true;
}
/** Changes the engine made itself: the document's taking them is not sent back. */
function noteEcho(changes: readonly WireChange[]): void { for (const c of changes) { if (c.kind === "REMOVED") S.echoGone.add(c.id); else if (c.sexpr) S.echo.set(c.id, c.sexpr); } }
/** Send the items of refused changes again, whole, from the document. */
async function heal(ids: string[]): Promise<boolean> {
  const host = S.host!, doc = host.doc(); if (!doc) return false;
  const changes: WireChange[] = [];
  for (const id of new Set(ids)) {
    if (!id) return false;
    const sexpr = doc.items.has(id) ? host.serializeItem(id) : null;
    changes.push(sexpr ? { id, kind: "ADDED", sexpr } : { id, kind: "REMOVED" });
  }
  const r = await send({ t: "apply", changes });
  // a REMOVED of an item the engine never had is a no-op there too, so only whole items can still fail
  const still = ((r.failed as string[] | undefined) || []).filter((id) => doc.items.has(id));
  S.stats.healed += changes.length - still.length;
  return still.length === 0;
}
/** The document's font files the engine does not have yet (a fresh worker has none). */
async function newFonts(): Promise<Record<string, ArrayBuffer>> {
  const out: Record<string, ArrayBuffer> = {};
  if (!S.host || !S.host.fonts) return out;
  let all: Record<string, ArrayBuffer>; try { all = await S.host.fonts(); } catch (e) { return out; }
  for (const [name, bytes] of Object.entries(all)) if (!S.fonts.has(name)) { S.fonts.add(name); out[name] = bytes; }
  return out;
}
/** Re-read the project files when they changed since the engine last got them, and hand over fonts that arrived. */
async function syncProject(): Promise<void> {
  const fonts = await newFonts();
  if (Object.keys(fonts).length) { await send({ t: "fonts", fonts }); S.stats.reloads++; }
  const files = await S.host!.projectFiles();
  if (files.pro === S.files.pro && files.dru === S.files.dru) return;
  await send({ t: "reload", files: { "board.kicad_pro": files.pro, "board.kicad_dru": files.dru } });
  S.files = files; S.stats.reloads++;
}

/** KiCad's DRC of the board as it is now: kicad-cli's JSON report, or null when the engine cannot run it. */
export async function engineDrc(o: { allTrackErrors?: boolean; units?: string; refill?: boolean }): Promise<{ report: EngineDrcReport; fill: WireChange[] | null; ms: number } | null> {
  if (!(await engineSync())) return null;
  try {
    await syncProject();
    const t0 = performance.now();
    let fill: WireChange[] | null = null;
    if (o.refill) { const f = await send({ t: "fill" }); fill = f.changes as WireChange[]; }
    const r = await send({ t: "drc", allTrackErrors: !!o.allTrackErrors, units: o.units || "mm" });
    return { report: r.report as EngineDrcReport, fill, ms: performance.now() - t0 };
  } catch (e) { console.warn("engine drc:", e); return null; }
}

/**
 * KiCad's zone fill of the whole board: every copper zone as a whole-item change, or null.  With teardrops the
 * teardrops are rebuilt first (ZONE_FILLER_TOOL::FillAllZones): the ones it adds come as ADDED zones and the ones it
 * takes away as REMOVED.
 */
export async function engineFill(o: { teardrops?: boolean } = {}): Promise<{ changes: WireChange[]; summary: Record<string, unknown> } | null> {
  if (!(await engineSync())) return null;
  try { await syncProject(); const f = await send({ t: "fill", teardrops: !!o.teardrops }); const changes = f.changes as WireChange[];
    S.echo.clear(); noteEcho(changes);
    return { changes, summary: f.summary as Record<string, unknown> }; }
  catch (e) { console.warn("engine fill:", e); return null; }
}

/**
 * A board analysis of pcbnew/analysis (analysis/analysis_json.h: ir_drop, thermal, si_check, dfa, off_grid, …) on the
 * board as it is now: the C++ the desktop's Inspect dialogs run, with the request and answer of the TS engines.  Null
 * when the engine is off, not loaded yet, or this build has no such analysis (the caller runs its TS engine then).
 * A request the analysis refuses answers { error }, as the TS engine throws.
 */
export async function engineAnalysis(request: { kind: string; [k: string]: unknown }): Promise<Record<string, unknown> | null> {
  if (!engineUsable() || S.routing) return null;
  if (!(await engineSync())) return null;
  if (!S.analyses.has(request.kind)) return null;
  try { await syncProject(); return (await send({ t: "analysis", request })).answer as Record<string, unknown>; }
  catch (e) { console.warn("engine analysis:", e); return null; }
}
/** A long analysis running as a job: its answer, and the two things a person can do while it runs. */
export interface EngineJob {
  /** the analysis's answer; { cancelled: true } after cancel(); null when the engine could not run it */
  done: Promise<Record<string, unknown> | null>;
  /** stop now and answer with the best state so far */
  stop(): void;
  /** stop now and throw the answer away */
  cancel(): void;
}
/**
 * engineAnalysis as a job (pcbnew/analysis/analysis_job.h: the autorouter, auto place): `onEvent` hears what the
 * analysis tells while it computes ({ type: "progress" | "log" | "iteration", … }), and the run can be stopped (it
 * answers with its best state) or cancelled.  The engine's thread is busy for the whole run, so the two reach it
 * through object URLs it reads between steps: revoking one is the signal.
 */
export function engineAnalysisJob(request: { kind: string; [k: string]: unknown }, onEvent?: (event: Record<string, unknown>) => void): EngineJob {
  let stopUrl = "", cancelUrl = "", listens = false, over = false;
  try { stopUrl = URL.createObjectURL(new Blob(["1"])); cancelUrl = URL.createObjectURL(new Blob(["1"])); } catch (e) { stopUrl = cancelUrl = ""; }
  const drop = (url: string) => { if (url) { try { URL.revokeObjectURL(url); } catch (e) { /* already gone */ } } };
  let giveUp: (v: Record<string, unknown>) => void = () => { /* set below */ };
  const abandoned = new Promise<Record<string, unknown>>((ok) => { giveUp = ok; });
  const run = (async (): Promise<Record<string, unknown> | null> => {
    if (!engineUsable() || S.routing) return null;
    if (!(await engineSync())) return null;
    if (!S.analyses.has(request.kind)) return null;
    try {
      await syncProject();
      const r = await send({ t: "analysis", request, job: { stop: stopUrl, cancel: cancelUrl } }, undefined, (ev) => {
        if (ev.type === "ready") { listens = !!ev.control; return; }
        if (!over && onEvent) onEvent(ev);
      });
      return r.answer as Record<string, unknown>;
    } catch (e) { console.warn("engine analysis job:", e); return null; }
  })().finally(() => { over = true; drop(stopUrl); drop(cancelUrl); });
  return {
    done: Promise.race([run, abandoned]),
    stop() { drop(stopUrl); },
    // where the engine cannot hear (it reads no object URLs), its answer is not waited for: it runs to its time
    // allowance behind the scenes and what it answers is dropped
    cancel() { drop(cancelUrl); if (!listens) { over = true; giveUp({ cancelled: true }); } },
  };
}
/** Whether the engine answers this analysis (known once it has started; false before). */
export function engineHasAnalysis(kind: string): boolean { return engineUsable() && S.analyses.has(kind); }

/** Edit > Teardrops on the whole board (TEARDROP_MANAGER): rebuild them all from the pads' settings, or remove them.  The changes, or null. */
export async function engineTeardrops(op: "rebuild" | "remove" = "rebuild"): Promise<WireChange[] | null> {
  if (S.routing || !(await engineSync())) return null;
  try {
    await syncProject();
    const a = (await send({ t: "teardrops", request: { op } })).answer as { ok: boolean; changes?: WireChange[] };
    if (!a.ok) return null;
    const changes = a.changes || []; noteEcho(changes); return changes;
  } catch (e) { console.warn("engine teardrops:", e); return null; }
}

/**
 * The ratsnest of items being moved (the move tool's dynamic ratsnest): the lines from the moved items, offset by
 * dx, dy (nm), to the nearest of their nets on the rest of the board, as [net, x1, y1, x2, y2, …].  end: the move is
 * over.  Null when the engine cannot answer now (it is busy or loading): the caller draws the last answer.
 */
let dragRatsBusy = false;
export async function engineDragRatsnest(r: { ids: string[]; dx: number; dy: number } | { end: true }): Promise<{ edges: number[] } | null> {
  if (S.phase !== "live" || S.routing) return null;
  if (!("end" in r) && dragRatsBusy) return null;   // moves pile up: only the latest is worth an answer
  dragRatsBusy = true;
  try { return (await send({ t: "drag_ratsnest", request: r })).ratsnest as { edges: number[] }; }
  catch (e) { console.warn("engine drag ratsnest:", e); return null; }
  finally { dragRatsBusy = false; }
}
/** The engine's board is in step with the document (no change waits), so its ratsnest is the document's. */
export function engineSettled(): boolean { return S.phase === "live" && !S.queue.length && !S.routing && !S.going; }

/** The engine's board as file text (the tests compare it with the document). */
export async function engineText(): Promise<string | null> {
  if (!(await engineSync())) return null;
  try { return String((await send({ t: "save" })).text); } catch (e) { return null; }
}
/** One item as the engine holds it. */
export async function engineItem(id: string): Promise<string | null> {
  if (!(await engineSync())) return null;
  try { return String((await send({ t: "item", ids: [id] })).sexpr) || null; } catch (e) { return null; }
}

/** What a router command answers (PNS_HEADLESS_SESSION::status): lengths in nm, layers by name. */
export interface EngineRouteAnswer {
  ok: boolean; state: "idle" | "route" | "drag" | "tune"; activeLayer: string; error?: string; finished?: boolean; changes?: WireChange[];
  cursor?: [number, number]; startItem?: string; endItem?: string; layer?: string; placingVia?: boolean; nets?: string[];
  sizes?: { width: number; widthSource: string; clearance: number; clearanceSource: string; viaDiameter: number; viaDrill: number; dpWidth: number; dpGap: number; dpWidthSource: string; dpGapSource: string };
  start?: [number, number]; end?: [number, number]; placed?: boolean; violatesDrc?: boolean;
  preview?: { items: EnginePreviewItem[]; hidden: string[] };
}
export interface EnginePreviewItem {
  k: "line" | "via" | "solid" | "path" | "rat"; layer?: string; layer2?: string; w?: number; pts?: number[]; clr?: number; head?: boolean; coll?: boolean; semi?: boolean; edit?: boolean;
  id?: string; net?: string; arc?: number[]; at?: [number, number]; d?: number; drill?: number; polys?: number[][]; importance?: number;
}
/** Whether the engine can take router commands for this document (it may still be loading: the command waits). */
export function engineUsable(): boolean { return engineEnabled() && !!S.host && S.phase !== "off" && S.phase !== "failed"; }
/**
 * One command of KiCad's interactive router on the engine's board.  The board is brought up to the document
 * first unless a route is in progress; while one is, document changes wait.  The changes a routing commit made
 * come back in the answer for the document to take (they are not sent to the engine again).  Null when the
 * engine cannot be used.
 */
export async function engineRoute(cmd: Record<string, unknown>): Promise<EngineRouteAnswer | null> {
  if (!S.routing && !(await engineSync())) return null;
  if (S.phase !== "live") return null;
  try {
    const a = (await send({ t: "route", cmd })).answer as EngineRouteAnswer;
    noteEcho(a.changes || []);
    const was = S.routing; S.routing = a.state !== "idle";
    if (was && !S.routing) whenIdle();
    return a;
  } catch (e) { console.warn("engine route:", e); S.routing = false; return null; }
}
/** The engine's ratsnest. */
export interface EngineRatsnest {
  names: Record<string, string>; edges: number[]; unconnected: number;
  /** per edge, its source then its target: [item id (a pad: its footprint's), "<footprint>#<pad index>" for a pad, copper layers] */
  ends?: [string, string, string[]][];
}
/** KiCad's ratsnest of the board as it is now (RN_NET edges, nm), or null. */
export async function engineRatsnest(): Promise<EngineRatsnest | null> {
  if (!(await engineSync())) return null;
  try { return (await send({ t: "ratsnest" })).ratsnest as EngineRatsnest; } catch (e) { console.warn("engine ratsnest:", e); return null; }
}

/**
 * Router commands run for their result only (a tool proposing a route): the changes the router would commit come
 * back and the engine's board is put back to the document, so nothing has changed until the document takes them.
 * Null when the engine cannot be used or a route is in progress.
 */
export async function engineRoutePlan(commands: Record<string, unknown>[]): Promise<{ answers: EngineRouteAnswer[]; changes: WireChange[] } | null> {
  if (S.routing || !(await engineSync())) return null;
  const answers: EngineRouteAnswer[] = [], changes: WireChange[] = [];
  try {
    let last: EngineRouteAnswer | null = null;
    for (const cmd of commands) {
      last = (await send({ t: "route", cmd })).answer as EngineRouteAnswer;
      if (last.changes) changes.push(...last.changes);
      const brief = Object.assign({}, last); delete brief.preview; delete brief.changes; answers.push(brief);
    }
    if (last && last.state !== "idle") { const a = (await send({ t: "route", cmd: { op: "cancel" } })).answer as EngineRouteAnswer; if (a.changes) changes.push(...a.changes); }
    const ids = Array.from(new Set(changes.map((c) => c.id)));
    if (ids.length && !(await heal(ids))) throw new Error("the engine's board could not be put back");
    return { answers, changes };
  } catch (e) { console.warn("engine route plan:", e); S.phase = "failed"; S.stats.failed++; failAll(e instanceof Error ? e : new Error(String(e))); return null; }
}

/** What a job hands back: kicad-cli's exit code and messages, and the files the job wrote. */
export interface EngineJobResult { answer: JobAnswer; files: JobFile[] }
/**
 * One of KiCad's board jobs on the board as it is now (pcbnew/wasm_engine/engine_jobs.cpp: "gerbers", "drill",
 * "pos", "svg", "pdf", "dxf", "ps", "ipc2581", "ipcd356", "odb", "gencad", "specctra_dsn", "idf", "stats",
 * "stackup", "bom", …) with the settings a jobset stores for it.  `output` is the file or folder name the job
 * writes under ("" for a folder of files).  Null when the engine cannot be used.
 */
export async function engineJob(job: string, settings: Record<string, unknown>, output = "", o: { vars?: Record<string, string> } = {}): Promise<EngineJobResult | null> {
  if (S.routing || !(await engineSync())) return null;
  try {
    await syncProject();
    const r = await send({ t: "job", request: { job, settings, output, vars: o.vars || {} } });
    return { answer: r.answer as JobAnswer, files: r.files as JobFile[] };
  } catch (e) { console.warn("engine job:", e); S.phase = "failed"; S.stats.failed++; failAll(e instanceof Error ? e : new Error(String(e))); return null; }
}

// ---- the schematic engine: its own worker, started the first time a schematic job is asked for ----
const SCH = { worker: null as Worker | null, nextId: 1, waiting: new Map<number, { ok(r: Reply): void; fail(e: Error): void }>(), booted: null as Promise<void> | null,
  /** footprints asked of the host for pin maps (the worker keeps the files it got) */
  fpTried: new Set<string>() };
function schSend(msg: Record<string, unknown>): Promise<Reply> {
  const w = SCH.worker; if (!w) return Promise.reject(new Error("no schematic engine worker"));
  const id = SCH.nextId++;
  return new Promise<Reply>((ok, fail) => { SCH.waiting.set(id, { ok, fail }); w.postMessage({ id, ...msg }); })
    .then((r) => { if (!r.ok) throw new Error(r.error || "schematic engine error"); return r; });
}
function schStop(e: Error): void { for (const p of SCH.waiting.values()) p.fail(e); SCH.waiting.clear(); if (SCH.worker) { SCH.worker.terminate(); SCH.worker = null; } SCH.booted = null; SCH.fpTried.clear(); }
function schBoot(): Promise<void> {
  const host = S.host; if (!host || !host.schWorkerUrl) return Promise.reject(new Error("no schematic engine"));
  if (!SCH.booted) {
    const w = new Worker(host.schWorkerUrl, { name: "junction-sch-engine" });
    w.onmessage = (ev: MessageEvent) => { const r = ev.data as Reply, p = SCH.waiting.get(r.id); if (p) { SCH.waiting.delete(r.id); p.ok(r); } };
    w.onerror = (ev) => { ev.preventDefault(); schStop(new Error(ev.message || "schematic engine worker failed")); };
    SCH.worker = w;
    SCH.booted = (async () => {
      let v = ""; try { const meta = await (await fetch(host.base + "junction-sch-engine.json", { cache: "no-cache" })).json() as { sha256?: string }; v = String(meta.sha256 || "").slice(0, 16); } catch (e) { throw new Error("this server has no schematic engine"); }
      await schSend({ t: "boot", base: host.base, v });
    })();
    SCH.booted.catch((e: unknown) => { schStop(e instanceof Error ? e : new Error(String(e))); });
  }
  return SCH.booted;
}
/**
 * The Symbol and Footprint from Datasheet wizard on the schematic engine (common/datasheet/datasheet_part.h, the C++
 * the desktop's dialog runs): { op: "read" } with the PDF's bytes answers with the packages, their footprint wizard
 * values and the pin lists; { op: "build", name, pins, footprint } with the symbol library text and the footprint.
 * Null when the engine cannot be used here.
 */
export async function engineDatasheet(request: Record<string, unknown>, pdf?: ArrayBuffer): Promise<Record<string, unknown> | null> {
  if (!engineEnabled() || !S.host || !S.host.schWorkerUrl) return null;
  try {
    await schBoot();
    const r = await schSend(pdf ? { t: "datasheet", request, pdf: pdf.slice(0) } : { t: "datasheet", request });
    return r.answer as Record<string, unknown>;
  } catch (e) { console.warn("datasheet engine:", e); return null; }
}
/** What the automatic split did: the symbol to keep (split or as it was) and, when it split, what to tell the person. */
export interface AutoSplit { symbol: string; split: boolean; units: { name: string; pins: number }[]; message: string }
/**
 * The automatic split (eeschema/symbol_split_units.h AutoSplitSymbol, the desktop's rule): a one-unit symbol coming into
 * a library with more than `minPins` pins (stacked ones counted once) is redrawn as units by function.  `minPins` 0 is
 * the preference turned off.  The symbol comes back as it was when it should not split, the split refuses or there is
 * no engine here; a symbol with no more pin rows than that is never sent to the engine.
 */
export async function autoSplitSymbol(symbol: string, minPins: number, undoable: boolean): Promise<AutoSplit> {
  const same: AutoSplit = { symbol, split: false, units: [], message: "" };
  if (minPins <= 0 || (symbol.match(/\(pin\s/g) || []).length <= minPins) return same;
  const r = await engineDatasheet({ op: "split_units", auto: true, min_pins: minPins, symbol }) as { symbol?: string; split?: boolean; name?: string; units?: { name: string; pins: number }[] } | null;
  if (!r || !r.split || !r.symbol || !r.units) return same;
  const how = undoable ? "Edit > Undo or Edit > Split into Units changes it." : "Edit > Split into Units in the Symbol Editor changes it.";
  return { symbol: r.symbol, split: true, units: r.units, message: `${r.name || "The symbol"} was split into ${r.units.length} units (${r.units.map((u) => u.name).join(", ")}). ${how}` };
}
/** Whether schematic jobs can run on the engine here (the engine runs and the editor gave it the project). */
export function schEngineUsable(): boolean { return engineEnabled() && !!S.host && !!S.host.schWorkerUrl && !!S.host.schProject; }
/**
 * One of KiCad's schematic jobs on the project's schematic as it is now (eeschema/wasm_engine/sch_engine_main.cpp:
 * "netlist", "bom", "plot_pdf", "plot_svg", "plot_dxf", "plot_ps", "erc", "pythonbom").  Null when the engine
 * cannot be used.
 */
export async function schEngineJob(job: string, settings: Record<string, unknown>, output = "", o: { vars?: Record<string, string>; fonts?: Record<string, ArrayBuffer> } = {}): Promise<EngineJobResult | null> {
  if (!schEngineUsable()) return null;
  try {
    const project = await S.host!.schProject!(); if (!project) return null;
    await schBoot();
    const ask = (footprints: Record<string, string>) => schSend({ t: "job", project: project.files, fonts: o.fonts || {}, footprints, request: { job, settings, output, root: project.root, vars: o.vars || {} } });
    let r = await ask({});
    // The netlists and ERC bind symbol pins to footprint pads through the symbols' pin maps, reading the footprints
    // from the libraries (sch_engine_main.cpp footprintPadNumbers).  Footprints of libraries the engine cannot see
    // are fetched once and the job runs again with them.
    const missing = ((r.answer as JobAnswer).footprints_missing || []).filter((id) => !SCH.fpTried.has(id));
    if (missing.length && S.host!.footprintFiles) {
      for (const id of missing) SCH.fpTried.add(id);
      const files = await S.host!.footprintFiles(missing);
      if (Object.keys(files).length) r = await ask(files);
    }
    return { answer: r.answer as JobAnswer, files: r.files as JobFile[] };
  } catch (e) { console.warn("schematic engine job:", e); return null; }
}
/**
 * The simulator's shared core on the project's schematic as it is now (jx_sim, eeschema/sim: sim_model_estimate,
 * sim_probe; jobfs.ts SchSimRequest has the ops).  The answer is the engine's JSON ({ error } when it refused);
 * null when the engine cannot be used here.
 */
export async function schEngineSim(request: SchSimRequest): Promise<Record<string, unknown> | null> {
  if (!schEngineUsable()) return null;
  try {
    const project = await S.host!.schProject!(); if (!project) return null;
    await schBoot();
    const r = await schSend({ t: "sim", project: project.files, request: { ...request, root: project.root } });
    return r.answer as Record<string, unknown>;
  } catch (e) { console.warn("schematic engine sim:", e); return null; }
}
/** A file from another tool read by the engine's importers ("pcb_import" on the board engine, "sch_import" on the schematic one). */
export async function engineImport(kind: "pcb" | "sch", name: string, data: ArrayBuffer | string, settings: Record<string, unknown> = {}, output = ""): Promise<EngineJobResult | null> {
  try {
    if (kind === "sch") {
      if (!engineEnabled() || !S.host || !S.host.schWorkerUrl) return null;
      await schBoot();
      const r = await schSend({ t: "job", project: {}, inputs: { [name]: data }, request: { job: "sch_import", settings, output, input: name } });
      return { answer: r.answer as JobAnswer, files: r.files as JobFile[] };
    }
    if (S.routing || !(await engineSync())) return null;
    const r = await send({ t: "job", inputs: { [name]: data }, request: { job: "pcb_import", settings, output, input: name } });
    return { answer: r.answer as JobAnswer, files: r.files as JobFile[] };
  } catch (e) { console.warn("engine import:", e); return null; }
}

/**
 * Non-KiCad board and/or schematic files made into one KiCad project, as `kicad-cli import` and the desktop's
 * Import Non-KiCad Project make it: the board importers on the board engine, the schematic importers on the
 * schematic engine, the schematic's net names carried to the board (engine/jobfs.ts importProjectSteps).  The files
 * come back by path in the new project.  Null when the engines cannot be used.
 */
export async function engineImportProject(inputs: Record<string, ArrayBuffer>, stem: string): Promise<EngineJobResult | null> {
  try {
    if (!engineEnabled() || !S.host || !S.host.schWorkerUrl) return null;
    if (S.routing || !(await engineSync())) return null;
    await schBoot();
    const r = await importProjectSteps(Object.keys(inputs), stem.replace(/[\/\\]/g, "_"),
      async (request, outFiles) => { const a = await send({ t: "job", inputs, outFiles, request }); return { answer: a.answer as JobAnswer, files: a.files as JobFile[] }; },
      async (request) => { const a = await schSend({ t: "job", project: {}, inputs, request }); return { answer: a.answer as JobAnswer, files: a.files as JobFile[] }; });
    return r;
  } catch (e) { console.warn("engine project import:", e); return null; }
}

/** What Update PCB from Schematic answers (jx_netlist): the updater's report and the changes it made. */
export interface EngineNetlistAnswer { ok: boolean; error?: string; busy?: boolean; report?: { severity: string; text: string }[]; errors?: number; warnings?: number; new_footprints?: number; changes?: WireChange[] }
export interface EngineNetlistOptions { dry_run?: boolean; lookup_by_timestamp?: boolean; replace_footprints?: boolean; delete_unused?: boolean; override_locks?: boolean; update_fields?: boolean; remove_extra_fields?: boolean; transfer_groups?: boolean }
/**
 * Tools > Update PCB from Schematic with KiCad's own updater (BOARD_NETLIST_UPDATER) on the engine's board: `netlist`
 * is the schematic's netlist in KiCad format (schEngineJob("netlist")), `libs` the footprint library files the
 * netlist's new footprints come from, by path beside the board ("fp-lib-table", "libs/<nick>.pretty/<name>.kicad_mod").
 * The changes come back for the document to take, as a routing commit's do.  Null when the engine cannot be used.
 */
export async function engineNetlistUpdate(netlist: string, o: EngineNetlistOptions = {}, libs: Record<string, string> = {}): Promise<EngineNetlistAnswer | null> {
  if (S.routing || !(await engineSync())) return null;
  try {
    await syncProject();
    const a = (await send({ t: "netlist", netlist, libs, request: o })).answer as EngineNetlistAnswer;
    for (const c of a.changes || []) { if (c.kind === "REMOVED") S.echoGone.add(c.id); else if (c.sexpr) S.echo.set(c.id, c.sexpr); }
    return a;
  } catch (e) { console.warn("engine netlist:", e); S.phase = "failed"; S.stats.failed++; failAll(e instanceof Error ? e : new Error(String(e))); return null; }
}

/**
 * Update PCB from Schematic run for its result only (a tool proposing it): the changes KiCad's updater would make
 * come back and the engine's board is put back to the document, so nothing has changed until the document takes
 * them.  Null when the engine cannot be used.
 */
export async function engineNetlistPlan(netlist: string, o: EngineNetlistOptions = {}, libs: Record<string, string> = {}): Promise<EngineNetlistAnswer | null> {
  if (S.routing || !(await engineSync())) return null;
  try {
    await syncProject();
    const a = (await send({ t: "netlist", netlist, libs, request: Object.assign({}, o, { dry_run: false }) })).answer as EngineNetlistAnswer;
    const ids = Array.from(new Set((a.changes || []).map((c) => c.id)));
    if (ids.length && !(await heal(ids))) throw new Error("the engine's board could not be put back");
    return a;
  } catch (e) { console.warn("engine netlist plan:", e); S.phase = "failed"; S.stats.failed++; failAll(e instanceof Error ? e : new Error(String(e))); return null; }
}
/** The schematic's netlist in KiCad format, written by KiCad's own exporter on the schematic engine; null without it. */
export async function engineSchNetlist(): Promise<string | null> {
  const r = await schEngineJob("netlist", { format: "kicad" }, "update.net");
  return r && r.answer.ok && r.files.length === 1 ? new TextDecoder().decode(r.files[0].data) : null;
}
