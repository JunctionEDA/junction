// drawing/mech/template.ts — a new drawing of a part studio or an assembly, and the standard views as one step:
// front, top and right in line (third or first angle) with an isometric view, the overall sizes dimensioned, and
// for an assembly its bill of materials with a balloon on every part.  Laid out for the model's size.  Pure.
import { newId, newItemDoc, serializeItemDoc, type Item, type ItemDoc, type JsonObject } from "../../../../shared/itemdoc/itemdoc";
import { DRAWING_ITEM_ID, DRAWING_KIND, FRAME, PAPERS, defaultsFor, fitScale, lastOrder, pageSize, sheetsOf, type ObjectType, type SheetItem } from "../format";
import type { ModelRef } from "./format";

export interface ModelSize {
  /** the model's box: [xmin, ymin, zmin, xmax, ymax, zmax] (Z up) */
  box: [number, number, number, number, number, number] | null;
  /** an assembly's instances, for the balloons */
  instances?: { id: string; name: string }[];
}
export interface StandardOptions { paper?: string; projection?: "third" | "first"; hidden?: boolean; dimensions?: boolean; iso?: boolean; bom?: boolean; scale?: number }

/** The items of the standard views on a sheet: three views in line, an isometric, overall dimensions, and an assembly's BOM with balloons. */
export function standardViews(doc: ItemDoc, sheet: SheetItem, ref: ModelRef, size: ModelSize, o: StandardOptions = {}): Item[] {
  const [W, H] = pageSize(sheet), M = FRAME.margin + 8;
  const b = size.box || [0, 0, 0, 100, 60, 40];
  const dx = Math.max(1, b[3] - b[0]), dy = Math.max(1, b[4] - b[1]), dz = Math.max(1, b[5] - b[2]);
  const third = (o.projection || (doc.items.get(DRAWING_ITEM_ID)?.projection === "first" ? "first" : "third")) === "third";
  const gap = 34;
  // the three views take the left of the sheet, the isometric (and an assembly's table) the right
  const aw = (W - 2 * M) * 0.6 - gap - 12, ah = H - 2 * M - gap - 22;
  const k = o.scale && o.scale > 0 ? o.scale : fitScale(dx + dy, dz + dy, aw, ah);
  const items: Item[] = []; let order = lastOrder(doc);
  const next = (): string => { const cur = order; order = order + "V"; return cur; };
  const obj = (type: ObjectType, props: JsonObject): Item => { const it = { ...defaultsFor(type), ...props, id: newId(), type, order: next() } as Item; items.push(it); return it; };
  // third angle: the top view above the front, the right view on its right; first angle: the top view below, the right view on the left
  const fx = third ? M + 14 + dx * k / 2 : M + 14 + dy * k + gap + dx * k / 2;
  const fy = third ? H - M - 20 - dz * k / 2 : M + 16 + dz * k / 2;
  const front = obj("model_view", { sheet: sheet.id, name: "Front", model: ref, x: fx, y: fy, scale: k, orientation: "front", hidden: o.hidden === true, label: "FRONT" });
  const topY = third ? fy - dz * k / 2 - gap - dy * k / 2 : fy + dz * k / 2 + gap + dy * k / 2;
  const top = obj("projected_view", { sheet: sheet.id, name: "Top", of: front.id, direction: third ? "up" : "down", x: fx, y: topY, hidden: o.hidden === true, label: "TOP" });
  const sideX = third ? fx + dx * k / 2 + gap + dy * k / 2 : fx - dx * k / 2 - gap - dy * k / 2;
  const side = obj("projected_view", { sheet: sheet.id, name: "Right", of: front.id, direction: third ? "right" : "left", x: sideX, y: fy, hidden: o.hidden === true, label: "RIGHT" });
  if (o.dimensions !== false) {
    obj("model_dim", { view: top.id, name: "Overall length", kind: "linear", direction: "horizontal", a: { box: third ? "top_left" : "bottom_left" }, b: { box: third ? "top_right" : "bottom_right" }, offset: third ? 9 : -9 });
    obj("model_dim", { view: top.id, name: "Overall width", kind: "linear", direction: "vertical", a: { box: "bottom_left" }, b: { box: "top_left" }, offset: -9 });
    obj("model_dim", { view: side.id, name: "Overall height", kind: "linear", direction: "vertical", a: { box: third ? "bottom_right" : "bottom_left" }, b: { box: third ? "top_right" : "top_left" }, offset: third ? 9 : -9 });
  }
  const used = Math.max(fx + dx * k / 2, sideX + dy * k / 2) + 24;
  const rw = W - M - used, isoW = (dx + dy) * 0.7072, isoH = (dx + dy) * 0.4083 + dz * 0.8165;
  let isoBottom = M + 10;
  if (o.iso !== false && rw > 30) {
    const ik = Math.min(k, fitScale(isoW, isoH, rw - 8, (H - 2 * M - FRAME.tbH - 30) * (size.instances && o.bom !== false ? 0.55 : 0.8)));
    const ix = W - M - rw / 2, iy = M + 18 + isoH * ik / 2;
    const iso = obj("model_view", { sheet: sheet.id, name: "Isometric", model: ref, x: ix, y: iy, scale: ik, orientation: "iso", tangent: true, label: "ISOMETRIC" });
    isoBottom = iy + isoH * ik / 2 + 14;
    if (size.instances && size.instances.length && o.bom !== false) {
      const n = Math.min(size.instances.length, 24), step = Math.min(13, (rw - 12) / Math.max(1, n));
      size.instances.slice(0, n).forEach((inst, i) => obj("balloon", { view: iso.id, name: `Balloon ${inst.name}`, part: inst.id, x: ix - (n - 1) * step / 2 + i * step, y: M + 6 }));
    }
  }
  if (size.instances && o.bom !== false) obj("model_bom", { sheet: sheet.id, name: "Bill of Materials", model: ref, x: used, y: isoBottom, w: Math.max(60, W - M - used) });
  return items;
}

/** A new drawing document of a model: one sheet with the standard views (or empty, `blank`). */
export function newModelDrawing(ref: ModelRef, size: ModelSize, o: StandardOptions & { title?: string; blank?: boolean } = {}): ItemDoc {
  const doc = newItemDoc(DRAWING_KIND);
  doc.items.set(DRAWING_ITEM_ID, { id: DRAWING_ITEM_ID, type: "drawing", title: o.title || "", revision: "", company: "", drawnBy: "", checkedBy: "", date: "", units: "mm", model: ref, projection: o.projection || "third" } as Item);
  const b = size.box, big = b ? Math.max(b[3] - b[0], b[4] - b[1], b[5] - b[2]) : 100;
  const paper = o.paper && PAPERS[o.paper] ? o.paper : big > 600 ? "A2" : "A3";
  const sheet = { id: newId(), type: "sheet", name: "Sheet 1", order: "a0001", paper } as SheetItem;
  doc.items.set(sheet.id, sheet);
  if (!o.blank) for (const it of standardViews(doc, sheetsOf(doc)[0], ref, size, o)) doc.items.set(it.id, it);
  return doc;
}
export const newModelDrawingText = (ref: ModelRef, size: ModelSize, o: StandardOptions & { title?: string; blank?: boolean } = {}): string => serializeItemDoc(newModelDrawing(ref, size, o));
