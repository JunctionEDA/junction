// CommentsList.tsx — the Comments panel of a part studio: the threads about the project as a whole, then those of
// the document, open or resolved, each with what it is pinned to.  The cards are the electronics editor's
// (platform/review/review.css), and so is the Project part (shared/components/panes/ProjectComments.tsx).
import { useState } from "react";
import { ProjectComments } from "../../../shared/components/panes/ProjectComments";
import { ago, cx } from "../../../shared/util";
import { useStudio } from "../ui/hooks";
import type { PartStudio } from "../ui/studio";
import type { Pick } from "../viewport/modelview";
import { showAnchor } from "./CommentPins";
import { isUnpinned, pinPoint, threadLabel, type Composing, type PlatformComment } from "./comments";
import { useStore } from "./hooks";
import type { StudioCollab } from "./studio-collab";

type Tab = "open" | "resolved" | "all";
const NONE: PlatformComment[] = [];

/** What a comment started now would be about: the picked face, edge or vertex, else the selected feature. */
export function commentTarget(studio: PartStudio, c: StudioCollab, pick?: Pick | null): Composing | null {
  const s = studio.getState();
  const p = pick !== undefined ? pick : s.selection.find((x) => x.kind === "face" || x.kind === "edge" || x.kind === "vertex") || null;
  if (p && (p.kind === "face" || p.kind === "edge" || p.kind === "vertex")) {
    const made = c.meshes.get(p.body)?.createdBy || null;
    const of = s.bodies.find((b) => b.id === p.body)?.name || s.features.find((f) => f.id === made)?.name || "the model";
    return { target: { kind: p.kind, body: p.body, name: p.name }, point: p.point, label: `${p.kind === "face" ? "Face" : p.kind === "edge" ? "Edge" : "Vertex"} of ${of}`, createdBy: made };
  }
  if (pick === undefined && s.selectedFeature) {
    const f = s.features.find((x) => x.id === s.selectedFeature);
    if (f) return { target: { kind: "feature", featureId: f.id }, point: null, label: f.name, createdBy: null };
  }
  return null;
}

/** Start a comment: on what is selected, or (nothing selected) on the next thing clicked in the viewport. */
export function startComment(studio: PartStudio, c: StudioCollab): void {
  const now = commentTarget(studio, c);
  if (now) { c.comments.compose(now); return; }
  const done = () => { studio.view.pointerTool = null; studio.keyHandler = null; c.comments.setPicking(false); };
  if (c.comments.getState().picking) { done(); return; }
  c.comments.setPicking(true);
  studio.view.pointerTool = {
    up: (ev) => {
      const pick = studio.view.pick(ev);
      const target = pick ? commentTarget(studio, c, pick) : null;
      if (!target) { studio.host.toast("Click a face, an edge or a vertex of the model.", 2500); return; }
      done(); c.comments.compose(target);
    },
  };
  studio.keyHandler = (ev) => { if (ev.key !== "Escape") return false; done(); return true; };
  studio.viewport.canvas.focus();
}

function Card({ c, r, all, open }: { c: StudioCollab; r: PlatformComment; all: PlatformComment[]; open: boolean }) {
  const replies = all.filter((x) => x.parentId === r.id);
  const last = replies.length ? replies[replies.length - 1] : null;
  const whole = isUnpinned(r), pin = whole ? null : pinPoint(r, c.pins);
  const gone = !whole && (!pin || pin.lost);
  return (
    <div className={cx("thread cmt-card", r.resolved && "resolved", open && "open")} data-thread={r.id}
      onClick={() => { c.comments.openThread(open ? null : r.id); if (!open) showAnchor(c, r); }}>
      <div className="top"><span className={cx("cmt-anchor", whole && "whole", gone && r.anchor && "gone")} data-anchor={r.projectId ? "project" : whole ? "document" : r.anchor ? "item" : "spot"}><i />{threadLabel(r)}</span><span className="when">{ago((last || r).createdAt)}</span></div>
      <div className="text">{r.body}</div>
      <div className="foot"><span>{r.authorLogin}{replies.length ? ` · ${replies.length} ${replies.length === 1 ? "reply" : "replies"}` : ""}</span><span>{r.resolved ? "resolved" : ""}</span></div>
    </div>
  );
}

export function CommentsList({ c }: { c: StudioCollab }) {
  const comments = useStore(c.comments, (s) => s.comments, NONE);
  const project = useStore(c.comments, (s) => s.project, NONE);
  const open = useStore(c.comments, (s) => s.open, null);
  const loaded = useStore(c.comments, (s) => s.loaded, false);
  const error = useStore(c.comments, (s) => s.error, null);
  const role = useStudio(c.studio, (s) => s.status.role);
  const sketch = useStudio(c.studio, (s) => !!s.sketch);
  useStudio(c.studio, (s) => s.bodies);
  const [tab, setTab] = useState<Tab>("open");
  const canComment = c.studio.host.signedIn && (role === "editor" || role === "commenter");
  const roots = comments.filter((x) => !x.parentId);
  const projectRoots = project.filter((x) => !x.parentId), here = [...projectRoots, ...roots];
  const nOpen = here.filter((x) => !x.resolved).length, nResolved = here.length - nOpen;
  const under = (list: PlatformComment[]) => list.filter((x) => (tab === "all" ? true : tab === "open" ? !x.resolved : x.resolved)).sort((a, b) => b.id - a.id);
  const shown = under(roots);
  const postOnProject = async (body: string) => {
    const ok = await c.comments.postOnProject(body);
    if (!ok) c.studio.host.toast(`Couldn't post: ${c.comments.getState().error || "the server did not answer"}`, 4000);
    return ok;
  };
  return (
    <div className="px-2 py-1.5 text-sm" id="cadComments" data-threads={roots.length}>
      <div className="cmt-tabs">
        <div className="seg" role="group" aria-label="Show">
          <button type="button" className={cx(tab === "open" && "on")} data-tab="open" onClick={() => setTab("open")}>Open<b>{nOpen}</b></button>
          <button type="button" className={cx(tab === "resolved" && "on")} data-tab="resolved" onClick={() => setTab("resolved")}>Resolved<b>{nResolved}</b></button>
          <button type="button" className={cx(tab === "all" && "on")} data-tab="all" onClick={() => setTab("all")}>All</button>
        </div>
      </div>
      {error && !shown.length ? <p className="note m-0 text-err">{error}</p> : null}
      <ProjectComments canComment={canComment} post={postOnProject}>
        {under(projectRoots).map((r) => <Card key={r.id} c={c} r={r} all={project} open={open === r.id} />)}
      </ProjectComments>
      <div className="cmt-section">
        <span>This part studio</span>
        <button type="button" className="btn sm" data-add-comment disabled={!canComment || sketch}
          title={!canComment ? "Sign in with comment access to comment" : sketch ? "Finish the sketch first" : "Comment on the selected face, edge, vertex or feature; or click one after this"}
          onClick={() => startComment(c.studio, c)}>+ Add</button>
      </div>
      {shown.map((r) => <Card key={r.id} c={c} r={r} all={comments} open={open === r.id} />)}
      {loaded && !shown.length && !error ? <p className="note m-0">{roots.length
        ? (tab === "open" ? "No open comments on this part studio." : "No resolved comments on this part studio.")
        : "No comments yet. Select a face, an edge or a feature and choose Comment."}</p> : null}
      {!loaded ? <p className="note m-0">Loading…</p> : null}
    </div>
  );
}
