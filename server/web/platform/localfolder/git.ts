// git.ts: a folder on this computer as git sees it, and keeping it in step with its project.  Bundled on its own
// (npm run build:local-git → static/dist/local-git.js) and fetched the first time a page needs it (load.ts): the
// git implementation (isomorphic-git) is too big for the chrome's bundle.  The repository is the folder's own
// `.git`, the same one git on the command line and the desktop app use.
//
// The project lives on the server so the editor can open it; the folder is the person's copy.  "Save to folder"
// writes the project's files as they are now into the folder; "take the folder's files" sends files changed in
// the folder (edited outside, or by switching branches) back to the project.  A file changed on both sides since
// they last agreed is left as it is on both and named, never overwritten.
import { Buffer } from "buffer";
import git from "isomorphic-git";
import { folderOf, saveFolder, type LocalFolder } from "./folders";

// isomorphic-git builds its objects with Node's Buffer
(globalThis as unknown as { Buffer?: typeof Buffer }).Buffer ||= Buffer;

// ---------------------------------------------------------------- the folder as a file system
type Dir = FileSystemDirectoryHandle;
interface Walkable { entries(): AsyncIterable<[string, FileSystemHandle]> }
interface FsError extends Error { code: string }
const fsErr = (code: string, path: string): FsError => Object.assign(new Error(`${code}: ${path}`), { code });
const segs = (p: string): string[] => p.split("/").filter((s) => s && s !== ".");

async function dirAt(root: Dir, parts: string[], create = false): Promise<Dir> {
  let d = root;
  for (const s of parts) {
    try { d = await d.getDirectoryHandle(s, { create }); }
    catch (e) { throw fsErr((e as Error).name === "TypeMismatchError" ? "ENOTDIR" : "ENOENT", parts.join("/")); }
  }
  return d;
}
async function handleAt(root: Dir, p: string): Promise<FileSystemHandle> {
  const s = segs(p);
  if (!s.length) return root;
  const parent = await dirAt(root, s.slice(0, -1));
  const name = s[s.length - 1];
  try { return await parent.getFileHandle(name); } catch { /* a directory, or nothing */ }
  try { return await parent.getDirectoryHandle(name); } catch { throw fsErr("ENOENT", p); }
}
function statOf(kind: "file" | "dir", size: number, mtime: number) {
  return {
    type: kind, mode: kind === "dir" ? 0o40755 : 0o100644, size, ino: 0, uid: 1, gid: 1, dev: 1,
    mtimeMs: mtime, ctimeMs: mtime,
    isFile: () => kind === "file", isDirectory: () => kind === "dir", isSymbolicLink: () => false,
  };
}
const enc = new TextEncoder(), dec = new TextDecoder();
const wantsText = (o: unknown): boolean => o === "utf8" || (typeof o === "object" && o !== null && (o as { encoding?: string }).encoding === "utf8");

/** The promise file system isomorphic-git reads and writes through, rooted at the folder ("/" is the folder). */
export function folderFs(root: Dir) {
  const promises = {
    async readFile(p: string, o?: unknown) {
      const h = await handleAt(root, p);
      if (h.kind !== "file") throw fsErr("EISDIR", p);
      const b = new Uint8Array(await (await (h as FileSystemFileHandle).getFile()).arrayBuffer());
      return wantsText(o) ? dec.decode(b) : b;
    },
    async writeFile(p: string, data: string | Uint8Array) {
      const s = segs(p);
      const parent = await dirAt(root, s.slice(0, -1), true);
      const w = await (await parent.getFileHandle(s[s.length - 1], { create: true })).createWritable();
      await w.write((typeof data === "string" ? enc.encode(data) : data) as Uint8Array<ArrayBuffer>);
      await w.close();
    },
    async unlink(p: string) {
      const s = segs(p);
      try { await (await dirAt(root, s.slice(0, -1))).removeEntry(s[s.length - 1]); } catch { throw fsErr("ENOENT", p); }
    },
    async readdir(p: string) {
      const h = await handleAt(root, p);
      if (h.kind !== "directory") throw fsErr("ENOTDIR", p);
      const out: string[] = [];
      for await (const [name] of (h as unknown as Walkable).entries()) out.push(name);
      return out;
    },
    async mkdir(p: string) {
      const s = segs(p);
      const parent = await dirAt(root, s.slice(0, -1));
      try { await parent.getDirectoryHandle(s[s.length - 1]); throw fsErr("EEXIST", p); }
      catch (e) { if ((e as FsError).code === "EEXIST") throw e; }
      await parent.getDirectoryHandle(s[s.length - 1], { create: true });
    },
    async rmdir(p: string) {
      const s = segs(p);
      try { await (await dirAt(root, s.slice(0, -1))).removeEntry(s[s.length - 1]); }
      catch (e) { throw fsErr((e as Error).name === "InvalidModificationError" ? "ENOTEMPTY" : "ENOENT", p); }
    },
    async stat(p: string) {
      const h = await handleAt(root, p);
      if (h.kind === "directory") return statOf("dir", 0, 0);
      const f = await (h as FileSystemFileHandle).getFile();
      return statOf("file", f.size, f.lastModified);
    },
    async lstat(p: string) { return promises.stat(p); },
    async readlink(p: string): Promise<string> { throw fsErr("ENOENT", p); },
    async symlink(_t: string, p: string): Promise<void> { throw fsErr("EPERM", p); },
    async chmod() { /* the folder has no modes */ },
  };
  return { promises };
}

// ---------------------------------------------------------------- which files belong to the project
const SKIP_DIR = (name: string): boolean => name === ".git" || name === ".history" || name.endsWith("-backups") || name.endsWith(".collab") || name === "node_modules";
/** What the server keeps of a project (server/src/http.rs allowed_file, web/platform/home/api.ts isProjectFile). */
export function isProjectFile(path: string): boolean {
  const base = path.split("/").pop() || path;
  if (base === "sym-lib-table" || base === "fp-lib-table" || base === "design-block-lib-table") return true;
  if (/(^|\/)[^/]+\.kicad_block\/[^/]+\.(kicad_sch|kicad_pcb|json)$/i.test(path)) return true;
  if (/\.kicad_prl$/i.test(base) || base.startsWith("_autosave-") || base.startsWith("~")) return false;
  return /\.(kicad_pro|kicad_sch|kicad_pcb|kicad_sym|kicad_mod|kicad_dru|kicad_wks|step|stp|wrl|wrz|lib|sub|cir|mod|model|sp|spice|ibs|in|equ|wbk)$/i.test(base);
}

/** Every project file in the folder, by its path in the folder. */
export async function folderFiles(root: Dir): Promise<Map<string, File>> {
  const out = new Map<string, File>();
  const walk = async (d: Dir, at: string): Promise<void> => {
    for await (const [name, h] of (d as unknown as Walkable).entries()) {
      const path = at ? at + "/" + name : name;
      if (h.kind === "directory") { if (!SKIP_DIR(name)) await walk(h as Dir, path); }
      else if (isProjectFile(path)) out.set(path, await (h as FileSystemFileHandle).getFile());
    }
  };
  await walk(root, "");
  return out;
}

/** git's id for a file's content (`git hash-object`), which the server reports for each project file too. */
export async function blobSha(bytes: Uint8Array): Promise<string> {
  const head = enc.encode(`blob ${bytes.length}\0`);
  const all = new Uint8Array(head.length + bytes.length); all.set(head); all.set(bytes, head.length);
  const d = new Uint8Array(await crypto.subtle.digest("SHA-1", all));
  return Array.from(d, (b) => b.toString(16).padStart(2, "0")).join("");
}
const bytesOf = async (f: Blob): Promise<Uint8Array> => new Uint8Array(await f.arrayBuffer());

// ---------------------------------------------------------------- the project's side
interface ServerFile { path: string; sha: string; size: number; unsavedEdits: number }
async function req(url: string, init?: RequestInit): Promise<Response> {
  let r: Response;
  try { r = await fetch(url, { credentials: "same-origin", ...init }); } catch { throw new Error("Can't reach the server. Check your connection."); }
  if (!r.ok) {
    let msg = `The server answered ${r.status}.`;
    try { const j = await r.clone().json(); if (j && (j.message || j.error)) msg = j.message || j.error; } catch { /* not JSON */ }
    throw new Error(msg);
  }
  return r;
}
const serverFiles = async (projectId: string): Promise<ServerFile[]> => (await (await req(`/api/projects/${projectId}/local-folder/files`)).json()).files;
const fileUrl = (projectId: string, path: string): string => `/api/projects/${projectId}/local-folder/file?path=${encodeURIComponent(path)}`;

export interface SyncReport { written: string[]; sent: string[]; removed: string[]; both: string[] }

/** The project's files as they are now, written into the folder where they differ from it. */
export async function saveToFolder(projectId: string): Promise<SyncReport> {
  const f = await need(projectId);
  const [remote, local] = await Promise.all([serverFiles(projectId), folderFiles(f.handle)]);
  const out: SyncReport = { written: [], sent: [], removed: [], both: [] };
  const fs = folderFs(f.handle).promises;
  for (const r of remote) {
    const file = local.get(r.path);
    const mine = file ? await blobSha(await bytesOf(file)) : null;
    if (mine === r.sha) { f.base[r.path] = r.sha; continue; }
    // changed in the folder since they last agreed, and in the project too: neither side is overwritten
    if (mine !== null && f.base[r.path] && mine !== f.base[r.path] && r.sha !== f.base[r.path]) { out.both.push(r.path); continue; }
    if (mine !== null && f.base[r.path] === r.sha) continue;   // only the folder changed it: that is for takeFromFolder
    const body = new Uint8Array(await (await req(fileUrl(projectId, r.path))).arrayBuffer());
    await fs.writeFile("/" + r.path, body);
    f.base[r.path] = r.sha;
    out.written.push(r.path);
  }
  await saveFolder(f);
  return out;
}

/** Files the folder changed (an edit outside, a branch switched) become the project's.  With `removals`, a file
 *  the folder no longer has leaves the project too (after a branch switch, never on a plain open). */
export async function takeFromFolder(projectId: string, removals = false): Promise<SyncReport> {
  const f = await need(projectId);
  const [remote, local] = await Promise.all([serverFiles(projectId), folderFiles(f.handle)]);
  const byPath = new Map(remote.map((r) => [r.path, r]));
  const out: SyncReport = { written: [], sent: [], removed: [], both: [] };
  for (const [path, file] of local) {
    const bytes = await bytesOf(file), mine = await blobSha(bytes), r = byPath.get(path);
    if (r && r.sha === mine) { f.base[path] = mine; continue; }
    if (r && f.base[path] && r.sha !== f.base[path] && mine !== f.base[path]) { out.both.push(path); continue; }
    if (r && f.base[path] === mine) continue;   // only the project changed it: that is for saveToFolder
    await req(fileUrl(projectId, path), { method: "PUT", headers: { "content-type": "application/octet-stream" }, body: bytes as unknown as BodyInit });
    f.base[path] = mine;
    out.sent.push(path);
  }
  if (removals) {
    for (const r of remote) {
      if (local.has(r.path) || !isProjectFile(r.path)) continue;
      await req(fileUrl(projectId, r.path), { method: "DELETE" });
      delete f.base[r.path];
      out.removed.push(r.path);
    }
  }
  await saveFolder(f);
  return out;
}

async function need(projectId: string): Promise<LocalFolder> {
  const f = await folderOf(projectId);
  if (!f) throw new Error("This project is not kept in a folder on this computer.");
  f.base ||= {};
  return f;
}

/** Right after a folder became a project: what both now hold is where they agree. */
export async function recordAgreement(projectId: string): Promise<void> {
  const f = await need(projectId);
  const [remote, local] = await Promise.all([serverFiles(projectId), folderFiles(f.handle)]);
  for (const r of remote) {
    const file = local.get(r.path);
    if (file && (await blobSha(await bytesOf(file))) === r.sha) f.base[r.path] = r.sha;
  }
  await saveFolder(f);
}

// ---------------------------------------------------------------- git
export const IGNORE = [
  "# KiCad-generated files and directories.", ".history/", "*-backups/", "_autosave-*", "fp-info-cache", "~*", "*.[lL][cC][kK]", "*-bak", "*.bak",
  "*.[kK][iI][cC][aA][dD]_[pP][rR][lL]", "*.mine", "*.mine.[0-9]", "*.mine.[0-9][0-9]", "*.theirs", "*.theirs.[0-9]", "*.theirs.[0-9][0-9]", "",
].join("\n");

export type FileState = "added" | "modified" | "deleted" | "untracked";
export interface Change { path: string; state: FileState }
export interface Commit { oid: string; message: string; author: string; when: number }
export interface Status {
  repo: boolean; branch: string | null; branches: string[]; remotes: string[];
  changes: Change[]; log: Commit[]; unborn: boolean;
}

const repo = (root: Dir) => ({ fs: folderFs(root), dir: "/" });

async function isRepo(root: Dir): Promise<boolean> {
  try { await root.getDirectoryHandle(".git"); return true; } catch { return false; }
}

/** `git init` in the folder, with the .gitignore the desktop app writes for a KiCad project. */
export async function initRepo(projectId: string): Promise<void> {
  const f = await need(projectId);
  if (await isRepo(f.handle)) return;
  await git.init({ ...repo(f.handle), defaultBranch: "main" });
  const fs = folderFs(f.handle).promises;
  try { await fs.stat("/.gitignore"); } catch { await fs.writeFile("/.gitignore", IGNORE); }
}

function stateOf(head: number, work: number, stage: number): FileState | null {
  if (head === 1 && work === 1 && stage === 1) return null;
  if (head === 0 && work === 2) return stage === 0 ? "untracked" : "added";
  if (work === 0) return head === 1 ? "deleted" : null;
  return "modified";
}

export async function status(projectId: string): Promise<Status> {
  const f = await need(projectId);
  if (!(await isRepo(f.handle))) return { repo: false, branch: null, branches: [], remotes: [], changes: [], log: [], unborn: true };
  const r = repo(f.handle);
  const [branch, branches, remotes, matrix] = await Promise.all([
    git.currentBranch({ ...r, fullname: false }).then((b) => b || null),
    git.listBranches(r),
    git.listRemotes(r).then((l) => l.map((x) => x.remote)),
    git.statusMatrix(r),
  ]);
  const changes: Change[] = [];
  for (const [path, head, work, stage] of matrix) {
    const s = stateOf(head, work, stage);
    if (s) changes.push({ path, state: s });
  }
  let log: Commit[] = [], unborn = false;
  try {
    log = (await git.log({ ...r, depth: 50 })).map((c) => ({ oid: c.oid, message: c.commit.message.trim(), author: c.commit.author.name, when: c.commit.author.timestamp * 1000 }));
  } catch { unborn = true; }
  return { repo: true, branch, branches, remotes, changes, log, unborn };
}

/** Stage exactly the files given (a removed file is staged as removed) and commit them. */
export async function commit(projectId: string, paths: string[], message: string, author: { name: string; email: string }): Promise<string> {
  const f = await need(projectId);
  const r = repo(f.handle);
  const matrix = new Map((await git.statusMatrix({ ...r, filepaths: paths })).map((row) => [row[0], row]));
  for (const p of paths) {
    const row = matrix.get(p);
    if (row && row[2] === 0) await git.remove({ ...r, filepath: p });
    else await git.add({ ...r, filepath: p });
  }
  return git.commit({ ...r, message, author });
}

export async function createBranch(projectId: string, name: string): Promise<void> {
  const f = await need(projectId);
  await git.branch({ ...repo(f.handle), ref: name, checkout: true });
}

/** Check out another branch; the folder's files then go to the project.  Refused over uncommitted changes. */
export async function switchBranch(projectId: string, name: string): Promise<SyncReport> {
  const f = await need(projectId);
  const r = repo(f.handle);
  const dirty = (await git.statusMatrix(r)).filter(([, h, w, s]) => h === 1 && !(w === 1 && s === 1));
  if (dirty.length) throw new Error(`Commit or undo the changes to ${dirty.length === 1 ? dirty[0][0] : dirty.length + " files"} before switching branches.`);
  await git.checkout({ ...r, ref: name });
  return takeFromFolder(projectId, true);
}

export const validBranchName = (name: string): boolean =>
  /^[A-Za-z0-9._/-]+$/.test(name) && !/(^[./-]|\/\/|\.\.|[./]$|\.lock$|@\{)/.test(name);

const api = { saveToFolder, takeFromFolder, recordAgreement, initRepo, status, commit, createBranch, switchBranch, validBranchName, folderFiles, blobSha };
export type LocalGitApi = typeof api;
(window as unknown as { JunctionLocalGit: LocalGitApi }).JunctionLocalGit = api;
