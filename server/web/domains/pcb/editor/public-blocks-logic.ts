// editor/public-blocks-logic.ts — the document-free half of the public design blocks (public-blocks.ts): the licenses
// a block can be shared under (the server's list, server/src/public_blocks.rs) and a block's line in the gallery.

export const PUBLIC_LICENSES: [string, string][] = [["CC-BY-4.0", "CC BY 4.0 (credit the author)"], ["CC-BY-SA-4.0", "CC BY-SA 4.0 (credit, share alike)"],
  ["CC0-1.0", "CC0 (public domain)"], ["MIT", "MIT"], ["CERN-OHL-P-2.0", "CERN OHL-P 2.0 (permissive)"], ["CERN-OHL-W-2.0", "CERN OHL-W 2.0 (weakly reciprocal)"],
  ["CERN-OHL-S-2.0", "CERN OHL-S 2.0 (strongly reciprocal)"]];

export interface PublicBlock { id: string; name: string; description: string; keywords: string; owner: string; license: string; uses: number; has_sch: boolean; has_pcb: boolean; updated_at: string }

/** "LDO_3V3 — owner · sch+pcb · 12 uses" */
export function publicBlockLine(b: PublicBlock): string {
  const what = b.has_sch && b.has_pcb ? "schematic + board" : b.has_sch ? "schematic" : "board";
  return `${b.name} — ${b.owner} · ${what} · ${b.uses} use${b.uses === 1 ? "" : "s"}`;
}
