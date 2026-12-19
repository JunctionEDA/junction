// price-chip.ts — a part's price and stock line (shown in Choose Symbol / Choose Footprint, library/price-details.ts),
// the twin of VENDOR_BOM::PriceChip in common/collab/vendor_bom.cpp (the desktop chooser and the engine kind
// price_chip answer from that one); tools/wasm-engine/compare/price-chip-test.cjs checks the two agree.
// Asking a distributor is POST /api/parts/quote with the one item; this file turns its line into the chip.
import { vendorRef } from "./bom";
import { CHOICES_FIELD, parseChoices } from "./bom-checks";
import { partHealth } from "./lifecycle";
import { bestOffer, supplyRisk, type LineQuote, type QuoteItem, type RiskLevel } from "./supply";

export interface PriceChip {
  state: "none" | "ask" | "unpriced" | "priced";
  item: QuoteItem | null; qty: number; level: RiskLevel | "none"; text: string; why: string;
  mpn?: string; manufacturer?: string; stock?: number; distributors?: number; lead_weeks?: number | null; score?: number; factors?: string[]; offers?: number;
  unit?: number; currency?: string; buy?: number; total?: number | null; usd?: number | null;
  vendor?: string; vendor_name?: string; vendor_id?: string; url?: string; lifecycle?: string; health?: string;
}

const SIGN: Record<string, string> = { USD: "$", EUR: "€", GBP: "£", CNY: "¥", JPY: "¥", CAD: "CA$", AUD: "A$", INR: "₹" };
/** A price with its currency sign: four decimals under 0.1, three under 10, else two. */
export function moneyText(value: number, currency: string): string {
  const cur = (currency || "USD").toUpperCase(), n = value.toFixed(value < 0.1 ? 4 : value < 10 ? 3 : 2);
  return SIGN[cur] ? SIGN[cur] + n : `${n} ${cur}`;
}

const grouped = (n: number): string => n.toLocaleString("en-US");

export interface ListingPriceBreak { qty: number; price: number; currency: string; text: string }
export interface ListingPrice {
  breaks: ListingPriceBreak[]; unit: number | null; currency: string | null; min_qty: number | null; stock: number | null;
  price_text: string; stock_text: string; text: string;
}
/** A vendor listing's price and stock as the choosers show them (vendor rows and details, MCP find_parts): breaks sorted
 *  by quantity, the smallest break's unit price, and short texts.  Twin of VENDOR_BOM::ListingPrice. */
export function listingPrice(prices: unknown, stock: unknown): ListingPrice {
  const breaks: ListingPriceBreak[] = [];
  if (Array.isArray(prices)) for (const p of prices as Array<{ qty?: unknown; price?: unknown; currency?: unknown }>) {
    if (!p || typeof p !== "object" || typeof p.price !== "number" || !(p.price > 0)) continue;
    const qty = typeof p.qty === "number" ? Math.max(1, p.qty) : 1, cur = (typeof p.currency === "string" && p.currency ? p.currency : "USD").toUpperCase();
    breaks.push({ qty, price: p.price, currency: cur, text: moneyText(p.price, cur) });
  }
  breaks.sort((a, b) => a.qty - b.qty);
  const first = breaks[0];
  const price_text = first ? first.text + (first.qty > 1 ? ` at ${grouped(first.qty)}+` : "") : "No price";
  const n = typeof stock === "number" ? Math.trunc(stock) : null;
  const stock_text = n === null ? "Stock unknown" : n <= 0 ? "Out of stock" : `${grouped(n)} in stock`;
  return { breaks, unit: first ? first.price : null, currency: first ? first.currency : null, min_qty: first ? first.qty : null, stock: n, price_text, stock_text, text: `${price_text} · ${stock_text}` };
}

/** The quote request for a part's fields, or null when it names no part. */
export function priceChipItem(fields: Record<string, string>, key = "chip"): QuoteItem | null {
  const r = vendorRef(fields), hasVendor = !!r.vendor && !!r.vendorId;
  if (!r.mpn && !hasVendor) return null;
  const item: QuoteItem = { key };
  if (r.mpn) item.mpn = r.mpn;
  if (r.manufacturer) item.manufacturer = r.manufacturer;
  if (hasVendor) { item.vendor = r.vendor; item.id = r.vendorId; }
  return item;
}

/** The chip for a part's fields, given the quote line (undefined while it is being asked) and the quantity to build. */
export function priceChip(fields: Record<string, string>, line: LineQuote | null | undefined, qty = 1): PriceChip {
  const ref = vendorRef(fields), item = priceChipItem(fields, "chip"); qty = qty > 0 ? qty : 1;
  if (!item) return { state: "none", item: null, qty, level: "none", text: "No part number", why: "Add an MPN (with Manufacturer) or an LCSC, Mouser, DigiKey or Farnell part number field to see its price and stock." };
  if (!line || typeof line !== "object") return { state: "ask", item, qty, level: "none", text: "Pricing...", why: "" };
  const offers = Array.isArray(line.offers) ? line.offers : [];
  const mpn = line.mpn || ref.mpn, maker = line.manufacturer || ref.manufacturer;
  let alternates = 0;
  for (const [k, v] of Object.entries(fields)) if (k === CHOICES_FIELD) alternates = parseChoices(v).length;
  const risk = supplyRisk(offers, qty, alternates), best = bestOffer(offers, qty);
  const factors = risk.factors.filter((f) => f.code !== "no_alternate").map((f) => f.text);
  const out: PriceChip = { state: "unpriced", item, qty, mpn, manufacturer: maker, stock: risk.stock, distributors: risk.distributors, lead_weeks: risk.lead_weeks, level: risk.level, score: risk.score, factors, offers: offers.length, text: "", why: "" };
  const stock = `${risk.stock.toLocaleString("en-US")} in stock`;
  if (!offers.length) return { ...out, text: "Not listed", why: `no distributor lists ${mpn || "this part"}`, level: "critical" };
  if (!best || typeof best.unit !== "number") return { ...out, text: `No price · ${stock}`, why: factors.length ? factors[0] : "no distributor gives a price" };
  const o = best.offer, health = partHealth(o, qty), unit = best.unit, currency = best.currency;
  const vendorName = o.vendor_name || o.vendor || "";
  return { ...out, state: "priced", unit, currency, buy: best.buy, total: best.total, usd: best.usd, vendor: o.vendor || "", vendor_name: vendorName, vendor_id: o.vendor_id || "", url: o.url || "",
    lifecycle: health.lifecycle, health: health.label, text: `${moneyText(unit, currency)} · ${stock}`,
    why: [`${moneyText(unit, currency)} each at ${vendorName} for ${best.buy.toLocaleString("en-US")}`, ...factors].join("; ") };
}

/** Ask the distributors for one part (POST /api/parts/quote) and answer its chip; a failed ask says so in `text`. */
export async function quotePriceChip(fields: Record<string, string>, qty = 1, refresh = false): Promise<PriceChip> {
  const item = priceChipItem(fields, "chip");
  if (!item) return priceChip(fields, null, qty);
  try {
    const r = await fetch("/api/parts/quote", { method: "POST", credentials: "same-origin", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ items: [item], refresh: refresh || undefined }) });
    if (!r.ok) return { ...priceChip(fields, null, qty), state: "unpriced", text: "Price unavailable", why: `the server answered ${r.status}` };
    const j = await r.json() as { lines?: LineQuote[]; not_configured?: string[] };
    const line = (j.lines || []).find((l) => l.key === "chip") || (j.lines || [])[0];
    return line ? priceChip(fields, line, qty) : { ...priceChip(fields, null, qty), state: "unpriced", text: "Price unavailable", why: "no answer for this part" };
  } catch (e) { return { ...priceChip(fields, null, qty), state: "unpriced", text: "Price unavailable", why: e instanceof Error ? e.message : String(e) }; }
}
