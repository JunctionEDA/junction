// Offline copies live beside the project. PDFs are outside localfolder/git.ts's project sync.
import { folderAccess } from "../../../platform/localfolder/folders";

/** Only literal public PDF links. Never expand project variables or send signed queries to the fetcher.
 *  The server checks DNS and pins a public address separately at every redirect. */
export function directPdf(value: string): string | null {
  if (value.length > 4096) return null;
  const url = value.trim().split("#", 1)[0];
  if (url.length > 2000 || !/^https:\/\/[a-z0-9.-]+\//i.test(url) || !/\.pdf$/i.test(url) || /[?@$\s\\{}\x00-\x1f\x7f]/.test(url)) return null;
  try {
    const host = new URL(url).hostname;
    if (host.length > 253 || host.startsWith(".") || host.includes("..") || !/\.[a-z]{2,}$/i.test(host) || /\.(localhost|local|internal|lan|home|arpa|onion|invalid|test)$/i.test(host)) return null;
    return url;
  } catch { return null; }
}

/** The desktop uses the same slug and first 8 bytes of the URL's SHA-256. */
export async function pdfName(url: string): Promise<string> {
  const stem = url.slice(url.lastIndexOf("/") + 1, -4).replace(/[^a-z0-9]+/gi, "-").replace(/^-|-$/g, "").slice(0, 64);
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(url)));
  const id = Array.from(hash.subarray(0, 8), b => b.toString(16).padStart(2, "0")).join("");
  return `${stem || "datasheet"}-${id}.pdf`;
}

/** Top-level instances only. A symbol in lib_symbols might never be placed. */
export function* datasheetValues(nodes: Iterable<SNode>): Generator<string> {
  for (const node of nodes) {
    if (node[0] !== "symbol" && node[0] !== "footprint" && node[0] !== "module") continue;
    for (const field of node) {
      if (!Array.isArray(field) || field[0] !== "property" || String(field[1]).toLowerCase() !== "datasheet" || typeof field[2] !== "string") continue;
      yield field[2];
    }
  }
}

const MAX_FILES = 512;
const MAX_BYTES = 40 * 1024 * 1024;
const MAX_TOTAL = 256 * 1024 * 1024;

async function validPdf(file: Blob): Promise<boolean> {
  return file.size <= MAX_BYTES && /^%PDF-[12]\.\d/.test(await file.slice(0, 8).text()) && (await file.slice(-1024).text()).trimEnd().endsWith("%%EOF");
}

async function findPdf(root: FileSystemDirectoryHandle, name: string): Promise<File | null> {
  try {
    const dir = await root.getDirectoryHandle("datasheets");
    return await (await dir.getFileHandle(name)).getFile();
  } catch (e) {
    if ((e as Error).name === "NotFoundError") return null;
    throw e;
  }
}

/** As on desktop, reopening the project must not reset the folder's limits. */
async function allowance(root: FileSystemDirectoryHandle): Promise<number> {
  let dir: FileSystemDirectoryHandle;
  try { dir = await root.getDirectoryHandle("datasheets"); }
  catch (e) {
    if ((e as Error).name === "NotFoundError") return MAX_BYTES;
    throw e;
  }
  let left = MAX_TOTAL, count = 0;
  const files = dir as FileSystemDirectoryHandle & { values(): AsyncIterable<FileSystemDirectoryHandle | FileSystemFileHandle> };
  for await (const entry of files.values()) {
    if (entry.kind !== "file") continue;
    left -= (await entry.getFile()).size;
    if (++count >= MAX_FILES || left <= 0) return 0;
  }
  return Math.min(left, MAX_BYTES);
}

export async function cachedPdf(root: FileSystemDirectoryHandle, url: string): Promise<Blob | null> {
  const file = await findPdf(root, await pdfName(url));
  return file && await validPdf(file) ? file.slice(0, file.size, "application/pdf") : null;
}

type Download = (url: string, signal: AbortSignal) => Promise<ArrayBuffer>;

/** One queue per open folder. Keep the editor usable if a vendor is offline or access goes away. */
export class DatasheetQueue {
  private seen = new Set<string>();
  private bytes = 0;
  private tail = Promise.resolve();
  private controller = new AbortController();

  constructor(private root: FileSystemDirectoryHandle, private download: Download) {}

  stop(): void { this.controller.abort(); }

  add(nodes: Iterable<SNode>): Promise<void> {
    return this.addValues(datasheetValues(nodes));
  }

  addValues(values: Iterable<string>): Promise<void> {
    const signal = this.controller.signal;
    for (const value of values) {
      if (signal.aborted || this.seen.size >= MAX_FILES) break;
      const url = directPdf(value);
      if (!url || this.seen.has(url)) continue;
      this.seen.add(url);
      this.tail = this.tail.then(async () => {
        if (signal.aborted || this.bytes >= MAX_TOTAL) return;
        const name = await pdfName(url);
        // Serialize the folder checks and writes across tabs, including the remaining budget.
        await navigator.locks.request("junction-datasheets:" + this.root.name, { signal }, async () => {
          if (!await folderAccess(this.root, false) || await findPdf(this.root, name)) return;
          const limit = await allowance(this.root);
          if (!limit) { this.stop(); return; }
          if (signal.aborted) return;
          const timeout = AbortSignal.any([signal, AbortSignal.timeout(45000)]);
          const pdf = new Blob([await this.download(url, timeout)], { type: "application/pdf" });
          this.bytes += pdf.size;
          if (pdf.size > limit || this.bytes > MAX_TOTAL || !await validPdf(pdf) || timeout.aborted || !await folderAccess(this.root, false)) return;
          // A user may have put their own file here during the download. Leave even an empty one alone.
          if (await findPdf(this.root, name) || signal.aborted) return;
          const dir = await this.root.getDirectoryHandle("datasheets", { create: true });
          if (signal.aborted) return;
          const handle = await dir.getFileHandle(name, { create: true });
          if ((await handle.getFile()).size !== 0 || signal.aborted) return;
          const options = { keepExistingData: false, mode: "exclusive" };
          const writer = await handle.createWritable(options);
          try {
            await writer.write(pdf);
            if (signal.aborted || (await handle.getFile()).size !== 0) await writer.abort();
            else await writer.close();
          } catch (e) { await writer.abort().catch(() => {}); throw e; }
        });
      }).catch(() => { /* Best effort. A fresh project open tries missing files again. */ });
    }
    return this.tail;
  }
}
