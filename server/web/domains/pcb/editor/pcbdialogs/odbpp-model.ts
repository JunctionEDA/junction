// pcbdialogs/odbpp-model — the parts of DIALOG_EXPORT_ODBPP (pcbnew/dialogs/dialog_export_odbpp.cpp) and its
// PANEL_FAB_EXPORT_CONTENT (pcbnew/dialogs/panel_fab_export_content.cpp) that are not widgets: the ODB++ data sets, the
// "Includes:" summary, the output file name as the compression and the variants change it, the Layers grid's rows and
// the overrides read back from it, and GenerateODBPPFiles' packages per variant (pcbnew/pcb_io/odbpp/odb_export_job.cpp).
// The section tables themselves are web/domains/pcb/fab/odb.ts (OdbDefaultSections, OverridableLayerTypes, ...).
import type { Mode } from "../../fab/ipc2581";
import type { OdbLayerOverride, OdbMatrixRow } from "../../fab/odb";

const SECTION_KEYS = "KBCASUMPLRDOIEFGYX";
/** PANEL_FAB_EXPORT_CONTENT sectionRows: key, label and the ODB++ entities of each section */
export const ODB_SECTION_ROWS: [string, string, string][] = [
  ["B", "BOM", "components PRP, boms/"], ["C", "footprints", "eda/data PKG"], ["A", "components", "comp_+_top, comp_+_bot"], ["K", "padstacks", "features .geometry"],
  ["S", "stackup", "matrix/stackup.xml"], ["U", "board profile", "steps/pcb/profile"], ["M", "solder mask", "SOLDER_MASK"], ["P", "solder paste", "SOLDER_PASTE"],
  ["L", "silkscreen", "SILK_SCREEN"], ["R", "drill and router", "DRILL, ROUT"], ["D", "documentation", "DOCUMENT"], ["O", "outer copper", "SIGNAL"],
  ["I", "inner copper", "SIGNAL, POWER_GROUND, MIXED"], ["E", "dielectric", "DIELECTRIC rows"], ["F", "misc fab layers", "DOCUMENT (MISC)"],
  ["G", "logical netlist", "eda/data NET"], ["Y", "physical netlist", "netlists/cadnet"],
];
/** PANEL_FAB_EXPORT_CONTENT::Configure for ODBPP: no Bill of materials and no Stencil */
export const ODB_DATA_SETS: [Mode, string][] = [["USERDEF", "All data (user-defined)"], ["STACKUP", "Stackup"], ["FABRICATION", "Fabrication"], ["ASSEMBLY", "Assembly"], ["TEST", "Test"]];

export interface OdbSectionsApi { defaults(mode: Mode): Set<string>; fromKey(key: string): Set<string> | null; optional(mode: Mode): Set<string>; keyForSelection(mode: Mode, sel: Set<string>): string }

/** PANEL_FAB_EXPORT_CONTENT::ResolvedSections for ODBPP: the section key's set (components bring their packages), else the data set's default. */
export function odbResolvedSections(S: OdbSectionsApi, mode: Mode, key: string | null): Set<string> {
  if (key !== null) {
    const sel = S.fromKey(key);
    if (sel) { if (sel.has("A")) sel.add("C"); return sel; }
  }
  return S.defaults(mode);
}

/** PANEL_FAB_EXPORT_CONTENT::updateSummary: the section labels in row order, board metadata last, wrapped at 60 characters. */
export function odbIncludesSummary(sections: Set<string>, boardMetadata: boolean): string {
  const labels = ODB_SECTION_ROWS.filter(([k]) => sections.has(k)).map(([, label]) => label);
  if (boardMetadata) labels.push("board metadata");
  let s = "Includes: ";
  for (const label of labels) {
    if (s !== "Includes: ") s += ", ";
    if (s.slice(s.lastIndexOf("\n") + 1).length + label.length > 60) s += "\n";
    s += label;
  }
  return s;
}
/** m_btnBomFields: enabled when the BOM or the components are written */
export const odbBomFieldsEnabled = (sections: Set<string>): boolean => sections.has("B") || sections.has("A");

/** DIALOG_FAB_CUSTOMIZE rows for ODBPP: a USERDEF data set edits every section; board metadata and intentional shorts last. */
export function odbCustomizeRows(S: OdbSectionsApi, mode: Mode, current: Set<string>, boardMetadata: boolean): { key: string; on: boolean; label: string; odb: string; edit: boolean }[] {
  const opt = S.optional(mode);
  const rows = ODB_SECTION_ROWS.map(([key, label, odb]) => ({ key, on: current.has(key), label, odb, edit: mode === "USERDEF" || opt.has(key) }));
  rows.push({ key: "metadata", on: boardMetadata, label: "board metadata", odb: "misc/metadata.xml", edit: true });
  rows.push({ key: "shorts", on: true, label: "intentional shorts", odb: "eda/shortf", edit: false });
  return rows;
}
/** onCustomizeClick: the section key the selection leaves (null for the data set's default) and the metadata choice. */
export function odbCustomizeResult(S: OdbSectionsApi, mode: Mode, rows: { key: string; on: boolean }[]): { key: string | null; boardMetadata: boolean } {
  const sel = new Set(rows.filter((r) => r.on && SECTION_KEYS.includes(r.key) && r.key.length === 1).map((r) => r.key));
  const key = S.keyForSelection(mode, sel);
  const meta = rows.find((r) => r.key === "metadata");
  return { key: key ? key : null, boardMetadata: meta ? meta.on : true };
}

// ---------------------------------------------------------------- the output path
const isSep = (c: string): boolean => c === "/" || c === "\\";
const lastSep = (s: string): number => Math.max(s.lastIndexOf("/"), s.lastIndexOf("\\"));

/** UpdateOdbVariantOutputPath: add or drop the automatic "-${VARIANT}" of a separate-packages export. */
export function updateOdbVariantOutputPath(path: string, directory: boolean, separate: boolean, removeAutomaticSuffix: boolean): string {
  if (!path) return path;
  const suffix = "-${VARIANT}";
  if (directory) {
    let component = path;
    while (component && isSep(component[component.length - 1])) component = component.slice(0, -1);
    const separators = path.slice(component.length);
    if (removeAutomaticSuffix && component.endsWith(suffix)) component = component.slice(0, -suffix.length);
    if (separate && !component.endsWith(suffix)) component += suffix;
    return component + (separators || "/");
  }
  const separator = lastSep(path), dot = path.lastIndexOf(".");
  const stemEnd = dot > separator ? dot : path.length;
  let stem = path.slice(0, stemEnd);
  if (removeAutomaticSuffix && stem.endsWith(suffix)) stem = stem.slice(0, -suffix.length);
  if (separate && !stem.endsWith(suffix)) stem += suffix;
  return stem + path.slice(stemEnd);
}

/** OnFmtChoiceOptionChanged: the file name with the extension of the compression (0 None: a directory, 1 ZIP, 2 TGZ). */
export function odbFileForCompression(fnIn: string, compress: number): string {
  let fn = fnIn;
  const sepIdx = lastSep(fn), dotIdx = fn.lastIndexOf(".");
  const isDir = !!fn && isSep(fn[fn.length - 1]);   // wxFileName::IsDir: no name after the last separator
  if (isDir) fn = fn.slice(0, sepIdx);
  else if (sepIdx < dotIdx) fn = fn.slice(0, dotIdx);
  if (compress === 1) fn = fn + ".zip";
  else if (compress === 2) fn += ".tgz";
  else if (compress === 0) fn = fn + "/";   // wxFileName( fn, "" ).GetFullPath()
  return fn;
}

/** onOKClick: the messages for an output name that cannot be written, or null. */
export function odbOutputNameError(fn: string, compress: number): string | null {
  if (!fn) return "Output file name cannot be empty.";
  const isDir = isSep(fn[fn.length - 1]);
  const name = fn.slice(lastSep(fn) + 1), dot = name.lastIndexOf(".");
  const ext = !isDir && dot > 0 ? name.slice(dot + 1) : "";
  if ((compress === 0 && !isDir) || (compress === 1 && ext !== "zip") || (compress === 2 && ext !== "tgz")) return "The output file name conflicts with the selected compression format.";
  return null;
}

// ---------------------------------------------------------------- the Layers grid
export interface OdbGridRow { [k: string]: string | number | boolean; include: boolean; layer: string; name: string; type: string; context: string; span: string; editable: boolean; boardLayer: string }

/** DIALOG_EXPORT_ODBPP::refreshLayerRows: the preview rows with the overrides the grid holds. */
export function odbLayerGridRows(preview: OdbMatrixRow[], overrides: OdbLayerOverride[], displayLayer: (layer: string) => string): OdbGridRow[] {
  return preview.map((row) => {
    const ov = row.editable ? overrides.find((c) => c.layer === row.layer) : undefined;
    const name = ov && ov.odbName ? ov.odbName : row.name;
    const type = ov && ov.odbType ? ov.odbType : row.type;
    let span = row.startName;
    if (row.endName) span += " – " + row.endName;
    // the preview omits overrides, and the exporter only references copper from mask, paste and silk
    const keepsRef = type === "SOLDER_MASK" || type === "SOLDER_PASTE" || type === "SILK_SCREEN";
    if (row.ref && keepsRef) { const r = preview.find((x) => x.id === row.ref); span += " REF " + (r ? r.name : row.ref); }
    return { include: !ov || ov.include, layer: row.editable && row.layer ? displayLayer(row.layer) : `(${row.type.toLowerCase()})`, name, type, context: row.context, span, editable: row.editable, boardLayer: row.layer || "" };
  });
}

/** DIALOG_EXPORT_ODBPP::harvestLayerOverrides: fold the grid's edits of the rows on screen into the overrides. */
export function odbHarvestOverrides(preview: OdbMatrixRow[], grid: OdbGridRow[], overridesIn: OdbLayerOverride[], allowedTypes: (layer: string) => string[]): OdbLayerOverride[] {
  let overrides = overridesIn.slice();
  for (let i = 0; i < preview.length && i < grid.length; i++) {
    const row = preview[i];
    if (!row.editable || !row.layer) continue;
    const name = String(grid[i].name);
    let type = String(grid[i].type);
    // pasted text bypasses the choice editor
    if (!allowedTypes(row.layer).includes(type)) type = row.type;
    const ov: OdbLayerOverride = { layer: row.layer, include: !!grid[i].include, odbName: name === row.name ? "" : name, odbType: type === row.type ? "" : type };
    overrides = overrides.filter((c) => c.layer !== row.layer);
    if (!ov.include || ov.odbName || ov.odbType) overrides.push(ov);
  }
  return overrides;
}

// ---------------------------------------------------------------- variants and packages
export const DEFAULT_VARIANT_NAME = "< Default >";
const lc = (s: string): string => s.toLowerCase();
/** GetVariantFileToken: empty for the default, ReplaceIllegalFileNameChars( '_' ) otherwise. */
export function variantFileToken(name: string): string {
  if (!name || lc(name) === lc(DEFAULT_VARIANT_NAME)) return "";
  return name.replace(/[\\/:"<>|*?]/g, "_");
}
/** ExpandVariantOutputPath */
export const expandVariantOutputPath = (path: string, token: string): string => path.split("${VARIANT}").join(token);

/** PANEL_FAB_EXPORT_CONTENT::GetVariantNames for ODBPP: choice 0 current, 1..n one variant, n+1 the selected ones, n+2 all. */
export function odbChosenVariants(choice: number, boardVariants: string[], selected: string[]): string[] {
  if (choice <= 0) return [];
  if (choice <= boardVariants.length) return [boardVariants[choice - 1]];
  if (choice === boardVariants.length + 1) return selected.slice();
  return [DEFAULT_VARIANT_NAME, ...boardVariants];
}

/** OdbVariantFileTokensCollide: two tokens the same after case folding (locale and ASCII). */
export function odbVariantFileTokensCollide(tokens: string[]): boolean {
  const locale = new Set<string>(), ascii = new Set<string>();
  for (const t of tokens) {
    const a = t.replace(/[A-Z]/g, (c) => c.toLowerCase()), l = t.toLowerCase();
    if (locale.has(l) || ascii.has(a)) return true;
    locale.add(l); ascii.add(a);
  }
  return false;
}

export interface OdbPackage { variant: string; path: string; product: string }
/**
 * GenerateODBPPFiles' variant loop: one package (the first variant, the product name as the job gives it) unless the
 * variants are written one package each, then each gets its file token in the path and a product of its own.
 */
export function odbPackages(o: { variants: string[]; boardVariants: string[]; currentVariant: string; rawPath: string; separate: boolean; productBase: string; legalName(v: string): string; legalEntityName(s: string): string }): { packages: OdbPackage[]; error: string | null } {
  const variants = o.variants.length ? o.variants.slice() : [o.currentVariant];
  const separate = o.separate && variants.length > 1;
  const productNames = new Set<string>(); const tokens: string[] = []; const products: string[] = [];
  for (let i = 0; i < variants.length; i++) {
    let v = variants[i];
    if (lc(v) === lc(DEFAULT_VARIANT_NAME)) v = "";
    if (v && !o.boardVariants.some((b) => lc(b) === lc(v))) return { packages: [], error: `Unknown board variant '${v}'.` };
    for (const b of o.boardVariants) if (lc(b) === lc(v)) { v = b; break; }
    variants[i] = v;
    if (!separate) continue;
    tokens.push(variantFileToken(v) || "default");
    const legal = v ? o.legalName(v) : "default";
    let suffix = legal.slice(0, 62);
    const productFor = (sfx: string): string => o.productBase.slice(0, 63 - sfx.length) + "_" + sfx;
    let product = productFor(suffix); let dup = 2;
    while (productNames.has(product)) { const number = `_${dup++}`; suffix = legal.slice(0, 62 - number.length) + number; product = productFor(suffix); }
    productNames.add(product); products.push(product);
  }
  if (separate && odbVariantFileTokensCollide(tokens)) return { packages: [], error: "ODB++ variant output names collide after conversion." };
  if (!separate) return { packages: [{ variant: variants[0], path: expandVariantOutputPath(o.rawPath, variantFileToken(variants[0])), product: "" }], error: null };
  const raw = o.rawPath || "odb";
  return { error: null, packages: variants.map((v, i) => {
    let path = raw;
    if (path.includes("${VARIANT}")) path = expandVariantOutputPath(path, tokens[i]);
    else {
      while (path && isSep(path[path.length - 1])) path = path.slice(0, -1);
      // wxFileName::SetName( GetName() + "-" + token ): before the extension
      const sep = lastSep(path), dot = path.lastIndexOf(".");
      path = dot > sep + 1 ? path.slice(0, dot) + "-" + tokens[i] + path.slice(dot) : path + "-" + tokens[i];
    }
    return { variant: v, path, product: products[i] };
  }) };
}

/** odbProductBase: the product name made legal, else the board's name, else "odb". */
export function odbProductBase(productName: string, boardName: string, legalEntityName: (s: string) => string): string {
  if (productName) { const r = legalEntityName(productName); if (r) return r; }
  return legalEntityName(boardName) || "odb";
}
