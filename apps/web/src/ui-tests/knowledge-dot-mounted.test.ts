/**
 * CI only (a browser). The green dot (170) on a phone, by touch, in light and
 * dark: a message saved to Knowledge shows the dot at once when the chat hears
 * 'knowledge:created', in the channel and on a thread reply. The dot is 8px in
 * the "done" green, its link 16px and 44px by touch, it names the page, and the
 * message's text does not move when it appears. The real chat page with only
 * the network, socket and session replaced.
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

/** --success in each mode (SPEC: "Done, running" text). */
const GREEN = { light: 'rgb(51, 105, 63)', dark: 'rgb(124, 197, 147)' } as const;
const TEXT = { channel: 'We ship the launch on Friday', thread: 'The van is booked for Thursday' } as const;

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

for (const place of ['channel', 'thread'] as const) {
  for (const theme of ['light', 'dark'] as const) {
    test(`a phone, ${theme}: Save to Knowledge shows the green dot on a ${place === 'channel' ? 'channel message' : 'thread reply'} at once, 44px by touch, and the text stays put`, async () => {
      const context = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
      const page = await context.newPage();
      page.setDefaultTimeout(10_000);
      const errors: string[] = [];
      page.on('pageerror', (error: Error) => errors.push(error.message));
      try {
        await page.route('**/*', (route: any) => route.fulfill({ contentType: 'text/html', body: appHtml({ theme, css }) }));
        await page.goto(`http://127.0.0.1/chat?space=s1${place === 'thread' ? '&thread=root' : ''}`);
        await page.evaluate(([texts]: [typeof TEXT]) => {
          const base = { space_id: 's1', user_avatar: null, is_deleted: false, edited_at: null, reactions: [], reply_count: 0, latest_reply_at: null, file_ids: [], user_kind: 'human' };
          const root = { ...base, id: 'root', content: texts.channel, user_id: 'u-rahul', user_name: 'Rahul Mehta', reply_count: 1, created_at: new Date(Date.UTC(2026, 11, 15, 9)).toISOString() };
          const reply = { ...base, id: 'reply', parent_id: 'root', content: texts.thread, user_id: 'u-asha', user_name: 'Asha Rao', created_at: new Date(Date.UTC(2026, 11, 15, 9, 5)).toISOString() };
          (window as any).__knowledgeSources = [];
          (window as any).__deftApiOverride = (method: string, url: string) => {
            if (method === 'GET' && url === '/api/messages/s1') return { body: { messages: [root] } };
            if (method === 'GET' && url === '/api/messages/root/thread') return { body: { parent: root, replies: [reply] } };
            if (method === 'GET' && url === '/api/spaces/s1/knowledge/sources') return { body: { sources: (window as any).__knowledgeSources } };
            if (method === 'GET' && url === '/api/work-intents') return { body: { intents: [] } };
            return undefined;
          };
        }, [TEXT]);
        await page.addScriptTag({ content: js });
        const text = page.getByText(TEXT[place]).last();
        await text.waitFor();
        assert.equal(await page.locator('[data-knowledge-dot]').count(), 0, 'no dot before the save');
        const before = await text.evaluate((el: Element) => { const r = el.getBoundingClientRect(); return [Math.round(r.left), Math.round(r.top)]; });

        // Someone saves the message: the server lists it, and the chat's room hears 'knowledge:created'.
        await page.evaluate(([messageId]: [string]) => {
          (window as any).__knowledgeSources = [{ message_id: messageId, page_id: 'p-1', slug: 'ship-on-friday', title: 'Ship on Friday' }];
          (window as any).__deftDeliver('knowledge:created', { id: 'p-1', source_message_id: messageId });
        }, [place === 'channel' ? 'root' : 'reply']);
        const dot = page.getByRole('link', { name: 'Captured in Knowledge: Ship on Friday' });
        await dot.waitFor();
        assert.equal(await dot.count(), 1);
        assert.equal(await dot.getAttribute('href'), '/knowledge?slug=ship-on-friday');

        const seen = await dot.evaluate((link: Element) => {
          const mark = link.querySelector('span')!;
          const box = link.getBoundingClientRect();
          const dotBox = mark.getBoundingClientRect();
          const ring = getComputedStyle(link, '::before');
          return {
            link: [Math.round(box.width), Math.round(box.height)],
            dot: [Math.round(dotBox.width), Math.round(dotBox.height)],
            colour: getComputedStyle(mark).backgroundColor,
            opacity: getComputedStyle(link).opacity,
            ring: [ring.position, ring.width, ring.height],
          };
        });
        assert.deepEqual(seen.link, [16, 16]);
        assert.deepEqual(seen.dot, [8, 8]);
        assert.equal(seen.colour, GREEN[theme], 'the success token, full strength');
        assert.equal(seen.opacity, '1');
        assert.deepEqual(seen.ring, ['absolute', '44px', '44px'], '44px by touch, taking no room');
        const afterDot = await text.evaluate((el: Element) => { const r = el.getBoundingClientRect(); return [Math.round(r.left), Math.round(r.top)]; });
        assert.deepEqual(afterDot, before, 'the message text does not move');
        assert.deepEqual(errors, []);
      } finally { await context.close(); }
    });
  }
}
