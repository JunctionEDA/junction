// _manufacture.ts — the numbers behind the manufacturability checks: 3D printing (overhangs against a build
// direction, flat spans, support volume, thin walls, small holes, what rests on the bed, the printer's volume,
// the best way up), CNC milling (inside corners a round tool cannot make, deep pockets, surfaces no setup
// reaches, thin walls) and laser or sheet cutting (holes and slots against the sheet's thickness, narrow webs).
//
// Pure: it reads a body's tessellation (a BodyMesh) and nothing else, so the worker services (check-print.ts,
// check-cnc.ts, check-sheet.ts), the assistant's cad_check (mcp/analysis-checks.ts) and the node tests share it.
// Every check returns `values`, one number per vertex of the mesh in the mesh's own order (the convention of
// the analysis services: a vertex attribute for a shader), the faces it concerns by name, and `findings`: what
// is wrong, in sentences, each with where it is.  Wall thickness and the lean of a face are inspect/analysis.ts's
// (thicknessOfMesh, draftOfMesh): the same numbers the thickness and draft analyses show.
//
// Good to the mesh's chord tolerance.  Estimates are said to be estimates: the support volume is the column
// under every overhanging triangle down to what it lands on, not a slicer's support structure.
import { cross, dot, length, normalize, sub, type Vec3 } from "../core/geometry";
import { draftOfMesh, thicknessOfMesh } from "../inspect/analysis";
import type { BodyMesh } from "../kernel/protocol";
import { summarise, type GeoInfo } from "../mcp/select";

export type Severity = "problem" | "warning" | "info";
/** One thing a check found: what, how bad, in a sentence, and where (a face's name, a point in the body's space). */
export interface Finding { kind: string; severity: Severity; text: string; face?: string; at?: Vec3; value?: number; limit?: number }

const r3 = (v: number): number => { const x = Math.round(v * 1e3) / 1e3; return Object.is(x, -0) ? 0 : x; };
const r2 = (v: number): number => { const x = Math.round(v * 1e2) / 1e2; return Object.is(x, -0) ? 0 : x; };
const v3 = (v: Vec3): Vec3 => [r3(v[0]), r3(v[1]), r3(v[2])];
const deg = (rad: number): number => (rad * 180) / Math.PI;
const clamp1 = (v: number): number => Math.max(-1, Math.min(1, v));
const say = (v: Vec3): string => `[${v3(v).join(", ")}]`;

/** Two directions across `d`: for +Z they are X and Y. */
export function across(d: Vec3): [Vec3, Vec3] {
  const u = normalize(Math.abs(d[2]) > 0.9 ? cross([0, 1, 0], d) : cross(d, [0, 0, 1]));
  return [u, cross(d, u)];
}

/** A direction from what a caller gives ("z", "-x", [x, y, z], "0,0,1"), or null. */
export function directionFrom(v: unknown): Vec3 | null {
  if (typeof v === "string") {
    const m = v.trim().toLowerCase().match(/^([+-]?)([xyz])$/);
    if (m) { const d: Vec3 = [0, 0, 0]; d["xyz".indexOf(m[2])] = m[1] === "-" ? -1 : 1; return d; }
    const n = v.split(/[\s,;]+/).filter(Boolean).map(Number);
    if (n.length === 3 && n.every((x) => Number.isFinite(x))) v = n;
  }
  if (Array.isArray(v) && v.length === 3 && v.every((x) => typeof x === "number" && Number.isFinite(x)) && Math.hypot(v[0], v[1], v[2]) > 1e-9) return normalize([v[0], v[1], v[2]]);
  return null;
}

// ---------------------------------------------------------------- the mesh, triangle by triangle

interface Tris {
  count: number;
  /** per triangle: unit normal, centroid (3 each), area, and the face it belongs to */
  normal: Float64Array; centre: Float64Array; area: Float64Array; face: Int32Array;
}
const cache = new WeakMap<BodyMesh, Tris>();

function trisOf(mesh: BodyMesh): Tris {
  const had = cache.get(mesh);
  if (had) return had;
  const P = mesh.positions, I = mesh.indices, n = Math.floor(I.length / 3);
  const t: Tris = { count: n, normal: new Float64Array(n * 3), centre: new Float64Array(n * 3), area: new Float64Array(n), face: new Int32Array(n).fill(-1) };
  for (let f = 0; f < mesh.faces.names.length; f++) { const s = mesh.faces.start[f] / 3, e = (mesh.faces.start[f] + mesh.faces.count[f]) / 3; for (let i = Math.floor(s); i < e; i++) t.face[i] = f; }
  for (let i = 0; i < n; i++) {
    const a = I[i * 3] * 3, b = I[i * 3 + 1] * 3, c = I[i * 3 + 2] * 3;
    const ux = P[b] - P[a], uy = P[b + 1] - P[a + 1], uz = P[b + 2] - P[a + 2], vx = P[c] - P[a], vy = P[c + 1] - P[a + 1], vz = P[c + 2] - P[a + 2];
    let nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
    const l = Math.hypot(nx, ny, nz);
    t.area[i] = l / 2;
    if (l > 1e-300) { nx /= l; ny /= l; nz /= l; }
    // the kernel's own normals say which way is out, should a triangle be wound the other way
    const N = mesh.normals, sx = N[a] + N[b] + N[c], sy = N[a + 1] + N[b + 1] + N[c + 1], sz = N[a + 2] + N[b + 2] + N[c + 2];
    if (nx * sx + ny * sy + nz * sz < 0) { nx = -nx; ny = -ny; nz = -nz; }
    t.normal[i * 3] = nx; t.normal[i * 3 + 1] = ny; t.normal[i * 3 + 2] = nz;
    for (let k = 0; k < 3; k++) t.centre[i * 3 + k] = (P[a + k] + P[b + k] + P[c + k]) / 3;
  }
  cache.set(mesh, t);
  return t;
}
const tn = (t: Tris, i: number): Vec3 => [t.normal[i * 3], t.normal[i * 3 + 1], t.normal[i * 3 + 2]];
const tc = (t: Tris, i: number): Vec3 => [t.centre[i * 3], t.centre[i * 3 + 1], t.centre[i * 3 + 2]];

/**
 * Rays that all run the same way: the triangles are laid out across the direction once, in a grid, so a ray
 * looks only at the triangles over its own cell.
 */
export class Caster {
  private readonly u: Vec3; private readonly v: Vec3;
  private readonly cells: number[][]; private readonly n: number;
  private readonly u0: number; private readonly v0: number; private readonly du: number; private readonly dv: number;
  /** per triangle corner: (u, v, depth along the direction) */
  private readonly Q: Float64Array;
  constructor(mesh: BodyMesh, readonly dir: Vec3) {
    [this.u, this.v] = across(dir);
    const P = mesh.positions, I = mesh.indices, tris = Math.floor(I.length / 3);
    const Q = (this.Q = new Float64Array(tris * 9));
    let u0 = Infinity, v0 = Infinity, u1 = -Infinity, v1 = -Infinity;
    for (let i = 0; i < tris * 3; i++) {
      const p = I[i] * 3, x = P[p], y = P[p + 1], z = P[p + 2];
      const a = x * this.u[0] + y * this.u[1] + z * this.u[2], b = x * this.v[0] + y * this.v[1] + z * this.v[2];
      Q[i * 3] = a; Q[i * 3 + 1] = b; Q[i * 3 + 2] = x * dir[0] + y * dir[1] + z * dir[2];
      if (a < u0) u0 = a; if (a > u1) u1 = a; if (b < v0) v0 = b; if (b > v1) v1 = b;
    }
    const n = (this.n = Math.max(4, Math.min(160, Math.ceil(Math.sqrt(tris)))));
    this.u0 = u0; this.v0 = v0; this.du = Math.max(1e-9, (u1 - u0) / n); this.dv = Math.max(1e-9, (v1 - v0) / n);
    const cells: number[][] = (this.cells = Array.from({ length: n * n }, () => []));
    const cell = (x: number, lo: number, d: number): number => Math.max(0, Math.min(n - 1, Math.floor((x - lo) / d)));
    for (let t = 0; t < tris; t++) {
      const o = t * 9;
      const a0 = cell(Math.min(Q[o], Q[o + 3], Q[o + 6]), u0, this.du), a1 = cell(Math.max(Q[o], Q[o + 3], Q[o + 6]), u0, this.du);
      const b0 = cell(Math.min(Q[o + 1], Q[o + 4], Q[o + 7]), v0, this.dv), b1 = cell(Math.max(Q[o + 1], Q[o + 4], Q[o + 7]), v0, this.dv);
      for (let a = a0; a <= a1; a++) for (let b = b0; b <= b1; b++) cells[a * n + b].push(t);
    }
  }
  /** The first triangle a ray from `p` along the direction meets further than `from`: how far, and which. */
  first(p: Vec3, from = 1e-4, skip = -1): { distance: number; tri: number } | null {
    const a = dot(p, this.u), b = dot(p, this.v), d0 = dot(p, this.dir), n = this.n;
    const ca = Math.floor((a - this.u0) / this.du), cb = Math.floor((b - this.v0) / this.dv);
    if (ca < -1 || cb < -1 || ca > n || cb > n) return null;
    const list = this.cells[Math.max(0, Math.min(n - 1, ca)) * n + Math.max(0, Math.min(n - 1, cb))], Q = this.Q;
    let best = Infinity, hit = -1;
    for (const t of list) {
      if (t === skip) continue;
      const o = t * 9, x1 = Q[o], y1 = Q[o + 1], x2 = Q[o + 3], y2 = Q[o + 4], x3 = Q[o + 6], y3 = Q[o + 7];
      const det = (y2 - y3) * (x1 - x3) + (x3 - x2) * (y1 - y3);
      if (det > -1e-14 && det < 1e-14) continue;
      const l1 = ((y2 - y3) * (a - x3) + (x3 - x2) * (b - y3)) / det, l2 = ((y3 - y1) * (a - x3) + (x1 - x3) * (b - y3)) / det, l3 = 1 - l1 - l2;
      if (l1 < -1e-9 || l2 < -1e-9 || l3 < -1e-9) continue;
      const dist = l1 * Q[o + 2] + l2 * Q[o + 5] + l3 * Q[o + 8] - d0;
      if (dist > from && dist < best) { best = dist; hit = t; }
    }
    return hit < 0 ? null : { distance: best, tri: hit };
  }
}

/** The extent of a mesh along a direction. */
function span(mesh: BodyMesh, d: Vec3): [number, number] {
  const P = mesh.positions;
  let lo = Infinity, hi = -Infinity;
  for (let i = 0; i < P.length; i += 3) { const t = P[i] * d[0] + P[i + 1] * d[1] + P[i + 2] * d[2]; if (t < lo) lo = t; if (t > hi) hi = t; }
  return [lo, hi];
}

/** Per face: its area that passes `test`, summed over its triangles. */
function areaByFace(mesh: BodyMesh, t: Tris, test: (i: number) => boolean): Map<number, number> {
  const out = new Map<number, number>();
  for (let i = 0; i < t.count; i++) if (test(i)) out.set(t.face[i], (out.get(t.face[i]) || 0) + t.area[i]);
  return out;
}

/** The shorter side of a flat face: its extent across its own longest direction. */
function shortSpan(mesh: BodyMesh, f: number, n: Vec3): number {
  const [u, v] = across(n), P = mesh.positions, I = mesh.indices;
  const pts: [number, number][] = [];
  const seen = new Set<number>();
  for (let i = mesh.faces.start[f]; i < mesh.faces.start[f] + mesh.faces.count[f]; i++) { const k = I[i]; if (seen.has(k)) continue; seen.add(k); pts.push([P[k * 3] * u[0] + P[k * 3 + 1] * u[1] + P[k * 3 + 2] * u[2], P[k * 3] * v[0] + P[k * 3 + 1] * v[1] + P[k * 3 + 2] * v[2]]); }
  if (pts.length < 3) return 0;
  // the narrowest of the widths seen from 36 directions round the half turn
  let best = Infinity;
  for (let s = 0; s < 36; s++) {
    const a = (s * Math.PI) / 36, c = Math.cos(a), si = Math.sin(a);
    let lo = Infinity, hi = -Infinity;
    for (const p of pts) { const x = p[0] * c + p[1] * si; if (x < lo) lo = x; if (x > hi) hi = x; }
    if (hi - lo < best) best = hi - lo;
  }
  return best;
}

// ---------------------------------------------------------------- 3D printing

export interface PrintOptions {
  /** which way is up on the printer ([0, 0, 1]) */
  direction?: Vec3;
  /** a face may lean this far from upright before it needs support, degrees (45) */
  max_overhang?: number;
  /** the longest flat span a printer bridges, mm (10) */
  max_bridge?: number;
  /** nozzle width, mm (0.4): anything thinner does not print */
  nozzle?: number;
  /** the thinnest wall wanted, mm (two nozzle widths) */
  min_wall?: number;
  /** the smallest hole wanted, mm (2) */
  min_hole?: number;
  /** the printer's build volume [x, y, z], mm ([220, 220, 250]) */
  printer?: Vec3;
  /** look for a better way up (true) */
  orient?: boolean;
  /** leave the wall thickness out (it is the slow part) */
  no_walls?: boolean;
}
export interface PrintFace { name: string; kind: "overhang" | "bridge"; area: number; max_angle: number; span?: number; at: Vec3 }
export interface Orientation { up: Vec3; face?: string; overhang_area: number; support_volume: number; bed_area: number; height: number }
export interface PrintResult {
  direction: Vec3;
  limits: { max_overhang: number; max_bridge: number; nozzle: number; min_wall: number; min_hole: number; printer: Vec3 };
  /** degrees each vertex's surface leans past upright, looking down (0: it needs nothing under it; 90: a ceiling) */
  values: Float32Array;
  faces: PrintFace[];
  overhang_area: number; support_volume: number; bed_area: number; longest_bridge: number;
  /** across, across, up */
  size: Vec3; fits: boolean;
  min_wall: number | null; min_wall_at: Vec3 | null;
  small_holes: { face: string; diameter: number; at: Vec3 }[];
  orientations: Orientation[];
  findings: Finding[];
}

/** How a body stands for a given way up, quickly: no rays, the support column runs to the bed. */
function standing(mesh: BodyMesh, t: Tris, up: Vec3, limit: number): { overhang_area: number; support_volume: number; bed_area: number; height: number } {
  const [lo, hi] = span(mesh, up), s = Math.sin((limit * Math.PI) / 180) + 1e-6;
  let over = 0, vol = 0, bed = 0;
  for (let i = 0; i < t.count; i++) {
    const c = -(t.normal[i * 3] * up[0] + t.normal[i * 3 + 1] * up[1] + t.normal[i * 3 + 2] * up[2]);
    if (c <= s) continue;
    const h = t.centre[i * 3] * up[0] + t.centre[i * 3 + 1] * up[1] + t.centre[i * 3 + 2] * up[2] - lo;
    if (h < 0.05) { if (c > 0.999) bed += t.area[i]; continue; }
    over += t.area[i]; vol += t.area[i] * c * h;
  }
  return { overhang_area: over, support_volume: vol, bed_area: bed, height: hi - lo };
}

/** A printability check of one meshed body. */
export function printCheck(mesh: BodyMesh, o: PrintOptions = {}): PrintResult {
  const up = normalize(o.direction || [0, 0, 1]), down: Vec3 = [-up[0], -up[1], -up[2]];
  const nozzle = o.nozzle && o.nozzle > 0 ? o.nozzle : 0.4;
  const limits = {
    max_overhang: typeof o.max_overhang === "number" && o.max_overhang >= 0 && o.max_overhang < 90 ? o.max_overhang : 45, max_bridge: o.max_bridge && o.max_bridge > 0 ? o.max_bridge : 10,
    nozzle, min_wall: o.min_wall && o.min_wall > 0 ? o.min_wall : 2 * nozzle, min_hole: o.min_hole && o.min_hole > 0 ? o.min_hole : 2, printer: (o.printer && o.printer.length === 3 ? o.printer : [220, 220, 250]) as Vec3,
  };
  const t = trisOf(mesh), findings: Finding[] = [], faces = summarise(mesh, "face");
  const [lo, hi] = span(mesh, up), onBed = (h: number): boolean => h - lo < 0.05;
  const sinLimit = Math.sin((limits.max_overhang * Math.PI) / 180) + 1e-6;
  const lean = (i: number): number => -(t.normal[i * 3] * up[0] + t.normal[i * 3 + 1] * up[1] + t.normal[i * 3 + 2] * up[2]);
  const height = (i: number): number => t.centre[i * 3] * up[0] + t.centre[i * 3 + 1] * up[1] + t.centre[i * 3 + 2] * up[2];
  const hangs = (i: number): boolean => lean(i) > sinLimit && !onBed(height(i));

  // per vertex: the lean past upright, from the surface's own normals (the draft analysis, looking down)
  const draft = draftOfMesh(mesh, up).values, values = new Float32Array(draft.length), P = mesh.positions;
  for (let i = 0; i < draft.length; i++) values[i] = draft[i] < 0 && !onBed(P[i * 3] * up[0] + P[i * 3 + 1] * up[1] + P[i * 3 + 2] * up[2]) ? -draft[i] : 0;

  // what hangs, face by face; the column under each hanging triangle down to what it lands on
  const caster = new Caster(mesh, down);
  let overhang = 0, support = 0, bed = 0;
  const perFace = new Map<number, { area: number; max: number; at: Vec3; best: number }>();
  for (let i = 0; i < t.count; i++) {
    const c = lean(i);
    if (onBed(height(i))) { if (c > 0.999) bed += t.area[i]; continue; }
    if (c <= sinLimit) continue;
    overhang += t.area[i];
    const hit = caster.first(tc(t, i), 1e-4, i);
    support += t.area[i] * c * (hit ? hit.distance : height(i) - lo);
    const f = perFace.get(t.face[i]) || { area: 0, max: 0, at: tc(t, i), best: 0 };
    f.area += t.area[i]; const a = deg(Math.asin(clamp1(c))); if (a > f.max) f.max = a;
    if (t.area[i] > f.best) { f.best = t.area[i]; f.at = tc(t, i); }
    perFace.set(t.face[i], f);
  }
  const outFaces: PrintFace[] = [];
  let longest = 0;
  for (const [f, x] of perFace) {
    if (f < 0 || x.area < 1e-4) continue;
    const info = faces[f], flat = info.type === "plane" && info.normal && dot(info.normal, down) > 0.999;
    const row: PrintFace = { name: info.name, kind: flat ? "bridge" : "overhang", area: r3(x.area), max_angle: r2(x.max), at: v3(flat ? info.at : x.at) };
    if (flat) { row.span = r3(shortSpan(mesh, f, down)); if (row.span > longest) longest = row.span; }
    outFaces.push(row);
  }
  outFaces.sort((a, b) => b.area - a.area);
  for (const f of outFaces.slice(0, 12)) {
    if (f.kind === "bridge") {
      if ((f.span || 0) > limits.max_bridge) findings.push({ kind: "bridge", severity: "problem", face: f.name, at: f.at, value: f.span, limit: limits.max_bridge, text: `Face ${f.name} is a flat ceiling ${f.span} mm across at its narrowest (${f.area} mm2), near ${say(f.at)}: more than the ${limits.max_bridge} mm a printer bridges, so it needs support.` });
      else findings.push({ kind: "bridge", severity: "info", face: f.name, at: f.at, value: f.span, limit: limits.max_bridge, text: `Face ${f.name} is a flat ceiling ${f.span} mm across (${f.area} mm2), near ${say(f.at)}: it prints as a bridge if both of its ends rest on walls.` });
    } else findings.push({ kind: "overhang", severity: "warning", face: f.name, at: f.at, value: f.max_angle, limit: limits.max_overhang, text: `Face ${f.name} overhangs by up to ${f.max_angle}° from upright (${f.area} mm2), near ${say(f.at)}: over the ${limits.max_overhang}° that prints without support.` });
  }
  if (outFaces.length > 12) findings.push({ kind: "overhang", severity: "info", text: `${outFaces.length - 12} more faces overhang.` });

  // the bed
  const tall = hi - lo;
  if (bed < 1) findings.push({ kind: "bed", severity: "problem", value: r3(bed), text: `Nothing flat rests on the bed this way up (${r3(bed)} mm2): turn the part so that a flat face is down, or print it on a raft.` });
  else if (tall > 5 * Math.sqrt(bed)) findings.push({ kind: "bed", severity: "warning", value: r3(bed), text: `Only ${r3(bed)} mm2 rests on the bed for a part ${r3(tall)} mm tall: it may come loose; add a brim.` });

  // the printer
  const [ua, va] = across(up), su = span(mesh, ua), sv = span(mesh, va);
  const size: Vec3 = [r3(su[1] - su[0]), r3(sv[1] - sv[0]), r3(tall)];
  const a = [size[0], size[1]].sort((x, y) => x - y), b = [limits.printer[0], limits.printer[1]].sort((x, y) => x - y);
  const fits = a[0] <= b[0] + 1e-6 && a[1] <= b[1] + 1e-6 && size[2] <= limits.printer[2] + 1e-6;
  if (!fits) findings.push({ kind: "volume", severity: "problem", text: `The part is ${size[0]} x ${size[1]} x ${size[2]} mm this way up: larger than the printer's ${limits.printer.join(" x ")} mm.` });

  // walls and holes
  let minWall: number | null = null, minAt: Vec3 | null = null;
  if (!o.no_walls) {
    const th = thicknessOfMesh(mesh, 30e6);
    minWall = th.min; minAt = th.at;
    if (th.min !== null && th.at) {
      if (th.min < limits.nozzle - 1e-6) findings.push({ kind: "thin", severity: "problem", face: th.face || undefined, at: th.at, value: th.min, limit: limits.nozzle, text: `The part is ${th.min} mm thin near ${say(th.at)}${th.face ? ` (face ${th.face})` : ""}: thinner than the ${limits.nozzle} mm nozzle, so it will not print.` });
      else if (th.min < limits.min_wall - 1e-6) findings.push({ kind: "thin", severity: "warning", face: th.face || undefined, at: th.at, value: th.min, limit: limits.min_wall, text: `The thinnest wall is ${th.min} mm near ${say(th.at)}${th.face ? ` (face ${th.face})` : ""}: under the ${limits.min_wall} mm asked for (two passes of the nozzle).` });
    }
  }
  const small: PrintResult["small_holes"] = [];
  for (const f of faces) if (f.type === "cylinder" && f.hole && f.radius && 2 * f.radius < limits.min_hole - 1e-6) small.push({ face: f.name, diameter: r3(2 * f.radius), at: f.at });
  for (const h of small.slice(0, 8)) findings.push({ kind: "hole", severity: "warning", face: h.face, at: h.at, value: h.diameter, limit: limits.min_hole, text: `Hole ${h.face} is ${h.diameter} mm wide near ${say(h.at)}: under ${limits.min_hole} mm a printed hole closes up; drill it after printing or make it larger.` });
  if (small.length > 8) findings.push({ kind: "hole", severity: "info", text: `${small.length - 8} more holes are under ${limits.min_hole} mm.` });

  // a better way up: each flat face down in turn, and the six axes
  const orientations: Orientation[] = [];
  if (o.orient !== false) {
    const tried: { up: Vec3; face?: string; area: number }[] = [];
    const add = (u: Vec3, face: string | undefined, area: number): void => { const same = tried.find((x) => dot(x.up, u) > 0.9998); if (same) { if (area > same.area) { same.area = area; same.face = face; } } else tried.push({ up: u, face, area }); };
    add(up, undefined, Infinity);
    for (const f of faces.filter((x) => x.type === "plane" && x.normal).sort((x, y) => (y.area || 0) - (x.area || 0)).slice(0, 40)) add([-f.normal![0], -f.normal![1], -f.normal![2]], f.name, f.area || 0);
    for (const ax of [[0, 0, 1], [0, 0, -1], [1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0]] as Vec3[]) add(ax, undefined, 0);
    const score = (x: Orientation): number => x.support_volume + 0.5 * x.overhang_area + (x.bed_area < 1 ? 1e12 : 0) + 0.01 * x.height;
    for (const c of tried.slice(0, 30)) { const s = standing(mesh, t, c.up, limits.max_overhang); orientations.push({ up: v3(c.up), ...(c.face ? { face: c.face } : {}), overhang_area: r3(s.overhang_area), support_volume: r3(s.support_volume), bed_area: r3(s.bed_area), height: r3(s.height) }); }
    const now = orientations[0];
    orientations.sort((x, y) => score(x) - score(y));
    const best = orientations[0];
    if (best !== now && score(best) < 0.8 * score(now) - 1e-6) findings.push({ kind: "orientation", severity: "info", ...(best.face ? { face: best.face } : {}), text: `A better way up: ${best.face ? `face ${best.face} on the bed` : "turned"}, up along ${say(best.up)}, needs about ${best.support_volume} mm3 of support (${best.overhang_area} mm2 overhanging) against ${now.support_volume} mm3 (${now.overhang_area} mm2) as it stands.` });
    orientations.splice(6);
  }
  return {
    direction: v3(up), limits, values, faces: outFaces, overhang_area: r3(overhang), support_volume: r3(support), bed_area: r3(bed), longest_bridge: r3(longest), size, fits,
    min_wall: minWall, min_wall_at: minAt, small_holes: small, orientations, findings,
  };
}

// ---------------------------------------------------------------- how the faces meet (for milling)

interface Meeting { edge: string; a: number; b: number; at: Vec3; dir: Vec3 | null; na: Vec3; nb: Vec3; concave: boolean; angle: number; length: number }
const meetings = new WeakMap<BodyMesh, Meeting[]>();

/** Every edge between two different faces: the faces, the surface normals at the edge, and whether it is an inside corner. */
function meetingsOf(mesh: BodyMesh): Meeting[] {
  const had = meetings.get(mesh);
  if (had) return had;
  const t = trisOf(mesh), P = mesh.positions, N = mesh.normals, I = mesh.indices;
  const key = (x: number, y: number, z: number): string => `${Math.round(x * 1e4)},${Math.round(y * 1e4)},${Math.round(z * 1e4)}`;
  // each mesh vertex belongs to one face; one triangle of it is remembered
  const faceOf = new Int32Array(P.length / 3).fill(-1), triOf = new Int32Array(P.length / 3).fill(-1);
  for (let i = 0; i < t.count; i++) for (let k = 0; k < 3; k++) { const v = I[i * 3 + k]; faceOf[v] = t.face[i]; if (triOf[v] < 0 || t.area[i] > t.area[triOf[v]]) triOf[v] = i; }
  const at = new Map<string, number[]>();
  for (let v = 0; v < P.length / 3; v++) { const k = key(P[v * 3], P[v * 3 + 1], P[v * 3 + 2]); const l = at.get(k); if (l) l.push(v); else at.set(k, [v]); }
  const edges = summarise(mesh, "edge"), E = mesh.edges.positions, out: Meeting[] = [];
  mesh.edges.names.forEach((name, ei) => {
    const s = mesh.edges.start[ei], n = mesh.edges.count[ei];
    if (n < 2) return;
    const pt = (i: number): Vec3 => [E[i * 3], E[i * 3 + 1], E[i * 3 + 2]];
    const first = pt(s), last = pt(s + n - 1), mid = pt(s + 2 * Math.floor(n / 4) + (n >= 4 ? 0 : 1));
    const facesAt = (p: Vec3): Map<number, number> => { const m = new Map<number, number>(); for (const v of at.get(key(p[0], p[1], p[2])) || []) if (faceOf[v] >= 0 && !m.has(faceOf[v])) m.set(faceOf[v], v); return m; };
    const fm = facesAt(mid), f0 = facesAt(first), f1 = facesAt(last);
    const both = Array.from(fm.keys()).filter((f) => f0.has(f) && f1.has(f));
    if (both.length !== 2) return;
    const [a, b] = both, va = fm.get(a)!, vb = fm.get(b)!;
    const na = normalize([N[va * 3], N[va * 3 + 1], N[va * 3 + 2]]), nb = normalize([N[vb * 3], N[vb * 3 + 1], N[vb * 3 + 2]]);
    const sharp = length(cross(na, nb));
    // which way face a runs from the edge: towards the middle of a triangle of it there, in its own tangent plane
    const into = sub(tc(t, triOf[va]), mid), flat = sub(into, [na[0] * dot(into, na), na[1] * dot(into, na), na[2] * dot(into, na)]);
    const concave = sharp > 1e-3 && dot(normalize(flat), nb) > 1e-3;
    const info = edges[ei];
    out.push({ edge: name, a, b, at: mid, dir: info.type === "line" && info.axis ? info.axis : null, na, nb, concave, angle: deg(Math.asin(Math.min(1, sharp))) + (dot(na, nb) < 0 ? 90 - deg(Math.asin(Math.min(1, sharp))) + 90 - deg(Math.asin(Math.min(1, sharp))) : 0), length: info.length || 0 });
  });
  meetings.set(mesh, out);
  return out;
}

/** How much of a turn a cylindrical face covers round its axis, degrees. */
function sweepOf(mesh: BodyMesh, f: number, info: GeoInfo): number {
  if (!info.axis) return 0;
  const [u, v] = across(info.axis), P = mesh.positions, I = mesh.indices, angles: number[] = [];
  for (let i = mesh.faces.start[f]; i < mesh.faces.start[f] + mesh.faces.count[f]; i++) {
    const k = I[i] * 3, d: Vec3 = [P[k] - info.at[0], P[k + 1] - info.at[1], P[k + 2] - info.at[2]];
    angles.push(Math.atan2(dot(d, v), dot(d, u)));
  }
  if (angles.length < 3) return 0;
  // a full turn less the widest stretch with no vertex in it (a full cylinder's is one facet wide)
  angles.sort((x, y) => x - y);
  let gap = angles[0] + 2 * Math.PI - angles[angles.length - 1];
  for (let i = 1; i < angles.length; i++) gap = Math.max(gap, angles[i] - angles[i - 1]);
  return 360 - deg(gap);
}

// ---------------------------------------------------------------- CNC milling

export interface CncOptions {
  /** the ways the tool can come at the part: the direction from the part to the spindle of each setup ([[0, 0, 1]]) */
  setups?: Vec3[];
  /** the smallest cutter's diameter, mm (3) */
  tool_diameter?: number;
  /** how deep a pocket may be for its cutter: depth over tool diameter (4) */
  max_depth_ratio?: number;
  /** the thinnest wall wanted, mm (1) */
  min_wall?: number;
  no_walls?: boolean;
}
export interface CncResult {
  setups: Vec3[];
  limits: { tool_diameter: number; max_depth_ratio: number; min_wall: number };
  /** per vertex: 1 where no setup's tool reaches the surface, 0 where one does */
  values: Float32Array;
  sharp_corners: { edge: string; faces: [string, string]; at: Vec3; length: number; along_tool: boolean }[];
  tight_radii: { face: string; radius: number; at: Vec3 }[];
  min_internal_radius: number | null;
  pockets: { face: string; depth: number; ratio: number; at: Vec3 }[];
  unreachable: { face: string; area: number; at: Vec3 }[];
  unreachable_area: number;
  min_wall: number | null; min_wall_at: Vec3 | null;
  findings: Finding[];
}

/** A machinability check of one meshed body for a 3-axis mill and a list of setups. */
export function cncCheck(mesh: BodyMesh, o: CncOptions = {}): CncResult {
  const setups = (o.setups && o.setups.length ? o.setups : [[0, 0, 1] as Vec3]).map((s) => normalize(s));
  const limits = { tool_diameter: o.tool_diameter && o.tool_diameter > 0 ? o.tool_diameter : 3, max_depth_ratio: o.max_depth_ratio && o.max_depth_ratio > 0 ? o.max_depth_ratio : 4, min_wall: o.min_wall && o.min_wall > 0 ? o.min_wall : 1 };
  const radius = limits.tool_diameter / 2;
  const t = trisOf(mesh), faces = summarise(mesh, "face"), findings: Finding[] = [];
  const along = (d: Vec3): boolean => setups.some((s) => Math.abs(dot(s, d)) > 0.9962);   // within 5°

  // inside corners with no radius: a flat-ended cutter makes one only between a floor it faces and a wall beside it
  const sharp: CncResult["sharp_corners"] = [];
  const meets = meetingsOf(mesh);
  for (const m of meets) {
    if (!m.concave || m.angle < 5) continue;
    const ok = setups.some((s) => (dot(m.na, s) > 0.999 && Math.abs(dot(m.nb, s)) < 0.02) || (dot(m.nb, s) > 0.999 && Math.abs(dot(m.na, s)) < 0.02));
    if (ok) continue;
    sharp.push({ edge: m.edge, faces: [faces[m.a].name, faces[m.b].name], at: v3(m.at), length: r3(m.length), along_tool: !!m.dir && along(m.dir) });
  }
  sharp.sort((a, b) => Number(b.along_tool) - Number(a.along_tool) || b.length - a.length);
  for (const c of sharp.slice(0, 12)) findings.push({ kind: "sharp_corner", severity: "problem", face: c.faces[0], at: c.at, value: 0, limit: radius, text: c.along_tool
    ? `The inside corner between ${c.faces[0]} and ${c.faces[1]} near ${say(c.at)} is sharp and runs along the tool: a round cutter leaves at least its own radius (${r3(radius)} mm). Round it, or relieve it with a dog-bone.`
    : `The inside corner between ${c.faces[0]} and ${c.faces[1]} near ${say(c.at)} is sharp and is no floor-to-wall corner of any setup: a cutter cannot make it.` });
  if (sharp.length > 12) findings.push({ kind: "sharp_corner", severity: "info", text: `${sharp.length - 12} more sharp inside corners.` });

  // inside radii smaller than the cutter, and holes that lie along no setup
  const tight: CncResult["tight_radii"] = [];
  let minR: number | null = null;
  faces.forEach((f, fi) => {
    if (f.type !== "cylinder" || !f.hole || !f.radius || !f.axis) return;
    const turn = sweepOf(mesh, fi, f);
    if (turn >= 300) {
      if (!along(f.axis)) findings.push({ kind: "hole_axis", severity: "warning", face: f.name, at: f.at, text: `Hole ${f.name} (${r3(2 * f.radius)} mm) near ${say(f.at)} runs along ${say(f.axis)}, which is no setup's tool direction: it needs a setup of its own.` });
      return;
    }
    if (!along(f.axis)) return;   // a fillet along a floor: a ball or bull-nose cutter's work, not a limit of the cutter's diameter
    if (minR === null || f.radius < minR) minR = f.radius;
    if (f.radius < radius - 1e-6) tight.push({ face: f.name, radius: f.radius, at: f.at });
  });
  tight.sort((a, b) => a.radius - b.radius);
  for (const c of tight.slice(0, 12)) findings.push({ kind: "tight_radius", severity: "problem", face: c.face, at: c.at, value: c.radius, limit: radius, text: `The inside radius of ${c.face} near ${say(c.at)} is ${c.radius} mm: under the ${r3(radius)} mm radius of a ${limits.tool_diameter} mm cutter. Open it to ${r3(radius * 1.1)} mm or more, or use a ${r3(2 * c.radius)} mm cutter.` });

  // pockets: a floor that faces the tool, and how far its walls stand above it
  const pockets: CncResult["pockets"] = [];
  const P = mesh.positions, I = mesh.indices;
  faces.forEach((f, fi) => {
    if (f.type !== "plane" || !f.normal) return;
    const s = setups.find((x) => dot(x, f.normal as Vec3) > 0.999);
    if (!s) return;
    const level = dot(f.at, s);
    let depth = 0;
    for (const m of meets) {
      if (!m.concave || (m.a !== fi && m.b !== fi)) continue;
      const w = m.a === fi ? m.b : m.a;
      for (let i = mesh.faces.start[w]; i < mesh.faces.start[w] + mesh.faces.count[w]; i++) { const k = I[i] * 3, h = P[k] * s[0] + P[k + 1] * s[1] + P[k + 2] * s[2] - level; if (h > depth) depth = h; }
    }
    if (depth > 1e-6) pockets.push({ face: f.name, depth: r3(depth), ratio: r2(depth / limits.tool_diameter), at: f.at });
  });
  pockets.sort((a, b) => b.ratio - a.ratio);
  for (const p of pockets.filter((x) => x.ratio > limits.max_depth_ratio + 1e-9).slice(0, 8)) findings.push({ kind: "deep_pocket", severity: "warning", face: p.face, at: p.at, value: p.ratio, limit: limits.max_depth_ratio, text: `The floor ${p.face} near ${say(p.at)} lies ${p.depth} mm below its walls: ${p.ratio} times the ${limits.tool_diameter} mm cutter, over the ${limits.max_depth_ratio} asked for. A long cutter chatters; make the pocket shallower or its corners wide enough for a larger cutter.` });

  // what no setup reaches: a surface that faces away from every tool, or has material above it in every setup
  const reached = new Uint8Array(t.count);
  for (const s of setups) {
    const caster = new Caster(mesh, s), [lo] = span(mesh, s);
    for (let i = 0; i < t.count; i++) {
      if (reached[i]) continue;
      const c = t.normal[i * 3] * s[0] + t.normal[i * 3 + 1] * s[1] + t.normal[i * 3 + 2] * s[2];
      const h = t.centre[i * 3] * s[0] + t.centre[i * 3 + 1] * s[1] + t.centre[i * 3 + 2] * s[2];
      // the face the part rests on in this setup is stock, not an undercut
      if (c < -0.999 && h - lo < 0.02) { reached[i] = 1; continue; }
      if (c < -0.02) continue;
      const n = tn(t, i), p = tc(t, i), start: Vec3 = [p[0] + n[0] * 1e-3, p[1] + n[1] * 1e-3, p[2] + n[2] * 1e-3];
      if (!caster.first(start, 1e-3, i)) reached[i] = 1;
    }
  }
  const values = new Float32Array(P.length / 3);
  const lost = new Map<number, { area: number; at: Vec3; best: number }>();
  let lostArea = 0;
  for (let i = 0; i < t.count; i++) {
    if (reached[i] || t.area[i] < 1e-9) continue;
    for (let k = 0; k < 3; k++) values[I[i * 3 + k]] = 1;
    lostArea += t.area[i];
    const f = lost.get(t.face[i]) || { area: 0, at: tc(t, i), best: 0 };
    f.area += t.area[i]; if (t.area[i] > f.best) { f.best = t.area[i]; f.at = tc(t, i); }
    lost.set(t.face[i], f);
  }
  const unreachable = Array.from(lost).filter(([f, x]) => f >= 0 && x.area > 1e-3).map(([f, x]) => ({ face: faces[f].name, area: r3(x.area), at: v3(x.at) })).sort((a, b) => b.area - a.area);
  for (const u of unreachable.slice(0, 12)) findings.push({ kind: "undercut", severity: "problem", face: u.face, at: u.at, value: u.area, text: `${u.area} mm2 of face ${u.face} near ${say(u.at)} cannot be reached by a tool coming along ${setups.map(say).join(" or ")}: an undercut. Add a setup that faces it, or change the shape.` });
  if (unreachable.length > 12) findings.push({ kind: "undercut", severity: "info", text: `${unreachable.length - 12} more faces have areas no setup reaches.` });

  let minWall: number | null = null, minAt: Vec3 | null = null;
  if (!o.no_walls) {
    const th = thicknessOfMesh(mesh, 30e6);
    minWall = th.min; minAt = th.at;
    if (th.min !== null && th.at && th.min < limits.min_wall - 1e-6) findings.push({ kind: "thin", severity: "warning", face: th.face || undefined, at: th.at, value: th.min, limit: limits.min_wall, text: `The thinnest wall is ${th.min} mm near ${say(th.at)}${th.face ? ` (face ${th.face})` : ""}: under the ${limits.min_wall} mm asked for; a thin wall bends away from the cutter.` });
  }
  return { setups: setups.map(v3), limits, values, sharp_corners: sharp, tight_radii: tight, min_internal_radius: minR, pockets, unreachable, unreachable_area: r3(lostArea), min_wall: minWall, min_wall_at: minAt, findings };
}

// ---------------------------------------------------------------- laser and sheet cutting

export interface SheetOptions {
  /** the sheet's thickness, mm (measured: the distance between the two largest parallel faces) */
  thickness?: number;
  /** the smallest hole, as a multiple of the thickness (1) */
  min_hole_ratio?: number;
  /** the narrowest slot or notch, as a multiple of the thickness (1) */
  min_slot_ratio?: number;
  /** the narrowest strip of material between two cuts, as a multiple of the thickness (1) */
  min_web_ratio?: number;
}
export interface SheetResult {
  /** null: the body is not a flat sheet */
  thickness: number | null; normal: Vec3 | null;
  limits: { min_hole: number; min_slot: number; min_web: number };
  /** per vertex of a cut wall: the width of the material behind it, mm (NaN elsewhere) */
  values: Float32Array;
  holes: { face: string; diameter: number; at: Vec3 }[];
  slots: { face: string; width: number; at: Vec3 }[];
  min_web: number | null; min_web_at: Vec3 | null;
  findings: Finding[];
}

/** A check of one meshed body as a part cut from sheet: by laser, water jet, punch or router. */
export function sheetCheck(mesh: BodyMesh, o: SheetOptions = {}): SheetResult {
  const t = trisOf(mesh), faces = summarise(mesh, "face"), findings: Finding[] = [];
  const values = new Float32Array(mesh.positions.length / 3).fill(NaN);
  const empty = (why: string): SheetResult => ({ thickness: null, normal: null, limits: { min_hole: 0, min_slot: 0, min_web: 0 }, values, holes: [], slots: [], min_web: null, min_web_at: null, findings: [{ kind: "not_sheet", severity: "problem", text: why }] });
  // the sheet's two faces: the largest flat face and the largest one that looks the other way
  const flats = faces.filter((f) => f.type === "plane" && f.normal).sort((a, b) => (b.area || 0) - (a.area || 0));
  const top = flats[0], under = top && flats.find((f) => dot(f.normal as Vec3, top.normal as Vec3) < -0.9998);
  if (!top || !under) return empty("This body has no two parallel flat faces: it is not a part cut from sheet.");
  const n = top.normal as Vec3, measured = Math.abs(dot(sub(top.at, under.at), n));
  const thick = o.thickness && o.thickness > 0 ? o.thickness : measured;
  // everything else must be a cut straight through: walls square to the sheet
  let slanted = 0, walls = 0, stepped = 0;
  const levelA = dot(top.at, n), levelB = dot(under.at, n);
  for (let i = 0; i < t.count; i++) {
    const c = Math.abs(t.normal[i * 3] * n[0] + t.normal[i * 3 + 1] * n[1] + t.normal[i * 3 + 2] * n[2]);
    if (c > 0.9998) { const h = t.centre[i * 3] * n[0] + t.centre[i * 3 + 1] * n[1] + t.centre[i * 3 + 2] * n[2]; if (Math.abs(h - levelA) > 1e-3 && Math.abs(h - levelB) > 1e-3) stepped += t.area[i]; continue; }
    walls += t.area[i]; if (c > 0.02) slanted += t.area[i];
  }
  if (stepped > 1e-3) findings.push({ kind: "not_through", severity: "warning", value: r3(stepped), text: `${r3(stepped)} mm2 of the part lies at a level between the sheet's two faces (a pocket or a step): a cut goes straight through, so that is a second operation.` });
  if (walls > 0 && slanted > 0.02 * walls) findings.push({ kind: "not_square", severity: "warning", value: r3(slanted), text: `${r3(slanted)} mm2 of the part's edges are not square to the sheet: a cut goes straight through, so chamfers, steps and pockets are a second operation.` });
  if (Math.abs(measured - thick) > 1e-3 + 0.01 * thick) findings.push({ kind: "thickness", severity: "warning", value: r3(measured), limit: thick, text: `The part is ${r3(measured)} mm thick, not the ${thick} mm of the sheet.` });
  const limits = { min_hole: r3((o.min_hole_ratio && o.min_hole_ratio > 0 ? o.min_hole_ratio : 1) * thick), min_slot: r3((o.min_slot_ratio && o.min_slot_ratio > 0 ? o.min_slot_ratio : 1) * thick), min_web: r3((o.min_web_ratio && o.min_web_ratio > 0 ? o.min_web_ratio : 1) * thick) };

  const holes: SheetResult["holes"] = [], slots: SheetResult["slots"] = [];
  faces.forEach((f, fi) => {
    if (f.type === "cylinder" && f.hole && f.radius && f.axis && Math.abs(dot(f.axis, n)) > 0.9998 && sweepOf(mesh, fi, f) >= 300) {
      holes.push({ face: f.name, diameter: r3(2 * f.radius), at: f.at });
      return;
    }
    // a cut wall: how far it is across the gap to the wall that faces it
    if (f.type !== "plane" || !f.normal || Math.abs(dot(f.normal, n)) > 0.02) return;
    const caster = new Caster(mesh, f.normal);
    let width = Infinity, at = f.at;
    for (let i = Math.floor(mesh.faces.start[fi] / 3); i < (mesh.faces.start[fi] + mesh.faces.count[fi]) / 3; i++) {
      const hit = caster.first(tc(t, i), 1e-4, i);
      if (!hit || dot(tn(t, hit.tri), f.normal) > -0.5) continue;
      if (hit.distance < width) { width = hit.distance; at = tc(t, i); }
    }
    if (Number.isFinite(width)) slots.push({ face: f.name, width: r3(width), at: v3(at) });
  });
  holes.sort((a, b) => a.diameter - b.diameter); slots.sort((a, b) => a.width - b.width);
  for (const h of holes.filter((x) => x.diameter < limits.min_hole - 1e-6).slice(0, 12)) findings.push({ kind: "hole", severity: "problem", face: h.face, at: h.at, value: h.diameter, limit: limits.min_hole, text: `Hole ${h.face} near ${say(h.at)} is ${h.diameter} mm wide in ${r3(thick)} mm sheet: under the ${limits.min_hole} mm that cuts cleanly (a hole no narrower than the sheet is thick).` });
  const seen = new Set<string>();
  for (const s of slots.filter((x) => x.width < limits.min_slot - 1e-6)) {
    const key = `${s.width}|${Math.round(s.at[0])},${Math.round(s.at[1])},${Math.round(s.at[2])}`;
    if (seen.has(key) || seen.size >= 12) continue;
    seen.add(key);
    findings.push({ kind: "slot", severity: "problem", face: s.face, at: s.at, value: s.width, limit: limits.min_slot, text: `The slot or notch at ${s.face} near ${say(s.at)} is ${s.width} mm wide in ${r3(thick)} mm sheet: under the ${limits.min_slot} mm asked for.` });
  }

  // webs: the material behind every cut wall, measured in the sheet's plane (the wall thickness analysis)
  const th = thicknessOfMesh(mesh, 30e6), P = mesh.normals;
  let web: number | null = null, webAt: Vec3 | null = null, webFace = -1;
  const faceOfVertex = new Int32Array(values.length).fill(-1);
  for (let i = 0; i < t.count; i++) for (let k = 0; k < 3; k++) faceOfVertex[mesh.indices[i * 3 + k]] = t.face[i];
  for (let v = 0; v < values.length; v++) {
    const c = Math.abs(P[v * 3] * n[0] + P[v * 3 + 1] * n[1] + P[v * 3 + 2] * n[2]);
    if (c > 0.02 || !Number.isFinite(th.values[v])) continue;
    values[v] = th.values[v];
    if (web === null || th.values[v] < web) { web = th.values[v]; webAt = [mesh.positions[v * 3], mesh.positions[v * 3 + 1], mesh.positions[v * 3 + 2]]; webFace = faceOfVertex[v]; }
  }
  if (web !== null && webAt && web < limits.min_web - 1e-6) findings.push({ kind: "web", severity: "warning", ...(webFace >= 0 ? { face: faces[webFace].name } : {}), at: v3(webAt), value: r3(web), limit: limits.min_web, text: `Only ${r3(web)} mm of material is left behind the cut near ${say(webAt)}${webFace >= 0 ? ` (face ${faces[webFace].name})` : ""}: under the ${limits.min_web} mm asked for; a narrow strip burns or bends.` });
  return { thickness: r3(thick), normal: v3(n), limits, values, holes, slots, min_web: web === null ? null : r3(web), min_web_at: webAt ? v3(webAt) : null, findings };
}
