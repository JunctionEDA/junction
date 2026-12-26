// enclosure-engine.ts — the enclosure planner in a browser: KiCad's board engine in a worker of its own.
//
// The board editor keeps one engine in step with the board it has open (pcb/engine/bridge.ts).  A part studio or
// an assembly is another tab's document, and its board may be one nobody has open here, so the follower
// (enclosure-follow.ts) starts the same worker script once more, the first time a case has to be planned, and
// gives it the board as text for each plan.  It speaks three of the worker's messages (pcb/engine/worker.ts):
// "boot" (fetch and start the engine), "load" (read a board from its text) and "analysis" (kind "enclosure").
// The engine files are the ones the board editor fetches, so they come from the browser's cache.
//
// Null where a worker cannot run (node, a browser without workers); a start that fails answers null too, and the
// feature then says the engine is not available.
import type { EnclosurePlanAnswer, EnclosurePlanner } from "./enclosure-follow";

interface Reply { id: number; ok: boolean; error?: string; answer?: unknown; version?: { analyses?: string[] } }

/** A served script's URL with the cache-busting query this page's own scripts were fetched with. */
function assetUrl(path: string): string {
  const own = document.querySelector<HTMLScriptElement>('script[src*="/static/dist/"]');
  const query = own ? (own.getAttribute("src") || "").split("?")[1] : "";
  return new URL(path + (query ? "?" + query : ""), location.href).href;
}

export function browserEnclosurePlanner(): EnclosurePlanner | null {
  if (typeof Worker === "undefined" || typeof document === "undefined" || typeof location === "undefined" || typeof fetch === "undefined") return null;
  let worker: Worker | null = null, nextId = 1, started: Promise<boolean> | null = null;
  const waiting = new Map<number, { ok(r: Reply): void; fail(e: Error): void }>();
  const stop = (e: Error): void => { for (const w of waiting.values()) w.fail(e); waiting.clear(); if (worker) worker.terminate(); worker = null; started = null; };
  const send = (msg: Record<string, unknown>): Promise<Reply> => new Promise<Reply>((ok, fail) => {
    if (!worker) { fail(new Error("no engine worker")); return; }
    const id = nextId++; waiting.set(id, { ok, fail }); worker.postMessage({ id, ...msg });
  }).then((r) => { if (!r.ok) throw new Error(r.error || "engine error"); return r; });
  const start = (): Promise<boolean> => {
    if (!started) {
      started = (async () => {
        const base = new URL("/static/pyodide/", location.href).href;
        // the build's hash names the engine files, as in the board editor: an unchanged engine comes from the cache
        const meta = await (await fetch(base + "junction-engine.json", { cache: "no-cache" })).json() as { sha256?: string };
        const w = new Worker(assetUrl("/static/dist/engine-worker.js"), { name: "junction-engine-enclosure" });
        w.onmessage = (ev: MessageEvent) => { const r = ev.data as Reply, p = waiting.get(r.id); if (p) { waiting.delete(r.id); p.ok(r); } };
        w.onerror = (ev) => { ev.preventDefault(); stop(new Error(ev.message || "the engine worker failed")); };
        worker = w;
        const booted = await send({ t: "boot", base, v: String(meta.sha256 || "").slice(0, 16) });
        return ((booted.version && booted.version.analyses) || []).includes("enclosure");
      })();
      started.catch(() => { stop(new Error("the engine did not start")); });
    }
    return started;
  };
  return async (board, options): Promise<EnclosurePlanAnswer | null> => {
    let has = false;
    try { has = await start(); } catch (e) { return null; }
    if (!has) return null;
    await send({ t: "load", files: { "board.kicad_pcb": board.text, "board.kicad_pro": null, "board.kicad_dru": null } });
    return (await send({ t: "analysis", request: { kind: "enclosure", options, recipe: true } })).answer as EnclosurePlanAnswer;
  };
}
