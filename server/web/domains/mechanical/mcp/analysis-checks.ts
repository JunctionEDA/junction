// analysis-checks.ts — the surface analyses as checks of cad_check: "draft" (faces against a pull direction),
// "curvature" (the tightest radius of each part, and of each curved face), "continuity" (how the faces meet
// along every edge: sharp, tangent or curvature-continuous; edges that are nearly but not quite smooth are
// findings), and one edge looked at closely (`edge`: its curvature comb and the angle between its faces).
// The numbers are inspect/analysis.ts's; the worker services of the same names give a page the same.
import { combOf, curvatureOf, dihedralOf, draftOfMesh } from "../inspect/analysis";
import type { Kernel } from "../kernel/occ";
import type { BodyMesh } from "../kernel/protocol";
import type { NamedShape, Shape } from "../kernel/types";

/* eslint-disable @typescript-eslint/no-explicit-any */

export const ANALYSIS_CHECKS = ["draft", "curvature", "continuity"];

interface Part { name: string; body: string; mesh: BodyMesh; shape: unknown | null }
const r3 = (v: number): number => Math.round(v * 1e3) / 1e3;

/** The kernel's faces (or edges) of a part under the names its mesh gives them, when the two line up. */
function named(k: Kernel, part: Part, kind: "face" | "edge"): NamedShape[] | null {
  if (!part.shape) return null;
  const shapes = k.sub(part.shape as Shape, kind), names = kind === "face" ? part.mesh.faces.names : part.mesh.edges.names;
  if (kind === "face") return shapes.length === names.length ? shapes.map((shape, i) => ({ name: names[i], shape })) : null;
  return shapes.map((shape, i) => ({ name: shapes.length === names.length ? names[i] : `#${i + 1}`, shape }));
}

function direction(v: unknown, fail: (m: string) => Error): [number, number, number] {
  if (v === undefined || v === null) return [0, 0, 1];
  if (typeof v === "string") {
    const m = v.trim().toLowerCase().match(/^([+-]?)([xyz])$/);
    if (m) { const d: [number, number, number] = [0, 0, 0]; d["xyz".indexOf(m[2])] = m[1] === "-" ? -1 : 1; return d; }
    const n = v.split(/[\s,;]+/).filter(Boolean).map(Number);
    if (n.length === 3 && n.every((x) => Number.isFinite(x))) v = n;
  }
  if (Array.isArray(v) && v.length === 3 && v.every((x) => typeof x === "number") && Math.hypot(v[0], v[1], v[2]) > 1e-9) return [v[0], v[1], v[2]];
  throw fail("pull_direction is \"x\", \"y\", \"z\", \"-z\" or three numbers as \"1,0,0\" (z when left out).");
}

/** Run the analysis checks asked for into `out`, adding what is wrong to `findings`. */
export function analysisChecks(k0: Kernel | null, parts: readonly Part[], partWord: string, a: any, want: readonly string[], out: any, findings: string[], fail: (m: string) => Error): void {
  const some = parts.slice(0, 12);
  // draft reads the mesh alone; the others read the surfaces, which need the kernel and the parts' shapes
  const k = k0 as Kernel;
  if (!k0 && (want.includes("curvature") || want.includes("continuity") || a.edge !== undefined)) throw fail("The curvature and continuity checks need the document's shapes, which are not loaded.");
  if (want.includes("draft")) {
    const d = direction(a.pull_direction, fail), limit = typeof a.min_draft === "number" && a.min_draft > 0 ? a.min_draft : null;
    out.draft = some.map((p) => {
      const r = draftOfMesh(p.mesh, d, limit ?? 0);
      const short = r.faces.filter((f) => f.class === "low" || f.class === "split");
      if (limit !== null) for (const f of short.slice(0, 12)) findings.push(f.class === "split" ? `${p.name}: face ${f.name} leans both ways from the pull direction (${f.min}° to ${f.max}°): the parting line crosses it.` : `${p.name}: face ${f.name} has ${r3(Math.min(Math.abs(f.min), Math.abs(f.max)))}° of draft, under the ${limit}° asked for.`);
      return { [partWord]: p.name, faces: r.counts, ...(short.length ? { low_or_split: short.slice(0, 20).map((f) => ({ face: f.name, min_deg: f.min, max_deg: f.max, class: f.class })) } : {}) };
    });
    out.draft_note = `Degrees each face leans back from the pull direction [${d.join(", ")}]: positive faces it, 0 is a wall parallel to it, negative faces away (the other half of the mould). low: under min_draft somewhere; split: leans both ways.`;
  }
  if (want.includes("curvature")) {
    const limit = typeof a.min_radius === "number" && a.min_radius > 0 ? a.min_radius : null;
    out.curvature = some.map((p) => {
      const faces = named(k, p, "face");
      if (!faces) return { [partWord]: p.name, note: "not analysed: this part's surfaces could not be matched to its mesh" };
      const r = curvatureOf(k, faces, p.mesh, "radius");
      const curved = r.faces.filter((f) => f.minRadius !== null).sort((x, y) => x.minRadius! - y.minRadius!);
      if (limit !== null) for (const f of curved.filter((x) => x.minRadius! < limit).slice(0, 12)) findings.push(`${p.name}: face ${f.name} bends to a ${f.minRadius} mm radius near [${f.at!.join(", ")}], tighter than the ${limit} mm asked for.`);
      return { [partWord]: p.name, min_radius_mm: r.minRadius, face: r.face, near: r.at, tightest: curved.slice(0, 8).map((f) => ({ face: f.name, surface: f.type, min_radius_mm: f.minRadius, mean_per_mm: [r3(f.mean[0]), r3(f.mean[1])] })) };
    });
    out.curvature_note = "The tightest bend of each curved face (mm), sampled at the mesh's points; mean curvature is positive where the surface bulges out of the material.";
  }
  if (want.includes("continuity")) {
    out.continuity = some.map((p) => {
      const faces = named(k, p, "face") || (p.shape ? k.sub(p.shape as Shape, "face").map((shape, i) => ({ name: `#${i + 1}`, shape })) : null), edges = named(k, p, "edge");
      if (!faces || !edges) return { [partWord]: p.name, note: "not analysed: this host cannot build the part" };
      if (edges.length > 600) return { [partWord]: p.name, note: `not analysed: ${edges.length} edges is more than this check takes (600)` };
      const counts = { sharp: 0, tangent: 0, curvature: 0 }, creases: any[] = [];
      const of = new Map<number, { name: string; shape: Shape }[]>();
      for (const f of faces) for (const e of k.sub(f.shape, "edge")) { const h = k.hash(e); if (!of.has(h)) of.set(h, []); of.get(h)!.push({ name: f.name, shape: e }); }
      for (const e of edges) {
        const around = (of.get(k.hash(e.shape)) || []).filter((x) => x.shape.IsSame(e.shape)).map((x) => faces.find((f) => f.name === x.name)!);
        if (around.length !== 2 || around[0].name === around[1].name) continue;
        const d = dihedralOf(k, e.shape, around[0].shape, around[1].shape, 4);
        counts[d.continuity]++;
        if (d.max > 0.1 && d.max < 5) { creases.push({ edge: e.name, faces: around.map((f) => f.name), angle_deg: d.max }); if (creases.length <= 12) findings.push(`${p.name}: faces ${around[0].name} and ${around[1].name} meet at ${d.max}° along ${e.name}: nearly smooth, but a crease.`); }
      }
      return { [partWord]: p.name, edges: counts, ...(creases.length ? { creases: creases.slice(0, 20) } : {}) };
    });
    out.continuity_note = "How the two faces meet along each edge: sharp, tangent (smooth, G1) or curvature (bending alike across the edge, G2). A crease is an edge under 5° that is not smooth.";
  }
  if (a.edge && want.some((w) => ANALYSIS_CHECKS.includes(w))) {
    const name = String(typeof a.edge === "object" ? a.edge.name || "" : a.edge), body = typeof a.edge === "object" ? a.edge.body : null;
    const p = parts.find((x) => body && (x.body === body || x.name === body) && x.mesh.edges.names.includes(name)) || parts.find((x) => x.mesh.edges.names.includes(name));
    const edges = p ? named(k, p, "edge") : null, e = edges && edges.find((x) => x.name === name);
    if (!p || !e) throw fail("edge is an edge's exact name, as cad_find_geometry lists it.");
    const comb = combOf(k, e.shape, 8);
    const faces = (named(k, p, "face") || []).filter((f) => k.sub(f.shape, "edge").some((x) => x.IsSame(e.shape)));
    const d = faces.length === 2 ? dihedralOf(k, e.shape, faces[0].shape, faces[1].shape, 8) : null;
    out.edge = {
      edge: name, length_mm: r3(comb.length), min_radius_mm: comb.minRadius === null ? null : r3(comb.minRadius),
      comb: comb.curvature.map((c, i) => ({ at: [r3(comb.points[i * 3]), r3(comb.points[i * 3 + 1]), r3(comb.points[i * 3 + 2])], curvature_per_mm: Math.round(c * 1e5) / 1e5 })),
      ...(d ? { faces: faces.map((f) => f.name), angle_deg: [d.min, d.max], continuity: d.continuity, ...(d.continuity === "sharp" ? { corner: d.convex ? "outside" : "inside" } : {}) } : {}),
    };
  }
}
