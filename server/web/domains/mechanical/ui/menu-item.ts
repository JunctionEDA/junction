// menu-item.ts — a command (ui/commands.ts Entry) as an entry of the menu bar's menus (shared/docmenus.ts), and a
// command's icon as markup: the menu bar is another bundle, so icons go there as SVG text, not React elements.
import { cadIcon } from "./icons";
import { uniqueIconIds } from "../../../shared/components/icon-ids";
import type { DocMenuItem } from "../../../shared/docmenus";
import type { Entry } from "./commands";

const LT = "lt dark:hidden [.k-icons-light_&]:inline [.k-icons-dark_&]:hidden";
const DK = "dk hidden dark:inline [.k-icons-light_&]:hidden [.k-icons-dark_&]:inline";
const GLYPH = "cad-glyph flex-none fill-none stroke-current [stroke-linecap:round] [stroke-linejoin:round] [&_.f]:[fill:var(--glyph-face)] [&_.s]:fill-current [&_.s]:stroke-none [&_.d]:[stroke-dasharray:2.4_2.6] [&_.t]:[stroke-width:1px] [&_*]:[vector-effect:non-scaling-stroke]";

/** A command's icon as markup (16 px in the menus): its CadIcon, or the stroke glyph it carries. */
export function iconMarkup(id: string, fallback?: string): string | undefined {
  const ic = cadIcon(id);
  if (ic) return `<svg class="kicon cad-kicon block flex-none" width="16" height="16" viewBox="0 0 24 24" aria-hidden="true"><g class="${LT}">${uniqueIconIds(ic.light)}</g><g class="${DK}">${uniqueIconIds(ic.dark)}</g></svg>`;
  return fallback ? `<svg class="${GLYPH}" width="16" height="16" viewBox="0 0 24 24" stroke-width="1.25px" aria-hidden="true">${fallback}</svg>` : undefined;
}

/** An entry of the command model as a menu entry: a mode that is on shows its check mark. */
export function menuItem(e: Entry, o: { checkable?: boolean; label?: string; id?: string; why?: string | null } = {}): DocMenuItem {
  return {
    id: o.id || e.id, label: o.label || e.title, key: e.shortcut, icon: o.checkable ? undefined : iconMarkup(e.iconId || e.id, e.icon),
    checked: o.checkable ? !!e.on : undefined, why: o.why !== undefined ? o.why : e.why || null, hint: e.hint, run: () => e.run(),
  };
}
