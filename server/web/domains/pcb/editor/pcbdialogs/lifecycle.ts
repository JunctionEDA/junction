// pcbdialogs/lifecycle — the design lifecycle dialogs (server/src/lifecycle.rs keeps the records):
//  - Design Blocks pane > Revision History...: a block's revisions, release or obsolete one, restore one into the library
//  - File > Releases...: the project's releases (each a kept version with the checks it passed), Release... and Mark Obsolete
//  - Inspect > Requirements...: requirements with their links to parts, nets, rules, documents and measurements
//  - Symbol / Footprint editor, Inspect > Where Used and Revisions...: the projects that place the part, and its revisions
// The MCP tools releases, requirements, part_revisions and design_blocks (revisions / release / restore) do the same.
import { E } from "../state";
import { state } from "../appstore";
import { assertionsUsable, forgetAssertions, lineText, parseAssertion, runDesignAssertions, type AssertionLine } from "./assertions";
import { centerOn } from "../../dialogs/editor";
import { box, checkField, download, ensureCss, form, h, messageBox, openDialog, selectField, textField } from "./ui";

const CSS = `
.lc{display:flex;flex-direction:column;gap:8px;min-width:0}
.lc .list{border:1px solid var(--line);overflow:auto;max-height:300px;min-height:90px}
.lc table{width:100%;border-collapse:collapse;font-size:var(--fs-sm)}
.lc th,.lc td{padding:3px 6px;border-bottom:1px solid var(--line);text-align:left;vertical-align:top}
.lc th{position:sticky;top:0;background:var(--bg-2,var(--bg))}
.lc tbody tr{cursor:default} .lc tbody tr.sel{background:var(--sel-soft)}
.lc td.st-released,.lc td.st-met{color:var(--ok,#1a7f37)} .lc td.st-obsolete,.lc td.st-failed{color:var(--err,#d1242f)} .lc td.st-draft,.lc td.st-open{color:var(--ink-3)}
.lc .row{display:flex;gap:6px;flex-wrap:wrap}
.lc .note{color:var(--ink-3);font-size:var(--fs-2xs);margin:2px 0}
.lc textarea{width:100%;min-height:60px;font:inherit;font-size:var(--fs-sm);background:var(--bg);color:var(--ink);border:1px solid var(--line);padding:4px;box-sizing:border-box}
`;
let cssDone = false;
function css(): void { ensureCss(); if (cssDone || typeof document === "undefined") return; cssDone = true; const s = document.createElement("style"); s.textContent = CSS; document.head.append(s); }

const projectId = (): string => String((state.project && state.project.projectId) || "");
/** A JSON call to the server; the server's own message on an error. */
export async function lc(path: string, method = "GET", body?: unknown): Promise<any> {
  const r = await fetch(path, { method, credentials: "same-origin", headers: body === undefined ? {} : { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
  const t = await r.text(); let j: any = null; try { j = t ? JSON.parse(t) : null; } catch { j = null; }
  if (!r.ok) throw new Error((j && j.message) || `The server refused the request (${r.status}).`);
  return j;
}
const when = (iso: string): string => { const d = new Date(iso); return isNaN(+d) ? iso : d.toLocaleString(); };
const fail = (title: string) => (e: unknown): void => { messageBox(title, e instanceof Error ? e.message : String(e)); };
const btn = (label: string, fn: () => void, enabled = true): HTMLButtonElement => { const b = h("button", { class: "btn", type: "button", onclick: fn }, label) as HTMLButtonElement; b.disabled = !enabled; return b; };
const readOnly = (): boolean => !!E.viewOnly;

function table<T>(head: string[], rows: T[], cells: (r: T) => (string | Node)[], cls: (r: T) => (string | null)[] = () => [], onPick?: (r: T) => void): HTMLElement {
  let picked: HTMLElement | null = null;
  const body = h("tbody", null, ...rows.map((r) => {
    const c = cls(r); const tr = h("tr", null, ...cells(r).map((x, i) => h("td", c[i] ? { class: c[i]! } : null, x)));
    tr.addEventListener("click", () => { if (picked) picked.classList.remove("sel"); tr.classList.add("sel"); picked = tr; if (onPick) onPick(r); });
    return tr;
  }));
  return h("table", null, h("thead", null, h("tr", null, ...head.map((x) => h("th", null, x)))), body);
}

// ---------------------------------------------------------------- design block revisions

export interface BlockRevisionHooks {
  /** The block's files and metadata as they are now (blocks.ts blockRevisionContent). */
  content(): Promise<unknown>;
  /** Put a revision's content back in the library. */
  restore(content: any): Promise<void>;
}

/** Record a block's current content as its next revision (the editor's saves call this; quiet on failure). */
export async function recordBlockRevision(item: string, content: unknown, note: string, st = "draft"): Promise<any> {
  const pid = projectId(); if (!pid) return null;
  return lc(`/api/projects/${pid}/revisions`, "POST", { kind: "block", item, content, note, state: st });
}

export function openBlockRevisions(item: string, hooks: BlockRevisionHooks): void {
  const pid = projectId(); if (!pid) { messageBox("Revision History", "Revisions are kept for an online project."); return; }
  css();
  const list = h("div", { class: "list" }), status = h("p", { class: "note" }); let picked: any = null;
  const note = textField("", { key: "dbrev-note", placeholder: "what changed" });
  const actions = h("div", { class: "row" });
  async function load(): Promise<void> {
    picked = null; renderButtons();
    try {
      const rows: any[] = (await lc(`/api/projects/${pid}/revisions?kind=block&item=${encodeURIComponent(item)}`)).revisions || [];
      list.replaceChildren(rows.length ? table(["Rev", "State", "Note", "By", "When"], rows, (r) => [String(r.revision), r.state, r.note || "", r.author || "", when(r.createdAt)], (r) => [null, "st-" + r.state], (r) => { picked = r; renderButtons(); })
        : h("p", { class: "note" }, "No revisions yet. Release records the block as the library has it now; every later save records the next one."));
      status.textContent = rows.length ? `${rows.length} revision${rows.length === 1 ? "" : "s"}; the newest first.` : "";
    } catch (e) { list.replaceChildren(h("p", { class: "note" }, e instanceof Error ? e.message : String(e))); }
  }
  function renderButtons(): void {
    const ro = readOnly();
    actions.replaceChildren(
      btn("Release Current", () => void release("released"), !ro),
      btn("Mark Obsolete", () => { if (picked) void lc(`/api/revisions/${picked.id}`, "PATCH", { state: "obsolete" }).then(load, fail("Revision History")); }, !ro && !!picked && picked.state !== "obsolete"),
      btn("Mark Released", () => { if (picked) void lc(`/api/revisions/${picked.id}`, "PATCH", { state: "released" }).then(load, fail("Revision History")); }, !ro && !!picked && picked.state !== "released"),
      btn("Restore", () => void restore(), !ro && !!picked));
  }
  async function release(st: string): Promise<void> {
    try {
      const r = await recordBlockRevision(item, await hooks.content(), note.get() || "Released", st);
      if (r && r.unchanged && r.state !== st) await lc(`/api/revisions/${r.id}`, "PATCH", { state: st, note: note.get() || undefined });
      await load();
    } catch (e) { fail("Revision History")(e); }
  }
  async function restore(): Promise<void> {
    if (!picked) return; const rev = picked.revision;
    messageBox("Restore Revision", `Put revision ${rev} of ${item} back in the library? The block's current files are kept as a revision first.`, [
      { label: "Restore", fn: () => void (async () => {
        try {
          await recordBlockRevision(item, await hooks.content(), "Before restoring revision " + rev).catch(() => null);
          const full = await lc(`/api/revisions/${picked.id}`); await hooks.restore(full.content || {});
          await recordBlockRevision(item, await hooks.content(), `Restored revision ${rev}`); await load();
        } catch (e) { fail("Restore Revision")(e); }
      })() }, { label: "Cancel" }], 1);
  }
  openDialog({ title: `Revision History: ${item}`, width: 640, noOk: true, persist: "dbrev",
    build(body) { body.append(h("div", { class: "lc" }, list, status, form([["Note:", note.el]], true), actions)); void load(); }, ok: () => true });
}

// ---------------------------------------------------------------- releases

/** The open document's ERC or DRC counts, for a release made from the editor. */
async function openDocChecks(): Promise<Record<string, unknown>> {
  try {
    const { runChecks } = await import("../../ai/design");
    const r: any = await runChecks({});
    return { [r.check === "ERC" || (E.kdoc && E.kdoc.type === "sch") ? "erc" : "drc"]: { errors: r.errors ?? 0, warnings: r.warnings ?? 0, document: r.document } };
  } catch (e) { return { error: e instanceof Error ? e.message : String(e) }; }
}

export function openReleases(): void {
  const pid = projectId(); if (!pid) { messageBox("Releases", "Releases are kept for an online project."); return; }
  css();
  const list = h("div", { class: "list" }), detail = h("div", { class: "note" }), actions = h("div", { class: "row" }); let picked: any = null; let rows: any[] = [];
  async function load(): Promise<void> {
    picked = null; detail.textContent = ""; renderButtons();
    try {
      rows = (await lc(`/api/projects/${pid}/releases`)).releases || [];
      list.replaceChildren(rows.length ? table(["Revision", "State", "Checks", "Notes", "By", "When"], rows, (r) => [r.revision, r.state, checksText(r.checks), r.notes || "", r.author || "", when(r.createdAt)], (r) => [null, "st-" + r.state], (r) => { picked = r; showDetail(); renderButtons(); })
        : h("p", { class: "note" }, "No releases yet. Release... keeps the project as it is now, for good, under a revision name."));
    } catch (e) { list.replaceChildren(h("p", { class: "note" }, e instanceof Error ? e.message : String(e))); }
  }
  function checksText(c: any): string {
    if (!c || typeof c !== "object") return ""; if (c.skipped) return "not run";
    return Object.entries(c).filter(([, v]: [string, any]) => v && typeof v === "object" && "errors" in v).map(([k, v]: [string, any]) => `${k.toUpperCase()} ${v.errors}/${v.warnings}`).join(", ");
  }
  function showDetail(): void {
    if (!picked) return;
    detail.replaceChildren(`Kept as the version "Release ${picked.revision}" (open it from History). `, ...(picked.fabLink ? [h("a", { href: picked.fabLink, target: "_blank", rel: "noopener" }, "Fabrication package")] : []));
  }
  function renderButtons(): void {
    actions.replaceChildren(btn("Release...", releaseDialog, !readOnly()),
      btn("Mark Obsolete", () => { if (picked) void lc(`/api/releases/${picked.id}`, "PATCH", { state: "obsolete" }).then(load, fail("Releases")); }, !readOnly() && !!picked && picked.state !== "obsolete"),
      btn("Export as CSV...", () => download("releases.csv", ["revision,state,checks,notes,author,created"].concat(rows.map((r) => [r.revision, r.state, `"${checksText(r.checks)}"`, `"${String(r.notes || "").replace(/"/g, '""')}"`, r.author || "", r.createdAt].join(","))).join("\n") + "\n", "text/csv"), rows.length > 0));
  }
  function releaseDialog(): void {
    const used = new Set(rows.map((r) => r.revision));
    const next = (() => { const last = rows[0] && rows[0].revision; if (!last) return "A"; if (/^[A-Y]$/.test(last)) return String.fromCharCode(last.charCodeAt(0) + 1); const m = /^(.*?)(\d+)$/.exec(last); return m ? m[1] + (Number(m[2]) + 1) : ""; })();
    const rev = textField(used.has(next) ? "" : next, { placeholder: "A, 1.0" }), fab = textField("", { placeholder: "token or link (optional)" });
    const notes = h("textarea", { placeholder: "What changed; the build quantity" }) as HTMLTextAreaElement;
    const runChecks = checkField(true, `Run ${E.kdoc && E.kdoc.type === "sch" ? "ERC" : "DRC"} on the open document first`, { key: "rel-checks" });
    openDialog({ title: "Release Project", width: 480, okLabel: "Release",
      build(body) { body.append(h("div", { class: "lc" }, h("p", { class: "note" }, "The project as it is now is kept for good as a named version; the release records the checks it passed."), form([["Revision:", rev.el], ["Fabrication share:", fab.el]]), box("Notes", notes), runChecks.el)); },
      ok: () => {
        const r = rev.get().trim(); if (!r) { messageBox("Release Project", "Give the release a revision name."); return false; }
        if (used.has(r)) { messageBox("Release Project", `Revision ${r} is already released.`); return false; }
        void (async () => {
          const checks = runChecks.get() ? await openDocChecks() : { skipped: true };
          const bad = Object.values(checks).some((v: any) => v && v.errors > 0);
          const go = async () => { try { await lc(`/api/projects/${pid}/releases`, "POST", { revision: r, notes: notes.value, checks, fabToken: fab.get().trim().split("/").pop() || undefined }); await load(); } catch (e) { fail("Release Project")(e); } };
          if (bad) messageBox("Release Project", `The checks found errors (${checksText(checks)}). Release anyway, with them recorded?`, [{ label: "Release", fn: () => void go() }, { label: "Cancel" }], 1);
          else await go();
        })();
        return true;
      } });
  }
  openDialog({ title: "Releases", width: 760, noOk: true, persist: "releases",
    build(body) { body.append(h("div", { class: "lc" }, list, detail, actions)); void load(); }, ok: () => true });
}

// ---------------------------------------------------------------- requirements

const STATUS: [string, string][] = [["open", "Open"], ["met", "Met"], ["failed", "Failed"], ["waived", "Waived"]];
const LINKS: [string, string][] = [["ref", "Part"], ["net", "Net"], ["rule", "Rule"], ["document", "Document"], ["measure", "Measurement"]];

export function openRequirements(ctx?: ToolCtx): void {
  const pid = projectId(); if (!pid) { messageBox("Requirements", "Requirements are kept for an online project."); return; }
  css();
  const list = h("div", { class: "list" }), actions = h("div", { class: "row" }), summary = h("p", { class: "note" }), detail = h("div", { class: "list", style: "min-height:0;max-height:150px;display:none" }); let picked: any = null; let rows: any[] = [];
  // the engine's answer of the last Run Assertions here: it has the items and the place of each line, which the server does not keep
  const fresh = new Map<number, AssertionLine[]>();
  const checkText = (r: any): string => {
    if (!r.assertion) return "";
    if (!r.result || !Array.isArray(r.result.lines)) return "not run yet";
    const bad = r.result.lines.filter((l: any) => !l.pass); const l = bad[0] || r.result.lines[0];
    const m = l && typeof l.measured === "number" ? ` ${l.measured}${l.unit === "%" ? "%" : l.unit ? " " + l.unit : ""}` : "";
    return `${r.result.pass ? "Pass" : "Fail"}${m}${r.result.lines.length > 1 ? ` (${r.result.lines.length - bad.length}/${r.result.lines.length})` : ""}`;
  };
  function showDetail(r: any | null): void {
    const lines: AssertionLine[] = r ? (fresh.get(r.id) || (r.result && r.result.lines) || []) : [];
    if (!r || !r.assertion) { detail.style.display = "none"; return; }
    detail.style.display = "";
    detail.replaceChildren(lines.length ? table(["Check", "Limit", "Measured", "Result"], lines, (l) => [l.line, l.limit, typeof l.measured === "number" ? `${l.measured}${l.unit === "%" ? "%" : l.unit ? " " + l.unit : ""}` : "", `${l.pass ? "Pass" : "Fail"}${l.detail ? ": " + l.detail : ""}`], (l) => [null, null, null, l.pass ? "st-met" : "st-failed"],
      (l) => { if (!ctx) return; if (l.ids && l.ids.length) { ctx.setHighlight(new Set(l.ids)); ctx.requestRender(); } if (l.at) centerOn(l.at[0], l.at[1]); })
      : h("p", { class: "note" }, assertionsUsable() ? "Not measured yet: Run Assertions." : "Not measured yet. Open the board and choose Run Assertions."));
  }
  async function runAll(): Promise<void> {
    if (!assertionsUsable()) { messageBox("Requirements", "Assertions are measured on the board: open the board, then Run Assertions."); return; }
    try {
      const run = await runDesignAssertions({ fresh: true }); if (!run) { messageBox("Requirements", "The board engine could not measure the assertions."); return; }
      fresh.clear(); for (const r of run.results) fresh.set(r.id, r.lines);
      const keep = picked ? picked.id : null; await load();
      if (keep !== null) { picked = rows.find((r) => r.id === keep) || null; renderButtons(); showDetail(picked); }
      summary.textContent = `${run.passed} of ${run.passed + run.failed} assertions pass. ` + summary.textContent;
    } catch (e) { fail("Requirements")(e); }
  }
  async function load(): Promise<void> {
    picked = null; renderButtons(); showDetail(null); forgetAssertions();
    try {
      rows = (await lc(`/api/projects/${pid}/requirements`)).requirements || [];
      const linkText = (r: any) => r.links.map((l: any) => `${l.kind}: ${l.target}${l.note ? ` (${l.note})` : ""}`).join("; ");
      list.replaceChildren(rows.length ? table(["Key", "Title", "Status", "Linked to", "Verification", "Assertion", "Check"], rows, (r) => [r.key, r.title, r.status, linkText(r), r.verification || "", r.assertion || "", checkText(r)], (r) => [null, null, "st-" + r.status, null, null, null, r.result ? (r.result.pass ? "st-met" : "st-failed") : "st-open"], (r) => { picked = r; renderButtons(); highlight(r); showDetail(r); })
        : h("p", { class: "note" }, "No requirements yet. Add one, or import a CSV with the columns key, title, text, status."));
      const n = (s: string) => rows.filter((r) => r.status === s).length;
      summary.textContent = rows.length ? `${rows.length} requirements: ${n("met")} met, ${n("waived")} waived, ${n("open")} open, ${n("failed")} failed; ${rows.filter((r) => !r.links.length).length} not linked to the design.` : "";
      renderButtons();   // Run Assertions and Export as CSV go by the rows that just arrived
    } catch (e) { list.replaceChildren(h("p", { class: "note" }, e instanceof Error ? e.message : String(e))); }
  }
  function highlight(r: any): void {
    if (!ctx || !E.kdoc) return; const ids = new Set<string>();
    for (const l of r.links) for (const it of E.kdoc.items.values() as Iterable<any>) {
      if (l.kind === "ref" && it.ref === l.target) ids.add(it.id);
    }
    ctx.setHighlight(ids.size ? ids : null); ctx.requestRender();
  }
  function renderButtons(): void {
    const ro = readOnly();
    actions.replaceChildren(btn("Add...", () => edit(null), !ro), btn("Edit...", () => edit(picked), !ro && !!picked),
      btn("Link Selection", () => void linkSelection(), !ro && !!picked && !!ctx && !!(ctx.selection && ctx.selection.size)),
      btn("Delete", () => { if (picked) messageBox("Requirements", `Delete ${picked.key}?`, [{ label: "Delete", fn: () => void lc(`/api/requirements/${picked.id}`, "DELETE").then(load, fail("Requirements")) }, { label: "Cancel" }], 1); }, !ro && !!picked),
      btn("Run Assertions", () => void runAll(), rows.some((r) => r.assertion)),
      btn("Import CSV...", importCsv, !ro), btn("Export as CSV...", exportCsv, rows.length > 0));
  }
  async function linkSelection(): Promise<void> {
    if (!picked || !ctx || !E.kdoc) return; const add: any[] = [];
    for (const id of ctx.selection || []) { const it: any = E.kdoc.items.get(id); if (it && it.ref) add.push({ kind: "ref", target: String(it.ref) }); }
    const links = picked.links.concat(add.filter((l) => !picked.links.some((x: any) => x.kind === l.kind && x.target === l.target)));
    try { await lc(`/api/requirements/${picked.id}`, "PATCH", { links }); await load(); } catch (e) { fail("Requirements")(e); }
  }
  function edit(r: any | null): void {
    const key = textField(r ? r.key : "", { ro: !!r, placeholder: "next REQ-n" }), title = textField(r ? r.title : ""), verif = textField(r ? r.verification : "", { placeholder: "test, analysis, inspection" });
    const status = selectField<string>(r ? r.status : "open", STATUS);
    const text = h("textarea", null, r ? r.text : "") as HTMLTextAreaElement;
    const assertion = h("textarea", { "data-k": "req-assertion", placeholder: "length USB_DP USB_DN <= 50 mm\ndecap U1 within 2 mm", spellcheck: "false" }, r ? r.assertion || "" : "") as HTMLTextAreaElement;
    const assertNote = h("p", { class: "note" }, "One check per line, measured on the board after every edit: length, match, impedance, decap, ir_drop, vias, width, routed, distance.");
    const explain = async (): Promise<boolean> => {
      const t = assertion.value.trim(); if (!t) { assertNote.textContent = "One check per line, measured on the board after every edit: length, match, impedance, decap, ir_drop, vias, width, routed, distance."; assertNote.style.color = ""; return true; }
      const p = await parseAssertion(t); if (!p) return true;   // no board engine here: the board's editor checks it
      if (p.errors.length) { assertNote.textContent = p.errors.map((e) => `"${e.line}": ${e.message}`).join(" "); assertNote.style.color = "var(--err,#d1242f)"; return false; }
      assertNote.textContent = p.lines.map((l) => `${l.check}: ${l.limit}`).join("; "); assertNote.style.color = ""; return true;
    };
    assertion.addEventListener("change", () => void explain());
    const links: any[] = r ? r.links.map((l: any) => ({ ...l })) : [];
    const linkList = h("div", { class: "list" }); const lk = selectField<string>("ref", LINKS, { key: "req-link-kind" }), lt = textField("", { placeholder: "U1, VBUS, a rule name..." }), ln = textField("", { placeholder: "note" });
    const showLinks = (): void => { linkList.replaceChildren(...(links.length ? links.map((l, i) => h("div", { class: "row" }, `${(LINKS.find((x) => x[0] === l.kind) || ["", l.kind])[1]}: ${l.target}${l.note ? ` (${l.note})` : ""}`, btn("Remove", () => { links.splice(i, 1); showLinks(); }))) : [h("p", { class: "note" }, "Not linked to the design yet.")])); };
    openDialog({ title: r ? `Edit ${r.key}` : "Add Requirement", width: 560, okLabel: r ? "OK" : "Add",
      build(body) {
        body.append(h("div", { class: "lc" }, form([["Key:", key.el], ["Title:", title.el], ["Status:", status.el], ["Verification:", verif.el]]), box("Text", text), box("Assertion", assertion, assertNote),
          box("Linked to", linkList, h("div", { class: "row" }, lk.el, lt.el, ln.el, btn("Add Link", () => { const t = lt.get().trim(); if (!t) return; links.push({ kind: lk.get(), target: t, ...(ln.get().trim() ? { note: ln.get().trim() } : {}) }); lt.set(""); ln.set(""); showLinks(); })))));
        showLinks();
      },
      ok: () => {
        if (!title.get().trim()) { messageBox("Requirements", "A requirement needs a title."); return false; }
        const body = { title: title.get(), text: text.value, status: status.get(), verification: verif.get(), links, assertion: assertion.value };
        void explain().then((ok) => { if (!ok) messageBox("Requirements", "The assertion has a line the board engine cannot read: " + assertNote.textContent); });
        void (r ? lc(`/api/requirements/${r.id}`, "PATCH", body) : lc(`/api/projects/${pid}/requirements`, "POST", Object.assign(body, { key: key.get().trim() || undefined }))).then(load, fail("Requirements"));
        return true;
      } });
  }
  function importCsv(): void {
    const inp = h("input", { type: "file", accept: ".csv,text/csv" }) as HTMLInputElement;
    inp.addEventListener("change", () => { const f = inp.files && inp.files[0]; if (!f) return; void f.text().then(async (t) => {
      const { parseRequirementsCsv } = await import("./lifecycle-csv"); const parsed = parseRequirementsCsv(t);
      if (parsed.error) { messageBox("Import Requirements", parsed.error); return; }
      const have = new Map(rows.map((x) => [x.key, x])); let added = 0, updated = 0; const errs: string[] = [];
      for (const q of parsed.rows) {
        try { if (q.key && have.has(q.key)) { await lc(`/api/requirements/${have.get(q.key).id}`, "PATCH", { title: q.title, text: q.text, status: q.status, verification: q.verification }); updated++; } else { await lc(`/api/projects/${pid}/requirements`, "POST", q); added++; } }
        catch (e) { errs.push(`${q.key || q.title}: ${e instanceof Error ? e.message : String(e)}`); }
      }
      await load(); messageBox("Import Requirements", `${added} added, ${updated} updated.${errs.length ? "\n" + errs.slice(0, 10).join("\n") : ""}`);
    }); });
    inp.click();
  }
  function exportCsv(): void {
    const q = (s: string) => `"${String(s || "").replace(/"/g, '""')}"`;
    download("requirements.csv", ["key,title,text,status,verification,links,assertion,check"].concat(rows.map((r) => [r.key, q(r.title), q(r.text), r.status, q(r.verification), q(r.links.map((l: any) => `${l.kind}:${l.target}`).join("; ")), q(r.assertion || ""), q(r.result && Array.isArray(r.result.lines) ? r.result.lines.map((l: AssertionLine) => lineText(l)).join("; ") : "")].join(","))).join("\n") + "\n", "text/csv");
  }
  openDialog({ title: "Requirements", width: 860, noOk: true, persist: "requirements",
    build(body) { body.append(h("div", { class: "lc" }, list, detail, summary, actions)); void load(); },
    ok: () => { if (ctx) { ctx.setHighlight(null); ctx.requestRender(); } return true; },
    cancel: () => { if (ctx) { ctx.setHighlight(null); ctx.requestRender(); } return true; } });
}

// ---------------------------------------------------------------- where used and part revisions

/** Where Used and Revisions for a library part: id "Lib:Name", text its current s-expression (null: not loaded). */
export function openWhereUsed(kind: "symbol" | "footprint", id: string, text: () => string | null, project?: string): void {
  css();
  const used = h("div", { class: "list" }), revs = h("div", { class: "list" }), note = textField("", { placeholder: "what changed" }), actions = h("div", { class: "row" });
  const pid = project || projectId(); let picked: any = null;
  async function load(): Promise<void> {
    try {
      const r = await lc(`/api/where-used?item=${encodeURIComponent(id)}&kind=${kind}`);
      const rows: any[] = r.projects.flatMap((p: any) => p.documents.map((d: any) => ({ project: p.project, owner: p.owner, projectId: p.projectId, document: d.document, refs: d.refs })));
      used.replaceChildren(rows.length ? table(["Project", "Owner", kind === "footprint" ? "Board" : "Sheet", "References"], rows, (x) => [h("a", { href: `/p/${x.projectId}/edit`, target: "_blank", rel: "noopener" }, x.project), x.owner, x.document, x.refs.join(", ")])
        : h("p", { class: "note" }, `${id} is not placed in any project you can open.`));
    } catch (e) { used.replaceChildren(h("p", { class: "note" }, e instanceof Error ? e.message : String(e))); }
    if (!pid) { revs.replaceChildren(h("p", { class: "note" }, "Revisions are kept for a library in an online project.")); renderButtons(); return; }
    try {
      const rows: any[] = (await lc(`/api/projects/${pid}/revisions?kind=${kind}&item=${encodeURIComponent(id)}`)).revisions || [];
      revs.replaceChildren(rows.length ? table(["Rev", "State", "Note", "By", "When"], rows, (r) => [String(r.revision), r.state, r.note || "", r.author || "", when(r.createdAt)], (r) => [null, "st-" + r.state], (r) => { picked = r; renderButtons(); })
        : h("p", { class: "note" }, "No revisions yet: Release Current records the part as it is now."));
    } catch (e) { revs.replaceChildren(h("p", { class: "note" }, e instanceof Error ? e.message : String(e))); }
    renderButtons();
  }
  function renderButtons(): void {
    const ro = readOnly() || !pid;
    actions.replaceChildren(
      btn("Release Current", () => { const t = text(); if (!t) { messageBox("Where Used", "The part is not loaded."); return; }
        void lc(`/api/projects/${pid}/revisions`, "POST", { kind, item: id, content: { text: t }, note: note.get() || "Released", state: "released" }).then(async (r) => { if (r.unchanged && r.state !== "released") await lc(`/api/revisions/${r.id}`, "PATCH", { state: "released" }); await load(); }, fail("Where Used")); }, !ro),
      btn("Mark Obsolete", () => { if (picked) void lc(`/api/revisions/${picked.id}`, "PATCH", { state: "obsolete" }).then(load, fail("Where Used")); }, !ro && !!picked),
      btn("Save Revision As...", () => { if (picked) void lc(`/api/revisions/${picked.id}`).then((r) => download(`${id.split(":")[1]}-rev${picked.revision}.${kind === "footprint" ? "kicad_mod" : "kicad_sym"}`, String((r.content && r.content.text) || ""), "text/plain"), fail("Where Used")); }, !!picked));
  }
  openDialog({ title: `Where Used and Revisions: ${id}`, width: 720, noOk: true, persist: "whereused",
    build(body) { body.append(h("div", { class: "lc" }, h("div", { class: "note" }, "Placed in"), used, h("div", { class: "note" }, "Revisions"), revs, form([["Note:", note.el]], true), actions)); void load(); }, ok: () => true });
}
