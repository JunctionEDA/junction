// pcbdialogs/odbpp — File > Fabrication Outputs > ODB++ Output File… (pcbnew/dialogs/dialog_export_odbpp.cpp,
// DIALOG_EXPORT_ODBPP over dialog_export_odbpp_base.cpp): File; File Format: Units (Millimeters / Inches), Precision,
// Version (8.1), Refill zones before export, Compression format (None / ZIP / TGZ), Product name and Origin; the
// Content panel (PANEL_FAB_EXPORT_CONTENT for ODBPP: Data set, Net names, Variant with Selected variants… / All
// variants and the Variant Output choice, the "Includes:" summary, Customize... (DIALOG_FAB_CUSTOMIZE) and BOM Fields...
// (DIALOG_EXPORT_2581_BOM with the manufacturer P/N only)); the Layers grid (include, KiCad Layer, ODB++ Name, Type,
// Context, Span / Reference) whose edits are the job's layer overrides; the messages panel; Export / Close.  The job
// itself is web/domains/pcb/fab/odb.ts (PCB_IO_ODBPP).  A browser cannot write a folder, so "None" downloads the job
// folder packed in a ZIP of the folder's name.  The browse button opens a file chooser on the desktop; a page saves
// into the browser's download folder, so it is shown and disabled, as in the IPC-2581 dialog.
import type { KiCadFabApi } from "../../fab/index";
import type { Mode } from "../../fab/ipc2581";
import type { OdbLayerOverride, OdbMatrixRow } from "../../fab/odb";
import { E } from "../state";
import { toolCtx } from "../tools";
import { fabContext, loadFab } from "../fab-outputs";
import { loadPrefs, saveBlob, savePrefs, engineOutput } from "./plot-out";
import { bitmapButton, checkField, grid, h, openDialog, radioBox, reportPanel, selectField, spinField, subDialog, textField, type CellValue, type ReportLine } from "./ui";
import { runZoneFill, zoneFillsDirty } from "./zonefill";
import * as M from "./odbpp-model";

interface OdbPrefs { inch: boolean; precision: number; compress: number; origin: number; product: string }
const KEY = "kicad.odbpp";
const DEFAULTS: OdbPrefs = { inch: false, precision: 6, compress: 1, origin: 0, product: "" };
const ORIGINS = ["absolute", "aux", "grid"] as const;
/** PCB_IO_ODBPP::MinPrecision / MaxPrecision */
const minPrecision = (inch: boolean): number => (inch ? 4 : 3), MAX_PRECISION = 16;
const EXT = ["/", ".zip", ".tgz"];

/** BOARD_EDITOR_CONTROL::GenerateODBPPFiles → DIALOG_EXPORT_ODBPP. */
export async function openOdbpp(): Promise<void> {
  const ctx = toolCtx() as ToolCtx;
  if (!E.kdoc || E.kdoc.type !== "pcb") { ctx.toast("An ODB++ job is made from a board: open the PCB editor first"); return; }
  let fab: KiCadFabApi;
  try { fab = await loadFab(); } catch (e) { console.warn(e); ctx.toast("The ODB++ writer could not be loaded"); return; }
  const first = await fabContext(); if (!first) return;
  const S: M.OdbSectionsApi = { defaults: fab.odbSections.defaults, fromKey: fab.odbSections.fromKey, optional: fab.ipc2581Sections.optional, keyForSelection: fab.odbSections.keyForSelection };
  const board = first.projectName || "board";
  const pref = loadPrefs(KEY, DEFAULTS);
  const boardVariants = fab.boardVariantList(first);
  const current = String((E as { currentVariant?: string }).currentVariant || "") || M.DEFAULT_VARIANT_NAME;
  // field names of the board's footprints for the BOM Fields choice (a std::set: sorted)
  const fieldNames: string[] = [];
  for (const it of first.doc.items.values()) if (it.kind === "footprint") for (const c of it.node) if (Array.isArray(c) && c[0] === "property" && typeof c[1] === "string" && !fieldNames.includes(c[1])) fieldNames.push(c[1]);
  fieldNames.sort();

  // ---- File and File Format
  const out = textField(M.odbFileForCompression(`${board}-odb.zip`, pref.compress), { key: "outputFile" });   // TransferDataToWindow, OnFmtChoiceOptionChanged
  out.input.title = "Output archive or directory";
  const browse = bitmapButton("small_folder", "Browse", () => undefined, { key: "browse", disabled: true });
  const clamp = (): number => Math.min(MAX_PRECISION, Math.max(minPrecision(units.get() === 1), Math.round(precision.get()) || 0));
  const units = selectField<number>(pref.inch ? 1 : 0, [[0, "Millimeters"], [1, "Inches"]], { key: "units", onChange: () => precision.set(clamp()) });   // updatePrecisionRange
  const precision = spinField(Math.max(minPrecision(pref.inch), pref.precision), { min: 3, max: MAX_PRECISION, key: "precision" });
  precision.input.title = "The number of values following the decimal separator";
  precision.input.addEventListener("change", () => precision.set(clamp()));
  const version = selectField<number>(0, [[0, "8.1"]], { key: "version" });
  // TransferDataToWindow: m_refillZones->SetValue( m_job ? m_checkZonesBeforeExport : true )
  const refill = checkField(true, "Refill zones before export", { key: "refillZones", tip: "Refill zones before generating ODB++" });
  let autoVariantSuffix = false;
  const compress = selectField<number>(pref.compress, [[0, "None"], [1, "ZIP"], [2, "TGZ"]], { key: "compress", onChange: (c) => { out.set(M.odbFileForCompression(out.get(), c)); updateVariantFilename(); } });
  compress.input.title = "Select the format to compress the output ODB++ files";
  const product = textField(pref.product, { key: "productName" });
  product.input.title = "Product model name in ODB++";
  const origin = selectField<number>(pref.origin, [[0, "Absolute coordinates"], [1, "Drill/place file origin"], [2, "Grid origin"]], { key: "origin" });

  // ---- Content (PANEL_FAB_EXPORT_CONTENT)
  let sectionKey: string | null = null, boardMetadata = true, mpnField = "";
  let selectedVariants: string[] = [], selectedChoice = 0;
  const dataSet = selectField<string>("USERDEF", M.ODB_DATA_SETS, { key: "dataSet", onChange: () => { sectionKey = null; summary(); changed(); } });   // onDataSetChange
  dataSet.input.title = "Which sections of the design the file carries, per the IPC-2581 function mode table";
  const netNames = selectField<number>(0, [[0, "Include"], [1, "Anonymize"]], { key: "netNames", onChange: () => changed() });
  netNames.input.title = "Anonymized names keep connectivity for netlist compare without carrying the design intent";
  const variantChoices: [number, string][] = [[0, `Current (${current})`], ...boardVariants.map((v, i): [number, string] => [i + 1, v]), [boardVariants.length + 1, "Selected variants…"], [boardVariants.length + 2, "All variants"]];
  // every entry names the same output when the board has no variants
  const variant = selectField<number>(0, variantChoices, { key: "variant", ro: !boardVariants.length, onChange: (c) => onVariantChange(c) });
  variant.input.title = "Select a board variant for this export";
  const variantOutput = radioBox("Variant Output", ["One package per variant", "One package, all variants inside"], 0, { key: "variantOutput", onChange: () => { updateVariantOutput(); changed(); } });
  const variantHint = h("div", { class: "pd-lbl", "data-k": "variantHint" }, "${VARIANT} is replaced per package");
  const includes = h("div", { class: "pd-lbl", "data-k": "includes", style: "white-space:pre-line" });
  const custBtn = h("button", { type: "button", class: "btn", "data-k": "customize" }, "Customize...");
  const bomBtn = h("button", { type: "button", class: "btn", "data-k": "bomFields" }, "BOM Fields...");
  const mode = (): Mode => dataSet.get() as Mode;
  const resolved = (): Set<string> => M.odbResolvedSections(S, mode(), sectionKey);
  const chosenVariants = (): string[] => M.odbChosenVariants(variant.get(), boardVariants, selectedVariants);
  const combined = (): boolean => variantOutput.get() === 1;
  function summary(): void {
    const r = resolved(); includes.textContent = M.odbIncludesSummary(r, boardMetadata);
    (bomBtn as HTMLButtonElement).disabled = !M.odbBomFieldsEnabled(r);
  }
  function updateVariantOutput(): void {
    const multiple = chosenVariants().length > 1;
    variantOutput.el.style.display = multiple ? "" : "none";
    variantHint.style.display = multiple && !combined() ? "" : "none";
  }
  function onVariantChange(c: number): void {
    if (c === boardVariants.length + 1) {
      // wxMultiChoiceDialog "Choose the variants to export"
      const choices = [M.DEFAULT_VARIANT_NAME, ...boardVariants];
      const boxes = choices.map((name) => checkField(selectedVariants.includes(name), name, { key: "variant-" + name }));
      const opened = subDialog("Selected variants", 360, (body) => { body.append(h("p", null, "Choose the variants to export"), h("div", { style: "display:flex;flex-direction:column;gap:4px;max-height:300px;overflow:auto" }, ...boxes.map((b) => b.el))); },
        () => {
          const picked = choices.filter((_n, i) => boxes[i].get());
          if (!picked.length) { variant.set(selectedChoice); return; }
          selectedVariants = picked; selectedChoice = c; updateVariantOutput(); changed();
        }, { key: "variantsDlg" });
      if (opened) { const cancel = opened.querySelector('[data-k="sub-cancel"]'); if (cancel) cancel.addEventListener("click", () => variant.set(selectedChoice)); }
      return;
    }
    selectedChoice = c; updateVariantOutput(); changed();
  }
  custBtn.addEventListener("click", () => {
    // DIALOG_FAB_CUSTOMIZE: a USERDEF data set edits every section, a preset only its optional ones; board metadata
    // can be turned off, intentional shorts are written whenever the board has net ties
    const rows = M.odbCustomizeRows(S, mode(), resolved(), boardMetadata) as unknown as Record<string, CellValue>[];
    subDialog("Customize ODB++ Content", 520, (body) => {
      body.append(h("p", null, "Choose sections to include. Intentional shorts are written when the board has net ties."),
        grid([{ key: "on", label: "", type: "check", width: "36px", readOnly: (r) => !r.edit }, { key: "label", label: "Section", type: "ro" }, { key: "odb", label: "ODB++", type: "ro" }], rows, { height: "400px", key: "sections" }).el);
    }, () => {
      const r = M.odbCustomizeResult(S, mode(), rows as unknown as { key: string; on: boolean }[]);
      sectionKey = r.key; boardMetadata = r.boardMetadata; summary(); changed();
    }, { key: "customizeDlg" });
  });
  bomBtn.addEventListener("click", () => {
    // DIALOG_EXPORT_2581_BOM( aMfgPnOnly ): only the Manufacturer P/N choice
    const mpn = selectField<string>(mpnField, [["", "Omit"], ...fieldNames.map((f): [string, string] => [f, f])], { key: "mpn" });
    mpn.input.title = "Column containing the manufacturer part number";
    subDialog("IPC-2581 BOM Fields", 420, (body) => {
      body.append(h("div", { style: "display:grid;grid-template-columns:max-content 1fr;gap:5px 8px;align-items:center" }, h("span", { class: "pd-lbl", title: mpn.input.title }, "Manufacturer P/N:"), mpn.el));
    }, () => { mpnField = mpn.get(); }, { key: "bomDlg" });
  });

  // ---- Layers
  let overrides: OdbLayerOverride[] = [];
  let preview: OdbMatrixRow[] = [];
  const layers = grid([
    { key: "include", label: "", type: "check", width: "36px", readOnly: (r) => !r.editable },
    { key: "layer", label: "KiCad Layer", type: "ro", width: "150px" },
    { key: "name", label: "ODB++ Name", width: "200px", readOnly: (r) => !r.editable },
    { key: "type", label: "Type", type: "select", width: "145px", readOnly: (r) => !r.editable, rowOptions: (r) => fab.odbSections.overridableTypes(String(r.boardLayer)).map((t): [string, string] => [t, t]) },
    { key: "context", label: "Context", type: "ro", width: "85px" },
    { key: "span", label: "Span / Reference", type: "ro", width: "175px" },
  ], [], { height: "300px", key: "layers" });
  const jobOptions = () => ({ inch: units.get() === 1, precision: clamp(), origin: ORIGINS[origin.get()] || "absolute", productName: product.get().trim(),
    sections: fab.odbSections.jobSections(mode(), sectionKey), boardMetadata, anonymizeNets: netNames.get() === 1, mpnField, layerOverrides: overrides } as const);
  function harvest(): void { overrides = M.odbHarvestOverrides(preview, layers.rows() as unknown as M.OdbGridRow[], overrides, fab.odbSections.overridableTypes); }
  async function refreshLayerRows(): Promise<void> {
    const fctx = await fabContext(); if (!fctx) return;
    harvest();
    preview = fab.odbMatrix(fctx, { ...jobOptions(), layerOverrides: [] });
    layers.setRows(M.odbLayerGridRows(preview, overrides, (l) => fab.layerDisplayName(fctx.doc, l)) as unknown as Record<string, CellValue>[]);
  }
  function updateVariantFilename(): void {
    const separate = chosenVariants().length > 1 && !combined();
    const path = M.updateOdbVariantOutputPath(out.get(), compress.get() === 0, separate, autoVariantSuffix);
    autoVariantSuffix = separate;
    if (path) out.set(path);
  }
  /** SetContentChanged: the file name and the Layers grid follow the content */
  function changed(): void { updateVariantFilename(); void refreshLayerRows(); }

  const report = reportPanel("150px", { empty: "", fileName: `${board}-odb-report.txt` });
  const read = (): OdbPrefs => ({ inch: units.get() === 1, precision: clamp(), compress: compress.get(), origin: origin.get(), product: product.get().trim() });

  async function run(): Promise<void> {
    const fn = out.get().trim();
    const bad = M.odbOutputNameError(fn, compress.get());
    if (bad) { report.set([{ severity: "error", text: bad }]); return; }
    harvest();
    savePrefs(KEY, read());
    const lines: ReportLine[] = [];
    // job.m_checkZonesBeforeExport: ZONE_FILLER_TOOL::CheckAllZones
    const doc = E.kdoc!;
    // (only when the board changed since the last fill of every zone, as the Plot dialog's check)
    if (refill.get() && !ctx.viewOnly && zoneFillsDirty() && [...doc.items.values()].some((it) => it.kind === "zone")) {
      await runZoneFill(ctx, { ids: [...doc.items.values()].filter((it) => it.kind === "zone").map((it) => it.id), title: null, label: "Fill Zone(s)", all: true, check: true });
    }
    const fctx = await fabContext(); if (!fctx) return;
    const legal = fab.odbSections.variantNames(boardVariants);
    if (legal.renamed.length) lines.push({ severity: "warning", text: `ODB++ variant names adjusted after conversion:${legal.renamed.map((n) => ` '${n}'`).join("")}` });
    if (!legal.listsFit) lines.push({ severity: "warning", text: "ODB++ variant list exceeds 1000 characters; list attributes omitted." });
    const o = jobOptions();
    // KiCad Engine on: the desktop's own ODB++ writer (JOB_EXPORT_PCB_ODB), with this dialog's settings; it names and
    // packs each variant's package itself
    {
      const file = fn.replace(/\\/g, "/").replace(/\/+$/, "").split("/").pop() || `${board}-odb`;
      const done = await engineOutput(fab, "odb", { units: o.inch ? "in" : "mm", precision: o.precision, compression: ["none", "zip", "tgz"][compress.get()] || "zip", origin: o.origin, product_name: o.productName,
        board_metadata: o.boardMetadata, data_set: mode().toLowerCase(), net_names: o.anonymizeNets ? "anonymize" : "include", "field_bom_map.mfg_pn": o.mpnField, variant_names: chosenVariants(),
        variant_packaging: combined() ? "combined" : "separate", layers: overrides.map((v) => ({ layer: v.layer, include: v.include, odb_name: v.odbName, odb_type: v.odbType })),
        ...(sectionKey !== null ? { sections: sectionKey, custom_sections: sectionKey === "" } : {}) }, file, `${file.replace(/\.(zip|tgz)$/i, "")}.zip`,
        (sev, text) => { lines.push({ severity: (sev === "error" || sev === "warning" || sev === "action" ? sev : "info") as ReportLine["severity"], text }); });
      if (done !== null) { report.set(lines); return; }
    }
    const { packages, error } = M.odbPackages({ variants: chosenVariants(), boardVariants, currentVariant: String((E as { currentVariant?: string }).currentVariant || ""), rawPath: fn,
      separate: !combined(), productBase: M.odbProductBase(o.productName, board, fab.odbSections.legalEntityName), legalName: legal.legal, legalEntityName: fab.odbSections.legalEntityName });
    if (error) { lines.push({ severity: "error", text: error }); report.set(lines); return; }
    for (const pkg of packages) {
      const c = { ...fctx, variant: pkg.variant };
      const name = pkg.path.replace(/\\/g, "/").replace(/\/+$/, "").split("/").pop() || `${board}-odb`;
      let job: ReturnType<KiCadFabApi["odb"]>;
      try { job = fab.odb(c, { ...o, productName: pkg.product || o.productName }); }
      catch (e) { console.warn(e); lines.push({ severity: "error", text: `Error generating ODB++ files '${name}'.\n${e instanceof Error ? e.message : String(e)}` }); report.set(lines); return; }
      for (const w of job.warnings) lines.push({ severity: "warning", text: w });
      // pcbnew/pcb_io/odbpp/odb_export_job.cpp ExportOdbPackage: the archive's top directory is the package's product
      // name, else odbProductBase (the legal product name, else the legal board name, else "odb"); WriteDirectoryArchive
      // lists every folder and file below it in sorted order. With no compression KiCad writes the tree into a folder
      // (CommitOdbDirectory); a browser page can only hand over a file, so that tree is saved zipped under the folder's name.
      const top = compress.get() === 0 ? name.replace(/\.(zip|tgz)$/i, "") : pkg.product || M.odbProductBase(o.productName, board, fab.legalEntityName);
      const enc = new TextEncoder();
      const entries = fab.archiveSources(top, job.dirs, job.files.map((f) => ({ path: f.path, data: f.text })));
      if (compress.get() === 2) {
        saveBlob(await fab.gzip(fab.tar(entries.map((e) => ({ name: e.name, data: typeof e.data === "string" ? enc.encode(e.data) : e.data })))), /\.tgz$/i.test(name) ? name : name + ".tgz");
      } else {
        saveBlob(await fab.zip(entries), /\.zip$/i.test(name) ? name : name + ".zip");
      }
      lines.push({ severity: "action", text: `Generated ${pkg.path}` });
    }
    report.set(lines);
  }

  const lbl = (t: string, tip?: string): HTMLElement => h("span", { class: "pd-lbl", title: tip || "" }, t);
  openDialog({ title: "Export ODB++", width: 960, okLabel: "Export", cancelLabel: "Close",
    build(body) {
      out.el.style.flex = "1";
      body.append(
        h("div", { class: "pd-row", style: "margin-bottom:10px;display:flex;gap:6px;align-items:center" }, lbl("File:"), out.el, browse),
        h("div", { style: "display:flex;gap:20px" },
          h("div", { style: "flex:1" }, h("div", { class: "pd-hd" }, "File Format"), h("hr", { class: "pd-sep" }),
            h("div", { style: "display:grid;grid-template-columns:max-content 1fr;gap:5px 8px;align-items:center" },
              lbl("Units:"), units.el, lbl("Precision:", "The number of values following the decimal separator"), precision.el, lbl("Version:"), version.el,
              h("span"), refill.el,
              lbl("Compression format:", "Select the format to compress the output ODB++ files"), compress.el, lbl("Product name:"), product.el, lbl("Origin:"), origin.el)),
          h("div", { style: "flex:1" }, h("div", { class: "pd-hd" }, "Content"), h("hr", { class: "pd-sep" }),
            h("div", { style: "display:grid;grid-template-columns:max-content 1fr;gap:5px 8px;align-items:center" },
              lbl("Data set:"), dataSet.el, lbl("Net names:"), netNames.el, lbl("Variant:"), variant.el),
            variantOutput.el, variantHint,
            h("div", { style: "margin-top:6px" }, includes), h("div", { style: "display:flex;gap:6px;margin-top:4px" }, custBtn, bomBtn))),
        h("div", { class: "pd-hd", style: "margin-top:10px" }, "Layers"), h("hr", { class: "pd-sep" }), layers.el,
        h("div", { style: "margin-top:10px" }, report.el));
      summary(); updateVariantOutput(); updateVariantFilename(); void refreshLayerRows();
    },
    ok() { void run(); return false; },
    cancel() { savePrefs(KEY, read()); } });
}
