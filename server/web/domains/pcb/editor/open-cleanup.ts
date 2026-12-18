// open-cleanup.ts — the editor's side of open-cleanup-core.ts (what KiCad does to a schematic in memory when it opens
// the project, applied locally and sent with the first change): the project, the sheet shown, the hierarchy's sheets
// and how the project was opened.
import { state } from "./appstore";
import { scopeKey } from "./pcbscope";
import { sheetDoc, sheetInstances } from "./panels/hierarchy";
import { rootSchematic } from "./doc";
import { projectJson } from "../dialogs/project";
import { boxSettings } from "./sch-item-box";
import { setOpenCleanupHost } from "./open-cleanup-core";
import { screenTree } from "./rescue-symbols-logic";
export { foldedIntoRescue, originalSheet, sheetOpened, takeOpenCleanup, withSheetUuids } from "./open-cleanup-core";

setOpenCleanupHost({
  projectKey: () => scopeKey(state.project && state.project.projectId),
  docId: () => state.docId,
  sheets: () => {
    const out: { docId: string; doc: KDoc }[] = [];
    for (const row of sheetInstances()) { const id = row.node.docId; if (id && !out.some((o) => o.docId === id)) { const d = sheetDoc(id); if (d) out.push({ docId: id, doc: d }); } }
    return out;
  },
  context: (docId, original) => {
    const root = rootSchematic(), rootId = root ? root.docId : "";
    const rootDoc = rootId ? (original(rootId) || sheetDoc(rootId)) : null;
    return {
      ctx: { rootVersion: rootDoc ? Number((rootDoc as unknown as { version?: number }).version || 0) : undefined, settings: boxSettings(projectJson() as Record<string, unknown>) },
      // UpdateAllScreenReferences: the root KiCad opens on and the sheet being looked at
      displayed: docId === rootId || docId === state.docId ? 1 : 0,
    };
  },
});

// SCH_SCREEN::Items().Overlapping( aPosition ) for SCH_LABEL_BASE::GetLabelOrientationForPoint (sch-tools/autorotate.ts
// setOverlappingItems): the items whose tree box holds the point, in the screen R-tree's visit order (the last one that
// applies decides the spin).  The tree is the sheet's as the project open leaves it; it is rebuilt when an item object
// of the sheet changes.
const itemSeq = new WeakMap<KItem, number>(); let nextSeq = 1;
const trees = new WeakMap<KDoc, { sig: number; n: number; tree: ReturnType<typeof screenTree>["tree"] }>();
function overlappingItems(doc: KDoc, p: [number, number]): Iterable<KItem> {
  let sig = 0;
  for (const it of doc.items.values()) { let q = itemSeq.get(it); if (!q) { q = nextSeq++; itemSeq.set(it, q); } sig = (Math.imul(sig, 31) + q) | 0; }
  let c = trees.get(doc);
  if (!c || c.sig !== sig || c.n !== doc.items.size) {
    const root = rootSchematic(), rootDoc = root ? sheetDoc(root.docId) : null;
    c = { sig, n: doc.items.size, tree: screenTree(doc, 1, { rootVersion: rootDoc ? Number((rootDoc as unknown as { version?: number }).version || 0) : undefined, settings: boxSettings(projectJson() as Record<string, unknown>) }).tree };
    trees.set(doc, c);
  }
  const x = Math.round(p[0] * 1e4), y = Math.round(p[1] * 1e4);   // schIUScale: 1e4 IU per mm
  return c.tree.overlappingAny(x, y, x, y);
}
(function register(tries: number): void {
  const W = globalThis as unknown as { CollabTools?: { sch?: { _?: { setOverlappingItems?: (fn: (doc: KDoc, p: [number, number]) => Iterable<KItem>) => void } } } };
  const set = W.CollabTools && W.CollabTools.sch && W.CollabTools.sch._ && W.CollabTools.sch._.setOverlappingItems;
  if (set) set((doc, p) => { try { return overlappingItems(doc, p); } catch (e) { console.warn("label orientation order", e); return doc.items.values(); } });
  else if (tries > 0 && typeof setTimeout === "function" && typeof document !== "undefined") setTimeout(() => register(tries - 1), 250);
})(240);
