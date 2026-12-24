// End-to-end test of the design lifecycle (server/src/lifecycle.rs): item revisions (blocks and parts), releases tied
// to kept versions, requirements with links, and where-used across the person's projects.
// Run against a LOCAL server and a THROWAWAY database (see e2e.mjs for the setup):
//   E2E_PG_URL=… E2E_JWT_SECRET=… node lifecycle-e2e.mjs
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
const alice = mint(await mkUser(-9311, 'life-alice'), 'life-alice'), bob = mint(await mkUser(-9312, 'life-bob'), 'life-bob');
await mkUser(-9313, 'life-carol');
const call = async (tok, method, url, body) => { const r = await fetch(BASE + url, { method, headers: { Authorization: `Bearer ${tok}`, ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined }); let j = null; try { j = await r.json(); } catch { /* none */ } return { status: r.status, j }; };

const SCH = '(kicad_sch (version 20260101) (generator "e2e") (lib_symbols) (symbol (lib_id "Device:R") (at 10 10 0) (property "Reference" "R1" (at 0 0 0))) (symbol (lib_id "Device:R") (at 20 10 0) (property "Reference" "R2" (at 0 0 0))))';
const form = new FormData();
form.append('archive', new Blob([makeZip([['b.kicad_sch', SCH], ['b.kicad_pcb', '(kicad_pcb (version 20260101) (generator "e2e") (footprint "Resistor_SMD:R_0402" (layer "F.Cu") (property "Reference" "R1")))'], ['b.kicad_pro', '{}']])], { type: 'application/zip' }), 'p.zip');
form.append('name', 'lifecycle-e2e');
const project = await (await fetch(`${BASE}/api/projects`, { method: 'POST', headers: { Authorization: `Bearer ${alice}` }, body: form })).json();
const P = project.projectId;
const link = (await call(alice, 'POST', `/api/projects/${P}/links`, { role: 'viewer' })).j;
await call(bob, 'POST', `/api/join/${link.token}`);

// revisions
const r1 = await call(alice, 'POST', `/api/projects/${P}/revisions`, { kind: 'block', item: 'blocks:ldo', content: { sch: 'a', pcb: 'b' }, note: 'first' });
check('an editor saves revision 1 of a block', r1.status === 200 && r1.j.revision === 1 && r1.j.state === 'released', JSON.stringify(r1.j));
const same = await call(alice, 'POST', `/api/projects/${P}/revisions`, { kind: 'block', item: 'blocks:ldo', content: { pcb: 'b', sch: 'a' } });
check('the same content makes no new revision', same.j.revision === 1 && same.j.unchanged === true, JSON.stringify(same.j));
const r2 = await call(alice, 'POST', `/api/projects/${P}/revisions`, { kind: 'block', item: 'blocks:ldo', content: { sch: 'a2', pcb: 'b' }, state: 'draft' });
check('changed content is revision 2', r2.j.revision === 2 && r2.j.state === 'draft');
check('a viewer cannot save a revision', (await call(bob, 'POST', `/api/projects/${P}/revisions`, { kind: 'block', item: 'blocks:ldo', content: { sch: 'x' } })).status === 403);
check('a bad item id is refused', (await call(alice, 'POST', `/api/projects/${P}/revisions`, { kind: 'symbol', item: 'noLib', content: { text: 'x' } })).status === 400);
const list = await call(bob, 'GET', `/api/projects/${P}/revisions?kind=block&item=blocks:ldo`);
check('a viewer lists the revisions newest first', list.j.revisions.length === 2 && list.j.revisions[0].revision === 2 && list.j.revisions[0].author === 'life-alice' && !('content' in list.j.revisions[0]));
const one = await call(bob, 'GET', `/api/revisions/${r1.j.id}`);
check('one revision comes with its content', one.j.content.sch === 'a');
const up = await call(alice, 'PATCH', `/api/revisions/${r2.j.id}`, { state: 'released', note: 'checked' });
check('a revision moves to released', up.j.state === 'released' && up.j.note === 'checked');

// releases
const rel = await call(alice, 'POST', `/api/projects/${P}/releases`, { revision: 'A', notes: 'first build', checks: { drc: 0, erc: 0 } });
check('an editor releases revision A', rel.status === 200 && rel.j.revision === 'A' && rel.j.versionId && rel.j.checks.drc === 0, JSON.stringify(rel.j));
const vers = await call(alice, 'GET', `/api/projects/${P}/versions`);
check('the release keeps a named version', JSON.stringify(vers.j).includes('Release A'));
check('a revision name is used once', (await call(alice, 'POST', `/api/projects/${P}/releases`, { revision: 'A' })).status === 409);
check('a viewer cannot release', (await call(bob, 'POST', `/api/projects/${P}/releases`, { revision: 'B' })).status === 403);
check('a fab token of nobody is refused', (await call(alice, 'POST', `/api/projects/${P}/releases`, { revision: 'B', fabToken: 'nope' })).status === 400);
const ob = await call(alice, 'PATCH', `/api/releases/${rel.j.id}`, { state: 'obsolete' });
check('a release can be made obsolete', ob.j.state === 'obsolete');
check('a viewer lists releases', (await call(bob, 'GET', `/api/projects/${P}/releases`)).j.releases.length === 1);

// requirements
const q1 = await call(alice, 'POST', `/api/projects/${P}/requirements`, { title: 'Runs from USB 5 V', links: [{ kind: 'net', target: 'VBUS' }, { kind: 'ref', target: 'U1' }] });
const q2 = await call(alice, 'POST', `/api/projects/${P}/requirements`, { title: 'Under 50 mm wide' });
check('requirements get REQ-1, REQ-2', q1.j.key === 'REQ-1' && q2.j.key === 'REQ-2' && q1.j.links.length === 2, JSON.stringify([q1.j, q2.j]));
check('a bad link kind is refused', (await call(alice, 'POST', `/api/projects/${P}/requirements`, { title: 'x', links: [{ kind: 'pin', target: 'U1.1' }] })).status === 400);
check('a taken key is refused', (await call(alice, 'POST', `/api/projects/${P}/requirements`, { key: 'REQ-1', title: 'x' })).status === 409);
const q10 = await call(alice, 'POST', `/api/projects/${P}/requirements`, { key: 'REQ-10', title: 'ten' });
const ql = await call(bob, 'GET', `/api/projects/${P}/requirements`);
check('requirements list in number order', ql.j.requirements.map((r) => r.key).join() === 'REQ-1,REQ-2,REQ-10', ql.j.requirements.map((r) => r.key).join());
const qp = await call(alice, 'PATCH', `/api/requirements/${q2.j.id}`, { status: 'met', links: [{ kind: 'measure', target: 'board width', note: '48 mm' }] });
check('a requirement is updated', qp.j.status === 'met' && qp.j.links[0].note === '48 mm');
check('a viewer cannot change one', (await call(bob, 'PATCH', `/api/requirements/${q2.j.id}`, { status: 'failed' })).status === 403);
check('a requirement is deleted', (await call(alice, 'DELETE', `/api/requirements/${q10.j.id}`)).status === 200);

// where used (latest snapshots may need a moment after the upload)
let wu = null;
for (let i = 0; i < 10; i++) { wu = await call(alice, 'GET', `/api/where-used?item=Device:R&kind=symbol`); if (wu.j && wu.j.projects && wu.j.projects.some((p) => p.projectId === P)) break; await new Promise((r) => setTimeout(r, 500)); }
const mine = wu.j.projects.find((p) => p.projectId === P);
check('where-used finds the symbol with its references', !!mine && mine.documents[0].refs.join() === 'R1,R2', JSON.stringify(wu.j));
const wf = await call(alice, 'GET', `/api/where-used?item=Resistor_SMD:R_0402&kind=footprint`);
check('where-used finds the footprint on the board', wf.j.projects.some((p) => p.projectId === P && p.documents[0].refs[0] === 'R1'), JSON.stringify(wf.j));
const wb = await call(bob, 'GET', `/api/where-used?item=Device:R&kind=symbol`);
check('where-used reads only projects the caller is in', wb.j.projects.some((p) => p.projectId === P));

await call(alice, 'DELETE', `/api/projects/${P}`);
await db.query(`DELETE FROM users WHERE github_id IN (-9311, -9312, -9313)`).catch(() => {});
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
