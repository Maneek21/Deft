/**
 * Who wrote each message, in the real channel and thread (170): the production
 * SpaceChat and ThreadPanel, with only the network, socket, session and message
 * box replaced, drawn in an in-memory page.
 *
 * Everyone is online here, so a missing dot is the component's own decision.
 */
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import test, { after, before } from 'node:test';
import { fileURLToPath } from 'node:url';

const web = fileURLToPath(new URL('../..', import.meta.url));
const require = createRequire(path.join(web, 'package.json'));
const { build } = require('esbuild');
const { Window } = createRequire(path.join(web, '../../packages/doc-schema/package.json'))('happy-dom');
const file = (relative: string) => JSON.stringify(path.join(web, relative));

const at = (minute: number) => new Date(Date.UTC(2026, 11, 1, 10, minute)).toISOString();
const message = (id: string, name: string, kind: string | undefined, minute: number, extra: object = {}) => ({
  id, space_id: 's1', user_id: `u-${id}`, user_name: name, user_avatar: null, ...(kind ? { user_kind: kind } : {}),
  content: `Hello from ${id}`, is_deleted: false, is_pinned: false, edited_at: null, created_at: at(minute),
  reactions: [], reply_count: 0, latest_reply_at: null, file_ids: [], files: [], parent_id: null, metadata: null, ...extra,
});
const MESSAGES = [
  message('nadia', 'Nadia', 'human', 0),
  message('namesake', 'Defty', 'human', 1),
  message('defty', 'Defty', 'agent', 2),
  message('forge', 'Forge', 'agent', 3),
  message('paused', 'Fern', 'agent', 4),
  message('stopped', 'Finch', 'agent', 5),
  message('over', 'Flint', 'agent', 6),
  message('hook', 'Deploys', 'system', 7, { metadata: { channel_hook: { hook_id: 'h1', name: 'Deploys' } } }),
];
const working = { is_active: true, unhealthy: false, daily_cost_cents: 0, daily_budget_cents: 10_000 };
const EMPLOYEES = [
  { user_id: 'u-forge', ...working },
  { user_id: 'u-paused', ...working, is_active: false },
  { user_id: 'u-stopped', ...working, unhealthy: true },
  { user_id: 'u-over', ...working, daily_cost_cents: 10_000 },
];

const ENTRY = `
import { createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { ChatContext } from '@/lib/chat-context';
import { SpaceChat } from ${file('src/components/space-chat.tsx')};
import { ThreadPanel } from ${file('src/components/thread-panel.tsx')};
const { messages } = globalThis.__senders;
const presence = new Map(messages.map((m) => [m.user_id, 'online']));
const context = { spaces: [{ id: 's1', name: 'launch', type: 'public', description: null, topic: null, is_default: false }], activeSpaceId: 's1',
  setActiveSpaceId() {}, syncActiveSpaceIdFromUrl() {}, presence, threadMessage: null, setThreadMessage() {}, unreadCounts: new Map(),
  mentionCounts: new Map(), markSpaceRead() {}, refreshSpaces() {}, orgMembers: [], openDmWith: async () => false, huddleBusy: false,
  huddleError: null, clearHuddleError() {}, activeHuddles: new Map() };
const surface = globalThis.__senders.surface === 'thread'
  ? createElement(ThreadPanel, { parentMessage: messages[0], spaceId: 's1', spaceName: 'launch', isDm: false, broadcasts: false, onClose() {} })
  : createElement(SpaceChat, { spaceId: 's1', spaceName: 'launch', spaceType: 'public' });
globalThis.__senders.root = createRoot(document.getElementById('root'));
globalThis.__senders.root.render(createElement(ChatContext.Provider, { value: context }, surface));
`;

let code = '';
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
        // The session knows Defty's user id, as GET /api/auth/me says it.
        b.onResolve({ filter: /^@\/lib\/auth-context$/ }, () => ({ path: 'session', namespace: 'session' }));
        b.onLoad({ filter: /.*/, namespace: 'session' }, () => ({ loader: 'tsx', resolveDir: web, contents: `
          import { useAuth as base } from ${file('test/mounted/deft-auth.tsx')};
          export * from ${file('test/mounted/deft-auth.tsx')};
          const value = base();
          const session = { ...value, org: { ...value.org, defty_user_id: 'u-defty' } };
          export function useAuth() { return session; }` }));
        // The message box is not under test, and needs a real browser.
        b.onResolve({ filter: /^\.\/rich-composer$/ }, () => ({ path: 'composer', namespace: 'composer' }));
        b.onLoad({ filter: /.*/, namespace: 'composer' }, () => ({ loader: 'js', contents: 'export const RichComposer = () => null; export const SCHEDULE_WITH_DOCUMENTS = "";' }));
      },
    }],
  });
  code = result.outputFiles.find((output: { path: string }) => !output.path.endsWith('.css')).text;
});

const open: Array<() => Promise<void>> = [];
after(async () => { for (const close of open) await close(); });

async function show(surface: 'channel' | 'thread') {
  const window = new Window({ url: 'http://127.0.0.1/chat?space=s1', settings: { enableJavaScriptEvaluation: true, suppressInsecureJavaScriptEnvironmentWarning: true } });
  window.document.body.innerHTML = '<div id="root"></div>';
  window.__senders = { surface, messages: MESSAGES };
  window.__deftApiOverride = (_method: string, bare: string) => {
    if (bare === '/api/messages/s1') return { body: { messages: MESSAGES, next_cursor: null } };
    if (bare === '/api/messages/nadia/thread') return { body: { parent: MESSAGES[0], replies: MESSAGES.slice(1) } };
    if (bare.startsWith('/api/members/u-')) {
      const sender = MESSAGES.find((entry) => `/api/members/${entry.user_id}` === bare)!;
      return { body: { id: sender.user_id, name: sender.user_name, kind: sender.user_kind, email: '', avatar_url: null, role: 'member', last_seen_at: null } };
    }
    if (bare === '/api/agent-employees') return { body: EMPLOYEES };
    return undefined;
  };
  const problems: string[] = [];
  window.addEventListener('error', (event: any) => problems.push(String(event.error?.stack ?? event.message).slice(0, 400)));
  window.console.error = (...args: unknown[]) => { problems.push(args.map(String).join(' ').slice(0, 400)); };
  // React's development build marks its work on the timeline; this page has none.
  window.console.timeStamp = () => {};
  window.eval(code);
  open.push(async () => { window.__senders.root?.unmount(); await window.happyDOM.close(); });
  const started = Date.now();
  while (!window.document.body.textContent.includes('Over budget')) {
    assert.ok(Date.now() - started < 15_000, `the messages and the agents' states: ${window.document.body.textContent.slice(0, 600)}\n${problems.join('\n')}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return window.document;
}

/** The row of one message: the closest ancestor that holds its avatar too. */
function row(document: any, id: string, name: string) {
  const text = [...document.querySelectorAll('.message-content, p, span, div')]
    .filter((element: any) => element.textContent.trim() === `Hello from ${id}`).at(-1);
  assert.ok(text, `the message from ${id}`);
  let element = text;
  while (element && !element.querySelector(`[title="${name}"]`)) element = element.parentElement;
  assert.ok(element, `${id} has an avatar`);
  return element;
}

for (const surface of ['channel', 'thread'] as const) {
  test(`${surface}: people are circles, agents squares with the word Agent, a webhook has a plug and no tag`, async () => {
    const document = await show(surface);
    const seen = Object.fromEntries(MESSAGES.map(({ id, user_name }) => {
      const element = row(document, id, user_name);
      const avatar = element.querySelector(`[title="${user_name}"]`);
      return [id, {
        shape: /rounded-(full|\[10px\])/.exec(avatar.className)?.[1],
        fill: /background: ?var\((--[\w-]+)\)/.exec(avatar.getAttribute('style'))?.[1]?.replace(/-\d-bg$/, ''),
        plug: Boolean(avatar.querySelector('.lucide-plug')),
        online: element.querySelector('[style*="--status-green"]') !== null,
        words: [...element.querySelectorAll('span')].map((span: any) => span.textContent.trim())
          .filter((words: string) => ['Agent', 'BOT', 'AI', 'Paused', 'Stopped', 'Over budget'].includes(words)),
      }];
    }));
    const online = surface === 'channel';
    const person = { shape: 'full', fill: '--person-tint', plug: false, online, words: [] };
    const agent = { shape: '[10px]', fill: '--agent-square-bg', plug: false, online: false, words: ['Agent'] };
    assert.deepEqual(seen, {
      nadia: person,
      namesake: person,
      defty: { ...agent, fill: '--defty-square-bg' },
      forge: agent,
      paused: { ...agent, words: ['Agent', 'Paused'] },
      stopped: { ...agent, words: ['Agent', 'Stopped'] },
      over: { ...agent, words: ['Agent', 'Over budget'] },
      hook: { shape: 'full', fill: '--surface-container-high', plug: true, online: false, words: [] },
    });
  });
}

test('the profile card keeps the shape and says the state, and only a person is online there', async () => {
  const document = await show('channel');
  const card = async (id: string, name: string) => {
    row(document, id, name).querySelector(`[title="${name}"]`).click();
    const started = Date.now();
    for (;;) {
      const open = document.querySelector('.fixed.w-\\[280px\\]');
      if (open?.querySelector(`[title="${name}"]`)) return open;
      assert.ok(Date.now() - started < 5_000, `the card of ${id}`);
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  };
  const facts = async (id: string, name: string) => {
    const open = await card(id, name);
    const avatar = open.querySelector(`[title="${name}"]`);
    const seen = {
      square: avatar.className.includes('rounded-[10px]'),
      dot: open.querySelector('[style*="--status-green"]') !== null,
      active: open.textContent.includes('Active now'),
      offline: open.textContent.includes('Offline'),
      words: ['Agent', 'Paused', 'Stopped', 'Over budget'].filter((word) => [...open.querySelectorAll('span')].some((span: any) => span.textContent.trim() === word)),
    };
    open.querySelector('button').click();
    return seen;
  };
  const agent = { square: true, dot: false, active: false, offline: false };
  assert.deepEqual(await facts('nadia', 'Nadia'), { square: false, dot: true, active: true, offline: false, words: [] });
  assert.deepEqual(await facts('paused', 'Fern'), { ...agent, words: ['Agent', 'Paused'] });
  assert.deepEqual(await facts('over', 'Flint'), { ...agent, words: ['Agent', 'Over budget'] });
  assert.deepEqual(await facts('defty', 'Defty'), { ...agent, words: ['Agent'] });
  assert.deepEqual(await facts('hook', 'Deploys'), { ...agent, square: false, words: [] });
});
