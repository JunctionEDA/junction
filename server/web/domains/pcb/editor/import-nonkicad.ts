// File > Import > Non-KiCad Board File... (PCB_EDIT_FRAME::OnFileHistory / ImportFile) and Non-KiCad Schematic...
// (SCH_EDIT_FRAME::importFile).  The desktop opens the file's own importer and makes a new KiCad board or schematic
// from it; online, the server runs the same importers (server/src/nonkicad_import.rs, `kicad-cli import`) and the
// result is a new online project, opened on the document asked for.  The open project is never overwritten.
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
export const BOARD_IMPORT_EXTS = ["pcb", "txt", "fab", "brd", "T3001", "mdd", "epro", "eprj", "zip", "epro2", "lay6", "lay", "dip", "cpa", "json",
  "PcbDoc", "CMPcbDoc", "CSPcbDoc", "SWPcbDoc", "asc"];
export const SCHEMATIC_IMPORT_EXTS = ["sch", "prj", "T3001", "epro2", "epro", "eprj", "zip", "dch", "csa", "json", "dsn", "asc", "SchDoc", "txt"];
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

async function run(kind: "board" | "schematic", files: File[]): Promise<void> {
  const form = new FormData();
  if (files.length === 1 && /\.zip$/i.test(files[0].name)) form.append("archive", files[0], files[0].name);
  else for (const f of files) form.append("file", f, f.name);
  toast(`Importing ${files.map((f) => f.name).join(", ")}…`, 60000);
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
  const notes = res.converted?.notes || [];
  toast(`Imported as the new project “${res.name}”${notes.length ? ` (${notes.length} importer message${notes.length === 1 ? "" : "s"})` : ""}`, 5000);
  navigate(`/p/${res.projectId}/edit` + (doc ? `?doc=${doc.docId}` : ""));
}
