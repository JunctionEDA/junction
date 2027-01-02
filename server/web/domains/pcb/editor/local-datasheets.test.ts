// npm run test:local-datasheets. All links, responses and files in this test are synthetic.
import { cachedPdf, DatasheetQueue, datasheetValues, directPdf, pdfName } from "./local-datasheets";

function check(ok: unknown, message: string): void { if (!ok) throw new Error(message); }
const url = "https://vendor.example.org/a/Part_001.PDF";
const next = "https://vendor.example.org/b/Part_001.PDF";
const part = (u: string): SNode => ["symbol", ["property", "Datasheet", u]];
const pdf = new TextEncoder().encode("%PDF-1.7\n1 0 obj\n<<>>\nendobj\n%%EOF\n").buffer;

function folder() {
  const files = new Map<string, Blob>();
  let access = true;
  const root = {
    async queryPermission() { return access ? "granted" : "denied"; },
    async getDirectoryHandle(dir: string) {
      check(dir === "datasheets", "only the datasheets folder");
      return {
        async *values() {
          for (const blob of files.values()) yield { kind: "file", async getFile() { return blob; } };
        },
        async getFileHandle(name: string, options?: { create: boolean }) {
          if (!files.has(name)) {
            if (!options?.create) throw new DOMException("Missing", "NotFoundError");
            files.set(name, new Blob());
          }
          return {
            async getFile() { return files.get(name); },
            async createWritable() {
              let pending: Blob;
              return {
                async write(data: Blob) { pending = data; },
                async close() { files.set(name, pending); },
                async abort() {},
              };
            },
          };
        },
      };
    },
  } as unknown as FileSystemDirectoryHandle;
  return { root, files, revoke() { access = false; } };
}

async function run(): Promise<void> {
  // This suite also runs with Node's experimental browser globals disabled.
  if (!globalThis.navigator) Object.defineProperty(globalThis, "navigator", { value: {} });
  if (!navigator.locks) Object.defineProperty(navigator, "locks", { value: {
    request: (_name: string, _opts: unknown, fn: () => Promise<void>) => fn(),
  } });
  check(directPdf("  " + url + "#page=3  ") === url, "drop fragments");
  for (const bad of [
    "http://example.org/a.pdf", "https://localhost/a.pdf", "https://intranet/a.pdf", "https://x.local/a.pdf",
    "https://127.0.0.1/a.pdf", "https://0x7f000001/a.pdf", "https://[::1]/a.pdf", "file:///a.pdf",
    "https://user:key@example.org/a.pdf", "https://example.org:443/a.pdf", "https://example.org:8443/a.pdf", "https://example.org/a.pdf?x=y.pdf",
    "https://example.org/${SECRET}.pdf", "https://example.org/a.html", "~",
  ]) check(!directPdf(bad), "unsafe link " + bad);
  const name = await pdfName(url);
  check(name === "Part-001-1849d3aeda41914c.pdf" && name !== await pdfName(next), "desktop filename and URL distinction");
  const nodes: SNode[] = [part(url), part(url + "#page=8"), ["footprint", ["property", "datasheet", next]],
    ["lib_symbols", part("https://example.org/z.pdf")], ["symbol", ["property", "Value", "https://example.org/y.pdf"]]];
  check([...datasheetValues(nodes)].join() === [url, url + "#page=8", next].join(), "only placed parts");
  const f = folder();
  const calls: string[] = [];
  const download = async (u: string) => { calls.push(u); return pdf; };
  const q = new DatasheetQueue(f.root, download);
  await Promise.all([q.add(nodes), q.add(nodes)]);
  check(calls.join() === [url, next].join() && f.files.size === 2, "one download per document");
  const local = await cachedPdf(f.root, url);
  check(local?.type === "application/pdf" && local.size === pdf.byteLength, "offline open reads the saved PDF");
  f.files.set(name, new Blob(["private"]));
  await new DatasheetQueue(f.root, download).add(nodes);
  check(calls.length === 2 && await f.files.get(name)?.text() === "private" && !await cachedPdf(f.root, url), "no clobber or HTML open");
  const busy = folder();
  await new DatasheetQueue(busy.root, async () => { busy.files.set(name, new Blob()); return pdf; }).add([part(url)]);
  check(busy.files.get(name)?.size === 0, "preserve a file created while downloading");
  const blocked = folder();
  blocked.revoke();
  await new DatasheetQueue(blocked.root, download).add(nodes);
  check(calls.length === 2 && !blocked.files.size, "no request without folder permission");
  const revoked = folder();
  await new DatasheetQueue(revoked.root, async () => { revoked.revoke(); return pdf; }).add(nodes);
  check(!revoked.files.size, "permission lost during a transfer stops writes");
  for (const bytes of ["<html>%PDF-1.3%%EOF", "%PDF-1.7\ntruncated", "%PDF-1.7%%EOF<html>"]) {
    const invalid = folder();
    await new DatasheetQueue(invalid.root, async () => new TextEncoder().encode(bytes).buffer).add([part(url)]);
    check(!invalid.files.size, "invalid PDF rejected");
  }
  const off = folder();
  let requests = 0;
  const stopping = new DatasheetQueue(off.root, async () => { requests++; stopping.stop(); return pdf; });
  await stopping.add(nodes);
  check(requests === 1 && !off.files.size, "disabling cancels the current and pending downloads");
  const limited = folder();
  await new DatasheetQueue(limited.root, download).add(Array.from({ length: 514 }, (_, i) => part(`https://example.org/${i}.pdf`)));
  check(limited.files.size === 512, "a large BOM fits within the project limit of 512 files");
  const full = folder(), before = calls.length;
  full.files.set("manual.pdf", { size: 256 * 1024 * 1024 } as Blob);
  await new DatasheetQueue(full.root, download).add(nodes);
  await new DatasheetQueue(limited.root, download).add(nodes);
  check(before === calls.length, "reopening the project respects existing file and byte limits");
  console.log("Local datasheets passed");
}
void run();
