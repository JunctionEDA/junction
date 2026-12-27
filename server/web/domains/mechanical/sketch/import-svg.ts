// import-svg.ts — an SVG picture's outlines read into shapes a sketch can take (import-shapes.ts).  Pure: the
// file is read as text, with no DOM, so it works in the worker and in the assistant's tool host too.
//
// Read: path (every command: M L H V C S Q T A Z, absolute and relative), rect (with rounded corners), circle,
// ellipse, line, polyline, polygon, inside groups, with their `transform`s (matrix, translate, scale, rotate,
// skewX, skewY).  A cubic or quadratic curve becomes a Bézier curve of the sketch, exactly; an arc becomes an arc
// or a partial ellipse.  SVG's Y axis points down and a sketch's up: the drawing is turned over so that it
// looks as it does in a browser.
// Left out and counted: text, images, `use`, and whatever is inside defs, symbol, clipPath, mask, pattern and
// marker (things that are not drawn where they are written).  Fill and stroke are ignored: only geometry.
// The unit: with a width in real units and a viewBox, one user unit is width / viewBox width; otherwise one
// user unit is one CSS pixel (1/96 inch).
import type { Vec2 } from "../core/geometry";
import { IDENTITY, MAX_SHAPES, compose, transformShape, type Affine, type Imported, type ImportedDrawing } from "./import-shapes";

const UNIT_MM: { [u: string]: number } = { mm: 1, cm: 10, in: 25.4, pt: 25.4 / 72, pc: 25.4 / 6, px: 25.4 / 96, "": 25.4 / 96 };
const NUMBER = /[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?/g;

const attrs = (tag: string): { [name: string]: string } => {
  const out: { [name: string]: string } = {};
  const re = /([:\w-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  for (let m = re.exec(tag); m; m = re.exec(tag)) out[m[1]] = m[2] ?? m[3];
  return out;
};
const numbers = (s: string | undefined): number[] => (s ? (s.match(NUMBER) || []).map(Number) : []);
const length = (s: string | undefined, fallback = 0): number => { const n = s ? parseFloat(s) : NaN; return Number.isFinite(n) ? n : fallback; };

/** The matrix of a `transform` attribute. */
export function parseTransform(s: string | undefined): Affine {
  let m: Affine = IDENTITY;
  if (!s) return m;
  const re = /(matrix|translate|scale|rotate|skewX|skewY)\s*\(([^)]*)\)/g;
  for (let x = re.exec(s); x; x = re.exec(s)) {
    const v = numbers(x[2]);
    let t: Affine = IDENTITY;
    if (x[1] === "matrix" && v.length >= 6) t = [v[0], v[1], v[2], v[3], v[4], v[5]];
    else if (x[1] === "translate") t = [1, 0, 0, 1, v[0] || 0, v[1] || 0];
    else if (x[1] === "scale") t = [v[0] ?? 1, 0, 0, v[1] ?? v[0] ?? 1, 0, 0];
    else if (x[1] === "rotate") {
      const a = ((v[0] || 0) * Math.PI) / 180, c = Math.cos(a), sn = Math.sin(a), cx = v[1] || 0, cy = v[2] || 0;
      t = [c, sn, -sn, c, cx - c * cx + sn * cy, cy - sn * cx - c * cy];
    } else if (x[1] === "skewX") t = [1, 0, Math.tan(((v[0] || 0) * Math.PI) / 180), 1, 0, 0];
    else if (x[1] === "skewY") t = [1, Math.tan(((v[0] || 0) * Math.PI) / 180), 0, 1, 0, 0];
    m = compose(m, t);
  }
  return m;
}

/** An SVG elliptical arc (endpoint form) as a shape; a line when it has no radius. */
function svgArc(p: Vec2, q: Vec2, rx: number, ry: number, rot: number, large: boolean, sweep: boolean): Imported[] {
  rx = Math.abs(rx); ry = Math.abs(ry);
  if (!(rx > 0) || !(ry > 0) || (p[0] === q[0] && p[1] === q[1])) return p[0] === q[0] && p[1] === q[1] ? [] : [{ kind: "line", a: p, b: q }];
  const phi = (rot * Math.PI) / 180, c = Math.cos(phi), s = Math.sin(phi);
  const dx = (p[0] - q[0]) / 2, dy = (p[1] - q[1]) / 2;
  const x1 = c * dx + s * dy, y1 = -s * dx + c * dy;
  const lam = (x1 * x1) / (rx * rx) + (y1 * y1) / (ry * ry);
  if (lam > 1) { const k = Math.sqrt(lam); rx *= k; ry *= k; }
  const numer = Math.max(0, rx * rx * ry * ry - rx * rx * y1 * y1 - ry * ry * x1 * x1), den = rx * rx * y1 * y1 + ry * ry * x1 * x1;
  const co = (large === sweep ? -1 : 1) * Math.sqrt(den > 0 ? numer / den : 0);
  const cxp = (co * rx * y1) / ry, cyp = (-co * ry * x1) / rx;
  const centre: Vec2 = [c * cxp - s * cyp + (p[0] + q[0]) / 2, s * cxp + c * cyp + (p[1] + q[1]) / 2];
  const t1 = Math.atan2((y1 - cyp) / ry, (x1 - cxp) / rx), t2 = Math.atan2((-y1 - cyp) / ry, (-x1 - cxp) / rx);
  // sweep: the angle grows from t1 to t2 (clockwise on the screen, where Y points down); else it falls
  const major: Vec2 = [c * rx, s * rx], ratio = ry / rx;
  const a0 = sweep ? t1 : t2, a1 = sweep ? t2 : t1;
  if (Math.abs(rx - ry) < 1e-12 * Math.max(rx, ry)) return [{ kind: "arc", c: centre, r: rx, a0: a0 + phi, a1: a1 + phi }];
  return [{ kind: "ellipse", c: centre, major, ratio, a0, a1 }];
}

/** The shapes of a path's `d`. */
export function pathShapes(d: string): Imported[] {
  const out: Imported[] = [];
  const tokens = d.match(/[MmLlHhVvCcSsQqTtAaZz]|[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?/g) || [];
  let i = 0, cmd = "", cur: Vec2 = [0, 0], start: Vec2 = [0, 0], lastC: Vec2 | null = null, lastQ: Vec2 | null = null;
  const more = (): boolean => i < tokens.length && !/^[A-Za-z]$/.test(tokens[i]);
  const n = (): number => Number(tokens[i++]);
  // an arc's two flags may be written without a separator ("a1 1 0 01 2 2")
  const flag = (): number => { const t = tokens[i]; if (t.length > 1 && /^[01]/.test(t)) { tokens[i] = t.slice(1); return Number(t[0]); } i++; return Number(t); };
  const line = (to: Vec2): void => { if (to[0] !== cur[0] || to[1] !== cur[1]) out.push({ kind: "line", a: cur, b: to }); cur = to; };
  while (i < tokens.length) {
    if (/^[A-Za-z]$/.test(tokens[i])) cmd = tokens[i++];
    else if (!cmd) { i++; continue; }
    const rel = cmd === cmd.toLowerCase(), C = cmd.toUpperCase();
    const pt = (): Vec2 => { const x = n(), y = n(); return rel ? [cur[0] + x, cur[1] + y] : [x, y]; };
    if (C === "Z") { line(start); lastC = lastQ = null; cmd = ""; continue; }
    if (!more()) { cmd = ""; continue; }
    if (C === "M") { cur = pt(); start = cur; cmd = rel ? "l" : "L"; lastC = lastQ = null; continue; }
    if (C === "L") { line(pt()); lastC = lastQ = null; continue; }
    if (C === "H") { const x = n(); line([rel ? cur[0] + x : x, cur[1]]); lastC = lastQ = null; continue; }
    if (C === "V") { const y = n(); line([cur[0], rel ? cur[1] + y : y]); lastC = lastQ = null; continue; }
    if (C === "C" || C === "S") {
      const c1: Vec2 = C === "C" ? pt() : lastC ? [2 * cur[0] - lastC[0], 2 * cur[1] - lastC[1]] : cur;
      const c2 = pt(), to = pt();
      out.push({ kind: "bezier", poles: [cur, c1, c2, to] });
      lastC = c2; lastQ = null; cur = to; continue;
    }
    if (C === "Q" || C === "T") {
      const c1: Vec2 = C === "Q" ? pt() : lastQ ? [2 * cur[0] - lastQ[0], 2 * cur[1] - lastQ[1]] : cur;
      const to = pt();
      out.push({ kind: "bezier", poles: [cur, c1, to] });
      lastQ = c1; lastC = null; cur = to; continue;
    }
    if (C === "A") {
      const rx = n(), ry = n(), rot = n(), large = flag() === 1, sweep = flag() === 1, to = pt();
      out.push(...svgArc(cur, to, rx, ry, rot, large, sweep));
      cur = to; lastC = lastQ = null; continue;
    }
    i++;
  }
  return out.filter((s) => (s.kind === "bezier" ? s.poles.every((p) => Number.isFinite(p[0]) && Number.isFinite(p[1])) : true));
}

const SKIP_INSIDE = new Set(["defs", "symbol", "clippath", "mask", "pattern", "marker", "metadata", "style", "script", "title", "desc", "foreignobject", "filter", "lineargradient", "radialgradient", "text", "switch"]);
const hidden = (a: { [k: string]: string }): boolean => a.display === "none" || a.visibility === "hidden" || /(^|;)\s*display\s*:\s*none/.test(a.style || "");

/** Read an SVG file's text.  Throws an Error a person can read when it is not one. */
export function readSvg(text: string): ImportedDrawing {
  const root = /<svg\b[^>]*>/i.exec(text);
  if (!root) throw new Error("This is not an SVG file (it has no <svg> element).");
  const ra = attrs(root[0]);
  const vb = numbers(ra.viewBox);
  const width = ra.width, wUnit = width ? (/[a-z%]+$/i.exec(width.trim()) || [""])[0].toLowerCase() : "";
  // user units to millimetres
  let unitMm = UNIT_MM.px, unitName = "pixels (1/96 inch)";
  if (vb.length === 4 && vb[2] > 0 && width && wUnit in UNIT_MM && wUnit !== "%" && parseFloat(width) > 0) {
    unitMm = (parseFloat(width) * UNIT_MM[wUnit]) / vb[2];
    unitName = Math.abs(unitMm - 1) < 1e-9 ? "millimetres" : Math.abs(unitMm - UNIT_MM.px) < 1e-9 ? "pixels (1/96 inch)" : `1 unit = ${+unitMm.toPrecision(6)} mm`;
  }
  const height = vb.length === 4 ? vb[3] : length(ra.height, 0);
  const y0 = vb.length === 4 ? vb[1] : 0, x0 = vb.length === 4 ? vb[0] : 0;
  // turned over: the picture's lower left corner is the sketch's origin
  const flip: Affine = [1, 0, 0, -1, -x0, y0 + height];
  const shapes: Imported[] = [];
  const skipped: { [kind: string]: number } = {};
  const skip = (kind: string): void => { skipped[kind] = (skipped[kind] || 0) + 1; };
  const stack: { name: string; m: Affine; off: boolean }[] = [{ name: "svg", m: flip, off: false }];
  const body = text.slice(root.index + root[0].length).replace(/<!--[\s\S]*?-->/g, "").replace(/<!\[CDATA\[[\s\S]*?\]\]>/g, "");
  const re = /<(\/?)([A-Za-z][\w:.-]*)((?:"[^"]*"|'[^']*'|[^>"'])*)>/g;
  for (let t = re.exec(body); t; t = re.exec(body)) {
    const name = t[2].toLowerCase().replace(/^svg:/, ""), selfClosing = /\/\s*$/.test(t[3]);
    const top = stack[stack.length - 1];
    if (t[1]) { if (stack.length > 1 && stack[stack.length - 1].name === name) stack.pop(); continue; }
    const a = attrs(t[3]);
    const off = top.off || SKIP_INSIDE.has(name) || hidden(a);
    if (name === "text" && !top.off) skip("text");
    const m = a.transform ? compose(top.m, parseTransform(a.transform)) : top.m;
    if (!selfClosing && (name === "g" || name === "svg" || name === "a" || SKIP_INSIDE.has(name))) { stack.push({ name, m, off }); continue; }
    if (off) continue;
    let made: Imported[] = [];
    if (name === "path") made = pathShapes(a.d || "");
    else if (name === "line") made = [{ kind: "line", a: [length(a.x1), length(a.y1)], b: [length(a.x2), length(a.y2)] }];
    else if (name === "circle") made = [{ kind: "circle", c: [length(a.cx), length(a.cy)], r: length(a.r) }];
    else if (name === "ellipse") {
      const rx = length(a.rx), ry = length(a.ry);
      if (rx > 0 && ry > 0) made = [Math.abs(rx - ry) < 1e-12 ? { kind: "circle", c: [length(a.cx), length(a.cy)], r: rx } : { kind: "ellipse", c: [length(a.cx), length(a.cy)], major: [rx, 0], ratio: ry / rx }];
    } else if (name === "rect") {
      const x = length(a.x), y = length(a.y), w = length(a.width), h = length(a.height);
      if (w > 0 && h > 0) {
        let rx = a.rx !== undefined ? length(a.rx) : a.ry !== undefined ? length(a.ry) : 0, ry = a.ry !== undefined ? length(a.ry) : rx;
        rx = Math.min(Math.max(rx, 0), w / 2); ry = Math.min(Math.max(ry, 0), h / 2);
        made = rx > 0 && ry > 0
          ? pathShapes(`M${x + rx} ${y}H${x + w - rx}A${rx} ${ry} 0 0 1 ${x + w} ${y + ry}V${y + h - ry}A${rx} ${ry} 0 0 1 ${x + w - rx} ${y + h}H${x + rx}A${rx} ${ry} 0 0 1 ${x} ${y + h - ry}V${y + ry}A${rx} ${ry} 0 0 1 ${x + rx} ${y}Z`)
          : pathShapes(`M${x} ${y}H${x + w}V${y + h}H${x}Z`);
      }
    } else if (name === "polyline" || name === "polygon") {
      const v = numbers(a.points), pts: Vec2[] = [];
      for (let k = 0; k + 1 < v.length; k += 2) pts.push([v[k], v[k + 1]]);
      for (let k = 0; k + 1 < pts.length; k++) made.push({ kind: "line", a: pts[k], b: pts[k + 1] });
      if (name === "polygon" && pts.length >= 3) made.push({ kind: "line", a: pts[pts.length - 1], b: pts[0] });
    } else if (name === "use" || name === "image" || name === "tspan" || name === "textpath") { if (name !== "tspan" && name !== "textpath") skip(name); }
    for (const s of made) shapes.push(...transformShape(s, m));
    if (shapes.length > MAX_SHAPES) throw new Error(`The picture has more than ${MAX_SHAPES.toLocaleString("en-US")} curves: too many for one sketch. Insert a part of it, or a simpler picture.`);
  }
  if (!shapes.length) throw new Error(Object.keys(skipped).length ? "The picture has no outlines a sketch can take (only text, images or references)." : "The SVG file has nothing drawn in it.");
  return { shapes, unitMm, unitName, skipped };
}

/** Which drawing format a file is, from its name and, failing that, its text; null when it is neither. */
export function drawingFormat(name: string, text: string): "dxf" | "svg" | null {
  const ext = (/\.([a-z0-9]+)$/i.exec(name) || ["", ""])[1].toLowerCase();
  if (ext === "dxf" || ext === "svg") return ext;
  const head = text.slice(0, 2000);
  if (/<svg\b/i.test(head)) return "svg";
  if (/^\s*0\s*\r?\n\s*SECTION/.test(head) || /^\s*999\s*\r?\n/.test(head)) return "dxf";
  return null;
}
