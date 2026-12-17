/** CI only: write these tests locally; run the mounted browser harness in CI. */
import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { appStyles, appHtml } from '../../test/mounted/app-styles';

// The chat header fits a narrow pane: in a 1200 px window less the 240 px sidebar and the 400 px Knowledge panel (a
// 560 px pane), with a huddle, large pin and member counts, a recap being read and long names, every control stays
// whole on the one 48 px row and nothing overflows.

const web = fileURLToPath(new URL('../..', import.meta.url));
const require = createRequire(path.join(web, 'package.json'));
const { chromium } = require('playwright');
const { build } = require('esbuild');
const launch = () => chromium.launch({ headless: true, ...(process.env.DEFT_TEST_BROWSER_EXECUTABLE ? { executablePath: process.env.DEFT_TEST_BROWSER_EXECUTABLE } : {}) });

async function bundle(contents: string): Promise<string> {
  const result = await build({
    stdin: { resolveDir: web, loader: 'tsx', contents }, bundle: true, write: false,
    platform: 'browser', format: 'iife', jsx: 'automatic', loader: { '.css': 'empty' },
    banner: { js: 'var process = { env: {} };' }, alias: { '@': path.join(web, 'src') },
    define: { 'process.env.NODE_ENV': '"test"' },
  });
  return result.outputFiles[0].text;
}

const HEADER_HARNESS = `
import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { Mic } from 'lucide-react';
import { SpaceChatHeader } from './src/components/space-chat-header';
function Harness() {
  const c = window.__config;
  const [level, setLevel] = useState(c.level);
  return <div className={c.pane ? '@container' : 'px-3 md:px-5'} style={c.pane ? { width: c.pane, padding: '0 20px' } : { width: c.width || '100%' }}>
    <SpaceChatHeader isDm={c.dm} name={c.name} topic="A very long fictional observatory topic repeated until the available space is exhausted"
      activeTab="chat" onTab={() => {}} pinCount={c.pins ?? 123} memberCount={c.pane ? 6 : 4567}
      onMembers={() => { window.__members = (window.__members || 0) + 1; }}
      notifyLevel={level} onNotifyLevel={next => { setLevel(next); window.__chosen = next; }}
      huddle={c.huddle ? <button className="deft-pill" aria-label="Fictional active huddle"><Mic size={13} /><span className="hidden md:inline">In Huddle</span></button> : null}
      recapLoading={c.busy} onCatchUp={() => {}} showKnowledge onToggleKnowledge={() => {}} />
  </div>;
}
createRoot(document.getElementById('root')).render(<Harness/>);`;

test('on a tablet held upright, beside the menu, the name of a channel can be read, with pins too, and no control runs off the side', async () => {
  const css = await appStyles(['src/components/space-chat-header.tsx']);
  const js = await bundle(HEADER_HARNESS);
  const browser = await launch();
  try {
    const long = 'fictional-observatory-planning-and-instrumentation-for-a-very-long-season';
    for (const [pins, name] of [[0, 'beacon-2-launch'], [1, 'beacon-2-launch'], [0, long], [123, long]] as const) {
      const page = await browser.newPage({ viewport: { width: 768, height: 1024 }, hasTouch: true, isMobile: true });
      await page.setContent(appHtml({ theme: 'light', css }));
      await page.evaluate((own: object) => { (window as any).__config = { pane: '528px', level: 'all', huddle: true, ...own }; }, { pins, name });
      await page.addScriptTag({ content: js });
      const row = page.locator('[data-chat-header]');
      await row.waitFor();
      const at = await row.evaluate((el: HTMLElement) => {
        const head = el.getBoundingClientRect();
        const tops = [...el.querySelectorAll('button, label')].map((node) => node.getBoundingClientRect()).filter((box) => box.width > 0);
        return {
          name: el.querySelector('h2')!.getBoundingClientRect().width, height: head.height, over: el.scrollWidth - el.clientWidth,
          right: Math.max(...tops.map((box) => box.right)) - head.right,
        };
      });
      assert.ok(at.name >= 40, `${pins} pins: the name has ${at.name} px`);
      // The controls are 32 px pills under a finger (170): one row without pins, two with them.
      if (pins === 0) assert.ok(at.height <= 68, `one row, ${at.height} px high`);
      else assert.ok(at.height > 88 && at.height <= 124, `${pins} pins: two rows, ${at.height} px high`);
      // An icon pill's unseen tap area reaches 4 px past the last one, into the pane's padding; nothing seen runs off.
      assert.ok(at.over <= 4 && at.right <= 1, `${pins} pins: nothing runs off the side: ${at.over} px, ${at.right} px`);
      await page.close();
    }
  } finally { await browser.close(); }
});

test('a 560px desktop pane keeps every control inside one 48px row with long names, counts and a huddle', async (t) => {
  const css = await appStyles(['src/components/space-chat-header.tsx']);
  const js = await bundle(HEADER_HARNESS);
  const browser = await launch();
  try {
    for (const theme of ['light', 'dark'] as const) {
      for (const dm of [false, true]) await t.test(`${theme} ${dm ? 'DM' : 'channel'}`, async () => {
        const context = await browser.newContext({ viewport: { width: 1200, height: 800 } });
        try {
          const page = await context.newPage();
          const errors: string[] = [];
          page.on('pageerror', (error: Error) => errors.push(error.message));
          await page.setContent(appHtml({ theme, css }));
          await page.evaluate((dm: boolean) => { (window as any).__config = {
            dm, name: dm ? 'Fictional Nori Vale, Fictional Luma Reed and the Observatory Team' : 'fictional-observatory-planning-and-instrumentation-for-a-very-long-season',
            width: '560px', level: 'mentions', huddle: true, busy: true,
          }; }, dm);
          await page.addScriptTag({ content: js });
          const row = page.locator('[data-chat-header]');
          await row.waitFor();
          const bounds = await row.boundingBox();
          assert.equal(Math.round(bounds!.height), 48, 'one desktop row even with Reading... and an active huddle');
          const overflow = await row.evaluate((el: HTMLElement) => el.scrollWidth - el.clientWidth);
          assert.ok(overflow <= 1, `no horizontal overflow: ${overflow}px`);
          for (const name of ['Fictional active huddle', 'Catch up on this space', 'Close knowledge panel']) {
            const button = row.getByRole('button', { name, exact: true });
            assert.ok(await button.locator('svg').isVisible(), `${name} keeps its icon and accessible name`);
          }
          const controls = row.locator('button:visible, select:visible');
          assert.ok(await controls.count() >= 8, 'tabs, pins, members, the alerts control, huddle, catch-up and knowledge remain available');
          for (let i = 0; i < await controls.count(); i++) {
            const box = (await controls.nth(i).boundingBox())!;
            assert.ok(box.width > 0 && box.height > 0 && box.x >= bounds!.x - 0.5 && box.x + box.width <= bounds!.x + bounds!.width + 0.5,
              `control ${i} must be whole horizontally: ${JSON.stringify(box)}`);
            assert.ok(box.y >= bounds!.y - 0.5 && box.y + box.height <= bounds!.y + bounds!.height + 0.5, `control ${i} stays on the 48px row`);
          }
          assert.equal(await page.getByRole('button', { name: 'More space actions' }).isVisible(), false);
          assert.deepEqual(errors, []);
        } finally { await context.close(); }
      });
    }
  } finally { await browser.close(); }
});
