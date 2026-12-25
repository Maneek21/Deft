// Opening a document changes nothing in it: the live editor sends no change until the person makes one, whatever the
// last block is. Writing below a last block that is no paragraph still works, by a click, by the down arrow and by an
// edit elsewhere in the document.
import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const web = fileURLToPath(new URL('../..', import.meta.url));
const require = createRequire(path.join(web, 'package.json'));
const { chromium } = require('playwright');
const { build } = require('esbuild');

type Block = { type: string; attrs?: Record<string, unknown>; content?: Array<Block | { type: 'text'; text: string }> };
const text = (value: string) => ({ type: 'text' as const, text: value });
const line = (value: string): Block => ({ type: 'paragraph', content: [text(value)] });
const cell = (value: string): Block => ({ type: 'tableCell', content: [line(value)] });

/** One of each block a document can end with. */
const LAST: Record<string, Block> = {
  paragraph: line('The end'),
  heading: { type: 'heading', attrs: { level: 2 }, content: [text('The end')] },
  'bullet list': { type: 'bulletList', content: [{ type: 'listItem', content: [line('One')] }, { type: 'listItem', content: [line('Two')] }] },
  'task list': { type: 'taskList', content: [{ type: 'taskItem', attrs: { checked: true }, content: [line('Done')] }] },
  quote: { type: 'blockquote', content: [line('Said once')] },
  code: { type: 'codeBlock', content: [text('let a = 1;')] },
  rule: { type: 'horizontalRule' },
  table: { type: 'table', content: [{ type: 'tableRow', content: [cell('A'), cell('B')] }, { type: 'tableRow', content: [cell('C'), cell('D')] }] },
  // Rows of different lengths, as a script can make them.
  'uneven table': { type: 'table', content: [{ type: 'tableRow', content: [cell('A'), cell('B')] }, { type: 'tableRow', content: [cell('C')] }] },
  image: { type: 'image', attrs: { src: 'https://example.test/a.png', alt: 'A' } },
  callout: { type: 'callout', content: [line('Mind the step')] },
  toggle: { type: 'details', attrs: { open: false }, content: [{ type: 'detailsSummary', content: [text('More')] }, { type: 'detailsContent', content: [line('Put away')] }] },
  'table of contents': { type: 'tableOfContents' },
};

let browser: any;
let script = '';
before(async () => {
  const result = await build({
    stdin: { contents: "import { openAlone, startOf } from './test/mounted/shared-editing'; Object.assign(window, { openAlone, startOf });", resolveDir: web, loader: 'tsx' },
    bundle: true, write: false, platform: 'browser', format: 'iife', jsx: 'automatic', loader: { '.css': 'empty' },
    banner: { js: 'var process = { env: {} }; var __name = (value) => value;' },
    alias: { '@': path.join(web, 'src') },
    define: { 'process.env.NODE_ENV': '"test"' },
  });
  script = result.outputFiles[0].text;
  browser = await chromium.launch({ headless: true, ...(process.env.DEFT_TEST_BROWSER_EXECUTABLE ? { executablePath: process.env.DEFT_TEST_BROWSER_EXECUTABLE } : {}) });
});
after(async () => { await browser?.close(); });

/** Opens a document in the live editor; `late`: its content arrives once the editor is there, as over the connection. */
async function open(content: Block[], late = true): Promise<any> {
  const tab = await browser.newPage();
  await tab.route('**/*', (route: any) => (route.request().url() === 'http://localhost/'
    ? route.fulfill({ contentType: 'text/html', body: '<!doctype html><style>.ProseMirror{min-height:600px;outline:none}</style><body></body>' }) : route.abort()));
  await tab.goto('http://localhost/');
  await tab.addScriptTag({ content: script });
  await tab.evaluate(({ content, late }: any) => {
    const w = window as any;
    w.sent = [];
    const start = w.startOf(content);
    w.start = start;
    w.person = w.openAlone('Ana', 7, late ? [0, 0] : start, (update: number[]) => w.sent.push(update));
    if (late) w.person.receive(start);
  }, { content, late });
  await tab.evaluate(() => (window as any).person.redraw());
  await tab.waitForTimeout(100);
  return tab;
}
const sent = (tab: any): Promise<number> => tab.evaluate(() => (window as any).sent.length);
const types = (tab: any): Promise<string[]> => tab.evaluate(() => (window as any).person.json().content.map((node: any) => node.type));

const firstLine = (tab: any) => tab.locator('.ProseMirror > p').first();

for (const [name, block] of Object.entries(LAST)) {
  test(`reading a document that ends with: ${name}`, async () => {
    for (const late of [true, false]) {
      const tab = await open([line('First'), block], late);
      assert.equal(await sent(tab), 0, 'opening it sends nothing');
      await firstLine(tab).click();
      await tab.keyboard.press('End');
      await tab.keyboard.press('ArrowLeft');
      await tab.waitForTimeout(50);
      assert.equal(await sent(tab), 0, 'a cursor in it sends nothing');
      assert.deepEqual(await types(tab), ['paragraph', block.type]);
      // The person writes: the change is sent, and there is a line to write on after the last block.
      await tab.keyboard.type('!');
      assert.ok(await sent(tab) > 0);
      assert.deepEqual(await types(tab), ['paragraph', block.type, ...(name === 'paragraph' ? [] : ['paragraph'])]);
      await tab.close();
    }
  });
}

test('another person\'s change does not make the reader an editor', async () => {
  const tab = await open([line('First'), LAST.heading!]);
  const count = await tab.evaluate(async () => {
    const w = window as any;
    // Ben has the same document open and changes it; Ana only reads.
    const forAna: number[][] = [];
    const ben = w.openAlone('Ben', 8, w.start, (update: number[]) => forAna.push(update));
    ben.typeAtEnd('More');
    for (const update of forAna) w.person.receive(update);
    w.person.redraw();
    return { sent: w.sent.length, got: forAna.length, same: w.person.saved() === ben.saved() };
  });
  assert.ok(count.got > 0);
  assert.deepEqual([count.sent, count.same], [0, true]);
  await tab.close();
});

const LAST_TEXT: Record<string, string> = { heading: 'The end', 'task list': 'Done', code: 'let a = 1;', table: 'D', callout: 'Mind the step', toggle: 'More' };

for (const name of ['heading', 'task list', 'code', 'table', 'image', 'callout', 'toggle']) {
  test(`writing below the last block: ${name}`, async () => {
    const block = LAST[name]!;
    const byClick = await open([line('First'), block]);
    const box = await byClick.locator('.ProseMirror').boundingBox();
    await byClick.mouse.click(box.x + 40, box.y + box.height - 8);
    await byClick.keyboard.type('Below');
    assert.deepEqual(await types(byClick), ['paragraph', block.type, 'paragraph']);
    assert.match(await byClick.evaluate(() => (window as any).person.saved()), /\nBelow$/);
    await byClick.close();

    const byKey = await open([line('First'), block]);
    // An image takes no cursor: from the line before it, the first arrow selects it.
    await (name === 'image' ? firstLine(byKey) : byKey.locator('.ProseMirror').getByText(LAST_TEXT[name]!, { exact: true })).click();
    await byKey.keyboard.press('End');
    // The editor hears of a cursor the browser moved a moment later.
    for (let i = 0; i < (name === 'image' ? 2 : 1); i += 1) {
      await byKey.waitForTimeout(100);
      await byKey.keyboard.press('ArrowDown');
    }
    await byKey.keyboard.type('Below');
    assert.deepEqual(await types(byKey), ['paragraph', block.type, 'paragraph']);
    assert.match(await byKey.evaluate(() => (window as any).person.saved()), /\nBelow$/);
    await byKey.close();
  });
}

/** Puts the cursor at the end of `words` and presses the down arrow. */
async function downFrom(tab: any, words: string): Promise<void> {
  await tab.locator('.ProseMirror').getByText(words, { exact: true }).click();
  await tab.keyboard.press('End');
  // The editor hears of a cursor the browser moved a moment later.
  await tab.waitForTimeout(100);
  await tab.keyboard.press('ArrowDown');
  await tab.waitForTimeout(50);
}

test('the down arrow writes below a table from every cell that reaches its last row, and from no other', async () => {
  const tall: Block = { type: 'tableCell', attrs: { rowspan: 2 }, content: [line('Tall')] };
  const twoLines: Block = { type: 'tableCell', content: [line('Upper'), line('Lower')] };
  const table: Block = { type: 'table', content: [{ type: 'tableRow', content: [cell('A'), cell('B'), tall] }, { type: 'tableRow', content: [cell('C'), twoLines] }] };
  for (const [words, below] of [['C', true], ['Lower', true], ['Tall', true], ['A', false], ['B', false], ['Upper', false]] as const) {
    const tab = await open([line('First'), table]);
    await downFrom(tab, words);
    assert.deepEqual(await types(tab), ['paragraph', 'table', ...(below ? ['paragraph'] : [])], words);
    if (below) {
      await tab.keyboard.type('Below');
      assert.match(await tab.evaluate(() => (window as any).person.saved()), /\nBelow$/, words);
    } else assert.equal(await sent(tab), 0, words);
    await tab.close();
  }
});

test('the down arrow in the title of an open toggle goes into it', async () => {
  const tab = await open([line('First'), { ...LAST.toggle!, attrs: { open: true } }]);
  await downFrom(tab, 'More');
  assert.deepEqual([await types(tab), await sent(tab)], [['paragraph', 'details'], 0]);
  await downFrom(tab, 'Put away');
  await tab.keyboard.type('Below');
  assert.deepEqual(await types(tab), ['paragraph', 'details', 'paragraph']);
  await tab.close();
});

for (const name of ['task list', 'table', 'toggle']) {
  test(`someone who may only read a document cannot write below its last block: ${name}`, async () => {
    const tab = await open([line('First'), LAST[name]!]);
    await tab.evaluate(() => (window as any).person.onlyRead());
    const box = await tab.locator('.ProseMirror').boundingBox();
    await tab.mouse.click(box.x + 40, box.y + box.height - 8);
    await downFrom(tab, LAST_TEXT[name]!);
    await tab.keyboard.type('Below');
    assert.deepEqual([await types(tab), await sent(tab)], [['paragraph', LAST[name]!.type], 0]);
    await tab.close();
  });

  test(`undo right after opening a document changes nothing: ${name}`, async () => {
    for (const late of [true, false]) {
      const tab = await open([line('First'), LAST[name]!], late);
      const saved = await tab.evaluate(() => (window as any).person.saved());
      await firstLine(tab).click();
      await tab.keyboard.press('Control+z');
      await tab.waitForTimeout(50);
      assert.equal(await sent(tab), 0);
      // After a line below is taken back, the document is as it was opened.
      await downFrom(tab, LAST_TEXT[name]!);
      await tab.keyboard.type('Below');
      assert.deepEqual(await types(tab), ['paragraph', LAST[name]!.type, 'paragraph']);
      await tab.keyboard.press('Control+z');
      await tab.waitForTimeout(50);
      assert.equal(await tab.evaluate(() => (window as any).person.saved()), saved);
      await tab.close();
    }
  });
}
