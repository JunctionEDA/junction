// pcbdialogs/group-props.ts — DIALOG_GROUP_PROPERTIES (common/dialogs/dialog_group_properties.cpp) over a board group,
// opened by GROUP_TOOL::GroupProperties (Properties / E on one selected group): the name, the design block library
// link, Locked, and the member list.  The add button runs PCB_GROUP_TOOL::PickNewMember: the dialog hides, a BULLSEYE
// picker with the "Click on new member..." popup takes one click, and the dialog comes back with the item listed
// (DoAddMember) or an info-bar warning.  Clicking a member focuses it on the canvas (FocusOnItem); OK writes it all as
// one "Edit Group Properties" commit.
import { E } from "../state";
import { toast } from "../util";
import { checkField, h, openDialog, textField } from "./ui";
import { focusOnBoardItem } from "./cleanup-graphics";

interface GroupProps { name: string; libLink: string; locked: boolean; members: string[] }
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

export function groupPropertiesDialog(ctx: ToolCtx, groupId: string): void {
  const doc0 = E.kdoc as KDoc | null; if (!doc0) return;
  const T = PT(), p0 = T.groupProps(doc0, groupId); if (!p0) return;
  const members = p0.members.slice();
  let selected = -1, hidden = false;
  const name = textField(p0.name, { key: "groupName" }), lib = textField(p0.libLink, { key: "libraryLink" });
  const locked = checkField(p0.locked, "Locked", { key: "locked", tip: "Prevents group from being moved on canvas" });
  const list = h("div", { class: "pd-list", id: "kd-group-members", style: "border:1px solid var(--line);background:var(--panel);min-height:160px;height:200px;overflow:auto;font-size:12px" });
  const render = (): void => {
    const doc = E.kdoc as KDoc | null;
    list.replaceChildren(...members.map((id, i) => {
      const row = h("div", { class: "pd-list-row" + (i === selected ? " sel" : ""), style: "padding:2px 6px;cursor:default;white-space:nowrap" + (i === selected ? ";background:var(--accent);color:var(--accent-fg, #fff)" : "") }, doc ? describe(doc, id) : id);
      // OnMemberSelected: the row's item is focused on the canvas
      row.addEventListener("click", () => { selected = i; render(); focusItem(ctx, members[i]); });
      return row;
    }));
  };
  const addBtn = h("button", { class: "btn icon", type: "button", title: "Add member" }, "+");
  const removeBtn = h("button", { class: "btn icon", type: "button", title: "Remove member" }, "\u{1F5D1}");
  const api = openDialog({ title: "Group Properties", width: 420,
    build(body: HTMLElement) {
      body.append(
        h("div", { style: "display:grid;grid-template-columns:auto 1fr;gap:6px 8px;align-items:center;margin-bottom:8px" },
          h("label", null, "Group name:"), name.el, h("label", null, "Library link:"), lib.el),
        h("div", { style: "margin-bottom:8px" }, locked.el),
        h("div", { style: "margin-bottom:4px" }, "Group members:"), list,
        h("div", { style: "display:flex;gap:4px;margin-top:4px" }, addBtn, h("span", { style: "width:20px" }), removeBtn));
      render();
    },
    ok() {
      const doc = E.kdoc as KDoc | null; if (!doc || !doc.items.has(groupId)) return;
      // TransferDataFromWindow: LIB_ID::Parse( text, true ) never fails (the item name is fixed), so the link is kept
      const changes = T.groupPropsChanges(doc, groupId, { name: name.get(), libLink: lib.get(), locked: locked.get(), members: members.filter((id) => doc.items.has(id)) });
      if (T.applySelection) T.applySelection(ctx, []);   // ACTIONS::selectionClear
      if (changes.length) ctx.commit(changes, "Edit Group Properties");
      const now = E.kdoc as KDoc | null;
      if (T.applySelection && now && now.items.has(groupId)) T.applySelection(ctx, [groupId]);   // ACTIONS::selectItem( group )
      focusItem(ctx, null);
    },
    cancel() { focusItem(ctx, null); } });
  if (!api) return;
  const overlay = api.dialog.closest(".kd-overlay") as HTMLElement | null;
  const show = (on: boolean): void => { hidden = !on; if (overlay) overlay.style.display = on ? "" : "none"; };
  // OnAddMember -> ACTIONS::pickNewGroupMember (PCB_GROUP_TOOL::PickNewMember)
  addBtn.addEventListener("click", () => {
    if (hidden) return;
    show(false);
    T.pickInteractively(ctx, "item", "Click on new member...", (res) => {
      show(true);   // the cancel handler shows the dialog again too
      const it = res && !Array.isArray(res) ? res as KItem : null; if (!it) return;
      const doc = E.kdoc as KDoc | null; if (!doc) return;
      const r = T.groupAddMember(doc, groupId, members, it.id);
      if (!r) return;
      if ("error" in r) { toast(r.error, 5000, undefined, "warning"); return; }   // m_frame->ShowInfoBarWarning
      members.push(r.id); render();
    });
  });
  // OnRemoveMember: the selected row goes; the focus is cleared
  removeBtn.addEventListener("click", () => {
    if (selected >= 0 && selected < members.length) { members.splice(selected, 1); selected = -1; render(); }
    focusItem(ctx, null);
  });
  // SetInitialFocus( m_nameCtrl )
  const inp = name.input as HTMLInputElement; inp.focus(); inp.select();
}
