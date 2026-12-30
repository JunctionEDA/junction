// ai/model-boxes.ts — how much room the parts' 3D models take up, for their heights in the exchange with mechanical CAD
// (tools/pcb-tools/mcad-heights.ts).  In the page the models are the 3D view's own (its model store), so a model is
// fetched and tessellated once for both; the headless host reads them itself (mcp/model-boxes.ts), to the same heights.
import { boxOfPoints, realHeights, samePackage, upOf, type ModelBox } from "../tools/pcb-tools/mcad-heights";
import type { ModelMesh, ModelRef } from "../viewer3d/models";

/** The board's part heights from their 3D models, by footprint id; after `limitMs` the ones that are known by then (the
 *  rest are read on, for the next time).  Never fails: a part whose model cannot be had is not in the map. */
export async function boardHeights(doc: KDoc, limitMs = 10000): Promise<Map<string, number>> {
  try { return await realHeights(doc as never, boxOf, { limitMs }); } catch (e) { console.warn(e); return new Map(); }
}

interface Store { want(r: ModelRef[]): void; get(url: string): ModelMesh | "missing" | undefined; listen(fn: () => void): () => void; match(url: string): string | undefined; replacement(url: string): string | undefined }

async function boxOf(ref: ModelRef): Promise<ModelBox | null> {
  const { loadViewer } = await import("../editor/viewer3d-loader");
  const V = await loadViewer() as unknown as { models?(): Store }, store = V.models ? V.models() : null; if (!store) return null;
  store.want([ref]);
  const mesh = await new Promise<ModelMesh | "missing">((ok) => {
    let stop = (): void => {};
    const look = (): void => { const m = store.get(ref.url); if (m !== undefined) { stop(); ok(m); } };
    stop = store.listen(look); look();
  });
  if (mesh === "missing" || !samePackage(store.match(ref.url) || "", ref.name, store.replacement(ref.url) || "")) return null;
  return boxOfPoints(mesh.pos, upOf(ref));
}
