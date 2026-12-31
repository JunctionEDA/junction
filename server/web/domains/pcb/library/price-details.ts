// library/price-details.ts — price and stock in the Choose Symbol / Choose Footprint details pane.  A vendor row
// (the Vendors group) carries its listing from the search: its price breaks, currency and stock are shown at once
// (listingPrice, twin of VENDOR_BOM::ListingPrice).  Any other symbol whose fields name a part (an LCSC, Mouser,
// DigiKey or Farnell number, or MPN + Manufacturer, as an "-- Already Placed --" vendor part has) is quoted with
// POST /api/parts/quote, as the canvas price chip is (priceChip, twin of VENDOR_BOM::PriceChip), and kept for the page.
import { listingPrice, moneyText, priceChip, priceChipItem } from "../parts/price-chip";
import type { LineQuote } from "../parts/supply";
import type { LibItem } from "./sources";

const esc = (s: unknown): string => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const row = (name: string, cell: string): string => `<tr><td><b>${esc(name)}</b></td><td>${cell}</td></tr>`;

/** What a vendor search result tells the chooser beyond its row text. */
export interface Listing { vendor_name?: string; vendor_id?: string; prices?: unknown; stock?: unknown; url?: string; lead_weeks?: number | null; lifecycle?: string; assembly?: string }

/** The vendor row's price and stock, as rows of the details table. */
export function listingRows(l: Listing): string {
  const p = listingPrice(l.prices, l.stock);
  const at = l.vendor_name ? ` at ${esc(l.vendor_name)}` : "";
  let html = row("Price", p.breaks.length ? `${esc(p.price_text)} each${at}` : `No price${at}`);
  if (p.breaks.length > 1) html += row("Price breaks", p.breaks.slice(0, 10).map((b) => `${esc(b.qty.toLocaleString("en-US"))}+: ${esc(b.text)}`).join(" &nbsp; "));
  if (p.currency) html += row("Currency", esc(p.currency));
  html += row("Stock", esc(p.stock_text) + (typeof l.lead_weeks === "number" && l.lead_weeks > 0 ? esc(` (lead time ${l.lead_weeks} weeks)`) : ""));
  if (l.url) html += row("Vendor page", `<a href="${esc(l.url)}">${esc(l.url.length > 75 ? l.url.slice(0, 72) + "..." : l.url)}</a>`);
  return html;
}

const quotes = new Map<string, LineQuote | "failed" | Promise<void>>();
let signedOut = false;

/** The quoted price and stock of a part named by its fields: rows for the details table, or "" when the fields name
 *  no part.  `ready` runs when a quote that was still being asked comes back. */
export function quotedRows(fields: Record<string, string>, ready: () => void): string {
  const item = priceChipItem(fields, "chip");
  if (!item || signedOut) return "";
  const key = JSON.stringify(item), got = quotes.get(key);
  if (got === undefined) {
    quotes.set(key, (async () => {
      try {
        const r = await fetch("/api/parts/quote", { method: "POST", credentials: "same-origin", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ items: [item] }) });
        if (r.status === 401 || r.status === 403) { signedOut = true; quotes.delete(key); ready(); return; }
        const j = r.ok ? await r.json() as { lines?: LineQuote[] } : { lines: [] };
        quotes.set(key, (j.lines || []).find((l) => l.key === "chip") || (j.lines || [])[0] || "failed");
      } catch { quotes.set(key, "failed"); }
      ready();
    })());
  }
  if (got === undefined || got instanceof Promise) return row("Price", "<i>Asking the distributors...</i>");
  if (got === "failed") return row("Price", "Price unavailable");
  const c = priceChip(fields, got, 1);
  if (c.state === "none") return "";
  let html = row("Price", typeof c.unit === "number" ? `${esc(moneyText(c.unit, c.currency || "USD"))} each${c.vendor_name ? ` at ${esc(c.vendor_name)}` : ""}` : "No price");
  if (c.currency) html += row("Currency", esc(c.currency));
  html += row("Stock", typeof c.stock === "number" ? esc(c.stock > 0 ? `${c.stock.toLocaleString("en-US")} in stock${c.distributors && c.distributors > 1 ? ` across ${c.distributors} distributors` : ""}` : "Out of stock") : "Stock unknown");
  if (c.url) html += row("Vendor page", `<a href="${esc(c.url)}">${esc(c.url.length > 75 ? c.url.slice(0, 72) + "..." : c.url)}</a>`);
  return html;
}

/** The price rows for a chooser item: its vendor listing, else a quote for the part its fields name. */
export function priceRows(it: LibItem, fields: Record<string, string>, ready: () => void): string {
  if (it.listing) return listingRows(it.listing);
  return quotedRows(fields, ready);
}

/** Put the rows into the details pane's table (GenerateAliasInfo ends with it), or under it. */
export function withPriceRows(detailsHtml: string, rows: string): string {
  if (!rows) return detailsHtml;
  return detailsHtml.endsWith("</table>") ? detailsHtml.slice(0, -"</table>".length) + rows + "</table>" : detailsHtml + `<table border=0>${rows}</table>`;
}
