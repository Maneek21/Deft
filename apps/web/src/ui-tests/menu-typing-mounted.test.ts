import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { appHtml, appStyles } from '../../test/mounted/app-styles';

const web = fileURLToPath(new URL('../..', import.meta.url));
const require = createRequire(path.join(web, 'package.json'));
const { chromium } = require('playwright');
const { build } = require('esbuild');

const HARNESS = `
import React, { useMemo, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { AppDialog, AppMenu } from './src/components/overlay-primitives';
import { MenuKeys, MessageMenuItem } from './src/components/message-tools';
import { MenuSelect } from './src/components/controls/menu-select';

function makePlaces() {
  const list = [{ value: 'top', label: 'Top of the drive' }];
  for (let i = 1; i <= 240; i += 1) {
    const tag = String(i).padStart(3, '0');
    list.push({ value: 'f-' + tag, label: 'Archive / Folder ' + tag, group: 'Folders' });
  }
  list.push(
    { value: 'indented', label: '  Indented place', group: 'Folders' },
    { value: 'channel', label: '#general', group: 'Folders' },
    { value: 'security', label: '🔒 Security', group: 'Folders' },
    { value: 'equipe', label: 'Équipe', group: 'Folders' },
    { value: 'mail', label: 'Mail', group: 'Folders' },
    { value: 'mar-a', label: 'Mar A', group: 'Folders' },
    { value: 'mar-k', label: 'Mar K', group: 'Folders' },
    { value: 'marketing', label: 'Marketing / Campaigns', group: 'Folders' },
    { value: 'zeta', label: 'Zeta', group: 'Folders' },
    { value: 'zenith', label: 'Zenith', group: 'Folders', disabled: true },
    { value: 'zircon', label: 'Zircon', group: 'Folders' },
  );
  while (list.length < 300) {
    const n = list.length + 1;
    list.push({ value: 'p-' + n, label: 'Notes / Page ' + n, group: 'Pages' });
  }
  return list;
}

function Harness() {
  const places = useMemo(() => makePlaces(), []);
  const [place, setPlace] = useState('top');
  const [dialogOpen, setDialogOpen] = useState(true);
  const [searchMenuOpen, setSearchMenuOpen] = useState(false);
  const [messageMenuOpen, setMessageMenuOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [note, setNote] = useState('');
  const [msgFilter, setMsgFilter] = useState('');
  const [msgNote, setMsgNote] = useState('');
  const searchBtn = useRef(null);
  const messageMenuBtn = useRef(null);

  return (
    <main data-ready style={{ padding: 16 }}>
      <button type="button" onClick={() => setDialogOpen(true)}>Open move</button>
      <button ref={searchBtn} type="button" onClick={() => setSearchMenuOpen((v) => !v)}>Open search menu</button>
      <button ref={messageMenuBtn} type="button" onClick={() => setMessageMenuOpen((v) => !v)}>Open message menu</button>
      <div data-chosen>{place}</div>
      <AppDialog open={dialogOpen} onClose={() => setDialogOpen(false)} title="Move document">
        <MenuSelect
          value={place}
          options={places}
          onChange={setPlace}
          ariaLabel="Place"
          fullWidth
          menuWidth={360}
        />
        <button type="button">After place</button>
      </AppDialog>
      <AppMenu
        open={searchMenuOpen}
        onClose={() => setSearchMenuOpen(false)}
        anchorRef={searchBtn}
        ariaLabel="Filter menu"
        header={
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            <input aria-label="Search entries" value={query} onChange={(e) => setQuery(e.target.value)} />
            <textarea aria-label="Note field" value={note} onChange={(e) => setNote(e.target.value)} />
          </div>
        }
        items={[
          { label: 'Alpha', onSelect() {} },
          { label: 'Marketing', onSelect() {} },
          { label: 'Zebra', onSelect() {} },
        ]}
      />
      {messageMenuOpen && (
        <div role="menu" aria-label="Message menu">
          <MenuKeys returnRef={messageMenuBtn} onLeave={() => setMessageMenuOpen(false)}>
            <input aria-label="Message filter" value={msgFilter} onChange={(e) => setMsgFilter(e.target.value)} />
            <textarea aria-label="Message note" value={msgNote} onChange={(e) => setMsgNote(e.target.value)} />
            <MessageMenuItem label="Edit" onClick={() => {}} />
            <MessageMenuItem label="Forward" onClick={() => {}} />
            <MessageMenuItem label="Save for later" onClick={() => {}} />
            <MessageMenuItem label="Save to Knowledge" onClick={() => {}} />
            <MessageMenuItem label="Delete" onClick={() => {}} danger />
          </MenuKeys>
        </div>
      )}
    </main>
  );
}

createRoot(document.getElementById('root')).render(<Harness />);
`;

let css = '';
let js = '';
let browser: any;

before(async () => {
  css = await appStyles(['src/components/controls/menu-select.tsx']);
  const result = await build({
    stdin: { resolveDir: web, loader: 'tsx', contents: HARNESS },
    bundle: true,
    write: false,
    platform: 'browser',
    format: 'iife',
    jsx: 'automatic',
    banner: { js: 'var process = { env: {} };' },
    alias: { '@': path.join(web, 'src') },
    define: { 'process.env.NODE_ENV': '"test"' },
  });
  js = result.outputFiles[0].text;
  browser = await chromium.launch({
    headless: true,
    ...(process.env.DEFT_TEST_BROWSER_EXECUTABLE
      ? { executablePath: process.env.DEFT_TEST_BROWSER_EXECUTABLE }
      : {}),
  });
});

after(async () => {
  await browser?.close();
});

async function openPage(t: any) {
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  t.after(() => context.close());
  const page = await context.newPage();
  page.setDefaultTimeout(8000);
  const errors: string[] = [];
  page.on('pageerror', (err: Error) => errors.push(err.message));
  await page.setContent(appHtml({ theme: 'light', css }));
  await page.addScriptTag({ content: js });
  await page.locator('[data-ready]').waitFor();
  return { page, errors };
}

const activeText = (page: any) =>
  page.evaluate(() => document.activeElement?.textContent ?? '');

test('typing jumps and scrolls inside a 300-entry MenuSelect in AppDialog, cycles, skips disabled, and handles space', async (t) => {
  const { page, errors } = await openPage(t);
  const trigger = page.getByRole('button', { name: /^Place:/ });
  await trigger.click();
  const menu = page.getByRole('menu', { name: 'Place' });
  await menu.waitFor();
  assert.equal(await menu.getByRole('menuitemradio').count(), 300);
  await page.waitForFunction(() => document.activeElement?.textContent === 'Top of the drive');

  // Multi-letter prefix jumps far down into the 300-entry list and scrolls it into view.
  await page.keyboard.type('mark', { delay: 30 });
  assert.equal(await activeText(page), 'Marketing / Campaigns');
  const visibility = await page.evaluate(() => {
    const panel = document.querySelector('[role="menu"]') as HTMLElement;
    const active = document.activeElement as HTMLElement;
    const p = panel.getBoundingClientRect();
    const a = active.getBoundingClientRect();
    return {
      scrollTop: panel.scrollTop,
      inView: a.top >= p.top - 1 && a.bottom <= p.bottom + 1,
    };
  });
  assert.ok(visibility.scrollTop > 0, `expected menu to scroll, got scrollTop=${visibility.scrollTop}`);
  assert.equal(visibility.inView, true, 'matched entry should be scrolled into view');

  // Wait >500ms, then repeated single letter cycles and skips disabled Zenith.
  await page.waitForTimeout(600);
  await page.keyboard.press('z');
  assert.equal(await activeText(page), 'Zeta');
  await page.keyboard.press('z');
  assert.equal(await activeText(page), 'Zircon');
  await page.keyboard.press('z');
  assert.equal(await activeText(page), 'Zeta');

  // Accents, leading hash, leading emoji, and leading spaces do not block typing.
  await page.waitForTimeout(600);
  await page.keyboard.type('eq', { delay: 30 });
  assert.equal(await activeText(page), 'Équipe');

  await page.waitForTimeout(600);
  await page.keyboard.type('gen', { delay: 30 });
  assert.equal(await activeText(page), '#general');

  await page.waitForTimeout(600);
  await page.keyboard.type('sec', { delay: 30 });
  assert.equal(await activeText(page), '🔒 Security');

  await page.waitForTimeout(600);
  await page.keyboard.type('ind', { delay: 30 });
  assert.equal(await activeText(page), '  Indented place');

  // Space inside a running word belongs to the word and does not choose the current entry.
  await page.waitForTimeout(600);
  await page.keyboard.type('mar k', { delay: 30 });
  assert.equal(await activeText(page), 'Mar K');
  assert.equal(await menu.isVisible(), true);

  // Space without a running word chooses the focused entry and closes the menu.
  await page.waitForTimeout(600);
  await page.keyboard.press('Space');
  await menu.waitFor({ state: 'detached' });
  assert.equal(await page.locator('[data-chosen]').textContent(), 'mar-k');
  assert.deepEqual(errors, []);
});

test('modifiers, IME composition, and text fields inside a menu are left alone; arrow keys and Tab still work', async (t) => {
  const { page, errors } = await openPage(t);
  await page.getByRole('button', { name: /^Place:/ }).click();
  const menu = page.getByRole('menu', { name: 'Place' });
  await menu.waitFor();
  await page.waitForFunction(() => document.activeElement?.textContent === 'Top of the drive');

  // Ctrl/Alt/Meta combos and IME composition do not move focus.
  await page.keyboard.press('Control+m');
  await page.keyboard.press('Alt+m');
  await page.keyboard.press('Meta+m');
  await page.evaluate(() => {
    document.activeElement?.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'm', bubbles: true, cancelable: true, isComposing: true }),
    );
  });
  assert.equal(await activeText(page), 'Top of the drive');

  // Arrows, Home, End, and immediate Space after ArrowDown (resets any typed word) work as before.
  await page.keyboard.press('End');
  assert.equal(await activeText(page), 'Notes / Page 300');
  await page.keyboard.press('Home');
  assert.equal(await activeText(page), 'Top of the drive');
  await page.keyboard.press('m');
  assert.equal(await activeText(page), 'Mail');
  await page.keyboard.press('ArrowDown');
  assert.equal(await activeText(page), 'Mar A');
  await page.keyboard.press('Space');
  await menu.waitFor({ state: 'detached' });
  assert.equal(await page.locator('[data-chosen]').textContent(), 'mar-a');

  // Tab closes the menu and moves on inside the dialog.
  await page.getByRole('button', { name: /^Place:/ }).click();
  await menu.waitFor();
  await page.waitForFunction(() => document.activeElement?.textContent === 'Top of the drive');
  await page.keyboard.press('Tab');
  await menu.waitFor({ state: 'detached' });
  assert.equal(await activeText(page), 'After place');

  // Close the dialog, open the menu with text fields in its header, and confirm typing stays in those fields.
  await page.keyboard.press('Escape');
  await page.getByRole('dialog').waitFor({ state: 'detached' });
  await page.getByRole('button', { name: 'Open search menu' }).click();
  const filterMenu = page.getByRole('menu', { name: 'Filter menu' });
  await filterMenu.waitFor();

  const searchInput = filterMenu.getByLabel('Search entries');
  await searchInput.click();
  await page.keyboard.type('mar', { delay: 30 });
  assert.equal(await searchInput.inputValue(), 'mar');
  assert.equal(await page.evaluate(() => document.activeElement?.getAttribute('aria-label')), 'Search entries');

  const noteField = filterMenu.getByLabel('Note field');
  await noteField.click();
  await page.keyboard.type('zeb', { delay: 30 });
  assert.equal(await noteField.inputValue(), 'zeb');
  assert.equal(await page.evaluate(() => document.activeElement?.getAttribute('aria-label')), 'Note field');

  // Focusing a menu item inside that same menu still supports typeahead.
  await filterMenu.getByRole('menuitem', { name: 'Alpha' }).focus();
  await page.keyboard.type('mar', { delay: 30 });
  assert.equal(await activeText(page), 'Marketing');
  assert.deepEqual(errors, []);
});

test('MenuKeys supports letter typeahead while leaving editable entries, shortcuts, IME, arrows, and Tab intact', async (t) => {
  const { page, errors } = await openPage(t);
  await page.keyboard.press('Escape');
  await page.getByRole('dialog').waitFor({ state: 'detached' });

  await page.getByRole('button', { name: 'Open message menu' }).click();
  const msgMenu = page.getByRole('menu', { name: 'Message menu' });
  await msgMenu.waitFor();
  await page.waitForFunction(() => document.activeElement?.textContent?.trim() === 'Edit');

  // Typing inside editable entries inside MenuKeys must stay in those fields.
  const filterInput = msgMenu.getByLabel('Message filter');
  await filterInput.click();
  await page.keyboard.type('for', { delay: 30 });
  assert.equal(await filterInput.inputValue(), 'for');
  assert.equal(await page.evaluate(() => document.activeElement?.getAttribute('aria-label')), 'Message filter');

  const noteArea = msgMenu.getByLabel('Message note');
  await noteArea.click();
  await page.keyboard.type('del', { delay: 30 });
  assert.equal(await noteArea.inputValue(), 'del');
  assert.equal(await page.evaluate(() => document.activeElement?.getAttribute('aria-label')), 'Message note');

  // Focusing a menu item supports letter typeahead and cycling.
  await msgMenu.getByRole('menuitem', { name: 'Edit' }).focus();
  await page.keyboard.press('f');
  assert.equal((await activeText(page)).trim(), 'Forward');

  await page.waitForTimeout(600);
  await page.keyboard.press('s');
  assert.equal((await activeText(page)).trim(), 'Save for later');
  await page.keyboard.press('s');
  assert.equal((await activeText(page)).trim(), 'Save to Knowledge');

  // Modifiers and IME do not move focus; Tab closes and returns focus.
  await page.keyboard.press('Control+d');
  await page.evaluate(() => {
    document.activeElement?.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'd', bubbles: true, cancelable: true, isComposing: true }),
    );
  });
  assert.equal((await activeText(page)).trim(), 'Save to Knowledge');

  await page.keyboard.press('Tab');
  await msgMenu.waitFor({ state: 'detached' });
  await page.waitForFunction(() => document.activeElement?.textContent?.trim() === 'Open message menu');
  assert.deepEqual(errors, []);
});
