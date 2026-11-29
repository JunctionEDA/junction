// pcbdialogs/group-props.ts — DIALOG_GROUP_PROPERTIES (common/dialogs/dialog_group_properties.cpp) over a board group,
// opened by GROUP_TOOL::GroupProperties (Properties / E on one selected group): the name, the design block library
// link, Locked, and the member list.  The add button runs PCB_GROUP_TOOL::PickNewMember: the dialog hides, a BULLSEYE
// picker with the "Click on new member..." popup takes one click, and the dialog comes back with the item listed
// (DoAddMember) or an info-bar warning.  Clicking a member focuses it on the canvas (FocusOnItem); OK writes it all as
// one "Edit Group Properties" commit.  The schematic's Group Properties (SCH_GROUP_TOOL, dialogs/groups.ts) is the same
// dialog over its own GroupDialogApi.
import { E } from "../state";
import { toast } from "../util";
import { checkField, h, openDialog, textField } from "./ui";
import { focusOnBoardItem } from "./cleanup-graphics";

export interface GroupProps { name: string; libLink: string; locked: boolean; members: string[] }
interface PcbToolsApi {
  groupProps(doc: KDoc, id: string): GroupProps | null;
  groupAddMember(doc: KDoc, groupId: string, listed: string[], picked: string): { id: string } | { error: string } | null;
  groupPropsChanges(doc: KDoc, id: string, p: GroupProps): KChange[];
  itemDescription?(doc: KDoc, id: string, units: string): string;
  pickInteractively(ctx: ToolCtx, mode: string, prompt: string, done: (res: unknown) => void): void;
  applySelection?(ctx: ToolCtx, ids: string[]): void;
}
const PT = (): PcbToolsApi => (window as unknown as { PcbTools: PcbToolsApi }).PcbTools;
const ES = E as { dialogBrightened?: Set<string> | null };

/** EDA_ITEM::GetItemDescription( frame, true ) for the list. */
function describe(doc: KDoc, id: string): string {
  const T = PT(); let t = "";
  try { t = T.itemDescription ? T.itemDescription(doc, id, E.units) : ""; } catch (e) { t = ""; }
  return t || id;
}
/** EDA_DRAW_FRAME::FocusOnItem / ClearFocus: the item brightened and brought into view, or nothing brightened. */
function focusItem(ctx: ToolCtx, id: string | null): void {
  ES.dialogBrightened = id ? new Set([id]) : null;
  if (id) focusOnBoardItem(id);
  ctx.requestRender();
}

/**
 * What DIALOG_GROUP_PROPERTIES needs of its editor: the board's (PCB_GROUP_TOOL) or the schematic's (SCH_GROUP_TOOL,
 * dialogs/groups.ts).  The schematic's group has no Locked row (m_locked->Hide() for anything but a PCB_GROUP_T).
 */
export interface GroupDialogApi {
  props(doc: KDoc, id: string): GroupProps | null;
  /** the picker's result (an item id or a candidate key) through DoAddMember: the id to list, null (listed already), or the info-bar warning */
  addMember(doc: KDoc, groupId: string, listed: string[], picked: string): { id: string } | { error: string } | null;
  changes(doc: KDoc, id: string, p: GroupProps): KChange[];
  /** EDA_ITEM::GetItemDescription( frame, true ) */
  describe(doc: KDoc, id: string): string;
  /** EDA_DRAW_FRAME::FocusOnItem( item ) / ClearFocus (null); `dialog` is the dialog's box on screen */
  focus(ctx: ToolCtx, id: string | null, dialog: HTMLElement | null): void;
  /** ACTIONS::pickNewGroupMember: done(the picked id or key) from the click handler, done(null) from the cancel handler */
  pick(ctx: ToolCtx, groupId: string, done: (picked: string | null) => void): void;
  /** ACTIONS::selectionClear ([]) and ACTIONS::selectItem( group ) */
  select(ctx: ToolCtx, ids: string[]): void;
  showLocked: boolean;
}
const boardApi: GroupDialogApi = {
  props: (doc, id) => PT().groupProps(doc, id),
  addMember: (doc, g, listed, picked) => PT().groupAddMember(doc, g, listed, picked),
  changes: (doc, id, p) => PT().groupPropsChanges(doc, id, p),
  describe,
  focus: (ctx, id) => focusItem(ctx, id),
  pick: (ctx, _g, done) => PT().pickInteractively(ctx, "item", "Click on new member...", (res) => { const it = res && !Array.isArray(res) ? res as KItem : null; done(it ? it.id : null); }),
  select: (ctx, ids) => { const T = PT(); if (T.applySelection) T.applySelection(ctx, ids); },
  showLocked: true,
};

/** GROUP_TOOL::GroupProperties on a board group. */
export function groupPropertiesDialog(ctx: ToolCtx, groupId: string): void { openGroupPropertiesDialog(ctx, groupId, boardApi); }

/** DIALOG_GROUP_PROPERTIES over the group `groupId` of the open document. */
export function openGroupPropertiesDialog(ctx: ToolCtx, groupId: string, A: GroupDialogApi): void {
  const doc0 = E.kdoc as KDoc | null; if (!doc0) return;
  const p0 = A.props(doc0, groupId); if (!p0) return;
  const members = p0.members.slice();
  let selected = -1, hidden = false, dlgEl: HTMLElement | null = null;
  const name = textField(p0.name, { key: "groupName" }), lib = textField(p0.libLink, { key: "libraryLink" });
  const locked = checkField(p0.locked, "Locked", { key: "locked", tip: "Prevents group from being moved on canvas" });
  const list = h("div", { class: "pd-list", id: "kd-group-members", style: "border:1px solid var(--line);background:var(--panel);min-height:160px;height:200px;overflow:auto;font-size:12px" });
  const render = (): void => {
    const doc = E.kdoc as KDoc | null;
    list.replaceChildren(...members.map((id, i) => {
      const row = h("div", { class: "pd-list-row" + (i === selected ? " sel" : ""), style: "padding:2px 6px;cursor:default;white-space:nowrap" + (i === selected ? ";background:var(--accent);color:var(--accent-fg, #fff)" : "") }, doc ? A.describe(doc, id) : id);
      // OnMemberSelected: the row's item is focused on the canvas
      row.addEventListener("click", () => { selected = i; render(); A.focus(ctx, members[i], dlgEl); });
      return row;
    }));
  };
  const addBtn = h("button", { class: "btn icon", type: "button", title: "Add member" }, "+");
  const removeBtn = h("button", { class: "btn icon", type: "button", title: "Remove member" }, "\u{1F5D1}");
  const api = openDialog({ title: "Group Properties", width: 420,
    build(body: HTMLElement) {
      const lockRow = h("div", { style: "margin-bottom:8px" + (A.showLocked ? "" : ";display:none") }, locked.el);
      body.append(
        h("div", { style: "display:grid;grid-template-columns:auto 1fr;gap:6px 8px;align-items:center;margin-bottom:8px" },
          h("label", null, "Group name:"), name.el, h("label", null, "Library link:"), lib.el),
        lockRow,
        h("div", { style: "margin-bottom:4px" }, "Group members:"), list,
        h("div", { style: "display:flex;gap:4px;margin-top:4px" }, addBtn, h("span", { style: "width:20px" }), removeBtn));
      render();
    },
    ok() {
      const doc = E.kdoc as KDoc | null; if (!doc || !doc.items.has(groupId)) return;
      // TransferDataFromWindow: LIB_ID::Parse( text, true ) never fails (the item name is fixed), so the link is kept
      const changes = A.changes(doc, groupId, { name: name.get(), libLink: lib.get(), locked: locked.get(), members: members.filter((id) => doc.items.has(id)) });
      A.select(ctx, []);   // ACTIONS::selectionClear
      if (changes.length) ctx.commit(changes, "Edit Group Properties");
      const now = E.kdoc as KDoc | null;
      if (now && now.items.has(groupId)) A.select(ctx, [groupId]);   // ACTIONS::selectItem( group )
      A.focus(ctx, null, null);
    },
    cancel() { A.focus(ctx, null, null); } });
  if (!api) return;
  dlgEl = api.dialog;
  const overlay = api.dialog.closest(".kd-overlay") as HTMLElement | null;
  const show = (on: boolean): void => { hidden = !on; if (overlay) overlay.style.display = on ? "" : "none"; };
  // OnAddMember -> ACTIONS::pickNewGroupMember (PCB_GROUP_TOOL / SCH_GROUP_TOOL::PickNewMember)
  addBtn.addEventListener("click", () => {
    if (hidden) return;
    show(false);
    A.pick(ctx, groupId, (picked) => {
      show(true);   // the cancel handler shows the dialog again too
      if (!picked) return;
      const doc = E.kdoc as KDoc | null; if (!doc) return;
      const r = A.addMember(doc, groupId, members, picked);
      if (!r) return;
      if ("error" in r) { toast(r.error, 5000, undefined, "warning"); return; }   // m_frame->ShowInfoBarWarning
      members.push(r.id); render();
    });
  });
  // OnRemoveMember: the selected row goes; the focus is cleared
  removeBtn.addEventListener("click", () => {
    if (selected >= 0 && selected < members.length) { members.splice(selected, 1); selected = -1; render(); }
    A.focus(ctx, null, null);
  });
  // SetInitialFocus( m_nameCtrl )
  const inp = name.input as HTMLInputElement; inp.focus(); inp.select();
}
