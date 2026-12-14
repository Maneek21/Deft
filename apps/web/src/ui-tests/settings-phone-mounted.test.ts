import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { appHtml, appStyles } from '../../test/mounted/app-styles';

// Settings on a phone (170), in a browser, with long names: Tool connections, an agent's Developer page, Governance and
// the question before a person is removed.
// What is looked at is where things end up: nothing runs off the side or is squeezed, and buttons take 44 px.
// settings-screens.test.ts holds what the pages say and do.
const web = fileURLToPath(new URL('../..', import.meta.url));
const require = createRequire(path.join(web, 'package.json'));
const { chromium } = require('playwright');
const { build } = require('esbuild');

const ORIGIN = 'http://127.0.0.1';

// fixtures
const LONG = 'Donaudampfschifffahrtsgesellschaftskapitaen';
const URL_LONG = 'https://deft.example.test/api/mcp/v1/' + LONG + LONG;
const CONNECTIONS = {
  '/api/mcp-connections': [{ id: 'c1', name: 'Zapier for the ' + LONG + ' team', transport: 'sse', url: URL_LONG, is_active: true, tools_cache: [{ name: 'send', description: 'Send' }], last_connected_at: null, last_error: null, default_trust_tier: 'quick', created_at: '2026-12-01T00:00:00Z' }],
};
const DEVELOPER = {
  '/api/agent-employees/e1/developer': {
    management: { can_manage: true },
    document_access: { read: true, write: false, token: true },
    employee: { id: 'e1', slug: 'forge', name: 'Forge', last_heartbeat_at: null },
    certification: null,
    mcp_endpoint_url: URL_LONG, channel_endpoint_url: URL_LONG, mcp_token_masked: '********', channel_token_masked: '********',
    channel: { connection: null, token: null, recovery: { state: 'ok', title: 'Fine', detail: 'Fine', action: null },
      metrics: { sample_count: 0, delivery: { p50: null, p95: null }, completion: { p50: null, p95: null } }, queue: { pending: 0, failed: 0 } },
    runtime_setup: { runtime_kind: 'custom_mcp', mcp_endpoint_url: URL_LONG, channel_endpoint_url: URL_LONG, tool_name_style: 'bare', tool_call_names: [],
      setup_steps: [], commands: [{ label: 'Add the server', command: 'deft connect ' + URL_LONG, description: 'Once.' }], config_snippet: URL_LONG, bridge_script: null,
      certification_prompt: 'Call ' + URL_LONG, troubleshooting: [], tool_server_name: 'deft', integration_version: '1', integration_bundle_detail: '', channel_protocol_version: '1' },
    onboarding_preflight: null,
    diagnostics: { activity: [], recent_channel_events: [], recent_cooperative_log: [], recent_mcp_calls: [] },
  },
};
const GOVERNANCE = {
  '/api/agent-employees': [{ id: 'e1', user_id: 'u-e1', name: 'Forge of the ' + LONG, slug: 'forge', is_active: true, is_byoa: true, trust_level: 'standard',
    max_daily_actions: 50, daily_action_count: 0, avatar_url: null, pending_action_count: 3, recent_turn_count_24h: 12, last_heartbeat_at: null,
    trigger_subscriptions: ['cron:standup', 'task.status_changed'], unhealthy: true, daily_cost_cents: 0, daily_budget_cents: 10000 }],
};
const person = (id = '', name = '', extra = {}) => ({ id, name, email: id + '@example.test', kind: 'human', avatar_url: null, title: null, profile_summary: null, expertise_tags: [], timezone: 'UTC',
  status_emoji: null, status_text: null, last_seen_at: null, email_verified: true, role: 'member', is_active: true, joined_at: '2026-12-01T00:00:00Z', lifecycle_status: 'active',
  pending_invite_id: null, pending_invite_expires_at: null, stats: { assigned_tasks_open: 4, spaces: 13, wiki_pages: 0, active_mcp_tokens: 0, active_oauth_grants: 0 }, agent: null, ...extra });
const JONAH = person('u-j', 'Jonah Becker');
const PEOPLE = {
  '/api/members/directory': { members: [JONAH, person('u-k', 'Katharina ' + LONG, { title: 'Head of ' + LONG })], invites: [], summary: { active: 2, pending: 0, inactive: 0, agents: 0 } },
  '/api/members/u-j/detail': { member: JONAH, spaces: [], open_tasks: [], led_projects: [], pending_invites: [], mcp_tokens: [], oauth_grants: [] },
  '/api/members/u-j/offboarding-preview': {
    personal_drive_with_documents: true,
    revoke_now: { spaces: [], teams: [], groups: [], secondary_task_assignments: 0, active_mcp_tokens: 0, active_api_keys: 0, active_oauth_grants: 0 },
    needs_reassignment: { primary_open_tasks: [], led_projects: [], led_teams: [] },
    counts: { spaces: 13, hidden_spaces: 2, teams: 1, groups: 0, primary_open_tasks: 4, secondary_task_assignments: 0, led_projects: 0, led_teams: 0, active_mcp_tokens: 0, active_api_keys: 0, active_oauth_grants: 0 },
  },
};
// end fixtures

const ENTRY = `import { createElement } from 'react';
import { createRoot } from 'react-dom/client';
import Connections from './src/app/(app)/settings/integrations/page';
import Developer from './src/app/(app)/settings/agent-employees/[id]/developer/page';
import Governance from './src/app/(app)/settings/agent/page';
import People from './src/app/(app)/settings/members/page';
const PAGES = { connections: Connections, developer: Developer, governance: Governance, people: People };
createRoot(document.getElementById('root')).render(createElement(PAGES[window.__page]));`;

let css = '';
let js = '';
let browser: any;
before(async () => {
  css = await appStyles(['src/app/(app)/settings', 'src/components']);
  const result = await build({
    stdin: { contents: ENTRY, resolveDir: web, loader: 'tsx' },
    bundle: true, write: false, platform: 'browser', format: 'iife', logLevel: 'silent', jsx: 'automatic', loader: { '.css': 'empty' },
    banner: { js: 'var process = { env: { NODE_ENV: "test" } };' },
    define: { 'process.env.NODE_ENV': '"test"' },
    alias: { 'next/navigation': path.join(web, 'test/mounted/next-navigation.tsx'), '@': path.join(web, 'src') },
    plugins: [{ name: 'boundaries', setup(b: any) {
      b.onResolve({ filter: /^next\/link$/ }, () => ({ path: 'link', namespace: 'link' }));
      b.onLoad({ filter: /.*/, namespace: 'link' }, () => ({ loader: 'js', resolveDir: web, contents:
        "import { createElement } from 'react'; export default function Link({ href, children, prefetch, ...rest }) { return createElement('a', { href, ...rest }, children); }" }));
      b.onResolve({ filter: /^@\/lib\/auth-context$/ }, () => ({ path: 'session', namespace: 'session' }));
      b.onLoad({ filter: /.*/, namespace: 'session' }, () => ({ loader: 'js', contents: `
        export function useAuth() {
          return { user: { id: 'u-me', name: 'Ines Okafor', email: 'ines@example.test', role: 'owner', avatar_url: null, timezone: 'UTC' },
            org: { id: 'o1', name: 'Northwind', slug: 'northwind', defty_user_id: 'u-defty' }, paused: null, loading: false,
            sessionCacheScope: 'settings-phone', replaceUser() {}, refreshUser: async () => {}, logout: async () => {},
            sessionTicket: () => ({ generation: 0, identity: null }), adoptSession: () => true };
        }` }));
      b.onResolve({ filter: /^@\/lib\/api$/ }, () => ({ path: 'api', namespace: 'api' }));
      b.onLoad({ filter: /.*/, namespace: 'api' }, () => ({ loader: 'js', resolveDir: web, contents: `
        export * from ${JSON.stringify(path.join(web, 'src/lib/api.ts'))};
        const send = async (path) => {
          const body = window.__data[path.split('?')[0]] ?? [];
          return { ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body) };
        };
        export const api = { get: send, post: send, patch: send, put: send, delete: send, fetch: send, getAccessToken: () => null };` }));
    } }],
  });
  js = result.outputFiles[0].text;
  browser = await chromium.launch({ headless: true, ...(process.env.DEFT_TEST_BROWSER_EXECUTABLE ? { executablePath: process.env.DEFT_TEST_BROWSER_EXECUTABLE } : {}) });
});
after(async () => { await browser?.close(); });

async function open(t: any, name: string, data: object, width: number) {
  const context = await browser.newContext({ viewport: { width, height: 800 }, hasTouch: true });
  t.after(() => context.close());
  const page = await context.newPage();
  page.setDefaultTimeout(8000);
  const errors: string[] = [];
  page.on('pageerror', (e: Error) => errors.push(e.message));
  await page.route('**/*', (route: any) => route.fulfill({ contentType: 'text/html', body: appHtml({ theme: 'light', css }) }));
  await page.goto(`${ORIGIN}/settings`);
  await page.evaluate(([which, replies]: [string, object]) => Object.assign(window, { __page: which, __data: replies, __deftTestParams: { id: 'e1' } }), [name, data]);
  await page.addScriptTag({ content: js });
  return { page, errors };
}

const box = async (locator: any) => (await locator.boundingBox())!;
/** Buttons and button-like links that stick out of the screen, or whose words do not fit inside them. */
const broken = (page: any) => page.evaluate(() => [...document.querySelectorAll('button, a.deft-btn, a.deft-control')].flatMap((el) => {
  const rect = el.getBoundingClientRect();
  if (!rect.width) return [];
  const name = (el.getAttribute('aria-label') || el.textContent || '').trim().slice(0, 40);
  if (rect.left < -0.5 || rect.right > window.innerWidth + 0.5) return [`${name}: off the screen (${Math.round(rect.left)} to ${Math.round(rect.right)})`];
  if (el.classList.contains('deft-btn') && el.scrollWidth > el.clientWidth + 1) return [`${name}: squeezed`];
  return [];
}));

for (const width of [320, 360, 390]) {
  test(`${width} px, Tool connections: quick-connect buttons wrap, and a server’s actions have a row of their own`, async (t) => {
    const { page, errors } = await open(t, 'connections', CONNECTIONS, width);
    const name = page.locator('button[aria-expanded]');
    await name.waitFor();
    assert.deepEqual(await broken(page), []);
    const testButton = page.getByRole('button', { name: 'Test', exact: true });
    const head = await box(name);
    assert.ok((await box(testButton)).y >= head.y + head.height - 0.5, 'the actions are under the name');
    await page.getByRole('button', { name: /^Delete Zapier/ }).click();
    for (const label of ['Confirm', 'Cancel']) {
      const button = await box(page.getByRole('button', { name: label, exact: true }));
      assert.ok(button.height >= 44, `${label} is ${button.height} px tall`);
    }
    assert.deepEqual(await broken(page), []);
    assert.deepEqual(errors, []);
  });

  test(`${width} px, Developer: “Save access” keeps its size with the sentence under it, every button is whole and a code block keeps room for Copy`, async (t) => {
    const { page, errors } = await open(t, 'developer', DEVELOPER, width);
    const save = page.getByRole('button', { name: 'Save access' });
    await save.waitFor();
    assert.equal(await page.getByRole('button', { name: 'Regenerate' }).count(), 2);
    assert.deepEqual(await broken(page), []);
    const button = await box(save);
    assert.ok(button.height >= 44 && button.height <= 48, `one line, 44 px: ${button.height}`);
    assert.ok(await save.evaluate((el: HTMLElement) => el.scrollWidth <= el.clientWidth + 1), 'not squeezed');
    const sentence = await box(page.getByText('Applies to the current token right away'));
    assert.ok(sentence.y >= button.y + button.height - 0.5, 'the sentence is under the button');
    const covered = await page.evaluate(() => [...document.querySelectorAll('pre')].flatMap((pre) => {
      const copy = pre.parentElement!.querySelector('button[aria-label="Copy"]');
      if (!copy) return [];
      const [text, button, block] = [pre, copy, pre.parentElement!].map((el) => el.getBoundingClientRect());
      return button!.left >= text!.right - 0.5 && button!.bottom <= block!.bottom + 0.5 ? [] : [pre.textContent!.slice(0, 30)];
    }));
    assert.ok(await page.locator('pre').count() > 0, 'there is a code block');
    assert.deepEqual(covered, []);
    assert.deepEqual(errors, []);
  });

  test(`${width} px, Governance: name and menu on top, figures and the pending link below`, async (t) => {
    const { page, errors } = await open(t, 'governance', GOVERNANCE, width);
    const pending = page.getByTestId('employee-pending-forge');
    await pending.waitFor();
    const name = await box(page.locator('p[title^="Forge of the"]'));
    const menu = await box(page.getByTestId('employee-menu-forge'));
    const figures = await box(page.getByText('12 turns / 24h'));
    const link = await box(pending);
    assert.ok(name.width >= 100, `the name can be read: ${name.width} px`);
    assert.ok(menu.y < figures.y, 'the menu is above the figures');
    assert.ok(figures.y >= name.y + name.height - 0.5 && link.y >= name.y + name.height - 0.5, 'figures and link are under the name');
    assert.ok(link.height >= 44, `the pending link is ${link.height} px tall`);
    assert.ok(menu.x + menu.width <= width + 0.5 && link.x + link.width <= width + 0.5, 'nothing runs off');
    assert.deepEqual(errors, []);
  });

  test(`${width} px, People: the question before someone is removed wraps inside its card`, async (t) => {
    const { page, errors } = await open(t, 'people', PEOPLE, width);
    await page.getByRole('button', { name: 'Remove', exact: true }).click();
    const question = page.getByTestId('remove-question');
    await page.getByTestId('offboarding-replacement-select').waitFor();
    const outside = await question.evaluate((box: HTMLElement) => {
      const card = box.closest('aside')!.getBoundingClientRect();
      const own = box.getBoundingClientRect();
      const out = [...box.querySelectorAll('*')].filter((el) => !(el instanceof SVGElement) && el.tagName !== 'OPTION')
        .filter((el) => { const rect = el.getBoundingClientRect(); return rect.width > 0 && (rect.right > own.right + 0.5 || rect.left < own.left - 0.5); })
        .map((el) => (el.textContent || el.tagName).trim().slice(0, 40));
      return own.right > card.right + 0.5 ? ['the question itself', ...out] : out;
    });
    assert.deepEqual(outside, []);
    assert.deepEqual(errors, []);
  });
}
