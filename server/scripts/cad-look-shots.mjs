// Screenshots of the part studio's chrome next to the board editor's, light and dark, for comparing their look.
//   E2E_JWT_SECRET=… E2E_PG_URL=… node scripts/cad-look-shots.mjs <out dir>
import fs from 'node:fs';
import { BASE, S, launch, newPartStudio, settled, signedIn, user } from './cad-ux-lib.mjs';

const out = process.argv[2] || '/tmp/cad-look';
fs.mkdirSync(out, { recursive: true });
const browser = await launch();
const uid = user('looker', 990001);

const block = (page) => S(page, () => {
  const studio = window.JunctionPartStudio;
  const rect = (x0, y0, x1, y1, p) => ({
    [`${p}1`]: { type: 'point', x: x0, y: y0 }, [`${p}2`]: { type: 'point', x: x1, y: y0 }, [`${p}3`]: { type: 'point', x: x1, y: y1 }, [`${p}4`]: { type: 'point', x: x0, y: y1 },
    [`${p}a`]: { type: 'line', a: `${p}1`, b: `${p}2` }, [`${p}b`]: { type: 'line', a: `${p}2`, b: `${p}3` }, [`${p}c`]: { type: 'line', a: `${p}3`, b: `${p}4` }, [`${p}d`]: { type: 'line', a: `${p}4`, b: `${p}1` },
  });
  const sk = crypto.randomUUID(), ex = crypto.randomUUID();
  studio.commit([
    { id: sk, kind: 'ADDED', typeName: 'feature', item: { id: sk, type: 'feature', featureType: 'sketch', name: 'Sketch 1', order: 'a0', params: { plane: { kind: 'plane', plane: 'top' }, sketch: { version: 1, entities: { ...rect(-30, -20, 30, 20, 'o') }, constraints: {} } } } },
    { id: ex, kind: 'ADDED', typeName: 'feature', item: { id: ex, type: 'feature', featureType: 'extrude', name: 'Extrude 1', order: 'a1', params: { profile: { sketch: sk, regions: null }, operation: 'new', endType: 'blind', depth: 12, flip: false, targets: [] } } },
  ]);
  return ex;
});

for (const dark of [false, true]) {
  const t = dark ? 'dark' : 'light';
  const page = await signedIn(browser, uid, 'looker', { dark, width: 1440, height: 860 });
  if (dark) await page.reload();
  // the board editor, for reference
  const pid = await newPartStudio(page, `Look ${t}`);
  const ex = await block(page);
  await settled(page, 2);
  await S(page, () => window.JunctionPartStudio.fit && window.JunctionPartStudio.fit());
  await page.waitForTimeout(800);
  await page.screenshot({ path: `${out}/${t}-1-part-studio.png` });
  // a feature dialog
  await S(page, (id) => window.JunctionPartStudio.editFeature(id), ex);
  await page.waitForTimeout(1500);
  await page.screenshot({ path: `${out}/${t}-2-feature-dialog.png` });
  await page.keyboard.press('Escape');
  await page.waitForTimeout(500);
  // a drop-down of the toolbar
  const caret = page.locator('.cad-toolbar [data-menu]').first();
  if (await caret.count()) { await caret.click(); await page.waitForTimeout(400); await page.screenshot({ path: `${out}/${t}-3-menu.png` }); await page.keyboard.press('Escape'); }
  // command palette
  await page.click('.cad-stage canvas', { position: { x: 30, y: 30 } }).catch(() => {});
  await page.keyboard.press('s'); await page.waitForTimeout(500);
  await page.screenshot({ path: `${out}/${t}-4-search.png` });
  await page.keyboard.press('Escape');
  // the project home tab and the board editor
  const tabs = await page.$$eval('#doctabs [role=tab]', (els) => els.map((e) => e.textContent.trim()));
  console.log(t, 'tabs', tabs);
  const home = page.locator('#doctabs [role=tab]').first();
  await home.click(); await page.waitForTimeout(1500);
  await page.screenshot({ path: `${out}/${t}-5-home-tab.png` });
  await page.click('text=New PCB'); await page.waitForTimeout(6000);
  await page.screenshot({ path: `${out}/${t}-6-board-editor.png` });
  const pcbTab = page.locator('#doctabs [role=tab]', { hasText: /pcb/i }).last();
  if (await pcbTab.count()) { await pcbTab.click(); await page.waitForTimeout(3000); await page.screenshot({ path: `${out}/${t}-7-board-editor.png` }); }
  console.log(t, 'tabs after', await page.$$eval('#doctabs [role=tab]', (els) => els.map((e) => e.textContent.trim())));
  console.log(t, 'errors', page.errors);
  await page.context().close();
}
await browser.close();
