// pcbdialogs/lifecycle-csv — a requirements CSV (key,title,text,status,verification; a header row, any column order),
// as Requirements > Import CSV... and the MCP requirements tool (action import) read it; and one symbol of a
// .kicad_sym text, which part_revisions records as a revision.
export interface ReqRow { key?: string; title: string; text?: string; status?: string; verification?: string }

/** One CSV line's cells: quoted cells may hold commas and "" for a quote. */
export function csvCells(line: string): string[] {
  const out: string[] = []; let cur = "", q = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i]!;
    if (q) { if (c === '"' && line[i + 1] === '"') { cur += '"'; i++; } else if (c === '"') q = false; else cur += c; }
    else if (c === '"') q = true; else if (c === ",") { out.push(cur); cur = ""; } else cur += c;
  }
  out.push(cur); return out.map((x) => x.trim());
}

export function parseRequirementsCsv(text: string): { rows: ReqRow[]; error?: string } {
  const lines = String(text || "").replace(/^﻿/, "").split(/\r?\n/).filter((l) => l.trim());
  if (lines.length < 2) return { rows: [], error: "The CSV needs a header row (key,title,text,status) and one row per requirement." };
  const head = csvCells(lines[0]!.toLowerCase()); const col = (n: string) => head.indexOf(n);
  if (col("title") < 0) return { rows: [], error: "The CSV needs a title column." };
  const rows: ReqRow[] = [];
  for (const l of lines.slice(1)) {
    const c = csvCells(l); const get = (n: string) => (col(n) >= 0 ? c[col(n)] || "" : "");
    const title = get("title"); if (!title) continue;
    const status = get("status").toLowerCase();
    rows.push({ key: get("key") || undefined, title, text: get("text") || undefined, status: ["open", "met", "failed", "waived"].includes(status) ? status : undefined, verification: get("verification") || undefined });
  }
  return { rows };
}

/** One top-level (symbol "Name" ...) of a .kicad_sym text, balanced, or null. */
export function symbolBlock(text: string, name: string): string | null {
  const head = `(symbol "${name.replace(/(["\\])/g, "\\$1")}"`; let at = 0;
  for (;;) {
    const i = text.indexOf(head, at); if (i < 0) return null;
    // only a top-level symbol: depth 1 inside (kicad_symbol_lib
    let d = 0, q = false; for (let k = 0; k < i; k++) { const c = text[k]; if (q) { if (c === "\\") k++; else if (c === '"') q = false; } else if (c === '"') q = true; else if (c === "(") d++; else if (c === ")") d--; }
    if (d === 1) { let e = i, depth = 0; q = false; for (; e < text.length; e++) { const c = text[e]; if (q) { if (c === "\\") e++; else if (c === '"') q = false; } else if (c === '"') q = true; else if (c === "(") depth++; else if (c === ")") { depth--; if (depth === 0) return text.slice(i, e + 1); } } return null; }
    at = i + head.length;
  }
}
