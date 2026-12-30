// ProjectComments.tsx — the "Project" part of a comments panel: the threads about the project as a whole, pinned to
// nothing, and the box one is written in.  The board and schematic editors' pane (Comments.tsx) and the CAD editors'
// (domains/mechanical/collab/CommentsList.tsx) show the same part; each gives its own cards as the children.
import { useState, type ReactNode } from "react";

export function ProjectComments({ canComment, post, children }: {
  canComment: boolean;
  /** Start a thread; whether it went through (the text stays in the box when it did not). */
  post: (text: string) => Promise<boolean>;
  children?: ReactNode;
}) {
  const [writing, setWriting] = useState(false);
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const stop = () => { setWriting(false); setText(""); };
  const send = async () => {
    const body = text.trim(); if (!body || busy) return;
    setBusy(true);
    const ok = await post(body);
    setBusy(false);
    if (ok) stop();
  };
  return (
    <section data-project-comments aria-label="Comments on the project">
      <div className="cmt-section">
        <span>Project</span>
        {writing ? null : <button type="button" className="btn sm" data-comment-project disabled={!canComment}
          title={canComment ? "Comment on the project as a whole: pinned to nothing, listed here in every document" : "You need comment access, signed in, to write one"}
          onClick={() => setWriting(true)}>+ Add</button>}
      </div>
      {writing ? (
        <form className="cmt-form cmt-section-form" data-project-compose onSubmit={(ev) => { ev.preventDefault(); void send(); }}>
          <textarea autoFocus rows={3} value={text} maxLength={4000} placeholder="Say something about the project…" aria-label="Comment on the project" onChange={(ev) => setText(ev.target.value)}
            onKeyDown={(ev) => { ev.stopPropagation(); if (ev.key === "Escape") stop(); if (ev.key === "Enter" && (ev.ctrlKey || ev.metaKey)) { ev.preventDefault(); void send(); } }} />
          <div className="row">
            <button type="submit" className="btn sm primary" disabled={busy || !text.trim()}>Post</button>
            <button type="button" className="btn sm" onClick={stop}>Cancel</button>
          </div>
        </form>
      ) : null}
      {children}
    </section>
  );
}
