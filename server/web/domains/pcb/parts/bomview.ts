// bomview.ts — the bill of materials of a PCB as a view of its own: the BOM sub-tab of a PCB's tab.
//
// The same BOM as the Vendor Parts dialog's (bom.ts collect / totals / CSV writers, and the vendor lookups of
// api.ts), laid out as a page: one line per distinct part of the PCB's schematic (every sheet), with its
// references, quantity, value, footprint, the vendor part its symbols name, stock and price for the number of
// boards asked for, and the two exports.
//
// It reads the schematic of ITS PCB and of no other: the sheets come from the project's list by the PCB's key
// (web/platform/doctabs/pcbs.ts), each as it is now (the stored file with the edits made since, the way the
// editor opens it).  The shell opens it like a tab: it is the editor of the "@bom" view
// (web/platform/documents/host.ts), whose document id is "bom:<PCB key>".
import { registerDocumentEditor, type DocumentHostContext } from "../../../platform/documents/host";
import { pcbsOf, relativePath, type Pcb, type PcbDoc } from "../../../platform/doctabs/pcbs";
import { api, type Part } from "./api";
import { collect, fullCsv, jlcCsv, priceAt, totals, type BomLine } from "./bom";
import { bomChecks, parseChoices } from "./bom-checks";
import { quoteItems, summarize, type QuoteReply, type QuoteSummary, type Risk } from "./supply";
import { plmLines, renderTemplate, templatesOf, type BomTemplate } from "./bom-templates";
import { fillLifecycles, partHealth, riskCounts, riskText } from "./lifecycle";

type Child = Node | string | null | undefined | false;
function h<K extends keyof HTMLElementTagNameMap>(tag: K, attrs?: Record<string, unknown> | null, ...kids: (Child | Child[])[]): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === null || v === undefined || v === false) continue;
    if (k === "class") el.className = String(v);
    else if (k === "style") el.style.cssText = String(v);
    else if (k.startsWith("on") && typeof v === "function") el.addEventListener(k.slice(2), v as EventListener);
    else if (k === "value") (el as HTMLInputElement).value = String(v);
    else if (v === true) el.setAttribute(k, "");
    else el.setAttribute(k, String(v));
  }
  for (const c of kids.flat()) if (c !== null && c !== undefined && c !== false) el.append(c);
  return el;
}

const money = (n: number, currency: string): string => { try { return new Intl.NumberFormat("en-US", { style: "currency", currency: currency || "USD", maximumFractionDigits: n < 1 ? 4 : 2 }).format(n); } catch (e) { return `${n.toFixed(n < 1 ? 4 : 2)} ${currency}`; } };
const stockText = (n: number): string => (n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e4 ? `${Math.round(n / 1000)}k` : n.toLocaleString("en-US"));

/** A schematic sheet as it is now: the stored file with the edits made since applied (the editor's own way, doc.ts openDoc). */
export async function readSheet(K: KiCadCanvasApi, docId: string, get: typeof fetch = fetch): Promise<KDoc | null> {
  const r = await get(`/api/docs/${docId}/content?v=${Date.now()}`);
  if (!r.ok) return null;
  const text = await r.text();
  const seq = Number(r.headers.get("x-snapshot-seq")) || 0, head = Number(r.headers.get("x-head-seq")) || 0;
  let doc: KDoc;
  try { doc = K.parseDoc(text, "kicad_sch"); } catch (e) { return null; }
  if (head > seq) {
    try {
      const o = await get(`/api/docs/${docId}/ops?since=${seq}`);
      if (o.ok) {
        const j = await o.json() as { ops?: { changes?: unknown[] }[] };
        for (const op of j.ops || []) for (const c of op.changes || []) { try { K.applyChange(doc, c as never, 1e4); } catch (e) { /* an edit this reader does not know: the line may be stale */ } }
      }
    } catch (e) { /* a guest may not read the edits: the stored file stands */ }
  }
  return doc;
}

/** The BOM lines of a PCB: its root sheet and every other sheet of it. */
export async function pcbBom(K: KiCadCanvasApi, pcb: Pcb<PcbDoc>, get: typeof fetch = fetch): Promise<{ lines: BomLine[]; sheets: number }> {
  if (!pcb.sheets.length) return { lines: [], sheets: 0 };
  const read = await Promise.all(pcb.sheets.map(async (d) => ({ d, doc: await readSheet(K, d.docId, get).catch(() => null) })));
  const got = read.filter((x) => x.doc) as { d: PcbDoc; doc: KDoc }[];
  if (!got.length) throw new Error("The schematic could not be read.");
  const [root, ...rest] = got;
  return { lines: collect(K, root.doc, true, rest.map((x) => ({ name: relativePath(pcb.dir, x.d.path).replace(/\.kicad_sch$/, ""), doc: x.doc }))), sheets: got.length };
}

const CSS = `
.bomv{display:flex;flex-direction:column;height:100%;min-height:0;background:var(--paper);color:var(--ink);font-size:var(--fs-base)}
.bomv-head{display:flex;flex-wrap:wrap;align-items:flex-end;gap:12px 24px;padding:20px 24px 14px}
.bomv-head h1{margin:0;font-size:var(--fs-xl);font-weight:600}
.bomv-head p{margin:2px 0 0;color:var(--ink-2)}
.bomv-bar{display:flex;flex-wrap:wrap;align-items:center;gap:8px;padding:8px 24px;border-top:1px solid var(--line);border-bottom:1px solid var(--line);background:var(--bench)}
.bomv-bar label{display:flex;align-items:center;gap:6px;color:var(--ink-2)}
.bomv-body{flex:1;min-height:0;overflow:auto}
.bomv table{width:100%;border-collapse:collapse}
.bomv th{position:sticky;top:0;z-index:1;background:var(--bench);border-bottom:1px solid var(--line);padding:6px 10px;text-align:left;font:500 var(--fs-2xs) var(--mono);text-transform:uppercase;color:var(--ink-3);white-space:nowrap}
.bomv td{padding:7px 10px;border-bottom:1px solid color-mix(in srgb, var(--line) 50%, transparent);vertical-align:top}
.bomv th:first-child,.bomv td:first-child{padding-left:24px}
.bomv th:last-child,.bomv td:last-child{padding-right:24px}
.bomv tbody tr:hover{background:var(--sel-soft)}
.bomv .num{text-align:right;font-family:var(--mono);font-size:var(--fs-sm);white-space:nowrap}
.bomv .refs{font-family:var(--mono);font-size:var(--fs-sm);color:var(--teal);max-width:26ch;overflow-wrap:anywhere}
.bomv .dim{color:var(--ink-3);font-size:var(--fs-sm)}
.bomv .mono{font-family:var(--mono);font-size:var(--fs-sm)}
.bomv tfoot td{position:sticky;bottom:0;background:var(--bench);border-top:1px solid var(--line);font-weight:600}
.bomv-empty{padding:48px 24px;text-align:center;color:var(--ink-2)}
.bomv .short{color:var(--err)}
.bomv .life{display:inline-block;padding:1px 6px;border-radius:9px;font:500 var(--fs-2xs) var(--mono);white-space:nowrap;border:1px solid currentColor}
.bomv .life.ok{color:var(--ink-3);border-color:transparent}
.bomv .life.info{color:var(--teal)}
.bomv .life.warn{color:var(--warn,#b7791f)}
.bomv .life.bad{color:var(--err)}
.bomv tr.risk-bad td:first-child{box-shadow:inset 3px 0 0 var(--err)}
.bomv tr.risk-warn td:first-child{box-shadow:inset 3px 0 0 var(--warn,#b7791f)}
.bomv .risk{display:inline-block;min-width:2.6em;text-align:center;padding:1px 6px;border-radius:9px;font:500 var(--fs-2xs) var(--mono);border:1px solid currentColor;cursor:help}
.bomv .risk.low{color:var(--ink-3);border-color:transparent}
.bomv .risk.medium{color:var(--teal)}
.bomv .risk.high{color:var(--warn,#b7791f)}
.bomv .risk.critical{color:var(--err)}
.bomv tr.offers td{background:var(--bench);padding:4px 10px 10px 48px}
.bomv tr.offers table{width:auto;min-width:60%}
.bomv tr.offers table th,.bomv tr.offers table td{position:static;background:none;border:0;padding:2px 12px 2px 0}
.bomv tr.offers table tr.best td{font-weight:600}
.bomv-supply{padding:8px 24px;border-bottom:1px solid var(--line);display:flex;flex-wrap:wrap;gap:6px 24px;color:var(--ink-2)}
.bomv-supply b{color:var(--ink)}
.bomv .clickable{cursor:pointer}
`;

class BomView {
  private root: HTMLElement;
  private lines: BomLine[] | null = null;
  private sheets = 0;
  private boards = 1;
  private error = "";
  private gen = 0;
  private closed = false;
  private onFocus = () => { void this.load(false); };
  /** live pricing across distributors (supply.ts), when asked for */
  private quote: QuoteReply | null = null;
  private quoting = false;
  private quoteError = "";
  private open = new Set<string>();
  /** the ERP / PLM export panel (bom-templates.ts, server/src/plm.rs) */
  private exporting = false;
  private templates: BomTemplate[] = templatesOf(null);
  private template = "erp-generic";
  private plm = { system: "arena", number: "", name: "", busy: false, result: null as null | { dry: boolean; data?: Record<string, unknown>; error?: string } };

  constructor(private readonly ctx: DocumentHostContext, private readonly key: string) {
    if (!document.getElementById("bomv-css")) document.head.append(h("style", { id: "bomv-css" }, CSS));
    this.root = h("div", { class: "bomv", "data-bom-view": key });
    ctx.el.replaceChildren(this.root);
    window.addEventListener("focus", this.onFocus);
    void this.load(true);
  }

  close(): void { this.closed = true; this.gen++; window.removeEventListener("focus", this.onFocus); this.ctx.el.replaceChildren(); }

  private pcb(): Pcb<PcbDoc> | undefined { return pcbsOf(this.ctx.docs, this.ctx.project.name).find((p) => p.key === this.key); }

  private async load(first: boolean): Promise<void> {
    const pcb = this.pcb(); const gen = ++this.gen;
    if (!pcb) { this.error = "This PCB is no longer in the project."; this.lines = []; this.render(); return; }
    if (first) { this.ctx.setConnection("live", "reading the schematic…"); this.render(); }
    try {
      const K = (window as unknown as { KiCadCanvas: KiCadCanvasApi }).KiCadCanvas;
      const got = await pcbBom(K, pcb);
      if (gen !== this.gen || this.closed) return;
      // the vendor answers already on screen stay: a re-read changes the lines, not what a part costs
      const had = new Map((this.lines || []).filter((l) => l.part).map((l) => [l.key, l.part as Part]));
      for (const l of got.lines) if (had.has(l.key)) l.part = had.get(l.key)!;
      this.lines = got.lines; this.sheets = got.sheets; this.error = "";
      this.ctx.setConnection("live", "");
      const todo = got.lines.filter((l) => l.vendor && !l.part); for (const l of todo) l.loading = true;
      this.render();
      let next = 0;
      const worker = async (): Promise<void> => {
        for (;;) {
          const l = todo[next++]; if (!l) return;
          try { l.part = await api.part(l.vendor!, l.vendorId); } catch (e) { l.err = (e as Error).message || "not found"; }
          l.loading = false;
          if (gen === this.gen && !this.closed) this.render();
        }
      };
      await Promise.all([worker(), worker(), worker(), worker()]);
      if (await fillLifecycles(got.lines.map((l) => l.part).filter(Boolean) as Part[], api.status) && gen === this.gen && !this.closed) this.render();
    } catch (e) {
      if (gen !== this.gen || this.closed) return;
      this.error = (e as Error).message || "The bill of materials could not be read."; this.lines = this.lines || [];
      this.ctx.setConnection("error", "could not read"); this.render();
    }
  }

  /** Ask every distributor about every line (POST /api/parts/quote). */
  private async liveQuote(refresh: boolean): Promise<void> {
    const lines = this.lines || []; if (!lines.length || this.quoting) return;
    this.quoting = true; this.quoteError = ""; this.render();
    try { this.quote = await api.quote(quoteItems(lines), { refresh }); }
    catch (e) { this.quoteError = (e as Error).message || "The distributors could not be asked."; }
    this.quoting = false; if (!this.closed) this.render();
  }

  private summary(lines: BomLine[]): QuoteSummary | null {
    if (!this.quote) return null;
    return summarize(lines.map((l) => ({ key: l.key, need: l.refs.length * this.boards, alternates: parseChoices(l.choices).length, chosen: !!(l.vendor || l.mpn) })), this.quote.lines);
  }

  /** The project's own templates (junction.bom_templates in the .kicad_pro) after the built-in ones. */
  private async loadTemplates(): Promise<void> {
    const pro = this.ctx.docs.find((d) => d.docType === "kicad_pro"); if (!pro) return;
    try { const r = await fetch(`/api/docs/${pro.docId}/content`); if (r.ok) this.templates = templatesOf(await r.text()); } catch { /* the built-in ones stand */ }
    if (!this.closed) this.render();
  }

  /** Push the BOM to Arena or Duro (dry run first: the plan, nothing written). */
  private async pushPlm(dry: boolean): Promise<void> {
    const lines = this.lines || []; if (!lines.length || this.plm.busy) return;
    this.plm.busy = true; this.plm.result = null; this.render();
    try {
      const r = await fetch(`/api/projects/${this.ctx.project.projectId}/plm/push`, { method: "POST", headers: { "content-type": "application/json" }, credentials: "same-origin",
        body: JSON.stringify({ system: this.plm.system, dry_run: dry, create_missing: true, assembly: { number: this.plm.number.trim(), name: this.plm.name.trim() || this.ctx.project.name }, lines: plmLines(lines) }) });
      const j = await r.json().catch(() => ({})) as Record<string, unknown>;
      this.plm.result = r.ok ? { dry, data: j } : { dry, error: String(j.message || j.error || `The server answered ${r.status}.`) };
    } catch (e) { this.plm.result = { dry, error: (e as Error).message || "The server could not be reached." }; }
    this.plm.busy = false; if (!this.closed) this.render();
  }

  private renderExport(lines: BomLine[], stem: string): HTMLElement {
    const t = this.templates.find((x) => x.id === this.template) || this.templates[0];
    const ext = t.delimiter === "\t" ? "tsv" : "csv";
    const res = this.plm.result; const data = res && res.data as { lines?: { line: number; refs: string; part: string; action: string; bom?: string; message?: string }[]; warnings?: string[]; assembly?: Record<string, unknown> } | undefined;
    return h("div", { class: "bomv-supply", "data-bom-export": "", style: "flex-direction:column;align-items:stretch" },
      h("div", { style: "display:flex;flex-wrap:wrap;gap:8px;align-items:center" }, h("b", null, "ERP / PLM file"),
        h("k-select" as "select", { class: "input", id: "bomv-template", style: "width:260px;flex:none", onchange: (ev: Event) => { this.template = (ev.target as HTMLSelectElement).value; this.render(); } },
          ...this.templates.map((x) => h("option", { value: x.id, selected: x.id === t.id }, `${x.name}${x.builtin ? "" : " (project)"}`))),
        h("button", { class: "btn", type: "button", id: "bomv-template-download", disabled: !lines.length, onclick: () => this.download(`${stem}-${t.id}.${ext}`, renderTemplate(t, lines, this.boards)) }, "Download"),
        h("span", { class: "dim" }, t.note || `Columns: ${t.columns.map((c) => c.header).join(", ")}`)),
      h("div", { style: "display:flex;flex-wrap:wrap;gap:8px;align-items:center" }, h("b", null, "Push to PLM"),
        h("k-select" as "select", { class: "input", id: "bomv-plm-system", style: "width:120px;flex:none", onchange: (ev: Event) => { this.plm.system = (ev.target as HTMLSelectElement).value; this.plm.result = null; this.render(); } },
          h("option", { value: "arena", selected: this.plm.system === "arena" }, "Arena"), h("option", { value: "duro", selected: this.plm.system === "duro" }, "Duro")),
        h("input", { class: "input mono", id: "bomv-plm-number", placeholder: "Assembly number (PCBA-001)", value: this.plm.number, style: "width:180px", oninput: (ev: Event) => { this.plm.number = (ev.target as HTMLInputElement).value; } }),
        h("input", { class: "input", id: "bomv-plm-name", placeholder: `Assembly name (${this.ctx.project.name})`, value: this.plm.name, style: "width:200px", oninput: (ev: Event) => { this.plm.name = (ev.target as HTMLInputElement).value; } }),
        h("button", { class: "btn", type: "button", id: "bomv-plm-preview", disabled: !lines.length || this.plm.busy, onclick: () => void this.pushPlm(true) }, this.plm.busy ? "Working…" : "Preview"),
        h("button", { class: "btn primary", type: "button", id: "bomv-plm-push", disabled: !lines.length || this.plm.busy || !(res && res.dry && res.data), title: "Preview first: it shows what will be created and added", onclick: () => void this.pushPlm(false) }, "Push"),
        h("span", { class: "dim" }, this.plm.system === "arena" ? "Project secrets: ARENA_EMAIL, ARENA_PASSWORD, ARENA_WORKSPACE_ID, ARENA_CATEGORY_GUID" : "Project secret: DURO_API_TOKEN (DURO_LIBRARY_ID for the sandbox)")),
      res && res.error ? h("div", { class: "short", "data-plm-error": "" }, res.error) : null,
      data && data.lines ? h("div", { "data-plm-result": res!.dry ? "preview" : "pushed" },
        h("div", null, res!.dry ? "Preview (nothing written yet):" : "Pushed:", ` ${data.lines.filter((x) => x.action === "found").length} found, ${data.lines.filter((x) => x.action === "create" || x.action === "created").length} ${res!.dry ? "to create" : "created"}, ${data.lines.filter((x) => x.action === "error" || x.action === "missing").length} problems`),
        ...(data.warnings || []).map((w) => h("div", { class: "short" }, w)),
        ...data.lines.filter((x) => x.action === "error" || x.action === "missing" || x.message).slice(0, 20).map((x) => h("div", { class: "dim" }, `${x.refs}: ${x.action}${x.message ? ` (${x.message})` : ""}`))) : null);
  }

  private download(name: string, text: string): void {
    const a = h("a", { href: URL.createObjectURL(new Blob([text], { type: "text/csv" })), download: name });
    document.body.append(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 5000);
  }

  private render(): void {
    const pcb = this.pcb(), name = pcb ? pcb.name : "PCB", lines = this.lines || [];
    const t = totals(lines, this.boards);
    const risk = riskText(riskCounts(lines.map((l) => ({ part: l.part, need: l.refs.length * this.boards }))));
    const stem = name.replace(/[^\w.-]+/g, "_");
    const focus = document.activeElement && (document.activeElement as HTMLElement).id === "bomv-boards";
    const summary = this.lines === null ? "Reading the schematic…" : this.error ? this.error : lines.length
      ? `${t.parts} ${t.parts === 1 ? "part" : "parts"} in ${t.lines} ${t.lines === 1 ? "line" : "lines"}${this.sheets > 1 ? ` on ${this.sheets} sheets` : ""} · ${t.matched} with a vendor part${t.matched ? ` · ${money(t.cost, t.currency)} for ${this.boards === 1 ? "one board" : this.boards + " boards"}` : ""}${risk ? ` · ${risk}` : ""}`
      : "No parts yet.";
    const head = h("div", { class: "bomv-head" },
      h("div", { style: "flex:1;min-width:0" }, h("h1", { "data-bom-title": "" }, `${name} — bill of materials`), h("p", { id: "bomv-sum", "data-bom-summary": "" }, summary)));
    const bar = h("div", { class: "bomv-bar" },
      h("label", null, "Boards", h("input", { class: "input mono", type: "number", id: "bomv-boards", min: "1", max: "100000", value: String(this.boards), style: "width:88px",
        oninput: (ev: Event) => { const n = Math.floor(+(ev.target as HTMLInputElement).value); if (n >= 1 && n !== this.boards) { this.boards = Math.min(n, 100000); this.render(); } } })),
      h("span", { style: "flex:1" }),
      h("button", { class: "btn", type: "button", id: "bomv-quote", "data-bom-quote": "", disabled: !lines.length || this.quoting,
        title: "Ask LCSC, Mouser, DigiKey and Farnell (those you have keys for) about every line: price, stock, lead time and lifecycle, with a supply-risk score",
        onclick: () => void this.liveQuote(!!this.quote) }, this.quoting ? "Asking distributors…" : this.quote ? "Re-quote" : "Live pricing"),
      h("button", { class: "btn", type: "button", id: "bomv-export-toggle", "data-bom-export-toggle": "", disabled: !lines.length, title: "CSV templates for an ERP or PLM, and a push to Arena or Duro",
        onclick: () => { this.exporting = !this.exporting; if (this.exporting) void this.loadTemplates(); this.render(); } }, "ERP / PLM…"),
      h("button", { class: "btn", type: "button", "data-bom-refresh": "", title: "Read the schematic again", onclick: () => void this.load(false) }, "Refresh"),
      pcb && pcb.schematic ? h("button", { class: "btn", type: "button", "data-bom-open-sch": "", title: "Parts are added and given vendor parts in the schematic", onclick: () => this.ctx.openDoc(pcb.schematic!.docId) }, "Open schematic") : null,
      h("button", { class: "btn", type: "button", id: "bomv-jlc", disabled: !lines.length, title: "Comment, Designator, Footprint, LCSC Part #: the file JLCPCB's assembly order asks for", onclick: () => this.download(`${stem}-jlcpcb-bom.csv`, jlcCsv(lines)) }, "JLCPCB BOM"),
      h("button", { class: "btn primary", type: "button", id: "bomv-csv", "data-bom-csv": "", disabled: !lines.length, title: "Every line with stock and prices, for a spreadsheet", onclick: () => this.download(`${stem}-bom.csv`, fullCsv(lines, this.boards)) }, "Export CSV"));
    let main: HTMLElement;
    if (this.lines === null) main = h("div", { class: "bomv-empty" }, h("span", { class: "spinner" }), " Reading the schematic…");
    else if (!lines.length) main = h("div", { class: "bomv-empty", "data-bom-empty": "" }, h("b", null, this.error || `${name} has no parts yet.`), h("p", null, "Place symbols on the schematic and they are listed here. Symbols marked “exclude from BOM” or “do not populate”, and power symbols, are left out."));
    else {
      const body = h("tbody"); const sum = this.summary(lines); const ql = new Map((sum ? sum.lines : []).map((x) => [x.key, x]));
      const riskTip = (r: Risk) => `Supply risk ${r.score}/100 (${r.level})${r.factors.length ? ":\n" + r.factors.map((f) => `+${f.points} ${f.text}`).join("\n") : ""}`;
      lines.forEach((l, i) => {
        const need = l.refs.length * this.boards, p = l.part, pr = p ? priceAt(p.prices, need) : null;
        const part: Child[] = l.vendor
          ? [h("div", null, (p && p.mpn) || l.mpn || l.vendorId), h("div", { class: "dim" }, `${p ? p.vendor_name : l.vendor.toUpperCase()} `, h("span", { class: "mono" }, l.vendorId), l.loading ? h("span", { class: "spinner", style: "margin-left:6px" }) : null, l.err ? h("span", { class: "short", style: "margin-left:6px", title: l.err }, "not found") : null)]
          : [h("span", { class: "dim" }, l.mpn ? l.mpn : "No vendor part")];
        const hl = partHealth(p, need);
        body.append(h("tr", { "data-bom-line": l.key, "data-refs": l.refs.join(" "), "data-health": hl.severity, class: hl.severity === "bad" || hl.severity === "warn" ? `risk-${hl.severity}` : null },
          h("td", { class: "num dim" }, String(i + 1)),
          h("td", { class: "refs", title: l.refs.join(", ") }, l.refs.length > 12 ? l.refs.slice(0, 12).join(", ") + ` +${l.refs.length - 12}` : l.refs.join(", ")),
          h("td", { class: "num" }, String(need)),
          h("td", null, l.value),
          h("td", { class: "dim", title: l.footprint }, l.footprint.includes(":") ? l.footprint.slice(l.footprint.indexOf(":") + 1) : l.footprint),
          h("td", null, ...part),
          h("td", { "data-bom-status": hl.severity, title: hl.why ? `${l.refs.join(", ")}: ${hl.why}${p && p.lifecycle ? ` (vendor status: ${p.lifecycle})` : ""}` : "" }, hl.label ? h("span", { class: `life ${hl.severity}` }, hl.label) : null),
          h("td", { class: "num" + (p && p.stock !== null && p.stock < need ? " short" : ""), title: p ? `In stock at ${p.vendor_name}` : "" }, p && p.stock !== null ? stockText(p.stock) : ""),
          h("td", { class: "num", title: p && pr ? `${p.vendor_name} price for ${pr.qty.toLocaleString("en-US")} or more` : "" }, pr ? money(pr.price, pr.currency) : ""),
          h("td", { class: "num" }, pr ? money(pr.price * need, pr.currency) : ""),
          ...(sum ? (() => {
            const q = ql.get(l.key); const b = q && q.best; const r = q && q.risk;
            return [
              h("td", { "data-bom-best": b ? b.offer.vendor : "", class: "clickable", title: "Show every distributor's offer", onclick: () => { if (this.open.has(l.key)) this.open.delete(l.key); else this.open.add(l.key); this.render(); } },
                b ? [h("div", null, b.offer.vendor_name || b.offer.vendor, b.covers ? null : h("span", { class: "short" }, " (short)")), h("div", { class: "dim mono" }, b.unit !== null ? `${money(b.unit, b.currency)} · ${money(b.total || 0, b.currency)}` : "no price")] : h("span", { class: "dim" }, q && q.offers.length ? "" : "not listed")),
              h("td", { class: "num", title: r ? `${r.distributors} distributor${r.distributors === 1 ? "" : "s"} list it; ${r.stock.toLocaleString("en-US")} in stock in all` : "" }, r ? `${r.distributors}` : ""),
              h("td", { class: "num" }, r && r.lead_weeks !== null ? `${r.lead_weeks} wk` : ""),
              h("td", { "data-bom-risk": r ? r.level : "" }, r ? h("span", { class: `risk ${r.level}`, title: riskTip(r) }, String(r.score)) : null),
            ];
          })() : [])));
        const q = ql.get(l.key);
        if (sum && q && this.open.has(l.key)) body.append(h("tr", { class: "offers", "data-bom-offers": l.key }, h("td", { colspan: "14" },
          q.offers.length ? h("table", null, h("thead", null, h("tr", null, ...["Distributor", "Part #", "MPN", "Stock", "Lead", "Lifecycle", "Buy", "Each", "Total"].map((t) => h("th", null, t)))),
            h("tbody", null, ...q.offers.slice().sort((a, b) => (a.usd ?? Infinity) - (b.usd ?? Infinity)).map((o) => h("tr", { class: q.best && q.best.offer === o.offer ? "best" : null },
              h("td", null, o.offer.url ? h("a", { href: o.offer.url, target: "_blank", rel: "noopener" }, o.offer.vendor_name || o.offer.vendor) : o.offer.vendor_name || o.offer.vendor),
              h("td", { class: "mono" }, o.offer.vendor_id), h("td", { class: "mono" }, o.offer.mpn),
              h("td", { class: "num" + (o.covers ? "" : " short") }, typeof o.offer.stock === "number" ? stockText(o.offer.stock) : "?"),
              h("td", { class: "num" }, o.offer.lead_weeks ? `${o.offer.lead_weeks} wk` : ""), h("td", null, o.offer.lifecycle || ""),
              h("td", { class: "num" }, String(o.buy)), h("td", { class: "num" }, o.unit !== null ? money(o.unit, o.currency) : ""), h("td", { class: "num" }, o.total !== null ? money(o.total, o.currency) : "")))))
            : h("span", { class: "dim" }, "No distributor you can ask lists this part number."),
          q.risk && q.risk.factors.length ? h("div", { class: "dim", style: "margin-top:6px" }, `Risk ${q.risk.score}/100: ${q.risk.factors.map((f) => f.text).join("; ")}`) : null)));
      });
      main = h("table", { id: "bomv-table", "data-bom-table": "" },
        h("thead", null, h("tr", null, h("th", { class: "num" }, "#"), h("th", null, "References"), h("th", { class: "num" }, "Qty"), h("th", null, "Value"), h("th", null, "Footprint"), h("th", null, "Vendor part"), h("th", null, "Status"), h("th", { class: "num" }, "Stock"), h("th", { class: "num" }, "Each"), h("th", { class: "num" }, "Total"),
          ...(sum ? [h("th", null, "Best offer"), h("th", { class: "num", title: "Distributors that list the part" }, "Dist."), h("th", { class: "num", title: "Shortest factory lead time quoted" }, "Lead"), h("th", { title: "Supply risk, 0 to 100: stock depth, lead time, single source, lifecycle" }, "Risk")] : []))),
        body,
        h("tfoot", null, h("tr", null, h("td"), h("td", null, `${t.lines} ${t.lines === 1 ? "line" : "lines"}`), h("td", { class: "num" }, String(t.parts * this.boards)), h("td", { colspan: "6", class: "dim" }, t.matched < t.lines ? `${t.lines - t.matched} ${t.lines - t.matched === 1 ? "line has" : "lines have"} no vendor part: no price for them` : ""), h("td", { class: "num" }, t.matched ? money(t.cost, t.currency) : ""), ...(sum ? [h("td", { colspan: "4", class: "mono", "data-bom-best-total": "" }, `${money(sum.best_total_usd, "USD")} best mix`)] : []))));
    }
    // ActiveBOM-style checks (bom-checks.ts): what to fix before ordering
    const checks = this.lines && lines.length ? bomChecks(lines, this.boards) : [];
    const sevCol = (sev: string) => sev === "error" ? "var(--err)" : sev === "warning" ? "var(--warn,#b7791f)" : "var(--teal)";
    const checkBox = checks.length ? h("details", { class: "bomv-checks", "data-bom-checks": "", open: checks.some((c) => c.severity === "error") ? "" : null, style: "padding:6px 24px;border-bottom:1px solid var(--line)" },
      h("summary", { style: "cursor:pointer;color:var(--ink-2)" }, `BOM checks: ${checks.filter((c) => c.severity === "error").length} errors, ${checks.filter((c) => c.severity === "warning").length} warnings, ${checks.filter((c) => c.severity === "info").length} notes`),
      ...checks.map((c) => h("div", { "data-check": c.code, style: "display:flex;gap:10px;padding:2px 0" }, h("span", { style: `color:${sevCol(c.severity)};font:500 var(--fs-2xs) var(--mono);min-width:6em;text-transform:uppercase` }, c.severity), h("span", null, c.text)))) : null;
    // the supply picture (supply.ts summarize): best mix, each distributor alone, the risk spread
    const sum = this.lines && lines.length ? this.summary(lines) : null;
    const supply = this.quoteError ? h("div", { class: "bomv-supply short", "data-bom-supply": "error" }, this.quoteError)
      : sum && this.quote ? h("div", { class: "bomv-supply", "data-bom-supply": "" },
        h("span", null, "Best mix ", h("b", null, money(sum.best_total_usd, "USD")), ` for ${this.boards === 1 ? "one board" : this.boards + " boards"}${sum.unpriced ? ` (${sum.unpriced} line${sum.unpriced === 1 ? "" : "s"} unpriced)` : ""}`),
        ...sum.by_vendor.map((v) => h("span", { "data-bom-vendor": v.vendor, title: v.complete ? "This distributor can fill every line" : `${lines.length - v.lines} line(s) would have to come from elsewhere` }, `${v.vendor_name} alone: `, h("b", null, money(v.total, v.currency)), ` (${v.lines}/${lines.length} lines)`)),
        h("span", { "data-bom-risk-spread": "" }, "Risk: ", h("b", null, `${sum.risk.critical} critical · ${sum.risk.high} high · ${sum.risk.medium} medium · ${sum.risk.low} low`)),
        this.quote.not_configured.length ? h("span", { class: "dim" }, `Not asked (no API key): ${this.quote.not_configured.join(", ")}`) : null,
        h("span", { class: "dim" }, `Quoted ${new Date(this.quote.quoted_at).toLocaleTimeString()}`)) : null;
    this.root.replaceChildren(head, bar, ...(this.exporting && lines.length ? [this.renderExport(lines, stem)] : []), ...(supply ? [supply] : []), ...(checkBox ? [checkBox] : []), h("div", { class: "bomv-body" }, main));
    if (focus) { const i = this.root.querySelector<HTMLInputElement>("#bomv-boards"); if (i) { i.focus(); } }
  }
}

/** Called once by the editor's script as it loads. */
export function registerBomView(): void {
  registerDocumentEditor({
    docTypes: ["@bom"],
    open(ctx) { return new BomView(ctx, ctx.doc.docId.replace(/^bom:/, "")); },
  });
}
