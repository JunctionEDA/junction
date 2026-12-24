// End-to-end test of project secrets, PLM webhooks (server/src/secrets.rs) and database libraries served by the
// server (server/src/dblib.rs): a .kicad_dbl pointing at a Postgres parts database with its password in a project
// secret, and one pointing at a SQLite file stored in the project.
// Run against a LOCAL server started with KC_DBLIB_ALLOW_PRIVATE=1 KC_WEBHOOK_ALLOW_LOCAL=1 and a THROWAWAY database
// (see e2e.mjs for the setup).  E2E_PARTS_URL is a Postgres database holding the "Resistors" table this script
// fills (it may be another database on the same server):
//   E2E_PG_URL=… E2E_JWT_SECRET=… E2E_PARTS_URL=postgres://postgres@127.0.0.1:55432/parts node dblib-e2e.mjs
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import pg from 'pg';

const BASE = (process.env.E2E_BASE || 'http://127.0.0.1:8099').replace(/\/$/, '');
const SECRET = process.env.E2E_JWT_SECRET, PG_URL = process.env.E2E_PG_URL, PARTS_URL = process.env.E2E_PARTS_URL;
if (!SECRET || !PG_URL || !PARTS_URL) { console.error('E2E_JWT_SECRET, E2E_PG_URL and E2E_PARTS_URL are required.'); process.exit(2); }
let pass = 0, fail = 0;
const check = (name, ok, detail = '') => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ' — ' + detail : ''}`); ok ? pass++ : fail++; };
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
const mint = (sub, login) => { const now = Math.floor(Date.now() / 1000); const h = b64({ alg: 'HS256', typ: 'JWT' }), b = b64({ sub, login, iat: now, exp: now + 3600 }); return `${h}.${b}.${crypto.createHmac('sha256', SECRET).update(`${h}.${b}`).digest('base64url')}`; };
pg.types.setTypeParser(20, (v) => parseInt(v, 10));
const db = new pg.Client({ connectionString: PG_URL }); await db.connect();
const mkUser = async (gh, login) => (await db.query(`INSERT INTO users (github_id, login, name) VALUES ($1, $2, $2) ON CONFLICT (github_id) DO UPDATE SET login = EXCLUDED.login RETURNING id`, [gh, login])).rows[0].id;
const alice = mint(await mkUser(-9411, 'dbl-alice'), 'dbl-alice'), bob = mint(await mkUser(-9412, 'dbl-bob'), 'dbl-bob'), carol = mint(await mkUser(-9413, 'dbl-carol'), 'dbl-carol');
const call = async (tok, method, url, body) => { const r = await fetch(BASE + url, { method, headers: { Authorization: `Bearer ${tok}`, ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined }); let j = null; try { j = await r.json(); } catch { /* none */ } return { status: r.status, j }; };

// the parts database: Postgres with a table KiCad's database library docs use as their example
const parts = new pg.Client({ connectionString: PARTS_URL }); await parts.connect();
await parts.query(`DROP TABLE IF EXISTS "Resistors"; CREATE TABLE "Resistors" ("Part ID" text PRIMARY KEY, "Symbols" text, "Footprints" text, "Description" text, "MPN" text, "Value" text, "Tolerance" numeric)`);
await parts.query(`INSERT INTO "Resistors" VALUES ('R-0001','Device:R','Resistor_SMD:R_0402_1005Metric','10k 1% 0402 thick film','RC0402FR-0710KL','10k',0.01),
  ('R-0002','Device:R','Resistor_SMD:R_0603_1608Metric;Resistor_SMD:R_0805_2012Metric','4.7k 1% 0603','RC0603FR-074K7L','4.7k',0.01)`);
const pu = new URL(PARTS_URL);
// a SQLite parts database stored in the project
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dblib-e2e-')); const sqlitePath = path.join(tmp, 'parts.sqlite');
const lite = new DatabaseSync(sqlitePath);
lite.exec(`CREATE TABLE Capacitors (id TEXT PRIMARY KEY, sym TEXT, fp TEXT, descr TEXT, voltage TEXT); INSERT INTO Capacitors VALUES ('C-100n', 'Device:C', 'Capacitor_SMD:C_0402_1005Metric', '100n 16V X7R 0402', '16V'), ('C-10u', 'Device:C', 'Capacitor_SMD:C_0805_2012Metric', '10u 25V X5R 0805', '25V')`);
lite.close();

const LIB_R = { name: 'Resistors', table: 'Resistors', key: 'Part ID', symbols: 'Symbols', footprints: 'Footprints',
  fields: [{ column: 'MPN', name: 'MPN', visible_on_add: false, visible_in_chooser: true, show_name: false, inherit_properties: true }, { column: 'Value', name: 'Value', visible_on_add: true, visible_in_chooser: true, show_name: false, inherit_properties: true }],
  properties: { description: 'Description', keywords: '' } };
const DBL_PG = JSON.stringify({ meta: { version: 0 }, name: 'Company', description: 'Company parts', source: { type: 'odbc', dsn: '', username: '', password: '', timeout_seconds: 5,
  connection_string: `Driver={PostgreSQL Unicode};Server=${pu.hostname};Port=${pu.port || 5432};Database=${pu.pathname.slice(1)};Uid=${decodeURIComponent(pu.username || 'postgres')};Pwd=\${secret:PARTS_PASSWORD}` }, libraries: [LIB_R] }, null, 2);
const DBL_LITE = JSON.stringify({ meta: { version: 0 }, name: 'Local', source: { type: 'odbc', connection_string: 'sqlite:parts.sqlite' },
  libraries: [{ name: 'Capacitors', table: 'Capacitors', key: 'id', symbols: 'sym', footprints: 'fp', fields: [{ column: 'voltage', name: 'Voltage', visible_in_chooser: true }], properties: { description: 'descr' } }] });

const form = new FormData();
form.append('archive', new Blob([makeZip([['b.kicad_sch', '(kicad_sch (version 20260101) (generator "e2e") (lib_symbols))'], ['b.kicad_pro', '{}'], ['company.kicad_dbl', DBL_PG], ['local.kicad_dbl', DBL_LITE], ['parts.sqlite', fs.readFileSync(sqlitePath)]])], { type: 'application/zip' }), 'p.zip');
form.append('name', 'dblib-e2e');
const project = await (await fetch(`${BASE}/api/projects`, { method: 'POST', headers: { Authorization: `Bearer ${alice}` }, body: form })).json();
const P = project.projectId;
check('project with .kicad_dbl and .sqlite files created', !!P, JSON.stringify(project).slice(0, 200));
const link = (await call(alice, 'POST', `/api/projects/${P}/links`, { role: 'viewer' })).j;
await call(bob, 'POST', `/api/join/${link.token}`);

// ---- secrets
let r = await call(alice, 'PUT', `/api/projects/${P}/secrets/PARTS_PASSWORD`, { value: decodeURIComponent(pu.password || 'test') });
check('an editor sets a secret', r.status === 200 && r.j.saved, JSON.stringify(r.j));
r = await call(alice, 'GET', `/api/projects/${P}/secrets`);
check('secrets list names, never values', r.status === 200 && r.j.secrets.length === 1 && r.j.secrets[0].name === 'PARTS_PASSWORD' && !JSON.stringify(r.j).includes(pu.password || 'test"'), JSON.stringify(r.j));
const sealed = (await db.query(`SELECT sealed FROM project_secrets WHERE project_id = $1`, [P])).rows[0].sealed;
check('the stored secret is sealed', sealed && !Buffer.from(sealed).toString('latin1').includes(decodeURIComponent(pu.password || 'test')));
r = await call(bob, 'GET', `/api/projects/${P}/secrets`); check('a viewer cannot list secrets', r.status === 403, String(r.status));
r = await call(bob, 'PUT', `/api/projects/${P}/secrets/X`, { value: 'v' }); check('a viewer cannot set a secret', r.status === 403, String(r.status));
r = await call(alice, 'PUT', `/api/projects/${P}/secrets/bad name`, { value: 'v' }); check('a bad secret name is refused', r.status === 400, String(r.status));

// ---- database libraries
r = await call(alice, 'GET', `/api/projects/${P}/dblibs`);
check('the database libraries are listed with their drivers', r.status === 200 && r.j.dblibs.length === 2 && r.j.dblibs.some((d) => d.name === 'Company' && d.driver === 'postgres') && r.j.dblibs.some((d) => d.name === 'Local' && d.driver === 'sqlite'), JSON.stringify(r.j));
r = await call(alice, 'GET', `/api/projects/${P}/dblibs/search?q=10k`);
check('search finds the Postgres part by value', r.status === 200 && r.j.parts.length === 1 && r.j.parts[0].id === 'Resistors:R-0001' && r.j.parts[0].symbol === 'Device:R', JSON.stringify(r.j).slice(0, 400));
r = await call(alice, 'GET', `/api/projects/${P}/dblibs/search?q=${encodeURIComponent('0603 4.7k')}&dblib=Company`);
check('every word must match; footprints split on ;', r.j.parts.length === 1 && r.j.parts[0].footprints.length === 2, JSON.stringify(r.j).slice(0, 400));
r = await call(alice, 'GET', `/api/projects/${P}/dblibs/search?q=x7r`);
check('search finds the SQLite part from the project file', r.j.parts.length === 1 && r.j.parts[0].id === 'Capacitors:C-100n' && r.j.parts[0].fields[0].value === '16V', JSON.stringify(r.j).slice(0, 400));
r = await call(alice, 'GET', `/api/projects/${P}/dblibs/part?id=${encodeURIComponent('Resistors:R-0002')}`);
check('a part by id with its fields', r.status === 200 && r.j.fields.find((f) => f.name === 'MPN').value === 'RC0603FR-074K7L' && r.j.description === '4.7k 1% 0603', JSON.stringify(r.j).slice(0, 300));
r = await call(alice, 'GET', `/api/projects/${P}/dblibs/search?q=${encodeURIComponent("'; DROP TABLE \"Resistors\"; --")}`);
const still = (await parts.query(`SELECT count(*)::int AS n FROM "Resistors"`)).rows[0].n;
check('search text is bound, never run', r.status === 200 && still === 2, `${r.status} rows=${still}`);
r = await call(alice, 'GET', `/api/projects/${P}/dblibs/search?q=${encodeURIComponent('0%')}`);
const r2 = await call(alice, 'GET', `/api/projects/${P}/dblibs/search?q=${encodeURIComponent('1%')}&dblib=Company`);
check('a % in the search is literal', r.status === 200 && r.j.parts.length === 0 && r2.j.parts.length === 2, `${JSON.stringify(r.j).slice(0, 120)} / ${r2.j.parts.length}`);
r = await call(alice, 'GET', `/api/projects/${P}/dblibs/search?q=${encodeURIComponent('x7r 0402')}&dblib=Local`);
check('SQLite takes several words too', r.j.parts.length === 1 && r.j.parts[0].footprints[0] === 'Capacitor_SMD:C_0402_1005Metric', JSON.stringify(r.j).slice(0, 200));
r = await call(bob, 'GET', `/api/projects/${P}/dblibs/search?q=10k`); check('a member viewer searches too', r.status === 200 && r.j.parts.length === 1, String(r.status));
r = await call(carol, 'GET', `/api/projects/${P}/dblibs/search?q=10k`); check('someone outside the project cannot', r.status === 404 || r.status === 403, String(r.status));
r = await call(alice, 'POST', `/api/projects/${P}/dblibs/test`, {});
check('Test Connection reaches both and samples rows', r.status === 200 && r.j.results.length === 2 && r.j.results.every((x) => x.connected && x.libraries.every((l) => l.ok)), JSON.stringify(r.j).slice(0, 400));
r = await call(alice, 'POST', `/api/projects/${P}/dblibs/test`, { config: DBL_PG.replace('PARTS_PASSWORD', 'MISSING') });
check('a missing secret is named', r.status === 200 && /MISSING/.test(r.j.results[0].error || ''), JSON.stringify(r.j).slice(0, 300));
await call(alice, 'DELETE', `/api/projects/${P}/secrets/PARTS_PASSWORD`);
r = await call(alice, 'GET', `/api/projects/${P}/dblibs/search?q=10k&dblib=Company`);
check('without the secret the library reports why', r.status === 200 && r.j.parts.length === 0 && /PARTS_PASSWORD/.test(JSON.stringify(r.j.errors)), JSON.stringify(r.j).slice(0, 300));

// ---- PLM webhooks
const got = [];
const srv = http.createServer((req, res) => { let body = ''; req.on('data', (c) => { body += c; }); req.on('end', () => { got.push({ headers: req.headers, body }); res.writeHead(204); res.end(); }); });
await new Promise((ok) => srv.listen(0, '127.0.0.1', ok));
const hookUrl = `http://127.0.0.1:${srv.address().port}/plm`;
await call(alice, 'PUT', `/api/projects/${P}/secrets/PLM_KEY`, { value: 'plm-signing-key' });
r = await call(alice, 'POST', `/api/projects/${P}/webhooks`, { url: hookUrl, name: 'Arena', events: ['release', 'release_state'], secret: 'PLM_KEY' });
check('a webhook is added', r.status === 200 && r.j.id && r.j.secret === 'PLM_KEY', JSON.stringify(r.j));
const hid = r.j.id;
r = await call(alice, 'POST', `/api/projects/${P}/webhooks`, { url: 'ftp://example.com/x' }); check('only http(s) endpoints', r.status === 400, String(r.status));
r = await call(bob, 'POST', `/api/projects/${P}/webhooks`, { url: hookUrl }); check('a viewer cannot add a webhook', r.status === 403, String(r.status));
r = await call(alice, 'POST', `/api/webhooks/${hid}/test`);
check('Send Test delivers a signed ping', r.j.ok && got.length === 1 && JSON.parse(got[0].body).event === 'ping', JSON.stringify(r.j));
const sig = (b) => 'sha256=' + crypto.createHmac('sha256', 'plm-signing-key').update(b).digest('hex');
check('the signature is HMAC-SHA256 of the body', got[0].headers['x-junction-signature'] === sig(got[0].body), got[0].headers['x-junction-signature']);
r = await call(alice, 'POST', `/api/projects/${P}/releases`, { revision: 'A', notes: 'first build', checks: { erc: 0, drc: 0 } });
check('a release is made', r.status === 200, JSON.stringify(r.j).slice(0, 200));
const rid = r.j.id;
for (let i = 0; i < 40 && got.length < 2; i++) await new Promise((ok) => setTimeout(ok, 100));
const rel = got[1] && JSON.parse(got[1].body);
check('the release reaches the PLM endpoint, signed', rel && rel.event === 'release' && rel.release.revision === 'A' && rel.project.id === P && got[1].headers['x-junction-signature'] === sig(got[1].body), got[1] ? got[1].body.slice(0, 200) : 'nothing');
await call(alice, 'PATCH', `/api/releases/${rid}`, { state: 'obsolete' });
for (let i = 0; i < 40 && got.length < 3; i++) await new Promise((ok) => setTimeout(ok, 100));
check('making it obsolete sends release_state', got[2] && JSON.parse(got[2].body).event === 'release_state' && JSON.parse(got[2].body).release.state === 'obsolete', got[2] ? got[2].body.slice(0, 160) : 'nothing');
r = await call(alice, 'GET', `/api/projects/${P}/webhooks`);
check('the hook keeps its last status', r.j.webhooks[0].lastStatus === 204 && !r.j.webhooks[0].lastError, JSON.stringify(r.j.webhooks[0]));
await call(alice, 'PATCH', `/api/webhooks/${hid}`, { enabled: false });
await call(alice, 'POST', `/api/projects/${P}/releases`, { revision: 'B' });
await new Promise((ok) => setTimeout(ok, 800));
check('a disabled hook stays quiet', got.length === 3, String(got.length));
r = await call(alice, 'DELETE', `/api/webhooks/${hid}`); check('a hook is deleted', r.status === 200, String(r.status));
srv.close();

await db.query(`DELETE FROM projects WHERE id = $1`, [P]);
await db.end(); await parts.end(); fs.rmSync(tmp, { recursive: true, force: true });
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);

function makeZip(entries) {
  const table = new Int32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1; table[n] = c; }
  const crc32 = (buf) => { let c = -1; for (const x of buf) c = table[(c ^ x) & 0xFF] ^ (c >>> 8); return (c ^ -1) >>> 0; };
  const locals = [], centrals = []; let offset = 0;
  for (const [name, content] of entries) {
    const nameBuf = Buffer.from(name), data = Buffer.from(content), crc = crc32(data);
    const lh = Buffer.alloc(30); lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt32LE(crc, 14); lh.writeUInt32LE(data.length, 18); lh.writeUInt32LE(data.length, 22); lh.writeUInt16LE(nameBuf.length, 26);
    const ch = Buffer.alloc(46); ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE(20, 4); ch.writeUInt16LE(20, 6); ch.writeUInt32LE(crc, 16); ch.writeUInt32LE(data.length, 20); ch.writeUInt32LE(data.length, 24); ch.writeUInt16LE(nameBuf.length, 28); ch.writeUInt32LE(offset, 42);
    locals.push(lh, nameBuf, data); centrals.push(ch, nameBuf); offset += 30 + nameBuf.length + data.length;
  }
  const cd = Buffer.concat(centrals); const end = Buffer.alloc(22); end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10); end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, end]);
}
