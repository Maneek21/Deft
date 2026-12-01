import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { appStyles, appHtml } from '../../test/mounted/app-styles';

// DOCS-UI polish wave 2 (visual review, 2 Dec): layout checks at 390 px with touch and at 1280 px, on component
// harnesses (the component alone, with U1's appStyles in appHtml({ theme })).
// - D1: the chat header. At 390 nothing clips: the name and three 44 px icon actions (Catch up, Knowledge, More) on
//   the first row, the Chat and Docs tabs on their own row; Members and Mute are in More. At 1280 one 48 px row, as
//   before.
// - P12: the sidebar's scroll area (ScrollFadeArea) fades its bottom edge while more is below, its top once scrolled,
//   and neither when everything fits.

const web = fileURLToPath(new URL('../..', import.meta.url));
const require = createRequire(path.join(web, 'package.json'));
const { chromium } = require('playwright');
const { build } = require('esbuild');

const launch = () => chromium.launch({ headless: true, ...(process.env.DEFT_TEST_BROWSER_EXECUTABLE ? { executablePath: process.env.DEFT_TEST_BROWSER_EXECUTABLE } : {}) });

async function bundleOf(contents: string): Promise<string> {
  const result = await build({
    stdin: { resolveDir: web, loader: 'tsx', contents },
    bundle: true, write: false, platform: 'browser', format: 'iife', jsx: 'automatic',
    banner: { js: 'var process = { env: {} };' },
    alias: { '@': path.join(web, 'src') }, define: { 'process.env.NODE_ENV': '"test"' },
    loader: { '.css': 'empty' },
  });
  return result.outputFiles[0].text as string;
}

type Box = { x: number; y: number; width: number; height: number };
const inside = (box: Box | null, width: number) => !!box && box.width > 0 && box.x >= -0.5 && box.x + box.width <= width + 0.5;

const HEADER_HARNESS = `
import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { SpaceChatHeader } from './src/components/space-chat-header';
function Harness() {
  const [tab, setTab] = useState('chat');
  const [muted, setMuted] = useState(false);
  return <div className="px-3 md:px-5 border-b" style={{ borderColor: 'var(--outline-variant)', width: window.__width }}>
    <SpaceChatHeader isDm={false}
      name={window.__name || 'docs-room'} onStartRename={() => { window.__rename = true; }}
      topic="Where the docs live" spaceDescription="Olive, Mia and the Scribe agent"
      activeTab={tab} onTab={setTab} pinCount={2} memberCount={3}
      onMembers={() => { window.__members = (window.__members || 0) + 1; }}
      isMuted={muted} onToggleMute={() => setMuted(!muted)}
      recapLoading={false} onCatchUp={() => { window.__catchUp = true; }}
      showKnowledge={false} onToggleKnowledge={() => {}} />
  </div>;
}
createRoot(document.getElementById('root')).render(<Harness/>);`;

test('polish2 D1: at 390 px the chat header clips nothing (tabs on their own row, 44 px icon actions, Members and Mute in More); at 1280 px one row as before', async () => {
  const css = await appStyles(['src/components/space-chat-header.tsx']);
  const js = await bundleOf(HEADER_HARNESS);
  const browser = await launch();
  try {
    for (const theme of ['dark', 'light'] as const) {
      // Phone.
      const phone = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
      const tab = await phone.newPage();
      const errors: string[] = [];
      tab.on('pageerror', (e: Error) => errors.push(e.message));
      await tab.setContent(appHtml({ theme, css }));
      await tab.addScriptTag({ content: js });
      const header = tab.locator('[data-chat-header]');
      await header.waitFor();
      assert.ok(await tab.evaluate(() => document.documentElement.scrollWidth <= 390), `${theme}: no sideways scroll`);
      const clip = await header.evaluate((el: HTMLElement) => ({ scroll: el.scrollWidth, client: el.clientWidth }));
      assert.ok(clip.scroll <= clip.client, `${theme}: the header row clips nothing (${JSON.stringify(clip)})`);
      const name = (await tab.getByRole('heading', { name: 'docs-room' }).boundingBox())!;
      const names = ['Catch up on this space', 'Open knowledge panel', 'More channel actions'];
      for (const label of names) {
        const box = await tab.getByRole('button', { name: label }).boundingBox();
        assert.ok(inside(box, 390), `${theme}: ${label} is wholly on screen (${JSON.stringify(box)})`);
        assert.ok(box!.width >= 44 && box!.height >= 44, `${theme}: ${label} is at least 44×44 (${JSON.stringify(box)})`);
        assert.ok(Math.abs((box!.y + box!.height / 2) - (name.y + name.height / 2)) <= 2, `${theme}: ${label} is on the name's row`);
      }
      // The name is shown whole ("docs-room" fits) and isn't overlapped by the actions.
      assert.equal(await tab.getByRole('heading', { name: 'docs-room' }).evaluate((el: HTMLElement) => el.scrollWidth <= el.clientWidth), true, `${theme}: the name is whole`);
      const catchUp = (await tab.getByRole('button', { name: 'Catch up on this space' }).boundingBox())!;
      assert.ok(name.x + name.width <= catchUp.x, `${theme}: the name ends before the actions`);
      // The tabs: their own row, under the name, each 44 px and on screen.
      for (const label of ['Chat', 'Docs']) {
        const box = await tab.getByRole('tab', { name: label }).boundingBox();
        assert.ok(inside(box, 390) && box!.height >= 44, `${theme}: the ${label} tab (${JSON.stringify(box)})`);
        assert.ok(box!.y >= name.y + name.height, `${theme}: the ${label} tab is below the name`);
      }
      // Members and Mute are not on the bar; More holds them.
      assert.equal(await tab.locator('button[title="View members"]').isVisible(), false, `${theme}: no members pill`);
      assert.equal(await tab.locator('button[title="Mute channel"]').isVisible(), false, `${theme}: no mute pill`);
      await tab.getByRole('button', { name: 'More channel actions' }).click();
      await tab.getByRole('dialog', { name: 'Channel actions' }).waitFor();
      await tab.getByRole('menuitem', { name: 'Mute channel' }).waitFor();
      await tab.getByRole('menuitem', { name: 'Members (3)' }).click();
      assert.equal(await tab.evaluate(() => (window as any).__members), 1);
      assert.deepEqual(errors, []);
      await phone.close();

      // Desktop: one 48 px row, the tabs beside the name, the members and mute pills shown, More hidden.
      const desktop = await browser.newContext({ viewport: { width: 1280, height: 800 } });
      const wide = await desktop.newPage();
      await wide.setContent(appHtml({ theme, css }));
      await wide.addScriptTag({ content: js });
      const row = wide.locator('[data-chat-header]');
      await row.waitFor();
      assert.equal(Math.round((await row.boundingBox())!.height), 48, `${theme}: the desktop row is 48 px`);
      const title = (await wide.getByRole('heading', { name: 'docs-room' }).boundingBox())!;
      const chat = (await wide.getByRole('tab', { name: 'Chat' }).boundingBox())!;
      assert.ok(Math.abs((chat.y + chat.height / 2) - (title.y + title.height / 2)) <= 2 && chat.x > title.x + title.width, `${theme}: the tabs follow the name on one row`);
      assert.equal(await wide.locator('button[title="View members"]').isVisible(), true);
      assert.match(await wide.locator('button[title="View members"]').innerText(), /3/);
      assert.equal(await wide.locator('button[title="Mute channel"]').isVisible(), true);
      assert.equal(await wide.getByText('Where the docs live').isVisible(), true, `${theme}: the topic shows on a desktop`);
      assert.match(await wide.getByRole('button', { name: 'Catch up on this space' }).innerText(), /Catch Up/);
      assert.equal(await wide.getByRole('button', { name: 'More channel actions' }).isVisible(), false);
      await desktop.close();
    }
  } finally {
    await browser.close();
  }
});

const FADE_HARNESS = `
import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { ScrollFadeArea } from './src/components/scroll-fade-area';
function Harness() {
  const [rows, setRows] = useState(20);
  window.__setRows = setRows;
  return <div style={{ height: '200px', display: 'flex', flexDirection: 'column' }}>
    <ScrollFadeArea className="flex-1 overflow-y-auto min-h-0">
      {Array.from({ length: rows }, (_, i) => <div key={i} style={{ height: '36px' }}>Row {i + 1}</div>)}
    </ScrollFadeArea>
  </div>;
}
createRoot(document.getElementById('root')).render(<Harness/>);`;

test('polish2 P12: the sidebar scroll area fades the edge where more is hidden, and not when everything fits', async () => {
  const css = await appStyles(['src/components/scroll-fade-area.tsx', 'src/components/sidebar.tsx']);
  const js = await bundleOf(FADE_HARNESS);
  const browser = await launch();
  try {
    const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
    const tab = await context.newPage();
    const errors: string[] = [];
    tab.on('pageerror', (e: Error) => errors.push(e.message));
    await tab.setContent(appHtml({ theme: 'dark', css }));
    await tab.addScriptTag({ content: js });
    const area = tab.locator('[data-fade-bottom], .overflow-y-auto').first();
    await tab.getByText('Row 1', { exact: true }).waitFor();
    const state = () => area.evaluate((el: HTMLElement) => ({
      top: el.hasAttribute('data-fade-top'), bottom: el.hasAttribute('data-fade-bottom'),
      mask: getComputedStyle(el).maskImage || getComputedStyle(el).webkitMaskImage,
    }));
    await tab.waitForFunction(() => document.querySelector('[data-fade-bottom]') !== null);
    let now = await state();
    assert.deepEqual([now.top, now.bottom], [false, true], 'at the top: the bottom fades');
    assert.match(now.mask, /linear-gradient/);
    await area.evaluate((el: HTMLElement) => { el.scrollTop = 100; });
    await tab.waitForFunction(() => document.querySelector('[data-fade-top][data-fade-bottom]') !== null);
    await area.evaluate((el: HTMLElement) => { el.scrollTop = el.scrollHeight; });
    await tab.waitForFunction(() => document.querySelector('[data-fade-top]:not([data-fade-bottom])') !== null);
    // Everything fits: no fade at all.
    await tab.evaluate(() => (window as any).__setRows(3));
    await tab.waitForFunction(() => document.querySelector('[data-fade-top], [data-fade-bottom]') === null);
    now = await state();
    assert.equal(now.mask === 'none' || now.mask === '' || now.mask === undefined, true, `no mask (${now.mask})`);
    assert.deepEqual(errors, []);
    await context.close();
  } finally {
    await browser.close();
  }
  // The sidebar's contextual area (the drive tree, the chat lists) is that scroll area.
  const sidebar = readFileSync(fileURLToPath(new URL('../components/sidebar.tsx', import.meta.url)), 'utf8');
  assert.match(sidebar, /<ScrollFadeArea className="flex-1 overflow-y-auto min-h-0">\s*\{contextualContent\}\s*<\/ScrollFadeArea>/);
});
// Polish2 fix round 1. M3: a name too long for the row is cut short, and its tooltip carries the whole name and the
// rename hint. M4: the header's deft pills take their sizes from the shared classes (no min-h utilities on them): 30 px
// on a desktop pointer, as before, and the 44 px floor on touch.
test('polish2 r1 (M3, M4): a long channel name truncates with the whole name in its tooltip; the pills keep their sizes with no min-h utilities', async () => {
  const source = readFileSync(fileURLToPath(new URL('../components/space-chat-header.tsx', import.meta.url)), 'utf8');
  const deftClasses = [...source.matchAll(/className="([^"]*\bdeft-[^"]*)"/g)].map((m) => m[1]!);
  assert.ok(deftClasses.length >= 6, 'the header\'s deft controls');
  for (const classes of deftClasses) assert.doesNotMatch(classes, /(^|\s)(md:|sm:)?min-h-/, `no min-h utility on "${classes}"`);
  const chat = readFileSync(fileURLToPath(new URL('../components/space-chat.tsx', import.meta.url)), 'utf8');
  const huddle = chat.slice(chat.indexOf('huddle={HUDDLES_ENABLED'), chat.indexOf('recapLoading={recapLoading}'));
  assert.ok(huddle.length > 0, 'the huddle slot');
  assert.doesNotMatch(huddle, /deft-pill[^"]*min-h-/, 'the huddle pills too');

  const long = 'product-design-review-and-planning-for-the-first-quarter-launch-and-everything-after-it';
  const css = await appStyles(['src/components/space-chat-header.tsx']);
  const js = await bundleOf(HEADER_HARNESS);
  const browser = await launch();
  try {
    // A desktop with the sidebar open: 1280 less the 240 px sidebar.
    const desktop = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const tab = await desktop.newPage();
    const errors: string[] = [];
    tab.on('pageerror', (e: Error) => errors.push(e.message));
    await tab.setContent(appHtml({ theme: 'dark', css }));
    await tab.evaluate((name: string) => { (window as any).__name = name; (window as any).__width = '1040px'; }, long);
    await tab.addScriptTag({ content: js });
    const heading = tab.getByRole('heading', { name: long });
    await heading.waitFor();
    const fit = await heading.evaluate((el: HTMLElement) => ({ scroll: el.scrollWidth, client: el.clientWidth, title: el.getAttribute('title') }));
    assert.ok(fit.scroll > fit.client, `the name is cut short (${JSON.stringify(fit)})`);
    assert.equal(fit.title, `${long}\nDouble-click to rename`, 'the tooltip has the whole name and the hint');
    const row = await tab.locator('[data-chat-header]').evaluate((el: HTMLElement) => ({ scroll: el.scrollWidth, client: el.clientWidth }));
    assert.ok(row.scroll <= row.client, `the row clips nothing (${JSON.stringify(row)})`);
    for (const name of ['Catch up on this space', 'Open knowledge panel']) {
      const box = (await tab.getByRole('button', { name }).boundingBox())!;
      assert.ok(box.x + box.width <= 1040 + 0.5, `${name} is inside the header`);
      assert.equal(Math.round(box.height), 30, `${name} keeps its 30 px desktop height`);
    }
    assert.equal(Math.round((await tab.getByRole('tab', { name: 'Chat' }).boundingBox())!.height), 30, 'the Chat tab keeps 30 px');
    assert.equal(Math.round((await tab.locator('button[title="View members"]').boundingBox())!.height), 30, 'the members pill keeps 30 px');
    await heading.dblclick();
    assert.equal(await tab.evaluate(() => (window as any).__rename), true, 'double-click starts a rename');
    assert.deepEqual(errors, []);
    await desktop.close();

    // On touch the same pills take the 44 px floor.
    const phone = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
    const small = await phone.newPage();
    await small.setContent(appHtml({ theme: 'dark', css }));
    await small.evaluate((name: string) => { (window as any).__name = name; }, long);
    await small.addScriptTag({ content: js });
    await small.getByRole('heading', { name: long }).waitFor();
    for (const name of ['Catch up on this space', 'Open knowledge panel', 'More channel actions']) {
      const box = (await small.getByRole('button', { name }).boundingBox())!;
      assert.ok(box.width >= 44 && box.height >= 44 && box.x + box.width <= 390.5, `${name}: ${JSON.stringify(box)}`);
    }
    assert.ok(await small.evaluate(() => document.documentElement.scrollWidth <= 390), 'no sideways scroll');
    await phone.close();
  } finally {
    await browser.close();
  }
});