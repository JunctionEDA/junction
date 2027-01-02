// Watch the same remembered folder as Version Control, even when its panel is closed.
import { folderAccess, folderOf, foldersSupported } from "../../../platform/localfolder/folders";
import type { AppState, DocEntry } from "../../../shared/store";
import { prefs } from "../dialogs/prefs";
import { store } from "./appstore";
import { fetchDatasheetPdf } from "./datasheet";
import { cachedPdf, DatasheetQueue, datasheetValues, directPdf } from "./local-datasheets";
import { E } from "./state";

let root: FileSystemDirectoryHandle | null = null;

/** Parse unopened designs off the UI thread. Only the placed parts' Datasheet fields come back. */
function scanWorker(values: typeof datasheetValues): void {
  self.onmessage = async ({ data }: MessageEvent<{ folder: FileSystemDirectoryHandle; paths: string[] }>) => {
    for (const filename of data.paths) {
      const path = filename.split("/");
      if (path.some(p => !p || p.startsWith(".") || p.includes("\\"))) continue;
      try {
        let dir = data.folder;
        for (const name of path.slice(0, -1)) dir = await dir.getDirectoryHandle(name);
        const file = await (await dir.getFileHandle(path[path.length - 1])).getFile();
        if (file.size > 16 * 1024 * 1024) continue; // Large documents are covered when opened.
        const text = await file.text();
        if (!/datasheet/i.test(text)) continue;
        const tree = KiCadCanvas.parse(text);
        if (tree) self.postMessage([...values(tree.filter((n): n is SNode => Array.isArray(n)))]);
      } catch { /* File moved, access revoked, or not a KiCad document. */ }
    }
    self.close();
  };
}

/** The other sheets and boards already live on disk. Never join a session or fetch a project for this. */
function scanFolder(folder: FileSystemDirectoryHandle, docs: DocEntry[], queue: DatasheetQueue): Worker | null {
  const active = store.get().document.docId;
  const paths = docs.filter(d => d.docId !== active && /\.kicad_(sch|pcb)$/i.test(d.path)).map(d => d.path);
  if (!paths.length) return null;
  const canvas = new URL("/static/kicad-canvas.js", location.href);
  canvas.search = document.querySelector<HTMLScriptElement>('script[src*="/static/kicad-canvas.js"]')?.src.split("?")[1] || "";
  const source = `importScripts(${JSON.stringify(canvas.href)});(${scanWorker.toString()})(${datasheetValues.toString()});`;
  const url = URL.createObjectURL(new Blob([source], { type: "text/javascript" }));
  try {
    const worker = new Worker(url, { name: "junction-datasheets" });
    worker.onerror = e => { e.preventDefault(); worker.terminate(); };
    worker.onmessage = (e: MessageEvent<string[]>) => { void queue.addValues(e.data); };
    worker.postMessage({ folder, paths });
    return worker;
  } finally { URL.revokeObjectURL(url); }
}

export function installLocalDatasheets(): void {
  if (!foldersSupported()) return;
  let queue: DatasheetQueue | null = null, scanner: Worker | null = null;
  let projectId: string | null = null, version = -1, generation = 0;
  let timer = 0, enabled = prefs().common.downloadDatasheets;
  function changed(s: AppState): void {
    const p = s.view === "editor" && !s.viewOnly && !s.versions.view ? s.project : null;
    if ((p?.projectId ?? null) !== projectId) {
      projectId = p?.projectId ?? null;
      reset();
    }
    if (!queue || version === s.document.version) return;
    version = s.document.version;
    clearTimeout(timer);
    timer = window.setTimeout(() => {
      const doc: KDoc | null = E.kdoc;
      if (doc && !doc.fpEditor && !E.history) void queue?.add(Array.from(doc.items.values(), item => item.node));
    }, 750);
  }
  function reset(): void {
    clearTimeout(timer);
    const current = ++generation;
    scanner?.terminate(); scanner = null;
    queue?.stop(); queue = null; root = null; version = -1;
    if (!projectId) return;
    void folderOf(projectId).then(async folder => {
      if (!folder || !await folderAccess(folder.handle, false) || current !== generation) return;
      root = folder.handle;
      const s = store.get(), p = s.project;
      if (!p || !enabled || !navigator.onLine) return;
      queue = new DatasheetQueue(root, fetchDatasheetPdf);
      changed(s);
      scanner = scanFolder(root, p.allDocs || p.docs, queue);
    }).catch(() => { /* On a denied folder, wait for Allow Access in Version Control. */ });
  }
  function preference(on: boolean): void {
    if (on !== enabled) { enabled = on; reset(); }
  }
  window.addEventListener("kc:prefs", () => preference(prefs().common.downloadDatasheets));
  window.addEventListener("storage", e => {
    if (e.key !== "kui.prefs") return;
    try {
      const on = JSON.parse(e.newValue || "null")?.common?.downloadDatasheets !== false;
      // This tab also writes the cached preferences when the grid changes.
      prefs().common.downloadDatasheets = on;
      preference(on);
    } catch { /* incomplete preferences */ }
  });
  window.addEventListener("kc:folder-access", reset);
  window.addEventListener("online", reset);
  store.subscribe(changed); changed(store.get());
}

/** Reserve the new tab during the click. Prefer the saved copy even offline and fall back to the original link. */
export function openLocalDatasheet(value: string): boolean {
  const url = directPdf(value);
  if (!root || !url) return false;
  const tab = window.open("about:blank", "_blank");
  if (!tab) return false;
  tab.opener = null;
  void cachedPdf(root, url).catch(() => null).then(pdf => {
    if (tab.closed) return;
    if (pdf) {
      const blob = URL.createObjectURL(pdf);
      tab.location.replace(blob + value.trim().slice(url.length));
      window.setTimeout(() => URL.revokeObjectURL(blob), 60000);
    } else {
      const link = tab.document.createElement("a");
      link.href = value;
      link.rel = "noreferrer";
      link.click();
    }
  });
  return true;
}
