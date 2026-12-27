// crossprobe.ts — KiCad's schematic ↔ board cross-probing, extended to the part studio's board (DESIGN.md §4).
//
//   board editor / schematic ──(footprints by reference)──▶ part studio: the parts of those footprints on its board
//   part studio ──(a part of the board, picked)──▶ board editor: those footprints selected
//
// The note that carries it over the tab switch is platform/doctabs/cadprobe.ts.  This file is the part studio's
// half: a studio extension (ui/studio.ts studioExtensions) that
//   • takes the note left for it once its boards are built, and selects the parts it names (an explicit "Show in
//     part studio" also zooms to them);
//   • leaves a note for the board editor whenever a part of a board is selected here, and offers "Show in board"
//     (`showInBoard`, the viewport's context menu);
//   • notes after each rebuild which state of each board it was built from (platform/doctabs/boardlinks.ts
//     noteBuilt), so the tab bar can mark this studio when the board changes while it is closed.
//
// What can be picked: the Board feature makes a solid envelope for each part at least "Parts from" tall
// (mechanical/board/brep.ts, faces `<f>:part:<ref>:top` …) and a wall for each drilled hole (`<f>:hole:<ref>:<pad>`).
// A part below "Parts from" gets a flat marker face on the board's surface over its courtyard instead (named
// `<f>:part:<ref>:mark`, in the reference body `<f>:parts`), while the Board feature's `marks` is on (the default),
// so the same names select it.  A part's solid is preferred to its mark (its top face, else any face of it); only a
// footprint with neither (marks turned off, or a footprint with no part and no courtyard) has nothing here to
// select, and the studio then says so.
import { noteBuilt } from "../../../platform/doctabs/boardlinks";
import { leaveProbe, partOfName, refOfPart, takeProbe } from "../../../platform/doctabs/cadprobe";
import { rawFetch } from "../../../platform/documents/rawfetch";
import type { Pick } from "../viewport/modelview";
import { boardLinkOf } from "../board/link";
import { type PartStudio } from "./studio";
import { studioExtensions } from "./extensions";

const BOARD_FEATURE = "board-reference";
type Vec3 = [number, number, number];

/** The Board features of the studio: feature id → board document id. */
function boardFeatures(studio: PartStudio): Map<string, string> {
  const out = new Map<string, string>();
  for (const f of studio.getState().features) if (f.featureType === BOARD_FEATURE && !f.suppressed && typeof f.params.board === "string" && f.params.board) out.set(f.id, f.params.board);
  return out;
}

/** The faces that stand for these references on the studio's boards, one per part (its top, else any face of it). */
export function picksForRefs(studio: PartStudio, refs: readonly string[], boards: readonly string[] = []): { picks: Pick[]; missing: string[] } {
  const want = new Set(refs), found = new Map<string, Pick>();
  const features = boardFeatures(studio);
  for (const b of studio.getState().bodies) {
    const board = features.get(b.createdBy);
    if (!board || (boards.length && !boards.includes(board))) continue;
    const mesh = b.mesh || studio.view.bodyObjects(b.id)?.result.mesh;
    if (!mesh) continue;
    mesh.faces.names.forEach((name, i) => {
      const p = partOfName(name); if (!p || !want.has(p.ref)) return;
      // the best face of a part: its solid's top, then any face of its solid, then its mark on the board
      const rank = (n: string): number => (/:part:[^:]+:top$/.test(n) ? 2 : /:part:[^:]+:mark$/.test(n) ? 0 : 1);
      const had = found.get(p.ref);
      if (had && had.kind === "face" && rank(had.name) >= rank(name)) return;
      const at = mesh.indices[mesh.faces.start[i]] * 3;
      const point: Vec3 = [mesh.positions[at], mesh.positions[at + 1], mesh.positions[at + 2]];
      found.set(p.ref, { kind: "face", body: b.id, name, point });
    });
  }
  return { picks: Array.from(found.values()), missing: refs.filter((r) => !found.has(r)) };
}

/** The footprints the studio's selection is on, by board. */
export function refsOfSelection(studio: PartStudio): { boards: string[]; refs: string[] } {
  const features = boardFeatures(studio), boards = new Set<string>(), refs = new Set<string>();
  for (const p of studio.getState().selection) {
    if (p.kind !== "face" && p.kind !== "edge" && p.kind !== "vertex") continue;
    const part = partOfName(p.name); if (!part) continue;
    const board = features.get(part.feature); if (!board) continue;
    boards.add(board); refs.add(refOfPart(part.ref));
  }
  return { boards: Array.from(boards), refs: Array.from(refs) };
}

/** "Show in board": the selected parts' footprints selected in the board editor, which is opened. */
export function showInBoard(studio: PartStudio): boolean {
  const { boards, refs } = refsOfSelection(studio);
  if (!refs.length || !boards.length) return false;
  leaveProbe({ to: "pcb", boards, refs, explicit: true });
  studio.host.openDoc(boards[0]);
  return true;
}
/** The label for the context menu, or null when nothing selected is a part of a board. */
export function showInBoardLabel(studio: PartStudio): string | null {
  const { refs } = refsOfSelection(studio);
  return refs.length ? (refs.length === 1 ? `Show ${refs[0]} in board` : `Show ${refs.length} parts in board`) : null;
}

// ---------------------------------------------------------------- the extension
const RECORD_AFTER_MS = 1200;

studioExtensions.push((studio: PartStudio) => {
  const me = studio.host.doc.docId;
  let pendingTries = 0, lastSel = "", recordTimer = 0, closed = false;

  /** The note left for this studio, applied once the parts it names are built (or it is given up). */
  const applyProbe = (): void => {
    const features = boardFeatures(studio); if (!features.size) return;
    const boards = Array.from(new Set(features.values()));
    const s = studio.getState();
    if (!s.bodies.some((b) => features.has(b.createdBy))) { if (++pendingTries < 40) return; }   // the board is not read yet: wait for the next rebuild
    const p = takeProbe("cad", boards); if (!p) return;
    const { picks, missing } = picksForRefs(studio, p.refs, p.boards);
    if (picks.length) {
      studio.select(picks);
      // after the studio's own first fit, which animates (KiCad's cross-probe centres on what it selected)
      if (p.explicit) window.setTimeout(() => { if (!closed) studio.zoomToSelection(); }, 700);
    }
    if (missing.length && (p.explicit || !picks.length)) {
      const names = missing.slice(0, 4).join(", ") + (missing.length > 4 ? ` and ${missing.length - 4} more` : "");
      // only a footprint with neither a solid nor a mark: the Board feature's marks are off, or it has no part and no courtyard
      const marksOff = studio.getState().features.some((f) => f.featureType === BOARD_FEATURE && !f.suppressed && f.params.marks === false);
      studio.host.toast(`${names} ${missing.length === 1 ? "has" : "have"} nothing here to select: ${marksOff ? "lower than the Board feature's Parts from, and its Marks are off" : "no part and no courtyard on the footprint"}.`, 5000);
    } else if (picks.length && !p.explicit) studio.host.toast(`${p.refs.length === 1 ? p.refs[0] : `${picks.length} parts`} selected from the board`, 2000);
  };

  /** Which state of each board this rebuild was built from: the board's last change as the file list has it. */
  const record = (): void => {
    window.clearTimeout(recordTimer);
    recordTimer = window.setTimeout(async () => {
      if (closed) return;
      const link = boardLinkOf(studio);
      const live = (link ? link.boards() : []).filter((b) => b.status.state === "live").map((b) => b.docId);
      if (!live.length || (link && link.busy)) return;
      try {
        const r = await rawFetch()(`/api/projects/${studio.host.project.projectId}/files`, { headers: { "content-type": "application/json" } });
        if (!r.ok || closed) return;
        const files = ((await r.json()) as { files?: { docId: string; updatedAt: string | null }[] }).files || [];
        const at: Record<string, string> = {};
        for (const f of files) if (live.includes(f.docId) && f.updatedAt) at[f.docId] = f.updatedAt;
        if (Object.keys(at).length) noteBuilt(me, at);
      } catch (e) { /* offline: the note waits for the next rebuild */ }
    }, RECORD_AFTER_MS);
  };

  const onRegen = (): void => { applyProbe(); record(); };
  studio.onRegen.push(onRegen);
  // the selection, for the board editor to take when it opens next
  const stop = studio.subscribe(() => {
    const sel = studio.getState().selection;
    const key = sel.map((p) => (p.kind === "face" || p.kind === "edge" || p.kind === "vertex" ? p.name : "")).join("|");
    if (key === lastSel) return;
    lastSel = key;
    const { boards, refs } = refsOfSelection(studio);
    if (refs.length || !sel.length) leaveProbe({ to: "pcb", boards, refs, explicit: false });
  });
  // a link that has just gone live has nothing to rebuild if the board did not change: note it as built too
  const linkStop = (() => { const l = boardLinkOf(studio); return l ? l.subscribe(record) : () => {}; })();
  return () => {
    closed = true; window.clearTimeout(recordTimer); stop(); linkStop();
    const i = studio.onRegen.indexOf(onRegen); if (i >= 0) studio.onRegen.splice(i, 1);
  };
});
