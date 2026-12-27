// enclosure-plan.ts — what an Enclosure from board feature keeps of its plan, as plain data.  No imports: the
// feature (worker), the follower (page, node) and the board editor's dialog and MCP tool all read it.
//
// The plan itself is the board engine's (pcbnew/analysis/enclosure.cpp, analysis kind "enclosure").  The feature
// stores the planner's options as its own parameters, so the case can be planned again for the board as it is
// now (enclosure-follow.ts), and the recipe of the last good plan with the board change it was planned for.

/* eslint-disable @typescript-eslint/no-explicit-any */

export const ENCLOSURE_FEATURE = "board-enclosure";

/** The planner's options this feature keeps as its own parameters (pcbnew/analysis/enclosure.h ENCLOSURE_OPTIONS). */
export const ENCLOSURE_OPTION_KEYS = ["wall", "floor", "gap", "topClearance", "bottomClearance", "minStandoff", "lip", "lipHeight", "lipClearance", "screw", "lidScrews", "openings", "openingClearance", "edgeReach", "vents", "ventWidth", "ventPitch"] as const;
export const ENCLOSURE_OPTION_DEFAULTS = { wall: 2, floor: 2, gap: 0.5, topClearance: 2, bottomClearance: 1, minStandoff: 3, lip: true, lipHeight: 2, lipClearance: 0.2, screw: "auto", lidScrews: true, openings: true, openingClearance: 0.5, edgeReach: 1, vents: false, ventWidth: 2, ventPitch: 4 };

/** The board change a stored recipe was planned for: what a version of the part studio keeps of the board. */
export interface EnclosureBuiltFor { board: string; path?: string; seq: number; fingerprint: string; at?: string }
/** How following went for this build (added by board/enclosure-follow.ts for the worker; never stored). */
export interface EnclosureFollowState { state: "following" | "planning" | "frozen"; note?: string; seq?: number; warnings?: string[] }

/** The feature's own options as the planner's request takes them. */
export function enclosureOptions(p: { [key: string]: any }): { [key: string]: any } {
  const out: { [key: string]: any } = {};
  for (const k of ENCLOSURE_OPTION_KEYS) {
    const d = ENCLOSURE_OPTION_DEFAULTS[k], v = p[k];
    out[k] = typeof d === "number" ? (typeof v === "number" && isFinite(v) ? v : d) : typeof d === "boolean" ? (typeof v === "boolean" ? v : d) : (typeof v === "string" && v ? v : d);
  }
  out.skip = skipList(p.skip);
  return out;
}
/** "J1, J3" (or a list) as references. */
export function skipList(v: unknown): string[] {
  const list = Array.isArray(v) ? v.map(String) : typeof v === "string" ? v.split(/[\s,;]+/) : [];
  return Array.from(new Set(list.map((s) => s.trim()).filter(Boolean))).sort();
}
/** The parameters of a feature for a plan: its recipe, heights and options (what the dialog and the MCP tool store). */
export function enclosureParams(plan: { bodies?: unknown[]; z: { bottom: number; top: number }; options?: { [key: string]: any } }, board: string | null, builtFor: EnclosureBuiltFor | null): { [key: string]: any } {
  const o = plan.options || {};
  return { board, follow: true, ...enclosureOptions(o), skip: skipList(o.skip).join(", "), bodies: plan.bodies || [], bottom: plan.z.bottom, top: plan.z.top, printable: false, spread: 0, builtFor };
}

/**
 * The features of a part studio made for a board's case, as items: the Board (so the board is in the model, where
 * the case's recipe puts it: its sheet origin on the origin, back face on the top plane), the enclosure that
 * follows it, and the Board fit check of the board's parts against the case.
 */
export function enclosureStudioItems(plan: { bodies?: unknown[]; z: { bottom: number; top: number }; options?: { [key: string]: any } }, board: string | null, builtFor: EnclosureBuiltFor | null, name = "Enclosure from board"): { [key: string]: any }[] {
  const items: { [key: string]: any }[] = [{ featureType: ENCLOSURE_FEATURE, id: "enclosure", name, order: "V", params: enclosureParams(plan, board, builtFor), type: "feature" }];
  if (board) {
    items.unshift({ featureType: "board-reference", id: "board", name: "Board", order: "M", type: "feature",
      params: { board, plane: { kind: "plane", plane: "top" }, x: 0, y: 0, z: 0, angle: 0, flip: false, origin: [0, 0], minHole: 1.5, minHeight: 0.5, marks: false } });
    items.push({ featureType: "board-fit", id: "fit", name: "Board fit", order: "k", params: { boards: [], targets: [], clearance: 0.1, laminate: true }, type: "feature" });
  }
  return items;
}

/** A short fingerprint of a text (FNV-1a, 32 bits, as 8 hex digits): which board a recipe was planned for. */
export function fingerprint(text: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) { h ^= text.charCodeAt(i); h = Math.imul(h, 0x01000193); }
  return (h >>> 0).toString(16).padStart(8, "0");
}
