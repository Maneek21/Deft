/**
 * A "Queued for <agent>" note settles once the agent replies (170, piece 31),
 * in the real SpaceChat: the network, socket, session and message box are
 * replaced, and the agent's reply arrives as a socket `message:new`, with no
 * reload.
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

const QUEUED = 'Queued for Forge. Their runtime is offline; Deft will deliver this when it reconnects.';
const SETTLED = 'Delivered to Forge.';
const at = (minute: number) => new Date(Date.UTC(2026, 11, 16, 9, minute)).toISOString();
const row = (id: string, userId: string, name: string, kind: string, minute: number, content: string, metadata: object | null = null) => ({
  id, space_id: 'd1', user_id: userId, user_name: name, user_avatar: null, user_kind: kind, content, is_deleted: false, is_pinned: false,
  edited_at: null, created_at: at(minute), reactions: [], reply_count: 0, latest_reply_at: null, file_ids: [], files: [], parent_id: null, metadata,
});
const HISTORY = [
  row('ask', 'u-priya', 'Priya Shah', 'human', 0, 'Forge, please draft the launch note.'),
  row('note', 'u-defty', 'Defty', 'agent', 1, QUEUED, {
    kind: 'system_note', subtype: 'byoa_mention_received', agent_employee_id: 'e-forge', delivery_state: 'queued',
  }),
];
const REPLY = row('reply', 'u-forge', 'Forge', 'agent', 45, 'Here is the draft.', { is_agent_reply: true });
const human = (id: string, name: string) => ({ id, name, kind: 'human', email: `${id}@example.test`, avatar_url: null, role: 'member' });
const agent = (id: string, name: string) => ({ ...human(id, name), kind: 'agent' });

const ENTRY = `
import { createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { api } from '@/lib/api';
import { AuthContext, useAuth } from '@/lib/auth-context';
import { ChatContext } from '@/lib/chat-context';
import { SpaceChat } from ${file('src/components/space-chat.tsx')};
const { spaceType, members } = globalThis.__settled;
const token = 'h.' + btoa(JSON.stringify({ id: 'u-priya', org_id: 'org-1', sid: 'test' })) + '.s';
api.getAccessToken = () => token;
// The chat listens for live messages only with a session.
localStorage.setItem('deft-access-token', token);
const context = { spaces: [{ id: 'd1', name: 'Forge', type: spaceType, description: null, topic: null, is_default: false }], activeSpaceId: 'd1',
  setActiveSpaceId() {}, syncActiveSpaceIdFromUrl() {}, presence: new Map(), threadMessage: null, setThreadMessage() {}, unreadCounts: new Map(),
  mentionCounts: new Map(), markSpaceRead() {}, refreshSpaces() {}, orgMembers: members, openDmWith: async () => false, huddleBusy: false,
  huddleError: null, clearHuddleError() {}, activeHuddles: new Map() };
globalThis.__settled.root = createRoot(document.getElementById('root'));
globalThis.__settled.root.render(createElement(AuthContext.Provider, { value: useAuth() },
  createElement(ChatContext.Provider, { value: context }, createElement(SpaceChat, { spaceId: 'd1', spaceName: 'Forge', spaceType }))));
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

async function until(window: any, done: () => boolean, what: string, problems: string[]) {
  const started = Date.now();
  while (!done()) {
    assert.ok(Date.now() - started < 15_000, `${what}: ${window.document.body.textContent.slice(0, 600)}\n${problems.join('\n')}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

async function show(spaceType: string, members: object[]) {
  const window = new Window({ url: 'http://127.0.0.1/chat?space=d1', settings: { enableJavaScriptEvaluation: true, suppressInsecureJavaScriptEnvironmentWarning: true } });
  window.document.body.innerHTML = '<div id="root"></div>';
  window.__settled = { spaceType, members };
  window.__deftApiOverride = (_method: string, bare: string) => {
    if (bare === '/api/messages/d1') return { body: { messages: HISTORY, next_cursor: null } };
    if (bare === '/api/spaces/d1') return { body: { id: 'd1', name: 'Forge', type: spaceType } };
    if (bare === '/api/spaces/d1/members' || bare === '/api/members') return { body: members };
    if (bare === '/api/agent-employees') return { body: [] };
    return undefined;
  };
  const problems: string[] = [];
  window.addEventListener('error', (event: any) => problems.push(String(event.error?.stack ?? event.message).slice(0, 400)));
  window.console.error = (...args: unknown[]) => { problems.push(args.map(String).join(' ').slice(0, 400)); };
  window.console.timeStamp = () => {};
  window.eval(code);
  open.push(async () => { window.__settled.root?.unmount(); await window.happyDOM.close(); });
  // The history and the members have both been read.
  await until(window, () => window.document.body.textContent.includes(QUEUED)
    && (window.__deftApiCalls ?? []).some((call: { path: string }) => call.path === '/api/spaces/d1/members'), 'the queued note', problems);
  await new Promise((resolve) => setTimeout(resolve, 100));
  return { window, document: window.document, problems };
}

const notePill = (document: any) => document.querySelector('[data-message-id="note"] span.inline-block');

test('a one-to-one agent DM: the queued note settles when the agent replies over the socket', async () => {
  const { window, document, problems } = await show('dm', [human('u-priya', 'Priya Shah'), agent('u-forge', 'Forge')]);
  // Before any reply: the server's words, unchanged.
  assert.equal(notePill(document).textContent.trim(), QUEUED);
  assert.equal(notePill(document).getAttribute('data-agent-note'), null);

  window.__deftDeliver('message:new', REPLY);
  await until(window, () => notePill(document)?.getAttribute('data-agent-note') === 'settled', 'the note settles', problems);
  assert.equal(notePill(document).textContent.trim(), SETTLED);
  assert.ok(!document.body.textContent.includes(QUEUED), 'the queued words are gone');
  // In its own place: still between the ask and the reply.
  const order = [...document.querySelectorAll('[data-message-id]')].map((element: any) => element.getAttribute('data-message-id'));
  assert.deepEqual(order, ['ask', 'note', 'reply']);
  // Muted, with no fill.
  const style = notePill(document).getAttribute('style') ?? '';
  assert.match(style, /color: ?var\(--outline\)/);
  assert.match(style, /background-color: ?transparent/);
  assert.equal(problems.length, 0, problems.join('\n'));
});

test('a channel keeps the queued note after the agent replies', async () => {
  const members = [human('u-priya', 'Priya Shah'), agent('u-forge', 'Forge')];
  const { window, document, problems } = await show('public', members);
  window.__deftDeliver('message:new', REPLY);
  await until(window, () => document.querySelector('[data-message-id="reply"]') !== null, 'the reply shows', problems);
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(notePill(document).textContent.trim(), QUEUED);
  assert.equal(notePill(document).getAttribute('data-agent-note'), null);
  assert.equal(problems.length, 0, problems.join('\n'));
});
