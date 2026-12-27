// mcp/fasten.ts — the assistant's `fasten` edit of cad_edit_assembly: a screw, its washers and its nut for a hole
// and for every hole like it, in one edit.
//
//   { op: "fasten", hole: { instance, face | edge: <name or pick> } | at: [x, y, z], near?, size?, head?, washer?,
//     nut?, nut_washer?, length?, engagement?, all?, direction?, tapped? }
//
// It is not planned by mcp/model.ts: before planning, the host writes each `fasten` edit out as the inserts of
// standard parts and the fastened mates it stands for (`expandFasten`), measured on the assembly as the edits
// before it leave it, so the ordinary machinery places, solves, records and undoes them.  The measuring,
// choosing and mating are model/fasten.ts's, which the editor's tool shares.  Where the parts have no hole at
// the place, nothing is changed and the answer offers the Hole features to add to each part studio.
import type { ItemDoc, JsonObject } from "../../../shared/itemdoc/itemdoc";
import type { BodyMesh, Vec3 } from "../../mechanical/api";
import { PickError, pickGeometry, summarise } from "../../mechanical/mcp/select";
import { apply, multiply } from "../core/transform";
import { instancesOf, transformOf as storedTransform, type InstanceItem, type Transform } from "../document/format";
import { likeStacks, measureStack, offerHoles, planFasten, proposeFastener, type FastenOptions, type FastenPart, type FastenPick, type HeadType } from "../model/fasten";
import type { AssemblyGeometry } from "./model";

const isObject = (v: unknown): v is JsonObject => typeof v === "object" && v !== null && !Array.isArray(v);
const vec = (v: unknown): v is Vec3 => Array.isArray(v) && v.length === 3 && v.every((x) => typeof x === "number" && Number.isFinite(x));
export const isFasten = (e: unknown): boolean => isObject(e) && e.op === "fasten";

/** What the host says of the assembly as the edits before a fasten edit leave it. */
export interface FastenStanding {
  doc: ItemDoc; geo: AssemblyGeometry;
  /** "$ref" names of the edits before, as instance ids */
  refs?: ReadonlyMap<string, string>;
  /** the threads of a part studio's tapped holes (its thread-attributes), by document id */
  threads?(docId: string): { face: string; designation: string; major: number; depth: number | null }[];
  /** a part studio's path, for the holes that are offered */
  path?(docId: string): string;
  problems?: string[];
}

/** A mesh carried by a placement, for picking where the piece stands. */
function standing(mesh: BodyMesh, t: Transform): BodyMesh {
  const go = (src: Float32Array, w: number): Float32Array => {
    const out = new Float32Array(src.length);
    for (let i = 0; i + 2 < src.length; i += 3) { const x = src[i], y = src[i + 1], z = src[i + 2]; out[i] = t[0] * x + t[1] * y + t[2] * z + w * t[3]; out[i + 1] = t[4] * x + t[5] * y + t[6] * z + w * t[7]; out[i + 2] = t[8] * x + t[9] * y + t[10] * z + w * t[11]; }
    return out;
  };
  return { ...mesh, positions: go(mesh.positions, 1), normals: go(mesh.normals, 0), edges: { ...mesh.edges, positions: go(mesh.edges.positions, 1) }, vertices: { ...mesh.vertices, positions: go(mesh.vertices.positions, 1) } };
}

/** The pieces of an assembly that a fastener can go through, where they stand. */
export function fastenParts(doc: ItemDoc, geo: AssemblyGeometry, threads?: FastenStanding["threads"]): FastenPart[] {
  const out: FastenPart[] = [];
  for (const i of instancesOf(doc)) {
    if (i.suppressed) continue;
    const src = geo.pieces(i.source), place = storedTransform(i);
    if (src.status !== "ready") continue;
    for (const p of src.pieces) out.push({ instance: i.id, name: i.name, body: p.id, mesh: p.mesh, transform: p.local ? multiply(place, p.local) : place, fixed: !!i.fixed, ...(threads && i.source.kind === "part" ? { threads: threads(i.source.docId) } : {}) });
  }
  return out;
}

const HEADS: { [k: string]: HeadType } = { socket: "socket", "socket head": "socket", shcs: "socket", cap: "socket", button: "button", "button head": "button", hex: "hex", "hex bolt": "hex", bolt: "hex", flat: "flat", "flat head": "flat", countersunk: "flat", csk: "flat" };

/** One fasten edit as the edits it stands for; `problem` when it cannot be done, `report` what it measured and chose. */
export function expandOne(e: JsonObject, at: FastenStanding, tag: string): { edits: JsonObject[]; report?: JsonObject; problem?: string } {
  const odd = Object.keys(e).filter((k) => !["op", "hole", "at", "near", "size", "head", "washer", "nut", "nut_washer", "length", "engagement", "all", "direction", "tapped"].includes(k));
  if (odd.length) return { edits: [], problem: `fasten has no key ${odd.map((k) => `"${k}"`).join(", ")}: it takes hole ({ instance, face | edge }) or at ([x, y, z]), and size, head, washer, nut, nut_washer, length, engagement, all, near, direction, tapped` };
  const parts = fastenParts(at.doc, at.geo, at.threads);
  const instances = instancesOf(at.doc);
  let pick: FastenPick;
  if (isObject(e.hole)) {
    const key = typeof e.hole.instance === "string" && e.hole.instance.startsWith("$") && at.refs && at.refs.has(e.hole.instance.slice(1)) ? at.refs.get(e.hole.instance.slice(1))! : String(e.hole.instance || "");
    const low = key.toLowerCase();
    const inst: InstanceItem | undefined = instances.find((i) => i.id === key) || instances.find((i) => i.name === key) || instances.find((i) => i.name.toLowerCase() === low);
    if (!inst) return { edits: [], problem: `hole.instance: there is no instance "${String(e.hole.instance)}"${typeof e.hole.instance === "string" && e.hole.instance.startsWith("$") ? " (say an instance of an edit before this one by the name its insert gave it)" : ""}. The instances are: ${instances.map((i) => i.name).join(", ") || "(none)"}` };
    const kind = e.hole.face !== undefined ? "face" : e.hole.edge !== undefined ? "edge" : null;
    if (!kind) return { edits: [], problem: "hole needs face (the hole's wall: { hole: true, diameter: 3.4, nearest: [x, y, z] }) or edge (its rim: { type: \"circle\", nearest: [x, y, z] })" };
    let found: FastenPick | null = null, last = "";
    for (const p of parts.filter((x) => x.instance === inst.id)) {
      try {
        const g = pickGeometry(standing(p.mesh, p.transform), kind, e.hole[kind])[0];
        if (kind === "face") { found = { instance: inst.id, face: g.name, ...(vec(e.near) ? { near: e.near } : {}) }; break; }
        // a rim: the hole it is the mouth of, with the head on the rim's side
        if (g.type !== "circle") { last = "that edge is not a circle: pick the rim of a hole"; continue; }
        const m = measureStack(parts, { point: g.at });
        found = m.stack ? { instance: m.stack.layers[0].instance, face: m.stack.layers[0].face, near: vec(e.near) ? e.near : g.at } : { point: g.at };
        break;
      } catch (err) { if (!(err instanceof PickError)) throw err; last = err.message; }
    }
    if (!found) return { edits: [], problem: `hole on ${inst.name}: ${last || "it has no geometry"}` };
    pick = found;
  } else if (vec(e.at)) pick = { point: vec(e.near) ? e.near : e.at, ...(vec(e.direction) ? { direction: e.direction } : {}) };
  else return { edits: [], problem: "fasten needs hole ({ instance, face | edge: <name or pick> }) or at ([x, y, z], a point on the hole's axis)" };

  const head = e.head === undefined ? undefined : HEADS[String(e.head).toLowerCase()];
  if (e.head !== undefined && !head) return { edits: [], problem: "head is socket, button, hex or flat" };
  const options: FastenOptions = { ...(typeof e.size === "string" ? { size: e.size } : {}), ...(head ? { head } : {}), ...(typeof e.washer === "boolean" ? { washer: e.washer } : {}), ...(typeof e.nut === "boolean" ? { nut: e.nut } : {}), ...(typeof e.nut_washer === "boolean" ? { nut_washer: e.nut_washer } : {}), ...(typeof e.length === "number" ? { length: e.length } : {}), ...(typeof e.engagement === "number" ? { engagement: e.engagement } : {}) };

  const measured = "point" in pick && vec(e.at) && !isObject(e.hole) ? measureStack(parts, { point: e.at, ...(vec(e.direction) ? { direction: e.direction } : {}) }) : measureStack(parts, pick);
  let stack = measured.stack;
  // a point on the axis says where; `near` says which end the head is on
  if (stack && vec(e.near) && !("instance" in pick)) { const again = measureStack(parts, { instance: stack.layers[0].instance, face: stack.layers[0].face, near: e.near }); if (again.stack) stack = again.stack; }
  if (!stack) {
    // no hole there: offer the Hole features that would make the stack
    if (vec(e.at) && typeof e.size === "string") {
      const dir: Vec3 = vec(e.direction) ? e.direction : [0, 0, -1];
      const offer = offerHoles(parts, e.at, dir, e.size, { tapped: e.tapped !== false && e.nut !== true });
      if (offer.offers.length) {
        const say = offer.offers.map((o) => { const inst = instances.find((i) => i.id === o.instance); const where = inst && at.path ? at.path(inst.source.docId) : o.name; return `cad_edit_features { document: ${JSON.stringify(where)}, edits: ${JSON.stringify(o.edits)} } (${o.name}, ${o.thickness} mm thick: ${o.fit === "tapped" ? "tapped" : "clearance"})`; });
        return { edits: [], problem: `there is no hole at [${e.at.join(", ")}] along [${dir.join(", ")}]. Add matching ${e.size} holes to the part studios, then fasten again: ${say.join("; ")}` };
      }
      return { edits: [], problem: `${measured.why || "there is no hole there"}, and ${offer.why || "no part lies on that line"}` };
    }
    return { edits: [], problem: `${measured.why || "there is no hole there"}. To have matching holes offered for parts that have none, give at, direction (the way the screw goes in; [0, 0, -1]) and size ("M3")` };
  }
  if (stack.occupied) return { edits: [], problem: "something round already sits in that hole (a screw or a pin): delete it first, or pick an empty hole" };
  const chosen = proposeFastener(stack, options);
  if (!chosen.proposal) return { edits: [], problem: chosen.why || "no fastener fits that hole" };
  const p = chosen.proposal, stacks = [stack, ...(e.all === false ? [] : likeStacks(parts, stack))];
  const plan = planFasten(parts, stacks, p, tag);
  if (plan.problems.length) return { edits: [], problem: plan.problems.join("; ") };
  const report: JsonObject = {
    screw: p.screw, ...(p.washer ? { washer: p.washer } : {}), ...(p.nut ? { nut: p.nut } : {}), ...(p.nut_washer ? { nut_washer: p.nut_washer } : {}),
    size: p.size, fit: p.fit, holes: stacks.length, grip_mm: p.grip, ...(p.tapped ? { tapped: true, thread_engagement_mm: p.engagement } : { nut_engagement_mm: p.engagement, ...(p.protrusion !== null ? { past_the_nut_mm: p.protrusion } : {}) }),
    stack: stack.layers.map((l) => ({ instance: l.name, hole_mm: l.diameter, from_mm: l.from, to_mm: l.to, ...(l.blind ? { blind: true } : {}), ...(l.thread ? { thread: l.thread.designation } : {}), ...(l.cbore ? { counterbore: `${l.cbore.diameter} x ${l.cbore.depth}` } : {}), ...(l.csink ? { countersink: `${l.csink.diameter} x ${l.csink.angle} deg` } : {}) })),
    head_at: stack.origin, into: stack.into, ...(p.notes.length ? { notes: p.notes } : {}),
  };
  return { edits: plan.edits as JsonObject[], report };
}

/**
 * Write every fasten edit of `list` out.  `stand(before)` gives the assembly as the edits before a fasten edit leave
 * it (the host resolves their inserts and plans them); edits that are not fasten edits pass through unchanged.
 */
export async function expandFasten(list: readonly unknown[], stand: (before: unknown[]) => Promise<FastenStanding>): Promise<{ edits: unknown[]; reports: JsonObject[]; problems: string[] }> {
  const out: unknown[] = [], reports: JsonObject[] = [], problems: string[] = [];
  let n = 0;
  for (let i = 0; i < list.length; i++) {
    const e = list[i];
    if (!isFasten(e)) { out.push(e); continue; }
    n++;
    const at = await stand(out.slice());
    if (at.problems && at.problems.length) { problems.push(...at.problems); break; }
    const x = expandOne(e as JsonObject, at, `fasten${n}_`);
    if (x.problem) { problems.push(`edit ${i + 1} (fasten): ${x.problem}`); continue; }
    // an instance an edit of this list makes is said by its ref: planned for real, it gets another id
    const byId = new Map(Array.from(at.refs || [], ([ref, id]) => [id, `$${ref}`]));
    const named = (v: unknown): unknown => Array.isArray(v) ? v.map(named) : isObject(v) ? Object.fromEntries(Object.entries(v).map(([k, w]) => [k, k === "instance" && typeof w === "string" && byId.has(w) ? byId.get(w) : named(w)])) : v;
    out.push(...(byId.size ? x.edits.map(named) : x.edits));
    if (x.report) reports.push(x.report);
  }
  return { edits: out, reports, problems };
}

/** The page of cad_reference on fastening (the host adds it under "fasten"). */
export const fastenPage = (): string => `# Fasten: a screw, washers and nut for a hole, in one edit

cad_edit_assembly { edits: [{ op: "fasten", hole: { instance: "Lid", face: { hole: true, diameter: 3.4, nearest: [10, 10, 5] } } }] }

It measures the stack of parts the hole runs through (each part's bore, a counterbore or countersink, a blind or
tapped last part), chooses a standard screw, inserts it with its washers and nut from the standard parts, fastens
each to the rim it sits on, and does the same for every other hole of that part that has the same stack. The result's
fastened lists what it measured and chose; the pieces are ordinary instances and fastened mates (rename, delete, replace).

- hole: { instance, face: <the hole's wall> } or { instance, edge: <its rim> } (the head goes on that rim's side), picks
  as everywhere. Or at: [x, y, z], a point on the hole's axis. near: [x, y, z] puts the head on the end nearer that point.
- Where the head goes when nothing says: on the counterbored or countersunk end; away from a blind or tapped end; on the
  wider hole's side.
- size ("M4"): otherwise from the narrowest clearance hole (ISO 273: 3.4 mm is M3 normal fit). The last part is tapped
  when its Hole feature says so, when it is blind, or when it is drilled the size's tap drill (2.5 mm under 3.4 mm holes).
- head: socket (default; it is what goes down a counterbore), button, hex, flat (default in a countersink).
- washer (under the head; true unless countersunk or counterbored), nut (true on a hole that goes through),
  nut_washer (true), length (mm; otherwise the shortest stock length that reaches through the washers and all of the nut,
  or in a tapped hole the one nearest engagement x diameter, 1.5, without bottoming), all (false: only the picked hole).
- No hole there yet: give at, direction (the way the screw goes in) and size; nothing is changed and the answer gives
  the cad_edit_features edits (a reference point and a Hole feature: clearance in every part but the last, which is
  tapped, or clearance too with nut: true) for each part's studio. Apply them, then fasten.
Metric coarse M1.6 to M24. A dry run shows the stack and the choice without placing anything.
`;
