import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// The real app layout as one script, with the network, socket and sign-in replaced by the stand-ins beside this file.
// ui-tests/frame-layout-mounted.test.ts measures it in a browser; ui-tests/frame-behaviour.test.ts runs it without one.
const web = fileURLToPath(new URL('../..', import.meta.url));
const { build } = createRequire(path.join(web, 'package.json'))('esbuild');

export const ORIGIN = 'http://127.0.0.1';
const STUBS: Record<string, string> = {
  'next/link': "import { createElement } from 'react'; export default function Link({ href, children, prefetch, onClick, ...rest }) { return createElement('a', { href, onClick: (e) => { onClick?.(e); e.preventDefault(); }, ...rest }, children); }",
  'next/image': "import { createElement } from 'react'; export default function Image({ src, alt, priority, fill, ...rest }) { return createElement('img', { src: typeof src === 'string' ? src : '', alt, ...rest }); }",
  'simple-peer': 'export default class Peer {}',
};
const ENTRY = `import { createElement, startTransition, use, useContext } from 'react';
import { createRoot } from 'react-dom/client';
import { SWRConfig } from 'swr';
import { setActiveSessionCacheScope } from '@/lib/session-cache';
import { keepOnlyChatDraftsFor } from '@/lib/chat-drafts';
import { useSetPageContext } from '@/components/app-header-context';
import { ChatContext, useChatContext } from '@/lib/chat-context';
import { visitRoomHistory } from '@/lib/room-history-cache';
import { AIProviderBanner } from '@/components/ai-provider-banner';
import * as boards from '@/lib/task-board-memory';
import AppLayout from ${JSON.stringify(path.join(web, 'src/app/(app)/layout.tsx'))};
setActiveSessionCacheScope('mounted-session');
// The rooms kept to be shown at once: what one holds, and keeping one.
window.__deftKept = (id) => visitRoomHistory('mounted-session', id).kept.length;
window.__deftKeep = (id) => visitRoomHistory('mounted-session', id).keep([{ id: 'm-' + id, space_id: id }]);
window.__deftBoards = boards;
keepOnlyChatDraftsFor({ orgId: 'org-1', userId: 'u-priya' }); // as the sign-in does once /me confirms the person
localStorage.setItem('deft-access-token', window.__deftAccessToken ?? 'mounted-test-token');
function Page({ until }) {
  if (until) use(until);
  window.__deftNoAccessNotice = useContext(ChatContext).accessLostSpaceId; // the chat page says so for this room
  window.__deftKnownPeople = useChatContext().orgMembers;
  useSetPageContext(window.__deftTestContext ? createElement('span', null, window.__deftTestContext) : null, []);
  return createElement('div', { id: 'page', style: { height: '100%' } }, 'The page', window.__deftTestData.aiNote ? createElement(AIProviderBanner) : null);
}
const root = createRoot(document.getElementById('root'));
const show = (until, elsewhere) => root.render(createElement(SWRConfig, { value: { dedupingInterval: 0 } }, createElement(AppLayout, null, elsewhere ? null : createElement(Page, { until }))));
show();
// Another page in place of this one, and this one again.
window.__deftElsewhere = (elsewhere) => show(undefined, elsewhere);
// As Next.js changes pages: React renders the next one, and the last one stays on screen until the promise is kept.
window.__deftNextPage = (until) => startTransition(() => show(until));`;

export const PEOPLE = [{ id: 'u-priya', name: 'Priya Shah', kind: 'human', avatar_url: null }, ...Array.from({ length: 14 }, (_, i) => ({ id: `u-${i}`, name: `Person ${String(i).padStart(2, '0')}`, kind: 'human', avatar_url: null }))];
export const SPACES = [
  { id: 'space-a', name: 'general', type: 'public' },
  { id: 'space-b', name: 'design', type: 'private' },
  ...PEOPLE.slice(1).map((person) => ({ id: `dm-${person.id}`, name: person.name, type: 'dm', member_ids: ['u-priya', person.id] })),
].map((space) => ({ description: null, topic: null, is_default: false, is_archived: false, ...space }));
/** A bell with `count` things in it: every third an approval, the rest rows with a place to go. */
export const bellItems = (count: number, title = 'A task was handed to you') => Array.from({ length: count }, (_, i) => ({
  id: `item-${i}`, org_id: 'org-1', user_id: 'u-priya', kind: i % 3 === 1 ? 'approval' : 'task_assigned', lane: 'needs_you', priority: 'normal', state: 'open_unseen',
  source_type: 'task', source_id: `source-${i}`, title: `${title} ${i}`, body: null, link: `/tasks?task=DEF-${i}`, metadata: {}, last_event_at: '2026-12-14T10:00:00.000Z',
  event_count: 1, snoozed_until: null, created_at: '2026-12-14T10:00:00.000Z',
  approval: i % 3 === 1 ? {
    id: `action-${i}`, action: 'app_run_invoke', params: { run_id: `run-${i}`, run_state: 'pending_approval' }, approval_tier: 'quick', approval_status: 'pending', result: null, error: null,
    agent_employee_id: null, employee_name: null, employee_slug: null, employee_avatar: null, has_receipt: false, proposer: 'defty', source: 'app_run', review_level: 'card', connected_tool: false, content_withheld: false, content_redacted: false, target: null,
    viewer_can_approve: true, viewer_can_reject: true,
  } : null,
}));
/**
 * What the server answers, as a script for the page. It reads window.__deftTestData ({ spaces, people, unread?, items?,
 * unseen?, agents?, aiNote?, search?, fail?, hold? }) on each request, and changes it as the real one would. `fail` holds,
 * by address, an HTTP status, or 'network-error' for a server that cannot be reached; `hold` a promise that one answer
 * waits for.
 */
export const SERVER = `(() => { return (method, bare) => {
  const data = window.__deftTestData;
  const items = data.items || [];
  const held = data.hold && data.hold[bare];
  if (held) { delete data.hold[bare]; return held.then(() => ({ body: {} })); }
  const failing = data.fail && data.fail[bare];
  if (failing) return failing === 'network-error' ? failing : { status: failing, body: { error: 'No', code: 'NO' } };
  const change = /^\\/api\\/attention\\/([^/]+)\\/(seen|acknowledge|resolve|snooze)$/.exec(bare);
  if (method === 'POST' && bare === '/api/attention/mark-all-seen') { data.unseen = 0; data.items = items.map((item) => Object.assign({}, item, { state: 'open_seen' })); return { body: {} }; }
  if (method === 'POST' && change) {
    const gone = change[2] === 'resolve' || change[2] === 'snooze';
    data.items = gone ? items.filter((item) => item.id !== change[1]) : items.map((item) => item.id === change[1] ? Object.assign({}, item, { state: change[2] === 'seen' ? 'open_seen' : 'acknowledged' }) : item);
    return { body: {} };
  }
  if (method === 'POST' && /^\\/api\\/agent\\/actions\\/[^/]+\\/(approve|reject)$/.test(bare)) {
    data.items = items.filter((item) => !item.approval || item.approval.id !== bare.split('/')[4]);
    return { body: { status: 'approved' } };
  }
  if (method !== 'GET') return { body: {} };
  if (bare === '/api/spaces') return { body: data.spaces };
  if (bare === '/api/spaces/unread') return { body: data.unread || [] };
  if (bare === '/api/search') return { body: data.search || {} };
  if (bare === '/api/members') return { body: data.people };
  if (bare === '/api/agent-employees') return { body: data.agents || [] };
  if (bare === '/api/attention') return { body: { session_scope: 'mounted-session', items, counts: { needs_you: { count: items.length || 3, unseen: data.unseen === undefined ? 3 : data.unseen }, updates: { count: 0, unseen: 0 } }, next_cursor: null } };
  if (bare === '/api/drives') return { body: { drives: [] } };
  if (bare === '/api/auth/onboarding') return { body: { completed: true } };
  if (bare === '/api/notifications') return { body: { notifications: [], unread_count: 0 } };
  if (bare === '/api/inbox') return { body: { items: [], unread_count: 0 } };
  if (bare === '/api/work-intents') return { body: { intents: [] } };
  if (bare.startsWith('/api/')) return { body: [] };
  return undefined; }; })()`;

/**
 * With the real sign-in, the frame reads the session from the page's storage and asks the page's network; a live
 * connection is a stand-in in window.__lines, the newest last. window.__chat() is what the pages get from the frame, and
 * __pictures what the frame held each time it was drawn, and for whom.
 */
const REAL_SIGN_IN = `import { createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { AuthProvider, useAuth } from '@/lib/auth-context';
import { useChatContext } from '@/lib/chat-context';
import AppLayout from ${JSON.stringify(path.join(web, 'src/app/(app)/layout.tsx'))};
window.__pictures = [];
function Page() {
  const chat = useChatContext();
  const auth = useAuth();
  const person = auth.user.id;
  window.__chat = () => chat;
  window.__checkSignIn = () => auth.refreshUser();
  const { spaces, presence, threadMessage, unreadCounts, mentionCounts, orgMembers } = chat;
  window.__pictures.push({ person, kept: JSON.stringify([spaces, [...presence], threadMessage, [...unreadCounts], [...mentionCounts], orgMembers]) });
  return createElement('div', { id: 'page' }, 'The page', createElement('textarea', { id: 'half' }));
}
createRoot(document.getElementById('root')).render(createElement(AuthProvider, null, createElement(AppLayout, null, createElement(Page))));`;
const LINE = `window.__lines = [];
export function io() {
  const heard = new Map();
  const line = {
    connected: false, active: true, sent: [],
    on(event, run) { heard.set(event, [...(heard.get(event) ?? []), run]); return line; },
    off(event, run) { heard.set(event, run ? (heard.get(event) ?? []).filter((one) => one !== run) : []); return line; },
    emit(event, ...rest) { line.sent.push([event, ...rest]); for (const one of rest) if (typeof one === 'function') queueMicrotask(() => one()); return line; },
    timeout() { return line; },
    connect() { line.active = true; setTimeout(() => line.active && !line.connected && line.deliver('connect'), 0); return line; },
    disconnect() { const was = line.connected; line.active = false; if (was) line.deliver('disconnect', 'io client disconnect'); return line; },
    deliver(event, payload) {
      if (event === 'connect') line.connected = true;
      if (event === 'disconnect') line.connected = false;
      for (const run of [...(heard.get(event) ?? [])]) run(payload);
    },
  };
  window.__lines.push(line);
  return line.connect();
}`;

/** The script to run in a page that has a #root. `page` is a page's file under src/app, in place of the empty one. */
export async function frameScript(page?: string, { signIn = 'stand-in' }: { signIn?: 'stand-in' | 'real' } = {}): Promise<string> {
  const real = signIn === 'real';
  const entry = real ? REAL_SIGN_IN : page ? `import RealPage from ${JSON.stringify(path.join(web, 'src/app', page))};\n${ENTRY.replace('createElement(Page, ', 'createElement(RealPage, ')}` : ENTRY;
  const result = await build({
    stdin: { contents: entry, resolveDir: web, loader: 'tsx' },
    bundle: true, write: false, platform: 'browser', format: 'iife', logLevel: 'silent', jsx: 'automatic', loader: { '.css': 'empty' },
    banner: { js: 'var process = { env: { NODE_ENV: "test" } }; window.__deftLiveUser = true;' },
    define: { 'process.env.NODE_ENV': '"test"', 'process.env.NEXT_PUBLIC_API_URL': JSON.stringify(ORIGIN), ...(real && { 'process.env.NEXT_PUBLIC_FEATURE_HUDDLES': '"true"' }) },
    alias: {
      'next/navigation': path.join(web, 'test/mounted/next-navigation.tsx'),
      ...(!real && {
        '@/lib/api': path.join(web, 'test/mounted/deft-api.ts'),
        '@/lib/socket': path.join(web, 'test/mounted/deft-socket.ts'),
        '@/lib/auth-context': path.join(web, 'test/mounted/deft-auth.tsx'),
      }),
      '@': path.join(web, 'src'),
    },
    plugins: [{ name: 'next-stubs', setup(b: any) {
      b.onResolve({ filter: /^(next\/(link|image)|simple-peer)$/ }, (args: any) => ({ path: args.path, namespace: 'next-stub' }));
      if (real) b.onResolve({ filter: /^socket\.io-client$/ }, (args: any) => ({ path: args.path, namespace: 'next-stub' }));
      b.onLoad({ filter: /.*/, namespace: 'next-stub' }, (args: any) => ({ contents: args.path === 'socket.io-client' ? LINE : STUBS[args.path], loader: 'js', resolveDir: web }));
    } }],
  });
  return result.outputFiles[0].text;
}
