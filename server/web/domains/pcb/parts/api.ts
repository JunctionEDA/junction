// api.ts — the server's vendor-part and saved-library endpoints (server/src/parts).
import { allAssemblyClasses } from "../library/part-filters";
import { partsFetch } from "./transport";

export interface PriceBreak { qty: number; price: number; currency: string }

/** What a vendor says about a part (a search hit, or the head of a fetched part). */
export interface PartInfo {
  vendor: string; vendor_name: string; vendor_id: string; mpn: string; manufacturer: string; description: string;
  package: string; category: string; datasheet: string; image: string; url: string; stock: number | null;
  prices: PriceBreak[]; attributes: Record<string, string>; assembly: string; lifecycle: string; cached?: boolean;
}

export interface PartCad {
  /** `vendor` is "lcsc", or "kicad" when the drawings are KiCad's standard library matched by package. */
  source: { vendor: string; vendor_id: string; package?: string }; lib: string; reference: string;
  symbol: { name: string; lib_id: string; sexpr: string; units: number; pins: number; generic?: boolean } | null;
  footprint: { name: string; fpid: string; sexpr: string; pads: number; through_hole: boolean } | null;
  model: { title: string; url: string } | null;
}

/** A fetched part: its data, the KiCad drawings when there are any, and the fields a placed symbol carries. */
export interface Part extends PartInfo {
  cad: PartCad | null; fields: Record<string, string>; fetched_at: string | null; stale: boolean; stale_reason: string | null;
  /** The Value a placed part carries: "220Ω", "100nF" for a passive, else the manufacturer part number. */
  value?: string;
  /** The server's copy of the vendor's product photo (/api/parts/image?…), when the vendor has one. */
  photo?: string | null;
}

/** What POST /api/parts/status says about a part: enough for the lifecycle and stock marks, no drawings. */
export interface PartStatus { vendor: string; id: string; vendor_name?: string; mpn?: string; manufacturer?: string; lifecycle?: string; lifecycle_from?: string; stock?: number | null; stale?: boolean; error?: string }

export interface Vendor {
  id: string; name: string; note: string; signup: string; configured: boolean; key_source: string | null; drawings: boolean;
  fields: { id: string; label: string }[];
}

export interface LibrarySummary {
  id: string; name: string; description: string; project_id: string | null; project_name: string | null;
  owner_login: string; mine: boolean; items: number; can_edit: boolean; updated_at: string;
}

export interface LibraryItem {
  id: string; vendor: string; vendor_name: string; vendor_id: string; mpn: string; manufacturer: string; note: string;
  cached: boolean; has_cad: boolean; description: string; package: string; stock: number | null; prices: PriceBreak[];
  datasheet: string; url: string; assembly: string;
}

export interface Library {
  id: string; name: string; nickname: string; description: string; project_id: string | null; project_name: string | null;
  mine: boolean; can_edit: boolean; items: LibraryItem[];
}

export class ApiError extends Error {
  constructor(public status: number, public code: string, message: string) { super(message); }
}

async function call<T>(method: string, path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
  let r: Response;
  try {
    r = await partsFetch(path, { method, signal, credentials: "same-origin", headers: body !== undefined ? { "Content-Type": "application/json" } : undefined, body: body !== undefined ? JSON.stringify(body) : undefined });
  } catch (e) {
    if (signal?.aborted) throw e;
    throw new ApiError(0, "offline", "The server could not be reached.");
  }
  let j: unknown = null;
  try { j = await r.json(); } catch (e) { if (signal?.aborted) throw e; /* an empty or non-JSON body */ }
  if (!r.ok) {
    const e = (j || {}) as { error?: string; message?: string };
    throw new ApiError(r.status, e.error || "error", r.status === 401 ? "Sign in to use vendor parts." : e.message || `The server answered ${r.status}.`);
  }
  return j as T;
}

const qs = (o: Record<string, string | undefined>) => Object.entries(o).filter(([, v]) => v !== undefined && v !== "").map(([k, v]) => `${k}=${encodeURIComponent(v as string)}`).join("&");

export const api = {
  vendors: () => call<{ vendors: Vendor[] }>("GET", "/api/parts/vendors").then((r) => r.vendors),
  /** `drawn`: only parts that come with a symbol and a footprint (what the part choosers list). */
  /** `chooser`: a part chooser asks, so a vendor this person turned off answers with nothing (library/shown-sources.ts). */
  search: (q: string, vendor: string, opts: { drawn?: boolean; chooser?: boolean; assembly?: readonly string[]; signal?: AbortSignal } = {}) => {
    const assembly = (vendor === "lcsc" || vendor === "all") && opts.assembly && !allAssemblyClasses(opts.assembly) ? opts.assembly.join(",") : undefined;
    const query = qs({ q, vendor, drawn: opts.drawn ? "1" : undefined, chooser: opts.chooser ? "1" : undefined, assembly });
    return call<{ results: PartInfo[]; errors: { vendor: string; code: string; message: string }[]; hidden?: number; skipped?: string[] }>("GET", `/api/parts/search?${query}`, undefined, opts.signal);
  },
  /** The vendor parts this person placed lately, newest first (web and desktop share the list). */
  recent: (limit = 20, signal?: AbortSignal) => call<{ results: (PartInfo & { used_at?: string })[] }>("GET", `/api/parts/recent?limit=${limit}`, undefined, signal).then((r) => r.results),
  /** A part was placed: first in the recent list. */
  remember: (vendor: string, id: string) => call<{ ok: boolean }>("POST", "/api/parts/recent", { vendor, id }),
  forgetRecent: (vendor?: string, id?: string) => call<{ ok: boolean }>("DELETE", `/api/parts/recent${vendor ? `?${qs({ vendor, id })}` : ""}`),
  part: (vendor: string, id: string, opts: { lib?: string; refresh?: boolean } = {}) => call<Part>("GET", `/api/parts/part?${qs({ vendor, id, lib: opts.lib, refresh: opts.refresh ? "1" : undefined })}`),
  status: (items: { vendor: string; id: string }[]) => call<{ parts: PartStatus[] }>("POST", "/api/parts/status", { items }).then((r) => r.parts),
  quote: (items: import("./supply").QuoteItem[], opts: { vendors?: string[]; refresh?: boolean } = {}) => call<import("./supply").QuoteReply>("POST", "/api/parts/quote", { items, vendors: opts.vendors, refresh: opts.refresh || undefined }),
  linkCad: (vendor: string, id: string, lcsc: string | null, lib?: string) => call<Part>("PUT", `/api/parts/cad?${qs({ vendor, id, lib })}`, { lcsc }),
  libraries: (project?: string | null) => call<{ libraries: LibrarySummary[] }>("GET", `/api/libraries${project ? `?project=${project}` : ""}`).then((r) => r.libraries),
  library: (id: string) => call<Library>("GET", `/api/libraries/${id}`),
  createLibrary: (name: string, project_id?: string | null) => call<Library>("POST", "/api/libraries", { name, project_id: project_id || undefined }),
  updateLibrary: (id: string, body: { name?: string; description?: string; project_id?: string | null }) => call<Library>("PATCH", `/api/libraries/${id}`, body),
  deleteLibrary: (id: string) => call<{ ok: boolean }>("DELETE", `/api/libraries/${id}`),
  addItem: (id: string, vendor: string, vendor_id: string) => call<Library>("POST", `/api/libraries/${id}/items`, { vendor, vendor_id }),
  setNote: (id: string, item: string, note: string) => call<Library>("PATCH", `/api/libraries/${id}/items/${item}`, { note }),
  removeItem: (id: string, item: string) => call<Library>("DELETE", `/api/libraries/${id}/items/${item}`),
  refreshLibrary: (id: string) => call<{ refreshed: number; failed: { vendor: string; vendor_id: string; message: string; kept: boolean }[]; library: Library }>("POST", `/api/libraries/${id}/refresh`),
  exportUrl: (id: string) => `/api/libraries/${id}/export.zip`,
};
