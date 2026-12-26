// One person types in a block while another changes its kind, indents, joins, moves or undoes it: in the browser, with
// the document editor's own extensions, the page's own changes (lib/collab-own-changes.ts) and the API's repair
// (apps/api/src/collab/replaced-blocks.ts). Fixed cases, and random work by two and three people, offline phases
// included, also with writes of the repair that fail (test/mounted/shared-editing-kinds.ts); and random work in which
// nobody meets, where the repair must change nothing (test/mounted/shared-editing-quiet.ts).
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

type Compared = { seed: number; without: Record<string, number>; repaired: Record<string, number>; worse: unknown };
const TRIALS = Number(process.env.DEFT_BLOCK_KIND_TRIALS ?? 25);
const FROM = Number(process.env.DEFT_BLOCK_KIND_FROM ?? 1);
let browser: any;
let tab: any;

before(async () => {
  const result = await build({
    stdin: { contents: `import * as kinds from './test/mounted/shared-editing-kinds'; import * as quiet from './test/mounted/shared-editing-quiet'; Object.assign(window, kinds, quiet);`, resolveDir: web, loader: 'tsx' },
    bundle: true, write: false, platform: 'browser', format: 'iife', jsx: 'automatic', loader: { '.css': 'empty' },
    banner: { js: 'var process = { env: {} }; var __name = (value) => value;' },
    alias: { '@': path.join(web, 'src'), 'node:crypto': path.join(web, 'test/mounted/random-int.ts') },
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

/** Runs `count` trials 20 at a time. */
async function inParts<T>(count: number, part: (from: number, count: number) => Promise<T[]>): Promise<T[]> {
  const all: T[] = [];
  for (let from = FROM; from < FROM + count; from += 20) all.push(...await part(from, Math.min(20, FROM + count - from)));
  return all;
}

/**
 * The share of trials that may still lose text, or double it where it isn't without the repair: two people who replace one
 * block at once leave two blocks. After a restart nothing tells what a block was. Around mentions and line breaks the
 * editor writes words anew, and loses some of two people's by itself.
 */
const RARE = { restart: 0.25, everyone: 0.2, inline: 0.2 } as Record<string, number>;

for (const group of ['two', 'three', 'undo', 'everyone', 'formatted', 'restart', 'inline', 'keys']) {
  test(`${TRIALS} random trials, ${group}: text isn't lost or doubled, and everybody has the same`, async () => {
    const done = await inParts<Compared>(TRIALS, (from, count) => tab.evaluate(([first, many, which]: any) => (window as any).compare(first, many, which), [from, count, group]));
    assert.ok(done.some(({ without }) => without.lost), 'the trials notice text that is lost without the repair');
    assert.deepEqual(done.filter(({ repaired }) => repaired.apart || repaired.broken), []);
    assert.deepEqual(done.filter(({ worse }) => worse), [], 'worse than without the repair');
    const more = (repaired = 0, without = 0) => repaired > without;
    const wrong = done.filter(({ repaired, without }) => repaired.lost || more(repaired.doubled, without.doubled) || more(repaired.twice, without.twice));
    assert.ok(wrong.length <= Math.max(1, TRIALS * (RARE[group] ?? 0.08)), JSON.stringify(wrong));
  });
}

test(`${TRIALS * 4} random trials in which a write of the repair fails: nothing that the document had is gone`, async () => {
  const done = await inParts<{ bad: unknown[]; failed: number }>(TRIALS * 4, async (from, count) => [await tab.evaluate(([first, many]: any) => (window as any).failingTrials(first, many), [from, count])]);
  assert.ok(done.some(({ failed }) => failed > 0), 'some writes failed');
  assert.deepEqual(done.flatMap(({ bad }) => bad), []);
});

test(`${TRIALS * 4} random trials in which nobody meets: the document is the same with and without the repair`, async () => {
  const bad = await inParts<{ seed: number; round: number }>(TRIALS * 4, (from, count) => tab.evaluate(([first, many]: any) => (window as any).quietTrials(first, many), [from, count]));
  assert.deepEqual(bad, []);
});
