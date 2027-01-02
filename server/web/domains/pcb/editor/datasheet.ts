// editor/datasheet.ts — New Symbol from Datasheet... (symbol editor) and New Footprint from Datasheet... (footprint
// editor): common/datasheet/dialog_datasheet_part.cpp as a web dialog.
//
// A datasheet PDF (a file, or a web address the server fetches: POST /api/datasheet/pdf) is read by the shared C++
// core on the schematic engine (engine/bridge.ts engineDatasheet: common/datasheet/datasheet_part.h, the code the
// desktop dialog runs): the part number, the packages with their dimension tables and the footprint wizard values
// made from them, and the pin lists of its pin tables.  The person checks the pins and the values (those the datasheet
// does not give are marked estimated), and every change is built again by the engine: the symbol laid out the way
// the vendor-part tidy lays symbols out, the footprint by the IPC-7351B wizards.  No reading or building happens here.
import { KD, h, select, textInput, checkbox, form, type GridApi } from "../dialogs/dom";
import { engineDatasheet } from "../engine/bridge";
import { renderFootprintPreview, renderSymbolPreview, clearPreview } from "../library/preview";

/** KiCad's electrical types: the file's word and the name the pin properties dialog shows. */
const PIN_TYPES: [string, string][] = [["input", "Input"], ["output", "Output"], ["bidirectional", "Bidirectional"], ["tri_state", "Tri-state"], ["passive", "Passive"], ["free", "Free"],
  ["unspecified", "Unspecified"], ["power_in", "Power input"], ["power_out", "Power output"], ["open_collector", "Open collector"], ["open_emitter", "Open emitter"], ["no_connect", "Unconnected"]];

interface Pin { number: string; name: string; type: string; etype: string; description?: string }
interface Dim { min?: number; nom?: number; max?: number }
interface Proposal { wizard: string; values: Record<string, string>; estimated: string[]; notes: string[]; extra: Record<string, unknown>; footprintName: string }
interface Pkg { name: string; family: string; pins: number; dimsPage: number; dims: Record<string, Dim>; pinSet: number; proposal?: Proposal }
interface PinSet { label: string; source: string; page: number; bga: boolean; pins: Pin[] }
export interface DatasheetInfo { part: string; pageCount: number; packages: Pkg[]; pinSets: PinSet[]; package: number; pinSet: number; error?: string; notice?: string }
interface ValRow { name: string; value: string; units: string; source: string; options?: string[] }
interface DimRow { sym: string; min: string; nom: string; max: string }
interface WizardParam { name: string; value: string; units: string; hint: string }
interface Wizard { id: string; name: string; description: string; pages: { name: string; params: WizardParam[] }[] }

export interface DatasheetPart {
  /** the .kicad_sym library holding the symbol (null when there are no pins) */
  symbolLib: string | null; symbolName: string;
  footprint: string | null; footprintName: string;
  /** the footprint library the person asked to save the footprint in too (symbol editor), or "" */
  footprintLibrary: string;
  /** the footprint editor's "also save the symbol": a .kicad_sym download */
  downloadSymbol: boolean;
  datasheet: string;
}

/** The PDF behind a web address, fetched by the server (most manufacturers' sites do not let a page fetch them). */
/** A failed datasheet download; `status` is Junction's own answer (401 = this page is not signed in). */
export class DatasheetFetchError extends Error {
  constructor(message: string, readonly status: number) { super(message); }
  /** Worth trying again later: signed out, rate limited or the server/site was busy. */
  get passing(): boolean { return this.status === 401 || this.status === 429 || this.status >= 500 || this.status === 0; }
}

/** The message shown when Junction itself refused because nobody is signed in on this page. */
export const SIGNED_OUT_DATASHEETS = "sign in to read datasheets";

export async function fetchDatasheetPdf(url: string, signal?: AbortSignal): Promise<ArrayBuffer> {
  let r: Response;
  try { r = await fetch("/api/datasheet/pdf", { method: "POST", credentials: "same-origin", mode: "same-origin", redirect: "error", referrerPolicy: "no-referrer", signal, headers: { "content-type": "application/json" }, body: JSON.stringify({ url }) }); }
  catch { throw new DatasheetFetchError("Junction could not be reached", 0); }
  if (r.status === 401) throw new DatasheetFetchError(SIGNED_OUT_DATASHEETS, 401);
  if (!r.ok) { let msg = `The datasheet could not be fetched (${r.status}).`; try { const j = await r.json() as { message?: string; error?: string }; msg = j.message || j.error || msg; } catch { /* not JSON */ } throw new DatasheetFetchError(msg, r.status); }
  return r.arrayBuffer();
}

const fmt = (v: number | undefined): string => (typeof v === "number" && isFinite(v) ? String(Math.round(v * 10000) / 10000) : "");

/**
 * DIALOG_DATASHEET_PART.  `mode` is the editor that opened it: the symbol editor makes the symbol (and can save the
 * footprint in one of `fpLibs`), the footprint editor makes the footprint (and can download the symbol).
 */
export function datasheetPartDialog(mode: "symbol" | "footprint", fpLibs: string[] = []): Promise<DatasheetPart | null> {
  return new Promise((resolve) => {
    let done = false; const finish = (v: DatasheetPart | null) => { if (!done) { done = true; resolve(v); } };
    let info: DatasheetInfo | null = null; let extra: Record<string, unknown> = {}; let wizards: Wizard[] = [];
    let built: { symbol: string | null; symbolName: string; footprint: string | null; footprintName: string } = { symbol: null, symbolName: "", footprint: null, footprintName: "" };
    let seq = 0; let fileName = "";
    const src = textInput("", undefined, { id: "ds-source", placeholder: "https://… address of the datasheet PDF", style: "flex:1" });
    const fileIn = h("input", { type: "file", accept: ".pdf,application/pdf", style: "display:none", "data-k": "ds-file" }) as HTMLInputElement;
    const summary = h("div", { class: "pd-note", "data-k": "ds-summary", style: "margin:6px 0" }, "Choose a datasheet: its pin table and package drawing are read into the symbol and the footprint, for you to check.");
    const pkgSel = select([], "", () => onPackage(), { id: "ds-package", style: "width:100%" });
    const setSel = select([], "", () => { fillPins(Number(setSel.value)); rebuild(); }, { id: "ds-pinset", style: "width:100%" });
    const name = textInput("", () => rebuild(), { id: "ds-name" });
    const ref = textInput("U", () => rebuild(), { id: "ds-ref" });
    const descr = textInput("", () => rebuild(), { id: "ds-descr" });
    const wizSel = select([["", "(no footprint)"]], "", () => { fillWizard(wizSel.value, {}, []); rebuild(); }, { id: "ds-wizard", style: "width:100%" });
    const fpName = textInput("", () => rebuild(), { id: "ds-fpname" });
    const symCanvas = h("canvas", { "data-k": "ds-symbol-preview", style: "width:100%;height:100%;display:block" }) as HTMLCanvasElement;
    const fpCanvas = h("canvas", { "data-k": "ds-footprint-preview", style: "width:100%;height:100%;display:block" }) as HTMLCanvasElement;
    const messages = h("div", { class: "pd-note", "data-k": "ds-messages", style: "white-space:pre-wrap;min-height:2.6em;margin-top:6px" });
    const other = mode === "symbol" ? checkbox("Also save the footprint in library:", false, undefined, { id: "ds-save-fp", disabled: !fpLibs.length }) : checkbox("Also download the symbol (.kicad_sym)", false, undefined, { id: "ds-save-sym" });
    const fpLib = mode === "symbol" ? select(fpLibs.length ? fpLibs : [["", "(no project footprint library)"] as [string, string]], fpLibs[0] || "", undefined, { id: "ds-fplib", style: "min-width:200px", disabled: !fpLibs.length }) : null;
    let pinGrid: GridApi<Pin> | null = null;
    let valGrid: GridApi<ValRow> | null = null;
    let dimGrid: GridApi<DimRow> | null = null;

    const wizardsLoaded = engineDatasheet({ op: "wizards" }).then((a) => {
      wizards = (a && (a.wizards as Wizard[])) || [];
      for (const w of wizards) wizSel.append(h("option", { value: w.id }, w.name));
    });

    const readBytes = async (bytes: ArrayBuffer, label: string) => {
      summary.textContent = `Reading ${label}…`;
      const a = await engineDatasheet({ op: "read" }, bytes) as DatasheetInfo | null;
      await wizardsLoaded;
      if (!a) { summary.textContent = "The datasheet reader is not available here (KiCad's engine did not start)."; return; }
      if (a.error) { summary.textContent = `This PDF could not be read: ${a.error}`; return; }
      info = a; fileName = label;
      summary.textContent = `${a.part || label}: ${a.pageCount} pages, ${a.packages.length} packages, ${a.pinSets.length} pin lists found. Values the datasheet does not give are marked estimated: check them against its drawing.`;
      name.value = a.part || label.replace(/\.pdf$/i, "");
      pkgSel.innerHTML = ""; setSel.innerHTML = "";
      a.packages.forEach((p, i) => pkgSel.append(h("option", { value: String(i) }, p.name + (p.dimsPage ? ` (dimensions, page ${p.dimsPage})` : ""))));
      pkgSel.append(h("option", { value: "-1" }, "(other: choose the footprint wizard)"));
      a.pinSets.forEach((s, i) => setSel.append(h("option", { value: String(i) }, `${s.label}: ${s.pins.length} pins (${s.source})`)));
      setSel.append(h("option", { value: "-1" }, "(none)"));
      pkgSel.value = String(a.package >= 0 ? a.package : -1);
      onPackage();
    };
    fileIn.addEventListener("change", () => {
      const f = fileIn.files && fileIn.files[0]; if (!f) return;
      src.value = f.name;
      void f.arrayBuffer().then((b) => readBytes(b, f.name));
    });
    const readUrl = () => {
      const url = src.value.trim(); if (!/^https?:\/\//i.test(url)) { summary.textContent = "Enter the web address of the PDF, or choose a file with Browse..."; return; }
      summary.textContent = "Fetching the datasheet…";
      fetchDatasheetPdf(url).then((b) => readBytes(b, url.split("/").pop() || url)).catch((e: unknown) => { summary.textContent = String((e as Error).message || e); });
    };
    src.addEventListener("keydown", (ev) => { if (ev.key === "Enter") { ev.preventDefault(); ev.stopPropagation(); readUrl(); } });

    function onPackage(): void {
      if (!info) return;
      const i = Number(pkgSel.value); const p = i >= 0 ? info.packages[i] : null;
      extra = {};
      let set = info.pinSet;
      if (p) {
        if (p.pinSet >= 0) set = p.pinSet;
        if (p.proposal) { extra = p.proposal.extra || {}; fillWizard(p.proposal.wizard, p.proposal.values, p.proposal.estimated); fpName.value = p.proposal.footprintName || ""; }
        else fillWizard("", {}, []);
      }
      fillDims(p);
      setSel.value = String(set >= 0 ? set : -1);
      fillPins(set);
      rebuild();
    }
    function fillPins(set: number): void {
      if (!pinGrid) return;
      const s = info && set >= 0 ? info.pinSets[set] : null;
      pinGrid.rows.splice(0, pinGrid.rows.length, ...(s ? s.pins.map((p) => ({ ...p })) : []));
      pinGrid.refresh();
    }
    function fillWizard(id: string, values: Record<string, string>, estimated: string[]): void {
      wizSel.value = id;
      if (!valGrid) return;
      const w = wizards.find((x) => x.id === id);
      const params: WizardParam[] = w ? w.pages.flatMap((pg) => pg.params) : [];
      for (const k of Object.keys(values)) if (!params.some((p) => p.name === k)) params.push({ name: k, value: "", units: "mm", hint: "" });
      valGrid.rows.splice(0, valGrid.rows.length, ...params.map((p) => {
        const choice = p.units.includes(",");
        const est = estimated.includes(p.name);
        return { name: p.name, value: p.name in values ? values[p.name] : p.value, units: choice ? "" : p.units, options: choice ? p.units.split(",") : undefined,
          source: est ? "estimated (JEDEC typical): check" : p.name in values ? "datasheet" : p.hint };
      }));
      valGrid.refresh();
    }
    function fillDims(p: Pkg | null): void {
      if (!dimGrid) return;
      dimGrid.rows.splice(0, dimGrid.rows.length, ...(p ? Object.entries(p.dims).map(([sym, d]) => ({ sym, min: fmt(d.min), nom: fmt(d.nom), max: fmt(d.max) })) : []));
      dimGrid.refresh();
    }
    function request(): Record<string, unknown> {
      const req: Record<string, unknown> = { op: "build", name: name.value.trim(), reference: ref.value.trim() || "U", description: descr.value.trim(), datasheet: /^https?:/i.test(src.value) ? src.value.trim() : fileName,
        pins: (pinGrid ? pinGrid.rows : []).filter((p) => p.number.trim()).map((p) => ({ number: p.number.trim(), name: p.name.trim(), etype: p.etype })) };
      if (wizSel.value && valGrid) {
        const values: Record<string, string> = {}; for (const r of valGrid.rows) values[r.name] = String(r.value);
        req.footprint = { wizard: wizSel.value, values, extra, name: fpName.value.trim() };
      }
      if (mode === "symbol" && fpLib && (other.querySelector("input") as HTMLInputElement).checked && fpLib.value) req.footprintLibrary = fpLib.value;
      return req;
    }
    function rebuild(): void {
      const my = ++seq;
      void engineDatasheet(request()).then((a) => {
        if (my !== seq || !a) return;
        built = { symbol: typeof a.symbol === "string" ? a.symbol : null, symbolName: String(a.symbolName || ""), footprint: typeof a.footprint === "string" ? a.footprint : null, footprintName: String(a.footprintName || "") };
        messages.textContent = [String(a.messages || ""), ...((a.warnings as string[]) || [])].filter(Boolean).join("\n");
        try {
          if (built.symbol) {
            const m = /\(symbol "((?:[^"\\]|\\.)*)"/.exec(built.symbol); const sym = built.symbol.slice(built.symbol.indexOf("(symbol "), built.symbol.lastIndexOf(")"));
            renderSymbolPreview(symCanvas, "datasheet:" + (m ? m[1] : "part"), sym.trim(), 1);
          } else clearPreview(symCanvas, "symbol");
        } catch (e) { console.warn("symbol preview", e); }
        try { if (built.footprint) renderFootprintPreview(fpCanvas, "datasheet:" + (built.footprintName || "footprint"), built.footprint); else clearPreview(fpCanvas, "footprint"); } catch (e) { console.warn("footprint preview", e); }
      });
    }

    KD().open({
      title: mode === "symbol" ? "New Symbol from Datasheet" : "New Footprint from Datasheet", width: 1100,
      okLabel: mode === "symbol" ? "Create Symbol" : "Create Footprint",
      build(body) {
        const browse = h("button", { "data-k": "ds-browse", onclick: () => fileIn.click() }, "Browse...");
        const fetchBtn = h("button", { "data-k": "ds-fetch", onclick: () => readUrl() }, "Read");
        body.append(h("div", { style: "display:flex;gap:6px;align-items:center" }, h("label", null, "Datasheet:"), src, fetchBtn, browse, fileIn), summary,
          h("div", { style: "display:grid;grid-template-columns:1fr 1fr;gap:4px 16px" },
            form([["Package:", pkgSel], ["Symbol name:", name], ["Footprint wizard:", wizSel], ["Description:", descr]]),
            form([["Pin list:", setSel], ["Reference:", ref], ["Footprint name:", fpName]])));
        const mid = h("div", { style: "display:grid;grid-template-columns:minmax(0,3fr) minmax(0,2fr);gap:10px;margin-top:8px;height:430px" });
        const left = h("div", { style: "min-width:0;display:flex;flex-direction:column" });
        const previews = h("div", { style: "display:grid;grid-template-rows:1fr 1fr;gap:6px;min-height:0" },
          h("div", { class: "pd-preview", style: "border:1px solid var(--line);min-height:0" }, symCanvas), h("div", { class: "pd-preview", style: "border:1px solid var(--line);min-height:0" }, fpCanvas));
        mid.append(left, previews); body.append(mid, messages, h("div", { style: "display:flex;gap:6px;align-items:center;margin-top:6px" }, other, fpLib));
        // every page is built now (the notebook builds a page when it is first shown): the values live in the grids
        const nb = KD().notebook(left, [
          { label: "Pins", build(page) {
            pinGrid = KD().grid<Pin>(page, [
              { key: "number", label: "Number", width: 80 }, { key: "name", label: "Name", width: 180 },
              { key: "etype", label: "Electrical Type", type: "choice", options: PIN_TYPES, width: 140 },
              { key: "type", label: "Datasheet Type", type: "ro", width: 110 }], [], { height: 360, onChange: () => rebuild(), buttons: { add: () => ({ number: "", name: "", type: "", etype: "passive" }), remove: true } });
          } },
          { label: "Footprint", build(page) {
            valGrid = KD().grid<ValRow>(page, [
              { key: "name", label: "Parameter", type: "ro", width: 180 },
              { key: "value", label: "Value", width: 120, render(td, row, _ro, commit) {
                // a choice parameter (Rows, Density level) is a choice, the rest are numbers
                const el = row.options ? select(row.options, String(row.value), (v) => commit(v)) : textInput(String(row.value), (v) => commit(v));
                el.dataset.col = "value"; el.style.width = "100%"; td.append(el);
              } },
              { key: "units", label: "Units", type: "ro", width: 60 },
              { key: "source", label: "Source", width: 260, render(td, row) {
                td.className = "ro"; td.textContent = row.source; if (/^estimated/.test(row.source)) td.style.color = "#c86400";
              } }], [], {
              height: 380, onChange: (row) => { if (row.source !== "datasheet") row.source = "entered"; valGrid!.refresh(); rebuild(); } });
          } },
          { label: "Datasheet Dimensions", build(page) {
            dimGrid = KD().grid<DimRow>(page, [{ key: "sym", label: "Dimension", type: "ro", width: 90 }, { key: "min", label: "Min", type: "ro", width: 80 }, { key: "nom", label: "Nom", type: "ro", width: 80 }, { key: "max", label: "Max", type: "ro", width: 80 }], [], { height: 380, readOnly: true });
          } }]);
        nb.select(2); nb.select(1); nb.select(0);
      },
      ok() {
        if (mode === "footprint" ? !built.footprint : !built.symbol) { messages.textContent = mode === "footprint" ? "Set up the footprint first: choose a package or a wizard." : "There are no pins to make a symbol of."; return false; }
        const checked = (other.querySelector("input") as HTMLInputElement).checked;
        finish({ symbolLib: built.symbol, symbolName: built.symbolName, footprint: built.footprint, footprintName: built.footprintName,
          footprintLibrary: mode === "symbol" && checked && fpLib ? fpLib.value : "", downloadSymbol: mode === "footprint" && checked, datasheet: String(request().datasheet || "") });
        return true;
      },
      cancel() { finish(null); },
    });
  });
}
