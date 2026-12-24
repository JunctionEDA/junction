// dblib-source.ts — the project's database libraries (.kicad_dbl) in the symbol and footprint choosers.
//
// The Junction server connects to the company parts database a .kicad_dbl names (credentials from the
// project's secrets) and serves its rows: /api/projects/{id}/dblibs/search and /dblibs/part. A row is KiCad's
// database part (DATABASE_LIB): a symbol lib id, footprints, description, keywords and fields. Choosing one
// resolves the symbol (or the first footprint) from the project's own libraries, else the official KiCad
// libraries, and applies the row's fields, as KiCad's database library does when the part is placed.
import type { FetchedItem, LibItem, LibKind, LibrarySource, SourceContext } from "./sources";

export interface DbPart {
  dblib: string; library: string; key: string | null; id: string; symbol: string | null; footprints: string[];
  description: string | null; keywords: string | null; footprintFilters?: string | null;
  excludeFromSim?: boolean; excludeFromBom?: boolean; excludeFromBoard?: boolean;
  fields: { name: string; value: string | null; visible: boolean; inChooser: boolean; showName: boolean; inherit: boolean }[];
}

export const DBLIB_SOURCE_ID = "dblib";

async function getJson<T>(url: string): Promise<T> {
  const r = await fetch(url, { credentials: "same-origin" });
  if (!r.ok) {
    let msg = r.statusText;
    try { const j = await r.json() as { message?: string }; if (j && j.message) msg = j.message; } catch { /* not JSON */ }
    throw new Error(msg || `HTTP ${r.status}`);
  }
  return r.json() as Promise<T>;
}

/** The fields a placed part takes from its database row (DATABASE_LIB::GetSymbol + SCH_SYMBOL fields). */
export function dbFields(p: DbPart): Record<string, string> {
  const out: Record<string, string> = {};
  for (const f of p.fields || []) if (f && f.name && f.value != null) out[f.name] = String(f.value);
  if (p.footprints && p.footprints.length && !out.Footprint) out.Footprint = p.footprints[0];
  if (p.description && !out.Description) out.Description = p.description;
  return out;
}

/** Which source holds a lib id: a project library of that nickname, else the official libraries. */
export function libSourceFor(kind: LibKind, libId: string, projectLibNames: string[]): "project" | "official" {
  const lib = libId.slice(0, Math.max(0, libId.indexOf(":")));
  return projectLibNames.includes(lib) ? "project" : "official";
}

export function makeDblibSource(deps: {
  projectId(): string | null;
  /** The project has a .kicad_dbl (no request otherwise). */
  enabled?(): boolean;
  ctx(): SourceContext;
  projectLibNames(kind: LibKind): string[];
  fetchItem(kind: LibKind, item: LibItem, ctx: SourceContext): Promise<FetchedItem>;
}): LibrarySource {
  const base = () => { const id = deps.projectId(); if (!id) throw new Error("Open a project to use its database libraries."); return `/api/projects/${encodeURIComponent(id)}/dblibs`; };
  const rows = new Map<string, DbPart>();
  return {
    id: DBLIB_SOURCE_ID, label: "Database libraries", kinds: ["symbol", "footprint"],
    async search(query, kind) {
      if (!deps.projectId() || (deps.enabled && !deps.enabled()) || query.trim().length < 2) return [];
      const r = await getJson<{ parts: DbPart[] }>(`${base()}/search?q=${encodeURIComponent(query.trim())}&limit=60`);
      return (r.parts || []).filter((p) => kind === "symbol" ? !!p.symbol : p.footprints.length > 0).map((p) => {
        const id = `${p.dblib}|${p.id}`; rows.set(id, p);
        const shown = (p.fields || []).filter((f) => f.inChooser && f.value).map((f) => f.value).join(" ");
        return { id, name: p.key || p.id, description: p.description || "", keywords: [p.keywords, shown].filter(Boolean).join(" "), library: `${p.dblib} / ${p.library}` };
      });
    },
    async fetch(item, kind) {
      const bar = item.id.indexOf("|");
      const dblib = item.id.slice(0, bar), pid = item.id.slice(bar + 1);
      const p = await getJson<DbPart>(`${base()}/part?id=${encodeURIComponent(pid)}&dblib=${encodeURIComponent(dblib)}`).catch((e) => { const c = rows.get(item.id); if (c) return c; throw e; });
      const ref = kind === "symbol" ? p.symbol : p.footprints[0];
      if (!ref || ref.indexOf(":") < 1) throw new Error(`${p.id} has no ${kind} in its database row.`);
      const src = libSourceFor(kind, ref, deps.projectLibNames(kind));
      const name = ref.slice(ref.indexOf(":") + 1);
      const got = await deps.fetchItem(kind, { id: ref, name, library: ref.slice(0, ref.indexOf(":")), source: src }, deps.ctx());
      const fields = dbFields(p);
      if (kind === "symbol") { fields.Value = fields.Value || p.key || name; return { ...got, fields: { ...(got.fields || {}), ...fields } }; }
      return { ...got, fields: { Value: fields.Value || p.key || name } };
    },
  };
}
