// board-setup-save.ts — what Board Setup's OK writes (DIALOG_BOARD_SETUP / PAGED_DIALOG::TransferDataFromWindow on
// each page, then PCB_EDIT_FRAME::ShowBoardSetupDialog's tail): the project file, the board's own sections, the
// custom rules file, then PCB_EDIT_FRAME::RefreshProjectSettings' BOARD::SynchronizeProperties (the board's text
// variables become the project's, outside the undo list).  The editor's own functions are passed in (board-setup.ts),
// so the sequence runs as it is with a fake host in a test.
import { editProject, type ProjectEdit } from "../../canvas/project-file";
import { synchronizeOpenBoard, type OpenBoard } from "../board-textvars";

export interface BoardSetupSaveHost {
  saveProjectFile(text: string, changed: ProjectEdit[]): Promise<boolean>;
  /** the running editor takes the new project file (E.proSettings, design rules, text variables) */
  adoptProjectFile(text: string): void;
  boardSetupChange(sections: { layers?: string; setup?: string; general?: string }): unknown;
  /** sendOp + applyChanges on the open board */
  send(changes: unknown[]): void;
  /** the open board's path (a new rules file goes beside it) */
  boardPath: string | null;
  saveCustomRules?(path: string, text: string): Promise<boolean>;
  saveTextDocument(docId: string, text: string, change: unknown): Promise<boolean>;
  setDruText(text: string): void;
  /** the open board as it stands now (after the project file was adopted) */
  openBoard(): OpenBoard;
  toast(text: string, ms?: number): void;
  requestRender(): void;
}

export async function saveBoardSetup(h: BoardSetupSaveHost, proText: string | null, edits: ProjectEdit[], sections: { layers?: string; setup?: string; general?: string }, druDocId: string | null, rulesText: string | null): Promise<void> {
  const done: string[] = [], failed: string[] = [];
  if (proText && edits.length) {
    let res: { text: string; changed: ProjectEdit[] } | null = null;
    try { res = editProject(proText, edits); } catch (e) { failed.push("project file"); }
    if (res && res.changed.length) {
      if (await h.saveProjectFile(res.text, res.changed)) { h.adoptProjectFile(res.text); done.push("project settings"); } else failed.push("project file");
    }
  }
  if (sections.layers || sections.setup || sections.general) {
    h.send([h.boardSetupChange(sections)]);
    done.push(sections.layers ? "board layers" : "board settings");
  }
  if (!druDocId && rulesText !== null) {
    // PANEL_SETUP_RULES::TransferDataFromWindow: a project without a rules file gets one beside the board
    const path = h.boardPath ? h.boardPath.replace(/\.kicad_pcb$/i, "") + ".kicad_dru" : "rules.kicad_dru";
    const ok = h.saveCustomRules ? await h.saveCustomRules(path, rulesText) : false;
    if (ok) done.push("custom rules"); else failed.push("custom rules");
  } else if (druDocId && rulesText !== null) {
    const ok = await h.saveTextDocument(druDocId, rulesText, { id: "rules", kind: "MODIFIED", typeName: "DESIGN_RULES_FILE", properties: [{ name: "text", after: { type: "string", v: rulesText } }] });
    if (ok) { done.push("custom rules"); h.setDruText(rulesText); } else failed.push("custom rules");
  }
  // PCB_EDIT_FRAME::RefreshProjectSettings after the OK: BOARD::SynchronizeProperties (the board's text variables become
  // the project's, the ones only the board had dropped), outside the undo list
  synchronizeOpenBoard(h.openBoard());
  if (failed.length) h.toast(`Board Setup: could not save the ${failed.join(" and ")}`, 5000);
  else if (done.length) h.toast(`Board Setup: ${done.join(", ")} saved`);
  h.requestRender();
}
