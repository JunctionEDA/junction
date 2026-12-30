// mcp/host.ts — the assembly domain's tools for an AI assistant (the assembly cad_ tools of the MCP endpoint), as
// the table the headless tool host takes (web/platform/mcp/host.ts).  The catalog entries are mcp/tools.json.
//
// An assembly is opened as its editor opens it (an ItemDocSession, acting as the person), and the part studios
// its instances come from are built by the mechanical domain's headless studio (mechanical/mcp/api.ts), in the
// same process and kernel.  Edits are planned and solved by mcp/model.ts with the editor's own solver and
// committed through the session, so everyone in the assembly sees the parts move.  Looking, measuring, checking
// and exporting are the mechanical tools': this file gives them the assembly as a scene (its instances where
// the mates put them), so cad_render_view, cad_describe, cad_check, cad_measure, cad_find_geometry and
// cad_export work on a .jasm as they do on a .jpart.
//
// A board instance is built from the board as it is now, into the solids the editor picks and mates on (its laminate
// and its parts' envelopes: assembly/sources/board.ts), and a part of it can be moved (cad_move_board_part).
//
// What this host does not build: model-file instances (they need a file source of their own).  They are kept,
// listed, and left out of pictures and checks with a note.
/* eslint-disable @typescript-eslint/no-explicit-any */
import { McpToolError, type McpDocEntry, type McpDomainTools, type McpProject, type McpReply, type McpRequest } from "../../../platform/mcp/host";
import { newId, newItemDoc, serializeItemDoc, type Item, type ItemChange, type ItemDoc } from "../../../shared/itemdoc/itemdoc";
import { choiceKey, choiceLabel, configurationsJson, densities, featuresOf, hasConfigurations, materialOf, minimalChoice, namedBodies, parseChoice, partNamesOf, type BodyMesh, type ConfigChoice, type ConfigColumn } from "../../mechanical/api";
import {
  OpenDoc, addReference, addSceneKind, api, applyRecorded, boardOf, createDocument, deadlineOf, fieldDoc, findDocument, freePath, kernel, looksOf, needProject, needWrite, pickFields, placedBox, standingMesh, studioOf, undoRecorded,
  mechanicalOf, type Mechanical, type Scene, type ScenePart,
} from "../../mechanical/mcp/api";
import { multiply } from "../core/transform";
import { contextItems } from "../document/context";
import { FEATURES } from "../../mechanical/kernel/index";
import { ASSEMBLY_CONTEXT_FEATURE, inContextEdits } from "../../mechanical/api";
import { ASSEMBLY_KIND, buildKey, configurationKey, configurationOf, configuredDocument, instancesOf, matesOf, newAssemblyText, pinOf, transformOf as storedTransform, type InstanceItem, type InstanceSource, type Transform } from "../document/format";
import { MATES } from "../generated/mates";
import { bomCsv, bomRowJson, combinedBom, partCount } from "../services/bom";
import { LIBRARY_FOLDER, existingStudio, fileStem, supplierOf, type ModelHit, type ModelSearch } from "../suppliers/model";
import { assemblyJson, assemblyPath, brokenBy, mateTypesText, planAssemblyEdits, solveAssembly, type AssemblyGeometry, type Piece, type ResolvedInsert, type SourcePieces } from "./model";
import { overlayGeo } from "./more";
import { placeAtOrigin } from "../sources/board";
import { pushThumbnail } from "../thumbnail-host";
import type { ThumbnailPart } from "../../mechanical/thumbnail";
import { expandFasten, fastenPage, isFasten, type FastenStanding } from "./fasten";
import { studioConnectorsOf, type StudioConnector } from "../connectors/studio";
import { flexibleLocal, isFlexible } from "../model/flexible";
import { massProperties } from "../services/inertia";
import { balloons, flattenedBom, partPropertiesOf } from "../services/partslist";
import type { BomPartProps } from "../services/bom";

const W = globalThis as any;
const DOC_TYPE = "assembly";
const NO_ASSEMBLY = "(none; cad_create_assembly makes one)";
const baseName = (p: string) => p.split("/").pop() || p;
const stemOf = (p: string) => baseName(p).replace(/\.[^.]+$/, "");

export class OpenAssembly extends OpenDoc {
  constructor(entry: McpDocEntry, req: McpRequest) { super(entry, req, ASSEMBLY_KIND); }
}
const open = new Map<string, OpenAssembly>();

export function assemblyOf(req: McpRequest, entry: McpDocEntry): OpenAssembly {
  let a = open.get(entry.docId);
  if (!a) { a = new OpenAssembly(entry, req); open.set(entry.docId, a); }
  a.conn = { base: req.base, token: req.token, agent: req.agent }; a.lastUsed = Date.now();
  return a;
}
function findAssembly(p: McpProject, name: unknown): McpDocEntry { return findDocument(p, name, [DOC_TYPE], "assembly", NO_ASSEMBLY); }

/**
 * The assembly as a call reads it: in the configuration of the ASSEMBLY the call names (`configuration`, as text:
 * "Variant=Pro"), or its default one.  `doc` is a view (document/format.ts configuredDocument): the stored
 * document is not changed.  `label` is the configuration in words when it is not the default one.
 */
function configured(raw: ItemDoc, spec: unknown, path: string): { doc: ItemDoc; label?: string } {
  if (!hasConfigurations(raw)) {
    if (spec !== undefined && spec !== null && spec !== "") throw new McpToolError(`${path} has no configurations, so there is none to name.`);
    return { doc: raw };
  }
  const c = parseChoice(raw, spec === "" ? undefined : spec);
  if (c.errors.length) throw new McpToolError(`${path}: ${c.errors.join(" ")}`);
  return { doc: configuredDocument(raw, c.choice), ...(choiceKey(raw, c.choice) ? { label: choiceLabel(raw, c.choice) } : {}) };
}
/** An assembly's configuration inputs as an assistant reads them: what each drives, by the names of the instances and mates. */
function configurationsOf(doc: ItemDoc): unknown[] {
  const name = (id: unknown): string => { const x = typeof id === "string" ? doc.items.get(id) : undefined; return x && typeof x.name === "string" ? x.name : "?"; };
  return configurationsJson(doc, (c: ConfigColumn) => { const t = c as any; return t.target === "suppress" ? `${name(t.instance)}.suppressed` : t.target === "configuration" ? `${name(t.instance)}.configuration` : t.target === "mate" ? `${name(t.mate)}.${t.key}` : JSON.stringify(c); });
}

// ---------------------------------------------------------------- the geometry of the instances

/** What a piece is beyond its mesh: the kernel's shape with its named faces, and what it is made of. */
interface PieceExtra { shape: any; topo?: ScenePart["topo"]; color?: number; density: number | null; material?: string; mech?: Mechanical | null }
/** the green of a circuit board, and a paler one for the boxes round its parts, in a picture made here */
const BOARD_COLOR = 0x2f7d4f, BOARD_PARTS_COLOR = 0x8fb89d;
interface Gathered {
  geo: AssemblyGeometry;
  extras: Map<string, PieceExtra>;   // by `${kind}:${docId}:${piece id}`
  problems: string[];
  /** what a part studio's bodies are called and made of, for the bill of materials */
  parts: { [docId: string]: { [bodyId: string]: { name: string; material?: string; props?: BomPartProps } } };
  /** the documents that were read: sub-assemblies (with the geometry of their instances) and part studios */
  subs: Map<string, { doc: ItemDoc; geo: AssemblyGeometry }>;
  studios: Map<string, ItemDoc>;
  /** the instances each sub-assembly places (the nested ones too), for the bill of materials */
  assemblies: { [docId: string]: InstanceItem[] };
}
const hex = (c: unknown): number | undefined => (typeof c === "string" && /^#[0-9a-f]{6}$/i.test(c) ? parseInt(c.slice(1), 16) : undefined);

/** Build every source the instances (and the sources about to be inserted) name. */
async function gather(req: McpRequest, p: McpProject, doc: ItemDoc, more: readonly InstanceSource[] = [], ancestry: readonly string[] = []): Promise<Gathered> {
  const all = new Map<string, { status: "ready" | "error"; message?: string; pieces: Piece[]; connectors?: StudioConnector[] }>();
  const subs: Gathered["subs"] = new Map(), studios: Gathered["studios"] = new Map(), patterns = new Map<string, { [feature: string]: number[][] }>();
  const extras = new Map<string, PieceExtra>(), problems: string[] = [], parts: Gathered["parts"] = {}, assemblies: Gathered["assemblies"] = {};
  const sources = [...instancesOf(doc).filter((i) => !i.suppressed).map((i) => i.source as InstanceSource), ...more];
  for (const s of sources) {
    // each configuration of a part studio that an instance uses is a source of its own
    const key = `${s.kind}:${s.docId}${buildKey(s)}`;
    if (all.has(key)) continue;
    const entry = p.docs.find((d) => d.docId === s.docId);
    const fail = (message: string) => { all.set(key, { status: "error", message, pieces: [] }); problems.push(message); };
    if (!entry) { fail(`A document an instance comes from is no longer in the project (${s.docId}).`); continue; }
    if (s.kind === "part") {
      try {
        // a pinned instance is built from the part studio as it was at that point of its history
        const studio = studioOf(req, entry), pin = pinOf(s), sdoc = pin ? (await studio.docAt(pin)).doc : await studio.doc();
        const built = await studio.regen(sdoc, { configuration: configurationOf(s) || undefined, ...(pin ? { at: pin } : {}) });
        const dens = densities(sdoc), names = partNamesOf(sdoc), looks = looksOf(sdoc), pieces: Piece[] = [];
        parts[s.docId] = {};
        if (!pin || !studios.has(s.docId)) studios.set(s.docId, pin ? await studio.doc() : sdoc);   // properties are read from, and written to, the live one
        const props = partPropertiesOf(sdoc);
        for (const b of namedBodies(sdoc, built.result.bodies)) {
          if (!b.mesh) continue;
          const body = built.engine.state.bodies.find((x) => x.id === b.id);
          const mat = materialOf(sdoc, b.id);
          pieces.push({ id: b.id, name: names[b.id] || b.name, mesh: b.mesh, local: null });
          extras.set(`${key}:${b.id}`, { shape: body ? body.shape : null, topo: body?.topo, color: hex(looks[b.id]?.color), density: dens[b.id] ?? null, material: mat?.name, mech: mat ? mechanicalOf(sdoc, b.id) : null });
          parts[s.docId][b.id] = { name: names[b.id] || b.name, ...(mat ? { material: mat.name } : {}), ...(props[b.id] ? { props: props[b.id] } : {}) };
        }
        const failed = built.result.features.filter((f) => f.status === "error").length;
        if (failed) problems.push(`${entry.path}: ${failed} feature${failed === 1 ? "" : "s"} failed to build (cad_get_features says which).`);
        all.set(key, { status: "ready", pieces, connectors: studioConnectorsOf(sdoc) });
        const places = built.engine.state.extras?.["pattern-places"];
        if (places && typeof places === "object") patterns.set(key, places as { [feature: string]: number[][] });
      } catch (e) { fail(`${entry.path} could not be built: ${e instanceof Error ? e.message : String(e)}`); }
    } else if (s.kind === "assembly") {
      if (ancestry.includes(s.docId)) { fail(`${entry.path} contains itself.`); continue; }
      try {
        // in the configuration of the sub-assembly this instance uses (none: its default one)
        const sub = assemblyOf(req, entry), subDoc = configuredDocument(await sub.doc(), configurationOf(s) || {});
        const inner = await gather(req, p, subDoc, [], [...ancestry, s.docId]);
        const pieces: Piece[] = [];
        for (const i of instancesOf(subDoc)) {
          if (i.suppressed || i.hidden) continue;
          const place = storedTransform(i), src = inner.geo.pieces(i.source);
          for (const piece of src.pieces) {
            const id = `${i.id}/${piece.id}`;
            pieces.push({ id, name: i.name, mesh: piece.mesh, local: piece.local ? multiply(place, piece.local) : place });
            const x = inner.extras.get(`${i.source.kind}:${i.source.docId}${buildKey(i.source)}:${piece.id}`);
            if (x) extras.set(`${key}:${id}`, x);
          }
        }
        problems.push(...inner.problems);
        subs.set(s.docId, { doc: subDoc, geo: inner.geo });
        for (const [id, x] of inner.subs) if (!subs.has(id)) subs.set(id, x);
        for (const [id, x] of inner.studios) if (!studios.has(id)) studios.set(id, x);
        assemblies[s.docId + configurationKey(s)] = instancesOf(subDoc);
        for (const [id, list] of Object.entries(inner.assemblies)) if (!assemblies[id]) assemblies[id] = list;
        for (const [id, bodies] of Object.entries(inner.parts)) if (!parts[id]) parts[id] = bodies;
        all.set(key, { status: "ready", pieces });
      } catch (e) { fail(`${entry.path} could not be opened: ${e instanceof Error ? e.message : String(e)}`); }
    } else if (s.kind === "board") {
      try {
        const built = await boardOf(req, entry).build(deadlineOf(req)), pieces: Piece[] = [];
        for (const b of built.result.bodies) {
          if (!b.mesh) continue;
          const body = built.engine.state.bodies.find((x) => x.id === b.id), parts = b.id.endsWith(":parts");
          pieces.push({ id: b.id, name: parts ? "parts" : "board", mesh: b.mesh, local: null });
          extras.set(`${key}:${b.id}`, { shape: body ? body.shape : null, topo: body?.topo, color: parts ? BOARD_PARTS_COLOR : BOARD_COLOR, density: null });
        }
        all.set(key, { status: "ready", pieces });
      } catch (e) { fail(e instanceof Error ? e.message : `${entry.path} could not be built.`); }
    } else fail(`${entry.path} is a model file: the tool host does not build those, so it is left out of pictures, checks and exports here (it is still in the assembly).`);
  }
  const geo: AssemblyGeometry = {
    pieces(source): SourcePieces {
      const got = all.get(`${source.kind}:${source.docId}${buildKey(source)}`);
      if (!got) return { status: "error", message: "Its source was not built.", pieces: [] };
      if (got.status !== "ready" || source.kind !== "part") return got;
      const mine = got.pieces.filter((x) => x.id === source.body);
      return mine.length ? { status: "ready", pieces: mine, connectors: got.connectors } : { status: "error", message: "The body it showed no longer exists in its part studio.", pieces: [] };
    },
  };
  geo.assembly = (docId) => subs.get(docId) || null;
  geo.studio = (docId) => studios.get(docId) || null;
  geo.patterns = (source) => (all.get(`${source.kind}:${source.docId}${buildKey(source)}`)?.status === "ready" ? patterns.get(`${source.kind}:${source.docId}${buildKey(source)}`) || {} : null);
  return { geo, extras, problems: Array.from(new Set(problems)), parts, assemblies, subs, studios };
}

const standingOf = (mesh: BodyMesh, t: Transform): BodyMesh => standingMesh({ mesh, transform: t });

// ---------------------------------------------------------------- the assembly as a scene

function partsOf(doc: ItemDoc, g: Gathered, transforms: ReadonlyMap<string, Transform>, skipHidden: boolean): { parts: ScenePart[]; owners: InstanceItem[] } {
  const parts: ScenePart[] = [], owners: InstanceItem[] = [];
  for (const i of instancesOf(doc)) {
    if (i.suppressed || (skipHidden && i.hidden)) continue;
    const src = g.geo.pieces(i.source), place = transforms.get(i.id) || storedTransform(i);
    // a flexible sub-assembly's parts stand where this assembly keeps them (or where this solve just put them)
    const flex = isFlexible(i) ? ({ ...i, inner: { ...((i.inner as object) || {}), ...innerOf(i, place, transforms) } } as InstanceItem) : null;
    for (const piece0 of src.pieces) {
      const piece = flex ? { ...piece0, local: flexibleLocal(flex, piece0.id, piece0.local, (id) => g.subs.get(id)?.doc || null) } : piece0;
      const x = g.extras.get(`${i.source.kind}:${i.source.docId}${buildKey(i.source)}:${piece.id}`);
      parts.push({
        id: i.id, name: src.pieces.length > 1 ? `${i.name} / ${piece.name}` : i.name, body: piece.id, mesh: piece.mesh, shape: x ? x.shape : null, topo: x?.topo,
        transform: piece.local ? multiply(place, piece.local) : place, owner: i.id, color: x?.color, density: x ? x.density : null, material: x?.material, mech: x?.mech, createdBy: i.name,
      });
      owners.push(i);
    }
  }
  return { parts, owners };
}

/**
 * The assembly's picture for the project's file list, after the assistant changed it: the solids where the mates
 * put them, drawn here (thumbnail-host.ts) and posted as the document's preview.  It runs after the reply is
 * worked out and never fails the call: a picture that could not be made is made by the next page that opens it.
 */
async function pushPicture(req: McpRequest, p: McpProject, entry: McpDocEntry): Promise<boolean> {
  try {
    const doc = await assemblyOf(req, entry).doc(), g = await gather(req, p, doc);
    const { parts } = partsOf(doc, g, solveAssembly(doc, MATES, g.geo).transforms, true);
    // pieces of one mesh share a colour, as on the page (thumbnail.ts thumbnailParts)
    const shades = new Map<BodyMesh, number>();
    const solids: ThumbnailPart[] = parts.filter((x) => x.mesh && x.mesh.indices && x.mesh.indices.length).map((x) => {
      let shade = shades.get(x.mesh);
      if (shade === undefined) { shade = shades.size; shades.set(x.mesh, shade); }
      return { mesh: x.mesh, transform: x.transform, shade };
    });
    return await pushThumbnail({ base: req.base, token: req.token }, entry.docId, solids);
  } catch { return false; }
}

/** Where the parts inside a flexible instance stand relative to it, from a solve's placements (keys `<instance>/<path>`). */
function innerOf(i: InstanceItem, place: Transform, transforms: ReadonlyMap<string, Transform>): { [path: string]: number[] } {
  const out: { [path: string]: number[] } = {}, lead = i.id + "/";
  for (const [id, t] of transforms) {
    if (!id.startsWith(lead)) continue;
    const carrier = id.lastIndexOf("/") === i.id.length ? place : transforms.get(id.slice(0, id.lastIndexOf("/")));
    if (carrier) out[id.slice(lead.length)] = multiply(inverseOf(carrier), t);
  }
  return out;
}
/** The inverse of a placement (a rotation and a translation). */
function inverseOf(t: readonly number[]): Transform {
  const r = [t[0], t[4], t[8], t[1], t[5], t[9], t[2], t[6], t[10]];
  return [r[0], r[1], r[2], -(r[0] * t[3] + r[1] * t[7] + r[2] * t[11]), r[3], r[4], r[5], -(r[3] * t[3] + r[4] * t[7] + r[5] * t[11]), r[6], r[7], r[8], -(r[6] * t[3] + r[7] * t[7] + r[8] * t[11])];
}

/** A placement pushed out by an exploded view's offset for its instance (none: as it is). */
export function explodedTransform(t: readonly number[], by: readonly number[] | undefined): number[] {
  const out = t.slice();
  if (by) { out[3] += by[0]; out[7] += by[1]; out[11] += by[2]; }
  return out;
}

addSceneKind({
  docType: DOC_TYPE, what: "assembly",
  async scene(req, entry, { args }) {
    const p = needProject(req), a = assemblyOf(req, entry), { doc, label } = configured(await a.doc(), args.configuration, entry.path);
    const g = await gather(req, p, doc);
    const solved = solveAssembly(doc, MATES, g.geo);
    const { parts, owners } = partsOf(doc, g, solved.transforms, req.tool === "cad_render_view");
    const json = assemblyJson(doc, MATES, g.geo, { compact: true });
    const problems = [...g.problems];
    for (const m of json.mates as any[]) if (m.state !== "ok" && m.state !== "suppressed") problems.push(`${m.name}: failed: mate is ${m.state}${m.message ? ": " + m.message : ""}`);
    const mates = (json.mates as any[]).map((m) => `${m.name} (${m.type}: ${m.a.instance} to ${m.b.instance}${m.values ? ", " + Object.entries(m.values).map(([k, v]) => `${k} ${v}`).join(", ") : ""}${m.state !== "ok" ? ` [${m.state}]` : ""})`);
    const solve = json.solve as any;
    const scene: Scene & { frames?: { transforms: (number[] | null)[]; label: string }[] } = {
      document: entry.path, kind: "assembly", k: parts.some((x) => x.shape) ? await kernel() : null, parts, problems, partWord: "instance", configuration: label,
      notes: [`Mates (${mates.length}): ${mates.join("; ") || "none yet"}`, `Freedoms left: ${solve.freedoms === null ? "not counted" : solve.freedoms}.` + (solve.hints ? " " + solve.hints.join(" ") : "")],
      refOf: (part, kind, name) => ({ instance: owners[parts.indexOf(part)]?.name || part.name, [kind]: name }),
      boards: () => instancesOf(doc).flatMap((i) => {
        const board = i.source.kind === "board" && !i.suppressed ? p.docs.find((d) => d.docId === i.source.docId) : undefined, t = solved.transforms.get(i.id) || storedTransform(i);
        const stands = board && boardOf(req, board).standing({ key: i.id, name: i.name, frame: { origin: [t[3], t[7], t[11]], x: [t[0], t[4], t[8]], y: [t[1], t[5], t[9]], normal: [t[2], t[6], t[10]] } });
        return stands ? [stands] : [];
      }),
    };
    if (req.tool === "cad_render_view") {
      // an exploded view: every instance moved away from the middle of the assembly, as the editor's Explode does
      const k = typeof args.explode === "number" && Number.isFinite(args.explode) ? Math.max(0, Math.min(3, args.explode)) : 0;
      // how far each part is pushed out, worked out once from where the assembly stands: a driven frame is exploded
      // by the same amounts, so the cells of one picture can be compared
      const pushed = new Map<string, number[]>();
      if (k > 0 && parts.length > 1) {
        const mids = parts.map((x) => { const b = placedBox(x.mesh, x.transform); return [(b[0] + b[3]) / 2, (b[1] + b[4]) / 2, (b[2] + b[5]) / 2]; });
        const byOwner = new Map<string, number[]>();
        parts.forEach((x, i) => { const c = byOwner.get(x.owner) || [0, 0, 0, 0]; c[0] += mids[i][0]; c[1] += mids[i][1]; c[2] += mids[i][2]; c[3]++; byOwner.set(x.owner, c); });
        const centre = [0, 0, 0]; for (const c of byOwner.values()) for (let j = 0; j < 3; j++) centre[j] += c[j] / c[3] / byOwner.size;
        for (const [owner, c] of byOwner) pushed.set(owner, [(c[0] / c[3] - centre[0]) * k, (c[1] / c[3] - centre[1]) * k, (c[2] / c[3] - centre[2]) * k]);
        for (const x of parts) x.transform = explodedTransform(x.transform as number[], pushed.get(x.owner));
      }
      if (args.drive !== undefined && args.drive !== null) {
        const d = args.drive, mates2 = matesOf(doc), low = String(d.mate || "").toLowerCase();
        const m = mates2.find((x) => x.id === d.mate) || mates2.find((x) => x.name.toLowerCase() === low);
        if (!m) throw new McpToolError(`drive.mate: there is no mate "${d.mate}". The mates are: ${mates2.map((x) => x.name).join(", ") || "(none)"}.`);
        const values = MATES.find((x) => x.type === m.mateType)?.solve?.values || [];
        const v = typeof d.key === "string" ? values.find((x) => x.key === d.key) : values[0];
        if (!v) throw new McpToolError(`A ${m.mateType} mate has no ${typeof d.key === "string" ? `value "${d.key}"` : "value to drive"}.`);
        if (!Array.isArray(d.values) || !d.values.length || d.values.length > 6 || !d.values.every((x: any) => typeof x === "number" && Number.isFinite(x))) throw new McpToolError("drive.values is a list of 1 to 6 numbers (degrees for an angle, millimetres for a distance).");
        scene.frames = d.values.map((value: number) => {
          const s = solveAssembly(doc, MATES, g.geo, { drives: [{ mate: m.id, key: v.key, value }], analyze: false });
          const state = s.mates.get(m.id);
          return { label: `${m.name} ${v.key} ${value}${v.unit === "deg" ? "°" : " mm"}${state && state.state !== "ok" ? " (not reached: " + state.state + ")" : ""}`, transforms: partsOf(doc, g, s.transforms, true).parts.map((x) => explodedTransform(x.transform as number[], pushed.get(x.owner))) };
        });
      }
    }
    return scene;
  },
});

// ---------------------------------------------------------------- reading

async function getAssembly(req: McpRequest): Promise<McpReply> {
  const p = needProject(req), a = assemblyOf(req, findAssembly(p, req.args.document)), { doc, label } = configured(await a.doc(), req.args.configuration, a.entry.path);
  const g = await gather(req, p, doc);
  const out = assemblyJson(doc, MATES, g.geo, { compact: req.args.compact === true, docName: (id) => p.docs.find((d) => d.docId === id)?.path || id });
  if (req.args.fields !== undefined) {
    // the keys of an instance and of a mate differ: a key is kept where it exists, and must exist in one of the two
    const rows = [...(out.instances as any[]), ...(out.mates as any[])];
    pickFields(rows, req.args.fields, "instance or mate");
    const keep = (list: any[]) => list.map((r) => { const o: any = { name: r.name }; for (const k of req.args.fields as string[]) if (k in r) o[k] = r[k]; return o; });
    out.instances = keep(out.instances as any[]); out.mates = keep(out.mates as any[]);
  }
  if (req.args.mass === true) {
    // mass properties of the whole assembly where it stands, from the meshes: sub-assemblies are weighed too
    const solved = solveAssembly(doc, MATES, g.geo), { parts } = partsOf(doc, g, solved.transforms, false);
    const m = massProperties(parts.map((x) => ({ mesh: x.mesh, transform: x.transform as number[], density: x.density ?? null })));
    const r = (v: number) => Number(v.toPrecision(6));
    out.mass = { volume_mm3: r(m.volume), area_mm2: r(m.area), mass_g: m.mass ? r(m.mass) : null, centre: m.centre.map(r), inertia_g_mm2: m.inertia.map(r), principal_moments: m.principal.moments.map(r), principal_axes: m.principal.axes.map((ax) => ax.map((v) => Math.round(v * 1e6) / 1e6)), ...(m.unweighed ? { note: m.mass ? `${m.unweighed} piece${m.unweighed === 1 ? " has" : "s have"} no material: counted in volume and area, not in mass, centre or inertia.` : "No part has a material: centre and inertia are for a uniform density of 1 (mm5)." } : {}) };
  }
  // the assembly's own configurations: its inputs with what each row sets, and the one this was read in
  const cfg = hasConfigurations(doc) ? { ...(label ? { configuration: label } : {}), ...(req.args.compact === true || req.args.fields !== undefined ? {} : { configurations: configurationsOf(doc) }) } : {};
  return { result: { document: a.entry.path, ...cfg, ...out, problems: g.problems.length ? g.problems : undefined } };
}

async function getBom(req: McpRequest): Promise<McpReply> {
  const p = needProject(req), a = assemblyOf(req, findAssembly(p, req.args.document)), { doc, label } = configured(await a.doc(), req.args.configuration, a.entry.path);
  const g = await gather(req, p, doc);
  const boards: { [docId: string]: { error: string } } = {};
  for (const i of instancesOf(doc)) if (i.source.kind === "board") boards[i.source.docId] = { error: "The board's own parts are listed by get_bom (the electronics tool) on the board." };
  for (const list of Object.values(g.assemblies)) for (const i of list) if (i.source.kind === "board" && !i.suppressed) boards[i.source.docId] = { error: "The board's own parts are listed by get_bom (the electronics tool) on the board." };
  const structured = combinedBom({ instances: instancesOf(doc), docs: p.docs, parts: g.parts, boards, assemblies: g.assemblies });
  const rows = req.args.view === "flattened" ? flattenedBom(structured) : structured;
  if (req.args.format === "csv") return { result: bomCsv(rows) };
  // the balloon of each top-level instance: the item number of the line it is counted in
  const names = new Map(instancesOf(doc).map((i) => [i.id, i.name])), marks: { [name: string]: string } = {};
  for (const [id, item] of balloons(rows)) marks[names.get(id) || id] = item;
  return { result: { document: a.entry.path, ...(label ? { configuration: label } : {}), view: req.args.view === "flattened" ? "flattened" : "structured", lines: rows.length, parts: partCount(rows), rows: rows.map((r) => ({ ...bomRowJson(r), ...(r.item.includes(".") ? {} : { instances: r.instances.map((id) => names.get(id) || id) }) })), balloons: marks } };
}

// ---------------------------------------------------------------- suppliers' models and standard parts

async function searchModels(req: McpRequest, query: string, o: { provider?: string; limit?: number } = {}): Promise<ModelSearch> {
  return (await api(req, `/api/models3d/search?q=${encodeURIComponent(query)}${o.provider ? `&provider=${encodeURIComponent(o.provider)}` : ""}${o.limit ? `&limit=${o.limit}` : ""}`)) as ModelSearch;
}

/** The kinds of standard part the server draws ("families"), or one kind's sizes and choices ("family:nema", "family:nema:17"). */
async function browseTool(req: McpRequest, q: string): Promise<McpReply | null> {
  if (/^(families|catalogue|catalog)$/i.test(q)) {
    const r = (await api(req, "/api/models3d/catalog")) as { groups: { name: string; families: { key: string; name: string; standard: string; id: string }[] }[] };
    return { result: { groups: Object.fromEntries(r.groups.map((g) => [g.name, g.families.map((f) => `${f.key}: ${f.name}${f.standard && !f.name.includes(f.standard) ? ` (${f.standard})` : ""}, e.g. ${f.id}`)])),
      note: "Look at one kind's sizes with query \"family:<key>\". Its id is a part: cad_edit_assembly { op: \"insert\", standard: \"<id>\" }." } };
  }
  const m = /^family:\s*([a-z0-9]+)((?::[^:]+)*)$/i.exec(q);
  if (!m) return null;
  const r = (await api(req, `/api/models3d/configure?family=${encodeURIComponent(m[1])}${m[2] ? `&values=${encodeURIComponent(m[2].slice(1))}` : ""}`)) as { family: string; name: string; standard: string; id: string | null; part: ModelHit | null; options: { label: string; value: string; values: [string, string][]; free: { min: number; max: number; unit: string } | null }[] };
  return { result: { family: r.family, name: r.name, ...(r.standard ? { standard: r.standard } : {}), id: `${[r.family, ...r.options.map((o) => `<${o.label.toLowerCase()}>`)].join(":")}`,
    choices: r.options.map((o) => ({ choice: o.label, values: o.values.map(([v, t]) => (v === t || t === `${v} mm` ? v : `${v} (${t})`)), ...(o.free ? { or_any: `${o.free.min} to ${o.free.max} ${o.free.unit}` } : {}) })),
    ...(r.part ? { example: { id: r.part.id, title: r.part.title, description: r.part.description, size_mm: r.part.size, note: r.part.note } } : {}),
    note: "The values of a later choice can depend on an earlier one: ask again with \"family:<key>:<first value>\". Insert with cad_edit_assembly { op: \"insert\", standard: \"<id>\" }." } };
}

async function searchTool(req: McpRequest): Promise<McpReply> {
  const q = typeof req.args.query === "string" ? req.args.query.trim() : "";
  if (!q) throw new McpToolError("query is what to look for: a standard part (\"M5x20 socket head\", \"NEMA 17 48mm\", \"UCP205\", \"GT2 20T pulley 5mm bore\"), a supplier's part number, or \"families\" for every kind of part drawn here.");
  const browsed = await browseTool(req, q);
  if (browsed) return browsed;
  const limit = Math.max(1, Math.min(30, Math.round(Number(req.args.limit) || 10)));
  const r = await searchModels(req, q, { limit });
  const rows = r.results.slice(0, limit).map((h) => ({
    title: h.title, model: { provider: h.provider, id: h.id, title: h.title }, supplier: h.supplier, part_number: h.part_number || undefined, description: h.description || undefined,
    ...(h.size ? { size_mm: h.size } : {}), ...(h.generated ? { drawn_from_standard: true } : {}),
    placeable: !!h.format && !h.upload, ...(h.note ? { note: h.note } : {}), ...(h.url ? { url: h.url } : {}),
  }));
  return {
    result: { query: q, count: r.results.length, results: rows, ...(r.errors && r.errors.length ? { errors: r.errors.map((e) => `${e.name}: ${e.message}`) } : {}),
      note: rows.some((x) => x.placeable) ? "Place one with cad_edit_assembly { op: \"insert\", model: <a result's model> }, or { op: \"insert\", standard: \"<the same words>\" } for the first drawn standard part. size_mm is the part's box." : "Nothing here can be placed. Try a standard part (\"M5x20 socket head\", \"608 bearing\", \"NEMA 17\"), or query \"families\" for every kind of part drawn here." },
  };
}

/** The part studio of a supplier's model in the project, made now when the project does not have it yet. */
async function modelStudio(req: McpRequest, p: McpProject, hit: ModelHit): Promise<McpDocEntry> {
  const have = existingStudio(p.docs, hit);
  if (have) return have;
  needWrite(req, p);
  let r: any;
  try { r = await W.fetch(`${req.base}/api/models3d/model?provider=${encodeURIComponent(hit.provider)}&id=${encodeURIComponent(hit.id)}`, { headers: { authorization: `Bearer ${req.token}` } }); }
  catch (e) { throw new McpToolError("The supplier's model could not be fetched. Try again."); }
  if (!r.ok) { let m = ""; try { const b = await r.json(); m = b.message || b.error || ""; } catch { /* no body */ } throw new McpToolError(`${hit.title} could not be fetched${m ? ": " + m : ` (${r.status})`}.`); }
  const stem = fileStem(hit);
  if (r.headers.get("x-model-format") === "jpart") return createDocument(req, p, `${LIBRARY_FOLDER}/${stem}.jpart`, await r.text(), "part_studio");
  const bytes = new Uint8Array(await r.arrayBuffer());
  const taken = new Set(p.docs.map((d) => d.path.toLowerCase()));
  let path = `models/${stem}.step`; for (let n = 2; taken.has(path.toLowerCase()); n++) path = `models/${stem} ${n}.step`;
  const stored = await createDocument(req, p, path, bytes, "model3d");
  const items: Item[] = [
    { id: "studio", type: "studio", units: "mm", rollback: null },
    { id: newId(), type: "feature", featureType: "import", name: stem, order: "V", params: { file: { docId: stored.docId, path: stored.path, name: baseName(stored.path), bytes: bytes.length, format: "step" }, split: "one" } } as Item,
    { ...supplierOf(hit), modelId: hit.id, id: "supplier-part", type: "supplier-part" } as Item,
  ];
  return createDocument(req, p, `${LIBRARY_FOLDER}/${stem}.jpart`, serializeItemDoc(newItemDoc("part-studio", items)), "part_studio");
}

/** The configuration of a source an instance is to use, from what the call says ("Size=Large"): stored with the defaults left out, and in words. */
function inConfiguration(source: ItemDoc, spec: unknown, path: string): { configuration?: ConfigChoice; configurationName?: string } {
  const c = parseChoice(source, spec);
  if (c.errors.length) throw new McpToolError(`${path}: ${c.errors.join(" ")}`);
  const least = minimalChoice(source, c.choice);
  return least ? { configuration: least, configurationName: choiceLabel(source, least) } : {};
}

/** What an insert edit places: the documents are found (a supplier's model is brought into the project) and built. */
async function resolveInsert(req: McpRequest, p: McpProject, self: McpDocEntry, e: any): Promise<ResolvedInsert> {
  try {
    let entry: McpDocEntry, supplier: any, title = "";
    if (e.assembly !== undefined) {
      entry = findDocument(p, e.assembly, [DOC_TYPE], "assembly", NO_ASSEMBLY);
      if (entry.docId === self.docId) return { offers: [], problem: "an assembly cannot be placed in itself" };
      // an assembly that already places this one (directly, or through its own sub-assemblies) would make it contain itself
      const through = await assemblyPath(entry.docId, self.docId, async (id) => { const e2 = p.docs.find((d) => d.docId === id); try { return e2 ? instancesOf(await assemblyOf(req, e2).doc()) : null; } catch { return null; } });
      if (through) return { offers: [], problem: `${entry.path} cannot be placed in ${self.path}: it already contains ${self.path} (${through.map((id) => p.docs.find((d) => d.docId === id)?.path || id).join(" > ")}), so the assembly would contain itself` };
      const said = e.configuration === undefined || e.configuration === null || e.configuration === "" ? {} : inConfiguration(await assemblyOf(req, entry).doc(), e.configuration, entry.path);
      return { offers: [{ source: { kind: "assembly", docId: entry.docId, ...said }, name: stemOf(entry.path) + (said.configurationName ? ` (${said.configurationName})` : "") }] };
    }
    if (e.board !== undefined) {
      entry = findDocument(p, e.board, ["kicad_pcb"], "circuit board", "(none in this project)");
      const built = await boardOf(req, entry).build(deadlineOf(req));
      return { offers: [{ source: { kind: "board", docId: entry.docId }, name: stemOf(entry.path), transform: placeAtOrigin(built.result.bodies.flatMap((b) => (b.mesh ? [{ id: b.id, name: b.name, mesh: b.mesh, transform: null }] : []))) }] };
    }
    if (e.standard !== undefined || e.model !== undefined) {
      let hit: ModelHit | undefined;
      if (typeof e.standard === "string" && e.standard.trim()) {
        const r = await searchModels(req, e.standard.trim());
        // the words asked for must be the part's: a search that finds something else ("flange" answered with a nut) is not it
        const asked = e.standard.toLowerCase().split(/[^a-z]+/).filter((w: string) => w.length >= 3 && !/^m\d/.test(w) && !["and", "the", "with", "for", "mm"].includes(w));
        const fits = (h: ModelHit): boolean => { if (h.id === e.standard.trim()) return true; const text = `${h.title} ${h.description} ${h.part_number} ${h.keywords || ""}`.toLowerCase(); return asked.every((w: string) => text.includes(w) || text.includes(w.replace(/s$/, ""))); };
        hit = r.results.find((h) => h.generated && h.format && !h.upload && fits(h)) || r.results.find((h) => h.format && !h.upload && fits(h));
        if (!hit) return { offers: [], problem: `nothing that can be placed matches "${e.standard}"${r.results.length ? ` (found: ${r.results.slice(0, 4).map((h) => h.title).join(", ")})` : ""}. Try a standard part such as "M5x20 socket head", "608 bearing", "NEMA 17 48mm", or look with cad_search_models (query "families" lists every kind)` };
      } else if (e.model && typeof e.model === "object" && typeof e.model.provider === "string" && typeof e.model.id === "string") {
        // a drawn part is found again by its id; a supplier's by its name, which is what its search takes
        const drawn = e.model.provider === "standard";
        const r = await searchModels(req, drawn ? e.model.id : String(e.model.title || e.model.id.split("|").pop() || e.model.id), drawn ? { provider: "standard" } : {}).catch(() => null);
        hit = (r && r.results.find((h) => h.provider === e.model.provider && h.id === e.model.id)) || ({ provider: e.model.provider, id: e.model.id, supplier: e.model.provider, part_number: "", title: String(e.model.title || e.model.id), description: "", format: "step", url: "", generated: false } as ModelHit);
        if (hit.upload || !hit.format) return { offers: [], problem: hit.note || `${hit.title} has no model the server can fetch; the person can download the supplier's STEP file and add it to the project, then insert it as a part` };
      } else return { offers: [], problem: "standard is a part in words (\"M5x20 socket head\") or its id (\"nema:17:48\"); model is { provider, id, title } from cad_search_models" };
      entry = await modelStudio(req, p, hit); supplier = supplierOf(hit); title = hit.title;
    } else if (e.part !== undefined) entry = findDocument(p, e.part, ["part_studio"], "part studio", "(none; cad_create_part_studio makes one)");
    else return { offers: [] };
    const studio = studioOf(req, entry), sdoc = await studio.doc();
    // the configuration of the part studio the instance uses: stored with the defaults left out, and in words
    const configured = e.configuration === undefined || e.configuration === null || e.configuration === "" ? {} : inConfiguration(sdoc, e.configuration, entry.path);
    const built = await studio.regen(sdoc, { configuration: configured.configuration });
    const names = partNamesOf(sdoc);
    const bodies = built.engine.state.bodies.filter((b) => !b.reference && !b.sheet).map((b) => ({ id: b.id, name: names[b.id] || b.name, createdBy: b.createdBy }));
    if (!bodies.length) {
      const failed = built.result.features.filter((f) => f.status === "error");
      return { offers: [], problem: `${entry.path} has no solid body to place${failed.length ? ` (${failed.length} of its features failed: ${failed[0].message || ""})` : " yet"}` };
    }
    let chosen = bodies;
    if (typeof e.body === "string" && e.body) {
      const low = e.body.toLowerCase(), features = featuresOf(sdoc);
      const f = features.find((x) => x.id === e.body) || features.find((x) => x.name.toLowerCase() === low);
      chosen = bodies.filter((b) => b.id === e.body || b.name.toLowerCase() === low || (f && b.createdBy === f.id));
      if (!chosen.length) return { offers: [], problem: `${entry.path} has no body "${e.body}". Its bodies are: ${bodies.map((b) => b.name).join(", ")}` };
    }
    const stem = title || stemOf(entry.path);
    const says = configured.configurationName ? ` (${configured.configurationName})` : "";
    return { offers: chosen.map((b) => ({ source: { kind: "part", docId: entry.docId, body: b.id, ...configured }, name: (bodies.length === 1 ? stem : supplier ? `${stem} ${b.name}` : b.name) + says })), supplier };
  } catch (err) {
    if (err instanceof McpToolError) return { offers: [], problem: err.message.replace(/\.$/, "") };
    throw err;
  }
}

// ---------------------------------------------------------------- editing

async function editAssembly(req: McpRequest): Promise<McpReply> {
  const p = needProject(req), a = assemblyOf(req, findAssembly(p, req.args.document)), doc = await a.doc();
  const dry = req.args.dry_run === true;
  let list = req.args.edits;
  if (!dry) needWrite(req, p);
  if (!Array.isArray(list) || !list.length) throw new McpToolError("Nothing was changed. edits must be a list with at least one edit.");
  // a "fasten" edit is written out as the inserts and mates it stands for, on the assembly as the edits before it leave it (mcp/fasten.ts)
  let fastened: unknown[] | undefined;
  if (list.some(isFasten)) {
    // the instances the edits before a fasten make get new ids when the list is planned for real: each is named by a
    // ref, so the mates the fasten writes can say it by that
    list = list.map((e: any, n: number) => (e && (e.op === "insert" || e.op === "replace") && !(typeof e.ref === "string" && e.ref) ? { ...e, ref: `__insert${n + 1}` } : e));
    const x = await expandFasten(list, (before) => fastenStanding(req, p, a.entry, doc, before));
    if (x.problems.length) throw new McpToolError(`Nothing was changed. ${x.problems.join("; ")}.`);
    list = x.edits; fastened = x.reports;
  }
  const inserts = new Map<number, ResolvedInsert>();
  for (let n = 0; n < list.length; n++) if (list[n] && (list[n].op === "insert" || list[n].op === "replace")) inserts.set(n, await resolveInsert(req, p, a.entry, list[n]));
  const more = Array.from(inserts.values()).flatMap((r) => r.offers.map((o) => o.source));
  // a "pin" edit names a point of a part studio's history: "current" is looked up, a number is checked, and that build is made ready
  if (list.some((e: any) => e && e.op === "pin")) {
    list = list.slice();
    for (let n = 0; n < list.length; n++) {
      const e = list[n];
      if (!e || e.op !== "pin" || e.version === undefined || e.version === null || e.version === false || e.version === "latest") continue;
      const names: unknown[] = Array.isArray(e.instances) ? e.instances : [e.instance];
      const found = names.map((v) => instancesOf(doc).find((i) => i.id === v) || instancesOf(doc).find((i) => i.name === v)).filter((i): i is InstanceItem => !!i && i.source.kind === "part");
      let seq = 0;
      for (const i of found) {
        const entry = p.docs.find((d) => d.docId === i.source.docId); if (!entry) continue;
        const at = await studioOf(req, entry).docAt(e.version === "current" ? "head" : Number(e.version));
        if (e.version === "current" && seq && at.seq !== seq) throw new McpToolError(`Nothing was changed. edit ${n + 1} (pin): version "current" is a different point for each part studio; pin the instances of one part studio in one edit.`);
        seq = at.seq;
        more.push({ ...i.source, version: String(at.seq) } as InstanceSource);
      }
      if (e.version === "current") { if (!seq) throw new McpToolError(`Nothing was changed. edit ${n + 1} (pin): version "current" needs an instance that is already in the assembly, of a part studio's part.`); list[n] = { ...e, version: seq }; }
    }
  }
  // an "edit_in_context" edit writes the part's own part studio (the Assembly context feature), not the assembly
  const inContext: { docId: string; inverse: ItemChange[] }[] = [], contextDone: string[] = [];
  if (list.some((e: any) => e && e.op === "edit_in_context")) {
    const r = await editInContextEdits(req, p, a.entry, doc, list.filter((e: any) => e && e.op === "edit_in_context"), dry);
    inContext.push(...r.also); contextDone.push(...r.done);
    list = list.filter((e: any) => !(e && e.op === "edit_in_context"));
    if (!list.length) {
      const reply: McpReply = { result: { document: a.entry.path, ...(dry ? { dry_run: true, would: contextDone } : { applied: contextDone }), notes: r.notes.length ? r.notes : undefined, note: dry ? "Nothing was changed." : "The part studios now show the assembly's other parts around the edited part as reference geometry (an Assembly context feature): model against them with cad_edit_features, picking their faces like any other (cad_find_geometry lists them). edit_in_context again updates where they stand." } };
      if (!dry && inContext.length) reply.record = { docId: a.entry.docId, title: contextDone.join("; ").slice(0, 200), edits: contextDone, undo: { domain: "assembly", inverse: [], also: inContext } };
      return reply;
    }
  }
  const g = await gather(req, p, doc, more);
  // a "subassembly" edit fills a new assembly document: it is planned first without one, then made, then planned for real
  const ctx = { defs: MATES, geo: g.geo, inserts, standing: standingOf };
  let plan = planAssemblyEdits(doc, list, ctx);
  if (plan.problems.length) throw new McpToolError(`Nothing was changed. ${plan.problems.join("; ")}.`);
  // atomic: a call that would leave a mate or a relation in conflict that held before is refused whole
  if (req.args.atomic === true) {
    const broken = brokenBy(doc, plan.after, MATES, g.geo, overlayGeo(g.geo, plan.created || []));
    if (broken.length) throw new McpToolError(`Nothing was changed (atomic): these edits would leave ${broken.join("; ")}. Change the edit that conflicts (a mate that fights another, a drive past a limit), or try it with dry_run to see how the assembly would stand.`);
  }
  const made: string[] = [];
  if (!dry && plan.created && plan.created.length) {
    const newDocs = new Map<number, string>(), entries = new Map<string, McpDocEntry>();
    for (const c of plan.created) { const entry = await createDocument(req, p, freePath(p, c.name, ".jasm", "Assembly"), newAssemblyText(), DOC_TYPE); newDocs.set(c.edit, entry.docId); entries.set(entry.docId, entry); made.push(entry.path); }
    plan = planAssemblyEdits(doc, list, { ...ctx, newDocs });
    if (plan.problems.length) throw new McpToolError(`Nothing was changed in the assembly (the new sub-assembly ${made.join(", ")} is empty). ${plan.problems.join("; ")}.`);
    for (const c of plan.created || []) { const entry = entries.get(c.docId); if (entry) await assemblyOf(req, entry).commit(c.items.map((item) => ({ id: item.id, kind: "ADDED" as const, typeName: item.type, item }))); }
  }
  // parts' properties are their part studios': written there, and what takes them back kept with this call's record
  const also: { docId: string; inverse: ItemChange[] }[] = [...inContext];
  if (!dry && plan.studioChanges) for (const [docId, cs] of plan.studioChanges) {
    const entry = p.docs.find((d) => d.docId === docId);
    if (!entry || !cs.length) continue;
    const st = studioOf(req, entry), r = applyRecorded(await st.doc(), cs);
    if (r.applied.length) { await st.commit(r.applied); also.push({ docId, inverse: r.inverse }); }
  }
  // what the reply reads through: a dry run sees the sub-assemblies it would make; a real one reads them back
  const after = dry ? overlayGeo(g.geo, plan.created || []) : made.length ? null : g.geo;
  if (!dry) await a.commit(plan.changes);
  const geo2 = after || (await gather(req, p, await a.doc())).geo;
  const say = (d: ItemDoc) => assemblyJson(d, MATES, geo2, { compact: true, docName: (id) => p.docs.find((x) => x.docId === id)?.path || id });
  if (dry) return { result: { document: a.entry.path, dry_run: true, would: plan.done, ...(fastened ? { fastened } : {}), ...say(plan.after), notes: plan.notes.length ? plan.notes : undefined, note: "Nothing was changed in the assembly. This is how it would stand." } };
  plan.done.push(...contextDone);
  const title = plan.done.length === 1 ? plan.done[0] : `${plan.done.length} edits to ${baseName(a.entry.path)}`;
  const reply: McpReply = { result: { document: a.entry.path, applied: plan.done, ...(fastened ? { fastened } : {}), ...say(await a.doc()), notes: plan.notes.length ? plan.notes : undefined, problems: g.problems.length ? g.problems : undefined, ...(made.length ? { created: made } : {}), ...(also.length ? { note: "Part properties were written to the part studios; undo_changes of this change takes them back too." } : {}) } };
  if (plan.changes.length || also.length) reply.record = { docId: a.entry.docId, title: title.slice(0, 200), edits: plan.done, undo: { domain: "assembly", inverse: plan.inverse, ...(also.length ? { also } : {}) } };
  // the file list shows the assembly as it now stands (and the sub-assemblies this call made)
  if (plan.changes.length) await pushPicture(req, p, a.entry);
  for (const path of made) { const entry = p.docs.find((d) => d.path === path); if (entry) await pushPicture(req, p, entry); }
  return reply;
}

/**
 * `edit_in_context` edits ({ op, instance }): the instance's part studio gets (or updates) its Assembly context
 * feature, the other parts placed as they stand now (document/context.ts).  Sub-assemblies are read first.
 */
async function editInContextEdits(req: McpRequest, p: McpProject, self: McpDocEntry, doc: ItemDoc, edits: any[], dry: boolean): Promise<{ also: { docId: string; inverse: ItemChange[] }[]; done: string[]; notes: string[] }> {
  const subs = new Map<string, ItemDoc>();
  const load = async (d: ItemDoc, depth: number): Promise<void> => {
    for (const i of instancesOf(d)) if (i.source.kind === "assembly" && !subs.has(i.source.docId) && depth < 4) {
      const entry = p.docs.find((x) => x.docId === i.source.docId);
      if (!entry) continue;
      const sub = await assemblyOf(req, entry).doc();
      subs.set(i.source.docId, sub);
      await load(sub, depth + 1);
    }
  };
  await load(doc, 0);
  const def = FEATURES.find((f) => f.type === ASSEMBLY_CONTEXT_FEATURE);
  if (!def) throw new McpToolError("This Junction has no Assembly context feature.");
  const also: { docId: string; inverse: ItemChange[] }[] = [], done: string[] = [], notes: string[] = [];
  const seqs = new Map<string, number>();
  for (const e of edits) {
    const i = instancesOf(doc).find((x) => x.id === e.instance) || instancesOf(doc).find((x) => x.name === e.instance);
    if (!i) throw new McpToolError(`Nothing was changed. edit_in_context: there is no instance "${e.instance}". The instances: ${instancesOf(doc).map((x) => x.name).join(", ")}.`);
    let r;
    try {
      r = contextItems(doc, i.id, (id) => subs.get(id) || null);
      // where each part studio is in its history, for parts edited around each other (document/context.ts `seq`)
      for (const id of new Set(r.items.filter((x) => !x.self && !seqs.has(x.docId)).map((x) => x.docId))) {
        const source = p.docs.find((d) => d.docId === id);
        if (source) seqs.set(id, (await studioOf(req, source).docAt("head")).seq);
      }
      r = contextItems(doc, i.id, (id) => subs.get(id) || null, (id) => seqs.get(id));
    } catch (x) { throw new McpToolError(`Nothing was changed. edit_in_context: ${x instanceof Error ? x.message : String(x)}`); }
    const entry = p.docs.find((d) => d.docId === i.source.docId);
    if (!entry) throw new McpToolError(`Nothing was changed. edit_in_context: the part studio of ${i.name} is not in the project.`);
    const st = studioOf(req, entry), sdoc = await st.doc();
    const made = inContextEdits(sdoc, def, { assembly: self.docId, assemblyName: stemOf(self.path), instance: i.id, instanceName: i.name, items: r.items, notes: r.notes });
    done.push(`${made.added ? "edit in context" : "update the context of"} ${i.name} (${r.items.length} part${r.items.length === 1 ? "" : "s"} around it, in ${entry.path})`);
    notes.push(...r.notes);
    if (dry || !made.changes.length) continue;
    const rec = applyRecorded(sdoc, made.changes);
    if (rec.applied.length) { await st.commit(rec.applied); also.push({ docId: entry.docId, inverse: rec.inverse }); }
  }
  return { also, done, notes };
}

/** The assembly as the edits before a fasten edit leave it, with the threads of its parts' tapped holes (mcp/fasten.ts). */
async function fastenStanding(req: McpRequest, p: McpProject, self: McpDocEntry, doc: ItemDoc, before: unknown[]): Promise<FastenStanding> {
  const inserts = new Map<number, ResolvedInsert>();
  for (let n = 0; n < before.length; n++) { const e = before[n] as any; if (e && (e.op === "insert" || e.op === "replace")) inserts.set(n, await resolveInsert(req, p, self, e)); }
  const g = await gather(req, p, doc, Array.from(inserts.values()).flatMap((r) => r.offers.map((o) => o.source)));
  let at = doc, geo = g.geo, refs: ReadonlyMap<string, string> | undefined;
  if (before.length) {
    const plan = planAssemblyEdits(doc, before, { defs: MATES, geo: g.geo, inserts, standing: standingOf });
    if (plan.problems.length) return { doc, geo, problems: plan.problems };
    at = plan.after; geo = overlayGeo(g.geo, plan.created || []); refs = plan.refs;
  }
  const threads = new Map<string, { face: string; designation: string; major: number; depth: number | null }[]>();
  for (const i of instancesOf(at)) {
    if (i.suppressed || i.source.kind !== "part" || threads.has(i.source.docId)) continue;
    const entry = p.docs.find((d) => d.docId === i.source.docId);
    threads.set(i.source.docId, []);
    if (!entry) continue;
    try {
      const st = studioOf(req, entry), built = await st.regen(await st.doc(), { configuration: configurationOf(i.source) || undefined });
      const store = (built.engine.state.extras?.["thread-attributes"] || {}) as { [key: string]: { face: string; internal: boolean; designation: string; major: number; depth: number | null } };
      threads.set(i.source.docId, Object.values(store).filter((t) => t.internal).map((t) => ({ face: t.face, designation: t.designation, major: t.major, depth: t.depth ?? null })));
    } catch { /* a studio that does not build has no threads to say */ }
  }
  return { doc: at, geo, refs, threads: (docId) => threads.get(docId) || [], path: (docId) => p.docs.find((d) => d.docId === docId)?.path || docId };
}
addReference("fasten", "Assemblies: a screw, washers and nut for a hole in one edit", fastenPage);

async function undo(req: McpRequest): Promise<McpReply> {
  const p = needProject(req); needWrite(req, p);
  const rec = req.args.__record as { docId: string };
  const entry = p.docs.find((d) => d.docId === rec.docId);
  if (!entry) throw new McpToolError("The document of that change is no longer in the project.");
  const a = assemblyOf(req, entry);
  return undoRecorded(req, a, async () => { const doc = await a.doc(); const g = await gather(req, p, doc); return assemblyJson(doc, MATES, g.geo, { compact: true }); }, "assembly");
}

async function createAssembly(req: McpRequest): Promise<McpReply> {
  const p = needProject(req); needWrite(req, p);
  const path = freePath(p, req.args.name, ".jasm", "Assembly");
  const entry = await createDocument(req, p, path, newAssemblyText(), DOC_TYPE);
  await pushPicture(req, p, entry);   // nothing to draw while it is empty: the first edit's picture is the first
  return { result: { created: path, document: path, note: "An empty assembly. Insert parts with cad_edit_assembly (fix the first one), then add mates; cad_reference topic \"mates\" says how." } };
}

// ---------------------------------------------------------------- the page on mates

addReference("mates", "Assemblies: instances, mates and connectors", () => `# Assemblies

An assembly (.jasm) places bodies of part studios (and other assemblies) as instances and ties them with mates.
It copies no geometry: when a part studio changes, the assembly follows. cad_create_assembly makes one;
cad_get_assembly reads it; cad_edit_assembly changes it; cad_describe, cad_render_view (also explode and drive),
cad_measure, cad_check (interference), cad_find_geometry and cad_export work on it as on a part studio, in assembly
space. cad_get_bom is its bill of materials (the parts inside sub-assemblies under their row, standard hardware with
its designation as part_number); cad_search_models finds standard hardware and suppliers' parts.

## Edits (cad_edit_assembly), applied in order as one change, the mates solved after each
- { op: "insert", part: "Box.jpart", body?, name?, at?: [x, y, z], rotate?: { axis, angle }, fixed?, ref? }
  A part keeps the place its part studio gave it unless at says otherwise, so parts designed in position assemble in
  position; a second instance of the same body is set beside the first. Without body every solid of the studio is
  inserted. Also assembly: "Sub.jasm" (a sub-assembly, rigid until { op: "flexible" }), standard: "M5x20 socket head" (a standard part the
  server draws: socket head, button head and countersunk screws, hex nuts, washers, bearings, …), or
  model: { provider, id, title } from cad_search_models. The model is added to the project as a part studio.
  board: "main.kicad_pcb" places a circuit board as it is now (at: where the middle of its back face goes); mate it by
  "board:back" or a mounting hole, "board:hole:H1" (cad_reference topic "boards").
- { op: "fix", instance, fixed? }: pin an instance. Fix the base part first, or everything floats.
- { op: "move", instance, to?: [x, y, z], by?: [dx, dy, dz], rotate?: { axis, angle, about? } }: mates still hold.
- { op: "mate", type, a, b, name?, params?, ref? }: b is moved to a. { op: "set_mate", mate, a?, b?, params?, type?, name? }.
  A move that turns a part turns it exactly as asked where its mates allow (a ball-mated part swings about its point).
- { op: "drive", mate, value, key? }: set a mate's angle (degrees) or distance (mm), the other mates holding; stored.
  A value outside the mate's limits is refused with the limits; one the other mates stop says which.
- { op: "replace", instance, part | assembly | board | standard | model, body? }: the same instance shows another part. Its
  mates keep their geometry names; one whose face the new part lacks is reported and must be given again (set_mate).
- { op: "copy", instance, count?, step: [dx, dy, dz] }: plain copies in a row (count of them).
- { op: "relation", type, a, b?, params?, name?, ref? }: tie the values of two mates so they move together. a and b are
  a mate's name or { mate, key }. type "gear": a and b turn, params { ratio: turns of a per turn of b, reverse };
  "rack" (rack and pinion): a slides, b turns, params { travel: mm per turn, reverse }; "screw": a advances, b turns,
  params { pitch: mm per turn, reverse }, and with one cylindrical mate as a, b is left out; "linear": both slide,
  params { ratio, reverse }. A relation holds from where the parts stand: mesh the teeth, then add it.
  { op: "relation", relation: <name>, params?, a?, b?, name? } changes one.
- { op: "group", instances: [two or more], name?, ref? }: they keep their places relative to one another and move as one.
- { op: "pattern", type: "linear", instances, count, step: [dx, dy, dz], name?, ref? } or type: "circular" with
  angle? (degrees between two copies; a full turn shared evenly when omitted), axis? ("x" | "y" | "z" | [x, y, z]; z)
  and about? ([x, y, z], a point of the axis). count is how many there are WITH the seed. The copies are instances that
  follow their seed. { op: "pattern", pattern: <name>, count?, spacing?, angle?, name? } changes one;
  dissolve: true leaves its copies as plain instances.
- { op: "replicate", instance, mate? }: the instance is mated in a hole (a round edge or a cylindrical face) of another
  part: a copy of it, with a copy of that mate, goes in every other hole of that size on the part. mate says which mate
  when the instance has several that could be replicated.
- { op: "position", name }: keep where the moving parts stand now under a name. { op: "position", position: <name> }
  moves them back there (the mates are solved from there).
- { op: "folder", name, instances? }: a folder of the instance list (made when there is none of that name; the instances
  are put in it). { op: "folder", instances, remove: true } takes them out. A folder holds nothing together.
- { op: "explode", name?, spread? | offsets?: { <instance>: [dx, dy, dz] } }: keep an exploded view (spread 0 to 3
  pushes every part from the middle; offsets pull the named ones). It is a way of looking: no part is moved.
- { op: "rename", instance | mate | relation | group | pattern | position | folder | exploded_view, name },
  { op: "suppress", instance | mate | relation | group | pattern, suppressed? }, { op: "hide", instance, hidden? },
  { op: "delete", instance | mate | relation | group | pattern | position | folder | exploded_view } (an instance takes
  its mates; a pattern its copies; a folder leaves its instances).
- { op: "flexible", instance, flexible? }: an instance of another assembly is rigid until this: then its own mates are
  solved with this assembly's, so its parts can move here (a hinge inside it opens). Where they stand is kept in THIS
  assembly, per instance; the sub-assembly's document is not written. Its mates are listed as inner_mates, named
  "<instance>/<mate>", and { op: "drive", mate: "<instance>/<mate>", value } drives one. A mate of this assembly on a
  part inside ({ instance: <the sub-assembly>, face: … }) moves that part.
- { op: "dissolve", instance }: the sub-assembly's parts become instances of this assembly where they stand, with its
  mates; mates that were on it now name the part inside. { op: "subassembly", instances, name? }: the reverse: the
  instances, the mates between them and their places go to a new assembly document (flexible when mates went with them).
- { op: "connector", instance, face | edge | vertex, name?, flip?, offset?: [x, y, z], rotation?, between?, primary?,
  secondary? }: a mate connector kept on the instance. between: { face | edge | vertex } puts its origin half-way to
  that geometry; primary realigns its main axis along that geometry's axis, secondary its second axis.
  { op: "connector", connector: <name>, … } changes one (null takes between, primary or secondary away). A mate end may
  be { instance, connector: <name> }: a connector made here, or one made in the part studio (a Mate connector feature
  whose origin is on the body).
- { op: "snap", instance, to?, radius? }: fasten the instance by the nearest pair of connectors (its mate connectors
  first, then flat faces and holes) within radius mm (8) of another instance's.
- { op: "mirror", instances, plane: "xy" | "yz" | "xz" | { origin, normal }, about? }: a copy of each on the other side.
  A part that is its own mirror image about some plane is mirrored exactly; one that has a hand is placed and reported
  in notes (mirror it in its part studio and replace the copy).
- pattern also takes count2 and step2 (a second direction: count2 rows), and type: "feature" with host (the instance
  whose part has a pattern feature) and feature: "<that pattern feature's name or id>": the copies stand at its places
  and follow it (when the part's pattern changes, the next edit of the assembly moves, adds and removes copies, and
  says so in notes). feature may instead be numbers in the part's own space, { type: "linear", direction, spacing,
  count, direction2?, spacing2?, count2? } or { type: "circular", axis, origin?, angle?, count }: those do not follow.
- { op: "pin", instance | instances, version: "current" | <point> }: a part instance stays as its part studio is now
  (or was at that point of its history: a number), whatever is changed there later; cad_get_assembly shows it as
  pinned. version: "latest" lets it follow the part studio again. Parts only.
- { op: "edit_in_context", instance }: the part's own part studio gets an Assembly context feature: the other parts
  stand around it as reference geometry (pick their faces to sketch on, extrude up to, project), placed as they
  stand now; again updates them. The edit goes to the part studio; undo_changes takes it back.
- { op: "configure", input: "Variant", options: ["Basic", "Pro"], set?: { "Pro": { "Lid.suppressed": true, "Bracket.configuration":
  "Size=Large", "Hinge.offset": 2 } } }: configurations of the assembly itself: a list of options (kind: "checkbox" for
  an on/off one), and what each sets: an instance left out, the configuration of its part, a number of a mate. A cell
  set to null shows the assembly's own value again. default, rename, remove_option and delete: true change the input.
- cad_get_assembly, cad_get_bom, cad_check, cad_export and cad_render_view take configuration: one of the assembly's
  own ("Variant=Pro"); insert takes one for the part or sub-assembly it places. cad_edit_assembly takes atomic: true to
  refuse a call that leaves a mate in conflict.
- explode also takes steps: [{ instances, move?: [dx, dy, dz], turn?: { axis, angle, about? }, name? }], in order, and
  lines (explode lines; true). { op: "explode", exploded_view: <name>, steps } changes one.
- A position keeps the mate values with the placements and is reached by driving the mates to them.
  { op: "position", position, values: { <mate>: <number> | { <key>: <number> } } } edits its table.
- { op: "move", instance, origin: true, align? }: to the assembly's origin (align: also along its axes).
- { op: "display", name, hidden?, transparent?, isolated? } keeps a display state (lists of instances). A person applies
  it to their own view: it hides nothing for anyone else (hide writes the document and hides for everyone).
  { op: "view", name, camera: { position, target, up?, ortho? }, section?: { origin, normal }, display?, exploded_view? }
  keeps a named view. rename and delete take display, view and connector too.
- { op: "properties", instance, part_number?, description?, vendor?, revision?, state?, exclude? }: the properties of the
  PART the instance shows, written to its part studio so every assembly sees them ("" takes one away; exclude leaves the
  part out of bills of materials). cad_get_bom shows them; view: "flattened" lists every part once.
- A revolute or cylindrical mate whose limits are wider than a turn (angleMin: -720, angleMax: 720) counts its angle
  through whole turns: drive it to 500 and it is at 500, and it stops at its ends.
- cad_get_assembly { mass: true } adds volume, area, mass, centre of mass, the inertia tensor about it and the
  principal axes of the whole assembly (sub-assemblies included; from the tessellation).
Everything is named by its name, its id, or "$ref" of an earlier edit in the same call.

## Connectors
A mate joins a connector on instance a to one on instance b. A connector is geometry of the part:
{ instance, face: <name or pick> }, { instance, edge: … } or { instance, vertex: … }, with flip: true to turn its axis
round, or { instance, faces: [<face>, <face>] }: the plane half-way between two faces of the instance (the two walls of
a slot, the two sides of a tab), which a width mate needs on both sides and any other mate may use. Picks are as everywhere (cad_reference topic "references"), on the instance where it stands in the assembly:
{ instance: "Lid", face: "bottom" }, { instance: "Pin", face: { type: "cylinder" } },
{ instance: "Box", face: { hole: true, diameter: 4, nearest: [10, 5, 20] } }.
What each gives: a flat face, its centre with the axis along its outward normal; a cylinder (a hole or a shaft), the
middle of its axis; a circular edge, its centre with the axis through it (the rim of a hole: the usual seat of a
screw head); a straight edge, its midpoint; a vertex, the point.
The mate brings b's connector onto a's: same origin, axes along each other. When both are flat faces b is flipped so
the faces MEET, unless you give flip yourself. params.offset (mm) moves b along the axis, params.rotation (degrees)
turns it about the axis, params.reorient (0 to 3) gives it quarter turns. If a part lands the wrong way round, set
flip on one end or a rotation; look with cad_render_view.

## Mate types
${mateTypesText(MATES, fieldDoc)}
limits: true with <value>Min and <value>Max (for example angleMin: 0, angleMax: 110) stops a motion at both ends.

## What the result says
solve.freedoms is the number of freedoms the whole assembly is left (0: nothing can move; a hinged lid leaves 1).
Each instance says its own; each mate its state (ok, conflict, error) and its values. A conflict means the mates
ask for the impossible: its message names the mates it cannot hold together with (or says that both parts are fixed,
or that the mate cannot hold even alone); remove or change one of them. Relations, groups, patterns, folders,
positions and exploded_views are listed when the assembly has any. cad_render_view { drive: { mate, values: [0, 45,
90] } } shows a motion (explode pushes the parts apart in every cell); cad_check finds parts that overlap, the parts
inside a sub-assembly too. A standard nut's bore is its screw's nominal diameter, so a bolted joint is no clash.
An assembly cannot be placed in one of its own sub-assemblies: the insert is refused, in a dry run too.

## A hinge in one call
{ "edits": [
  { "op": "insert", "part": "Box.jpart", "ref": "box", "fixed": true },
  { "op": "insert", "part": "Lid.jpart", "ref": "lid" },
  { "op": "mate", "type": "revolute", "name": "Hinge", "a": { "instance": "$box", "face": { "hole": true, "diameter": 3 } }, "b": { "instance": "$lid", "face": { "hole": true, "diameter": 3 } }, "params": { "limits": true, "angleMin": 0, "angleMax": 110 } },
  { "op": "insert", "standard": "M3x10 socket head", "ref": "screw" },
  { "op": "mate", "type": "fastened", "a": { "instance": "$box", "edge": { "type": "circle", "diameter": 3.4, "nearest": [5, 5, 20] } }, "b": { "instance": "$screw", "edge": { "type": "circle", "nearest": [0, 0, 0] } } }
] }
`);

export const ASSEMBLY_TOOLS: McpDomainTools = {
  domain: "assembly",
  tools: {
    cad_create_assembly: createAssembly,
    cad_get_assembly: getAssembly,
    cad_edit_assembly: editAssembly,
    cad_search_models: searchTool,
    cad_get_bom: getBom,
  },
  undo,
  sweep(idleMs: number): void {
    const now = Date.now();
    for (const [id, a] of open) if (now - a.lastUsed > idleMs) { a.close(); open.delete(id); }
  },
};
