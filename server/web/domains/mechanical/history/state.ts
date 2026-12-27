// history/state.ts — the project as it was when one of its documents was at a point of its history: which
// change every OTHER document was at then.
//
// A part studio is built from more than its own file (the boards of its Board features), and an assembly from
// its part studios and boards.  Looking at an earlier version of one of them means reading the others as they
// were then too.  The server keeps that in two ways (server/src/versions.rs, web/platform/history/api.ts):
//
//   a kept version   records every document's point: `version.docs[] = { docId, seq }`.  That is the record of
//                    which board revision (and which part studios) the version used.
//   any other point  is one document's change number.  The other documents are placed by the clock: each one is
//                    taken as it was before its first run of edits that ended after that moment.
//
// Pure; `frozenSocket` (frozen-board.ts) and the assembly's earlier view (assembly/history) read documents at
// the points this gives.
import type { Run, Timeline } from "../../../platform/history/api";

/** A point of one document's history as the History drawer hands it out (HistoryDrawer.tsx Viewing). */
export interface Point { seq: number; versionId?: string }

export interface ProjectState {
  /** the change number each document of the project was at; a document that is not here is read as it is now */
  seqOf: Map<string, number>;
  /** "version": the server recorded it; "time": worked out from when the edits were made */
  from: "version" | "time";
  /** the moment, when known */
  at: string | null;
}

/** When a document was at `seq`: the end of the run of edits that reached it, or the time of the version that kept it. */
export function timeOf(t: Timeline, docId: string, seq: number): string | null {
  const runs = t.runs.filter((r) => r.docId === docId);
  const inside = runs.find((r) => r.from <= seq && seq <= r.to);
  if (inside) return seq >= inside.to ? inside.endedAt : inside.startedAt;
  // between runs: the end of the last run below it
  let best: Run | null = null;
  for (const r of runs) if (r.to <= seq && (!best || r.to > best.to)) best = r;
  if (best) return best.endedAt;
  const v = t.versions.find((x) => x.docs.some((d) => d.docId === docId && d.seq === seq));
  return v ? v.createdAt : null;
}

/** The change number a document was at at a moment: before its first run of edits that ended later (its head when there is none). */
export function seqAt(t: Timeline, docId: string, at: string): number | null {
  const doc = t.docs.find((d) => d.docId === docId);
  if (!doc) return null;
  const when = Date.parse(at);
  if (!Number.isFinite(when)) return doc.head;
  let seq = doc.head;
  for (const r of t.runs) if (r.docId === docId && Date.parse(r.endedAt) > when) seq = Math.min(seq, r.from - 1);
  return Math.max(seq, doc.floor);
}

/** The project when `docId` was at `point`. */
export function projectStateAt(t: Timeline, docId: string, point: Point): ProjectState {
  const version = point.versionId ? t.versions.find((v) => v.id === point.versionId) : undefined;
  if (version && version.docs.some((d) => d.docId === docId)) {
    return { seqOf: new Map(version.docs.map((d) => [d.docId, d.seq])), from: "version", at: version.createdAt };
  }
  const at = timeOf(t, docId, point.seq);
  const seqOf = new Map<string, number>();
  if (at) for (const d of t.docs) { if (d.docId === docId) continue; const s = seqAt(t, d.docId, at); if (s !== null && s < d.head) seqOf.set(d.docId, s); }
  seqOf.set(docId, point.seq);
  return { seqOf, from: "time", at };
}

/** One line on which revision of each board a state uses ("Main.kicad_pcb at change 41"), for the banner's tooltip. */
export function boardsText(t: Timeline, state: ProjectState, boards: readonly string[]): string {
  const parts: string[] = [];
  for (const id of boards) {
    const d = t.docs.find((x) => x.docId === id); if (!d) continue;
    const seq = state.seqOf.get(id);
    parts.push(`${d.path.split("/").pop()} ${seq === undefined || seq >= d.head ? "as it is now" : `at change ${seq}`}`);
  }
  return parts.join(", ");
}
