// create.ts — a new drawing of a part studio or an assembly, made from the page: the document is stored beside
// the model under drawings/, with the standard views already placed (template.ts).
import { serializeItemDoc } from "../../../../shared/itemdoc/itemdoc";
import { MODEL_DRAWING_DOC_TYPE, MODEL_DRAWING_EXT, type ModelRef } from "./format";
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

/** drawings/<model name>.jmdw beside the model, with a number when that name is taken */
export function drawingPathFor(model: string, taken: string[]): string {
  const dir = model.includes("/") ? model.slice(0, model.lastIndexOf("/") + 1) : "";
  const stem = (model.split("/").pop() || "model").replace(/\.[a-z0-9]+$/i, "");
  const have = new Set(taken.map((p) => p.toLowerCase()));
  let path = `${dir}drawings/${stem}${MODEL_DRAWING_EXT}`;
  for (let n = 2; have.has(path.toLowerCase()); n++) path = `${dir}drawings/${stem} ${n}${MODEL_DRAWING_EXT}`;
  return path;
}

/** Make the drawing document on the server.  Throws with a sentence when the server refuses. */
export async function createModelDrawing(a: CreateArgs): Promise<ProjectDoc> {
  const f = a.fetch || fetch;
  const path = drawingPathFor(a.model.path, a.docs.map((d) => d.path));
  const stem = (a.model.path.split("/").pop() || "").replace(/\.[a-z0-9]+$/i, "");
  const doc = newModelDrawing({ docId: a.model.docId, kind: a.kind, path: a.model.path }, a.size, { title: stem });
  const made = await f(`/api/projects/${a.projectId}/docs`, { method: "POST", credentials: "same-origin", headers: { "content-type": "application/json" }, body: JSON.stringify({ path, docType: MODEL_DRAWING_DOC_TYPE }) });
  if (!made.ok) throw new Error(made.status === 403 ? "you can view this project but not add to it" : `the server answered ${made.status}`);
  const res = await made.json() as { docId?: string; path?: string };
  if (!res.docId) throw new Error("the server did not make the document");
  const put = await f(`/api/docs/${res.docId}/snapshots?seq=0`, { method: "POST", credentials: "same-origin", headers: { "content-type": "application/octet-stream" }, body: serializeItemDoc(doc) });
  if (!put.ok) throw new Error(`the server answered ${put.status}`);
  return { docId: res.docId, path: res.path || path, docType: MODEL_DRAWING_DOC_TYPE };
}

/**
 * Open a document that was just made in its own tab.  The shell learns of a new document from the server a
 * moment after it is made, so the tab is asked for until it is there, for as long as the editor that asked is
 * still the one on screen (`alive`).
 */
export function openWhenListed(open: (docId: string) => void, docId: string, alive: () => boolean, waits: readonly number[] = [0, 250, 600, 1200, 2500, 5000]): void {
  let i = 0;
  const step = (): void => { if (!alive()) return; open(docId); if (++i < waits.length) setTimeout(step, waits[i] - waits[i - 1]); };
  setTimeout(step, waits[0]);
}
