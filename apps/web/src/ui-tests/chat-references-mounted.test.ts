import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import { extractNativeMentions } from '@deft/shared/native-mentions';
import { quoteText, serializeQuotedMessage } from '../lib/message-presentation';
import { createRequire } from 'node:module';
import path from 'node:path';
import { bundle, file, human, row, web } from './settled-note-mount';

const { chromium } = createRequire(path.join(web, 'package.json'))('playwright');

// Tasks and people named in a message, as the chat and a thread draw them, and in a quote.
const chip = (kind: string, id: string) => `<span data-deft-ref-kind="${kind}" data-deft-ref-id="${id}">${kind === 'person' ? '@Person' : '@Task'}</span>`;
const JONAH = chip('person', 'p-jonah');
const HIDDEN = chip('person', 'p-hidden');
const quoted = (content: string) => serializeQuotedMessage({ userName: 'Ana', content: quoteText(content) });

const MESSAGES = {
  task: '<p>see #B2B-11 now</p>',
  both: `<p>${JONAH} see #BCN-12 now</p>`,
  ask: `<p>${JONAH} can you look?</p>`,
  quote: `${quoted(`<p>${JONAH} can you look?</p>`)}<p>Yes.</p>`,
  all: '<p>Doors open at nine @all and @here</p>',
  everyone: 'Doors open at nine @all',
  hidden: `${quoted(`<p>${HIDDEN} can you look?</p>`)}<p>Yes.</p>`,
};

let browser: import('playwright').Browser;
let page: import('playwright').Page;
before(async () => {
  const code = await bundle(`
import { createRoot } from 'react-dom/client';
import { AuthContext, useAuth } from '@/lib/auth-context';
import { ChatContext } from '@/lib/chat-context';
import { SpaceChat } from ${file('src/components/space-chat.tsx')};
import { ThreadMessageContent } from ${file('src/components/thread-panel.tsx')};
import { chatContext } from 'settled-session';
const spaces = [{ id: 'd1', name: 'launch', type: 'public', description: null, topic: null, is_default: false }];
const root = createRoot(document.getElementById('root'));
root.render(<AuthContext.Provider value={useAuth()}><ChatContext.Provider value={chatContext(spaces)}>
  <SpaceChat spaceId="d1" spaceName="launch" spaceType="public" />
  {Object.entries(globalThis.__messages).map(([id, content]) => <div key={id} data-thread={id}><ThreadMessageContent content={content} broadcasts={id !== 'both'} /></div>)}
  <div data-thread="reply"><ThreadMessageContent content={globalThis.__messages.all} broadcasts={false} /></div>
</ChatContext.Provider></AuthContext.Provider>);`);
  const ref = (id: string) => ({ schema_version: 'deft.resource_ref.v2', provider: { kind: 'core', provider_instance_id: 'people' }, resource_type: 'person', resource_id: id });
  const items = [{ ref: ref('p-jonah'), state: 'available', label: 'Jonah Becker', group: 'People' }, { ref: ref('p-hidden'), state: 'unavailable' }];
  const members = [human('u-priya', 'Priya Shah')];
  const answers = {
    '/api/messages/d1': { messages: Object.entries(MESSAGES).map(([id, content], i) => row('d1', id, 'u-ana', 'Ana', 'human', i, content)), next_cursor: null },
    '/api/spaces/d1': { id: 'd1', name: 'launch', type: 'public' }, '/api/spaces/d1/members': members, '/api/members': members,
    '/api/agent/actions/settled-by-space': [], '/api/agent/actions/pending-by-space': [], '/api/agent-employees': [],
  };
  browser = await chromium.launch(process.env.DEFT_TEST_BROWSER_EXECUTABLE ? { executablePath: process.env.DEFT_TEST_BROWSER_EXECUTABLE } : {});
  page = await browser.newPage({ viewport: { width: 1200, height: 1400 } });
  page.setDefaultTimeout(8000);
  await page.route('**/*', (route) => {
    const { pathname } = new URL(route.request().url());
    if (pathname === '/chat') return route.fulfill({ contentType: 'text/html', body: '<!doctype html><div id="root"></div>' });
    // Names come through the page's own client (lib/native-mentions.ts), the rest through the mounted one.
    return pathname === '/api/native-mentions/resolve'
      ? route.fulfill({ json: { items }, headers: { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*', 'access-control-allow-credentials': 'true' } })
      : route.fulfill({ status: 404, json: {} });
  });
  await page.goto('http://127.0.0.1/chat?space=d1');
  await page.addScriptTag({ content: 'window.__name = (value) => value;' });
  await page.evaluate(([messages, bodies]) => {
    Object.assign(window, { __messages: messages,
      __deftApiOverride: (_method: string, bare: string) => (bare in bodies ? { body: bodies[bare as keyof typeof bodies] } : undefined) });
  }, [MESSAGES, answers] as const);
  await page.addScriptTag({ content: code });
  await page.locator('[data-message-id="hidden"]').waitFor();
});
after(async () => { await browser?.close(); });

test('@all and @here of the first message are marked in a thread as in the chat, and those of a reply are not', async () => {
  const marked = (place: string, id: string) => page.locator(`[${place}="${id}"] span[style*="accent-subtle"]`).allInnerTexts();
  for (const place of ['data-message-id', 'data-thread']) {
    assert.deepEqual(await marked(place, 'all'), ['@all', '@here'], place);
    assert.equal(await page.locator(`[${place}="everyone"]`).getByText('@all', { exact: true }).count(), 1, place);
  }
  assert.deepEqual(await marked('data-thread', 'reply'), []);
});

const PLACES = ['data-message-id', 'data-thread'];

test('a task key is a link in the chat and in a thread, beside a person too', async () => {
  for (const place of PLACES) {
    for (const [id, key] of [['task', 'B2B-11'], ['both', 'BCN-12']] as const) {
      assert.equal(await page.locator(`[${place}="${id}"]`).getByRole('link', { name: key }).getAttribute('href'), `/tasks?task=${key}`);
    }
  }
});

test('a quote names a person the reader may see, and says "@Person" for another', async () => {
  for (const place of PLACES) {
    const quote = (id: string) => page.locator(`[${place}="${id}"] blockquote`);
    await quote('quote').getByText('@Jonah Becker').waitFor();
    assert.equal(await quote('quote').textContent(), 'Ana@Jonah Becker can you look?');
    assert.equal(await quote('quote').getByRole('button').count(), 0, 'nothing to press');
    await quote('hidden').getByText('@Person').waitFor();
    assert.equal(await quote('hidden').textContent(), 'Ana@Person can you look?');
  }
});

test('the quote above the message box has the name too', async () => {
  await page.locator('[data-message-id="ask"]').hover();
  await page.locator('[data-message-id="ask"]').getByLabel('More message actions').click();
  await page.getByRole('menuitem', { name: 'Quote' }).click();
  const preview = page.getByLabel('Remove quote').locator('..');
  await preview.getByText('@Jonah Becker').waitFor();
  assert.equal(await preview.textContent(), 'Ana@Jonah Becker can you look?');
});

test('a quote keeps whole references within its length, and tells nobody again', () => {
  assert.equal(quoteText(`<p>${JONAH} hi</p>`), '[[deft:person:p-jonah]] hi');
  const long = quoteText(`<p>${'a'.repeat(190)}${JONAH}${JONAH} end</p>`);
  assert.equal(long, `${'a'.repeat(190)}[[deft:person:p-jonah]]`);
  assert.equal(quoteText(`<p>${'b'.repeat(300)}</p>`).length, 200);
  assert.deepEqual(extractNativeMentions(MESSAGES.quote), []);
  assert.equal(extractNativeMentions(MESSAGES.ask).length, 1);
});
