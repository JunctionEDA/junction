// pcbscope.ts — which PCB of the project this page's schematic and board editor works on, and the two things
// that keep it inside that PCB.  The rules are web/platform/doctabs/pcbs.ts; read that first.
//
//   1. THE LIST.  `state.project.docs` and `state.docs` hold the documents of the bound PCB only, with paths
//      relative to its folder (`viewOf`).  The editor's hundred lookups for "the project file", "the board",
//      "fp-lib-table" therefore cannot find another PCB's.  `state.project.allDocs` is the whole project, for
//      the shell: the tabs, the Home tab, a part studio that reads a board.
//   2. THE PATHS IT SENDS.  When the editor makes or moves a file (a new sheet, a library, a library table) it
//      names it as it sees it.  `installPathScope` wraps `fetch` for exactly two requests, POST
//      /api/projects/{id}/docs and PATCH /api/docs/{id}, and puts the PCB's folder in front of `path` on the
//      way out and takes it off the answer on the way back.  The shell's own requests carry project paths and go
//      through `rawFetch()`, which is the browser's.
//
// SWITCHING PCBs IN THE PAGE.  The editor keeps some of what it learns about "the project" in module state (the
// project file's settings, the hierarchy it read, the sheets' nets, the open-time cleanup).  Those caches key on
// `scopeKey()`, the project AND the bound PCB, so opening another PCB of the project starts them afresh without a
// page load (`bindPcb` answers "bound" and the caller drops what it holds of the project file and custom rules).
// Only a PCB that was renamed or moved under the page (`stale`) still loads the page again, since the editor
// remembers sheets by path.
import { fullPath, pcbsOf, relativePath, scopedDocs, sheetWritePath, type Pcb } from "../../../platform/doctabs/pcbs";
import { historyPoint } from "./history-point";
import type { DocEntry } from "../../../shared/store";
import "../../../platform/documents/rawfetch";   // declares window.__junctionRawFetch

export interface BoundPcb { projectId: string; key: string; dir: string; name: string }

let bound: BoundPcb | null = null;
/** the PCB each project was last bound to on this page */
const last = new Map<string, string>();

/** projects whose bound PCB was renamed or moved under this page: what the editor remembers by path is out of date */
const stale = new Set<string>();

export function boundPcb(): BoundPcb | null { return bound; }

/** Window event when the editor starts on a PCB (the first of the page, or another of the project): a cache that
 *  holds what one PCB's files say, keyed by name or path rather than by `scopeKey`, empties itself on it. */
export const PCB_BOUND_EVENT = "kc-pcb-bound";

/**
 * What a cache of "the project" keys on: the project and the PCB bound in it.  It changes when another PCB of the
 * same project is opened in the page, so a cache that compares it starts afresh exactly as on a project change.
 */
export function scopeKey(projectId: string | null | undefined): string {
  if (!projectId) return "";
  const pcb = bound && bound.projectId === projectId ? projectId + "#" + bound.key : projectId;
  const point = historyPoint();
  return point ? pcb + "@" + point.key : pcb;
}

/** The PCB of a project this page worked on before (the key of the last one bound), if any. */
export function pcbBoundBefore(projectId: string): string | undefined { return last.get(projectId); }

/** A project is being opened: nothing is bound until a PCB of it is. */
export function unbindPcb(): void { bound = null; }

/**
 * Work on `pcb` from now on.  "bound" when it is a different PCB (or the first): the caller drops what it holds
 * of the previous one.  "reload" only when the PCB on screen was renamed or moved under the page: the caller loads
 * the page again at the document it wanted, and nothing here changed.
 */
export function bindPcb(projectId: string, pcb: Pcb): "bound" | "same" | "reload" {
  if (stale.has(projectId)) return "reload";
  if (bound && bound.projectId === projectId && bound.key === pcb.key) { bound.dir = pcb.dir; bound.name = pcb.name; return "same"; }
  last.set(projectId, pcb.key);
  bound = { projectId, key: pcb.key, dir: pcb.dir, name: pcb.name };
  return "bound";
}

/** The documents the editor may see, given the whole project: the bound PCB's, or with none bound the ones of no PCB. */
export function viewOf(all: DocEntry[], projectId: string, projectName: string): { docs: DocEntry[]; pcbs: Pcb<DocEntry>[]; pcb: Pcb<DocEntry> | null } {
  const pcbs = pcbsOf(all, projectName);
  const pcb = (bound && bound.projectId === projectId && pcbs.find((p) => p.key === bound!.key)) || null;
  // it was renamed or moved: the folder (and its own files' names) changed under the editor, which remembers
  // sheets by path.  The next time one of its documents is opened, the page loads again (bindPcb "reload").
  if (pcb && bound) { if (bound.dir !== pcb.dir) stale.add(projectId); bound.dir = pcb.dir; bound.name = pcb.name; }
  // a project that is one PCB at its root: the list itself, so what the editor adds to it the shell sees too
  if (pcb && !pcb.dir && pcbs.length === 1) return { docs: all, pcbs, pcb };
  return { docs: scopedDocs(all, pcbs, pcb), pcbs, pcb };
}

type RawFetch = typeof fetch;

/** `path` in a request body the editor wrote, as the project has it; null when it points outside the project. */
export function outgoingPath(dir: string, path: string): string | null { return dir ? fullPath(dir, path) : path; }
export function incomingPath(dir: string, path: string): string { return relativePath(dir, path); }

/** Wrap fetch once (see the top of this file). */
export function installPathScope(projectPcbs: () => Pcb[]): void {
  if (typeof window === "undefined" || window.__junctionRawFetch) return;
  const raw: RawFetch = window.fetch.bind(window);
  window.__junctionRawFetch = raw;
  window.fetch = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const b = bound;
    if (!b || !init || typeof init.body !== "string") return raw(input, init);
    const method = (init.method || "GET").toUpperCase();
    if (method !== "POST" && method !== "PATCH") return raw(input, init);
    let pathname = "";
    try { pathname = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url, location.href).pathname; } catch (e) { return raw(input, init); }
    const creates = method === "POST" && pathname.replace(/\/$/, "") === `/api/projects/${b.projectId}/docs`;
    const moves = method === "PATCH" && /^\/api\/docs\/[0-9a-f-]{36}$/i.test(pathname);
    if (!creates && !moves) return raw(input, init);
    let body: { path?: unknown };
    try { body = JSON.parse(init.body); } catch (e) { return raw(input, init); }
    if (!body || typeof body.path !== "string") return raw(input, init);
    const sheet = /\.kicad_sch$/i.test(body.path);
    if (!sheet && !b.dir) return raw(input, init);
    if (sheet && historyPoint()) return new Response("Project history is read-only", { status: 403 });
    const pcbs = sheet ? projectPcbs() : [];
    if (sheet && (stale.has(b.projectId) || !pcbs.some(p => p.key === b.key && p.dir === b.dir)))
      return new Response("The PCB has changed. Reopen it before editing sheets.", { status: 409 });
    const full = sheet ? sheetWritePath(b.dir, body.path, pcbs) : outgoingPath(b.dir, body.path);
    if (full === null) return new Response(sheet ? "That sheet is outside the current PCB" : "that path is outside the project", { status: 400, headers: { "content-type": "text/plain" } });
    const r = await raw(input, { ...init, body: JSON.stringify({ ...body, path: full }) });
    if (!r.ok || !(r.headers.get("content-type") || "").includes("json")) return r;
    let answer: unknown;
    try { answer = await r.clone().json(); } catch (e) { return r; }
    if (!answer || typeof answer !== "object" || typeof (answer as { path?: unknown }).path !== "string") return r;
    const returned = (answer as { path: string }).path;
    if (sheet && returned !== full) return new Response("The server returned a different sheet path", { status: 409 });
    const seen = { ...(answer as Record<string, unknown>), path: incomingPath(b.dir, returned) };
    return new Response(JSON.stringify(seen), { status: r.status, statusText: r.statusText, headers: { "content-type": "application/json" } });
  }) as RawFetch;
}
