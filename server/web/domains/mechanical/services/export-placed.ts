// export-placed.ts — solids that stand somewhere (an assembly's instances) written as one file: STEP with a
// named, coloured product per part, BREP, or a mesh (STL binary or ASCII, 3MF, OBJ, GLB).
//
//   const r = await kernel.call("export-placed", { parts: [{ key, brep?, transform, name, color? }], format: "step", schema, unit, resolution, ascii });
//   → { data (Uint8Array, transferred), bytes, parts, triangles?, ms }   or   { missing: [keys] } when a shape was not sent
//
// The shapes travel as the interference check's do (services/measure-interference.ts): BRep text from the
// worker that built each part ("body-brep"), under a key the worker remembers, each placed by a 3 × 4 transform.
// Equal names get a number, so that every product of the file can be told apart.
import type { Json } from "../../../shared/itemdoc/itemdoc";
import { RESOLUTIONS, meshOf, triangleCount, write3mf, writeGlb, writeObj, writeStlAscii, writeStlBinary, type MeshPart, type MeshResolution } from "../kernel/ops/exchange-mesh";
import { UNIT_MM, writeBrep, writeStep, type ExportPart, type LengthUnit } from "../kernel/ops/exchange-step";
import { defineService } from "../kernel/service";
import type { Shape } from "../kernel/types";
import { placeAll, type PlacedShape } from "./measure-interference";

export interface PlacedPart extends PlacedShape { name: string; color?: [number, number, number] | null }
export type PlacedFormat = "step" | "brep" | "stl" | "3mf" | "obj" | "glb";
interface Args { parts?: PlacedPart[]; format?: PlacedFormat; schema?: "AP214" | "AP242"; unit?: LengthUnit; resolution?: MeshResolution | keyof typeof RESOLUTIONS; ascii?: boolean }

export default defineService({
  name: "export-placed",
  async run(ctx, raw) {
    const a = (raw || {}) as unknown as Args;
    const t0 = Date.now();
    const parts = a.parts || [];
    if (!parts.length) throw ctx.fail("There is nothing to export.");
    const { placed, missing } = placeAll(ctx.k, parts);
    if (missing.length) return { missing } as unknown as Json;
    try {
      const seen = new Map<string, number>();
      const list: ExportPart[] = parts.map((p, i) => {
        const base = p.name || "Part", n = (seen.get(base) || 0) + 1; seen.set(base, n);
        return { id: String(i), name: n > 1 ? `${base} (${n})` : base, shape: placed[i] as Shape, color: p.color || null };
      });
      const format = a.format || "step";
      const unit: LengthUnit = a.unit && a.unit in UNIT_MM ? a.unit : "mm";
      let data: Uint8Array, triangles: number | undefined;
      try {
        if (format === "step") data = writeStep(ctx.k, list, { schema: a.schema === "AP242" ? "AP242" : "AP214", unit });
        else if (format === "brep") data = writeBrep(ctx.k, list);
        else {
          const res = typeof a.resolution === "string" ? RESOLUTIONS[a.resolution] : a.resolution || RESOLUTIONS.medium;
          if (!res) throw new Error("Choose a resolution.");
          const meshes: MeshPart[] = list.map((p) => meshOf(ctx.k, p.shape, res, p.name, p.color));
          triangles = triangleCount(meshes);
          const scale = 1 / UNIT_MM[unit];
          if (format === "stl") data = a.ascii ? writeStlAscii(meshes, scale) : writeStlBinary(meshes, scale);
          else if (format === "3mf") data = await write3mf(meshes, unit, scale);
          else if (format === "obj") data = writeObj(meshes, scale);
          else if (format === "glb") data = writeGlb(meshes);
          else throw new Error(`Junction cannot write “${format}” files.`);
        }
      } catch (e) { throw ctx.fail(e instanceof Error ? e.message : ctx.k.describe(e)); }
      return { data, bytes: data.length, parts: list.length, ...(triangles !== undefined ? { triangles } : {}), ms: Date.now() - t0 } as unknown as Json;
    } finally {
      for (const s of placed) { try { (s as unknown as { delete(): void }).delete(); } catch (e) { /* gone */ } }
    }
  },
});
