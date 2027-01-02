// mcp/host.ts — the mechanical domain's tools for an AI assistant (the cad_ tools of the MCP endpoint), as the
// table the headless tool host takes (web/platform/mcp/host.ts).  The catalog entries are mcp/tools.json.
//
// A part studio is opened here exactly as a browser tab opens it: an ItemDocSession on the collaboration socket,
// acting as the person.  An edit is planned from the feature registry (mcp/model.ts), committed through the
// session (so everyone in the document sees it, and it lands in the journal like anyone's edit), and then the
// model is rebuilt by the same regeneration engine the browser's worker runs, on the same OpenCascade build, so
// the assistant is told what the people in the document see: which features failed and why, the bodies, their
// volume.  One kernel serves every document this process has open; each document keeps its own engine (its
// cache of what every feature built).
//
// The tools that look at, check and export "what is there" (cad_render_view, cad_describe, cad_check,
// cad_measure, cad_find_geometry, cad_export) work on a SCENE: named parts with a tessellation, the kernel's
// shape and a placement.  A part studio's scene is its bodies; another kind of document brings its own with
// `addSceneKind` (an assembly's is its instances as placed, assembly/mcp/host.ts), and those tools then work on
// it unchanged.
/* eslint-disable @typescript-eslint/no-explicit-any */
import { McpToolError, type McpDocEntry, type McpDomainTools, type McpProject, type McpReply, type McpRequest } from "../../../platform/mcp/host";
import { applyChanges, newId, newItemDoc, parseItemDoc, serializeItemDoc, type Item, type ItemChange, type ItemDoc, type JsonObject } from "../../../shared/itemdoc/itemdoc";
import { ItemDocSession } from "../../../shared/itemdoc/sync";
import { undoOfMove } from "../../pcb/exports/board-move";
import { BOARD_FEATURE_TYPE, BoardFeed, loneBoard } from "../board/feed";
import { builtBoards } from "../board/placement";
import type { BoardReader } from "../board/model";
import { meant, type Aimed } from "../boardmove/place";
import { describeAim } from "../boardmove/words";
import { looksOf } from "../document/appearance-items";
import { PART_STUDIO_KIND, featuresOf, newPartStudioText } from "../document/format";
import { setParams } from "../document/edits";
import { choiceKey, choiceLabel, configurationsJson, hasConfigurations, parseChoice, type ConfigChoice, type ConfigColumn } from "../document/configurations";
import { DerivedFeed } from "../document/derived-sources";
import { studioInputs } from "../document/inputs";
import { projectVariablesJson } from "../document/project-variables";
import { bindProjectVariables, localVariablesOf, projectVariablesOf, sketchesFollow } from "../document/variables";
import { SHELL_DOC_TYPE, SHELL_KIND } from "../../../platform/doctabs/elements";
import { densities, materialOf } from "../document/mass-materials";
import { partNamesOf } from "../document/part-items";
import { FEATURES, SERVICES, RegenEngine, resolveRef, type Kernel, type RegenResult } from "../kernel/index";
import { loadKernel } from "../kernel/load";
import { exactBox } from "../kernel/tessellate";
import { faceOutline, sketchDrawing, writeDxf, writeSvg } from "../kernel/ops/exchange-2d";
import { RESOLUTIONS, meshOf, triangleCount, write3mf, writeGlb, writeObj, writeStlAscii, writeStlBinary, type MeshPart, type MeshResolution } from "../kernel/ops/exchange-mesh";
import { meshFormat, readMeshFile, type MeshFormat } from "../kernel/ops/exchange-meshread";
import { MAX_FACETS } from "../kernel/ops/exchange-meshsolid";
import { UNIT_MM, writeBrep, writeStep, type ExportPart, type LengthUnit } from "../kernel/ops/exchange-step";
import type { BodyMesh, DatumView, FeatureInput, SketchView } from "../kernel/protocol";
import { measuredChanges, type MeasuredValue } from "../features/_cf-geo-measured";
import type { BodyTopo, ModelState, Shape } from "../kernel/types";
import { brepOf, placed } from "../services/_measure-kernel";
import type { SketchData } from "../sketch/format";
import { loadSolver } from "../sketch/solver/load";
import type { SketchSolver } from "../sketch/solver/solve";
import { catalogText, featureCatalog } from "./catalog";
import { MoveError, planBoardMove, type StandingBoard, type Target } from "./board-move";
import { bodyChanges, bodyStamp, datumJson, describeFeature, describePart, minThickness, placedBox, sketchAxes, sketchPlacement } from "./describe";
import { ANALYSIS_CHECKS, analysisChecks } from "./analysis-checks";
import { SIMULATION_CHECKS, simulationChecks } from "./simulation-check";
import { mechanicalOf, studiesOf, type Mechanical } from "../simulation/study";
import { applyRecorded, bodiesNamed, definitionFor, documentNamed, featureTypes, findBody, planStaged, resolvePending, treeOf, undoAlso, undoDocuments, variablesJson, type Followed, type KnownBody, type UndoAlso, type UndoDocuments, type UndoTarget } from "./model";
import { addReference, reference, referenceTopics } from "./reference";
import { VIEWS, encodePng, renderMeshes, renderSheet, type RenderOptions, type ViewName } from "./render";
import { PickError, SIDES, infoJson, pickGeometry, summarise, type GeoKind } from "./select";
import { sketchReport } from "./sketch";

declare const process: any;
declare function require(name: string): any;
const W = globalThis as any;

const DOC_TYPE = "part_studio";

// ---------------------------------------------------------------- the kernel

let kernelLoading: Promise<Kernel> | null = null;
export function kernel(): Promise<Kernel> {
  if (!kernelLoading) {
    kernelLoading = (async () => {
      const fs = require("node:fs"), path = require("node:path");
      // beside the Python runtime the server serves (scripts/build-python.mjs puts it there), or where KC_OCC_WASM says
      const dirs = [process.env.KC_OCC_WASM, process.env.KC_PYODIDE_DIR && path.join(process.env.KC_PYODIDE_DIR, "occ-kernel.wasm"), path.join(process.cwd(), "static", "dist", "pyodide", "occ-kernel.wasm")].filter(Boolean) as string[];
      const file = dirs.find((f) => fs.existsSync(f));
      if (!file) throw new McpToolError("The modelling kernel is not installed on this server (occ-kernel.wasm is missing from its runtime folder), so part studios cannot be rebuilt here. The feature list can still be read with cad_get_features.");
      // in Node the kernel's loader reads the file itself, from the path it is told
      return loadKernel({ wasmUrl: path.resolve(file) });
    })();
    kernelLoading.catch(() => { kernelLoading = null; });
  }
  return kernelLoading;
}

let solverLoading: Promise<SketchSolver | null> | null = null;
/** The sketch constraint solver, or null where it cannot start: sketches are then written without a freedom count. */
function solver(): Promise<SketchSolver | null> {
  if (!solverLoading) solverLoading = loadSolver().catch(() => null);
  return solverLoading;
}

// ---------------------------------------------------------------- the server, as the person

/** Who the process is acting for just now: an Import feature reads its file with it (kernel/ops/exchange-files.ts). */
let acting: { base: string; token: string } = { base: "", token: "" };
W.__junctionProjectFile = async (file: { docId: string }): Promise<Uint8Array | null> => {
  if (!acting.base) return null;
  const r = await W.fetch(`${acting.base}/api/docs/${encodeURIComponent(file.docId)}/content`, { headers: { authorization: `Bearer ${acting.token}` } });
  return r.ok ? new Uint8Array(await r.arrayBuffer()) : null;
};

/** One request to the server's own API with the person's token; the parsed JSON, or the text. */
export async function api(req: McpRequest, url: string, init: any = {}): Promise<any> {
  let r: any;
  try { r = await W.fetch(req.base + url, { ...init, headers: { ...(init.headers || {}), authorization: `Bearer ${req.token}` } }); }
  catch (e) { throw new McpToolError("The server could not be reached from the tool host. Try again."); }
  const text = await r.text(); let body: any = null; try { body = text ? JSON.parse(text) : null; } catch { body = text; }
  if (!r.ok) throw new McpToolError((body && (body.message || body.error)) || `The server refused (${r.status}).`);
  return body;
}

/**
 * Replace the parameters of a part studio's first feature of a type (another domain's tool bringing up to date
 * what it made: the board editor's enclosure).  False when the studio has no such feature; nothing is changed then.
 * Otherwise what takes the change back, for the caller's undo record ({ domain: "mechanical", inverse }).
 */
export async function setFeatureParamsByType(req: McpRequest, entry: McpDocEntry, featureType: string, params: JsonObject): Promise<false | { featureId: string; inverse: ItemChange[]; changes: number }> {
  const s = studioOf(req, entry), doc = await s.doc();
  const f = featuresOf(doc).find((x) => x.featureType === featureType);
  if (!f) return false;
  const { applied, inverse } = applyRecorded(doc, setParams(doc, f.id, params));
  if (applied.length) await s.commit(applied);
  return { featureId: f.id, inverse, changes: applied.length };
}

/** Add a document to the project with its first content; returns its entry (also added to the request's project). */
export async function createDocument(req: McpRequest, p: McpProject, path: string, content: string | Uint8Array, docType: string): Promise<McpDocEntry> {
  const made = await api(req, `/api/projects/${p.projectId}/docs`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ path }) });
  await api(req, `/api/docs/${made.docId}/snapshots?seq=0`, { method: "POST", headers: { "content-type": "application/octet-stream" }, body: content });
  const entry = { docId: made.docId, path: made.path || path, docType: made.docType || docType };
  if (!p.docs.some((d) => d.docId === entry.docId)) p.docs.push(entry);
  return entry;
}

/** A name a document can have, and the path that is free for it. */
export function freePath(p: McpProject, name: unknown, ext: string, fallback: string): string {
  let stem = typeof name === "string" ? name.trim().replace(new RegExp(`\\${ext}$`, "i"), "") : "";
  if (/[\\/:*?"<>|]/.test(stem)) throw new McpToolError("The name cannot contain / \\ : * ? \" < > |.");
  const taken = new Set(p.docs.map((d) => d.path.toLowerCase()));
  if (!stem) { for (let n = 1; ; n++) if (!taken.has(`${fallback} ${n}${ext}`.toLowerCase())) { stem = `${fallback} ${n}`; break; } }
  const path = `${stem}${ext}`;
  if (taken.has(path.toLowerCase())) throw new McpToolError(`${p.name} already has a document called ${path}. Use it, or choose another name.`);
  return path;
}

// ---------------------------------------------------------------- documents

/** The collaboration socket, saying it is an assistant: the people in the document see who is editing. */
function agentSocket(agent: () => string): typeof WebSocket {
  return class {
    private ws: any;
    onopen: any = null; onclose: any = null; onmessage: any = null; onerror: any = null;
    constructor(url: string) {
      this.ws = new W.WebSocket(url);
      this.ws.onopen = (e: any) => this.onopen && this.onopen(e);
      this.ws.onclose = (e: any) => this.onclose && this.onclose(e);
      this.ws.onmessage = (e: any) => this.onmessage && this.onmessage(e);
      this.ws.onerror = (e: any) => this.onerror && this.onerror(e);
    }
    get readyState(): number { return this.ws.readyState; }
    send(data: string): void {
      if (typeof data === "string" && data.startsWith("{\"type\":\"hello\"")) { const m = JSON.parse(data); m.client = "mcp"; m.agent = agent(); data = JSON.stringify(m); }
      this.ws.send(data);
    }
    close(): void { this.ws.close(); }
  } as unknown as typeof WebSocket;
}

/** An item document (a part studio, an assembly) joined over the collaboration socket, as the person. */
export class OpenDoc {
  readonly session: ItemDocSession;
  lastUsed = Date.now();
  conn: { base: string; token: string; agent: string };
  private loaded: Promise<void>;
  private failed = "";

  constructor(readonly entry: McpDocEntry, req: McpRequest, kind: string) {
    this.conn = { base: req.base, token: req.token, agent: req.agent };
    let ok!: () => void;
    this.loaded = new Promise<void>((resolve) => { ok = resolve; });
    this.session = new ItemDocSession({
      docId: entry.docId, signedIn: true, expectKind: kind,
      onChange: (ids) => { if (ids === null) ok(); },
      onStatus: (s) => { if (s.state === "error") { this.failed = s.text; ok(); } },
      socketUrl: req.base.replace(/^http/, "ws") + "/ws",
      fetchTicket: async () => this.conn.token,
      WebSocketImpl: this.socket(),
    });
    this.session.start();
  }
  protected socket(): typeof WebSocket { return agentSocket(() => this.conn.agent || "AI assistant"); }

  async doc(): Promise<ItemDoc> {
    await Promise.race([this.loaded, new Promise((r) => setTimeout(r, 20000))]);
    if (this.failed) throw new McpToolError(`${this.entry.path} could not be opened: ${this.failed}.`);
    if (!this.session.doc) throw new McpToolError(`${this.entry.path} could not be opened in time. Try again.`);
    return this.session.doc;
  }

  /** Commit and wait until the server has taken it. */
  async commit(changes: ItemChange[]): Promise<void> {
    if (!this.session.status.canEdit) throw new McpToolError(`This person cannot edit ${this.entry.path}.`);
    if (!this.session.commit(changes, { undoable: false })) return;
    const until = Date.now() + 15000;
    while (this.session.unsaved && Date.now() < until) await new Promise((r) => setTimeout(r, 15));
    if (this.session.unsaved) throw new McpToolError("The edit was made but the server has not confirmed it yet. Read the document again before changing more.");
  }

  close(): void { this.session.close(); }
}

export interface Built { k: Kernel; engine: RegenEngine; result: RegenResult }

/**
 * How long one call may spend rebuilding.  A client gives a tool call about a minute; a model that takes longer
 * (modelled threads) used to end as "timed out, outcome unknown".  A rebuild now stops BEFORE that, between two
 * features, keeps what it built (the engine's cache) and says so, so the next call goes on from there.
 */
const REBUILD_BUDGET_MS = Math.max(5000, Number(process.env.KC_MCP_REBUILD_BUDGET_MS) || 40000);
const started = new WeakMap<object, number>();
/** When the call of this request must stop rebuilding (counted from its first use of a document). */
export function deadlineOf(req: McpRequest): number {
  let t = started.get(req);
  if (t === undefined) { t = Date.now(); started.set(req, t); }
  return t + REBUILD_BUDGET_MS;
}

/** A rebuild stopped by the call's time budget: what was built so far is kept. */
export class RebuildPending extends McpToolError {
  constructor(readonly built: number, readonly total: number, readonly path: string) {
    super(`${path} takes longer to rebuild than one call may run: ${built} of ${total} features are built so far and are kept. Call again and it goes on from there (cad_get_features { compact: true } is the cheapest way to wait).`);
    this.name = "McpToolError";
  }
}

/**
 * The meshes an engine's last models were given, by body revision, the longest unused first.  A revision is given
 * out once, when a feature makes or changes a body, so a body that still has the revision it had is the same body
 * and its mesh still holds (what a browser tab goes by, kernel/client.ts).  One edit asks for the model five or
 * six times (as it is, as planned, as saved), and meshing every body of it anew each time was most of what an edit
 * of a long part studio cost.  Besides the bodies of the model as it is, a few more are kept (a dry run goes from
 * the model as it is to the planned one, and the next call comes back), and never more than KEEP_MESH_BYTES of them.
 */
const lastMeshes = new WeakMap<RegenEngine, Map<number, BodyMesh>>();
const KEEP_MESH_BYTES = 64 * 1024 * 1024, KEEP_MESHES = 6;
const meshBytes = (m: BodyMesh): number => m.positions.byteLength + m.normals.byteLength + m.indices.byteLength + m.edges.positions.byteLength + m.vertices.positions.byteLength;

/**
 * Rebuild with a time limit: `engine.regenerate` calls `progress` before each feature it evaluates, and a
 * progress that throws stops it there with every feature built so far still cached.  Every body of the result
 * has its mesh; only the bodies whose mesh is not at hand are meshed for it.
 */
export async function regenerateUntil(engine: RegenEngine, features: readonly FeatureInput[], rollback: number, deadline: number, path = "The part studio"): Promise<RegenResult> {
  let kept = lastMeshes.get(engine);
  if (!kept) { kept = new Map(); lastMeshes.set(engine, kept); }
  const had = new Map(kept);
  const result = await engine.regenerate(features, rollback, Array.from(had.keys()), deadline ? (i) => { if (Date.now() > deadline) throw new RebuildPending(i, Math.min(rollback, features.length), path); } : undefined);
  for (const b of result.bodies) {
    if (!b.mesh) b.mesh = had.get(b.rev);
    if (b.mesh) { kept.delete(b.rev); kept.set(b.rev, b.mesh); }
  }
  let bytes = 0, count = 0;
  for (const [rev, mesh] of Array.from(kept).reverse()) if (++count > result.bodies.length + KEEP_MESHES || (bytes += meshBytes(mesh)) > KEEP_MESH_BYTES) kept.delete(rev);
  return result;
}

// ---------------------------------------------------------------- the project's own document (project variables)

const projectDocs = new Map<string, OpenDoc>();
type Conn = { base: string; token: string; agent: string };
/** The items of the project's own document (project.jproj): its variables are among them.  None when the project has no such document. */
export async function projectItemsOf(conn: Conn, docs: readonly McpDocEntry[]): Promise<Item[]> {
  const entry = docs.find((d) => d.docType === SHELL_DOC_TYPE);
  if (!entry) return [];
  let d = projectDocs.get(entry.docId);
  if (!d) { d = new OpenDoc(entry, conn as unknown as McpRequest, SHELL_KIND); projectDocs.set(entry.docId, d); }
  d.conn = conn; d.lastUsed = Date.now();
  try { return Array.from((await d.doc()).items.values()); } catch (e) { projectDocs.delete(entry.docId); d.close(); return []; }
}
/** Change the project's own document (it is made first when the project has none yet). */
async function commitProject(req: McpRequest, p: McpProject, changes: ItemChange[]): Promise<UndoAlso | null> {
  let entry = p.docs.find((d) => d.docType === SHELL_DOC_TYPE);
  if (!entry) {
    const made = await api(req, `/api/projects/${p.projectId}/shell`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    entry = { docId: made.docId, path: "project.jproj", docType: SHELL_DOC_TYPE };
    p.docs.push(entry);
  }
  await projectItemsOf({ base: req.base, token: req.token, agent: req.agent }, p.docs);
  const d = projectDocs.get(entry.docId);
  if (!d) throw new McpToolError("The project's own document could not be opened, so its variables were not changed.");
  // what takes the edit back goes into the call's record, so its change_id undoes the project's variables too
  const { applied, inverse } = applyRecorded(await d.doc(), changes);
  if (!applied.length) return null;
  await d.commit(applied);
  return { docId: entry.docId, inverse };
}

/** A document a recorded change also wrote besides its own: the project's own document or a part studio, open to be changed. */
async function alsoDoc(req: McpRequest, docId: string): Promise<UndoTarget | null> {
  const p = needProject(req), entry = p.docs.find((d) => d.docId === docId);
  if (!entry) return null;
  if (entry.docType === SHELL_DOC_TYPE) { await projectItemsOf({ base: req.base, token: req.token, agent: req.agent }, p.docs); return projectDocs.get(docId) || null; }
  return entry.docType === DOC_TYPE ? studioOf(req, entry) : null;
}

export class OpenStudio extends OpenDoc {
  engine: RegenEngine | null = null;
  /** the configuration the call in hand names (cad_get_bodies { configuration: "Size=Large" }); undefined: the default one */
  wanted: unknown = undefined;
  /** engines of the configurations assembly instances use, by their key, most recently used last */
  private readonly variants = new Map<string, RegenEngine>();
  /** the part studios its Derived features follow, read over the same socket route (document/derived-sources.ts) */
  private readonly derived: DerivedFeed;
  /** when the call in hand must stop rebuilding (0: no limit); `studioOf` sets it from the request */
  deadline = 0;
  /** the boards of the studio's Board features, read over the same socket route (board/feed.ts) */
  private readonly boards: BoardFeed;
  /** the project's documents as the call in hand has them: a Board feature's board is looked up among them */
  projectDocs: readonly McpDocEntry[];
  /**
   * An input filter before the boards': a Board feature's board given by its path or name (the document stores an
   * id) is found, and one that is no board of this project (deleted, mistyped) is built without a board, so that
   * nothing waits on the socket for a document that cannot be read.
   */
  private readonly ownBoards = (inputs: FeatureInput[]): FeatureInput[] => inputs.map((f) => {
    const board = f.type === BOARD_FEATURE_TYPE ? f.params.board : null;
    if (typeof board !== "string" || !board || this.projectDocs.some((d) => d.docId === board && d.docType === "kicad_pcb")) return f;
    const hit = documentNamed(this.projectDocs, ["kicad_pcb"], board);
    return { ...f, params: { ...f.params, board: "docId" in hit ? hit.docId : null } };
  });
  /** As for boards: a Derived feature's source given by its path or name is found; one that is no part studio of the project is built without. */
  private readonly ownSources = (inputs: FeatureInput[]): FeatureInput[] => inputs.map((f) => {
    const source = f.type === "derived" ? f.params.source : null;
    if (typeof source !== "string" || !source || this.projectDocs.some((d) => d.docId === source && d.docType === DOC_TYPE)) return f;
    const hit = documentNamed(this.projectDocs, [DOC_TYPE], source);
    return { ...f, params: { ...f.params, source: "docId" in hit ? hit.docId : null } };
  });
  private get filters(): ((inputs: FeatureInput[]) => FeatureInput[])[] { return [this.ownBoards, this.boards.filter, this.ownSources, this.derived.filter]; }

  /** The choice the call's `configuration` names in this document; the default one when it names none. */
  choiceOf(doc: ItemDoc): ConfigChoice {
    if (this.wanted === undefined || this.wanted === null || this.wanted === "") return {};
    const r = parseChoice(doc, this.wanted);
    if (r.errors.length) throw new McpToolError(`${this.entry.path}: ${r.errors.join(" ")}`);
    return r.choice;
  }
  /** The configuration the call names, in words, or undefined when it is the default one. */
  configurationLabel(doc: ItemDoc): string | undefined { const c = this.choiceOf(doc); return choiceKey(doc, c) ? choiceLabel(doc, c) : undefined; }
  /** The live document sees the project's variables as they are now (a planned copy keeps the ones its plan left it). */
  private async scope(doc: ItemDoc): Promise<void> {
    if (doc !== this.session.doc) return;
    bindProjectVariables(doc, projectVariablesOf(await projectItemsOf(this.conn, this.projectDocs)));
  }
  private async input(doc: ItemDoc, o: { features?: ReturnType<typeof featuresOf>; rollback?: number; configuration?: ConfigChoice } = {}): Promise<ReturnType<typeof studioInputs>> {
    await this.scope(doc);
    const { configuration, ...rest } = o;
    // sketches whose dimensions follow a variable or a configuration are solved as they are built
    const opts = { ...rest, filters: this.filters, configuration: configuration || this.choiceOf(doc), ...(sketchesFollow(doc) ? { solver: await solver() } : {}) };
    studioInputs(doc, opts);   // opens the boards and the source part studios it names
    await Promise.all([this.boards.settled(15000), this.derived.settled(15000)]);
    return studioInputs(doc, opts);
  }

  constructor(entry: McpDocEntry, req: McpRequest) {
    super(entry, req, PART_STUDIO_KIND);
    this.projectDocs = req.project ? req.project.docs : [];
    const socket = { socketUrl: req.base.replace(/^http/, "ws") + "/ws", fetchTicket: async () => this.conn.token, WebSocketImpl: this.socket() };
    this.boards = new BoardFeed({ signedIn: true, changed: () => {}, socket });
    this.derived = new DerivedFeed({
      self: entry.docId, signedIn: true, changed: () => {}, socket,
      nameOf: (id) => this.projectDocs.find((d) => d.docId === id)?.path || "a part studio that is not in the project",
      fetchAt: async (docId, seq) => {
        const r = await W.fetch(`${this.conn.base}/api/docs/${encodeURIComponent(docId)}/at/${seq}`, { headers: { authorization: `Bearer ${this.conn.token}` } });
        if (!r.ok) throw new Error(`the server answered ${r.status}`);
        const at = await r.json(), doc = parseItemDoc(at.file, PART_STUDIO_KIND);
        for (const op of at.ops || []) if (op.seq <= at.seq) applyChanges(doc, op.changes);
        return doc;
      },
    });
  }

  private readonly past = new Map<number, ItemDoc>();
  /**
   * This part studio as it was at a point of its history (`seq`: a sequence number of the document; "head":
   * where it is now), with the project's variables as they are now.  What an instance pinned to a version is
   * built from (`regen(doc, { at })`).  `head` is the document's latest sequence number.
   */
  async docAt(seq: number | "head"): Promise<{ doc: ItemDoc; seq: number; head: number }> {
    let r: any;
    try { r = await W.fetch(`${this.conn.base}/api/docs/${encodeURIComponent(this.entry.docId)}/at/${seq}`, { headers: { authorization: `Bearer ${this.conn.token}` } }); }
    catch (e) { throw new McpToolError("The server could not be reached from the tool host. Try again."); }
    if (!r.ok) throw new McpToolError(r.status === 404 || r.status === 400 ? `${this.entry.path} has no point ${seq} in its history (its history may have been trimmed that far back).` : `${this.entry.path} could not be read at ${seq} (the server answered ${r.status}).`);
    const at = await r.json();
    let doc = this.past.get(at.seq);
    if (!doc) {
      doc = parseItemDoc(at.file, PART_STUDIO_KIND);
      for (const op of at.ops || []) if (op.seq <= at.seq) applyChanges(doc, op.changes);
      this.past.set(at.seq, doc);
      while (this.past.size > 6) this.past.delete(this.past.keys().next().value as number);
    }
    bindProjectVariables(doc, projectVariablesOf(await projectItemsOf(this.conn, this.projectDocs)));
    return { doc, seq: at.seq, head: at.head };
  }

  /** Rebuild a document (the live one, or a planned one for a dry run) and say what came of it. */
  async regen(doc: ItemDoc, o: { configuration?: ConfigChoice; at?: number } = {}): Promise<Built> {
    const k = await kernel();
    if (!this.engine) this.engine = new RegenEngine(k, FEATURES);
    acting = { base: this.conn.base, token: this.conn.token };
    // as the studio's own page builds it (document/inputs.ts): the configuration, the project's and its own
    // variables, the Board features' boards and the Derived features' sources supplied
    const input = await this.input(doc, { configuration: o.configuration });
    // a configuration that an assembly instance uses keeps an engine of its own: its shapes stay while another
    // configuration of the same studio is built for the same picture.  A call's own choice uses the studio's engine.
    let engine = this.engine;
    // (the same for a point of the studio's history an instance is pinned to)
    const key = (o.configuration ? choiceKey(doc, o.configuration) : "") + (o.at ? `@@${o.at}` : "");
    if (key) {
      engine = this.variants.get(key) || new RegenEngine(k, FEATURES);
      this.variants.delete(key); this.variants.set(key, engine);
      while (this.variants.size > 8) { const old = this.variants.keys().next().value as string; this.variants.get(old)!.dispose(); this.variants.delete(old); }
    }
    const result = await regenerateUntil(engine, input.features, input.rollback, this.deadline, this.entry.path);
    return { k, engine, result };
  }

  /** Whether the model of a document is at hand, so that `regen` has nothing to build. */
  async built(doc: ItemDoc): Promise<boolean> {
    if (!this.engine) return false;
    const input = await this.input(doc), upTo = input.features.slice(0, input.rollback);
    return this.engine.built(upTo) === upTo.length;
  }

  /** A feature list of this studio as the worker's input, the boards its Board features name supplied (what `regen` builds from). */
  async inputs(doc: ItemDoc, o: { features?: ReturnType<typeof featuresOf>; rollback?: number } = {}): Promise<ReturnType<typeof studioInputs>> {
    return this.input(doc, o);
  }

  /** The boards that stand in the model as built, each with its place: what a part can be moved on (board-move.ts). */
  standing(doc: ItemDoc, b: Built): StandingBoard[] {
    const placed = builtBoards(b.engine.state);
    return featuresOf(doc).flatMap((f): StandingBoard[] => {
      const at = f.featureType === BOARD_FEATURE_TYPE && b.engine.state.bodies.some((x) => x.createdBy === f.id) ? placed[f.id] : undefined;
      const [input] = at ? this.ownBoards([{ id: f.id, type: f.featureType, name: f.name, suppressed: false, params: f.params }]) : [];
      const entry = input && this.projectDocs.find((d) => d.docId === input.params.board), reader = entry && this.boards.reader(entry.docId);
      if (!at || !entry || !reader) return [];
      const o = f.params.origin as unknown, origin: [number, number] = Array.isArray(o) && typeof o[0] === "number" && typeof o[1] === "number" ? [o[0], o[1]] : reader.centre();
      return [standingBoard(this.boards, reader, entry, { key: f.id, name: f.name, pose: { frame: at.frame, origin, thickness: at.thickness } })];
    });
  }

  override close(): void { super.close(); this.boards.close(); this.derived.close(); if (this.engine) this.engine.dispose(); this.engine = null; for (const e of this.variants.values()) e.dispose(); this.variants.clear(); }
}

const standingBoard = (feed: BoardFeed, reader: BoardReader, entry: McpDocEntry, at: Pick<StandingBoard, "key" | "name" | "pose">): StandingBoard => ({
  ...at, docId: entry.docId, path: entry.path, doc: () => reader.doc, readOnly: () => feed.readOnly(entry.docId), write: (changes) => feed.write(entry.docId, changes),
});

const open = new Map<string, OpenStudio>();

/**
 * A board of the project by itself, as an assembly places one: read live, and built into the solids a Board feature
 * makes (board/feed.ts `loneBoard`), so its faces have the names the editor's mates are stored with.
 */
export class OpenBoard {
  lastUsed = Date.now();
  conn: Conn;
  private readonly feed: BoardFeed;
  private engine: RegenEngine | null = null;
  constructor(readonly entry: McpDocEntry, req: McpRequest) {
    this.conn = { base: req.base, token: req.token, agent: req.agent };
    this.feed = new BoardFeed({ signedIn: true, changed: () => {}, socket: { socketUrl: req.base.replace(/^http/, "ws") + "/ws", fetchTicket: async () => this.conn.token, WebSocketImpl: agentSocket(() => this.conn.agent || "AI assistant") } });
  }
  async build(deadline: number): Promise<Built> {
    const lone = loneBoard(this.entry.docId);
    this.feed.filter([lone]);   // opens it
    await this.feed.settled(15000);
    if (!this.feed.reader(this.entry.docId)) throw new McpToolError(`${this.entry.path} could not be read. Try again.`);
    const k = await kernel();
    if (!this.engine) this.engine = new RegenEngine(k, FEATURES);
    const result = await regenerateUntil(this.engine, this.feed.filter([lone]), 1, deadline, this.entry.path), r = result.features[0];
    if (r && r.status === "error") throw new McpToolError(`${this.entry.path}: ${r.message || "the board could not be built"}`);
    return { k, engine: this.engine, result };
  }
  /** The board where an instance of it stands (`frame`: the instance's own axes). */
  standing(at: Pick<StandingBoard, "key" | "name"> & { frame: StandingBoard["pose"]["frame"] }): StandingBoard | null {
    const reader = this.feed.reader(this.entry.docId);
    return reader && standingBoard(this.feed, reader, this.entry, { key: at.key, name: at.name, pose: { frame: at.frame, origin: [0, 0], thickness: reader.thickness } });
  }
  close(): void { this.feed.close(); if (this.engine) this.engine.dispose(); this.engine = null; }
}
const openBoards = new Map<string, OpenBoard>();
/** The open board of a document entry (opened on first use, kept while it is used). */
export function boardOf(req: McpRequest, entry: McpDocEntry): OpenBoard {
  let b = openBoards.get(entry.docId);
  if (!b) { b = new OpenBoard(entry, req); openBoards.set(entry.docId, b); }
  b.conn = { base: req.base, token: req.token, agent: req.agent }; b.lastUsed = Date.now();
  return b;
}

export function needProject(req: McpRequest): McpProject { if (!req.project) throw new McpToolError("This tool needs a project."); return req.project; }
export function needWrite(req: McpRequest, p: McpProject): void {
  if (!req.canWrite) throw new McpToolError("This connection was allowed to read only.");
  if (p.role !== "editor") throw new McpToolError(`This person can only view "${p.name}". To change it they need the owner to give them the editor role.`);
}
const baseName = (p: string) => p.split("/").pop() || p;

/** A document of the project by what an assistant calls it: its path, its id, its file name, or the name without the extension. */
export function findDocument(p: McpProject, name: unknown, types: readonly string[], what: string, none: string): McpDocEntry {
  const docs = p.docs.filter((d) => types.includes(d.docType));
  const listed = () => docs.map((d) => d.path).join(", ") || none;
  if (typeof name !== "string" || !name.trim()) {
    if (docs.length === 1) return docs[0];
    throw new McpToolError(`Say which ${what} (document): ${listed()}.`);
  }
  const q = name.trim().toLowerCase(), stem = (s: string) => s.replace(/\.(jpart|jasm|kicad_pcb)$/, "");
  const exact = docs.find((d) => d.path.toLowerCase() === q) || docs.find((d) => d.docId === q) || docs.find((d) => baseName(d.path).toLowerCase() === q);
  if (exact) return exact;
  const loose = docs.filter((d) => stem(baseName(d.path).toLowerCase()) === stem(q));
  if (loose.length === 1) return loose[0];
  if (loose.length > 1) throw new McpToolError(`"${name}" could be ${loose.map((d) => d.path).join(" or ")}. Give the path with its extension.`);
  throw new McpToolError(`There is no ${what} "${name}" in ${p.name}. There ${docs.length === 1 ? "is" : "are"}: ${listed()}.`);
}

const NO_STUDIO = "(none; cad_create_part_studio makes one)";
function findStudio(p: McpProject, name: unknown): McpDocEntry { return findDocument(p, name, [DOC_TYPE], "part studio", NO_STUDIO); }

/** The open part studio of a document entry (opened on first use, kept while it is used). */
export function studioOf(req: McpRequest, entry: McpDocEntry): OpenStudio {
  let s = open.get(entry.docId);
  if (!s) { s = new OpenStudio(entry, req); open.set(entry.docId, s); }
  s.conn = { base: req.base, token: req.token, agent: req.agent }; s.lastUsed = Date.now();
  if (req.project) s.projectDocs = req.project.docs;
  s.deadline = deadlineOf(req);
  s.wanted = undefined;
  return s;
}
/** The part studio a call names, in the configuration it names (`configuration`; none: the default one). */
export async function studio(req: McpRequest): Promise<OpenStudio> { const s = studioOf(req, findStudio(needProject(req), req.args && req.args.document)); s.wanted = req.args && req.args.configuration; return s; }

// ---------------------------------------------------------------- what the kernel says

const round = (v: number, digits = 4): number => { const m = Math.pow(10, digits); return Math.round(v * m) / m; };

/** Run one of the kernel's services (kernel/service.ts) on a studio's model as last built. */
export async function service(b: Built, name: string, args: any): Promise<any> {
  const svc = SERVICES.find((s) => s.name === name);
  if (!svc) throw new McpToolError(`This server's kernel has no "${name}" service.`);
  const k = b.k, mine: { delete(): void }[] = []; k.scope = mine;
  try { return await svc.run({ oc: k.oc, k, state: b.engine.state, fail: (t) => new McpToolError(t), before: (id) => b.engine.before(id) }, args); }
  catch (e) { if (e instanceof McpToolError) throw e; throw new McpToolError(e instanceof Error && e.message ? e.message : k.describe(e)); }
  finally { k.scope = null; for (const o of mine.reverse()) { try { o.delete(); } catch (x) { /* gone */ } } }
}

/** The bodies as an edit may name them, with the meshes picks are resolved on. */
function knownBodies(doc: ItemDoc, b: Built): KnownBody[] {
  const names = partNamesOf(doc);
  return b.engine.state.bodies.map((x) => ({ id: x.id, name: names[x.id] || x.name, createdBy: x.createdBy, mesh: b.result.bodies.find((r) => r.id === x.id)?.mesh }));
}

function bodiesOf(doc: ItemDoc, b: Built, o: { names?: boolean; brief?: boolean; only?: ReadonlySet<string> } = {}, mass?: any): any[] {
  const names = partNamesOf(doc);
  const parts: any[] = (mass && mass.parts) || [];
  return b.engine.state.bodies.filter((body) => !o.only || o.only.has(body.id)).map((body) => {
    const out: any = { id: body.id, name: names[body.id] || body.name, created_by: body.createdBy, ...(body.sheet ? { surface: true } : {}), ...(body.reference ? { reference: true } : {}) };
    const mesh = b.result.bodies.find((x) => x.id === body.id)?.mesh;
    if (mesh) out.bbox_mm = { min: [0, 1, 2].map((i) => round(mesh.bbox[i])), max: [3, 4, 5].map((i) => round(mesh.bbox[i])) };
    const m = parts.find((x) => x.id === body.id);
    if (m) {
      out.volume_mm3 = round(m.volume, 3);
      // a surface has no volume, so no centre of mass: the middle of its box stands in for where it is
      if (!o.brief) { out.area_mm2 = round(m.area, 3); if (!body.sheet || m.volume > 1e-9) out.centre_of_mass = (m.centre as number[]).map((v) => round(v)); else if (mesh) out.centre = [0, 1, 2].map((i) => round((mesh.bbox[i] + mesh.bbox[i + 3]) / 2)); }
      const mat = materialOf(doc, body.id);
      if (mat) { out.material = mat.name; if (typeof m.mass === "number") out.mass_g = round(m.mass * 1000, 3); }
    } else if (!mass) out.mass_properties = "not available";
    if (o.brief) return out;
    out.faces = body.topo.faces.length; out.edges = body.topo.edges.length;
    if (o.names) { out.face_names = body.topo.faces.map((f) => f.name); out.edge_names = body.topo.edges.map((f) => f.name); }
    return out;
  });
}

async function massOf(doc: ItemDoc, b: Built, only?: ReadonlySet<string>): Promise<any> {
  if (only && !only.size) return { parts: [] };
  try { return await service(b, "mass-properties", { bodies: only ? Array.from(only) : null, density: densities(doc) }); } catch (e) { return null; }
}

/** What an edit's result compares to say which bodies it changed: each body's stamp, by id. */
function bodyStamps(doc: ItemDoc, b: Built): Map<string, { stamp: string; name: string }> {
  const names = partNamesOf(doc), looks = looksOf(doc), out = new Map<string, { stamp: string; name: string }>();
  for (const body of b.engine.state.bodies) {
    const name = names[body.id] || body.name;
    out.set(body.id, { name, stamp: bodyStamp(b.result.bodies.find((x) => x.id === body.id)?.mesh, `${name}|${materialOf(doc, body.id)?.name || ""}|${looks[body.id]?.color || ""}`) });
  }
  return out;
}

/**
 * Keep only the asked keys of each row of a list (`fields`), so a big read costs what is needed of it.  The row's
 * name always stays.  A key no row has is refused with the keys there are.
 */
export function pickFields(rows: any[], fields: unknown, what: string, sometimes: readonly string[] = []): any[] {
  if (fields === undefined || fields === null) return rows;
  if (!Array.isArray(fields) || !fields.length || !fields.every((f) => typeof f === "string")) throw new McpToolError(`fields is a list of the keys to keep of each ${what}, for example ["name", "status"].`);
  // `sometimes`: keys a row has only when there is something to say (a feature's message), so asking for one is never wrong
  const known = new Set<string>(); for (const r of rows) for (const k of Object.keys(r)) known.add(k); for (const k of sometimes) known.add(k);
  const odd = (fields as string[]).filter((f) => rows.length && !known.has(f));
  if (odd.length) throw new McpToolError(`A ${what} has no ${odd.map((f) => `"${f}"`).join(", ")}. Its keys are: ${Array.from(known).join(", ")}.`);
  const keep = new Set<string>(["name", ...(fields as string[])]);
  return rows.map((r) => { const o: any = {}; for (const k of Object.keys(r)) if (keep.has(k)) o[k] = r[k]; return o; });
}

/** What to try when a feature fails with this message. */
export function hintFor(message: string, type: string): string {
  const m = message.toLowerCase();
  if (/no longer exists|was lost|is gone|not found|cannot be found/.test(m)) return "What it referred to is gone (a face removed upstream, or a sketch redrawn). Find the new face or edge with cad_find_geometry and set the reference again; a pick ({ kind, body, pick }) does it in one edit.";
  if (/choose a board|board has not been read/.test(m)) return "Set the feature's board parameter to a board of this project: its path as get_project lists it (a .kicad_pcb), or its id. Left out, the project's only board is used. If the board is named and still not read, it has no stored file yet or could not be opened: try again in a moment.";
  if (/image tool|holds the picture|no picture in it/.test(m)) return "Over MCP a picture goes into a sketch as a shape: { op: \"add\", type: \"sketch\", shapes: [{ type: \"image\", x, y, width, content: <a PNG as base64> }] }, then name that sketch in the feature's picture parameter.";
  if (/closed region|closed loop|no region|open/.test(m)) return "The sketch must enclose a region. cad_get_features { feature: <the sketch> } says how many regions it has; close the outline or use rectangle, circle or polygon.";
  if (/must be flat|not flat|planar/.test(m)) return "It needs a flat face: cad_find_geometry { kind: \"face\", pick: { type: \"plane\" } } lists them.";
  if (/(sketch|reference geometry|reference plane) (this feature uses|this sketch is on) is missing/.test(m)) return "The sketch or reference geometry it names is not there. Read the feature (cad_get_features { feature }): the reference's feature must be the id of a sketch, plane, axis, point or curve feature that is above this one, built and not suppressed. Set it again with { op: \"set\" }: the feature's exact name is accepted and stored as its id.";
  if (/suppressed|rolled|not built|comes after|above it/.test(m)) return "It uses a feature that is not built before it: unsuppress that feature, or move this one below it (op \"move\").";
  if (/nothing to (cut|remove)|does not (touch|meet|intersect)|no material|misses|outside/.test(m)) return "The tool does not meet the part. Try flip: true, check the depth, and look where the sketch is with cad_render_view.";
  if (/radius|too large|too big|too small|thickness/.test(m)) return "The size does not fit the geometry: try a smaller value (a fillet radius must be below the neighbouring face widths, a shell thickness below half the thinnest wall).";
  if (/broken|not sound|invalid|self-intersect/.test(m)) return "The result would not be a sound solid. Change the size, or build the shape another way (for instance two simpler features).";
  return `Read it with cad_get_features { feature } and compare with cad_feature_types { type: "${type}" }.`;
}

function problemsOf(doc: ItemDoc, result: RegenResult): string[] {
  const features = featuresOf(doc);
  return result.features.filter((r) => r.status === "error" || r.status === "warning").map((r) => {
    const f = features.find((x) => x.id === r.id);
    return `${f?.name || r.id}: ${r.status === "error" ? "failed" : "note"}: ${r.message || ""}` + (r.status === "error" ? ` Hint: ${hintFor(r.message || "", f?.featureType || "")}` : "");
  });
}

/** The exact length of a reference curve (its wire), or null where the kernel cannot say. */
function curveLength(k: Kernel, shape: unknown): number | null {
  if (!shape) return null;
  const oc = k.oc as any, g = new oc.GProp_GProps();
  try { oc.BRepGProp.LinearProperties(shape, g, false, false); const l = g.Mass(); return Number.isFinite(l) && l > 0 ? l : null; }
  catch (e) { return null; } finally { g.delete(); }
}

/** Reference geometry in a few words, for cad_describe. */
function datumLine(name: string, d: DatumView & { shape?: unknown }, k: Kernel): string {
  const j: any = datumJson(d as any, d.kind === "curve" ? curveLength(k, d.shape) : null), v = (x: number[]) => `[${x.join(", ")}]`;
  const what = j.kind === "plane" || j.kind === "mate connector" ? `${j.kind} at ${v(j.origin)}, normal ${v(j.normal)}`
    : j.kind === "axis" ? `axis through ${v(j.origin)} along ${v(j.direction)}`
    : j.kind === "point" ? `point at ${v(j.at)}`
    : `curve ${j.length} mm long` + (j.start ? `, from ${v(j.start)} to ${v(j.end)}${j.closed ? " (closed)" : ""}` : j.pieces ? ` in ${j.pieces.length} pieces` : "");
  return `${name}: ${what}` + (j.measured ? `; measured ${j.measured.variable} = ${j.measured.value} ${j.measured.unit}` : "");
}

/** What one feature made, beside its parameters: reference geometry, a sketch's place, its bodies, its table. */
async function madeBy(doc: ItemDoc, built: Built, f: { id: string; featureType: string }): Promise<any> {
  const out: any = {};
  const d = (built.engine.state.datums || {})[f.id] as (DatumView & { shape?: unknown }) | undefined;
  if (d) out.geometry = datumJson(d as any, d.kind === "curve" ? curveLength(built.k, d.shape) : null);
  const sk = built.result.sketches.find((x) => x.featureId === f.id);
  if (sk) out.placement = sketchPlacement(sk);
  const mine = new Set(built.engine.state.bodies.filter((b) => b.createdBy === f.id).map((b) => b.id));
  if (mine.size) out.bodies = bodiesOf(doc, built, { brief: true, only: mine }, mine.size <= 12 ? await massOf(doc, built, mine) : { parts: [] }).slice(0, 40).map((b) => { delete b.created_by; delete b.mass_properties; return b; });
  if (f.featureType === "frame-cut-list") {
    try {
      const r = await service(built, "frame-cut-list", {});
      const t = (r.tables || []).find((x: any) => x.feature === f.id);
      if (t) out.cut_list = (t.rows as any[]).map((row) => ({ item: row.item, qty: row.qty, description: row.description, kind: row.kind, length_mm: row.length, end_angles_deg: [row.angle1, row.angle2], end_cuts: [row.end1, row.end2], ...(row.mass ? { mass_kg: row.mass } : {}), ...(row.tag ? { tag: row.tag } : {}), bodies: row.bodies }));
      if (t && t.totals) out.cut_list_totals = { parts: t.totals.parts, members: t.totals.members, members_length_mm: t.totals.length, mass_kg: t.totals.mass };
    } catch (e) { /* the feature's own status says why there is none */ }
  }
  if (f.featureType.startsWith("sm-")) {
    try {
      const r = await service(built, "sm-flat-pattern", {});
      const models = (r.models || []) as any[], own = models.filter((m) => m.id === f.id);
      out.sheet_metal = (own.length ? own : models).map((m) => ({ model: m.name, thickness: m.thickness, bend_radius: m.radius, k_factor: m.k, finished: !!m.finished,
        flat_pieces: (m.pieces as any[]).map((p) => ({ name: p.name, size_mm: [round(p.bbox[2] - p.bbox[0], 3), round(p.bbox[3] - p.bbox[1], 3)], area_mm2: round(p.area, 3),
          bends: (p.bends as any[]).map((b) => ({ id: b.id, angle_deg: round(b.angle, 3), direction: b.up ? "up" : "down", radius: round(b.radius, 3), k_factor: b.k, allowance_mm: round(b.allowance, 4), deduction_mm: round(b.deduction, 4), length_mm: round(b.length, 3) })), ...(p.forms && p.forms.length ? { forms: p.forms.length } : {}), ...(p.overlap ? { overlaps_itself_mm2: round(p.overlap, 2) } : {}), ...(p.roll ? { rolled: p.roll } : {}) })) }));
    } catch (e) { /* no flat pattern (a model that cannot be unfolded): the feature's status stands */ }
  }
  return out;
}

interface ReportOptions {
  entities?: boolean; names?: boolean; compact?: boolean; only?: string; offset?: number; limit?: number; bodies?: boolean; brief?: boolean;
  /** an edit's result: the bodies as they were before it; only those it made or changed are listed, the rest counted */
  before?: ReadonlyMap<string, { stamp: string; name: string }>;
}

async function report(s: OpenStudio, doc: ItemDoc, o: ReportOptions = {}): Promise<any> {
  let built: Built;
  try { built = await s.regen(doc); }
  catch (e) { if (!(e instanceof McpToolError) || e instanceof RebuildPending) throw e; return { ...treeOf(doc, null, o), kernel: e.message }; }
  const errors = problemsOf(doc, built.result);
  const out: any = { ...treeOf(doc, built.result.features, o) };
  if (o.bodies !== false && o.before) {
    const now = bodyStamps(doc, built), diff = bodyChanges(o.before, Array.from(now.entries()).map(([id, b]) => ({ id, stamp: b.stamp })));
    const only = new Set(diff.changed);
    out.bodies = bodiesOf(doc, built, { names: !!o.names, brief: !!o.brief, only }, await massOf(doc, built, only));
    out.body_count = now.size;
    if (diff.removed.length) out.bodies_removed = diff.removed;
    if (diff.unchanged) out.bodies_note = `bodies lists what this call made or changed; ${diff.unchanged} other ${diff.unchanged === 1 ? "body is" : "bodies are"} as before (report: "full" lists every body).`;
  } else if (o.bodies !== false) out.bodies = bodiesOf(doc, built, { names: !!o.names, brief: !!o.brief }, await massOf(doc, built));
  out.problems = errors.length ? errors : undefined;
  out.rebuild_ms = built.result.ms;
  return out;
}

// ---------------------------------------------------------------- scenes: what the looking and checking tools work on

export interface ScenePart {
  /** what a `part` argument names it by: a body's id, an instance's id */
  id: string;
  name: string;
  /** the body's id in its own part studio (what a reference's `body` is) */
  body: string;
  mesh: BodyMesh;
  /** the kernel's shape, in its own space; null when this host cannot build it */
  shape: Shape | null;
  /** its faces, edges and vertices as the kernel has them, by name; absent when this host did not build it */
  topo?: BodyTopo;
  /** where it stands: the rows of a 3 x 4 matrix, or null for "as it is" */
  transform: number[] | null;
  /** parts that move as one (the pieces of one instance) share an owner: they are not checked against each other */
  owner: string;
  /** the colour a person gave the part (0xRRGGBB); without one the picture takes the next of its palette, so neighbours can be told apart */
  color?: number;
  /** g/cm3, when it has a material */
  density?: number | null;
  material?: string;
  /** the feature that made it, in a part studio */
  createdBy?: string;
  /** stiffness and strength, for a structural study (simulation/study.ts); absent: looked up by the material's name */
  mech?: Mechanical | null;
}
export interface Scene {
  document: string;
  kind: string;
  k: Kernel | null;
  parts: ScenePart[];
  problems: string[];
  /** lines for cad_describe after the parts (a part studio's features, an assembly's mates) */
  notes: string[];
  /** how a part is named in an argument: "body" in a part studio, "instance" in an assembly */
  partWord: string;
  /** the configuration the scene was built in, in words, when the call named one that is not the default */
  configuration?: string;
  /** a face, edge or vertex of a part as this kind of document refers to it */
  refOf(part: ScenePart, kind: GeoKind, name: string): any;
  /** exact quantities of named geometry from the kernel (the "measure" service), where the document has one model */
  exact?(refs: { kind: GeoKind; body: string; name: string }[]): Promise<any>;
  /** a part studio's features, so a body can be named by the feature that made it (model.ts `bodiesNamed`) */
  features?: { id: string; name: string }[];
  /** a part studio's sketches and reference geometry as built: cad_describe says where they are, cad_render_view draws them on request */
  drawn?: { sketches: SketchView[]; datums: (DatumView & { shape?: unknown })[] };
  /** a part studio's stored structural studies ("study" items), for cad_check to run one by name */
  studies?: { id: string; name: string }[];
  /** the circuit boards that stand in it, for moving a part of one (cad_move_board_part) */
  boards?(): StandingBoard[];
  /** where a plane, reference geometry or a sketch curve of it is and which way it points (services/aim.ts) */
  aim?(target: JsonObject): Promise<Aimed>;
}
export interface SceneKind {
  docType: string;
  what: string;
  scene(req: McpRequest, entry: McpDocEntry, o: { args: any }): Promise<Scene>;
}

const SCENE_KINDS: SceneKind[] = [];
export function addSceneKind(k: SceneKind): void { if (!SCENE_KINDS.some((x) => x.docType === k.docType)) SCENE_KINDS.push(k); }

const hex = (c: unknown): number | undefined => (typeof c === "string" && /^#[0-9a-f]{6}$/i.test(c) ? parseInt(c.slice(1), 16) : undefined);

/** A part studio's scene from a build of it: its bodies where they are. */
export function studioParts(doc: ItemDoc, b: Built): ScenePart[] {
  const names = partNamesOf(doc), looks = looksOf(doc), dens = densities(doc);
  const out: ScenePart[] = [];
  for (const body of b.engine.state.bodies) {
    const mesh = b.result.bodies.find((x) => x.id === body.id)?.mesh;
    if (!mesh) continue;
    const mat = materialOf(doc, body.id);
    out.push({ id: body.id, name: names[body.id] || body.name, body: body.id, mesh, shape: body.shape, topo: body.topo, transform: null, owner: body.id, color: hex(looks[body.id]?.color), density: dens[body.id] ?? null, material: mat?.name, createdBy: body.createdBy, mech: mat ? mechanicalOf(doc, body.id) : null });
  }
  return out;
}

addSceneKind({
  docType: DOC_TYPE, what: "part studio",
  async scene(req, entry, o) {
    const s = studioOf(req, entry); s.wanted = o.args.configuration;
    const doc = await s.doc(), built = await s.regen(doc);
    const features = featuresOf(doc), by = new Map(built.result.features.map((r) => [r.id, r]));
    const datums = Object.values(built.engine.state.datums || {}) as (DatumView & { shape?: unknown })[];
    const nameOf = (id: string): string => features.find((f) => f.id === id)?.name || id;
    return {
      document: entry.path, kind: "part studio", k: built.k, parts: studioParts(doc, built), problems: problemsOf(doc, built.result), partWord: "body",
      configuration: s.configurationLabel(doc),
      notes: [`Features (${features.length}), in build order: ` + (features.map((f) => describeFeature(definitionFor(FEATURES, f), f, by.get(f.id)?.status, by.get(f.id)?.message)).join("; ") || "none yet"),
        ...(datums.length ? ["Reference geometry: " + datums.slice(0, 30).map((d) => datumLine(nameOf(d.featureId), d, built.k)).join("; ") + (datums.length > 30 ? `; … and ${datums.length - 30} more` : "") + ". cad_get_features { feature } gives one in full."] : []),
        ...(variablesJson(doc).length ? ["Variables: " + variablesJson(doc).map((v) => `${v.name} = ${v.expr}${v.value !== undefined && String(v.value) !== v.expr ? ` (${v.value})` : ""}`).join(", ")] : [])],
      refOf: (part, kind, name) => ({ kind, body: part.body, name }),
      exact: (refs) => service(built, "measure", { items: refs }),
      features: features.map((f) => ({ id: f.id, name: f.name })),
      drawn: { sketches: built.result.sketches, datums },
      studies: studiesOf(doc),
      boards: () => s.standing(doc, built),
      aim: (target) => service(built, "aim", { target }) as Promise<Aimed>,
    };
  },
});

/** The scene of a document a caller already found (a drawing's model: mcp/drawing-model.ts), or null when its kind has none. */
export function sceneFor(req: McpRequest, entry: McpDocEntry, args: any = {}): Promise<Scene> | null {
  const kind = SCENE_KINDS.find((k) => k.docType === entry.docType);
  return kind ? kind.scene(req, entry, { args }) : null;
}

async function sceneOf(req: McpRequest): Promise<Scene> {
  const p = needProject(req);
  const entry = findDocument(p, req.args && req.args.document, SCENE_KINDS.map((k) => k.docType), "part studio or assembly", "(none; cad_create_part_studio or cad_create_assembly makes one)");
  const kind = SCENE_KINDS.find((k) => k.docType === entry.docType)!;
  return kind.scene(req, entry, { args: req.args || {} });
}

/** The parts an argument names (ids or names; a part studio's body also by the feature that made it). */
function partsNamed(scene: Scene, key: unknown, what = scene.partWord): ScenePart[] {
  const list = Array.isArray(key) ? key : [key];
  const out: ScenePart[] = [];
  for (const k of list) {
    if (typeof k !== "string" || !k) throw new McpToolError(`${what} is a ${scene.partWord}'s id or name. There ${scene.parts.length === 1 ? "is" : "are"}: ${scene.parts.map((x) => x.name).join(", ") || "(none)"}.`);
    // one resolver for every tool (model.ts `bodiesNamed`): id, part name, the feature that made it; an instance also by its owner
    const owned = scene.parts.filter((x) => x.id === k || x.owner === k);
    const hit = owned.length ? owned : bodiesNamed(scene.parts, k, scene.features || []);
    if (!hit.length) throw new McpToolError(`There is no ${scene.partWord} "${k}" in ${scene.document}. There ${scene.parts.length === 1 ? "is" : "are"}: ${Array.from(new Set(scene.parts.map((x) => x.name))).join(", ") || "(none)"}.`);
    out.push(...hit);
  }
  return Array.from(new Set(out));
}

/** A part's mesh where it stands (an instance's in assembly space): what picks and measurements read. */
const meshCache = new WeakMap<BodyMesh, Map<string, BodyMesh>>();
export function standingMesh(part: Pick<ScenePart, "mesh" | "transform">): BodyMesh {
  const t = part.transform;
  if (!t) return part.mesh;
  const key = t.map((v) => Math.round(v * 1e6)).join(",");
  let by = meshCache.get(part.mesh);
  if (!by) { by = new Map(); meshCache.set(part.mesh, by); }
  let m = by.get(key);
  if (!m) {
    const move = (src: Float32Array, w: number): Float32Array => {
      const out = new Float32Array(src.length);
      for (let i = 0; i + 2 < src.length; i += 3) { const x = src[i], y = src[i + 1], z = src[i + 2]; out[i] = t[0] * x + t[1] * y + t[2] * z + w * t[3]; out[i + 1] = t[4] * x + t[5] * y + t[6] * z + w * t[7]; out[i + 2] = t[8] * x + t[9] * y + t[10] * z + w * t[11]; }
      return out;
    };
    m = { ...part.mesh, positions: move(part.mesh.positions, 1), normals: move(part.mesh.normals, 0), edges: { ...part.mesh.edges, positions: move(part.mesh.edges.positions, 1) }, vertices: { ...part.mesh.vertices, positions: move(part.mesh.vertices.positions, 1) }, bbox: placedBox(part.mesh, t) as BodyMesh["bbox"] };
    if (by.size > 8) by.clear();
    by.set(key, m);
  }
  return m;
}

/** A reference or a pick in an argument, found on the scene: { kind, body | instance | part, name | pick }. */
function geometryNamed(scene: Scene, v: any, what: string): { part: ScenePart; kind: GeoKind; name: string }[] {
  if (!v || typeof v !== "object" || !["face", "edge", "vertex"].includes(v.kind)) throw new McpToolError(`${what} is { kind: "face" | "edge" | "vertex", ${scene.partWord}, name } or { kind, ${scene.partWord}, pick } (cad_find_geometry gives them).`);
  const key = v[scene.partWord] ?? v.part ?? v.body ?? v.instance;
  const parts = key === undefined || key === null || key === "" ? (scene.parts.length === 1 ? scene.parts : null) : partsNamed(scene, key);
  if (!parts) throw new McpToolError(`${what}: say which ${scene.partWord}: ${scene.parts.map((x) => x.name).join(", ")}.`);
  const out: { part: ScenePart; kind: GeoKind; name: string }[] = [];
  let last: PickError | null = null;
  for (const part of parts) {
    try { for (const g of pickGeometry(standingMesh(part), v.kind, v.pick !== undefined ? v.pick : v.name)) out.push({ part, kind: v.kind, name: g.name }); }
    catch (e) { if (!(e instanceof PickError)) throw e; last = e; }
  }
  if (!out.length) throw new McpToolError(`${what}: ${last ? last.message : "nothing matches."}`);
  return out;
}

// ---------------------------------------------------------------- exact answers about placed parts

const brepText = new WeakMap<object, { key: string; brep: string; bbox: number[] }>();
let brepSeq = 0;
/** A part as the kernel's interference and clearance services take it: BRep text under a key that names the shape. */
function placedShape(k: Kernel, part: ScenePart): { key: string; brep: string; transform: number[] | null } {
  let t = brepText.get(part.shape as object);
  if (!t) { t = { key: `mcp:${++brepSeq}:${part.body}`, brep: brepOf(k, part.shape as Shape), bbox: [] }; brepText.set(part.shape as object, t); }
  return { key: t.key, brep: t.brep, transform: part.transform };
}

/** An engine-less kernel call: the services that take their shapes as arguments (interference, clearance), or work on the bodies in `state` alone. */
async function kernelCall(k: Kernel, name: string, args: any, state: ModelState = { bodies: [], sketches: {} }): Promise<any> {
  const svc = SERVICES.find((s) => s.name === name);
  if (!svc) throw new McpToolError(`This server's kernel has no "${name}" service.`);
  const mine: { delete(): void }[] = []; k.scope = mine;
  try { return await svc.run({ oc: k.oc, k, state, fail: (t) => new McpToolError(t) }, args); }
  catch (e) { if (e instanceof McpToolError) throw e; throw new McpToolError(e instanceof Error && e.message ? e.message : k.describe(e)); }
  finally { k.scope = null; for (const o of mine.reverse()) { try { o.delete(); } catch (x) { /* gone */ } } }
}

const boxesMeet = (a: number[], b: number[], gap = 0): boolean => a[0] <= b[3] + gap && b[0] <= a[3] + gap && a[1] <= b[4] + gap && b[1] <= a[4] + gap && a[2] <= b[5] + gap && b[2] <= a[5] + gap;

/** Which parts of a scene overlap, and by how much (mm3), exact. */
export async function interferenceOf(scene: Scene, only?: ScenePart[]): Promise<{ clashes: any[]; checked: number; skipped: string[] }> {
  const parts = (only || scene.parts).filter((p) => p.shape), k = scene.k;
  const skipped = (only || scene.parts).filter((p) => !p.shape).map((p) => p.name);
  if (!k || parts.length < 2) return { clashes: [], checked: 0, skipped };
  const boxes = parts.map((p) => placedBox(p.mesh, p.transform));
  const pairs: [number, number][] = [];
  for (let i = 0; i < parts.length; i++) for (let j = i + 1; j < parts.length; j++) if (parts[i].owner !== parts[j].owner && boxesMeet(boxes[i], boxes[j])) pairs.push([i, j]);
  if (!pairs.length) return { clashes: [], checked: 0, skipped };
  const r = await kernelCall(k, "interference", { shapes: parts.map((p) => placedShape(k, p)), pairs });
  const clashes = (r.clashes || []).map((c: any) => ({ a: parts[c.a].name, b: parts[c.b].name, volume_mm3: c.volume === null ? null : round(c.volume, 4), ...(c.centre ? { at: c.centre.map((v: number) => round(v, 3)) } : {}), ...(c.error ? { error: c.error } : {}) }));
  return { clashes, checked: r.checked || pairs.length, skipped };
}

/** The smallest gap between two parts (0: they touch or overlap), and where it is. */
export async function clearanceOf(scene: Scene, a: ScenePart, b: ScenePart): Promise<{ distance_mm: number | null; from?: number[]; to?: number[] }> {
  if (!scene.k || !a.shape || !b.shape) return { distance_mm: null };
  const r = await kernelCall(scene.k, "clearance", { shapes: [placedShape(scene.k, a), placedShape(scene.k, b)], pairs: [[0, 1]] });
  const x = r.results && r.results[0];
  if (!x || x.distance === null || x.distance === undefined) return { distance_mm: null };
  return { distance_mm: round(x.distance, 4), from: (x.pa || []).map((v: number) => round(v, 3)), to: (x.pb || []).map((v: number) => round(v, 3)) };
}

/** Volume, mass and centre of a scene's parts where they stand (exact; mass where there is a material). */
function massOfScene(scene: Scene): { parts: any[]; total: any; /** each part's exact box where it stands */ boxes: number[][] } {
  const k = scene.k, out: any[] = [];
  let volume = 0, mass = 0, known = true; const c = [0, 0, 0]; let weight = 0;
  for (const p of scene.parts) {
    const row: any = { name: p.name };
    if (k && p.shape) {
      const oc = k.oc as any, g = new oc.GProp_GProps();
      try {
        oc.BRepGProp.VolumeProperties(p.shape, g, true, false, false);
        const v = g.Mass(), cm = g.CentreOfMass(), local = [cm.X(), cm.Y(), cm.Z()]; cm.delete();
        const t = p.transform, at = t ? [0, 1, 2].map((r) => t[r * 4] * local[0] + t[r * 4 + 1] * local[1] + t[r * 4 + 2] * local[2] + t[r * 4 + 3]) : local;
        row.volume_mm3 = round(v, 3); row.centre_of_mass = at.map((x) => round(x, 3));
        volume += v;
        const m = typeof p.density === "number" ? (v * p.density) / 1000 : null;   // g/cm3 × mm3 / 1000 = g
        if (m !== null) { row.mass_g = round(m, 3); row.material = p.material; mass += m; } else known = false;
        const w = m !== null ? m : v; weight += w; for (let i = 0; i < 3; i++) c[i] += at[i] * w;
      } finally { g.delete(); }
    } else known = false;
    out.push(row);
  }
  const total: any = { parts: scene.parts.length, volume_mm3: round(volume, 3) };
  if (known && scene.parts.length) total.mass_g = round(mass, 3); else if (scene.parts.length) total.mass_note = `Not every ${scene.partWord} has a material, so there is no total mass. Give each part one in its part studio: cad_edit_features { op: "set_part", body, material }.`;
  if (weight > 0) total.centre_of_mass = c.map((x) => round(x / weight, 3));
  const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
  // exact: the placed shape boxed from its surfaces (a turned instance's mesh box, turned, would be too big)
  const exactPlaced = (p: ScenePart): number[] | null => {
    if (!k || !p.shape) return null;
    if (!p.transform) return exactBox(k, p.shape);
    let moved: any = null;
    try { moved = placed(k, p.shape as Shape, p.transform); return exactBox(k, moved); } catch (e) { return null; } finally { try { if (moved) moved.delete(); } catch (e) { /* gone */ } }
  };
  const boxes: number[][] = [];
  for (const p of scene.parts) { const b = exactPlaced(p) || placedBox(p.mesh, p.transform); boxes.push(b); for (let i = 0; i < 3; i++) { lo[i] = Math.min(lo[i], b[i]); hi[i] = Math.max(hi[i], b[i + 3]); } }
  if (scene.parts.length) total.bbox_mm = { min: lo.map((v) => round(v, 3)), max: hi.map((v) => round(v, 3)), size: [0, 1, 2].map((i) => round(hi[i] - lo[i], 3)) };
  return { parts: out, total, boxes };
}

// ---------------------------------------------------------------- the tools: reading

async function featureTypesTool(req: McpRequest): Promise<McpReply> {
  const a = req.args || {};
  if (a.detail === "full" && !a.query && !a.family && !a.type) return { result: featureTypes(FEATURES) };
  const r = featureCatalog(FEATURES, a);
  if (r.error) throw new McpToolError(r.error);
  return { result: r.result };
}

async function referenceTool(req: McpRequest): Promise<McpReply> {
  const topic = typeof req.args.topic === "string" ? req.args.topic : "";
  if (topic === "features") return { result: catalogText(FEATURES) };
  const text = topic ? reference(topic) : null;
  if (!text) throw new McpToolError(`topic is one of ${referenceTopics().map((t) => `"${t.topic}" (${t.title})`).join(", ")}, or "features" (every feature type, one line each).`);
  return { result: text };
}

async function getFeatures(req: McpRequest): Promise<McpReply> {
  const s = await studio(req), doc = await s.doc(), a = req.args || {};
  if (typeof a.feature === "string" && a.feature) {
    const features = featuresOf(doc), low = a.feature.toLowerCase();
    const f = features.find((x) => x.id === a.feature) || features.find((x) => x.name.toLowerCase() === low);
    if (!f) throw new McpToolError(`There is no feature "${a.feature}" in ${s.entry.path}. The features are: ${features.map((x) => x.name).join(", ") || "(none)"}.`);
    const r = await report(s, doc, { only: f.id, bodies: false });
    const row = r.features[0];
    if (f.featureType === "sketch" && f.params.sketch) row.sketch = sketchReport(f.params.sketch as SketchData, await solver()).report;
    if (row && row.status === "error") row.hint = hintFor(row.message || "", f.featureType);
    // what it made, as numbers: reference geometry, where a sketch lies, its bodies, a cut list, a bend table
    if (row && !r.kernel && (row.status === "ok" || row.status === "warning")) Object.assign(row, await madeBy(doc, await s.regen(doc), f));
    const users = features.filter((x) => x.id !== f.id && JSON.stringify(x.params).includes(f.id)).map((x) => x.name);
    return { result: { document: s.entry.path, feature: row, ...(users.length ? { used_by: users } : {}), units: r.units } };
  }
  const many = featuresOf(doc).length > 40;
  const compact = a.compact === true || (a.compact === undefined && many && !a.limit);
  const r = await report(s, doc, { entities: a.entities === true, compact, offset: Number(a.offset) || 0, limit: Number(a.limit) || 0, bodies: a.bodies !== false, brief: compact });
  if (compact && a.compact === undefined) r.note = "The tree is long, so parameters are left out. Ask for one feature with feature, or a page with offset and limit.";
  r.features = pickFields(r.features, a.fields, "feature", ["status", "message", "info", "suppressed", "params"]);
  // what the part studio can be built as, and the variables every part studio of the project shares
  const reuse: any = {};
  if (hasConfigurations(doc)) {
    const names = new Map(featuresOf(doc).map((f) => [f.id, f.name])), vars = new Map(localVariablesOf(doc).map((v) => [v.id, v.name]));
    reuse.configurations = configurationsJson(doc, (c: ConfigColumn) => c.target === "variable" ? `#${vars.get(c.variable) || "?"}` : c.target === "suppress" ? `${names.get(c.feature || "") || "?"}.suppressed` : c.target === "param" ? `${names.get(c.feature) || "?"}.${c.key}` : c.target === "dimension" ? `${names.get(c.feature) || "?"}.${c.constraint}` : c.target);
    if (s.configurationLabel(doc)) reuse.configuration = s.configurationLabel(doc);
  }
  const pv = projectVariablesJson(await projectItemsOf(s.conn, s.projectDocs));
  if (pv.length) reuse.project_variables = pv;
  return { result: { document: s.entry.path, ...r, ...reuse } };
}

async function getBodies(req: McpRequest): Promise<McpReply> {
  const s = await studio(req), doc = await s.doc();
  const built = await s.regen(doc);
  let bodies = bodiesOf(doc, built, { names: req.args.names === true }, await massOf(doc, built));
  if (typeof req.args.body === "string" && req.args.body) {
    let hit: KnownBody;
    try { hit = findBody(knownBodies(doc, built), req.args.body, featuresOf(doc), new Map(), partNamesOf(doc)); } catch (e) { throw new McpToolError(e instanceof Error ? e.message : String(e)); }
    bodies = bodies.filter((b) => b.id === hit.id);
  }
  const total = bodies.reduce((n, b) => n + (b.volume_mm3 || 0), 0);
  const out: any = { document: s.entry.path, ...(s.configurationLabel(doc) ? { configuration: s.configurationLabel(doc) } : {}), units: "mm", count: bodies.length, total_volume_mm3: round(total, 3), bodies, problems: problemsOf(doc, built.result) };
  if (bodies.length && bodies.every((b) => typeof b.mass_g === "number")) out.total_mass_g = round(bodies.reduce((n, b) => n + b.mass_g, 0), 3);
  if (req.args.names === true) out.note = "Names are opaque. cad_find_geometry says what each face and edge is and finds them by description.";
  return { result: out };
}

async function findGeometry(req: McpRequest): Promise<McpReply> {
  const scene = await sceneOf(req), a = req.args || {};
  const kind: GeoKind = ["face", "edge", "vertex"].includes(a.kind) ? a.kind : "face";
  const key = a[scene.partWord] ?? a.part ?? a.body ?? a.instance;
  const parts = key === undefined || key === null || key === "" ? scene.parts : partsNamed(scene, key);
  if (!parts.length) return { result: { document: scene.document, count: 0, matches: [], note: `There is no ${scene.partWord} yet.`, problems: scene.problems.length ? scene.problems : undefined } };
  const matches: any[] = [];
  let last = "";
  for (const part of parts) {
    const mesh = standingMesh(part);
    try {
      // every match is listed here, best first (a pick written in a reference takes the first unless it says all)
      const every = typeof a.pick === "string" && a.pick.trim().toLowerCase() in SIDES ? { side: a.pick.trim().toLowerCase(), all: true } : a.pick && typeof a.pick === "object" && !Array.isArray(a.pick) ? { ...a.pick, all: true } : a.pick;
      const found = a.pick === undefined || a.pick === null ? summarise(mesh, kind).slice().sort((x, y) => (y.area || y.length || 0) - (x.area || x.length || 0)) : pickGeometry(mesh, kind, every);
      for (const g of found) matches.push({ ref: scene.refOf(part, kind, g.name), ...infoJson(g), name: undefined, ...(parts.length > 1 ? { [scene.partWord]: part.name } : {}) });
    } catch (e) { if (!(e instanceof PickError)) throw e; last = e.message; }
  }
  if (!matches.length && last) throw new McpToolError(last);
  const offset = Math.max(0, Math.round(Number(a.offset) || 0)), limit = Math.max(1, Math.min(200, Math.round(Number(a.limit) || 40)));
  const page = matches.slice(offset, offset + limit);
  const out: any = { document: scene.document, kind, count: matches.length, matches: page, units: "mm" + (scene.kind === "assembly" ? ", in assembly space as placed" : "") };
  if (offset + page.length < matches.length) { out.next_offset = offset + page.length; out.note = "More match than are listed: narrow the pick (type, side, nearest, of_face), or page with offset."; }
  if (scene.problems.length) out.problems = scene.problems;
  return { result: out };
}

// ---------------------------------------------------------------- the tools: editing

/** Whether every edit of a list only takes a feature out of the model. */
export const takesOut = (edits: unknown): boolean => Array.isArray(edits) && edits.length > 0 && edits.every((e) => !!e && (e.op === "delete" || (e.op === "suppress" && e.suppressed !== false)));

async function editFeatures(req: McpRequest): Promise<McpReply> {
  const p = needProject(req), s = await studio(req), doc = await s.doc(), a = req.args || {};
  const dry = a.dry_run === true;
  if (!dry) needWrite(req, p);
  if (a.report !== undefined && a.report !== "full" && a.report !== "brief") throw new McpToolError("Nothing was changed. report is \"full\" (every feature and every body) or \"brief\" (only what this call touched and what is not ok); left out, a short tree is listed whole.");
  // a Derived feature pinned to where its source is now: params.at "current" is the source's latest point, looked up here
  if (Array.isArray(a.edits) && a.edits.some((e: any) => e && e.params && e.params.at === "current")) {
    const next: any[] = [];
    for (const [n, e] of (a.edits as any[]).entries()) {
      if (!e || !e.params || e.params.at !== "current") { next.push(e); continue; }
      const had = featuresOf(doc).find((f) => f.id === e.feature) || featuresOf(doc).find((f) => f.name === e.feature);
      const source = typeof e.params.source === "string" && e.params.source ? e.params.source : had && had.featureType === "derived" ? (had.params as any).source : null;
      const hit = typeof source === "string" && source ? p.docs.find((d) => d.docId === source && d.docType === DOC_TYPE) || documentNamed(p.docs, [DOC_TYPE], source) : null;
      if (!hit || !("docId" in hit)) throw new McpToolError(`Nothing was changed. edit ${n + 1}: at: "current" pins a Derived feature to where its source part studio is now; the feature has no source that is a part studio of this project.`);
      const entry = p.docs.find((d) => d.docId === hit.docId)!;
      next.push({ ...e, params: { ...e.params, at: (await studioOf(req, entry).docAt("head")).seq } });
    }
    a.edits = next;
  }
  let plan: Awaited<ReturnType<typeof planStaged>>, failedBefore: Set<string>, before: Map<string, { stamp: string; name: string }> | undefined;
  let would: any = null;
  const shape = (r: any): any => {
    // a long tree: only what was touched and what is not well, the rest counted
    if (a.report !== "full" && Array.isArray(r.features) && (a.report === "brief" || r.features.length > 12)) {
      const all = r.features.length;
      r.features = r.features.filter((f: any) => plan.touched.includes(f.id) || (f.status !== "ok" && f.status !== "suppressed"));
      if (r.features.length < all) { r.feature_count = all; r.note_features = "Only the features this call touched and those that are not ok are listed (report: \"full\" lists all)."; }
    }
    if (Object.keys(plan.sketches).length) r.sketches = plan.sketches;
    return r;
  };
  // every sketch this call adds or sets reports its axes in world coordinates (sketches.<name>.axes), read from
  // the model as built, so which way a face sketch runs is never a guess (reference.ts, topic "sketch")
  const addAxes = async (d: ItemDoc): Promise<void> => {
    try {
      const built = await s.regen(d);
      const bag = plan.sketches as { [name: string]: JsonObject };
      for (const [name, axes] of Object.entries(sketchAxes(featuresOf(d), plan.touched, built.result.sketches))) bag[name] = { ...(bag[name] || {}), axes };
    } catch (e) { /* a model that cannot be rebuilt in this call reports no axes */ }
  };
  const sayNew = (r: any): string[] => (r.features || []).filter((f: any) => f.status === "error" && !failedBefore.has(f.id)).map((f: any) => `${f.name}: ${f.message || "failed"} Hint: ${hintFor(f.message || "", f.type)}`);
  // An edit that only takes features out is saved before anything is built.  It is the way back for a part studio that
  // holds a feature too heavy to build, where building the model first would run into the time limit once more.
  const lighter = !dry && a.atomic !== true && takesOut(a.edits);
  try {
    const live = lighter && !(await s.built(doc)) ? null : await s.regen(doc).catch((e) => { if (e instanceof McpToolError && !(e instanceof RebuildPending)) return null; throw e; });
    failedBefore = new Set(live ? live.result.features.filter((r) => r.status === "error").map((r) => r.id) : []);
    // the bodies as they are now: the result lists the ones this call makes or changes, and counts the rest
    before = a.report === "full" || !live ? undefined : bodyStamps(doc, live);
    plan = await planStaged(doc, FEATURES, a.edits, { solver: await solver(), bodies: live ? knownBodies(doc, live) : [], documents: p.docs, projectItems: await projectItemsOf(s.conn, p.docs) }, async (d) => {
      const built = await s.regen(d), features = featuresOf(d);
      return { bodies: knownBodies(d, built), failed: built.result.features.filter((r) => r.status === "error").map((r) => ({ name: features.find((f) => f.id === r.id)?.name || r.id, message: r.message || "" })) };
    });
    if (plan.problems.length) throw new McpToolError(`Nothing was changed. ${plan.problems.join("; ")}.`);
    if (dry || a.atomic === true) {
      would = await report(s, plan.after, { compact: true, brief: true, before });
      const newly = sayNew(would);
      if (a.atomic === true && newly.length) throw new McpToolError(`Nothing was changed (atomic): the edits are valid but ${newly.length === 1 ? "a feature" : `${newly.length} features`} would fail to build. ${newly.join("; ")}`);
      if (dry) {
        await addAxes(plan.after);
        // a feature that would newly fail is said once, under would_fail, not again under problems
        const shaped = shape(would);
        if (newly.length && Array.isArray(shaped.problems)) {
          const fresh = new Set((would.features || []).filter((f: any) => f.status === "error" && !failedBefore.has(f.id)).map((f: any) => f.name));
          const rest = shaped.problems.filter((t: string) => !Array.from(fresh).some((n) => t.startsWith(`${n}: `)));
          shaped.problems = rest.length ? rest : undefined;
        }
        return { result: { document: s.entry.path, dry_run: true, would: plan.done, ...shaped, would_fail: newly.length ? newly : undefined, note: "Nothing was changed. This is the part studio as it would be." } };
      }
    } else if (!lighter && !(plan.project && plan.project.length)) {
      // Any other edit is built before it is saved.  One feature is one call of the kernel, which nothing here can
      // interrupt: when that takes longer than the server gives a call, this process is stopped, and an edit saved
      // first would be there to do the same to every later call on this part studio.  It costs nothing: what is built
      // here is what the saved document is made of.  (Out of time BETWEEN two features is another matter: the edit is
      // saved, and the next call goes on from there.)
      await s.regen(plan.after).catch((e) => { if (!(e instanceof McpToolError)) throw e; });
    }
  } catch (e) {
    // out of time before anything was applied: what was built is kept, so the same call gets further next time
    if (e instanceof RebuildPending) throw new McpToolError(`Nothing was changed. ${e.message}`);
    throw e;
  }
  // the project's variables first: they are the project's own document's, and the change_id takes them back too
  const also: UndoAlso[] = [];
  if (plan.project && plan.project.length) { const u = await commitProject(req, p, plan.project); if (u) also.push(u); }
  await s.commit(plan.changes);
  // From here on the edit IS applied: whatever happens to the rebuild, the reply says so and carries the record
  // (the change_id undo_changes takes).
  const done = plan.done.slice();
  let inverse = plan.inverse, changes = plan.changes.length;
  const recordOf = (): McpReply["record"] => {
    const title = done.length === 1 ? done[0] : `${done.length} edits to ${baseName(s.entry.path)}`;
    return changes || also.length ? { docId: s.entry.docId, title: title.slice(0, 200), edits: done, undo: { domain: "mechanical", inverse, ...(also.length ? { also } : {}) } } : undefined;
  };
  try {
    // what Measure to variable features measured goes into their variables, as the page does after a rebuild
    // (features/_cf-geo-measured.ts); the features that use them are then rebuilt with the value
    for (let round = 0; round < 3; round++) {
      const now = await s.doc(), built = await s.regen(now);
      const measured = Object.values(built.engine.state.datums || {}).map((d) => (d as { measure?: MeasuredValue }).measure).filter((m): m is MeasuredValue => !!m && typeof m.name === "string");
      const sync = measured.length ? applyRecorded(now, measuredChanges(now, measured)) : null;
      if (!sync || !sync.applied.length) break;
      await s.commit(sync.applied);
      inverse = [...sync.inverse, ...inverse]; changes += sync.applied.length;
      if (!round) done.push(`wrote the measured value${measured.length === 1 ? "" : "s"} into ${measured.map((m) => `"${m.name}"`).join(", ")}`);
    }
    // the projections asked for (by this call, or left by an earlier one) are placeholders until the model answers:
    // it does now, and the document keeps the real curves, under the same change_id (mcp/model.ts resolvePending)
    const drawn = await s.doc(), model = await s.regen(drawn);
    const got = await resolvePending(drawn, async (f, data) => { const sk = model.engine.state.sketches[f.id]; return sk ? ((await service(model, "sketch-follow", { data, frame: sk.frame, feature: f.id })) as Followed) : null; });
    const follow = got.changes.length ? applyRecorded(drawn, got.changes) : null;
    if (follow && follow.applied.length) {
      await s.commit(follow.applied);
      inverse = [...follow.inverse, ...inverse]; changes += follow.applied.length;
      done.push(`drew what ${got.resolved.map((n) => `"${n}"`).join(", ")} project${got.resolved.length === 1 ? "s" : ""} from the model`);
    }
    if (got.lost.length) done.push(...got.lost.slice(0, 6));
    const after = await report(s, await s.doc(), { compact: true, brief: true, before });
    await addAxes(await s.doc());
    const reply: McpReply = { result: { document: s.entry.path, applied: done, ...shape(after) } };
    reply.record = recordOf();
    return reply;
  } catch (e) {
    if (!(e instanceof McpToolError)) throw e;
    const pending = e instanceof RebuildPending;
    const reply: McpReply = { result: { document: s.entry.path, applied: done, rebuild: pending ? "not finished" : "failed",
      ...(pending ? { features_built: e.built, feature_count: e.total } : {}),
      note: pending
        ? `The edits ARE applied and saved (the change_id undoes them). The model takes longer to rebuild than one call may run: ${e.built} of ${e.total} features are built so far and kept. Call cad_get_features { compact: true } to go on from there and see what each feature reports; do not send the edits again.`
        : `The edits ARE applied and saved (the change_id undoes them), but the result could not be read: ${e.message} Read it with cad_get_features; do not send the edits again.` } };
    reply.record = recordOf();
    return reply;
  }
}

/** Take back or put back a recorded change of any item document: what `undo` of a domain's table does. */
export async function undoRecorded(req: McpRequest, od: OpenDoc, after: () => Promise<any>, domain: string): Promise<McpReply> {
  const rec = req.args.__record as { docId: string; title: string; undo: { inverse: ItemChange[]; also?: UndoAlso[] } };
  const doc = await od.doc();
  const redo = req.tool === "redo_changes", word = redo ? "redone" : "undone";
  const { applied, inverse } = applyRecorded(doc, rec.undo.inverse || []);
  await od.commit(applied);
  // what the change wrote in other documents (the project's variables, parts' properties in their part studios)
  const more = await undoAlso(rec.undo.also, (docId) => alsoDoc(req, docId));
  return {
    result: { [word]: rec.title, document: od.entry.path, changes: applied.length + more.changes, ...(await after()), ...(more.missing.length ? { not_undone: `${more.missing.length} other document${more.missing.length === 1 ? "" : "s"} this change wrote to ${more.missing.length === 1 ? "is" : "are"} no longer in the project.` } : {}), note: redo ? "undo_changes takes it back again." : "redo_changes puts it back." },
    swap: { domain, inverse, ...(more.swap.length ? { also: more.swap } : {}) },
  };
}

async function undo(req: McpRequest): Promise<McpReply> {
  const p = needProject(req); needWrite(req, p);
  const rec = req.args.__record as { docId: string; title: string; undo: UndoDocuments };
  // a change that made a document (enclosure_from_board's new part studio): undo puts it in the trash, redo brings it back
  const call = (url: string, body: unknown) => api(req, url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const moved = await undoDocuments(rec.undo, {
    trash: async (paths) => {
      const r = await call(`/api/projects/${p.projectId}/docs/remove`, { paths, dry_run: false, force: false, permanent: false, confirm: false });
      if (!r.batch) throw new McpToolError(`Nothing was undone: ${((r.blocked as string[]) || []).join("; ") || "the document could not be removed"}. Remove what names it first (cad_remove_documents dry_run lists them).`);
      for (const d of (r.removed || []) as { docId: string }[]) { const o = open.get(d.docId); if (o) { try { o.close(); } catch (e) { /* gone */ } open.delete(d.docId); } const i = p.docs.findIndex((x) => x.docId === d.docId); if (i >= 0) p.docs.splice(i, 1); }
      return String(r.batch);
    },
    restore: async (batch, paths) => {
      const r = await call(`/api/projects/${p.projectId}/doc-trash/restore`, { batch, paths, dry_run: false });
      for (const d of (r.restored || []) as { docId: string; path: string; doc_type: string }[]) if (!p.docs.some((x) => x.docId === d.docId)) p.docs.push({ docId: d.docId, path: d.path, docType: d.doc_type });
    },
  });
  if (moved) return { result: { [req.tool === "redo_changes" ? "redone" : "undone"]: rec.title, note: moved.said }, swap: { domain: "mechanical", inverse: [], ...moved.swap } };
  const entry = p.docs.find((d) => d.docId === rec.docId);
  if (!entry) throw new McpToolError("The document of that change is no longer in the project.");
  const s = studioOf(req, entry);
  return undoRecorded(req, s, async () => report(s, await s.doc(), { compact: true, brief: true }), "mechanical");
}

async function createStudio(req: McpRequest): Promise<McpReply> {
  const p = needProject(req); needWrite(req, p);
  const path = freePath(p, req.args.name, ".jpart", "Part Studio");
  await createDocument(req, p, path, newPartStudioText(), DOC_TYPE);
  return { result: { created: path, document: path, note: "An empty part studio. Add a sketch and an extrude with cad_edit_features (cad_reference topic \"guide\" has a part in one call)." } };
}

// ---------------------------------------------------------------- the tools: removing whole documents

const asList = (v: unknown): string[] => (Array.isArray(v) ? v : typeof v === "string" ? [v] : []).map((x) => String(x));

/** cad_remove_documents: part studios, assemblies and stored 3D models out of the project, to its trash by default (src/doc_trash.rs). */
async function removeDocuments(req: McpRequest): Promise<McpReply> {
  const p = needProject(req); const a = req.args || {};
  const paths = asList(a.paths ?? a.documents);
  if (!paths.length) throw new McpToolError("paths is required: the exact paths of the part studios (.jpart), assemblies (.jasm) and 3D models (.step, .stp) to remove, as get_project lists them.");
  if (paths.length > 100) throw new McpToolError("Remove at most 100 documents in one call.");
  if (a.dry_run !== true) needWrite(req, p);
  const r = await api(req, `/api/projects/${p.projectId}/docs/remove`, { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ paths, dry_run: a.dry_run === true, force: a.force === true, permanent: a.permanent === true, confirm: a.confirm === true }) });
  if (a.dry_run !== true) {
    for (const d of (r.removed || []) as { docId: string }[]) {
      const s = open.get(d.docId); if (s) { try { s.close(); } catch (e) { /* gone */ } open.delete(d.docId); }
      const i = p.docs.findIndex((x) => x.docId === d.docId); if (i >= 0) p.docs.splice(i, 1);
    }
  }
  const note = a.dry_run === true
    ? ((r.blocked || []).length ? `Nothing was removed. As asked it would be refused: ${(r.blocked as string[]).join("; ")}.` : "Nothing was removed. Call again without dry_run to remove these.")
    : a.permanent === true ? "Deleted for good." : `In the project's trash with their history; cad_trash { action: "restore", batch: "${r.batch}" } brings them back.`;
  return { result: Object.assign({}, r, { note }) };
}

/** cad_trash: what the project's trash holds, restore a batch (or some of it), or purge for good. */
async function trashTool(req: McpRequest): Promise<McpReply> {
  const p = needProject(req); const a = req.args || {};
  const action = typeof a.action === "string" ? a.action : "list";
  const call = (url: string, body?: unknown) => api(req, url, body === undefined ? {} : { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  if (action === "list") return { result: await call(`/api/projects/${p.projectId}/doc-trash`) };
  if (action !== "restore" && action !== "purge") throw new McpToolError("action is list (default), restore or purge.");
  if (!(action === "restore" && a.dry_run === true)) needWrite(req, p);
  if (action === "restore") {
    if (typeof a.batch !== "string") throw new McpToolError("batch is required: the batch cad_remove_documents returned, or one cad_trash list shows.");
    const r = await call(`/api/projects/${p.projectId}/doc-trash/restore`, { batch: a.batch, paths: asList(a.paths), dry_run: a.dry_run === true });
    for (const d of (r.restored || []) as { docId: string; path: string; doc_type: string }[]) if (!p.docs.some((x) => x.docId === d.docId)) p.docs.push({ docId: d.docId, path: d.path, docType: d.doc_type });
    return { result: r };
  }
  return { result: await call(`/api/projects/${p.projectId}/doc-trash/purge`, { batch: typeof a.batch === "string" ? a.batch : undefined, all: a.all === true, confirm: a.confirm === true }) };
}

// ---------------------------------------------------------------- the tools: measuring and checking

async function measure(req: McpRequest): Promise<McpReply> {
  const scene = await sceneOf(req), a = req.args || {};
  const out: any = { document: scene.document, units: "mm, degrees" + (scene.kind === "assembly" ? "; positions in assembly space" : "") };
  if (Array.isArray(a.items) && a.items.length) {
    if (a.items.length > 12) throw new McpToolError("Measure at most 12 things in one call.");
    const found = a.items.flatMap((v: any, i: number) => geometryNamed(scene, v, `items[${i}]`));
    const infos = found.map((f: { part: ScenePart; kind: GeoKind; name: string }) => ({ f, g: summarise(standingMesh(f.part), f.kind).find((x) => x.name === f.name)! }));
    out.items = infos.map(({ f, g }: any) => ({ ref: scene.refOf(f.part, f.kind, f.name), ...infoJson(g), name: undefined }));
    if (infos.length === 2) {
      const [x, y] = infos.map((i: any) => i.g);
      const pair: any = {};
      const dir = (g: any): number[] | null => g.normal || g.axis || null;
      const dx = dir(x), dy = dir(y);
      const sub3 = (p: number[], q: number[]) => [p[0] - q[0], p[1] - q[1], p[2] - q[2]], dot3 = (p: number[], q: number[]) => p[0] * q[0] + p[1] * q[1] + p[2] * q[2], len3 = (p: number[]) => Math.hypot(p[0], p[1], p[2]);
      pair.centre_distance = round(len3(sub3(x.at, y.at)));
      pair.offset = sub3(y.at, x.at).map((v) => round(v));
      if (dx && dy) {
        const c = Math.max(-1, Math.min(1, dot3(dx, dy)));
        const lineLike = !(x.normal && y.normal);
        pair.angle = round((Math.acos(lineLike ? Math.abs(c) : c) * 180) / Math.PI, 3);
        const parallel = Math.abs(Math.abs(c) - 1) < 1e-6;
        if (parallel && x.normal && y.normal) pair.plane_distance = round(Math.abs(dot3(sub3(y.at, x.at), x.normal)));
        else if (parallel && !x.normal && !y.normal) { const d = sub3(y.at, x.at), along = dot3(d, dx); pair.axis_distance = round(len3([d[0] - dx[0] * along, d[1] - dx[1] * along, d[2] - dx[2] * along])); }
        else if (parallel || Math.abs(c) < 1e-6) { const pl = x.normal ? x : y.normal ? y : null, o = pl === x ? y : x; if (pl && Math.abs(c) < 1e-6) pair.distance_to_plane = round(Math.abs(dot3(sub3(o.at, pl.at), pl.normal))); }
      } else if ((x.normal || y.normal)) { const pl = x.normal ? x : y, o = pl === x ? y : x; pair.distance_to_plane = round(Math.abs(dot3(sub3(o.at, pl.at), pl.normal))); }
      out.between = pair;
    }
    // the kernel's exact numbers where it can give them (one model: a part studio)
    if (scene.exact) {
      try {
        const ex = await scene.exact(found.map((f: { part: ScenePart; kind: GeoKind; name: string }) => ({ kind: f.kind, body: f.part.body, name: f.name })));
        (ex.items || []).forEach((e: any, i: number) => {
          const row = out.items[i]; if (!row) return;
          if (typeof e.area === "number") row.area = round(e.area); if (typeof e.length === "number") row.length = round(e.length);
          if (typeof e.radius === "number") row.radius = round(e.radius); if (typeof e.perimeter === "number") row.perimeter = round(e.perimeter);
        });
        if (ex.pair && out.between) {
          if (ex.pair.min) { out.between.min_distance = round(ex.pair.min.distance); out.between.nearest_points = [ex.pair.min.a.map((v: number) => round(v, 3)), ex.pair.min.b.map((v: number) => round(v, 3))]; }
          // two flat faces keep the angle between their normals (180: they face each other); a line has no sense, so 0 to 90
          if (typeof ex.pair.angle === "number" && !(infos[0].g.normal && infos[1].g.normal)) out.between.angle = round(ex.pair.angle, 3);
          if (typeof ex.pair.normalDistance === "number") out.between.parallel_distance = round(ex.pair.normalDistance);
        }
      } catch (e) { /* the estimates from the tessellation stand */ }
    }
    const area = infos.reduce((n: number, i: any) => n + (i.g.area || 0), 0), length = infos.reduce((n: number, i: any) => n + (i.g.kind === "edge" ? i.g.length || 0 : 0), 0);
    if (infos.length > 1 && area) out.total_area_mm2 = round(area);
    if (infos.length > 1 && length) out.total_length_mm = round(length);
  }
  if (Array.isArray(a.between) && a.between.length === 2) {
    const [pa, pb] = a.between.map((k: any) => partsNamed(scene, k, "between")[0]);
    if (pa === pb) throw new McpToolError(`between needs two different ${scene.partWord}s.`);
    out.clearance = { a: pa.name, b: pb.name, ...(await clearanceOf(scene, pa, pb)) };
    if (out.clearance.distance_mm === 0) out.clearance.note = "They touch or overlap: cad_check says by how much.";
  } else if (a.between !== undefined) throw new McpToolError(`between is two ${scene.partWord}s: [a, b] by name or id.`);
  if (!out.items && !out.clearance) {
    const m = massOfScene(scene);
    out[scene.partWord === "body" ? "bodies" : "instances"] = m.parts; out.total = m.total;
  }
  if (scene.problems.length) out.problems = scene.problems;
  return { result: out };
}

async function check(req: McpRequest): Promise<McpReply> {
  const scene = await sceneOf(req), a = req.args || {};
  const all = ["validity", "interference", "clearance", "thickness", ...ANALYSIS_CHECKS, ...SIMULATION_CHECKS];
  const want: string[] = Array.isArray(a.checks) && a.checks.length ? a.checks.map((c: any) => String(c).toLowerCase()) : ["validity", "interference"];
  const odd = want.filter((c) => !all.includes(c));
  if (odd.length) throw new McpToolError(`checks are any of ${all.join(", ")} (validity and interference when left out).`);
  const out: any = { document: scene.document, units: "mm" };
  const findings: string[] = [];
  if (want.includes("validity")) {
    out.validity = { ok: !scene.problems.some((p) => /: failed: /.test(p)), problems: scene.problems, [scene.partWord === "body" ? "bodies" : "instances"]: scene.parts.length };
    if (!scene.parts.length) findings.push("There is nothing built yet.");
    for (const p of scene.problems) if (/: failed: /.test(p)) findings.push(p);
  }
  if (want.includes("interference")) {
    const r = await interferenceOf(scene);
    out.interference = { clashes: r.clashes, pairs_checked: r.checked, ...(r.skipped.length ? { not_checked: r.skipped } : {}) };
    for (const c of r.clashes) findings.push(`${c.a} and ${c.b} overlap by ${c.volume_mm3 === null ? "an amount the kernel could not find" : c.volume_mm3 + " mm3"}.`);
  }
  if (want.includes("clearance")) {
    const limit = typeof a.min_clearance === "number" && a.min_clearance > 0 ? a.min_clearance : null;
    const parts = scene.parts.filter((p) => p.shape), pairs: any[] = [];
    const boxes = parts.map((p) => placedBox(p.mesh, p.transform));
    let n = 0;
    for (let i = 0; i < parts.length && n < 40; i++) for (let j = i + 1; j < parts.length && n < 40; j++) {
      if (parts[i].owner === parts[j].owner || !boxesMeet(boxes[i], boxes[j], limit ?? 5)) continue;
      n++;
      const c = await clearanceOf(scene, parts[i], parts[j]);
      if (c.distance_mm !== null) pairs.push({ a: parts[i].name, b: parts[j].name, ...c });
    }
    pairs.sort((x, y) => x.distance_mm - y.distance_mm);
    out.clearance = { pairs: pairs.slice(0, 20), note: `Pairs whose boxes come within ${limit ?? 5} mm of each other, nearest first; 0 means touching or overlapping.` };
    if (limit !== null) for (const c of pairs) if (c.distance_mm > 0 && c.distance_mm < limit) findings.push(`${c.a} and ${c.b} are ${c.distance_mm} mm apart, under the ${limit} mm asked for.`);
  }
  if (want.includes("thickness")) {
    const limit = typeof a.min_wall === "number" && a.min_wall > 0 ? a.min_wall : null;
    out.thickness = scene.parts.slice(0, 12).map((p) => {
      const t = minThickness(p.mesh);
      if (t && limit !== null && t.min < limit) findings.push(`${p.name} is ${t.min} mm thin near [${t.at.join(", ")}], under the ${limit} mm asked for.`);
      return t ? { [scene.partWord]: p.name, min_wall_mm: t.min, near: t.at, samples: t.samples } : { [scene.partWord]: p.name, min_wall_mm: null };
    });
    out.thickness_note = "An estimate by sampling straight through the material from points of the surface (in the part's own space); it finds thin walls, not every sliver.";
  }
  analysisChecks(scene.k, scene.parts, scene.partWord, a, want, out, findings, (m) => new McpToolError(m));
  const bent = simulationChecks({ parts: scene.parts, partWord: scene.partWord, mesh: (p) => standingMesh(p), faces: (ref, what) => geometryNamed(scene, ref, what), named: (key) => partsNamed(scene, key), studies: scene.studies, fail: (m) => new McpToolError(m) }, a, want, out, findings);
  out.ok = findings.length === 0;
  out.findings = findings;
  if (bent) {
    const v = typeof bent.view === "string" && bent.view.toLowerCase() in VIEWS ? { view: bent.view.toLowerCase() as ViewName } : Array.isArray(bent.view) && bent.view.length === 3 ? { direction: bent.view as [number, number, number] } : { view: "iso" as ViewName };
    const png = encodePng(renderMeshes(bent.meshes, { ...v, width: 900, height: 675, vertexColors: bent.vertexColors }));
    return { result: out, png: typeof W.Buffer !== "undefined" ? W.Buffer.from(png).toString("base64") : "" };
  }
  return { result: out };
}

// ---------------------------------------------------------------- the tools: looking

const PALETTE = [0x9db4cf, 0xd3b58f, 0xa7c9a1, 0xcfa3b8, 0xb0a8d6, 0xc9c48f];
const SECTION_PLANES: { [k: string]: [number, number, number] } = { top: [0, 0, 1], front: [0, -1, 0], right: [1, 0, 0], x: [1, 0, 0], y: [0, 1, 0], z: [0, 0, 1] };

/** The parts a picture shows: all of them, or the ones `bodies` / `instances` names. */
function drawnParts(scene: Scene, a: any): ScenePart[] {
  const only = a[scene.partWord === "body" ? "bodies" : "instances"] ?? a.only;
  return only !== undefined && only !== null && !(Array.isArray(only) && !only.length) ? partsNamed(scene, only, "only") : scene.parts;
}

const SHOW = ["sketches", "reference", "planes", "axes", "points", "curves"];
const SKETCH_BLUE = 0x2563eb, SKETCH_PALE = 0x8fa8d8, DATUM_MAGENTA = 0xb4279a;

/** Sketches and reference geometry as the picture draws them over the model (`show`). */
export function overlaysOf(drawn: NonNullable<Scene["drawn"]>, show: readonly string[]): { curves: NonNullable<RenderOptions["curves"]>; points: NonNullable<RenderOptions["points"]>; shown: { [k: string]: number } } {
  const curves: NonNullable<RenderOptions["curves"]> = [], points: NonNullable<RenderOptions["points"]> = [], shown: { [k: string]: number } = {};
  const want = (k: string): boolean => show.includes(k) || (k !== "sketches" && show.includes("reference"));
  const count = (k: string): void => { shown[k] = (shown[k] || 0) + 1; };
  if (want("sketches")) for (const sk of drawn.sketches) {
    for (const c of sk.curves) curves.push({ points: c.points, color: c.construction ? SKETCH_PALE : SKETCH_BLUE });
    for (const q of sk.points) points.push({ at: q.position, color: SKETCH_BLUE });
    count("sketches");
  }
  for (const d of drawn.datums) {
    if (d.kind === "plane" && d.frame && want("planes")) {
      const c = d.centre || d.frame.origin, h = (d.size || 20) / 2, x = d.frame.x, y = d.frame.y, pts: number[] = [];
      for (const [u, v] of [[-h, -h], [h, -h], [h, h], [-h, h]]) pts.push(c[0] + x[0] * u + y[0] * v, c[1] + x[1] * u + y[1] * v, c[2] + x[2] * u + y[2] * v);
      curves.push({ points: pts, color: DATUM_MAGENTA, closed: true }); count("planes");
    } else if (d.kind === "axis" && d.origin && d.dir && want("axes")) {
      const h = (d.length || 20) / 2;
      curves.push({ points: [d.origin[0] - d.dir[0] * h, d.origin[1] - d.dir[1] * h, d.origin[2] - d.dir[2] * h, d.origin[0] + d.dir[0] * h, d.origin[1] + d.dir[1] * h, d.origin[2] + d.dir[2] * h], color: DATUM_MAGENTA }); count("axes");
    } else if (d.kind === "point" && d.at && want("points")) { points.push({ at: d.at, color: DATUM_MAGENTA }); count("points"); }
    else if (d.kind === "curve" && d.points && want("curves")) {
      // a curve of several pieces has a NaN point between them
      let piece: number[] = [];
      const flush = (): void => { if (piece.length >= 6) curves.push({ points: piece, color: DATUM_MAGENTA }); piece = []; };
      for (let i = 0; i + 2 < d.points.length; i += 3) { if (Number.isFinite(d.points[i])) piece.push(d.points[i], d.points[i + 1], d.points[i + 2]); else flush(); }
      flush(); count("curves");
    }
  }
  return { curves, points, shown };
}

/** The picture of a scene as cad_render_view asks for it.  `frames` gives each cell of a sheet its own placements. */
export function renderScene(scene: Scene, a: any, frames?: { transforms: (number[] | null)[]; label: string }[]): { png: string; info: any } {
  const viewNames = Object.keys(VIEWS);
  const viewOf = (v: any): ViewName | [number, number, number] => {
    if (Array.isArray(v) && v.length === 3 && v.every((x: any) => typeof x === "number" && Number.isFinite(x)) && Math.hypot(v[0], v[1], v[2]) > 1e-9) return v as [number, number, number];
    const name = String(v || "iso").toLowerCase();
    if (!(name in VIEWS)) throw new McpToolError(`view is one of ${viewNames.join(", ")}, or a direction to look along as [x, y, z].`);
    return name as ViewName;
  };
  const parts = drawnParts(scene, a);
  const index = new Map(parts.map((p, i) => [p, i]));
  const o: RenderOptions = { edges: a.edges !== false, colors: parts.map((p, i) => p.color ?? PALETTE[i % PALETTE.length]), transforms: parts.map((p) => p.transform) };
  const info: any = {};
  if (a.zoom_to !== undefined && a.zoom_to !== null) {
    const targets = partsNamed(scene, a.zoom_to, "zoom_to");
    const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
    for (const p of targets) { const b = placedBox(p.mesh, p.transform); for (let i = 0; i < 3; i++) { lo[i] = Math.min(lo[i], b[i]); hi[i] = Math.max(hi[i], b[i + 3]); } }
    const pad = Math.max(hi[0] - lo[0], hi[1] - lo[1], hi[2] - lo[2]) * 0.15;
    o.frame = [lo[0] - pad, lo[1] - pad, lo[2] - pad, hi[0] + pad, hi[1] + pad, hi[2] + pad];
    info.zoomed_to = targets.map((p) => p.name);
  }
  if (a.show !== undefined && a.show !== null) {
    const show = asList(a.show).map((x) => x.trim().toLowerCase()).filter(Boolean);
    const odd = show.filter((x) => !SHOW.includes(x));
    if (odd.length) throw new McpToolError(`show is a list of ${SHOW.map((x) => `"${x}"`).join(", ")} ("reference" is planes, axes, points and curves together).`);
    if (!scene.drawn) info.show_note = "Only a part studio has sketches and reference geometry to draw.";
    else if (show.length) {
      const over = overlaysOf(scene.drawn, show);
      o.curves = over.curves; o.points = over.points; info.shown = over.shown;
      if (!Object.keys(over.shown).length) info.show_note = "The part studio has none of those built.";
      else info.show_note = "Drawn over the model and seen through it: sketches blue (construction pale), reference geometry magenta.";
    }
  }
  if (Array.isArray(a.highlight) && a.highlight.length) {
    const lit: NonNullable<RenderOptions["highlight"]> = [];
    a.highlight.slice(0, 40).forEach((h: any, i: number) => { for (const g of geometryNamed(scene, h, `highlight[${i}]`)) { const at = index.get(g.part); if (at !== undefined && g.kind !== "vertex") lit.push({ mesh: at, kind: g.kind, name: g.name }); } });
    o.highlight = lit; info.highlighted = lit.length;
  }
  if (a.section !== undefined && a.section !== null) {
    const sct = typeof a.section === "string" ? { plane: a.section } : a.section;
    const n = typeof sct.plane === "string" ? SECTION_PLANES[sct.plane.toLowerCase()] : Array.isArray(sct.normal) && sct.normal.length === 3 ? sct.normal : null;
    if (!n || !n.every((v: any) => typeof v === "number" && Number.isFinite(v)) || Math.hypot(n[0], n[1], n[2]) < 1e-9) throw new McpToolError("section is { plane: \"top\" | \"front\" | \"right\" (or \"x\", \"y\", \"z\"), offset?: mm, flip?: true }, or { normal: [x, y, z], point: [x, y, z] }: what lies on the side the normal points to is cut away.");
    const len = Math.hypot(n[0], n[1], n[2]), unit: [number, number, number] = [n[0] / len, n[1] / len, n[2] / len];
    let point: [number, number, number];
    if (Array.isArray(sct.point) && sct.point.length === 3) point = sct.point;
    else {
      // through the middle of what is drawn, moved along the normal by `offset`
      const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
      for (const p of parts) { const b = placedBox(p.mesh, p.transform); for (let i = 0; i < 3; i++) { lo[i] = Math.min(lo[i], b[i]); hi[i] = Math.max(hi[i], b[i + 3]); } }
      const mid = parts.length ? [(lo[0] + hi[0]) / 2, (lo[1] + hi[1]) / 2, (lo[2] + hi[2]) / 2] : [0, 0, 0], off = typeof sct.offset === "number" ? sct.offset : 0;
      point = [mid[0] + unit[0] * off, mid[1] + unit[1] * off, mid[2] + unit[2] * off];
    }
    const normal: [number, number, number] = sct.flip ? [-unit[0], -unit[1], -unit[2]] : unit;
    o.section = { point, normal };
    info.section = { point: point.map((v) => round(v, 3)), cut_away_side: normal, note: "Where the plane cuts through a solid the cut is filled, darker, with hatch lines (each part's lean its own way); an open surface has no fill. Without point the plane goes through the middle of what is drawn; offset moves it from there along the normal." };
  }
  const meshes = parts.map((p) => p.mesh);
  // a section with no view asked for is looked at from the side that was cut away, a little from above: the cut faces the camera
  let sectionView: [number, number, number] | null = null;
  if (o.section && a.view === undefined && !(Array.isArray(a.views) && a.views.length)) {
    const n = o.section.normal, iso = [-1, 1, -1], along = iso[0] * n[0] + iso[1] * n[1] + iso[2] * n[2];
    sectionView = [0, 1, 2].map((i) => -n[i] + 0.45 * (iso[i] - along * n[i])) as [number, number, number];
  }
  const many = Array.isArray(a.views) && a.views.length ? a.views.slice(0, 6).map(viewOf) : null;
  const cells = frames && frames.length ? frames.length : many ? many.length : 1;
  const width = Math.max(300, Math.min(cells > 1 ? 2000 : 1600, Math.round(Number(a.width_px) || (cells > 1 ? 1200 : 900))));
  let pic;
  if (frames && frames.length) {
    const v = viewOf(a.view);
    // every step of the motion framed alike: on all the steps together
    const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
    for (const f of frames) parts.forEach((p, i) => { const b = placedBox(p.mesh, f.transforms[i]); for (let k = 0; k < 3; k++) { lo[k] = Math.min(lo[k], b[k]); hi[k] = Math.max(hi[k], b[k + 3]); } });
    pic = renderSheet(meshes, frames.map(() => v), { ...o, width, frame: o.frame || (Number.isFinite(lo[0]) ? [...lo, ...hi] : undefined) }, (i) => ({ transforms: frames[i].transforms }));
    info.view = v; info.cells = frames.map((f) => f.label);
  } else if (many && many.length > 1) { pic = renderSheet(meshes, many, { ...o, width }); info.views = many; info.cells = "left to right, top to bottom: " + many.map((v: any) => (typeof v === "string" ? v : `[${v.join(", ")}]`)).join(", "); }
  else {
    const v = many ? many[0] : sectionView || viewOf(a.view);
    pic = renderMeshes(meshes, { ...o, width, height: Math.round(width * 0.75), ...(typeof v === "string" ? { view: v as ViewName } : { direction: v }) });
    info.view = v;
  }
  const png = encodePng(pic);
  info.image_px = [pic.width, pic.height];
  return { png: typeof W.Buffer !== "undefined" ? W.Buffer.from(png).toString("base64") : "", info };
}

async function renderView(req: McpRequest): Promise<McpReply> {
  const scene = await sceneOf(req), a = req.args || {};
  const frames = (scene as any).frames as { transforms: (number[] | null)[]; label: string }[] | undefined;
  const { png, info } = renderScene(scene, a, frames);
  const word = scene.partWord === "body" ? "bodies" : "instances";
  return {
    result: { document: scene.document, ...info, [word]: Array.from(new Set(drawnParts(scene, a).map((b) => b.name))), ...(drawnParts(scene, a).length < scene.parts.length ? { not_drawn: scene.parts.length - drawnParts(scene, a).length } : {}), problems: scene.problems,
      note: scene.parts.length ? "Orthographic, framed on what is drawn. The triad in the corner is X red, Y green, Z blue (Z up)." : `There is nothing to draw yet.` },
    png,
  };
}

// ---------------------------------------------------------------- a part of a board, moved from the model

/** What a board part is to be lined up with, found in the scene and measured, where it stands. */
async function targetOf(scene: Scene, v: any): Promise<Target> {
  if (typeof v === "string" && v.trim()) {
    // one word: a default plane, or a feature that makes reference geometry
    const low = v.trim().toLowerCase(), f = (scene.features || []).find((x) => x.id === v || x.name.toLowerCase() === low);
    v = ["top", "front", "right"].includes(low) ? { kind: "plane", plane: low } : f ? { kind: "datum", feature: f.id } : v;
  }
  if (v && typeof v === "object" && !v.kind) for (const kind of ["face", "edge", "vertex"]) if (v[kind] !== undefined) v = { ...v, kind, ...(typeof v[kind] === "string" ? { name: v[kind] } : { pick: v[kind] }) };
  if (scene.aim && v && (v.kind === "plane" || v.kind === "datum" || v.kind === "sketch")) {
    const f = (scene.features || []).find((x) => x.id === v.feature) || (scene.features || []).find((x) => x.name.toLowerCase() === String(v.feature || "").toLowerCase());
    if (v.kind !== "plane" && !f) throw new McpToolError(`to: there is no feature "${v.feature}".`);
    const geometry = await scene.aim(v.kind === "plane" ? { kind: "plane", plane: String(v.plane || "").toLowerCase() } : { kind: v.kind, feature: f!.id, ...(v.kind === "sketch" ? { entity: v.entity ?? null } : {}) });
    return { geometry, label: describeAim(v.kind, geometry, v.kind === "plane" ? `${String(v.plane)[0].toUpperCase()}${String(v.plane).slice(1).toLowerCase()} plane` : f!.name) };
  }
  if (!v || typeof v !== "object" || !["face", "edge", "vertex"].includes(v.kind)) throw new McpToolError(`to is what the part lines up with: { kind: "face" | "edge" | "vertex", ${scene.partWord}, name or pick } (cad_find_geometry lists them)${scene.aim ? ', { kind: "plane", plane: "right" }, { kind: "datum", feature: "Axis 1" } or { kind: "sketch", feature, entity }' : ""}.`);
  const found = geometryNamed(scene, v, "to");
  if (found.length > 1) throw new McpToolError(`to finds ${found.length} ${v.kind}s, and the part lines up with one. Leave "all" out, or narrow the pick (nearest: [x, y, z]).`);
  const { part, name } = found[0];
  if (!part.topo || !scene.k) throw new McpToolError(`${part.name} is not built here, so nothing can be lined up with it.`);
  // the seam of a round edge or wall is the edge or the wall (boardmove/place.ts)
  const m = meant(part.mesh, v.kind, name);
  const here: Aimed = await kernelCall(scene.k, "aim", { target: { ...m, body: part.body } }, { bodies: [{ id: part.body, name: part.name, rev: 0, createdBy: "", shape: part.shape as Shape, topo: part.topo }], sketches: {} });
  const t = part.transform, turn = (d: number[]): [number, number, number] => (t ? [t[0] * d[0] + t[1] * d[1] + t[2] * d[2], t[4] * d[0] + t[5] * d[1] + t[6] * d[2], t[8] * d[0] + t[9] * d[1] + t[10] * d[2]] : [d[0], d[1], d[2]]);
  const at = turn(here.at), geometry: Aimed = { kind: here.kind, at: t ? [at[0] + t[3], at[1] + t[7], at[2] + t[11]] : at, way: here.way && turn(here.way) };
  return { geometry, label: describeAim(m.kind, geometry, part.name) };
}

async function moveBoardPart(req: McpRequest & { beforeBoardWrite?: (docId: string) => void }): Promise<McpReply> {
  const p = needProject(req), a = req.args || {}, dry = a.dry_run === true;
  const scene = await sceneOf(req), boards = scene.boards ? scene.boards() : [];
  let plan: ReturnType<typeof planBoardMove>;
  try { plan = planBoardMove(boards, a, a.to === undefined || a.to === null ? null : await targetOf(scene, a.to), { space: scene.kind === "assembly" ? "assembly space" : "the part studio" }); }
  catch (e) { if (e instanceof MoveError) throw new McpToolError(e.message); throw e; }
  const { board, change, after } = plan, said = { document: scene.document, ...plan.said, ...(scene.problems.length ? { problems: scene.problems } : {}) };
  if (!change || !after) return { result: said };
  if (dry) return { result: { ...said, dry_run: true, note: "Nothing was changed: this is where the part would be." } };
  needWrite(req, p);
  const no = board.readOnly();
  if (no) throw new McpToolError(`${plan.name} was not moved. ${no}`);
  req.beforeBoardWrite?.(board.docId);
  const stored = await board.write([change]);
  if (!stored.ok) throw new McpToolError(`${plan.name} was not moved. ${stored.why}`);
  // the board is another domain's document: the change is recorded as one of the board's own, and undone like one
  const undo = undoOfMove(board.doc(), plan.id, plan.before, after);
  return { result: said, ...(undo ? { record: { docId: board.docId, title: plan.title, edits: plan.edits, undo: { domain: "pcb", ...undo } } } : {}) };
}

async function describe(req: McpRequest): Promise<McpReply> {
  const scene = await sceneOf(req);
  const m = massOfScene(scene);
  const lines: string[] = [];
  const word = scene.partWord === "body" ? "bodies" : "instances";
  const count = new Set(scene.parts.map((p) => p.owner)).size;
  lines.push(`${scene.document} (${scene.kind}): ${count} ${count === 1 ? scene.partWord : word}${count !== scene.parts.length ? ` (${scene.parts.length} parts)` : ""}` + (m.total.bbox_mm ? `, ${m.total.bbox_mm.size.join(" × ")} mm overall` : "") + (m.total.mass_g !== undefined ? `, ${m.total.mass_g} g` : "") + ".");
  scene.parts.slice(0, 40).forEach((p, i) => lines.push("- " + describePart(p.name, p.mesh, { transform: p.transform, box: m.boxes[i], volume: m.parts[i].volume_mm3, mass_g: m.parts[i].mass_g, material: p.material })));
  if (scene.parts.length > 40) lines.push(`- … and ${scene.parts.length - 40} more.`);
  lines.push(...scene.notes);
  if (scene.problems.length) lines.push("Problems: " + scene.problems.join(" | "));
  return { result: lines.join("\n") };
}

// ---------------------------------------------------------------- the tools: files out and in

const MIME: { [ext: string]: string } = { step: "model/step", stl: "model/stl", "3mf": "model/3mf", obj: "model/obj", glb: "model/gltf-binary", brep: "application/octet-stream", dxf: "image/vnd.dxf", svg: "image/svg+xml" };

/**
 * A feature list built headless and written as a file: what another domain's tool uses to hand over a model it planned
 * (the board editor's enclosure_from_board, a board-enclosure feature).  STEP has one named product per body; STL is
 * every body in one mesh.
 */
export async function featureModelFile(features: FeatureInput[], format: "step" | "stl"): Promise<{ data: Uint8Array; parts: string[]; triangles?: number }> {
  const k = await kernel();
  const engine = new RegenEngine(k, FEATURES);
  const result = await engine.regenerate(features, features.length);
  const failed = result.features.find((f) => f.status === "error");
  if (failed) throw new McpToolError(failed.message || "The model could not be built.");
  const bodies = engine.state.bodies;
  if (!bodies.length) throw new McpToolError("The model has no solids.");
  const list: ExportPart[] = bodies.map((b) => ({ id: b.id, name: b.name, shape: b.shape as Shape, color: null }));
  if (format === "step") return { data: writeStep(k, list, { schema: "AP214", unit: "mm" }), parts: list.map((x) => x.name) };
  const meshes: MeshPart[] = list.map((x) => meshOf(k, x.shape, RESOLUTIONS.fine, x.name, x.color));
  return { data: writeStlBinary(meshes), parts: list.map((x) => x.name), triangles: triangleCount(meshes) };
}

async function exportTool(req: McpRequest): Promise<McpReply> {
  const p = needProject(req), a = req.args || {};
  const format = String(a.format || "step").toLowerCase().replace(/^\./, "").replace("stp", "step");
  if (!(format in MIME)) throw new McpToolError(`format is one of ${Object.keys(MIME).join(", ")} (dxf and svg are the outline of a flat face or a sketch).`);
  let data: Uint8Array, stem: string, extra: any = {};
  if (format === "dxf" || format === "svg") {
    const s = await studio(req), doc = await s.doc(), built = await s.regen(doc);
    let drawing;
    const unit0: LengthUnit = ["mm", "cm", "m", "in"].includes(a.unit) ? a.unit : "mm";
    if (a.flat_pattern) {
      // a sheet metal part laid flat: outline on CUT, bend lines on BEND_UP and BEND_DOWN (kernel/ops/sheetmetal-ops.ts)
      if (format !== "dxf") throw new McpToolError("A flat pattern is written as dxf.");
      let r: any;
      try { r = await service(built, "sm-flat-pattern", { dxf: true, scale: 1 / UNIT_MM[unit0], insunits: { mm: 4, cm: 5, m: 6, in: 1 }[unit0] }); }
      catch (e) { throw new McpToolError(`The flat pattern could not be made: ${e instanceof Error ? e.message : String(e)}`); }
      const pieces: any[] = ((r && r.models) || []).flatMap((m: any) => m.pieces || []);
      if (!pieces.length) throw new McpToolError(`${s.entry.path} has no sheet metal model to lay flat (cad_feature_types { family: "sheetmetal" }).`);
      const low = typeof a.flat_pattern === "string" ? a.flat_pattern.toLowerCase() : "";
      const piece = low ? pieces.find((x) => String(x.name).toLowerCase() === low) : pieces[0];
      if (!piece || !piece.dxf) throw new McpToolError(`There is no flat pattern "${a.flat_pattern}". The flat patterns are: ${pieces.map((x) => x.name).join(", ")}.`);
      const text: string = piece.dxf;
      data = new W.TextEncoder().encode(text); stem = `${piece.name} flat`;
      extra = { flat_pattern: piece.name, size_mm: [round(piece.bbox[2] - piece.bbox[0], 3), round(piece.bbox[3] - piece.bbox[1], 3)], ...(pieces.length > 1 ? { others: pieces.filter((x) => x !== piece).map((x) => x.name) } : {}) };
      if (text.length <= 12000 && a.inline !== false) extra.content = text;
    } else {
    if (typeof a.sketch === "string" && a.sketch) {
      const features = featuresOf(doc), low = a.sketch.toLowerCase();
      const f = features.find((x) => x.id === a.sketch) || features.find((x) => x.name.toLowerCase() === low);
      if (!f || f.featureType !== "sketch") throw new McpToolError(`There is no sketch "${a.sketch}". The sketches are: ${features.filter((x) => x.featureType === "sketch").map((x) => x.name).join(", ") || "(none)"}.`);
      drawing = sketchDrawing(f.params.sketch as SketchData, f.name); stem = f.name;
    } else if (a.face) {
      const scene: Scene = { document: s.entry.path, kind: "part studio", k: built.k, parts: studioParts(doc, built), problems: [], notes: [], partWord: "body", refOf: (part, kind, name) => ({ kind, body: part.body, name }), features: featuresOf(doc).map((f) => ({ id: f.id, name: f.name })) };
      const found = geometryNamed(scene, { kind: "face", ...(typeof a.face === "object" ? a.face : { pick: a.face }) }, "face");
      const ref = { kind: "face" as const, body: found[0].part.body, name: found[0].name };
      const k = built.k, mine: { delete(): void }[] = []; k.scope = mine;
      try {
        const r = resolveRef(built.engine.state, ref), frame = k.faceFrame(r.shape as never);
        if (!frame) throw new McpToolError("That face is not flat. Pick a flat face (cad_find_geometry { pick: { type: \"plane\" } }), or export a sketch.");
        drawing = faceOutline(k, r.shape, frame);
      } finally { k.scope = null; for (const o of mine.reverse()) { try { o.delete(); } catch (x) { /* gone */ } } }
      stem = `${baseName(s.entry.path).replace(/\.jpart$/, "")} face`;
    } else throw new McpToolError(`A ${format} is the outline of one flat face or of a sketch, or a sheet metal part's flat pattern: give face ({ kind: "face", body, name } or a pick such as "top"), sketch (a sketch's name) or flat_pattern: true.`);
    const text = format === "dxf" ? writeDxf(drawing, unit0, 1 / UNIT_MM[unit0]) : writeSvg(drawing, unit0, 1 / UNIT_MM[unit0]);
    data = new W.TextEncoder().encode(text);
    extra = { curves: drawing.curves.length };
    if (text.length <= 12000 && a.inline !== false) extra.content = text;
    }
  } else {
    const scene = await sceneOf(req);
    const key = a[scene.partWord === "body" ? "bodies" : "instances"] ?? a.only;
    const parts = (key === undefined || key === null || (Array.isArray(key) && !key.length) ? scene.parts : partsNamed(scene, key)).filter((x) => x.shape);
    const k = scene.k;
    if (!k || !parts.length) throw new McpToolError(scene.parts.length ? "None of those parts has a solid this host can write." : `There is nothing to export yet in ${scene.document}.`);
    // a file of another configuration than the default says which
    stem = baseName(scene.document).replace(/\.(jpart|jasm)$/, "") + (scene.configuration ? ` (${scene.configuration})` : "");
    if (scene.configuration) extra.configuration = scene.configuration;
    const mine: { delete(): void }[] = []; k.scope = mine;
    const made: Shape[] = [];
    try {
      const names = new Map<string, number>();
      const list: ExportPart[] = parts.map((x) => {
        const n = (names.get(x.name) || 0) + 1; names.set(x.name, n);
        const shape = x.transform ? placed(k, x.shape as Shape, x.transform) : (x.shape as Shape);
        if (x.transform) made.push(shape);
        const c = x.color;
        return { id: x.id + ":" + n, name: n > 1 ? `${x.name} ${n}` : x.name, shape, color: c !== undefined ? [((c >> 16) & 255) / 255, ((c >> 8) & 255) / 255, (c & 255) / 255] : null };
      });
      const unit = ["mm", "cm", "m", "in"].includes(a.unit) ? a.unit : "mm";
      if (format === "step") data = writeStep(k, list, { schema: a.schema === "AP242" ? "AP242" : "AP214", unit });
      else if (format === "brep") data = writeBrep(k, list);
      else {
        // resolution: a name, or the largest gap to the true surface (deflection, mm) and the largest angle between neighbours
        const named = RESOLUTIONS[(["coarse", "medium", "fine"].includes(a.resolution) ? a.resolution : "medium") as keyof typeof RESOLUTIONS];
        const res: MeshResolution = typeof a.deflection === "number" || typeof a.angle === "number" ? { deflection: typeof a.deflection === "number" ? a.deflection : named.deflection, angleDeg: typeof a.angle === "number" ? a.angle : named.angleDeg } : named;
        const meshes: MeshPart[] = list.map((x) => meshOf(k, x.shape, res, x.name, x.color));
        extra.triangles = triangleCount(meshes);
        // the file's unit: millimetres are divided by it (glTF is always metres)
        const scale = 1 / UNIT_MM[unit as LengthUnit];
        if (format !== "glb" && unit !== "mm") extra.unit = unit;
        data = format === "stl" ? (a.ascii === true ? writeStlAscii(meshes, scale) : writeStlBinary(meshes, scale)) : format === "3mf" ? await write3mf(meshes, unit, scale) : format === "obj" ? writeObj(meshes, scale) : writeGlb(meshes);
      }
      extra.parts = list.map((x) => x.name);
    } catch (e) { if (e instanceof McpToolError) throw e; throw new McpToolError(`The ${format.toUpperCase()} file could not be written: ${e instanceof Error && e.message ? e.message : k.describe(e)}`); }
    finally { k.scope = null; for (const o of mine.reverse()) { try { o.delete(); } catch (x) { /* gone */ } } for (const s of made) { try { s.delete(); } catch (x) { /* gone */ } } }
    if (scene.problems.length) extra.problems = scene.problems;
  }
  const name = `${(typeof a.name === "string" && a.name.trim() ? a.name.trim() : stem).replace(/[\\/:*?"<>|]/g, "-").replace(/\.[a-z0-9]+$/i, "")}.${format}`;
  let stored: any;
  try { stored = await api(req, `/api/projects/${p.projectId}/exports?name=${encodeURIComponent(name)}`, { method: "POST", headers: { "content-type": "application/octet-stream" }, body: data }); }
  catch (e) { throw new McpToolError(`The file was written (${data.length} bytes) but could not be stored on the server: ${e instanceof Error ? e.message : String(e)}`); }
  rememberExport(p.projectId, stored.name, stored.id);
  const link = `${a.__site || req.base}${stored.path}`;
  return {
    result: { file: stored.name, format, size_kb: Math.round(stored.bytes / 102.4) / 10, download: link, resource: `junction://exports/${stored.id}`, kept_days: stored.keptDays, ...extra,
      note: "The download link opens for members of the project signed in to the site; an MCP client can read the same file as the resource (resources/read). Lengths are millimetres unless unit says otherwise." },
    links: [{ uri: `junction://exports/${stored.id}`, name: stored.name, mimeType: MIME[format] }],
  } as McpReply;
}

/** The exports this process wrote, by project and file name: cad_import takes one back by the name cad_export gave it. */
const madeExports = new Map<string, Map<string, string>>();
function rememberExport(projectId: string, name: string, id: string): void {
  let m = madeExports.get(projectId);
  if (!m) { m = new Map(); madeExports.set(projectId, m); }
  if (m.size > 200) m.clear();
  m.set(String(name).toLowerCase(), String(id));
}

/** The id of an export in what cad_export returned: its resource ("junction://exports/<id>"), its download link, or the id alone. */
export function exportIdOf(v: unknown): string | null {
  if (typeof v !== "string") return null;
  const id = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
  const m = new RegExp(`(?:junction://exports/|/api/exports/)(${id})(?:[/?#]|$)`, "i").exec(v.trim()) || new RegExp(`^(${id})$`, "i").exec(v.trim());
  return m ? m[1].toLowerCase() : null;
}

async function importTool(req: McpRequest): Promise<McpReply> {
  const p = needProject(req), a = req.args || {}; needWrite(req, p);
  let file: McpDocEntry | undefined, bytes = 0;
  /** a STEP text becomes a stored model of the project, as a file a person dropped on it is */
  const store = async (text: string, fallback: string): Promise<void> => {
    if (!/^\s*ISO-10303-21/.test(text)) throw new McpToolError("content must be the text of a STEP file: it starts with ISO-10303-21;");
    if (text.length > 8 * 1024 * 1024) throw new McpToolError("That STEP file is over 8 MB. The person can add it to the project themselves (drop it on the Home tab); then pass its path as file.");
    const stem = (typeof a.name === "string" && a.name.trim() ? a.name.trim() : fallback).replace(/[\\/:*?"<>|]/g, "-").replace(/\.(step|stp)$/i, "");
    const taken = new Set(p.docs.map((d) => d.path.toLowerCase()));
    let path = `models/${stem}.step`; for (let n = 2; taken.has(path.toLowerCase()); n++) path = `models/${stem} ${n}.step`;
    file = await createDocument(req, p, path, text, "model3d"); bytes = text.length;
  };
  // a mesh (STL, OBJ, 3MF): stored as it is and read by the Import mesh feature
  const meshOptions = (): JsonObject => ({ as: a.as === "solid" ? "solid" : "mesh", unit: ["mm", "cm", "m", "in"].includes(a.unit) ? a.unit : "file", scale: typeof a.scale === "number" && a.scale > 0 ? a.scale : 1, split: a.split === "one" ? "one" : "solids", ...(a.reduce === true ? { reduce: true } : {}) });
  const meshStudio = async (stored: McpDocEntry, format: MeshFormat, size: number): Promise<McpReply> => {
    const stem = baseName(stored.path).replace(/\.[^.]+$/, "");
    const path = freePath(p, typeof a.name === "string" && a.name.trim() ? a.name : uniqueStem(p, stem, ".jpart"), ".jpart", "Part Studio");
    const items: Item[] = [
      { id: "studio", type: "studio", units: "mm", rollback: null },
      { id: newId(), type: "feature", featureType: "import-mesh", name: stem, order: "V", params: { file: { docId: stored.docId, path: stored.path, name: baseName(stored.path), ...(size ? { bytes: size } : {}), format }, ...meshOptions() } } as Item,
    ];
    const entry = await createDocument(req, p, path, serializeItemDoc(newItemDoc(PART_STUDIO_KIND, items)), DOC_TYPE);
    const s = studioOf(req, entry);
    const after = await report(s, await s.doc(), { compact: true });
    return { result: { created: path, document: path, from: stored.path, ...after, note: "Every triangle is a flat face; a closed mesh is a solid that features can cut and an assembly can place, an open one a surface. as: \"solid\" (or cad_edit_features set params { as: \"solid\" }) merges the triangles in one plane into one face. Lengths are millimetres." } };
  };
  if (typeof a.file === "string" && /\.(stl|obj|3mf)$/i.test(a.file.trim())) {
    const q = a.file.trim().toLowerCase();
    const meshes = p.docs.filter((d) => /\.(stl|obj|3mf)$/i.test(d.path));
    const found = meshes.find((d) => d.path.toLowerCase() === q) || meshes.find((d) => baseName(d.path).toLowerCase() === q);
    if (!found) throw new McpToolError(`There is no mesh file "${a.file}" in ${p.name}. The mesh files are: ${meshes.map((d) => d.path).join(", ") || "(none)"}. Pass a file's text (ASCII STL, OBJ) or its base64 (binary STL, 3MF; with format) as content, or the person can drop the file on the project's Home tab.`);
    return meshStudio(found, /\.([a-z0-9]+)$/i.exec(found.path)![1].toLowerCase() as MeshFormat, 0);
  }
  if (typeof a.content === "string" && a.content.trim() && !/^\s*ISO-10303-21/.test(a.content)) {
    const want = ["stl", "obj", "3mf"].includes(String(a.format || "").toLowerCase()) ? (String(a.format).toLowerCase() as MeshFormat) : null;
    const enc = new W.TextEncoder();
    let data: Uint8Array = enc.encode(a.content), format = want === "3mf" ? null : meshFormat("", data.subarray(0, 256));
    if (!format || (want && format !== want)) {
      // not text of a mesh file: base64 of a binary one
      const b64 = a.content.replace(/\s+/g, "");
      if (!want || !/^[A-Za-z0-9+/]+=*$/.test(b64)) throw new McpToolError("content must be the text of a STEP file (it starts with ISO-10303-21;), of an ASCII STL or an OBJ file, or the base64 of a binary STL or 3MF file with format: \"stl\" or \"3mf\".");
      data = Uint8Array.from(W.Buffer.from(b64, "base64")); format = want;
    }
    if (data.length > 8 * 1024 * 1024) throw new McpToolError("That mesh file is over 8 MB. The person can add it to the project themselves (drop it on the Home tab); then pass its path as file.");
    try { const read = await readMeshFile(data, format, "mesh"); const n = read.parts.reduce((t, m) => t + m.indices.length / 3, 0); if (n > MAX_FACETS && a.reduce !== true) throw new Error(`The mesh has ${n} triangles; up to ${MAX_FACETS} can be imported. Pass reduce: true to bring it in with that many (fine detail is lost), or reduce it first.`); }
    catch (e) { throw new McpToolError(`content is not a file that can be imported: ${e instanceof Error ? e.message : String(e)} The text of a STEP file starts with ISO-10303-21; a mesh is the text of an ASCII STL or OBJ file, or base64 with format.`); }
    const stem = (typeof a.name === "string" && a.name.trim() ? a.name.trim() : "mesh").replace(/[\\/:*?"<>|]/g, "-").replace(/\.(stl|obj|3mf)$/i, "");
    const taken = new Set(p.docs.map((d) => d.path.toLowerCase()));
    let path = `models/${stem}.${format}`; for (let n = 2; taken.has(path.toLowerCase()); n++) path = `models/${stem} ${n}.${format}`;
    let stored: McpDocEntry;
    try { stored = await createDocument(req, p, path, data, "other"); }
    catch (e) { throw new McpToolError(`The mesh could not be stored with the project: ${e instanceof Error ? e.message : String(e)}`); }
    return meshStudio(stored, format, data.length);
  }
  if (typeof a.file === "string" && a.file.trim()) {
    const q = a.file.trim().toLowerCase();
    const models = p.docs.filter((d) => /\.(step|stp)$/i.test(d.path));
    file = models.find((d) => d.path.toLowerCase() === q) || models.find((d) => d.docId === q) || models.find((d) => baseName(d.path).toLowerCase() === q);
    // not a file of the project: an earlier export, by its resource, its download link, its id or the name it was written under
    // (of that name the newest, which the server knows: another process may have written it, src/mcp.rs)
    const exported = file ? null : exportIdOf(a.file) || (typeof a.__export === "string" ? a.__export : madeExports.get(p.projectId)?.get(q) || null);
    if (!file && exported) {
      let r: any;
      try { r = await W.fetch(`${req.base}/api/exports/${exported}`, { headers: { authorization: `Bearer ${req.token}` } }); } catch (e) { throw new McpToolError("The server could not be reached from the tool host. Try again."); }
      if (!r.ok) throw new McpToolError(r.status === 404 ? `The export "${a.file}" is no longer kept (exports are kept for a limited time). Export again, or pass the STEP text as content.` : `The export "${a.file}" could not be read (${r.status}): it must be an export of a project this person is a member of.`);
      const data = new Uint8Array(await r.arrayBuffer());
      const head = new W.TextDecoder().decode(data.subarray(0, 64));
      if (!/^\s*ISO-10303-21/.test(head)) throw new McpToolError(`The export "${a.file}" is not a STEP file. Only a STEP export can be imported: cad_export { format: "step" }, then pass its resource here.`);
      await store(new W.TextDecoder().decode(data), baseName(a.file).replace(/\.(step|stp)$/i, "").replace(/^[0-9a-f-]{36}$/i, "") || "import");
    }
    if (!file) throw new McpToolError(`There is no STEP file "${a.file}" in ${p.name}. The STEP files are: ${models.map((d) => d.path).join(", ") || "(none)"}. An earlier STEP export is imported by its resource ("junction://exports/<id>", as cad_export returned it) or its download link; a file's text can be passed as content; or the person can drop a file on the project's Home tab.`);
  } else if (typeof a.content === "string" && a.content.trim()) await store(a.content, "import");
  else throw new McpToolError("Give file (the path of a STEP file already in the project, as get_project lists it; or an earlier STEP export: its resource junction://exports/<id> or download link) or content (the text of a STEP file).");
  if (!file) throw new McpToolError("The file could not be stored.");
  const stem = baseName(file.path).replace(/\.(step|stp)$/i, "");
  const path = freePath(p, typeof a.name === "string" && a.name.trim() ? a.name : uniqueStem(p, stem, ".jpart"), ".jpart", "Part Studio");
  const items: Item[] = [
    { id: "studio", type: "studio", units: "mm", rollback: null },
    { id: newId(), type: "feature", featureType: "import", name: stem, order: "V", params: { file: { docId: file.docId, path: file.path, name: baseName(file.path), ...(bytes ? { bytes } : {}), format: "step" }, split: a.split === "one" ? "one" : "solids" } } as Item,
  ];
  const entry = await createDocument(req, p, path, serializeItemDoc(newItemDoc(PART_STUDIO_KIND, items)), DOC_TYPE);
  const s = studioOf(req, entry);
  const after = await report(s, await s.doc(), { compact: true });
  return { result: { created: path, document: path, from: file.path, ...after, note: "The file's solids are bodies of this part studio: features can cut, fillet and sketch on them, and an assembly can place them (cad_edit_assembly op \"insert\")." } };
}

function uniqueStem(p: McpProject, stem: string, ext: string): string {
  const taken = new Set(p.docs.map((d) => d.path.toLowerCase()));
  if (!taken.has((stem + ext).toLowerCase())) return stem;
  for (let n = 2; ; n++) if (!taken.has(`${stem} ${n}${ext}`.toLowerCase())) return `${stem} ${n}`;
}

export { addReference };

export const MECHANICAL_TOOLS: McpDomainTools = {
  domain: "mechanical",
  tools: {
    cad_feature_types: featureTypesTool,
    cad_reference: referenceTool,
    cad_get_features: getFeatures,
    cad_get_bodies: getBodies,
    cad_find_geometry: findGeometry,
    cad_edit_features: editFeatures,
    cad_measure: measure,
    cad_check: check,
    cad_render_view: renderView,
    cad_describe: describe,
    cad_export: exportTool,
    cad_import: importTool,
    cad_create_part_studio: createStudio,
    cad_remove_documents: removeDocuments,
    cad_trash: trashTool,
    cad_move_board_part: moveBoardPart,
  },
  undo,
  sweep(idleMs: number): void {
    const now = Date.now();
    for (const [id, s] of open) if (now - s.lastUsed > idleMs) { s.close(); open.delete(id); }
    for (const [id, b] of openBoards) if (now - b.lastUsed > idleMs) { b.close(); openBoards.delete(id); }
  },
};
