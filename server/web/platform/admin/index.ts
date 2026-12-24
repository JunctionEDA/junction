// The administrators' dashboard (/admin, static/admin.html).  It reads /api/admin/stats
// (server/src/admin.rs) and draws it: headline numbers, per-day charts for the last 30 or
// 90 days, and short ranked lists.  Every colour comes from the theme tokens.

import { createSelect } from "../../shared/components/kselect";   // <k-select>, the themed drop-down used in place of <select>

type Day = [string, number];
type Pair = [string, number];
interface Person { login: string; name?: string | null; avatarUrl?: string | null; at?: string; edits?: number; projects?: number }
interface Stats {
  generatedAt: string; days: number;
  users: { total: number; new1d: number; new7d: number; new30d: number; withEmail: number; before: number; signups: Day[]; recent: Person[] };
  activity: { dau: number; wau: number; mau: number; liveUsers: number; liveProjects: number; openDocsHere: number; daily: Day[]; hours30d: number; clients30d: Pair[]; topEditors30d: Person[] };
  projects: { total: number; public: number; private: number; trashed: number; branches: number; new30d: number; owners: number; created: Day[]; documents: Pair[] };
  collaboration: { edits30d: number; multiplayerProjects30d: number; sharedProjects: number; pendingInvites: number; activeLinks: number; threads: number; openThreads: number; comments30d: number; versions: number; versions30d: number; edits: Day[] };
  ai: { requests30d: number; inputTokens30d: number; outputTokens30d: number; users30d: number; ownKeys: number; mcpUsers: number; mcpGrantsUsed30d: number; mcpChanges30d: number; mcpUndone30d: number; requests: Day[]; mcpClients: Pair[] };
  integrations: { githubProjects: number; githubUsers: number; githubAppUsers: number; registryPlugins: number; openPluginReports: number; wakatimeUsers: number };
  storage: { files: Files; databaseBytes: number; tables: { name: string; bytes: number; rows: number }[]; snapshots: number; snapshotDocs: number };
  crashes?: Crashes;
}

// Desktop crash reports (server/src/crash_reports.rs, common/crash_log.cpp): one row per bug.
interface CrashBug { bug: string; kind: string; fatal: boolean; message: string; program: string; reports: number; lastWeek: number; firstSeen: string; lastSeen: string;
  latest: number; versions: string[]; systems: string[]; status: string; note: string; fixedIn: string }
interface Crashes { bugs: CrashBug[]; reports: number; reportsLastWeek: number; distinctBugs: number }

const app = document.getElementById("app") as HTMLElement;
const tip = document.getElementById("tip") as HTMLElement;
const stamp = document.getElementById("stamp") as HTMLElement;
let range = 30;
let data: Stats | null = null;
try { if (localStorage.getItem("admin.range") === "90") range = 90; } catch { /* no storage */ }

type Files = { waiting: number; moved: number; blobs: number; deltas: number; storedBytes: number; fileBytes: number; running: boolean };

// ---- formatting ----
const nf = new Intl.NumberFormat();
const num = (n: number): string => nf.format(Math.round(n));
function compact(n: number): string {
  if (n < 10000) return num(n);
  return new Intl.NumberFormat(undefined, { notation: "compact", maximumFractionDigits: 1 }).format(n);
}
function bytes(n: number): string {
  const u = ["B", "KB", "MB", "GB", "TB"]; let i = 0;
  while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
  return `${n >= 100 || i === 0 ? Math.round(n) : n.toFixed(1)} ${u[i]}`;
}
const pct = (a: number, b: number): string => (b > 0 ? `${Math.round((a / b) * 100)}%` : "–");
function day(s: string, long = false): string {
  const d = new Date(s + "T00:00:00Z");
  return d.toLocaleDateString(undefined, { month: "short", day: "numeric", ...(long ? { year: "numeric" } : {}), timeZone: "UTC" });
}
function ago(iso: string): string {
  const s = (Date.now() - Date.parse(iso)) / 1000;
  if (s < 90) return "just now";
  if (s < 5400) return `${Math.round(s / 60)} min ago`;
  if (s < 129600) return `${Math.round(s / 3600)} h ago`;
  if (s < 86400 * 45) return `${Math.round(s / 86400)} days ago`;
  return new Date(iso).toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" });
}
const sum = (d: Day[]): number => d.reduce((a, [, n]) => a + n, 0);
const DOC_NAMES: Record<string, string> = { sch: "Schematics", pcb: "Boards", kicad_sch: "Schematics", kicad_pcb: "Boards", schematic: "Schematics", board: "Boards", pro: "Project files", kicad_pro: "Project files",
  footprint: "Footprints", kicad_mod: "Footprints", symbol_lib: "Symbol libraries", kicad_sym: "Symbol libraries", kicad_symbol_lib: "Symbol libraries", lib_table: "Library tables",
  kicad_wks: "Drawing sheets", wks: "Drawing sheets", kicad_dru: "Design rules", dru: "Design rules", kicad_prl: "Local settings", text: "Text files", other: "Other files" };

// ---- tiny DOM helper ----
type Kids = (Node | string | null | undefined | false)[];
function h(tag: string, attrs: Record<string, string> = {}, ...kids: Kids): HTMLElement {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
  for (const k of kids) if (k !== null && k !== undefined && k !== false) el.append(k);
  return el;
}
const SVG = "http://www.w3.org/2000/svg";
function s(tag: string, attrs: Record<string, string | number>): SVGElement {
  const el = document.createElementNS(SVG, tag);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, String(v));
  return el;
}

// ---- tooltip ----
function showTip(x: number, y: number, label: string, value: string): void {
  tip.replaceChildren(h("span", {}, label), h("b", {}, value));
  tip.style.display = "block";
  const w = tip.offsetWidth;
  tip.style.left = `${Math.max(8, Math.min(window.innerWidth - w - 8, x - w / 2))}px`;
  tip.style.top = `${Math.max(8, y - tip.offsetHeight - 10)}px`;
}
const hideTip = (): void => { tip.style.display = "none"; };

// ---- charts ----
const W = 600, H = 150;

/** One series per day as thin bars, with a hover tooltip on each day. */
function bars(name: string, series: Day[], unit: string, peak = false): HTMLElement {
  const d = series.slice(-range);
  const max = Math.max(1, ...d.map(([, n]) => n));
  const svg = s("svg", { viewBox: `0 0 ${W} ${H}`, preserveAspectRatio: "none", role: "img", "aria-label": `${name}, last ${range} days` }) as SVGSVGElement;
  for (const f of [0.5, 1]) svg.append(s("line", { class: "grid", x1: 0, x2: W, y1: H - (H - 4) * f, y2: H - (H - 4) * f, "vector-effect": "non-scaling-stroke" }));
  const slot = W / d.length, bw = Math.max(1, slot - 2);
  const rects: SVGElement[] = [];
  d.forEach(([, n], i) => {
    const bh = n > 0 ? Math.max(2, (n / max) * (H - 4)) : 0;
    const r = s("rect", { class: "bar", x: i * slot + (slot - bw) / 2, y: H - bh, width: bw, height: bh, rx: Math.min(2, bw / 2) });
    rects.push(r); svg.append(r);
  });
  svg.append(s("line", { class: "grid", x1: 0, x2: W, y1: H, y2: H, "vector-effect": "non-scaling-stroke" }));
  const pick = (e: PointerEvent): void => {
    const box = svg.getBoundingClientRect();
    const i = Math.max(0, Math.min(d.length - 1, Math.floor(((e.clientX - box.left) / box.width) * d.length)));
    rects.forEach((r, j) => r.classList.toggle("hot", j === i));
    showTip(box.left + ((i + 0.5) / d.length) * box.width, box.top + box.height * (1 - d[i][1] / max), day(d[i][0], true), `${num(d[i][1])} ${unit}`);
  };
  svg.addEventListener("pointermove", pick);
  svg.addEventListener("pointerleave", () => { rects.forEach((r) => r.classList.remove("hot")); hideTip(); });
  return chartFrame(name, peak ? `peak ${num(Math.max(0, ...d.map(([, n]) => n)))} ${unit} in a day` : `${num(sum(d))} ${unit} in ${range} days`, svg, max, d);
}

/** A running total as a line, for the count of people over time. */
function line(name: string, series: Day[], start: number, unit: string): HTMLElement {
  let acc = start;
  const all = series.map(([dd, n]) => [dd, (acc += n)] as Day);
  const d = all.slice(-range);
  const lo = Math.min(...d.map(([, n]) => n)), hi = Math.max(...d.map(([, n]) => n));
  const min = Math.max(0, lo - Math.max(1, (hi - lo) * 0.15)), max = Math.max(hi, min + 1);
  const x = (i: number): number => (d.length < 2 ? W / 2 : (i / (d.length - 1)) * W);
  const y = (n: number): number => H - 4 - ((n - min) / (max - min)) * (H - 12);
  const svg = s("svg", { viewBox: `0 0 ${W} ${H}`, preserveAspectRatio: "none", role: "img", "aria-label": `${name}, last ${range} days` }) as SVGSVGElement;
  for (const f of [0.5, 1]) svg.append(s("line", { class: "grid", x1: 0, x2: W, y1: H - (H - 4) * f, y2: H - (H - 4) * f, "vector-effect": "non-scaling-stroke" }));
  const pts = d.map(([, n], i) => `${x(i).toFixed(1)},${y(n).toFixed(1)}`).join(" ");
  svg.append(s("polygon", { class: "area", points: `0,${H} ${pts} ${W},${H}` }));
  svg.append(s("polyline", { class: "line", points: pts, "vector-effect": "non-scaling-stroke" }));
  svg.append(s("line", { class: "grid", x1: 0, x2: W, y1: H, y2: H, "vector-effect": "non-scaling-stroke" }));
  const cross = s("line", { class: "cross", y1: 0, y2: H, x1: -10, x2: -10, "vector-effect": "non-scaling-stroke" });
  svg.append(cross);
  svg.addEventListener("pointermove", (e: PointerEvent) => {
    const box = svg.getBoundingClientRect();
    const i = Math.max(0, Math.min(d.length - 1, Math.round(((e.clientX - box.left) / box.width) * (d.length - 1))));
    cross.setAttribute("x1", String(x(i))); cross.setAttribute("x2", String(x(i)));
    showTip(box.left + (x(i) / W) * box.width, box.top + (y(d[i][1]) / H) * box.height, day(d[i][0], true), `${num(d[i][1])} ${unit}`);
  });
  svg.addEventListener("pointerleave", () => { cross.setAttribute("x1", "-10"); cross.setAttribute("x2", "-10"); hideTip(); });
  const grew = d.length ? d[d.length - 1][1] - (d[0][1] - (series.slice(-range)[0]?.[1] ?? 0)) : 0;
  return chartFrame(name, `+${num(grew)} in ${range} days`, svg, max, d);
}

function chartFrame(name: string, sub: string, svg: SVGElement, max: number, d: Day[]): HTMLElement {
  return h("div", { class: "chart" },
    h("p", { class: "name" }, h("b", {}, name), ` · ${sub}`),
    h("div", { style: "position:relative" }, svg, h("span", { class: "ymax" }, compact(max))),
    h("div", { class: "axis" }, h("span", {}, d.length ? day(d[0][0]) : ""), h("span", {}, "Today")));
}

// ---- building blocks ----
function tile(label: string, value: string, sub: string, live = false): HTMLElement {
  return h("div", { class: "tile" }, h("span", { class: "label" }, label),
    h("span", { class: "v" }, live ? h("i", { class: "live", "aria-hidden": "true" }) : null, value),
    h("span", { class: "sub" }, sub));
}
function facts(items: [string, string][]): HTMLElement {
  return h("div", { class: "facts" }, ...items.map(([v, k]) => h("div", {}, h("b", {}, v), h("span", {}, k))));
}
function box(title: string, aside: string, ...kids: Kids): HTMLElement {
  return h("section", { class: "box" }, h("h2", {}, title, h("span", { class: "sp" }), aside ? h("small", {}, aside) : null), h("div", { class: "in" }, ...kids));
}
function ranked(items: Pair[], fmt: (n: number) => string, empty: string): HTMLElement {
  if (!items.length) return h("p", { class: "empty" }, empty);
  const max = Math.max(1, ...items.map(([, n]) => n));
  return h("div", { class: "rows" }, ...items.map(([k, n]) => h("div", { class: "row" },
    h("span", { class: "k", title: k }, k), h("span", { class: "n" }, fmt(n)),
    h("span", { class: "meter" }, h("i", { style: `width:${Math.max(2, (n / max) * 100)}%` })))));
}
function split(parts: [string, number][]): HTMLElement {
  const total = parts.reduce((a, [, n]) => a + n, 0);
  return h("div", {},
    h("div", { class: "split", role: "img", "aria-label": parts.map(([k, n]) => `${k} ${n}`).join(", ") },
      ...parts.map(([, n]) => h("i", { style: `flex:${total ? n : 1} 1 0` }))),
    h("div", { class: "legend" }, ...parts.map(([k, n], i) => h("span", {},
      h("i", { style: `background:var(${["--ink", "--ink-3", "--line-2"][i]})` }), `${k} ${num(n)} (${pct(n, total)})`))));
}
function avatar(p: Person): HTMLElement {
  return p.avatarUrl ? h("img", { src: p.avatarUrl + (p.avatarUrl.includes("?") ? "&" : "?") + "s=40", alt: "", loading: "lazy" }) : h("span", { class: "ph" });
}
function people(rows: Person[], cols: [string, (p: Person) => string][], empty: string): HTMLElement {
  if (!rows.length) return h("p", { class: "empty" }, empty);
  return h("table", { class: "people" },
    h("thead", {}, h("tr", {}, h("th", {}, "Person"), ...cols.map(([c]) => h("th", { class: "n" }, c)))),
    h("tbody", {}, ...rows.map((p) => h("tr", {},
      h("td", {}, h("a", { href: `https://github.com/${encodeURIComponent(p.login)}`, target: "_blank", rel: "noopener" }, avatar(p), p.login)),
      ...cols.map(([, f]) => h("td", { class: "n" }, f(p)))))));
}

// ---- the page ----
function render(): void {
  if (!data) return;
  const d = data;
  const seg = h("div", { class: "seg", role: "group", "aria-label": "Chart range" },
    ...[30, 90].map((n) => {
      const b = h("button", { type: "button", "aria-pressed": String(range === n) }, `${n} days`);
      if (range === n) b.classList.add("on");
      b.addEventListener("click", () => { range = n; try { localStorage.setItem("admin.range", String(n)); } catch { /* no storage */ } render(); });
      return b;
    }));
  // kinds that share a name (sch / kicad_sch) are one row
  const docSum = new Map<string, number>();
  for (const [t, n] of d.projects.documents) { const k = DOC_NAMES[t] || t; docSum.set(k, (docSum.get(k) || 0) + Number(n)); }
  const docs = [...docSum].sort((a, b) => b[1] - a[1]).map(([k, n]) => [k, n] as Pair);
  const tokens = d.ai.inputTokens30d + d.ai.outputTokens30d;

  app.replaceChildren(
    h("div", { class: "top" },
      h("div", {}, h("h1", {}, "Admin dashboard"), h("p", {}, "Everyone on this server, what they make and how they work together.")),
      h("span", { class: "sp" }), seg),

    h("div", { class: "tiles" },
      tile("Users", num(d.users.total), `+${num(d.users.new7d)} this week · +${num(d.users.new30d)} in 30 days`),
      tile("Active (30 days)", num(d.activity.mau), `${num(d.activity.wau)} this week · ${num(d.activity.dau)} today`),
      tile("Online now", num(d.activity.liveUsers), `in ${num(d.activity.liveProjects)} project${d.activity.liveProjects === 1 ? "" : "s"}`, d.activity.liveUsers > 0),
      tile("Projects", num(d.projects.total), `${num(d.projects.public)} public · ${num(d.projects.private)} private`),
      tile("Edits (30 days)", compact(d.collaboration.edits30d), `${num(d.collaboration.multiplayerProjects30d)} project${d.collaboration.multiplayerProjects30d === 1 ? "" : "s"} edited together`),
      tile("Design time (30 days)", `${num(d.activity.hours30d)} h`, `${(d.activity.mau ? d.activity.hours30d / d.activity.mau : 0).toFixed(1)} h per active person`),
      tile("AI requests (30 days)", num(d.ai.requests30d), `${compact(tokens)} tokens · ${num(d.ai.mcpChanges30d)} MCP edits`),
      tile("Database", bytes(d.storage.databaseBytes), `${num(d.storage.snapshots)} file snapshots`)),

    h("div", { class: "grid2" },
      box("People", `${pct(d.activity.mau, d.users.total)} active in 30 days`,
        line("Users", d.users.signups, d.users.before, "users"),
        h("div", { style: "height:14px" }),
        bars("Sign-ups", d.users.signups, "sign-ups")),
      box("Activity", `${num(d.activity.openDocsHere)} document${d.activity.openDocsHere === 1 ? "" : "s"} open on this server`,
        bars("Active people", d.activity.daily, "people", true),
        h("div", { style: "height:14px" }),
        facts([[num(d.activity.dau), "today"], [num(d.activity.wau), "this week"], [num(d.activity.mau), "in 30 days"], [d.activity.wau ? (d.activity.dau / d.activity.wau).toFixed(2) : "–", "daily / weekly"]]),
        h("p", { class: "label" }, "Editors used (people, 30 days)"),
        ranked(d.activity.clients30d.map(([c, n]) => [c === "web" ? "Browser" : c === "desktop" ? "Desktop app" : c, n]), num, "No editor heartbeats yet."))),

    h("div", { class: "grid2" },
      box("Projects", `${num(d.projects.owners)} people own one`,
        split([["Public", d.projects.public], ["Private", d.projects.private]]),
        h("div", { style: "height:12px" }),
        facts([[num(d.projects.new30d), "new in 30 days"], [num(d.projects.branches), "branches"], [num(d.projects.trashed), "in Trash"], [d.projects.owners ? (d.projects.total / d.projects.owners).toFixed(1) : "–", "per owner"]]),
        bars("Projects created", d.projects.created, "projects"),
        h("div", { style: "height:14px" }),
        h("p", { class: "label" }, "Documents"),
        ranked(docs, num, "No documents yet.")),
      box("Working together", "",
        bars("Edits", d.collaboration.edits, "edits"),
        h("div", { style: "height:14px" }),
        facts([
          [num(d.collaboration.sharedProjects), "shared projects"], [num(d.collaboration.multiplayerProjects30d), "edited by 2+ people (30 days)"],
          [num(d.collaboration.activeLinks), "live share links"], [num(d.collaboration.pendingInvites), "invites waiting"],
          [num(d.collaboration.threads), "comment threads"], [num(d.collaboration.openThreads), "still open"],
          [num(d.collaboration.comments30d), "comments (30 days)"], [num(d.collaboration.versions), `named versions (${num(d.collaboration.versions30d)} in 30 days)`],
        ]))),

    h("div", { class: "grid2" },
      box("AI and MCP", "",
        bars("Assistant requests", d.ai.requests, "requests"),
        h("div", { style: "height:14px" }),
        facts([
          [num(d.ai.users30d), "assistant users (30 days)"], [compact(d.ai.inputTokens30d), "input tokens"],
          [compact(d.ai.outputTokens30d), "output tokens"], [num(d.ai.ownKeys), "use their own key"],
          [num(d.ai.mcpUsers), "connected an MCP app"], [num(d.ai.mcpGrantsUsed30d), "connections used (30 days)"],
          [num(d.ai.mcpChanges30d), "MCP edits (30 days)"], [pct(d.ai.mcpUndone30d, d.ai.mcpChanges30d), "of them undone"],
        ]),
        h("p", { class: "label" }, "MCP apps (people)"),
        ranked(d.ai.mcpClients, num, "Nobody has connected an MCP app yet.")),
      box("Integrations", "",
        facts([
          [num(d.integrations.githubProjects), "projects synced with GitHub"], [num(d.integrations.githubUsers), "people connected GitHub"],
          [num(d.integrations.githubAppUsers), "through the GitHub App"], [num(d.integrations.wakatimeUsers), "send time to WakaTime"],
          [num(d.integrations.registryPlugins), "plugins in the registry"], [num(d.integrations.openPluginReports), "open plugin reports"],
        ]),
        d.integrations.openPluginReports ? h("p", { class: "note" }, "Plugin reports are handled from the editor's Plugin Manager.") : null)),

    h("div", { class: "grid2" },
      box("Most active (30 days)", "by edits",
        people(d.activity.topEditors30d, [["Edits", (p) => num(p.edits || 0)], ["Projects", (p) => num(p.projects || 0)]], "No edits in the last 30 days.")),
      box("Newest people", "",
        people(d.users.recent, [["Joined", (p) => (p.at ? ago(p.at) : "")]], "Nobody has signed up yet."))),

    emailBox(),

    crashBox(d.crashes),

    box("Storage", `${bytes(d.storage.databaseBytes)} in the database`,
      ranked(d.storage.tables.map((t) => [`${t.name} · ${compact(t.rows)} rows`, t.bytes] as Pair), bytes, "No tables."),
      h("p", { class: "note" }, `${num(d.storage.snapshots)} snapshots across ${num(d.storage.snapshotDocs)} documents. Row counts are Postgres statistics and can lag.`),
      filesRow(d.storage.files)),
  );
  stamp.textContent = `Updated ${new Date(d.generatedAt).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" })}`;
}

// ---- email addresses (src/email_routing.rs, Cloudflare Email Routing) ----
interface EmailRoute { id: string; address: string; name: string; enabled: boolean; action: string; forwardTo: string[] }
interface EmailState { configured: boolean; domain: string; enabled?: boolean; status?: string; routes?: EmailRoute[];
  catchAll?: { enabled: boolean; action: string; forwardTo: string[] }; destinations?: { id: string; email: string; verified: boolean }[] }
let email: EmailState | null = null;
let emailError = "";
let emailNote = "";
const emailEl = h("section", { class: "box", id: "email" });

async function emailCall(method: string, path: string, body?: unknown): Promise<any> {
  const r = await fetch(`/api/admin/email${path}`, { method, credentials: "same-origin",
    headers: body === undefined ? { Accept: "application/json" } : { Accept: "application/json", "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body) });
  let j: any = null; try { j = await r.json(); } catch { /* empty */ }
  if (!r.ok) throw new Error(j && j.message ? String(j.message) : `The server answered ${r.status}.`);
  return j;
}
async function loadEmail(): Promise<void> {
  try { email = await emailCall("GET", ""); emailError = ""; } catch (e) { emailError = (e as Error).message; }
  drawEmail();
}
/** Runs an action, then reloads; a failure shows under the box's title. */
async function emailDo(btn: HTMLButtonElement | null, f: () => Promise<any>, note?: (j: any) => string): Promise<void> {
  if (btn) btn.disabled = true;
  try { const j = await f(); emailNote = note ? note(j) : ""; emailError = ""; await loadEmail(); }
  catch (e) { emailError = (e as Error).message; drawEmail(); }
  finally { if (btn) btn.disabled = false; }
}
const unverifiedNote = (inbox: string) => (j: any): string => j && j.inboxVerified === false ? `Cloudflare sent a verification link to ${inbox}. Mail is forwarded once it is clicked.` : "";

/** A delete button that asks once more in place (no browser dialog). */
function confirmButton(label: string, run: (b: HTMLButtonElement) => void): HTMLButtonElement {
  const b = h("button", { class: "btn sm ghost", type: "button" }, label) as HTMLButtonElement;
  let armed = false; let t = 0;
  b.addEventListener("click", () => {
    if (!armed) { armed = true; b.textContent = "Delete?"; b.classList.add("danger"); t = window.setTimeout(() => { armed = false; b.textContent = label; b.classList.remove("danger"); }, 3000); return; }
    window.clearTimeout(t); run(b);
  });
  return b;
}
function sw(on: boolean, label: string, flip: (b: HTMLButtonElement) => void): HTMLButtonElement {
  const b = h("button", { class: "btn sm ghost", type: "button", role: "switch", "aria-checked": String(on), title: label, "aria-label": label },
    h("i", { class: on ? "switch on" : "switch" })) as HTMLButtonElement;
  b.addEventListener("click", () => flip(b));
  return b;
}

function drawEmail(): void {
  const e = email;
  const kids: Kids = [];
  if (emailError) kids.push(h("p", { class: "note", style: "color:var(--err)" }, emailError));
  if (emailNote) kids.push(h("p", { class: "note" }, emailNote));
  if (!e) {
    if (!emailError) kids.push(h("p", { class: "empty" }, "Loading…"));
  } else if (!e.configured) {
    kids.push(h("p", {}, `Addresses at @${e.domain} (hello@, support@, …) forwarded to your own inbox, through Cloudflare Email Routing.`),
      h("p", { class: "note" }, "To turn this on, set KC_CLOUDFLARE_API_TOKEN on the server to a Cloudflare API token with Zone > Email Routing Rules: Edit, Zone > DNS: Edit, Zone > Zone Settings: Edit, Zone > Zone: Read and Account > Email Routing Addresses: Edit. See Docs > Email addresses."));
  } else {
    if (!e.enabled) {
      const on = h("button", { class: "btn primary sm", type: "button" }, "Turn on Email Routing") as HTMLButtonElement;
      on.addEventListener("click", () => void emailDo(on, () => emailCall("POST", "/enable"), () => "Email Routing is on. Cloudflare added its MX and SPF records."));
      kids.push(h("div", { class: "email-warn" }, h("span", {}, `Email Routing is off for ${e.domain}${e.status ? ` (${e.status})` : ""}: no mail is received yet.`), h("span", { class: "sp" }), on));
    }
    const dests = e.destinations || [];
    const verified = new Map(dests.map((d) => [d.email.toLowerCase(), d.verified]));
    const inboxCell = (list: string[]): HTMLElement => h("span", { class: "email-to" }, ...list.map((x) => h("span", {}, x,
      verified.get(x.toLowerCase()) === false ? h("small", { class: "email-pending", title: "Cloudflare mailed this inbox a link; nothing is forwarded until it is clicked." }, " · not verified") : null)));
    const routes = e.routes || [];
    kids.push(routes.length ? h("table", { class: "people email-table" },
      h("thead", {}, h("tr", {}, h("th", {}, "Address"), h("th", {}, "Forwards to"), h("th", { class: "n" }, ""))),
      h("tbody", {}, ...routes.map((r) => h("tr", {},
        h("td", {}, h("b", { class: "email-addr" }, r.address)),
        h("td", {}, r.action === "forward" ? inboxCell(r.forwardTo) : h("span", { class: "empty" }, r.action)),
        h("td", { class: "n" },
          sw(r.enabled, r.enabled ? "On: click to pause" : "Paused: click to turn on", (b) => void emailDo(b, () => emailCall("PATCH", `/routes/${r.id}`, { enabled: !r.enabled }))),
          confirmButton("Delete", (b) => void emailDo(b, () => emailCall("DELETE", `/routes/${r.id}`), () => `${r.address} deleted.`)))))))
      : h("p", { class: "empty" }, `No addresses at @${e.domain} yet.`));

    // new address
    const last = routes.length && routes[routes.length - 1].forwardTo[0] || (dests.find((d) => d.verified) || dests[0] || { email: "" }).email;
    const addr = h("input", { class: "input", placeholder: "hello", "aria-label": "New address", autocomplete: "off", spellcheck: "false" }) as HTMLInputElement;
    const to = h("input", { class: "input", type: "email", placeholder: "you@example.com", "aria-label": "Forward to", value: last }) as HTMLInputElement;
    const add = h("button", { class: "btn primary", type: "submit" }, "Add address") as HTMLButtonElement;
    const form = h("form", { class: "email-form" },
      h("label", {}, h("span", { class: "label" }, "Address"), h("span", { class: "email-at" }, addr, h("span", {}, `@${e.domain}`))),
      h("label", {}, h("span", { class: "label" }, "Forward to"), to), add);
    form.addEventListener("submit", (ev) => {
      ev.preventDefault();
      if (!addr.value.trim() || !to.value.trim()) { (addr.value.trim() ? to : addr).focus(); return; }
      void emailDo(add, () => emailCall("POST", "/routes", { address: addr.value.trim(), forward_to: to.value.trim() }), unverifiedNote(to.value.trim()));
    });
    kids.push(form);

    // catch-all
    const ca = e.catchAll || { enabled: false, action: "drop", forwardTo: [] };
    const caTo = h("input", { class: "input", type: "email", placeholder: "you@example.com", "aria-label": "Catch-all forwards to", value: ca.forwardTo[0] || last }) as HTMLInputElement;
    const caSw = sw(ca.enabled && ca.action === "forward", "Catch-all", (b) => {
      const on = !(ca.enabled && ca.action === "forward");
      void emailDo(b, () => emailCall("PUT", "/catch-all", { enabled: on, forward_to: on ? caTo.value.trim() : undefined }), on ? unverifiedNote(caTo.value.trim()) : undefined);
    });
    kids.push(h("div", { class: "email-catch" }, caSw, h("span", {}, `Every other address @${e.domain} forwards to`), caTo));

    // forwarding inboxes
    if (dests.length) kids.push(h("p", { class: "label", style: "margin-top:14px" }, "Forwarding inboxes"),
      h("div", { class: "rows" }, ...dests.map((d) => h("div", { class: "row" },
        h("span", { class: "k" }, d.email, d.verified ? null : h("small", { class: "email-pending" }, " · waiting for the link in Cloudflare's email")),
        h("span", { class: "n" }, confirmButton("Remove", (b) => void emailDo(b, () => emailCall("DELETE", `/destinations/${d.id}`), () => `${d.email} removed.`)))))));
    kids.push(h("p", { class: "note" }, "Cloudflare receives the mail and forwards it; nothing is stored here. To reply as one of these addresses, add it in your mail app with an SMTP service (Docs > Email addresses). The MCP email_addresses tool does the same as this card."));
  }
  const aside = e && e.configured ? `${(e.routes || []).length} address${(e.routes || []).length === 1 ? "" : "es"} · ${e.enabled ? "receiving" : "off"}` : "";
  emailEl.replaceChildren(h("h2", {}, "Email addresses", h("span", { class: "sp" }), aside ? h("small", {}, aside) : null), h("div", { class: "in" }, ...kids));
}
function emailBox(): HTMLElement { if (!email && !emailError) void loadEmail(); else drawEmail(); return emailEl; }

// ---- desktop crash reports ----
function crashBox(c: Crashes | undefined): HTMLElement {
  if (!c) return box("Desktop crashes", "", h("p", { class: "empty" }, "Crash reports are not available on this server."));
  const open = c.bugs.filter((b) => b.status === "open").length;
  const rows = c.bugs.map((b) => crashRow(b));
  return box("Desktop crashes", `${num(c.reportsLastWeek)} report${c.reportsLastWeek === 1 ? "" : "s"} this week · ${num(c.distinctBugs)} bug${c.distinctBugs === 1 ? "" : "s"} · ${num(open)} open`,
    rows.length ? h("div", { class: "crashes" }, ...rows) : h("p", { class: "empty" }, "No crash reports yet."),
    h("p", { class: "note" }, "Sent by the desktop app on its next start (Preferences > Packages and Updates can turn it off). The MCP crash_reports tool reads them too."));
}
function crashRow(b: CrashBug): HTMLElement {
  const detail = h("pre", { class: "crash-text", hidden: "" });
  const status = createSelect(); status.setAttribute("aria-label", "Status");
  for (const st of ["open", "fixed", "ignored"]) { const o = h("option", { value: st }, st) as HTMLOptionElement; o.selected = b.status === st; status.append(o); }
  status.addEventListener("change", async () => {
    const fixedIn = status.value === "fixed" ? (b.versions.slice().sort().pop() || "") : undefined;
    await fetch(`/api/admin/crash-reports/bugs/${b.bug}`, { method: "PATCH", credentials: "same-origin", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ status: status.value, fixed_in: fixedIn }) });
  });
  const show = h("button", { class: "btn", type: "button" }, "Report") as HTMLButtonElement;
  show.addEventListener("click", async () => {
    if (!detail.hidden) { detail.hidden = true; return; }
    if (!detail.textContent) {
      const r = await fetch(`/api/admin/crash-reports/${b.latest}`, { credentials: "same-origin" });
      detail.textContent = r.ok ? String(((await r.json()) as { report: string }).report) : `Could not load the report (${r.status}).`;
    }
    detail.hidden = false;
  });
  return h("div", { class: "crash" },
    h("div", { class: "crash-head" },
      h("span", { class: "label" }, `${b.fatal ? "crash" : "error"} · ${b.program || "?"}`),
      h("b", { title: b.message }, b.message || b.kind),
      h("span", { class: "sp" }),
      h("span", { class: "n" }, `${num(b.reports)}×`), status, show),
    h("div", { class: "note" }, `${b.versions.join(", ")} · ${b.systems.join(", ")} · last ${ago(b.lastSeen)}${b.note ? ` · ${b.note}` : ""}`),
    detail);
}

// Stored files: identical files are kept once, compressed, and later snapshots as differences.  Files
// written before that are moved over on request; each is checked byte for byte before its old copy goes.
function filesText(f: Files): string {
  const kept = f.moved > 0
    ? `${num(f.moved)} snapshots are ${num(f.blobs)} stored files (${num(f.deltas)} as differences): ${bytes(f.fileBytes)} kept in ${bytes(f.storedBytes)}.`
    : "No snapshot is stored compactly yet.";
  const left = f.waiting > 0 ? ` ${num(f.waiting)} older snapshot${f.waiting === 1 ? " or preview is" : "s and previews are"} still stored whole.` : "";
  return kept + left;
}
function filesRow(f: Files): HTMLElement {
  const text = h("span", {}, filesText(f));
  const row = h("p", { class: "note" }, text);
  let timer = 0;
  const poll = async (): Promise<void> => {
    try {
      const r = await fetch("/api/admin/storage", { credentials: "same-origin" });
      if (!r.ok) return;
      const now = (await r.json()) as Files;
      text.textContent = (now.running ? "Compacting… " : "") + filesText(now);
      if (!now.running) { clearInterval(timer); void load(); }
    } catch { /* next tick */ }
  };
  if (f.waiting > 0 || f.running) {
    const btn = h("button", { class: "btn", type: "button", style: "margin-left:8px" }, "Compact storage") as HTMLButtonElement;
    btn.disabled = f.running;
    btn.addEventListener("click", async () => {
      btn.disabled = true;
      await fetch("/api/admin/storage/compact", { method: "POST", credentials: "same-origin" });
      timer = window.setInterval(() => void poll(), 2000);
    });
    row.append(btn);
    if (f.running) timer = window.setInterval(() => void poll(), 2000);
  }
  return row;
}

async function load(): Promise<void> {
  const btn = document.getElementById("refresh") as HTMLButtonElement;
  btn.disabled = true;
  try {
    const r = await fetch("/api/admin/stats", { credentials: "same-origin", headers: { Accept: "application/json" } });
    if (r.status === 401) { location.href = "/signin?next=/admin"; return; }
    if (!r.ok) {
      let msg = `The server answered ${r.status}.`;
      try { const j = await r.json(); if (j && j.error) msg = String(j.message || j.error); } catch { /* not JSON */ }
      throw new Error(msg);
    }
    data = (await r.json()) as Stats;
    render();
  } catch (e) {
    if (!data) app.replaceChildren(h("div", { class: "state" }, h("p", {}, "Could not load the statistics."), h("p", { class: "note" }, (e as Error).message)));
    else stamp.textContent = "Refresh failed";
  } finally {
    btn.disabled = false;
  }
}

document.getElementById("refresh")?.addEventListener("click", () => { void load(); void loadEmail(); });
window.addEventListener("scroll", hideTip, { passive: true });
void load();
