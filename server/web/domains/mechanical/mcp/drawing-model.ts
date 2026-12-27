// mcp/drawing-model.ts — a part studio or an assembly as a drawing reads it (pcb/drawing/mech/generate.ts
// DrawingModel), in the assistant's host: the `drawings` tool (pcb/mcp/drawings.ts) asks for the model a drawing
// names, and gets its parts where they stand and views made by this process's kernel
// (services/_drawing-model.ts).  A part studio is built as every cad_ tool builds it; an assembly is its scene
// (its instances as solved), so a drawing shows what cad_render_view shows.
import { McpToolError, type McpDocEntry, type McpRequest } from "../../../platform/mcp/host";
import type { ItemDoc } from "../../../shared/itemdoc/itemdoc";
import { featuresOf } from "../document/format";
import { densities, materialOf } from "../document/mass-materials";
import { partNamesOf } from "../document/part-items";
import { drawingModel, type DrawingPart } from "../services/_drawing-model";
import { OpenDoc, kernel, sceneFor, service, studioOf, studioParts } from "./host";

/* eslint-disable @typescript-eslint/no-explicit-any */

const stem = (p: string) => (p.split("/").pop() || p).replace(/\.[^.]+$/, "");
const assemblies = new Map<string, OpenDoc>();

export interface DrawingModelDeps {
  /** an assembly's bill of materials (the assembly domain's cad_get_bom rows) */
  bom?: (entry: McpDocEntry) => Promise<any[]>;
}

/** The model of a drawing: a part studio (`part_studio`) or an assembly (`assembly`) of the project. */
export async function drawingModelFor(req: McpRequest, entry: McpDocEntry, deps: DrawingModelDeps = {}): Promise<ReturnType<typeof drawingModel>> {
  const k = await kernel();
  if (entry.docType === "part_studio") {
    const s = studioOf(req, entry), doc: ItemDoc = await s.doc(), built = await s.regen(doc);
    const parts: DrawingPart[] = studioParts(doc, built).map((p) => ({ id: p.id, name: p.name, body: p.body, owner: p.owner, mesh: p.mesh, shape: p.shape, transform: null }));
    // a tapped hole is called out by its thread: the Hole feature says so
    const tapped = featuresOf(doc).filter((f) => f.featureType === "hole" && f.params && f.params.fit === "tapped" && typeof f.params.standard === "string" && f.params.standard !== "custom");
    const names = partNamesOf(doc);
    return drawingModel(k, {
      kind: "part", name: stem(entry.path), revision: built.engine.state.bodies.map((b) => `${b.id}:${b.rev}`).join(","), parts, state: built.engine.state,
      callouts: (_body, face) => { const f = tapped.find((t) => face.startsWith(t.id + ":")); return f ? String(f.params.standard) : undefined; },
      props: async () => {
        const first = built.engine.state.bodies.find((b) => !b.reference);
        const mats = Array.from(new Set(built.engine.state.bodies.map((b) => materialOf(doc, b.id)?.name).filter(Boolean)));
        let mass: number | null = null, volume: number | undefined;
        try { const m: any = await service(built, "mass-properties", { bodies: null, density: densities(doc) }); mass = m.total.mass; volume = m.total.volume; } catch (e) { mass = null; }
        return { name: parts.length === 1 && first ? names[first.id] || stem(entry.path) : stem(entry.path), material: mats.join(", ") || undefined, mass, volume };
      },
    });
  }
  if (entry.docType !== "assembly") throw new McpToolError(`${entry.path} is not a part studio or an assembly.`);
  const pending = sceneFor(req, entry);
  if (!pending) throw new McpToolError("This server cannot build assemblies.");
  const scene = await pending;
  // a part's id is its instance's; further pieces of one instance are numbered
  const seen = new Map<string, number>();
  const parts: DrawingPart[] = scene.parts.map((p) => { const n = seen.get(p.owner) || 0; seen.set(p.owner, n + 1); return { id: n ? `${p.owner}:${n}` : p.owner, name: p.name, body: p.body, owner: p.owner, mesh: p.mesh, shape: p.shape, transform: p.transform }; });
  let od = assemblies.get(entry.docId);
  if (!od) { od = new OpenDoc(entry, req, "assembly"); assemblies.set(entry.docId, od); }
  od.conn = { base: req.base, token: req.token, agent: req.agent }; od.lastUsed = Date.now();
  for (const [id, x] of assemblies) if (Date.now() - x.lastUsed > 10 * 60 * 1000) { x.close(); assemblies.delete(id); }
  const doc = await od.doc();
  const explodes = [...doc.items.values()].filter((i) => i.type === "explode" && i.offsets && typeof i.offsets === "object").map((i) => ({ id: i.id, name: String(i.name || ""), offsets: i.offsets as any }));
  const revision = parts.map((p) => `${p.id}|${(p.transform || []).map((v) => v.toFixed(5)).join(",")}|${p.mesh ? p.mesh.positions.length + ":" + Array.from(p.mesh.bbox).map((v) => v.toFixed(4)).join(",") : ""}`).join(";");
  return drawingModel(k, {
    kind: "assembly", name: stem(entry.path), revision, parts, explodes,
    // the assembly tool's rows name their instances; a balloon names an instance by its id
    bom: deps.bom ? async () => {
      const ids = new Map<string, string[]>();
      for (const p of parts) { const l = ids.get(p.name) || []; if (!l.includes(p.owner)) l.push(p.owner); ids.set(p.name, l); }
      return (await deps.bom!(entry)).map((r: any) => ({
        item: String(r.item), name: String(r.name || ""), quantity: Number(r.quantity) || 0, kind: r.kind, partNumber: r.part_number, description: r.description, material: r.material, supplier: r.supplier,
        instances: (Array.isArray(r.instances) ? r.instances : []).flatMap((n: string) => [...(ids.get(n) || []), n]),
      }));
    } : undefined,
    props: async () => {
      let mass: number | null = 0;
      for (const p of scene.parts) { if (!p.shape || typeof p.density !== "number") { mass = null; break; } mass += k.volume(p.shape) * p.density * 1e-6; }
      return { name: stem(entry.path), mass };
    },
  });
}
