// Run with psql on PATH and a local server on a disposable database (see mcp-e2e.mjs).
// E2E_PG_URL=… E2E_JWT_SECRET=… [E2E_BASE=http://127.0.0.1:8099] node --experimental-strip-types scripts/test-mcp-sheet-copy.ts
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHmac, randomInt } from 'node:crypto';

const base = process.env.E2E_BASE || 'http://127.0.0.1:8099';
const { E2E_PG_URL: db, E2E_JWT_SECRET: secret } = process.env;
assert(db && secret && [base, db].every(s => ['127.0.0.1', 'localhost', '[::1]'].includes(new URL(s).hostname)),
  'Use E2E_JWT_SECRET and a disposable local server and database');
const sql = (input: string, vars: Record<string, string> = {}) => execFileSync('psql', [
  db, '-XqAt', '-v', 'ON_ERROR_STOP=1', ...Object.entries(vars).flatMap(([k, v]) => ['-v', `${k}=${v}`]),
], { input, encoding: 'utf8' }).trim();

const users: number[] = [];
const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');
function user() {
  const gid = -randomInt(1_000_000_000, 2_000_000_000);
  const login = `sheet-copy${gid}`;
  const id = Number(sql(`INSERT INTO users (github_id, login, name) VALUES (${gid}, '${login}', '${login}') RETURNING id`));
  users.push(id);
  const iat = Math.floor(Date.now() / 1000);
  const jwt = `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64({ sub: id, login, iat, exp: iat + 3600 })}`;
  const token = `${jwt}.${createHmac('sha256', secret!).update(jwt).digest('base64url')}`;
  let rpc = 0;
  async function call(name: string, args: object, refusal?: RegExp) {
    const response = await fetch(new URL('/mcp', base), {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: ++rpc, method: 'tools/call', params: { name, arguments: args } }),
    });
    assert.equal(response.status, 200);
    const { result, error } = await response.json();
    assert(result, JSON.stringify(error));
    const text = result.content.find((c: { type: string }) => c.type === 'text').text;
    assert.equal(!!result.isError, !!refusal, `${name} returned ${text}`);
    if (refusal) return assert.match(text, refusal);
    return JSON.parse(text);
  }
  return { id, call };
}

// Include ids and revisions so a failed copy cannot silently replace or edit an existing sheet.
type Revision = { id: string, snapshot: number, op: number | null, edited: boolean | null };
const documents = (project: string): Record<string, Revision> => JSON.parse(sql(`
  SELECT json_object_agg(path, json_build_object('id', id,
    'snapshot', (SELECT max(seq) FROM snapshots WHERE doc_id=d.id),
    'op', (SELECT max(seq) FROM ops WHERE doc_id=d.id),
    'edited', (SELECT agent_edited FROM mcp_schematic_reviews WHERE doc_id=d.id)))
  FROM documents d WHERE project_id=:'project'`, { project }));
const note = (text: string) => ({ op: 'add_text', text, x: 100.33, y: 100.33 });
const link = (name: string, file: string) => ({ op: 'add_sheet', name, file });

try {
  const author = user(), recipient = user();
  const src = (await author.call('create_project', { name: 'Sub', private: true })).project_id;
  const dest = (await recipient.call('create_project', { name: 'MainController', private: true })).project_id;
  const sheet = 'Sub/Instrumentation.kicad_sch', child = 'Sub/analog/adc.kicad_sch', leaf = 'Sub/analog/vref.kicad_sch';
  const parent = 'MainController/MainController.kicad_sch', target = 'MainController/sensors.kicad_sch';
  const adc = 'MainController/analog/adc.kicad_sch', vref = 'MainController/analog/vref.kicad_sch', spare = 'MainController/spare.kicad_sch';
  const draw = (document: string, ...edits: object[]) => author.call('apply_changes', { project: src, document, title: 'Test hierarchy', edits });
  await draw('Sub/Sub.kicad_sch', link('Instrumentation', 'Instrumentation.kicad_sch'), link('Unrelated', 'unrelated.kicad_sch'));
  await draw(sheet, link('ADC', 'analog/adc.kicad_sch'), note('Sensor inputs'));
  await draw(child, link('Reference', 'vref.kicad_sch'));
  await draw(leaf, note('ADC reference'));
  const source = documents(src), before = documents(dest);
  for (const path of [sheet, child, leaf]) {
    const { op, snapshot } = source[path];
    assert(op && op > snapshot, `Expected edits after the snapshot of ${path}`);
  }

  const copy = { project: src, to_project: dest, sheet, folder: 'MainController', filename: 'sensors.kicad_sch' };
  const edit = { op: 'copy_sheet_from_project', source_project: src, source_sheet: sheet };
  const apply = { project: dest, document: spare, title: 'Copy instrumentation', edits: [edit] };
  await recipient.call('copy_to_project', copy, /no project/i);
  sql(`INSERT INTO permissions (project_id, user_id, role, created_by) VALUES
         (:'src', ${recipient.id}, 'viewer', ${author.id}), (:'dest', ${author.id}, 'viewer', ${recipient.id});
       UPDATE projects SET viewers_can_copy=false WHERE id=:'src'`, { src, dest });
  await author.call('copy_to_project', copy, /editor|not change|read.only/i);
  await recipient.call('copy_to_project', copy, /copies|copy/i);
  await recipient.call('apply_changes', apply, /copies|copy/i);
  sql("UPDATE projects SET viewers_can_copy=true WHERE id=:'src'", { src });
  assert.deepEqual(documents(dest), before);
  console.log('PASS private source, read-only destination and disabled viewer copies');

  const preview = await recipient.call('copy_to_project', { ...copy, dry_run: true });
  assert.equal(preview.dry_run, true);
  assert.equal(preview.sheet, target);
  assert.equal(preview.history, false);
  assert.equal(preview.link_preview, undefined);
  const mapping = (docs: { from: string, path: string }[]) => Object.fromEntries(docs.map(d => [d.from, d.path]));
  assert.deepEqual(mapping(preview.documents), { [sheet]: target, [child]: adc, [leaf]: vref });
  const dry = await recipient.call('apply_changes', { ...apply, dry_run: true });
  assert(JSON.stringify(dry).includes(spare));
  await recipient.call('apply_changes', { ...apply, edits: [edit, note('Mixed edit')] }, /alone|only|separate|single|other|mix/i);
  assert.deepEqual(documents(dest), before);
  console.log('PASS both previews and a rejected mixed edit leave the destination unchanged');

  const copied = await recipient.call('copy_to_project', copy);
  assert.equal(copied.sheet, target);
  assert.equal(copied.history, preview.history);
  assert.equal(copied.linked, false);
  assert.deepEqual(mapping(copied.documents), mapping(preview.documents));
  const after = documents(dest);
  assert.deepEqual(Object.keys(after).sort(), [...Object.keys(before), target, adc, vref].sort());
  for (const path of Object.keys(before)) assert.deepEqual(after[path], before[path]);
  for (const path of [target, adc, vref]) assert.equal(after[path].edited, true);
  const read = async (document: string) => (await recipient.call('read_document', { project: dest, document })).text;
  const text = await read(target);
  assert.match(text, /Sensor inputs/);
  assert.match(text, /"analog\/adc\.kicad_sch"/);
  assert.match(await read(adc), /"vref\.kicad_sch"/);
  assert.match(await read(vref), /ADC reference/);
  assert.doesNotMatch(await read(parent), /sensors\.kicad_sch/);
  console.log('PASS only the selected hierarchy arrived, with its pending edits and relative link');

  await recipient.call('copy_to_project', copy, /sensors\.kicad_sch/i);
  await recipient.call('copy_to_project', { ...copy, filename: 'spare.kicad_sch' }, /adc\.kicad_sch/i);
  await recipient.call('apply_changes', { project: dest, document: 'MainController/board', title: 'Check review', edits: [note('Blocked')] },
    /schematic verification.*sensors\.kicad_sch/i);
  assert.deepEqual(documents(dest), after);
  console.log('PASS root and child collisions are atomic and PCB edits require schematic review before attachment');

  const { dry_run, ...attach } = copied.link_preview;
  assert.equal(dry_run, true);
  assert.equal(attach.project, dest);
  assert.equal(attach.document, parent);
  assert.deepEqual(attach.edits, [link('sensors', 'sensors.kicad_sch')]);
  const linkPreview = await recipient.call('apply_changes', copied.link_preview);
  assert.equal(linkPreview.applied, false);
  assert.deepEqual(documents(dest), after);
  const linked = await recipient.call('apply_changes', attach);
  assert.equal(linked.details[0].add_sheet.created, false);
  // Editor paths are relative to the selected PCB, transfer paths to the project.
  assert.equal(linked.details[0].add_sheet.document, 'sensors.kicad_sch');
  assert.match(await read(parent), /"sensors\.kicad_sch"/);
  // Copy the leaf alone so the second copy has no colliding descendants.
  await recipient.call('apply_changes', { ...apply, edits: [{ ...edit, source_sheet: leaf }] });
  assert.match(await read(spare), /ADC reference/);
  assert.deepEqual(documents(src), source);
  console.log('PASS add_sheet reused the copied file, apply_changes copied a leaf, and the source stayed intact');

  const race = await Promise.allSettled(['Rail.kicad_sch', 'rail.kicad_sch'].map(filename =>
    recipient.call('copy_to_project', { ...copy, sheet: leaf, filename })));
  assert.equal(race.filter(r => r.status === 'fulfilled').length, 1);
  const rejected = race.find(r => r.status === 'rejected');
  assert(rejected && /conflicts with|changed/i.test(rejected.reason.message), String(rejected?.reason));
  assert.equal(Object.keys(documents(dest)).filter(p => p.toLowerCase() === 'maincontroller/rail.kicad_sch').length, 1);
  console.log('PASS simultaneous copies with case-only differences produce just one file');
} finally {
  if (users.length) sql(`DELETE FROM projects WHERE owner_id IN (${users.join()}); DELETE FROM users WHERE id IN (${users.join()})`);
}
