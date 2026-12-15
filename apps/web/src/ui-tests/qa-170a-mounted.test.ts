import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { appHtml, appStyles } from '../../test/mounted/app-styles';

// QA pass on 170 (piece 22a) in a browser: a guest's Knowledge offers no write on company pages (Q14), and
// Settings · People never keeps someone in the pane whom the filter hides (Q11).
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

let css = '';
let knowledgeJs = '';
let membersJs = '';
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
  await tab.goto(`${ORIGIN}/knowledge`);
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
  assert.deepEqual(await guestScopes.getByRole('button').allTextContents(), ['space', 'user']);
  assert.equal(await guestScopes.getByRole('button', { name: 'user' }).getAttribute('aria-pressed'), 'true');

  const member = await openKnowledge(t, 'member');
  await member.tab.getByRole('button', { name: 'New', exact: true }).click();
  const memberScopes = member.tab.getByRole('group', { name: 'Scope' });
  await memberScopes.waitFor();
  assert.deepEqual(await memberScopes.getByRole('button').allTextContents(), ['org', 'space', 'user']);
  assert.equal(await memberScopes.getByRole('button', { name: 'org' }).getAttribute('aria-pressed'), 'true');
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
