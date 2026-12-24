// lifecycle.ts — is a part safe to build with: what its vendor says about its lifecycle (active, not recommended for
// new designs, last time buy, obsolete) and whether there is stock for the boards asked for.  Altium calls this
// "obsolete component control"; KiCad has nothing like it.  Read by the BOM views (bomview.ts, the Vendor Parts
// dialog's BOM tab) and by the schematic's part marks (marks.ts).
//
// Vendors word the status their own way:
//   DigiKey  ProductStatus.Status: Active, Not For New Designs, Last Time Buy, Obsolete, Discontinued at Digi-Key, Preliminary
//   Mouser   LifecycleStatus: "" (active), New Product, Not Recommended for New Designs, End of Life, Obsolete
//   Farnell  productStatus: STOCKED, DIRECT_SHIP, NO_LONGER_STOCKED, NO_LONGER_MANUFACTURED
//   LCSC     none (an empty status is "unknown", never a warning)
import type { PartInfo } from "./api";

export type Lifecycle = "active" | "new" | "preliminary" | "nrnd" | "lastbuy" | "obsolete" | "discontinued" | "unknown";

/** A vendor's lifecycle wording, sorted into one of a few kinds. */
export function lifecycleOf(status: string | null | undefined): Lifecycle {
  const s = String(status || "").trim().toLowerCase().replace(/[_-]+/g, " ");
  if (!s) return "unknown";
  if (/obsolete|no longer manufactured|end of life|\beol\b/.test(s)) return /end of life|\beol\b/.test(s) && !/obsolete/.test(s) ? "lastbuy" : "obsolete";
  if (/last time buy|\bltb\b/.test(s)) return "lastbuy";
  if (/not (recommended )?for new design|\bnrnd\b|not recommended/.test(s)) return "nrnd";
  if (/discontinued|no longer stocked/.test(s)) return "discontinued";
  if (/preliminary|pre release|sample/.test(s)) return "preliminary";
  if (/new product/.test(s)) return "new";
  if (/active|stocked|production|direct ship|in stock/.test(s)) return "active";
  return "unknown";
}

export type Severity = "ok" | "info" | "warn" | "bad";
export interface Health {
  severity: Severity;
  /** a word or two for the badge */
  label: string;
  /** a sentence for the tooltip and the schematic mark */
  why: string;
  lifecycle: Lifecycle;
}

const LIFE: Record<Lifecycle, { severity: Severity; label: string; why: string }> = {
  active: { severity: "ok", label: "Active", why: "in production" },
  new: { severity: "ok", label: "New", why: "a new product" },
  unknown: { severity: "ok", label: "", why: "" },
  preliminary: { severity: "info", label: "Preliminary", why: "not yet in full production" },
  nrnd: { severity: "warn", label: "NRND", why: "not recommended for new designs" },
  discontinued: { severity: "warn", label: "Discontinued", why: "no longer stocked by the vendor" },
  lastbuy: { severity: "bad", label: "Last buy", why: "end of life: last time buy" },
  obsolete: { severity: "bad", label: "Obsolete", why: "obsolete: no longer made" },
};
const RANK: Record<Severity, number> = { ok: 0, info: 1, warn: 2, bad: 3 };
export const worse = (a: Severity, b: Severity): Severity => (RANK[a] >= RANK[b] ? a : b);

/**
 * The health of a part for `need` pieces: its lifecycle, then its stock (none at all is bad, less than needed is
 * bad, less than five builds' worth is a warning).  A vendor that gives no stock figure says nothing about it.
 */
export function partHealth(part: Pick<PartInfo, "lifecycle" | "stock" | "vendor_name"> | null | undefined, need = 1): Health {
  if (!part) return { severity: "ok", label: "", why: "", lifecycle: "unknown" };
  const lc = lifecycleOf(part.lifecycle); const l = LIFE[lc];
  let severity = l.severity; const labels: string[] = l.label && lc !== "active" && lc !== "new" ? [l.label] : []; const why: string[] = l.why && severity !== "ok" ? [l.why] : [];
  const stock = part.stock; const at = part.vendor_name ? ` at ${part.vendor_name}` : "";
  if (typeof stock === "number") {
    if (stock <= 0) { severity = worse(severity, "bad"); labels.push("No stock"); why.push(`none in stock${at}`); }
    else if (stock < need) { severity = worse(severity, "bad"); labels.push("Short"); why.push(`only ${stock.toLocaleString("en-US")} in stock${at}, ${need.toLocaleString("en-US")} needed`); }
    else if (stock < need * 5) { severity = worse(severity, "warn"); labels.push("Low stock"); why.push(`${stock.toLocaleString("en-US")} in stock${at}: under five builds' worth`); }
  }
  const label = labels.join(" · ") || (lc === "active" || lc === "new" ? l.label : "");
  return { severity, label, why: why.length ? why.join("; ") : l.why, lifecycle: lc };
}

/** How many lines of a BOM are at risk, by kind, for the summary line. */
export function riskCounts(items: { part: PartInfo | null; need: number }[]): { obsolete: number; nrnd: number; stock: number; low: number } {
  const c = { obsolete: 0, nrnd: 0, stock: 0, low: 0 };
  for (const it of items) {
    if (!it.part) continue;
    const lc = lifecycleOf(it.part.lifecycle);
    if (lc === "obsolete" || lc === "lastbuy") c.obsolete++;
    else if (lc === "nrnd" || lc === "discontinued") c.nrnd++;
    const s = it.part.stock;
    if (typeof s === "number") { if (s < it.need) c.stock++; else if (s < it.need * 5) c.low++; }
  }
  return c;
}

/** The summary's words for riskCounts, "" when nothing is at risk. */
export function riskText(c: { obsolete: number; nrnd: number; stock: number; low: number }): string {
  const out: string[] = [];
  if (c.obsolete) out.push(`${c.obsolete} obsolete or end of life`);
  if (c.nrnd) out.push(`${c.nrnd} not for new designs`);
  if (c.stock) out.push(`${c.stock} short of stock`);
  if (c.low) out.push(`${c.low} low on stock`);
  return out.join(" · ");
}

/**
 * Fill in the lifecycle of parts whose own vendor gave none (LCSC) from POST /api/parts/status, which asks DigiKey for
 * the same manufacturer part number.  `ask` is api.status; parts that already carry a status are left alone.
 */
export async function fillLifecycles(parts: PartInfo[], ask: (items: { vendor: string; id: string }[]) => Promise<{ vendor: string; id: string; lifecycle?: string; lifecycle_from?: string }[]>): Promise<boolean> {
  const want = parts.filter((p) => p && !p.lifecycle && p.mpn);
  if (!want.length) return false;
  let got: { vendor: string; id: string; lifecycle?: string; lifecycle_from?: string }[] = [];
  try { got = await ask(want.slice(0, 300).map((p) => ({ vendor: p.vendor, id: p.vendor_id }))); } catch { return false; }
  const by = new Map(got.map((s) => [`${s.vendor}:${s.id.toUpperCase()}`, s]));
  let changed = false;
  for (const p of want) {
    const s = by.get(`${p.vendor}:${p.vendor_id.toUpperCase()}`);
    if (s && s.lifecycle) { p.lifecycle = s.lifecycle; (p as PartInfo & { lifecycle_from?: string }).lifecycle_from = s.lifecycle_from || ""; changed = true; }
  }
  return changed;
}
