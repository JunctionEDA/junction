// editor/git-remote.ts — ours (forum request "git over SSH / any host"): File > Git Sync (SSH / Any Host)...  Links
// the project to a repository on GitLab, Gitea, Forgejo, Bitbucket or a server of the person's own, over SSH (a
// deploy key the server makes for the project) or HTTPS (a user name and token), then shows what changed on each
// side and pulls and pushes it.  The server does the git work (src/git_remote.rs); GitHub keeps its own sync page.
import { state } from "./appstore";
import { E } from "./state";
import { toast } from "./util";
import { form, h, messageBox, openDialog, selectField, textField } from "./pcbdialogs/ui";
import { defaultAuth, gitCounts, gitFileLine, urlKind, type GitAuth, type GitFile } from "./git-remote-logic";

interface LinkInfo { linked: boolean; url?: string; branch?: string; subdir?: string; auth?: GitAuth; publicKey?: string | null; httpsUser?: string | null; hasToken?: boolean; syncedAt?: string | null; head?: string | null; files?: GitFile[] }

async function call<T>(path: string, method = "GET", body?: unknown): Promise<T> {
  const r = await fetch(path, { method, credentials: "same-origin", headers: body === undefined ? undefined : { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text(); let j: unknown = null; try { j = text ? JSON.parse(text) : null; } catch { j = null; }
  const msg = j && typeof j === "object" ? (j as { message?: string }).message : undefined;
  if (!r.ok) throw new Error(msg || (r.status === 403 ? "Only an editor of the project can do that." : `The server answered ${r.status}.`));
  return j as T;
}

export async function gitRemoteSync(): Promise<void> {
  const pid = state.project?.projectId;
  if (!pid) { messageBox("Git Sync", "Git sync works on an online project: open one first."); return; }
  if (!state.me) { messageBox("Git Sync", "Sign in to sync with a git repository."); return; }
  const base = `/api/projects/${pid}/git-remote`;
  let info: LinkInfo;
  try { info = await call<LinkInfo>(base); } catch (e) { messageBox("Git Sync", (e as Error).message); return; }
  if (!info.linked) linkDialog(pid, base, info); else syncDialog(pid, base, info);
}

function linkDialog(pid: string, base: string, old: LinkInfo): void {
  if (E.viewOnly) { messageBox("Git Sync", "Only an editor of the project can link it to a repository."); return; }
  const url = textField(old.url || "", { key: "gr-url", placeholder: "git@gitlab.com:team/board.git or https://codeberg.org/me/board.git" });
  const branch = textField(old.branch || "main", { key: "gr-branch" });
  const subdir = textField(old.subdir || "", { key: "gr-subdir", placeholder: "(the repository's root)" });
  const auth = selectField<GitAuth>(old.auth || "ssh", [["ssh", "SSH deploy key (made for this project)"], ["https", "HTTPS user name and access token"], ["none", "None: a public repository, pull only"]], { key: "gr-auth" });
  const user = textField(old.httpsUser || "", { key: "gr-user", placeholder: "oauth2" });
  const token = h("input", { type: "password", "data-k": "gr-token", placeholder: old.hasToken ? "(unchanged)" : "" }) as HTMLInputElement;
  const note = h("p", { style: "min-height:1.4em;opacity:.8" }, "");
  url.input.addEventListener("change", () => { const k = urlKind(url.get()); if (k) auth.set(defaultAuth(url.get())); note.textContent = k ? "" : "Give the clone URL: ssh://..., git@host:path or https://..."; });
  openDialog({ title: old.linked ? "Change Git Repository" : "Link a Git Repository", width: 600, okLabel: old.linked ? "Save" : "Link",
    build(el) {
      el.append(h("div", null,
        h("p", null, "Sync this project with a repository on any git host (GitLab, Gitea, Forgejo, Bitbucket, your own server). GitHub repositories also have File > GitHub Sync."),
        form([["Clone URL:", url.el], ["Branch:", branch.el], ["Folder in the repository:", subdir.el], ["Sign in with:", auth.el], ["HTTPS user name:", user.el], ["HTTPS access token:", token]]),
        note,
        h("p", { style: "opacity:.75;font-size:12px" }, "With SSH the server makes a deploy key for this project and shows its public half: add it to the repository (with write access to push). The host's key is pinned the first time it connects. Tokens and keys are stored encrypted.")));
    },
    ok: () => {
      void (async () => {
        try {
          const j = await call<LinkInfo>(base, "PUT", { url: url.get(), branch: branch.get(), subdir: subdir.get(), auth: auth.get(), username: user.get() || undefined, token: token.value || undefined });
          toast("Linked. Checking the repository...", 3000);
          syncDialog(pid, base, j);
        } catch (e) { messageBox("Git Sync", (e as Error).message); }
      })();
      return true;
    } });
}

function syncDialog(pid: string, base: string, info: LinkInfo): void {
  const where = h("div", { style: "white-space:pre-wrap" }, `${info.url}\nBranch ${info.branch}${info.subdir ? `, folder ${info.subdir}` : ""}`);
  const key = info.auth === "ssh" && info.publicKey ? h("div", { style: "margin-top:8px" },
    h("div", null, "Deploy key (add it to the repository, with write access to push):"),
    h("textarea", { rows: 2, readOnly: true, style: "width:100%;font-family:monospace;font-size:11px" }, info.publicKey),
    h("button", { class: "kd-btn", onclick: () => { void navigator.clipboard?.writeText(info.publicKey || "").then(() => toast("Copied")); } }, "Copy Key")) : h("span");
  const summary = h("p", { style: "font-weight:600;margin-top:10px" }, "Checking...");
  const list = h("div", { style: "max-height:220px;overflow:auto;border:1px solid var(--kd-border, #8884);padding:4px 6px;white-space:pre-wrap;font-size:12px" });
  const message = textField("", { key: "gr-msg", placeholder: `Update ${state.project?.name || "the project"} from Junction` });
  let files: GitFile[] = [];
  const check = async (): Promise<void> => {
    summary.textContent = "Checking..."; list.replaceChildren();
    try {
      const j = await call<LinkInfo>(`${base}/status`, "POST", {});
      files = j.files || [];
      summary.textContent = gitCounts(files);
      list.replaceChildren(...(files.length ? files.map((f) => h("div", null, gitFileLine(f))) : [h("div", { style: "opacity:.7" }, "Nothing to pull or push.")]));
    } catch (e) { summary.textContent = (e as Error).message; }
  };
  const pull = async (): Promise<void> => {
    if (E.viewOnly) return;
    summary.textContent = "Pulling...";
    try {
      const j = await call<{ updated: { path: string; action: string }[]; skipped: { path: string; reason: string }[] }>(`${base}/pull`, "POST", {});
      toast(`${j.updated.length} file${j.updated.length === 1 ? "" : "s"} pulled${j.skipped.length ? `, ${j.skipped.length} left: ${j.skipped.map((s) => `${s.path} (${s.reason})`).join("; ")}` : ""}.`, 8000);
    } catch (e) { messageBox("Git Pull", (e as Error).message); }
    await check();
  };
  const push = async (): Promise<void> => {
    if (E.viewOnly) return;
    summary.textContent = "Pushing...";
    try {
      const j = await call<{ pushed: unknown[]; commit?: string; note?: string }>(`${base}/push`, "POST", { message: message.get() || undefined });
      toast(j.pushed.length ? `${j.pushed.length} file${j.pushed.length === 1 ? "" : "s"} pushed as ${String(j.commit || "").slice(0, 8)}.` : (j.note || "Nothing to push."), 6000);
    } catch (e) { messageBox("Git Push", (e as Error).message); }
    await check();
  };
  openDialog({ title: "Git Sync", width: 640, okLabel: "Close", persist: true,
    extra: E.viewOnly ? [{ label: "Check", fn: () => { void check(); } }] : [
      { label: "Check", fn: () => { void check(); } },
      { label: "Pull", fn: () => { void pull(); } },
      { label: "Push", fn: () => { void push(); } },
      { label: "Change...", fn: () => linkDialog(pid, base, info) },
      { label: "Unlink", fn: () => { messageBox("Unlink Repository", "Stop syncing this project with the repository? Nothing is deleted on either side.", [{ label: "Unlink", fn: () => { void call(base, "DELETE").then(() => toast("Unlinked."), (e) => messageBox("Git Sync", (e as Error).message)); } }, { label: "Cancel" }]); } },
    ],
    build(el) { el.append(h("div", null, where, key, summary, list, form([["Commit message:", message.el]]))); void check(); },
    ok: () => true });
}
