// system/check.ts — the connectivity of a system across its boards, and the system checks.
//
// Every board keeps its own nets.  A link joins two board connectors pin by pin (its mapping says which pin meets
// which); a harness joins board connectors through its wires.  `analyseSystem` follows those joins to the SYSTEM
// NETS (the nets that are one conductor across the boards: SDA on the main board, I2C_SDA on the sensor board) and
// checks them, as Altium's multi-board Connection Manager and Cadence's system connectivity do:
//
//   board_missing, connector_missing, harness_missing     a link or harness names something that is not there
//   pin_count                 the two connectors of a link have different pin counts
//   connector_reused          one board connector in two links (or a link and a harness)
//   pin_unmatched             a pin with a net meets no pin on the other side
//   net_mismatch              the two pins carry nets of different names (they become one system net)
//   one_sided                 a net on one side meets a pin with no net on the other
//   power_short               a system net joins ground to a supply, or two supplies of different voltages
//   harness_pins, harness_signal   a harness connector's pin count differs from the board connector it plugs
//                             into, or a wire's signal name differs from the board's net
//   not_mated                 a link's connectors do not meet where the boards are placed (off in the plane, or
//                             not facing each other)
//   collision                 parts or boards of two boards in each other (Check Collisions)
//   unlinked_connector        a board connector with nets that nothing in the system plugs into (info)
//
// A message somebody waived (a `waiver` item with its key) is kept but marked.  Pure.
import type { ItemDoc } from "../../../shared/itemdoc/itemdoc";
import { partOf, type BoardFacts, type PartFact } from "./boards";
import { boardBodies, collisions, linkFit, type Body } from "./space";
import { boardsOf, connectorsOf, harnessesOf, linksOf, matePin, str, waiversOf, wiresOf, type SystemBoard, type SystemLink } from "./format";

export type Severity = "error" | "warning" | "info";
export interface SystemMessage {
  severity: Severity; code: string; text: string;
  /** stable: what a waiver names */
  key: string;
  board?: string; ref?: string; pin?: string; link?: string; harness?: string; net?: string;
  at?: [number, number];
  waived?: boolean;
}
export interface SystemNetMember { board: string; boardName: string; net: string }
export interface SystemNet { name: string; members: SystemNetMember[]; aliases: string[]; boards: number; pins: { board: string; ref: string; pin: string }[]; wires: string[] }
export interface LinkRow { pinA: string; netA: string; pinB: string; netB: string; state: "ok" | "mismatch" | "one_sided" | "unmatched" | "empty" }
export interface LinkReport { id: string; name: string; a: string; b: string; rows: LinkRow[]; offset?: number; facing?: boolean; gap?: number }
export interface SystemReport {
  messages: SystemMessage[];
  nets: SystemNet[];
  links: LinkReport[];
  errors: number; warnings: number; infos: number; waived: number;
}

export interface SystemInputs {
  /** each system board's facts by its board document id (null: could not be read) */
  boards: Map<string, BoardFacts | null>;
  /** each system harness's document by its document id (null: could not be read) */
  harnesses: Map<string, ItemDoc | null>;
  /** leave the collision check out (a quick connectivity pass) */
  noCollisions?: boolean;
}

// ---------------------------------------------------------------- what a net name says

const bare = (n: string): string => n.replace(/^.*\//, "").replace(/^Net-\(|\)$/g, "");
export const isGround = (n: string): boolean => /^(a|d|p|s|c)?gnd\w*$|^v(ss|ee)\w*$|^0v$|^ground$|^earth$|^chassis$/i.test(bare(n));
/** A supply net's voltage ("+3V3" → 3.3, "5V" → 5, "VCC_1V8" → 1.8), NaN for a supply without one, null for a signal. */
export function supplyVoltage(n: string): number | null {
  const b = bare(n);
  const m = /(?:^|[_+\-])(\d+)V(\d*)(?:$|[_\-])/i.exec(b) || /^\+?(\d+)V(\d*)$/i.exec(b) || /^\+(\d+)(?:\.(\d+))?V?$/i.exec(b);
  if (m) return Number(m[1] + (m[2] ? "." + m[2] : ""));
  if (/^\+|^v(cc|dd|in|bat|bus|sys|usb|cc_|dd_|aa|io|ref|pp|mot|led|raw)|^vbat|^vbus|^vin|^pwr|^vdd/i.test(b) && !isGround(b)) return NaN;
  return null;
}
const isSupply = (n: string): boolean => supplyVoltage(n) !== null;

class Union {
  private p = new Map<string, string>();
  find(a: string): string { let r = this.p.get(a) ?? a; if (r !== a) { r = this.find(r); this.p.set(a, r); } else if (!this.p.has(a)) this.p.set(a, a); return r; }
  join(a: string, b: string): void { const ra = this.find(a), rb = this.find(b); if (ra !== rb) this.p.set(ra, rb); }
}

/** The system node of a board pin: its net, or the pin itself when it has none. */
const pinNode = (doc: string, ref: string, pin: string, net: string): string => (net ? `n|${doc}|${net}` : `p|${doc}|${ref}|${pin}`);

export function analyseSystem(sys: ItemDoc, inp: SystemInputs): SystemReport {
  const msgs: SystemMessage[] = [];
  const add = (m: Omit<SystemMessage, "key"> & { key?: string }) => msgs.push({ ...m, key: m.key || `${m.code}:${m.link || m.harness || ""}:${m.board || ""}:${m.ref || ""}:${m.pin || ""}:${m.net || ""}` });
  const boards = boardsOf(sys), links = linksOf(sys), harnesses = harnessesOf(sys);
  const byId = new Map(boards.map((b) => [b.id, b]));
  const byDoc = new Map(boards.map((b) => [b.docId, b]));
  const facts = (b: SystemBoard | undefined): BoardFacts | null => (b ? inp.boards.get(b.docId) || null : null);
  const nameOf = (b: SystemBoard | undefined): string => (b ? b.name || b.path || b.docId : "?");
  for (const b of boards) if (!facts(b)) add({ severity: "error", code: "board_missing", text: `${nameOf(b)}: the board could not be read (was it deleted or renamed?).`, board: b.id });

  const u = new Union();
  const pinsOfNode = new Map<string, { board: string; ref: string; pin: string }[]>();
  const wiresOfNode = new Map<string, string[]>();
  const used = new Map<string, string>();   // "doc|ref" → what plugs into it
  const claim = (doc: string, ref: string, by: string, ctx: Partial<SystemMessage>) => {
    const k = `${doc}|${ref}`; const was = used.get(k);
    if (was && was !== by) add({ severity: "error", code: "connector_reused", text: `${ref} on ${nameOf(byDoc.get(doc))} is used by both ${was} and ${by}.`, board: byDoc.get(doc)?.id, ref, ...ctx });
    else used.set(k, by);
  };
  const touch = (node: string, board: string, ref: string, pin: string) => { u.find(node); const l = pinsOfNode.get(node) || []; l.push({ board, ref, pin }); pinsOfNode.set(node, l); };
  // every named net of every board is a node, so a net nothing links still shows (on its own board)
  for (const b of boards) { const f = facts(b); if (f) for (const n of f.nets) u.find(`n|${b.docId}|${n}`); }

  // ---------------------------------------------------------------- links
  const linkReports: LinkReport[] = [];
  const mated = new Set<string>();   // body pairs a link mates: not collisions
  for (const l of links) {
    const ba = byId.get(str(l.a && l.a.board)), bb = byId.get(str(l.b && l.b.board));
    const name = l.name || l.id;
    const rep: LinkReport = { id: l.id, name, a: `${nameOf(ba)} ${str(l.a && l.a.ref)}`, b: `${nameOf(bb)} ${str(l.b && l.b.ref)}`, rows: [] };
    linkReports.push(rep);
    if (!ba || !bb) { add({ severity: "error", code: "board_missing", text: `${name}: a board of the link is not in the system.`, link: l.id }); continue; }
    const fa = facts(ba), fb = facts(bb); if (!fa || !fb) continue;
    const pa = partOf(fa, l.a.ref), pb = partOf(fb, l.b.ref);
    if (!pa) add({ severity: "error", code: "connector_missing", text: `${name}: ${nameOf(ba)} has no part ${l.a.ref}.`, link: l.id, board: ba.id, ref: l.a.ref });
    if (!pb) add({ severity: "error", code: "connector_missing", text: `${name}: ${nameOf(bb)} has no part ${l.b.ref}.`, link: l.id, board: bb.id, ref: l.b.ref });
    if (!pa || !pb) continue;
    claim(ba.docId, pa.ref, name, { link: l.id }); claim(bb.docId, pb.ref, name, { link: l.id });
    for (const [p, b] of [[pa, ba], [pb, bb]] as [PartFact, SystemBoard][])
      if (!p.connector) add({ severity: "warning", code: "not_connector", text: `${name}: ${p.ref} on ${nameOf(b)} does not look like a connector (${p.lib || p.value}).`, link: l.id, board: b.id, ref: p.ref });
    if (l.mapping !== "custom" && pa.pins.length !== pb.pins.length)
      add({ severity: "error", code: "pin_count", text: `${name}: ${pa.ref} has ${pa.pins.length} pins and ${pb.ref} has ${pb.pins.length}.`, link: l.id });
    const count = Math.max(pa.pins.length, pb.pins.length);
    const bPins = new Map(pb.pins.map((p) => [p.pin, p])); const metB = new Set<string>();
    for (const p of pa.pins) {
      const q = matePin(l, p.pin, count); const hit = q === null ? undefined : bPins.get(q);
      if (!hit) {
        rep.rows.push({ pinA: p.pin, netA: p.net, pinB: q || "", netB: "", state: p.net ? "unmatched" : "empty" });
        if (p.net) add({ severity: "warning", code: "pin_unmatched", text: `${name}: ${pa.ref}.${p.pin} (${p.net}) meets no pin of ${pb.ref}.`, link: l.id, board: ba.id, ref: pa.ref, pin: p.pin, net: p.net });
        touch(pinNode(ba.docId, pa.ref, p.pin, p.net), ba.id, pa.ref, p.pin);
        continue;
      }
      metB.add(hit.pin);
      const na = pinNode(ba.docId, pa.ref, p.pin, p.net), nb = pinNode(bb.docId, pb.ref, hit.pin, hit.net);
      touch(na, ba.id, pa.ref, p.pin); touch(nb, bb.id, pb.ref, hit.pin); u.join(na, nb);
      let state: LinkRow["state"] = "ok";
      if (p.net && hit.net && bare(p.net) !== bare(hit.net)) {
        state = "mismatch";
        add({ severity: "warning", code: "net_mismatch", text: `${name}: ${pa.ref}.${p.pin} is ${p.net} on ${nameOf(ba)} but ${pb.ref}.${hit.pin} is ${hit.net} on ${nameOf(bb)}.`, link: l.id, board: ba.id, ref: pa.ref, pin: p.pin, net: p.net });
      } else if (!!p.net !== !!hit.net) {
        state = "one_sided";
        const [has, hasB, hasP, other, otherB, otherP] = p.net ? [p, ba, pa, hit, bb, pb] : [hit, bb, pb, p, ba, pa];
        add({ severity: "warning", code: "one_sided", text: `${name}: ${hasP.ref}.${has.pin} carries ${has.net} from ${nameOf(hasB)}, but ${otherP.ref}.${other.pin} on ${nameOf(otherB)} is not connected.`, link: l.id, board: hasB.id, ref: hasP.ref, pin: has.pin, net: has.net });
      } else if (!p.net && !hit.net) state = "empty";
      rep.rows.push({ pinA: p.pin, netA: p.net, pinB: hit.pin, netB: hit.net, state });
    }
    for (const q of pb.pins) if (!metB.has(q.pin)) {
      rep.rows.push({ pinA: "", netA: "", pinB: q.pin, netB: q.net, state: q.net ? "unmatched" : "empty" });
      if (q.net) add({ severity: "warning", code: "pin_unmatched", text: `${name}: ${pb.ref}.${q.pin} (${q.net}) meets no pin of ${pa.ref}.`, link: l.id, board: bb.id, ref: pb.ref, pin: q.pin, net: q.net });
    }
    // where the boards are: do the connectors meet?
    const fit = linkFit(l, ba, fa, pa, bb, fb, pb);
    rep.offset = fit.offset; rep.facing = fit.facing; rep.gap = fit.gap;
    if (fit.offset > 0.5 || !fit.facing)
      add({ severity: "warning", code: "not_mated", text: `${name}: where the boards are placed, ${pa.ref} and ${pb.ref} do not meet (${!fit.facing ? "they do not face each other" : `${fit.offset} mm apart`}). Mate the link to move ${nameOf(bb)}.`, link: l.id });
    mated.add(`${ba.id}:part:${pa.ref}|${bb.id}:part:${pb.ref}`); mated.add(`${bb.id}:part:${pb.ref}|${ba.id}:part:${pa.ref}`);
  }

  // ---------------------------------------------------------------- harnesses
  for (const h of harnesses) {
    const hd = inp.harnesses.get(h.docId) || null; const hname = h.name || h.path || h.docId;
    if (!hd) { add({ severity: "error", code: "harness_missing", text: `${hname}: the harness could not be read.`, harness: h.id }); continue; }
    const conns = connectorsOf(hd); const connById = new Map(conns.map((c) => [c.id, c]));
    const hp = (c: string, pin: string) => `h|${h.docId}|${c}|${pin}`;
    for (const c of conns) {
      if (c.kind === "splice") { for (let i = 2; i <= Math.max(1, c.pins); i++) u.join(hp(c.id, "1"), hp(c.id, String(i))); }
      if (!c.mates || !c.mates.board) continue;
      const sb = byDoc.get(c.mates.board); const f = facts(sb);
      if (!sb) { add({ severity: "error", code: "harness_mate", text: `${hname}: ${c.name} plugs into a board that is not in the system.`, harness: h.id, ref: c.name }); continue; }
      if (!f) continue;
      const p = partOf(f, c.mates.ref);
      if (!p) { add({ severity: "error", code: "connector_missing", text: `${hname}: ${c.name} plugs into ${c.mates.ref} on ${nameOf(sb)}, which has no such part.`, harness: h.id, board: sb.id, ref: c.mates.ref }); continue; }
      claim(sb.docId, p.ref, hname, { harness: h.id });
      if (p.pins.length !== c.pins) add({ severity: "error", code: "harness_pins", text: `${hname}: ${c.name} has ${c.pins} pins but ${p.ref} on ${nameOf(sb)} has ${p.pins.length}.`, harness: h.id, board: sb.id, ref: p.ref });
      for (const q of p.pins) { const n = pinNode(sb.docId, p.ref, q.pin, q.net); touch(n, sb.id, p.ref, q.pin); u.join(n, hp(c.id, q.pin)); }
    }
    for (const w of wiresOf(hd)) {
      const fc = connById.get(str(w.from && w.from.conn)), tc = connById.get(str(w.to && w.to.conn)); if (!fc || !tc) continue;
      const a = hp(fc.id, str(w.from.pin)), b = hp(tc.id, str(w.to.pin)); u.join(a, b);
      for (const n of [a, b]) { const l = wiresOfNode.get(n) || []; l.push(`${hname}:${w.name || w.id}`); wiresOfNode.set(n, l); }
      // the wire's signal against the board's net at each end
      if (w.signal) for (const [c, pin] of [[fc, str(w.from.pin)], [tc, str(w.to.pin)]] as [typeof fc, string][]) {
        if (!c.mates) continue; const sb = byDoc.get(c.mates.board); const p = partOf(facts(sb), c.mates.ref); const q = p && p.pins.find((x) => x.pin === pin);
        if (q && q.net && bare(q.net) !== bare(w.signal)) add({ severity: "warning", code: "harness_signal", text: `${hname}: wire ${w.name || w.id} is ${w.signal} but ${p!.ref}.${pin} on ${nameOf(sb)} is ${q.net}.`, harness: h.id, board: sb!.id, ref: p!.ref, pin, net: q.net });
      }
    }
  }

  // ---------------------------------------------------------------- the system nets
  const groups = new Map<string, Set<string>>();
  const allNodes = new Set<string>([...pinsOfNode.keys()]);
  for (const b of boards) { const f = facts(b); if (f) for (const n of f.nets) allNodes.add(`n|${b.docId}|${n}`); }
  for (const n of wiresOfNode.keys()) allNodes.add(n);
  for (const n of allNodes) { const r = u.find(n); const g = groups.get(r) || new Set(); g.add(n); groups.set(r, g); }
  // a harness pin joined to nothing else is the same conductor as its wire's other end: find() put them together
  const nets: SystemNet[] = [];
  for (const g of groups.values()) {
    const members: SystemNetMember[] = []; const pins: SystemNet["pins"] = []; const wires = new Set<string>();
    for (const n of g) {
      const parts = n.split("|");
      if (parts[0] === "n") { const sb = byDoc.get(parts[1]); members.push({ board: sb ? sb.id : parts[1], boardName: nameOf(sb), net: parts.slice(2).join("|") }); }
      for (const p of pinsOfNode.get(n) || []) pins.push(p);
      for (const w of wiresOfNode.get(n) || []) wires.add(w);
    }
    const named = members.map((m) => m.net);
    if (!named.length && !wires.size) continue;   // pins with no net that nothing joins
    const count = new Map<string, number>(); for (const n of named) count.set(bare(n), (count.get(bare(n)) || 0) + 1);
    const ranked = [...count.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
    const name = ranked.length ? ranked[0][0] : `Unnamed (${[...wires][0]})`;
    const boardsIn = new Set(members.map((m) => m.board).concat(pins.map((p) => p.board)));
    nets.push({ name, members: members.sort((a, b) => a.boardName.localeCompare(b.boardName) || a.net.localeCompare(b.net)), aliases: ranked.slice(1).map((r) => r[0]), boards: boardsIn.size, pins, wires: [...wires].sort() });
    // ground meets a supply, or two supplies of different voltages
    const gnd = named.filter(isGround), sup = named.filter((n) => isSupply(n) && !isGround(n));
    const volts = [...new Set(sup.map(supplyVoltage).filter((v): v is number => v !== null && Number.isFinite(v)))];
    if (gnd.length && sup.length) add({ severity: "error", code: "power_short", text: `${name}: ground (${[...new Set(gnd)].join(", ")}) is joined to the supply ${[...new Set(sup)].join(", ")} across the boards.`, net: name });
    else if (volts.length > 1) add({ severity: "error", code: "power_short", text: `${name}: supplies of different voltages are joined across the boards: ${[...new Set(sup)].join(", ")}.`, net: name });
  }
  nets.sort((a, b) => b.boards - a.boards || a.name.localeCompare(b.name, undefined, { numeric: true }));

  // ---------------------------------------------------------------- connectors nothing plugs into
  for (const b of boards) {
    const f = facts(b); if (!f) continue;
    for (const p of f.parts) if (p.connector && !used.has(`${b.docId}|${p.ref}`) && p.pins.some((q) => q.net))
      add({ severity: "info", code: "unlinked_connector", text: `${p.ref} on ${nameOf(b)} is not connected to anything in the system.`, board: b.id, ref: p.ref });
  }

  // ---------------------------------------------------------------- collisions
  if (!inp.noCollisions) {
    const bodies: Body[] = [];
    for (const b of boards) { const f = facts(b); if (f && !b.hidden) bodies.push(...boardBodies(b, f)); }
    for (const c of collisions(bodies, (a, b) => mated.has(`${a.id}|${b.id}`))) {
      const what = (x: Body) => `${x.kind === "board" ? "the board" : x.ref} of ${nameOf(byId.get(x.board))}`;
      add({ severity: "error", code: "collision", text: `${what(c.a)} and ${what(c.b)} are in each other (${c.depth} mm deep).`, board: c.a.board, ref: c.a.ref || "", key: `collision:${c.a.id}:${c.b.id}`, at: c.at });
    }
  }

  // ---------------------------------------------------------------- waivers, the counts
  const waived = new Set(waiversOf(sys).map((w) => w.key));
  for (const m of msgs) if (waived.has(m.key)) m.waived = true;
  const live = msgs.filter((m) => !m.waived);
  const rank = { error: 0, warning: 1, info: 2 } as const;
  msgs.sort((a, b) => Number(!!a.waived) - Number(!!b.waived) || rank[a.severity] - rank[b.severity]);
  return { messages: msgs, nets, links: linkReports, errors: live.filter((m) => m.severity === "error").length, warnings: live.filter((m) => m.severity === "warning").length, infos: live.filter((m) => m.severity === "info").length, waived: msgs.length - live.length };
}

/** The system netlist as CSV: one row per board net, with the system net it belongs to. */
export function systemNetlistCsv(r: SystemReport): string {
  const q = (s: string) => (/[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s);
  const rows = [["System net", "Board", "Board net", "Boards"].join(",")];
  for (const n of r.nets) for (const m of n.members) rows.push([q(n.name), q(m.boardName), q(m.net), String(n.boards)].join(","));
  return rows.join("\n") + "\n";
}
