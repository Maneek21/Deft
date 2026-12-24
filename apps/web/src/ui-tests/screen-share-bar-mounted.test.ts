/** CI only (a browser). The bar of a shared screen with a long name that has no space: the name is cut, the button stays. */
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { chromium } from 'playwright';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { HuddleOverlayView } from '../components/huddle-overlay';
import { appHtml, appStyles } from '../../test/mounted/app-styles';

// Wider than the open panel in any font.
const NAME = 'Wolfeschlegelsteinhausenbergerdorff'.repeat(5);
const noop = () => {};

let browser: any;
let css = '';
before(async () => {
  css = await appStyles(['src/components/huddle-overlay.tsx']);
  browser = await chromium.launch({ headless: true, ...(process.env.DEFT_TEST_BROWSER_EXECUTABLE ? { executablePath: process.env.DEFT_TEST_BROWSER_EXECUTABLE } : {}) });
});
after(() => browser?.close());

for (const theme of ['light', 'dark'] as const) {
  for (const width of [1440, 390]) {
    for (const mine of [false, true]) {
      for (const expanded of [false, true]) {
        test(`${width} px, ${theme}, ${expanded ? 'open' : 'small'}: ${mine ? 'Stop' : 'who shares'} stays on the screen`, async () => {
          const page = await browser.newPage({ viewport: { width, height: 844 } });
          try {
            const markup = renderToStaticMarkup(createElement(HuddleOverlayView, {
              huddleId: 'h1', spaceId: 's1', place: '#launch', orgMembers: [], muted: false, duration: 65, expanded, speakingMap: new Map(), connection: 'connected',
              participants: [{ user_id: 'me', user_name: NAME, muted: false }, { user_id: 'mei', user_name: ` ${NAME}`, muted: false }], selfUserId: 'me', cameraOn: false, localVideo: null, remoteVideos: new Map(),
              onToggleMute: noop, onToggleExpanded: noop, onLeave: noop, onToggleCamera: noop, screen: { sharer: mine ? 'me' : 'mei', mine, supported: true, onToggle: noop },
            }));
            await page.setContent(appHtml({ theme, css }).replace(/<div id="root"[^>]*>/, (root) => root + markup));
            if (mine || !expanded) {
              const button = page.getByRole('button', { name: mine ? 'Stop sharing your screen' : /^Watch / }).filter({ visible: true }).last();
              const box = await button.boundingBox();
              assert.ok(box && box.x >= 0 && box.x + box.width <= width - 8, JSON.stringify(box));
              await button.click({ trial: true });
            }
            if (!mine) {
              const said = page.getByText('is sharing their screen').filter({ visible: true }).last();
              const box = await said.boundingBox();
              assert.ok(box && box.x + box.width <= width - 8 && box.height < 30, `the sentence is whole and on one line: ${JSON.stringify(box)}`);
              assert.ok(await said.evaluate((element: Element) => { const name = element.previousElementSibling!; return name.getBoundingClientRect().width > 40 && name.scrollWidth > name.clientWidth; }), 'the name is cut, not gone');
            }
            assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, 'nothing makes the page wider');
            if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/${width}-${theme}-${mine}-${expanded}.png` });
          } finally {
            await page.close();
          }
        });
      }
    }
  }
}
