// pcb-tools/mcad-heights.ts — how high the parts of a board stand, for the exchange with mechanical CAD (mcad-idx.ts).
//
// An enclosure has to clear the parts, so a height comes from the best source there is: the one someone gave the part
// (its Height field, or the footprint's own height), else the highest point of its 3D models placed as KiCad places
// them, else (mcad-idx.ts heightOf) an estimate from the package name, which is marked as one.
//
// A part on the back is turned over together with its model, so in the footprint's own frame Z points away from the
// board on both sides and one rule serves both.  Pure: who calls says how much room a model file takes up
// (ai/model-boxes.ts in the page, mcp/model-boxes.ts in the headless host).  It imports nothing of the board tools'
// shared state, which would bring all of them into the editor's and the host's bundles.
import type { BoardDoc } from "./types";
import { footprintModels, type ModelRef, type V3 } from "../../viewer3d/models";

/** The room a model takes up in its file's own frame (mm, Z up).  `top` is how far the shape itself reaches towards
 *  upOf(ref); without it the box's corners are used, which stand higher than the part when it is turned by an odd angle. */
export interface ModelBox { min: V3; max: V3; top?: number }

const RAD = Math.PI / 180;
const kids = (n: SNode, k: string): SNode[] => n.filter((c): c is SNode => Array.isArray(c) && c[0] === k);
const num = (n: SNode | undefined, i = 1, d = 0): number => { const v = n ? parseFloat(String(n[i])) : NaN; return isFinite(v) ? v : d; };
const UNITS: [RegExp, number][] = [[/^cm$/i, 10], [/^(?:in|inch|inches|")$/i, 25.4], [/^(?:mil|mils|thou)$/i, 0.0254], [/^[uµ]m$/i, 0.001]];

/** The height someone gave the part, in mm: its Height field ("5.2", "5,2 mm", "0.2 in"), else the height set in the
 *  footprint's properties (FOOTPRINT::m_height); null without either. */
export function statedHeight(fp: KItem): number | null {
  for (const p of kids(fp.node, "property")) {
    if (String(p[1]).toLowerCase() !== "height") continue;
    const m = /^\s*(\d+(?:[.,]\d+)?|[.,]\d+)\s*(mm|cm|inches|inch|in|"|mils|mil|thou|[uµ]m)?(?![a-z\d.,])/i.exec(String(p[2] ?? "")); if (!m) break;
    const unit = m[2] ? UNITS.find(([re]) => re.test(m[2])) : undefined, v = parseFloat(m[1].replace(",", ".")) * (unit ? unit[1] : 1);
    if (v > 0) return v; break;
  }
  const own = num(kids(fp.node, "height")[0]); return own > 0 ? own : null;
}

/** How high the footprint's extruded 3D body stands (EXTRUDED_3D_BODY, drawn in place of a model file); null without a shown one. */
function extrudedTop(fp: SNode): number | null {
  const m = kids(fp, "model").find((c) => Array.isArray(c[1]) && c[1][0] === "type" && String(c[1][1]) === "extruded"); if (!m) return null;
  const hide = kids(m, "hide")[0], z = (k: string, d: number): number => { const v = kids(m, k)[0]; return v ? num(kids(v, "xyz")[0], 3, d) : d; };
  const height = num(kids(m, "overall_height")[0]), gap = num(kids(m, "body_pcb_gap")[0]);
  return (hide && String(hide[1]) !== "no") || !(height > 0) ? null : z("offset", 0) + gap + (height - gap) * z("scale", 1);
}

/** Which way is away from the board for this model, in the file's own frame: a point p of the file ends up
 *  upOf(ref) · p + offset.z above the board (viewer3d/models.ts placeMesh; a turn about Z does not change that). */
export function upOf(ref: Pick<ModelRef, "rotate" | "scale">): V3 {
  const rx = -ref.rotate[0] * RAD, ry = -ref.rotate[1] * RAD, zero = (v: number): number => (Math.abs(v) < 1e-9 ? 0 : v);
  return [zero(-Math.sin(ry) * ref.scale[0]), zero(Math.sin(rx) * Math.cos(ry) * ref.scale[1]), zero(Math.cos(rx) * Math.cos(ry) * ref.scale[2])];
}
/** Turned by an odd angle: the corners of the model's box do not say how high it stands. */
export const oddTurn = (up: V3): boolean => up.filter((v) => v !== 0).length > 1;

/** The room these points (x, y, z, x, y, z...) take up, and how far they reach towards `up`; null for none. */
export function boxOfPoints(pos: ArrayLike<number>, up: V3): ModelBox | null {
  const min: V3 = [Infinity, Infinity, Infinity], max: V3 = [-Infinity, -Infinity, -Infinity]; let top = -Infinity;
  for (let i = 0; i + 2 < pos.length; i += 3) {
    for (let k = 0; k < 3; k++) { const v = pos[i + k]; if (v < min[k]) min[k] = v; if (v > max[k]) max[k] = v; }
    top = Math.max(top, up[0] * pos[i] + up[1] * pos[i + 1] + up[2] * pos[i + 2]);
  }
  return isFinite(top) ? { min, max, top } : null;
}

/** Whether a model the server gave in place of the one asked for (X-Model-Match, Library/Name of both) stands as high as
 *  the part: the very name in another library, or the package a footprint variant (..._HandSolder, ..._ThermalVias)
 *  shares.  Another make, one the server picked for half a name, or one it drew from the footprint does not say. */
export function samePackage(match: string, wanted: string, got: string): boolean {
  const name = (s: string): string => s.slice(s.indexOf("/") + 1);
  return !match || match === "same" || (match === "base" && !/horizontal|vertical|angle|upright|lying|flat/i.test(name(wanted).slice(name(got).length)));
}

/** How high a model stands over the side of the board its part sits on. */
export function modelTop(ref: ModelRef, box: ModelBox): number {
  const up = upOf(ref); return ref.offset[2] + (box.top ?? up.reduce((s, u, k) => s + u * (u > 0 ? box.max[k] : box.min[k]), 0));
}

/** The 3D models a part's height can come from.  A footprint that names none is looked up under its own name, except the
 *  ones that are bare copper by nature. */
export const heightModels = (doc: BoardDoc, fp: KItem): ModelRef[] => footprintModels(fp.node, !/testpoint|fiducial/i.test(String(fp.node[1])), (doc as { embeddedFiles?: SNode | null }).embeddedFiles || null);

/**
 * The parts' heights from their 3D models, by footprint id, in 0.01 mm steps: the highest of a part's shown models and
 * its extruded body.  Parts with a height someone gave them are left out, and so are the ones none of whose models can
 * be had, or whose models are not all here after `limitMs`: the exchange then has an estimate for them, marked as one.
 */
export async function realHeights(doc: BoardDoc, boxOf: (ref: ModelRef) => Promise<ModelBox | null>, o: { limitMs?: number } = {}): Promise<Map<string, number>> {
  const out = new Map<string, number>(), parts: Promise<void>[] = [], asked = new Map<string, Promise<ModelBox | null>>();
  const box = (ref: ModelRef): Promise<ModelBox | null> => {
    const key = `${ref.url}|${ref.rotate}|${ref.scale}`; let b = asked.get(key);
    if (!b) asked.set(key, b = boxOf(ref).catch(() => null)); return b;
  };
  for (const it of doc.items.values()) {
    if (it.kind !== "footprint" || /mountinghole/i.test(String(it.node[1])) || statedHeight(it) !== null) continue;
    const body = extrudedTop(it.node) || 0;
    const refs = heightModels(doc, it);
    if (!refs.length && !(body > 0)) continue;
    parts.push(Promise.all(refs.map(box)).then((boxes) => {
      const h = Math.max(body, ...refs.map((ref, i) => (boxes[i] ? modelTop(ref, boxes[i]!) : 0))), v = Math.round(h * 100) / 100;
      if (v > 0) out.set(it.id, v);
    }));
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([Promise.all(parts), new Promise<void>((ok) => { if (o.limitMs !== undefined) timer = setTimeout(ok, o.limitMs); })]);
  clearTimeout(timer); return new Map(out);   // a model that comes later does not change the answer
}
