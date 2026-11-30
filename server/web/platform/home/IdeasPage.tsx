// IdeasPage.tsx — /ideas: the public ideas board (forum request "a public ideas board with voting", like Altium's
// BugCrunch).  Everyone can read it; signed-in people post ideas, vote (one vote each, taken back with a second
// press) and comment; maintainers mark where an idea stands.  /ideas/<id> opens one idea.  Server: src/ideas.rs.
import { useCallback, useEffect, useState } from "react";
import { Select } from "../../shared/components/Select";
import type { User } from "../../shared/store";
import * as API from "./api";
import { ago, Avatar, Confirm, Ic, Modal, toast, toastError } from "./ui";
import { AREA_LABEL, applyVote, areaLabel, ideaProblem, STATUS_LABEL, statusLabel, type Idea, type IdeaStatus } from "./ideas-logic";

const go = (path: string) => { if (window.CollabNav) window.CollabNav.navigate(path); else location.href = path; };
interface Comment { id: string; body: string; createdAt: string; author: string | null; authorAvatar: string | null; mine: boolean }
type Full = Idea & { commentList: Comment[]; mine: boolean; maintainer: boolean; duplicate?: { id: string; title: string } };

function VoteButton({ idea, me, onVote }: { idea: Idea; me: User | null; onVote: (vote: boolean) => void }) {
  return (
    <button type="button" className={"ip-vote" + (idea.voted ? " on" : "")} aria-pressed={idea.voted} title={me ? (idea.voted ? "Take your vote back" : "Vote for this idea") : "Sign in to vote"}
      onClick={(ev) => { ev.stopPropagation(); if (!me) { location.href = API.loginUrl(location.pathname); return; } onVote(!idea.voted); }}>
      <Ic name="vote" size={14} /><b>{idea.votes}</b>
    </button>
  );
}

const Status = ({ s }: { s: string }) => <span className={`ip-status ip-${s}`}>{statusLabel(s)}</span>;

function NewIdea({ onClose, onMade }: { onClose: () => void; onMade: (id: string) => void }) {
  const [title, setTitle] = useState(""), [body, setBody] = useState(""), [area, setArea] = useState("other"), [busy, setBusy] = useState(false);
  const problem = ideaProblem(title, body);
  const submit = async () => {
    if (problem) { toast(problem, { kind: "err" }); return; }
    setBusy(true);
    try { const j = await API.api<{ id: string }>("/api/ideas", { method: "POST", json: { title, body, area } }); onMade(j.id); }
    catch (e) { toastError(e); setBusy(false); }
  };
  return (
    <Modal title="Post an idea" onClose={onClose} busy={busy} width={560}
      footer={<><button type="button" className="btn" onClick={onClose}>Cancel</button><button type="button" className="btn primary" disabled={busy || !!problem} onClick={() => void submit()}>Post</button></>}>
      <label className="ip-field">Title<input type="text" value={title} maxLength={140} placeholder="Hide net labels without disconnecting them" onChange={(e) => setTitle(e.target.value)} autoFocus /></label>
      <label className="ip-field">Area<Select value={area} onChange={setArea} options={Object.entries(AREA_LABEL).map(([value, label]) => ({ value, label }))} /></label>
      <label className="ip-field">Description<textarea rows={7} value={body} maxLength={8000} placeholder="What would you do with it, and how do you work around it today?" onChange={(e) => setBody(e.target.value)} /></label>
      <p className="ip-hint">Search the board first: a vote on an idea that is already there counts for more than a second copy.</p>
    </Modal>
  );
}

function IdeaView({ id, me }: { id: string; me: User | null }) {
  const [idea, setIdea] = useState<Full | null>(null), [err, setErr] = useState(""), [reply, setReply] = useState(""), [busy, setBusy] = useState(false);
  const [del, setDel] = useState(false), [status, setStatus] = useState<IdeaStatus>("open"), [note, setNote] = useState(""), [dup, setDup] = useState("");
  const load = useCallback(() => API.api<Full>(`/api/ideas/${id}`).then((j) => { setIdea(j); setStatus(j.status); setNote(j.statusNote); setDup(j.duplicateOf || ""); }, (e) => setErr(e.message)), [id]);
  useEffect(() => { void load(); }, [load]);
  if (err) return <div className="ip"><button type="button" className="btn" onClick={() => go("/ideas")}>All ideas</button><p className="tp-none">{err}</p></div>;
  if (!idea) return <div className="ip"><p className="tp-none">Loading...</p></div>;
  const vote = (v: boolean) => { setIdea({ ...idea, ...applyVote([idea], idea.id, v)[0] }); void API.api(`/api/ideas/${id}/vote`, { method: "POST", json: { vote: v } }).catch((e) => { toastError(e); void load(); }); };
  const send = async () => {
    if (!reply.trim()) return; setBusy(true);
    try { await API.api(`/api/ideas/${id}/comments`, { method: "POST", json: { body: reply } }); setReply(""); await load(); } catch (e) { toastError(e); }
    setBusy(false);
  };
  const saveStatus = async () => {
    try { await API.api(`/api/ideas/${id}`, { method: "PATCH", json: { status, status_note: note, duplicate_of: status === "duplicate" && dup ? dup.trim().replace(/^.*\/ideas\//, "") : undefined } }); toast("Saved"); await load(); } catch (e) { toastError(e); }
  };
  return (
    <div className="ip">
      <button type="button" className="btn ip-back" onClick={() => go("/ideas")}><Ic name="chevron" size={14} />All ideas</button>
      <div className="ip-detail">
        <VoteButton idea={idea} me={me} onVote={vote} />
        <div className="ip-main">
          <h1>{idea.title}</h1>
          <div className="ip-meta"><Status s={idea.status} /><span>{areaLabel(idea.area)}</span>
            {idea.author ? <><Avatar login={idea.author} url={idea.authorAvatar} size={16} /><span>{idea.author}</span></> : null}<span>{ago(idea.createdAt)}</span></div>
          {idea.body ? <p className="ip-body">{idea.body}</p> : null}
          {idea.statusNote || idea.duplicate ? <div className="ip-note"><b>{statusLabel(idea.status)}</b>{idea.statusNote ? `: ${idea.statusNote}` : ""}
            {idea.duplicate ? <> (see <a href={`/ideas/${idea.duplicate.id}`} onClick={(e) => { e.preventDefault(); go(`/ideas/${idea.duplicate!.id}`); }}>{idea.duplicate.title}</a>)</> : null}</div> : null}
          {idea.mine || idea.maintainer ? <button type="button" className="btn ip-del" onClick={() => setDel(true)}><Ic name="trash" size={14} />Take down</button> : null}
        </div>
      </div>
      {idea.maintainer ? <div className="tp-card ip-admin"><h2>Where it stands</h2>
        <div className="ip-row"><Select value={status} onChange={(v) => setStatus(v as IdeaStatus)} options={Object.entries(STATUS_LABEL).map(([value, label]) => ({ value, label }))} />
          {status === "duplicate" ? <input type="text" placeholder="The idea it duplicates (its link or id)" value={dup} onChange={(e) => setDup(e.target.value)} /> : null}</div>
        <textarea rows={2} placeholder="A note for everyone (what is planned, why it was declined...)" value={note} onChange={(e) => setNote(e.target.value)} />
        <button type="button" className="btn primary" onClick={() => void saveStatus()}>Save</button></div> : null}
      <h2 className="ip-h2">{idea.comments} comment{idea.comments === 1 ? "" : "s"}</h2>
      <ul className="ip-comments">
        {idea.commentList.map((c) => <li key={c.id}><div className="ip-meta">{c.author ? <><Avatar login={c.author} url={c.authorAvatar} size={16} /><b>{c.author}</b></> : null}<span>{ago(c.createdAt)}</span>
          {c.mine || idea.maintainer ? <button type="button" className="ip-x" aria-label="Delete comment" onClick={() => void API.api(`/api/ideas/${id}/comments/${c.id}`, { method: "DELETE" }).then(load, toastError)}><Ic name="close" size={12} /></button> : null}</div>
          <p>{c.body}</p></li>)}
      </ul>
      {me ? <div className="ip-reply"><textarea rows={3} value={reply} maxLength={4000} placeholder="Add a comment" onChange={(e) => setReply(e.target.value)} />
        <button type="button" className="btn primary" disabled={busy || !reply.trim()} onClick={() => void send()}>Comment</button></div>
        : <a className="btn primary" href={API.loginUrl(location.pathname)}>Sign in to vote and comment</a>}
      {del ? <Confirm title="Take this idea down?" body="Its votes and comments go with it." action="Take down" danger onClose={() => setDel(false)}
        onConfirm={async () => { await API.api(`/api/ideas/${id}`, { method: "DELETE" }); toast("Taken down"); go("/ideas"); }} /> : null}
    </div>
  );
}

export function IdeasPage({ me, tick }: { me: User | null; tick: number }) {
  const m = /^\/ideas\/([0-9a-f-]{36})/i.exec(location.pathname);
  if (m) return <IdeaView key={m[1] + tick} id={m[1]} me={me} />;
  return <IdeasList me={me} tick={tick} />;
}

function IdeasList({ me, tick }: { me: User | null; tick: number }) {
  const [ideas, setIdeas] = useState<Idea[] | null>(null), [counts, setCounts] = useState<Record<string, number>>({});
  const [q, setQ] = useState(""), [status, setStatus] = useState("open"), [area, setArea] = useState("all"), [sort, setSort] = useState("top"), [posting, setPosting] = useState(false);
  const load = useCallback(() => {
    const p = new URLSearchParams({ status, area, sort }); if (q.trim()) p.set("q", q.trim());
    return API.api<{ ideas: Idea[]; counts: Record<string, number> }>(`/api/ideas?${p}`).then((j) => { setIdeas(j.ideas); setCounts(j.counts || {}); }, toastError);
  }, [q, status, area, sort]);
  useEffect(() => { const t = setTimeout(() => { void load(); }, q ? 250 : 0); return () => clearTimeout(t); }, [load, tick, q]);
  const vote = (id: string, v: boolean) => { setIdeas((l) => l && applyVote(l, id, v)); void API.api(`/api/ideas/${id}/vote`, { method: "POST", json: { vote: v } }).catch((e) => { toastError(e); void load(); }); };
  const total = Object.values(counts).reduce((a, b) => a + b, 0);
  return (
    <div className="ip">
      <div className="ip-head">
        <div><h1>Ideas</h1><p className="tp-lead">What should Junction do next? Post an idea, vote for the ones you want (one vote each) and say how you would use them. The most wanted rise to the top, and each one shows whether it is planned, in progress or done.</p></div>
        {me ? <button type="button" className="btn primary" onClick={() => setPosting(true)}><Ic name="plus" />Post an idea</button>
          : <a className="btn primary" href={API.loginUrl("/ideas")}>Sign in to post and vote</a>}
      </div>
      <div className="ip-filters">
        <input type="search" placeholder="Search ideas" value={q} onChange={(e) => setQ(e.target.value)} aria-label="Search ideas" />
        <Select value={status} onChange={setStatus} label="Status" options={[{ value: "all", label: `All (${total})` }, ...Object.entries(STATUS_LABEL).map(([value, label]) => ({ value, label: `${label} (${counts[value] || 0})` }))]} />
        <Select value={area} onChange={setArea} label="Area" options={[{ value: "all", label: "All areas" }, ...Object.entries(AREA_LABEL).map(([value, label]) => ({ value, label }))]} />
        <Select value={sort} onChange={setSort} label="Sort" options={[{ value: "top", label: "Most votes" }, { value: "new", label: "Newest" }, { value: "updated", label: "Recently active" }]} />
      </div>
      {ideas === null ? <p className="tp-none">Loading...</p> : !ideas.length ? <p className="tp-none">{q ? "No idea matches. Post it!" : "No ideas here yet."}</p> : (
        <ul className="ip-list">
          {ideas.map((i) => (
            <li key={i.id} className="ip-item" tabIndex={0} onClick={() => go(`/ideas/${i.id}`)} onKeyDown={(e) => { if (e.key === "Enter") go(`/ideas/${i.id}`); }}>
              <VoteButton idea={i} me={me} onVote={(v) => vote(i.id, v)} />
              <div className="ip-main"><b className="ip-title">{i.title}</b>
                {i.body ? <p className="ip-excerpt">{i.body}</p> : null}
                <div className="ip-meta"><Status s={i.status} /><span>{areaLabel(i.area)}</span>{i.author ? <span>{i.author}</span> : null}<span>{ago(i.createdAt)}</span>
                  {i.comments ? <span>{i.comments} comment{i.comments === 1 ? "" : "s"}</span> : null}</div></div>
            </li>))}
        </ul>)}
      {posting ? <NewIdea onClose={() => setPosting(false)} onMade={(id) => { setPosting(false); toast("Posted. Thanks!"); go(`/ideas/${id}`); }} /> : null}
    </div>
  );
}
