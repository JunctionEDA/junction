// fasten-ghost.ts — what Fasten shows in the model before anything is placed: a ghost of each piece of the plan
// (tools/fasten.ts, model/fasten.ts planFasten): the screw (head and shank), the washers, the nut, drawn from the
// dimensions in HARDWARE where each piece will stand.  The real parts come from the standard parts the server draws
// once Fasten is accepted; these are plain round (and hexagonal) solids of the same size, good enough to see the
// fit: how far the screw goes in, whether a nut is on, where a washer sits.
//
// A piece's own space is the plan's: +Z out of the hole on the head's side, the origin where it seats.
import type { BodyMesh, Vec3 } from "../../mechanical/api";
import type { FastenPiece, FastenProposal, HeadType } from "../model/fasten";
import type { SourcePiece } from "../sources/types";
import type { Transform } from "../document/format";

/** A closed solid of revolution or a prism: `sides` round the Z axis, radius `r` (and a bore `bore`) from z0 to z1; `r1`: a cone to that radius at z1. */
function solid(sides: number, r: number, z0: number, z1: number, o: { bore?: number; r1?: number; turn?: number } = {}): BodyMesh {
  const pos: number[] = [], nrm: number[] = [], edge: number[] = [];
  const bore = o.bore || 0, rTop = o.r1 ?? r, turn = o.turn || 0;
  const ring = (rad: number, z: number, i: number): Vec3 => { const a = turn + (i / sides) * Math.PI * 2; return [Math.cos(a) * rad, Math.sin(a) * rad, z]; };
  const tri = (a: Vec3, b: Vec3, c: Vec3): void => {
    const u = [b[0] - a[0], b[1] - a[1], b[2] - a[2]], v = [c[0] - a[0], c[1] - a[1], c[2] - a[2]];
    const n = [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]], l = Math.hypot(n[0], n[1], n[2]) || 1;
    for (const p of [a, b, c]) { pos.push(p[0], p[1], p[2]); nrm.push(n[0] / l, n[1] / l, n[2] / l); }
  };
  const quad = (a: Vec3, b: Vec3, c: Vec3, d: Vec3): void => { tri(a, b, c); tri(a, c, d); };
  const line = (a: Vec3, b: Vec3): void => { edge.push(a[0], a[1], a[2], b[0], b[1], b[2]); };
  for (let i = 0; i < sides; i++) {
    const j = i + 1;
    const a0 = ring(r, z0, i), b0 = ring(r, z0, j), a1 = ring(rTop, z1, i), b1 = ring(rTop, z1, j);
    quad(a0, b0, b1, a1);
    line(a0, b0); line(a1, b1);
    if (sides <= 8) line(a0, a1);   // a hexagon's corners are edges; a round side has none
    if (bore > 0) {
      const c0 = ring(bore, z0, i), d0 = ring(bore, z0, j), c1 = ring(bore, z1, i), d1 = ring(bore, z1, j);
      quad(d0, c0, c1, d1);
      quad(c0, d0, b0, a0); quad(a1, b1, d1, c1);
      line(c0, d0); line(c1, d1);
    } else {
      const m0: Vec3 = [0, 0, z0], m1: Vec3 = [0, 0, z1];
      tri(m0, b0, a0); tri(m1, a1, b1);
    }
  }
  const n = pos.length / 3, indices = new Uint32Array(n);
  for (let i = 0; i < n; i++) indices[i] = i;
  const hi = Math.max(r, rTop);
  return {
    positions: new Float32Array(pos), normals: new Float32Array(nrm), indices,
    faces: { names: ["ghost"], start: new Uint32Array([0]), count: new Uint32Array([n]) },
    edges: { names: ["ghost"], positions: new Float32Array(edge), start: new Uint32Array([0]), count: new Uint32Array([edge.length / 3]) },
    vertices: { names: [], positions: new Float32Array(0) },
    bbox: [-hi, -hi, Math.min(z0, z1), hi, hi, Math.max(z0, z1)],
  };
}

const ROUND = 28;
const cache = new Map<string, SourcePiece[]>();
/** The same pieces for the same sizes: the scene uploads a mesh once and the ghost does not flicker as the form changes. */
function cached(key: string, make: () => SourcePiece[]): SourcePiece[] {
  let got = cache.get(key);
  if (!got) { got = make(); cache.set(key, got); if (cache.size > 64) cache.delete(cache.keys().next().value as string); }
  return got;
}
const piece = (id: string, mesh: BodyMesh): SourcePiece => ({ id, name: id, mesh, transform: null });

/** The screw: its head above the seat (a flat head's cone below it) and its shank down the hole. */
function screw(p: FastenProposal): SourcePiece[] {
  const h = p.hardware, head: HeadType = p.head, dim = h.head[head] || h.head.socket!, d = h.d, L = p.length;
  return cached(`screw|${h.size}|${head}|${L}`, () => {
    const shank = piece("shank", solid(ROUND, d / 2, -L, 0));
    if (head === "flat") return [shank, piece("head", solid(ROUND, d / 2, -dim[1], 0, { r1: dim[0] / 2 }))];
    if (head === "hex") return [shank, piece("head", solid(6, dim[0] / Math.sqrt(3), 0, dim[1], { turn: Math.PI / 6 }))];
    return [shank, piece("head", solid(ROUND, dim[0] / 2, 0, dim[1]))];
  });
}
const washer = (p: FastenProposal): SourcePiece[] => { const [bore, out, t] = p.hardware.washer; return cached(`washer|${p.hardware.size}`, () => [piece("washer", solid(ROUND, out / 2, 0, t, { bore: bore / 2 }))]); };
// a nut stands from its origin (planFasten puts it its height beyond the exit) back up to the part, along +Z
const nut = (p: FastenProposal): SourcePiece[] => { const [af, hgt] = p.hardware.nut; return cached(`nut|${p.hardware.size}`, () => [piece("nut", solid(6, af / Math.sqrt(3), 0, hgt, { bore: p.hardware.d / 2, turn: Math.PI / 6 }))]); };

/** The ghosts of a plan's pieces, each where it will stand. */
export function fastenGhosts(pieces: readonly FastenPiece[], p: FastenProposal): { pieces: SourcePiece[]; transform: Transform }[] {
  return pieces.map((x) => ({ pieces: x.what === "screw" ? screw(p) : x.what === "nut" ? nut(p) : washer(p), transform: x.transform }));
}
