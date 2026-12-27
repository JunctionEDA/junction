// index.ts — the Mechanical CAD's icons, drawn in KiCad's icon language (see _kit.ts), one light and one dark
// variant each, as KIcon draws KiCad's own (shared/components/Icon.tsx).  Keyed by the id the toolbars, menus and
// command search already use:
//   f:<feature type>          a part studio feature (f:<type>:<operation> presets fall back to f:<type>)
//   <tool id>                 a part studio tool (sketch-line, measure, undo, …)
//   view:<name>, ui:<name>    view commands and the chrome's small glyphs
//   asm:<tool id>             an assembly tool (prefixed: undo, measure, … are also part studio tools)
//   m:<type>, r:<type>        assembly mates and relations
import type { CadKIcon } from "./_kit";
import { ICONS as sketch } from "./sketch";
import { ICONS as solid } from "./solid";
import { ICONS as modify } from "./modify";
import { ICONS as pattern } from "./pattern";
import { ICONS as reference } from "./reference";
import { ICONS as surface } from "./surface";
import { ICONS as direct } from "./direct";
import { ICONS as frames } from "./frames";
import { ICONS as sheetmetal } from "./sheetmetal";
import { ICONS as board } from "./board";
import { ICONS as library } from "./library";
import { ICONS as inspect } from "./inspect";
import { ICONS as view } from "./view";
import { ICONS as file } from "./file";
import { ICONS as misc } from "./misc";
import { ICONS as assembly } from "./assembly";

export type { CadKIcon };

export const CAD_KICONS: Record<string, { light: string; dark: string }> = {
  ...sketch, ...solid, ...modify, ...pattern, ...reference, ...surface, ...direct, ...frames, ...sheetmetal, ...board,
  ...library, ...inspect, ...view, ...file, ...misc, ...assembly,
};

/** The icon for a command id, or undefined.  A preset ("f:extrude:remove") without its own drawing uses its feature's. */
export function cadIcon(id: string): { light: string; dark: string } | undefined {
  const hit = CAD_KICONS[id];
  if (hit) return hit;
  const m = /^(f:[^:]+):/.exec(id);
  return m ? CAD_KICONS[m[1]] : undefined;
}
