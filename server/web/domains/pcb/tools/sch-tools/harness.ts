// ---------------------------------------------------------------- signal harnesses (Altium's Signal Harness, on KiCad's bus aliases)
// A harness definition is a KiCad bus alias (Schematic Setup > Bus Alias Definitions, schematic.bus_aliases in the
// .kicad_pro): a name and its members.  A member is a net (SDA), a vector bus (DATA[0..7]) or another harness written
// as a group ({SWD} or DBG{SWD}), so harnesses nest the way SCH_CONNECTION::ConfigureFromLabel resolves them.  A
// harness travels on a bus labelled {NAME} (or PREFIX{NAME}, whose nets are PREFIX.member), across sheets through
// global labels, hierarchical labels and sheet pins of that text, exactly as KiCad connects group buses: nothing here
// adds to the file format.
//
// The Harness Connector is the breakout: a bus stub carrying the harness label, a bus line down from it and one bus
// entry with its member label for every net of the harness, so wires can run from each member to the pins.
import type { Pt } from "./types";
import { busEntryNode, labelNode, lineNode } from "./nodes";
import { busConnection } from "../../canvas/busname";

export type HarnessAliases = Record<string, string[]>;
export interface HarnessDef {
  name: string;
  /** the member texts as the alias keeps them */
  members: string[];
  /** the harnesses it nests ({SWD} or DBG{SWD} members) */
  harnesses: string[];
  /** every net it carries, nested harnesses and vectors flattened ("SDA", "DATA0", "DBG.SWDIO") */
  nets: string[];
  /** problems a harness editor reports: an unknown nested harness, a loop, a duplicate net */
  problems: string[];
}

const NAME_RE = /^[^\s{}[\]]+$/;
/** The harness names a member nests: "{A}" -> A, "P{A B}" -> A, B (only those that are harnesses). */
function nestedNames(member: string, aliases: HarnessAliases): string[] {
  const g = member.match(/^[^\s{}[\]]*\{(.*)\}$/); if (!g) return [];
  return g[1].split(/[\s,]+/).filter((t) => t && Object.prototype.hasOwnProperty.call(aliases, t));
}
function unknownNested(member: string, aliases: HarnessAliases): string[] {
  const g = member.match(/^[^\s{}[\]]*\{(.*)\}$/); if (!g) return [];
  // a group member that is a plain net is fine ({A B}); only flag a token that looks like a harness reference alone ({X})
  const toks = g[1].split(/[\s,]+/).filter(Boolean);
  return toks.length === 1 && !Object.prototype.hasOwnProperty.call(aliases, toks[0]) && !/\[\d+\.\.\d+\]/.test(toks[0]) ? toks : [];
}

/** The text that carries a harness on a bus: {NAME}, or PREFIX{NAME} when the nets take a prefix. */
export function harnessLabel(name: string, prefix?: string | null): string { return (prefix ? String(prefix).trim() : "") + "{" + name + "}"; }

/** The nets a harness label stands for (busMemberNames over the project's aliases). */
export function harnessNets(name: string, aliases: HarnessAliases, prefix?: string | null): string[] {
  const c = busConnection(harnessLabel(name, prefix), aliases);
  return c ? c.members.map((m) => m.full) : [];
}

/** Every harness of the project, with what it nests and the nets it carries. */
export function harnessList(aliases: HarnessAliases | null | undefined): HarnessDef[] {
  const al: HarnessAliases = aliases || {};
  const names = Object.keys(al).filter(Boolean).sort((a, b) => a.localeCompare(b));
  return names.map((name) => {
    const members = (al[name] || []).map(String);
    const harnesses: string[] = []; for (const m of members) for (const n of nestedNames(m, al)) if (!harnesses.includes(n)) harnesses.push(n);
    const problems: string[] = [];
    if (!NAME_RE.test(name)) problems.push(`"${name}" has a space, brace or bracket: a harness name is one word`);
    if (!members.length) problems.push("it has no members");
    for (const m of members) for (const u of unknownNested(m, al)) problems.push(`${m} names ${u}, which is no harness`);
    if (harnessLoop(name, al)) problems.push("it contains itself through its nested harnesses");
    const nets = problems.some((p) => p.startsWith("it contains itself")) ? [] : harnessNets(name, al);
    const seen = new Set<string>(); for (const n of nets) { if (seen.has(n)) { problems.push(`net ${n} is in it twice`); break; } seen.add(n); }
    return { name, members, harnesses, nets, problems };
  });
}
/** Does a harness reach itself through nested harnesses? */
export function harnessLoop(name: string, aliases: HarnessAliases): boolean {
  const seen = new Set<string>();
  const walk = (n: string, depth: number): boolean => {
    if (depth > 16) return true;
    for (const m of aliases[n] || []) for (const sub of nestedNames(String(m), aliases)) { if (sub === name) return true; if (!seen.has(sub)) { seen.add(sub); if (walk(sub, depth + 1)) return true; } }
    return false;
  };
  return walk(name, 0);
}

/** Checks a harness edit before it is written: returns the reason it is refused, or null. */
export function harnessEditError(name: string, members: string[], aliases: HarnessAliases): string | null {
  if (!name || !NAME_RE.test(name)) return "a harness name is one word without spaces, braces or brackets";
  const ms = members.map((m) => String(m).trim()).filter(Boolean);
  if (!ms.length) return "a harness needs at least one member (a net, a vector bus like DATA[0..7], or another harness as {NAME})";
  for (const m of ms) if (/^[^\s{}[\]]*\{/.test(m) && !/\}$/.test(m)) return `member ${m} opens a brace it does not close`;
  const after = Object.assign({}, aliases, { [name]: ms });
  for (const m of ms) for (const u of unknownNested(m, after)) return `member ${m} names ${u}, which is no harness (define it first, or write the net without braces)`;
  if (harnessLoop(name, after)) return `${name} would contain itself through its nested harnesses`;
  const nets = harnessNets(name, after); const seen = new Set<string>();
  for (const n of nets) { if (seen.has(n)) return `net ${n} would be in ${name} twice`; seen.add(n); }
  return null;
}

export interface HarnessConnectorOpts {
  /** the nets take this prefix (PREFIX{NAME} -> PREFIX.member) */
  prefix?: string | null;
  /** which side the member entries leave the bus on (right by default) */
  side?: "left" | "right";
  /** the harness label's kind: a plain label (default), or a global / hierarchical label for a harness that leaves the sheet */
  labelKind?: "label" | "global_label" | "hierarchical_label";
  /** the spacing between member entries, mm (2.54) */
  pitch?: number;
}
/**
 * The Harness Connector's items for a harness at `at` (the corner where the stub meets the bus line): the bus stub
 * with the harness label on its far end, the bus line down, and per net a bus entry with its label.  Nothing is
 * added to a document here; the caller commits the nodes.
 */
export function harnessConnectorNodes(name: string, aliases: HarnessAliases, at: Pt, opts: HarnessConnectorOpts = {}): { nodes: SNode[]; nets: string[]; label: string } {
  const nets = harnessNets(name, aliases, opts.prefix);
  if (!nets.length) return { nodes: [], nets, label: harnessLabel(name, opts.prefix) };
  const pitch = opts.pitch && opts.pitch > 0 ? opts.pitch : 2.54, dir = opts.side === "left" ? -1 : 1;
  const x = at[0], y = at[1], stub = 7.62;
  const label = harnessLabel(name, opts.prefix), kind = opts.labelKind || "label";
  const nodes: SNode[] = [];
  // the stub leaves on the side away from the entries; the label sits on its far end reading away from the bus
  const sx = x - dir * stub;
  nodes.push(lineNode("bus", [sx, y], [x, y]));
  nodes.push(lineNode("bus", [x, y], [x, y + (nets.length + 1) * pitch]));
  const lrot = kind === "label" ? (dir > 0 ? 0 : 180) : (dir > 0 ? 180 : 0);
  const hl = labelNode(kind, label, [sx, y], lrot);
  if (kind !== "label") { const sh = hl.find((c) => Array.isArray(c) && c[0] === "shape") as SNode | undefined; if (sh) sh[1] = "bidirectional"; }
  nodes.push(hl);
  nets.forEach((net, i) => {
    const py = y + (i + 1) * pitch;
    nodes.push(busEntryNode([x, py], 2.54 * dir, 2.54));
    nodes.push(labelNode("label", net, [x + 2.54 * dir, py + 2.54], dir > 0 ? 0 : 180));
  });
  return { nodes, nets, label };
}

/** Where a harness is used on a sheet: the labels whose text carries it (any prefix). */
export function harnessUses(doc: KDoc, name: string): { id: string; kind: string; text: string }[] {
  const out: { id: string; kind: string; text: string }[] = [];
  const re = new RegExp("^[^\\s{}\\[\\]]*\\{(?:.*[\\s,])?" + name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "(?:[\\s,].*)?\\}$");
  for (const it of doc.items.values()) {
    if (it.kind !== "label" && it.kind !== "global_label" && it.kind !== "hierarchical_label" && it.kind !== "sheet_pin") continue;
    const text = String(it.kind === "sheet_pin" ? it.node[1] : it.node[1] || "");
    if (re.test(text)) out.push({ id: it.id, kind: it.kind, text });
  }
  return out;
}
