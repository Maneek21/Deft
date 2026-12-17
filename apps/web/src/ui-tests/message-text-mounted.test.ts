/**
 * CI only (a browser). The spacing of a formatted answer, and the lines a person typed, in a channel and in a thread
 * (170). The real chat page with only the network, socket and session replaced.
 */
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import test, { after, before } from 'node:test';
import { fileURLToPath } from 'node:url';
import { appHtml, appStyles } from '../../test/mounted/app-styles';

const web = fileURLToPath(new URL('../..', import.meta.url));
const require = createRequire(path.join(web, 'package.json'));
const { chromium } = require('playwright');
const { build } = require('esbuild');

const TEXTS = {
  // An agent's answer, as Markdown and as HTML with a line for each part.
  answer: ['agent', 'Three things are still open:\n\n- The crates\n- The van\n- The signs\n\nI can ask Rahul.'],
  html: ['agent', '<p>Three things are still open:</p>\n<ul>\n<li>The crates</li>\n<li>The van</li>\n<li>The signs</li>\n</ul>\n<p>I can ask Rahul.</p>'],
  // A person's own, without a message box that formats it: an old message, or one sent by an app.
  typed: ['human', 'First line\nsecond line\n\n\nafter two empty lines\n\n```\na\n\n  b\n```'],
  box: ['human', '<p>One  two</p><p>Three<br>four</p>'],
} as const;

let browser: any;
let js = '';
let css = '';
before(async () => {
  const result = await build({
    stdin: { contents: "import './test/mounted/defty-chat-harness';", resolveDir: web, loader: 'tsx' }, bundle: true, write: false, platform: 'browser',
    format: 'iife', jsx: 'automatic', logLevel: 'silent', loader: { '.css': 'empty' }, define: { 'process.env.NODE_ENV': '"test"' },
    banner: { js: 'var process = { env: { NODE_ENV: "test" } };' },
    alias: {
      'next/navigation': path.join(web, 'test/mounted/next-navigation.tsx'),
      '@/lib/api': path.join(web, 'test/mounted/deft-api.ts'),
      '@/lib/socket': path.join(web, 'test/mounted/deft-socket.ts'),
      '@/lib/auth-context': path.join(web, 'test/mounted/deft-auth.tsx'),
      '@': path.join(web, 'src'),
    },
  });
  js = result.outputFiles[0].text;
  css = `${await appStyles(['src/components', 'src/app/(app)/chat'])}\n#root{height:100dvh}`;
  browser = await chromium.launch({ headless: true, ...(process.env.DEFT_TEST_BROWSER_EXECUTABLE ? { executablePath: process.env.DEFT_TEST_BROWSER_EXECUTABLE } : {}) });
});
after(() => browser?.close());

for (const place of ['a channel', 'a thread'] as const) {
  test(`${place}: an answer's list has no empty lines around its items, and what a person typed keeps all of its own`, async () => {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    page.setDefaultTimeout(10_000);
    const errors: string[] = [];
    page.on('pageerror', (error: Error) => errors.push(error.message));
    try {
      await page.route('**/*', (route: any) => route.fulfill({ contentType: 'text/html', body: appHtml({ theme: 'light', css }) }));
      await page.goto(`http://127.0.0.1/chat?space=s1${place === 'a thread' ? '&thread=root' : ''}`);
      await page.evaluate(([texts, thread]: [typeof TEXTS, boolean]) => {
        const base = { space_id: 's1', user_avatar: null, is_deleted: false, edited_at: null, reactions: [], reply_count: 0, latest_reply_at: null, file_ids: [] };
        const all = Object.entries(texts).map(([id, [kind, content]], index) => ({
          ...base, id, content, user_id: `u-${id}`, user_name: `Sender ${index}`, user_kind: kind, created_at: new Date(Date.UTC(2026, 9, 22, 10, index)).toISOString(),
        }));
        const root = { ...base, id: 'root', content: 'What is open?', user_id: 'u-rahul', user_name: 'Rahul Mehta', user_kind: 'human', created_at: new Date(Date.UTC(2026, 9, 22, 9)).toISOString() };
        (window as any).__deftApiOverride = (method: string, url: string) => {
          if (method === 'GET' && url === '/api/messages/s1') return { body: { messages: thread ? [root] : [root, ...all] } };
          if (method === 'GET' && url === '/api/messages/root/thread') return { body: { parent: root, replies: all } };
          return undefined;
        };
      }, [TEXTS, place === 'a thread']);
      await page.addScriptTag({ content: js });
      await page.getByText('Three', { exact: false }).nth(2).waitFor();
      const seen = await page.evaluate(() => [...document.querySelectorAll('.message-content')].map((content) => {
        const parts = [...content.querySelectorAll('p, ul, pre')].map((part) => part.getBoundingClientRect());
        const items = [...content.querySelectorAll('li')].map((item) => item.getBoundingClientRect());
        return {
          words: content.textContent!.slice(0, 9),
          heights: parts.map((part) => Math.round(part.height)),
          gaps: parts.slice(1).map((part, index) => Math.round(part.top - parts[index]!.bottom)),
          between: items.slice(1).map((item, index) => Math.round(item.top - items[index]!.bottom)),
          lines: (content.querySelector('p') as HTMLElement | null)?.innerText,
          code: content.querySelector('pre code')?.textContent,
          font: getComputedStyle(content).fontSize,
        };
      }));
      const answers = seen.filter((one: any) => one.words === 'Three thi');
      assert.equal(answers.length, 2, JSON.stringify(seen));
      for (const answer of answers) {
        assert.deepEqual(answer.gaps, [8, 8], `8px before and after the list: ${JSON.stringify(answer)}`);
        for (const gap of answer.between) assert.ok(gap >= 2 && gap <= 4, `2 to 4px between its items: ${JSON.stringify(answer)}`);
        assert.equal(answer.heights[0], 21, 'one line');
        assert.equal(answer.heights[1], 3 * 21 + 2 * answer.between[0], 'three lines and no more');
      }
      const typed = seen.find((one: any) => one.words === 'First lin');
      assert.equal(typed.lines.trimEnd(), 'First line\nsecond line\n\n\nafter two empty lines');
      // Five lines, and the one typed before the code.
      assert.equal(typed.heights[0], 6 * 21, JSON.stringify(typed));
      assert.equal(typed.code, 'a\n\n  b\n');
      const box = seen.find((one: any) => one.words === 'One  twoT');
      assert.deepEqual([box.lines, box.heights, box.gaps], ['One  two', [21, 42], [8]]);
      assert.deepEqual(errors, []);
    } finally { await page.close(); }
  });
}
