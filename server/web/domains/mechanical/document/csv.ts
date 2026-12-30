// csv.ts — spreadsheets as text, for the numbers of a part studio: parameters read from and written to a CSV
// (document/parameters-csv.ts) and a configuration table (document/configurations-csv.ts).  Pure.
//
// What spreadsheets save is not one format: the separator is a comma, a semicolon (where the comma is the
// decimal sign) or a tab (what is copied from the cells), the first line may carry a byte order mark, cells with
// a separator, a quote or a line break in them are quoted, and Excel can put `sep=;` on a line of its own first.
export type CsvSeparator = "," | ";" | "\t";
export interface CsvTable { rows: string[][]; separator: CsvSeparator }

/** The separator the first lines use most, outside quotes. */
function separatorOf(text: string): CsvSeparator {
  const count: { [k in CsvSeparator]: number } = { ",": 0, ";": 0, "\t": 0 };
  let quoted = false, lines = 0;
  for (let i = 0; i < text.length && lines < 5; i++) {
    const c = text[i];
    if (c === '"') quoted = !quoted;
    else if (!quoted && c === "\n") lines++;
    else if (!quoted && (c === "," || c === ";" || c === "\t")) count[c]++;
  }
  // a semicolon wins over a comma: `width;12,5` has both, and there the comma is the decimal sign
  return count["\t"] ? "\t" : count[";"] ? ";" : ",";
}

/** The rows of a CSV (or of cells copied from a spreadsheet); cells are trimmed, empty rows are left out. */
export function parseCsv(source: string): CsvTable {
  let text = String(source ?? "").replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  let separator: CsvSeparator | null = null;
  const said = /^sep=(,|;|\t)[ \t]*(?:\n|$)/i.exec(text);
  if (said) { separator = said[1] as CsvSeparator; text = text.slice(said[0].length); }
  separator = separator || separatorOf(text);
  const rows: string[][] = [];
  let row: string[] = [], cell = "", quoted = false, wasQuoted = false;
  const endCell = () => { row.push(wasQuoted ? cell : cell.trim()); cell = ""; wasQuoted = false; };
  const endRow = () => { endCell(); if (row.some((c) => c.trim() !== "")) rows.push(row); row = []; };
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c !== '"') cell += c;
      else if (text[i + 1] === '"') { cell += '"'; i++; }
      else quoted = false;
    } else if (c === '"' && !cell.trim() && !wasQuoted) { cell = ""; quoted = true; wasQuoted = true; }
    else if (c === separator) endCell();
    else if (c === "\n") endRow();
    else if (!wasQuoted || c.trim()) cell += c;   // (blanks after a closing quote are not the cell's)
  }
  endRow();
  return { rows, separator };
}

/** Rows as a CSV text.  Quoted where a cell needs it; a line per row, each ended. */
export function csvText(rows: readonly (readonly (string | number | null | undefined)[])[], separator: CsvSeparator = ","): string {
  const field = (v: string | number | null | undefined): string => {
    const s = v === null || v === undefined ? "" : String(v);
    return /["\n\r]/.test(s) || s.includes(separator) || s !== s.trim() ? `"${s.replace(/"/g, '""')}"` : s;
  };
  return rows.map((r) => r.map(field).join(separator) + "\r\n").join("");
}

/**
 * A cell's number as an expression reads it: where the comma cannot be the separator (a semicolon or a tab is)
 * a decimal comma becomes a point, and thousands separators go.  Anything that is not a plain number with an
 * optional unit is left as it was typed.
 */
export function csvNumber(cell: string, separator: CsvSeparator): string {
  const t = cell.trim().replace(/[\u00A0\u202F]/g, " ");
  const m = /^([-+]?)([\d., ' ]*\d|\d)(e[-+]?\d+)?(\s*[a-zµ°"'′″]*)$/i.exec(t);
  if (!m) return t;
  let n = m[2].replace(/[ ']/g, "");
  const comma = n.lastIndexOf(","), point = n.lastIndexOf(".");
  if (comma >= 0 && point >= 0) n = comma > point ? n.replace(/\./g, "").replace(",", ".") : n.replace(/,/g, "");
  else if (comma >= 0) n = separator !== "," && n.indexOf(",") === comma ? n.replace(",", ".") : /^\d{1,3}(,\d{3})+$/.test(n) ? n.replace(/,/g, "") : n;
  return Number.isFinite(Number(n)) && n !== "" ? `${m[1]}${n}${m[3] || ""}${m[4]}` : t;
}
