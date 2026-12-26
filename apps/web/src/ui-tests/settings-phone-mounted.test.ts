import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { appHtml, appStyles } from '../../test/mounted/app-styles';
import { takes44, tapFaults } from '../../test/mounted/tap-area';

// Settings on a phone (170), in a browser, with long names: Service API access, Tool connections, an agent's Developer page, Governance, Tags, Profile
// and the question before a person is removed (also at the desktop widths, where its card is narrow).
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
const TOOL = 'search_every_issue_in_the_' + LONG;
const SERVER = { id: 'c1', name: 'Zapier for the ' + LONG + ' team', transport: 'sse', url: URL_LONG, is_active: true, tools_cache: [{ name: TOOL, description: 'Send' }], last_connected_at: null,
  connection_error: 'Could not reach ' + URL_LONG, default_trust_tier: 'quick', created_at: '2026-12-01T00:00:00Z' };
const CONNECTIONS = {
  '/api/mcp-connections': [SERVER],
  '/api/mcp-connections/c1': { ...SERVER, tool_overrides: [] },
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
  '/api/agent-employees/e1/turns': { turns: [{ id: 'n1', trigger_kind: 'mention', space_id: null, input_messages_json: [], tool_calls_json: [], raw_reply_text: 'Done', latency_ms: 12, model_name: null, tokens_in: 1, tokens_out: 1, result: 'success', error: null, created_at: '2026-12-01T00:00:00Z' }] },
  '/api/agent-employees/e1/turns/n1/receipt': { action_id: 'a1' },
};
const TAGS = {
  '/api/tags': [{ id: 't1', name: LONG + LONG, color: 'teal', count: 3 }],
  '/api/tags/t1/entities': [],
};
const person = (id = '', name = '', extra = {}) => ({ id, name, email: id + '@example.test', kind: 'human', avatar_url: null, title: null, profile_summary: null, expertise_tags: [], timezone: 'UTC',
  status_emoji: null, status_text: null, last_seen_at: null, email_verified: true, role: 'member', is_active: true, joined_at: '2026-12-01T00:00:00Z', lifecycle_status: 'active',
  pending_invite_id: null, pending_invite_expires_at: null, stats: { assigned_tasks_open: 4, spaces: 13, wiki_pages: 0, active_mcp_tokens: 0, active_oauth_grants: 0 }, agent: null, ...extra });
const JONAH = person('u-j', 'Jonah Becker' + LONG);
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
const ACCESS = {
  '/api/agent-employees': [{ id: 'e1', name: 'Forge', role: 'Agent', is_active: true }],
  '/api/api-keys': [{ id: 'k1', name: 'Forge of the status page team', key_prefix: 'deft_ab12cd', agent_employee_id: 'e1', permissions: ['mcp:full'], rate_limit_per_minute: 60,
    rate_limit_per_day: 10000, last_used_at: '2026-12-01T00:00:00Z', request_count: 1204, is_active: true, agent_key: true, expires_at: null, created_at: '2026-11-01T00:00:00Z' }],
};
const CALENDAR = { '/api/ics/subscriptions': [], '/api/ics/my-feed-url': { feed_url: 'https://deft.example.test/api/ics/feed/abc.ics' } };
const ME = { '/me': { title: 'Product designer for the status page, the first week and everything a customer sees', show_read_receipts: true } };
// end fixtures

const ENTRY = `import { createElement } from 'react';
import { createRoot } from 'react-dom/client';
import Access from './src/app/(app)/settings/api-access/page';
import Calendar from './src/app/(app)/settings/calendar/page';
import Connections from './src/app/(app)/settings/integrations/page';
import Developer from './src/app/(app)/settings/agent-employees/[id]/developer/page';
import Governance from './src/app/(app)/settings/agent/page';
import People from './src/app/(app)/settings/members/page';
import Profile from './src/app/(app)/settings/profile/page';
import Tags from './src/app/(app)/settings/tags/page';
const PAGES = { access: Access, calendar: Calendar, connections: Connections, developer: Developer, governance: Governance, people: People, profile: Profile, tags: Tags };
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
          return { user: { id: 'u-me', name: 'Ines Okafor', email: 'ines@example.test', role: 'owner', avatar_url: null, timezone: 'UTC', ...window.__data['/me'] },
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
/** What sticks out of the Remove question, and whether the question sticks out of the card it is in. */
const outsideQuestion = (question: any) => question.evaluate((box: HTMLElement) => {
  const card = box.parentElement!.getBoundingClientRect();
  const own = box.getBoundingClientRect();
  const out = [...box.querySelectorAll('*')].filter((el) => !(el instanceof SVGElement) && el.tagName !== 'OPTION')
    .filter((el) => { const rect = el.getBoundingClientRect(); return rect.width > 0 && (rect.right > own.right + 0.5 || rect.left < own.left - 0.5); })
    .map((el) => (el.textContent || el.tagName).trim().slice(0, 40));
  const walker = document.createTreeWalker(box, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (node.parentElement!.tagName === 'OPTION') continue;
    const range = document.createRange();
    range.selectNodeContents(node);
    if ([...range.getClientRects()].some((rect) => rect.right > own.right + 0.5 || rect.left < own.left - 0.5)) out.push(`words: ${(node.textContent || '').trim().slice(0, 40)}`);
  }
  return own.right > card.right + 0.5 ? [`the question, by ${Math.round(own.right - card.right)} px`, ...out] : out;
});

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
      const found = page.getByRole('button', { name: label, exact: true });
      const button = await box(found);
      assert.equal(Math.round(button.height), 32, `${label} is ${button.height} px tall`);
      assert.ok(await takes44(found), `${label} takes a tap over 44 by 44`);
    }
    assert.deepEqual(await broken(page), []);
    assert.deepEqual(errors, []);
  });

  test(`${width} px, Developer: “Save access” keeps its size with the sentence under it, every button is whole and a code block keeps room for Copy`, async (t) => {
    const { page, errors } = await open(t, 'developer', DEVELOPER, width);
    const save = page.getByRole('button', { name: 'Save access' });
    await save.waitFor();
    // The agent never connected: both key buttons say what they do for a first connection.
    assert.equal(await page.getByRole('button', { name: /^(Create connection key|Create channel key)$/ }).count(), 2);
    assert.deepEqual(await broken(page), []);
    const button = await box(save);
    assert.equal(Math.round(button.height), 32, `one line, slim: ${button.height}`);
    assert.ok(await save.evaluate((el: HTMLElement) => el.scrollWidth <= el.clientWidth + 1), 'not squeezed');
    const sentence = await box(page.getByText('Applies to the current token right away'));
    assert.ok(sentence.y >= button.y + button.height - 0.5, 'the sentence is under the button');
    // After the places are read: this one scrolls the page.
    assert.ok(await takes44(save), 'and 44 px to press');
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
    assert.equal(Math.round(link.height), 32, 'the pending link is a slim pill');
    assert.ok(await takes44(pending), 'and takes a tap over 44 by 44');
    assert.ok(menu.x + menu.width <= width + 0.5 && link.x + link.width <= width + 0.5, 'nothing runs off');
    assert.deepEqual(errors, []);
  });

  test(`${width} px, People: the question before someone is removed wraps inside its card`, async (t) => {
    const { page, errors } = await open(t, 'people', PEOPLE, width);
    await page.getByRole('button', { name: 'Remove', exact: true }).click();
    const question = page.getByTestId('remove-question');
    await page.getByTestId('offboarding-replacement-select').waitFor();
    assert.deepEqual(await outsideQuestion(question), []);
    for (const choice of ['offboarding-drive-hand-over', 'offboarding-drive-freeze']) {
      const label = await box(page.getByTestId(choice).locator('xpath=..'));
      assert.ok(label.height >= 44, `${choice} is ${label.height} px tall`);
    }
    assert.deepEqual(errors, []);
  });

  test(`${width} px, an open server: the tool’s name keeps the width and the approval choice is under it`, async (t) => {
    const { page, errors } = await open(t, 'connections', CONNECTIONS, width);
    await page.locator('button[aria-expanded]').click();
    const toolName = page.locator('span[title^="search_every_issue"]');
    await toolName.waitFor();
    const name = await box(toolName);
    const choice = await box(page.getByRole('combobox', { name: /^Approval for/ }));
    assert.ok(name.width >= 120, `the name has ${name.width} px`);
    assert.ok(choice.y >= name.y + name.height - 0.5, 'the choice is on its own line');
    assert.ok(choice.x + choice.width <= width + 0.5, 'and inside the screen');
    const reason = page.getByText(/^Could not reach/);
    assert.ok(await reason.evaluate((el: HTMLElement) => el.scrollWidth <= el.clientWidth + 1), 'a long address in the reason wraps');
    assert.deepEqual(await broken(page), []);
    assert.deepEqual(errors, []);
  });

  test(`${width} px, Profile: a long title in the preview leaves every card and field inside the screen`, async (t) => {
    const { page, errors } = await open(t, 'profile', ME, width);
    await page.getByText(ME['/me'].title).waitFor();
    const outside = await page.evaluate(() => [...document.querySelectorAll('.deft-soft-card, input, textarea')]
      .filter((el) => el.getBoundingClientRect().right > window.innerWidth + 0.5).map((el) => el.tagName));
    assert.deepEqual(outside, []);
    assert.deepEqual(errors, []);
  });

  test(`${width} px, Tags: the heading of a long tag wraps and keeps its count`, async (t) => {
    const { page, errors } = await open(t, 'tags', TAGS, width);
    await page.locator('button[aria-pressed="false"]').filter({ hasText: '#' }).click();
    const heading = page.locator('h3.deft-section-title');
    await heading.waitFor();
    const outside = await heading.evaluate((el: HTMLElement) => {
      const card = el.closest('.deft-soft-card')!.getBoundingClientRect();
      return [el, el.nextElementSibling!].filter((part) => part.getBoundingClientRect().right > card.right + 0.5 || part.getBoundingClientRect().width === 0).map((part) => part.textContent);
    });
    assert.deepEqual(outside, []);
    assert.deepEqual(errors, []);
  });

  test(`${width} px, Governance: a receipt opened from the drawer lies over it`, async (t) => {
    const { page, errors } = await open(t, 'governance', GOVERNANCE, width);
    await page.getByTestId('employee-row-forge').locator('button').first().click();
    await page.locator('button[aria-expanded="false"]').filter({ hasText: 'mention' }).click();
    await page.getByTestId('turn-view-receipt-n1').click();
    const close = page.getByTestId('receipt-close');
    await close.waitFor();
    assert.ok(await close.evaluate((el: HTMLElement) => {
      const rect = el.getBoundingClientRect();
      return el.contains(document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2));
    }), 'its Close is on top');
    // A dialog takes the keyboard in the frame after it is drawn.
    await page.waitForFunction(() => document.activeElement?.getAttribute('data-testid') === 'receipt-close');
    assert.deepEqual(errors, []);
  });
}

for (const width of [1024, 1280, 1440]) {
  test(`${width} px, People: the question before someone is removed stays inside its card`, async (t) => {
    const { page, errors } = await open(t, 'people', PEOPLE, width);
    await page.getByRole('button', { name: 'Remove', exact: true }).click();
    await page.getByTestId('offboarding-replacement-select').waitFor();
    assert.deepEqual(await outsideQuestion(page.getByTestId('remove-question')), []);
    assert.deepEqual(errors, []);
  });
}

// From 768 px the app's side menu takes 240 px of the width.
for (const [width, menu] of [[320, 0], [360, 0], [390, 0], [768, 240], [960, 240], [1280, 240]] as const) {
  test(`${width} px, Service API access: the question before a key is ended wraps inside its card and leaves the key’s name`, async (t) => {
    const { page, errors } = await open(t, 'access', ACCESS, width);
    await page.addStyleTag({ content: `#root { margin-left: ${menu}px }` });
    const name = page.locator('p[title^="Forge of the"]');
    for (const [ask, about] of [['End key', 'End'], ['Delete key', 'Delete']] as const) {
      await page.getByRole('button', { name: ask }).click();
      const question = page.getByRole('group', { name: `${about} Forge of the status page team` });
      await question.waitFor();
      assert.deepEqual(await outsideQuestion(question), []);
      assert.deepEqual(await broken(page), []);
      assert.ok(await name.evaluate((el: HTMLElement) => el.scrollWidth <= el.clientWidth + 1), 'the whole name can be read');
      const confirm = await box(question.getByRole('button', { name: 'Confirm' })), keep = await box(question.getByRole('button', { name: 'Keep this key' }));
      const gap = Math.max(keep.x - confirm.x - confirm.width, keep.y - confirm.y - confirm.height);
      assert.ok(gap >= 8 - 0.5, `${gap} px between Confirm and the X`);
      await question.getByRole('button', { name: 'Keep this key' }).click();
    }
    assert.deepEqual(errors, []);
  });
}

for (const [width, scheme] of [[390, 'a phone'], [820, 'a touch tablet']] as const) {
  test(`${width} px, Calendar: on ${scheme} the provider pills show 32 px and no tap on one reaches its neighbour`, async (t) => {
    const { page, errors } = await open(t, 'calendar', CALENDAR, width);
    await page.getByRole('button', { name: 'Add', exact: true }).click();
    const pills = page.locator('form .grid > .deft-pill');
    await pills.first().waitFor();
    assert.ok(await pills.count() >= 4, 'the providers are offered');
    assert.deepEqual(await pills.evaluateAll((all: HTMLElement[]) => all.map((el) => Math.round(el.getBoundingClientRect().height))), Array(await pills.count()).fill(32));
    assert.deepEqual(await tapFaults(pills), []);
    assert.deepEqual(errors, []);
  });
}

test('Profile, Security: on a phone nothing can be scrolled to below the page', async (t) => {
  const row = (n: number) => ({ id: String(n).repeat(64), signed_in_at: `2026-12-0${n}T09:00:00.000Z`, expires_in_ms: 86400_000, current: n === 5, workspace: null });
  const { page, errors } = await open(t, 'profile', { ...ME, '/api/auth/sign-ins': { sign_ins: [5, 4, 3, 2].map(row) } }, 390);
  await page.addStyleTag({ content: 'html, body, #root { height: 100%; }' });
  await page.getByRole('tab', { name: 'Security' }).click();
  await page.getByRole('button', { name: 'Sign out everywhere else' }).waitFor();
  assert.equal(await page.evaluate(() => document.documentElement.scrollHeight - window.innerHeight), 0);
  assert.deepEqual(errors, []);
});
