// What pruning keeps of a document's history (src/persist.rs prune, src/doc_refs.rs): the points something is held
// to, in any project, for as long as it is.  Pruning runs when the server starts and once a day after that, so this
// is done in two halves with a restart between them:
//
//   E2E_PG_URL=… E2E_JWT_SECRET=testsecret node scripts/doc-refs-e2e.mjs prepare
//   (restart the server)
//   E2E_PG_URL=… E2E_JWT_SECRET=testsecret node scripts/doc-refs-e2e.mjs verify
import pg from 'pg';

const PG_URL = process.env.E2E_PG_URL, mode = process.argv[2];
if (!PG_URL || !['prepare', 'verify'].includes(mode)) { console.error('E2E_PG_URL is required, and "prepare" or "verify".'); process.exit(2); }
pg.types.setTypeParser(20, (v) => parseInt(v, 10));
const db = new pg.Client({ connectionString: PG_URL, ssl: false });
await db.connect();
const q = async (sql, args = []) => (await db.query(sql, args)).rows;
let pass = 0, fail = 0;
const check = (name, ok, detail = '') => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${!ok && detail ? ' — ' + JSON.stringify(detail).slice(0, 600) : ''}`); ok ? pass++ : fail++; };

const text = (kind, items) => `{"junction":"${kind}","version":1,"items":[\n${items.map((i) => JSON.stringify(i)).join(',\n')}\n]}\n`;
const derived = (id, params) => ({ id, type: 'feature', order: id, name: id, featureType: 'derived', params });
const part = (id, source) => ({ id, type: 'instance', order: id, name: id, source: { kind: 'part', body: 'b1', ...source } });

if (mode === 'prepare') {
  const ada = (await q(`INSERT INTO users (github_id, login, name) VALUES (9661, 'refs-ada', 'refs-ada') ON CONFLICT (github_id) DO UPDATE SET login = EXCLUDED.login RETURNING id`))[0].id;
  await q(`DELETE FROM projects WHERE owner_id = $1`, [ada]);
  const project = async (name) => (await q(`INSERT INTO projects (owner_id, name) VALUES ($1, $2) RETURNING id`, [ada, name]))[0].id;
  const doc = async (p, path, type) => (await q(`INSERT INTO documents (project_id, path, doc_type) VALUES ($1, $2, $3) RETURNING id`, [p, path, type]))[0].id;
  const snap = (d, seq, content, name = null) => q(`INSERT INTO snapshots (doc_id, seq, content, size, name, created_at) VALUES ($1, $2, $3, $4, $5, now() - interval '60 days')`, [d, seq, Buffer.from(content), content.length, name]);
  const op = (d, seq, changes) => q(`INSERT INTO ops (doc_id, seq, author_id, client_id, client_op_id, changes, created_at) VALUES ($1, $2, $3, 'e2e', $5, $4, now() - interval '50 days')`, [d, seq, ada, JSON.stringify(changes), `e2e-${seq}`]);
  const note = (n) => [{ id: `n${n}`, kind: 'ADDED', typeName: 'note', item: { id: `n${n}`, type: 'note' } }];
  const S = await project('refs source'), T = await project('refs other');
  // a part with a long history: files at 0, 4, 8 and 12 and an edit at every number between
  const history = async (path, first) => { const d = await doc(S, path, 'part_studio'); for (const s of [0, 4, 8, 12]) await snap(d, s, first); for (let s = 1; s <= 12; s++) await op(d, s, note(s)); return d; };
  const inner = await history('Inner.jpart', text('part-studio', []));
  const lid = await history('Lid.jpart', text('part-studio', [derived('a', { source: inner, at: 3 })]));
  const free = await history('Free.jpart', text('part-studio', []));
  const kept = await history('Kept.jpart', text('part-studio', []));
  const step = await doc(S, 'models/plug.step', 'model3d'); for (const s of [0, 1, 2, 3]) await snap(step, s, `STEP ${s}`);
  // held from another project: the lid at 6 (its own source at 3), the first stored version of the STEP file
  const asm = await doc(T, 'Case.jasm', 'assembly'); await snap(asm, 0, text('assembly', [part('i1', { docId: lid, version: '6' })]));
  const imp = await doc(T, 'Plug.jpart', 'part_studio'); await snap(imp, 0, text('part-studio', [{ id: 'f', type: 'feature', order: 'a', name: 'Import', featureType: 'import-file', params: { file: { docId: step, seq: 0 } } }]));
  // the lid names nothing any more: only its past does
  await op(lid, 13, [{ id: 'a', kind: 'REMOVED', typeName: 'feature' }]); await snap(lid, 13, text('part-studio', []));
  // a version of the project holds an assembly that held Kept.jpart to 2 then
  const old = await doc(S, 'Old.jasm', 'assembly'); await snap(old, 0, text('assembly', [part('i1', { docId: kept, version: '2' })])); await op(old, 1, note(1)); await op(old, 2, [{ id: 'i1', kind: 'REMOVED', typeName: 'instance' }]); await snap(old, 2, text('assembly', []));
  const v = (await q(`INSERT INTO versions (project_id, name, description, kind, author_id) VALUES ($1, 'then', '', 'named', $2) RETURNING id`, [S, ada]))[0].id;
  await q(`INSERT INTO version_docs (version_id, doc_id, path, snap_seq, seq) VALUES ($1, $2, 'Old.jasm', 0, 1)`, [v, old]);
  console.log('prepared: restart the server, then run with "verify"');
} else {
  const id = async (path) => (await q(`SELECT d.id FROM documents d JOIN projects p ON p.id = d.project_id JOIN users u ON u.id = p.owner_id WHERE u.login = 'refs-ada' AND d.path = $1`, [path]))[0].id;
  const left = async (path) => { const d = await id(path); return `${(await q(`SELECT seq FROM snapshots WHERE doc_id = $1 ORDER BY seq`, [d])).map((r) => r.seq)} / ${(await q(`SELECT seq FROM ops WHERE doc_id = $1 ORDER BY seq`, [d])).map((r) => r.seq)}`; };
  check('a part nothing holds keeps its newest file alone', await left('Free.jpart') === '12 / ', await left('Free.jpart'));
  check('a part another project holds to 6 keeps the file at 4 and the edits to 6', await left('Lid.jpart') === '4,13 / 5,6', await left('Lid.jpart'));
  check('and what it was made from then, at the point it held that to', await left('Inner.jpart') === '0,12 / 1,2,3', await left('Inner.jpart'));
  check('the first version of an imported file is kept, those between are not', await left('models/plug.step') === '0,3 / ', await left('models/plug.step'));
  check('what an assembly named in a kept version of the project is kept too', await left('Kept.jpart') === '0,12 / 1,2', await left('Kept.jpart'));
  // the points are let go: nothing is noted of them any more after the next pruning
  const rows = await q(`SELECT r.at, r.seq, r.weak, d.path AS doc, t.path AS to FROM doc_refs r JOIN documents d ON d.id = r.doc_id JOIN documents t ON t.id = r.to_doc JOIN projects p ON p.id = d.project_id JOIN users u ON u.id = p.owner_id WHERE u.login = 'refs-ada' ORDER BY 4, 1, 5`);
  const lines = rows.map((r) => `${r.doc}${r.at ? `@${r.at}` : ''} > ${r.to}@${r.seq}${r.weak ? ' (itself)' : ''}`);
  check('what names what', JSON.stringify(lines) === JSON.stringify(['Case.jasm > Lid.jpart@6', 'Inner.jpart@3 > Inner.jpart@3 (itself)', 'Kept.jpart@2 > Kept.jpart@2 (itself)', 'Lid.jpart@6 > Inner.jpart@3', 'Lid.jpart@6 > Lid.jpart@6 (itself)', 'Old.jasm@1 > Kept.jpart@2', 'Old.jasm@1 > Old.jasm@1 (itself)', 'Plug.jpart > models/plug.step@0']), lines);
  await q(`DELETE FROM projects WHERE owner_id = (SELECT id FROM users WHERE login = 'refs-ada')`);
  console.log(`\n${pass} passed, ${fail} failed`);
}
await db.end();
process.exit(fail ? 1 : 0);
