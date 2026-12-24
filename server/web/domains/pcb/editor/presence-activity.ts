// presence-activity.ts — the parts of a person's presence that say what they are doing, beside where they are:
//
//   activity   what they are doing, in a word or two ("Routing", "Drawing wires", "Moving"), shown beside their name
//              on their pointer and in Collaborators.  An assistant working through the MCP sends the same field
//              ("Running checks", "Editing"), so its work is as visible as a person's.
//   away       their tab is in the background: their pointer is drawn faded and Collaborators says "away".
//   awayMs     for how long, so a tab left in the background a long while drops out (peer-groups.ts).
//   editing    the property field they are typing in ({ id, field }): the Properties panel of anyone with the same
//              item selected marks that field "<name> is editing", so two people do not type over each other.
//
// All three are optional and additive: clients that do not know them (released desktop builds) ignore them.
import { E } from "./state";

/** What a tool is called as an activity.  Tools not listed say nothing (selection, panning, zoom, measuring). */
const ACTIVITY: Record<string, string> = {
  route: "Routing", routediff: "Routing a pair", tunesingle: "Tuning length", tunediff: "Tuning a pair", tuneskew: "Tuning skew",
  via: "Placing vias", viastack: "Placing vias", spread: "Spreading tracks", zone: "Drawing a zone", thievingzone: "Drawing a zone", viastitch: "Stitching vias",
  rulearea: "Drawing a rule area", gline: "Drawing", garc: "Drawing", grect: "Drawing", gcircle: "Drawing", gellipse: "Drawing", gellipsearc: "Drawing",
  gpoly: "Drawing", gcurve: "Drawing", gtext: "Adding text", gtextbox: "Adding text", table: "Adding a table", barcode: "Adding a barcode", image: "Placing an image",
  dimaligned: "Dimensioning", dimortho: "Dimensioning", dimcenter: "Dimensioning", dimradial: "Dimensioning", leader: "Dimensioning", delete: "Deleting",
  pad: "Placing pads", padtht: "Placing pads", padsmd: "Placing pads", padnpth: "Placing pads", padpaste: "Placing pads",
  place: "Placing a symbol", power: "Placing power", wire: "Drawing wires", bus: "Drawing a bus", busentry: "Drawing a bus",
  noconnect: "Placing no-connects", junction: "Placing junctions", label: "Labelling", classlabel: "Labelling", glabel: "Labelling", hlabel: "Labelling",
  sheet: "Drawing a sheet", sheetpin: "Placing sheet pins", text: "Adding text", textbox: "Adding text", rect: "Drawing", circle: "Drawing", ellipse: "Drawing",
  ellipse_arc: "Drawing", arc: "Drawing", bezier: "Drawing", polygon: "Drawing", lines: "Drawing", comment: "Commenting",
};

/** This person's activity now, or "" when there is nothing to say. */
export function myActivity(): string {
  if (E.drag && E.drag.moved !== false) return "Moving";
  if (E.chatSay) return "Chatting";
  return ACTIVITY[String(E.tool || "")] || "";
}

/** Whether this tab is in the background. */
export function amAway(): boolean { try { return typeof document !== "undefined" && document.visibilityState === "hidden"; } catch (e) { return false; } }

/** When this tab went to the background (performance.now), for awayMs. */
let hiddenAt: number | null = null;
try { if (amAway()) hiddenAt = performance.now(); } catch (e) { /* no document */ }
if (typeof document !== "undefined") document.addEventListener("visibilitychange", () => { hiddenAt = amAway() ? (hiddenAt ?? performance.now()) : null; });
/** How long this tab has been in the background, ms (0 in front).  A duration, so no two clocks need agree: whoever
 *  joins later still sees a tab left in the background hours ago as long gone (peer-groups.ts). */
export function awayMs(): number { return amAway() && hiddenAt !== null ? Math.max(0, Math.round(performance.now() - hiddenAt)) : 0; }

export interface EditingField { id: string; field: string }

/** The Properties field this person is typing in (Properties.tsx sets it on focus, clears it on blur). */
export function setEditingField(v: EditingField | null): void {
  const was = E.editingField as EditingField | null;
  if ((was && v && was.id === v.id && was.field === v.field) || (!was && !v)) return;
  E.editingField = v;
  E.onPresenceChange?.();
}

/** A peer's activity as their pointer and Collaborators word it. */
export function peerActivityText(st: { activity?: unknown; away?: unknown } | null | undefined): string {
  if (!st) return "";
  if (st.away === true) return "away";
  return typeof st.activity === "string" ? st.activity.trim().slice(0, 40) : "";
}
