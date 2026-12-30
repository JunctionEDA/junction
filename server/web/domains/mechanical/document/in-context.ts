// in-context.ts — Edit in context, the part studio's side: the request an assembly hands over and the edit it
// becomes (features/assembly-context.ts).
//
// The assembly page works out where the other parts stand (../../assembly/document/context.ts), then calls
// `requestInContext(studioDocId, request)` and opens the part studio.  The request is kept for the tab
// (sessionStorage, for a part studio that is not open yet) and announced (a window event, for one that is).  The
// part studio takes it (ui/in-context.ts) and commits `inContextEdits`: the Assembly context feature of that
// assembly and instance updated with the new placements, or added at the rollback bar when there is none.  The
// assistant's host makes the same edit (assembly mcp/host.ts `edit_in_context`).
import { type ItemChange, type ItemDoc, type JsonObject } from "../../../shared/itemdoc/itemdoc";
import type { FeatureDefinition } from "../core/feature";
import { ASSEMBLY_CONTEXT_FEATURE, type ContextItemParam } from "../features/assembly-context";
import { addFeature, setParams } from "./edits";
import { featuresOf } from "./format";

export interface InContextRequest { assembly: string; assemblyName: string; instance: string; instanceName: string; items: ContextItemParam[]; notes: string[] }

const KEY = (docId: string) => `junction:in-context:${docId}`;
export const IN_CONTEXT_EVENT = "junction:in-context";

/** Hand a request to the part studio `docId` (open or about to open). */
export function requestInContext(docId: string, req: InContextRequest): void {
  try { sessionStorage.setItem(KEY(docId), JSON.stringify(req)); } catch (e) { /* private mode: the event still reaches an open studio */ }
  window.dispatchEvent(new CustomEvent(IN_CONTEXT_EVENT, { detail: { docId } }));
}

/** The request waiting for `docId`, taken (so it is acted on once). */
export function takeInContext(docId: string): InContextRequest | null {
  try {
    const raw = sessionStorage.getItem(KEY(docId));
    if (!raw) return null;
    sessionStorage.removeItem(KEY(docId));
    const r = JSON.parse(raw);
    return r && typeof r.assembly === "string" && Array.isArray(r.items) ? (r as InContextRequest) : null;
  } catch (e) { return null; }
}

/** The changes that put the request into the part studio, and the feature they make or update. */
export function inContextEdits(doc: ItemDoc, def: FeatureDefinition, req: InContextRequest, now = new Date().toISOString()): { changes: ItemChange[]; featureId: string; added: boolean } {
  const params: JsonObject = {
    assembly: req.assembly, assemblyName: req.assemblyName, instance: req.instance, instanceName: req.instanceName,
    items: req.items as unknown as JsonObject[], updated: now, ...(req.notes.length ? { notes: req.notes } : {}),
  };
  const have = featuresOf(doc).find((f) => f.featureType === ASSEMBLY_CONTEXT_FEATURE && f.params.assembly === req.assembly && f.params.instance === req.instance);
  if (have) {
    const next: JsonObject = { ...have.params, ...params };
    if (!req.notes.length) delete next.notes;
    return { changes: setParams(doc, have.id, next), featureId: have.id, added: false };
  }
  const made = addFeature(doc, def, params, `Context: ${req.assemblyName}`);
  return { changes: made.changes, featureId: made.feature.id, added: true };
}
