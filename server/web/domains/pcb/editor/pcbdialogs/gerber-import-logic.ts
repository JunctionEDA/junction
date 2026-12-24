// pcbdialogs/gerber-import-logic.ts — the document-free half of File > Import > Gerber Files (gerber-import.ts): the
// layer choices, the netlist told from the Gerber files, and the server's report in a sentence.

/** The layers a file can be given: KiCad's names, "drill" (holes) and "skip". */
export const GERBER_LAYER_CHOICES: [string, string][] = [["", "Automatic"], ["F.Cu", "F.Cu"], ["B.Cu", "B.Cu"],
  ...Array.from({ length: 6 }, (_, i): [string, string] => [`In${i + 1}.Cu`, `In${i + 1}.Cu`]),
  ["F.SilkS", "F.Silkscreen"], ["B.SilkS", "B.Silkscreen"], ["F.Mask", "F.Mask"], ["B.Mask", "B.Mask"], ["F.Paste", "F.Paste"], ["B.Paste", "B.Paste"],
  ["Edge.Cuts", "Edge.Cuts"], ["F.Fab", "F.Fab"], ["B.Fab", "B.Fab"], ["Dwgs.User", "User.Drawings"], ["drill", "Drill (holes)"], ["skip", "Leave out"]];

/** An IPC-D-356 netlist by its name or first lines. */
export function isIpcNetlist(name: string, head: string): boolean {
  if (/\.(ipc|d356|356|net)$/i.test(name)) return /^(C|P|317|327|367)/m.test(head) || /\.(ipc|d356|356)$/i.test(name);
  return /^P\s+(JOB|UNITS|CODE)/m.test(head) && /^3[16]7/m.test(head);
}

export interface GerberReport { ok?: boolean; error?: string; path?: string; docId?: string; copper_layers?: number; nets?: number; net_conflicts?: number; unplaced_test_points?: number; files?: { file: string; layer: string; message: string }[] }

/** What the report says, in a sentence. */
export function reportSummary(r: GerberReport): string {
  const used = (r.files || []).filter((f) => f.layer).length, skipped = (r.files || []).filter((f) => !f.layer).length;
  const parts = [`${used} file${used === 1 ? "" : "s"} used, ${r.copper_layers || 2} copper layers`];
  if (r.nets) parts.push(`${r.nets} net${r.nets === 1 ? "" : "s"} from the netlist`);
  if (r.net_conflicts) parts.push(`${r.net_conflicts} copper area${r.net_conflicts === 1 ? "" : "s"} touched by two nets`);
  if (r.unplaced_test_points) parts.push(`${r.unplaced_test_points} netlist point${r.unplaced_test_points === 1 ? "" : "s"} on no copper`);
  if (skipped) parts.push(`${skipped} left out`);
  return parts.join(", ") + ".";
}

