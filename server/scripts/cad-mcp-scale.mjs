// How long the Mechanical CAD tools take as a project grows, through the real MCP endpoint: the same small edit in a
// project of 1, 10, 40 and 100 part studios, with assemblies that use them, and then in one part studio of 10 to 300
// features.  What is edited stays the same size, so a time that climbs with the project is work the call had no
// need to do.
//
// Server as for cad-mcp-e2e.mjs:
//   E2E_PG_URL=… E2E_JWT_SECRET=testsecret [E2E_BASE=…] [STUDIOS=1,10,40] [FEATURES=10,50,100] [REPEAT=3] node scripts/cad-mcp-scale.mjs
// That is about a minute; STUDIOS=1,10,40,100 and FEATURES=10,50,150,300 take about five.  PART=project or PART=studio runs
// one half, KEEP=1 leaves the projects.  Fails when an edit of the same part is over three times (and a second) slower
// in the largest project than in the smallest.
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { setCad } from './cad-setting.mjs';

const BASE = (process.env.E2E_BASE || 'http://127.0.0.1:8099').replace(/\/$/, ''), SECRET = process.env.E2E_JWT_SECRET, PG_URL = process.env.E2E_PG_URL;
if (!SECRET || !PG_URL) { console.error('E2E_JWT_SECRET and E2E_PG_URL are required.'); process.exit(2); }
const list = (v, d) => (v || d).split(',').map(Number), STUDIOS = list(process.env.STUDIOS, '1,10,40'), FEATURES = list(process.env.FEATURES, '10,50,100');
const REPEAT = Number(process.env.REPEAT || 3), PART = process.env.PART || 'project,studio', KEEP = !!process.env.KEEP;
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
const sql = (t) => execFileSync('psql', [PG_URL, '-Atc', t], { encoding: 'utf8' }).trim();
/** A person of their own has tool processes of their own: a new one is a fresh process. */
async function person(login, github) {
  sql(`INSERT INTO users (github_id, login, name) VALUES (${github}, '${login}', '${login}') ON CONFLICT (github_id) DO NOTHING`);
  const id = Number(sql(`SELECT id FROM users WHERE github_id = ${github}`)), now = Math.floor(Date.now() / 1000);
  const head = b64({ alg: 'HS256', typ: 'JWT' }), body = b64({ sub: id, login, iat: now, exp: now + 7200 });
  const token = `${head}.${body}.${crypto.createHmac('sha256', SECRET).update(`${head}.${body}`).digest('base64url')}`;
  await setCad(BASE, token);
  return { id, token };
}
const ada = await person('scale-ada', 990660);
let n = 0;
async function once(who, name, args) {
  const r = await fetch(`${BASE}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json', authorization: `Bearer ${who.token}` }, body: JSON.stringify({ jsonrpc: '2.0', id: ++n, method: 'tools/call', params: { name, arguments: args } }) });
  const m = await r.json(); if (m.error) throw new Error(`${name}: ${m.error.message}`);
  const text = m.result.content.find((c) => c.type === 'text')?.text; let data = text; try { data = JSON.parse(text); } catch { /* words */ }
  if (m.result.isError) throw new Error(`${name}: ${String(text).slice(0, 600)}`);
  return data;
}
async function tool(who, name, args) { let r = await once(who, name, args); while (r && r.running && r.run_id) r = await once(who, 'get_run', { run_id: r.run_id }); return r; }
const time = async (f) => { const t = performance.now(); const data = await f(); return { ms: performance.now() - t, data }; };
const median = (l) => [...l].sort((a, b) => a - b)[Math.floor(l.length / 2)];
/** The median of a few calls in ms (one that changes something is given the number of the try). */
async function med(f, times = REPEAT) { const l = []; for (let i = 0; i < times; i++) l.push((await time(() => f(i))).ms); return median(l); }

/** A part like the ones people make: eleven features, among them a hole, fillets, a shell and a pattern. */
const part = (i) => { const w = 60 + (i % 7) * 4, d = 40 + (i % 5) * 3, h = 12 + (i % 4) * 2; return [
  { op: 'set_variable', name: 'wall', value: 2 },
  { op: 'add', type: 'sketch', ref: 's', name: 'Outline', plane: 'top', define: true, shapes: [{ type: 'rectangle', x1: 0, y1: 0, x2: w, y2: d }] },
  { op: 'add', type: 'extrude', ref: 'b', name: 'Body', params: { profile: '$s', depth: h } },
  { op: 'add', type: 'fillet', name: 'Corners', params: { edges: [{ kind: 'edge', body: '$b', pick: { parallel_to: 'z', all: true } }], radius: 4 } },
  { op: 'add', type: 'shell', name: 'Hollow', params: { faces: [{ kind: 'face', body: '$b', pick: 'top' }], thickness: 'wall' } },
  { op: 'add', type: 'sketch', ref: 'p', name: 'Post', plane: 'top', shapes: [{ type: 'circle', cx: 10, cy: 10, r: 3.5 }] },
  { op: 'add', type: 'extrude', ref: 'post', name: 'Posts', params: { profile: '$p', operation: 'add', depth: h - 2 } },
  { op: 'add', type: 'sketch', ref: 'o', name: 'Slot', plane: 'front', shapes: [{ type: 'slot', x1: w / 2 - 6, y1: h / 2, x2: w / 2 + 6, y2: h / 2, width: 4 }] },
  { op: 'add', type: 'extrude', name: 'Cable slot', params: { profile: '$o', operation: 'remove', endType: 'through' } },
  { op: 'add', type: 'sketch', ref: 'v', name: 'Vent', plane: 'top', shapes: [{ type: 'circle', cx: w / 2 - 12, cy: d / 2, r: 1.5 }] },
  { op: 'add', type: 'extrude', ref: 'vent', name: 'Vent hole', params: { profile: '$v', operation: 'remove', depth: 'wall' } },
  { op: 'add', type: 'linear-pattern', name: 'Vents', params: { features: ['$vent'], direction: { kind: 'plane', plane: 'right' }, spacing: 4, count: 6 } },
]; };
/** The edit people timed out on: a sketch, an extrude and a fillet. */
const small = (at) => [
  { op: 'add', type: 'sketch', ref: 's', plane: 'top', shapes: [{ type: 'rectangle', x1: 200 + at * 20, y1: 0, x2: 214 + at * 20, y2: 14 }] },
  { op: 'add', type: 'extrude', ref: 'b', params: { profile: '$s', depth: 6 } },
  { op: 'add', type: 'fillet', params: { edges: [{ kind: 'edge', body: '$b', pick: { of_face: 'top', all: true } }], radius: 1 } } ];
const made = [], fresh = [], ms = (x) => (x >= 1000 ? `${(x / 1000).toFixed(1)} s` : `${Math.round(x)} ms`);
const show = (title, columns) => { const names = [...new Set(columns.flatMap((c) => Object.keys(c.t)))], w = Math.max(...names.map((x) => x.length)) + 2;
  console.log(`\n${title}\n${' '.repeat(w)}${columns.map((c) => c.of.padStart(14)).join('')}`); for (const k of names) console.log(k.padEnd(w) + columns.map((c) => (c.t[k] === undefined ? '' : ms(c.t[k])).padStart(14)).join('')); };
const inBatches = async (items, size, f) => { for (let i = 0; i < items.length; i += size) await Promise.all(items.slice(i, i + size).map(f)); };
let failed = 0;

if (PART.includes('project')) {
  const project = (await tool(ada, 'create_project', { name: `scale ${Date.now()}`, private: true })).project_id; made.push(project);
  const columns = []; let have = 0;
  await tool(ada, 'cad_create_part_studio', { project, name: 'Edited' }); await tool(ada, 'cad_edit_features', { project, document: 'Edited', edits: part(0) });
  let edits = 0;
  for (const size of STUDIOS) {
    const more = []; for (; have < size; have++) more.push(have);
    const grew = await time(() => inBatches(more, 4, async (i) => { await tool(ada, 'cad_create_part_studio', { project, name: `Part ${i + 1}` }); await tool(ada, 'cad_edit_features', { project, document: `Part ${i + 1}`, edits: part(i) }); }));
    // an assembly for every ten of them, each with 50 instances, so the project's assemblies grow with it
    const asm = `Assembly ${size}`; await tool(ada, 'cad_create_assembly', { project, name: asm });
    const studios = Array.from({ length: Math.min(size, 25) }, (_, i) => `Part ${i + 1}`), inserts = Array.from({ length: 50 }, (_, i) => ({ op: 'insert', part: studios[i % studios.length], at: [(i % 10) * 90, Math.floor(i / 10) * 70, 0] }));
    const t = {}; if (more.length) t['one more part studio (created, eleven features)'] = grew.ms / more.length;
    t['assembly: insert 50 instances'] = (await time(() => tool(ada, 'cad_edit_assembly', { project, document: asm, edits: inserts }))).ms;
    const who = await person(`scale-fresh-${size}-${Date.now()}`, 2e9 + Math.floor(Math.random() * 1e9)); fresh.push(who.id);
    sql(`INSERT INTO permissions (project_id, user_id, role) VALUES ('${project}', ${who.id}, 'editor')`);
    t['edit (3 ops), first call of a new process'] = (await time(() => tool(who, 'cad_edit_features', { project, document: 'Edited', edits: small(edits++) }))).ms;
    t['edit (3 ops), warm'] = await med(() => tool(ada, 'cad_edit_features', { project, document: 'Edited', edits: small(edits++) }));
    t['set_variable (rebuilds all)'] = await med((i) => tool(ada, 'cad_edit_features', { project, document: 'Edited', edits: [{ op: 'set_variable', name: 'wall', value: 2 + ((i + 1) % 3) / 10 }] }));
    // the edited part goes back to its ten features and the first small edit, so that it is the same part every time
    const tree = await tool(ada, 'cad_get_features', { project, document: 'Edited', compact: true });
    await tool(ada, 'cad_edit_features', { project, document: 'Edited', edits: tree.features.slice(11).reverse().map((f) => ({ op: 'delete', feature: f.id })) }).catch((e) => console.log(e.message)); edits = 0;
    t.cad_describe = await med(() => tool(ada, 'cad_describe', { project, document: 'Edited' }));
    t.cad_get_features = await med(() => tool(ada, 'cad_get_features', { project, document: 'Edited' }));
    t.cad_create_part_studio = await med((i) => tool(ada, 'cad_create_part_studio', { project, name: `Empty ${size} ${i}` }));
    t['cad_get_assembly (50 instances)'] = await med(() => tool(ada, 'cad_get_assembly', { project, document: asm }));
    t['cad_edit_assembly, one insert'] = await med((i) => tool(ada, 'cad_edit_assembly', { project, document: asm, edits: [{ op: 'insert', part: 'Part 1', at: [i * 90, 500, 0] }] }));
    t['cad_render_view of the assembly'] = await med(() => tool(ada, 'cad_render_view', { project, document: asm }), 2);
    t.get_project = await med(() => tool(ada, 'get_project', { project }));
    t.list_projects = await med(() => tool(ada, 'list_projects', {}));
    columns.push({ of: `${size} studios`, t });
  }
  show('One small part edited in a project of', columns);
  const a = columns[0].t, z = columns[columns.length - 1].t;
  for (const k of ['edit (3 ops), first call of a new process', 'edit (3 ops), warm', 'set_variable (rebuilds all)']) if (z[k] > 3 * a[k] && z[k] > a[k] + 1000) { failed++; console.log(`FAIL  ${k}: ${ms(a[k])} in the smallest project, ${ms(z[k])} in the largest`); }
}

if (PART.includes('studio')) {
  const project = (await tool(ada, 'create_project', { name: `scale studio ${Date.now()}`, private: true })).project_id; made.push(project);
  await tool(ada, 'cad_create_part_studio', { project, name: 'Long' });
  // a plate that grows by a boss with a rounded top at a time: three features each, all sizes driven by one variable
  await tool(ada, 'cad_edit_features', { project, document: 'Long', edits: [{ op: 'set_variable', name: 'h', value: 5 }, { op: 'add', type: 'sketch', ref: 's', name: 'Plate sketch', plane: 'top', shapes: [{ type: 'rectangle', x1: 0, y1: 0, x2: 300, y2: 200 }] }, { op: 'add', type: 'extrude', ref: 'b', name: 'Plate', params: { profile: '$s', depth: 'h' } }] });
  const boss = (i, x = (i % 20) * 14 + 10, y = Math.floor(i / 20) * 14 + 10) => [
    { op: 'add', type: 'sketch', ref: `s${i}`, name: `Boss sketch ${i}`, plane: 'top', shapes: [{ type: 'circle', cx: x, cy: y, r: 4 }] },
    { op: 'add', type: 'extrude', ref: `b${i}`, name: `Boss ${i}`, params: { profile: `$s${i}`, operation: 'add', depth: 'h + 6' } },
    { op: 'add', type: 'fillet', name: `Round ${i}`, params: { edges: [{ kind: 'edge', body: 'Plate', pick: { nearest: [x + 4, y, 11] } }], radius: 1 } } ];
  let count = 2, i = 0; const columns = [];
  for (const size of FEATURES) {
    const t = {}; const from = count, t0 = performance.now();
    while (count + 3 <= size) { const edits = []; for (let k = 0; k < 10 && count + 3 <= size; k++, count += 3) edits.push(...boss(i++)); await tool(ada, 'cad_edit_features', { project, document: 'Long', edits, report: 'brief' }); }
    if (count > from) t['growing it (ten bosses a call)'] = performance.now() - t0;
    t['edit at the end (1 boss, 3 ops)'] = await med(async () => { await tool(ada, 'cad_edit_features', { project, document: 'Long', edits: boss(i++), report: 'brief' }); count += 3; });
    t['set one feature near the top'] = await med((k) => tool(ada, 'cad_edit_features', { project, document: 'Long', edits: [{ op: 'set', feature: 'Boss 0', params: { depth: `h + ${7 + k / 10}` } }], report: 'brief' }));
    t['set_variable (drives everything)'] = await med((k) => tool(ada, 'cad_edit_features', { project, document: 'Long', edits: [{ op: 'set_variable', name: 'h', value: 5 + (k + 1) / 10 }], report: 'brief' }));
    t['cad_get_features (compact)'] = await med(() => tool(ada, 'cad_get_features', { project, document: 'Long', compact: true }));
    t.cad_describe = await med(() => tool(ada, 'cad_describe', { project, document: 'Long' }));
    const state = await tool(ada, 'cad_get_features', { project, document: 'Long', compact: true, bodies: true, limit: 400 }); const bad = state.features.filter((f) => f.status !== 'ok');
    if (bad.length) console.log(`${bad.length} of ${count} features are not ok, the first: ${JSON.stringify(bad[0]).slice(0, 300)}`);
    columns.push({ of: `${count} features`, t });
  }
  show('One part studio of', columns);
}
if (!KEEP) for (const p of made) sql(`DELETE FROM projects WHERE id = '${p}'`); else console.log('kept', made.join(' '));
for (const id of fresh) sql(`DELETE FROM users WHERE id = ${id}`);
console.log(failed ? `\n${failed} time(s) climb with the project` : '\nno edit time climbs with the project');
process.exit(failed ? 1 : 0);
