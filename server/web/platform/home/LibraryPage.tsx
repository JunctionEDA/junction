// LibraryPage.tsx — /library: design blocks (a schematic paired with its placed and routed layout) and part libraries,
// the person's own ("Mine": theirs and their teams') or everybody's public ones plus Junction's starter blocks
// ("Community").  One search, two switches, a grid of cards; a card opens the block or library with Add to my library,
// Use in project and, for one's own, who can see it.  Server: src/library.rs, src/public_blocks.rs, src/parts.
// Blocks are saved from the editors (Save as Block); part libraries are filled from the Vendor Parts dialog.
import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import type { User } from "../../shared/store";
import { Select } from "../../shared/components/Select";
import * as API from "./api";
import { ago, Avatar, Confirm, Ic, Modal, toast, toastError } from "./ui";
import { renderDesignBlockPreview } from "../../domains/pcb/library/preview";
import {
  byLine, cardLine, emptyText, libraryUrl, useInProjectUrl, VISIBILITY_LABEL,
  type BlockFull, type BlockItem, type Kind, type LibraryItem, type PartsItem, type Scope, type Visibility,
} from "./library-logic";

const go = (path: string) => { if (window.CollabNav) window.CollabNav.navigate(path); else location.href = path; };
const openParts = (tab: "search" | "libraries") => (window as unknown as { KiCadParts?: { open(o: { tab: string }): void } }).KiCadParts?.open({ tab });

// ---------------------------------------------------------------- block previews
const fullCache = new Map<string, Promise<BlockFull>>();
export function loadBlock(id: string, fresh = false): Promise<BlockFull> {
  if (fresh || !fullCache.has(id)) fullCache.set(id, API.api<BlockFull>(`/api/public/design-blocks/${id}`));
  const p = fullCache.get(id)!; p.catch(() => fullCache.delete(id));
  return p;
}

/** One side of a block drawn with the editor's renderer, once the card scrolls into view. */
function BlockCanvas({ id, kind, big }: { id: string; kind: "sch" | "pcb"; big?: boolean }) {
  const ref = useRef<HTMLCanvasElement>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    const el = ref.current; if (!el) return;
    let done = false;
    const draw = () => {
      if (done) return; done = true;
      loadBlock(id).then((b) => {
        const text = kind === "sch" ? b.sch : b.pcb;
        if (!text || !ref.current || !window.KiCadCanvas) { setFailed(!text); return; }
        try { renderDesignBlockPreview(ref.current, kind, text); } catch { setFailed(true); }
      }, () => setFailed(true));
    };
    if (big || typeof IntersectionObserver === "undefined") { draw(); return; }
    const io = new IntersectionObserver((es) => { if (es.some((e) => e.isIntersecting)) { io.disconnect(); draw(); } }, { rootMargin: "200px" });
    io.observe(el);
    return () => io.disconnect();
  }, [id, kind, big]);
  return <canvas ref={ref} className={"lb-canvas " + kind + (failed ? " empty" : "")} aria-hidden="true" />;
}

function PartsPicture({ it }: { it: PartsItem }) {
  return (
    <div className="lb-parts-pic" aria-hidden="true">
      {it.sample.length ? it.sample.slice(0, 6).map((s, i) => <span key={i}>{s}</span>) : <Ic name="grid" size={28} />}
    </div>
  );
}

function VisBadge({ v }: { v: Visibility }) {
  return <span className={"lb-vis " + v} title={`Who can see it: ${VISIBILITY_LABEL[v]}`}><Ic name={v === "public" ? "globe" : v === "team" ? "people" : "lock"} size={12} />{VISIBILITY_LABEL[v]}</span>;
}

function Card({ it, index, onOpen }: { it: LibraryItem; index: number; onOpen: () => void }) {
  return (
    <li className="lb-card" style={{ "--i": Math.min(index, 14) } as CSSProperties}>
      <button type="button" className="lb-card-btn" onClick={onOpen} aria-label={`Open ${it.name}`}>
        <div className={"lb-pic" + (it.kind === "block" && it.has_sch && it.has_pcb ? " pair" : "")}>
          {it.kind === "parts" ? <PartsPicture it={it} /> : <>
            {it.has_sch ? <BlockCanvas id={it.id} kind="sch" /> : null}
            {it.has_pcb ? <BlockCanvas id={it.id} kind="pcb" /> : null}
          </>}
          <span className="lb-kind">{it.kind === "parts" ? "Parts" : "Block"}</span>
        </div>
        <div className="lb-body">
          <div className="lb-name" title={it.name}>{it.name}</div>
          <div className="lb-line">{cardLine(it)}</div>
          <div className="lb-meta">
            {it.kind === "block" && it.official ? <span className="lb-official"><Ic name="check" size={12} />Junction</span>
              : <><Avatar login={byLine(it)} size={16} /><span>{byLine(it)}</span></>}
            {it.mine ? <VisBadge v={it.visibility} /> : it.uses ? <span className="lb-uses">{it.uses} use{it.uses === 1 ? "" : "s"}</span> : null}
          </div>
        </div>
      </button>
    </li>
  );
}

// ---------------------------------------------------------------- who can see it
interface Team { id: string; name: string }
function useTeams(me: User | null): Team[] {
  const [teams, setTeams] = useState<Team[]>([]);
  useEffect(() => { if (me) API.api<{ teams: Team[] }>("/api/teams").then((j) => setTeams(j.teams || []), () => setTeams([])); }, [me]);
  return teams;
}

function VisibilityPicker({ value, team, teams, onChange }: { value: Visibility; team: string | null; teams: Team[]; onChange: (v: Visibility, team: string | null) => void }) {
  const opts = [{ value: "private", label: "Only me" }, ...(teams.length ? [{ value: "team", label: "My team" }] : []), { value: "public", label: "Everyone (Community)" }];
  return (
    <div className="lb-visrow">
      <label>Who can see it<Select value={value} onChange={(v) => onChange(v as Visibility, v === "team" ? (team || teams[0]?.id || null) : null)} options={opts} /></label>
      {value === "team" && teams.length > 1 ? <label>Team<Select value={team || teams[0].id} onChange={(t) => onChange("team", t)} options={teams.map((t) => ({ value: t.id, label: t.name }))} /></label> : null}
    </div>
  );
}

// ---------------------------------------------------------------- use in a project
function PickProject({ block, onClose }: { block: BlockItem; onClose: () => void }) {
  const [list, setList] = useState<API.Project[] | null>(null), [q, setQ] = useState("");
  useEffect(() => { API.listProjects().then((l) => setList(l.filter((p) => !p.role || p.role === "editor" || p.role === "owner")), (e) => { toastError(e); setList([]); }); }, []);
  const shown = (list || []).filter((p) => !q.trim() || p.name.toLowerCase().includes(q.trim().toLowerCase()));
  return (
    <Modal title={`Use “${block.name}” in a project`} onClose={onClose} width={480}>
      <p className="hp-note">The block goes into the project's design block library and its schematic opens with the block on the cursor. {block.has_pcb ? "When you update the board from the schematic, its parts arrive placed and routed." : ""}</p>
      <label className="hp-search"><Ic name="search" /><input type="search" placeholder="Find a project" aria-label="Find a project" value={q} onChange={(e) => setQ(e.target.value)} autoFocus /></label>
      <ul className="lb-projects">
        {!list ? <li className="tp-none">Loading...</li> : !shown.length ? <li className="tp-none">No projects you can edit match.</li> : shown.map((p) => (
          <li key={p.projectId}><button type="button" onClick={() => go(useInProjectUrl(p.projectId, block.id))}><Ic name="file" size={14} /><span>{p.name}</span><small>{ago(p.updatedAt)}</small></button></li>
        ))}
      </ul>
    </Modal>
  );
}

// ---------------------------------------------------------------- one item
function BlockView({ item, me, teams, onClose, onChanged }: { item: BlockItem; me: User | null; teams: Team[]; onClose: () => void; onChanged: () => void }) {
  const [full, setFull] = useState<BlockFull | null>(null), [side, setSide] = useState<"sch" | "pcb">(item.has_sch ? "sch" : "pcb");
  const [busy, setBusy] = useState(false), [pick, setPick] = useState(false), [del, setDel] = useState(false);
  const [vis, setVis] = useState<Visibility>(item.visibility), [team, setTeam] = useState<string | null>(item.team_id || null);
  useEffect(() => { loadBlock(item.id).then(setFull, toastError); }, [item.id]);
  const mine = item.mine;
  const add = async () => {
    if (!me) { location.href = API.loginUrl("/library"); return; }
    setBusy(true);
    try { const r = await API.api<{ id: string; name: string }>(`/api/public/design-blocks/${item.id}/copy`, { method: "POST" }); toast(`“${r.name}” is in your library`); onChanged(); }
    catch (e) { toastError(e); }
    setBusy(false);
  };
  const share = async (v: Visibility, t: string | null) => {
    setVis(v); setTeam(t);
    try { await API.api(`/api/public/design-blocks/${item.id}`, { method: "PATCH", json: { visibility: v, team_id: t } }); toast(`Now visible to: ${VISIBILITY_LABEL[v]}`); onChanged(); }
    catch (e) { toastError(e); setVis(item.visibility); }
  };
  return (
    <Modal title={item.name} onClose={onClose} width={760}
      footer={<>
        {mine ? <button type="button" className="btn" onClick={() => setDel(true)}><Ic name="trash" />Delete</button> : <button type="button" className="btn" disabled={busy} onClick={() => void add()}><Ic name="plus" />Add to my library</button>}
        <button type="button" className="btn primary" onClick={() => (me ? setPick(true) : (location.href = API.loginUrl("/library")))}><Ic name="open" />Use in project</button>
      </>}>
      <div className="lb-view">
        {item.has_sch && item.has_pcb ? (
          <div className="hp-seg" role="tablist" aria-label="Show">
            <button type="button" role="tab" aria-selected={side === "sch"} className={side === "sch" ? "on" : ""} onClick={() => setSide("sch")}>Schematic</button>
            <button type="button" role="tab" aria-selected={side === "pcb"} className={side === "pcb" ? "on" : ""} onClick={() => setSide("pcb")}>Layout</button>
          </div>
        ) : null}
        <div className={"lb-big " + side}>{full ? <BlockCanvas key={side} id={item.id} kind={side} big /> : <p className="tp-none">Loading...</p>}</div>
        {item.description ? <p className="lb-desc">{item.description}</p> : null}
        <dl className="lb-facts">
          <dt>Contains</dt><dd>{cardLine(item)}</dd>
          <dt>By</dt><dd>{byLine(item)}</dd>
          {item.license ? <><dt>License</dt><dd>{item.license}</dd></> : null}
          {item.official ? null : <><dt>Updated</dt><dd>{ago(item.updated_at)}</dd></>}
          {item.keywords ? <><dt>Keywords</dt><dd>{item.keywords}</dd></> : null}
        </dl>
        {mine ? <VisibilityPicker value={vis} team={team} teams={teams} onChange={(v, t) => void share(v, t)} /> : null}
        {item.has_pcb ? <p className="hp-note">This block carries its board layout. Placed in a schematic, its parts reach the board already placed and routed.</p> : null}
      </div>
      {pick ? <PickProject block={item} onClose={() => setPick(false)} /> : null}
      {del ? <Confirm title="Delete block" action="Delete" danger onClose={() => setDel(false)} body={<p>Delete <b>“{item.name}”</b> from your library? Projects that already use it keep their copy.</p>}
        onConfirm={async () => { await API.api(`/api/public/design-blocks/${item.id}`, { method: "DELETE" }); toast(`Deleted “${item.name}”`); onChanged(); onClose(); }} /> : null}
    </Modal>
  );
}

interface LibFull { id: string; name: string; description: string; mine: boolean; visibility: Visibility; team_id: string | null;
  items: { id: string; vendor_name: string; vendor_id: string; mpn: string; manufacturer: string; description?: string; package?: string }[] }

function PartsView({ item, me, teams, onClose, onChanged }: { item: PartsItem; me: User | null; teams: Team[]; onClose: () => void; onChanged: () => void }) {
  const [full, setFull] = useState<LibFull | null>(null), [busy, setBusy] = useState(false);
  const [vis, setVis] = useState<Visibility>(item.visibility), [team, setTeam] = useState<string | null>(item.team_id || null);
  useEffect(() => { if (me) API.api<LibFull>(`/api/libraries/${item.id}`).then(setFull, toastError); }, [item.id, me]);
  const add = async () => {
    if (!me) { location.href = API.loginUrl("/library"); return; }
    setBusy(true);
    try { const r = await API.api<{ name: string }>(`/api/libraries/${item.id}/copy`, { method: "POST" }); toast(`“${r.name}” is in your library`); onChanged(); }
    catch (e) { toastError(e); }
    setBusy(false);
  };
  const share = async (v: Visibility, t: string | null) => {
    setVis(v); setTeam(t);
    try { await API.api(`/api/libraries/${item.id}`, { method: "PATCH", json: { visibility: v, team_id: t } }); toast(`Now visible to: ${VISIBILITY_LABEL[v]}`); onChanged(); }
    catch (e) { toastError(e); setVis(item.visibility); }
  };
  return (
    <Modal title={item.name} onClose={onClose} width={680}
      footer={<>
        {item.mine ? null : <button type="button" className="btn" disabled={busy} onClick={() => void add()}><Ic name="plus" />Add to my library</button>}
        {item.can_edit ? <button type="button" className="btn primary" onClick={() => { onClose(); openParts("libraries"); }}><Ic name="edit" />Edit parts</button> : null}
      </>}>
      <div className="lb-view">
        {item.description ? <p className="lb-desc">{item.description}</p> : null}
        {!me ? <p className="hp-note">Sign in to see the parts in this library.</p> : !full ? <p className="tp-none">Loading...</p> : (
          <table className="lb-table"><thead><tr><th>Part</th><th>Manufacturer</th><th>Package</th><th>Source</th></tr></thead>
            <tbody>{full.items.map((p) => <tr key={p.id}><td><b>{p.mpn || p.vendor_id}</b>{p.description ? <small>{p.description}</small> : null}</td><td>{p.manufacturer}</td><td>{p.package || ""}</td><td>{p.vendor_name} {p.vendor_id}</td></tr>)}</tbody>
          </table>
        )}
        {item.mine ? <VisibilityPicker value={vis} team={team} teams={teams} onChange={(v, t) => void share(v, t)} /> : null}
      </div>
    </Modal>
  );
}

// ---------------------------------------------------------------- the page
export function LibraryPage({ me, tick }: { me: User | null; tick: number }) {
  const [scope, setScope] = useState<Scope>(() => (me && localStorage.getItem("junction.library.scope") === "mine" ? "mine" : "community"));
  const [kind, setKind] = useState<Kind>("all");
  const [q, setQ] = useState(""), [query, setQuery] = useState("");
  const [items, setItems] = useState<LibraryItem[] | null>(null), [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState<LibraryItem | null>(null);
  const teams = useTeams(me);
  const seq = useRef(0);
  useEffect(() => { const t = setTimeout(() => setQuery(q), 200); return () => clearTimeout(t); }, [q]);
  const load = useCallback(async () => {
    const mine = ++seq.current;
    try { const j = await API.api<{ items: LibraryItem[] }>(libraryUrl(scope, kind, query)); if (mine === seq.current) { setItems(j.items); setError(null); } }
    catch (e) { if (mine === seq.current) setError(e instanceof Error ? e.message : String(e)); }
  }, [scope, kind, query]);
  useEffect(() => { void load(); }, [load, tick]);
  const pickScope = (s: Scope) => { if (s === "mine" && !me) { location.href = API.loginUrl("/library"); return; } setScope(s); setItems(null); localStorage.setItem("junction.library.scope", s); };
  const counts = useMemo(() => ({ blocks: (items || []).filter((i) => i.kind === "block").length, parts: (items || []).filter((i) => i.kind === "parts").length }), [items]);
  return (
    <>
      <header className="hp-head">
        <div className="hp-head-title"><h1>Library</h1></div>
        {me ? <div className="hp-head-acts always">
          <button type="button" className="btn" onClick={() => openParts("search")}><Ic name="search" />Find parts</button>
          <button type="button" className="btn" onClick={() => openParts("libraries")}><Ic name="plus" />New part library</button>
        </div> : null}
      </header>
      <p className="hp-lead">Design blocks are ready-made circuits: a schematic with its placed and routed board layout. Part libraries are lists of parts you trust. Keep your own, share them with your team or everybody, and use what others shared.</p>
      <div className="lb-tools">
        <div className="hp-seg" role="tablist" aria-label="Whose">
          <button type="button" role="tab" aria-selected={scope === "mine"} className={scope === "mine" ? "on" : ""} onClick={() => pickScope("mine")}>Mine</button>
          <button type="button" role="tab" aria-selected={scope === "community"} className={scope === "community" ? "on" : ""} onClick={() => pickScope("community")}>Community</button>
        </div>
        <label className="hp-search lb-search"><Ic name="search" />
          <input type="search" placeholder={scope === "mine" ? "Search my library" : "Search blocks and part libraries"} aria-label="Search the library" value={q} onChange={(ev) => setQ(ev.target.value)} /></label>
        <div className="lb-chips" role="group" aria-label="Show">
          {(["all", "blocks", "parts"] as Kind[]).map((k) => (
            <button type="button" key={k} aria-pressed={kind === k} className={kind === k ? "on" : ""} onClick={() => setKind(k)}>
              {k === "all" ? "All" : k === "blocks" ? "Blocks" : "Parts"}{items && kind === "all" && k !== "all" ? <small>{k === "blocks" ? counts.blocks : counts.parts}</small> : null}
            </button>
          ))}
        </div>
      </div>
      {error ? <div className="hp-error" role="alert"><span>{error}</span><button type="button" className="btn sm" onClick={() => void load()}>Try again</button></div> : null}
      {!items && !error ? <ul className="lb-grid">{Array.from({ length: 8 }, (_, i) => <li key={i} className="lb-card skel" />)}</ul> : null}
      {items && !items.length ? <div className="hp-empty small"><p>{emptyText(scope, kind, query)}</p>{scope === "mine" && !query ? <button type="button" className="btn" onClick={() => pickScope("community")}>Browse Community</button> : null}</div> : null}
      {items && items.length ? <ul className="lb-grid">{items.map((it, i) => <Card key={it.kind + it.id} it={it} index={i} onOpen={() => setOpen(it)} />)}</ul> : null}
      {open && open.kind === "block" ? <BlockView item={open} me={me} teams={teams} onClose={() => setOpen(null)} onChanged={() => { fullCache.delete(open.id); void load(); }} /> : null}
      {open && open.kind === "parts" ? <PartsView item={open} me={me} teams={teams} onClose={() => setOpen(null)} onChanged={() => void load()} /> : null}
    </>
  );
}
