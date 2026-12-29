import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { appHtml, appStyles } from '../../test/mounted/app-styles';

// Guests who lead a project or a team, mounted in Chromium with the network replaced:
// - Settings, People shows them to owners and admins in one line, and ends their lead after a question;
// - whoever is about to name a guest as lead reads what the guest gets with it.
// Made-up names only.
const web = fileURLToPath(new URL('../..', import.meta.url));
const require = createRequire(path.join(web, 'package.json'));
const { chromium } = require('playwright');
const { build } = require('esbuild');

const ORIGIN = 'http://127.0.0.1';
const TOKEN = `header.${Buffer.from(JSON.stringify({ id: 'viewer', org_id: 'org', sid: 's', jti: 'j' })).toString('base64url')}.signature`;

let browser: any;
let built: { js: string; css: string };
before(async () => {
  const at = (name: string) => JSON.stringify(path.join(web, 'src', name));
  const result = await build({
    stdin: {
      contents: `import { createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { AuthProvider } from ${at('lib/auth-context.tsx')};
import { Toasts } from ${at('components/toast.tsx')};
import { ProjectSettingsModal } from ${at('components/project-settings-modal.tsx')};
import People from ${at('app/(app)/settings/members/page.tsx')};
import Teams from ${at('app/(app)/settings/teams/page.tsx')};
window.__deftTestParams = {};
const project = { id: 'p1', name: 'Harbour', description: null, color: '#3b82f6', lead_id: 'viewer' };
const page = location.pathname === '/people' ? createElement(People) : location.pathname === '/teams' ? createElement(Teams)
  : createElement(ProjectSettingsModal, { project, onClose() {} });
createRoot(document.getElementById('root')).render(createElement(AuthProvider, null, page, createElement(Toasts)));`,
      resolveDir: web, loader: 'tsx',
    },
    bundle: true, write: false, platform: 'browser', format: 'iife', jsx: 'automatic', logLevel: 'silent',
    banner: { js: 'var process = { env: {} };' },
    alias: { '@': path.join(web, 'src') }, loader: { '.css': 'empty' },
    define: { 'process.env.NODE_ENV': '"test"', 'process.env.NEXT_PUBLIC_API_URL': JSON.stringify(ORIGIN) },
    plugins: [{ name: 'next-stubs', setup(b: any) { b.onResolve({ filter: /^next\/navigation$/ }, () => ({ path: path.join(web, 'test/mounted/next-navigation.tsx') })); } }],
  });
  built = { js: result.outputFiles[0].text, css: await appStyles(['src/app/(app)/settings', 'src/components']) };
  browser = await chromium.launch({ headless: true, ...(process.env.DEFT_TEST_BROWSER_EXECUTABLE ? { executablePath: process.env.DEFT_TEST_BROWSER_EXECUTABLE } : {}) });
});
after(async () => { await browser?.close(); });

const LEADING = [
  { id: 'ana', name: 'Ana Costa', avatar_url: null, projects: ['Harbour', 'Website'], teams: ['Print'] },
  { id: 'ben', name: 'Ben Ito', avatar_url: null, projects: [], teams: ['Site'] },
];
const person = (id: string, name: string, role: string) => ({
  id, name, email: `${id}@example.test`, role, kind: 'human', is_active: true, email_verified: true, avatar_url: null, title: null, profile_summary: null,
  expertise_tags: [], joined_at: '2026-01-01T00:00:00.000Z', last_seen_at: null, timezone: 'UTC', status_emoji: null, status_text: null,
  lifecycle_status: 'active', pending_invite_id: null, pending_invite_expires_at: null, agent: null,
  stats: { spaces: 1, assigned_tasks_open: 0, assigned_tasks_total: 0, led_projects: 0, wiki_pages: 0, active_mcp_tokens: 0, active_api_keys: 0, active_oauth_grants: 0 },
});
const PEOPLE = [person('viewer', 'Viewer', 'owner'), person('mia', 'Mia Lind', 'member'), person('ana', 'Ana Costa', 'guest'), person('ben', 'Ben Ito', 'guest')];
const TEAM = {
  id: 't1', name: 'Print', handle: 'print', type: 'function', visibility: 'org', is_archived: false, member_count: 0, resource_count: 0,
  description: null, color: null, lead_user_id: null, avatar_url: null, default_space_id: null, current_user_role: null,
};
const IN_TEAM = [['mia', 'Mia Lind'], ['ben', 'Ben Ito']].map(([id, name]) => ({ id: `place-${id}`, user_id: id, role: 'member', name, email: null, avatar_url: null, kind: 'human', title: null }));

type Server = { guests: typeof LEADING; inTeam: typeof IN_TEAM; calls: string[]; refuse?: boolean };
async function open(page: '/people' | '/teams' | '/project', options: { role?: string; guests?: typeof LEADING; inTeam?: typeof IN_TEAM; latePeople?: boolean; refuse?: boolean; width?: number } = {}) {
  const server: Server = { guests: options.guests ?? LEADING, inTeam: options.inTeam ?? [], calls: [], refuse: options.refuse };
  let showPeople = () => {};
  const people = options.latePeople ? new Promise<void>((resolve) => { showPeople = resolve; }) : null;
  const tab = await browser.newPage({ viewport: { width: options.width ?? 1280, height: 900 } });
  tab.setDefaultTimeout(8000);
  await tab.route('**/*', async (route: any) => {
    const { pathname } = new URL(route.request().url());
    const json = (body: unknown, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
    if (pathname === page) return route.fulfill({ contentType: 'text/html', body: appHtml({ theme: 'light', css: built.css }) });
    if (pathname === '/api/auth/me') return json({ user: { id: 'viewer', name: 'Viewer', email: 'v@example.test', timezone: 'UTC', role: options.role ?? 'owner' }, org: { id: 'org', name: 'Org', slug: 'org' } });
    if (!pathname.startsWith('/api/')) return route.abort();
    server.calls.push(`${route.request().method()} ${pathname}`);
    if (pathname === '/api/members/leading-guests') return json({ guests: server.guests });
    const ending = /^\/api\/members\/(\w+)\/end-leads$/.exec(pathname);
    if (ending) {
      if (server.refuse) return json({ error: 'This person is not a guest any more. Reload the page.', code: 'NOT_A_GUEST' }, 409);
      server.guests = server.guests.filter((guest) => guest.id !== ending[1]);
      return json({ success: true });
    }
    if (pathname === '/api/members/general-guests') return json({ room: null, guests: [], can_remove: true, remover_name: null });
    if (pathname === '/api/members/directory') return json({ members: PEOPLE, invites: [], summary: { active: PEOPLE.length, pending: 0, inactive: 0, agents: 0 } });
    if (pathname === '/api/members') {
      await people;
      return json(PEOPLE);
    }
    if (pathname === '/api/teams') return json([TEAM]);
    if (pathname === '/api/teams/t1') return json({ team: TEAM, lead: null, members: server.inTeam, resources: [], summary: { member_count: server.inTeam.length, agent_count: 0 } });
    const place = server.inTeam.findIndex((person) => pathname === `/api/teams/t1/members/${person.user_id}`);
    if (place >= 0) {
      server.inTeam = server.inTeam.with(place, { ...server.inTeam[place], role: JSON.parse(route.request().postData()).role });
      return json(server.inTeam[place]);
    }
    return json({ error: 'Not here', code: 'NOT_FOUND' }, 404);
  });
  await tab.goto(`${ORIGIN}${page}`);
  await tab.evaluate((token: string) => { localStorage.setItem('deft-access-token', token); localStorage.setItem('deft-refresh-token', token); }, TOKEN);
  await tab.addScriptTag({ content: built.js });
  return { tab, server, showPeople, button: (name: string) => tab.getByRole('button', { name, exact: true }) };
}
const focused = (tab: any) => tab.evaluate(() => document.activeElement?.getAttribute('aria-label') ?? document.activeElement?.textContent?.trim());

test('People shows in one line how many guests lead something, and names them when it is opened', async () => {
  const { tab, button, server } = await open('/people');
  await tab.getByRole('heading', { name: '2 guests lead a project or team' }).waitFor();
  assert.equal(await tab.getByText('Leads the', { exact: false }).filter({ visible: true }).count(), 0, 'closed at first');
  await button('Show the guests who lead').click();
  await tab.getByText('Leads the projects Harbour and Website, and the team Print').waitFor();
  await tab.getByText('Leads the team Site', { exact: true }).waitFor();
  assert.equal(await button('Hide the guests who lead').getAttribute('aria-expanded'), 'true');
  await button('Hide the guests who lead').click();
  assert.equal(await button('End lead of Ana Costa').count(), 0);
  assert.equal(server.calls.filter((call) => call.startsWith('POST')).length, 0);
  await tab.close();
});

test('a lead ends after a question that says what goes and what stays', async () => {
  const { tab, button, server } = await open('/people');
  await button('Show the guests who lead').click();
  await button('End lead of Ana Costa').click();
  const question = tab.getByRole('dialog');
  await question.getByText('End the lead of Ana Costa?').waitFor();
  assert.match(await question.textContent(), /no longer lead the projects Harbour and Website, and the team Print\. They stop seeing the tasks they saw only as lead\. Any place they have in a team stays, and so do the tasks given to them\./);
  await question.getByRole('button', { name: 'Cancel', exact: true }).click();
  assert.ok(!server.calls.some((call) => call.startsWith('POST')), 'nothing happens on Cancel');

  await button('End lead of Ana Costa').click();
  await question.getByRole('button', { name: 'End lead', exact: true }).click();
  await tab.getByText('Ana Costa no longer leads a project or team.').waitFor();
  assert.deepEqual(server.calls.filter((call) => call.startsWith('POST')), ['POST /api/members/ana/end-leads']);
  await tab.getByRole('heading', { name: '1 guest leads a project or team' }).waitFor();
  assert.equal(await focused(tab), 'Hide the guests who lead');

  await button('End lead of Ben Ito').click();
  await question.getByRole('button', { name: 'End lead', exact: true }).click();
  await tab.getByText('Ben Ito no longer leads a project or team.').waitFor();
  assert.equal(await tab.getByRole('heading', { name: /leads? a project or team/ }).count(), 0, 'with nobody in it the line is gone');
  assert.equal(await focused(tab), 'Ben Ito no longer leads a project or team.');
  await tab.close();
});

test('a refusal is said and the guest stays in the list', async () => {
  const { tab, button } = await open('/people', { refuse: true });
  await button('Show the guests who lead').click();
  await button('End lead of Ben Ito').click();
  await tab.getByRole('dialog').getByRole('button', { name: 'End lead', exact: true }).click();
  await tab.getByRole('alert').filter({ hasText: 'This person is not a guest any more. Reload the page.' }).waitFor();
  await tab.getByRole('heading', { name: '2 guests lead a project or team' }).waitFor();
  await tab.close();
});

test('no such guests: nothing to see; a member never asks', async () => {
  const quiet = await open('/people', { guests: [] });
  await quiet.tab.getByText('Mia Lind').first().waitFor();
  // The names can be on the page before this second request is on its way.
  const asked = () => quiet.server.calls.includes('GET /api/members/leading-guests');
  for (let tries = 0; tries < 80 && !asked(); tries += 1) await quiet.tab.waitForTimeout(100);
  assert.ok(asked());
  await quiet.tab.waitForTimeout(300);
  assert.equal(await quiet.tab.getByText(/leads? a project or team/).count(), 0);
  await quiet.tab.close();
  const member = await open('/people', { role: 'member' });
  await member.tab.getByText('Mia Lind').first().waitFor();
  await member.tab.waitForTimeout(500);
  assert.ok(!member.server.calls.includes('GET /api/members/leading-guests'));
  await member.tab.close();
});

test('on a phone long names wrap and the page does not scroll sideways', async () => {
  const long = 'Internationalcampaignlaunchpreparations'.repeat(2);
  const { tab, button } = await open('/people', { width: 390, guests: [{ ...LEADING[0]!, name: `Ana ${long}`, projects: [long] }] });
  await button('Show the guests who lead').click();
  const end = button(`End lead of Ana ${long}`);
  await end.waitFor();
  const box = await end.boundingBox();
  assert.ok(box.x >= 0 && box.x + box.width <= 390, JSON.stringify(box));
  assert.ok(await tab.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
  await tab.close();
});

test('whoever picks a guest as lead of a project reads what they will see', async () => {
  const { tab } = await open('/project');
  const lead = tab.getByRole('combobox', { name: /^Project lead/ });
  await lead.locator('option', { hasText: 'Ana Costa' }).waitFor({ state: 'attached' });
  const usual = 'The lead sees every task in the project and, unless they are a guest, can archive or delete it.';
  await tab.getByText(usual).waitFor();
  await lead.selectOption('ana');
  await tab.getByText('Ana Costa is a guest. As lead they will see every task in this project.').waitFor();
  await lead.selectOption('mia');
  await tab.getByText(usual).waitFor();
  await tab.close();
});

test('whoever picks a guest as lead of a team reads what they can do, in both places', async () => {
  const says = 'Ana Costa is a guest. As lead they can change this team and who is in it.';
  const { tab, button } = await open('/teams');
  await tab.getByTestId('team-add-member-select').selectOption('ana');
  assert.equal(await tab.getByText(says).count(), 0, 'a member of the team only');
  await tab.getByTestId('team-add-member-role').selectOption('lead');
  await tab.getByText(says).waitFor();
  await tab.getByTestId('team-add-member-select').selectOption('mia');
  assert.equal(await tab.getByText(says).count(), 0);

  await button('New team').click();
  await tab.locator('select').filter({ has: tab.locator('option', { hasText: 'No lead yet' }) }).selectOption('ana');
  await tab.getByText(says).waitFor();
  await tab.close();
});

test('a guest in the list of a team is made its lead only after the question, a member at once', async () => {
  const { tab, server, showPeople } = await open('/teams', { inTeam: IN_TEAM, latePeople: true });
  const saved = () => server.calls.filter((call) => call.startsWith('PATCH'));
  const becomesLead = (id: string) => tab.waitForFunction((testId: string) => (document.querySelector(`[data-testid="${testId}"]`) as HTMLSelectElement | null)?.value === 'lead', `team-member-role-${id}`);
  const role = (id: string) => tab.getByTestId(`team-member-role-${id}`);
  await role('ben').waitFor();
  assert.equal(await role('ben').isDisabled(), true, 'until the page knows who is a guest');
  showPeople();
  await role('ben').selectOption('lead');
  const question = tab.getByRole('dialog');
  await question.getByText('Ben Ito is a guest. As lead they can change this team and who is in it.').waitFor();
  await question.getByRole('button', { name: 'Cancel', exact: true }).click();
  await question.waitFor({ state: 'detached' });
  assert.equal(await role('ben').inputValue(), 'member', 'the picker shows what is saved');
  assert.deepEqual(saved(), []);
  await role('ben').selectOption('lead');
  await question.getByRole('button', { name: 'Make lead', exact: true }).click();
  await becomesLead('ben');
  assert.deepEqual(saved(), ['PATCH /api/teams/t1/members/ben']);
  await role('mia').selectOption('lead');
  await becomesLead('mia');
  assert.equal(await question.count(), 0);
  assert.deepEqual(saved(), ['PATCH /api/teams/t1/members/ben', 'PATCH /api/teams/t1/members/mia']);
  await tab.close();
});
