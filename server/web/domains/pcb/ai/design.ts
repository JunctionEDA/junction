// design.ts — what the assistant's read tools see: the open document (or another sheet / the board
// of the project) turned into plain facts.  Nothing here changes the design.
//
// The numbers come from the same code the editor uses — kicad-canvas for parsing and item
// geometry, sch-tools for pins, connectivity and ERC, pcb-tools for the board netlist, ratsnest
// and DRC — so what the assistant is told agrees with what the person sees on the canvas.

import { ranksFromProject } from "../canvas/draw-order";
import { footprintModels, guessedModel } from "../viewer3d/models";
import { kicadFootprint, modelMatch, modelNames } from "./library";
import { silkBoxes } from "./silkscreen";
import { bodyClearance, bodyParts, boardThickness, foldModel, foldedClashes, foldedSvg, type BodyClash } from "../mech/body3d";
import { applySeverities } from "../dialogs/erc-rules";
import { collect as bomCollect } from "../parts/bom";
import { quotePriceChip } from "../parts/price-chip";

/* eslint-disable @typescript-eslint/no-explicit-any */
const W = window as any;
export const K = (): any => W.KiCadCanvas;
export const ED = (): any => W.CollabEditor;
const SCH = (): any => (W.CollabTools && W.CollabTools.sch) || null;
const PCB = (): any => W.PcbTools || null;

export interface DocRef { doc: any; path: string; docId: string; open: boolean }

export class ToolError extends Error {}

const r3 = (v: number) => Math.round(v * 1000) / 1000;
const baseName = (p: string) => p.split("/").pop() || p;

export function projectDocs(): { docId: string; path: string; docType: string }[] {
  const st = ED()?.api?.state; return (st && st.docs) || [];
}
export function openEntry(): { docId: string; path: string; docType: string } | null {
  const st = ED()?.api?.state; return (st && st.doc) || null;
}

/** Find a project document by what the model called it: its path, its file name, or "board". */
export function findDoc(name: string): { docId: string; path: string; docType: string } | null {
  const docs = projectDocs(); const q = name.trim().toLowerCase();
  return docs.find((d) => d.path.toLowerCase() === q)
    || docs.find((d) => baseName(d.path).toLowerCase() === q)
    || docs.find((d) => baseName(d.path).toLowerCase().replace(/\.kicad_(sch|pcb)$/, "") === q.replace(/\.kicad_(sch|pcb)$/, ""))
    || (/^(board|pcb|the board)$/.test(q) ? docs.find((d) => d.docType === "kicad_pcb") || null : null);
}

const cache = new Map<string, { at: number; doc: any }>();
/** Forget the parsed copies of the project's other documents (the harness changes them between two reads). */
export function forgetDocs(): void { cache.clear(); }
/** A copy of another document that is newer than the server's: the MCP host gives the documents a running script has
 *  planned and not yet drawn, so a board synced in the same script as its schematic reads that schematic. */
export const planned: { doc: ((docId: string) => any) | null } = { doc: null };

/**
 * The document a tool should read.  The open one is the live in-memory document; any other is
 * the server's current copy, parsed here and kept for a few seconds so a burst of tool calls
 * about the same sheet reads it once.
 */
export async function resolveDoc(name?: string): Promise<DocRef> {
  const open = openEntry(); const live = ED()?.kdoc;
  if (!name || (open && findDoc(name)?.docId === open.docId)) {
    if (!open || !live) throw new ToolError("No document is open in the editor yet.");
    return { doc: live, path: open.path, docId: open.docId, open: true };
  }
  const entry = findDoc(name);
  if (!entry) throw new ToolError(`There is no document "${name}" in this project. The documents are: ${projectDocs().map((d) => d.path).join(", ") || "(none)"}.`);
  const mine = planned.doc ? planned.doc(entry.docId) : null;
  if (mine) return { doc: mine, path: entry.path, docId: entry.docId, open: false };
  const hit = cache.get(entry.docId);
  if (hit && Date.now() - hit.at < 8000) return { doc: hit.doc, path: entry.path, docId: entry.docId, open: false };
  const r = await fetch(`/api/docs/${entry.docId}/content?v=${Date.now()}`);
  if (!r.ok) throw new ToolError(`Could not read ${entry.path} (${r.status}).`);
  let doc: any;
  try { doc = K().parseDoc(await r.text(), entry.docType); } catch { throw new ToolError(`${entry.path} could not be parsed.`); }
  // the snapshot is as old as the last save: bring it up to now with the edits made since
  const seq = Number(r.headers.get("x-snapshot-seq"));
  if (isFinite(seq)) {
    try {
      const o = await fetch(`/api/docs/${entry.docId}/ops?since=${seq}`, { credentials: "same-origin" });
      if (o.ok) for (const op of (await o.json()).ops || []) for (const c of op.changes || []) { try { K().applyChange(doc, c, ED()?.IU); } catch (e) { console.warn("assistant: an edit could not be replayed on", entry.path, e); } }
    } catch { /* the snapshot alone is still better than nothing */ }
  }
  cache.set(entry.docId, { at: Date.now(), doc });
  return { doc, path: entry.path, docId: entry.docId, open: false };
}

// ---------------------------------------------------------------- fields

export function fieldsOf(node: any): Record<string, string> {
  const k = K(); const out: Record<string, string> = {};
  for (const p of k.kids(node, "property")) out[k.str(p[1])] = k.str(p[2]);
  return out;
}
const PART_FIELD = /^(mpn|mfr|mfg|manufacturer|manufacturer[ _-]?part.*|part[ _-]?(number|no)|pn|lcsc.*|jlc.*|digi-?key.*|mouser.*|farnell.*|rs.*part.*|supplier.*|vendor.*|sku|description)$/i;
const usableUrl = (s: string) => /^https?:\/\/\S+$/i.test(s.trim());

function isPower(doc: any, it: any): boolean {
  const s = SCH();
  try { return !!(s && s._.isPowerSymbol(doc, it.lib || "")); } catch { return /^power:/i.test(it.lib || ""); }
}
const components = (doc: any): any[] => Array.from(doc.items.values()).filter((it: any) => it.kind === (doc.type === "sch" ? "symbol" : "footprint"));
const refKey = (r: string) => { const m = /^(\D*)(\d*)(.*)$/.exec(r) || []; return [m[1] || "", Number(m[2] || 0), m[3] || ""] as const; };
const byRef = (a: any, b: any) => { const x = refKey(a.ref || ""), y = refKey(b.ref || ""); return x[0].localeCompare(y[0]) || x[1] - y[1] || x[2].localeCompare(y[2]); };

export function findByRef(doc: any, ref: string): any[] {
  const q = ref.trim().toLowerCase();
  return components(doc).filter((it) => (it.ref || "").toLowerCase() === q);
}

// ---------------------------------------------------------------- nets

interface SchNet { name: string; /** the name KiCad gives it on the board: a local or hierarchical label carries its sheet path */ board: string; named: boolean; pins: { ref: string; number: string; name: string; type: string }[]; labels: string[]; ids: string[] }

/** The sheet's nets with a name for each, the way KiCad names them: a label wins, else Net-(REF-Pad). */
export function schNets(doc: any): SchNet[] {
  const s = SCH(); if (!s) throw new ToolError("The schematic tools are not loaded.");
  const { nets } = s._.ercNets(doc); const out: SchNet[] = [];
  for (const n of nets) {
    const pins: SchNet["pins"] = []; const labels = new Set<string>(); let best = "", rank = 0;
    for (const t of n.terms) {
      const key: string = t.key || "";
      const m = /^(global|hier|local):(.*)$/.exec(key);
      if (m) { const rk = m[1] === "global" ? 3 : m[1] === "hier" ? 2 : 1; labels.add(m[2]); if (rk > rank || (rk === rank && m[2] < best)) { rank = rk; best = m[2]; } }
      if (t.pin && t.item.kind === "symbol" && !t.power) pins.push({ ref: t.item.ref || "?", number: t.pin.number, name: t.pin.name === "~" ? "" : t.pin.name, type: t.pin.type });
    }
    if (!pins.length && !labels.size) continue;   // a stray wire with nothing on it
    pins.sort((a, b) => byRef(a, b) || a.number.localeCompare(b.number, undefined, { numeric: true }));
    // An unnamed net takes its name from one of its pins, the way KiCad's connection graph picks it: a pin with a
    // real name beats a bare pad number, then the smaller name; a pin on its own is "unconnected-(…)" on the board.
    const auto = pins.map((p) => (p.name && p.name !== p.number ? `Net-(${p.ref}-${p.name})` : `Net-(${p.ref}-Pad${p.number})`))
      .sort((a, b) => Number(a.includes("-Pad")) - Number(b.includes("-Pad")) || (a < b ? -1 : a > b ? 1 : 0))[0];
    const first = pins[0];
    const name = best || auto || "(unnamed)";
    const alone = !best && pins.length === 1 ? `unconnected-(${first.ref}-${first.name && first.name !== first.number ? first.name.replace(/\//g, "{slash}") + "-" : ""}Pad${first.number})` : "";
    out.push({ name, board: best && rank < 3 ? "/" + best : alone || name, named: !!best, pins, labels: Array.from(labels), ids: Array.from(n.ids) });
  }
  return out.sort((a, b) => Number(b.named) - Number(a.named) || a.name.localeCompare(b.name));
}

// ---------------------------------------------------------------- tools

export function overview(): unknown {
  const ed = ED(); const st = ed?.api?.state; const doc = ed?.kdoc; const open = openEntry();
  if (!st || !st.project) throw new ToolError("No project is open.");
  const out: any = {
    project: st.project.name, your_role: st.role || "guest",
    documents: projectDocs().map((d) => ({ path: d.path, type: d.docType === "kicad_pcb" ? "board" : "schematic", open: !!open && d.docId === open.docId })),
  };
  if (!doc || !open) { out.open_document = null; return out; }
  const comps = components(doc); const kinds: Record<string, number> = {};
  for (const it of doc.items.values()) kinds[it.kind] = (kinds[it.kind] || 0) + 1;
  const od: any = { path: open.path, type: doc.type === "sch" ? "schematic" : "board", title_block: doc.titleBlock || {}, item_counts: kinds };
  if (doc.type === "sch") {
    const real = comps.filter((it) => !isPower(doc, it));
    od.page_mm = doc.page.map(r3); od.components = real.length; od.power_symbols = comps.length - real.length;
    od.sheet_name = doc.sheetName || ""; od.libraries = Array.from(doc.lib.keys()).sort();
    od.sub_sheets = Array.from(doc.items.values()).filter((it: any) => it.kind === "sheet").map((it: any) => ({ name: it.name, file: it.file }));
    try { od.nets = schNets(doc).length; } catch { /* tools not loaded */ }
  } else {
    od.footprints = comps.length; od.copper_layers = doc.copper.slice(); od.bounds_mm = (doc.bbox || []).map(r3);
    try { od.nets = PCB().netlist(doc).nets.size; } catch { /* tools not loaded */ }
  }
  out.open_document = od; out.selection = selectionSummary();
  return out;
}

function selectionSummary(): unknown {
  const ed = ED(); const doc = ed?.kdoc; if (!doc) return [];
  const ids: string[] = Array.from(ed.selection || []); if (!ids.length && ed.selected) ids.push(ed.selected.id);
  return ids.slice(0, 50).map((id) => { const it = doc.items.get(id); return it ? { id, kind: it.kind, ref: it.ref || undefined, value: it.value || undefined } : { id }; });
}

export async function listComponents(input: { doc?: string; filter?: string; include_power?: boolean }): Promise<unknown> {
  const { doc, path } = await resolveDoc(input.doc); const q = (input.filter || "").toLowerCase();
  const rows = components(doc).filter((it) => input.include_power || doc.type !== "sch" || !isPower(doc, it)).sort(byRef).map((it) => {
    const f = fieldsOf(it.node);
    const row: any = { ref: it.ref || "", value: it.value || "", x: r3(it.x || 0), y: r3(it.y || 0), rotation: it.rot || 0 };
    if (doc.type === "sch") { row.lib_id = it.lib || ""; row.footprint = f.Footprint || ""; if (it.unit && it.unit > 1) row.unit = it.unit; }
    else { row.footprint = it.lib || ""; row.side = it.layer === "B.Cu" ? "back" : "front"; }
    row.datasheet = usableUrl(f.Datasheet || "") ? "yes" : "no";
    const part = Object.keys(f).filter((n) => PART_FIELD.test(n) && f[n] && n !== "Description"); if (part.length) row.part_fields = part;
    if (f["Net names"]) row.net_names = f["Net names"];   // names of nets wired without a label, by pin (kicad_harness build)
    if (it.id) row.id = it.id;
    return row;
  }).filter((r) => !q || [r.ref, r.value, r.footprint, r.lib_id || ""].some((s: string) => s.toLowerCase().includes(q)));
  const cap = 400;
  return { document: path, count: rows.length, components: rows.slice(0, cap), truncated: rows.length > cap ? `showing ${cap} of ${rows.length}; narrow with filter` : undefined };
}

export async function getComponent(input: { ref: string; doc?: string; price?: boolean; qty?: number; boards?: number }): Promise<unknown> {
  const { doc, path } = await resolveDoc(input.doc); const k = K();
  const hits = findByRef(doc, String(input.ref || ""));
  if (!hits.length) throw new ToolError(`No component with reference ${input.ref} in ${path}.`);
  const out = componentOf(doc, path, hits, k);
  if (!input.price) return out;
  // price: the part's live price and stock for the quantity to build, the chip the editors draw (parts/price-chip.ts)
  let qty = Math.floor(Number(input.qty) || 0);
  if (qty <= 0) {
    let per = 1; try { const l = bomCollect(k, doc, doc.type === "sch").find((x) => x.refs.includes(hits[0].ref)); if (l) per = l.refs.length; } catch { per = 1; }
    qty = per * Math.max(1, Math.floor(Number(input.boards) || 1));
  }
  const price = await quotePriceChip(fieldsOf(hits[0].node), qty);
  return Object.assign(out as object, { price });
}

function componentOf(doc: any, path: string, hits: any[], k: any): unknown {
  if (doc.type === "sch") {
    const s = SCH(); const nets = schNets(doc); const netOf = new Map<string, string>();
    for (const n of nets) for (const p of n.pins) netOf.set(`${p.ref}\u0000${p.number}`, n.name);
    const units = hits.map((it) => {
      const m = k.kid(it.node, "mirror");
      return { id: it.id, unit: it.unit || 1, x: r3(it.x), y: r3(it.y), rotation: it.rot || 0, mirror: m ? k.str(m[1]) : undefined,
        pins: s._.symbolPins(doc, it).map((p: any) => ({ number: p.number, name: p.name === "~" ? "" : p.name, type: p.type, x: r3(p.x), y: r3(p.y), hidden: p.hidden || undefined,
          net: netOf.get(`${it.ref}\u0000${p.number}`) || (p.hidden && p.type === "power_in" ? p.name : "(unconnected)") })) };
    });
    const it = hits[0];
    return { document: path, ref: it.ref, lib_id: it.lib, fields: fieldsOf(it.node), in_bom: flag(it.node, "in_bom"), on_board: flag(it.node, "on_board"), dnp: flag(it.node, "dnp", false), units };
  }
  const it = hits[0]; const P = PCB(); const NT = P.netTable(doc);
  return { document: path, ref: it.ref, id: it.id, footprint: it.lib, side: it.layer === "B.Cu" ? "back" : "front", x: r3(it.x), y: r3(it.y), rotation: it.rot || 0, fields: fieldsOf(it.node),
    pads: P.padsOf(it).map((p: any) => ({ number: p.number, type: p.type, shape: p.shape, x: r3(p.x), y: r3(p.y), size: [r3(p.w), r3(p.h)], layers: p.layers, net: NT.key(p.net) || "(no net)" })) };
}
function flag(node: any, name: string, dflt = true): boolean { const k = K(); const n = k.kid(node, name); return n ? k.str(n[1]) !== "no" : dflt; }

export async function listNets(input: { doc?: string; filter?: string; limit?: number; engine?: string }): Promise<unknown> {
  const { doc, path } = await resolveDoc(input.doc); const q = (input.filter || "").toLowerCase(); const cap = Math.max(1, Math.floor(Number(input.limit) || 300));
  if (doc.type === "sch") {
    const rows = schNets(doc).map((n) => ({ name: n.name, pins: n.pins.map((p) => `${p.ref}.${p.number}${p.name ? `(${p.name})` : ""}`), also_labelled: n.labels.filter((l) => l !== n.name).length ? n.labels.filter((l) => l !== n.name) : undefined }))
      .filter((n) => !q || n.name.toLowerCase().includes(q) || n.pins.some((p) => p.toLowerCase().includes(q)));
    return { document: path, count: rows.length, nets: rows.slice(0, cap), truncated: rows.length > cap ? `showing ${cap} of ${rows.length}; narrow with filter` : undefined };
  }
  const P = PCB(); const nl = P.netlist(doc); const rows: any[] = [];
  for (const n of nl.nets.values()) {
    const pads = n.pads.map((c: any) => `${c.item.ref || "?"}.${c.pad.number}`).sort((a: string, b: string) => a.localeCompare(b, undefined, { numeric: true }));
    let len = 0; for (const t of n.tracks) len += t.length || 0;
    rows.push({ name: n.name, pads, tracks: n.tracks.length, vias: n.vias.length, zones: n.zones.length || undefined, routed_length_mm: r3(len), unrouted_connections: n.unconnected || 0, shorted: n.shorts.length ? true : undefined });
  }
  // engine "kicad": the unrouted connections as KiCad's own ratsnest counts them (the wasm engine: in this process
  // for the MCP, in the page when it is switched on), each with the two points it joins
  let kicad: { unconnected: number; note?: string } | undefined;
  if (input.engine === "kicad") {
    const ed = ED(); let rn: any = null;
    try { rn = ed && typeof ed.engineRatsnest === "function" ? await ed.engineRatsnest() : ed && ed.engine && typeof ed.engine.usable === "function" && ed.engine.usable() ? await ed.engine.ratsnest() : null; } catch { rn = null; }
    if (rn && Array.isArray(rn.edges)) {
      const by = new Map<string, number[][]>();
      for (let i = 0; i + 5 < rn.edges.length; i += 6) { const name = String((rn.names || {})[rn.edges[i]] || ""); if (!by.has(name)) by.set(name, []); by.get(name)!.push([r3(rn.edges[i + 1] / 1e6), r3(rn.edges[i + 2] / 1e6), r3(rn.edges[i + 3] / 1e6), r3(rn.edges[i + 4] / 1e6)]); }
      for (const n of rows) { const e = by.get(n.name) || []; n.unrouted_connections = e.length; if (e.length) n.ratsnest = e.slice(0, 20); }
      kicad = { unconnected: Number(rn.unconnected) || 0 };
    } else kicad = { unconnected: -1, note: "KiCad's engine is not available here; the counts are the default engine's." };
  }
  const out = rows.filter((n) => !q || n.name.toLowerCase().includes(q) || n.pads.some((p: string) => p.toLowerCase().includes(q))).sort((a, b) => a.name.localeCompare(b.name));
  return { document: path, count: out.length, engine: kicad && kicad.unconnected >= 0 ? "kicad" : undefined, unrouted_connections: kicad && kicad.unconnected >= 0 ? kicad.unconnected : undefined, engine_note: kicad && kicad.note, nets: out.slice(0, cap), truncated: out.length > cap ? `showing ${cap} of ${out.length}; narrow with filter` : undefined };
}

/**
 * Where everything is, in one compact answer, for code that computes wires and positions itself (the Python
 * harness): each part with its pins or pads as rows, and on a sheet the wire segments, labels and junctions.
 * Rows are arrays to keep the answer small: pins [number, name, type, x, y, side, net], pads [number, x, y, net].
 */
export async function geometry(input: { doc?: string; silk?: boolean }): Promise<unknown> {
  const { doc, path } = await resolveDoc(input.doc); const k = K();
  if (doc.type === "sch") {
    const s = SCH(); if (!s) throw new ToolError("The schematic tools are not loaded.");
    const netOf = new Map<string, string>(); for (const n of schNets(doc)) for (const p of n.pins) netOf.set(`${p.ref}\u0000${p.number}`, n.name);
    const parts: any[] = [], wires: number[][] = [], labels: any[] = [], junctions: number[][] = [], noConnects: number[][] = [];
    for (const it of doc.items.values() as Iterable<any>) {
      if (it.kind === "symbol") {
        const power = isPower(doc, it);
        parts.push({ ref: it.ref || "", id: it.id, lib_id: it.lib || "", value: it.value || "", unit: it.unit || 1, x: r3(it.x), y: r3(it.y), rotation: it.rot || 0, power: power || undefined, box: it.bbox ? it.bbox.map(r3) : undefined,
          pins: s._.symbolPins(doc, it).map((p: any) => [p.number, p.name === "~" ? "" : p.name, p.type, r3(p.x), r3(p.y), p.side, power ? it.value || "" : netOf.get(`${it.ref}\u0000${p.number}`) || "", p.hidden ? 1 : 0]) });
      } else if (it.kind === "wire" || it.kind === "bus") { const pts = k.ptsOf(it.node); for (let i = 1; i < pts.length; i++) wires.push([r3(pts[i - 1][0]), r3(pts[i - 1][1]), r3(pts[i][0]), r3(pts[i][1])]); }
      else if (it.kind === "label" || it.kind === "global_label" || it.kind === "hierarchical_label") { const [x, y] = k.atOf(it.node); labels.push([k.str(it.node[1]), r3(x), r3(y), it.kind]); }
      else if (it.kind === "junction") { const [x, y] = k.atOf(it.node); junctions.push([r3(x), r3(y)]); }
      else if (it.kind === "no_connect") { const [x, y] = k.atOf(it.node); noConnects.push([r3(x), r3(y)]); }
    }
    return { document: path, type: "schematic", page: (doc.page || []).map(r3), parts, wires, labels, junctions, no_connects: noConnects };
  }
  const P = PCB(); if (!P) throw new ToolError("The board tools are not loaded."); const NT = P.netTable(doc);
  const parts: any[] = []; let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  let routed: Set<string> | null = null; const routedOf = (it: any): string[] | undefined => {
    if (!P.pinSwap || !(P.pinSwap.swapGroupsOf(it).length || P.swapNets.footprintUnits(it).length > 1)) return undefined;
    routed = routed || P.pinSwap.routedPads(doc);
    const nums = P.padsOf(it).filter((p: any) => routed!.has(it.id + "#" + p.index)).map((p: any) => p.number); return nums.length ? nums : undefined;
  };
  for (const it of doc.items.values() as Iterable<any>) {
    if (it.edge && it.bbox) {      // the outline is the middle of the stroke: a line's or an arc's box includes its width
      const sw = it.kind === "gr_line" || it.kind === "gr_arc" ? k.kid(k.kid(it.node, "stroke") || [], "width") : null; const h = sw ? k.num(sw[1]) / 2 : 0;
      x0 = Math.min(x0, it.bbox[0] + h); y0 = Math.min(y0, it.bbox[1] + h); x1 = Math.max(x1, it.bbox[2] - h); y1 = Math.max(y1, it.bbox[3] - h);
    }
    if (it.kind !== "footprint") continue;
    // the courtyard's box, as placed: what has to stay clear of the next part
    let cb: number[] | undefined; try { const cy = P.courtyards({ node: it.node }); let a = Infinity, b = Infinity, c = -Infinity, d = -Infinity; for (const k of Object.keys(cy)) for (const loop of cy[k]) for (const q of loop) { a = Math.min(a, q[0]); b = Math.min(b, q[1]); c = Math.max(c, q[0]); d = Math.max(d, q[1]); } if (a <= c) cb = [r3(a), r3(b), r3(c), r3(d)]; } catch { /* no courtyard maths */ }
    parts.push({ ref: it.ref || "", id: it.id, value: it.value || "", footprint: it.lib || "", x: r3(it.x), y: r3(it.y), rotation: it.rot || 0, side: it.layer === "B.Cu" ? "back" : "front", box: it.bbox ? it.bbox.map(r3) : undefined, courtyard: cb,
      pads: P.padsOf(it).map((p: any) => [p.number, r3(p.x), r3(p.y), NT.key(p.net) || "", r3(p.w || 0), r3(p.h || 0), r3(p.rot || 0)]),
      // the interchangeable pins (the Swap Groups field) and the gates (the footprint's units), for board.optimize_swaps()
      ...(() => { const g = P.pinSwap ? P.pinSwap.swapGroupsOf(it) : [], u = P.swapNets ? P.swapNets.footprintUnits(it) : []; return { swap_groups: g.length ? g : undefined, units: u.length > 1 ? u : undefined, routed_pads: routedOf(it) }; })() });
  }
  return { document: path, type: "board", outline: isFinite(x0) ? [r3(x0), r3(y0), r3(x1), r3(y1)] : null, copper_layers: doc.copper.slice(), parts, silk: input.silk ? silkBoxes(doc) : undefined };
}

/** The ERC as the editor's Run ERC runs it: the project's Pin Conflicts Map and rule severities (Schematic Setup > Electrical Rules). */
/**
 * ERC_TESTER::RunTests for one sheet.  The tests over the whole SCH_SHEET_LIST (TestMissingUnits,
 * TestMultiunitFootprints, CheckAnnotation's unit values, the label name tests) run over every sheet of the
 * hierarchy, and this sheet's share of them is kept: another unit of a symbol placed on another sheet is not missing.
 */
export async function projectErc(doc: any, path: string, extra?: Record<string, unknown>): Promise<any[]> {
  const s = SCH(); if (!s || !s.ercCheck) throw new ToolError("The ERC is not available.");
  let pro: any = {}; try { pro = (ED().proSettings ? JSON.parse(ED().proSettings) : null) || {}; } catch { pro = {}; }
  const erc = pro.erc || {}, ns = pro.net_settings || {}, cg = pro.schematic && pro.schematic.connection_grid_size;
  const classes = Array.isArray(ns.classes) ? ns.classes.map((c: any) => String((c && c.name) || "")).filter(Boolean) : null;
  const cross = !!s.ercHierarchy;
  const eo = Object.assign({ pinMap: Array.isArray(erc.pin_map) ? erc.pin_map : undefined, netclasses: classes, connectionGrid: typeof cg === "number" && cg > 0 ? cg * 0.0254 : 1.27 }, extra || {});
  const marks = s.ercCheck(doc, Object.assign({}, eo, cross ? { crossSheet: false } : {}));
  if (cross) {
    const sheets = await hierarchyDocs(doc, path);
    const i = sheets.findIndex((x) => x.doc === doc);
    try { const per = s.ercHierarchy(sheets.map((x) => ({ doc: x.doc, key: x.path })), eo); if (i >= 0 && per[i]) marks.push(...per[i]); } catch { /* the sheet's own tests stand */ }
  }
  return applySeverities(marks, erc.rule_severities && typeof erc.rule_severities === "object" ? erc.rule_severities : null);
}
/** The schematic documents of the hierarchy `doc` belongs to (BuildSheetList): from the sheets no other sheet names, down
 *  through their sheet symbols.  Each document is listed once. */
async function hierarchyDocs(doc: any, path: string): Promise<{ doc: any; path: string }[]> {
  const entries = projectDocs().filter((d) => d.docType === "kicad_sch");
  const loaded = new Map<string, any>();
  for (const e of entries) {
    if (e.path === path) { loaded.set(e.path, doc); continue; }
    try { loaded.set(e.path, (await resolveDoc(e.path)).doc); } catch { /* unreadable: left out */ }
  }
  if (!loaded.has(path)) loaded.set(path, doc);
  const dirOf = (p: string): string => p.split("/").slice(0, -1).join("/");
  const children = (p: string): string[] => {
    const d = loaded.get(p), out: string[] = []; if (!d) return out;
    for (const it of d.items.values()) {
      if (it.kind !== "sheet" || !it.file) continue;
      const rel = dirOf(p) ? `${dirOf(p)}/${it.file}` : String(it.file), base = String(it.file).split("/").pop();
      const hit = loaded.has(rel) ? rel : Array.from(loaded.keys()).find((k) => k.split("/").pop() === base);
      if (hit) out.push(hit);
    }
    return out;
  };
  const named = new Set<string>(); for (const p of loaded.keys()) for (const c of children(p)) if (c !== p) named.add(c);
  const roots = Array.from(loaded.keys()).filter((p) => !named.has(p));
  // the hierarchy that holds this sheet
  for (const r of roots) {
    const seen = new Set<string>(), walk = (p: string): void => { if (seen.has(p)) return; seen.add(p); for (const c of children(p)) walk(c); };
    walk(r);
    if (seen.has(path)) return Array.from(seen).map((p) => ({ doc: loaded.get(p), path: p }));
  }
  return [{ doc, path }];
}

/** What the project's custom rules file (.kicad_dru) holds, as a check reports it: the Constraint Manager, the
 *  clearance matrix and the fab rules all live in it. */
export function customRulesSummary(text: string | null | undefined): Record<string, unknown> | undefined {
  if (!text || !text.trim()) return undefined;
  const P = PCB(); const out: Record<string, unknown> = {};
  try { const r = P && P.parseDru ? P.parseDru(text) : null; out.rules = r && r.rules ? r.rules.length : undefined; if (r && r.errors && r.errors.length) out.errors = r.errors.slice(0, 5).map((e: any) => (typeof e === "string" ? e : e.message || String(e))); }
  catch (e) { out.errors = [e instanceof Error ? e.message : String(e)]; }
  if (/# --- Junction constraint manager: begin/.test(text)) out.constraint_manager = true;
  if (/# --- Junction clearance matrix: begin/.test(text)) out.clearance_matrix = true;
  const fab = /# --- Junction fab rules: begin[^\n]*\n# (.+?): https?:/.exec(text); if (fab) out.fab_process = fab[1];
  return out;
}

/**
 * The board's DRC as Inspect > Design Rules Checker runs it: with the project's custom rules (.kicad_dru, which
 * the Constraint Manager, the clearance matrix and Fab Capabilities write) and the checks Junction adds for what
 * KiCad's rules cannot say (matched lengths, pair phase, match groups with chains).
 */
export function boardDrc(doc: any, settings?: any): any[] {
  const P = PCB(); if (!P || !P.drc) throw new ToolError("The DRC is not available.");
  const s = settings || P.designSettings(ED().proSettings || null); const rules: string | null = (ED() && ED().druText) || null;
  let markers: any[];
  try { markers = P.drc(doc, s, { rules, footprintOwn: true }); }
  catch (e) { if (!rules) throw e; markers = P.drc(doc, s, {}); }   // a rules file that will not compile is reported by customRulesSummary
  if (rules && P.customRuleMarkers) { try { markers = markers.concat(P.customRuleMarkers(doc, s, rules)); } catch { /* reported as a rules error */ } }
  return markers;
}

/** kicad-cli's own DRC of the board as the server has it (src/kicad_check.rs), in the rows runChecks answers with. */
/** KiCad's DRC on the wasm engine, when the editor at hand has one (the MCP host's, or the page's when switched on). */
async function wasmDrc(): Promise<{ rows: any[]; engine: string; build?: string; refilled: boolean } | null> {
  const ed = ED(); if (!ed) return null;
  let r: any = null, refilled = false;
  try {
    if (typeof ed.engineDrc === "function") { r = await ed.engineDrc({ refill: true }); refilled = true; }
    else if (ed.engine && typeof ed.engine.enabled === "function" && ed.engine.enabled()) r = await ed.engine.drc({});
  } catch { return null; }
  if (!r || !r.report) return null;
  const rep = r.report, rows: any[] = [];
  const add = (v: any, code?: string) => { if (v.excluded) return; /* an exclusion the designer made is not a violation */ const it = (v.items || [])[0] || {}; const pos = v.pos || it.pos || {}; rows.push({ severity: v.severity || "error", code: code || v.type || "drc", message: v.description || "", x: r3(Number(pos.x) || 0), y: r3(Number(pos.y) || 0), refs: [] }); };
  for (const v of rep.violations || []) add(v);
  for (const v of rep.unconnected_items || []) add(v, "unconnected_items");
  // the engine build: the same build desktops fetch as their engine bundle (common/engine_host)
  const build = r.version && typeof r.version.build === "string" ? r.version.build : undefined;
  return { rows, engine: `KiCad engine (wasm) ${String(rep.kicad_version || "")}`.trim(), build, refilled };
}

async function kicadDrc(docId: string): Promise<{ rows: any[]; cli: string } | { error: string }> {
  let r: any;
  try { r = await W.fetch(`/api/docs/${docId}/drc`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ parity: true, refill: true, units: "mm" }) }); }
  catch { return { error: "The server could not be reached." }; }
  if (r.status === 501) return { error: "This server has no kicad-cli, so KiCad's own DRC cannot run here; the result below is Junction's DRC." };
  if (!r.ok) { let m = ""; try { m = (await r.json()).message || ""; } catch { /* no body */ } return { error: `KiCad's DRC failed (${r.status})${m ? ": " + m : ""}.` }; }
  const j = await r.json(); const rep = j.report || {}; const rows: any[] = [];
  const add = (v: any, code?: string) => { if (v.excluded) return; /* an exclusion the designer made is not a violation */ const it = (v.items || [])[0] || {}; const pos = it.pos || {}; rows.push({ severity: v.severity || "error", code: code || v.type || "drc", message: v.description || "", x: r3(Number(pos.x) || 0), y: r3(Number(pos.y) || 0), refs: (v.items || []).map((i: any) => /\b([A-Z]+\d+)\b/.exec(String(i.description || ""))?.[1]).filter(Boolean) }); };
  for (const v of rep.violations || []) add(v);
  for (const v of rep.unconnected_items || []) add(v, "unconnected_items");
  for (const v of rep.schematic_parity || []) add(v, v.type || "schematic_parity");
  return { rows, cli: String(j.cli || rep.kicad_version || "kicad-cli") };
}

/**
 * DRC exclusions to add (exclude: violations by code and position, with a comment) and take back (unexclude, the same
 * way) as the project's new drc_exclusions list (DRC dialog, Exclude this violation / Remove exclusion).
 */
export function exclusionEdit(doc: any, entries: unknown[], exclude: any[] = [], unexclude: any[] = []): { entries: unknown[]; added: string[]; removed: string[] } {
  const P = PCB(); const markers = boardDrc(doc); P.applyExclusions(doc, markers, entries);
  const pick = (q: any, excludedNow: boolean) => {
    if (!q || typeof q !== "object" || typeof q.code !== "string") throw new ToolError("each exclusion is {code, x, y, comment?}: a violation as run_checks lists it");
    const at = (m: any) => Math.hypot(m.x - Number(q.x), m.y - Number(q.y));
    const hits = markers.filter((m: any) => m.code === q.code && !!m.excluded === excludedNow && (q.x === undefined || at(m) < 0.05));
    if (!hits.length) throw new ToolError(`no ${excludedNow ? "excluded " : ""}${q.code} violation at (${q.x}, ${q.y}); run_checks${excludedNow ? " with show_excluded" : ""} lists them`);
    return q.x === undefined ? hits : [hits.sort((a: any, b: any) => at(a) - at(b))[0]];
  };
  let list = entries.slice(); const added: string[] = [], removed: string[] = [];
  for (const q of unexclude) for (const m of pick(q, true)) { const key = P.exclusionKey(P.exclusionOf(doc, m)); list = P.withoutExclusions(list, new Set([key])); removed.push(`${m.code} at (${r3(m.x)}, ${r3(m.y)})`); }
  for (const q of exclude) for (const m of pick(q, false)) { list = P.withExclusion(list, P.exclusionOf(doc, m, typeof q.comment === "string" ? q.comment : "")); added.push(`${m.code} at (${r3(m.x)}, ${r3(m.y)})`); }
  return { entries: list, added, removed };
}

/**
 * Footprint Checker (the footprint editor's Inspect > Footprint Checker) on the board's footprints (true, or the
 * references given) or on library footprints (lib ids such as "Resistor_SMD:R_0402_1005Metric").
 */
async function footprintChecks(doc: any, which: true | string[]): Promise<unknown> {
  const P = PCB(); const k = K(); if (!P || !P.fpCheck) throw new ToolError("The footprint checker is not loaded.");
  const out: unknown[] = []; let errors = 0, warnings = 0, clean = 0;
  const check = (name: string, fd: any) => {
    const ms: any[] = P.fpCheck.checkFootprint(fd); if (!ms.length) { clean++; return; }
    for (const m of ms) { if (m.severity === "error") errors++; else warnings++; }
    out.push({ footprint: name, problems: ms.slice(0, 20).map((m) => ({ severity: m.severity, code: m.code, message: m.detail ? `${m.title}: ${m.detail}` : m.title, x: r3(m.at[0]), y: r3(m.at[1]) })) });
  };
  const local = (node: any) => k.parseDoc(k.serialize(k.cloneNode(node).filter((c: any) => !(Array.isArray(c) && ["at", "path", "sheetname", "sheetfile"].includes(c[0])))), "kicad_mod");
  const wanted = which === true ? null : which;
  for (const id of wanted ? wanted.filter((w) => w.includes(":")) : []) {
    let text: string; try { text = await kicadFootprint(id); } catch (e) { out.push({ footprint: id, error: e instanceof Error ? e.message : String(e) }); continue; }
    check(id, k.parseDoc(text, "kicad_mod"));
  }
  const refs = wanted ? new Set(wanted.filter((w) => !w.includes(":"))) : null;
  if (!refs || refs.size) for (const it of doc.items.values() as Iterable<any>) {
    if (it.kind !== "footprint" || (refs && !refs.has(it.ref))) continue;
    if (doc.type === "sch") break;
    check(`${it.ref || "?"} (${k.str(it.node[1])})`, local(it.node));
  }
  return { checked: clean + out.length, clean, errors, warnings, footprints: out.slice(0, 80), note: "Inspect > Footprint Checker of the footprint editor: courtyards, pads, pad numbers, attributes and graphics of each footprint on its own (board footprints in their own coordinates)." };
}

/** Design Rule Sets: each set of the custom rules checked on its own (pcb-tools/rule-sets.ts). */
export function ruleSetChecks(doc: any, which: string | string[]): unknown {
  const P = PCB(); if (!P || !P.ruleSets) throw new ToolError("The rule sets are not loaded in this editor.");
  const text: string = (ED() && ED().druText) || ""; const s = P.designSettings(ED().proSettings || null);
  const names = which === "*" || which === "all" ? null : (Array.isArray(which) ? which : [which]).map(String);
  const drc = (d: any, st: any, rules: string | null) => { let m = P.drc(d, st, { rules, footprintOwn: true }); if (rules && P.customRuleMarkers) m = m.concat(P.customRuleMarkers(d, st, rules)); return m; };
  let res: any[]; try { res = P.ruleSets.checkRuleSets(doc, s, text, names, drc); } catch (e) { throw new ToolError(e instanceof Error ? e.message : String(e)); }
  const refs = (ids: string[]) => Array.from(new Set((ids || []).map((id) => doc.items.get(id)).filter(Boolean).map((it: any) => it.ref).filter(Boolean)));
  return { check: "DRC by rule set", sets: res.map((r) => ({ set: r.set, kind: r.kind, enabled: r.enabled, rules: r.rules, errors: r.errors, warnings: r.warnings, error: r.error,
    violations: r.markers.slice(0, 100).map((m: any) => ({ severity: m.severity, code: m.code, message: m.text, x: r3(m.x), y: r3(m.y), refs: refs(m.ids) })) })),
    note: "Each set's rules checked alone (a switched-off set too). Board Setup's own constraints and unrouted nets are the same in every set and are left out: run_checks without rule_set reports them." };
}

/** 3D body clearance (Altium's Component Clearance in 3D), and with the board folded at its bends when it is rigid-flex. */
export function bodyChecks(doc: any, clearance = 0.25, fold = true): { flat: BodyClash[]; folded: BodyClash[] | null; warnings: string[]; parts: number; estimated: string[] } {
  const parts = bodyParts(doc, boardThickness(doc)); let folded: BodyClash[] | null = null; const warnings: string[] = [];
  if (fold) {
    let model: any = null; try { model = PCB().rigidFlex ? PCB().rigidFlex.rigidFlexModel(doc, ED().proSettings || null) : null; } catch { model = null; }
    if (model && model.bends.length) { const fm = foldModel(doc, model.bends, boardThickness(doc)); warnings.push(...fm.warnings); folded = foldedClashes(fm, parts, clearance); }
  }
  return { flat: bodyClearance(parts, clearance), folded, warnings, parts: parts.length, estimated: parts.filter((p) => p.source === "estimate").map((p) => p.ref) };
}
/** The rigid-flex board folded at its bends, as a picture (render_view view: "folded"). */
export function foldedPicture(doc: any, o: { yaw?: number; pitch?: number; width?: number; clearance?: number } = {}): { svg: string; bends: number; clashes: BodyClash[]; warnings: string[] } {
  let model: any = null; try { model = PCB().rigidFlex ? PCB().rigidFlex.rigidFlexModel(doc, ED().proSettings || null) : null; } catch { model = null; }
  if (!model || !model.bends.length) throw new ToolError("The board has no bend areas to fold at (Place > Rigid-Flex > Draw Bend Area, or the add_flex_area edit with kind bend).");
  const parts = bodyParts(doc, boardThickness(doc)); const fm = foldModel(doc, model.bends, boardThickness(doc)); const clashes = foldedClashes(fm, parts, o.clearance ?? 0.25);
  return { svg: foldedSvg(fm, parts, { yaw: o.yaw, pitch: o.pitch, width: o.width, clashes, colors: { bg: "#ffffff" } }), bends: model.bends.length, clashes, warnings: fm.warnings };
}

export async function runChecks(input: { doc?: string; engine?: string; dfa?: boolean; footprints?: true | string[]; show_excluded?: boolean; body_clearance?: boolean | number; rule_set?: string | string[]; off_grid?: boolean | number | { grid?: number | number[]; tolerance?: number; graphics?: boolean; footprints?: boolean; vias?: boolean; tracks?: boolean } }): Promise<unknown> {
  const { doc, path, docId } = await resolveDoc(input.doc);
  if (input.rule_set !== undefined && input.rule_set !== null) { if (doc.type === "sch") throw new ToolError("Rule sets are the board's custom rules; open the board."); return Object.assign({ document: path }, ruleSetChecks(doc, input.rule_set)); }
  if (input.off_grid !== undefined && input.off_grid !== false) {   // Inspect > Off-Grid Items (pcb-tools/off-grid.ts)
    if (doc.type === "sch") throw new ToolError("The off-grid check is for the board; schematic items are always on the 1.27 mm grid (apply_changes align_to_grid moves stray ones).");
    const o: any = typeof input.off_grid === "object" ? input.off_grid : {}; const g = typeof input.off_grid === "number" ? input.off_grid : o.grid;
    const grid = Array.isArray(g) ? [Number(g[0]), Number(g[1] ?? g[0])] : typeof g === "number" ? [g, g] : null;
    if (!grid || !(grid[0] > 0) || !(grid[1] > 0)) throw new ToolError("off_grid needs the grid in mm: off_grid: 0.5, or {grid: 0.5 | [x, y], tolerance?, graphics?, footprints?, vias?, tracks?}");
    const rep = PCB().offGrid.offGridReport(doc, { grid, tolerance: o.tolerance, graphics: o.graphics === true, footprints: o.footprints, vias: o.vias, tracks: o.tracks });
    return { document: path, check: "Off-Grid Items", grid: rep.grid, origin: rep.origin, checked: rep.checked, off_grid: rep.rows.length,
      items: rep.rows.slice(0, 200).map((r: any) => ({ kind: r.kind, ref: r.kind === "footprint" ? r.name : undefined, id: r.id, layer: r.layer, x: r.x, y: r.y, off: [r3(-r.dx), r3(-r.dy)] })), truncated: rep.rows.length > 200 ? `showing 200 of ${rep.rows.length}` : undefined,
      note: "Track ends on a pad or via are not listed. apply_changes {op: \"align_to_grid\", grid, off_grid: true} fixes all of them, or give refs / ids." };
  }
  if (input.footprints !== undefined && input.footprints !== false as unknown) {
    if (doc.type === "sch" && !(Array.isArray(input.footprints) && input.footprints.some((f) => f.includes(":")))) throw new ToolError("The footprint checker looks at the board's footprints, or library footprints by lib id: open the board, or give lib ids.");
    return Object.assign({ document: path, check: "Footprint Checker" }, await footprintChecks(doc, Array.isArray(input.footprints) ? input.footprints.map(String) : true));
  }
  if (doc.type !== "sch" && input.engine === "kicad") {
    // KiCad's engine itself, on the board as it is right now, where there is one: in this process for the MCP
    // (engine/node.ts), in the page when the editor has it switched on (engine/bridge.ts)
    const w = await wasmDrc();
    if (w) {
      const errors = w.rows.filter((m) => m.severity === "error").length; const byKind: Record<string, number> = {};
      for (const m of w.rows) byKind[m.code] = (byKind[m.code] || 0) + 1;
      return { document: path, check: "DRC", engine: w.engine, engine_build: w.build, errors, warnings: w.rows.length - errors, by_kind: byKind, violations: w.rows.slice(0, 200), truncated: w.rows.length > 200 ? `showing 200 of ${w.rows.length}` : undefined,
        custom_rules: customRulesSummary(ED() && ED().druText),
        note: `KiCad's own DRC engine (the desktop's C++, compiled to WebAssembly) on the live board${w.refilled ? ", zones refilled for the check" : ""}, with the project's rules and its .kicad_dru: what Junction desktop reports. Schematic parity and Junction-only checks (match groups with chains, track_right_angle) are in the default engine's run.` };
    }
    const k = await kicadDrc(docId);
    if ("rows" in k) {
      const errors = k.rows.filter((m) => m.severity === "error").length; const byKind: Record<string, number> = {};
      for (const m of k.rows) byKind[m.code] = (byKind[m.code] || 0) + 1;
      return { document: path, check: "DRC", engine: k.cli, errors, warnings: k.rows.length - errors, by_kind: byKind, violations: k.rows.slice(0, 200), truncated: k.rows.length > 200 ? `showing 200 of ${k.rows.length}` : undefined,
        custom_rules: customRulesSummary(ED() && ED().druText),
        note: "KiCad's own DRC (kicad-cli pcb drc, zones refilled, schematic parity on) of the project as stored on the server, with its .kicad_dru: exactly what Junction desktop reports. Junction-only checks (match groups with chains, track_right_angle) are in the default engine's run." };
    }
    const r: any = await runChecks({ doc: input.doc, dfa: input.dfa }); r.engine_note = k.error; return r;
  }
  let markers: any[];
  if (doc.type === "sch") markers = await projectErc(doc, path);
  else markers = boardDrc(doc);
  // Board Setup's DRC exclusions (the project's drc_exclusions): an excluded violation is left out of the counts
  let excluded: any[] = [];
  if (doc.type !== "sch") { try { const P = PCB(); P.applyExclusions(doc, markers, P.projectExclusions(ED().proSettings || null)); excluded = markers.filter((m) => m.excluded); markers = markers.filter((m) => !m.excluded); } catch { /* no exclusions */ } }
  const refs = (ids: string[]) => Array.from(new Set((ids || []).map((id) => doc.items.get(id)).filter(Boolean).map((it: any) => it.ref).filter(Boolean)));
  const rows: { severity: string; code: string; message: string; x: number; y: number; refs: string[] }[] = markers.map((m) => ({ severity: m.severity, code: m.code, message: m.code === "unconnected_items" && m.net ? `${m.text} (net '${m.net}')` : m.text, x: r3(m.x), y: r3(m.y), refs: refs(m.ids) as string[] }));
  if (doc.type !== "sch" && !input.dfa) {   // printed electronics: the crossover check belongs to the board's own checks once the project turns it on
    try { const P = PCB(); const ps = P.printedSettings ? P.printedSettings(ED().proSettings || null) : null;
      if (ps && ps.enabled) for (const c of P.printed.crossovers(doc, ps)) if (!c.covered) rows.push({ severity: "error", code: "dfa_crossover_dielectric", message: `${c.nets[0] || "(no net)"} on ${c.layers[0]} crosses ${c.nets[1] || "(no net)"} on ${c.layers[1]} with no dielectric on ${ps.layer} under it: add a patch (apply_changes op dielectric_patches)`, x: r3(c.x), y: r3(c.y), refs: [] });
    } catch { /* not available */ }
  }
  if (doc.type !== "sch" && input.dfa) {   // Fab Capabilities' design-for-assembly checks
    try { const P = PCB(); const ps = P.printedSettings ? P.printedSettings(ED().proSettings || null) : null; for (const f of P.dfaFindings(doc, ps && ps.enabled ? { printed: ps } : {})) rows.push({ severity: f.severity === "info" ? "warning" : f.severity, code: `dfa_${f.code}`, message: f.message, x: r3(f.x), y: r3(f.y), refs: f.ref ? [f.ref] : (refs(f.ids) as string[]) }); } catch { /* not available */ }
  }
  if (doc.type !== "sch" && input.body_clearance !== undefined && input.body_clearance !== false) {   // 3D body clearance, flat and folded
    const cl = typeof input.body_clearance === "number" && input.body_clearance >= 0 ? input.body_clearance : 0.25;
    const bc = bodyChecks(doc, cl);
    for (const c of [...bc.flat, ...(bc.folded || [])]) rows.push({ severity: c.kind === "collision" ? "error" : "warning", code: c.side === "folded" ? "body_clearance_folded" : "body_clearance", message: c.text, x: c.x, y: c.y, refs: c.b === "board" ? [c.a] : [c.a, c.b] });
  }
  if (doc.type !== "sch") {   // Junction's own rule on top of KiCad's DRC: no square track corners except on antenna and RF nets
    try { const R = W.PcbAutoRouter; if (R && R.boardSquareCorners) for (const c of R.boardSquareCorners(doc, PCB())) rows.push({ severity: "error", code: "track_right_angle", message: `Track of net '${c.net}' has a ${c.angle}° corner on ${c.layer} (${c.angle < 90 ? "an acute hairpin" : "a square bend"}): bend at 135° (two 45° turns) instead (antenna and RF nets are exempt)`, x: r3(c.x), y: r3(c.y), refs: [] }); } catch { /* router not loaded */ }
  }
  const errors = rows.filter((m) => m.severity === "error").length; const cap = 200;
  // counts by kind over every row, so a capped list never hides a kind
  const byKind: Record<string, number> = {}, warnKind: Record<string, number> = {};
  for (const m of rows) { const d = m.severity === "error" ? byKind : warnKind; d[m.code] = (d[m.code] || 0) + 1; }
  rows.sort((a, b) => (a.severity === "error" ? 0 : 1) - (b.severity === "error" ? 0 : 1));
  return { document: path, check: doc.type === "sch" ? "ERC" : "DRC", errors, warnings: rows.length - errors, by_kind: byKind, warnings_by_kind: warnKind, violations: rows.slice(0, cap), truncated: rows.length > cap ? `showing ${cap} of ${rows.length}` : undefined,
    note: doc.type === "sch" ? "This ERC covers the one sheet; nets that leave it through hierarchical or global labels are treated as driven elsewhere. The tests across sheets (symbol units, footprints and values of a multi-unit symbol, label names) look at every sheet of the hierarchy." : "This DRC is the editor's: the board's rules and net classes plus the project's custom rules (.kicad_dru: Constraint Manager, clearance matrix, fab rules; custom_rules says what it holds), plus Junction's own track_right_angle (no square corners outside antenna and RF nets). engine: \"kicad\" runs KiCad's own kicad-cli DRC instead; dfa: true adds the design-for-assembly checks." ,
    custom_rules: doc.type === "sch" ? undefined : customRulesSummary(ED() && ED().druText),
    excluded: excluded.length ? (input.show_excluded ? excluded.slice(0, 100).map((m) => ({ code: m.code, message: m.text, x: r3(m.x), y: r3(m.y), comment: m.comment || undefined, refs: refs(m.ids) })) : `${excluded.length} violation${excluded.length === 1 ? " is" : "s are"} excluded in the project (show_excluded: true lists them)`) : undefined };
}

export async function boardInfo(): Promise<unknown> {
  const entry = projectDocs().find((d) => d.docType === "kicad_pcb");
  if (!entry) throw new ToolError("This project has no board.");
  const { doc, path } = await resolveDoc(entry.path); const P = PCB(); if (!P) throw new ToolError("The board tools are not loaded.");
  const st = P.boardStatistics(doc); const s = P.designSettings(ED().proSettings || null); const nl = P.netlist(doc);
  const widths = new Map<number, number>(), vias = new Map<string, number>(); const k = K();
  for (const it of doc.items.values()) {
    if (it.kind === "segment" || it.kind === "arc") { const w = k.kid(it.node, "width"); if (w) { const v = r3(k.num(w[1])); widths.set(v, (widths.get(v) || 0) + 1); } }
    if (it.kind === "via") { const sz = k.kid(it.node, "size"), dr = k.kid(it.node, "drill"); const key = `${sz ? r3(k.num(sz[1])) : "?"}/${dr ? r3(k.num(dr[1])) : "?"}`; vias.set(key, (vias.get(key) || 0) + 1); }
  }
  let unrouted = 0; for (const n of nl.nets.values()) unrouted += n.unconnected || 0;
  let layout: unknown; try { const R = W.PcbAutoRouter; if (R && R.evaluate) { const ev = R.evaluate(K(), P, doc, s, {}); const GND = /^\/?(.*\/)?([ADP]?GND\w*|VSS\w*)$/i; let gv = 0; for (const [name, n] of nl.nets as Map<string, any>) if (GND.test(String((n.netObj && n.netObj.name) || name)) && n.vias) gv += n.vias.length;
      layout = { ratsnest_mm: r3(ev.ratsnest), unrouted: ev.unrouted, vias: ev.vias, ground_vias: gv, other_vias: Math.max(0, (ev.vias || 0) - gv), track_length_mm: r3(ev.trackLength), routed_nets: ev.routedNets, worst_detours: (ev.worstDetours || []).slice(0, 10) }; } } catch { /* engine not loaded */ }
  let outlined = false; for (const it of doc.items.values()) if (it.edge) { outlined = true; break; }
  return { document: path, size_mm: outlined ? { width: st.width, height: st.height, area_mm2: st.area } : null, outline: outlined ? undefined : "No board outline is drawn on Edge.Cuts yet, so the board has no size.", copper_layers: doc.copper.slice(), statistics: st, layout,
    track_widths_in_use_mm: Object.fromEntries(Array.from(widths.entries()).sort((a, b) => a[0] - b[0]).map(([w, n]) => [String(w), n])),
    via_sizes_in_use_mm: Object.fromEntries(vias), nets: nl.nets.size, unrouted_connections: unrouted,
    models_3d: await boardModels(doc),
    design_rules: { clearance: s.clearance, edge_clearance: s.edgeClearance, min_track_width: s.minTrackWidth, min_via_diameter: s.minViaDiameter, min_via_drill: s.minThroughDrill, net_classes: s.netclasses },
    rigid_flex: rigidFlexInfo(doc, s), testpoints: testpointInfo(doc), ...embeddedInfo(doc, s) };
}

/** Cavities and embedded parts (Place > Embedded Components), with their depths from the stackup; nothing when the board has none. */
function embeddedInfo(doc: any, s: any): { cavities?: unknown; embedded_parts?: unknown; embedded_checks?: unknown } {
  const EM = PCB().embedded; if (!EM) return {};
  let m: any = null; try { m = EM.embeddedModel(doc, s && s.embedded ? s.embedded : null); } catch { m = null; }
  if (!m) return {};
  return {
    cavities: m.cavities.map((c: any) => ({ id: c.id, name: c.name, floor: c.spec.floor, ceiling: c.spec.ceiling, open: c.spec.open, opens: c.side, removed_layers: c.removed,
      room_mm: c.depth ? r3(c.depth.height) : null, routed_depth_mm: c.depth && c.depth.mill !== null ? r3(c.depth.mill) : null, depth_from_top_mm: c.depth ? [r3(c.depth.from), r3(c.depth.to)] : null,
      dielectrics: c.depth ? c.depth.dielectrics : [], area_mm2: c.area, parts: c.parts, points: c.poly.map((p: number[]) => [r3(p[0]), r3(p[1])]) })),
    embedded_parts: m.parts.map((p: any) => ({ ref: p.ref, layer: p.layer, faces: p.facing, height_mm: p.height, height_from: p.heightSource, cavity: p.cavity })),
    embedded_checks: EM.embeddedJson(m.settings),
  };
}

/** The Testpoint Manager's count with its default rules (bottom probe), when the board has any test point; undefined otherwise. */
function testpointInfo(doc: any): unknown {
  const T = PCB().testpoints; if (!T) return undefined;
  const rep = T.testpointReport(doc, {}); if (!rep.nets.some((n: any) => n.points.length)) return undefined;
  return { rules: rep.rules, covered: rep.covered, missing: rep.missing, unreachable: rep.unreachable, nets_without: rep.nets.filter((n: any) => n.status !== "covered").slice(0, 40).map((n: any) => n.net) };
}

/** A rigid-flex board's flex stackups and areas (Place > Rigid-Flex); undefined for a rigid board. */
function rigidFlexInfo(doc: any, s: any): unknown {
  const RF = PCB().rigidFlex; const rf = s && s.rigidFlex; if (!RF || !rf) return undefined;
  const areas = RF.flexAreas(doc); if (!rf.stackups.length && !areas.length) return undefined;
  const j = RF.rigidFlexJson(rf);
  return { stackups: j.stackups.map((t: any, i: number) => Object.assign({}, t, { thickness_mm: r3(RF.flexThickness(rf.stackups[i])), min_bend_radius_mm: r3(RF.minBendRadius(rf.stackups[i], rf)) })),
    transition_clearance: j.transition_clearance, areas: areas.map((a: any) => ({ id: a.id, kind: a.kind, name: a.name, points: a.poly.map((p: number[]) => [r3(p[0]), r3(p[1])]) })) };
}

/** One part of the board and how the 3D view shows it. */
export interface PartModel {
  it: any;
  /** "kicad", "vendor", "project": the footprint's own model is there; "replaced": the closest library model stands in; "none": a plain stand-in shape; "unknown": could not be checked */
  state: "kicad" | "vendor" | "project" | "replaced" | "none" | "unknown";
  /** Library/Name the footprint asks for (its model path, or its own name when it names no model) */
  wanted?: string;
  /** state "replaced": the model shown instead, and how close it is */
  replacement?: { library: string; name: string; match: string };
  reason?: string;
}

/** Every part of the board (a footprint with two pads or more that is a component) with the model the 3D view shows for it. */
export async function partModels(doc: any): Promise<PartModel[]> {
  const out: PartModel[] = [];
  for (const it of doc.items.values()) {
    if (it.kind !== "footprint") continue;
    let pads = 0; for (const c of it.node) if (Array.isArray(c) && c[0] === "pad") pads++;
    const attr = (it.node as any[]).find((c) => Array.isArray(c) && c[0] === "attr") as any[] | undefined;
    if (pads < 2 || (attr && (attr.includes("board_only") || attr.includes("dnp")))) continue;   // no component: a mounting hole, a test point, a logo
    const refs = footprintModels(it.node, false); const named = (it.node as any[]).some((c) => Array.isArray(c) && c[0] === "model");
    let state: PartModel["state"] | "" = "", unknown = false, wanted = "", why = "";
    for (const r of refs) {
      if (r.source === "vendor") { state = "vendor"; break; }
      if (r.source === "project") { state = "project"; break; }
      const [lib, name] = r.name.split("/"); const names = await modelNames(lib);
      if (!names) unknown = true; else if (names.has(name)) { state = "kicad"; break; } else { wanted = wanted || r.name; why = `KiCad's 3D library has no ${lib}.3dshapes/${name}`; }
    }
    if (state) { out.push({ it, state }); continue; }
    if (unknown && !wanted) { out.push({ it, state: "unknown" }); continue; }
    if (!refs.length) {
      if (named) { out.push({ it, state: "none", reason: "its model path names no library file, or is hidden" }); continue; }
      const g = guessedModel(it.node); why = "the footprint names no 3D model";
      if (!g) { out.push({ it, state: "none", reason: why }); continue; }
      wanted = g.name;
    }
    const [lib, name] = wanted.split("/"); const rep = await modelMatch(lib, name);
    if (rep === undefined) out.push({ it, state: "unknown", wanted });
    else if (rep) out.push({ it, state: "replaced", wanted, replacement: rep, reason: why });
    else out.push({ it, state: "none", wanted, reason: why + (named ? "" : ", and KiCad's 3D library has none under the footprint's name") });
  }
  return out;
}

/**
 * Which parts the 3D view can show as their real model: the footprint names one (KiCad's 3D library, or the vendor's
 * for a vendor part) and that library has it.  A part whose own model is not there is shown with the closest model the
 * library has (listed under replaced); the rest are drawn as a plain stand-in shape and are listed with the reason.
 */
async function boardModels(doc: any): Promise<unknown> {
  const all = await partModels(doc); const count = (s: string) => all.filter((p) => p.state === s).length;
  const byRef = (a: { ref: string }, b: { ref: string }) => a.ref.localeCompare(b.ref, undefined, { numeric: true });
  const missing = all.filter((p) => p.state === "none").map((p) => ({ ref: p.it.ref || "?", footprint: p.it.lib || "", reason: p.reason || "" })).sort(byRef);
  const replaced = all.filter((p) => p.state === "replaced").map((p) => ({ ref: p.it.ref || "?", footprint: p.it.lib || "", model: `${p.replacement!.library}/${p.replacement!.name}`, match: p.replacement!.match, reason: p.reason || "" })).sort(byRef);
  const unchecked = count("unknown"), own = count("project");
  return { parts: all.length, from_kicad_library: count("kicad"), from_vendor: count("vendor"), from_project: own || undefined, not_checked: unchecked || undefined,
    replaced: replaced.length ? replaced : undefined, without_model: missing,
    note: unchecked ? "KiCad's 3D library could not be listed from here, so those parts were not checked."
      : replaced.length ? "Replaced parts are shown with the closest model KiCad's 3D library has; the assign_models edit writes that model into the footprint so every viewer shows it. Parts without a model are drawn as a plain stand-in shape."
      : missing.length ? "Parts without a model are drawn as a plain stand-in shape in the 3D view." : undefined };
}

export function getSelection(): unknown {
  const ed = ED(); const doc = ed?.kdoc; const open = openEntry(); if (!doc || !open) throw new ToolError("No document is open in the editor yet.");
  const ids: string[] = Array.from(ed.selection || []); if (!ids.length && ed.selected) ids.push(ed.selected.id);
  if (!ids.length) return { document: open.path, selected: [], note: "Nothing is selected." };
  const k = K();
  return { document: open.path, count: ids.length, selected: ids.slice(0, 60).map((id) => {
    const it = doc.items.get(id); if (!it) return { id };
    const row: any = { id, kind: it.kind };
    if (it.ref) row.ref = it.ref; if (it.x !== undefined) { row.x = r3(it.x); row.y = r3(it.y); }
    if (it.kind === "symbol" || it.kind === "footprint") row.fields = fieldsOf(it.node); else row.sexpr = clip(k.serialize(it.node), 600);
    return row;
  }) };
}
const clip = (s: string, n: number) => (s.length > n ? s.slice(0, n) + ` … (${s.length - n} more characters)` : s);

/** Whether a via or a track of `net` would keep every rule against the copper already on the board, before it is drawn:
 * the copper clearance to other nets' tracks, vias and pads (by their real shapes, turned pads included), the hole
 * clearance between its hole and their copper and between their holes and it, and the edge clearance.  Returns the
 * nearest items with the gap, what the rules need and by how much it falls short. */
/**
 * Hand routing by the numbers (pcbnew/analysis/hand_route.cpp on the board engine): nothing here searches for a route.
 *   streets       a grid array's channels between its via rows, per layer: how many tracks fit, which are taken, which a pour needs
 *   planar_order  the nets between two parts in the order they leave each, the pin swaps that line both ends up, a layer per net
 *   lanes         an ordered bundle of parallel tracks along a centre line, checked against every rule; answers with the
 *                 clashes, or with the add_track edits that lay it (nothing is drawn here)
 *   islands       after a fill: the pads and vias a pour did not reach, with the shortest link for each
 *   tune          what a tune_flight edit would do (the nets' delays now and after), without laying it
 */
export async function handRoute(input: Record<string, any>): Promise<unknown> {
  const { doc, path } = await resolveDoc(input.doc); if (doc.type !== "pcb") throw new ToolError("hand_route works on a board.");
  const ed = ED(); const run: ((r: { kind: string; [k: string]: unknown }) => Promise<any>) | null = !ed ? null : typeof ed.engineAnalysis === "function" ? ed.engineAnalysis
    : ed.engine && typeof ed.engine.hasAnalysis === "function" && ed.engine.hasAnalysis("lanes") && typeof ed.engine.analysis === "function" ? ed.engine.analysis : null;
  if (!run) throw new ToolError("The board engine is not available here: this server was built without it, or it could not start in this editor.");
  const kinds: Record<string, string> = { streets: "bga_streets", planar_order: "planar_order", lanes: "lanes", islands: "pour_islands", tune: "tune_flight" };
  const kind = kinds[String(input.action || "")]; if (!kind) throw new ToolError("hand_route: action is streets, planar_order, lanes, islands or tune.");
  const req: Record<string, unknown> = { kind };
  for (const [k, v] of Object.entries(input)) if (!["doc", "document", "action", "project", "max"].includes(k) && v !== undefined && v !== null) req[k] = v;
  const a = await run(req as { kind: string }); if (!a) throw new ToolError("The board engine on this server does not have the hand routing tools yet (an older engine build).");
  if (typeof a.error === "string") throw new ToolError(a.error);
  if (kind === "lanes") {
    // the lanes as the edits that lay them: one add_track per net, exactly the points checked
    const lanes: any[] = Array.isArray(a.lanes) ? a.lanes : [];
    const edits = a.fits || input.force === true ? lanes.filter((l) => Array.isArray(l.points) && l.points.length > 1).map((l) => ({ op: "add_track", net: l.net, layer: a.layer, width: l.width_mm, points: l.points })) : [];
    const { items, ...rest } = a; void items;
    return { document: path, ...rest, edits, note: a.fits ? "Nothing is drawn yet: pass edits to apply_changes as they are (the harness's board.lanes does it for you)." : "Nothing fits until every clash is cleared: move the centre line, change the pitch or the order, give waypoints, or free the street. No edits are offered for a bundle that does not fit (force: true overrides)." };
  }
  if (kind === "tune_flight") { const { changes, ...rest } = a; return { document: path, ...rest, would_change: Array.isArray(changes) ? changes.length : 0, note: "A preview: lay it with a tune_flight edit (the same fields) in apply_changes, or board.tune_flight()." }; }
  if (kind === "bga_streets" && Array.isArray(a.streets)) {
    // a long list: only the layers asked for or, by default, the streets with room or use; `max` caps it
    const max = typeof input.max === "number" ? input.max : 400;
    if (a.streets.length > max) { a.streets_omitted = a.streets.length - max; a.streets = a.streets.slice(0, max); }
  }
  return { document: path, ...a };
}
export async function fitsCheck(input: { doc?: string; net: string; via?: { x: number; y: number; size?: number; drill?: number }; track?: { pts: number[][]; width?: number; layer?: string } }): Promise<unknown> {
  const { doc, path } = await resolveDoc(input.doc); const P = PCB(); if (!P || doc.type !== "pcb") throw new ToolError("fits works on a board.");
  const s = P.designSettings(ED().proSettings || null); const nc = P.netclassOf ? P.netclassOf(s, input.net) : {};
  const NT = P.netTable(doc); const want = input.net; const copper: string[] = doc.copper.length ? doc.copper : ["F.Cu", "B.Cu"];
  const own: { shape: any; layers: string[]; hole?: any }[] = [];
  if (input.via) { const size = input.via.size || nc.via_diameter || s.viaDiameter || 0.6, drill = input.via.drill || nc.via_drill || s.viaDrill || 0.3;
    own.push({ shape: { t: "circle", x: input.via.x, y: input.via.y, r: size / 2 }, layers: copper, hole: { t: "circle", x: input.via.x, y: input.via.y, r: drill / 2 } }); }
  if (input.track) { const w = input.track.width || nc.track_width || s.trackWidth || 0.2; const pts = input.track.pts.map((q) => [Number(q[0]), Number(q[1])]);
    for (let i = 1; i < pts.length; i++) own.push({ shape: { t: "seg", a: pts[i - 1], b: pts[i], r: w / 2 }, layers: [input.track.layer || "F.Cu"] }); }
  if (!own.length) throw new ToolError("Give via {x, y} or track {pts, layer}.");
  const clr = P.netClearance(s, input.net), hc = s.holeClearance || 0, rows: any[] = []; const k = K();
  const padHole = (p: any) => { const d = k.kid(p.node, "drill"); const nums: number[] = d ? d.slice(1).filter((v: any) => typeof v === "number") : []; return nums.length ? { t: "circle", x: p.x, y: p.y, r: Math.min(...nums) / 2 } : null; };
  for (const c of P.conductors(doc)) {
    if (c.kind === "zone" || c.net === want) continue;
    const need = Math.max(clr, P.netClearance(s, c.net)); const theirHole = c.kind === "via" ? { t: "circle", x: c.anchors[0][0], y: c.anchors[0][1], r: (c.drill || 0) / 2 } : c.kind === "pad" && c.pad && c.pad.type === "thru_hole" ? padHole(c.pad) : null;
    for (const o of own) {
      const layers = o.layers.filter((l) => c.layers.has(l));
      let gap = Infinity, kind = "";
      if (layers.length) { const g = P.shapeGap(o.shape, c.shape) - need; if (g < gap) { gap = g; kind = "clearance"; } }
      if (o.hole && hc) { const g = P.shapeGap(o.hole, c.shape) - hc; if (g < gap) { gap = g; kind = "hole_clearance"; } }
      if (theirHole && theirHole.r > 0 && hc) { const g = P.shapeGap(o.shape, theirHole) - hc; if (g < gap) { gap = g; kind = "hole_clearance"; } }
      if (gap > 1) continue;
      rows.push({ id: c.id, kind: c.kind, ref: c.kind === "pad" ? `${c.item.ref || "?"}.${c.pad.number || ""}` : undefined, net: (c.netObj && c.netObj.name) || NT.name?.(c.net) || c.net, layer: layers.join(" ") || "hole", rule: kind, slack_mm: r3(gap) });
    }
  }
  rows.sort((a, b) => a.slack_mm - b.slack_mm); const seen = new Set<string>(); const near = rows.filter((r) => (seen.has(r.id) ? false : (seen.add(r.id), true))).slice(0, 12);
  const bad = near.filter((r) => r.slack_mm < -0.0005);
  return { document: path, fits: !bad.length, blocked_by: bad, nearest: near.filter((r) => r.slack_mm >= -0.0005).slice(0, 5) };
}

export async function getItems(input: { doc?: string; kinds?: string[]; ids?: string[]; near?: { x: number; y: number; radius: number }; net?: string; query?: string; offset?: number; insight_at?: { x: number; y: number; layer?: string } }): Promise<unknown> {
  const { doc, path } = await resolveDoc(input.doc); const k = K();
  if (typeof input.query === "string") {
    // Query and Batch Edit's list: one compact row per match, pads as REF.PAD
    if (doc.type !== "pcb") throw new ToolError("query works on the board (a schematic sheet has no rule expressions)");
    const Q = PCB().query; if (!Q) throw new ToolError("the query tools are not loaded in this editor");
    const res = Q.queryItems(doc, PCB().designSettings(ED().proSettings || null), input.query);
    if (res.errors.length) throw new ToolError(`query: ${res.errors.join("; ")}`);
    const off = input.offset || 0; const rows = res.rows.slice(off, off + 300);
    const kinds: Record<string, number> = {}; for (const r of res.rows) kinds[r.kind] = (kinds[r.kind] || 0) + 1;
    return { document: path, query: input.query, count: res.rows.length, by_kind: kinds, items: rows, truncated: res.rows.length > off + rows.length ? `showing ${rows.length} of ${res.rows.length} from ${off}; pass offset for more` : undefined };
  }
  if (input.insight_at) {
    // View > Board Insight HUD: the copper under a point, its net, class, layer and size, and the nearest other net
    const a = input.insight_at; if (doc.type === "sch" || !PCB().hud) throw new ToolError("insight_at is for the board.");
    if (typeof a.x !== "number" || typeof a.y !== "number") throw new ToolError("insight_at is {x, y, layer?} in mm.");
    const info = PCB().hud.hudInfo(doc, PCB().designSettings(ED().proSettings || null), a.x, a.y, { layer: a.layer || null, slop: 0.1, units: "mm" });
    return { document: path, at: [a.x, a.y], insight: info ? { item: info.title, ids: info.ids, ...Object.fromEntries(info.rows.map((r: any) => [r.k.toLowerCase().replace(/ /g, "_"), r.v])), nearest_net: info.near ? { net: info.near.net, gap_mm: info.near.gap, required_mm: info.near.required, violation: info.near.gap + 1e-6 < info.near.required } : undefined } : null,
      note: info ? undefined : "No copper at that point." };
  }
  if (!input.kinds && !input.ids && !input.near && !input.net) throw new ToolError("Give at least one of kinds, ids, near, net, query or insight_at.");
  const kinds = input.kinds ? new Set(input.kinds) : null; const ids = input.ids ? new Set(input.ids) : null; const near = input.near;
  let NT: any = null; if (input.net && doc.type === "pcb") NT = PCB().netTable(doc);
  const rows: any[] = []; let total = 0, budget = 60000;
  // ours: draw order within a layer (canvas/draw-order.ts): a ranked item says so
  let ranks: Record<string, number> = {}; if (doc.type === "pcb") { try { ranks = ranksFromProject(ED().proSettings ? JSON.parse(ED().proSettings) : null); } catch { ranks = {}; } }
  for (const it of doc.items.values()) {
    if (kinds && !kinds.has(it.kind)) continue; if (ids && !ids.has(it.id)) continue;
    if (near) { const b = it.bbox; if (!b || b[2] < near.x - near.radius || b[0] > near.x + near.radius || b[3] < near.y - near.radius || b[1] > near.y + near.radius) continue; }
    if (input.net) { if (!NT) continue; const own = NT.key(PCB().netOf(it.node)); const pad = it.kind === "footprint" && k.kids(it.node, "pad").some((p: any) => NT.key(PCB().netOf(p)) === input.net); if (own !== input.net && !pad) continue; }
    total++;
    if (total <= (input.offset || 0) || rows.length >= 150 || budget <= 0) continue;
    // a footprint or symbol is mostly drawing data: its fields say more in less
    const big = it.kind === "footprint" || it.kind === "symbol" || it.kind === "zone";
    const row: any = { id: it.id, kind: it.kind }; if (it.ref) row.ref = it.ref; if (it.bbox) row.bbox = it.bbox.map(r3); if (ranks[it.id]) row.draw_order = ranks[it.id];
    if (it.kind === "footprint" || it.kind === "symbol") row.fields = fieldsOf(it.node);
    row.sexpr = clip(k.serialize(it.node), big && !ids ? 400 : 4000); budget -= row.sexpr.length;
    rows.push(row);
  }
  return { document: path, count: total, items: rows, truncated: total > rows.length + (input.offset || 0) ? `showing ${rows.length} of ${total} from ${input.offset || 0}; filter more narrowly or pass offset` : undefined };
}

export async function findDatasheets(input: { doc?: string; refs?: string[] }): Promise<unknown> {
  const { doc, path } = await resolveDoc(input.doc); const want = input.refs && input.refs.length ? new Set(input.refs.map((r) => r.toLowerCase())) : null;
  const groups = new Map<string, any>();
  for (const it of components(doc).sort(byRef)) {
    if (doc.type === "sch" && isPower(doc, it)) continue; if (!it.ref || (want && !want.has(it.ref.toLowerCase()))) continue;
    const f = fieldsOf(it.node); const ds = (f.Datasheet || "").trim(); const part: Record<string, string> = {};
    for (const [n, v] of Object.entries(f)) if (PART_FIELD.test(n) && v && v !== "~") part[n] = v;
    const key = [it.value, doc.type === "sch" ? it.lib : it.lib, ds, JSON.stringify(part)].join("\u0000");
    let g = groups.get(key);
    if (!g) { g = { refs: [], value: it.value || "", [doc.type === "sch" ? "lib_id" : "footprint"]: it.lib || "", footprint: doc.type === "sch" ? f.Footprint || "" : it.lib || "", datasheet: usableUrl(ds) ? ds : null, part_fields: Object.keys(part).length ? part : undefined }; groups.set(key, g); }
    if (!g.refs.includes(it.ref)) g.refs.push(it.ref);
  }
  const parts = Array.from(groups.values());
  const missing = parts.filter((p) => !p.datasheet).length;
  return { document: path, parts, with_datasheet_link: parts.length - missing, without: missing,
    note: missing ? "Parts without a link can usually be found by searching for the value or part number plus \"datasheet\". Generic passives (resistors, capacitors) rarely need one." : undefined };
}

/** Centre the view on a point (mm) without changing the zoom. */
export function centreOn(x: number, y: number): void {
  const ed = ED(); const stage = document.getElementById("stage"), world = document.getElementById("world"); if (!ed || !stage || !world) return;
  const per = ed.vbPerMm || 1; const mmW = ed.vb[2] / per, mmH = ed.vb[3] / per, x0 = ed.vb[0] / per, y0 = ed.vb[1] / per;
  const w = world.clientWidth, h = w * mmH / mmW;
  ed.panX = stage.clientWidth / 2 - ((x - x0) / mmW) * w * ed.zoom; ed.panY = stage.clientHeight / 2 - ((y - y0) / mmH) * h * ed.zoom; ed.viewTouched = true;
  ed.api.applyView(); ed.api.requestRender();
}

export function focusView(input: { refs?: string[]; x?: number; y?: number }): unknown {
  const ed = ED(); const doc = ed?.kdoc; if (!doc) throw new ToolError("No document is open in the editor yet.");
  const found: any[] = [], missing: string[] = [];
  for (const r of input.refs || []) { const hits = findByRef(doc, r); if (hits.length) found.push(...hits); else missing.push(r); }
  if (found.length) {
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const it of found) { const b = it.bbox || [it.x, it.y, it.x, it.y]; x0 = Math.min(x0, b[0]); y0 = Math.min(y0, b[1]); x1 = Math.max(x1, b[2]); y1 = Math.max(y1, b[3]); }
    centreOn((x0 + x1) / 2, (y0 + y1) / 2);
    ed.api.toolCtx().setSelection(found.map((it) => it.id));
  } else if (typeof input.x === "number" && typeof input.y === "number") centreOn(input.x, input.y);
  else if (missing.length) throw new ToolError(`Not on the open document: ${missing.join(", ")}.`);
  else throw new ToolError("Give refs, or x and y.");
  return { shown: found.map((it) => it.ref), not_on_this_document: missing.length ? missing : undefined };
}

export async function openDocument(input: { doc: string }): Promise<unknown> {
  const entry = findDoc(String(input.doc || ""));
  if (!entry) throw new ToolError(`There is no document "${input.doc}" in this project. The documents are: ${projectDocs().map((d) => d.path).join(", ") || "(none)"}.`);
  const ed = ED(); if (openEntry()?.docId === entry.docId) return { open: entry.path, note: "Already open." };
  await ed.api.openDoc(entry);
  for (let i = 0; i < 50 && !(ed.kdoc && openEntry()?.docId === entry.docId); i++) await new Promise((r) => setTimeout(r, 100));
  if (!ed.kdoc) throw new ToolError(`${entry.path} did not load.`);
  return { open: entry.path };
}

/** The context line that opens each user message: what is on screen right now. */
export function contextBlock(): string {
  const ed = ED(); const st = ed?.api?.state; const open = openEntry(); const doc = ed?.kdoc;
  if (!st || !st.project) return "";
  const lines = [`Project: ${st.project.name}`];
  if (open && doc) {
    lines.push(`Open document: ${open.path} (${doc.type === "sch" ? "schematic sheet" : "board"})`);
    const ids: string[] = Array.from(ed.selection || []); if (!ids.length && ed.selected) ids.push(ed.selected.id);
    const names = ids.map((id) => doc.items.get(id)).filter(Boolean).map((it: any) => it.ref || it.kind);
    lines.push(names.length ? `Selected: ${names.slice(0, 12).join(", ")}${names.length > 12 ? ` and ${names.length - 12} more` : ""}` : "Selected: nothing");
  } else lines.push("Open document: none");
  if (ed.viewOnly) lines.push("This person has view-only access: they can read the design but cannot accept proposals.");
  return `<editor_context>\n${lines.join("\n")}\n</editor_context>`;
}
