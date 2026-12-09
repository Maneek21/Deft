import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

// When formatting one chat message fails, that message shows as plain text and the messages around it keep their
// formatting. The real NativeMentionMarkdown runs in Chromium with React's client renderer (error boundaries do not
// apply to server rendering). Formatting is made to fail by a stand-in for remark-gfm that throws for one marked
// message only.
const web = fileURLToPath(new URL('../..', import.meta.url));
const require = createRequire(path.join(web, 'package.json'));
const { chromium } = require('playwright');
const { build } = require('esbuild');

const MARK = '[stub: formatting fails here]';
const STUBS: Record<string, string> = {
  'remark-gfm': `export default function remarkGfmStandIn() {
  return (_tree, file) => { if (String(file.value).includes(${JSON.stringify(MARK)})) throw new Error('stand-in formatting failure'); };
}`,
  './native-reference-chip': "import { createElement } from 'react'; export function NativeReferenceChip({ id }) { return createElement('span', null, 'ref ' + id); }",
};

async function mountMessages(first: string, second: string) {
  const component = path.join(web, 'src/components/native-mention-markdown.tsx');
  const bundle = await build({
    stdin: {
      contents: `import { createElement, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { NativeMentionMarkdown } from ${JSON.stringify(component)};
function Messages() {
  const [first, setFirst] = useState(${JSON.stringify(first)});
  window.setFirst = setFirst;
  return createElement('div', null,
    createElement('article', { id: 'first' }, createElement(NativeMentionMarkdown, { chat: true, content: first })),
    createElement('article', { id: 'second' }, createElement(NativeMentionMarkdown, { chat: true, content: ${JSON.stringify(second)} })));
}
createRoot(document.getElementById('root')).render(createElement(Messages));`,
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
      name: 'markdown-stubs',
      setup(b: any) {
        b.onResolve({ filter: /^(remark-gfm|\.\/native-reference-chip)$/ }, (args: any) => ({ path: args.path, namespace: 'markdown-stub' }));
        b.onLoad({ filter: /.*/, namespace: 'markdown-stub' }, (args: any) => ({ contents: STUBS[args.path], loader: 'js', resolveDir: web }));
      },
    }],
  });
  const browser = await chromium.launch({ headless: true, ...(process.env.DEFT_TEST_BROWSER_EXECUTABLE ? { executablePath: process.env.DEFT_TEST_BROWSER_EXECUTABLE } : {}) });
  const tab = await browser.newPage();
  tab.setDefaultTimeout(6000);
  const pageErrors: string[] = [];
  tab.on('pageerror', (error: Error) => pageErrors.push(error.message));
  await tab.route('**/*', (route: any) => (new URL(route.request().url()).pathname === '/chat'
    ? route.fulfill({ contentType: 'text/html', body: '<div id="root"></div>' })
    : route.abort()));
  await tab.goto('http://127.0.0.1/chat');
  await tab.addScriptTag({ content: bundle.outputFiles[0].text });
  return { tab, pageErrors, close: () => browser.close() };
}

test('a message whose formatting fails shows as plain text, and the message beside it stays formatted', async () => {
  const failing = `**Shift notes** for <b>Tuesday</b> ${MARK}\n  - ovens at 5\n  - doors at 7`;
  const f = await mountMessages(failing, 'Bread is **ready** at 6');
  try {
    await f.tab.locator('#second strong').waitFor();
    assert.equal(await f.tab.locator('#second strong').innerText(), 'ready', 'the other message keeps its formatting');

    const plain = f.tab.locator('#first [data-message-format="plain"]');
    await plain.waitFor();
    assert.equal(await plain.evaluate((el: HTMLElement) => el.textContent), failing, 'the whole message is shown, exactly as written');
    // The test page loads no stylesheet, so this checks the Tailwind class that keeps line breaks and spaces.
    assert.ok((await plain.getAttribute('class'))?.split(/\s+/).includes('whitespace-pre-wrap'), 'line breaks and spaces are kept');
    assert.equal(await f.tab.locator('#first b, #first strong, #first li').count(), 0, 'nothing in it is read as HTML or formatting');
    assert.deepEqual(f.pageErrors, [], 'nothing escapes to the page');
  } finally {
    await f.close();
  }
});

test('when the message text changes, it is formatted again', async () => {
  const f = await mountMessages(`Draft ${MARK}`, 'Bread is **ready** at 6');
  try {
    await f.tab.locator('#first [data-message-format="plain"]').waitFor();
    await f.tab.evaluate(() => (window as unknown as { setFirst: (value: string) => void }).setFirst('Edited to **bold** text'));
    await f.tab.locator('#first strong').waitFor();
    assert.equal(await f.tab.locator('#first strong').innerText(), 'bold');
    assert.equal(await f.tab.locator('#first [data-message-format="plain"]').count(), 0);
    assert.equal(await f.tab.locator('#second strong').innerText(), 'ready');
    assert.deepEqual(f.pageErrors, []);
  } finally {
    await f.close();
  }
});
