import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

// The real pages inside the real AuthProvider, mounted in Chromium, the network replaced:
// - an action the server refuses shows the server's own sentence, where the person is looking;
// - someone else's personal agent offers only what its owner's rule leaves to others: Pause, and Take over once the
//   owner has left. Its owner and shared agents keep every control;
// - a guest is not offered "Create agent", and a leaving member's work goes to nobody until somebody is picked.
// Made-up names only.
const web = fileURLToPath(new URL('../..', import.meta.url));
const require = createRequire(path.join(web, 'package.json'));
const { chromium } = require('playwright');
const { build } = require('esbuild');

const NEXT_STUBS: Record<string, string> = {
  'next/navigation': 'export const usePathname = () => window.location.pathname; export const useParams = () => window.__params ?? {}; export const useSearchParams = () => new URLSearchParams(window.location.search); export const useRouter = () => ({ push() {}, replace() {}, refresh() {}, back() {}, prefetch() {} }); export const redirect = () => {};',
  'next/link': "import { createElement } from 'react'; export default function Link({ href, children, prefetch, ...rest }) { return createElement('a', { href, ...rest }, children); }",
  'next/image': "import { createElement } from 'react'; export default function Image({ priority, ...rest }) { return createElement('img', rest); }",
};
const token = `header.${Buffer.from(JSON.stringify({ id: 'viewer', org_id: 'org', sid: 'session', jti: 'v1' })).toString('base64url')}.signature`;

const scripts = new Map<string, string>();
async function bundle(entry: string): Promise<string> {
  const known = scripts.get(entry);
  if (known) return known;
  const out = await build({
    stdin: {
      contents: `import { createElement } from 'react';
import { createRoot } from 'react-dom/client';
import Page from ${JSON.stringify(path.join(web, 'src/app/(app)', entry, 'page.tsx'))};
import { AuthProvider, useAuth } from ${JSON.stringify(path.join(web, 'src/lib/auth-context.tsx'))};
import { Toasts } from ${JSON.stringify(path.join(web, 'src/components/toast.tsx'))};
/** Says who the page is looked at by, once that is known: in the same drawing as the page. */
const Looking = () => createElement('output', { id: 'looking', hidden: true }, useAuth().user?.role ?? '');
createRoot(document.getElementById('root')).render(createElement(AuthProvider, null, createElement(Page), createElement(Toasts), createElement(Looking)));`,
      resolveDir: web,
      loader: 'tsx',
    },
    bundle: true, write: false, platform: 'browser', format: 'iife', jsx: 'automatic', logLevel: 'silent',
    banner: { js: 'var process = { env: {} };' },
    alias: { '@': path.join(web, 'src') },
    loader: { '.css': 'empty' },
    define: { 'process.env.NODE_ENV': '"test"', 'process.env.NEXT_PUBLIC_API_URL': '"http://127.0.0.1"' },
    plugins: [{
      name: 'next-stubs',
      setup(b: any) {
        b.onResolve({ filter: /^next\/(navigation|link|image)$/ }, (args: any) => ({ path: args.path, namespace: 'next-stub' }));
        b.onLoad({ filter: /.*/, namespace: 'next-stub' }, (args: any) => ({ contents: NEXT_STUBS[args.path], loader: 'js', resolveDir: web }));
      },
    }],
  });
  const script = out.outputFiles[0].text as string;
  scripts.set(entry, script);
  return script;
}

type Role = 'owner' | 'admin' | 'member' | 'guest';
type Call = { method: string; path: string; body: any };
type Refusal = { status: number; error?: string };
const refuse = (error: string, status = 403): Refusal => ({ status, error });
const isRefusal = (answer: unknown): answer is Refusal => typeof (answer as Refusal | null)?.status === 'number';

let browser: any;
before(async () => {
  browser = await chromium.launch({ headless: true, ...(process.env.DEFT_TEST_BROWSER_EXECUTABLE ? { executablePath: process.env.DEFT_TEST_BROWSER_EXECUTABLE } : {}) });
});
after(async () => { await browser?.close(); });

/** Mounts a page. `answer` gives each API call its body or a `refuse(...)`; undefined cuts the connection. */
async function mount(entry: string, role: Role, answer: (call: Call) => unknown, id = '') {
  const tab = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  tab.setDefaultTimeout(6000);
  const writes: Call[] = [];
  await tab.route('**/*', (route: any) => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.origin !== 'http://127.0.0.1') return route.abort();
    const json = (body: unknown, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
    if (url.pathname === '/page') return route.fulfill({ contentType: 'text/html', body: '<div id="root"></div>' });
    if (url.pathname === '/api/auth/me') return json({ user: { id: 'viewer', name: 'Viewer', email: 'v@example.test', timezone: 'UTC', role }, org: { id: 'org', name: 'Org', slug: 'org' } });
    const call: Call = { method: request.method(), path: url.pathname, body: request.postData() ? JSON.parse(request.postData()) : null };
    if (call.method !== 'GET') writes.push(call);
    const body = answer(call);
    if (body === undefined) return route.abort();
    return isRefusal(body) ? json({ error: body.error, code: 'REFUSED' }, body.status) : json(body);
  });
  await tab.goto('http://127.0.0.1/page');
  await tab.evaluate(({ access, params }: { access: string; params: Record<string, string> }) => {
    localStorage.setItem('deft-access-token', access);
    localStorage.setItem('deft-refresh-token', access);
    (window as any).__params = params;
  }, { access: token, params: { id, slug: id } });
  await tab.addScriptTag({ content: await bundle(entry) });
  return { tab, writes };
}

/** The message says exactly this, and is on the part of the page the person sees. */
async function seen(tab: any, message: string) {
  const alert = tab.getByRole('alert').filter({ hasText: message });
  await alert.waitFor();
  assert.equal((await alert.textContent()).trim(), message);
  await tab.waitForTimeout(100);
  const box = await alert.boundingBox();
  // Scrolling stops on whole pixels.
  assert.ok(box && box.y > -1 && box.y + box.height < 901, `in view: ${JSON.stringify(box)}`);
  return alert;
}
const button = (tab: any, name: string | RegExp) => tab.getByRole('button', { name, ...(typeof name === 'string' ? { exact: true } : {}) });
const count = async (tab: any, name: string | RegExp) => button(tab, name).count();

const profile = (owner: string | null, preset = 'private') => ({
  preset, owner_user_id: owner, owner_name: owner && owner !== 'viewer' ? 'Priya' : null, allowed_user_ids: [], allowed_team_ids: [],
  pickup_mode: 'listener', legacy_broad_project_access: false, last_verified_at: null, invoke_summary: 'Only the owner', resource_summary: '',
});
const agent = (id: string, name: string, extra: Record<string, unknown> = {}) => ({
  id, user_id: `user-${id}`, name, slug: id, role: 'project_manager', is_active: true, is_byoa: true, trust_level: 'standard',
  max_daily_actions: 50, daily_action_count: 3, avatar_url: null, created_at: '2026-11-01T00:00:00Z', last_heartbeat_at: null,
  last_mcp_call_at: null, last_work_outcome_at: null, byoa_model_info: null, heartbeat_enabled: false, heartbeat_interval_min: 30,
  runtime_kind: 'custom', wake_mode: 'poll', certification_status: 'token_issued', unhealthy: false, unhealthy_reason: null,
  disabled_tools: [], space_ids: [], management: { owner_only: false, can_manage: true }, owner_left: false,
  access_profile: profile('someone', 'workspace'), ...extra,
});
/** Someone's own Claude Code; `owner` null: they have left. */
const personal = (id: string, name: string, owner: string | null, extra: Record<string, unknown> = {}) => agent(id, name, {
  runtime_kind: 'claude_code', access_profile: profile(owner), viewer_can_use: owner === 'viewer', owner_left: owner === null, ...extra,
});
const MANAGED_BY_OWNER = 'Its owner manages this agent. Others can only pause it.';

// ── Skills ───────────────────────────────────────────────────────────────────────────────────────────────────────

test('a refused skill delete shows the reason, and the question says what happens to agents that have it', async () => {
  const skill = { id: 's1', org_id: 'org', name: 'Weekly digest', slug: 'weekly', description: '', icon: null, source: 'org', version: '1', agent_config: {}, project_config: {}, source_url: null, created_at: '2026-11-01T00:00:00Z' };
  const reason = 'This skill is installed on an agent only its owner can change.';
  const { tab } = await mount('skills/[slug]', 'member', ({ method, path: at }) => {
    if (at.endsWith('/stats')) return { installed_on_agents: 1, attached_to_projects: 0 };
    if (method === 'DELETE') return refuse(reason);
    return at === '/api/skills/weekly' ? skill : undefined;
  }, 'weekly');
  await button(tab, 'Delete').click();
  const question = await tab.getByRole('dialog').textContent();
  assert.match(question, /agents that have it stop using it/i);
  assert.doesNotMatch(question, /preserved/);
  await tab.getByRole('dialog').getByRole('button', { name: 'Delete', exact: true }).click();
  await seen(tab, reason);
  await tab.close();
});

// ── The agents list ──────────────────────────────────────────────────────────────────────────────────────────────

const LIST = 'settings/agent-employees';

test('the agents list offers another admin only Pause on someone’s personal agent, and its owner everything', async () => {
  const { tab } = await mount(LIST, 'admin', ({ path: at }) => (at === '/api/agent-employees' ? [
    personal('rowan', 'Rowan', 'priya'), personal('hazel', 'Hazel', 'priya', { is_active: false }), personal('mine', 'Mine', 'viewer', { is_active: false }),
    agent('fern', 'Fern', { is_active: false }), personal('alder', 'Alder', null),
  ] : undefined));
  await button(tab, 'Pause Rowan').waitFor();
  assert.equal(await count(tab, 'Delete Rowan'), 0);
  assert.equal(await count(tab, 'Resume Hazel'), 0);
  assert.equal(await count(tab, 'Delete Hazel'), 0);
  assert.equal(await tab.getByText(MANAGED_BY_OWNER, { exact: true }).count(), 2, 'one line on each');
  for (const name of ['Mine', 'Fern']) {
    assert.equal(await count(tab, `Resume ${name}`), 1, name);
    assert.equal(await count(tab, `Delete ${name}`), 1, name);
  }
  // The owner has left: it is taken over or paused, and deleted only after that.
  assert.equal(await count(tab, 'Take over Alder'), 1);
  assert.equal(await count(tab, 'Pause Alder now'), 1);
  assert.equal(await count(tab, 'Delete Alder'), 0);
  await tab.close();
});

test('a refused Pause, Resume or Delete says why on that agent’s row, with nothing to retry', async () => {
  const many = Array.from({ length: 30 }, (_, i) => agent(`a${i}`, `Agent ${String(i).padStart(2, '0')}`, { is_active: i % 2 === 0 }));
  const { tab } = await mount(LIST, 'admin', ({ method, path: at }) => {
    if (at === '/api/agent-employees') return many;
    return method === 'DELETE' ? refuse('Take it over before you delete it.', 409) : refuse(`Not yours: ${at.split('/').pop()}.`);
  });
  const row = (name: string) => tab.locator('.deft-soft-card').filter({ hasText: name });
  for (const [name, press, says] of [['Agent 28', 'Pause', 'Not yours: pause.'], ['Agent 29', 'Resume', 'Not yours: resume.']]) {
    await button(tab, `${press} ${name}`).click();
    await seen(tab, says!);
    assert.equal(await row(name!).getByRole('alert').count(), 1, 'on the row that was pressed');
  }
  await button(tab, 'Delete Agent 27').click();
  await button(tab, 'Confirm').click();
  await seen(tab, 'Take it over before you delete it.');
  assert.equal(await row('Agent 27').getByRole('alert').count(), 1);
  assert.equal(await tab.getByRole('alert').count(), 1, 'the older message is gone');
  assert.equal(await count(tab, 'Retry'), 0);
  await tab.close();
});

test('guests are not offered a new agent, on the list or on the governance page', async () => {
  for (const role of ['guest', 'member', 'admin'] as const) {
    for (const [entry, name] of [[LIST, 'Create agent'], ['settings/agent', 'Connect agent']] as const) {
      const { tab } = await mount(entry, role, ({ path: at }) => (at === '/api/agent-employees' ? [agent('fern', 'Fern')] : at === '/api/agent/actions' ? [] : undefined));
      await tab.getByText('Fern', { exact: true }).first().waitFor();
      const offer = tab.getByRole('link', { name, exact: true });
      // The list can be there before the page knows who is looking: until then nobody is offered it.
      await tab.locator('#looking').filter({ hasText: role }).waitFor({ state: 'attached' });
      assert.equal(await offer.count(), role === 'guest' ? 0 : 1, `${role}: ${name}`);
      await tab.close();
    }
  }
});

// ── The governance page ──────────────────────────────────────────────────────────────────────────────────────────

test('the governance page keeps clone, template, trust and delete for the owner of a personal agent, and shows a refusal', async () => {
  const { tab } = await mount('settings/agent', 'admin', ({ method, path: at }) => {
    if (at === '/api/agent-employees') return [personal('rowan', 'Rowan', 'priya'), personal('mine', 'Mine', 'viewer'), agent('fern', 'Fern')];
    if (at.endsWith('/turns')) return { turns: [] };
    if (method === 'POST' && at.endsWith('/clone')) return refuse('Agents cannot be copied today.', 409);
    return at === '/api/agent/actions' ? [] : undefined;
  });
  for (const [slug, name, allowed] of [['rowan', 'Rowan', false], ['mine', 'Mine', true], ['fern', 'Fern', true]] as const) {
    await tab.getByTestId(`employee-menu-${slug}`).click();
    const clone = button(tab, 'Clone agent');
    assert.equal(await clone.isEnabled(), allowed, `${slug}: clone`);
    assert.equal(await button(tab, 'Save as template').isEnabled(), allowed, `${slug}: template`);
    if (!allowed) assert.equal(await clone.getAttribute('title'), MANAGED_BY_OWNER);
    await tab.keyboard.press('Escape');
    await button(tab, `Open drawer for ${name}`).press('Enter');
    const drawer = tab.getByTestId('employee-drawer');
    assert.equal(await drawer.getByTestId('delete-employee-btn').count(), allowed ? 1 : 0, `${slug}: delete`);
    assert.equal(await drawer.getByTestId('upgrade-autonomous-btn').count(), allowed ? 1 : 0, `${slug}: trust`);
    assert.equal(await drawer.getByText(MANAGED_BY_OWNER, { exact: true }).count(), allowed ? 0 : 1, `${slug}: one line`);
    await tab.getByTestId('drawer-close').click();
  }
  await tab.getByTestId('employee-menu-fern').click();
  await button(tab, 'Clone agent').click();
  const said = tab.getByRole('alert').filter({ hasText: 'Agents cannot be copied today.' });
  await said.waitFor();
  assert.doesNotMatch(await said.textContent(), /409|HTTP/);
  await tab.close();
});

// ── One agent’s pages ────────────────────────────────────────────────────────────────────────────────────────────

const failedEvent = { id: 'failed', kind: 'mention', status: 'failed', delivery_count: 1, created_at: '2026-11-01T00:00:00Z' };
const developer = (employee: ReturnType<typeof agent>) => ({
  employee: { ...employee, access_profile: undefined, viewer_can_use: undefined }, management: employee.management,
  viewer_can_use: (employee as { viewer_can_use?: boolean }).viewer_can_use ?? false,
  certification: { id: 'c', status: 'pending', nonce: 'n', required_tools: [], failure_reason: null, instructions: '' },
  mcp_endpoint_url: 'http://127.0.0.1/api/mcp/v1', channel_endpoint_url: 'http://127.0.0.1/api/agent-channel/v1',
  channel: {
    connection: null, token: null, recovery: { state: 'setup_required', title: 'Set it up', detail: 'It has not started yet.', action: 'none' },
    queue: { pending: 1, failed: 1 }, metrics: { sample_count: 0, delivery: {}, completion: {} },
  },
  runtime_setup: { runtime_kind: employee.runtime_kind, tool_call_names: [], setup_steps: [], commands: [], troubleshooting: [] },
  document_access: { token: true, read: true, write: false },
  diagnostics: { activity: [], recent_mcp_calls: [], recent_cooperative_log: [], recent_channel_events: [failedEvent, { ...failedEvent, id: 'waiting', status: 'pending' }] },
});
const KEYS = ['Create connection key', 'Save access', 'Create channel key', 'Start', 'Retry'];

test('the Developer page offers no keys, setup code, document access, check or retry for someone else’s personal agent', async () => {
  for (const [who, employee, allowed] of [
    ['someone else’s', personal('rowan', 'Rowan', 'priya'), false],
    ['one whose owner has left', personal('rowan', 'Rowan', null), false],
    ['the viewer’s own', personal('rowan', 'Rowan', 'viewer'), true],
    ['a shared agent', agent('rowan', 'Rowan'), true],
  ] as const) {
    const { tab } = await mount(`${LIST}/[id]/developer`, 'admin', ({ path: at }) => (at.endsWith('/developer') ? developer(employee) : undefined), 'rowan');
    await tab.getByText('Channel events', { exact: true }).waitFor();
    for (const name of KEYS) assert.equal(await count(tab, name), allowed ? 1 : 0, `${who}: ${name}`);
    // The steps that hand out a setup code.
    assert.equal(await tab.getByRole('heading', { name: 'Start Rowan on your computer' }).count(), who === 'the viewer’s own' ? 1 : 0, `${who}: setup code`);
    assert.equal(await tab.getByRole('checkbox', { name: 'Can read workspace documents' }).isEnabled(), allowed, `${who}: documents`);
    assert.equal(await button(tab, 'Cancel').isEnabled(), true, `${who}: waiting work can be cancelled`);
    assert.equal(await tab.getByText(MANAGED_BY_OWNER, { exact: true }).count(), who === 'someone else’s' ? 1 : 0, `${who}: one line`);
    if (employee.owner_left) assert.equal(await count(tab, 'Take over Rowan'), 1);
    await tab.close();
  }
});

test('the Developer page shows the server’s sentence for a refused key, access change or cancel, in view', async () => {
  const { tab } = await mount(`${LIST}/[id]/developer`, 'admin', ({ method, path: at }) => {
    if (method === 'GET') return at.endsWith('/developer') ? developer(agent('fern', 'Fern', { last_mcp_call_at: '2026-12-01T00:00:00Z' })) : undefined;
    return refuse(at.endsWith('/regenerate-token') ? 'You left this workspace a moment ago.' : at.endsWith('/regenerate-channel-token') ? 'This agent has no owner now.'
      : at.endsWith('/document-access') ? 'You cannot open these documents yourself.' : 'That work is already done.');
  }, 'fern');
  // A key in use is replaced after a question; the button that asked has the focus again, and the reason stays in view.
  await button(tab, 'Regenerate').first().click();
  await tab.getByRole('dialog').getByRole('button', { name: 'Make new key' }).click();
  await seen(tab, 'You left this workspace a moment ago.');
  assert.equal(await tab.evaluate(() => document.activeElement?.textContent?.trim()), 'Regenerate');
  await button(tab, 'Create channel key').click();
  await seen(tab, 'This agent has no owner now.');
  await tab.getByRole('checkbox', { name: 'Can read workspace documents' }).uncheck();
  await button(tab, 'Save access').click();
  await seen(tab, 'You cannot open these documents yourself.');
  await button(tab, 'Cancel').click();
  await seen(tab, 'That work is already done.');
  await tab.close();
});

test('the access page is read-only for someone else’s personal agent, and a refused save is in view', async () => {
  const open = (employee: ReturnType<typeof agent>) => mount(`${LIST}/[id]/access`, 'admin', ({ method, path: at }) => {
    if (method !== 'GET') return refuse(at.endsWith('/access-preset') ? 'This agent cannot be shared.' : 'Pick a channel you are in.', 400);
    if (at === '/api/agent-employees/rowan') return employee;
    return at.startsWith('/api/') ? Array.from({ length: at === '/api/members' ? 60 : 0 }, (_, i) => ({ id: `p${i}`, name: `Person ${i}`, kind: 'human' })) : undefined;
  }, 'rowan');
  // Shared before the rule: the page still has the choice, which only its owner may change.
  const others = await open(personal('rowan', 'Rowan', 'priya', { access_profile: profile('priya', 'workspace') }));
  await others.tab.getByText(MANAGED_BY_OWNER, { exact: true }).first().waitFor();
  assert.equal(await count(others.tab, /^(Save|Preview changes|Save changes)/), 0);
  await others.tab.close();

  const own = await open(personal('rowan', 'Rowan', 'viewer'));
  await button(own.tab, 'Save').waitFor();
  await own.tab.close();

  const shared = await open(agent('rowan', 'Rowan', { access_profile: profile('someone') }));
  await button(shared.tab, 'Save').click();
  await seen(shared.tab, 'Pick a channel you are in.');
  await button(shared.tab, 'Preview changes').click();
  await seen(shared.tab, 'This agent cannot be shared.');
  await shared.tab.close();
});

test('the webhooks page shows why one was not made or revoked, and offers neither for someone else’s personal agent', async () => {
  const hooks = Array.from({ length: 20 }, (_, i) => ({ id: `h${i}`, slug: `hook-${i}`, label: `Hook ${i}`, enabled: true, last_fired_at: null, fire_count: 0, created_at: '2026-11-01T00:00:00Z' }));
  const open = (employee: ReturnType<typeof agent>) => mount(`${LIST}/[id]/webhooks`, 'admin', ({ method, path: at }) => {
    if (method === 'DELETE') return refuse('This webhook belongs to another agent now.', 409);
    if (method === 'POST') return refuse('This agent has too many webhooks.', 409);
    return at === '/api/agent-webhooks' ? { webhooks: hooks } : employee;
  }, 'rowan');
  const shared = await open(agent('rowan', 'Rowan'));
  await button(shared.tab, 'Revoke webhook Hook 19').click();
  await shared.tab.getByRole('dialog').getByRole('button', { name: 'Revoke webhook' }).click();
  await seen(shared.tab, 'This webhook belongs to another agent now.');
  await button(shared.tab, 'Create webhook').click();
  await seen(shared.tab, 'This agent has too many webhooks.');
  await shared.tab.close();

  const others = await open(personal('rowan', 'Rowan', 'priya'));
  await others.tab.getByText(MANAGED_BY_OWNER, { exact: true }).waitFor();
  assert.equal(await count(others.tab, 'Create webhook'), 0);
  assert.equal(await count(others.tab, /^Revoke webhook/), 0);
  await others.tab.close();
});

test('the usage page offers another admin no reset or restart of someone’s personal agent', async () => {
  const open = (employee: ReturnType<typeof agent>) => mount(`${LIST}/[id]/heartbeats`, 'admin', ({ method, path: at }) => {
    if (method === 'POST') return refuse('Its count was reset a minute ago.', 409);
    return at.endsWith('/heartbeats') ? { turns: [] } : employee;
  }, 'rowan');
  const others = await open(personal('rowan', 'Rowan', 'priya', { unhealthy: true }));
  await others.tab.getByText(MANAGED_BY_OWNER, { exact: true }).waitFor();
  assert.equal(await count(others.tab, 'Reset action count'), 0);
  assert.equal(await count(others.tab, 'Restart'), 0);
  assert.match(await others.tab.locator('body').textContent(), /until its owner restarts it/);
  await others.tab.close();

  const shared = await open(agent('rowan', 'Rowan', { unhealthy: true }));
  await button(shared.tab, 'Restart').waitFor();
  await button(shared.tab, 'Reset action count').click();
  await shared.tab.getByRole('dialog').getByRole('button', { name: /^Reset/ }).click();
  await seen(shared.tab, 'Its count was reset a minute ago.');
  await shared.tab.close();
});

test('an agent started with the setup code is said to start only on a schedule, where its schedule, webhooks and triggers are', async () => {
  const says = 'Claude Code and Codex connected with the setup code answer mentions, tasks and comments. A schedule can start them, at a set time or with a webhook. Heartbeats and triggers do not yet.';
  const saysOwn = 'Claude Code and Codex connected with the setup code answer mentions, tasks and comments. They do not start on a schedule, webhook, heartbeat or trigger.';
  const [called, seenAt] = ['2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z'];
  const kinds = [
    ['not started yet', personal('rowan', 'Rowan', 'viewer'), null, 1],
    ['started', personal('rowan', 'Rowan', 'viewer', { runtime_kind: 'codex', last_mcp_call_at: called }), { last_seen_at: seenAt }, 1],
    // It calls Deft with its own key and collects its waiting work itself.
    ['connected another way', personal('rowan', 'Rowan', 'viewer', { last_mcp_call_at: called }), null, 0],
    ['another runtime', agent('rowan', 'Rowan', { last_mcp_call_at: called }), null, 0],
    ['a member\'s own', personal('rowan', 'Rowan', 'viewer', { personal_agent: 'claude', can_have_schedules: false }), null, 1],
    ['a member\'s own, started', personal('rowan', 'Rowan', 'viewer', { personal_agent: 'codex', runtime_kind: 'codex', last_mcp_call_at: called, can_have_schedules: false }), { last_seen_at: seenAt }, 1],
  ] as const;
  for (const [what, employee, connection, times] of kinds) {
    const listed = { ...employee, trigger_subscriptions: ['member.joined'], channel_last_seen_at: connection?.last_seen_at ?? null };
    const open = (entry: string) => mount(entry, 'admin', ({ path: at }) => {
      if (at === '/api/agent-employees') return [listed];
      if (at.endsWith('/developer')) return { ...developer(employee), channel: { ...developer(employee).channel, connection } };
      if (at === '/api/agent-webhooks') return { webhooks: [] };
      return at.endsWith('/heartbeats') ? { turns: [] } : at === '/api/agent-employees/rowan' ? employee : undefined;
    }, 'rowan');
    const own = 'can_have_schedules' in employee;
    const note = (tab: any) => tab.getByText(own ? saysOwn : says, { exact: true });
    const pages = [[`${LIST}/[id]/webhooks`, 'Create webhook'], [`${LIST}/[id]/heartbeats`, 'Reset action count'], ['settings/agent', 'Open drawer for Rowan']] as const;
    for (const [entry, ready] of pages) {
      const { tab } = await open(entry);
      await button(tab, ready).waitFor();
      if (times) await note(tab).waitFor(); else await tab.waitForTimeout(300);
      assert.equal(await note(tab).count(), times, `${what}: ${entry}`);
      assert.equal(await tab.getByText(own ? says : saysOwn, { exact: true }).count(), 0, `${what}: ${entry} says nothing else`);
      assert.equal(await button(tab, ready).isEnabled(), true, `${what}: ${entry} stays usable`);
      await tab.close();
    }
  }
  // Also where a new one is told how it is started.
  const { tab } = await mount(`${LIST}/create`, 'admin', ({ path: at }) => (at.startsWith('/api/') ? [] : undefined));
  await tab.getByLabel('Wake mode').waitFor();
  assert.equal(await tab.getByText(says, { exact: true }).count(), 1);
  await tab.getByRole('button', { name: /^Custom Agent/ }).click();
  assert.equal(await tab.getByText(says, { exact: true }).count(), 0);
  await tab.close();
});

test('only an agent that can have schedules shows them on its Developer page and speaks of them on its Webhooks page', async () => {
  for (const [employee, shown] of [[personal('rowan', 'Rowan', 'viewer', { can_have_schedules: true }), 1], [agent('rowan', 'Rowan', { can_have_schedules: true }), 1],
    [personal('rowan', 'Rowan', 'viewer', { personal_agent: 'claude', can_have_schedules: false }), 0]] as const) {
    let asked = 0;
    const open = (entry: string) => mount(entry, 'admin', ({ path: at }) => {
      if (at === '/api/agent-schedules') { asked += 1; return { agent: { id: 'rowan', name: 'Rowan', own_program: true, can_add: true }, rooms: [], webhooks: [], schedules: [], timezone: 'UTC' }; }
      if (at.endsWith('/developer')) return { ...developer(employee), employee };
      return at === '/api/agent-webhooks' ? { webhooks: [] } : at === '/api/agent-employees/rowan' ? employee : undefined;
    }, 'rowan');
    const page = await open(`${LIST}/[id]/developer`);
    await page.tab.getByText('Employee slug', { exact: true }).waitFor();
    if (shown) await button(page.tab, 'Add schedule').waitFor(); else await page.tab.waitForTimeout(300);
    assert.deepEqual([await page.tab.getByRole('heading', { name: 'Schedules' }).count(), asked > 0], [shown, shown === 1]);
    await page.tab.close();
    const hooks = await open(`${LIST}/[id]/webhooks`);
    await button(hooks.tab, 'Create webhook').waitFor();
    if (shown) await hooks.tab.getByText(/starts that schedule instead/).waitFor(); else await hooks.tab.waitForTimeout(300);
    assert.equal(await hooks.tab.getByText(/starts that schedule instead/).count(), shown);
    await hooks.tab.close();
  }
});

test('the Webhooks page says which webhooks start a schedule', async () => {
  const hook = (id: string, schedules: string | null) => ({ id, agent_employee_id: 'fern', slug: `slug-${id}`, label: id, enabled: true, last_fired_at: null, fire_count: 0, created_at: '2026-12-01T00:00:00Z', schedules });
  const { tab } = await mount(`${LIST}/[id]/webhooks`, 'admin', ({ path: at }) => (at === '/api/agent-webhooks' ? { webhooks: [hook('Orders', 'on'), hook('Old', 'off'), hook('Other', null)] }
    : at === '/api/agent-employees/fern' ? agent('fern', 'Fern') : undefined), 'fern');
  const row = (label: string) => tab.locator('.deft-soft-card').filter({ has: tab.getByText(label, { exact: true }) });
  await row('Orders').getByText('Calls start a schedule.', { exact: true }).waitFor();
  await row('Old').getByText('Calls start nothing now: its schedule is not on.', { exact: true }).waitFor();
  assert.equal(await row('Other').getByText(/Calls start/).count(), 0);
  await tab.close();
});

// ── People ───────────────────────────────────────────────────────────────────────────────────────────────────────

const stats = { spaces: 0, assigned_tasks_open: 0, assigned_tasks_total: 0, led_projects: 0, wiki_pages: 0, active_mcp_tokens: 0, active_api_keys: 0, active_oauth_grants: 0 };
const person = (id: string, name: string, extra: Record<string, unknown> = {}) => ({
  id, name, email: `${id}@example.test`, kind: 'human', avatar_url: null, title: null, profile_summary: null, expertise_tags: [], timezone: 'UTC',
  status_emoji: null, status_text: null, last_seen_at: null, email_verified: true, role: 'member', owner_only: false, is_active: true, joined_at: null,
  lifecycle_status: 'active', pending_invite_id: null, pending_invite_expires_at: null, stats, agent: null, ...extra,
});
const agentPerson = (employee: ReturnType<typeof agent>) => person(employee.user_id, employee.name, {
  kind: 'agent', email: null, agent: { id: employee.id, name: employee.name, role: employee.role, trust_level: 'standard', runtime_kind: employee.runtime_kind, certification_status: null, is_active: true, unhealthy: false, last_mcp_call_at: null, last_heartbeat_at: null },
});
const EMPLOYEES = [personal('rowan', 'Rowan', 'priya'), personal('mine', 'Mine', 'viewer'), agent('fern', 'Fern'), personal('alder', 'Alder', null)];
const PEOPLE = [...EMPLOYEES.map(agentPerson), person('ines', 'Ines'), person('leaver', 'Lea Leaver'), person('ola', 'Ola')];
const invite = { id: 'i1', email: 'new@example.test', role: 'member', status: 'pending', expires_at: null, inviter_name: 'Viewer', user_id: null };

/** `writes` answers what the page sends; `left` is what a leaving member leaves behind. */
function people(writes: (call: Call) => unknown, left: Record<string, unknown> = {}, drive = false, leaves: string | null = null) {
  return mount('settings/members', 'admin', (call) => {
    const { method, path: at } = call;
    if (method !== 'GET') return writes(call);
    if (at === '/api/members/directory') return { members: PEOPLE, invites: [invite], summary: { active: 7, pending: 1, inactive: 0, agents: 4 } };
    if (at === '/api/members/seats') return { hosted: false };
    if (at === '/api/agent-employees') return EMPLOYEES;
    if (at.endsWith('/offboarding-preview')) {
      const answered = writes(call);
      return answered ?? {
        leaves_as_guest: leaves, personal_drive_with_documents: drive, cannot_hold_drive_ids: drive ? ['ines'] : [],
        revoke_now: { spaces: [], teams: [], groups: [], secondary_task_assignments: 0, active_mcp_tokens: 0, active_api_keys: 0, active_oauth_grants: 0 },
        needs_reassignment: { primary_open_tasks: [], led_projects: [], led_teams: [] },
        counts: { spaces: 0, teams: 0, groups: 0, primary_open_tasks: 0, secondary_task_assignments: 0, led_projects: 0, led_teams: 0, active_mcp_tokens: 0, active_api_keys: 0, active_oauth_grants: 0, ...left },
      };
    }
    const detail = /^\/api\/members\/([^/]+)\/detail$/.exec(at);
    if (detail) return { member: PEOPLE.find((one) => one.id === detail[1]), spaces: [], open_tasks: [], led_projects: [], pending_invites: [], mcp_tokens: [], oauth_grants: [] };
    return undefined;
  });
}
async function select(tab: any, name: string) {
  await tab.getByRole('button', { name: new RegExp(`^(?!Reissue|Revoke).*${name}`) }).first().click();
  await tab.getByRole('heading', { level: 3, name, exact: true }).waitFor();
}
/** The card that holds "Admin actions": what is said there stands beside the buttons. */
const adminActions = (tab: any) => tab.getByText('Admin actions', { exact: true }).locator('xpath=..');

test('People: a refused role change, recovery link or invite says why beside what was pressed', async () => {
  const { tab } = await people(({ method, path: at }) => {
    if (at.endsWith('/offboarding-preview')) return refuse('You cannot see what this person holds.');
    if (method === 'PATCH') return refuse('This role needs another seat.', 409);
    if (at.endsWith('/recovery-url')) return refuse('This person signs in with Google.', 400);
    if (at.endsWith('/reissue')) return refuse('This invite was used a minute ago.', 409);
    return method === 'DELETE' ? refuse('Only the person who sent it can revoke it.') : undefined;
  });
  await select(tab, 'Ines');
  const card = adminActions(tab).locator('xpath=..');
  await card.getByRole('button', { name: 'Member', exact: true }).click();
  await button(tab, 'Admin').click();
  await seen(tab, 'This role needs another seat.');
  assert.equal(await card.getByRole('alert').count(), 1, 'beside the role');
  // Making someone a guest asks the server first; its answer is shown as it is.
  await card.getByRole('button', { name: 'Member', exact: true }).click();
  await button(tab, 'Guest').click();
  await seen(tab, 'You cannot see what this person holds.');
  await button(tab, 'Recovery link').click();
  await seen(tab, 'This person signs in with Google.');
  assert.equal(await card.getByRole('alert').count(), 1);
  await select(tab, 'Ola');
  assert.equal(await tab.getByRole('alert').count(), 0, 'not said about the next person');

  const row = tab.getByText('new@example.test', { exact: true }).locator('xpath=../..');
  await button(tab, 'Reissue').click();
  await seen(tab, 'This invite was used a minute ago.');
  assert.equal(await row.getByRole('alert').count(), 1, 'on the invite’s row');
  await button(tab, 'Revoke').click();
  await seen(tab, 'Only the person who sent it can revoke it.');
  assert.equal(await row.getByRole('alert').count(), 1);
  await tab.close();
});

test('People: before somebody becomes a guest, it says which room they leave', async () => {
  for (const [room, said] of [['general', 'They leave #general and see only the rooms they are in.'], [null, 'They see only the rooms they are in.']] as const) {
    const asked: string[] = [];
    const { tab } = await people(({ method, path: at }) => { if (method !== 'GET') asked.push(`${method} ${at}`); return undefined; }, {}, false, room);
    await select(tab, 'Ines');
    await adminActions(tab).locator('xpath=..').getByRole('button', { name: 'Member', exact: true }).click();
    await button(tab, 'Guest').click();
    const question = tab.getByRole('dialog', { name: 'Make Ines a guest?' });
    await question.getByText(said, { exact: true }).waitFor();
    assert.deepEqual(asked, [], 'nothing changes before the answer');
    await question.getByRole('button', { name: 'Confirm', exact: true }).click();
    await question.waitFor({ state: 'detached' });
    await tab.waitForTimeout(100);
    assert.deepEqual(asked, ['PATCH /api/members/ines']);
    await tab.close();
  }
});

test('People: before somebody becomes a guest, it says which projects and teams they stop leading', async () => {
  for (const [projects, projectCount, teams, teamCount, said] of [
    [['Apollo'], 1, [], 0, 'The project Apollo will have no lead.'],
    [['Apollo', 'Hermes'], 2, ['Press'], 1, 'The projects Apollo and Hermes will have no lead. They stop leading the team Press.'],
    [['Apollo', 'Hermes', 'Juno'], 15, [], 0, 'The projects Apollo, Hermes, Juno, and 12 more will have no lead.'],
    [['Apollo', 'Mars (in the trash)'], 2, ['Press (archived)'], 1, 'The projects Apollo and Mars (in the trash) will have no lead. They stop leading the team Press (archived).'],
    [[], 0, ['Press', 'Sales', 'Stage'], 4, 'They stop leading the teams Press, Sales, Stage, and 1 more.'],
  ].map((row) => [...row.slice(0, 4), `They see only the rooms they are in. ${row[4]}`]) as Array<[string[], number, string[], number, string]>) {
    const { tab } = await people(({ path: at }) => (at.endsWith('/offboarding-preview') ? {
      leaves_as_guest: null, personal_drive_with_documents: false, cannot_hold_drive_ids: [],
      stops_leading_teams: { names: teams, count: teamCount }, stops_leading_projects: { names: projects, count: projectCount },
      revoke_now: { agents: [], teams: [] },
      needs_reassignment: { primary_open_tasks: [], led_projects: [], led_teams: [] },
      counts: { led_projects: 0, led_teams: 0 },
    } : undefined));
    await select(tab, 'Ines');
    await adminActions(tab).locator('xpath=..').getByRole('button', { name: 'Member', exact: true }).click();
    await button(tab, 'Guest').click();
    await tab.getByRole('dialog', { name: 'Make Ines a guest?' }).getByText(said, { exact: true }).waitFor();
    await tab.close();
  }
});

test('People: someone else’s personal agent has no role or Remove, one line says why; its owner’s and shared ones do', async () => {
  const { tab } = await people(() => undefined);
  for (const [name, allowed] of [['Fern', true], ['Mine', true], ['Rowan', false], ['Alder', false]] as const) {
    await select(tab, name);
    const card = adminActions(tab).locator('xpath=..');
    if (!allowed) await card.getByText(name === 'Alder' ? /Its owner has left/ : MANAGED_BY_OWNER).waitFor();
    assert.equal(await card.getByRole('button', { name: 'Member', exact: true }).count(), allowed ? 1 : 0, `${name}: role`);
    assert.equal(await card.getByRole('button', { name: 'Remove', exact: true }).count(), allowed ? 1 : 0, `${name}: remove`);
  }
  await tab.close();
});

test('People: a leaving member’s work goes to nobody until somebody is picked, and others’ personal agents are not offered', async () => {
  const { tab, writes } = await people(({ method }) => (method === 'DELETE' ? refuse('Ines is paused. Choose somebody else.', 400) : undefined), { primary_open_tasks: 2 }, true);
  await select(tab, 'Lea Leaver');
  await button(tab, 'Remove').click();
  const picker = tab.getByTestId('offboarding-replacement-select');
  await picker.waitFor();
  const red = button(tab, 'Transfer and remove');
  const offered = () => picker.locator('option').evaluateAll((options: HTMLOptionElement[]) => options.map((option) => option.value));
  assert.equal(await picker.inputValue(), '', 'nobody is chosen');
  assert.deepEqual(await offered(), ['', 'user-mine', 'user-fern', 'ines', 'ola']);
  await tab.getByTestId('offboarding-drive-freeze').check();
  assert.equal(await red.isDisabled(), true, 'the work still needs somebody');
  await picker.selectOption('ines');
  assert.equal(await red.isEnabled(), true);
  // Ines cannot hold the drive, so handing it over asks again instead of taking the next name.
  await tab.getByTestId('offboarding-drive-hand-over').check();
  assert.deepEqual(await offered(), ['', 'user-mine', 'user-fern', 'ola']);
  assert.equal(await picker.inputValue(), '');
  assert.equal(await red.isDisabled(), true);
  assert.equal(await tab.getByTestId('offboarding-personal-drive').count(), 0, 'nothing is promised before a choice');
  await picker.selectOption('ola');
  assert.equal((await tab.getByTestId('offboarding-personal-drive').textContent()).trim(), 'Their personal drive goes to Ola.');
  await red.click();
  await seen(tab, 'Ines is paused. Choose somebody else.');
  assert.deepEqual(writes.map((call) => call.body), [{ replacement_user_id: 'ola', personal_drive: 'hand_over' }]);
  await tab.close();
});

// ── Teams ────────────────────────────────────────────────────────────────────────────────────────────────────────

test('Teams: a refused change is brought into view with the server’s sentence', async () => {
  const roster = Array.from({ length: 30 }, (_, i) => ({ id: `tm${i}`, user_id: `p${i}`, name: `Person ${i}`, email: null, title: null, kind: 'human', role: 'member', avatar_url: null }));
  const team = { id: 't1', name: 'Press', handle: 'press', type: 'function', description: null, visibility: 'org', is_archived: false, member_count: 30, resource_count: 0, lead_user_id: null, current_user_role: 'lead' };
  const { tab } = await mount('settings/teams', 'admin', ({ method, path: at }) => {
    if (method === 'PATCH') return refuse('Only the owner of this agent can change its role here.');
    if (method === 'DELETE') return refuse('The last lead cannot leave.', 409);
    if (at === '/api/members') return [];
    if (at === '/api/teams') return [team];
    if (at === '/api/teams/t1') return { team, lead: null, members: roster, resources: [], summary: { member_count: 30, agent_count: 0 } };
    return undefined;
  });
  await tab.getByTestId('team-member-role-p29').selectOption('lead');
  await seen(tab, 'Only the owner of this agent can change its role here.');
  await tab.getByTestId('team-member-remove-p29').click();
  await seen(tab, 'The last lead cannot leave.');
  await tab.close();
});

test('Teams: the line under the name says who leads it, every one of them', async () => {
  const person = (id: string, name: string, role: string) => ({ id: `tm-${id}`, user_id: id, name, email: null, title: null, kind: 'human', role, avatar_url: null });
  const team = { id: 't1', name: 'Press', handle: 'press', type: 'function', description: null, visibility: 'org', is_archived: false, member_count: 3, resource_count: 0, lead_user_id: null, current_user_role: null };
  const ana = { id: 'p1', name: 'Ana', email: null, avatar_url: null };
  for (const [lead, members, line] of [
    [null, [person('p1', 'Ana', 'member')], '#press - Lead: No lead yet'],
    [ana, [person('p1', 'Ana', 'lead'), person('p2', 'Ben', 'member')], '#press - Lead: Ana'],
    [ana, [person('p2', 'Ben', 'lead'), person('p1', 'Ana', 'lead')], '#press - Leads: Ana, Ben'],
    [null, [person('p1', 'Ana', 'member'), person('p2', 'Ben', 'lead')], '#press - Lead: Ben'],
  ] as const) {
    const shown = { ...team, lead_user_id: lead?.id ?? null };
    const { tab } = await mount('settings/teams', 'admin', ({ path: at }) => at === '/api/teams' ? [shown]
      : at === '/api/teams/t1' ? { team: shown, lead, members, resources: [], summary: { member_count: members.length, agent_count: 0 } } : undefined);
    await tab.getByText(line, { exact: true }).waitFor();
    await tab.close();
  }
});
