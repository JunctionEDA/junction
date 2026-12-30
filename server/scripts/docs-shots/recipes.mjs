// recipes.mjs — one entry per documentation picture (web/platform/docs/content/img/<name>.webp), taken by run.mjs.
//   name:  the picture's file name, without .webp (pages use it as ![caption](name.webp))
//   open:  'sch' | 'pcb' | a site path ('/projects', '/p/{pid}') — the page it starts on (default 'pcb')
//   steps: async (h) => …  with h.menu(menu, ...path) / h.run(...) / h.focus([refs], mm) / h.select([refs]) /
//          h.key / h.type / h.click(sel) / h.hover(sel) / h.wait / h.esc / h.page (Playwright)
//   clip:  'dialog' | 'menu' | a CSS selector | {x,y,width,height} | nothing for the whole window
//   maxH/maxW: cap the clip;  focus: a selector the capped clip must still show (it slides down to it)
//   margin: px around a selector clip (14);  fresh: false keeps the page of the recipe before (default: reload);  who: 'ada' | 'ben'
const TOP = { x: 0, y: 0, width: 1440, height: 96 };
// the Devboard demo's board outline in mm, with a margin [x, y, w, h]
const BOARD = [114, 61, 64.5, 33];

// ---- the Onshape link, on the stand-in for Onshape: node scripts/fake-onshape.mjs --port 8130, the server with
// KC_ONSHAPE_TEST_BASE=http://127.0.0.1:8130, and E2E_ONSHAPE=http://127.0.0.1:8130 for this script.  Each picture makes
// what it needs of the ones before: the account, the link, a change over there.
const onshape = async (what, body = {}) => { const r = await fetch(`${process.env.E2E_ONSHAPE}/__test/${what}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }), t = await r.text(); if (!r.ok) throw new Error(`${what}: ${t}`); return JSON.parse(t); };
const ons = (key) => `[data-k="onshape"] [data-k="ons-${key}"]`, sub = (key) => `.kd-overlay[data-k="${key}"]`, dialogOf = (key) => `${sub(key)} .kd-dialog`;
const seen = (h, sel, ms = 60000) => h.page.locator(sel).first().waitFor({ timeout: ms });
async function exchangeWindow(h, upTo) {
  await h.run('File', 'Export', 'module:mcadExchange'); await seen(h, '[data-k="onshape"]');
  await seen(h, `${ons('keys')}, ${ons('link')}, ${ons('send')}`);
  if (upTo === 'keys') return;
  if (await h.page.locator(ons('keys')).count()) {
    await h.click(ons('keys')); await h.page.fill(`${sub('onshapeKeys')} [data-k="ons-access"]`, 'fakeAccessAda'); await h.page.fill(`${sub('onshapeKeys')} [data-k="ons-secret"]`, 'fakeSecretAda');
    await h.click(`${sub('onshapeKeys')} [data-k="sub-ok"]`); await seen(h, ons('link'));
  }
  if (upTo === 'account') return;
  if (await h.page.locator(ons('link')).count()) { await h.click(ons('link')); await h.click(`${sub('onshapeLink')} [data-k="sub-ok"]`); await seen(h, ons('send'), 120000); }
  await h.page.waitForFunction((s) => /^Send Now$/.test(document.querySelector(s)?.textContent.trim() || ''), ons('send'), { timeout: 120000 });
}

export const RECIPES = [
  // ---------------------------------------------------------------- getting started
  { name: 'gs-projects', open: '/', settle: 1500 },
  { name: 'gs-new-project', open: '/', steps: async (h) => { await h.page.getByRole('button', { name: /New Project/i }).first().click(); await h.wait(1000); } },
  { name: 'gs-tutorial-menu', open: 'pcb', steps: async (h) => { await h.menu('Help', 'ledTutorial'); }, clip: 'menu', maxH: 420 },
  { name: 'gs-share', open: 'pcb', steps: async (h) => { await h.page.click('#shareBtn'); await h.wait(1200); } },
  { name: 'ew-top-bar', open: 'pcb', clip: TOP },
  { name: 'ew-right-toolbar', open: 'pcb', clip: { x: 1340, y: 60, width: 100, height: 760 } },
  { name: 'ew-panels-menu', open: 'pcb', steps: async (h) => { await h.menu('View', 'Panels', 'showProperties'); }, clip: 'menu', maxH: 460 },
  { name: 'ew-status-bar', open: 'pcb', mouseAt: [700, 450], clip: { x: 0, y: 840, width: 1440, height: 60 } },

  // ---------------------------------------------------------------- basics: concepts
  { name: 'basics-board', open: 'pcb', steps: async (h) => { await h.box(BOARD); }, clip: 'canvas' },

  // ---------------------------------------------------------------- basics: schematic
  { name: 'sch-place-menu', open: 'sch', steps: async (h) => { await h.menu('Place', 'placeSymbol'); }, clip: 'menu', maxH: 460 },
  { name: 'sch-symbol-chooser', open: 'sch', steps: async (h) => { await h.run('Place', 'placeSymbol'); await h.wait(2500); await h.type('LED'); await h.wait(2500); }, clip: 'dialog' },
  { name: 'sch-power', open: 'sch', steps: async (h) => { await h.focus(['C5', 'C8', 'C10', 'C11', 'C12'], 8); }, clip: 'canvas' },
  { name: 'sch-wire', open: 'sch', steps: async (h) => { await h.focus(['R1', 'SW1'], 6); }, clip: 'canvas' },
  { name: 'sch-labels', open: 'sch', steps: async (h) => { await h.focus(['J1'], 6); }, clip: 'canvas' },
  { name: 'sch-no-connect', open: 'sch', steps: async (h) => { await h.focus(['U7'], 6); }, clip: 'canvas' },
  { name: 'sch-sheet-menu', open: 'sch', steps: async (h) => { await h.menu('Place', 'drawSheet'); }, clip: 'menu', maxH: 520 },
  { name: 'sch-annotate', open: 'sch', steps: async (h) => { await h.run('Tools', 'annotate'); await h.wait(800); }, clip: 'dialog' },
  { name: 'sch-erc', open: 'sch', steps: async (h) => { await h.run('Inspect', 'runERC'); await h.wait(800); await h.btn('Run ERC'); await h.wait(6000); }, clip: 'dialog' },
  { name: 'sch-assign-footprints', open: 'sch', steps: async (h) => { await h.run('Tools', 'assignFootprints'); await h.wait(4000); } },
  { name: 'sch-symbol-editor', open: 'sch', steps: async (h) => { await h.run('Tools', 'showSymbolEditor'); await h.wait(3000); } },
  { name: 'design-datasheet-wizard', open: 'sch', steps: async (h) => {
      // New Symbol from Datasheet... on the small datasheet scripts/datasheet-fixture.cjs makes (no vendor's PDF copied)
      const { mkPdf } = (await import('../datasheet-fixture.cjs')).default;
      await h.run('Tools', 'showSymbolEditor'); await h.wait(3000);
      await h.click('.se-mb[data-menu="File"]'); await h.wait(300); await h.page.getByText('New Symbol from Datasheet...', { exact: true }).first().click(); await h.wait(800);
      await h.page.setInputFiles('input[data-k="ds-file"]', { name: 'XYZ1234.pdf', mimeType: 'application/pdf', buffer: mkPdf() });
      await h.page.waitForFunction(() => /packages/.test((document.querySelector('[data-k="ds-summary"]') || {}).textContent || ''), null, { timeout: 30000 }); await h.wait(2500);
    }, clip: 'dialog' },
  { name: 'sch-lib-table', open: 'sch', steps: async (h) => { await h.run('Preferences', 'showSymbolLibTable'); await h.wait(1500); }, clip: 'dialog' },

  // ---------------------------------------------------------------- basics: the board
  { name: 'pcb-update', open: 'pcb', steps: async (h) => { await h.run('Tools', 'updatePcbFromSchematic'); await h.wait(2500); }, clip: 'dialog' },
  { name: 'pcb-board-setup', open: 'pcb', steps: async (h) => { await h.run('File', 'boardSetup'); await h.wait(1500); }, clip: 'dialog' },
  { name: 'pcb-board-setup-rules', open: 'pcb', steps: async (h) => { await h.run('File', 'boardSetup'); await h.wait(1500); await h.text('Constraints'); }, clip: 'dialog' },
  { name: 'pcb-outline', open: 'pcb', steps: async (h) => { await h.menu('Place', 'drawRectangle'); }, clip: 'menu', maxH: 560 },
  { name: 'pcb-placement', open: 'pcb', steps: async (h) => { await h.focus(['U4', 'C6', 'C9', 'C13', 'C14', 'L1'], 3); await h.select(['C6', 'C9']); const c = await h.centre('C6'); await h.moveMm(c[0], c[1]); await h.page.mouse.click(...(await h.screen(c[0], c[1])), { button: 'right' }); await h.wait(500); } },
  { name: 'pcb-route-menu', open: 'pcb', steps: async (h) => { await h.menu('Route', 'routeSingleTrack'); }, clip: 'menu' },
  { name: 'pcb-routing', open: 'pcb', steps: async (h) => {
      await h.focus(['U4'], 3);
      // start a track at a via beside the chip and pull it along
      const v = await h.page.evaluate(() => { for (const it of window.CollabEditor.kdoc.items.values()) if (it.kind === 'via' && it.bbox[0] > 132 && it.bbox[0] < 140 && it.bbox[1] > 72 && it.bbox[1] < 84) return [(it.bbox[0] + it.bbox[2]) / 2, (it.bbox[1] + it.bbox[3]) / 2]; return null; });
      await h.moveMm(v[0], v[1]); await h.key('x'); await h.wait(300); await h.moveMm(v[0] + 2.5, v[1] - 1.5); await h.wait(200); await h.moveMm(v[0] + 4, v[1] - 2.5);
    }, after: async (h) => { await h.esc(3); }, clip: 'canvas' },
  { name: 'pcb-zone-dialog', open: 'pcb', steps: async (h) => { await h.fit(); await h.run('Place', 'drawZone'); const c = await h.centre('U4'); await h.moveMm(c[0], c[1], true); await h.wait(1200); }, clip: 'dialog' },
  { name: 'pcb-drc', open: 'pcb', steps: async (h) => { await h.run('Inspect', 'runDRC'); await h.wait(800); await h.btn('Run DRC'); await h.wait(12000); }, clip: 'dialog' },
  { name: 'pcb-3d', open: 'pcb', steps: async (h) => { await h.run('View', 'show3DViewer'); await h.wait(8000); }, clip: { x: 265, y: 115, width: 885, height: 665 } },
  { name: 'pcb-fab-package', open: 'pcb', steps: async (h) => { await h.run('File', 'fabPackage'); await h.wait(1500); }, clip: 'dialog' },
  { name: 'pcb-gerbers', open: 'pcb', steps: async (h) => { await h.run('File', 'Fabrication Outputs', 'generateGerbers'); await h.wait(1500); }, clip: 'dialog' },
  { name: 'pcb-footprint-editor', open: 'pcb', steps: async (h) => { await h.run('Tools', 'showFootprintEditor'); await h.wait(3000); } },

  // ---------------------------------------------------------------- working together
  { name: 'collab-peers', open: 'pcb', steps: async (h) => { await h.run('View', 'Panels', 'showPeers'); await h.wait(800); }, clip: '[data-pane="peers"]', margin: 0 },
  { name: 'collab-follow-menu', open: 'pcb', steps: async (h) => { await h.menu('File', 'collabFollow'); }, clip: 'menu', maxH: 620, focus: '#kmenus [data-uiact="collabFollow"]' },
  { name: 'collab-comments', open: 'pcb', steps: async (h) => { await h.run('File', 'collabComments'); await h.wait(1200); }, clip: '[data-pane="comments"]', margin: 0 },
  { name: 'collab-compare', open: 'pcb', steps: async (h) => { await h.run('File', 'compareBoardWithHistory'); await h.wait(2000); } },
  { name: 'collab-chat', open: 'pcb', steps: async (h) => { await h.click('#chatBtn'); await h.wait(1200); }, clip: '#chatPane', margin: 0 },
  { name: 'collab-history', open: 'pcb', steps: async (h) => { await h.run('File', 'collabHistory'); await h.wait(1500); }, clip: '[data-pane="chat+history"]', margin: 0 },
  { name: 'collab-time', open: '/time', settle: 2000 },
  { name: 'collab-plm-webhooks', open: 'pcb', steps: async (h) => { await h.run('File', 'module:plmWebhooks'); await h.wait(1500); }, clip: 'dialog' },
  { name: 'collab-releases', open: 'pcb', steps: async (h) => { await h.run('File', 'module:projectReleases'); await h.wait(1500); }, clip: 'dialog' },
  { name: 'collab-requirements', open: 'pcb', steps: async (h) => { await h.run('Inspect', 'module:requirements'); await h.wait(1500); }, clip: 'dialog' },

  // ---------------------------------------------------------------- design tools
  { name: 'design-vendor-parts', open: 'pcb', steps: async (h) => { await h.run('Tools', 'module:vendorParts'); await h.wait(1500); } },
  { name: 'design-autoroute', open: 'pcb', steps: async (h) => { await h.run('Tools', 'External Plugins', 'module:autoroute'); await h.wait(1500); }, clip: 'dialog' },
  { name: 'design-autoplace', open: 'pcb', steps: async (h) => { await h.run('Tools', 'External Plugins', 'module:autoplace'); await h.wait(1500); }, clip: 'dialog' },
  { name: 'design-constraint-manager', open: 'pcb', steps: async (h) => { await h.run('Inspect', 'module:constraintManager'); await h.wait(2000); }, clip: 'dialog' },
  { name: 'design-rule-sets', open: 'pcb', steps: async (h) => { await h.run('Inspect', 'module:designRuleSets'); await h.wait(1500); }, clip: 'dialog' },
  { name: 'design-clearance-matrix', open: 'pcb', steps: async (h) => { await h.run('Inspect', 'module:clearanceMatrix'); await h.wait(1500); }, clip: 'dialog' },
  { name: 'design-query-batch', open: 'pcb', steps: async (h) => { await h.run('Edit', 'module:queryBatchEdit'); await h.wait(1500); }, clip: 'dialog' },
  { name: 'design-insight-hud', open: 'pcb', steps: async (h) => { await h.run('View', 'module:boardInsightHud'); await h.focus(['U4'], 4); const c = await h.centre('U4'); await h.moveMm(c[0] + 3, c[1] + 3); await h.wait(800); }, clip: 'canvas' },
  { name: 'design-pin-swap', open: 'pcb', steps: async (h) => { await h.run('Tools', 'module:optimizeSwaps'); await h.wait(1500); }, clip: 'dialog' },
  { name: 'design-testpoints', open: 'pcb', steps: async (h) => { await h.run('Tools', 'module:testpointManager'); await h.wait(1500); }, clip: 'dialog' },
  { name: 'design-rigid-flex', open: 'pcb', steps: async (h) => { await h.run('Place', 'Rigid-Flex', 'module:rigidFlexSetup'); await h.wait(1500); }, clip: 'dialog' },
  { name: 'design-blocks', open: 'pcb', steps: async (h) => { await h.run('View', 'Panels', 'showDesignBlockPanel'); await h.wait(1200); }, clip: '[data-pane="designblocks"]', margin: 0 },
  { name: 'design-database-libraries', open: 'pcb', steps: async (h) => { await h.run('File', 'module:databaseLibraries'); await h.wait(1500); }, clip: 'dialog' },
  { name: 'design-printed-electronics', open: 'pcb', steps: async (h) => { await h.run('Tools', 'module:printedElectronics'); await h.wait(1500); }, clip: 'dialog' },
  { name: 'design-signal-harnesses', open: 'sch', steps: async (h) => { await h.run('Tools', 'module:signalHarnesses'); await h.wait(1500); }, clip: 'dialog' },

  // ---------------------------------------------------------------- checks and simulation
  { name: 'an-manufacturing-checks', open: 'pcb', steps: async (h) => { await h.run('Inspect', 'module:manufacturingChecks'); await h.wait(1500); }, clip: 'dialog' },
  { name: 'an-signal-integrity', open: 'pcb', steps: async (h) => { await h.run('Inspect', 'signalIntegrity'); await h.wait(2000); }, clip: 'dialog' },
  { name: 'an-power-integrity', open: 'pcb', steps: async (h) => { await h.run('Inspect', 'powerIntegrity'); await h.wait(2000); await h.btn('Run'); await h.wait(10000); }, clip: 'dialog' },
  { name: 'an-si-waveform', open: 'pcb', steps: async (h) => { await h.run('Inspect', 'signalIntegrity'); await h.wait(1500); await h.text('Waveform'); await h.wait(1000); await h.pick('w-net', '/ICM_SCK'); await h.btn('Run'); await h.wait(10000); }, clip: 'dialog' },
  { name: 'an-si-eye', open: 'pcb', steps: async (h) => { await h.run('Inspect', 'signalIntegrity'); await h.wait(1500); await h.text('Eye / Channel'); await h.wait(1000); await h.pick('c-net', '/DP'); await h.page.locator('[data-k="c-rate"]').first().fill('0.48'); await h.page.keyboard.press('Tab'); await h.btn('Run'); await h.wait(12000); }, clip: 'dialog' },
  { name: 'an-thermal-map', open: 'pcb', steps: async (h) => { await h.run('Inspect', 'thermalMap'); await h.wait(1500); await h.btn('Run'); await h.wait(15000); }, clip: 'dialog' },
  { name: 'an-em-simulation', open: 'pcb', steps: async (h) => { await h.run('Inspect', 'emSimulation'); await h.wait(1500); }, clip: 'dialog' },
  { name: 'an-simulator', open: 'sch', steps: async (h) => { await h.run('Inspect', 'classicSimulator'); await h.wait(3000); } },
  { name: 'an-body-clearance', open: 'pcb', steps: async (h) => { await h.run('Inspect', 'module:bodyClearance'); await h.wait(1500); }, clip: 'dialog' },
  { name: 'an-reliability', open: 'pcb', steps: async (h) => { await h.run('Inspect', 'module:reliabilityAnalysis'); await h.wait(1500); }, clip: 'dialog' },

  // ---------------------------------------------------------------- fabrication
  { name: 'fab-drawing-editor', open: 'pcb', steps: async (h) => { await h.run('File', 'Fabrication Outputs', 'module:drawingEditor'); await h.wait(2500); } },
  { name: 'fab-panelize', open: 'pcb', steps: async (h) => { await h.run('File', 'Fabrication Outputs', 'module:panelize'); await h.wait(2000); }, clip: 'dialog' },
  { name: 'fab-mcad-exchange', open: 'pcb', steps: async (h) => { await exchangeWindow(h, 'keys'); await h.page.waitForFunction(() => !/^Reading/.test(document.querySelector('[data-k="heights"]')?.textContent || ''), null, { timeout: 60000 }); }, clip: 'dialog' },
  { name: 'fab-onshape-connect', open: 'pcb', steps: async (h) => { await exchangeWindow(h, 'keys'); await h.click(ons('keys')); await h.page.fill(`${sub('onshapeKeys')} [data-k="ons-access"]`, 'x'.repeat(24)); await h.page.fill(`${sub('onshapeKeys')} [data-k="ons-secret"]`, 'x'.repeat(40)); }, clip: dialogOf('onshapeKeys') },
  { name: 'fab-onshape-link', open: 'pcb', steps: async (h) => { await exchangeWindow(h, 'account'); await h.click(ons('link')); await h.wait(600); }, clip: dialogOf('onshapeLink') },
  { name: 'fab-onshape-state', open: 'pcb', steps: async (h) => { await exchangeWindow(h); await h.wait(1500); }, clip: '.pd-box:has(> [data-k="onshape"])' },
  { name: 'fab-onshape-review', open: 'pcb', steps: async (h) => {
    await exchangeWindow(h); await onshape('edit', { op: 'movePart', key: 'J1', dx: 1.5, dy: 0, rot: 0 }); await onshape('edit', { op: 'keepout', name: 'Snap hook', kind: 'component', side: 'top', height: 6, rect: [2, 2, 8, 6] });
    await h.click(ons('check')); await seen(h, ons('review')); await h.click(ons('review')); await seen(h, sub('idxProposals')); await h.wait(800); }, clip: dialogOf('idxProposals') },
  { name: 'fab-onshape-enclosure', open: 'pcb', steps: async (h) => { await exchangeWindow(h); await onshape('edit', { op: 'box', name: 'Case', min: [-2, -2, -6], max: [66, 34, -2.5] }); await h.click(ons('enclosure')); await seen(h, `${sub('onshapeEnclosure')} .ons-tabs input`); await h.wait(400); }, clip: dialogOf('onshapeEnclosure') },
  { name: 'fab-step-export', open: 'pcb', steps: async (h) => { await h.run('File', 'Export', 'exportSTEP'); await h.wait(1500); }, clip: 'dialog' },
  { name: 'fab-outputs-menu', open: 'pcb', steps: async (h) => { await h.menu('File', 'Fabrication Outputs', 'generateGerbers'); }, clip: 'menu', maxH: 560 },

  // ---------------------------------------------------------------- AI and plugins
  { name: 'ai-connect', open: '/connect', settle: 2000 },
  { name: 'ai-plugins-menu', open: 'pcb', steps: async (h) => { await h.menu('Tools', 'External Plugins', 'module:autoroute'); }, clip: 'menu' },

  { name: 'an-sim-menu', open: 'sch', steps: async (h) => { await h.run('Inspect', 'classicSimulator'); await h.wait(3000); await h.click('.se-mb[data-menu="Simulation"]'); await h.wait(500); }, clip: { x: 0, y: 0, width: 520, height: 400 } },
  { name: 'an-sim-file-menu', open: 'sch', steps: async (h) => { await h.run('Inspect', 'classicSimulator'); await h.wait(3000); await h.click('.se-mb[data-menu="File"]'); await h.wait(500); }, clip: { x: 0, y: 0, width: 520, height: 400 } },

  // ---------------------------------------------------------------- reference
  { name: 'ref-hotkeys', open: 'pcb', steps: async (h) => { await h.run('Help', 'listHotKeys'); await h.wait(1500); }, clip: 'dialog' },
  { name: 'ref-import-menu', open: 'pcb', steps: async (h) => { await h.menu('File', 'Import', 'openNonKicadBoard'); }, clip: 'menu', maxH: 700 },
];
