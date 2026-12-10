// TeamsPage.tsx — /teams: the teams a person belongs to, and /teams/<id>: one team (members, invites, projects,
// settings, plan and billing, audit view, webhooks and API tokens).  /teams/join/<token> accepts an invite.
// Server: src/teams.rs, src/billing.rs, src/teamhooks.rs, src/tokens.rs.
// With billing off (self-hosted) the plan section only says everything is included.
import { useCallback, useEffect, useState } from "react";
import { Select } from "../../shared/components/Select";
import type { User } from "../../shared/store";
import * as API from "./api";
import { ago, Avatar, Confirm, copyText, Ic, Modal, toast, toastError } from "./ui";

const go = (path: string) => { if (window.CollabNav) window.CollabNav.navigate(path); else location.href = path; };
type Role = "owner" | "admin" | "member" | "guest";
const ROLE_LABEL: Record<Role, string> = { owner: "Owner", admin: "Admin", member: "Member", guest: "Guest" };
const ROLE_HINT: Record<Role, string> = {
  owner: "Everything, including billing and deleting the team",
  admin: "Manages members, projects and settings",
  member: "Opens every team project with the team's default role",
  guest: "Only the projects shared with them",
};
interface TeamRow { id: string; name: string; slug: string; plan: string; role: Role; members: number; projects: number }
interface Billing {
  enabled: boolean; plan: string; editorSeats: number; maxEditors: number | null; storageBytes: number | null; storageUsed?: number; historyDays: number | null;
  credits: { monthly: number | null; used: number; extra: number; left: number | null };
  features: { audit: boolean; teamLibraries: boolean; jira: boolean; webhooks?: boolean; apiTokens?: boolean };
  subscription: null | { status: string; interval: string; seats: number; currentPeriodEnd: string | null; cancelAtPeriodEnd: boolean; pastDueSince: string | null; trialEnd: string | null };
}
interface Team {
  id: string; name: string; slug: string; plan: string; planNote: string; memberRole: string; joinDomain: string; createdAt: string; myRole: Role;
  members: { id: number; login: string; name: string | null; avatarUrl: string | null; role: Role; joinedAt: string }[];
  invites: { token: string; url: string; invitee: string; role: Role; expiresAt: string }[];
  projects: { id: string; name: string; owner: string }[];
  billing: Billing;
}
interface Hook { id: number; name: string; url: string; events: string[]; enabled: boolean; disabledReason: string | null; failures: number; lastStatus: number | null; lastError: string | null; lastAt: string | null }
interface Delivery { id: string; event: string; status: string; attempts: number; nextAttemptAt: string | null; lastStatus: number | null; lastError: string | null; durationMs: number | null; createdAt: string }
interface ApiToken { id: number; name: string; scope: "read" | "write" | "admin"; prefix: string; bot: string; createdBy: string | null; createdAt: string; expiresAt: string | null; lastUsedAt: string | null; revokedAt: string | null; expired: boolean }
interface AuditEvent { id: number; action: string; target: string; meta: Record<string, unknown>; actor: string | null; at: string }

const manages = (r: Role) => r === "owner" || r === "admin";
const planName = (b: Billing) => (!b.enabled ? "Self-hosted" : b.plan === "enterprise" ? "Enterprise plan" : b.plan === "team" ? "Team plan" : "Free");
const size = (n: number) => (n >= 1e9 ? `${(n / 1e9).toFixed(1)} GB` : n >= 1e6 ? `${(n / 1e6).toFixed(1)} MB` : `${Math.ceil(n / 1e3)} KB`);
const date = (s: string | null) => (s ? new Date(s).toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" }) : "");

/** Where a team's plan stands, in words. */
export function planLine(b: Billing): string {
  if (!b.enabled) return "Self-hosted: every feature is included, with no limits.";
  const s = b.subscription;
  if (b.plan === "enterprise") return "Enterprise plan: everything in Team, plus webhooks and API tokens.";
  if (!s || b.plan === "free") return "Free plan: up to 3 editors in this team. Viewers and commenters are always free. Your own projects outside a team can have as many editors as you like.";
  if (s.status === "trialing") return `Team plan trial, ends ${date(s.trialEnd)}.`;
  if (s.status === "past_due") return `Payment failed on ${date(s.pastDueSince)}. Update the card within 14 days to keep the Team plan.`;
  if (s.cancelAtPeriodEnd) return `Team plan, ends ${date(s.currentPeriodEnd)}.`;
  return `Team plan, billed ${s.interval === "month" ? "monthly" : "yearly"} for ${s.seats} editor${s.seats === 1 ? "" : "s"}. Renews ${date(s.currentPeriodEnd)}.`;
}

function NewTeam({ onClose }: { onClose: () => void }) {
  const [name, setName] = useState(""), [busy, setBusy] = useState(false);
  const submit = async () => {
    setBusy(true);
    try { const j = await API.api<{ id: string }>("/api/teams", { method: "POST", json: { name } }); onClose(); go(`/teams/${j.id}`); }
    catch (e) { toastError(e); setBusy(false); }
  };
  return (
    <Modal title="New team" onClose={onClose} busy={busy}
      footer={<><button type="button" className="btn" onClick={onClose}>Cancel</button><button type="button" className="btn primary" disabled={busy || !name.trim()} onClick={() => void submit()}>Create</button></>}>
      <label className="ip-field">Team name<input type="text" value={name} maxLength={80} placeholder="Acme hardware" onChange={(e) => setName(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter" && name.trim()) void submit(); }} autoFocus /></label>
      <p className="ip-hint">Projects you move into the team open for its members. You can invite people next.</p>
    </Modal>
  );
}

function TeamList({ tick }: { tick: number }) {
  const [teams, setTeams] = useState<TeamRow[] | null>(null), [err, setErr] = useState(""), [making, setMaking] = useState(false);
  useEffect(() => { API.api<{ teams: TeamRow[] }>("/api/teams").then((j) => setTeams(j.teams), (e) => setErr(e.message)); }, [tick]);
  return (
    <div className="ip tm">
      <div className="ip-head"><div><h1>Teams</h1><p className="tm-sub">Share projects with a group, set everyone's role in one place, and manage billing.</p></div>
        <button type="button" className="btn primary" onClick={() => setMaking(true)}><Ic name="plus" size={14} />New team</button></div>
      {err ? <p className="tp-none">{err}</p> : !teams ? <p className="tp-none">Loading...</p> : !teams.length ? <p className="tp-none">You are not in a team yet.</p> : (
        <ul className="ip-list">
          {teams.map((t) => (
            <li key={t.id} className="ip-item" tabIndex={0} onClick={() => go(`/teams/${t.id}`)} onKeyDown={(e) => { if (e.key === "Enter") go(`/teams/${t.id}`); }}>
              <div className="ip-main"><b className="ip-title">{t.name}</b>
                <div className="ip-meta"><span className="ip-status">{t.plan === "enterprise" ? "Enterprise" : t.plan === "team" ? "Team plan" : "Free"}</span><span>{ROLE_LABEL[t.role]}</span>
                  <span>{t.members} member{t.members === 1 ? "" : "s"}</span><span>{t.projects} project{t.projects === 1 ? "" : "s"}</span></div></div>
            </li>
          ))}
        </ul>
      )}
      {making ? <NewTeam onClose={() => setMaking(false)} /> : null}
    </div>
  );
}

function InviteBox({ team, onDone }: { team: Team; onDone: () => void }) {
  const [invitee, setInvitee] = useState(""), [role, setRole] = useState<Role>("member"), [busy, setBusy] = useState(false);
  const send = async () => {
    setBusy(true);
    try {
      const j = await API.api<{ url: string }>(`/api/teams/${team.id}/invites`, { method: "POST", json: { invitee: invitee.trim(), role } });
      copyText(j.url, invitee.trim() ? `Invite for ${invitee.trim()} made. Link copied.` : "Invite link copied");
      setInvitee(""); onDone();
    } catch (e) { toastError(e); }
    setBusy(false);
  };
  const roles: Role[] = team.myRole === "owner" ? ["owner", "admin", "member", "guest"] : ["admin", "member", "guest"];
  return (
    <div className="ip-row tm-invite">
      <input type="text" placeholder="GitHub username or email (empty: anyone with the link)" value={invitee} onChange={(e) => setInvitee(e.target.value)} />
      <Select value={role} onChange={(v) => setRole(v as Role)} options={roles.map((r) => ({ value: r, label: ROLE_LABEL[r] }))} />
      <button type="button" className="btn primary" disabled={busy} onClick={() => void send()}>Invite</button>
    </div>
  );
}

function PlanCard({ team, onChange }: { team: Team; onChange: () => void }) {
  const b = team.billing, [interval, setInterval] = useState("year"), [packs, setPacks] = useState("1"), [busy, setBusy] = useState(false);
  const owner = team.myRole === "owner", admin = manages(team.myRole);
  const redirect = async (path: string, json: unknown) => {
    setBusy(true);
    try { const j = await API.api<{ url: string }>(path, { method: "POST", json }); location.href = j.url; } catch (e) { toastError(e); setBusy(false); }
  };
  const c = b.credits;
  return (
    <div className="tp-card tm-plan" id="teamPlan">
      <h2>Plan</h2>
      <p>{planLine(b)}</p>
      {b.enabled ? (
        <dl className="tm-limits">
          <dt>Editors</dt><dd>{b.editorSeats}{b.maxEditors != null ? ` of ${b.maxEditors}` : ""}</dd>
          <dt>Storage</dt><dd>{size(b.storageUsed || 0)} used{b.storageBytes != null ? ` of ${size(b.storageBytes)}` : ""}</dd>
          <dt>History</dt><dd>{b.historyDays != null ? `${b.historyDays} days` : "Unlimited"}</dd>
          <dt>Credits this month</dt><dd>{c.monthly != null ? `${c.used.toLocaleString()} used of ${c.monthly.toLocaleString()}${c.extra ? `, plus ${c.extra.toLocaleString()} bought` : ""}` : "Unlimited"}</dd>
        </dl>
      ) : null}
      {b.enabled && admin ? (
        <div className="tm-plan-acts">
          {b.plan === "free" && owner ? <>
            <Select value={interval} onChange={setInterval} options={[{ value: "year", label: "Yearly, $20 per editor a month" }, { value: "month", label: "Monthly, $24 per editor" }]} />
            <button type="button" className="btn primary" disabled={busy} onClick={() => void redirect(`/api/teams/${team.id}/billing/checkout`, { interval })}>Start 14-day trial</button>
          </> : null}
          {b.subscription && owner ? <button type="button" className="btn" disabled={busy} onClick={() => void redirect(`/api/teams/${team.id}/billing/portal`, {})}>Manage billing</button> : null}
          {b.plan !== "free" ? <>
            <Select value={packs} onChange={setPacks} options={["1", "5", "10", "25"].map((n) => ({ value: n, label: `${(Number(n) * 1000).toLocaleString()} credits, $${Number(n) * 10}` }))} />
            <button type="button" className="btn" disabled={busy} onClick={() => void redirect(`/api/teams/${team.id}/billing/credits`, { packs: Number(packs) })}>Buy credits</button>
          </> : null}
          <button type="button" className="btn tm-ghost" onClick={onChange}>Refresh</button>
        </div>
      ) : null}
      {b.enabled ? <p className="ip-hint">Only editors count as seats. Viewers and commenters are always free.</p> : null}
    </div>
  );
}

function AuditCard({ team }: { team: Team }) {
  const [events, setEvents] = useState<AuditEvent[] | null>(null), [err, setErr] = useState(""), [filter, setFilter] = useState("");
  useEffect(() => {
    API.api<{ events: AuditEvent[] }>(`/api/teams/${team.id}/audit${filter ? `?action=${filter}` : ""}`).then((j) => { setEvents(j.events); setErr(""); }, (e) => setErr(e.message));
  }, [team.id, filter]);
  return (
    <div className="tp-card" id="teamAudit">
      <div className="tm-cardhead"><h2>Audit log, last 30 days</h2>
        <Select value={filter} onChange={setFilter} options={[{ value: "", label: "Everything" }, { value: "member", label: "Members" }, { value: "invite", label: "Invites" }, { value: "project", label: "Projects" }, { value: "billing", label: "Billing" }, { value: "team", label: "Team settings" }]} /></div>
      {err ? <p className="tp-none">{err}</p> : !events ? <p className="tp-none">Loading...</p> : !events.length ? <p className="tp-none">Nothing in this period.</p> : (
        <table className="tm-table"><tbody>
          {events.map((e) => <tr key={e.id}><td className="tm-when" title={new Date(e.at).toLocaleString()}>{ago(e.at)}</td><td>{e.actor || "Billing"}</td><td><code>{e.action}</code></td><td className="tm-target">{e.target}</td></tr>)}
        </tbody></table>
      )}
    </div>
  );
}

/** Shown once, with a copy button: a new webhook secret or API token. */
function Reveal({ label, value, onClose }: { label: string; value: string; onClose: () => void }) {
  return (
    <div className="tm-reveal"><p className="ip-hint">{label} It is shown only now.</p>
      <div className="ip-row"><code className="tm-secret">{value}</code><button type="button" className="btn" onClick={() => copyText(value, "Copied")}>Copy</button><button type="button" className="btn tm-ghost" onClick={onClose}>Done</button></div></div>
  );
}

function WebhooksCard({ team }: { team: Team }) {
  const [hooks, setHooks] = useState<Hook[] | null>(null), [events, setEvents] = useState<string[]>([]), [err, setErr] = useState("");
  const [url, setUrl] = useState(""), [name, setName] = useState(""), [picked, setPicked] = useState<string[]>(["*"]), [busy, setBusy] = useState(false);
  const [secret, setSecret] = useState(""), [log, setLog] = useState<{ id: number; rows: Delivery[] } | null>(null);
  const base = `/api/teams/${team.id}/webhooks`;
  const load = useCallback(() => API.api<{ webhooks: Hook[]; events: string[] }>(base).then((j) => { setHooks(j.webhooks); setEvents(j.events); setErr(""); }, (e) => setErr(e.message)), [base]);
  useEffect(() => { void load(); }, [load]);
  const add = async () => {
    setBusy(true);
    try { const j = await API.api<Hook & { secret: string }>(base, { method: "POST", json: { url: url.trim(), name, events: picked } }); setSecret(j.secret); setUrl(""); setName(""); await load(); }
    catch (e) { toastError(e); }
    setBusy(false);
  };
  const act = async (fn: () => Promise<unknown>) => { try { await fn(); await load(); } catch (e) { toastError(e); } };
  const test = (h: Hook) => act(async () => { const j = await API.api<{ ok: boolean; status: number | null; error: string | null }>(`${base}/${h.id}/test`, { method: "POST", json: {} }); if (j.ok) toast(`Ping delivered (${j.status})`); else toastError(new Error(j.error || "The ping failed")); });
  const showLog = async (h: Hook) => { try { const j = await API.api<{ deliveries: Delivery[] }>(`${base}/${h.id}/deliveries`); setLog({ id: h.id, rows: j.deliveries }); } catch (e) { toastError(e); } };
  const toggle = (ev: string) => setPicked((p) => (ev === "*" ? ["*"] : p.includes(ev) ? p.filter((x) => x !== ev) : [...p.filter((x) => x !== "*"), ev]));
  return (
    <div className="tp-card" id="teamWebhooks">
      <h2>Webhooks</h2>
      <p className="ip-hint">Junction POSTs the team's events to these HTTPS endpoints, signed with each webhook's secret (X-Junction-Signature: HMAC-SHA256 of the timestamp, a dot and the body). Failed deliveries are retried with growing pauses; a webhook that keeps failing turns itself off.</p>
      {err ? <p className="tp-none">{err}</p> : !hooks ? <p className="tp-none">Loading...</p> : !hooks.length ? <p className="tp-none">No webhooks yet.</p> : (
        <ul className="tm-members">{hooks.map((h) => (
          <li key={h.id}><Ic name="link" size={16} />
            <div className="ip-main"><b>{h.name || h.url}</b><span className="tm-login">{h.name ? `${h.url} · ` : ""}{h.events.join(", ")}{h.enabled ? "" : ` · off${h.disabledReason ? `: ${h.disabledReason}` : ""}`}{h.lastAt ? ` · last ${h.lastStatus ?? "no answer"} ${ago(h.lastAt)}` : ""}</span></div>
            <button type="button" className="btn" onClick={() => void test(h)}>Send test</button>
            <button type="button" className="btn" onClick={() => void showLog(h)}>Deliveries</button>
            <button type="button" className="btn" onClick={() => void act(() => API.api(`${base}/${h.id}`, { method: "PATCH", json: { enabled: !h.enabled } }))}>{h.enabled ? "Turn off" : "Turn on"}</button>
            <button type="button" className="btn" onClick={() => void act(async () => { const j = await API.api<{ secret: string }>(`${base}/${h.id}`, { method: "PATCH", json: { rotateSecret: true } }); setSecret(j.secret); })}>New secret</button>
            <button type="button" className="ip-x" aria-label="Delete webhook" title="Delete" onClick={() => void act(() => API.api(`${base}/${h.id}`, { method: "DELETE" }))}><Ic name="close" size={14} /></button>
          </li>))}</ul>
      )}
      {secret ? <Reveal label="The webhook's signing secret." value={secret} onClose={() => setSecret("")} /> : null}
      {log ? (
        <div className="tm-log"><div className="tm-cardhead"><h3 className="ip-h2">Deliveries</h3><button type="button" className="btn tm-ghost" onClick={() => setLog(null)}>Close</button></div>
          {!log.rows.length ? <p className="tp-none">Nothing sent yet.</p> : <table className="tm-table"><tbody>{log.rows.map((d) => (
            <tr key={d.id}><td className="tm-when" title={new Date(d.createdAt).toLocaleString()}>{ago(d.createdAt)}</td><td><code>{d.event}</code></td>
              <td>{d.status === "ok" ? "Delivered" : d.status === "dead" ? "Failed" : d.status === "test" ? "Test" : "Retrying"}</td>
              <td>{d.lastStatus ?? ""}{d.attempts > 1 ? ` after ${d.attempts} tries` : ""}</td><td className="tm-target">{d.lastError || ""}</td>
              <td><button type="button" className="btn tm-ghost" onClick={() => void act(() => API.api(`${base}/${log.id}/deliveries/${d.id}/redeliver`, { method: "POST", json: {} }).then(() => toast("Sent again")))}>Redeliver</button></td></tr>
          ))}</tbody></table>}</div>
      ) : null}
      <h3 className="ip-h2">Add a webhook</h3>
      <div className="ip-row"><input type="text" placeholder="https://example.com/junction" value={url} onChange={(e) => setUrl(e.target.value)} />
        <input type="text" placeholder="Name (optional)" value={name} maxLength={80} onChange={(e) => setName(e.target.value)} />
        <button type="button" className="btn primary" disabled={busy || !url.trim() || !picked.length} onClick={() => void add()}>Add</button></div>
      <div className="tm-events">{events.map((ev) => (
        <label key={ev} className="tm-event"><input type="checkbox" checked={picked.includes(ev)} onChange={() => toggle(ev)} />{ev === "*" ? "Everything" : ev}</label>))}</div>
    </div>
  );
}

const SCOPE_LABEL = { read: "Read: views team projects", write: "Write: edits and makes team projects", admin: "Admin: manages the team and its projects" };

function TokensCard({ team }: { team: Team }) {
  const [tokens, setTokens] = useState<ApiToken[] | null>(null), [err, setErr] = useState(""), [name, setName] = useState(""), [scope, setScope] = useState("read");
  const [days, setDays] = useState("0"), [busy, setBusy] = useState(false), [made, setMade] = useState("");
  const base = `/api/teams/${team.id}/tokens`;
  const load = useCallback(() => API.api<{ tokens: ApiToken[] }>(base).then((j) => { setTokens(j.tokens); setErr(""); }, (e) => setErr(e.message)), [base]);
  useEffect(() => { void load(); }, [load]);
  const create = async () => {
    setBusy(true);
    try { const j = await API.api<{ token: string }>(base, { method: "POST", json: { name, scope, expiresInDays: Number(days) || undefined } }); setMade(j.token); setName(""); await load(); }
    catch (e) { toastError(e); }
    setBusy(false);
  };
  const revoke = async (t: ApiToken) => { try { await API.api(`${base}/${t.id}`, { method: "DELETE" }); toast(`${t.name} revoked`); await load(); } catch (e) { toastError(e); } };
  const scopes = (team.myRole === "owner" ? ["read", "write", "admin"] : ["read", "write"]) as (keyof typeof SCOPE_LABEL)[];
  return (
    <div className="tp-card" id="teamTokens">
      <h2>API tokens</h2>
      <p className="ip-hint">A token lets a script, CI job or another service use the Junction API (and MCP) as a bot of this team: it reaches the team's projects and nothing else. Send it as <code>Authorization: Bearer jt_…</code>.</p>
      {err ? <p className="tp-none">{err}</p> : !tokens ? <p className="tp-none">Loading...</p> : !tokens.length ? <p className="tp-none">No tokens yet.</p> : (
        <ul className="tm-members">{tokens.map((t) => (
          <li key={t.id} className={t.revokedAt || t.expired ? "tm-dim" : ""}><Ic name="lock" size={16} />
            <div className="ip-main"><b>{t.name}</b><span className="tm-login"><code>{t.prefix}…</code> · {t.scope} · made by {t.createdBy || "someone"} {ago(t.createdAt)}
              {t.expiresAt ? ` · ${t.expired ? "expired" : "expires"} ${date(t.expiresAt)}` : ""} · {t.lastUsedAt ? `used ${ago(t.lastUsedAt)}` : "never used"}{t.revokedAt ? ` · revoked ${ago(t.revokedAt)}` : ""}</span></div>
            {!t.revokedAt && (t.scope !== "admin" || team.myRole === "owner") ? <button type="button" className="btn tm-danger" onClick={() => void revoke(t)}>Revoke</button> : null}
          </li>))}</ul>
      )}
      {made ? <Reveal label="The new token." value={made} onClose={() => setMade("")} /> : null}
      <h3 className="ip-h2">New token</h3>
      <div className="ip-row"><input type="text" placeholder="What it is for (CI, PLM sync)" value={name} maxLength={64} onChange={(e) => setName(e.target.value)} />
        <Select value={scope} onChange={setScope} options={scopes.map((s) => ({ value: s, label: SCOPE_LABEL[s] }))} />
        <Select value={days} onChange={setDays} options={[{ value: "0", label: "No expiry" }, { value: "30", label: "30 days" }, { value: "90", label: "90 days" }, { value: "365", label: "1 year" }]} />
        <button type="button" className="btn primary" disabled={busy || !name.trim()} onClick={() => void create()}>Create</button></div>
    </div>
  );
}

function TeamView({ id, me }: { id: string; me: User | null }) {
  const [team, setTeam] = useState<Team | null>(null), [err, setErr] = useState(""), [name, setName] = useState(""), [memberRole, setMemberRole] = useState("editor");
  const [domain, setDomain] = useState(""), [confirm, setConfirm] = useState<null | { kind: "delete" } | { kind: "remove"; id: number; login: string }>(null);
  const [enterprise, setEe] = useState<{ enabled: boolean; admin?: boolean; adminUrl?: string } | null>(null);
  useEffect(() => { API.api<{ enabled: boolean; admin?: boolean; adminUrl?: string }>("/api/enterprise").then(setEe, () => setEe(null)); }, []);
  const load = useCallback(() => API.api<Team>(`/api/teams/${id}`).then((t) => { setTeam(t); setName(t.name); setMemberRole(t.memberRole); setDomain(t.joinDomain); setErr(""); }, (e) => setErr(e.message)), [id]);
  useEffect(() => { void load(); }, [load]);
  if (err) return <div className="ip"><button type="button" className="btn ip-back" onClick={() => go("/teams")}><Ic name="chevron" size={14} />All teams</button><p className="tp-none">{err}</p></div>;
  if (!team) return <div className="ip"><p className="tp-none">Loading...</p></div>;
  const admin = manages(team.myRole), owner = team.myRole === "owner";
  const setRole = async (user: number, role: string) => { try { await API.api(`/api/teams/${id}/members/${user}`, { method: "PATCH", json: { role } }); await load(); } catch (e) { toastError(e); } };
  const saveSettings = async () => {
    try { await API.api(`/api/teams/${id}`, { method: "PATCH", json: { name, memberRole, joinDomain: domain } }); toast("Saved"); await load(); } catch (e) { toastError(e); }
  };
  const revoke = async (token: string) => { try { await API.api(`/api/teams/${id}/invites/${token}`, { method: "DELETE" }); await load(); } catch (e) { toastError(e); } };
  const removeProject = async (pid: string) => { try { await API.api(`/api/projects/${pid}/team`, { method: "PUT", json: { teamId: null } }); await load(); } catch (e) { toastError(e); } };
  return (
    <div className="ip tm">
      <button type="button" className="btn ip-back" onClick={() => go("/teams")}><Ic name="chevron" size={14} />All teams</button>
      <h1>{team.name}</h1>
      <div className="ip-meta"><span className="ip-status">{planName(team.billing)}</span><span>You are {ROLE_LABEL[team.myRole].toLowerCase()}</span><span>Made {ago(team.createdAt)}</span>
        {enterprise?.enabled && enterprise.admin ? <a className="tm-enterprise" href={enterprise.adminUrl || "/enterprise/admin"}>Enterprise admin</a> : null}</div>

      <div className="tp-card" id="teamMembers">
        <h2>Members ({team.members.length})</h2>
        <ul className="tm-members">
          {team.members.map((m) => (
            <li key={m.id}>
              <Avatar login={m.login} url={m.avatarUrl} size={24} />
              <div className="ip-main"><b>{m.name || m.login}</b>{m.name && m.name !== m.login ? <span className="tm-login">{m.login}</span> : null}</div>
              {admin && (owner || m.role !== "owner") ? (
                <Select value={m.role} onChange={(v) => void setRole(m.id, v)} options={(owner ? ["owner", "admin", "member", "guest"] : ["admin", "member", "guest"]).map((r) => ({ value: r, label: ROLE_LABEL[r as Role] }))} />
              ) : <span className="tm-role" title={ROLE_HINT[m.role]}>{ROLE_LABEL[m.role]}</span>}
              {(admin && (owner || m.role !== "owner")) || m.login === me?.login ? (
                <button type="button" className="ip-x" aria-label={m.login === me?.login ? "Leave team" : `Remove ${m.login}`} title={m.login === me?.login ? "Leave team" : "Remove"} onClick={() => setConfirm({ kind: "remove", id: m.id, login: m.login })}><Ic name="close" size={14} /></button>
              ) : null}
            </li>
          ))}
        </ul>
        {admin ? <><h3 className="ip-h2">Invite people</h3><InviteBox team={team} onDone={() => void load()} />
          {team.invites.length ? <ul className="tm-members tm-pending">{team.invites.map((i) => (
            <li key={i.token}><Ic name="link" size={16} /><div className="ip-main"><b>{i.invitee || "Anyone with the link"}</b><span className="tm-login">{ROLE_LABEL[i.role]}, expires {date(i.expiresAt)}</span></div>
              <button type="button" className="btn" onClick={() => copyText(i.url, "Invite link copied")}>Copy link</button>
              <button type="button" className="ip-x" aria-label="Revoke invite" title="Revoke" onClick={() => void revoke(i.token)}><Ic name="close" size={14} /></button></li>
          ))}</ul> : null}</> : null}
      </div>

      <div className="tp-card" id="teamProjects">
        <h2>Projects ({team.projects.length})</h2>
        {team.projects.length ? <ul className="tm-members">{team.projects.map((p) => (
          <li key={p.id}><Ic name="grid" size={16} /><div className="ip-main"><a href={`/p/${p.id}`}><b>{p.name}</b></a><span className="tm-login">{p.owner}</span></div>
            {admin ? <button type="button" className="btn" onClick={() => void removeProject(p.id)}>Take out of team</button> : null}</li>
        ))}</ul> : <p className="tp-none">No projects yet. Use "Move to team..." on a project's menu to add one.</p>}
      </div>

      <PlanCard team={team} onChange={() => void load()} />

      {admin ? <>
        <div className="tp-card" id="teamSettings">
          <h2>Settings</h2>
          <label className="ip-field">Name<input type="text" value={name} maxLength={80} onChange={(e) => setName(e.target.value)} /></label>
          <label className="ip-field">Members open team projects as
            <Select value={memberRole} onChange={setMemberRole} options={[{ value: "editor", label: "Editor" }, { value: "commenter", label: "Commenter" }, { value: "viewer", label: "Viewer" }]} /></label>
          <label className="ip-field">Anyone signed in with an email at this domain may join as a member
            <input type="text" value={domain} placeholder="acme.com (leave empty to turn off)" onChange={(e) => setDomain(e.target.value)} /></label>
          <div className="tm-plan-acts"><button type="button" className="btn primary" onClick={() => void saveSettings()}>Save</button>
            {owner ? <button type="button" className="btn tm-danger" onClick={() => setConfirm({ kind: "delete" })}>Delete team…</button> : null}</div>
        </div>
        {team.billing.features.audit ? <AuditCard team={team} />
          : <div className="tp-card"><h2>Audit log</h2><p className="tp-none">See who joined, left, changed roles and moved projects over the last 30 days. It comes with the Team plan.</p></div>}
        {team.billing.features.webhooks ? <WebhooksCard team={team} />
          : <div className="tp-card" id="teamWebhooks"><h2>Webhooks</h2><p className="tp-none">Send the team's events (projects, releases, members, comments) to your own services, signed and retried. It comes with the Enterprise plan.</p></div>}
        {team.billing.features.apiTokens ? <TokensCard team={team} />
          : <div className="tp-card" id="teamTokens"><h2>API tokens</h2><p className="tp-none">Tokens for scripts and CI that reach only this team's projects. They come with the Enterprise plan.</p></div>}
      </> : null}

      {confirm?.kind === "delete" ? <Confirm title={`Delete ${team.name}?`} body="Its projects go back to their owners and nobody loses a file. Members lose access that came only from the team." action="Delete team" danger
        onClose={() => setConfirm(null)} onConfirm={async () => { await API.api(`/api/teams/${id}`, { method: "DELETE" }); go("/teams"); }} /> : null}
      {confirm?.kind === "remove" ? <Confirm title={confirm.login === me?.login ? "Leave this team?" : `Remove ${confirm.login}?`} body="They lose access that came only from the team. Projects they own stay theirs." action={confirm.login === me?.login ? "Leave" : "Remove"} danger
        onClose={() => setConfirm(null)} onConfirm={async () => {
          await API.api(`/api/teams/${id}/members/${confirm.id}`, { method: "DELETE" }); if (confirm.login === me?.login) go("/teams"); else await load();
        }} /> : null}
    </div>
  );
}

function JoinView({ token, me }: { token: string; me: User | null }) {
  const [busy, setBusy] = useState(false), [err, setErr] = useState("");
  if (!me) return <div className="ip tm"><h1>Join a team</h1><p>Sign in to accept this invite.</p><a className="btn primary" href={API.loginUrl(location.pathname)}>Sign in</a></div>;
  const join = async () => {
    setBusy(true);
    try { const j = await API.api<{ teamId: string; name: string }>(`/api/teams/join/${token}`, { method: "POST" }); toast(`You joined ${j.name}`); go(`/teams/${j.teamId}`); }
    catch (e) { setErr((e as Error).message); setBusy(false); }
  };
  return (
    <div className="ip tm"><h1>Join a team</h1>
      <p>You were invited to a team on Junction. Joining shows you its projects with the role the invite gives.</p>
      {err ? <p className="tp-none">{err}</p> : null}
      <button type="button" className="btn primary" disabled={busy} onClick={() => void join()}>Accept invite</button>
    </div>
  );
}

export function TeamsPage({ me, tick }: { me: User | null; tick: number }) {
  const path = location.pathname.replace(/\/+$/, "");
  const join = path.match(/^\/teams\/join\/([A-Za-z0-9_-]+)$/);
  if (join) return <JoinView token={join[1]} me={me} />;
  if (!me) return <div className="ip tm"><h1>Teams</h1><p>Sign in to see your teams.</p><a className="btn primary" href={API.loginUrl(location.pathname)}>Sign in</a></div>;
  const one = path.match(/^\/teams\/([0-9a-f-]{36})$/i);
  return one ? <TeamView key={one[1] + tick} id={one[1]} me={me} /> : <TeamList tick={tick} />;
}

/** The project menu's "Move to team…": pick one of the person's teams, or none. */
export function MoveToTeam({ projectId, name, current, onClose, onMoved }: { projectId: string; name: string; current: string | null; onClose: () => void; onMoved: () => void }) {
  const [teams, setTeams] = useState<TeamRow[] | null>(null), [pick, setPick] = useState(current || ""), [busy, setBusy] = useState(false);
  useEffect(() => { API.api<{ teams: TeamRow[] }>("/api/teams").then((j) => setTeams(j.teams.filter((t) => t.role !== "guest")), (e) => { toastError(e); onClose(); }); }, [onClose]);
  const save = async () => {
    setBusy(true);
    try { await API.api(`/api/projects/${projectId}/team`, { method: "PUT", json: { teamId: pick || null } }); toast(pick ? "Moved to the team" : "Taken out of the team"); onMoved(); onClose(); }
    catch (e) { toastError(e); setBusy(false); }
  };
  return (
    <Modal title={`Move “${name}” to a team`} onClose={onClose} busy={busy}
      footer={<><button type="button" className="btn" onClick={onClose}>Cancel</button><button type="button" className="btn primary" disabled={busy || !teams || pick === (current || "")} onClick={() => void save()}>Move</button></>}>
      {!teams ? <p className="tp-none">Loading...</p> : !teams.length ? <p className="tp-none">You are not in a team yet. <a href="/teams" onClick={(e) => { e.preventDefault(); onClose(); go("/teams"); }}>Make one</a>.</p> : <>
        <label className="ip-field">Team<Select value={pick} onChange={setPick} options={[{ value: "", label: "No team (only the people it is shared with)" }, ...teams.map((t) => ({ value: t.id, label: t.name }))]} /></label>
        <p className="ip-hint">Team members open it with the team's role. You stay its owner, and team admins can manage it.</p>
      </>}
    </Modal>
  );
}
