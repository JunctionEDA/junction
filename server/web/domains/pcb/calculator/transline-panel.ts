// calculator/transline-panel.ts — the Transmission Lines page of KiCad's calculator without its widgets:
//   TRANSLINE_IDENT / TRANSLINE_PRM      pcb_calculator/transline_ident.cpp (the parameter list of each line type)
//   TRANSLINE (the *_UI classes)          pcb_calculator/transline/*.cpp (getProperties, checkProperties, analyze,
//                                         synthesize, showAnalyze/showSynthesize/show_results)
//   PANEL_TRANSLINE                       calculator_panels/panel_transline.cpp, transline_dlg_funct.cpp and
//                                         params_read_write.cpp (TranslineTypeSelection, TransfDlgDataToTranslineParams,
//                                         GetPrmValue / SetPrmValue / SetResult / IsPrmSelected, Reset)
// The page (calculator/index.ts) draws the slots this model holds; every number is formatted as the C++ does ("%g").
import { COAX, COPLANAR, COUPLED_MICROSTRIP, COUPLED_STRIPLINE, MICROSTRIP, RECTWAVEGUIDE, STRIPLINE, SYNTHESIZE_OPTS, TCP, TRANSLINE_CALCULATION_BASE, TRANSLINE_STATUS, TWISTEDPAIR, MU0, type TranslineResults } from "./transline";
import { fmtG } from "./model";

/** transline.h PRMS_ID, then EXTRA_PRMS_ID (EXTRA_PRMS_START = DUMMY_PRM - 1, so SIGMA_PRM == DUMMY_PRM) */
export enum PRM {
  UNKNOWN = -1, EPSILONR, TAND, RHO, H, TWISTEDPAIR_TWIST, H_T, STRIPLINE_A, T, ROUGH, MUR, TWISTEDPAIR_EPSILONR_ENV, MURC, FREQUENCY,
  Z0, Z0_E, Z0_O, ANG_L, PHYS_WIDTH, PHYS_DIAM_IN, PHYS_S, PHYS_DIAM_OUT, PHYS_LEN, DUMMY,
}
export enum XPRM {
  SIGMA = PRM.DUMMY, SKIN_DEPTH, LOSS_DIELECTRIC, LOSS_CONDUCTOR, CUTOFF_FREQUENCY, EPSILON_EFF, DIELECTRIC_MODEL, EPSILONR_SPEC_FREQ,
  SOLDERMASK_PRESENT, SOLDERMASK_THICKNESS, SOLDERMASK_EPSILONR, SOLDERMASK_TAND, SOLDERMASK_FILLS_GAPS, COUNT,
}
/** transline.h TRANSLINE_OK / _WARNING / _ERROR: the field background (okCol, warnCol (1,1,0.57), errCol (1,0.63,0.63)) */
export type ErrLevel = 0 | 1 | 2;
export enum PRM_TYPE { SUBS, PHYS, ELEC, FREQUENCY }
/** transline_ident.h TRANSLINE_TYPE_ID, in the radio box order */
export enum TL_TYPE { MICROSTRIP, C_MICROSTRIP, STRIPLINE, C_STRIPLINE, CPW, GROUNDED_CPW, RECTWAVEGUIDE, COAX, TWISTEDPAIR, END }
/** panel_transline_base.cpp m_TranslineSelectionChoices */
export const TL_TYPE_NAMES = ["Microstrip Line", "Coupled Microstrip Line", "Stripline", "Coupled Stripline", "Coplanar wave guide", "Coplanar wave guide w/ ground plane",
  "Rectangular Waveguide", "Coaxial Line", "Twisted Pair"];

/** units_scales.h, and the UNIT_SELECTOR_* choices of each slot (widgets/unit_selector.cpp) */
const UNIT_DEGREE = Math.PI / 180.0;
export type UnitKind = "len" | "resistor" | "angle" | "frequency" | null;
export const UNIT_CHOICES: Record<Exclude<UnitKind, null>, [string, number][]> = {
  len: [["mm", 1e-3], ["um", 1e-6], ["cm", 1e-2], ["mil", 1e-5 * 2.54], ["inch", 1e-2 * 2.54]],
  resistor: [["Ω", 1.0], ["kΩ", 1e3]],
  angle: [["rad", 1.0], ["deg", UNIT_DEGREE]],
  frequency: [["GHz", 1e9], ["MHz", 1e6], ["kHz", 1e3], ["Hz", 1.0]],
};

/** TRANSLINE_PRM */
export interface TranslinePrm {
  type: PRM_TYPE; id: PRM; key: string; label: string; tip: string; value: number; defaultValue: number; convUnit: boolean; defaultUnit: number;
  unitSelection: number; normalized: number; slot: Slot | null; unitSlot: Slot | null;
}
function P(type: PRM_TYPE, id: PRM, key = "", label = "", tip = "", value = 0, convUnit = false, defaultUnit = 0): TranslinePrm {
  return { type, id, key, label, tip, value, defaultValue: value, convUnit, defaultUnit, unitSelection: 0, normalized: 0, slot: null, unitSlot: null };
}

/** One of the panel's value rows: its label, tooltip, text, enabled state, unit choice (when the row has one) and background. */
export interface Slot { label: string; tip: string; value: string; enabled: boolean; unitKind: UnitKind; unitShown: boolean; unitEnabled: boolean; unitSel: number; bg: ErrLevel }
const slot = (label: string, unitKind: UnitKind): Slot => ({ label, tip: "", value: "", enabled: true, unitKind, unitShown: unitKind !== null, unitEnabled: unitKind !== null, unitSel: 0, bg: 0 });

/** The C++ classes the *_UI wrappers hold (m_calc) */
type Calc = MICROSTRIP | COUPLED_MICROSTRIP | STRIPLINE | COUPLED_STRIPLINE | COPLANAR | RECTWAVEGUIDE | COAX | TWISTEDPAIR;

/** TRANSLINE_IDENT: one line type, its calculator, its parameters and its result labels. */
export class TranslineIdent {
  prms: TranslinePrm[] = []; messages: string[] = []; bitmap = ""; hasPrmSelection = false; name = ""; calc: Calc;
  /** TRANSLINE::m_parameters */
  m_parameters = new Array<number>(XPRM.COUNT).fill(0);
  constructor(readonly type: TL_TYPE) {
    const S = PRM_TYPE.SUBS, PH = PRM_TYPE.PHYS, E = PRM_TYPE.ELEC;
    const coverHeightToolTip = "Height from substrate top to grounded cover. Leave at the large default value for no cover.";
    const add = (p: TranslinePrm): void => { this.prms.push(p); };
    add(P(S, PRM.EPSILONR, "Er", "εr", "Substrate relative permittivity (dielectric constant)", 4.5, false));
    add(P(S, PRM.TAND, "TanD", "tan δ", "Dielectric loss (dissipation factor)", 2e-2, false));
    add(P(S, PRM.RHO, "Rho", "ρ", "Electrical resistivity or specific electrical resistance of conductor (ohm*meter)", 1.72e-8, false));
    add(P(PRM_TYPE.FREQUENCY, PRM.FREQUENCY, "Frequency", "Frequency", "Frequency of the input signal", 1.0, true));
    const effEr = "Effective εr:", W = (v = 0.2): TranslinePrm => P(PH, PRM.PHYS_WIDTH, "W", "W", "Line width", v, true);
    const H = (): TranslinePrm => P(S, PRM.H, "H", "H", "Height of substrate", 0.2, true), T = (): TranslinePrm => P(S, PRM.T, "T", "T", "Strip thickness", 0.035, true);
    const MURC = (key = "mu Rel C", label = "μ(conductor)"): TranslinePrm => P(S, PRM.MURC, key, label, "Relative permeability (mu) of conductor", 1, false);
    const GAP = (): TranslinePrm => P(PH, PRM.PHYS_S, "S", "S", "Gap width", 0.2, true), LEN = (tip = "Line length"): TranslinePrm => P(PH, PRM.PHYS_LEN, "L", "L", tip, 50.0, true);
    const Z0 = (v = 50.0): TranslinePrm => P(E, PRM.Z0, "Z0", "Z0", "Characteristic impedance", v, true), DUMMY = (): TranslinePrm => P(E, PRM.DUMMY);
    const ANG = (): TranslinePrm => P(E, PRM.ANG_L, "Ang_l", "Ang_l", "Electrical length", 0.0, true);
    const ROUGH = (): TranslinePrm => P(S, PRM.ROUGH, "Rough", "Roughness", "Conductor roughness", 0.0, true);
    const ZE = (): TranslinePrm => P(E, PRM.Z0_E, "Zeven", "Zeven", "Even mode impedance (lines driven by common voltages)", 50.0, true);
    const ZO = (): TranslinePrm => P(E, PRM.Z0_O, "Zodd", "Zodd", "Odd mode impedance (lines driven by opposite (differential) voltages)", 50.0, true);
    const DIN = (): TranslinePrm => P(PH, PRM.PHYS_DIAM_IN, "Din", "Din", "Inner diameter (conductor)", 1.0, true);
    const DOUT = (): TranslinePrm => P(PH, PRM.PHYS_DIAM_OUT, "Dout", "Dout", "Outer diameter (insulator)", 8.0, true);
    const MURI = (): TranslinePrm => P(S, PRM.MUR, "mu Rel I", "μ(insulator)", "Relative permeability (mu) of insulator", 1, false);
    const single = ["Unit propagation delay:", "Conductor losses:", "Dielectric losses:", "Skin depth:"];
    switch (type) {
      case TL_TYPE.MICROSTRIP:
        this.calc = new MICROSTRIP(); this.name = "MicroStrip"; this.bitmap = "microstrip";
        this.messages = [effEr, ...single];
        add(H()); add(P(S, PRM.H_T, "H_t", "H(top)", coverHeightToolTip, 1e20, true)); add(T()); add(ROUGH());
        add(P(S, PRM.MUR, "mu Rel S", "μr (substrate)", "Relative permeability (mu) of substrate", 1, false)); add(MURC("mu Rel C", "μr (conductor)"));
        add(W()); add(LEN()); add(Z0()); add(DUMMY()); add(ANG());
        break;
      case TL_TYPE.CPW: case TL_TYPE.GROUNDED_CPW:
        this.calc = new COPLANAR(); this.name = type === TL_TYPE.CPW ? "CoPlanar" : "GrCoPlanar"; this.bitmap = type === TL_TYPE.CPW ? "cpw" : "cpw_back"; this.hasPrmSelection = true;
        this.messages = [effEr, ...single];
        add(H()); add(T()); add(MURC()); add(W()); add(GAP()); add(LEN()); add(Z0()); add(DUMMY()); add(ANG());
        break;
      case TL_TYPE.RECTWAVEGUIDE:
        this.calc = new RECTWAVEGUIDE(); this.name = "RectWaveGuide"; this.bitmap = "rectwaveguide"; this.hasPrmSelection = true;
        this.messages = ["ZF(H10) = Ey / Hx:", effEr, "Conductor losses:", "Dielectric losses:", "TE-modes:", "TM-modes:"];
        add(MURI()); add(MURC());
        add(P(PH, PRM.PHYS_WIDTH, "a", "a", "Width of waveguide", 10.0, true)); add(P(PH, PRM.PHYS_S, "b", "b", "Height of waveguide", 5.0, true)); add(LEN("Waveguide length"));
        add(Z0()); add(DUMMY()); add(ANG());
        break;
      case TL_TYPE.COAX:
        this.calc = new COAX(); this.name = "Coax"; this.bitmap = "coax"; this.hasPrmSelection = true;
        this.messages = [effEr, "Conductor losses:", "Dielectric losses:", "TE-modes:", "TM-modes:"];
        add(MURI()); add(MURC()); add(DIN()); add(DOUT()); add(LEN()); add(Z0()); add(DUMMY()); add(ANG());
        break;
      case TL_TYPE.C_MICROSTRIP:
        this.calc = new COUPLED_MICROSTRIP(); this.name = "Coupled_MicroStrip"; this.bitmap = "c_microstrip"; this.hasPrmSelection = true;
        this.messages = ["Effective εr (even):", "Effective εr (odd):", "Unit propagation delay (even):", "Unit propagation delay (odd):", "Conductor losses (even):",
          "Conductor losses (odd):", "Dielectric losses (even):", "Dielectric losses (odd):", "Skin depth:", "Differential Impedance (Zd):"];
        add(H()); add(P(S, PRM.H_T, "H_t", "H_t", coverHeightToolTip, 1e20, true)); add(T()); add(ROUGH()); add(MURC("mu rel C"));
        add(W()); add(GAP()); add(LEN()); add(ZE()); add(ZO()); add(ANG());
        break;
      case TL_TYPE.C_STRIPLINE:
        this.calc = new COUPLED_STRIPLINE(); this.name = "Coupled_Stripline"; this.bitmap = "coupled_stripline"; this.hasPrmSelection = true;
        this.messages = ["Effective εr (even):", "Effective εr (odd):", "Unit propagation delay (even):", "Unit propagation delay (odd):", "Skin depth:",
          "Differential Impedance (Zd):", "Common-mode Impedance (Zcomm):", "Coupling coefficient (kc):"];
        add(H()); add(P(S, PRM.STRIPLINE_A, "a", "a", "Distance from track to closest ground plane (default: centered)", 0.0, true)); add(T()); add(MURC("mu rel C"));
        add(W()); add(GAP()); add(LEN()); add(ZE()); add(ZO()); add(ANG());
        break;
      case TL_TYPE.STRIPLINE:
        this.calc = new STRIPLINE(); this.name = "StripLine"; this.bitmap = "stripline";
        this.messages = [effEr, ...single];
        add(H()); add(P(S, PRM.STRIPLINE_A, "a", "a", "Distance between strip and top metal", 0.2, true)); add(T()); add(MURC());
        add(W()); add(LEN()); add(Z0(50)); add(DUMMY()); add(ANG());
        break;
      default:
        this.calc = new TWISTEDPAIR(); this.name = "TwistedPair"; this.bitmap = "twistedpair"; this.hasPrmSelection = true;
        this.messages = [effEr, "Conductor losses:", "Dielectric losses:", "Skin depth:"];
        add(P(S, PRM.TWISTEDPAIR_TWIST, "Twists", "Twists", "Number of twists per length", 0.0, false)); add(MURC());
        add(P(S, PRM.TWISTEDPAIR_EPSILONR_ENV, "ErEnv", "εr(environment)", "Relative permittivity of environment", 1, false));
        add(DIN()); add(DOUT()); add(LEN("Cable length")); add(Z0()); add(DUMMY()); add(ANG());
        break;
    }
    this.init();
  }
  /** TRANSLINE::Init */
  init(): void {
    this.m_parameters.fill(0);
    this.m_parameters[XPRM.DIELECTRIC_MODEL] = 0.0; this.m_parameters[XPRM.EPSILONR_SPEC_FREQ] = 1.0e9;
    this.m_parameters[XPRM.SOLDERMASK_PRESENT] = 0.0; this.m_parameters[XPRM.SOLDERMASK_THICKNESS] = 20.0e-6; this.m_parameters[XPRM.SOLDERMASK_EPSILONR] = 3.5;
    this.m_parameters[XPRM.SOLDERMASK_TAND] = 0.025; this.m_parameters[XPRM.SOLDERMASK_FILLS_GAPS] = 1.0;
  }
}

const MSG_CNT_MAX = 10;
/** TRANSLINE::convertParameterStatusCode */
const cv = (s: TRANSLINE_STATUS): ErrLevel => (s === TRANSLINE_STATUS.WARNING ? 1 : s === TRANSLINE_STATUS.TS_ERROR ? 2 : 0);
/** results[KEY] of an std::unordered_map: a missing key reads { 0, OK } */
const R = (r: TranslineResults, p: TCP): [number, TRANSLINE_STATUS] => r.get(p) ?? [0, TRANSLINE_STATUS.OK];
/** DoubleFromString (pcb_calculator_utils.cpp): "," as the decimal point, NaN when it is not a number */
export function doubleFromString(s: string): number {
  const t = s.trim().replace(/,/g, ".");
  const m = /^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?/.exec(t);
  return m ? Number(m[0]) : NaN;
}

/** PANEL_TRANSLINE's state: the radio box, the value rows, the results and the panel-level selections. */
export class TranslinePanel {
  idents = Array.from({ length: TL_TYPE.END }, (_, i) => new TranslineIdent(i));
  currType = TL_TYPE.MICROSTRIP;
  /** m_EpsilonR / m_TanD / m_Rho and the six other substrate rows (prm4..prm9) */
  substrate: Slot[] = [slot("Er:", null), slot("Tan delta:", null), slot("Rho:", null), slot("H:", "len"), slot("H_t:", "len"), slot("T:", "len"), slot("Rough:", "len"), slot("Insulator mu:", "len"), slot("Conductor mu:", "len")];
  phys: Slot[] = [slot("dummy", "len"), slot("dummy", "len"), slot("dummy", "len")];
  elec: Slot[] = [slot("Z:", "resistor"), slot("Z:", "resistor"), slot("Angle:", "angle")];
  freq: Slot[] = [slot("Frequency:", "frequency")];
  /** m_left_messageN / m_MessageN */
  leftMessages = new Array<string>(MSG_CNT_MAX).fill("dummy"); messages = new Array<string>(MSG_CNT_MAX).fill("dummy");
  radio1 = true; radio2 = false; radioShown = false;
  dielectricModel = 0; specFrequency = "1"; specFrequencyUnit = 0;
  soldermaskPresent = false; soldermaskThickness = "20"; soldermaskEpsilonR = "3.5"; soldermaskTanD = "0.025"; soldermaskFillsGaps = true;
  soldermaskShown = false; fillsGapsShown = false; zoddZevenShown = false;
  constructor(type = TL_TYPE.MICROSTRIP) { this.TranslineTypeSelection(type); }
  get ident(): TranslineIdent { return this.idents[this.currType]; }
  /** UpdateSpecFrequencyEnable */
  specFrequencyEnabled(): boolean { return this.dielectricModel === 1; }
  /** updateSoldermaskEnables: [mask rows, fills-gaps] enabled */
  soldermaskEnables(): [boolean, boolean] { const present = this.soldermaskShown && this.soldermaskPresent; return [present, present && this.fillsGapsShown]; }

  /** TranslineTypeSelection */
  TranslineTypeSelection(aType: TL_TYPE): void {
    if (aType < 0 || aType >= TL_TYPE.END) aType = TL_TYPE.MICROSTRIP;
    this.currType = aType;
    this.zoddZevenShown = aType === TL_TYPE.C_MICROSTRIP || aType === TL_TYPE.C_STRIPLINE;
    this.soldermaskShown = aType === TL_TYPE.MICROSTRIP || aType === TL_TYPE.C_MICROSTRIP || aType === TL_TYPE.CPW || aType === TL_TYPE.GROUNDED_CPW;
    this.fillsGapsShown = this.soldermaskShown && (aType === TL_TYPE.CPW || aType === TL_TYPE.GROUNDED_CPW);
    const tr = this.ident;
    this.radioShown = tr.hasPrmSelection;
    let jj = 0;
    for (; jj < tr.messages.length && jj < MSG_CNT_MAX; jj++) { this.leftMessages[jj] = tr.messages[jj]; this.messages[jj] = ""; }
    for (; jj < MSG_CNT_MAX; jj++) { this.leftMessages[jj] = ""; this.messages[jj] = ""; }
    const groups: Record<PRM_TYPE, Slot[]> = { [PRM_TYPE.SUBS]: this.substrate, [PRM_TYPE.PHYS]: this.phys, [PRM_TYPE.ELEC]: this.elec, [PRM_TYPE.FREQUENCY]: this.freq };
    const idx: Record<PRM_TYPE, number> = { [PRM_TYPE.SUBS]: 0, [PRM_TYPE.PHYS]: 0, [PRM_TYPE.ELEC]: 0, [PRM_TYPE.FREQUENCY]: 0 };
    for (const prm of tr.prms) {
      const data = groups[prm.type][idx[prm.type]++];
      data.tip = prm.tip;
      data.label = prm.label !== "" ? prm.label + ":" : "";
      prm.slot = data;
      if (prm.id !== PRM.DUMMY) { data.value = fmtG(prm.value); data.enabled = true; } else { data.value = ""; data.enabled = false; }
      data.bg = 0;
      prm.unitSlot = prm.convUnit ? data : null;
      if (data.unitKind) { data.unitShown = prm.convUnit; data.unitEnabled = prm.convUnit; data.unitSel = prm.unitSelection; }
    }
    for (const t of [PRM_TYPE.SUBS, PRM_TYPE.PHYS, PRM_TYPE.ELEC, PRM_TYPE.FREQUENCY]) {
      for (let i = idx[t]; i < groups[t].length; i++) {
        const d = groups[t][i];
        d.label = ""; d.tip = ""; d.value = ""; d.enabled = false; d.bg = 0;
        if (d.unitKind) { d.unitShown = false; d.unitEnabled = false; d.unitSel = 0; }
      }
    }
  }
  private unitScale(s: Slot | null): number { return s && s.unitKind ? UNIT_CHOICES[s.unitKind][s.unitSel]?.[1] ?? 1.0 : 1.0; }
  /** TransfDlgDataToTranslineParams */
  TransfDlgDataToTranslineParams(): void {
    const tr = this.ident;
    for (const prm of tr.prms) {
      let value = doubleFromString(prm.slot ? prm.slot.value : "");
      prm.value = value;
      if (prm.unitSlot) { prm.unitSelection = prm.unitSlot.unitSel; value *= this.unitScale(prm.unitSlot); }
      prm.normalized = value;
    }
    const m = tr.m_parameters;
    m[XPRM.DIELECTRIC_MODEL] = this.dielectricModel;
    const fSpec = doubleFromString(this.specFrequency) * (UNIT_CHOICES.frequency[this.specFrequencyUnit]?.[1] ?? 1.0);
    if (Number.isFinite(fSpec) && fSpec > 0.0) m[XPRM.EPSILONR_SPEC_FREQ] = fSpec;
    m[XPRM.SOLDERMASK_PRESENT] = this.soldermaskPresent ? 1.0 : 0.0;
    m[XPRM.SOLDERMASK_THICKNESS] = doubleFromString(this.soldermaskThickness) * 1.0e-6;
    m[XPRM.SOLDERMASK_EPSILONR] = doubleFromString(this.soldermaskEpsilonR);
    m[XPRM.SOLDERMASK_TAND] = doubleFromString(this.soldermaskTanD);
    m[XPRM.SOLDERMASK_FILLS_GAPS] = this.soldermaskFillsGaps ? 1.0 : 0.0;
  }
  /** OnTranslineSelection */
  select(aType: TL_TYPE): void { this.TransfDlgDataToTranslineParams(); this.TranslineTypeSelection(aType); }
  /** OnTransLineResetButtonClick */
  reset(): void {
    for (const prm of this.ident.prms) { prm.value = prm.defaultValue; if (prm.unitSlot) prm.unitSelection = prm.defaultUnit; }
    this.TranslineTypeSelection(this.currType);
  }
  /** OnTranslineAnalyse / OnTranslineSynthetize -> TRANSLINE::analyze / synthesize */
  analyze(): void { this.TransfDlgDataToTranslineParams(); this.run(false); }
  synthesize(): void { this.TransfDlgDataToTranslineParams(); this.run(true); }

  // ---- params_read_write.cpp
  /** GetPrmValue: the normalised value, 1.0 for a parameter the line type does not have */
  GetPrmValue(id: PRM): number { for (const p of this.ident.prms) if (p.id === id) return p.normalized; return 1.0; }
  /** SetPrmValue: shown in the field's unit as "%g" */
  SetPrmValue(id: PRM, v: number): void {
    for (const p of this.ident.prms) {
      if (p.id === id) { p.normalized = v; p.value = v * (p.unitSlot && p.convUnit ? 1.0 / this.unitScale(p.unitSlot) : 1.0); if (p.slot) p.slot.value = fmtG(p.value); return; }
    }
  }
  SetPrmBgColor(id: PRM, level: ErrLevel): void { for (const p of this.ident.prms) if (p.id === id) { if (p.slot) p.slot.bg = level; return; } }
  SetResult(line: number, text: string): void { this.messages[Math.max(0, Math.min(MSG_CNT_MAX - 1, line))] = text; }
  /** SetResultInDialog( line, value, text ): "%g " then the unit */
  SetResultValue(line: number, v: number, unit: string): void { this.SetResult(line, `${fmtG(v)} ${unit}`); }
  /** IsPrmSelected: the width or inner diameter is radio 1, the gap or outer diameter radio 2 */
  IsPrmSelected(id: PRM): boolean {
    if (id === PRM.PHYS_WIDTH || id === PRM.PHYS_DIAM_IN) return this.radio1;
    if (id === PRM.PHYS_S || id === PRM.PHYS_DIAM_OUT) return this.radio2;
    return false;
  }

  // ---- transline.cpp (TRANSLINE) and the *_UI classes
  private setErr(id: PRM, s: TRANSLINE_STATUS): void { this.SetPrmBgColor(id, cv(s)); }
  /** TRANSLINE::getProperties then the line type's own getProperties */
  private getProperties(): void {
    const tr = this.ident, m = tr.m_parameters;
    for (let i = 0; i < PRM.DUMMY; ++i) { m[i] = this.GetPrmValue(i); this.SetPrmBgColor(i, 0); }
    m[XPRM.SIGMA] = 1.0 / this.GetPrmValue(PRM.RHO);
    m[XPRM.EPSILON_EFF] = 1.0;
    m[XPRM.SKIN_DEPTH] = 1.0 / Math.sqrt(Math.PI * m[PRM.FREQUENCY] * m[PRM.MURC] * MU0 * m[XPRM.SIGMA]);
    const c = tr.calc as TRANSLINE_CALCULATION_BASE, set = (p: TCP, v: number): void => c.SetParameter(p, v);
    const mask = (fills: boolean): void => {
      set(TCP.SOLDERMASK_PRESENT, m[XPRM.SOLDERMASK_PRESENT]); set(TCP.SOLDERMASK_THICKNESS, m[XPRM.SOLDERMASK_THICKNESS]);
      set(TCP.SOLDERMASK_EPSILONR, m[XPRM.SOLDERMASK_EPSILONR]); set(TCP.SOLDERMASK_TAND, m[XPRM.SOLDERMASK_TAND]);
      if (fills) set(TCP.SOLDERMASK_FILLS_GAPS, m[XPRM.SOLDERMASK_FILLS_GAPS]);
    };
    const ds = (): void => { set(TCP.DIELECTRIC_MODEL_SEL, m[XPRM.DIELECTRIC_MODEL]); set(TCP.EPSILONR_SPEC_FREQ, m[XPRM.EPSILONR_SPEC_FREQ]); };
    switch (tr.type) {
      case TL_TYPE.MICROSTRIP:
        set(TCP.SIGMA, m[XPRM.SIGMA]); set(TCP.EPSILON_EFF, m[XPRM.EPSILON_EFF]); set(TCP.SKIN_DEPTH, m[XPRM.SKIN_DEPTH]); set(TCP.EPSILONR, m[PRM.EPSILONR]); ds(); mask(false);
        set(TCP.H_T, m[PRM.H_T]); set(TCP.H, m[PRM.H]); set(TCP.PHYS_WIDTH, m[PRM.PHYS_WIDTH]); set(TCP.T, m[PRM.T]); set(TCP.Z0, m[PRM.Z0]); set(TCP.FREQUENCY, m[PRM.FREQUENCY]);
        set(TCP.ROUGH, m[PRM.ROUGH]); set(TCP.TAND, m[PRM.TAND]); set(TCP.PHYS_LEN, m[PRM.PHYS_LEN]); set(TCP.MUR, m[PRM.MUR]); set(TCP.MURC, m[PRM.MURC]); set(TCP.ANG_L, m[PRM.ANG_L]);
        break;
      case TL_TYPE.C_MICROSTRIP:
        set(TCP.Z0_E, m[PRM.Z0_E]); set(TCP.Z0_O, m[PRM.Z0_O]); set(TCP.EPSILONR, m[PRM.EPSILONR]); ds(); mask(false);
        set(TCP.PHYS_WIDTH, m[PRM.PHYS_WIDTH]); set(TCP.PHYS_LEN, m[PRM.PHYS_LEN]); set(TCP.PHYS_S, m[PRM.PHYS_S]); set(TCP.H, m[PRM.H]); set(TCP.T, m[PRM.T]); set(TCP.H_T, m[PRM.H_T]);
        set(TCP.FREQUENCY, m[PRM.FREQUENCY]); set(TCP.MURC, m[PRM.MURC]); set(TCP.SKIN_DEPTH, m[XPRM.SKIN_DEPTH]); set(TCP.SIGMA, m[XPRM.SIGMA]); set(TCP.ROUGH, m[PRM.ROUGH]);
        set(TCP.TAND, m[PRM.TAND]); set(TCP.ANG_L, m[PRM.ANG_L]);
        break;
      case TL_TYPE.STRIPLINE:
        set(TCP.SKIN_DEPTH, m[XPRM.SKIN_DEPTH]); set(TCP.EPSILONR, m[PRM.EPSILONR]); ds(); set(TCP.T, m[PRM.T]); set(TCP.STRIPLINE_A, m[PRM.STRIPLINE_A]); set(TCP.H, m[PRM.H]);
        set(TCP.Z0, m[PRM.Z0]); set(TCP.PHYS_LEN, m[PRM.PHYS_LEN]); set(TCP.FREQUENCY, m[PRM.FREQUENCY]); set(TCP.TAND, m[PRM.TAND]); set(TCP.PHYS_WIDTH, m[PRM.PHYS_WIDTH]);
        set(TCP.ANG_L, m[PRM.ANG_L]); set(TCP.SIGMA, m[XPRM.SIGMA]); set(TCP.MURC, m[PRM.MURC]);
        break;
      case TL_TYPE.C_STRIPLINE:
        set(TCP.Z0_E, m[PRM.Z0_E]); set(TCP.Z0_O, m[PRM.Z0_O]); set(TCP.EPSILONR, m[PRM.EPSILONR]); ds(); set(TCP.PHYS_WIDTH, m[PRM.PHYS_WIDTH]); set(TCP.PHYS_LEN, m[PRM.PHYS_LEN]);
        set(TCP.PHYS_S, m[PRM.PHYS_S]); set(TCP.H, m[PRM.H]); set(TCP.STRIPLINE_A, m[PRM.STRIPLINE_A]); set(TCP.T, m[PRM.T]); set(TCP.FREQUENCY, m[PRM.FREQUENCY]); set(TCP.MUR, m[PRM.MUR]);
        set(TCP.MURC, m[PRM.MURC]); set(TCP.SKIN_DEPTH, m[XPRM.SKIN_DEPTH]); set(TCP.SIGMA, m[XPRM.SIGMA]); set(TCP.TAND, m[PRM.TAND]); set(TCP.ROUGH, m[PRM.ROUGH]); set(TCP.ANG_L, m[PRM.ANG_L]);
        break;
      case TL_TYPE.CPW: case TL_TYPE.GROUNDED_CPW:
        set(TCP.EPSILONR, m[PRM.EPSILONR]); ds(); mask(true); set(TCP.TAND, m[PRM.TAND]); set(TCP.SIGMA, m[XPRM.SIGMA]); set(TCP.MURC, m[PRM.MURC]); set(TCP.PHYS_WIDTH, m[PRM.PHYS_WIDTH]);
        set(TCP.PHYS_S, m[PRM.PHYS_S]); set(TCP.H, m[PRM.H]); set(TCP.T, m[PRM.T]); set(TCP.PHYS_LEN, m[PRM.PHYS_LEN]); set(TCP.FREQUENCY, m[PRM.FREQUENCY]); set(TCP.Z0, m[PRM.Z0]);
        set(TCP.ANG_L, m[PRM.ANG_L]); set(TCP.SKIN_DEPTH, m[XPRM.SKIN_DEPTH]); set(TCP.CPW_BACKMETAL, 0.0);
        if (this.IsPrmSelected(PRM.PHYS_WIDTH)) c.SetSynthesizeTarget(TCP.PHYS_WIDTH); else if (this.IsPrmSelected(PRM.PHYS_S)) c.SetSynthesizeTarget(TCP.PHYS_S);
        if (tr.type === TL_TYPE.GROUNDED_CPW) set(TCP.CPW_BACKMETAL, 1.0);   // GROUNDEDCOPLANAR_UI::getProperties
        break;
      case TL_TYPE.RECTWAVEGUIDE:
        set(TCP.EPSILONR, m[PRM.EPSILONR]); ds(); set(TCP.TAND, m[PRM.TAND]); set(TCP.SIGMA, m[XPRM.SIGMA]); set(TCP.MUR, m[PRM.MUR]); set(TCP.MURC, m[PRM.MURC]);
        set(TCP.PHYS_WIDTH, m[PRM.PHYS_WIDTH]); set(TCP.PHYS_S, m[PRM.PHYS_S]); set(TCP.PHYS_LEN, m[PRM.PHYS_LEN]); set(TCP.FREQUENCY, m[PRM.FREQUENCY]); set(TCP.Z0, m[PRM.Z0]); set(TCP.ANG_L, m[PRM.ANG_L]);
        if (this.IsPrmSelected(PRM.PHYS_WIDTH)) c.SetSynthesizeTarget(TCP.PHYS_WIDTH);
        break;
      case TL_TYPE.COAX:
        set(TCP.SIGMA, m[XPRM.SIGMA]); set(TCP.SKIN_DEPTH, m[XPRM.SKIN_DEPTH]); set(TCP.EPSILONR, m[PRM.EPSILONR]); ds(); set(TCP.TAND, m[PRM.TAND]);
        set(TCP.PHYS_DIAM_IN, m[PRM.PHYS_DIAM_IN]); set(TCP.PHYS_DIAM_OUT, m[PRM.PHYS_DIAM_OUT]); set(TCP.PHYS_LEN, m[PRM.PHYS_LEN]); set(TCP.MUR, m[PRM.MUR]); set(TCP.MURC, m[PRM.MURC]);
        set(TCP.FREQUENCY, m[PRM.FREQUENCY]); set(TCP.Z0, m[PRM.Z0]); set(TCP.ANG_L, m[PRM.ANG_L]);
        if (this.IsPrmSelected(PRM.PHYS_DIAM_IN)) c.SetSynthesizeTarget(TCP.PHYS_DIAM_IN); else if (this.IsPrmSelected(PRM.PHYS_DIAM_OUT)) c.SetSynthesizeTarget(TCP.PHYS_DIAM_OUT);
        break;
      default:
        set(TCP.EPSILONR, m[PRM.EPSILONR]); ds(); set(TCP.TAND, m[PRM.TAND]); set(TCP.SIGMA, m[XPRM.SIGMA]); set(TCP.MURC, m[PRM.MURC]); set(TCP.PHYS_DIAM_IN, m[PRM.PHYS_DIAM_IN]);
        set(TCP.PHYS_DIAM_OUT, m[PRM.PHYS_DIAM_OUT]); set(TCP.PHYS_LEN, m[PRM.PHYS_LEN]); set(TCP.FREQUENCY, m[PRM.FREQUENCY]); set(TCP.Z0, m[PRM.Z0]); set(TCP.ANG_L, m[PRM.ANG_L]);
        set(TCP.TWISTEDPAIR_TWIST, m[PRM.TWISTEDPAIR_TWIST]); set(TCP.TWISTEDPAIR_EPSILONR_ENV, m[PRM.TWISTEDPAIR_EPSILONR_ENV]);
        if (this.IsPrmSelected(PRM.PHYS_DIAM_IN)) c.SetSynthesizeTarget(TCP.PHYS_DIAM_IN); else if (this.IsPrmSelected(PRM.PHYS_DIAM_OUT)) c.SetSynthesizeTarget(TCP.PHYS_DIAM_OUT);
        break;
    }
  }
  /** TRANSLINE::checkProperties: the inputs outside their range turn yellow */
  private checkProperties(): void {
    const m = this.ident.m_parameters, fin = Number.isFinite, warn = (id: PRM): void => this.SetPrmBgColor(id, 1);
    if (!fin(m[PRM.EPSILONR]) || m[PRM.EPSILONR] <= 0) warn(PRM.EPSILONR);
    if (!fin(m[PRM.TAND]) || m[PRM.TAND] < 0) warn(PRM.TAND);
    if (!fin(m[PRM.RHO]) || m[PRM.RHO] < 0) warn(PRM.RHO);
    if (!fin(m[PRM.H]) || m[PRM.H] < 0) warn(PRM.H);
    if (!fin(m[PRM.TWISTEDPAIR_TWIST]) || m[PRM.TWISTEDPAIR_TWIST] < 0) warn(PRM.TWISTEDPAIR_TWIST);
    if (!fin(m[PRM.STRIPLINE_A]) || m[PRM.STRIPLINE_A] <= 0) warn(PRM.STRIPLINE_A);
    if (!fin(m[PRM.H_T]) || m[PRM.H_T] <= 0 || (fin(m[PRM.H]) && m[PRM.H] > 0 && fin(m[PRM.T]) && m[PRM.H_T] < (m[PRM.T] + 0.1 * m[PRM.H]))) warn(PRM.H_T);
    if (fin(m[PRM.STRIPLINE_A]) && m[PRM.STRIPLINE_A] > 0 && fin(m[PRM.H]) && m[PRM.H] > 0) { const aRatio = m[PRM.STRIPLINE_A] / m[PRM.H]; if (aRatio < 0.2 || aRatio > 0.8) warn(PRM.STRIPLINE_A); }
    if (fin(m[PRM.T]) && m[PRM.T] > 0 && fin(m[PRM.H]) && m[PRM.H] > 0 && (m[PRM.T] / m[PRM.H]) > 0.2) warn(PRM.T);
    if (!fin(m[PRM.MUR]) || m[PRM.MUR] < 0) warn(PRM.MUR);
    if (!fin(m[PRM.TWISTEDPAIR_EPSILONR_ENV]) || m[PRM.TWISTEDPAIR_EPSILONR_ENV] <= 0) warn(PRM.TWISTEDPAIR_EPSILONR_ENV);
    if (!fin(m[PRM.MURC]) || m[PRM.MURC] < 0) warn(PRM.MURC);
    if (!fin(m[PRM.FREQUENCY]) || m[PRM.FREQUENCY] <= 0) warn(PRM.FREQUENCY);
  }
  /** TRANSLINE::analyze / synthesize: getProperties, checkProperties, calc, show, show_results */
  private run(synth: boolean): void {
    this.getProperties(); this.checkProperties();
    const tr = this.ident, c = tr.calc;
    if (synth) c.Synthesize(SYNTHESIZE_OPTS.DEFAULT); else c.Analyse();
    const t = tr.type, sel = (id: PRM): boolean => this.IsPrmSelected(id);
    const res = (v: number, u: string, line: number): void => this.SetResultValue(line, v, u);
    switch (t) {
      case TL_TYPE.MICROSTRIP: {
        const r = synth ? c.GetSynthesisResults() : c.GetAnalysisResults();
        if (synth) { this.SetPrmValue(PRM.PHYS_WIDTH, R(r, TCP.PHYS_WIDTH)[0]); this.SetPrmValue(PRM.PHYS_LEN, R(r, TCP.PHYS_LEN)[0]); }
        this.SetPrmValue(PRM.Z0, R(r, TCP.Z0)[0]); this.SetPrmValue(PRM.ANG_L, R(r, TCP.ANG_L)[0]);
        res(R(r, TCP.EPSILON_EFF)[0], "", 0); res(R(r, TCP.UNIT_PROP_DELAY)[0], "ps/cm", 1); res(R(r, TCP.ATTEN_COND)[0], "dB", 2);
        res(R(r, TCP.ATTEN_DILECTRIC)[0], "dB", 3); res(R(r, TCP.SKIN_DEPTH)[0] / 1e-6, "µm", 4);
        for (const [p, q] of [[PRM.Z0, TCP.Z0], [PRM.ANG_L, TCP.ANG_L], [PRM.PHYS_LEN, TCP.PHYS_LEN], [PRM.PHYS_WIDTH, TCP.PHYS_WIDTH]] as const) this.setErr(p, R(r, q)[1]);
        break;
      }
      case TL_TYPE.C_MICROSTRIP: case TL_TYPE.C_STRIPLINE: {
        // C_MICROSTRIP::showSynthesize and C_STRIPLINE::showSynthesize read the analysis results for microstrip, the synthesis results for stripline
        const r = synth && t === TL_TYPE.C_STRIPLINE ? c.GetSynthesisResults() : c.GetAnalysisResults();
        if (synth) { this.SetPrmValue(PRM.PHYS_WIDTH, R(r, TCP.PHYS_WIDTH)[0]); this.SetPrmValue(PRM.PHYS_S, R(r, TCP.PHYS_S)[0]); this.SetPrmValue(PRM.PHYS_LEN, R(r, TCP.PHYS_LEN)[0]); }
        else { this.SetPrmValue(PRM.Z0_E, R(r, TCP.Z0_E)[0]); this.SetPrmValue(PRM.Z0_O, R(r, TCP.Z0_O)[0]); this.SetPrmValue(PRM.ANG_L, R(r, TCP.ANG_L)[0]); }
        res(R(r, TCP.EPSILON_EFF_EVEN)[0], "", 0); res(R(r, TCP.EPSILON_EFF_ODD)[0], "", 1);
        res(R(r, TCP.UNIT_PROP_DELAY_EVEN)[0], "ps/cm", 2); res(R(r, TCP.UNIT_PROP_DELAY_ODD)[0], "ps/cm", 3);
        if (t === TL_TYPE.C_MICROSTRIP) {
          res(R(r, TCP.ATTEN_COND_EVEN)[0], "dB", 4); res(R(r, TCP.ATTEN_COND_ODD)[0], "dB", 5); res(R(r, TCP.ATTEN_DILECTRIC_EVEN)[0], "dB", 6); res(R(r, TCP.ATTEN_DILECTRIC_ODD)[0], "dB", 7);
          res(R(r, TCP.SKIN_DEPTH)[0] / 1e-6, "µm", 8); res(R(r, TCP.Z_DIFF)[0], "Ω", 9);
        } else {
          res(R(r, TCP.SKIN_DEPTH)[0] / 1e-6, "µm", 4); res(R(r, TCP.Z_DIFF)[0], "Ω", 5); res(R(r, TCP.Z_COMM)[0], "Ω", 6); res(R(r, TCP.COUPLING_K)[0], "", 7);
        }
        for (const [p, q] of [[PRM.Z0_E, TCP.Z0_E], [PRM.Z0_O, TCP.Z0_O], [PRM.ANG_L, TCP.ANG_L], [PRM.PHYS_WIDTH, TCP.PHYS_WIDTH], [PRM.PHYS_LEN, TCP.PHYS_LEN], [PRM.PHYS_S, TCP.PHYS_S]] as const) this.setErr(p, R(r, q)[1]);
        break;
      }
      case TL_TYPE.STRIPLINE: {
        const r = synth ? c.GetSynthesisResults() : c.GetAnalysisResults();
        res(R(r, TCP.EPSILON_EFF)[0], "", 0); res(R(r, TCP.UNIT_PROP_DELAY)[0], "ps/cm", 1); res(R(r, TCP.LOSS_CONDUCTOR)[0], "dB", 2);
        res(R(r, TCP.LOSS_DIELECTRIC)[0], "dB", 3); res(R(r, TCP.SKIN_DEPTH)[0] / 1e-6, "µm", 4);
        if (synth) { this.SetPrmValue(PRM.PHYS_LEN, R(r, TCP.PHYS_LEN)[0]); this.SetPrmValue(PRM.PHYS_WIDTH, R(r, TCP.PHYS_WIDTH)[0]); }
        else { this.SetPrmValue(PRM.Z0, R(r, TCP.Z0)[0]); this.SetPrmValue(PRM.ANG_L, R(r, TCP.ANG_L)[0]); }
        // STRIPLINE_UI colours H from the T status, as the C++ does
        for (const [p, q] of [[PRM.Z0, TCP.Z0], [PRM.ANG_L, TCP.ANG_L], [PRM.PHYS_LEN, TCP.PHYS_LEN], [PRM.PHYS_WIDTH, TCP.PHYS_WIDTH], [PRM.STRIPLINE_A, TCP.STRIPLINE_A], [PRM.T, TCP.T], [PRM.H, TCP.T]] as const) this.setErr(p, R(r, q)[1]);
        break;
      }
      case TL_TYPE.CPW: case TL_TYPE.GROUNDED_CPW: case TL_TYPE.RECTWAVEGUIDE: {
        const r = synth ? c.GetSynthesisResults() : c.GetAnalysisResults();
        if (synth) {
          if (sel(PRM.PHYS_WIDTH)) this.SetPrmValue(PRM.PHYS_WIDTH, R(r, TCP.PHYS_WIDTH)[0]);
          if (sel(PRM.PHYS_S)) this.SetPrmValue(PRM.PHYS_S, R(r, TCP.PHYS_S)[0]);
          this.SetPrmValue(PRM.PHYS_LEN, R(r, TCP.PHYS_LEN)[0]);
        } else { this.SetPrmValue(PRM.Z0, R(r, TCP.Z0)[0]); this.SetPrmValue(PRM.ANG_L, R(r, TCP.ANG_L)[0]); }
        for (const [p, q] of [[PRM.Z0, TCP.Z0], [PRM.ANG_L, TCP.ANG_L], [PRM.PHYS_LEN, TCP.PHYS_LEN], [PRM.PHYS_WIDTH, TCP.PHYS_WIDTH], [PRM.PHYS_S, TCP.PHYS_S]] as const) this.setErr(p, R(r, q)[1]);
        // show_results reads the analysis results
        const a = c.GetAnalysisResults();
        if (t === TL_TYPE.RECTWAVEGUIDE) {
          const epsEff = R(a, TCP.EPSILON_EFF)[0], z0eh = epsEff > 0.0 ? 376.730313668 / Math.sqrt(epsEff) : 0.0;
          res(z0eh, "Ohm", 0); res(epsEff, "", 1); res(R(a, TCP.LOSS_CONDUCTOR)[0], "dB", 2); res(R(a, TCP.LOSS_DIELECTRIC)[0], "dB", 3);
          const w = c as RECTWAVEGUIDE;
          this.SetResult(4, w.GetTEModes() || "none"); this.SetResult(5, w.GetTMModes() || "none");
        } else {
          res(R(a, TCP.EPSILON_EFF)[0], "", 0); res(R(a, TCP.UNIT_PROP_DELAY)[0], "ps/cm", 1); res(R(a, TCP.LOSS_CONDUCTOR)[0], "dB", 2);
          res(R(a, TCP.LOSS_DIELECTRIC)[0], "dB", 3); res(R(a, TCP.SKIN_DEPTH)[0] / 1e-6, "µm", 4);
        }
        break;
      }
      default: {
        // COAX_UI and TWISTEDPAIR_UI
        const r = synth ? c.GetSynthesisResults() : c.GetAnalysisResults();
        if (synth) {
          if (sel(PRM.PHYS_DIAM_IN)) this.SetPrmValue(PRM.PHYS_DIAM_IN, R(r, TCP.PHYS_DIAM_IN)[0]);
          else if (sel(PRM.PHYS_DIAM_OUT)) this.SetPrmValue(PRM.PHYS_DIAM_OUT, R(r, TCP.PHYS_DIAM_OUT)[0]);
          this.SetPrmValue(PRM.PHYS_LEN, R(r, TCP.PHYS_LEN)[0]);
        } else { this.SetPrmValue(PRM.Z0, R(r, TCP.Z0)[0]); this.SetPrmValue(PRM.ANG_L, R(r, TCP.ANG_L)[0]); }
        for (const [p, q] of [[PRM.Z0, TCP.Z0], [PRM.ANG_L, TCP.ANG_L], [PRM.PHYS_LEN, TCP.PHYS_LEN], [PRM.PHYS_DIAM_IN, TCP.PHYS_DIAM_IN], [PRM.PHYS_DIAM_OUT, TCP.PHYS_DIAM_OUT]] as const) this.setErr(p, R(r, q)[1]);
        const a = c.GetAnalysisResults();
        if (t === TL_TYPE.COAX) {
          res(R(a, TCP.EPSILONR)[0], "", 0); res(R(a, TCP.LOSS_CONDUCTOR)[0], "dB", 1); res(R(a, TCP.LOSS_DIELECTRIC)[0], "dB", 2);
          const x = c as COAX;
          this.SetResult(3, x.GetTEModes() || "none"); this.SetResult(4, x.GetTMModes() || "none");
        } else {
          res(R(a, TCP.EPSILON_EFF)[0], "", 0); res(R(a, TCP.LOSS_CONDUCTOR)[0], "dB", 1); res(R(a, TCP.LOSS_DIELECTRIC)[0], "dB", 2); res(R(a, TCP.SKIN_DEPTH)[0] / 1e-6, "µm", 3);
        }
        break;
      }
    }
  }
}

/** common_data.cpp: the "..." lists of the substrate rows ("value \tmaterial"), and the wxGetSingleChoiceIndex titles */
export const LOSS_TANGENTS: [string, string][] = [["0.02", "FR4 @ 1GHz"], ["0.012", "Isola FR408 @ 2 GHz"], ["0.021", "Isola 370HR @ 2 GHz"], ["0.0027", "Rogers RO4003C @ 10 GHz"],
  ["0.0021", "Rogers RO4003C @ 2.5 GHz"], ["0.0037", "Rogers RO4350B @ 10 GHz"], ["0.0031", "Rogers RO4350B @ 2.5 GHz"], ["3e-4", "beryllia @ 10GHz"], ["2e-4", "aluminia (Al2O3) @ 10GHz"],
  ["1e-4", "fused quartz @ 10GHz"], ["0.002", "RO4003 @ 10GHz"], ["9e-4", "RT/duroid 5880 @ 10GHz"], ["2e-4", "teflon (PTFE) @ 1MHz"], ["0.05", "PVC @ 1MHz"], ["2e-4", "PE @ 1MHz"],
  ["0.001", "aluminum nitride @ 10GHz"], ["0.015", "silicon @ 10GHz"], ["0.002", "GaAs @ 10GHz"]];
