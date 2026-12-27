// replicate.ts — Replicate: a part mated in one hole is put in every hole like it.  Given the geometry a mate
// uses on the part it sits on (a circular edge, a cylindrical face, a flat face), find the other geometry of
// that part that is the same: the same kind of surface, the same radius, facing the same way and, for an edge
// or a flat face, lying in the same plane.  Pure, from the tessellation (connectors/infer.ts).
//
// Also here, shared by the editor and the assistant's tools: which mates of an instance can be replicated
// (replicateChoices: a seed with several is asked which), and the copies with their mates as item changes
// (planReplicate).
import type { ItemChange, ItemDoc } from "../../../shared/itemdoc/itemdoc";
import type { BodyMesh, GeomRef } from "../../mechanical/api";
import { connectorOf } from "../connectors/infer";
import { addMate, insertInstances, numberedName } from "../document/edits";
import { isInstance, matesOf, transformOf as storedTransform, type InstanceItem, type MateItem, type Transform } from "../document/format";
import { applyPose, cross, dot, len, sub, type Pose } from "../solver/math";
import type { MateFrame } from "../solver/types";

const sameAxis = (a: MateFrame, b: MateFrame): boolean => len(cross(sub(b.o, a.o), a.z)) < 1e-4;

/** The other faces or edges of `mesh` that match `ref`: where Replicate puts its copies, the nearest first. */
export function matchingRefs(mesh: BodyMesh, ref: GeomRef): GeomRef[] {
  const f0 = connectorOf(mesh, ref);
  if (!f0 || ref.kind === "vertex" || !(f0.surface === "circle" || f0.surface === "cylinder")) return [];
  const names = ref.kind === "face" ? mesh.faces.names : mesh.edges.names;
  const found: { name: string; f: MateFrame }[] = [];
  for (const name of names) {
    if (name === ref.name) continue;
    const f = connectorOf(mesh, { kind: ref.kind, name });
    if (!f || f.surface !== f0.surface) continue;
    if (Math.abs((f.radius || 0) - (f0.radius || 0)) > 1e-4 * Math.max(1, f0.radius || 0)) continue;
    if (dot(f.z, f0.z) < 0.9999) continue;
    // an edge is a rim: the copies sit on rims in the same plane (the other end of a through hole is not one more hole)
    if (f0.surface === "circle" && Math.abs(dot(sub(f.o, f0.o), f0.z)) > 1e-4) continue;
    if (sameAxis(f0, f) || found.some((x) => sameAxis(x.f, f))) continue;
    found.push({ name, f });
  }
  found.sort((a, b) => len(sub(a.f.o, f0.o)) - len(sub(b.f.o, f0.o)) || a.name.localeCompare(b.name));
  return found.map((x) => ({ kind: ref.kind, body: ref.body, name: x.name }) as GeomRef);
}

/** A mate Replicate can copy: the seed instance sits by it in a hole of another part that has `refs` like it. */
export interface ReplicateChoice { mate: MateItem; /** the end of the mate that is on the other part */ side: "a" | "b"; host: InstanceItem; refs: GeomRef[] }

/**
 * The mates of an instance that can be replicated, in the order of the list.  `meshOf` gives the mesh of the piece
 * of the other part a mate end names (null: not loaded).  More than one: the person, or the assistant, says which.
 */
export function replicateChoices(doc: ItemDoc, id: string, meshOf: (host: InstanceItem, body: string) => BodyMesh | null): ReplicateChoice[] {
  const out: ReplicateChoice[] = [];
  for (const m of matesOf(doc)) {
    if (m.suppressed || (m.a.instance !== id && m.b.instance !== id) || m.a.instance === m.b.instance) continue;
    const side = m.a.instance === id ? "b" : "a", end = m[side], host = doc.items.get(end.instance);
    if (!isInstance(host) || end.connector || end.ref2) continue;
    const mesh = meshOf(host, end.ref.body);
    const refs = mesh ? matchingRefs(mesh, end.ref) : [];
    if (refs.length) out.push({ mate: m, side, host, refs });
  }
  return out;
}

/**
 * The copies Replicate makes for one choice, each with a copy of the mate, as item changes.  `frame` is the
 * connector frame of geometry of the host in the host's own space, `hostPose` where the host stands, `title` what
 * the new mates are called ("Fastened").
 */
export function planReplicate(doc: ItemDoc, inst: InstanceItem, c: ReplicateChoice, frame: (host: InstanceItem, ref: GeomRef) => MateFrame | null | undefined, hostPose: Pose, title: string): { changes: ItemChange[]; items: InstanceItem[]; mates: MateItem[] } {
  const m = c.mate, end = m[c.side], from = frame(c.host, end.ref), base = storedTransform(inst);
  const changes: ItemChange[] = [], mates: MateItem[] = [];
  const copies = insertInstances(doc, c.refs.map((ref) => {
    // start each copy as far from the seed as its hole is from the seed's hole, so the mate has little to do
    const to = frame(c.host, ref), t = base.slice() as Transform;
    if (from && to) { const a = applyPose(hostPose, from.o), b = applyPose(hostPose, to.o); t[3] += b[0] - a[0]; t[7] += b[1] - a[1]; t[11] += b[2] - a[2]; }
    return { source: inst.source, name: inst.name.replace(/ \d+$/, "") || inst.name, transform: t, group: typeof inst.group === "string" ? inst.group : undefined };
  }));
  changes.push(...copies.changes);
  const names = matesOf(doc).map((x) => x.name);
  copies.items.forEach((copy, n) => {
    const other = { ...end, ref: c.refs[n] }, own = { ...(c.side === "a" ? m.b : m.a), instance: copy.id };
    const name = numberedName(names, title); names.push(name);
    const made = addMate(doc, { mateType: m.mateType, name, a: c.side === "a" ? other : own, b: c.side === "a" ? own : other, params: { ...(m.params || {}) } });
    // each new mate after the ones before it in this same commit
    made.item.order = made.item.order + String(n).padStart(3, "0");
    changes.push({ ...made.changes[0], item: made.item } as ItemChange); mates.push(made.item);
  });
  return { changes, items: copies.items, mates };
}
