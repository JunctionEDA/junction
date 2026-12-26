// LocalFolders.tsx: Home's Open Local Folder button and the list of folders on this computer that projects are
// kept in step with (folders.ts).  Opening a folder the first time puts its KiCad project online as a private
// project, so the editor can open it; after that the folder opens its project, taking in what changed in it.
import { useCallback, useEffect, useState } from "react";
import * as API from "../home/api";
import { Ic, Modal, toast, toastError } from "../home/ui";
import { folderAccess, foldersSupported, forgetFolder, listFolders, pickFolder, sameFolder, saveFolder, type LocalFolder } from "./folders";
import { localGit } from "./load";

const editUrl = (projectId: string): string => `/p/${projectId}/edit`;

function Unsupported({ onClose }: { onClose: () => void }) {
  return (
    <Modal title="Open Local Folder" onClose={onClose} width={440} footer={<button type="button" className="btn primary" onClick={onClose}>OK</button>}>
      <p>Working from a folder on your computer needs a browser that can read and write folders: Chrome or Edge on a computer.</p>
      <p>This browser can still upload a project, or you can use the desktop app, which works from folders directly.</p>
    </Modal>
  );
}

/** A remembered folder: ask for access again (a click), take in what changed in it, open its project. */
async function reopen(f: LocalFolder): Promise<void> {
  if (!(await folderAccess(f.handle, true))) { toast(`Junction needs access to “${f.name}” to open it.`, { kind: "err" }); return; }
  const g = await localGit();
  const r = await g.takeFromFolder(f.projectId);
  if (r.both.length) toast(`${r.both.length === 1 ? r.both[0] : r.both.length + " files"} changed both in the folder and online, so neither copy was replaced.`, { kind: "err", ms: 8000 });
  location.href = editUrl(f.projectId);
}

/** Pick a folder; one seen before opens its project, a new one becomes a project. */
async function openFolder(onBusy: (text: string | null) => void): Promise<void> {
  const handle = await pickFolder();
  if (!handle) return;
  const known = await sameFolder(handle);
  if (known) { onBusy(`Opening “${known.name}”…`); await reopen(known); return; }
  onBusy(`Reading “${handle.name}”…`);
  const g = await localGit();
  const files = await g.folderFiles(handle);
  const pro = [...files.keys()].filter((p) => p.endsWith(".kicad_pro")).sort((a, b) => a.split("/").length - b.split("/").length || a.localeCompare(b));
  if (!pro.length) throw new API.ApiError(0, `“${handle.name}” has no KiCad project (.kicad_pro) in it. Pick the folder that holds the project file.`);
  const name = (pro[0].split("/").pop() || handle.name).replace(/\.kicad_pro$/, "");
  onBusy(`Uploading ${files.size} file${files.size === 1 ? "" : "s"} of “${name}”…`);
  const up = await API.uploadProject(name, [...files].map(([path, file]) => ({ path, file })), () => {}, true).promise;
  await saveFolder({ projectId: up.projectId, name: handle.name, handle, addedAt: Date.now(), base: {} });
  await g.recordAgreement(up.projectId);
  location.href = editUrl(up.projectId);
}

export function OpenLocalFolderButton() {
  const [unsupported, setUnsupported] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const click = async () => {
    if (!foldersSupported()) { setUnsupported(true); return; }
    try { await openFolder(setBusy); } catch (e) { toastError(e); } finally { setBusy(null); }
  };
  return (
    <>
      <button type="button" className="btn" onClick={click} disabled={!!busy} title="Work on a KiCad project in a folder on this computer, with git version control in the folder">
        <Ic name="folder" />{busy ? "Opening…" : "Open Local Folder"}</button>
      {unsupported ? <Unsupported onClose={() => setUnsupported(false)} /> : null}
    </>
  );
}

/** The folders on this computer with a project, newest first; nothing when there are none. */
export function LocalFoldersList({ known }: { known: Set<string> | null }) {
  const [list, setList] = useState<LocalFolder[] | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const load = useCallback(() => { listFolders().then(setList, () => setList([])); }, []);
  useEffect(load, [load]);
  if (!list || !list.length) return null;
  return (
    <section className="hp-local" aria-label="Local folders">
      <h2>Local folders</h2>
      <ul>
        {list.map((f) => {
          const gone = known !== null && !known.has(f.projectId);
          return (
            <li key={f.projectId}>
              <Ic name="folder" />
              <span className="hp-local-name" title={f.name}>{f.name}</span>
              <span className="hp-local-note">{gone ? "Its online project is gone" : "On this computer"}</span>
              <span className="hp-local-acts">
                {!gone ? <button type="button" className="btn sm" disabled={busy === f.projectId}
                  onClick={async () => { setBusy(f.projectId); try { await reopen(f); } catch (e) { toastError(e); } setBusy(null); }}>{busy === f.projectId ? "Opening…" : "Open"}</button> : null}
                <button type="button" className="hp-iconbtn" title="Forget this folder (nothing in it is touched)" aria-label={`Forget ${f.name}`}
                  onClick={async () => { await forgetFolder(f.projectId); load(); toast(`Forgot “${f.name}”. The folder itself is untouched.`); }}><Ic name="close" /></button>
              </span>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
