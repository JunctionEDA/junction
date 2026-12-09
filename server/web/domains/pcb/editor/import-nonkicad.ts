// File > Import > Non-KiCad Board File... (PCB_EDIT_FRAME::OnFileHistory / ImportFile) and Non-KiCad Schematic...
// (SCH_EDIT_FRAME::importFile).  The desktop opens the file's own importer and makes a new KiCad board or schematic
// from it; online, KiCad's importers run in this browser on the engine (engine/bridge.ts engineImport: the board
// importers on the board engine, the schematic ones on the schematic engine) and the KiCad files they write become a
// new online project; when the engine cannot run (several files, an archive, no engine) the server runs the same
// importers (server/src/nonkicad_import.rs, `kicad-cli import`).  The project is opened on the document asked for.
// The open project is never overwritten.
import { engineImport, engineImportProject } from "../engine/bridge";
import { navigate } from "./home";
import { messageBox } from "./pcbdialogs/ui";
import { toast } from "./util";

/**
 * The extensions of the importers that can read (IO_FILE_DESC m_CanRead) a board (AskLoadBoardFileName over
 * PCB_IO_MGR's plugins, KiCad's own left out: KICTL_NONKICAD_ONLY) or a schematic (SCH_IO_MGR's plugins'
 * GetSchematicFileDesc): Autotrax, Fabmaster, Easy-PC, Eagle, TARGET 3001!, Allegro, EasyEDA Std / Pro / Pro v3,
 * gEDA, Sprint Layout, DipTrace, CADSTAR, Altium (Designer, Circuit Maker, Circuit Studio, Solidworks), P-CAD and PADS;
 * ODB++ is write-only.
 */
export const BOARD_IMPORT_EXTS = ["pcb", "txt", "fab", "brd", "T3001", "mdd", "epro", "eprj", "eprj2", "zip", "epro2", "lay6", "lay", "dip", "cpa", "json",
  "PcbDoc", "CMPcbDoc", "CSPcbDoc", "SWPcbDoc", "asc"];
export const SCHEMATIC_IMPORT_EXTS = ["sch", "prj", "T3001", "epro2", "epro", "eprj", "eprj2", "zip", "dch", "csa", "json", "dsn", "asc", "SchDoc", "txt"];
export const importAccept = (kind: "board" | "schematic"): string => (kind === "board" ? BOARD_IMPORT_EXTS : SCHEMATIC_IMPORT_EXTS).map((e) => "." + e).join(",");

interface ImportResult { projectId: string; name: string; docs?: { docId?: string; path?: string; docType?: string }[]; converted?: { notes?: string[] } | null }

/** The file dialog lists every format the importers read (EasyEDA, Altium, Eagle, OrCAD / Allegro, CADSTAR, PADS, ...). */
export function importNonKicad(kind: "board" | "schematic"): void {
  const input = document.createElement("input");
  input.type = "file";
  input.multiple = true;
  input.accept = importAccept(kind);
  input.style.display = "none";
  document.body.appendChild(input);
  input.onchange = () => {
    const files = Array.from(input.files || []);
    input.remove();
    if (files.length) void run(kind, files);
  };
  input.click();
}

/** One file through KiCad's importer on the engine: the KiCad files it wrote, or null (no engine, or it failed). */
async function importOnEngine(kind: "board" | "schematic", file: File): Promise<{ files: File[]; notes: string[] } | null> {
  if (/\.zip$/i.test(file.name)) return null;
  const base = file.name.replace(/\.[^.]*$/, "") || "imported";
  const out = base + (kind === "board" ? ".kicad_pcb" : ".kicad_sch");
  const r = await engineImport(kind === "board" ? "pcb" : "sch", file.name, await file.arrayBuffer(), {}, out);
  if (!r || !r.answer.ok) return null;
  const made = r.files.filter((f) => /\.kicad_(pcb|sch|pro|prl|dru|sym|mod)$|fp-lib-table$|sym-lib-table$/.test(f.name));
  if (!made.some((f) => f.name.endsWith(kind === "board" ? ".kicad_pcb" : ".kicad_sch"))) return null;
  const notes = (r.answer.messages || []).filter((m) => m.severity !== "info").map((m) => m.text);
  return { files: made.map((f) => new File([f.data as BlobPart], f.name.replace(/^.*\//, ""))), notes };
}

/**
 * Several files (a board and its schematic, an Altium project with its documents, ...) made into one project the way
 * `kicad-cli import` makes it (common/jobs/project_import.cpp) on the two engines: the KiCad files it wrote, or null.
 */
async function importProjectOnEngine(files: File[]): Promise<{ files: File[]; notes: string[] } | null> {
  if (files.some((f) => /\.zip$/i.test(f.name))) return null;
  const inputs: Record<string, ArrayBuffer> = {};
  for (const f of files) inputs[f.name] = await f.arrayBuffer();
  const stem = (files.find((f) => /\.prjpcb$/i.test(f.name)) || files[0]).name.replace(/\.[^.]*$/, "") || "imported";
  const r = await engineImportProject(inputs, stem);
  if (!r || !r.answer.ok) return null;
  const made = r.files.filter((f) => /\.kicad_(pcb|sch|pro|prl|dru|sym|mod)$|fp-lib-table$|sym-lib-table$/.test(f.name));
  if (!made.some((f) => /\.kicad_(pcb|sch)$/.test(f.name))) return null;
  const notes = (r.answer.messages || []).filter((m) => m.severity !== "info").map((m) => m.text);
  // library folders keep their paths in the project (<stem>.pretty/<name>.kicad_mod)
  return { files: made.map((f) => Object.assign(new File([f.data as BlobPart], f.name.replace(/^.*\//, "")), { path: f.name })), notes };
}

async function run(kind: "board" | "schematic", files: File[]): Promise<void> {
  const form = new FormData();
  toast(`Importing ${files.map((f) => f.name).join(", ")}…`, 60000);
  let local: { files: File[]; notes: string[] } | null = null;
  try { local = files.length === 1 ? await importOnEngine(kind, files[0]) : await importProjectOnEngine(files); } catch (e) { console.warn("engine import:", e); local = null; }
  if (local) {
    form.append("name", files[0].name.replace(/\.[^.]*$/, ""));
    for (const f of local.files) form.append("file", f, (f as File & { path?: string }).path || f.name);
    if (files.length > 1) form.set("name", (files.find((f) => /\.prjpcb$/i.test(f.name)) || files[0]).name.replace(/\.[^.]*$/, ""));
  } else if (files.length === 1 && /\.zip$/i.test(files[0].name)) form.append("archive", files[0], files[0].name);
  else for (const f of files) form.append("file", f, f.name);
  let r: Response;
  try {
    r = await fetch("/api/projects", { method: "POST", body: form, credentials: "same-origin" });
  } catch {
    toast(""); messageBox("Error", "Can't reach the server. Check your connection."); return;
  }
  const text = await r.text();
  if (!r.ok) {
    let why = text;
    try { const j = JSON.parse(text) as { error?: string; message?: string }; why = j.error || j.message || text; } catch { /* plain text */ }
    toast("");
    // PCB_EDIT_FRAME::OpenProjectFiles / SCH_EDIT_FRAME::importFile: DisplayErrorMessage( msg, ioe.What() )
    messageBox("Error", `${kind === "board" ? `Error loading PCB '${files[0].name}'.` : `Error loading schematic '${files[0].name}'.`}\n\n${why}`);
    return;
  }
  const res = JSON.parse(text) as ImportResult;
  const want = kind === "board" ? "kicad_pcb" : "kicad_sch";
  const doc = (res.docs || []).filter((d) => d.docType === want && d.docId && d.path)
    .sort((a, b) => a.path!.split("/").length - b.path!.split("/").length || a.path!.length - b.path!.length)[0];
  const notes = local ? local.notes : res.converted?.notes || [];
  toast(`Imported as the new project “${res.name}”${notes.length ? ` (${notes.length} importer message${notes.length === 1 ? "" : "s"})` : ""}`, 5000);
  navigate(`/p/${res.projectId}/edit` + (doc ? `?doc=${doc.docId}` : ""));
}
