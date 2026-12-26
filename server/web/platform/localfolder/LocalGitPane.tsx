// LocalGitPane.tsx: version control for a project kept in a folder on this computer (folders.ts), at the top of
// the editor's Version Control pane (the History pane): the folder's branch, the files that differ from its last
// commit, a summary and Commit, the recent commits and the branches, as the desktop's GIT_COMMIT_PANE has them.
// The project is written into the folder first, so what is committed is the design as it is now.  The folder
// needs no remote: without one, Push and Get Changes stay off and say why.
import { useCallback, useEffect, useRef, useState } from "react";
import { useApp } from "../../shared/store";
import { Select } from "../../shared/components/Select";
import { ago, cx } from "../../shared/util";
import { toast } from "../home/ui";
import { folderAccess, folderOf, type LocalFolder } from "./folders";
import type { Change, Status } from "./git";
import { localGit } from "./load";

const SECTION = "flex-none flex flex-col border-b border-line bg-paper text-sm max-h-[60%] min-h-0";
const ROW = "flex items-center gap-1.5 px-2 py-0.5 min-w-0";
const NOTE = "px-2 py-1 text-xs text-ink-2";
const BTN = "btn sm";
const AUTHOR_KEY = "kc.localgit.author";

const LETTER: Record<Change["state"], string> = { added: "A", modified: "M", deleted: "D", untracked: "U" };
const TINT: Record<Change["state"], string> = { added: "text-ok", modified: "text-warn", deleted: "text-err", untracked: "text-ok" };

function savedAuthor(fallback: { name: string; email: string }): { name: string; email: string } {
  try { const a = JSON.parse(localStorage.getItem(AUTHOR_KEY) || "null"); if (a && a.name && a.email) return a; } catch { /* none saved */ }
  return fallback;
}

export function LocalGitSection() {
  const projectId = useApp((s) => (s.project ? s.project.projectId : null));
  const me = useApp((s) => s.me);
  const editor = useApp((s) => s.role === "editor");
  const [folder, setFolder] = useState<LocalFolder | null>(null);
  const [allowed, setAllowed] = useState(false);
  const [st, setSt] = useState<Status | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [unticked, setUnticked] = useState<Set<string>>(new Set());
  const [summary, setSummary] = useState("");
  const [newBranch, setNewBranch] = useState<string | null>(null);
  const [editAuthor, setEditAuthor] = useState(false);
  const fallback = { name: (me && (me.name || me.login)) || "", email: me ? `${me.login}@users.noreply.github.com` : "" };
  const [author, setAuthor] = useState(() => savedAuthor(fallback));
  const running = useRef(false);

  useEffect(() => { setFolder(null); setSt(null); if (projectId) folderOf(projectId).then(setFolder, () => setFolder(null)); }, [projectId]);
  useEffect(() => { if (folder) folderAccess(folder.handle, false).then(setAllowed, () => setAllowed(false)); }, [folder]);
  useEffect(() => { if (!author.name && fallback.name) setAuthor(savedAuthor(fallback)); }, [me]);   // eslint-disable-line react-hooks/exhaustive-deps

  /** Run one step with the pane marked busy; the folder's state is read again after it. */
  const step = useCallback(async (label: string, fn: () => Promise<void>, sync = true) => {
    if (!projectId || running.current) return;
    running.current = true; setBusy(label); setError(null);
    try {
      await fn();
      const g = await localGit();
      // what the folder holds is the project as it is now, so the list shows what a commit would record
      if (sync && editor) {
        const r = await g.saveToFolder(projectId);
        if (r.both.length) setError(`${r.both.length === 1 ? r.both[0] : r.both.length + " files"} changed both in the folder and online. Neither copy was replaced: use Take Folder's Changes to keep the folder's.`);
      }
      setSt(await g.status(projectId));
    } catch (e) { setError((e as Error).message || String(e)); }
    finally { running.current = false; setBusy(null); }
  }, [projectId, editor]);

  const refresh = useCallback(() => step("Reading the folder…", async () => {}), [step]);
  useEffect(() => { if (folder && allowed) refresh(); }, [folder, allowed, refresh]);
  useEffect(() => {
    if (!folder || !allowed) return;
    const on = (): void => { if (document.visibilityState === "visible") refresh(); };
    window.addEventListener("focus", on);
    return () => window.removeEventListener("focus", on);
  }, [folder, allowed, refresh]);

  if (!projectId || !folder) return null;

  const head = (
    <div className={cx(ROW, "py-1 bg-bench border-b border-line")}>
      <span className="font-semibold truncate" title={`Kept in the folder “${folder.name}” on this computer`}>Folder: {folder.name}</span>
      {st && st.repo ? <span className="text-ink-2 truncate">· {st.branch || "no branch"}</span> : null}
      <span className="ml-auto" />
      {allowed ? <button type="button" className={BTN} disabled={!!busy} title="Read the folder again" onClick={refresh}>Refresh</button> : null}
    </div>
  );

  if (!allowed) {
    return (
      <div className={SECTION} id="local-git">
        {head}
        <p className={NOTE}>This browser needs your permission again to read and write “{folder.name}”.</p>
        <div className={ROW}><button type="button" className={cx(BTN, "primary")} onClick={async () => setAllowed(await folderAccess(folder.handle, true))}>Allow Access</button></div>
      </div>
    );
  }

  if (!st) return <div className={SECTION} id="local-git">{head}<p className={NOTE}>{error || busy || "Reading the folder…"}</p></div>;

  if (!st.repo) {
    return (
      <div className={SECTION} id="local-git">
        {head}
        <p className={NOTE}>The folder is not under version control yet. Start it to commit changes in the folder with git. A remote is optional.</p>
        {error ? <p className={cx(NOTE, "text-err")} role="alert">{error}</p> : null}
        <div className={ROW}>
          <button type="button" className={cx(BTN, "primary")} disabled={!!busy || !editor} title={editor ? "Create a git repository in the folder" : "Only editors can start version control"}
            onClick={() => step("Starting version control…", async () => { await (await localGit()).initRepo(projectId); toast(`“${folder.name}” is under version control.`); })}>Start Version Control</button>
        </div>
      </div>
    );
  }

  const ticked = st.changes.filter((c) => !unticked.has(c.path));
  const validName = (n: string): boolean => /^[A-Za-z0-9._/-]+$/.test(n) && !/(^[./-]|\/\/|\.\.|[./]$|\.lock$|@\{)/.test(n);
  const blocked = !editor ? "Only editors can commit." : !ticked.length ? (st.changes.length ? "Tick a file to commit it." : "") : !summary.trim() ? "Write a summary to commit." : !author.name.trim() || !author.email.includes("@") ? "Set your name and email for commits." : "";
  const commit = () => step("Committing…", async () => {
    const g = await localGit();
    await g.saveToFolder(projectId);
    const oid = await g.commit(projectId, ticked.map((c) => c.path), summary.trim(), author);
    setSummary(""); setUnticked(new Set());
    toast(`Committed ${oid.slice(0, 7)} on ${st.branch || "the new branch"}.`);
  }, false);
  const noRemote = !st.remotes.length;
  const remoteNote = noRemote
    ? "Commits stay in the folder on this computer. To push or get changes, add a remote with git or the desktop app."
    : "The folder has a remote. Push and get changes with git or the desktop app: the browser cannot reach it.";

  return (
    <div className={SECTION} id="local-git">
      {head}
      <div className="overflow-auto min-h-0 flex-auto">
        <div className={cx(ROW, "py-1")}>
          <span className="text-ink-2 flex-none">Branch</span>
          {st.branches.length ? (
            <Select className="min-w-0 flex-auto" label="Branch" value={st.branch || ""} disabled={!!busy || !editor}
              options={st.branches.map((b) => ({ value: b, label: b }))}
              onChange={(b) => { if (b !== st.branch) step(`Switching to ${b}…`, async () => {
                const r = await (await localGit()).switchBranch(projectId, b);
                toast(`On ${b}. ${r.sent.length + r.removed.length} file${r.sent.length + r.removed.length === 1 ? "" : "s"} of the project changed.`);
                if (r.sent.length || r.removed.length) setTimeout(() => location.reload(), 600);
              }, false); }} />
          ) : <span className="text-ink-3 flex-auto">{st.branch || "main"} (no commits yet)</span>}
          <button type="button" className={BTN} disabled={!!busy || !editor || st.unborn} title={st.unborn ? "Make the first commit before branching" : "Start a new branch here"} onClick={() => setNewBranch("")}>New...</button>
        </div>
        {newBranch !== null ? (
          <form className={ROW} onSubmit={(ev) => { ev.preventDefault(); const n = newBranch.trim(); if (!validName(n)) return;
            step(`Creating ${n}…`, async () => { await (await localGit()).createBranch(projectId, n); setNewBranch(null); toast(`On the new branch ${n}.`); }, false); }}>
            <input className="input min-w-0 flex-auto" autoFocus placeholder="Branch name" value={newBranch} onChange={(ev) => setNewBranch(ev.target.value)}
              onKeyDown={(ev) => { if (ev.key === "Escape") setNewBranch(null); }} aria-label="New branch name" />
            <button type="submit" className={cx(BTN, "primary")} disabled={!validName(newBranch.trim())}>Create</button>
            <button type="button" className={BTN} onClick={() => setNewBranch(null)}>Cancel</button>
          </form>
        ) : null}

        <div className={cx(ROW, "pt-1 text-xs text-ink-2")}>Changes to Commit ({ticked.length} of {st.changes.length})</div>
        {st.changes.length ? (
          <ul className="list-none m-0 p-0" aria-label="Changed files">
            {st.changes.map((c) => (
              <li key={c.path}>
                <label className={cx(ROW, "hover:bg-sel-soft cursor-default")} title={`${c.path}: ${c.state}`}>
                  <input type="checkbox" className="m-0 accent-blue" checked={!unticked.has(c.path)} disabled={!!busy}
                    onChange={(ev) => { const n = new Set(unticked); if (ev.target.checked) n.delete(c.path); else n.add(c.path); setUnticked(n); }} />
                  <span className={cx("font-mono text-xs w-3 flex-none", TINT[c.state])}>{LETTER[c.state]}</span>
                  <span className="truncate">{c.path}</span>
                </label>
              </li>
            ))}
          </ul>
        ) : <p className={NOTE}>No changes since the last commit.</p>}

        <div className="px-2 pt-1.5 flex flex-col gap-1">
          <input className="input" placeholder="Summarize your changes..." value={summary} maxLength={200} disabled={!editor} aria-label="Commit summary"
            onChange={(ev) => setSummary(ev.target.value)} onKeyDown={(ev) => { if (ev.key === "Enter" && !blocked && !busy) commit(); }} />
          {editAuthor ? (
            <div className="flex gap-1">
              <input className="input min-w-0 flex-auto" value={author.name} placeholder="Name" aria-label="Commit author name" onChange={(ev) => setAuthor({ ...author, name: ev.target.value })} />
              <input className="input min-w-0 flex-auto" value={author.email} placeholder="Email" aria-label="Commit author email" onChange={(ev) => setAuthor({ ...author, email: ev.target.value })} />
              <button type="button" className={BTN} onClick={() => { localStorage.setItem(AUTHOR_KEY, JSON.stringify(author)); setEditAuthor(false); }}>Done</button>
            </div>
          ) : (
            <button type="button" className="text-left text-xs text-ink-3 bg-transparent border-0 p-0 cursor-pointer hover:text-ink-2 truncate" title="Change the name and email commits are made with"
              onClick={() => setEditAuthor(true)}>As {author.name || "?"} &lt;{author.email || "?"}&gt;</button>
          )}
        </div>
        {error ? <p className={cx(NOTE, "text-err")} role="alert">{error}</p> : null}
        {blocked && !error ? <p className={NOTE}>{blocked}</p> : null}
        <p className={NOTE}>{remoteNote}</p>
        <div className={cx(ROW, "py-1")}>
          <button type="button" className={cx(BTN, "primary flex-auto")} disabled={!!busy || !!blocked} onClick={commit}>{busy === "Committing…" ? "Committing…" : "Commit"}</button>
          <button type="button" className={BTN} disabled title={remoteNote}>Push</button>
          <button type="button" className={BTN} disabled title={remoteNote}>Get Changes</button>
        </div>
        <div className={cx(ROW, "pb-1")}>
          <button type="button" className={BTN} disabled={!!busy || !editor} title="Write the project as it is now into the folder" onClick={() => step("Saving to the folder…", async () => {}, true)}>Save to Folder</button>
          <button type="button" className={BTN} disabled={!!busy || !editor} title="Send files changed in the folder (outside Junction) to the project"
            onClick={() => step("Taking the folder's changes…", async () => { const r = await (await localGit()).takeFromFolder(projectId); toast(r.sent.length ? `Took ${r.sent.length} file${r.sent.length === 1 ? "" : "s"} from the folder.` : "Nothing in the folder differs from the project."); if (r.sent.length) setTimeout(() => location.reload(), 600); }, false)}>Take Folder's Changes</button>
        </div>
        {busy ? <p className={NOTE} role="status">{busy}</p> : null}

        {st.log.length ? (
          <>
            <div className={cx(ROW, "pt-1 text-xs text-ink-2 border-t border-line-soft")}>Commits</div>
            <ul className="list-none m-0 p-0 pb-1" aria-label="Commits">
              {st.log.slice(0, 20).map((c) => (
                <li key={c.oid} className={cx(ROW, "items-start")} title={`${c.oid}\n${c.message}`}>
                  <span className="font-mono text-xs text-ink-3 flex-none">{c.oid.slice(0, 7)}</span>
                  <span className="min-w-0 flex-auto"><span className="block truncate">{c.message.split("\n")[0]}</span>
                    <span className="block text-xs text-ink-3 truncate">{c.author} · {ago(new Date(c.when).toISOString())}</span></span>
                </li>
              ))}
            </ul>
          </>
        ) : null}
      </div>
    </div>
  );
}
