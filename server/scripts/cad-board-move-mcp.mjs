// End-to-end proof of cad_move_board_part on the real MCP endpoint: an AI assistant, with nothing but JSON-RPC,
// puts a board in an enclosure, asks where its connector is and moves it in line with the hole in the wall; the
// board then has it there, for everybody.
//
//   1. A part studio: the board as a Board feature, a wall with a round hole, a lid with a light hole, a sketch.
//      The connector goes in line with the wall's hole, the LED under the lid's, a pad onto a sketch point; a dry run
//      first; what each refusal says; undo_changes and redo_changes; a change somebody else made meanwhile stays.
//   2. An assembly: the board inserted with { op: "insert", board }, the enclosure's parts beside it, and a mate on
//      a face of the board; the connector is moved in line with the hole of a placed part.
//   3. A person who may only view cannot move anything.
//
// The board is made for this test.  Server as for cad-mcp-e2e.mjs (KC_DEV_LOGIN=1, a throwaway database, node on its
// PATH, `npm run build` done for the tool host and its kernel):
//   E2E_PG_URL=… E2E_JWT_SECRET=… [E2E_BASE=http://127.0.0.1:8099] [SHOTS=dir] node scripts/cad-board-move-mcp.mjs
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { setCad } from './cad-setting.mjs';

const BASE = (process.env.E2E_BASE || 'http://127.0.0.1:8099').replace(/\/$/, '');
const SECRET = process.env.E2E_JWT_SECRET, PG_URL = process.env.E2E_PG_URL, SHOTS = process.env.SHOTS || '';
if (!SECRET || !PG_URL) { console.error('E2E_JWT_SECRET and E2E_PG_URL are required.'); process.exit(2); }
if (SHOTS) fs.mkdirSync(SHOTS, { recursive: true });

let pass = 0, fail = 0;
const check = (name, ok, detail = '') => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ' — ' + String(detail).slice(0, 900) : ''}`); ok ? pass++ : fail++; return ok; };
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
function jwt(sub, login) {
  const now = Math.floor(Date.now() / 1000), head = b64({ alg: 'HS256', typ: 'JWT' }), body = b64({ sub, login, iat: now, exp: now + 3600 });
  return `${head}.${body}.${crypto.createHmac('sha256', SECRET).update(`${head}.${body}`).digest('base64url')}`;
}
const sql = (text) => execFileSync('psql', [PG_URL, '-Atc', text], { encoding: 'utf8' }).trim();
const run = Date.now() % 400000000;
function person(name, n) {
  const login = `${name}-${run}`, github = 1500000000 + run + n;
  sql(`INSERT INTO users (github_id, login, name) VALUES (${github}, '${login}', '${login}') ON CONFLICT (github_id) DO NOTHING`);
  return { login, token: jwt(Number(sql(`SELECT id FROM users WHERE github_id = ${github}`)), login) };
}
const ada = person('bm-ada', 0), eve = person('bm-eve', 400000000);
await setCad(BASE, ada.token); await setCad(BASE, eve.token);

let rpcId = 0;
async function tool(name, args, who = ada) {
  const r = await fetch(`${BASE}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json', authorization: `Bearer ${who.token}` }, body: JSON.stringify({ jsonrpc: '2.0', id: ++rpcId, method: 'tools/call', params: { name, arguments: args } }) });
  const j = JSON.parse(await r.text());
  if (j.error) return { error: j.error.message, data: null, image: null };
  const text = j.result.content.find((c) => c.type === 'text'), image = j.result.content.find((c) => c.type === 'image');
  if (j.result.isError) return { error: text ? text.text : 'failed', data: null, image: null };
  let data = null; try { data = JSON.parse(text.text); } catch { data = text.text; }
  return { error: null, data, image: image ? Buffer.from(image.data, 'base64') : null };
}
const shot = (name, t) => { if (SHOTS && t && t.image) fs.writeFileSync(path.join(SHOTS, name), t.image); };
const near = (a, b, eps = 2e-3) => typeof a === 'number' && Math.abs(a - b) <= eps;
const at = (r, x, y, angle) => !!r.data && near(r.data.at.x, x) && near(r.data.at.y, y) && (angle === undefined || near(r.data.at.angle, angle));

// ---------------------------------------------------------------- the board: 60 × 40 mm, its middle at 130, 80
let n = 0;
const uu = () => `00000000-0000-4000-8000-${String(++n).padStart(12, '0')}`;
const fp = (lib, ref, x, y, rot, w, h, pads, extra = '') => `  (footprint "${lib}" ${extra}(layer "F.Cu") (uuid "${uu()}") (at ${x} ${y}${rot ? ' ' + rot : ''})
    (property "Reference" "${ref}" (at 0 ${-h / 2 - 1} ${rot}) (layer "F.SilkS") (uuid "${uu()}") (effects (font (size 1 1) (thickness 0.15))))
    (attr smd)
    (fp_rect (start ${-w / 2} ${-h / 2}) (end ${w / 2} ${h / 2}) (stroke (width 0.05) (type default)) (fill no) (layer "F.CrtYd") (uuid "${uu()}"))
    ${pads.join('\n    ')})`;
const smd = (num, x, y, w, h, net) => `(pad "${num}" smd rect (at ${x} ${y}) (size ${w} ${h}) (layers "F.Cu" "F.Mask" "F.Paste") (net ${net} "${net === 1 ? 'GND' : 'VBUS'}") (uuid "${uu()}"))`;
const edge = (a, b) => `  (gr_line (start ${a[0]} ${a[1]}) (end ${b[0]} ${b[1]}) (stroke (width 0.1) (type default)) (layer "Edge.Cuts") (uuid "${uu()}"))`;
const C = [[100, 60], [160, 60], [160, 100], [100, 100]];
const BOARD = `(kicad_pcb (version 20241229) (generator "pcbnew") (generator_version "9.0") (general (thickness 1.6)) (paper "A4")
  (layers (0 "F.Cu" signal) (2 "B.Cu" signal) (13 "F.Paste" user) (15 "B.Paste" user) (5 "F.SilkS" user) (7 "B.SilkS" user) (1 "F.Mask" user) (3 "B.Mask" user) (25 "Edge.Cuts" user) (31 "F.CrtYd" user) (29 "B.CrtYd" user) (35 "F.Fab" user) (33 "B.Fab" user))
  (setup (pad_to_mask_clearance 0)) (net 0 "") (net 1 "GND") (net 2 "VBUS")
${C.map((p, i) => edge(p, C[(i + 1) % 4])).join('\n')}
${fp('Connector_USB:USB_C_Receptacle', 'J1', 106, 88, 90, 9, 7.4, [smd(1, -3, -3, 0.6, 1.2, 1), smd(2, 3, -3, 0.6, 1.2, 2)])}
${fp('LED_SMD:LED_D5.0mm', 'D1', 150, 90, 0, 5.4, 5.4, [smd(1, -1.6, 0, 1.4, 1.6, 2), smd(2, 1.6, 0, 1.4, 1.6, 1)])}
${fp('Package_SO:SOIC-8', 'U1', 132, 72, 0, 7, 5.4, [smd(1, -2.7, 0, 1.5, 0.6, 1), smd(2, 2.7, 0, 1.5, 0.6, 2)], '(locked yes) ')}
${fp('Resistor_SMD:R_0603', 'R1', 116, 68, 0, 3, 1.6, [smd(1, -0.8, 0, 0.9, 0.95, 1), smd(2, 0.8, 0, 0.9, 0.95, 2)])}
  (segment (start 103 91) (end 103 96) (width 0.3) (layer "F.Cu") (net 1) (uuid "${uu()}"))
)
`;

try {
  const form = new FormData();
  form.append('name', `Board part from MCP ${run}`);
  form.append('file', new Blob([BOARD]), 'gadget/gadget.kicad_pcb');
  form.append('file', new Blob([JSON.stringify({ meta: { filename: 'gadget.kicad_pro', version: 3 } })]), 'gadget/gadget.kicad_pro');
  const made = await (await fetch(`${BASE}/api/projects`, { method: 'POST', headers: { authorization: `Bearer ${ada.token}` }, body: form })).json();
  const project = made.projectId, pcb = made.docs.find((d) => d.path.endsWith('.kicad_pcb'));
  check('a board made for this test is uploaded', !!project && !!pcb);
  const move = (args, who) => tool('cad_move_board_part', { project, ...args }, who);

  // ---------------------------------------------------------------- the guide, and a model with nothing to move
  const page = await tool('cad_reference', { topic: 'boards' });
  check('the page about boards says how', typeof page.data === 'string' && /cad_move_board_part/.test(page.data) && /board-reference/.test(page.data) && /op: "insert", board/.test(page.data) && page.data.length < 6000, `${page.data?.length} characters`);
  await tool('cad_create_part_studio', { project, name: 'Case' });
  const none = await move({ document: 'Case', part: 'J1' });
  check('with no board in the model it says how to put one there', /No circuit board stands in this model/.test(none.error || '') && /board-reference/.test(none.error || ''), none.error);

  // ---------------------------------------------------------------- the enclosure, as an assistant would build it
  const built = await tool('cad_edit_features', { project, document: 'Case', edits: [
    { op: 'add', type: 'board-reference', name: 'Main board', params: { board: pcb.path, plane: 'top', z: 4 } },
    { op: 'add', type: 'sketch', ref: 's1', plane: 'top', shapes: [{ type: 'rectangle', x1: -35, y1: -23, x2: -33, y2: 23 }] },
    { op: 'add', type: 'extrude', ref: 'wall', name: 'Wall', params: { profile: '$s1', depth: 20 } },
    { op: 'add', type: 'sketch', ref: 's2', plane: 'right', shapes: [{ type: 'circle', cx: 4, cy: 7.2, r: 4.5 }] },
    { op: 'add', type: 'extrude', name: 'Plug hole', params: { profile: '$s2', operation: 'remove', endType: 'through', flip: true, targets: ['$wall'] } },
    { op: 'add', type: 'sketch', ref: 's3', plane: 'top', shapes: [{ type: 'rectangle', x1: 4, y1: -23, x2: 33, y2: 23 }, { type: 'circle', cx: 14, cy: 6, r: 1.5 }] },
    { op: 'add', type: 'extrude', name: 'Lid', params: { profile: '$s3', depth: 2, startType: 'offset', startOffset: 20 } },
    { op: 'add', type: 'sketch', name: 'Layout', plane: 'top', shapes: [{ type: 'line', x1: -20, y1: -10, x2: -5, y2: -10 }] },
  ] });
  check('the board and an enclosure round it are built from their descriptions', !built.error && JSON.stringify(built.data).match(/"status":"error"/) === null, built.error || JSON.stringify(built.data).slice(0, 500));

  // ---------------------------------------------------------------- where is it, a dry run, the move
  const where = await move({ document: 'Case', part: 'J1' });
  check('asked only for a part, it says where the part is', at(where, 106, 88, 90) && near(where.data.middle_in_model[0], -24) && near(where.data.middle_in_model[1], -8) && near(where.data.middle_in_model[2], 5.6) && !where.data.moved, where.error || JSON.stringify(where.data));
  const hole = { kind: 'face', body: 'Wall', pick: { hole: true, diameter: 9 } };
  const dry = await move({ document: 'Case', part: 'J1', to: hole, square: true, dry_run: true });
  check('a dry run says where it would go, and what to look out for', !dry.error && dry.data.dry_run === true && at(dry, 106, 76, 90) && dry.data.mode === 'line' && near(dry.data.distance, 10) && /track end/.test(JSON.stringify(dry.data.warnings)), dry.error || JSON.stringify(dry.data));
  check('nothing has changed on the board', at(await move({ document: 'Case', part: 'J1' }), 106, 88, 90));
  const moved = await move({ document: 'Case', part: 'J1', to: hole, square: true });
  check('the connector goes in line with the hole and keeps its distance from it', !moved.error && at(moved, 106, 76, 90) && moved.data.moved === '12 mm up' && /^Round face of /.test(moved.data.lined_up_with) && !!moved.data.change_id, moved.error || JSON.stringify(moved.data));
  const onBoard = await tool('get_component', { project, document: 'board', ref: 'J1' });
  check('the board has it there, for the board tools too', !onBoard.error && /106/.test(JSON.stringify(onBoard.data)) && /76/.test(JSON.stringify(onBoard.data)), onBoard.error || JSON.stringify(onBoard.data).slice(0, 400));
  const j1Face = await tool('cad_find_geometry', { project, document: 'Case', kind: 'face', body: 'Main board parts', pick: { nearest: [-24, 4, 9] } });
  check('and in the model its box stands at the hole at the next call', !j1Face.error && /:part:J1:/.test(JSON.stringify(j1Face.data)), j1Face.error || JSON.stringify(j1Face.data).slice(0, 400));
  const view = await tool('cad_render_view', { project, document: 'Case', view: 'iso' });
  check('a picture of it can be asked for', !view.error && !!view.image, view.error); shot('mcp-board-in-line.png', view);

  // the other ways to say where
  const led = await move({ document: 'Case', part: 'D1', to: { kind: 'face', body: 'Lid', pick: { hole: true, diameter: 3 } } });
  check('the LED goes right under its hole in the lid', !led.error && led.data.mode === 'on' && near(led.data.middle[0], 144) && near(led.data.middle[1], 74), led.error || JSON.stringify(led.data));
  const pad = await move({ document: 'Case', part: 'R1', by: 'pad 1', to: { kind: 'sketch', feature: 'Layout', entity: 'p1' } });
  check('a pad goes onto a sketch point', !pad.error && at(pad, 110.8, 90, 0), pad.error || JSON.stringify(pad.data));
  const place = await move({ document: 'Case', part: 'R1', x: 120, y: 95, angle: 90, side: 'back' });
  check('a part goes to a place on the board, turned and on the other side', !place.error && at(place, 120, 95, 90) && place.data.at.side === 'back' && near(place.data.middle_in_model[2], 4), place.error || JSON.stringify(place.data));

  // ---------------------------------------------------------------- what it refuses, and says
  const no = async (what, args, re) => { const r = await move({ document: 'Case', ...args }); check(what, !!r.error && re.test(r.error), r.error || JSON.stringify(r.data)); };
  await no('a locked part is refused, with what to ask the person', { part: 'U1', x: 131, y: 72 }, /U1 is locked.*anyway: true.*ask the person/s);
  await no('a part that is not there: the ones that are', { part: 'J7' }, /no part "J7".*D1, J1, R1, U1/s);
  await no('a pick that finds nothing says what there is', { part: 'J1', to: { kind: 'face', body: 'Wall', pick: { hole: true, diameter: 5 } } }, /hole|match/i);
  await no('several faces are too many', { part: 'J1', to: { kind: 'face', body: 'Wall', pick: { type: 'plane', all: true } } }, /finds \d+ faces, and the part lines up with one/);
  const locked = await move({ document: 'Case', part: 'U1', x: 131, y: 72, anyway: true });
  check('a locked part is moved when that is said, and stays locked', !locked.error && at(locked, 131, 72) && locked.data.locked === true, locked.error || JSON.stringify(locked.data));

  // ---------------------------------------------------------------- undo and redo, and somebody else in between
  const undone = await tool('undo_changes', { project, change_id: moved.data.change_id });
  check('undo_changes puts the connector back', !undone.error && at(await move({ document: 'Case', part: 'J1' }), 106, 88, 90), undone.error || JSON.stringify(undone.data));
  const redone = await tool('redo_changes', { project, change_id: moved.data.change_id });
  check('redo_changes moves it again', !redone.error && at(await move({ document: 'Case', part: 'J1' }), 106, 76, 90), redone.error || JSON.stringify(redone.data));
  const listed = await tool('list_changes', { project });
  check('the change is listed as one of the board', !listed.error && /Move J1 on gadget\.kicad_pcb/.test(JSON.stringify(listed.data)), listed.error || JSON.stringify(listed.data).slice(0, 300));
  const theirs = await tool('apply_changes', { project, document: 'board', edits: [{ op: 'move', ref: 'J1', x: 107, y: 77 }] });
  const late = await tool('undo_changes', { project, change_id: moved.data.change_id });
  check('a part the board tools moved since is not put back over that', !theirs.error && at(await move({ document: 'Case', part: 'J1' }), 107, 77, 90), theirs.error || late.error || JSON.stringify(late.data));

  // ---------------------------------------------------------------- the same in an assembly
  await tool('cad_create_assembly', { project, name: 'Product' });
  const put = await tool('cad_edit_assembly', { project, document: 'Product', edits: [
    { op: 'insert', board: pcb.path, name: 'Main board', at: [0, 0, 4], fixed: true },
    { op: 'insert', part: 'Case', body: 'Wall', name: 'Wall', at: [3, 0, 0] },
    { op: 'insert', part: 'Case', body: 'Lid', name: 'Lid' },
  ] });
  check('a board is put into an assembly by its middle, beside the parts', !put.error, put.error || JSON.stringify(put.data).slice(0, 500));
  const inAsm = await move({ document: 'Product', part: 'J1' });
  check('there its place in the model is the assembly\'s', !inAsm.error && near(inAsm.data.middle_in_model[0], -23) && near(inAsm.data.middle_in_model[1], 3) && near(inAsm.data.middle_in_model[2], 5.6), inAsm.error || JSON.stringify(inAsm.data));
  const asmHole = await move({ document: 'Product', part: 'J1', to: { kind: 'face', instance: 'Wall', pick: { hole: true, diameter: 9 } }, distance: 8 });
  // the wall stands 3 mm nearer in the assembly: the middle of its hole is at x = -31, y = 4
  check('the connector goes in line with the hole of the placed part, 8 mm from it', !asmHole.error && near(asmHole.data.middle[0], 107) && near(asmHole.data.middle[1], 76) && near(asmHole.data.middle_in_model[1], 4), asmHole.error || JSON.stringify(asmHole.data));
  const mated = await tool('cad_edit_assembly', { project, document: 'Product', edits: [{ op: 'mate', type: 'fastened', name: 'Lid on the board', a: { instance: 'Main board', face: { side: 'top', type: 'plane', nearest: [0, 0, 5.6] } }, b: { instance: 'Lid', face: 'bottom' } }] });
  check('a face of the board can be mated', !mated.error && !/conflict/i.test(JSON.stringify(mated.data.solve || '')), mated.error || JSON.stringify(mated.data).slice(0, 500));
  const asmView = await tool('cad_render_view', { project, document: 'Product', view: 'iso' });
  check('a picture of the assembly has the board in it', !asmView.error && !!asmView.image, asmView.error); shot('mcp-board-assembly.png', asmView);
  const inside = await tool('cad_describe', { project, document: 'Product' });
  check('the assembly is described with its board', !inside.error && /Main board/.test(JSON.stringify(inside.data)) && !/not built/i.test(JSON.stringify(inside.data)), inside.error || JSON.stringify(inside.data).slice(0, 500));

  // ---------------------------------------------------------------- who may
  await fetch(`${BASE}/api/projects/${project}/invites`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${ada.token}` }, body: JSON.stringify({ login: eve.login, role: 'viewer' }) });
  const tries = await move({ document: 'Case', part: 'J1', x: 120, y: 80 }, eve), still = await move({ document: 'Case', part: 'J1' });
  check('a viewer cannot move it', !!tries.error && /can only view/.test(tries.error) && at(still, 107, 76, 90), tries.error || JSON.stringify(tries.data));
} catch (e) {
  check('the run went through', false, e.stack || e.message);
}
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
