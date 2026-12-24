// board-ops.ts — the apply_changes / propose_changes edits that drive the board editor's own tools: pin and gate
// swaps, pad and gate net swaps, Edit Teardrops, via stitching and guard vias, zone priority, Geographical
// Reannotate, Repeat Multichannel Layout and its rule areas, tuning pattern settings, drill and stackup tables and
// Match Properties.  Each one calls the same PcbTools function the editor's dialog calls, on the board as it
// stands, and hands back the changes; nothing here touches the live document (a tool that adds items runs on a
// scratch copy of it).

/* eslint-disable @typescript-eslint/no-explicit-any */
import { ED, K, ToolError, findByRef } from "./design";
import { parseProject, toPlain } from "../canvas/project-file";
import * as VM from "../canvas/variant-model";
import { loadBlockText } from "./blocks";

const W = globalThis as any;
const PCB = (): any => W.PcbTools || null;
const r4 = (v: number) => Math.round(v * 1e4) / 1e4;
const fmt = (v: number) => String(r4(v));
const num = (v: unknown, what: string): number => { if (typeof v !== "number" || !isFinite(v)) throw new ToolError(`${what} must be a number.`); return v; };
const str = (v: unknown, what: string): string => { if (typeof v !== "string" || !v.trim()) throw new ToolError(`${what} is required.`); return v; };
const bool = (v: unknown, d: boolean): boolean => (typeof v === "boolean" ? v : d);
const obj = (v: unknown): Record<string, any> => (v && typeof v === "object" && !Array.isArray(v) ? v as Record<string, any> : {});

/** What an edit hands back to the proposal it is part of. */
export interface BoardOpEnv {
  doc: any; changes: any[]; lines: { kind: "add" | "modify" | "remove"; text: string; ids: string[] }[]; details: unknown[];
  touch(it: any, op: string): void; touched: Map<string, string>;
  /** a value written into the project file when the change is applied (path from the top of the .kicad_pro) */
  pro(path: string[], value: unknown): void;
  /** the proposal's own MODIFIED record for an item with a new node */
  modified(it: any, node: any): any;
}

/** Edits of a schematic sheet handled here. */
export const SHEET_OPS = new Set(["set_variant", "place_design_block", "harness", "place_harness"]);
export const BOARD_OPS = new Set(["swap_pins", "swap_nets", "teardrops", "via_stitch", "zone_priority", "reannotate", "repeat_layout", "rule_areas", "edit_tuning", "add_table", "match_properties", "place_design_block", "apply_block_layout", "set_where", "fanout", "dielectric_patches"]);

/** The editor's teardrop and stitch options for this project (board-commit.ts teardropOpts). */
function projectOpts(): { project: unknown; settings: any } {
  const src = ED().proSettings || null; let project: unknown = null;
  try { project = src ? toPlain(parseProject(src)) : null; } catch { project = null; }
  return { project, settings: PCB().designSettings(src) };
}
const designSettings = (): Record<string, any> => obj(obj(obj(projectOpts().project).board).design_settings);
/** A copy of the board a tool can add items to. */
const scratchOf = (doc: any): any => Object.assign(Object.create(Object.getPrototypeOf(doc)), doc, { items: new Map(doc.items) });
/** A headless PcbCtx over a scratch board: what the tools that commit through a ctx need. */
function scratchCtx(doc: any): { ctx: any; taken: () => any[] } {
  const ed = ED(); const k = K(); const P = PCB(); const scratch = scratchOf(doc); let acc: any[] = [];
  const ctx: any = { doc: scratch, designSettings: ed.proSettings || null, customRules: ed.druText || null, snap: (q: number[]) => q, requestRender: () => undefined, toast: () => undefined,
    setHighlight: () => undefined, setSelection: () => undefined, viewOnly: false,
    commit: (changes: any[]) => { for (const c of changes) { if (c.kind === "REMOVED") scratch.items.delete(c.id); else k.applyChange(scratch, c, ed.IU); } acc = P.foldChanges(acc, changes); } };
  return { ctx, taken: () => acc };
}

/** The changes a tool made, taken into the proposal: an item an earlier edit of it changed is refused. */
function take(env: BoardOpEnv, list: any[], op: string): string[] {
  const ids: string[] = [];
  for (const c of list) {
    const it = env.doc.items.get(c.id);
    if (it && c.kind !== "ADDED") env.touch(it, op);
    env.changes.push(c); ids.push(c.id);
  }
  return ids;
}
const fpByRef = (doc: any, ref: string): any => { const hit = findByRef(doc, ref).find((it: any) => it.kind === "footprint"); if (!hit) throw new ToolError(`no footprint ${ref} on the board`); return hit; };
const itemOf = (doc: any, v: unknown, what: string): any => {
  const s = str(v, what); const it = doc.items.get(s); if (it) return it;
  const byRef = findByRef(doc, s).find((x: any) => x.kind === "footprint"); if (byRef) return byRef;
  throw new ToolError(`${what} ${s} is not an item of the board (give an id from get_items, or a reference)`);
};
/** "U1.3" (reference.pad number) as the editor's pad key, fpId#index. */
function padKeyOf(doc: any, v: unknown): string {
  const s = str(v, "pad"); const dot = s.lastIndexOf("."); if (dot <= 0) throw new ToolError(`pad "${s}" is reference.pad, like U1.3`);
  const fp = fpByRef(doc, s.slice(0, dot)); const n = s.slice(dot + 1); const k = K();
  const i = k.kids(fp.node, "pad").findIndex((p: any) => k.str(p[1]) === n); if (i < 0) throw new ToolError(`${s.slice(0, dot)} has no pad ${n}`);
  return `${fp.id}#${i}`;
}

// ---------------------------------------------------------------- design variants (schematic)

/**
 * Design variants (Tools > Variants, and a symbol's attributes and fields per variant): the variant is added to the
 * project's registry when new, and the symbols' (variant ...) entries of every instance get the flags and fields.
 */
export function sheetOp(e: any, env: BoardOpEnv): void {
  if (e.op === "place_design_block") { placeBlockSheet(e, env); return; }
  if (e.op === "harness") { harnessDefine(e, env); return; }
  if (e.op === "place_harness") { harnessPlace(e, env); return; }
  const { doc } = env; const k = K();
  const name = str(e.variant, "variant"); if (VM.isDefaultVariant(name)) throw new ToolError("variant names a design variant, not the default");
  const reg = VM.variantRegistry(obj(projectOpts().project)); const after = new Map(reg);
  if (!after.has(name)) { const err = VM.newVariantNameError(name, [...reg.keys()]); if (err) throw new ToolError(err); after.set(name, ""); }
  if (typeof e.description === "string") after.set(name, e.description);
  if (e.remove_variant === true) after.delete(name);
  if (VM.registryDelta(reg, after).length) { const pro: Record<string, unknown> = { schematic: {} }; VM.writeVariantRegistry(pro, after); env.pro(["schematic", "variants"], (pro.schematic as any).variants); }
  const FLAGS: [string, keyof VM.SymFlags][] = [["dnp", "dnp"], ["exclude_from_bom", "excludedFromBOM"], ["exclude_from_sim", "excludedFromSim"], ["exclude_from_board", "excludedFromBoard"], ["exclude_from_pos_files", "excludedFromPosFiles"]];
  const flags: Partial<VM.SymFlags> = {}; for (const [arg, f] of FLAGS) if (typeof e[arg] === "boolean") flags[f] = e[arg];
  const fields: Record<string, string> = {}; for (const [f, v] of Object.entries(obj(e.fields))) fields[f] = String(v);
  const refs: string[] = Array.isArray(e.refs) ? e.refs.map(String) : typeof e.ref === "string" ? [e.ref] : [];
  const ids: string[] = []; const said: string[] = [];
  for (const ref of refs) {
    const its = findByRef(doc, ref).filter((it: any) => it.kind === "symbol"); if (!its.length) throw new ToolError(`no symbol ${ref} on this sheet`);
    for (const it of its) {
      let node = it.node;
      if (e.clear === true || e.remove_variant === true) node = VM.renameSymbolVariants(node, name, null);
      if (Object.keys(flags).length || Object.keys(fields).length) for (const inst of VM.symbolInstancePaths(node)) node = VM.setSymbolVariant(node, name, { flags, fields }, k.str(inst[1]), doc.version);
      if (node === it.node || k.serialize(node) === k.serialize(it.node)) continue;
      env.touch(it, e.op); env.changes.push(env.modified(it, node)); ids.push(it.id);
    }
    said.push(ref);
  }
  if (!ids.length && !VM.registryDelta(reg, after).length) { if (e.if_needed === true) return; throw new ToolError(refs.length ? "those symbols already show that in the variant" : "give refs with the flags or fields to set, or description"); }
  const what = [...Object.entries(flags).map(([f, v]) => `${f} ${v ? "on" : "off"}`), ...Object.entries(fields).map(([f, v]) => `${f} "${v}"`)].join(", ");
  env.lines.push({ kind: "modify", text: e.remove_variant === true ? `Delete design variant ${name}${ids.length ? ` from ${said.join(", ")}` : ""}` : `Design variant ${name}${reg.has(name) ? "" : " (new)"}${said.length ? `: ${said.join(", ")}${e.clear === true ? " back to the default" : ""}${what ? " " + what : ""}` : ""}`, ids });
  env.details.push({ set_variant: { variant: name, variants: [...after.keys()], note: "Symbols on other sheets are changed with a set_variant on their own sheet. get_bom with variant shows the BOM as this variant builds it." } });
}

// ---------------------------------------------------------------- signal harnesses (sch-tools/harness.ts)
/** The bus aliases as this proposal leaves them: the project's, with the harness edits made earlier in it. */
const pendingAliases = new WeakMap<any[], Record<string, string[]>>();
function aliasesNow(env: BoardOpEnv): Record<string, string[]> {
  const had = pendingAliases.get(env.changes); if (had) return had;
  const ba = obj(obj(obj(projectOpts().project).schematic).bus_aliases); const out: Record<string, string[]> = {};
  for (const [k2, v] of Object.entries(ba)) if (k2 && Array.isArray(v)) out[k2] = v.map(String);
  // a sheet's own (bus_alias …) from older files counts too, as SCHEMATIC::GetBusAlias reads it
  const own = env.doc && env.doc.busAliases; if (own) for (const [k2, v] of Object.entries(own)) if (!(k2 in out) && Array.isArray(v)) out[k2] = (v as unknown[]).map(String);
  return out;
}
const schTools = (): any => { const G = globalThis as any; const s = G.CollabTools && G.CollabTools.sch && G.CollabTools.sch._ ? G.CollabTools.sch._ : null; if (!s || !s.harnessList) throw new ToolError("the schematic tools are not loaded in this editor"); return s; };
/** {op: harness, name, members?, remove?, rename?}: define, change, rename or delete a harness (a project bus alias). */
function harnessDefine(e: any, env: BoardOpEnv): void {
  const s = schTools(); const name = str(e.name, "name").trim(); const al = Object.assign({}, aliasesNow(env));
  const had = Object.prototype.hasOwnProperty.call(al, name);
  let text: string;
  if (e.remove === true) {
    if (!had) throw new ToolError(`there is no harness ${name}`);
    const users = Object.entries(al).filter(([n, ms]) => n !== name && ms.some((m) => new RegExp("\\{(?:.*[\\s,])?" + name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "(?:[\\s,].*)?\\}$").test(m))).map(([n]) => n);
    if (users.length) throw new ToolError(`${name} is nested in ${users.join(", ")}: take it out of those first`);
    delete al[name]; text = `Delete harness ${name}`;
  } else {
    const ms: string[] = e.members === undefined ? (had ? al[name] : []) : Array.isArray(e.members) ? e.members.map((m: unknown) => String(m).trim()).filter(Boolean) : String(e.members).split(/[\s,]+/).filter(Boolean);
    let target = name;
    if (typeof e.rename === "string" && e.rename.trim() && e.rename.trim() !== name) {
      if (!had) throw new ToolError(`there is no harness ${name} to rename`);
      target = e.rename.trim(); if (Object.prototype.hasOwnProperty.call(al, target)) throw new ToolError(`there is already a harness ${target}`);
      delete al[name];
      for (const [n, list] of Object.entries(al)) al[n] = list.map((m) => m.replace(new RegExp("(\\{|[\\s,])" + name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "(?=[\\s,}])", "g"), "$1" + target));
    }
    const err = s.harnessEditError(target, ms, al); if (err) throw new ToolError(err);
    if (had && target === name && JSON.stringify(al[name]) === JSON.stringify(ms)) { if (e.if_needed === true) return; throw new ToolError(`harness ${name} already has those members`); }
    al[target] = ms;
    const nets = s.harnessNets(target, al);
    text = `${had ? (target !== name ? `Rename harness ${name} to ${target}` : `Harness ${name}`) : `New harness ${target}`}: ${ms.join(" ")} (${nets.length} net${nets.length === 1 ? "" : "s"})`;
    env.details.push({ harness: { name: target, members: ms, nets, label: s.harnessLabel(target) } });
  }
  pendingAliases.set(env.changes, al);
  env.pro(["schematic", "bus_aliases"], al);
  env.lines.push({ kind: "modify", text, ids: [] });
}
/** {op: place_harness, harness, x, y, prefix?, side?, label_kind?}: the Harness Connector, the harness broken out to one labelled entry per net. */
function harnessPlace(e: any, env: BoardOpEnv): void {
  const s = schTools(); const name = str(e.harness, "harness").trim(); const al = aliasesNow(env);
  if (!Object.prototype.hasOwnProperty.call(al, name)) throw new ToolError(`there is no harness ${name}${Object.keys(al).length ? ` (the harnesses are ${Object.keys(al).join(", ")})` : ": define it with op harness first"}`);
  const side = e.side === "left" ? "left" : "right";
  const kind = e.label_kind === undefined ? "label" : String(e.label_kind);
  if (!["label", "global_label", "hierarchical_label"].includes(kind)) throw new ToolError("label_kind is label, global_label or hierarchical_label");
  const r = s.harnessConnectorNodes(name, al, [num(e.x, "x"), num(e.y, "y")], { prefix: typeof e.prefix === "string" ? e.prefix : null, side, labelKind: kind, pitch: typeof e.pitch === "number" ? e.pitch : undefined });
  if (!r.nodes.length) throw new ToolError(`harness ${name} carries no nets`);
  const sc = scratchOf(env.doc); const changes = r.nodes.map((n: any) => s.addNode(sc, n).change);
  const ids = take(env, changes, e.op);
  env.lines.push({ kind: "add", text: `Harness connector ${r.label} at (${fmt(num(e.x, "x"))}, ${fmt(num(e.y, "y"))}): ${r.nets.length} net${r.nets.length === 1 ? "" : "s"}`, ids });
  const pitch = typeof e.pitch === "number" && e.pitch > 0 ? e.pitch : 2.54, dir = side === "left" ? -1 : 1;
  env.details.push({ place_harness: { label: r.label, nets: r.nets, ends: r.nets.map((n: string, i: number) => ({ net: n, x: r4(e.x + 2.54 * dir), y: r4(e.y + (i + 1) * pitch + 2.54) })), note: "Each net's label sits on its bus entry's end (ends): run a wire from there to the pin." } });
}

// ---------------------------------------------------------------- the edits

export function boardOp(e: any, env: BoardOpEnv): void {
  const { doc } = env; const k = K(); const P = PCB(); if (!P) throw new ToolError("the board tools are not loaded in this editor");
  switch (e.op) {
    case "place_design_block": placeBlockBoard(e, env); break;
    case "dielectric_patches": {
      // printed electronics (pcb-tools/printed.ts): turn the mode on (junction.printed_electronics) and cover every
      // crossing of two nets' inks on different layers with a filled dielectric rectangle
      const was = P.printedSettings(ED().proSettings || null);
      const layer = typeof e.layer === "string" && e.layer ? e.layer : was.layer, margin = e.margin === undefined ? was.margin : num(e.margin, "margin");
      if (margin < 0 || margin > 5) throw new ToolError("margin is in millimetres, 0 to 5");
      const known: string[] = doc.layers instanceof Map ? Array.from(doc.layers.keys()) as string[] : [];
      if (known.length && !known.includes(layer)) throw new ToolError(`${layer} is not a layer of this board (a user layer such as User.1 holds the dielectric)`);
      if (e.enable !== false && (!was.enabled || was.layer !== layer || was.margin !== margin)) env.pro(["junction", "printed_electronics"], { enabled: true, dielectric_layer: layer, margin });
      const r = P.printed.dielectricPatchNodes(doc, { layer, margin });
      const sc = scratchOf(doc); const changes = r.nodes.map((n: any) => P.addedChange(sc, n));
      const ids = take(env, changes, e.op);
      if (!ids.length && was.enabled && e.if_needed !== true) throw new ToolError("every crossing already has its dielectric patch");
      env.lines.push({ kind: "add", text: `${r.nodes.length} dielectric patch${r.nodes.length === 1 ? "" : "es"} on ${layer} over ${r.crossings.length} crossing${r.crossings.length === 1 ? "" : "s"}${was.enabled ? "" : " (printed electronics turned on)"}`, ids });
      env.details.push({ dielectric_patches: { layer, margin, patches: r.nodes.length, crossings: r.crossings.map((c: any) => ({ x: c.x, y: c.y, nets: c.nets, layers: c.layers })).slice(0, 60) } });
      break;
    }
    case "swap_pins": {
      // Tools > Optimize Pin and Gate Swaps: pins inside a footprint's swap groups, and whole gates between units of equal pin count, traded where that shortens the ratsnest
      const ids = Array.isArray(e.refs) && e.refs.length ? e.refs.map((r: unknown) => fpByRef(doc, str(r, "refs")).id) : undefined;
      const r = P.pinSwap.optimizeSwaps(doc, { ids, pins: e.pins !== false, gates: e.gates !== false, minGain: typeof e.min_gain === "number" ? e.min_gain : undefined });
      const summary = r.summary.map((s: any) => ({ ref: s.ref, kind: s.kind, group: s.group, before_mm: r4(s.before), after_mm: r4(s.after), moves: s.moves, skipped: s.skipped.length ? s.skipped : undefined }));
      if (!r.moves.length) {
        const problems = P.pinSwap.swapGroupProblems(doc);
        if (e.if_needed === true) { env.details.push({ swap_pins: { moves: [], summary, problems } }); break; }
        throw new ToolError(problems.length ? `no swap was found; the swap groups have problems: ${problems.slice(0, 5).map((p: any) => `${p.ref}: ${p.message}`).join("; ")}`
          : "no pin or gate swap shortens the ratsnest (footprints need a \"Swap Groups\" field, like \"A: 1 2 3; B: 5 6\", or units of equal pin count, with nothing routed to the pins)");
      }
      const out = P.pinSwap.optimizeSwapsChanges(doc, r, e.override_locks === true); if ("error" in out) throw new ToolError(out.error);
      const ids2 = take(env, out.changes, e.op);
      env.lines.push({ kind: "modify", text: `${out.label}: ${r.moves.length} pin${r.moves.length === 1 ? "" : "s"} change net, ratsnest ${fmt(r.before)} → ${fmt(r.after)} mm`, ids: ids2 });
      env.details.push({ swap_pins: { ratsnest_before_mm: r4(r.before), ratsnest_after_mm: r4(r.after), summary, moves: r.moves.map((m: any) => ({ pin: `${m.ref}.${m.pad}`, from: m.from, to: m.to })),
        note: "The board's pads changed net; the schematic still has the old pin assignment. Make the same swap on the schematic (move the wires or labels) so the next update_from_schematic keeps it." } });
      break;
    }
    case "swap_nets": {
      // Edit > Swap Pad Nets (two or more pads trade nets in turn) or Swap Gate Nets (gate: the unit to trade with)
      if (!Array.isArray(e.pads) || !e.pads.length) throw new ToolError("pads is a list like [\"U1.3\", \"U1.5\"]");
      const keys = e.pads.map((p: unknown) => padKeyOf(doc, p));
      const plan = e.gate !== undefined || e.gates === true ? P.swapNets.swapGateNetsPlan(doc, keys, typeof e.gate === "string" ? e.gate : undefined) : P.swapNets.swapPadNetsPlan(doc, keys);
      if (!plan) throw new ToolError(e.gate !== undefined ? "Swap Gate Nets needs the pads of one unit (and gate: the unit to trade with), or the pads of two units" : "Swap Pad Nets needs at least two pads");
      if ("error" in plan) throw new ToolError(plan.error);
      const r = P.swapNets.applyNetSwap(doc, plan, e.include_connected_pads === true, e.override_locks === true); if ("error" in r) throw new ToolError(r.error);
      if (!r.changes.length) throw new ToolError("those pads are already on those nets");
      const ids = take(env, r.changes, e.op);
      env.lines.push({ kind: "modify", text: `${r.label}: ${e.pads.join(", ")}`, ids });
      if (plan.unselectedPads.length) env.details.push({ swap_nets: { other_pads_on_these_nets: plan.unselectedPads.map((p: any) => `${p.ref}.${p.number}`), swapped_them_too: e.include_connected_pads === true,
        note: "Tracks and vias on these nets swap with the pads; the other pads on them were " + (e.include_connected_pads === true ? "swapped too." : "left as they were (include_connected_pads: true swaps them too).") } });
      break;
    }
    case "teardrops": {
      // Edit > Edit Teardrops (DIALOG_TEARDROPS): add with the board's defaults, set given values, remove; or rebuild all of them
      const opts = projectOpts(); const ds = designSettings();
      const topts = obj(Array.isArray(ds.teardrop_options) ? ds.teardrop_options[0] : null);
      const flag = (key: string, d: boolean) => (typeof topts[key] === "boolean" ? topts[key] as boolean : d);
      const action = e.action === undefined || e.action === "add" ? "default" : e.action === "set" ? "specified" : e.action === "remove" ? "remove" : e.action === "remove_all" ? "removeAll" : e.action === "rebuild" ? "rebuild" : null;
      if (!action) throw new ToolError("action is add (the board's teardrop defaults), set (the values given), remove, remove_all or rebuild");
      let list: any[];
      if (action === "rebuild") list = P.teardropFullUpdate(doc, opts);
      else {
        const paramsFor = (target: string) => {
          const p = obj((Array.isArray(ds.teardrop_parameters) ? ds.teardrop_parameters : []).map(obj).find((x: any) => x.td_target_name === target));
          const n = (v: unknown, d: number) => (typeof v === "number" && isFinite(v) ? v : d);
          return { enabled: true, twoSegments: p.td_allow_use_two_tracks === undefined ? true : !!p.td_allow_use_two_tracks, preferZone: !p.td_on_pad_in_zone, maxLen: n(p.td_maxlen, 1), maxWidth: n(p.td_maxheight, 2),
            lenRatio: n(p.td_length_ratio, 0.5), widthRatio: n(p.td_height_ratio, 1), filterRatio: n(p.td_width_to_size_filter_ratio, 0.9), curved: p.td_curve_segcount === true || n(p.td_curve_segcount, 0) > 0 };
        };
        const spec: Record<string, unknown> = {};
        const pct = (v: unknown, what: string) => { const x = num(v, what); if (x <= 0 || x > 1000) throw new ToolError(`${what} is a percentage`); return +(x / 100).toFixed(6); };
        if (e.length_percent !== undefined) spec.lenRatio = pct(e.length_percent, "length_percent");
        if (e.width_percent !== undefined) spec.widthRatio = pct(e.width_percent, "width_percent");
        if (e.filter_percent !== undefined) spec.filterRatio = pct(e.filter_percent, "filter_percent");
        if (e.max_length !== undefined) spec.maxLen = num(e.max_length, "max_length");
        if (e.max_width !== undefined) spec.maxWidth = num(e.max_width, "max_width");
        if (typeof e.curved === "boolean") spec.curved = e.curved;
        if (typeof e.prefer_zone === "boolean") spec.preferZone = e.prefer_zone;
        if (typeof e.two_tracks === "boolean") spec.twoSegments = e.two_tracks;
        if (action === "specified" && !Object.keys(spec).length) throw new ToolError("action set needs at least one of length_percent, width_percent, max_length, max_width, filter_percent, curved, prefer_zone, two_tracks");
        const nets = Array.isArray(e.nets) ? new Set(e.nets.map(String)) : typeof e.net === "string" ? new Set([e.net]) : null;
        const s = opts.settings; const nc = typeof e.net_class === "string" ? e.net_class : null; const layer = typeof e.layer === "string" ? e.layer : null;
        const selected = Array.isArray(e.ids) || Array.isArray(e.refs) ? new Set<string>([...(Array.isArray(e.ids) ? e.ids.map(String) : []), ...(Array.isArray(e.refs) ? e.refs.map((r: unknown) => fpByRef(doc, String(r)).id) : [])]) : null;
        const o = { vias: bool(e.vias, flag("td_onvia", true)), pthPads: bool(e.pth_pads, flag("td_onpthpad", true)), smdPads: bool(e.smd_pads, flag("td_onsmdpad", true)), trackToTrack: bool(e.track_to_track, flag("td_ontrackend", false)),
          action, defaults: { round: paramsFor("td_round_shape"), rect: paramsFor("td_rect_shape") }, specified: spec, roundOnly: bool(e.round_only, flag("td_onroundshapesonly", false)), existingOnly: e.existing_only === true,
          selected: selected ? new Set(P.expandGroups ? P.expandGroups(doc, [...selected]) : [...selected]) : null,
          skip: (i: { net: string; layer: string }) => (!!nets && !nets.has(i.net)) || (nc !== null && P.netclassName(s, i.net) !== nc) || (layer !== null && i.layer !== layer),
          filtered: !!nets || nc !== null || layer !== null || e.round_only === true || e.existing_only === true || !!selected, teardrop: opts };
        const edits = P.teardropEditChanges(doc, o);
        // BOARD_COMMIT::Push's teardrop pass: the teardrop shapes of the items whose settings changed
        const more = edits.length ? P.teardropCommitChanges(doc, edits, opts) : [];
        list = more.length ? P.foldChanges(edits, more) : edits;
        const next = { ...topts, td_onvia: o.vias, td_onpthpad: o.pthPads, td_onsmdpad: o.smdPads, td_ontrackend: o.trackToTrack, td_onroundshapesonly: !!o.roundOnly };
        if (JSON.stringify(next) !== JSON.stringify(topts)) env.pro(["board", "design_settings", "teardrop_options"], [next]);
      }
      if (!list.length) { if (e.if_needed === true) break; throw new ToolError(action === "remove" || action === "removeAll" ? "there are no teardrops to remove there" : "nothing would change: those items already have these teardrops"); }
      const ids = take(env, list, e.op);
      const shapes = list.filter((c: any) => c.kind === "ADDED").length, gone = list.filter((c: any) => c.kind === "REMOVED").length;
      env.lines.push({ kind: "modify", text: `Edit Teardrops (${e.action || "add"}): ${list.length} change${list.length === 1 ? "" : "s"}`, ids });
      env.details.push({ teardrops: { action: e.action || "add", changes: list.length, teardrops_added: shapes, teardrops_removed: gone,
        note: shapes || gone ? "Teardrops are copper zones: run fill_zones next (alone in its call), so they are filled and the other nets' pours clear them." : undefined } });
      break;
    }
    case "via_stitch": {
      // Place > Via Stitching (a via grid over an area, PCB_VIA_STITCH) or a guard (mode guard: vias walked along both sides of a guarded net's tracks)
      const VS = P.viaStitch; const opts = projectOpts(); const s = opts.settings || {};
      let st: any, before: any = null, item: any = null;
      if (typeof e.id === "string" && e.id) {
        item = doc.items.get(e.id); if (!item || !VS.isViaStitch(item)) throw new ToolError(`${e.id} is not a via stitching item (get_items kinds ["generated"] lists them)`);
        if (e.remove === true) {
          const gone = [item, ...k.groupMemberIds(item.node).map((m: string) => doc.items.get(m)).filter(Boolean)];
          const ids = take(env, gone.map((it: any) => P.removedChange(it)), e.op);
          env.lines.push({ kind: "remove", text: `Remove via stitching and its ${gone.length - 1} via${gone.length === 2 ? "" : "s"}`, ids }); break;
        }
        st = VS.readStitch(item.node); before = VS.gridConfigOf(VS.readStitch(item.node));
      } else {
        let outline: [number, number][] | null = null; let net = typeof e.net === "string" ? e.net : "";
        if (typeof e.zone === "string") {
          const z = doc.items.get(e.zone); if (!z || z.kind !== "zone") throw new ToolError(`${e.zone} is not a zone`);
          const poly = k.kid(z.node, "polygon"); const pts = poly && k.kid(poly, "pts"); outline = pts ? pts.slice(1).filter((p: any) => Array.isArray(p) && p[0] === "xy").map((p: any) => [k.num(p[1]), k.num(p[2])]) : null;
          if (!net) net = (P.netOf(z.node) || {}).name || "";
        } else if (Array.isArray(e.points) && e.points.length >= 3) outline = e.points.map((p: any) => [num(p[0], "points x"), num(p[1], "points y")]);
        if (!outline || outline.length < 3) throw new ToolError("give zone (the id of a zone whose outline the vias fill) or points (an outline of three or more [x, y])");
        if (!net) throw new ToolError("net is the net the stitching vias are on (usually GND)");
        st = VS.newStitch(outline, net, { viaSize: s.viaDiameter, viaDrill: s.viaDrill });
      }
      const IU = 1e6;
      if (e.mode !== undefined) { if (e.mode !== "area" && e.mode !== "guard") throw new ToolError("mode is area or guard"); st.mode = e.mode === "guard" ? 1 : 0; }
      if (e.guard !== undefined) { st.mode = 1; st.guardedNetName = str(e.guard, "guard"); }
      if (st.mode === 1 && !st.guardedNetName) throw new ToolError("a guard needs guard: the net whose tracks the vias walk beside");
      if (e.layout !== undefined) { const l = ({ grid: 0, staggered: 1, random: 2 } as Record<string, number>)[String(e.layout)]; if (l === undefined) throw new ToolError("layout is grid, staggered or random"); st.layout = l; }
      if (e.pitch !== undefined) { const p = num(e.pitch, "pitch"); if (p <= 0) throw new ToolError("pitch is in mm"); st.pitch = Math.round(p * IU); }
      if (e.seed !== undefined) st.seed = num(e.seed, "seed") >>> 0;
      const setKid = (n: any[], key: string, val: any[]) => { const i = n.findIndex((c, j) => j > 0 && Array.isArray(c) && c[0] === key); if (i > 0) n[i] = val; else n.push(val); };
      if (e.via_size !== undefined) setKid(st.via, "size", ["size", num(e.via_size, "via_size")]);
      if (e.via_drill !== undefined) setKid(st.via, "drill", ["drill", num(e.via_drill, "via_drill")]);
      if (Array.isArray(e.layers) && e.layers.length === 2) setKid(st.via, "layers", ["layers", String(e.layers[0]), String(e.layers[1])]);
      if (Array.isArray(e.exclude)) for (const p of e.exclude) VS.excludePosition ? VS.excludePosition(st, [Math.round(num(p[0], "exclude x") * IU), Math.round(num(p[1], "exclude y") * IU)]) : undefined;
      if (e.clear_exclusions === true) VS.clearAllExclusions(st);
      const res = VS.viaStitchUpdate(doc, st, { project: opts.project, settings: opts.settings, curViaSize: s.viaDiameter, curViaDrill: s.viaDrill }, before, !item);
      if (!res.changes.length) { if (e.if_needed === true) break; throw new ToolError("nothing would change"); }
      const ids = take(env, res.changes, e.op);
      const vias = res.changes.filter((c: any) => c.typeName === "PCB_VIA" && c.kind === "ADDED").length;
      const refill = VS.zonesNeedingRefill ? VS.zonesNeedingRefill(scratchOf(doc), res.stitch).length : 0;
      env.lines.push({ kind: item ? "modify" : "add", text: `${item ? "Edit" : "Add"} via ${st.mode === 1 ? `guard beside ${st.guardedNetName}` : "stitching"} on ${st.netName}: ${vias} via${vias === 1 ? "" : "s"} placed, pitch ${fmt(st.pitch / IU)} mm`, ids });
      env.details.push({ via_stitch: { id: res.stitch.uuid, net: st.netName, guarded_net: st.guardedNetName || undefined, vias_added: vias, pitch_mm: r4(st.pitch / IU), layout: ["grid", "staggered", "random"][st.layout] || st.layout,
        note: refill || vias ? "Vias land only where the net's copper is: fill the zones first, and run fill_zones after this so the other nets' pours clear the new vias." : undefined } });
      break;
    }
    case "fanout": {
      // Route > Fanout BGA (pcb-tools/bga-fanout.ts): dogbones and vias for the balls of grid-array footprints
      if (e.kind !== undefined && e.kind !== "bga") throw new ToolError("fanout kind is bga (a QFN's fanout is the harness's board.fanout)");
      const B = P.bgaFanout; if (!B) throw new ToolError("the fanout tool is not loaded in this editor");
      const refs: string[] = Array.isArray(e.refs) ? e.refs.map(String) : typeof e.ref === "string" ? [e.ref] : B.bgaFootprints(doc).map((x: any) => x.ref);
      if (!refs.length) throw new ToolError("there is no grid-array footprint on the board; give ref");
      const s = P.designSettings(ED().proSettings || null); const out: any[] = []; const all: string[] = [];
      for (const ref of refs) {
        const fp = fpByRef(doc, ref);
        const plan = B.bgaFanout(doc, fp, s, { skipRings: e.skip_rings === "auto" ? "auto" : typeof e.skip_rings === "number" ? e.skip_rings : 1, viaInPad: e.via_in_pad === true, viaSize: typeof e.via_size === "number" ? e.via_size : undefined, viaDrill: typeof e.via_drill === "number" ? e.via_drill : undefined,
          width: typeof e.width === "number" ? e.width : undefined, nets: Array.isArray(e.nets) ? e.nets.map(String) : null });
        if (!plan.grid) { if (refs.length === 1) throw new ToolError(plan.note || `${ref} is not a grid array`); continue; }
        all.push(...take(env, plan.changes, e.op));
        const skipped = Object.entries(plan.skipped as Record<string, string>); const why: Record<string, number> = {}; for (const [, w] of skipped) why[w.replace(/^ring \d+: /, "outer ring: ")] = (why[w.replace(/^ring \d+: /, "outer ring: ")] || 0) + 1;
        out.push({ ref, pitch_mm: plan.grid.pitchX, grid: `${plan.grid.cols} x ${plan.grid.rows}`, balls: plan.grid.balls, vias: plan.vias, via_in_pad: plan.inPad || undefined, skipped: skipped.length, skipped_why: why, first_skipped: skipped.filter(([, w]) => !/ring|no net/.test(w)).slice(0, 12).map(([pad, w]) => `${ref}.${pad}: ${w}`),
          moved: plan.moved || undefined, rings: plan.rings, layers: plan.layers, note: plan.note });
      }
      if (!all.length) { if (e.if_needed === true) break; throw new ToolError(`nothing to fan out: ${out.map((o) => `${o.ref} ${Object.entries(o.skipped_why).map(([w, n]) => `${n} ${w}`).join(", ")}`).join("; ") || "no grid array"}`); }
      env.lines.push({ kind: "add", text: `Fanout BGA ${out.map((o) => `${o.ref} (${o.vias} vias)`).join(", ")}`, ids: all });
      env.details.push({ fanout: out, note: "Route the escapes next, ring by ring: for each entry of rings, autoroute its nets with layers set to its layer (the outer rings first), then run_checks. A ring with layer null has no free signal layer under the package: see the part's note." });
      break;
    }
    case "set_where": {
      // Query and Batch Edit: every item a KiCad rule expression over A matches (the query get_items takes) gets props
      const Q = P.query; if (!Q) throw new ToolError("the query tools are not loaded in this editor");
      const q = str(e.query, "query"); const res = Q.queryItems(doc, P.designSettings(ED().proSettings || null), q);
      if (res.errors.length) throw new ToolError(`query: ${res.errors.join("; ")}`);
      if (!res.ids.length) { if (e.if_needed === true) break; throw new ToolError(`the query ${q} matches nothing on the board`); }
      const props = obj(e.props); let r: any;
      try { r = Q.batchEdit(doc, { ids: res.ids, pads: res.rows.filter((x: any) => x.kind === "pad" && x.pad).map((x: any) => ({ id: x.id, pad: x.pad })) }, props); }
      catch (err) { throw new ToolError((err as Error).message); }
      if (!r.changes.length) { if (e.if_needed === true) break; throw new ToolError(r.skipped.length ? `nothing changed: ${[...new Set(r.skipped.map((x: any) => x.why))].slice(0, 4).join("; ")}` : "every matching item already has those values"); }
      env.lines.push({ kind: "modify", text: `${r.label} where ${q}`, ids: take(env, r.changes, e.op) });
      env.details.push({ set_where: { matched: res.rows.length, edited: r.edited.length, skipped: r.skipped.slice(0, 30) } });
      break;
    }
    case "zone_priority": {
      // Zone Priority (raise, lower, to top, to bottom among the zones it overlaps), a set number, or Board Setup's automatic priorities
      if (e.auto === true) {
        const zones = [...doc.items.values()].filter((it: any) => it.kind === "zone" && !k.kid(it.node, "keepout"));
        const cur = new Map<string, number>(zones.map((z: any) => { const p = k.kid(z.node, "priority"); return [z.id, p ? k.num(p[1]) : 0]; }));
        const plan = P.autoZonePriorities(doc, cur); if (!plan) throw new ToolError("the zones' priorities could not be worked out automatically (two zones of the same net overlap in a loop)");
        const list: any[] = [];
        for (const [id, want] of plan as Map<string, number>) { const it = doc.items.get(id); if (!it || cur.get(id) === want) continue; list.push(P.replacedChange ? P.replacedChange(it, priorityNode(it.node, want)) : null); }
        if (!list.length) { if (e.if_needed === true) break; throw new ToolError("the zones already have those priorities"); }
        env.lines.push({ kind: "modify", text: `Automatic zone priorities: ${list.length} zone${list.length === 1 ? "" : "s"}`, ids: take(env, list, e.op) }); break;
      }
      const z = itemOf(doc, e.id, "id"); if (z.kind !== "zone") throw new ToolError(`${e.id} is not a zone`);
      let list: any[];
      if (e.priority !== undefined) { const v = num(e.priority, "priority"); if (v < 0 || v % 1) throw new ToolError("priority is a whole number, 0 or more"); list = [P.replacedChange(z, priorityNode(z.node, v))]; }
      else { const how = String(e.how || ""); if (!["raise", "lower", "top", "bottom"].includes(how)) throw new ToolError("give priority (a number), how (raise, lower, top or bottom) or auto: true"); list = P.zonePriorityChanges(doc, [z.id], how); }
      if (!list.length || list.every((c: any) => { const it = doc.items.get(c.id); return it && c.sexpr === P.wrapBoard(it.node); })) { if (e.if_needed === true) break; throw new ToolError("the zone's priority would not change (no overlapping zone to pass, or already there)"); }
      env.lines.push({ kind: "modify", text: `Zone priority: ${e.priority !== undefined ? `set to ${e.priority}` : e.how}`, ids: take(env, list, e.op) });
      break;
    }
    case "reannotate": {
      // Tools > Geographical Reannotate: footprints renumbered by where they sit on each side
      const DIRS = ["top_left_across", "top_right_across", "bottom_left_across", "bottom_right_across", "top_left_down", "bottom_left_up", "top_right_down", "bottom_right_up"];
      const sortCode = typeof e.sort === "number" ? e.sort : e.sort === undefined ? 0 : DIRS.indexOf(String(e.sort));
      if (!(sortCode >= 0 && sortCode < 8)) throw new ToolError(`sort is one of ${DIRS.join(", ")}`);
      const scope = e.scope === undefined ? (Array.isArray(e.refs) ? "selection" : "all") : String(e.scope);
      if (!["all", "front", "back", "selection"].includes(scope)) throw new ToolError("scope is all, front, back or selection (with refs)");
      const selected = Array.isArray(e.refs) ? new Set<string>(e.refs.map((r: unknown) => fpByRef(doc, String(r)).id)) : null;
      const plan = P.geographicalReannotate(doc, { sortCode, useFootprintLocation: e.by !== "reference", grid: typeof e.grid === "number" && e.grid > 0 ? e.grid : 1.27, scope, selected,
        excludeLocked: e.exclude_locked === true, exclude: typeof e.exclude === "string" ? e.exclude : Array.isArray(e.exclude) ? e.exclude.join(" ") : "",
        frontStart: e.front_start === undefined ? "1" : String(e.front_start), backStart: e.back_start === undefined ? "" : String(e.back_start), frontPrefix: String(e.front_prefix || ""), backPrefix: String(e.back_prefix || ""),
        removeFrontPrefix: e.remove_front_prefix === true, removeBackPrefix: e.remove_back_prefix === true, fmt: (mm: number) => `${fmt(mm)} mm`, suffixes: null, suffixMode: false });
      if (plan.bad.length && e.anyway !== true) throw new ToolError(`${plan.bad.length} footprint${plan.bad.length === 1 ? " has" : "s have"} an empty or invalid reference (${plan.bad.slice(0, 6).map((b: any) => b.ref || b.fpid).join(", ")}); fix them first, or pass anyway: true`);
      if (!plan.changes.length) { if (e.if_needed === true) break; throw new ToolError("every footprint already has the reference that order gives it"); }
      const ids = take(env, plan.changes, e.op);
      env.lines.push({ kind: "modify", text: `Geographical reannotate: ${plan.renames.length} footprint${plan.renames.length === 1 ? "" : "s"} renamed (${plan.renames.slice(0, 4).map((r: any) => `${r.from} → ${r.to}`).join(", ")}${plan.renames.length > 4 ? ", ..." : ""})`, ids });
      env.details.push({ reannotate: { renamed: plan.renames.map((r: any) => ({ from: r.from, to: r.to })), report: plan.report.filter((l: any) => l.severity !== "info").map((l: any) => l.text).slice(0, 40),
        schematic_edits: plan.renames.map((r: any) => ({ op: "set_field", ref: r.from, field: "Reference", value: r.to })),
        note: "KiCad: PCB annotation changes should be synchronized with schematic using \"Update Schematic from PCB\". Apply schematic_edits to each schematic sheet that holds these symbols, in one call per sheet, so the next update_from_schematic keeps the new references." } });
      break;
    }
    case "repeat_layout": case "rule_areas": case "apply_block_layout": {
      // the plan was worked out before the proposal (the topology match is a long job): see prepareBoardOp
      const plan = e.__mc; if (!plan) throw new ToolError("the multichannel tool did not run");
      if (plan.error) throw new ToolError(plan.error);
      if (!plan.changes.length) { if (e.if_needed === true) { env.details.push({ [e.op]: plan.report }); break; } throw new ToolError(plan.empty || "nothing would change"); }
      const ids = take(env, plan.changes, e.op);
      env.lines.push({ kind: e.op === "rule_areas" ? "add" : "modify", text: plan.text, ids });
      env.details.push({ [e.op]: plan.report });
      break;
    }
    case "edit_tuning": {
      // a tuning pattern's properties (target length or skew, amplitudes, spacing, corners), re-tuned as the editor does on Edit Tuning Pattern
      const gens: any[] = e.all === true ? [...doc.items.values()].filter((it: any) => P.isTuningPattern(it)) : [itemOf(doc, e.id, "id")];
      if (!gens.length) throw new ToolError("the board has no tuning patterns");
      const { ctx } = scratchCtx(doc); let list: any[] = []; const done: unknown[] = [];
      for (const gen of gens) {
        if (!P.isTuningPattern(gen)) throw new ToolError(`${gen.id} is not a tuning pattern (get_items kinds ["generated"] lists them)`);
        const node = k.cloneNode(gen.node);
        const set = (key: string, v: unknown) => { const i = node.findIndex((c: any, j: number) => j > 0 && Array.isArray(c) && c[0] === key); const val = [key, v]; if (i > 0) node[i] = val; else node.splice(node.length - 1, 0, val); };
        const mm = (key: string, field: string) => { if (e[field] === undefined) return; const v = num(e[field], field); if (v < 0) throw new ToolError(`${field} is in mm`); set(key, r4(v)); };
        mm("target_length", "target_length"); mm("target_length_min", "target_length_min"); mm("target_length_max", "target_length_max");
        if (typeof e.target_length === "number" && e.target_length_min === undefined && e.tolerance !== undefined) { set("target_length_min", r4(e.target_length - num(e.tolerance, "tolerance"))); set("target_length_max", r4(e.target_length + num(e.tolerance, "tolerance"))); }
        mm("target_skew", "target_skew"); mm("target_skew_min", "target_skew_min"); mm("target_skew_max", "target_skew_max");
        mm("min_amplitude", "min_amplitude"); mm("max_amplitude", "max_amplitude"); mm("min_spacing", "spacing");
        if (e.corner_radius_percent !== undefined) set("corner_radius_percent", num(e.corner_radius_percent, "corner_radius_percent"));
        for (const [key, field] of [["rounded", "rounded"], ["single_sided", "single_sided"], ["override_custom_rules", "override_custom_rules"]]) if (typeof e[field] === "boolean") set(key, e[field] ? "yes" : "no");
        if (e.side !== undefined) { if (!["left", "right", "default"].includes(e.side)) throw new ToolError("side is left, right or default"); set("initial_side", e.side); }
        const ch = P.regenerateTuningChanges(ctx, { id: gen.id, kind: gen.kind, node });
        if (!ch.length) continue;
        list = list.concat(ch);
        const mine = ch.find((c: any) => c.id === gen.id); const tree = mine && mine.sexpr ? k.parse(mine.sexpr) : null;
        const after = tree ? (tree[0] === "generated" ? tree : (tree as any[]).find((x: any) => Array.isArray(x) && x[0] === "generated")) : null;
        const info = P.tuningPatternInfo({ node: after || node });
        done.push({ id: gen.id, net: info.netName, mode: info.mode, status: info.status, length_mm: info.tuningLength });
      }
      if (!list.length) throw new ToolError("the pattern's base line could not be found, so it cannot be re-tuned");
      env.lines.push({ kind: "modify", text: `Edit tuning pattern${gens.length === 1 ? "" : "s"}: ${gens.length} re-tuned`, ids: take(env, list, e.op) });
      env.details.push({ edit_tuning: done });
      break;
    }
    case "add_table": {
      // Place > Add Drill Chart / Add Stackup Table: a generated table on a documentation layer, kept up to date by the board
      const kind = e.kind === "drill_chart" || e.kind === "drill" ? "drill_chart" : e.kind === "stackup" || e.kind === "stackup_table" ? "stackup_table" : null;
      if (!kind) throw new ToolError("kind is drill_chart or stackup");
      const DM = k.drillModel; if (!DM) throw new ToolError("the drill model is not loaded in this editor");
      const layers = ["Dwgs.User", "Cmts.User", "Eco1.User", "Eco2.User", "User.1", "User.2", "User.3", "User.4", "User.5", "User.6", "User.7", "User.8", "User.9"];
      const layer = typeof e.layer === "string" ? e.layer : layers.find((l) => DM.isDocumentationLayer(l) && doc.layers.has(l));
      if (!layer || !doc.layers.has(layer) || !DM.isDocumentationLayer(layer)) throw new ToolError(`no documentation layer${typeof e.layer === "string" ? " " + e.layer : ""} is enabled to hold a ${kind === "drill_chart" ? "drill chart" : "stackup table"}`);
      const refresh = { profile: DM.cloneProfile(DM.boardProfile(doc)) };
      let node = DM.newGeneratedNode(kind, layer, k.newUuid(), kind === "stackup_table" ? (e.units === "inch" || e.units === "mils" ? e.units : "mm") : "mm");
      node = DM.rebuildGenerated(doc, node, refresh);
      k.shiftTable(node, num(e.x === undefined ? 0 : e.x, "x"), num(e.y === undefined ? 0 : e.y, "y"));
      const sc = scratchOf(doc); const c = P.addedChange(sc, node); const list = [c];
      if (JSON.stringify(refresh.profile) !== JSON.stringify(DM.boardProfile(doc))) list.push(DM.profileChange(doc, refresh.profile));
      env.lines.push({ kind: "add", text: `${kind === "drill_chart" ? "Drill chart" : "Stackup table"} on ${layer} at (${fmt(e.x || 0)}, ${fmt(e.y || 0)})`, ids: take(env, list, e.op) });
      break;
    }
    case "match_properties": {
      // Edit > Match Properties: the source's layer, line width, fill, solder mask and font (or the properties named) copied onto the targets
      const src = itemOf(doc, e.source, "source");
      const targets: any[] = (Array.isArray(e.targets) ? e.targets : []).map((t: unknown) => itemOf(doc, t, "targets")); if (!targets.length) throw new ToolError("targets is a list of item ids (or references)");
      const want = new Set<string>(Array.isArray(e.properties) && e.properties.length ? e.properties.map(String) : ["layer", "width", "fill", "soldermask", "font"]);
      const bad = [...want].filter((p) => !MATCH_KEYS[p]); if (bad.length) throw new ToolError(`properties are ${Object.keys(MATCH_KEYS).join(", ")}`);
      const list: any[] = []; const said: string[] = [];
      for (const t of targets) {
        if (t.id === src.id) continue;
        const node = k.cloneNode(t.node); const got: string[] = [];
        for (const p of want) if (MATCH_KEYS[p](k, src, t, node)) got.push(p);
        if (!got.length || k.serialize(node) === k.serialize(t.node)) continue;
        list.push(P.replacedChange(t, node)); said.push(`${t.ref || t.kind}: ${got.join(", ")}`);
      }
      if (!list.length) throw new ToolError("Nothing to copy.  The targets already match the source (or have none of those properties).");
      env.lines.push({ kind: "modify", text: `Match Properties from ${src.ref || src.kind}: ${said.slice(0, 4).join("; ")}${said.length > 4 ? "; ..." : ""}`, ids: take(env, list, e.op) });
      break;
    }
    default: throw new ToolError(`unknown op "${e.op}"`);
  }
}

function priorityNode(n: any[], want: number): any[] {
  const k = K(); const node = k.cloneNode(n); const p = k.kid(node, "priority");
  if (want) { if (p) p[1] = want; else { const at = k.kid(node, "connect_pads") || k.kid(node, "min_thickness"); node.splice(at ? node.indexOf(at) : node.length - 1, 0, ["priority", want]); } }
  else if (p) node.splice(node.indexOf(p), 1);
  return node;
}

// ---------------------------------------------------------------- Match Properties
const GFX = new Set(["gr_line", "gr_rect", "gr_circle", "gr_arc", "gr_poly", "gr_curve", "gr_text_box", "gr_ellipse", "gr_ellipse_arc", "fp_line", "fp_rect", "fp_circle", "fp_arc", "fp_poly"]);
const TEXTS = new Set(["gr_text", "gr_text_box", "fp_text", "property", "dimension", "table"]);
/** Copy one child (by key) from the source node onto the target node; false when either lacks it. */
function copyKid(k: any, from: any[], to: any[], key: string): boolean {
  const a = k.kid(from, key); if (!a) return false; const i = to.findIndex((c: any, j: number) => j > 0 && Array.isArray(c) && c[0] === key); if (i < 0) return false;
  to[i] = k.cloneNode(a); return true;
}
const MATCH_KEYS: Record<string, (k: any, src: any, t: any, node: any[]) => boolean> = {
  layer: (k, src, t, node) => { if (src.kind === "footprint" || t.kind === "footprint" || src.kind === "via" || t.kind === "via") return false; return copyKid(k, src.node, node, "layer"); },
  width: (k, src, t, node) => {
    const track = (n: any) => n === "segment" || n === "arc";
    if (track(src.kind) && track(t.kind)) return copyKid(k, src.node, node, "width");
    const sw = k.kid(src.node, "stroke"), tw = k.kid(node, "stroke");
    if (GFX.has(src.kind) && GFX.has(t.kind) && sw && tw) { const a = k.kid(sw, "width"), b = k.kid(tw, "width"); if (a && b) { b[1] = a[1]; return true; } }
    if (track(src.kind) && GFX.has(t.kind) && tw) { const a = k.kid(src.node, "width"), b = k.kid(tw, "width"); if (a && b) { b[1] = a[1]; return true; } }
    if (GFX.has(src.kind) && track(t.kind) && sw) { const a = k.kid(sw, "width"), b = k.kid(node, "width"); if (a && b) { b[1] = a[1]; return true; } }
    if (src.kind === "via" && t.kind === "via") { const s = copyKid(k, src.node, node, "size"); const d = copyKid(k, src.node, node, "drill"); return s || d; }
    return false;
  },
  stroke: (k, src, t, node) => GFX.has(src.kind) && GFX.has(t.kind) && copyKid(k, src.node, node, "stroke"),
  fill: (k, src, t, node) => GFX.has(src.kind) && GFX.has(t.kind) && copyKid(k, src.node, node, "fill"),
  soldermask: (k, src, t, node) => { let any = false; for (const key of ["solder_mask_margin", "tenting"]) if (k.kid(src.node, key)) { const i = node.findIndex((c: any, j: number) => j > 0 && Array.isArray(c) && c[0] === key); if (i > 0) node[i] = k.cloneNode(k.kid(src.node, key)); else continue; any = true; } return any; },
  font: (k, src, t, node) => TEXTS.has(src.kind) && TEXTS.has(t.kind) && copyKid(k, src.node, node, "effects"),
  via: (k, src, t, node) => src.kind === "via" && t.kind === "via" && ["size", "drill", "layers"].map((key) => copyKid(k, src.node, node, key)).some(Boolean),
  zone: (k, src, t, node) => src.kind === "zone" && t.kind === "zone" && ["connect_pads", "min_thickness", "fill"].map((key) => copyKid(k, src.node, node, key)).some(Boolean),
};

// ---------------------------------------------------------------- the multichannel plans (async: worked out before the proposal is built)

/** Repeat Multichannel Layout or Generate Placement Rule Areas, planned on the board as it stands. */
// ---------------------------------------------------------------- design blocks

/** The block's text, read before the synchronous pass (place_design_block on either kind of document). */
export async function prepareBlock(e: any, kind: "sch" | "pcb"): Promise<void> {
  e.__block = await loadBlockText(String(e.block || ""), kind);
}
const blockOf = (e: any): { libId: string; text: string; block: any } => { if (!e.__block) throw new ToolError("block is \"library:name\", a design block of the project's design block libraries"); return e.__block; };

/** SCH_DRAWING_TOOLS::ImportSheet (placeDesignBlock): the block's schematic pasted with its topmost, then leftmost
 *  connection point at (x, y), references re-annotated unless keep_references, in one group linked to the block. */
function placeBlockSheet(e: any, env: BoardOpEnv): void {
  const G = globalThis as any; const s = G.CollabTools && G.CollabTools.sch && G.CollabTools.sch._ ? G.CollabTools.sch : null; if (!s) throw new ToolError("the schematic tools are not loaded in this editor");
  const { libId, text, block } = blockOf(e); const parsed = s.parseClipboard(text); if (!parsed) throw new ToolError(`design block ${libId} has nothing to place in its schematic`);
  const sc = scratchOf(env.doc);
  const r = s._.pasteChanges(sc, parsed, [num(e.x, "x"), num(e.y, "y")], { pasteMode: e.keep_references === true ? "keep" : "reset", anchor: "designBlock", label: "Add Design Block",
    ...(e.group === false ? {} : { group: block.id.name, groupLibId: libId }) });
  if (!r.changes.length) throw new ToolError(`design block ${libId} placed nothing`);
  const ids = take(env, r.changes, e.op);
  env.lines.push({ kind: "add", text: `Design block ${libId} at (${fmt(e.x)}, ${fmt(e.y)}): ${r.ids.length} item${r.ids.length === 1 ? "" : "s"}`, ids });
  env.details.push({ place_design_block: { block: libId, items: r.ids.length, dropped_sheets: r.dropped && r.dropped.length ? r.dropped : undefined } });
}
/** PCB_CONTROL::AppendDesignBlock: the block's board pasted with its top-left item at (x, y), in one group linked to the block. */
function placeBlockBoard(e: any, env: BoardOpEnv): void {
  const k = K(); const P = PCB(); const { libId, text, block } = blockOf(e);
  const at = [num(e.x, "x"), num(e.y, "y")]; const opts = { annotations: e.keep_references === false ? "unique" : "keep" };
  // where the block's own reference point lands with no shift (placeBoardText: the leftmost, then topmost, top-level item)
  const probe = scratchOf(env.doc); const first = P.pasteChanges(probe, text, [0, 0], opts);
  if (!first.changes.length) throw new ToolError(`design block ${libId} has nothing to place on a board`);
  const grouped = new Set<string>(); for (const id of first.ids) { const it = probe.items.get(id); if (it && (it.kind === "group" || it.kind === "generated")) for (const m of (k.kid(it.node, "members") || []).slice(1)) grouped.add(k.str(m)); }
  let ref: number[] | null = null;
  for (const id of first.ids) { const it = probe.items.get(id); if (!it || grouped.has(id) || it.kind === "group" || it.kind === "generated") continue; const p = P.anchorOf(it); if (!ref || p[0] < ref[0] || (p[0] === ref[0] && p[1] < ref[1])) ref = p; }
  ref = ref || [0, 0];
  const sc = scratchOf(env.doc); const res = P.pasteChanges(sc, text, [at[0]! - ref[0]!, at[1]! - ref[1]!], opts);
  const changes = res.changes.slice(); const members: string[] = (res.select || res.ids).slice();
  if (e.group !== false && members.length >= 2) changes.push(P.addedChange(sc, ["group", block.id.name, ["uuid", k.newUuid()], ["lib_id", libId], ["members", ...members]]));
  const ids = take(env, changes, e.op);
  env.lines.push({ kind: "add", text: `Design block ${libId} at (${fmt(at[0]!)}, ${fmt(at[1]!)}): ${res.ids.length} item${res.ids.length === 1 ? "" : "s"}`, ids });
  env.details.push({ place_design_block: { block: libId, items: res.ids.length, layers_dropped: res.pruned ? true : undefined } });
}

export async function prepareBoardOp(e: any, doc: any): Promise<void> {
  if (e.op !== "repeat_layout" && e.op !== "rule_areas" && e.op !== "apply_block_layout") return;
  const k = K(); const P = PCB(); const M = P && P.multichannel; if (!M) { e.__mc = { error: "the multichannel tools are not loaded in this editor" }; return; }
  if (e.op === "apply_block_layout") { await planBlockLayout(e, doc); return; }
  const mc = new M.Multichannel(doc); const areaName = (z: any) => { const n = z && k.kid(z, "name"); return n ? k.str(n[1]) : ""; };
  if (e.op === "rule_areas") {
    mc.generatePotentialRuleAreas();
    if (mc.areas.length <= 1) { e.__mc = { error: "Cannot auto-generate any placement areas because the schematic has only one or no hierarchical sheets, groups, or component classes." }; return; }
    const by = e.by === "component_class" || e.by === "class" ? "component_class" : e.by === "group" ? "group" : e.by === undefined || e.by === "sheet" ? "sheetname" : null;
    if (!by) { e.__mc = { error: "by is sheet, component_class or group" }; return; }
    const only = Array.isArray(e.sources) ? new Set(e.sources.map(String)) : null;
    for (const a of mc.areas) { const name = a.sourceType === "sheetname" ? a.sheetPath : a.sourceType === "component_class" ? a.componentClass : a.groupName; a.generateEnabled = a.sourceType === by && (!only || only.has(name) || only.has(a.sheetName)); }
    mc.replaceExisting = e.replace === true; mc.options.groupItems = e.group_items === true;
    const changes = mc.autogenerateRuleAreas();
    const made = mc.areas.filter((a: any) => a.generateEnabled).map((a: any) => a.sourceType === "sheetname" ? a.sheetPath : a.sourceType === "component_class" ? a.componentClass : a.groupName);
    e.__mc = { changes, text: `Generate placement rule areas by ${by === "sheetname" ? "sheet" : by}: ${made.join(", ")}`, report: { areas: made, available: mc.areas.map((a: any) => ({ by: a.sourceType === "sheetname" ? "sheet" : a.sourceType, source: a.sourceType === "sheetname" ? a.sheetPath : a.sourceType === "component_class" ? a.componentClass : a.groupName })) },
      empty: "no rule area would be made (they exist already: replace: true remakes them)" };
    return;
  }
  // repeat_layout: from a reference rule area (from: its id or name), or from the footprints of one channel (refs)
  const quiet = () => undefined;
  const ruleAreas = [...doc.items.values()].filter((it: any) => it.kind === "zone" && M.isRuleArea(it.node) && M.placementOf(it.node).enabled);
  if (Array.isArray(e.refs) && e.refs.length) {
    const ids: string[] = e.refs.map((r: unknown) => { const hit = findByRef(doc, String(r)).find((it: any) => it.kind === "footprint"); if (!hit) throw new ToolError(`no footprint ${r} on the board`); return hit.id; });
    if (!(await mc.startRepeatFromSelection(ids, quiet))) { e.__mc = { error: "those footprints form no circuit that repeats elsewhere on the board" }; return; }
  } else {
    const from = typeof e.from === "string" ? ruleAreas.find((z: any) => z.id === e.from || areaName(z.node) === e.from || M.placementOf(z.node).source === e.from) : ruleAreas.length === 1 ? ruleAreas[0] : null;
    if (!from) { e.__mc = { error: `give from: the reference placement rule area (${ruleAreas.map((z: any) => areaName(z.node) || z.id).join(", ") || "the board has none; make them with rule_areas"}), or refs: the footprints of one channel` }; return; }
    const r = await mc.startFromRuleArea(from.id, quiet);
    if (r === "none") { e.__mc = { error: "No Rule Areas to repeat layout to have been found." }; return; }
  }
  const o = mc.options;
  if (typeof e.copy_placement === "boolean") o.copyPlacement = e.copy_placement;
  if (typeof e.copy_routing === "boolean") o.copyRouting = e.copy_routing;
  if (typeof e.connected_routing_only === "boolean") o.connectedRoutingOnly = e.connected_routing_only;
  if (typeof e.copy_other_items === "boolean") o.copyOtherItems = e.copy_other_items;
  if (typeof e.group_items === "boolean") o.groupItems = e.group_items;
  if (typeof e.include_locked === "boolean") o.includeLockedItems = e.include_locked;
  if (typeof e.link === "boolean") mc.linkAreas = e.link;
  if (typeof e.anchor === "string" && mc.refRA) { const a = mc.refRA.components.find((fp: any) => fp.ref === e.anchor); if (a) o.anchor = a.id; }
  const only = Array.isArray(e.targets) ? new Set(e.targets.map(String)) : null;
  const rows: unknown[] = [];
  for (const [ra, c] of mc.compat as Map<any, any>) {
    const name = ra.zone ? areaName(ra.zone) : (ra.components || []).map((f: any) => f.ref).join(",");
    const source = ra.zone ? M.placementOf(ra.zone).source : "";
    if (only && !only.has(name) && !only.has(source) && !(ra.zoneId && only.has(ra.zoneId))) c.doCopy = false;
    rows.push({ target: name, id: ra.zoneId || undefined, ok: c.isOk, copy: c.doCopy, status: c.errorMsg || undefined, mismatch: c.mismatchReasons && c.mismatchReasons.length ? c.mismatchReasons.slice(0, 6) : undefined });
  }
  let changes: any[], text: string;
  if (mc.fromSelection) { const res = mc.applySelectionRepeat(); changes = res ? res.changes : []; text = `Repeat layout: ${res ? res.created : 0} channel${res && res.created === 1 ? "" : "s"} made from ${e.refs.join(", ")}`; }
  else { const res = mc.repeatToRuleAreas(); changes = res.changes; text = `Repeat layout: copied to ${res.copied} rule area${res.copied === 1 ? "" : "s"}`; }
  e.__mc = { changes, text, report: { targets: rows, options: { copy_placement: o.copyPlacement, copy_routing: o.copyRouting, connected_routing_only: o.connectedRoutingOnly, copy_other_items: o.copyOtherItems, group_items: o.groupItems, include_locked: o.includeLockedItems, link: mc.linkAreas } },
    empty: "no target channel matches the reference (see targets: each one's status says why)" };
}

/** apply_block_layout: Apply Design Block Layout (MULTICHANNEL_TOOL::applyDesignBlockLayout) on one group linked to a
 *  design block, or on footprints (refs) that are one instance of the block's circuit, which are grouped and linked
 *  first.  The block's board layout (placement, tracks, vias, zones) is copied onto them, matched by topology. */
async function planBlockLayout(e: any, doc: any): Promise<void> {
  const k = K(); const P = PCB(); const M = P.multichannel;
  const { ctx, taken } = scratchCtx(doc); const sc = ctx.doc;
  const libOf = (n: any): string => { const c = k.kid(n, "lib_id"); return c ? k.str(c[1]) : ""; };
  let grp: any = null; let libId = typeof e.block === "string" ? e.block.trim() : "";
  if (typeof e.group === "string" && e.group) {
    grp = [...sc.items.values()].find((it: any) => it.kind === "group" && (it.id === e.group || k.str(it.node[1]) === e.group)) || null;
    if (!grp) { e.__mc = { error: `no group ${e.group} on the board (get_items kinds ["group"] lists them)` }; return; }
  } else if (Array.isArray(e.refs) && e.refs.length) {
    if (!libId) { e.__mc = { error: "block is \"library:name\": the design block whose layout the footprints take" }; return; }
    const ids: string[] = e.refs.map((r: unknown) => fpByRef(sc, String(r)).id);
    for (const it of sc.items.values()) if ((it as any).kind === "group" && ((k.kid((it as any).node, "members") || []) as any[]).slice(1).some((m: any) => ids.includes(k.str(m)))) { e.__mc = { error: `${e.refs.join(", ")} are already in group ${k.str((it as any).node[1]) || (it as any).id}: pass group instead of refs` }; return; }
    const g = P.addedChange(sc, ["group", libId.split(":").slice(1).join(":") || libId, ["uuid", k.newUuid()], ["lib_id", libId], ["members", ...ids]]);
    ctx.commit([g]); grp = sc.items.get(g.id);
  } else {
    const linked = [...sc.items.values()].filter((it: any) => it.kind === "group" && libOf(it.node));
    if (linked.length !== 1) { e.__mc = { error: linked.length ? `give group: one of ${linked.map((g: any) => `${k.str(g.node[1]) || g.id} (${libOf(g.node)})`).join(", ")}` : "the board has no group linked to a design block: give refs and block" }; return; }
    grp = linked[0];
  }
  if (!libId) libId = libOf(grp.node);
  if (!libId) { e.__mc = { error: "the group is not linked to a design block: pass block \"library:name\"" }; return; }
  if (!libOf(grp.node)) { const n = k.cloneNode(grp.node); n.splice(2, 0, ["lib_id", libId]); ctx.commit([P.replacedChange(grp, n)]); grp = sc.items.get(grp.id); }
  let text: string; try { text = (await loadBlockText(libId, "pcb")).text; } catch (err) { e.__mc = { error: (err as Error).message }; return; }
  const st = new M.Stage(sc), mc = new M.Multichannel(sc);
  const r = mc.applyDesignBlockToGroup(st, grp, text);
  if (!r.ok) { e.__mc = { error: `the layout of ${libId} could not be applied: ${r.error}` }; return; }
  ctx.commit(st.changes());
  const changes = taken();
  e.__mc = { changes, text: `Apply the board layout of design block ${libId} to ${k.str(grp.node[1]) || "the group"}`, report: { block: libId, group: grp.id, items: changes.length, netless: r.netless || undefined,
    note: "The footprints now sit as the block lays them out, with its tracks, vias and zones on their nets; move the group with a move edit (id: the group) to put it in place." }, empty: "nothing would change" };
}
