/** "2.2pF", "2p2", "3n9", "0R", "1k", "DNP": the part's value in SI, null when it has none. */
export function parseValue(raw: string, kind: "R" | "C" | "L"): number | null {
  const s = String(raw || "").trim().replace(/\s+/g, "").replace(/µ|μ/g, "u");
  if (!s || /^(dnp|dnf|nc|n\/?a|nf)$/i.test(s)) return null;
  const mult: Record<string, number> = { f: 1e-15, p: 1e-12, n: 1e-9, u: 1e-6, m: 1e-3, k: 1e3, K: 1e3, M: 1e6, G: 1e9, R: 1, r: 1, "": 1 };
  // RKM style: 2p2, 3n9, 4R7, 1k5
  let m = /^(\d+)([fpnumkKMGRr])(\d+)/.exec(s);
  if (m) return parseFloat(`${m[1]}.${m[3]}`) * (mult[m[2]] ?? 1);
  m = /^(\d*\.?\d+(?:[eE][-+]?\d+)?)([fpnumkKMGRr]?)/.exec(s);
  if (!m) return null;
  let v = parseFloat(m[1]); let unit = m[2];
  if (unit === "m" && kind === "R") unit = "m";     // milliohm
  if (unit === "M" && kind !== "R") unit = "m";     // "1Mf" is never meant; treat M as milli for C and L only when it is lower case
  v *= mult[unit] ?? 1;
  return isFinite(v) ? v : null;
}
