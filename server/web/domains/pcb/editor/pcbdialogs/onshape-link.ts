// pcbdialogs/onshape-link — the Onshape part of File > Export > MCAD Exchange, and the notice on the board when a
// mechanical CAD tool (Onshape, Fusion 360, FreeCAD) has sent changes that wait for review.
//
// A board is linked to three tabs of one Onshape document.  The server keeps the link and makes every call to
// Onshape (src/onshape.rs), pcb-tools/onshape.ts works out what changed on either side, and what comes back from
// Onshape waits in the exchange's inbox like an add-in's proposal and is reviewed in the same dialog.  This file is
// only the screens: connect an account, link the board, the state of the link, send, check, the enclosure, the
// options, and the end of the link.  API keys go from two password fields to the server once, and nowhere else.
import { E } from "../state";
import { state as app, store } from "../appstore";
import { ago, toast } from "../util";
import { allDocs, openDocId, refreshDocs } from "../doc";
import { canWriteProject, settlePendingOps } from "../projectfile";
import { onProjectChanged } from "../../dialogs/project";
import type { IdxDiff, IdxInbox, IdxItem } from "../../tools/pcb-tools/mcad-idx";
import { box, checkField, h, messageBox, numField, put, radioBox, selectField, subDialog, textField } from "./ui";

type Parts = "all" | "tall" | "none";
interface Filter { parts: Parts; minHeight: number }
interface Account { kind: "keys" | "oauth"; name: string; baseUrl: string; allowance: number; usedYear: number; usedToday: number; connectedAt: string; problem: string | null }
/** The signed-in person's Onshape account, and whether this server offers "Connect with Onshape". */
interface Who { oauth: boolean; account: Account | null }
interface Link extends Filter {
  id: string; docId: string; name: string; url: string; owner: { login: string; name?: string | null; me: boolean };
  auto: boolean; dailyCap: number; sentAt: string | null; checkedAt: string | null; changedInOnshapeAt: string | null;
  waiting: null | "review" | "send" | "cap" | "trouble"; problem: string | null; problemCode?: string | null; callsToday: number; callsTotal: number; webhook: boolean;
}
interface Tab { id: string; name: string; type: "partstudio" | "assembly"; board: boolean }
/** What the last thing did, in a sentence; `open` is a document of the project it is about. */
export interface Said { text: string; bad?: boolean; open?: string }
interface ToolResult { text?: string; message?: string; note?: string; error?: string; docId?: string; pending?: boolean }
/** Changes that wait for review; the link to Onshape says for which board of the project they are. */
type Inbox = IdxInbox & { doc?: string };
type Heights = Map<string, number>;   // part heights from their 3D models, by footprint id (ai/model-boxes.ts)
/** `measured`: parts that are there with an estimated height, and whose 3D model has been read since. */
type Unsent = IdxDiff & { measured: IdxItem[] };
/** pcb-tools/onshape.ts: the first data of a link, what of the board is not in Onshape yet, and one answer to a review. */
interface OnshapeTools {
  startLink(doc: KDoc, o: Filter & { name: string; heights?: Heights }): { data: string; state: unknown; rough: boolean };
  unsent(doc: KDoc, state: unknown, o: Filter & { heights?: Heights }): Unsent;
  claimReview(state: unknown, date: string, now: Date): unknown;
}
const tools = (): OnshapeTools | null => (window as unknown as { PcbTools?: { onshape?: OnshapeTools } }).PcbTools?.onshape || null;

const ONSHAPE = "https://cad.onshape.com";
const KEYS_HELP = "https://cad.onshape.com/help/Content/Plans/my_account_developer.htm";
const PLANS: [number, string][] = [[2500, "Free, Standard or student (2,500 calls a year)"], [5000, "Professional (5,000 calls a year)"], [10000, "Enterprise (10,000 calls a year)"]];

const CSS = `
.ons{display:flex;flex-direction:column;gap:8px;min-width:0}
.ons[hidden],.ons [hidden]{display:none}
.ons p{margin:0}
.ons-dim{color:var(--ink-2)}
.ons-row{display:flex;flex-wrap:wrap;gap:6px;align-items:center}
.ons-row .btn .spinner,.ons-foot .spinner{margin-right:6px;vertical-align:-2px}
.ons-st{display:flex;gap:8px;align-items:baseline}
.ons-st>i{flex:none;width:8px;height:8px;border-radius:50%;background:var(--ink-3)}
.ons-st.ok>i{background:var(--wire)} .ons-st.wait>i{background:var(--warn)} .ons-st.bad>i{background:var(--err)}
.ons-st>div{min-width:0;overflow-wrap:anywhere}
.ons dl{display:grid;grid-template-columns:max-content minmax(0,1fr);gap:4px 14px;margin:0}
.ons dt{color:var(--ink-2)} .ons dd{margin:0;min-width:0;overflow-wrap:anywhere}
.ons-said{padding:5px 10px;border:1px solid var(--line);border-radius:var(--r-2);background:var(--panel-2);overflow-wrap:anywhere;white-space:pre-line}
.ons-said.bad{border-color:color-mix(in srgb,var(--err) 50%,var(--line));background:color-mix(in srgb,var(--err) 8%,var(--panel))}
.ons-auto .pd-check{margin:0} .ons-auto .ons-dim{margin:2px 0 0 21px}
.ons-form{display:grid;grid-template-columns:max-content minmax(0,1fr);gap:8px 12px;align-items:center}
.ons-form>.all{grid-column:1/-1;min-width:0}
.ons-form>.ons-dim:not(.all){grid-column:2}
.kd-body .ons input[type=password]{width:100%;padding:4px 6px;background:var(--panel);border:1px solid var(--line);border-radius:var(--r-2);color:var(--ink);font-family:var(--mono)}
.kd-body .ons input[type=password]:focus{outline:0;border-color:var(--blue);box-shadow:0 0 0 1px var(--blue)}
.kd-body .ons input[readonly]{color:var(--ink-3);background:transparent}
.kd-body .ons-num input[type=text]{width:84px}
.ons-num{display:flex;flex-wrap:wrap;gap:6px 8px;align-items:center} .ons-num>k-select{flex:1 1 220px;width:auto}
.ons-tabs{border:1px solid var(--line);border-radius:var(--r-2);background:var(--panel);max-height:240px;overflow:auto;padding:3px 0}
.ons-tabs label{display:flex;gap:8px;align-items:center;padding:4px 10px} .ons-tabs label:hover{background:var(--sel-soft)}
.ons-tabs label:has(input:checked){background:var(--sel)}
.ons-tabs input{margin:0;width:auto;flex:none} .ons-tabs .nm{min-width:0;overflow-wrap:anywhere} .ons-tabs .ons-dim{margin-left:auto;white-space:nowrap}
@media (max-width:560px){
  .kd-overlay:has(.ons) .kd-dialog{min-width:0;width:calc(100vw - 16px)!important;max-width:calc(100vw - 16px)!important}
  .kd-overlay:has(.ons) .kd-foot{flex-wrap:wrap;justify-content:flex-start}
  .ons-form{grid-template-columns:minmax(0,1fr);gap:4px} .ons-form>*{grid-column:1!important} .ons-form>label,.ons-form>.all{margin-top:6px}
}
`;
let cssDone = false;
function css(): void { if (cssDone || typeof document === "undefined") return; cssDone = true; const s = document.createElement("style"); s.id = "onshape-link-css"; s.textContent = CSS; document.head.append(s); }

// ---------------------------------------------------------------- the server

/** A refusal of the server: its code for the program, its sentence for the person. */
class Refused extends Error { constructor(readonly code: string, readonly status: number, message: string) { super(message); } }
const say = (e: unknown): string => (e instanceof Error ? e.message : String(e));

async function call<T>(path: string, method = "GET", body?: unknown, seconds = 45): Promise<T> {
  const stop = new AbortController(), timer = setTimeout(() => stop.abort(), seconds * 1000);
  let r: Response, text = "";
  try {
    r = await fetch(path, { method, credentials: "same-origin", signal: stop.signal, headers: body === undefined ? undefined : { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
    text = await r.text();
  } catch { throw new Refused(stop.signal.aborted ? "timeout" : "offline", 0, stop.signal.aborted ? "Onshape has not answered yet. Open this window again in a minute to see how it went." : "Junction's server could not be reached. Check your connection and try again."); }
  finally { clearTimeout(timer); }
  let j: unknown = null; try { j = text ? JSON.parse(text) : null; } catch { j = null; }
  if (r.ok) return j as T;
  const o = (j && typeof j === "object" ? j : {}) as { error?: string; message?: string };
  throw new Refused(o.error || String(r.status), r.status, o.message && r.status !== 500 ? o.message : r.status === 403 ? "Only an editor of the project can do that." : `Something went wrong on Junction's server (${r.status}). Try again in a minute.`);
}

const projectId = (): string => String((app.project && app.project.projectId) || "");
const boardId = (): string => String((app.doc && app.doc.docId) || "");
const boardName = (): string => String((app.project && ((app.project.pcb && app.project.pcb.name) || app.project.name)) || "Board");
const links = (): string => `/api/projects/${encodeURIComponent(projectId())}/onshape`;
const whoOf = (j: Partial<Who> | null): Who => ({ oauth: !!(j && j.oauth), account: (j && j.account) || null });

// ---------------------------------------------------------------- words

const count = (n: number, one: string, many = one + "s"): string => `${Number(n || 0).toLocaleString("en-US")} ${n === 1 ? one : many}`;
const some = (names: string[], most = 5): string => { const l = names.slice(0, most), more = names.length - l.length; return more > 0 ? `${l.join(", ")} and ${more} more` : l.length > 1 ? `${l.slice(0, -1).join(", ")} and ${l[l.length - 1]}` : l.join(""); };
const time = (iso: string | null): HTMLElement | string => (iso ? h("span", { title: new Date(iso).toLocaleString() }, ago(iso)) : "never");
const later = (a: string | null, b: string | null): boolean => !!a && (!b || new Date(a).getTime() > new Date(b).getTime());

/** "acme.onshape.com", or the address of any page there, as the base address of the account; null when it is not Onshape's. */
export function onshapeBase(text: string): string | null {
  const t = text.trim(); if (!t) return ONSHAPE;
  try { const u = new URL(/^[a-z][a-z0-9+.-]*:/i.test(t) ? t : "https://" + t); return u.protocol === "https:" && !u.port && /^[a-z0-9-]+\.onshape\.com$/i.test(u.hostname) ? `https://${u.hostname.toLowerCase()}` : null; } catch { return null; }
}
/** Why the address of an Onshape document cannot be used, or null when it can. */
export function addressProblem(text: string): string | null {
  const t = text.trim(); if (!t) return "Paste the address of the Onshape document.";
  if (!onshapeBase(t)) return "This is not an address of Onshape. It starts with https://cad.onshape.com/documents/.";
  if (/\/documents\/[0-9a-f]{24}\/(v|m)\//i.test(t)) return "This address is of a saved version, which cannot be changed. Open the document itself and copy that address.";
  return /\/documents\/[0-9a-f]{24}\/w\/[0-9a-f]{24}(\/|$|\?)/i.test(t) ? null : "Open the document in Onshape and copy the whole address from the browser: it has /documents/ and /w/ in it.";
}

// ---------------------------------------------------------------- forms over the window

interface Form { tell(text: string, bad?: boolean): void; close(): void; on(): boolean }
/**
 * A dialog over the window whose OK asks the server for something: Enter presses it, it says what it waits for, a
 * refusal is shown in it, and closing it while it waits lets the work go on (`late` then says how it went).
 */
function formDialog(o: { title: string; key: string; width: number; ok: string; busy: string; slow?: string; build(el: HTMLElement): void; run(f: Form): Promise<void>; late(s: Said): void; left?: HTMLElement; closed?(): void; danger?: boolean }): Form {
  css();
  const opener = document.activeElement as HTMLElement | null, line = h("p", { class: "ons-said all", role: "status", "data-k": "ons-form-said", hidden: true }), form = h("div", { class: "ons ons-form" });
  let working = false, was: HTMLElement | null = null;
  const ov = subDialog(o.title, o.width, (body) => { o.build(form); form.append(line); body.append(form); }, () => { void go(); return false; }, { key: o.key }) as HTMLElement;
  const dlg = ov.firstElementChild as HTMLElement, ok = ov.querySelector('[data-k="sub-ok"]') as HTMLButtonElement, cancel = ov.querySelector('[data-k="sub-cancel"]') as HTMLButtonElement;
  dlg.setAttribute("role", "dialog"); dlg.setAttribute("aria-label", o.title); (ok.parentElement as HTMLElement).classList.add("ons-foot");
  ok.textContent = o.ok; if (o.danger) ok.className = "btn danger solid"; if (o.left) (ok.parentElement as HTMLElement).prepend(o.left);
  // the keyboard goes back to the button that opened it, or to the one drawn in its place since then
  const ended = (): void => { if (o.closed) o.closed(); const k = opener && opener.dataset.k, to = opener && opener.isConnected ? opener : k ? document.querySelector<HTMLElement>(`.ons [data-k="${k}"]`) : null; if (to) to.focus(); };
  const tell = (text: string, bad = false): void => { line.textContent = text; line.className = `ons-said all${bad ? " bad" : ""}`; line.hidden = !text; if (text) line.scrollIntoView({ block: "nearest" }); };
  const f: Form = { tell, on: () => ov.isConnected, close() { if (ov.isConnected) { ov.remove(); ended(); } } };
  cancel.addEventListener("click", ended);
  ov.addEventListener("keydown", (ev) => { if (ev.key === "Escape" && !ov.isConnected) ended(); });   // subDialog has just closed it
  dlg.addEventListener("keydown", (ev) => {
    if (ev.key !== "Enter" || ev.defaultPrevented || (ev.target as HTMLElement).closest("button, a, textarea, k-select")) return;
    ev.preventDefault(); void go();
  });
  async function go(): Promise<void> {
    if (working) return;
    working = true; was = document.activeElement as HTMLElement | null; tell("");
    ok.focus(); ok.setAttribute("aria-disabled", "true"); ok.replaceChildren(h("span", { class: "spinner" }), o.busy); cancel.textContent = "Close"; form.inert = true;
    const slow = setTimeout(() => { if (working && o.slow) tell(o.slow); }, 5000);
    let bad: unknown = null;
    try { await o.run(f); } catch (e) { bad = e; }
    clearTimeout(slow); working = false; form.inert = false;
    if (!ov.isConnected) { if (bad) o.late({ text: say(bad), bad: true }); return; }
    ok.removeAttribute("aria-disabled"); ok.textContent = o.ok; cancel.textContent = "Cancel";
    if (bad) tell(say(bad), true);
    if (!form.contains(document.activeElement) && document.activeElement !== cancel) (was && form.contains(was) ? was : ok).focus();
  }
  const first = form.querySelector<HTMLElement>("input:not([readonly]):not([type=radio]), input[type=radio]:checked, k-select"); if (first) first.focus();
  return f;
}

/** The yearly calls of the person's plan: one of Onshape's plans, or a number of their own (`free`: only a number). */
function planField(now: number, free = false): { el: HTMLElement; get(): number | null } {
  const known = !free && PLANS.some(([n]) => n === now), own = h("input", { type: "text", inputmode: "numeric", value: known ? "" : String(now), "data-k": "ons-plan-own", "aria-label": "Calls a year", placeholder: "2500" });
  const extra = h("span", { class: "ons-row" }, own, "calls a year"), sync = (focus: boolean): void => { extra.hidden = pick.get() !== 0; if (focus && !extra.hidden) own.focus(); };
  const pick = selectField<number>(known ? now : 0, [...PLANS, [0, "Another number of calls"]], { key: "ons-plan", onChange: () => sync(true) });
  sync(false); pick.el.hidden = free;
  return { el: h("div", { class: "ons-num" }, pick.el, extra), get: () => { if (pick.get()) return pick.get(); const n = Number(own.value.replace(/[\s,.']/g, "")); return Number.isInteger(n) && n > 0 && n <= 1e8 ? n : null; } };
}
/** Which parts go to Onshape: all, the ones taller than a height, or none. */
function partsField(now: Filter): { el: HTMLElement; get(): Filter } {
  const mm = numField(now.minHeight || 2, { key: "ons-min-height" }); mm.input.setAttribute("aria-label", "Height in mm");
  const extra = h("span", { class: "ons-row" }, mm.el, "mm"), sync = (): void => { extra.hidden = pick.get() !== "tall"; };
  const pick = selectField<Parts>(now.parts, [["all", "All parts"], ["tall", "Only parts taller than"], ["none", "None: the outline, holes and keep-outs only"]], { key: "ons-parts", onChange: sync });
  sync();
  return { el: h("div", { class: "ons-num" }, pick.el, extra), get: () => ({ parts: pick.get(), minHeight: Math.max(0, mm.get()) }) };
}

// ---------------------------------------------------------------- the part of the window

export interface OnshapePart {
  el: HTMLElement; stop(): void;
  /** the inbox or the board changed: draw again */ draw(): void;
  /** before Onshape's changes of `date` are answered: null when nobody else is at it, else what to say */ claim(date: string): Promise<string | null>;
  /** they were taken or turned down: the answer goes back */ answered(): void;
}
/** The board of this project that waiting changes are for, when it is not the open one. */
export function otherBoard(ib: Inbox | null | undefined): string {
  if (!ib || !ib.doc || ib.doc === boardId()) return "";
  const d = allDocs().find((x) => x.docId === ib.doc); return d ? d.path.replace(/^.*\//, "") : "";
}
/** Another document of the project instead of the open one, over which a window may stand. */
export async function openDocument(id: string): Promise<void> { (KDialogs as { close?(): void } | null)?.close?.(); try { await refreshDocs(); } catch { /* the list of documents as it is */ } openDocId(id); }
/** The part of the window that was opened last, for the notice below: while it is there, the window shows a proposal by itself. */
let last: { el: HTMLElement; projectChanged(): void } | null = null;
const openPart = (): typeof last => (last && last.el.isConnected ? last : null);

export function onshapePart(doc: KDoc, o: { ro: boolean; inbox(): Inbox | null; review(): void; reload(): Promise<void>; heights: { known(): Heights | null; read(): Promise<Heights> }; said?: Said }): OnshapePart {
  css();
  const inner = h("div", { class: "ons", "data-k": "onshape" }), el = box("Onshape", inner);
  let link: Link | null = null, who: Who = { oauth: false, account: null }, read = false, broken: Refused | null = null, busy = "", said: Said | null = o.said || null, kept: { at: string; state: unknown } | null = null, want = "", drawn = "", ended = false;

  // ---- reading
  async function refresh(): Promise<void> {
    const id = boardId();
    try {
      const j = await call<{ link: Link | null } & Who>(`${links()}?doc=${encodeURIComponent(id)}`);
      link = j.link || null; who = whoOf(j); read = true; broken = null;
      if (link) {
        if (link.waiting === "review" && !o.inbox()) await o.reload();   // on its way in the project file
        // what was sent last, from our own server: compared with the board as it is now
        const at = [link.id, link.sentAt, link.checkedAt, link.waiting].join(" ");
        if (!kept || kept.at !== at) try { kept = { at, state: (await call<{ state: unknown }>(`${links()}/${link.id}/state`)).state }; } catch { kept = null; }
      } else kept = null;
    } catch (e) { broken = e instanceof Refused ? e : new Refused("", 0, say(e)); }
    if (!ended) draw();
  }
  /** What of the board is not in Onshape yet; null while that is not known. */
  function compare(l: Link): Unsent | null {
    const t = tools(), heights = o.heights.known(); if (!t || !kept || !heights) return null;
    try { return t.unsent(doc, kept.state, { parts: l.parts, minHeight: l.minHeight, heights }); } catch (e) { console.warn("onshape link:", e); return null; }
  }

  // ---- doing: one thing at a time, the pressed button says so, the outcome is a sentence under the state
  async function during(key: string, work: () => Promise<Said | null>): Promise<void> {
    if (busy) return;
    busy = key; said = null; draw();
    const slow = setTimeout(() => { if (busy === key) { said = { text: "Onshape is slow to answer. You can close this window: the work goes on." }; draw(); } }, 12000);
    let out: Said | null = null;
    try { out = await work(); } catch (e) { out = { text: say(e), bad: true }; }
    clearTimeout(slow); if (!ended) await refresh();   // the new state and what was done show up together
    busy = ""; tell(out); if (!ended) draw();
  }
  /** Say something in the window, or over the board when the window is closed by now. */
  function tell(s: Said | null): void {
    said = s; if (!s) return;
    if (ended) toast(`Onshape: ${s.text}`, s.bad ? 9000 : 6000, s.open ? { text: "Open", run: () => openDocument(s.open as string) } : undefined, s.bad ? "error" : "info"); else draw();
  }
  const outcome = (r: ToolResult | null, otherwise: string): Said => { if (r && r.error) throw new Error(r.message || r.text || r.error); return { text: (r && (r.text || r.message || r.note)) || otherwise, open: (r && r.docId) || undefined }; };
  const at = (l: Link): string => `${links()}/${l.id}`;
  const send = (): Promise<void> => during("send", async () => { const r = await call<ToolResult>(`${at(link!)}/sync`, "POST", { send: true, check: true }, 180); await o.reload(); return outcome(r, "Sent."); });
  const check = (): Promise<void> => during("check", async () => { const r = await call<ToolResult>(`${at(link!)}/sync`, "POST", { send: false, check: true }, 180); await o.reload(); return outcome(r, "Checked."); });
  /** Two people may answer the same review at the same moment: the link's state, written only on top of the one that was read, tells who is first. */
  async function claim(date: string): Promise<string | null> {
    const t = tools(), l = link; if (!t || !l) return null;
    for (let i = 0; ; i++) {
      const { state, rev } = await call<{ state: unknown; rev: number }>(`${at(l)}/state`), next = t.claimReview(state, date, new Date());
      if (!next) return "Somebody else has just answered these changes from Onshape. Nothing was changed here.";
      try { await call(`${at(l)}/state`, "PUT", { state: next, rev, waiting: "review" }); return null; } catch (e) { if (!(e instanceof Refused) || e.status !== 409 || i >= 3) throw e; }
    }
  }
  async function signIn(): Promise<void> {
    if (busy) return; busy = "oauth"; draw(); await settlePendingOps();
    location.href = `/api/onshape/oauth/start?next=${encodeURIComponent(`${location.pathname}?doc=${boardId()}`)}`;
  }

  // ---- the account
  function keysDialog(): void {
    const now = who.account, secret = (key: string): HTMLInputElement => h("input", { type: "password", autocomplete: "new-password", spellcheck: "false", autocapitalize: "off", id: key, "data-k": key, "data-1p-ignore": "", "data-lpignore": "true" });
    const access = secret("ons-access"), hidden = secret("ons-secret"), address = textField((now && now.baseUrl) || ONSHAPE, { key: "ons-address" }), plan = planField((now && now.allowance) || 2500);
    formDialog({ title: "Connect to Onshape", key: "onshapeKeys", width: 560, ok: "Connect", busy: "Checking...", late: tell, closed: () => { access.value = ""; hidden.value = ""; },
      build(form) {
        put(form, h("p", { class: "all" }, "Onshape makes the keys: open My account from the menu at your name there, then ", h("span", { style: "white-space:nowrap" }, "Developer > API keys > Create new API key"), ". Allow it to read your profile, and to read, write and delete your documents. ",
          h("a", { class: "pd-link", href: KEYS_HELP, target: "_blank", rel: "noopener" }, "Onshape's help"), "."),
          h("label", { for: "ons-access" }, "Access key:"), access, h("label", { for: "ons-secret" }, "Secret key:"), hidden,
          h("label", null, "Onshape address:"), address.el, h("p", { class: "ons-dim" }, "A company account has an address of its own, such as https://acme.onshape.com."),
          h("label", null, "Your plan:"), plan.el, h("p", { class: "ons-dim" }, "Every plan allows a number of calls to Onshape a year. Junction counts them and stops before they run out."),
          h("p", { class: "all ons-dim" }, "The keys are stored encrypted on Junction's server and are never shown again."));
        address.input.id = "ons-address";
      },
      async run(f) {
        const accessKey = access.value.trim(), secretKey = hidden.value.trim(), baseUrl = onshapeBase(address.get()), allowance = plan.get();
        if (!accessKey || !secretKey) throw new Error("Paste both keys: the access key and the secret key.");
        if (!baseUrl) throw new Error("The address of an Onshape account ends in .onshape.com, such as https://cad.onshape.com.");
        if (!allowance) throw new Error("Type how many calls a year your plan allows, as a number.");
        const w = whoOf(await call<Who>("/api/me/onshape/keys", "PUT", { accessKey, secretKey, baseUrl, allowance }, 60));
        want = "ons-link"; f.close(); await refresh(); tell({ text: `Connected to Onshape${w.account && w.account.name ? ` as ${w.account.name}` : ""}.` });
      } });
  }
  function accountDialog(): void {
    const a = who.account; if (!a) return;
    const plan = planField(a.allowance, a.kind === "oauth"), off = h("button", { class: "btn", type: "button", "data-k": "ons-disconnect" }, "Disconnect...");
    const f = formDialog({ title: "Onshape Account", key: "onshapeAccount", width: 520, ok: "Save", busy: "Saving...", late: tell, left: off,
      build(form) {
        put(form, h("p", { class: "all" }, `Connected as ${a.name || "you"} ${a.kind === "oauth" ? "by signing in to Onshape" : "with API keys"}${a.baseUrl && a.baseUrl !== ONSHAPE ? `, at ${a.baseUrl.replace("https://", "")}` : ""}.`),
          h("label", null, a.kind === "oauth" ? "At most:" : "Your plan:"), plan.el, h("p", { class: "ons-dim" }, `Used by Junction: ${count(a.usedYear, "call")} this year, ${Number(a.usedToday || 0).toLocaleString("en-US")} today.`));
      },
      async run(d) { const allowance = plan.get(); if (!allowance) throw new Error("Type how many calls a year your plan allows, as a number."); await call("/api/me/onshape", "PATCH", { allowance }); d.close(); await refresh(); tell({ text: "Saved." }); } });
    off.addEventListener("click", () => messageBox("Disconnect Onshape", `Junction forgets ${a.kind === "oauth" ? "this sign-in" : "these keys"}. Boards linked with this account stop following Onshape until you connect again. Nothing is deleted in Onshape.`,
      [{ label: "Disconnect", fn: () => { f.close(); void during("account", async () => { await call("/api/me/onshape", "DELETE"); return { text: "Onshape is disconnected." }; }); } }, { label: "Cancel" }], 1));
  }

  // ---- the link
  function linkDialog(): void {
    const name = textField(boardName(), { key: "ons-name" }), address = textField("", { key: "ons-url", placeholder: `${ONSHAPE}/documents/...` }), parts = partsField({ parts: "all", minHeight: 2 }), auto = checkField(true, "Keep in step automatically", { key: "ons-link-auto" });
    const fields = [name.input as HTMLInputElement, address.input as HTMLInputElement];
    const radio = ["Make a new Onshape document", "Use a document I have"].map((label, i) => { const r = h("input", { type: "radio", name: "ons-target", checked: !i, "data-k": `ons-target-${i}` }); r.addEventListener("change", sync); r.addEventListener("click", (ev) => { if (ev.detail) fields[i].focus(); }); return { r, el: h("label", { class: "pd-check all" }, r, label) }; });
    // the field of the other choice is dimmed, and a click in it makes that choice
    function sync(): void { fields.forEach((f, i) => { f.readOnly = !radio[i].r.checked; f.tabIndex = f.readOnly ? -1 : 0; }); }
    fields.forEach((f, i) => { f.id = i ? "ons-url" : "ons-name"; f.addEventListener("pointerdown", () => { if (f.readOnly) { radio[i].r.checked = true; sync(); } }); });
    sync();
    formDialog({ title: "Link This Board to Onshape", key: "onshapeLink", width: 600, ok: "Link", busy: "Linking...", slow: "Making the tabs in Onshape. This can take a minute; you can close this window, the work goes on.", late: tell,
      build(form) {
        put(form, radio[0].el, h("label", { for: "ons-name" }, "Name:"), name.el, radio[1].el, h("label", { for: "ons-url" }, "Address:"), address.el,
          h("p", { class: "ons-dim" }, "Junction adds three tabs: the board, its data and its features. It changes nothing else in the document."),
          h("label", null, "Parts to send:"), parts.el, h("div", { class: "all" }, auto.el));
      },
      async run(f) {
        const fresh = radio[0].r.checked, board = fresh ? name.get().trim() : boardName(), p = parts.get();
        if (fresh && !board) throw new Error("Give the document a name.");
        const wrong = fresh ? null : addressProblem(address.get()); if (wrong) throw new Error(wrong);
        const t = tools(); if (!t) throw new Error("The board tools are still loading. Try again in a moment.");
        const heights = await o.heights.read();
        const make = async (isPublic: boolean): Promise<void> => {
          const first = t.startLink(doc, { name: board, ...p, heights });
          await call(`${links()}/link`, "POST", { docId: boardId(), name: board, target: fresh ? { new: { public: isPublic } } : { url: address.get().trim() }, data: first.data, state: first.state, rough: first.rough, options: { ...p, auto: auto.get() } }, 240);
        };
        let other: Said | null = null;
        try { await make(false); }
        catch (e) {
          const code = e instanceof Refused ? e.code : "";
          if (code === "onshape_linked") other = { text: say(e), bad: true };   // somebody else was first: the window shows that link
          else if (code !== "onshape_public_only") throw e;
          else { if (!(await askPublic())) return; f.tell(""); await make(true); }
        }
        want = "ons-send"; f.close(); await refresh(); tell(other || { text: `Linked. ${link ? link.name : board} is in Onshape now.` });
      } });
  }
  const askPublic = (): Promise<boolean> => new Promise((answer) => { messageBox("Public Document", "Your Onshape plan can only make public documents. Anyone on the internet can find a public document and open it: they would see this board's outline and holes, and the names, places and sizes of its parts.\n\nMake a public document?",
    [{ label: "Make It Public", fn: () => answer(true) }, { label: "Cancel", fn: () => answer(false) }], 1); });
  function optionsDialog(): void {
    const l = link; if (!l) return;
    const parts = partsField(l), cap = numField(l.dailyCap, { key: "ons-cap", digits: 0 }); cap.input.id = "ons-cap";
    formDialog({ title: "Onshape Link Options", key: "onshapeOptions", width: 560, ok: "Save", busy: "Saving...", late: tell,
      build(form) {
        put(form, h("label", null, "Parts to send:"), parts.el, h("label", { for: "ons-cap" }, "Calls a day:"), h("div", { class: "ons-num" }, h("span", { class: "ons-row" }, cap.el, "at most")),
          h("p", { class: "ons-dim" }, "Keeping in step stops for the day when this board has used so many calls. Send Now and Check Onshape Now still work."));
      },
      async run(f) {
        const p = parts.get(), dailyCap = Math.round(cap.get()); if (!(dailyCap >= 1 && dailyCap <= 10000)) throw new Error("Calls a day is a number from 1 to 10,000.");
        await call(at(l), "PATCH", { ...p, dailyCap });
        const other = p.parts !== l.parts || (p.parts === "tall" && p.minHeight !== l.minHeight);
        kept = null; f.close(); await refresh(); tell({ text: other ? "Saved. Send Now puts the other choice of parts in Onshape." : "Saved." });
      } });
  }
  function removeDialog(): void {
    const l = link; if (!l) return;
    const what = radioBox("In Onshape", ["Keep the three tabs as they are", "Delete the three tabs"], 0, { key: "ons-tabs" });
    formDialog({ title: "Remove the Link", key: "onshapeRemove", width: 480, ok: "Remove the Link", busy: "Removing...", late: tell, danger: true,
      build(form) { put(form, h("p", { class: "all" }, `The board and ${l.name} stop following each other. The board stays as it is.`), h("div", { class: "all" }, what.el), h("p", { class: "all ons-dim" }, "Deleting the tabs also deletes what was modelled in the board's own Part Studio.")); },
      async run(f) {
        const r = await call<{ note?: string | null }>(`${at(l)}?tabs=${what.get() ? "delete" : "keep"}`, "DELETE", undefined, 90);
        want = "ons-link"; f.close(); await refresh(); tell(r && r.note ? { text: r.note, bad: true } : { text: what.get() ? "The link is removed, and the tabs in Onshape are deleted." : "The link is removed. The tabs stay in Onshape." });
      } });
  }
  function enclosureDialog(): void {
    const l = link; if (!l) return;
    const list = h("div", { class: "ons-tabs all", role: "radiogroup", "aria-label": "Tabs of the document" }, h("p", { class: "ons-dim", style: "padding:4px 10px" }, "Reading the tabs of the document...")); let tabs: Tab[] = [];
    const picked = (): Tab | undefined => tabs.find((t) => { const r = list.querySelector<HTMLInputElement>("input:checked"); return !!r && r.value === t.id; });
    const f = formDialog({ title: "Bring In the Enclosure", key: "onshapeEnclosure", width: 520, ok: "Bring In", busy: "Bringing in...", slow: "Onshape is exporting the tab. This can take a minute; you can close this window, the work goes on.", late: tell,
      build(form) { put(form, h("p", { class: "all" }, "Choose the tab the enclosure is modelled in. Its parts come into this project as a part studio, in place around the board. The board and its parts are left out. Bringing it in again updates it."), list); },
      async run(d) {
        const t = picked(); if (!t) throw new Error(tabs.length ? "Choose a tab." : "The document has no tab to bring in.");
        const r = await call<ToolResult>(`${at(l)}/sync`, "POST", { enclosure: { elementId: t.id, type: t.type } }, 240), s = outcome(r, `${t.name} is in the project.`);
        if (r && r.pending && d.on()) { d.tell(s.text); return; }
        d.close(); await refresh(); tell(s);
      } });
    void call<{ tabs: Tab[] }>(`${at(l)}/tabs`, "GET", undefined, 90).then((j) => {
      tabs = j.tabs || []; const first = tabs.find((t) => /enclos|case|housing/i.test(t.name)) || tabs.find((t) => t.board) || tabs[0];
      if (!tabs.length) { list.replaceChildren(h("p", { class: "ons-dim", style: "padding:4px 10px" }, "The document has no Part Studio or assembly.")); return; }
      list.replaceChildren(...tabs.map((t) => h("label", null, h("input", { type: "radio", name: "ons-tab", value: t.id, checked: t === first }), h("span", { class: "nm" }, t.name), h("span", { class: "ons-dim" }, t.type === "assembly" ? "Assembly" : t.board ? "Part Studio of the board" : "Part Studio"))));
      const c = list.querySelector<HTMLInputElement>("input:checked"); if (c && f.on()) c.focus();
    }, (e) => { list.replaceChildren(h("p", { class: "ons-dim", style: "padding:4px 10px" }, "The tabs could not be read.")); if (f.on()) f.tell(say(e), true); });
  }

  // ---- drawing
  const button = (key: string, label: string, waiting: string, run: () => void, cls = ""): HTMLButtonElement => {
    const b = h("button", { class: "btn" + cls, type: "button", "data-k": "ons-" + key, "aria-disabled": busy ? "true" : null }, busy === key ? h("span", { class: "spinner" }) : null, busy === key ? waiting : label);
    b.addEventListener("click", () => { if (!busy) run(); }); return b;
  };
  const word = (key: string, label: string, run: () => void): HTMLButtonElement => { const b = h("button", { class: "pd-link", type: "button", "data-k": "ons-" + key }, label); b.addEventListener("click", () => { if (!busy) run(); }); return b; };
  const line = (kind: "ok" | "wait" | "bad" | "", ...c: (Node | string | null)[]): HTMLElement => h("div", { class: "ons-st " + kind, "data-k": "ons-state" }, h("i", { "aria-hidden": "true" }), h("div", null, ...c));
  const connectRow = (): HTMLElement => h("div", { class: "ons-row" }, who.oauth ? button("oauth", "Connect with Onshape", "Opening Onshape...", () => void signIn(), " primary") : null, button("keys", "Use API Keys...", "", keysDialog, who.oauth ? "" : " primary"));

  function unlinked(): Node[] {
    if (o.ro) return [h("p", { class: "ons-dim" }, "This board is not linked to Onshape.")];
    const a = who.account, what = h("p", null, "Keep an Onshape document in step with this board: what you change here shows up there, and what is changed there comes here for your review.");
    if (!a) return [what, connectRow()];
    if (a.problem) return [what, line("bad", a.problem), connectRow()];
    return [what, h("div", { class: "ons-row" }, button("link", "Link This Board...", "", linkDialog, " primary"), h("span", { class: "ons-dim" }, `Connected to Onshape as ${a.name || "you"}.`), word("account", "Change...", accountDialog))];
  }
  /** Something that stops the link: what it is, and what to do about it. */
  function trouble(l: Link): HTMLElement[] {
    const code = l.problemCode || "", owner = l.owner.name || l.owner.login, a = who.account;
    if (l.owner.me && !a) return [line("bad", "Junction is not connected to your Onshape account any more. Connect it again, and the link goes on."), ...(o.ro ? [] : [connectRow()])];
    if (code === "onshape_signin" || (l.owner.me && a && a.problem)) return l.owner.me ? [line("bad", (a && a.problem) || l.problem), ...(o.ro ? [] : [connectRow()])]
      : [line("bad", `This link works through ${owner}'s Onshape account, and Junction cannot use that account any more. ${owner} can connect it again in this window.`)];
    const text = l.problem || (l.waiting === "trouble" ? "The last sync with Onshape did not work." : ""); if (!text) return [];
    if (o.ro) return [line("bad", text)];
    // the server's sentence says what to do where it knows; here is what this window can do about it
    const spent = !!a && a.usedYear >= a.allowance;
    const todo = code === "onshape_limit" ? (!l.owner.me ? `Only ${owner} can change that number.` : spent ? word("fix-account", "Change the number of calls", accountDialog) : null)
      : code === "onshape_no_access" ? "Then press Check Onshape Now. If the document is gone for good, remove the link and link the board again."
      : code === "deleted" ? (/remove the link/i.test(text) ? null : "Put it back in Onshape and press Check Onshape Now, or remove the link and link the board again.")
      : code === "feature" ? "Open the board's Part Studio in Onshape to see what is wrong there, then press Send Now."
      : /try again/i.test(text) ? null : "Press Check Onshape Now to try again.";
    return [line("bad", text, todo ? " " : null, todo)];
  }
  function linked(l: Link): Node[] {
    const ib = o.inbox(), other = otherBoard(ib), theirs = ib && ib.from === "Onshape" && !other ? ib : null, state: HTMLElement[] = trouble(l), n = (d: IdxDiff | null): number => (d ? d.added.length + d.removed.length + d.changed.length : 0);
    if (theirs) state.push(line("wait", `${count(theirs.changes, "change")} from Onshape ${theirs.changes === 1 ? "waits" : "wait"} for review. `, o.ro ? null : word("review", "Review...", o.review)));
    else if (l.waiting === "review") state.push(line("wait", ib ? `Changes in Onshape wait until the ones from ${ib.from}${other ? ` for ${other}` : ""} are reviewed.` : `The answer to Onshape's changes has not been sent yet.${o.ro ? "" : " Press Send Now."}`));
    const unsent = l.sentAt ? compare(l) : null, left = n(unsent);
    if (!l.sentAt) state.push(line("wait", "The board has not been sent yet."));
    else if (left && unsent) {
      const names = [...unsent.changed.map((c) => c.now.name), ...unsent.added.map((i) => i.name), ...unsent.removed.map((i) => i.name)];
      const s = line("wait", `${count(left, "change")} on the board ${left === 1 ? "is" : "are"} not in Onshape yet: ${some(names)}.`, l.waiting === "cap" ? ` Today's ${count(l.dailyCap, "call")} are used up: it goes on by itself tomorrow, or now with Send Now.` : l.auto && !l.problem ? ` ${left === 1 ? "It goes there by itself" : "They go there by themselves"} in a few minutes.` : "");
      s.title = [...unsent.changed.map((c) => `${c.now.name}: ${c.what.join(", ")}`), ...unsent.added.map((i) => `${i.name}: new`), ...unsent.removed.map((i) => `${i.name}: removed`)].slice(0, 30).join("\n"); state.push(s);
    } else if (unsent && unsent.measured.length) {
      const names = unsent.measured.map((i) => i.name), one = names.length === 1;
      state.push(line("wait", `The real ${one ? "height" : "heights"} of ${count(names.length, "part")} ${one ? "is" : "are"} not in Onshape yet: ${some(names)}.`, l.auto && l.waiting === "send" && !l.problem ? ` ${one ? "It goes there by itself" : "They go there by themselves"} in a few minutes.` : o.ro ? "" : ` Send Now brings ${one ? "it" : "them"} there.`));
    } else if (l.waiting === "send" && !unsent) state.push(line("wait", "The board has changed since it was sent."));
    else if (l.waiting === "cap") state.push(line("wait", `Today's ${count(l.dailyCap, "call")} are used up: keeping in step goes on by itself tomorrow.`));
    if (!theirs && later(l.changedInOnshapeAt, l.checkedAt)) state.push(line("wait", "The document changed in Onshape after the last check."));
    if (!state.length) state.push(line("ok", l.webhook ? "In step with Onshape." : "In step with Onshape at the last check."));
    const a = who.account, day = `This board: ${Number(l.callsToday || 0).toLocaleString("en-US")} today${l.auto ? ` (keeping in step stops at ${Number(l.dailyCap).toLocaleString("en-US")} a day)` : ""}, ${Number(l.callsTotal || 0).toLocaleString("en-US")} in all.`;
    const auto = checkField(l.auto, "Keep in step automatically", { ro: o.ro, key: "ons-auto", onChange: (on) => { if (busy) { auto.set(!on); return; } want = "ons-auto"; void during("auto", async () => { await call(at(l), "PATCH", { auto: on }); return null; }); } });
    const row = (t: string, ...c: (Node | string | null)[]): Node[] => [h("dt", null, t), h("dd", null, ...c)];
    return [...state,
      h("dl", null, ...row("Document", `${l.name} `, h("a", { class: "pd-link", href: l.url, target: "_blank", rel: "noopener", "data-k": "ons-open" }, "Open in Onshape")),
        ...(l.owner.me ? (a ? row("Account", `${a.name || "Yours"} `, o.ro ? null : word("account", "Change...", accountDialog)) : []) : row("Account", `${l.owner.name || l.owner.login}'s. Everything this link does counts on that account.`)),
        ...row("Last sent", time(l.sentAt)), ...row("Last checked", time(l.checkedAt)),
        ...row("Calls to Onshape", l.owner.me && a ? `${Number(a.usedYear || 0).toLocaleString("en-US")} of ${Number(a.allowance).toLocaleString("en-US")} this year. ` : "", day)),
      h("div", { class: "ons-auto" }, auto.el, h("p", { class: "ons-dim" }, l.webhook ? "A change on either side goes across within a few minutes." : "Your changes go to Onshape within a few minutes. Onshape cannot reach this server, so press Check Onshape Now for the changes made there.")),
      ...(o.ro ? [] : [h("div", { class: "ons-row" }, button("send", "Send Now", "Sending...", () => void send()), button("check", "Check Onshape Now", "Checking...", () => void check()), button("enclosure", "Bring In the Enclosure...", "", enclosureDialog), button("options", "Options...", "", optionsDialog), button("remove", "Remove the Link...", "", removeDialog))])];
  }
  function draw(): void {
    el.hidden = !!broken && !read && (broken.status === 404 || broken.status === 401);   // a server without the link, or a guest
    const kids: Node[] = !read ? (broken ? [line("bad", `The Onshape link could not be read. ${broken.message} `, word("again", "Try again", () => void refresh()))] : [h("p", { class: "ons-dim" }, "Reading the link to Onshape...")]) : link ? linked(link) : unlinked();
    if (read && broken) kids.unshift(line("bad", broken.message));
    // a refusal that the state above gives already is not said twice, only read out
    const there = said && said.bad && !said.open ? kids.find((k): k is HTMLElement => k instanceof HTMLElement && k.classList.contains("ons-st") && (k.textContent || "").includes(said!.text)) : null;
    if (there) there.setAttribute("role", "alert");
    else if (said) { const s = said; kids.push(h("div", { class: "ons-said" + (s.bad ? " bad" : ""), role: s.bad ? "alert" : "status", "data-k": "ons-said" }, s.text, s.open ? " " : null, s.open ? word("open-made", "Open it", () => void openDocument(s.open as string)) : null)); }
    // the same thing again is left alone, so that a press is not lost to a redraw; otherwise the keyboard stays where it was
    const next = h("div", null, ...kids), text = next.innerHTML + busy; if (text === drawn && !want) return; drawn = text;
    const a = document.activeElement, held = want || (a instanceof HTMLElement && inner.contains(a) ? a.dataset.k || "" : ""); want = "";
    inner.replaceChildren(...Array.from(next.childNodes));
    const f = held && !document.querySelector('[data-k="messagebox"], [data-k^="onshape"].kd-overlay') ? inner.querySelector<HTMLElement>(`[data-k="${held}"]`) : null; if (f) f.focus();
  }

  const timer = window.setInterval(() => { if (!el.isConnected) { stop(); return; } if (!busy && !document.hidden) void refresh(); }, 20000);
  function stop(): void { ended = true; clearInterval(timer); if (last === self) last = null; }
  const self = { el, projectChanged: (): void => { void o.reload().then(() => { if (!busy) void refresh(); }); } };
  last = self; draw(); void refresh();
  return { el, draw, stop, claim, answered: () => { if (link && !o.ro) void send(); } };
}

// ---------------------------------------------------------------- the notice on the board

const SEEN = "kc.mcad.noticed";
const seen = (): Record<string, string> => { try { return (JSON.parse(localStorage.getItem(SEEN) || "{}") as Record<string, string>) || {}; } catch { return {}; } };
const remember = (board: string, key: string): void => { try { const s = Object.entries(seen()).filter(([k]) => k !== board).slice(-49); localStorage.setItem(SEEN, JSON.stringify(Object.fromEntries([...s, [board, key]]))); } catch { /* a private window: the notice comes back after a reload */ } };
/** The changes waiting for review in the open project's file. */
function waitingInbox(): Inbox | null {
  const t = E.proSettings as unknown; if (typeof t !== "string" || !t.includes('"mcad_exchange"')) return null;
  try { const ib = (JSON.parse(t) as { junction?: { mcad_exchange?: { inbox?: Inbox | null } } }).junction?.mcad_exchange?.inbox; return ib && typeof ib === "object" && typeof ib.idx === "string" ? ib : null; } catch { return null; }
}
/** Back from Onshape's sign-in page: what it said (the editor tidies the address soon after it loads). */
const returned = ((): Said | null => {
  if (typeof location === "undefined") return null;
  const q = new URLSearchParams(location.search), bad = q.get("onshape_error");
  return bad ? { text: bad, bad: true } : q.has("onshape") ? { text: "Connected to Onshape." } : null;
})();

/**
 * Tell the person, once for each proposal, that changes from a mechanical CAD tool wait for review: an info bar over
 * the board that stays until it is closed, with Review.  It comes when the changes arrive (the project file is
 * followed live) or when the board is opened.  `openWindow` opens File > Export > MCAD Exchange.
 */
export function installMcadNotice(openWindow: (o: { review?: boolean; said?: Said }) => void): void {
  let file: unknown = null, board = "", up = 0, since = 0, tries = 0, from = "", back = returned;
  const show = (): void => {
    const ib = waitingInbox(), id = boardId(); if (!ib || openPart() || id !== board) return;
    const key = `${ib.date} ${ib.file}`, other = otherBoard(ib); from = ib.from;
    // changes for another board of the project: that board is opened, and says it again with Review
    toast(`${ib.from} sent ${count(ib.changes, "change")} to ${other || "this board"}. ${ib.changes === 1 ? "It waits" : "They wait"} for your review.`, 0,
      other ? { text: "Open", run: () => { up = 0; remember(id, key); openDocId(ib.doc as string); } } : { text: "Review", run: () => { up = 0; remember(id, key); openWindow({ review: true }); } });
    const mine = up = E.toastN; since = Date.now();
    setTimeout(() => { if (up === mine) remember(id, key); }, 4000);   // seen: it was up long enough to be read
  };
  const look = (): void => {
    const s = store.get(), id = boardId();
    // another message took the bar at once: this one comes back after it
    if (up && s.toast && s.toast.id !== up) { const soon = Date.now() - since < 4000; up = 0; if (soon && tries++ < 3) setTimeout(show, (s.toast.ms || 4000) + 200); }
    if (E.proSettings === file && id === board) return;
    const doc = E.kdoc as (KDoc & { fpEditor?: boolean }) | null; if (!doc || doc.type !== "pcb" || doc.fpEditor || !id) return;
    file = E.proSettings; board = id; tries = 0;
    if (back) { const said = back; back = null; setTimeout(() => openWindow({ said }), 0); }
    openPart()?.projectChanged();
    if (E.viewOnly || !canWriteProject()) return;
    const ib = waitingInbox();
    if (!ib) { if (up) { up = 0; toast(`The changes from ${from} have been reviewed.`, 3000); } return; }
    const key = `${ib.date} ${ib.file}`; if (seen()[id] === key) return;
    if (openPart()) remember(id, key); else show();
  };
  store.subscribe(look); onProjectChanged(look); look();
}
