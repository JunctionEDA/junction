// A stand-in for Onshape: its REST API, its sign-in pages, its webhooks, and a small geometry model behind them, so
// that the Onshape link can be tested without an Onshape account (and without using up anybody's yearly calls).
//
//   node scripts/fake-onshape.mjs [--port 8130] [--free] [--stale-imports] [--limit 2500] [--register-late] [--fs] [--quiet]
//
// Start the Junction server with KC_ONSHAPE_TEST_BASE=http://127.0.0.1:8130 and use these API keys:
//   Ada     access  fakeAccessAda      secret  fakeSecretAda       (Professional: private documents)
//   Fred    access  fakeAccessFred     secret  fakeSecretFred      (Free: public documents only, a private one is a 409)
//   Rita    access  fakeAccessRita     secret  fakeSecretRita      (keys that may only read: every write is a 403)
// (--free makes Ada's plan Free as well.)  OAuth: any client id and secret; the address of this server stands for both
// cad.onshape.com and oauth.onshape.com.
//
// It is strict on purpose.  What Onshape's documentation, or the two open-source clients that work against the real
// thing, say is refused is refused here the same way: a call without an API version, `queries` as a list, a feature
// without its btType, a parameter left out (the feature is added but reports ERROR), a file under the wrong form field,
// ids that do not exist, a JSON body without its content type.  Every write gives the workspace and the tab a new
// microversion, and a Feature Studio that imports a file tab follows it (--stale-imports: it does not).
//
// The model: a Part Studio with Junction's board feature is rebuilt from the JSON tab the Feature Studio imports, then
// the edits made through /__test/edit are applied, as features after it, and the read-back script gets the answer that
// server/onshape/readback.fs gives (mm, studio frame).  Outlines keep true arcs.
//
// Test controls, JSON in and out, never counted (see `controls` below for all):
//   POST /__test/reset
//   GET  /__test/state                 everything: documents, tabs, edits, webhooks, accounts with their calls
//   GET  /__test/calls                 [{ method, path, status, counted, user, body }]    POST /__test/calls/clear
//   GET  /__test/read[?doc=]           the read-back as Junction would get it now        GET /__test/data[?doc=]  the JSON tab
//   GET  /__test/look[?doc=]           where every part, hole and keep-out is now, in plain numbers, and the board's area and box
//   POST /__test/edit { op, … }        somebody works in Onshape (the edits of server/onshape/test/fixtures, and a few more).  mm, degrees, studio
//                                      frame.  `key` is a Junction key, "U1", "BOARD" or "*" (everything):
//        { op:"transform", key, dx, dy, dz, rotZ, rotX, flip, about:[x,y] }   a Transform: the same movement whatever the board does later
//                                      (without `about` it turns about where the part's origin is now; rotX: about the part's own X axis)
//        { op:"movePart", key, dx, dy, rot, flip }      Junction's own feature: turns about the part's own origin, wherever that is later
//        { op:"pin", key, x, y, rot, side }             held at a fixed place (mated to something that does not move)
//        { op:"delete", key }   { op:"thickness", t }   { op:"fillet", corners:[[x,y]…], r }   { op:"fill", key | x, y }
//        { op:"cut"|"add", poly | edge | rect:[x0,y0,x1,y1] | circle:[cx,cy,r], depth, from:"top"|"bottom" }   { op:"hole", x, y, d, depth }
//        { op:"keepout", name, kind, poly|edge|rect|circle, side, height | z0, z1 }
//        { op:"box", min:[x,y,z], max, name }   { op:"prism", poly, holes, z0, z1, name }      bodies of the person (the enclosure)
//        { op:"noBoard" }   { op:"secondBoard" }   { op:"fail", text }            the board feature gone, twice, broken
//      and on the edits themselves: { undo:true } { remove:id } { suppress:id } { unsuppress:id } { clear:true }
//      -> { id, read }.  Fires the webhooks as a real edit does.
//   POST /__test/assemble { doc, studio, assembly, x, y, z, rotZ, rotX }  a whole Part Studio put into an assembly (without: each one where it was modelled); { clear:true }
//   POST /__test/tab { doc, do:"delete"|"rename", tab:"data"|"features"|"studio"|id, name }    POST /__test/document { doc, do:"delete"|"share"|"unshare", user, role }
//   POST /__test/user { login, name, plan, limit, used, scope }  -> { accessKey, secretKey }   (again for the same login: changes it)
//   POST /__test/revoke { login }                       its keys and tokens stop working (401)
//   POST /__test/next { status, retryAfter, drop, delayMs, count, match, message }   what the next matching calls get
//   POST /__test/webhooks { mode:"normal"|"twice"|"shuffle"|"off", delayMs, register:"first"|"late" }     POST /__test/fire { doc }
//   POST /__test/translations { polls, fail, unit:"mm"|"m", redirect }          POST /__test/oauth { mode:"auto"|"page"|"deny", user, expiresIn }
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const hex = () => crypto.randomBytes(12).toString('hex');
const featureId = () => 'F' + crypto.randomBytes(12).toString('base64').replace(/[+/=]/g, 'x') + '_0';
const FS_VERSION = 2960;

// ================================================================ plane geometry with true arcs
// A region is a list of edges with the inside on their left: a line { a, b } or an arc { c, r, a0, sw } (sw: signed
// sweep, a whole turn for a circle).  `src` is the number of the outline's edge it came from.

const TAU = 2 * Math.PI, EPS = 1e-6;
const r4 = (v) => { const x = Math.round(v * 1e4) / 1e4; return x === 0 ? 0 : x; };
const mod = (a) => ((a % TAU) + TAU) % TAU;
const dist = (p, q) => Math.hypot(p[0] - q[0], p[1] - q[1]);
const cross2 = (p, q) => p[0] * q[1] - p[1] * q[0];
const isCircle = (e) => !!e.c && Math.abs(Math.abs(e.sw) - TAU) < 1e-9;
const at = (e, u) => e.c ? [e.c[0] + e.r * Math.cos(e.a0 + e.sw * u), e.c[1] + e.r * Math.sin(e.a0 + e.sw * u)] : [e.a[0] + (e.b[0] - e.a[0]) * u, e.a[1] + (e.b[1] - e.a[1]) * u];
const heading = (e, u) => { if (e.c) { const a = e.a0 + e.sw * u, s = Math.sign(e.sw); return [-Math.sin(a) * s, Math.cos(a) * s]; } const l = dist(e.a, e.b) || 1; return [(e.b[0] - e.a[0]) / l, (e.b[1] - e.a[1]) / l]; };
const lengthOf = (e) => e.c ? Math.abs(e.sw) * e.r : dist(e.a, e.b);
const piece = (e, u, v) => e.c ? { ...e, a0: e.a0 + e.sw * u, sw: e.sw * (v - u) } : { ...e, a: at(e, u), b: at(e, v) };
const turned = (e) => e.c ? { ...e, a0: e.a0 + e.sw, sw: -e.sw } : { ...e, a: e.b, b: e.a };

function arcThrough(a, m, b, src) {
  const d = 2 * (a[0] * (m[1] - b[1]) + m[0] * (b[1] - a[1]) + b[0] * (a[1] - m[1]));
  if (Math.abs(d) < 1e-9) return { a, b, src };
  const A = a[0] ** 2 + a[1] ** 2, M = m[0] ** 2 + m[1] ** 2, B = b[0] ** 2 + b[1] ** 2;
  const c = [(A * (m[1] - b[1]) + M * (b[1] - a[1]) + B * (a[1] - m[1])) / d, (A * (b[0] - m[0]) + M * (a[0] - b[0]) + B * (m[0] - a[0])) / d];
  const ang = (p) => Math.atan2(p[1] - c[1], p[0] - c[0]), a0 = ang(a);
  let sw = mod(ang(b) - a0); if (mod(ang(m) - a0) > sw) sw -= TAU;
  return { c, r: dist(a, c), a0, sw, src };
}
/** Where on an edge a point lies (0..1); null when it is not on it. */
function whereOn(e, p, tol = EPS) {
  if (!e.c) {
    const l = dist(e.a, e.b); if (l < 1e-12) return dist(e.a, p) <= tol ? 0 : null;
    const u = ((p[0] - e.a[0]) * (e.b[0] - e.a[0]) + (p[1] - e.a[1]) * (e.b[1] - e.a[1])) / (l * l);
    if (u < -tol / l || u > 1 + tol / l) return null; const v = Math.max(0, Math.min(1, u));
    return dist(at(e, v), p) <= tol ? v : null;
  }
  if (Math.abs(dist(p, e.c) - e.r) > tol) return null;
  const a = Math.atan2(p[1] - e.c[1], p[0] - e.c[0]), s = Math.abs(e.sw); let d = e.sw > 0 ? mod(a - e.a0) : mod(e.a0 - a);
  if (d > s) { if (d - s <= tol / e.r) d = s; else if (TAU - d <= tol / e.r) d = 0; else return null; }
  return d / s;
}
/** The points where two edges meet; for edges that run along each other, the ends of the shared stretch. */
function meet(e, f) {
  const out = [];
  if (!e.c && !f.c) {
    const d = [e.b[0] - e.a[0], e.b[1] - e.a[1]], g = [f.b[0] - f.a[0], f.b[1] - f.a[1]], det = cross2(d, g);
    if (Math.abs(det) > 1e-12 * (1 + Math.hypot(...d) * Math.hypot(...g))) { const u = cross2([f.a[0] - e.a[0], f.a[1] - e.a[1]], g) / det; out.push(at(e, u)); }
  } else if (e.c && f.c) {
    const D = dist(e.c, f.c);
    if (D > 1e-9 && D <= e.r + f.r + EPS && D >= Math.abs(e.r - f.r) - EPS) {
      const x = (D * D + e.r * e.r - f.r * f.r) / (2 * D), h = Math.sqrt(Math.max(0, e.r * e.r - x * x)), ux = (f.c[0] - e.c[0]) / D, uy = (f.c[1] - e.c[1]) / D;
      out.push([e.c[0] + ux * x - uy * h, e.c[1] + uy * x + ux * h], [e.c[0] + ux * x + uy * h, e.c[1] + uy * x - ux * h]);
    }
  } else {
    const l = e.c ? f : e, k = e.c ? e : f, L = dist(l.a, l.b) || 1, d = [(l.b[0] - l.a[0]) / L, (l.b[1] - l.a[1]) / L], q = [l.a[0] - k.c[0], l.a[1] - k.c[1]];
    const b = q[0] * d[0] + q[1] * d[1], disc = b * b - (q[0] ** 2 + q[1] ** 2 - k.r ** 2);
    if (disc > -1e-9) { const s = Math.sqrt(Math.max(0, disc)); for (const t of [-b - s, -b + s]) out.push([l.a[0] + d[0] * t, l.a[1] + d[1] * t]); }
  }
  if (!isCircle(e)) out.push(at(e, 0), at(e, 1)); if (!isCircle(f)) out.push(at(f, 0), at(f, 1));
  return out.filter((p) => whereOn(e, p, 1e-5) !== null && whereOn(f, p, 1e-5) !== null);
}
/** How often the edges go round a point (0 = outside). */
function winding(E, p) {
  let w = 0;
  for (const th of [0.7391, 2.1137, 4.0193]) {
    const d = [Math.cos(th), Math.sin(th)]; let bad = false; w = 0;
    for (const e of E) {
      if (!e.c) {
        const g = [e.b[0] - e.a[0], e.b[1] - e.a[1]], q = [e.a[0] - p[0], e.a[1] - p[1]], det = cross2(d, g); if (Math.abs(det) < 1e-14) continue;
        const s = cross2(q, g) / det, u = cross2(q, d) / det; if (s <= 0 || u < -1e-9 || u > 1 + 1e-9) continue;
        if (u < 1e-9 || u > 1 - 1e-9) { bad = true; break; } w += det > 0 ? 1 : -1;
      } else {
        const q = [p[0] - e.c[0], p[1] - e.c[1]], b = q[0] * d[0] + q[1] * d[1], disc = b * b - (q[0] ** 2 + q[1] ** 2 - e.r ** 2); if (disc <= 0) continue;
        for (const s of [-b - Math.sqrt(disc), -b + Math.sqrt(disc)]) {
          if (s <= 0) continue; const a = Math.atan2(q[1] + s * d[1], q[0] + s * d[0]), k = e.sw > 0 ? mod(a - e.a0) : mod(e.a0 - a), full = Math.abs(e.sw);
          if (!isCircle(e) && (k < 1e-9 || Math.abs(k - full) < 1e-9 || TAU - k < 1e-9)) { bad = true; break; }
          if (k <= full) w += cross2(d, [-Math.sin(a) * Math.sign(e.sw), Math.cos(a) * Math.sign(e.sw)]) > 0 ? 1 : -1;
        }
        if (bad) break;
      }
    }
    if (!bad) return w;
  }
  return w;
}
/** A minus B ("cut") or A with B ("add"), exactly: arcs stay arcs. */
function combine(A, B, op) {
  const split = (e, others) => {
    const l = lengthOf(e), us = [0, 1]; for (const f of others) for (const p of meet(e, f)) { const u = whereOn(e, p, 1e-5); if (u !== null) us.push(u); }
    us.sort((x, y) => x - y); const cut = us.filter((u, i) => i === 0 || (u - us[i - 1]) * l > 1e-5); if (cut[cut.length - 1] !== 1) cut[cut.length - 1] = 1;
    return cut.slice(1).map((v, i) => [cut[i], v]);
  };
  const along = (pc, others) => { const m = at(pc, 0.5), h = heading(pc, 0.5); for (const f of others) { const u = whereOn(f, m, 1e-5); if (u === null) continue; const g = heading(f, u), k = h[0] * g[0] + h[1] * g[1]; if (Math.abs(k) > 1 - 1e-6) return k > 0 ? 1 : -1; } return 0; };
  const joined = (e, spans) => {                       // pieces of one edge that follow on are one edge again
    const out = []; for (const s of spans) { const l = out[out.length - 1]; if (l && Math.abs(l[1] - s[0]) < 1e-12) l[1] = s[1]; else out.push(s.slice()); }
    if (isCircle(e) && out.length > 1 && out[0][0] === 0 && out[out.length - 1][1] === 1) { const last = out.pop(); out[0] = [last[0] - 1, out[0][1]]; }
    return out.map(([u, v]) => (u === 0 && v === 1 ? e : piece(e, u, v)));
  };
  const keep = [];
  for (const e of A) keep.push(...joined(e, split(e, B).filter(([u, v]) => { const pc = piece(e, u, v), k = along(pc, B); if (k) return op === 'cut' ? k < 0 : k > 0; return winding(B, at(pc, 0.5)) === 0; })));
  for (const e of B) {
    const spans = split(e, A).filter(([u, v]) => { const pc = piece(e, u, v); if (along(pc, A)) return false; const inside = winding(A, at(pc, 0.5)) !== 0; return op === 'cut' ? inside : !inside; });
    keep.push(...joined(e, spans).map((x) => ({ ...(op === 'cut' ? turned(x) : x), src: undefined })));
  }
  return keep;
}
const areaOf = (E) => { let a = 0; for (const e of E) a += e.c ? (e.r * e.r * e.sw + e.r * (e.c[0] * (Math.sin(e.a0 + e.sw) - Math.sin(e.a0)) - e.c[1] * (Math.cos(e.a0 + e.sw) - Math.cos(e.a0)))) / 2 : cross2(e.a, e.b) / 2; return a; };
/** The closed loops the edges make. */
function loopsOf(E) {
  const left = new Set(E), loops = [];
  while (left.size) {
    const first = left.values().next().value; left.delete(first); const loop = [first]; if (isCircle(first)) { loops.push(loop); continue; }
    for (let end = at(first, 1); dist(end, at(first, 0)) > 1e-4;) { const nx = [...left].find((e) => !isCircle(e) && dist(at(e, 0), end) < 1e-4); if (!nx) break; left.delete(nx); loop.push(nx); end = at(nx, 1); }
    loops.push(loop);
  }
  return loops;
}
/** A closed loop as the JSON tab writes it (`edge` or `circle`), or as a test gives it (poly, rect, circle). */
function region(o) {
  if (o.circle) return [{ c: [o.circle[0], o.circle[1]], r: o.circle[2], a0: 0, sw: TAU, src: 0 }];
  let E;
  if (o.rect) { const [x0, y0, x1, y1] = o.rect; E = region({ poly: [[x0, y0], [x1, y0], [x1, y1], [x0, y1]] }); }
  else {
    const L = o.edge || o.poly; if (!Array.isArray(L) || L.length < 2) throw new Error('no closed outline');
    let p = L[L.length - 1].slice(0, 2); E = L.map((s, i) => { const b = s.slice(0, 2), e = s.length >= 4 ? arcThrough(p, s.slice(2, 4), b, i) : { a: p, b, src: i }; p = b; return e; }).filter((e) => lengthOf(e) > 1e-9);
  }
  return areaOf(E) < 0 ? E.map(turned).reverse() : E;
}
const crossesItself = (E) => { for (let i = 0; i < E.length; i++) for (let j = i + 1; j < E.length; j++) for (const p of meet(E[i], E[j])) { const u = whereOn(E[i], p, 1e-5), v = whereOn(E[j], p, 1e-5), l = lengthOf(E[i]), m = lengthOf(E[j]); if ((u * l > 1e-4 && (1 - u) * l > 1e-4) || (v * m > 1e-4 && (1 - v) * m > 1e-4)) return true; } return Math.abs(areaOf(E)) < 1e-6; };
/** Points along a loop (arcs in steps of 7.5 degrees), for the STEP file. */
const pointsOf = (loop) => loop.flatMap((e) => { const n = e.c ? Math.max(1, Math.ceil(Math.abs(e.sw) / (Math.PI / 24))) : 1; return Array.from({ length: n }, (_, i) => at(e, i / n)); });

// ================================================================ places in space: { R: rows of a 3x3 matrix, t }
const rad = (d) => d * Math.PI / 180;
const mul = (A, B) => A.map((r) => [0, 1, 2].map((j) => r[0] * B[0][j] + r[1] * B[1][j] + r[2] * B[2][j]));
const vec = (R, v) => R.map((r) => r[0] * v[0] + r[1] * v[1] + r[2] * v[2]);
const then = (P, T) => ({ R: mul(T.R, P.R), t: vec(T.R, P.t).map((v, i) => v + T.t[i]) });       // P first, then T
const I3 = [[1, 0, 0], [0, 1, 0], [0, 0, 1]];
const shift = (dx = 0, dy = 0, dz = 0) => ({ R: I3, t: [dx, dy, dz] });
const turnZ = (deg, [x, y]) => { const c = Math.cos(rad(deg)), s = Math.sin(rad(deg)); return { R: [[c, -s, 0], [s, c, 0], [0, 0, 1]], t: [x - c * x + s * y, y - s * x - c * y, 0] }; };
/** A turn about a line through `o` along the unit vector `k`. */
const turnAbout = (deg, k, o) => { const c = Math.cos(rad(deg)), s = Math.sin(rad(deg)), [x, y, z] = k, v = 1 - c, R = [[c + x * x * v, x * y * v - z * s, x * z * v + y * s], [y * x * v + z * s, c + y * y * v, y * z * v - x * s], [z * x * v - y * s, z * y * v + x * s, c + z * z * v]], m = vec(R, o); return { R, t: o.map((q, i) => q - m[i]) }; };
/** A part's frame on the board (section 1 of the contract). */
const placement = (x, y, rot, side, t) => { const c = Math.cos(rad(rot)), s = Math.sin(rad(rot)); return side === 'bottom' ? { R: [[c, s, 0], [s, -c, 0], [0, 0, -1]], t: [x, y, 0] } : { R: [[c, -s, 0], [s, c, 0], [0, 0, 1]], t: [x, y, t] }; };
const samePlace = (P, Q) => P.t.every((v, i) => Math.abs(v - Q.t[i]) < 1e-6) && P.R.every((r, i) => r.every((v, j) => Math.abs(v - Q.R[i][j]) < 1e-8));
const inPlane = (T) => Math.abs(T.R[2][2] - 1) < 1e-9;                                               // no tilt: a move in the board plane (and up or down)
const planeMove = (e, T) => { const m = (p) => { const q = vec(T.R, [p[0], p[1], 0]); return [q[0] + T.t[0], q[1] + T.t[1]]; }; return e.c ? { ...e, c: m(e.c), a0: e.a0 + Math.atan2(T.R[1][0], T.R[0][0]) } : { ...e, a: m(e.a), b: m(e.b) }; };

// ================================================================ the model: the board feature, then what people did after it

/** What is in the Part Studio: built from the JSON tab, then the edits in turn. */
export function buildModel(data, edits = []) {
  const M = { seq: data && data.seq !== undefined ? data.seq : null, status: 'ok', problems: [], board: null, parts: new Map(), keepouts: [], others: [] };
  const fail = (t) => { M.status = 'error'; M.problems.push({ k: '', t }); return M; };
  if (!data || typeof data !== 'object') return fail('The data file could not be read');
  if (data.format !== 'junction-board/1') return fail(`The data file has a format this feature does not know (${data.format}). Update Junction.`);
  const broken = edits.find((e) => e.op === 'fail' && !e.suppressed); if (broken) return fail(broken.text || 'The board feature failed');
  const t = data.pcb ? data.pcb.t : 1.6; let nid = 0; const partId = () => 'J' + String.fromCharCode(72 + Math.floor(nid / 26) % 18, 65 + nid++ % 26);
  const outlined = !!data.pcb && (Array.isArray(data.pcb.circle) || (data.pcb.edge || []).length > 0);
  if (edits.some((e) => e.op === 'noBoard' && !e.suppressed)) { M.status = 'missing'; M.seq = 0; edits = edits.filter((e) => e.op === 'box' || e.op === 'prism'); data = { parts: [], keepouts: [] }; }
  if (edits.some((e) => e.op === 'secondBoard' && !e.suppressed)) M.problems.push({ k: '', t: 'There are two Junction boards in this Part Studio: the first one counts' });
  if (outlined && data.pcb) {
    try {
      let E = region(data.pcb); if (crossesItself(E)) throw new Error('the outline crosses itself');
      for (const c of data.cutouts || []) { try { E = combine(E, region(c), 'cut'); } catch (e) { M.problems.push({ k: c.key, t: `${c.key}: ${e.message}` }); } }
      for (const h of data.holes || []) { if (h.d > 0) E = combine(E, region({ circle: [h.x, h.y, h.d / 2] }), 'cut'); else M.problems.push({ k: h.key, t: `${h.name}: a hole needs a diameter` }); }
      M.board = { id: partId(), name: data.board, z: [0, t], top: E, bottom: E, tilt: null, sideOf: new Map(region(data.pcb).filter((e) => !e.c).map((e) => [e.src, true])) };
    } catch (e) { return fail(`The board outline could not be made: ${e.message}`); }
  }
  for (const p of data.parts || []) {
    let E; try { E = region(p); if (crossesItself(E)) throw 0; } catch { M.problems.push({ k: p.key, t: `${p.name}: its outline could not be made` }); continue; }
    if (!(p.h > 0)) { M.problems.push({ k: p.key, t: `${p.name}: it has no height` }); continue; }
    const base = placement(p.x, p.y, p.rot || 0, p.side, t); M.parts.set(p.key, { id: partId(), key: p.key, name: p.name, h: p.h, E, base, place: base });
  }
  for (const k of data.keepouts || []) { try { const E = region(k); if (crossesItself(E)) throw 0; M.keepouts.push({ id: partId(), k: k.key, name: k.name, kind: k.kind, z: [k.z0, k.z1], E, same: true }); } catch { M.problems.push({ k: k.key, t: `${k.name}: its outline could not be made` }); } }

  const partsFor = (key) => [...M.parts.values()].filter((p) => key === '*' || p.key === key || p.name === key);
  for (const ed of edits) {
    if (ed.suppressed) continue; const B = M.board;
    const moveBoard = (T) => { if (!B) return; if (!inPlane(T)) { B.tilt = B.tilt ? then(B.tilt, T) : T; return; } B.top = B.top.map((e) => planeMove(e, T)); B.bottom = B.bottom.map((e) => planeMove(e, T)); B.z = B.z.map((z) => z + T.t[2]); B.moved = true; };
    const moveKeepouts = (key, T) => { for (const k of M.keepouts) if (key === '*' || k.k === key || k.name === key) { k.E = k.E.map((e) => planeMove(e, T)); k.z = k.z.map((z) => z + T.t[2]); k.same = false; } };
    if (ed.op === 'transform' || ed.op === 'movePart') {
      const about = Array.isArray(ed.about) ? ed.about : null, rotZ = ed.rotZ || ed.rot || 0;
      for (const p of partsFor(ed.key)) {
        const o = p.place.t, X = p.place.R.map((r) => r[0]);
        if (ed.flip) p.place = then(p.place, turnAbout(180, X, [o[0], o[1], t / 2]));   // over to the other side of the board
        if (ed.rotX) p.place = then(p.place, turnAbout(ed.rotX, X, about ? [...about, 0] : o));
        p.place = then(then(p.place, turnZ(rotZ, ed.op === 'movePart' ? p.place.t : about || ed.from || (ed.key === '*' ? [0, 0] : p.place.t))), shift(ed.dx, ed.dy, ed.dz));
      }
      const T = then(then(ed.rotX ? turnAbout(ed.rotX, [1, 0, 0], [0, 0, 0]) : shift(), turnZ(rotZ, about || ed.from || [0, 0])), shift(ed.dx, ed.dy, ed.dz));
      if (ed.key === '*' || ed.key === 'BOARD') moveBoard(T); if (inPlane(T)) moveKeepouts(ed.key, T);
    } else if (ed.op === 'pin') {
      for (const p of partsFor(ed.key)) p.place = placement(ed.x, ed.y, ed.rot || 0, ed.side || (p.place.R[2][2] < 0 ? 'bottom' : 'top'), t);
    } else if (ed.op === 'delete') {
      if (ed.key === 'BOARD' || ed.key === '*') M.board = null;
      for (const p of partsFor(ed.key)) M.parts.delete(p.key); M.keepouts = M.keepouts.filter((k) => !(ed.key === '*' || k.k === ed.key || k.name === ed.key));
    } else if (ed.op === 'keepout') {
      const high = ed.height || 10, z = ed.z0 !== undefined ? [ed.z0, ed.z1 ?? ed.z0 + high] : ed.side === 'bottom' ? [-high, 0] : [t, t + high]; M.keepouts.push({ id: partId(), k: '', fid: ed.id, name: ed.name || 'Keep-out', kind: ed.kind || 'component', z, E: region(ed) });
    } else if (ed.op === 'box') { const b = ed.box || [...ed.min, ...ed.max]; M.others.push({ id: partId(), name: ed.name || 'Part 1', box: b, E: region({ rect: [b[0], b[1], b[3], b[4]] }), z: [b[2], b[5]] }); }
    else if (ed.op === 'prism') { let E = region(ed); for (const h of ed.holes || []) E = combine(E, region(Array.isArray(h) ? { poly: h } : h), 'cut'); const P = pointsOf(E), xs = P.map((p) => p[0]), ys = P.map((p) => p[1]); M.others.push({ id: partId(), name: ed.name || 'Part 1', E, z: [ed.z0, ed.z1], box: [Math.min(...xs), Math.min(...ys), ed.z0, Math.max(...xs), Math.max(...ys), ed.z1] }); }
    else if (!B) continue;
    else if (ed.op === 'thickness') B.z = [B.z[0], B.z[0] + ed.t];
    else if (ed.op === 'cut' || ed.op === 'add' || ed.op === 'hole') {
      const R = region(ed.op === 'hole' ? { circle: [ed.x, ed.y, ed.d / 2] } : ed), op = ed.op === 'add' ? 'add' : 'cut', deep = !(ed.depth > 0 && ed.depth < B.z[1] - B.z[0]), low = ed.from === 'bottom';
      if (deep || !low) B.top = combine(B.top, R, op); if (deep || low) B.bottom = combine(B.bottom, R, op);
    } else if (ed.op === 'fill') {
      const it = ed.key && [...(data.holes || []).map((h) => ({ key: h.key, name: h.name, circle: [h.x, h.y, h.d / 2] })), ...(data.cutouts || [])].find((x) => x.key === ed.key || x.name === ed.key), mark = it && at(region(it)[0], 0.5);
      const isIt = (l) => (it ? l.some((e) => whereOn(e, mark, 1e-4) !== null) : winding(l, [ed.x, ed.y]) !== 0), fill = (E) => { const gone = new Set(loopsOf(E).filter((l) => areaOf(l) < 0 && isIt(l)).flat()); return E.filter((e) => !gone.has(e)); };
      B.top = fill(B.top); B.bottom = fill(B.bottom);
    } else if (ed.op === 'fillet') {
      const round = (E, v) => {
        const i = E.findIndex((e) => !e.c && dist(e.b, v) < 0.01), j = E.findIndex((e) => !e.c && dist(e.a, v) < 0.01); if (i < 0 || j < 0) return E;
        const u = heading(E[i], 1), w = heading(E[j], 0), k = cross2(u, w), half = Math.atan2(Math.abs(k), u[0] * w[0] + u[1] * w[1]) / 2, d = ed.r * Math.tan(half);
        const p = [v[0] - u[0] * d, v[1] - u[1] * d], q = [v[0] + w[0] * d, v[1] + w[1] * d], s = k > 0 ? 1 : -1, c = [p[0] - u[1] * ed.r * s, p[1] + u[0] * ed.r * s];
        const out = E.slice(); out[i] = { ...E[i], b: p }; out[j] = { ...E[j], a: q }; out.push({ c, r: ed.r, a0: Math.atan2(p[1] - c[1], p[0] - c[0]), sw: s * 2 * half }); return out;
      };
      for (const v of ed.corners || []) { B.top = round(B.top, v); B.bottom = round(B.bottom, v); }
    }
  }
  return M;
}

/** Edits that the real feature's runner does not know: the model answers when there is one of them. */
const MODEL_ONLY = ['fail', 'pin', 'prism'];
/** The edits in the words of the real feature's runner (onshape/test/fs-run.mjs): keys for names, a polygon for a rectangle.
 *  One on a part that is not there any more is left out: in Onshape that feature turns red and the others go on. */
function forRunner(edits, data) {
  const all = [...(data.parts || []), ...(data.holes || []), ...(data.keepouts || []), ...(data.cutouts || [])], out = [];
  edits.forEach((ed, i) => {
    const e = { ...ed }, it = all.find((x) => x.key === ed.key) || all.find((x) => x.name && x.name === ed.key); if (ed.suppressed || (ed.key && !it && !['*', 'BOARD'].includes(ed.key))) return;
    if (it) e.key = it.key; if (ed.rect) { const [a, b, c, d] = ed.rect; e.poly = [[a, b], [c, b], [c, d], [a, d]]; delete e.rect; } if (ed.from && ed.op === 'transform') { e.about = ed.from; delete e.from; }
    out.push(ed.op === 'keepout' ? { id: `FKeepOut${i}`, name: 'Keep-out', kind: 'component', height: 10, ...e } : e);
  });
  return out;
}

const edgeOut = (e) => { if (!e.c) return ['L', r4(e.a[0]), r4(e.a[1]), r4(e.b[0]), r4(e.b[1])]; if (isCircle(e)) return ['C', r4(e.c[0]), r4(e.c[1]), r4(e.r)]; const p = at(e, 0), q = at(e, 1), m = at(e, 0.5); return ['A', r4(p[0]), r4(p[1]), r4(q[0]), r4(q[1]), r4(m[0]), r4(m[1])]; };
/** Edges in no particular order or direction, as a geometry kernel gives them (but the same every time). */
const jumbled = (E) => E.map((e, i) => { const h = crypto.createHash('sha1').update(JSON.stringify(edgeOut(e)) + i).digest(); return { k: h.readUInt32BE(0), e: h[4] & 1 && !isCircle(e) ? turned(e) : e }; }).sort((a, b) => a.k - b.k).map((x) => edgeOut(x.e));
const r7 = (v) => { const x = Math.round(v * 1e7) / 1e7; return x === 0 ? 0 : x; };
const face = (n, N, P) => [n, ...N.map(r7), ...P.map(r4)];

/** The answer of readback.fs (section 3 of the contract). */
export function readBack(M) {
  const out = { v: 1, seq: M.seq, status: M.status, problems: M.problems, pcb: { n: 0, z: [0, 0], top: [], bottom: [], sides: [] }, parts: [], keepouts: [], others: [] };
  if (M.status === 'error') return out;
  const B = M.board;
  if (B) {
    const outer = (E) => loopsOf(E).filter((l) => areaOf(l) > 0).length, sides = [], seen = new Set(), mid = (B.z[0] + B.z[1]) / 2;
    for (const e of B.top) {
      if (e.src === undefined || e.c || seen.has(e.src)) continue; seen.add(e.src);
      const h = heading(e, 0.5), m = at(e, 0.5); let N = [h[1], -h[0], 0], P = [m[0], m[1], mid]; if (B.tilt) { N = vec(B.tilt.R, N); P = vec(B.tilt.R, P).map((v, i) => v + B.tilt.t[i]); }
      sides.push(face(e.src, N, P));
    }
    sides.sort((a, b) => a[0] - b[0]);
    out.pcb = { n: Math.min(outer(B.top), outer(B.bottom)), z: B.z.map(r4), top: B.tilt ? [] : jumbled(B.top), bottom: B.tilt ? [] : jumbled(B.bottom), sides: sides.slice(0, 12) };
  }
  for (const p of M.parts.values()) {
    if (samePlace(p.place, p.base)) { out.parts.push([p.key, 0]); continue; }
    const put = (v) => vec(p.place.R, v).map((x, i) => x + p.place.t[i]), F = [], c = at(p.E[0], 0.5);
    F.push(face(-1, vec(p.place.R, [0, 0, 1]), put([c[0], c[1], p.h])));
    // The longest flat sides first, the second not parallel to the first; a round side stands for the line between its ends.
    let first = null; const flat = p.E.filter((e) => !e.c).sort((a, b) => lengthOf(b) - lengthOf(a)), round = p.E.filter((e) => e.c && !isCircle(e)).map((e) => ({ src: e.src, a: at(e, 0), b: at(e, 1) }));
    for (const e of [...flat, ...round]) {
      const h = heading(e, 0.5), m = at(e, 0.5); if (first && Math.abs(cross2(first, h)) < 0.17) continue; F.push(face(e.src, vec(p.place.R, [h[1], -h[0], 0]), put([m[0], m[1], p.h / 2]))); if (first) break; first = h;
    }
    out.parts.push([p.key, F]);
  }
  for (const k of M.keepouts) out.keepouts.push(k.k && k.same ? { k: k.k, same: 1 } : { k: k.k, ...(k.fid ? { id: k.fid } : {}), name: k.name, kind: k.kind, z: k.z.map(r4), edge: jumbled(k.E) });
  for (const o of M.others.slice(0, 50)) out.others.push({ id: o.id, name: o.name, box: o.box.map(r4) });
  return out;
}

// ================================================================ a STEP file of the bodies (flat faces; arcs in short steps)

export function stepFile(bodies, { unit = 'mm', name = 'Part Studio 1' } = {}) {
  const L = [], k = unit === 'm' ? 0.001 : 1; const add = (s) => { L.push(`#${L.length + 1}=${s};`); return `#${L.length}`; };
  const num = (v) => { const s = String(+v.toFixed(9)); return /[.e]/.test(s) ? s.replace('e', 'E').replace(/^(-?\d+)E/, '$1.E') : s + '.'; }, str = (s) => `'${String(s).replace(/\\/g, '\\\\').replace(/'/g, "''")}'`;
  const P = (p) => add(`CARTESIAN_POINT('',(${p.map((v) => num(v * k)).join(',')}))`), D = (d) => add(`DIRECTION('',(${d.map(num).join(',')}))`);
  const u1 = add(`(LENGTH_UNIT()NAMED_UNIT(*)SI_UNIT(${unit === 'm' ? '$' : '.MILLI.'},.METRE.))`), u2 = add('(NAMED_UNIT(*)PLANE_ANGLE_UNIT()SI_UNIT($,.RADIAN.))'), u3 = add('(NAMED_UNIT(*)SI_UNIT($,.STERADIAN.)SOLID_ANGLE_UNIT())');
  const un = add(`UNCERTAINTY_MEASURE_WITH_UNIT(LENGTH_MEASURE(${num(1e-5 * k)}),${u1},'distance_accuracy_value','confusion accuracy')`);
  const ctx = add(`(GEOMETRIC_REPRESENTATION_CONTEXT(3)GLOBAL_UNCERTAINTY_ASSIGNED_CONTEXT((${un}))GLOBAL_UNIT_ASSIGNED_CONTEXT((${u1},${u2},${u3}))REPRESENTATION_CONTEXT('Context #1','3D Context with UNIT and UNCERTAINTY'))`);
  const ac = add("APPLICATION_CONTEXT('core data for automotive mechanical design processes')"); add(`APPLICATION_PROTOCOL_DEFINITION('international standard','automotive_design',2000,${ac})`);
  const pc = add(`PRODUCT_CONTEXT('',${ac},'mechanical')`), dc = add(`PRODUCT_DEFINITION_CONTEXT('part definition',${ac},'design')`);
  const plane = (p, n) => { const x = Math.abs(n[2]) > 0.9 ? [1, 0, 0] : [-n[1], n[0], 0], l = Math.hypot(...x), d = x[0] * n[0] + x[1] * n[1] + x[2] * n[2], y = x.map((v, i) => v / l - n[i] * d / l), m = Math.hypot(...y); return add(`PLANE('',${add(`AXIS2_PLACEMENT_3D('',${P(p)},${D(n)},${D(y.map((v) => v / m))})`)})`); };
  for (const b of bodies) {
    const place = b.place || { R: I3, t: [0, 0, 0] }, to3 = (p, z) => vec(place.R, [p[0], p[1], z]).map((v, i) => v + place.t[i]), dir = (d) => vec(place.R, d), faces = [], tops = [], bottoms = [];
    const edge = (p, q, vp, vq) => { const d = q.map((v, i) => v - p[i]), l = Math.hypot(...d); return add(`EDGE_CURVE('',${vp},${vq},${add(`LINE('',${P(p)},${add(`VECTOR('',${D(d.map((v) => v / l))},${num(l * k)})`)})`)},.T.)`); };
    const oriented = (e, same) => add(`ORIENTED_EDGE('',*,*,${e},.${same ? 'T' : 'F'}.)`), bound = (list, outer) => add(`FACE_${outer ? 'OUTER_' : ''}BOUND('',${add(`EDGE_LOOP('',(${list.join(',')}))`)},.T.)`);
    for (const loop of loopsOf(b.E).sort((x, y) => areaOf(y) - areaOf(x))) {
      const pts = pointsOf(loop), n = pts.length, lo = pts.map((p) => to3(p, b.z[0])), hi = pts.map((p) => to3(p, b.z[1])), vl = lo.map((p) => add(`VERTEX_POINT('',${P(p)})`)), vh = hi.map((p) => add(`VERTEX_POINT('',${P(p)})`));
      const el = lo.map((p, i) => edge(p, lo[(i + 1) % n], vl[i], vl[(i + 1) % n])), eh = hi.map((p, i) => edge(p, hi[(i + 1) % n], vh[i], vh[(i + 1) % n])), up = lo.map((p, i) => edge(p, hi[i], vl[i], vh[i])), outer = areaOf(loop) > 0;
      tops.push(bound(eh.map((e) => oriented(e, true)), outer)); bottoms.push(bound(el.map((e) => oriented(e, false)).reverse(), outer));
      for (let i = 0; i < n; i++) { const j = (i + 1) % n, d = [pts[j][0] - pts[i][0], pts[j][1] - pts[i][1]], l = Math.hypot(...d); faces.push(add(`ADVANCED_FACE('',(${bound([oriented(el[i], true), oriented(up[j], true), oriented(eh[i], false), oriented(up[i], false)], true)}),${plane(lo[i], dir([d[1] / l, -d[0] / l, 0]))},.T.)`)); }
    }
    const p0 = at(b.E[0], 0); faces.push(add(`ADVANCED_FACE('',(${tops.join(',')}),${plane(to3(p0, b.z[1]), dir([0, 0, 1]))},.T.)`), add(`ADVANCED_FACE('',(${bottoms.join(',')}),${plane(to3(p0, b.z[0]), dir([0, 0, -1]))},.T.)`));
    const brep = add(`MANIFOLD_SOLID_BREP(${str(b.name)},${add(`CLOSED_SHELL('',(${faces.join(',')}))`)})`), prod = add(`PRODUCT(${str(b.name)},${str(b.name)},'',(${pc}))`);
    const shape = add(`PRODUCT_DEFINITION_SHAPE('','',${add(`PRODUCT_DEFINITION('design','',${add(`PRODUCT_DEFINITION_FORMATION('','',${prod})`)},${dc})`)})`), axis = add(`AXIS2_PLACEMENT_3D('',${P([0, 0, 0])},${D([0, 0, 1])},${D([1, 0, 0])})`);
    add(`SHAPE_DEFINITION_REPRESENTATION(${shape},${add(`ADVANCED_BREP_SHAPE_REPRESENTATION(${str(b.name)},(${axis},${brep}),${ctx})`)})`); add(`PRODUCT_RELATED_PRODUCT_CATEGORY('part',$,(${prod}))`);
  }
  return `ISO-10303-21;\nHEADER;\nFILE_DESCRIPTION(('STEP AP214'),'1');\nFILE_NAME(${str(name + '.step')},'2026-01-01T00:00:00',(''),(''),'stand-in','stand-in Onshape','');\nFILE_SCHEMA(('AUTOMOTIVE_DESIGN { 1 0 10303 214 1 1 1 1 }'));\nENDSEC;\nDATA;\n${L.join('\n')}\nENDSEC;\nEND-ISO-10303-21;\n`;
}
const bodiesOf = (M) => [...(M.board ? [{ id: M.board.id, name: M.board.name || 'Board', E: M.board.bottom, z: M.board.z, junction: true }] : []), ...[...M.parts.values()].map((p) => ({ id: p.id, name: p.name, E: p.E, z: [0, p.h], place: p.place, junction: true })),
  ...M.keepouts.map((k) => ({ id: k.id, name: `Keep-out: ${k.name}`, E: k.E, z: k.z, junction: true })), ...M.others];

// ================================================================ FeatureScript, as far as the server's calls need it read

/** The features a Feature Studio exports, each with its parameters and their kinds, and the JSON tabs it imports. */
export function readFeatureStudio(text) {
  const src = text.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/(^|[^:"])\/\/[^\n]*/g, '$1'), errors = [];
  const v = /^\s*FeatureScript\s+(\d+)\s*;/.exec(src); if (!v) errors.push('The file must start with the FeatureScript version');
  const std = /import\s*\(\s*path\s*:\s*"onshape\/std\/(?:common|geometry)\.fs"\s*,\s*version\s*:\s*"(\d+)\.0"\s*\)/.exec(src); if (!std) errors.push('defineFeature is not defined: the standard library is not imported'); else if (v && std[1] !== v[1]) errors.push(`The standard library ${std[1]}.0 does not go with FeatureScript ${v[1]}`);
  if (/\{\{\w+\}\}/.test(src)) errors.push('Unexpected token {{');
  const imports = [...src.matchAll(/(?:(\w+)\s*::\s*)?import\s*\(\s*path\s*:\s*"([0-9a-f]{24})"\s*,\s*version\s*:\s*"([0-9a-f]{24})"\s*\)/g)].map((m) => ({ ns: m[1] || '', eid: m[2], mv: m[3] }));
  const block = (from) => { let d = 0, i = src.indexOf('{', from); const s = i; for (let q = false; i < src.length; i++) { const ch = src[i]; if (ch === '"' && src[i - 1] !== '\\') q = !q; if (q) continue; if (ch === '{') d++; if (ch === '}' && --d === 0) return src.slice(s, i + 1); } return src.slice(s); };
  const features = [...src.matchAll(/export\s+const\s+(\w+)\s*=\s*defineFeature\s*\(/g)].map((m) => {
    const start = m.index + m[0].length, pre = src.indexOf('precondition', start), nextFeature = src.indexOf('defineFeature', start), body = pre >= 0 && (nextFeature < 0 || pre < nextFeature) ? block(pre) : '';
    const note = src.slice(0, m.index).match(/annotation\s*\{([\s\S]*)$/), title = note ? (/"Feature Type Name"\s*:\s*"([^"]*)"/.exec(src.slice(src.lastIndexOf('annotation', m.index), m.index)) || [])[1] : '', params = new Map();
    // In the order of the precondition, each with what its annotation says of it (its name and its default).
    for (const p of body.matchAll(/(?:annotation\s*(\{(?:[^{}"]|"(?:[^"\\]|\\.)*")*\})\s*)?(?:(isLength|isAngle|isReal|isInteger|isAnything|isQuantity)\s*\(\s*definition\.(\w+)\s*(?:,\s*(\w+))?|definition\.(\w+)\s+is\s+(\w+))/g)) {
      const id = p[3] || p[5], said = (key) => { const v = new RegExp(`"${key}"\\s*:\\s*("(?:[^"\\\\]|\\\\.)*"|[\\w.]+)`).exec(p[1] || ''); return v ? v[1].replace(/^"|"$/g, '') : undefined; }; if (params.has(id)) continue;
      const kind = p[2] ? 'quantity' : { boolean: 'boolean', string: 'string', Query: 'query', array: 'array', map: 'map', number: 'quantity' }[p[6]] || 'enum:' + p[6];
      params.set(id, { kind, name: said('Name') || id, preset: said('Default'), measure: p[2] ? p[2].slice(2).toUpperCase() : '', bounds: p[4] || '' });
    }
    return { type: m[1], title: title || m[1], params };
  });
  return { version: v ? +v[1] : null, errors, imports, features };
}
const SPEC = { quantity: 'BTParameterSpecQuantity-173', boolean: 'BTParameterSpecBoolean-170', string: 'BTParameterSpecString-175', query: 'BTParameterSpecQuery-174', array: 'BTParameterSpecArray-2600', enum: 'BTParameterSpecEnum-171' };
/** A parameter as `featurespecs` describes it: its class, its name and a whole parameter as its default. */
function paramSpec(src, namespace, id, p) {
  const kind = p.kind.split(':')[0], enumName = p.kind.split(':')[1], btType = PARAM[kind], spec = { btType: SPEC[kind] || 'BTParameterSpec-6', parameterId: id, parameterName: p.name, localizedName: p.name }, preset = (o) => ({ ...spec, ...o, defaultValue: { btType, parameterId: id, ...o.defaultValue } });
  if (kind === 'boolean') return preset({ defaultValue: { value: p.preset === 'true' } });
  if (kind === 'string') return preset({ defaultValue: { value: p.preset || '' } });
  if (kind === 'query') return preset({ defaultValue: { queries: [] } });
  if (kind === 'array') return preset({ defaultValue: { items: [] } });
  if (kind === 'enum') { const options = ((new RegExp(`enum\\s+${enumName}\\s*\\{([^{}]*)\\}`).exec(src.replace(/annotation\s*\{[^}]*\}/g, '')) || [])[1] || '').split(',').map((x) => x.trim()).filter(Boolean); return preset({ enumName, namespace, options, defaultValue: { enumName, namespace, value: (p.preset || '').split('.').pop() || options[0] || '' } }); }
  if (kind === 'quantity') { const unit = { LENGTH: 'mm', ANGLE: 'deg' }[p.measure] || '', own = new RegExp(`const\\s+${p.bounds || '-'}\\s*=\\s*\\{\\s*\\(\\w+\\)\\s*:\\s*\\[[^,\\]]*,\\s*(-?[\\d.]+)`).exec(src), v = own ? +own[1] : /^ZERO_/.test(p.bounds) ? 0 : { LENGTH: 25, ANGLE: 30 }[p.measure] || 0;
    return preset({ quantityType: p.measure, defaultValue: { expression: `${v}${unit && ' ' + unit}`, isInteger: p.measure === 'INTEGER', units: '', value: 0 } }); }
  return spec;
}
const PARAM = { quantity: 'BTMParameterQuantity-147', boolean: 'BTMParameterBoolean-144', string: 'BTMParameterString-149', query: 'BTMParameterQueryList-148', array: 'BTMParameterArray-2025', enum: 'BTMParameterEnum-145' };

// ================================================================ the server

const PLAN = { free: 2500, standard: 2500, student: 2500, professional: 5000, enterprise: 10000 };
const TYPE = { PARTSTUDIO: ['Part Studio', 'onshape/partstudio'], ASSEMBLY: ['Assembly', 'onshape/assembly'], FEATURESTUDIO: ['Feature Studio', 'onshape/featurestudio'], BLOB: ['Blob', 'application/octet-stream'], BILLOFMATERIALS: ['BOM', 'onshape/billofmaterials'] };
class Refuse extends Error { constructor(status, message, code = 0, headers = {}) { super(message); this.status = status; this.code = code; this.headers = headers; } }

export async function startFake(options = {}) {
  const opt = { port: 8130, free: false, staleImports: false, limit: null, registerLate: false, fs: false, quiet: true, ...options };
  const S = {}; let ORIGIN = '', evaluateFs = null;
  if (opt.fs) { const file = typeof opt.fs === 'string' ? opt.fs : path.join(HERE, '..', 'onshape', 'test', 'fs-run.mjs'); const run = await import(pathToFileURL(path.resolve(file)).href), why = await run.missing?.(); if (why) throw new Error(`The real FeatureScript cannot run here: ${why}`); evaluateFs = run.evaluate; }

  function addUser(o) {
    let u = [...S.users.values()].find((x) => x.login === o.login);
    if (!u) { const n = o.login[0].toUpperCase() + o.login.slice(1); u = { id: hex(), login: o.login, name: n, plan: 'professional', limit: PLAN.professional, used: 0, scope: 'write', accessKey: `fakeAccess${n}`, secretKey: `fakeSecret${n}`, revoked: false }; S.users.set(u.id, u); }
    if (o.plan) { if (!PLAN[o.plan]) throw new Error('plan: ' + Object.keys(PLAN).join(', ')); u.plan = o.plan; u.limit = PLAN[o.plan]; }
    for (const k of ['name', 'limit', 'used', 'scope', 'accessKey', 'secretKey']) if (o[k] !== undefined) u[k] = o[k]; if (o.revoked !== undefined) u.revoked = !!o.revoked;
    return u;
  }
  function reset() {
    for (const h of S.timers || []) clearTimeout(h);
    Object.assign(S, { users: new Map(), docs: new Map(), hooks: new Map(), jobs: new Map(), files: new Map(), codes: new Map(), tokens: new Map(), refresh: new Map(), calls: [], sent: [], next: [], timers: new Set(), appCalls: 0,
      hookMode: { mode: 'normal', delayMs: 30, collapseMs: 120, register: opt.registerLate ? 'late' : 'first' }, jobMode: { polls: 2, fail: null, unit: 'mm', redirect: false }, oauth: { mode: 'auto', user: 'ada', expiresIn: 3600 }, stale: opt.staleImports });
    addUser({ login: 'ada', name: 'Ada Lovelace', plan: opt.free ? 'free' : 'professional', ...(opt.limit ? { limit: opt.limit } : {}) }); addUser({ login: 'fred', name: 'Fred Free', plan: 'free' }); addUser({ login: 'rita', name: 'Rita Reader', scope: 'read' });
  }
  const later = (ms, fn) => { const h = setTimeout(() => { S.timers.delete(h); fn(); }, ms); S.timers.add(h); if (h.unref) h.unref(); return h; };

  // ---------------------------------------------------------------- documents and tabs
  function newDocument(owner, { name, isPublic, description }) {
    const d = { id: hex(), name, description: description || '', isPublic: !!isPublic, owner: owner.id, shares: new Map(), workspace: hex(), microversion: hex(), createdAt: new Date().toISOString(), modifiedAt: new Date().toISOString(), tabs: new Map(), trashed: false };
    S.docs.set(d.id, d); addTab(d, 'PARTSTUDIO', 'Part Studio 1', { features: [], edits: [] }); addTab(d, 'ASSEMBLY', 'Assembly 1', { instances: [] }); return d;
  }
  function addTab(d, elementType, name, more = {}) { const t = { id: hex(), name, elementType, dataType: TYPE[elementType][1], mv: hex(), ...more }; d.tabs.set(t.id, t); return t; }
  /** A write: the tab and the workspace get new microversions, and whoever listens hears about it. */
  function changed(d, t, quiet) { if (t) t.mv = hex(); d.microversion = hex(); d.modifiedAt = new Date().toISOString(); if (!quiet) announce(d, t); }
  const tabInfo = (t) => ({ name: t.name, id: t.id, type: TYPE[t.elementType][0], elementType: t.elementType, dataType: t.dataType, microversionId: t.mv, lengthUnits: 'millimeter', angleUnits: 'degree', massUnits: 'gram', areaUnits: null, volumeUnits: null, thumbnail: null, zip: null, foreignDataId: null, ...(t.elementType === 'BLOB' ? { filename: t.filename, mimeType: t.dataType } : {}) });
  const docInfo = (d) => ({ jsonType: 'document', id: d.id, name: d.name, description: d.description, public: d.isPublic, trash: d.trashed, createdAt: d.createdAt, modifiedAt: d.modifiedAt, owner: { id: d.owner, name: S.users.get(d.owner).name, href: `${ORIGIN}/api/users/${d.owner}`, type: 0 }, createdBy: { id: d.owner, name: S.users.get(d.owner).name }, href: `${ORIGIN}/api/documents/${d.id}`,
    defaultWorkspace: { id: d.workspace, name: 'Main', type: 'workspace', isReadOnly: false, microversion: d.microversion, documentId: d.id, href: `${ORIGIN}/api/documents/d/${d.id}/w/${d.workspace}` }, permission: null, likes: 0 });
  /** Version `mv` of a file tab: Onshape keeps every microversion. */
  const blobAt = (t, mv) => t && t.history.get(mv);
  const studioTab = (d) => [...d.tabs.values()].find((t) => t.elementType === 'PARTSTUDIO' && t.features.some((f) => f.featureType === 'junctionBoard')) || [...d.tabs.values()].filter((t) => t.elementType === 'PARTSTUDIO').pop();
  const findDoc = (q) => { const live = [...S.docs.values()].filter((d) => !d.trashed); if (q) return S.docs.get(q) || live.find((d) => d.name === q); return live.filter((d) => { const t = studioTab(d); return t && t.features.some((f) => f.featureType === 'junctionBoard'); }).pop() || live.pop(); };

  /** What the board feature of a Part Studio sees: its Feature Studio, that one's import, the JSON at that microversion. */
  function boardOf(d, ps, only) {
    const f = only || ps.features.find((x) => x.featureType === 'junctionBoard' && !x.suppressed); if (!f) return { missing: true };
    const m = /^e([0-9a-f]{24})::m([0-9a-f]{24})$/.exec(f.namespace || ''), fst = m && d.tabs.get(m[1]); if (!fst) return { feature: f, error: 'The Feature Studio of this feature is not in the document any more' };
    if (f.broken) return { feature: f, error: f.broken };
    const src = readFeatureStudio(fst.contents); if (src.errors.length) return { feature: f, fst, error: src.errors[0] };
    const im = src.imports.find((i) => i.ns === 'BoardData') || src.imports[0]; if (!im) return { feature: f, fst, error: 'The feature imports no data file' };
    const tab = d.tabs.get(im.eid), text = blobAt(tab, im.mv); if (text === undefined) return { feature: f, fst, error: 'The imported data file was not found' };
    let data; try { data = JSON.parse(text); } catch { return { feature: f, fst, tab, text, error: 'The data file is not JSON' }; }
    return { feature: f, fst, tab, text, data };
  }
  function modelOf(d, ps, only) { const b = boardOf(d, ps, only); if (b.missing) return buildModel({ format: 'junction-board/1' }, [...ps.edits, { op: 'noBoard' }]); if (b.error) return { seq: b.data ? b.data.seq : 0, status: 'error', problems: [{ k: '', t: b.error }], board: null, parts: new Map(), keepouts: [], others: [] }; return buildModel(b.data, ps.edits); }
  const fsString = (v) => ({ btType: 'BTFSValueString-1422', value: v, typeTag: '' });
  const notice = (message, line = 1) => ({ btType: 'BTNotice-227', level: 'ERROR', message, stackTrace: [{ btType: 'BTStackFrame', line, column: 1, element: '' }] });
  async function evaluate(d, ps, script) {
    if (!/^\s*(\/\/[^\n]*\n|\/\*[\s\S]*?\*\/|\s)*function\s*\(\s*context\s+is\s+Context\s*,\s*queries(\s+is\s+map)?\s*\)/.test(script)) return { result: null, notices: [notice('The script must be one function(context is Context, queries)')] };
    if (/^\s*(import\b|export\b|annotation\b)/m.test(script)) return { result: null, notices: [notice('Unexpected token: a script cannot import or declare at the top level')] };
    if (evaluateFs && !ps.edits.some((e) => !e.suppressed && MODEL_ONLY.includes(e.op))) { const b = boardOf(d, ps); if (!b.missing && !b.error) { const r = await evaluateFs({ json: b.text, script, edits: forRunner(ps.edits, b.data) }); return { result: r.result === null || r.result === undefined ? null : fsString(r.result), notices: (r.notices || []).map((n) => (typeof n === 'string' ? notice(n) : n)) }; } }
    if (!/junction/i.test(script)) return { result: null, notices: [notice("The stand-in answers only Junction's read-back script (start it with --fs to run others)")] };
    return { result: fsString(JSON.stringify(readBack(modelOf(d, ps)))), notices: [] };
  }
  const stateOf = (d, ps, f) => { if (f.suppressed) return 'OK'; if (f.featureType !== 'junctionBoard') return f.broken ? 'ERROR' : 'OK'; const M = modelOf(d, ps, f); return M.status === 'ok' ? (M.problems.length ? 'WARNING' : 'OK') : 'ERROR'; };
  const featureState = (s) => ({ btType: 'BTFeatureState-1688', featureStatus: s, inactive: false });
  const serial = (t) => ({ serializationVersion: '1.2.4', sourceMicroversion: t.mv, rejectMicroversionSkew: false, microversionSkew: false, libraryVersion: FS_VERSION });

  // ---------------------------------------------------------------- webhooks
  const stamp = () => new Date().toISOString().replace('Z', '+0000');
  async function deliver(hook, body) {
    const rec = { hook: hook.id, event: body.event, messageId: body.messageId, elementId: body.elementId || null, at: Date.now(), status: 0 }; S.sent.push(rec);
    try { const r = await fetch(hook.url, { method: 'POST', headers: { 'content-type': 'application/json;charset=UTF-8', 'user-agent': 'Onshape-Webhook' }, body: JSON.stringify(body), signal: AbortSignal.timeout(8000), redirect: 'manual' }); await r.arrayBuffer(); rec.status = r.status; } catch (e) { rec.error = String(e.cause?.code || e.name); }
    // An answer that is not 200 cancels a new registration; later, a receiver that keeps failing is dropped.
    if (rec.status !== 200) { hook.failed = (hook.failed || 0) + 1; if (body.event === 'webhook.register' || hook.failed >= 5) S.hooks.delete(hook.id); } else hook.failed = 0;
    return rec;
  }
  const message = (hook, event, d, t) => ({ jsonType: 'webhook', timestamp: stamp(), event, workspaceId: d ? d.workspace : null, elementId: t ? t.id : null, webhookId: hook.id, messageId: hex(), data: hook.data ?? null, documentId: d ? d.id : hook.documentId || null, versionId: null });
  function announce(d, t) {
    for (const h of S.hooks.values()) {
      if (h.documentId !== d.id || !h.events.includes('onshape.model.lifecycle.changed') || S.hookMode.mode === 'off') continue;
      const m = message(h, 'onshape.model.lifecycle.changed', d, t);
      if (h.options.collapseEvents && h.waiting) { h.waiting.push(m); continue; }
      const batch = [m]; if (h.options.collapseEvents) h.waiting = batch;
      later(S.hookMode.delayMs + (h.options.collapseEvents ? S.hookMode.collapseMs : 0), () => {
        h.waiting = null; let list = h.options.collapseEvents ? [batch[batch.length - 1]] : batch;
        if (S.hookMode.mode === 'twice') list = list.flatMap((x) => [x, x]); if (!S.hooks.has(h.id)) return;
        if (S.hookMode.mode === 'shuffle') { const old = h.held; h.held = list[0]; if (!old) { later(400, () => { if (h.held === list[0]) { h.held = null; deliver(h, list[0]); } }); return; } h.held = null; list = [list[0], old]; }
        (async () => { for (const x of list) await deliver(h, x); })();
      });
    }
  }
  const hookInfo = (h) => ({ id: h.id, name: h.name, description: h.description, url: h.url, events: h.events, options: h.options, isTransient: h.isTransient, documentId: h.documentId, companyId: null, clientId: null, data: h.data, filter: h.filter, createdAt: h.createdAt, createdBy: h.user, href: `${ORIGIN}/api/webhooks/${h.id}` });

  // ---------------------------------------------------------------- the REST routes
  const routes = [];
  const route = (method, pattern, fn) => routes.push({ method, re: new RegExp('^' + pattern.replace(/:wvm/g, '([wvm])').replace(/:id/g, '([^/]+)') + '$'), fn });
  const need = (v, m) => { if (!v) throw new Refuse(400, m); return v; };
  /** The document and tab of a path, as far as this account may. */
  function open(c, did, wid, eid, type) {
    const d = S.docs.get(did); if (!/^[0-9a-f]{24}$/.test(did) || !d || d.trashed) throw new Refuse(404, 'Not found.');
    const role = d.owner === c.user.id ? 'WRITE' : d.shares.get(c.user.id) || (d.isPublic ? 'READ' : null);
    if (!role) throw new Refuse(403, 'Resource does not exist, or you do not have permission to access it.');
    if (c.write && role !== 'WRITE') throw new Refuse(403, 'You do not have permission to change this document.');
    if (wid && wid !== d.workspace) throw new Refuse(404, 'Not found.');
    if (!eid) return { d }; const t = d.tabs.get(eid); if (!t) throw new Refuse(404, 'Not found.');
    if (type && t.elementType !== type) throw new Refuse(400, `This tab is not a ${TYPE[type][0]}.`); return { d, t };
  }
  const json = (c) => { if (!/^application\/json\b/i.test(c.type)) throw new Refuse(415, 'HTTP 415 Unsupported Media Type'); let b; try { b = JSON.parse(c.raw.toString() || 'null'); } catch { throw new Refuse(400, 'Error processing JSON.'); } if (!b || typeof b !== 'object' || Array.isArray(b)) throw new Refuse(400, 'Error processing JSON.'); return b; };
  function form(c) {
    const m = /^multipart\/form-data;.*boundary="?([^";]+)"?/i.exec(c.type); if (!m) throw new Refuse(415, 'HTTP 415 Unsupported Media Type'); const out = {}, sep = Buffer.from('--' + m[1]);
    for (let i = c.raw.indexOf(sep); i >= 0;) { const s = i + sep.length, j = c.raw.indexOf(sep, s); if (j < 0) break; const part = c.raw.subarray(s + 2, j - 2), h = part.indexOf('\r\n\r\n'), head = part.subarray(0, h).toString(), name = (/name="([^"]*)"/.exec(head) || [])[1], file = /filename\*?="?([^";\r\n]*)"?/.exec(head); if (name) out[name] = { data: part.subarray(h + 4), filename: file ? file[1] : null, type: (/content-type:\s*([^\r\n]+)/i.exec(head) || [])[1] || '' }; i = j; }
    if (!out.file || out.file.filename === null) throw new Refuse(400, 'A file must be sent in the form field "file".'); return out;
  }
  const text = (f) => (f ? f.data.toString() : undefined);

  route('GET', '/users/sessioninfo', (c) => ({ jsonType: 'user-session', id: c.user.id, name: c.user.name, firstName: c.user.name.split(' ')[0], lastName: c.user.name.split(' ')[1] || '', email: `${c.user.login}@example.test`, image: '', state: 0, isGuest: false, href: `${ORIGIN}/api/users/${c.user.id}`, oauth2Scopes: c.token ? 7 : 31, clientId: c.token ? c.token.client : null }));
  route('GET', '/documents', (c) => { const q = (c.query.get('q') || '').toLowerCase(), all = [...S.docs.values()].filter((d) => !d.trashed && (d.owner === c.user.id || d.shares.has(c.user.id)) && d.name.toLowerCase().includes(q)); return { href: '', next: null, previous: null, items: all.map(docInfo) }; });
  route('POST', '/documents', (c) => {
    const b = json(c); need(typeof b.name === 'string' && b.name.trim(), 'A document needs a name.');
    if (!b.isPublic && c.user.plan === 'free') throw new Refuse(409, 'Your plan only allows you to create public documents.', 0);
    const d = newDocument(c.user, b); return docInfo(d);
  });
  route('GET', '/documents/:id', (c, did) => docInfo(open(c, did).d));
  route('DELETE', '/documents/:id', (c, did) => { const { d } = open(c, did); if (d.owner !== c.user.id) throw new Refuse(403, 'You do not have permission to delete this document.'); d.trashed = true; return {}; });
  route('GET', '/documents/d/:id/workspaces', (c, did) => { const { d } = open(c, did); return [docInfo(d).defaultWorkspace].map((w) => ({ ...w, isMain: true })); });
  route('GET', '/documents/d/:id/w/:id/currentmicroversion', (c, did, wid) => ({ microversion: open(c, did, wid).d.microversion }));
  route('GET', '/documents/d/:id/:wvm/:id/elements', (c, did, k, wid) => { const { d } = open(c, did, k === 'w' ? wid : null), t = c.query.get('elementType'), e = c.query.get('elementId'); return [...d.tabs.values()].filter((x) => (!t || x.elementType === t.toUpperCase()) && (!e || x.id === e)).map(tabInfo); });
  route('DELETE', '/elements/d/:id/w/:id/e/:id', (c, did, wid, eid) => { const { d, t } = open(c, did, wid, eid); d.tabs.delete(t.id); changed(d, null, true); announce(d, t); return {}; });
  route('POST', '/metadata/d/:id/w/:id/e/:id', (c, did, wid, eid) => { const { d, t } = open(c, did, wid, eid), b = json(c), p = (b.properties || []).find((x) => x.propertyId === '57f3fb8efa3416c06701d60d'); need(p, 'No property to change.'); t.name = String(p.value); changed(d, t); return { status: 'OK' }; });

  // file tabs
  route('POST', '/blobelements/d/:id/w/:id', (c, did, wid) => {
    const { d } = open(c, did, wid), f = form(c), name = text(f.encodedFilename) || f.file.filename; const t = addTab(d, 'BLOB', name, { filename: name, history: new Map() });
    t.dataType = /\.json$/i.test(name) ? 'application/json' : (f.file.type || 'application/octet-stream').split(';')[0]; changed(d, t); t.history.set(t.mv, f.file.data.toString()); return { ...tabInfo(t), translationId: null };
  });
  route('POST', '/blobelements/d/:id/w/:id/e/:id', (c, did, wid, eid) => {
    const { d, t } = open(c, did, wid, eid, 'BLOB'), f = form(c), name = text(f.encodedFilename); if (name) t.filename = name; changed(d, t); t.history.set(t.mv, f.file.data.toString());
    // Feature Studios of the same workspace that import this tab follow it: their import line gets the new microversion.
    if (!S.stale) for (const s of d.tabs.values()) if (s.elementType === 'FEATURESTUDIO' && s.contents.includes(`"${t.id}"`)) { s.contents = s.contents.replace(new RegExp(`(path\\s*:\\s*"${t.id}"\\s*,\\s*version\\s*:\\s*")[0-9a-f]{24}(")`, 'g'), `$1${t.mv}$2`); studioChanged(d, s); }
    return { ...tabInfo(t), translationId: null };
  });
  route('GET', '/blobelements/d/:id/:wvm/:id/e/:id', (c, did, k, wid, eid) => { const { t } = open(c, did, k === 'w' ? wid : null, eid, 'BLOB'); return { bytes: Buffer.from(t.history.get(t.mv)), type: 'application/octet-stream', filename: t.filename }; });

  // Feature Studios
  /** A Feature Studio changed: the features made from it use its new microversion, and their Part Studios rebuild. */
  function studioChanged(d, s) { changed(d, s); for (const p of d.tabs.values()) if (p.elementType === 'PARTSTUDIO') for (const f of p.features) if (f.namespace && f.namespace.startsWith(`e${s.id}::`)) { f.namespace = `e${s.id}::m${s.mv}`; changed(d, p); } }
  const studioInfo = (s) => ({ btType: 'BTFeatureStudioContents-2239', contents: s.contents, ...serial(s) });
  route('POST', '/featurestudios/d/:id/w/:id', (c, did, wid) => { const { d } = open(c, did, wid), b = json(c); const s = addTab(d, 'FEATURESTUDIO', b.name || 'Feature Studio 1', { contents: `FeatureScript ${FS_VERSION};\nimport(path : "onshape/std/common.fs", version : "${FS_VERSION}.0");\n\n` }); changed(d, s); return tabInfo(s); });
  route('GET', '/featurestudios/d/:id/:wvm/:id/e/:id', (c, did, k, wid, eid) => studioInfo(open(c, did, k === 'w' ? wid : null, eid, 'FEATURESTUDIO').t));
  route('POST', '/featurestudios/d/:id/w/:id/e/:id', (c, did, wid, eid) => { const { d, t } = open(c, did, wid, eid, 'FEATURESTUDIO'), b = json(c); need(typeof b.contents === 'string', 'contents is missing.'); if (b.rejectMicroversionSkew && b.sourceMicroversion !== t.mv) throw new Refuse(409, 'The Feature Studio was changed in the meantime.'); t.contents = b.contents; studioChanged(d, t); return studioInfo(t); });
  route('GET', '/featurestudios/d/:id/:wvm/:id/e/:id/featurespecs', (c, did, k, wid, eid) => {
    const { d, t } = open(c, did, k === 'w' ? wid : null, eid, 'FEATURESTUDIO'), s = readFeatureStudio(t.contents), lost = s.imports.some((i) => blobAt(d.tabs.get(i.eid), i.mv) === undefined && !(d.tabs.get(i.eid) || {}).contents);
    return { btType: 'BTFeatureSpecsResponse-664', featureSpecs: s.errors.length || lost ? [] : s.features.map((f) => ({ btType: 'BTFeatureSpec-129', featureType: f.type, featureTypeName: f.title, namespace: `e${t.id}::m${t.mv}`, featureNameTemplate: '', parameters: [...f.params].map(([id, p]) => paramSpec(t.contents, `e${t.id}::m${t.mv}`, id, p)) })), ...serial(t) };
  });

  // Part Studios
  route('POST', '/partstudios/d/:id/w/:id', (c, did, wid) => { const { d } = open(c, did, wid), b = json(c); const t = addTab(d, 'PARTSTUDIO', b.name || 'Part Studio 2', { features: [], edits: [] }); changed(d, t); return tabInfo(t); });
  const listOf = (ps) => [...ps.features, ...ps.edits.map((e) => ({ btType: 'BTMFeature-134', featureType: e.op, featureId: e.id, name: e.op, namespace: '', suppressed: !!e.suppressed, parameters: [] }))];
  route('GET', '/partstudios/d/:id/:wvm/:id/e/:id/features', (c, did, k, wid, eid) => { const { d, t } = open(c, did, k === 'w' ? wid : null, eid, 'PARTSTUDIO'), all = listOf(t); return { btType: 'BTFeatureListResponse-2457', features: all.map(({ broken, ...f }) => f), featureStates: Object.fromEntries(all.map((f) => [f.featureId, featureState(stateOf(d, t, f))])), defaultFeatures: [], isComplete: true, rollbackIndex: all.length, imports: [], ...serial(t) }; });
  function checkFeature(d, b) {
    if (b.btType !== undefined && b.btType !== 'BTFeatureDefinitionCall-1406') throw new Refuse(400, 'Feature has invalid type', 9999);
    const f = b.feature; if (!f || typeof f !== 'object' || f.btType !== 'BTMFeature-134') throw new Refuse(400, 'Feature has invalid type', 9999);
    if (typeof f.featureType !== 'string' || !f.featureType) throw new Refuse(400, 'Feature has invalid type', 9999); if (!Array.isArray(f.parameters || [])) throw new Refuse(400, 'Error processing JSON.');
    let broken = null; const m = /^e([0-9a-f]{24})::m([0-9a-f]{24})$/.exec(f.namespace || ''), s = m && d.tabs.get(m[1]);
    if (!s || s.mv !== m[2]) broken = 'The feature was not found in its Feature Studio'; else {
      const spec = readFeatureStudio(s.contents).features.find((x) => x.type === f.featureType); if (!spec) broken = `There is no feature ${f.featureType} in this Feature Studio`;
      else for (const [id, { kind }] of spec.params) {
        const p = (f.parameters || []).find((x) => x.parameterId === id); if (!p) { broken = `Parameter ${id} is missing`; break; } const k = kind.split(':')[0];
        if (PARAM[k] && p.btType !== PARAM[k]) { broken = `Parameter ${id} should be a ${PARAM[k]}`; break; }
        if ((k === 'quantity' && typeof p.expression !== 'string') || (k === 'boolean' && typeof p.value !== 'boolean') || (k === 'string' && typeof p.value !== 'string') || (k === 'query' && !Array.isArray(p.queries)) || (k === 'enum' && (typeof p.value !== 'string' || p.enumName !== kind.slice(5)))) { broken = `Parameter ${id} has no usable value`; break; }
      }
    }
    return { ...f, parameters: f.parameters || [], suppressed: !!f.suppressed, name: f.name || f.featureType, broken };
  }
  const featureAnswer = (d, t, { broken, ...f }) => ({ btType: 'BTFeatureDefinitionResponse-1617', feature: f, featureState: featureState(stateOf(d, t, { ...f, broken })), ...serial(t) });
  route('POST', '/partstudios/d/:id/w/:id/e/:id/features', (c, did, wid, eid) => { const { d, t } = open(c, did, wid, eid, 'PARTSTUDIO'), f = checkFeature(d, json(c)); f.featureId = featureId(); f.nodeId = f.featureId; t.features.push(f); changed(d, t); return featureAnswer(d, t, f); });
  route('POST', '/partstudios/d/:id/w/:id/e/:id/features/featureid/:id', (c, did, wid, eid, fid) => { const { d, t } = open(c, did, wid, eid, 'PARTSTUDIO'), b = json(c), i = t.features.findIndex((f) => f.featureId === fid); if (i < 0) throw new Refuse(404, 'Not found.'); if (!b.feature || b.feature.featureId !== fid) throw new Refuse(400, 'The featureId in the body must be the one in the address.'); t.features[i] = { ...checkFeature(d, b), featureId: fid }; changed(d, t); return featureAnswer(d, t, t.features[i]); });
  route('DELETE', '/partstudios/d/:id/w/:id/e/:id/features/featureid/:id', (c, did, wid, eid, fid) => { const { d, t } = open(c, did, wid, eid, 'PARTSTUDIO'), n = listOf(t).length; t.features = t.features.filter((f) => f.featureId !== fid); t.edits = t.edits.filter((e) => e.id !== fid); if (listOf(t).length === n) throw new Refuse(404, 'Not found.'); changed(d, t); return serial(t); });
  route('POST', '/partstudios/d/:id/:wvm/:id/e/:id/featurescript', async (c, did, k, wid, eid) => {
    c.write = false; const { d, t } = open(c, did, k === 'w' ? wid : null, eid, 'PARTSTUDIO'), b = json(c); need(typeof b.script === 'string' && b.script.trim(), 'script is missing.');
    if (b.queries !== undefined && b.queries !== null && (typeof b.queries !== 'object' || Array.isArray(b.queries))) throw new Refuse(400, 'Cannot deserialize value of type `java.util.LinkedHashMap<java.lang.String,java.util.List<java.lang.String>>` from Array value (token `JsonToken.START_ARRAY`)');
    return { btType: 'BTFeatureScriptEvalResponse-1859', ...(await evaluate(d, t, b.script)), console: '', ...serial(t) };
  });
  route('GET', '/parts/d/:id/:wvm/:id/e/:id', (c, did, k, wid, eid) => { const { d, t } = open(c, did, k === 'w' ? wid : null, eid, 'PARTSTUDIO'); return bodiesOf(modelOf(d, t)).map((b, i) => ({ name: b.name, partId: b.id, bodyType: 'solid', elementId: t.id, microversionId: t.mv, isHidden: false, ordinal: i, state: 'IN_PROGRESS', partNumber: null })); });

  // assemblies: what /__test/assemble put into one, else every Part Studio of the document where it was modelled
  const AS_BUILT = { R: I3, t: [0, 0, 0] };
  const placed = (d, a) => (a.instances.length ? a.instances : [...d.tabs.values()].filter((x) => x.elementType === 'PARTSTUDIO').map((x) => ({ id: x.id, studio: x.id, T: AS_BUILT })))
    .flatMap(({ id, studio, T }) => (d.tabs.has(studio) ? bodiesOf(modelOf(d, d.tabs.get(studio))) : []).map((b) => ({ id: `M${crypto.createHash('sha1').update(id + b.id).digest('base64').replace(/[+/=]/g, 'x').slice(0, 16)}`, studio, partId: b.id, name: b.name, T, body: { ...b, place: then(b.place || AS_BUILT, T) } })));
  route('GET', '/assemblies/d/:id/:wvm/:id/e/:id', (c, did, k, wid, eid) => {
    const { d, t } = open(c, did, k === 'w' ? wid : null, eid, 'ASSEMBLY'), list = placed(d, t), tab = (id) => ({ documentId: d.id, elementId: id, documentMicroversion: d.microversion, configuration: 'default', fullConfiguration: 'default' });
    return { rootAssembly: { ...tab(t.id), instances: list.map((x) => ({ id: x.id, type: 'Part', name: `${x.name} <1>`, suppressed: false, isStandardContent: false, partId: x.partId, ...tab(x.studio) })),
      occurrences: list.map(({ id, T: { R, t: p } }) => ({ path: [id], transform: [0, 1, 2].flatMap((i) => [...R[i], p[i] / 1000]).concat([0, 0, 0, 1]), hidden: false, fixed: false })), patterns: [], features: [] },
    subAssemblies: [], parts: list.map((x) => ({ isStandardContent: false, partId: x.partId, bodyType: 'solid', ...tab(x.studio) })), partStudioFeatures: [] };
  });

  // export
  const jobInfo = (j) => ({ id: j.id, name: j.name, requestState: j.state, documentId: j.doc, workspaceId: j.ws, requestElementId: j.tab, resultDocumentId: j.doc, resultWorkspaceId: j.ws, resultElementIds: null, resultExternalDataIds: j.state === 'DONE' ? [j.file] : null, failureReason: j.state === 'FAILED' ? j.why : null, versionId: null, href: `${ORIGIN}/api/v6/translations/${j.id}` });
  for (const kind of ['partstudios', 'assemblies']) route('POST', `/${kind}/d/:id/:wvm/:id/e/:id/translations`, (c, did, k, wid, eid) => {
    c.write = false; const { d, t } = open(c, did, k === 'w' ? wid : null, eid, kind === 'assemblies' ? 'ASSEMBLY' : 'PARTSTUDIO'), b = json(c); need(typeof b.formatName === 'string', 'formatName is missing.'); if (!['STEP', 'IGES', 'PARASOLID', 'STL', 'GLTF'].includes(b.formatName)) throw new Refuse(400, `Unknown format ${b.formatName}.`);
    if (b.storeInDocument !== false) throw new Refuse(400, 'The stand-in only exports with storeInDocument: false.');
    let bodies = kind === 'assemblies' ? placed(d, t).map((x) => x.body) : bodiesOf(modelOf(d, t));
    if (b.partIds) { const want = String(b.partIds).split(',').map((s) => s.trim()), have = new Set(bodies.map((x) => x.id)); if (want.some((w) => !have.has(w))) throw new Refuse(400, 'A part id does not exist in this Part Studio.'); bodies = bodies.filter((x) => want.includes(x.id)); }
    const j = { id: hex(), name: t.name, doc: d.id, ws: d.workspace, tab: t.id, state: 'ACTIVE', polls: S.jobMode.polls, file: hex(), why: S.jobMode.fail || (bodies.length ? null : 'There are no parts to export.'), user: c.user.id };
    S.files.set(j.file, { data: Buffer.from(stepFile(bodies, { unit: S.jobMode.unit, name: t.name })), name: `${t.name}.step`, doc: d.id }); S.jobs.set(j.id, j); return jobInfo(j);
  });
  route('GET', '/translations/:id', (c, id) => { const j = S.jobs.get(id); if (!j || j.user !== c.user.id) throw new Refuse(404, 'Not found.'); if (j.state === 'ACTIVE' && --j.polls <= 0) j.state = j.why ? 'FAILED' : 'DONE'; return jobInfo(j); });
  route('GET', '/documents/d/:id/externaldata/:id', (c, did, fid) => { const { d } = open(c, did), f = S.files.get(fid); if (!f || f.doc !== d.id) throw new Refuse(404, 'Not found.'); if (S.jobMode.redirect) return { status: 307, headers: { location: `${ORIGIN.replace('127.0.0.1', 'localhost')}/__storage/${fid}?X-Amz-Signature=abc` } }; return { bytes: f.data, type: 'application/octet-stream', filename: f.name }; });

  // webhooks
  const EVENTS = ['onshape.model.lifecycle.changed', 'onshape.model.lifecycle.metadata', 'onshape.model.lifecycle.createversion', 'onshape.model.lifecycle.createworkspace', 'onshape.model.lifecycle.createelement', 'onshape.model.lifecycle.deleteelement', 'onshape.document.lifecycle.created', 'onshape.document.lifecycle.statechange', 'onshape.model.translation.complete', 'onshape.revision.created', 'onshape.comment.create'];
  route('GET', '/webhooks', (c) => ({ href: '', next: null, previous: null, items: [...S.hooks.values()].filter((h) => h.user === c.user.id).map(hookInfo) }));
  route('POST', '/webhooks', async (c) => {
    const b = json(c); need(Array.isArray(b.events) && b.events.length, 'events is missing.'); for (const e of b.events) if (!EVENTS.includes(e)) throw new Refuse(400, `Unknown event ${e}.`);
    need(/^https?:\/\//.test(b.url || ''), 'url must be an http or https address.'); need(b.documentId || b.companyId, 'documentId or companyId is missing.'); c.write = false; const { d } = open(c, b.documentId);
    const h = { id: hex(), user: c.user.id, name: b.name || null, description: b.description || null, url: b.url, events: b.events, options: { collapseEvents: !!(b.options && b.options.collapseEvents) }, isTransient: b.isTransient !== false, documentId: d.id, data: b.data ?? null, filter: b.filter || null, createdAt: new Date().toISOString() };
    S.hooks.set(h.id, h); if (S.hookMode.register === 'late') later(50, () => deliver(h, message(h, 'webhook.register', null))); else await deliver(h, message(h, 'webhook.register', null)); return hookInfo(h);
  });
  const hookOf = (c, id) => { const h = S.hooks.get(id); if (!h || h.user !== c.user.id) throw new Refuse(404, 'Not found.'); return h; };
  route('GET', '/webhooks/:id', (c, id) => hookInfo(hookOf(c, id)));
  route('DELETE', '/webhooks/:id', (c, id) => { const h = hookOf(c, id); S.hooks.delete(id); deliver(h, message(h, 'webhook.unregister', null)); return { status: 204 }; });
  route('POST', '/webhooks/:id/ping', (c, id) => { const h = hookOf(c, id); deliver(h, message(h, 'webhook.ping', null)); return { status: 204 }; });

  // ---------------------------------------------------------------- /api
  function who(req) {
    const h = req.headers.authorization || ''; let m;
    if ((m = /^Basic\s+(.+)$/i.exec(h))) { const s = Buffer.from(m[1], 'base64').toString(), i = s.indexOf(':'), u = [...S.users.values()].find((x) => x.accessKey === s.slice(0, i) && x.secretKey === s.slice(i + 1) && !x.revoked); return u ? { user: u } : null; }
    if ((m = /^Bearer\s+(.+)$/i.exec(h))) { const t = S.tokens.get(m[1]); return t && t.until > Date.now() && !S.users.get(t.user).revoked ? { user: S.users.get(t.user), token: t } : null; }
    return h ? null : { none: true };
  }
  async function api(req, res, url, raw) {
    const m = /^\/api\/v(\d+)(\/.*)$/.exec(url.pathname), rec = { method: req.method, path: url.pathname + url.search, status: 0, counted: false, user: null, at: Date.now() }; S.calls.push(rec);
    if (raw.length && raw.length < 20000 && /json/.test(req.headers['content-type'] || '')) { try { rec.body = JSON.parse(raw.toString()); } catch { rec.body = raw.toString(); } }
    const c = { req, query: url.searchParams, raw, type: req.headers['content-type'] || '', write: req.method !== 'GET', user: null, token: null }; let left = 100;
    const end = (status, headers, body) => { rec.status = status; if (status >= 200 && status < 400) { rec.counted = true; if (c.token) S.appCalls++; else if (c.user) c.user.used++; } rec.ms = Date.now() - rec.at; res.writeHead(status, { 'X-Rate-Limit-Remaining': String(left), 'X-Api-Version': m ? `v${m[1]}` : '', ...headers }); res.end(body); };
    const refuse = (e) => end(e.status, { 'content-type': 'application/json;charset=UTF-8', ...e.headers }, JSON.stringify({ message: e.message, code: e.code, status: e.status, moreInfoUrl: '' }));
    try {
      const n = S.next.find((x) => x.count > 0 && (!x.match || new RegExp(x.match).test(`${req.method} ${url.pathname}`)));
      if (n) {
        n.count--; if (n.delayMs) await new Promise((r) => setTimeout(r, n.delayMs)); if (n.drop) { rec.status = 'dropped'; if (n.drop !== 'after') return req.socket.destroy(); }
        if (n.status === 429) { left = 0; throw new Refuse(429, n.message || 'Too many requests.', 0, { 'Retry-After': String(n.retryAfter ?? 1) }); } if (n.status) throw new Refuse(n.status, n.message || 'Stand-in failure.', 0, n.retryAfter !== undefined ? { 'Retry-After': String(n.retryAfter) } : {});
      }
      if (!m) throw new Refuse(404, 'The stand-in only answers calls with an API version, such as /api/v6/…'); if (+m[1] < 6 || +m[1] > 17) throw new Refuse(404, `API version v${m[1]} is not supported.`);
      const w = who(req); if (w && w.none && m[2] === '/users/sessioninfo') return end(204, {}); if (!w || w.none) throw new Refuse(401, 'Unauthenticated API request'); c.user = w.user; c.token = w.token; rec.user = w.user.login; if (w.token) rec.oauth = true;
      if (!w.token && w.user.used >= w.user.limit) throw new Refuse(402, 'You have used all the API calls of your plan for this year.');
      const hits = routes.map((r) => ({ r, a: r.re.exec(decodeURI(m[2])) })).filter((x) => x.a), hit = hits.find((x) => x.r.method === req.method); if (!hits.length) throw new Refuse(404, 'Not found.'); if (!hit) throw new Refuse(405, 'HTTP 405 Method Not Allowed');
      const reads = /\/(featurescript|translations)$/.test(m[2]); if (c.write && !reads && (w.user.scope === 'read' || (w.token && !/OAuth2Write|write/.test(w.token.scope || 'OAuth2Write')))) throw new Refuse(403, 'Your API key does not allow this.');
      const accept = req.headers.accept || '*/*', out = await hit.r.fn(c, ...hit.a.slice(1).map(decodeURIComponent));
      if (n && n.drop === 'after') return req.socket.destroy();                                       // the work was done, the answer got lost
      if (out && out.bytes) { if (!/\*\/\*|octet-stream|application\/\*/.test(accept)) throw new Refuse(406, 'HTTP 406 Not Acceptable'); return end(200, { 'content-type': out.type, 'content-disposition': `attachment; filename="${out.filename}"` }, out.bytes); }
      if (out && typeof out.status === 'number' && out.requestState === undefined) return end(out.status, out.headers || {});
      if (!/\*\/\*|application\/(json|\*|vnd\.onshape)/.test(accept)) throw new Refuse(406, 'HTTP 406 Not Acceptable'); end(200, { 'content-type': 'application/json;charset=UTF-8' }, JSON.stringify(out));
    } catch (e) { if (e instanceof Refuse) refuse(e); else { if (!opt.quiet) console.error(e); refuse(new Refuse(500, `Internal server error (${e.message})`)); } }
  }

  // ---------------------------------------------------------------- sign-in (oauth.onshape.com)
  const page = (res, title, body, status = 200) => { res.writeHead(status, { 'content-type': 'text/html;charset=UTF-8' }); res.end(`<!doctype html><title>${title}</title><body style="font:15px sans-serif;margin:40px;max-width:760px"><p style="color:#888">Stand-in for Onshape</p><h1 style="font-size:20px">${title}</h1>${body}`); };
  function oauth(req, res, url, raw) {
    const q = url.searchParams, send = (status, o) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(o)); };
    if (url.pathname === '/oauth/authorize' && req.method === 'GET') {
      const back = q.get('redirect_uri'); if (q.get('response_type') !== 'code' || !q.get('client_id') || !back) return page(res, 'Something is wrong with this sign-in link', '<p>response_type=code, client_id and redirect_uri are needed.</p>', 400);
      const mode = q.get('answer') || S.oauth.mode, u = new URL(back); if (q.get('state')) u.searchParams.set('state', q.get('state'));
      if (mode === 'page') { const allow = new URL(url), deny = new URL(url); allow.searchParams.set('answer', 'auto'); deny.searchParams.set('answer', 'deny'); return page(res, 'Junction wants to use your Onshape account', `<p><a id="allow" href="${allow.pathname}${allow.search.replace(/&/g, '&amp;')}">Allow</a> &nbsp; <a id="deny" href="${deny.pathname}${deny.search.replace(/&/g, '&amp;')}">Deny</a></p>`); }
      if (mode === 'deny') u.searchParams.set('error', 'access_denied'); else { const code = hex(); S.codes.set(code, { user: [...S.users.values()].find((x) => x.login === S.oauth.user).id, client: q.get('client_id'), redirect: back, scope: q.get('scope') || 'OAuth2ReadPII OAuth2Read OAuth2Write', until: Date.now() + 60000 }); u.searchParams.set('code', code); }
      res.writeHead(302, { location: u.toString() }); return res.end();
    }
    if (url.pathname === '/oauth/token' && req.method === 'POST') {
      if (!/^application\/x-www-form-urlencoded/i.test(req.headers['content-type'] || '')) return send(415, { error: 'invalid_request', error_description: 'send a form' });
      const b = Object.fromEntries(new URLSearchParams(raw.toString())); S.calls.push({ method: 'POST', path: '/oauth/token', grant: b.grant_type, status: 0, counted: false, at: Date.now() }); const rec = S.calls[S.calls.length - 1], bad = (s, e) => { rec.status = s; send(s, { error: e }); };
      if (!b.client_id || !b.client_secret) return bad(401, 'invalid_client'); let g;
      if (b.grant_type === 'authorization_code') { g = S.codes.get(b.code); S.codes.delete(b.code); if (!g || g.until < Date.now() || g.client !== b.client_id || g.redirect !== b.redirect_uri) return bad(400, 'invalid_grant'); }
      else if (b.grant_type === 'refresh_token') { g = S.refresh.get(b.refresh_token); S.refresh.delete(b.refresh_token); if (!g || g.client !== b.client_id || S.users.get(g.user).revoked) return bad(400, 'invalid_grant'); } else return bad(400, 'unsupported_grant_type');
      const token = 'at_' + hex() + hex(), refresh = 'rt_' + hex() + hex(), keep = { user: g.user, client: g.client, scope: g.scope }; S.tokens.set(token, { ...keep, until: Date.now() + S.oauth.expiresIn * 1000 }); S.refresh.set(refresh, keep); rec.status = 200;
      return send(200, { access_token: token, token_type: 'bearer', refresh_token: refresh, expires_in: S.oauth.expiresIn, scope: g.scope });
    }
    page(res, 'Not found', '', 404);
  }

  // ---------------------------------------------------------------- test controls
  const pick = (o) => { const d = findDoc(o.doc); if (!d) throw new Error('no such document'); const t = o.studio ? d.tabs.get(o.studio) : studioTab(d); return { d, t }; };
  const linked = (d) => { const ps = studioTab(d), b = ps ? boardOf(d, ps) : {}; return { data: b.tab, features: b.fst, studio: ps }; };
  const controls = {
    reset: () => { reset(); return { ok: true }; },
    state: () => ({ origin: ORIGIN, stale: S.stale, appCalls: S.appCalls, users: [...S.users.values()].map(({ secretKey, ...u }) => u), hooks: [...S.hooks.values()].map(hookInfo), sent: S.sent, documents: [...S.docs.values()].map((d) => ({ ...docInfo(d), shares: [...d.shares], microversion: d.microversion, tabs: [...d.tabs.values()].map((t) => ({ ...tabInfo(t), ...(t.features ? { features: t.features, edits: t.edits } : {}), ...(t.contents ? { contents: t.contents } : {}) })) })) }),
    calls: () => S.calls, 'calls/clear': () => { S.calls.length = 0; S.sent.length = 0; return { ok: true }; },
    read: (b) => { const { d, t } = pick(b); return readBack(modelOf(d, t)); },
    // where everything is now, in plain numbers (studio frame, mm and degrees), for comparing with the board
    look: (b) => {
      const { d, t } = pick(b), M = modelOf(d, t), B = M.board, boxOf = (E) => { const P = pointsOf(E); return [0, 1].map((i) => Math.min(...P.map((p) => p[i]))).concat([0, 1].map((i) => Math.max(...P.map((p) => p[i])))).map(r4); };
      return { status: M.status, seq: M.seq, problems: M.problems.map((p) => p.t), others: M.others.length,
        parts: Object.fromEntries([...M.parts.values()].map(({ name, key, h, place: { R, t: p } }) => [name, { key, h, x: r4(p[0]), y: r4(p[1]), z: r4(p[2]), rot: r4(Math.atan2(R[1][0], R[0][0]) * 180 / Math.PI), side: R[2][2] < 0 ? 'bottom' : 'top', flat: Math.abs(Math.abs(R[2][2]) - 1) < 1e-9 }])),
        board: B && { area: r4(areaOf(B.top)), box: boxOf(B.top), t: r4(B.z[1] - B.z[0]), circles: B.top.filter(isCircle).map((e) => [r4(e.c[0]), r4(e.c[1]), r4(2 * e.r)]), pieces: loopsOf(B.top).filter((l) => areaOf(l) > 0).length },
        keepouts: M.keepouts.map((k) => ({ key: k.k, name: k.name, kind: k.kind, z: k.z.map(r4), box: boxOf(k.E), area: r4(areaOf(k.E)) })) };
    },
    data: (b) => { const { d, t } = pick(b), B = boardOf(d, t); if (!B.tab) throw new Error(B.error || 'no Junction board'); return { seen: B.data, tab: JSON.parse(B.tab.history.get(B.tab.mv)), microversion: B.tab.mv }; },
    edit: (b) => {
      const { d, t } = pick(b); const one = (id) => { const e = t.edits.find((x) => x.id === id); if (!e) throw new Error(`no edit ${id}`); return e; }; let id = null;
      if (b.clear) t.edits = []; else if (b.undo) t.edits.pop(); else if (b.remove) t.edits.splice(t.edits.indexOf(one(b.remove)), 1); else if (b.suppress) one(b.suppress).suppressed = true; else if (b.unsuppress) one(b.unsuppress).suppressed = false;
      else {
        if (!['transform', 'movePart', 'pin', 'delete', 'thickness', 'cut', 'add', 'hole', 'fill', 'fillet', 'keepout', 'box', 'prism', 'noBoard', 'secondBoard', 'fail'].includes(b.op)) throw new Error(`unknown op ${b.op}`);
        const { doc, studio, ...e } = b; e.id = id = featureId(); const M = modelOf(d, t);
        const { data } = boardOf(d, t), named = (l) => (l || []).some((x) => x.key === e.key || x.k === e.key || x.name === e.key);
        if (e.key && !['*', 'BOARD'].includes(e.key) && ![[...M.parts.values()], M.keepouts, data && data.holes, data && data.cutouts].some(named)) throw new Error(`nothing called ${e.key} in the model`);
        // A Transform turns about an axis picked now; it stays there when the part gets a new place later.
        if (e.op === 'transform' && e.rotZ && !e.about) { const p = [...M.parts.values()].find((x) => x.key === e.key || x.name === e.key); e.from = p ? p.place.t.slice(0, 2) : [0, 0]; }
        t.edits.push(e); buildModel(boardOf(d, t).data, t.edits);
      }
      changed(d, t); return { id, read: readBack(modelOf(d, t)) };
    },
    tab: (b) => { const { d } = pick(b), t = d.tabs.get(b.tab) || linked(d)[b.tab]; if (!t) throw new Error('no such tab'); if (b.do === 'delete') { d.tabs.delete(t.id); changed(d, null, true); announce(d, t); } else if (b.do === 'rename') { t.name = b.name; changed(d, t); } else throw new Error('do: delete or rename'); return { ok: true, id: t.id }; },
    // a whole Part Studio put into an assembly, at a place (mm, degrees about z, then moved)
    assemble: (b) => {
      const { d } = pick(b), a = b.assembly ? d.tabs.get(b.assembly) : [...d.tabs.values()].find((x) => x.elementType === 'ASSEMBLY'), t = b.studio ? d.tabs.get(b.studio) : studioTab(d); if (!a || a.elementType !== 'ASSEMBLY') throw new Error('no such assembly');
      if (b.clear) a.instances = []; else a.instances.push({ id: featureId(), studio: t.id, T: then(then(turnAbout(b.rotX || 0, [1, 0, 0], [0, 0, 0]), turnZ(b.rotZ || 0, [0, 0])), shift(b.x, b.y, b.z)) }); changed(d, a); return { assembly: a.id, studio: t.id, instances: a.instances.length };
    },
    document: (b) => { if (b.do === 'create') { const d = newDocument([...S.users.values()].find((x) => x.login === (b.user || 'ada')), { name: b.name || 'Enclosure', isPublic: b.public }); return { id: d.id, workspace: d.workspace, url: `https://cad.onshape.com/documents/${d.id}/w/${d.workspace}/e/${studioTab(d).id}`, tabs: [...d.tabs.values()].map(tabInfo) }; } const { d } = pick(b), u = b.user && [...S.users.values()].find((x) => x.login === b.user); if (b.do === 'delete') d.trashed = true; else if (b.do === 'restore') d.trashed = false; else if (b.do === 'share') d.shares.set(u.id, b.role || 'WRITE'); else if (b.do === 'unshare') d.shares.delete(u.id); else if (b.do === 'public') d.isPublic = b.public !== false; else throw new Error('do: create, delete, restore, share, unshare or public'); return { ok: true }; },
    user: (b) => { const u = addUser(b); return { id: u.id, login: u.login, plan: u.plan, limit: u.limit, used: u.used, accessKey: u.accessKey, secretKey: u.secretKey }; },
    revoke: (b) => { const u = [...S.users.values()].find((x) => x.login === b.login); u.revoked = b.revoked !== false; for (const [k, t] of S.tokens) if (t.user === u.id && u.revoked) S.tokens.delete(k); return { ok: true }; },
    next: (b) => { if (b.clear) S.next = []; else S.next.push({ count: 1, ...b }); return { ok: true, waiting: S.next.filter((x) => x.count > 0).length }; },
    webhooks: (b) => Object.assign(S.hookMode, b), fire: (b) => { const { d, t } = pick(b); announce(d, t); return { ok: true }; }, stale: (b) => { S.stale = b.on !== false; return { stale: S.stale }; },
    translations: (b) => Object.assign(S.jobMode, b), oauth: (b) => { if (b.expireTokens) for (const t of S.tokens.values()) t.until = 0; delete b.expireTokens; return Object.assign(S.oauth, b); },
  };
  function control(req, res, url, raw) {
    const send = (s, o) => { res.writeHead(s, { 'content-type': 'application/json' }); res.end(JSON.stringify(o)); }, fn = controls[url.pathname.slice(8)]; if (!fn) return send(404, { error: 'no such control', controls: Object.keys(controls) });
    try { send(200, fn({ ...Object.fromEntries(url.searchParams), ...(raw.length ? JSON.parse(raw.toString()) : {}) })); } catch (e) { send(400, { error: e.message }); }
  }
  /** A page for "Open in Onshape": the tab's name and, for the board, a drawing of what the model holds. */
  function show(res, url) {
    const m = /^\/documents\/([0-9a-f]{24})(?:\/w\/([0-9a-f]{24}))?(?:\/e\/([0-9a-f]{24}))?/.exec(url.pathname), d = m && S.docs.get(m[1]); if (!d || d.trashed) return page(res, 'Document not found', '', 404); const t = d.tabs.get(m[3]), h = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;'); let pic = '';
    if (t && t.elementType === 'PARTSTUDIO') { const M = modelOf(d, t), P = (E) => loopsOf(E).map((l) => 'M' + pointsOf(l).map((p) => `${r4(p[0])} ${r4(-p[1])}`).join('L') + 'Z').join(' '), all = bodiesOf(M).filter((b) => !b.junction || b.name === (M.board && M.board.name)); const xy = all.flatMap((b) => pointsOf(b.E)); if (xy.length) { const x0 = Math.min(...xy.map((p) => p[0])) - 3, x1 = Math.max(...xy.map((p) => p[0])) + 3, y0 = Math.min(...xy.map((p) => -p[1])) - 3, y1 = Math.max(...xy.map((p) => -p[1])) + 3; pic = `<svg viewBox="${x0} ${y0} ${x1 - x0} ${y1 - y0}" style="width:100%;max-height:70vh;background:#f7f7f7">${M.others.map((o) => `<path d="${P(o.E)}" fill="#dde" stroke="#99a" stroke-width=".1"/>`).join('')}${M.board ? `<path d="${P(M.board.top)}" fill="#2a7a4b" fill-rule="evenodd"/>` : ''}${[...M.parts.values()].map((p) => `<path d="${P(p.E.map((e) => planeMove(p.place.R[2][2] < 0 && !e.c ? { ...e, a: [e.a[0], e.a[1]], b: [e.b[0], e.b[1]] } : e, { R: p.place.R, t: p.place.t })))}" fill="#333" fill-opacity=".8"/>`).join('')}${M.keepouts.map((k) => `<path d="${P(k.E)}" fill="#c33" fill-opacity=".3"/>`).join('')}</svg>`; } }
    page(res, `${h(d.name)}${t ? ' / ' + h(t.name) : ''}`, `<p>${[...d.tabs.values()].map((x) => `<a href="/documents/${d.id}/w/${d.workspace}/e/${x.id}">${h(x.name)}</a>`).join(' &middot; ')}</p>${pic}`);
  }

  reset();
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, ORIGIN), chunks = []; try { for await (const c of req) chunks.push(c); } catch { return; } const raw = Buffer.concat(chunks);
    if (url.pathname.startsWith('/__test/')) return control(req, res, url, raw); if (url.pathname.startsWith('/api/')) return api(req, res, url, raw); if (url.pathname.startsWith('/oauth/')) return oauth(req, res, url, raw);
    if (url.pathname.startsWith('/__storage/')) { const f = S.files.get(url.pathname.slice(11)); if (req.headers.authorization) { res.writeHead(400, { 'content-type': 'application/xml' }); return res.end('<Error><Code>InvalidArgument</Code><Message>Only one auth mechanism allowed</Message></Error>'); } if (!f) { res.writeHead(404); return res.end(); } res.writeHead(200, { 'content-type': 'application/octet-stream' }); return res.end(f.data); }
    if (url.pathname.startsWith('/documents/')) return show(res, url); page(res, 'Stand-in for Onshape', '<p>See the top of scripts/fake-onshape.mjs.</p>', url.pathname === '/' ? 200 : 404);
  });
  await new Promise((ok, no) => { server.once('error', no); server.listen(opt.port, '127.0.0.1', ok); });
  ORIGIN = `http://127.0.0.1:${server.address().port}`;
  return { url: ORIGIN, port: server.address().port, state: S, controls, close: () => new Promise((r) => { for (const h of S.timers) clearTimeout(h); server.close(r); server.closeAllConnections?.(); }) };
}

if (process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) {
  const a = process.argv.slice(2), has = (k) => a.includes(`--${k}`), val = (k) => { const i = a.indexOf(`--${k}`); return i >= 0 && a[i + 1] && !a[i + 1].startsWith('--') ? a[i + 1] : undefined; };
  const f = await startFake({ port: +(val('port') || process.env.FAKE_ONSHAPE_PORT || 8130), free: has('free'), staleImports: has('stale-imports'), limit: val('limit') ? +val('limit') : null, registerLate: has('register-late'), fs: has('fs') ? val('fs') || true : false, quiet: has('quiet') });
  console.log(`Stand-in Onshape on ${f.url}   KC_ONSHAPE_TEST_BASE=${f.url}   keys: fakeAccessAda / fakeSecretAda (Free plan: fakeAccessFred / fakeSecretFred)`);
  for (const s of ['SIGINT', 'SIGTERM']) process.on(s, () => { f.close().then(() => process.exit(0)); });
}
