// mcp/enclosure-studio.ts — which part studio enclosure_from_board (part_studio: true) writes, and the planner the
// part studios built in this process follow their boards with.
//
// The case of a board lives in one part studio, Enclosure/<board>-enclosure.jpart: a second call puts the new plan
// into that same part studio instead of adding "… enclosure 2" beside it.  A `name` chooses another part studio
// (Enclosure/<name>.jpart): the one of that name when there is one, a new one otherwise.
//
// The part studio follows the board: its enclosure feature names the board and keeps the plan's options, and is
// planned again whenever the part studio is built after the board changed (mechanical/board/enclosure-follow.ts).
// In this process the planner is the board engine here: `installEnclosurePlanner` hands it to the follower.
import { nodeEngineAnalysis, nodeEngineAvailable } from "../engine/node";
import { setEnclosurePlanner } from "../../mechanical/api";

/** Plan enclosures for the part studios this process builds with the board engine of this process (none: they stay as stored). */
export function installEnclosurePlanner(): void {
  setEnclosurePlanner(nodeEngineAvailable()
    ? (board, options) => nodeEngineAnalysis({ pcb: board.text, pro: null, dru: null }, { kind: "enclosure", options, recipe: true })
    : null);
}

export interface EnclosureDoc { docId: string; path: string; docType: string }

/** A name a person gives a part studio, as a file name: no folders, no extension, nothing a path cannot hold. */
export function enclosureFileName(name: unknown): string {
  if (typeof name !== "string") return "";
  return name.replace(/\.jpart$/i, "").replace(/[\\/:*?"<>|\u0000-\u001f]+/g, " ").replace(/\s+/g, " ").trim().replace(/^\.+/, "").slice(0, 80);
}

/** The part studio's path for a board's enclosure, and the document already there (to be updated) if any. */
export function enclosureStudio(docs: readonly EnclosureDoc[], stem: string, name?: unknown): { path: string; existing: EnclosureDoc | null } {
  const path = `Enclosure/${enclosureFileName(name) || stem}.jpart`;
  const existing = docs.find((d) => d.path.toLowerCase() === path.toLowerCase() && d.docType === "part_studio") || null;
  return { path: existing ? existing.path : path, existing };
}

/** A free path beside `path` ("… 2", "… 3"): for when the document there cannot take the enclosure. */
export function freeEnclosurePath(docs: readonly EnclosureDoc[], path: string): string {
  const taken = new Set(docs.map((d) => d.path.toLowerCase())), stem = path.replace(/\.jpart$/i, "");
  let out = path; for (let n = 2; taken.has(out.toLowerCase()); n++) out = `${stem} ${n}.jpart`;
  return out;
}
