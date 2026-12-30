// End-to-end proof that the standard parts Junction draws can be found and placed on a running server: over the
// real MCP endpoint, the way an AI assistant does it, and over /api/models3d, the way the Insert dialog does.
//
//   every search in PARTS answers with the expected part first; all of them go into one assembly in one call,
//   by name, by id and by a search result's model; each stands there with the box its size says; the kinds and
//   the sizes of one kind can be listed; a size that is not made is refused with what to do
//
// Server and environment as for cad-mcp-e2e.mjs:
//   E2E_PG_URL=… E2E_JWT_SECRET=testsecret [E2E_BASE=http://127.0.0.1:8099] [SHOTS=dir] node scripts/standard-parts-e2e.mjs
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { setCad } from './cad-setting.mjs';

const BASE = (process.env.E2E_BASE || 'http://127.0.0.1:8099').replace(/\/$/, '');
const SECRET = process.env.E2E_JWT_SECRET, PG_URL = process.env.E2E_PG_URL, SHOTS = process.env.SHOTS || '';
if (!SECRET || !PG_URL) { console.error('E2E_JWT_SECRET and E2E_PG_URL are required.'); process.exit(2); }
if (SHOTS) fs.mkdirSync(SHOTS, { recursive: true });

/** What is typed, the part it must find first, and that part's box in mm (sorted, so it does not depend on which way the part stands). */
const PARTS = [
  ['UCP205', 'ucp:205', [38, 71, 140]],
  ['GT2 pulley 20T 5mm bore', 'gt2:20:6:5', [16, 16, 16]],
  ['lazy susan 6 inch', 'lazysusan:6in', [7.9, 210.3, 210.3]],   // one 152.4 mm plate stands turned by 45°, so both plates' holes show
  ['T8 lead screw 300', 't8:8:300', [8, 8, 300]],
  ['NEMA 17 48mm', 'nema:17:48', [42.3, 44.7, 72]],   // with its connector and its shaft
  // the ones that were there before must go on working
  ['M5x20 socket head', '', [8.5, 8.5, 25]],
  ['608 bearing', '', [7, 22, 22]],
];

let pass = 0, fail = 0;
const check = (name, ok, detail = '') => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ' — ' + String(detail).slice(0, 500) : ''}`); ok ? pass++ : fail++; return ok; };
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
const sql = (text) => execFileSync('psql', [PG_URL, '-Atc', text], { encoding: 'utf8' }).trim();
sql(`INSERT INTO users (github_id, login, name) VALUES (990711, 'parts-e2e', 'parts-e2e') ON CONFLICT (github_id) DO NOTHING`);
const uid = Number(sql('SELECT id FROM users WHERE github_id = 990711')), now = Math.floor(Date.now() / 1000);
const head = b64({ alg: 'HS256', typ: 'JWT' }), claims = b64({ sub: uid, login: 'parts-e2e', iat: now, exp: now + 3600 });
const token = `${head}.${claims}.${crypto.createHmac('sha256', SECRET).update(`${head}.${claims}`).digest('base64url')}`;
await setCad(BASE, token);

let id = 0;
async function tool(name, args) {
  const r = await fetch(`${BASE}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json', authorization: `Bearer ${token}` }, body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method: 'tools/call', params: { name, arguments: args } }) });
  const j = await r.json();
  if (j.error) return { error: j.error.message };
  const text = j.result.content.find((c) => c.type === 'text')?.text || '', image = j.result.content.find((c) => c.type === 'image');
  if (j.result.isError) return { error: text || 'failed' };
  let data = text; try { data = JSON.parse(text); } catch { /* words */ }
  return { data, image: image ? Buffer.from(image.data, 'base64') : null, chars: text.length };
}
const get = async (url) => { const r = await fetch(BASE + url, { headers: { authorization: `Bearer ${token}` } }); return { status: r.status, body: await r.text() }; };
const sorted = (v) => [...v].sort((a, b) => a - b);
const close = (a, b, eps) => a.length === 3 && sorted(a).every((x, i) => Math.abs(x - b[i]) <= eps);
let project = '';

try {
  // ---------------------------------------------------------------- finding
  const found = {};
  for (const [query, want, box] of PARTS) {
    const r = await tool('cad_search_models', { query });
    const first = r.data?.results?.find((x) => x.placeable);
    found[query] = first;
    check(`"${query}" finds ${want || 'its part'} first`, !!first && first.model.provider === 'standard' && (!want || first.model.id === want) && close(first.size_mm, box, 1.6), r.error || JSON.stringify(first && { id: first.model.id, title: first.title, size: first.size_mm }));
  }
  const kinds = await tool('cad_search_models', { query: 'families' });
  const listed = kinds.data?.groups ? Object.values(kinds.data.groups).flat() : [];
  check('"families" lists every kind with an example to insert', listed.some((l) => /^ucp: .*e\.g\. ucp:/.test(l)) && listed.some((l) => /^nema: /.test(l)), kinds.error || `${listed.length} kinds, ${kinds.chars} characters`);
  const nema = await tool('cad_search_models', { query: 'family:nema' });
  check('"family:nema" gives the sizes and lengths, and an example', nema.data?.choices?.[0]?.values.some((v) => /^17/.test(v)) && !!nema.data.choices[1]?.or_any && /^nema:17:/.test(nema.data.example?.id || ''), nema.error || JSON.stringify(nema.data).slice(0, 400));
  const big = await tool('cad_search_models', { query: 'family:nema:34' });
  check('"family:nema:34" gives the lengths of that size', /^nema:34:/.test(big.data?.example?.id || ''), big.error || JSON.stringify(big.data?.example));
  const none = await tool('cad_search_models', { query: 'family:nosuchkind' });
  check('a kind that does not exist is refused in words', !!none.error && none.error.length > 10, none.error);

  // ---------------------------------------------------------------- the Insert dialog's endpoints
  const api = JSON.parse((await get(`/api/models3d/search?q=${encodeURIComponent('NEMA 17')}&provider=standard`)).body);
  check('the Insert dialog\'s search has a picture and a size for each motor', api.results?.length > 2 && api.results.every((r) => r.thumb?.d && r.size?.length === 3), api.results?.map((r) => r.title).join(', '));
  const conf = JSON.parse((await get('/api/models3d/configure?id=t8:8:300')).body);
  check('a part\'s id gives its choices', conf.family === 't8' && conf.options?.length === 2 && conf.id === 't8:8:300', JSON.stringify(conf).slice(0, 200));
  const free = JSON.parse((await get('/api/models3d/configure?family=t8&values=8:345')).body);
  check('a length nobody stocks is drawn as asked', free.id === 't8:8:345' && close(free.part?.size || [], [8, 8, 345], 0.1), JSON.stringify(free.part && { id: free.id, size: free.part.size }));

  // ---------------------------------------------------------------- placing
  const made = await tool('create_project', { name: `Standard parts ${now}` });
  project = made.data?.project_id || '';
  const asm = await tool('cad_create_assembly', { project, name: 'Parts' });
  check('a project and an assembly', !made.error && !asm.error, made.error || asm.error || JSON.stringify(made.data).slice(0, 160));
  const t0 = Date.now();
  const edits = PARTS.map(([query, want], i) => ({ op: 'insert', ...(i % 3 === 0 ? { standard: query } : i % 3 === 1 && want ? { standard: want } : { model: found[query].model }), ref: `p${i}`, at: [i * 200, 0, 0] }));
  const placed = await tool('cad_edit_assembly', { project, document: 'Parts', edits });
  check(`all ${PARTS.length} are placed by one call`, !placed.error && placed.data.instances.length === PARTS.length, placed.error || `${((Date.now() - t0) / 1000).toFixed(1)} s: ${placed.data.instances.map((i) => i.name).join(', ')}`);
  const wrong = await tool('cad_edit_assembly', { project, document: 'Parts', edits: [{ op: 'insert', standard: 'UCP999' }] });
  check('a size that is not made is refused with what to do', /nothing that can be placed matches/.test(wrong.error || ''), wrong.error);
  // the kernel's own box of each part, from the part studio the project now keeps for it
  const docs = (await tool('get_project', { project })).data?.documents || [];
  for (const [query, , box] of PARTS) {
    const title = found[query]?.title || query, doc = docs.find((d) => d.path === `Library parts/${title}.jpart`) || docs.find((d) => d.path.startsWith('Library parts/') && d.path.includes(title.replace(/[/\\:*?"<>|]/g, '-')));
    const m = doc ? await tool('cad_measure', { project, document: doc.path }) : { error: `no document for ${title}: ${docs.map((d) => d.path).join(', ')}` };
    const size = m.data?.total?.bbox_mm?.size;
    check(`${query}: the built solid is ${box.join(' × ')} mm`, !m.error && !!size && close(size, box, 1.6), m.error || (size ? size.map((v) => +v.toFixed(2)).join(' × ') : JSON.stringify(m.data).slice(0, 400)));
  }
  const t1 = Date.now();
  const pic = await tool('cad_render_view', { project, document: 'Parts', view: 'iso', width_px: 1400 });
  check('a picture of them', !pic.error && !!pic.image, pic.error || `${((Date.now() - t1) / 1000).toFixed(1)} s`);
  if (SHOTS && pic.image) fs.writeFileSync(path.join(SHOTS, 'standard-parts.png'), pic.image);
  for (const [i, inst] of (SHOTS && placed.data ? placed.data.instances : []).entries()) {
    const one = await tool('cad_render_view', { project, document: 'Parts', view: 'iso', zoom_to: [inst.name], width_px: 700 });
    if (one.image) fs.writeFileSync(path.join(SHOTS, `standard-part-${i + 1}.png`), one.image);
  }
} catch (e) { check('the run finished', false, e.stack || e); }
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
