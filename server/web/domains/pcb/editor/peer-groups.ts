// editor/peer-groups.ts — one person, one collaborator.
//
// Every open tab, window or desktop editor is its own client to the server, so somebody with three tabs open is
// three entries in the presence map.  Like Figma, the editor shows a person once: your own other tabs and apps are
// never drawn (no cursor, no selection, no row in Collaborators), and somebody else's sessions collapse into one row
// that is active when any of them is.  A background tab's pointer is not drawn while that person has a tab in front,
// and a tab that has been in the background for a long while drops out altogether.
//
// An assistant working for a person (client "mcp") is not that person's own hand: it stays its own collaborator.
import { state } from "./appstore";
import type { PeerEntry, PeerUser } from "./types";

/** In the background this long, a session's pointer is no longer drawn (it says nothing about where they are). */
export const AWAY_CURSOR_MS = 2 * 60_000;
/** In the background this long, a session is left out of Collaborators too (the tab was simply left open). */
export const AWAY_GONE_MS = 30 * 60_000;

const GUEST = 0;
/** When each session was first seen in the background (by client id); cleared when it comes back. */
const awaySince = new Map<string, number>();

function meId(): number | null { const me = (state as unknown as { me: { id?: number } | null }).me; return me && typeof me.id === "number" && me.id > 0 ? me.id : null; }

/** This client is one of the viewer's own other tabs or apps (never an assistant working for them). */
export function isOwnSession(user: PeerUser | null | undefined): boolean {
  const mine = meId();
  return mine !== null && !!user && user.userId === mine && user.client !== "mcp";
}

/** The person a session belongs to: their account, or the session itself for a guest or an assistant. */
export function personKey(cid: string, p: PeerEntry | null | undefined): string {
  const u = p && p.user;
  if (!u || typeof u.userId !== "number" || u.userId === GUEST) return "c:" + cid;
  if (u.client === "mcp") return `a:${u.userId}:${u.name || ""}`;
  return "u:" + u.userId;
}

/** Note a presence update: when this session went to the background. */
export function noteAway(cid: string, p: PeerEntry | null | undefined, now = Date.now()): void {
  if (p && p.state && p.state.away === true) {
    // the sender says how long it has been away (a duration: no clock to agree on); an older client does not, and
    // counts from when it was first seen away here
    const said = typeof p.state.awayMs === "number" && Number.isFinite(p.state.awayMs) && p.state.awayMs > 0 ? now - p.state.awayMs : null;
    const was = awaySince.get(cid);
    if (said !== null) awaySince.set(cid, was === undefined ? said : Math.min(was, said));
    else if (was === undefined) awaySince.set(cid, now);
  }
  else awaySince.delete(cid);
}
/** When each session last moved its pointer (by client id): of somebody's sessions in front, that one is drawn. */
const movedAt = new Map<string, number>();
/** Note that a session's pointer moved (or first appeared). */
/** Returns true when this made it the person's pointer in place of another session's (the overlay is drawn again). */
export function noteMoved(cid: string, was: PeerEntry | null | undefined, now: PeerEntry | null | undefined, peers: Record<string, PeerEntry>, t = Date.now()): boolean {
  const a = was && was.state && was.state.cursor, b = now && now.state && now.state.cursor;
  if (!Array.isArray(b) || (Array.isArray(a) && a[0] === b[0] && a[1] === b[1] && movedAt.has(cid))) return false;
  const mine = movedAt.get(cid) ?? 0, key = personKey(cid, now);
  let switched = false;
  for (const [other, q] of Object.entries(peers)) if (other !== cid && q && personKey(other, q) === key && (movedAt.get(other) ?? 0) >= mine) switched = true;
  movedAt.set(cid, t);
  return switched;
}
export function forgetSession(cid: string): void { awaySince.delete(cid); movedAt.delete(cid); }
export function resetAway(): void { awaySince.clear(); movedAt.clear(); }

function awayFor(cid: string, p: PeerEntry, now: number): number {
  if (!(p.state && p.state.away === true)) return 0;
  const t = awaySince.get(cid);
  return t === undefined ? 0 : now - t;
}

export interface PeerGroup {
  key: string;
  /** the session that speaks for the person: the one in front (most recently seen there), else any */
  cid: string;
  cids: string[];
  /** every session is in the background */
  away: boolean;
}

/** The people in the presence map, each with the session that stands for them; long-gone background tabs left out. */
export function groupPeers(peers: Record<string, PeerEntry>, now = Date.now()): PeerGroup[] {
  const byKey = new Map<string, { cids: string[]; front: string | null }>();
  for (const cid of Object.keys(peers).sort()) {
    const p = peers[cid];
    if (!p || isOwnSession(p.user)) continue;
    const away = p.state?.away === true;
    if (away && awayFor(cid, p, now) >= AWAY_GONE_MS) continue;
    const key = personKey(cid, p);
    let g = byKey.get(key); if (!g) byKey.set(key, g = { cids: [], front: null });
    g.cids.push(cid);
    if (!away && g.front === null) g.front = cid;
  }
  const out: PeerGroup[] = [];
  for (const [key, g] of byKey) out.push({ key, cid: g.front ?? g.cids[0], cids: g.cids, away: g.front === null });
  return out;
}

/** Whether this session's pointer (and selection) is drawn: not one of ours, and not a stale background tab of somebody
 *  who is looking from another one, or who has been gone for a while. */
export function drawsSession(cid: string, peers: Record<string, PeerEntry>, now = Date.now()): boolean {
  const p = peers[cid];
  if (!p || isOwnSession(p.user)) return false;
  if (p.state?.away !== true) {
    // two of somebody's sessions in front (two windows, or the browser and the desktop app): one pointer, the one
    // they moved last
    const key = personKey(cid, p), mine = movedAt.get(cid) ?? 0;
    for (const [other, q] of Object.entries(peers)) {
      if (other === cid || !q || q.state?.away === true || personKey(other, q) !== key) continue;
      const theirs = movedAt.get(other) ?? 0;
      if (theirs > mine || (theirs === mine && other < cid)) return false;
    }
    return true;
  }
  if (awayFor(cid, p, now) >= AWAY_CURSOR_MS) return false;
  // every one of their sessions is in the background: the one that stands for them is drawn (faded), not each
  const key = personKey(cid, p);
  for (const [other, q] of Object.entries(peers)) {
    if (other === cid || !q || personKey(other, q) !== key) continue;
    if (q.state?.away !== true || other < cid) return false;
  }
  return true;
}

/** One colour per person: the colour of the session that stands for them (each session is handed its own). */
export function personColor(cid: string, peers: Record<string, PeerEntry>): string {
  const p = peers[cid], key = personKey(cid, p);
  const first = Object.keys(peers).sort().find((k) => personKey(k, peers[k]) === key && !isOwnSession(peers[k]?.user));
  const src = (first && peers[first]) || p;
  return (src && src.user && src.user.color) || "#4477ee";
}
