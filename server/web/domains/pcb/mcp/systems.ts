// mcp/systems.ts — the `systems` and `harnesses` tools: multi-board systems and cable harnesses (web/domains/pcb/
// system), as the System Editor and the Harness Editor make them.
//
// Both are item documents opened as the editors open them (an ItemDocSession over the collaboration socket, as the
// person), so the people with the document open see the assistant's edits live; the boards are read as they are
// now.  The edits are system/ops.ts, the checks system/check.ts and system/harness.ts, the pictures and PDFs
// fab/system-drawing.ts and fab/harness-drawing.ts: one implementation with the editors.
import { parseItemDoc, serializeItemDoc, newItemDoc, type Item, type ItemChange, type ItemDoc } from "../../../shared/itemdoc/itemdoc";
import { ToolError } from "../ai/design";
import { OpenDrawing } from "./drawings";
import * as F from "../system/format";
import type { BoardFacts } from "../system/boards";
import { analyseSystem, systemNetlistCsv, type SystemReport } from "../system/check";
import { checkHarness, harnessBom, harnessBomCsv, harnessLayout, wireTable, wireTableCsv } from "../system/harness";
import { EditError, harnessEdits, systemEdits, findEntry, type Edit } from "../system/ops";
import { toSystem } from "../system/space";
import { renderSystem } from "../fab/system-drawing";
import { renderHarness } from "../fab/harness-drawing";

const W = globalThis as any;

export interface Entry { docId: string; path: string; docType: string }
export interface Project { projectId: string; name: string; role: string; docs: Entry[] }
export interface SystemDeps {
  conn: () => { base: string; token: string; agent: string };
  site: string;
  /** A board of the project, read as it is now. */
  boardFacts: (entry: Entry) => Promise<BoardFacts | null>;
  /** Store a file of the project's exports; its download path. */
  store: (name: string, data: Uint8Array) => Promise<{ path: string; name: string; bytes: number; keptDays?: number }>;
  /** Add a document to the project. */
  create: (path: string, text: string, docType: string) => Promise<Entry>;
  /** A document held somewhere else than over the socket (the harness's local files). */
  open?: (entry: Entry) => { doc(): Promise<ItemDoc>; commit(changes: ItemChange[]): Promise<void> };
}

const held = new Map<string, OpenDrawing>();
export function sweepSystems(idleMs: number): void { const now = Date.now(); for (const [id, d] of held) if (now - d.lastUsed > idleMs) { d.close(); held.delete(id); } }
function opened(entry: Entry, deps: SystemDeps, kind: string) {
  if (deps.open) return deps.open(entry);
  let d = held.get(entry.docId); if (!d) { d = new OpenDrawing(entry as any, deps.conn, kind); held.set(entry.docId, d); }
  d.lastUsed = Date.now(); return d;
}

const baseName = (p: string): string => p.split("/").pop() || p;
const stemOf = (p: string): string => baseName(p).replace(/\.[^.]+$/, "");
const ofType = (p: Project, t: string, ext: string) => p.docs.filter((d) => d.docType === t || d.path.toLowerCase().endsWith(ext));
function findDoc(p: Project, name: unknown, t: string, ext: string, what: string, make: string): Entry {
  const docs = ofType(p, t, ext); const listed = docs.map((d) => d.path).join(", ");
  if (typeof name !== "string" || !name.trim()) { if (docs.length === 1) return docs[0]; throw new ToolError(docs.length ? `Say which ${what}: ${listed}.` : `This project has no ${what} yet. ${make}`); }
  const q = name.trim().toLowerCase();
  const hit = docs.find((d) => d.path.toLowerCase() === q || d.docId === name || baseName(d.path).toLowerCase() === q) || docs.find((d) => stemOf(d.path).toLowerCase() === q.replace(/\.[^.]+$/, ""));
  if (!hit) throw new ToolError(`There is no ${what} "${name}". The ${what}s are: ${listed || "(none)"}.`);
  return hit;
}
const b64 = (u: Uint8Array): string => { let s = ""; for (let i = 0; i < u.length; i += 0x8000) s += String.fromCharCode(...u.subarray(i, i + 0x8000)); return btoa(s); };
const enc = (s: string): Uint8Array => new TextEncoder().encode(s);
const r2 = (v: number) => Math.round(v * 100) / 100;
function writeOk(req: { canWrite: boolean; project: Project | null }): void {
  if (!req.canWrite) throw new ToolError("This connection was allowed to read only. Reconnect it and tick \"Let it make changes\" to edit.");
  if (req.project!.role !== "editor") throw new ToolError(`You have view-only access to ${req.project!.name}.`);
}
function newName(p: Project, base: string, ext: string, given: unknown): string {
  let stem = typeof given === "string" ? given.trim().replace(new RegExp(`\\${ext}$`, "i"), "") : "";
  if (/[\\/:*?"<>|]/.test(stem)) throw new ToolError("The name cannot contain / \\ : * ? \" < > |.");
  const taken = new Set(p.docs.map((d) => d.path.toLowerCase()));
  if (!stem) { stem = base; for (let n = 2; taken.has(`${stem}${ext}`.toLowerCase()); n++) stem = `${base} ${n}`; }
  if (taken.has(`${stem}${ext}`.toLowerCase())) throw new ToolError(`There is already ${stem}${ext}. Use it, or choose another name.`);
  return `${stem}${ext}`;
}
function editsOf(a: any): Edit[] {
  const list = Array.isArray(a.edits) ? a.edits : a.op ? [a] : [];
  if (!list.length) throw new ToolError("Give edits: [{op, …}, …].");
  for (const e of list) if (!e || typeof e !== "object" || typeof e.op !== "string") throw new ToolError("Each edit is an object with an op.");
  return list;
}

/** Every board of the project read as it is now (the system needs them all to know what can be added). */
async function boardsFor(p: Project, sys: ItemDoc | null, deps: SystemDeps, all = false): Promise<Map<string, BoardFacts | null>> {
  const want = new Set<string>(sys ? F.boardsOf(sys).map((b) => b.docId) : []);
  if (all) for (const d of p.docs) if (d.docType === "kicad_pcb") want.add(d.docId);
  const out = new Map<string, BoardFacts | null>();
  await Promise.all([...want].map(async (id) => { const e = p.docs.find((d) => d.docId === id); let f: BoardFacts | null = null; try { f = e ? await deps.boardFacts(e) : null; } catch { f = null; } out.set(id, f); }));
  return out;
}
async function harnessesFor(p: Project, sys: ItemDoc, deps: SystemDeps): Promise<Map<string, ItemDoc | null>> {
  const out = new Map<string, ItemDoc | null>();
  for (const h of F.harnessesOf(sys)) { const e = p.docs.find((d) => d.docId === h.docId); try { out.set(h.docId, e ? await opened(e, deps, F.HARNESS_KIND).doc() : null); } catch { out.set(h.docId, null); } }
  return out;
}

function describeSystem(entry: Entry, d: ItemDoc, boards: Map<string, BoardFacts | null>, rep: SystemReport | null, o: { pins?: boolean } = {}): unknown {
  const byId = new Map(F.boardsOf(d).map((b) => [b.id, b]));
  return {
    system: entry.path, name: F.systemSettings(d).name || stemOf(entry.path),
    boards: F.boardsOf(d).map((b) => {
      const f = boards.get(b.docId);
      return { id: b.id, name: b.name, board: b.path, at_mm: [b.x, b.y, b.z], rot: b.rot, flip: b.flip, hidden: b.hidden || undefined,
        size_mm: f ? [r2(f.box[2] - f.box[0]), r2(f.box[3] - f.box[1]), f.thickness] : undefined,
        connectors: f ? f.parts.filter((p) => p.connector).map((p) => ({ ref: p.ref, pins: p.pins.length, side: p.side, value: p.value, footprint: p.lib, at_mm: toSystem(F.placementOf(b), f, [p.x, p.y]).map(r2), nets: o.pins ? p.pins.map((q) => `${q.pin}:${q.net || "-"}`).join(" ") : undefined })) : "the board could not be read" };
    }),
    links: F.linksOf(d).map((l) => { const lr = rep && rep.links.find((x) => x.id === l.id); return { id: l.id, name: l.name, a: `${byId.get(l.a.board)?.name || "?"}.${l.a.ref}`, b: `${byId.get(l.b.board)?.name || "?"}.${l.b.ref}`, mapping: l.mapping, gap_mm: l.gap, pins: l.pins, mated: lr ? lr.offset !== undefined && lr.offset <= 0.5 && !!lr.facing : undefined, pin_table: o.pins && lr ? lr.rows : undefined }; }),
    harnesses: F.harnessesOf(d).map((h) => ({ id: h.id, name: h.name, harness: h.path })),
    summary: rep ? { errors: rep.errors, warnings: rep.warnings, infos: rep.infos, waived: rep.waived, system_nets: rep.nets.length, cross_board_nets: rep.nets.filter((n) => n.boards > 1).length } : undefined,
    note: "System space is millimetres, x right, y down as the board editor shows a board, z up; a board is placed by the centre of its outline, rot turns it counter-clockwise on screen, flip turns it over (its back up). Board ends are \"<board name>.<ref>\" or {board, ref}.",
  };
}
function describeHarness(entry: Entry, d: ItemDoc): unknown {
  const set = F.harnessSettings(d); const conns = new Map(F.connectorsOf(d).map((c) => [c.id, c])); const cables = new Map(F.cablesOf(d).map((c) => [c.id, c]));
  return {
    harness: entry.path, title_block: { title: set.title, revision: set.revision, company: set.company, drawn_by: set.drawnBy, date: set.date || "(today)" }, strip_allowance_mm: set.allowance,
    connectors: F.connectorsOf(d).map((c) => ({ id: c.id, name: c.name, kind: c.kind, pins: c.pins, pin_names: c.pinNames, mpn: c.mpn, manufacturer: c.manufacturer, description: c.description, terminal: c.terminal, gender: c.gender, at_mm: [c.x, c.y], plugs_into: c.mates ? `${c.mates.boardName || c.mates.board}.${c.mates.ref}` : undefined })),
    wires: F.wiresOf(d).map((w) => ({ id: w.id, name: w.name, from: `${conns.get(w.from.conn)?.name || "?"}.${w.from.pin}`, to: `${conns.get(w.to.conn)?.name || "?"}.${w.to.pin}`, signal: w.signal, color: w.color, gauge_awg: w.gauge, length_mm: w.length, mpn: w.mpn, cable: w.cable ? cables.get(w.cable)?.name : undefined })),
    cables: F.cablesOf(d).map((c) => ({ id: c.id, name: c.name, cores: c.cores, shield: c.shield, mpn: c.mpn, manufacturer: c.manufacturer, description: c.description, length_mm: c.length })),
    parts: F.partsOf(d).map((p) => ({ id: p.id, name: p.name, mpn: p.mpn, description: p.description, qty: p.qty, unit: p.unit })),
    branches: harnessLayout(d).branches.map((b) => ({ between: `${conns.get(b.a)?.name}–${conns.get(b.b)?.name}`, wires: b.wires.length, length_mm: b.length, cables: b.cables.length ? b.cables : undefined })),
  };
}

/** An assembly (.jasm) with the system's boards where the system puts them: the full 3D model, mates and interference. */
function assemblyFor(sys: ItemDoc, boards: Map<string, BoardFacts | null>, had: ItemDoc | null): { text: string; changes: ItemChange[] } {
  const items: Item[] = [];
  for (const b of F.boardsOf(sys)) {
    const f = boards.get(b.docId); if (!f) continue; const pl = F.placementOf(b);
    // board source space: mm, x right, y up, z from the back face (0) to the front; assembly space: y up as well
    const map = (s: [number, number, number]): [number, number, number] => {
      const q = toSystem(pl, f, [s[0], -s[1]]); const z = pl.flip ? pl.z + f.thickness - s[2] : pl.z + s[2];
      return [q[0], -q[1], z];
    };
    const o = map([0, 0, 0]), ex = map([1, 0, 0]), ey = map([0, 1, 0]), ez = map([0, 0, 1]);
    const t = [ex[0] - o[0], ey[0] - o[0], ez[0] - o[0], o[0], ex[1] - o[1], ey[1] - o[1], ez[1] - o[1], o[1], ex[2] - o[2], ey[2] - o[2], ez[2] - o[2], o[2]].map((v) => Math.round(v * 1e6) / 1e6);
    items.push({ id: `sys-${b.id}`, type: "instance", name: b.name, order: b.order, source: { kind: "board", docId: b.docId }, transform: t, fixed: true, ...(b.hidden ? { hidden: true } : {}) });
  }
  if (!had) { const d = newItemDoc("assembly", [{ id: "assembly", type: "assembly", units: "mm" }, ...items]); return { text: serializeItemDoc(d), changes: [] }; }
  const changes: ItemChange[] = [];
  for (const it of items) {
    const was = had.items.get(it.id);
    if (!was) changes.push({ id: it.id, kind: "ADDED", typeName: "instance", item: it });
    else changes.push({ id: it.id, kind: "MODIFIED", typeName: "instance", props: [{ path: ["transform"], value: it.transform as any }, { path: ["name"], value: it.name as any }, { path: ["fixed"], value: true }] });
  }
  for (const it of had.items.values()) if (it.type === "instance" && it.id.startsWith("sys-") && !items.some((x) => x.id === it.id)) changes.push({ id: it.id, kind: "REMOVED", typeName: "instance" });
  return { text: "", changes };
}

type Out = { result: unknown; svg?: string; svgs?: string[]; files?: { name: string; data: string }[] };

/** The systems tool (tools.json says what it takes). */
export async function systemsTool(req: { args: any; canWrite: boolean; project: Project | null }, deps: SystemDeps, o: { local?: boolean } = {}): Promise<Out> {
  const p = req.project; if (!p) throw new ToolError("This tool needs a project.");
  const a = req.args || {}; const action = String(a.action || "list");
  const FAB = W.KiCadFab || {};
  if (action === "list") {
    const boards = await boardsFor(p, null, deps, true);
    return { result: {
      systems: ofType(p, F.SYSTEM_DOC_TYPE, F.SYSTEM_EXT).map((d) => ({ system: d.path })),
      harnesses: ofType(p, F.HARNESS_DOC_TYPE, F.HARNESS_EXT).map((d) => ({ harness: d.path })),
      boards: p.docs.filter((d) => d.docType === "kicad_pcb").map((d) => { const f = boards.get(d.docId); return { board: d.path, size_mm: f ? [r2(f.box[2] - f.box[0]), r2(f.box[3] - f.box[1])] : undefined, connectors: f ? f.parts.filter((x) => x.connector).map((x) => `${x.ref} (${x.pins.length} pins)`) : undefined }; }),
      mappings: F.MAPPINGS.map((m) => ({ mapping: m.id, note: m.note })),
    } };
  }
  if (action === "create") {
    writeOk(req);
    const path = newName(p, "System", F.SYSTEM_EXT, a.name);
    let text = F.newSystemText(stemOf(path));
    if (Array.isArray(a.boards) && a.boards.length) {
      const all = await boardsFor(p, null, deps, true);
      const r = (() => { try { return systemEdits(parseItemDoc(text, F.SYSTEM_KIND), a.boards.map((b: unknown) => ({ op: "add_board", board: b as string })), { docs: p.docs, boards: all }); } catch (e) { if (e instanceof EditError) throw new ToolError(`Nothing was created: ${e.problems.join(" ")}`); throw e; } })();
      text = serializeItemDoc(r.doc);
    }
    const entry = await deps.create(path, text, F.SYSTEM_DOC_TYPE);
    if (!p.docs.some((d) => d.docId === entry.docId)) p.docs.push(entry);
    const d = parseItemDoc(text, F.SYSTEM_KIND); const boards = await boardsFor(p, d, deps);
    return { result: { created: entry.path, ...(describeSystem(entry, d, boards, analyseSystem(d, { boards, harnesses: new Map() })) as object), next: "edit connects boards (op connect, with mate: true to stack them); check runs the system checks; render shows it." } };
  }
  const entry = findDoc(p, a.system, F.SYSTEM_DOC_TYPE, F.SYSTEM_EXT, "system", "systems action \"create\" makes one.");
  const od = opened(entry, deps, F.SYSTEM_KIND); const d = await od.doc();
  const boards = await boardsFor(p, d, deps, action === "edit");
  const report = async (doc: ItemDoc, noCollisions = false) => analyseSystem(doc, { boards, harnesses: await harnessesFor(p, doc, deps), noCollisions });

  if (action === "get") return { result: describeSystem(entry, d, boards, await report(d, true), { pins: a.pins === true }) };
  if (action === "check") {
    const rep = await report(d);
    const sev = a.severity ? String(a.severity) : ""; const msgs = rep.messages.filter((m) => (!sev || m.severity === sev) && (a.waived === true || !m.waived));
    return { result: { system: entry.path, errors: rep.errors, warnings: rep.warnings, infos: rep.infos, waived: rep.waived, messages: msgs.slice(0, 200).map((m) => ({ severity: m.severity, code: m.code, text: m.text, key: m.key, waived: m.waived || undefined })), more: msgs.length > 200 ? msgs.length - 200 : undefined, links: rep.links.map((l) => ({ name: l.name, a: l.a, b: l.b, mated: l.offset !== undefined && l.offset <= 0.5 && !!l.facing, off_mm: l.offset, gap_mm: l.gap, pins: l.rows.length, mismatched: l.rows.filter((r) => r.state !== "ok" && r.state !== "empty").length })), note: "waive a message with edit op waive {key, note} once it is understood." } };
  }
  if (action === "nets") {
    const rep = await report(d, true); const q = a.net ? String(a.net).toLowerCase() : "";
    const nets = rep.nets.filter((n) => (!q || n.name.toLowerCase().includes(q) || n.members.some((m) => m.net.toLowerCase().includes(q))) && (a.all === true || q || n.boards > 1));
    return { result: { system: entry.path, nets: nets.slice(0, 300).map((n) => ({ net: n.name, boards: n.boards, members: n.members.map((m) => `${m.boardName}:${m.net}`), aliases: n.aliases.length ? n.aliases : undefined, through: n.wires.length ? n.wires : undefined })), more: nets.length > 300 ? nets.length - 300 : undefined, note: a.all ? undefined : "Only nets that cross boards; all: true lists every board net." } };
  }
  if (action === "render") {
    const views: ("top" | "3d")[] = a.view === "both" ? ["top", "3d"] : [a.view === "3d" ? "3d" : "top"];
    const svgs = views.map((v) => FAB.writeSvg(renderSystem(d, boards, { view: v, azimuth: typeof a.azimuth === "number" ? a.azimuth : undefined, elevation: typeof a.elevation === "number" ? a.elevation : undefined, highlight: Array.isArray(a.highlight) ? a.highlight.map(String) : undefined }).page));
    const result = { system: entry.path, views, note: views.includes("top") ? "The layout from above: boards in green, connectors in gold, links in orange." : undefined };
    return svgs.length === 1 ? { result, svg: svgs[0] } : { result, svgs };
  }
  if (action === "export") {
    const what = String(a.output || "netlist");
    if (what === "netlist") {
      const csv = systemNetlistCsv(await report(d, true));
      if (o.local) return { result: { system: entry.path, file: `${stemOf(entry.path)}-netlist.csv` }, files: [{ name: `${stemOf(entry.path)}-netlist.csv`, data: csv }] };
      const st = await deps.store(`${stemOf(entry.path)}-netlist.csv`, enc(csv));
      return { result: { system: entry.path, download: `${deps.site}${st.path}`, file: st.name, note: "Give the person the download link." } };
    }
    if (what === "assembly") {
      writeOk(req);
      const path = `${stemOf(entry.path)} assembly.jasm`; const had = p.docs.find((x) => x.path.toLowerCase() === path.toLowerCase());
      if (had) { const ad = opened(had, deps, "assembly"); const r = assemblyFor(d, boards, await ad.doc()); await ad.commit(r.changes); return { result: { system: entry.path, assembly: had.path, updated: r.changes.length, note: "The assembly's boards were moved to where the system puts them. Open it for the full 3D model and the interference check." } }; }
      const r = assemblyFor(d, boards, null); const made = await deps.create(path, r.text, "assembly"); if (!p.docs.some((x) => x.docId === made.docId)) p.docs.push(made);
      return { result: { system: entry.path, assembly: made.path, created: true, note: "An assembly with every board where the system puts them, each fixed. Open it for the full 3D model, mates and the interference check (Mechanical CAD)." } };
    }
    throw new ToolError("output is netlist or assembly.");
  }
  if (action === "edit") {
    writeOk(req);
    let r; try { r = systemEdits(d, editsOf(a), { docs: p.docs, boards }); } catch (e) { if (e instanceof EditError) throw new ToolError(`Nothing was changed: ${e.problems.join(" ")}`); throw e; }
    const after = r.doc;
    if (a.dry_run === true) { const b2 = await boardsFor(p, after, deps); return { result: { dry_run: true, would_make: r.made, ...(describeSystem(entry, after, b2, analyseSystem(after, { boards: b2, harnesses: await harnessesFor(p, after, deps) })) as object) } }; }
    await od.commit(r.changes);
    const now = await od.doc(); const b2 = await boardsFor(p, now, deps);
    return { result: { made: r.made.length ? r.made : undefined, ...(describeSystem(entry, now, b2, analyseSystem(now, { boards: b2, harnesses: await harnessesFor(p, now, deps) })) as object) } };
  }
  throw new ToolError(`action is one of list, create, get, check, nets, render, export, edit; not "${action}".`);
}

/** The harnesses tool. */
export async function harnessesTool(req: { args: any; canWrite: boolean; project: Project | null }, deps: SystemDeps, o: { local?: boolean } = {}): Promise<Out> {
  const p = req.project; if (!p) throw new ToolError("This tool needs a project.");
  const a = req.args || {}; const action = String(a.action || "get");
  const FAB = W.KiCadFab || {};
  const env = async (doc: ItemDoc | null) => {
    const ids = new Set<string>(); if (doc) for (const c of F.connectorsOf(doc)) if (c.mates && c.mates.board) ids.add(c.mates.board);
    for (const e of editsList()) { const m = e && (e.mates || (e.set && e.set.mates)); const ent = m && findEntry({ docs: p.docs }, m.board, ["kicad_pcb"]); if (ent) ids.add(ent.docId); }
    const boards = new Map<string, BoardFacts | null>();
    await Promise.all([...ids].map(async (id) => { const e = p.docs.find((x) => x.docId === id); boards.set(id, e ? await deps.boardFacts(e).catch(() => null) : null); }));
    return { docs: p.docs, boards, names: new Map([...ids].map((id) => [id, stemOf(p.docs.find((x) => x.docId === id)?.path || id)])) };
  };
  const editsList = (): any[] => (Array.isArray(a.edits) ? a.edits : []);
  if (action === "create") {
    writeOk(req);
    const path = newName(p, "Harness", F.HARNESS_EXT, a.name);
    let text = F.newHarnessText(typeof a.title === "string" ? a.title : stemOf(path));
    if (editsList().length) { const ev = await env(null); try { text = serializeItemDoc(harnessEdits(parseItemDoc(text, F.HARNESS_KIND), editsOf(a), ev).doc); } catch (e) { if (e instanceof EditError) throw new ToolError(`Nothing was created: ${e.problems.join(" ")}`); throw e; } }
    const entry = await deps.create(path, text, F.HARNESS_DOC_TYPE); if (!p.docs.some((d) => d.docId === entry.docId)) p.docs.push(entry);
    // a system of the project takes the new harness in when there is one and the harness plugs into its boards
    const d = parseItemDoc(text, F.HARNESS_KIND);
    return { result: { created: entry.path, ...(describeHarness(entry, d) as object), next: "edit adds connectors (mates: {board, ref} takes the pins and their nets from the board), wires (wire_all for a straight cable), cables and parts; systems edit op add_harness puts it in a system." } };
  }
  if (action === "list") return { result: { harnesses: ofType(p, F.HARNESS_DOC_TYPE, F.HARNESS_EXT).map((d) => ({ harness: d.path })) } };
  const entry = findDoc(p, a.harness, F.HARNESS_DOC_TYPE, F.HARNESS_EXT, "harness", "harnesses action \"create\" makes one.");
  const od = opened(entry, deps, F.HARNESS_KIND); const d = await od.doc();
  if (action === "get") return { result: describeHarness(entry, d) };
  if (action === "check") { const ev = await env(d); const msgs = checkHarness(d, { boards: ev.boards, boardNames: ev.names }); return { result: { harness: entry.path, errors: msgs.filter((m) => m.severity === "error").length, warnings: msgs.filter((m) => m.severity === "warning").length, messages: msgs } }; }
  if (action === "bom") return { result: { harness: entry.path, lines: harnessBom(d), note: `Wire is in mm of cut length (each wire's length + the ${F.harnessSettings(d).allowance} mm strip allowance); cable in mm.` } };
  if (action === "wires") return { result: { harness: entry.path, wires: wireTable(d) } };
  if (action === "render") {
    const r = renderHarness(d, { projectName: p.name }); const want = a.sheet !== undefined ? String(a.sheet).toLowerCase() : "diagram";
    const i = r.sheets.findIndex((s) => s.id === want || s.name.toLowerCase() === want || String(r.sheets.indexOf(s) + 1) === want);
    if (i < 0) throw new ToolError(`sheet is one of ${r.sheets.map((s) => s.id).join(", ")}.`);
    return { result: { harness: entry.path, sheet: r.sheets[i].name, sheets: r.sheets.map((s) => s.id) }, svg: FAB.writeSvg(r.pages[i]) };
  }
  if (action === "export") {
    const what = String(a.output || "pdf"); const stem = stemOf(entry.path);
    let name: string, data: Uint8Array;
    if (what === "pdf") { const r = renderHarness(d, { projectName: p.name }); data = FAB.writePdf({ pages: r.pages, creator: "Junction", title: F.harnessSettings(d).title || stem, subject: "Harness drawing", date: new Date() }); name = `${stem}.pdf`; }
    else if (what === "bom_csv") { data = enc(harnessBomCsv(d)); name = `${stem}-bom.csv`; }
    else if (what === "wires_csv") { data = enc(wireTableCsv(d)); name = `${stem}-wires.csv`; }
    else throw new ToolError("output is pdf, bom_csv or wires_csv.");
    if (o.local) return { result: { harness: entry.path, file: name, bytes: data.length }, files: [{ name, data: what === "pdf" ? b64(data) : new TextDecoder().decode(data) }] };
    const st = await deps.store(name, data);
    return { result: { harness: entry.path, download: `${deps.site}${st.path}`, file: st.name, note: "Give the person the download link." } };
  }
  if (action === "edit") {
    writeOk(req);
    const ev = await env(d);
    let r; try { r = harnessEdits(d, editsOf(a), ev); } catch (e) { if (e instanceof EditError) throw new ToolError(`Nothing was changed: ${e.problems.join(" ")}`); throw e; }
    if (a.dry_run === true) return { result: { dry_run: true, would_make: r.made, ...(describeHarness(entry, r.doc) as object), checks: checkHarness(r.doc, { boards: ev.boards, boardNames: ev.names }) } };
    await od.commit(r.changes);
    const now = await od.doc();
    const msgs = checkHarness(now, { boards: ev.boards, boardNames: ev.names });
    return { result: { made: r.made.length ? r.made : undefined, ...(describeHarness(entry, now) as object), checks: { errors: msgs.filter((m) => m.severity === "error").length, warnings: msgs.filter((m) => m.severity === "warning").length, first: msgs.slice(0, 8).map((m) => m.text) } } };
  }
  throw new ToolError(`action is one of list, create, get, check, bom, wires, render, export, edit; not "${action}".`);
}

/** get_bom harness: the harness BOM as get_bom lines. */
export async function harnessBomLines(p: Project, name: unknown, deps: SystemDeps) {
  const entry = findDoc(p, name, F.HARNESS_DOC_TYPE, F.HARNESS_EXT, "harness", "harnesses action \"create\" makes one.");
  return { harness: entry.path, lines: harnessBom(await opened(entry, deps, F.HARNESS_KIND).doc()) };
}
export { parseItemDoc };
