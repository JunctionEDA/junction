// calculator/index.ts — Tools > Calculator Tools (PCB_CALCULATOR_FRAME, pcb_calculator/pcb_calculator_frame.cpp): KiCad's
// tree of calculators in a modeless window, in KiCad's order: General system design (Regulators, Resistor Calculator),
// Footprint design (Through-hole Size, which the Pad Properties dialog's hole size calculator button opens), Power,
// current and isolation (Electrical Spacing, Via Size, Track Width, Fusing Current, Cable Size), High Speed
// (Wavelength, RF Attenuators, Transmission Lines) and Memo (E-Series, Color Code, Board Classes, Galvanic Corrosion).
// The formulas are calculator/model.ts, panels-model.ts, transline-panel.ts and iec60664.ts.  What
// PCB_CALCULATOR_SETTINGS keeps (the panels' SaveSettings / LoadSettings) is kept per viewer in the browser.
import { KD, checkbox, download, h, select, textInput } from "../dialogs/dom";
import { kicadIcon } from "../../../shared/components/kicon-dom";
import { listDialog, messageBox, subDialog } from "../editor/pcbdialogs/ui";
import { CALC_HELP_HTML } from "../generated/help-html";
import {
  BOARD_CLASSES, BOARD_CLASS_ROWS, DIELECTRIC_CONSTANTS, FREQ_UNITS, LEN_CABLE_UNITS, LEN_UNITS, RESISTIVITIES, RESISTOR_UNITS, SPEED_UNITS, THICKNESS_UNITS, TIME_UNITS,
  colorCodeColumns, fmtG, fusingCurrent, trackCurrentFromWidth, trackElectrical, trackWidthFromCurrent, viaSize, wavelength, type FuseSolve,
  IPC2222B, PTH_STANDARDS, fmtMm3, mmToIU, pthHoleRange, pthRecommendedHole, pthReportText, type PthLead, type PthRange,
} from "./model";
import {
  ATTENUATOR, ATTENUATOR_NAMES, CABLE_CONDUCTORS, CABLE_SIZES, CABLE_TEMP_COEFS, CORROSION_ENTRIES, CableSize, IPC2221_COLS, IPC2221_ROWS, M2_to_MM2, REGULATOR_DEFAULTS, REGULATOR_LIST,
  attenuatorResults, corrosionCell, doubleFromString, eSeriesGrid112, eSeriesGrid2496, fmtF, fmtGP, ipc2221Table, parseRegulatorFile, regulatorFormValid, regulatorsSolve, resistorCalculate,
  writeRegulatorFile, wxToDouble, type ECell, type REGULATOR_DATA,
} from "./panels-model";
import { LOSS_TANGENTS, TL_TYPE, TL_TYPE_NAMES, TranslinePanel, UNIT_CHOICES, type Slot } from "./transline-panel";
import { IEC60664, INSULATION_TYPE, MATERIAL_GROUP, OV_CATEGORY, POLLUTION_DEGREE } from "./iec60664";

// ---- PCB_CALCULATOR_SETTINGS, per viewer
type Cfg = Record<string, unknown>;
const CFG_KEY = "junction.pcb_calculator";
let cfgCache: Cfg | null = null;
function cfg(): Cfg {
  if (cfgCache) return cfgCache;
  try { cfgCache = JSON.parse((typeof localStorage !== "undefined" && localStorage.getItem(CFG_KEY)) || "{}") as Cfg; } catch { cfgCache = {}; }
  return cfgCache!;
}
function cfgGet<T>(key: string, dflt: T): T { const v = cfg()[key]; return v === undefined || v === null ? dflt : (v as T); }
function cfgSave(): void { try { if (typeof localStorage !== "undefined") localStorage.setItem(CFG_KEY, JSON.stringify(cfg())); } catch { /* storage refused */ } }
/** the open pages' SaveSettings, run when the window closes */
let savers: (() => void)[] = [];
const onSave = (fn: () => void): void => { savers.push(fn); };

const num = doubleFromString;
const lbl = (t: string, title?: string): HTMLElement => h("label", { style: "color:var(--ink-2);white-space:nowrap", title }, t);
const out = (id: string): HTMLElement => h("span", { id, class: "calc-out", style: "font-variant-numeric:tabular-nums;min-width:90px;display:inline-block" });
const unitText = (t: string): HTMLElement => h("span", { class: "ro", style: "white-space:nowrap" }, t);
const rows = (...r: Node[][]): HTMLElement => h("div", { style: "display:grid;grid-template-columns:max-content minmax(90px,140px) max-content;gap:6px 10px;align-items:center" }, ...r.flat());
const roText = (id: string, w = "100%"): HTMLInputElement => h("input", { type: "text", id, readOnly: true, style: `width:${w}` }) as HTMLInputElement;
const field = (id: string, v: string, on?: () => void, w = "100%"): HTMLInputElement => { const i = textInput(v, on ? () => on() : undefined, { id, style: `width:${w}` }); if (on) i.addEventListener("input", () => on()); return i; };
/** A text field with a unit choice (UNIT_SELECTOR): value() is in SI units. */
function unitField(id: string, init: string, units: [string, number][], unitIdx: number, onChange: () => void, onUnit: () => void = onChange): { input: HTMLInputElement; unit: HTMLSelectElement; value(): number; set(si: number): void; scale(): number; reset(v: string, u: number): void } {
  const input = textInput(init, () => onChange(), { id, style: "width:100%" });
  input.addEventListener("input", () => onChange());
  const unit = select(units.map(([l], i) => [String(i), l] as [string, string]), String(unitIdx), () => onUnit(), { id: id + "-unit", style: "width:90px" });
  const scale = (): number => units[+unit.value]?.[1] ?? 1;
  return { input, unit, scale, value: () => num(input.value) * scale(), set(si) { input.value = fmtG(si / scale()); }, reset(v, u) { input.value = v; unit.value = String(u); } };
}
/**
 * A text field with KiCad's "..." button (wxBU_EXACTFIT) that picks from a list (wxGetSingleChoice over a
 * common_data.cpp list) and puts the value before the first space into the field.
 */
function pickField(input: HTMLInputElement, title: string, list: [string, string][], id: string, onPick: () => void): HTMLElement {
  const b = h("button", { type: "button", class: "btn sm", id, title, style: "min-width:0;padding:0 6px" }, "...");
  b.addEventListener("click", () => { listDialog(title, ["Value", "Material"], list.map(([v, m]) => [v, m]), (row) => { if (row[0]) { input.value = row[0]; onPick(); } }, { child: true, select: input.value }); });
  return h("div", { class: "kd-row", style: "gap:4px" }, input, b);
}
function button(label: string, fn: () => void, opts?: { id?: string; icon?: string; title?: string; primary?: boolean }): HTMLButtonElement {
  const b = h("button", { type: "button", class: "btn" + (opts?.primary ? " primary" : ""), id: opts?.id, title: opts?.title }, ...(opts?.icon ? [kicadIcon(opts.icon, 16) as unknown as Node, " "] : []), label) as HTMLButtonElement;
  b.addEventListener("click", fn); return b;
}
function resetButton(fn: () => void): HTMLElement { const b = button("Reset to Defaults", fn); b.style.marginTop = "10px"; return b; }
/** HTML_WINDOW showing ConvertMarkdown2Html of a pcb_calculator help text */
function helpPane(key: string, id?: string): HTMLElement {
  const d = h("div", { id, class: "calc-help", style: "max-height:360px;overflow:auto;border:1px solid var(--line);border-radius:4px;padding:6px 10px;background:var(--bg-1, transparent)" });
  d.innerHTML = (CALC_HELP_HTML[key] || "");
  return d;
}
/** One of KiCad's bitmaps at a given width, as tall as its artwork. */
function bitmap(name: string, width: number): SVGSVGElement {
  const ic = kicadIcon(name, width);
  const fit = (): void => { const vb = (ic.getAttribute("viewBox") || "0 0 24 24").split(/\s+/).map(Number); if (vb[2] > 0) ic.setAttribute("height", String(Math.round(width * vb[3] / vb[2]))); };
  fit(); new MutationObserver(fit).observe(ic, { attributes: true, attributeFilter: ["viewBox"] });
  ic.dataset.bitmap = name; return ic;
}
function radio(name: string, id: string, label: string, checked: boolean, on: () => void, title?: string): HTMLLabelElement {
  const r = h("input", { type: "radio", name, id }) as HTMLInputElement; r.checked = checked;
  r.addEventListener("change", () => { if (r.checked) on(); });
  return h("label", { class: "kd-row", style: "gap:6px", title }, r, label) as HTMLLabelElement;
}
const radioInput = (l: HTMLLabelElement): HTMLInputElement => l.querySelector("input") as HTMLInputElement;
const cols2 = (): [HTMLElement, HTMLElement, HTMLElement] => { const L = h("div", { style: "display:flex;flex-direction:column;gap:8px;min-width:0" }), R = h("div", { style: "display:flex;flex-direction:column;gap:8px;min-width:0" }); return [h("div", { style: "display:grid;grid-template-columns:repeat(auto-fit,minmax(320px,1fr));gap:16px;align-items:start" }, L, R), L, R]; };

// ============================================================================================ PANEL_REGULATOR
function regulatorPage(pg: HTMLElement): void {
  const D = REGULATOR_DEFAULTS, list = new REGULATOR_LIST();
  let changed = false, dataFile = cfgGet("regulators.data_file", ""), lastName = cfgGet("regulators.selected_regulator", "");
  // the list is kept with the settings: the browser has no data file to read it back from when the window opens
  for (const r of cfgGet<REGULATOR_DATA[]>("regulators.list", [])) list.Add(r);
  const f = (id: string, v: string): HTMLInputElement => field(id, v, undefined, "80px");
  const r1 = [roText("calc-reg-r1-min", "80px"), f("calc-reg-r1", cfgGet("regulators.r1", D.r1)), roText("calc-reg-r1-max", "80px")];
  const r2 = [roText("calc-reg-r2-min", "80px"), f("calc-reg-r2", cfgGet("regulators.r2", D.r2)), roText("calc-reg-r2-max", "80px")];
  const vout = [roText("calc-reg-vout-min", "80px"), f("calc-reg-vout", cfgGet("regulators.voutTyp", D.voutTyp)), roText("calc-reg-vout-max", "80px")];
  const vref = [f("calc-reg-vref-min", cfgGet("regulators.vrefMin", D.vrefMin)), f("calc-reg-vref", cfgGet("regulators.vrefTyp", D.vrefTyp)), f("calc-reg-vref-max", cfgGet("regulators.vrefMax", D.vrefMax))];
  const iadj = [f("calc-reg-iadj", cfgGet("regulators.iadjTyp", D.iadjTyp)), f("calc-reg-iadj-max", cfgGet("regulators.iadjMax", D.iadjMax))];
  const tol = [roText("calc-reg-tol-min", "80px"), roText("calc-reg-tol-max", "80px")], resTol = f("calc-reg-restol", cfgGet("regulators.resTol", D.resTol));
  const comment = roText("calc-reg-comment", "220px"), msg = h("span", { id: "calc-reg-msg", style: "color:var(--err)" });
  const lastParam = Math.min(2, Math.max(0, cfgGet("regulators.last_param", 0)));
  const rb = [radio("calc-reg-solve", "calc-reg-solve-r1", "", lastParam === 0, () => undefined), radio("calc-reg-solve", "calc-reg-solve-r2", "", lastParam === 1, () => undefined), radio("calc-reg-solve", "calc-reg-solve-vout", "", lastParam === 2, () => undefined)];
  const type = select([["0", "Standard Type"], ["1", "3 Terminal Type"]], String(cfgGet("regulators.type", 1)), () => pageUpdate(), { id: "calc-reg-type" });
  type.title = "Type of the regulator.\nThere are 2 types:\n- regulators which have a dedicated sense pin for the voltage regulation.\n- 3 terminal pins.";
  const formula = h("span", { id: "calc-reg-formula", style: "font-family:var(--mono, monospace)" });
  const bmp4 = bitmap("regul", 260), bmp3 = bitmap("regul_3pins", 260);
  const iadjLabel = lbl("Iadj:", "For 3 terminal regulators only, the  Adjust pin current."), iadjUnit = unitText("uA");
  const selector = select([], "", () => onSelection(), { id: "calc-reg-selector", style: "min-width:160px" });
  const fileText = h("input", { type: "text", id: "calc-reg-file", readOnly: true, title: "The name of the data file which stores known regulators parameters.", style: "width:100%" }) as HTMLInputElement; fileText.value = dataFile;
  const editBtn = button("", () => onEdit(), { id: "calc-reg-edit", icon: "small_edit", title: "Edit the current selected regulator." }), addBtn = button("", () => onAdd(), { id: "calc-reg-add", icon: "small_plus", title: "Enter a new item to the current list of available regulators" });
  const removeBtn = button("", () => onRemove(), { id: "calc-reg-remove", icon: "small_trash", title: "Remove an item from the current list of available regulators" });
  const fillSelector = (): void => { selector.replaceChildren(...list.GetRegList().map((n) => h("option", { value: n }, n))); };
  /** RegulatorPageUpdate */
  function pageUpdate(): void {
    const t3 = type.value === "1";
    bmp4.style.display = t3 ? "none" : ""; bmp3.style.display = t3 ? "" : "none";
    for (const e of [iadjLabel, iadj[0], iadj[1], iadjUnit]) e.style.visibility = t3 ? "" : "hidden";
    formula.textContent = t3 ? "Vout = Vref * (R1 + R2) / R1 + Iadj * R2" : "Vout = Vref * (R1 + R2) / R2";
    const enbl = list.GetCount() > 0; editBtn.disabled = !enbl; removeBtn.disabled = !enbl;
  }
  /** OnRegulatorSelection */
  function onSelection(): void {
    const item = list.GetReg(selector.value);
    if (item) {
      lastName = item.m_Name; type.value = String(item.m_Type);
      vref[0].value = fmtGP(item.m_VrefMin); vref[1].value = fmtGP(item.m_VrefTyp); vref[2].value = fmtGP(item.m_VrefMax);
      iadj[0].value = fmtGP(item.m_IadjTyp); iadj[1].value = fmtGP(item.m_IadjMax);
    }
    pageUpdate();
  }
  /** SelectLastSelectedRegulator */
  function selectLast(): void {
    const idx = lastName ? list.m_List.findIndex((r) => r.m_Name === lastName) : -1;
    selector.selectedIndex = idx; onSelection();
  }
  /** DIALOG_REGULATOR_FORM */
  function form(name: string, item: REGULATOR_DATA | null, done: (r: REGULATOR_DATA) => void): void {
    const nm = field("calc-regform-name", name, undefined, "200px"); nm.disabled = name !== "";
    const g3 = (v: number): string => fmtGP(v, 3);
    const vr = [0, 1, 2].map((i) => field(`calc-regform-vref${i}`, item ? g3([item.m_VrefMin, item.m_VrefTyp, item.m_VrefMax][i]) : "", undefined, "70px"));
    const ia = [0, 1].map((i) => field(`calc-regform-iadj${i}`, item ? g3([item.m_IadjTyp, item.m_IadjMax][i]) : "", undefined, "70px"));
    const ty = select([["0", "Standard Type"], ["1", "3 Terminal Type"]], String(item ? item.m_Type : 0), () => upd(), { id: "calc-regform-type" });
    const iaL = lbl("Iadj (typ/max):"), iaU = unitText("uA");
    const upd = (): void => { for (const e of [iaL, ia[0], ia[1], iaU]) e.style.display = ty.value === "1" ? "" : "none"; };
    subDialog("Regulator Parameters", 460, (body) => {
      body.append(h("div", { style: "display:grid;grid-template-columns:max-content auto auto auto max-content;gap:6px 8px;align-items:center" },
        lbl("Name:"), h("div", { style: "grid-column:span 4" }, nm), lbl("Vref (min/typ/max):"), vr[0], vr[1], vr[2], unitText("Volt"),
        lbl("Type:"), h("div", { style: "grid-column:span 4" }, ty), iaL, ia[0], ia[1], h("span"), iaU));
      upd();
    }, () => {
      if (!regulatorFormValid(nm.value, [vr[0].value, vr[1].value, vr[2].value], +ty.value, [ia[0].value, ia[1].value])) return false;
      const t = +ty.value;
      done({ m_Name: nm.value, m_VrefMin: num(vr[0].value), m_VrefTyp: num(vr[1].value), m_VrefMax: num(vr[2].value), m_Type: t, m_IadjTyp: t !== 1 ? 0 : num(ia[0].value), m_IadjMax: t !== 1 ? 0 : num(ia[1].value) });
      return true;
    }, { key: "regulator-form" });
  }
  function onAdd(): void {
    form("", null, (item) => {
      if (list.GetReg(item.m_Name) === null) { list.Add(item); changed = true; fillSelector(); lastName = item.m_Name; selectLast(); }
      else messageBox("Message", "This regulator is already in list. Aborted");
    });
  }
  function onEdit(): void {
    const item = list.GetReg(selector.value); if (!item) return;
    form(selector.value, item, (n) => { list.Replace(n); changed = true; selectLast(); });
  }
  function onRemove(): void {
    listDialog("Remove Regulator", ["Name"], list.GetRegList().map((n) => [n]), (row) => {
      const name = row[0]; if (!name) return;
      list.Remove(name); changed = true; fillSelector();
      if (lastName === name) lastName = "";
      selectLast();
    }, { child: true });
  }
  /** OnDataFileSelection: the chosen .pcbcalc file is read in place of the list (asking first when the list is not empty) */
  function onBrowse(): void {
    const input = h("input", { type: "file", accept: ".pcbcalc", hidden: true }) as HTMLInputElement;
    document.body.append(input);
    input.addEventListener("change", async () => {
      const file = input.files && input.files[0]; input.remove(); if (!file) return;
      const f0 = { file }, name = file.name; if (name === dataFile) return;
      dataFile = name; fileText.value = name;
      const read = async (): Promise<void> => {
        const tmp = new REGULATOR_LIST();
        try { parseRegulatorFile(await f0.file.text(), tmp); }
        catch { messageBox("Error", "Data file error."); messageBox("Message", `Unable to read data file '${name}'.`); return; }
        list.Clear(); for (const r of tmp.m_List) list.Add(r);
        changed = false; fillSelector(); selectLast();
      };
      if (list.GetCount() > 0) messageBox("Message", "Do you want to load this file and replace current regulator list?", [{ label: "Cancel" }, { label: "OK", fn: () => void read() }]);
      else await read();
    });
    input.click();
  }
  function solve(): void {
    const id = radioInput(rb[0]).checked ? 0 : radioInput(rb[1]).checked ? 1 : 2;
    msg.textContent = "";
    const r = regulatorsSolve({ resTol: resTol.value, r1Typ: r1[1].value, r2Typ: r2[1].value, vrefMin: vref[0].value, vrefTyp: vref[1].value, vrefMax: vref[2].value, voutTyp: vout[1].value, iadjTyp: iadj[0].value, iadjMax: iadj[1].value }, id, +type.value);
    msg.textContent = r.message;
    if (!r.out) return;
    r.out.r1.forEach((v, i) => { r1[i].value = v; }); r.out.r2.forEach((v, i) => { r2[i].value = v; }); r.out.vout.forEach((v, i) => { vout[i].value = v; });
    tol[0].value = r.out.tolMin; tol[1].value = r.out.tolMax; comment.value = r.out.comment;
  }
  function reset(): void {
    resTol.value = D.resTol; r1[0].value = ""; r1[1].value = D.r1; r1[2].value = ""; r2[0].value = ""; r2[1].value = D.r2; r2[2].value = "";
    vref[0].value = D.vrefMin; vref[1].value = D.vrefTyp; vref[2].value = D.vrefMax; vout[0].value = ""; vout[1].value = D.voutTyp; vout[2].value = "";
    iadj[0].value = D.iadjTyp; iadj[1].value = D.iadjMax; tol[0].value = ""; tol[1].value = ""; type.value = "1";
    radioInput(rb[0]).checked = false; radioInput(rb[1]).checked = false; radioInput(rb[2]).checked = true;
    pageUpdate();
  }
  const copy = button("", () => { if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(comment.value).catch(() => undefined); }, { id: "calc-reg-copy", icon: "copy", title: "Copy to Clipboard" });
  const [cols, L, R] = cols2(); pg.append(cols);
  L.append(h("div", { class: "kd-row", style: "gap:8px" }, lbl("Type:"), type), h("div", null, bmp4, bmp3));
  KD().staticBox(L, "Formula").append(formula);
  const RB = KD().staticBox(R, "Regulator");
  RB.append(h("div", { style: "display:flex;flex-direction:column;gap:6px" }, lbl("Regulators data file:", "The name of the data file which stores known regulators parameters."),
    h("div", { class: "kd-row", style: "gap:4px" }, fileText, button("Browse", onBrowse, { id: "calc-reg-browse" })),
    h("div", { class: "kd-row", style: "gap:4px" }, selector, editBtn, addBtn, removeBtn)));
  R.append(h("div", { style: "display:grid;grid-template-columns:max-content max-content 80px 80px 80px max-content;gap:6px 8px;align-items:center" },
    h("span"), h("span"), lbl("min"), lbl("typ"), lbl("max"), h("span"),
    rb[0], lbl("R1:"), r1[0], r1[1], r1[2], unitText("kΩ"), rb[1], lbl("R2:"), r2[0], r2[1], r2[2], unitText("kΩ"),
    rb[2], lbl("Vout:"), vout[0], vout[1], vout[2], unitText("V"),
    h("span"), lbl("Vref:", "The internal reference voltage of the regulator.\nShould not be 0."), vref[0], vref[1], vref[2], unitText("V"),
    h("span"), iadjLabel, h("span"), iadj[0], iadj[1], iadjUnit,
    h("span"), lbl("Overall tolerance:"), tol[0], h("span"), tol[1], unitText("%"),
    h("span"), lbl("Resistor tolerance:"), h("span"), resTol, h("span"), unitText("%")),
    h("div", { class: "kd-row", style: "gap:6px" }, lbl("Power Comment:"), comment, copy), msg,
    h("div", { class: "kd-row", style: "gap:8px" }, button("Calculate", solve, { id: "calc-reg-calc", primary: true }), button("Reset to Defaults", reset, { id: "calc-reg-reset" })));
  fillSelector(); pageUpdate(); selectLast();
  onSave(() => {
    const c = cfg();
    Object.assign(c, { "regulators.resTol": resTol.value, "regulators.r1": r1[1].value, "regulators.r2": r2[1].value, "regulators.vrefMin": vref[0].value, "regulators.vrefTyp": vref[1].value,
      "regulators.vrefMax": vref[2].value, "regulators.iadjTyp": iadj[0].value, "regulators.iadjMax": iadj[1].value, "regulators.data_file": dataFile, "regulators.selected_regulator": lastName,
      "regulators.type": +type.value, "regulators.last_param": radioInput(rb[0]).checked ? 0 : radioInput(rb[1]).checked ? 1 : 2, "regulators.list": list.m_List });
    // PCB_CALCULATOR_FRAME::canCloseWindow -> WriteDataFile: the changed list goes out as the data file
    if (changed) {
      if (dataFile) download(dataFile, writeRegulatorFile(list, new Date().toISOString().replace(/\.\d+Z$/, ""), "pcb_calculator"), "text/plain;charset=utf-8");
      changed = false;
    }
  });
}

// ============================================================================================ PANEL_R_CALCULATOR
function resistorPage(pg: HTMLElement): void {
  const req = field("calc-r-required", "", undefined, "100px"), ex1 = field("calc-r-ex1", "", undefined, "100px"), ex2 = field("calc-r-ex2", "", undefined, "100px");
  let series = 2;
  const radios = ["E1", "E3", "E6", "E12", "E24"].map((l, i) => radio("calc-r-series", `calc-r-${l.toLowerCase()}`, l, i === 2, () => { series = i; }));
  const sol = [0, 1, 2].map((i) => roText(`calc-r-sol${i + 2}`, "260px")), err = [0, 1, 2].map((i) => roText(`calc-r-err${i + 2}`, "70px"));
  const calc = (): void => {
    const r = resistorCalculate(series, req.value, ex1.value, ex2.value);
    if ("error" in r) { messageBox("Message", r.error); return; }
    r.rows.forEach(([s, e], i) => { sol[i].value = s; err[i].value = e; });
  };
  const top = h("div", { style: "display:flex;gap:16px;flex-wrap:wrap;align-items:flex-start" }); pg.append(top);
  const I = KD().staticBox(top, "Inputs");
  I.append(rows([lbl("Required resistance:"), req, unitText("kΩ")], [lbl("Exclude value 1:"), ex1, unitText("kΩ")], [lbl("Exclude value 2:"), ex2, unitText("kΩ")]));
  top.append(h("div", { style: "display:flex;flex-direction:column;gap:4px" }, ...radios));
  const S = KD().staticBox(pg, "Solutions");
  S.append(h("div", { style: "display:grid;grid-template-columns:max-content 260px max-content 70px max-content;gap:6px 8px;align-items:center" },
    ...["Simple solution:", "3R solution:", "4R solution:"].flatMap((l, i) => [lbl(l), sol[i], lbl("Approximation:"), err[i], unitText("%")])),
    h("div", { style: "margin-top:8px" }, button("Calculate", calc, { id: "calc-r-calc", primary: true })));
  KD().staticBox(pg, "Help").append(helpPane("r_calculator_help"));
}

// ============================================================================================ PANEL_ELECTRICAL_SPACING
function spacingPage(pg: HTMLElement): void {
  KD().notebook(pg, [{ label: "IPC 2221", build: ipc2221Page }, { label: "IEC 60664", build: iec60664Page }]);
}
function ipc2221Page(pg: HTMLElement): void {
  const unit = select(LEN_UNITS.map(([l], i) => [String(i), l] as [string, string]), String(cfgGet("electrical.spacing_units", 0)), () => update(), { id: "calc-ipc-unit", style: "width:90px" });
  const volt = field("calc-ipc-voltage", cfgGet("electrical.spacing_voltage", "500"), undefined, "80px");
  const t = h("table", { id: "calc-ipc-table", style: "border-collapse:collapse;font-variant-numeric:tabular-nums" });
  /** ElectricalSpacingUpdateData */
  function update(): void {
    const r = ipc2221Table(volt.value, LEN_UNITS[+unit.value][1]); volt.value = r.voltage;
    t.replaceChildren(h("tr", null, h("th"), ...IPC2221_COLS.map((c) => h("th", { style: "padding:2px 10px;border-bottom:1px solid var(--line)" }, c))),
      ...r.cells.map((row, i) => h("tr", null, h("th", { style: "padding:2px 10px;text-align:left;font-weight:500;white-space:pre" }, IPC2221_ROWS[i]), ...row.map((c) => h("td", { style: "padding:2px 10px;text-align:right" }, c)))));
  }
  pg.append(h("div", { class: "kd-row", style: "gap:8px;margin-bottom:8px;flex-wrap:wrap" }, lbl("Unit:"), unit, lbl("Voltage > 500 V:"), volt, unitText("V"), button("Update Values", update, { id: "calc-ipc-update" })), t,
    h("p", { class: "kd-note", style: "margin:8px 0 0" }, "Note: Values are minimal values (from IPC 2221)"),
    h("p", { style: "margin:4px 0 0;white-space:pre-wrap" }, "*  B1 - Internal Conductors\n*  B2 - External Conductors, uncoated, sea level to 3050 m \n*  B3 - External Conductors, uncoated, over 3050 m or a vacuum\n*  B4 - External Conductors, with permanent polymer coating (any elevation)\n*  B5 - External Conductors, with conformal (any elevation or in a vacuum)\n*  A6 - External Component lead termination, with conformal coating (any elevation or in a vacuum)\n*  A7 - External Component lead/termination, uncoated, sea level to 3050 m \n*  A8 - External Component lead/termination, uncoated, over 3050m or in a vacuum"));
  update();
  onSave(() => { Object.assign(cfg(), { "electrical.spacing_units": +unit.value, "electrical.spacing_voltage": volt.value }); });
}
function iec60664Page(pg: HTMLElement): void {
  const g = (v: number): string => fmtGP(v);
  const rated = field("calc-iec-rated", g(cfgGet("electrical.iec60664_ratedVoltage", 230)), () => impulse(), "90px");
  const ovc = select([["0", "OVC I"], ["1", "OVC II"], ["2", "OVC III"], ["3", "OVC IV"]], String(cfgGet("electrical.iec60664_OVC", 0)), () => impulse(), { id: "calc-iec-ovc" });
  ovc.title = "OVC I: Equipment with no direct connection to mains supply\n\nOVC II: Energy-consuming equipment to be supplied from the fixed installation. (eg: appliances, portable tools, household loads). OVCIII applies if there are reliability and availability requirements\n\nOVC III :  Equipment in fixed installations with reliability and availability requirements. (eg: electrical switches, equipment for industrial use)\n\nOVC IV: Equipment at the origin of the installation (eg: electricity meters, primary overcurrent protection devices)";
  const imp = roText("calc-iec-impulse", "90px");
  imp.title = "Given the rated voltage and the overvoltage category, a device should withstand this value without a breakdown of insulation. This impulse voltage is a standard 1.2/50µs wave";
  const rms = field("calc-iec-rms", g(cfgGet("electrical.iec60664_RMSvoltage", 230)), () => cc(), "90px");
  const trans = field("calc-iec-transient", g(cfgGet("electrical.iec60664_transientOV", 1)), () => cc(), "90px");
  const peak = field("calc-iec-peak", g(cfgGet("electrical.iec60664_peakOV", 0.5)), () => cc(), "90px");
  const insul = select([["0", "Functional"], ["1", "Basic"], ["2", "Reinforced"]], String(cfgGet("electrical.iec60664_insulationType", 0)), () => cc(), { id: "calc-iec-insulation" });
  const pd = select([["0", "PD1"], ["1", "PD2"], ["2", "PD3"], ["3", "PD4"]], String(cfgGet("electrical.iec60664_pollutionDegree", 0)), () => cc(), { id: "calc-iec-pd" });
  const mg = select([["0", "I"], ["1", "II"], ["2", "IIIa"], ["3", "IIIb"]], String(cfgGet("electrical.iec60664_materialGroup", 0)), () => cc(), { id: "calc-iec-mg" });
  const pcb = checkbox("", cfgGet<number>("electrical.iec60664_pcbMaterial", 1) !== 0, () => cc(), { id: "calc-iec-pcb", title: "Printed wiring material can benefit of a creepage distance reduction for RMS voltages lower than 1000V" });
  const alt = field("calc-iec-altitude", g(cfgGet("electrical.iec60664_altitude", 2000)), () => cc(), "90px");
  const clearance = roText("calc-iec-clearance", "90px"), creepage = roText("calc-iec-creepage", "90px"), groove = roText("calc-iec-groove", "90px");
  groove.title = "A groove which width is smaller has no effect on the path considered for creepage";
  /** CalculateTransientImpulse */
  function impulse(): void {
    const v = wxToDouble(rated.value); if (v === null) return;
    const cal = new IEC60664(); cal.SetOvervoltageCategory((+ovc.value + 1) as OV_CATEGORY); cal.SetRatedVoltage(v);
    const r = cal.GetRatedImpulseWithstandVoltage();
    imp.value = r >= 0 ? g(r / 1000) : "Error";
  }
  /** CalculateClearanceCreepage */
  function cc(): void {
    const a = wxToDouble(alt.value), tv = wxToDouble(trans.value), pv = wxToDouble(peak.value), rv = wxToDouble(rms.value);
    if (a === null || tv === null || pv === null || rv === null) { groove.value = creepage.value = clearance.value = "Error"; return; }
    const P = (+pd.value + 1) as POLLUTION_DEGREE, cal = new IEC60664();
    cal.SetPollutionDegree(P); cal.SetMaterialGroup((+mg.value + 1) as MATERIAL_GROUP); cal.SetInsulationType((+insul.value + 1) as INSULATION_TYPE);
    cal.SetAltitude(a); cal.SetTransientVoltage(tv); cal.SetPeakVoltage(pv); cal.SetRMSVoltage(rv); cal.SetPCBMaterial(radioInput(pcb).checked); cal.Compute();
    const gr = cal.GetMinGrooveWidthResult(), cr = cal.GetCreepageDistance(), cl = cal.GetClearanceDistance();
    groove.value = gr >= 0 && P < POLLUTION_DEGREE.PD4 ? g(gr) : P === POLLUTION_DEGREE.PD4 ? "N/A" : "Error";
    creepage.value = cr >= 0 && P < POLLUTION_DEGREE.PD4 ? g(cr) : P === POLLUTION_DEGREE.PD4 ? "N/A" : "Error";
    clearance.value = cl >= 0 ? g(cl) : "Error";
  }
  const [cols, L, R] = cols2(); pg.append(h("p", { style: "margin:0 0 8px;font-weight:600" }, "Insulation for equipment within low-voltage supply systems"), cols);
  KD().staticBox(L, "Determine the transient impulse voltage to withstand").append(rows([lbl("Rated Voltage (RMS or DC):", "Voltage of the mains supply"), rated, unitText("V")], [lbl("Overvoltage category:", ovc.title), ovc, h("span")], [lbl("Impulse voltage:", imp.title), imp, unitText("kV")]));
  KD().staticBox(L, "Compute the clearance and creepage distances").append(rows(
    [lbl("RMS Voltage:", "Expected RMS voltage."), rms, unitText("V")],
    [lbl("Transient overvoltage:", "Transient overvoltages due to:\n\n- Atmospheric disturbances transmitted by the mains supply (eg: a lightning strike)\n- Switching loads in the main supplys\n- External circuits\n- Internal generation\n\nEvents that last for a few milliseconds or less."), trans, unitText("kV")],
    [lbl("Recurring peak voltage:", "- Steady-state voltage value\n- Temporary overvoltage\n- Recurring peak voltage\n\nEvents of relatively long duration."), peak, unitText("kV")],
    [lbl("Type of insulation:", "Functional: insulation is necessary only for the functioning of the equipment\n\nBasic: Insulation of hazardous-live parts.\n\nReinforced: Single insulation that provides a degree of protection equivalent to a double insulation. ( which is two separate basic insulations, in case one of them fails  )."), insul, h("span")],
    [lbl("Pollution Degree:", "PD1: No pollution or only dry, non-conductive pollution occurs\n\nPD2: Only non-conductive pollution occurs . Condensation may occur.\n\nPD3: Conductive pollution occurs, or non-conductive pollution occurs which becomes conductive due to expected condensation.\n\nPD4: Continuous conductivity occurs due to conductive dust, rain, ..."), pd, h("span")],
    [lbl("Material group:", "Materials with a high comparative tracking index (CTI) are better at providing isolation.\n\nMaterial group I: 600 <= CTI\nMaterial group II: 400 <= CTI < 600\nMaterial group IIIa: 175 <= CTI < 400\nMaterial group IIIb: 100 <= CTI < 175"), mg, h("span")],
    [lbl("PCB material:", "Printed wiring material can benefit of a creepage distance reduction for RMS voltages lower than 1000V"), pcb, h("span")],
    [lbl("Max altitude:", "Coating and potting allows for clearance and creepage distances reduction. Not supported by the calculator.\n\nA coating that could easily delaminate in the lifespan of the product (such as a soldermask) should not be considered for a reduction."), alt, unitText("m")],
    [lbl("Clearance:"), clearance, unitText("mm")], [lbl("Creepage:"), creepage, unitText("mm")], [lbl("Min groove width:", groove.title), groove, unitText("mm")]));
  R.append(bitmap("creepage_clearance", 300), h("p", { style: "margin:4px 0;white-space:pre-line" }, "solid: clearance\ndashed: creepage"));
  KD().staticBox(R, "Help").append(helpPane("iec60664_help"));
  impulse(); cc();
  onSave(() => {
    const n = (s: string, d: number): number => { const v = wxToDouble(s); return v === null ? d : v; };
    Object.assign(cfg(), { "electrical.iec60664_ratedVoltage": n(rated.value, 230), "electrical.iec60664_OVC": +ovc.value, "electrical.iec60664_RMSvoltage": n(rms.value, 230), "electrical.iec60664_transientOV": n(trans.value, 1),
      "electrical.iec60664_peakOV": n(peak.value, 0.5), "electrical.iec60664_insulationType": +insul.value, "electrical.iec60664_pollutionDegree": +pd.value, "electrical.iec60664_materialGroup": +mg.value,
      "electrical.iec60664_pcbMaterial": radioInput(pcb).checked ? 1 : 0, "electrical.iec60664_altitude": n(alt.value, 2000) });
  });
}

// ============================================================================================ PANEL_TRACK_WIDTH
// the field typed in drives the others (current -> both widths, a width -> current -> the other width); the driving
// value's label and field are bold
function trackWidthPage(pg: HTMLElement): void {
  let driver: "current" | "ext" | "int" = "current";
  const tw = (k: string, d: string): string => cfgGet("track_width." + k, d), twu = (k: string, d: number): number => cfgGet("track_width." + k, d);
  const calc = (): void => {
    const dT = Math.abs(num(dTin.value)), len = Math.abs(lenF.value()), rho = Math.abs(num(rhoIn.value));
    const eth = Math.abs(extTh.value()), ith = Math.abs(intTh.value());
    let I = Math.abs(num(cur.value)), ew: number, iw: number;
    if (driver === "ext") { ew = Math.abs(extW.value()); I = trackCurrentFromWidth(ew, eth, dT, false); iw = trackWidthFromCurrent(I, ith, dT, true); cur.value = fmtG(I); intW.set(iw); }
    else if (driver === "int") { iw = Math.abs(intW.value()); I = trackCurrentFromWidth(iw, ith, dT, true); ew = trackWidthFromCurrent(I, eth, dT, false); cur.value = fmtG(I); extW.set(ew); }
    else { ew = trackWidthFromCurrent(I, eth, dT, false); iw = trackWidthFromCurrent(I, ith, dT, true); extW.set(ew); intW.set(iw); }
    for (const [pre, w, th, f] of [["ext", ew, eth, extW], ["int", iw, ith, intW]] as const) {
      const r = trackElectrical(I, w, th, len, rho), s = f.scale();
      outs[pre].area.textContent = fmtG(r.area / (s * s)); outs[pre].areaU.textContent = (LEN_UNITS[+f.unit.value]?.[0] || "mm") + "²";
      outs[pre].res.textContent = fmtG(r.resistance); outs[pre].v.textContent = fmtG(r.vdrop); outs[pre].p.textContent = fmtG(r.loss);
    }
    for (const [k, el, l] of [["current", cur, curL], ["ext", extW.input, extWL], ["int", intW.input, intWL]] as const) { el.style.fontWeight = l.style.fontWeight = driver === k ? "700" : ""; }
  };
  const cur = field("calc-tw-current", tw("current", "1.0"), () => { driver = "current"; calc(); });
  const dTin = field("calc-tw-dt", tw("delta_tc", "10.0"), () => calc());
  const lenF = unitField("calc-tw-len", tw("track_len", "20"), LEN_UNITS, twu("track_len_units", 0), calc);
  const rhoIn = field("calc-tw-rho", tw("resistivity", "1.72e-8"), () => calc());
  const extW = unitField("calc-tw-extw", tw("ext_track_width", "0.2"), LEN_UNITS, twu("ext_track_width_units", 0), () => { driver = "ext"; calc(); });
  const extTh = unitField("calc-tw-extth", tw("ext_track_thickness", "35"), THICKNESS_UNITS, twu("ext_track_thickness_units", 1), calc);
  const intW = unitField("calc-tw-intw", tw("int_track_width", "0.2"), LEN_UNITS, twu("int_track_width_units", 0), () => { driver = "int"; calc(); });
  const intTh = unitField("calc-tw-intth", tw("int_track_thickness", "35"), THICKNESS_UNITS, twu("int_track_thickness_units", 1), calc);
  const curL = lbl("Current (I):"), extWL = lbl("Track width (W):"), intWL = lbl("Track width (W):");
  const mk = (pre: string) => ({ area: out(`calc-tw-${pre}-area`), areaU: unitText("mm²"), res: out(`calc-tw-${pre}-res`), v: out(`calc-tw-${pre}-v`), p: out(`calc-tw-${pre}-p`) });
  const outs = { ext: mk("ext"), int: mk("int") };
  const [cols, Lc, Rc] = cols2(); pg.append(cols);
  KD().staticBox(Lc, "Parameters").append(rows([curL, cur, unitText("A")], [lbl("Temperature rise (ΔT):"), dTin, unitText("°C")], [lbl("Conductor length:"), lenF.input, lenF.unit], [lbl("Copper resistivity:"), rhoIn, unitText("Ω⋅m")]));
  const side = (host: HTMLElement, title: string, pre: "ext" | "int", w: typeof extW, th: typeof extTh, wl: HTMLElement): void => {
    const o = outs[pre], B = KD().staticBox(host, title);
    B.append(rows([wl, w.input, w.unit], [lbl("Track thickness (H):"), th.input, th.unit], [lbl("Cross-section area:"), o.area, o.areaU],
      [lbl("Resistance:"), o.res, unitText("Ω")], [lbl("Voltage drop:"), o.v, unitText("V")], [lbl("Power loss:"), o.p, unitText("W")]));
  };
  side(Lc, "External Layer Tracks", "ext", extW, extTh, extWL); side(Lc, "Internal Layer Tracks", "int", intW, intTh, intWL);
  Lc.append(resetButton(() => { driver = "current"; cur.value = "1.0"; dTin.value = "10.0"; lenF.reset("20", 0); rhoIn.value = "1.72e-8"; extW.reset("0.2", 0); extTh.reset("35", 1); intW.reset("0.2", 0); intTh.reset("35", 1); calc(); }));
  Rc.append(helpPane("tracks_width_versus_current_formula", "calc-tw-help"));
  calc();
  onSave(() => {
    Object.assign(cfg(), { "track_width.current": cur.value, "track_width.delta_tc": dTin.value, "track_width.track_len": lenF.input.value, "track_width.track_len_units": +lenF.unit.value, "track_width.resistivity": rhoIn.value,
      "track_width.ext_track_width": extW.input.value, "track_width.ext_track_width_units": +extW.unit.value, "track_width.ext_track_thickness": extTh.input.value, "track_width.ext_track_thickness_units": +extTh.unit.value,
      "track_width.int_track_width": intW.input.value, "track_width.int_track_width_units": +intW.unit.value, "track_width.int_track_thickness": intTh.input.value, "track_width.int_track_thickness_units": +intTh.unit.value });
  });
}

// ============================================================================================ PANEL_VIA_SIZE
function viaSizePage(pg: HTMLElement): void {
  const vs = (k: string, d: string): string => cfgGet("via_size." + k, d), vu = (k: string): number => cfgGet("via_size." + k + "_units", 0);
  const f = {
    hole: unitField("calc-via-hole", vs("hole_diameter", "0.4"), LEN_UNITS, vu("hole_diameter"), () => calc()), plating: unitField("calc-via-plating", vs("thickness", "0.035"), LEN_UNITS, vu("thickness"), () => calc()),
    length: unitField("calc-via-length", vs("length", "1.6"), LEN_UNITS, vu("length"), () => calc()), pad: unitField("calc-via-pad", vs("pad_diameter", "0.6"), LEN_UNITS, vu("pad_diameter"), () => calc()),
    clearance: unitField("calc-via-clearance", vs("clearance_diameter", "1.0"), LEN_UNITS, vu("clearance_diameter"), () => calc()),
  };
  // m_choiceImpedance is a UNIT_SELECTOR_RESISTOR
  const Z0 = unitField("calc-via-z0", vs("characteristic_impedance", "50"), RESISTOR_UNITS, vu("characteristic_impedance"), () => calc());
  const I = field("calc-via-current", vs("applied_current", "1"), () => calc()), rho = field("calc-via-rho", vs("plating_resistivity", "1.72e-8"), () => calc());
  const er = field("calc-via-er", vs("permittivity", "4.5"), () => calc()), dT = field("calc-via-dt", vs("temp_rise", "10"), () => calc()), rise = field("calc-via-rise", vs("pulse_rise_time", "1"), () => calc());
  const o = { res: out("calc-via-res"), v: out("calc-via-v"), p: out("calc-via-p"), th: out("calc-via-th"), amp: out("calc-via-amp"), cap: out("calc-via-cap"), deg: out("calc-via-deg"), ind: out("calc-via-ind"), x: out("calc-via-x") };
  const warn = h("p", { id: "calc-via-warn", style: "color:var(--err);white-space:pre-line;margin:6px 0", hidden: true }, "Warning:\nVia pad diameter >= Clearance hole diameter.\nSome parameters cannot be calculated for a via inside a copper zone.");
  function calc(): void {
    const r = viaSize({ hole: Math.abs(f.hole.value()), plating: Math.abs(f.plating.value()), length: Math.abs(f.length.value()), pad: Math.abs(f.pad.value()), clearance: Math.abs(f.clearance.value()),
      z0: Math.abs(Z0.value()), current: Math.abs(num(I.value)), rho: Math.abs(num(rho.value)), er: Math.abs(num(er.value)), deltaT: Math.abs(num(dT.value)), riseTime: Math.abs(num(rise.value)) });
    warn.hidden = !r.padTooBig;
    o.res.textContent = fmtG(r.resistance); o.v.textContent = fmtG(r.vdrop); o.p.textContent = fmtG(r.loss); o.th.textContent = fmtG(r.thermalResistance); o.amp.textContent = fmtG(r.ampacity);
    // VSDisplayValues shows the capacitance and rise time degradation whether or not the warning is up
    o.cap.textContent = fmtG(r.capacitance); o.deg.textContent = fmtG(r.riseTimeDegradation); o.ind.textContent = fmtG(r.inductance); o.x.textContent = fmtG(r.reactance);
  }
  const [cols, L, R] = cols2(); pg.append(cols);
  KD().staticBox(L, "Parameters").append(rows(
    [lbl("Finished hole diameter (D):"), f.hole.input, f.hole.unit], [lbl("Plating thickness (T):"), f.plating.input, f.plating.unit],
    [lbl("Via length:", "Via length is the board thickness for through hole vias"), f.length.input, f.length.unit],
    [lbl("Via pad diameter:", "Diameter of pad surrounding via (annular ring)"), f.pad.input, f.pad.unit],
    [lbl("Clearance hole diameter:", "Diameter of clearance hole in ground plane(s)"), f.clearance.input, f.clearance.unit],
    [lbl("Z0:", "Characteristic impedance of conductor"), Z0.input, Z0.unit], [lbl("Applied current:"), I, unitText("A")],
    [lbl("Plating resistivity:", "Specific resistance in ohms * meters"), pickField(rho, "Electrical Resistivity in Ohm*m", RESISTIVITIES, "calc-via-rho-pick", () => calc()), unitText("Ω⋅m")],
    [lbl("Substrate relative permittivity:", "Relative dielectric constant (epsilon r)"), pickField(er, "Relative Dielectric Constants", DIELECTRIC_CONSTANTS, "calc-via-er-pick", () => calc()), h("span")],
    [lbl("Temperature rise:", "Maximum acceptable rise in temperature"), dT, unitText("°C")], [lbl("Pulse rise time:", "Pulse rise time to calculate reactance"), rise, h("span", { class: "ro", title: "nanoseconds" }, "ns")]), warn);
  KD().staticBox(R, "Results").append(rows(
    [lbl("Resistance:"), o.res, unitText("Ω")], [lbl("Voltage drop:"), o.v, unitText("V")], [lbl("Power loss:"), o.p, unitText("W")],
    [lbl("Thermal resistance:", "Using thermal conductivity value 401 Watts/(meter-Kelvin)"), o.th, unitText("°C/W")], [lbl("Estimated ampacity:", "Based on temperature rise"), o.amp, unitText("A")],
    [lbl("Capacitance:"), o.cap, h("span", { class: "ro", title: "pico-Farad" }, "pF")],
    [lbl("Rise time degradation:", "Rise time degradation for given Z0 and calculated capacitance"), o.deg, h("span", { class: "ro", title: "picoseconds" }, "ps")],
    [lbl("Inductance:"), o.ind, h("span", { class: "ro", title: "nano-Henry" }, "nH")],
    [lbl("Reactance:", "Inductive reactance for given rise time and calculated inductance"), o.x, unitText("Ω")]));
  R.append(h("div", { title: "Top view of via" }, bitmap("viacalc", 200)));
  R.append(resetButton(() => { f.hole.reset("0.4", 0); f.plating.reset("0.035", 0); f.length.reset("1.6", 0); f.pad.reset("0.6", 0); f.clearance.reset("1.0", 0);
    Z0.reset("50", 0); I.value = "1"; rho.value = "1.72e-8"; er.value = "4.5"; dT.value = "10"; rise.value = "1"; calc(); }));
  calc();
  onSave(() => {
    const c = cfg();
    for (const [k, u] of [["hole_diameter", f.hole], ["thickness", f.plating], ["length", f.length], ["pad_diameter", f.pad], ["clearance_diameter", f.clearance], ["characteristic_impedance", Z0]] as const) { c["via_size." + k] = u.input.value; c["via_size." + k + "_units"] = +u.unit.value; }
    Object.assign(c, { "via_size.applied_current": I.value, "via_size.plating_resistivity": rho.value, "via_size.permittivity": er.value, "via_size.temp_rise": dT.value, "via_size.pulse_rise_time": rise.value });
  });
}

// ============================================================================================ PANEL_FUSING_CURRENT
// a radio picks the value to compute (the width, the first radio, at start), Calculate computes it ("Error" when the
// inputs are not valid)
function fusingPage(pg: HTMLElement): void {
  let solve: FuseSolve = "width";
  const amb = field("calc-fuse-ambient", "25"), melt = field("calc-fuse-melting", "1084"); melt.readOnly = true;
  const W = unitField("calc-fuse-width", fmtF(0.1), LEN_UNITS, 0, () => {}), T = unitField("calc-fuse-thickness", fmtF(0.035), THICKNESS_UNITS, 0, () => {});
  const I = field("calc-fuse-current", fmtF(10)), time = field("calc-fuse-time", fmtF(0.01));
  const note = h("p", { id: "calc-fuse-note", class: "kd-note", style: "margin:6px 0" });
  const rad = (k: FuseSolve): HTMLInputElement => { const r = h("input", { type: "radio", name: "calc-fuse-solve", id: `calc-fuse-solve-${k}`, title: "Calculate this value" }) as HTMLInputElement; r.checked = k === solve; r.addEventListener("change", () => { if (r.checked) solve = k; }); return r; };
  const grid = h("div", { style: "display:grid;grid-template-columns:max-content minmax(90px,140px) max-content max-content;gap:6px 10px;align-items:center" },
    lbl("Ambient temperature:"), amb, unitText("°C"), h("span"), lbl("Melting point:"), melt, unitText("°C"), h("span"),
    lbl("Track width:"), W.input, W.unit, rad("width"), lbl("Track thickness:"), T.input, T.unit, rad("thickness"),
    lbl("Current:"), I, unitText("A"), rad("current"), lbl("Time to fuse:"), time, unitText("s"), rad("time"));
  const go = button("Calculate", () => {
    // wxString::ToDouble: a field that is not wholly a number is not valid
    const d = (s: string): number => { const v = wxToDouble(s); return v === null ? NaN : v; };
    const r = fusingCurrent({ ambient: d(amb.value), melting: d(melt.value), width: d(W.input.value) * W.scale(), thickness: d(T.input.value) * T.scale(), current: d(I.value), time: d(time.value) }, solve);
    const ok = !Number.isNaN(r.value);
    if (solve === "width") W.input.value = ok ? fmtF(r.value / W.scale()) : "Error";
    else if (solve === "thickness") T.input.value = ok ? fmtF(r.value / T.scale()) : "Error";
    else if (solve === "current") I.value = ok ? fmtF(r.value) : "Error"; else time.value = ok ? fmtF(r.value) : "Error";
    note.textContent = r.longTime ? "Current calculation is underestimated due to long fusing time." : "";
  }, { id: "calc-fuse-calc", primary: true });
  go.style.marginTop = "10px";
  const [cols, L, R] = cols2(); pg.append(cols);
  L.append(grid, go, note);
  KD().staticBox(R, "Help").append(helpPane("fusing_current_help"));
}

// ============================================================================================ PANEL_CABLE_SIZE
const LIN_RES_UNITS: [string, number][] = [["Ω/m", 1], ["Ω/km", 1e-3], ["Ω/ft", 3.28084], ["Ω/1000ft", 3.28084e-3]];
const VOLTAGE_UNITS: [string, number][] = [["mV", 1e3], ["V", 1]], POWER_UNITS: [string, number][] = [["mW", 1e3], ["W", 1]];
function cableSizePage(pg: HTMLElement): void {
  const m = new CableSize();
  let updatingUI = false, updating = "";
  const sel = (id: string, units: [string, number][], i: number): HTMLSelectElement => select(units.map(([l], k) => [String(k), l] as [string, string]), String(i), () => printAll(), { id, style: "width:100px" });
  const sc = (s: HTMLSelectElement, u: [string, number][]): number => u[+s.value]?.[1] ?? 1;
  const size = select(CABLE_SIZES.map(([n], i) => [String(i), n] as [string, string]), "0", () => { if (!updatingUI) { const e = CABLE_SIZES[+size.value]; if (e) { m.updateAll(e[1]); printAll(); } } }, { id: "calc-cable-size" });
  const txt = (id: string, key: string, on: (v: number) => void, title?: string): HTMLInputElement => {
    const i = field(id, "", () => { if (updatingUI) return; updating = key; const v = wxToDouble(i.value); if (v !== null) on(v); updating = ""; });
    if (title) i.title = title; return i;
  };
  const fromField = (r: number): void => { m.updateAll(r); size.selectedIndex = -1; printAll(); };
  const diam = txt("calc-cable-diameter", "diameter", (v) => fromField(v / 2 * sc(diamU, LEN_UNITS)));
  const area = txt("calc-cable-area", "area", (v) => fromField(m.radiusFromArea(v)));
  const rhoT = field("calc-cable-rho", cfgGet("cable_size.conductorMaterialResitivity", "") || "1.72e-8", () => { if (updatingUI) return; updating = "rho"; m.resistivityRef = Math.abs(num(rhoT.value)); m.updateAll(m.diameter / 2); printAll(); updating = ""; });
  rhoT.title = "Specific resistance in Ohm*m at 20 deg C";
  const coefT = field("calc-cable-coef", cfgGet("cable_size.conductorThermalCoef", "") || "3.93e-3", () => { if (updatingUI) return; m.thermalCoef = Math.abs(num(coefT.value)); m.updateAll(m.diameter / 2); printAll(); });
  coefT.title = "Thermal coefficient at 20 deg C";
  const linRes = txt("calc-cable-linres", "linres", (v) => fromField(m.radiusFromLinRes(v * sc(linResU, LIN_RES_UNITS))));
  const freq = txt("calc-cable-freq", "freq", (v) => fromField(m.radiusFromFrequency(v * sc(freqU, FREQ_UNITS))));
  const amp = txt("calc-cable-ampacity", "ampacity", (v) => fromField(m.radiusFromAmpacity(v)));
  const temp = txt("calc-cable-temp", "temp", (v) => { m.conductorTemperature = v; m.updateAll(m.diameter / 2); printAll(); }, "Off-Load max conductor temp. Reference: 20 deg C");
  const cur = txt("calc-cable-current", "current", (v) => { m.current = v; m.updateApplication(); printAll(); });
  const len = txt("calc-cable-length", "length", (v) => { m.length = v * sc(lenU, LEN_CABLE_UNITS); m.updateApplication(); printAll(); }, "Length includes the return path");
  const resDc = txt("calc-cable-resdc", "resdc", (v) => fromField(m.radiusFromResistance(v)), "DC Resistance of the conductor");
  const vdrop = txt("calc-cable-vdrop", "vdrop", (v) => fromField(m.radiusFromVDrop(v, sc(vdropU, VOLTAGE_UNITS))));
  const power = txt("calc-cable-power", "power", (v) => fromField(m.radiusFromPower(v, sc(powerU, POWER_UNITS))));
  const diamU = sel("calc-cable-diameter-unit", LEN_UNITS, cfgGet("cable_size.diameterUnit", 0)), linResU = sel("calc-cable-linres-unit", LIN_RES_UNITS, cfgGet("cable_size.linResUnit", 0));
  const freqU = sel("calc-cable-freq-unit", FREQ_UNITS, cfgGet("cable_size.frequencyUnit", 0)), lenU = sel("calc-cable-length-unit", LEN_CABLE_UNITS, cfgGet("cable_size.lengthUnit", 0));
  const vdropU = sel("calc-cable-vdrop-unit", VOLTAGE_UNITS, 0), powerU = sel("calc-cable-power-unit", POWER_UNITS, 0);
  let density = cfgGet("cable_size.currentDensityChoice", 0); if (density < 3 || density > 12) density = 3;
  const slider = h("input", { type: "range", id: "calc-cable-density", min: "3", max: "12", step: "1", style: "width:100%" }) as HTMLInputElement; slider.value = String(density);
  const sliderOut = out("calc-cable-density-value");
  slider.addEventListener("input", () => { m.ampByMm2 = +slider.value; sliderOut.textContent = slider.value; m.updateAll(m.diameter / 2); printAll(); });
  /** printAll: every field but the one being typed in, as wxString << double */
  function printAll(): void {
    updatingUI = true;
    const put = (k: string, el: HTMLInputElement, v: number): void => { if (updating !== k) el.value = fmtGP(v); };
    put("diameter", diam, m.diameter / sc(diamU, LEN_UNITS)); put("area", area, m.area * M2_to_MM2); put("ampacity", amp, m.ampacity);
    put("freq", freq, m.maxFrequency / sc(freqU, FREQ_UNITS)); put("linres", linRes, m.linearResistance / sc(linResU, LIN_RES_UNITS)); put("length", len, m.length / sc(lenU, LEN_CABLE_UNITS));
    if (updating !== "rho") { rhoT.value = fmtGP(m.resistivityRef); rhoT.title = `Resistivity for ${fmtGP(m.conductorTemperature)} deg C is${fmtGP(m.resistivity)} Ohm*m`; }
    put("current", cur, m.current); put("resdc", resDc, m.resistanceDc); put("vdrop", vdrop, m.voltageDrop * sc(vdropU, VOLTAGE_UNITS)); put("power", power, m.dissipatedPower * sc(powerU, POWER_UNITS));
    updatingUI = false;
  }
  const [cols, L, R] = cols2(); pg.append(cols);
  KD().staticBox(L, "Wire properties").append(rows(
    [lbl("Standard Size:"), size, h("span")], [lbl("Diameter:"), diam, diamU], [lbl("Area:"), area, unitText("mm²")],
    [lbl("Conductor resistivity:", rhoT.title), pickField(rhoT, "Electrical Resistivity in Ohm*m at 20 deg C", CABLE_CONDUCTORS, "calc-cable-rho-pick", () => rhoT.dispatchEvent(new Event("input"))), unitText("Ω⋅m")],
    [lbl("Temperature Coefficient:", coefT.title), pickField(coefT, "Temperature coefficient", CABLE_TEMP_COEFS, "calc-cable-coef-pick", () => coefT.dispatchEvent(new Event("input"))), h("span")],
    [lbl("Linear resistance:"), linRes, linResU], [lbl("Frequency for 100% skin depth:"), freq, freqU], [lbl("Ampacity:"), amp, unitText("A")],
    [lbl("Current density"), slider, h("span", { class: "kd-row", style: "gap:4px" }, sliderOut, unitText("A/mm²"))]));
  sliderOut.textContent = slider.value;
  KD().staticBox(R, "Application").append(rows(
    [lbl("Cable temperature:", temp.title), temp, unitText("°C")], [lbl("Current:"), cur, unitText("A")], [lbl("Length:", len.title), len, lenU],
    [lbl("Resistance DC:", resDc.title), resDc, unitText("Ω")], [lbl("Voltage drop:"), vdrop, vdropU], [lbl("Dissipated power:"), power, powerU]));
  // LoadSettings: the resistivity, temperature and coefficient texts, the density choice, then updateAll
  temp.value = cfgGet("cable_size.conductorTemperature", "") || "20";
  m.resistivityRef = Math.abs(num(rhoT.value)); m.conductorTemperature = wxToDouble(temp.value) ?? 20; m.thermalCoef = Math.abs(num(coefT.value)); m.ampByMm2 = density;
  m.updateAll(m.diameter / 2); printAll();
  onSave(() => {
    Object.assign(cfg(), { "cable_size.diameterUnit": +diamU.value, "cable_size.linResUnit": +linResU.value, "cable_size.frequencyUnit": +freqU.value, "cable_size.lengthUnit": +lenU.value,
      "cable_size.conductorMaterialResitivity": fmtGP(m.resistivityRef), "cable_size.conductorTemperature": temp.value, "cable_size.conductorThermalCoef": coefT.value, "cable_size.currentDensityChoice": +slider.value });
  });
}

// ============================================================================================ PANEL_WAVELENGTH
// any one of frequency, period or the wavelengths sets the others; every value has its unit selector
// (UNIT_SELECTOR_FREQUENCY, _TIME, _LEN_CABLE, _SPEED) and a unit change shows the same quantity in the new unit
function wavelengthPage(pg: HTMLElement): void {
  let f = cfgGet("wavelength.frequency", 1e9), epsR = cfgGet("wavelength.permittivity", 4.5), muR = cfgGet("wavelength.permeability", 1);
  const units = (): void => show("");
  const pos = (s: string): number | null => { const v = wxToDouble(s); return v !== null && v > 0 ? v : null; };
  const F = unitField("calc-wl-freq", "", FREQ_UNITS, cfgGet("wavelength.frequencyUnit", 0), () => { const v = pos(F.input.value); if (v !== null) { f = v * F.scale(); show("freq"); } }, units);
  const per = unitField("calc-wl-period", "", TIME_UNITS, cfgGet("wavelength.periodUnit", 0), () => { const v = pos(per.input.value); if (v !== null) { f = 1 / (v * per.scale()); show("period"); } }, units);
  const vac = unitField("calc-wl-vacuum", "", LEN_CABLE_UNITS, cfgGet("wavelength.wavelengthVacuumUnit", 0), () => { const v = pos(vac.input.value); if (v !== null) { f = 299792458 / (v * vac.scale()); show("vacuum"); } }, units);
  const med = unitField("calc-wl-medium", "", LEN_CABLE_UNITS, cfgGet("wavelength.wavelengthMediumUnit", 0), () => { const v = pos(med.input.value); if (v !== null) { f = 299792458 / (v * med.scale()) / Math.sqrt(epsR * muR); show("medium"); } }, units);
  // m_speedCtrl has no text handler: typing there changes nothing
  const speed = unitField("calc-wl-speed", "", SPEED_UNITS, cfgGet("wavelength.speedUnit", 0), () => undefined, units);
  const er = field("calc-wl-er", fmtGP(epsR), () => { const x = wxToDouble(er.value); if (x !== null && x >= 1) { epsR = x; show(""); } });
  const mur = field("calc-wl-mur", fmtGP(muR), () => { const x = wxToDouble(mur.value); if (x !== null && x >= 1) { muR = x; show(""); } });
  let updatingUI = false;
  function show(from: string): void {
    if (updatingUI) return;
    updatingUI = true;
    const r = wavelength(f, epsR, muR), g = (u: typeof F, si: number): void => { u.input.value = fmtGP(si / u.scale()); };
    if (from !== "freq") g(F, f); if (from !== "period") g(per, r.period);
    if (from !== "vacuum") g(vac, r.vacuum); if (from !== "medium") g(med, r.medium);
    if (from !== "speed") g(speed, r.speed);
    updatingUI = false;
  }
  for (const u of [F, per, vac, med]) u.input.addEventListener("input", (e) => { if (updatingUI) e.stopImmediatePropagation(); }, { capture: true });
  pg.append(rows([lbl("Frequency:"), F.input, F.unit], [lbl("Period:"), per.input, per.unit], [lbl("Wavelength in vacuum:"), vac.input, vac.unit], [lbl("Wavelength in medium:"), med.input, med.unit],
    [lbl("Speed in medium:"), speed.input, speed.unit],
    [lbl("er:", "relative permittivity (dielectric constant)"), pickField(er, "Relative Dielectric Constants", DIELECTRIC_CONSTANTS, "calc-wl-er-pick", () => er.dispatchEvent(new Event("input"))), h("span")],
    [lbl("mur:", "relative permeability"), mur, h("span")]));
  show("");
  onSave(() => {
    Object.assign(cfg(), { "wavelength.frequency": f, "wavelength.permittivity": epsR, "wavelength.permeability": muR, "wavelength.frequencyUnit": +F.unit.value, "wavelength.periodUnit": +per.unit.value,
      "wavelength.wavelengthVacuumUnit": +vac.unit.value, "wavelength.wavelengthMediumUnit": +med.unit.value, "wavelength.speedUnit": +speed.unit.value });
  });
}

// ============================================================================================ PANEL_RF_ATTENUATORS
function attenuatorPage(pg: HTMLElement): void {
  const atts = [0, 1, 2, 3].map((t) => new ATTENUATOR(t));
  for (const a of atts) { a.m_Attenuation = cfgGet(`attenuators.${a.m_Name}.attenuation`, a.m_Attenuation); a.m_Zin = cfgGet(`attenuators.${a.m_Name}.zin`, a.m_Zin); a.m_Zout = cfgGet(`attenuators.${a.m_Name}.zout`, a.m_Zout); }
  let cur = atts[0];
  const att = field("calc-att-a", ""), zin = field("calc-att-zin", ""), zout = field("calc-att-zout", "");
  const r = [roText("calc-att-r1"), roText("calc-att-r2"), roText("calc-att-r3")], r3l = lbl("R3:"), r3u = unitText("Ω");
  const msgs = h("div", { id: "calc-att-msg", style: "min-height:48px" }), formula = h("div", { id: "calc-att-formula", class: "calc-help", style: "max-height:300px;overflow:auto" });
  const bmpHost = h("div", { id: "calc-att-bitmap" });
  const choice = h("div", { style: "display:flex;flex-direction:column;gap:4px" }, ...ATTENUATOR_NAMES.map((n, i) => radio("calc-att-type", `calc-att-type-${i}`, n, i === 0, () => setAttenuator(i))));
  /** TransfAttenuatorDataToPanel */
  function toPanel(): void {
    bmpHost.replaceChildren(bitmap(cur.m_SchBitmapName, 260));
    att.value = fmtGP(cur.m_Attenuation); att.disabled = !cur.m_Attenuation_Enable;
    zin.disabled = !cur.m_Zin_Enable; zin.value = cur.m_Zin_Enable ? fmtGP(cur.m_Zin) : "";
    zout.value = fmtGP(cur.m_Zout);
    formula.innerHTML = (CALC_HELP_HTML[cur.m_FormulaName] || "");
  }
  /** SetAttenuator */
  function setAttenuator(i: number): void {
    if (i >= atts.length) i = atts.length - 1;
    cur = atts[i]; toPanel(); msgs.innerHTML = ""; for (const e of r) e.value = "";
    const enable = i !== 2; r[2].disabled = !enable; r3l.style.opacity = r3u.style.opacity = enable ? "" : "0.5";
    radioInput(choice.children[i] as HTMLLabelElement).checked = true;
  }
  function calculate(): void {
    cur.m_Attenuation = num(att.value); cur.m_Zin = num(zin.value); cur.m_Zout = num(zout.value);
    cur.Calculate();
    const res = attenuatorResults(cur);
    msgs.innerHTML = res.message;
    r[0].value = res.r[0]; r[1].value = res.r[1]; if (res.r[2] !== null) r[2].value = res.r[2];
  }
  const [cols, L, R] = cols2(); pg.append(cols);
  const top = h("div", { style: "display:flex;gap:12px;flex-wrap:wrap;align-items:flex-start" }); L.append(top);
  KD().staticBox(top, "Attenuators").append(choice); top.append(bmpHost);
  const P = KD().staticBox(L, "Parameters");
  P.append(rows([lbl("Attenuation (a):"), att, unitText("dB")], [lbl("Zin:"), zin, unitText("Ω")], [lbl("Zout:"), zout, unitText("Ω")]),
    h("div", { style: "margin-top:6px" }, button("Calculate", calculate, { id: "calc-att-calc", icon: "small_down", primary: true })));
  KD().staticBox(L, "Values").append(rows([lbl("R1:"), r[0], unitText("Ω")], [lbl("R2:"), r[1], unitText("Ω")], [r3l, r[2], r3u]));
  KD().staticBox(L, "Messages").append(msgs);
  KD().staticBox(R, "Formula").append(formula);
  setAttenuator(Math.min(3, Math.max(0, cfgGet("attenuators.type", 0))));
  onSave(() => {
    const c = cfg(); c["attenuators.type"] = cur.m_Topology;
    for (const a of atts) { c[`attenuators.${a.m_Name}.attenuation`] = a.m_Attenuation; c[`attenuators.${a.m_Name}.zin`] = a.m_Zin; c[`attenuators.${a.m_Name}.zout`] = a.m_Zout; }
  });
}

// ============================================================================================ PANEL_TRANSLINE
const BG = ["", "rgb(255,255,145)", "rgb(255,161,161)"];
function translinePage(pg: HTMLElement): void {
  const P = new TranslinePanel();
  P.dielectricModel = cfgGet("translines.dielectric_model", 0); P.specFrequency = cfgGet("translines.spec_frequency", "1"); P.specFrequencyUnit = cfgGet("translines.spec_frequency_unit", 0);
  P.soldermaskPresent = cfgGet("translines.soldermask_present", 0) !== 0; P.soldermaskThickness = fmtGP(cfgGet("translines.soldermask_thickness", 20));
  P.soldermaskEpsilonR = fmtGP(cfgGet("translines.soldermask_epsilonr", 3.5)); P.soldermaskTanD = fmtGP(cfgGet("translines.soldermask_tand", 0.025)); P.soldermaskFillsGaps = cfgGet<number>("translines.soldermask_fills_gaps", 1) !== 0;
  // the parameters of each line type (PCB_CALCULATOR_SETTINGS::m_TransLine.param_values / param_units)
  for (const id of P.idents) {
    const vals = cfgGet<Record<string, number>>(`trans_line.${id.name}.values`, {}), units = cfgGet<Record<string, number>>(`trans_line.${id.name}.units`, {});
    for (const p of id.prms) { if (typeof vals[p.key] === "number") p.value = vals[p.key]; if (typeof units[p.key] === "number") p.unitSelection = units[p.key]; }
  }
  P.TranslineTypeSelection(Math.min(TL_TYPE.END - 1, Math.max(0, cfgGet("translines.type", 0))));
  type Row = { slot: () => Slot; label: HTMLElement; input: HTMLInputElement; unit: HTMLSelectElement; extra?: HTMLElement };
  const mkRow = (id: string, get: () => Slot): Row => {
    const input = field(id, "", () => { get().value = input.value; }, "110px"), unit = select([], "", undefined, { id: id + "-unit", style: "width:80px" });
    unit.addEventListener("change", () => { get().unitSel = +unit.value; });
    return { slot: get, label: lbl(""), input, unit };
  };
  const subs = P.substrate.map((_, i) => mkRow(`calc-tl-subs${i + 1}`, () => P.substrate[i]));
  const phys = P.phys.map((_, i) => mkRow(`calc-tl-phys${i + 1}`, () => P.phys[i]));
  const elec = P.elec.map((_, i) => mkRow(`calc-tl-elec${i + 1}`, () => P.elec[i]));
  const freq = mkRow("calc-tl-freq", () => P.freq[0]);
  const pick = (r: Row, title: string, list: [string, string][], id: string): void => { r.extra = pickField(r.input, title, list, id, () => { r.slot().value = r.input.value; }); };
  pick(subs[0], "Relative Dielectric Constants", DIELECTRIC_CONSTANTS, "calc-tl-er-pick"); pick(subs[1], "Dielectric Loss Factor", LOSS_TANGENTS, "calc-tl-tand-pick"); pick(subs[2], "Specific Resistance", RESISTIVITIES, "calc-tl-rho-pick");
  const rhoUnit = unitText("Ω ∙ m");
  const radio1 = h("input", { type: "radio", name: "calc-tl-prm", id: "calc-tl-radio1" }) as HTMLInputElement, radio2 = h("input", { type: "radio", name: "calc-tl-prm", id: "calc-tl-radio2" }) as HTMLInputElement;
  radio1.addEventListener("change", () => { P.radio1 = radio1.checked; P.radio2 = !radio1.checked; }); radio2.addEventListener("change", () => { P.radio2 = radio2.checked; P.radio1 = !radio2.checked; });
  const model = select([["0", "Constant (εr, tan δ)"], ["1", "Djordjevic-Sarkar causal"]], String(P.dielectricModel), (v) => { P.dielectricModel = +v; sync(); }, { id: "calc-tl-model" });
  model.title = "'Constant': εr and tan δ applied at all frequencies.\n'Djordjevic-Sarkar': causal wideband Debye anchored at the spec frequency.";
  const specF = field("calc-tl-specf", P.specFrequency, () => { P.specFrequency = specF.value; }, "80px");
  const specU = select(UNIT_CHOICES.frequency.map(([l], i) => [String(i), l] as [string, string]), String(P.specFrequencyUnit), (v) => { P.specFrequencyUnit = +v; }, { id: "calc-tl-specf-unit", style: "width:80px" });
  const mask = checkbox("Soldermask present", P.soldermaskPresent, (on) => { P.soldermaskPresent = on; sync(); }, { id: "calc-tl-mask" });
  const fills = checkbox("Mask fills gaps", P.soldermaskFillsGaps, (on) => { P.soldermaskFillsGaps = on; }, { id: "calc-tl-mask-fills" });
  const maskT = field("calc-tl-mask-t", P.soldermaskThickness, () => { P.soldermaskThickness = maskT.value; }, "80px");
  const maskEr = field("calc-tl-mask-er", P.soldermaskEpsilonR, () => { P.soldermaskEpsilonR = maskEr.value; }, "80px");
  const maskTd = field("calc-tl-mask-tand", P.soldermaskTanD, () => { P.soldermaskTanD = maskTd.value; }, "80px");
  const maskRows = h("div", { style: "display:grid;grid-template-columns:max-content 80px max-content;gap:6px 10px;align-items:center;margin-top:6px" },
    lbl("Mask thickness:"), maskT, unitText("µm"), lbl("Mask εr:"), maskEr, h("span"), lbl("Mask tan δ:"), maskTd, h("span"));
  const maskBox = h("div", null, h("div", { class: "kd-row", style: "gap:12px" }, mask, fills), maskRows);
  const bmpHost = h("div", { id: "calc-tl-bitmap" }), zoddBmp = h("div", { id: "calc-tl-zodd-bitmap" });
  const resL = P.leftMessages.map((_, i) => h("span", { id: `calc-tl-resl${i}`, style: "color:var(--ink-2);white-space:nowrap" })), resR = P.messages.map((_, i) => h("span", { id: `calc-tl-res${i}`, style: "font-variant-numeric:tabular-nums;white-space:nowrap" }));
  const choice = h("div", { style: "display:flex;flex-direction:column;gap:4px" }, ...TL_TYPE_NAMES.map((n, i) => radio("calc-tl-type", `calc-tl-type-${i}`, n, i === P.currType, () => { P.select(i); sync(); })));
  const rowGrid = (rs: Row[], withRadio = false): HTMLElement => h("div", { style: `display:grid;grid-template-columns:max-content 110px max-content max-content${withRadio ? " max-content" : ""};gap:6px 8px;align-items:center` },
    ...rs.flatMap((r, i) => [r.label, r.extra || r.input, r.unit, i === 2 && rs === subs ? rhoUnit : h("span"), ...(withRadio ? [i === 0 ? radio1 : i === 1 ? radio2 : h("span")] : [])]));
  /** the slots and flags of the model, shown */
  function sync(): void {
    const show = (r: Row): void => {
      const s = r.slot(); r.label.textContent = s.label; r.label.title = s.tip; r.input.title = s.tip;
      if (document.activeElement !== r.input || r.input.value !== s.value) r.input.value = s.value;
      r.input.disabled = !s.enabled; r.input.style.background = BG[s.bg] || "";
      if (s.unitKind) {
        const ch = UNIT_CHOICES[s.unitKind];
        if (r.unit.options.length !== ch.length || r.unit.dataset.kind !== s.unitKind) { r.unit.replaceChildren(...ch.map(([l], i) => h("option", { value: String(i) }, l))); r.unit.dataset.kind = s.unitKind; }
        r.unit.value = String(s.unitSel); r.unit.style.visibility = s.unitShown ? "" : "hidden"; r.unit.disabled = !s.unitEnabled;
      } else r.unit.style.visibility = "hidden";
      if (r.extra) for (const b of r.extra.querySelectorAll("button")) (b as HTMLButtonElement).disabled = !s.enabled;
    };
    for (const r of [...subs, ...phys, ...elec, freq]) show(r);
    for (const [i, t] of P.leftMessages.entries()) resL[i].textContent = t;
    for (const [i, t] of P.messages.entries()) resR[i].textContent = t;
    radio1.checked = P.radio1; radio2.checked = P.radio2; radio1.style.visibility = radio2.style.visibility = P.radioShown ? "" : "hidden";
    bmpHost.replaceChildren(bitmap(P.ident.bitmap, 220));
    zoddBmp.replaceChildren(...(P.zoddZevenShown ? [bitmap("microstrip_zodd_zeven", 220)] : []));
    specF.disabled = specU.disabled = !P.specFrequencyEnabled();
    maskBox.style.display = P.soldermaskShown ? "" : "none"; fills.style.display = P.fillsGapsShown ? "" : "none";
    const [mOn, fOn] = P.soldermaskEnables();
    for (const e of [maskT, maskEr, maskTd]) e.disabled = !mOn; radioInput(fills).disabled = !fOn;
  }
  const left = h("div", { style: "display:flex;flex-direction:column;gap:8px" }), typeBox = h("div");
  KD().staticBox(typeBox, "Transmission Line Type").append(choice); left.append(typeBox, bmpHost, zoddBmp);
  const right = h("div", { style: "display:flex;flex-direction:column;gap:8px;min-width:0" });
  KD().staticBox(right, "Substrate Parameters").append(h("div", { class: "kd-row", style: "gap:8px;margin-bottom:6px" }, lbl("Dielectric model:", model.title), model), maskBox, rowGrid(subs));
  KD().staticBox(right, "Component Parameters").append(rowGrid([freq]), h("div", { class: "kd-row", style: "gap:8px;margin-top:6px" }, lbl("Spec frequency:"), specF, specU));
  const mid = h("div", { style: "display:grid;grid-template-columns:minmax(0,1fr) max-content;gap:10px;align-items:center" });
  const phB = h("div"); KD().staticBox(phB, "Physical Parameters").append(rowGrid(phys, true));
  const btns = h("div", { style: "display:flex;flex-direction:column;gap:6px" },
    button("Analyze", () => { P.analyze(); sync(); }, { id: "calc-tl-analyze", icon: "small_down" }), button("Synthesize", () => { P.synthesize(); sync(); }, { id: "calc-tl-synthesize", icon: "small_up" }));
  mid.append(phB, btns); right.append(mid);
  KD().staticBox(right, "Electrical Parameters").append(rowGrid(elec));
  KD().staticBox(right, "Results").append(h("div", { style: "display:grid;grid-template-columns:max-content max-content;gap:2px 12px" }, ...resL.flatMap((l, i) => [l, resR[i]])));
  right.append(resetButton(() => { P.reset(); sync(); }));
  pg.append(h("div", { style: "display:grid;grid-template-columns:max-content minmax(0,1fr);gap:16px;align-items:start" }, left, right));
  sync();
  onSave(() => {
    P.TransfDlgDataToTranslineParams();
    const c = cfg();
    Object.assign(c, { "translines.type": P.currType, "translines.dielectric_model": P.dielectricModel, "translines.spec_frequency": P.specFrequency, "translines.spec_frequency_unit": P.specFrequencyUnit,
      "translines.soldermask_present": P.soldermaskPresent ? 1 : 0, "translines.soldermask_thickness": num(P.soldermaskThickness), "translines.soldermask_epsilonr": num(P.soldermaskEpsilonR),
      "translines.soldermask_tand": num(P.soldermaskTanD), "translines.soldermask_fills_gaps": P.soldermaskFillsGaps ? 1 : 0 });
    for (const id of P.idents) {
      const v: Record<string, number> = {}, u: Record<string, number> = {};
      for (const p of id.prms) { if (isFinite(p.value)) v[p.key] = p.value; u[p.key] = p.unitSelection; }
      c[`trans_line.${id.name}.values`] = v; c[`trans_line.${id.name}.units`] = u;
    }
  });
}

// ============================================================================================ PANEL_ESERIES_DISPLAY
function eSeriesPage(pg: HTMLElement): void {
  const table = (id: string, head: string[], g: (ECell | null | undefined)[][], gapCols: number[]): HTMLElement => {
    const t = h("table", { id, class: "calc-eseries", style: "border-collapse:collapse;font-variant-numeric:tabular-nums" });
    t.append(h("tr", null, ...head.map((c, i) => h("th", { style: `padding:2px 8px;border-bottom:1px solid var(--line)${gapCols.includes(i) ? ";width:6px" : ""}` }, c))));
    for (const row of g) t.append(h("tr", null, ...row.flatMap((c, i) => c === null ? [] : [h("td", { rowSpan: c ? c.span : 1, style: `padding:1px 8px;text-align:center;vertical-align:middle;border:1px solid var(--line)${gapCols.includes(i) ? ";background:var(--line)" : ""}` }, c ? c.text : "")])));
    return t;
  };
  const cols = h("div", { style: "display:flex;gap:16px;align-items:flex-start;flex-wrap:wrap" }); pg.append(cols);
  KD().staticBox(cols, "E1,E3,E6,E12").append(table("calc-e12", ["E1", "E3", "E6", "E12"], eSeriesGrid112(), []));
  const head = ["E24", "E48", "E96", "-", "E24", "E48", "E96", "-", "E24", "E48", "E96", "-", "E24", "E48", "E96"];
  KD().staticBox(cols, "E24,E48,E96").append(table("calc-e96", head, eSeriesGrid2496(), [3, 7, 11]));
  KD().staticBox(pg, "Help").append(helpPane("eseries_display_help"));
}

// ============================================================================================ PANEL_COLOR_CODE
// the Tolerance radio box and a row of KiCad's color_code_* bitmaps under their band labels; "<= 2%" shows the 4th band
// (ToleranceSelection)
function colorCodePage(pg: HTMLElement): void {
  let tol = (cfgGet("color_code_tolerance", 0) ? 1 : 0) as 0 | 1;
  const grid = h("div", { id: "calc-colorcode", style: "display:grid;grid-auto-flow:column;grid-template-rows:auto auto;gap:4px 10px;justify-items:center;align-items:start" });
  const draw = (): void => { grid.replaceChildren(...colorCodeColumns(tol).flatMap((c) => [h("span", { style: "white-space:nowrap" }, c.label), bitmap(c.bitmap, 91) as unknown as Node])); };
  const radios = h("div", { style: "display:flex;flex-direction:column;gap:4px" }, ...(["10% / 5%", "<= 2%"] as const).map((l, i) => radio("calc-cc-tol", `calc-cc-tol-${i ? "2" : "5"}`, l, tol === i, () => { tol = i as 0 | 1; draw(); })));
  const left = h("div"); KD().staticBox(left, "Tolerance").append(radios);
  pg.append(h("div", { style: "display:flex;gap:24px;align-items:flex-start;flex-wrap:wrap" }, left, grid)); draw();
  onSave(() => { cfg()["color_code_tolerance"] = tol; });
}

// ============================================================================================ PANEL_PTH_SIZE
// the hole and pad for a through-hole lead from IPC-2222B, with its preview and report
function pthSizePage(pg: HTMLElement): void {
  let level = Math.min(1, IPC2222B.levels.length - 1);
  let last: { lead: PthLead; range: PthRange; hole: number; pad: number } = { lead: { shape: "round", minX: 0, maxX: 0, minY: 0, maxY: 0 }, range: { leadMin: 0, leadMax: 0, holeMin: 0, holeMax: 0 }, hole: 0, pad: 0 };
  const inp = (id: string, v: string): HTMLInputElement => { const i = textInput(v, () => recalc(), { id, style: "width:80px" }); return i; };
  const shape = select([["0", "Round"], ["1", "Square"], ["2", "Rectangular"]], "0", () => { leadShapeUI(); recalc(); }, { id: "calc-pth-shape" });
  const xMin = inp("calc-pth-xmin", "0.6"), xMax = inp("calc-pth-xmax", "0.7"), yMin = inp("calc-pth-ymin", "0.25"), yMax = inp("calc-pth-ymax", "0.3");
  const sizeXLabel = lbl("Diameter:"), sizeYLabel = lbl("Size Y:"), yUnit = unitText("mm");
  const standard = select(PTH_STANDARDS.map((st, i): [string, string] => [String(i), st.id]), "0", () => recalc(), { id: "calc-pth-standard" });
  const levelSel = select(IPC2222B.levels.map((l, i): [string, string] => [String(i), l]), String(level), (v) => { level = +v; recalc(); }, { id: "calc-pth-level" });
  const roundTo = inp("calc-pth-round", "0.05");
  const rounding = select([["0", "Up"], ["1", "Nearest"]], "0", () => recalc(), { id: "calc-pth-rounding" });
  const annular = inp("calc-pth-annular", "0.4");
  const cbMinLead = checkbox("Show minimum lead size", true, () => preview(), { id: "calc-pth-show-minlead" });
  const cbMinHole = checkbox("Show minimum hole size", false, () => preview(), { id: "calc-pth-show-minhole" });
  const cbMaxHole = checkbox("Show maximum hole size", false, () => preview(), { id: "calc-pth-show-maxhole" });
  const checked = (l: HTMLLabelElement): boolean => !!(l.querySelector("input") as HTMLInputElement).checked;
  const holeOut = roText("calc-pth-hole", "80px"), padOut = roText("calc-pth-pad", "80px");
  const report = h("textarea", { id: "calc-pth-report", readOnly: true, style: "width:100%;min-height:250px;font-family:var(--mono, monospace);white-space:pre;resize:vertical" });
  const copy = h("button", { type: "button", class: "btn sm", id: "calc-pth-copy", title: "Copy the report to the clipboard", style: "min-width:0;padding:2px 6px" }, kicadIcon("copy", 16) as unknown as Node);
  copy.addEventListener("click", () => { if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(report.value).catch(() => undefined); });   // OnCopyReportText
  const cv = h("canvas", { id: "calc-pth-preview", width: 200, height: 200, style: "width:200px;height:200px" });
  /** updateLeadShapeUI: "Diameter:", "Side length:" or "Size X:"; Size Y only for a rectangular lead. */
  function leadShapeUI(): void {
    const v = shape.value; sizeXLabel.textContent = v === "0" ? "Diameter:" : v === "1" ? "Side length:" : "Size X:";
    for (const e of [sizeYLabel, yMin, yMax, yUnit]) e.style.display = v === "2" ? "" : "none";
  }
  /** drawPthSizePreview: pad and hole to scale, the lead in it, the minimum lead and the hole range dashed. */
  function preview(): void {
    const g = cv.getContext("2d"); if (!g) return;
    const S = 200, dpr = (typeof window !== "undefined" && window.devicePixelRatio) || 1;
    if (cv.width !== Math.round(S * dpr)) { cv.width = cv.height = Math.round(S * dpr); }
    g.setTransform(dpr, 0, 0, dpr, 0, 0); g.clearRect(0, 0, S, S);
    const { lead, range, hole, pad } = last; if (!(pad > 0)) return;
    const ow = 1, scale = (S - 2 * ow) / Math.max(pad, range.holeMax), px = (iu: number): number => Math.round(iu * scale), c = S / 2;
    const circle = (d: number): void => { g.beginPath(); g.arc(c, c, px(d) / 2, 0, Math.PI * 2); };
    // the hole is cut out of the copper (the background shows through)
    g.fillStyle = "#fcb23c"; circle(pad); g.fill();
    g.save(); g.globalCompositeOperation = "destination-out"; circle(hole); g.fill(); g.restore();
    const rect = lead.shape === "rect", lw = px(lead.maxX), lh = px(rect ? lead.maxY : lead.maxX);
    g.fillStyle = "#c8c8c8"; g.strokeStyle = "#c8c8c8"; g.lineWidth = ow;
    if (lead.shape === "round") { circle(lead.maxX); g.fill(); g.stroke(); } else { g.fillRect(c - Math.trunc(lw / 2), c - Math.trunc(lh / 2), lw, lh); g.strokeRect(c - Math.trunc(lw / 2), c - Math.trunc(lh / 2), lw, lh); }
    if (checked(cbMinLead)) {
      g.setLineDash([3, 3]); g.strokeStyle = "#808080";
      const mw = px(lead.minX), mh = px(rect ? lead.minY : lead.minX);
      if (lead.shape === "round") { circle(lead.minX); g.stroke(); } else g.strokeRect(c - Math.trunc(mw / 2), c - Math.trunc(mh / 2), mw, mh);
      g.setLineDash([]);
    }
    g.strokeStyle = "#808080"; circle(pad); g.stroke(); circle(hole); g.stroke();
    g.strokeStyle = "#0060f0";
    if (checked(cbMinHole)) { g.setLineDash([3, 3]); circle(range.holeMin); g.stroke(); }
    if (checked(cbMaxHole)) { g.setLineDash([8, 4]); circle(range.holeMax); g.stroke(); }
    g.setLineDash([]);
  }
  /** recalculate: an invalid entry empties the report. */
  function recalc(): void {
    const mm = (i: HTMLInputElement): number => { const v = num(i.value); return isFinite(v) ? mmToIU(v) : NaN; };
    const sh = shape.value === "0" ? "round" : shape.value === "1" ? "square" : "rect";
    const lead: PthLead = { shape: sh, minX: mm(xMin), maxX: mm(xMax), minY: 0, maxY: 0 };
    let valid = isFinite(lead.minX) && isFinite(lead.maxX) && lead.minX > 0 && lead.minX <= lead.maxX;
    if (sh === "rect") { lead.minY = mm(yMin); lead.maxY = mm(yMax); valid = valid && isFinite(lead.minY) && isFinite(lead.maxY) && lead.minY > 0 && lead.minY <= lead.maxY; }
    const ann = mm(annular), step = mm(roundTo);
    valid = valid && isFinite(ann) && ann >= 0 && isFinite(step) && step >= 0;
    if (!valid) { report.value = ""; return; }
    const range = pthHoleRange(level, lead), hole = pthRecommendedHole(range, step, rounding.value === "0"), pad = hole + 2 * ann;
    last = { lead, range, hole, pad };
    report.value = pthReportText(level, lead, ann, range, hole, pad);
    holeOut.value = fmtMm3(hole); padOut.value = fmtMm3(pad);
    preview();
  }
  const cols = h("div", { style: "display:flex;gap:16px;align-items:flex-start;flex-wrap:wrap" }); pg.append(cols);
  const left = h("div", { style: "display:flex;flex-direction:column;gap:8px" }), right = h("div", { style: "display:flex;flex-direction:column;gap:8px;flex:1;min-width:320px" });
  cols.append(left, right);
  KD().staticBox(left, "Properties").append(h("div", { style: "display:grid;grid-template-columns:max-content 80px 80px max-content;gap:6px 8px;align-items:center" },
    lbl("Lead shape:"), h("div", { style: "grid-column:span 3" }, shape), h("span"), lbl("Min"), lbl("Max"), h("span"),
    sizeXLabel, xMin, xMax, unitText("mm"), sizeYLabel, yMin, yMax, yUnit));
  KD().staticBox(left, "Hole size standard").append(rows([lbl("Standard:"), standard, h("span")], [lbl("Level:"), levelSel, h("span")], [lbl("Round to:"), roundTo, unitText("mm")], [lbl("Rounding:"), rounding, h("span")]));
  KD().staticBox(left, "Annular ring").append(rows([lbl("Annular ring:"), annular, unitText("mm")]));
  const R = KD().staticBox(right, "Result");
  R.append(h("div", { style: "display:flex;gap:12px;align-items:flex-start" }, cv, h("div", { style: "display:flex;flex-direction:column;gap:4px" }, cbMinLead, cbMinHole, cbMaxHole)),
    rows([lbl("Recommended hole size:"), holeOut, unitText("mm")], [lbl("Recommended pad size:"), padOut, unitText("mm")]),
    h("div", { style: "display:flex;gap:4px;align-items:flex-start;margin-top:6px" }, report, copy));
  // updateSummaryTable: each level's hole rule
  const summary = h("table", { id: "calc-pth-summary", style: "border-collapse:collapse" },
    h("tr", null, h("th"), ...IPC2222B.levels.map((l) => h("th", { style: "padding:2px 10px;border-bottom:1px solid var(--line)" }, l))),
    h("tr", null, h("th", { style: "padding:2px 10px;text-align:left;font-weight:500" }, "Min. hole diameter"), ...IPC2222B.minAdd.map((a) => h("td", { style: "padding:2px 10px" }, `Maximum lead diameter + ${fmtMm3(a)}mm`))),
    h("tr", null, h("th", { style: "padding:2px 10px;text-align:left;font-weight:500" }, "Max. hole diameter"), ...IPC2222B.maxAdd.map((a) => h("td", { style: "padding:2px 10px" }, `Minimum lead diameter + ${fmtMm3(a)}mm`))));
  KD().staticBox(pg, `${IPC2222B.id} Summary`).append(summary);
  leadShapeUI(); recalc();
}

// ============================================================================================ PANEL_BOARD_CLASS
function boardClassPage(pg: HTMLElement): void {
  const unit = select(LEN_UNITS.map(([l], i) => [String(i), l] as [string, string]), String(cfgGet("board_class_units", 0)), () => fill(), { id: "calc-bc-unit", style: "width:90px" });
  const t = h("table", { id: "calc-boardclass", style: "border-collapse:collapse;font-variant-numeric:tabular-nums" });
  function fill(): void {
    const s = LEN_UNITS[+unit.value][1];
    t.replaceChildren(h("tr", null, h("th"), ...BOARD_CLASSES.map((_, i) => h("th", { style: "padding:2px 10px;border-bottom:1px solid var(--line)" }, `Class ${i + 1}`))),
      ...BOARD_CLASS_ROWS.map((name, r) => h("tr", null, h("th", { style: "padding:2px 10px;text-align:left;font-weight:500" }, name), ...BOARD_CLASSES.map((c) => h("td", { style: "padding:2px 10px;text-align:right" }, c[r] === null ? "--" : fmtG(c[r]! / s))))));
  }
  pg.append(h("div", { class: "kd-row", style: "gap:8px;margin-bottom:8px" }, lbl("Units:"), unit), t, h("p", { class: "kd-note", style: "margin:8px 0 0" }, "Note: Values are minimal values"));
  fill();
  onSave(() => { cfg()["board_class_units"] = +unit.value; });
}

// ============================================================================================ PANEL_GALVANIC_CORROSION
function corrosionPage(pg: HTMLElement): void {
  let symbolic = cfgGet("corrosion_table.show_symbols", true);
  const thr = field("calc-cor-threshold", cfgGet("corrosion_table.threshold_voltage", "0"), () => fill(), "70px");
  const t = h("table", { id: "calc-corrosion", style: "border-collapse:collapse;font-variant-numeric:tabular-nums;font-size:11px" });
  const name = (e: [string, string, number]): string => (symbolic ? e[1] : e[0]);
  /** fillTable */
  function fill(): void {
    const filter = num(thr.value), rgb = (c: [number, number, number]): string => `rgb(${c[0]},${c[1]},${c[2]})`;
    t.replaceChildren(h("tr", null, h("th"), ...CORROSION_ENTRIES.map((e) => h("th", { style: "padding:2px;writing-mode:vertical-rl;transform:rotate(180deg);font-weight:500" }, name(e)))),
      ...CORROSION_ENTRIES.map((a) => h("tr", null, h("th", { style: "padding:1px 6px;text-align:left;font-weight:500;white-space:nowrap" }, name(a)),
        ...CORROSION_ENTRIES.map((b) => { const c = corrosionCell(a[2], b[2], filter); return h("td", { style: `padding:1px 3px;text-align:center;background:${rgb(c.bg)};color:${rgb(c.fg)}` }, c.text); }))));
  }
  const radios = h("div", { class: "kd-row", style: "gap:12px" }, lbl("Material names:"),
    radio("calc-cor-names", "calc-cor-symbols", "Chemical symbols", symbolic, () => { symbolic = true; fill(); }), radio("calc-cor-names", "calc-cor-names", "Names", !symbolic, () => { symbolic = false; fill(); }));
  pg.append(h("div", { class: "kd-row", style: "gap:8px;margin-bottom:8px;flex-wrap:wrap" }, lbl("Threshold voltage:"), thr, unitText("mV"), radios), h("div", { style: "overflow:auto;max-height:520px" }, t));
  KD().staticBox(pg, "Help").append(helpPane("galvanic_corrosion_help"));
  fill();
  onSave(() => { Object.assign(cfg(), { "corrosion_table.threshold_voltage": thr.value, "corrosion_table.show_symbols": symbolic }); });
}

/** PCB_CALCULATOR_FRAME's tree (pcb_calculator_frame.cpp AddCalculator calls) */
export const CALCULATOR_TREE: { label: string; pages: [string, (pg: HTMLElement) => void][] }[] = [
  { label: "General system design", pages: [["Regulators", regulatorPage], ["Resistor Calculator", resistorPage]] },
  { label: "Footprint design", pages: [["Through-hole Size", pthSizePage]] },
  { label: "Power, current and isolation", pages: [["Electrical Spacing", spacingPage], ["Via Size", viaSizePage], ["Track Width", trackWidthPage], ["Fusing Current", fusingPage], ["Cable Size", cableSizePage]] },
  { label: "High Speed", pages: [["Wavelength", wavelengthPage], ["RF Attenuators", attenuatorPage], ["Transmission Lines", translinePage]] },
  { label: "Memo", pages: [["E-Series", eSeriesPage], ["Color Code", colorCodePage], ["Board Classes", boardClassPage], ["Galvanic Corrosion", corrosionPage]] },
];
const PAGE_ORDER = CALCULATOR_TREE.flatMap((s) => s.pages.map(([l]) => l));
/** MAIL_CALC_SHOW's page names (PCB_CALCULATOR_FRAME::OnShowCalculatorPage) and the pages they show. */
const MAIL_PAGES: Record<string, string> = { pth_size: "Through-hole Size" };
/** PCB_CALCULATOR_FRAME: one window, reopened on the page it was left on (m_LastPage, Regulators at first). */
export function openCalculator(page?: string): void {
  if (page && MAIL_PAGES[page]) page = MAIL_PAGES[page];
  let tb: { current(): string | null } | null = null;
  savers = [];
  const lastIdx = cfgGet("last_page", 1);
  const last = PAGE_ORDER[Math.max(0, Math.min(PAGE_ORDER.length - 1, lastIdx - 1))];
  const close = (): void => {
    for (const s of savers) { try { s(); } catch { /* a page that could not save keeps its old settings */ } }
    const cur = tb && tb.current(); if (cur) cfg()["last_page"] = PAGE_ORDER.indexOf(cur) + 1;
    cfgSave();
  };
  KD().open({ title: "Calculator Tools", width: 1060, cls: "kd-wide kd-flush", modeless: true, persist: false, geomKey: "calculator",
    buttons: [{ label: "Close", close: true, primary: true, isDefault: true }],
    cancel() { close(); },
    build(body) {
      tb = KD().treebook(body, CALCULATOR_TREE.map((s) => ({ label: s.label, pages: s.pages.map(([label, build]) => ({ label, build })) })), { selected: page || last });
    } });
}
