// compare-read.mjs: is one read-back (CONTRACT.md section 3, readback.fs) the same as another?  Used on the
// fixtures by the FeatureScript tests and by the stand-in Onshape.  Edges come in any order and direction, a point on
// a face may be any point of it, a changed part may show other sides than the ones expected: all of that is equal.
//
//   sameRead(expected, actual, { data, places }) -> [] or a list of differences in words
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const TOL = 0.0006;   // mm: two numbers rounded to 0.0001, plus what an angle rounded to 1e-7 moves
const near = (a, b, tol = TOL) => Math.abs(a - b) <= tol;
const nearAll = (a, b, tol) => a.length === b.length && a.every((v, i) => near(v, b[i], tol));

/** The fixtures of this folder: [{ name, about, data, edits, read, places }]. */
export function fixtures() {
  const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures");
  return fs.readdirSync(dir).filter((f) => f.endsWith(".json")).sort().map((f) => JSON.parse(fs.readFileSync(path.join(dir, f), "utf8")));
}

const sameEdge = (a, b) => {
  if (a[0] !== b[0] || a.length !== b.length) return false;
  const p = a.slice(1), q = b.slice(1);
  if (a[0] === "C") return nearAll(p, q);
  if (a[0] === "S") { const back = []; for (let i = q.length - 2; i >= 0; i -= 2) back.push(q[i], q[i + 1]); return nearAll(p, q) || nearAll(p, back); }
  const ends = nearAll(p.slice(0, 4), q.slice(0, 4)) || nearAll(p.slice(0, 4), [q[2], q[3], q[0], q[1]]);
  return ends && (a[0] === "L" || nearAll(p.slice(4), q.slice(4)));
};
/** Edges of one list that the other does not have. */
function edgeDiff(want, got) {
  const left = got.slice(), missing = [];
  for (const e of want) { const i = left.findIndex((x) => sameEdge(e, x)); if (i < 0) missing.push(e); else left.splice(i, 1); }
  return { missing, extra: left };
}
/** Two faces [id, nx,ny,nz, px,py,pz] in one plane. */
const samePlane = (a, b) => {
  const n = a.slice(1, 4), m = b.slice(1, 4); if (!nearAll(n, m, 2e-6)) return false;
  return Math.abs([0, 1, 2].reduce((s, k) => s + n[k] * (a[4 + k] - b[4 + k]), 0)) <= TOL;
};
/** Where face `id` of a part is when the part stands at `place`. */
function faceAt(part, place, id, t) {
  const c = Math.cos(place.rot * Math.PI / 180), s = Math.sin(place.rot * Math.PI / 180), top = place.side === "top";
  const X = [c, s, 0], Y = top ? [-s, c, 0] : [s, -c, 0], Z = [0, 0, top ? 1 : -1], O = [place.x, place.y, top ? t : 0];
  const at = (u, v, w) => [0, 1, 2].map((k) => O[k] + u * X[k] + v * Y[k] + w * Z[k]);
  if (id === -1) return [id, ...Z, ...at(0, 0, part.h)];
  if (id === -2) return [id, ...Z.map((v) => -v), ...O];
  const b = part.edge[id]; if (!b) return null;   // a round side stands for the line between its ends
  const a = part.edge[(id + part.edge.length - 1) % part.edge.length], l = Math.hypot(b[0] - a[0], b[1] - a[1]), n = [(b[1] - a[1]) / l, -(b[0] - a[0]) / l];
  return [id, ...[0, 1, 2].map((k) => n[0] * X[k] + n[1] * Y[k]), ...at((a[0] + b[0]) / 2, (a[1] + b[1]) / 2, part.h / 2)];
}

/** The same for a part that stands in no place on the board: as `known` (three faces where they should be) moves it. */
function faceMoved(part, known, id, t) {
  const place = { x: part.x, y: part.y, rot: part.rot, side: part.side }, was = known.map((f) => faceAt(part, place, f[0], t)), dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2], det = (a, b, c) => a[0] * (b[1] * c[2] - b[2] * c[1]) - a[1] * (b[0] * c[2] - b[2] * c[0]) + a[2] * (b[0] * c[1] - b[1] * c[0]);
  const f = faceAt(part, place, id, t); if (!f || was.length < 3 || was.some((w) => !w)) return null;
  const solve = (rows, v) => { const d = det(...rows), col = (k) => rows.map((r, i) => r.map((x, j) => j === k ? v[i] : x)); return [0, 1, 2].map((k) => det(...col(k)) / d); };
  const N = was.map((w) => w.slice(1, 4)), M = known.map((w) => w.slice(1, 4)), R = [0, 1, 2].map((k) => solve(N, M.map((m) => m[k]))), turn = (p) => R.map((r) => dot(r, p));
  const move = solve(M, known.map((k, i) => dot(M[i], k.slice(4)) - dot(M[i], turn(was[i].slice(4))))); return [id, ...turn(f.slice(1, 4)), ...turn(f.slice(4)).map((v, k) => v + move[k])];
}

export function sameRead(want, got, { data = null, places = {} } = {}) {
  const out = [], say = (t) => out.push(t), js = JSON.stringify;
  if (!got || typeof got !== "object") return ["no read-back"];
  for (const k of ["v", "status", "seq"]) if (want[k] !== got[k]) say(`${k}: ${js(got[k])} instead of ${js(want[k])}`);
  const probs = (l) => (l || []).map((p) => p.k).sort().join(" | ");
  if ((want.problems || []).length !== (got.problems || []).length || probs(want.problems) !== probs(got.problems)) say(`problems: ${js(got.problems)} instead of ${js(want.problems)}`);
  if ((got.problems || []).some((p) => !p.t)) say("a problem without a sentence");
  // the board
  if (want.pcb.n !== got.pcb.n) say(`pcb.n: ${got.pcb.n} instead of ${want.pcb.n}`);
  if (want.pcb.n && !nearAll(want.pcb.z, got.pcb.z)) say(`pcb.z: ${js(got.pcb.z)} instead of ${js(want.pcb.z)}`);
  for (const f of ["top", "bottom"]) { const d = edgeDiff(want.pcb[f], got.pcb[f] || []); if (d.missing.length) say(`pcb.${f} lacks ${js(d.missing)}`); if (d.extra.length) say(`pcb.${f} has more: ${js(d.extra)}`); }
  for (const s of want.pcb.sides) { const g = (got.pcb.sides || []).filter((x) => x[0] === s[0]); if (!g.length) say(`pcb.sides lacks ${s[0]}`); else if (!g.some((x) => samePlane(s, x))) say(`pcb.sides ${s[0]}: ${js(g)} instead of ${js(s)}`); }
  for (const s of got.pcb.sides || []) if (!want.pcb.sides.some((x) => x[0] === s[0])) say(`pcb.sides has ${s[0]} more`);
  // the parts
  const parts = new Map((got.parts || []).map((p) => [p[0], p[1]]));
  if (parts.size !== (got.parts || []).length) say("a part is listed twice");
  for (const [key, exp] of want.parts) {
    const g = parts.get(key); parts.delete(key);
    if (g === undefined) { say(`part ${key} is missing`); continue; }
    if (exp === 0 || g === 0) { if (exp !== g) say(`part ${key}: ${js(g)} instead of ${js(exp)}`); continue; }
    const model = data && data.parts.find((p) => p.key === key), place = places[key];
    if (g.length < 3 && exp.length === 3) say(`part ${key}: ${g.length} faces are not enough`);
    for (const f of g) { const e = exp.find((x) => x[0] === f[0]) || (model && (place ? faceAt(model, place, f[0], data.pcb.t) : faceMoved(model, exp, f[0], data.pcb.t))); if (!e) say(`part ${key}: face ${f[0]} was not expected`); else if (!samePlane(e, f)) say(`part ${key} face ${f[0]}: ${js(f)} instead of ${js(e)}`); }
  }
  for (const k of parts.keys()) say(`part ${k} should not be there`);
  // keep-outs and other bodies
  const ks = (got.keepouts || []).slice();
  for (const e of want.keepouts) {
    const i = ks.findIndex((x) => x.k === e.k && (e.k || x.id === e.id)); if (i < 0) { say(`keep-out ${e.k || e.id} is missing`); continue; }
    const g = ks.splice(i, 1)[0];
    if (!!e.same !== !!g.same) { say(`keep-out ${e.k || e.id}: ${js(g)} instead of ${js(e)}`); continue; }
    if (e.same) continue;
    if (e.name !== g.name || e.kind !== g.kind) say(`keep-out ${e.k || e.id}: ${g.name}/${g.kind} instead of ${e.name}/${e.kind}`);
    if (!nearAll(e.z, g.z || [])) say(`keep-out ${e.k || e.id} z: ${js(g.z)} instead of ${js(e.z)}`);
    const d = edgeDiff(e.edge, g.edge || []); if (d.missing.length || d.extra.length) say(`keep-out ${e.k || e.id} edge: lacks ${js(d.missing)}, has more ${js(d.extra)}`);
  }
  for (const k of ks) say(`keep-out ${k.k || k.id} should not be there`);
  const os = (got.others || []).slice();
  for (const e of want.others) { const i = os.findIndex((x) => nearAll(e.box, x.box, 0.01)); if (i < 0) say(`no other body with the box ${js(e.box)}`); else { if (!os[i].id) say("an other body without an id"); os.splice(i, 1); } }
  for (const o of os) say(`other body ${js(o)} should not be there`);
  return out;
}
