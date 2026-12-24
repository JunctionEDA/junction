// calculator/panels-model.ts — the DOM-free part of PCB_CALCULATOR_FRAME's panels that transline-panel.ts and
// model.ts do not cover: RF Attenuators (pcb_calculator/attenuators/attenuator_classes.cpp), Regulators
// (calculator_panels/panel_regulator.cpp, class_regulator_data.h, datafile_read_write.cpp), the Resistor Calculator
// (resistor_substitution_utils.cpp RES_EQUIV_CALC, panel_r_calculator.cpp), Cable Size (panel_cable_size.cpp),
// Galvanic Corrosion (panel_galvanic_corrosion.cpp), Electrical Spacing IPC 2221 (panel_electrical_spacing_ipc2221.cpp)
// and the E-Series grids (panel_eseries_display.cpp).
import { eSeries } from "./model";

/** printf "%.<p>g" */
export function fmtGP(v: number, p = 6): string {
  if (!isFinite(v)) return Number.isNaN(v) ? "nan" : v < 0 ? "-inf" : "inf";
  if (v === 0) return "0";
  p = Math.max(1, p);
  const [m, x] = v.toExponential(p - 1).split("e"), e = Number(x);
  const strip = (t: string): string => (t.includes(".") ? t.replace(/0+$/, "").replace(/\.$/, "") : t);
  if (e < -4 || e >= p) return strip(m) + "e" + (e < 0 ? "-" : "+") + String(Math.abs(e)).padStart(2, "0");
  return strip(v.toFixed(Math.max(0, p - 1 - e)));
}
/** printf "%f" */
export const fmtF = (v: number): string => (isFinite(v) ? v.toFixed(6) : Number.isNaN(v) ? "nan" : v < 0 ? "-inf" : "inf");
/** DoubleFromString (common/string_utils.cpp): "," is taken as the decimal point; NaN when the text is no number. */
export function doubleFromString(s: string): number {
  const t = s.trim().replace(/,/g, ".");
  if (t === "" || !/^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?/.test(t)) return NaN;
  return parseFloat(t);
}
/** wxString::ToDouble: the whole text must be a number. */
export function wxToDouble(s: string): number | null {
  const t = s.replace(/^\s+/, "");
  if (!/^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/.test(t) && !/^[+-]?(inf|infinity|nan)$/i.test(t)) return null;
  return Number(t.replace(/^([+-]?)inf(inity)?$/i, "$1Infinity"));
}

// ---------------------------------------------------------------------------------------------- RF attenuators
export const enum ATT_TYPE { PI, TEE, BRIDGE, SPLITTER }
export const ATTENUATOR_NAMES = ["Pi", "Tee", "Bridged tee", "Resistive splitter"];
/** ATTENUATOR and its four subclasses (attenuator_classes.cpp). */
export class ATTENUATOR {
  m_Name = "att_base"; m_Error = false; m_ResultCount = 3; m_Zin = 50; m_Zin_Enable = true; m_Zout = 50;
  m_Attenuation = 6.0; m_Attenuation_Enable = true; m_MinimumATT = 0.0; m_SchBitmapName = ""; m_FormulaName = "";
  m_R1 = 0.0; m_R2 = 0.0; m_R3 = 0.0; protected Lmin = 0; protected L = 0; protected A = 0;
  constructor(public m_Topology: ATT_TYPE) {
    const names = ["att_pi", "att_tee", "att_bridge", "att_splitter"];
    this.m_Name = this.m_SchBitmapName = names[m_Topology];
    this.m_FormulaName = ["pi_formula", "tee_formula", "bridget_tee_formula", "splitter_formula"][m_Topology];
    if (m_Topology === ATT_TYPE.BRIDGE) { this.m_Zin_Enable = false; this.m_ResultCount = 2; }
    if (m_Topology === ATT_TYPE.SPLITTER) { this.m_Attenuation_Enable = false; this.m_MinimumATT = 6.0; this.m_Zin_Enable = false; }
  }
  /** ATTENUATOR::Calculate, then the topology's own */
  Calculate(): boolean {
    const base = (): boolean => {
      this.L = Math.pow(10, this.m_Attenuation / 10);
      this.A = (this.L + 1) / (this.L - 1);
      if (this.m_Zin > this.m_Zout) this.Lmin = (2 * this.m_Zin / this.m_Zout) - 1 + 2 * Math.sqrt(this.m_Zin / this.m_Zout * (this.m_Zin / this.m_Zout - 1));
      else this.Lmin = (2 * this.m_Zout / this.m_Zin) - 1 + 2 * Math.sqrt(this.m_Zout / this.m_Zin * (this.m_Zout / this.m_Zin - 1));
      this.m_MinimumATT = 10 * Math.log10(this.Lmin);
      if (this.m_MinimumATT > this.m_Attenuation) { this.m_Error = true; return false; }
      this.m_Error = false; return true;
    };
    switch (this.m_Topology) {
      case ATT_TYPE.PI:
        if (!base()) return false;
        this.m_R2 = ((this.L - 1) / 2) * Math.sqrt(this.m_Zin * this.m_Zout / this.L);
        this.m_R1 = 1 / ((this.A / this.m_Zin) - (1 / this.m_R2));
        this.m_R3 = 1 / ((this.A / this.m_Zout) - (1 / this.m_R2));
        return true;
      case ATT_TYPE.TEE:
        if (!base()) return false;
        this.m_R2 = (2 * Math.sqrt(this.L * this.m_Zin * this.m_Zout)) / (this.L - 1);
        this.m_R1 = this.m_Zin * this.A - this.m_R2;
        this.m_R3 = this.m_Zout * this.A - this.m_R2;
        return true;
      case ATT_TYPE.BRIDGE:
        this.m_Zin = this.m_Zout;
        if (!base()) return false;
        this.L = Math.pow(10, this.m_Attenuation / 20);
        this.m_R1 = this.m_Zin * (this.L - 1);
        this.m_R2 = this.m_Zin / (this.L - 1);
        return true;
      default:
        this.m_Attenuation = 6.0; this.m_Zin = this.m_Zout;
        this.m_R1 = this.m_R2 = this.m_R3 = this.m_Zout / 3.0;
        return true;
    }
  }
}
/** PANEL_RF_ATTENUATORS::TransfAttenuatorResultsToPanel: the message HTML and the R1 / R2 / R3 texts. */
export function attenuatorResults(a: ATTENUATOR): { message: string; r: [string, string, string | null] } {
  if (a.m_Error) {
    return { message: "<br><b>Error!</b></br><br><em>" + `Attenuation more than ${fmtF(a.m_MinimumATT)} dB` + "</em></br>", r: ["--", "--", a.m_ResultCount >= 3 ? "--" : null] };
  }
  return { message: "", r: [fmtGP(a.m_R1), fmtGP(a.m_R2), a.m_ResultCount < 3 ? "" : fmtGP(a.m_R3)] };
}

// ---------------------------------------------------------------------------------------------- Regulators
export interface REGULATOR_DATA { m_Name: string; m_VrefMin: number; m_VrefTyp: number; m_VrefMax: number; m_Type: number; m_IadjTyp: number; m_IadjMax: number }
export const REGULATOR_DEFAULTS = { resTol: "1", r1: "0.240", r2: "0.720", vrefMin: "1.20", vrefTyp: "1.25", vrefMax: "1.30", voutTyp: "5", iadjTyp: "50", iadjMax: "100" };
/** StrNumCmp( a, b, CMP_T::IGNORE_CASE ) (common/string_utils.cpp) */
export function strNumCmpNoCase(aString: string, aStringToCompare: string): number {
  const a = aString.toUpperCase(), b = aStringToCompare.toUpperCase();
  let i = 0, j = 0;
  for (;;) {
    if (i >= a.length || j >= b.length) break;
    const isDigit = (c: string): boolean => c >= "0" && c <= "9";
    let nA = 0, nB = 0;
    if (isDigit(a[i]) && isDigit(b[j])) {
      while (i < a.length && isDigit(a[i])) nA = nA * 10 + (a.charCodeAt(i++) - 48);
      while (j < b.length && isDigit(b[j])) nB = nB * 10 + (b.charCodeAt(j++) - 48);
      if (nA < nB) return -1; if (nA > nB) return 1;
    }
    if (i >= a.length || j >= b.length) break;
    if (a[i] < b[j]) return -1; if (a[i] > b[j]) return 1;
    i++; j++;
  }
  if (i >= a.length && j >= b.length) return 0;
  return i >= a.length ? -1 : 1;
}
const cmpNoCase = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();
/** REGULATOR_LIST (class_regulator_data.h) */
export class REGULATOR_LIST {
  m_List: REGULATOR_DATA[] = [];
  GetCount(): number { return this.m_List.length; }
  Add(aItem: REGULATOR_DATA): void {
    let ii = 0;
    for (; ii < this.m_List.length; ii++) if (strNumCmpNoCase(aItem.m_Name, this.m_List[ii].m_Name) < 0) break;
    this.m_List.splice(ii, 0, aItem);
  }
  GetReg(aName: string): REGULATOR_DATA | null { return this.m_List.find((r) => cmpNoCase(aName, r.m_Name)) || null; }
  Remove(aRegName: string): void { const i = this.m_List.findIndex((r) => cmpNoCase(aRegName, r.m_Name)); if (i >= 0) this.m_List.splice(i, 1); }
  Replace(aItem: REGULATOR_DATA): void { const i = this.m_List.findIndex((r) => cmpNoCase(aItem.m_Name, r.m_Name)); if (i >= 0) this.m_List[i] = aItem; }
  Clear(): void { this.m_List = []; }
  GetRegList(): string[] { return this.m_List.map((r) => r.m_Name); }
}
const REGTYPE_STR = ["normal", "3terminal"];
/** OUTPUTFORMATTER::Quotew */
const quotew = (s: string): string => '"' + s.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n").replace(/\r/g, "\\r") + '"';
/** PANEL_REGULATOR::WriteDataFile: WriteHeader, Format and the closing parentheses. */
export function writeRegulatorFile(list: REGULATOR_LIST, date: string, tool: string): string {
  const ind = (n: number): string => "  ".repeat(n);
  let o = "(datafile\n" + ind(1) + "(version 2)\n" + ind(2) + `(date ${quotew(date)})\n` + ind(3) + `(tool ${quotew(tool)})\n`;
  let lvl = 4;
  o += ind(lvl++) + "(regulators\n";
  for (const r of list.m_List) {
    o += ind(lvl) + `(regulator ${quotew(r.m_Name)}\n`;
    o += ind(lvl + 1) + `(reg_vref_min ${fmtGP(r.m_VrefMin)})\n` + ind(lvl + 1) + `(reg_vref_typ ${fmtGP(r.m_VrefTyp)})\n` + ind(lvl + 1) + `(reg_vref_max ${fmtGP(r.m_VrefMax)})\n`;
    if (r.m_Type === 1) o += ind(lvl + 1) + `(reg_iadj_typ ${fmtGP(r.m_IadjTyp)})\n` + ind(lvl + 1) + `(reg_iadj_max ${fmtGP(r.m_IadjMax)})\n`;
    o += ind(lvl + 1) + `(reg_type ${REGTYPE_STR[r.m_Type]})\n` + ind(lvl) + ")\n";
  }
  o += ind(--lvl) + ")\n";
  for (let n = 3; n >= 0; n--) o += ind(n) + ")\n";
  return o;
}
/** PCB_CALCULATOR_DATAFILE_PARSER::Parse: every (regulators ...) list's regulators, added to `list`.  Throws on a
 *  syntax error (the IO_ERROR ReadDataFile reports as "Data file error."). */
export function parseRegulatorFile(text: string, list: REGULATOR_LIST): void {
  const toks: { t: string; q: boolean }[] = [];
  const re = /\s*(?:(\()|(\))|"((?:[^"\\]|\\.)*)"|([^\s()"]+))/gy;
  let m: RegExpExecArray | null, end = 0;
  while ((m = re.exec(text))) {
    end = re.lastIndex;
    if (m[1]) toks.push({ t: "(", q: false }); else if (m[2]) toks.push({ t: ")", q: false });
    else if (m[3] !== undefined) toks.push({ t: m[3].replace(/\\(.)/g, (_x, c: string) => (c === "n" ? "\n" : c)), q: true });
    else toks.push({ t: m[4], q: false });
    if (re.lastIndex >= text.length) break;
  }
  if (text.slice(end).trim()) throw new Error("Data file error.");
  let p = 0;
  const next = (): { t: string; q: boolean } | null => toks[p++] || null;
  const isNum = (s: string): boolean => /^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/.test(s);
  const fail = (): never => { throw new Error("Data file error."); };
  const needRight = (): void => { const t = next(); if (!t || t.t !== ")" || t.q) fail(); };
  const parseNum = (): number => { const t = next(); if (!t || t.q || !isNum(t.t)) fail(); const v = parseFloat(t!.t); needRight(); return v; };
  let t: { t: string; q: boolean } | null;
  while ((t = next())) {
    if (t.t !== "(" || t.q) continue;
    t = next(); if (!t || t.t !== "regulators") continue;
    // ParseRegulatorDescr
    while ((t = next()) && !(t.t === ")" && !t.q)) {
      if (t.t === "(" && !t.q) t = next();
      if (!t) fail();
      if (t!.t !== "regulator") continue;
      let type = 0, vrefmin = 0, vreftyp = 0, vrefmax = 0, iadjtyp = 0, iadjmax = 0;
      const nm = next(); if (!nm) fail();
      const name = nm!.t;
      while ((t = next()) && !(t.t === ")" && !t.q)) {
        if (t.t === "(" && !t.q) t = next();
        if (!t) fail();
        switch (t!.t) {
          case "reg_vref": vreftyp = parseNum(); vrefmin = vreftyp; vrefmax = vreftyp; break;
          case "reg_vref_min": vrefmin = parseNum(); break;
          case "reg_vref_typ": vreftyp = parseNum(); break;
          case "reg_vref_max": vrefmax = parseNum(); break;
          case "reg_iadj": iadjtyp = parseNum(); iadjmax = iadjtyp; break;
          case "reg_iadj_typ": iadjtyp = parseNum(); break;
          case "reg_iadj_max": iadjmax = parseNum(); break;
          case "reg_type": {
            const v = next(); if (!v) fail();
            if (v!.t.toLowerCase() === REGTYPE_STR[0]) type = 0; else if (v!.t.toLowerCase() === REGTYPE_STR[1]) type = 1; else fail();
            needRight(); break;
          }
          default: fail();
        }
      }
      if (!t) fail();
      if (name) list.Add({ m_Name: name, m_VrefMin: vrefmin, m_VrefTyp: vreftyp, m_VrefMax: vrefmax, m_Type: type, m_IadjTyp: iadjtyp, m_IadjMax: iadjmax });
    }
    if (!t) fail();
  }
}
/** DIALOG_REGULATOR_FORM::TransferDataFromWindow's checks */
export function regulatorFormValid(name: string, vref: [string, string, string], type: number, iadj: [string, string]): boolean {
  let ok = name !== "";
  for (const v of vref) { if (v === "") ok = false; else if (Math.abs(doubleFromString(v)) < 0.1) ok = false; }
  if (type === 1) for (const v of iadj) { if (v === "") ok = false; else { const t = v.trim(); const n = /^[+-]?\d+$/.test(t) ? parseInt(t, 10) : NaN; if (Number.isNaN(n) || Math.abs(n) < 1) ok = false; } }
  return ok;
}
export interface RegulatorFields { resTol: string; r1Typ: string; r2Typ: string; vrefMin: string; vrefTyp: string; vrefMax: string; voutTyp: string; iadjTyp: string; iadjMax: string }
export interface RegulatorSolution { message: string; out?: { r1: [string, string, string]; r2: [string, string, string]; vout: [string, string, string]; tolMin: string; tolMax: string; comment: string } }
/** PANEL_REGULATOR::round_to */
export const roundTo = (value: number, precision = 0.001): number => Math.round(value / precision) * precision;
/** PANEL_REGULATOR::RegulatorsSolve: id 0 computes R1, 1 R2, 2 Vout; type 1 is the 3 terminal regulator. */
export function regulatorsSolve(f: RegulatorFields, id: 0 | 1 | 2, type: number): RegulatorSolution {
  const r1scale = 1000, r2scale = 1000;
  const restol = doubleFromString(f.resTol) / 100;
  let r1typ = doubleFromString(f.r1Typ) * r1scale, r2typ = doubleFromString(f.r2Typ) * r2scale;
  const vrefmin = doubleFromString(f.vrefMin), vreftyp = doubleFromString(f.vrefTyp), vrefmax = doubleFromString(f.vrefMax);
  let vouttyp = doubleFromString(f.voutTyp);
  if ((vouttyp < vrefmin || vouttyp < vreftyp || vouttyp < vrefmax) && id !== 2) return { message: "Vout must be greater than Vref" };
  if (vrefmin === 0.0 || vreftyp === 0.0 || vrefmax === 0.0) return { message: "Vref set to 0 !" };
  if (vrefmin > vreftyp || vreftyp > vrefmax) return { message: "Vref must VrefMin < VrefTyp < VrefMax" };
  if ((r1typ < 0 && id !== 0) || (r2typ <= 0 && id !== 1)) return { message: "Incorrect value for R1 R2" };
  let r1min: number, r1max: number, r2min: number, r2max: number, voutmin: number, voutmax: number;
  if (type === 1) {
    let iadjtyp = doubleFromString(f.iadjTyp), iadjmax = doubleFromString(f.iadjMax);
    if (iadjtyp > iadjmax) return { message: "Iadj must IadjTyp < IadjMax" };
    iadjtyp /= 1000000; iadjmax /= 1000000;
    if (id === 0) r1typ = vreftyp * r2typ / (vouttyp - vreftyp - (r2typ * iadjtyp));
    else if (id === 1) r2typ = (vouttyp - vreftyp) / (iadjtyp + (vreftyp / r1typ));
    else { vouttyp = vreftyp * (r1typ + r2typ) / r1typ; vouttyp += r2typ * iadjtyp; }
    r1min = r1typ - r1typ * restol; r1max = r1typ + r1typ * restol; r2min = r2typ - r2typ * restol; r2max = r2typ + r2typ * restol;
    voutmin = vrefmin * (r1max + r2min) / r1max; voutmin += r2min * iadjtyp;
    voutmax = vrefmax * (r1min + r2max) / r1min; voutmax += r2max * iadjmax;
  } else {
    if (id === 0) r1typ = (vouttyp / vreftyp - 1) * r2typ;
    else if (id === 1) r2typ = r1typ / (vouttyp / vreftyp - 1);
    else vouttyp = vreftyp * (r1typ + r2typ) / r2typ;
    r1min = r1typ - r1typ * restol; r1max = r1typ + r1typ * restol; r2min = r2typ - r2typ * restol; r2max = r2typ + r2typ * restol;
    voutmin = vrefmin * (r1min + r2max) / r2max;
    voutmax = vrefmax * (r1max + r2min) / r2min;
  }
  const toltotalmin = (voutmin - vouttyp) / vouttyp * 100.0, toltotalmax = (voutmax - vouttyp) / voutmax * 100.0;
  const g = (v: number, p?: number): string => fmtGP(roundTo(v, p));
  return { message: "", out: {
    r1: [g(r1min / r1scale), g(r1typ / r1scale), g(r1max / r1scale)], r2: [g(r2min / r2scale), g(r2typ / r2scale), g(r2max / r2scale)],
    vout: [g(voutmin), g(vouttyp), g(voutmax)], tolMin: g(toltotalmin, 0.01), tolMax: g(toltotalmax, 0.01),
    comment: `${g(vouttyp, 0.01)}V [${g(voutmin, 0.01)}V ... ${g(voutmax, 0.01)}V]` } };
}

// ---------------------------------------------------------------------------------------------- Resistor calculator
export const RES_EPSILON = 1e-12;
export const RES_EQUIV_CALC_FIRST_VALUE = 10, RES_EQUIV_CALC_LAST_VALUE = 1e6;
export interface RESISTANCE { value: number; name: string; parts: number[] }
/**
 * libstdc++'s std::sort (bits/stl_algo.h: __introsort_loop with _S_threshold 16, __final_insertion_sort, the
 * heap-sort fallback), so that values that compare equal end up in the same order as in KiCad.
 */
export function stdSort<T>(v: T[], less: (a: T, b: T) => boolean): void {
  const n = v.length; if (n < 2) return;
  const swap = (i: number, j: number): void => { const t = v[i]; v[i] = v[j]; v[j] = t; };
  const pushHeap = (first: number, hole: number, top: number, value: T): void => {
    let parent = Math.floor((hole - 1) / 2);
    while (hole > top && less(v[first + parent], value)) { v[first + hole] = v[first + parent]; hole = parent; parent = Math.floor((hole - 1) / 2); }
    v[first + hole] = value;
  };
  const adjustHeap = (first: number, hole: number, len: number, value: T): void => {
    const top = hole; let second = hole;
    while (second < Math.floor((len - 1) / 2)) { second = 2 * (second + 1); if (less(v[first + second], v[first + second - 1])) second--; v[first + hole] = v[first + second]; hole = second; }
    if ((len & 1) === 0 && second === Math.floor((len - 2) / 2)) { second = 2 * (second + 1); v[first + hole] = v[first + second - 1]; hole = second - 1; }
    pushHeap(first, hole, top, value);
  };
  const heapSort = (first: number, last: number): void => {
    const len = last - first;
    if (len >= 2) { let parent = Math.floor((len - 2) / 2); for (;;) { adjustHeap(first, parent, len, v[first + parent]); if (parent === 0) break; parent--; } }
    while (last - first > 1) { last--; const value = v[last]; v[last] = v[first]; adjustHeap(first, 0, last - first, value); }
  };
  const moveMedianToFirst = (r: number, a: number, b: number, c: number): void => {
    if (less(v[a], v[b])) { if (less(v[b], v[c])) swap(r, b); else if (less(v[a], v[c])) swap(r, c); else swap(r, a); }
    else if (less(v[a], v[c])) swap(r, a); else if (less(v[b], v[c])) swap(r, c); else swap(r, b);
  };
  const partition = (first: number, last: number, pivot: number): number => {
    for (;;) { while (less(v[first], v[pivot])) first++; last--; while (less(v[pivot], v[last])) last--; if (!(first < last)) return first; swap(first, last); first++; }
  };
  const loop = (first: number, last: number, depth: number): void => {
    while (last - first > 16) {
      if (depth === 0) { heapSort(first, last); return; }
      depth--;
      const mid = first + Math.floor((last - first) / 2);
      moveMedianToFirst(first, first + 1, mid, last - 1);
      const cut = partition(first + 1, last, first);
      loop(cut, last, depth); last = cut;
    }
  };
  const linearInsert = (last: number): void => { const val = v[last]; let next = last - 1; while (less(val, v[next])) { v[last] = v[next]; last = next; next--; } v[last] = val; };
  const insertion = (first: number, last: number): void => {
    for (let i = first + 1; i < last; i++) {
      if (less(v[i], v[first])) { const val = v[i]; for (let k = i; k > first; k--) v[k] = v[k - 1]; v[first] = val; } else linearInsert(i);
    }
  };
  loop(0, n, 2 * Math.floor(Math.log2(n)));
  if (n > 16) { insertion(0, 16); for (let i = 16; i < n; i++) linearInsert(i); } else insertion(0, n);
}
const lessRes = (a: RESISTANCE, b: RESISTANCE): boolean => a.value < b.value;
/** std::lower_bound over values */
function lowerBound(v: RESISTANCE[], x: number): number { let lo = 0, hi = v.length; while (lo < hi) { const m = (lo + hi) >> 1; if (v[m].value < x) lo = m + 1; else hi = m; } return lo; }
/** std::string operator< (bytes) */
const strLess = (a: string, b: string): boolean => a < b;
function uniqueCount(r: RESISTANCE): number {
  const parts = r.parts.slice(); stdSort(parts, (a, b) => a < b);
  let count = 0, last = 0, first = true;
  for (const v of parts) if (first || Math.abs(v - last) > RES_EPSILON) { count++; last = v; first = false; }
  return count;
}
function betterCandidate(c: RESISTANCE, b: RESISTANCE): boolean {
  const cu = uniqueCount(c), bu = uniqueCount(b);
  if (cu !== bu) return cu < bu;
  if (c.parts.length !== b.parts.length) return c.parts.length < b.parts.length;
  return strLess(c.name, b.name);
}
class SolutionCollector {
  private best = Infinity; private sol: RESISTANCE | null = null;
  constructor(private target: number) {}
  add(res: [RESISTANCE, RESISTANCE], value: (v: number) => number, result: (r: RESISTANCE) => RESISTANCE): void { this.consider(value(res[0].value), res[0], result); this.consider(value(res[1].value), res[1], result); }
  private consider(v: number, found: RESISTANCE, result: (r: RESISTANCE) => RESISTANCE): void {
    const dev = Math.abs(v - this.target);
    if (dev + RES_EPSILON < this.best) { this.best = dev; this.sol = result(found); }
    else if (Math.abs(dev - this.best) < RES_EPSILON) { const cand = result(found); if (!this.sol || betterCandidate(cand, this.sol)) this.sol = cand; }
  }
  GetBest(): RESISTANCE { if (!this.sol) throw new Error("Empty solution collector"); return this.sol; }
}
function maybeEmbrace(text: string, sym: string): string {
  let embrace = false, lvl = 0;
  for (const c of text) { if (c === "(") lvl++; else if (c === ")") lvl--; else if (c === sym && lvl === 0) embrace = true; }
  return embrace ? "(" + text + ")" : text;
}
const serialValue = (a: number, b: number): number => a + b, parallelValue = (a: number, b: number): number => a * b / (a + b);
const serialRes = (a: RESISTANCE, b: RESISTANCE): RESISTANCE => ({ value: serialValue(a.value, b.value), name: maybeEmbrace(a.name, "|") + " + " + maybeEmbrace(b.name, "|"), parts: [...a.parts, ...b.parts] });
const parallelRes = (a: RESISTANCE, b: RESISTANCE): RESISTANCE => ({ value: parallelValue(a.value, b.value), name: maybeEmbrace(a.name, "+") + " | " + maybeEmbrace(b.name, "+"), parts: [...a.parts, ...b.parts] });
/** strValue: "470R", "4K7", "1M" */
export function strValue(v: number): string {
  if (v < 1000.0) return String(Math.trunc(v)) + "R";
  let div = 1e3, unit = "K";
  if (v >= 1e6) { div = 1e6; unit = "M"; }
  v /= div;
  const i = Math.trunc(v); let r = String(i) + unit;
  const mant = v - i;
  // lround: halfway away from zero
  if (mant > 0) r += String(Math.floor(mant * 10 + 0.5));
  return r;
}
/** RES_EQUIV_CALC */
export class RES_EQUIV_CALC {
  static readonly S2R = 0; static readonly S3R = 1; static readonly S4R = 2;
  private series: RESISTANCE[][]; private m_series = 2; private target = 0; private mask: boolean[] = [];
  private b1: RESISTANCE[] = []; private b2: RESISTANCE[] = [];
  results: (RESISTANCE | null)[] = [null, null, null];
  constructor() { this.series = ([1, 3, 6, 12, 24] as const).map((n) => RES_EQUIV_CALC.buildSeriesData(eSeries(n))); }
  /** 0 E1, 1 E3, 2 E6, 3 E12, 4 E24 */
  SetSeries(s: number): void { this.m_series = s; }
  NewCalc(t: number): void { this.target = t; this.mask = new Array(this.series[this.m_series].length).fill(false); this.results = [null, null, null]; }
  Exclude(v: number): void {
    if (Number.isNaN(v)) return;
    const s = this.series[this.m_series], it = lowerBound(s, v - RES_EPSILON);
    if (it !== s.length && Math.abs(s[it].value - v) < RES_EPSILON) this.mask[it] = true;
  }
  Calculate(): void {
    this.b1 = this.series[this.m_series].filter((_, i) => !this.mask[i]);
    this.b2 = [];
    for (let i1 = 0; i1 < this.b1.length; i1++) for (let i2 = i1; i2 < this.b1.length; i2++) {
      const a = this.b1[i1], b = this.b1[i2];
      this.b2.push({ value: serialValue(a.value, b.value), name: a.name + " + " + b.name, parts: [...a.parts, ...b.parts] });
      this.b2.push({ value: parallelValue(a.value, b.value), name: a.name + " | " + b.name, parts: [...a.parts, ...b.parts] });
    }
    stdSort(this.b2, lessRes);
    const T = this.target, id = (v: number): number => v, same = (r: RESISTANCE): RESISTANCE => r;
    let sc = new SolutionCollector(T); sc.add(this.find(T), id, same);
    const s2 = sc.GetBest(); this.results[0] = s2;
    if (Math.abs(s2.value - T) > RES_EPSILON) {
      sc = new SolutionCollector(T);
      for (const r of this.b1) {
        sc.add(this.find(T - r.value), (v) => serialValue(v, r.value), (f) => serialRes(f, r));
        sc.add(this.find(T * r.value / (r.value - T)), (v) => parallelValue(v, r.value), (f) => parallelRes(f, r));
      }
      const s3 = sc.GetBest(); this.results[1] = s3;
      if (Math.abs(s3.value - T) > RES_EPSILON) {
        sc = new SolutionCollector(T);
        for (const rr of this.b2) {
          sc.add(this.find(T - rr.value), (v) => serialValue(v, rr.value), (f) => serialRes(f, rr));
          sc.add(this.find(T * rr.value / (rr.value - T)), (v) => parallelValue(v, rr.value), (f) => parallelRes(f, rr));
        }
        for (const r1 of this.b1) for (const r2 of this.b1) {
          sc.add(this.find((T - r1.value) * r2.value / (r1.value + r2.value - T)), (v) => serialValue(r1.value, parallelValue(r2.value, v)), (f) => serialRes(r1, parallelRes(r2, f)));
          sc.add(this.find(T * r1.value / (r1.value - T) - r2.value), (v) => parallelValue(r1.value, serialValue(r2.value, v)), (f) => parallelRes(r1, serialRes(r2, f)));
        }
        this.results[2] = sc.GetBest();
      }
    }
  }
  private find(t: number): [RESISTANCE, RESISTANCE] {
    const b = this.b2;
    if (Number.isNaN(t)) return [b[0], b[0]];
    if (t <= b[0].value || t >= b[b.length - 1].value) return [b[0], b[b.length - 1]];
    const it = lowerBound(b, t);
    if (it === 0) return [b[0], b[0]]; if (it === b.length) return [b[it - 1], b[it - 1]];
    return [b[it - 1], b[it]];
  }
  static buildSeriesData(list: number[]): RESISTANCE[] {
    const out: RESISTANCE[] = [];
    for (let dec = RES_EQUIV_CALC_FIRST_VALUE; ; dec *= 10.0) {
      const mul = dec / list[0];
      for (const lv of list) { const value = mul * lv; out.push({ value, name: strValue(value), parts: [value] }); if (value >= RES_EQUIV_CALC_LAST_VALUE) return out; }
    }
  }
}
/** PANEL_R_CALCULATOR::OnCalculateESeries: null with the message box text when the required value is refused. */
export function resistorCalculate(series: number, required: string, ex1: string, ex2: string): { error: string } | { rows: [string, string][] } {
  const reqr = 1000 * doubleFromString(required);
  if (Number.isNaN(reqr) || reqr < RES_EQUIV_CALC_FIRST_VALUE / 4 || reqr > RES_EQUIV_CALC_LAST_VALUE * 4) return { error: `Incorrect required resistance value: ${required}` };
  const c = new RES_EQUIV_CALC(); c.SetSeries(series); c.NewCalc(reqr);
  c.Exclude(reqr); c.Exclude(1000 * doubleFromString(ex1)); c.Exclude(1000 * doubleFromString(ex2));
  try { c.Calculate(); } catch (e) { return { error: `Internal error: ${(e as Error).message}` }; }
  return { rows: c.results.map((r): [string, string] => {
    if (!r) return ["Not worth using", ""];
    const err = (r.value / reqr - 1) * 100;
    const es = Math.abs(err) < RES_EPSILON ? "Exact" : Math.abs(err) < 0.01 ? "<0.01" : (err >= 0 ? "+" : "") + err.toFixed(2);
    return [r.name, es];
  }) };
}

// ---------------------------------------------------------------------------------------------- Cable size
export const VACCUM_PERMEABILITY = 1.256637e-6, RELATIVE_PERMEABILITY = 1, AMP_DENSITY_BY_MM2 = 3.0, M2_to_MM2 = 1000000.0;
/** buildCableList: the name and the radius in metres */
export const CABLE_SIZES: [string, number][] = [["AWG0000", 0.005842], ["AWG000", 0.00520192], ["AWG00", 0.00463296], ["AWG0", 0.00412623], ["AWG1", 0.00367411], ["AWG2", 0.00327152],
  ["AWG3", 0.00291338], ["AWG4", 0.00259461], ["AWG5", 0.00231013], ["AWG6", 0.00205740], ["AWG7", 0.00183261], ["AWG8", 0.00163195], ["AWG9", 0.00145288], ["AWG10", 0.00129413],
  ["AWG11", 0.00115189], ["AWG12", 0.00102616], ["AWG13", 0.0009144], ["AWG14", 0.00081407], ["AWG15", 0.00072517], ["AWG16", 0.00064516], ["AWG17", 0.00057531], ["AWG18", 0.00051181],
  ["AWG19", 0.00045593], ["AWG20", 0.0004046], ["AWG21", 0.00036195], ["AWG22", 0.00032258], ["AWG23", 0.00028702], ["AWG24", 0.00025527], ["AWG25", 0.00022773], ["AWG26", 0.00020193],
  ["AWG27", 0.00018034], ["AWG28", 0.00016002], ["AWG29", 0.00014351], ["AWG30", 0.000127]];
/** StandardCableConductorList / StandardCableTempCoefList (common_data.cpp) */
export const CABLE_CONDUCTORS: [string, string][] = [["1.72e-8", "Copper"], ["2.62e-8", "Aluminium"], ["100e-8", "Nichrome"], ["9.71e-8", "Iron"], ["5.6e-8", "Tungsten"]];
export const CABLE_TEMP_COEFS: [string, string][] = [["3.93e-3", "Copper"], ["4.29e-3", "Aluminium"], ["0.4e-3", "Nichrome"], ["5e-3", "Iron"], ["4.5e-3", "Tungsten"]];
/** PANEL_CABLE_SIZE's state and updateAll / updateApplication */
export class CableSize {
  diameter = 0.001; conductorTemperature = 20; current = 1.0; length = 1.0; resistivity = 1.72e-8; resistivityRef = 1.72e-8; thermalCoef = 3.93e-3; ampByMm2 = AMP_DENSITY_BY_MM2;
  area = 0; linearResistance = 0; maxFrequency = 0; ampacity = 0; resistanceDc = 0; voltageDrop = 0; dissipatedPower = 0;
  constructor() { this.updateAll(this.diameter / 2); }
  m2ByAmpere(): number { return 1 / this.ampByMm2 / M2_to_MM2; }
  updateAll(r: number): void {
    this.diameter = r * 2; this.area = Math.PI * r * r;
    this.resistivity = this.resistivityRef * (1 + this.thermalCoef * (this.conductorTemperature - 20));
    this.linearResistance = this.resistivity / this.area;
    this.maxFrequency = this.resistivity / (Math.PI * r * r * VACCUM_PERMEABILITY * RELATIVE_PERMEABILITY);
    this.ampacity = this.area / this.m2ByAmpere();
    this.updateApplication();
  }
  updateApplication(): void { this.resistanceDc = this.linearResistance * this.length; this.voltageDrop = this.resistanceDc * this.current; this.dissipatedPower = this.voltageDrop * this.current; }
  /** the radius each typed field asks for (OnLinResistanceChange, OnAreaChange, ...); values in SI, scales as the unit selectors give them */
  radiusFromLinRes(v: number): number { return Math.sqrt(this.resistivity / v / Math.PI); }
  radiusFromArea(mm2: number): number { return Math.sqrt(mm2 / Math.PI / M2_to_MM2); }
  radiusFromFrequency(hz: number): number { return Math.sqrt(this.resistivity / hz / Math.PI / VACCUM_PERMEABILITY / RELATIVE_PERMEABILITY); }
  radiusFromAmpacity(a: number): number { return Math.sqrt(a * this.m2ByAmpere() / Math.PI); }
  radiusFromResistance(ohm: number): number { return Math.sqrt(this.resistivity / ohm * this.length / Math.PI); }
  radiusFromVDrop(value: number, scale: number): number { return Math.sqrt(this.resistivity / value * scale * this.length * this.current / Math.PI); }
  radiusFromPower(value: number, scale: number): number { return Math.sqrt(this.resistivity / value * scale * this.length * this.current * this.current / Math.PI); }
}

// ---------------------------------------------------------------------------------------------- Galvanic corrosion
/** PANEL_GALVANIC_CORROSION's entries: name, symbol, potential (V) */
export const CORROSION_ENTRIES: [string, string, number][] = [["Rhodium", "Rh", -0.60], ["Platinum", "Pt", -0.57], ["Palladium", "Pd", -0.50], ["Gold", "Au", -0.44],
  ["Stainless steel 316L", "X2CrNiMo17-12-2", -0.35], ["Inconel", "Inconel", -0.35], ["Indium", "In", -0.34], ["Titanium, passive", "Ti", -0.32], ["Stainless steel 18-9", "X8CrNiS18-9", -0.32],
  ["Silver", "Ag", -0.22], ["Mercury", "Hg", -0.22], ["ENEPIG (Ni/Pd/Au)", "ENEPIG", -0.18], ["ENIG (Ni/Au)", "ENIG", -0.15], ["Nickel", "Ni", -0.14], ["Carbon (Graphitic)", "C", -0.10],
  ["Copper", "Cu", 0.00], ["Copper-Aluminium", "CuAl10", 0.03], ["Brass", "CuZn39Pb", 0.08], ["Beryllium copper", "CuBe2", 0.15], ["Lead-free Solder", "SAC305", 0.15],
  ["Phosphor bronze", "CuSnP", 0.15], ["Bronze", "CuSn12", 0.20], ["Tin-Nickel (Sn/Ni)", "SnNi", 0.21], ["Solder 63/37 (Eutectic)", "Sn63Pb37", 0.21], ["Solder 60/40 (Leaded)", "Sn60Pb40", 0.22],
  ["Tin", "Sn", 0.23], ["Lead", "Pb", 0.27], ["2xxx series Al alloy", "AlCu4Mg", 0.37], ["Cast iron", "Fe-C-Si", 0.38], ["Carbon steel", "Fe–C", 0.43], ["Aluminium, chromated", "Al-Chromate", 0.50],
  ["Aluminium, pure, passive", "Al", 0.52], ["Cadmium", "Cd", 0.53], ["Iron", "Fe", 0.535], ["Chrome, passive", "Cr", 0.63], ["Zinc", "Zn", 0.83], ["Steel, zinc-plated", "Fe-Zn", 0.83],
  ["Manganese", "Mn", 0.90], ["Magnesium", "Mg", 1.38]];
const kiRound = (v: number): number => (v < 0 ? -Math.round(-v) : Math.round(v));
/** PANEL_GALVANIC_CORROSION::fillTable's cell for row a, column b: text, background and text colour (r,g,b). */
export function corrosionCell(a: number, b: number, thresholdMv: number): { text: string; bg: [number, number, number]; fg: [number, number, number] } {
  const diff = a - b, mv = diff * 1000;
  const text = mv.toFixed(0);
  let bg: [number, number, number];
  if (diff === 0) bg = [193, 231, 255];
  else if (kiRound(Math.abs(mv)) > thresholdMv) {
    const t = kiRound(Math.abs(diff * 99));
    bg = diff > 0 ? [226 - t, 226 - t, 246 - t] : [255 - t, 222 - t, 199 - t];
  } else bg = [122, 166, 194];
  const lum = 0.2126 * bg[0] + 0.7152 * bg[1] + 0.0722 * bg[2];
  return { text, bg, fg: lum < 140 ? [255, 255, 255] : [0, 0, 0] };
}

// ---------------------------------------------------------------------------------------------- Electrical spacing
export const IPC2221_COLS = ["B1", "B2", "B3", "B4", "B5", "A6", "A7", "A8"];
export const IPC2221_ROWS = ["0 .. 15 V", "16 .. 30 V", "31 .. 50 V", "51 .. 100 V", "101 .. 150 V", "151 .. 170 V", "171 .. 250 V", "251 .. 300 V", "301 .. 500 V", " > 500 V"];
/** clist, in mm; the last row is the per-volt increment above 500 V */
export const IPC2221_CLIST: number[][] = [
  [0.05, 0.1, 0.1, 0.075, 0.075, 0.13, 0.13, 0.13], [0.05, 0.1, 0.1, 0.075, 0.075, 0.13, 0.25, 0.25], [0.1, 0.64, 0.64, 0.3, 0.13, 0.13, 0.4, 0.8],
  [0.1, 0.64, 1.5, 0.3, 0.13, 0.13, 0.5, 1], [0.2, 0.64, 3.2, 0.8, 0.4, 0.4, 0.8, 1.6], [0.2, 1.25, 3.2, 0.8, 0.4, 0.4, 0.8, 1.6], [0.2, 1.25, 6.4, 0.8, 0.4, 0.4, 0.8, 1.6],
  [0.2, 1.25, 12.5, 0.8, 0.4, 0.4, 0.8, 1.6], [0.25, 2.5, 12.5, 1.6, 0.8, 0.8, 1.5, 3], [0.0025, 0.005, 0.025, 0.00305, 0.00305, 0.00305, 0.00305, 0.0061]];
/** PANEL_ELECTRICAL_SPACING_IPC2221::ElectricalSpacingUpdateData: the voltage text written back and the grid's cells.
 *  unitScale is the selected length unit in metres (UNIT_MM = 1e-3). */
export function ipc2221Table(voltageText: string, unitScale: number): { voltage: string; cells: string[][] } {
  let voltage = 500.0;
  if (voltageText !== "") voltage = doubleFromString(voltageText);
  if (voltage < 500.0) voltage = 500.0;
  const cells = IPC2221_CLIST.slice(0, -1).map((r) => r.map((v) => fmtGP(v * 1e-3 / unitScale)));
  const last = IPC2221_CLIST[8].map((s, j) => fmtGP((s * 1e-3 + IPC2221_CLIST[9][j] * 1e-3 * (voltage - 500.0)) / unitScale));
  return { voltage: fmtGP(voltage), cells: [...cells, last] };
}

// ---------------------------------------------------------------------------------------------- E-series grids
/** populateE112Tree / populateE2496Tree: each cell's text and row span ([row][col], null where a span covers it). */
export interface ECell { text: string; span: number }
export function eSeriesGrid112(): (ECell | null | undefined)[][] {
  const e12 = eSeries(12), g: (ECell | null | undefined)[][] = Array.from({ length: 12 }, () => new Array(4).fill(undefined));
  const put = (r: number, c: number, text: string, span: number): void => { g[r][c] = { text, span }; for (let k = 1; k < span; k++) g[r + k][c] = null; };
  put(0, 0, String(e12[0]), 12);
  e12.forEach((v, row) => { if (row % 4 === 0) put(row, 1, String(v), 4); if (row % 2 === 0) put(row, 2, String(v), 2); put(row, 3, String(v), 1); });
  return g;
}
export function eSeriesGrid2496(): (ECell | null | undefined)[][] {
  const stripes = 4, h = 96 / stripes, e24 = eSeries(24), e96 = eSeries(96);
  const g: (ECell | null | undefined)[][] = Array.from({ length: h }, () => new Array(stripes * 4 - 1).fill(undefined));
  const put = (r: number, c: number, text: string, span: number): void => { g[r][c] = { text, span }; for (let k = 1; k < span; k++) g[r + k][c] = null; };
  e24.forEach((v, idx) => put((idx * 4) % h, Math.floor((idx * 4) / h) * 4, String(v), 4));
  e96.forEach((v, idx) => { const row = idx % h, off = Math.floor(idx / h) * 4; if (row % 2 === 0) put(row, off + 1, String(v), 2); put(row, off + 2, String(v), 1); });
  return g;
}
