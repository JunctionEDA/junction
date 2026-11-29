// pcbdialogs/append-board.ts — PCB_CONTROL::AppendBoardFromFile (File > Append Board...) and DdAppendBoard (a
// .kicad_pcb dropped on the board), both PCB_CONTROL::AppendBoard: the appended board's layers are synchronised into
// this one (the copper count grows when it has more, with the info-bar "Board changed from %d to %d copper layers,
// stackup updated."; every layer it enables is enabled here), then its items are placed as new items on the cursor by
// the top-left item (placeBoardItems( aAnchorAtOrigin = false ), the references kept), grouped under the file's name
// when the design block chooser's "Place as group" is on, and pushed as one "Append Board".  The page settings, the
// title block are left as they are, and the appended board's text-variable properties are merged into this board's
// (this board's value kept for a key both have).
import { E } from "../state";
import { toast } from "../util";
import { messageBox } from "./ui";
import { boardPlaceAsGroup } from "../design-blocks";

interface PcbToolsView { placeBoardText(ctx: unknown, text: string, opts: { label: string; group?: { name: string; libId: string } | null }): boolean; parseClipboard(text: string): unknown }
const pcbTools = (): PcbToolsView | null => ((window as unknown as { PcbTools?: PcbToolsView }).PcbTools) || null;
interface BoardSetupView { appendBoardLayers(ours: { layers: SNode | null; setup: SNode | null }, text: string): { change: KChange; from: number; to: number } | null; appendBoardProperties(ours: Record<string, string> | null | undefined, text: string): KChange | null }

/** The board file chooser (AskLoadBoardFileName with KICTL_KICAD_ONLY): a KiCad board, its name and text. */
function pickBoardFile(): Promise<{ name: string; text: string } | null> {
  return new Promise((resolve) => {
    const input = document.createElement("input"); input.type = "file"; input.accept = ".kicad_pcb"; input.style.display = "none";
    let settled = false;
    const done = (v: { name: string; text: string } | null): void => { if (settled) return; settled = true; input.remove(); resolve(v); };
    input.addEventListener("change", () => { const f = input.files && input.files[0]; if (!f) { done(null); return; } f.text().then((text) => done({ name: f.name, text }), () => done(null)); });
    input.addEventListener("cancel", () => done(null));
    document.body.append(input); input.click();
  });
}

/** PCB_CONTROL::AppendBoard over a board file's text.  False when nothing was loaded. */
export function appendBoard(ctx: ToolCtx, fileName: string, text: string): boolean {
  const doc = E.kdoc as KDoc | null, T = pcbTools();
  if (!doc || doc.type !== "pcb" || (doc as { fpEditor?: boolean }).fpEditor || !T) return false;
  if (E.viewOnly) { toast("View-only access"); return false; }
  // PCB_IO::LoadAndAppendBoard: an IO_ERROR is "Error loading board." with what went wrong
  if (!/\(\s*kicad_pcb\b/.test(text)) { messageBox("Error", `Error loading board.\n\n'${fileName}' is not a KiCad board file.`); return false; }
  if (!T.parseClipboard(text)) { messageBox("Error", `Error loading board.\n\n'${fileName}' holds no board items.`); return false; }
  const BS = (KiCadCanvas as unknown as { boardSetup?: BoardSetupView }).boardSetup;
  // the text variables: the appended board's properties join this board's, whose values win (BOARD::SetProperties is
  // not part of the commit either)
  const props = BS ? BS.appendBoardProperties((doc as { boardProperties?: Record<string, string> }).boardProperties, text) : null;
  if (props) ctx.commit([props], "Append Board", { noUndo: true });
  // Synchronize layers: the copper count and the enabled layers, before the items are placed on them
  const hdr = (doc as { boardSetup?: { layers: SNode | null; setup: SNode | null } }).boardSetup;
  const sync = BS ? BS.appendBoardLayers({ layers: hdr ? hdr.layers : null, setup: hdr ? hdr.setup : null }, text) : null;
  if (sync) {
    // BOARD::SetCopperLayerCount / SetEnabledLayers act on the board directly: not part of the commit's undo
    ctx.commit([sync.change], "Append Board", { noUndo: true });
    if (sync.to !== sync.from) toast(`Board changed from ${sync.from} to ${sync.to} copper layers, stackup updated.`, 6000);
  }
  if (E.tool !== "select") ctx.setTool("select");
  // place_as_group: the group takes the file's name (wxFileName::GetName) and no library link
  const group = boardPlaceAsGroup() ? { name: fileName.replace(/^.*[\\/]/, "").replace(/\.[^.]*$/, ""), libId: "" } : null;
  return T.placeBoardText(ctx, text, { label: "Append Board", group });
}

/** PCB_CONTROL::AppendBoardFromFile. */
export async function appendBoardFromFile(ctx: ToolCtx): Promise<void> {
  const doc = E.kdoc as KDoc | null; if (!doc || doc.type !== "pcb" || (doc as { fpEditor?: boolean }).fpEditor) return;
  if (E.viewOnly) { toast("View-only access"); return; }
  const f = await pickBoardFile(); if (!f) return;
  appendBoard(ctx, f.name, f.text);
}
