// frame-cut-list.ts — Cut list: a table of the frames' members (and gussets and end caps) grouped by profile,
// length, end cuts and tag, with how many of each, each row's mass and total length, and the totals (what to
// buy of each profile, the whole frame's mass).  The table is in the Cut list panel, which exports it as CSV,
// and in what the feature reports (its `info`), which is how it is read without the panel (over MCP).
import { defineFeature } from "../core/feature";
import type { EvalContext } from "../kernel/types";
import { cutRows, cutTotals, stockLengths } from "../kernel/ops/cutlist";
import { frameStore } from "../kernel/ops/frame";
import { FRAME_SECTION } from "./_frame";

/* eslint-disable @typescript-eslint/no-explicit-any */

export interface CutListParams { [key: string]: any; frames: string[]; tags: string }
export interface CutListTable { feature: string; name: string; bodies: string[] }
export const CUTLIST_EXTRA = "cutlist";

export default defineFeature<CutListParams>({
  type: "frame-cut-list",
  title: "Cut list",
  icon: '<path d="M4 4h16v16H4zM4 9h16M4 14h16M10 4v16"/>',
  hint: "Make a cut list of frame members: lengths, end angles and counts",
  keywords: "cut list bom bill of materials frame members lengths csv",
  toolbarSection: FRAME_SECTION, toolbarOrder: 40, toolbarKeep: 42,
  defaults: () => ({ frames: [], tags: "" }),
  schema: [
    { key: "frames", label: "Frames", kind: "features", types: ["frame", "frame-gusset", "frame-end-cap"], hint: "Leave empty for every frame." },
    { key: "tags", label: "Only tags", kind: "text", hint: "List only the parts with these tags (as given in Frame, Gusset and End cap), separated by commas. Empty: every part. The table (rows, each with its length, end cuts, mass and tag, and the totals) is in what this feature reports and in the Cut list panel, which downloads it as CSV." },
  ],

  evaluate(ctx: EvalContext, p: CutListParams) {
    const store = frameStore(ctx);
    const tags = String(p.tags || "").split(",").map((x) => x.trim().toLowerCase()).filter(Boolean);
    const items = Object.values(store).filter((it) => ctx.body(it.body) && (!p.frames || !p.frames.length || p.frames.includes(it.feature)) && (!tags.length || tags.includes((it.tag || "").toLowerCase())));
    if (!items.length) throw ctx.fail(tags.length ? `No frame part has the tag ${tags.map((x) => `"${x}"`).join(" or ")}. The tags in use: ${Array.from(new Set(Object.values(store).map((it) => it.tag).filter(Boolean))).join(", ") || "none"}.` : "There are no frame members to list. Make a Frame first.");
    const tables = { ...(ctx.extra<{ [id: string]: CutListTable }>(CUTLIST_EXTRA) || {}) };
    tables[ctx.feature.id] = { feature: ctx.feature.id, name: ctx.feature.name, bodies: items.map((it) => it.body) };
    ctx.setExtra(CUTLIST_EXTRA, tables);
    // the table itself, said with the feature, so that it can be read wherever the feature list is (the panel
    // and its CSV come from the same rows: services/frame-cut-list.ts)
    const rows = cutRows(items, (b) => ctx.body(b)?.name || b, (b) => { const body = ctx.body(b); return body ? ctx.k.volume(body.shape) : 0; });
    const totals = cutTotals(rows), stock = stockLengths(rows);
    const cut = (e: string, a: number): string => (e === "square" || e === "cope" ? e : `${e} ${a}°`);
    ctx.info(`Cut list, ${rows.length} ${rows.length === 1 ? "row" : "rows"} (item: quantity × description, length, end cuts with their angle from square, mass each): `
      + rows.map((r) => `${r.item}: ${r.qty} × ${r.description}${r.kind === "member" ? "" : ` (${r.kind})`}${r.tag ? ` [${r.tag}]` : ""}, ${r.length} mm, ${r.angle1}° / ${r.angle2}°${r.kind === "member" && (r.end1 === "cope" || r.end2 === "cope") ? ` (${cut(r.end1, r.angle1)} / ${cut(r.end2, r.angle2)})` : ""}${r.mass ? `, ${r.mass} kg` : ""}`).join("; ")
      + (totals.members ? `. Total length of the ${totals.members} ${totals.members === 1 ? "member" : "members"}: ${totals.length} mm` : "")
      + (stock.length > 1 ? ` (${stock.map((x) => `${x.description}${x.tag ? ` [${x.tag}]` : ""}: ${x.length} mm`).join(", ")})` : "")
      + (totals.mass ? `. Total mass: ${totals.mass} kg` : ""));
  },
});
