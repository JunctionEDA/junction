// cad-links.ts — the board editor's way to the part studios built round its board (Mechanical CAD DESIGN.md §4).
//
//   View > Mechanical > Open Enclosure                 the part studio that shows this board (a list with several)
//   View > Mechanical > New Part Studio with This Board  a part studio whose first feature is this board, opened
//   context menu > Select > Show in Part Studio        the selected footprints' parts, selected in that studio
//
// and the board editor's half of the cross-probe to CAD (platform/doctabs/cadprobe.ts): the footprints (on a
// sheet, the symbols) selected here are left as a note the part studio takes when it opens; a note the part studio
// left ("Show in board", or a part selected there) is taken when the board is drawn, and selects its footprints
// through KiCad's own cross-probe receiver (crossprobe.ts receiveProbe).
//
// Which studios use the board comes from the project shell (platform/doctabs/boardlinks.ts) through
// `window.JunctionBoardLinks`: the shell is another bundle, and it already reads the relations for the tab bar.
// Making a studio goes through the shell too, on the path the tab bar's "+" takes (doctabs/actions.ts).
import { leaveProbe, takeProbe } from "../../../platform/doctabs/cadprobe";
import { cadEnabled } from "../../../shared/cad";
import { state, store } from "./appstore";
import { receiveProbe } from "./crossprobe";
import { openDocId } from "./doc";
import { selectedAnywhere, selectionHooks } from "./gestures";
import { E } from "./state";
import { isSch } from "./view";
import { toast } from "./util";

const NO_SHELL = "Turn on Mechanical CAD (the account menu) to use part studios.";
const boardsHere = (): string[] => {
  if (!state.doc) return [];
  if (state.doc.docType === "kicad_pcb") return [state.doc.docId];
  return (state.project ? state.project.docs : []).filter((d) => d.docType === "kicad_pcb").map((d) => d.docId);
};

/** The references of what is selected: footprints (and pads' footprints) on a board, symbols on a sheet. */
function selectedRefs(): string[] {
  const doc = E.kdoc as KDoc | null; if (!doc) return [];
  const refs = new Set<string>();
  for (const id of selectedAnywhere()) {
    const it = doc.items.get(id.split("#")[0]); if (!it) continue;
    if ((it.kind === "footprint" || it.kind === "symbol") && it.ref && !it.ref.startsWith("#")) refs.add(it.ref);
  }
  return Array.from(refs);
}

/** The part studios (then assemblies) that use one of these boards. */
function studiosFor(boards: readonly string[]): { docId: string; name: string; type: string }[] {
  const api = window.JunctionBoardLinks; if (!api) return [];
  const out = new Map<string, { docId: string; name: string; type: string }>();
  for (const b of boards) for (const s of api.studiosUsing(b)) out.set(s.docId, s);
  return Array.from(out.values()).sort((a, b) => Number(a.type !== "part_studio") - Number(b.type !== "part_studio"));
}

async function withStudios(then: (list: { docId: string; name: string; type: string }[]) => void): Promise<void> {
  const api = window.JunctionBoardLinks;
  if (!api || !cadEnabled(store.get())) { toast(NO_SHELL, 4000); return; }
  let list = studiosFor(boardsHere());
  if (!list.length) { await api.refresh(); list = studiosFor(boardsHere()); }
  then(list);
}

/** View > Mechanical > Open Enclosure: the first part studio that uses this board. */
export function openEnclosure(): void {
  void withStudios((list) => {
    if (!list.length) { toast("No part studio uses this board yet. View > Mechanical > New Part Studio with This Board makes one.", 5000); return; }
    openDocId(list[0].docId);
    if (list.length > 1) toast(`${list.length} documents use this board; the others are beside it in the tab bar.`, 3500);
  });
}

/** Context menu > Show in Part Studio: the selection's parts selected (and zoomed to) in that studio. */
export function showInPartStudio(): void {
  const refs = selectedRefs();
  if (!refs.length) { toast(isSch() ? "Select symbols first" : "Select footprints first"); return; }
  void withStudios((list) => {
    const studio = list.find((s) => s.type === "part_studio");
    if (!studio) { toast("No part studio uses this board yet. View > Mechanical > New Part Studio with This Board makes one.", 5000); return; }
    leaveProbe({ to: "cad", boards: boardsHere(), refs, explicit: true });
    openDocId(studio.docId);
  });
}

/** View > Mechanical > New Part Studio with This Board. */
export function newPartStudioWithBoard(): void {
  const api = window.JunctionBoardLinks;
  if (!api || !cadEnabled(store.get())) { toast(NO_SHELL, 4000); return; }
  const board = boardsHere()[0];
  if (!board) { toast("This PCB has no board yet"); return; }
  void api.newStudioWithBoard(board);
}

// ---------------------------------------------------------------- the cross-probe notes
// (after the editor's modules have all loaded: this one is imported while gestures.ts may still be on its way)
setTimeout(() => selectionHooks.push(() => {
  if (!E.kdoc || (E.kdoc as KDoc & { fpEditor?: unknown }).fpEditor || !cadEnabled(store.get())) return;
  if (state.doc && state.doc.docType !== "kicad_pcb" && state.doc.docType !== "kicad_sch") return;
  leaveProbe({ to: "cad", boards: boardsHere(), refs: selectedRefs(), explicit: false });
}), 0);

let drawnFor = "";
store.subscribe(() => {
  const s = store.get(), d = s.document;
  const key = d.hasDoc && d.docType === "kicad_pcb" && d.docId ? d.docId : "";
  if (key === drawnFor) return;
  drawnFor = key;
  if (!key) return;
  const p = takeProbe("pcb", [key]); if (!p) return;
  // after the board's own first frame and the schematic ↔ board probe that opening it may carry (doc.ts openDoc)
  window.setTimeout(() => {
    if (!E.kdoc || isSch() || state.docId !== key) return;
    void receiveProbe({ from: "sch", items: p.refs.map((r) => ({ footprint: r })), explicit: p.explicit, window: "cad" } as Parameters<typeof receiveProbe>[0]);
  }, 80);
});
