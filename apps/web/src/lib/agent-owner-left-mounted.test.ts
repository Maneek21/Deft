import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { appStyles } from '../../test/mounted/app-styles';

// The real settings pages inside the real AuthProvider, mounted in Chromium:
// an agent whose owner has left says so on the agents list and on its access
// page, with Take over and Pause for someone who may manage it; the access
// preview says how many waiting requests will stop; and removing a person
// names the agents that stop and the number of keys that end.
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

async function bundle(entry: string): Promise<string> {
  const out = await build({
    stdin: {
      contents: `import { createElement } from 'react';
import { createRoot } from 'react-dom/client';
import Page from ${JSON.stringify(path.join(web, entry))};
import { AuthProvider } from ${JSON.stringify(path.join(web, 'src/lib/auth-context.tsx'))};
createRoot(document.getElementById('root')).render(createElement(AuthProvider, null, createElement(Page)));`,
      resolveDir: web,
      loader: 'tsx',
    },
    bundle: true, write: false, platform: 'browser', format: 'iife', jsx: 'automatic',
    banner: { js: 'var process = { env: {} };' },
    alias: { '@': path.join(web, 'src') },
    define: { 'process.env.NODE_ENV': '"test"', 'process.env.NEXT_PUBLIC_API_URL': '"http://127.0.0.1"' },
    plugins: [{
      name: 'next-stubs',
      setup(b: any) {
        b.onResolve({ filter: /^next\/(navigation|link|image)$/ }, (args: any) => ({ path: args.path, namespace: 'next-stub' }));
        b.onLoad({ filter: /.*/, namespace: 'next-stub' }, (args: any) => ({ contents: NEXT_STUBS[args.path], loader: 'js', resolveDir: web }));
      },
    }],
  });
  return out.outputFiles[0].text;
}

type Call = { method: string; path: string; body: any };
/** Mounts a page. `answer` gives each API call its body, or an error as `[status, body]`. */
async function mount(browser: any, script: string, role: string, params: Record<string, string>, answer: (call: Call) => unknown) {
  const tab = await browser.newPage();
  tab.setDefaultTimeout(8000);
  const calls: Call[] = [];
  await tab.route('**/*', (route: any) => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.origin !== 'http://127.0.0.1') return route.abort();
    if (url.pathname === '/page') return route.fulfill({ contentType: 'text/html', body: '<div id="root"></div>' });
    if (url.pathname === '/api/auth/me') {
      return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ user: { id: 'viewer', name: 'Viewer', email: 'v@example.test', timezone: 'UTC', role }, org: { id: 'org', name: 'Org', slug: 'org' } }) });
    }
    const call: Call = { method: request.method(), path: url.pathname, body: request.postData() ? JSON.parse(request.postData()) : null };
    if (call.method !== 'GET') calls.push(call);
    const body = answer(call);
    if (body === undefined) return route.abort();
    const [status, json] = Array.isArray(body) && typeof body[0] === 'number' ? body : [200, body];
    return route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(json) });
  });
  await tab.goto('http://127.0.0.1/page');
  await tab.evaluate(({ access, p }: { access: string; p: Record<string, string> }) => {
    localStorage.setItem('deft-access-token', access);
    localStorage.setItem('deft-refresh-token', access);
    (window as any).__params = p;
  }, { access: token, p: params });
  await tab.addScriptTag({ content: script });
  return { tab, calls };
}
const launch = () => chromium.launch({ headless: true, ...(process.env.DEFT_TEST_BROWSER_EXECUTABLE ? { executablePath: process.env.DEFT_TEST_BROWSER_EXECUTABLE } : {}) });

const agent = (id: string, name: string, extra: Record<string, unknown> = {}) => ({
  id, user_id: `user-${id}`, name, slug: id, role: 'project_manager', is_active: true, is_byoa: true, trust_level: 'standard',
  max_daily_actions: 50, daily_action_count: 3, avatar_url: null, created_at: '2026-11-01T00:00:00Z', last_heartbeat_at: null,
  last_mcp_call_at: null, last_work_outcome_at: null, byoa_model_info: null, heartbeat_enabled: false, heartbeat_interval_min: 30,
  runtime_kind: 'custom', wake_mode: 'poll', certification_status: 'token_issued', unhealthy: false, unhealthy_reason: null,
  management: { owner_only: false, can_manage: true }, owner_left: false, ...extra,
});

test('the agents list says that an agent’s owner has left, with Take over and Pause', async () => {
  const page = await bundle('src/app/(app)/settings/agent-employees/page.tsx');
  const browser = await launch();
  try {
    let list = [agent('robin', 'Robin', { owner_left: true }), agent('elder', 'Elder', { owner_left: true, is_active: false }), agent('wren', 'Wren')];
    let refuse = true;
    const { tab, calls } = await mount(browser, page, 'admin', {}, ({ method, path: at }) => {
      if (at === '/api/agent-employees') return list;
      if (method === 'POST' && at === '/api/agent-employees/robin/take-over') {
        if (refuse) { refuse = false; return [409, { error: 'Its owner is still in this workspace', code: 'OWNER_ACTIVE' }]; }
        list = [agent('robin', 'Robin', { is_active: false }), ...list.slice(1)];
        return { success: true, is_active: false, rooms_left: 1 };
      }
      return undefined;
    });
    const notice = (id: string) => tab.locator(`[data-owner-left="${id}"]`);
    await notice('robin').waitFor();
    assert.equal(await tab.getByText('Its owner has left').count(), 2);
    assert.equal(await notice('wren').count(), 0);
    assert.match(await notice('robin').textContent(), /cannot resume until someone takes it over/);
    assert.equal(await tab.getByRole('button', { name: 'Pause Robin now' }).count(), 1);
    assert.equal(await tab.getByRole('button', { name: 'Pause Elder now' }).count(), 0, 'already paused');

    assert.equal(await tab.getByRole('button', { name: 'Resume Elder' }).count(), 0);
    assert.equal(await tab.getByRole('button', { name: 'Pause Robin', exact: true }).count(), 0);
    // One press only asks; the second does it, and an error stays readable.
    await tab.getByRole('button', { name: 'Take over Robin' }).click();
    assert.match(await notice('robin').textContent(), /You become Robin’s owner\. It is paused, its keys stop working/);
    assert.match(await notice('robin').textContent(), /private notes/);
    assert.equal(calls.length, 0);
    await notice('robin').getByRole('button', { name: 'Take over Robin' }).click();
    await notice('robin').getByRole('alert').waitFor();
    assert.equal(await notice('robin').getByRole('alert').textContent(), 'Its owner is still in this workspace');
    await notice('robin').getByRole('button', { name: 'Take over Robin' }).click();
    await notice('robin').waitFor({ state: 'detached' });
    assert.equal(await tab.getByRole('button', { name: 'Resume Robin' }).count(), 1, 'the list shows it paused');
    await tab.close();

    // A member does not see the notice, even with an old server.
    const member = await mount(browser, page, 'member', {}, ({ path: at }) => (at === '/api/agent-employees' ? [agent('robin', 'Robin', { owner_left: true, management: { owner_only: false, can_manage: false } })] : undefined));
    await member.tab.getByText('Robin', { exact: true }).first().waitFor();
    assert.equal(await member.tab.locator('[data-owner-left]').count(), 0);
    assert.equal(await member.tab.locator('[data-owner-left] button').count(), 0);
  } finally {
    await browser.close();
  }
});

test('somebody who left and a team that was archived do not keep the choice of who can use an agent from being saved', async () => {
  const page = await bundle('src/app/(app)/settings/agent-employees/[id]/access/page.tsx');
  const browser = await launch();
  try {
    const chosen = { preset: 'team', allowed_user_ids: ['left', 'mei-id'], allowed_team_ids: ['archived', 'print'] };
    const profile = { ...chosen, owner_user_id: 'viewer', owner_name: 'Viewer', pickup_mode: 'listener', legacy_broad_project_access: false, last_verified_at: null, invoke_summary: '', resource_summary: '' };
    const { tab, calls } = await mount(browser, page, 'admin', { id: 'robin' }, ({ method, path: at, body }) => {
      if (method === 'PUT' && at === '/api/agent-employees/robin/access-preset') {
        const snapshot = (of: typeof chosen) => ({ ...of, project_ids: null, space_ids: null, legacy_broad_project_access: false });
        return { dry_run: true, preview: { current: snapshot(chosen), proposed: snapshot(body), warnings: [], changes_broad_project_access: false } };
      }
      if (at === '/api/agent-employees/robin') return agent('robin', 'Robin', { disabled_tools: [], space_ids: [], access_profile: profile });
      if (at === '/api/members') return [{ id: 'viewer', name: 'Viewer', email: 'v@example.test', kind: 'human', role: 'admin' }, { id: 'mei-id', name: 'Mei Tan', email: 'mei@example.test', kind: 'human', role: 'member' }, { id: 'jonas-id', name: 'Jonas Weber', email: 'jonas@example.test', kind: 'human', role: 'member' }];
      if (at === '/api/teams') return [{ id: 'print', name: 'Print room', handle: 'print', member_count: 2 }];
      if (at.startsWith('/api/')) return [];
      return undefined;
    });
    await tab.getByText('People (1)').waitFor();
    await tab.getByText('Teams (1)').waitFor();
    await tab.getByRole('checkbox', { name: /Jonas Weber/ }).check({ force: true });
    await tab.getByRole('button', { name: 'Preview changes' }).click();
    await tab.locator('[data-access-preset-preview]').waitFor();
    const { allowed_user_ids: people, allowed_team_ids: teams } = calls.at(-1)!.body;
    assert.deepEqual([[...people].sort(), teams], [['jonas-id', 'mei-id'], ['print']]);
  } finally {
    await browser.close();
  }
});

test('the access page says it too, pauses the agent, and says how many waiting requests a change will stop', async () => {
  const page = await bundle('src/app/(app)/settings/agent-employees/[id]/access/page.tsx');
  const browser = await launch();
  try {
    const profile = { preset: 'workspace', owner_user_id: 'gone', allowed_user_ids: [], allowed_team_ids: [], pickup_mode: 'listener', legacy_broad_project_access: false, last_verified_at: null, invoke_summary: '', resource_summary: '' };
    let active = true, stopped = 3;
    const { tab, calls } = await mount(browser, page, 'admin', { id: 'robin' }, ({ method, path: at, body }) => {
      if (method === 'POST' && at === '/api/agent-employees/robin/pause') { active = false; return { success: true, is_active: false }; }
      if (method === 'PUT' && at === '/api/agent-employees/robin/access-preset') {
        const snapshot = (preset: string) => ({ preset, allowed_user_ids: [], allowed_team_ids: [], project_ids: null, space_ids: null, legacy_broad_project_access: false });
        return { dry_run: true, preview: { current: snapshot('workspace'), proposed: snapshot(body.preset), warnings: [], changes_broad_project_access: false, requests_stopped: stopped } };
      }
      if (at === '/api/agent-employees/robin') return agent('robin', 'Robin', { is_active: active, owner_left: true, disabled_tools: [], space_ids: [], access_profile: profile });
      if (at.startsWith('/api/')) return [];
      return undefined;
    });
    await tab.getByText('Its owner has left').waitFor();
    const privately = tab.locator('input[type="radio"][value="private"]');
    await privately.check({ force: true });
    await tab.getByRole('button', { name: 'Pause Robin now' }).click();
    await tab.getByRole('button', { name: 'Pause Robin now' }).waitFor({ state: 'detached' });
    assert.deepEqual(calls.map((call) => call.path), ['/api/agent-employees/robin/pause']);
    assert.equal(await privately.isChecked(), true, 'a choice not saved yet stays');
    assert.equal(await tab.getByRole('button', { name: 'Take over Robin' }).count(), 1);

    const preview = async (text: string | null) => {
      await tab.getByRole('button', { name: 'Preview changes' }).click();
      await tab.locator('[data-access-preset-preview]').waitFor();
      if (text) await tab.getByText(text, { exact: true }).waitFor();
      else await tab.locator('[data-requests-stopped]').waitFor({ state: 'detached' });
    };
    await preview('3 waiting requests will stop.');
    stopped = 1;
    await preview('1 waiting request will stop.');
    stopped = 0;
    await preview(null);
  } finally {
    await browser.close();
  }
});

test('a developer or webhook page offers takeover in place of new keys and webhooks', async () => {
  const browser = await launch();
  try {
    for (const section of ['developer', 'webhooks']) {
      const page = await bundle(`src/app/(app)/settings/agent-employees/[id]/${section}/page.tsx`);
      const employee = agent('robin', 'Robin', { owner_left: true, is_active: false });
      const { tab } = await mount(browser, page, 'admin', { id: 'robin' }, ({ path: at }) => {
        if (at.endsWith('/developer')) return {
          employee, management: employee.management,
          mcp_endpoint_url: 'http://127.0.0.1/mcp', channel_endpoint_url: 'http://127.0.0.1/channel',
          channel: { recovery: { action: 'send_channel_test' }, queue: { pending: 0, failed: 1 }, metrics: { sample_count: 0, delivery: {}, completion: {} } },
          runtime_setup: { tool_call_names: [], setup_steps: [], commands: [], troubleshooting: [] },
          document_access: { token: true, read: true, write: false },
          diagnostics: {
            activity: [], recent_mcp_calls: [], recent_cooperative_log: [],
            recent_channel_events: [{ id: 'event', kind: 'mention', status: 'failed', delivery_count: 1, created_at: '2026-11-01T00:00:00Z' }],
          },
        };
        if (at.endsWith('/robin')) return employee;
        return { webhooks: [] };
      });
      await tab.getByRole('button', { name: 'Take over Robin' }).waitFor();
      assert.equal(await tab.getByRole('button', { name: /key|generate|create webhook|send test event|retry|start certification/i }).count(), 0);
      if (section === 'developer') {
        await tab.getByText('Recent MCP calls', { exact: true }).waitFor();
        await tab.getByText('Channel endpoint URL', { exact: true }).waitFor();
        assert.match(await tab.locator('body').textContent(), /failed mention/);
        assert.equal(await tab.getByRole('checkbox').first().isDisabled(), false);
        assert.equal(await tab.getByRole('checkbox').last().isDisabled(), true);
      }
      await tab.close();
    }
  } finally {
    await browser.close();
  }
});

test('an inactive API key points to takeover instead of offering to turn it on', async () => {
  const page = await bundle('src/app/(app)/settings/api-access/page.tsx');
  const browser = await launch();
  try {
    const employee = agent('robin', 'Robin', { owner_left: true, is_active: false });
    const { tab } = await mount(browser, page, 'admin', {}, ({ path: at }) => {
      if (at === '/api/agent-employees') return [employee];
      if (at === '/api/api-keys') return [{
        id: 'key', name: 'Reports', key_prefix: 'reports', agent_employee_id: employee.id, management: employee.management,
        permissions: ['read:tasks'], is_active: false, request_count: 0, created_at: '2026-11-01T00:00:00Z',
      }];
      return undefined;
    });
    await tab.getByText('Reports', { exact: true }).first().waitFor();
    assert.equal(await tab.getByRole('switch').count(), 0);
    assert.equal(await tab.getByRole('link', { name: 'Take over' }).getAttribute('href'), '/settings/agent-employees/robin/access');
  } finally {
    await browser.close();
  }
});

test("an agent's key is ended after a question, and an ended key points to a new one", async () => {
  const page = await bundle('src/app/(app)/settings/api-access/page.tsx');
  const browser = await launch();
  try {
    const robin = agent('robin', 'Robin'), left = agent('left', 'Left', { owner_left: true });
    const key = (id: string, name: string, agentId: string | null, extra: Record<string, unknown> = {}) => ({
      id, name, key_prefix: id, agent_employee_id: agentId, management: robin.management, permissions: ['read:tasks'],
      is_active: true, agent_key: true, request_count: 0, created_at: '2026-11-01T00:00:00Z', ...extra,
    });
    const keys = [
      key('on', 'Robin on', 'robin'), key('off', 'Robin off', 'robin', { is_active: false }), key('left', 'Left off', 'left', { is_active: false }),
      key('gone', 'Gone off', 'deleted-agent', { is_active: false }), key('person', 'Script', null, { agent_key: false }),
      key('left-on', 'Left on', 'left'), key('gone-on', 'Gone on', 'deleted-agent'),
    ];
    let refuse = true;
    const { tab, calls } = await mount(browser, page, 'admin', {}, ({ method, path: at }) => {
      if (at === '/api/agent-employees') return [robin, left];
      if (at === '/api/api-keys') return keys;
      if (method === 'PUT' && at === '/api/api-keys/on') {
        if (refuse) { refuse = false; return [403, { error: 'Not yours to end.', code: 'FORBIDDEN' }]; }
        const { management: _management, ...answer } = keys[0]!;
        return { ...answer, is_active: false };
      }
      // The server's answer decides what the page shows.
      if (method === 'PUT' && at === '/api/api-keys/person') return { ...keys[4], name: 'Script renamed' };
      return undefined;
    });
    const row = (name: string) => tab.locator('.deft-soft-card').filter({ has: tab.getByText(name, { exact: true }) });
    await row('Robin on').waitFor();
    assert.match(await tab.locator('body').textContent(), /End or delete any key that was pasted into an unsafe place\. To stop an agent altogether, pause it\./);
    assert.equal(await tab.getByRole('switch').count(), 1);
    assert.equal(await row('Script').getByRole('switch').count(), 1);
    assert.equal(await tab.getByRole('button', { name: 'End key' }).count(), 3);
    const newKey = (name: string) => row(name).getByRole('link', { name: 'Make a new key' });
    assert.equal(await newKey('Robin off').getAttribute('href'), '/settings/agent-employees/robin/developer');
    assert.equal(await row('Robin off').getByText('Inactive', { exact: true }).count(), 1);
    assert.equal(await row('Left off').getByRole('link', { name: 'Take over' }).count(), 1);
    assert.deepEqual([await newKey('Robin on').count(), await newKey('Left off').count(), await newKey('Gone off').count()], [0, 0, 0]);

    const stops = "This key stops working at once and can't be turned on again.";
    const question = `${stops} The agent needs a new key, and its document access has to be given again. To keep that access, make a new key on the agent's page instead: that ends this one too.`;
    const focused = () => tab.evaluate(() => document.activeElement?.getAttribute('aria-label') ?? document.activeElement?.getAttribute('title') ?? document.activeElement?.textContent);
    // Without a page to make a new key on, or with an owner who left, the question does not send anyone there.
    for (const [name, text] of [['Robin on', question], ['Left on', stops], ['Gone on', stops]] as const) {
      await row(name).getByRole('button', { name: 'End key' }).click();
      const group = row(name).getByRole('group', { name: `End ${name}` });
      await group.getByText(text, { exact: true }).waitFor();
      assert.equal(await focused(), 'Keep this key');
      for (const button of await group.getByRole('button').all()) {
        assert.equal(await button.getAttribute('type'), 'button');
        assert.equal(await button.evaluate((el: HTMLElement) => document.getElementById(el.getAttribute('aria-describedby') ?? '')?.textContent), text);
      }
      await tab.keyboard.press('Enter');
      await group.waitFor({ state: 'detached' });
      assert.equal(await focused(), 'End key');
    }
    // A question opened while another is open has the keyboard, whichever row asked before.
    const endKey = (name: string) => row(name).getByRole('button', { name: 'End key' }).click();
    await endKey('Left on');
    await tab.keyboard.press('Enter');
    await endKey('Left on');
    await endKey('Robin on');
    await row('Left on').getByRole('group').waitFor({ state: 'detached' });
    assert.equal(await tab.evaluate(() => document.activeElement?.closest('[role="group"]')?.getAttribute('aria-label')), 'End Robin on');
    await tab.keyboard.press('Enter');
    await row('Script').getByTitle('Delete key').click();
    await row('Script').getByRole('group', { name: 'Delete Script' }).waitFor();
    assert.equal(await focused(), 'Keep this key');
    await tab.keyboard.press('Enter');
    await row('Script').getByRole('group').waitFor({ state: 'detached' });
    assert.equal(await focused(), 'Delete key');
    assert.deepEqual(calls, []);

    for (const refused of [true, false]) {
      await row('Robin on').getByRole('button', { name: 'End key' }).click();
      await row('Robin on').getByRole('button', { name: 'Confirm' }).click();
      if (!refused) break;
      // Refused: the key is still on, and can still be ended.
      await row('Robin on').getByRole('button', { name: 'End key' }).waitFor();
      assert.equal(await newKey('Robin on').count(), 0);
    }
    await newKey('Robin on').waitFor();
    assert.equal(await row('Robin on').getByText('Inactive', { exact: true }).count(), 1);
    assert.equal(await row('Robin on').getByRole('button', { name: 'End key' }).count(), 0);
    assert.deepEqual(calls.map(({ path: at, body }) => [at, body]), Array(2).fill(['/api/api-keys/on', { is_active: false }]));

    await row('Script').getByRole('switch').click();
    await row('Script renamed').waitFor();
    assert.equal(await row('Script renamed').getByRole('switch').getAttribute('aria-checked'), 'true');
  } finally {
    await browser.close();
  }
});

test('removing a person names the agents that stop and counts every key that ends', async () => {
  const page = await bundle('src/app/(app)/settings/members/page.tsx');
  const browser = await launch();
  try {
    const member = (id: string, name: string, role: string) => ({
      id, name, email: `${id}@example.test`, kind: 'human', avatar_url: null, title: null, profile_summary: null,
      expertise_tags: [], timezone: 'UTC', status_emoji: null, status_text: null, last_seen_at: null, email_verified: true,
      role, owner_only: false, is_active: true, joined_at: null, lifecycle_status: 'active', pending_invite_id: null, pending_invite_expires_at: null,
      stats: { spaces: 0, assigned_tasks_open: 0, assigned_tasks_total: 0, led_projects: 0, wiki_pages: 0, active_mcp_tokens: 0, active_api_keys: 0, active_oauth_grants: 0 }, agent: null,
    });
    const people = [member('viewer', 'Viewer', 'owner'), member('leaver', 'Lena Leaver', 'member')];
    const zero = { spaces: 0, teams: 0, groups: 0, primary_open_tasks: 0, secondary_task_assignments: 0, led_projects: 0, led_teams: 0, active_oauth_grants: 0 };
    let agents: Array<{ id: string; name: string; owner_only: boolean; personal?: boolean }> = [{ id: 'elder', name: 'Elder', owner_only: true }, { id: 'robin', name: 'Robin', owner_only: false }];
    const keys = { active_mcp_tokens: 3, active_api_keys: 1, active_channel_keys: 2 };
    for (const [names, text] of [[agents, 'Robin will pause. You can take it over from the agents list. Elder will pause. Only the workspace owner can take it over.'], [agents.slice(1), 'Robin will pause. You can take it over from the agents list.'],
      [[{ id: 'claude', name: 'Claude (Lena)', owner_only: false, personal: true }], 'Claude (Lena) will pause. You can delete it from the agents list.'], [[], null]] as const) {
      agents = [...names];
      const { tab, calls } = await mount(browser, page, 'admin', {}, ({ path: at }) => {
        if (at === '/api/members/directory') return { members: people, invites: [{ id: 'invite', status: 'pending', user_id: 'leaver', email: 'leaver@example.test', role: 'member' }], summary: { active: 2, pending: 0, inactive: 0, agents: 0 } };
        if (at === '/api/members/seats') return { hosted: false };
        if (at === '/api/members/leaver/offboarding-preview') {
          return {
            personal_drive_with_documents: false, cannot_hold_drive_ids: [],
            revoke_now: { spaces: [], hidden_spaces: {}, teams: [], groups: [], secondary_task_assignments: 0, agents, ...keys, ...(agents.length === 1 ? { active_mcp_tokens: 0, active_channel_keys: 0 } : {}), active_oauth_grants: 0 },
            needs_reassignment: { primary_open_tasks: [], hidden_primary_open_tasks: 0, led_projects: [], led_teams: [] },
            counts: { ...zero, ...keys },
          };
        }
        const detail = /^\/api\/members\/([^/]+)\/detail$/.exec(at);
        if (detail) return { member: people.find((person) => person.id === detail[1]), spaces: [], open_tasks: [], led_projects: [], pending_invites: [], mcp_tokens: [], oauth_grants: [] };
        return undefined;
      });
      await tab.getByRole('button', { name: /Lena Leaver/ }).first().click();
      if (agents.length === 2) {
        await tab.getByRole('button', { name: 'Member', exact: true }).click();
        await tab.getByRole('button', { name: 'Guest', exact: true }).click();
        const prompt = tab.getByRole('dialog');
        await prompt.getByText(/Only the workspace owner can take it over/).waitFor();
        assert.match(await prompt.textContent(), /Robin/);
        await prompt.getByRole('button', { name: 'Cancel' }).click();
        await tab.getByRole('button', { name: 'Revoke', exact: true }).click();
        await prompt.getByText(/Robin/).waitFor();
        assert.match(await prompt.textContent(), /Elder/);
        await prompt.getByRole('button', { name: 'Cancel' }).click();
        assert.equal(calls.length, 0);
      }
      await tab.getByRole('button', { name: 'Remove', exact: true }).click();
      await tab.getByText(agents.length === 1 ? /Also revokes 1 key,/ : /Also revokes 6 keys,/).waitFor();
      const line = tab.getByTestId('offboarding-agents');
      assert.equal(await line.count() > 0 ? (await line.textContent()).trim() : null, text);
      await tab.close();
    }
  } finally {
    await browser.close();
  }
});

test('agent settings explain why a protected agent has no takeover button', async () => {
  const page = await bundle('src/app/(app)/settings/agent/page.tsx');
  const browser = await launch();
  try {
    const protectedAgent = agent('elder', 'Elder', { owner_left: true, management: { owner_only: true, can_manage: false } });
    const { tab } = await mount(browser, page, 'admin', {}, ({ path: at }) =>
      at === '/api/agent-employees' ? [protectedAgent, agent('robin', 'Robin', { owner_left: true })] : []);
    await tab.getByRole('button', { name: 'Take over Robin' }).waitFor();
    assert.equal(await tab.getByRole('button', { name: 'Take over Elder' }).count(), 0);
    assert.match(await tab.locator('[data-owner-left="elder"]').textContent(), /Only the workspace owner can take it over\./);
  } finally {
    await browser.close();
  }
});

test('an invite can be revoked if its member is missing or has since left', async () => {
  const page = await bundle('src/app/(app)/settings/members/page.tsx');
  const browser = await launch();
  try {
    for (const stale of [true, false]) {
      const person = { id: 'leaver', name: 'Lena', email: 'leaver@example.test', kind: 'human', role: 'member', is_active: true,
        lifecycle_status: 'active', expertise_tags: [], stats: { spaces: 0, assigned_tasks_open: 0, led_projects: 0 }, agent: null };
      let revoked = false;
      const { tab, calls } = await mount(browser, page, 'admin', {}, ({ path: at, method }) => {
        if (at === '/api/members/directory') return {
          members: stale ? [person] : [], invites: revoked ? [] : [{ id: 'invite', user_id: person.id, email: person.email, status: 'pending', role: 'member' }],
          summary: { active: Number(stale), pending: 1, inactive: 0, agents: 0 },
        };
        if (at === '/api/members/seats') return { hosted: false };
        if (at.endsWith('/offboarding-preview')) return [404, { error: 'Member not found' }];
        if (at === '/api/members/invites/invite' && method === 'DELETE') {
          revoked = true;
          return { success: true };
        }
        return undefined;
      });
      const revoke = tab.getByRole('button', { name: 'Revoke', exact: true });
      await revoke.click();
      await revoke.waitFor({ state: 'detached' });
      assert.deepEqual(calls.map(call => [call.method, call.path]), [['DELETE', '/api/members/invites/invite']]);
      await tab.close();
    }
  } finally {
    await browser.close();
  }
});

test('a member sees whose personal agent it is, without counts or a trust level the server did not send', async () => {
  const page = await bundle('src/app/(app)/settings/agent-employees/page.tsx');
  const browser = await launch();
  try {
    const long = 'W'.repeat(60);
    const sent = {
      id: 'mei', user_id: 'user-mei', name: 'Claude (Mei)', slug: 'claude-mei', role: 'custom', is_active: true, is_byoa: true, runtime_kind: 'claude_code', wake_mode: 'external_chat',
      personal_agent: 'claude', heartbeat_enabled: false, avatar_url: null, viewer_can_use: false, program_status: { state: 'restricted', title: 'Private', detail: 'Only its owner can use it.' },
      management: { owner_only: false, can_manage: false }, access_profile: { preset: 'private', owner_name: `Mei ${long}`, owner_user_id: 'mei-id' },
    };
    const answer = (row: object) => ({ path: at }: Call) => (at === '/api/agent-employees' ? [row] : at === '/api/personal-agents' ? { enabled: true } : undefined);
    const { tab } = await mount(browser, page, 'member', {}, answer(sent));
    await tab.setViewportSize({ width: 390, height: 844 });
    await tab.addStyleTag({ content: await appStyles(['src/app/(app)/settings/agent-employees/page.tsx']) });
    await tab.getByText('Claude (Mei)', { exact: true }).first().waitFor();
    assert.equal(await tab.getByText(/actions today/).count(), 0);
    assert.equal(await tab.getByText(/Conservative|Standard|Autonomous|undefined/).count(), 0);
    const owner = tab.getByText(`Owner: Mei ${long}`);
    assert.ok((await owner.boundingBox()).x + (await owner.boundingBox()).width <= 390, 'a long name wraps');
    await tab.close();
    const admin = await mount(browser, page, 'admin', {}, answer({ ...sent, trust_level: 'conservative', daily_action_count: 0, max_daily_actions: 50, management: { owner_only: false, can_manage: true } }));
    await admin.tab.getByText('0 of 50 actions today').waitFor();
    await admin.tab.getByText('Conservative').waitFor();
    // An agent of the workspace, as a guest gets it: without how much it does, so nothing is said of that.
    const { program_status: _status, personal_agent: _mark, viewer_can_use: _use, ...shared } = sent;
    const guest = await mount(browser, page, 'guest', {}, answer({ ...shared, name: 'Rota helper', runtime_kind: 'custom', max_daily_actions: 50 }));
    await guest.tab.getByText('Rota helper', { exact: true }).first().waitFor();
    assert.equal(await guest.tab.getByText(/actions today/).count(), 0);
  } finally { await browser.close(); }
});
