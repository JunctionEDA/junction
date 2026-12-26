// ShownBoards.tsx — the first part of the Board panel (boardlink/Panel.tsx): the boards this part studio brings
// in (Board features), drawn as a property grid so the board ↔ enclosure link reads at a glance: the board's
// name with Open board, whether the model is following the board editor live (a --wire dot and the words),
// when the board last changed, how many components it has, and what this model drives on it.  Importing
// board/link.ts is also what starts the link for every studio.
import { useEffect, useReducer } from "react";
import { cx } from "../../../shared/util";
import { linksOf } from "../boardlink/format";
import { useSessionTick } from "../ui/session-tick";
import { EmptyLine, PropRow, RowIcon, StateDot } from "../panels/_grid";
import { ago } from "../ui/undo-labels";
import { useStudio } from "../ui/hooks";
import type { PartStudio } from "../ui/studio";
import { boardLinkOf } from "./link";

const title = (path: string): string => (path.split("/").pop() || path).replace(/\.[^.]+$/, "");

/** when each board was last seen to change (its edits counted by the link), this page's own record */
const changes = new Map<string, { ops: number; at: number | null }>();
function lastChange(docId: string, ops: number): number | null {
  const c = changes.get(docId);
  if (!c) { changes.set(docId, { ops, at: null }); return null; }
  if (c.ops !== ops) { c.ops = ops; c.at = Date.now(); }
  return c.at;
}

export function ShownBoards({ studio }: { studio: PartStudio }) {
  const link = boardLinkOf(studio);
  const [, again] = useReducer((n: number) => n + 1, 0);
  useEffect(() => (link ? link.subscribe(again) : undefined), [link]);
  useEffect(() => { const t = window.setInterval(again, 30000); return () => clearInterval(t); }, []);   // "2 min ago" moves on
  useStudio(studio, (s) => s.features);
  useSessionTick(studio);
  const boards = link ? link.boards() : [];
  if (!boards.length) return <EmptyLine attrs={{ "data-section": "shown" }}>No board is shown here yet. Choose Board in the toolbar to bring one in.</EmptyLine>;
  const links = studio.doc ? linksOf(studio.doc) : [];
  const now = Date.now();
  return (
    <div className="flex flex-col text-sm" role="list" aria-label="Boards shown in this part studio" data-section="shown">
      {boards.map((b) => {
        const live = b.status.state === "live", bad = b.status.state === "error";
        const at = lastChange(b.docId, b.ops);
        const l = links.find((x) => x.board === b.docId);
        const drives = l ? Object.values(l.drives) : [];
        const driven = !l ? "No" : drives.length ? drives.map((d) => d.name).join(", ") : "Linked, nothing driven yet";
        return (
          <div key={b.featureId} role="listitem" data-board={b.docId} data-state={b.status.state}>
            <div className="flex items-center gap-1 h-[24px] pl-1 pr-1 bg-bench border-b border-line font-semibold select-none">
              <RowIcon id="f:board-reference" />
              <span className="flex-1 min-w-0 truncate" title={b.path || "a board that is no longer in the project"}>{b.path ? title(b.path) : "Missing board"}</span>
              {b.path ? <button type="button" className="btn sm flex-none font-normal" data-open-board={b.docId} title="Open this board in the board editor" onClick={() => studio.host.openDoc(b.docId)}>Open board</button> : null}
            </div>
            <div className="flex items-center gap-1.5 h-[22px] pl-[18px] pr-1 border-b border-line-soft" data-board-state={b.status.state} title={b.status.text}>
              <StateDot tone={live ? "ok" : bad ? "err" : "off"} />
              <span className={cx("flex-1 min-w-0 truncate", bad && "text-err")}>{live ? "Following the board editor" : b.status.text}</span>
            </div>
            <PropRow label="Last change" sans attrs={{ "data-board-changed": at || undefined }} title="When the board was last edited, since you opened this part studio">{at ? <span className="mono">{ago(at, now)}</span> : <span className="text-ink-3">not since opened</span>}</PropRow>
            <PropRow label="Shown by" sans><button type="button" className="appearance-none bg-transparent border-0 m-0 p-0 text-ink underline-offset-2 hover:underline cursor-pointer truncate" title="Select the Board feature" onClick={() => studio.selectFeature(b.featureId)}>{b.name}</button></PropRow>
            <PropRow label="Components">{b.parts}</PropRow>
            <PropRow label="Driven" sans dim={!l} attrs={{ "data-board-driven": l ? drives.length : "no" }}>
              {l ? <StateDot tone={Object.keys(l.solved.errors).length ? "warn" : "ok"} /> : null}<span className="truncate">{driven}</span>
            </PropRow>
          </div>
        );
      })}
    </div>
  );
}
