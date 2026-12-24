// pcb-tools/engine-ratsnest.ts — the board's ratsnest from KiCad's engine.
//
// The lines the editor draws (RATSNEST_VIEW_ITEM) and the tools read (Route Selected's anchors, "has other end")
// are the engine's own connectivity (CONNECTIVITY_DATA's RN_NET edges, jx_ratsnest), the lines the desktop draws:
// the board in the engine follows the document change by change (engine/bridge.ts), so after each change the
// ratsnest is asked for again and the last answer is drawn until the new one is in.  While items move, the lines
// from the moving items (CONNECTIVITY_DATA::ComputeLocalRatsnest, jx_drag_ratsnest) come from the engine too.
//
// Only the open document's ratsnest comes from here (a route's branch document, an assistant's plan and the
// tests ask the TypeScript connectivity, netlist.ts), and only while the engine is usable.
import type { BoardDoc, Pt } from "./types";
import { appGlobal, editorState, isPcbDoc, liveDoc } from "./app-state";
import { netTable, setRatsnestSource, type RatsnestLine } from "./netlist";
import { S, lastCtx } from "./state";

interface EngineRats { names: Record<string, string>; edges: number[]; ends?: [string, string, string[]][]; unconnected: number }
interface EngineRatsApi {
  usable?(): boolean;
  ratsnest?(): Promise<EngineRats | null>;
  dragRatsnest?(r: { ids: string[]; dx: number; dy: number } | { end: true }): Promise<{ edges: number[] } | null>;
}
const api = (): EngineRatsApi | null => appGlobal(() => (editorState() as unknown as { engine?: EngineRatsApi }).engine || null, null);
const openDoc = (): BoardDoc | null => (isPcbDoc() ? (liveDoc() as BoardDoc | null) || null : null);
const repaint = (): void => { if (lastCtx && lastCtx.requestRender) lastCtx.requestRender(); };
const usable = (a: EngineRatsApi | null): a is EngineRatsApi => !!(a && a.usable && a.usable() && a.ratsnest);

const R = {
  doc: null as BoardDoc | null, ver: -1, lines: null as RatsnestLine[] | null, unconnected: 0,
  /** the engine's net names by its own net codes (the moving lines name their net by code) */
  names: {} as Record<string, string>,
  /** the document version the request in flight was made at (-1: none) */
  asked: -1,
  /** the moving items' lines: the ids and offset they were asked for, and the answer */
  drag: null as { key: string; lines: { a: Pt; b: Pt; net: string; ids: string[] }[] } | null, dragAsked: "",
};

/** Ask the engine for the ratsnest of the document as it is now (the answer repaints). */
function refresh(doc: BoardDoc, a: EngineRatsApi): void {
  if (R.asked === S.docVer) return;
  const ver = S.docVer; R.asked = ver;
  void a.ratsnest!().then((r) => {
    if (R.asked === ver) R.asked = -1;
    if (!r || openDoc() !== doc) return;
    R.doc = doc; R.ver = ver; R.lines = linesOf(doc, r); R.unconnected = r.unconnected; R.names = r.names || {};
    repaint();
    // the document moved on while the engine answered: ask again
    if (ver !== S.docVer) refresh(doc, a);
  }, () => { R.asked = -1; });
}

/** The engine's answer as the ratsnest lines the editor draws (netlist.ts's RatsnestLine, mm). */
function linesOf(doc: BoardDoc, r: EngineRats): RatsnestLine[] {
  const NT = netTable(doc), out: RatsnestLine[] = [], e = r.edges, ends = r.ends || [];
  for (let i = 0, k = 0; i + 5 < e.length; i += 6, k += 2) {
    if (!e[i + 5]) continue;   // an end the engine keeps out of the ratsnest (a local ratsnest switched off, a move)
    const name = r.names[String(e[i])] || "", ref = NT.byName.get(name);
    const a: Pt = [e[i + 1] / 1e6, e[i + 2] / 1e6], b: Pt = [e[i + 3] / 1e6, e[i + 4] / 1e6];
    const ea = ends[k] || ["", "", []], eb = ends[k + 1] || ["", "", []];
    out.push({ net: name, code: ref ? ref.code : e[i], name, a, b, ids: [ea[0], eb[0]], keys: [ea[1], eb[1]], length: Math.hypot(b[0] - a[0], b[1] - a[1]), layersA: ea[2], layersB: eb[2] });
  }
  return out;
}

/**
 * The open document's ratsnest from the engine, or null (another document, no engine yet): the latest answer,
 * while a newer one is asked for.
 */
export function engineRatsnest(doc: BoardDoc): RatsnestLine[] | null {
  const a = api(); if (!usable(a) || doc !== openDoc() || doc.__bc) return null;
  if (R.doc !== doc || R.ver !== S.docVer) refresh(doc, a);
  return R.doc === doc ? R.lines : null;
}

/**
 * The lines from items being moved by `offset` (mm) to the rest of their nets, from the engine; null until it has
 * answered for these items (the caller draws its own meanwhile).  end() when the move is over.
 */
export function engineDragRatsnest(doc: BoardDoc, ids: string[], offset: Pt): { a: Pt; b: Pt; net: string; ids: string[] }[] | null {
  const a = api(); if (!usable(a) || !a.dragRatsnest || doc !== openDoc()) return null;
  const idKey = ids.slice().sort().join(","), key = idKey + "@" + offset[0].toFixed(6) + "," + offset[1].toFixed(6);
  if (R.drag && R.drag.key === key) return R.drag.lines;
  if (R.dragAsked !== key) {
    R.dragAsked = key;
    void a.dragRatsnest({ ids, dx: Math.round(offset[0] * 1e6), dy: Math.round(offset[1] * 1e6) }).then((r) => {
      if (!r || R.dragAsked !== key) return;
      const lines: { a: Pt; b: Pt; net: string; ids: string[] }[] = [];
      // the engine's dynamic lines name their net by the engine's code: the static answer's names map them
      for (let i = 0; i + 4 < r.edges.length; i += 5) {
        const net = R.names[String(r.edges[i])] || "";
        lines.push({ a: [r.edges[i + 1] / 1e6, r.edges[i + 2] / 1e6], b: [r.edges[i + 3] / 1e6, r.edges[i + 4] / 1e6], net, ids: [] });
      }
      R.drag = { key, lines };
      repaint();
    });
  }
  // the last answer for the same items, at the offset it was asked for, until the new one comes
  return R.drag && R.drag.key.startsWith(idKey + "@") ? R.drag.lines : null;
}
/** The move is over: the engine puts the moved items back into the static ratsnest. */
export function engineDragRatsnestEnd(): void {
  if (!R.drag && !R.dragAsked) return;
  R.drag = null; R.dragAsked = "";
  const a = api(); if (usable(a) && a.dragRatsnest) void a.dragRatsnest({ end: true });
}

setRatsnestSource(engineRatsnest);
