// CadIcon.tsx — a Mechanical CAD command's icon, drawn in KiCad's icon language (ui/icons), the way KIcon draws
// KiCad's own (shared/components/Icon.tsx): a light and a dark variant in one 24×24 box, swapped by the theme and
// by Preferences > Common > Icon theme.  The icon is found by the command's id ("f:extrude", "sketch-line",
// "view:fit", "asm:insert", "m:revolute"); a command with no drawing of its own falls back to the stroke glyph
// it carries (`fallback`), then to an empty frame.
import { useMemo } from "react";
import { uniqueIconIds } from "../../../shared/components/icon-ids";
import { cadIcon } from "./icons";
import { Glyph } from "./Glyph";

const LT = "lt dark:hidden [.k-icons-light_&]:inline [.k-icons-dark_&]:hidden";
const DK = "dk hidden dark:inline [.k-icons-light_&]:hidden [.k-icons-dark_&]:inline";

export function CadIcon({ id, size = 24, fallback }: { id: string | null | undefined; size?: number; fallback?: string }) {
  const ic = id ? cadIcon(id) : undefined;
  const markup = useMemo(() => (ic ? { lt: uniqueIconIds(ic.light), dk: uniqueIconIds(ic.dark) } : null), [ic]);
  if (!markup) return <Glyph svg={fallback} size={size} />;
  return (
    <svg className="kicon cad-kicon block flex-none" width={size} height={size} viewBox="0 0 24 24" aria-hidden="true" data-icon={id || undefined}>
      <g className={LT} dangerouslySetInnerHTML={{ __html: markup.lt }} />
      <g className={DK} dangerouslySetInnerHTML={{ __html: markup.dk }} />
    </svg>
  );
}

/** Whether a command id has a drawing of its own (or of its feature). */
export const hasCadIcon = (id: string | null | undefined): boolean => !!(id && cadIcon(id));
