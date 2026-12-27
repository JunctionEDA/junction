// analysis-checks.ts — the surface analyses as checks of cad_check: "draft" (faces against a pull direction),
// "curvature" (the tightest radius of each part, and of each curved face), "continuity" (how the faces meet
// along every edge: sharp, tangent or curvature-continuous; edges that are nearly but not quite smooth are
// findings), and one edge looked at closely (`edge`: its curvature comb and the angle between its faces).
// The numbers are inspect/analysis.ts's; the worker services of the same names give a page the same.
import { combOf, curvatureOf, dihedralOf, draftOfMesh } from "../inspect/analysis";
import type { Kernel } from "../kernel/occ";
import type { BodyMesh } from "../kernel/protocol";
import type { NamedShape, Shape } from "../kernel/types";
import { cncCheck, directionFrom, printCheck, sheetCheck, type Finding } from "../services/_manufacture";
import { minDistance } from "../services/_measure-kernel";
import { addReference } from "./reference";

/* eslint-disable @typescript-eslint/no-explicit-any */

export const ANALYSIS_CHECKS = ["draft", "curvature", "continuity", "print", "cnc", "sheet"];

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
  manufactureChecks(k0, parts, partWord, a, want, out, findings, fail);
  if (a.edge && want.some((w) => ["draft", "curvature", "continuity"].includes(w))) {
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

// ---------------------------------------------------------------- manufacturability: print, cnc, sheet

/** The checks' options: `limits` of cad_check, or the same keys beside it. */
const limitsOf = (a: any): any => ({ ...a, ...(a.limits && typeof a.limits === "object" ? a.limits : {}) });
const lines = (name: string, list: readonly Finding[], findings: string[]): void => { for (const f of list) if (f.severity !== "info") findings.push(`${name}: ${f.text}`); };

/**
 * "print", "cnc" and "sheet" of cad_check (services/_manufacture.ts; the worker services check-print, check-cnc and
 * check-sheet give a page the same with the per-vertex values).  A part is checked in its own space.
 */
export function manufactureChecks(k: Kernel | null, parts: readonly Part[], partWord: string, a: any, want: readonly string[], out: any, findings: string[], fail: (m: string) => Error): void {
  const some = parts.slice(0, 12), o = limitsOf(a);
  if (want.includes("print")) {
    const direction = o.direction === undefined ? [0, 0, 1] as [number, number, number] : directionFrom(o.direction);
    if (!direction) throw fail("limits.direction (which way is up on the printer) is \"z\", \"-x\" or three numbers.");
    const printer = Array.isArray(o.printer) && o.printer.length === 3 && o.printer.every((v: any) => typeof v === "number" && v > 0) ? o.printer : undefined;
    out.print = some.map((p) => {
      const { values, limits, direction: d, faces, findings: found, ...r } = printCheck(p.mesh, { ...o, direction, printer });
      void values; void limits; void d;
      lines(p.name, found, findings);
      return { [partWord]: p.name, ...r, faces: faces.slice(0, 20), notes: found.filter((f) => f.severity === "info").map((f) => f.text) };
    });
    // print-in-place: parts printed together must stay apart
    const gap = typeof o.min_clearance === "number" && o.min_clearance > 0 ? o.min_clearance : 0.3, near: any[] = [];
    if (k) for (let i = 0; i < some.length && near.length < 30; i++) for (let j = i + 1; j < some.length && near.length < 30; j++) {
      if (!some[i].shape || !some[j].shape || (some[i] as any).transform || (some[j] as any).transform) continue;
      const d = minDistance(k, some[i].shape as Shape, some[j].shape as Shape);
      if (!d || d.distance > 5) continue;
      near.push({ a: some[i].name, b: some[j].name, distance_mm: r3(d.distance) });
      if (d.distance < gap - 1e-9) findings.push(`${some[i].name} and ${some[j].name} are ${r3(d.distance)} mm apart: printed together they fuse under ${gap} mm.`);
    }
    if (near.length) out.print_clearances = near;
    out.print_note = `Up is [${direction.join(", ")}]. Overhang: degrees a face leans past upright (over max_overhang needs support); support_volume is the column under what overhangs (mm3, an estimate); orientations lists better ways up, best first.`;
  }
  if (want.includes("cnc")) {
    const setups = (Array.isArray(o.setups) && o.setups.length ? o.setups : ["z"]).map((s: unknown) => { const d = directionFrom(s); if (!d) throw fail("limits.setups is a list of tool directions, each \"z\", \"-x\" or three numbers (from the part to the spindle)."); return d; });
    out.cnc = some.map((p) => {
      const { values, limits, setups: s, findings: found, ...r } = cncCheck(p.mesh, { ...o, setups });
      void values; void limits; void s;
      lines(p.name, found, findings);
      return { [partWord]: p.name, ...r, sharp_corners: r.sharp_corners.slice(0, 20), pockets: r.pockets.slice(0, 12), unreachable: r.unreachable.slice(0, 20), notes: found.filter((f) => f.severity === "info").map((f) => f.text) };
    });
    out.cnc_note = `3-axis milling from ${setups.length} setup${setups.length === 1 ? "" : "s"} (${setups.map((s: number[]) => `[${s.join(", ")}]`).join(", ")}: part to spindle). unreachable: mm2 no setup's tool can touch; pockets: depth over the cutter's diameter.`;
  }
  if (want.includes("sheet")) {
    out.sheet = some.map((p) => {
      const { values, findings: found, ...r } = sheetCheck(p.mesh, o);
      void values;
      lines(p.name, found, findings);
      return { [partWord]: p.name, ...r, holes: r.holes.slice(0, 20), slots: r.slots.slice(0, 20) };
    });
    out.sheet_note = "A part cut from sheet: holes, slots and webs against the sheet's thickness (the distance between its two largest faces unless limits.thickness says).";
  }
}

/** The cad_reference page "manufacture". */
export const manufacturePage = (): string => `# Manufacturability checks (cad_check)

cad_check { checks: ["print"] | ["cnc"] | ["sheet"], limits?: { … } } checks each part in its own space and lists what
is wrong as findings (with the face's name and a point), plus the numbers. Millimetres and degrees.

## print: 3D printing
limits: direction (which way is up: "z", "-y", [x, y, z]; z), max_overhang (degrees from upright a face may lean; 45),
max_bridge (10), nozzle (0.4), min_wall (two nozzles), min_hole (2), printer ([220, 220, 250]), min_clearance (between
parts printed together; 0.3), orient (false: skip the search).
Per part: faces (each overhanging face: kind overhang or bridge, area, max_angle, span of a flat ceiling), overhang_area,
support_volume (the column under every overhang down to what it lands on; an estimate), bed_area (what rests on the
bed), size and fits (the printer's volume), min_wall, small_holes, orientations (ways up, best first: up, the face to
put down, overhang_area, support_volume, bed_area, height). Findings: overhangs, flat spans over max_bridge, a wall
thinner than the nozzle, holes that close up, nothing flat on the bed, larger than the printer, parts that would fuse.
To act on it: turn the part (a Transform feature) the way orientations says, add a chamfer under an overhang (45° prints),
or the teardrop and elephant-foot features (cad_feature_types family fab).

## cnc: 3-axis milling
limits: setups (tool directions, from the part to the spindle: ["z"] is one setup from above; ["z", "-z"] adds a flip),
tool_diameter (3), max_depth_ratio (4), min_wall (1).
Per part: sharp_corners (inside corners with no radius that are not a floor-to-wall corner of a setup; along_tool: a
vertical corner, which needs a radius or a dog-bone: feature cf-fab-dogbone), tight_radii (inside radii under the
cutter's), min_internal_radius, pockets (floor, depth, depth over tool diameter), unreachable (area of each face no
setup's tool can touch: undercuts), unreachable_area, min_wall.

## sheet: laser, water jet, punch
limits: thickness (measured when left out), min_hole_ratio, min_slot_ratio, min_web_ratio (multiples of the thickness; 1).
Per part: thickness, holes, slots (the gap across each cut wall), min_web (the narrowest strip of material between cuts).

The worker services check-print, check-cnc and check-sheet return the same with values: one number per mesh vertex.
`;
addReference("manufacture", "Checking a part for 3D printing, milling and sheet cutting", manufacturePage);
