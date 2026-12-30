// Comments.tsx — the review threads about the project as a whole, those of the open document, and those on
// the project's other documents.  A thread shows what it is pinned to (a part, a net, or a place on the
// sheet); clicking it brings its pin into view and opens the thread there.  One about the project or about a
// whole document is pinned to nothing: it opens where the view is.
import { useState } from "react";
import { dispatch, useApp, type Comment } from "../../store";
import { runUiAction, useAvail } from "../../../domains/pcb/actions";
import { ago, cx } from "../../util";
import { ProjectComments } from "./ProjectComments";

type Tab = "open" | "resolved" | "all" | "tasks";
const TASK_LABEL: Record<string, string> = { todo: "To do", in_progress: "In progress", done: "Done" };
/** Whether a thread shows under a tab: Tasks lists the tasks that are not done. */
const under = (tab: Tab, c: Comment): boolean => (tab === "all" ? true : tab === "tasks" ? !!c.task && c.task.state !== "done" : tab === "open" ? !c.resolved : !!c.resolved);

function AnchorChip({ c, whole = "The whole document" }: { c: Comment; whole?: string }) {
  const a = c.anchor;
  if (c.projectId || (a && a.kind === "document")) return <span className="cmt-anchor whole" data-anchor={c.projectId ? "project" : "document"}><i />{c.projectId ? "The whole project" : whole}</span>;
  return <span className={cx("cmt-anchor", a ? a.kind : "spot")} data-anchor={a ? a.kind : "spot"}><i />{a ? (a.kind === "net" ? `Net ${a.label || a.id}` : a.label || "Item") : "On the sheet"}</span>;
}

function Card({ c, all, docId, open, whole }: { c: Comment; all: Comment[]; docId?: string; open?: boolean; /** what a thread about all of its document is called */ whole?: string }) {
  const replies = all.filter((x) => x.parentId === c.id);
  const last = replies.length ? replies[replies.length - 1] : null;
  return (
    <div className={cx("thread cmt-card", c.resolved && "resolved", open && "open")} data-thread={c.id} onClick={() => dispatch({ type: "openThread", id: c.id, docId })}>
      <div className="top"><AnchorChip c={c} whole={whole} /><span className="when">{ago((last || c).createdAt)}</span></div>
      <div className="text">{c.body}</div>
      {c.task ? <div className="cmt-taskchip" data-task-state={c.task.state}>{TASK_LABEL[c.task.state] || c.task.state}{c.task.assignee ? ` · @${c.task.assignee}` : " · unassigned"}{c.task.due ? ` · due ${c.task.due}` : ""}</div> : null}
      <div className="foot"><span>{c.authorLogin}{replies.length ? ` · ${replies.length} ${replies.length === 1 ? "reply" : "replies"}` : ""}</span><span>{c.resolved ? "resolved" : ""}</span></div>
    </div>
  );
}

export function CommentsPane() {
  const a = useAvail();
  const comments = useApp((s) => s.comments);
  const others = useApp((s) => s.otherComments) || [];
  const project = useApp((s) => s.projectComments) || [];
  const sheet = useApp((s) => s.document.docType === "kicad_sch");
  const openThread = useApp((s) => s.openThread);
  const canComment = useApp((s) => !!s.canComment);
  const [tab, setTab] = useState<Tab>("open");
  const roots = comments.filter((c) => !c.parentId), projectRoots = project.filter((c) => !c.parentId);
  const here = [...projectRoots, ...roots];
  const nOpen = here.filter((c) => !c.resolved).length, nResolved = here.length - nOpen;
  const shown = roots.filter((c) => under(tab, c)).sort((x, y) => y.id - x.id);
  const nTasks = here.filter((c) => under("tasks", c)).length + others.reduce((n, d) => n + d.comments.filter((c) => !c.parentId && under("tasks", c)).length, 0);
  const elsewhere = others.map((d) => ({ d, roots: d.comments.filter((c) => !c.parentId && under(tab, c)) })).filter((x) => x.roots.length);
  return (
    <div className="kbody flex-auto min-h-0 overflow-auto px-2 py-1.5 bg-paper text-sm">
      <div className="cmt-tabs">
        <div className="seg" role="group" aria-label="Show">
          <button type="button" className={cx(tab === "open" && "on")} data-tab="open" onClick={() => setTab("open")}>Open<b>{nOpen}</b></button>
          <button type="button" className={cx(tab === "resolved" && "on")} data-tab="resolved" onClick={() => setTab("resolved")}>Resolved<b>{nResolved}</b></button>
          <button type="button" className={cx(tab === "tasks" && "on")} data-tab="tasks" onClick={() => setTab("tasks")} title="Comments made into tasks that are not done yet">Tasks<b>{nTasks}</b></button>
          <button type="button" className={cx(tab === "all" && "on")} data-tab="all" onClick={() => setTab("all")}>All</button>
        </div>
      </div>
      <ProjectComments canComment={canComment} post={(body) => new Promise((done) => dispatch({ type: "commentOnProject", body, done }))}>
        {projectRoots.filter((c) => under(tab, c)).sort((x, y) => y.id - x.id).map((c) => <Card key={c.id} c={c} all={project} open={openThread === c.id} />)}
      </ProjectComments>
      <div className="cmt-section">
        <span>{sheet ? "This sheet" : "This board"}</span>
        <button type="button" className="btn sm" data-uiact="collabComment" disabled={!canComment} title={canComment ? "Click a part or a place to comment on it. Right-click an item to comment on it or its net." : "Sign in to comment"} onClick={(ev) => runUiAction(a, "collabComment", ev.currentTarget)}>+ Add</button>
      </div>
      <div id="threads">
        {shown.map((c) => <Card key={c.id} c={c} all={comments} open={openThread === c.id} whole={sheet ? "The whole sheet" : "The whole board"} />)}
        {!shown.length ? <p className="note">{roots.length
          ? (tab === "open" ? "No open comments on this document." : tab === "tasks" ? "No open tasks on this document. Open a thread and use Make task to assign it." : "No resolved comments on this document.")
          : "No comments yet. Use the comment tool on a part, or right-click a part, a track or a wire to comment on it or its net."}</p> : null}
        {elsewhere.map(({ d, roots: r }) => (
          <div key={d.docId} data-doc-threads={d.docId}>
            <div className="cmt-doc">{d.path}</div>
            {r.map((c) => <Card key={c.id} c={c} all={d.comments} docId={d.docId} />)}
          </div>
        ))}
      </div>
    </div>
  );
}
