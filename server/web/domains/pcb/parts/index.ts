// index.ts — vendor parts in the web editor (bundled to static/dist/parts.js).
//
// Loaded after the tool modules and before the editor, it
//   * publishes window.KiCadParts (open the dialog, place a part by reference),
//   * adds "Add Part from Vendor…" and "Part Libraries…" to the schematic and board Tools
//     menus, through the modules' own action tables so the menus need no change,
//   * and offers the vendors as a source to the editor's symbol and footprint choosers
//     (window.KiCadLibrary) when that module is present.
import { api, type Part, type PartInfo } from "./api";
import { vendorReplies, vendorSearch } from "./vendor-search";
import type { LibrarySource } from "../library/sources";
import { defaultPartFilters, matchesPart, selectedVendors } from "../library/part-filters";
import { placePart } from "./place";
import { listingPrice } from "./price-chip";
import { autoSplitSymbol } from "../engine/bridge";
import { autoSplitPins } from "../dialogs/prefs";
import { closeParts, isOpen, openParts, setEditor } from "./ui";
import { hiddenSources, hiddenSourcesNow, onShownSourcesChanged, PART_SOURCES } from "../library/shown-sources";

/** The chooser group's name: the vendors part search asks, as "Vendors (LCSC, DigiKey)". */
function vendorsLabel(hide: Set<string> | null): string {
  const names = PART_SOURCES.filter((s) => s.id !== "kicad" && !(hide && hide.has(s.id))).map((s) => s.label);
  return `Vendors (${names.join(", ")})`;
}

const W = window as unknown as {
  CollabTools?: CollabToolsApi; KiCadLibrary?: { registerSource?(s: LibrarySource): void };
  KiCadParts?: unknown;
};

let lastCtx: ToolCtx | null = null;
setEditor(() => lastCtx, placePart);

function installActions(): void {
  const tools = W.CollabTools; if (!tools) return;
  for (const m of [tools.sch, tools.pcb] as (ToolModule | undefined)[]) {
    if (!m) continue;
    if (m.actions && m.actions.vendorParts) continue;
    // a module may publish a frozen table: extend a copy rather than the table itself
    try {
      m.actions = {
        ...(m.actions || {}),
        vendorParts: { label: "Add Part from Vendor…", key: null, menu: "Tools", run(ctx: ToolCtx) { lastCtx = ctx; openParts({ ctx }); } },
        vendorBom: { label: "Bill of Materials with Vendor Prices…", key: null, menu: "Tools", run(ctx: ToolCtx) { lastCtx = ctx; openParts({ ctx, tab: "bom" }); } },
        vendorLibraries: { label: "Part Libraries…", key: null, menu: "Tools", run(ctx: ToolCtx) { lastCtx = ctx; openParts({ ctx, tab: "libraries" }); } },
      };
    } catch (e) { console.warn("vendor parts: could not add the menu entries", e); }
  }
}

/** Vendor search inside the editor's own Choose Symbol / Choose Footprint dialogs. */
function registerSource(): boolean {
  const lib = W.KiCadLibrary; if (!lib || !lib.registerSource) return false;
  const split = (id: string): [string, string] => { const i = id.indexOf(":"); return [id.slice(0, i), id.slice(i + 1)]; };
  lib.registerSource({
    // names the vendors this person keeps in part search (right-click > Show in Search registers it again)
    id: "vendors", label: vendorsLabel(hiddenSourcesNow()), kinds: ["symbol", "footprint"],
    async configuredVendors() { return (await api.vendors()).filter((v) => v.configured).map((v) => v.id); },
    async search(query, _kind, partial, filters = defaultPartFilters(), signal) {
      const q = query.trim();
      // the row leads with the unit price and stock (Description column); the details pane lists the price breaks
      const row = (p: PartInfo) => ({ id: `${p.vendor}:${p.vendor_id}`, name: p.mpn || p.vendor_id, description: [listingPrice(p.prices, p.stock).text, p.assembly, p.manufacturer, p.description].filter(Boolean).join(" — "), keywords: `${p.vendor_id} ${p.package}`, library: p.vendor_name, origin: p.vendor,
        listing: { vendor_name: p.vendor_name, vendor_id: p.vendor_id, assembly: p.assembly, prices: p.prices, stock: p.stock, url: p.url, lead_weeks: (p as PartInfo & { lead_weeks?: number | null }).lead_weeks ?? null } });
      // An empty search box lists the vendor parts this person placed lately (also in the desktop choosers)
      const vendors = selectedVendors(filters, await hiddenSources(), q);
      if (!vendors.length || signal?.aborted) return [];
      if (!q) {
        const cache = vendorSearch(q, signal);
        try { return (await (cache.recent ??= api.recent(20, signal))).filter((p) => vendors.includes(p.vendor) && matchesPart(filters, p)).map(row); }
        catch { return []; }
      }
      if (q.length < 2) return [];
      // Append in arrival order so a slower vendor can't move a row under the pointer.
      const got: PartInfo[] = [];
      const failures: string[] = [];
      await Promise.all(vendorReplies(q, vendors, filters.assembly, signal).map(({ reply }) => reply.then((r) => {
        if (signal?.aborted) return;
        const hits = r.results.filter((p) => matchesPart(filters, p));
        got.push(...hits);
        for (const e of r.errors || []) if (e.code !== "vendor_not_configured") failures.push(e.message);
        if (hits.length) partial?.(got.map(row));
      }, (e: unknown) => { const err = e as { code?: string; message?: string }; if (err.code !== "vendor_not_configured") failures.push(err.message || String(e)); })));
      const all = got.map(row);
      if (!all.length && failures.length) throw new Error(failures[0]);
      return all;
    },
    accepted(item) { const [vendor, id] = split(item.id); void api.remember(vendor, id).catch(() => { /* the list is a convenience */ }); },
    async fetch(item, kind) {
      const [vendor, id] = split(item.id); const p = await api.part(vendor, id);
      const fields = { ...p.fields, ...(p.datasheet ? { Datasheet: p.datasheet } : {}) };
      if (!p.cad || (kind === "symbol" ? !p.cad.symbol : !p.cad.footprint)) throw new Error(`No ${kind} is available for ${p.mpn || id}.`);
      // a big part comes in split into units by function (the desktop's AutoSplitSymbol)
      const units = kind === "symbol" ? await autoSplitSymbol(p.cad.symbol!.sexpr, autoSplitPins(), false) : null;
      if (units && units.split && lastCtx) lastCtx.toast(units.message, 8000);
      return kind === "symbol"
        ? { libId: p.cad.symbol!.lib_id, symbol: units ? units.symbol : p.cad.symbol!.sexpr, fields: { Value: p.value || p.mpn || p.cad.symbol!.name, Footprint: p.cad.footprint ? p.cad.footprint.fpid : "", ...fields } }
        : { fpid: p.cad.footprint!.fpid, footprint: p.cad.footprint!.sexpr, fields: { Value: p.value || p.mpn || p.cad.footprint!.name, ...fields } };
    },
  });
  return true;
}

W.KiCadParts = {
  /** Open the dialog.  `ctx` is the editor's tool context; without one the dialog browses and manages libraries only. */
  open(opts?: { ctx?: ToolCtx; tab?: "search" | "libraries" | "bom"; query?: string }) { if (opts && opts.ctx) lastCtx = opts.ctx; openParts(opts || {}); },
  close: closeParts,
  isOpen,
  /** Fetch a part by reference and put it on the cursor: the same thing the dialog's Place button does. */
  async place(ctx: ToolCtx, vendor: string, id: string, lib?: string): Promise<boolean> { const p: Part = await api.part(vendor, id, { lib }); const ok = await placePart(ctx, p); if (ok) void api.remember(vendor, id).catch(() => undefined); return ok; },
  api,
};

installActions();
// the board tools arrive after the page has started (web/domains/pcb/editor/pcbtools-loader.ts): their menu gets the entries then
window.addEventListener("kc-pcb-tools", installActions);
// the group's name follows the vendors kept in part search
const relabel = () => { if (W.KiCadLibrary && W.KiCadLibrary.registerSource) registerSource(); };
onShownSourcesChanged(relabel);
void hiddenSources().then((h) => { if (h.size) relabel(); });
if (!registerSource()) {
  // the library module may load after this script
  let tries = 0; const t = setInterval(() => { if (registerSource() || ++tries > 40) clearInterval(t); }, 250);
}
document.addEventListener("DOMContentLoaded", installActions);

// A link can ask for the dialog: /p/{id}/edit?parts=search|libraries|bom and /?parts=libraries.
// The desktop app's Vendor Parts menu entry opens such a link; a part placed here reaches the
// desktop through the collaboration session.
(function openFromLink() {
  const want = new URLSearchParams(location.search).get("parts"); if (!want) return;
  const tab = want === "libraries" || want === "bom" ? want : "search";
  const action = tab === "libraries" ? "vendorLibraries" : tab === "bom" ? "vendorBom" : "vendorParts";
  const app = () => (window as unknown as { CollabApp?: { getState(): { document?: { hasDoc?: boolean } }; dispatch(a: unknown): void } }).CollabApp;
  let tries = 0;
  const t = setInterval(() => {
    const inEditor = /^\/p\/[0-9a-f-]{36}\/edit/.test(location.pathname); const a = app();
    if (inEditor) {
      if (a && a.getState().document && a.getState().document!.hasDoc) { clearInterval(t); if (!isOpen()) a.dispatch({ type: "action", id: "module:" + action }); }
    } else if (document.readyState !== "loading") { clearInterval(t); if (!isOpen()) openParts({ tab: tab === "bom" ? "libraries" : tab }); }
    if (++tries > 120) clearInterval(t);
  }, 250);
})();
