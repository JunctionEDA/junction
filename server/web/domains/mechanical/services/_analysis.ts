// _analysis.ts — what the analysis services share: which bodies are asked about, and each one's mesh.  The
// mesh is made the way the page's is (kernel/tessellate.ts at the body's own quality), so a service's per-vertex
// values line up with the vertices the page already holds for the same `rev`.
import type { BodyMesh } from "../kernel/protocol";
import type { ServiceContext } from "../kernel/service";
import { tessellate } from "../kernel/tessellate";
import type { Body } from "../kernel/types";

export function bodiesAsked(ctx: ServiceContext, args: { body?: string; bodies?: string[] | null }): Body[] {
  const wanted = args.body ? [args.body] : args.bodies && args.bodies.length ? args.bodies : null;
  const bodies = wanted ? ctx.state.bodies.filter((b) => wanted.includes(b.id)) : ctx.state.bodies.filter((b) => !b.reference);
  if (wanted && bodies.length !== wanted.length) throw ctx.fail("A body to analyse no longer exists.");
  if (!bodies.length) throw ctx.fail("There is nothing to analyse yet.");
  return bodies;
}

export const meshOf = (ctx: ServiceContext, body: Body): BodyMesh => tessellate(ctx.k, body);

/** A direction from what a caller gives: a vector, or "x" / "y" / "z" with an optional minus. */
export function directionOf(ctx: ServiceContext, d: unknown): [number, number, number] {
  if (typeof d === "string") {
    const m = d.trim().toLowerCase().match(/^([+-]?)([xyz])$/);
    if (m) { const v: [number, number, number] = [0, 0, 0]; v["xyz".indexOf(m[2])] = m[1] === "-" ? -1 : 1; return v; }
  }
  if (Array.isArray(d) && d.length === 3 && d.every((x) => typeof x === "number" && Number.isFinite(x)) && Math.hypot(d[0], d[1], d[2]) > 1e-9) return [d[0], d[1], d[2]];
  if (d === undefined || d === null) return [0, 0, 1];
  throw ctx.fail("The direction is three numbers [x, y, z], or \"x\", \"y\", \"z\", \"-z\".");
}
