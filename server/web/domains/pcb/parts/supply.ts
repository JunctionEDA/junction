// supply.ts — live BOM pricing across distributors and supply-chain risk (Altium's ActiveBOM "supply chain" pane,
// Octopart's BOM tool).  POST /api/parts/quote (server/src/parts/mod.rs quote) answers, for every BOM line, the part
// the line names and each listing of its manufacturer part number at LCSC, Mouser, DigiKey and Farnell; this file
// prices those offers for the quantity to build, picks the best one per line, totals the BOM by best mix and by
// single distributor, and scores each line's supply risk.  Read by the BOM view (bomview.ts), the Vendor Parts
// dialog and the MCP's get_bom (mcp/bom.ts), so the editor and Claude see the same numbers.
//
// The risk score (0 … 100, higher is worse) adds up four factors, each with the sentence that explains it:
//   stock depth    how many builds the stock of every distributor together covers (none: 40, short: 30,
//                  under five builds: 15, under twenty: 5)
//   lead time      the factory lead time once stock is gone, the shortest a distributor quotes (over 26 weeks: 20,
//                  over 12: 10, over 8: 5); counted double when the stock is under five builds
//   single source  how many distributors can fill the order (one: 15, two: 5), and no approved alternate in the
//                  line's "Part Choices" field (10)
//   lifecycle      the worst lifecycle any distributor gives (obsolete or discontinued: 40, last time buy: 30,
//                  not for new designs: 20, preliminary: 5)
// A line no distributor lists scores 60; a line with no part chosen is not scored.
// Levels: under 20 low, under 40 medium, under 70 high, else critical.
import type { PartInfo, PriceBreak } from "./api";
import { lifecycleOf } from "./lifecycle";

export interface Offer extends PartInfo { lead_weeks?: number | null }
export interface LineQuote { key: string; mpn: string; manufacturer: string; offers: Offer[]; errors: { vendor: string; code: string; message: string }[] }
export interface QuoteReply { lines: LineQuote[]; vendors: string[]; not_configured: string[]; quoted_at: string }
export interface QuoteItem { key: string; mpn?: string; manufacturer?: string; vendor?: string | null; id?: string }

/**
 * Rough exchange rates to US dollars, used only to rank offers in different currencies against each other (Farnell
 * prices in the store's currency).  Totals are given in each offer's own currency; a mixed total says it is converted.
 */
export const USD_PER: Record<string, number> = { USD: 1, EUR: 1.08, GBP: 1.27, CHF: 1.13, CAD: 0.73, AUD: 0.66, NZD: 0.6, SGD: 0.74, HKD: 0.128, CNY: 0.14, INR: 0.012, MYR: 0.21, SEK: 0.094, DKK: 0.145, NOK: 0.093, PLN: 0.25, CZK: 0.043, HUF: 0.0028, JPY: 0.0067 };
export const toUsd = (amount: number, currency: string): number => amount * (USD_PER[(currency || "USD").toUpperCase()] ?? 1);

export interface Priced {
  offer: Offer;
  /** what is bought: the quantity needed, or the vendor's first price break when that is larger */
  buy: number;
  unit: number | null; total: number | null; currency: string;
  /** total in dollars, for ranking */
  usd: number | null;
  /** the vendor has stock for the whole quantity (a vendor that gives no stock figure is taken as unknown, false) */
  covers: boolean;
}

/** An offer priced for `need` pieces: the break that applies (the first break when `need` is under it). */
export function priceOffer(o: Offer, need: number): Priced {
  const breaks: PriceBreak[] = [...(o.prices || [])].filter((b) => b && b.price > 0 && b.qty > 0).sort((a, b) => a.qty - b.qty);
  const buy = breaks.length ? Math.max(need, breaks[0].qty) : need;
  let b: PriceBreak | null = null; for (const x of breaks) if (x.qty <= buy) b = x;
  const unit = b ? b.price : null, currency = (b && b.currency) || (breaks[0] && breaks[0].currency) || "USD";
  const total = unit === null ? null : unit * buy;
  return { offer: o, buy, unit, total, currency, usd: total === null ? null : toUsd(total, currency), covers: typeof o.stock === "number" && o.stock >= need };
}

/** The offer to buy from: the cheapest that has stock for all of it, else the one with the most stock. */
export function bestOffer(offers: Offer[], need: number): Priced | null {
  const priced = offers.map((o) => priceOffer(o, need));
  const ok = priced.filter((p) => p.covers && p.usd !== null).sort((a, b) => (a.usd as number) - (b.usd as number));
  if (ok.length) return ok[0];
  const rest = priced.sort((a, b) => (b.offer.stock || 0) - (a.offer.stock || 0) || (a.usd ?? Infinity) - (b.usd ?? Infinity));
  return rest[0] || null;
}

export type RiskLevel = "low" | "medium" | "high" | "critical";
export interface RiskFactor { code: "no_offers" | "no_stock" | "short" | "thin_stock" | "lead_time" | "single_distributor" | "few_distributors" | "no_alternate" | "lifecycle"; points: number; text: string }
export interface Risk { score: number; level: RiskLevel; factors: RiskFactor[]; stock: number; distributors: number; lead_weeks: number | null; lifecycle: string }

export const riskLevel = (score: number): RiskLevel => (score < 20 ? "low" : score < 40 ? "medium" : score < 70 ? "high" : "critical");

/** The supply risk of a line that needs `need` pieces, from its offers; `alternates` is how many approved alternates it has. */
export function supplyRisk(offers: Offer[], need: number, alternates = 0): Risk {
  const factors: RiskFactor[] = []; const add = (f: RiskFactor) => factors.push(f);
  // stock per distributor: its largest listing (cut tape and reel are one stock)
  const byVendor = new Map<string, number>();
  for (const o of offers) if (typeof o.stock === "number") byVendor.set(o.vendor, Math.max(byVendor.get(o.vendor) || 0, o.stock));
  const stock = [...byVendor.values()].reduce((a, b) => a + b, 0);
  const filling = [...byVendor.values()].filter((s) => s >= need).length;
  const leads = offers.map((o) => o.lead_weeks).filter((w): w is number => typeof w === "number" && w > 0);
  const lead = leads.length ? Math.min(...leads) : null;
  let worst = "", worstPts = 0;
  for (const o of offers) {
    const lc = lifecycleOf(o.lifecycle);
    const pts = lc === "obsolete" || lc === "discontinued" ? 40 : lc === "lastbuy" ? 30 : lc === "nrnd" ? 20 : lc === "preliminary" ? 5 : 0;
    if (pts > worstPts) { worstPts = pts; worst = `${o.lifecycle} at ${o.vendor_name || o.vendor}`; }
  }
  if (!offers.length) {
    add({ code: "no_offers", points: 60, text: "no distributor lists this part number" });
  } else {
    const builds = need > 0 ? stock / need : Infinity;
    if (stock <= 0) add({ code: "no_stock", points: 40, text: "no distributor has any in stock" });
    else if (builds < 1) add({ code: "short", points: 30, text: `only ${stock.toLocaleString("en-US")} in stock across distributors, ${need.toLocaleString("en-US")} needed` });
    else if (builds < 5) add({ code: "thin_stock", points: 15, text: `stock covers ${Math.floor(builds)} build${Math.floor(builds) === 1 ? "" : "s"}` });
    else if (builds < 20) add({ code: "thin_stock", points: 5, text: `stock covers ${Math.floor(builds)} builds` });
    if (lead !== null) {
      const base = lead > 26 ? 20 : lead > 12 ? 10 : lead > 8 ? 5 : 0;
      if (base) add({ code: "lead_time", points: builds < 5 ? base * 2 : base, text: `factory lead time ${lead} weeks${builds < 5 ? " and little stock to bridge it" : ""}` });
    }
    if (stock > 0) {
      if (filling === 1) add({ code: "single_distributor", points: 15, text: "only one distributor can fill the order" });
      else if (filling === 2) add({ code: "few_distributors", points: 5, text: "only two distributors can fill the order" });
    }
    if (worstPts) add({ code: "lifecycle", points: worstPts, text: worst });
  }
  if (alternates <= 0) add({ code: "no_alternate", points: 10, text: "no approved alternate (single source)" });
  const score = Math.min(100, factors.reduce((a, f) => a + f.points, 0));
  return { score, level: riskLevel(score), factors, stock, distributors: byVendor.size, lead_weeks: lead, lifecycle: worst };
}

export interface QuotedLine { key: string; need: number; best: Priced | null; risk: Risk | null; offers: Priced[] }
export interface QuoteSummary {
  lines: QuotedLine[];
  /** the best offer of each line added up, in dollars (offers in other currencies converted at USD_PER) */
  best_total_usd: number; priced: number; unpriced: number;
  /** each distributor alone: how many lines it can fill and what it costs */
  by_vendor: { vendor: string; vendor_name: string; lines: number; total: number; currency: string; complete: boolean }[];
  risk: Record<RiskLevel, number>;
}

/** Price and score a quoted BOM.  `lines` are the BOM lines with the quantity to buy and the count of approved alternates. */
export function summarize(lines: { key: string; need: number; alternates: number; chosen: boolean }[], quotes: LineQuote[]): QuoteSummary {
  const q = new Map(quotes.map((x) => [x.key, x]));
  const out: QuotedLine[] = []; let best = 0, priced = 0, unpriced = 0; const risk: Record<RiskLevel, number> = { low: 0, medium: 0, high: 0, critical: 0 };
  const vend = new Map<string, { vendor: string; vendor_name: string; lines: number; total: number; currency: string }>();
  for (const l of lines) {
    const lq = q.get(l.key); const offers = lq ? lq.offers : [];
    const b = bestOffer(offers, l.need);
    const r = l.chosen || offers.length ? supplyRisk(offers, l.need, l.alternates) : null;
    if (r) risk[r.level]++;
    if (b && b.usd !== null) { best += b.usd; priced++; } else unpriced++;
    const perVendor = new Map<string, Priced>();
    for (const o of offers) { const p = priceOffer(o, l.need); const have = perVendor.get(o.vendor); if (p.covers && p.usd !== null && (!have || !have.covers || (have.usd ?? Infinity) > p.usd)) perVendor.set(o.vendor, p); }
    for (const [v, p] of perVendor) { const e = vend.get(v) || { vendor: v, vendor_name: p.offer.vendor_name || v, lines: 0, total: 0, currency: p.currency }; e.lines++; e.total += p.currency === e.currency ? (p.total || 0) : toUsd(p.total || 0, p.currency) / (USD_PER[e.currency] ?? 1); vend.set(v, e); }
    out.push({ key: l.key, need: l.need, best: b, risk: r, offers: offers.map((o) => priceOffer(o, l.need)) });
  }
  const by_vendor = [...vend.values()].map((e) => Object.assign(e, { complete: e.lines === lines.length })).sort((a, b) => b.lines - a.lines || toUsd(a.total, a.currency) - toUsd(b.total, b.currency));
  return { lines: out, best_total_usd: best, priced, unpriced, by_vendor, risk };
}

/** What POST /api/parts/quote takes for BOM lines (the fields bom.ts collect gives each line). */
export function quoteItems(lines: { key: string; mpn: string; manufacturer: string; vendor: string | null; vendorId: string }[]): QuoteItem[] {
  return lines.filter((l) => l.mpn || (l.vendor && l.vendorId)).map((l) => ({ key: l.key, mpn: l.mpn || undefined, manufacturer: l.manufacturer || undefined, vendor: l.vendor || undefined, id: l.vendor ? l.vendorId : undefined }));
}
