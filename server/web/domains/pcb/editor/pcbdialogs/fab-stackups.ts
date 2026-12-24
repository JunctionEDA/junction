// pcbdialogs/fab-stackups — Board Setup > Physical Stackup > Manufacturer stackups: every rigid, flex and rigid-flex
// stackup the common fabs publish, with the page each one came from and the day it was read (CHECKED).  Thicknesses are
// in mm.  A stackup the fab gives only as totals is marked `derived` with how its layers were worked out.  Applying a
// stackup replaces the whole board stack (copper count, dielectrics with material, Er and loss, masks or coverlay with
// their colour, silkscreen colour); a rigid-flex one also hands over the flex region's stackup (pcb-tools/rigid-flex).
import { copperNames, type StackupLayer } from "../../canvas/board-setup";
import { traceOn, widthFor } from "../../router/impedance";

/** The day the fab pages below were read. */
export const CHECKED = "2026-11-30";

export type BoardKind = "rigid" | "flex" | "rigid-flex" | "hdi" | "metal" | "rf";
export const BOARD_TYPES: [BoardKind, string][] = [
  ["rigid", "Rigid FR-4"], ["flex", "Flexible"], ["rigid-flex", "Rigid-flex"], ["hdi", "HDI"], ["metal", "Aluminum / metal core"], ["rf", "RF / high frequency"]];

/** One fab: its colours (KiCad's stackup colour names, or #RRGGBBAA), stiffeners and pages. */
export interface Vendor {
  name: string;
  /** solder mask colours it offers, the default (no extra charge) first */
  mask: string[];
  silk: string[];
  /** coverlay colours of its flex */
  coverlay?: string[];
  /** flex stiffeners: material and the thicknesses it cuts, mm */
  stiffeners?: [string, number[]][];
  /** the page for each board type; "" when the fab does not offer it */
  pages: Partial<Record<BoardKind, string>>;
  /** what the fab offers of a board type when it publishes no layer-by-layer stackup for it (or more than it details) */
  notes?: Partial<Record<BoardKind, string>>;
  /** solder mask as the fab gives it: thickness, Er */
  maskThickness?: number; maskEr?: number;
}

const JLC_RIGID = "https://jlcpcb.com/capabilities/pcb-capabilities", jlc = "https://jlcpcb.com/impedance";
const JLC_FLEX = "https://jlcpcb.com/capabilities/flex-pcb-capabilities";
const pcbway = "https://www.pcbway.com/multi-layer-laminated-structure.html", PCBWAY_CAP = "https://www.pcbway.com/capabilities.html";
const PCBWAY_FLEX = "https://www.pcbway.com/pcb_prototype/Stack_up_for_FPC.html";
const OSH = "https://docs.oshpark.com/services/";
const AISLER = "https://community.aisler.net/c/knowledge-base/design-rules/41";
const EC = "https://www.eurocircuits.com/services/standard-pool/";
const SEEED = "https://support.seeed.cc/portal/en/kb/articles/fusion-pcb-specification", SEEED_FLEX = "https://support.seeed.cc/portal/en/kb/articles/fusion-fpc-flexible-pcb-specification";
const NEXT = "https://www.nextpcb.com/advanced-pcb-manufacturing-capabilities";
const ALLPCB_RF = "https://www.allpcb.com/sitepage/RfpProcesscapability";

/** User-defined colours KiCad writes as #RRGGBBAA (the ones its standard list has no name for). */
export const CUSTOM_COLORS: Record<string, string> = { "Matte Green": "#2E5E3AFF", "Matte Black": "#202020FF", Orange: "#D9661FFF", Transparent: "#E8E0C866", "Black FR4": "#141414FF" };
const cc = (name: string): string => CUSTOM_COLORS[name] || name;

export const VENDORS: Vendor[] = [
  { name: "JLCPCB", mask: ["Green", "Purple", "Red", "Yellow", "Blue", "White", "Black"], silk: ["White", "Black"], coverlay: ["Yellow", "Black", "White", cc("Transparent")],
    stiffeners: [["Polyimide", [0.1, 0.15, 0.2, 0.225, 0.25]], ["FR4", [0.1, 0.2, 0.4, 0.6, 0.8, 1.0, 1.2, 1.6]], ["Stainless steel", [0.1, 0.2, 0.3]], ["3M 9077 tape", [0.05]], ["3M 468 tape", [0.13]], ["tesa 8854 tape", [0.1]]],
    pages: { rigid: JLC_RIGID, flex: JLC_FLEX, "rigid-flex": "", hdi: JLC_RIGID, metal: JLC_RIGID, rf: JLC_RIGID },
    notes: { rigid: "Order thicknesses 0.4, 0.6, 0.8, 1.0, 1.2, 1.6 and 2.0 mm (2.5 mm and up for 12 layers and more); 2-layer outer copper 1, 2, 2.5, 3.5 or 4.5 oz, multilayer 1 or 2 oz, inner 0.5, 1 or 2 oz.",
      flex: "1, 2 and 4 layers; 4-layer finished 0.2, 0.25, 0.3, 0.35, 0.4 or 0.45 mm with 1/3, 0.5 or 1 oz copper; white coverlay is about 10 µm thicker per side. EMI shielding film 18 µm.",
      "rigid-flex": "JLCPCB does not build rigid-flex yet.", hdi: "1 to 3 step HDI: laser blind vias 0.075 to 0.15 mm on NP-175F or S1000-2M; the stackup comes from the order.",
      metal: "1-layer aluminium and copper core boards; the dielectric and metal thickness come from the order.", rf: "Rogers and PTFE cores; ask for the laminate's stackup." } },
  { name: "PCBWay", mask: ["Green", "Red", "Yellow", "Blue", "White", "Black", cc("Matte Green"), cc("Matte Black"), "Purple"], silk: ["White", "Black", "Yellow"], coverlay: ["Yellow", "Black"],
    stiffeners: [["Polyimide", [0.1, 0.15, 0.2, 0.225, 0.25]], ["FR4", [0.1, 0.2, 0.4, 0.6, 0.8, 1.0, 1.2, 1.6]], ["Stainless steel", [0.1, 0.2, 0.3]]],
    pages: { rigid: PCBWAY_CAP, flex: PCBWAY_FLEX, "rigid-flex": PCBWAY_FLEX, hdi: PCBWAY_CAP, metal: PCBWAY_CAP, rf: PCBWAY_CAP },
    notes: { rigid: "Order thicknesses 0.2 to 3.2 mm (0.2, 0.4, 0.6, 0.8, 1.0, 1.2, 1.6, 2.0, 2.4, 2.6, 2.8, 3.0, 3.2); outer copper 1 to 8 oz, inner 1, 1.5, 2, 3 or 4 oz; minimum thickness 0.6 mm at 4 layers, 0.9 at 6, 1.2 at 8, 1.4 at 10, 1.7 at 12, 2.0 at 14.",
      flex: "Also finished 2-layer at 0.1 to 0.38 mm, 1-layer at 0.08 to 0.2 mm, 4-layer at 0.2 to 0.33 mm and 6-layer at 0.3 to 0.42 mm (thicker copper, polyimide or coverlay); air-gap flex at 0.16 (2L), 0.24 (4L), 0.37 (6L) and 0.5 mm (8L). Polyimide Dk 3.5 with adhesive, 3.3 adhesiveless.",
      "rigid-flex": "The 4-layer 1.6 mm rigid-flex below is the one PCBWay publishes; other builds are quoted from the drawing.",
      hdi: "HDI 1+N+1, 2+N+2 and any-layer; the stackup comes from the order.", metal: "Aluminium and copper base; the dielectric comes from the order.", rf: "Rogers 4000 series with FR-4 or pure, PTFE with FR-4; ask for the stackup." } },
  { name: "OSH Park", mask: ["Purple"], silk: ["White"], coverlay: [cc("Transparent")], maskThickness: 0.0152, maskEr: 3.3,
    pages: { rigid: OSH, flex: OSH + "flex/", "rigid-flex": "", hdi: "", metal: "", rf: OSH + "four-layer/" },
    notes: { rigid: "2-layer 1.6 mm (also Super Swift), 2 oz 0.8 mm, After Dark (black FR4, clear mask), 4-layer and 6-layer FR408-HR, all ENIG over purple mask.",
      flex: "2-layer Felios polyimide, 4 mil core, clear mask; 0.2 mm overall.", rf: "The 4- and 6-layer FR408-HR stackups (Er 3.61 to 3.66 at 1 GHz) suit RF; use the Rigid FR-4 presets." } },
  { name: "Aisler", mask: ["Green"], silk: ["White"], pages: { rigid: AISLER, flex: "", "rigid-flex": "", hdi: "", metal: "", rf: "" },
    notes: { rigid: "2 to 8 layers, 35 or 70 µm copper, 0.8 or 1.6 mm, ENIG or HASL. The 70 µm builds use variable prepreg and core; Aisler gives only the total." } },
  { name: "Eurocircuits", mask: ["Green", "Blue", "Black", "White", "Red"], silk: ["White", "Black"], pages: { rigid: EC, flex: "", "rigid-flex": "", hdi: "https://www.eurocircuits.com/technical-guidelines/hdi-pool-guidelines/", metal: "", rf: "" },
    notes: { rigid: "Pooled: 2-layer 1.0, 1.55 or 2.4 mm with 12, 18, 35 or 70 µm foil; 4-layer 1.0 or 1.55 mm; 6 to 16 layers 1.55 mm with 18 or 35 µm inner foil. The layer-by-layer build-up is chosen in the Buildup Editor of the PCB configurator.",
      hdi: "HDI pool: stackups from the Buildup Editor." } },
  { name: "Seeed Fusion", mask: ["Green", "Red", "Yellow", "Black", "Purple", cc("Matte Black"), "White", "Blue"], silk: ["White", "Black"], coverlay: ["Yellow"],
    pages: { rigid: SEEED, flex: SEEED_FLEX, "rigid-flex": "", hdi: "", metal: "", rf: "" },
    notes: { rigid: "2-layer 0.6 to 3 mm; 4-layer 0.8 to 3; 6 and 8 layers 1 to 3; 10 layers from 1.2, 12 from 1.6, 14 from 2.0, 16 at 2.5 or 3 mm. Outer copper 1 or 2 oz, inner 0.5 oz (0.017 mm). Black silkscreen on white mask.",
      flex: "1 or 2 layers, 0.1 or 0.15 mm, 0.5 oz copper, yellow coverlay with white silkscreen, ENIG. No layer-by-layer stackup published." } },
  { name: "NextPCB", mask: ["Green", "Red", "Yellow", "Blue", "Black", "White", "Purple", cc("Matte Green"), cc("Orange")], silk: ["White", "Black"], coverlay: ["Yellow", "White", "Black"],
    stiffeners: [["FR4", []], ["Polyimide", []], ["Aluminium", []], ["Stainless steel", []]],
    pages: { rigid: NEXT, flex: NEXT, "rigid-flex": NEXT, hdi: NEXT, metal: NEXT, rf: NEXT },
    notes: { flex: "1 to 6 layers, 0.1 to 0.25 mm, 1/3 to 2 oz copper, polyimide coverlay or flexible solder mask (green, red, yellow, orange, black, silver). No layer-by-layer stackup published.",
      "rigid-flex": "Up to 20 rigid and 8 flex layers, quoted from the drawing.", rigid: "Up to 40 layers; the stackup comes from the quote." } },
  { name: "ALLPCB", mask: ["Green", "Red", "Yellow", "Blue", "Black", "White"], silk: ["White", "Black"], coverlay: ["Yellow"],
    pages: { rigid: "", flex: "", "rigid-flex": ALLPCB_RF, hdi: "", metal: "", rf: "" },
    notes: { "rigid-flex": "Up to 18 layers (24 advanced), 0.3 to 3.2 mm; rigid S1000-2M or IT180A, flex polyimide (DuPont, Panasonic, Shengyi) 25 to 100 µm with up to 1 oz copper (2 oz advanced), coverlay or flexible mask. Quoted from the drawing." } },
];
export const vendorOf = (name: string): Vendor => VENDORS.find((v) => v.name === name) || VENDORS[0];

/** [type, material, thickness, Er, loss tangent] */
type Gap = [type: "core" | "prepreg", material: string, thickness: number, epsilonR?: number, lossTangent?: number];
const core = (thickness: number): Gap => ["core", "FR4", thickness, 4.6, 0.02];
const pp = (material: string, thickness: number, epsilonR: number, lossTangent = 0.02): Gap => ["prepreg", material, thickness, epsilonR, lossTangent];
const six = (outer: Gap, middle: Gap, centre: Gap) => [outer, middle, centre, middle, outer];

/** A coverlay over one side of a flex: film plus adhesive, as one mask row. */
interface Cover { thickness: number; material: string; epsilonR: number; lossTangent?: number }
/** A rigid-flex's flex part: the copper layers (indices into the board's copper, outermost first) it keeps, the gap
 *  between them and its coverlay. */
interface FlexPart { layers: number[]; copper: number; core: number; coreMaterial: string; epsilonR: number; coverlay: number; coverlayMaterial: string }
export interface Build {
  id: string; vendor: string; type: BoardKind; nominal: number;
  /** one dielectric per copper gap, or the sheets pressed into that gap top to bottom (KiCad sublayers) */
  copper: number[]; gaps: (Gap | Gap[])[];
  /** flex: coverlay on each side instead of solder mask (a 1-layer flex has it on top only) */
  coverlay?: Cover; coverlayBottom?: Cover | null;
  /** rigid: solder mask thickness when the fab gives it */
  mask?: number;
  /** a dielectric colour other than the material's natural one */
  dielectricColor?: string;
  /** rigid-flex: the flex part */
  flex?: FlexPart;
  source: string; checked: string;
  /** how the layers were worked out when the fab publishes only the totals */
  derived?: string;
}
type BuildIn = Omit<Build, "checked"> & { checked?: string };
const done = (b: BuildIn): Build => ({ ...b, checked: b.checked || CHECKED });
function rigid(id: string, vendor: string, nominal: number, inner: number, gaps: Gap[], outer = 0.035): Build {
  return done({ id, vendor, type: "rigid", nominal, copper: [outer, ...gaps.slice(1).map(() => inner), outer], gaps, source: vendor === "JLCPCB" ? jlc : pcbway });
}

// JLCPCB's published impedance stackups (jlcpcb.com/impedance), every 4- and 6-layer build it lists, rows verbatim:
// 1 oz outer and 0.5 oz (0.0152 mm finished) inner copper, prepreg Er 7628 4.4 / 3313 4.1 / 1080 3.91 / 2116 4.16,
// core Er 4.6.  "|" separates the copper gaps, "," the sheets pressed into one gap; "c" a core (dielectric only, the
// page's "with copper" figure minus the foil), a style name a prepreg sheet.  The page gives no Er for 2313: it
// takes KiCad's FR4 default (4.5).  The page names no board thickness per build; the "161" in the id is 1.6 mm.
const JLC_ER: Record<string, number> = { "7628": 4.4, "3313": 4.1, "1080": 3.91, "2116": 4.16, "2313": 4.5 };
function jlcBuild(id: string, rows: string): Build {
  const gaps = rows.split("|").map((gap) => gap.split(",").map((sheet): Gap => {
    const [kind, t] = sheet.trim().split(" "); const th = Number(t);
    return kind === "c" ? core(th) : pp(kind, th, JLC_ER[kind]);
  })).map((g) => (g.length === 1 ? g[0] : g));
  return done({ id, vendor: "JLCPCB", type: "rigid", nominal: 1.6, copper: [0.035, ...gaps.slice(1).map(() => 0.0152), 0.035], gaps, source: jlc });
}
const JLC_BUILDS: [string, string][] = [
  ["JLC04161H-7628", "7628 0.2104 | c 1.065 | 7628 0.2104"],
  ["JLC04161H-3313", "3313 0.0994 | c 1.265 | 3313 0.0994"],
  ["JLC04161H-1080", "1080 0.0764 | c 1.265 | 1080 0.0764"],
  ["JLC04161H-2116", "2116 0.1164 | c 1.265 | 2116 0.1164"],
  ["JLC04161H-7628A", "7628 0.218, 1080 0.0764 | c 0.865 | 1080 0.0764, 7628 0.218"],
  ["JLC04161H-3313A", "3313 0.107, 3313 0.0994 | c 1.065 | 3313 0.0994, 3313 0.107"],
  ["JLC04161H-1080A", "1080 0.084, 1080 0.0764 | c 1.065 | 1080 0.0764, 1080 0.084"],
  ["JLC04161H-7628B", "7628 0.218, 7628 0.218, 2116 0.1164 | c 0.4 | 2116 0.1164, 7628 0.218, 7628 0.218"],
  ["JLC04161H-2116A", "2116 0.124, 7628 0.218, 2116 0.1164 | c 0.6 | 2116 0.1164, 7628 0.218, 2116 0.124"],
  ["JLC04161H-2116B", "2116 0.124, 7628 0.2104 | c 0.865 | 7628 0.2104, 2116 0.124"],
  ["JLC04161H-2116C", "2116 0.124, 1080 0.0764 | c 1.065 | 1080 0.0764, 2116 0.124"],
  ["JLC04161H-1080B", "1080 0.084, 1080 0.084, 1080 0.0764 | c 1.065 | 1080 0.0764, 1080 0.084, 1080 0.084"],
  ["JLC04161H-7628G", "7628 0.218, 7628 0.218, 1080 0.0764 | c 0.5 | 1080 0.0764, 7628 0.218, 7628 0.218"],
  ["JLC04161H-7628E", "7628 0.218, 7628 0.2104 | c 0.6 | 7628 0.2104, 7628 0.218"],
  ["JLC04161H-2116D", "2116 0.124, 7628 0.2104 | c 0.7 | 7628 0.2104, 2116 0.124"],
  ["JLC04161H-7628F", "7628 0.218, 7628 0.218, 7628 0.2104 | c 0.25 | 7628 0.2104, 7628 0.218, 7628 0.218"],
  ["JLC04161H-2116E", "2116 0.124, 2116 0.1164 | c 0.865 | 2116 0.1164, 2116 0.124"],
  ["JLC04161H-7628C", "7628 0.218, 7628 0.218, 7628 0.2104 | c 0.15 | 7628 0.2104, 7628 0.218, 7628 0.218"],
  ["JLC06161H-3313", "3313 0.0994 | c 0.55 | 2116 0.1088 | c 0.55 | 3313 0.0994"],
  ["JLC06161H-3313A", "3313 0.0994 | c 0.55 | 2116 0.1088 | c 0.55 | 3313 0.0994"],
  ["JLC06161H-7628", "7628 0.2104 | c 0.4 | 7628 0.2028 | c 0.4 | 7628 0.2104"],
  ["JLC06161H-7628D", "7628 0.218, 7628 0.2104 | c 0.2 | 7628 0.2028 | c 0.2 | 7628 0.2104, 7628 0.218"],
  ["JLC06161H-1080", "1080 0.0764 | c 0.55 | 7628 0.2104 | c 0.55 | 1080 0.0764"],
  ["JLC06161H-2116A", "2116 0.1164 | c 0.13 | 2116 0.1164, c 0.7, 2116 0.1164 | c 0.13 | 2116 0.1164"],
  ["JLC06161H-1080A", "1080 0.0764 | c 0.6 | 3313 0.0994 | c 0.6 | 1080 0.0764"],
  ["JLC06161H-3313C", "3313 0.107, 1080 0.0764 | c 0.4 | 1080 0.0764, 1080 0.0764 | c 0.4 | 1080 0.0784, 3313 0.107"],
  ["JLC06161H-1080B", "1080 0.0764 | c 0.1 | 7628 0.2104, c 0.7, 7628 0.2104 | c 0.1 | 1080 0.0764"],
  ["JLC06161H-3313B", "3313 0.0994 | c 0.4 | 7628 0.2104, 7628 0.2104 | c 0.4 | 3313 0.0994"],
  ["JLC06161H-3313E", "3313 0.0994 | c 0.1 | 7628 0.2104, c 0.7, 7628 0.2104 | c 0.1 | 3313 0.0994"],
  ["JLC06161H-1080C", "1080 0.0764 | c 0.075 | 7628 0.2104, c 0.7, 7628 0.2104 | c 0.075 | 1080 0.0764"],
  ["JLC06161H-2116B", "2116 0.1164 | c 0.5 | 1080 0.0764, 1080 0.0764 | c 0.5 | 2116 0.1164"],
  ["JLC06161H-2116", "2116 0.127, 2313 0.0964 | c 0.3 | 7628 0.2084, 7628 0.2084 | c 0.3 | 2313 0.0964, 2116 0.127"],
  ["JLC06161H-7628B", "7628 0.218, 1080 0.0764 | c 0.35 | 1080 0.0764, 1080 0.0764 | c 0.35 | 1080 0.0764, 7628 0.218"],
  ["JLC06161H-3313D", "3313 0.107, 1080 0.0764 | c 0.25 | 7628 0.2104, 2116 0.124, 7628 0.2104 | c 0.25 | 1080 0.0764, 3313 0.107"],
  ["JLC06161H-2116C", "2116 0.127, 2116 0.1194 | c 0.3 | 2116 0.1194, 2116 0.127, 2116 0.1194 | c 0.3 | 2116 0.1194, 2116 0.127"],
  ["JLC06161H-7628A", "7628 0.218, 7628 0.218, 1080 0.0764 | c 0.1 | 2116 0.1164, 2116 0.1164 | c 0.1 | 1080 0.0764, 7628 0.218, 7628 0.218"],
];

// PCBWay's laminated structures (pcbway.com/multi-layer-laminated-structure.html), every 4-layer build it lists
// (#57 repeats #55 and is left out): [id, nominal mm, outer finished copper, inner copper, the prepreg sheets of one
// outer gap top to bottom as [style, laminated thickness, Er], FR4 core].  The builds are symmetric.  Where the page
// presses two or three sheets into a gap it gives the gap's laminated thickness once; it is shared out here in
// proportion to the sheets' thickness before lamination.
type PcbwayRow = [id: string, nominal: number, outer: number, inner: number, sheets: [string, number, number][], core: number];
function pcbway4(id: string, nominal: number, outer: number, inner: number, sheets: [string, number, number][], c: number): Build {
  const top = sheets.map(([m, t, er]) => pp(m, t, er));
  const gap = (g: Gap[]): Gap | Gap[] => (g.length === 1 ? g[0] : g);
  return done({ id, vendor: "PCBWay", type: "rigid", nominal, copper: [outer, inner, inner, outer],
    gaps: [gap(top), core(c), gap(top.slice().reverse())], source: pcbway });
}
const PCBWAY_BUILDS: PcbwayRow[] = [
  ["PCBWay 4L #1 · 70% residual copper", 1.6, 0.035, 0.035, [["7628 RC46%", 0.1855, 4.74]], 1.03],
  ["PCBWay 4L #2 · 50% residual copper", 1.6, 0.035, 0.035, [["7628 RC46%", 0.1785, 4.74]], 1.03],
  ["PCBWay 4L #3 · 30% residual copper", 1.6, 0.035, 0.035, [["7628 RC46%", 0.1715, 4.74]], 1.03],
  ["PCBWay 4L #4 · 70% residual copper", 1.6, 0.07, 0.035, [["7628 RC46%", 0.1855, 4.74]], 0.93],
  ["PCBWay 4L #5 · 50% residual copper", 1.6, 0.07, 0.035, [["7628 RC46%", 0.1785, 4.74]], 0.93],
  ["PCBWay 4L #6 · 30% residual copper", 1.6, 0.07, 0.035, [["7628 RC46%", 0.1715, 4.74]], 0.93],
  ["PCBWay 4L #7 · 70% residual copper", 1.6, 0.07, 0.0525, [["7628 RC46%", 0.1803, 4.74]], 0.895],
  ["PCBWay 4L #8 · 70% residual copper", 2.4, 0.035, 0.035, [["2116 RC58%", 0.1195, 4.45]], 1.93],
  ["PCBWay 4L #9 · 50% residual copper", 2.4, 0.035, 0.035, [["7628 RC46%", 0.1785, 4.74]], 1.87],
  ["PCBWay 4L #10 · 30% residual copper", 2.4, 0.035, 0.035, [["7628 RC46%", 0.1715, 4.74]], 1.87],
  ["PCBWay 4L #11 · 70% residual copper", 2.0, 0.035, 0.035, [["2116 RC58%", 0.1195, 4.45]], 1.53],
  ["PCBWay 4L #12 · 50% residual copper", 2.0, 0.035, 0.035, [["2116 RC58%", 0.1125, 4.45]], 1.53],
  ["PCBWay 4L #13 · 30% residual copper", 2.0, 0.035, 0.035, [["7628 RC46%", 0.1715, 4.74]], 1.43],
  ["PCBWay 4L #14 · 70% residual copper", 2.0, 0.07, 0.035, [["2116 RC58%", 0.1195, 4.45]], 1.53],
  ["PCBWay 4L #15 · 50% residual copper", 2.0, 0.07, 0.035, [["2116 RC58%", 0.1125, 4.45]], 1.53],
  ["PCBWay 4L #16 · 30% residual copper", 2.0, 0.07, 0.035, [["7628 RC46%", 0.1715, 4.74]], 1.43],
  ["PCBWay 4L #17 · 70% residual copper", 1.2, 0.035, 0.035, [["7628 RC46%", 0.1855, 4.74]], 0.63],
  ["PCBWay 4L #18 · 50% residual copper", 1.2, 0.035, 0.035, [["7628 RC46%", 0.1785, 4.74]], 0.63],
  ["PCBWay 4L #19 · 30% residual copper", 1.2, 0.035, 0.035, [["7628 RC46%", 0.1715, 4.74]], 0.63],
  ["PCBWay 4L #20 · 70% residual copper", 1.2, 0.07, 0.035, [["2116 RC58%", 0.1195, 4.45]], 0.73],
  ["PCBWay 4L #21 · 50% residual copper", 1.2, 0.07, 0.035, [["7628 RC46%", 0.1785, 4.74]], 0.63],
  ["PCBWay 4L #22 · 30% residual copper", 1.2, 0.07, 0.035, [["7628 RC46%", 0.1715, 4.74]], 0.63],
  ["PCBWay 4L #23 · 70% residual copper", 1.0, 0.035, 0.035, [["7628 RC46%", 0.1855, 4.74]], 0.43],
  ["PCBWay 4L #24 · 50% residual copper", 1.0, 0.035, 0.035, [["7628 RC46%", 0.1785, 4.74]], 0.43],
  ["PCBWay 4L #25 · 30% residual copper", 1.0, 0.035, 0.035, [["7628 RC46%", 0.1715, 4.74]], 0.43],
  ["PCBWay 4L #26 · 70% residual copper", 1.0, 0.07, 0.035, [["3313 RC58%", 0.0925, 4.45]], 0.53],
  ["PCBWay 4L #27 · 50% residual copper", 1.0, 0.07, 0.035, [["2116 RC58%", 0.1125, 4.45]], 0.53],
  ["PCBWay 4L #28 · 30% residual copper", 1.0, 0.07, 0.035, [["2116 RC58%", 0.1055, 4.45]], 0.53],
  ["PCBWay 4L #29 · 70% residual copper", 0.8, 0.035, 0.035, [["7628 RC46%", 0.1855, 4.74]], 0.23],
  ["PCBWay 4L #30 · 50% residual copper", 0.8, 0.035, 0.035, [["7628 RC46%", 0.1785, 4.74]], 0.23],
  ["PCBWay 4L #31 · 30% residual copper", 0.8, 0.035, 0.035, [["7628 RC46%", 0.1715, 4.74]], 0.23],
  ["PCBWay 4L #32 · 70% residual copper", 0.8, 0.07, 0.035, [["7628 RC46%", 0.1855, 4.74]], 0.23],
  ["PCBWay 4L #33 · 50% residual copper", 0.8, 0.07, 0.035, [["7628 RC46%", 0.1785, 4.74]], 0.23],
  ["PCBWay 4L #34 · 30% residual copper", 0.8, 0.07, 0.035, [["7628 RC46%", 0.1715, 4.74]], 0.23],
  ["PCBWay 4L #35 · 70% residual copper", 0.6, 0.035, 0.035, [["3313 RC58%", 0.0925, 4.45]], 0.23],
  ["PCBWay 4L #36 · 50% residual copper", 0.6, 0.035, 0.035, [["3313 RC58%", 0.0855, 4.45]], 0.23],
  ["PCBWay 4L #37 · 70% residual copper", 0.6, 0.07, 0.035, [["3313 RC58%", 0.0925, 4.45]], 0.13],
  ["PCBWay 4L #38 · 50% residual copper", 0.6, 0.07, 0.035, [["2116 RC58%", 0.1125, 4.45]], 0.13],
  ["PCBWay 4L #39 · 30% residual copper", 0.6, 0.07, 0.035, [["2116 RC58%", 0.1055, 4.45]], 0.13],
  ["PCBWay 4L #40 · 70% residual copper", 0.4, 0.035, 0.035, [["1080 RC68%", 0.0705, 4.21]], 0.065],
  ["PCBWay 4L #41 · 50% residual copper", 0.4, 0.035, 0.035, [["1080 RC68%", 0.0635, 4.21]], 0.065],
  ["PCBWay 4L #42 · 30% residual copper", 0.4, 0.035, 0.035, [["1080 RC68%", 0.0565, 4.21]], 0.065],
  ["PCBWay 4L #43 · 50% residual copper", 2.4, 0.07, 0.035, [["2116 RC58%", 0.1125, 4.45]], 1.93],
  ["PCBWay 4L #44 · 50% residual copper", 1.6, 0.07, 0.0525, [["2116 RC58%", 0.1169, 4.45], ["2116 RC58%", 0.1169, 4.45]], 0.795],
  ["PCBWay 4L #45 · 30% residual copper", 1.6, 0.07, 0.0525, [["1080 RC68%", 0.0703, 4.21], ["7628 RC46%", 0.17, 4.74]], 0.795],
  ["PCBWay 4L #46 · 70% residual copper", 1.6, 0.07, 0.07, [["2116 RC58%", 0.1216, 4.45], ["7628 RC46%", 0.1834, 4.74]], 0.63],
  ["PCBWay 4L #47 · 50% residual copper", 1.6, 0.07, 0.07, [["2116 RC58%", 0.116, 4.45], ["7628 RC46%", 0.175, 4.74]], 0.63],
  ["PCBWay 4L #48 · 30% residual copper", 1.6, 0.07, 0.07, [["7628 RC46%", 0.1715, 4.74], ["7628 RC46%", 0.1715, 4.74]], 0.63],
  ["PCBWay 4L #49 · 90% residual copper", 1.6, 0.105, 0.105, [["2116 RC58%", 0.1247, 4.45], ["2116 RC58%", 0.1247, 4.45]], 0.59],
  ["PCBWay 4L #50 · 90% residual copper", 1.6, 0.105, 0.105, [["7628 RC46%", 0.1908, 4.74], ["7628 RC46%", 0.1908, 4.74]], 0.34],
  ["PCBWay 4L #51 · 90% residual copper", 1.6, 0.105, 0.105, [["2116 RC58%", 0.1258, 4.45], ["7628 RC46%", 0.1897, 4.74]], 0.47],
  ["PCBWay 4L #52 · 90% residual copper", 1.6, 0.14, 0.14, [["7628 RC46%", 0.189, 4.74], ["7628 RC46%", 0.189, 4.74]], 0.23],
  ["PCBWay 4L #53 · 90% residual copper", 1.6, 0.14, 0.14, [["3313 RC58%", 0.0968, 4.45], ["2116 RC58%", 0.1222, 4.45]], 0.52],
  ["PCBWay 4L #54 · 90% residual copper", 1.6, 0.14, 0.14, [["2116 RC58%", 0.1244, 4.45], ["7628 RC46%", 0.1876, 4.74]], 0.32],
  ["PCBWay 4L #55 · 90% residual copper", 1.6, 0.175, 0.175, [["3313 RC58%", 0.1008, 4.45], ["7628 RC46%", 0.1847, 4.74]], 0.32],
  ["PCBWay 4L #56 · 90% residual copper", 1.6, 0.175, 0.175, [["3313 RC58%", 0.0993, 4.45], ["2116 RC58%", 0.1272, 4.45]], 0.45],
  ["PCBWay 4L #58 · 70% residual copper", 2.4, 0.07, 0.035, [["3313 RC58%", 0.0994, 4.45], ["7628 RC46%", 0.1891, 4.74]], 1.53],
  ["PCBWay 4L #59 · 50% residual copper", 2.4, 0.07, 0.035, [["2116 RC58%", 0.123, 4.45], ["7628 RC46%", 0.1855, 4.74]], 1.53],
  ["PCBWay 4L #60 · 30% residual copper", 2.4, 0.07, 0.035, [["2116 RC58%", 0.1202, 4.45], ["7628 RC46%", 0.1813, 4.74]], 1.53],
  ["PCBWay 4L #61 · 70% residual copper", 2.4, 0.07, 0.0525, [["7628 RC46%", 0.1882, 4.74], ["7628 RC46%", 0.1882, 4.74]], 1.395],
  ["PCBWay 4L #62 · 50% residual copper", 2.4, 0.07, 0.0525, [["7628 RC46%", 0.1829, 4.74], ["7628 RC46%", 0.1829, 4.74]], 1.395],
  ["PCBWay 4L #63 · 30% residual copper", 2.4, 0.07, 0.0525, [["2116 RC58%", 0.1154, 4.45], ["7628 RC46%", 0.1739, 4.74]], 1.535],
  ["PCBWay 4L #64 · 70% residual copper", 2.4, 0.07, 0.07, [["1080 RC68%", 0.0762, 4.21], ["1080 RC68%", 0.0762, 4.21], ["7628 RC46%", 0.1845, 4.74]], 1.4],
  ["PCBWay 4L #65 · 50% residual copper", 2.4, 0.07, 0.07, [["3313 RC58%", 0.0909, 4.45], ["7628 RC46%", 0.1731, 4.74]], 1.53],
  ["PCBWay 4L #66 · 30% residual copper", 2.4, 0.07, 0.07, [["1080 RC68%", 0.0699, 4.21], ["1080 RC68%", 0.0699, 4.21], ["7628 RC46%", 0.1692, 4.74]], 1.43],
  ["PCBWay 4L #67 · 90% residual copper", 2.4, 0.105, 0.105, [["1080 RC68%", 0.0779, 4.21], ["7628 RC46%", 0.1886, 4.74]], 1.39],
  ["PCBWay 4L #68 · 90% residual copper", 2.4, 0.105, 0.105, [["1080 RC68%", 0.077, 4.21], ["2116 RC58%", 0.1235, 4.45]], 1.52],
  ["PCBWay 4L #69 · 90% residual copper", 2.4, 0.14, 0.14, [["3313 RC58%", 0.0982, 4.45], ["7628 RC46%", 0.1868, 4.74]], 1.22],
];


// ---------------------------------------------------------------- flex (JLCPCB, PCBWay, OSH Park)
// Polyimide Er as the fabs give it: JLCPCB core 3.3 and coverlay 2.9; PCBWay 3.3 adhesiveless, 3.5 with adhesive;
// OSH Park's Felios 3.2.  No fab gives a flex loss tangent: KiCad's Polyimide value (0.004) stands in.
const PI_LT = 0.004;
const pi = (thickness: number, er = 3.3): Gap => ["core", "Polyimide", thickness, er, PI_LT];
const adh = (thickness: number, er = 3.5): Gap => ["prepreg", "Adhesive", thickness, er, PI_LT];
const pet = (thickness: number): Gap => ["core", "PET", thickness, 3.3, 0.005];
const cover = (film: number, glue: number, er: number, material = "Polyimide coverlay"): Cover => ({ thickness: +(film + glue).toFixed(4), material: `${material} ${film * 1000} µm + adhesive ${glue * 1000} µm`, epsilonR: er, lossTangent: PI_LT });
/** a 1-layer flex: KiCad's stack needs two copper layers, so B.Cu is left empty (0 thickness, no coverlay) */
function oneLayer(id: string, vendor: string, nominal: number, cu: number, base: Gap | Gap[], cov: Cover, source: string, derived?: string): Build {
  return done({ id, vendor, type: "flex", nominal, copper: [cu, 0], gaps: [base], coverlay: cov, coverlayBottom: null, source, derived });
}
const flex = (id: string, vendor: string, nominal: number, copper: number[], gaps: (Gap | Gap[])[], cov: Cover, source: string, derived?: string): Build =>
  done({ id, vendor, type: "flex", nominal, copper, gaps, coverlay: cov, source, derived });

const JLC_COV_THIN = cover(0.0125, 0.015, 2.9), JLC_COV_THICK = cover(0.025, 0.025, 2.9), JLC_COV_PET = cover(0.025, 0.025, 3.3, "PET coverlay");
const JLC_FLEX_BUILDS: Build[] = [
  oneLayer("JLCPCB 1L polyimide 25 µm · 0.5 oz", "JLCPCB", 0.07, 0.018, pi(0.025), JLC_COV_THIN, JLC_FLEX),
  oneLayer("JLCPCB 1L polyimide 25 µm · 1 oz", "JLCPCB", 0.11, 0.035, pi(0.025), JLC_COV_THICK, JLC_FLEX),
  oneLayer("JLCPCB 1L polyimide 50 µm (tear-resistant)", "JLCPCB", 0.12, 0.018, pi(0.05), JLC_COV_THICK, JLC_FLEX),
  oneLayer("JLCPCB 1L transparent PET", "JLCPCB", 0.14, 0.035, [pet(0.036), adh(0.02)], JLC_COV_PET, JLC_FLEX,
    "JLCPCB gives the PET (36 µm), the coverlay and the 0.14 mm total; the 20 µm adhesive is PCBWay's PET figure and 1 oz copper makes up the total"),
  flex("JLCPCB 2L polyimide 25 µm · 1/3 oz", "JLCPCB", 0.11, [0.012, 0.012], [pi(0.025)], JLC_COV_THIN, JLC_FLEX),
  flex("JLCPCB 2L polyimide 25 µm · 0.5 oz", "JLCPCB", 0.12, [0.018, 0.018], [pi(0.025)], JLC_COV_THIN, JLC_FLEX),
  flex("JLCPCB 2L polyimide 25 µm · 1 oz", "JLCPCB", 0.2, [0.035, 0.035], [pi(0.025)], JLC_COV_THICK, JLC_FLEX),
  flex("JLCPCB 2L polyimide 50 µm (impedance)", "JLCPCB", 0.19, [0.018, 0.018], [pi(0.05)], JLC_COV_THICK, JLC_FLEX),
  flex("JLCPCB 2L transparent PET", "JLCPCB", 0.24, [0.035, 0.035], [[adh(0.02), pet(0.036), adh(0.02)]], JLC_COV_PET, JLC_FLEX,
    "JLCPCB gives the PET (36 µm), the coverlay and the 0.24 mm total; the 20 µm adhesives are PCBWay's PET figure and 1 oz copper makes up the total"),
  ...([[0.012, 0.2], [0.018, 0.25], [0.035, 0.35]] as const).map(([cu, nominal]) => flex(`JLCPCB 4L polyimide · ${cu === 0.012 ? "1/3" : cu === 0.018 ? "0.5" : "1"} oz`, "JLCPCB", nominal,
    [cu, cu, cu, cu], [[pi(0.025), adh(0.013)], pi(0.025), [adh(0.013), pi(0.025)]], cu > 0.02 ? JLC_COV_THICK : JLC_COV_THIN, JLC_FLEX,
    "JLCPCB gives only the 4-layer totals (0.2 to 0.45 mm) on 25 µm polyimide cores; the layer order and the 13 µm bond plies are PCBWay's published 4-layer flex")),
];

const PW_COV = cover(0.0125, 0.015, 3.5), PW_COV_HEAVY = cover(0.0125, 0.0125, 3.5);
/** PCBWay's 8- to 16-layer flex: 25 µm polyimide with 20 µm adhesive in every gap but the middle one (polyimide only) */
function pcbwayMany(n: number, nominal: number): Build {
  const gaps: Gap[][] = [];
  for (let i = 0; i < n - 1; i++) gaps.push(i === n / 2 - 1 ? [pi(0.025)] : i < n / 2 - 1 ? [pi(0.025), adh(0.02)] : [adh(0.02), pi(0.025)]);
  return flex(`PCBWay ${n}L polyimide`, "PCBWay", nominal, [0.018, ...Array(n - 2).fill(0.012), 0.018], gaps.map((g) => (g.length === 1 ? g[0] : g)), PW_COV_HEAVY, PCBWAY_FLEX,
    n === 8 ? undefined : "PCBWay details the 8-layer build and gives the 10- to 16-layer totals; two more layers of the same pattern make each published total");
}
const PCBWAY_FLEX_BUILDS: Build[] = [
  oneLayer("PCBWay 1L thin polyimide (no coverlay)", "PCBWay", 0.025, 0.009, pi(0.0125), { thickness: 0, material: "None", epsilonR: 1, lossTangent: 0 }, PCBWAY_FLEX),
  oneLayer("PCBWay 1L polyimide", "PCBWay", 0.08, 0.018, [adh(0.013), pi(0.025)], PW_COV, PCBWAY_FLEX),
  oneLayer("PCBWay 1L transparent PET", "PCBWay", 0.11, 0.018, [adh(0.02), pet(0.025)], cover(0.025, 0.025, 3.3, "PET coverlay"), PCBWAY_FLEX),
  flex("PCBWay 2L transparent PET", "PCBWay", 0.2, [0.018, 0.018], [[adh(0.02), pet(0.025), adh(0.02)]], cover(0.025, 0.025, 3.3, "PET coverlay"), PCBWAY_FLEX,
    "PCBWay details the 1-layer PET build; the 2-layer one mirrors it about the PET"),
  flex("PCBWay 2L polyimide · 18 µm finished copper", "PCBWay", 0.1, [0.018, 0.018], [pi(0.025)], PW_COV, PCBWAY_FLEX),
  flex("PCBWay 4L polyimide", "PCBWay", 0.2, [0.018, 0.012, 0.012, 0.018], [[pi(0.025), adh(0.013)], pi(0.025), [adh(0.013), pi(0.025)]], PW_COV, PCBWAY_FLEX),
  flex("PCBWay 6L polyimide", "PCBWay", 0.3, [0.018, 0.012, 0.012, 0.012, 0.012, 0.018],
    [[pi(0.025), adh(0.013)], pi(0.025), [adh(0.013), ["prepreg", "Polyimide coverlay", 0.0275, 3.5, PI_LT]], pi(0.025), [adh(0.013), pi(0.025)]], PW_COV, PCBWAY_FLEX),
  pcbwayMany(8, 0.45), pcbwayMany(10, 0.57), pcbwayMany(12, 0.68), pcbwayMany(14, 0.8), pcbwayMany(16, 0.91),
];

const OSH_MASK = 0.0152;
const OSH_BUILDS: Build[] = [
  done({ id: "OSH Park 2L 1.6 mm (Prototype, Super Swift)", vendor: "OSH Park", type: "rigid", nominal: 1.6, copper: [0.0356, 0.0356], gaps: [["core", "FR4 KB6167F", 1.524, 4.5, 0.02]], mask: OSH_MASK, source: OSH + "two-layer/" }),
  done({ id: "OSH Park 2L 0.8 mm 2 oz", vendor: "OSH Park", type: "rigid", nominal: 0.8, copper: [0.07, 0.07], gaps: [["core", "FR4", +(0.8 - 0.14 - 2 * OSH_MASK).toFixed(4), 4.5, 0.02]], mask: OSH_MASK, source: OSH,
    derived: "OSH Park gives 0.8 mm and 2 oz; the core is what is left" }),
  done({ id: "OSH Park 2L After Dark (black FR4, clear mask)", vendor: "OSH Park", type: "rigid", nominal: 1.6, copper: [0.0356, 0.0356], gaps: [["core", "Black FR4 VT-447", 1.524, 4.35, 0.02]], mask: OSH_MASK,
    dielectricColor: cc("Black FR4"), source: OSH + "afterdark/" }),
  done({ id: "OSH Park 4L FR408-HR", vendor: "OSH Park", type: "rigid", nominal: 1.6, copper: [0.0432, 0.0173, 0.0173, 0.0432], mask: OSH_MASK, source: OSH + "four-layer/",
    gaps: [["prepreg", "FR408-HR 2113", 0.1999, 3.61, 0.0091], ["core", "FR408-HR", 0.9906, 3.61, 0.0091], ["prepreg", "FR408-HR 2113", 0.1999, 3.61, 0.0091]] }),
  done({ id: "OSH Park 6L FR408-HR", vendor: "OSH Park", type: "rigid", nominal: 1.6, copper: [0.0432, 0.0173, 0.0173, 0.0173, 0.0173, 0.0432], mask: OSH_MASK, source: OSH + "six-layer/",
    gaps: [["prepreg", "FR408-HR 106", 0.1107, 3.23, 0.011], ["core", "FR408-HR 2113", 0.1016, 3.66, 0.009], ["core", "FR408-HR", 0.9256, 3.61, 0.0091], ["core", "FR408-HR 2113", 0.1016, 3.66, 0.009], ["prepreg", "FR408-HR 106", 0.1107, 3.23, 0.011]] }),
  done({ id: "OSH Park 2L flex (Felios polyimide)", vendor: "OSH Park", type: "flex", nominal: 0.2, copper: [0.035, 0.035], gaps: [pi(0.1016, 3.2)],
    coverlay: { thickness: OSH_MASK, material: "Flexible solder mask", epsilonR: 3.3, lossTangent: 0 }, source: OSH + "flex/" }),
];

// Aisler's stackups (one knowledge-base topic each; the layers are in the topic's picture).  Er is given as a range for
// the 4-layer 1.6 mm: the middle is taken.  Aisler gives Df ~0.02 for the 8-layer build; the others take the same.
const AISLER_T = "https://community.aisler.net/t/";
const a1080 = (er: number): Gap => pp("1080", 0.07, er), a2116: Gap = pp("2116", 0.115, 4.25);
const acore = (t: number, er: number): Gap => ["core", "FR4", t, er, 0.02];
const AISLER_BUILDS: Build[] = [
  done({ id: "Aisler 4L 1.6 mm 35 µm", vendor: "Aisler", type: "rigid", nominal: 1.6, copper: [0.035, 0.035, 0.035, 0.035], gaps: [[a1080(4.15), a1080(4.15)], acore(1.2, 4.55), [a1080(4.15), a1080(4.15)]], source: AISLER_T + "5457" }),
  done({ id: "Aisler 4L 0.8 mm 35 µm", vendor: "Aisler", type: "rigid", nominal: 0.8, copper: [0.035, 0.035, 0.035, 0.035], gaps: [[a1080(4.0), a1080(4.0)], acore(0.36, 4.5), [a1080(4.0), a1080(4.0)]], source: AISLER_T + "5460" }),
  done({ id: "Aisler 6L 1.6 mm 35 µm", vendor: "Aisler", type: "rigid", nominal: 1.6, copper: Array(6).fill(0.035), source: AISLER_T + "5458",
    gaps: [[a2116, a2116], acore(0.3, 4.5), [a2116, a2116, a2116], acore(0.3, 4.5), [a2116, a2116]] }),
  done({ id: "Aisler 8L 1.6 mm 35 µm", vendor: "Aisler", type: "rigid", nominal: 1.6, copper: Array(8).fill(0.035), source: AISLER_T + "5459",
    gaps: [[a1080(4.0), a1080(4.0)], acore(0.2, 4.4), [a1080(4.0), a2116, a1080(4.0)], acore(0.2, 4.0), [a1080(4.0), a2116, a1080(4.0)], acore(0.2, 4.4), [a1080(4.0), a1080(4.0)]] }),
];

// Two-layer boards: one core between the copper, so every thickness and copper weight a fab sells has exactly one
// stackup, the core being what the copper and the 10 µm masks leave of the order thickness.
const OZ: Record<string, number> = { "1 oz": 0.035, "2 oz": 0.07, "2.5 oz": 0.0875, "3.5 oz": 0.1225, "4.5 oz": 0.1575 };
function twoLayer(vendor: string, thicknesses: number[], weights: string[], source: string, extra?: string): Build[] {
  const out: Build[] = [];
  for (const t of thicknesses) for (const w of weights) {
    const cu = OZ[w], c = +(t - 2 * cu - 0.02).toFixed(4); if (c < 0.1) continue;
    out.push(done({ id: `${vendor} 2L ${t} mm · ${w} copper`, vendor, type: "rigid", nominal: t, copper: [cu, cu], gaps: [core(c)], source,
      derived: `${vendor} sells ${t} mm with ${w} copper${extra ? `; ${extra}` : ""}; the FR4 core is what the copper and masks leave` }));
  }
  return out;
}
const TWO_LAYER: Build[] = [
  ...twoLayer("JLCPCB", [0.4, 0.6, 0.8, 1.0, 1.2, 1.6, 2.0], ["1 oz", "2 oz", "2.5 oz", "3.5 oz", "4.5 oz"], JLC_RIGID, "FR-4 Er 4.5 for 2-layer boards (JLCPCB capabilities)"),
  ...twoLayer("PCBWay", [0.2, 0.4, 0.6, 0.8, 1.0, 1.2, 1.6, 2.0, 2.4, 2.6, 2.8, 3.0, 3.2], ["1 oz", "2 oz"], PCBWAY_CAP),
  ...twoLayer("Seeed Fusion", [0.6, 0.8, 1.0, 1.2, 1.6, 2.0, 2.5, 3.0], ["1 oz", "2 oz"], SEEED),
  ...twoLayer("Eurocircuits", [1.0, 1.55, 2.4], ["1 oz", "2 oz"], EC, "the 1 oz build is plated up from 18 µm foil"),
  ...twoLayer("Aisler", [0.8, 1.6], ["1 oz", "2 oz"], AISLER),
].map((b) => (b.vendor === "JLCPCB" ? { ...b, gaps: [["core", "FR4", (b.gaps[0] as Gap)[2], 4.5, 0.02] as Gap] } : b));

// PCBWay's published 4-layer rigid-flex: FR4 caps over a two-layer polyimide flex core, 1.6 mm.
const RIGID_FLEX: Build[] = [
  done({ id: "PCBWay 4L rigid-flex 1.6 mm (flex on In1/In2)", vendor: "PCBWay", type: "rigid-flex", nominal: 1.6, copper: [0.035, 0.018, 0.018, 0.035], mask: 0.02, source: PCBWAY_FLEX,
    gaps: [[core(0.68), adh(0.013)], [adh(0.013), pi(0.025, 3.5), adh(0.013)], [adh(0.013), core(0.68)]],
    flex: { layers: [1, 2], copper: 0.018, core: 0.051, coreMaterial: "Polyimide 25 µm + 2 × 13 µm adhesive", epsilonR: 3.5, coverlay: 0.0275, coverlayMaterial: "Polyimide coverlay 12.5 µm + adhesive 15 µm" } }),
];

export const FAB_STACKUPS: Build[] = [
  ...JLC_BUILDS.map(([id, rows]) => jlcBuild(id, rows)),
  ...PCBWAY_BUILDS.map((r) => pcbway4(...r)),
  rigid("PCBWay 6L #4 · 2 oz outer copper", "PCBWay", 1.6, 0.035,
    six(pp("2116 RC58%", 0.1125, 4.45), core(0.43), pp("2116 RC58% ×2", 0.225, 4.45)), 0.07),
  ...OSH_BUILDS, ...AISLER_BUILDS, ...TWO_LAYER,
  ...JLC_FLEX_BUILDS, ...PCBWAY_FLEX_BUILDS,
  ...RIGID_FLEX,
];

/** The layer count a build is sold as (a 1-layer flex keeps an empty B.Cu in KiCad's stack). */
export const layerCount = (b: Build): number => b.copper.filter((t) => t > 0).length;

// ---------------------------------------------------------------- colours
/** KiCad's colours of the stackup (stackup_predefined_prms.cpp gbrjobColors and dielectricColors), as CSS. */
const NAMED: Record<string, string> = {
  Green: "rgb(60,150,80)", Red: "rgb(128,0,0)", Blue: "rgb(0,0,128)", Purple: "rgb(80,0,80)", Black: "rgb(20,20,20)", White: "rgb(200,200,200)", Yellow: "rgb(128,128,0)",
  "FR4 natural": "rgba(109,116,75,0.831)", "PTFE natural": "rgba(252,252,250,0.902)", Polyimide: "rgba(205,130,0,0.667)", "Phenolic natural": "rgba(92,17,6,0.902)", Aluminum: "rgb(213,213,213)",
  "Not specified": "rgb(80,80,80)",
};
/** A stackup colour (a KiCad name or #RRGGBBAA) as CSS; "" when it is not one. */
export function colorCss(c: string | undefined): string {
  if (!c) return NAMED["Not specified"];
  if (NAMED[c]) return NAMED[c];
  const m = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})?$/i.exec(c.trim());
  if (m) return `rgba(${parseInt(m[1], 16)},${parseInt(m[2], 16)},${parseInt(m[3], 16)},${m[4] ? +(parseInt(m[4], 16) / 255).toFixed(3) : 1})`;
  const named = Object.entries(CUSTOM_COLORS).find(([n]) => n === c);
  return named ? colorCss(named[1]) : "";
}
/** The name a #RRGGBBAA colour is offered under in the dialog. */
export const colorLabel = (c: string): string => (Object.entries(CUSTOM_COLORS).find(([, v]) => v === c) || [c])[0];
/** The colour of a dielectric's material as KiCad names it. */
function dielectricColor(material: string): string | undefined {
  if (/polyimide|adhesive|coverlay|felios|kapton/i.test(material)) return "Polyimide";
  if (/ptfe|teflon|rogers/i.test(material)) return "PTFE natural";
  if (/alumin/i.test(material)) return "Aluminum";
  if (/pet\b/i.test(material)) return undefined;
  return "FR4 natural";
}

export interface ApplyColors { mask?: string; silk?: string; coverlay?: string }
/** The colours a fab ships by default. */
export function defaultColors(vendor: string): Required<ApplyColors> {
  const v = vendorOf(vendor);
  return { mask: v.mask[0] || "Green", silk: v.silk[0] || "White", coverlay: (v.coverlay || ["Yellow"])[0] };
}

/** The board stack of a build, every row filled in: masks or coverlay, copper, dielectrics, silkscreen and paste. */
export function applyFabStackup(build: Build, current: StackupLayer[], colors?: ApplyColors): StackupLayer[] {
  const names = copperNames(build.copper.length), v = vendorOf(build.vendor), col = { ...defaultColors(build.vendor), ...(colors || {}) };
  const layers: StackupLayer[] = [];
  const keep = (n: string): StackupLayer | undefined => current.find((l) => l.name === n);
  const silk = (side: "F" | "B"): StackupLayer => ({ ...(keep(`${side}.SilkS`) || {}), name: `${side}.SilkS`, type: `${side === "F" ? "Top" : "Bottom"} Silk Screen`, color: col.silk,
    material: keep(`${side}.SilkS`)?.material || "Liquid Photo" });
  const paste = (side: "F" | "B"): StackupLayer => ({ ...(keep(`${side}.Paste`) || {}), name: `${side}.Paste`, type: `${side === "F" ? "Top" : "Bottom"} Solder Paste` });
  const mask = (side: "F" | "B"): StackupLayer => {
    const type = `${side === "F" ? "Top" : "Bottom"} Solder Mask`;
    const cov = side === "B" && build.coverlayBottom !== undefined ? build.coverlayBottom : build.coverlay;
    if (side === "B" && cov === null) return { name: `${side}.Mask`, type, material: "None", thickness: 0, epsilonR: 1, lossTangent: 0 };
    if (cov) return { name: `${side}.Mask`, type, material: cov.material, thickness: cov.thickness, epsilonR: cov.epsilonR, lossTangent: cov.lossTangent ?? 0, color: cov.thickness ? col.coverlay : undefined };
    return { name: `${side}.Mask`, type, material: "Liquid Ink", thickness: build.mask ?? v.maskThickness ?? 0.01, epsilonR: v.maskEr ?? 3.3, lossTangent: 0, color: col.mask };
  };
  layers.push(silk("F"), paste("F"), mask("F"));
  names.forEach((name, index) => {
    layers.push({ name, type: "copper", thickness: build.copper[index] });
    const gap = build.gaps[index];
    if (!gap) return;
    const sheets = (Array.isArray(gap[0]) ? gap : [gap]) as Gap[];
    const [type, material, thickness, epsilonR, lossTangent] = sheets[0];
    const colorOf = (m: string): string | undefined => build.dielectricColor || dielectricColor(m);
    const layer: StackupLayer = { name: `dielectric ${index + 1}`, type, material, thickness, epsilonR, lossTangent: lossTangent ?? 0.02, color: colorOf(material) };
    // DIELECTRIC_PRMS sublayers: the other sheets of the gap (BOARD_STACKUP_ITEM::AddDielectricPrms)
    if (sheets.length > 1) layer.subs = sheets.slice(1).map(([, m, t, er, lt]) => ({ thickness: t, material: m, epsilonR: er ?? 4.5, lossTangent: lt ?? 0.02, color: colorOf(m) }));
    layers.push(layer);
  });
  layers.push(mask("B"), paste("B"), silk("B"));
  return layers;
}

/** The flex part of a rigid-flex build as Place > Rigid-Flex keeps it (pcb-tools/rigid-flex FlexStackup). */
export function flexPartOf(build: Build): { name: string; layers: string[]; copper: number; core: number; coreMaterial: string; epsilonR: number; coverlayTop: number; coverlayBottom: number; coverlayMaterial: string; dynamic: boolean } | null {
  if (!build.flex) return null;
  const names = copperNames(build.copper.length), f = build.flex;
  return { name: build.id, layers: f.layers.map((i) => names[i]), copper: f.copper, core: f.core, coreMaterial: f.coreMaterial, epsilonR: f.epsilonR,
    coverlayTop: f.coverlay, coverlayBottom: f.coverlay, coverlayMaterial: f.coverlayMaterial, dynamic: false };
}

/** The build's stack thickness: copper, dielectrics and masks or coverlay (what Board Setup shows). */
export function buildThickness(build: Build): number {
  let t = 0; for (const l of applyFabStackup(build, [])) { if (/Silk|Paste/.test(l.type)) continue; t += l.thickness || 0; for (const s of l.subs || []) t += s.thickness; }
  return +t.toFixed(4);
}

export function outer50Ohm(build: Build): number | null {
  const layers = applyFabStackup(build, []).filter((l) => l.type === "copper" || l.name.startsWith("dielectric "))
    .map((l) => {
      // a gap of several sheets: their total thickness, and the thickness-weighted Er
      const sheets = [{ t: l.thickness ?? 0, er: l.epsilonR ?? 1 }, ...(l.subs || []).map((x) => ({ t: x.thickness, er: x.epsilonR }))];
      const t = sheets.reduce((a, x) => a + x.t, 0);
      return { name: l.name, copper: l.type === "copper", thickness: t, er: t ? sheets.reduce((a, x) => a + x.t * x.er, 0) / t : 1 };
    });
  const trace = traceOn({ layers, assumed: false }, "F.Cu");
  return trace ? widthFor(trace, 50) : null;
}

/** A one-line label for the stackup list. */
export function buildLabel(b: Build): string {
  const n = layerCount(b);
  return `${n} layer${n === 1 ? "" : "s"} · ${b.id} · ${b.nominal} mm nominal${b.derived ? " · derived" : ""}`;
}

// ---------------------------------------------------------------- order options
// The stackups of one fab and board type picked the way the fab's order page asks for them (JLCPCB's "Layers",
// "PCB Thickness", "Outer Copper Weight", "Inner Copper Weight", PCBWay's residual copper, the material), one
// dropdown each, ending in the stackup itself when more than one build is left.  Each dropdown offers only the values
// some build still has after the choices above it, so every combination resolves to a published stackup.
export type OptionKey = "layers" | "thickness" | "outer" | "inner" | "residual" | "material" | "build";
export const OPTION_KEYS: [key: OptionKey, label: string][] = [
  ["layers", "Layers"], ["thickness", "Board thickness"], ["outer", "Outer copper"], ["inner", "Inner copper"],
  ["residual", "Residual copper"], ["material", "Material"], ["build", "Stackup"]];
/** Shown whenever the fab has a value for them, even a single one (the order page always has them). */
const ALWAYS: OptionKey[] = ["layers", "thickness", "outer"];

const OZ_STEPS: [number, string][] = [[0.25, "1/4"], [1 / 3, "1/3"], [0.5, "0.5"], [1, "1"], [1.5, "1.5"], [2, "2"], [2.5, "2.5"], [3, "3"], [3.5, "3.5"], [4, "4"], [4.5, "4.5"], [5, "5"]];
/** A finished copper thickness as the weight fabs sell it under (1 oz = 35 µm; plated outer layers round down). */
export function ozLabel(mm: number): string {
  const r = mm / 0.035; let best = OZ_STEPS[0];
  for (const s of OZ_STEPS) if (Math.abs(s[0] - r) < Math.abs(best[0] - r)) best = s;
  return `${best[1]} oz`;
}
/** The dielectric a build is sold as. */
function materialOf(b: Build): string {
  const sheets = b.gaps.flatMap((g) => (Array.isArray(g[0]) ? (g as Gap[]) : [g as Gap]));
  if (sheets.some(([, m]) => /\bPET\b/.test(m))) return "Transparent PET";
  if (b.type === "flex") return "Polyimide";
  if (b.type === "rigid-flex") return "FR-4 + polyimide";
  if (b.dielectricColor === cc("Black FR4")) return "Black FR-4";
  if (sheets.some(([, m]) => /FR408/i.test(m))) return "FR408-HR";
  if (sheets.some(([, m]) => /rogers|ptfe/i.test(m))) return "PTFE / Rogers";
  return "FR-4";
}
/** Every order option of a build: [value as shown, sort key]; "" when the option does not apply (inner copper of a
 *  2-layer board, residual copper the fab does not give). */
export function buildOptions(b: Build): Record<OptionKey, [string, number]> {
  const n = layerCount(b), res = /(\d+)% residual copper/.exec(b.id);
  return {
    layers: [`${n} layer${n === 1 ? "" : "s"}`, n],
    thickness: [`${b.nominal} mm`, b.nominal],
    outer: [ozLabel(b.copper[0]), b.copper[0]],
    inner: n > 2 ? [ozLabel(b.copper[1]), b.copper[1]] : ["", 0],
    residual: res ? [`${res[1]}%`, Number(res[1])] : ["", 0],
    material: [materialOf(b), 0],
    build: [b.id, 0],
  };
}

export interface OptionDim { key: OptionKey; label: string; values: string[]; value: string }
export type OptionPicks = Partial<Record<OptionKey, string>>;
/** The dropdowns for one fab and board type given the choices so far: each one's valid values and its value (the
 *  pick when it is still valid, else the first, or `prefer`'s), and the stackup they resolve to. */
export function resolveFabOptions(vendor: string, kind: BoardKind, picks: OptionPicks, prefer?: OptionPicks): { dims: OptionDim[]; build: Build | null; builds: Build[] } {
  const all = FAB_STACKUPS.filter((b) => b.vendor === vendor && b.type === kind);
  const opts = new Map(all.map((b) => [b, buildOptions(b)]));
  const varies = (key: OptionKey): boolean => new Set(all.map((b) => opts.get(b)![key][0])).size > 1;
  let pool = all; const dims: OptionDim[] = [];
  for (const [key, label] of OPTION_KEYS) {
    if (!pool.length) break;
    const seen = new Map<string, number>();
    for (const b of pool) { const [v, s] = opts.get(b)![key]; if (!seen.has(v)) seen.set(v, s); }
    // by the option's size, the stackups (JLC06161H-1080, -1080A, ...) by name; same order as the desktop
    const values = [...seen.keys()].sort((a, c) => (seen.get(a)! - seen.get(c)!) || (a < c ? -1 : a > c ? 1 : 0));
    const want = picks[key] !== undefined && seen.has(picks[key]!) ? picks[key]! : prefer && prefer[key] !== undefined && seen.has(prefer[key]!) ? prefer[key]! : values[0];
    pool = pool.filter((b) => opts.get(b)![key][0] === want);
    if (values.length === 1 && values[0] === "") continue;
    if (key === "build" ? values.length > 1 : ALWAYS.includes(key) || varies(key)) dims.push({ key, label, values, value: want });
  }
  return { dims, build: pool[0] || null, builds: all };
}

/** MCP / AI: the stackup that order options name.  Values match the dropdown text ("1.6 mm", "1 oz", "70%",
 *  "4 layers") or its number; an option that still has more than one value and was not given is an error naming them. */
export function matchFabOptions(vendor: string, kind: BoardKind, given: Partial<Record<OptionKey, string | number>>): { build: Build } | { error: string } {
  const v = VENDORS.find((x) => x.name.toLowerCase() === vendor.toLowerCase());
  if (!v) return { error: `vendor is one of ${VENDORS.map((x) => x.name).join(", ")}` };
  const norm = (s: string): string => s.toLowerCase().replace(/\s+/g, "").replace(/layers?$|mm$|oz$|%$|µm$|um$/, "");
  const picks: OptionPicks = {};
  for (const [key, label] of OPTION_KEYS) {
    const want = given[key]; if (want === undefined || want === null || want === "") continue;
    const { dims } = resolveFabOptions(v.name, kind, picks);
    const dim = dims.find((d) => d.key === key);
    const values = dim ? dim.values : [];
    const hit = values.find((x) => x.toLowerCase() === String(want).toLowerCase()) || values.find((x) => norm(x) === norm(String(want)))
      || (typeof want === "number" || /^[\d.]+$/.test(String(want).trim()) ? values.find((x) => !x.includes("/") && parseFloat(x) === Number(want)) : undefined);
    if (!hit) return { error: `${label.toLowerCase()} ${want} is not offered by ${v.name} (${kind})${values.length ? ` with the options before it; choose ${values.join(", ")}` : ""}` };
    picks[key] = hit;
  }
  const r = resolveFabOptions(v.name, kind, picks);
  if (!r.builds.length) return { error: `${v.name} publishes no ${kind} stackup` };
  const open = r.dims.filter((d) => d.values.length > 1 && picks[d.key] === undefined);
  if (open.length) return { error: `choose ${open.map((d) => `${d.key} (${d.values.join(", ")})`).join("; ")}` };
  return { build: r.build! };
}

/** What the box says under the dropdowns: what else the fab sells for the board type, its stiffeners, or that it
 *  publishes no layer-by-layer stackup for it. */
export function vendorNote(name: string, kind: BoardKind): string {
  const v = vendorOf(name), source = v.pages[kind] || "", flexy = kind === "flex" || kind === "rigid-flex";
  const any = FAB_STACKUPS.some((b) => b.vendor === v.name && b.type === kind);
  const notes = (v.notes || {})[kind] || "";
  const stiff = flexy && v.stiffeners && v.stiffeners.length ? `Stiffeners: ${v.stiffeners.map(([m, ts]) => (ts.length ? `${m} ${ts.join(", ")} mm` : m)).join("; ")} (draw them with Place > Rigid-Flex > Stiffener).` : "";
  const base = any ? "" : source ? `${v.name} publishes no layer-by-layer stackup for this board type.` : `${v.name} does not list this board type.`;
  return [base, notes, stiff].filter(Boolean).join(" ");
}

/** Where a board's stackup came from, as the project file keeps it (junction.fab_stackup): a manufacturer's stackup
 *  (by fab, board type and id) or a custom one.  A project without it is custom. */
export interface FabSource { source: "manufacturer" | "custom"; vendor?: string; type?: BoardKind; stackup?: string }
export function fabSourceOf(v: unknown): { mode: "manufacturer" | "custom"; build: Build | null } {
  const o = v && typeof v === "object" ? (v as Record<string, unknown>) : null;
  if (!o || o.source !== "manufacturer") return { mode: "custom", build: null };
  const build = FAB_STACKUPS.find((b) => b.id === o.stackup) || null;
  return { mode: "manufacturer", build };
}
export const fabSourceJson = (mode: "manufacturer" | "custom", build: Build | null): FabSource =>
  mode === "manufacturer" && build ? { source: "manufacturer", vendor: build.vendor, type: build.type, stackup: build.id } : { source: "custom" };
