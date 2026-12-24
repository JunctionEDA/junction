// End-to-end test of Share with Manufacturer (server/src/fab_share.rs): an editor stores a fabrication package behind
// a link; the fab opens the page and downloads it without an account; a viewer cannot share; revoking ends the link.
// Run against a LOCAL server and a THROWAWAY database (see e2e.mjs for the setup):
//   E2E_PG_URL=… E2E_JWT_SECRET=… node fab-share-e2e.mjs
import crypto from 'node:crypto';
import pg from 'pg';

const BASE = (process.env.E2E_BASE || 'http://127.0.0.1:8099').replace(/\/$/, '');
const SECRET = process.env.E2E_JWT_SECRET, PG_URL = process.env.E2E_PG_URL;
if (!SECRET || !PG_URL) { console.error('E2E_JWT_SECRET and E2E_PG_URL are required.'); process.exit(2); }
let pass = 0, fail = 0;
const check = (name, ok, detail = '') => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ' — ' + detail : ''}`); ok ? pass++ : fail++; };
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
const mint = (sub, login) => { const now = Math.floor(Date.now() / 1000); const h = b64({ alg: 'HS256', typ: 'JWT' }), b = b64({ sub, login, iat: now, exp: now + 3600 }); return `${h}.${b}.${crypto.createHmac('sha256', SECRET).update(`${h}.${b}`).digest('base64url')}`; };
pg.types.setTypeParser(20, (v) => parseInt(v, 10));
const db = new pg.Client({ connectionString: PG_URL }); await db.connect();
const mkUser = async (gh, login) => (await db.query(`INSERT INTO users (github_id, login, name) VALUES ($1, $2, $2) ON CONFLICT (github_id) DO UPDATE SET login = EXCLUDED.login RETURNING id`, [gh, login])).rows[0].id;
const alice = mint(await mkUser(-9301, 'task-alice'), 'task-alice'), bob = mint(await mkUser(-9302, 'task-bob'), 'task-bob');
await mkUser(-9303, 'task-carol');
const call = async (tok, method, url, body) => { const r = await fetch(BASE + url, { method, headers: { Authorization: `Bearer ${tok}`, ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined }); let j = null; try { j = await r.json(); } catch { /* none */ } return { status: r.status, j }; };

const form = new FormData();
form.append('archive', new Blob([makeZip([['b.kicad_pcb', '(kicad_pcb (version 20260101) (generator "e2e"))'], ['b.kicad_pro', '{}']])], { type: 'application/zip' }), 'p.zip');
form.append('name', 'fab-share-e2e');
const project = await (await fetch(`${BASE}/api/projects`, { method: 'POST', headers: { Authorization: `Bearer ${alice}` }, body: form })).json();
const link = (await call(alice, 'POST', `/api/projects/${project.projectId}/links`, { role: 'viewer' })).j;
await call(bob, 'POST', `/api/join/${link.token}`);
const pkg = makeZip([['board-F_Cu.gtl', 'G04 test*\nM02*\n'], ['board.drl', 'M48\nM30\n']]);
const share = async (tok, q) => { const r = await fetch(`${BASE}/api/projects/${project.projectId}/fab-shares?${new URLSearchParams(q)}`, { method: 'POST', headers: { Authorization: `Bearer ${tok}`, 'content-type': 'application/zip' }, body: pkg }); return { status: r.status, j: await r.json().catch(() => null) }; };
const s1 = await share(alice, { name: 'board-jlcpcb.zip', days: '7', note: 'Qty 5, black mask <please>', summary: JSON.stringify({ size: '50.00 × 40.00 mm', copperLayers: 4, parts: 31, preset: 'JLCPCB', junk: { a: 1 } }) });
check('an editor makes a share link', s1.status === 200 && /\/fab\/[A-Za-z0-9_-]{16,}$/.test(s1.j.url) && s1.j.bytes === pkg.length, JSON.stringify(s1.j));
const s2 = await share(bob, { name: 'x.zip' });
check('a viewer cannot share the files', s2.status === 403, String(s2.status));
const tok = s1.j.url.split('/').pop();
const page = await fetch(`${BASE}/fab/${tok}`); const html = await page.text();
check('the page opens without an account', page.status === 200 && html.includes('fab-share-e2e') && html.includes('50.00 × 40.00 mm') && html.includes('Copper layers'), String(page.status));
check('the note is shown escaped', html.includes('Qty 5, black mask &lt;please&gt;') && !html.includes('<please>'));
check('junk in the summary is dropped', !html.includes('junk'));
const dl = await fetch(`${BASE}/fab/${tok}/download`); const bytes = Buffer.from(await dl.arrayBuffer());
check('the package downloads byte for byte', dl.status === 200 && bytes.equals(pkg) && /board-jlcpcb\.zip/.test(dl.headers.get('content-disposition') || ''));
const list = await call(alice, 'GET', `/api/projects/${project.projectId}/fab-shares`);
check('the list counts the download', list.j.shares.length === 1 && list.j.shares[0].downloads === 1 && list.j.shares[0].revoked === false, JSON.stringify(list.j));
const rv = await call(alice, 'DELETE', `/api/fab-shares/${tok}`);
const after = await fetch(`${BASE}/fab/${tok}`); const afterDl = await fetch(`${BASE}/fab/${tok}/download`);
check('a revoked link stops working', rv.status === 200 && after.status === 404 && afterDl.status === 404 && /expired/.test(await after.text()));
check('an unknown link is a 404', (await fetch(`${BASE}/fab/deadbeef`)).status === 404);

await call(alice, 'DELETE', `/api/projects/${project.projectId}`);
await db.query(`DELETE FROM users WHERE github_id IN (-9301, -9302, -9303)`).catch(() => {});
await db.end();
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
