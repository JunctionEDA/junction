// Extras.tsx — what opens over the whole part studio and is not the tool search, the menu or the sheet of keys
// (Overlays.tsx): each is a window of its own, shown while its key of `getState().ui` is set; and the
// coaching overlays (coach-overlay.tsx): the keys over the toolbar while Alt is held, the sketch's tool chip.
import type { PartStudio } from "./studio";
import { KeymapDialog } from "./KeymapDialog";
import { MarkingMenu } from "./MarkingMenu";
import { SketchToolChip, StudioKeyOverlay } from "./coach-overlay";
import { ParametersTable } from "./ParametersTable";
import { SelectOther } from "./SelectionControl";
import { ExportAll } from "../tools/export-all";

export function Extras({ studio }: { studio: PartStudio }) {
  return (
    <>
      <KeymapDialog studio={studio} />
      <MarkingMenu studio={studio} />
      <ParametersTable studio={studio} />
      <SelectOther studio={studio} />
      <ExportAll studio={studio} />
      <StudioKeyOverlay studio={studio} />
      <SketchToolChip studio={studio} />
    </>
  );
}
