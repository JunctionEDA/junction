// The desktop page has no network access. The native editor owns the project, credentials and file dialogs.
import { openParts } from "./ui";
import type { BomLine } from "./bom";
import { setPartsTransport } from "./transport";

interface EditorInfo {
  tab: "bom" | "libraries"; projectId: string; projectName: string; isSch: boolean; what: string;
  signedIn: boolean; lines: BomLine[];
}
export interface DesktopParts extends EditorInfo {
  call: typeof call;
  toast: typeof toast;
}
type Handler = { postMessage(message: string): void };
const host = window as unknown as {
  junction?: Handler; webkit?: { messageHandlers?: { junction?: Handler } };
  chrome?: { webview?: Handler & { addEventListener(type: "message", listener: (e: MessageEvent) => void): void } };
  junctionReply(id: number, answer: unknown, error?: string): void;
};
let sequence = 0;
const pending = new Map<number, (answer: unknown, error?: string) => void>();
host.junctionReply = (id, answer, error) => pending.get(id)?.(answer, error);
// WebView2 delivers native replies directly as JSON, without evaluating a script.
host.chrome?.webview?.addEventListener("message", ({ data }) => {
  if (Array.isArray(data) && data.length === 3) host.junctionReply(data[0], data[1], data[2]);
});

function call<T = void>(op: string, args: Record<string, unknown> = {}, signal?: AbortSignal | null): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const handler = host.junction || host.webkit?.messageHandlers?.junction || host.chrome?.webview;
    if (!handler) { reject(new Error("The editor could not connect to Vendor Parts.")); return; }
    const id = ++sequence;
    const abort = () => { pending.delete(id); reject(new DOMException("Cancelled", "AbortError")); };
    if (signal?.aborted) { abort(); return; }
    signal?.addEventListener("abort", abort, { once: true });
    pending.set(id, (answer, error) => {
      signal?.removeEventListener("abort", abort);
      pending.delete(id);
      if (error) reject(new Error(error)); else resolve(answer as T);
    });
    try { handler.postMessage(JSON.stringify({ id, op, ...args })); }
    catch (e) { host.junctionReply(id, null, String(e)); }
  });
}

let timer = 0;
function toast(message: string) {
  const note = document.getElementById("notice")!;
  note.textContent = message;
  clearTimeout(timer);
  timer = window.setTimeout(() => { note.textContent = ""; }, 5000);
}

async function start() {
  const info = await call<EditorInfo>("init");
  setPartsTransport(async (path, opts) => {
    const method = opts.method || "GET", body = typeof opts.body === "string" ? JSON.parse(opts.body) : undefined;
    try {
      const result = await call<unknown>("request", { method, path, body }, opts.signal);
      return new Response(JSON.stringify(result));
    } catch (e) {
      if (opts.signal?.aborted) throw e;
      return new Response(JSON.stringify({ message: (e as Error).message }), { status: 503 });
    }
  });
  document.addEventListener("click", e => {
    const url = (e.target as Element).closest("a")?.getAttribute("href");
    if (!url || url === "#") return;
    e.preventDefault();
    void call("open", { url }).catch(e => toast(e.message));
  }, true);
  openParts({ desktop: { ...info, call, toast }, tab: info.tab });
  await call("ready");
}
void start().catch(e => { document.getElementById("notice")!.textContent = e.message; });
