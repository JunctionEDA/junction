// folders.ts: the folders on this computer that projects are kept in step with.  A folder is picked with the
// File System Access API (Chrome and Edge), and its handle is remembered in this browser's IndexedDB with the
// project it went to, so the folder can be opened again from Home.  Nothing about the folder reaches the server
// but the project files themselves.  The git side lives in git.ts, a bundle of its own (static/dist/local-git.js).

export interface LocalFolder {
  projectId: string;
  /** the folder's own name, as the picker gave it */
  name: string;
  handle: FileSystemDirectoryHandle;
  addedAt: number;
  /** each file's git blob id when the folder and the project last agreed on it: a file changed on both sides since is left alone */
  base: Record<string, string>;
}

type Perm = "granted" | "denied" | "prompt";
interface PermHandle { queryPermission(o: { mode: "readwrite" }): Promise<Perm>; requestPermission(o: { mode: "readwrite" }): Promise<Perm> }
type PickerWindow = Window & { showDirectoryPicker?: (o: { mode: "readwrite"; id?: string }) => Promise<FileSystemDirectoryHandle> };

/** Only Chromium browsers can read and write a folder on the computer. */
export function foldersSupported(): boolean {
  return typeof window !== "undefined" && typeof (window as PickerWindow).showDirectoryPicker === "function" && typeof indexedDB !== "undefined";
}

/** The picker; null when the person closed it. */
export async function pickFolder(): Promise<FileSystemDirectoryHandle | null> {
  try { return await (window as PickerWindow).showDirectoryPicker!({ mode: "readwrite", id: "junction-local-folder" }); }
  catch (e) { if ((e as Error).name === "AbortError") return null; throw e; }
}

/** Read and write access to a remembered folder.  Asking needs a click, so `ask` only from one. */
export async function folderAccess(h: FileSystemDirectoryHandle, ask: boolean): Promise<boolean> {
  const p = h as unknown as PermHandle;
  const allowed = (await p.queryPermission({ mode: "readwrite" })) === "granted"
    || (ask && (await p.requestPermission({ mode: "readwrite" })) === "granted");
  if (ask && allowed) window.dispatchEvent(new Event("kc:folder-access"));
  return allowed;
}

// ---------------------------------------------------------------- IndexedDB
const DB = "junction-local-folders", STORE = "folders";
function db(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const r = indexedDB.open(DB, 1);
    r.onupgradeneeded = () => { r.result.createObjectStore(STORE, { keyPath: "projectId" }); };
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
}
async function tx<T>(mode: IDBTransactionMode, run: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const d = await db();
  try {
    return await new Promise<T>((resolve, reject) => {
      const req = run(d.transaction(STORE, mode).objectStore(STORE));
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  } finally { d.close(); }
}

export const listFolders = (): Promise<LocalFolder[]> =>
  foldersSupported() ? tx<LocalFolder[]>("readonly", (s) => s.getAll() as IDBRequest<LocalFolder[]>).then((l) => l.sort((a, b) => b.addedAt - a.addedAt)) : Promise.resolve([]);
export const folderOf = (projectId: string): Promise<LocalFolder | null> =>
  foldersSupported() ? tx<LocalFolder | undefined>("readonly", (s) => s.get(projectId) as IDBRequest<LocalFolder | undefined>).then((f) => f || null) : Promise.resolve(null);
export const saveFolder = (f: LocalFolder): Promise<unknown> => tx("readwrite", (s) => s.put(f));
export const forgetFolder = (projectId: string): Promise<unknown> => tx("readwrite", (s) => s.delete(projectId));

/** The remembered entry for a folder picked again, so it opens its project instead of making a second one. */
export async function sameFolder(h: FileSystemDirectoryHandle): Promise<LocalFolder | null> {
  for (const f of await listFolders()) if (await f.handle.isSameEntry(h)) return f;
  return null;
}
