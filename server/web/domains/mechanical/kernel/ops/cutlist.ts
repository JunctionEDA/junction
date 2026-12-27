// cutlist.ts — the cut list of frames: their members, gussets and end caps grouped by what they are, how long
// and how they are cut, with how many of each, the length and the mass of each row and of the whole list; and
// the same as CSV.
import type { FrameItem } from "./frame";

export interface CutRow {
  item: number; qty: number; description: string; kind: string; length: number; angle1: number; angle2: number; bodies: string[];
  /** how each end is cut: square, mitre, cope or trim (the two in the order of the angles) */
  end1: string; end2: string;
  /** kg, of one part (0 when its volume is not known) */
  mass: number;
  /** of the row: quantity × length (mm) and quantity × mass (kg) */
  totalLength: number; totalMass: number;
  tag: string;
}
export interface CutTotals { parts: number; members: number; /** mm, of the members */ length: number; /** kg, of everything */ mass: number }

const r1 = (v: number) => Math.round(v * 10) / 10;
const r3 = (v: number) => Math.round(v * 1000) / 1000;

/**
 * Group frame items into rows: one per profile, length (to 0.1 mm), pair of end cuts (kind, and angle to 0.1°)
 * and tag.  `volumeOf` gives a part's volume in mm³ (for the mass); without it the mass is 0.
 */
export function cutRows(items: readonly FrameItem[], nameOf: (body: string) => string, volumeOf?: (body: string) => number): CutRow[] {
  const rows = new Map<string, CutRow>();
  for (const it of items) {
    const ends = [0, 1].map((i) => ({ a: r1(it.angles[i]), e: (it.ends && it.ends[i]) || (it.angles[i] > 0.05 ? "mitre" : "square") })).sort((x, y) => x.a - y.a || x.e.localeCompare(y.e));
    const key = `${it.kind}|${it.label}|${r1(it.length)}|${ends.map((x) => `${x.a}${x.e}`).join(",")}|${it.tag || ""}`;
    const mass = volumeOf && it.density ? (volumeOf(it.body) * it.density) / 1e6 : 0;
    const row = rows.get(key);
    if (row) { row.qty++; row.bodies.push(nameOf(it.body)); row.totalMass += mass; row.mass = row.totalMass / row.qty; continue; }
    rows.set(key, { item: 0, qty: 1, description: it.label, kind: it.kind, length: r1(it.length), angle1: ends[0].a, angle2: ends[1].a, bodies: [nameOf(it.body)], end1: ends[0].e, end2: ends[1].e, mass, totalLength: 0, totalMass: mass, tag: it.tag || "" });
  }
  const order = { member: 0, gusset: 1, "end cap": 2 } as { [k: string]: number };
  return Array.from(rows.values()).sort((x, y) => (order[x.kind] ?? 9) - (order[y.kind] ?? 9) || x.tag.localeCompare(y.tag) || x.description.localeCompare(y.description) || y.length - x.length)
    .map((r, i) => ({ ...r, item: i + 1, mass: r3(r.mass), totalMass: r3(r.totalMass), totalLength: r1(r.qty * r.length) }));
}
export function cutTotals(rows: readonly CutRow[]): CutTotals {
  const members = rows.filter((r) => r.kind === "member");
  return { parts: rows.reduce((n, r) => n + r.qty, 0), members: members.reduce((n, r) => n + r.qty, 0), length: r1(members.reduce((n, r) => n + r.totalLength, 0)), mass: r3(rows.reduce((n, r) => n + r.totalMass, 0)) };
}
/** Stock to buy: the members' total length by profile (and tag), mm. */
export function stockLengths(rows: readonly CutRow[]): { description: string; tag: string; qty: number; length: number; mass: number }[] {
  const by = new Map<string, { description: string; tag: string; qty: number; length: number; mass: number }>();
  for (const r of rows) {
    if (r.kind !== "member") continue;
    const k = `${r.description}|${r.tag}`, s = by.get(k) || { description: r.description, tag: r.tag, qty: 0, length: 0, mass: 0 };
    s.qty += r.qty; s.length = r1(s.length + r.totalLength); s.mass = r3(s.mass + r.totalMass);
    by.set(k, s);
  }
  return Array.from(by.values());
}

const csvCell = (v: string | number): string => { const s = String(v); return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
/** The rows as CSV, lengths in `unit` (mm unless told); with `totals`, a last line of the totals. */
export function cutCsv(rows: readonly CutRow[], unit = "mm", perMm = 1, totals = false): string {
  const len = (v: number): number => Math.round((v / perMm) * 1e4) / 1e4;
  const head = ["Item", "Qty", "Description", "Type", `Length (${unit})`, "Angle 1 (deg)", "Angle 2 (deg)", "Parts", "End 1", "End 2", "Mass each (kg)", `Total length (${unit})`, "Total mass (kg)", "Tag"];
  const t = cutTotals(rows);
  const lines = [head, ...rows.map((r) => [r.item, r.qty, r.description, r.kind, len(r.length), r.angle1, r.angle2, r.bodies.join("; "), r.end1, r.end2, r.mass, len(r.totalLength), r.totalMass, r.tag]),
    ...(totals ? [["Total", t.parts, `${t.members} ${t.members === 1 ? "member" : "members"}`, "", "", "", "", "", "", "", "", len(t.length), t.mass, ""]] : [])];
  return lines.map((l) => l.map(csvCell).join(",")).join("\n") + "\n";
}
