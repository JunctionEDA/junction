// Collaborators.tsx — who is in the session; Follow keeps your view on theirs.
import { dispatch, useApp } from "../../store";

// .peer row: flex, centred, 8px gap, 4px pad, 2px radius, panel fill on hover.
const PEER = "peer flex items-center gap-2 p-1 rounded-xs hover:bg-panel";
// .peer .dot: 10px circle (the fill is the peer's own colour, set inline below).
const DOT = "dot w-2.5 h-2.5 rounded-full";
// .peer .who: takes the remaining width and ellipsises.
const WHO = "who flex-1 truncate";

/** A document's name for the list: its file name (power.kicad_sch → power, the board → its file). */
const docLabel = (path: string): string => (path.split("/").pop() || path);

export function CollaboratorsPane() {
  const me = useApp((s) => s.me);
  const peers = useApp((s) => s.peers.list);
  const elsewhere = useApp((s) => s.peers.elsewhere) || [];
  const { follow, followCursor, presenting } = useApp((s) => s.peers);
  return (
    <div className="kbody overflow-auto px-2 py-1.5 min-h-0 flex-auto bg-paper text-sm" id="peers">
      {me ? <div className={PEER}><span className={DOT} style={{ background: "#ffb43a" }} /><span className={WHO}>{me.name || me.login}</span><span className="me text-ink-3 text-xs font-mono font-normal leading-[normal]">you</span><button type="button" className="btn sm" aria-pressed={!!presenting} onClick={() => dispatch({ type: "present" })}>{presenting ? "Stop presenting" : "Follow me"}</button></div> : null}
      {peers.length ? peers.map((p) => (
        <div className="peer p-1 rounded-xs hover:bg-panel" key={p.cid}>
          <div className="flex items-center gap-2">
            <span className={DOT} style={{ background: p.color }} /><span className={WHO}>{p.name}{p.presenting ? " · Presenting" : ""}{p.activity ? <span className="peer-activity text-ink-3 font-normal" data-activity={p.activity}>{` · ${p.activity}`}</span> : null}</span>
          </div>
          <div className="flex flex-wrap gap-1 mt-1">
            <button type="button" className="btn sm" data-follow={p.cid} aria-pressed={follow === p.cid && !followCursor} onClick={() => dispatch({ type: "follow", cid: follow === p.cid && !followCursor ? null : p.cid })}>{follow === p.cid && !followCursor ? "Stop following" : "Follow view"}</button>
            <button type="button" className="btn sm" aria-pressed={follow === p.cid && !!followCursor} onClick={() => dispatch({ type: "follow", cid: follow === p.cid && followCursor ? null : p.cid, cursor: true })}>{follow === p.cid && followCursor ? "Stop following" : "Follow cursor"}</button>
          </div>
        </div>
      )) : elsewhere.length ? null : <p className="note">No one else is here right now. Share the link to invite collaborators.</p>}
      {elsewhere.length ? <div className="text-ink-3 text-xs mt-2 mb-0.5 px-1">On other sheets and boards</div> : null}
      {elsewhere.map((p) => (
        <div className="peer elsewhere flex items-center gap-2 p-1 rounded-xs hover:bg-panel" key={p.docId + "|" + p.cid} data-doc={p.docId}>
          <span className={DOT} style={{ background: p.color }} /><span className={WHO}>{p.name}<span className="text-ink-3"> · {docLabel(p.path)}</span></span>
          <button type="button" className="btn sm" title={`Open ${docLabel(p.path)} and follow ${p.name}`} onClick={() => dispatch({ type: "goToPeer", docId: p.docId, cid: p.cid })}>Go to</button>
        </div>
      ))}
    </div>
  );
}
