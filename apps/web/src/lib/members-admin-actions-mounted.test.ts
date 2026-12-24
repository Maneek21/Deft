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
// sees every control, except that an agent never has a Recovery link: agent
// accounts can't sign in.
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
  holdDetailOf?: string;
  /** How long the viewer's own answer takes; the page learns it is an admin only then. */
  authDelayMs?: number;
  /** Hold the viewer's own answer until the test lets it go. */
  holdAuth?: boolean;
  /** A hosted workspace: the first seat count says 5 of 5, every later one 4 of 5. */
  hostedSeats?: boolean;
  holdFirstSeats?: boolean;
  invites?: unknown[];
  /** What the answers to an invitation and a new link add about its email, in turn. */
  emailAnswers?: Array<Record<string, unknown>>;
  /** The answer to each question about the emails' states, in turn; null fails it. */
  emailStates?: Array<Record<string, string> | null>;
  /** Stop the page's clock, so the test can move it. */
  clock?: boolean;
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
  const invites = [...(first.invites ?? [])];
  const invitesSent: any[] = [];
  const email = { asked: 0 };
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
    if (first.clock) await tab.clock.install();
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
        if (directory.calls === 1) {
          if (first.hold) await held;
          if (first.delayMs) await new Promise((resolve) => setTimeout(resolve, first.delayMs));
        }
        await json({ members: MEMBERS, invites, summary: { active: 2, pending: 0, inactive: 0, agents: 1 } });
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
      if (url.pathname === '/api/members/invites/email-status') {
        const states = first.emailStates?.[email.asked] ?? null;
        email.asked += 1;
        return states ? json({ states }) : route.fulfill({ status: 500, contentType: 'application/json', body: '{"error":"no","code":"INTERNAL_ERROR"}' });
      }
      if (url.pathname === '/api/members/invite') {
        const body = route.request().postDataJSON();
        invitesSent.push(body);
        invites.unshift({ ...INVITE, id: `made-${invitesSent.length}`, email: body.email });
        return json({ success: true, invite_url: `http://127.0.0.1/invite#token=made-${invitesSent.length}`, expires_at: null, ...first.emailAnswers?.shift() });
      }
      if (url.pathname.endsWith('/reissue')) return json({ success: true, invite_url: 'http://127.0.0.1/invite#token=fresh', expires_at: null, ...first.emailAnswers?.shift() });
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
    return { close, tab, directory, seats, email, invitesSent, detailRequests, detailAnswers, releaseDetail: () => releaseDetail(), releaseAuth: () => releaseAuth() };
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
        const panel = Array.from(aside.querySelectorAll('div')).find((el) => el.firstElementChild?.textContent?.trim() === 'Admin actions');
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
  const agent = { recovery: false, role: true, remove: true };
  assert.deepEqual(await controlsFor('admin'), { 'admin-agent': none, 'admin-person': none, 'member-agent': agent, 'former-admin-agent': none });
  assert.deepEqual(await controlsFor('owner'), { 'admin-agent': agent, 'admin-person': all, 'member-agent': agent, 'former-admin-agent': agent });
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

// Invitation emails: a hosted workspace emails the link of an invitation, and the page says what became of it.
const emailing = (address: string) => `We're emailing this link to ${address}. You can also send it yourself.`;
const NOT_EMAILED = 'This invitation may not have been emailed. Copy the link and send it yourself.';
const ON_ITS_WAY = 'Email on its way', NOT_SENT = "May not have been emailed. If they don't have the link, reissue it to get a new one.";
const text = (tab: any): Promise<string> => tab.evaluate(() => document.body.innerText);
/** The words under one pending invitation. */
const pendingLine = (tab: any, address: string): Promise<string> => tab.evaluate((wanted: string) => {
  const name = Array.from(document.querySelectorAll('section p')).find((p) => p.textContent === wanted);
  return Array.from(name?.parentElement?.querySelectorAll('p') ?? []).slice(1).map((p) => p.textContent).join(' | ');
}, address);
const settled = (page: Awaited<ReturnType<typeof openMembersPage>>) => until(
  () => page.seats.calls >= 1 && page.directory.answered === page.directory.calls, () => `directory answers: ${page.directory.answered} of ${page.directory.calls}`);
async function inviteOne(tab: any, address: string) {
  await tab.getByRole('button', { name: /^Invite/ }).first().click();
  await tab.getByPlaceholder('name@company.com').fill(address);
  await tab.getByRole('button', { name: 'Generate' }).click();
  await tab.getByText(`Invite link for ${address}`).waitFor();
}

test('Members page: the list of pending invitations says what became of each email', async () => {
  const names = ['way', 'sent', 'refused', 'unknown'];
  const page = await openMembersPage('admin', {
    hostedSeats: true, invites: names.map((id) => ({ ...INVITE, id, email: `${id}@example.test` })),
    emailStates: [{ way: 'queued', sent: 'sent', refused: 'not_sent' }],
  });
  try {
    await page.tab.getByText(ON_ITS_WAY, { exact: true }).waitFor();
    const lines = await Promise.all(names.map(async (name) => (await pendingLine(page.tab, `${name}@example.test`)).split(' | ').slice(1).join()));
    assert.deepEqual(lines, [ON_ITS_WAY, 'Emailed', NOT_SENT, '']);
    assert.equal(page.email.asked, 1);
  } finally { await page.close(); }
});

test('Members page: an invitation says whether it was emailed, and its state is asked for once more after two minutes', async () => {
  const page = await openMembersPage('admin', {
    hostedSeats: true, clock: true,
    emailAnswers: [{ email: 'queued' }, { email: 'not_sent' }],
    emailStates: [{}, { 'made-1': 'sent', 'made-2': 'queued' }],
  });
  const { tab, email } = page;
  try {
    await settled(page);
    await until(() => email.asked === 1, () => `asked ${email.asked} times`);
    await inviteOne(tab, 'maya@example.com');
    await tab.getByText(emailing('maya@example.com'), { exact: true }).waitFor();
    assert.equal(await tab.locator('input[readonly]').inputValue(), 'http://127.0.0.1/invite#token=made-1', 'the link stays on screen');
    await tab.getByText(ON_ITS_WAY, { exact: true }).waitFor();

    await inviteOne(tab, 'omar@example.com');
    await tab.getByText(NOT_EMAILED, { exact: true }).waitFor();
    assert.equal(await tab.locator('input[readonly]').inputValue(), 'http://127.0.0.1/invite#token=made-2');
    await tab.getByText(NOT_SENT, { exact: true }).waitFor();
    assert.equal(email.asked, 1);

    await tab.clock.fastForward(121_000);
    await until(() => email.asked === 2, () => `asked ${email.asked} times`);
    await tab.getByText('Emailed', { exact: true }).waitFor();
    // It was taken after all: news replaces what the page was told.
    assert.match(await pendingLine(tab, 'omar@example.com'), new RegExp(ON_ITS_WAY));
    await tab.clock.fastForward(600_000);
    await tab.evaluate(() => 0);
    assert.equal(email.asked, 2, 'once more, not for ever');
  } finally { await page.close(); }
});

test('Members page: an answer without news, or none, wipes nothing the page knows', async () => {
  for (const later of [{}, null]) {
    const page = await openMembersPage('admin', {
      hostedSeats: true, clock: true, invites: [INVITE], emailAnswers: [{ email: 'queued' }, { email: 'not_sent' }], emailStates: [{ 'invite-1': 'sent' }, later],
    });
    const { tab, email } = page;
    try {
      await tab.getByText('Emailed', { exact: true }).waitFor();
      await inviteOne(tab, 'maya@example.com');
      await tab.getByText(ON_ITS_WAY, { exact: true }).waitFor();
      await inviteOne(tab, 'omar@example.com');
      await tab.getByText(NOT_SENT, { exact: true }).waitFor();
      await tab.clock.fastForward(121_000);
      await until(() => email.asked === 2, () => `asked ${email.asked} times`);
      await tab.clock.runFor(500);
      const lines = await Promise.all([INVITE.email, 'maya@example.com', 'omar@example.com'].map(async (name) => (await pendingLine(tab, name)).split(' | ')[1]));
      assert.deepEqual(lines, ['Emailed', ON_ITS_WAY, NOT_SENT]);
    } finally { await page.close(); }
  }
});

test('Members page: a new link says the same, and its email starts again', async () => {
  const page = await openMembersPage('admin', { hostedSeats: true, invites: [INVITE], emailStates: [{ 'invite-1': 'sent' }], emailAnswers: [{ email: 'queued' }, {}] });
  const { tab } = page;
  try {
    await tab.getByText('Emailed', { exact: true }).waitFor();
    await tab.getByRole('button', { name: 'Reissue' }).click();
    await tab.getByText(emailing(INVITE.email), { exact: true }).waitFor();
    await tab.getByText(ON_ITS_WAY, { exact: true }).waitFor();
    // The service was switched off since: nothing is said of an email for the newest link.
    await tab.getByRole('button', { name: 'Reissue' }).click();
    // The two lines go one after the other.
    await tab.waitForFunction((lines: string[]) => lines.every((words) => !document.body.innerText.includes(words)), [emailing(INVITE.email), ON_ITS_WAY]);
  } finally { await page.close(); }
});

test('Members page: an email refused later changes the sentence beside its link', async () => {
  const page = await openMembersPage('admin', {
    hostedSeats: true, clock: true, invites: [INVITE], emailAnswers: [{ email: 'queued' }, { email: 'queued' }],
    emailStates: [{ 'invite-1': 'not_sent' }, { 'made-1': 'not_sent' }, { 'invite-1': 'not_sent' }],
  });
  const { tab, email } = page;
  try {
    await tab.getByText(NOT_SENT, { exact: true }).waitFor();
    await inviteOne(tab, 'maya@example.com');
    await tab.getByText(emailing('maya@example.com'), { exact: true }).waitFor();
    await tab.getByText(ON_ITS_WAY, { exact: true }).waitFor();
    await tab.clock.fastForward(121_000);
    await tab.getByText(NOT_EMAILED, { exact: true }).waitFor();
    assert.equal(await tab.getByText(emailing('maya@example.com'), { exact: true }).count(), 0);
    assert.equal(await tab.locator('input[readonly]').inputValue(), 'http://127.0.0.1/invite#token=made-1', 'the link stays on screen');

    // A new link for an invitation whose last email was refused: that refusal never shows beside it.
    await tab.evaluate((words: string) => {
      const seen = window as unknown as { oldRefusal: boolean };
      seen.oldRefusal = false;
      new MutationObserver(() => {
        const banner = Array.from(document.querySelectorAll('p')).find((p) => p.textContent?.startsWith('Fresh invite link'))?.parentElement;
        if (banner?.textContent?.includes(words)) seen.oldRefusal = true;
      }).observe(document.body, { childList: true, subtree: true, characterData: true });
    }, NOT_EMAILED);
    await tab.getByRole('button', { name: 'Reissue' }).last().click();
    await tab.getByText(emailing(INVITE.email), { exact: true }).waitFor();
    await tab.clock.runFor(500);
    assert.equal(await tab.evaluate(() => (window as unknown as { oldRefusal: boolean }).oldRefusal), false);
    await tab.getByText(emailing(INVITE.email), { exact: true }).waitFor();

    await tab.clock.fastForward(121_000);
    await until(() => email.asked === 3, () => `asked ${email.asked} times`);
    await tab.getByText(NOT_EMAILED, { exact: true }).waitFor();
  } finally { await page.close(); }
});

test('Members page: an email refused later changes its bulk row, and the heading', async () => {
  const mixed = 'Send the link yourself where no email is on its way', none = 'Copy or email each link individually';
  for (const { second, later, rows, heading } of [
    { second: 'queued', later: { 'made-1': 'not_sent', 'made-2': 'sent' }, rows: ['Copy the link', ON_ITS_WAY], heading: mixed },
    { second: 'not_sent', later: { 'made-1': 'not_sent' }, rows: ['Copy the link', 'Copy the link'], heading: none },
  ]) {
    const page = await openMembersPage('admin', { hostedSeats: true, clock: true, emailStates: [{}, later], emailAnswers: [{ email: 'queued' }, { email: second }] });
    const { tab } = page;
    try {
      await settled(page);
      await tab.getByTestId('open-bulk-invite-btn').click();
      await tab.getByTestId('bulk-invite-role').selectOption('guest');
      await tab.getByTestId('bulk-invite-textarea').fill('a@example.com b@example.com');
      await tab.getByTestId('bulk-invite-review-btn').click();
      await tab.getByTestId('bulk-invite-send-btn').click();
      await tab.getByText('Done: 2 invited', { exact: false }).waitFor();
      const row = (name: string) => tab.getByTestId(`bulk-invite-row-${name}@example.com`).locator('p');
      await row('a').getByText(ON_ITS_WAY, { exact: true }).waitFor();
      await tab.getByText(mixed, { exact: true }).waitFor();
      // The list below knows the invitations, so the question in two minutes is set.
      await tab.waitForFunction((words: string) => document.querySelector('section')?.textContent?.includes(words), ON_ITS_WAY);
      await tab.clock.fastForward(121_000);
      await row('a').getByText('Copy the link', { exact: true }).waitFor();
      assert.deepEqual([await row('a').innerText(), await row('b').innerText()], rows);
      assert.equal(await tab.getByText(heading, { exact: true }).count(), 1);
      assert.equal(page.email.asked, 2, 'no question of its own');
    } finally { await page.close(); }
  }
});

test('Members page: a status that cannot be read shows nothing, and no error', async () => {
  const page = await openMembersPage('admin', { hostedSeats: true, invites: [INVITE], emailStates: [null] });
  try {
    await settled(page);
    await until(() => page.email.asked === 1, () => `asked ${page.email.asked} times`);
    await page.tab.evaluate(() => new Promise((resolve) => setTimeout(resolve, 250)));
    assert.equal((await pendingLine(page.tab, INVITE.email)).split(' | ').length, 1);
    assert.equal(await page.tab.getByRole('alert').count(), 0);
  } finally { await page.close(); }
});

test('Members page: a self-hosted workspace says nothing about email and never asks', async () => {
  const page = await openMembersPage('owner', { invites: [INVITE], clock: true });
  try {
    await settled(page);
    await inviteOne(page.tab, 'maya@example.com');
    await page.tab.getByRole('button', { name: 'Reissue' }).first().click();
    await page.tab.getByText('Fresh invite link for', { exact: false }).waitFor();
    await page.tab.clock.fastForward(300_000);
    await page.tab.evaluate(() => 0);
    assert.equal(page.email.asked, 0);
    assert.deepEqual(page.invitesSent, [{ email: 'maya@example.com', role: 'member' }], 'the request is what it always was');
    assert.doesNotMatch(await text(page.tab), /emailed|emailing|on its way/i);
  } finally { await page.close(); }
});

test('Members page: a bulk invite says it on each row, and its heading fits', async () => {
  const page = await openMembersPage('admin', {
    hostedSeats: true, emailStates: [{}],
    emailAnswers: [{ email: 'queued' }, { email: 'not_sent' }, { email: 'not_sent' }, { email: 'not_sent' }],
  });
  const { tab } = page;
  try {
    await settled(page);
    await tab.getByTestId('open-bulk-invite-btn').click();
    await tab.getByTestId('bulk-invite-role').selectOption('guest');
    await tab.getByTestId('bulk-invite-textarea').fill('a@example.com b@example.com c@example.com d@example.com');
    await tab.getByTestId('bulk-invite-review-btn').click();
    await tab.getByTestId('bulk-invite-send-btn').click();
    await tab.getByText('Done: 4 invited', { exact: false }).waitFor();
    const row = (name: string) => tab.getByTestId(`bulk-invite-row-${name}@example.com`);
    assert.equal(await row('a').getByText(ON_ITS_WAY, { exact: true }).count(), 1);
    assert.equal(await tab.getByText('Send the link yourself where no email is on its way', { exact: true }).count(), 1);
    assert.equal(await tab.getByText('Copy or email each link individually').count(), 0);
    for (const name of ['b', 'c', 'd']) {
      assert.equal(await row(name).locator('p').getByText('Copy the link', { exact: true }).count(), 1, name);
      assert.equal(await row(name).getByText(ON_ITS_WAY, { exact: true }).count(), 0, name);
      assert.equal(await row(name).locator('input[readonly]').count(), 1, name);
    }
    assert.deepEqual(page.invitesSent[3], { email: 'd@example.com', role: 'guest' });
    await tab.waitForFunction((words: string[]) => words.every((w) => document.querySelector('section')?.textContent?.includes(w)), [ON_ITS_WAY, NOT_SENT]);
    assert.match(await pendingLine(tab, 'a@example.com'), new RegExp(ON_ITS_WAY));
    assert.match(await pendingLine(tab, 'd@example.com'), new RegExp(NOT_SENT));
  } finally { await page.close(); }
});
