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
//   the first row, the Chat and Docs tabs on their own row; Members and the channel's notification level (All
//   messages, Direct mentions only, Mute) are in More. At 1280 one 48 px row, as before, with the level's picker.
// - r2 I1: an agent edit's run of blocks in the editor: one label, a continuous tint, a gap before the next run.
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
  const [level, setLevel] = useState('all');
  return <div className="px-3 md:px-5 border-b" style={{ borderColor: 'var(--outline-variant)', width: window.__width }}>
    <SpaceChatHeader isDm={false}
      name={window.__name || 'docs-room'} onStartRename={() => { window.__rename = true; }}
      topic="Where the docs live" spaceDescription="Olive, Mia and the Scribe agent"
      activeTab={tab} onTab={setTab} pinCount={2} memberCount={3}
      onMembers={() => { window.__members = (window.__members || 0) + 1; }}
      notifyLevel={level} onNotifyLevel={(next) => { setLevel(next); window.__level = next; }}
      recapLoading={false} onCatchUp={() => { window.__catchUp = true; }}
      showKnowledge={false} onToggleKnowledge={() => {}} />
  </div>;
}
createRoot(document.getElementById('root')).render(<Harness/>);`;

test('polish2 D1: at 390 px the chat header clips nothing (tabs on their own row, 44 px icon actions, Members and the notification level in More); at 1280 px one row as before, with the level picker', async () => {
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
      // Members and the notification level are not on the bar; More holds them. The level is three choices, the
      // current one checked (#769: they replace the old mute toggle).
      assert.equal(await tab.locator('button[title="View members"]').isVisible(), false, `${theme}: no members pill`);
      assert.equal(await tab.getByRole('combobox', { name: 'Notifications for #docs-room' }).isVisible(), false, `${theme}: no level picker on the bar`);
      assert.equal(await tab.locator('button[title="Mute channel"]').count(), 0, `${theme}: no mute toggle`);
      await tab.getByRole('button', { name: 'More channel actions' }).click();
      await tab.getByRole('dialog', { name: 'Channel actions' }).waitFor();
      for (const [label, checked] of [['All messages', 'true'], ['Direct mentions only', 'false'], ['Mute', 'false']]) {
        assert.equal(await tab.getByRole('menuitemradio', { name: label }).getAttribute('aria-checked'), checked, `${theme}: ${label} in More`);
      }
      await tab.getByRole('menuitemradio', { name: 'Direct mentions only' }).click();
      assert.equal(await tab.evaluate(() => (window as any).__level), 'mentions', `${theme}: More sets the level`);
      await tab.getByRole('button', { name: 'More channel actions' }).click();
      await tab.getByRole('dialog', { name: 'Channel actions' }).waitFor();
      assert.equal(await tab.getByRole('menuitemradio', { name: 'Direct mentions only' }).getAttribute('aria-checked'), 'true', `${theme}: the new level is checked`);
      await tab.getByRole('menuitem', { name: 'Members (3)' }).click();
      assert.equal(await tab.evaluate(() => (window as any).__members), 1);
      assert.deepEqual(errors, []);
      await phone.close();

      // Desktop: one 48 px row, the tabs beside the name, the members pill and the level picker shown, More hidden.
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
      const picker = wide.getByRole('combobox', { name: 'Notifications for #docs-room' });
      assert.equal(await picker.isVisible(), true, `${theme}: the level picker shows on a desktop`);
      assert.deepEqual(await picker.locator('option').allTextContents(), ['All messages', 'Direct mentions only', 'Mute']);
      assert.equal(await picker.inputValue(), 'all');
      assert.equal(await wide.locator('button[title="Mute channel"]').count(), 0, `${theme}: no mute toggle`);
      await picker.selectOption('nothing');
      assert.equal(await wide.evaluate(() => (window as any).__level), 'nothing', `${theme}: the picker sets the level`);
      assert.equal(await picker.inputValue(), 'nothing');
      assert.equal(Math.round((await row.boundingBox())!.height), 48, `${theme}: the row stays 48 px with the picker`);
      assert.equal(await wide.getByText('Where the docs live').isVisible(), true, `${theme}: the topic shows on a desktop`);
      assert.match(await wide.getByRole('button', { name: 'Catch up on this space' }).innerText(), /Catch Up/);
      assert.equal(await wide.getByRole('button', { name: 'More channel actions' }).isVisible(), false);
      await desktop.close();
    }
  } finally {
    await browser.close();
  }
});

// #769 review r1: the level picker is wider than the mute toggle it replaced. In a narrow desktop pane (a 1200 px
// window less the 240 px sidebar and the 400 px Knowledge panel) the header must still fit: the picker gives way
// (its text is cut short), the other actions stay whole and inside.
test('#769 r1: in a narrow desktop pane the header with the level picker clips nothing', async () => {
  const css = await appStyles(['src/components/space-chat-header.tsx']);
  const js = await bundleOf(HEADER_HARNESS);
  const browser = await launch();
  try {
    for (const theme of ['light', 'dark'] as const) {
      const desktop = await browser.newContext({ viewport: { width: 1200, height: 800 } });
      const tab = await desktop.newPage();
      const errors: string[] = [];
      tab.on('pageerror', (e: Error) => errors.push(e.message));
      await tab.setContent(appHtml({ theme, css }));
      await tab.evaluate(() => { (window as any).__width = '560px'; });
      await tab.addScriptTag({ content: js });
      const picker = tab.getByRole('combobox', { name: 'Notifications for #docs-room' });
      await picker.waitFor();
      await picker.selectOption('mentions');
      const row = await tab.locator('[data-chat-header]').evaluate((el: HTMLElement) => ({ scroll: el.scrollWidth, client: el.clientWidth, right: el.getBoundingClientRect().right }));
      assert.ok(row.scroll <= row.client, `${theme}: the row clips nothing (${JSON.stringify(row)})`);
      for (const name of ['Catch up on this space', 'Open knowledge panel']) {
        const box = (await tab.getByRole('button', { name }).boundingBox())!;
        assert.ok(box.x + box.width <= row.right + 0.5, `${theme}: ${name} is inside the header (${JSON.stringify(box)})`);
      }
      const pick = (await picker.boundingBox())!;
      assert.ok(pick.width > 0 && pick.x + pick.width <= row.right + 0.5, `${theme}: the picker is inside the header (${JSON.stringify(pick)})`);
      assert.equal(await picker.inputValue(), 'mentions');
      assert.equal(Math.round((await tab.locator('[data-chat-header]').boundingBox())!.height), 48, `${theme}: still one 48 px row`);
      // Review r2: no control may sit over another (the picker gives way; the pills beside it keep their room).
      const overlaps = await tab.locator('[data-chat-header]').evaluate((header: HTMLElement) => {
        const boxes = [...header.querySelectorAll('button, label, [role="tab"]')]
          .map((el) => ({ name: (el.getAttribute('aria-label') || el.getAttribute('title') || el.textContent || '').trim(), r: el.getBoundingClientRect() }))
          .filter(({ r }) => r.width > 0 && r.height > 0);
        const hits: string[] = [];
        for (let i = 0; i < boxes.length; i++) for (let j = i + 1; j < boxes.length; j++) {
          const a = boxes[i].r, b = boxes[j].r;
          const w = Math.min(a.right, b.right) - Math.max(a.left, b.left), h = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
          if (w > 0.5 && h > 0.5) hits.push(`${boxes[i].name} / ${boxes[j].name}`);
        }
        return hits;
      });
      assert.deepEqual(overlaps, [], `${theme}: no control overlaps another`);
      // The picker keeps room for its bell and its arrow.
      assert.ok(pick.width >= 20, `${theme}: the picker is not squeezed away (${JSON.stringify(pick)})`);
      assert.deepEqual(errors, []);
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
// Polish2 fix round 2 (review I1): an agent edit's run of adjacent blocks reads as one group in the real editor: the
// tint and bar run on with no gap between its blocks, under its one label; the next run (another edit) has its own
// label, and a visible gap sets it apart. A real TipTap editor with the document schema and AgentHighlights, styled
// by globals.css.
const RUN_HARNESS = `
import * as Y from 'yjs';
import { Editor } from '@tiptap/core';
import { documentSchemaExtensions } from '@deft/doc-schema/extensions';
import { AgentHighlights, AGENT_HIGHLIGHT_MAP, AGENT_HIGHLIGHT_KEY } from './src/lib/editor/agent-highlights';
const ydoc = new Y.Doc();
ydoc.getMap(AGENT_HIGHLIGHT_MAP).set(AGENT_HIGHLIGHT_KEY, window.__highlights);
const names = { 'u-old': 'Old agent', 'u-new': 'New agent', 'u-sam': 'Sam' };
const paragraph = (id, text) => ({ type: 'paragraph', attrs: { id }, content: [{ type: 'text', text }] });
new Editor({
  element: document.getElementById('root'),
  content: { type: 'doc', content: [paragraph('p1', 'First paragraph'), paragraph('p2', 'Second paragraph'), paragraph('p3', 'Third paragraph'), paragraph('p4', 'Fourth paragraph')] },
  editorProps: { attributes: { class: 'deft-editor deft-document-editor' } },
  extensions: [...documentSchemaExtensions(), AgentHighlights.configure({ ydoc, nameFor: (id) => names[id] ?? 'A collaborator', now: () => Date.parse('2026-12-01T10:00:00Z') })],
});`;

test('polish2 r2 (I1): in the editor a run of blocks has one label and a continuous tint; a neighbouring run is set apart', async () => {
  const css = await appStyles(['src/lib/editor']);
  const js = await bundleOf(RUN_HARNESS);
  const browser = await launch();
  const until = (minutes: number) => new Date(Date.parse('2026-12-01T10:00:00Z') + minutes * 60_000).toISOString();
  try {
    for (const theme of ['dark', 'light'] as const) {
      const mount = async (highlights: unknown[]) => {
        const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
        const tab = await context.newPage();
        const errors: string[] = [];
        tab.on('pageerror', (e: Error) => errors.push(e.message));
        await tab.setContent(appHtml({ theme, css }));
        await tab.evaluate((h: unknown) => { (window as any).__highlights = h; }, highlights);
        await tab.addScriptTag({ content: js });
        await tab.locator('[data-agent-highlight-label]').first().waitFor();
        const blocks: Array<{ id: string | null; run: string | null; top: number; bottom: number; background: string }> = await tab.evaluate(() => Array.from(document.querySelectorAll<HTMLElement>('.ProseMirror > p')).map((el) => {
          const box = el.getBoundingClientRect();
          return { id: el.getAttribute('data-id'), run: el.getAttribute('data-agent-run'), top: box.top, bottom: box.bottom,
            background: getComputedStyle(el).backgroundColor };
        }));
        const labels: Array<{ text: string | null; top: number; bottom: number }> = await tab.locator('[data-agent-highlight-label]').evaluateAll((els: HTMLElement[]) => els.map((el) => ({
          text: el.textContent, top: el.getBoundingClientRect().top, bottom: el.getBoundingClientRect().bottom,
        })));
        return { context, errors, blocks, labels };
      };

      // A lone edit on p1 and p2: one label, marked as a 2-paragraph run; p1 and p2 touch (no gap in the tint).
      const lone = await mount([{ blockIds: ['p1', 'p2'], agentUserId: 'u-new', askerUserId: 'u-sam', until: until(10) }]);
      assert.equal(lone.labels.length, 1, `${theme}: one label`);
      assert.equal(lone.labels[0]!.text, 'New agent · for Sam · applies to 2 paragraphs below');
      assert.deepEqual(lone.blocks.slice(0, 2).map((b) => b.run), ['start', 'end']);
      assert.ok(Math.abs(lone.blocks[1]!.top - lone.blocks[0]!.bottom) <= 0.5, `${theme}: no gap inside the run (${JSON.stringify(lone.blocks)})`);
      assert.equal(lone.blocks[0]!.background, lone.blocks[1]!.background, `${theme}: one tint`);
      assert.notEqual(lone.blocks[0]!.background, 'rgba(0, 0, 0, 0)', `${theme}: tinted`);
      assert.equal(lone.blocks[2]!.run, null, `${theme}: p3 is not highlighted`);
      assert.deepEqual(lone.errors, []);
      await lone.context.close();

      // Two adjacent runs with different latest edits: two labels; the second run's label sits between them, a gap.
      const two = await mount([
        { blockIds: ['p1', 'p2'], agentUserId: 'u-old', askerUserId: 'u-sam', until: until(5) },
        { blockIds: ['p3', 'p4'], agentUserId: 'u-new', askerUserId: 'u-sam', until: until(10) },
      ]);
      assert.deepEqual(two.labels.map((l) => l.text), ['Old agent · for Sam · applies to 2 paragraphs below', 'New agent · for Sam · applies to 2 paragraphs below']);
      assert.deepEqual(two.blocks.map((b) => b.run), ['start', 'end', 'start', 'end']);
      assert.ok(Math.abs(two.blocks[1]!.top - two.blocks[0]!.bottom) <= 0.5 && Math.abs(two.blocks[3]!.top - two.blocks[2]!.bottom) <= 0.5,
        `${theme}: each run is continuous`);
      const boundary = two.blocks[2]!.top - two.blocks[1]!.bottom;
      assert.ok(boundary >= 12, `${theme}: a visible gap between the runs (${boundary} px)`);
      assert.ok(two.labels[1]!.top >= two.blocks[1]!.bottom - 0.5 && two.labels[1]!.bottom <= two.blocks[2]!.top + 0.5, `${theme}: the second label sits in the gap`);
      assert.deepEqual(two.errors, []);
      await two.context.close();
    }
  } finally {
    await browser.close();
  }
});