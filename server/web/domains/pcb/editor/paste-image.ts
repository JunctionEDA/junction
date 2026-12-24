// editor/paste-image.ts — a picture pasted or dropped onto the editor becomes an image item, as in KiCad.
//
// Ctrl+V / Cmd+V runs the editors' Paste (the hotkey table), which reads the system clipboard and places a picture it
// finds with no text beside it (SCH_EDITOR_CONTROL::Paste, PCB's reference image).  Two more ways in reach it here:
// the browser's own paste (its Edit menu, a context menu Paste, a browser whose keyboard paste is not taken by the
// hotkey) delivers the picture with the event, and a picture file dropped on a schematic (SCH_EDIT_FRAME's
// ddAddImage: the Place Image tool with that bitmap; the board's own drop, index.ts, places a reference image).
// Both hand the bytes to the same Paste.
import { state } from "./appstore";
import { E } from "./state";
import { offerClipboardImage, pngBytes, runModuleAction } from "./tools";
import { toast } from "./util";
import { isSch } from "./view";

const IMAGE = /^image\/(png|jpeg|gif|webp|bmp)$/;

function editorReady(): boolean {
  return (state as { view?: string }).view === "editor" && !!E.kdoc && !E.viewOnly && document.documentElement.dataset.symedit !== "open";
}
function inTextField(t: EventTarget | null): boolean {
  const el = t as HTMLElement | null;
  return !!el && !!el.tagName && (el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.isContentEditable || !!el.closest?.(".kd-dialog, [role=dialog]"));
}
async function placeBlob(blob: Blob): Promise<void> {
  let bytes: Uint8Array;
  try { bytes = await pngBytes(blob); } catch (e) { toast("That picture could not be read", 3000); return; }
  if (!bytes.length) return;
  offerClipboardImage(bytes);
  if (!runModuleAction("paste")) toast("Paste is not available here", 3000);
}

export function installPasteImage(): void {
  if (typeof window === "undefined") return;
  window.addEventListener("paste", (ev) => {
    if (!editorReady() || inTextField(ev.target) || !ev.clipboardData) return;
    // text on it (a copied selection, KiCad's own format) is the hotkey Paste's: only a lone picture is ours
    if (ev.clipboardData.getData("text/plain") || ev.clipboardData.getData("application/kicad")) return;
    const file = Array.from(ev.clipboardData.items || []).find((i) => i.kind === "file" && IMAGE.test(i.type));
    const blob = file ? file.getAsFile() : null; if (!blob) return;
    ev.preventDefault();
    void placeBlob(blob);
  });
  const stage = (): HTMLElement | null => document.getElementById("stage") || document.querySelector(".stage");
  window.addEventListener("dragover", (ev) => {
    if (!editorReady() || !isSch() || !ev.dataTransfer || !Array.from(ev.dataTransfer.items || []).some((i) => i.kind === "file" && IMAGE.test(i.type))) return;
    const s = stage(); if (s && !s.contains(ev.target as Node)) return;
    ev.preventDefault(); ev.dataTransfer.dropEffect = "copy";
  });
  window.addEventListener("drop", (ev) => {
    if (!editorReady() || !isSch() || !ev.dataTransfer) return;
    const s = stage(); if (s && !s.contains(ev.target as Node)) return;
    const f = Array.from(ev.dataTransfer.files || []).find((x) => IMAGE.test(x.type)); if (!f) return;
    ev.preventDefault(); ev.stopPropagation();
    void placeBlob(f);
  });
}
