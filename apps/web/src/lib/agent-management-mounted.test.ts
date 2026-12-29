import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

// The real agent settings pages inside the real AuthProvider, mounted in
// Chromium. An agent that is or was an owner or admin is managed only by the
// owner: an admin who is not the owner sees no Pause or Delete for it on the
// fleet page, and its key, certification and webhook controls are disabled.
// A member-level agent is managed by admins as before. The API sends
// `management` with each agent (apps/api/src/lib/agent-management.ts).
const web = fileURLToPath(new URL('../..', import.meta.url));
const require = createRequire(path.join(web, 'package.json'));
const { chromium } = require('playwright');
const { build } = require('esbuild');

const NEXT_STUBS: Record<string, string> = {
  'next/navigation': 'export const usePathname = () => window.location.pathname; export const useParams = () => window.__params ?? {}; export const useSearchParams = () => new URLSearchParams(window.location.search); export const useRouter = () => ({ push() {}, replace() {}, refresh() {}, back() {}, prefetch() {} }); export const redirect = () => {};',
  'next/link': "import { createElement } from 'react'; export default function Link({ href, children, prefetch, ...rest }) { return createElement('a', { href, ...rest }, children); }",
  'next/image': "import { createElement } from 'react'; export default function Image({ priority, ...rest }) { return createElement('img', rest); }",
};

function token(claims: Record<string, string>): string {
  return `header.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.signature`;
}

type Viewer = 'member' | 'admin' | 'owner';
const management = (viewer: Viewer, ownerOnly: boolean) => ({ owner_only: ownerOnly, can_manage: viewer === 'owner' || (viewer === 'admin' && !ownerOnly) });

function employee(id: string, name: string, ownerOnly: boolean, viewer: Viewer) {
  return {
    id, user_id: `user-${id}`, name, slug: id, role: 'project_manager', is_active: true, is_byoa: true, trust_level: 'standard',
    max_daily_actions: 50, daily_action_count: 3, avatar_url: null, created_at: '2026-11-01T00:00:00Z', last_heartbeat_at: null,
    last_mcp_call_at: null, last_work_outcome_at: null, byoa_model_info: null, heartbeat_enabled: false, heartbeat_interval_min: 30,
    runtime_kind: 'custom', wake_mode: 'poll', certification_status: 'token_issued', unhealthy: false, unhealthy_reason: null,
    management: management(viewer, ownerOnly),
  };
}

function developerPayload(id: string, ownerOnly: boolean, viewer: Viewer) {
  return {
    management: management(viewer, ownerOnly),
    employee: { id, slug: id, name: id, runtime_kind: 'custom', certification_status: 'token_issued', is_byoa: true },
    certification: null,
    runtime_setup: {
      runtime_kind: 'custom', tool_server_name: null, channel_protocol_version: '1', channel_capabilities: [], integration_version: null,
      integration_bundle_url: null, integration_bundle_status: null, integration_bundle_detail: null, mcp_endpoint_url: 'http://127.0.0.1/mcp',
      channel_endpoint_url: 'http://127.0.0.1/channel', tool_name_style: 'bare', tool_call_names: [], setup_steps: [], commands: [],
      config_snippet: null, bridge_script: null, certification_prompt: '', troubleshooting: [],
    },
    onboarding_preflight: null,
    diagnostics: {
      recent_mcp_calls: [], recent_cooperative_log: [], activity: [],
      recent_channel_events: [{ id: 'ev-1', kind: 'mention', status: 'failed', delivery_count: 1, created_at: '2026-11-01T00:00:00Z', updated_at: '2026-11-01T00:00:00Z' }],
    },
    mcp_endpoint_url: 'http://127.0.0.1/mcp', mcp_token_masked: 'deft_****', mcp_token: null,
    channel_endpoint_url: 'http://127.0.0.1/channel', channel_token_masked: null, channel_token: null,
    channel: {
      protocol_version: '1', connection: null, token: null,
      queue: { pending: 0, delivered: 0, completed: 0, failed: 1, cancelled: 0 },
      metrics: { sample_count: 0, delivery: { p50_ms: null, p95_ms: null }, acknowledgement: { p50_ms: null, p95_ms: null }, completion: { p50_ms: null, p95_ms: null }, oldest_open_age_ms: null },
      recovery: { state: 'setup_required', title: 'Set up the channel', detail: 'No channel key yet.', action: 'regenerate_channel_token' },
    },
  };
}

async function bundle(entry: string, exportName = 'default'): Promise<string> {
  const page = path.join(web, entry);
  const auth = path.join(web, 'src/lib/auth-context.tsx');
  const out = await build({
    stdin: {
      contents: `import { createElement } from 'react';
import { createRoot } from 'react-dom/client';
import * as Page from ${JSON.stringify(page)};
import { AuthProvider } from ${JSON.stringify(auth)};
createRoot(document.getElementById('root')).render(createElement(AuthProvider, null, createElement(Page[${JSON.stringify(exportName)}])));`,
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

async function mount(browser: any, script: string, viewer: Viewer, params: Record<string, string>, api: (pathname: string) => unknown) {
  const tab = await browser.newPage();
  tab.setDefaultTimeout(8000);
  await tab.route('**/*', async (route: any) => {
    const url = new URL(route.request().url());
    if (url.origin !== 'http://127.0.0.1') return route.abort();
    if (url.pathname === '/page') return route.fulfill({ contentType: 'text/html', body: '<div id="root"></div>' });
    if (url.pathname === '/api/auth/me') {
      return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ user: { id: 'viewer', name: 'Viewer', email: 'v@example.test', timezone: 'UTC', role: viewer }, org: { id: 'org', name: 'Org', slug: 'org' } }) });
    }
    const body = api(url.pathname);
    if (body === undefined) return route.abort();
    if (body instanceof Response) return route.fulfill({ status: body.status, contentType: 'application/json', body: await body.text() });
    return route.fulfill({ contentType: 'application/json', body: JSON.stringify(body) });
  });
  await tab.goto('http://127.0.0.1/page');
  await tab.evaluate(({ access, p }: { access: string; p: Record<string, string> }) => {
    localStorage.setItem('deft-access-token', access);
    localStorage.setItem('deft-refresh-token', access);
    (window as any).__params = p;
  }, { access: token({ id: 'viewer', org_id: 'org', sid: 'session', jti: 'v1' }), p: params });
  await tab.addScriptTag({ content: script });
  return tab;
}

test('agent settings pages: an agent that is or was an admin is the owner’s to manage; a member-level agent is not', async () => {
  const fleet = await bundle('src/app/(app)/settings/agent-employees/page.tsx');
  const developer = await bundle('src/app/(app)/settings/agent-employees/[id]/developer/page.tsx');
  const webhooks = await bundle('src/app/(app)/settings/agent-employees/[id]/webhooks/page.tsx');
  const browser = await chromium.launch({ headless: true, ...(process.env.DEFT_TEST_BROWSER_EXECUTABLE ? { executablePath: process.env.DEFT_TEST_BROWSER_EXECUTABLE } : {}) });
  try {
    for (const viewer of ['admin', 'owner'] as const) {
      // A safety stop has a recovery page. A degraded connection alone does not.
      const list = [
        { ...employee('admin-agent', 'Admin Agent', true, viewer), unhealthy: true },
        { ...employee('member-agent', 'Member Agent', false, viewer), unhealthy: true },
        { ...employee('degraded', 'Degraded Agent', false, viewer), channel_status: 'degraded' },
      ];
      const fleetTab = await mount(browser, fleet, viewer, {}, (p) => (p === '/api/agent-employees' ? list : undefined));
      await fleetTab.getByText('Member Agent').first().waitFor();
      for (const agent of list) {
        const base = `/settings/agent-employees/${agent.id}`;
        assert.equal(await fleetTab.locator(`a[href="${base}/developer"]`).count(), 1);
        const recovery = fleetTab.getByRole('link', { name: `Recovery options for ${agent.name}` });
        const usage = fleetTab.getByRole('link', { name: `Usage for ${agent.name}` });
        if (!agent.management.can_manage) {
          // The owner's alone: no way to its usage or recovery for anyone else.
          assert.equal(await fleetTab.locator(`a[href="${base}/heartbeats"]`).count(), 0);
        } else if (agent.unhealthy) {
          assert.ok(await recovery.isVisible(), `${viewer}: recovery for ${agent.name}`);
          assert.equal(await recovery.getAttribute('href'), `${base}/heartbeats`);
          assert.equal(await usage.count(), 0, 'one link to the page, not two');
        } else {
          // Every agent its viewer may manage has a way to its usage page (and its reset), healthy or not.
          assert.ok(await usage.isVisible(), `${viewer}: usage for ${agent.name}`);
          assert.equal(await usage.getAttribute('href'), `${base}/heartbeats`);
          assert.equal(await recovery.count(), 0, 'a degraded connection alone has no recovery page');
        }
      }
      assert.equal(await fleetTab.getByRole('button', { name: 'Restart' }).count(), 0);
      const fleetControls = async (name: string) => ({
        pause: await fleetTab.getByRole('button', { name: `Pause ${name}` }).count() > 0,
        delete: await fleetTab.getByRole('button', { name: `Delete ${name}` }).count() > 0,
      });
      assert.deepEqual(await fleetControls('Admin Agent'), viewer === 'owner' ? { pause: true, delete: true } : { pause: false, delete: false }, `${viewer}: fleet, admin agent`);
      assert.deepEqual(await fleetControls('Member Agent'), { pause: true, delete: true }, `${viewer}: fleet, member agent`);
      await fleetTab.close();

      for (const [id, ownerOnly] of [['admin-agent', true], ['member-agent', false]] as const) {
        const locked = viewer === 'admin' && ownerOnly;
        // Developer tab: key, certification and delivery controls.
        const devTab = await mount(browser, developer, viewer, { id }, (p) => (p === `/api/agent-employees/${id}/developer` ? developerPayload(id, ownerOnly, viewer) : undefined));
        // The agent never connected: its key buttons offer a first connection.
        await devTab.getByRole('button', { name: /Regenerate|Create connection key/ }).first().waitFor();
        const devButtons = devTab.getByRole('button', { name: /Regenerate|Create connection key|Create channel key|Generate token|Start check|Check now|Reset|Retry|Send test event|Run test/ });
        const count = await devButtons.count();
        assert.ok(count >= 3, `${viewer}/${id}: found the developer controls (${count})`);
        for (let i = 0; i < count; i += 1) {
          assert.equal(await devButtons.nth(i).isDisabled(), locked, `${viewer}/${id}: developer button ${await devButtons.nth(i).textContent()}`);
        }
        assert.equal(await devTab.getByRole('note').count() > 0, locked, `${viewer}/${id}: owner-only note`);
        await devTab.close();

        // Webhooks tab: create and revoke.
        const hookTab = await mount(browser, webhooks, viewer, { id }, (p) => {
          if (p === '/api/agent-webhooks') return { webhooks: [{ id: 'hook-1', agent_employee_id: id, slug: 'slug-1', label: 'Hook', enabled: true, last_fired_at: null, fire_count: 0, created_at: '2026-11-01T00:00:00Z' }] };
          if (p === `/api/agent-employees/${id}`) return employee(id, id, ownerOnly, viewer);
          return undefined;
        });
        await hookTab.getByRole('button', { name: 'Revoke webhook Hook' }).waitFor();
        await hookTab.waitForFunction(() => document.readyState === 'complete');
        await hookTab.waitForTimeout(200);
        assert.equal(await hookTab.getByRole('button', { name: /Create webhook/ }).isDisabled(), locked, `${viewer}/${id}: create webhook`);
        assert.equal(await hookTab.getByRole('button', { name: 'Revoke webhook Hook' }).isDisabled(), locked, `${viewer}/${id}: revoke webhook`);
        await hookTab.close();
      }
    }
  } finally {
    await browser.close();
  }
});

test('agents list: whose agent it is and who can use it; no switch or bin for someone who may not use them', async () => {
  const fleet = await bundle('src/app/(app)/settings/agent-employees/page.tsx');
  const browser = await chromium.launch({ headless: true, ...(process.env.DEFT_TEST_BROWSER_EXECUTABLE ? { executablePath: process.env.DEFT_TEST_BROWSER_EXECUTABLE } : {}) });
  const shared = (name: string, preset: string, owner_name: string | null, viewer: Viewer) =>
    ({ ...employee(name.toLowerCase().replace(' ', '-'), name, false, viewer), access_profile: { preset, owner_user_id: 'someone', owner_name } });
  try {
    for (const viewer of ['member', 'admin'] as const) {
      const tab = await mount(browser, fleet, viewer, {}, (p) => (p === '/api/agent-employees' ? [
        shared('Release Notes', 'private', 'Maya Chen', viewer),
        shared('Design Review', 'team', 'Omar Haddad', viewer),
        shared('Standup Bot', 'workspace', null, viewer),
      ] : undefined));
      const row = (name: string) => tab.getByRole('link', { name: new RegExp(name) }).filter({ hasText: 'Custom' });
      await row('Release Notes').waitFor();
      for (const [name, owner, sharing] of [['Release Notes', 'Maya Chen', 'Private'], ['Design Review', 'Omar Haddad', 'Team']] as const) {
        await row(name).getByText(`Owner: ${owner}`, { exact: true }).waitFor();
        await row(name).getByText(sharing, { exact: true }).waitFor();
      }
      // Nobody is named when the owner is unknown to this person.
      await row('Standup Bot').getByText('Workspace', { exact: true }).waitFor();
      assert.equal(await row('Standup Bot').getByText(/Owner/).count(), 0);
      const controls = tab.getByRole('button', { name: /^(Pause|Resume|Delete) / });
      assert.equal(await controls.count(), viewer === 'admin' ? 6 : 0, `${viewer}: switches and bins`);
      assert.equal(await tab.getByRole('link', { name: /^Usage for / }).count(), viewer === 'admin' ? 3 : 0, `${viewer}: usage links`);
      await tab.close();
    }
  } finally {
    await browser.close();
  }
});

test('agents list: an agent whose keys have all ended says whom to ask to somebody who may not open its Developer page', async () => {
  const fleet = await bundle('src/app/(app)/settings/agent-employees/page.tsx');
  const browser = await chromium.launch({ headless: true, ...(process.env.DEFT_TEST_BROWSER_EXECUTABLE ? { executablePath: process.env.DEFT_TEST_BROWSER_EXECUTABLE } : {}) });
  try {
    for (const viewer of ['member', 'admin', 'owner'] as const) {
      const scout = { ...employee('scout', 'Scout', false, viewer), certification_status: 'verified', has_key: false };
      const tab = await mount(browser, fleet, viewer, {}, (pathname) => (pathname === '/api/agent-employees' ? [scout] : pathname.startsWith('/api/') ? [] : undefined));
      await tab.getByText('Needs a new key').first().waitFor();
      const ask = tab.getByText('none of its keys works any more, so ask a workspace owner or admin to make a new one');
      const make = tab.getByText('make a new one on its Developer page');
      assert.deepEqual([await ask.count(), await make.count()], viewer === 'member' ? [1, 0] : [0, 1], viewer);
      await tab.close();
    }
  } finally {
    await browser.close();
  }
});

test('agents list: only somebody who may make a new key is told to, and an agent of the workspace owner names them', async () => {
  const fleet = await bundle('src/app/(app)/settings/agent-employees/page.tsx');
  const browser = await chromium.launch({ headless: true, ...(process.env.DEFT_TEST_BROWSER_EXECUTABLE ? { executablePath: process.env.DEFT_TEST_BROWSER_EXECUTABLE } : {}) });
  try {
    const anyone = 'a workspace owner or admin', owner = 'a workspace owner';
    for (const [viewer, rights, ask] of [
      ['member', { owner_only: true, can_manage: false }, owner], ['admin', { owner_only: true, can_manage: false }, owner],
      ['member', { owner_only: false, can_manage: false }, anyone], ['admin', { owner_only: false, can_manage: false }, anyone],
      ['admin', { owner_only: false, can_manage: true }, null], ['owner', { owner_only: true, can_manage: true }, null],
    ] as const) {
      const scout = { ...employee('scout', 'Scout', rights.owner_only, viewer), management: rights, certification_status: 'verified', has_key: false };
      const tab = await mount(browser, fleet, viewer, {}, (pathname) => (pathname === '/api/agent-employees' ? [scout] : pathname.startsWith('/api/') ? [] : undefined));
      await tab.getByText('Needs a new key').first().waitFor();
      const says = ask ? `none of its keys works any more, so ask ${ask} to make a new one` : 'make a new one on its Developer page';
      assert.equal(await tab.getByText(says).count(), 1, `${viewer}: ${says}`);
      assert.equal(await tab.getByText('Developer page').count(), ask ? 0 : 1, viewer);
      await tab.close();
    }
  } finally {
    await browser.close();
  }
});

test('saving an agent with chosen projects as a template says that the template does not keep them', async () => {
  const overview = await bundle('src/app/(app)/settings/agent/page.tsx');
  const browser = await chromium.launch({ headless: true, ...(process.env.DEFT_TEST_BROWSER_EXECUTABLE ? { executablePath: process.env.DEFT_TEST_BROWSER_EXECUTABLE } : {}) });
  try {
    const list = [{ ...employee('chosen', 'Chosen Agent', false, 'admin'), project_ids: ['shop'] }, { ...employee('any', 'Any Agent', false, 'admin'), project_ids: [] }];
    const tab = await mount(browser, overview, 'admin', {}, (p) => p === '/api/agent-employees' ? list : p === '/api/agent/actions' ? [] : undefined);
    for (const [{ slug }, told] of [[list[0]!, 1], [list[1]!, 0]] as const) {
      await tab.getByTestId(`employee-menu-${slug}`).click();
      await tab.getByRole('button', { name: 'Save as template' }).click();
      await tab.getByRole('dialog').waitFor();
      assert.equal(await tab.getByText('The template does not keep the projects chosen for Chosen Agent. An agent connected from it can work in every project.').count(), told, slug);
      await tab.getByRole('button', { name: 'Cancel' }).click();
      await tab.getByRole('dialog').waitFor({ state: 'detached' });
    }
  } finally {
    await browser.close();
  }
});

test('agent overview limits actions to managers and requires a current owner for cloning and raising trust', async (t) => {
  const overview = await bundle('src/app/(app)/settings/agent/page.tsx');
  const browser = await chromium.launch({ headless: true, ...(process.env.DEFT_TEST_BROWSER_EXECUTABLE ? { executablePath: process.env.DEFT_TEST_BROWSER_EXECUTABLE } : {}) });
  try {
    for (const viewer of ['member', 'admin', 'owner'] as const) {
      const list = [
        employee('member-agent', 'Member Agent', false, viewer),
        employee('admin-agent', 'Admin Agent', true, viewer),
        { ...employee('departed', 'Departed Owner', false, viewer), owner_left: true },
      ];
      const tab = await mount(browser, overview, viewer, {}, (p) => {
        if (p === '/api/agent-employees') return list;
        if (p === '/api/agent/actions') return [];
        if (/^\/api\/agent-employees\/[^/]+\/turns$/.test(p)) return { turns: [] };
        return undefined;
      });
      for (const { slug, name } of list) {
        await t.test(`${viewer} on ${name}`, async () => {
          const manager = viewer === 'owner' || (viewer === 'admin' && slug !== 'admin-agent');
          const canStart = manager && slug !== 'departed';
          await tab.getByTestId(`employee-menu-${slug}`).click();
          const clone = await tab.getByRole('button', { name: 'Clone agent' }).isEnabled();
          const save = await tab.getByRole('button', { name: 'Save as template' }).isEnabled();
          await tab.keyboard.press('Escape');
          await tab.getByRole('button', { name: `Open drawer for ${name}` }).click();
          await tab.getByTestId('employee-drawer').waitFor();
          const remove = await tab.getByTestId('delete-employee-btn').isEnabled();
          const upgrades = await tab.getByTestId('upgrade-autonomous-btn').count();
          await tab.getByTestId('drawer-close').click();
          await tab.getByTestId('employee-drawer').waitFor({ state: 'detached' });
          assert.deepEqual({ clone, save, remove, upgrades }, {
            clone: canStart, save: manager, remove: manager, upgrades: canStart ? 1 : 0,
          });
        });
      }
      await tab.close();
    }
  } finally {
    await browser.close();
  }
});

test('API access page: a key bound to a deleted agent that was an admin is the owner’s; other keys are not', async () => {
  const page = await bundle('src/app/(app)/settings/api-access/page.tsx');
  const browser = await chromium.launch({ headless: true, ...(process.env.DEFT_TEST_BROWSER_EXECUTABLE ? { executablePath: process.env.DEFT_TEST_BROWSER_EXECUTABLE } : {}) });
  const key = (id: string, name: string, agentId: string | null, viewer: Viewer, ownerOnly: boolean) => ({
    id, name, key_prefix: `deft_${id}`, agent_employee_id: agentId, permissions: ['mcp:full'], rate_limit_per_minute: 60, rate_limit_per_day: 1000,
    last_used_at: null, request_count: 0, is_active: true, expires_at: null, created_at: '2026-11-01T00:00:00Z', management: management(viewer, ownerOnly),
  });
  try {
    for (const viewer of ['admin', 'owner'] as const) {
      // The deleted agent is absent from /api/agent-employees; the key itself says it is owner-only.
      const keys = [key('k1', 'Deleted admin agent key', 'deleted-agent', viewer, true), key('k2', 'Member agent key', 'member-agent', viewer, false)];
      const tab = await mount(browser, page, viewer, {}, (p) => {
        if (p === '/api/api-keys') return keys;
        if (p === '/api/agent-employees') return [employee('member-agent', 'Member Agent', false, viewer)];
        return undefined;
      });
      await tab.getByText('Member agent key').waitFor();
      const toggles = tab.locator('button[title="Deactivate"]');
      // The member-level agent's key always has its toggle; the deleted admin agent's only for the owner.
      assert.equal(await toggles.count(), viewer === 'owner' ? 2 : 1, `${viewer}: key toggles`);
      assert.equal(await tab.getByText('Owner only').count(), viewer === 'owner' ? 0 : 1, `${viewer}: owner-only label`);
      await tab.close();
    }
  } finally {
    await browser.close();
  }
});

// 169 L-115: the safety stop. An agent that repeats itself is stopped by the heartbeat worker
// (apps/api/test/heartbeat-loop-detector-db.test.ts); this is what its managers see, and how they clear it.
test('a stopped agent: the list says Needs attention and why, and Restart on its usage page clears it', async () => {
  const REASON = 'it created the same task 5 times in a row';
  const STOPPED_NOTICE = `Stopped: ${REASON}. It can read but not change anything until an owner or admin restarts it.`;
  const fleet = await bundle('src/app/(app)/settings/agent-employees/page.tsx');
  const heartbeats = await bundle('src/app/(app)/settings/agent-employees/[id]/heartbeats/page.tsx');
  const browser = await chromium.launch({ headless: true, ...(process.env.DEFT_TEST_BROWSER_EXECUTABLE ? { executablePath: process.env.DEFT_TEST_BROWSER_EXECUTABLE } : {}) });
  const stopped = (ownerOnly: boolean) => ({ ...employee('repeater', 'Repeater', ownerOnly, 'admin'), heartbeat_enabled: true, unhealthy: true, unhealthy_reason: REASON });
  const turn = {
    id: 'turn-1', fired_at: '2026-12-01T09:00:00Z', cadence_minutes: 30, prompt_sha: 'abc', action_count: 0, tokens_in: null, tokens_out: null,
    cost_cents: null, outcome: 'skipped_unhealthy', outcome_reason: REASON, summary: null,
  };
  try {
    const list = await mount(browser, fleet, 'admin', {}, (p) => (p === '/api/agent-employees' ? [stopped(false)] : undefined));
    const row = list.getByRole('link', { name: /Repeater/ });
    await row.getByText('Needs attention', { exact: true }).waitFor();
    await row.getByText(REASON, { exact: true }).waitFor();
    await list.close();

    let current: Record<string, unknown> = stopped(false);
    const sent: unknown[] = [];
    const refusal = 'Its owner has left. Take it over first.';
    let usageReads = 0;
    const api = (p: string) => {
      if (p.startsWith('/api/agent-employees/repeater')) usageReads++;
      if (p === '/api/agent-employees/repeater/heartbeats') return { turns: [turn], cost_summary_24h: null };
      if (p === '/api/agent-employees/repeater') return current;
      return undefined;
    };
    const tab = await mount(browser, heartbeats, 'admin', { id: 'repeater' }, api);
    await tab.route('**/api/agent-employees/repeater', (route: any) => {
      if (route.request().method() !== 'PATCH') return route.fallback();
      sent.push(route.request().postDataJSON());
      if (sent.length === 1) return route.fulfill({ status: 409, json: { error: refusal, code: 'OWNER_LEFT' } });
      current = { ...current, unhealthy: false, unhealthy_reason: null };
      return route.fulfill({ contentType: 'application/json', body: JSON.stringify(current) });
    });
    const notice = tab.getByText(STOPPED_NOTICE, { exact: true });
    await notice.waitFor();
    const check = tab.getByRole('button', { name: /Agent stopped/ });
    await check.click();
    await tab.getByText('Every 30 min').waitFor();
    await tab.getByText(/Instructions version/).waitFor();
    assert.doesNotMatch(await tab.locator('body').innerText(), /heartbeat tick|idempotent|prompt_sha|circuit breaker/i);
    const restart = tab.getByRole('button', { name: 'Restart', exact: true });
    const readsBeforeRestart = usageReads;
    await restart.click();
    const alert = tab.getByRole('alert');
    await alert.waitFor();
    assert.equal(await alert.textContent(), refusal);
    assert.equal(usageReads, readsBeforeRestart, 'a refused restart must not reload usage');
    assert.equal(await notice.isVisible(), true);
    assert.equal(await tab.getByText('Every 30 min').isVisible(), true, 'the expanded check stays open');
    assert.equal(await restart.isEnabled(), true);
    assert.deepEqual(sent, [{ mark_healthy: true }]);
    await restart.click();
    await notice.waitFor({ state: 'detached' });
    assert.equal(await alert.count(), 0);
    assert.deepEqual(sent, [{ mark_healthy: true }, { mark_healthy: true }]);
    assert.equal(await tab.getByRole('button', { name: 'Restart' }).count(), 0, 'a healthy agent has nothing to clear');
    await tab.close();

    // An agent that is or was an admin: the reason is shown, and clearing it is the owner's.
    current = stopped(true);
    const locked = await mount(browser, heartbeats, 'admin', { id: 'repeater' }, api);
    await locked.getByText(STOPPED_NOTICE, { exact: true }).waitFor();
    await locked.getByText('Owner only').waitFor();
    assert.equal(await locked.getByRole('button', { name: 'Restart' }).count(), 0, 'an admin who is not the owner cannot clear it');
    await locked.close();

    current = { ...stopped(false), daily_action_count: 1, management: management('member', false) };
    const member = await mount(browser, heartbeats, 'member', { id: 'repeater' }, api);
    await member.getByText(STOPPED_NOTICE, { exact: true }).waitFor();
    assert.equal(await member.getByRole('button', { name: /Restart|Reset action count/ }).count(), 0);
    await member.close();
    const denied = await mount(browser, heartbeats, 'member', { id: 'repeater' }, p =>
      p.endsWith('/heartbeats') ? Response.json({ error: 'Only managers can see usage.' }, { status: 403 }) : api(p));
    await denied.getByText('Only managers can see usage.').waitFor();
    assert.equal(await denied.getByRole('button', { name: /Restart|Reset action count/ }).count(), 0);
    assert.equal(await denied.getByText(REASON).count(), 0);
    await denied.close();
  } finally {
    await browser.close();
  }
});

test('the usage page shows the filter chosen last, whichever answer comes last', async () => {
  const heartbeats = await bundle('src/app/(app)/settings/agent-employees/[id]/heartbeats/page.tsx');
  const browser = await chromium.launch({ headless: true, ...(process.env.DEFT_TEST_BROWSER_EXECUTABLE ? { executablePath: process.env.DEFT_TEST_BROWSER_EXECUTABLE } : {}) });
  const turn = (outcome: string) => ({
    id: outcome, fired_at: '2026-12-01T09:00:00Z', cadence_minutes: 30, prompt_sha: 'abc', action_count: 0, tokens_in: null, tokens_out: null,
    outcome, outcome_reason: null, summary: null,
  });
  const stopped = { ...employee('checked', 'Checked', false, 'admin'), unhealthy: true, unhealthy_reason: 'loop' };
  try {
    const open = async () => {
      const tab = await mount(browser, heartbeats, 'admin', { id: 'checked' }, (p) => (p === '/api/agent-employees/checked' ? stopped
        : p === '/api/agent-employees/checked/heartbeats' ? { turns: [turn('no_op')], cost_summary_24h: null } : undefined));
      await tab.getByRole('button', { name: /No action needed/ }).waitFor();
      // From here on every read of the checks waits until the test answers it.
      const reads: Array<{ outcome: string | null; route: any }> = [];
      await tab.route('**/api/agent-employees/checked/heartbeats?**', (route: any) => { reads.push({ outcome: new URL(route.request().url()).searchParams.get('outcome'), route }); });
      const read = async (outcome: string | null) => {
        for (const end = Date.now() + 8000; Date.now() < end; await tab.waitForTimeout(20)) {
          const at = reads.findIndex((one) => one.outcome === outcome);
          if (at >= 0) return reads.splice(at, 1)[0]!.route;
        }
        throw new Error(`no read of ${outcome}`);
      };
      const answer = async (route: any, outcome: string) => {
        const come = tab.waitForResponse((response: any) => response.request() === route.request());
        await route.fulfill(outcome === 'failure' ? { status: 500, json: { error: 'Too late' } } : { json: { turns: [turn(outcome)], cost_summary_24h: null } });
        await (await come).finished();
      };
      /** Until the page has drawn what it was given. */
      const drawn = () => tab.evaluate(async () => { for (let i = 0; i < 2; i += 1) await new Promise((done) => requestAnimationFrame(done)); });
      const choose = (outcome: string) => tab.getByRole('combobox', { name: 'Filter by outcome' }).selectOption(outcome);
      const queued = tab.getByRole('button', { name: /^Queued/ });
      const loading = tab.getByText('Loading usage…');
      return { tab, reads, read, answer, drawn, choose, queued, loading };
    };

    for (const late of ['error', 'failure', 'cut off']) {
      const { tab, read, answer, drawn, choose, queued, loading } = await open();
      await choose('error');
      const first = await read('error');
      await choose('queued');
      const second = await read('queued');
      await answer(second, 'queued');
      await queued.waitFor();
      if (late === 'cut off') {
        // A read that is cut off is sent twice more before it fails.
        for (const route of [first, null, null]) {
          const cut = route ?? await read('error');
          const failed = tab.waitForEvent('requestfailed', (request: any) => request === cut.request());
          await cut.abort();
          await failed;
        }
      } else await answer(first, late);
      await drawn();
      assert.equal(await queued.count(), 1, late);
      assert.equal(await tab.getByRole('alert').count(), 0, late);
      assert.equal(await loading.count(), 0, late);
      await tab.close();
    }

    // The older answer first: the page loads until the newer one is there.
    const early = await open();
    await early.choose('error');
    const first = await early.read('error');
    await early.choose('queued');
    const second = await early.read('queued');
    await early.answer(first, 'error');
    await early.drawn();
    assert.equal(await early.loading.count(), 1);
    await early.answer(second, 'queued');
    await early.queued.waitFor();
    await early.loading.waitFor({ state: 'detached' });
    await early.tab.close();

    // The read of the agent itself comes late: the checks it was for are not read any more.
    const held = await open();
    let agent: any;
    await held.tab.route('**/api/agent-employees/checked', (route: any) => {
      if (agent) return route.fallback();
      agent = route;
    });
    const asked = held.tab.waitForRequest('**/api/agent-employees/checked');
    await held.choose('error');
    await asked;
    await held.choose('queued');
    await held.answer(await held.read('queued'), 'queued');
    await held.queued.waitFor();
    const agentCame = held.tab.waitForResponse((response: any) => response.request() === agent.request());
    await agent.fulfill({ json: stopped });
    await (await agentCame).finished();
    await held.drawn();
    assert.deepEqual([held.reads.length, await held.queued.count(), await held.loading.count()], [0, 1, 0]);
    await held.tab.close();

    // A restart answered after another filter was chosen reads that filter again, not the one it was pressed in.
    const restarted = await open();
    let patch: any;
    await restarted.tab.route('**/api/agent-employees/checked', (route: any) => {
      if (route.request().method() !== 'PATCH') return route.fallback();
      patch = route;
    });
    const sent = restarted.tab.waitForRequest((request: any) => request.method() === 'PATCH');
    await restarted.tab.getByRole('button', { name: 'Restart', exact: true }).click();
    await sent;
    await restarted.choose('queued');
    await restarted.answer(await restarted.read('queued'), 'queued');
    await restarted.queued.waitFor();
    const again = restarted.tab.waitForRequest((request: any) => request.url().includes('/heartbeats?'));
    await patch.fulfill({ json: stopped });
    assert.equal(new URL((await again).url()).searchParams.get('outcome'), 'queued');
    await restarted.tab.close();
  } finally {
    await browser.close();
  }
});
