// more.ts — the edits of mcp/model.ts that came after its first set, kept apart so that file stays readable:
// flexible sub-assemblies (flexible, dissolve, subassembly), mate connectors (connector), mirror, snap, display
// states and named views (display, view), a part's properties (properties), and what was added to pattern
// (a second direction, a feature pattern), explode (steps), position (a table of mate values) and move (origin).
//
// `planMore` is called for every edit before the first set's switch and says whether it took the edit.  It is
// handed what that switch has (the lookups, `take`, `settle`), so nothing here imports model.ts at run time.
import { applyChanges, newItemDoc, type Item, type ItemChange, type ItemDoc, type Json, type JsonObject } from "../../../shared/itemdoc/itemdoc";
import { configInputsOf, parseChoice, planConfigure, type BodyMesh, type ConfigTarget, type GeomRef, type Vec3 } from "../../mechanical/api";
import { connectorOf } from "../connectors/infer";
import { studioConnectorFrame, studioRef } from "../connectors/studio";
import { multiply } from "../core/transform";
import * as edits from "../document/edits";
import { connectorsOf, numberedName, positionsOf, type ConnectorItem, type PositionItem } from "../document/edits";
import * as extras from "../document/extras";
import { addDisplay, addView, displaysOf, explodeSteps, positionValues, setExplodeSteps, setPositionValues, updateDisplay, viewsOf, type ExplodeStep } from "../document/display";
import { ASSEMBLY_ITEM_ID, ASSEMBLY_KIND, IDENTITY, instancesOf, isInstance, matesOf, pinOf, transformOf as storedTransform, type InstanceItem, type MateConnector, type MateItem, type Transform } from "../document/format";
import { dissolveSubassembly, isFlexible, moveToSubassembly, setFlexible } from "../model/flexible";
import { mirrorInstances, type MirrorPlane } from "../model/mirror";
import type { Geometry } from "../model/problem";
import { findSnap, snapMate, type SnapConnector } from "../model/snap";
import { moveToOrigin, triadOf } from "../model/triad";
import { setPartProperties } from "../services/partslist";
import { frameInWorld } from "../solver/frames";
import { poseOf } from "../solver/math";
import type { MateFrame } from "../solver/types";
import type { AssemblyGeometry, PlanContext, Solved, SolveOptions, SourcePieces } from "./model";

export const MORE_OPS = ["flexible", "dissolve", "subassembly", "connector", "mirror", "snap", "display", "view", "properties", "pin", "configure", "edit_in_context"];

/** A sub-assembly document a plan makes: the host creates it (or has, when `docId` is real) and writes `items` into it. */
export interface PlanCreated { edit: number; docId: string; name: string; items: Item[] }

const isObject = (v: unknown): v is JsonObject => typeof v === "object" && v !== null && !Array.isArray(v);
const num = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const vec = (v: unknown): v is Vec3 => Array.isArray(v) && v.length === 3 && v.every(num);
const text = (v: unknown): string | undefined => (typeof v === "string" && v.trim() ? v.trim() : undefined);
const r3 = (v: number): number => Math.round(v * 1e3) / 1e3 || 0;

export interface MoreEnv {
  e: JsonObject; n: number; work: ItemDoc; ctx: PlanContext;
  bad(m: string): void; take(cs: ItemChange[]): void; settle(o?: SolveOptions): Solved; done: string[]; notes: string[];
  instance(v: unknown, what?: string): InstanceItem | null;
  mate(v: unknown): MateItem | null;
  several(v: unknown, least: number, what: string): InstanceItem[] | null;
  other(kind: string, v: unknown): { id: string; name: string } | null;
  connector(v: unknown, side: string): { end: MateConnector; surface: string; explicit: boolean } | null;
  remember(id: string): void; key(v: unknown): string;
  created: PlanCreated[]; studioChanges: Map<string, ItemChange[]>;
  told(s: Solved, id: string, name: string): void;
  solve(o?: SolveOptions): Solved; store(s: Solved): void; geometry(): Geometry;
}

// ---------------------------------------------------------------- reading

/** The mates inside the flexible sub-assembly instances, as "<instance>/<mate>" (their ids are the solver's). */
export function innerMates(doc: ItemDoc, geo: AssemblyGeometry, prefix = "", label = "", trail: readonly string[] = []): MateItem[] {
  const out: MateItem[] = [];
  for (const i of instancesOf(doc)) {
    if (!isFlexible(i) || i.suppressed || trail.includes(i.source.docId)) continue;
    const sub = geo.assembly ? geo.assembly(i.source.docId) : null;
    if (!sub) continue;
    for (const m of matesOf(sub.doc)) out.push({ ...m, id: `${prefix}${i.id}/${m.id}`, name: `${label}${i.name}/${m.name}` });
    out.push(...innerMates(sub.doc, sub.geo, `${prefix}${i.id}/`, `${label}${i.name}/`, [...trail, i.source.docId]));
  }
  return out;
}
export const innerName = (doc: ItemDoc, geo: AssemblyGeometry, id: string): string => innerMates(doc, geo).find((m) => m.id === id)?.name || id;

/** What model.ts's assemblyJson says of the items this file adds. */
export function moreJson(doc: ItemDoc, compact?: boolean): JsonObject {
  const out: JsonObject = {}, nameOf = (id: string): string => { const x = doc.items.get(id); return x && typeof x.name === "string" ? x.name : id; };
  const conns = connectorsOf(doc).map((c) => ({ id: c.id, name: c.name, instance: nameOf(c.instance), ...(compact ? {} : { on: `${c.ref.kind} ${c.ref.name}` }), ...(c.flip ? { flip: true } : {}), ...(c.offset ? { offset: c.offset } : {}), ...(c.rotation ? { rotation: c.rotation } : {}) }));
  if (conns.length) out.connectors = conns;
  const displays = displaysOf(doc).map((d) => ({ id: d.id, name: d.name, hidden: d.hidden.map(nameOf), ...(d.transparent.length ? { transparent: d.transparent.map(nameOf) } : {}), ...(d.isolated && d.isolated.length ? { isolated: d.isolated.map(nameOf) } : {}) }));
  if (displays.length) out.display_states = displays;
  const views = viewsOf(doc).map((v) => ({ id: v.id, name: v.name, ...(compact ? {} : { camera: v.camera, ...(v.section ? { section: v.section } : {}) }), ...(v.display ? { display: nameOf(v.display) } : {}), ...(v.explode ? { exploded_view: nameOf(v.explode) } : {}) }));
  if (views.length) out.views = views;
  const tables = positionsOf(doc).filter((p) => positionValues(p).length).map((p) => ({ name: p.name, values: Object.fromEntries(positionValues(p).map((v) => [`${nameOf(v.mate)}.${v.key}`, r3(v.value)])) }));
  if (tables.length && !compact) out.position_values = tables;
  return out;
}

/** The geometry a plan reads through: the sub-assemblies the plan itself makes are answered from what it put in them. */
export function overlayGeo(base: AssemblyGeometry, created: readonly PlanCreated[]): AssemblyGeometry {
  const docs = new Map<string, ItemDoc>();
  const docOf = (docId: string): ItemDoc | null => {
    const c = created.find((x) => x.docId === docId);
    if (!c) return null;
    let d = docs.get(docId);
    if (!d) { d = newItemDoc(ASSEMBLY_KIND, [{ id: ASSEMBLY_ITEM_ID, type: "assembly", units: "mm" } as Item, ...c.items]); docs.set(docId, d); }
    return d;
  };
  const self: AssemblyGeometry = {
    pieces(source): SourcePieces {
      const d = source.kind === "assembly" ? docOf(source.docId) : null;
      if (!d) return base.pieces(source);
      const pieces: SourcePieces["pieces"] = [];
      for (const i of instancesOf(d)) {
        if (i.suppressed || i.hidden) continue;
        const place = storedTransform(i);
        for (const p of self.pieces(i.source).pieces) pieces.push({ id: `${i.id}/${p.id}`, name: i.name, mesh: p.mesh, local: p.local ? multiply(place, p.local) : place });
      }
      return { status: "ready", pieces };
    },
    assembly: (docId) => { const d = docOf(docId); return d ? { doc: d, geo: self } : base.assembly ? base.assembly(docId) : null; },
    studio: (docId) => (base.studio ? base.studio(docId) : null),
    patterns: (source) => (base.patterns ? base.patterns(source) : null),
  };
  return self;
}

// ---------------------------------------------------------------- the edits

const PLANES: { [k: string]: Vec3 } = { yz: [1, 0, 0], x: [1, 0, 0], xz: [0, 1, 0], zx: [0, 1, 0], y: [0, 1, 0], xy: [0, 0, 1], z: [0, 0, 1] };
const studioDocs = new WeakMap<object, Map<string, ItemDoc>>();

/** The connectors an instance offers a snap, in assembly space: its mate connectors first, then its faces. */
function snapConnectors(env: MoreEnv, i: InstanceItem): SnapConnector[] {
  const out: SnapConnector[] = [], src = env.ctx.geo.pieces(i.source), pose = poseOf(storedTransform(i));
  const world = (f: MateFrame, local: Transform | null): MateFrame => frameInWorld(pose, local ? frameInWorld(poseOf(local), f) : f);
  const meshOf = (body: string): BodyMesh | null => src.pieces.find((p) => p.id === body)?.mesh || null;
  for (const c of connectorsOf(env.work)) if (c.instance === i.id) { const f = env.geometry().frame(i, c.ref); if (f) out.push({ instance: i.id, ref: c.ref, connector: c.id, frame: frameInWorld(pose, f), authored: true }); }
  for (const c of src.connectors || []) { if (i.source.kind === "part" && c.owner !== i.source.body) continue; const f = studioConnectorFrame(c, meshOf); if (f) out.push({ instance: i.id, ref: studioRef(c), frame: frameInWorld(pose, f), authored: true }); }
  for (const p of src.pieces) for (const name of p.mesh.faces.names.slice(0, 400)) { const f = connectorOf(p.mesh, { kind: "face", name }); if (f && (f.surface === "plane" || f.surface === "cylinder")) out.push({ instance: i.id, ref: { kind: "face", body: p.id, name } as GeomRef, frame: world(f, p.local) }); }
  return out;
}

/** What a key of a configure edit's `set` drives in an assembly, or why it drives nothing. */
function configTarget(env: MoreEnv, key: string): ConfigTarget | string {
  const at = key.trim().lastIndexOf("."), what = 'a target is "<instance>.suppressed", "<instance>.configuration" or "<mate>.<number>" (offset, rotation, a limit)';
  if (at <= 0) return what;
  const name = env.key(key.trim().slice(0, at)), low = name.toLowerCase(), param = key.trim().slice(at + 1);
  const find = <T extends { id: string; name: string }>(all: readonly T[]): T | undefined => all.find((x) => x.id === name) || all.find((x) => x.name === name) || all.find((x) => x.name.toLowerCase() === low);
  const instances = instancesOf(env.work), mates = matesOf(env.work);
  if (param === "suppressed" || param === "configuration") {
    const i = find(instances);
    if (!i) return `there is no instance "${name}". The instances are: ${instances.map((x) => x.name).join(", ") || "(none)"}`;
    if (param === "suppressed") return { target: "suppress", instance: i.id };
    return i.source.kind === "part" || i.source.kind === "assembly" ? { target: "configuration", instance: i.id } : `"${i.name}" is not a part or a sub-assembly, so it has no configurations`;
  }
  const m = find(mates);
  if (!m) return find(instances) ? what : `there is no mate "${name}". The mates are: ${mates.map((x) => x.name).join(", ") || "(none)"}`;
  const numbers = (env.ctx.defs.find((d) => d.type === m.mateType)?.schema || []).filter((f) => f.kind === "number").map((f) => f.key);
  return numbers.includes(param) ? { target: "mate", mate: m.id, key: param } : `"${m.name}" has no number "${param}". It has: ${numbers.join(", ") || "(none)"}`;
}
/** A cell of an assembly's configuration table as it is stored: a configuration is given in words ("Size=Large"). */
function configCell(env: MoreEnv, target: ConfigTarget, value: Json): { value: Json } | string {
  if (target.target === "suppress") return typeof value === "boolean" ? { value } : "true (left out) or false";
  if (target.target === "mate") return num(value) ? { value } : "a number (millimetres or degrees)";
  if (target.target !== "configuration") return "an assembly cannot set that";
  const i = instancesOf(env.work).find((x) => x.id === target.instance)!, geo = env.ctx.geo;
  const src = i.source.kind === "part" ? geo.studio?.(i.source.docId) : geo.assembly?.(i.source.docId)?.doc;
  if (!src) return `the ${i.source.kind === "part" ? "part studio" : "assembly"} of "${i.name}" could not be read`;
  if (!configInputsOf(src).length) return `what "${i.name}" shows has no configurations`;
  const said = parseChoice(src, value);
  return said.errors.length ? said.errors.join(" ") : { value: said.choice as Json };
}

/** Take the edit if it is one of this file's (true), having said what is wrong with it when something is. */
export function planMore(env: MoreEnv): boolean {
  const { e, work, ctx, bad, take, settle, done, notes, instance, several, other, remember } = env;
  switch (e.op) {
    case "flexible": {
      const i = instance(e.instance); if (!i) return true;
      if (i.source.kind !== "assembly") { bad(`"${i.name}" is not a sub-assembly: only an instance of another assembly can be flexible`); return true; }
      const on = e.flexible !== false;
      if (on && !(ctx.geo.assembly && ctx.geo.assembly(i.source.docId))) { bad(`"${i.name}" cannot be made flexible: its assembly could not be read`); return true; }
      take(setFlexible(work, i.id, on)); settle();
      done.push(on ? `made "${i.name}" flexible: its own mates are solved with this assembly's, and where its parts stand is kept here` : `made "${i.name}" rigid again: its parts stand as its own assembly has them`);
      return true;
    }
    case "dissolve": {
      const i = instance(e.instance); if (!i) return true;
      const sub = i.source.kind === "assembly" && ctx.geo.assembly ? ctx.geo.assembly(i.source.docId) : null;
      if (!sub) { bad(i.source.kind === "assembly" ? `"${i.name}" cannot be dissolved: its assembly could not be read` : `"${i.name}" is not a sub-assembly`); return true; }
      const r = dissolveSubassembly(work, i.id, sub.doc);
      if (!r) { bad(`"${i.name}" cannot be dissolved`); return true; }
      take(r.changes); settle({ free: true });
      if (r.lost.length) notes.push(`${r.lost.map((x) => `"${x}"`).join(", ")} named geometry that is on no part inside "${i.name}" and ${r.lost.length === 1 ? "was" : "were"} removed: add ${r.lost.length === 1 ? "it" : "them"} again.`);
      done.push(`dissolved "${i.name}": ${r.items.map((x) => `"${x.name}"`).join(", ")} are instances of this assembly now, with the mates that were inside it`);
      return true;
    }
    case "subassembly": {
      const list = several(e.instances, 1, "the ones that go into the new sub-assembly"); if (!list) return true;
      const copies = list.filter((i) => extras.memberOf(i) && !list.some((s) => s.id === i.seed));
      if (copies.length) { bad(`${copies.map((i) => `"${i.name}"`).join(", ")} ${copies.length === 1 ? "is a copy" : "are copies"} of a pattern: move the seed with ${copies.length === 1 ? "it" : "them"}, or dissolve the pattern first`); return true; }
      const name = text(e.name) || "Sub-assembly";
      const plan = moveToSubassembly(work, list.map((i) => i.id), name);
      if (!plan) { bad("give the instances to move"); return true; }
      const docId = ctx.newDocs?.get(env.n) || `new-assembly-${env.n + 1}`;
      env.created.push({ edit: env.n, docId, name, items: plan.items });
      take(plan.changes(docId)); remember(plan.instance); settle();
      done.push(`moved ${list.map((i) => `"${i.name}"`).join(", ")} into a new sub-assembly "${name}"${plan.flexible ? " (flexible: what could move still can)" : ""}; the mates to the rest now name it`);
      return true;
    }
    case "connector": {
      const geom = (v: unknown, inst: InstanceItem, what: string): GeomRef | null | undefined => {
        if (v === undefined) return undefined;
        if (v === null || v === false) return null;
        if (!isObject(v)) { bad(`${what} is geometry of the same instance: { face | edge | vertex: <name or pick> }`); return undefined; }
        const c = env.connector({ ...v, instance: inst.id }, what);
        return c ? c.end.ref : undefined;
      };
      if (e.connector !== undefined) {
        const c = other("connector", e.connector) as ConnectorItem | null; if (!c) return true;
        const inst = work.items.get(c.instance); if (!isInstance(inst)) return true;
        const patch: Parameters<typeof edits.updateConnector>[2] = {};
        if (e.offset !== undefined) { if (!vec(e.offset)) { bad("offset is [x, y, z] in millimetres, along the connector's own axes"); return true; } patch.offset = e.offset; }
        if (e.rotation !== undefined) { if (!num(e.rotation)) { bad("rotation is degrees about the connector's main axis"); return true; } patch.rotation = e.rotation; }
        if (typeof e.flip === "boolean") patch.flip = e.flip;
        for (const k of ["between", "primary", "secondary"] as const) { if (e[k] === undefined) continue; const g = geom(e[k], inst, k); if (g === undefined) return true; patch[k] = g; }
        if (!Object.keys(patch).length) { bad("give offset, rotation, flip, between, primary or secondary"); return true; }
        take(edits.updateConnector(work, c.id, patch)); settle();
        done.push(`changed mate connector "${c.name}"`);
        return true;
      }
      const got = env.connector({ instance: e.instance, ...(e.face !== undefined ? { face: e.face } : {}), ...(e.edge !== undefined ? { edge: e.edge } : {}), ...(e.vertex !== undefined ? { vertex: e.vertex } : {}) }, "connector"); if (!got) return true;
      const inst = work.items.get(got.end.instance) as InstanceItem;
      if (e.offset !== undefined && !vec(e.offset)) { bad("offset is [x, y, z] in millimetres, along the connector's own axes"); return true; }
      if (e.rotation !== undefined && !num(e.rotation)) { bad("rotation is degrees about the connector's main axis"); return true; }
      const add: Parameters<typeof edits.addConnector>[1] = { instance: inst.id, ref: got.end.ref, name: text(e.name), flip: e.flip === true, offset: vec(e.offset) ? e.offset : undefined, rotation: num(e.rotation) ? e.rotation : undefined };
      for (const k of ["between", "primary", "secondary"] as const) { if (e[k] === undefined) continue; const g = geom(e[k], inst, k); if (!g) return true; add[k] = g; }
      const made = edits.addConnector(work, add);
      take(made.changes); remember(made.item.id);
      done.push(`added mate connector "${made.item.name}" on ${inst.name} (${got.surface.toLowerCase()}): mates name it with { instance, connector: "${made.item.name}" }`);
      return true;
    }
    case "mirror": {
      const list = several(e.instances, 1, "the ones to mirror"); if (!list) return true;
      let plane: MirrorPlane | null = null;
      if (typeof e.plane === "string" && PLANES[e.plane.toLowerCase()]) plane = { origin: vec(e.about) ? e.about : [0, 0, 0], normal: PLANES[e.plane.toLowerCase()] };
      else if (isObject(e.plane) && vec(e.plane.normal) && Math.hypot(...e.plane.normal) > 1e-9) plane = { origin: vec(e.plane.origin) ? e.plane.origin : [0, 0, 0], normal: e.plane.normal };
      if (!plane) { bad("plane is \"xy\", \"yz\" or \"xz\" (through the origin, or through about: [x, y, z]) or { origin: [x, y, z], normal: [x, y, z] }"); return true; }
      const made = mirrorInstances(work, list.map((i) => i.id), plane, (i) => { const ps = ctx.geo.pieces(i.source).pieces; return ps.length === 1 ? ps[0].mesh : null; });
      take(made.changes); if (made.items[0]) remember(made.items[0].id);
      const odd = made.inexact.map((id) => (work.items.get(id) as InstanceItem).name);
      if (odd.length) notes.push(`${odd.map((x) => `"${x}"`).join(", ")} ${odd.length === 1 ? "is" : "are"} not ${odd.length === 1 ? "its" : "their"} own mirror image (or ${odd.length === 1 ? "is a sub-assembly" : "are sub-assemblies"}): the cop${odd.length === 1 ? "y is" : "ies are"} placed on the other side but ${odd.length === 1 ? "is" : "are"} the same hand. Make a mirrored part (a Mirror feature in its part studio) and { op: "replace" } the copy with it.`);
      done.push(`mirrored ${list.map((i) => `"${i.name}"`).join(", ")}: ${made.items.map((i) => `"${i.name}"`).join(", ")}`);
      return true;
    }
    case "snap": {
      const i = instance(e.instance); if (!i) return true;
      const to = e.to !== undefined ? instance(e.to, "to") : null; if (e.to !== undefined && !to) return true;
      if (e.radius !== undefined && (!num(e.radius) || e.radius <= 0)) { bad("radius is how near two connectors must be, in millimetres (8 when omitted)"); return true; }
      const others = (to ? [to] : instancesOf(work).filter((x) => x.id !== i.id && !x.suppressed && !extras.memberOf(x))).flatMap((x) => snapConnectors(env, x));
      const hit = findSnap(snapConnectors(env, i), others, { radius: num(e.radius) ? e.radius : 8 });
      if (!hit) { bad(`no connector of "${i.name}" is within ${num(e.radius) ? e.radius : 8} mm of one of ${to ? `"${to.name}"` : "another instance"}: move it nearer, give a larger radius, or add the mate with { op: "mate" }`); return true; }
      const def = ctx.defs.find((d) => d.type === "fastened");
      const name = text(e.name) || numberedName(matesOf(work).map((m) => m.name), def ? def.title : "Fastened");
      const made = edits.addMate(work, snapMate(hit, name, "fastened", (def ? def.defaults() : { offset: 0 }) as { [k: string]: number | boolean }));
      take(made.changes); remember(made.item.id);
      env.told(settle({ seed: made.item.id }), made.item.id, name);
      done.push(`snapped "${i.name}" to "${(work.items.get(hit.a.instance) as InstanceItem).name}" with fastened mate "${name}" (their connectors were ${r3(hit.distance)} mm apart)`);
      return true;
    }
    case "display": {
      const list = (v: unknown, what: string): string[] | null => { if (v === undefined) return []; const got = several(v, 0, what); return got ? got.map((i) => i.id) : null; };
      const hidden = list(e.hidden, "the ones the display state hides"), transparent = list(e.transparent, "the ones it shows transparent"), isolated = list(e.isolated, "the only ones it shows");
      if (!hidden || !transparent || !isolated) return true;
      const view = { hidden, transparent, isolated };
      if (e.display !== undefined) { const d = other("display", e.display); if (!d) return true; take(updateDisplay(work, d.id, view)); done.push(`changed display state "${d.name}"`); return true; }
      if (!hidden.length && !transparent.length && !isolated.length) { bad("a display state says what it hides: give hidden, transparent or isolated (lists of instances) and a name"); return true; }
      const made = addDisplay(work, view, text(e.name));
      take(made.changes); remember(made.item.id);
      done.push(`kept display state "${made.item.name}": a person applies it to their own view, nothing is hidden for anyone else`);
      return true;
    }
    case "view": {
      const cam = e.camera as JsonObject;
      if (!isObject(cam) || !vec(cam.position) || !vec(cam.target)) { bad("camera is { position: [x, y, z], target: [x, y, z], up?: [x, y, z], ortho? }: where the eye is and what it looks at, in millimetres"); return true; }
      const sec = e.section as JsonObject | undefined;
      if (sec !== undefined && (!isObject(sec) || !vec(sec.origin) || !vec(sec.normal))) { bad("section is { origin: [x, y, z], normal: [x, y, z], flip? }: the cutting plane"); return true; }
      let display: string | undefined, explode: string | undefined;
      if (e.display !== undefined) { const d = other("display", e.display); if (!d) return true; display = d.id; }
      if (e.exploded_view !== undefined) { const x = other("exploded_view", e.exploded_view); if (!x) return true; explode = x.id; }
      const made = addView(work, { camera: cam as never, section: sec as never, display, explode, name: text(e.name) });
      if (!made) { bad("camera needs position and target"); return true; }
      take(made.changes); remember(made.item.id);
      done.push(`kept view "${made.item.name}"${sec ? " with its section" : ""}`);
      return true;
    }
    case "properties": {
      const i = instance(e.instance); if (!i) return true;
      if (i.source.kind !== "part") { bad(`"${i.name}" is not a part of a part studio: properties are kept on parts`); return true; }
      const docId = i.source.docId;
      let docs = studioDocs.get(env.studioChanges); if (!docs) { docs = new Map(); studioDocs.set(env.studioChanges, docs); }
      let studio = docs.get(docId);
      if (!studio) { const src = ctx.geo.studio ? ctx.geo.studio(docId) : null; if (!src) { bad(`the part studio of "${i.name}" could not be read`); return true; } studio = { ...src, head: { ...src.head }, items: new Map(src.items) }; docs.set(docId, studio); }
      const patch: { [k: string]: string | boolean } = {};
      for (const [k, to] of [["part_number", "partNumber"], ["description", "description"], ["vendor", "vendor"], ["revision", "revision"], ["state", "state"]] as const) { if (e[k] === undefined) continue; if (typeof e[k] !== "string") { bad(`${k} is text ("" takes it away)`); return true; } patch[to] = e[k] as string; }
      if (e.exclude !== undefined) { if (typeof e.exclude !== "boolean") { bad("exclude is true (leave the part out of bills of materials) or false"); return true; } patch.exclude = e.exclude; }
      if (!Object.keys(patch).length) { bad("give part_number, description, vendor, revision, state or exclude"); return true; }
      const cs = setPartProperties(studio, i.source.body, patch);
      applyChanges(studio, cs);
      env.studioChanges.set(docId, [...(env.studioChanges.get(docId) || []), ...cs]);
      done.push(`set ${Object.keys(patch).join(", ")} of the part "${i.name}" shows, in its part studio: every assembly that places it sees them`);
      return true;
    }
    case "configure": {
      const plan = planConfigure(work, e, { numbers: false, target: (k) => configTarget(env, k), cell: (t, v) => configCell(env, t, v) });
      if (!plan.ok) { bad(plan.error); return true; }
      take(plan.changes);
      // nothing moves: the assembly as it is stored is one of its configurations, and each other is solved when it is asked for
      done.push(plan.done);
      return true;
    }
    case "edit_in_context":
      // made by the host before planning (mcp/host.ts editInContextEdits): it writes the part studio
      bad("edit_in_context goes to the part studio and is made before the assembly's edits; this one was not");
      return true;
    case "pin": {
      // a part instance kept at a point of its part studio's history, or let follow it again
      const list = e.instances !== undefined ? several(e.instances, 1, "the ones to pin") : (() => { const i = instance(e.instance); return i ? [i] : null; })();
      if (!list) return true;
      const off = e.version === undefined || e.version === null || e.version === false || e.version === "latest";
      const seq = typeof e.version === "number" ? e.version : typeof e.version === "string" && /^\d+$/.test(e.version) ? Number(e.version) : 0;
      if (!off && !(Number.isSafeInteger(seq) && seq > 0)) { bad("version is a point of the part studio's history: its sequence number, or \"current\" for where the part studio is now; \"latest\" (or no version) lets the instance follow the part studio again"); return true; }
      const odd = list.find((i) => i.source.kind !== "part");
      if (odd) { bad(`"${odd.name}" is not a part of a part studio: only those can be pinned (a sub-assembly, a board or a model file always shows as it is now)`); return true; }
      // the copies a pattern made of a pinned seed are the same part: they go with it
      const ids = new Set(list.map((i) => i.id));
      const all = instancesOf(work).filter((i) => ids.has(i.id) || (typeof i.seed === "string" && ids.has(i.seed) && i.source.kind === "part"));
      if (!off) for (const i of list) {
        const got = ctx.geo.pieces({ ...i.source, version: String(seq) } as typeof i.source);
        if (got.status !== "ready") { bad(`"${i.name}" cannot be pinned to ${seq}: ${got.status === "error" && got.message ? got.message : "its part studio could not be built as it was then"}`); return true; }
      }
      const before = all.map((i) => pinOf(i.source));
      take(all.map((i) => ({ id: i.id, kind: "MODIFIED" as const, typeName: "instance", props: [off ? { path: ["source", "version"], del: true } : { path: ["source", "version"], value: String(seq) }] })));
      settle();
      const names = list.map((i) => `"${i.name}"`).join(", ");
      done.push(off ? (before.some((b) => b) ? `${names} ${list.length === 1 ? "follows its" : "follow their"} part studio again (updated to the latest)` : `${names} already followed ${list.length === 1 ? "its" : "their"} part studio: nothing to update`)
        : `pinned ${names} to point ${seq} of ${list.length === 1 ? "its" : "their"} part studio's history: later changes to the part do not reach ${list.length === 1 ? "it" : "them"} until { op: "pin", instance, version: "latest" }`);
      return true;
    }
    case "move": {
      if (e.origin !== true) return false;
      const i = instance(e.instance); if (!i) return true;
      const t = storedTransform(i), centre = env.geometry().centre?.(i) || undefined;
      const to = moveToOrigin(t, triadOf(t, e.align === true ? undefined : centre), e.align === true);
      take(edits.setTransforms(work, new Map([[i.id, to]])));
      const s = settle({ free: true }), now = s.transforms.get(i.id) || to;
      done.push(`moved "${i.name}" to the origin${e.align === true ? ", along the assembly's axes" : ""}: its origin is at [${[now[3], now[7], now[11]].map(r3).join(", ")}]`);
      return true;
    }
    case "pattern": {
      if (e.pattern !== undefined) {
        if (e.count2 === undefined && e.spacing2 === undefined) return false;
        const p = other("pattern", e.pattern) as extras.PatternItem | null; if (!p) return true;
        if (p.patternType !== "linear") { bad("count2 and spacing2 are the second direction of a linear pattern"); return true; }
        if ((e.count2 !== undefined && !num(e.count2)) || (e.spacing2 !== undefined && !num(e.spacing2))) { bad("count2 is how many rows (1 takes the second direction away), spacing2 the distance between them in millimetres"); return true; }
        if (!vec(Object.values(p.frames)[0]?.d2) && !vec(e.step2)) { bad("this pattern has no second direction yet: give step2: [dx, dy, dz], the displacement from one row to the next"); return true; }
        const patch: Parameters<typeof extras.updatePattern>[2] = { ...(num(e.count2) ? { count2: Math.round(e.count2) } : {}), ...(num(e.spacing2) ? { spacing2: e.spacing2 } : {}), ...(num(e.count) ? { count: Math.round(e.count) } : {}), ...(num(e.spacing) ? { spacing: e.spacing } : {}) };
        if (vec(e.step2)) { const f2 = extras.patternFrames(work, p.seeds, { direction: e.step2 }); patch.frames = Object.fromEntries(Object.entries(p.frames).map(([k, f]) => [k, { ...f, d2: f2[k]?.d }])); if (patch.spacing2 === undefined) patch.spacing2 = Math.hypot(...e.step2); }
        take(extras.updatePattern(work, p.id, patch)); settle();
        done.push(`changed pattern "${p.name}": ${instancesOf(work).filter((x) => x.pattern === p.id).length} copies`);
        return true;
      }
      const type = String(e.type || "").toLowerCase();
      if (type !== "feature" && !(type === "linear" && (e.step2 !== undefined || e.count2 !== undefined))) return false;
      const seeds = several(e.instances, 1, "the ones to repeat"); if (!seeds) return true;
      const ids = seeds.map((i) => i.id), name = text(e.name);
      let made: ReturnType<typeof extras.addPattern>;
      if (type === "linear") {
        if (!vec(e.step) || !vec(e.step2) || Math.hypot(...e.step) < 1e-9 || Math.hypot(...e.step2) < 1e-9) { bad("a linear pattern in two directions needs step and step2: the displacements from one copy to the next and from one row to the next, [dx, dy, dz] in millimetres"); return true; }
        if (!num(e.count) || e.count < 1 || !num(e.count2) || e.count2 < 2 || e.count * e.count2 > extras.MAX_PATTERN) { bad(`count is how many there are in a row (with the seed) and count2 how many rows (2 or more); together at most ${extras.MAX_PATTERN}`); return true; }
        const f1 = extras.patternFrames(work, ids, { direction: e.step }), f2 = extras.patternFrames(work, ids, { direction: e.step2 });
        made = extras.addPattern(work, { patternType: "linear", seeds: ids, count: Math.round(e.count), spacing: Math.hypot(...e.step), count2: Math.round(e.count2), spacing2: Math.hypot(...e.step2), frames: Object.fromEntries(ids.map((k) => [k, { ...f1[k], d2: f2[k]?.d }])), name });
        // addPattern keeps at least two in a row: one column of rows is count 1
        if (Math.round(e.count) === 1) { take(made.changes); take(extras.updatePattern(work, made.item.id, { count: 1 })); made = { ...made, changes: [], members: instancesOf(work).filter((x) => x.pattern === made.item.id) }; }
      } else {
        const host = instance(e.host, "host"); if (!host) return true;
        // the feature pattern as numbers, in the host part's own space: its places, or what its dialog says
        let places: number[][] | null = Array.isArray(e.places) && e.places.every((t) => Array.isArray(t) && t.length === 12 && t.every(num)) ? (e.places as number[][]) : null;
        const f = (isObject(e.feature) ? e.feature : undefined) as JsonObject | undefined;
        // the pattern feature itself, by its name or id in the host's part studio: the copies follow it from then on
        const named = text(e.feature) || (isObject(f) && f.type === undefined ? text(f.id) : "");
        let follows = "";
        if (!places && named) {
          const sdoc = host.source.kind === "part" && ctx.geo.studio ? ctx.geo.studio(host.source.docId) : null;
          const all = sdoc ? Array.from(sdoc.items.values()).filter((x) => x.type === "feature") : [];
          const hit = all.find((x) => x.id === named) || all.find((x) => x.name === named);
          const got = ctx.geo.patterns ? ctx.geo.patterns(host.source) : null;
          if (!hit) { bad(`"${host.name}"'s part studio has no feature "${named}": give a pattern feature's name or id (cad_get_features)`); return true; }
          if (!got || !got[hit.id] || !got[hit.id].length) { bad(`"${String(hit.name)}" of "${host.name}"'s part studio makes no copies to follow: it has to be a linear, circular or curve pattern that built`); return true; }
          places = got[hit.id].slice(0, extras.MAX_PATTERN); follows = hit.id;
        }
        if (!places && isObject(f)) {
          if (f.type === "linear" && vec(f.direction) && num(f.spacing) && num(f.count)) places = extras.featurePatternPlaces({ type: "linear", direction: f.direction, spacing: f.spacing, count: f.count, ...(vec(f.direction2) && num(f.spacing2) && num(f.count2) ? { direction2: f.direction2, spacing2: f.spacing2, count2: f.count2 } : {}) });
          else if (f.type === "circular" && vec(f.axis) && num(f.count)) places = extras.featurePatternPlaces({ type: "circular", origin: vec(f.origin) ? f.origin : [0, 0, 0], axis: f.axis, angle: num(f.angle) ? f.angle : 360 / f.count, count: f.count });
        }
        if (!places || !places.length) { bad("a feature pattern follows a pattern feature of the host's part: give host (the instance that has the holes) and feature: \"<the pattern feature's name or id>\" (the copies then follow it), or its numbers, feature: { type: \"linear\", direction, spacing, count, direction2?, spacing2?, count2? } or { type: \"circular\", axis, origin?, angle?, count } with the numbers of that feature (cad_get_features), in the part's own space; or places: [[12 numbers], …]"); return true; }
        made = extras.addPattern(work, { patternType: "feature", seeds: ids, count: places.length + 1, frames: extras.featurePatternFrames(work, ids, host.id, places), host: host.id, ...(follows ? { feature: follows } : {}), name });
      }
      if (!made.item.seeds.length) { bad("a copy of a pattern cannot be the seed of another: give the instances the pattern was made from"); return true; }
      take(made.changes); remember(made.item.id); settle();
      done.push(`added ${type} pattern "${made.item.name}" of ${seeds.map((i) => `"${i.name}"`).join(", ")}: ${made.members.length} cop${made.members.length === 1 ? "y" : "ies"} that follow ${seeds.length === 1 ? "it" : "them"}`);
      return true;
    }
    case "explode": {
      if (!Array.isArray(e.steps)) return false;
      const steps: ExplodeStep[] = [];
      for (const [k, raw] of (e.steps as unknown[]).entries()) {
        const s = raw as JsonObject, where = `steps[${k}]`;
        if (!isObject(s)) { bad(`${where} is { instances, move?: [dx, dy, dz], turn?: { axis, angle, about? }, name? }`); return true; }
        const who = several(s.instances, 1, `the ones ${where} moves`); if (!who) return true;
        const step: ExplodeStep = { instances: who.map((i) => i.id) };
        if (text(s.name)) step.name = text(s.name);
        if (s.move !== undefined) { if (!vec(s.move)) { bad(`${where}.move is [dx, dy, dz] in millimetres`); return true; } step.move = s.move; }
        if (s.turn !== undefined) { const t = s.turn as JsonObject; const axis = isObject(t) ? (typeof t.axis === "string" ? PLANES[t.axis.toLowerCase()] : vec(t.axis) ? t.axis : null) : null; if (!axis || !num(t.angle)) { bad(`${where}.turn is { axis: "x" | "y" | "z" | [x, y, z], angle: degrees, about?: [x, y, z] }`); return true; } step.turn = { axis, angle: t.angle, about: vec(t.about) ? t.about : [0, 0, 0] }; }
        if (!step.move && !step.turn) { bad(`${where} needs move or turn`); return true; }
        steps.push(step);
      }
      if (!steps.length) { bad("steps is a list of one or more steps, in the order the parts come apart"); return true; }
      let id: string, name: string;
      if (e.exploded_view !== undefined) { const x = other("exploded_view", e.exploded_view); if (!x) return true; id = x.id; name = x.name; }
      else { const made = extras.addExplode(work, new Map(), text(e.name)); take(made.changes); remember(made.item.id); id = made.item.id; name = made.item.name; }
      take(setExplodeSteps(work, id, steps, typeof e.lines === "boolean" ? e.lines : true));
      done.push(`kept exploded view "${name}" in ${steps.length} step${steps.length === 1 ? "" : "s"}${e.lines === false ? "" : ", with explode lines"}`);
      return true;
    }
    case "position": {
      if (e.position !== undefined) {
        const p = other("position", e.position) as PositionItem | null; if (!p) return true;
        if (e.values !== undefined) {
          // the table: { "<mate>": number | { key: number | null } }
          if (!isObject(e.values)) { bad("values is the position's table: { <mate>: <number> } or { <mate>: { angle: 30 } } (null takes a value out)"); return true; }
          const patch: { [mate: string]: { [key: string]: number | null } } = {};
          for (const [k, v] of Object.entries(e.values)) {
            const m = env.mate(k); if (!m) return true;
            const keys = ctx.defs.find((d) => d.type === m.mateType)?.solve?.values || [];
            if (!keys.length) { bad(`"${m.name}" has no value to keep`); return true; }
            if (num(v) || v === null) patch[m.id] = { [keys[0].key]: v as number | null };
            else if (isObject(v) && Object.entries(v).every(([kk, x]) => keys.some((y) => y.key === kk) && (num(x) || x === null))) patch[m.id] = v as { [key: string]: number | null };
            else { bad(`values["${k}"] is a number, or { ${keys.map((y) => y.key).join(" | ")}: number }`); return true; }
          }
          take(setPositionValues(work, p.id, patch));
          done.push(`changed the mate values of position "${p.name}"`);
          return true;
        }
        const table = positionValues(p).filter((v) => matesOf(work).some((m) => m.id === v.mate && !m.suppressed));
        const to = new Map<string, readonly number[]>();
        for (const [id, t] of Object.entries(p.transforms)) if (isInstance(work.items.get(id)) && Array.isArray(t) && t.length === 12) to.set(id, t);
        take(edits.setTransforms(work, to));
        if (table.length) {
          // reached by its mate values: still right after a part changed
          const s = env.solve({ free: true, analyze: false, drives: table });
          const off = table.filter((v) => { const got = s.values.get(v.mate)?.[v.key]; return got === undefined || Math.abs(((got - v.value + 540) % 360) - 180) > 1e-3 && Math.abs(got - v.value) > 1e-3; });
          if (s.ok && !off.length) { env.store(s); done.push(`moved to position "${p.name}" by its ${table.length} mate value${table.length === 1 ? "" : "s"}`); return true; }
          notes.push(`Position "${p.name}": ${off.length || "some"} of its mate values cannot be reached as the assembly is now; the parts were put where they stood when it was kept.`);
        }
        settle({ free: true });
        done.push(`moved ${to.size} instance${to.size === 1 ? "" : "s"} to position "${p.name}"`);
        return true;
      }
      const name = text(e.name);
      if (!name) return false;
      if (positionsOf(work).some((x) => x.name.toLowerCase() === name.toLowerCase())) return false;
      const s = env.solve({ analyze: false });
      const moving = new Map<string, Transform>();
      for (const i of instancesOf(work)) if (!i.suppressed && !s.instances.get(i.id)?.grounded) moving.set(i.id, s.transforms.get(i.id) || storedTransform(i));
      if (!moving.size) return false;
      const values = new Map(Array.from(s.values).filter(([id]) => !id.includes("/") && s.mates.get(id)?.state === "ok"));
      const made = edits.savePosition(work, moving, name, values);
      take(made.changes); remember(made.item.id);
      done.push(`kept where ${moving.size} instance${moving.size === 1 ? " stands" : "s stand"} as position "${made.item.name}"${values.size ? `, with the values of ${values.size} mate${values.size === 1 ? "" : "s"}` : ""}`);
      return true;
    }
    default: return false;
  }
}
void IDENTITY;
