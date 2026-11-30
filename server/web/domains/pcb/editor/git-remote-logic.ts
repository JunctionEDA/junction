// editor/git-remote-logic.ts — the document-free half of Git Sync (git-remote.ts): which way a clone URL signs in
// (the server's check, src/git_remote.rs check_url, has the last word) and a file's line in the sync list.

export type GitAuth = "ssh" | "https" | "none";
export interface GitFile { path: string; change: "push" | "pull" | "conflict"; deleted: boolean; detail: string }

/** "ssh" for ssh:// and git@host:path, "https" for https://, null for anything else (a local path, http://, file://). */
export function urlKind(url: string): "ssh" | "https" | null {
  const u = url.trim();
  if (!u || /\s/.test(u) || u.startsWith("-")) return null;
  if (/^ssh:\/\/[^/]+\/./.test(u)) return "ssh";
  if (/^https:\/\/[^/@]+\/./.test(u)) return "https";
  if (u.includes("://")) return null;
  const m = /^([^/:]+):(.+)$/.exec(u);
  return m ? "ssh" : null;
}

/** The sign-in a URL gets by default: the deploy key for SSH, a token for HTTPS. */
export function defaultAuth(url: string): GitAuth { return urlKind(url) === "https" ? "https" : "ssh"; }

const VERB: Record<GitFile["change"], string> = { push: "to push", pull: "to pull", conflict: "changed on both sides" };

/** "board.kicad_pcb: changed online (to push)" */
export function gitFileLine(f: GitFile): string {
  return f.change === "conflict" ? `${f.path}: ${f.detail}` : `${f.path}: ${f.detail} (${VERB[f.change]})`;
}

/** "2 to push, 1 to pull, 1 changed on both sides" or "In sync" */
export function gitCounts(files: GitFile[]): string {
  const n = (c: GitFile["change"]) => files.filter((f) => f.change === c).length;
  const parts = ([["push", "to push"], ["pull", "to pull"], ["conflict", "changed on both sides"]] as const).filter(([c]) => n(c)).map(([c, w]) => `${n(c)} ${w}`);
  return parts.length ? parts.join(", ") : "In sync";
}
