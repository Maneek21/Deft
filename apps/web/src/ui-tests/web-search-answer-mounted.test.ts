/**
 * What Defty wrote, in the real channel and the real thread in a browser: a
 * picture from another site is a link to it and that site is asked only when
 * the link is pressed, both show the same links to somebody who is not shown the sources, and the line
 * about a search is there without a model's name.
 */
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import test, { after, before } from 'node:test';
import { fileURLToPath } from 'node:url';

const web = fileURLToPath(new URL('../..', import.meta.url));
const require = createRequire(path.join(web, 'package.json'));
const { build } = require('esbuild');
const { chromium } = require('playwright');
const file = (relative: string) => JSON.stringify(path.join(web, relative));

const at = (minute: number) => new Date(Date.UTC(2026, 11, 1, 10, minute)).toISOString();
const message = (id: string, name: string, kind: string, minute: number, content: string, metadata: object | null = null) => ({
  id, space_id: 's1', user_id: `u-${name.toLowerCase()}`, user_name: name, user_avatar: null, user_kind: kind, content, is_deleted: false, is_pinned: false, edited_at: null,
  created_at: at(minute), reactions: [], reply_count: 0, latest_reply_at: null, file_ids: [], files: [], parent_id: null, metadata,
});
const MESSAGES = [
  message('first', 'Nadia', 'human', 0, 'Hello'),
  // As the server gives an answer to somebody who did not ask: without the words and the sources.
  message('links', 'Defty', 'agent', 1, 'See [the page](https://pages.test/tasks/tax) and [the other](https://pages.test/docs).', { is_agent_reply: true, model: 'm', web_search: { some_failed: true } }),
  message('unread', 'Defty', 'agent', 2, 'See [a task](https://pages.test/tasks/other).', { is_agent_reply: true, model: 'm' }),
  message('markdown', 'Defty', 'agent', 3, 'Markdown ![a cat](https://evil.test/1.png?d=secret) ![](//evil.test/2.png) ![r][r] ![ours](/api/files/ours.png)\n\n[r]: https://evil.test/3.png', { is_agent_reply: true }),
  message('html', 'Defty', 'agent', 4, '<p>Html <img src="https://evil.test/4.png" alt="a dog"> <img src="//evil.test/5.png"> <img src="/api/files/ours2.png" alt="ours"></p>', null),
  message('nameless', 'Defty', 'agent', 6, 'An answer.', { is_agent_reply: true, model: '', web_search: {} }),
  message('linked', 'Defty', 'agent', 5, 'Inside [![a bird](https://evil.test/6.png)](https://pages.test/bird)', { is_agent_reply: true }),
  message('between', 'Nadia', 'human', 7, 'Thanks'),
  message('nameless2', 'Defty', 'agent', 8, 'Another answer.', { is_agent_reply: true, model: '', web_search: {} }),
];

const ENTRY = `
import { createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { api } from '@/lib/api';
import { AuthContext, useAuth } from '@/lib/auth-context';
import { ChatContext } from '@/lib/chat-context';
import { SpaceChat } from ${file('src/components/space-chat.tsx')};
import { ThreadPanel } from ${file('src/components/thread-panel.tsx')};
const { messages, surface } = window.__page;
window.__deftApiOverride = (_method, bare) => {
  if (bare === '/api/messages/s1') return { body: { messages, next_cursor: null } };
  if (bare === '/api/spaces/s1') return { body: { id: 's1', name: 'launch', type: 'public' } };
  if (bare === '/api/messages/first/thread') return { body: { parent: messages[0], replies: messages.slice(1) } };
  return undefined;
};
const token = 'h.' + btoa(JSON.stringify({ id: 'u-priya', org_id: 'org-1', sid: 'test' })) + '.s';
api.getAccessToken = () => token;
const context = { spaces: [{ id: 's1', name: 'launch', type: 'public', description: null, topic: null, is_default: false }], activeSpaceId: 's1',
  setActiveSpaceId() {}, syncActiveSpaceIdFromUrl() {}, presence: new Map(), threadMessage: null, setThreadMessage() {}, unreadCounts: new Map(),
  mentionCounts: new Map(), markSpaceRead() {}, refreshSpaces() {}, orgMembers: [], openDmWith: async () => false, huddleBusy: false,
  huddleError: null, clearHuddleError() {}, activeHuddles: new Map() };
createRoot(document.getElementById('root')).render(createElement(AuthContext.Provider, { value: useAuth() }, createElement(ChatContext.Provider, { value: context },
  surface === 'thread' ? createElement(ThreadPanel, { parentMessage: messages[0], spaceId: 's1', spaceName: 'launch', isDm: false, broadcasts: false, onClose() {} })
    : createElement(SpaceChat, { spaceId: 's1', spaceName: 'launch', spaceType: 'public' }))));
`;

let code = '';
let browser: any;
before(async () => {
  const result = await build({
    stdin: { contents: ENTRY, resolveDir: web, loader: 'tsx' },
    bundle: true, write: false, platform: 'browser', format: 'iife', logLevel: 'silent', jsx: 'automatic',
    define: { 'process.env.NODE_ENV': '"test"' },
    banner: { js: 'var process = { env: { NODE_ENV: "test" } };' },
    alias: {
      'next/navigation': path.join(web, 'test/mounted/next-navigation.tsx'),
      '@/lib/api': path.join(web, 'test/mounted/deft-api.ts'),
      '@/lib/socket': path.join(web, 'test/mounted/deft-socket.ts'),
      '@': path.join(web, 'src'),
    },
    plugins: [{
      name: 'boundaries',
      setup(b: any) {
        b.onResolve({ filter: /^@\/lib\/auth-context$/ }, () => ({ path: 'session', namespace: 'session' }));
        b.onLoad({ filter: /.*/, namespace: 'session' }, () => ({ loader: 'tsx', resolveDir: web, contents: `
          import { useAuth as base } from ${file('test/mounted/deft-auth.tsx')};
          export * from ${file('test/mounted/deft-auth.tsx')};
          const value = base();
          const session = { ...value, org: { ...value.org, defty_user_id: 'u-defty' } };
          export function useAuth() { return session; }` }));
        b.onResolve({ filter: /^\.\/rich-composer$/ }, () => ({ path: 'composer', namespace: 'composer' }));
        b.onLoad({ filter: /.*/, namespace: 'composer' }, () => ({ loader: 'js', contents: 'export const RichComposer = () => null; export const SCHEDULE_WITH_DOCUMENTS = "";' }));
      },
    }],
  });
  code = result.outputFiles.find((output: { path: string }) => !output.path.endsWith('.css')).text;
  browser = await chromium.launch({ headless: true, ...(process.env.DEFT_TEST_BROWSER_EXECUTABLE ? { executablePath: process.env.DEFT_TEST_BROWSER_EXECUTABLE } : {}) });
});
after(async () => { await browser?.close(); });

for (const surface of ['channel', 'thread'] as const) {
  test(`${surface}: a picture of another site is a link and is asked for only when it is pressed, and links and the line about the web are there for everybody`, async () => {
    const page = await browser.newPage();
    const asked: string[] = [];
    // The whole context, so that the tab a link opens counts too.
    const outsideAsked = () => asked.filter((url) => new URL(url).hostname !== '127.0.0.1' && !url.endsWith('/favicon.ico'));
    await page.context().route('**/*', (route: any) => {
      asked.push(route.request().url());
      return new URL(route.request().url()).pathname === '/chat' ? route.fulfill({ contentType: 'text/html', body: '<div id="root"></div>' }) : route.fulfill({ status: 404, body: '' });
    });
    await page.goto('http://127.0.0.1/chat?space=s1');
    await page.evaluate((value: object) => { (window as any).__page = value; }, { messages: MESSAGES, surface });
    await page.addScriptTag({ content: code });
    await page.getByText('Another answer.').waitFor({ timeout: 15_000 });
    await page.waitForFunction(() => performance.getEntriesByType('resource').some((entry) => entry.name.includes('ours2.png')), undefined, { timeout: 5_000 });

    assert.deepEqual(outsideAsked(), [], 'no other site is asked');
    assert.ok(asked.some((url) => url.endsWith('/api/files/ours.png')), 'a picture of Deft stays');
    const text: string = await page.evaluate(() => document.body.innerText);
    assert.match(text, /Markdown \[Image\] a cat \[Image\] \[Image\] r/);
    assert.match(text, /Html \[Image\] a dog \[Image\]/);
    const links: string[][] = await page.evaluate(() => [...document.querySelectorAll('.message-content a')].map((link) => [(link as HTMLAnchorElement).href, link.textContent!, (link as HTMLAnchorElement).target, (link as HTMLAnchorElement).rel]));
    const outside = (href: string, words: string) => [href, words, '_blank', 'noopener noreferrer'];
    assert.deepEqual(links.slice(0, 2), [outside('https://pages.test/tasks/tax', 'the page'), outside('https://pages.test/docs', 'the other')]);
    assert.deepEqual(links.slice(-4), [
      outside('https://evil.test/1.png?d=secret', '[Image] a cat'), outside('https://evil.test/3.png', '[Image] r'),
      outside('https://evil.test/4.png', '[Image] a dog'), outside('https://pages.test/bird', '[Image] a bird'),
    ]);
    assert.match(text, /This answer used a web search\. Not every search worked\./);
    assert.equal(await page.locator('[data-web-search]').count(), 3, 'also under the two answers without a model’s name');

    for (const [words, address] of [['[Image] a cat', 'https://evil.test/1.png?d=secret'], ['[Image] a dog', 'https://evil.test/4.png']] as const) {
      const link = page.getByRole('link', { name: words });
      await link.hover();
      await link.focus();
      assert.deepEqual(outsideAsked(), [], 'pointing at the link and focus on it ask nothing');
      const [opened] = await Promise.all([page.context().waitForEvent('page'), page.keyboard.press('Enter')]);
      await opened.waitForLoadState();
      assert.equal(opened.url(), address);
      assert.deepEqual(outsideAsked(), [address], 'one request, once the link is pressed');
      await opened.close();
      asked.length = 0;
    }
    await page.close();
  });
}
