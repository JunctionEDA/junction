// pcb-tools/keepout-shapes.ts — Edit > Use as Keep-Out (Junction): the selected graphic shapes move to the board's
// keep-out layer, which is made (a free User.N named "Keep-Out") when the board has none, so they keep copper out
// of their area on every copper layer (canvas/keepout-layer.ts holds the rule; the DRC, routers and zone filler
// read it).  `target` narrows it to one side or one copper layer: that layer is named "F.Keep-Out" and so on.
import type { BoardDoc, PcbChange } from "./types";
import { keepoutLayerFor, keepoutTargets, shapePolys, type KeepoutTarget } from "../../canvas/keepout-layer";
import { boardSetupChange, layerRows, layersText, userLayerId } from "../../canvas/board-setup";
import { transformChanges } from "./transforms";
import { K } from "./state";

const SHAPES = new Set(["gr_line", "gr_rect", "gr_circle", "gr_arc", "gr_poly", "gr_curve"]);
/** The changes that put `ids`' graphic shapes on the keep-out layer for `target`, or why not. */
export function useAsKeepoutChanges(doc: BoardDoc, ids: Iterable<string>, target: KeepoutTarget = "all"): { changes: PcbChange[]; layer: string; moved: number; created: boolean } | { error: string } {
  const shapes = Array.from(ids).filter((id) => { const it = doc.items.get(id); return !!it && SHAPES.has(it.kind) && !!shapePolys(it.node as unknown[]); });
  if (!shapes.length) return { error: "Select lines, rectangles, circles, arcs or polygons on the board" };
  const got = keepoutLayerChange(doc, target); if ("error" in got) return got;
  const changes: PcbChange[] = got.change ? [got.change] : [];
  const moved = transformChanges(doc, shapes, (n) => { const l = K.kid(n, "layer"); if (!l || K.str(l[1]) === got.layer) return false; l[1] = got.layer; });
  changes.push(...moved);
  return { changes, layer: got.layer, moved: moved.length, created: !!got.change };
}
/** The keep-out layer for `target` and, when the board has none yet, the Board Setup change that adds it. */
export function keepoutLayerChange(doc: BoardDoc, target: KeepoutTarget = "all"): { layer: string; change: PcbChange | null } | { error: string } {
  const got = keepoutLayerFor(doc as never, target); if ("error" in got) return got;
  if (!got.add) return { layer: got.layer, change: null };
  const node: unknown[] = ["layers"]; for (const [name, l] of doc.layers as Map<string, { id: number; type?: string; userName?: string }>) node.push(l.userName ? [l.id, name, l.type || "user", l.userName] : [l.id, name, l.type || "user"]);
  const before = layerRows(node as never), rows = before.slice();
  rows.push({ name: got.add.name, id: userLayerId(got.add.n), type: "user", userName: got.add.userName, enabled: true, copper: false, mandatory: false, description: "", userDefined: true });
  const c = boardSetupChange({ layers: layersText(rows) }) as unknown as PcbChange & { was?: unknown }; c.was = { layers: layersText(before) };
  return { layer: got.layer, change: c };
}
export const keepoutShapesApi = { useAsKeepoutChanges, keepoutLayerChange, keepoutTargets };
