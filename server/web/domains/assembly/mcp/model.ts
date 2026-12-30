// model.ts — an assembly as an AI assistant reads and edits it: the instances and mates as JSON, a list of edits
// turned into item changes (document/edits.ts) with the mates solved after each step, and what the solver then
// says (freedoms left, mates that conflict).
//
// Pure: no kernel, no network.  The geometry of the instances is asked for through `AssemblyGeometry`, which
// mcp/host.ts answers from the part studios it has built and the node tests answer from meshes of their own.
// The solving is the editor's own: model/problem.ts builds the solver's input from the document and the
// connector frames (connectors/infer.ts), solver/solver.ts solves, and the placements written back are the
// solved ones, as the format requires (document/format.ts).
import { applyChanges, invertChange, modifiedChange, newId, type ItemChange, type ItemDoc, type JsonObject } from "../../../shared/itemdoc/itemdoc";
import type { BodyMesh, GeomRef, ParamField, Vec3 } from "../../mechanical/api";
import { PickError, pickGeometry, type GeoKind } from "../../mechanical/mcp/select";
import { connectorOf, describeConnector } from "../connectors/infer";
import type { MateDefinition } from "../core/mate";
import { multiply } from "../core/transform";
import * as edits from "../document/edits";
import { connectorsOf, groupsOf, numberedName, positionsOf } from "../document/edits";
import * as extras from "../document/extras";
import { explodesOf, memberOf, patternsOf, relationsOf, rigidsOf } from "../document/extras";
import { displaysOf, viewsOf } from "../document/display";
import { innerMates, innerName, moreJson, overlayGeo } from "./more";
import { configurationName, IDENTITY, instancesOf, isInstance, isMate, matesOf, pinOf, transformOf as storedTransform, type InstanceItem, type InstanceSource, type MateConnector, type MateItem, type Transform } from "../document/format";
import { buildProblem, measureMates, reachOf, solveProblem, type Geometry, type MateInfo, type Solved as ProblemSolved } from "../model/problem";
import { RELATIONS, relationDef } from "../model/relations";
import { planReplicate, replicateChoices } from "../model/replicate";
import { flexChildOf, isFlexible, setInner, type FlexProvider } from "../model/flexible";
import { multiTurn } from "../model/problem";
import { isStudioRef, studioFrameOf, studioRef, type StudioConnector } from "../connectors/studio";
import { planMore, MORE_OPS, type MoreEnv, type PlanCreated } from "./more";
import { frameInWorld } from "../solver/frames";
import { applyPose, poseOf, qconj, qmul, qnorm, transformOf, type Pose, type Quat } from "../solver/math";

const isObject = (v: unknown): v is JsonObject => typeof v === "object" && v !== null && !Array.isArray(v);
const num = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const vec = (v: unknown): v is Vec3 => Array.isArray(v) && v.length === 3 && v.every(num);
const r3 = (v: number): number => { const x = Math.round(v * 1e3) / 1e3; return Object.is(x, -0) ? 0 : x; };

/** One rigid piece of an instance's source: a body of a part studio, a part inside a sub-assembly. */
export interface Piece { id: string; name: string; mesh: BodyMesh; /** where it sits in the source's own space; null: as the mesh is */ local: Transform | null }
export interface SourcePieces { status: "ready" | "error"; message?: string; pieces: Piece[]; /** a part studio's own mate connectors (connectors/studio.ts) */ connectors?: StudioConnector[] }
export interface AssemblyGeometry {
  /** a sub-assembly's own document and the geometry of its instances: what a flexible instance is solved from */
  assembly?(docId: string): { doc: ItemDoc; geo: AssemblyGeometry } | null;
  /** a part studio's document: its parts' properties are read from it, and written to it */
  studio?(docId: string): ItemDoc | null;
  /** the pieces an instance with this source shows */
  pieces(source: InstanceSource): SourcePieces;
  /** where the pattern features of a part studio put their copies, by feature id (12 numbers a copy, in the part's space) */
  patterns?(source: InstanceSource): { [feature: string]: number[][] } | null;
}

/** A mesh carried by a placement, for picking where the instance stands.  The host caches it; tests need not. */
export type Standing = (mesh: BodyMesh, t: Transform) => BodyMesh;

export function solverGeometry(geo: AssemblyGeometry): Geometry {
  const centres = new Map<string, Vec3 | null>();
  return {
    connector: (instance, ref) => {
      const src = geo.pieces(instance.source);
      return src.status === "ready" ? studioFrameOf(src.connectors, ref, (body) => src.pieces.find((p) => p.id === body)?.mesh || null) : null;
    },
    frame: (instance, ref) => {
      const src = geo.pieces(instance.source);
      if (src.status !== "ready") return null;
      if (isStudioRef(ref)) return studioFrameOf(src.connectors, ref, (body) => src.pieces.find((p) => p.id === body)?.mesh || null);
      let piece = src.pieces.find((p) => p.id === ref.body);
      let f = piece ? connectorOf(piece.mesh, ref) : null;
      if (!f) for (const p of src.pieces) { f = connectorOf(p.mesh, ref); if (f) { piece = p; break; } }
      if (!f || !piece) return null;
      return piece.local ? frameInWorld(poseOf(piece.local), f) : f;
    },
    centre: (instance) => {
      const key = JSON.stringify(instance.source);
      if (centres.has(key)) return centres.get(key)!;
      const { pieces } = geo.pieces(instance.source);
      let c: Vec3 | null = null;
      if (pieces.length) {
        const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
        for (const p of pieces) for (let k = 0; k < 8; k++) {
          let v: Vec3 = [k & 1 ? p.mesh.bbox[3] : p.mesh.bbox[0], k & 2 ? p.mesh.bbox[4] : p.mesh.bbox[1], k & 4 ? p.mesh.bbox[5] : p.mesh.bbox[2]];
          if (p.local) v = applyPose(poseOf(p.local), v);
          for (let i = 0; i < 3; i++) { if (v[i] < lo[i]) lo[i] = v[i]; if (v[i] > hi[i]) hi[i] = v[i]; }
        }
        c = [(lo[0] + hi[0]) / 2, (lo[1] + hi[1]) / 2, (lo[2] + hi[2]) / 2];
      }
      centres.set(key, c);
      return c;
    },
  };
}

// ---------------------------------------------------------------- solving

export interface Solved {
  /** every unsuppressed instance's placement as solved */
  transforms: Map<string, Transform>;
  mates: Map<string, MateInfo>;
  /** what the solver says of each relation (gear, rack and pinion, screw, linear) */
  relations: Map<string, MateInfo>;
  /** freedoms each instance is left (null when not analysed), and whether it cannot move at all */
  instances: Map<string, { dof: number | null; grounded: boolean }>;
  dof: number | null;
  ok: boolean;
  /** the values each active mate has in these placements */
  values: Map<string, { [key: string]: number }>;
}

export interface SolveOptions {
  /** a mate just made or changed: its second instance is first put where that one mate wants it */
  seed?: string;
  /** hold these mate values (degrees, millimetres) during the solve */
  drives?: { mate: string; key: string; value: number }[];
  /** do not hold the stored values of the other mates (a move that is meant to change them) */
  free?: boolean;
  analyze?: boolean;
  /**
   * An instance that was just turned by hand (a move with rotate): of the placements its mates allow, the one
   * that has this orientation is wanted, so the mates move it rather than turn it some other way.
   */
  turn?: { instance: string; q: Quat };
}

/** What the document holds besides instances and mates that the solver takes: relations, patterns, rigid groups. */
const extrasOf = (doc: ItemDoc, geo?: AssemblyGeometry) => ({ relations: relationsOf(doc), patterns: patternsOf(doc), rigids: rigidsOf(doc), ...(geo && geo.assembly && instancesOf(doc).some((i) => isFlexible(i)) ? { flexible: flexProvider(geo) } : {}) });
/** What a flexible instance is solved from, read from the sub-assembly's document (and its own flexible ones the same way). */
export function flexProvider(geo: AssemblyGeometry): FlexProvider {
  return (i) => { const sub = geo.assembly ? geo.assembly(i.source.docId) : null; return sub ? flexChildOf(sub.doc, solverGeometry(sub.geo), flexProvider(sub.geo)) : null; };
}
/** The changes that store what a solve found: placements, mate values, and where the parts inside flexible instances stand. */
export function storeSolved(doc: ItemDoc, s: Solved): ItemChange[] {
  const own = new Map(Array.from(s.values).filter(([id]) => !id.includes("/")));
  return [...edits.setTransforms(doc, s.transforms), ...edits.setMateValues(doc, own), ...setInner(doc, s.transforms, s.values)];
}

/** Solve the document's mates from its stored placements.  The other mates keep their stored values when they can. */
export function solveAssembly(doc: ItemDoc, defs: readonly MateDefinition[], geo: AssemblyGeometry, o: SolveOptions = {}): Solved {
  const instances = instancesOf(doc), mates = matesOf(doc);
  const connectors = new Map(connectorsOf(doc).map((c) => [c.id, c]));
  const problem = buildProblem(instances, mates, connectors, defs, solverGeometry(geo), undefined, extrasOf(doc, geo));
  const reach = reachOf(problem.mates);
  const rad = (mate: string, key: string, value: number): { mate: string; key: string; value: number } => {
    const v = problem.mates.find((x) => x.id === mate)?.solve.values?.find((x) => x.key === key);
    return { mate, key, value: v && v.unit === "deg" ? (value * Math.PI) / 180 : value };
  };
  const asked = (o.drives || []).map((d) => rad(d.mate, d.key, d.value));
  let solved = solveProblem(problem, { analyze: o.analyze !== false, reach, seed: o.seed, drives: asked.length ? asked : undefined });
  if (!o.free && solved.result.iterations > 0) {
    // of the placements that satisfy the mates, the one that keeps every other mate's value (a lid left open stays open)
    const kept = asked.slice();
    for (const m of problem.mates) {
      if (m.id === o.seed) continue;
      const item = doc.items.get(m.id);
      // a mate inside a flexible instance keeps the value the parent stored for it
      const cut = m.id.indexOf("/"), host = cut > 0 ? doc.items.get(m.id.slice(0, cut)) : undefined;
      const inner = host && host.innerValues && typeof host.innerValues === "object" ? (host.innerValues as JsonObject)[m.id.slice(cut + 1)] : null;
      const was = isMate(item) && item.values && typeof item.values === "object" ? item.values : isObject(inner) ? (inner as { [k: string]: number }) : null;
      if (!was) continue;
      for (const v of m.solve.values || []) { const x = was[v.key]; if (typeof x === "number" && !asked.some((d) => d.mate === m.id && d.key === v.key)) kept.push({ mate: m.id, key: v.key, value: v.unit === "deg" ? (x * Math.PI) / 180 : x }); }
    }
    if (kept.length > asked.length) { const held = solveProblem(problem, { analyze: o.analyze !== false, reach, seed: o.seed, drives: kept }); if (held.result.ok) solved = held; }
  }
  if (o.turn) {
    // The nearest placement that satisfies the mates may turn the part another way (a ball joint swings it about
    // its point).  Ask again with the orientation as a goal, the place it has reached as the other half of the
    // goal each time, until the mates hold with the part turned as asked, or as near to it as they allow.
    const id = o.turn.instance, want = qnorm(o.turn.q);
    const off = (q: Quat): number => 2 * Math.acos(Math.min(1, Math.abs(qmul(q, qconj(want))[3])));
    const first = solved.result.poses.get(id) as Pose | undefined, centre = problem.bodies.find((b) => b.id === id)?.centre || [0, 0, 0];
    if (first && off(first.q) > 1e-9) {
      let bodies = problem.bodies, best: ProblemSolved | null = null;
      for (let round = 0; round < 12; round++) {
        const at = bodies.find((b) => b.id === id)!.pose;
        const r = solveProblem({ ...problem, bodies }, { analyze: false, reach, drag: { body: id, point: centre, target: applyPose(at, centre), rotation: want } });
        if (!r.result.ok) break;
        const poses = r.result.poses;
        bodies = bodies.map((b) => ({ ...b, pose: (poses.get(b.id) as Pose) || b.pose }));
        best = r;
        if (r.result.iterations === 0 || off((poses.get(id) as Pose).q) < 1e-10) break;
      }
      if (best && off((best.result.poses.get(id) as Pose).q) < off(first.q) - 1e-9) {
        const last = solveProblem({ ...problem, bodies }, { analyze: o.analyze !== false, reach });
        if (last.result.ok) solved = last;
      }
    }
  }
  const transforms = new Map<string, Transform>();
  for (const [id, pose] of solved.result.poses) transforms.set(id, transformOf(pose as Pose));
  const info = new Map<string, { dof: number | null; grounded: boolean }>();
  for (const i of instances) { const b = solved.result.bodies.get(i.id); info.set(i.id, { dof: b ? b.dof : null, grounded: b ? b.grounded : !!i.fixed }); }
  return { transforms, mates: solved.mates, relations: solved.relations, instances: info, dof: solved.result.dof, ok: solved.result.ok, values: measureMates(problem, solved.result.poses) };
}

// ---------------------------------------------------------------- reading

/** A placement as an assistant reads it: where the instance's origin is, and how it is turned when it is. */
export function placementJson(t: readonly number[]): JsonObject {
  const out: JsonObject = { position: [r3(t[3]), r3(t[7]), r3(t[11])] };
  const turned = Math.abs(t[0] - 1) > 1e-9 || Math.abs(t[5] - 1) > 1e-9 || Math.abs(t[10] - 1) > 1e-9;
  if (turned) {
    // axis and angle of the rotation
    const tr = t[0] + t[5] + t[10], angle = Math.acos(Math.max(-1, Math.min(1, (tr - 1) / 2)));
    let axis: number[] = [t[9] - t[6], t[2] - t[8], t[4] - t[1]];
    const l = Math.hypot(axis[0], axis[1], axis[2]);
    if (l > 1e-9) axis = axis.map((v) => v / l);
    else axis = [Math.sqrt(Math.max(0, (t[0] + 1) / 2)), Math.sqrt(Math.max(0, (t[5] + 1) / 2)), Math.sqrt(Math.max(0, (t[10] + 1) / 2))];
    out.rotation = { axis: axis.map(r3), angle: r3((angle * 180) / Math.PI) };
  }
  return out;
}

/** One end of a mate; `compact` leaves the geometry's (long) name out. */
const endJson = (doc: ItemDoc, end: MateConnector, compact?: boolean): JsonObject => {
  const i = doc.items.get(end?.instance);
  return { instance: isInstance(i) ? i.name : String(end?.instance), kind: end?.ref?.kind, ...(compact ? {} : { name: end?.ref?.name }), ...(end?.ref2 ? { faces: compact ? 2 : [end.ref.name, end.ref2.name] } : {}), ...(end?.flip ? { flip: true } : {}) };
};

export interface ReadOptions { compact?: boolean; docName?(docId: string): string }

/** The assembly as an assistant reads it, with what the solver says. */
export function assemblyJson(doc: ItemDoc, defs: readonly MateDefinition[], geo: AssemblyGeometry, o: ReadOptions = {}): JsonObject {
  const instances = instancesOf(doc), mates = matesOf(doc);
  const solved = solveAssembly(doc, defs, geo);
  const hints: string[] = [];
  const nameOf = (id: string): string => { const x = doc.items.get(id); return x && typeof x.name === "string" ? x.name : id; };
  const rows = instances.map((i) => {
    const info = solved.instances.get(i.id), src = geo.pieces(i.source);
    const row: JsonObject = { id: i.id, name: i.name };
    const s = i.source;
    row.source = (o.docName ? o.docName(s.docId) : s.docId) + (s.kind === "part" ? "" : ` (${s.kind})`);
    if (s.kind === "part" && !o.compact) row.body = src.pieces.find((p) => p.id === s.body)?.name || s.body;
    if (configurationName(s)) row.configuration = configurationName(s);
    if (pinOf(s)) row.pinned = pinOf(s);
    Object.assign(row, placementJson(solved.transforms.get(i.id) || storedTransform(i)));
    if (i.fixed) row.fixed = true;
    if (i.suppressed) row.suppressed = true;
    if (i.hidden) row.hidden = true;
    if (isFlexible(i)) row.flexible = true;
    if (typeof i.mirrorOf === "string") row.mirror_of = nameOf(i.mirrorOf);
    const folder = typeof i.group === "string" ? doc.items.get(i.group) : undefined, copy = memberOf(i);
    if (folder && typeof folder.name === "string") row.folder = folder.name;
    if (copy) { const p = doc.items.get(copy.pattern); row.copy_of = `${nameOf(copy.seed)} (${p && typeof p.name === "string" ? p.name : "pattern"})`; }
    if (!i.suppressed) { if (info && info.dof !== null) row.freedoms = info.dof; if (src.status !== "ready") row.problem = src.message || "Its source could not be built."; }
    const supplier = (i as JsonObject).supplier;
    if (isObject(supplier) && typeof supplier.title === "string" && !o.compact) row.supplier = supplier.title;
    return row;
  });
  const mateRows = mates.map((m) => {
    const info = solved.mates.get(m.id);
    const row: JsonObject = { id: m.id, name: m.name, type: m.mateType, a: endJson(doc, m.a, o.compact), b: endJson(doc, m.b, o.compact) };
    if (!o.compact) { const p: JsonObject = {}; const base = defs.find((d) => d.type === m.mateType)?.defaults() || {}; const lim = !!(m.params && m.params.limits); for (const [k, v] of Object.entries(m.params || {})) if (base[k] !== v || (lim && /(Min|Max)$/.test(k))) p[k] = v; if (Object.keys(p).length) row.params = p; }
    if (m.suppressed) row.suppressed = true;
    row.state = info ? info.state : "ok";
    if (info && info.message) row.message = info.message;
    const values = solved.values.get(m.id) || (info ? info.values : {});
    if (values && Object.keys(values).length) row.values = Object.fromEntries(Object.entries(values).map(([k, v]) => [k, r3(v)]));
    return row;
  });
  // what else the document holds: relations, rigid groups, patterns, folders, named positions, exploded views
  const more: JsonObject = {};
  const relRows = relationsOf(doc).map((r) => {
    const info = solved.relations.get(r.id), def = relationDef(r.relationType);
    const side = (x: { mate: string; key: string }): string => `${nameOf(x.mate)}.${x.key}`;
    const row: JsonObject = { id: r.id, name: r.name, type: r.relationType, a: side(r.a), b: side(r.b) };
    if (!o.compact) row.params = r.params || {};
    if (def) row.ratio = def.describe(r.params || {});
    if (r.suppressed) row.suppressed = true;
    row.state = info ? info.state : "ok";
    if (info && info.message) row.message = info.message;
    return row;
  });
  if (relRows.length) more.relations = relRows;
  const rigid = rigidsOf(doc).map((g) => ({ id: g.id, name: g.name, instances: g.instances.map(nameOf), ...(g.suppressed ? { suppressed: true } : {}) }));
  if (rigid.length) more.groups = rigid;
  const patterns = patternsOf(doc).map((p) => ({
    id: p.id, name: p.name, type: p.patternType, instances: p.seeds.map(nameOf), count: p.count, ...(p.patternType === "linear" ? { spacing: p.spacing ?? 0 } : { angle: p.angle ?? 0 }),
    copies: instances.filter((i) => i.pattern === p.id).map((i) => i.name), ...(p.suppressed ? { suppressed: true } : {}),
  }));
  if (patterns.length) more.patterns = patterns;
  const folders = groupsOf(doc).map((g) => ({ id: g.id, name: g.name, instances: instances.filter((i) => i.group === g.id).map((i) => i.name) }));
  if (folders.length) more.folders = folders;
  const positions = positionsOf(doc).map((p) => ({ id: p.id, name: p.name, instances: Object.keys(p.transforms).map(nameOf) }));
  if (positions.length) more.positions = positions;
  // the mates inside flexible sub-assemblies, as "<instance>/<mate>": they can be driven from here
  const innerRows: JsonObject[] = [];
  for (const [id, v] of solved.values) { if (!id.includes("/")) continue; const info = solved.mates.get(id); innerRows.push({ name: innerName(doc, geo, id), values: Object.fromEntries(Object.entries(v).map(([k, x]) => [k, r3(x)])), ...(info && info.state !== "ok" ? { state: info.state } : {}) }); }
  if (innerRows.length) more.inner_mates = innerRows;
  Object.assign(more, moreJson(doc, o.compact));
  const explodes = explodesOf(doc).map((x) => ({ id: x.id, name: x.name, ...(o.compact ? {} : { offsets: Object.fromEntries(Object.entries(x.offsets).map(([id, v]) => [nameOf(id), v])) }) }));
  if (explodes.length) more.exploded_views = explodes;
  const active = instances.filter((i) => !i.suppressed);
  for (const r of relRows) if (r.state !== "ok" && r.state !== "suppressed") hints.push(`Relation "${r.name}" is ${r.state}${r.message ? ": " + r.message : ""}`);
  if (active.length && !active.some((i) => i.fixed)) hints.push("No instance is fixed, so the whole assembly can float: fix the base part with { op: \"fix\", instance }.");
  for (const m of mateRows) if (m.state !== "ok" && m.state !== "suppressed") hints.push(`Mate "${m.name}" is ${m.state}${m.message ? ": " + m.message : ""}`);
  const free = rows.filter((r) => typeof r.freedoms === "number" && (r.freedoms as number) > 0);
  if (free.length && active.some((i) => i.fixed)) hints.push(`${free.map((r) => `${r.name} (${r.freedoms})`).join(", ")} can still move: that is right for a moving part (a hinge leaves 1), otherwise add a mate.`);
  return {
    units: "mm, degrees",
    instances: rows, mates: mateRows, ...more,
    solve: { ok: solved.ok && !mateRows.some((m) => m.state === "conflict" || m.state === "error") && !relRows.some((r) => r.state === "conflict" || r.state === "error"), freedoms: solved.dof, ...(hints.length ? { hints } : {}) },
  };
}

/**
 * What a list of edits would break: the mates and relations that are in conflict (or cannot be evaluated) in
 * `after` and were not in `before`, in words.  One that was already in conflict is not this call's doing.  What
 * `atomic` refuses a call by, as cad_edit_features refuses one that would break a feature.  `geoAfter` is the
 * geometry `after` is read through when the edits make documents of their own.
 */
export function brokenBy(before: ItemDoc, after: ItemDoc, defs: readonly MateDefinition[], geo: AssemblyGeometry, geoAfter: AssemblyGeometry = geo): string[] {
  const bad = (s: MateInfo | undefined): boolean => !!s && (s.state === "conflict" || s.state === "error");
  const was = solveAssembly(before, defs, geo), now = solveAssembly(after, defs, geoAfter), out: string[] = [];
  const nameOf = (id: string): string => { const x = after.items.get(id); return x && typeof x.name === "string" ? x.name : id.includes("/") ? innerName(after, geoAfter, id) : id; };
  for (const [id, info] of now.mates) if (bad(info) && !bad(was.mates.get(id))) out.push(`mate "${nameOf(id)}" (${info.state}${info.message ? ": " + info.message : ""})`);
  for (const [id, info] of now.relations) if (bad(info) && !bad(was.relations.get(id))) out.push(`relation "${nameOf(id)}" (${info.state}${info.message ? ": " + info.message : ""})`);
  return out;
}

/**
 * The way from assembly `docId` down to assembly `target` through the sub-assemblies it places: the documents on
 * the way, both ends included, or null when `docId` does not contain `target`.  `load` gives the instances of an
 * assembly document (null: it cannot be read).  What stops an assembly from being placed inside one of its own
 * sub-assemblies, where it would contain itself.
 */
export async function assemblyPath(docId: string, target: string, load: (docId: string) => Promise<readonly InstanceItem[] | null>, trail: readonly string[] = []): Promise<string[] | null> {
  if (trail.includes(docId)) return null;
  const inside = ((await load(docId)) || []).filter((i) => i.source.kind === "assembly").map((i) => i.source.docId);
  if (inside.includes(target)) return [docId, target];
  for (const id of new Set(inside)) { const deeper = await assemblyPath(id, target, load, [...trail, docId]); if (deeper) return [docId, ...deeper]; }
  return null;
}

/** The mate types with their parameters, for the "mates" page of cad_reference. */
export function mateTypesText(defs: readonly MateDefinition[], fieldDoc: (f: ParamField) => JsonObject): string {
  const sorted = defs.slice().sort((a, b) => (a.order ?? 1e6) - (b.order ?? 1e6));
  let text = "";
  for (const d of sorted) {
    const free = d.freedom.translation + d.freedom.rotation;
    const values = (d.solve?.values || []).map((v) => `${v.key} (${v.unit})`).join(", ");
    text += `- ${d.type}: ${d.title}. Leaves ${free === 0 ? "no freedom" : `${d.freedom.translation} translation${d.freedom.translation === 1 ? "" : "s"} and ${d.freedom.rotation} rotation${d.freedom.rotation === 1 ? "" : "s"}`}.`;
    if (values) text += ` Values that can be driven and limited: ${values}.`;
    const fields = d.schema.map((f) => { const doc = fieldDoc(f); return `${f.key} (${f.kind === "number" ? (f.unit === "deg" ? "deg" : "mm") : f.kind}${doc.hint ? ": " + doc.hint : ""})`; });
    if (fields.length) text += ` params: ${fields.join("; ")}.`;
    if (d.pairs) text += ` Each connector is TWO faces of its instance, a: { instance, faces: [<face>, <face>] } (the two walls of the slot), b the same (the two sides of the tab).`;
    text += "\n";
  }
  return text;
}

// ---------------------------------------------------------------- planning edits

export interface AssemblyPlan {
  changes: ItemChange[]; inverse: ItemChange[]; done: string[]; problems: string[]; after: ItemDoc;
  notes: string[];
  /** what the plan needs written OUTSIDE this assembly: new sub-assembly documents, parts' properties in their part studios */
  created?: PlanCreated[];
  studioChanges?: Map<string, ItemChange[]>;
  /** the instance (or mate) id each edit's ref names */
  refs?: ReadonlyMap<string, string>;
}

/** What an insert places, worked out before planning (the host builds the source and asks the suppliers). */
export interface ResolvedInsert { offers: { source: InstanceSource; name: string; /** where it goes with no place given, and what at and rotate start from (a board: its middle at the origin); absent: its own origin */ transform?: Transform }[]; supplier?: JsonObject; problem?: string }

export interface PlanContext {
  defs: readonly MateDefinition[];
  geo: AssemblyGeometry;
  /** the ids of the documents a "subassembly" edit will fill, by its index in the list (absent: a dry run) */
  newDocs?: ReadonlyMap<number, string>;
  /** what each insert edit places, by its index in the list */
  inserts: ReadonlyMap<number, ResolvedInsert>;
  standing?: Standing;
}

const copyDoc = (doc: ItemDoc): ItemDoc => ({ ...doc, head: { ...doc.head }, items: new Map(doc.items) });

export const ASSEMBLY_OPS = ["insert", "move", "fix", "rename", "suppress", "hide", "delete", "copy", "mate", "set_mate", "drive", "relation", "group", "pattern", "replicate", "position", "folder", "replace", "explode", "fasten", ...MORE_OPS];
/** what rename, suppress and delete take besides an instance or a mate, by the key that names it */
const OTHER_KINDS = ["relation", "group", "pattern", "position", "folder", "exploded_view", "display", "view", "connector"] as const;
const RELATION_NAMES: { [k: string]: string } = { "rack and pinion": "rack", "rack-and-pinion": "rack", "rack_and_pinion": "rack" };

function move(mesh: BodyMesh, t: Transform): BodyMesh {
  const go = (src: Float32Array, w: number): Float32Array => {
    const out = new Float32Array(src.length);
    for (let i = 0; i + 2 < src.length; i += 3) { const x = src[i], y = src[i + 1], z = src[i + 2]; out[i] = t[0] * x + t[1] * y + t[2] * z + w * t[3]; out[i + 1] = t[4] * x + t[5] * y + t[6] * z + w * t[7]; out[i + 2] = t[8] * x + t[9] * y + t[10] * z + w * t[11]; }
    return out;
  };
  return { ...mesh, positions: go(mesh.positions, 1), normals: go(mesh.normals, 0), edges: { ...mesh.edges, positions: go(mesh.edges.positions, 1) }, vertices: { ...mesh.vertices, positions: go(mesh.vertices.positions, 1) } };
}

/** A rotation about an axis through a point, as a placement to multiply in front of another. */
export function rotation(axis: Vec3, degrees: number, about: Vec3): Transform {
  const l = Math.hypot(axis[0], axis[1], axis[2]) || 1, [x, y, z] = [axis[0] / l, axis[1] / l, axis[2] / l];
  const a = (degrees * Math.PI) / 180, c = Math.cos(a), s = Math.sin(a), k = 1 - c;
  const R = [c + x * x * k, x * y * k - z * s, x * z * k + y * s, y * x * k + z * s, c + y * y * k, y * z * k - x * s, z * x * k - y * s, z * y * k + x * s, c + z * z * k];
  const t = [0, 1, 2].map((r) => about[r] - (R[r * 3] * about[0] + R[r * 3 + 1] * about[1] + R[r * 3 + 2] * about[2]));
  return [R[0], R[1], R[2], t[0], R[3], R[4], R[5], t[1], R[6], R[7], R[8], t[2]];
}
const AXES: { [k: string]: Vec3 } = { x: [1, 0, 0], y: [0, 1, 0], z: [0, 0, 1] };

/**
 * Turn a list of edits into item changes.  Each edit sees the assembly as the ones before it left it, with the
 * mates solved; if any is wrong nothing is planned and every problem is listed.  The edits:
 *   { op: "insert", part | assembly | board | standard | model, body?, name?, at?, rotate?, fixed?, ref? }
 *   { op: "move", instance, to? | by?, rotate?: { axis, angle, about? } }
 *   { op: "fix", instance, fixed? } · { op: "rename", instance | mate, name } · { op: "suppress", instance | mate, suppressed? }
 *   { op: "hide", instance, hidden? } · { op: "delete", instance | mate } · { op: "copy", instance, count?, step }
 *   { op: "mate", type, a, b, name?, params?, ref? } · { op: "set_mate", mate, a?, b?, params?, type?, name? }
 *   { op: "drive", mate, value, key? }
 *   { op: "relation", type, a: <mate> | { mate, key }, b?, params?, name?, ref? } · { op: "relation", relation, params?, a?, b?, name? }
 *   { op: "group", instances, name?, ref? } · { op: "folder", name, instances? } · { op: "folder", instances, remove: true }
 *   { op: "pattern", type: "linear" | "circular", instances, count, step? | angle?, axis?, about?, name?, ref? }
 *   { op: "pattern", pattern, count?, spacing?, angle?, name?, dissolve? } · { op: "replicate", instance, mate? }
 *   { op: "position", name } (save) · { op: "position", position } (go to it) · { op: "replace", instance, part | … }
 *   { op: "explode", name?, spread? | offsets? }
 * rename, suppress and delete also take relation, group, pattern, position, folder or exploded_view in place of instance.
 * An instance or a mate is named by its id, its exact name, or "$ref" of an insert or mate earlier in the list.
 * A connector (a, b) is { instance, face | edge | vertex: <name or pick>, flip? } or { instance, kind, name | pick }.
 */
export function planAssemblyEdits(doc: ItemDoc, list: unknown, ctx: PlanContext): AssemblyPlan {
  const work = copyDoc(doc);
  const changes: ItemChange[] = [], inverse: ItemChange[] = [], done: string[] = [], problems: string[] = [], notes: string[] = [];
  const refs = new Map<string, string>();
  const empty = (): AssemblyPlan => ({ changes: [], inverse: [], done: [], problems, after: doc, notes: [] });
  if (!Array.isArray(list) || !list.length) { problems.push("edits must be a list with at least one edit"); return empty(); }
  const take = (cs: ItemChange[]): void => { for (const c of cs) { const inv = invertChange(work, c); if (applyChanges(work, [c]).size) { changes.push(c); if (inv) inverse.unshift(inv); } } };
  /** solve, and write the placements and mate values the solver found into the working document */
  const settle = (o: SolveOptions = {}): Solved => {
    const s = solveAssembly(work, ctx.defs, ctx.geo, { ...o, analyze: false });
    take(storeSolved(work, s));
    return s;
  };
  const created: PlanCreated[] = [], studioChanges = new Map<string, ItemChange[]>();
  // sub-assemblies made by this plan are read from what the plan put in them
  ctx = { ...ctx, geo: overlayGeo(ctx.geo, created) };
  const standing = ctx.standing || move;
  // feature patterns that name their pattern feature are brought up to what it makes now, before anything else
  {
    const f = extras.followFeaturePatterns(work, (host, feature) => { const got = ctx.geo.patterns ? ctx.geo.patterns(host.source) : undefined; return got === undefined || got === null ? undefined : got[feature] || null; });
    if (f.changes.length) { take(f.changes); settle(); }
    for (const x of f.followed) notes.push(`Pattern "${x.name}" follows its pattern feature, which changed: it has ${x.copies} cop${x.copies === 1 ? "y" : "ies"} now.`);
    for (const name of f.lost) notes.push(`Pattern "${name}" follows a pattern feature that is no longer in its part or makes no copies: its copies were left where they are.`);
  }

  list.forEach((raw, n) => {
    const e = raw as JsonObject;
    const where = `edit ${n + 1}` + (isObject(e) && typeof e.op === "string" ? ` (${e.op})` : "");
    const bad = (m: string): void => { problems.push(`${where}: ${m}`); };
    if (!isObject(e) || typeof e.op !== "string") { bad(`needs an op (${ASSEMBLY_OPS.join(", ")})`); return; }
    const instances = instancesOf(work), mates = matesOf(work);
    const key = (v: unknown): string => (typeof v === "string" && v.startsWith("$") && refs.has(v.slice(1)) ? refs.get(v.slice(1))! : String(v));
    const instance = (v: unknown, what = "instance"): InstanceItem | null => {
      if (typeof v !== "string" || !v) { bad(`${what} is required: an instance's name or id`); return null; }
      const k = key(v), low = k.toLowerCase();
      const hit = instances.find((i) => i.id === k) || instances.find((i) => i.name === k) || instances.find((i) => i.name.toLowerCase() === low);
      if (!hit) bad(`there is no instance "${v}". The instances are: ${instances.map((i) => i.name).join(", ") || "(none; insert one first)"}`);
      return hit || null;
    };
    const mate = (v: unknown): MateItem | null => {
      if (typeof v !== "string" || !v) { bad("mate is required: a mate's name or id"); return null; }
      const k = key(v), low = k.toLowerCase();
      let hit = mates.find((m) => m.id === k) || mates.find((m) => m.name === k) || mates.find((m) => m.name.toLowerCase() === low);
      // a mate inside a flexible sub-assembly, "<instance>/<mate>": it can be driven, not edited, from here
      if (!hit && k.includes("/") && e.op === "drive") hit = innerMates(work, ctx.geo).find((m) => m.id === k || m.name.toLowerCase() === low);
      if (!hit) bad(`there is no mate "${v}". The mates are: ${mates.map((m) => m.name).join(", ") || "(none)"}`);
      return hit || null;
    };
    /** one end of a mate from what the edit says: the geometry is picked on the instance where it stands */
    const connector = (v: unknown, side: string): { end: MateConnector; surface: string; explicit: boolean } | null => {
      if (!isObject(v)) { bad(`${side} is a connector: { instance, face | edge | vertex: <name or pick>, flip? }`); return null; }
      const odd = Object.keys(v).filter((k) => !["instance", "face", "edge", "vertex", "faces", "flip", "ref", "kind", "name", "pick", "connector"].includes(k));
      if (odd.length) { bad(`${side} has no key ${odd.map((k) => `"${k}"`).join(", ")}: a connector is { instance, face | edge | vertex: <name or pick>, flip? }, or { instance, faces: [<face>, <face>] } for the middle of two faces`); return null; }
      const inst = instance(v.instance, `${side}.instance`); if (!inst) return null;
      if (typeof v.connector === "string") {
        // a mate connector by name: one made in this assembly on the instance, or one made in its part studio
        const low = v.connector.toLowerCase(), k = key(v.connector);
        const own = connectorsOf(work).filter((c) => c.instance === inst.id).find((c) => c.id === k || c.name.toLowerCase() === low);
        if (own) return { end: { instance: inst.id, ref: own.ref, connector: own.id, ...(v.flip === true ? { flip: true } : {}) }, surface: `Mate connector ${own.name}`, explicit: true };
        const src2 = ctx.geo.pieces(inst.source), body = inst.source.kind === "part" ? inst.source.body : "";
        const studio = (src2.connectors || []).filter((c) => !body || c.owner === body);
        const sc = studio.find((c) => c.id === k || c.name.toLowerCase() === low);
        if (sc) return { end: { instance: inst.id, ref: studioRef(sc), ...(v.flip === true ? { flip: true } : {}) }, surface: `Mate connector ${sc.name}`, explicit: true };
        bad(`${side}: ${inst.name} has no mate connector "${v.connector}". It has: ${[...connectorsOf(work).filter((c) => c.instance === inst.id).map((c) => c.name), ...studio.map((c) => c.name + " (part studio)")].join(", ") || "(none; { op: \"connector\", instance, face | edge | vertex } makes one)"}`);
        return null;
      }
      const two = v.faces !== undefined;
      if (two && (!Array.isArray(v.faces) || v.faces.length !== 2)) { bad(`${side}.faces is two faces of ${inst.name}: [<name or pick>, <name or pick>]; the connector is the plane half-way between them`); return null; }
      let kind: GeoKind | null = null, what: unknown;
      if (two) { kind = "face"; what = (v.faces as unknown[])[0]; }
      else
      for (const k of ["face", "edge", "vertex"] as GeoKind[]) if (v[k] !== undefined) { kind = k; what = v[k]; }
      if (!kind && isObject(v.ref)) { kind = v.ref.kind as GeoKind; what = v.ref.name; }
      if (!kind && typeof v.kind === "string") { kind = v.kind as GeoKind; what = v.pick !== undefined ? v.pick : v.name; }
      if (!kind || !["face", "edge", "vertex"].includes(kind) || what === undefined) { bad(`${side} needs face, edge or vertex: a name from cad_find_geometry, or a pick ("top", { hole: true, diameter: 5 }, …)`); return null; }
      const src = ctx.geo.pieces(inst.source);
      if (src.status !== "ready" || !src.pieces.length) { bad(`${side}: ${inst.name} has no geometry (${src.message || "its source could not be built"})`); return null; }
      const placed = storedTransform(inst);
      let last = "";
      // a name is looked for on every piece; a pick takes the best of the first piece that has a match
      for (const p of src.pieces) {
        const t = p.local ? multiply(placed, p.local) : placed;
        try {
          const g = pickGeometry(standing(p.mesh, t), kind, what)[0];
          const f = connectorOf(p.mesh, { kind, name: g.name });
          const end: MateConnector = { instance: inst.id, ref: { kind, body: p.id, name: g.name } as GeomRef };
          if (v.flip === true) end.flip = true;
          if (two) {
            // the second face is of the same piece, and not the first again
            const g2 = pickGeometry(standing(p.mesh, t), "face", (v.faces as unknown[])[1]).find((x) => x.name !== g.name);
            if (!g2) { bad(`${side}.faces on ${inst.name}: the two faces are the same face (${g.name}); pick the two walls, for example ["left", "right"]`); return null; }
            end.ref2 = { kind: "face", body: p.id, name: g2.name } as GeomRef;
            return { end, surface: "Middle of two faces", explicit: true };
          }
          return { end, surface: f ? describeConnector(f, kind) : kind, explicit: typeof v.flip === "boolean" };
        } catch (err) { if (!(err instanceof PickError)) throw err; last = err.message; }
      }
      bad(`${side} on ${inst.name}: ${last}`);
      return null;
    };
    const checkParams = (def: MateDefinition, params: JsonObject): boolean => {
      const known = new Set([...def.schema.map((f) => f.key), "offsetX", "offsetY", "offsetZ", "offset", "rotation", "reorient", ...Object.keys(def.defaults())]);
      const odd = Object.keys(params).filter((k) => !known.has(k));
      if (odd.length) { bad(`a ${def.type} mate has no parameter ${odd.map((k) => `"${k}"`).join(", ")}. Its parameters are: ${Array.from(known).join(", ")}`); return false; }
      for (const f of def.schema) { const v = params[f.key]; if (v === undefined) continue; if (f.kind === "number" && !num(v)) { bad(`${f.key} must be a number`); return false; } if (f.kind === "boolean" && typeof v !== "boolean") { bad(`${f.key} must be true or false`); return false; } }
      return true;
    };
    const told = (s: Solved, id: string, name: string): void => {
      let info = s.mates.get(id);
      // why, and against which mates: the solver only works that out when asked to analyse
      if (info && info.state === "conflict") info = solveAssembly(work, ctx.defs, ctx.geo).mates.get(id) || info;
      if (info && info.state !== "ok") notes.push(`Mate "${name}" is ${info.state}${info.message ? ": " + info.message : ""}`);
    };
    const toldRelation = (s: Solved, id: string, name: string): void => {
      const info = s.relations.get(id);
      if (info && info.state !== "ok") notes.push(`Relation "${name}" is ${info.state}${info.message ? ": " + info.message : ""}`);
    };
    const lists = { relation: () => relationsOf(work), group: () => rigidsOf(work), pattern: () => patternsOf(work), position: () => positionsOf(work), folder: () => groupsOf(work), exploded_view: () => explodesOf(work), display: () => displaysOf(work), view: () => viewsOf(work), connector: () => connectorsOf(work) };
    /** a relation, rigid group, pattern, named position, folder or exploded view, by name, id or "$ref" */
    const other = (kind: (typeof OTHER_KINDS)[number], v: unknown): { id: string; name: string } | null => {
      const all = lists[kind]() as { id: string; name: string }[], word = kind === "display" ? "display state" : kind.replace("_", " ");
      if (typeof v !== "string" || !v) { bad(`${kind} is required: its name or id`); return null; }
      const k = key(v), low = k.toLowerCase();
      const hit = all.find((x) => x.id === k) || all.find((x) => x.name === k) || all.find((x) => x.name.toLowerCase() === low);
      if (!hit) bad(`there is no ${word} "${v}". The ${word}s are: ${all.map((x) => x.name).join(", ") || "(none)"}`);
      return hit || null;
    };
    /** what a rename, suppress or delete is about: an instance, a mate, or one of the other kinds */
    const subject = (): { id: string; name: string } | null => {
      if (e.mate !== undefined) return mate(e.mate);
      for (const k of OTHER_KINDS) if (e[k] !== undefined) return other(k, e[k]);
      return instance(e.instance);
    };
    const several = (v: unknown, least: number, what: string): InstanceItem[] | null => {
      const list = Array.isArray(v) ? v : v === undefined && e.instance !== undefined ? [e.instance] : null;
      if (!list || list.length < least) { bad(`instances is a list of ${least > 1 ? `${least} or more ` : ""}instances (names, ids or "$ref"): ${what}`); return null; }
      const out: InstanceItem[] = [];
      for (const x of list) { const i = instance(x, "instances"); if (!i) return null; if (!out.includes(i)) out.push(i); }
      return out;
    };
    const axisOf = (v: unknown): Vec3 | null => (typeof v === "string" ? AXES[v.toLowerCase()] || null : vec(v) && Math.hypot(v[0], v[1], v[2]) > 1e-9 ? v : null);
    const remember = (id: string): void => { if (typeof e.ref === "string" && e.ref) refs.set(e.ref.replace(/^\$/, ""), id); };

    const env: MoreEnv = { e, n, work, ctx, bad, take, settle, done, notes, instance, mate, several, other: other as MoreEnv["other"], connector, remember, key, created, studioChanges, told, solve: (o) => solveAssembly(work, ctx.defs, ctx.geo, o), store: (x) => take(storeSolved(work, x)), geometry: () => solverGeometry(ctx.geo) };
    if (planMore(env)) return;
    switch (e.op) {
      case "insert": {
        const got = ctx.inserts.get(n);
        if (!got || got.problem || !got.offers.length) { bad(got && got.problem ? got.problem : "say what to insert: part (a part studio's path), assembly (an assembly's path), board (a circuit board's path), standard (\"M5x20 socket head\") or model ({ provider, id } from cad_search_models)"); return; }
        if (e.at !== undefined && !vec(e.at)) { bad("at is where the instance's origin goes: [x, y, z] in millimetres"); return; }
        let turn: Transform | null = null;
        if (e.rotate !== undefined) {
          const r = e.rotate as JsonObject;
          const axis = isObject(r) ? (typeof r.axis === "string" ? AXES[r.axis.toLowerCase()] : vec(r.axis) ? r.axis : null) : null;
          if (!axis || !num((r as JsonObject).angle)) { bad("rotate is { axis: \"x\" | \"y\" | \"z\" | [x, y, z], angle: degrees }"); return; }
          turn = rotation(axis, (r as JsonObject).angle as number, [0, 0, 0]);
        }
        const same = (a: InstanceSource, b: InstanceSource) => a.kind === b.kind && a.docId === b.docId && (a.kind !== "part" || (b.kind === "part" && a.body === b.body));
        const list2 = got.offers.map((o, k) => {
          let t: Transform = turn ? (turn.slice() as Transform) : (IDENTITY.slice() as Transform);
          if (vec(e.at)) { t[3] = e.at[0]; t[7] = e.at[1]; t[11] = e.at[2]; }
          else {
            // a part keeps the place its studio gave it; one that is already there is set beside its like
            const before = instances.filter((i) => same(i.source, o.source)).length + got.offers.slice(0, k).filter((x) => same(x.source, o.source)).length;
            if (before) { let width = 0; for (const p of ctx.geo.pieces(o.source).pieces) if (o.source.kind !== "part" || p.id === (o.source as { body: string }).body) width = Math.max(width, p.mesh.bbox[3] - p.mesh.bbox[0]); t = t.slice() as Transform; t[3] += before * (width * 1.15 + 5); }
          }
          if (o.transform) t = multiply(t, o.transform);
          const name = typeof e.name === "string" && e.name.trim() ? (got.offers.length > 1 ? `${e.name.trim()} ${o.name}` : e.name.trim()) : o.name;
          return { source: o.source, name, transform: t, fixed: e.fixed === true };
        });
        const made = edits.insertInstances(work, list2);
        const withSupplier = got.supplier ? made.changes.map((c) => (c.kind === "ADDED" ? { ...c, item: { ...c.item, supplier: got.supplier } } : c)) : made.changes;
        take(withSupplier as ItemChange[]);
        if (typeof e.ref === "string" && e.ref) refs.set(e.ref.replace(/^\$/, ""), made.items[0].id);
        done.push(`inserted ${made.items.map((i) => `"${i.name}"`).join(", ")}` + (e.fixed === true ? " (fixed)" : ""));
        return;
      }
      case "move": {
        const i = instance(e.instance); if (!i) return;
        let t = storedTransform(i);
        if (e.to !== undefined) { if (!vec(e.to)) { bad("to is where the instance's origin goes: [x, y, z] in millimetres"); return; } t[3] = e.to[0]; t[7] = e.to[1]; t[11] = e.to[2]; }
        if (e.by !== undefined) { if (!vec(e.by)) { bad("by is a displacement: [dx, dy, dz] in millimetres"); return; } t[3] += e.by[0]; t[7] += e.by[1]; t[11] += e.by[2]; }
        if (e.rotate !== undefined) {
          const r = e.rotate as JsonObject;
          const axis = isObject(r) ? (typeof r.axis === "string" ? AXES[r.axis.toLowerCase()] : vec(r.axis) ? r.axis : null) : null;
          if (!axis || !num(r.angle)) { bad("rotate is { axis: \"x\" | \"y\" | \"z\" | [x, y, z], angle: degrees, about?: [x, y, z] } (about: a point of the axis, in assembly space; the instance's own origin when omitted)"); return; }
          const about: Vec3 = vec(r.about) ? r.about : [t[3], t[7], t[11]];
          t = multiply(rotation(axis, r.angle, about), t);
        }
        if (e.to === undefined && e.by === undefined && e.rotate === undefined) { bad("give to, by or rotate"); return; }
        take(edits.setTransforms(work, new Map([[i.id, t]])));
        const s = settle({ free: true, ...(e.rotate !== undefined ? { turn: { instance: i.id, q: poseOf(t).q } } : {}) });
        const now = s.transforms.get(i.id) || t;
        const held = Math.hypot(now[3] - t[3], now[7] - t[7], now[11] - t[11]) > 1e-4;
        done.push(`moved "${i.name}" to [${[now[3], now[7], now[11]].map(r3).join(", ")}]` + (held ? " (its mates hold it: it went as far as they allow)" : ""));
        return;
      }
      case "fix": {
        const i = instance(e.instance); if (!i) return;
        const on = e.fixed !== false;
        take(edits.setFixed(work, [i.id], on)); done.push(`${on ? "fixed" : "freed"} "${i.name}"`);
        return;
      }
      case "rename": {
        const it = subject(); if (!it) return;
        if (typeof e.name !== "string" || !e.name.trim()) { bad("name is required"); return; }
        take(edits.renameItem(work, it.id, e.name)); done.push(`renamed "${it.name}" to "${e.name.trim()}"`);
        return;
      }
      case "suppress": {
        const it = subject(); if (!it) return;
        if (e.position !== undefined || e.folder !== undefined || e.exploded_view !== undefined) { bad("an instance, a mate, a relation, a group or a pattern can be suppressed; a named position, a folder or an exploded view cannot"); return; }
        const on = e.suppressed !== false;
        take(edits.setSuppressed(work, [it.id], on)); settle();
        done.push(`${on ? "suppressed" : "unsuppressed"} "${it.name}"`);
        return;
      }
      case "hide": {
        const i = instance(e.instance); if (!i) return;
        const on = e.hidden !== false;
        take(edits.setHidden(work, [i.id], on)); done.push(`${on ? "hid" : "showed"} "${i.name}"`);
        return;
      }
      case "delete": {
        const it = subject(); if (!it) return;
        const lost = isInstance(it as InstanceItem) ? mates.filter((m) => m.a.instance === it.id || m.b.instance === it.id).map((m) => m.name) : [];
        take(edits.deleteItems(work, [it.id])); settle();
        done.push(`deleted "${it.name}"` + (lost.length ? ` and its mates (${lost.join(", ")})` : ""));
        return;
      }
      case "copy": {
        const i = instance(e.instance); if (!i) return;
        if (!vec(e.step)) { bad("step is the displacement from one copy to the next: [dx, dy, dz] in millimetres"); return; }
        const count = e.count === undefined ? 1 : Math.round(Number(e.count));
        if (!(count >= 1 && count <= 200)) { bad("count is the number of copies, 1 to 200"); return; }
        const made = edits.copyInstances(work, [i.id], count, e.step);
        take(made.changes);
        if (typeof e.ref === "string" && e.ref) refs.set(e.ref.replace(/^\$/, ""), made.items[0].id);
        done.push(`copied "${i.name}" ${count} time${count === 1 ? "" : "s"}: ${made.items.map((x) => `"${x.name}"`).join(", ")}`);
        return;
      }
      case "mate": {
        const def = ctx.defs.find((d) => d.type === String(e.type || "").toLowerCase());
        if (!def) { bad(`unknown mate type "${String(e.type)}". The types are: ${ctx.defs.map((d) => d.type).join(", ")} (cad_reference topic "mates")`); return; }
        const a = connector(e.a, "a"), b = connector(e.b, "b"); if (!a || !b) return;
        if (a.end.instance === b.end.instance) { bad("a and b must be on two different instances"); return; }
        if (def.pairs && (!a.end.ref2 || !b.end.ref2)) { bad(`a ${def.type} mate needs two faces on each side: a: { instance, faces: [<face>, <face>] } (the two walls of the slot) and b: { instance, faces: [<face>, <face>] } (the two sides of the tab)`); return; }
        const given = isObject(e.params) ? e.params : {};
        if (!checkParams(def, given)) return;
        const params: JsonObject = { ...def.defaults(), ...given };
        // two flat faces are mated facing each other unless the edit says how
        if (a.surface === "Flat face" && b.surface === "Flat face" && !a.explicit && !b.explicit) { b.end.flip = true; }
        const name = typeof e.name === "string" && e.name.trim() ? e.name.trim() : numberedName(mates.map((m) => m.name), def.title);
        const made = edits.addMate(work, { mateType: def.type, name, a: a.end, b: b.end, params }, newId());
        take(made.changes);
        if (typeof e.ref === "string" && e.ref) refs.set(e.ref.replace(/^\$/, ""), made.item.id);
        const s = settle({ seed: made.item.id });
        told(s, made.item.id, name);
        const ia = work.items.get(a.end.instance) as InstanceItem, ib = work.items.get(b.end.instance) as InstanceItem;
        done.push(`added ${def.title.toLowerCase()} mate "${name}": ${ia.name} (${a.surface.toLowerCase()}) to ${ib.name} (${b.surface.toLowerCase()}${b.end.flip ? ", flipped" : ""})`);
        return;
      }
      case "set_mate": {
        const m = mate(e.mate); if (!m) return;
        const def = ctx.defs.find((d) => d.type === (typeof e.type === "string" ? e.type.toLowerCase() : m.mateType));
        if (!def) { bad(`unknown mate type "${String(e.type)}". The types are: ${ctx.defs.map((d) => d.type).join(", ")}`); return; }
        const patch: Partial<Pick<MateItem, "name" | "a" | "b" | "params" | "mateType">> = {};
        if (e.a !== undefined) { const a = connector(e.a, "a"); if (!a) return; patch.a = a.end; }
        if (e.b !== undefined) { const b = connector(e.b, "b"); if (!b) return; patch.b = b.end; }
        if ((patch.a || m.a).instance === (patch.b || m.b).instance) { bad("a and b must be on two different instances"); return; }
        if (isObject(e.params)) { if (!checkParams(def, e.params)) return; patch.params = { ...(def.type === m.mateType ? m.params : def.defaults()), ...e.params }; }
        else if (def.type !== m.mateType) patch.params = def.defaults();
        if (def.type !== m.mateType) patch.mateType = def.type;
        if (def.pairs && (!(patch.a || m.a).ref2 || !(patch.b || m.b).ref2)) { bad(`a ${def.type} mate needs two faces on each side: give a and b as { instance, faces: [<face>, <face>] }`); return; }
        if (typeof e.name === "string" && e.name.trim()) patch.name = e.name.trim();
        if (!Object.keys(patch).length) { bad("give a, b, params, type or name"); return; }
        take(edits.updateMate(work, m.id, patch));
        const s = settle({ seed: m.id });
        told(s, m.id, patch.name || m.name);
        done.push(`changed mate "${m.name}"${patch.name ? ` (now "${patch.name}")` : ""}`);
        return;
      }
      case "drive": {
        const m = mate(e.mate); if (!m) return;
        const def = ctx.defs.find((d) => d.type === m.mateType), values = def?.solve?.values || [];
        if (!values.length) { bad(`a ${m.mateType} mate has no value to drive. Mates with one: ${ctx.defs.filter((d) => d.solve?.values?.length).map((d) => `${d.type} (${d.solve!.values!.map((v) => v.key).join(", ")})`).join(", ")}`); return; }
        const v = typeof e.key === "string" ? values.find((x) => x.key === e.key) : values[0];
        if (!v) { bad(`key is one of ${values.map((x) => x.key).join(", ")}`); return; }
        if (!num(e.value)) { bad(`value is a number (${v.unit === "deg" ? "degrees" : "millimetres"})`); return; }
        const unit = v.unit === "deg" ? "°" : " mm";
        if (m.params && m.params.limits) {
          // outside the mate's own limits: say so, with the limits (an angle may be reached either way round)
          const lo = m.params[v.key + "Min"], hi = m.params[v.key + "Max"];
          const min = Math.min(num(lo) ? lo : -Infinity, num(hi) ? hi : Infinity), max = Math.max(num(lo) ? lo : -Infinity, num(hi) ? hi : Infinity);
          const inside = (x: number): boolean => x >= min - 1e-9 && x <= max + 1e-9;
          if (!(v.unit === "deg" && !multiTurn(m.params, v.key, v.unit) ? inside(e.value) || inside(e.value - 360) || inside(e.value + 360) : inside(e.value))) {
            bad(`"${m.name}" cannot be at ${v.key} ${e.value}${unit}: its limits are ${Number.isFinite(min) ? min + unit : "none"} to ${Number.isFinite(max) ? max + unit : "none"}. Stay inside them, or change them with { op: "set_mate", mate, params: { ${v.key}Min, ${v.key}Max } } (limits: false turns them off)`);
            return;
          }
        }
        if (multiTurn(m.params || {}, v.key, v.unit)) {
          // limits wider than a turn: the angle is counted through whole turns, so it is taken there a quarter turn at a time
          const from = solveAssembly(work, ctx.defs, ctx.geo, { analyze: false }).values.get(m.id)?.[v.key] ?? 0;
          const steps = Math.max(1, Math.ceil(Math.abs(e.value - from) / 90));
          for (let k = 1; k < steps; k++) { const part = solveAssembly(work, ctx.defs, ctx.geo, { drives: [{ mate: m.id, key: v.key, value: from + ((e.value - from) * k) / steps }], analyze: false }); if (part.mates.get(m.id)?.state !== "ok") break; take(storeSolved(work, part)); }
        }
        let s = solveAssembly(work, ctx.defs, ctx.geo, { drives: [{ mate: m.id, key: v.key, value: e.value }], analyze: false });
        let info = s.mates.get(m.id);
        const got = s.values.get(m.id)?.[v.key];
        const off = (x: number, y: number): number => (v.unit === "deg" ? Math.abs(((x - y + 540) % 360) - 180) : Math.abs(x - y));
        // a mate that held before and does not now is what this value would break (one that was already in conflict is not)
        const was = solveAssembly(work, ctx.defs, ctx.geo, { analyze: false }).mates;
        const broken = (x: Solved): string[] => Array.from(x.mates).filter(([id, y]) => id !== m.id && y.state === "conflict" && was.get(id)?.state !== "conflict").map(([id]) => `"${(work.items.get(id) as MateItem | undefined)?.name || innerName(work, ctx.geo, id)}"`);
        if (!info || info.state !== "ok" || broken(s).length || got === undefined || off(got, e.value) > 1e-3) {
          // which mates stop it: the solver names them when asked to analyse
          if (info && info.state === "conflict") { s = solveAssembly(work, ctx.defs, ctx.geo, { drives: [{ mate: m.id, key: v.key, value: e.value }] }); info = s.mates.get(m.id) || info; }
          const stopped = broken(s);
          const why = info && info.state !== "ok" && info.message ? info.message.replace(/\.+$/, "") : stopped.length ? `it would break ${stopped.join(", ")}` : `the other mates stop it at ${got === undefined ? "its present value" : r3(got) + unit}`;
          bad(`"${m.name}" cannot be at ${v.key} ${e.value}${unit}: ${why}`);
          return;
        }
        take(storeSolved(work, s));
        done.push(`moved "${m.name}" to ${v.key} ${e.value}${unit}`);
        return;
      }
      case "relation": {
        const have = e.relation !== undefined ? (other("relation", e.relation) as extras.RelationItem | null) : null;
        if (e.relation !== undefined && !have) return;
        const type = have ? have.relationType : RELATION_NAMES[String(e.type || "").toLowerCase()] || String(e.type || "").toLowerCase();
        const def = relationDef(type);
        if (!def) { bad(`unknown relation type "${String(e.type)}". The types are: ${RELATIONS.map((r) => `${r.type} (${r.title.toLowerCase()})`).join(", ")}`); return; }
        /** one side: a mate that has a value of the unit this side ties (an angle, a distance) */
        const end = (v: unknown, side: "a" | "b"): extras.RelationEnd | null => {
          const m = mate(isObject(v) ? v.mate : v); if (!m) return null;
          const want = def[side].unit, values = ctx.defs.find((d) => d.type === m.mateType)?.solve?.values || [];
          const val = isObject(v) && typeof v.key === "string" ? values.find((x) => x.key === v.key) : values.find((x) => x.unit === want);
          if (!val || val.unit !== want) { bad(`${side}: a ${def.title.toLowerCase()} relation needs ${want === "deg" ? "a mate that turns" : "a mate that slides"} here (${ctx.defs.filter((d) => d.solve?.values?.some((x) => x.unit === want)).map((d) => d.type).join(", ")}); "${m.name}" is a ${m.mateType} mate${values.length ? ` with ${values.map((x) => x.key).join(", ")}` : ""}`); return null; }
          return { mate: m.id, key: val.key };
        };
        const given = isObject(e.params) ? e.params : {};
        const known = def.schema.map((f) => f.key), odd = Object.keys(given).filter((k) => !known.includes(k));
        if (odd.length) { bad(`a ${def.type} relation has no parameter ${odd.map((k) => `"${k}"`).join(", ")}. Its parameters are: ${known.join(", ")}`); return; }
        for (const f of def.schema) { const x = given[f.key]; if (x === undefined) continue; if (f.kind === "number" && (!num(x) || x === 0)) { bad(`${f.key} must be a number other than 0`); return; } if (f.kind === "boolean" && typeof x !== "boolean") { bad(`${f.key} must be true or false`); return; } }
        if (have) {
          const patch: { a?: extras.RelationEnd; b?: extras.RelationEnd; params?: JsonObject; name?: string } = {};
          if (e.a !== undefined) { const a = end(e.a, "a"); if (!a) return; patch.a = a; }
          if (e.b !== undefined) { const b = end(e.b, "b"); if (!b) return; patch.b = b; }
          if (isObject(e.params)) patch.params = { ...(have.params || {}), ...given };
          if (typeof e.name === "string" && e.name.trim()) patch.name = e.name.trim();
          if (!Object.keys(patch).length) { bad("give a, b, params or name"); return; }
          take(extras.updateRelation(work, have.id, patch));
          toldRelation(settle(), have.id, patch.name || have.name);
          done.push(`changed relation "${have.name}"${patch.name ? ` (now "${patch.name}")` : ""}`);
          return;
        }
        const a = end(e.a, "a"); if (!a) return;
        // a screw may be one Cylindrical mate: its distance and its angle
        const b = e.b === undefined && def.sameMate ? end({ mate: a.mate }, "b") : end(e.b, "b"); if (!b) return;
        if (a.mate === b.mate && a.key === b.key) { bad("a relation ties two different values: give another mate for b"); return; }
        const made = extras.addRelation(work, { relationType: def.type, title: def.title, name: typeof e.name === "string" && e.name.trim() ? e.name.trim() : undefined, a, b, params: { ...def.defaults(), ...given } });
        take(made.changes); remember(made.item.id);
        toldRelation(settle(), made.item.id, made.item.name);
        done.push(`added ${def.title.toLowerCase()} relation "${made.item.name}": ${(work.items.get(a.mate) as MateItem).name} ${a.key} to ${(work.items.get(b.mate) as MateItem).name} ${b.key}, ${def.describe(made.item.params)}`);
        return;
      }
      case "group": {
        const list2 = several(e.instances, 2, "the ones that keep their places relative to one another and move as one"); if (!list2) return;
        const made = extras.addRigid(work, list2.map((i) => i.id), undefined, typeof e.name === "string" && e.name.trim() ? e.name.trim() : undefined);
        if (!made) { bad("a group needs two or more instances"); return; }
        take(made.changes); remember(made.item.id); settle();
        done.push(`grouped ${list2.map((i) => `"${i.name}"`).join(", ")} as "${made.item.name}": they move as one`);
        return;
      }
      case "pattern": {
        if (e.pattern !== undefined) {
          const p = other("pattern", e.pattern) as extras.PatternItem | null; if (!p) return;
          if (e.dissolve === true) { take(extras.dissolvePattern(work, p.id)); done.push(`dissolved pattern "${p.name}": its copies stay as plain instances`); return; }
          const patch: { count?: number; spacing?: number; angle?: number; name?: string } = {};
          if (e.count !== undefined) { if (!num(e.count) || e.count < 2 || e.count > extras.MAX_PATTERN) { bad(`count is how many there are with the seed, 2 to ${extras.MAX_PATTERN}`); return; } patch.count = Math.round(e.count); }
          if (e.spacing !== undefined) { if (!num(e.spacing) || p.patternType !== "linear") { bad("spacing is the distance between two copies of a linear pattern, in millimetres"); return; } patch.spacing = e.spacing; }
          if (e.angle !== undefined) { if (!num(e.angle) || p.patternType !== "circular") { bad("angle is the angle between two copies of a circular pattern, in degrees"); return; } patch.angle = e.angle; }
          if (typeof e.name === "string" && e.name.trim()) patch.name = e.name.trim();
          if (!Object.keys(patch).length) { bad("give count, spacing, angle or name, or dissolve: true"); return; }
          take(extras.updatePattern(work, p.id, patch)); settle();
          done.push(`changed pattern "${p.name}"${patch.name ? ` (now "${patch.name}")` : ""}: ${instancesOf(work).filter((i) => i.pattern === p.id).length} copies`);
          return;
        }
        const type = String(e.type || "").toLowerCase();
        if (type !== "linear" && type !== "circular") { bad("type is \"linear\" (count, step: [dx, dy, dz] from one copy to the next) or \"circular\" (count, angle?, axis?, about?)"); return; }
        const seeds = several(e.instances, 1, "the ones to repeat"); if (!seeds) return;
        if (!num(e.count) || e.count < 2 || e.count > extras.MAX_PATTERN) { bad(`count is how many there are with the seed, 2 to ${extras.MAX_PATTERN}`); return; }
        const count = Math.round(e.count), ids = seeds.map((i) => i.id);
        let made: ReturnType<typeof extras.addPattern>;
        const name = typeof e.name === "string" && e.name.trim() ? e.name.trim() : undefined;
        if (type === "linear") {
          if (!vec(e.step) || Math.hypot(e.step[0], e.step[1], e.step[2]) < 1e-9) { bad("step is the displacement from one copy to the next, in assembly space: [dx, dy, dz] in millimetres"); return; }
          made = extras.addPattern(work, { patternType: "linear", seeds: ids, count, spacing: Math.hypot(e.step[0], e.step[1], e.step[2]), frames: extras.patternFrames(work, ids, { direction: e.step }), name });
        } else {
          const axis = e.axis === undefined ? AXES.z : axisOf(e.axis);
          if (!axis) { bad("axis is \"x\", \"y\", \"z\" or [x, y, z]; z when omitted"); return; }
          if (e.about !== undefined && !vec(e.about)) { bad("about is a point of the axis, in assembly space: [x, y, z] in millimetres; the origin when omitted"); return; }
          if (e.angle !== undefined && !num(e.angle)) { bad("angle is the angle between two copies, in degrees; a full turn shared evenly when omitted"); return; }
          made = extras.addPattern(work, { patternType: "circular", seeds: ids, count, angle: num(e.angle) ? e.angle : 360 / count, frames: extras.patternFrames(work, ids, { origin: vec(e.about) ? e.about : [0, 0, 0], axis }), name });
        }
        if (!made.item.seeds.length) { bad("a copy of a pattern cannot be the seed of another: give the instances the pattern was made from"); return; }
        take(made.changes); remember(made.item.id); settle();
        done.push(`added ${type} pattern "${made.item.name}" of ${seeds.map((i) => `"${i.name}"`).join(", ")}: ${made.members.length} cop${made.members.length === 1 ? "y" : "ies"} that follow ${seeds.length === 1 ? "it" : "them"} (${made.members.map((i) => `"${i.name}"`).join(", ")})`);
        return;
      }
      case "replicate": {
        const i = instance(e.instance); if (!i) return;
        const meshOf = (host: InstanceItem, body: string): BodyMesh | null => { const ps = ctx.geo.pieces(host.source).pieces; return (ps.find((x) => x.id === body) || ps[0])?.mesh || null; };
        let choices = replicateChoices(work, i.id, meshOf);
        if (e.mate !== undefined) { const m = mate(e.mate); if (!m) return; choices = choices.filter((c) => c.mate.id === m.id); if (!choices.length) { bad(`"${m.name}" cannot be replicated: it must join "${i.name}" to a round edge or a hole of another part that has more holes of that size`); return; } }
        if (!choices.length) { bad(`nothing to replicate: "${i.name}" needs a mate on a round edge or a hole of a part that has more holes of that size`); return; }
        if (choices.length > 1) { bad(`"${i.name}" has ${choices.length} mates that could be replicated (${choices.map((c) => `"${c.mate.name}": ${c.refs.length} more on ${c.host.name}`).join("; ")}): say which with mate`); return; }
        const c = choices[0], geom = solverGeometry(ctx.geo);
        const made = planReplicate(work, i, c, (host, ref) => geom.frame(host, ref), poseOf(storedTransform(c.host)), ctx.defs.find((d) => d.type === c.mate.mateType)?.title || "Mate");
        take(made.changes); remember(made.items[0].id);
        let s: Solved | null = null;
        for (const m of made.mates) s = settle({ seed: m.id });
        if (s) for (const m of made.mates) told(s, m.id, m.name);
        done.push(`replicated "${i.name}" by "${c.mate.name}": ${made.items.length} cop${made.items.length === 1 ? "y" : "ies"} on ${c.host.name}, each with its mate (${made.items.map((x) => `"${x.name}"`).join(", ")})`);
        return;
      }
      case "position": {
        if (e.position !== undefined) {
          const p = other("position", e.position) as edits.PositionItem | null; if (!p) return;
          const to = new Map<string, readonly number[]>();
          for (const [id, t] of Object.entries(p.transforms)) if (isInstance(work.items.get(id)) && Array.isArray(t) && t.length === 12) to.set(id, t);
          take(edits.setTransforms(work, to)); settle({ free: true });
          done.push(`moved ${to.size} instance${to.size === 1 ? "" : "s"} to position "${p.name}"`);
          return;
        }
        if (typeof e.name !== "string" || !e.name.trim()) { bad("give name to keep where the parts stand now under that name, or position to move them to a kept one"); return; }
        if (positionsOf(work).some((x) => x.name.toLowerCase() === (e.name as string).trim().toLowerCase())) { bad(`there is a position "${e.name.trim()}" already: { op: "position", position: "${e.name.trim()}" } goes to it; delete it first to keep another under that name`); return; }
        const s = solveAssembly(work, ctx.defs, ctx.geo, { analyze: false });
        const moving = new Map<string, Transform>();
        for (const i of instances) if (!i.suppressed && !s.instances.get(i.id)?.grounded) moving.set(i.id, s.transforms.get(i.id) || storedTransform(i));
        if (!moving.size) { bad("nothing can move: every instance is fixed or held to a fixed one, so there is no position to keep"); return; }
        const made = edits.savePosition(work, moving, e.name.trim());
        take(made.changes); remember(made.item.id);
        done.push(`kept where ${moving.size} instance${moving.size === 1 ? " stands" : "s stand"} as position "${made.item.name}"`);
        return;
      }
      case "folder": {
        if (e.remove === true) {
          const out = several(e.instances, 1, "the ones to take out of their folder"); if (!out) return;
          take(extras.moveInstances(work, out.map((i) => i.id), null, null));
          done.push(`took ${out.map((i) => `"${i.name}"`).join(", ")} out of ${out.length === 1 ? "its folder" : "their folders"}`);
          return;
        }
        const label = typeof e.folder === "string" && e.folder ? key(e.folder) : typeof e.name === "string" ? e.name.trim() : "";
        if (!label) { bad("name is the folder: a new one is made, or the instances are put in the one that has that name"); return; }
        const into = e.instances !== undefined || e.instance !== undefined ? several(e.instances, 1, "the ones to put in the folder") : [];
        if (!into) return;
        const have = groupsOf(work).find((g) => g.id === label) || groupsOf(work).find((g) => g.name.toLowerCase() === label.toLowerCase());
        if (have) {
          if (!into.length) { bad(`there is a folder "${have.name}" already: give instances to put in it`); return; }
          take(extras.moveInstances(work, into.map((i) => i.id), null, have.id));
          done.push(`put ${into.map((i) => `"${i.name}"`).join(", ")} in folder "${have.name}"`);
          return;
        }
        if (into.length) { const made = edits.groupInstances(work, into.map((i) => i.id), label); take(made.changes); remember(made.group.id); }
        else { const made = extras.addFolder(work, label); take(made.changes); remember(made.group.id); }
        done.push(`made folder "${label}"` + (into.length ? ` with ${into.map((i) => `"${i.name}"`).join(", ")}` : ""));
        return;
      }
      case "replace": {
        const i = instance(e.instance); if (!i) return;
        const got = ctx.inserts.get(n);
        if (!got || got.problem || !got.offers.length) { bad(got && got.problem ? got.problem : "say what to put in its place: part (a part studio's path), assembly, board, standard or model, as for insert"); return; }
        if (got.offers.length > 1) { bad(`say which body takes its place with body: ${got.offers.map((o) => o.name).join(", ")}`); return; }
        const next = { ...i, source: { ...got.offers[0].source } } as InstanceItem & JsonObject;
        if (got.supplier) next.supplier = got.supplier; else delete next.supplier;
        const c = modifiedChange(i, next);
        if (!c) { bad(`"${i.name}" is that part already`); return; }
        take([c]);
        const s = settle();
        // a mate whose face or edge the new part does not have says so and must be picked again
        for (const m of matesOf(work)) if (m.a.instance === i.id || m.b.instance === i.id) told(s, m.id, m.name);
        done.push(`replaced "${i.name}" with ${got.offers[0].name}`);
        return;
      }
      case "explode": {
        const offsets = new Map<string, number[]>();
        if (isObject(e.offsets)) {
          for (const [k, v] of Object.entries(e.offsets)) { const i = instance(k, "offsets"); if (!i) return; if (!vec(v)) { bad(`offsets["${k}"] is how far the instance is pulled from its place: [dx, dy, dz] in millimetres`); return; } offsets.set(i.id, v); }
        } else {
          // an even spread from the middle of the assembly, as the editor's Exploded view starts
          const k = e.spread === undefined ? 0.6 : e.spread;
          if (!num(k) || k <= 0 || k > 3) { bad("give offsets ({ <instance>: [dx, dy, dz] }) or spread (0 to 3: how far the parts are pushed from the middle; 0.6 when omitted)"); return; }
          const geom = solverGeometry(ctx.geo), mids = new Map<string, Vec3>();
          for (const i of instances) { if (i.suppressed) continue; const c = geom.centre!(i); if (c) mids.set(i.id, applyPose(poseOf(storedTransform(i)), c)); }
          if (mids.size < 2) { bad("an exploded view needs two or more instances"); return; }
          const mid: Vec3 = [0, 0, 0]; for (const c of mids.values()) for (let j = 0; j < 3; j++) mid[j] += c[j] / mids.size;
          for (const [id, c] of mids) offsets.set(id, [(c[0] - mid[0]) * k, (c[1] - mid[1]) * k, (c[2] - mid[2]) * k]);
        }
        const made = extras.addExplode(work, offsets, typeof e.name === "string" && e.name.trim() ? e.name.trim() : undefined);
        take(made.changes); remember(made.item.id);
        done.push(`kept exploded view "${made.item.name}" (${Object.keys(made.item.offsets).length} instances pulled from their places)`);
        return;
      }
      // the tool host writes a fasten edit out as inserts and mates before planning (mcp/fasten.ts expandFasten)
      case "fasten": bad("fasten needs hole ({ instance, face | edge }) or at ([x, y, z]); it measures the assembly's geometry, so it is written out by cad_edit_assembly before the edits are planned"); return;
      default: bad(`unknown op "${e.op}" (${ASSEMBLY_OPS.join(", ")})`);
    }
  });
  if (problems.length) return empty();
  // `source.version` was stored and never honoured (every instance follows its source live): it is taken out
  // (a part pinned to a point of its part studio's history carries a sequence number there: that one is kept)
  const pinned = instancesOf(work).filter((i) => (i.source as JsonObject).version !== undefined && !pinOf(i.source));
  if (pinned.length && changes.length) { take(pinned.map((i) => ({ id: i.id, kind: "MODIFIED" as const, typeName: "instance", props: [{ path: ["source", "version"], del: true }] }))); notes.push(`${pinned.length} instance${pinned.length === 1 ? "" : "s"} carried a version that was never applied (instances follow their source live): it was removed.`); }
  return { changes, inverse, done, problems, after: work, notes, refs, ...(created.length ? { created } : {}), ...(studioChanges.size ? { studioChanges } : {}) };
}
