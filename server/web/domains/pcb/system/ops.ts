// system/ops.ts — every edit of a system or a harness as item changes, one implementation for the editors, the
// MCP tools (mcp/systems.ts) and the Python harness.
//
// `systemEdits(doc, edits, env)` and `harnessEdits(doc, edits, env)` apply a list of edits in order to a copy of
// the document (so a later edit sees an earlier one: a wire can name the connector added before it) and return
// the changes to commit, or throw an EditError listing what is wrong (nothing is applied then).  Items are named by
// id or by name; boards and harnesses of the project by path, file name or document id.
import { addedChange, applyChange, clone, modifiedChange, removedChange, type Item, type ItemChange, type ItemDoc, type JsonObject } from "../../../shared/itemdoc/itemdoc";
import { partOf, type BoardFacts } from "./boards";
import { freeSpot } from "./diagram";
import {
  boardsOf, cablesOf, connectorsOf, harnessesOf, linksOf, MAPPINGS, newId, nextName, num, orderAfter, partsOf, str, waiversOf, wiresOf,
  HARNESS_ITEM_ID, SYSTEM_ITEM_ID, type HarnessConnector, type Mapping, type SystemBoard, type SystemLink,
} from "./format";
import { matedPlacement } from "./space";

export class EditError extends Error { constructor(readonly problems: string[]) { super(problems.join(" ")); } }
export interface DocEntry { docId: string; path: string; docType: string }
export interface EditEnv {
  /** the project's documents, to find boards and harnesses by path */
  docs: DocEntry[];
  /** board facts by board document id, for the edits that read a board (mate, connectors from a board) */
  boards?: Map<string, BoardFacts | null>;
}
export type Edit = JsonObject & { op: string };
export interface EditResult { changes: ItemChange[]; made: { op: string; id: string; name: string }[]; doc: ItemDoc }

const base = (p: string) => p.replace(/^.*\//, "");
const stem = (p: string) => base(p).replace(/\.[^.]+$/, "");
/** A project document by path, file name, stem or id, of one of the types. */
export function findEntry(env: EditEnv, q: unknown, types: string[]): DocEntry | null {
  const s = str(q).trim(); if (!s) return null; const l = s.toLowerCase();
  const docs = env.docs.filter((d) => types.includes(d.docType));
  return docs.find((d) => d.docId === s) || docs.find((d) => d.path.toLowerCase() === l) || docs.find((d) => base(d.path).toLowerCase() === l)
    || (() => { const m = docs.filter((d) => stem(d.path).toLowerCase() === l.replace(/\.[^.]+$/, "")); return m.length === 1 ? m[0] : null; })()
    || (() => { const m = docs.filter((d) => d.path.toLowerCase().startsWith(l.replace(/\/$/, "") + "/")); return m.length === 1 ? m[0] : null; })();
}

class Work {
  readonly doc: ItemDoc; readonly changes: ItemChange[] = []; readonly made: EditResult["made"] = []; readonly problems: string[] = [];
  constructor(d: ItemDoc) { this.doc = { kind: d.kind, version: d.version, head: clone(d.head), items: new Map(Array.from(d.items, ([k, v]) => [k, clone(v)])) }; }
  add(item: Item, op: string): Item { const c = addedChange(item); applyChange(this.doc, c); this.changes.push(c); this.made.push({ op, id: item.id, name: str(item.name, item.id) }); return item; }
  set(before: Item, patch: JsonObject): void {
    const after = clone(before) as Item; for (const [k, v] of Object.entries(patch)) { if (v === undefined || v === null) delete after[k]; else after[k] = clone(v); }
    const c = modifiedChange(before, after); if (c) { applyChange(this.doc, c); this.changes.push(c); }
  }
  remove(item: Item): void { const c = removedChange(item); applyChange(this.doc, c); this.changes.push(c); }
  ensureHead(id: string, type: string, extra: JsonObject): Item { const h = this.doc.items.get(id); return h || this.add({ id, type, ...extra } as Item, "settings"); }
}

const finite = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const pick = (e: JsonObject, keys: string[]): JsonObject => { const o: JsonObject = {}; for (const k of keys) if (e[k] !== undefined) o[k] = e[k]; return o; };

// ---------------------------------------------------------------- systems

function findBoard(w: Work, env: EditEnv, q: unknown): SystemBoard | null {
  const s = str(q).trim(); if (!s) return null; const l = s.toLowerCase();
  const bs = boardsOf(w.doc);
  const hit = bs.find((b) => b.id === s) || bs.find((b) => b.name.toLowerCase() === l) || bs.find((b) => b.docId === s) || bs.find((b) => b.path.toLowerCase() === l) || bs.find((b) => base(b.path).toLowerCase() === l);
  if (hit) return hit;
  const e = findEntry(env, s, ["kicad_pcb"]); return e ? bs.find((b) => b.docId === e.docId) || null : null;
}
function findLink(w: Work, q: unknown): SystemLink | null { const s = str(q).trim(); const l = s.toLowerCase(); const ls = linksOf(w.doc); return ls.find((x) => x.id === s) || ls.find((x) => x.name.toLowerCase() === l) || null; }
function boardEnd(w: Work, env: EditEnv, v: unknown, what: string): { board: SystemBoard; ref: string } | null {
  let board: unknown, ref: unknown;
  if (typeof v === "string") { const m = /^(.*)[.:/ ](\w+)$/.exec(v.trim()); if (m) { board = m[1]; ref = m[2]; } }
  else if (v && typeof v === "object") { board = (v as JsonObject).board; ref = (v as JsonObject).ref; }
  const b = findBoard(w, env, board);
  if (!b) { w.problems.push(`${what}: no board ${JSON.stringify(board ?? "")} in the system (the boards are ${boardsOf(w.doc).map((x) => x.name).join(", ") || "none"}).`); return null; }
  if (!str(ref)) { w.problems.push(`${what}: say which connector of ${b.name} (its reference, "J1").`); return null; }
  return { board: b, ref: str(ref) };
}

/** Move board b of a link so its connector meets a's. */
function mateLink(w: Work, env: EditEnv, l: SystemLink): void {
  const a = w.doc.items.get(l.a.board) as SystemBoard | undefined, b = w.doc.items.get(l.b.board) as SystemBoard | undefined;
  if (!a || !b) return;
  const fa = env.boards && env.boards.get(a.docId), fb = env.boards && env.boards.get(b.docId);
  if (!fa || !fb) { w.problems.push(`${l.name}: the boards have to be read to mate the link.`); return; }
  const pa = partOf(fa, l.a.ref), pb = partOf(fb, l.b.ref);
  if (!pa || !pb) { w.problems.push(`${l.name}: ${!pa ? `${a.name} has no ${l.a.ref}` : `${b.name} has no ${l.b.ref}`}.`); return; }
  w.set(b, matedPlacement(l, a, fa, pa, b, fb, pb) as unknown as JsonObject);
}

export function systemEdits(d: ItemDoc, edits: Edit[], env: EditEnv): EditResult {
  const w = new Work(d);
  w.ensureHead(SYSTEM_ITEM_ID, "system", { units: "mm" });
  edits.forEach((e, i) => {
    const at = `Edit ${i + 1} (${str(e.op)})`;
    switch (e.op) {
      case "add_board": {
        const ent = findEntry(env, e.board ?? e.path, ["kicad_pcb"]);
        if (!ent) { w.problems.push(`${at}: no board ${JSON.stringify(e.board ?? e.path ?? "")} in the project (the boards are ${env.docs.filter((x) => x.docType === "kicad_pcb").map((x) => x.path).join(", ") || "none"}).`); return; }
        const bs = boardsOf(w.doc);
        const name = str(e.name) || stem(ent.path) || nextName(bs.map((b) => b.name), "Board ");
        if (bs.some((b) => b.name === name)) { w.problems.push(`${at}: a board is already called ${name}; give another name.`); return; }
        // beside the last board, unless told where
        let x = 0; for (const b of bs) { const f = env.boards && env.boards.get(b.docId); x = Math.max(x, num(b.x) + (f ? (f.box[2] - f.box[0]) / 2 : 50) + 10); }
        const f = env.boards && env.boards.get(ent.docId); if (bs.length && f) x += (f.box[2] - f.box[0]) / 2;
        w.add({ id: newId(), type: "board", name, docId: ent.docId, path: ent.path, order: orderAfter(bs), x: finite(e.x) ? e.x : Math.round(x), y: finite(e.y) ? e.y : 0, z: finite(e.z) ? e.z : 0, rot: finite(e.rot) ? e.rot : 0, flip: e.flip === true } as Item, e.op);
        return;
      }
      case "place": case "move": {
        const b = findBoard(w, env, e.board); if (!b) { w.problems.push(`${at}: no board ${JSON.stringify(e.board ?? "")} in the system.`); return; }
        const p: JsonObject = pick(e, ["x", "y", "z", "rot", "flip", "hidden", "name"]);
        if (Array.isArray(e.by)) { const by = e.by as number[]; p.x = num(b.x) + num(by[0]); p.y = num(b.y) + num(by[1]); p.z = num(b.z) + num(by[2]); }
        if (finite(e.turn)) p.rot = ((num(b.rot) + e.turn) % 360 + 360) % 360;
        for (const k of ["x", "y", "z", "rot"]) if (p[k] !== undefined && !finite(p[k])) { w.problems.push(`${at}: ${k} must be a number.`); return; }
        w.set(b, p); return;
      }
      case "remove_board": {
        const b = findBoard(w, env, e.board); if (!b) { w.problems.push(`${at}: no board ${JSON.stringify(e.board ?? "")} in the system.`); return; }
        for (const l of linksOf(w.doc)) if (l.a.board === b.id || l.b.board === b.id) w.remove(l);
        w.remove(b); return;
      }
      case "connect": case "add_link": {
        const a = boardEnd(w, env, e.a, at), b = boardEnd(w, env, e.b, at); if (!a || !b) return;
        if (a.board.id === b.board.id) { w.problems.push(`${at}: both ends are on ${a.board.name}; a link joins two boards.`); return; }
        const mapping = (str(e.mapping, "straight") as Mapping);
        if (!MAPPINGS.some((m) => m.id === mapping)) { w.problems.push(`${at}: mapping is one of ${MAPPINGS.map((m) => m.id).join(", ")}.`); return; }
        const pins = Array.isArray(e.pins) ? (e.pins as unknown[]).map((p) => (Array.isArray(p) ? [str(p[0]), str(p[1])] : null)).filter(Boolean) as [string, string][] : undefined;
        if (mapping === "custom" && !(pins && pins.length)) { w.problems.push(`${at}: a custom mapping needs pins: [["1", "2"], …].`); return; }
        const ls = linksOf(w.doc);
        const l = w.add({ id: newId(), type: "link", name: str(e.name) || `${a.board.name} ${a.ref} – ${b.board.name} ${b.ref}`, order: orderAfter(ls), a: { board: a.board.id, ref: a.ref }, b: { board: b.board.id, ref: b.ref }, mapping, ...(pins ? { pins } : {}), ...(finite(e.gap) ? { gap: e.gap } : {}) } as Item, e.op) as SystemLink;
        if (e.mate === true) mateLink(w, env, l);
        return;
      }
      case "set_link": {
        const l = findLink(w, e.link); if (!l) { w.problems.push(`${at}: no link ${JSON.stringify(e.link ?? "")}.`); return; }
        const p = pick(e, ["mapping", "pins", "gap", "name"]);
        if (p.mapping !== undefined && !MAPPINGS.some((m) => m.id === p.mapping)) { w.problems.push(`${at}: mapping is one of ${MAPPINGS.map((m) => m.id).join(", ")}.`); return; }
        w.set(l, p); return;
      }
      case "mate": {
        const l = findLink(w, e.link); if (!l) { w.problems.push(`${at}: no link ${JSON.stringify(e.link ?? "")}.`); return; }
        if (finite(e.gap)) w.set(l, { gap: e.gap });
        mateLink(w, env, w.doc.items.get(l.id) as SystemLink); return;
      }
      case "disconnect": case "remove_link": {
        const l = findLink(w, e.link); if (!l) { w.problems.push(`${at}: no link ${JSON.stringify(e.link ?? "")}.`); return; }
        w.remove(l); return;
      }
      case "add_harness": {
        const ent = findEntry(env, e.harness, ["harness"]);
        if (!ent) { w.problems.push(`${at}: no harness ${JSON.stringify(e.harness ?? "")} in the project.`); return; }
        if (harnessesOf(w.doc).some((h) => h.docId === ent.docId)) return;
        w.add({ id: newId(), type: "harness", name: str(e.name) || stem(ent.path), docId: ent.docId, path: ent.path, order: orderAfter(harnessesOf(w.doc)) } as Item, e.op); return;
      }
      case "remove_harness": {
        const s = str(e.harness); const h = harnessesOf(w.doc).find((x) => x.id === s || x.name === s || x.docId === s || x.path === s || base(x.path) === s);
        if (!h) { w.problems.push(`${at}: no harness ${JSON.stringify(s)} in the system.`); return; }
        w.remove(h); return;
      }
      case "waive": {
        const key = str(e.key); if (!key) { w.problems.push(`${at}: give the message's key (from check).`); return; }
        if (!waiversOf(w.doc).some((x) => x.key === key)) w.add({ id: newId(), type: "waiver", key, ...(e.note ? { note: str(e.note) } : {}) } as Item, e.op);
        return;
      }
      case "unwaive": { for (const x of waiversOf(w.doc)) if (x.key === str(e.key)) w.remove(x); return; }
      case "settings": { const h = w.doc.items.get(SYSTEM_ITEM_ID)!; w.set(h, pick(e, ["name"])); return; }
      default: w.problems.push(`${at}: unknown op. The ops are add_board, place, remove_board, connect, set_link, mate, disconnect, add_harness, remove_harness, waive, unwaive, settings.`);
    }
  });
  if (w.problems.length) throw new EditError(w.problems);
  return { changes: w.changes, made: w.made, doc: w.doc };
}

// ---------------------------------------------------------------- harnesses

function findConn(w: Work, q: unknown): HarnessConnector | null { const s = str(q).trim(); const l = s.toLowerCase(); const cs = connectorsOf(w.doc); return cs.find((c) => c.id === s) || cs.find((c) => c.name.toLowerCase() === l) || null; }
function findAny(w: Work, q: unknown): Item | null {
  const s = str(q).trim(); if (!s) return null; const l = s.toLowerCase();
  const all = [...connectorsOf(w.doc), ...wiresOf(w.doc), ...cablesOf(w.doc), ...partsOf(w.doc)] as Item[];
  return all.find((i) => i.id === s) || all.find((i) => str(i.name).toLowerCase() === l) || null;
}
function pinEnd(w: Work, v: unknown, what: string): { conn: string; pin: string } | null {
  let c: unknown, p: unknown;
  if (typeof v === "string") { const m = /^(.+?)[.:](\w+)$/.exec(v.trim()); if (m) { c = m[1]; p = m[2]; } else c = v; }
  else if (v && typeof v === "object") { c = (v as JsonObject).conn ?? (v as JsonObject).connector; p = (v as JsonObject).pin; }
  const cc = findConn(w, c);
  if (!cc) { w.problems.push(`${what}: no connector ${JSON.stringify(c ?? "")} (the connectors are ${connectorsOf(w.doc).map((x) => x.name).join(", ") || "none"}).`); return null; }
  const pin = p === undefined || p === "" ? (cc.kind === "splice" ? "1" : "") : str(p);
  if (!pin) { w.problems.push(`${what}: say which pin of ${cc.name} ("${cc.name}.1").`); return null; }
  if (!(Number(pin) >= 1 && Number(pin) <= num(cc.pins) && Number.isInteger(Number(pin)))) {
    if (cc.kind === "splice") return { conn: cc.id, pin: "1" };
    w.problems.push(`${what}: ${cc.name} has pins 1 to ${cc.pins}, not ${pin}.`); return null;
  }
  return { conn: cc.id, pin };
}
const CONN_KEYS = ["name", "kind", "pins", "pinNames", "mpn", "manufacturer", "description", "terminal", "gender", "x", "y", "length"];
const WIRE_KEYS = ["name", "signal", "color", "gauge", "length", "mpn"];
const CABLE_KEYS = ["name", "cores", "shield", "mpn", "manufacturer", "description", "color", "length"];
const PART_KEYS = ["name", "mpn", "manufacturer", "description", "qty", "unit"];

/** Where a connector plugs into a board: board by path, the board's part, and the pins and nets it gives. */
function mateOf(w: Work, env: EditEnv, v: unknown, what: string): { mates: JsonObject; pins: number; names: string[] } | null {
  if (!v || typeof v !== "object") { w.problems.push(`${what}: mates is { board, ref }.`); return null; }
  const o = v as JsonObject; const ent = findEntry(env, o.board, ["kicad_pcb"]);
  if (!ent) { w.problems.push(`${what}: no board ${JSON.stringify(o.board ?? "")} in the project.`); return null; }
  const f = env.boards && env.boards.get(ent.docId); const p = f ? partOf(f, str(o.ref)) : null;
  if (f && !p) { w.problems.push(`${what}: ${ent.path} has no part ${str(o.ref)}.`); return null; }
  return { mates: { board: ent.docId, ref: str(o.ref), boardName: stem(ent.path) }, pins: p ? p.pins.length : 0, names: p ? p.pins.map((q) => q.net.replace(/^.*\//, "")) : [] };
}

export function harnessEdits(d: ItemDoc, edits: Edit[], env: EditEnv): EditResult {
  const w = new Work(d);
  w.ensureHead(HARNESS_ITEM_ID, "harness", { units: "mm", allowance: 10 });
  edits.forEach((e, i) => {
    const at = `Edit ${i + 1} (${str(e.op)})`;
    switch (e.op) {
      case "add_connector": case "add_splice": case "add_flying": {
        const kind = e.op === "add_splice" ? "splice" : e.op === "add_flying" ? "flying" : (str(e.kind, "connector") as HarnessConnector["kind"]);
        const cs = connectorsOf(w.doc);
        const name = str(e.name) || nextName(cs.map((c) => c.name), kind === "splice" ? "SP" : kind === "flying" ? "FL" : "X");
        if (cs.some((c) => c.name === name)) { w.problems.push(`${at}: there is already a ${name}.`); return; }
        let pins = num(e.pins, kind === "splice" ? 1 : 0); let pinNames = Array.isArray(e.pinNames) ? (e.pinNames as unknown[]).map((v) => str(v)) : undefined; let mates: JsonObject | undefined;
        if (e.mates) { const m = mateOf(w, env, e.mates, at); if (!m) return; mates = m.mates; if (!pins && m.pins) pins = m.pins; if (!pinNames && m.names.some(Boolean)) pinNames = m.names; }
        if (!(pins >= 1 && pins <= 400 && Number.isInteger(pins))) { w.problems.push(`${at}: pins is the number of positions, 1 to 400.`); return; }
        const spot = freeSpot(w.doc);
        w.add({ id: newId(), type: "connector", ...pick(e, CONN_KEYS), name, kind, pins, ...(pinNames ? { pinNames } : {}), ...(mates ? { mates } : {}), order: orderAfter(cs), x: finite(e.x) ? e.x : spot[0], y: finite(e.y) ? e.y : spot[1] } as Item, e.op);
        return;
      }
      case "add_wire": {
        const from = pinEnd(w, e.from, `${at} from`), to = pinEnd(w, e.to, `${at} to`); if (!from || !to) return;
        let cable: string | undefined;
        if (e.cable !== undefined) { const cb = findAny(w, e.cable); if (!cb || cb.type !== "cable") { w.problems.push(`${at}: no cable ${JSON.stringify(e.cable)}.`); return; } cable = cb.id; }
        const ws = wiresOf(w.doc);
        w.add({ id: newId(), type: "wire", ...pick(e, WIRE_KEYS), name: str(e.name) || nextName(ws.map((x) => x.name), "W"), order: orderAfter(ws), from, to, ...(cable ? { cable } : {}) } as Item, e.op);
        return;
      }
      case "wire_all": {
        // a wire for every pin of one connector to the same pin (or the mapped one) of another, named after the signals
        const a = findConn(w, e.from), b = findConn(w, e.to);
        if (!a || !b) { w.problems.push(`${at}: from and to are two connectors.`); return; }
        const n = Math.min(num(a.pins), num(b.pins)); const reverse = e.mapping === "reverse";
        let cable: string | undefined; if (e.cable !== undefined) { const cb = findAny(w, e.cable); if (!cb || cb.type !== "cable") { w.problems.push(`${at}: no cable ${JSON.stringify(e.cable)}.`); return; } cable = cb.id; }
        const skip = e.skip_unnamed === true;
        for (let p = 1; p <= n; p++) {
          const q = reverse ? n + 1 - p : p; const sig = (a.pinNames && a.pinNames[p - 1]) || (b.pinNames && b.pinNames[q - 1]) || "";
          if (skip && !sig) continue;
          const ws = wiresOf(w.doc);
          w.add({ id: newId(), type: "wire", ...pick(e, ["color", "gauge", "length", "mpn"]), name: nextName(ws.map((x) => x.name), "W"), order: orderAfter(ws), from: { conn: a.id, pin: String(p) }, to: { conn: b.id, pin: String(q) }, ...(sig ? { signal: sig } : {}), ...(cable ? { cable } : {}) } as Item, e.op);
        }
        return;
      }
      case "add_cable": {
        const cs = cablesOf(w.doc); const name = str(e.name) || nextName(cs.map((c) => c.name), "C");
        const cores = num(e.cores, Array.isArray(e.wires) ? (e.wires as unknown[]).length : 0);
        if (!(cores >= 1)) { w.problems.push(`${at}: cores is how many conductors the cable has.`); return; }
        const cb = w.add({ id: newId(), type: "cable", ...pick(e, CABLE_KEYS), name, cores, order: orderAfter(cs) } as Item, e.op);
        for (const q of Array.isArray(e.wires) ? (e.wires as unknown[]) : []) { const wi = findAny(w, q); if (!wi || wi.type !== "wire") { w.problems.push(`${at}: no wire ${JSON.stringify(q)}.`); continue; } w.set(wi, { cable: cb.id }); }
        return;
      }
      case "add_part": {
        if (!str(e.description) && !str(e.mpn)) { w.problems.push(`${at}: a part needs a description or a part number.`); return; }
        const ps = partsOf(w.doc);
        w.add({ id: newId(), type: "part", ...pick(e, PART_KEYS), name: str(e.name) || nextName(ps.map((p) => p.name), "A"), description: str(e.description) || str(e.mpn), qty: num(e.qty, 1), order: orderAfter(ps) } as Item, e.op);
        return;
      }
      case "update": {
        const it = findAny(w, e.item ?? e.name ?? e.id); if (!it) { w.problems.push(`${at}: no item ${JSON.stringify(e.item ?? e.name ?? e.id ?? "")}.`); return; }
        const set = (e.set && typeof e.set === "object" ? e.set : {}) as JsonObject;
        const keys = it.type === "connector" ? CONN_KEYS : it.type === "wire" ? [...WIRE_KEYS, "cable"] : it.type === "cable" ? CABLE_KEYS : PART_KEYS;
        const bad = Object.keys(set).filter((k) => !keys.includes(k) && !(it.type === "connector" && k === "mates") && !(it.type === "wire" && (k === "from" || k === "to")));
        if (bad.length) { w.problems.push(`${at}: a ${it.type} has no ${bad.join(", ")} (it takes ${keys.join(", ")}).`); return; }
        const p: JsonObject = { ...set };
        if (it.type === "wire") {
          if (set.from !== undefined) { const f = pinEnd(w, set.from, `${at} from`); if (!f) return; p.from = f; }
          if (set.to !== undefined) { const t = pinEnd(w, set.to, `${at} to`); if (!t) return; p.to = t; }
          if (set.cable !== undefined && set.cable !== null && set.cable !== "") { const cb = findAny(w, set.cable); if (!cb || cb.type !== "cable") { w.problems.push(`${at}: no cable ${JSON.stringify(set.cable)}.`); return; } p.cable = cb.id; }
          if (set.cable === "") p.cable = null;
        }
        if (it.type === "connector" && set.mates !== undefined) { if (set.mates === null) p.mates = null; else { const m = mateOf(w, env, set.mates, at); if (!m) return; p.mates = m.mates; } }
        w.set(it, p); return;
      }
      case "remove": {
        const it = findAny(w, e.item ?? e.name ?? e.id); if (!it) { w.problems.push(`${at}: no item ${JSON.stringify(e.item ?? e.name ?? e.id ?? "")}.`); return; }
        if (it.type === "connector") for (const x of wiresOf(w.doc)) if (x.from.conn === it.id || x.to.conn === it.id) w.remove(x);
        if (it.type === "cable") for (const x of wiresOf(w.doc)) if (x.cable === it.id) w.set(x, { cable: null });
        w.remove(it); return;
      }
      case "settings": { const h = w.doc.items.get(HARNESS_ITEM_ID)!; w.set(h, pick(e, ["title", "revision", "company", "drawnBy", "date", "allowance"])); return; }
      default: w.problems.push(`${at}: unknown op. The ops are add_connector, add_splice, add_flying, add_wire, wire_all, add_cable, add_part, update, remove, settings.`);
    }
  });
  if (w.problems.length) throw new EditError(w.problems);
  return { changes: w.changes, made: w.made, doc: w.doc };
}
