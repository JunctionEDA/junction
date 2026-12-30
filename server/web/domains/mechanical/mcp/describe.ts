// describe.ts — what is there, in words: a few lines an AI assistant can read for the price of a sentence, where
// a picture costs a thousand tokens and a full read of the tree more.  A part: its size, where it stands, how
// many flat faces, the holes by diameter and direction, the round bosses.  A feature: its type and the numbers
// that differ from a new one's.  Also the thinnest wall of a part, found by sampling (check below).
//
// Pure: it reads tessellations (BodyMesh) and parameters.
import type { JsonObject } from "../../../shared/itemdoc/itemdoc";
import type { FeatureDefinition } from "../core/feature";
import { cross, dot, length, normalize, sub, type Vec3 } from "../core/geometry";
import type { BodyMesh, DatumView, SketchView } from "../kernel/protocol";
import { summarise } from "./select";

const r2 = (v: number): number => { const x = Math.round(v * 100) / 100; return Object.is(x, -0) ? 0 : x; };

/** The box of a mesh as it stands under a placement (the rows of a 3 x 4 matrix), or as it is. */
export function placedBox(mesh: BodyMesh, t?: readonly number[] | null): number[] {
  const b = mesh.bbox;
  if (!t || t.length !== 12) return b.slice();
  const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
  for (let c = 0; c < 8; c++) {
    const p = [c & 1 ? b[3] : b[0], c & 2 ? b[4] : b[1], c & 4 ? b[5] : b[2]];
    for (let k = 0; k < 3; k++) { const v = t[k * 4] * p[0] + t[k * 4 + 1] * p[1] + t[k * 4 + 2] * p[2] + t[k * 4 + 3]; if (v < lo[k]) lo[k] = v; if (v > hi[k]) hi[k] = v; }
  }
  return [...lo, ...hi];
}

const axisWord = (a: Vec3): string => (Math.abs(a[0]) > 0.999 ? "x" : Math.abs(a[1]) > 0.999 ? "y" : Math.abs(a[2]) > 0.999 ? "z" : `[${a.map(r2).join(", ")}]`);

/** One part in a sentence. */
export function describePart(name: string, mesh: BodyMesh, o: { transform?: readonly number[] | null; volume?: number; mass_g?: number | null; material?: string; /** the exact box of the part as placed, when the kernel gave one (a turned part's own box, turned, is too big) */ box?: readonly number[] | null } = {}): string {
  const b = o.box && o.box.length === 6 ? o.box : placedBox(mesh, o.transform);
  const faces = summarise(mesh, "face");
  const flat = faces.filter((f) => f.type === "plane").length, other = faces.filter((f) => f.type === "other").length;
  const group = (hole: boolean): string => {
    const by = new Map<string, number>();
    for (const f of faces) if (f.type === "cylinder" && !!f.hole === hole) { const k = `⌀${r2(2 * (f.radius || 0))} along ${axisWord(f.axis as Vec3)}`; by.set(k, (by.get(k) || 0) + 1); }
    return Array.from(by.entries()).map(([k, n]) => `${n} × ${k}`).join(", ");
  };
  const holes = group(true), bosses = group(false);
  let s = `${name}: ${r2(b[3] - b[0])} × ${r2(b[4] - b[1])} × ${r2(b[5] - b[2])} mm, from [${r2(b[0])}, ${r2(b[1])}, ${r2(b[2])}] to [${r2(b[3])}, ${r2(b[4])}, ${r2(b[5])}]`;
  if (o.volume !== undefined) s += `; volume ${r2(o.volume)} mm3`;
  if (o.mass_g !== undefined && o.mass_g !== null) s += `, ${r2(o.mass_g)} g${o.material ? ` of ${o.material}` : ""}`;
  s += `; ${faces.length} faces (${flat} flat${other ? `, ${other} curved` : ""})`;
  if (holes) s += `; hole walls: ${holes}`;
  if (bosses) s += `; round outer faces: ${bosses}`;
  return s + ".";
}

/** A feature in a few words: its type and the plain parameters that are not a new one's. */
export function describeFeature(def: FeatureDefinition | undefined, f: { name: string; featureType: string; params: JsonObject; suppressed?: boolean }, status?: string, message?: string): string {
  const base = def ? def.defaults() : {};
  const said: string[] = [];
  for (const [k, v] of Object.entries(f.params || {})) {
    if (k.startsWith("$") || k === "sketch") continue;
    if (typeof v === "number" || typeof v === "boolean" || typeof v === "string") { if (base[k] !== v) said.push(v === true ? k : `${k} ${typeof v === "number" ? r2(v) : v}`); }
    else if (k === "plane" && v && typeof v === "object" && !Array.isArray(v)) said.push(`on ${(v as JsonObject).kind === "plane" ? String((v as JsonObject).plane) : (v as JsonObject).kind === "face" ? "a face" : "a plane feature"}`);
    else if (Array.isArray(v) && v.length) said.push(`${v.length} ${k}`);
  }
  if (f.featureType === "sketch") {
    const n: { [t: string]: number } = {};
    for (const e of Object.values(((f.params.sketch as JsonObject | undefined)?.entities as JsonObject) || {})) { const t = (e as JsonObject).type as string; if (t !== "point") n[t] = (n[t] || 0) + 1; }
    const drawn = Object.keys(n).map((t) => `${n[t]} ${t}${n[t] === 1 ? "" : "s"}`).join(", ");
    if (drawn) said.push(drawn);
  }
  const state = f.suppressed ? " [suppressed]" : status && status !== "ok" ? ` [${status}${message ? ": " + message : ""}]` : "";
  return `${f.name} (${f.featureType}${said.length ? ": " + said.slice(0, 8).join(", ") : ""})${state}`;
}

// ---------------------------------------------------------------- the thinnest wall

export interface Thickness { min: number; at: Vec3; face: string; samples: number }

/**
 * The thinnest wall of a solid, by sampling: from the middle of a triangle a ray goes into the material, and how
 * far it travels before it comes out is the wall there.  An estimate (it looks only where it samples, straight
 * across), good for "is anything thinner than a millimetre"; null for a mesh with nothing to sample.
 */
export function minThickness(mesh: BodyMesh, budget = 40e6): Thickness | null {
  const P = mesh.positions, I = mesh.indices, tris = I.length / 3;
  if (tris < 4) return null;
  const step = Math.max(1, Math.ceil(tris / Math.max(50, Math.min(2500, Math.floor(budget / tris)))));
  const pt = (i: number): Vec3 => [P[i * 3], P[i * 3 + 1], P[i * 3 + 2]];
  let best: Thickness | null = null, samples = 0;
  for (let t = 0; t < tris; t += step) {
    const a = pt(I[t * 3]), b = pt(I[t * 3 + 1]), c = pt(I[t * 3 + 2]);
    const nn = cross(sub(b, a), sub(c, a));
    if (length(nn) < 1e-9) continue;
    const n = normalize(nn), d: Vec3 = [-n[0], -n[1], -n[2]];
    const o: Vec3 = [(a[0] + b[0] + c[0]) / 3, (a[1] + b[1] + c[1]) / 3, (a[2] + b[2] + c[2]) / 3];
    samples++;
    let near = Infinity;
    for (let u = 0; u < tris; u++) {
      if (u === t) continue;
      // Möller–Trumbore
      const p0 = pt(I[u * 3]), e1 = sub(pt(I[u * 3 + 1]), p0), e2 = sub(pt(I[u * 3 + 2]), p0);
      const h = cross(d, e2), det = dot(e1, h);
      if (Math.abs(det) < 1e-12) continue;
      const s = sub(o, p0), uu = dot(s, h) / det;
      if (uu < -1e-9 || uu > 1 + 1e-9) continue;
      const q = cross(s, e1), vv = dot(d, q) / det;
      if (vv < -1e-9 || uu + vv > 1 + 1e-9) continue;
      const dist = dot(e2, q) / det;
      if (dist > 1e-6 && dist < near) near = dist;
    }
    if (Number.isFinite(near) && (!best || near < best.min)) {
      let face = "";
      for (let fi = 0; fi < mesh.faces.names.length; fi++) if (t * 3 >= mesh.faces.start[fi] && t * 3 < mesh.faces.start[fi] + mesh.faces.count[fi]) { face = mesh.faces.names[fi]; break; }
      best = { min: near, at: [r2(o[0]), r2(o[1]), r2(o[2])], face, samples: 0 };
    }
  }
  if (best) { best.min = Math.round(best.min * 1e4) / 1e4; best.samples = samples; }
  return best;
}

// ---------------------------------------------------------------- reference geometry, read back

const r4 = (v: number): number => { const x = Math.round(v * 1e4) / 1e4; return Object.is(x, -0) ? 0 : x; };
const v4 = (v: readonly number[]): number[] => [r4(v[0]), r4(v[1]), r4(v[2])];

/** A polyline (x y z after x y z) in numbers: its length, ends, box, and a few points along it. */
export function polylineJson(points: ArrayLike<number>, samples = 9): JsonObject {
  const n = Math.floor(points.length / 3), at = (i: number): number[] => [points[i * 3], points[i * 3 + 1], points[i * 3 + 2]];
  if (n < 2) return n ? { start: v4(at(0)), end: v4(at(0)), length: 0 } : { length: 0 };
  let len = 0; const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity], run = [0];
  for (let i = 0; i < n; i++) {
    const p = at(i);
    for (let k = 0; k < 3; k++) { if (p[k] < lo[k]) lo[k] = p[k]; if (p[k] > hi[k]) hi[k] = p[k]; }
    if (i) { const q = at(i - 1); len += Math.hypot(p[0] - q[0], p[1] - q[1], p[2] - q[2]); run.push(len); }
  }
  const a = at(0), b = at(n - 1), closed = Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]) < 1e-6 * Math.max(1, len);
  const dirOf = (i: number, j: number): number[] => { const p = at(i), q = at(j), l = Math.hypot(q[0] - p[0], q[1] - p[1], q[2] - p[2]) || 1; return v4([(q[0] - p[0]) / l, (q[1] - p[1]) / l, (q[2] - p[2]) / l]); };
  const out: JsonObject = { length: r4(len), start: v4(a), end: v4(b), ...(closed ? { closed: true } : {}), start_direction: dirOf(0, 1), end_direction: dirOf(n - 2, n - 1), bbox_mm: { min: v4(lo), max: v4(hi) } };
  // points at even steps of its length, the ends included
  const m = Math.max(2, Math.min(samples, n)), along: number[][] = [];
  for (let s = 0, i = 0; s < m; s++) {
    const want = (len * s) / (m - 1);
    while (i < n - 2 && run[i + 1] < want) i++;
    const seg = run[i + 1] - run[i], t = seg > 0 ? Math.min(1, Math.max(0, (want - run[i]) / seg)) : 0, p = at(i), q = at(i + 1);
    along.push(v4([p[0] + (q[0] - p[0]) * t, p[1] + (q[1] - p[1]) * t, p[2] + (q[2] - p[2]) * t]));
  }
  out.points_along = along;
  return out;
}

/**
 * Reference geometry a feature made, as numbers an assistant can read: where a plane is and which way it faces,
 * an axis's point and direction, a point's place, a curve's length, ends and a few points along it; what a
 * Measure to variable feature measured.  `exactLength` is the kernel's for a curve, when the host has one.
 */
export function datumJson(d: DatumView & { measure?: { name: string; value: number; unit: string } }, exactLength?: number | null): JsonObject {
  const out: JsonObject = { kind: d.mate ? "mate connector" : d.kind };
  if (d.kind === "plane" && d.frame) {
    out.origin = v4(d.centre || d.frame.origin); out.normal = v4(d.frame.normal); out.x = v4(d.frame.x); out.y = v4(d.frame.y);
    if (d.centre) out.sketch_origin = v4(d.frame.origin);
    out.note = "A sketch on it has its (0, 0) at " + (d.centre ? "sketch_origin" : "origin") + ", x along x and y along y.";
  } else if (d.kind === "axis" && d.origin && d.dir) { out.origin = v4(d.origin); out.direction = v4(d.dir); }
  else if (d.kind === "point" && d.at) out.at = v4(d.at);
  else if (d.kind === "curve" && d.points) {
    // a curve of several pieces (an isocline's two lines) has a NaN point between them
    const pieces: number[][] = [[]];
    for (let i = 0; i + 2 < d.points.length; i += 3) { if (Number.isFinite(d.points[i])) pieces[pieces.length - 1].push(d.points[i], d.points[i + 1], d.points[i + 2]); else if (pieces[pieces.length - 1].length) pieces.push([]); }
    const real = pieces.filter((x) => x.length >= 6);
    if (real.length === 1) Object.assign(out, polylineJson(real[0]));
    else { out.length = r4(real.reduce((n, x) => n + (polylineJson(x, 2).length as number), 0)); out.pieces = real.map((x) => polylineJson(x, 5)); out.note = `${real.length} separate pieces: not one path.`; }
    if (typeof exactLength === "number" && Number.isFinite(exactLength)) out.length = r4(exactLength); else out.length_note = "Measured along the drawn polyline: a little under the true length of a curved one.";
  }
  if (d.measure && typeof d.measure.value === "number") out.measured = { variable: d.measure.name, value: r4(d.measure.value), unit: d.measure.unit };
  return out;
}

/** A sketch frame's axes in world coordinates, compactly: unit vectors and origin to 3 decimals. */
export function frameAxes(f: { origin: Vec3; x: Vec3; y: Vec3; normal: Vec3 }): JsonObject {
  const r3 = (v: number): number => { const x = Math.round(v * 1000) / 1000; return Object.is(x, -0) ? 0 : x; };
  const v3 = (a: Vec3): number[] => [r3(a[0]), r3(a[1]), r3(a[2])];
  return { origin: v3(f.origin), x: v3(f.x), y: v3(f.y), normal: v3(f.normal) };
}

/**
 * The axes of every sketch an edit added or changed (`touched`), by the sketch's name, from the model as built:
 * what cad_edit_features reports under sketches.<name>.axes, so nobody has to guess which way a face sketch runs.
 */
export function sketchAxes(features: readonly { id: string; name: string; featureType: string }[], touched: readonly string[], built: readonly { featureId: string; frame: { origin: Vec3; x: Vec3; y: Vec3; normal: Vec3 } }[]): { [name: string]: JsonObject } {
  const out: { [name: string]: JsonObject } = {};
  for (const f of features) {
    if (f.featureType !== "sketch" || !touched.includes(f.id)) continue;
    const sk = built.find((x) => x.featureId === f.id);
    if (sk) out[f.name] = frameAxes(sk.frame);
  }
  return out;
}

/** A sketch as built: where its plane is in the model, and every curve's ends and length there. */
export function sketchPlacement(v: SketchView, limit = 60): JsonObject {
  const curves = v.curves.slice(0, limit).map((c): JsonObject => { const p = polylineJson(c.points, 2); return { entity: c.entity, ...(c.construction ? { construction: true } : {}), length: p.length as number, start: p.start as number[], end: p.end as number[], ...(p.closed ? { closed: true } : {}) }; });
  const out: JsonObject = { origin: v4(v.frame.origin), x: v4(v.frame.x), y: v4(v.frame.y), normal: v4(v.frame.normal), note: "Model space, millimetres: sketch (x, y) is origin + x * x_axis + y * y_axis. The curves give each entity's ends and length there.", curves };
  if (v.curves.length > limit) out.curves_note = `${v.curves.length - limit} more curves are not listed.`;
  if (v.points.length) out.points = v.points.slice(0, limit).map((p): JsonObject => ({ entity: p.entity, at: v4(p.position) }));
  return out;
}

// ---------------------------------------------------------------- what an edit changed

/** A stamp of a body that changes when its shape, name or look does: what an edit's result compares. */
export function bodyStamp(mesh: BodyMesh | undefined, said = ""): string {
  if (!mesh) return said + "|none";
  const P = mesh.positions; let h = 2166136261;
  for (let i = 0; i < P.length; i++) { h ^= Math.round(P[i] * 1e3) | 0; h = Math.imul(h, 16777619); }
  return `${said}|${P.length}|${mesh.faces.names.length}|${mesh.edges.names.length}|${mesh.bbox.map((v) => Math.round(v * 1e4)).join(",")}|${h >>> 0}`;
}

/** Which bodies an edit made or changed, which it removed and how many it left alone. */
export function bodyChanges(before: ReadonlyMap<string, { stamp: string; name: string }>, after: readonly { id: string; stamp: string }[]): { changed: string[]; removed: string[]; unchanged: number } {
  const now = new Set(after.map((b) => b.id));
  const changed = after.filter((b) => before.get(b.id)?.stamp !== b.stamp).map((b) => b.id);
  return { changed, removed: Array.from(before.entries()).filter(([id]) => !now.has(id)).map(([, b]) => b.name), unchanged: after.length - changed.length };
}
