// One person types in a block while another changes its kind, indents, joins, moves or undoes it: in the browser, with
// the document editor's own extensions and the API's repair (apps/api/src/collab/replaced-blocks.ts). Fixed cases, and
// random work by two and three people, offline phases included (test/mounted/shared-editing-kinds.ts).
//
// DEFT_BLOCK_KIND_TRIALS: how many random trials for each group (25 by default); DEFT_BLOCK_KIND_FROM: the first seed.
import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const web = fileURLToPath(new URL('../..', import.meta.url));
const require = createRequire(path.join(web, 'package.json'));
const { chromium } = require('playwright');
const { build } = require('esbuild');

type Outcome = { seed: number; problems: Record<string, number>; log?: string };
const TRIALS = Number(process.env.DEFT_BLOCK_KIND_TRIALS ?? 25);
const FROM = Number(process.env.DEFT_BLOCK_KIND_FROM ?? 1);
let browser: any;
let tab: any;

before(async () => {
  const result = await build({
    stdin: { contents: `import * as kinds from './test/mounted/shared-editing-kinds'; Object.assign(window, kinds);`, resolveDir: web, loader: 'tsx' },
    bundle: true, write: false, platform: 'browser', format: 'iife', jsx: 'automatic', loader: { '.css': 'empty' },
    banner: { js: 'var process = { env: {} }; var __name = (value) => value;' },
    alias: { '@': path.join(web, 'src') },
    define: { 'process.env.NODE_ENV': '"test"' },
  });
  browser = await chromium.launch({ headless: true, ...(process.env.DEFT_TEST_BROWSER_EXECUTABLE ? { executablePath: process.env.DEFT_TEST_BROWSER_EXECUTABLE } : {}) });
  tab = await browser.newPage();
  await tab.route('**/*', (route: any) => (route.request().url() === 'http://localhost/' ? route.fulfill({ contentType: 'text/html', body: '<!doctype html><body></body>' }) : route.abort()));
  await tab.goto('http://localhost/');
  await tab.addScriptTag({ content: result.outputFiles[0].text });
});
after(async () => { await browser?.close(); });

test('what is typed in a block stays when somebody else changes the block', async (t) => {
  const cases: Array<{ name: string; expect: string }> = await tab.evaluate(() => (window as any).cases.map(({ name, expect }: any) => ({ name, expect })));
  assert.ok(cases.length > 0);
  for (const { name, expect } of cases) {
    await t.test(name, async () => {
      const seen = await tab.evaluate((which: string) => (window as any).run(which), name);
      assert.equal(seen.saved, expect);
      for (const editor of seen.editors) assert.equal(editor, expect, 'everybody sees the saved document');
      const typed = seen.next.replace(/ ?#$/m, '').replace('#', '');
      assert.equal(typed, expect, 'typing goes on in the document');
      // Joined to another block, there is no block left that the editor could look for.
      if (/while somebody types/.test(name) && !/joined/.test(name)) assert.match(seen.next, /(list\.|more|xx)#/, 'the typist\'s cursor is behind their text');
    });
  }
});

const total = (one?: Outcome) => Object.values(one?.problems ?? {}).reduce((sum, count) => sum + count, 0);
/**
 * The share of trials that may lose or double text. A block that was joined, cut and split at once can be past
 * recognition, and after a restart only a returning page's own copy tells what a block was. The first trials have none.
 */
const RARE = { restart: 0.05 } as Record<string, number>;

for (const group of ['two', 'three', 'undo', 'everyone', 'formatted', 'restart']) {
  test(`${TRIALS} random trials, ${group}: text isn't lost or doubled, and everybody has the same`, async () => {
    const run = async (repaired: boolean) => {
      const bad: Outcome[] = [];
      for (let from = FROM; from < FROM + TRIALS; from += 20) {
        bad.push(...await tab.evaluate(([first, count, which, how]: any) => (window as any).trials(first, count, which, how), [from, Math.min(20, FROM + TRIALS - from), group, repaired]));
      }
      return bad;
    };
    const [repaired, bare] = [await run(true), await run(false)];
    assert.ok(bare.some(({ problems }) => problems.lost), 'the trials notice text that is lost without the repair');
    assert.deepEqual(repaired.filter(({ problems }) => problems.apart || problems.broken), []);
    const wrong = repaired.filter(({ problems }) => problems.lost || problems.doubled || problems.twice);
    assert.ok(wrong.length <= TRIALS * (RARE[group] ?? 0.01), JSON.stringify(wrong));
    const worse = repaired.filter((one) => total(one) > total(bare.find(({ seed }) => seed === one.seed)));
    assert.ok(worse.length <= TRIALS * 0.01, `worse than without the repair: ${JSON.stringify(worse)}`);
  });
}
