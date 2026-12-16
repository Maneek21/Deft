// Layout checks measure where overlays and screens come to rest, so these pages ask for reduced motion (motion 170).
import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { appStyles, appHtml } from '../../test/mounted/app-styles';
import { takes44 } from '../../test/mounted/tap-area';

// DOCS-UI polish wave 2 (visual review, 2 Dec): layout checks at 390 px with touch and at 1280 px, on component
// harnesses (the component alone, with U1's appStyles in appHtml({ theme })).
// - D1: the chat header. At 390 nothing clips: the name and three 44 px icon actions (Catch up, Knowledge, More) on
//   one row; Members and the channel's notification level (All messages, Mentions only, Mute) are in More.
//   At 1280 one row with the level's picker, and the topic on a line under the name (170).
// - D1 phone views (167): on a phone there is no Chat/Docs tab row. More lists the views first (Chat and Docs, the
//   current one checked), then Members and the notification level. In Docs a small "Docs" chip follows the name and
//   goes back to Chat.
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
  const onTab = (next) => { window.__tabs = (window.__tabs || []).concat(next); setTab(next); };
  return <div className="px-3 md:px-5 border-b" style={{ borderColor: 'var(--outline-variant)', width: window.__width }}>
    <SpaceChatHeader isDm={!!window.__dm}
      name={window.__name || 'docs-room'} onStartRename={() => { window.__rename = true; }}
      topic={window.__topic === undefined ? 'Where the docs live' : window.__topic} spaceDescription="Olive, Mia and the Scribe agent"
      activeTab={tab} onTab={onTab} pinCount={2} memberCount={3}
      onMembers={() => { window.__members = (window.__members || 0) + 1; }}
      notifyLevel={level} onNotifyLevel={(next) => { setLevel(next); window.__level = next; }}
      recapLoading={false} onCatchUp={() => { window.__catchUp = true; }}
      huddle={window.__huddle ? <button className="deft-pill" aria-label="Join the huddle"><span className="hidden md:inline">Huddle</span></button> : undefined}
      showKnowledge={!!window.__knowledge} onToggleKnowledge={() => { window.__toggled = (window.__toggled || 0) + 1; }} />
  </div>;
}
createRoot(document.getElementById('root')).render(<Harness/>);`;

test('170: on a phone a channel\'s whole name is read beside the huddle, Catch up and More; Knowledge is in More', async () => {
  const css = await appStyles(['src/components/space-chat-header.tsx']);
  const js = await bundleOf(HEADER_HARNESS);
  const browser = await launch();
  try {
    for (const [width, open] of [[390, false], [360, true]] as const) {
      const phone = await browser.newContext({ reducedMotion: 'reduce', viewport: { width, height: 800 }, hasTouch: true, isMobile: true });
      const tab = await phone.newPage();
      await tab.setContent(appHtml({ theme: 'light', css }));
      await tab.evaluate((knowledge: boolean) => { const w = window as any; w.__name = 'beacon-2-launch'; w.__huddle = true; w.__knowledge = knowledge; }, open);
      await tab.addScriptTag({ content: js });
      const heading = tab.getByRole('heading', { name: 'beacon-2-launch' });
      await heading.waitFor();
      const name = await heading.evaluate((el: HTMLElement) => ({ needs: el.scrollWidth, has: el.clientWidth }));
      assert.ok(name.needs <= name.has, `${width}px: the whole name (${JSON.stringify(name)})`);
      for (const label of ['Join the huddle', 'Catch up on this space', 'More space actions']) assert.ok(inside(await tab.getByRole('button', { name: label }).boundingBox(), width), `${width}px: ${label}`);
      const knowledge = open ? 'Close knowledge panel' : 'Open knowledge panel';
      assert.equal(await tab.getByRole('button', { name: knowledge }).count(), 0, `${width}px: not on the bar`);
      await tab.getByRole('button', { name: 'More space actions' }).click();
      // The quiet line is left out on a phone and read here.
      for (const line of ['Where the docs live', 'Olive, Mia and the Scribe agent']) {
        assert.equal(await tab.getByText(line).filter({ visible: true }).count(), 1, `${width}px: ${line}`);
      }
      await tab.getByRole('menuitem', { name: knowledge }).click();
      assert.equal(await tab.evaluate(() => (window as any).__toggled), 1, `${width}px: More opens and closes it`);
      await phone.close();
    }
    // On a desktop one line: the topic, or else the description.
    for (const topic of ['Where the docs live', null]) {
      const wide = await browser.newPage({ reducedMotion: 'reduce', viewport: { width: 1280, height: 800 } });
      await wide.setContent(appHtml({ theme: 'light', css }));
      await wide.evaluate((value: string | null) => { (window as any).__topic = value; }, topic);
      await wide.addScriptTag({ content: js });
      await wide.getByText(topic ?? 'Olive, Mia and the Scribe agent').waitFor();
      assert.equal(await wide.locator('[data-chat-header] p').count(), 1);
      await wide.close();
    }
  } finally { await browser.close(); }
});

test('polish2 D1: at 390 px the chat header clips nothing (no tab row, 44 px icon actions, Members and the notification level in More); at 1280 px one row as before, with the level picker', async () => {
  const css = await appStyles(['src/components/space-chat-header.tsx']);
  const js = await bundleOf(HEADER_HARNESS);
  const browser = await launch();
  try {
    for (const theme of ['dark', 'light'] as const) {
      // Phone.
      const phone = await browser.newContext({ reducedMotion: 'reduce', viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
      const tab = await phone.newPage();
      const errors: string[] = [];
      tab.on('pageerror', (e: Error) => errors.push(e.message));
      await tab.setContent(appHtml({ theme, css }));
      await tab.addScriptTag({ content: js });
      const header = tab.locator('[data-chat-header]');
      await header.waitFor();
      assert.ok(await tab.evaluate(() => document.documentElement.scrollWidth <= 390), `${theme}: no sideways scroll`);
      // An icon pill's unseen tap area (170) reaches 4 px past the last one, into the chat's own padding.
      const clip = await header.evaluate((el: HTMLElement) => ({ scroll: el.scrollWidth, client: el.clientWidth }));
      assert.ok(clip.scroll <= clip.client + 4, `${theme}: the header row clips nothing (${JSON.stringify(clip)})`);
      const name = (await tab.getByRole('heading', { name: 'docs-room' }).boundingBox())!;
      const names = ['Catch up on this space', 'More space actions'];
      for (const label of names) {
        const box = await tab.getByRole('button', { name: label }).boundingBox();
        assert.ok(inside(box, 390), `${theme}: ${label} is wholly on screen (${JSON.stringify(box)})`);
        assert.equal(Math.round(box!.height), 32, `${theme}: ${label} is a 32 px pill (${JSON.stringify(box)})`);
        assert.ok(await takes44(tab.getByRole('button', { name: label })), `${theme}: ${label} takes a tap over 44×44`);
        assert.ok(Math.abs((box!.y + box!.height / 2) - (name.y + name.height / 2)) <= 2, `${theme}: ${label} is on the name's row`);
      }
      // The name is shown whole ("docs-room" fits) and isn't overlapped by the actions.
      assert.equal(await tab.getByRole('heading', { name: 'docs-room' }).evaluate((el: HTMLElement) => el.scrollWidth <= el.clientWidth), true, `${theme}: the name is whole`);
      const catchUp = (await tab.getByRole('button', { name: 'Catch up on this space' }).boundingBox())!;
      assert.ok(name.x + name.width <= catchUp.x, `${theme}: the name ends before the actions`);
      // No Chat/Docs tab row on a phone: the views are in More, and the header is one row.
      assert.equal(await tab.locator('[data-chat-tabs]').isVisible(), false, `${theme}: no tab row`);
      assert.equal(await tab.getByRole('tab').count(), 0, `${theme}: no tabs`);
      const headerBox = (await header.boundingBox())!;
      assert.ok(headerBox.height < 70, `${theme}: one row, nothing below the name's row (${JSON.stringify(headerBox)})`);
      // Members and the notification level are not on the bar; More holds them. The level is three choices, the
      // current one checked (#769: they replace the old mute toggle).
      assert.equal(await tab.locator('button[title="View members"]').isVisible(), false, `${theme}: no members pill`);
      assert.equal(await tab.getByRole('combobox', { name: 'Space alerts' }).isVisible(), false, `${theme}: no level picker on the bar`);
      assert.equal(await tab.locator('button[title="Mute channel"]').count(), 0, `${theme}: no mute toggle`);
      await tab.getByRole('button', { name: 'More space actions' }).click();
      await tab.getByRole('dialog', { name: 'Space actions' }).waitFor();
      for (const [label, checked] of [['All messages', 'true'], ['Mentions only', 'false'], ['Mute', 'false']]) {
        assert.equal(await tab.getByRole('menuitemradio', { name: label }).getAttribute('aria-checked'), checked, `${theme}: ${label} in More`);
      }
      await tab.getByRole('menuitemradio', { name: 'Mentions only' }).click();
      assert.equal(await tab.evaluate(() => (window as any).__level), 'mentions', `${theme}: More sets the level`);
      await tab.getByRole('button', { name: 'More space actions' }).click();
      await tab.getByRole('dialog', { name: 'Space actions' }).waitFor();
      assert.equal(await tab.getByRole('menuitemradio', { name: 'Mentions only' }).getAttribute('aria-checked'), 'true', `${theme}: the new level is checked`);
      await tab.getByRole('menuitem', { name: 'Members (3)' }).click();
      assert.equal(await tab.evaluate(() => (window as any).__members), 1);
      assert.deepEqual(errors, []);
      await phone.close();

      // Desktop: one row (the name and the topic under it), the tabs beside the name, the members pill and the level picker shown, More hidden.
      const desktop = await browser.newContext({ reducedMotion: 'reduce', viewport: { width: 1280, height: 800 } });
      const wide = await desktop.newPage();
      await wide.setContent(appHtml({ theme, css }));
      await wide.addScriptTag({ content: js });
      const row = wide.locator('[data-chat-header]');
      await row.waitFor();
      const rowHeight = (await row.boundingBox())!.height;
      assert.ok(rowHeight <= 64, `${theme}: the desktop header is one row (${rowHeight})`);
      const title = (await wide.getByRole('heading', { name: 'docs-room' }).boundingBox())!;
      const chat = (await wide.getByRole('tab', { name: 'Chat' }).boundingBox())!;
      assert.ok(chat.y < title.y + title.height && chat.y + chat.height > title.y && chat.x > title.x + title.width, `${theme}: the tabs follow the name on one row`);
      const topic = (await wide.getByText('Where the docs live').boundingBox())!;
      assert.ok(topic.y >= title.y + title.height - 1, `${theme}: the topic is under the name`);
      assert.equal(await wide.locator('button[title="View members"]').isVisible(), true);
      assert.match(await wide.locator('button[title="View members"]').innerText(), /3/);
      const picker = wide.getByRole('combobox', { name: 'Space alerts' });
      assert.equal(await picker.isVisible(), true, `${theme}: the level picker shows on a desktop`);
      assert.deepEqual(await picker.locator('option').allTextContents(), ['All messages', 'Mentions only', 'Mute']);
      assert.equal(await picker.inputValue(), 'all');
      assert.equal(await wide.locator('button[title="Mute channel"]').count(), 0, `${theme}: no mute toggle`);
      await picker.selectOption('nothing');
      assert.equal(await wide.evaluate(() => (window as any).__level), 'nothing', `${theme}: the picker sets the level`);
      assert.equal(await picker.inputValue(), 'nothing');
      assert.equal((await row.boundingBox())!.height, rowHeight, `${theme}: the row keeps its height with the picker`);
      assert.equal(await wide.getByText('Where the docs live').isVisible(), true, `${theme}: the topic shows on a desktop`);
      assert.match(await wide.getByRole('button', { name: 'Catch up on this space' }).innerText(), /Catch up/);
      assert.equal(await wide.getByRole('button', { name: 'More space actions' }).isVisible(), false);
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
      const desktop = await browser.newContext({ reducedMotion: 'reduce', viewport: { width: 1200, height: 800 } });
      const tab = await desktop.newPage();
      const errors: string[] = [];
      tab.on('pageerror', (e: Error) => errors.push(e.message));
      await tab.setContent(appHtml({ theme, css }));
      await tab.evaluate(() => { (window as any).__width = '560px'; });
      await tab.addScriptTag({ content: js });
      const picker = tab.getByRole('combobox', { name: 'Space alerts' });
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

// #769 r4: the level picker is an icon pill, the same box as the mute toggle it replaced: a deft-pill-icon, 36 × 30,
// and 44 × 44 under the touch floor, like Knowledge beside it. The real select lies invisibly over it. Its icon is the
// level. Checked in a 1200 px window less the 240 px sidebar and the 400 px Knowledge panel with a huddle, at the
// narrowest desktop (768 px less the sidebar), in a full 1200 px row, and in that row under a coarse pointer: in each
// the picker is the old toggle's box (so the header's widths are master's), its icon whole, and it works. In the full
// rows nothing overflows and no control sits over another. A narrow pane with a huddle overflows on master too; that
// fit is its own change ("chat header fits a narrow pane").
test('#769 r4: the level picker is an icon pill the size of the old mute toggle; its icon is the level; the keyboard sets it', async () => {
  const css = await appStyles(['src/components/space-chat-header.tsx']);
  const js = await bundleOf(HEADER_HARNESS);
  const browser = await launch();
  try {
    for (const theme of ['light', 'dark'] as const) {
      for (const c of [
        { label: '1200 px, huddle, Knowledge open', viewport: 1200, width: '560px', huddle: true, knowledge: true, touch: false },
        { label: 'narrowest desktop', viewport: 768, width: '528px', huddle: false, knowledge: false, touch: false },
        { label: '1200 px', viewport: 1200, width: '100%', huddle: true, knowledge: false, touch: false },
        { label: '1200 px, coarse pointer', viewport: 1200, width: '100%', huddle: true, knowledge: false, touch: true },
      ]) {
        const at = `${theme}, ${c.label}`;
        const context = await browser.newContext({ reducedMotion: 'reduce', viewport: { width: c.viewport, height: 800 }, hasTouch: c.touch });
        try {
          const page = await context.newPage();
          const errors: string[] = [];
          page.on('pageerror', (e: Error) => errors.push(e.message));
          await page.setContent(appHtml({ theme, css }));
          await page.evaluate((cfg: typeof c) => { const w = window as any; w.__width = cfg.width; w.__huddle = cfg.huddle; w.__knowledge = cfg.knowledge; }, c);
          await page.addScriptTag({ content: js });
          const header = page.locator('[data-chat-header]');
          const picker = page.getByRole('combobox', { name: /^Space alerts: / });
          await picker.waitFor();
          assert.equal(await picker.getAttribute('aria-label'), 'Space alerts: All messages', `${at}: the name says the level`);
          assert.equal(await page.evaluate(() => matchMedia('(pointer: coarse)').matches), c.touch, `${at}: the pointer`);
          const pill = header.locator('label', { has: picker });
          const knowledge = page.getByRole('button', { name: c.knowledge ? 'Close knowledge panel' : 'Open knowledge panel' });
          const size = c.touch ? [36, 32] : [36, 30];
          const pillBox = (await pill.boundingBox())!;
          const knowledgeBox = (await knowledge.boundingBox())!;
          assert.deepEqual([Math.round(pillBox.width), Math.round(pillBox.height)], size, `${at}: the pill is the old toggle's box (${JSON.stringify(pillBox)})`);
          assert.deepEqual([Math.round(knowledgeBox.width), Math.round(knowledgeBox.height)], size, `${at}: Knowledge, beside it, is the same box`);
          // The select covers the pill (a click anywhere on it opens the list) and draws nothing. Under a finger it covers the
          // whole 44 px tap area (170), so the list opens from there too.
          const selectBox = (await picker.boundingBox())!;
          if (c.touch) {
            assert.ok(selectBox.width >= 44 && selectBox.height >= 44 && await takes44(pill), `${at}: the select takes the 44 px tap area (${JSON.stringify(selectBox)})`);
            assert.ok(await takes44(knowledge), `${at}: Knowledge takes a tap over 44×44`);
          } else {
            assert.ok(selectBox.x >= pillBox.x - 0.5 && selectBox.x + selectBox.width <= pillBox.x + pillBox.width + 0.5
              && selectBox.width >= pillBox.width - 2.5 && selectBox.height >= pillBox.height - 2.5, `${at}: the select covers the pill (${JSON.stringify(selectBox)})`);
          }
          assert.equal(await picker.evaluate((el: HTMLElement) => getComputedStyle(el).opacity), '0', `${at}: the select itself is invisible`);
          // The icon is the level, whole and visible inside the pill; the tooltip and the name say the level.
          for (const [level, icon, label] of [['all', 'bell', 'All messages'], ['mentions', 'at-sign', 'Mentions only'], ['nothing', 'bell-off', 'Mute'], ['all', 'bell', 'All messages']]) {
            await picker.selectOption(level);
            assert.equal(await page.evaluate(() => (window as any).__level ?? 'all'), level, `${at}: the picker sets ${level}`);
            const svg = pill.locator('svg');
            assert.equal(await svg.count(), 1, `${at}: one icon`);
            assert.equal(await svg.getAttribute('data-icon'), icon, `${at}: ${level} shows ${icon}`);
            const iconBox = (await svg.boundingBox())!;
            assert.ok(iconBox.width >= 12 && iconBox.x >= pillBox.x && iconBox.x + iconBox.width <= pillBox.x + pillBox.width
              && iconBox.y >= pillBox.y && iconBox.y + iconBox.height <= pillBox.y + pillBox.height, `${at}: the ${icon} icon is whole inside the pill (${JSON.stringify(iconBox)})`);
            assert.equal(await svg.evaluate((el: Element) => getComputedStyle(el).visibility), 'visible', `${at}: the ${icon} icon shows`);
            assert.equal(await pill.getAttribute('title'), `Space alerts: ${label}`, `${at}: the tooltip`);
            assert.equal(await picker.getAttribute('aria-label'), `Space alerts: ${label}`, `${at}: the name`);
          }
          // A full row also has the topic under the name (170).
          if (!c.touch) assert.ok((await header.boundingBox())!.height <= (c.width === '100%' ? 64 : 48), `${at}: one row`);
          // A full row: nothing overflows; no control sits over another.
          if (c.width === '100%') {
            const fit = await header.evaluate((el: HTMLElement) => ({ scroll: el.scrollWidth, client: el.clientWidth }));
            // Under a finger the last icon pill's unseen tap area (170) reaches 4 px past it, into the pane's padding.
            assert.ok(fit.scroll <= fit.client + (c.touch ? 4 : 0), `${at}: the row clips nothing (${JSON.stringify(fit)})`);
            const boxes = await header.evaluate((el: HTMLElement) => [...el.querySelectorAll('button, label, [role="tab"]')]
              .map((node) => { const r = node.getBoundingClientRect(); return { name: (node.getAttribute('aria-label') || node.getAttribute('title') || node.textContent || '').trim(), left: r.left, right: r.right, top: r.top, bottom: r.bottom }; })
              .filter((b) => b.right > b.left && b.bottom > b.top));
            const hits: string[] = [];
            for (let i = 0; i < boxes.length; i++) for (let j = i + 1; j < boxes.length; j++) {
              const a = boxes[i], b = boxes[j];
              if (Math.min(a.right, b.right) - Math.max(a.left, b.left) > 0.5 && Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > 0.5) hits.push(`${a.name} / ${b.name}`);
            }
            assert.deepEqual(hits, [], `${at}: no control overlaps another`);
          }
          // The keyboard: Tab reaches the picker, the pill shows a focus ring, an arrow key sets the next level.
          if (!c.touch && c.width === '100%') {
            for (let i = 0; i < 25 && !(await picker.evaluate((el: HTMLElement) => el === document.activeElement)); i++) await page.keyboard.press('Tab');
            assert.equal(await picker.evaluate((el: HTMLElement) => el === document.activeElement), true, `${at}: Tab reaches the picker`);
            const ring = await pill.evaluate((el: HTMLElement) => { const s = getComputedStyle(el); return { style: s.outlineStyle, width: parseFloat(s.outlineWidth) }; });
            assert.ok(ring.style !== 'none' && ring.width >= 2, `${at}: the pill shows a focus ring (${JSON.stringify(ring)})`);
            await page.keyboard.press('ArrowDown');
            assert.equal(await page.evaluate(() => (window as any).__level), 'mentions', `${at}: ArrowDown sets the next level`);
            assert.equal(await picker.inputValue(), 'mentions');
            assert.equal(await pill.locator('svg').getAttribute('data-icon'), 'at-sign', `${at}: and its icon`);
          }
          assert.deepEqual(errors, []);
        } finally { await context.close(); }
      }
    }
  } finally {
    await browser.close();
  }
});

// D1 phone views (167): the Chat/Docs switch lives in More on a phone. In each theme, at 390 and 360 px, for a
// channel and a DM: More lists Chat and Docs first (menuitemradio, the current one aria-checked), a separator, then
// Members and the notification level. Picking Docs switches and closes the menu; the "Docs" chip ("Back to chat") then follows the name
// on its row, at least 44 px, and tapping it goes back to Chat. The keyboard works the same: arrows move, Enter picks.
test('polish2 D1 phone views: Chat and Docs are in More with the current one checked; in Docs a chip after the name goes back to Chat', async () => {
  const css = await appStyles(['src/components/space-chat-header.tsx']);
  const js = await bundleOf(HEADER_HARNESS);
  const browser = await launch();
  try {
    for (const theme of ['dark', 'light'] as const) {
      for (const width of [390, 360]) {
        for (const dm of [false, true]) {
          const label = `${theme} ${width}${dm ? ' DM' : ''}`;
          const phone = await browser.newContext({ reducedMotion: 'reduce', viewport: { width, height: 800 }, hasTouch: true, isMobile: true });
          const tab = await phone.newPage();
          const errors: string[] = [];
          tab.on('pageerror', (e: Error) => errors.push(e.message));
          await tab.setContent(appHtml({ theme, css }));
          await tab.evaluate((isDm: boolean) => { (window as any).__dm = isDm; }, dm);
          await tab.addScriptTag({ content: js });
          const header = tab.locator('[data-chat-header]');
          await header.waitFor();
          const heading = tab.getByRole('heading', { name: 'docs-room' });
          const chip = tab.getByRole('button', { name: 'Back to chat' });
          assert.equal(await tab.locator('[data-chat-tabs]').isVisible(), false, `${label}: no tab row`);
          assert.equal(await chip.count(), 0, `${label}: no chip in Chat`);

          // More: the views first, then Members and the notification level.
          const more = tab.getByRole('button', { name: 'More space actions' });
          await more.click();
          const sheet = tab.getByRole('dialog', { name: 'Space actions' });
          await sheet.waitFor();
          const entries = await sheet.locator('[role="menuitemradio"], [role="menuitem"], [role="separator"]').evaluateAll((els: HTMLElement[]) => els.map((el) => ({
            role: el.getAttribute('role'), name: el.textContent?.trim() ?? '', checked: el.getAttribute('aria-checked'),
          })));
          assert.deepEqual(entries, [
            { role: 'menuitemradio', name: 'Chat', checked: 'true' },
            { role: 'menuitemradio', name: 'Docs', checked: 'false' },
            { role: 'separator', name: '', checked: null },
            { role: 'menuitem', name: 'Members (3)', checked: null },
            { role: 'menuitem', name: 'Open knowledge panel', checked: null },
            { role: 'separator', name: '', checked: null },
            { role: 'menuitemradio', name: 'All messages', checked: 'true' },
            { role: 'menuitemradio', name: 'Mentions only', checked: 'false' },
            { role: 'menuitemradio', name: 'Mute', checked: 'false' },
          ], `${label}: the menu`);
          for (const name of ['Chat', 'Docs']) {
            const box = (await sheet.getByRole('menuitemradio', { name }).boundingBox())!;
            assert.ok(box.height >= 44 && inside(box, width), `${label}: ${name} is a 44 px target on screen (${JSON.stringify(box)})`);
          }
          await sheet.getByRole('menuitemradio', { name: 'Docs' }).click();
          await sheet.waitFor({ state: 'hidden' });
          assert.deepEqual(await tab.evaluate(() => (window as any).__tabs), ['docs'], `${label}: Docs picked`);

          // Docs: the chip follows the name on its row, and nothing clips.
          await chip.waitFor();
          assert.equal((await chip.innerText()).trim(), 'Docs');
          const nameBox = (await heading.boundingBox())!;
          const chipBox = (await chip.boundingBox())!;
          assert.ok(Math.round(chipBox.height) === 32 && await takes44(chip) && inside(chipBox, width), `${label}: the chip is a 32 px pill with a 44 px target on screen (${JSON.stringify(chipBox)})`);
          assert.ok(Math.abs((chipBox.y + chipBox.height / 2) - (nameBox.y + nameBox.height / 2)) <= 2, `${label}: the chip is on the name's row`);
          assert.ok(chipBox.x >= nameBox.x + nameBox.width - 0.5, `${label}: the chip follows the name`);
          const catchUp = (await tab.getByRole('button', { name: 'Catch up on this space' }).boundingBox())!;
          assert.ok(chipBox.x + chipBox.width <= catchUp.x, `${label}: the chip ends before the actions`);
          const clip = await header.evaluate((el: HTMLElement) => ({ scroll: el.scrollWidth, client: el.clientWidth }));
          assert.ok(clip.scroll <= clip.client + 4, `${label}: the row clips nothing in Docs (${JSON.stringify(clip)})`);
          assert.ok(await tab.evaluate((w: number) => document.documentElement.scrollWidth <= w, width), `${label}: no sideways scroll`);
          for (const name of ['Catch up on this space', 'More space actions']) {
            const box = (await tab.getByRole('button', { name }).boundingBox())!;
            assert.ok(await takes44(tab.getByRole('button', { name })) && inside(box, width), `${label}: ${name} in Docs (${JSON.stringify(box)})`);
          }

          // More in Docs: Docs is checked now.
          await more.click();
          await sheet.waitFor();
          assert.equal(await sheet.getByRole('menuitemradio', { name: 'Docs' }).getAttribute('aria-checked'), 'true', `${label}: Docs checked`);
          assert.equal(await sheet.getByRole('menuitemradio', { name: 'Chat' }).getAttribute('aria-checked'), 'false', `${label}: Chat unchecked`);
          await tab.keyboard.press('Escape');
          await sheet.waitFor({ state: 'hidden' });

          // The chip goes back to Chat and leaves.
          await chip.click();
          await chip.waitFor({ state: 'detached' });
          assert.deepEqual(await tab.evaluate(() => (window as any).__tabs), ['docs', 'chat'], `${label}: back to Chat`);

          // The keyboard: open More, the first view has focus, ArrowDown moves to Docs, Enter picks it.
          await more.focus();
          await tab.keyboard.press('Enter');
          await sheet.waitFor();
          await tab.waitForFunction(() => document.activeElement?.textContent?.trim() === 'Chat');
          await tab.keyboard.press('ArrowDown');
          assert.equal(await tab.evaluate(() => document.activeElement?.textContent?.trim()), 'Docs', `${label}: ArrowDown moves to Docs`);
          await tab.keyboard.press('Enter');
          await sheet.waitFor({ state: 'hidden' });
          await chip.waitFor();
          assert.deepEqual(await tab.evaluate(() => (window as any).__tabs), ['docs', 'chat', 'docs'], `${label}: Enter picks Docs`);
          assert.deepEqual(errors, []);
          await phone.close();
        }
      }
    }
    // A desktop keeps the inline tabs and shows no chip in Docs.
    const desktop = await browser.newContext({ reducedMotion: 'reduce', viewport: { width: 1280, height: 800 } });
    const wide = await desktop.newPage();
    await wide.setContent(appHtml({ theme: 'light', css }));
    await wide.addScriptTag({ content: js });
    await wide.getByRole('tab', { name: 'Docs' }).click();
    assert.equal(await wide.getByRole('tab', { name: 'Docs' }).getAttribute('aria-selected'), 'true');
    assert.equal(await wide.getByRole('button', { name: 'Back to chat' }).isVisible(), false, 'no chip on a desktop');
    await desktop.close();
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
    const context = await browser.newContext({ reducedMotion: 'reduce', viewport: { width: 390, height: 844 } });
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
    const desktop = await browser.newContext({ reducedMotion: 'reduce', viewport: { width: 1280, height: 800 } });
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
    assert.equal(Math.round((await tab.getByRole('tab', { name: 'Chat' }).boundingBox())!.height), 28, 'the Chat tab is the shared tab');
    assert.equal(Math.round((await tab.locator('button[title="View members"]').boundingBox())!.height), 30, 'the members pill keeps 30 px');
    await heading.dblclick();
    assert.equal(await tab.evaluate(() => (window as any).__rename), true, 'double-click starts a rename');
    assert.deepEqual(errors, []);
    await desktop.close();

    // On touch the same pills show 32 px and take a tap over 44 by 44.
    const phone = await browser.newContext({ reducedMotion: 'reduce', viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
    const small = await phone.newPage();
    await small.setContent(appHtml({ theme: 'dark', css }));
    await small.evaluate((name: string) => { (window as any).__name = name; }, long);
    await small.addScriptTag({ content: js });
    await small.getByRole('heading', { name: long }).waitFor();
    for (const name of ['Catch up on this space', 'More space actions']) {
      const box = (await small.getByRole('button', { name }).boundingBox())!;
      assert.ok(Math.round(box.height) === 32 && await takes44(small.getByRole('button', { name })) && box.x + box.width <= 390.5, `${name}: ${JSON.stringify(box)}`);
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
        const context = await browser.newContext({ reducedMotion: 'reduce', viewport: { width: 1280, height: 800 } });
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