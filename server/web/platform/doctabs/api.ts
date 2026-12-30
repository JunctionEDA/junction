// api.ts — adding, renaming, moving, copying and deleting the documents and folders of an open project, over the
// endpoints every client uses (server/src/http.rs: POST /api/projects/{id}/docs, POST /api/docs/{id}/snapshots,
// PATCH and DELETE /api/docs/{id}) and the shell's own (server/src/shell.rs: PCBs, folders, copies, the file list).
// Pure helpers are separate from the network calls so they can be tested.
//
// Every path here is a path in the whole project.  The requests go through the browser's own fetch (rawfetch.ts),
// not the one the schematic and board editor wraps to stay inside its PCB.
import type { DocEntry } from "../../shared/store";
import { DOCUMENT_KINDS, type DocumentKind } from "../../domains/registry";
import { rawFetch } from "../documents/rawfetch";

const base = (path: string): string => path.split("/").pop() || path;
/** A document's name as its tab shows it: the file name without its folder and extension. */
export const stemOf = (path: string): string => base(path).replace(/\.[^.]+$/, "");

/** "Part Studio 2.jpart": the first name of that kind no document of the project has (whatever the letter case). */
export function freeName(kind: DocumentKind, docs: readonly { path: string }[]): string {
  const taken = new Set(docs.map((d) => base(d.path).toLowerCase()));
  for (let n = 1; ; n++) { const name = `${kind.newName || kind.title} ${n}${kind.ext}`; if (!taken.has(name.toLowerCase())) return name; }
}

/** "PCB 2": the first such name no folder or file at the project's root has (whatever the letter case). */
export function freeElementName(stem: string, docs: readonly { path: string }[]): string {
  const taken = new Set(docs.map((d) => d.path.split("/")[0].toLowerCase().replace(/\.[^.]+$/, "")));
  for (let n = 1; ; n++) { const name = `${stem} ${n}`; if (!taken.has(name.toLowerCase())) return name; }
}

/** "Lid copy", "Lid copy 2": a name for a copy that nothing beside the original has. */
export function copyName(name: string, taken: readonly string[]): string {
  const have = new Set(taken.map((t) => t.toLowerCase()));
  const stem = name.replace(/ copy( \d+)?$/i, "");
  for (let n = 1; ; n++) { const c = n === 1 ? `${stem} copy` : `${stem} copy ${n}`; if (!have.has(c.toLowerCase())) return c; }
}

/** The path a document gets when its tab is renamed to `name`, or why that name will not do. */
export function renamedPath(doc: { path: string }, name: string, docs: readonly { docId?: string; path: string }[]): { path: string } | { error: string } {
  const stem = name.trim().replace(/\s+/g, " ");
  if (!stem) return { error: "A document needs a name." };
  if (/[\\/:*?"<>|]/.test(stem) || stem.startsWith(".")) return { error: 'A name cannot contain \\ / : * ? " < > | or start with a dot.' };
  const ext = (/\.[^.\/]+$/.exec(doc.path) || [""])[0];
  const dir = doc.path.includes("/") ? doc.path.slice(0, doc.path.lastIndexOf("/") + 1) : "";
  const path = dir + stem + ext;
  if (path === doc.path) return { path };
  if (docs.some((d) => d.path !== doc.path && d.path.toLowerCase() === path.toLowerCase())) return { error: `This project already has “${stem}${ext}”.` };
  return { path };
}

/** What a refused request says: the server's own words (src/error.rs: `{ error, message }`), with its code and status. */
export type ApiError = Error & { status?: number; code?: string };
export function apiError(status: number, statusText: string, body: string): ApiError {
  let said: { error?: unknown; message?: unknown } | null = null;
  try { const j: unknown = JSON.parse(body); if (j && typeof j === "object") said = j as { error?: unknown; message?: unknown }; } catch (e) { /* plain text, or a proxy's page */ }
  const words = said ? said.message : /^\s*</.test(body) ? "" : body;
  const err: ApiError = new Error(typeof words === "string" && words ? words : `${status} ${statusText}`);
  err.status = status;
  if (said && typeof said.error === "string") err.code = said.error;
  return err;
}

export async function call(path: string, init: RequestInit): Promise<unknown> {
  const r = await rawFetch()(path, init);
  if (!r.ok) throw apiError(r.status, r.statusText, await r.text().catch(() => ""));
  return (r.headers.get("content-type") || "").includes("json") ? r.json() : r.text();
}
export const json = (body: unknown): RequestInit => ({ method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

/** The project's documents as the server has them now. */
export async function fetchDocs(projectId: string): Promise<DocEntry[]> {
  const info = (await call(`/api/projects/${projectId}/info`, { headers: { "content-type": "application/json" } })) as { docs: DocEntry[] };
  return info.docs || [];
}

/** Make a new, empty document of a kind; returns its id.  The document's first snapshot is the kind's empty file. */
export async function createDocument(projectId: string, kind: DocumentKind, docs: readonly DocEntry[], folder = ""): Promise<string> {
  if (kind.newText === undefined) throw new Error(`A ${kind.title} cannot be created here.`);
  const made = (await call(`/api/projects/${projectId}/docs`, json({ path: (folder ? folder + "/" : "") + freeName(kind, docs) }))) as { docId: string };
  await call(`/api/docs/${made.docId}/snapshots?seq=0`, { method: "POST", headers: { "content-type": "application/octet-stream" }, body: kind.newText });
  return made.docId;
}

/**
 * Make a document of a kind that is made of another document (a drawing of a part studio); returns its id.  It is
 * named after that document and goes in the kind's folder beside it, or in `folder` when one is given.
 */
export async function createDocumentOf(projectId: string, kind: DocumentKind, of: { docId: string; path: string; docType: string }, docs: readonly DocEntry[], folder = ""): Promise<string> {
  const from = kind.fromDoc;
  if (!from) throw new Error(`A ${kind.title} cannot be created here.`);
  const dir = of.path.includes("/") ? of.path.slice(0, of.path.lastIndexOf("/")) : "";
  const path = freeFilePath(folder || (dir ? dir + "/" : "") + from.folder, stemOf(of.path) + kind.ext, docs);
  const made = (await call(`/api/projects/${projectId}/docs`, json({ path }))) as { docId: string };
  await call(`/api/docs/${made.docId}/snapshots?seq=0`, { method: "POST", headers: { "content-type": "application/octet-stream" }, body: from.text(of, () => crypto.randomUUID()) });
  return made.docId;
}

/** "models/bracket.step", or "models/bracket 2.step" when the project has that (whatever the letter case). */
export function freeFilePath(folder: string, name: string, docs: readonly { path: string }[]): string {
  const clean = (base(name).replace(/[\\/:*?"<>|]+/g, "_").trim() || "file").replace(/^\.+/, "_");
  const dir = folder ? folder.replace(/\/+$/, "") + "/" : "";
  const dot = clean.lastIndexOf("."), stem = dot > 0 ? clean.slice(0, dot) : clean, ext = dot > 0 ? clean.slice(dot) : "";
  const taken = new Set(docs.map((d) => d.path.toLowerCase()));
  for (let n = 1; ; n++) { const p = `${dir}${n === 1 ? stem : `${stem} ${n}`}${ext}`; if (!taken.has(p.toLowerCase())) return p; }
}

/**
 * Store a file in the project as it is (its bytes become the document's first snapshot): a STEP model, say.
 * `onProgress` hears the upload's progress, 0 to 1.  Returns the new document.
 */
export async function uploadFile(projectId: string, folder: string, name: string, data: Blob, onProgress?: (done: number) => void): Promise<DocEntry> {
  let docs = await fetchDocs(projectId);
  let made: { docId: string; path: string; docType: string; existing?: boolean } | null = null;
  for (let tries = 0; tries < 3 && !made; tries++) {
    const r = (await call(`/api/projects/${projectId}/docs`, json({ path: freeFilePath(folder, name, docs) }))) as { docId: string; path: string; docType: string; existing?: boolean };
    if (!r.existing) made = r; else docs = await fetchDocs(projectId);   // somebody took the name meanwhile
  }
  if (!made) throw new Error(`“${name}” could not be added to the project.`);
  await new Promise<void>((resolve, reject) => {
    const x = new XMLHttpRequest();
    x.open("POST", `/api/docs/${made!.docId}/snapshots?seq=0`);
    x.setRequestHeader("content-type", "application/octet-stream");
    x.upload.onprogress = (ev) => { if (ev.lengthComputable && onProgress) onProgress(ev.loaded / ev.total); };
    x.onload = () => (x.status >= 200 && x.status < 300 ? resolve() : reject(apiError(x.status, x.statusText, x.responseText || "")));
    x.onerror = () => reject(new Error(`“${name}” could not be uploaded.`));
    x.send(data);
  });
  return { docId: made.docId, path: made.path, docType: made.docType };
}

/** Make a document of `kind` from a file (kind.fromFile): store the file, then the document that uses it.  Returns the new document's id. */
export async function documentFromFile(projectId: string, kind: DocumentKind, file: File, onProgress?: (done: number) => void): Promise<string> {
  const from = kind.fromFile;
  if (!from) throw new Error(`A ${kind.title} cannot be made from a file.`);
  if (!from.accept.some((ext) => file.name.toLowerCase().endsWith(ext))) throw new Error(`“${file.name}” is not a ${from.title} (${from.accept.join(", ")}).`);
  const stored = await uploadFile(projectId, from.folder, file.name, file, onProgress);
  const docs = await fetchDocs(projectId);
  const stem = stemOf(stored.path);
  const path = freeFilePath("", stem + kind.ext, docs);
  const made = (await call(`/api/projects/${projectId}/docs`, json({ path }))) as { docId: string };
  const text = from.text({ docId: stored.docId, path: stored.path, name: base(stored.path), bytes: file.size });
  await call(`/api/docs/${made.docId}/snapshots?seq=0`, { method: "POST", headers: { "content-type": "application/octet-stream" }, body: text });
  return made.docId;
}

/** The kind a dropped or chosen file makes, by its extension. */
export function kindForFile(name: string): DocumentKind | undefined {
  const lower = name.toLowerCase();
  return DOCUMENT_KINDS.find((k) => k.fromFile && k.fromFile.accept.some((ext) => lower.endsWith(ext)));
}

export async function renameDocument(doc: DocEntry, path: string): Promise<void> {
  await call(`/api/docs/${doc.docId}`, { ...json({ path }), method: "PATCH" });
}

export async function deleteDocument(doc: DocEntry): Promise<void> {
  await call(`/api/docs/${doc.docId}`, { method: "DELETE", headers: { "content-type": "application/json" } });
}

// ---------------------------------------------------------------- the shell's own routes (server/src/shell.rs)

/** A file of the project as the Home tab lists it. */
export interface ProjectFile extends DocEntry { bytes: number | null; updatedAt: string | null; updatedBy: { login: string; name: string | null } | null }

export async function fetchFiles(projectId: string): Promise<ProjectFile[]> {
  const r = (await call(`/api/projects/${projectId}/files`, { headers: { "content-type": "application/json" } })) as { files: ProjectFile[] };
  return r.files || [];
}

/** The project's own document (tab order, folders, the room), made if the project has none.  Returns its id. */
export async function ensureShellDoc(projectId: string): Promise<string> {
  return ((await call(`/api/projects/${projectId}/shell`, json({}))) as { docId: string }).docId;
}

/** A new PCB: a KiCad project in a folder of its own.  Returns its folder and the documents made. */
export async function createPcb(projectId: string, name: string, folder = "", o: { stem?: string; only?: string[] } = {}): Promise<{ dir: string; name: string; docs: DocEntry[] }> {
  return (await call(`/api/projects/${projectId}/pcbs`, json({ name, folder, ...o }))) as { dir: string; name: string; docs: DocEntry[] };
}

/** Rename or move a folder with everything in it (a PCB is renamed this way). */
export async function moveFolder(projectId: string, from: string, to: string, o: { stems?: boolean } = {}): Promise<void> {
  await call(`/api/projects/${projectId}/folders/move`, json({ from, to, ...o }));
}

export async function deleteFolder(projectId: string, path: string): Promise<void> {
  await call(`/api/projects/${projectId}/folders/delete`, json({ path }));
}

// ---------------------------------------------------------------- the project's trash (server/src/doc_trash.rs)

/** What a removal names: documents by their paths, or a folder with everything in it. */
export interface TrashTarget { paths?: string[]; folder?: string }
/** The request that moves `what` to the project's trash.  `force`: other documents that name it show it as missing
 *  (as they did when deleting was for good); the answer lists them. */
export const trashRequest = (what: TrashTarget): RequestInit => json({ ...what, any: true, force: true });
/** Move documents or a folder to the project's trash.  Returns the documents that still name what went. */
export async function trashDocuments(projectId: string, what: TrashTarget, o: { keepalive?: boolean } = {}): Promise<string[]> {
  const r = (await call(`/api/projects/${projectId}/docs/remove`, { ...trashRequest(what), keepalive: o.keepalive })) as { dependents?: { document: string }[] };
  return (r.dependents || []).map((d) => d.document);
}

/** One removal in the trash: what went together, when and by whom. */
export interface TrashBatch { batch: string; removed_at: string; by: string; documents: { path: string; doc_type: string; docId: string }[] }
export async function fetchTrash(projectId: string): Promise<TrashBatch[]> {
  const r = (await call(`/api/projects/${projectId}/doc-trash`, { headers: { "content-type": "application/json" } })) as { batches?: TrashBatch[] };
  return r.batches || [];
}
/** Put a removal back where it was.  The server refuses when something else has taken one of its paths. */
export async function restoreTrash(projectId: string, batch: string): Promise<void> {
  await call(`/api/projects/${projectId}/doc-trash/restore`, json({ batch }));
}
/** Delete a removal (or, with no batch, the whole trash) for good, history included. */
export async function purgeTrash(projectId: string, batch?: string): Promise<void> {
  await call(`/api/projects/${projectId}/doc-trash/purge`, json(batch ? { batch, confirm: true } : { all: true, confirm: true }));
}
/** What a removal is called in a list: its one document, or the folder its documents share and how many they are. */
export function trashLabel(b: Pick<TrashBatch, "documents">): string {
  const paths = b.documents.map((d) => d.path);
  if (paths.length === 1) return paths[0];
  if (!paths.length) return "Nothing";
  let dir = paths[0].split("/").slice(0, -1);
  for (const p of paths) { const parts = p.split("/"); let i = 0; while (i < dir.length && i < parts.length - 1 && dir[i] === parts[i]) i++; dir = dir.slice(0, i); }
  return dir.length ? `${dir.join("/")} (${paths.length} files)` : `${paths.length} files`;
}

/** A copy of one document at `path`.  Returns the copy. */
export async function duplicateDocument(projectId: string, docId: string, path: string): Promise<DocEntry> {
  return ((await call(`/api/projects/${projectId}/duplicate`, json({ docId, path }))) as { docs: DocEntry[] }).docs[0];
}

/** A copy of a folder with everything in it.  Returns the copies (`from`: the document each was copied from). */
export async function duplicateFolder(projectId: string, folder: string, to: string, o: { stems?: boolean } = {}): Promise<(DocEntry & { from: string })[]> {
  return ((await call(`/api/projects/${projectId}/duplicate`, json({ folder, to, ...o }))) as { docs: (DocEntry & { from: string })[] }).docs;
}

/** Move one document to another folder, keeping its name. */
export async function moveDocument(doc: DocEntry, folder: string): Promise<void> {
  await renameDocument(doc, (folder ? folder + "/" : "") + base(doc.path));
}
