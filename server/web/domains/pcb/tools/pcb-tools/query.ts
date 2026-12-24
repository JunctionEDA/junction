// pcb-tools/query.ts — select by query and batch edit (Altium's Find Similar Objects with the PCB List panel, Cadence's
// Find by Query with Edit Properties): a KiCad rule expression over A (the DRC language Find by Properties already
// speaks, `A.Type == 'Via' && A.NetClass == 'Power'`), the matching items as rows, and one edit applied to all of them.
//
// The query runs as the condition of a one-rule .kicad_dru through the rules engine (dru.ts), so every function the
// custom rules know (insideCourtyard, memberOfGroup, hasNetclass, getField, ...) works here too.  Pads match on their
// own and are reported as REF.PAD; an edit that only a footprint carries goes to the pad's footprint.
//
// The batch edit writes only what a row's kind carries (a track has a width and a layer, a via a diameter and a drill,
// a footprint its fields and attributes, a zone its priority and clearance, text its size), as one commit.
import type { BoardDoc, DesignSettings, PcbChange } from "./types";
import { parseDru, ruleMatches } from "./dru";
import { ruleItems } from "./drc-rules";
import { netName } from "./dru-eval";
import { netNode } from "./nets";
import { replacedChange } from "./changes";
import { padsOf } from "./route-geom";
import { K } from "./state";
import { clone, layerOf, r6 } from "./util";

export interface QueryRow {
  id: string; kind: string; ref?: string; pad?: string; net?: string; layer?: string; x?: number; y?: number;
  width?: number; size?: number; drill?: number; value?: string; footprint?: string; locked?: boolean; priority?: number; text?: string;
}
export interface QueryResult { rows: QueryRow[]; ids: string[]; errors: string[]; expr: string }
/** What the batch edit can set; each key only touches the kinds that carry it. */
export interface BatchProps {
  layer?: string; net?: string; width?: number; locked?: boolean;
  via_diameter?: number; via_drill?: number;
  value?: string; fields?: Record<string, string>; dnp?: boolean; exclude_from_bom?: boolean; exclude_from_pos?: boolean;
  text_size?: number; text_thickness?: number;
  zone_priority?: number; zone_clearance?: number; zone_min_width?: number;
  pad_property?: string;
}
export const BATCH_KEYS: (keyof BatchProps)[] = ["layer", "net", "width", "locked", "via_diameter", "via_drill", "value", "fields", "dnp", "exclude_from_bom", "exclude_from_pos", "text_size", "text_thickness", "zone_priority", "zone_clearance", "zone_min_width", "pad_property"];

const qs = (v: string) => '"' + v.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n") + '"';
const mk = (text: string): SNode => K.parse(text) as SNode;
const num = (v: unknown): number => { const n = Number(v); return isFinite(n) ? n : NaN; };
const TRACKS = new Set(["segment", "arc"]);
const SHAPES = new Set(["gr_line", "gr_rect", "gr_circle", "gr_arc", "gr_poly", "gr_curve", "gr_bbox"]);
const TEXTS = new Set(["gr_text", "gr_text_box", "text", "textbox"]);
const TYPE_ALIASES: Record<string, string> = { track: "Track", tracks: "Track", via: "Via", vias: "Via", pad: "Pad", pads: "Pad", footprint: "Footprint", footprints: "Footprint", zone: "Zone", zones: "Zone", text: "Text" };

/** The query as the one rule of a .kicad_dru.  A bare word like `vias` or `pads` is shorthand for A.Type == 'Via'. */
export function queryRuleText(expr: string): string {
  let e = String(expr || "").trim();
  const alias = TYPE_ALIASES[e.toLowerCase()]; if (alias) e = `A.Type == '${alias}'`;
  return `(version 1)\n(rule "query"\n  (condition "${e.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"))`;
}

function stateOf(node: SNode): boolean { const l = K.kid(node, "locked"); return node.includes("locked") || (!!l && K.str(l[1]) !== "no"); }
function propOf(node: SNode, name: string): string | undefined { const p = K.kids(node, "property").find((c) => K.str(c[1]) === name); return p ? K.str(p[2]) : undefined; }
function xyOf(it: KItem): [number, number] | undefined {
  const at = K.kid(it.node, "at") || K.kid(it.node, "start"); if (at) return [r6(num(at[1])), r6(num(at[2]))];
  const b = it.bbox; return b ? [r6((b[0] + b[2]) / 2), r6((b[1] + b[3]) / 2)] : undefined;
}

function rowOf(doc: BoardDoc, it: KItem, pad?: SNode): QueryRow {
  if (pad) {
    const p = padsOf(it).find((q) => q.node === pad);
    const sz = K.kid(pad, "size"); const dr = K.kid(pad, "drill");
    return { id: it.id, kind: "pad", ref: it.ref || propOf(it.node, "Reference"), pad: K.str(pad[1]), net: netName(doc, pad) || undefined, layer: layerOf(it.node), x: p ? r6(p.x) : undefined, y: p ? r6(p.y) : undefined,
      size: sz ? r6(Math.min(num(sz[1]), num(sz[2]))) : undefined, drill: dr ? r6(num(dr.find((c, i) => i > 0 && isFinite(Number(c))))) : undefined };
  }
  const n = it.node; const r: QueryRow = { id: it.id, kind: it.kind };
  const xy = xyOf(it); if (xy) { r.x = xy[0]; r.y = xy[1]; }
  const net = netName(doc, n); if (net) r.net = net;
  if (K.kid(n, "layer")) r.layer = layerOf(n); else { const ls = K.kid(n, "layers"); if (ls) r.layer = ls.slice(1).map((c) => K.str(c)).join(" "); }
  r.locked = stateOf(n);
  if (TRACKS.has(it.kind)) r.width = r6(num((K.kid(n, "width") || [])[1]));
  else if (it.kind === "via") { r.size = r6(num((K.kid(n, "size") || [])[1])); r.drill = r6(num((K.kid(n, "drill") || [])[1])); }
  else if (it.kind === "footprint") { r.ref = it.ref || propOf(n, "Reference"); r.value = propOf(n, "Value"); r.footprint = K.str(n[1]); }
  else if (it.kind === "zone") { const p = K.kid(n, "priority"); r.priority = p ? num(p[1]) : 0; const nm = K.kid(n, "name"); if (nm) r.text = K.str(nm[1]); }
  else if (SHAPES.has(it.kind)) { const st = K.kid(n, "stroke"); const w = st ? K.kid(st, "width") : K.kid(n, "width"); if (w) r.width = r6(num(w[1])); }
  else if (TEXTS.has(it.kind)) { r.text = K.str(n[1]); const f = K.kid(K.kid(n, "effects") || [], "font"); const s = f && K.kid(f, "size"); if (s) r.size = r6(num(s[1])); }
  return r;
}

/** The items a query selects, in board order: pads as REF.PAD rows (their id is the footprint's). */
export function queryItems(doc: BoardDoc, s: DesignSettings, expr: string): QueryResult {
  const text = queryRuleText(expr); const parsed = parseDru(text);
  const errors = parsed.errors.map((e) => e.replace(/^rule 'query': /, ""));
  const rule = parsed.rules.find((r) => r.name === "query");
  if (!String(expr || "").trim()) return { rows: [], ids: [], errors: ["The query is empty."], expr };
  if (!rule || errors.length) return { rows: [], ids: [], errors: errors.length ? errors : ["The query does not parse."], expr };
  if (/\bB\./.test(expr)) return { rows: [], ids: [], errors: ["B. expressions compare two items; a query looks at one (A)."], expr };
  const rows: QueryRow[] = []; const ids = new Set<string>();
  for (const it of ruleItems(doc)) {
    if (!ruleMatches(rule, doc, s, it, null)) continue;
    if (it.kind === "pad" && it.parent) { rows.push(rowOf(doc, it.parent, it.node)); ids.add(it.parent.id); }
    else if (it.item) { rows.push(rowOf(doc, it.item)); ids.add(it.item.id); }
  }
  return { rows, ids: [...ids], errors: [], expr };
}

function setKid(n: SNode, key: string, text: string, beforeKeys: string[] = ["uuid", "tstamp"]): void {
  const node = mk(text); const i = n.findIndex((c, j) => j > 0 && Array.isArray(c) && c[0] === key);
  if (i > 0) { n[i] = node; return; }
  const b = n.findIndex((c, j) => j > 0 && Array.isArray(c) && beforeKeys.includes(c[0] as string)); n.splice(b > 0 ? b : n.length, 0, node);
}
function setLocked(n: SNode, on: boolean): void {
  const bare = n.indexOf("locked"); if (bare > 0) n.splice(bare, 1);
  const i = n.findIndex((c, j) => j > 0 && Array.isArray(c) && c[0] === "locked"); if (i > 0) n.splice(i, 1);
  if (on) { const at = n.findIndex((c, j) => j > 0 && Array.isArray(c)); n.splice(at > 0 ? at : n.length, 0, ["locked", "yes"]); }
}
function setAttr(n: SNode, flag: string, on: boolean): void {
  let a = K.kid(n, "attr"); if (!a) { if (!on) return; a = ["attr"]; setKid(n, "attr", "(attr)", ["property", "fp_line", "pad", "model", "uuid"]); a = K.kid(n, "attr")!; }
  const i = a.indexOf(flag); if (on && i < 0) a.push(flag); else if (!on && i > 0) a.splice(i, 1);
}
function setFont(n: SNode, size?: number, thick?: number): boolean {
  const ef = K.kid(n, "effects"); const f = ef && K.kid(ef, "font"); if (!f) return false;
  if (size !== undefined) { const s = K.kid(f, "size"); const node: SNode = ["size", r6(size), r6(size)]; if (s) f[f.indexOf(s)] = node; else f.push(node); }
  if (thick !== undefined) { const t = K.kid(f, "thickness"); const node: SNode = ["thickness", r6(thick)]; if (t) f[f.indexOf(t)] = node; else f.push(node); }
  return true;
}

/** One edit over the items a query (or a list of ids) picked: { changes, edited, skipped: [{id, kind, why}], label }. */
export function batchEdit(doc: BoardDoc, targets: { ids: string[]; pads?: { id: string; pad: string }[] }, props: BatchProps): { changes: PcbChange[]; edited: string[]; skipped: { id: string; kind: string; why: string }[]; label: string } {
  const keys = (Object.keys(props) as (keyof BatchProps)[]).filter((k) => props[k] !== undefined && props[k] !== null);
  const bad = keys.filter((k) => !BATCH_KEYS.includes(k)); if (bad.length) throw new Error(`Unknown properties: ${bad.join(", ")} (known: ${BATCH_KEYS.join(", ")})`);
  if (!keys.length) throw new Error("Give at least one property to set.");
  for (const k of ["width", "via_diameter", "via_drill", "text_size", "text_thickness", "zone_clearance", "zone_min_width"] as const) if (props[k] !== undefined && !(Number(props[k]) > 0 || (k === "zone_clearance" && Number(props[k]) === 0))) throw new Error(`${k} must be a positive number of millimetres`);
  if (props.via_diameter !== undefined && props.via_drill !== undefined && props.via_drill >= props.via_diameter) throw new Error("via_drill must be smaller than via_diameter");
  const layerNames = new Set<string>(doc.layers ? Array.from((doc.layers as Map<string, unknown>).keys()).filter((l) => /\./.test(l)) : []);
  if (props.layer !== undefined && layerNames.size && !layerNames.has(props.layer)) throw new Error(`${props.layer} is not a layer of this board`);
  const netNames = new Set<string>(((doc.nets ? [...doc.nets.values()] : []) as string[]));
  for (const it of doc.items.values()) { const n = netName(doc, it.node); if (n) netNames.add(n); }
  if (props.net !== undefined && props.net !== "" && !netNames.has(props.net)) throw new Error(`There is no net ${props.net} on the board`);
  const changes: PcbChange[] = [], edited: string[] = [], skipped: { id: string; kind: string; why: string }[] = [];
  const padSel = new Map<string, Set<string>>(); for (const p of targets.pads || []) { let s = padSel.get(p.id); if (!s) padSel.set(p.id, s = new Set()); s.add(p.pad); }
  for (const id of new Set(targets.ids)) {
    const it = doc.items.get(id); if (!it) { skipped.push({ id, kind: "?", why: "not on the board" }); continue; }
    const n = clone(it.node); const done: string[] = []; const k = it.kind;
    const copper = (l: string) => /\.Cu$/.test(l);
    if (props.layer !== undefined) {
      if (TRACKS.has(k) && copper(props.layer)) { setKid(n, "layer", `(layer ${qs(props.layer)})`); done.push("layer"); }
      else if ((SHAPES.has(k) || TEXTS.has(k)) && K.kid(n, "layer")) { setKid(n, "layer", `(layer ${qs(props.layer)})`); done.push("layer"); }
    }
    if (props.net !== undefined && (TRACKS.has(k) || k === "via" || k === "zone")) {
      const node = netNode(doc, { code: -1, name: props.net });
      if (node[1] === 0 && props.net) { /* code style board without that name in its table */ } else { setKid(n, "net", K.serialize(node)); if (k === "zone") { const nn = K.kid(n, "net_name"); if (nn) n[n.indexOf(nn)] = mk(`(net_name ${qs(props.net)})`); } done.push("net"); }
    }
    if (props.net !== undefined && k === "footprint" && padSel.has(id)) {
      for (const pad of K.kids(n, "pad")) if (padSel.get(id)!.has(K.str(pad[1]))) { setKid(pad, "net", K.serialize(netNode(doc, { code: -1, name: props.net })), ["pinfunction", "pintype", "uuid", "tstamp"]); done.push("net"); }
    }
    if (props.width !== undefined) {
      if (TRACKS.has(k)) { setKid(n, "width", `(width ${r6(props.width)})`); done.push("width"); }
      else if (SHAPES.has(k)) { const st = K.kid(n, "stroke"); if (st) { const w = K.kid(st, "width"); if (w) w[1] = r6(props.width); else st.splice(1, 0, ["width", r6(props.width)]); } else setKid(n, "width", `(width ${r6(props.width)})`); done.push("width"); }
    }
    if (k === "via" && (props.via_diameter !== undefined || props.via_drill !== undefined)) {
      const d = props.via_diameter ?? num((K.kid(n, "size") || [])[1]); const h = props.via_drill ?? num((K.kid(n, "drill") || [])[1]);
      if (!(h < d)) skipped.push({ id, kind: k, why: `drill ${h} would not be smaller than the diameter ${d}` });
      else { if (props.via_diameter !== undefined) { setKid(n, "size", `(size ${r6(d)})`); done.push("via_diameter"); } if (props.via_drill !== undefined) { setKid(n, "drill", `(drill ${r6(h)})`); done.push("via_drill"); } }
    }
    if (props.locked !== undefined && k !== "pad") { setLocked(n, props.locked); done.push("locked"); }
    if (k === "footprint") {
      const setField = (name: string, value: string) => { const p = K.kids(n, "property").find((c) => K.str(c[1]) === name); if (p) { if (K.str(p[2]) !== value) { p[2] = mk(`(x ${qs(value)})`)[1]; } } else { const at = K.kid(n, "at"); n.splice(n.findIndex((c, j) => j > 0 && Array.isArray(c) && c[0] === "property") > 0 ? n.findIndex((c, j) => j > 0 && Array.isArray(c) && c[0] === "property") + K.kids(n, "property").length : n.length, 0, mk(`(property ${qs(name)} ${qs(value)} (at ${at ? `${r6(num(at[1]))} ${r6(num(at[2]))}` : "0 0"} 0) (layer "F.Fab") (hide yes) (uuid ${qs(K.newUuid())}) (effects (font (size 1 1) (thickness 0.15))))`)); } };
      if (props.value !== undefined) { setField("Value", props.value); done.push("value"); }
      for (const [f, v] of Object.entries(props.fields || {})) { if (f === "Reference") { skipped.push({ id, kind: k, why: "Reference is set by annotation, not by a batch edit" }); continue; } setField(f, String(v)); done.push(`field ${f}`); }
      if (props.dnp !== undefined) { setAttr(n, "dnp", props.dnp); done.push("dnp"); }
      if (props.exclude_from_bom !== undefined) { setAttr(n, "exclude_from_bom", props.exclude_from_bom); done.push("exclude_from_bom"); }
      if (props.exclude_from_pos !== undefined) { setAttr(n, "exclude_from_pos_files", props.exclude_from_pos); done.push("exclude_from_pos"); }
      if (props.text_size !== undefined || props.text_thickness !== undefined) for (const p of K.kids(n, "property")) if (setFont(p, props.text_size, props.text_thickness)) done.push("text");
      if (props.pad_property !== undefined && padSel.has(id)) {
        const want = props.pad_property === "none" || props.pad_property === "" ? null : (props.pad_property.startsWith("pad_prop_") ? props.pad_property : `pad_prop_${props.pad_property}`);
        for (const pad of K.kids(n, "pad")) {
          if (!padSel.get(id)!.has(K.str(pad[1]))) continue; const pr = K.kid(pad, "property");
          if (!want) { if (pr) pad.splice(pad.indexOf(pr), 1); } else if (pr) pr[1] = want; else { const li = pad.findIndex((c) => Array.isArray(c) && c[0] === "layers"); pad.splice(li >= 0 ? li + 1 : pad.length, 0, ["property", want]); }
          done.push("pad_property");
        }
      }
    }
    if (TEXTS.has(k) && (props.text_size !== undefined || props.text_thickness !== undefined) && setFont(n, props.text_size, props.text_thickness)) done.push("text");
    if (k === "zone") {
      if (props.zone_priority !== undefined) { if (props.zone_priority > 0) setKid(n, "priority", `(priority ${Math.round(props.zone_priority)})`, ["connect_pads", "min_thickness", "filled_areas_thickness", "fill", "polygon", "uuid"]); else { const p = K.kid(n, "priority"); if (p) n.splice(n.indexOf(p), 1); } done.push("zone_priority"); }
      if (props.zone_clearance !== undefined) { let cp = K.kid(n, "connect_pads"); if (!cp) { setKid(n, "connect_pads", "(connect_pads)", ["min_thickness", "fill", "polygon"]); cp = K.kid(n, "connect_pads")!; } const c = K.kid(cp, "clearance"); if (c) c[1] = r6(props.zone_clearance); else cp.push(["clearance", r6(props.zone_clearance)]); done.push("zone_clearance"); }
      if (props.zone_min_width !== undefined) { setKid(n, "min_thickness", `(min_thickness ${r6(props.zone_min_width)})`, ["filled_areas_thickness", "fill", "polygon"]); done.push("zone_min_width"); }
    }
    if (!done.length) { skipped.push({ id, kind: k, why: `a ${k} has none of ${keys.join(", ")}` }); continue; }
    if (K.serialize(n) === K.serialize(it.node)) continue;
    changes.push(replacedChange(it, n)); edited.push(id);
  }
  return { changes, edited, skipped, label: `Batch edit ${edited.length} item${edited.length === 1 ? "" : "s"} (${keys.join(", ")})` };
}

/** The rows as CSV (the PCB List panel's export). */
export function queryCsv(rows: QueryRow[]): string {
  const cols: (keyof QueryRow)[] = ["kind", "ref", "pad", "net", "layer", "x", "y", "width", "size", "drill", "value", "footprint", "locked", "priority", "text"];
  const q = (v: unknown) => { const s = v === undefined ? "" : String(v); return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
  return [cols.join(","), ...rows.map((r) => cols.map((c) => q(r[c])).join(","))].join("\n") + "\n";
}

export const queryApi = { queryItems, queryRuleText, batchEdit, queryCsv, BATCH_KEYS };
