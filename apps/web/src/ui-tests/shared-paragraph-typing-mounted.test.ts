// Two people in one paragraph of a document (patches/@tiptap__y-tiptap@3.3.1.patch), in a browser. The editor used to
// treat any change to a paragraph's text as "the paragraph was moved" and put the cursor back at its old character
// count, so each person's letters landed inside the other's words and were saved that way. A cursor stays with the
// text it is in; only a block that was really moved or replaced is looked up again.
import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const web = fileURLToPath(new URL('../..', import.meta.url));
const require = createRequire(path.join(web, 'package.json'));
const { chromium } = require('playwright');
const { build } = require('esbuild');

/** The library's two files: the app's bundle finds the first by itself, `require` loads the second. The patch changes both. */
const library = path.dirname(require.resolve('@tiptap/y-tiptap'));
const files = ['index.js', 'index.cjs'];
const pages = new Map<string, string>();
let browser: any;

async function bundle(file: string): Promise<string> {
  const result = await build({
    stdin: {
      contents: `
        import { cases, run } from './test/mounted/shared-editing-cases';
        import { openAlone, openShared, paragraph, replaceBlock, startOf } from './test/mounted/shared-editing';
        import { trials } from './test/mounted/shared-editing-trials';
        Object.assign(window, { cases, run, trials, openAlone, openShared, paragraph, replaceBlock, startOf });`,
      resolveDir: web, loader: 'tsx',
    },
    bundle: true, write: false, platform: 'browser', format: 'iife', jsx: 'automatic', loader: { '.css': 'empty' },
    banner: { js: 'var process = { env: {} }; var __name = (value) => value;' },
    alias: { '@': path.join(web, 'src'), ...(file === 'index.cjs' ? { '@tiptap/y-tiptap': path.join(library, file) } : {}) },
    define: { 'process.env.NODE_ENV': '"test"' },
    plugins: [{
      // The file for `require` has to share the editor's one copy of Yjs and ProseMirror with everything else here.
      name: 'one-copy',
      setup(it: any) {
        it.onResolve({ filter: /^[^./]/ }, (args: any) => (args.kind === 'require-call' && args.importer.endsWith('index.cjs') && path.dirname(args.importer) === library
          ? it.resolve(args.path, { kind: 'import-statement', resolveDir: args.resolveDir }) : undefined));
      },
    }],
  });
  return result.outputFiles[0].text;
}

async function openTab(file: string): Promise<any> {
  const tab = await browser.newPage();
  await tab.route('**/*', (route: any) => (route.request().url() === 'http://localhost/' ? route.fulfill({ contentType: 'text/html', body: '<!doctype html><body></body>' }) : route.abort()));
  await tab.goto('http://localhost/');
  await tab.addScriptTag({ content: pages.get(file)! });
  return tab;
}

before(async () => {
  for (const file of files) pages.set(file, await bundle(file));
  browser = await chromium.launch({ headless: true, ...(process.env.DEFT_TEST_BROWSER_EXECUTABLE ? { executablePath: process.env.DEFT_TEST_BROWSER_EXECUTABLE } : {}) });
});
after(async () => { await browser?.close(); });

for (const file of files) {
  test(`two people in one paragraph (${file})`, async (t) => {
    const tab = await openTab(file);
    const cases: Array<{ name: string; expect: string }> = await tab.evaluate(() => (window as any).cases.map(({ name, expect }: any) => ({ name, expect })));
    assert.ok(cases.length > 0);
    for (const { name, expect } of cases) {
      await t.test(name, async () => {
        const seen = await tab.evaluate((which: string) => (window as any).run(which), name);
        assert.equal(seen.text, expect);
        assert.ok(seen.anaSeesBen, 'Ana sees Ben\'s cursor where it is');
        assert.ok(seen.benSeesAna, 'Ben sees Ana\'s cursor where it is');
        assert.equal(seen.typed, seen.typedExpect, 'what Ben types next is saved where his cursor is');
      });
    }
    await t.test('150 random trials', async () => {
      assert.deepEqual(await tab.evaluate(() => (window as any).trials(150)), []);
    });
    await t.test('whole characters stay intact without Intl.Segmenter', async () => {
      const results = await tab.evaluate(async () => {
        const { run, cases } = window as any;
        const descriptor = Object.getOwnPropertyDescriptor(Intl, 'Segmenter')!;
        const results: { name: string; text: string; expect: string; typed: string; typedExpect: string }[] = [];
        try {
          Reflect.deleteProperty(Intl, 'Segmenter');
          for (const { name, expect } of cases) {
            if (!/🇮🇳|👋🏽|👨‍👩‍👧‍👦/.test(name)) continue;
            const { text, typed, typedExpect } = await run(name);
            results.push({ name, text, expect, typed, typedExpect });
          }
          return results;
        } finally {
          Object.defineProperty(Intl, 'Segmenter', descriptor);
        }
      });
      assert.ok(results.length > 0);
      for (const { name, text, expect, typed, typedExpect } of results) {
        assert.equal(text, expect, name);
        assert.equal(typed, typedExpect, name);
      }
    });
    await t.test('comparison tables stay bounded on large edits, independent of clock speed', async () => {
      // Count the cells allocated for word comparisons. A wall-clock cutoff would also measure CI load.
      const largest = await tab.evaluate(() => {
        const { openShared, paragraph, replaceBlock } = window as any;
        const words = (prefix: string, suffix: string, count = 499) =>
          Array.from({ length: count }, (_, i) => `${prefix}${i}${suffix}`).join(' ');
        const long = 'a'.repeat(95);
        const tables: number[] = [];
        const observe = (change: () => void) => {
          const { Uint16Array, Uint32Array } = window;
          const track = <T extends typeof Uint16Array | typeof Uint32Array>(ctor: T) => new Proxy(ctor, {
            construct(target, args) {
              if (typeof args[0] === 'number') tables.push(args[0]);
              return Reflect.construct(target, args);
            },
          });
          try {
            window.Uint16Array = track(Uint16Array);
            window.Uint32Array = track(Uint32Array);
            change();
          } finally {
            Object.assign(window, { Uint16Array, Uint32Array });
          }
        };
        for (const [before, after] of [
          [words(long, 'x'), words(long, 'y')],
          [words('alpha', ''), words('amaze', '')],
        ]) {
          const doc = openShared([paragraph('p1', before)]);
          try {
            doc.people[1].at('p1', 1000);
            observe(() => replaceBlock(doc.server, paragraph('p1', after)));
            if (doc.people[1].editor.state.doc.textContent !== after) throw new Error('Rewrite was not shown');
          } finally { doc.close(); }
        }
        const mention = { type: 'nativeMention', attrs: { kind: 'person', id: 'u-cy' } };
        const text = words('hello', '', 490);
        const doc = openShared([paragraph('p1', mention, text)]);
        try {
          const [ana, ben] = doc.people;
          ben.at('p1', 1000);
          ana.away().at('p1', 1, 2).type('X').at('p1', text.length, text.length + 1).type('Y');
          observe(() => ana.back());
          if (ben.ends().head !== 1001) throw new Error('Cursor moved in unchanged text');
        } finally { doc.close(); }
        return Math.max(0, ...tables);
      });
      assert.ok(largest <= 16384, `comparison table has ${largest} cells`);
    });
    await tab.close();
  });
}

const CALL = 'The call is on Thursday.';

/** Ana and Ben, each with their own page, cursor and keyboard, in one paragraph. */
async function twoPages(anaAt: number, benAt: number, lines = [CALL]) {
  const tabs = [await openTab('index.js'), await openTab('index.js')];
  const start = await tabs[0].evaluate((text: string[]) => (window as any).startOf(text.map((line, i) => (window as any).paragraph(`p${i + 1}`, line))), lines);
  for (const [index, tab] of tabs.entries()) {
    const other = tabs[1 - index];
    await tab.exposeFunction('send', (update: number[]) => other.evaluate((sent: number[]) => (window as any).me.receive(sent), update));
  }
  for (const [index, tab] of tabs.entries()) {
    await tab.evaluate(([id, state]: any) => { (window as any).me = (window as any).openAlone(id === 1 ? 'Ana' : 'Ben', id, state, (window as any).send); }, [index + 1, start]);
  }
  for (const [index, tab] of tabs.entries()) {
    await tab.evaluate((offset: number) => (window as any).me.focusAt(offset), [anaAt, benAt][index]);
    // Focus moves on the next frame.
    await tab.waitForFunction(() => document.activeElement?.classList.contains('ProseMirror'));
  }
  const [ana, ben] = tabs;
  return {
    ana: ana.keyboard,
    ben: ben.keyboard,
    tabs,
    /** Waits until both pages have everything, then checks what is shown and saved on each, and both cursors. */
    async ends(text: string, anaCursor: number, benCursor: number) {
      const read = () => Promise.all(tabs.map((tab) => tab.evaluate(() => { const { me } = window as any; return { shown: me.shown(), saved: me.saved(), cursor: me.cursor() }; })));
      let seen = await read();
      for (let i = 0; i < 50 && (seen[0].saved !== seen[1].saved || seen[0].saved.length !== text.length); i += 1) {
        await new Promise((resolve) => { setTimeout(resolve, 100); });
        seen = await read();
      }
      assert.deepEqual(seen, [{ shown: text, saved: text, cursor: anaCursor }, { shown: text, saved: text, cursor: benCursor }]);
      for (const tab of tabs) await tab.close();
    },
  };
}

test('real keyboards on two pages: both typing at once', async () => {
  const { ana, ben, ends } = await twoPages(0, CALL.length);
  await Promise.all([ana.type('Please note: ', { delay: 15 }), ben.type(' Bring the price list.', { delay: 10 })]);
  await ends('Please note: The call is on Thursday. Bring the price list.', 13, 59);
});

test('real keyboards on two pages: taking turns, with Backspace', async () => {
  const { ana, ben, ends } = await twoPages(0, CALL.length);
  await ana.type('Note: ');
  for (let i = 0; i < 9; i += 1) await ben.press('Backspace');
  await ben.type('Friday.');
  await ana.type('all, ');
  await ben.type(' Yes.');
  await ends('Note: all, The call is on Friday. Yes.', 11, 38);
});

test('real keyboards: both replace a selected year one key at a time', async () => {
  const text = 'Ten: due in 2025.';
  const { ana, ben, tabs } = await twoPages(text.length - 1, text.length - 1, [text]);
  try {
    for (const keyboard of [ana, ben]) {
      for (let i = 0; i < 4; i++) await keyboard.press('Shift+ArrowLeft');
    }
    await ana.type('2026');
    await tabs[1].waitForFunction(() => (window as any).me.saved() === 'Ten: due in 2026.');
    await ben.type('2027');
    for (const tab of tabs) {
      await tab.waitForFunction(() => (window as any).me.saved().includes('2027'));
      assert.deepEqual(await tab.evaluate(() => [(window as any).me.shown(), (window as any).me.saved()]),
        ['Ten: due in 20262027.', 'Ten: due in 20262027.']);
    }
  } finally {
    for (const tab of tabs) await tab.close();
  }
});

// A command such as toggleHeading skips the input rule that runs when a person types the shortcut.
for (const [keys, type] of [
  ['# ', 'heading'], ['## ', 'heading'], ['``` ', 'codeBlock'],
  ['- ', 'bulletList'], ['1. ', 'orderedList'], ['> ', 'blockquote'], ['[ ] ', 'taskList'],
] as const) {
  test(`real keyboards: typing "${keys}" keeps the other cursor in the ${type}`, async () => {
    const first = 'Six: Bring lunch.';
    const second = 'Seven: middle here.';
    const { ana, ben, tabs } = await twoPages(0, first.length, [first, second]);
    try {
      await ana.type(keys);
      await tabs[1].waitForFunction((kind: string) => (window as any).me.json().content[0].type === kind, type, { timeout: 5000 });
      await ben.type(' And cake.');
      for (const tab of tabs) {
        await tab.waitForFunction(() => (window as any).me.saved().includes(' And cake.'));
        const { content } = await tab.evaluate(() => (window as any).me.json());
        assert.equal(content[0].type, type);
        if (type === 'heading') assert.equal(content[0].attrs.level, keys.length - 1);
        let block = content[0];
        while (block.type !== 'paragraph' && block.type !== 'heading' && block.type !== 'codeBlock') block = block.content[0];
        assert.equal(block.content[0].text, first + ' And cake.');
        assert.equal(block.attrs.id, 'p1');
        assert.equal(content[1].content[0].text, second);
        assert.equal(content[1].attrs.id, 'p2');
      }
    } finally {
      for (const tab of tabs) await tab.close();
    }
  });
}
