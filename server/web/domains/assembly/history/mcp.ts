// history/mcp.ts — compare_versions for a part studio or an assembly: what changed since a saved version, as the
// Compare window lists it (assembly compare/diff.ts, mechanical compare/diff.ts), for an AI assistant.
//
// The electronics host owns the compare_versions tool; when the document it is asked about is a .jasm or a
// .jpart it hands the call here (web/domains/pcb/mcp/host.ts compareVersions).  list_checkpoints, create_checkpoint
// and branches are the project's and cover these documents as they are.  The answer is the list and its text;
// there is no picture (cad_render_view draws the document as it is now).
/* eslint-disable @typescript-eslint/no-explicit-any */
import { McpToolError, type McpDomainTools, type McpReply, type McpRequest } from "../../../platform/mcp/host";
import { applyChanges, parseItemDoc, type ItemChange, type ItemDoc } from "../../../shared/itemdoc/itemdoc";
import { PART_STUDIO_KIND } from "../../mechanical/api";
import { diffStudios } from "../../mechanical/compare/diff";
import { FEATURES } from "../../mechanical/kernel/index";
import { api, findDocument, needProject } from "../../mechanical/mcp/api";
import { diffAssemblies, summaryText } from "../compare/diff";
import { ASSEMBLY_KIND } from "../document/format";
import { MATES } from "../generated/mates";

async function docAt(req: McpRequest, docId: string, seq: number | "head", kind: string): Promise<ItemDoc> {
  const at = await api(req, `/api/docs/${docId}/at/${seq}`);
  let doc: ItemDoc;
  try { doc = parseItemDoc(at.file, kind); } catch { throw new McpToolError("That version could not be read."); }
  for (const op of at.ops || []) if (op.seq <= at.seq) applyChanges(doc, op.changes as ItemChange[]);
  return doc;
}

/** The saved version `with` names among those that hold the document: the newest named one when it names none. */
export function pickVersion<T extends { v: { id: string; name: string | null } }>(mine: readonly T[], want: unknown, path: string): T {
  const text = typeof want === "string" ? want.trim() : "";
  if (!text || /^(last|latest|previous)$/i.test(text)) return mine.find((x) => x.v.name) || mine[0];
  const q = text.toLowerCase();
  const hit = mine.find((x) => String(x.v.name || "").toLowerCase() === q) || mine.find((x) => String(x.v.id) === q) || mine.find((x) => String(x.v.name || "").toLowerCase().includes(q));
  if (!hit) throw new McpToolError(`There is no checkpoint "${text}" of ${path}. The named ones are: ${mine.filter((x) => x.v.name).slice(0, 12).map((x) => x.v.name).join(", ") || "(none)"}.`);
  return hit;
}

async function compareVersions(req: McpRequest): Promise<McpReply> {
  const p = needProject(req), a = req.args || {};
  const entry = findDocument(p, a.document, ["assembly", "part_studio"], "part studio or assembly", "(none)");
  const rows: any[] = (await api(req, `/api/projects/${p.projectId}/versions`)).versions || [];
  const mine = rows.map((v) => ({ v, d: (v.docs || []).find((x: any) => x.docId === entry.docId) })).filter((x) => x.d);
  if (!mine.length) throw new McpToolError(`${entry.path} has no saved version to compare with yet. create_checkpoint saves one.`);
  const pick = pickVersion(mine, a.with, entry.path);
  const assembly = entry.docType === "assembly", kind = assembly ? ASSEMBLY_KIND : PART_STUDIO_KIND;
  const [old, now] = await Promise.all([docAt(req, entry.docId, pick.d.seq, kind), docAt(req, entry.docId, "head", kind)]);
  const cap = Math.max(5, Math.min(200, Number(a.limit) || 60));
  const head = { document: entry.path, compared_with: pick.v.name || `version of ${pick.v.createdAt}`, saved: pick.v.createdAt, by: pick.v.author || undefined };
  if (assembly) {
    const diff = diffAssemblies(old, now, MATES, (docId) => p.docs.find((d) => d.docId === docId)?.path);
    return { result: {
      ...head, added: diff.counts.added, removed: diff.counts.removed, modified: diff.counts.modified,
      changes: diff.changes.slice(0, cap).map((c) => ({ change: c.category, kind: c.kind, what: c.label, detail: c.detail, id: c.id, moved_mm: c.moved ? Math.round(c.moved.distance * 1000) / 1000 : undefined, turned_deg: c.moved ? Math.round(c.moved.angle * 100) / 100 : undefined, values: c.props.length ? c.props.map((r) => ({ name: r.name, before: r.before, after: r.after })) : undefined })),
      truncated: diff.changes.length > cap ? `showing ${cap} of ${diff.changes.length}; raise limit` : undefined,
      summary: summaryText(diff, { limit: cap }),
      note: diff.changes.length ? "Instances are compared where the document stores them (solved placements); the parts and boards themselves are compared with their own documents. cad_render_view shows the assembly as it is now." : "Nothing differs: the assembly is as that version left it.",
    } };
  }
  const diff = diffStudios(old, now, FEATURES);
  return { result: {
    ...head, added: diff.counts.added, removed: diff.counts.removed, modified: diff.counts.modified,
    changes: diff.changes.slice(0, cap).map((c) => ({ change: c.category, kind: "feature", what: c.label, detail: c.detail, id: c.id, values: c.props.length ? c.props.map((r) => ({ name: r.name, before: r.before, after: r.after })) : undefined })),
    truncated: diff.changes.length > cap ? `showing ${cap} of ${diff.changes.length}; raise limit` : undefined,
    note: diff.changes.length ? "Features are matched by id; cad_render_view shows the part as it is now." : "Nothing differs: the part studio is as that version left it.",
  } };
}

/** Not listed in a tools.json: the electronics host's compare_versions calls it for a .jasm or a .jpart. */
export const CAD_VERSION_TOOLS: McpDomainTools = { domain: "cad-history", tools: { cad_compare_versions: compareVersions } };
