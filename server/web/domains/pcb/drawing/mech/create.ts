// create.ts — a new drawing of a part studio or an assembly, made from the page: the document is stored beside
// the model under drawings/, with the standard views already placed (template.ts).
import { serializeItemDoc } from "../../../../shared/itemdoc/itemdoc";
import { DRAWING_DOC_TYPE } from "../format";
import type { ModelRef } from "./format";
import { newModelDrawing, type ModelSize } from "./template";

export interface ProjectDoc { docId: string; path: string; docType: string }
export interface CreateArgs {
  projectId: string;
  /** every document of the project, to find a free name */
  docs: ProjectDoc[];
  /** the model the drawing shows */
  model: ProjectDoc;
  kind: ModelRef["kind"];
  size: ModelSize;
  fetch?: typeof fetch;
}

/** drawings/<model name>.jdrw beside the model, with a number when that name is taken */
export function drawingPathFor(model: string, taken: string[]): string {
  const dir = model.includes("/") ? model.slice(0, model.lastIndexOf("/") + 1) : "";
  const stem = (model.split("/").pop() || "model").replace(/\.[a-z0-9]+$/i, "");
  const have = new Set(taken.map((p) => p.toLowerCase()));
  let path = `${dir}drawings/${stem}.jdrw`;
  for (let n = 2; have.has(path.toLowerCase()); n++) path = `${dir}drawings/${stem} ${n}.jdrw`;
  return path;
}

/** Make the drawing document on the server.  Throws with a sentence when the server refuses. */
export async function createModelDrawing(a: CreateArgs): Promise<ProjectDoc> {
  const f = a.fetch || fetch;
  const path = drawingPathFor(a.model.path, a.docs.map((d) => d.path));
  const stem = (a.model.path.split("/").pop() || "").replace(/\.[a-z0-9]+$/i, "");
  const doc = newModelDrawing({ docId: a.model.docId, kind: a.kind, path: a.model.path }, a.size, { title: stem });
  const made = await f(`/api/projects/${a.projectId}/docs`, { method: "POST", credentials: "same-origin", headers: { "content-type": "application/json" }, body: JSON.stringify({ path, docType: DRAWING_DOC_TYPE }) });
  if (!made.ok) throw new Error(made.status === 403 ? "you can view this project but not add to it" : `the server answered ${made.status}`);
  const res = await made.json() as { docId?: string; path?: string };
  if (!res.docId) throw new Error("the server did not make the document");
  const put = await f(`/api/docs/${res.docId}/snapshots?seq=0`, { method: "POST", credentials: "same-origin", headers: { "content-type": "application/octet-stream" }, body: serializeItemDoc(doc) });
  if (!put.ok) throw new Error(`the server answered ${put.status}`);
  return { docId: res.docId, path: res.path || path, docType: DRAWING_DOC_TYPE };
}
