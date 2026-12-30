// mcp/onshape-enclosure.ts — the enclosure somebody modelled in Onshape around the linked board, brought into the
// project: `mcad_exchange {action:"onshape", do:"enclosure"}` (pcb/mcp/onshape-sync.ts) and the Onshape window's
// "Bring in the enclosure…" both come here.
//
// The first time it makes
//   models/Enclosure (Onshape).step              the file, without the board's own bodies (src/onshape_step.rs)
//   Enclosure/Enclosure (Onshape).jpart          the board, the imported parts around it, and the Board fit check
//   Enclosure/<board> with enclosure.jasm        both together, when no assembly of the project has this board yet
// and after that it brings the part studio up to date: a new file under the same Import feature, whose bodies and
// faces keep the names they had as far as they are still there (mechanical kernel/ops/exchange-match.ts), so the
// features, mates and derived parts that refer to them go on working.  What does not is said.
//
// Everything stands in the frame the link uses in Onshape: x to the right, y up, the board's underside at z = 0, and
// the link's `origin` (a point of the board's sheet) at 0, 0.  A Board feature with that origin puts the board there,
// so an enclosure from the board's own Part Studio needs no moving; from another tab it is moved by where the board
// is in that tab.
//
// What was brought in from where is kept as an item of its own ("onshape-enclosure") in the part studio and in the
// assembly this made: a part studio that was renamed or moved is still found, and nothing else is ever changed.
import { McpToolError, type McpChangeRecord, type McpDocEntry, type McpProject, type McpRequest } from "../../../platform/mcp/host";
import { modifiedChange, newId, newItemDoc, orderBetween, serializeItemDoc, addedChange, type Item, type ItemChange, type ItemDoc, type JsonObject } from "../../../shared/itemdoc/itemdoc";
import { featuresOf, isGeomRef, partNamesOf, type GeomRef } from "../../mechanical/api";
import { applyRecorded, createDocument, needWrite, nextVersion, placedFile, studioOf, type Built } from "../../mechanical/mcp/api";
import { insertInstances } from "../document/edits";
import { ASSEMBLY_ITEM_ID, ASSEMBLY_KIND, IDENTITY, instancesOf, matesOf, transformOf, type InstanceItem, type Transform } from "../document/format";
import { assemblyOf } from "./host";

export const ONSHAPE_ENCLOSURE = "onshape-enclosure";
const FOLDER = "Enclosure", KEEP_FILES = 4;

/** The link as GET /api/projects/{id}/onshape gives it; what is used of it here. */
export interface OnshapeLink { id: string; docId: string; name?: string; studioTab: string }
type TabType = "partstudio" | "assembly";
interface Tab { id: string; name: string; type: TabType; board?: boolean }

/** What the part studio keeps about where its enclosure comes from. */
interface Mark extends Item { type: typeof ONSHAPE_ENCLOSURE; link: string; board: string; feature: string; tab: string; tabName: string; tabType: TabType; at: string; /** the files before this one, newest first */ files: string[] }

export interface EnclosureResult {
  /** what happened, for the person: a few short sentences */
  text: string;
  /** the document to open: the assembly that shows both when this made one, else the part studio */
  docId: string | null;
  part_studio: { path: string; docId: string } | null;
  assembly: { path: string; docId: string } | null;
  parts: string[];
  updated: boolean;
  unchanged?: boolean;
  /** Onshape is still writing the file: the same call again goes on waiting for it */
  pending?: boolean;
  /** what referred to the enclosure and has lost what it referred to, a sentence each */
  lost?: string[];
  /** parts of the board that run into the enclosure, or come closer than the Board fit feature allows */
  fit?: { part: string; body: string; problem: "collides" | "close"; distance_mm: number }[];
}

const stemOf = (path: string): string => (path.split("/").pop() || path).replace(/\.[^.]+$/, "");
const plural = (n: number, one: string, many = one + "s"): string => `${n} ${n === 1 ? one : many}`;
const list = (names: readonly string[], most = 6): string => (names.length > most ? `${names.slice(0, most).join(", ")} and ${names.length - most} more` : names.length > 1 ? `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}` : names[0] || "");
const isId = (s: string): boolean => /^[0-9a-f]{24}$/i.test(s);

/** A refusal of the server with its code: some are answered here. */
class Refused extends McpToolError { constructor(message: string, readonly code: string) { super(message); } }
async function ask(req: McpRequest, url: string, body?: unknown): Promise<any> {   // eslint-disable-line @typescript-eslint/no-explicit-any
  let r: Response;
  const headers: { [k: string]: string } = { authorization: `Bearer ${req.token}`, ...(body !== undefined ? { "content-type": "application/json" } : {}) };
  try { r = await fetch(req.base + url, { method: body !== undefined ? "POST" : "GET", headers, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) }); }
  catch (e) { throw new McpToolError("The server could not be reached from the tool host. Try again."); }
  const text = await r.text();
  let out: any = null; try { out = text ? JSON.parse(text) : null; } catch { /* not JSON */ }   // eslint-disable-line @typescript-eslint/no-explicit-any
  if (!r.ok) throw new Refused((out && (out.message || out.error)) || `The server refused (${r.status}).`, String((out && (out.code || out.error)) || r.status));
  return out;
}
async function fileBytes(req: McpRequest, url: string): Promise<Uint8Array | null> {
  let r: Response;
  try { r = await fetch(req.base + url, { headers: { authorization: `Bearer ${req.token}` } }); }
  catch (e) { throw new McpToolError("The server could not be reached from the tool host. Try again."); }
  return r.ok ? new Uint8Array(await r.arrayBuffer()) : null;
}

/** A path that is free: "x.step", "x 2.step"… */
function freeFor(p: McpProject, stem: string, ext: string): string {
  const taken = new Set(p.docs.map((d) => d.path.toLowerCase()));
  let path = stem + ext; for (let n = 2; taken.has(path.toLowerCase()); n++) path = `${stem} ${n}${ext}`;
  return path;
}
/** "Enclosure (Onshape)"; with several boards in the project each has its own. */
function titleFor(p: McpProject, board: McpDocEntry | undefined): string {
  const several = p.docs.filter((d) => d.docType === "kicad_pcb").length > 1;
  return several && board ? `Enclosure (Onshape, ${stemOf(board.path)})` : "Enclosure (Onshape)";
}

const markIn = (doc: ItemDoc): Mark | null => { const m = doc.items.get(ONSHAPE_ENCLOSURE); return m && m.type === ONSHAPE_ENCLOSURE && typeof m.board === "string" ? (m as unknown as Mark) : null; };

/** The part studio an earlier call made for this board: at its usual place, else wherever it was moved to. */
async function findStudio(req: McpRequest, p: McpProject, link: OnshapeLink, title: string): Promise<McpDocEntry | null> {
  const usual = `${FOLDER}/${title}.jpart`.toLowerCase();
  const studios = p.docs.filter((d) => d.docType === "part_studio").sort((a, b) => Number(b.path.toLowerCase() === usual) - Number(a.path.toLowerCase() === usual));
  // the mark is in the text the document was made with, so any stored text of it has it
  for (let i = 0; i < studios.length; i += 8) {
    const some = studios.slice(i, i + 8);
    const hits = await Promise.all(some.map(async (d) => { const b = await fileBytes(req, `/api/docs/${encodeURIComponent(d.docId)}/content`).catch(() => null); const t = b ? new TextDecoder().decode(b) : ""; return t.includes(`"${ONSHAPE_ENCLOSURE}"`) && t.includes(link.docId); }));
    const hit = some.find((_d, n) => hits[n]);
    if (hit) return hit;
  }
  return null;
}

/** Which tab: the one named (by its id or its name), else the one of last time, else the board's own Part Studio. */
async function tabOf(req: McpRequest, base: string, link: OnshapeLink, mark: Mark | null, tab: string, type: string): Promise<Tab> {
  if (!tab) return mark ? { id: mark.tab, name: mark.tabName, type: mark.tabType } : { id: link.studioTab, name: link.name || "", type: "partstudio", board: true };
  if (isId(tab) && (type === "partstudio" || type === "assembly")) return { id: tab, name: mark && mark.tab === tab ? mark.tabName : "", type };
  if (tab === link.studioTab) return { id: tab, name: link.name || "", type: "partstudio", board: true };
  const tabs = ((await ask(req, `${base}/tabs`)).tabs || []) as Tab[], low = tab.trim().toLowerCase();
  const hits = tabs.filter((t) => t.id === tab || t.name.toLowerCase() === low);
  if (hits.length === 1) return hits[0];
  const all = tabs.map((t) => `${t.name} (${t.type === "assembly" ? "assembly" : "Part Studio"}, ${t.id})`).join(", ");
  throw new McpToolError(hits.length ? `${plural(hits.length, "tab")} in the Onshape document are called “${tab}”. Give the id of one: ${all}.` : `There is no tab “${tab}” in the Onshape document. There ${tabs.length === 1 ? "is" : "are"}: ${all || "none"}.`);
}

/** How the features of a built part studio stand. */
const standing = (b: Built): Map<string, { status: string; message: string }> => new Map(b.result.features.map((f) => [f.id, { status: f.status, message: f.message || "" }]));
/** Every name geometry of a built part studio can be referred to by. */
function namesIn(b: Built): Set<string> {
  const out = new Set<string>();
  for (const x of b.engine.state.bodies) { for (const f of x.topo.faces) out.add("face " + f.name); for (const e of x.topo.edges) out.add("edge " + e.name); for (const v of x.topo.vertices) out.add("vertex " + v.name); }
  return out;
}
const solidsOf = (b: Built, doc: ItemDoc): { id: string; name: string }[] => { const names = partNamesOf(doc); return b.engine.state.bodies.filter((x) => !x.reference && !x.sheet).map((x) => ({ id: x.id, name: names[x.id] || x.name })); };

/** The geometry references anywhere in a value (a mate's end, a connector). */
function refsIn(v: unknown, out: GeomRef[] = []): GeomRef[] {
  if (!v || typeof v !== "object") return out;
  if (isGeomRef(v)) { out.push(v); return out; }
  for (const x of Object.values(v)) refsIn(x, out);
  return out;
}

/** What in the project's assemblies referred to bodies and faces of this part studio that are gone. */
function lostInAssembly(path: string, doc: ItemDoc, studio: string, had: ReadonlySet<string>, has: ReadonlySet<string>, bodies: ReadonlySet<string>, hadBodies: ReadonlySet<string>): string[] {
  const mine = new Map(instancesOf(doc).filter((i) => i.source.kind === "part" && i.source.docId === studio).map((i) => [i.id, i]));
  if (!mine.size) return [];
  const out: string[] = [], gone = new Set<string>();
  for (const i of mine.values()) { const b = (i.source as { body?: string }).body || ""; if (hadBodies.has(b) && !bodies.has(b)) { gone.add(i.id); out.push(`“${i.name}” in ${path} has no part to show any more: it is gone from the model in Onshape.`); } }
  const lost = (instance: unknown, v: unknown): boolean => typeof instance === "string" && mine.has(instance) && !gone.has(instance) && refsIn(v).some((r) => had.has(`${r.kind} ${r.name}`) && !has.has(`${r.kind} ${r.name}`));
  for (const m of matesOf(doc)) if ([m.a, m.b].some((end) => end && lost(end.instance, end))) out.push(`The mate “${m.name}” in ${path} lost the face or edge it was on.`);
  for (const i of doc.items.values()) if (i.type === "connector" && lost(i.instance, i)) out.push(`The mate connector “${typeof i.name === "string" ? i.name : i.id}” in ${path} lost the face or edge it was on.`);
  return out;
}

/** The assembly's place for the board, whose geometry has the sheet's origin: the link's origin at 0, 0. */
const boardPlace = (o: readonly number[]): Transform => [1, 0, 0, -o[0], 0, 1, 0, o[1], 0, 0, 1, 0];

interface Came { bytes: Uint8Array; tab: Tab; lost?: string; more: boolean; origin: [number, number] }
/** The enclosure as a STEP file in the link's frame, or null while Onshape still writes it. */
async function fetchFile(req: McpRequest, base: string, tab: Tab, title: string): Promise<Came | null> {
  const got = await ask(req, `${base}/enclosure`, { elementId: tab.id, type: tab.type });
  if (got.pending) return null;
  const bytes = await fileBytes(req, `/api/exports/${encodeURIComponent(got.exportId)}`);
  if (!bytes) throw new McpToolError("The file Onshape wrote could not be read back. Try again.");
  const placed = await placedFile(bytes, title, { skip: got.skip || [], place: got.place });
  if (!placed.parts.length) throw new McpToolError("There is no part in that tab in Onshape besides the board. Choose the tab the enclosure is in.");
  const origin = (await ask(req, `${base}/state`))?.state?.origin;
  const at: [number, number] = Array.isArray(origin) && origin.length === 2 && origin.every((v) => typeof v === "number" && Number.isFinite(v)) ? [origin[0], origin[1]] : [0, 0];
  return { bytes: placed.bytes, tab: { ...tab, name: tab.name || stemOf(String(got.name || "")) }, lost: got.lost, more: !!got.more, origin: at };
}

/** Bring the enclosure from Onshape into the project, or bring up to date what an earlier call made of it. */
export async function bringEnclosure(req: McpRequest, p: McpProject, link: OnshapeLink, tab = "", type = ""): Promise<{ result: EnclosureResult; record?: McpChangeRecord }> {
  needWrite(req, p);
  const board = p.docs.find((d) => d.docId === link.docId), title = titleFor(p, board), base = `/api/projects/${p.projectId}/onshape/${link.id}`;
  const entry = await findStudio(req, p, link, title);
  const mark = entry ? markIn(await studioOf(req, entry).doc()) : null;
  const wanted = await tabOf(req, base, link, mark, String(tab || ""), String(type || ""));
  let came: Came | null;
  try { came = await fetchFile(req, base, wanted, title); }
  catch (e) {
    // no tab was asked for and there is nothing in this one: say where it may be
    if (!(e instanceof Refused) || e.code !== "onshape_no_enclosure" || tab) throw e;
    const others = (((await ask(req, `${base}/tabs`)).tabs || []) as Tab[]).filter((t) => t.id !== wanted.id).map((t) => t.name);
    throw new McpToolError(e.message + (others.length ? ` The document's other tabs: ${list(others, 20)}.` : ""));
  }
  if (!came) {
    return { result: { text: "Onshape is still writing the file of the enclosure. Bring it in again in a minute: it goes on from there.", docId: entry ? entry.docId : null, part_studio: entry ? { path: entry.path, docId: entry.docId } : null, assembly: null, parts: [], updated: false, pending: true } };
  }
  // the wait for Onshape is over: what is rebuilt from here on has the whole of a call's time for it
  const now: McpRequest = { ...req };
  return entry ? update(now, p, link, entry, came, title) : first(now, p, link, board, came, title);
}

/** What the person should know about the file itself. */
function remarks(came: Came): string[] {
  const out: string[] = [];
  if (came.lost === "absent") out.push(`The board is not in ${came.tab.name ? `“${came.tab.name}”` : "that tab"}, so the enclosure stands where it was modelled there. If it is not around the board, move it with a Transform feature.`);
  if (came.lost === "tilted") out.push(`Where the board is in ${came.tab.name ? `“${came.tab.name}”` : "that tab"} could not be told, because it does not lie flat there. If the enclosure is not around the board, move it with a Transform feature.`);
  if (came.more) out.push("That Part Studio has more than 50 parts besides the board; only the first 50 were taken.");
  return out;
}
interface Finding { part: string; body: string; kind: "collides" | "close"; distance: number }
function fitOf(b: Built, doc: ItemDoc): { fit?: EnclosureResult["fit"]; said: string[] } {
  // without the board nothing is compared: that is said, not left out
  const boards = new Set(featuresOf(doc).filter((f) => f.featureType === "board-reference").map((f) => f.id)), broken = b.result.features.find((f) => boards.has(f.id) && f.status === "error");
  if (broken) return { said: [`Whether the board fits in it was not checked, because the board could not be built there: ${/[.!?]$/.test(broken.message || "") ? broken.message : `${broken.message || "its outline is not closed"}.`}`] };
  const all = Object.values(((b.engine.state as { extras?: { [k: string]: { [id: string]: { findings: Finding[]; clearance: number } } } }).extras || {})["board-fit"] || {});
  const found = all.flatMap((x) => x.findings);
  if (!all.length) return { said: [] };
  const name = (part: string): string => (part === "board" ? "The board" : part), said: string[] = [];
  const into = Array.from(new Set(found.filter((f) => f.kind === "collides").map((f) => name(f.part)))), near = Array.from(new Set(found.filter((f) => f.kind === "close").map((f) => name(f.part)))).filter((n) => !into.includes(n));
  if (into.length) said.push(`${list(into)} ${into.length === 1 ? "runs" : "run"} into the enclosure.`);
  if (near.length) said.push(`${list(near)} ${near.length === 1 ? "comes" : "come"} closer than ${all[0].clearance} mm to it.`);
  return { fit: found.slice(0, 30).map((f) => ({ part: f.part, body: f.body, problem: f.kind, distance_mm: f.distance })), said };
}

/** Rebuild a part studio; null when that takes longer than a call may (it is rebuilt when it is opened). */
async function built(req: McpRequest, entry: McpDocEntry): Promise<Built | null> {
  const s = studioOf(req, entry);
  try { return await s.regen(await s.doc()); } catch (e) { if (e instanceof McpToolError) return null; throw e; }
}

async function first(req: McpRequest, p: McpProject, link: OnshapeLink, board: McpDocEntry | undefined, came: Came, title: string): Promise<{ result: EnclosureResult; record: McpChangeRecord }> {
  const stored = await createDocument(req, p, freeFor(p, `models/${title}`, ".step"), came.bytes, "model3d");
  const feature = newId();
  const mark: Mark = { id: ONSHAPE_ENCLOSURE, type: ONSHAPE_ENCLOSURE, link: link.id, board: link.docId, feature, tab: came.tab.id, tabName: came.tab.name, tabType: came.tab.type, at: new Date().toISOString(), files: [] };
  const items: Item[] = [
    { id: "studio", type: "studio", units: "mm", rollback: null },
    { id: "board", type: "feature", featureType: "board-reference", name: "Board", order: "M", params: { board: link.docId, plane: { kind: "plane", plane: "top" }, x: 0, y: 0, z: 0, angle: 0, flip: false, origin: came.origin, minHole: 1.5, minHeight: 0.5, marks: false } } as Item,
    { id: feature, type: "feature", featureType: "import", name: title, order: "V", params: { file: { docId: stored.docId, path: stored.path, name: stored.path.split("/").pop() || "", bytes: came.bytes.length, format: "step" }, split: "solids" } } as Item,
    { id: "fit", type: "feature", featureType: "board-fit", name: "Board fit", order: "k", params: { boards: [], targets: [], clearance: 0.1, laminate: true } } as Item,
    mark,
  ];
  const studio = await createDocument(req, p, freeFor(p, `${FOLDER}/${title}`, ".jpart"), serializeItemDoc(newItemDoc("part-studio", items)), "part_studio");
  const made = [stored.path, studio.path], b = await built(req, studio), doc = await studioOf(req, studio).doc(), bodies = b ? solidsOf(b, doc) : [];
  // an assembly with both, unless the project has one with this board: adding to that one is the person's choice
  let assembly: McpDocEntry | null = null, theirs = "";
  for (const d of p.docs.filter((x) => x.docType === "assembly").slice(0, 60)) {
    const a = await assemblyOf(req, d).doc().catch(() => null);
    if (a && instancesOf(a).some((i) => i.source.kind === "board" && i.source.docId === link.docId)) { theirs = d.path; break; }
  }
  if (!theirs && bodies.length) {
    const both = newItemDoc(ASSEMBLY_KIND, [{ id: ASSEMBLY_ITEM_ID, type: "assembly", units: "mm" }]);
    const name = board ? stemOf(board.path) : link.name || "Board";
    const { items: placed } = insertInstances(both, [{ source: { kind: "board", docId: link.docId }, name, transform: boardPlace(came.origin), fixed: true }, ...bodies.map((x) => ({ source: { kind: "part" as const, docId: studio.docId, body: x.id }, name: x.name, fixed: true }))]);
    for (const i of placed) both.items.set(i.id, i);
    both.items.set(ONSHAPE_ENCLOSURE, { id: ONSHAPE_ENCLOSURE, type: ONSHAPE_ENCLOSURE, studio: studio.docId, board: link.docId, instance: placed[0].id });
    assembly = await createDocument(req, p, freeFor(p, `${FOLDER}/${name} with enclosure`, ".jasm"), serializeItemDoc(both), "assembly");
    made.push(assembly.path);
  }
  const { fit, said } = b ? fitOf(b, doc) : { fit: undefined, said: [] };
  const text = [
    `Brought in the enclosure from ${came.tab.name ? `“${came.tab.name}” in Onshape` : "Onshape"}: ${bodies.length ? `${plural(bodies.length, "part")} (${list(bodies.map((x) => x.name))})` : "its parts"}${came.lost ? "" : ", in place around the board"}.`,
    ...(theirs ? [`${theirs} has this board already: insert the parts of ${studio.path} there to see them together.`] : []),
    ...remarks(came), ...said,
  ].join(" ");
  return {
    result: { text, docId: (assembly || studio).docId, part_studio: { path: studio.path, docId: studio.docId }, assembly: assembly ? { path: assembly.path, docId: assembly.docId } : null, parts: bodies.map((x) => x.name), updated: false, ...(fit && fit.length ? { fit } : {}) },
    // the new documents are the change: undo_changes puts them in the project's trash (mechanical/mcp/model.ts undoDocuments)
    record: { docId: studio.docId, title: `Enclosure from Onshape: new part studio ${studio.path}`, edits: made.map((x) => `made ${x}`), undo: { domain: "mechanical", inverse: [], created: made } },
  };
}

async function update(req: McpRequest, p: McpProject, link: OnshapeLink, entry: McpDocEntry, came: Came, title: string): Promise<{ result: EnclosureResult; record?: McpChangeRecord }> {
  const s = studioOf(req, entry), doc = await s.doc(), mark = markIn(doc);
  if (!mark) throw new McpToolError(`${entry.path} could not be read. Try again.`);
  const features = featuresOf(doc), old = features.find((f) => f.id === mark.feature && f.featureType === "import"), place = features.find((f) => f.featureType === "board-reference" && f.params.board === link.docId);
  const here = { path: entry.path, docId: entry.docId };
  const file = old ? (old.params.file as { docId: string } | null) : null;
  const was = file ? await fileBytes(req, `/api/docs/${encodeURIComponent(file.docId)}/content`) : null;
  const match = old && was ? await nextVersion(old.id, { bytes: was, names: (old.params as { names?: never }).names }, came.bytes) : null;
  const origin = place && Array.isArray(place.params.origin) ? (place.params.origin as number[]) : null, moved = !!origin && Math.hypot(origin[0] - came.origin[0], origin[1] - came.origin[1]) > 1e-6;
  const own = await ownAssembly(req, p, entry.docId);
  const before = await built(req, entry), stood = before ? standing(before) : null, had = before ? namesIn(before) : new Set<string>(), hadBodies = new Set(before ? solidsOf(before, doc).map((x) => x.id) : []);
  if (match && match.same && !moved) {
    const bodies = before ? solidsOf(before, doc).map((x) => x.name) : [], { fit, said } = before ? fitOf(before, doc) : { fit: undefined, said: [] };
    return { result: { text: ["The enclosure has not changed in Onshape since it was last brought in.", ...remarks(came), ...said].join(" "), docId: own ? own.entry.docId : entry.docId, part_studio: here, assembly: own ? { path: own.entry.path, docId: own.entry.docId } : null, parts: bodies, updated: false, unchanged: true, ...(fit && fit.length ? { fit } : {}) } };
  }
  // who else builds on this part studio, before anything changes: the assemblies and part studios that name it
  const users = (((await ask(req, `/api/projects/${p.projectId}/docs/remove`, { paths: [entry.path], dry_run: true }).catch(() => null))?.dependents || []) as { document: string }[]).map((d) => p.docs.find((x) => x.path === d.document)).filter((d): d is McpDocEntry => !!d);
  const derived = users.filter((d) => d.docType === "part_studio").slice(0, 3), stoodThere = new Map<string, ReturnType<typeof standing>>();
  for (const d of derived) { const b = await built(req, d); if (b) stoodThere.set(d.docId, standing(b)); }

  const stored = await createDocument(req, p, freeFor(p, `models/${title}`, ".step"), came.bytes, "model3d");
  const ref = { docId: stored.docId, path: stored.path, name: stored.path.split("/").pop() || "", bytes: came.bytes.length, format: "step" };
  const changes: ItemChange[] = [], change = (a: Item, b: Item): void => { const c = modifiedChange(a, b); if (c) changes.push(c); };
  let feature = old ? old.id : newId();
  if (old) {
    const { names: _was, ...rest } = old.params as JsonObject;
    change(old, { ...old, params: { ...rest, file: ref, ...(match ? { names: match.names as unknown as JsonObject } : {}) } } as Item);
  } else {
    // its Import feature was deleted: a new one, after everything that is there
    const order = orderBetween(features.length ? features[features.length - 1].order : null, null);
    changes.push(addedChange({ id: feature, type: "feature", featureType: "import", name: title, order, params: { file: ref, split: "solids" } } as Item));
  }
  if (place && moved) change(place, { ...place, params: { ...place.params, origin: came.origin } } as Item);
  const olders = [...(file ? [file.docId] : []), ...(Array.isArray(mark.files) ? mark.files : [])];
  change(mark, { ...mark, link: link.id, feature, tab: came.tab.id, tabName: came.tab.name, tabType: came.tab.type, at: new Date().toISOString(), files: olders.slice(0, KEEP_FILES) } as Item);
  const { applied, inverse } = applyRecorded(doc, changes);
  await s.commit(applied);

  const after = await built(req, entry), docNow = await s.doc(), lost: string[] = [];
  const bodies = after ? solidsOf(after, docNow) : [], has = after ? namesIn(after) : had, hasBodies = after ? new Set(bodies.map((x) => x.id)) : hadBodies;
  const failing = (path: string, prior: ReturnType<typeof standing> | null, b: Built, d: ItemDoc): void => {
    for (const f of featuresOf(d)) { const st = b.result.features.find((x) => x.id === f.id); if (st && st.status === "error" && prior && prior.get(f.id)?.status !== "error") lost.push(`“${f.name}”${path} no longer works: ${st.message || "it refers to something that is gone"}`); }
  };
  if (after) failing("", stood, after, docNow);
  else lost.push(`${entry.path} takes longer to rebuild than one call may, so it is not checked yet what still works there. Open it to see.`);
  if (old && !match) lost.push("The file it replaces is not in the project any more, so what was built on it may have to be picked again.");
  for (const d of derived) { const b = await built(req, d); if (b) failing(` in ${d.path}`, stoodThere.get(d.docId) || null, b, await studioOf(req, d).doc()); }
  if (after) for (const d of users.filter((x) => x.docType === "assembly")) { const a = await assemblyOf(req, d).doc().catch(() => null); if (a) lost.push(...lostInAssembly(d.path, a, entry.docId, had, has, hasBodies, hadBodies)); }

  // the assembly this made follows: new parts are added, the board goes where the link has it now
  const name = (id: string): string => bodies.find((x) => x.id === id)?.name || id, fresh = after ? bodies.filter((x) => !hadBodies.has(x.id)) : [];
  let assemblyUndo: ItemChange[] | null = null;
  if (own) {
    const a = await own.open.doc(), shown = new Set(instancesOf(a).filter((i) => i.source.kind === "part" && i.source.docId === entry.docId).map((i) => (i.source as { body?: string }).body));
    const more = insertInstances(a, fresh.filter((x) => !shown.has(x.id)).map((x) => ({ source: { kind: "part" as const, docId: entry.docId, body: x.id }, name: x.name, transform: IDENTITY, fixed: true }))).changes;
    const boardAt = a.items.get(String(own.mark.instance || "")) as InstanceItem | undefined;
    if (moved && origin && boardAt && boardAt.type === "instance" && transformOf(boardAt).every((v, n) => Math.abs(v - boardPlace(origin)[n]) < 1e-6)) { const c = modifiedChange(boardAt, { ...boardAt, transform: boardPlace(came.origin) as number[] }); if (c) more.push(c); }
    if (more.length) { const r = applyRecorded(a, more); await own.open.commit(r.applied); assemblyUndo = r.inverse; }
  }
  await dropFile(req, p, entry, olders[KEEP_FILES], users);

  const goneNames = match && before ? match.gone.length : 0, { fit, said } = after ? fitOf(after, docNow) : { fit: undefined, said: [] };
  const text = [
    `Brought the enclosure up to date from ${came.tab.name ? `“${came.tab.name}” in Onshape` : "Onshape"}: ${plural(bodies.length, "part")}${fresh.length && hadBodies.size ? `, new: ${list(fresh.map((x) => name(x.id)))}` : ""}${goneNames ? `, ${plural(goneNames, "part")} gone` : ""}.`,
    ...(lost.length ? lost.map((x) => (/[.!?]$/.test(x) ? x : x + ".")) : after ? ["Everything built on it still works."] : []),
    ...remarks(came), ...said,
  ].join(" ");
  const edits = [`replaced the file of “${old ? old.name : title}” in ${entry.path}`], recordTitle = `Enclosure from Onshape: ${entry.path} brought up to date`;
  return {
    result: { text, docId: own ? own.entry.docId : entry.docId, part_studio: here, assembly: own ? { path: own.entry.path, docId: own.entry.docId } : null, parts: bodies.map((x) => x.name), updated: true, ...(lost.length ? { lost } : {}), ...(fit && fit.length ? { fit } : {}) },
    record: own && assemblyUndo
      ? { docId: own.entry.docId, title: recordTitle, edits: [...edits, `changed ${own.entry.path}`], undo: { domain: "assembly", inverse: assemblyUndo, also: [{ docId: entry.docId, inverse }] } }
      : { docId: entry.docId, title: recordTitle, edits, undo: { domain: "mechanical", inverse } },
  };
}

/** The assembly this made for the part studio, if it is still there. */
async function ownAssembly(req: McpRequest, p: McpProject, studio: string): Promise<{ entry: McpDocEntry; open: ReturnType<typeof assemblyOf>; mark: Item } | null> {
  for (const d of p.docs.filter((x) => x.docType === "assembly").slice(0, 60)) {
    const open = assemblyOf(req, d), doc = await open.doc().catch(() => null), mark = doc?.items.get(ONSHAPE_ENCLOSURE);
    if (mark && mark.studio === studio) return { entry: d, open, mark };
  }
  return null;
}

/** Old files are kept for undo and for the part studio's history; the one before those goes to the project's trash. */
async function dropFile(req: McpRequest, p: McpProject, entry: McpDocEntry, docId: string | undefined, users: readonly McpDocEntry[]): Promise<void> {
  const old = docId ? p.docs.find((d) => d.docId === docId && d.docType === "model3d") : undefined;
  if (!old) return;
  // an assembly that holds a part at an earlier point of the part studio's history still needs its file
  for (const d of users) if (d.docType === "assembly") { const a = await assemblyOf(req, d).doc().catch(() => null); if (!a || instancesOf(a).some((i) => i.source.kind === "part" && i.source.docId === entry.docId && i.source.version)) return; }
  const r = await ask(req, `/api/projects/${p.projectId}/docs/remove`, { paths: [old.path] }).catch(() => null);   // something else names it: it stays
  if (r && r.batch) p.docs.splice(p.docs.indexOf(old), 1);
}
