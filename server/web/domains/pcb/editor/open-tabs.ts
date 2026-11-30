// open-tabs.ts — tabs for the open sheets and boards, along the top of the canvas (open-tabs-model.ts holds the
// rules).  Each schematic sheet or board of the PCB that is opened gets a tab: click one to go back to it, the ×
// (or a middle click) closes it, drag to reorder, right-click for Pin, Close Others and Close Tabs to the Right.
// Alt+Shift+PageDown / Alt+Shift+PageUp step through them.  The bar shows once two or more are open, and View >
// Show Open Tabs turns it off.  The list is each person's own, kept per project in the browser.
import { popupMenu } from "../dialogs/dom";
import { addTab, closeOthers, closeRight, closeTab, moveTab, parseTabs, pruneTabs, stepTab, togglePin, type OpenTab } from "./open-tabs-model";

interface Doc { docId: string; docType: string; path: string }
interface Host { docs(): Doc[]; current(): string | null; open(doc: Doc): void; projectId(): string | null }
let host: Host | null = null;
let tabs: OpenTab[] = [];
let forProject: string | null = null;
let bar: HTMLDivElement | null = null;
const SHOW_KEY = "kc.openTabs.show";

/** doc.ts wires the bar to the open project (it cannot import doc.ts: doc.ts calls in here). */
export function setOpenTabsHost(h: Host): void { host = h; }
export function openTabsShown(): boolean { try { return localStorage.getItem(SHOW_KEY) !== "0"; } catch { return true; } }
export function toggleOpenTabs(): boolean { const on = !openTabsShown(); try { localStorage.setItem(SHOW_KEY, on ? "1" : "0"); } catch { /* private window */ } draw(); return on; }
const storeKey = (p: string): string => "kc.openTabs." + p;
function load(): void {
  const p = host && host.projectId(); if (p === forProject) return;
  forProject = p; let raw: string | null = null; try { raw = p ? localStorage.getItem(storeKey(p)) : null; } catch { raw = null; }
  tabs = parseTabs(raw);
}
function save(): void { if (!forProject) return; try { localStorage.setItem(storeKey(forProject), JSON.stringify(tabs)); } catch { /* private window */ } }
/** The open tabs (for get_selection's presence and the tests). */
export function openTabs(): readonly OpenTab[] { return tabs; }

/** A sheet or board was opened: give it a tab. */
export function noteOpenedDoc(doc: Doc, title: string): void {
  if (doc.docType !== "kicad_sch" && doc.docType !== "kicad_pcb") { draw(); return; }
  load();
  tabs = addTab(tabs, { docId: doc.docId, title, kind: doc.docType === "kicad_pcb" ? "pcb" : "sch" }, prevActive);
  prevActive = doc.docId;
  if (host) { const ids = new Set(host.docs().map((d) => d.docId)); tabs = pruneTabs(tabs, (id) => ids.has(id)); }
  save(); draw();
}
/** The tab open before this one: a new tab goes right after it. */
let prevActive: string | null = null;

function go(docId: string | null): void {
  if (!docId || !host || docId === host.current()) return;
  const d = host.docs().find((x) => x.docId === docId); if (d) host.open(d);
}
function close(docId: string): void {
  const r = closeTab(tabs, docId, host ? host.current() : null);
  tabs = r.list; save(); draw(); go(r.next);
}

let dragId: string | null = null;
function draw(): void {
  if (typeof document === "undefined") return;
  const stage = document.getElementById("stage"); if (!stage) return;
  const cur = host ? host.current() : null;
  const show = openTabsShown() && tabs.length > 1 && !!cur && tabs.some((t) => t.docId === cur);
  if (!show) { if (bar) bar.style.display = "none"; return; }
  if (!bar) {
    bar = document.createElement("div"); bar.className = "kc-open-tabs"; bar.dataset.k = "open-tabs"; bar.setAttribute("role", "tablist"); bar.setAttribute("aria-label", "Open sheets and boards");
    Object.assign(bar.style, { position: "absolute", left: "0", right: "0", top: "0", height: "26px", display: "flex", alignItems: "stretch", gap: "1px", zIndex: "7", overflowX: "auto", overflowY: "hidden",
      background: "color-mix(in srgb, var(--panel) 92%, transparent)", borderBottom: "1px solid var(--line)", font: "var(--fs-xs, 12px)/1 var(--font)", scrollbarWidth: "none" });
    stage.appendChild(bar);
  }
  bar.style.display = "flex";
  const els = tabs.map((t, i) => {
    const on = t.docId === cur;
    const el = document.createElement("div");
    el.setAttribute("role", "tab"); el.setAttribute("aria-selected", on ? "true" : "false"); el.dataset.tab = t.docId; el.draggable = true; el.title = t.title + (t.kind === "pcb" ? " (board)" : " (schematic sheet)");
    Object.assign(el.style, { display: "flex", alignItems: "center", gap: "6px", padding: "0 6px 0 10px", cursor: "default", whiteSpace: "nowrap", userSelect: "none", color: on ? "var(--ink)" : "var(--ink-2)",
      background: on ? "var(--bg, var(--panel-2))" : "transparent", borderRight: "1px solid var(--line)", boxShadow: on ? "inset 0 -2px 0 var(--accent, var(--ink))" : "none" });
    const icon = document.createElement("span"); icon.textContent = t.kind === "pcb" ? "▦" : "≋"; icon.setAttribute("aria-hidden", "true"); icon.style.color = "var(--ink-3)";
    const label = document.createElement("span"); label.textContent = (t.pinned ? "📌 " : "") + t.title;
    const x = document.createElement("button"); x.type = "button"; x.textContent = "×"; x.title = "Close tab"; x.dataset.k = "open-tab-close"; x.setAttribute("aria-label", "Close " + t.title);
    Object.assign(x.style, { border: "none", background: "transparent", color: "var(--ink-3)", cursor: "pointer", padding: "0 2px", font: "inherit", visibility: t.pinned ? "hidden" : "visible" });
    x.addEventListener("click", (ev) => { ev.stopPropagation(); close(t.docId); });
    el.append(icon, label, x);
    el.addEventListener("click", () => go(t.docId));
    el.addEventListener("auxclick", (ev) => { if (ev.button === 1 && !t.pinned) { ev.preventDefault(); close(t.docId); } });
    el.addEventListener("mousedown", (ev) => { ev.stopPropagation(); if (ev.button === 1) ev.preventDefault(); });
    el.addEventListener("contextmenu", (ev) => {
      ev.preventDefault(); ev.stopPropagation();
      popupMenu(ev.clientX, ev.clientY, [
        { label: t.pinned ? "Unpin Tab" : "Pin Tab", run: () => { tabs = togglePin(tabs, t.docId); save(); draw(); } },
        { label: "Close", run: () => close(t.docId) },
        { label: "Close Others", run: () => { tabs = closeOthers(tabs, t.docId); save(); draw(); go(t.docId); } },
        { label: "Close Tabs to the Right", run: () => { tabs = closeRight(tabs, t.docId); save(); draw(); if (cur && !tabs.some((x) => x.docId === cur)) go(t.docId); } },
      ]);
    });
    el.addEventListener("dragstart", (ev) => { dragId = t.docId; if (ev.dataTransfer) { ev.dataTransfer.effectAllowed = "move"; ev.dataTransfer.setData("text/plain", t.title); } });
    el.addEventListener("dragover", (ev) => { if (dragId) { ev.preventDefault(); } });
    el.addEventListener("drop", (ev) => { if (!dragId) return; ev.preventDefault(); tabs = moveTab(tabs, dragId, i); dragId = null; save(); draw(); });
    el.addEventListener("dragend", () => { dragId = null; });
    return el;
  });
  bar.replaceChildren(...els);
  const active = bar.querySelector('[aria-selected="true"]') as HTMLElement | null;
  if (active && typeof active.scrollIntoView === "function") active.scrollIntoView({ block: "nearest", inline: "nearest" });
}

/** Alt+Shift+PageDown / PageUp: the next / previous open tab. */
export function stepOpenTab(dir: number): boolean {
  if (tabs.length < 2 || !host) return false;
  go(stepTab(tabs, host.current(), dir)); return true;
}
// A press on the bar is the bar's, not the canvas's: the stage's own pointerdown listeners (selection, panning,
// pointer capture) would otherwise take it, and the capture retargets the click to the stage so no tab ever switches.
if (typeof window !== "undefined") window.addEventListener("pointerdown", (ev) => {
  const t = ev.target as Element | null;
  if (t && t.closest && t.closest(".kc-open-tabs")) ev.stopPropagation();
}, true);
if (typeof window !== "undefined") window.addEventListener("keydown", (ev) => {
  if (!ev.altKey || !ev.shiftKey || ev.ctrlKey || ev.metaKey || (ev.key !== "PageDown" && ev.key !== "PageUp")) return;
  if (stepOpenTab(ev.key === "PageDown" ? 1 : -1)) { ev.preventDefault(); ev.stopPropagation(); }
}, true);
