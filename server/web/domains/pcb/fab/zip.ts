// web/domains/pcb/fab/zip — a ZIP archive from in-memory files.  Entries are deflated with the browser's (or node's)
// CompressionStream when there is one and stored otherwise; fabricators' upload forms take either.
export interface ZipEntry { name: string; data: Uint8Array | string }

let CRC_TABLE: Uint32Array | null = null;
export function crc32(data: Uint8Array): number {
  if (!CRC_TABLE) { CRC_TABLE = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; CRC_TABLE[n] = c >>> 0; } }
  let c = 0xffffffff;
  for (let i = 0; i < data.length; i++) c = CRC_TABLE[(c ^ data[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

async function deflateRaw(data: Uint8Array): Promise<Uint8Array | null> {
  const CS = (globalThis as unknown as { CompressionStream?: new (format: string) => { readable: ReadableStream<Uint8Array>; writable: WritableStream<Uint8Array> } }).CompressionStream;
  if (!CS || data.length < 64) return null;
  try {
    const cs = new CS("deflate-raw");
    const writer = cs.writable.getWriter(); void writer.write(data); void writer.close();
    const chunks: Uint8Array[] = []; let total = 0;
    const reader = cs.readable.getReader();
    for (;;) { const { done, value } = await reader.read(); if (done) break; chunks.push(value); total += value.length; }
    const out = new Uint8Array(total); let o = 0; for (const c of chunks) { out.set(c, o); o += c.length; }
    return out.length < data.length ? out : null;
  } catch (e) { return null; }
}

function dosTime(d: Date): [number, number] {
  return [(d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1), (Math.max(0, d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate()];
}

/** Build the archive.  File names are stored as UTF-8 (general purpose flag bit 11). */
export async function zip(entries: ZipEntry[], when = new Date()): Promise<Uint8Array> {
  const enc = new TextEncoder(); const [time, date] = dosTime(when);
  const parts: Uint8Array[] = []; const central: Uint8Array[] = []; let offset = 0;
  for (const e of entries) {
    const raw = typeof e.data === "string" ? enc.encode(e.data) : e.data;
    const name = enc.encode(e.name); const crc = crc32(raw);
    const packed = await deflateRaw(raw); const body = packed || raw; const method = packed ? 8 : 0;
    const local = new Uint8Array(30 + name.length); const lv = new DataView(local.buffer);
    lv.setUint32(0, 0x04034b50, true); lv.setUint16(4, 20, true); lv.setUint16(6, 0x0800, true); lv.setUint16(8, method, true);
    lv.setUint16(10, time, true); lv.setUint16(12, date, true); lv.setUint32(14, crc, true); lv.setUint32(18, body.length, true); lv.setUint32(22, raw.length, true);
    lv.setUint16(26, name.length, true); lv.setUint16(28, 0, true); local.set(name, 30);
    const cen = new Uint8Array(46 + name.length); const cv = new DataView(cen.buffer);
    cv.setUint32(0, 0x02014b50, true); cv.setUint16(4, 20, true); cv.setUint16(6, 20, true); cv.setUint16(8, 0x0800, true); cv.setUint16(10, method, true);
    cv.setUint16(12, time, true); cv.setUint16(14, date, true); cv.setUint32(16, crc, true); cv.setUint32(20, body.length, true); cv.setUint32(24, raw.length, true);
    cv.setUint16(28, name.length, true); if (e.name.endsWith("/")) cv.setUint32(38, 0x10, true); /* wxZipOutputStream::PutNextDirEntry: FILE_ATTRIBUTE_DIRECTORY */ cv.setUint32(42, offset, true); cen.set(name, 46);
    parts.push(local, body); central.push(cen); offset += local.length + body.length;
  }
  const cenSize = central.reduce((n, c) => n + c.length, 0);
  const end = new Uint8Array(22); const ev = new DataView(end.buffer);
  ev.setUint32(0, 0x06054b50, true); ev.setUint16(8, entries.length, true); ev.setUint16(10, entries.length, true); ev.setUint32(12, cenSize, true); ev.setUint32(16, offset, true);
  const out = new Uint8Array(offset + cenSize + 22); let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  for (const c of central) { out.set(c, o); o += c.length; }
  out.set(end, o);
  return out;
}

/** The entries of common/gestfich.cpp WriteDirectoryArchive: the top directory first (when there is one), then every
 *  folder and file below it sorted by collectArchiveSources' key (the relative path, with "/" after a folder).
 *  Folders that only hold files are listed too, as wxDir walks them.  Folder names end in "/". */
export function archiveSources(topDir: string, dirs: string[], files: { path: string; data: Uint8Array | string }[]): ZipEntry[] {
  const pre = topDir ? topDir + "/" : "";
  const all = new Set<string>();
  const addDir = (d: string): void => { const parts = d.split("/").filter(Boolean); for (let i = 1; i <= parts.length; i++) all.add(parts.slice(0, i).join("/")); };
  for (const d of dirs) addDir(d);
  for (const f of files) addDir(f.path.split("/").slice(0, -1).join("/"));
  const src = [...all].map((d) => ({ key: pre + d + "/", e: { name: pre + d + "/", data: new Uint8Array(0) } as ZipEntry }))
    .concat(files.map((f) => ({ key: pre + f.path, e: { name: pre + f.path, data: f.data } })));
  // std::sort on wxString operator< : code point order
  src.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  return (topDir ? [{ name: pre, data: new Uint8Array(0) } as ZipEntry] : []).concat(src.map((s) => s.e));
}

/** A ustar archive of text files (and their folders), for the TGZ choice. */
export function tar(entries: { name: string; data: Uint8Array }[], when = new Date()): Uint8Array {
  const enc = new TextEncoder(); const blocks: Uint8Array[] = []; let total = 0;
  const oct = (n: number, len: number): string => n.toString(8).padStart(len - 1, "0") + "\0";
  for (const e of entries) {
    const hd = new Uint8Array(512);
    let name = e.name, prefix = "";
    if (name.length > 100) { let at = name.indexOf("/"); for (let i = at; i >= 0 && i < name.length - 1; i = name.indexOf("/", i + 1)) { if (name.length - i - 1 <= 100) { at = i; break; } } prefix = name.slice(0, at); name = name.slice(at + 1); }
    const put = (s: string, at: number): void => { hd.set(enc.encode(s), at); };
    put(name, 0); put(oct(e.name.endsWith("/") ? 0o755 : 0o644, 8), 100); put(oct(0, 8), 108); put(oct(0, 8), 116);
    put(oct(e.data.length, 12), 124); put(oct(Math.floor(when.getTime() / 1000), 12), 136); put("        ", 148);
    put(e.name.endsWith("/") ? "5" : "0", 156); put("ustar\0" + "00", 257); put(prefix, 345);
    let sum = 0; for (let i = 0; i < 512; i++) sum += hd[i];
    put(sum.toString(8).padStart(6, "0") + "\0 ", 148);
    const body = new Uint8Array(Math.ceil(e.data.length / 512) * 512); body.set(e.data);
    blocks.push(hd, body); total += 512 + body.length;
  }
  const out = new Uint8Array(total + 1024); let o = 0;
  for (const b of blocks) { out.set(b, o); o += b.length; }
  return out;
}

export async function gzip(data: Uint8Array): Promise<Uint8Array> {
  const cs = new CompressionStream("gzip");
  const writer = cs.writable.getWriter(); void writer.write(data as BufferSource); void writer.close();
  return new Uint8Array(await new Response(cs.readable).arrayBuffer());
}

/** The files of a ZIP archive (stored or deflated; folders left out), for reading packed libraries back.  Names are
 *  taken as UTF-8.  Throws when the bytes are not a ZIP archive. */
export async function unzip(data: Uint8Array): Promise<{ name: string; data: Uint8Array }[]> {
  const v = new DataView(data.buffer, data.byteOffset, data.byteLength);
  let end = data.length - 22;
  while (end >= 0 && v.getUint32(end, true) !== 0x06054b50) end--;
  if (end < 0) throw new Error("not a zip archive");
  const count = v.getUint16(end + 10, true); let p = v.getUint32(end + 16, true);
  const out: { name: string; data: Uint8Array }[] = []; const dec = new TextDecoder();
  for (let i = 0; i < count; i++) {
    if (p + 46 > data.length || v.getUint32(p, true) !== 0x02014b50) throw new Error("damaged zip archive");
    const method = v.getUint16(p + 10, true), size = v.getUint32(p + 20, true), nameLen = v.getUint16(p + 28, true);
    const extra = v.getUint16(p + 30, true), comment = v.getUint16(p + 32, true), local = v.getUint32(p + 42, true);
    const name = dec.decode(data.subarray(p + 46, p + 46 + nameLen));
    p += 46 + nameLen + extra + comment;
    if (name.endsWith("/")) continue;
    const start = local + 30 + v.getUint16(local + 26, true) + v.getUint16(local + 28, true);
    let body = data.subarray(start, start + size);
    if (method === 8) {
      const DS = (globalThis as { DecompressionStream?: new (f: string) => TransformStream<Uint8Array, Uint8Array> }).DecompressionStream;
      if (!DS) throw new Error("this browser cannot read deflated zip entries");
      body = new Uint8Array(await new Response(new Blob([body as BlobPart]).stream().pipeThrough(new DS("deflate-raw"))).arrayBuffer());
    } else if (method !== 0) throw new Error(`zip entry ${name} uses an unsupported compression method (${method})`);
    out.push({ name, data: body });
  }
  return out;
}
