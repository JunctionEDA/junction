// mcp/import-version.ts — a STEP file another CAD system wrote, on its way into an Import feature: read before it is
// stored, put in its place, and held against the version the feature has now (kernel/ops/exchange-match.ts), so
// that what refers to the old one goes on working.  Used by the assembly domain's bringEnclosure
// (assembly/mcp/onshape-enclosure.ts); exported by mcp/api.ts.
/* eslint-disable @typescript-eslint/no-explicit-any */
import { McpToolError } from "../../../platform/mcp/host";
import { FEATURES, RegenEngine, type Kernel } from "../kernel/index";
import { heldFiles } from "../kernel/ops/exchange-files";
import { matchImport, type ImportMatch, type ImportNames, type ImportedBody } from "../kernel/ops/exchange-match";
import { writeStep } from "../kernel/ops/exchange-step";
import { minv, xform } from "../kernel/ops/sheetmetal";
import type { Shape } from "../kernel/types";
import { kernel } from "./host";

/** The bodies an Import feature makes of a file, in the file's order.  They live until `close`. */
interface ReadFile { bodies: ImportedBody[]; close(): void }

let count = 0;
/** Read a STEP file as the Import feature `feature` would (its lengths in mm, whatever unit the file is in). */
async function read(k: Kernel, feature: string, bytes: Uint8Array, name: string, names?: ImportNames | null): Promise<ReadFile> {
  const docId = `held:${++count}`, engine = new RegenEngine(k, FEATURES);
  heldFiles.set(docId, bytes);
  try {
    const r = await engine.regenerate([{ id: feature, type: "import", name, suppressed: false, params: { file: { docId, path: `${name}.step`, name: `${name}.step`, bytes: bytes.length, format: "step" }, split: "solids", ...(names ? { names } : {}) } as any }], 1);
    if (r.features[0].status === "error") throw new McpToolError(r.features[0].message || "The file could not be read.");
  } catch (e) { engine.dispose(); throw e; } finally { heldFiles.delete(docId); }
  return { bodies: engine.state.bodies.map((b) => ({ id: b.id, name: b.name, shape: b.shape, faces: b.topo.faces })), close: () => engine.dispose() };
}

/** Bodies of a file that are to go: by name, as many of each as are named. */
function without(bodies: readonly ImportedBody[], skip: readonly string[]): ImportedBody[] {
  const left = new Map<string, number>();
  for (const n of skip) left.set(n, (left.get(n) || 0) + 1);
  return bodies.filter((b) => { const n = left.get(b.name) || 0; if (n) left.set(b.name, n - 1); return !n; });
}

/** Whether twelve numbers (three rows of a rotation and a shift in mm) move nothing. */
const still = (m: readonly number[]): boolean => m.every((v, i) => Math.abs(v - (i % 5 === 0 ? 1 : 0)) <= (i % 4 === 3 ? 1e-4 : 1e-7));

export interface PlacedFile { bytes: Uint8Array; parts: string[]; /** not the file as it came: bodies were left out, or it was moved */ rewritten: boolean }
/**
 * A STEP file with the bodies named in `skip` left out and the rest moved back by `place` (where the frame it is
 * wanted in is, in the file: twelve numbers in mm).  Nothing to do: the bytes stay as they came.
 */
export async function placedFile(bytes: Uint8Array, name: string, o: { skip?: readonly string[]; place?: readonly number[] | null } = {}): Promise<PlacedFile> {
  const k = await kernel(), file = await read(k, "file", bytes, name);
  const made: Shape[] = [];
  try {
    const kept = without(file.bodies, o.skip || []), move = o.place && !still(o.place) ? minv(o.place.slice()) : null;
    const parts = kept.map((b) => b.name);
    if (kept.length === file.bodies.length && !move) return { bytes, parts, rewritten: false };
    if (!kept.length) return { bytes, parts, rewritten: false };
    const list = kept.map((b) => ({ id: b.id, name: b.name, color: null, shape: move ? xform(k, b.shape, move, (x: any) => { made.push(x); return x; }) : b.shape }));
    return { bytes: writeStep(k, list, { schema: "AP214", unit: "mm" }), parts, rewritten: true };
  } finally { for (const s of made) { try { (s as any).delete(); } catch (e) { /* gone */ } } file.close(); }
}

/** How a newer version of a file stands to the one an Import feature has: what to keep as its `names`, and what is gone. */
export async function nextVersion(feature: string, was: { bytes: Uint8Array; names?: ImportNames | null }, now: Uint8Array): Promise<ImportMatch> {
  const k = await kernel(), a = await read(k, feature, was.bytes, "was", was.names);
  try {
    const b = await read(k, feature, now, "now");
    try { return matchImport(k, feature, a.bodies, b.bodies, was.names); } finally { b.close(); }
  } finally { a.close(); }
}
