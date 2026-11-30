// editor/fab-share.ts — Fabrication Outputs > Share with Manufacturer... (Altium's "share with a manufacturer"): the
// package the dialog made is stored on the server behind a link the fab opens without an account (server/src/
// fab_share.rs), with the board's summary and a note.  The dialog lists the project's links with their expiry and
// download count, and revokes one.
import { state } from "./appstore";
import { toast } from "./util";
import { h, openDialog, selectField, textField } from "./pcbdialogs/ui";

export interface ShareSummary { size: string; copperLayers: number; holes: number; slots: number; parts: number; bomLines: number; preset: string; thickness?: string; finish?: string }
interface Share { token: string; url: string; name: string; note: string; createdAt: string; expiresAt: string; revoked: boolean; downloads: number; bytes: number }

const CSS = `
.fsh{display:flex;flex-direction:column;gap:8px}
.fsh .row{display:flex;gap:8px;align-items:center}
.fsh textarea{width:100%;min-height:64px;font:inherit;background:var(--paper);color:var(--ink);border:1px solid var(--line);border-radius:var(--r-2);padding:6px}
.fsh .link{display:flex;gap:6px;align-items:center}.fsh .link input{flex:1;font-family:var(--mono)}
.fsh table{width:100%;border-collapse:collapse;font-size:var(--fs-sm)}.fsh th,.fsh td{padding:3px 6px;border-bottom:1px solid var(--line);text-align:left;white-space:nowrap}
.fsh td.gone{color:var(--ink-3);text-decoration:line-through}.fsh .note{color:var(--ink-3);font-size:var(--fs-2xs)}
`;
const projectId = (): string | null => { const p = (state as unknown as { project?: { projectId: string } | null }).project; return p ? p.projectId : null; };
const day = (iso: string): string => iso.slice(0, 10);

async function listShares(pid: string): Promise<Share[]> {
  try { const r = await fetch(`/api/projects/${pid}/fab-shares`, { credentials: "same-origin" }); if (!r.ok) return []; return ((await r.json()).shares || []) as Share[]; } catch { return []; }
}

/** Open the share dialog for a package: `zip` makes its bytes when the person presses Create Link. */
export function openFabShare(zip: () => Promise<{ name: string; data: Uint8Array }>, summary: ShareSummary): void {
  const pid = projectId(); if (!pid) { toast("Sharing needs a project stored on the server"); return; }
  const days = selectField<number>(30, [[7, "7 days"], [30, "30 days"], [90, "90 days"], [180, "180 days"]], { key: "fab-share-days" });
  const noteEl = h("textarea", { placeholder: "A note for the manufacturer: quantity, colour, finish, anything the files do not say", "data-k": "fab-share-note" }) as HTMLTextAreaElement;
  const linkBox = h("div", { class: "link", "data-k": "fab-share-link", style: "display:none" });
  const listEl = h("div", { "data-k": "fab-share-list" });
  const status = h("p", { class: "note", role: "status" });
  const create = h("button", { type: "button", class: "btn primary", "data-k": "fab-share-create" }, "Create Link") as HTMLButtonElement;

  const showLink = (url: string): void => {
    const f = textField(url, { ro: true, key: "fab-share-url" }); const copy = h("button", { type: "button", class: "btn sm" }, "Copy");
    copy.addEventListener("click", () => { void navigator.clipboard.writeText(url).then(() => toast("Link copied"), () => { (f.input as HTMLInputElement).select(); }); });
    linkBox.replaceChildren(f.el, copy); linkBox.style.display = "";
  };
  async function drawList(): Promise<void> {
    const rows = await listShares(pid!);
    if (!rows.length) { listEl.replaceChildren(h("p", { class: "note" }, "No links yet.")); return; }
    listEl.replaceChildren(h("table", null, h("thead", null, h("tr", null, h("th", null, "Created"), h("th", null, "Package"), h("th", null, "Expires"), h("th", null, "Downloads"), h("th", null, ""))),
      h("tbody", null, ...rows.map((s) => {
        const gone = s.revoked || Date.parse(s.expiresAt) < Date.now();
        const act = h("td", null);
        if (!gone) {
          const cp = h("button", { type: "button", class: "btn sm" }, "Copy"); cp.addEventListener("click", () => { void navigator.clipboard.writeText(s.url).then(() => toast("Link copied")); });
          const rv = h("button", { type: "button", class: "btn sm", "data-revoke": s.token }, "Revoke");
          rv.addEventListener("click", () => { void fetch(`/api/fab-shares/${s.token}`, { method: "DELETE", credentials: "same-origin" }).then((r) => { toast(r.ok ? "Link revoked" : "Could not revoke the link"); void drawList(); }); });
          act.append(cp, " ", rv);
        } else act.append(s.revoked ? "revoked" : "expired");
        return h("tr", null, h("td", { class: gone ? "gone" : "" }, day(s.createdAt)), h("td", { class: gone ? "gone" : "" }, s.name), h("td", null, day(s.expiresAt)), h("td", null, String(s.downloads)), act);
      }))));
  }
  create.addEventListener("click", () => {
    create.disabled = true; status.textContent = "Uploading the package…";
    void (async () => {
      try {
        const z = await zip();
        const q = new URLSearchParams({ name: z.name, days: String(days.get()), note: noteEl.value.trim(), summary: JSON.stringify(summary) });
        const r = await fetch(`/api/projects/${pid}/fab-shares?${q}`, { method: "POST", credentials: "same-origin", headers: { "content-type": "application/zip" }, body: new Blob([z.data as BlobPart], { type: "application/zip" }) });
        if (!r.ok) { let m = ""; try { m = (await r.json()).message || ""; } catch { /* no body */ } throw new Error(m || (r.status === 401 ? "Sign in to share files." : `The server refused the package (${r.status}).`)); }
        const s = (await r.json()) as Share; showLink(s.url); status.textContent = `Anyone with this link can download ${s.name} until ${day(s.expiresAt)}.`; void drawList();
      } catch (e) { status.textContent = e instanceof Error ? e.message : String(e); }
      finally { create.disabled = false; }
    })();
  });

  openDialog({ title: "Share with Manufacturer", width: 640, noOk: true, cancelLabel: "Close",
    build(body) {
      body.append(h("style", null, CSS), h("div", { class: "fsh" },
        h("p", { class: "pd-note" }, `A link to this fabrication package (${summary.size}, ${summary.copperLayers} copper layers${summary.parts ? `, ${summary.parts} parts` : ""}) that the manufacturer opens without an account.`),
        h("div", { class: "row" }, h("span", null, "Link valid for"), days.el), noteEl, h("div", { class: "row" }, create), linkBox, status,
        h("div", { class: "pd-box" }, h("div", { class: "hd" }, "Links for this project"), listEl)));
      void drawList();
    },
  });
}
