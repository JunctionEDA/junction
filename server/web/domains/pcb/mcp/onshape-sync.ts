// mcp/onshape-sync.ts — the steps of the live link between a board and an Onshape Part Studio: `mcad_exchange
// {action: "onshape"}`, which an assistant, the Onshape part of the MCAD Exchange window and the server's automatic
// sync all use.
//
// What changed on which side is worked out in pcb-tools/onshape.ts.  Here is the order things happen in, so that a
// sync that stops anywhere leaves both sides right and the next one goes on:
//   1. read Onshape (one call), and the board after it;
//   2. what is new in Onshape goes to the review in the project file, where the add-ins' proposals wait too: first the
//      link's state says so, then the project file;
//   3. what the board has and Onshape has not goes out: the state says what is about to be sent, then the JSON tab is
//      written, then the state says that it arrived.  The number (`seq`) in the tab tells afterwards which it was;
//   4. read again: whether the board was built, and where the edits made in Onshape put the parts now.
// The state is only written on top of the revision that was read (`rev`), so of two syncs at once one stops.
import { ToolError } from "../ai/design";
import type * as Tools from "../tools/pcb-tools/onshape";
import type * as Idx from "../tools/pcb-tools/mcad-idx";
import type { Evaluated, Filter, LinkState, Plan, Problem, Read } from "../tools/pcb-tools/onshape";
import type { IdxDiff, IdxInbox, IdxItem, IdxState } from "../tools/pcb-tools/mcad-idx";

/** The link as the server tells it (src/onshape.rs link_json); what is used of it here. */
export interface Link {
  id: string; docId: string; name: string; url: string; auto: boolean; parts: "all" | "tall" | "none"; minHeight: number; dailyCap: number;
  sentAt?: string | null; checkedAt?: string | null; waiting?: string | null; problem?: string | null; callsToday?: number; callsTotal?: number; owner?: { name: string; me: boolean };
}
/** What the steps need from outside: the board, the exchange record in the project file, and the server's endpoints. */
export interface LinkEnv {
  O: typeof Tools; X: typeof Idx;
  /** the board's document id */
  doc: string;
  /** another board of the project, by its document id */
  boardName(doc: string): string;
  /** the board as it is now: its mechanical items, and what is to be said about it; `late`: 3D models are still being
   *  read, so parts may have an estimated height that a later sync can better */
  board(): Promise<{ items: IdxItem[]; notes: string[]; late?: boolean }>;
  exchange(): Promise<IdxState>;
  /** change the exchange record as it is then (null leaves it); null in a project that has no project file for it */
  keep: ((change: (now: IdxState) => IdxState | null) => Promise<void>) | null;
  load(): Promise<{ state: LinkState; rev: number; link: Link }>;
  /** fails with `code: "stale"` when somebody else wrote it since */
  save(state: LinkState, rev: number, waiting: "review" | null): Promise<number>;
  /** what is in Onshape; `seq`: the number that should be there (an older one is looked into by the server) */
  read(seq?: number): Promise<{ read: unknown; calls?: number }>;
  write(text: string, seq: number): Promise<{ calls?: number }>;
  now(): Date;
}

export interface Proposed { id: string; name: string; change: string }
export interface SyncResult {
  text: string;                    // everything there is to say, in sentences
  lines: string[];                 // the same, one sentence each
  in_step: boolean;                // both sides are the same, as far as they are meant to be
  waiting: "review" | null;        // changes from Onshape wait for somebody here
  proposals: Proposed[];
  sent: number;                    // items of the board that went to Onshape
  calls: number;                   // calls to Onshape it took
  rough?: boolean;                 // some parts' heights are not known yet (their 3D models are being read): the server syncs once more later
}

const SENDING_MS = 90_000, ROUNDS = 2;
export const plural = (n: number, one: string, many = one + "s"): string => `${n} ${n === 1 ? one : many}`;
const some = (l: string[], most: number, last = " and "): string => (l.length > most ? `${l.slice(0, most).join(", ")} and ${l.length - most} more` : l.length > 1 ? `${l.slice(0, -1).join(", ")}${last}${l[l.length - 1]}` : l[0] || "");
const sentence = (s: string): string => { const t = s.trim(); return t && !/[.!?]$/.test(t) ? t + "." : t; };

/** The items of a change by name: "U1, J2 and the outline". */
export function named(d: IdxDiff, most = 6): string {
  const all = d.added.concat(d.changed.map((c) => c.now), d.removed), count = (k: IdxItem["kind"]): IdxItem[] => all.filter((i) => i.kind === k), out = count("component").map((i) => i.name);
  if (count("board").length) out.push("the outline");
  for (const [k, w] of [["hole", "hole"], ["cutout", "cutout"], ["keepout", "keep-out"]] as [IdxItem["kind"], string][]) { const l = count(k); if (l.length) out.push(l.length === 1 && l[0].name && !/^from Onshape$|^Cutout/.test(l[0].name) ? `${w} ${l[0].name}` : plural(l.length, w)); }
  return some(out, most);
}
export const proposed = (l: { id: string; item: IdxItem | null; was: IdxItem | null; key: string; text: string }[]): Proposed[] => l.map((c) => ({ id: c.id, name: (c.item || c.was || { name: c.key }).name, change: c.text }));
const list = (l: { text: string }[], env: LinkEnv): string => some(l.map((c, i) => (i ? env.O.clause(c.text) : c.text)), 4);
const waitText = (l: { text: string }[], env: LinkEnv): string => `${plural(l.length, "change")} made in Onshape ${l.length === 1 ? "waits" : "wait"} for review: ${list(l, env)}.`;
const inboxOf = (x: IdxState, env: LinkEnv): { mine: IdxInbox | null; other: IdxInbox | null } => { const b = x.inbox || null; return !b ? { mine: null, other: null } : b.from === env.O.SYSTEM && (!b.doc || b.doc === env.doc) ? { mine: b, other: null } : { mine: null, other: b }; };
const whose = (b: IdxInbox, env: LinkEnv): string => (b.from === env.O.SYSTEM ? `Onshape for ${env.boardName(b.doc || "")}` : b.from);

/** Bring both sides together: `send` lets the board go out, `check` looks at what was changed in Onshape. */
export async function syncLink(env: LinkEnv, o: { send?: boolean; check?: boolean } = {}): Promise<SyncResult> {
  try { return await run(env, o); } catch (e) { if ((e as { code?: string }).code !== "stale") throw e; }
  return run(env, o);   // somebody else's sync or review came in between: once more, from how it is now
}

async function run(env: LinkEnv, o: { send?: boolean; check?: boolean }): Promise<SyncResult> {
  const { O } = env, loaded = await env.load(), link = loaded.link;
  if (!loaded.state || loaded.state.v !== 1 || !Array.isArray(loaded.state.base)) throw new ToolError("What Junction kept about this link cannot be read. Remove the link and make it again.");
  const filter: Filter = { parts: link.parts, minHeight: link.minHeight };
  let s = loaded.state, rev = loaded.rev, calls = 0, sent: Plan | null = null, again = false, whole = s.writer !== O.WRITER;
  const before = Date.parse(s.sending ? s.sending.at : "") || 0; if (s.sending && env.now().getTime() - before < SENDING_MS) throw new ToolError("This board is being synced right now. Try again in a minute.");
  const waits = (): "review" | null => (s.held || elsewhere ? "review" : null); let elsewhere: IdxInbox | null = null, homeless = false, kept = JSON.stringify([s, null]);
  const save = async (): Promise<void> => { rev = await env.save(s, rev, waits()); kept = JSON.stringify([s, waits()]); };

  // --- what Onshape has
  let ev: Evaluated | null = null, looked = false, force = whole, gone = "", fails = "";
  const look = async (): Promise<void> => {
    const r = await env.read(s.sending ? undefined : s.seq); calls += r.calls ?? 1; looked = true; ev = null; fails = "";
    let read: Read; try { read = O.parseRead(r.read); } catch (e) { throw new ToolError((e as Error).message); }
    if (read.status === "missing") { gone = "The board is gone from its Part Studio in Onshape: the Junction board feature was deleted, or the feature list is rolled back above it. Undo that in Onshape, or remove the link and make it again."; return; }
    // a send that was cut short: the number tells whether it arrived
    if (s.sending) s = read.seq === s.sending.seq ? { ...s, seq: s.sending.seq, base: s.sending.base, notes: s.sending.notes, writer: O.WRITER, sending: null } : { ...s, sending: null };
    if (read.status === "error") { fails = sentence(`The Junction board feature fails in Onshape${read.problems[0] && read.problems[0].t ? `: ${read.problems[0].t}` : ""}`); return; }
    if (read.seq !== s.seq) { force = again = true; if (!sent) whole = true; return; }        // it shows other data than the last sent here: the board goes out before anything is taken from there
    if (s.writer === O.WRITER) { ev = O.evaluate(read, s); force = false; again = false; }
  };
  if (o.check !== false || s.sending) await look();
  if (gone) return done(env, s, { text: [gone], in_step: false, waiting: s.held ? "review" : null, calls });

  let board = await env.board(), plan: Plan;
  const learned = O.learn(s, await env.exchange(), board.items, env.now()); s = learned.state;

  // --- the review: the state first, so that an answer always finds what was asked
  const review = async (p: Plan): Promise<void> => {
    const x = await env.exchange(), { mine, other } = inboxOf(x, env); elsewhere = null; homeless = false;
    if (!p.changes.length) {
      const old = s.held; if (!old) return; s = { ...s, held: null }; await save();
      if (mine && mine.date === old.date && env.keep) await env.keep((now) => (now.inbox && now.inbox.date === old.date ? { ...now, inbox: null } : null));
      return;
    }
    if (other || !env.keep) { elsewhere = other; homeless = !env.keep; s = { ...s, held: null }; return; }
    if (s.held && mine && mine.date === s.held.date && O.sameChanges(s.held.changes, p.changes)) return;
    const at = env.now(), file = O.changeFile(p.changes, at); s = { ...s, held: { date: at.toISOString(), file: "Changes from Onshape", changes: p.changes } }; await save();
    await env.keep((now) => { if (inboxOf(now, env).other) return null; const h = env.X.holdProposal(now, env.X.readIdx(file), file, { file: "Changes from Onshape", date: at }); return { ...h, inbox: { ...h.inbox!, doc: env.doc } }; });
  };

  for (let round = 0; ; round++) {
    plan = O.plan(s, ev, board.items, { ...filter, now: env.now(), force }); s = plan.state;
    if (ev) await review(plan);
    if (o.send === false || !plan.send || round >= ROUNDS) break;
    // the board may have been edited while Onshape answered
    board = await env.board(); plan = O.plan(s, ev, board.items, { ...filter, now: env.now(), force }); s = plan.state; if (!plan.send) break;
    const seq = s.seq + 1, out = { seq, base: plan.base, notes: plan.notes, at: env.now().toISOString() }; s = { ...s, sending: out }; await save();
    try { calls += (await env.write(O.boardData(plan.base, { origin: s.origin, name: link.name, seq, notes: plan.notes }), seq)).calls ?? 1; }
    catch (e) { s = { ...s, sending: { ...out, at: new Date(0).toISOString() } }; await save().catch(() => { /* the next sync asks Onshape which it has */ }); throw e; }
    s = { ...s, seq, base: plan.base, notes: plan.notes, writer: O.WRITER, sending: null }; await save(); sent = sent || plan; force = false;
    await look(); if (gone || fails) break;
    board = await env.board();
  }
  if (JSON.stringify([s, waits()]) !== kept) await save();

  // --- what there is to say
  const text: string[] = [], count = sent ? sent.count || (whole ? sent.base.length : 0) : 0, left = plan.send && plan.count > 0, changes = elsewhere || homeless ? plan.changes : s.held ? s.held.changes : [];
  if (gone) text.push(gone); if (fails) text.push(fails);
  if (learned.taken.length && !learned.refused.length) text.push(`${plural(learned.taken.length, "change")} from Onshape ${learned.taken.length === 1 ? "was" : "were"} taken.`);
  if (learned.refused.length) text.push(`Turned down, and said so in Onshape: ${list(learned.refused.map((r) => r.c), env)}.`);
  if (sent) text.push(sent.count ? `Sent to Onshape: ${named(sent.diff)}.` : learned.refused.length ? "" : count ? "The board was sent to Onshape again." : "The notes for the people in Onshape were brought up to date.");
  if (again && !gone && !fails) text.push("Onshape still shows older data than the last that was sent. Open the Part Studio there and let it regenerate, then sync again.");
  if (homeless) text.push(`${plural(changes.length, "change")} made in Onshape cannot be reviewed here: ${list(changes, env)}. The project has no .kicad_pro file to keep ${changes.length === 1 ? "it" : "them"} in until then; add one, then sync again.`);
  else if (elsewhere) text.push(`${waitText(changes, env)} They can be reviewed here once the changes from ${whose(elsewhere, env)} are: answer those in the MCAD Exchange, then sync again.`);
  else if (changes.length) text.push(waitText(changes, env));
  text.push(...said(plan.problems), ...plan.info, ...board.notes);
  if (left) text.push(o.send === false ? `Not in Onshape yet: ${named(plan.diff)}.` : `${named(plan.diff)} ${plan.count === 1 ? "is" : "are"} still in another place in Onshape: a feature there moves ${plan.count === 1 ? "it" : "them"} in a way Junction cannot follow.`);
  const in_step = !changes.length && !left && !again && !gone && !fails && !plan.problems.length; if (in_step && !sent) text.unshift(looked ? "Onshape and the board are the same." : "Nothing to send: Onshape has the board as it is.");
  return done(env, s, { text, in_step, waiting: changes.length && !homeless ? "review" : null, calls, sent: count, proposals: proposed(changes), rough: !!board.late });
}
/** Problems in sentences, each once; the board's own come first. */
const said = (l: Problem[]): string[] => Array.from(new Set(l.slice().sort((a, b) => Number(a.key !== "BOARD") - Number(b.key !== "BOARD")).map((p) => sentence(p.text))));
function done(_env: LinkEnv, _s: LinkState, r: { text: string[]; in_step: boolean; waiting: "review" | null; calls: number; sent?: number; proposals?: Proposed[]; rough?: boolean }): SyncResult {
  const all = Array.from(new Set(r.text.filter(Boolean))), lines = all.length > 14 ? all.slice(0, 13).concat(`And ${all.length - 13} more things of the same kind.`) : all;
  return { text: lines.join(" "), lines, in_step: r.in_step, waiting: r.waiting, proposals: r.proposals || [], sent: r.sent || 0, calls: r.calls, ...(r.rough ? { rough: true } : {}) };
}

/** How the link stands, without asking Onshape. */
export async function linkStatus(env: LinkEnv): Promise<Record<string, unknown>> {
  const { state, link } = await env.load(), board = await env.board(), p = env.O.plan(state, null, board.items, { parts: link.parts, minHeight: link.minHeight, now: env.now() }), x = await env.exchange(), { mine } = inboxOf(x, env), held = state.held && mine && mine.date === state.held.date ? state.held.changes : [];
  const text = [`This board is linked to Onshape: ${link.url}.`]; if (link.problem) text.push(sentence(link.problem));
  text.push(p.count ? `Not in Onshape yet: ${named(p.diff)}.` : "Everything on the board has been sent.");
  if (held.length) text.push(waitText(held, env)); text.push(...board.notes);
  if (link.auto) text.push("Changes on either side are brought over by themselves.");
  return { text: text.join(" "), lines: text, url: link.url, waiting: held.length ? "review" : null, proposals: proposed(held), to_send: p.count, auto: link.auto, parts: link.parts, min_height: link.minHeight, daily_cap: link.dailyCap, sent_at: link.sentAt || undefined, checked_at: link.checkedAt || undefined, calls_today: link.callsToday, calls_total: link.callsTotal, owner: link.owner && link.owner.name };
}

/** Before a review of Onshape's changes is answered: nobody else may be answering it, and it must still wait there. */
export async function claimReview(env: LinkEnv, date: string): Promise<void> {
  const taken = (): ToolError => new ToolError("Somebody else has just answered these changes from Onshape. Nothing was changed.");
  for (let i = 0; ; i++) {
    const { state, rev } = await env.load(), next = env.O.claimReview(state, date, env.now()); if (!next) throw taken();
    try { await env.save(next, rev, "review"); break; } catch (e) { if ((e as { code?: string }).code !== "stale" || i >= 3) throw e; }
  }
  const { mine } = inboxOf(await env.exchange(), env); if (!mine || mine.date !== date) throw taken();
}
/** After it: Onshape hears the answer.  What stands in the way is said; the next sync brings it over then. */
export async function afterReview(env: LinkEnv, wait: (ms: number) => Promise<void>): Promise<string> {
  for (let i = 0; ; i++) {
    try { return (await syncLink(env)).text; }
    catch (e) { const m = e instanceof Error ? e.message : String(e), busy = (e as { code?: string }).code === "stale" || /being synced right now/.test(m); if (!busy || i >= 4) return `Onshape does not know it yet: ${sentence(m)} The next sync brings the answer over.`; await wait(3000); }
  }
}
