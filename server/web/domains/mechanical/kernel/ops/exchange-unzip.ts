// exchange-unzip.ts — a small ZIP reader for the container formats (3MF), the other half of exchange-zip.ts.
// Entries are read from the central directory; a deflated entry is inflated with the platform's
// DecompressionStream (browsers, workers, node ≥ 18).  Pure.
//
// A package is not trusted: what it may inflate to is capped (`maxBytes`), so a small file that claims to hold
// gigabytes is refused instead of filling the worker's memory.

export interface UnzippedEntry { name: string; data: Uint8Array }

async function inflateRaw(data: Uint8Array, limit: number): Promise<Uint8Array> {
  const DS = (globalThis as { DecompressionStream?: new (f: string) => TransformStream<Uint8Array, Uint8Array> }).DecompressionStream;
  if (!DS) throw new Error("This browser cannot open compressed packages (no DecompressionStream).");
  const reader = new Blob([data as BlobPart]).stream().pipeThrough(new DS("deflate-raw")).getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > limit) { try { await reader.cancel(); } catch (e) { /* closed */ } throw new Error("The package unpacks to more than Junction reads."); }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let at = 0;
  for (const c of chunks) { out.set(c, at); at += c.length; }
  return out;
}

/**
 * The entries of a ZIP archive whose names `want` accepts (every entry when it is not given), in the order
 * the archive lists them.  Throws an Error a person can read when the file is not a ZIP archive.
 */
export async function unzip(data: Uint8Array, want?: (name: string) => boolean, maxBytes = 512 * 1024 * 1024): Promise<UnzippedEntry[]> {
  const v = new DataView(data.buffer, data.byteOffset, data.byteLength);
  // the end of central directory record: the last 22 bytes, or earlier when the archive has a comment
  let eocd = -1;
  for (let i = data.length - 22, stop = Math.max(0, data.length - 22 - 65535); i >= stop; i--) if (v.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
  if (eocd < 0) throw new Error("This is not a ZIP package (it may be damaged, or another format).");
  let count = v.getUint16(eocd + 10, true), at = v.getUint32(eocd + 16, true);
  // ZIP64: the real numbers are in the record the locator before the EOCD points at
  if ((count === 0xffff || at === 0xffffffff) && eocd >= 20 && v.getUint32(eocd - 20, true) === 0x07064b50) {
    const z = Number(v.getBigUint64(eocd - 20 + 8, true));
    if (z + 56 <= data.length && v.getUint32(z, true) === 0x06064b50) { count = Number(v.getBigUint64(z + 32, true)); at = Number(v.getBigUint64(z + 48, true)); }
  }
  const dec = new TextDecoder();
  const out: UnzippedEntry[] = [];
  let budget = maxBytes;
  for (let n = 0; n < count; n++) {
    if (at + 46 > data.length || v.getUint32(at, true) !== 0x02014b50) throw new Error("The ZIP package's directory is damaged.");
    const method = v.getUint16(at + 10, true);
    let packed = v.getUint32(at + 20, true), size = v.getUint32(at + 24, true), local = v.getUint32(at + 42, true);
    const nameLen = v.getUint16(at + 28, true), extraLen = v.getUint16(at + 30, true), commentLen = v.getUint16(at + 32, true);
    const name = dec.decode(data.subarray(at + 46, at + 46 + nameLen));
    // ZIP64 sizes and offset, in the order: size, packed size, offset (each only when its 32-bit field is all ones)
    for (let e = at + 46 + nameLen, end = e + extraLen; e + 4 <= end;) {
      const id = v.getUint16(e, true), len = v.getUint16(e + 2, true);
      if (id === 1) {
        let p = e + 4;
        if (size === 0xffffffff) { size = Number(v.getBigUint64(p, true)); p += 8; }
        if (packed === 0xffffffff) { packed = Number(v.getBigUint64(p, true)); p += 8; }
        if (local === 0xffffffff) local = Number(v.getBigUint64(p, true));
      }
      e += 4 + len;
    }
    at += 46 + nameLen + extraLen + commentLen;
    if (name.endsWith("/") || (want && !want(name))) continue;
    if (local + 30 > data.length || v.getUint32(local, true) !== 0x04034b50) throw new Error("The ZIP package is damaged.");
    const start = local + 30 + v.getUint16(local + 26, true) + v.getUint16(local + 28, true);
    if (start + packed > data.length) throw new Error("The ZIP package is cut short.");
    const raw = data.subarray(start, start + packed);
    let bytes: Uint8Array;
    if (method === 0) { if (raw.length > budget) throw new Error("The package unpacks to more than Junction reads."); bytes = raw.slice(); }
    else if (method === 8) bytes = await inflateRaw(raw, budget);
    else throw new Error(`“${name}” in the package is compressed in a way Junction does not read (method ${method}).`);
    budget -= bytes.length;
    out.push({ name, data: bytes });
  }
  return out;
}
