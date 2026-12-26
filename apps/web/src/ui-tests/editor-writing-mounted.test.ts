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
