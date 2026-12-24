// editor/project-peers.ts — the Collaborators list is the project's: who is on the other sheets and boards too.
//
// The people in the open document come with its presence (peers.ts); the rest of the project is read from
// GET /api/projects/{id}/peers (src/project_peers.rs), again whenever somebody opens or leaves a document of the
// project (the server's "project_peers" notice).  "Go to" opens their document and follows them there.
import { state, store } from "./appstore";
import { E } from "./state";
import { api } from "./util";
import { isOwnSession, personKey } from "./peer-groups";
import type { PeerEntry } from "./types";
import type { ElsewherePeer } from "../../../shared/store";

/** Documents an editor keeps open beside the one on screen: being in one says nothing about where somebody is. */
const BACKGROUND = new Set(["kicad_pro", "lib_table", "project_shell", "kicad_prl", "kicad_dru"]);

let timer: ReturnType<typeof setTimeout> | null = null;
let gen = 0;

/** Read who is where in the project again (coalesced: several notices in a row make one request). */
export function refreshProjectPeers(delay = 120): void {
  if (timer) clearTimeout(timer);
  timer = setTimeout(() => { timer = null; void load(); }, delay);
}

async function load(): Promise<void> {
  const pid = state.project ? state.project.projectId : null;
  if (!pid) { publish([]); return; }
  const mine = ++gen;
  try {
    const r = await api(`/api/projects/${pid}/peers`) as { docs?: { docId: string; path: string; docType: string; peers: { clientId: string; login?: string; name?: string; color?: string; userId?: number; client?: string }[] }[] } | null;
    if (mine !== gen || !state.project || state.project.projectId !== pid) return;
    // one place per person's tab: the sheet or board they are looking at, not the files every editor also joins
    // to read (the project file for its settings, a library table)
    // and one row per person (peer-groups.ts): your own other tabs are not listed, somebody's several tabs are one row
    const here = new Set<string>(), where = new Map<string, ElsewherePeer>();
    for (const d of (r && r.docs) || []) {
      const side = BACKGROUND.has(d.docType);
      for (const p of d.peers || []) {
        if (!p || p.clientId === E.myClientId || /(^|:)room-[a-z0-9]+$/.test(p.clientId)) continue;   // a project room's watcher is nobody (doctabs/room.ts)
        if (isOwnSession(p)) continue;
        const entry = { user: p }, key = personKey(p.clientId, entry);
        if (d.docId === state.docId) { here.add(key); continue; }   // the open document's people are the presence list's
        if (side || where.has(key)) continue;
        where.set(key, { cid: p.clientId, name: p.name || p.login || "peer", color: p.color || "#4477ee", docId: d.docId, path: d.path });
      }
    }
    // somebody in this document is listed with it (their open tab here), not again under another sheet
    const inDoc = new Set(Object.entries(E.peerState as Record<string, PeerEntry>).map(([cid, e]) => personKey(cid, e)));
    const out = Array.from(where.entries()).filter(([key]) => !here.has(key) && !inDoc.has(key)).map(([, p]) => p);
    out.sort((a, b) => a.path.localeCompare(b.path) || a.name.localeCompare(b.name));
    publish(out);
  } catch (e) { /* a guest without access to the list, or offline: the open document's people still show */ }
}

function publish(list: ElsewherePeer[]): void {
  const cur = store.get().peers;
  store.set({ peers: { ...cur, elsewhere: list } });
}

/** Go to a collaborator's document and follow their view once they show up in it. */
export function goToPeer(docId: string, cid: string, open: (docId: string) => void): void {
  E.pendingFollow = cid;
  if (docId !== state.docId) open(docId);
}
