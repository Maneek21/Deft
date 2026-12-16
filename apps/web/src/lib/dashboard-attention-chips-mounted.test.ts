import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

// Lane SECFIX: the dashboard's attention chips, mounted in Chromium with
// React's development build, the one that reports two children with the same
// key. The chips were keyed on kind, link and title, so two approvals waiting
// on one agent for the same action (same words, same link) shared a key, and
// so did two failed actions of one agent with no link.
// - The first test proves the harness sees that report at all.
// - The others mount the real component with such pairs: two chips, and
//   nothing reported.
const web = fileURLToPath(new URL('../..', import.meta.url));
const require = createRequire(path.join(web, 'package.json'));
const { chromium } = require('playwright');
const { build } = require('esbuild');
const ORIGIN = 'http://127.0.0.1';
const NEXT_LINK = "import { createElement } from 'react'; export default function Link({ href, children, prefetch, ...rest }) { return createElement('a', { href, ...rest }, children); }";

let bundle: string | undefined;

async function open(t: TestContext) {
  if (bundle === undefined) {
    const result = await build({
      stdin: {
        contents: `import { createElement } from 'react';
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import { AttentionChips } from ${JSON.stringify(path.join(web, 'src/app/(app)/dashboard/attention-chips.tsx'))};
const show = (element) => flushSync(() => createRoot(document.getElementById('root')).render(element));
window.__mountChips = (items) => show(createElement(AttentionChips, { items }));
// Two children with one key, as the chips had: what React says about it is what the tests look for.
window.__mountTwins = () => show(createElement('div', null, [createElement('span', { key: 'same' }, 'one'), createElement('span', { key: 'same' }, 'two')]));`,
        resolveDir: web,
        loader: 'tsx',
      },
      bundle: true,
      write: false,
      platform: 'browser',
      format: 'iife',
      banner: { js: 'var process = { env: {} };' },
      jsx: 'automatic',
      alias: { '@': path.join(web, 'src') },
      define: { 'process.env.NODE_ENV': '"test"' },
      plugins: [{
        name: 'next-link',
        setup(b: any) {
          b.onResolve({ filter: /^next\/link$/ }, (args: any) => ({ path: args.path, namespace: 'next-stub' }));
          b.onLoad({ filter: /.*/, namespace: 'next-stub' }, () => ({ contents: NEXT_LINK, loader: 'js', resolveDir: web }));
        },
      }],
    });
    bundle = result.outputFiles[0].text as string;
  }
  const browser = await chromium.launch({ headless: true, ...(process.env.DEFT_TEST_BROWSER_EXECUTABLE ? { executablePath: process.env.DEFT_TEST_BROWSER_EXECUTABLE } : {}) });
  t.after(() => browser.close());
  const tab = await browser.newPage();
  tab.setDefaultTimeout(6000);
  /** Everything React or the page reports: console errors and warnings, and uncaught errors. */
  const reported: string[] = [];
  tab.on('console', (message: any) => { if (message.type() === 'error' || message.type() === 'warning') reported.push(message.text()); });
  tab.on('pageerror', (error: Error) => reported.push(error.message));
  await tab.route('**/*', (route: any) => {
    const url = new URL(route.request().url());
    if (url.origin === ORIGIN && url.pathname === '/chips') return route.fulfill({ contentType: 'text/html', body: '<!doctype html><div id="root"></div>' });
    return route.abort();
  });
  await tab.goto(`${ORIGIN}/chips`);
  await tab.addScriptTag({ content: bundle });
  return { tab, reported };
}

const SAME_KEY = /two children with the same key/;
const chips = (tab: any) => tab.locator('[aria-label="Workspace attention"] > *');
/** The words of each row. A row also carries its avatar and its "Review" button (170). */
const titles = (tab: any) => tab.locator('[aria-label="Workspace attention"] [data-row-title]').allInnerTexts();

test('the harness sees React report two children with the same key', async (t) => {
  const { tab, reported } = await open(t);
  await tab.evaluate(() => (window as any).__mountTwins());
  await tab.getByText('two', { exact: true }).waitFor();
  assert.ok(reported.some((line) => SAME_KEY.test(line)), `React's report was seen (got ${JSON.stringify(reported)})`);
});

test('two approvals waiting on one agent for the same action are two chips, and React reports no shared key', async (t) => {
  const { tab, reported } = await open(t);
  const approval = (actionId: string) => ({
    kind: 'agent_approval', severity: 'critical', title: 'Scout needs approval: note_to_wiki',
    href: '/inbox?tab=approvals', action_id: actionId, at: '2026-12-07T10:00:00.000Z',
  });
  await tab.evaluate((items: unknown) => (window as any).__mountChips(items), [approval('act-1'), approval('act-2')]);
  await chips(tab).first().waitFor();
  assert.equal(await chips(tab).count(), 2);
  // The action name reads as words (formatAttentionTitle, release 164), on both chips.
  assert.deepEqual(await titles(tab), ['Scout needs approval: Save note to wiki', 'Scout needs approval: Save note to wiki']);
  assert.equal(await tab.locator('[aria-label="Workspace attention"] > a[href="/inbox?tab=approvals"]').count(), 2, 'both are links to the Inbox');
  assert.deepEqual(reported, []);
});

test('two failed actions of one agent with no link are two chips, and React reports no shared key', async (t) => {
  const { tab, reported } = await open(t);
  const failure = (actionId: string) => ({
    kind: 'agent_error', severity: 'critical', title: 'Scout action failed: note_to_wiki', action_id: actionId, at: '2026-12-07T10:00:00.000Z',
  });
  await tab.evaluate((items: unknown) => (window as any).__mountChips(items), [failure('act-1'), failure('act-2')]);
  await chips(tab).first().waitFor();
  assert.equal(await chips(tab).count(), 2);
  assert.deepEqual(await titles(tab), ['Scout action failed: Save note to wiki', 'Scout action failed: Save note to wiki']);
  assert.equal(await tab.locator('[aria-label="Workspace attention"] > a').count(), 0, 'neither is a link');
  assert.deepEqual(reported, []);
});

test('items that name no row and read the same are still two chips, and React reports no shared key', async (t) => {
  const { tab, reported } = await open(t);
  const notice = { kind: 'notice', severity: 'info', title: 'Same words', at: null };
  await tab.evaluate((items: unknown) => (window as any).__mountChips(items), [notice, { ...notice }, { ...notice, href: '/tasks' }]);
  await chips(tab).first().waitFor();
  assert.equal(await chips(tab).count(), 3);
  assert.deepEqual(reported, []);
});
