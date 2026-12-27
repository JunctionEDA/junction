// import-mesh.ts — the Import mesh feature: an STL (binary or ASCII), OBJ or 3MF file stored with the project,
// brought into the part studio as bodies.
//
// params: { file: { docId, path, name, bytes, format? } | null, as: "mesh" | "solid", unit, scale, split }
//
//   as     "mesh"   every triangle is a flat face of the body.  A closed mesh is a solid all the same: it has a
//                   volume and a mass, it can be sectioned, cut, added to, exported and placed in an assembly.
//                   An open mesh is a surface.
//          "solid"  Convert to solid: as above, then the triangles that lie in one plane are merged into one
//                   face (a cube of 12 triangles: 6 faces).  Refused, with the count of open edges, when the
//                   mesh is not closed.
//   unit   what one unit of the file is.  STL and OBJ do not say: "file" reads them as millimetres; 3MF says.
//   scale  a factor on top of the unit
//   split  "solids": each separate piece of the mesh is a body (at most 60; beyond that they stay one body);
//          "one": the whole file is one body
//
// Names.  A face is `<feature>:s<body>:f<face>`, by the body's place and the face's place in the kernel's
// order.  The order is fixed for a given file and the same options; another file, or the other `as`, gives
// other faces, and references to them are then lost like any other.
//
//   reduce true: a file of more than 60,000 triangles is brought in reduced to that many (vertex clustering,
//          kernel/ops/exchange-meshread.ts reduceMesh), with a warning that says from how many, to how many and
//          how coarse.  A file within the limit is not touched.
//
// What it does not do: keep a mesh as a mesh.  There is no mesh body in this kernel (see
// kernel/ops/exchange-meshsolid.ts), so a mesh of more than 60,000 triangles is refused unless `reduce` is on.
import { defineFeature } from "../core/feature";
import { projectFileBytes, type ProjectFileRef } from "../kernel/ops/exchange-files";
import type { MeshPart } from "../kernel/ops/exchange-mesh";
import { meshFormat, meshStats, readMeshFile, reduceMesh, scaleMesh, weld, type MeshFormat, type MeshStats } from "../kernel/ops/exchange-meshread";
import { MAX_FACETS, facetBodies, type FacetBody } from "../kernel/ops/exchange-meshsolid";
import { UNIT_MM, type LengthUnit } from "../kernel/ops/exchange-step";
import type { EvalContext } from "../kernel/types";

export interface ImportMeshParams {
  [key: string]: any;   // eslint-disable-line @typescript-eslint/no-explicit-any
  file: (ProjectFileRef & { format?: MeshFormat }) | null;
  as: "mesh" | "solid";
  unit: "file" | LengthUnit;
  scale: number;
  split: "solids" | "one";
  /** bring a mesh over the limit in reduced, instead of refusing it */
  reduce?: boolean;
}

const MAX_BODIES = 60;
const stem = (p: string): string => (p.split("/").pop() || p).replace(/\.[^.]+$/, "");
const n3 = (v: number): string => { const a = Math.abs(v); return a >= 1000 ? v.toFixed(0) : a >= 10 ? String(+v.toFixed(1)) : String(+v.toFixed(3)); };

/** One line about a mesh, for the feature's note: "12 triangles · 10 × 10 × 10 mm · closed · 1000 mm³ · 600 mm²". */
export function meshSummary(s: MeshStats): string {
  const b = s.bbox;
  const parts = [`${s.triangles.toLocaleString("en-US")} ${s.triangles === 1 ? "triangle" : "triangles"}`, `${n3(b[3] - b[0])} × ${n3(b[4] - b[1])} × ${n3(b[5] - b[2])} mm`];
  if (s.closed) parts.push("closed", `${n3(Math.abs(s.volume))} mm³`);
  else parts.push(`open (${s.openEdges ? `${s.openEdges} open ${s.openEdges === 1 ? "edge" : "edges"}` : ""}${s.openEdges && s.badEdges ? ", " : ""}${s.badEdges ? `${s.badEdges} ${s.badEdges === 1 ? "edge" : "edges"} shared by more than two triangles` : ""})`);
  parts.push(`${n3(s.area)} mm²`);
  return parts.join(" · ");
}

export default defineFeature<ImportMeshParams>({
  type: "import-mesh",
  title: "Import mesh",
  icon: '<path class="f" d="M12 3l8 4.5v9L12 21l-8-4.5v-9z"/><path d="M12 3l8 4.5v9L12 21l-8-4.5v-9zM4 7.5l8 4.5 8-4.5M12 12v9M4 16.5l8-4.5M12 3v9l8 4.5"/>',
  hint: "An STL, OBJ or 3MF file as a body: its triangles as faces, or converted to a solid with flat faces merged",
  keywords: "stl obj 3mf mesh scan triangles convert solid import",
  toolbar: false,
  defaults: () => ({ file: null, as: "mesh", unit: "file", scale: 1, split: "solids" }),   // reduce is off unless the feature has it
  schema: [
    { key: "as", label: "Bring in as", kind: "enum", options: [{ value: "mesh", label: "Mesh (a face per triangle)" }, { value: "solid", label: "Solid (flat faces merged)" }], hint: "Convert to solid merges the triangles that lie in one plane; the mesh must be closed" },
    { key: "unit", label: "File unit", kind: "enum", options: [{ value: "file", label: "As the file says (else mm)" }, { value: "mm", label: "Millimetres" }, { value: "cm", label: "Centimetres" }, { value: "m", label: "Metres" }, { value: "in", label: "Inches" }], hint: "STL and OBJ files do not say their unit" },
    { key: "scale", label: "Scale", kind: "number", unit: "none", min: 1e-6, hint: "A factor on every length of the file" },
    { key: "split", label: "Bodies", kind: "enum", options: [{ value: "solids", label: "One per separate piece" }, { value: "one", label: "One body" }] },
    { key: "reduce", label: "Reduce a large mesh", kind: "boolean", hint: `A file of more than ${MAX_FACETS.toLocaleString("en-US")} triangles is brought in with that many: nearby corners are merged, so fine detail is lost` },
  ],
  async evaluate(ctx: EvalContext, p: ImportMeshParams) {
    const file = p.file;
    if (!file || !file.docId) throw ctx.fail("Choose a mesh file (STL, OBJ or 3MF) to import.");
    const fileName = file.name || stem(file.path);
    const scale = p.scale === undefined || p.scale === null ? 1 : Number(p.scale);
    if (!(scale > 0) || !Number.isFinite(scale)) throw ctx.fail("The scale must be more than zero.");
    const bytes = await projectFileBytes(file);
    const format = file.format || meshFormat(file.path || fileName, bytes.subarray(0, 256));
    if (!format) throw ctx.fail(`“${fileName}” is not an STL, OBJ or 3MF file.`);
    let read;
    try { read = await readMeshFile(bytes, format, fileName); } catch (e) { throw ctx.fail(e instanceof Error ? e.message : String(e)); }
    const unit: LengthUnit = p.unit && p.unit !== "file" && p.unit in UNIT_MM ? (p.unit as LengthUnit) : read.unit || "mm";
    const factor = UNIT_MM[unit] * scale;
    const total = read.parts.reduce((n, m) => n + m.indices.length / 3, 0);
    const reduce = total > MAX_FACETS && p.reduce === true;
    if (total > MAX_FACETS && !reduce) throw ctx.fail(`“${fileName}” has ${total.toLocaleString("en-US")} triangles; Junction turns each one into a face and takes up to ${MAX_FACETS.toLocaleString("en-US")}. Turn on “Reduce a large mesh” to bring it in with that many (fine detail is lost), or reduce it first with more care (in MeshLab: Filters › Remeshing › Quadric Edge Collapse Decimation; in Blender: the Decimate modifier) and import it again.`);
    const fid = ctx.feature.id;
    const one = p.split === "one";
    const made: { body: FacetBody; name: string }[] = [];
    const lines: string[] = [];
    let open = 0, lost = 0, dropped = 0, reducedTo = 0, cell = 0;
    try {
      // "one": the file's parts are one mesh, so that everything is one body
      const meshes: MeshPart[] = one && read.parts.length > 1 ? [merge(read.parts, stem(fileName))] : read.parts;
      for (const raw of meshes) {
        let mesh = weld(scaleMesh(raw, factor));
        dropped += mesh.dropped;
        if (reduce) {
          // each part gets its share of the limit, by how many triangles it has
          const r = reduceMesh(mesh, Math.max(4, Math.floor((MAX_FACETS * (raw.indices.length / 3)) / total)));
          mesh = { ...r.mesh, dropped: 0 };
          reducedTo += r.to; cell = Math.max(cell, r.cell);
        }
        if (!mesh.indices.length) continue;
        const stats = meshStats(mesh);
        lines.push((meshes.length > 1 ? `${raw.name}: ` : "") + meshSummary(stats));
        if (p.as === "solid" && !stats.closed) {
          throw ctx.fail(`“${meshes.length > 1 ? raw.name : fileName}” cannot be converted to a solid: the mesh is not closed (${stats.openEdges} open ${stats.openEdges === 1 ? "edge" : "edges"}${stats.badEdges ? `, ${stats.badEdges} shared by more than two triangles` : ""}). Repair it in a mesh tool, or bring it in as a mesh: it will be a surface.`);
        }
        let r;
        try { r = facetBodies(ctx.k, mesh, { unify: p.as === "solid", one }); } catch (e) { throw ctx.fail(e instanceof Error ? e.message : ctx.k.describe(e)); }
        let list = r.bodies;
        if (!one && list.length > MAX_BODIES) {
          // a scan in hundreds of fragments: one body, not hundreds of parts
          for (const b of list) { try { (b.shape as never as { delete(): void }).delete(); } catch (x) { /* gone */ } }
          try { r = facetBodies(ctx.k, mesh, { unify: p.as === "solid", one: true }); } catch (e) { throw ctx.fail(e instanceof Error ? e.message : ctx.k.describe(e)); }
          ctx.warn(`The mesh is in ${list.length} separate pieces: they are kept as one body.`);
          list = r.bodies;
        }
        open += r.open; lost += r.lost;
        list.forEach((body, i) => made.push({ body, name: list.length > 1 ? `${raw.name} ${i + 1}` : raw.name }));
      }
      if (!made.length) throw ctx.fail(`“${fileName}” has no triangle with an area in it.`);
    } catch (e) {
      for (const m of made) { try { (m.body.shape as never as { delete(): void }).delete(); } catch (x) { /* gone */ } }
      throw e;
    }
    made.forEach((m, i) => {
      const tag = `s${i + 1}`;
      ctx.addBody(m.body.shape, (_f, index) => `${fid}:${tag}:f${index + 1}`, { suffix: made.length > 1 ? tag : undefined, name: m.name });
    });
    ctx.info(lines.slice(0, 4).join("; ") + (lines.length > 4 ? `; and ${lines.length - 4} more` : ""));
    if (reduce) ctx.warn(`Reduced from ${total.toLocaleString("en-US")} to ${reducedTo.toLocaleString("en-US")} triangles, since a body takes up to ${MAX_FACETS.toLocaleString("en-US")}: corners nearer than about ${n3(cell)} mm were merged, so detail finer than that is gone and a wall thinner than that may have closed up or opened. For a better result reduce the file in a mesh tool first.`);
    for (const n of read.notes) ctx.warn(n);
    if (open) ctx.warn(`${open === made.length ? (open === 1 ? "The mesh is" : "The pieces of the mesh are") : `${open} of the ${made.length} pieces are`} not closed: ${open === 1 ? "it is a surface" : "they are surfaces"}, with no volume.`);
    if (lost + dropped) ctx.warn(`${lost + dropped} ${lost + dropped === 1 ? "triangle" : "triangles"} with no area ${lost + dropped === 1 ? "was" : "were"} left out.`);
  },
});

/** Several parts as one mesh. */
function merge(parts: readonly MeshPart[], name: string): MeshPart {
  const nv = parts.reduce((n, p) => n + p.positions.length, 0), ni = parts.reduce((n, p) => n + p.indices.length, 0);
  const positions = new Float32Array(nv), indices = new Uint32Array(ni);
  let pv = 0, pi = 0;
  for (const p of parts) {
    positions.set(p.positions, pv);
    for (let i = 0; i < p.indices.length; i++) indices[pi + i] = p.indices[i] + pv / 3;
    pv += p.positions.length; pi += p.indices.length;
  }
  return { name, positions, indices };
}
