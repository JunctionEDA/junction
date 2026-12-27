// askdoc.ts — a small dialog that asks which document of the project something is made of (a drawing: of which
// part studio or assembly), drawn like the app's other small dialogs (askname.ts, shared/components/msgbox.ts): a
// list of the documents with their kind's icon, the arrow keys move, Enter chooses, Esc cancels.  Resolves the
// document chosen, or null on Cancel.
import { documentKind } from "../../domains/registry";

export interface AskDocEntry { docId: string; path: string; docType: string }

const SVG = "http://www.w3.org/2000/svg";
function glyph(markup: string, tint?: string): SVGSVGElement {
  const g = document.createElementNS(SVG, "svg");
  g.setAttribute("viewBox", "0 0 24 24"); g.setAttribute("width", "15"); g.setAttribute("height", "15"); g.setAttribute("aria-hidden", "true");
  g.setAttribute("fill", "none"); g.setAttribute("stroke", "currentColor"); g.setAttribute("stroke-width", "1.5"); g.setAttribute("stroke-linecap", "round"); g.setAttribute("stroke-linejoin", "round");
  g.style.cssText = `flex:none;color:${tint ? `var(--${tint})` : "var(--ink-2)"}`;
  g.innerHTML = markup;
  return g;
}

export function askDoc<T extends AskDocEntry>(title: string, o: { label?: string; ok?: string; docs: readonly T[] }): Promise<T | null> {
  return new Promise((resolve) => {
    if (typeof document === "undefined" || !o.docs.length) { resolve(null); return; }
    const el = <K extends keyof HTMLElementTagNameMap>(tag: K, cls: string): HTMLElementTagNameMap[K] => { const e = document.createElement(tag); e.className = cls; return e; };
    const ov = el("div", "kd-overlay"); ov.style.zIndex = "10050"; ov.dataset.k = "ask-doc";
    const dlg = el("div", "kd-dialog"); dlg.setAttribute("role", "dialog"); dlg.setAttribute("aria-label", title); dlg.style.cssText = "width:min(440px, calc(100vw - 32px))";
    const head = el("div", "kd-title"); const t = document.createElement("span"); t.textContent = title; head.append(t);
    const body = el("div", "kd-body");
    const cap = document.createElement("div"); cap.textContent = o.label || "Which document?"; cap.style.cssText = "margin:4px 0 6px";
    const list = el("div", ""); list.setAttribute("role", "listbox"); list.tabIndex = 0; list.dataset.k = "ask-doc-list";
    list.style.cssText = "max-height:min(320px, 50vh);overflow:auto;background:var(--panel);border:1px solid var(--line);border-radius:3px;outline:none";
    let cur = 0;
    const rows = o.docs.map((d, i) => {
      const kind = documentKind(d.docType);
      const row = el("div", ""); row.setAttribute("role", "option"); row.dataset.doc = d.docId;
      row.style.cssText = "display:flex;align-items:center;gap:8px;height:28px;padding:0 8px;cursor:default;white-space:nowrap";
      const base = d.path.split("/").pop() || d.path, dir = d.path.includes("/") ? d.path.slice(0, d.path.lastIndexOf("/")) : "";
      const name = document.createElement("span"); name.textContent = base.replace(/\.[^.]+$/, ""); name.style.cssText = "overflow:hidden;text-overflow:ellipsis";
      const what = document.createElement("span"); what.textContent = (kind ? kind.title : "Document") + (dir ? ` · ${dir}` : "");
      what.style.cssText = "margin-left:auto;padding-left:12px;color:var(--ink-3);font-size:11px;overflow:hidden;text-overflow:ellipsis";
      row.append(glyph(kind ? kind.icon : '<path d="M6 3h8l4 4v14H6z"/><path d="M14 3v4h4"/>', kind && kind.tint), name, what);
      row.addEventListener("mousedown", (ev) => { ev.preventDefault(); select(i); list.focus(); });
      row.addEventListener("dblclick", () => done(o.docs[i]));
      list.append(row);
      return row;
    });
    const select = (i: number): void => {
      cur = Math.max(0, Math.min(rows.length - 1, i));
      rows.forEach((r, k) => { const on = k === cur; r.setAttribute("aria-selected", String(on)); r.style.background = on ? "var(--sel)" : ""; });
      rows[cur].scrollIntoView({ block: "nearest" });
    };
    body.append(cap, list);
    const foot = el("div", "kd-foot"); const spacer = el("span", "spacer");
    const cancel = el("button", "btn"); cancel.type = "button"; cancel.textContent = "Cancel";
    const ok = el("button", "btn primary"); ok.type = "button"; ok.textContent = o.ok || "OK"; ok.dataset.k = "ask-doc-ok";
    foot.append(spacer, cancel, ok); dlg.append(head, body, foot); ov.append(dlg);
    const done = (v: T | null): void => { ov.remove(); resolve(v); };
    cancel.addEventListener("click", () => done(null)); ok.addEventListener("click", () => done(o.docs[cur]));
    ov.addEventListener("keydown", (ev) => {
      ev.stopPropagation();
      if (ev.key === "Escape") { ev.preventDefault(); done(null); }
      else if (ev.key === "Enter") { ev.preventDefault(); done(o.docs[cur]); }
      else if (ev.key === "ArrowDown") { ev.preventDefault(); select(cur + 1); }
      else if (ev.key === "ArrowUp") { ev.preventDefault(); select(cur - 1); }
      else if (ev.key === "Home") { ev.preventDefault(); select(0); }
      else if (ev.key === "End") { ev.preventDefault(); select(rows.length - 1); }
    });
    ov.addEventListener("mousedown", (ev) => { if (ev.target === ov) done(null); });
    document.body.append(ov); select(0); list.focus();
  });
}
