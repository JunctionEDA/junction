// shared/cad-presets.ts — what a person makes once in Mechanical CAD and uses again in any project, kept on their
// account (server/src/cad_presets.rs): drawing templates, sheet metal rules.  A preset is theirs alone, or shared
// with one team they are in: the team's members use it, its owner changes it.  Its id stays the same when it is
// renamed or written over, so a document can remember which preset something came from.
//
// The page calls it with the browser's own sign-in; the assistant's host hands in how it reaches the server:
//
//   const rules = presetStore<SheetMetalRule>("sheet_metal_rule");                 // on a page
//   const rules = presetStore<SheetMetalRule>("sheet_metal_rule", (path, init) => …);   // in the MCP host
//   for (const p of await rules.list()) …p.data
//   await rules.save({ name: "1.5 mm steel", data });      // throws PresetNameTaken when that name is in use
//   await rules.save({ name: "1.5 mm steel", data, replace: true });
//
// The server does not look inside `data`: each kind checks its own (`clean`) as it is read.

export type PresetKind = "drawing_template" | "sheet_metal_rule";

export interface Preset<T> {
  id: string; kind: PresetKind; name: string; description: string;
  /** who made it (their sign-in name), and whether that is the person asking: only they may change it */
  owner: string; owner_id: number; mine: boolean;
  /** the team it is shared with */
  team_id: string | null; team: string | null;
  updated_at: string;
  data: T;
}
export interface PresetDraft<T> { name: string; description?: string; data: T; team_id?: string | null; /** write over my own of the same name */ replace?: boolean }

/** A preset of mine already has this name (letters' case does not matter): offer to write over it (`replace`). */
export class PresetNameTaken extends Error { constructor(message: string) { super(message); this.name = "PresetNameTaken"; } }

/** Ask the server: the parsed answer, or an Error with the server's own words (and its machine code in `code`). */
export type PresetRequest = (path: string, init?: { method?: string; body?: string; headers?: Record<string, string> }) => Promise<unknown>;

/** How a page asks: with the browser's own sign-in. */
export const pageRequest: PresetRequest = async (path, init) => {
  const r = await fetch(path, { credentials: "same-origin", ...init });
  const body = await r.json().catch(() => null) as { error?: string; message?: string } | null;
  if (!r.ok) throw Object.assign(new Error((body && body.message) || (r.status === 401 ? "Sign in to use what is saved on your account." : `The server answered ${r.status}.`)), { code: body && body.error, status: r.status });
  return body;
};

export interface PresetStore<T> {
  /** mine and my teams', by name */
  list(): Promise<Preset<T>[]>;
  get(id: string): Promise<Preset<T>>;
  save(p: PresetDraft<T>): Promise<{ id: string; name: string }>;
  change(id: string, p: { name?: string; description?: string; data?: T; team_id?: string | null }): Promise<void>;
  remove(id: string): Promise<void>;
}

/** The presets of one kind.  `clean` reads what is stored: it gives the preset's data back, or null to leave it out (one a newer version wrote, say). */
export function presetStore<T>(kind: PresetKind, request: PresetRequest = pageRequest, clean?: (data: unknown) => T | null): PresetStore<T> {
  const base = "/api/cad/presets";
  const read = (p: Preset<unknown>): Preset<T> | null => { const data = clean ? clean(p.data) : (p.data as T); return data === null ? null : { ...p, data }; };
  const send = (path: string, method: string, body?: unknown): Promise<unknown> =>
    request(path, { method, ...(body === undefined ? {} : { body: JSON.stringify(body), headers: { "content-type": "application/json" } }) }).catch((e: unknown) => {
      const x = e as { code?: string; message?: string };
      // the code where the caller passes it on; the server's own sentence where only that arrives
      if (x && (x.code === "name_taken" || /^you already have a .+ called /.test(x.message || ""))) throw new PresetNameTaken(x.message || "that name is in use");
      throw e;
    });
  return {
    async list() { const r = await request(`${base}?kind=${encodeURIComponent(kind)}&full=1`) as { presets?: Preset<unknown>[] }; return (r.presets || []).map(read).filter((p): p is Preset<T> => !!p); },
    async get(id) { const p = read(await request(`${base}/${encodeURIComponent(id)}`) as Preset<unknown>); if (!p) throw new Error("It was saved by a newer version and cannot be read here."); return p; },
    async save(p) { return await send(base, "POST", { kind, ...p }) as { id: string; name: string }; },
    async change(id, p) { await send(`${base}/${encodeURIComponent(id)}`, "PATCH", p); },
    async remove(id) { await send(`${base}/${encodeURIComponent(id)}`, "DELETE"); },
  };
}

/** The teams the person is in, to share a preset with one. */
export async function presetTeams(request: PresetRequest = pageRequest): Promise<{ id: string; name: string }[]> {
  const r = await request("/api/teams") as { teams?: { id: string; name: string }[] };
  return (r.teams || []).map((t) => ({ id: t.id, name: t.name }));
}
