// TransferDialog.tsx — "Copy or move to another project", from a tab's menu and from a row of the Home tab: which
// project (or a new one), which folder of it, a copy or the documents themselves.  Before anything happens it lists
// what would go, with what the thing needs, as the server works it out (transfer.ts, a dry run); a move that would
// take something from a document that stays says so and has to be meant.  A KiCad-style dialog (theme.css .kd-*).
import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { CloseMark } from "../../shared/components/Icon";
import { Select } from "../../shared/components/Select";
import { useApp } from "../../shared/store";
import { cx } from "../../shared/util";
import { Ic, ago, toast } from "../home/ui";
import type { ApiError } from "./api";
import {
  createEmptyProject, doneText, dropProject, fetchFolders, fetchProjects, opensAt, planLines, targets, transfer,
  type TargetProject, type TransferAnswer, type TransferSubject,
} from "./transfer";

const NEW = "new";
const said = (e: unknown): string => (e as Error).message || "That did not work.";
const go = (path: string): void => { if (window.CollabNav) window.CollabNav.navigate(path); else location.href = path; };
const Glyph = ({ svg, tint }: { svg: string; tint?: string }) => (
  <svg viewBox="0 0 24 24" width={15} height={15} fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className="flex-none"
    style={{ color: tint ? `var(--${tint})` : "var(--ink-2)" }} dangerouslySetInnerHTML={{ __html: svg }} />
);
const LIST = "m-0 p-0 list-none border border-line rounded-sm bg-panel overflow-auto outline-none focus-visible:border-blue";
const ROW = "flex items-center gap-2 h-7 px-2 cursor-default";

export function TransferDialog({ projectId, subject, canMove, onMoved, onClose }: {
  projectId: string; subject: TransferSubject;
  /** the person may change this project: things can leave it, and a copy brings its history */
  canMove: boolean;
  /** something left this project */
  onMoved: () => void; onClose: () => void;
}) {
  const me = useApp((s) => s.me?.login);
  const [projects, setProjects] = useState<TargetProject[] | null>(null);
  const [q, setQ] = useState("");
  const [to, setTo] = useState<string | null>(null);   // a project, or NEW
  const [name, setName] = useState(subject.name.replace(/\.[^.]+$/, ""));
  const [folders, setFolders] = useState<string[]>([]);
  const [folder, setFolder] = useState("");
  const [move, setMove] = useState(false);
  const [history, setHistory] = useState(true);
  const [plan, setPlan] = useState<{ of: string; answer: TransferAnswer } | null>(null);
  const [error, setError] = useState("");
  const [again, setAgain] = useState(0);
  const [busy, setBusy] = useState(false);
  const search = useRef<HTMLInputElement>(null);
  const rows = useRef<HTMLUListElement>(null);
  const box = useRef<HTMLDivElement>(null);

  useEffect(() => {
    let live = true;
    fetchProjects().then((l) => { if (live) setProjects(l); }).catch((e) => { if (live) { setProjects([]); setError(said(e)); } });
    search.current?.focus();
    return () => { live = false; };
  }, []);
  const list = useMemo(() => targets(projects || [], projectId, q), [projects, projectId, q]);
  const target = to && to !== NEW ? (projects || []).find((p) => p.projectId === to) : undefined;
  // a new project is seen by who sees this one; a project that is not in the person's own list came by a link: private
  const isPublic = !!(projects || []).find((p) => p.projectId === projectId)?.public;

  // the folders of the project it goes to
  useEffect(() => {
    setFolders([]); setFolder("");
    if (!target) return;
    let live = true;
    fetchFolders(target).then((f) => { if (live) setFolders(f); }).catch(() => {});
    return () => { live = false; };
  }, [target?.projectId]);

  // what would go: asked again whenever a choice changes it.  Before a project is chosen it is what a new one would get.
  const choice = [to || NEW, folder, move ? "move" : "copy"].join("\n");
  const request = { to: target?.projectId, documents: subject.documents, folders: subject.folders, folder: target ? folder : "", move };
  useEffect(() => {
    let live = true;
    const t = window.setTimeout(() => {
      transfer(projectId, { ...request, dry_run: true })
        .then((answer) => { if (live) { setPlan({ of: choice, answer }); setError(""); } })
        .catch((e) => { if (live) { setPlan(null); setError(said(e)); } });
    }, 80);
    return () => { live = false; window.clearTimeout(t); };
  }, [projectId, choice, again]);
  const answer = plan?.answer, current = !!plan && plan.of === choice;
  const lines = useMemo(() => (answer ? planLines(answer, move) : []), [answer]);
  const blocked = (current && answer?.blocked) || [];
  const count = answer ? answer.documents.filter((d) => d.action !== "reuse").length : 0;

  const newName = name.trim().replace(/\s+/g, " ");
  const ready = !!to && current && !busy && (to !== NEW || !!newName);
  const run = async () => {
    if (!ready) return;
    setBusy(true); setError("");
    let made: string | null = null;
    try {
      const into = to === NEW ? (made = await createEmptyProject(newName, isPublic)) : to!;
      const done = await transfer(projectId, { ...request, to: into, history: canMove ? history : undefined, force: blocked.length > 0 });
      const doc = opensAt(done);
      onClose();
      if (move) onMoved();
      toast(doneText(done, subject.name, move, to === NEW ? newName : target!.name), { ms: 9000, action: { label: "Open", run: () => go(`/p/${into}/edit${doc ? `?doc=${doc}` : ""}`) } });
    } catch (e) {
      // the project made for it goes with the copy that could not be made
      if (made) await dropProject(made).catch(() => {});
      setBusy(false); setError(said(e));
      box.current?.focus();   // the button that had the keyboard was greyed meanwhile: Escape still closes
      const code = (e as ApiError).code;
      if (code === "in_use" || code === "changed") setAgain((n) => n + 1);   // somebody changed something meanwhile: say how it is now
    }
  };

  // the list of projects: "New project" first, then the ones that match
  const ids = [NEW, ...list.map((p) => p.projectId)];
  const choose = (id: string) => { setTo(id); rows.current?.querySelector(`[data-project="${id}"]`)?.scrollIntoView({ block: "nearest" }); };
  const step = (ev: React.KeyboardEvent) => {
    const at = to ? ids.indexOf(to) : -1;
    const next = ev.key === "ArrowDown" ? Math.min(ids.length - 1, at < 0 ? (q && list.length ? 1 : 0) : at + 1) : ev.key === "ArrowUp" ? Math.max(0, at < 0 ? 0 : at - 1) : ev.key === "Home" ? 0 : ev.key === "End" ? ids.length - 1 : -1;
    if (next < 0 || (ev.target === search.current && (ev.key === "Home" || ev.key === "End"))) return;
    ev.preventDefault(); choose(ids[next]);
  };
  const row = (id: string, label: string, icon: string, note: string) => (
    <li key={id} role="option" aria-selected={to === id} data-project={id} className={cx(ROW, to === id ? "bg-sel" : "hover:bg-paper")} onClick={() => choose(id)} onDoubleClick={() => { if (to === id) void run(); }}>
      <span className="flex-none grid place-items-center text-ink-2"><Ic name={icon} size={14} /></span>
      <span className="flex-1 min-w-0 truncate">{label}</span>
      {note ? <span className="flex-none max-w-[45%] truncate text-xs text-ink-3">{note}</span> : null}
    </li>
  );

  return createPortal(
    <div className="kd-overlay" data-transfer onPointerDown={(ev) => { if (ev.target === ev.currentTarget && !busy) onClose(); }}
      onKeyDown={(ev) => {
        ev.stopPropagation();
        if (ev.key === "Escape" && !busy) { ev.preventDefault(); onClose(); }
        else if (ev.key === "Enter" && (ev.target as HTMLElement).tagName === "INPUT") { ev.preventDefault(); if (ev.target === search.current && !to && q && list.length) choose(list[0].projectId); else void run(); }
      }}>
      <div className="kd-dialog" ref={box} tabIndex={-1} role="dialog" aria-modal="true" aria-label="Copy or move to another project" style={{ width: "min(560px, calc(100vw - 32px))" }}>
        <div className="kd-title"><span className="min-w-0 truncate">{canMove ? "Copy or move" : "Copy"} {subject.name} to another project</span><span className="kd-x" role="button" aria-label="Close" onClick={() => { if (!busy) onClose(); }}><CloseMark /></span></div>
        <div className="kd-body flex flex-col gap-3 text-sm">
          {canMove ? (
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
              <div className="seg flex-none" role="group" aria-label="Copy or move">
                <button type="button" className={move ? undefined : "on"} aria-pressed={!move} data-transfer-mode="copy" disabled={busy} onClick={() => setMove(false)}>Copy</button>
                <button type="button" className={move ? "on" : undefined} aria-pressed={move} data-transfer-mode="move" disabled={busy} onClick={() => setMove(true)}>Move</button>
              </div>
              <span className="flex-1 min-w-52 text-ink-2">{move ? "It leaves this project and keeps its link, comments and history." : "This project keeps it, and the copy is on its own from then on."}</span>
            </div>
          ) : null}
          <div className="flex flex-col gap-1.5">
            <label className="hp-search" style={{ flex: "none", maxWidth: "none" }}><Ic name="search" size={14} />
              <input ref={search} type="search" placeholder="Search your projects" aria-label="Search your projects" value={q} disabled={busy} data-transfer-search onChange={(ev) => setQ(ev.target.value)} onKeyDown={step} />
            </label>
            <ul ref={rows} className={LIST} role="listbox" tabIndex={0} aria-label="Projects" data-transfer-projects style={{ height: 168 }} onKeyDown={step}>
              {row(NEW, "New project", "plus", "")}
              {projects === null ? <li className={cx(ROW, "text-ink-3")} role="status">Reading your projects…</li>
                : !list.length ? <li className={cx(ROW, "text-ink-3")}>{q.trim() ? "None of your projects has that in its name." : "You have no other project you can change."}</li>
                : list.map((p) => row(p.projectId, p.name, "file", [p.ownerLogin && p.ownerLogin !== me ? p.ownerLogin : "", p.updatedAt ? ago(p.updatedAt) : ""].filter(Boolean).join(" · ")))}
            </ul>
          </div>
          {to === NEW ? (
            <label className="flex items-center gap-2"><span className="flex-none w-14">Name</span>
              <input className="input flex-1 min-w-0" type="text" value={name} maxLength={80} disabled={busy} data-transfer-name onChange={(ev) => setName(ev.target.value)} />
              <span className="flex-none text-xs text-ink-3">{isPublic ? "Public, as this one" : "Private"}</span>
            </label>
          ) : target ? (
            <div className="flex items-center gap-2"><span className="flex-none w-14">Folder</span>
              <Select className="flex-1" label="Folder" value={folder} disabled={busy} onChange={setFolder} data={{ "transfer-folder": "" }} options={[{ value: "", label: "Project (no folder)" }, ...folders.map((f) => ({ value: f, label: f }))]} />
            </div>
          ) : null}
          {canMove && !move ? (
            <label className="flex items-center gap-2 self-start"><input type="checkbox" checked={history} disabled={busy} data-transfer-history onChange={(ev) => setHistory(ev.target.checked)} />Copy the history too</label>
          ) : null}
          <div className="flex flex-col gap-1.5">
            <span className="text-ink-2" data-transfer-count>{!answer ? "What goes" : `What goes: ${count} ${count === 1 ? "file" : "files"}`}</span>
            <ul className={LIST} data-transfer-plan aria-busy={!current} style={{ height: lines.length > 5 ? 140 : undefined, minHeight: 30, opacity: current || !answer ? 1 : 0.6 }}>
              {!answer ? <li className={cx(ROW, "text-ink-3")} role="status">{error ? "Nothing to show." : "Working out what it needs…"}</li>
                : lines.map((l) => (
                  <li key={l.key} className={ROW} title={l.title} data-transfer-line={l.name}>
                    <Glyph svg={l.icon} tint={l.tint} />
                    <span className="flex-1 min-w-0 truncate">{l.name}</span>
                    {l.note ? <span className="flex-none max-w-[60%] truncate text-xs text-ink-3">{l.note}</span> : null}
                  </li>
                ))}
            </ul>
          </div>
          {blocked.length ? (
            <div className="callout warn" role="alert" data-transfer-blocked>
              These documents stay and would lose what they use. Copy instead, or move it anyway.
              <ul>{blocked.slice(0, 5).map((b) => <li key={b}>{b}</li>)}{blocked.length > 5 ? <li>and {blocked.length - 5} more</li> : null}</ul>
            </div>
          ) : null}
          {current && answer?.warnings.length ? <div className="callout warn" data-transfer-warning>{answer.warnings.map((w) => <div key={w}>{w}</div>)}</div> : null}
          {error ? <p className="m-0 text-err" role="alert" data-transfer-error>{error}</p> : null}
        </div>
        <div className="kd-foot">
          <span className="spacer" />
          <button type="button" className="btn" disabled={busy} data-transfer-cancel onClick={onClose}>Cancel</button>
          <button type="button" className={cx("btn", blocked.length ? "danger" : "primary")} disabled={!ready} data-transfer-ok onClick={() => void run()}>
            {busy ? (move ? "Moving…" : "Copying…") : blocked.length ? "Move anyway" : move ? "Move" : "Copy"}
          </button>
        </div>
      </div>
    </div>, document.body);
}
