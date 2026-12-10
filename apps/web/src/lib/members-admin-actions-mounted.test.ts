import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

// The real Members settings page inside the real AuthProvider, mounted in
// Chromium, viewed by an admin who is not the owner. Only the owner manages a
// member who is an owner or admin, a person or an agent: for an admin agent
// and an admin person, an admin sees no Recovery link, role control or
// Remove. A member-level agent is managed by admins as before. The owner
// sees every control.
const web = fileURLToPath(new URL('../..', import.meta.url));
const require = createRequire(path.join(web, 'package.json'));
const { chromium } = require('playwright');
const { build } = require('esbuild');

const NEXT_STUBS: Record<string, string> = {
  'next/navigation': 'export const usePathname = () => window.location.pathname; export const useRouter = () => ({ push() {}, replace() {}, refresh() {}, back() {}, prefetch() {} });',
  'next/link': "import { createElement } from 'react'; export default function Link({ href, children, prefetch, ...rest }) { return createElement('a', { href, ...rest }, children); }",
  'next/image': "import { createElement } from 'react'; export default function Image({ priority, ...rest }) { return createElement('img', rest); }",
};

function token(claims: Record<string, string>): string {
  return `header.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.signature`;
}

const stats = { spaces: 0, assigned_tasks_open: 0, assigned_tasks_total: 0, led_projects: 0, wiki_pages: 0, active_mcp_tokens: 0, active_api_keys: 0, active_oauth_grants: 0 };
function member(id: string, name: string, kind: 'human' | 'agent', role: string, ownerOnly = role === 'owner' || role === 'admin') {
  return {
    id, name, email: kind === 'human' ? `${id}@example.test` : null, kind, avatar_url: null, title: null, profile_summary: null,
    expertise_tags: [], timezone: 'UTC', status_emoji: null, status_text: null, last_seen_at: null, email_verified: true,
    role, owner_only: ownerOnly, is_active: true, joined_at: null, lifecycle_status: 'active', pending_invite_id: null, pending_invite_expires_at: null,
    stats,
    agent: kind === 'agent' ? { id: `emp-${id}`, name, role: 'project_manager', trust_level: 'standard', runtime_kind: 'custom', certification_status: null, is_active: true, unhealthy: false, last_mcp_call_at: null, last_heartbeat_at: null } : null,
  };
}
const MEMBERS = [
  member('admin-agent', 'Admin Agent', 'agent', 'admin'),
  member('admin-person', 'Admin Person', 'human', 'admin'),
  member('member-agent', 'Member Agent', 'agent', 'member'),
  // Demoted by the owner: member now, but was admin, so still the owner's (the API sends owner_only).
  member('former-admin-agent', 'Demoted Agent', 'agent', 'member', true),
];

type Directory = { calls: number; answered: number; releaseFirst: () => void };
type Seats = { calls: number; answered: number; releaseFirst: () => void };
type Options = {
  delayMs?: number;
  hold?: boolean;
  /** Hold this directory call instead of the first (released with directory.releaseFirst). */
  holdDirectoryCall?: number;
  /** The invites a given directory call lists; first.invites otherwise. */
  invitesFor?: (call: number) => unknown[];
  holdDetailOf?: string;
  /** How long the viewer's own answer takes; the page learns it is an admin only then. */
  authDelayMs?: number;
  /** Hold the viewer's own answer until the test lets it go. */
  holdAuth?: boolean;
  /** A hosted workspace: the first seat count says 5 of 5, every later one 4 of 5. */
  hostedSeats?: boolean;
  holdFirstSeats?: boolean;
  invites?: unknown[];
};

const INVITE = { id: 'invite-1', email: 'new.person@example.test', role: 'member', user_id: null, inviter_name: 'Viewer', accepted_at: null, expires_at: null, created_at: null, status: 'pending' };

// The page asks for the directory twice: on mount, and again once it knows the
// viewer is an admin. Each answer selects the first member. The first answer
// can be held back so it lands after the second, as on a busy runner.
async function openMembersPage(viewerRole: 'admin' | 'owner', first: Options = {}) {
  const page = path.join(web, 'src/app/(app)/settings/members/page.tsx');
  const auth = path.join(web, 'src/lib/auth-context.tsx');
  const bundle = await build({
    stdin: {
      contents: `import { createElement } from 'react';
import { createRoot } from 'react-dom/client';
import MembersPage from ${JSON.stringify(page)};
import { AuthProvider } from ${JSON.stringify(auth)};
createRoot(document.getElementById('root')).render(createElement(AuthProvider, null, createElement(MembersPage)));`,
      resolveDir: web,
      loader: 'tsx',
    },
    bundle: true,
    write: false,
    platform: 'browser',
    format: 'iife',
    banner: { js: 'var process = { env: {} };' },
    jsx: 'automatic',
    alias: { '@': path.join(web, 'src') },
    define: {
      'process.env.NODE_ENV': '"test"',
      'process.env.NEXT_PUBLIC_API_URL': '"http://127.0.0.1"',
    },
    plugins: [{
      name: 'next-stubs',
      setup(b: any) {
        b.onResolve({ filter: /^next\/(navigation|link|image)$/ }, (args: any) => ({ path: args.path, namespace: 'next-stub' }));
        b.onLoad({ filter: /.*/, namespace: 'next-stub' }, (args: any) => ({ contents: NEXT_STUBS[args.path], loader: 'js', resolveDir: web }));
      },
    }],
  });
  const browser = await chromium.launch({ headless: true, ...(process.env.DEFT_TEST_BROWSER_EXECUTABLE ? { executablePath: process.env.DEFT_TEST_BROWSER_EXECUTABLE } : {}) });
  let release = () => {};
  const held = new Promise<void>((resolve) => { release = resolve; });
  const directory: Directory = { calls: 0, answered: 0, releaseFirst: () => release() };
  const detailRequests: string[] = [];
  let releaseDetail = () => {};
  const detailHeld = new Promise<void>((resolve) => { releaseDetail = resolve; });
  const detailAnswers: string[] = [];
  let releaseAuth = () => {};
  const authHeld = new Promise<void>((resolve) => { releaseAuth = resolve; });
  let releaseSeats = () => {};
  const seatsHeld = new Promise<void>((resolve) => { releaseSeats = resolve; });
  const seats: Seats = { calls: 0, answered: 0, releaseFirst: () => releaseSeats() };
  let tab: any;
  // Unroute first, so a held answer let go during teardown never answers a closing page.
  const close = async () => {
    await tab?.unrouteAll({ behavior: 'ignoreErrors' }).catch(() => {});
    release();
    releaseDetail();
    releaseSeats();
    releaseAuth();
    await browser.close();
  };
  try {
    tab = await browser.newPage();
    tab.setDefaultTimeout(6000);
    await tab.route('**/*', async (route: any) => {
      const url = new URL(route.request().url());
      const json = (body: unknown) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
      if (url.origin !== 'http://127.0.0.1') return route.abort();
      if (url.pathname === '/settings/members') return route.fulfill({ contentType: 'text/html', body: '<div id="root"></div>' });
      if (url.pathname === '/api/auth/me') {
        if (first.authDelayMs) await new Promise((resolve) => setTimeout(resolve, first.authDelayMs));
        if (first.holdAuth) await authHeld;
        return json({ user: { id: 'viewer', name: 'Viewer', email: 'viewer@example.test', timezone: 'UTC', role: viewerRole }, org: { id: 'org', name: 'Org', slug: 'org' } });
      }
      if (url.pathname === '/api/members/directory') {
        directory.calls += 1;
        const call = directory.calls;
        if (call === (first.holdDirectoryCall ?? (first.hold ? 1 : 0))) await held;
        if (call === 1 && first.delayMs) await new Promise((resolve) => setTimeout(resolve, first.delayMs));
        await json({ members: MEMBERS, invites: first.invitesFor?.(call) ?? first.invites ?? [], summary: { active: 2, pending: 0, inactive: 0, agents: 1 } });
        directory.answered += 1;
        return;
      }
      if (url.pathname === '/api/members/seats') {
        seats.calls += 1;
        const call = seats.calls;
        if (call === 1 && first.holdFirstSeats) await seatsHeld;
        await json(first.hostedSeats
          ? { hosted: true, seats_in_use: call === 1 ? 5 : 4, seat_limit: 5, growth_frozen: false, frozen_reason: null }
          : { hosted: false });
        seats.answered += 1;
        return;
      }
      if (url.pathname.startsWith('/api/members/invites/') && route.request().method() === 'DELETE') return json({ ok: true });
      const detail = /^\/api\/members\/([^/]+)\/detail$/.exec(url.pathname);
      if (detail) {
        detailRequests.push(detail[1]);
        if (detail[1] === first.holdDetailOf) await detailHeld;
        await json({ member: MEMBERS.find((m) => m.id === detail[1]), spaces: [], open_tasks: [], led_projects: [], pending_invites: [], mcp_tokens: [], oauth_grants: [] });
        detailAnswers.push(detail[1]);
        return;
      }
      return route.abort();
    });
    await tab.goto('http://127.0.0.1/settings/members');
    await tab.evaluate((access: string) => {
      localStorage.setItem('deft-access-token', access);
      localStorage.setItem('deft-refresh-token', access);
    }, token({ id: 'viewer', org_id: 'org', sid: 'session', jti: 'v1' }));
    await tab.addScriptTag({ content: bundle.outputFiles[0].text });
    return { close, tab, directory, seats, detailRequests, detailAnswers, releaseDetail: () => releaseDetail(), releaseAuth: () => releaseAuth() };
  } catch (error) {
    await close();
    throw error;
  }
}

async function until(done: () => boolean, what: () => string) {
  const started = Date.now();
  while (!done()) {
    assert.ok(Date.now() - started < 6000, what());
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

const shownMember = (tab: any, name: string) => tab.waitForFunction((expected: string) => document.querySelector('aside h3')?.textContent?.trim() === expected, name);

async function controlsFor(viewerRole: 'admin' | 'owner') {
  const { close, tab, directory, seats } = await openMembersPage(viewerRole, { delayMs: 400 });
  try {
    // Start only once the page knows the viewer is an admin (it asks for seats
    // only then, after the directory answer it uses), every directory request
    // is answered, and the first member shows, so the check never races the
    // page's own start-up.
    await until(() => seats.calls >= 1 && directory.answered === directory.calls, () => `directory answers: ${directory.answered} of ${directory.calls}; seat calls: ${seats.calls}`);
    await shownMember(tab, MEMBERS[0].name);

    const seen: Record<string, { recovery: boolean; role: boolean; remove: boolean }> = {};
    for (const m of MEMBERS) {
      await tab.getByRole('button', { name: new RegExp(m.name) }).first().click();
      // Read the controls in one pass, and only from the side panel once it
      // shows this member's loaded detail, never the previous member's panel
      // or the loading state in between.
      const controls = await tab.waitForFunction(({ name, roleLabel }: { name: string; roleLabel: string }) => {
        const aside = document.querySelector('aside');
        if (aside?.querySelector('h3')?.textContent?.trim() !== name) return null;
        const panel = Array.from(aside.querySelectorAll('div.rounded-md')).find((el) => el.textContent?.includes('Admin actions'));
        if (!panel) return null;
        // Only buttons a person can see count.
        const labels = Array.from(panel.querySelectorAll('button')).filter((button) => button.getClientRects().length > 0).map((button) => button.textContent?.trim());
        return { recovery: labels.includes('Recovery link'), role: labels.includes(roleLabel), remove: labels.includes('Remove') };
      }, { name: m.name, roleLabel: m.role === 'admin' ? 'Admin' : 'Member' });
      seen[m.id] = await controls.jsonValue();
    }
    return seen;
  } finally {
    await close();
  }
}

test("Members page: an admin agent and an admin person are the owner's; a member-level agent is not", async () => {
  const all = { recovery: true, role: true, remove: true };
  const none = { recovery: false, role: false, remove: false };
  assert.deepEqual(await controlsFor('admin'), { 'admin-agent': none, 'admin-person': none, 'member-agent': { recovery: true, role: true, remove: true }, 'former-admin-agent': none });
  assert.deepEqual(await controlsFor('owner'), { 'admin-agent': all, 'admin-person': all, 'member-agent': all, 'former-admin-agent': all });
});

test('Members page: a late directory answer does not move the member someone picked', async () => {
  const { close, tab, directory, detailRequests } = await openMembersPage('owner', { hold: true });
  try {
    // The admin answer is in and the list is up while the first answer is still out.
    await until(() => directory.calls >= 2 && directory.answered === 1, () => `directory answers: ${directory.answered} of ${directory.calls}`);
    await shownMember(tab, MEMBERS[0].name);
    await tab.getByRole('button', { name: /Member Agent/ }).first().click();
    await shownMember(tab, 'Member Agent');
    const asked = detailRequests.length;

    directory.releaseFirst();
    await until(() => directory.answered === 2, () => `directory answers: ${directory.answered} of ${directory.calls}`);
    // Let the page take in the late answer before looking.
    await tab.evaluate(() => new Promise((resolve) => setTimeout(resolve, 250)));

    assert.equal(await tab.evaluate(() => document.querySelector('aside h3')?.textContent?.trim()), 'Member Agent');
    assert.deepEqual(detailRequests.slice(asked), []);
  } finally {
    await close();
  }
});

test('Members page: a late answer for the member someone left does not replace the one they picked', async () => {
  // The viewer's own answer is slow too, so the page learns it is an admin after its first directory answer.
  const { close, tab, directory, seats, detailAnswers, releaseDetail } = await openMembersPage('owner', { holdDetailOf: 'admin-person', authDelayMs: 300 });
  try {
    await until(() => seats.calls >= 1 && directory.answered === directory.calls, () => `directory answers: ${directory.answered} of ${directory.calls}; seat calls: ${seats.calls}`);
    await shownMember(tab, MEMBERS[0].name);
    // Admin Person's detail is slow; the person moves on to Member Agent before it arrives.
    await tab.getByRole('button', { name: /Admin Person/ }).first().click();
    await tab.getByRole('button', { name: /Member Agent/ }).first().click();
    await shownMember(tab, 'Member Agent');

    releaseDetail();
    await until(() => detailAnswers.includes('admin-person'), () => `detail answers: ${detailAnswers.join(', ')}`);
    await tab.evaluate(() => new Promise((resolve) => setTimeout(resolve, 250)));

    assert.equal(await tab.evaluate(() => document.querySelector('aside h3')?.textContent?.trim()), 'Member Agent');
  } finally {
    await close();
  }
});

test('Members page: a late seat count does not replace a newer one', async () => {
  const { close, tab, directory, seats } = await openMembersPage('owner', { hostedSeats: true, holdFirstSeats: true, invites: [INVITE] });
  try {
    // The page's own first seat count (5 of 5) is still out when the owner revokes an invite.
    await until(() => seats.calls >= 1 && directory.answered === directory.calls, () => `directory answers: ${directory.answered} of ${directory.calls}; seat calls: ${seats.calls}`);
    await tab.getByRole('button', { name: /Revoke/ }).first().click();
    await tab.waitForFunction(() => document.body.textContent?.includes('4 of 5 paid seats in use'));

    seats.releaseFirst();
    await until(() => seats.answered === 2, () => `seat answers: ${seats.answered} of ${seats.calls}`);
    await tab.evaluate(() => new Promise((resolve) => setTimeout(resolve, 250)));

    const text = await tab.evaluate(() => document.body.textContent ?? '');
    assert.ok(text.includes('4 of 5 paid seats in use'), 'the newer seat count stays');
    assert.ok(!text.includes('5 of 5 paid seats in use'), 'the older seat count never comes back');
  } finally {
    await close();
  }
});

test('Members page: the member someone picked before the page knew they were an admin stays picked', async () => {
  const { close, tab, directory, seats, releaseAuth } = await openMembersPage('owner', { holdAuth: true });
  try {
    // The page shows the list from its first answer while the viewer's own answer is still out.
    await until(() => directory.calls === 1 && directory.answered === 1, () => `directory answers: ${directory.answered} of ${directory.calls}`);
    await shownMember(tab, MEMBERS[0].name);
    await tab.getByRole('button', { name: /Member Agent/ }).first().click();
    await shownMember(tab, 'Member Agent');

    // Now the page learns the viewer is an admin and asks for the directory again.
    releaseAuth();
    await until(() => seats.calls >= 1 && directory.answered === directory.calls, () => `directory answers: ${directory.answered} of ${directory.calls}; seat calls: ${seats.calls}`);
    assert.equal(directory.calls, 2);
    await tab.evaluate(() => new Promise((resolve) => setTimeout(resolve, 250)));

    assert.equal(await tab.evaluate(() => document.querySelector('aside h3')?.textContent?.trim()), 'Member Agent');
  } finally {
    await close();
  }
});

test('Members page: a late directory answer does not undo a newer bulk invite check', async () => {
  // The invite is still listed up to the reload the revoke starts (held back);
  // the bulk invite check that follows is answered first and no longer lists it.
  const { close, tab, directory, seats } = await openMembersPage('owner', {
    invitesFor: (call) => (call <= 3 ? [INVITE] : []),
    holdDirectoryCall: 3,
  });
  try {
    await until(() => seats.calls >= 1 && directory.answered === directory.calls, () => `directory answers: ${directory.answered} of ${directory.calls}; seat calls: ${seats.calls}`);
    await tab.getByRole('button', { name: /Revoke/ }).first().click();
    await until(() => directory.calls === 3, () => `directory calls: ${directory.calls}`);

    await tab.getByRole('button', { name: /Bulk invite/ }).first().click();
    await tab.getByTestId('bulk-invite-textarea').fill('someone.else@example.test');
    await tab.getByTestId('bulk-invite-review-btn').click();
    await until(() => directory.answered === 3, () => `directory answers: ${directory.answered} of ${directory.calls}`);
    await tab.waitForFunction(() => !document.body.textContent?.includes('new.person@example.test'));

    directory.releaseFirst();
    await until(() => directory.answered === 4, () => `directory answers: ${directory.answered} of ${directory.calls}`);
    await tab.evaluate(() => new Promise((resolve) => setTimeout(resolve, 250)));

    assert.equal(await tab.evaluate(() => document.body.textContent?.includes('new.person@example.test')), false);
  } finally {
    await close();
  }
});
