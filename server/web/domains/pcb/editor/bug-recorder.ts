// Help > Record Screen for Bug Report (COMMON_CONTROL::RecordBugReport on the desktop, common/tool/bug_recorder.cpp):
// the person shares this tab, shows the problem, and chooses the item again; the recording is saved as a video and a
// new issue opens with the version text and a note to drop the video in (a page cannot hand GitHub a file itself).
import { setToggle } from "./appstore";
import { toast } from "./util";

const MAX_SECONDS = 180;
let rec: MediaRecorder | null = null, stream: MediaStream | null = null, chunks: Blob[] = [], stopTimer = 0;
type Rec = MediaRecorder & { __name?: string; __reported?: boolean };

export const isRecordingBug = (): boolean => !!rec;

function pickType(): string {
  for (const t of ["video/webm;codecs=vp9", "video/webm;codecs=vp8", "video/webm", "video/mp4"]) if (typeof MediaRecorder !== "undefined" && MediaRecorder.isTypeSupported(t)) return t;
  return "";
}

function fileName(type: string): string {
  const d = new Date(), p = (n: number) => String(n).padStart(2, "0");
  return `junction-bug-${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}.${type.startsWith("video/mp4") ? "mp4" : "webm"}`;
}

function cleanUp(): void {
  if (stopTimer) { clearTimeout(stopTimer); stopTimer = 0; }
  if (stream) for (const t of stream.getTracks()) t.stop();
  rec = null; stream = null; setToggle("recordBugReport", false);
}

/**
 * Starts recording, or stops it.  Stopping from the menu runs `report(name)` within the person's click (so the new
 * issue tab is not blocked as a pop-up) and saves the video under `name` in Downloads a moment later.
 */
export async function toggleBugRecording(report: (name: string) => void): Promise<void> {
  if (rec) {
    const r = rec as Rec;
    // the click that stops is the gesture the issue tab needs: open it now, the file follows a moment later
    r.__name = fileName(r.mimeType || pickType()); r.__reported = true; report(r.__name);
    if (r.state !== "inactive") r.stop();
    return;
  }
  const md = navigator.mediaDevices as MediaDevices & { getDisplayMedia?: (o: unknown) => Promise<MediaStream> };
  if (!md || typeof md.getDisplayMedia !== "function" || typeof MediaRecorder === "undefined") { toast("This browser cannot record the screen; use Help > Report Bug and attach a screenshot"); return; }
  try {
    // the current tab first (preferCurrentTab, Chrome); every browser still lets the person pick a window or screen
    stream = await md.getDisplayMedia({ video: { frameRate: 15 }, audio: false, preferCurrentTab: true, selfBrowserSurface: "include" });
  } catch { toast("Screen recording was not started"); stream = null; return; }
  const type = pickType();
  try { rec = type ? new MediaRecorder(stream, { mimeType: type }) : new MediaRecorder(stream); }
  catch { toast("This browser cannot record the screen"); cleanUp(); return; }
  chunks = [];
  const r = rec as Rec;
  r.ondataavailable = (ev: BlobEvent) => { if (ev.data && ev.data.size) chunks.push(ev.data); };
  r.onstop = () => {
    const name = r.__name || fileName(r.mimeType || type);
    const blob = new Blob(chunks, { type: r.mimeType || type || "video/webm" }); chunks = [];
    cleanUp();
    if (!blob.size) { toast("Nothing was recorded"); return; }
    const url = URL.createObjectURL(blob), a = document.createElement("a");
    a.href = url; a.download = name; document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60000);
    // stopped from the browser's own "Stop sharing" button: no click of ours to open the issue from
    if (!r.__reported) toast(`Recording saved as ${name}. Choose Help > Report Bug and drag it into the issue.`);
  };
  // the browser's "Stop sharing" ends the track: save what was recorded
  for (const t of stream.getVideoTracks()) t.addEventListener("ended", () => { if (rec === r && r.state !== "inactive") r.stop(); });
  r.start(1000);
  stopTimer = window.setTimeout(() => { if (rec === r && r.state !== "inactive") { toast(`Recording stopped after ${MAX_SECONDS / 60} minutes`); r.stop(); } }, MAX_SECONDS * 1000);
  setToggle("recordBugReport", true);
  toast("Recording for a bug report. Choose Help > Record Screen for Bug Report again to stop.");
}
