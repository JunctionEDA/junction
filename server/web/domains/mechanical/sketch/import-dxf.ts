// import-dxf.ts — a DXF drawing read into shapes a sketch can take (import-shapes.ts).  Pure.
//
// Read: LINE, CIRCLE, ARC, LWPOLYLINE and POLYLINE (with bulges: their arcs stay arcs), ELLIPSE (whole and
// partial), SPLINE (control points with any knots and weights, exactly, as Bézier spans; a spline given only by
// fit points as a curve through them), POINT, and INSERT of a block (moved, turned, scaled, mirrored; nested).
// Left out and counted: text, dimensions, hatches, images, 3D entities, paper space.  Model space only; Z is
// dropped.  The unit comes from the header ($INSUNITS, else $MEASUREMENT); a file that says neither has none.
import type { Vec2 } from "../core/geometry";
import { IDENTITY, MAX_SHAPES, bsplineBeziers, compose, transformShape, type Affine, type Imported, type ImportedDrawing } from "./import-shapes";

interface Entity { type: string; codes: [number, string][] }

/** $INSUNITS → millimetres per unit, and a name */
const INSUNITS: { [code: number]: [number, string] } = {
  1: [25.4, "inches"], 2: [304.8, "feet"], 4: [1, "millimetres"], 5: [10, "centimetres"], 6: [1000, "metres"],
  8: [0.0000254, "microinches"], 9: [0.0254, "mils"], 10: [914.4, "yards"], 13: [0.001, "microns"], 14: [100, "decimetres"],
};

function pairs(text: string): [number, string][] {
  const lines = text.split(/\r\n|\r|\n/);
  const out: [number, string][] = [];
  for (let i = 0; i + 1 < lines.length; i += 2) {
    const code = parseInt(lines[i].trim(), 10);
    if (!Number.isFinite(code)) { i--; continue; }   // a stray line: resynchronise on the next one
    out.push([code, lines[i + 1].trim()]);
  }
  return out;
}

const first = (e: Entity, code: number): string | undefined => { for (const c of e.codes) if (c[0] === code) return c[1]; return undefined; };
const num = (e: Entity, code: number, fallback = 0): number => { const v = first(e, code); const n = v === undefined ? NaN : parseFloat(v); return Number.isFinite(n) ? n : fallback; };
const all = (e: Entity, code: number): number[] => e.codes.filter((c) => c[0] === code).map((c) => parseFloat(c[1]));
const rad = (deg: number): number => (deg * Math.PI) / 180;

/** The arc of a polyline segment from p to q with bulge b (the tangent of a quarter of its angle; positive: counter-clockwise). */
export function bulgeArc(p: Vec2, q: Vec2, b: number): Imported {
  const dx = q[0] - p[0], dy = q[1] - p[1], chord = Math.hypot(dx, dy);
  if (Math.abs(b) < 1e-12 || chord < 1e-12) return { kind: "line", a: p, b: q };
  const r = (chord * (1 + b * b)) / (4 * Math.abs(b));
  // the centre lies on the chord's left normal, (1 − b²) / (4 b) chords from its middle
  const h = (chord * (1 - b * b)) / (4 * b);
  const c: Vec2 = [(p[0] + q[0]) / 2 - (dy / chord) * h, (p[1] + q[1]) / 2 + (dx / chord) * h];
  const ap = Math.atan2(p[1] - c[1], p[0] - c[0]), aq = Math.atan2(q[1] - c[1], q[0] - c[0]);
  return b > 0 ? { kind: "arc", c, r, a0: ap, a1: aq } : { kind: "arc", c, r, a0: aq, a1: ap };
}

function polyline(pts: { p: Vec2; bulge: number }[], closed: boolean, out: Imported[]): void {
  const n = pts.length;
  for (let i = 0; i + 1 < n || (closed && i < n); i++) {
    const a = pts[i], b = pts[(i + 1) % n];
    if (n < 2 || (i === n - 1 && n < 3 && !a.bulge)) break;
    out.push(bulgeArc(a.p, b.p, a.bulge));
  }
}

/** Read a DXF file's text.  Throws an Error a person can read when it is not one. */
export function readDxf(text: string): ImportedDrawing {
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  if (/^AutoCAD Binary DXF/.test(text)) throw new Error("This is a binary DXF file. Save it as a text (ASCII) DXF and insert it again.");
  const ps = pairs(text);
  if (!ps.some((p) => p[0] === 0 && p[1] === "SECTION") && !ps.some((p) => p[0] === 0 && /^(LINE|LWPOLYLINE|CIRCLE|ARC|POLYLINE|SPLINE|ELLIPSE)$/.test(p[1]))) throw new Error("This is not a DXF file Junction can read (it has no drawing section).");
  let unitMm: number | null = null, unitName: string | null = null, measurement: number | null = null;
  const blocks = new Map<string, { base: Vec2; entities: Entity[] }>();
  const model: Entity[] = [];
  let section = "", block: { name: string; base: Vec2; entities: Entity[] } | null = null;
  let current: Entity | null = null;
  const close = (): void => {
    if (!current) return;
    const e = current; current = null;
    if (section === "BLOCKS") {
      if (e.type === "BLOCK") block = { name: first(e, 2) || "", base: [num(e, 10), num(e, 20)], entities: [] };
      else if (e.type === "ENDBLK") { if (block) blocks.set(block.name, { base: block.base, entities: block.entities }); block = null; }
      else if (block) block.entities.push(e);
    } else if (section === "ENTITIES" || section === "") model.push(e);
  };
  for (let i = 0; i < ps.length; i++) {
    const [code, value] = ps[i];
    if (code === 0) {
      close();
      if (value === "SECTION") { section = ps[i + 1] && ps[i + 1][0] === 2 ? ps[i + 1][1] : ""; i++; continue; }
      if (value === "ENDSEC") { section = "?"; continue; }
      if (value === "EOF") break;
      if (section === "BLOCKS" || section === "ENTITIES" || section === "") current = { type: value, codes: [] };
      continue;
    }
    if (section === "HEADER" && code === 9) {
      const next = ps[i + 1];
      if (value === "$INSUNITS" && next) { const u = INSUNITS[parseInt(next[1], 10)]; if (u) { unitMm = u[0]; unitName = u[1]; } }
      if (value === "$MEASUREMENT" && next) measurement = parseInt(next[1], 10);
      continue;
    }
    if (current) current.codes.push([code, value]);
  }
  close();
  if (unitMm === null && measurement !== null) { unitMm = measurement === 0 ? 25.4 : 1; unitName = measurement === 0 ? "inches" : "millimetres"; }

  const shapes: Imported[] = [];
  const skipped: { [kind: string]: number } = {};
  const skip = (kind: string): void => { skipped[kind] = (skipped[kind] || 0) + 1; };
  const emit = (list: Entity[], m: Affine, depth: number): void => {
    for (let i = 0; i < list.length; i++) {
      const e = list[i];
      if (shapes.length > MAX_SHAPES) return;
      if (num(e, 67) === 1) { skip("paper space"); continue; }
      const made: Imported[] = [];
      // an entity drawn on a plane facing −Z has its X mirrored (the "arbitrary axis" rule for 0, 0, −1)
      const flipped = num(e, 230, 1) < 0;
      switch (e.type) {
        case "LINE": made.push({ kind: "line", a: [num(e, 10), num(e, 20)], b: [num(e, 11), num(e, 21)] }); break;
        case "POINT": made.push({ kind: "point", p: [num(e, 10), num(e, 20)] }); break;
        case "CIRCLE": made.push({ kind: "circle", c: [num(e, 10), num(e, 20)], r: num(e, 40) }); break;
        case "ARC": made.push({ kind: "arc", c: [num(e, 10), num(e, 20)], r: num(e, 40), a0: rad(num(e, 50)), a1: rad(num(e, 51)) }); break;
        case "ELLIPSE": {
          const a0 = num(e, 41, 0), a1 = num(e, 42, Math.PI * 2);
          const whole = Math.abs(a1 - a0 - Math.PI * 2) < 1e-9 || Math.abs(a1 - a0) < 1e-12;
          made.push({ kind: "ellipse", c: [num(e, 10), num(e, 20)], major: [num(e, 11), num(e, 21)], ratio: num(e, 40, 1), ...(whole ? {} : { a0, a1 }) });
          break;
        }
        case "LWPOLYLINE": {
          const pts: { p: Vec2; bulge: number }[] = [];
          for (const c of e.codes) {
            if (c[0] === 10) pts.push({ p: [parseFloat(c[1]), 0], bulge: 0 });
            else if (c[0] === 20 && pts.length) pts[pts.length - 1].p[1] = parseFloat(c[1]);
            else if (c[0] === 42 && pts.length) pts[pts.length - 1].bulge = parseFloat(c[1]) || 0;
          }
          polyline(pts, (num(e, 70) & 1) === 1, made);
          break;
        }
        case "POLYLINE": {
          const flags = num(e, 70);
          const pts: { p: Vec2; bulge: number }[] = [];
          let j = i + 1;
          for (; j < list.length && list[j].type === "VERTEX"; j++) pts.push({ p: [num(list[j], 10), num(list[j], 20)], bulge: num(list[j], 42) });
          if (j < list.length && list[j].type === "SEQEND") j++;
          i = j - 1;
          if (flags & (16 | 64)) { skip("3D mesh"); break; }
          polyline(pts, (flags & 1) === 1, made);
          break;
        }
        case "SPLINE": {
          const degree = num(e, 71, 3), flags = num(e, 70);
          const xs = all(e, 10), ys = all(e, 20), knots = all(e, 40), weights = all(e, 41);
          const poles = xs.map((x, k): Vec2 => [x, ys[k] ?? 0]);
          const beziers = poles.length > degree && knots.length === poles.length + degree + 1 ? bsplineBeziers(degree, poles, knots, weights.length === poles.length ? weights : null) : [];
          if (beziers.length) made.push(...beziers);
          else {
            const fx = all(e, 11), fy = all(e, 21);
            const fit = fx.map((x, k): Vec2 => [x, fy[k] ?? 0]);
            if (fit.length >= 2) made.push({ kind: "spline", points: fit, closed: (flags & 1) === 1 && fit.length >= 3 });
            else if (poles.length >= 2 && poles.length <= 8) made.push({ kind: "bezier", poles });
            else skip("SPLINE");
          }
          break;
        }
        case "INSERT": {
          const b = blocks.get(first(e, 2) || "");
          if (!b || depth > 8) { skip("INSERT"); break; }
          const sx = num(e, 41, 1), sy = num(e, 42, 1), a = rad(num(e, 50)), cos = Math.cos(a), sin = Math.sin(a);
          const cols = Math.max(1, num(e, 70, 1)), rows = Math.max(1, num(e, 71, 1)), dc = num(e, 44), dr = num(e, 45);
          for (let r = 0; r < rows; r++) for (let c = 0; c < cols; c++) {
            // base point to the origin, scale, turn, then to the insertion point (plus the array's step, turned)
            const ox = num(e, 10) + (c * dc) * cos - (r * dr) * sin, oy = num(e, 20) + (c * dc) * sin + (r * dr) * cos;
            const place: Affine = [cos * sx, sin * sx, -sin * sy, cos * sy, ox - (cos * sx * b.base[0] - sin * sy * b.base[1]), oy - (sin * sx * b.base[0] + cos * sy * b.base[1])];
            emit(b.entities, compose(m, flipped ? compose(place, [-1, 0, 0, 1, 0, 0]) : place), depth + 1);
          }
          break;
        }
        case "VERTEX": case "SEQEND": case "ATTRIB": case "ATTDEF": case "VIEWPORT": break;
        default: skip(e.type);
      }
      const own: Affine = flipped && e.type !== "LINE" && e.type !== "POINT" && e.type !== "ELLIPSE" && e.type !== "SPLINE" ? compose(m, [-1, 0, 0, 1, 0, 0]) : m;
      for (const s of made) shapes.push(...(own === IDENTITY ? [s] : transformShape(s, own)));
    }
  };
  emit(model, IDENTITY, 0);
  if (shapes.length > MAX_SHAPES) throw new Error(`The drawing has more than ${MAX_SHAPES.toLocaleString("en-US")} curves: too many for one sketch. Insert a part of it, or a simpler drawing.`);
  if (!shapes.length) throw new Error(Object.keys(skipped).length ? "The drawing has nothing a sketch can take (only text, dimensions, hatches or 3D entities)." : "The DXF file has no entities in it.");
  return { shapes, unitMm, unitName, skipped };
}
