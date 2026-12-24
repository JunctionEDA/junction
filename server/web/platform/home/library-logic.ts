// library-logic.ts — what the Library page (LibraryPage.tsx) works out without the DOM: the items of /api/library, the
// labels on a card, and the link that places a block in a project.  Tested by static/tests/library-page.test.js.

export type Scope = "mine" | "community";
export type Kind = "all" | "blocks" | "parts";
export type Visibility = "private" | "team" | "public";

export interface BlockItem {
  kind: "block"; id: string; name: string; description: string; keywords?: string; category?: string; owner: string;
  official?: boolean; license?: string; uses: number; visibility: Visibility; team_id?: string | null; parts: number;
  has_sch: boolean; has_pcb: boolean; mine: boolean; updated_at: string;
}
export interface PartsItem {
  kind: "parts"; id: string; name: string; description: string; owner: string; items: number; sample: string[];
  visibility: Visibility; team_id?: string | null; uses: number; mine: boolean; can_edit: boolean; updated_at: string;
}
export type LibraryItem = BlockItem | PartsItem;

/** The full block (GET /api/public/design-blocks/{id}). */
export interface BlockFull extends BlockItem { sch: string | null; pcb: string | null; meta: string | null }

export const VISIBILITY_LABEL: Record<Visibility, string> = { private: "Only me", team: "My team", public: "Everyone" };

export function libraryUrl(scope: Scope, kind: Kind, q: string): string {
  const p = new URLSearchParams({ scope, kind });
  if (q.trim()) p.set("q", q.trim());
  return "/api/library?" + p.toString();
}

/** The short line under a card's name: what is in it. */
export function cardLine(it: LibraryItem): string {
  if (it.kind === "parts") return it.items === 1 ? "1 part" : `${it.items} parts`;
  const what = it.has_sch && it.has_pcb ? "Schematic + layout" : it.has_pcb ? "Layout only" : "Schematic only";
  return it.parts ? `${what} · ${it.parts} part${it.parts === 1 ? "" : "s"}` : what;
}

/** Who made it, as the card says it. */
export const byLine = (it: LibraryItem): string => (it.kind === "block" && it.official ? "Junction" : it.owner);

/** The editor link that adds a block to a project's library and places it on the schematic. */
export const useInProjectUrl = (projectId: string, blockId: string): string => `/p/${projectId}/edit?block=${encodeURIComponent(blockId)}`;

/** The block id a project link asks to place (?block=), or null. */
export function blockFromLink(search: string): string | null {
  const v = new URLSearchParams(search).get("block");
  return v && /^[0-9a-f-]{36}$/i.test(v) ? v.toLowerCase() : null;
}

/** The empty-state sentence for a scope, kind and search. */
export function emptyText(scope: Scope, kind: Kind, q: string): string {
  if (q.trim()) return `Nothing matches “${q.trim()}”.`;
  const what = kind === "blocks" ? "design blocks" : kind === "parts" ? "part libraries" : "blocks or part libraries";
  return scope === "mine"
    ? `You have no ${what} yet. Select a circuit in the editor and choose Save as Block, or add one from Community.`
    : `Nobody has shared ${what} yet.`;
}
