// blocks.ts — the project's design block libraries (library/design-blocks.ts) as the assistant and the MCP read and
// write them: the design-block-lib-table's project libraries, the blocks' metadata and their schematic / board text.
// The place_design_block edit (board-ops.ts) and the MCP's design_blocks tool (mcp/host.ts) share it.

/* eslint-disable @typescript-eslint/no-explicit-any */
import { ED, ToolError, projectDocs } from "./design";
import { DB_TABLE_FILE, DesignBlockLibs, DbError, formatDbLibId, librariesOf, parseDbLibId, type DbStore, type DesignBlock } from "../library/design-blocks";
import { formatLibTable, parseLibTable } from "../symedit/model";

/** Reading through the editor's own fetch: the open project's documents. */
export const readOnlyStore = (): DbStore => ({
  docs: () => { const st = ED()?.api?.state; return (st && st.project && Array.isArray(st.project.docs) ? st.project.docs : null) || projectDocs(); },
  async read(docId) { const r = await fetch(`/api/docs/${docId}/content?v=${Date.now()}`, { credentials: "same-origin" }); if (!r.ok) throw new ToolError(`a design block file could not be read (${r.status})`); return r.text(); },
  create: async () => null, write: async () => false, remove: async () => false, readOnly: () => true,
});

export async function tableRows(store: DbStore) {
  const d = store.docs().find((x) => x.path === DB_TABLE_FILE);
  return d ? parseLibTable(await store.read(d.docId)) : [];
}
export async function blockLibs(store: DbStore): Promise<DesignBlockLibs> {
  const rows = librariesOf(await tableRows(store)).filter((l) => l.enabled);
  return new DesignBlockLibs(store, () => rows);
}
/** A new project library: "<nick>.kicad_blocks" beside the project file, added to the table (DESIGN_BLOCK_PANE::CreateNewDesignBlockLibrary). */
export async function addLibrary(store: DbStore, nick: string, descr: string): Promise<void> {
  if (!/^[^:/\\\s][^:/\\]*$/.test(nick)) throw new ToolError("library is a library nickname, without : / or \\");
  const rows = await tableRows(store);
  if (rows.some((r) => r.nickname === nick)) return;
  const text = formatLibTable(rows.concat([{ nickname: nick, uri: "${KIPRJMOD}/" + nick + ".kicad_blocks", type: "KiCad", options: "", descr, enabled: true, visible: true }]), "design_block_lib_table");
  const d = store.docs().find((x) => x.path === DB_TABLE_FILE);
  if (d ? !(await store.write(d.docId, text)) : !(await store.create(DB_TABLE_FILE, text))) throw new ToolError(`Error saving library table: ${DB_TABLE_FILE}`);
}

/** The block named "lib:name" with the text of its schematic or board. */
export async function loadBlockText(id: string, kind: "sch" | "pcb", store: DbStore = readOnlyStore()): Promise<{ block: DesignBlock; libId: string; text: string }> {
  const lid = parseDbLibId(String(id || "")); if (!lid.lib || !lid.name) throw new ToolError(`block is "library:name" (${JSON.stringify(id)} has no library)`);
  const libs = await blockLibs(store);
  let block: DesignBlock; try { block = await libs.load(lid); } catch (e) { throw new ToolError(e instanceof DbError ? e.message : String(e)); }
  const doc = kind === "sch" ? block.schDoc : block.pcbDoc;
  if (!doc) throw new ToolError(kind === "sch" ? "Design block has no schematic to place." : "Design block has no layout to place.");
  return { block, libId: formatDbLibId(lid), text: await libs.text(doc) };
}

/** A design block as one revision's content: its schematic and board text and its metadata (lifecycle.rs keeps it). */
export async function blockRevisionContent(libs: DesignBlockLibs, id: { lib: string; name: string }): Promise<{ sch?: string; pcb?: string; description: string; keywords: string; fields: [string, string][] }> {
  let block: DesignBlock; try { block = await libs.load(id as never); } catch (e) { throw new ToolError(e instanceof DbError ? e.message : String(e)); }
  return { sch: block.schDoc ? await libs.text(block.schDoc) : undefined, pcb: block.pcbDoc ? await libs.text(block.pcbDoc) : undefined,
    description: block.description || "", keywords: block.keywords || "", fields: block.fields.slice() as [string, string][] };
}
