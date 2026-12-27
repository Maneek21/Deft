import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import test, { after, before } from 'node:test';
import { fileURLToPath } from 'node:url';
import { appHtml, appStyles } from '../../test/mounted/app-styles';

// The editor of a task description in Chromium, with its "/" menu, its toggles, a paste from Word and the AI actions.
const web = fileURLToPath(new URL('../..', import.meta.url));
const require = createRequire(path.join(web, 'package.json'));
const { chromium } = require('playwright');
const { build } = require('esbuild');
const ORIGIN = 'http://editor.test';

let browser: any;
let bundle = '';
let css = '';
before(async () => {
  css = await appStyles(['src/components/editor', 'src/lib/editor']);
  const result = await build({
    stdin: { loader: 'tsx', resolveDir: web, contents: `
      import { createRoot } from 'react-dom/client';
      import { EditorContent, useEditor } from '@tiptap/react';
      import { registerAICommands } from '@/lib/editor/ai-commands';
      import { registerBuiltInCommands } from '@/lib/editor/built-in-commands';
      import { taskDescriptionExtensions } from '@/lib/editor/task-description';
      import { AILoadingListener } from '@/components/editor/ai-loading-listener';
      import { listsFromWord } from '@/lib/editor/word-paste';
      window.listsFromWord = listsFromWord;
      registerBuiltInCommands(); registerAICommands();
      localStorage.setItem('deft-access-token', 'editor-test');
      function Page() {
        const editor = useEditor({ immediatelyRender: false, extensions: taskDescriptionExtensions(), content: window.start,
          editorProps: { attributes: { class: 'deft-editor' } } });
        window.editor = editor;
        return <><EditorContent editor={editor} /><AILoadingListener /></>;
      }
      createRoot(document.getElementById('root')).render(<Page />);` },
    bundle: true, write: false, platform: 'browser', format: 'iife', jsx: 'automatic', logLevel: 'silent',
    banner: { js: 'var process = { env: {} };' }, loader: { '.css': 'empty' },
    define: { 'process.env.NODE_ENV': '"test"', 'process.env.NEXT_PUBLIC_API_URL': JSON.stringify(ORIGIN) },
    alias: { '@': path.join(web, 'src') },
  });
  bundle = result.outputFiles[0].text;
  browser = await chromium.launch(process.env.DEFT_TEST_BROWSER_EXECUTABLE ? { executablePath: process.env.DEFT_TEST_BROWSER_EXECUTABLE } : {});
});
after(() => browser?.close());

async function open(content: string, transform: (body: any) => unknown = () => ({}), options: object = {}) {
  const page = await browser.newPage({ viewport: { width: 900, height: 700 }, ...options });
  page.setDefaultTimeout(6000);
  const sent: any[] = [];
  await page.route('**/*', async (route: any) => {
    const { pathname } = new URL(route.request().url());
    if (pathname === '/') return route.fulfill({ contentType: 'text/html', body: appHtml({ theme: 'light', css }) });
    if (pathname !== '/api/ai/transform') return route.fulfill({ status: 404, json: {} });
    sent.push(route.request().postDataJSON());
    return route.fulfill({ json: await transform(sent.at(-1)) });
  });
  await page.goto(`${ORIGIN}/`);
  await page.addScriptTag({ content: 'window.__name = (value) => value;' });
  await page.evaluate((start: string) => { (window as any).start = start; }, content);
  await page.addScriptTag({ content: bundle });
  await page.locator('.ProseMirror').waitFor();
  const blocks = (): Promise<string[]> => page.evaluate(() => (window as any).editor.getJSON().content.map((block: any) => `${block.type}:${(block.content ?? []).map((part: any) => part.text ?? '⏎').join('')}`));
  const menu = page.locator('.deft-menu-surface button');
  return { page, sent, blocks, menu, keys: page.keyboard };
}
const cursorAt = (page: any, text: string) => page.locator('.ProseMirror p', { hasText: text }).click().then(() => page.keyboard.press('End'));


/** What each entry leaves in the editor, or sends. */
const DOES: Record<string, string> = {
  'Heading 1': 'heading1', 'Heading 2': 'heading2', 'Heading 3': 'heading3', 'Bullet list': 'bulletList', 'Numbered list': 'orderedList', Quote: 'blockquote',
  Divider: 'horizontalRule', 'Code block': 'codeBlock', Callout: 'callout', Toggle: 'details', Summarize: 'summarize', 'Translate to English': 'translate',
  'Make it formal': 'tone-formal', 'Make it casual': 'tone-casual', Expand: 'expand',
};

test('the / menu puts in what it shows, by pointer and by key, and leaves nothing out', async () => {
  const { page, sent, menu, keys } = await open('<p></p>', () => ({ output: 'Answer' }));
  await page.locator('.ProseMirror').click();
  const show = async (query: string): Promise<string[]> => {
    // A list that opens under the pointer marks what is there.
    await page.mouse.move(0, 0);
    await page.evaluate(() => (window as any).editor.chain().setContent('<p>Some words</p><p></p>').focus('end').run());
    await keys.type(`/${query}`);
    await menu.first().waitFor();
    return menu.evaluateAll((buttons: HTMLElement[]) => buttons.map((button) => button.querySelector('div > div')!.textContent!));
  };
  const did = async (label: string) => {
    if (sent.length) return sent.splice(0)[0].action;
    return page.evaluate((expected: string) => {
      const found: string[] = [];
      (window as any).editor.state.doc.descendants((node: any) => { found.push(node.type.name + (node.type.name === 'heading' ? node.attrs.level : '')); });
      return found.includes(expected) ? expected : found.join();
    }, DOES[label]);
  };
  const all = await show('');
  assert.deepEqual([...all].sort(), Object.keys(DOES).sort(), 'the full menu has every command');
  for (const query of ['', 't', 'i', 'to']) {
    const shown = await show(query);
    for (let index = 0; index < shown.length; index += 1) for (const by of ['pointer', 'keys']) {
      await keys.press('Escape');
      assert.deepEqual(await show(query), shown);
      if (by === 'pointer') await menu.nth(index).click();
      else {
        for (let step = 0; step < index; step += 1) await keys.press('ArrowDown');
        assert.equal(await page.locator('.deft-menu-surface .deft-option-chosen').innerText().then((text: string) => text.split('\n')[0]), shown[index]);
        await keys.press('Enter');
      }
      await menu.first().waitFor({ state: 'detached' });
      await page.waitForTimeout(30);
      assert.equal(await did(shown[index]!), DOES[shown[index]!], `"/${query}", ${shown[index]}, by ${by}`);
    }
  }
  await page.close();
});

test('AI text goes in where the / was typed, and takes nothing away', async () => {
  let answer: () => void = () => {};
  const { page, sent, blocks, keys } = await open('<p>One</p><p></p><p>Two</p>', async () => {
    await new Promise<void>((resolve) => { answer = resolve; });
    return { output: 'First line\nsecond line\n\nNext <b>part</b>' };
  });
  const answered = async () => {
    const until = Date.now() + 5000;
    while (!sent.length && Date.now() < until) await page.waitForTimeout(20);
    assert.equal(sent.splice(0).length, 1);
  };
  await page.locator('.ProseMirror p').nth(1).click();
  await keys.type('/summ');
  await keys.press('Enter');
  await answered();
  // Written above it meanwhile: the place moves along.
  await page.evaluate(() => (window as any).editor.commands.insertContentAt(0, '<p>Zero</p>'));
  answer();
  await page.getByText('second line').waitFor();
  assert.deepEqual(await blocks(), ['paragraph:Zero', 'paragraph:One', 'paragraph:First line⏎second line', 'paragraph:Next <b>part</b>', 'paragraph:Two']);

  // In a line with words: after that line.
  await cursorAt(page, 'Zero');
  await keys.type(' /summ');
  await keys.press('Enter');
  await answered();
  answer();
  await page.waitForFunction(() => (window as any).editor.getJSON().content.length === 7);
  assert.deepEqual((await blocks()).slice(0, 4), ['paragraph:Zero ', 'paragraph:First line⏎second line', 'paragraph:Next <b>part</b>', 'paragraph:One']);

  // Another text took its place: nothing goes in, and it says so.
  await cursorAt(page, 'One');
  await keys.type(' /summ');
  await keys.press('Enter');
  await answered();
  await page.evaluate(() => (window as any).editor.commands.setContent('<p>Another task</p>'));
  answer();
  await page.getByRole('alert').getByText(/nothing was added/).waitFor();
  assert.deepEqual(await blocks(), ['paragraph:Another task']);
  await page.close();
});

test('AI text with the line ends of Windows or an old Mac becomes the same paragraphs, and the menu says what the actions do', async () => {
  for (const end of ['\r\n', '\r']) {
    const { page, blocks, menu, keys } = await open('<p>One</p><p></p>', () => ({ output: ['First line', 'second line', '', 'Next part'].join(end) }));
    await page.locator('.ProseMirror p').last().click();
    await keys.type('/transl');
    assert.match(await menu.first().innerText(), /Add an English translation of the whole text here/);
    await keys.press('Escape');
    await keys.press('Control+a');
    await page.evaluate(() => (window as any).editor.chain().setContent('<p>One</p><p></p>').focus('end').run());
    await keys.type('/summ');
    assert.match(await menu.first().innerText(), /Add a summary of the whole text here/);
    await keys.press('Enter');
    await page.getByText('Next part').waitFor();
    assert.deepEqual(await blocks(), ['paragraph:One', 'paragraph:First line⏎second line', 'paragraph:Next part'], JSON.stringify(end));
    await page.close();
  }
});

test('a text over the AI limit is refused before it is sent, for every AI action, and stays whole', async () => {
  const { page, sent, blocks, menu, keys } = await open(`<p>${'word '.repeat(4200)}end</p><p></p>`);
  await page.locator('.ProseMirror p').last().click();
  for (const [query, label] of [['summ', 'Summarize'], ['transl', 'Translate to English'], ['formal', 'Make it formal'], ['casual', 'Make it casual'], ['expand', 'Expand']]) {
    await page.evaluate(() => (window as any).editor.commands.focus('end'));
    await keys.type(`/${query}`);
    await menu.filter({ hasText: label }).first().click();
    await page.getByRole('alert').getByText(/too long for AI: it has 21,0\d\d characters, and at most 20,000/).waitFor();
    assert.deepEqual((await blocks()).map((block) => block.length), ['paragraph:'.length + 21_003, 'paragraph:'.length], label);
    await page.getByRole('alert').waitFor({ state: 'detached' });
  }
  assert.equal(sent.length, 0);
  await page.close();
});

test('a toggle opens and closes at its arrow, by mouse, finger and key, and takes text', async () => {
  for (const options of [{}, { viewport: { width: 390, height: 800 }, hasTouch: true, isMobile: true }]) {
    const { page, keys } = await open('<details><summary>Notes</summary><div data-type="detailsContent"><p></p></div></details><p>After</p>', undefined, options);
    const arrow = page.locator('.deft-toggle > button');
    const inside = page.locator('[data-type="detailsContent"]');
    assert.equal(await inside.isVisible(), false);
    const box = (await arrow.boundingBox())!;
    const words = (await page.locator('.deft-toggle-summary').boundingBox())!;
    assert.ok(box.width >= 24 && box.height >= 24 && box.y + box.height <= words.y + words.height + 0.5, 'the button is the arrow of its line');
    if ('hasTouch' in options) assert.ok(box.width >= 44 && box.height >= 44);
    assert.equal(await page.locator('.deft-toggle-summary').evaluate((element: Element) => getComputedStyle(element, '::before').content), 'none', 'one arrow only');
    await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
    await inside.waitFor();
    assert.equal(await page.getByRole('button', { name: 'Close toggle' }).getAttribute('aria-expanded'), 'true');
    await inside.locator('p').click();
    await keys.type('Kept inside');
    assert.match(await page.evaluate(() => (window as any).editor.getHTML()), /<details class="deft-toggle" open=""><summary[^>]*>Notes<\/summary><div[^>]*><p>Kept inside<\/p>/);
    await arrow.focus();
    await keys.press('Enter');
    await inside.waitFor({ state: 'hidden' });
    // The words of the title are for the cursor.
    await page.locator('.deft-toggle-summary').click();
    await keys.press('End');
    await keys.type(' today');
    assert.equal(await page.locator('.deft-toggle-summary').innerText(), 'Notes today');
    await page.close();
  }
});

/** A list paragraph as Word puts it on the clipboard. */
const word = (level: number, sign: string, text: string, list = 'l0') => `<p class=MsoListParagraphCxSpMiddle style='margin-left:${level * 36}pt;text-indent:-18.0pt;mso-list:${list} level${level} lfo1'><![if !supportLists]><span style='font-family:Symbol;mso-list:Ignore'>${sign}<span style='font:7.0pt "Times New Roman"'>&nbsp;&nbsp;&nbsp; </span></span><![endif]>${text}<o:p></o:p></p>`;

/** Pastes it into an empty text, as Word and Excel wrap it, and gives back what stands there. */
const pasteInto = (page: any) => async (html: string): Promise<string> => page.evaluate((source: string) => {
  const { editor } = window as any;
  editor.chain().setContent('<p></p>').focus().run();
  const data = new DataTransfer();
  data.setData('text/html', source);
  data.setData('text/plain', 'plain');
  editor.view.dom.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
  return editor.getHTML().replace(/ class="[^"]*"/g, '').replace(/<p><\/p>$/, '');
}, `<html xmlns:o="urn:schemas-microsoft-com:office:office"><head><style>p.MsoListParagraph{mso-list:none} .xl65{font-weight:700}</style></head><body><!--StartFragment-->${html}<!--EndFragment--></body></html>`);

test('lists from Word stay lists, with their levels, numbers and bold', async () => {
  const { page } = await open('<p></p>');
  const paste = pasteInto(page);
  assert.equal(await paste(`<h2>Plan</h2>${word(1, '·', 'Print the <b>menus</b>')}${word(2, 'o', 'Drinks')}${word(2, 'o', 'Food')}${word(1, '·', 'Hang the lamps')}<p class=MsoNormal>Then:</p>${word(1, '3.', 'Open', 'l1')}${word(2, 'a)', 'Doors', 'l1')}${word(1, '4.', 'Close', 'l1')}`),
    '<h2>Plan</h2><ul><li><p>Print the <strong>menus</strong></p><ul><li><p>Drinks</p></li><li><p>Food</p></li></ul></li><li><p>Hang the lamps</p></li></ul><p>Then:</p>'
    + '<ol start="3"><li><p>Open</p><ol><li><p>Doors</p></li></ol></li><li><p>Close</p></li></ol>');
  assert.equal(await paste(`${word(1, '·', 'Dots')}${word(1, '1.', 'Numbers', 'l1')}`), '<ul><li><p>Dots</p></li></ul><ol><li><p>Numbers</p></li></ol>');
  assert.equal(await paste('<ul><li>From a web page</li></ul>'), '<ul><li><p>From a web page</p></li></ul>');
  assert.equal(await paste(`${word(1, '·', 'Dots')}<p class=xl65>Loud</p>`), '<ul><li><p>Dots</p></li></ul><p><strong>Loud</strong></p>', 'the styles of the page count');
  // Copied cells come without their table, and here only their words name Word's mark.
  const cells = '<tr><td>mso-list:l0 level1</td><td>Two</td></tr>';
  assert.equal(await page.evaluate((html: string) => (window as any).listsFromWord(html), cells), cells, 'no list of Word: untouched');
  await page.close();
});

test('a table pasted into a task: one line for each row, and a page that is only laid out with a table stays as it was', async () => {
  const { page } = await open('<p></p>');
  const paste = pasteInto(page);
  const cell = (words: string) => `<td width=200 valign=top style='border:solid windowtext 1.0pt'><p class=MsoNormal>${words}<o:p></o:p></p></td>`;
  assert.equal(await paste(`<p class=MsoNormal>Who does what:</p><table class=MsoTableGrid border=1><tbody><tr>${cell('<b>Task</b>')}${cell('<b>Who</b>')}</tr><tr>${cell('Print the <i>menus</i>')}${cell('Ana')}</tr><tr>${cell('Lamps')}${cell('')}</tr></tbody></table><p class=MsoNormal>That is all.</p>`),
    '<p>Who does what:</p><p><strong>Task</strong> | <strong>Who</strong></p><p>Print the <em>menus</em> | Ana</p><p>Lamps |</p><p>That is all.</p>');
  // From Excel or a web page, with a heading row, two lines in a cell and an empty row.
  assert.equal(await paste('<table><caption>The <b>halls</b></caption><thead><tr><th>Day</th><th>Hall</th></tr></thead><tbody><tr><td>Mon<br>Tue</td><td>A &amp; B</td></tr><tr><td></td><td></td></tr></tbody></table>'),
    '<p>The <strong>halls</strong></p><p><strong>Day</strong> | <strong>Hall</strong></p><p>Mon Tue | A &amp; B</p>');
  // Google Sheets sets the format on the cell, Excel in the styles of the page.
  assert.equal(await paste('<table><tr><td style="font-weight:bold;white-space:normal">Task</td><td class=xl65>Who</td></tr><tr><td style="text-decoration:line-through">Lamps</td><td style="font-style:italic">Ana</td></tr></table>'),
    '<p><strong>Task</strong> | <strong>Who</strong></p><p><s>Lamps</s> | <em>Ana</em></p>');
  // A list of Word in a cell stays a list.
  assert.match(await paste(`<table><tr><td>${word(1, '·', 'Menus')}${word(1, '·', 'Lamps')}</td>${cell('Ana')}</tr></table>`), /^<ul><li><p>Menus<\/p><\/li><li><p>Lamps<\/p><\/li><\/ul><p>Ana<\/p>$/);
  for (const laidOut of [
    '<table><tr><td><p>One</p><p>Two</p></td></tr></table>',
    '<table><tr><td><h2>News</h2><p>One</p></td><td><ul><li>Two</li></ul></td></tr></table>',
    '<table><tr><td><table><tr><td>One</td><td>Two</td></tr></table></td><td>Three</td></tr></table>',
    `<table><tr><td>${'long '.repeat(60)}</td><td>Two</td></tr></table>`,
  ]) assert.ok(!(await paste(laidOut)).includes('|'), laidOut.slice(0, 60));
  await page.close();
});
