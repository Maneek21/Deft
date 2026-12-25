/**
 * What Defty wrote, in the real channel and the real thread in a browser: a
 * picture from another site is a link to it and that site is asked only when
 * the link is pressed, both show the same links to somebody who is not shown the sources, and the line
 * about a search is there without a model's name. A forwarded answer of Defty is drawn the same way.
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
  message('place', 'Defty', 'agent', 5, 'Local ![a task](https://evil.test/tasks/7)', { is_agent_reply: true }),
  message('between', 'Nadia', 'human', 7, 'Thanks'),
  message('forge', 'Forge', 'agent', 8, 'Forge ![a map](https://agents.test/1.png)'),
  message('own', 'Nadia', 'human', 9, '<p>Mine <img src="https://people.test/2.png" alt="mine"></p>'),
  message('nameless2', 'Defty', 'agent', 10, 'Another answer.', { is_agent_reply: true, model: '', web_search: {} }),
];

const FORWARDED = { forwarded: true, forwarded_answer: true };
const label = '<p><em>Forwarded from #launch by Defty</em></p>';
/** What people forwarded: an answer in Markdown, one in HTML, one for the second time, one that was edited, and a person's own message. */
const FORWARDS = [
  message('first', 'Nadia', 'human', 0, 'Hello'),
  message('f-markdown', 'Nadia', 'human', 1, `<blockquote>Two **posts**\n\n![a fox](https://evil.test/7.png) \`![code](https://evil.test/c.png)\` <img src="https://evil.test/raw.png"></blockquote>${label}`, FORWARDED),
  message('f-html', 'Nadia', 'human', 2, `<blockquote><p>Html <img src="https://evil.test/8.png" alt="a hen"></p></blockquote>${label}`, FORWARDED),
  message('f-twice', 'Nadia', 'human', 3, `<blockquote><blockquote>Again ![](https://evil.test/9.png)</blockquote></blockquote>${label}`, FORWARDED),
  message('f-edited', 'Nadia', 'human', 4, '<p>Edited <img src="https://evil.test/10.png" alt="an owl"></p>', FORWARDED),
  message('f-person', 'Nadia', 'human', 5, `<blockquote><p>Person <img src="https://people.test/1.png" alt="mine"> ![words](https://evil.test/w.png)</p></blockquote>${label}`, { forwarded: true }),
  message('last', 'Nadia', 'human', 6, 'The last one.'),
];

const ENTRY = `
import { createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { api } from '@/lib/api';
import { AuthContext, useAuth } from '@/lib/auth-context';
import { ChatContext } from '@/lib/chat-context';
import { SpaceChat } from ${file('src/components/space-chat.tsx')};
import { PublicSpacePreview } from ${file('src/components/public-space-preview.tsx')};
import { ThreadPanel } from ${file('src/components/thread-panel.tsx')};
const { messages, surface } = window.__page;
window.__deftApiOverride = (_method, bare) => {
  if (bare === '/api/messages/s1') return { body: { messages, next_cursor: null } };
  if (bare === '/api/spaces/s1') return { body: { id: 's1', name: 'launch', type: 'public' } };
  if (bare === '/api/spaces/s1/recap') return { body: { summary: window.__page.recap, model: 'm', message_count: 2 } };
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
    : surface === 'preview' ? createElement(PublicSpacePreview, { spaceId: 's1', ready: true })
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

/** The page with these messages, every request it and the tabs it opens make, and those for another site. */
async function open(surface: 'channel' | 'thread' | 'preview', messages: object[], last: string, recap = '') {
  const page = await browser.newPage();
  const asked: string[] = [];
  // The whole context, so that the tab a link opens counts too.
  const outsideAsked = () => asked.filter((url) => new URL(url).hostname !== '127.0.0.1');
  await page.context().route('**/*', (route: any) => {
    asked.push(route.request().url());
    return new URL(route.request().url()).pathname === '/chat' ? route.fulfill({ contentType: 'text/html', body: '<div id="root"></div>' }) : route.fulfill({ status: 404, body: '' });
  });
  await page.goto('http://127.0.0.1/chat?space=s1');
  await page.evaluate((value: object) => { (window as any).__page = value; }, { messages, surface, recap });
  await page.evaluate(() => localStorage.setItem('deft-access-token', 'mounted-test-token'));
  await page.addScriptTag({ content: code });
  await page.getByText(last).waitFor({ timeout: 15_000 });
  // The pictures of people and of connected agents are drawn, and may be asked for again.
  const forAnswers = () => outsideAsked().filter((url) => !/^https:\/\/(people|agents)\.test\//.test(url));
  /** Pointing at the link and focus on it ask nothing more; Enter asks for its address once. */
  const press = async (words: string, address: string) => {
    const before = forAnswers().length;
    const link = page.getByRole('link', { name: words });
    await link.hover();
    await link.focus();
    assert.equal(forAnswers().length, before, 'pointing at the link and focus on it ask nothing');
    const [opened] = await Promise.all([page.context().waitForEvent('page'), page.keyboard.press('Enter')]);
    await opened.waitForLoadState();
    assert.equal(opened.url(), address);
    assert.deepEqual(forAnswers().slice(before).filter((url) => !url.endsWith('/favicon.ico')), [address], 'one request, once the link is pressed');
    await opened.close();
    asked.length = 0;
  };
  return { page, asked, outsideAsked, press };
}
const outside = (href: string, words: string) => [href, words, '_blank', 'noopener noreferrer'];
const linksOf = (page: any): Promise<string[][]> => page.evaluate(() => [...document.querySelectorAll('.message-content a')].map((link) => [(link as HTMLAnchorElement).href, link.textContent!, (link as HTMLAnchorElement).target, (link as HTMLAnchorElement).rel]));

for (const surface of ['channel', 'thread', 'preview'] as const) {
  test(`${surface}: a picture of another site is a link and is asked for only when it is pressed, messages of people and of connected agents are drawn as they are, and links and the line about the web are there for everybody`, async () => {
    const { page, asked, outsideAsked, press } = await open(surface, MESSAGES, 'Another answer.');
    await page.waitForFunction(() => performance.getEntriesByType('resource').some((entry) => entry.name.includes('ours2.png')), undefined, { timeout: 5_000 });

    await page.waitForFunction(() => performance.getEntriesByType('resource').some((entry) => entry.name.includes('people.test')), undefined, { timeout: 5_000 });
    assert.deepEqual([...new Set(outsideAsked())].sort(), ['https://agents.test/1.png', 'https://people.test/2.png'], 'no other site is asked for a picture in an answer');
    assert.ok(asked.some((url) => url.endsWith('/api/files/ours.png')), 'a picture of Deft stays');
    const text: string = await page.evaluate(() => document.body.innerText);
    assert.match(text, /Markdown \[Image\] a cat \[Image\] \[Image\] r/);
    assert.match(text, /Html \[Image\] a dog \[Image\]/);
    assert.match(text, /Local \[Image\] a task/, 'an address of a place in Deft that the answer did not find is words');
    const links = await linksOf(page);
    assert.deepEqual(links.slice(0, 2), [outside('https://pages.test/tasks/tax', 'the page'), outside('https://pages.test/docs', 'the other')]);
    assert.deepEqual(links.slice(-4), [
      outside('https://evil.test/1.png?d=secret', '[Image] a cat'), outside('https://evil.test/3.png', '[Image] r'),
      outside('https://evil.test/4.png', '[Image] a dog'), outside('https://pages.test/bird', '[Image] a bird'),
    ]);
    assert.match(text, /This answer used a web search\. Not every search worked\./);
    assert.equal(await page.locator('[data-web-search]').count(), 3, 'also under the two answers without a model’s name');

    await press('[Image] a cat', 'https://evil.test/1.png?d=secret');
    await press('[Image] a dog', 'https://evil.test/4.png');
    await page.close();
  });

  test(`${surface}: a forwarded answer of Defty has the same links, and a forwarded message of a person is drawn as it is`, async () => {
    const { page, outsideAsked, press } = await open(surface, FORWARDS, 'The last one.');
    await page.waitForFunction(() => performance.getEntriesByType('resource').some((entry) => entry.name.includes('people.test')), undefined, { timeout: 5_000 });
    assert.deepEqual([...new Set(outsideAsked())], ['https://people.test/1.png'], 'only the picture a person sent is asked for');
    assert.deepEqual(await linksOf(page), [
      outside('https://evil.test/7.png', '[Image] a fox'), outside('https://evil.test/8.png', '[Image] a hen'),
      outside('https://evil.test/9.png', '[Image] evil.test'), outside('https://evil.test/10.png', '[Image] an owl'),
    ]);
    const quoted = page.locator('.message-content blockquote');
    assert.equal(await quoted.first().locator('strong').innerText(), 'posts', 'an answer in Markdown is formatted');
    assert.equal(await quoted.first().locator('code').innerText(), '![code](https://evil.test/c.png)', 'code stays code');
    assert.equal(await page.locator('.message-content blockquote blockquote').count(), 1);
    const text: string = await page.evaluate(() => document.body.innerText);
    assert.equal(text.match(/Forwarded from #launch by Defty/g)?.length, 4, 'each says where it comes from');
    assert.match(text, /Person\s+!\[words\]\(https:\/\/evil\.test\/w\.png\)/);
    assert.equal(await page.getByText('Agent', { exact: true }).count(), 0, 'the person who forwarded it is the sender');
    await press('[Image] a fox', 'https://evil.test/7.png');
    await press('[Image] a hen', 'https://evil.test/8.png');
    await page.close();
  });
}

test('channel: the summary of what was missed has the same links', async () => {
  const { page, outsideAsked, press } = await open('channel', [MESSAGES[0]!], 'Hello',
    '**Decided:** the poster ![the poster](https://evil.test/11.png)\n\n- Nadia sent ![](https://evil.test/12.png) and <img src="https://evil.test/13.png">');
  await page.getByRole('button', { name: 'Catch up on this space' }).click();
  await page.getByText('Decided:').waitFor();
  assert.deepEqual(await linksOf(page), [outside('https://evil.test/11.png', '[Image] the poster'), outside('https://evil.test/12.png', '[Image] evil.test')]);
  assert.deepEqual(outsideAsked(), []);
  assert.ok(!(await page.evaluate(() => document.body.innerText)).includes('!['));
  await press('[Image] the poster', 'https://evil.test/11.png');
  await page.close();
});

test('thread: a link keeps the focus while somebody types and a new reply arrives', async () => {
  const { page } = await open('thread', MESSAGES, 'Another answer.');
  // The thread is read once more after it opens.
  await page.waitForTimeout(1_500);
  const link = page.getByRole('link', { name: '[Image] a cat' });
  await link.focus();
  const deliver = (event: string, payload: object) => page.evaluate(([name, value]: [string, object]) => (window as any).__deftDeliver(name, value), [event, payload]);
  const kept = () => link.evaluate((element: Element) => element === document.activeElement);
  await deliver('typing:start', { space_id: 's1', user_id: 'u-nadia', user_name: 'Nadia', parent_id: 'first' });
  assert.ok(await kept(), 'while somebody types');
  await deliver('message:new', { ...message('new', 'Nadia', 'human', 11, 'A new reply'), parent_id: 'first' });
  await page.getByText('A new reply').waitFor();
  assert.ok(await kept(), 'after a new reply');
  await deliver('reaction:added', { message_id: 'markdown', emoji: '👍', user_id: 'u-nadia' });
  await page.getByText('👍').first().waitFor();
  assert.ok(await kept(), 'after a reaction to the answer');
  await deliver('connect', {});
  await page.waitForTimeout(500);
  assert.ok(await kept(), 'after the thread was read again');
  await page.close();
});
