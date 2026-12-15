import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { appHtml, appStyles } from '../../test/mounted/app-styles';

// QA pass on 170 (piece 22a) in a browser: a guest's Knowledge offers no write on company pages (Q14), in the
// chat's Knowledge panel too, Settings · People never keeps someone in the pane whom the filter hides (Q11), a
// room's approval lists are never stale after an approval event and never read inside a Retry-After (Q06), and
// Home's count of what waits follows Notifications (Q17).
const web = fileURLToPath(new URL('../..', import.meta.url));
const require = createRequire(path.join(web, 'package.json'));
const { chromium } = require('playwright');
const { build } = require('esbuild');
const ORIGIN = 'http://127.0.0.1';

const NEXT_STUBS: Record<string, string> = {
  'next/navigation': 'export const usePathname = () => window.location.pathname; export const useSearchParams = () => new URLSearchParams(window.location.search); export const useParams = () => ({}); export const useRouter = () => ({ push() {}, replace() {}, refresh() {}, back() {}, prefetch() {} });',
  'next/link': "import { createElement } from 'react'; export default function Link({ href, children, prefetch, ...rest }) { return createElement('a', { href, ...rest }, children); }",
  'next/image': "import { createElement } from 'react'; export default function Image({ priority, ...rest }) { return createElement('img', rest); }",
};
const nextStubs = {
  name: 'next-stubs',
  setup(b: any) {
    b.onResolve({ filter: /^next\/(navigation|link|image)$/ }, (args: any) => ({ path: args.path, namespace: 'next-stub' }));
    b.onLoad({ filter: /.*/, namespace: 'next-stub' }, (args: any) => ({ contents: NEXT_STUBS[args.path], loader: 'js', resolveDir: web }));
  },
};

const KNOWLEDGE = `
import React from 'react';
import { createRoot } from 'react-dom/client';
import KnowledgePage from './src/app/(app)/knowledge/page';
createRoot(document.getElementById('root')).render(<div style={{ height: '100vh', display: 'flex', flexDirection: 'column' }}><KnowledgePage/></div>);`;

const MEMBERS_PAGE = `
import { createElement } from 'react';
import { createRoot } from 'react-dom/client';
import MembersPage from './src/app/(app)/settings/members/page';
import { AuthProvider } from './src/lib/auth-context';
createRoot(document.getElementById('root')).render(createElement(AuthProvider, null, createElement(MembersPage)));`;

const PANEL = `
import React from 'react';
import { createRoot } from 'react-dom/client';
import { KnowledgePanel } from './src/components/knowledge-panel';
localStorage.setItem('deft-access-token', 'mounted-test-token');
createRoot(document.getElementById('root')).render(<div style={{ height: '100vh', display: 'flex' }}><KnowledgePanel spaceId="s1" onClose={() => {}} /></div>);`;

// The rooms' own hooks over the real SWR cache: one room on screen at a time, as a DM switch does, and the
// layout's listener that reaches every room read before.
const ROOMS = `
import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { useRoomPendingApprovals, useRoomReceipts } from './src/hooks/use-room-receipts';
import { useRoomApprovalsInvalidation } from './src/hooks/use-room-pending-approvals-refresh';
import { usePendingApprovals } from './src/hooks/use-pending-approvals';
import { useRetainedApprovalFailures } from './src/hooks/use-retained-approval-failures';
import { setActiveSessionCacheScope } from './src/lib/session-cache';
setActiveSessionCacheScope('mounted-session');
localStorage.setItem('deft-access-token', 'mounted-test-token');
function Room({ spaceId }) {
  const { data, error } = useRoomPendingApprovals(spaceId);
  useRoomReceipts(spaceId);
  const ids = data ? Object.values(data).flat().map((action) => action.id).join(',') || 'none' : 'loading';
  return <p data-room={spaceId}>{error ? 'failed ' + ids : ids}</p>;
}
// Home's queue (its hero, Needs you and agent card read it) and a decision made from the bell.
function Queue() {
  const { count, isLoading } = usePendingApprovals();
  const { decide } = useRetainedApprovalFailures();
  window.__decide = (id) => decide('bell', { id, action: 'create_task', params: {}, status: 'pending' }, 'approve');
  return <p data-queue>{isLoading ? 'loading' : count + ' waiting'}</p>;
}
function App() {
  const [room, setRoom] = useState('a');
  window.__room = setRoom;
  useRoomApprovalsInvalidation('u-priya');
  return <><Room spaceId={room} /><Queue /></>;
}
createRoot(document.getElementById('root')).render(<App />);`;

// Notifications' own list and the bell's count, side by side.
const COUNTS = `
import React from 'react';
import { createRoot } from 'react-dom/client';
import { useAttention } from './src/hooks/use-attention';
import { useInboxCount } from './src/hooks/use-inbox-count';
import { setActiveSessionCacheScope } from './src/lib/session-cache';
setActiveSessionCacheScope('mounted-session');
localStorage.setItem('deft-access-token', 'mounted-test-token');
function Lane() {
  const lane = useAttention({ lane: 'needs_you' });
  window.__lane = lane;
  return <p data-lane>{lane.items.length + ' listed'}</p>;
}
function Bell() {
  const { count, open } = useInboxCount();
  return <p data-bell>{'unseen ' + count + ' open ' + open}</p>;
}
createRoot(document.getElementById('root')).render(<><Lane /><Bell /></>);`;

let css = '';
let knowledgeJs = '';
let membersJs = '';
let panelJs = '';
let roomsJs = '';
let countsJs = '';
let browser: any;
before(async () => {
  css = await appStyles(['src/app/(app)/knowledge', 'src/app/(app)/settings/members', 'src/components/wiki-marks.tsx', 'src/components/wiki-filters.tsx', 'src/components/page-header.tsx']);
  const common = {
    bundle: true, write: false, platform: 'browser', format: 'iife', jsx: 'automatic',
    banner: { js: 'var process = { env: {} };' }, loader: { '.css': 'empty' },
    define: { 'process.env.NODE_ENV': '"test"', 'process.env.NEXT_PUBLIC_API_URL': JSON.stringify(ORIGIN) },
  };
  knowledgeJs = (await build({
    ...common,
    stdin: { resolveDir: web, loader: 'tsx', contents: KNOWLEDGE },
    alias: {
      '@/lib/auth-context': path.join(web, 'test/mounted/deft-auth.tsx'),
      '@/lib/socket': path.join(web, 'test/mounted/deft-socket.ts'),
      'next/navigation': path.join(web, 'test/mounted/next-navigation.tsx'),
      '@': path.join(web, 'src'),
    },
  })).outputFiles[0].text;
  membersJs = (await build({
    ...common,
    stdin: { resolveDir: web, loader: 'tsx', contents: MEMBERS_PAGE },
    alias: { '@': path.join(web, 'src') },
    plugins: [nextStubs],
  })).outputFiles[0].text;
  const standIns = {
    '@/lib/auth-context': path.join(web, 'test/mounted/deft-auth.tsx'),
    '@/lib/socket': path.join(web, 'test/mounted/deft-socket.ts'),
    '@': path.join(web, 'src'),
  };
  const bundle = async (contents: string) => (await build({
    ...common, stdin: { resolveDir: web, loader: 'tsx', contents }, alias: standIns, plugins: [nextStubs],
  })).outputFiles[0].text;
  [panelJs, roomsJs, countsJs] = await Promise.all([bundle(PANEL), bundle(ROOMS), bundle(COUNTS)]);
  browser = await chromium.launch({ headless: true, ...(process.env.DEFT_TEST_BROWSER_EXECUTABLE ? { executablePath: process.env.DEFT_TEST_BROWSER_EXECUTABLE } : {}) });
});
after(async () => { await browser?.close(); });

// ───── Q14: a guest's Knowledge ─────

const page = (i: number, type: string, scope: 'org' | 'user', title: string) => ({
  id: `w${i}`, type, scope, title, slug: `page-${i}`, summary: 'What the team agreed.', confidence: 0.9, tags: [], version: 1,
  space_id: null, created_via: 'manual', created_at: '2026-12-01T09:00:00Z', updated_at: '2026-12-12T09:00:00Z', link_count: 0,
});
const PAGES = [page(0, 'decision', 'org', 'Pricing principles'), page(1, 'decision', 'user', 'My own call'), page(2, 'concept', 'org', 'Beacon architecture')];

async function openKnowledge(t: any, role: 'guest' | 'member') {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  t.after(() => context.close());
  const tab = await context.newPage();
  tab.setDefaultTimeout(8000);
  const errors: string[] = [];
  tab.on('pageerror', (e: Error) => errors.push(e.message));
  // The stand-in's person, with this role, before the page's script runs.
  await tab.addInitScript((who: string) => { (window as any).__deftTestUser = { role: who }; }, role);
  await tab.route('**/*', async (request: any) => {
    const url = new URL(request.request().url());
    if (url.origin !== ORIGIN) return request.abort();
    if (url.pathname === '/bundle.js') return request.fulfill({ contentType: 'text/javascript', body: knowledgeJs });
    if (!url.pathname.startsWith('/api/')) return request.fulfill({ contentType: 'text/html', body: appHtml({ theme: 'light', css }).replace('</body>', '<script src="/bundle.js"></script></body>') });
    const json = (body: unknown) => request.fulfill({ contentType: 'application/json', body: JSON.stringify(body) });
    if (url.pathname === '/api/wiki') return json({ pages: PAGES, total: PAGES.length });
    const detail = /^\/api\/wiki\/(page-\d)$/.exec(url.pathname);
    if (detail) return json({ ...PAGES.find((p) => p.slug === detail[1]), content: 'The page body.', linked_pages: [], backlinks: [], citations: [] });
    if (url.pathname === '/api/native-mentions/backlinks') return json({ backlinks: [], limited: false });
    return json([]);
  });
  // Pages, by name: with the map as Knowledge's first view (piece 18) the list is not read until asked for.
  await tab.goto(`${ORIGIN}/knowledge?view=pages`);
  await tab.getByText('Beacon architecture').waitFor();
  return { tab, errors };
}

const rowOf = (tab: any, title: string) => tab.locator('[data-wiki-row]').filter({ hasText: title });

test('Q14: a guest sees no Reverse on a company decision, and keeps it on their own', async (t) => {
  const { tab, errors } = await openKnowledge(t, 'guest');
  assert.equal(await rowOf(tab, 'Pricing principles').getByRole('button', { name: /Reverse|Re-activate/ }).count(), 0);
  assert.equal(await rowOf(tab, 'My own call').getByRole('button', { name: /Reverse|Re-activate/ }).count(), 1);
  assert.deepEqual(errors, []);
});

test('Q14: a guest opening a company page sees no Edit or Delete', async (t) => {
  const { tab, errors } = await openKnowledge(t, 'guest');
  await rowOf(tab, 'Beacon architecture').getByRole('button').first().click();
  await tab.getByText('The page body.').waitFor();
  assert.equal(await tab.getByRole('button', { name: 'Edit', exact: true }).count(), 0);
  assert.equal(await tab.getByRole('button', { name: 'Delete', exact: true }).count(), 0);
  assert.deepEqual(errors, []);
});

test('Q14: a guest\'s New page starts in their own scope and offers no Org; a member\'s starts in Org', async (t) => {
  const guest = await openKnowledge(t, 'guest');
  await guest.tab.getByRole('button', { name: 'New', exact: true }).click();
  const guestScopes = guest.tab.getByRole('group', { name: 'Scope' });
  await guestScopes.waitFor();
  // By the scope each pill stands for, not its words, which another piece renames.
  const scopesOf = (group: any) => group.getByRole('button').evaluateAll((pills: Element[]) => pills.map((pill) => pill.getAttribute('data-scope')));
  const pressed = (group: any, scope: string) => group.locator(`button[data-scope="${scope}"]`).getAttribute('aria-pressed');
  // No channel scope for anyone (round 2, point 10): the form cannot say which channel.
  assert.deepEqual(await scopesOf(guestScopes), ['user']);
  assert.equal(await pressed(guestScopes, 'user'), 'true');

  const member = await openKnowledge(t, 'member');
  await member.tab.getByRole('button', { name: 'New', exact: true }).click();
  const memberScopes = member.tab.getByRole('group', { name: 'Scope' });
  await memberScopes.waitFor();
  assert.deepEqual(await scopesOf(memberScopes), ['org', 'user']);
  assert.equal(await pressed(memberScopes, 'org'), 'true');
  assert.equal(await pressed(memberScopes, 'user'), 'false');
  // A member still has every action on a company page.
  await member.tab.keyboard.press('Escape');
  assert.equal(await rowOf(member.tab, 'Pricing principles').getByRole('button', { name: /Reverse/ }).count(), 1);
  assert.deepEqual([...guest.errors, ...member.errors], []);
});

// ───── Q11: Settings · People ─────

function token(claims: Record<string, string>): string {
  return `header.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.signature`;
}
const stats = { spaces: 0, assigned_tasks_open: 0, assigned_tasks_total: 0, led_projects: 0, wiki_pages: 0, active_mcp_tokens: 0, active_api_keys: 0, active_oauth_grants: 0 };
const person = (id: string, name: string, kind: 'human' | 'agent' = 'human') => ({
  id, name, email: kind === 'human' ? `${id}@example.test` : null, kind, avatar_url: null, title: null, profile_summary: null,
  expertise_tags: [], timezone: 'UTC', status_emoji: null, status_text: null, last_seen_at: null, email_verified: true,
  role: 'member', owner_only: false, is_active: true, joined_at: null, lifecycle_status: 'active', pending_invite_id: null, pending_invite_expires_at: null,
  stats,
  agent: kind === 'agent' ? { id: `emp-${id}`, name, role: 'project_manager', trust_level: 'standard', runtime_kind: 'custom', certification_status: null, is_active: true, unhealthy: false, last_mcp_call_at: null, last_heartbeat_at: null } : null,
});

test('Q11: a filter that hides the selected person clears the pane or moves it to the first match, never keeps their actions', async (t) => {
  const MEMBERS = [person('aria', 'Aria Stone'), person('kai', 'Kai Moss'), person('scout', 'Scout', 'agent')];
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  t.after(() => context.close());
  const tab = await context.newPage();
  tab.setDefaultTimeout(8000);
  const errors: string[] = [];
  tab.on('pageerror', (e: Error) => errors.push(e.message));
  await tab.route('**/*', async (route: any) => {
    const url = new URL(route.request().url());
    const json = (body: unknown) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
    if (url.origin !== ORIGIN) return route.abort();
    if (url.pathname === '/settings/members') return route.fulfill({ contentType: 'text/html', body: appHtml({ theme: 'light', css }) });
    if (url.pathname === '/api/auth/me') return json({ user: { id: 'viewer', name: 'Viewer', email: 'viewer@example.test', timezone: 'UTC', role: 'owner' }, org: { id: 'org', name: 'Org', slug: 'org' } });
    if (url.pathname === '/api/members/directory') return json({ members: MEMBERS, invites: [], summary: { active: 3, pending: 0, inactive: 0, agents: 1 } });
    if (url.pathname === '/api/members/seats') return json({ hosted: false });
    const detail = /^\/api\/members\/([^/]+)\/detail$/.exec(url.pathname);
    if (detail) return json({ member: MEMBERS.find((m) => m.id === detail[1]), spaces: [], open_tasks: [], led_projects: [], pending_invites: [], mcp_tokens: [], oauth_grants: [] });
    return json([]);
  });
  await tab.goto(`${ORIGIN}/settings/members`);
  await tab.evaluate((access: string) => {
    localStorage.setItem('deft-access-token', access);
    localStorage.setItem('deft-refresh-token', access);
  }, token({ id: 'viewer', org_id: 'org', sid: 'session', jti: 'v1' }));
  await tab.addScriptTag({ content: membersJs });

  const paneName = () => tab.evaluate(() => document.querySelector('aside h3')?.textContent?.trim() ?? null);
  const paneHas = (label: string) => tab.locator('aside').getByRole('button', { name: label, exact: true }).count();
  await tab.waitForFunction(() => document.querySelector('aside h3')?.textContent?.trim() === 'Aria Stone');
  await tab.locator('aside').getByRole('button', { name: 'Recovery link', exact: true }).waitFor();

  // Agents: Aria is not listed, so the pane moves to the first agent.
  await tab.getByRole('button', { name: 'Agents', exact: true }).click();
  await tab.waitForFunction(() => document.querySelector('aside h3')?.textContent?.trim() === 'Scout');

  // Back to Aria, then a filter with no match at all: the pane clears, no Recovery link or Remove for anybody.
  await tab.getByRole('button', { name: 'All', exact: true }).click();
  await tab.getByRole('button', { name: /Aria Stone/ }).first().click();
  await tab.waitForFunction(() => document.querySelector('aside h3')?.textContent?.trim() === 'Aria Stone');
  for (const empty of ['Pending', 'Inactive']) {
    await tab.getByRole('button', { name: empty, exact: true }).click();
    await tab.locator('aside').getByText('No one to show for this filter.').waitFor();
    assert.equal(await paneName(), null, `${empty}: nobody in the pane`);
    assert.equal(await paneHas('Recovery link'), 0, `${empty}: no Recovery link`);
    assert.equal(await paneHas('Remove'), 0, `${empty}: no Remove`);
  }
  assert.deepEqual(errors, []);
});

// ───── Round 2, point 16: the chat's Knowledge panel ─────

const entry = (id: string, scope: 'org' | 'user', title: string) => ({
  id, type: 'decision', title, content: 'What the team agreed.', metadata: {}, source_message_id: null, source_space_id: null,
  created_by: 'u1', created_at: '2026-12-01T09:00:00Z', updated_at: '2026-12-01T09:00:00Z', author_name: 'Ada', author_avatar: null,
  slug: `${id}-slug`, scope, space_id: 's1',
});

async function openPanel(t: any, role: 'guest' | 'member') {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  t.after(() => context.close());
  const tab = await context.newPage();
  tab.setDefaultTimeout(8000);
  const errors: string[] = [];
  tab.on('pageerror', (e: Error) => errors.push(e.message));
  await tab.addInitScript((who: string) => { (window as any).__deftTestUser = { role: who }; }, role);
  await tab.route('**/*', async (request: any) => {
    const url = new URL(request.request().url());
    if (url.origin !== ORIGIN) return request.abort();
    if (url.pathname === '/bundle.js') return request.fulfill({ contentType: 'text/javascript', body: panelJs });
    if (!url.pathname.startsWith('/api/')) return request.fulfill({ contentType: 'text/html', body: appHtml({ theme: 'light', css }).replace('</body>', '<script src="/bundle.js"></script></body>') });
    const body = url.pathname === '/api/spaces/s1/knowledge'
      ? { entries: [entry('k1', 'org', 'Pricing principles'), entry('k2', 'user', 'My own call')] } : [];
    return request.fulfill({ contentType: 'application/json', body: JSON.stringify(body) });
  });
  await tab.goto(`${ORIGIN}/chat`);
  await tab.getByText('Pricing principles').waitFor();
  return { tab, errors };
}

test('round 2, point 16: in the chat\'s Knowledge panel a guest has no Edit or Delete on a company entry, and keeps them on their own', async (t) => {
  const actions = async (tab: any, title: string) => {
    await tab.getByRole('button', { name: new RegExp(title) }).click();
    await tab.getByRole('link', { name: /View in Wiki/ }).waitFor();
    const found = [await tab.getByRole('button', { name: 'Edit', exact: true }).count(), await tab.getByRole('button', { name: 'Delete', exact: true }).count()];
    await tab.getByRole('button', { name: new RegExp(title) }).click();
    return found;
  };
  const guest = await openPanel(t, 'guest');
  assert.deepEqual(await actions(guest.tab, 'Pricing principles'), [0, 0]);
  assert.deepEqual(await actions(guest.tab, 'My own call'), [1, 1]);
  const member = await openPanel(t, 'member');
  assert.deepEqual(await actions(member.tab, 'Pricing principles'), [1, 1]);
  assert.deepEqual([...guest.errors, ...member.errors], []);
});

// ───── Q06, round 2 (points 1, 2 and 13): a room's approval lists over the real SWR cache ─────

type RoomServer = {
  pending: Record<string, string[]>; reads: string[]; limited: Record<string, number>; queue: string[];
  /** Lists whose answer waits until `release` is called, and the requests the page gave up (a switch cancels them). */
  hold: Set<string>; release: () => void; aborted: string[];
};

async function openRooms(t: any, first: Record<string, string[]> = {}) {
  const context = await browser.newContext({ viewport: { width: 900, height: 600 } });
  t.after(() => context.close());
  const tab = await context.newPage();
  tab.setDefaultTimeout(8000);
  const errors: string[] = [];
  tab.on('pageerror', (e: Error) => errors.push(e.message));
  const held: Array<() => void> = [];
  const server: RoomServer = {
    pending: { a: [], b: [], c: [], ...first }, reads: [], limited: {}, queue: [],
    hold: new Set(), release: () => held.splice(0).forEach((run) => run()), aborted: [],
  };
  tab.on('requestfailed', (request: any) => {
    const url = new URL(request.url());
    const list = /^\/api\/agent\/actions\/(pending|settled)-by-space$/.exec(url.pathname);
    if (list) server.aborted.push(`${list[1]} ${url.searchParams.get('space_id')}`);
  });
  await tab.route('**/*', async (request: any) => {
    const url = new URL(request.request().url());
    if (url.origin !== ORIGIN) return request.abort();
    if (url.pathname === '/bundle.js') return request.fulfill({ contentType: 'text/javascript', body: roomsJs });
    if (!url.pathname.startsWith('/api/')) return request.fulfill({ contentType: 'text/html', body: appHtml({ theme: 'light', css }).replace('</body>', '<script src="/bundle.js"></script></body>') });
    const list = /^\/api\/agent\/actions\/(pending|settled)-by-space$/.exec(url.pathname);
    if (list) {
      const room = url.searchParams.get('space_id')!;
      server.reads.push(`${list[1]} ${room}`);
      const wait = server.limited[`${list[1]} ${room}`];
      if (wait) {
        delete server.limited[`${list[1]} ${room}`];
        return request.fulfill({ status: 429, contentType: 'application/json', headers: { 'Retry-After': String(wait) }, body: JSON.stringify({ error: 'Too many requests', code: 'RATE_LIMITED' }) });
      }
      // A held answer: the request has reached the server and waits, as a slow server's would.
      if (server.hold.has(`${list[1]} ${room}`)) await new Promise<void>((resolve) => { held.push(resolve); });
      const rows = list[1] === 'pending' ? (server.pending[room] ?? []).map((id) => ({ id, action: 'create_task', params: { title: id }, approval_status: 'pending', message_id: `m-${id}` })) : [];
      // The page may have given the request up meanwhile (a switch): nothing to answer then.
      return request.fulfill({ contentType: 'application/json', body: JSON.stringify(rows) }).catch(() => undefined);
    }
    if (url.pathname === '/api/agent/actions/pending') {
      server.reads.push('queue');
      return request.fulfill({ contentType: 'application/json', body: JSON.stringify(server.queue.map((id) => ({ id }))) });
    }
    const decided = /^\/api\/agent\/actions\/([^/]+)\/approve$/.exec(url.pathname);
    if (decided && request.request().method() === 'POST') {
      server.queue = server.queue.filter((id) => id !== decodeURIComponent(decided[1]!));
      return request.fulfill({ contentType: 'application/json', body: JSON.stringify({ id: decided[1], status: 'approved', approval_status: 'approved' }) });
    }
    return request.fulfill({ contentType: 'application/json', body: '[]' });
  });
  await tab.goto(`${ORIGIN}/chat`);
  const shows = (room: string, text: string) => tab.locator(`[data-room="${room}"]`).filter({ hasText: new RegExp(`^${text}$`) }).waitFor({ timeout: 4000 });
  const go = (room: string) => tab.evaluate((r: string) => (window as any).__room(r), room);
  const event = (name: string) => tab.evaluate((e: string) => (window as any).__deftDeliver(e, { source_type: 'agent_action' }), name);
  await shows('a', server.pending.a!.join(',') || 'none');
  return { tab, server, errors, shows, go, event };
}

test('Q06: an approval raised in a room left a moment ago is there on return, without waiting for the poll', async (t) => {
  const { tab, server, errors, shows, go, event } = await openRooms(t);
  await go('b');
  await shows('b', 'none');
  // Scout raises an approval in A while B is on screen; the viewer's Inbox event arrives.
  server.pending.a = ['x'];
  await event('attention:new');
  await tab.waitForTimeout(1_200);
  // Back to A well inside the 20-second dedupe: read again, the card is there.
  await go('a');
  await shows('a', 'x');
  assert.deepEqual(errors, []);
});

test('Q06: an approval decided elsewhere is gone from a room seen a moment ago', async (t) => {
  const { tab, server, errors, shows, go, event } = await openRooms(t, { a: ['x'] });
  await go('b');
  await shows('b', 'none');
  // Approved in Notifications: the room's list no longer has it.
  server.pending.a = [];
  await event('attention:updated');
  await tab.waitForTimeout(1_200);
  await go('a');
  await shows('a', 'none');
  assert.deepEqual(errors, []);
});

// Every text a room shows, kept by the page, so a failure shown for a moment is not missed. A script as text: tsx
// names the functions it compiles with a helper the page lacks.
const watchRoomTexts = (tab: any) => tab.evaluate(`
  window.__roomTexts = [];
  new MutationObserver(() => document.querySelectorAll('[data-room]').forEach((p) => window.__roomTexts.push(p.dataset.room + ' ' + p.textContent)))
    .observe(document.body, { subtree: true, childList: true, characterData: true });
`);
const roomTexts = (tab: any): Promise<string[]> => tab.evaluate('window.__roomTexts');

test('Q06: inside a Retry-After no list is read, whatever asks; then the room reads once and clears on its own', async (t) => {
  const { tab, server, errors, shows, go, event } = await openRooms(t);
  await watchRoomTexts(tab);
  server.pending.c = ['y'];
  server.limited['pending c'] = 3;
  await go('c');
  // Refused once: the read is tried again quietly after the Retry-After (170 retest), so no failure shows meanwhile.
  await shows('c', 'loading');
  await tab.waitForTimeout(300);
  const at = server.reads.length;
  // Inside the three seconds: back to A and to C again, a focus, an approval event.
  await go('a');
  await go('c');
  await tab.evaluate(() => window.dispatchEvent(new Event('focus')));
  await event('attention:updated');
  await tab.waitForTimeout(1_800);
  const rooms = (reads: string[]) => reads.filter((read) => read !== 'queue');
  assert.deepEqual(rooms(server.reads.slice(at)), [], 'no room list reached the server inside the Retry-After');
  // Then the room reads and the failure clears, with nobody pressing anything.
  await shows('c', 'y');
  await tab.waitForTimeout(1_500);
  const after = rooms(server.reads.slice(at));
  for (const key of new Set(after)) assert.equal(after.filter((read) => read === key).length, 1, `${key} read once: ${after.join(', ')}`);
  assert.ok(after.includes('pending c'));
  assert.deepEqual((await roomTexts(tab)).filter((text) => text.includes('failed')), [], 'no failure was ever shown');
  assert.deepEqual(errors, []);
});

test('Q06 (170 retest): a 429 whose quiet retry is refused too shows the failure; quick switches show none', async (t) => {
  const { tab, server, errors, shows, go } = await openRooms(t);
  await watchRoomTexts(tab);
  // Quick switches A → B → C → A, faster than a read answers: a read cancelled on the switch is never a failure.
  for (const room of ['b', 'c', 'a', 'b', 'a']) await go(room);
  await shows('a', 'none');
  await tab.waitForTimeout(500);
  assert.deepEqual((await roomTexts(tab)).filter((text) => text.includes('failed')), [], 'no failure from a switch');
  // A room not read before, refused, and refused again by its quiet retry: then, and only then, the failure shows.
  server.limited['pending d'] = 1;
  await go('d');
  await tab.waitForTimeout(400);
  assert.deepEqual(server.reads.filter((read) => read === 'pending d'), ['pending d'], 'refused once');
  assert.deepEqual((await roomTexts(tab)).filter((text) => text.includes('failed')), [], 'no failure after the first refusal');
  server.limited['pending d'] = 3;
  await shows('d', 'failed loading');
  assert.deepEqual(server.reads.filter((read) => read === 'pending d'), ['pending d', 'pending d'], 'one quiet retry, no more');
  assert.deepEqual(errors, []);
});

test('Q06 (round 2): switching away from two rooms whose reads are still out cancels both; back in one, its own card loads, nothing of the other', async (t) => {
  const { tab, server, errors, shows, go } = await openRooms(t, { b: ['card-b'], c: ['card-c'] });
  await watchRoomTexts(tab);
  const reached = (key: string) => (async () => {
    for (let n = 0; n < 80 && !server.reads.includes(key); n++) await tab.waitForTimeout(50);
    assert.ok(server.reads.includes(key), `${key} reached the server`);
  })();
  // A slow server: B's and C's pending lists are answered only when the test says.
  server.hold.add('pending b');
  server.hold.add('pending c');
  await go('b');
  await reached('pending b');
  await go('c');
  await reached('pending c');
  // On to A while both are still out.
  await go('a');
  await shows('a', 'none');
  for (let n = 0; n < 40 && server.aborted.filter((key) => key.startsWith('pending ')).length < 2; n++) await tab.waitForTimeout(50);
  assert.deepEqual(server.aborted.filter((key) => key.startsWith('pending ')).sort(), ['pending b', 'pending c'], 'both reads were cancelled in the browser');
  // The server answers late; the page has let go of both.
  server.hold.clear();
  server.release();
  await tab.waitForTimeout(300);
  // Back to B, whose first read was cancelled in flight: read again, and its own waiting card shows.
  const at = server.reads.length;
  await go('b');
  await shows('b', 'card-b');
  assert.deepEqual(server.reads.slice(at).filter((key) => key === 'pending b'), ['pending b'], 'read once more');
  const texts = await roomTexts(tab);
  assert.deepEqual(texts.filter((text) => text.includes('failed')), [], 'no failure shown for a cancelled read');
  assert.deepEqual(texts.filter((text) => text.startsWith('b ') && text.includes('card-c')), [], 'B never showed C\'s card');
  assert.deepEqual(texts.filter((text) => text.startsWith('a ') && /card-/.test(text)), [], 'A never showed another room\'s card');
  assert.deepEqual(errors, []);
});

test('Q06 (round 3, point 3): a read waiting out a Retry-After does not run in a tab hidden by then, for either list', async (t) => {
  const { tab, server, errors, shows, go, event } = await openRooms(t);
  // The page's visibility, as the test sets it. Scripts as text: tsx names the functions it compiles with a helper the page lacks.
  await tab.evaluate(`
    window.__visibility = 'visible';
    Object.defineProperty(document, 'visibilityState', { configurable: true, get() { return window.__visibility; } });
    Object.defineProperty(document, 'hidden', { configurable: true, get() { return window.__visibility === 'hidden'; } });
  `);
  const visibility = (state: 'visible' | 'hidden') => tab.evaluate(`
    window.__visibility = ${JSON.stringify(state)};
    document.dispatchEvent(new Event('visibilitychange'));
    if (window.__visibility === 'visible') window.dispatchEvent(new Event('focus'));
  `);
  server.pending.c = ['y'];
  server.limited['pending c'] = 4;
  await go('c');
  // Refused once: no failure shows, the quiet retry waits out the Retry-After (170 retest).
  await shows('c', 'loading');
  await tab.waitForTimeout(300);
  // An approval event inside the Retry-After asks both lists again; they wait for its end. Then the tab is hidden.
  await event('attention:updated');
  await visibility('hidden');
  const at = server.reads.length;
  await tab.waitForTimeout(6_500);
  const rooms = (reads: string[]) => reads.filter((read) => read !== 'queue');
  assert.deepEqual(rooms(server.reads.slice(at)), [], 'nothing read while hidden, past the end of the Retry-After');
  // Shown again: each list read once, and the card is there.
  await visibility('visible');
  await shows('c', 'y');
  await tab.waitForTimeout(1_500);
  assert.deepEqual(rooms(server.reads.slice(at)).sort(), ['pending c', 'settled c']);
  assert.deepEqual(errors, []);
});

// Round 3, point 1: Home's queue (`/api/agent/actions/pending`) follows a decision and an approval event at once.
test('round 3, point 1: a decision from the bell clears Home\'s queue without waiting for its 15-second poll', async (t) => {
  const { tab, server, errors, event } = await openRooms(t);
  const queue = (text: string) => tab.locator('[data-queue]').filter({ hasText: new RegExp(`^${text}$`) }).waitFor({ timeout: 4000 });
  await queue('0 waiting');
  // Raised elsewhere: the viewer's Inbox event re-reads the queue.
  server.queue = ['q1', 'q2'];
  await event('attention:new');
  await queue('2 waiting');
  // Approved from the bell, its own event arriving as well: one more read of the queue, not two.
  const at = server.reads.length;
  await tab.evaluate(() => (window as any).__decide('q1'));
  await event('attention:updated');
  await queue('1 waiting');
  await tab.waitForTimeout(1_500);
  assert.equal(server.reads.slice(at).filter((read) => read === 'queue').length, 1, server.reads.slice(at).join(', '));
  // Decided in another tab: only the event arrives.
  server.queue = [];
  await event('attention:updated');
  await queue('0 waiting');
  assert.deepEqual(errors, []);
});

// ───── Q17, round 2 (point 6): the bell and Home follow Notifications at once ─────

test('Q17: marking seen changes only the unseen count; resolving changes the open count too, without waiting for a poll', async (t) => {
  const context = await browser.newContext({ viewport: { width: 900, height: 600 } });
  t.after(() => context.close());
  const tab = await context.newPage();
  tab.setDefaultTimeout(8000);
  const errors: string[] = [];
  tab.on('pageerror', (e: Error) => errors.push(e.message));
  const items = ['i1', 'i2', 'i3'].map((id) => ({
    id, org_id: 'org-1', user_id: 'u-priya', kind: 'task_assigned', lane: 'needs_you', priority: 'normal', state: 'open_unseen',
    source_type: 'task', source_id: `t-${id}`, title: `Task ${id}`, body: null, link: null, metadata: {}, last_event_at: '2026-12-14T10:00:00Z',
    event_count: 1, snoozed_until: null, created_at: '2026-12-14T10:00:00Z', approval: null,
  }));
  await tab.route('**/*', async (request: any) => {
    const url = new URL(request.request().url());
    if (url.origin !== ORIGIN) return request.abort();
    if (url.pathname === '/bundle.js') return request.fulfill({ contentType: 'text/javascript', body: countsJs });
    if (!url.pathname.startsWith('/api/')) return request.fulfill({ contentType: 'text/html', body: appHtml({ theme: 'light', css }).replace('</body>', '<script src="/bundle.js"></script></body>') });
    const json = (body: unknown) => request.fulfill({ contentType: 'application/json', body: JSON.stringify(body) });
    const change = /^\/api\/attention\/([^/]+)\/(seen|resolve)$/.exec(url.pathname);
    if (change) {
      const item = items.find((i) => i.id === change[1])!;
      item.state = change[2] === 'seen' ? 'open_seen' : 'resolved';
      return json({ ok: true });
    }
    if (url.pathname === '/api/attention') {
      const open = items.filter((i) => i.state === 'open_unseen' || i.state === 'open_seen');
      return json({ items: open, counts: { needs_you: { count: open.length, unseen: open.filter((i) => i.state === 'open_unseen').length }, updates: { count: 0, unseen: 0 } }, next_cursor: null });
    }
    return json([]);
  });
  await tab.goto(`${ORIGIN}/inbox`);
  const bell = (text: string) => tab.locator('[data-bell]').filter({ hasText: new RegExp(`^${text}$`) }).waitFor({ timeout: 3000 });
  await bell('unseen 3 open 3');
  await tab.locator('[data-lane]').filter({ hasText: '3 listed' }).waitFor();
  await tab.evaluate(() => (window as any).__lane.markSeen('i1'));
  await bell('unseen 2 open 3');
  await tab.evaluate(() => (window as any).__lane.resolve('i2'));
  await bell('unseen 1 open 2');
  assert.deepEqual(errors, []);
});

// ───── Q23, round 2 (point 19): "Include company memory" on a channel's graph ─────

async function openGraph(t: any, outside: boolean) {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  t.after(() => context.close());
  const tab = await context.newPage();
  tab.setDefaultTimeout(8000);
  const errors: string[] = [];
  tab.on('pageerror', (e: Error) => errors.push(e.message));
  await tab.addInitScript(() => { (window as any).__deftTestUser = { role: 'member' }; });
  const node = (id: string, space_id: string | null, title: string) => ({ id, title, slug: id, type: 'concept', scope: space_id ? 'space' : 'org', space_id, origin_space_id: 'general', confidence: 1, link_count: 0 });
  await tab.route('**/*', async (request: any) => {
    const url = new URL(request.request().url());
    if (url.origin !== ORIGIN) return request.abort();
    if (url.pathname === '/bundle.js') return request.fulfill({ contentType: 'text/javascript', body: knowledgeJs });
    if (!url.pathname.startsWith('/api/')) return request.fulfill({ contentType: 'text/html', body: appHtml({ theme: 'light', css }).replace('</body>', '<script src="/bundle.js"></script></body>') });
    const json = (body: unknown) => request.fulfill({ contentType: 'application/json', body: JSON.stringify(body) });
    if (url.pathname === '/api/spaces') return json([{ id: 'general', name: 'general', type: 'public' }]);
    if (url.pathname === '/api/wiki/graph') {
      const own = [node('g1', 'general', 'Launch plan'), node('g2', 'general', 'Room booking')];
      const withOrg = url.searchParams.get('include_org') === 'true' && outside ? [...own, node('c1', null, 'Pricing principles')] : own;
      return json({ nodes: withOrg, edges: [], mode: 'space', scope_label: 'general', space_id: 'general', include_org: url.searchParams.get('include_org') !== 'false' });
    }
    if (url.pathname === '/api/wiki') return json({ pages: [], total: 0 });
    return json([]);
  });
  await tab.goto(`${ORIGIN}/knowledge?view=graph&space=general&include_org=false`);
  await tab.getByRole('button', { name: 'Include company memory' }).waitFor();
  return { tab, errors };
}

test('Q23: the toggle says what it adds, and with nothing from outside the channel says that too', async (t) => {
  const { tab, errors } = await openGraph(t, false);
  const toggle = tab.getByRole('button', { name: 'Include company memory' });
  assert.equal(await toggle.getAttribute('aria-pressed'), 'false');
  // What it adds, as the toggle's description and title; on, the scope line says it on screen (round 3, point 8).
  const described = await toggle.evaluate((el: Element) => document.getElementById(el.getAttribute('aria-describedby') ?? '')?.textContent);
  assert.equal(described, 'Also shows company pages made from or citing this channel.');
  assert.equal(await toggle.getAttribute('title'), 'Also shows company pages made from or citing this channel.');
  await tab.getByText('Channel-only context graph').waitFor();
  assert.equal(await tab.locator('[data-graph-company-note]').count(), 0, 'off: nothing to say');
  await toggle.click();
  await tab.getByText('Channel pages and company pages made from or citing it').waitFor();
  await tab.locator('[data-graph-company-note]').filter({ hasText: 'No company pages come from or cite #general.' }).waitFor();
  assert.deepEqual(errors, []);
});

test('Q23: when company pages do come from the channel, no note says otherwise, not even for the render after the press', async (t) => {
  const { tab, errors } = await openGraph(t, true);
  await tab.getByText('2 pages', { exact: false }).waitFor();
  // Round 3, point 6: the graph of the toggle off is still held for a moment after the press; nothing may read it as the answer.
  await tab.evaluate(`
    window.__noteSeen = false;
    new MutationObserver(function () { if (document.querySelector('[data-graph-company-note]')) window.__noteSeen = true; })
      .observe(document.body, { childList: true, subtree: true, characterData: true });
  `);
  await tab.getByRole('button', { name: 'Include company memory' }).click();
  await tab.getByText('3 pages', { exact: false }).waitFor();
  assert.equal(await tab.locator('[data-graph-company-note]').count(), 0);
  assert.equal(await tab.evaluate(() => (window as any).__noteSeen), false, 'no note flashed between the press and the new graph');
  assert.deepEqual(errors, []);
});
