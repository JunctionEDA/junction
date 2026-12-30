// ui.ts — the Vendor Parts dialog: search LCSC, Mouser and DigiKey, look at a part's
// symbol and footprint, place it, and keep parts in saved libraries.
//
// Plain DOM on purpose: the dialog is its own small bundle (static/dist/parts.js) that
// works in the editor and on the project manager page alike, styled from the page's
// own colour variables.
import { api, ApiError, type Library, type LibraryItem, type LibrarySummary, type Part, type PartInfo, type Vendor } from "./api";
import { canPlace, drawFootprint, drawSymbol, missingDrawing } from "./preview";
import type { DesktopParts } from "./desktop";
import { quoteItems, summarize, type QuoteReply } from "./supply";
import { assignChanges, collect, fullCsv, jlcCsv, priceAt, totals, type BomLine } from "./bom";
import { findMatches, matchChanges, matchTarget, type MatchRow } from "./bom-match";
import { fillLifecycles, lifecycleOf, partHealth, riskCounts, riskText } from "./lifecycle";
import { alternateQuery, bomChecks, choiceText, parseChoices, rankAlternates, switchFields, CHOICES_FIELD, type BomCheck } from "./bom-checks";

const LIFE_HINT: Record<string, string> = { obsolete: "no longer made, pick another part", lastbuy: "end of life, pick another part", nrnd: "not recommended for new designs", discontinued: "this vendor no longer stocks it" };
import "../../../shared/components/kselect";   // <k-select>, the themed drop-down these use in place of <select>
import { closeMark, kicadIcon } from "../../../shared/components/kicon-dom";
import { popupMenu } from "../dialogs/dom";
import { hiddenSources, hiddenSourcesNow, showInSearchItems } from "../library/shown-sources";
import { defaultPartFilters, matchesPart, partFilterControl, selectedVendors } from "../library/part-filters";
import { vendorReplies } from "./vendor-search";

type Child = Node | string | null | undefined | false;
function h<K extends keyof HTMLElementTagNameMap>(tag: K, attrs?: Record<string, unknown> | null, ...kids: (Child | Child[])[]): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === null || v === undefined || v === false) continue;
    if (k === "class") el.className = String(v);
    else if (k.startsWith("on") && typeof v === "function") el.addEventListener(k.slice(2), v as EventListener);
    else if (k === "value") (el as HTMLInputElement).value = String(v);
    else if (v === true) el.setAttribute(k, "");
    else el.setAttribute(k, String(v));
  }
  for (const c of kids.flat()) if (c !== null && c !== undefined && c !== false) el.append(c);
  return el;
}

const CSS = `
.kp-back{position:fixed;inset:0;background:var(--scrim);z-index:200;display:flex;align-items:center;justify-content:center}
.kp{width:min(1120px,96vw);height:min(680px,92vh);background:var(--bench);color:var(--ink);border:1px solid var(--line);border-radius:var(--r-3);box-shadow:var(--shadow-dialog);display:flex;flex-direction:column;font:var(--fs-base)/1.4 var(--font);overflow:hidden}
.kp *{box-sizing:border-box}
.kp-head{display:flex;align-items:center;gap:2px;padding:6px 8px 0 10px;border-bottom:1px solid var(--line)}
.kp-title{font-weight:600;margin-right:14px;padding-bottom:6px}
.kp-tab{background:transparent;border:1px solid transparent;border-bottom:0;border-radius:var(--r-3) var(--r-3) 0 0;padding:5px 12px;cursor:pointer;color:var(--ink-2);margin-bottom:-1px}
.kp-tab:hover{color:var(--ink)}
.kp-tab.on{background:var(--paper);border-color:var(--line);color:var(--ink)}
.kp-recent-head{display:flex;align-items:center;gap:4px;padding:6px 8px}
.kp-x{margin-left:auto;background:transparent;border:0;font-size:18px;line-height:1;padding:2px 8px 8px;cursor:pointer;color:var(--ink-2)}
.kp-x:hover{color:var(--ink)}
.kp-body{flex:1;min-height:0;display:flex;background:var(--paper)}
.kp-main{flex:1;min-width:0;display:flex;flex-direction:column}
.kp-bar{display:flex;gap:6px;padding:8px 10px;align-items:center;border-bottom:1px solid var(--line);flex-wrap:wrap}
.kp input[type=text],.kp input[type=password],.kp k-select{background:var(--panel);border:1px solid var(--line);border-radius:var(--r-2);padding:5px 8px;color:var(--ink);font:inherit;min-width:0}
.kp input:focus,.kp k-select:focus-within{outline:0;border-color:var(--blue);box-shadow:0 0 0 1px var(--blue)}
.kp-btn{background:var(--panel);border:1px solid var(--line);border-radius:var(--r-2);min-height:var(--h-md);padding:4px 12px;font-weight:500;cursor:pointer;color:var(--ink);font:inherit;white-space:nowrap;text-decoration:none;display:inline-flex;align-items:center;gap:6px}
.kp-btn:hover{border-color:var(--line-2);background:var(--paper);text-decoration:none}
.kp-btn:disabled{opacity:.45;cursor:default}
.kp-btn.primary{background:var(--accent);border-color:var(--accent-2);color:var(--on-accent)}
.kp-btn.primary:hover{background:var(--accent-2);border-color:var(--accent-2)}
.kp-btn.danger{color:var(--err)}
.kp-btn.sm{min-height:var(--h-sm);padding:2px 8px;font-size:var(--fs-sm)}
.kp-list{flex:1;min-height:0;overflow:auto}
.kp-table{width:100%;border-collapse:collapse;font-size:12px}
.kp-table th{position:sticky;top:0;background:var(--bench);text-align:left;font-weight:500;color:var(--ink-2);padding:5px 8px;border-bottom:1px solid var(--line);white-space:nowrap;z-index:1}
.kp-table td{padding:5px 8px;border-bottom:1px solid var(--line);vertical-align:middle}
.kp-table tr.kp-row{cursor:pointer}
.kp-table tr.kp-row:hover td{background:var(--sel-soft)}
.kp-table tr.kp-row.on td{background:var(--sel)}
.kp-dim{color:var(--ink-2);margin-top:2px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:260px}
.kp-table tr.kp-nopart{cursor:default}
.kp-match .kp-dim{white-space:normal;overflow-wrap:anywhere;max-width:390px}
.kp-match .kp-dim.kp-fp{max-width:200px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.kp-match .kp-class{text-transform:capitalize}
.kp-match k-select{max-width:350px}
.kp-match .kp-bar>span{flex:1;color:var(--ink-2)}
.kp-mono{font-family:var(--mono,ui-monospace,monospace)}
.kp-num{text-align:right;white-space:nowrap;font-variant-numeric:tabular-nums}
.kp-desc{color:var(--ink-2);max-width:340px;overflow:hidden;text-overflow:ellipsis;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical}
.kp-badge{display:inline-block;vertical-align:middle;border-radius:var(--r-1);padding:0 5px;font-size:11px;line-height:15px;border:1px solid var(--line);color:var(--ink-2);white-space:nowrap}
.kp-badge.lcsc,.kp-badge.mouser,.kp-badge.farnell{border-color:var(--blue);color:var(--blue)}.kp-badge.digikey{border-color:var(--copper);color:var(--copper)}
.kp-badge.basic{border-color:var(--wire);color:var(--wire)}.kp-badge.preferred{border-color:var(--teal);color:var(--teal)}
.kp-badge.warn{border-color:var(--warn);color:var(--warn)}
.kp-empty{padding:28px 20px;color:var(--ink-2);text-align:center}
.kp-empty b{color:var(--ink);font-weight:500}
.kp-note{padding:6px 10px;font-size:12px;color:var(--ink-2);border-bottom:1px solid var(--line)}
.kp-note.err{color:var(--err)}.kp-note.warn{color:var(--warn)}
.kp-side{width:380px;flex:none;border-left:1px solid var(--line);background:var(--bench);display:flex;flex-direction:column;min-height:0}
.kp-detail{flex:1;min-height:0;overflow:auto;padding:10px 12px}
.kp-detail h3{margin:0;font-size:15px;font-weight:600;word-break:break-word}
.kp-sub{color:var(--ink-2);margin:2px 0 6px;display:flex;gap:6px;align-items:center;flex-wrap:wrap}
.kp-photo{display:flex;justify-content:center;align-items:center;margin:8px 0 0;border:1px solid var(--line);border-radius:var(--r-2);background:#fff;overflow:hidden}
.kp-photo img{display:block;max-width:100%;height:150px;object-fit:contain;cursor:zoom-in}
.kp-zoom img{max-width:min(90vw,800px);max-height:85vh;object-fit:contain;background:#fff;border-radius:var(--r-2)}
.kp-views{display:grid;grid-template-columns:1fr 1fr;gap:6px;margin:8px 0}
.kp-view{border:1px solid var(--line);border-radius:var(--r-2);overflow:hidden;background:var(--panel)}
.kp-view canvas{display:block;width:100%;height:172px;cursor:zoom-in}
.kp-zoom{position:fixed;inset:0;background:color-mix(in srgb,var(--canvas) 80%,transparent);z-index:210;display:flex;align-items:center;justify-content:center;cursor:zoom-out}
.kp-ask{position:fixed;inset:0;background:var(--scrim);z-index:220;display:flex;align-items:center;justify-content:center}
.kp-ask form{width:min(420px,92vw);background:var(--bench);color:var(--ink);border:1px solid var(--line);border-radius:var(--r-3);box-shadow:var(--shadow-dialog);padding:14px 16px;display:flex;flex-direction:column;gap:10px;animation:kp-in .12s ease-out}
.kp-ask b{font-size:14px}.kp-ask p{margin:0;color:var(--ink-2);font-size:12.5px;line-height:1.45}
.kp-ask input{background:var(--panel);color:var(--ink);border:1px solid var(--line);border-radius:var(--r-2);padding:6px 8px;font:inherit}
.kp-ask div{display:flex;justify-content:flex-end;gap:6px}
@keyframes kp-in{from{opacity:0;transform:translateY(6px)}to{opacity:1;transform:none}}
.kp-zoom canvas{width:min(820px,92vw);height:min(820px,88vh);border-radius:var(--r-3);border:1px solid var(--line)}
.kp-view div{font-size:11px;color:var(--ink-2);padding:2px 6px;border-top:1px solid var(--line);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.kp-facts{display:grid;grid-template-columns:auto 1fr;gap:2px 10px;font-size:12px;margin:8px 0}
.kp-facts dt{color:var(--ink-2)}.kp-facts dd{margin:0;word-break:break-word}
.kp-actions{display:flex;gap:6px;flex-wrap:wrap;padding:8px 12px;border-top:1px solid var(--line);background:var(--paper)}
.kp-libs{width:210px;flex:none;border-right:1px solid var(--line);background:var(--bench);display:flex;flex-direction:column;min-height:0}
.kp-lib{padding:6px 10px;cursor:pointer;border-bottom:1px solid var(--line)}
.kp-lib:hover{background:var(--sel-soft)}
.kp-lib.on{background:var(--sel)}
.kp-lib small{display:block;color:var(--ink-2);font-size:11px}
.kp-card{background:var(--panel);border:1px solid var(--line);border-radius:var(--r-3);padding:12px}
.kp-card h4{margin:0 0 4px;font-size:14px;display:flex;gap:8px;align-items:center}
.kp-card p{margin:0 0 8px;color:var(--ink-2);font-size:12px}
.kp-card label{display:block;font-size:12px;color:var(--ink-2);margin:6px 0 2px}
.kp-card input{width:100%}
.kp-spin{display:inline-block;width:12px;height:12px;border:2px solid var(--line);border-top-color:var(--blue);border-radius:50%;animation:kp-spin .7s linear infinite;vertical-align:-2px;margin-right:6px}
@keyframes kp-spin{to{transform:rotate(360deg)}}
.kp-ghost{position:fixed;display:none;align-items:center;justify-content:center;border:1.5px dashed #FF26E2;background:#FF26E214;color:#fff;font:11px var(--mono,monospace);pointer-events:none;z-index:150;text-shadow:0 0 3px #000}
`;

const money = (v: number, cur: string) => (cur && cur !== "USD" ? `${v.toFixed(v < 1 ? 4 : 2)} ${cur}` : "$" + v.toFixed(v < 0.1 ? 4 : v < 1 ? 3 : 2));
const stockText = (n: number | null) => (n === null || n === undefined ? "—" : n.toLocaleString("en-US"));
const errText = (e: unknown) => (e instanceof ApiError ? e.message : e instanceof Error ? e.message : String(e));

interface Opts { ctx?: ToolCtx | null; tab?: Tab; query?: string; desktop?: DesktopParts }

/**
 * A small question over the dialog, in place of the browser's prompt / confirm: resolves with the
 * text (or "" for a plain yes) on OK and null on Cancel or Escape.
 */
function ask(o: { title: string; text?: string; input?: string | null; placeholder?: string; ok?: string; danger?: boolean; cancel?: boolean }): Promise<string | null> {
  return new Promise((resolve) => {
    const input = o.input !== undefined && o.input !== null ? h("input", { type: "text", id: "kp-ask-input", value: o.input, placeholder: o.placeholder || "", autocomplete: "off", spellcheck: "false" }) : null;
    const done = (v: string | null) => { back.remove(); document.removeEventListener("keydown", key, true); resolve(v); };
    const key = (ev: KeyboardEvent) => { if (ev.key === "Escape") { ev.stopImmediatePropagation(); ev.preventDefault(); done(null); } };
    const form = h("form", { onsubmit: (ev: Event) => { ev.preventDefault(); done(input ? input.value : ""); } },
      h("b", null, o.title), o.text ? h("p", null, o.text) : null, input,
      h("div", null, o.cancel === false ? null : h("button", { class: "kp-btn", type: "button", id: "kp-ask-cancel", onclick: () => done(null) }, "Cancel"),
        h("button", { class: "kp-btn " + (o.danger ? "danger" : "primary"), type: "submit", id: "kp-ask-ok" }, o.ok || "OK")));
    const back = h("div", { class: "kp-ask", onmousedown: (ev: Event) => { if (ev.target === back) done(null); } }, form);
    document.body.appendChild(back); document.addEventListener("keydown", key, true);
    if (input) { input.focus(); input.select(); } else (form.querySelector("#kp-ask-ok") as HTMLElement).focus();
  });
}
const tell = (title: string, text?: string) => ask({ title, text, cancel: false });

type Tab = "search" | "libraries" | "bom";

/** "R1, R2, R3 +4" */
const refList = (refs: string[]) => (refs.length > 4 ? `${refs.slice(0, 3).join(", ")} +${refs.length - 3}` : refs.join(", "));

class PartsDialog {
  private root: HTMLElement; private bodyEl: HTMLElement; private tabs: Record<string, HTMLButtonElement> = {};
  private ctx: ToolCtx | null; private tab: Tab;
  private desktop?: DesktopParts;
  private quotes?: QuoteReply;
  private quoting = false;
  private vendors: Vendor[] = []; private libs: LibrarySummary[] = [];
  // search
  private filters = defaultPartFilters();
  private request?: AbortController;
  private searched = "";
  private searchRevision = 0;
  private review?: AbortController;
  private q = ""; private results: PartInfo[] | null = null; private searchErrors: { vendor: string; message: string }[] = []; private searching = false;
  // the parts this person placed lately (web and desktop), listed until a search runs
  private recent: PartInfo[] | null = null;
  // the part shown in the side pane
  private sel: { vendor: string; id: string; lib?: string } | null = null; private part: Part | null = null; private partErr = ""; private partLoading = false; private partSeq = 0;
  // libraries
  private lib: Library | null = null; private libBusy = ""; private libNote = "";
  // the bill of materials of the open document, and the line a search is looking for a part for
  private bom: BomLine[] | null = null; private boards = 1; private bomSheets = 1; private assign: { ids: string[]; refs: string[] } | null = null;
  // ActiveBOM-style checks and a line's alternates (bom-checks.ts)
  private showChecks = true; private alts: { line: BomLine; rows: (PartInfo & { why: string; unit: number | null })[] | null; err: string; busy: string } | null = null;
  // an open drop-down list takes the first Escape
  private onKey = (ev: KeyboardEvent) => {
    if (ev.key === "Escape" && document.querySelector(".kd-pop")) return;
    if (ev.key === "Escape" && !ev.defaultPrevented && !document.querySelector(".kp-ask") && !(ev.target as HTMLElement | null)?.closest?.("[data-popup-open]")) { ev.stopPropagation(); this.close(); return; }
    // The dialog is modal: a key pressed while the focus is still on the page behind it (the menu that opened the
    // dialog gave it back to the editor) must not run an editor hotkey.  It goes to the dialog's first field instead.
    const t = ev.target as HTMLElement | null;
    if (t && t.closest && (this.root.contains(t) || t.closest(".kp-ask, [data-popup-open], .k-select-list, [role=listbox]"))) return;
    ev.stopImmediatePropagation();
    if (ev.key.length === 1 && !ev.ctrlKey && !ev.metaKey && !ev.altKey || ev.key === "Tab") this.focusFirst();
  };
  /** Put the keyboard in the dialog: the open tab's first field, else the tab itself. */
  private focusFirst() {
    const el = this.bodyEl.querySelector<HTMLElement>("#kp-q, input:not([type=hidden]):not([disabled]), textarea") || this.tabs[this.tab] || null;
    if (el && document.activeElement !== el) { el.focus(); if (el instanceof HTMLInputElement) try { el.select(); } catch { /* not a text field */ } }
  }

  constructor(opts: Opts) {
    this.desktop = opts.desktop;
    this.ctx = opts.ctx || null; this.tab = opts.tab || "search"; this.q = opts.query || "";
    if (!document.getElementById("kp-style")) document.head.append(h("style", { id: "kp-style" }, CSS));
    const tab = (id: Tab, label: string) => (this.tabs[id] = h("button", { class: "kp-tab", type: "button", "data-tab": id, onclick: () => this.setTab(id) }, label));
    this.bodyEl = h("div", { class: "kp-body" });
    const box = h("div", { class: "kp", role: "dialog", "aria-label": "Vendor Parts", tabindex: "-1", style: "outline:none" },
      h("div", { class: "kp-head" }, h("span", { class: "kp-title" }, "Vendor Parts"), tab("search", "Search"), tab("libraries", "My Libraries"), this.ctx?.doc || this.desktop ? tab("bom", "BOM") : null,
        h("button", { class: "kp-x", type: "button", title: "Close (Esc)", "aria-label": "Close", onclick: () => this.close() }, closeMark())),
      this.bodyEl);
    // keep the editor's hotkeys and tools out of the dialog
    for (const t of ["keydown", "keyup", "keypress", "wheel", "pointerdown", "mousedown", "contextmenu", "paste", "copy", "cut"]) box.addEventListener(t, (ev) => { if (!(t === "keydown" && (ev as KeyboardEvent).key === "Escape")) ev.stopPropagation(); });
    this.root = h("div", { class: "kp-back", id: "kp-dialog", onpointerdown: (ev: Event) => { if (ev.target === this.root) this.close(); } }, box);
    document.body.append(this.root);
    document.addEventListener("keydown", this.onKey, true);
    this.render();
    this.focusFirst();
    // the menu that opened the dialog hands the focus back to the editor as it closes: take it again
    setTimeout(() => { if (current === this && !this.root.contains(document.activeElement)) this.focusFirst(); }, 0);
    // and keep it: the focus leaving for the page behind (a click on the dialog's own blank space, a control that
    // went away on a redraw) would put the editor's hotkeys back under the keyboard
    this.root.addEventListener("focusout", () => setTimeout(() => {
      if (current !== this || !this.root.isConnected) return;
      const a = document.activeElement as HTMLElement | null;
      if (!a || a === document.body || a.id === "canvas" || a.id === "stage") box.focus();
    }, 0));
    void this.load();
  }

  close() {
    this.request?.abort(); this.review?.abort(); this.bom = null; ++this.partSeq;
    document.removeEventListener("keydown", this.onKey, true);
    this.root.remove(); if (current === this) current = null;
    void this.desktop?.call("close");
  }

  private projectId(): string | null {
    if (this.desktop) return this.desktop.projectId || null;
    const p = this.ctx && (this.ctx.project as { id?: string } | null);
    if (p && p.id) return p.id;
    const m = /^\/p\/([0-9a-f-]{36})/.exec(location.pathname); return m ? m[1] : null;
  }

  private async load() {
    if (this.desktop && this.tab === "bom") void this.loadBom(this.desktop.lines);
    if (this.desktop && !this.desktop.signedIn) {
      this.toast("Sign in from the File menu to look up vendor parts.");
      return;
    }
    try {
      const [vendors, libs] = await Promise.all([api.vendors(), api.libraries(this.projectId()), hiddenSources()]);
      if (!this.root.isConnected) return;
      this.vendors = vendors; this.libs = libs; this.render();
      if (this.q && this.tab === "search") void this.search();
      else void this.loadRecent();
      if (this.tab === "libraries" && !this.lib && this.libs.length) void this.openLibrary(this.libs[0].id);
      if (!this.desktop && this.tab === "bom") void this.loadBom();
    } catch (e) {
      if (this.desktop) { this.toast(errText(e)); return; }
      this.bodyEl.replaceChildren(h("div", { class: "kp-empty", style: "flex:1" }, h("b", null, errText(e)), e instanceof ApiError && e.status === 401 ? h("p", null, h("a", { class: "kp-btn primary", href: `/signin?next=${encodeURIComponent(location.pathname)}` }, "Sign in")) : null));
    }
  }

  private async loadRecent() {
    try { this.recent = await api.recent(); } catch { this.recent = []; }
    if (this.tab === "search" && !this.results && !this.searching) this.render();
  }

  private async forgetRecent(vendor?: string, id?: string) {
    try { await api.forgetRecent(vendor, id); } catch { /* the list is a convenience */ }
    void this.loadRecent();
  }

  private visibleRecent(): PartInfo[] {
    const hidden = hiddenSourcesNow();
    return (this.recent || []).filter((r) => !hidden?.has(r.vendor) && this.vendors.some((v) => v.id === r.vendor && v.configured) && matchesPart(this.filters, r));
  }

  private filtersChanged() {
    if (this.tab !== "search") return;
    if (this.q.trim().length >= 2) void this.search(true);
    else {
      this.request?.abort();
      this.keepVisibleSelection(this.visibleRecent());
      this.results = null; this.searchErrors = []; this.searching = false; this.render();
      if (!this.recent) void this.loadRecent();
    }
    this.bodyEl.querySelector<HTMLInputElement>("#kp-q")?.focus();
  }

  private keepVisibleSelection(rows: PartInfo[]) {
    const sel = this.sel;
    if (!sel || rows.some((p) => p.vendor === sel.vendor && p.vendor_id === sel.id)) return;
    ++this.partSeq;
    this.sel = null; this.part = null; this.partErr = ""; this.partLoading = false;
  }

  private setTab(t: Tab) {
    ++this.partSeq; this.partLoading = false;
    this.review?.abort(); this.review = undefined;
    this.tab = t; this.sel = null; this.part = null; this.partErr = "";
    if (t === "libraries" && !this.lib && this.libs.length) void this.openLibrary(this.libs[0].id);
    if (t !== "search") this.assign = null;
    if (t === "bom") void this.loadBom();
    this.render();
  }

  // ------------------------------------------------------------ render
  private render() {
    if (this.review) return; // keep the review intact while the BOM finishes fetching stock
    for (const [id, b] of Object.entries(this.tabs)) b.classList.toggle("on", id === this.tab);
    const main = this.tab === "search" ? this.renderSearch() : this.tab === "bom" ? this.renderBom() : this.renderLibrary();
    const kids: Node[] = [];
    if (this.tab === "libraries") kids.push(this.renderLibList());
    kids.push(main, this.renderSide());
    // the search box keeps its focus and caret across a re-render
    const active = document.activeElement as HTMLInputElement | null; const keep = active && (active.id === "kp-q" || active.id === "kp-boards") ? [active.selectionStart, active.selectionEnd] : null;
    const old = this.bodyEl.querySelector("#kp-bom")?.parentElement;
    const top = old?.scrollTop, left = old?.scrollLeft;
    this.bodyEl.replaceChildren(...kids);
    const list = this.bodyEl.querySelector("#kp-bom")?.parentElement;
    if (list && old) { list.scrollTop = top!; list.scrollLeft = left!; }
    if (keep) { const q = this.bodyEl.querySelector<HTMLInputElement>("#" + active!.id); if (q) { q.focus(); try { q.setSelectionRange(keep[0], keep[1]); } catch { /* a number input has no caret to restore */ } } }
    this.paint();
  }

  private paint() {
    const s = this.bodyEl.querySelector<HTMLCanvasElement>("#kp-sym"), f = this.bodyEl.querySelector<HTMLCanvasElement>("#kp-fp");
    if (s) drawSymbol(s, this.part && this.part.cad && this.part.cad.symbol ? this.part.cad.symbol.sexpr : null);
    if (f) drawFootprint(f, this.part && this.part.cad && this.part.cad.footprint ? this.part.cad.footprint.sexpr : null);
  }

  /** A preview at full size, to read the pin names or check the pads before placing. */
  private zoom(kind: "symbol" | "footprint") {
    const cad = this.part && this.part.cad; if (!cad) return;
    const canvas = h("canvas", { id: "kp-zoom-canvas" });
    const back = h("div", { class: "kp-zoom", onclick: () => back.remove() }, canvas);
    this.root.append(back);
    if (kind === "symbol") drawSymbol(canvas, cad.symbol ? cad.symbol.sexpr : null); else drawFootprint(canvas, cad.footprint ? cad.footprint.sexpr : null);
  }

  /** The product photo at full size. */
  private zoomPhoto(src: string, alt: string) {
    const back = h("div", { class: "kp-zoom", id: "kp-zoom-photo", onclick: () => back.remove() }, h("img", { src, alt }));
    this.root.append(back);
  }

  private vendorBadge(vendor: string, name: string) { return h("span", { class: `kp-badge ${vendor}` }, name); }

  private renderSearch(): HTMLElement {
    const input = h("input", { type: "text", id: "kp-q", placeholder: "Part number, value or keywords — e.g. STM32F103C8T6, 10k 0603, C8734", value: this.q, style: "flex:1", spellcheck: "false", autocomplete: "off",
      oninput: (ev: Event) => {
        this.q = (ev.target as HTMLInputElement).value;
        if (!this.q.trim() && (this.results || this.searchErrors.length)) this.filtersChanged();
        else if (this.q.trim() !== this.searched && this.request && !this.request.signal.aborted) {
          this.request.abort();
          this.keepVisibleSelection([]);
          this.results = null; this.searchErrors = []; this.searching = false; this.render();
        }
      },
      onkeydown: (ev: KeyboardEvent) => { if (ev.key === "Enter") void this.search(); else if (ev.key === "ArrowDown" || ev.key === "ArrowUp") { ev.preventDefault(); this.step(ev.key === "ArrowDown" ? 1 : -1); } } });
    const sel = partFilterControl(this.filters, { configured: this.vendors.filter((v) => v.configured).map((v) => v.id),
      hidden: hiddenSourcesNow() ?? undefined, onChange: () => this.filtersChanged() });
    sel.id = "kp-vendor"; sel.classList.remove("sm"); sel.disabled = !this.vendors.length;
    const show = h("button", { class: "kp-btn", type: "button", id: "kp-show", title: "Set the sources shown in web, desktop and MCP searches",
      onclick: (ev: MouseEvent) => { const b = (ev.currentTarget as HTMLElement).getBoundingClientRect();
        void hiddenSources().then((hide) => {
          const menu = popupMenu(b.left, b.bottom + 2, showInSearchItems(hide, (msg) => { this.searchErrors = [{ vendor: "", message: msg }]; this.render(); }, undefined, () => this.filtersChanged()));
          menu.style.zIndex = "221";
        }); } }, "Show in Search…");
    const bar = h("div", { class: "kp-bar" }, input, sel, show, h("button", { class: "kp-btn primary", type: "button", id: "kp-go", onclick: () => void this.search() }, "Search"));
    const notes: Node[] = this.searchErrors.map((e) => h("div", { class: "kp-note err" }, e.message));
    const recent = this.visibleRecent();
    let list: HTMLElement;
    if (this.searching) list = h("div", { class: "kp-empty" }, h("span", { class: "kp-spin" }), "Searching…");
    else if (!this.results && recent.length) list = h("div", { id: "kp-recent" },
      h("div", { class: "kp-recent-head" }, h("b", null, "Recently used"), h("span", { style: "color:var(--ink-2)" }, " — the parts you placed lately, here or in the desktop app"),
        recent.length === this.recent?.length ? h("button", { class: "kp-btn sm", type: "button", id: "kp-recent-clear", style: "margin-left:auto", title: "Forget every part in this list", onclick: () => void this.forgetRecent() }, "Clear") : null),
      this.partsTable(recent.map((r) => ({ ...r, key: r.vendor + "\n" + r.vendor_id, prices: r.prices || [] })), null));
    else if (!this.results) list = h("div", { class: "kp-empty" }, h("b", null, "Find a part by number, value or description."), h("p", null, "LCSC parts come with a symbol, a footprint and a 3D model. Mouser and DigiKey parts use the drawings of the matching LCSC listing."));
    else if (!this.results.length) list = h("div", { class: "kp-empty" }, this.searchErrors.length ? "No results." : h("b", null, `Nothing found for “${this.q.trim()}”.`));
    else list = this.partsTable(this.results.map((r) => ({ ...r, key: r.vendor + "\n" + r.vendor_id })), null);
    return h("div", { class: "kp-main" }, bar, ...notes, h("div", { class: "kp-list", id: "kp-results" }, list));
  }

  private partsTable(rows: { key: string; vendor: string; vendor_name: string; vendor_id: string; mpn: string; manufacturer: string; description: string; package: string; stock: number | null; prices: { qty: number; price: number; currency: string }[]; assembly: string; item?: LibraryItem }[], lib: Library | null): HTMLElement {
    const selKey = this.sel ? this.sel.vendor + "\n" + this.sel.id : "";
    return h("table", { class: "kp-table" },
      h("thead", null, h("tr", null, h("th", null, "Part"), h("th", null, "Description"), h("th", null, "Package"), h("th", { class: "kp-num" }, "Stock"), h("th", { class: "kp-num" }, "Price"), h("th", null, "Vendor"), lib ? h("th", null, "") : null)),
      h("tbody", null, rows.map((r) => {
        const p = r.prices[0];
        return h("tr", { class: "kp-row" + (r.key === selKey ? " on" : ""), "data-vendor": r.vendor, "data-id": r.vendor_id,
          onclick: () => void this.select(r.vendor, r.vendor_id, lib ? lib.nickname : undefined),
          ondblclick: () => void this.place() },
          h("td", null, h("div", { class: "kp-mono" }, r.mpn || r.vendor_id), h("div", { style: "color:var(--ink-2)" }, r.manufacturer)),
          h("td", null, h("div", { class: "kp-desc", title: r.description }, r.description), r.item && r.item.note ? h("div", { style: "color:var(--teal)" }, r.item.note) : null,
            r.item && !r.item.cached ? h("span", { class: "kp-badge warn", title: "Not in the cache yet: it is fetched when you open it" }, "not fetched") : null,
            r.item && r.item.cached && !r.item.has_cad ? h("span", { class: "kp-badge warn" }, "no drawings") : null),
          h("td", null, r.package),
          h("td", { class: "kp-num", title: `In stock at ${r.vendor_name}` }, stockText(r.stock)),
          h("td", { class: "kp-num", title: p ? `${r.vendor_name} price for ${p.qty.toLocaleString("en-US")} or more` : `${r.vendor_name} lists no price` }, p ? money(p.price, p.currency) : "—"),
          h("td", null, this.vendorBadge(r.vendor, r.vendor_name), " ", h("span", { class: "kp-mono" }, r.vendor_id), r.assembly ? h("div", null, h("span", { class: `kp-badge ${r.assembly}`, title: "JLCPCB assembly class" }, r.assembly[0].toUpperCase() + r.assembly.slice(1))) : null),
          lib ? h("td", null, lib.can_edit && r.item ? h("button", { class: "kp-btn sm", type: "button", title: "Remove from this library", onclick: (ev: Event) => { ev.stopPropagation(); void this.removeItem(r.item!); } }, "Remove") : null) : null);
      })));
  }

  private step(d: number) {
    const rows = this.tab === "search" ? (this.results || this.visibleRecent()).map((r) => [r.vendor, r.vendor_id]) : this.lib ? this.lib.items.map((i) => [i.vendor, i.vendor_id]) : [];
    if (!rows.length) return;
    const i = this.sel ? rows.findIndex((r) => r[0] === this.sel!.vendor && r[1] === this.sel!.id) : -1;
    const n = Math.max(0, Math.min(rows.length - 1, i + d));
    void this.select(rows[n][0], rows[n][1], this.tab === "libraries" && this.lib ? this.lib.nickname : undefined);
  }

  private renderSide(): HTMLElement {
    const side = h("div", { class: "kp-side", id: "kp-side" });
    if (this.partLoading && !this.part) { side.append(h("div", { class: "kp-empty" }, h("span", { class: "kp-spin" }), "Fetching the part…")); return side; }
    if (this.partErr && !this.part) { side.append(h("div", { class: "kp-empty" }, h("b", null, this.partErr), h("p", null, h("button", { class: "kp-btn", type: "button", onclick: () => this.sel && void this.select(this.sel.vendor, this.sel.id, this.sel.lib) }, "Try again")))); return side; }
    const p = this.part;
    if (!p) { side.append(h("div", { class: "kp-empty" }, "Select a part to see its symbol and footprint.")); return side; }
    const cad = p.cad;
    const facts = h("dl", { class: "kp-facts" });
    const fact = (k: string, v: Child | Child[]) => { if (v === "" || v === null || v === undefined || v === false) return; facts.append(h("dt", null, k), h("dd", null, v)); };
    if (p.value && p.value !== p.mpn) fact("Value", p.value);
    fact("Package", p.package);
    // the stock and prices are the listing vendor's; the drawings can come from somewhere else (said under Drawings)
    const at = p.vendor_name ? ` at ${p.vendor_name}` : "";
    fact("Stock" + at, p.stock === null ? "" : stockText(p.stock));
    if (p.prices.length) fact("Price" + at, p.prices.slice(0, 5).map((b) => h("div", null, `${b.qty.toLocaleString("en-US")}+  ${money(b.price, b.currency)}`)));
    fact("Category", p.category);
    { const hl = partHealth(p, 1); const lc = lifecycleOf(p.lifecycle);
      fact("Lifecycle", p.lifecycle ? (hl.severity === "bad" || hl.severity === "warn") && lc !== "active" ? h("span", { "data-k": "lifecycleWarning", style: `color:${hl.severity === "bad" ? "var(--err)" : "var(--warn)"}` }, `${p.lifecycle}: ${LIFE_HINT[lc] || "check before using it in a new design"}`) : p.lifecycle : ""); }
    for (const [k, v] of Object.entries(p.attributes || {}).slice(0, 10)) fact(k, v);
    const useLcsc = h("a", { href: "#", onclick: (ev: Event) => { ev.preventDefault(); void this.relink(); } }, "Use an LCSC part's drawings instead");
    if (cad && cad.source.vendor === "kicad") fact("Drawings", ["KiCad standard library, matched by package", cad.symbol && cad.symbol.generic ? ". The symbol is a plain box with numbered pins: check it against the datasheet. " : ". ", useLcsc]);
    else if (!cad && p.vendor !== "lcsc") fact("Drawings", ["None found at LCSC or in KiCad's standard library for this package. ", useLcsc]);
    else if (cad && cad.source.vendor_id !== p.vendor_id) fact("Drawings", ["from LCSC ", h("span", { class: "kp-mono" }, cad.source.vendor_id), " (same manufacturer part number) ", h("a", { href: "#", onclick: (ev: Event) => { ev.preventDefault(); void this.relink(); } }, "change")]);
    if (p.fetched_at) fact("Fetched", new Date(p.fetched_at).toLocaleString());

    const detail = h("div", { class: "kp-detail" },
      h("h3", { id: "kp-part-title" }, p.mpn || p.vendor_id),
      h("div", { class: "kp-sub" }, p.manufacturer, this.vendorBadge(p.vendor, p.vendor_name), h("span", { class: "kp-mono" }, p.vendor_id),
        p.assembly ? h("span", { class: `kp-badge ${p.assembly}`, title: "JLCPCB assembly class" }, p.assembly[0].toUpperCase() + p.assembly.slice(1)) : null,
        this.partLoading ? h("span", { class: "kp-spin" }) : null),
      p.stale ? h("div", { class: "kp-note warn", style: "border:0;padding:0 0 6px" }, `Showing the saved copy: ${p.stale_reason || "the vendor could not be reached."}`) : null,
      this.partErr ? h("div", { class: "kp-note err", style: "border:0;padding:0 0 6px" }, this.partErr) : null,
      h("div", null, p.description),
      p.photo ? h("div", { class: "kp-photo", id: "kp-photo" }, h("img", { src: p.photo, alt: `Photo of ${p.mpn || p.vendor_id}`, title: "Click to enlarge", loading: "lazy",
        onclick: () => this.zoomPhoto(p.photo!, `Photo of ${p.mpn || p.vendor_id}`),
        // no photo at the vendor: the box goes rather than showing a broken image
        onerror: (ev: Event) => { const box = (ev.target as HTMLElement).parentElement; if (box) box.remove(); } })) : null,
      cad ? h("div", { class: "kp-views" },
        h("div", { class: "kp-view" }, h("canvas", { id: "kp-sym", title: "Click to enlarge", onclick: () => this.zoom("symbol") }), h("div", { title: cad.symbol ? cad.symbol.lib_id : "" }, cad.symbol ? `Symbol · ${cad.symbol.pins} pins${cad.symbol.units > 1 ? ` · ${cad.symbol.units} units` : ""}` : "No symbol")),
        h("div", { class: "kp-view" }, h("canvas", { id: "kp-fp", title: "Click to enlarge", onclick: () => this.zoom("footprint") }), h("div", { title: cad.footprint ? cad.footprint.fpid : "" }, cad.footprint ? `${cad.footprint.name} · ${cad.footprint.pads} pads` : "No footprint")))
        : h("div", { class: "kp-note warn", id: "kp-nocad", style: "border:1px solid var(--line);border-radius:var(--r-2);margin:8px 0;padding:8px" },
          p.vendor === "lcsc" ? "LCSC has no drawings for this part." : [`${p.vendor_name} publishes no drawings, and no LCSC listing has the manufacturer part number ${p.mpn || "of this part"}. `,
            h("a", { href: "#", onclick: (ev: Event) => { ev.preventDefault(); void this.relink(); } }, "Use the drawings of an LCSC part…")]),
      facts);

    const why = this.desktop ? missingDrawing(this.desktop.isSch, p) : canPlace(this.ctx, p);
    const kind = this.desktop || this.ctx?.doc ? ((this.desktop || this.ctx)?.isSch ? "Place Symbol" : "Place Footprint") : "Place";
    const editable = this.libs.filter((l) => l.can_edit);
    const addSel = h("k-select", { id: "kp-add", title: "Save this part to one of your libraries", onchange: (ev: Event) => { const v = (ev.target as HTMLSelectElement).value; (ev.target as HTMLSelectElement).value = ""; if (v) void this.addTo(v); } },
      h("option", { value: "" }, "Add to library…"), ...editable.map((l) => h("option", { value: l.id }, l.name)), h("option", { value: "+" }, "New library…"));
    const canAssign = this.assign && (this.desktop || (this.ctx?.doc && !this.ctx.viewOnly));
    const actions = h("div", { class: "kp-actions" },
      canAssign ? h("button", { class: "kp-btn primary", type: "button", id: "kp-assign", title: "Write this part's vendor number, MPN and manufacturer onto " + this.assign!.refs.join(", "), onclick: () => this.assignPart() }, `Assign to ${refList(this.assign!.refs)}`) : null,
      h("button", { class: "kp-btn" + (canAssign ? "" : " primary"), type: "button", id: "kp-place", disabled: !!why, title: why || "Put this part on the cursor", onclick: () => void this.place() }, kind),
      addSel,
      p.datasheet ? h("a", { class: "kp-btn", href: p.datasheet, target: "_blank", rel: "noreferrer" }, kicadIcon("datasheet", 16), "Datasheet") : null,
      p.url ? h("a", { class: "kp-btn", href: p.url, target: "_blank", rel: "noreferrer" }, kicadIcon("www", 16), p.vendor_name) : null,
      cad && cad.model ? h("a", { class: "kp-btn", href: cad.model.url, title: `3D model: ${cad.model.title}` }, kicadIcon("import", 16), "3D model") : null,
      h("button", { class: "kp-btn", type: "button", id: "kp-refresh", title: "Fetch this part from the vendor again", onclick: () => this.sel && void this.select(this.sel.vendor, this.sel.id, this.sel.lib, true) }, "Refresh"));
    side.append(detail, actions);
    return side;
  }

  // ------------------------------------------------------------ search and part
  private async search(filterChange = false) {
    const q = this.q.trim();
    const revision = ++this.searchRevision;
    const reuse = filterChange && this.searched === q && this.request && !this.request.signal.aborted;
    if (!reuse) {
      this.request?.abort();
      this.request = new AbortController();
      this.searched = q;
    }
    const { signal } = this.request!;
    this.searching = false;
    if (q.length < 2) { this.searchErrors = [{ vendor: "", message: "Type at least two characters to search." }]; this.results = null; this.render(); return; }
    if (!this.vendors.length) return; // load() runs the search once it knows which vendors are available
    const hidden = hiddenSourcesNow() ?? new Set<string>();
    const available = this.vendors.filter((v) => v.configured && !hidden.has(v.id));
    const vendors = selectedVendors(this.filters, hidden, q).filter((id) => available.some((v) => v.id === id));
    this.results = reuse ? (this.results || []).filter((p) => vendors.includes(p.vendor) && matchesPart(this.filters, p)) : [];
    this.keepVisibleSelection(this.results);
    if (!vendors.length) {
      const message = /^c\d+$/i.test(q) ? "Enable LCSC to search by LCSC part number." :
        available.length ? "Choose a vendor in Filters." : "Enable a configured vendor in Show in Search.";
      this.searchErrors = [{ vendor: "", message }];
      this.render(); return;
    }
    const requests = vendorReplies(q, vendors, this.filters.assembly, signal, vendors.length === available.length ? "all" : "subset");
    this.searching = !this.results.length; this.searchErrors = [];
    if (!reuse || requests.some((r) => r.order < 0)) this.render();
    const replies = await Promise.all(requests.map(async ({ vendor, reply }) => {
      try { return await reply; }
      catch (e) { return { results: [], errors: [{ vendor, message: errText(e) }] }; }
    }));
    if (signal.aborted || revision !== this.searchRevision) return;
    this.results = replies.flatMap((r) => r.results).filter((p) => matchesPart(this.filters, p));
    if (this.tab === "search") this.keepVisibleSelection(this.results);
    this.searchErrors = replies.flatMap((r) => r.errors).filter((e, i, all) => all.findIndex((other) => other.message === e.message) === i);
    this.searching = false; this.render();
    if (!reuse && this.tab === "search" && this.results.length === 1) void this.select(this.results[0].vendor, this.results[0].vendor_id);
  }

  private async select(vendor: string, id: string, lib?: string, refresh = false) {
    const same = this.sel && this.sel.vendor === vendor && this.sel.id === id;
    this.sel = { vendor, id, lib }; const seq = ++this.partSeq;
    if (!same) this.part = null;
    this.partErr = ""; this.partLoading = true; this.render();
    try {
      const p = await api.part(vendor, id, { lib, refresh }); if (seq !== this.partSeq) return;
      this.displayPart(p);
    } catch (e) { if (seq !== this.partSeq) return; this.partLoading = false; this.partErr = errText(e); this.render(); }
  }

  private async relink() {
    const p = this.part; if (!p) return;
    const cur = p.cad && p.cad.source.vendor === "lcsc" ? p.cad.source.vendor_id : "";
    const v = await ask({ title: "Symbol and footprint", text: `LCSC part number whose symbol and footprint to use for ${p.mpn || p.vendor_id}. Leave it empty to look it up again by manufacturer part number.`, input: cur, placeholder: "C8734", ok: "Use" });
    if (v === null) return;
    try {
      const linked = await api.linkCad(p.vendor, p.vendor_id, v.trim() || null, this.sel ? this.sel.lib : undefined);
      if (this.part === p) this.displayPart(linked);
    } catch (e) { if (this.part === p) { this.partErr = errText(e); this.render(); } }
  }

  private displayPart(p: Part) {
    this.part = p; this.partLoading = false; this.partErr = "";
    if (this.desktop && p.photo) {
      const path = p.photo;
      p.photo = null;
      void this.desktop.call<string>("photo", { path }).then(src => {
        if (this.part === p && src) { p.photo = src; this.render(); }
      }).catch(() => { /* not every part has a photo */ });
    }
    this.render();
  }

  private async place() {
    const p = this.part; const ctx = this.ctx;
    if (this.desktop && p) {
      try { await this.desktop.call("place", { part: { vendor: p.vendor, vendor_id: p.vendor_id } }); }
      catch (e) { this.toast(errText(e)); }
      return;
    }
    if (!p || !ctx || !placePart || canPlace(ctx, p)) return;
    this.close();
    try { if (await placePart(freshCtx(ctx), p)) void api.remember(p.vendor, p.vendor_id).catch(() => undefined); } catch (e) { ctx.toast("Placing failed: " + errText(e), 4000); }
  }

  // ------------------------------------------------------------ bill of materials
  private async loadBom(initial?: BomLine[]) {
    if (this.desktop) {
      try {
        const lines = initial || await this.desktop.call<BomLine[]>("bom");
        if (this.tab === "bom" && this.root.isConnected) await this.priceLines(lines);
      } catch (e) { this.toast(errText(e)); }
      return;
    }
    const ctx = this.ctx; if (!ctx || !ctx.doc) { this.bom = []; return; }
    this.bom = null; this.render();
    // a schematic is several sheets: read the others as they are stored, so the BOM covers the design
    const others: { name: string; doc: KDoc }[] = [];
    if (ctx.isSch) {
      const rest = (ctx.docs as { docId: string; docType?: string; path?: string }[] || []).filter((d) => d.docId !== ctx.docId && (d.docType === "sch" || /\.kicad_sch$/.test(d.path || "")));
      await Promise.all(rest.map(async (d) => {
        try { const r = await fetch(`/api/docs/${d.docId}/content`, { credentials: "same-origin" }); if (r.ok) others.push({ name: (d.path || "").split("/").pop()!.replace(/\.kicad_sch$/, ""), doc: ctx.K.parseDoc(await r.text(), "kicad_sch") }); } catch { /* that sheet is left out */ }
      }));
      if (this.tab !== "bom" || this.ctx !== ctx) return;
    }
    this.bomSheets = others.length + 1;
    await this.priceLines(collect(ctx.K, ctx.doc, ctx.isSch, others));
  }

  private async priceLines(lines: BomLine[]) {
    this.bom = lines; this.quotes = undefined;
    if (this.desktop && !this.desktop.signedIn) { this.render(); return; }
    const todo = lines.filter((l) => l.vendor); for (const l of todo) l.loading = true;
    this.render();
    let next = 0;
    let redraw = 0;
    const worker = async () => {
      for (;;) {
        const l = todo[next++]; if (!l || this.bom !== lines) return;
        try { l.part = await api.part(l.vendor!, l.vendorId); } catch (e) { l.err = errText(e); }
        l.loading = false;
        if (this.bom === lines && this.tab === "bom") {
          if (this.desktop && !this.sel && l.part && l === todo[0]) {
            this.sel = { vendor: l.vendor!, id: l.vendorId }; this.displayPart({ ...l.part });
          } else if (!redraw) {
            // Price replies often arrive together. Rebuild the table at most once per frame.
            redraw = requestAnimationFrame(() => {
              redraw = 0;
              if (this.bom === lines && this.tab === "bom") this.render();
            });
          }
        }
      }
    };
    await Promise.all([worker(), worker(), worker(), worker()]);
    // WebKit can suspend animation frames in a background dialog. Flush any
    // remaining price rows now so the table can't stay stuck on "loading".
    if (redraw) {
      cancelAnimationFrame(redraw);
      if (this.bom === lines && this.tab === "bom") this.render();
    }
    if (await fillLifecycles(lines.map((l) => l.part).filter(Boolean) as Part[], api.status) && this.bom === lines && this.tab === "bom") this.render();
  }

  private download(name: string, text: string) {
    if (this.desktop) { void this.desktop.call("save", { name, text }).catch(e => this.toast(errText(e))); return; }
    const a = h("a", { href: URL.createObjectURL(new Blob([text], { type: "text/csv" })), download: name });
    document.body.append(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 5000);
  }

  private findFor(l: BomLine) {
    const size = /(?:^|[_\-:])(01005|0201|0402|0603|0805|1206|1210|1812|2010|2512)(?:[_\-]|$)/.exec(l.footprint);
    this.assign = { ids: l.ids, refs: l.refs }; this.q = l.mpn || [l.value, size ? size[1] : ""].filter(Boolean).join(" ");
    this.tab = "search"; this.sel = null; this.part = null; this.partErr = ""; this.results = null; this.render(); void this.search();
  }

  private async alternatesFor(l: BomLine) {
    this.alts = { line: l, rows: null, err: "", busy: "" }; this.render();
    try {
      const r = await api.search(alternateQuery(l), "all"); if (!this.alts || this.alts.line !== l) return;
      this.alts.rows = rankAlternates(l, r.results || [], this.boards).slice(0, 12);
      if (!this.alts.rows.length && r.errors && r.errors.length) this.alts.err = r.errors.map((e) => e.message).join("; ");
    } catch (e) { if (this.alts && this.alts.line === l) { this.alts.rows = []; this.alts.err = errText(e); } }
    this.render();
  }

  /** Make an alternate the line's part (keep = false), or add it to the line's Part Choices (keep = true). */
  private async useAlternate(l: BomLine, p: PartInfo, keep: boolean) {
    const ctx = this.ctx; if (!this.alts) return;
    this.alts.busy = p.vendor + ":" + p.vendor_id; this.render();
    try {
      const next = { vendor: p.vendor, id: p.vendor_id, mpn: p.mpn };
      let fields: Record<string, string>;
      if (keep) fields = { [CHOICES_FIELD]: [l.choices || "", choiceText(next)].filter(Boolean).join("; ") };
      else { const full = await api.part(p.vendor, p.vendor_id); fields = switchFields(l, full.fields, next); }
      if (this.desktop) {
        await this.desktop.call("assign", { batch: [{ ids: l.ids, fields }], label: keep ? "Add part choice" : "Use alternate part" });
        this.alts = null; this.setTab("bom"); return;
      }
      if (!ctx?.doc) return;
      const changes = assignChanges(ctx.K, ctx.doc, l.ids, fields);
      if (!changes.length) { this.toast("Those parts are no longer in the document."); return; }
      ctx.commit(changes, keep ? "add part choice" : "use alternate part"); ctx.requestRender();
      ctx.toast(keep ? `${p.mpn || p.vendor_id} added as a choice for ${refList(l.refs)}` : `${refList(l.refs)} now use ${p.mpn || p.vendor_id}`, 3000);
      this.alts = null; void this.loadBom();
    } catch (e) { if (this.alts) { this.alts.busy = ""; this.alts.err = errText(e); this.render(); } }
  }

  private renderChecks(lines: BomLine[]): HTMLElement | null {
    if (!lines.length || this.bom === null) return null;
    const checks: BomCheck[] = bomChecks(lines, this.boards);
    const n = (sev: string) => checks.filter((c) => c.severity === sev).length;
    const head = h("button", { class: "kp-btn sm", type: "button", id: "kp-bom-checks-toggle", onclick: () => { this.showChecks = !this.showChecks; this.render(); } },
      checks.length ? `Checks: ${n("error")} error${n("error") === 1 ? "" : "s"}, ${n("warning")} warning${n("warning") === 1 ? "" : "s"}${n("info") ? `, ${n("info")} note${n("info") === 1 ? "" : "s"}` : ""}` : "Checks: nothing to fix");
    const col = (sev: string) => sev === "error" ? "var(--err)" : sev === "warning" ? "var(--warn,#b7791f)" : "var(--teal)";
    const list = this.showChecks && checks.length ? h("div", { id: "kp-bom-checks", style: "max-height:120px;overflow:auto;padding:4px 12px;border-bottom:1px solid var(--line)" },
      checks.map((c) => h("div", { "data-check": c.code, style: "display:flex;gap:8px;padding:2px 0;cursor:pointer", onclick: () => {
        const ids = lines.filter(l => c.keys.includes(l.key)).flatMap(l => l.ids);
        if (this.desktop) void this.desktop.call("show", { ids }).catch(e => this.toast(errText(e)));
        if (this.ctx) { this.ctx.setHighlight(new Set(ids)); this.ctx.requestRender(); }
      } },
        h("span", { style: `color:${col(c.severity)};font:500 var(--fs-2xs) var(--mono);min-width:5.5em;text-transform:uppercase` }, c.severity), h("span", null, c.text),
        c.alternate && c.keys.length === 1 ? h("button", { class: "kp-btn sm", type: "button", style: "margin-left:auto", onclick: (ev: Event) => { ev.stopPropagation(); const l = lines.find((x) => x.key === c.keys[0]); if (l) void this.alternatesFor(l); } }, "Alternates…") : null))) : null;
    return h("div", null, h("div", { style: "padding:4px 12px" }, head), list);
  }

  private renderAlternates(): HTMLElement | null {
    const a = this.alts; if (!a) return null; const l = a.line; const need = l.refs.length * this.boards;
    const choices = parseChoices(l.choices);
    const body = a.rows === null ? h("div", { class: "kp-empty" }, h("span", { class: "kp-spin" }), `Searching for “${alternateQuery(l)}”…`)
      : !a.rows.length ? h("div", { class: "kp-empty" }, a.err || `No alternate in the same package for “${alternateQuery(l)}”.`)
      : h("table", { class: "kp-table", id: "kp-alts" }, h("thead", null, h("tr", null, h("th", null, "Part"), h("th", null, "Package"), h("th", null, "Status"), h("th", { class: "kp-num" }, "Stock"), h("th", { class: "kp-num" }, "Each"), h("th", null, ""))),
          h("tbody", null, a.rows.map((p) => { const hl = partHealth(p, need); const key = p.vendor + ":" + p.vendor_id;
            return h("tr", { "data-alt": key },
              h("td", null, h("div", null, p.mpn || p.vendor_id), h("div", { class: "kp-dim" }, `${p.vendor_name} `, h("span", { class: "kp-mono" }, p.vendor_id), p.manufacturer ? ` · ${p.manufacturer}` : "")),
              h("td", { class: "kp-dim" }, p.package || ""), h("td", { title: hl.why }, hl.label || "Active"),
              h("td", { class: "kp-num", style: p.stock !== null && p.stock < need ? "color:var(--err)" : "" }, p.stock !== null ? stockText(p.stock) : ""),
              h("td", { class: "kp-num" }, p.unit !== null ? money(p.unit, (p.prices[0] && p.prices[0].currency) || "USD") : ""),
              h("td", { style: "white-space:nowrap" }, a.busy === key ? h("span", { class: "kp-spin" }) : [
                h("button", { class: "kp-btn sm", type: "button", "data-use": key, disabled: !!a.busy || !l.ids.length, title: `Write this part onto ${l.refs.join(", ")}; the current part stays in ${CHOICES_FIELD}`, onclick: () => void this.useAlternate(l, p, false) }, "Use"),
                h("button", { class: "kp-btn sm", type: "button", "data-choice": key, disabled: !!a.busy || !l.ids.length, style: "margin-left:4px", title: `Add to ${CHOICES_FIELD} as an approved alternate`, onclick: () => void this.useAlternate(l, p, true) }, "Add as choice")]));
          })));
    return h("div", { id: "kp-alt-panel", style: "border-top:1px solid var(--line);max-height:45%;overflow:auto" },
      h("div", { style: "display:flex;align-items:center;gap:8px;padding:6px 12px" }, h("b", null, `Alternates for ${refList(l.refs)}`), h("span", { class: "kp-dim" }, `${l.value} · ${l.footprint.split(":").pop() || ""}${choices.length ? ` · approved: ${choices.map(choiceText).join(", ")}` : ""}`),
        h("span", { style: "flex:1" }), h("button", { class: "kp-btn sm", type: "button", onclick: () => { this.alts = null; this.render(); } }, "Close")), body);
  }

  private async assignPart() {
    const ctx = this.ctx, p = this.part, a = this.assign; if (!p || !a) return;
    if (this.desktop) {
      try {
        await this.desktop.call("assign", { batch: [{ ids: a.ids, fields: p.fields }], label: "Assign part" });
        this.setTab("bom");
      } catch (e) { this.toast(errText(e)); }
      return;
    }
    if (!ctx?.doc) return;
    const changes = assignChanges(ctx.K, ctx.doc, a.ids, p.fields);
    if (!changes.length) { this.toast("Those parts are no longer in the document."); return; }
    ctx.commit(changes, "assign part"); ctx.requestRender();
    ctx.toast(`${p.mpn || p.vendor_id} assigned to ${refList(a.refs)}`, 3000);
    this.assign = null; this.setTab("bom");
  }

  private async matchBom() {
    const ctx = this.ctx && freshCtx(this.ctx);
    if (!this.desktop && (!ctx?.doc || ctx.viewOnly || ctx.docId !== this.ctx?.docId)) return;
    const doc = ctx?.doc;
    // Recollect locally. A group in the project BOM can include other sheets that we cannot edit.
    const lines = ctx && doc ? collect(ctx.K, doc, ctx.isSch) : this.bom || [];
    const rows: MatchRow[] = lines.filter(l => !l.vendor && l.ids.length).map(line => ({
      line, target: matchTarget(line), candidates: [], selected: 0, checked: false,
      note: "Check name, value and footprint manually", original: new Map(doc ? line.ids.map(id => [id, doc.items.get(id)!.node]) : []),
    }));
    this.review = new AbortController();
    const { signal } = this.review;
    const count = rows.filter(r => r.target).length;
    const status = h("span", { role: "status" });
    let done = 0;
    const progress = () => { status.textContent = `Searching LCSC… ${done++} of ${count} lines`; };
    const panel = h("div", { class: "kp-main kp-match" },
      h("div", { class: "kp-bar" }, h("b", null, "Auto Match LCSC"), status,
        h("button", { class: "kp-btn", type: "button", id: "kp-match-cancel", onclick: () => {
          // Review hasn't changed the BOM. Keep its prices, selection and preview.
          this.review?.abort(); this.review = undefined; this.render();
        } }, "Cancel")));
    this.bodyEl.replaceChildren(panel);
    progress();
    await findMatches(rows, this.boards, async q => {
      const r = await api.search(q, "lcsc", { signal, assembly: this.filters.assembly });
      if (!r.results.length && r.errors.length) throw new Error(r.errors[0].message);
      return r.results;
    }, signal, progress);
    if (signal.aborted) return;
    const matched = rows.filter(r => r.candidates.length);
    const scope = this.desktop?.what || (ctx?.isSch ? "this sheet" : "this board");
    status.textContent = `${matched.length} of ${rows.length} unassigned lines matched on ${scope} · ${this.boards} board${this.boards === 1 ? "" : "s"}`;
    const error = h("div", { role: "alert", style: "color:var(--err)" });
    const apply = h("button", { type: "button", class: "kp-btn primary", id: "kp-match-apply", onclick: async () => {
      try {
        if (this.desktop) {
          const batch = matched.filter(r => r.checked).map(({ line, selected, candidates }) => {
            const p = candidates[selected];
            const fields: Record<string, string> = { LCSC: p.vendor_id };
            if (!line.mpn && p.mpn) fields.MPN = p.mpn;
            if (!line.manufacturer && p.manufacturer) fields.Manufacturer = p.manufacturer;
            return { ids: line.ids, fields };
          });
          apply.disabled = true;
          await this.desktop.call("assign", { batch, label: "Auto Match LCSC" });
          if (!signal.aborted) this.setTab("bom");
          return;
        }
        if (!ctx || !doc) return;
        const active = freshCtx(ctx);
        if (active.viewOnly || active.docId !== ctx.docId || active.doc !== doc) throw new Error("Reopen the BOM on the original document to match parts.");
        const changes = matchChanges(active.K, doc, matched);
        if (!changes.length) return;
        active.commit(changes, "Auto Match LCSC"); active.requestRender();
        this.setTab("bom");
      } catch (e) { error.textContent = errText(e); apply.disabled = false; }
    } });
    const all = h("input", { type: "checkbox", "aria-label": "Select all matches", disabled: !matched.length });
    const boxes: HTMLInputElement[] = [];
    const update = () => {
      const n = matched.filter(r => r.checked).length;
      all.checked = !!n && n === matched.length;
      all.indeterminate = !!n && n < matched.length;
      apply.disabled = !n;
      apply.textContent = `Apply ${n} match${n === 1 ? "" : "es"}`;
    };
    all.onchange = () => { matched.forEach((r, i) => { r.checked = boxes[i].checked = all.checked; }); update(); };
    const body = h("tbody");
    const table = h("table", { class: "kp-table", id: "kp-matches" }, h("thead", null,
      h("tr", null, h("th", null, all), ...["References", "Name / value", "LCSC part", "Assembly", "Stock", "Each"].map(s => h("th", null, s)))), body);
    for (const row of [...matched, ...rows.filter(r => !r.candidates.length)]) {
      const { line, candidates } = row;
      const refs = line.refs.join(", ");
      const tr = h("tr", null, h("td"), h("td", { title: refs }, refList(line.refs)),
        h("td", null, [line.name, line.value].filter((s, i, a) => s && s !== "~" && a.indexOf(s) === i).join(" · "), h("div", { class: "kp-dim kp-fp", title: line.footprint }, line.footprint.split(":").pop()!)));
      body.append(tr);
      if (!candidates.length) { tr.append(h("td", { class: "kp-dim", colspan: 4 }, row.note)); continue; }
      const box = h("input", { type: "checkbox", checked: true, "aria-label": "Assign " + refs });
      boxes.push(box); tr.cells[0].append(box);
      box.onchange = () => { row.checked = box.checked; update(); };
      const info = h("div", { class: "kp-dim" }), assembly = h("td", { class: "kp-class" }), stock = h("td"), price = h("td");
      const describe = () => {
        const p = candidates[row.selected], unit = priceAt(p.prices, line.refs.length * this.boards);
        info.textContent = [p.manufacturer, p.description].filter(Boolean).join(" · ");
        assembly.textContent = p.assembly || "Unknown";
        stock.textContent = stockText(p.stock!);
        price.textContent = unit ? money(unit.price, unit.currency) : "";
      };
      const name = (p: PartInfo) => [p.vendor_id, p.mpn].filter(Boolean).join(" · ");
      const picker = candidates.length === 1 ? name(candidates[0]) : h("k-select", { "aria-label": "Part for " + refs,
        onchange: (e: Event) => { row.selected = Number((e.target as HTMLSelectElement).value); describe(); } },
        candidates.map((p, i) => h("option", { value: i }, name(p))));
      tr.append(h("td", null, picker, info), assembly, stock, price);
      describe();
    }
    update();
    panel.append(h("div", { class: "kp-list" }, table), h("div", { class: "kp-bar" },
      h("span", null, "Check ratings, tolerance and pinout before applying. Existing assignments stay unchanged.", error), apply));
  }

  private async quoteBom(lines: BomLine[]) {
    this.quoting = true; this.render();
    try {
      const reply = await api.quote(quoteItems(lines), { refresh: true });
      if (this.bom === lines) this.quotes = reply;
    } catch (e) { this.toast(errText(e)); }
    finally { this.quoting = false; this.render(); }
  }

  private renderBom(): HTMLElement {
    const ctx = this.ctx; const lines = this.bom || []; const t = totals(lines, this.boards);
    const assigned = lines.filter(l => l.vendor && l.vendorId).length;
    const risk = riskText(riskCounts(lines.map((l) => ({ part: l.part, need: l.refs.length * this.boards }))));
    const what = this.desktop?.what || (ctx && ctx.isSch ? (this.bomSheets > 1 ? `${this.bomSheets} sheets` : "this sheet") : "this board");
    const stem = (this.desktop?.projectName || (ctx && (ctx.project as { name?: string } | null)?.name) || "bom").replace(/[^\w.-]+/g, "_");
    const quote = this.quotes && summarize(lines.map(l => ({ key: l.key, need: l.refs.length * this.boards, alternates: parseChoices(l.choices).length, chosen: !!(l.vendor || l.mpn) })), this.quotes.lines);
    const bar = h("div", { class: "kp-bar kp-bom-toolbar" },
      h("label", { style: "display:flex;align-items:center;gap:6px" }, "Boards", h("input", { type: "number", id: "kp-boards", min: "1", max: "100000", value: String(this.boards), style: "width:76px",
        oninput: (ev: Event) => { const n = Math.floor(+(ev.target as HTMLInputElement).value); if (n >= 1 && n !== this.boards) { this.boards = Math.min(n, 100000); this.render(); } } })),
      h("span", { id: "kp-bom-sum", style: "flex:1;color:var(--ink-2)" }, lines.length
        ? `${t.parts} parts in ${t.lines} lines on ${what} · ${assigned} with a vendor part${t.matched ? ` · ${money(t.cost, t.currency)} for ${this.boards === 1 ? "one board" : this.boards + " boards"}` : ""}${risk ? ` · ${risk}` : ""}` : ""),
      this.desktop ? h("button", { class: "kp-btn sm", disabled: !this.desktop.signedIn || !lines.length || lines.some(l => l.loading), onclick: () => void this.loadBom() }, "Get Prices") : null,
      this.desktop ? h("button", { class: "kp-btn sm", disabled: this.quoting || !this.desktop.signedIn || !lines.length, onclick: () => void this.quoteBom(lines) }, this.quoting ? "Quoting…" : "Live Quote") : null,
      h("button", { class: "kp-btn", type: "button", id: "kp-bom-match", disabled: (this.desktop ? !this.desktop.signedIn : !ctx || ctx.viewOnly) || !lines.some(l => !l.vendor && l.ids.length),
        title: "Find parts by name or value and footprint on the open sheet or board and review before applying", onclick: () => void this.matchBom() }, "Auto Match LCSC"),
      h("button", { class: "kp-btn", type: "button", id: "kp-bom-jlc", disabled: !lines.length, title: "Comment, Designator, Footprint, LCSC Part #: the file JLCPCB's assembly order asks for", onclick: () => this.download(`${stem}-jlcpcb-bom.csv`, jlcCsv(lines)) }, "JLCPCB BOM"),
      h("button", { class: "kp-btn", type: "button", id: "kp-bom-csv", disabled: !lines.length, title: "Every line with stock and prices, for a spreadsheet", onclick: () => this.download(`${stem}-bom.csv`, fullCsv(lines, this.boards)) }, "Full BOM"));
    const table = h("table", { class: "kp-table", id: "kp-bom" }, h("thead", null, h("tr", null, h("th", null, "References"), h("th", { class: "kp-num" }, "Qty"), h("th", null, "Value"), h("th", null, "Part"), h("th", null, "Status"), h("th", { class: "kp-num" }, "Stock"), h("th", { class: "kp-num" }, "Each"), h("th", { class: "kp-num" }, "Total"))));
    const body = h("tbody"); table.append(body);
    for (const [index, l] of lines.entries()) {
      const offer = quote?.lines[index];
      const need = l.refs.length * this.boards; const p = l.part; const pr = p ? priceAt(p.prices, need) : null;
      const on = !!(this.sel && l.vendor === this.sel.vendor && l.vendorId === this.sel.id);
      const part: Child[] = l.vendor
        ? [h("div", null, (p && p.mpn) || l.mpn || l.vendorId), h("div", { class: "kp-dim" }, this.vendorBadge(l.vendor, p ? p.vendor_name : l.vendor.toUpperCase()), " ", h("span", { class: "kp-mono" }, l.vendorId), l.loading ? h("span", { class: "kp-spin", style: "margin-left:6px" }) : null, l.err ? h("span", { style: "color:var(--err);margin-left:6px", title: l.err }, "not found") : null,
            l.ids.length ? h("button", { class: "kp-btn sm kp-alt", type: "button", style: "margin-left:6px", title: "Parts in the same package to use instead, cheapest in stock first", onclick: (ev: Event) => { ev.stopPropagation(); void this.alternatesFor(l); } }, "Alternates…") : null,
            l.choices ? h("div", { class: "kp-dim", title: CHOICES_FIELD }, `+${parseChoices(l.choices).length} choice${parseChoices(l.choices).length === 1 ? "" : "s"}`) : null)]
        : !l.ids.length ? [h("span", { class: "kp-dim", title: "Open that sheet to give these parts a vendor part" }, "on " + l.elsewhere.join(", "))] : [h("button", { class: "kp-btn sm kp-find", type: "button", title: "Search the vendors for this part and write the choice onto " + l.refs.join(", "), onclick: (ev: Event) => { ev.stopPropagation(); this.findFor(l); } }, "Find a part…"), l.mpn ? h("span", { class: "kp-dim", style: "margin-left:6px" }, l.mpn) : null];
      if (offer) part.push(h("div", { class: "kp-dim", title: offer.risk?.factors.map(f => f.text).join("\n") },
        offer.best ? `${offer.best.offer.vendor_name} · ${money(offer.best.total || 0, offer.best.currency)} · ${offer.risk?.level || "unknown"} risk` : "No quote"));
      body.append(h("tr", { class: "kp-row" + (on ? " on" : "") + (l.vendor ? "" : " kp-nopart"), "data-key": l.key, "data-vendor": l.vendor || "", "data-id": l.vendorId, onclick: () => {
        if (this.desktop) void this.desktop.call("show", { ids: l.ids }).catch(e => this.toast(errText(e)));
        if (l.vendor) void this.select(l.vendor, l.vendorId);
      } },
        h("td", { title: l.refs.join(", ") }, refList(l.refs)), h("td", { class: "kp-num" }, String(need)),
        h("td", null, h("div", null, l.value), h("div", { class: "kp-dim", title: l.footprint }, l.footprint.includes(":") ? l.footprint.slice(l.footprint.indexOf(":") + 1) : l.footprint)),
        h("td", null, ...part),
        (() => { const hl = partHealth(p, need); const col = hl.severity === "bad" ? "var(--err)" : hl.severity === "warn" ? "var(--warn,#b7791f)" : hl.severity === "info" ? "var(--teal)" : "var(--ink-3)";
          return h("td", { "data-bom-status": hl.severity, title: hl.why ? `${hl.why}${p && p.lifecycle ? ` (vendor status: ${p.lifecycle})` : ""}` : "" }, hl.label ? h("span", { style: `display:inline-block;padding:0 6px;border-radius:9px;border:1px solid ${hl.severity === "ok" ? "transparent" : "currentColor"};color:${col};font-size:var(--fs-2xs);white-space:nowrap` }, hl.label) : null); })(),
        h("td", { class: "kp-num", title: p ? `In stock at ${p.vendor_name}` : "", style: p && p.stock !== null && p.stock < need ? "color:var(--err)" : "" }, p && p.stock !== null ? stockText(p.stock) : ""),
        h("td", { class: "kp-num", title: p && pr ? `${p.vendor_name} price for ${pr.qty.toLocaleString("en-US")} or more` : "" }, pr ? money(pr.price, pr.currency) : ""), h("td", { class: "kp-num" }, pr ? money(pr.price * need, pr.currency) : "")));
    }
    const empty = !lines.length ? h("div", { class: "kp-empty" }, h("b", null, `No parts on ${what}.`), h("p", null, "Symbols marked “exclude from BOM” or “do not populate”, and power symbols, are left out.")) : null;
    return h("div", { class: "kp-main" }, bar,
      quote ? h("div", { class: "kp-note" }, `Live quote · ${quote.priced} lines priced · ${money(quote.best_total_usd, "USD")} · ${quote.risk.high + quote.risk.critical} high or critical risk`) : null,
      this.renderChecks(lines), this.bom === null ? h("div", { class: "kp-empty" }, h("span", { class: "kp-spin" }), "Reading the design…") : null,
      this.bom === null ? null : h("div", { class: "kp-list" }, empty || table), this.renderAlternates());
  }

  // ------------------------------------------------------------ libraries
  private async reloadLibs() { try { this.libs = await api.libraries(this.projectId()); } catch { /* the list on screen stands */ } }

  private async openLibrary(id: string) {
    this.libBusy = "open"; this.libNote = ""; this.render();
    try { this.lib = await api.library(id); } catch (e) { this.libNote = errText(e); this.lib = null; }
    this.libBusy = ""; this.sel = null; this.part = null; this.render();
  }

  private async newLibrary(): Promise<string | null> {
    const name = await ask({ title: "New library", input: "", placeholder: "Library name", ok: "Create" }); if (!name || !name.trim()) return null;
    try { const lib = await api.createLibrary(name.trim()); await this.reloadLibs(); return lib.id; } catch (e) { void tell("The library could not be created", errText(e)); return null; }
  }

  private async addTo(libId: string) {
    const p = this.part; if (!p) return;
    let id: string | null = libId;
    if (libId === "+") { id = await this.newLibrary(); if (!id) { this.render(); return; } }
    try {
      const lib = await api.addItem(id!, p.vendor, p.vendor_id); await this.reloadLibs();
      if (this.lib && this.lib.id === lib.id) this.lib = lib;
      this.toast(`Added ${p.mpn || p.vendor_id} to ${lib.name}`);
    } catch (e) { this.partErr = errText(e); }
    this.render();
  }

  private toast(msg: string) { if (this.desktop) this.desktop.toast(msg); else if (this.ctx) this.ctx.toast(msg, 2500); else { this.libNote = msg; } }

  private async removeItem(item: LibraryItem) {
    if (!this.lib) return;
    try { this.lib = await api.removeItem(this.lib.id, item.id); await this.reloadLibs(); if (this.sel && this.sel.vendor === item.vendor && this.sel.id === item.vendor_id) { this.sel = null; this.part = null; } } catch (e) { this.libNote = errText(e); }
    this.render();
  }

  private renderLibList(): HTMLElement {
    const list = h("div", { class: "kp-list" }, this.libs.map((l) => h("div", { class: "kp-lib" + (this.lib && this.lib.id === l.id ? " on" : ""), "data-lib": l.id, onclick: () => void this.openLibrary(l.id) },
      l.name, h("small", null, `${l.items} part${l.items === 1 ? "" : "s"}`, l.project_name ? ` · shared with ${l.project_name}` : "", l.mine ? "" : ` · by ${l.owner_login}`))));
    if (!this.libs.length) list.append(h("div", { class: "kp-empty" }, "No libraries yet."));
    return h("div", { class: "kp-libs" }, list, h("div", { style: "padding:8px;border-top:1px solid var(--line)" },
      h("button", { class: "kp-btn", type: "button", id: "kp-newlib", style: "width:100%", onclick: async () => { const id = await this.newLibrary(); if (id) await this.openLibrary(id); else this.render(); } }, "New Library…")));
  }

  private renderLibrary(): HTMLElement {
    const lib = this.lib;
    if (this.libBusy === "open") return h("div", { class: "kp-main" }, h("div", { class: "kp-empty" }, h("span", { class: "kp-spin" }), "Opening…"));
    if (!lib) return h("div", { class: "kp-main" }, h("div", { class: "kp-empty" }, this.libNote ? h("b", null, this.libNote) : [h("b", null, "A library is a list of part references."), h("p", null, "It stores only where each part comes from and its part numbers. The symbol, footprint and prices are fetched when you use the part, and kept so the library still works when a vendor is unreachable.")]));
    const pid = this.projectId(); const busy = !!this.libBusy;
    const run = async (what: string, fn: () => Promise<void>) => { this.libBusy = what; this.libNote = ""; this.render(); try { await fn(); } catch (e) { this.libNote = errText(e); } this.libBusy = ""; this.render(); };
    const bar = h("div", { class: "kp-bar" },
      h("b", { id: "kp-libname", style: "margin-right:auto" }, lib.name, lib.project_name ? h("span", { class: "kp-badge", style: "margin-left:8px;font-weight:400" }, `shared with ${lib.project_name}`) : null),
      lib.can_edit ? h("button", { class: "kp-btn", type: "button", disabled: busy, onclick: async () => { const n = await ask({ title: "Rename library", input: lib.name, ok: "Rename" }); if (n && n.trim() && n.trim() !== lib.name) void run("rename", async () => { this.lib = await api.updateLibrary(lib.id, { name: n.trim() }); await this.reloadLibs(); }); } }, "Rename…") : null,
      lib.mine && pid && lib.project_id !== pid ? h("button", { class: "kp-btn", type: "button", id: "kp-share", disabled: busy, title: "Everyone in this project can use the library; its editors can add to it", onclick: () => void run("share", async () => { this.lib = await api.updateLibrary(lib.id, { project_id: pid }); await this.reloadLibs(); }) }, "Share with This Project") : null,
      lib.mine && lib.project_id ? h("button", { class: "kp-btn", type: "button", id: "kp-unshare", disabled: busy, onclick: () => void run("share", async () => { this.lib = await api.updateLibrary(lib.id, { project_id: null }); await this.reloadLibs(); }) }, "Stop Sharing") : null,
      h("button", { class: "kp-btn", type: "button", id: "kp-refreshlib", disabled: busy || !lib.items.length, title: "Fetch every part in this library from its vendor again", onclick: () => void run("refresh", async () => { const r = await api.refreshLibrary(lib.id); this.lib = r.library; this.libNote = r.failed.length ? `${r.refreshed} refreshed, ${r.failed.length} could not be reached and kept their saved copy.` : `${r.refreshed} part${r.refreshed === 1 ? "" : "s"} refreshed.`; }) }, this.libBusy === "refresh" ? [h("span", { class: "kp-spin" }), "Refreshing…"] : "Refresh All"),
      h("a", { class: "kp-btn", id: "kp-export", href: api.exportUrl(lib.id), title: "A .kicad_sym symbol library, a .pretty footprint folder and the 3D models, for desktop KiCad" }, "Export for KiCad"),
      lib.mine ? h("button", { class: "kp-btn danger", type: "button", disabled: busy, onclick: async () => { if (await ask({ title: `Delete “${lib.name}”?`, text: "Designs that already use its parts are not affected.", ok: "Delete", danger: true }) !== null) void run("delete", async () => { await api.deleteLibrary(lib.id); this.lib = null; await this.reloadLibs(); }); } }, "Delete") : null);
    const body = lib.items.length
      ? this.partsTable(lib.items.map((i) => ({ key: i.vendor + "\n" + i.vendor_id, vendor: i.vendor, vendor_name: i.vendor_name, vendor_id: i.vendor_id, mpn: i.mpn, manufacturer: i.manufacturer, description: i.description, package: i.package, stock: i.stock, prices: i.prices || [], assembly: i.assembly, item: i })), lib)
      : h("div", { class: "kp-empty" }, h("b", null, "This library is empty."), h("p", null, "Find a part under Search and choose “Add to library…”."));
    return h("div", { class: "kp-main" }, bar, this.libNote ? h("div", { class: "kp-note", id: "kp-libnote" }, this.libNote) : null, h("div", { class: "kp-list", id: "kp-items" }, body));
  }
}

let current: PartsDialog | null = null;
/** A context as of now: the document or sheet may have changed since the dialog opened. */
let ctxSource: (() => ToolCtx | null) | null = null;
function freshCtx(fallback: ToolCtx): ToolCtx { const c = ctxSource ? ctxSource() : null; return c && c.doc ? c : fallback; }

// Desktop places with the native editor. Keep the browser editor and its preferences out of the embedded page.
type Place = typeof import("./place").placePart;
let placePart: Place | undefined;
export function setEditor(fn: () => ToolCtx | null, place: Place) { ctxSource = fn; placePart = place; }
export function openParts(opts: Opts = {}): void { if (current) current.close(); current = new PartsDialog({ ...opts, ctx: opts.ctx || (ctxSource ? ctxSource() : null) }); }
export function closeParts(): void { if (current) current.close(); }
export function isOpen(): boolean { return !!current; }
