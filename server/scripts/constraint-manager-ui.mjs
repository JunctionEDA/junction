// Browser test of the Constraint Manager (Inspect > Constraint Manager…) and Tune Match Group (Route menu): two people
// in two Chromium windows on one board.  Alice sets constraints in the spreadsheet and builds a match group of a DDR-
// like bus (eight nets, a strobe pair and a clock chain through a series resistor), saves, and tunes the group; Bob
// sees the rules arrive (his own Constraint Manager shows them) and the meanders appear live, and his DRC agrees.
// Screenshots of every step go to SHOTS.
//
// Needs a local server with KC_DEV_LOGIN=1 on a throwaway database:
//   E2E_PG_URL=… E2E_JWT_SECRET=… [SHOTS=/some/dir] node constraint-manager-ui.mjs
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execSync } from 'node:child_process';
import { createRequire } from 'node:module';
import pg from 'pg';

const { chromium } = createRequire(import.meta.url)('playwright');
const BASE = (process.env.E2E_BASE || 'http://127.0.0.1:8099').replace(/\/$/, '');
const SECRET = process.env.E2E_JWT_SECRET, PG_URL = process.env.E2E_PG_URL, SHOTS = process.env.SHOTS || '';
if (!SECRET || !PG_URL) { console.error('E2E_JWT_SECRET and E2E_PG_URL are required.'); process.exit(2); }
if (SHOTS) fs.mkdirSync(SHOTS, { recursive: true });
let pass = 0, fail = 0;
const check = (name, ok, detail = '') => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${!ok && detail ? ' — ' + detail : ''}`); ok ? pass++ : fail++; };
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
function mintJwt(sub, login) {
  const now = Math.floor(Date.now() / 1000), head = b64({ alg: 'HS256', typ: 'JWT' }), body = b64({ sub, login, iat: now, exp: now + 3600 });
  return `${head}.${body}.${crypto.createHmac('sha256', SECRET).update(`${head}.${body}`).digest('base64url')}`;
}
pg.types.setTypeParser(20, (v) => parseInt(v, 10));
const db = new pg.Client({ connectionString: PG_URL, ssl: false }); await db.connect();
const mkUser = async (ghId, login, name) => (await db.query(`INSERT INTO users (github_id, login, name) VALUES ($1, $2, $3) ON CONFLICT (github_id) DO UPDATE SET login = EXCLUDED.login RETURNING id`, [ghId, login, name])).rows[0].id;
const aliceId = await mkUser(9701, 'cm-alice', 'Alice'), bobId = await mkUser(9702, 'cm-bob', 'Bob');
await db.query('DELETE FROM projects WHERE owner_id = ANY($1)', [[aliceId, bobId]]);
const alice = mintJwt(aliceId, 'cm-alice'), bob = mintJwt(bobId, 'cm-bob');
const api = async (tok, url, o = {}) => {
  const r = await fetch(BASE + url, { method: o.method || (o.json ? 'POST' : 'GET'), headers: { Authorization: `Bearer ${tok}`, ...(o.json ? { 'Content-Type': 'application/json' } : {}) }, body: o.json ? JSON.stringify(o.json) : o.body });
  const t = await r.text(); let j = t; try { j = JSON.parse(t); } catch { /* text */ } return { status: r.status, j, text: t };
};

// ---------------------------------------------------------------- the board: U1 to U2, a bus fanned out to staggered pins
const uid = (() => { let n = 0; return (p) => `${p}-0000-4000-8000-${String(++n).padStart(12, '0')}`; })();
const seg = (x1, y1, x2, y2, net, w = 0.2) => `\t(segment (start ${x1} ${y1}) (end ${x2} ${y2}) (width ${w}) (layer "F.Cu") (net "${net}") (uuid "${uid('5e650000')}"))`;
const pad = (n, x, y, net) => `\t\t(pad "${n}" smd roundrect (at ${x} ${y}) (size 1.2 0.45) (layers "F.Cu" "F.Paste" "F.Mask") (roundrect_rratio 0.25) (net "${net}") (uuid "${uid('9ad00000')}"))`;
const fp = (ref, x, y, pads, value, w = 2.4, hgt = 14) => `\t(footprint "Junction:${value}" (layer "F.Cu") (uuid "${uid('f0000000')}") (at ${x} ${y})
\t\t(property "Reference" "${ref}" (at 0 ${-hgt / 2 - 1.2} 0) (layer "F.SilkS") (uuid "${uid('7e000000')}") (effects (font (size 1 1) (thickness 0.15))))
\t\t(property "Value" "${value}" (at 0 ${hgt / 2 + 1.2} 0) (layer "F.Fab") (uuid "${uid('7f000000')}") (effects (font (size 1 1) (thickness 0.15))))
\t\t(fp_rect (start ${-w / 2} ${-hgt / 2}) (end ${w / 2} ${hgt / 2}) (stroke (width 0.12) (type solid)) (fill no) (layer "F.SilkS") (uuid "${uid('7d000000')}"))
${pads.join('\n')})`;
const NETS = ['DQ0', 'DQ1', 'DQ2', 'DQ3', 'DQ4', 'DQ5', 'DQ6', 'DQ7', 'DQS_P', 'DQS_N', 'CLK_A', 'CLK_B', 'GND'];
const y0 = 20, pitch = 3;
const ends = [62, 55, 66, 51, 58, 64, 53, 60];   // where each DQ lands on U2's staggered pins
const u1 = [], u2 = [], segs = [];
NETS.slice(0, 8).forEach((n, i) => { const y = y0 + i * pitch; u1.push(pad(String(i + 1), 0.6, y - 30.5, n)); u2.push(pad(String(i + 1), ends[i] - 70, y - 30.5, n)); segs.push(seg(20.6, y, ends[i], y, n)); });
// the strobe pair, 0.2 mm tracks 0.2 mm apart, N a little short
const yp = y0 + 8 * pitch + 1;
u1.push(pad('9', 0.6, yp - 30.5, 'DQS_P'), pad('10', 0.6, yp + 0.65 - 30.5, 'DQS_N'));
segs.push(seg(20.6, yp, 63.6, yp, 'DQS_P'), seg(20.6, yp + 0.65, 62.1, yp + 0.65, 'DQS_N'));
u2.push(pad('9', -6.4, yp - 30.5, 'DQS_P'), pad('10', -7.9, yp + 0.65 - 30.5, 'DQS_N'));
// the clock: U1 to R1 (CLK_A), R1 to U2 (CLK_B)
const yc = yp + 4;
const r1 = `\t(footprint "Junction:R_0402" (layer "F.Cu") (uuid "${uid('f0000000')}") (at 38 ${yc})
\t\t(property "Reference" "R1" (at 0 -1.2 0) (layer "F.SilkS") (uuid "${uid('7e000000')}") (effects (font (size 0.8 0.8) (thickness 0.12))))
\t\t(property "Value" "22" (at 0 1.2 0) (layer "F.Fab") (uuid "${uid('7f000000')}") (effects (font (size 0.8 0.8) (thickness 0.12))))
\t\t(pad "1" smd roundrect (at -0.5 0) (size 0.55 0.6) (layers "F.Cu" "F.Paste" "F.Mask") (roundrect_rratio 0.25) (net "CLK_A") (uuid "pad-r1-1"))
\t\t(pad "2" smd roundrect (at 0.5 0) (size 0.55 0.6) (layers "F.Cu" "F.Paste" "F.Mask") (roundrect_rratio 0.25) (net "CLK_B") (uuid "pad-r1-2")))`;
u1.push(`\t\t(pad "11" smd roundrect (at 0.6 ${yc - 30.5}) (size 1.2 0.45) (layers "F.Cu" "F.Paste" "F.Mask") (roundrect_rratio 0.25) (net "CLK_A") (uuid "pad-u1-clk"))`);
u2.push(`\t\t(pad "11" smd roundrect (at -12.6 ${yc - 30.5}) (size 1.2 0.45) (layers "F.Cu" "F.Paste" "F.Mask") (roundrect_rratio 0.25) (net "CLK_B") (uuid "pad-u2-clk"))`);
segs.push(seg(20.6, yc, 37.5, yc, 'CLK_A'), seg(38.5, yc, 57.4, yc, 'CLK_B'));
const board = `(kicad_pcb (version 20260624) (generator "pcbnew") (generator_version "10.99")
\t(general (thickness 1.6) (legacy_teardrops no))
\t(paper "A4")
\t(layers (0 "F.Cu" signal) (2 "B.Cu" signal) (9 "F.Adhes" user "F.Adhesive") (13 "F.Paste" user) (1 "F.Mask" user) (5 "F.SilkS" user "F.Silkscreen") (25 "Edge.Cuts" user) (27 "Margin" user) (31 "F.CrtYd" user "F.Courtyard") (35 "F.Fab" user))
\t(setup (pad_to_mask_clearance 0))
${NETS.map((n, i) => `\t(net ${i + 1} "${n}")`).join('\n')}
${fp('U1', 20, 30.5, u1, 'Controller', 2.4, 38)}
${fp('U2', 70, 30.5, u2, 'Memory', 42, 38)}
${r1}
${segs.join('\n')}
\t(gr_rect (start 12 8) (end 92 58) (stroke (width 0.1) (type solid)) (fill no) (layer "Edge.Cuts") (uuid "${uid('ed000000')}"))
\t(net_chains (net_chain (name "CLK") (members (net "CLK_A") (net "CLK_B")) (terminal_pad "pad-u1-clk") (terminal_pad "pad-u2-clk")))
)
`;
const pro = JSON.stringify({ meta: { filename: 'bus.kicad_pro', version: 3 }, board: { design_settings: { rules: { min_clearance: 0.15 } } },
  net_settings: { classes: [{ name: 'Default', clearance: 0.2, track_width: 0.2, via_diameter: 0.6, via_drill: 0.3, diff_pair_width: 0.2, diff_pair_gap: 0.2, priority: 2147483647, schematic_color: 'rgba(0, 0, 0, 0.000)', pcb_color: 'rgba(0, 0, 0, 0.000)' }], meta: { version: 4 } } }, null, 2);
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-ui-'));
fs.writeFileSync(path.join(dir, 'bus.kicad_pcb'), board); fs.writeFileSync(path.join(dir, 'bus.kicad_pro'), pro);
fs.writeFileSync(path.join(dir, 'bus.kicad_dru'), '(version 1)\n# my own rules\n(rule "GND wide" (constraint track_width (min 0.3mm)) (condition "A.NetName == \'GND\'"))\n');
const zip = path.join(dir, 'p.zip'); execSync(`cd "${dir}" && zip -q "${zip}" bus.kicad_pcb bus.kicad_pro bus.kicad_dru`);
const form = new FormData(); form.append('name', 'Bus tuning'); form.append('archive', new Blob([fs.readFileSync(zip)]), 'p.zip');
const created = await api(alice, '/api/projects', { method: 'POST', body: form });
const pid = created.j.projectId, pcbDoc = created.j.docs && created.j.docs.find((d) => d.docType === 'kicad_pcb');
check('project uploaded', created.status === 200 && !!pcbDoc, created.text.slice(0, 300));
const link = await api(alice, `/api/projects/${pid}/links`, { json: { role: 'editor' } });
await api(bob, `/api/join/${link.j.token}`, { method: 'POST' });

// ---------------------------------------------------------------- browsers
const browser = await chromium.launch();
const errors = [];
async function open(jwt, who) {
  const ctx = await browser.newContext({ viewport: { width: 1600, height: 1000 }, deviceScaleFactor: 2, colorScheme: who === 'bob' ? 'light' : 'dark' });
  const page = await ctx.newPage(); page.setDefaultTimeout(15000);
  page.on('pageerror', (e) => errors.push(`${who} pageerror: ${e.message}`));
  page.on('console', (m) => { if (m.type() === 'error' && !/Failed to load resource|favicon/.test(m.text())) errors.push(`${who} console: ${m.text()}`); });
  await page.goto(`${BASE}/auth/dev?jwt=${jwt}&next=${encodeURIComponent(`/p/${pid}/edit?doc=${pcbDoc.docId}`)}`);
  await page.waitForFunction(() => { const E = window.CollabEditor; return E && E.kdoc && E.kdoc.items.size > 5 && E.ws && E.ws.readyState === 1 && window.PcbTools && window.PcbTools.constraintManager; }, null, { timeout: 90000 });
  await page.waitForTimeout(1500);
  return page;
}
const shot = async (page, name, el) => { if (!SHOTS) return; await page.evaluate(() => document.querySelectorAll('.cmg-wrap').forEach((w) => { w.scrollLeft = 0; })).catch(() => {}); if (el) await page.locator(el).first().screenshot({ path: path.join(SHOTS, name + '.png') }); else await page.screenshot({ path: path.join(SHOTS, name + '.png') }); };
const A = await open(alice, 'alice'), B = await open(bob, 'bob');
await A.keyboard.press('Home').catch(() => {});
await shot(A, '01-board-before');

// the menu entries
async function menu(page, top, item) {
  await page.locator('.menu > button', { hasText: new RegExp(`^${top}$`) }).click(); await page.waitForTimeout(300);
  await page.getByText(item, { exact: true }).last().click(); await page.waitForTimeout(800);
}
await A.locator('.menu > button', { hasText: /^Route$/ }).click(); await A.waitForTimeout(300);
check('Route menu lists Tune Match Group…', await A.getByText('Tune Match Group...', { exact: true }).count() >= 1);
await shot(A, '02-route-menu');
await A.keyboard.press('Escape');
await menu(A, 'Inspect', 'Constraint Manager...');
const dlg = A.locator('.kd-dialog', { hasText: 'Constraint Manager' }).last();
check('Inspect > Constraint Manager… opens the spreadsheet', await dlg.count() === 1);
const rowsOf = (page) => page.evaluate(() => [...document.querySelectorAll('.cmg tbody tr[data-k]')].map((r) => r.getAttribute('data-k')));
let rows = await rowsOf(A);
check('rows: the net class, the chain, the pair and the nets', ['class:Default', 'chain:CLK', 'pair:DQS', 'net:DQ0', 'net:CLK_B'].every((k) => rows.includes(k)), rows.join(','));
// Physical: DQ0..7 widths, by typing into the cells
const cellIn = (page, rowKey, col) => page.locator(`.cmg tbody tr[data-k="${rowKey}"] td:nth-child(${col}) input`);
await cellIn(A, 'net:DQ0', 2).fill('0.12'); await cellIn(A, 'net:DQ0', 2).press('Tab');
const ph = await cellIn(A, 'net:DQ1', 3).getAttribute('placeholder');
check('an empty cell shows the net class value it inherits', /0\.2/.test(ph || ''), ph);
await shot(A, '03-physical', '.kd-dialog:has-text("Constraint Manager")');
// Electrical: a delay-free length window on the chain (through R1), the pair's phase
await dlg.locator('.pd-tab', { hasText: 'Electrical' }).click(); await A.waitForTimeout(300);
await cellIn(A, 'chain:CLK', 3).fill('40'); await cellIn(A, 'chain:CLK', 3).press('Tab');
await cellIn(A, 'chain:CLK', 5).fill('46'); await cellIn(A, 'chain:CLK', 5).press('Tab');
await cellIn(A, 'pair:DQS', 9).fill('0.1'); await cellIn(A, 'pair:DQS', 9).press('Tab');
await cellIn(A, 'net:DQ3', 7).fill('0'); await cellIn(A, 'net:DQ3', 7).press('Tab');
const act = await A.evaluate(() => { const r = document.querySelector('.cmg tbody tr[data-k="chain:CLK"]'); return r ? [...r.querySelectorAll('td.act')].map((t) => t.textContent + '|' + t.className) : []; });
const trunk = act.length ? parseFloat(act[0]) : 0;
check('the chain\'s actual length is the trunk through the resistor, flagged under the 40 mm minimum', trunk > 35 && trunk < 39 && /fail/.test(act[0]), act.join(' / '));
await shot(A, '04-electrical', '.kd-dialog:has-text("Constraint Manager")');
await dlg.locator('.pd-tab', { hasText: 'Topology' }).click(); await A.waitForTimeout(300);
const topo = await A.evaluate(() => document.querySelector('.cmg tbody tr[data-k="chain:CLK"]')?.textContent || '');
check('Topology shows the chain from U1 to U2 through R1 as a daisy chain', /CLK_A → CLK_B/.test(topo) && /U1\.11 → U2\.11/.test(topo) && /Daisy chain/.test(topo), topo);
await cellIn(A, 'chain:CLK', 6).fill('1'); await cellIn(A, 'chain:CLK', 6).press('Tab');
await shot(A, '05-topology', '.kd-dialog:has-text("Constraint Manager")');
// Match Groups: select the bus on the board first? pick by pattern instead
await dlg.locator('.pd-tab', { hasText: 'Match Groups' }).click(); await A.waitForTimeout(300);
await dlg.locator('[data-k=new-group]').click(); await A.waitForTimeout(400);
const pick = A.locator('[data-k=cm-members]');
check('a new group with nothing selected asks for its members', await pick.count() === 1);
await pick.locator('[data-k=pattern]').fill('DQ?'); await pick.locator('[data-k=pattern]').press('Enter');
await pick.getByRole('checkbox', { name: 'DQS (DQS_P, DQS_N)' }).check();
await pick.getByRole('checkbox', { name: 'CLK (CLK_A, CLK_B)' }).check();
await shot(A, '06-members', '[data-k=cm-members] .kd-dialog');
await pick.locator('[data-k=sub-ok]').click(); await A.waitForTimeout(400);
await dlg.locator('[data-k=group-name]').fill('DDR_BYTE0'); await dlg.locator('[data-k=group-name]').press('Tab'); await A.waitForTimeout(300);
await dlg.locator('[data-k=group-tolerance]').fill('0.25'); await dlg.locator('[data-k=group-tolerance]').press('Tab'); await A.waitForTimeout(300);
let mem = await A.evaluate(() => [...document.querySelectorAll('.cmg-groups tr[data-k^="member:"]')].map((r) => r.textContent));
check('the group lists ten nets and the chain with their deltas', mem.length === 11, mem.join('\n'));
check('…most of them out of the tolerance before tuning', mem.filter((t) => /Too short/.test(t)).length >= 9, mem.join('\n'));
await shot(A, '07-group-before', '.kd-dialog:has-text("Constraint Manager")');
// save, then Bob's side gets the rules
await dlg.locator('.kd-foot button', { hasText: 'Apply' }).click(); await A.waitForTimeout(2500);
const druA = await A.evaluate(() => window.CollabEditor.druText || '');
check('the rules file holds the person\'s rule first, then the manager\'s block', /GND wide[\s\S]*Junction constraint manager: begin/.test(druA) && /rule "CM net DQ0"/.test(druA) && /net_chain_length \(min 40mm\) \(max 46mm\)/.test(druA), druA.slice(0, 600));
await B.waitForFunction(() => /CM net DQ0/.test(window.CollabEditor.druText || ''), null, { timeout: 15000 }).catch(() => {});
const druB = await B.evaluate(() => window.CollabEditor.druText || '');
check('Bob\'s editor has the new rules live', druB === druA, `${druB.length} vs ${druA.length}`);
const drcB0 = await B.evaluate(() => { const E = window.CollabEditor, P = window.PcbTools; const s = P.designSettings(E.proSettings); return P.customRuleMarkers(E.kdoc, s, E.druText).map((m) => m.code + ': ' + m.text); });
check('Bob\'s DRC reports the bus out of the group\'s tolerance', drcB0.filter((t) => /CM group DDR_BYTE0/.test(t)).length >= 9, drcB0.join('\n'));
// tune
const before = await A.evaluate(() => [...window.CollabEditor.kdoc.items.values()].filter((i) => i.kind === 'generated').length);
await dlg.locator('[data-k=group-tune]').click();
await A.waitForFunction(() => /Tune Group:/.test(document.querySelector('[data-k=tune-report]')?.textContent || ''), null, { timeout: 60000 });
const rep = await A.locator('[data-k=tune-report]').textContent();
check('Tune Group reports every member within the tolerance', /Every member is within the tolerance/.test(rep), rep);
mem = await A.evaluate(() => [...document.querySelectorAll('.cmg-groups tr[data-k^="member:"]')].map((r) => r.textContent));
check('…and the members table agrees', mem.length === 11 && mem.every((t) => /OK$/.test(t)), mem.join('\n'));
await shot(A, '08-group-tuned', '.kd-dialog:has-text("Constraint Manager")');
const after = await A.evaluate(() => [...window.CollabEditor.kdoc.items.values()].filter((i) => i.kind === 'generated').length);
check('tuning patterns were added on Alice\'s board', after - before >= 9, `${before} -> ${after}`);
await B.waitForFunction((n) => [...window.CollabEditor.kdoc.items.values()].filter((i) => i.kind === 'generated').length === n, after, { timeout: 20000 }).catch(() => {});
const bGen = await B.evaluate(() => [...window.CollabEditor.kdoc.items.values()].filter((i) => i.kind === 'generated').length);
check('Bob sees the same tuning patterns live', bGen === after, `${bGen} vs ${after}`);
const drcB1 = await B.evaluate(() => { const E = window.CollabEditor, P = window.PcbTools; const s = P.designSettings(E.proSettings); return P.customRuleMarkers(E.kdoc, s, E.druText).map((m) => m.code + ': ' + m.text); });
check('Bob\'s DRC finds nothing left in the group, the chain or the pair', drcB1.length === 0, drcB1.join('\n'));
const clrB = await B.evaluate(() => { const E = window.CollabEditor, P = window.PcbTools; const s = P.designSettings(E.proSettings); return P.drc(E.kdoc, s, { rules: E.druText }).filter((m) => /clearance|short|track_width|width/.test(m.code)).map((m) => m.code + ': ' + m.text); });
check('…and no clearance or width errors from the meanders', clrB.length === 0, clrB.slice(0, 5).join('\n'));
// close Alice's dialog (Save), look at both boards
await dlg.locator('.kd-foot button', { hasText: 'Save' }).click(); await A.waitForTimeout(800);
await A.evaluate(() => { const E = window.CollabEditor; if (E.zoomFit) E.zoomFit(); }); await B.evaluate(() => { const E = window.CollabEditor; if (E.zoomFit) E.zoomFit(); });
await A.waitForTimeout(800); await B.waitForTimeout(800);
await shot(A, '09-board-tuned-alice'); await shot(B, '10-board-tuned-bob');
// Bob opens his own Constraint Manager: it shows what Alice set
await menu(B, 'Inspect', 'Constraint Manager...');
const dlgB = B.locator('.kd-dialog', { hasText: 'Constraint Manager' }).last();
const w = await B.locator('.cmg tbody tr[data-k="net:DQ0"] td:nth-child(2) input').inputValue();
check('Bob\'s Constraint Manager shows Alice\'s DQ0 width', /0\.12/.test(w), w);
await dlgB.locator('.pd-tab', { hasText: 'Match Groups' }).click(); await B.waitForTimeout(400);
const gB = await B.evaluate(() => document.querySelector('.cmg-glist')?.textContent || '');
check('…and her match group, matched', /DDR_BYTE0/.test(gB) && /matched/.test(gB), gB);
await shot(B, '11-bob-groups', '.kd-dialog:has-text("Constraint Manager")');
// undo on Alice's side takes the whole tune back in one step
await A.locator('#world').click({ position: { x: 5, y: 5 } }).catch(() => {});
await A.keyboard.press(process.platform === 'darwin' ? 'Meta+z' : 'Control+z'); await A.waitForTimeout(1500);
const undone = await A.evaluate(() => [...window.CollabEditor.kdoc.items.values()].filter((i) => i.kind === 'generated').length);
check('one undo takes every pattern of the tune back', undone === before, `${undone}`);
await B.waitForTimeout(1500);
const bUndone = await B.evaluate(() => [...window.CollabEditor.kdoc.items.values()].filter((i) => i.kind === 'generated').length);
check('…on Bob\'s side too', bUndone === before, `${bUndone}`);
check('no page errors', errors.length === 0, errors.slice(0, 8).join('\n'));
await browser.close(); await db.end();
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
