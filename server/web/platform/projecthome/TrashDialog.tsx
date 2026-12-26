// TrashDialog.tsx — the project's trash, from the Home tab's toolbar: what was deleted (server/src/doc_trash.rs
// keeps a deleted document with its history until someone deletes it for good), who deleted it and when, with
// Restore and Delete forever for each removal.  A KiCad-style dialog (theme.css .kd-*): it does not dim the window.
import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { CloseMark } from "../../shared/components/Icon";
import { askConfirm } from "../../shared/components/msgbox";
import { ago, toast } from "../home/ui";
import { fetchTrash, purgeTrash, restoreTrash, trashLabel, type TrashBatch } from "../doctabs/api";

const said = (e: unknown): string => (e as Error).message || "That did not work.";

export function TrashDialog({ projectId, onChanged, onClose }: { projectId: string; onChanged: () => void; onClose: () => void }) {
  const [batches, setBatches] = useState<TrashBatch[] | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState("");
  const box = useRef<HTMLDivElement>(null);
  const load = (): Promise<void> => fetchTrash(projectId).then((b) => { setBatches(b); setError(""); }).catch((e) => { setBatches([]); setError(said(e)); });
  useEffect(() => { void load(); if (box.current) box.current.focus(); }, [projectId]);

  const act = async (id: string, what: () => Promise<void>, done: string, changed: boolean) => {
    setBusy(id);
    try { await what(); toast(done); if (changed) onChanged(); } catch (e) { toast(said(e), { kind: "err" }); }
    await load();
    setBusy("");
  };
  const restore = (b: TrashBatch) => act(b.batch, () => restoreTrash(projectId, b.batch), `Restored ${trashLabel(b)}`, true);
  const purge = async (b: TrashBatch) => {
    if (!(await askConfirm(`Delete ${trashLabel(b)} forever?`, "It is deleted with its history, for everyone in this project. This cannot be undone.", { ok: "Delete forever", danger: true }))) return;
    await act(b.batch, () => purgeTrash(projectId, b.batch), `Deleted ${trashLabel(b)} forever`, false);
  };
  const empty = async () => {
    if (!(await askConfirm("Empty the trash?", "Everything in this project's trash is deleted with its history, for everyone in this project. This cannot be undone.", { ok: "Empty trash", danger: true }))) return;
    await act("all", () => purgeTrash(projectId), "The trash is empty", false);
  };

  return createPortal(
    <div className="kd-overlay" data-project-trash onPointerDown={(ev) => { if (ev.target === ev.currentTarget) onClose(); }}
      onKeyDown={(ev) => { if (ev.key === "Escape") { ev.stopPropagation(); onClose(); } }}>
      <div className="kd-dialog" ref={box} role="dialog" aria-modal="true" aria-label="Trash" tabIndex={-1} style={{ width: 560 }}>
        <div className="kd-title">Trash<span className="kd-x" role="button" aria-label="Close" onClick={onClose}><CloseMark /></span></div>
        <div className="kd-body flex flex-col gap-2 text-sm">
          <p className="m-0 text-ink-2">Deleted documents stay here, with their history, until someone deletes them forever.</p>
          {batches === null ? <p className="m-0 text-ink-3" role="status">Reading the trash…</p>
            : error ? <p className="m-0 text-err" role="alert">The trash could not be read: {error}</p>
            : !batches.length ? <p className="m-0 text-ink-3" data-trash-empty>The trash is empty.</p>
            : (
              <ul className="m-0 p-0 list-none border border-line bg-panel" data-trash-list>
                {batches.map((b) => (
                  <li key={b.batch} className="flex items-center gap-2 px-2 py-1.5 border-b border-line last:border-b-0" data-trash-batch={b.batch}>
                    <span className="flex-1 min-w-0">
                      <span className="block truncate" title={b.documents.map((d) => d.path).join("\n")}>{trashLabel(b)}</span>
                      <span className="block text-xs text-ink-3" title={new Date(b.removed_at).toLocaleString()}>Deleted {ago(b.removed_at)}{b.by ? ` by ${b.by}` : ""}</span>
                    </span>
                    <button type="button" className="btn" disabled={!!busy} data-trash-restore onClick={() => void restore(b)}>Restore</button>
                    <button type="button" className="btn danger" disabled={!!busy} data-trash-purge onClick={() => void purge(b)}>Delete forever</button>
                  </li>
                ))}
              </ul>
            )}
        </div>
        <div className="kd-foot">
          {batches && batches.length > 1 ? <button type="button" className="btn danger" disabled={!!busy} data-trash-empty-all onClick={() => void empty()}>Empty trash</button> : null}
          <span className="spacer" />
          <button type="button" className="btn" data-trash-close onClick={onClose}>Close</button>
        </div>
      </div>
    </div>, document.body);
}
