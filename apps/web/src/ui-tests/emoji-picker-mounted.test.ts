import assert from 'node:assert/strict';
import test, { after, before, type TestContext } from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { appHtml, appStyles } from '../../test/mounted/app-styles';

// The emoji picker in a browser (170, Q07): it opens on emoji, sits against the button that opened it even when that
// button is inside a clipped, transformed toolbar, and lists each symbol once.
const web = fileURLToPath(new URL('../..', import.meta.url));
const require = createRequire(path.join(web, 'package.json'));
const { chromium } = require('playwright');
const { build } = require('esbuild');

const HARNESS = `
import React, { useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { EmojiPicker } from './src/components/emoji-picker';
function Harness() {
  const [open, setOpen] = useState(false);
  const [composerOpen, setComposerOpen] = useState(false);
  const [picked, setPicked] = useState('');
  const anchor = useRef(null);
  return <main data-ready style={{ position: 'relative', height: 900, padding: 12 }}>
    {/* The toolbar a message shows on hover: it clips what is inside it and makes its own box for position: fixed. */}
    <div style={{ position: 'absolute', top: 600, left: 360, overflow: 'hidden', transform: 'translateZ(0)', padding: 4, border: '1px solid #999' }}>
      <div className="relative">
        <button type="button" title="React" onClick={() => setOpen((v) => !v)}>React</button>
        {open && <EmojiPicker onSelect={(e) => { setPicked(e); setOpen(false); }} onClose={() => setOpen(false)} />}
      </div>
    </div>
    <div style={{ position: 'absolute', top: 700, left: 40 }}>
      <button type="button" ref={anchor} title="Emoji" onClick={() => setComposerOpen((v) => !v)}>Emoji</button>
      {/* The composer's picker is drawn beside the button, not inside its wrapper, and is given the button to sit against. */}
      {composerOpen && <EmojiPicker anchorRef={anchor} onSelect={(e) => { setPicked(e); setComposerOpen(false); }} onClose={() => setComposerOpen(false)} />}
    </div>
    <output id="picked">{picked}</output>
  </main>;
}
createRoot(document.getElementById('root')).render(<Harness />);
`;

let browser: any;
let css = '';
let js = '';
before(async () => {
  css = await appStyles(['src/components/emoji-picker.tsx']);
  const result = await build({
    stdin: { resolveDir: web, loader: 'tsx', contents: HARNESS },
    bundle: true, write: false, platform: 'browser', format: 'iife', jsx: 'automatic',
    banner: { js: 'var process = { env: {} };' }, alias: { '@': path.join(web, 'src') }, define: { 'process.env.NODE_ENV': '"test"' },
  });
  js = result.outputFiles[0].text;
  browser = await chromium.launch({ headless: true, ...(process.env.DEFT_TEST_BROWSER_EXECUTABLE ? { executablePath: process.env.DEFT_TEST_BROWSER_EXECUTABLE } : {}) });
});
after(async () => { await browser?.close(); });

async function open(t: TestContext) {
  // No entrance animation: the boxes are measured where they stay.
  const context = await browser.newContext({ viewport: { width: 1000, height: 900 }, reducedMotion: 'reduce' });
  t.after(() => context.close());
  const page = await context.newPage();
  await page.setContent(appHtml({ theme: 'light', css }));
  await page.addScriptTag({ content: js });
  await page.locator('[data-ready]').waitFor();
  return page;
}

test('Q07: the picker opens on emoji, against the button, and not inside the clipped toolbar', async (t) => {
  const page = await open(t);
  await page.getByRole('button', { name: 'React' }).click();
  const picker = page.getByRole('dialog', { name: 'Emoji' });
  await picker.waitFor();
  assert.ok(await picker.locator('button:not([aria-label])').count() > 30, 'emoji show in the grid, not a blank strip');
  assert.equal(await picker.evaluate((el: Element) => el.parentElement === document.body), true, 'drawn on the page');
  const [box, button] = await Promise.all([picker.boundingBox(), page.getByRole('button', { name: 'React' }).boundingBox()]);
  const gap = button!.y - (box!.y + box!.height);
  assert.ok(gap >= 0 && gap <= 16, `the picker ends ${gap}px above its button`);
  assert.ok(Math.abs(box!.x - button!.x) <= 4, 'and starts at its left edge');
  // The search field takes the focus first; Escape gives it back to the button that opened the picker.
  await page.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === 'Search emoji');
  await page.keyboard.press('Escape');
  await picker.waitFor({ state: 'detached' });
  await page.waitForFunction(() => document.activeElement?.getAttribute('title') === 'React');
});

test('Q07: searching rocket lists one rocket, and picking it works', async (t) => {
  const page = await open(t);
  await page.getByRole('button', { name: 'Emoji' }).click();
  const picker = page.getByRole('dialog', { name: 'Emoji' });
  await picker.getByRole('textbox', { name: 'Search emoji' }).fill('rocket');
  const found = picker.locator('button:not([aria-label])');
  assert.equal(await found.count(), 1);
  assert.equal((await found.first().textContent())?.trim(), '🚀');
  await found.first().click();
  assert.equal((await page.locator('#picked').textContent())?.trim(), '🚀');
});

// Round 2: the picker has one height, so it stays against its button after a search and after a tab switch,
// for both callers (the button's own wrapper, and the composer's Emoji button given as `anchorRef`).
for (const [caller, name] of [['the toolbar React button', 'React'], ['the composer Emoji button', 'Emoji']] as const) {
  test(`the picker keeps its place after a search and a tab switch (${caller})`, async (t) => {
    const page = await open(t);
    const button = page.getByRole('button', { name, exact: true });
    await button.click();
    const picker = page.getByRole('dialog', { name: 'Emoji' });
    await picker.waitFor();
    const gap = async () => {
      const [box, b] = await Promise.all([picker.boundingBox(), button.boundingBox()]);
      return { box: box!, gap: b!.y - (box!.y + box!.height), below: box!.y - (b!.y + b!.height) };
    };
    const first = await gap();
    const place = (g: Awaited<ReturnType<typeof gap>>) => {
      const near = (g.gap >= 0 && g.gap <= 16) || (g.below >= 0 && g.below <= 16);
      assert.ok(near, `the picker is ${g.gap}px above and ${g.below}px below its button`);
    };
    place(first);
    const search = picker.getByRole('textbox', { name: 'Search emoji' });
    await search.fill('rocket');
    const searched = await gap();
    place(searched);
    assert.equal(searched.box.height, first.box.height, 'a search does not change its height');
    assert.equal(searched.box.y, first.box.y, 'or its top edge');
    await search.fill('');
    for (const tab of ['Flags', 'Smileys', 'Objects']) {
      const tabButton = picker.getByRole('button', { name: tab, exact: true });
      if (await tabButton.count() === 0) continue;
      await tabButton.click();
      const g = await gap();
      place(g);
      assert.equal(g.box.height, first.box.height, `${tab} does not change its height`);
      assert.equal(g.box.y, first.box.y, `or its top edge (${tab})`);
    }
  });
}

test('the picker follows its button when the window is resized', async (t) => {
  const page = await open(t);
  await page.getByRole('button', { name: 'Emoji', exact: true }).click();
  const picker = page.getByRole('dialog', { name: 'Emoji' });
  await picker.waitFor();
  // Shorter than the picker's own 400 px, so it has to become shorter too.
  await page.setViewportSize({ width: 1000, height: 300 });
  // The picker is placed again when the window's resize reaches it.
  await page.waitForFunction(() => {
    const at = (document.querySelector('[role="dialog"][aria-label="Emoji"]') as HTMLElement | null)!.getBoundingClientRect();
    return at.top >= 0 && at.bottom <= 300 && at.height <= 300 - 16;
  });
  const box = await picker.boundingBox();
  assert.ok(box!.y >= 0 && box!.y + box!.height <= 300, 'inside the shorter window');
  assert.ok(box!.height <= 300 - 16, 'and not taller than it');
});
