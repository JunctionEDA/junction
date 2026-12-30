import { netLabel } from "../../../platform/review/names";
import { askConfirm } from "../../../shared/components/msgbox";
// comments.ts — design review threads on the open document.
//
// A thread is pinned to a part or any other item (by uuid), to a net (by name), or to a bare spot.
// A pinned thread follows what it is pinned to: its bubble is drawn at the item wherever the item is
// now, opening it selects the part or highlights the net, and when the item is deleted the thread
// stays at the place it was started and says so.  The threads live on the server (REST) and reach
// every client over the document's socket; the canvas pins are SVG in the overlay, the open thread is
// the #cmtPanel card, and the Comments pane (components/panes/Comments.tsx) lists them from the store.
//
// A thread can also be pinned to nothing: about the project as a whole (it is on no document, and the
// same list shows whichever document is open), or about this document as a whole.  Neither has a pin,
// and its card opens in the corner of the canvas, where the view is.
import { state, store } from "./appstore";
import { keyName } from "../../../shared/keys";
import { NS } from "./dom";
import { clearAllSelection, selectItemId, selectionChanged } from "./gestures";
import { E } from "./state";
import { setTool } from "./tools";
import { ago, api, toast } from "./util";
import { applyView, cmtG, cmtPanel, docToView, mmH, mmW, mmX0, mmY0, pxPerMm, requestRender, setCrossHairCursorPosition, stage, world, worldMm } from "./view";
import { closeMark } from "../../../shared/components/kicon-dom";
import { focusScreenPoint } from "../dialogs/erc-rules";

export interface Anchor { kind: "item" | "net" | "document"; id: string; label: string; item?: string | null }
export interface CommentRow {
  /** projectId only on a thread about the project as a whole, whose docId is null */
  id: number; docId: string | null; projectId?: string | null; parentId: number | null; authorId: number; authorLogin: string;
  x: number; y: number; body: string; resolved: boolean; createdAt: string; editedAt?: string | null; anchor?: Anchor | null;
  /** a task (Altium's Tasks): who it is assigned to, its state and due date */
  task?: Task | null;
}
export interface Task { state: "todo" | "in_progress" | "done"; assigneeId?: number | null; assignee?: string | null; due?: string | null }
export const TASK_STATES: [Task["state"], string][] = [["todo", "To do"], ["in_progress", "In progress"], ["done", "Done"]];

/** Jira issues linked to the project's threads (server/src/jira.rs), cached per project for a minute. */
interface JiraLink { key: string; url: string; summary: string; status: string; commentId: number | null }
let jiraFor: { id: string; at: number; links: Promise<{ connected: boolean; links: JiraLink[] } | null> } | null = null;
function jiraLinks(projectId: string, fresh = false): Promise<{ connected: boolean; links: JiraLink[] } | null> {
  if (fresh || !jiraFor || jiraFor.id !== projectId || Date.now() - jiraFor.at > 60_000)
    jiraFor = { id: projectId, at: Date.now(), links: request(`/api/projects/${projectId}/jira`).then((j) => j as { connected: boolean; links: JiraLink[] }, () => null) };
  return jiraFor.links;
}
/** The thread's Jira issues, and (editors, once the project's Jira secrets are set) make or link one. */
function jiraRow(root: CommentRow, thread: CommentRow[], write: boolean): HTMLElement {
  const row = el("div", "cmt-task cmt-jira"); row.dataset.jira = "";
  const pid = project()?.projectId as string | undefined;
  if (!pid) return row;
  const fill = (fresh: boolean) => void jiraLinks(pid, fresh).then((j) => {
    row.replaceChildren();
    if (!j) return;
    const mine = j.links.filter((l) => l.commentId === root.id);
    if (!mine.length && !(write && j.connected)) return;
    row.appendChild(el("span", "lbl", "Jira"));
    for (const l of mine) {
      const a = el("a", "cmt-jira-key", l.status ? `${l.key} · ${l.status}` : l.key) as HTMLAnchorElement;
      a.href = l.url; a.target = "_blank"; a.rel = "noreferrer"; a.title = l.summary; a.dataset.jiraKey = l.key; row.appendChild(a);
    }
    if (!write || !j.connected) return;
    const make = el("button", "btn sm", "Create issue"); make.type = "button"; make.dataset.jiraCreate = "";
    make.addEventListener("click", () => {
      make.disabled = true;
      const summary = root.body.split("\n")[0].slice(0, 200);
      const description = thread.map((c) => `${c.authorLogin}: ${c.body}`).join("\n\n");
      void call(`/api/projects/${pid}/jira/issues`, "POST", { summary, description, commentId: root.id }).then(() => fill(true));
    });
    const link = el("button", "btn sm", "Link…"); link.type = "button";
    link.addEventListener("click", () => {
      const inp = el("input") as HTMLInputElement; inp.placeholder = "ABC-123"; inp.size = 9; inp.dataset.jiraKeyInput = "";
      const go = () => { const k = inp.value.trim(); if (k) void call(`/api/projects/${pid}/jira/link`, "POST", { key: k, commentId: root.id }).then(() => fill(true)); };
      inp.addEventListener("keydown", (ev) => { if (ev.key === "Enter") go(); ev.stopPropagation(); });
      link.replaceWith(inp); inp.focus();
    });
    row.append(make, link);
  });
  fill(false);
  return row;
}

/** The people a task can go to: the project's owner and members (cached per project). */
let peopleFor: { id: string; logins: Promise<string[]> } | null = null;
function people(projectId: string): Promise<string[]> {
  if (peopleFor && peopleFor.id === projectId) return peopleFor.logins;
  const logins = fetch(`/api/projects/${projectId}/members`, { credentials: "same-origin" }).then((r) => (r.ok ? r.json() : {})).then((j: { owner?: { login: string }; members?: { login: string }[] }) =>
    Array.from(new Set([...(j.owner ? [j.owner.login] : []), ...(j.members || []).map((m) => m.login)])).sort()).catch(() => [] as string[]);
  peopleFor = { id: projectId, logins }; return logins;
}

/** The thread's task row: Make task, or the assignee, state and due date with Remove task. */
function taskRow(root: CommentRow, write: boolean): HTMLElement {
  const row = el("div", "cmt-task"); row.dataset.task = root.task ? root.task.state : "";
  const t = root.task;
  if (!t) {
    if (write) { const b = el("button", "btn sm", "Make task"); b.type = "button"; b.dataset.makeTask = ""; b.addEventListener("click", () => { void call(`/api/comments/${root.id}`, "PATCH", { task: { state: "todo" } }); }); row.append(el("span", "lbl", "Task"), b); }
    return row;
  }
  const state = document.createElement("k-select") as unknown as HTMLSelectElement; state.dataset.taskState = ""; state.disabled = !write;
  for (const [v, l] of TASK_STATES) { const o = el("option", "", l) as HTMLOptionElement; o.value = v; o.selected = v === t.state; state.appendChild(o); }
  state.addEventListener("change", () => { void call(`/api/comments/${root.id}`, "PATCH", { task: { state: state.value } }); });
  const who = document.createElement("k-select") as unknown as HTMLSelectElement; who.dataset.taskAssignee = ""; who.disabled = !write;
  const none = el("option", "", "Unassigned") as HTMLOptionElement; none.value = ""; who.appendChild(none);
  if (t.assignee) { const o = el("option", "", t.assignee) as HTMLOptionElement; o.value = t.assignee; o.selected = true; who.appendChild(o); }
  const pid = project()?.projectId as string | undefined;
  if (pid && write) void people(pid).then((list) => { for (const l of list) if (l !== t.assignee) { const o = el("option", "", l) as HTMLOptionElement; o.value = l; who.appendChild(o); } });
  who.addEventListener("change", () => { void call(`/api/comments/${root.id}`, "PATCH", { task: { assignee: who.value } }); });
  const due = el("input") as HTMLInputElement; due.type = "date"; due.value = t.due || ""; due.dataset.taskDue = ""; due.disabled = !write;
  due.addEventListener("change", () => { void call(`/api/comments/${root.id}`, "PATCH", { task: { due: due.value } }); });
  row.append(el("span", "lbl", "Task"), state, who, due);
  if (write) { const x = el("button", "del", "Remove"); x.type = "button"; x.title = "Make it a plain comment again"; x.addEventListener("click", () => { void call(`/api/comments/${root.id}`, "PATCH", { clearTask: true }); }); row.appendChild(x); }
  return row;
}
type Mm = [number, number];
interface Me { id: number; login: string }
interface Draft { xNm: number; yNm: number; anchor: Anchor | null; body: string }

const comments = (): CommentRow[] => E.comments as CommentRow[];
/** the threads about the project as a whole */
const projectComments = (): CommentRow[] => E.projectComments as CommentRow[];
/** Every comment whose thread can open here: the document's and the project's. */
const openable = (): CommentRow[] => [...comments(), ...projectComments()];
/** Whether a thread is pinned to nothing: about the project, or about its document as a whole. */
const unpinned = (c: CommentRow): boolean => !!c.projectId || c.anchor?.kind === "document";
const kdoc = (): KDoc | null => E.kdoc as KDoc | null;
const IU = (): number => E.IU as number;
const me = (): Me | null => (state as unknown as { me: Me | null }).me;
const docId = (): string | null => { const id = (state as unknown as { docId: string | null }).docId; return id && !id.startsWith("board:") && !id.startsWith("lib:") ? id : null; };   // a board footprint's private copy (editor/fpedit.ts) has no comments of its own
const project = (): { projectId: string; ownerId?: number } | null => (state as unknown as { project: { projectId: string; ownerId?: number } | null }).project;
/** Who may write comments: the roles work publishes E.canComment; before it, anyone signed in. */
export const canComment = (): boolean => !!E.canComment;
const panel = cmtPanel as HTMLElement, pins = cmtG as SVGGElement, stageEl = stage as HTMLElement, worldEl = world as HTMLElement;
const request = api as (path: string, opts?: RequestInit) => Promise<unknown>;

let draft: Draft | null = null;
/** the net highlight this module put on the canvas for the open thread (cleared when the thread closes) */
let ownHighlight: Set<string> | null = null;

// ---------------------------------------------------------------- what a thread is pinned to
const PARTS = new Set(["symbol", "footprint", "sheet"]);

export function describe(it: KItem): string {
  if (it.ref) return it.ref;
  if (it.name) return it.name;
  const names = (CollabTools.props && (CollabTools.props as unknown as { KIND_NAMES?: Record<string, string> }).KIND_NAMES) || {};
  const kind = names[it.kind] || it.kind.replace(/^gr_/, "").replace(/_/g, " ").replace(/^./, (c) => c.toUpperCase());
  const text = /label|text/.test(it.kind) ? KiCadCanvas.str(it.node[1]) : "";
  return text ? `${kind} ${text.length > 24 ? text.slice(0, 23) + "…" : text}` : kind;
}

/** The net an item is on, with the items of that net on this document; null when it has none. */
export function netOfItem(it: KItem, near?: Mm): { name: string; ids: string[] } | null {
  const d = kdoc(); if (!d) return null;
  if (d.type === "pcb") {
    let name = "";
    if (it.kind === "footprint") {
      if (!near) return null;
      const pad = (KiCadCanvas.padAt as (doc: KDoc, x: number, y: number) => { item: KItem; pad: SNode | null; netName?: string } | null)(d, near[0], near[1]);
      if (pad && pad.item === it) name = pad.netName || (pad.pad ? (KiCadCanvas.netNameOf as (doc: KDoc, n: SNode) => string)(d, pad.pad) : "");
    } else name = (KiCadCanvas.netNameOf as (doc: KDoc, n: SNode) => string)(d, it.node);
    return name ? { name, ids: boardNetIds(name) } : null;
  }
  const sch = CollabTools.sch; if (!sch || !/^(wire|bus|junction|label|global_label|hierarchical_label|bus_entry)$/.test(it.kind)) return null;
  let ids: string[];
  try { ids = Array.from(sch.netItems(d, it, near) as unknown as Iterable<string>); } catch { return null; }
  if (!ids.length) return null;
  return { name: schNetName(ids), ids };
}
function boardNetIds(name: string): string[] {
  const d = kdoc(), out: string[] = []; if (!d) return out;
  const netNameOf = KiCadCanvas.netNameOf as (doc: KDoc, n: SNode) => string;
  for (const it of d.items.values()) if ((it.kind === "segment" || it.kind === "arc" || it.kind === "via" || it.kind === "zone") && netNameOf(d, it.node) === name) out.push(it.id);
  return out;
}
/** A sheet's name for a net, as KiCad derives it: a global label, a hierarchical one, a local one, else a part. */
function schNetName(ids: string[]): string {
  const d = kdoc(); if (!d) return "";
  const items = ids.map((id) => d.items.get(id)).filter((x): x is KItem => !!x);
  for (const kind of ["global_label", "hierarchical_label", "label"]) { const l = items.find((it) => it.kind === kind); if (l) return KiCadCanvas.str(l.node[1]); }
  const sym = items.find((it) => it.kind === "symbol" && it.ref && !it.ref.startsWith("#"));
  return sym ? `Net-(${sym.ref})` : "unnamed net";
}
/** The items of a net anchor on the open document. */
export function netIds(a: Anchor): string[] {
  const d = kdoc(); if (!d) return [];
  if (d.type === "pcb") return boardNetIds(a.id);
  const sch = CollabTools.sch; if (!sch) return [];
  const from = (a.item && d.items.get(a.item)) || Array.from(d.items.values()).find((it) => /label$/.test(it.kind) && KiCadCanvas.str(it.node[1]) === a.id);
  if (!from) return [];
  try { return Array.from(sch.netItems(d, from) as unknown as Iterable<string>); } catch { return []; }
}

/** Where a thread's bubble goes now (mm), and whether what it is pinned to still exists. */
export function pinOf(c: CommentRow): { x: number; y: number; found: boolean } {
  const d = kdoc(), sx = c.x / IU(), sy = c.y / IU(), a = c.anchor;
  if (!a || !d) return { x: sx, y: sy, found: true };
  const it = d.items.get(a.kind === "item" ? a.id : a.item || "");
  if (!it || !it.bbox) return { x: sx, y: sy, found: a.kind === "net" ? netIds(a).length > 0 : false };
  const b = it.bbox;
  if (a.kind === "item" && PARTS.has(it.kind)) return { x: b[2], y: b[1], found: true };   // a part: its top right corner, clear of the body
  // a track, a wire, a label: where the thread was started while that is still on the item, its middle after it moved
  const slack = 0.6;
  if (sx >= b[0] - slack && sx <= b[2] + slack && sy >= b[1] - slack && sy <= b[3] + slack) return { x: sx, y: sy, found: true };
  return { x: (b[0] + b[2]) / 2, y: (b[1] + b[3]) / 2, found: true };
}

/** The threads pinned to an item (open ones), for the right-click menu. */
export function threadsOnItem(id: string): CommentRow[] {
  return comments().filter((c) => !c.parentId && !c.resolved && c.anchor && ((c.anchor.kind === "item" && c.anchor.id === id) || (c.anchor.kind === "net" && c.anchor.item === id)));
}

// ---------------------------------------------------------------- store
export function renderThreads(): void { store.set({ comments: comments().slice() }); }

export async function loadComments(): Promise<void> {
  const id = docId(); if (!id) return;
  try { E.comments = ((await request(`/api/docs/${id}/comments?all=true`)) as { comments?: CommentRow[] }).comments || []; } catch { E.comments = []; }
  if (docId() !== id) return;
  drawComments(); renderThreads();
  void loadProjectComments();
  // a thread asked for before its document was open (the Comments pane's other sheets, a link)
  const want = E.pendingThread as number | null;
  if (want !== null && want !== undefined) { E.pendingThread = null; if (comments().some((c) => c.id === want)) openThreadAction(want); }
}

let projectLoad = 0;
/** The threads about the project as a whole and those on its other documents, for the Comments pane. */
export async function loadProjectComments(): Promise<void> {
  const p = project(); if (!p) return;
  const n = ++projectLoad;
  try {
    const j = (await request(`/api/projects/${p.projectId}/comments`)) as { comments: CommentRow[]; docs: { docId: string; path: string }[] };
    if (n !== projectLoad) return;
    const others = j.docs.filter((d) => d.docId !== docId()).map((d) => ({ docId: d.docId, path: d.path, comments: j.comments.filter((c) => c.docId === d.docId) })).filter((d) => d.comments.length);
    E.projectComments = j.comments.filter((c) => c.projectId);
    store.set({ otherComments: others, projectComments: projectComments().slice() });
  } catch { E.projectComments = []; store.set({ otherComments: [], projectComments: [] }); }
}

/** A list of comments after one of them was added, changed or deleted (a deleted thread takes its replies with it). */
function withNews(list: CommentRow[], action: string | undefined, c: CommentRow): CommentRow[] {
  if (action === "deleted") return list.filter((x) => x.id !== c.id && x.parentId !== c.id);
  if (action === "updated") return list.map((x) => (x.id === c.id ? c : x));
  return action === "added" && !list.some((x) => x.id === c.id) ? [...list, c] : list;
}
/** The open thread's card after news: drawn again, or closed when the thread is gone. */
function refreshThread(): void {
  if (E.openThread === null) return;
  if (!openable().some((x) => x.id === E.openThread)) closeThread();
  else if (!panel.querySelector("textarea.editing")) showThread(E.openThread as number, true);   // an edit in progress is not thrown away
}

/** News of a thread that is pinned to nothing: about the project, about this document, or about another one of it. */
export function noteProjectCommentMsg(msg: { comment?: { action?: string; comment?: CommentRow } }): void {
  const c = msg.comment || {}, inner = c.comment; if (!inner) return;
  if (inner.docId && inner.docId === docId()) { noteCommentMsg(msg); return; }
  if (inner.projectId) {
    E.projectComments = withNews(projectComments(), c.action, inner);
    store.set({ projectComments: projectComments().slice() });
    refreshThread();
    return;
  }
  const others = (store.get().otherComments || []) as { docId: string; path: string; comments: CommentRow[] }[];
  // the first thread of a document that had none: its name is in the list the server gives
  if (!others.some((d) => d.docId === inner.docId)) { if (c.action === "added") void loadProjectComments(); return; }
  store.set({ otherComments: others.map((d) => (d.docId === inner.docId ? { ...d, comments: withNews(d.comments, c.action, inner) } : d)).filter((d) => d.comments.length) });
}

export function noteCommentMsg(msg: { comment?: { action?: string; comment?: CommentRow } }): void {
  const c = msg.comment || {}, inner = c.comment; if (!inner) return;
  E.comments = withNews(comments(), c.action, inner);
  drawComments(); renderThreads();
  refreshThread();
}

// ---------------------------------------------------------------- canvas pins
function svg<K extends keyof SVGElementTagNameMap>(tag: K, attrs: Record<string, string | number>): SVGElementTagNameMap[K] {
  const el = document.createElementNS(NS as string, tag) as SVGElementTagNameMap[K];
  for (const k of Object.keys(attrs)) el.setAttribute(k, String(attrs[k]));
  return el;
}

export function drawComments(): void {
  pins.replaceChildren();
  if (!kdoc() && !comments().length) return;
  const s = (pxPerMm as () => number)();
  const list = comments();
  for (const c of list) {
    if (c.parentId || c.resolved || unpinned(c)) continue;   // resolved threads leave the canvas; the Comments pane still lists them
    const p = pinOf(c), r = 9 / s, open = E.openThread === c.id;
    const g = svg("g", { cursor: "pointer", "data-thread": c.id, "data-anchor": c.anchor ? c.anchor.kind : "spot" });
    const fill = p.found ? "#ffb43a" : "#8a939c";
    if (open) g.appendChild(svg("circle", { cx: p.x, cy: p.y, r: r + 3.5 / s, fill: "none", stroke: "#4d7fc4", "stroke-width": 2 / s }));
    // a part or item pin is a round bubble, a net pin a rounded square, so the two read apart at a glance
    if (c.anchor && c.anchor.kind === "net") g.appendChild(svg("rect", { x: p.x - r, y: p.y - r, width: 2 * r, height: 2 * r, rx: 3 / s, fill, stroke: "#001023", "stroke-width": 1.5 / s }));
    else g.appendChild(svg("circle", { cx: p.x, cy: p.y, r, fill, stroke: "#001023", "stroke-width": 1.5 / s }));
    const glyph = svg("text", { x: p.x, y: p.y + 3.4 / s, "text-anchor": "middle", fill: "#001023", "font-size": 10 / s, "font-family": "system-ui, sans-serif", "font-weight": 700 });
    glyph.textContent = String(list.filter((x) => x.id === c.id || x.parentId === c.id).length);
    g.appendChild(glyph);
    const title = svg("title", {}); title.textContent = `${c.anchor ? c.anchor.label + ": " : ""}${c.body.slice(0, 80)}`; g.appendChild(title);
    g.addEventListener("pointerdown", (ev) => ev.stopPropagation());
    g.addEventListener("click", (ev) => { ev.stopPropagation(); showThread(c.id); });
    pins.appendChild(g);
  }
}

export function centerOn(xMm: number, yMm: number): void {
  const w = worldEl.clientWidth, h = (w * mmH()) / mmW();
  const v = docToView(xMm, yMm);   // where the flipped or turned view draws it
  E.panX = stageEl.clientWidth / 2 - ((v[0] - mmX0()) / mmW()) * w * E.zoom;
  E.panY = stageEl.clientHeight / 2 - ((v[1] - mmY0()) / mmH()) * h * E.zoom;
  applyView();
}

/**
 * EDA_DRAW_FRAME::FocusOnLocation( pos, allowScroll ): the view is centred on the point only when it is near the edge
 * of the viewport, off it, or under one of the dialogs (their client rectangles), and then onto the area the dialogs
 * leave free; the zoom is kept.
 */
export function focusOnLocation(xMm: number, yMm: number, allowScroll: boolean, dialogs: { left: number; top: number; width: number; height: number }[] = []): void {
  focusView(xMm, yMm, allowScroll, dialogs);
  setCrossHairCursorPosition(xMm, yMm);   // SetCrossHairCursorPosition( aPos ), scrolled or not
}
function focusView(xMm: number, yMm: number, allowScroll: boolean, dialogs: { left: number; top: number; width: number; height: number }[]): void {
  if (!allowScroll) return;
  const w = worldEl.clientWidth, h = (w * mmH()) / mmW(), sr = stageEl.getBoundingClientRect();
  const sx = E.panX + ((xMm - mmX0()) / mmW()) * w * E.zoom, sy = E.panY + ((yMm - mmY0()) / mmH()) * h * E.zoom;
  const to = focusScreenPoint([sx, sy], { w: stageEl.clientWidth, h: stageEl.clientHeight }, dialogs.map((r) => ({ x: r.left - sr.left, y: r.top - sr.top, w: r.width, h: r.height })));
  if (!to) return;
  E.panX += to[0] - sx; E.panY += to[1] - sy;
  applyView();
}

function panelAt(xMm: number, yMm: number): void {
  const wr = worldEl.getBoundingClientRect(), sr = stageEl.getBoundingClientRect();
  const v = docToView(xMm, yMm);
  const px = wr.left - sr.left + ((v[0] - mmX0()) / mmW()) * wr.width;
  const py = wr.top - sr.top + ((v[1] - mmY0()) / mmH()) * wr.height;
  panel.classList.add("open"); panel.style.bottom = "";
  const pw = panel.offsetWidth || 320, ph = panel.offsetHeight || 200;
  // beside the pin, on whichever side has the room
  const left = px + 16 + pw <= sr.width ? px + 16 : Math.max(8, px - 16 - pw);
  panel.style.left = Math.max(8, Math.min(left, sr.width - pw - 8)) + "px";
  panel.style.top = Math.max(8, Math.min(py - 14, sr.height - ph - 8)) + "px";
}

/** The card of a thread that is pinned to nothing: in the bottom corner of the canvas on the Comments pane's side,
 *  growing upwards, without moving the view.  (The top is where the infobar comes down.) */
function panelInCorner(): void {
  panel.classList.add("open");
  const sr = stageEl.getBoundingClientRect(), pane = document.querySelector("[data-project-comments]")?.getBoundingClientRect();
  const left = !!pane && pane.width > 0 && pane.left < sr.left;
  panel.style.left = (left ? 16 : Math.max(8, sr.width - (panel.offsetWidth || 320) - 16)) + "px";
  panel.style.top = "auto"; panel.style.bottom = "16px";
}

// ---------------------------------------------------------------- the thread card
function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag); if (cls) e.className = cls; if (text !== undefined) e.textContent = text; return e;
}
function chip(a: Anchor | null | undefined, found: boolean, onClick?: () => void): HTMLElement {
  const label = a ? (a.kind === "net" ? `Net ${a.label || a.id}` : a.label || "Item") : "On the sheet";
  const c = el(onClick ? "button" : "span", `cmt-anchor ${a ? a.kind : "spot"}${found ? "" : " gone"}`);
  if (onClick) { (c as HTMLButtonElement).type = "button"; c.addEventListener("click", onClick); }
  c.appendChild(el("i")); c.appendChild(document.createTextNode(label));
  c.title = !a ? "Pinned to a place on the sheet" : !found ? `${label} is no longer on this ${E.DOC_TYPE === "kicad_sch" ? "sheet" : "board"}` : a.kind === "net" ? "Highlight this net" : "Select this item";
  c.dataset.anchor = a ? a.kind : "spot";
  return c;
}
/** What an unpinned thread is about, where a pinned one names its part or net. */
function wholeChip(c: CommentRow): HTMLElement {
  const of = c.projectId ? "The whole project" : E.DOC_TYPE === "kicad_sch" ? "The whole sheet" : "The whole board";
  const chip = el("span", "cmt-anchor whole"); chip.appendChild(el("i")); chip.appendChild(document.createTextNode(of));
  chip.title = "Not pinned to a place"; chip.dataset.anchor = c.projectId ? "project" : "document";
  return chip;
}
function head(of: HTMLElement, stateText: string): HTMLElement {
  const h = el("div", "cmt-head");
  h.appendChild(of);
  if (stateText) h.appendChild(el("span", "cmt-state", stateText));
  const x = el("button", "cmt-x"); x.appendChild(closeMark()); x.type = "button"; x.title = "Close"; x.id = "closeBtn"; x.addEventListener("click", closeThread);
  h.appendChild(x);
  return h;
}
function submitOnCtrlEnter(ta: HTMLTextAreaElement, go: () => void): void {
  ta.addEventListener("keydown", (ev) => { if (ev.key === "Enter" && (ev.ctrlKey || ev.metaKey)) { ev.preventDefault(); go(); } ev.stopPropagation(); });
}
async function call(path: string, method: string, body?: unknown): Promise<boolean> {
  try { await request(path, { method, body: body === undefined ? undefined : JSON.stringify(body) }); return true; }
  catch (e) { toast(`That did not go through: ${(e as Error).message.replace(/^\d+ /, "").slice(0, 120)}`, 4000); return false; }
}

/** Select the part a thread is about, or highlight its net. */
function focusAnchor(c: CommentRow): void {
  const d = kdoc(), a = c.anchor; if (!d || !a) return;
  if (a.kind === "net") {
    const ids = netIds(a);
    if (ids.length) { ownHighlight = new Set(ids); E.highlightIds = ownHighlight; requestRender(); }
    return;
  }
  if (!d.items.has(a.id)) return;
  clearAllSelection(false); selectItemId(a.id); selectionChanged();
}
function dropHighlight(): void {
  if (ownHighlight && E.highlightIds === ownHighlight) { E.highlightIds = null; requestRender(); }
  ownHighlight = null;
}

export function closeThread(): void {
  panel.classList.remove("open"); panel.replaceChildren();
  const had = E.openThread !== null || !!draft;
  E.openThread = null; draft = null; dropHighlight();
  if (had) { drawComments(); store.set({ openThread: null }); }
}

export function showThread(rootId: number, keepPlace = false): void {
  const list = openable(), root = list.find((c) => c.id === rootId);
  if (!root) { closeThread(); return; }
  const loose = unpinned(root);
  const was = E.openThread; E.openThread = rootId; draft = null;
  const p = loose ? { x: 0, y: 0, found: true } : pinOf(root), user = me(), owner = project()?.ownerId, write = canComment();
  const thread = [root, ...list.filter((c) => c.parentId === rootId)];
  panel.replaceChildren();
  panel.dataset.thread = String(rootId);
  panel.appendChild(head(loose ? wholeChip(root) : chip(root.anchor, p.found, root.anchor && p.found ? () => { focusAnchor(root); centerOn(p.x, p.y); } : undefined), root.resolved ? "resolved" : ""));

  if (root.anchor && !p.found) {
    const what = root.anchor.kind === "net" ? `Net ${root.anchor.label || root.anchor.id}` : root.anchor.label || "The item";
    panel.appendChild(el("div", "cmt-gone", `${what} is no longer on this ${E.DOC_TYPE === "kicad_sch" ? "sheet" : "board"}. The thread stays where it was.`));
  }
  panel.appendChild(taskRow(root, write));
  panel.appendChild(jiraRow(root, thread, write));
  const listEl = el("div", "cmt-list");
  for (const c of thread) {
    const item = el("div", "cmt-item"); item.dataset.comment = String(c.id);
    const meta = el("div", "meta"); meta.appendChild(el("b", "", c.authorLogin)); meta.appendChild(el("span", "", ago(c.createdAt) + (c.editedAt ? " · edited" : "")));
    const body = el("div", "cbody", c.body);
    if (write && user && (c.authorId === user.id || owner === user.id)) {
      const acts = el("span", "acts");
      if (c.authorId === user.id) {
        const edit = el("button", "", "Edit"); edit.type = "button"; edit.dataset.edit = "";
        edit.addEventListener("click", () => {
          const ta = el("textarea", "editing"); ta.value = c.body; ta.rows = 3; ta.dataset.editText = "";
          const row = el("div", "row"), save = el("button", "btn sm primary", "Save"), cancel = el("button", "btn sm", "Cancel");
          save.type = "button"; cancel.type = "button"; save.dataset.editSave = "";
          const done = async () => { const text = ta.value.trim(); if (!text) return; if (text === c.body || (await call(`/api/comments/${c.id}`, "PATCH", { body: text }))) showThread(rootId, true); };
          save.addEventListener("click", () => { void done(); }); cancel.addEventListener("click", () => showThread(rootId, true));
          submitOnCtrlEnter(ta, () => { void done(); });
          row.append(save, cancel); body.replaceWith(ta, row); acts.remove(); ta.focus();
        });
        acts.appendChild(edit);
      }
      const del = el("button", "del", "Delete"); del.type = "button";
      del.addEventListener("click", () => {
        const whole = c.id === rootId && thread.length > 1;
        void askConfirm("Delete Comment", whole ? "Delete this thread and its replies?" : "Delete this comment?", { ok: "Delete", danger: true })
          .then((yes) => { if (yes) void call(`/api/comments/${c.id}`, "DELETE"); });
      });
      acts.appendChild(del); meta.appendChild(acts);
    }
    item.append(meta, body); listEl.appendChild(item);
  }
  panel.appendChild(listEl);

  if (write) {
    const form = el("div", "cmt-form"), ta = el("textarea"); ta.id = "replyText"; ta.rows = 2; ta.placeholder = "Reply…";
    const row = el("div", "row"), reply = el("button", "btn sm primary", "Reply"), resolve = el("button", "btn sm", root.resolved ? "Reopen" : "Resolve");
    reply.type = "button"; reply.id = "replyBtn"; resolve.type = "button"; resolve.id = "resolveBtn";
    const send = async () => { const text = ta.value.trim(); if (!text) return; reply.disabled = true; if (await call(root.projectId ? `/api/projects/${root.projectId}/comments` : `/api/docs/${root.docId}/comments`, "POST", { body: text, parentId: rootId })) ta.value = ""; reply.disabled = false; };
    reply.addEventListener("click", () => { void send(); }); submitOnCtrlEnter(ta, () => { void send(); });
    resolve.addEventListener("click", () => { void call(`/api/comments/${rootId}`, "PATCH", { resolved: !root.resolved }); });
    row.append(reply, resolve); form.append(ta, row); panel.appendChild(form);
  } else if (!user) {
    const form = el("div", "cmt-form"); form.appendChild(el("span", "hint", "Sign in to reply.")); panel.appendChild(form);
  }
  if (keepPlace && was === rootId) panel.classList.add("open"); else if (loose) panelInCorner(); else panelAt(p.x, p.y);
  listEl.scrollTop = listEl.scrollHeight;
  if (was !== rootId) { dropHighlight(); if (root.anchor && root.anchor.kind === "net") focusAnchor(root); drawComments(); store.set({ openThread: rootId }); }
}

/** Open a thread from the Comments pane: bring its pin into view first. */
export function openThreadAction(id: number): void {
  const c = openable().find((x) => x.id === id);
  if (!c) return;
  if (unpinned(c)) { showThread(c.id); return; }   // it is nowhere in particular: the view stays
  const p = pinOf(c);
  centerOn(p.x, p.y); showThread(c.id);
  if (c.anchor && c.anchor.kind === "item") focusAnchor(c);
}

/** A thread on another document of the project: open that document, then the thread. */
export function openThreadOnDoc(targetDoc: string, id: number): void {
  if (targetDoc === docId()) { openThreadAction(id); return; }
  E.pendingThread = id;
  const app = window.CollabApp; if (app) app.dispatch({ type: "openDoc", docId: targetDoc });
}

// ---------------------------------------------------------------- starting a thread
/** Start a thread about the project as a whole (the Comments pane's Project part); whether it went through. */
export async function commentOnProject(body: string): Promise<boolean> {
  const p = project(), text = body.trim(); if (!p || !text) return false;
  try {
    const made = (await request(`/api/projects/${p.projectId}/comments`, { method: "POST", body: JSON.stringify({ body: text }) })) as CommentRow;
    noteProjectCommentMsg({ comment: { action: "added", comment: made } });   // the socket says it too, unless it is down
    return true;
  } catch (e) { toast("Couldn't post: " + (e as Error).message.replace(/^\d+ /, "").slice(0, 120), 4000); return false; }
}

/** The card for a new thread at a place, pinned to `anchor` when there is one. */
export function startThread(mm: Mm, anchor: Anchor | null, body = ""): void {
  if (!canComment()) { toast(me() ? "You can view this project but not comment on it" : "Sign in to comment"); return; }
  closeThread();
  draft = { xNm: Math.round(mm[0] * IU()), yNm: Math.round(mm[1] * IU()), anchor, body };
  const d = draft;
  panel.replaceChildren(); delete panel.dataset.thread;
  panel.appendChild(head(chip(anchor, true), "new"));
  const form = el("div", "cmt-form"), ta = el("textarea"); ta.id = "newText"; ta.rows = 3; ta.value = body;
  ta.placeholder = anchor ? (anchor.kind === "net" ? `Say something about net ${anchor.label}…` : `Say something about ${anchor.label}…`) : "Say something about this spot…";
  const row = el("div", "row"), post = el("button", "btn sm primary", "Post"), cancel = el("button", "btn sm", "Cancel"), hint = el("span", "hint grow", `${keyName("Ctrl+Enter")} posts`);
  post.type = "button"; post.id = "postBtn"; cancel.type = "button"; cancel.id = "cancelBtn";
  const send = async () => {
    const text = ta.value.trim(); if (!text) { ta.focus(); return; }
    post.disabled = true;
    try {
      const made = (await request(`/api/docs/${docId()}/comments`, { method: "POST", body: JSON.stringify({ body: text, x: d.xNm, y: d.yNm, anchor: d.anchor || undefined }) })) as CommentRow;
      closeThread();
      if (made && typeof made.id === "number") { noteCommentMsg({ comment: { action: "added", comment: made } }); showThread(made.id); }
    } catch (e) { post.disabled = false; toast("Couldn't post: " + (e as Error).message.replace(/^\d+ /, "").slice(0, 120), 4000); }
  };
  post.addEventListener("click", () => { void send(); }); cancel.addEventListener("click", closeThread); submitOnCtrlEnter(ta, () => { void send(); });
  row.append(post, cancel, hint); form.append(ta, row); panel.appendChild(form);
  panelAt(mm[0], mm[1]);
  ta.focus(); ta.setSelectionRange(ta.value.length, ta.value.length);
  // started from a click on the canvas: the mousedown that follows focuses the canvas, and the words typed next
  // would run as hotkeys (E opened Properties), so take the focus back once that is over
  window.setTimeout(() => { if (ta.isConnected && document.activeElement !== ta) ta.focus(); }, 0);
}

/** What a comment started at `mm` would be pinned to: the part under it, else nothing. */
function anchorAt(mm: Mm): Anchor | null {
  const d = kdoc(); if (!d) return null;
  let id: string | null = null;
  try { id = KiCadCanvas.hitTest(d, mm[0], mm[1], 0.4); } catch { id = null; }
  const it = id ? d.items.get(id) : null;
  return it && PARTS.has(it.kind) ? { kind: "item", id: it.id, label: describe(it) } : null;
}

/** The comment tool: a click on a part pins the thread to it, a click elsewhere to the spot. */
export function placeComment(ev: { clientX: number; clientY: number }): void {
  (setTool as (t: string) => void)("select");
  const mm = (worldMm as (e: { clientX: number; clientY: number }) => Mm)(ev);
  startThread(mm, anchorAt(mm));
}

/** Comment on an item (the right-click menu, the Compare window). */
export function commentOnItem(id: string, mm?: Mm, body = ""): void {
  const d = kdoc(), it = d && d.items.get(id);
  if (!it) { if (mm) startThread(mm, null, body); return; }
  const b = it.bbox, at: Mm = mm || (b ? [(b[0] + b[2]) / 2, (b[1] + b[3]) / 2] : [it.x || 0, it.y || 0]);
  startThread(at, { kind: "item", id: it.id, label: describe(it) }, body);
}
/** Comment on the net of an item (a track, a wire, a pad under `mm`). */
export function commentOnNet(id: string, mm: Mm): void {
  const d = kdoc(), it = d && d.items.get(id); if (!it) return;
  const net = netOfItem(it, mm); if (!net) { toast("That item is not on a net"); return; }
  startThread(mm, { kind: "net", id: net.name, label: netLabel(net.name), item: it.kind === "footprint" ? null : it.id });
}

/** dispatch({ type: "commentOn" }): from the Compare window — an item of the open document, or a place. */
export function commentOnAction(a: { itemId?: string; at?: [number, number]; body?: string }): void {
  const d = kdoc(); if (!d) return;
  const at = a.at ? ([a.at[0], a.at[1]] as Mm) : undefined;
  if (a.itemId && d.items.has(a.itemId)) { const it = d.items.get(a.itemId) as KItem; const b = it.bbox; if (b) centerOn((b[0] + b[2]) / 2, (b[1] + b[3]) / 2); commentOnItem(a.itemId, undefined, a.body || ""); return; }
  if (at) { centerOn(at[0], at[1]); startThread(at, null, a.body || ""); }
}

