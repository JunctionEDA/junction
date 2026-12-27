// exchange-meshread.ts — triangle-mesh files read in: STL (binary and ASCII), Wavefront OBJ and 3MF.
//
// Pure: plain typed arrays in and out, tested in node without the kernel.  A file becomes one or more
// `MeshPart`s (exchange-mesh.ts) in the FILE's unit; `scaleMesh` brings them to millimetres.  `weld` joins
// the corners that sit on the same point (an STL repeats every corner for every triangle), and `meshStats`
// measures a mesh as it is: its box, area, the volume it encloses and whether it is closed (every edge shared by
// exactly two triangles that run along it in opposite directions).
//
// Turning a mesh into a kernel shape is exchange-meshsolid.ts.
import type { MeshPart } from "./exchange-mesh";
import type { LengthUnit } from "./exchange-step";
import { unzip } from "./exchange-unzip";

export type MeshFormat = "stl" | "obj" | "3mf";
export const MESH_EXTENSIONS: readonly string[] = [".stl", ".obj", ".3mf"];

export interface MeshFile {
  parts: MeshPart[];
  /** the unit the file says its numbers are in (3MF always says; STL and OBJ never do) */
  unit: LengthUnit | null;
  /** things left out, for a note to the person */
  notes: string[];
}

/** Which mesh format a file is, from its name and, failing that, its first bytes; null when it is none. */
export function meshFormat(name: string, head: Uint8Array): MeshFormat | null {
  const ext = (/\.([a-z0-9]+)$/i.exec(name) || ["", ""])[1].toLowerCase();
  if (ext === "stl" || ext === "obj" || ext === "3mf") return ext;
  if (head.length >= 4 && head[0] === 0x50 && head[1] === 0x4b && head[2] === 3 && head[3] === 4) return "3mf";
  const text = new TextDecoder().decode(head.subarray(0, 256));
  if (/^\s*solid\b/.test(text)) return "stl";
  if (/^(#[^\n]*\n|\s)*(v|vn|vt|o|g|mtllib)\s/.test(text)) return "obj";
  return null;
}

const stemOf = (name: string): string => (name.split("/").pop() || name).replace(/\.[^.]+$/, "") || "Mesh";

// ---------------------------------------------------------------- STL

/** A binary or ASCII STL as one part (every `solid` of an ASCII file together), corners not yet welded. */
export function parseStl(data: Uint8Array, name = "STL"): MeshPart {
  const v = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const n = data.length >= 84 ? v.getUint32(80, true) : 0;
  const head = new TextDecoder().decode(data.subarray(0, Math.min(data.length, 1024)));
  // a binary file may begin with "solid" too: it is ASCII only when it reads as text with a facet in it
  const ascii = /^\s*solid\b/.test(head) && (/\bfacet\b|\bendsolid\b/.test(head) || data.length < 84 || 84 + n * 50 > data.length);
  let positions: Float32Array;
  if (!ascii) {
    if (data.length < 84 || 84 + n * 50 > data.length) throw new Error("This is not an STL file Junction can read (it is cut short, or another format).");
    positions = new Float32Array(n * 9);
    for (let t = 0; t < n; t++) { const o = 84 + t * 50 + 12; for (let j = 0; j < 9; j++) positions[t * 9 + j] = v.getFloat32(o + j * 4, true); }
  } else {
    const text = new TextDecoder().decode(data);
    const out: number[] = [];
    const re = /vertex\s+(\S+)\s+(\S+)\s+(\S+)/g;
    for (let m = re.exec(text); m; m = re.exec(text)) out.push(+m[1], +m[2], +m[3]);
    if (out.length % 9) out.length -= out.length % 9;
    positions = Float32Array.from(out);
  }
  if (!positions.length) throw new Error("The STL file has no triangles in it.");
  for (let i = 0; i < positions.length; i++) if (!Number.isFinite(positions[i])) throw new Error("The STL file has a corner that is not a number.");
  const indices = new Uint32Array(positions.length / 3);
  for (let i = 0; i < indices.length; i++) indices[i] = i;
  return { name: stemOf(name), positions, indices };
}

// ---------------------------------------------------------------- OBJ

/** A Wavefront OBJ as one part: faces of more than three corners are cut into a fan; lines, points, curves and materials are left out. */
export function parseObj(data: Uint8Array, name = "OBJ"): MeshPart {
  const text = new TextDecoder().decode(data);
  const pos: number[] = [], idx: number[] = [];
  let at = 0;
  const len = text.length;
  while (at < len) {
    let end = text.indexOf("\n", at); if (end < 0) end = len;
    // "v " and "f " lines only; everything else (vn, vt, o, g, usemtl, s, comments) does not change the shape
    const c0 = text.charCodeAt(at), c1 = text.charCodeAt(at + 1);
    if (c0 === 118 /* v */ && (c1 === 32 || c1 === 9)) {
      const p = text.slice(at + 2, end).trim().split(/\s+/);
      pos.push(+p[0], +p[1], +p[2]);
    } else if (c0 === 102 /* f */ && (c1 === 32 || c1 === 9)) {
      const p = text.slice(at + 2, end).trim().split(/\s+/);
      const count = pos.length / 3;
      const ids: number[] = [];
      for (const s of p) {
        const i = parseInt(s, 10);   // "7/1/3" reads as 7
        if (!Number.isFinite(i) || i === 0) continue;
        ids.push(i < 0 ? count + i : i - 1);
      }
      for (let k = 1; k + 1 < ids.length; k++) idx.push(ids[0], ids[k], ids[k + 1]);
    }
    at = end + 1;
  }
  if (!idx.length) throw new Error("The OBJ file has no faces in it.");
  const n = pos.length / 3;
  for (const i of idx) if (!(i >= 0 && i < n)) throw new Error("The OBJ file has a face that names a vertex it does not have.");
  const positions = Float32Array.from(pos);
  for (let i = 0; i < positions.length; i++) if (!Number.isFinite(positions[i])) throw new Error("The OBJ file has a vertex that is not a number.");
  return { name: stemOf(name), positions, indices: Uint32Array.from(idx) };
}

// ---------------------------------------------------------------- 3MF

const UNIT_3MF: { [name: string]: LengthUnit } = { millimeter: "mm", centimeter: "cm", meter: "m", inch: "in" };
/** millimetres per 3MF unit, for the ones Junction has no name for */
const ODD_3MF: { [name: string]: number } = { micron: 0.001, foot: 304.8 };
type M12 = number[];   // a 3MF transform: 12 numbers, rows of a 4 × 3 matrix applied to row vectors
const IDENT: M12 = [1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0];
const mul = (a: M12, b: M12): M12 => {   // first a, then b
  const o = new Array<number>(12);
  for (let r = 0; r < 4; r++) for (let c = 0; c < 3; c++) o[r * 3 + c] = a[r * 3] * b[c] + a[r * 3 + 1] * b[3 + c] + a[r * 3 + 2] * b[6 + c] + (r === 3 ? b[9 + c] : 0);
  return o;
};
const parseTransform = (s: string | undefined): M12 => {
  if (!s) return IDENT;
  const m = s.trim().split(/\s+/).map(Number);
  return m.length === 12 && m.every(Number.isFinite) ? m : IDENT;
};
const attr = (tag: string, name: string): string | undefined => {
  const m = new RegExp(`(?:^|\\s)${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`).exec(tag);
  return m ? (m[1] ?? m[2]) : undefined;
};
const unxml = (s: string): string => s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, "&");

interface Obj3mf { name: string; positions: Float32Array | null; indices: Uint32Array | null; components: { path: string; id: string; m: M12 }[] }

function parseModel(text: string, path: string, objects: Map<string, Obj3mf>): { unit: string; items: { path: string; id: string; m: M12 }[] } {
  const head = /<model\b[^>]*>/.exec(text);
  const unit = (head && attr(head[0], "unit")) || "millimeter";
  const objRe = /<object\b([^>]*)>([\s\S]*?)<\/object>/g;
  for (let m = objRe.exec(text); m; m = objRe.exec(text)) {
    const id = attr(m[1], "id"); if (!id) continue;
    const body = m[2];
    const o: Obj3mf = { name: unxml(attr(m[1], "name") || ""), positions: null, indices: null, components: [] };
    const vs: number[] = [], ts: number[] = [];
    const vRe = /<vertex\b([^>]*)\/?>/g;
    for (let x = vRe.exec(body); x; x = vRe.exec(body)) vs.push(Number(attr(x[1], "x")), Number(attr(x[1], "y")), Number(attr(x[1], "z")));
    const tRe = /<triangle\b([^>]*)\/?>/g;
    for (let x = tRe.exec(body); x; x = tRe.exec(body)) ts.push(Number(attr(x[1], "v1")), Number(attr(x[1], "v2")), Number(attr(x[1], "v3")));
    if (ts.length) { o.positions = Float32Array.from(vs); o.indices = Uint32Array.from(ts); }
    const cRe = /<component\b([^>]*)\/?>/g;
    for (let x = cRe.exec(body); x; x = cRe.exec(body)) {
      const cid = attr(x[1], "objectid"); if (!cid) continue;
      o.components.push({ path: (attr(x[1], "p:path") || attr(x[1], "path") || path).replace(/^\//, ""), id: cid, m: parseTransform(attr(x[1], "transform")) });
    }
    objects.set(`${path}#${id}`, o);
  }
  const items: { path: string; id: string; m: M12 }[] = [];
  const build = /<build\b[^>]*>([\s\S]*?)<\/build>/.exec(text);
  if (build) {
    const iRe = /<item\b([^>]*)\/?>/g;
    for (let x = iRe.exec(build[1]); x; x = iRe.exec(build[1])) {
      const id = attr(x[1], "objectid"); if (!id) continue;
      items.push({ path: (attr(x[1], "p:path") || attr(x[1], "path") || path).replace(/^\//, ""), id, m: parseTransform(attr(x[1], "transform")) });
    }
  }
  return { unit, items };
}

/** A 3MF package: one part per item of its build, where it stands, in the file's unit. */
export async function parse3mf(data: Uint8Array, name = "3MF"): Promise<MeshFile> {
  const entries = await unzip(data, (n) => /\.model$/i.test(n) || /(^|\/)_rels\/\.rels$/i.test(n));
  const models = entries.filter((e) => /\.model$/i.test(e.name));
  if (!models.length) throw new Error("This 3MF package has no model in it.");
  // the package's root model: the one its relationships name, else the first under 3D/
  const rels = entries.find((e) => /^_rels\/\.rels$/i.test(e.name));
  const target = rels ? /Target="\/?([^"]+\.model)"/i.exec(new TextDecoder().decode(rels.data)) : null;
  const root = (target && models.find((m) => m.name.toLowerCase() === target[1].toLowerCase())) || models.find((m) => /^3D\/[^/]+\.model$/i.test(m.name)) || models[0];
  const objects = new Map<string, Obj3mf>();
  let rootInfo: ReturnType<typeof parseModel> | null = null;
  for (const m of models) { const info = parseModel(new TextDecoder().decode(m.data), m.name, objects); if (m === root) rootInfo = info; }
  const notes: string[] = [];
  const stem = stemOf(name);
  const parts: MeshPart[] = [];
  let missing = 0;
  const flatten = (path: string, id: string, m: M12, depth: number, pos: number[], idx: number[]): string => {
    const o = objects.get(`${path}#${id}`);
    if (!o || depth > 16) { missing++; return ""; }
    if (o.positions && o.indices) {
      const base = pos.length / 3, p = o.positions, count = p.length / 3;
      for (let i = 0; i < p.length; i += 3) {
        const x = p[i], y = p[i + 1], z = p[i + 2];
        pos.push(x * m[0] + y * m[3] + z * m[6] + m[9], x * m[1] + y * m[4] + z * m[7] + m[10], x * m[2] + y * m[5] + z * m[8] + m[11]);
      }
      // a mirroring transform turns every triangle inside out: wind them back
      const det = m[0] * (m[4] * m[8] - m[5] * m[7]) - m[1] * (m[3] * m[8] - m[5] * m[6]) + m[2] * (m[3] * m[7] - m[4] * m[6]);
      for (let t = 0; t < o.indices.length; t += 3) {
        const a = o.indices[t], b = o.indices[t + 1], c = o.indices[t + 2];
        if (!(a < count && b < count && c < count)) throw new Error("The 3MF file has a triangle that names a vertex it does not have.");
        if (det < 0) idx.push(base + a, base + c, base + b); else idx.push(base + a, base + b, base + c);
      }
    }
    for (const c of o.components) flatten(c.path, c.id, mul(c.m, m), depth + 1, pos, idx);
    return o.name;
  };
  // a package with no build lists every object that is not a component of another
  let items = rootInfo ? rootInfo.items : [];
  if (!items.length) {
    const used = new Set<string>();
    for (const o of objects.values()) for (const c of o.components) used.add(`${c.path}#${c.id}`);
    items = Array.from(objects.keys()).filter((k) => !used.has(k)).map((k) => ({ path: k.slice(0, k.lastIndexOf("#")), id: k.slice(k.lastIndexOf("#") + 1), m: IDENT }));
  }
  items.forEach((it, n) => {
    const pos: number[] = [], idx: number[] = [];
    const own = flatten(it.path, it.id, it.m, 0, pos, idx);
    if (!idx.length) return;
    parts.push({ name: own || (items.length > 1 ? `${stem} ${n + 1}` : stem), positions: Float32Array.from(pos), indices: Uint32Array.from(idx) });
  });
  if (missing) notes.push(`${missing} ${missing === 1 ? "object" : "objects"} of the 3MF file could not be found in it and ${missing === 1 ? "was" : "were"} left out.`);
  if (!parts.length) throw new Error("The 3MF file has no triangles in it.");
  for (const p of parts) for (let i = 0; i < p.positions.length; i++) if (!Number.isFinite(p.positions[i])) throw new Error("The 3MF file has a vertex that is not a number.");
  const unitName = rootInfo ? rootInfo.unit.toLowerCase() : "millimeter";
  let unit: LengthUnit | null = UNIT_3MF[unitName] || null;
  if (!unit) { const k = ODD_3MF[unitName]; if (k) { for (const p of parts) scaleInPlace(p.positions, k); } unit = "mm"; }
  return { parts, unit, notes };
}

/** Read a mesh file of any of the three formats. */
export async function readMeshFile(data: Uint8Array, format: MeshFormat, name: string): Promise<MeshFile> {
  if (format === "3mf") return parse3mf(data, name);
  return { parts: [format === "stl" ? parseStl(data, name) : parseObj(data, name)], unit: null, notes: [] };
}

// ---------------------------------------------------------------- working on a mesh

function scaleInPlace(p: Float32Array, k: number): void { for (let i = 0; i < p.length; i++) p[i] *= k; }

/** The part with every length multiplied by `k` (a new part; the name and the triangles are shared). */
export function scaleMesh(part: MeshPart, k: number): MeshPart {
  if (k === 1) return part;
  const positions = part.positions.slice(); scaleInPlace(positions, k);
  return { ...part, positions, normals: undefined };
}

/**
 * The part with corners on the same point made one vertex, and the triangles that then have no area left out.
 * Two corners are the same when their coordinates are equal as 32-bit numbers (what an STL stores); `tol` above
 * zero also joins corners nearer than that (they are snapped to a grid of that size).
 */
export function weld(part: MeshPart, tol = 0): MeshPart & { dropped: number } {
  const p = part.positions, n = p.length / 3;
  const key = tol > 0 ? (v: number) => Math.round(v / tol) : (v: number) => v;
  const order = new Uint32Array(n);
  for (let i = 0; i < n; i++) order[i] = i;
  const kx = new Float64Array(n), ky = new Float64Array(n), kz = new Float64Array(n);
  for (let i = 0; i < n; i++) { kx[i] = key(p[i * 3]) + 0; ky[i] = key(p[i * 3 + 1]) + 0; kz[i] = key(p[i * 3 + 2]) + 0; }   // + 0: −0 and 0 are one place
  order.sort((a, b) => kx[a] - kx[b] || ky[a] - ky[b] || kz[a] - kz[b]);
  const remap = new Uint32Array(n);
  const out: number[] = [];
  let last = -1;
  for (let s = 0; s < n; s++) {
    const i = order[s];
    if (last < 0 || kx[i] !== kx[last] || ky[i] !== ky[last] || kz[i] !== kz[last]) { out.push(p[i * 3], p[i * 3 + 1], p[i * 3 + 2]); last = i; }
    remap[i] = out.length / 3 - 1;
  }
  const ix = part.indices, tri: number[] = [];
  let dropped = 0;
  for (let t = 0; t + 2 < ix.length; t += 3) {
    const a = remap[ix[t]], b = remap[ix[t + 1]], c = remap[ix[t + 2]];
    if (a === b || b === c || a === c) { dropped++; continue; }
    tri.push(a, b, c);
  }
  return { name: part.name, color: part.color, positions: Float32Array.from(out), indices: Uint32Array.from(tri), dropped };
}

/**
 * A welded mesh brought down to at most `target` triangles by vertex clustering: space is cut into cubes of
 * one size, the corners inside a cube become one corner at their middle, and the triangles that then have no
 * area, or are the same triangle twice, are left out.  The cube is the smallest (found by halving) that gets
 * under the target, so the result is as fine as it may be.  It is quick and keeps the outline, and it is crude:
 * detail finer than `cell` is gone, and a wall thinner than `cell` can close up or open, so a closed mesh may
 * come out open.  A mesh already at or under the target is returned as it is, with cell 0.
 */
export function reduceMesh(part: MeshPart, target: number): { mesh: MeshPart; cell: number; from: number; to: number } {
  const p = part.positions, ix = part.indices, n = p.length / 3, from = ix.length / 3;
  if (from <= target || !n) return { mesh: part, cell: 0, from, to: from };
  let x0 = Infinity, y0 = Infinity, z0 = Infinity, x1 = -Infinity, y1 = -Infinity, z1 = -Infinity;
  for (let i = 0; i < n; i++) { const x = p[i * 3], y = p[i * 3 + 1], z = p[i * 3 + 2]; if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; if (z < z0) z0 = z; if (z > z1) z1 = z; }
  const size = Math.max(x1 - x0, y1 - y0, z1 - z0);
  if (!(size > 0)) return { mesh: part, cell: 0, from, to: from };
  const cluster = new Uint32Array(n);
  /** put every corner in its cube; returns how many cubes are used and how many triangles keep three corners apart */
  const group = (h: number): { cubes: number; left: number } => {
    const ids = new Map<number, number>(), side = Math.floor(size / h) + 2;
    for (let i = 0; i < n; i++) {
      const key = Math.floor((p[i * 3] - x0) / h) + side * (Math.floor((p[i * 3 + 1] - y0) / h) + side * Math.floor((p[i * 3 + 2] - z0) / h));
      let id = ids.get(key);
      if (id === undefined) { id = ids.size; ids.set(key, id); }
      cluster[i] = id;
    }
    let left = 0;
    for (let t = 0; t + 2 < ix.length; t += 3) { const a = cluster[ix[t]], b = cluster[ix[t + 1]], c = cluster[ix[t + 2]]; if (a !== b && b !== c && a !== c) left++; }
    return { cubes: ids.size, left };
  };
  // the cube that is certainly coarse enough, then halving between it and one that is too fine
  let fine = 0, coarse = size / Math.max(2, Math.cbrt(target));
  while (group(coarse).left > target) { fine = coarse; coarse *= 2; }
  for (let k = 0; k < 14 && coarse - fine > coarse * 1e-3; k++) { const mid = (fine + coarse) / 2; if (group(mid).left > target) fine = mid; else coarse = mid; }
  const { cubes } = group(coarse);
  const sum = new Float64Array(cubes * 3), count = new Uint32Array(cubes);
  for (let i = 0; i < n; i++) { const c = cluster[i]; sum[c * 3] += p[i * 3]; sum[c * 3 + 1] += p[i * 3 + 1]; sum[c * 3 + 2] += p[i * 3 + 2]; count[c]++; }
  const positions = new Float32Array(cubes * 3);
  for (let c = 0; c < cubes; c++) { positions[c * 3] = sum[c * 3] / count[c]; positions[c * 3 + 1] = sum[c * 3 + 1] / count[c]; positions[c * 3 + 2] = sum[c * 3 + 2] / count[c]; }
  const seen = new Set<string>(), tri: number[] = [];
  for (let t = 0; t + 2 < ix.length; t += 3) {
    const a = cluster[ix[t]], b = cluster[ix[t + 1]], c = cluster[ix[t + 2]];
    if (a === b || b === c || a === c) continue;
    const lo = Math.min(a, b, c), hi = Math.max(a, b, c), key = `${lo},${a + b + c - lo - hi},${hi}`;
    if (seen.has(key)) continue;
    seen.add(key); tri.push(a, b, c);
  }
  return { mesh: { name: part.name, color: part.color, positions, indices: Uint32Array.from(tri) }, cell: coarse, from, to: tri.length / 3 };
}

export interface MeshStats {
  triangles: number;
  vertices: number;
  /** [xmin, ymin, zmin, xmax, ymax, zmax] */
  bbox: [number, number, number, number, number, number];
  area: number;
  /** the volume enclosed (positive when the triangles face outward); meaningful only when `closed` */
  volume: number;
  /** every edge is shared by exactly two triangles, running along it in opposite directions */
  closed: boolean;
  /** edges on one triangle only (the rim of a hole) */
  openEdges: number;
  /** edges on three or more triangles, or on two that face opposite ways */
  badEdges: number;
}

/** Measure a WELDED mesh (see `weld`): without welding every edge of an STL is an open edge. */
export function meshStats(part: MeshPart): MeshStats {
  const p = part.positions, ix = part.indices, nv = p.length / 3;
  const bbox: MeshStats["bbox"] = [Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity];
  for (let i = 0; i < p.length; i += 3) for (let a = 0; a < 3; a++) { const v = p[i + a]; if (v < bbox[a]) bbox[a] = v; if (v > bbox[a + 3]) bbox[a + 3] = v; }
  if (!nv) bbox.fill(0);
  let area = 0, volume = 0;
  // an edge a→b is counted +1 under its key when a < b and as "against" otherwise: a closed, well-wound mesh
  // has every edge once each way
  const fwd = new Map<number, number>(), back = new Map<number, number>();
  const edge = (a: number, b: number): void => {
    if (a < b) { const k = a * nv + b; fwd.set(k, (fwd.get(k) || 0) + 1); }
    else { const k = b * nv + a; back.set(k, (back.get(k) || 0) + 1); }
  };
  for (let t = 0; t + 2 < ix.length; t += 3) {
    const ia = ix[t], ib = ix[t + 1], ic = ix[t + 2];
    const a = ia * 3, b = ib * 3, c = ic * 3;
    const ux = p[b] - p[a], uy = p[b + 1] - p[a + 1], uz = p[b + 2] - p[a + 2];
    const vx = p[c] - p[a], vy = p[c + 1] - p[a + 1], vz = p[c + 2] - p[a + 2];
    area += Math.hypot(uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx) / 2;
    volume += (p[a] * (p[b + 1] * p[c + 2] - p[b + 2] * p[c + 1]) - p[a + 1] * (p[b] * p[c + 2] - p[b + 2] * p[c]) + p[a + 2] * (p[b] * p[c + 1] - p[b + 1] * p[c])) / 6;
    edge(ia, ib); edge(ib, ic); edge(ic, ia);
  }
  let openEdges = 0, badEdges = 0;
  for (const [k, f] of fwd) { const b = back.get(k) || 0; if (f === 1 && b === 1) continue; if (f + b === 1) openEdges++; else badEdges++; }
  for (const [k, b] of back) if (!fwd.has(k)) { if (b === 1) openEdges++; else badEdges++; }
  return { triangles: ix.length / 3, vertices: nv, bbox, area, volume, closed: ix.length > 0 && !openEdges && !badEdges, openEdges, badEdges };
}
