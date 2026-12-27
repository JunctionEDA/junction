// _kit.ts — how the Mechanical CAD's own icons are drawn, in KiCad's icon language (resources/bitmaps_png/sources):
// a 24×24 box, flat colours from KiCad's icon palette (Kicad-Icon-Palette.gpl), 2 px outlines with round ends on
// the whole-pixel grid, blue for the thing made, red for the thing a tool adds or acts on, light grey for what was
// there before, white (black in the dark theme) to separate overlapping shapes, a red disc with a white sign for
// import / export / delete, solids drawn isometric (2:1) with a light top, a mid left and a dark right face.
//
// An icon is written once with colour tokens ($O, $B, …) and `k()` turns it into KiCad's two variants: the markup
// for the light icon theme and for the dark one (what KIcon draws in its .lt and .dk groups).  No ids, no
// gradients, no <svg> wrapper: the markup goes inside a viewBox="0 0 24 24".

export type CadKIcon = { light: string; dark: string };

/** The palette: [light theme, dark theme]. */
const PAL: { [token: string]: [string, string] } = {
  O: ["#545454", "#DED3DD"], // outline (primary grey)
  B: ["#1A81C4", "#42B8EB"], // primary blue
  A: ["#39B4EA", "#1A81C4"], // accent blue
  T: ["#39B4EA", "#42B8EB"], // a solid's top face
  U: ["#1A81C4", "#1A81C4"], // a solid's left face
  V: ["#0F71A8", "#0F71A8"], // a solid's right face (KiCad's dark blue)
  R: ["#BF2641", "#F2647E"], // red: what is added or acted on
  G: ["#F29100", "#F29100"], // gold, sparingly
  F: ["#F3F3F3", "#545454"], // area fill
  W: ["#FFFFFF", "#000000"], // separation
  K: ["#FFFFFF", "#FFFFFF"], // the sign on a red or blue disc
  L: ["#B9B9B9", "#848484"], // what was there before; ghosts
  M: ["#848484", "#848484"], // medium grey
  P: ["#C6C6C6", "#8F8F8F"], // a drawn shape's fill (KiCad's add_circle)
  C: ["#CECECE", "#CECECE"], // a grey solid's top face (KiCad's ortho cube)
  D: ["#A8A8A8", "#A8A8A8"], // a grey solid's left face
  E: ["#B9B9B9", "#8F8F8F"], // a grey solid's right face
  N: ["#489648", "#489648"], // PCB green
  Q: ["#006400", "#006400"], // PCB dark green
};

/** One icon from token markup: the light and the dark variant. */
export function k(markup: string): CadKIcon {
  const pick = (i: 0 | 1) => markup.replace(/\$([A-Z])/g, (_m, c: string) => (PAL[c] ? PAL[c][i] : _m));
  return { light: pick(0), dark: pick(1) };
}

const r2 = (v: number): string => String(Math.round(v * 100) / 100);
/** a polygon path from x,y pairs */
export const poly = (...p: number[]): string => { let d = ""; for (let i = 0; i < p.length; i += 2) d += (i ? "L" : "M") + r2(p[i]) + " " + r2(p[i + 1]); return d + "Z"; };
/** an open polyline path from x,y pairs */
export const line = (...p: number[]): string => { let d = ""; for (let i = 0; i < p.length; i += 2) d += (i ? "L" : "M") + r2(p[i]) + " " + r2(p[i + 1]); return d; };

/** a stroked path: round ends and joins */
export const s = (d: string, c = "$O", w = 2, extra = ""): string =>
  `<path d="${d}" fill="none" stroke="${c}" stroke-width="${w}" stroke-linecap="round" stroke-linejoin="round"${extra}/>`;
/** a stroked path with square corners (rectangles, frames) */
export const sq = (d: string, c = "$O", w = 2): string =>
  `<path d="${d}" fill="none" stroke="${c}" stroke-width="${w}" stroke-linecap="square" stroke-linejoin="miter"/>`;
/** a dashed path: construction, an axis, what was there before */
export const dash = (d: string, c = "$O", w = 1, pattern = "2 2"): string =>
  `<path d="${d}" fill="none" stroke="${c}" stroke-width="${w}" stroke-dasharray="${pattern}" stroke-linecap="butt"/>`;
/** a filled path */
export const f = (d: string, c = "$B"): string => `<path d="${d}" fill="${c}"/>`;
/** a filled path with an outline */
export const fo = (d: string, fill: string, stroke = "$O", w = 1): string =>
  `<path d="${d}" fill="${fill}" stroke="${stroke}" stroke-width="${w}" stroke-linejoin="round"/>`;
/** a filled disc */
export const dot = (x: number, y: number, r = 2, c = "$B"): string => `<circle cx="${r2(x)}" cy="${r2(y)}" r="${r2(r)}" fill="${c}"/>`;
/** a circle outline */
export const ring = (x: number, y: number, r: number, c = "$O", w = 2, fill = "none"): string =>
  `<circle cx="${r2(x)}" cy="${r2(y)}" r="${r2(r)}" fill="${fill}" stroke="${c}" stroke-width="${w}"/>`;
/** an ellipse, filled and/or outlined */
export const ell = (x: number, y: number, rx: number, ry: number, fill = "none", stroke = "none", w = 1, rot = 0): string =>
  `<ellipse cx="${r2(x)}" cy="${r2(y)}" rx="${r2(rx)}" ry="${r2(ry)}" fill="${fill}"${stroke !== "none" ? ` stroke="${stroke}" stroke-width="${w}"` : ""}${rot ? ` transform="rotate(${rot} ${r2(x)} ${r2(y)})"` : ""}/>`;
/** a filled rectangle */
export const rect = (x: number, y: number, w: number, h: number, c = "$B", rx = 0): string =>
  `<rect x="${r2(x)}" y="${r2(y)}" width="${r2(w)}" height="${r2(h)}"${rx ? ` rx="${r2(rx)}"` : ""} fill="${c}"/>`;
/** an outlined rectangle */
export const rectO = (x: number, y: number, w: number, h: number, c = "$O", sw = 2, fill = "none", rx = 0): string =>
  `<rect x="${r2(x)}" y="${r2(y)}" width="${r2(w)}" height="${r2(h)}"${rx ? ` rx="${r2(rx)}"` : ""} fill="${fill}" stroke="${c}" stroke-width="${sw}"/>`;
/** markup moved and scaled (a shape reused small, as an overlay) */
export const at = (x: number, y: number, scale: number, markup: string): string => `<g transform="translate(${r2(x)} ${r2(y)}) scale(${r2(scale)})">${markup}</g>`;

/** An arrow from (x1,y1) to (x2,y2): a stroke and a filled head; `halo` draws a separation edge under it first. */
export function arr(x1: number, y1: number, x2: number, y2: number, c = "$R", w = 2, head = 4, halo = false): string {
  const dx = x2 - x1, dy = y2 - y1, len = Math.hypot(dx, dy) || 1, ux = dx / len, uy = dy / len;
  const bx = x2 - ux * head, by = y2 - uy * head, hw = head * 0.62;
  const shaft = line(x1, y1, x2 - ux * head * 0.6, y2 - uy * head * 0.6), tip = poly(x2, y2, bx - uy * hw, by + ux * hw, bx + uy * hw, by - ux * hw);
  const under = halo ? s(shaft, "$W", w + 2.5) + `<path d="${tip}" fill="$W" stroke="$W" stroke-width="2.5" stroke-linejoin="round"/>` : "";
  return under + s(shaft, c, w) + `<path d="${tip}" fill="${c}" stroke="${c}" stroke-width="0.5" stroke-linejoin="round"/>`;
}
/** A double-headed arrow. */
export function arr2(x1: number, y1: number, x2: number, y2: number, c = "$R", w = 2, head = 3.6, halo = false): string {
  const mx = (x1 + x2) / 2, my = (y1 + y2) / 2;
  return arr(mx, my, x1, y1, c, w, head, halo) + arr(mx, my, x2, y2, c, w, head, halo);
}
/** A circular arrow: an arc of radius r about (cx,cy) from angle a0 to a1 (degrees, screen y down), head at a1. */
export function arcArrow(cx: number, cy: number, r: number, a0: number, a1: number, c = "$R", w = 2, head = 4, ry = r): string {
  const pt = (a: number): [number, number] => [cx + r * Math.cos((a * Math.PI) / 180), cy + ry * Math.sin((a * Math.PI) / 180)];
  const back = Math.sign(a1 - a0) * ((head * 0.75) / Math.max(r, ry)) * (180 / Math.PI);
  const [x0, y0] = pt(a0), [xe, ye] = pt(a1 - back), [xt, yt] = pt(a1);
  const large = Math.abs(a1 - back - a0) > 180 ? 1 : 0, sweep = a1 > a0 ? 1 : 0;
  // the head points along the tangent at its end
  const tx = -Math.sin((a1 * Math.PI) / 180) * r * Math.sign(a1 - a0), ty = Math.cos((a1 * Math.PI) / 180) * ry * Math.sign(a1 - a0);
  const tl = Math.hypot(tx, ty) || 1, ux = tx / tl, uy = ty / tl;
  const hx = xt + ux * head * 0.35, hy = yt + uy * head * 0.35, bx = hx - ux * head, by = hy - uy * head, hw = head * 0.62;
  return s(`M${r2(x0)} ${r2(y0)}A${r2(r)} ${r2(ry)} 0 ${large} ${sweep} ${r2(xe)} ${r2(ye)}`, c, w) +
    `<path d="${poly(hx, hy, bx - uy * hw, by + ux * hw, bx + uy * hw, by - ux * hw)}" fill="${c}" stroke="${c}" stroke-width="0.5" stroke-linejoin="round"/>`;
}

// ---------------------------------------------------------------- isometric solids
/** The screen point of a model point: a along the right edge, b along the left edge, z up, from the origin (ox,oy). */
export const iso = (ox: number, oy: number, a: number, b: number, z: number): [number, number] => [ox + a - b, oy - (a + b) / 2 - z];
/** An isometric box occupying [a0,a0+wa]×[b0,b0+wb]×[z0,z0+wz] from the origin (ox,oy): its three visible faces. */
export function box(ox: number, oy: number, a0: number, b0: number, z0: number, wa: number, wb: number, wz: number, top = "$T", left = "$U", right = "$V"): string {
  const P = (a: number, b: number, z: number) => iso(ox, oy, a, b, z);
  const a1 = a0 + wa, b1 = b0 + wb, z1 = z0 + wz;
  const rf = [P(a0, b0, z0), P(a1, b0, z0), P(a1, b0, z1), P(a0, b0, z1)];
  const lf = [P(a0, b0, z0), P(a0, b1, z0), P(a0, b1, z1), P(a0, b0, z1)];
  const tf = [P(a0, b0, z1), P(a1, b0, z1), P(a1, b1, z1), P(a0, b1, z1)];
  return f(poly(...lf.flat()), left) + f(poly(...rf.flat()), right) + f(poly(...tf.flat()), top);
}
/** The usual block of a solid icon: 8×8×7, its front corner at (12,21). */
export const BLOCK = (top = "$T", left = "$U", right = "$V"): string => box(12, 21, 0, 0, 0, 8, 8, 7, top, left, right);
/** A grey block (what was there; a part not acted on). */
export const GREY = ["$C", "$D", "$E"] as const;
/** A red block (what a tool adds). */
export const RED = ["$R", "$R", "$R"] as const;

/** An upright cylinder: bottom centre (cx,cy), radius rx (the ellipses are rx × rx/2), height h. */
export function cyl(cx: number, cy: number, rx: number, h: number, top = "$T", left = "$U", right = "$V"): string {
  const ry = rx / 2;
  const lhalf = `M${r2(cx - rx)} ${r2(cy - h)}V${r2(cy)}A${r2(rx)} ${r2(ry)} 0 0 0 ${r2(cx)} ${r2(cy + ry)}V${r2(cy - h)}Z`;
  const rhalf = `M${r2(cx)} ${r2(cy - h)}V${r2(cy + ry)}A${r2(rx)} ${r2(ry)} 0 0 0 ${r2(cx + rx)} ${r2(cy)}V${r2(cy - h)}Z`;
  return f(lhalf, left) + f(rhalf, right) + ell(cx, cy - h, rx, ry, top);
}
/** A flat isometric quad lying in the model's floor: a plane, a sheet, a board seen from above. */
export function flat(ox: number, oy: number, a0: number, b0: number, wa: number, wb: number, z = 0): number[] {
  const P = (a: number, b: number) => iso(ox, oy, a, b, z);
  return [P(a0, b0), P(a0 + wa, b0), P(a0 + wa, b0 + wb), P(a0, b0 + wb)].flat();
}
/** A reference plane: a flat quad filled in the accent blue, edged in the primary blue. */
export const PLANE = (fill = "$A", edge = "$B"): string => fo(poly(...flat(12, 20, 0, 0, 10, 10)), fill, edge, 1.5);
/** The plane drawn as a ghost: what a reference sits on. */
export const GHOST_PLANE = (): string => fo(poly(...flat(12, 21, 0, 0, 10, 10)), "$F", "$L", 1.5);

// ---------------------------------------------------------------- badges and marks
export type Sign = "plus" | "minus" | "up" | "down" | "x" | "check" | "edit" | "eq" | "refresh" | "play" | "bang";
/** KiCad's disc with a white sign (import3d, export_step, delete_cursor): red by default, with a separation ring. */
export function badge(sign: Sign, c = "$R", cx = 17.5, cy = 17.5, r = 5.5): string {
  const k = r * 0.5, L = (d: string) => s(d, "$K", 2);
  let g = "";
  switch (sign) {
    case "plus": g = L(`M${r2(cx - k)} ${r2(cy)}H${r2(cx + k)}M${r2(cx)} ${r2(cy - k)}V${r2(cy + k)}`); break;
    case "minus": g = L(`M${r2(cx - k)} ${r2(cy)}H${r2(cx + k)}`); break;
    case "up": g = L(`M${r2(cx)} ${r2(cy + k + 0.4)}V${r2(cy - k)}M${r2(cx - k * 0.85)} ${r2(cy - k * 0.15)}L${r2(cx)} ${r2(cy - k - 0.2)}L${r2(cx + k * 0.85)} ${r2(cy - k * 0.15)}`); break;
    case "down": g = L(`M${r2(cx)} ${r2(cy - k - 0.4)}V${r2(cy + k)}M${r2(cx - k * 0.85)} ${r2(cy + k * 0.15)}L${r2(cx)} ${r2(cy + k + 0.2)}L${r2(cx + k * 0.85)} ${r2(cy + k * 0.15)}`); break;
    case "x": g = L(`M${r2(cx - k * 0.8)} ${r2(cy - k * 0.8)}L${r2(cx + k * 0.8)} ${r2(cy + k * 0.8)}M${r2(cx + k * 0.8)} ${r2(cy - k * 0.8)}L${r2(cx - k * 0.8)} ${r2(cy + k * 0.8)}`); break;
    case "check": g = L(`M${r2(cx - k)} ${r2(cy + 0.1)}L${r2(cx - k * 0.25)} ${r2(cy + k * 0.8)}L${r2(cx + k)} ${r2(cy - k * 0.7)}`); break;
    case "eq": g = L(`M${r2(cx - k)} ${r2(cy - k * 0.45)}H${r2(cx + k)}M${r2(cx - k)} ${r2(cy + k * 0.45)}H${r2(cx + k)}`); break;
    case "edit": {
      const sx = cx - k * 0.3, sy = cy + k * 0.3, n = 0.95;
      g = `<path d="M${r2(sx)} ${r2(sy)}L${r2(cx + k * 0.95)} ${r2(cy - k * 0.95)}" stroke="$K" stroke-width="2.7"/>` +
        f(poly(cx - k * 1.05, cy + k * 1.05, sx - k * 0.2 + n, sy + k * 0.2 + n - 0.3, sx - k * 0.2 - n + 0.3, sy + k * 0.2 - n), "$K");
      break;
    }
    case "refresh": g = arcArrow(cx, cy, k * 1.05, -60, 210, "$K", 1.7, 3); break;
    case "play": g = f(poly(cx - k * 0.6, cy - k, cx + k, cy, cx - k * 0.6, cy + k), "$K"); break;
    case "bang": g = s(`M${r2(cx)} ${r2(cy - k)}V${r2(cy + k * 0.25)}`, "$K", 2) + dot(cx, cy + k, 1.05, "$K"); break;
  }
  return ring(cx, cy, r + 0.75, "$W", 1.5, c) + g;
}
/** A blue disc with a white check (KiCad's checked_ok), in a corner. */
export const okBadge = (cx = 17.5, cy = 17.5, r = 5.5): string => badge("check", "$B", cx, cy, r);

/** Gear outline: n teeth between radius ro (tips) and ri (roots) about (cx,cy). */
export function gearPath(cx: number, cy: number, ro: number, ri: number, n: number, phase = 0): string {
  const p: number[] = [];
  for (let i = 0; i < n; i++) {
    const a = (i / n) * Math.PI * 2 + phase, t = (Math.PI * 2) / n;
    for (const [frac, rr] of [[0, ri], [0.18, ro], [0.5, ro], [0.68, ri]] as const) p.push(cx + rr * Math.cos(a + t * frac), cy + rr * Math.sin(a + t * frac));
  }
  return poly(...p);
}
/** A regular polygon path (n corners on radius r, first corner at angle a0 degrees). */
export function ngon(cx: number, cy: number, r: number, n: number, a0 = -90): string {
  const p: number[] = [];
  for (let i = 0; i < n; i++) { const a = ((a0 + (360 * i) / n) * Math.PI) / 180; p.push(cx + r * Math.cos(a), cy + r * Math.sin(a)); }
  return poly(...p);
}
/** A circle as a path (to combine with other subpaths under one fill-rule="evenodd"). */
export const circ = (cx: number, cy: number, r: number): string => `M${r2(cx - r)} ${r2(cy)}a${r2(r)} ${r2(r)} 0 1 0 ${r2(2 * r)} 0a${r2(r)} ${r2(r)} 0 1 0 ${r2(-2 * r)} 0Z`;
/** A filled path with holes (subpaths cut out). */
export const fe = (d: string, c = "$B"): string => `<path d="${d}" fill="${c}" fill-rule="evenodd"/>`;
