// sch-tools / pick-member — the PICKER_TOOL that SCH_GROUP_TOOL::PickNewMember runs for Group Properties' "+" button
// (ACTIONS::pickNewGroupMember): the selection is cleared, a BULLSEYE cursor with the "Click on new member..." status
// popup beside it waits for one click, and that click is a RequestSelection at the cursor.  A click on empty space keeps
// looking, and a click that leaves several candidates opens the selection tool's Clarify Selection menu; Escape (or
// another tool) is the cancel handler.  What the click selected is handed to the dialog's side
// (dialogs/groups.ts), which climbs it to its top-level item and runs DoAddMember.
import { S } from "./state";
import { clickCandidates, guessCandidates } from "./guess";
import type { SchCtx } from "./types";
import type { Pt } from "./types";

export interface MemberPick {
  prompt: string;
  /** FilterCollectedItems' scope: false drops a collected candidate (the key of an item, "id#pin:N" or "id@field:Name") */
  accept?: (key: string) => boolean;
  /** the click handler with the candidate's key, or the cancel handler with null */
  done(key: string | null): void;
}
const ST = S as typeof S & { memberPick?: MemberPick | null };

/** ACTIONS::pickNewGroupMember: arm the picker. */
export function pickNewMember(ctx: SchCtx, pick: MemberPick): void {
  S.ctx = ctx;
  if (ctx.setSelection) ctx.setSelection([]);   // m_toolMgr->RunAction( ACTIONS::selectionClear )
  ST.memberPick = pick;
  ctx.setTool("pickmember");
  ctx.requestRender();
}
/** PICKER_TOOL's cancel handler (Escape, or the activation of another tool). */
export function cancelMemberPick(): boolean {
  const pk = ST.memberPick; if (!pk) return false;
  ST.memberPick = null; pk.done(null); return true;
}
/** The click handler: RequestSelection at the click (the collector filtered to the scope, then the heuristics). */
export function memberPickClick(ctx: SchCtx, mm: Pt): void {
  const pk = ST.memberPick; if (!pk) return;
  let all = clickCandidates(ctx, mm, true).cands;
  if (pk.accept) all = all.filter((c) => pk.accept!(c.key));
  const cands = all.length > 1 ? guessCandidates(ctx, all, mm) : all;
  if (!cands.length) return;   // still looking for an item
  if (cands.length > 1) {
    // SCH_SELECTION_TOOL::selectPoint: more than one candidate left after the heuristics opens doSelectionMenu (Clarify
    // Selection, Show More Choices over every collected candidate).  The chosen row is what RequestSelection returns and
    // its Front() is the pick; a menu closed without a choice leaves the selection empty, and the picker keeps looking.
    const cl = (ctx as SchCtx & { clarify?: (ids: string[], then: (c: SchCtx, picked?: string[]) => void, all?: string[] | null) => void }).clarify;
    if (typeof cl === "function") {
      const keys = cands.map((c) => c.key), more = all.map((c) => c.key);
      cl.call(ctx, keys, (fresh, picked) => { if (ST.memberPick === pk && picked && picked.length) finish(fresh || ctx, pk, picked[0]); }, more.length > keys.length ? more : null);
      return;
    }
  }
  finish(ctx, pk, cands[0].key);
}
function finish(ctx: SchCtx, pk: MemberPick, key: string): void {
  ST.memberPick = null;
  ctx.setTool("select");
  pk.done(key);
}
/** The STATUS_TEXT_POPUP beside the cursor (KIPLATFORM::UI::GetMousePosition() + ( 20, -50 )). */
export function drawMemberPrompt(c: CanvasRenderingContext2D, px: number): void {
  const pk = ST.memberPick, at = S.cursor; if (!pk || !at || S.tool !== "pickmember") return;
  const css = (name: string, dflt: string): string => { try { const v = getComputedStyle(document.documentElement).getPropertyValue(name).trim(); return v || dflt; } catch (e) { return dflt; } };
  const fs = 12 * px, m = 5 * px; c.save(); c.globalAlpha = 1; c.setLineDash([]); c.font = `${fs}px sans-serif`;
  const w = c.measureText(pk.prompt).width + 2 * m, h = fs + 2 * m, x = at[0] + 20 * px, y = at[1] - 50 * px;
  c.fillStyle = css("--panel", "#2b2b2b"); c.strokeStyle = css("--line", "#555"); c.lineWidth = px; c.fillRect(x, y, w, h); c.strokeRect(x, y, w, h);
  c.fillStyle = css("--ink", "#e0e0e0"); c.textBaseline = "top"; c.textAlign = "left"; c.fillText(pk.prompt, x + m, y + m); c.restore();
}
