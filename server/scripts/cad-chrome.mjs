// What the cad-*-ui.mjs scripts share about the part studio's chrome (web/domains/mechanical/ui/DESIGN.md).  Three
// KiCad toolbars (.cad-toolbar[data-bar=top|left|right]): the right one holds the modelling tools, or in a sketch
// the sketch tools; a family of tools is KiCad's group button whose face runs the variant used last and whose
// corner triangle ([data-menu]) opens its palette (.cad-tb-menu[data-menu-of]); a bar too small for its tools hides
// its tail ([data-overflowed]) behind the overflow chevron (data-group=more).  Every command is also in the menu bar's
// menus.  Docked panes close with × and come back from View > Panels; the right ones are tabs of one group.
//
//   await tool(page, 'Chamfer')          click the button, opening its drop-down first when it is in one
//   await toolTitles(page)               every feature and tool the toolbar offers, drop-downs included
//   await openPanel(page, 'comments')    unfold a docked panel (and its dock) if it is folded
//   await viewFrom(page, 'top')          a face of the view cube; 'iso' and 'fit' are the buttons under it
//   await cubeClick(page, [1, -1, 1])    click a zone of the view cube with the pointer, where it is on screen

/** Click a toolbar button by its title: a sketch tool while a sketch is open, a feature or a tool otherwise. */
export async function tool(page, title) {
  // a plain button, or the face of a split button that shows this variant just now
  const sel = `.cad-toolbar [data-group]:not([data-overflowed]) [data-tool="${title}"]`;
  if (await page.locator(sel).count()) { await page.click(sel); return; }
  const menu = await page.evaluate((title) => {
    const m = Array.from(document.querySelectorAll('.cad-toolbar [data-group]:not([data-overflowed]) [data-menu]')).find((e) => (e.getAttribute('data-items') || '').split('|').includes(title));
    return m ? m.getAttribute('data-menu') : null;
  }, title);
  if (!menu) throw new Error(`The toolbar has no "${title}".`);
  await page.click(`.cad-toolbar [data-group]:not([data-overflowed]) [data-menu="${menu}"]`);
  await page.click(`.cad-tb-menu[data-menu-of="${menu}"] [data-tool="${title}"]`);
}

/**
 * The titles of everything the toolbar offers (in one group when given), with what the drop-downs hold and what
 * is under More; `onBar` leaves out what is under More.
 */
export async function toolTitles(page, group = '', onBar = false) {
  return page.evaluate(([group, onBar]) => {
    const out = [];
    for (const g of Array.from(document.querySelectorAll('.cad-toolbar [data-group]:not([data-overflowed])'))) {
      const of = g.getAttribute('data-group');
      if (of === 'more') {
        // More says which group each of its tools belongs to
        const m = g.querySelector('[data-menu]');
        const items = (m.getAttribute('data-items') || '').split('|'), groups = (m.getAttribute('data-item-groups') || '').split('|');
        if (!onBar) items.forEach((t, i) => { if (t && (!group || groups[i] === group)) out.push(t); });
        continue;
      }
      if (group && of !== group) continue;
      // the face of a split button repeats one of its drop-down's items: the drop-down lists them all
      for (const b of Array.from(g.querySelectorAll('[data-tool]:not([data-variant]), [data-menu]'))) {
        if (b.hasAttribute('data-menu')) out.push(...(b.getAttribute('data-items') || '').split('|'));
        else out.push(b.getAttribute('data-tool'));
      }
    }
    return out;
  }, [group, onBar]);
}

/** The mode the toolbars are in: "model", "sketch", "dialog" or "view" (no edit rights). */
export const toolbarMode = (page) => page.getAttribute('.cad-toolbar[data-bar=top]', 'data-mode');

/** Run an entry of the menu bar's menus by its label: menuCommand(page, 'View', 'Panels', 'Comments'). */
export async function menuCommand(page, menu, ...path) {
  await page.locator(`#menubar [data-menu="${menu.toLowerCase()}"] > button`).dispatchEvent('pointerdown', { button: 0 });
  for (const sub of path.slice(0, -1)) await page.click(`#menubar [data-sub="${sub}"]`);
  const label = path[path.length - 1];
  const act = await page.evaluate((label) => {
    const rows = Array.from(document.querySelectorAll('#menubar [role=menu] [data-docact]'));
    const r = rows.reverse().find((e) => (e.querySelector('.flex-1')?.textContent || '').trim() === label);
    return r ? r.getAttribute('data-docact') : null;
  }, label);
  if (!act) throw new Error(`The menu has no "${label}".`);
  await page.click(`#menubar [data-docact="${act}"]`);
}

/** Show a docked panel: bring its tab to the front, or bring it back from View > Panels when it is closed. */
export async function openPanel(page, id) {
  const open = `.cad-dock [data-panel="${id}"][data-open]`;
  if (await page.locator(open).isVisible().catch(() => false)) return;
  if (await page.locator(`.cad-dock [data-ptab="${id}"]`).count()) await page.click(`.cad-dock [data-ptab="${id}"]`);
  else {
    await page.locator('#menubar [data-menu="view"] > button').dispatchEvent('pointerdown', { button: 0 });
    await page.click('#menubar [data-sub="Panels"]');
    await page.click(`#menubar [data-docact="panel:${id}"]`);
  }
  await page.waitForSelector(open);
}

/** Turn the view with the view cube: 'top', 'front', 'right', 'back', 'left', 'bottom', or 'iso' / 'fit'. */
export async function viewFrom(page, view) {
  // the isometric view and zoom to fit are in the view cube's menu
  if (view === 'iso' || view === 'fit') { await viewMenu(page, view === 'iso' ? 'std-iso' : 'fit'); return; }
  // a face that is turned away cannot be clicked: the studio's own view call is what its click does
  await page.evaluate((view) => window.JunctionPartStudio.viewport.setView(view), view);
}

/**
 * Where a zone of the view cube is on screen, for a real pointer: `from` is a face's name ('top') or the direction
 * the zone looks from ([1, -1, 1]: the front right top corner).  The point is the zone's middle (a face's, an
 * edge's bevel, a corner's bevel), or with `on` ('top') the part of an edge's or corner's zone that lies on that
 * face, `inset` pixels in from the border of the face's flat part (where its bevel starts; the cube's own border is
 * `data-bevel` pixels further out), by default the middle of the zone's part on that face.
 */
export async function cubeAt(page, from, o = {}) {
  return page.evaluate(([from, on, inset]) => {
    const cube = document.querySelector('.cad-viewcube [data-cube]');
    const H = Number(cube.dataset.size) / 2, F = H - Number(cube.dataset.bevel), Z = Number(cube.dataset.zone);
    const FACE = { top: [0, 0, 1], bottom: [0, 0, -1], front: [0, -1, 0], back: [0, 1, 0], right: [1, 0, 0], left: [-1, 0, 0] };
    const d = typeof from === 'string' ? FACE[from] : from, count = d.filter((v) => v).length;
    let q;
    if (on) {
      const n = FACE[on], k = inset == null ? Z / 2 : inset;
      q = n.map((v, i) => (v ? v * H : d[i] * (F - k)));
    } else if (count === 1) q = d.map((v) => v * H);
    else if (count === 2) q = d.map((v) => v * (H + F) / 2);
    else q = d.map((v) => v * (H + 2 * F) / 3);
    const m = new DOMMatrix(getComputedStyle(cube).transform), o = cube.parentElement.getBoundingClientRect();
    const r = m.transformPoint(new DOMPoint(q[0], q[1], q[2])), persp = parseFloat(getComputedStyle(cube.parentElement).perspective) || 0;
    const k = persp ? persp / (persp - r.z) : 1;
    return { x: o.left + r.x * k, y: o.top + r.y * k };
  }, [from, o.on || null, o.inset ?? null]);
}

/** Click a zone of the view cube with the pointer, where it is on screen (see cubeAt). */
export async function cubeClick(page, from, o = {}) {
  const at = await cubeAt(page, from, o);
  await page.mouse.move(at.x, at.y, { steps: 2 });
  await page.mouse.click(at.x, at.y);
  return at;
}

/** Run an item of the view cube's menu, by its `data-view-item` ('std-iso', 'fit', 'Perspective', …). */
export async function viewMenu(page, item) {
  if (!(await page.locator('.cad-view-menu').count())) await page.click('.cad-viewcube [data-view-menu]');
  await page.click(`.cad-view-menu [data-view-item="${item}"]`);
}

/**
 * Start a sketch on a default plane ('top', 'front', 'right'): the Sketch button, which opens the sketch's dialog
 * with its plane field empty and listening, then the plane's row in the feature list.
 */
export async function sketchOn(page, plane = 'top') {
  await tool(page, 'Sketch');
  await page.waitForSelector('.cad-sketch-dialog[data-sketch-waiting] [data-sketch-plane][data-armed]');
  await page.click(`.cad-features [data-default-geometry=${plane}]`);
  await page.waitForFunction(() => window.JunctionSketch && window.JunctionSketch.getState().ready, null, { timeout: 30000 });
}
