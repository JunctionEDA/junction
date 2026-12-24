// pcb-tools/assign-net.ts — Route > Assign Net by Clicking (a request from Altium switchers): take a net from a pad,
// track, via or zone (or from the selection), then click tracks, vias, zones and copper shapes to put them on it,
// one undo step per click, until Escape.  Also "Assign Net to Selection" through the same change (the MCP op set_net).
import type { BoardDoc, NetRef, PcbChange, PcbCtx, Pt } from "./types";
import { replacedChange } from "./changes";
import { netNode, netOf, netStyle } from "./nets";
import { netUnder } from "./route-geom";
import { pickInteractively } from "./dom";
import { K, S } from "./state";
import { clone } from "./util";

/** Board items whose net the tool may set: tracks, arcs, vias, zones and shapes on a copper layer. */
export function takesNet(it: KItem | null | undefined): boolean {
  if (!it) return false;
  if (it.kind === "segment" || it.kind === "arc" || it.kind === "via") return true;
  if (it.kind === "zone") { const ko = K.kid(it.node, "keepout"); return !ko; }   // a rule area has no net
  if (/^gr_(line|arc|rect|circle|poly|curve)$/.test(it.kind)) { const l = K.kid(it.node, "layer"); return !!l && /\.Cu$/.test(K.str(l[1])); }
  return false;
}
/** The board's net by name (or code): null when the board has no such net. */
export function boardNetByName(doc: BoardDoc, name: string): NetRef | null {
  if (name === "") return { code: 0, name: "" };
  const nets = (doc as BoardDoc & { nets?: Map<number, string> | null }).nets;
  if (nets) for (const [c, n] of nets) if (n === name) return { code: Number(c), name };
  for (const it of doc.items.values()) {   // a by-name board without a net table: any item already on it
    if (it.kind === "footprint") { for (const p of K.kids(it.node, "pad")) { const n = netOf(p); if (n.name === name) return n; } }
    else { const n = netOf(it.node); if (n.name === name) return n; }
  }
  return null;
}
/** The node on the net: its (net …) in the board's form, a zone's (net_name …) too. */
export function withNet(doc: BoardDoc, it: KItem, net: NetRef): SNode {
  const node = clone(it.node) as SNode; const nn = netNode(doc, net);
  const i = node.findIndex((c) => Array.isArray(c) && c[0] === "net");
  if (i >= 0) node[i] = nn;
  else { const li = node.findIndex((c) => Array.isArray(c) && (c[0] === "layer" || c[0] === "layers")); node.splice(li >= 0 ? li + 1 : node.length, 0, nn); }
  if (it.kind === "zone") { const j = node.findIndex((c) => Array.isArray(c) && c[0] === "net_name"); if (j >= 0) node[j] = ["net_name", net.name]; }
  return node;
}
/**
 * A new item's (net …) as the board writes it: an item written by hand (the MCP op add_item, the harness's zone) may
 * name its net, (net "GND"), on a board that numbers them, or carry a code with a zone's (net_name …); without this the
 * board reads it as no net (a zone then fills as an unconnected pour and the rules check treats it as netless).
 * Returns the node in the board's form, or an error naming a net the board does not have.
 */
export function normalizeNet(doc: BoardDoc, node: SNode): { node: SNode } | { error: string } {
  const kind = String(node[0]); const n = K.kid(node, "net"); if (!n || !takesNet({ kind, node } as KItem)) return { node };
  const nameNode = K.kid(node, "net_name");
  const nets = (doc as BoardDoc & { nets?: Map<number, string> | null }).nets;
  let want: NetRef | null;
  if (typeof n[1] === "number") {
    const named = nameNode ? K.str(nameNode[1]) : n.length > 2 ? K.str(n[2]) : null;
    if (named !== null && named !== "") want = boardNetByName(doc, named);
    else if (n[1] === 0) want = { code: 0, name: "" };
    else want = nets && nets.has(n[1]) ? { code: n[1], name: String(nets.get(n[1])) } : null;
    if (!want) return { error: `the board has no net ${named || n[1]} (list_nets lists them)` };
  } else {
    const name = K.str(n[1]); want = boardNetByName(doc, name);
    if (!want) { if (netStyle(doc) === "name") return { node }; return { error: `the board has no net named ${name} (list_nets lists them)` }; }   // a by-name board takes a new net as written
  }
  const out = withNet(doc, { kind, node } as KItem, want);
  // a numbered board's zone carries its net's name beside the code (KiCad 9's (net_name …))
  if (kind === "zone" && netStyle(doc) === "code" && !K.kid(out, "net_name")) { const i = out.findIndex((c) => Array.isArray(c) && c[0] === "net"); out.splice(i + 1, 0, ["net_name", want.name]); }
  return { node: out };
}
/** The changes putting the items on the net (those already on it, or that cannot take a net, are skipped). */
export function assignNetChanges(doc: BoardDoc, ids: Iterable<string>, net: NetRef): PcbChange[] {
  const out: PcbChange[] = [];
  for (const id of ids) {
    const it = doc.items.get(id); if (!takesNet(it)) continue;
    const was = netOf(it!.node);
    const resolved = (n: NetRef) => n.name || ((doc as BoardDoc & { nets?: Map<number, string> | null }).nets?.get(n.code) ?? "");
    if (resolved(was) === resolved(net) && (net.name !== "" || was.code === net.code)) continue;
    out.push(replacedChange(it!, withNet(doc, it!, net)) as PcbChange);
  }
  return out;
}

/** The net the selection agrees on (a selected pad, track, via or zone), or null. */
function selectionNet(ctx: PcbCtx): NetRef | null {
  const sel = S.sel ? Array.from(S.sel as Set<string>) : []; let net: NetRef | null = null;
  for (const id of sel) { const it = ctx.doc.items.get(id); if (!it || it.kind === "footprint") continue; const n = netOf(it.node); if (!(n.name || n.code > 0)) continue; if (net && (net.name || net.code) !== (n.name || n.code)) return null; net = n; }
  return net;
}
const nameOf = (doc: BoardDoc, n: NetRef) => n.name || (doc as BoardDoc & { nets?: Map<number, string> | null }).nets?.get(n.code) || `net ${n.code}`;

/**
 * The interactive tool: the net comes from the selection, or from the next click (a pad, track, via or zone under
 * the cursor); then every click on a track, via, zone or copper shape puts it on that net, until Escape.
 */
export function assignNetTool(ctx: PcbCtx, net?: NetRef | null): boolean {
  const start = (n: NetRef) => {
    const name = nameOf(ctx.doc, n); S.assignNet = n;
    const again = () => pickInteractively(ctx, "item", `Click tracks, vias, zones or copper shapes to put them on ${name} (Esc to stop)`, (res, at) => {
      if (!res || Array.isArray(res)) { S.assignNet = null; ctx.requestRender(); return; }   // Escape
      const ch = assignNetChanges(ctx.doc, [res.id], n);
      if (ch.length) ctx.commit(ch, `Assign Net ${name}`);
      else if (at) ctx.toast(takesNet(res) ? `Already on ${name}` : "Only tracks, vias, zones and copper shapes take a net here", 2000);
      again();
    }, takesNet);
    again(); ctx.requestRender();
  };
  const n = net || selectionNet(ctx);
  if (n) { start(n); return true; }
  pickInteractively(ctx, "point", "Click a pad, track, via or zone to take its net", (res) => {
    if (!res || !Array.isArray(res)) return;
    const p = res as Pt; const got = netUnder(ctx.doc, p[0], p[1], null);
    if (!got || !(got.name || got.code > 0)) { ctx.toast("Nothing with a net there", 2500); assignNetTool(ctx, null); return; }
    start(got);
  });
  return true;
}

export const assignNetApi = { takesNet, assignNetChanges, boardNetByName, withNet, normalizeNet };
