// plugins/ipc7351.ts — built-in IPC-7351B land pattern wizards for the Footprint Wizard (editor/fpwizard.ts), the
// footprint calculator Altium ships and KiCad has only as Python plugin scripts.  From a datasheet's package
// dimensions (min / max) each wizard computes the pads with the IPC-7351B equations, then draws the Fab outline,
// silkscreen, courtyard and the ${REFERENCE} text, named the IPC way (e.g. SOIC127P600X175-8N).
//
//   Z = Lmin + 2 Jt + √(CL² + F² + P²)                      outer pad edge to edge
//   G = Smax,rms − 2 Jh − √(CS,rms² + F² + P²)               inner pad edge to edge
//   X = Wmin + 2 Js + √(CW² + F² + P²)                      pad width
//   with S = L − 2 T, CS,rms = √(CL² + 2 CT²), Smax,rms = Smax − (CS − CS,rms) / 2, F = 0.05, P = 0.025 (mm);
//   Z rounds up and G down to 0.05 mm, X up to 0.05 mm (the standard's round-off); the courtyard is the pads and the
//   body grown by the density level's excess and rounded to 0.05 mm.
//
// Families: chip (R, C, L, two terminals), gull wing (SOIC, SOP, TSSOP, SSOP, QFP), flat no-lead (QFN, DFN, SON,
// with an exposed pad), BGA.  The density level picks the fillet goals: M (most, hand soldering, wave), N (nominal,
// the default), L (least, dense boards).
//
// They are offered under the plugin id below and answer the same requests a plugin wizard does.
export const IPC_PLUGIN = "junction.ipc7351";

type Level = "M" | "N" | "L";
interface Goals { toe: number; heel: number; side: number; court: number }
/** IPC-7351B fillet goals (Tables 3-2 to 3-17), mm, by family and density level. */
export const FILLETS: Record<"gull" | "gullFine" | "chip" | "chipSmall" | "noLead", Record<Level, Goals>> = {
  gull: { M: { toe: 0.55, heel: 0.45, side: 0.05, court: 0.5 }, N: { toe: 0.35, heel: 0.35, side: 0.03, court: 0.25 }, L: { toe: 0.15, heel: 0.25, side: 0.01, court: 0.1 } },
  gullFine: { M: { toe: 0.55, heel: 0.45, side: 0.01, court: 0.5 }, N: { toe: 0.35, heel: 0.35, side: -0.02, court: 0.25 }, L: { toe: 0.15, heel: 0.25, side: -0.04, court: 0.1 } },
  chip: { M: { toe: 0.55, heel: 0.0, side: 0.05, court: 0.5 }, N: { toe: 0.35, heel: 0.0, side: 0.0, court: 0.25 }, L: { toe: 0.15, heel: 0.0, side: -0.05, court: 0.1 } },
  chipSmall: { M: { toe: 0.3, heel: 0.0, side: 0.05, court: 0.2 }, N: { toe: 0.2, heel: 0.0, side: 0.0, court: 0.15 }, L: { toe: 0.1, heel: 0.0, side: -0.05, court: 0.1 } },
  noLead: { M: { toe: 0.4, heel: 0.0, side: 0.05, court: 0.5 }, N: { toe: 0.3, heel: 0.0, side: 0.0, court: 0.25 }, L: { toe: 0.2, heel: 0.0, side: -0.05, court: 0.1 } },
};
const F = 0.05, P = 0.025;
const up = (v: number, g = 0.05): number => Math.ceil(v / g - 1e-9) * g;
const down = (v: number, g = 0.05): number => Math.floor(v / g + 1e-9) * g;
const r3 = (v: number): number => Math.round(v * 1000) / 1000;

/** The IPC-7351B pad for one pair of opposite terminations: Z, G, X and the pad's length and centre. */
export function landPattern(o: { Lmin: number; Lmax: number; Tmin: number; Tmax: number; Wmin: number; Wmax: number; goals: Goals }): { Z: number; G: number; X: number; padLen: number; centre: number } {
  const CL = o.Lmax - o.Lmin, CT = o.Tmax - o.Tmin, CW = o.Wmax - o.Wmin;
  const Smin = o.Lmin - 2 * o.Tmax, Smax = o.Lmax - 2 * o.Tmin;
  const CS = Smax - Smin, CSrms = Math.sqrt(CL * CL + 2 * CT * CT), SmaxRms = Smax - (CS - CSrms) / 2;
  const Z = up(o.Lmin + 2 * o.goals.toe + Math.sqrt(CL * CL + F * F + P * P));
  let G = down(SmaxRms - 2 * o.goals.heel - Math.sqrt(CSrms * CSrms + F * F + P * P));
  if (G < 0) G = 0;
  const X = up(o.Wmin + 2 * o.goals.side + Math.sqrt(CW * CW + F * F + P * P));
  return { Z: r3(Z), G: r3(G), X: r3(X), padLen: r3((Z - G) / 2), centre: r3((Z + G) / 4) };
}

// ---------------------------------------------------------------- footprint text
interface Pad { name: string; x: number; y: number; w: number; h: number; shape?: "roundrect" | "rect" | "circle"; paste?: boolean; layers?: string }
interface Built { name: string; descr: string; tags: string; pads: Pad[]; body: [number, number]; extraFab?: string[]; pin1: [number, number] | null; smd: boolean; height: number }
const q = (s: string): string => '"' + s.replace(/\\/g, "\\\\").replace(/"/g, '\\"') + '"';
const n = (v: number): string => String(r3(v));
const line = (x1: number, y1: number, x2: number, y2: number, layer: string, w: number): string => `(fp_line (start ${n(x1)} ${n(y1)}) (end ${n(x2)} ${n(y2)}) (stroke (width ${w}) (type solid)) (layer ${q(layer)}))`;

/** The .kicad_mod text of a built pattern: pads, Fab body with a pin 1 chamfer, silkscreen clear of the pads, the courtyard. */
export function footprintText(b: Built, court: number): string {
  const [bw, bh] = b.body; const hx = bw / 2, hy = bh / 2;
  let x0 = -hx, y0 = -hy, x1 = hx, y1 = hy;
  for (const p of b.pads) { x0 = Math.min(x0, p.x - p.w / 2); x1 = Math.max(x1, p.x + p.w / 2); y0 = Math.min(y0, p.y - p.h / 2); y1 = Math.max(y1, p.y + p.h / 2); }
  const cx0 = down(x0 - court, 0.05), cy0 = down(y0 - court, 0.05), cx1 = up(x1 + court, 0.05), cy1 = up(y1 + court, 0.05);
  const out: string[] = [];
  out.push(`(footprint ${q(b.name)}`, `\t(layer "F.Cu")`, `\t(descr ${q(b.descr)})`, `\t(tags ${q(b.tags)})`);
  out.push(`\t(property "Reference" "REF**" (at 0 ${n(cy0 - 1)} 0) (layer "F.SilkS") (effects (font (size 1 1) (thickness 0.15))))`);
  out.push(`\t(property "Value" ${q(b.name)} (at 0 ${n(cy1 + 1)} 0) (layer "F.Fab") (effects (font (size 1 1) (thickness 0.15))))`);
  out.push(`\t(attr ${b.smd ? "smd" : "through_hole"})`);
  // Fab: the body with a 1 mm (or a quarter of the short side) chamfer at pin 1
  const ch = Math.min(1, Math.min(bw, bh) / 4);
  if (b.pin1) out.push("\t" + `(fp_poly (pts (xy ${n(-hx + ch)} ${n(-hy)}) (xy ${n(hx)} ${n(-hy)}) (xy ${n(hx)} ${n(hy)}) (xy ${n(-hx)} ${n(hy)}) (xy ${n(-hx)} ${n(-hy + ch)})) (stroke (width 0.1) (type solid)) (fill no) (layer "F.Fab"))`);
  else out.push("\t" + `(fp_rect (start ${n(-hx)} ${n(-hy)}) (end ${n(hx)} ${n(hy)}) (stroke (width 0.1) (type solid)) (fill no) (layer "F.Fab"))`);
  for (const e of b.extraFab || []) out.push("\t" + e);
  const ts = Math.max(0.4, Math.min(1, Math.min(bw, bh) * 0.3));
  out.push(`\t(fp_text user "\${REFERENCE}" (at 0 0 0) (layer "F.Fab") (effects (font (size ${n(ts)} ${n(ts)}) (thickness ${n(ts * 0.15)}))))`);
  // silkscreen: the body edges that do not run under a pad (kept 0.2 mm off copper), and a pin 1 dot
  const sw = 0.12, gap = 0.2 + sw / 2, sx = hx + sw / 2, sy = hy + sw / 2;
  const clearOf = (ax: number, ay: number, bx: number, by: number): [number, number][] => {
    // the parts of a horizontal or vertical silk line outside every pad grown by gap
    const horiz = Math.abs(ay - by) < 1e-9; let segs: [number, number][] = [[horiz ? Math.min(ax, bx) : Math.min(ay, by), horiz ? Math.max(ax, bx) : Math.max(ay, by)]];
    for (const p of b.pads) {
      const px0 = p.x - p.w / 2 - gap, px1 = p.x + p.w / 2 + gap, py0 = p.y - p.h / 2 - gap, py1 = p.y + p.h / 2 + gap;
      const across = horiz ? ay > py0 && ay < py1 : ax > px0 && ax < px1; if (!across) continue;
      const [c0, c1] = horiz ? [px0, px1] : [py0, py1];
      segs = segs.flatMap(([s, e]) => (c1 <= s || c0 >= e ? [[s, e]] : [[s, Math.min(e, c0)], [Math.max(s, c1), e]].filter(([u, v]) => v - u > 0.1)) as [number, number][]);
    }
    return segs;
  };
  for (const [ax, ay, bx, by] of [[-sx, -sy, sx, -sy], [-sx, sy, sx, sy], [-sx, -sy, -sx, sy], [sx, -sy, sx, sy]] as [number, number, number, number][]) {
    const horiz = ay === by;
    for (const [s, e] of clearOf(ax, ay, bx, by)) out.push("\t" + (horiz ? line(s, ay, e, ay, "F.SilkS", sw) : line(ax, s, ax, e, "F.SilkS", sw)));
  }
  if (b.pin1) {
    const p1 = b.pads[0]; const dx = p1.x < 0 ? -1 : 1;
    const dot: [number, number] = Math.abs(p1.x) >= Math.abs(p1.y) ? [p1.x + dx * (p1.w / 2 + gap + 0.15), p1.y] : [p1.x, p1.y - (p1.h / 2 + gap + 0.15)];
    out.push(`\t(fp_circle (center ${n(dot[0])} ${n(dot[1])}) (end ${n(dot[0] + 0.1)} ${n(dot[1])}) (stroke (width 0.2) (type solid)) (fill yes) (layer "F.SilkS"))`);
  }
  out.push(`\t(fp_rect (start ${n(cx0)} ${n(cy0)}) (end ${n(cx1)} ${n(cy1)}) (stroke (width 0.05) (type solid)) (fill no) (layer "F.CrtYd"))`);
  for (const p of b.pads) {
    const shape = p.shape || "roundrect";
    const layers = p.layers || (p.paste === false ? '"F.Cu" "F.Mask"' : '"F.Cu" "F.Mask" "F.Paste"');
    const rr = shape === "roundrect" ? ` (roundrect_rratio ${n(Math.min(0.25, 0.1 / Math.max(1e-6, Math.min(p.w, p.h))))})` : "";
    out.push(`\t(pad ${q(p.name)} smd ${shape} (at ${n(p.x)} ${n(p.y)}) (size ${n(p.w)} ${n(p.h)}) (layers ${layers})${rr})`);
  }
  out.push(")");
  return out.join("\n") + "\n";
}

// ---------------------------------------------------------------- the families
interface Param { name: string; value: string; units: string; hint?: string }
interface Wizard { id: string; name: string; description: string; pages: { name: string; params: Param[] }[]; build(v: Record<string, string>): { footprint: string | null; messages: string } }
const num = (v: string | undefined, d = 0): number => { const x = Number(String(v ?? "").trim()); return isFinite(x) ? x : d; };
const level = (v: string | undefined): Level => (v === "M (most)" ? "M" : v === "L (least)" ? "L" : "N");
const LEVELS = "N (nominal),M (most),L (least)";
/** The optional page that overrides the density level's fillet goals (empty: the table's). */
const FILLET_PAGE = { name: "Fillet goals", params: [
  { name: "Toe", value: "", units: "string", hint: "mm; empty for the density level's goal" }, { name: "Heel", value: "", units: "string", hint: "mm; empty for the density level's goal" },
  { name: "Side", value: "", units: "string", hint: "mm; empty for the density level's goal" }, { name: "Courtyard excess", value: "", units: "string", hint: "mm; empty for the density level's" }] };
function goalsFor(base: Goals, v: Record<string, string>): Goals {
  const o = (k: string, d: number): number => { const t = String(v[k] ?? "").trim(); const x = Number(t); return t && isFinite(x) ? x : d; };
  return { toe: o("Toe", base.toe), heel: o("Heel", base.heel), side: o("Side", base.side), court: o("Courtyard excess", base.court) };
}
const code = (v: number): string => String(Math.round(v * 100));
const hgt = (v: number): string => String(Math.round(v * 100));

const chip: Wizard = {
  id: "ipc_chip", name: "IPC-7351B Chip (R, C, L)", description: "Two-terminal chip resistor, capacitor or inductor from its body and terminal dimensions",
  pages: [{ name: "Package", params: [
    { name: "Prefix", value: "RESC", units: "RESC,CAPC,INDC,DIOC,LEDC", hint: "IPC name prefix: RESC resistor, CAPC capacitor, INDC inductor" },
    { name: "Body length min", value: "1.5", units: "mm", hint: "L, terminal end to terminal end" }, { name: "Body length max", value: "1.7", units: "mm" },
    { name: "Body width min", value: "0.7", units: "mm" }, { name: "Body width max", value: "0.9", units: "mm" },
    { name: "Terminal length min", value: "0.15", units: "mm" }, { name: "Terminal length max", value: "0.45", units: "mm" },
    { name: "Height max", value: "0.55", units: "mm" }, { name: "Density level", value: "N (nominal)", units: LEVELS }] }, FILLET_PAGE],
  build(v) {
    const L0 = num(v["Body length min"]), L1 = num(v["Body length max"]), W0 = num(v["Body width min"]), W1 = num(v["Body width max"]);
    const T0 = num(v["Terminal length min"]), T1 = num(v["Terminal length max"]), H = num(v["Height max"]); const lv = level(v["Density level"]);
    if (!(L1 >= L0 && L0 > 0 && W1 >= W0 && W0 > 0 && T1 >= T0 && T0 > 0 && 2 * T1 < L1)) return { footprint: null, messages: "Check the dimensions: every max must be at least its min, and the terminals must be shorter than half the body." };
    const goals = goalsFor((L0 < 1.5 ? FILLETS.chipSmall : FILLETS.chip)[lv], v);
    const lp = landPattern({ Lmin: L0, Lmax: L1, Tmin: T0, Tmax: T1, Wmin: W0, Wmax: W1, goals });
    const pre = v.Prefix || "RESC";
    const name = `${pre}${code((L0 + L1) / 2)}X${code((W0 + W1) / 2)}X${hgt(H)}${lv}`;
    const fp = footprintText({ name, descr: `IPC-7351B ${pre} chip, body ${r3((L0 + L1) / 2)} x ${r3((W0 + W1) / 2)} mm, density level ${lv}; Z ${lp.Z} G ${lp.G} X ${lp.X}`, tags: `${pre.toLowerCase()} chip ipc-7351`,
      pads: [{ name: "1", x: -lp.centre, y: 0, w: lp.padLen, h: lp.X }, { name: "2", x: lp.centre, y: 0, w: lp.padLen, h: lp.X }],
      body: [(L0 + L1) / 2, (W0 + W1) / 2], pin1: pre === "DIOC" || pre === "LEDC" ? [-1, 0] : null, smd: true, height: H }, goals.court);
    return { footprint: fp, messages: `Z ${lp.Z} mm, G ${lp.G} mm, X ${lp.X} mm: pads ${lp.padLen} x ${lp.X} mm at ±${lp.centre} mm` };
  },
};

const gull: Wizard = {
  id: "ipc_gullwing", name: "IPC-7351B Gull Wing (SOIC, SOP, QFP)", description: "Dual-row (SOIC, SOP, TSSOP, SSOP) or quad (QFP) gull-wing leads from the datasheet dimensions",
  pages: [{ name: "Package", params: [
    { name: "Rows", value: "2", units: "2,4", hint: "2 for SOIC / SOP, 4 for QFP" },
    { name: "Pins", value: "8", units: "integer", hint: "all pins (a QFP's on four sides)" },
    { name: "Pitch", value: "1.27", units: "mm", hint: "e" },
    { name: "Lead span min", value: "5.8", units: "mm", hint: "L (E for SOIC), toe to toe" }, { name: "Lead span max", value: "6.2", units: "mm" },
    { name: "Lead length min", value: "0.4", units: "mm", hint: "T (L in most datasheets), the foot" }, { name: "Lead length max", value: "1.27", units: "mm" },
    { name: "Lead width min", value: "0.31", units: "mm", hint: "b" }, { name: "Lead width max", value: "0.51", units: "mm" },
    { name: "Body length", value: "4.9", units: "mm", hint: "D, along the rows" }, { name: "Body width", value: "3.9", units: "mm", hint: "E1, across the rows" },
    { name: "Height max", value: "1.75", units: "mm" }, { name: "Density level", value: "N (nominal)", units: LEVELS }] }, FILLET_PAGE],
  build(v) {
    const rows = v.Rows === "4" ? 4 : 2, pins = Math.round(num(v.Pins)), e = num(v.Pitch);
    const L0 = num(v["Lead span min"]), L1 = num(v["Lead span max"]), T0 = num(v["Lead length min"]), T1 = num(v["Lead length max"]), W0 = num(v["Lead width min"]), W1 = num(v["Lead width max"]);
    const D = num(v["Body length"]), E1 = num(v["Body width"]), H = num(v["Height max"]); const lv = level(v["Density level"]);
    if (!(pins >= rows && pins % rows === 0 && e > 0 && L1 >= L0 && T1 >= T0 && W1 >= W0 && W0 > 0 && 2 * T1 < L1)) return { footprint: null, messages: `Pins must be a multiple of ${rows}; check that every max is at least its min.` };
    const goals = goalsFor((e <= 0.625 ? FILLETS.gullFine : FILLETS.gull)[lv], v);
    const lp = landPattern({ Lmin: L0, Lmax: L1, Tmin: T0, Tmax: T1, Wmin: W0, Wmax: W1, goals });
    let X = lp.X; if (e - X < 0.2) X = r3(down(e - 0.2, 0.01));   // keep a 0.2 mm gap between pads (solder mask web)
    const per = pins / rows; const pads: Pad[] = [];
    const off = (i: number): number => (i - (per - 1) / 2) * e;
    // pin 1 at the top left, counter-clockwise as seen from the top
    for (let i = 0; i < per; i++) pads.push({ name: String(pads.length + 1), x: -lp.centre, y: off(i), w: lp.padLen, h: X });
    if (rows === 4) for (let i = 0; i < per; i++) pads.push({ name: String(pads.length + 1), x: off(i), y: lp.centre, w: X, h: lp.padLen });
    for (let i = 0; i < per; i++) pads.push({ name: String(pads.length + 1), x: lp.centre, y: -off(i), w: lp.padLen, h: X });
    if (rows === 4) for (let i = 0; i < per; i++) pads.push({ name: String(pads.length + 1), x: -off(i), y: -lp.centre, w: X, h: lp.padLen });
    const fam = rows === 4 ? "QFP" : e >= 1.27 ? "SOIC" : "SOP";
    const name = rows === 4 ? `QFP${code(e)}P${code((L0 + L1) / 2)}X${code((L0 + L1) / 2)}X${hgt(H)}-${pins}${lv}` : `${fam}${code(e)}P${code((L0 + L1) / 2)}X${hgt(H)}-${pins}${lv}`;
    const fp = footprintText({ name, descr: `IPC-7351B ${fam}, ${pins} pins, pitch ${e} mm, density level ${lv}; Z ${lp.Z} G ${lp.G} X ${X}`, tags: `${fam.toLowerCase()} ipc-7351`,
      pads, body: rows === 4 ? [D, D] : [E1, D], pin1: [-1, -1], smd: true, height: H }, goals.court);
    return { footprint: fp, messages: `Z ${lp.Z} mm, G ${lp.G} mm, X ${X} mm: pads ${lp.padLen} x ${X} mm on rows ±${lp.centre} mm` };
  },
};

const noLead: Wizard = {
  id: "ipc_nolead", name: "IPC-7351B No-Lead (QFN, DFN, SON)", description: "Flat no-lead packages with terminals on two (DFN, SON) or four (QFN) sides and an optional exposed pad",
  pages: [{ name: "Package", params: [
    { name: "Rows", value: "4", units: "2,4", hint: "4 for QFN, 2 for DFN / SON" },
    { name: "Pins", value: "16", units: "integer", hint: "periphery pins, without the exposed pad" },
    { name: "Pitch", value: "0.5", units: "mm" },
    { name: "Body size min", value: "2.9", units: "mm", hint: "D = E, edge to edge (the terminals end at the body edge)" }, { name: "Body size max", value: "3.1", units: "mm" },
    { name: "Terminal length min", value: "0.3", units: "mm", hint: "L" }, { name: "Terminal length max", value: "0.5", units: "mm" },
    { name: "Terminal width min", value: "0.18", units: "mm", hint: "b" }, { name: "Terminal width max", value: "0.3", units: "mm" },
    { name: "Exposed pad", value: "1.7", units: "mm", hint: "D2 = E2, 0 for none" }, { name: "Exposed pad paste", value: "4", units: "1,4,9", hint: "paste openings on the exposed pad (about 50 % coverage when more than one)" },
    { name: "Height max", value: "1.0", units: "mm" }, { name: "Density level", value: "N (nominal)", units: LEVELS }] }, FILLET_PAGE],
  build(v) {
    const rows = v.Rows === "2" ? 2 : 4, pins = Math.round(num(v.Pins)), e = num(v.Pitch);
    const B0 = num(v["Body size min"]), B1 = num(v["Body size max"]), T0 = num(v["Terminal length min"]), T1 = num(v["Terminal length max"]), W0 = num(v["Terminal width min"]), W1 = num(v["Terminal width max"]);
    const EP = num(v["Exposed pad"]), paste = Math.round(num(v["Exposed pad paste"], 4)), H = num(v["Height max"]); const lv = level(v["Density level"]);
    if (!(pins >= rows && pins % rows === 0 && e > 0 && B1 >= B0 && T1 >= T0 && W1 >= W0 && W0 > 0)) return { footprint: null, messages: `Pins must be a multiple of ${rows}; check that every max is at least its min.` };
    const goals = goalsFor(FILLETS.noLead[lv], v);
    const lp = landPattern({ Lmin: B0, Lmax: B1, Tmin: T0, Tmax: T1, Wmin: W0, Wmax: W1, goals });
    let X = lp.X; if (e - X < 0.2) X = r3(down(e - 0.2, 0.01));
    const per = pins / rows; const pads: Pad[] = []; const off = (i: number): number => (i - (per - 1) / 2) * e;
    for (let i = 0; i < per; i++) pads.push({ name: String(pads.length + 1), x: -lp.centre, y: off(i), w: lp.padLen, h: X });
    if (rows === 4) for (let i = 0; i < per; i++) pads.push({ name: String(pads.length + 1), x: off(i), y: lp.centre, w: X, h: lp.padLen });
    for (let i = 0; i < per; i++) pads.push({ name: String(pads.length + 1), x: lp.centre, y: -off(i), w: lp.padLen, h: X });
    if (rows === 4) for (let i = 0; i < per; i++) pads.push({ name: String(pads.length + 1), x: -off(i), y: -lp.centre, w: X, h: lp.padLen });
    const extraNames: string[] = [];
    if (EP > 0) {
      const ep = String(pins + 1);
      pads.push({ name: ep, x: 0, y: 0, w: EP, h: EP, shape: "rect", paste: paste === 1 });
      if (paste > 1) {
        const k = Math.round(Math.sqrt(paste)); const cell = EP / k; const side = r3(cell * Math.sqrt(0.5));
        for (let i = 0; i < k; i++) for (let j = 0; j < k; j++) pads.push({ name: "", x: -EP / 2 + cell * (i + 0.5), y: -EP / 2 + cell * (j + 0.5), w: side, h: side, layers: '"F.Paste"' });
      }
      extraNames.push(`exposed pad ${EP} mm`);
    }
    const fam = rows === 4 ? "QFN" : "SON";
    const bn = (B0 + B1) / 2;
    const name = `${fam}${code(e)}P${code(bn)}X${code(bn)}X${hgt(H)}-${pins + (EP > 0 ? 1 : 0)}${lv}`;
    const fp = footprintText({ name, descr: `IPC-7351B ${fam}, ${pins} pins, pitch ${e} mm${EP > 0 ? ", " + extraNames.join(", ") : ""}, density level ${lv}; Z ${lp.Z} G ${lp.G} X ${X}`, tags: `${fam.toLowerCase()} dfn qfn ipc-7351`,
      pads, body: [bn, bn], pin1: [-1, -1], smd: true, height: H }, goals.court);
    const warn = EP > 0 && EP / 2 > lp.G / 2 - 0.2 ? ". The exposed pad comes within 0.2 mm of the terminal pads: make it smaller" : "";
    return { footprint: fp, messages: `Z ${lp.Z} mm, G ${lp.G} mm, X ${X} mm${warn}` };
  },
};

const BGA_ROWS = "ABCDEFGHJKLMNPRTUVWY";
/** A BGA row name: A … Y skipping I, O, Q, S, X, Z, then AA, AB … (JEDEC). */
export function bgaRow(i: number): string { const L = BGA_ROWS.length; return i < L ? BGA_ROWS[i] : BGA_ROWS[Math.floor(i / L) - 1] + BGA_ROWS[i % L]; }
const bga: Wizard = {
  id: "ipc_bga", name: "IPC-7351B BGA", description: "Ball grid array: non-solder-mask-defined lands sized from the ball diameter",
  pages: [{ name: "Package", params: [
    { name: "Columns", value: "8", units: "integer" }, { name: "Rows", value: "8", units: "integer" },
    { name: "Pitch", value: "0.8", units: "mm" }, { name: "Ball diameter", value: "0.4", units: "mm", hint: "nominal" },
    { name: "Body length", value: "7", units: "mm" }, { name: "Body width", value: "7", units: "mm" },
    { name: "Height max", value: "1.2", units: "mm" }, { name: "Density level", value: "N (nominal)", units: LEVELS }] }, FILLET_PAGE],
  build(v) {
    const cols = Math.round(num(v.Columns)), rows = Math.round(num(v.Rows)), e = num(v.Pitch), ball = num(v["Ball diameter"]);
    const D = num(v["Body length"]), E = num(v["Body width"]), H = num(v["Height max"]); const lv = level(v["Density level"]);
    if (!(cols > 0 && rows > 0 && e > 0 && ball > 0 && ball < e)) return { footprint: null, messages: "The ball must be smaller than the pitch." };
    // IPC-7351B reduces the land below the ball for collapsing balls: 25 % for balls of 0.55 mm and up, 20 % down to
    // 0.4 mm, 15 % below (Table 14-3)
    const red = ball >= 0.55 ? 0.25 : ball >= 0.4 ? 0.2 : 0.15;
    const land = r3(up(ball * (1 - red), 0.01));
    const pads: Pad[] = [];
    for (let r = 0; r < rows; r++) for (let c = 0; c < cols; c++) pads.push({ name: `${bgaRow(r)}${c + 1}`, x: (c - (cols - 1) / 2) * e, y: (r - (rows - 1) / 2) * e, w: land, h: land, shape: "circle" });
    const name = `BGA${cols * rows}C${code(e)}P${cols}X${rows}_${code(D)}X${code(E)}X${hgt(H)}${lv}`;
    const fp = footprintText({ name, descr: `IPC-7351B BGA ${cols} x ${rows}, pitch ${e} mm, ball ${ball} mm, land ${land} mm (non-solder-mask-defined)`, tags: "bga ipc-7351",
      pads, body: [D, E], pin1: [-1, -1], smd: true, height: H }, goalsFor(FILLETS.gull[lv], v).court);
    return { footprint: fp, messages: `Lands ${land} mm (ball ${ball} mm less ${Math.round(red * 100)} %)` };
  },
};

export const IPC_WIZARDS: Wizard[] = [chip, gull, noLead, bga];

/** The contributions the wizard dialog lists. */
export const ipcContributions = (): { plugin: string; pluginName: string; id: string; name: string; description: string; python: boolean }[] =>
  IPC_WIZARDS.map((w) => ({ plugin: IPC_PLUGIN, pluginName: "Junction IPC-7351B", id: w.id, name: w.name, description: w.description, python: false }));

/** One request, answered the way a plugin wizard answers (editor/fpwizard.ts). */
const values = new Map<string, string[][]>();
export function ipcWizardCall(id: string, req: unknown): unknown {
  const w = IPC_WIZARDS.find((x) => x.id === id); if (!w) throw new Error(`no wizard ${id}`);
  const r = (req || {}) as { op?: string; values?: string[][] };
  if (r.op === "reset") values.delete(id);
  if (r.op === "build" && Array.isArray(r.values)) values.set(id, r.values);
  const cur = values.get(id);
  const pages = w.pages.map((pg, i) => ({ name: pg.name, params: pg.params.map((p, j) => ({ name: p.name, value: cur && cur[i] && cur[i][j] !== undefined ? String(cur[i][j]) : p.value, units: p.units, hint: p.hint || "" })) }));
  const flat: Record<string, string> = {}; for (const pg of pages) for (const p of pg.params) flat[p.name] = p.value;
  const built = w.build(flat);
  return { name: w.name, description: w.description, pages, messages: built.messages, footprint: built.footprint };
}
