// pcbdialogs/dblib — the project's company-side connections, served by the Junction server:
//   Preferences > Database Libraries...  the .kicad_dbl files of the project, Test Connection, a part search preview
//                                        and a starter .kicad_dbl to copy (the parts then show in the choosers)
//   Preferences > Project Secrets...     encrypted values (database passwords, webhook signing keys) that a
//                                        .kicad_dbl names as ${secret:NAME}; values are write-only
//   File > PLM Webhooks...               release events posted to a PLM (Arena, Windchill, Teamcenter, any HTTPS hook)
import { state } from "../appstore";
import { api } from "../util";
import { E } from "../state";
import { box, checkField, confirmBox, ensureCss, errorMessage, form, h, messageBox, openDialog, textField } from "./ui";

const pid = (): string | null => { const p = (state as unknown as { project?: { projectId?: string } | null }).project; return (p && p.projectId) || null; };
const msg = (e: unknown) => (e instanceof Error ? e.message : String(e));
const json = (method: string, body: unknown) => ({ method, body: JSON.stringify(body) });
const rowStyle = "padding:3px 6px;border-bottom:1px solid var(--line);display:flex;gap:8px;align-items:center";
const listStyle = "border:1px solid var(--line);max-height:220px;overflow:auto;font-size:var(--fs-sm)";

export const DBL_TEMPLATE = `{
  "meta": { "version": 0 },
  "name": "Company parts",
  "description": "Parts from the company database",
  "source": {
    "type": "odbc",
    "connection_string": "postgres://kicad:\${secret:PARTS_DB_PASSWORD}@db.example.com:5432/parts",
    "timeout_seconds": 5
  },
  "libraries": [
    {
      "name": "Resistors",
      "table": "resistors",
      "key": "part_id",
      "symbols": "symbol",
      "footprints": "footprint",
      "fields": [
        { "column": "value", "name": "Value", "visible_on_add": true, "visible_in_chooser": true },
        { "column": "mpn", "name": "MPN", "visible_on_add": false, "visible_in_chooser": true }
      ],
      "properties": { "description": "description", "keywords": "keywords" }
    }
  ]
}
`;

interface DbLib { path: string; name?: string; description?: string; sourceType?: string; libraries?: { name: string; table: string; fields: string[] }[]; error?: string }
interface TestResult { dblib: string; connected: boolean; driver?: string; error?: string; libraries?: { library: string; ok: boolean; error?: string; sample?: { id: string; description: string | null }[] }[] }

export function openDatabaseLibraries(ctx: ToolCtx): void {
  const id = pid(); if (!id) { ctx.toast("Open a project to set up database libraries"); return; }
  ensureCss();
  const list = h("div", { style: listStyle }), report = h("div", { style: listStyle + ";min-height:60px;white-space:pre-wrap;padding:4px 6px" });
  const q = textField("", { key: "dbl-q", placeholder: "Search parts (e.g. 10k 0603)" });
  async function load(): Promise<void> {
    list.replaceChildren(h("div", { style: rowStyle }, "Loading…"));
    try {
      const r = await api(`/api/projects/${id}/dblibs`) as { dblibs: DbLib[] };
      if (!r.dblibs.length) { list.replaceChildren(h("div", { style: rowStyle }, "This project has no .kicad_dbl file. Add one (Copy Template, then New File in the project) to connect a parts database.")); return; }
      list.replaceChildren(...r.dblibs.map((d) => h("div", { style: rowStyle },
        h("b", null, d.name || d.path), h("span", null, d.error ? `Error: ${d.error}` : `${d.sourceType || ""} · ${(d.libraries || []).map((l) => l.name).join(", ")}`), h("span", { style: "margin-left:auto;opacity:.7" }, d.path))));
    } catch (e) { list.replaceChildren(h("div", { style: rowStyle }, `Could not read the database libraries: ${msg(e)}`)); }
  }
  async function test(): Promise<void> {
    report.textContent = "Connecting…";
    try {
      const r = await api(`/api/projects/${id}/dblibs/test`, json("POST", {})) as { results: TestResult[] };
      report.textContent = r.results.map((t) => t.connected
        ? `${t.dblib}: connected (${t.driver})\n` + (t.libraries || []).map((l) => `  ${l.library}: ${l.ok ? `ok, e.g. ${(l.sample || []).slice(0, 3).map((s) => s.id).join(", ") || "(empty table)"}` : `error: ${l.error}`}`).join("\n")
        : `${t.dblib}: not connected: ${t.error}`).join("\n\n") || "No database libraries to test.";
    } catch (e) { report.textContent = `Test failed: ${msg(e)}`; }
  }
  async function search(): Promise<void> {
    const text = q.get().trim(); if (text.length < 2) { report.textContent = "Type at least two characters."; return; }
    report.textContent = "Searching…";
    try {
      const r = await api(`/api/projects/${id}/dblibs/search?q=${encodeURIComponent(text)}&limit=25`) as { parts: { id: string; dblib: string; symbol: string | null; footprints: string[]; description: string | null }[]; errors: { dblib: string; error: string }[] | null };
      report.textContent = (r.parts.map((p) => `${p.dblib} / ${p.id}  ${p.symbol || "(no symbol)"}  ${p.footprints[0] || ""}  ${p.description || ""}`).join("\n") || "No parts match.")
        + (r.errors ? "\n\n" + r.errors.map((e) => `${e.dblib}: ${e.error}`).join("\n") : "");
    } catch (e) { report.textContent = `Search failed: ${msg(e)}`; }
  }
  openDialog({ title: "Database Libraries", width: 680, noOk: true,
    extra: [
      { label: "Test Connection", fn: () => void test() },
      { label: "Copy Template", fn: () => { void navigator.clipboard.writeText(DBL_TEMPLATE).then(() => ctx.toast("A starter .kicad_dbl is on the clipboard"), () => messageBox("Database Libraries", DBL_TEMPLATE)); } },
      { label: "Project Secrets…", fn: () => openProjectSecrets(ctx) },
    ],
    build(body) {
      const go = h("button", { class: "btn" }, "Search"); go.addEventListener("click", () => void search());
      body.append(h("p", { class: "pd-note" }, "A .kicad_dbl file in the project connects a company parts database (PostgreSQL, MySQL or MariaDB, SQL Server, SQLite, or ODBC on a server built with it). The Junction server makes the connection and its parts show in Add Symbol and Add Footprint under Database libraries. Write passwords as ${secret:NAME} and keep them in Project Secrets."),
        box("Database libraries", list), h("div", { style: "display:flex;gap:6px;margin:8px 0" }, q.el, go), report);
      void load();
    } });
}

export function openProjectSecrets(ctx: ToolCtx): void {
  const id = pid(); if (!id) { ctx.toast("Open a project to manage its secrets"); return; }
  ensureCss();
  const list = h("div", { style: listStyle });
  const name = textField("", { key: "sec-name", placeholder: "PARTS_DB_PASSWORD" });
  const value = h("input", { type: "password", autocomplete: "new-password", placeholder: "value (write-only)", style: "width:100%" }) as HTMLInputElement;
  async function load(): Promise<void> {
    try {
      const r = await api(`/api/projects/${id}/secrets`) as { secrets: { name: string; updatedAt: string; updatedBy: string | null }[] };
      list.replaceChildren(...(r.secrets.length ? r.secrets.map((s) => {
        const del = h("button", { class: "btn", style: "margin-left:auto" }, "Delete");
        del.addEventListener("click", () => confirmBox("Project Secrets", `Delete the secret ${s.name}? Database libraries and webhooks that use it stop working.`, "Delete", () => {
          void api(`/api/projects/${id}/secrets/${encodeURIComponent(s.name)}`, { method: "DELETE" }).then(load, (e) => errorMessage(msg(e))); }));
        return h("div", { style: rowStyle }, h("code", null, s.name), h("span", { style: "opacity:.7" }, `changed ${new Date(s.updatedAt).toLocaleString()}${s.updatedBy ? " by " + s.updatedBy : ""}`), del);
      }) : [h("div", { style: rowStyle }, "No secrets yet.")]));
    } catch (e) { list.replaceChildren(h("div", { style: rowStyle }, msg(e))); }
  }
  openDialog({ title: "Project Secrets", width: 560, okLabel: "Save Secret", readOnly: !!E.viewOnly,
    build(body) {
      body.append(h("p", { class: "pd-note" }, "Secrets are encrypted on the server and never sent back to anyone. A .kicad_dbl connection string uses one as ${secret:NAME}; a webhook signs its posts with one. Only editors of the project can see the names and change them."),
        list, form([["Name:", name.el], ["Value:", value]]));
      void load();
    },
    ok: () => {
      const n = name.get().trim();
      if (!/^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(n)) { errorMessage("A secret name is letters, digits and _ (PARTS_DB_PASSWORD)."); return false; }
      if (!value.value) { errorMessage("Type the secret's value."); return false; }
      void api(`/api/projects/${id}/secrets/${encodeURIComponent(n)}`, json("PUT", { value: value.value })).then(() => { value.value = ""; ctx.toast(`Saved ${n}`); void load(); }, (e) => errorMessage(msg(e)));
      return false;
    } });
}

interface Hook { id: number; name: string; url: string; events: string[]; secret: string | null; enabled: boolean; lastStatus: number | null; lastError: string | null; lastAt: string | null }

export function openWebhooks(ctx: ToolCtx): void {
  const id = pid(); if (!id) { ctx.toast("Open a project to set up PLM webhooks"); return; }
  ensureCss();
  const list = h("div", { style: listStyle });
  const name = textField("", { key: "wh-name", placeholder: "Arena PLM" }), url = textField("", { key: "wh-url", placeholder: "https://plm.example.com/hooks/junction" });
  const secret = textField("", { key: "wh-secret", placeholder: "secret name (optional)" });
  const evRelease = checkField(true, "Release created", { key: "wh-ev-release" }), evState = checkField(true, "Release state changed (released, obsolete)", { key: "wh-ev-state" });
  async function load(): Promise<void> {
    try {
      const r = await api(`/api/projects/${id}/webhooks`) as { webhooks: Hook[] };
      list.replaceChildren(...(r.webhooks.length ? r.webhooks.map((w) => {
        const btn = (label: string, fn: () => Promise<unknown>) => { const b = h("button", { class: "btn" }, label); b.addEventListener("click", () => void fn().then(load, (e) => errorMessage(msg(e)))); return b; };
        const last = w.lastAt ? `last ${w.lastStatus ?? "no answer"}${w.lastError ? " (" + w.lastError + ")" : ""} at ${new Date(w.lastAt).toLocaleString()}` : "not called yet";
        return h("div", { style: rowStyle + ";flex-wrap:wrap" }, h("b", null, w.name || "Webhook"), h("span", { style: "opacity:.8" }, w.url), h("span", { style: "opacity:.7" }, `${w.events.join(", ")}${w.secret ? " · signed with " + w.secret : ""} · ${w.enabled ? "on" : "off"} · ${last}`),
          h("span", { style: "margin-left:auto;display:flex;gap:4px" },
            btn("Send Test", async () => { const t = await api(`/api/webhooks/${w.id}/test`, json("POST", {})) as { ok: boolean; status: number | null; error: string | null }; ctx.toast(t.ok ? `The endpoint answered ${t.status}` : `Test failed: ${t.error || t.status}`, 4000); }),
            btn(w.enabled ? "Turn Off" : "Turn On", () => api(`/api/webhooks/${w.id}`, json("PATCH", { enabled: !w.enabled }))),
            btn("Delete", () => api(`/api/webhooks/${w.id}`, { method: "DELETE" }))));
      }) : [h("div", { style: rowStyle }, "No webhooks yet.")]));
    } catch (e) { list.replaceChildren(h("div", { style: rowStyle }, msg(e))); }
  }
  openDialog({ title: "PLM Webhooks", width: 680, okLabel: "Add Webhook", readOnly: !!E.viewOnly,
    build(body) {
      body.append(h("p", { class: "pd-note" }, "When a release is created or changes state, Junction posts it as JSON (the project, the revision, its state, notes, check results and fabrication link) to each webhook. Point one at your PLM (Arena, Windchill, Teamcenter, Propel) or a middleware. With a secret the post carries x-junction-signature: sha256=HMAC of the body."),
        list, form([["Name:", name.el], ["URL:", url.el], ["Signing secret:", secret.el]]), evRelease.el, evState.el);
      void load();
    },
    ok: () => {
      const events = [evRelease.get() ? "release" : "", evState.get() ? "release_state" : ""].filter(Boolean);
      if (!url.get().trim()) { errorMessage("Type the webhook's https address."); return false; }
      if (!events.length) { errorMessage("Pick at least one event."); return false; }
      void api(`/api/projects/${id}/webhooks`, json("POST", { name: name.get().trim(), url: url.get().trim(), events, secret: secret.get().trim() || undefined }))
        .then(() => { url.set(""); name.set(""); void load(); }, (e) => errorMessage(msg(e)));
      return false;
    } });
}
