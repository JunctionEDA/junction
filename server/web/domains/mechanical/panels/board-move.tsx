// Move board part's dialog and its arrows, over the viewport while a part is being moved (boardmove/).
import { useSyncExternalStore } from "react";
import { MovePane } from "../boardmove/MovePane";
import { moveOf, movesVersion, subscribeMoves } from "../boardmove/studio";
import { definePanel } from "../core/tool";
import { useStudio } from "../ui/hooks";
import type { PartStudio } from "../ui/studio";

function MoveBoardPart({ studio }: { studio: PartStudio }) {
  useSyncExternalStore(subscribeMoves, movesVersion);
  useStudio(studio, (s) => s.units);            // the numbers are in the document's units
  const session = moveOf(studio);
  return session ? <MovePane session={session} /> : null;
}

export default definePanel({ id: "board-move", title: "Move board part", side: "overlay", order: 40, render: (studio) => <MoveBoardPart studio={studio} /> });
