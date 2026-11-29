// import-sheet-logic.ts — the hierarchy Place > Import Sheet... reads from schematics on this computer, as
// SCH_EDIT_FRAME::LoadSheetFromFile (sheet.cpp) has SCH_IO_KICAD_SEXPR::LoadSchematicFile read it
// (sch_io_kicad_sexpr.cpp loadHierarchy): the chosen file is the root, each (sheet …) of a loaded file names its
// Sheetfile relative to that file's directory, a file already loaded is shared (its screen is reused), a sheet that
// names one of its own ancestors is not loaded, and a file that cannot be read leaves an empty sheet and an error.
//
// KiCad reads those files where they are and the imported sheets keep pointing at them.  A browser page can only reach
// files the person hands it, and the project's sheets are the project's documents, so the files below the root are
// chosen with it (the file dialog takes several) and copied into the project at the same place relative to the sheet
// they are imported into as they had relative to the root (import-sheet.ts).
import { kid, kids, parseAll, str } from "../canvas/sexpr";

export interface LocalSchematic { name: string; text: string }
export interface LoadedSheetFile { file: string; text: string }
export interface LoadedHierarchy {
  root: LocalSchematic;
  /** the root's own (uuid): the loaded root sheet takes it (SCH_IO_KICAD_SEXPR_PARSER::ParseSchematic, SyncUuidToScreen) */
  rootUuid: string;
  /** the files below the root, by their path relative to the root's directory, each once */
  subs: LoadedSheetFile[];
  /** SCH_IO::GetError: one message per sheet that could not be loaded */
  errors: string[];
}

const norm = (p: string): string => {
  const out: string[] = [];
  for (const s of p.replace(/\\/g, "/").split("/")) { if (!s || s === ".") continue; if (s === "..") { if (out.length && out[out.length - 1] !== "..") out.pop(); else out.push(".."); } else out.push(s); }
  return out.join("/");
};
const dirOf = (p: string): string => { const i = p.lastIndexOf("/"); return i < 0 ? "" : p.slice(0, i); };
const join = (dir: string, f: string): string => norm(dir ? dir + "/" + f : f);
/** A selected file's path: the folder-relative path the browser gives (webkitRelativePath), else its name. */
const pathOf = (f: LocalSchematic): string => norm(f.name);

/** The Sheetfile of every (sheet …) of a schematic's text, in file order. */
export function sheetFilesOf(text: string): string[] {
  const out: string[] = [];
  let tree: SNode | undefined;
  try { tree = parseAll(text).find((t) => t[0] === "kicad_sch"); } catch (e) { return out; }
  if (!tree) return out;
  for (const s of kids(tree, "sheet")) {
    const p = kids(s, "property").find((q) => /^Sheet ?file$/i.test(str(q[1])));
    if (p && str(p[2])) out.push(str(p[2]));
  }
  return out;
}
function uuidOfText(text: string): string {
  try { const tree = parseAll(text).find((t) => t[0] === "kicad_sch"); const u = tree ? kid(tree, "uuid") : null; return u ? str(u[1]) : ""; } catch (e) { return ""; }
}

/**
 * The root among the chosen files: the one no other chosen file names as a sheet (the person picks the top file and
 * the files under it together); the first chosen one when every file is named by another.
 */
export function importRoot(files: LocalSchematic[]): LocalSchematic | null {
  if (!files.length) return null;
  const named = new Set<string>();
  for (const f of files) for (const s of sheetFilesOf(f.text)) named.add(join(dirOf(pathOf(f)), s));
  return files.find((f) => !named.has(pathOf(f))) || files[0];
}

/** loadHierarchy over the chosen files, from the root down. */
export function loadImportHierarchy(files: LocalSchematic[]): LoadedHierarchy | null {
  const root = importRoot(files); if (!root) return null;
  const byPath = new Map<string, LocalSchematic>(); for (const f of files) if (!byPath.has(pathOf(f))) byPath.set(pathOf(f), f);
  const rootPath = pathOf(root), rootDir = dirOf(rootPath);
  const subs: LoadedSheetFile[] = [], errors: string[] = [], loaded = new Set<string>([rootPath]), missing = new Set<string>();
  const rel = (p: string): string => {
    // the path below the root's directory (a file above it keeps its ../ steps)
    const a = rootDir ? rootDir.split("/") : [], b = p.split("/");
    let i = 0; while (i < a.length && i < b.length - 1 && a[i] === b[i]) i++;
    return [...a.slice(i).map(() => ".."), ...b.slice(i)].join("/");
  };
  const walk = (path: string, text: string, ancestors: string[]): void => {
    for (const s of sheetFilesOf(text)) {
      const p = join(dirOf(path), s);
      // loadHierarchy: m_currentSheetPath.TestForRecursion
      if (ancestors.includes(p)) { errors.push(`Could not load sheet '${p}' because it already appears as a direct ancestor in the schematic hierarchy.`); continue; }
      if (loaded.has(p)) continue;                                  // m_rootSheet->SearchHierarchy: the screen is shared
      const f = byPath.get(p);
      if (!f) { if (!missing.has(p)) { missing.add(p); errors.push(`Unable to open ${p} for reading.`); } continue; }   // FILE_LINE_READER
      loaded.add(p); subs.push({ file: rel(p), text: f.text });
      walk(p, f.text, ancestors.concat(p));
    }
  };
  walk(rootPath, root.text, [rootPath]);
  return { root, rootUuid: uuidOfText(root.text), subs, errors };
}

/** LoadSheetFromFile's question when loadHierarchy queued errors. */
export const PARTIAL_LOAD_MSG = "The entire schematic could not be loaded.  Errors occurred attempting to load hierarchical sheet schematics.";
