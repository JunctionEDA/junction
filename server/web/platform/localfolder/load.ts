// load.ts: fetch the local folder git bundle (git.ts, static/dist/local-git.js) the first time a page needs it.
import type { LocalGitApi } from "./git";

let loading: Promise<LocalGitApi> | null = null;
export function localGit(): Promise<LocalGitApi> {
  const w = window as unknown as { JunctionLocalGit?: LocalGitApi };
  if (w.JunctionLocalGit) return Promise.resolve(w.JunctionLocalGit);
  return (loading ||= new Promise<LocalGitApi>((resolve, reject) => {
    const s = document.createElement("script");
    s.src = "/static/dist/local-git.js";
    s.onload = () => (w.JunctionLocalGit ? resolve(w.JunctionLocalGit) : reject(new Error("The version control code did not load.")));
    s.onerror = () => { loading = null; reject(new Error("The version control code could not be fetched.")); };
    document.head.appendChild(s);
  }));
}
