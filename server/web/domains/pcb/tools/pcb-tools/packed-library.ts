// pcb-tools/packed-library.ts — packed footprint libraries (ours; KiCad issue 6917, "single-file footprint
// libraries"): a whole .pretty folder as one file to send, attach or keep, and back.  The packed file is a plain ZIP
// archive of the folder (<Lib>.pretty/<name>.kicad_mod, every footprint as KiCad writes it), named <Lib>.pretty.zip,
// so the desktop app needs nothing new: unzipping it gives the .pretty folder KiCad reads.  Importing one makes each
// footprint a document of the project and adds the library to the project's fp-lib-table.  Pure.
import { unzip, zip } from "../../fab/zip";

/** The file extension of a packed library. */
export const PACKED_EXT = ".pretty.zip";
export interface PackedFootprint { name: string; text: string }
export interface UnpackedFile { /** <Lib>.pretty/<name>.kicad_mod */ path: string; lib: string; name: string; text: string }
export interface UnpackResult { files: UnpackedFile[]; libraries: string[]; skipped: { name: string; why: string }[] }

const FP_RE = /^\s*\((footprint|module)\b/;
/** Characters a library nickname or footprint name cannot hold (LIB_ID::ValidateLibraryName / FOOTPRINT name check). */
const BAD = /[\\/:"*?<>|\t\n\r]/g;
export const cleanName = (s: string): string => s.replace(BAD, "_").trim();

/** The packed file's name for library `lib`. */
export const packedFileName = (lib: string): string => cleanName(lib) + PACKED_EXT;

/** The library a packed file's name stands for: "Foo.pretty.zip", "Foo.zip" and "Foo.pretty" all give "Foo". */
export function libraryFromFileName(fileName: string): string {
  const base = fileName.split(/[\\/]/).pop() || "";
  return cleanName(base.replace(/\.zip$/i, "").replace(/\.pretty$/i, "")) || "Imported";
}

/** The archive's entries, in name order (StrNumCmp-like: case-insensitive, then as written), under <lib>.pretty/. */
export function packEntries(lib: string, footprints: PackedFootprint[]): { name: string; data: string }[] {
  const dir = cleanName(lib) + ".pretty/";
  const seen = new Set<string>(); const out: { name: string; data: string }[] = [];
  const sorted = footprints.slice().sort((a, b) => a.name.toLowerCase().localeCompare(b.name.toLowerCase()) || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  for (const f of sorted) {
    const name = cleanName(f.name); if (!name || seen.has(name.toLowerCase()) || !FP_RE.test(f.text)) continue;
    seen.add(name.toLowerCase()); out.push({ name: dir + name + ".kicad_mod", data: f.text.endsWith("\n") ? f.text : f.text + "\n" });
  }
  return out;
}

/** A library's footprints as one packed file (a ZIP of its .pretty folder). */
export async function packLibrary(lib: string, footprints: PackedFootprint[]): Promise<{ bytes: Uint8Array; fileName: string; count: number }> {
  const entries = packEntries(lib, footprints);
  const head = { name: cleanName(lib) + ".pretty/", data: new Uint8Array(0) };
  return { bytes: await zip([head, ...entries]), fileName: packedFileName(lib), count: entries.length };
}

/**
 * The footprints of a packed file.  Each `<anything>/<Lib>.pretty/<name>.kicad_mod` belongs to library Lib (one
 * archive may hold several libraries); a .kicad_mod outside any .pretty folder belongs to `fallbackLib` (the file's
 * own name, libraryFromFileName).  `rename` replaces the library name when the archive holds one library.  Anything
 * that is not a footprint is skipped with the reason.
 */
export function unpackEntries(entries: { name: string; data: Uint8Array | string }[], fallbackLib: string, rename?: string): UnpackResult {
  const dec = new TextDecoder(); const files: UnpackedFile[] = []; const skipped: { name: string; why: string }[] = [];
  const taken = new Set<string>();
  for (const e of entries) {
    const name = e.name.replace(/\\/g, "/");
    if (name.endsWith("/") || /(^|\/)(__MACOSX|\.)/.test(name)) continue;
    if (!/\.kicad_mod$/i.test(name)) { if (!/fp-lib-table$/i.test(name)) skipped.push({ name, why: "not a .kicad_mod file" }); continue; }
    const parts = name.split("/"); const file = parts.pop() as string; const dir = parts.pop() || "";
    const lib = /\.pretty$/i.test(dir) ? cleanName(dir.replace(/\.pretty$/i, "")) : cleanName(fallbackLib);
    const fp = cleanName(file.replace(/\.kicad_mod$/i, ""));
    const text = typeof e.data === "string" ? e.data : dec.decode(e.data);
    if (!FP_RE.test(text)) { skipped.push({ name, why: "not a KiCad footprint" }); continue; }
    const key = (lib + "/" + fp).toLowerCase(); if (taken.has(key)) { skipped.push({ name, why: "a footprint of that name is in the archive twice" }); continue; }
    taken.add(key); files.push({ path: `${lib}.pretty/${fp}.kicad_mod`, lib, name: fp, text });
  }
  let libraries = [...new Set(files.map((f) => f.lib))];
  const nick = rename ? cleanName(rename) : "";
  if (nick && libraries.length === 1 && nick !== libraries[0]) {
    for (const f of files) { f.lib = nick; f.path = `${nick}.pretty/${f.name}.kicad_mod`; }
    libraries = [nick];
  }
  return { files, libraries, skipped };
}

/** A packed file's bytes to its footprints (unpackEntries over the archive). */
export async function unpackLibrary(bytes: Uint8Array, fileName: string, rename?: string): Promise<UnpackResult> {
  let entries: { name: string; data: Uint8Array }[];
  try { entries = await unzip(bytes); } catch (e) { throw new Error(`${fileName} is not a packed footprint library (${(e as Error).message})`); }
  return unpackEntries(entries, libraryFromFileName(fileName), rename);
}

export const packedLibraryApi = { PACKED_EXT, packedFileName, libraryFromFileName, packEntries, packLibrary, unpackEntries, unpackLibrary, cleanName };
