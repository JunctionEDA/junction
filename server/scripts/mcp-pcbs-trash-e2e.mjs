// End-to-end checks over the MCP endpoint for two things asked from live use (2026-12-18):
//   - create_pcb: many independent blank PCBs in one project, idempotent by name, with exact paths; each PCB has its
//     own references and nets; duplicate names, letter case, dry runs, permissions and taking one back (remove).
//   - cad_remove_documents / cad_trash: whole part studios, assemblies and STEP models out of a project, exact paths,
//     dependents found (an assembly placing a part studio, a part studio importing a model), dry runs, batches,
//     the trash (restore with history) and permanent deletion only with confirm.
// Everything runs on throwaway users and projects made here (mcp-trial-*), deleted first.
//
// Run against a local server (see scripts/mcp-e2e.mjs):
//   E2E_PG_URL=… E2E_JWT_SECRET=testsecret [BASE=http://127.0.0.1:8099] [BOARDS=14] node mcp-pcbs-trash-e2e.mjs
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const pg = require('pg');

const BASE = process.env.BASE || 'http://127.0.0.1:8099';
const SECRET = process.env.E2E_JWT_SECRET, PG_URL = process.env.E2E_PG_URL;
const BOARDS = Number(process.env.BOARDS || 14);
if (!SECRET || !PG_URL) { console.error('E2E_JWT_SECRET and E2E_PG_URL are required.'); process.exit(2); }

let pass = 0, fail = 0;
const check = (name, ok, detail = '') => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${!ok && detail ? ' — ' + String(detail).slice(0, 600) : ''}`); ok ? pass++ : fail++; return ok; };
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
function mintJwt(sub, login) {
  const now = Math.floor(Date.now() / 1000); const head = b64({ alg: 'HS256', typ: 'JWT' }), body = b64({ sub, login, iat: now, exp: now + 7200 });
  return `${head}.${body}.${crypto.createHmac('sha256', SECRET).update(`${head}.${body}`).digest('base64url')}`;
}
pg.types.setTypeParser(20, (v) => parseInt(v, 10));
const db = new pg.Client({ connectionString: PG_URL, ssl: false });
await db.connect();
const user = async (gid, login) => (await db.query(`INSERT INTO users (github_id, login, name) VALUES ($1, $2, $2)
  ON CONFLICT (github_id) DO UPDATE SET login = EXCLUDED.login RETURNING id`, [gid, login])).rows[0].id;
const ada = await user(9611, 'mcp-trial-ada'), bob = await user(9612, 'mcp-trial-bob');
await db.query(`DELETE FROM projects WHERE owner_id = ANY($1)`, [[ada, bob]]);
await db.query(`UPDATE users SET cad_enabled = true WHERE id = ANY($1)`, [[ada, bob]]);
const adaJwt = mintJwt(ada, 'mcp-trial-ada'), bobJwt = mintJwt(bob, 'mcp-trial-bob');

/** A 20 x 10 x 5 mm box as STEP text, written by OpenCascade here (no file from anywhere else). */
async function boxStep() {
  const fs = await import('node:fs'); const path = await import('node:path');
  const dist = path.join(path.dirname(new URL(import.meta.url).pathname), '..', 'node_modules', 'replicad-opencascadejs', 'dist');
  const init = (await import(path.join(dist, 'replicad_single.js'))).default;
  const oc = await init({ wasmBinary: fs.readFileSync(path.join(dist, 'replicad_single.wasm')) });
  const box = new oc.BRepPrimAPI_MakeBox(new oc.gp_Pnt(0, 0, 0), new oc.gp_Pnt(20, 10, 5)).Shape();
  const w = new oc.STEPControl_Writer();
  w.Transfer(box, oc.STEPControl_StepModelType.STEPControl_AsIs, true, new oc.Message_ProgressRange());
  w.Write('/box.step');
  return new TextDecoder().decode(oc.FS.readFile('/box.step'));
}

let rpcId = 0;
async function call(token, name, args) {
  const r = await fetch(`${BASE}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${token}`, 'mcp-protocol-version': '2025-06-18' },
    body: JSON.stringify({ jsonrpc: '2.0', id: ++rpcId, method: 'tools/call', params: { name, arguments: args } }) });
  let j;
  if ((r.headers.get('content-type') || '').includes('text/event-stream')) {
    const text = await r.text(); const ev = text.split(/\n\n/).map((f) => f.split('\n').filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trim()).join('')).filter(Boolean).map((d) => JSON.parse(d));
    j = ev.find((e) => e.id !== undefined) || {};
  } else j = await r.json();
  if (!j.result) return { isError: true, text: JSON.stringify(j.error) };
  const text = (j.result.content.find((c) => c.type === 'text') || {}).text || ''; let data = null; try { data = JSON.parse(text); } catch { /* prose */ }
  return { isError: !!j.result.isError, text, data };
}
const docsOf = async (pid) => (await db.query(`SELECT id, path, doc_type FROM documents WHERE project_id = $1 ORDER BY path`, [pid])).rows;
const live = (rows) => rows.filter((d) => !d.path.startsWith('.trash.collab/'));

// ------------------------------------------------------------------ create_pcb

const made = await call(adaJwt, 'create_project', { name: 'mcp-trial-multi', private: true });
check('a throwaway project is made', !made.isError, made.text);
const P = made.data.project_id;

{
  const t0 = Date.now(); const all = [];
  for (let i = 1; i <= BOARDS; i++) {
    const name = `Board ${String(i).padStart(2, '0')}`;
    const r = await call(adaJwt, 'create_pcb', { project: P, name });
    all.push(r);
    if (!check(`create_pcb ${name}: exact paths returned`, !r.isError && r.data.created === true && r.data.pcb === name
      && r.data.documents.project_file === `${name}/${name}.kicad_pro` && r.data.documents.schematic === `${name}/${name}.kicad_sch` && r.data.documents.board === `${name}/${name}.kicad_pcb`, r.text)) break;
  }
  const rows = live(await docsOf(P));
  check(`${BOARDS} PCBs: ${BOARDS * 3} new documents beside the project's own three`, rows.length === BOARDS * 3 + 3, rows.map((d) => d.path).join(', '));
  console.log(`      (${BOARDS} boards in ${((Date.now() - t0) / 1000).toFixed(1)} s)`);
  const listed = await call(adaJwt, 'create_pcb', { project: P, action: 'list' });
  check('action list names every PCB with its exact paths', !listed.isError && listed.data.pcbs.length === BOARDS + 1 && listed.data.pcbs.some((x) => x.board === 'Board 07/Board 07.kicad_pcb' && x.address.board === 'Board 07/board'), listed.text);
}

{
  const before = live(await docsOf(P)).length;
  const again = await call(adaJwt, 'create_pcb', { project: P, name: 'Board 03' });
  check('the same name again returns the same files and makes nothing', !again.isError && again.data.created === false && again.data.already_existed === true && again.data.documents.board === 'Board 03/Board 03.kicad_pcb' && live(await docsOf(P)).length === before, again.text);
  const cased = await call(adaJwt, 'create_pcb', { project: P, name: 'board 03' });
  check('the same name in another letter case is refused with the name to use', cased.isError && /Board 03/.test(cased.text), cased.text);
  // a half-made PCB: its board file gone, made again on the next call, the others kept
  const half = (await docsOf(P)).find((d) => d.path === 'Board 05/Board 05.kicad_pcb');
  const sch = (await docsOf(P)).find((d) => d.path === 'Board 05/Board 05.kicad_sch');
  await db.query(`DELETE FROM documents WHERE id = $1`, [half.id]);
  const mend = await call(adaJwt, 'create_pcb', { project: P, name: 'Board 05' });
  check('a missing file of a PCB is made, the ones it has are kept', !mend.isError && mend.data.made.length === 1 && mend.data.made[0] === 'Board 05/Board 05.kicad_pcb' && (await docsOf(P)).some((d) => d.id === sch.id), mend.text);
  const dry = await call(adaJwt, 'create_pcb', { project: P, name: 'Dry one', dry_run: true });
  check('dry_run says what would be made and makes nothing', !dry.isError && dry.data.would_create.length === 3 && dry.data.created === false && !live(await docsOf(P)).some((d) => d.path.startsWith('Dry one/')), dry.text);
  const bad = await call(adaJwt, 'create_pcb', { project: P, name: '   ' });
  check('an empty name is refused', bad.isError, bad.text);
  for (const name of ['Main.collab', 'Main-backups', 'Main..v2', '..']) {
    const invalid = await call(adaJwt, 'create_pcb', { project: P, name, dry_run: true });
    check(`a PCB folder that cannot hold new sheets is refused (${name})`, invalid.isError, invalid.text);
  }
  // a folder that is another KiCad project
  await fetch(`${BASE}/api/projects/${P}/pcbs`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${adaJwt}` }, body: JSON.stringify({ name: 'Other', stem: 'legacy' }) });
  const other = await call(adaJwt, 'create_pcb', { project: P, name: 'Other' });
  check('a folder holding another KiCad project is refused', other.isError && /another KiCad project/.test(other.text), other.text);
  const nested = await call(adaJwt, 'create_pcb', { project: P, name: 'Inner', folder: 'boards/rev-a' });
  check('a PCB in a sub-folder', !nested.isError && nested.data.documents.board === 'boards/rev-a/Inner/Inner.kicad_pcb', nested.text);
}

{
  // each PCB its own design: R1 and a net named after the board, on every schematic; every board then synced
  const t0 = Date.now(); let ok = 0;
  for (let i = 1; i <= BOARDS; i++) {
    const name = `Board ${String(i).padStart(2, '0')}`;
    const r = await call(adaJwt, 'apply_changes', { project: P, document: `${name}/schematic`, title: 'R1 and a label', edits: [
      { op: 'add_symbol', lib_id: 'Device:R', x: 100.33, y: 100.33, reference: 'R1', value: `${i}k`, fields: { Footprint: 'Resistor_SMD:R_0402_1005Metric' } },
      { op: 'add_wire', points: [[100.33, 96.52], [100.33, 91.44]] }, { op: 'add_label', kind: 'label', text: `NET_B${i}`, x: 100.33, y: 91.44 },
      { op: 'add_wire', points: [[100.33, 104.14], [100.33, 109.22]] }, { op: 'add_label', kind: 'label', text: 'GND_LOCAL', x: 100.33, y: 109.22 }] });
    const s = await call(adaJwt, 'apply_changes', { project: P, document: `${name}/board`, title: 'sync', edits: [{ op: 'update_from_schematic' }] });
    if (r.isError || s.isError) { check(`${name}: schematic and board sync`, false, r.text + ' | ' + s.text); continue; }
    const comps = await call(adaJwt, 'list_components', { project: P, document: `${name}/board` });
    const nets = await call(adaJwt, 'list_nets', { project: P, document: `${name}/board` });
    const refs = JSON.stringify(comps.data); const netText = JSON.stringify(nets.data);
    const own = netText.includes(`NET_B${i}`) && !Array.from({ length: BOARDS }, (_, k) => k + 1).some((k) => k !== i && new RegExp(`NET_B${k}\\b`).test(netText));
    if (check(`${name}: one R1 (${i}k) and only its own nets`, /"R1"/.test(refs) && refs.includes(`${i}k`) && !/"R2"/.test(refs) && own, refs.slice(0, 300) + ' | ' + netText.slice(0, 300))) ok++;
  }
  console.log(`      (${ok}/${BOARDS} boards designed and checked in ${((Date.now() - t0) / 1000).toFixed(1)} s)`);
}

{
  // permissions: Bob reads Ada's project as a viewer
  await db.query(`INSERT INTO permissions (project_id, user_id, role, created_by) VALUES ($1, $2, 'viewer', $3)`, [P, bob, ada]);
  const r = await call(bobJwt, 'create_pcb', { project: P, name: 'Bobs' });
  check('a viewer cannot add a PCB', r.isError && /view/.test(r.text), r.text);
  const dry = await call(bobJwt, 'create_pcb', { project: P, name: 'Bobs', dry_run: true });
  check('a viewer cannot dry-run either (nothing is made)', dry.isError && !live(await docsOf(P)).some((d) => d.path.startsWith('Bobs/')), dry.text);
  const rm = await call(bobJwt, 'create_pcb', { project: P, name: 'Board 14', action: 'remove' });
  check('a viewer cannot remove a PCB', rm.isError, rm.text);
  const ls = await call(bobJwt, 'create_pcb', { project: P, action: 'list' });
  check('a viewer is refused the whole tool (it is a writing tool); get_project lists the paths', ls.isError, ls.text);
}

{
  // taking one back: an untouched PCB goes to the trash; an edited one only with force; both come back
  await call(adaJwt, 'create_pcb', { project: P, name: 'Scratch' });
  const dry = await call(adaJwt, 'create_pcb', { project: P, name: 'Scratch', action: 'remove', dry_run: true });
  check('remove dry_run lists the three files and changes nothing', !dry.isError && dry.data.documents.length === 3 && live(await docsOf(P)).some((d) => d.path === 'Scratch/Scratch.kicad_pcb'), dry.text);
  const rm = await call(adaJwt, 'create_pcb', { project: P, name: 'Scratch', action: 'remove' });
  check('an untouched PCB is taken back into the trash', !rm.isError && rm.data.removed.length === 3 && !live(await docsOf(P)).some((d) => d.path.startsWith('Scratch/')), rm.text);
  const edited = await call(adaJwt, 'create_pcb', { project: P, name: 'Board 02', action: 'remove' });
  check('an edited PCB is not removed without force', edited.isError && /edited/.test(edited.text), edited.text);
  const forced = await call(adaJwt, 'create_pcb', { project: P, name: 'Board 02', action: 'remove', force: true });
  check('with force it goes to the trash', !forced.isError && forced.data.batch, forced.text);
  const back = await call(adaJwt, 'cad_trash', { project: P, action: 'restore', batch: forced.data.batch });
  const comps = await call(adaJwt, 'list_components', { project: P, document: 'Board 02/board' });
  check('restored with its design: R1 is still on Board 02', !back.isError && back.data.restored.length === 3 && /"R1"/.test(JSON.stringify(comps.data)), back.text + ' | ' + comps.text.slice(0, 200));
  const again = await call(adaJwt, 'create_pcb', { project: P, name: 'Scratch' });
  check('the name of a trashed PCB can be used again', !again.isError && again.data.created === true, again.text);
  const restoreClash = await call(adaJwt, 'cad_trash', { project: P, action: 'restore', batch: rm.data.batch });
  check('restoring over a document that now stands there is refused', restoreClash.isError && /rename or remove/.test(restoreClash.text), restoreClash.text);
}

{
  // A child with the same Sheetfile on two PCBs must be two documents.
  const folders = ['Board 01', 'boards/rev-a/Inner'];
  for (const folder of folders) {
    const added = await call(adaJwt, 'apply_changes', { project: P, document: `${folder}/schematic`, edits: [{ op: 'add_sheet', name: 'Power' }] });
    check(`a Power sheet can be created on ${folder}`, !added.isError && added.data.applied, added.text);
  }
  const rows = live(await docsOf(P));
  const [first, second] = folders.map(folder => rows.find(d => d.path === `${folder}/power.kicad_sch`));
  check('equal sheet names stay in separate PCB folders', first && second && first.id !== second.id && !rows.some(d => d.path === 'power.kicad_sch'), rows.map(d => d.path));
  if (first && second) {
    const prune = async (doc, path) => (await fetch(`${BASE}/api/docs/${doc.id}/remove-unused-sheet?path=${encodeURIComponent(path)}`, {
      method: 'POST', headers: { authorization: `Bearer ${adaJwt}` },
    })).json();
    const moved = await prune(second, first.path);
    check('a stale prune request for the wrong folder keeps the sheet', moved.ok === false && /moved/.test(moved.reason), moved.reason);
    const root = rows.find(d => d.path === 'boards/rev-a/Inner/Inner.kicad_sch');
    const top = await prune(root, root.path);
    check('the nested PCB root cannot be pruned', top.ok === false && /top-level/.test(top.reason), top.reason);
    const referenced = await prune(second, second.path);
    check('the nested sheet is protected by its own parent', referenced.ok === false && referenced.reason.includes(root.path), referenced.reason);
  }
}

// ------------------------------------------------------------------ cad_remove_documents / cad_trash

const made2 = await call(adaJwt, 'create_project', { name: 'mcp-trial-cad', private: true });
const Q = made2.data.project_id;
{
  const lid = await call(adaJwt, 'cad_create_part_studio', { project: Q, name: 'Lid' });
  const built = await call(adaJwt, 'cad_edit_features', { project: Q, document: 'Lid.jpart', edits: [
    { op: 'add', type: 'sketch', ref: 's', plane: 'top', shapes: [{ type: 'rectangle', x1: 0, y1: 0, x2: 40, y2: 30 }] },
    { op: 'add', type: 'extrude', ref: 'b', name: 'Lid', params: { profile: '$s', depth: 3 } }] });
  check('a part studio with a body', !lid.isError && !built.isError, built.text.slice(0, 300));
  const content = await boxStep();
  const imp = await call(adaJwt, 'cad_import', { project: Q, content, name: 'Bracket' });
  check('a STEP model stored and a part studio importing it', !imp.isError, imp.text.slice(0, 300));
  await call(adaJwt, 'cad_create_assembly', { project: Q, name: 'Arm' });
  const ins = await call(adaJwt, 'cad_edit_assembly', { project: Q, document: 'Arm.jasm', edits: [{ op: 'insert', part: 'Lid.jpart' }] });
  check('an assembly placing the part studio', !ins.isError, ins.text.slice(0, 300));
  await call(adaJwt, 'cad_create_part_studio', { project: Q, name: 'Spare' });
  await call(adaJwt, 'cad_create_part_studio', { project: Q, name: 'Spare 2' });
}
const model = live(await docsOf(Q)).find((d) => d.doc_type === 'model3d');
check('the STEP model is a document of the project', !!model, JSON.stringify(live(await docsOf(Q)).map((d) => d.path)));
{
  const near = await call(adaJwt, 'cad_remove_documents', { project: Q, paths: ['lid.jpart'] });
  check('a path in another letter case is refused with the exact one', near.isError && /Lid\.jpart/.test(near.text), near.text);
  const nope = await call(adaJwt, 'cad_remove_documents', { project: Q, paths: ['Nothing.jpart'] });
  check('a path that is not there is refused', nope.isError && /no document/.test(nope.text), nope.text);
  const wrongKind = await call(adaJwt, 'cad_remove_documents', { project: Q, paths: ['mcp-trial-cad/mcp-trial-cad.kicad_pcb'] });
  check('a board is not removed by this tool', wrongKind.isError && /is a kicad_pcb/.test(wrongKind.text), wrongKind.text);

  const dry = await call(adaJwt, 'cad_remove_documents', { project: Q, paths: ['Lid.jpart', model.path], dry_run: true });
  const deps = dry.data && dry.data.dependents || [];
  check('dry run: the assembly placing Lid and the part studio importing the model are listed, nothing moves',
    !dry.isError && deps.some((d) => d.document === 'Arm.jasm' && d.references.includes('Lid.jpart')) && deps.some((d) => d.document === 'Bracket.jpart' && d.references.includes(model.path)) && dry.data.blocked.length === 1 && live(await docsOf(Q)).some((d) => d.path === 'Lid.jpart'), dry.text);
  const refused = await call(adaJwt, 'cad_remove_documents', { project: Q, paths: ['Lid.jpart'] });
  check('a referenced part studio is not removed without force', refused.isError && /Arm\.jasm/.test(refused.text) && live(await docsOf(Q)).some((d) => d.path === 'Lid.jpart'), refused.text);
  const together = await call(adaJwt, 'cad_remove_documents', { project: Q, paths: ['Lid.jpart', 'Arm.jasm'], dry_run: true });
  check('removing the assembly in the same batch clears the dependency', !together.isError && together.data.dependents.length === 0 && together.data.blocked.length === 0, together.text);

  const batch = await call(adaJwt, 'cad_remove_documents', { project: Q, paths: ['Spare.jpart', 'Spare 2.jpart', 'Lid.jpart', 'Arm.jasm'] });
  const left = live(await docsOf(Q)).map((d) => d.path);
  check('a batch of four goes to the trash together', !batch.isError && batch.data.removed.length === 4 && !['Spare.jpart', 'Spare 2.jpart', 'Lid.jpart', 'Arm.jasm'].some((p) => left.includes(p)), batch.text);
  const proj = await call(adaJwt, 'get_project', { project: Q });
  check('trashed documents are not listed in the project', !proj.isError && !/Spare|\.trash/.test(proj.text), proj.text.slice(0, 400));
  const ls = await call(adaJwt, 'cad_trash', { project: Q });
  check('the trash lists the batch with its original paths', !ls.isError && ls.data.batches.length === 1 && ls.data.batches[0].documents.length === 4 && ls.data.batches[0].by === 'mcp-trial-ada', ls.text);
  const some = await call(adaJwt, 'cad_trash', { project: Q, action: 'restore', batch: batch.data.batch, paths: ['Lid.jpart', 'Arm.jasm'] });
  const feats = await call(adaJwt, 'cad_get_features', { project: Q, document: 'Lid.jpart' });
  const asm = await call(adaJwt, 'cad_get_assembly', { project: Q, document: 'Arm.jasm' });
  check('part of a batch restored: Lid keeps its features, Arm still places it', !some.isError && some.data.restored.length === 2 && /Lid/.test(feats.text) && /extrude/i.test(feats.text) && !asm.isError && /Lid/.test(asm.text), some.text + ' | ' + feats.text.slice(0, 200) + ' | ' + asm.text.slice(0, 200));

  const purgeNo = await call(adaJwt, 'cad_trash', { project: Q, action: 'purge', batch: batch.data.batch });
  check('purge without confirm deletes nothing', purgeNo.isError && /confirm/.test(purgeNo.text) && (await docsOf(Q)).filter((d) => d.path.startsWith('.trash.collab/')).length === 2, purgeNo.text);
  const purged = await call(adaJwt, 'cad_trash', { project: Q, action: 'purge', batch: batch.data.batch, confirm: true });
  check('purge with confirm deletes the rest of the batch for good', !purged.isError && purged.data.purged === 2 && (await docsOf(Q)).filter((d) => d.path.startsWith('.trash.collab/')).length === 0, purged.text);

  const permNo = await call(adaJwt, 'cad_remove_documents', { project: Q, paths: ['Bracket.jpart'], permanent: true });
  check('permanent removal without confirm is refused', permNo.isError && /confirm/.test(permNo.text), permNo.text);
  const forced = await call(adaJwt, 'cad_remove_documents', { project: Q, paths: [model.path], force: true });
  check('a referenced model is removed with force, and its dependents are named', !forced.isError && forced.data.dependents.some((d) => d.document === 'Bracket.jpart'), forced.text);
  await call(adaJwt, 'cad_trash', { project: Q, action: 'restore', batch: forced.data.batch });
  const perm = await call(adaJwt, 'cad_remove_documents', { project: Q, paths: ['Bracket.jpart'], permanent: true, confirm: true });
  check('permanent with confirm deletes for good (nothing in the trash)', !perm.isError && !perm.data.batch && !(await docsOf(Q)).some((d) => d.path.endsWith('Bracket.jpart')), perm.text);

  await db.query(`INSERT INTO permissions (project_id, user_id, role, created_by) VALUES ($1, $2, 'viewer', $3)`, [Q, bob, ada]);
  const bobRm = await call(bobJwt, 'cad_remove_documents', { project: Q, paths: ['Lid.jpart'] });
  const bobDry = await call(bobJwt, 'cad_remove_documents', { project: Q, paths: ['Lid.jpart'], dry_run: true });
  const bobPurge = await call(bobJwt, 'cad_trash', { project: Q, action: 'purge', all: true, confirm: true });
  check('a viewer cannot remove, dry-run against the server or purge', bobRm.isError && bobDry.isError && bobPurge.isError && live(await docsOf(Q)).some((d) => d.path === 'Lid.jpart'), [bobRm.text, bobDry.text, bobPurge.text].join(' | '));
  const http = await fetch(`${BASE}/api/projects/${Q}/docs/remove`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${bobJwt}` }, body: JSON.stringify({ paths: ['Lid.jpart'] }) });
  check('the server refuses a viewer directly too (403)', http.status === 403, http.status);
}

console.log(`\n${pass} passed, ${fail} failed`);
await db.end();
process.exit(fail ? 1 : 0);
