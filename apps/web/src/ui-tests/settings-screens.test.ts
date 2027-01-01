/**
 * Settings and agents (170). Two kinds of check:
 *
 * - source rules for the look: page titles, no text under 11px, no forced capitals, no colour of a page's own, no
 *   browser confirm boxes;
 * - the real pages, with only the network, session and address replaced, drawn in an in-memory page: the confirm
 *   boxes name the thing, placeholders are not buttons, counts read "1 space", a provider is called by its name, and
 *   an agent looks and reads like an agent.
 */
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import test, { after } from 'node:test';
import { fileURLToPath } from 'node:url';

const web = fileURLToPath(new URL('../..', import.meta.url));
const require = createRequire(path.join(web, 'package.json'));
const { build } = require('esbuild');
const { Window } = createRequire(path.join(web, '../../packages/doc-schema/package.json'))('happy-dom');
const src = (relative: string) => path.join(web, 'src', relative);

// ── Source rules ────────────────────────────────────────────────

/** Every Settings page and every component only Settings shows. Appearance, and the two-step pieces, are built elsewhere. */
const SETTINGS_FILES = [
  ...(readdirSync(src('app/(app)/settings'), { recursive: true }) as string[])
    .map((file) => file.replaceAll('\\', '/'))
    .filter((file) => file.endsWith('.tsx') && !file.endsWith('.test.tsx') && !file.startsWith('appearance/'))
    .map((file) => `app/(app)/settings/${file}`),
  ...['agent-employee-access-form', 'agent-projects-form', 'browser-notification-settings', 'bulk-invite-panel', 'mcp-connection-form',
    'personal-agents-card', 'personal-agents-switch', 'session-turn-card', 'settings-section-nav', 'settings-steps', 'trust-level-control', 'web-search-setting', 'connected-writing-setting'].map((name) => `components/${name}.tsx`),
];
const sources = SETTINGS_FILES.map((file) => ({ file, text: readFileSync(src(file), 'utf8').replace(/\/\*[\s\S]*?\*\/|^\s*\/\/.*$/gm, '') }));

/** Lines of the settings files that match, as `file:line  text`. */
function hits(pattern: RegExp, skip: (file: string, line: string) => boolean = () => false): string[] {
  return sources.flatMap(({ file, text }) => text.split('\n').flatMap((line, index) =>
    pattern.test(line) && !skip(file, line) ? [`${file}:${index + 1}  ${line.trim().slice(0, 120)}`] : []));
}

test('every page title uses the one title style', () => {
  const titles = sources.flatMap(({ file, text }) => [...text.matchAll(/<h1\b[^>]*>/g)].map((match) => ({ file, tag: match[0] })));
  assert.ok(titles.length >= 15, `found ${titles.length} titles`);
  assert.deepEqual(titles.filter(({ tag }) => !/deft-page-title/.test(tag)).map(({ file }) => file), []);
});

test('no browser confirm, prompt or alert', () => {
  assert.deepEqual(hits(/(?:\bwindow\.(?:confirm|prompt|alert)\b|(?<![.\w])(?:confirm|alert|prompt)\(\s*['"`])/), []);
});

test('no text below 11px', () => {
  assert.deepEqual(hits(/text-\[(?:[0-9](?:\.\d+)?|10(?:\.\d+)?)px\]|text-\[0\.(?:[0-5]\d*|6[0-7]\d*)rem\]|fontSize:\s*['"]?(?:[0-9]|10)(?:\.\d+)?(?:px)?['"]?\s*[,}]/), []);
});

test('labels are in sentence case: nothing forces capitals', () => {
  assert.deepEqual(hits(/\buppercase\b|textTransform:\s*['"]uppercase/), []);
});

test('no colour of a page’s own: hex, rgb or a Tailwind palette', () => {
  // Colours a person picks for a tag are data, not interface.
  const picked = (file: string, line: string) => /tags\/page\.tsx$/.test(file) && /'#[0-9A-Fa-f]{6}'/.test(line);
  assert.deepEqual(hits(/(?<![&\w])#(?:[0-9a-fA-F]{6}|[0-9a-fA-F]{3})\b|\brgba?\(|\b(?:text|bg|border)-(?:red|amber|green|emerald|blue|violet|purple|gray|zinc|slate|yellow|orange|indigo)-\d{2,3}/, picked), []);
});

test('no class that names a colour the app does not define', () => {
  assert.deepEqual(hits(/(?<!--)\b(?:text|bg|border)-(?:muted-foreground|card|primary-foreground|border|background|accent|destructive|primary)\b(?![-(])/), []);
});

test('a red button is filled with the delete colour, never the error text colour', () => {
  assert.deepEqual(hits(/background:\s*[^,}]*var\(--(?:error|danger)\b[^)]*\)[^}]*color:\s*['"]white|bg-\[var\(--(?:error|danger)\)\]/), []);
});

test('a task priority in Teams takes the priority colours', () => {
  const teams = sources.find(({ file }) => file.endsWith('settings/teams/page.tsx'))!.text;
  assert.match(teams, /priorityVisual\(task\.priority\)/);
  assert.doesNotMatch(teams, /task\.priority === 'p0' \|\| task\.priority === 'p1'/);
});

// ── The real pages ──────────────────────────────────────────────

/** `wait`: the answer is held back until this is let go. */
type Reply = { status?: number; body: unknown; wait?: Promise<unknown> };
type Call = { method: string; path: string; body?: unknown; key?: string };

const bundles = new Map<string, Promise<string>>();
function bundle(page: string, named = 'default'): Promise<string> {
  const key = `${page}#${named}`;
  if (!bundles.has(key)) bundles.set(key, build({
    stdin: {
      contents: `
        import { createElement } from 'react';
        import { createRoot } from 'react-dom/client';
        import { ${named} as Page } from ${JSON.stringify(src(page))};
        import { Toasts } from ${JSON.stringify(src('components/toast.tsx'))};
        window.__root = createRoot(document.getElementById('root'));
        window.__root.render(createElement('div', null, createElement(Page, window.__props), createElement(Toasts)));`,
      resolveDir: web, loader: 'tsx',
    },
    bundle: true, write: false, outdir: 'out', platform: 'browser', format: 'iife', logLevel: 'silent', jsx: 'automatic',
    define: { 'process.env.NODE_ENV': '"test"' },
    banner: { js: 'var process = { env: { NODE_ENV: "test" } };' },
    alias: { 'next/navigation': path.join(web, 'test/mounted/next-navigation.tsx'), '@': path.join(web, 'src') },
    plugins: [{
      name: 'boundaries',
      setup(b: any) {
        b.onResolve({ filter: /^@\/lib\/auth-context$/ }, () => ({ path: 'session', namespace: 'session' }));
        b.onLoad({ filter: /.*/, namespace: 'session' }, () => ({ loader: 'js', contents: `
          export function useAuth() {
            return { user: window.__user, org: { id: 'o1', name: 'Northwind', slug: 'northwind', defty_user_id: 'u-defty' },
              paused: null, loading: false, sessionCacheScope: 'settings-test', replaceUser() {}, refreshUser: async () => {},
              logout: async () => {}, sessionTicket: () => ({ generation: 0, identity: null }), adoptSession: () => true };
          }` }));
        b.onResolve({ filter: /^@\/lib\/api$/ }, () => ({ path: 'api', namespace: 'api' }));
        b.onLoad({ filter: /.*/, namespace: 'api' }, () => ({ loader: 'js', resolveDir: web, contents: `
          export * from ${JSON.stringify(src('lib/api.ts'))};
          const send = async (method, path, body, init) => {
            const reply = window.__api(method, path, body, init?.headers?.['Idempotency-Key']);
            if (reply.wait) await reply.wait;
            if (reply.status === 0) throw new TypeError('Failed to fetch');
            const status = reply.status ?? 200;
            return { ok: status < 300, status, json: async () => reply.body, text: async () => JSON.stringify(reply.body) };
          };
          export const api = {
            get: (path) => send('GET', path), post: (path, body, init) => send('POST', path, body, init),
            patch: (path, body) => send('PATCH', path, body), put: (path, body) => send('PUT', path, body),
            delete: (path, body) => send('DELETE', path, body), fetch: (path, init) => send(init?.method ?? 'GET', path, typeof init?.body === 'string' ? JSON.parse(init.body) : undefined),
            getAccessToken: () => null,
          };` }));
      },
    }],
  }).then((result: any) => result.outputFiles.find((output: { path: string }) => !output.path.endsWith('.css')).text));
  return bundles.get(key)!;
}

const open: Array<() => Promise<void>> = [];
after(async () => { for (const close of open) await close(); });

async function show(page: string, options: {
  /** `path` is without its query, `full` with it. */
  api: (method: string, path: string, body: unknown, full: string) => Reply | undefined;
  role?: 'owner' | 'admin' | 'member' | 'guest';
  /** For a part of a page rather than a page. */
  props?: Record<string, unknown>;
  address?: string;
  params?: Record<string, string>;
  named?: string;
}) {
  const code = await bundle(page, options.named);
  const window = new Window({ url: `http://127.0.0.1${options.address ?? '/settings'}`, settings: { enableJavaScriptEvaluation: true, suppressInsecureJavaScriptEnvironmentWarning: true } });
  window.document.body.innerHTML = '<div id="root"></div>';
  const calls: Call[] = [];
  window.__user = { id: 'u-me', name: 'Ines Okafor', email: 'ines@example.test', role: options.role ?? 'owner', avatar_url: null, timezone: 'UTC' };
  window.__deftTestParams = options.params ?? {};
  window.__props = options.props ?? {};
  window.__api = (method: string, full: string, body?: unknown, key?: string) => {
    const bare = full.split('?')[0]!;
    calls.push({ method, path: bare, body, ...(key ? { key } : {}) });
    return options.api(method, bare, body, full) ?? { body: [] };
  };
  const problems: string[] = [];
  window.console.error = (...args: unknown[]) => { problems.push(args.map(String).join(' ').slice(0, 400)); };
  window.console.timeStamp = () => {};
  window.confirm = () => { problems.push('window.confirm was called'); return false; };
  window.addEventListener('error', (event: any) => problems.push(String(event.error?.stack ?? event.message).slice(0, 400)));
  window.eval(code);
  open.push(async () => { window.__root?.unmount(); await window.happyDOM.close(); });
  const { document } = window;

  const until = async <T>(what: string, look: () => T | null | undefined | false): Promise<T> => {
    const started = Date.now();
    for (;;) {
      const found = look();
      if (found) return found;
      assert.ok(Date.now() - started < 10_000, `${what}\n${document.body.textContent.slice(0, 600)}\n${problems.join('\n')}`);
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  };
  const all = (selector: string): any[] => [...document.querySelectorAll(selector)];
  const nameOf = (element: any) => (element.getAttribute('aria-label') ?? element.textContent ?? '').replace(/\s+/g, ' ').trim();
  const button = (name: string | RegExp, within: any = document) => [...within.querySelectorAll('button')]
    .find((candidate: any) => (typeof name === 'string' ? nameOf(candidate) === name : name.test(nameOf(candidate))));
  const click = async (name: string | RegExp, within?: any) => {
    const target: any = await until(`a button named ${name}`, () => button(name, within ?? document));
    target.click();
  };
  const text = () => (document.body.textContent ?? '').replace(/\s+/g, ' ');
  return { document, window, calls, until, all, button, click, text, nameOf };
}

const GROUP = { id: 'g1', name: 'Press crew', handle: 'press', description: null, member_count: 2 };

test('deleting a mention group asks in Deft’s own box, naming it', async () => {
  const page = await show('app/(app)/settings/groups/page.tsx', {
    api: (method, at) => at === '/api/groups' ? { body: [GROUP] } : method === 'DELETE' ? { body: {} } : undefined,
  });
  const deletes = () => page.calls.filter((call) => call.method === 'DELETE').map((call) => call.path);
  await page.click('Delete Press crew');
  const dialog: any = await page.until('a confirm box', () => page.document.querySelector('[role="dialog"], [role="alertdialog"]'));
  assert.match(dialog.textContent, /Press crew/);
  assert.deepEqual(deletes(), []);
  await page.click('Cancel', dialog);
  await page.until('the box closes', () => !page.document.querySelector('[role="dialog"], [role="alertdialog"]'));
  assert.deepEqual(deletes(), []);
  await page.click('Delete Press crew');
  await page.click('Delete group', await page.until('the box again', () => page.document.querySelector('[role="dialog"], [role="alertdialog"]')));
  await page.until('the group is deleted', () => deletes().length === 1);
  assert.deepEqual(deletes(), ['/api/groups/g1']);
});

for (const [what, file, list, row, confirm, says] of [
  ['group', 'groups', '/api/groups', GROUP, ['Delete Press crew', 'Delete group'], 'Could not delete the group.'],
  ['tag', 'tags', '/api/tags', { id: 'x1', name: 'launch', color: null, count: 3 }, ['Delete tag launch', 'Delete tag'], 'Could not delete the tag.'],
  ['task rule', 'workflows', '/api/workflows', { id: 'r1', name: 'Ship on done', trigger_config: { to_status: 'done' }, action_type: 'notify', action_config: { kind: 'notify' }, is_active: true },
    ['Delete Ship on done', 'Delete task rule'], 'Could not delete Ship on done.'],
] as const) test(`once a ${what} is deleted, nothing says any longer that it could not be`, async () => {
  let status = 500;
  const page = await show(`app/(app)/settings/${file}/page.tsx`, { api: (method, at) => method === 'DELETE' ? { status, body: {} } : at === list ? { body: [row] } : undefined });
  const remove = async () => {
    await page.click(confirm[0]);
    await page.click(confirm[1], await page.until('a confirm box', () => page.document.querySelector('[role="dialog"], [role="alertdialog"]')));
  };
  await remove();
  await page.until('it says so', () => page.text().includes(says));
  status = 200;
  await remove();
  await page.until('it is gone', () => !page.button(confirm[0]));
  await page.until('and so are the words', () => !page.text().includes(says));
});

test('deleting a task rule asks in Deft’s own box, naming it', async () => {
  const rule = { id: 'r1', name: 'Ship on done', trigger_config: { to_status: 'done' }, action_type: 'notify', action_config: { kind: 'notify' }, is_active: true };
  const page = await show('app/(app)/settings/workflows/page.tsx', {
    api: (method, at) => at === '/api/workflows' ? { body: [rule] } : method === 'DELETE' ? { body: {} } : undefined,
  });
  await page.click('Delete Ship on done');
  const dialog: any = await page.until('a confirm box', () => page.document.querySelector('[role="dialog"], [role="alertdialog"]'));
  assert.match(dialog.textContent, /Ship on done/);
  await page.click('Delete task rule', dialog);
  await page.until('the rule is deleted', () => page.calls.some((call) => call.method === 'DELETE' && call.path === '/api/workflows/r1'));
});

test('revoking a webhook asks in Deft’s own box, naming it and saying what stops', async () => {
  const hook = { id: 'h1', label: 'Stripe events', slug: 'abc', fire_count: 0, last_fired_at: null, created_at: '2026-12-01T00:00:00Z' };
  const page = await show('app/(app)/settings/agent-employees/[id]/webhooks/page.tsx', {
    params: { id: 'e1' },
    api: (method, at) => method === 'DELETE' ? { body: {} }
      : at === '/api/agent-webhooks' ? { body: { webhooks: [hook] } }
        : at === '/api/agent-employees/e1' ? { body: { id: 'e1', name: 'Forge', management: { can_manage: true } } } : undefined,
  });
  await page.click('Revoke webhook Stripe events');
  const dialog: any = await page.until('a confirm box', () => page.document.querySelector('[role="dialog"], [role="alertdialog"]'));
  assert.match(dialog.textContent, /Stripe events/);
  assert.match(dialog.textContent, /404/);
  await page.click('Revoke webhook', dialog);
  await page.until('the webhook is revoked', () => page.calls.some((call) => call.method === 'DELETE' && call.path === '/api/agent-webhooks/h1'));
});

test('active webhooks are the ones that take calls; ended ones stand apart, with nothing to press', async () => {
  const hook = (id: string, label: string, enabled: boolean) => ({ id, agent_employee_id: 'e1', slug: `slug-${id}`, label, enabled, last_fired_at: null, fire_count: 3, created_at: '2026-01-01T00:00:00.000Z', schedules: null });
  const open = (webhooks: unknown[]) => show('app/(app)/settings/agent-employees/[id]/webhooks/page.tsx', {
    params: { id: 'e1' },
    api: (method, at) => at === '/api/agent-webhooks' ? { body: { webhooks } } : undefined,
  });
  const section = (page: Awaited<ReturnType<typeof open>>, name: string) =>
    [...page.document.querySelectorAll('section')].find((one: any) => one.getAttribute('aria-label') === name) as any;
  const page = await open([hook('h1', 'Stripe events', true), hook('h2', 'Old CRM', false)]);
  await page.until('the webhooks are shown', () => Boolean(section(page, 'Ended webhooks')));
  const [active, ended] = [section(page, 'Active webhooks'), section(page, 'Ended webhooks')];
  assert.match(active.textContent, /Stripe events/);
  assert.doesNotMatch(active.textContent, /Old CRM/);
  assert.match(ended.textContent, /Old CRM.*Its calls are refused/s);
  assert.doesNotMatch(ended.textContent, /Stripe events/);
  assert.equal(active.querySelectorAll('button').length, 2, 'copy and revoke');
  assert.equal(ended.querySelectorAll('button').length, 0);

  const over = await open([hook('h2', 'Old CRM', false)]);
  await over.until('the ended one is shown', () => Boolean(section(over, 'Ended webhooks')));
  assert.match(section(over, 'Active webhooks').textContent, /No active webhooks/);
  const none = await open([hook('h1', 'Stripe events', true)]);
  await none.until('the active one is shown', () => /Stripe events/.test(section(none, 'Active webhooks')?.textContent));
  assert.equal(section(none, 'Ended webhooks'), undefined);
});

test('a new webhook shows the address of the API, not of the web app', async () => {
  const hook = { id: 'h1', label: null, slug: 'abc', fire_count: 0, last_fired_at: null, created_at: '2026-12-01T00:00:00Z' };
  const page = await show('app/(app)/settings/agent-employees/[id]/webhooks/page.tsx', {
    params: { id: 'e1' },
    api: (method, at) => at === '/api/agent-webhooks'
      ? { body: method === 'POST' ? { hmac_key: 'key', webhook: hook, post_url: '/api/agent-webhooks/abc' } : { webhooks: [] } }
      : at === '/api/agent-employees/e1' ? { body: { id: 'e1', name: 'Forge', management: { can_manage: true } } } : undefined,
  });
  await page.click('Create webhook');
  await page.until('the address is shown', () => page.document.body.textContent.includes('/api/agent-webhooks/abc'));
  assert.ok(page.document.body.textContent.includes('http://localhost:3001/api/agent-webhooks/abc'), page.document.body.textContent);
});

const agent = (id: string, name: string, extra: object = {}) => ({
  id, user_id: `u-${id}`, name, slug: id, role: 'custom', is_active: true, is_byoa: true, trust_level: 'standard', max_daily_actions: 50,
  daily_action_count: 0, avatar_url: null, created_at: '2026-12-01T00:00:00Z', last_heartbeat_at: null, last_mcp_call_at: null,
  last_work_outcome_at: null, byoa_model_info: null, heartbeat_enabled: false, heartbeat_interval_min: 30, runtime_kind: 'custom_mcp',
  wake_mode: 'manual', certification_status: 'verified', unhealthy: false, unhealthy_reason: null, daily_cost_cents: 0,
  daily_budget_cents: 10_000, management: { can_manage: true }, ...extra,
});

test('the agents page: each agent is Deft’s square with the word for its state, and one main button', async () => {
  const page = await show('app/(app)/settings/agent-employees/page.tsx', {
    address: '/settings/agent-employees',
    api: (_method, at) => at === '/api/agent-employees'
      ? { body: [agent('a', 'Forge'), agent('b', 'Fern', { is_active: false }), agent('c', 'Finch', { unhealthy: true }), agent('d', 'Flint', { daily_cost_cents: 10_000 })] }
      : undefined,
  });
  await page.until('the agents', () => page.text().includes('Flint'));
  for (const [name, word] of [['Forge', null], ['Fern', 'Paused'], ['Finch', 'Stopped'], ['Flint', null]] as const) {
    const square: any = [...page.document.querySelectorAll('[data-avatar="agent"]')]
      .find((each: any) => each.closest('a')?.textContent.includes(name));
    assert.ok(square, `${name} has an avatar`);
    assert.match(square.className, /rounded-\[10px\]/, `${name} is a square`);
    assert.equal(square.getAttribute('aria-hidden'), 'true', `${name} is written beside its avatar, so the avatar is silent`);
    const link = square.closest('a');
    const words = [...link.querySelectorAll('span')].map((span: any) => span.textContent.trim());
    if (word) assert.ok(words.includes(word), `${name} says ${word}: ${words.join(' | ')}`);
    else assert.ok(!words.some((each) => ['Paused', 'Stopped', 'Over budget'].includes(each)), words.join(' | '));
  }
  const main = page.all('.deft-btn-primary');
  assert.deepEqual(main.map((element) => [element.tagName, page.nameOf(element)]), [['A', 'Create agent']]);
});

/** What the server tells a guest of an agent: who it is and whether it works, not how it is set up. */
const agentToldToGuest = (id: string, name: string, extra: object = {}) => ({
  id, user_id: `u-${id}`, name, slug: id, avatar_url: null, role: 'custom', runtime_kind: 'custom_mcp', is_active: true, created_at: '2026-12-01T00:00:00Z',
  management: { can_manage: false }, viewer_can_use: true, unhealthy: false, certification_status: 'verified', channel_status: 'connected',
  channel_has_error: false, last_mcp_call_at: new Date().toISOString(), pending_action_count: 0, ...extra,
});

test('the agents page says nothing in the place of what a guest is not told', async () => {
  const page = await show('app/(app)/settings/agent-employees/page.tsx', {
    role: 'guest', address: '/settings/agent-employees',
    api: (_method, at) => at === '/api/agent-employees'
      ? { body: [agentToldToGuest('a', 'Forge'), agentToldToGuest('b', 'Finch', { unhealthy: true })] } : undefined,
  });
  await page.until('the agents', () => page.text().includes('Finch'));
  const row = (name: string) => page.all('a').find((element) => element.textContent.includes(name))!.textContent.replace(/\s+/g, ' ');
  assert.match(row('Finch'), /an admin has to look at it/);
  for (const name of ['Forge', 'Finch']) assert.doesNotMatch(row(name), /undefined|null|NaN| \/ |skill|[Tt]rust|actions/);
});

test('the workspace agent page lists an agent to a guest without a word on its triggers', async () => {
  const open = (told: object) => show('app/(app)/settings/agent/page.tsx', {
    role: 'guest', api: (_method, at) => at === '/api/agent-employees' ? { body: [told] } : undefined,
  });
  const guests = await open(agentToldToGuest('a', 'Forge'));
  await guests.until('the agent', () => guests.text().includes('Forge'));
  assert.doesNotMatch(guests.text(), /triggers|heartbeat|undefined/i);
  await guests.click('Open drawer for Forge');
  await guests.until('its panel', () => guests.text().includes('Recent turns'));
  assert.doesNotMatch(guests.text(), /trust: |undefined/i);
  const theirOwn = await open({ ...agentToldToGuest('a', 'Forge'), trigger_subscriptions: [] });
  await theirOwn.until('the agent', () => theirOwn.text().includes('Forge'));
  assert.match(theirOwn.text(), /No triggers/);
});

test('People: a guest reads which program an agent is, and that it is paused, but not how it is doing', async () => {
  const card = async (is_active: boolean, told: object) => {
    const forge = {
      id: 'u-a', name: 'Forge', email: null, role: 'member', kind: 'agent', is_active: true, lifecycle_status: 'active', expertise_tags: [],
      stats: { active_mcp_tokens: 0, active_oauth_grants: 0, assigned_tasks_open: 0, spaces: 1 },
      agent: { id: 'a', name: 'Forge', role: 'custom', runtime_kind: 'hermes', is_active, ...told },
    };
    const page = await show('app/(app)/settings/members/page.tsx', {
      role: 'guest',
      api: (_method, at) => at === '/api/members/directory' ? { body: { members: [forge], invites: [], summary: {} } }
        : at.startsWith('/api/members/u-a') ? { body: { member: forge, spaces: [], open_tasks: [], mcp_tokens: [], oauth_grants: [], pending_invites: [] } } : undefined,
    });
    await page.until('the card', () => page.text().includes('Agent employee'));
    const title: any = page.all('div').find((element) => element.textContent.trim() === 'Agent employee');
    return [...title.parentElement.querySelectorAll('p')].map((line: any) => line.textContent.trim());
  };
  assert.deepEqual(await card(true, {}), ['hermes']);
  assert.deepEqual(await card(false, {}), ['hermes', 'Paused']);
  const lines = await card(true, { trust_level: 'standard', certification_status: 'verified', unhealthy: false, last_mcp_call_at: null, last_heartbeat_at: null });
  assert.deepEqual(lines.slice(0, 2), ['hermes - standard trust', 'Healthy - verified'], 'their own agent stays whole');
});

test('a provider is called by its name, not its code', async () => {
  const route = { provider: 'openai', model: 'gpt-test' };
  const cfg = {
    api_keys: { openai: { configured: true }, anthropic: { configured: false }, openrouter: { configured: false }, ollama: { configured: false } },
    ai_models: { classify: route }, ollama_url: null, env_fallback: { anthropic: false, openai: false, openrouter: false, ollama: false },
    has_provider: true, reason_provider: { ready: true, provider: 'openrouter', model: 'auto' },
    embed: { provider: 'openai', model: 'text-embedding', ollama_url: null, dimensions: 1536 },
    transcription: { provider: 'openai' },
  };
  const page = await show('app/(app)/settings/ai/page.tsx', { api: (_method, at) => at === '/api/org/ai-config' ? { body: cfg } : undefined });
  await page.click('Model routing');
  await page.until('the routes', () => page.text().includes('gpt-test'));
  assert.match(page.text(), /OpenAI · gpt-test/);
  assert.match(page.text(), /Default · OpenRouter · auto/);
  assert.doesNotMatch(page.text(), /openai · |openrouter · /);
});

test('Connect an agent defaults to Claude, omits retired runtimes, and groups OpenClaw and Hermes under advanced runtimes', async () => {
  const page = await show('app/(app)/settings/agent-employees/create/page.tsx', {
    api: (_method, at) => at === '/api/agent-employees/templates' ? { body: [] } : undefined,
  });
  await page.until('the runtimes', () => page.text().includes('Claude (Personal Claude Code CLI)'));
  assert.ok(page.button(/Claude \(Personal Claude Code CLI\)/), 'Claude runtime is a primary button');
  assert.ok(page.button(/ChatGPT \/ Codex/), 'Codex runtime is a primary button');
  assert.ok(page.button(/Custom Agent/), 'Custom Agent runtime is a primary button');
  assert.equal(page.text().includes('I want Deft to manage the runtime'), false);
  assert.equal(page.text().includes('Claude Desktop'), false);
  assert.equal(Boolean(page.button(/OpenClaw \(existing external runtime\)/)), false, 'OpenClaw starts tucked inside the advanced group');
  assert.equal(Boolean(page.button(/Hermes \(existing external runtime\)/)), false, 'Hermes starts tucked inside the advanced group');
  await page.click(/Existing external runtimes/);
  assert.ok(await page.until('OpenClaw runtime', () => page.button(/OpenClaw \(existing external runtime\)/)), 'OpenClaw appears once expanded');
  assert.ok(page.button(/Hermes \(existing external runtime\)/), 'Hermes appears once expanded');
});

for (const [count, words] of [[0, '0 spaces'], [1, '1 space'], [2, '2 spaces']] as const) {
  test(`People says “${words}”`, async () => {
    const person = {
      id: 'p1', name: 'Ari', email: 'ari@example.test', role: 'member', kind: 'human', is_active: true, lifecycle_status: 'active',
      stats: { active_mcp_tokens: 0, active_oauth_grants: 0, assigned_tasks_open: 0, spaces: count }, expertise_tags: [],
    };
    const page = await show('app/(app)/settings/members/page.tsx', {
      api: (_method, at) => at === '/api/members/directory' ? { body: { members: [person], invites: [], summary: {} } }
        : at === '/api/members/seats' ? { body: { hosted: false } }
          : at.startsWith('/api/members/p1') ? { body: { member: person, spaces: [], open_tasks: [], mcp_tokens: [], oauth_grants: [], pending_invites: [] } } : undefined,
    });
    await page.until('the row', () => page.all('button').some((element) => element.textContent.includes('Ari')));
    const row = page.all('button').find((element) => element.textContent.includes('Ari'));
    const pills = [...row.querySelectorAll('span')].map((span: any) => span.textContent.replace(/\s+/g, ' ').trim());
    assert.ok(pills.includes(words), pills.join(' | '));
  });
}

// ── A request that fails never reads as "none" and never loads for ever ─────

/** [what the page lists, its file, the request that fails, what it must say, what it must not say] */
const LISTS: Array<[string, string, string, RegExp, RegExp]> = [
  ['task rules', 'app/(app)/settings/workflows/page.tsx', '/api/workflows', /Could not load task rules/, /No task rules yet|Loading/],
  ['teams', 'app/(app)/settings/teams/page.tsx', '/api/teams', /Could not load teams/, /No teams match|Loading teams/],
  ['mention groups', 'app/(app)/settings/groups/page.tsx', '/api/groups', /Could not load mention groups/, /No mention groups|Loading/],
  ['tool servers', 'app/(app)/settings/integrations/page.tsx', '/api/mcp-connections', /Could not load tool servers/, /No MCP connections yet|Loading/],
  ['agents in Governance', 'app/(app)/settings/agent/page.tsx', '/api/agent-employees', /Could not load agent employees/, /No agent employees yet/],
  ['the action log', 'app/(app)/settings/agent/page.tsx', '/api/agent/actions', /Could not load the action log/, /No agent actions yet/],
  ['service keys', 'app/(app)/settings/api-access/page.tsx', '/api/api-keys', /Could not load service keys/, /No service keys yet|Loading/],
  ['calendar connections', 'app/(app)/settings/calendar/page.tsx', '/api/ics/subscriptions', /Could not load calendar connections/, /No calendars connected|Loading/],
  ['deleted projects', 'app/(app)/settings/projects/page.tsx', '/api/projects/recently-deleted', /Could not load deleted projects/, /Nothing is in recovery|Loading/],
  ['tags', 'app/(app)/settings/tags/page.tsx', '/api/tags', /Could not load tags/, /No tags yet/],
];

for (const [what, file, failing, says, never] of LISTS) {
  for (const [how, status] of [['is rejected', 0], ['answers 500', 500]] as const) {
    test(`${what}: a request that ${how} says it could not load`, async () => {
      const page = await show(file, {
        api: (_method, at) => at === failing ? { status, body: { error: 'Broken' } } : at === '/api/ics/my-feed-url' ? { body: { url: 'http://x.test/a.ics' } } : undefined,
      });
      await page.until(`the failure of ${what}`, () => says.test(page.text()));
      assert.doesNotMatch(page.text(), never);
      assert.ok(page.button('Try again'), 'and it can be asked again');
    });
  }
}

test('tags: the counts are dashes until they are known', async () => {
  const page = await show('app/(app)/settings/tags/page.tsx', { api: (_method, at) => at === '/api/tags' ? { status: 500, body: {} } : undefined });
  await page.until('the failure', () => /Could not load tags/.test(page.text()));
  assert.match(page.text(), /—\s*Tags\s*—\s*Tagged items\s*—\s*In use/);
});

test('tags: a second tag never shows the first one’s items', async () => {
  const tags = [{ id: 't1', name: 'launch', color: '#6366f1', count: 1 }, { id: 't2', name: 'blocked', color: '#ef4444', count: 1 }];
  const page = await show('app/(app)/settings/tags/page.tsx', {
    api: (_method, at) => at === '/api/tags' ? { body: tags }
      : at === '/api/tags/t1/entities' ? { body: [{ id: 'x1', entity_type: 'task', entity_id: 'k1', title: 'Ship the launch page' }] }
        : at === '/api/tags/t2/entities' ? { status: 500, body: {} } : undefined,
  });
  await page.click(/launch/);
  await page.until('the first items', () => page.text().includes('Ship the launch page'));
  await page.click(/^#blocked/);
  await page.until('the failure', () => /Could not load the items tagged/.test(page.text()));
  assert.doesNotMatch(page.text(), /Ship the launch page|No items tagged/);
});

test('a person who cannot be loaded is not "no one chosen"', async () => {
  const member = { id: 'u1', name: 'Ada', email: 'ada@example.test', title: null, role: 'member', kind: 'human', is_active: true,
    lifecycle_status: 'active', profile_summary: null, expertise_tags: [], avatar_url: null, timezone: null, status_text: null, status_emoji: null,
    stats: { assigned_tasks_open: 1, spaces: 1, wiki_pages: 0, active_mcp_tokens: 0, active_oauth_grants: 0 } };
  const page = await show('app/(app)/settings/members/page.tsx', {
    api: (_method, at) => at === '/api/members/directory' ? { body: { members: [member], invites: [], summary: { active: 1, pending: 0, inactive: 0, agents: 0 } } }
      : at === '/api/members/u1/detail' ? { status: 500, body: {} } : undefined,
  });
  await page.click(/Ada/);
  await page.until('the failure', () => /Could not load this person/.test(page.text()));
  assert.doesNotMatch(page.text(), /Select a person/);
  assert.match(page.text(), /1 open task(?!s)/);
});

test('a team that cannot be loaded is not "no team chosen"', async () => {
  const page = await show('app/(app)/settings/teams/page.tsx', {
    api: (_method, at) => at === '/api/teams' ? { body: [{ id: 'tm1', name: 'Press', handle: 'press', type: 'function', visibility: 'org', is_archived: false, member_count: 0, resource_count: 0 }] }
      : at === '/api/teams/tm1' ? { status: 500, body: {} } : undefined,
  });
  await page.until('the failure', () => /Could not load this team/.test(page.text()));
  assert.doesNotMatch(page.text(), /Select a team/);
});

for (const [what, file, list, row, first, confirm, says] of [
  ['a tag', 'app/(app)/settings/tags/page.tsx', '/api/tags', { id: 'x1', name: 'launch', color: null, count: 3 }, 'Delete tag launch', 'Delete tag',
    '#launch will be deleted for everyone and taken off the 3 items that have it. This cannot be undone.'],
  ['an outside calendar', 'app/(app)/settings/calendar/page.tsx', '/api/ics/subscriptions', { id: 'x1', ics_url: 'https://cal.example.test/a.ics', label: 'Harbour tides', is_active: true, sync_interval_min: 60, last_synced_at: null, last_error: null, last_event_count: 0 },
    /^Remove subscription$/, 'Remove calendar', '"Harbour tides" and its events will no longer show in Deft.'],
] as const) {
  test(`${what} goes only after a question that names it`, async () => {
    const page = await show(file, { api: (method, at) => method === 'DELETE' ? { body: {} } : at === list ? { body: [row] } : undefined });
    const press = async () => {
      const target: any = await page.until('the button', () => page.all('button').find((one) => (typeof first === 'string' ? page.nameOf(one) === first : first.test(one.getAttribute('title') ?? ''))));
      target.click();
      return page.until('the question', () => page.document.querySelector('[role="dialog"], [role="alertdialog"]')) as Promise<any>;
    };
    const deletes = () => page.calls.filter((call) => call.method === 'DELETE').map((call) => call.path);
    const asked = await press();
    assert.ok(asked.textContent.includes(says), asked.textContent);
    await page.click('Cancel', asked);
    await page.until('the box closes', () => !page.document.querySelector('[role="dialog"], [role="alertdialog"]'));
    assert.deepEqual(deletes(), []);
    await page.click(confirm, await press());
    await page.until('it is deleted', () => deletes().length === 1);
    assert.deepEqual(deletes(), [`${list}/x1`]);
  });
  test(`${what} that is being deleted is not deleted twice`, async () => {
    let answer = () => {};
    const wait = new Promise<void>((resolve) => { answer = resolve; });
    const page = await show(file, { api: (method, at) => method === 'DELETE' ? { wait, status: 500, body: { error: 'x', code: 'X' } } : at === list ? { body: [row] } : undefined });
    const target: any = await page.until('the button', () => page.all('button').find((one) => (typeof first === 'string' ? page.nameOf(one) === first : first.test(one.getAttribute('title') ?? ''))));
    const question = () => page.document.querySelector('[role="dialog"], [role="alertdialog"]') as any;
    const settle = () => new Promise((resolve) => setTimeout(resolve, 100));
    target.click();
    await page.click(confirm, await page.until('the question', question));
    await page.until('the box closes', () => !question());
    target.click();
    await settle();
    assert.equal(Boolean(question()), false);
    answer();
    await settle();
    // One that failed can be asked for again.
    target.click();
    await page.click(confirm, await page.until('the question', question));
    await page.until('the second delete', () => page.calls.filter((call) => call.method === 'DELETE').length === 2);
  });
}

/** A refused delete leaves the thing on the page and says so. */
const REFUSALS: Array<[string, string, string, object, string[]]> = [
  ['a tool server', 'app/(app)/settings/integrations/page.tsx', '/api/mcp-connections', { id: 'c1', name: 'Zapier MCP', transport: 'sse', is_active: true, last_connected_at: null, connection_error: null, tools_cache: [], default_trust_tier: 'quick' }, ['Delete Zapier MCP', 'Confirm']],
  ['a mention group', 'app/(app)/settings/groups/page.tsx', '/api/groups', { id: 'g1', name: 'Zapier MCP', handle: 'press', description: null, member_count: 0 }, ['Delete Zapier MCP', 'Delete group']],
  ['a task rule', 'app/(app)/settings/workflows/page.tsx', '/api/workflows', { id: 'r1', name: 'Zapier MCP', trigger_config: { to_status: 'done' }, action_type: 'notify', action_config: { kind: 'notify' }, is_active: true }, ['Delete Zapier MCP', 'Delete task rule']],
  ['a tag', 'app/(app)/settings/tags/page.tsx', '/api/tags', { id: 't1', name: 'Zapier MCP', color: null, count: 2 }, ['Delete tag Zapier MCP', 'Delete tag']],
];

for (const [what, file, list, row, clicks] of REFUSALS) {
  test(`deleting ${what} that is refused keeps it and says so`, async () => {
    const page = await show(file, { api: (method, at) => method === 'DELETE' ? { status: 403, body: { error: 'Only an owner can do that' } } : at === list ? { body: [row] } : undefined });
    for (const name of clicks) await page.click(name);
    await page.until('the refusal', () => /Only an owner can do that/.test(page.text()));
    assert.ok(page.button(clicks[0]!), 'it is still listed');
  });
}

// ── Second round ───────────────────────────────────────────────

const held = () => {
  let release!: () => void;
  const wait = new Promise<void>((resolve) => { release = resolve; });
  return { wait, release };
};
const settle = () => new Promise((resolve) => setTimeout(resolve, 60));
/** Types into a React field. */
function fill(page: { window: any }, field: any, value: string) {
  Object.getOwnPropertyDescriptor(page.window.HTMLInputElement.prototype, 'value')!.set!.call(field, value);
  field.dispatchEvent(new page.window.Event('input', { bubbles: true }));
}
const key = (page: { window: any }, on: any, name: string) => {
  const event = new page.window.KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true });
  on.dispatchEvent(event);
  return event;
};

const INTEGRATIONS = 'app/(app)/settings/integrations/page.tsx';
const server = (extra: object = {}) => ({
  id: 'c1', name: 'Zapier MCP', transport: 'sse', server_url: 'http://x.test/sse', is_active: true, last_connected_at: null,
  connection_error: null, tools_cache: [{ name: 'search_issues' }], default_trust_tier: 'quick', ...extra,
});

test('the tool server box has a Close button in its header', async () => {
  const page = await show(INTEGRATIONS, { api: () => undefined });
  await page.click('Add tool server');
  const dialog: any = await page.until('the box', () => page.document.querySelector('[role="dialog"]'));
  await page.click('Close', dialog);
  await page.until('the box closes', () => !page.document.querySelector('[role="dialog"]'));
});

for (const [what, button, at_, words] of [
  ['test', 'Test', '/api/mcp-connections/c1/test', 'Could not test the connection.'],
  ['refresh', 'Refresh tools', '/api/mcp-connections/c1/refresh-tools', 'Could not refresh the tools.'],
] as const) {
  test(`a ${what} that fails leaves the saved reason on the card`, async () => {
    let reason: string | null = null;
    const page = await show(INTEGRATIONS, {
      api: (_method, at) => {
        if (at === at_) {
          reason = 'Connection refused by host';
          return { status: 502, body: { success: false, error: reason } };
        }
        return at === '/api/mcp-connections' ? { body: [server({ connection_error: reason })] } : undefined;
      },
    });
    await page.click(button);
    await page.until('the reason on the card', () => page.all('div').some((element) => element.textContent === 'Connection refused by host'));
    assert.ok(page.text().includes(`${words} Connection refused by host`), 'and the message says what failed');
  });
}

test('a server’s tools have no switches until its own settings have come', async () => {
  const gate = held();
  const page = await show(INTEGRATIONS, {
    api: (_method, at) => at === '/api/mcp-connections' ? { body: [server()] }
      : at === '/api/mcp-connections/c1' ? { wait: gate.wait, body: server({ tool_overrides: [{ id: 'o1', tool_name: 'search_issues', is_disabled: true, trust_tier_override: null }] }) } : undefined,
  });
  await page.click(/^Zapier MCP/);
  await page.until('the wait', () => page.text().includes('Loading...'));
  assert.equal(page.all('[role="switch"]').length, 0, 'nothing bound to defaults');
  gate.release();
  const toggle: any = await page.until('the switch', () => page.document.querySelector('[role="switch"]'));
  assert.equal(toggle.getAttribute('aria-checked'), 'false', 'as it was saved');
});

test('a server whose detail fails says so instead of showing switches', async () => {
  const page = await show(INTEGRATIONS, {
    api: (_method, at) => at === '/api/mcp-connections' ? { body: [server()] } : at === '/api/mcp-connections/c1' ? { status: 500, body: {} } : undefined,
  });
  await page.click(/^Zapier MCP/);
  await page.until('the failure', () => page.text().includes('Could not load this server’s tools.'));
  assert.equal(page.all('[role="switch"]').length, 0);
});

const TEAMS = 'app/(app)/settings/teams/page.tsx';
const team = (id: string, name: string) => ({
  id, name, handle: id, type: 'function', visibility: 'org', is_archived: false, member_count: 0, resource_count: 0,
  description: null, color: null, lead_user_id: null, avatar_url: null, default_space_id: null, current_user_role: null,
});
const teamDetail = (id: string, name: string) => ({ team: team(id, name), lead: null, members: [], resources: [], summary: { member_count: 0, agent_count: 0 } });
const TWO_TEAMS = [team('ta', 'Alpha'), team('tb', 'Beta')];

for (const [how, late] of [['answers', { body: teamDetail('ta', 'Alpha') }], ['fails', { status: 500, body: {} }]] as const) {
  test(`teams: when the first team ${how} last, the chosen one stays on screen`, async () => {
    const gate = held();
    const page = await show(TEAMS, {
      api: (_method, at) => at === '/api/teams' ? { body: TWO_TEAMS }
        : at === '/api/teams/ta' ? { ...late, wait: gate.wait }
          : at === '/api/teams/tb' ? { body: teamDetail('tb', 'Beta') }
            : at.endsWith('/dashboard') ? { status: 500, body: {} } : undefined,
    });
    await page.click(/Beta/);
    const heading = () => page.all('h3[title]').map((element) => element.textContent);
    await page.until('Beta', () => heading().includes('Beta'));
    gate.release();
    await settle();
    assert.deepEqual(heading(), ['Beta']);
    assert.doesNotMatch(page.text(), /Could not load this team\./);
  });
}

test('teams: a list that did not come is not “everyone” or “none”', async () => {
  const page = await show(TEAMS, {
    api: (_method, at) => at === '/api/teams' ? { body: TWO_TEAMS }
      : at === '/api/teams/ta' ? { body: teamDetail('ta', 'Alpha') }
        : at === '/api/members' ? { status: 500, body: {} }
          : at === '/api/projects' ? { status: 403, body: {} }
            : at.endsWith('/dashboard') ? { status: 500, body: {} } : undefined,
  });
  await page.until('the failures', () => page.text().includes('Could not load people.') && page.text().includes('You don’t have access to projects.'));
  assert.ok(page.text().includes('Could not load this team’s figures.'));
  assert.doesNotMatch(page.text(), /Everyone is on this team|No available projects/);
});

test('teams: the Knowledge picker holds every page, however many there are', async () => {
  const pages = Array.from({ length: 5_130 }, (_, n) => ({ id: `w${n}`, title: `Page ${n}` }));
  const asked: string[] = [];
  const page = await show(TEAMS, {
    api: (_method, at, _body, full) => {
      if (at === '/api/wiki') {
        const url = new URL(full, 'http://deft.test');
        asked.push(url.search);
        const from = (Number(url.searchParams.get('page') ?? 1) - 1) * 100;
        return { body: { pages: pages.slice(from, from + 100), total: pages.length } };
      }
      return at === '/api/teams' ? { body: TWO_TEAMS } : at === '/api/teams/ta' ? { body: teamDetail('ta', 'Alpha') } : undefined;
    },
  });
  await page.until('the last hundred', () => asked.length === 52);
  assert.deepEqual([asked[0], asked[1], asked.at(-1)], ['?limit=100', '?limit=100&page=2', '?limit=100&page=52']);
});

const GROUPS = 'app/(app)/settings/groups/page.tsx';
const person = (id: string, name: string) => ({ user_id: id, name, email: `${id}@example.test` });

test('mention groups: members still on their way are not “no members”', async () => {
  const gate = held();
  const page = await show(GROUPS, {
    api: (_method, at) => at === '/api/groups' ? { body: [GROUP] } : at === '/api/groups/g1' ? { wait: gate.wait, status: 500, body: {} } : undefined,
  });
  await page.click(/Press crew@press/);
  await page.until('the wait', () => page.text().includes('Loading members…'));
  assert.doesNotMatch(page.text(), /No members yet/);
  gate.release();
  await page.until('the failure', () => page.text().includes('Could not load the members.'));
  assert.doesNotMatch(page.text(), /No members yet|Loading members/);
});

test('mention groups: the members stay after one is removed and the list is read again', async () => {
  let members = [person('u1', 'Ada'), person('u2', 'Bo')];
  const page = await show(GROUPS, {
    api: (method, at) => {
      if (method === 'DELETE') {
        members = members.slice(1);
        return { body: {} };
      }
      return at === '/api/groups' ? { body: [{ ...GROUP, member_count: members.length }] } : at === '/api/groups/g1' ? { body: { ...GROUP, members } } : undefined;
    },
  });
  await page.click(/Press crew@press/);
  await page.click('Remove Ada');
  await page.until('the new count', () => page.text().includes('1 members') || page.text().includes('1 member'));
  await settle();
  assert.ok(page.button('Remove Bo'), 'Bo is still listed');
  assert.doesNotMatch(page.text(), /No members yet/);
});

test('task rules: a rule is not saved while the people it needs have not come', async () => {
  const page = await show('app/(app)/settings/workflows/page.tsx', {
    api: (_method, at) => at === '/api/members' ? { status: 500, body: {} } : undefined,
  });
  await page.click('New task rule');
  await page.until('the failure', () => page.text().includes('Could not load people.'));
  fill(page, page.document.querySelector('input[placeholder^="e.g."]'), 'Ship it');
  const boxes = page.all('input[type="checkbox"]');
  boxes[0].click(); // Add a comment: needs no list
  fill(page, page.document.querySelector('input[placeholder="Comment text..."]'), 'Shipped');
  await page.until('it can be saved', () => !page.button('Create task rule')!.disabled);
  boxes[1].click(); // Assign to user: needs the people
  await page.until('it cannot', () => page.button('Create task rule')!.disabled);
});

for (const [status, says] of [[500, 'Could not load this agent.'], [403, 'You don’t have access to this agent.']] as const) {
  test(`agent access: a ${status} is said once, with no “Loading” under it`, async () => {
    const page = await show('app/(app)/settings/agent-employees/[id]/access/page.tsx', {
      params: { id: 'e1' },
      api: (_method, at) => at === '/api/agent-employees/e1' ? { status, body: {} } : undefined,
    });
    await page.until('the failure', () => page.text().includes(says));
    assert.doesNotMatch(page.text(), /Loading|HTTP/);
  });
}

/** The Access page of an agent that works in `project_ids`; the workspace has two projects. */
async function agentProjects(project_ids: string[] | null | undefined, { can = true, tools = [] as string[], role = 'owner' as 'owner' | 'member', put = { body: {} } as Reply, facts = {} as object, open = [] as object[], preview = undefined as object | undefined,
  list = () => ({ body: [{ id: 'p1', name: 'Atlas', prefix: 'ATL' }, { id: 'p2', name: 'Borealis', prefix: 'BOR' }] }) as Reply } = {}) {
  const page = await show('app/(app)/settings/agent-employees/[id]/access/page.tsx', {
    params: { id: 'e1' }, role,
    api: (method, at) => at === '/api/projects' ? list()
      : at === '/api/spaces/browse' ? { body: { spaces: open } }
        : at === '/api/agent-employees/e1/access-preset' && preview ? { body: { dry_run: true, preview } }
        : at === '/api/agent-employees/e1' ? (method === 'PUT' ? put
          : { body: { id: 'e1', name: 'Scout', is_active: true, disabled_tools: tools, space_ids: null, project_ids, management: { owner_only: false, can_manage: can }, ...facts } }) : undefined,
  });
  await page.until('the page', () => page.text().includes('What this agent can do'));
  const part = () => page.document.querySelector('section[aria-label="Projects"]');
  const saved = () => JSON.parse(JSON.stringify(page.calls.filter((call) => call.method === 'PUT').map((call) => call.body)));
  const box = (name: string): any => page.until(`the box of ${name}`, () => [...part().querySelectorAll('label')].find((label: any) => label.textContent.includes(name))?.querySelector('input'));
  return { ...page, part, saved, box };
}

test('agent access: an agent is kept to the projects ticked, and let into every project again', async () => {
  const page = await agentProjects(null);
  assert.equal((await page.box('Every project')).checked, true);
  assert.match(page.part().textContent, /new ones too\. Agents start like this\./);
  assert.match(page.part().textContent, /If all of them are archived or deleted, it can.t add tasks until you choose others\./);
  assert.equal(page.part().querySelectorAll('input[type="checkbox"]').length, 0, 'no list while it is every project');
  (await page.box('Only some projects')).click();
  await page.box('Borealis');
  // An empty list would mean every project to the server.
  assert.equal(page.button('Save projects')!.disabled, true);
  assert.match(page.text(), /Tick at least one project/);
  (await page.box('Borealis')).click();
  await page.until('it can be saved', () => !page.button('Save projects')!.disabled);
  await page.click('Save projects');
  await page.until('it says so', () => page.part().textContent.includes('Saved.'));
  (await page.box('Every project')).click();
  await page.click('Save projects');
  await page.until('the second save', () => page.saved().length === 2);
  assert.deepEqual(page.saved(), [{ project_ids: ['p2'] }, { project_ids: [] }]);
});

test('agent access: a project that is gone is said, and is off the list with the next save', async () => {
  const page = await agentProjects(['p1', 'gone']);
  assert.equal((await page.box('Atlas')).checked, true);
  assert.match(page.text(), /1 project on its list was archived or deleted/);
  await page.click('Save projects');
  await page.until('it is saved', () => page.saved().length === 1);
  assert.deepEqual(page.saved(), [{ project_ids: ['p1'] }]);
  await page.until('nothing is said any more', () => !/was archived or deleted/.test(page.text()));
});

test('agent access: its projects can be saved only once something is different', async () => {
  const page = await agentProjects(['p1']);
  await page.box('Atlas');
  assert.equal(page.button('Save projects')!.disabled, true);
  (await page.box('Borealis')).click();
  await page.until('it can be saved', () => !page.button('Save projects')!.disabled);
  (await page.box('Borealis')).click();
  await page.until('as it was', () => page.button('Save projects')!.disabled);
  assert.deepEqual(page.saved(), []);
});

test('agent access: a refused save of its projects says why and keeps the ticks', async () => {
  const page = await agentProjects(['p1'], { put: { status: 409, body: { error: 'Its owner has left. Take over this agent to give it more.', code: 'OWNER_LEFT' } } });
  (await page.box('Borealis')).click();
  await page.click('Save projects');
  const said: any = await page.until('the reason', () => page.part().querySelector('[role="alert"]'));
  assert.match(said.textContent, /Its owner has left/);
  assert.equal((await page.box('Borealis')).checked, true);
  assert.equal(page.button('Save projects')!.disabled, false, 'it can be tried again');
});

test('agent access: a project archived while the page was open is said in plain words, and the list is read again', async () => {
  let lists = 0;
  const page = await agentProjects(['p1'], {
    put: { status: 400, body: { error: 'Every project_id must reference an active project in this organization', code: 'VALIDATION_ERROR' } },
    list: () => ({ body: [{ id: 'p1', name: 'Atlas', prefix: 'ATL' }, ...(++lists === 1 ? [{ id: 'p2', name: 'Borealis', prefix: 'BOR' }] : [])] }),
  });
  (await page.box('Borealis')).click();
  await page.click('Save projects');
  await page.until('the new list', () => lists === 2 && !page.part().textContent.includes('Borealis'));
  assert.match(page.part().textContent, /Not saved: one of the ticked projects was archived or deleted after you opened this page\. The list is up to date again\./);
  assert.doesNotMatch(page.part().textContent, /project_id|on its list/);
  assert.equal((await page.box('Atlas')).checked, true);
});

test('agent access: when the only project there is was archived meanwhile, it is not said that there are none yet', async () => {
  let lists = 0;
  const page = await agentProjects(null, {
    put: { status: 400, body: { error: 'x', code: 'VALIDATION_ERROR' } },
    list: () => ({ body: ++lists === 1 ? [{ id: 'p1', name: 'Atlas', prefix: 'ATL' }] : [] }),
  });
  (await page.box('Only some projects')).click();
  (await page.box('Atlas')).click();
  await page.click('Save projects');
  await page.until('the new list', () => lists === 2 && page.part().textContent.includes('There are no active projects.'));
  assert.match(page.part().textContent, /Not saved: one of the ticked projects was archived/);
});

test('agent access: the list is called up to date only when it was read again', async () => {
  let lists = 0;
  const page = await agentProjects(['p1'], {
    put: { status: 400, body: { error: 'Every project_id must reference an active project in this organization', code: 'VALIDATION_ERROR' } },
    list: () => (++lists === 2 ? { status: 500, body: {} } : { body: [{ id: 'p1', name: 'Atlas', prefix: 'ATL' }, ...(lists === 1 ? [{ id: 'p2', name: 'Borealis', prefix: 'BOR' }] : [])] }),
  });
  (await page.box('Borealis')).click();
  await page.click('Save projects');
  await page.until('it says so', () => page.part().textContent.includes('The projects could not be loaded.'));
  await page.until('why it was not saved', () => page.part().textContent.includes('Not saved: one of the ticked projects was archived or deleted after you opened this page.'));
  assert.doesNotMatch(page.part().textContent, /up to date/);
  assert.equal(page.button('Save projects')!.disabled, true, 'nothing to save without a list');
  await page.click('Try again');
  assert.equal((await page.box('Atlas')).checked, true);
  assert.doesNotMatch(page.part().textContent, /Borealis|on its list/);
  assert.equal(page.saved().length, 1);
});

test('agent access: when the agent is read again, projects somebody else chose are shown, unless there are ticks not saved', async () => {
  for (const touched of [false, true]) {
    let reads = 0;
    const page = await agentProjects(['p1'], { facts: { owner_left: true, get project_ids() { return ++reads === 1 ? ['p1'] : ['p1', 'p2']; } } });
    if (touched) (await page.box('Atlas')).click(); else await page.box('Atlas');
    await page.click('Pause Scout now');
    await page.until('the agent as it is now', () => reads > 1);
    const ticks = async () => [(await page.box('Atlas')).checked, (await page.box('Borealis')).checked].join();
    if (!touched) await page.until('the projects of now', () => [...page.part().querySelectorAll('input[type="checkbox"]')].every((one: any) => one.checked));
    assert.equal(await ticks(), touched ? 'false,false' : 'true,true');
    assert.equal(page.button('Save projects')!.disabled, true);
  }
});

test('agent access: what a change would do is not shown any more once the agent was paused', async () => {
  const now = { preset: 'private', allowed_user_ids: [], allowed_team_ids: [], legacy_broad_project_access: false, project_ids: [], space_ids: [] };
  const page = await agentProjects(['p1'], { facts: { owner_left: true }, preview: { current: now, proposed: { ...now, preset: 'workspace' }, warnings: [], changes_broad_project_access: false, requests_stopped: 3 } });
  const shown = () => page.document.querySelector('[data-access-preset-preview]');
  await page.click('Preview changes');
  await page.until('what the change would do', shown);
  await page.click('Pause Scout now');
  await page.until('it is gone', () => !shown());
});

test('agent access: a long list can be searched, says how many are ticked, and starts with those', async () => {
  const many = Array.from({ length: 12 }, (_, n) => ({ id: `n${n}`, name: `Client ${String.fromCharCode(65 + n)}`, prefix: `C${n}` }));
  const page = await agentProjects(['n11'], { list: () => ({ body: many }) });
  await page.box('Client L');
  const shown = () => page.all('section[aria-label="Projects"] li').map((row: any) => row.textContent);
  assert.equal(shown()[0], 'Client LC11');
  assert.equal(shown().length, 12);
  assert.match(page.part().textContent, /1 of 12 ticked/);
  const field = page.part().querySelector('input[type="search"]');
  const type = (value: string) => {
    Object.getOwnPropertyDescriptor(page.window.HTMLInputElement.prototype, 'value')!.set!.call(field, value);
    field.dispatchEvent(new page.window.Event('input', { bubbles: true }));
  };
  type('client b');
  await page.until('only the one found', () => shown().length === 1);
  (await page.box('Client B')).click();
  await page.until('both count', () => page.part().textContent.includes('2 of 12 ticked'));
  type('nobody');
  await page.until('that there is none', () => page.part().textContent.includes('No matching projects.'));
  await page.click('Save projects');
  await page.until('the save', () => page.saved().length === 1);
  // What is ticked and not on the screen is saved too.
  assert.deepEqual(page.saved()[0].project_ids.sort(), ['n1', 'n11']);
});

test('agent access: a list that is short after a refused save is shown whole, whatever was searched before', async () => {
  let lists = 0;
  const many = Array.from({ length: 11 }, (_, n) => ({ id: `n${n}`, name: `Client ${String.fromCharCode(65 + n)}`, prefix: `C${n}` }));
  const page = await agentProjects(['n0'], {
    put: { status: 400, body: { error: 'Every project_id must reference an active project in this organization', code: 'VALIDATION_ERROR' } },
    list: () => ({ body: ++lists === 1 ? many : many.slice(0, 10) }),
  });
  (await page.box('Client K')).click();
  fill(page, page.part().querySelector('input[type="search"]'), 'Client K');
  await page.until('only the one found', () => page.part().querySelectorAll('li').length === 1);
  await page.click('Save projects');
  await page.until('all that are left', () => lists === 2 && page.part().querySelectorAll('li').length === 10);
  assert.equal(page.part().querySelector('input[type="search"]'), null);
});

test('agent access: ticks left behind “Every project” do not hide that somebody else gave it a list', async () => {
  let reads = 0;
  const page = await agentProjects(null, { facts: { owner_left: true, get project_ids() { return ++reads === 1 ? null : ['p1']; } } });
  (await page.box('Only some projects')).click();
  (await page.box('Borealis')).click();
  (await page.box('Every project')).click();
  await page.click('Pause Scout now');
  await page.until('the list of now', () => page.part().querySelectorAll('input[type="checkbox"]').length === 2);
  assert.deepEqual([(await page.box('Atlas')).checked, (await page.box('Borealis')).checked], [true, false]);
  assert.equal(page.button('Save projects')!.disabled, true);
});

test('agent access: a new project somebody else gave it is not called archived, and no save takes it off', async () => {
  let reads = 0, lists = 0;
  const all = [{ id: 'p1', name: 'Atlas', prefix: 'ATL' }, { id: 'p3', name: 'Cedar', prefix: 'CED' }];
  const page = await agentProjects(['p1'], { list: () => ({ body: ++lists === 1 ? all.slice(0, 1) : all }),
    facts: { owner_left: true, get project_ids() { return ++reads === 1 ? ['p1'] : ['p1', 'p3']; } } });
  await page.box('Atlas');
  await page.click('Pause Scout now');
  assert.deepEqual([(await page.box('Cedar')).checked, (await page.box('Atlas')).checked], [true, true]);
  assert.doesNotMatch(page.part().textContent, /on its list/);
  assert.equal(page.button('Save projects')!.disabled, true);
});

test('agent access: a project that somebody else took off its list is not said to be on it', async () => {
  let reads = 0;
  const page = await agentProjects(['gone'], { facts: { get owner_left() { return reads === 0; }, get project_ids() { return ++reads === 1 ? ['gone'] : ['p1']; } } });
  (await page.box('Atlas')).click();
  assert.match(page.part().textContent, /1 project on its list was archived or deleted\. Saving takes it off\./);
  await page.click('Pause Scout now');
  await page.until('the agent as it is now', () => !page.button('Pause Scout now'));
  assert.equal((await page.box('Atlas')).checked, true);
  assert.doesNotMatch(page.part().textContent, /on its list/);
  assert.equal(page.button('Save projects')!.disabled, true);
});

test('agent access: going back to “Only some projects” shows the list of now, not the one from before', async () => {
  let reads = 0;
  const page = await agentProjects(['p1'], { facts: { get owner_left() { return reads === 0; }, get project_ids() { return ++reads === 1 ? ['p1'] : ['p2']; } } });
  await page.box('Atlas');
  (await page.box('Every project')).click();
  await page.click('Pause Scout now');
  await page.until('the agent as it is now', () => !page.button('Pause Scout now'));
  (await page.box('Only some projects')).click();
  assert.deepEqual([(await page.box('Atlas')).checked, (await page.box('Borealis')).checked], [false, true]);
  assert.equal(page.button('Save projects')!.disabled, true);
});

test('agent access: a channel that a save took off its list is not said to be on it any more', async () => {
  let reads = 0;
  const page = await agentProjects(null, {
    tools: ['deft:post-messages-only'], open: [{ id: 's1', name: 'general', type: 'public' }],
    facts: { get space_ids() { return ++reads === 1 ? ['s1', 'hidden'] : ['s1']; } },
  });
  await page.until('the note', () => /1 channel on its list isn.t shown here/.test(page.text()));
  await page.click('Save', page.document.querySelector('section[aria-label="What this agent can do"]'));
  await page.until('the save', () => page.saved().length === 1);
  await page.until('nothing is said any more', () => !page.text().includes('shown here'));
  assert.deepEqual(page.saved()[0].space_ids, ['s1']);
});

test('agent access: saving what it can do keeps the ticks in Projects that are not saved yet', async () => {
  const page = await agentProjects(['p1']);
  (await page.box('Borealis')).click();
  const before = page.calls.length;
  await page.click('Save', page.document.querySelector('section[aria-label="What this agent can do"]'));
  await page.until('the save and the agent as it is now', () => page.calls.slice(before).filter((call) => call.path === '/api/agent-employees/e1').length === 2);
  assert.deepEqual([(await page.box('Atlas')).checked, (await page.box('Borealis')).checked], [true, true]);
});

test('agent access: projects that could not be loaded can be asked for again', async () => {
  let lists = 0;
  const page = await agentProjects(['p1'], { list: () => (++lists === 1 ? { status: 500, body: {} } : { body: [{ id: 'p1', name: 'Atlas', prefix: 'ATL' }] }) });
  await page.until('it says so', () => page.part().textContent.includes('The projects could not be loaded.'));
  assert.equal(page.button('Save projects')!.disabled, true);
  await page.click('Try again');
  assert.equal((await page.box('Atlas')).checked, true);
});

test('agent access: when all its projects are gone it says so and asks for one', async () => {
  const page = await agentProjects(['gone', 'gone too']);
  await page.box('Atlas');
  const none = await agentProjects(['gone'], { list: () => ({ body: [] }) });
  await none.until('that there is none to choose', () => none.part().textContent.includes('There are no active projects.'));
  assert.match(page.part().textContent, /2 projects on its list were archived or deleted\. Until you choose others, this agent can.t add tasks anywhere\./);
  assert.doesNotMatch(page.part().textContent, /Saving takes/);
  assert.match(page.part().textContent, /Tick at least one project/);
  assert.equal(page.button('Save projects')!.disabled, true);
});

test('agent access: who may not change its projects reads whether it is limited to some, and nothing where they may not know', async () => {
  assert.match((await agentProjects(['p1', 'p2'], { role: 'member', can: false })).part().textContent, /This agent works only in the projects chosen for it\./);
  assert.match((await agentProjects(null, { role: 'member', can: false })).part().textContent, /works in every project/);
  assert.equal((await agentProjects(undefined, { role: 'member', can: false })).part(), null);
  // Somebody's own agent has fixed settings, also for an owner whose own it is.
  const own = await agentProjects(null, { facts: { runtime_kind: 'claude_code', personal_agent: 'claude', access_profile: { owner_user_id: 'u1' }, viewer_can_use: true } });
  assert.equal(own.part().querySelector('input, button'), null);
  assert.equal((await agentProjects(null, { tools: ['deft:post-messages-only'] })).part(), null, 'one that only posts has no tasks');
});

/** A 403 on a list or a panel is “no access”, never “could not load” and never “none”. */
for (const [what, file, failing, says, never] of [
  ['the calendar feed address', 'app/(app)/settings/calendar/page.tsx', '/api/ics/my-feed-url', 'You don’t have access to your calendar feed address.', /Failed to load feed/],
  ['the People directory', 'app/(app)/settings/members/page.tsx', '/api/members/directory', 'You don’t have access to people.', /Could not load people|No people match/],
  ['the agents list', 'app/(app)/settings/agent-employees/page.tsx', '/api/agent-employees', 'You don’t have access to agent employees.', /Could not load agent employees|No agent employees yet/],
  ['the template library', 'app/(app)/settings/library/page.tsx', '/api/task-templates', 'You don’t have access to templates.', /Failed to load|No templates available/],
] as const) {
  test(`${what}: a 403 says so`, async () => {
    const page = await show(file, { api: (_method, at) => at === failing ? { status: 403, body: { error: 'Forbidden' } } : undefined });
    await page.until('the refusal', () => page.text().includes(says));
    assert.doesNotMatch(page.text(), never);
  });
}

/** A list read again and not answered keeps its rows and says so; refused, the rows go. */
const PROJECTS = [{ id: 'p1', name: 'Atlas', prefix: 'ATL', color: null, deleted_at: '2026-12-01T00:00:00Z' }, { id: 'p2', name: 'Borealis', prefix: 'BOR', color: null, deleted_at: '2026-12-01T00:00:00Z' }];
const AGAIN: Array<[string, string, string, unknown[], (page: Awaited<ReturnType<typeof show>>) => Promise<void>, string]> = [
  ['deleted projects', 'app/(app)/settings/projects/page.tsx', '/api/projects/recently-deleted', PROJECTS, async (page) => page.click(/Restore/), 'Borealis'],
  ['tool servers', INTEGRATIONS, '/api/mcp-connections', [server()], async (page) => page.click('Test'), 'Zapier MCP'],
  ['teams', TEAMS, '/api/teams', TWO_TEAMS, async (page) => { (await page.until('the box', () => page.document.querySelector('input[type="checkbox"]')) as any).click(); }, 'Beta'],
  ['tags', 'app/(app)/settings/tags/page.tsx', '/api/tags', [{ id: 't1', name: 'launch', color: '#6366f1', count: 1 }], async (page) => {
    await page.click(/New Tag/);
    fill(page, page.document.querySelector('[aria-label="Tag name"]'), 'urgent');
    await page.click('Create');
  }, 'launch'],
];
for (const [what, file, list, rows, again, stays] of AGAIN) {
  for (const status of [500, 403]) {
    test(`${what}: read again and ${status === 403 ? 'refused, the rows go' : 'failed, the rows stay under a notice'}`, async () => {
      // Teams reads its list twice as it opens, so the trouble starts only once the rows are up.
      let broken = false;
      const page = await show(file, {
        api: (method, at) => at === list && method === 'GET' ? (broken ? { status, body: {} } : { body: rows })
          : method !== 'GET' ? { body: {} } : at.startsWith('/api/teams/') ? { status: 500, body: {} } : undefined,
      });
      await page.until('the rows', () => page.text().includes(stays));
      await settle();
      broken = true;
      await again(page);
      const says = status === 403 ? `You don’t have access to ${what}.` : `Could not load ${what}.`;
      await page.until('the notice', () => page.text().includes(says));
      assert.equal(page.text().includes(stays), status !== 403);
    });
  }
}

test('the action log lists an action whose title is kept as its size only', async () => {
  const action = (id: string, params: object) => ({ id, action: 'create_document', params, approval_status: 'approved', created_at: '2026-12-01T00:00:00Z', user_id: 'u-me' });
  const page = await show('app/(app)/settings/agent/page.tsx', {
    api: (_method, at) => at === '/api/agent/actions' ? { body: [
      action('a1', { title: { document_id: 'd1', content_omitted: true, content_bytes: 14 } }),
      action('a2', { title: 'Tea notes' }),
      action('a3', { title: { content_omitted: true, content_bytes: 14 }, space_name: 'design' }),
    ] } : undefined,
  });
  await page.until('the log', () => page.text().includes('Tea notes'));
  assert.match(page.text(), /Action Log/);
  assert.match(page.text(), /design/);
  assert.equal(page.all('span').filter((element) => element.textContent === 'approved').length, 3, 'each action has its row');
  assert.doesNotMatch(page.text(), /\[object|content_/);
});

test('the action log says who asked, also where the server does not say which agent it was', async () => {
  const action = (id: string, facts: object) => ({ id, action: 'create_task', params: { title: `Task ${id}` }, approval_status: 'approved', created_at: '2026-12-01T00:00:00Z', user_id: 'u-me', ...facts });
  const page = await show('app/(app)/settings/agent/page.tsx', {
    api: (_method, at) => at === '/api/agent-employees' ? { body: [agent('e1', 'Forge')] } : at === '/api/agent/actions' ? { body: [
      action('a1', { agent_employee_id: 'e1', proposer: 'employee' }),
      action('a2', { agent_employee_id: null, proposer: 'employee' }),
      action('a3', { agent_employee_id: 'e-defty', proposer: 'defty' }),
      action('a4', { agent_employee_id: null, proposer: 'defty' }),
      action('a5', { agent_employee_id: null, proposer: 'user', requested_by_name: 'Nadia' }),
      action('a6', { agent_employee_id: 'e-gone', proposer: 'employee' }),
    ] } : undefined,
  });
  await page.until('the log and the agents', () => page.text().includes('Task a6') && page.text().includes('Forge'));
  await settle();
  const asked = (id: string) => page.all('span').find((element) => element.textContent === `Task ${id}`)?.parentElement?.firstElementChild?.textContent;
  assert.deepEqual(['a1', 'a2', 'a3', 'a4', 'a5', 'a6'].map(asked), ['Forge', 'Connected agent', 'Defty', 'Defty', 'Nadia', 'Connected agent']);
});

test('a receipt opened from an agent’s drawer holds the keyboard, takes Escape first and gives the focus back', async () => {
  const turn = { id: 'n1', trigger_kind: 'mention', space_id: null, input_messages_json: [], tool_calls_json: [], raw_reply_text: 'Done', latency_ms: 12, model_name: null, tokens_in: 1, tokens_out: 1, result: 'success', error: null, created_at: '2026-12-01T00:00:00Z' };
  const page = await show('app/(app)/settings/agent/page.tsx', {
    api: (_method, at) => at === '/api/agent-employees' ? { body: [agent('e1', 'Forge')] }
      : at === '/api/agent-employees/e1/turns' ? { body: { turns: [turn] } }
        : at === '/api/agent-employees/e1/turns/n1/receipt' ? { body: { action_id: 'a1' } }
          : at === '/api/agent/actions/a1/receipt' ? { status: 404, body: {} } : undefined,
  });
  await page.until('the agent', () => page.document.querySelector('[data-testid="employee-row-e1"] button'));
  (page.document.querySelector('[data-testid="employee-row-e1"] button') as any).click();
  const open: any = await page.until('the turn', () => page.all('button[aria-expanded="false"]').find((element) => element.textContent.includes('mention')));
  open.click();
  const view: any = await page.until('the receipt button', () => page.document.querySelector('[data-testid="turn-view-receipt-n1"]'));
  view.focus();
  view.click();
  const receipt = () => page.document.querySelector('[data-testid="receipt-close"]')?.closest('[role="dialog"]');
  const box: any = await page.until('the receipt', receipt);
  const active = () => page.document.activeElement as any;
  await page.until('focus in the receipt', () => box.contains(active()));
  assert.ok(key(page, active(), 'Tab').defaultPrevented, 'Tab stays in the receipt');
  assert.ok(box.contains(active()));
  key(page, active(), 'Escape');
  await page.until('the receipt closes', () => !receipt());
  assert.ok(page.document.querySelector('[data-testid="drawer-close"]'), 'the drawer is still open');
  // The focus is given back just after the box has gone.
  await page.until('the focus is back', () => active() === view);
});

// ── Last round: what is on screen after a write, a refusal or a late answer ─

test('a server’s switches are off limits after a change until a read of it has worked', async () => {
  let written = false;
  let broken = true;
  const page = await show(INTEGRATIONS, {
    api: (method, at) => {
      if (method === 'PUT') { written = true; return { body: {} }; }
      if (at === '/api/mcp-connections') return { body: [server()] };
      if (at === '/api/mcp-connections/c1') return written && broken ? { status: 500, body: {} } : { body: server({ tool_overrides: [] }) };
      return undefined;
    },
  });
  await page.click(/^Zapier MCP/);
  const toggle = () => page.document.querySelector('[role="switch"]') as any;
  (await page.until('the switch', toggle)).click();
  await page.until('the failure', () => page.text().includes('Could not load this server’s tools.'));
  assert.ok(toggle().disabled, 'the old switch cannot be pressed');
  assert.ok((page.document.querySelector('select') as any).disabled, 'nor its level');
  broken = false;
  await page.click('Try again');
  await page.until('the switch is back', () => !toggle().disabled && toggle().getAttribute('aria-disabled') === 'false');
});

test('an answer asked for before a failed test does not take the reason off the card', async () => {
  const gate = held();
  let reason: string | null = null;
  let reads = 0;
  const page = await show(INTEGRATIONS, {
    api: (_method, at) => {
      if (at === '/api/mcp-connections/c1/test') { reason = 'Connection refused by host'; return { status: 502, body: { error: reason } }; }
      if (at === '/api/mcp-connections') return { body: [server({ connection_error: reason })] };
      if (at !== '/api/mcp-connections/c1') return undefined;
      return reads++ === 0 ? { wait: gate.wait, body: server({ tool_overrides: [] }) } : { body: server({ connection_error: reason, tool_overrides: [] }) };
    },
  });
  const card = () => page.all('div').some((element) => element.textContent === 'Connection refused by host');
  await page.click(/^Zapier MCP/);
  await page.click('Test');
  await page.until('the reason', card);
  gate.release();
  await settle();
  assert.ok(card(), 'the older answer was dropped');
});

/** Chooses in a React select. */
function choose(page: { window: any }, field: any, value: string) {
  Object.getOwnPropertyDescriptor(page.window.HTMLSelectElement.prototype, 'value')!.set!.call(field, value);
  field.dispatchEvent(new page.window.Event('change', { bubbles: true }));
}

test('mention groups: after a member is added, a read that fails is never “No members yet”', async () => {
  let added = false;
  const page = await show(GROUPS, {
    api: (method, at) => {
      if (method === 'POST') { added = true; return { body: {} }; }
      if (at === '/api/members') return { body: [{ id: 'u1', name: 'Ada', email: 'ada@example.test' }] };
      if (at === '/api/groups') return { body: [{ ...GROUP, member_count: added ? 1 : 0 }] };
      return at === '/api/groups/g1' ? (added ? { status: 500, body: {} } : { body: { ...GROUP, member_count: 0, members: [] } }) : undefined;
    },
  });
  await page.click(/Press crew@press/);
  await page.until('the empty group', () => page.text().includes('No members yet.'));
  choose(page, await page.until('the picker', () => page.document.querySelector('[aria-label="Add a member"]:not([disabled])')), 'u1');
  await page.click('Add');
  await page.until('the failure', () => page.text().includes('Could not load the members.'));
  assert.doesNotMatch(page.text(), /No members yet|Loading members/);
  assert.ok(page.button('Try again'));
});

test('mention groups: a removed member is not left on screen when the read after it fails', async () => {
  let removed = false;
  const page = await show(GROUPS, {
    api: (method, at) => {
      if (method === 'DELETE') { removed = true; return { body: {} }; }
      if (at === '/api/groups') return { body: [{ ...GROUP, member_count: removed ? 1 : 2 }] };
      return at === '/api/groups/g1' ? (removed ? { status: 500, body: {} } : { body: { ...GROUP, members: [person('u1', 'Ada'), person('u2', 'Bo')] } }) : undefined;
    },
  });
  await page.click(/Press crew@press/);
  await page.click('Remove Ada');
  await page.until('the failure', () => page.text().includes('Could not load the members.'));
  assert.ok(!page.button('Remove Ada') && !page.button('Remove Bo'));
});

test('mention groups: after a refused list and a retry, no group is left on “Loading”', async () => {
  let refused = false;
  const page = await show(GROUPS, {
    api: (method, at) => {
      if (method === 'DELETE') { refused = true; return { body: {} }; }
      if (at === '/api/groups') return refused ? { status: 403, body: {} } : { body: [GROUP] };
      return at === '/api/groups/g1' ? { body: { ...GROUP, members: [person('u1', 'Ada')] } } : undefined;
    },
  });
  await page.click(/Press crew@press/);
  await page.click('Remove Ada');
  await page.until('the refusal', () => page.text().includes('You don’t have access to mention groups.'));
  refused = false;
  await page.click('Try again');
  await page.until('the group', () => page.text().includes('@press'));
  await settle();
  assert.doesNotMatch(page.text(), /Loading members/);
  await page.click(/Press crew@press/);
  await page.until('its members', () => page.button('Remove Ada'));
});

test('task rules: a ticked action without its value keeps Create off and says so', async () => {
  const page = await show('app/(app)/settings/workflows/page.tsx', { api: () => undefined });
  await page.click('New task rule');
  fill(page, await page.until('the form', () => page.document.querySelector('input[placeholder^="e.g."]')), 'Ship it');
  const boxes = page.all('input[type="checkbox"]');
  boxes[0].click(); // Add a comment
  fill(page, page.document.querySelector('input[placeholder="Comment text..."]'), 'Shipped');
  await page.until('it can be saved', () => !page.button('Create task rule')!.disabled);
  boxes[2].click(); // Add label, and there is none to choose
  await page.until('it cannot', () => page.button('Create task rule')!.disabled);
  assert.ok(page.text().includes('To create the rule: choose a label.'));
});

const PEOPLE_PAGE = 'app/(app)/settings/members/page.tsx';
const ADA = { id: 'u1', name: 'Ada', email: 'ada@example.test', title: null, role: 'member', kind: 'human', is_active: true,
  lifecycle_status: 'active', profile_summary: null, expertise_tags: [], avatar_url: null, timezone: null, status_text: null, status_emoji: null,
  stats: { assigned_tasks_open: 1, spaces: 1, wiki_pages: 0, active_mcp_tokens: 0, active_oauth_grants: 0 } };
const INVITE = { id: 'i1', email: 'new.hire@example.test', role: 'member', status: 'pending', user_id: null, inviter_name: 'Ines', accepted_at: null, expires_at: null, created_at: null };
const DIRECTORY = { members: [ADA], invites: [INVITE], summary: { active: 1, pending: 1, inactive: 0, agents: 0 } };

/** The People page whose directory answers well until something is done, then `then`. */
async function people(then: number) {
  const state = { changed: false };
  const page = await show(PEOPLE_PAGE, {
    api: (method, at) => {
      if (method === 'DELETE') { state.changed = true; return { body: {} }; }
      if (at === '/api/members/directory') return state.changed ? { status: then, body: {} } : { body: DIRECTORY };
      return at === '/api/members/u1/detail' ? { status: 500, body: {} } : at === '/api/members/seats' ? { status: 500, body: {} } : undefined;
    },
  });
  await page.until('the invitation', () => page.text().includes(INVITE.email));
  return { page, state };
}

test('People: a refusal takes the pending invitations with their addresses too', async () => {
  const { page } = await people(403);
  await page.click('Revoke');
  await page.until('the refusal', () => page.text().includes('You don’t have access to people.'));
  assert.ok(!page.text().includes(INVITE.email) && !page.button('Reissue') && !page.button('Revoke'));
  assert.doesNotMatch(page.text(), /Ada/);
});

test('People: a reload that fails keeps the people and says so above them', async () => {
  const { page } = await people(500);
  await page.click('Revoke');
  await page.until('the notice', () => page.text().includes('Could not load people.'));
  assert.match(page.text(), /Ada/);
});

test('People: the bulk check follows the same rule on a refusal', async () => {
  const { page, state } = await people(403);
  (page.document.querySelector('[data-testid="open-bulk-invite-btn"]') as any).click();
  const area: any = await page.until('the box', () => page.document.querySelector('[data-testid="bulk-invite-textarea"]'));
  Object.getOwnPropertyDescriptor(page.window.HTMLTextAreaElement.prototype, 'value')!.set!.call(area, 'someone@example.test');
  area.dispatchEvent(new page.window.Event('input', { bubbles: true }));
  state.changed = true;
  const review: any = await page.until('the review button', () => page.document.querySelector('[data-testid="bulk-invite-review-btn"]:not([disabled])'));
  review.click();
  await page.until('the refusal', () => page.text().includes('You don’t have access to people.'));
  assert.ok(!page.text().includes(INVITE.email) && !page.button('Reissue'));
});

test('teams: read once at the start, and a late answer without archived teams does not undo “Show archived”', async () => {
  const gate = held();
  let reads = 0;
  const gone = { ...team('tg', 'Gamma'), is_archived: true };
  const page = await show(TEAMS, {
    api: (_method, at) => at === '/api/teams' ? (reads++ === 0 ? { wait: gate.wait, body: TWO_TEAMS } : { body: [...TWO_TEAMS, gone] })
      : at.startsWith('/api/teams/') ? { status: 500, body: {} } : undefined,
  });
  const box: any = await page.until('the box', () => page.document.querySelector('input[type="checkbox"]'));
  await settle();
  assert.equal(reads, 1);
  box.click();
  await page.until('the archived team', () => page.text().includes('Gamma'));
  gate.release();
  await settle();
  assert.match(page.text(), /Gamma/);
});

// ── Final fixes: what a refusal, a slow write or an old list must not do ─────

const SEATS = { hosted: false, growth_frozen: false, invites_allowed: true, active_members: 1, pending_invites: 2, seat_limit: null, guests: 0, guest_limit: null };
const SECOND = { ...INVITE, id: 'i2', email: 'second.hire@example.test' };
const FRESH = { invite_url: 'https://deft.example.test/invite/fresh', expires_at: null };
const linkShown = (page: any) => !!page.document.querySelector('input[readonly]') || page.text().includes('Fresh invite link');
const buttons = (page: any, name: string) => page.all('button').filter((element: any) => element.textContent.trim() === name);

test('People: a refusal after “Reissue” closes the link panel with the rest', async () => {
  let sent = false;
  const page = await show(PEOPLE_PAGE, {
    api: (method, at) => {
      if (method === 'POST') { sent = true; return { body: FRESH }; }
      if (at === '/api/members/directory') return sent ? { status: 403, body: {} } : { body: DIRECTORY };
      return at.startsWith('/api/members/') ? { status: 500, body: {} } : undefined;
    },
  });
  await page.click('Reissue');
  await page.until('the refusal', () => page.text().includes('You don’t have access to people.'));
  assert.ok(!linkShown(page) && !page.text().includes(INVITE.email));
});

test('People: a reissue that answers after a refused “Revoke” brings no link back', async () => {
  const gate = held();
  let revoked = false;
  let reads = 0;
  const page = await show(PEOPLE_PAGE, {
    api: (method, at) => {
      if (method === 'POST') return { wait: gate.wait, body: FRESH };
      if (method === 'DELETE') { revoked = true; return { body: {} }; }
      if (at === '/api/members/directory') {
        if (revoked) { revoked = false; return { status: 403, body: {} }; }
        // The read after the late reissue fails for another reason, so nothing else would close the panel.
        return reads++ === 0 ? { body: { ...DIRECTORY, invites: [INVITE, SECOND] } } : { status: 500, body: {} };
      }
      return at.startsWith('/api/members/') ? { status: 500, body: {} } : undefined;
    },
  });
  await page.until('both invitations', () => page.text().includes(SECOND.email));
  buttons(page, 'Reissue')[0].click();
  await settle();
  buttons(page, 'Revoke')[1].click();
  await page.until('the refusal', () => page.text().includes('You don’t have access to people.'));
  gate.release();
  await settle();
  assert.ok(!linkShown(page));
});

/** Opens the bulk invite box, writes one address and presses “review”. */
async function reviewOneAddress(page: any) {
  (page.document.querySelector('[data-testid="open-bulk-invite-btn"]') as any).click();
  const area: any = await page.until('the box', () => page.document.querySelector('[data-testid="bulk-invite-textarea"]'));
  Object.getOwnPropertyDescriptor(page.window.HTMLTextAreaElement.prototype, 'value')!.set!.call(area, 'someone@example.test');
  area.dispatchEvent(new page.window.Event('input', { bubbles: true }));
  const review: any = await page.until('the review button', () => page.document.querySelector('[data-testid="bulk-invite-review-btn"]:not([disabled])'));
  review.click();
}

test('People: the bulk check takes a refusal in even when the seat read fails', async () => {
  let refused = false;
  const page = await show(PEOPLE_PAGE, {
    api: (_method, at) => {
      if (at === '/api/members/directory') return refused ? { status: 403, body: {} } : { body: DIRECTORY };
      if (at === '/api/members/seats') return refused ? { status: 0, body: {} } : { body: SEATS };
      return at === '/api/members/u1/detail' ? { status: 500, body: {} } : undefined;
    },
  });
  await page.until('the invitation', () => page.text().includes(INVITE.email));
  refused = true;
  await reviewOneAddress(page);
  await page.until('the refusal', () => page.text().includes('You don’t have access to people.'));
  assert.ok(!page.text().includes(INVITE.email));
});

test('People: the bulk check takes a refusal in while the seat read still hangs', async () => {
  const gate = held();
  let refused = false;
  const page = await show(PEOPLE_PAGE, {
    api: (_method, at) => {
      if (at === '/api/members/directory') return refused ? { status: 403, body: {} } : { body: DIRECTORY };
      if (at === '/api/members/seats') return refused ? { wait: gate.wait, body: SEATS } : { body: SEATS };
      return at === '/api/members/u1/detail' ? { status: 500, body: {} } : undefined;
    },
  });
  await page.until('the invitation', () => page.text().includes(INVITE.email));
  refused = true;
  await reviewOneAddress(page);
  await page.until('the refusal', () => page.text().includes('You don’t have access to people.'));
  assert.ok(!page.text().includes(INVITE.email));
  gate.release();
});

test('People: a bulk check that was overtaken gives no plan to send', async () => {
  const gate = held();
  let next: 'ok' | 'slow' | 'refused' = 'ok';
  const page = await show(PEOPLE_PAGE, {
    api: (method, at) => {
      if (method === 'DELETE') { next = 'refused'; return { body: {} }; }
      if (at === '/api/members/directory') return next === 'refused' ? { status: 403, body: {} } : next === 'slow' ? { wait: gate.wait, body: DIRECTORY } : { body: DIRECTORY };
      if (at === '/api/members/seats') return { body: SEATS };
      return at === '/api/members/u1/detail' ? { status: 500, body: {} } : undefined;
    },
  });
  await page.until('the invitation', () => page.text().includes(INVITE.email));
  next = 'slow';
  await reviewOneAddress(page);
  await settle();
  await page.click('Revoke');
  await page.until('the refusal', () => page.text().includes('You don’t have access to people.'));
  gate.release();
  const send: any = await page.until('the review', () => page.document.querySelector('[data-testid="bulk-invite-send-btn"]'));
  assert.ok(send.disabled);
});

test('a server’s switches wait for a write, also after closing and opening it again', async () => {
  const gate = held();
  let puts = 0;
  const page = await show(INTEGRATIONS, {
    api: (method, at) => {
      if (method === 'PUT') { puts++; return { wait: gate.wait, body: {} }; }
      if (at === '/api/mcp-connections') return { body: [server()] };
      return at === '/api/mcp-connections/c1' ? { body: server({ tool_overrides: [] }) } : undefined;
    },
  });
  await page.click(/^Zapier MCP/);
  const toggle = () => page.document.querySelector('[role="switch"]') as any;
  (await page.until('the switch', toggle)).click();
  await settle();
  await page.click(/^Zapier MCP/);
  await page.click(/^Zapier MCP/);
  await settle();
  assert.equal(toggle().getAttribute('aria-disabled'), 'true', 'the switch still waits');
  assert.equal(page.document.querySelector('select')!.getAttribute('aria-disabled'), 'true', 'and its level');
  toggle().click();
  await settle();
  assert.equal(puts, 1);
  gate.release();
  await page.until('the switch is back', () => toggle().getAttribute('aria-disabled') === 'false');
});

test('mention groups: an older list does not overwrite a newer one', async () => {
  const gate = held();
  let count = 0;
  let listReads = 0;
  const page = await show(GROUPS, {
    api: (method, at) => {
      if (method === 'POST') { count = 1; return { body: {} }; }
      if (method === 'DELETE') { count = 0; return { body: {} }; }
      if (at === '/api/members') return { body: [{ id: 'u1', name: 'Ada', email: 'ada@example.test' }] };
      // The second list, the one after the add, is slow and says one member.
      if (at === '/api/groups') return ++listReads === 2 ? { wait: gate.wait, body: [{ ...GROUP, member_count: 1 }] } : { body: [{ ...GROUP, member_count: count }] };
      return at === '/api/groups/g1' ? { body: { ...GROUP, member_count: count, members: count ? [person('u1', 'Ada')] : [] } } : undefined;
    },
  });
  await page.click(/Press crew@press/);
  choose(page, await page.until('the picker', () => page.document.querySelector('[aria-label="Add a member"]:not([disabled])')), 'u1');
  await page.click('Add');
  await page.click('Remove Ada');
  await page.until('the empty group', () => page.text().includes('No members yet.'));
  gate.release();
  await settle();
  assert.match(page.text(), /0 members/);
});

test('mention groups: “Add” waits with its picker, and a choice from an old list is not sent', async () => {
  const gate = held();
  let removed = false;
  let posts = 0;
  const page = await show(GROUPS, {
    api: (method, at) => {
      if (method === 'POST') { posts++; return { body: {} }; }
      if (method === 'DELETE') { removed = true; return { body: {} }; }
      if (at === '/api/members') return { body: [{ id: 'u3', name: 'Cy', email: 'cy@example.test' }] };
      if (at === '/api/groups') return { body: [GROUP] };
      // After the removal someone else has added Cy in the meantime.
      if (at !== '/api/groups/g1') return undefined;
      return removed ? { wait: gate.wait, body: { ...GROUP, members: [person('u2', 'Bo'), person('u3', 'Cy')] } } : { body: { ...GROUP, members: [person('u1', 'Ada'), person('u2', 'Bo')] } };
    },
  });
  await page.click(/Press crew@press/);
  choose(page, await page.until('the picker', () => page.document.querySelector('[aria-label="Add a member"]:not([disabled])')), 'u3');
  await page.click('Remove Ada');
  await settle();
  assert.ok(page.button('Add')!.disabled, 'Add waits with the picker');
  gate.release();
  await page.until('the new list', () => page.button('Remove Cy'));
  assert.ok(page.button('Add')!.disabled, 'and the old choice is not offered again');
  page.button('Add')!.click();
  await settle();
  assert.equal(posts, 0);
});

// ── Task templates ──────────────────────────────────────────────

const LIBRARY = 'app/(app)/settings/library/page.tsx';
const BUILT_IN = { id: 'b1', name: 'Campaign', source: 'bundled', org_id: null, description: null, updated_at: '2026-12-01T00:00:00.000Z', can_manage: false, tasks: [{ title: 'Brief', due_offset_days: 2 }] };
const OWN = { id: 'm1', name: 'Onboarding', source: 'org', org_id: 'o1', description: 'First week', updated_at: '2026-12-01T00:00:00.000Z', can_manage: true, tasks: [{ title: 'Laptop', status: 'todo', estimation: '1h', labels: ['IT'], due_offset_days: 0, subtasks: [{ title: 'Order it' }] }, { title: 'Meet the team' }] };
const THEIRS = { ...OWN, id: 't1', name: 'Closing the books', can_manage: false };
const templates = (method: string, at: string): Reply | undefined => method === 'GET' && at === '/api/task-templates' ? { body: { templates: [OWN, THEIRS, BUILT_IN] } }
  : at === '/api/projects' ? { body: [{ id: 'p1', name: 'Atlas', prefix: 'ATL' }, { id: 'p2', name: 'Read only', prefix: 'RO', can_add_tasks: false }] } : undefined;
const dialogOf = (page: Awaited<ReturnType<typeof show>>, title: string) => page.until(`the box ${title}`, () => page.all('[role="dialog"]').find((box) => box.querySelector('h2')?.textContent === title));
/** What was sent, as the server reads it. */
const bodies = (page: Awaited<ReturnType<typeof show>>, method: string) => page.calls.filter((call) => call.method === method).map((call) => JSON.parse(JSON.stringify(call.body)));
const press = (page: Awaited<ReturnType<typeof show>>, name: RegExp) => page.click(name);

for (const [name, role, offered] of [
  ['Onboarding', 'member', ['Edit', 'Duplicate', 'Delete', 'Apply to project']], ['Closing the books', 'member', ['Apply to project']],
  ['Campaign', 'member', ['Duplicate', 'Apply to project']], ['Campaign', 'guest', ['Apply to project']],
] as const) test(`task templates: “${name}” offers a ${role} ${offered.join(', ')}`, async () => {
  const page = await show(LIBRARY, { role, api: templates });
  await press(page, new RegExp(`^${name}`));
  const box: any = await dialogOf(page, name);
  assert.deepEqual([...box.querySelectorAll('button')].map(page.nameOf).filter((label: string) => label !== 'Close'), offered);
  assert.equal(page.text().includes('Save as template'), role !== 'guest');
});

test('task templates: applying asks for a project and a start date, and pressing twice asks the server once', async () => {
  let let_go!: (value: unknown) => void;
  const wait = new Promise((resolve) => { let_go = resolve; });
  const page = await show(LIBRARY, { role: 'member', api: (method, at) => at.endsWith('/apply-template') ? { status: 201, body: { count: 3, labels_not_added: [] }, wait } : templates(method, at) });
  await press(page, /^Onboarding/);
  await page.click('Apply to project');
  const box: any = await dialogOf(page, 'Onboarding');
  const project: any = await page.until('the projects', () => box.querySelector('select'));
  assert.deepEqual([...project.options].map((option: any) => option.textContent), ['Choose a project', 'Atlas (ATL)']);
  assert.equal(page.button('Apply template', box).disabled, true);
  project.value = 'p1';
  project.dispatchEvent(new page.window.Event('change', { bubbles: true }));
  fill(page, box.querySelector('input[type="date"]'), '2027-01-30');
  await page.until('the summary', () => box.textContent.includes('3 tasks, due Jan 30, 2027'));
  const apply = page.button('Apply template', box);
  apply.click(); apply.click();
  await settle();
  let_go(null);
  await page.until('the notice', () => page.text().includes('3 tasks created from “Onboarding” in Atlas.'));
  assert.deepEqual(bodies(page, 'POST'), [{ template_id: 'm1', start_date: '2027-01-30' }]);
});

test('task templates: an edit sends the whole list, and someone else’s change is told, not overwritten', async () => {
  let answers = 0;
  const latest = { ...OWN, name: 'Onboarding, spring', updated_at: '2026-12-02T00:00:00.000Z' };
  const page = await show(LIBRARY, { role: 'member', api: (method, at) => method === 'PATCH'
    ? (answers++ ? { body: { template: latest } } : { status: 409, body: { error: 'Someone else changed this template while you were editing. Your changes are not saved.', code: 'CONFLICT' } })
    : at === '/api/task-templates/m1' ? { body: { template: latest } } : templates(method, at) });
  await press(page, /^Onboarding/);
  await page.click('Edit');
  const box: any = await dialogOf(page, 'Edit template');
  await page.click('Move Laptop down', box);
  fill(page, box.querySelector('[aria-label="Days from start for Meet the team"]'), 'soon');
  await page.click('Save changes', box);
  await page.until('the reason', () => box.textContent.includes('Days from start is a whole number'));
  fill(page, box.querySelector('[aria-label="Days from start for Meet the team"]'), '5');
  await page.click('Save changes', box);
  await page.until('the conflict', () => box.textContent.includes('Someone else changed this template'));
  const [sent] = bodies(page, 'PATCH');
  assert.deepEqual(sent, {
    expected_updated_at: OWN.updated_at, name: 'Onboarding', description: 'First week',
    tasks: [
      { title: 'Meet the team', description: null, priority: 'p2', labels: [], due_offset_days: 5, subtasks: [] },
      { title: 'Laptop', description: null, priority: 'p2', labels: ['IT'], due_offset_days: 0, status: 'todo', estimation: '1h', subtasks: [{ title: 'Order it', description: null, priority: 'p2', labels: [], due_offset_days: null }] },
    ],
  });
  assert.equal(page.button('Save changes', box).disabled, true, 'not until the latest is loaded');
  await page.click('Load the latest', box);
  await page.until('the latest', () => box.querySelector('input').value === 'Onboarding, spring');
  await page.click('Remove Meet the team', box);
  await page.click('Close', box);
  await page.until('it asks before leaving', () => page.text().includes('Leave without saving?'));
});

test('save as template: open tasks are chosen, a task takes its subtasks along, and the preview says who will see it', async () => {
  const tasks = [
    { id: 'a', number: 1, title: 'Plan', status: 'todo', parent_task_id: null }, { id: 'b', number: 2, title: 'Held', status: 'done', parent_task_id: null },
    { id: 'c', number: 3, title: 'Outline', status: 'todo', parent_task_id: 'a' },
  ];
  let closed = 0;
  const page = await show('components/save-template-dialog.tsx', {
    named: 'SaveTemplateDialog', role: 'member', props: { project: { id: 'p1', name: 'Atlas', prefix: 'ATL' }, onClose: () => { closed++; } },
    api: (_method, at) => at.endsWith('/projects/p1/tasks') ? { body: { tasks } }
      : at.endsWith('/preview') ? { body: { tasks: [{ title: 'Held', status: 'done' }], start_date: null, restricted_count: 1, fingerprint: 'f1' } }
        : at === '/api/task-templates' ? { status: 201, body: { template: { ...OWN, name: 'Atlas' } } } : undefined,
  });
  const rows = await page.until('the tasks', () => { const found = page.all('input[type="checkbox"]'); return found.length === 3 && found; });
  const ticked = () => page.all('input[type="checkbox"]').map((box) => box.checked);
  assert.deepEqual(ticked(), [true, true, false], 'the subtask is under its task; the finished one is last and not chosen');
  rows[0].click();
  await page.until('both are off', () => page.text().includes('0 of 3 chosen'));
  assert.equal(page.button('Preview').disabled, true);
  rows[2].click();
  await page.until('one is on', () => page.text().includes('1 of 3 chosen'));
  await page.click('Preview');
  await page.until('who sees it', () => page.text().includes('Everyone in the workspace except guests can see this template.'));
  assert.match(page.text(), /1 of these tasks is only visible to some people now/);
  await page.click('Save template');
  await page.until('it closes', () => closed === 1);
  assert.deepEqual(bodies(page, 'POST'), [
    { project_id: 'p1', task_ids: ['b'] },
    { name: 'Atlas', description: null, project_id: 'p1', task_ids: ['b'], fingerprint: 'f1' },
  ]);
});

const PLAN = [{ id: 'a', number: 1, title: 'Plan', status: 'todo', parent_task_id: null }, { id: 'b', number: 2, title: 'Print', status: 'todo', parent_task_id: null }];
const draftFrom = (start: string | null, fingerprint = 'f1') => ({ tasks: [{ title: 'Plan', status: 'todo', ...(start ? { due_offset_days: 2 } : {}) }, { title: 'Print', status: 'todo' }], start_date: start, restricted_count: 0, fingerprint });
/** The save dialog at its preview, with the answers of `preview` and `save` in order; the last one stays. */
async function atPreview(answers: { tasks?: Array<typeof PLAN>; preview: Reply[]; save?: Reply[] }) {
  const next = <T,>(list: T[]): T => (list.length > 1 ? list.shift()! : list[0]!);
  const state = { closed: 0 };
  const lists = answers.tasks ?? [PLAN];
  const page = await show('components/save-template-dialog.tsx', {
    named: 'SaveTemplateDialog', role: 'member', props: { project: { id: 'p1', name: 'Atlas', prefix: 'ATL' }, onClose: () => { state.closed++; } },
    api: (_method, at) => at.endsWith('/projects/p1/tasks') ? { body: { tasks: next(lists) } }
      : at.endsWith('/preview') ? next(answers.preview) : at === '/api/task-templates' ? next(answers.save!) : undefined,
  });
  await page.until('the tasks', () => page.text().includes('2 of 2 chosen'));
  await page.click('Preview');
  await page.until('the preview', () => page.button('Save template'));
  const sent = (at: string) => page.calls.filter((call) => call.method === 'POST' && call.path === at);
  return { page, state, previews: () => sent('/api/task-templates/preview'), saves: () => sent('/api/task-templates') };
}
const CHANGED = { status: 409, body: { error: 'These tasks changed since the preview. Check the preview again.', code: 'TASKS_CHANGED' } };
const GONE = { status: 409, body: { error: 'Some of these tasks are no longer there. Choose the tasks again.', code: 'TASKS_CHANGED' } };

for (const [how, answer, says] of [
  ['the answer is lost', { status: 0, body: null }, 'Check your connection and try again.'],
  ['the server fails', { status: 500, body: { error: 'Failed to save the template', code: 'INTERNAL_ERROR' } }, 'Failed to save the template'],
] as const) test(`save as template: when ${how}, trying again sends the same request with the same key`, async () => {
  const { page, state, previews, saves } = await atPreview({ preview: [{ body: draftFrom('2027-01-04') }], save: [answer, { status: 201, body: { template: { ...OWN, name: 'Atlas' } } }] });
  await page.click('Save template');
  await page.until('the reason', () => page.text().includes(says));
  await settle();
  assert.equal(previews().length, 1, 'the preview is kept');
  await page.click('Save template');
  await page.until('it closes', () => state.closed === 1);
  const [first, second] = saves();
  assert.ok(first!.key);
  assert.equal(second!.key, first!.key);
  assert.deepEqual(second!.body, first!.body);
});

test('save as template: when the tasks changed, the new preview is shown and saved with a new key', async () => {
  const { page, state, previews, saves } = await atPreview({ preview: [{ body: draftFrom('2027-01-04') }, { body: draftFrom('2027-01-04', 'f2') }], save: [CHANGED, { status: 201, body: { template: { ...OWN, name: 'Atlas' } } }] });
  await page.click('Save template');
  await page.until('the new preview', () => previews().length === 2 && page.button('Save template')?.disabled === false);
  assert.match(page.text(), /These tasks changed since the preview/);
  await page.click('Save template');
  await page.until('it closes', () => state.closed === 1);
  assert.deepEqual(saves().map((call) => (call.body as { fingerprint: string }).fingerprint), ['f1', 'f2']);
  assert.notEqual(saves()[0]!.key, saves()[1]!.key);
});

test('save as template: when a chosen task is gone, the list comes back without it', async () => {
  const { page, previews } = await atPreview({ tasks: [PLAN, [PLAN[1]!]], preview: [{ body: draftFrom('2027-01-04') }, GONE, { body: draftFrom(null) }], save: [CHANGED] });
  await page.click('Save template');
  await page.until('the list', () => page.text().includes('1 of 1 chosen'));
  assert.match(page.text(), /Some of these tasks are no longer there/);
  await page.click('Preview');
  await page.until('the preview of what is left', () => previews().length === 3);
  assert.deepEqual([...(previews()[2]!.body as { task_ids: string[] }).task_ids], ['b']);
});

test('save as template: a start date is asked about once its year is typed, and a half typed one is not saved', async () => {
  const { page, previews } = await atPreview({ preview: [{ body: draftFrom('2027-01-04') }, { body: draftFrom('2028-01-04', 'f2') }] });
  const field = page.all('input[type="date"]')[0];
  for (const half of ['0002-01-04', '0020-01-04', '0202-01-04', '2201-01-01', '1899-12-31']) {
    fill(page, field, half);
    await settle();
    assert.equal(field.value, half, 'what is typed stays');
    assert.equal(page.button('Save template').disabled, true);
  }
  assert.equal(previews().length, 1);
  assert.equal(page.all('[role="alert"]').length, 0);
  fill(page, field, '2028-01-04');
  await page.until('the new preview', () => previews().length === 2 && page.button('Save template')?.disabled === false);
  assert.equal((previews()[1]!.body as { start_date: string }).start_date, '2028-01-04');
});

test('save as template: an answer that comes while the date is being typed does not change the field', async () => {
  let let_go!: (value: unknown) => void;
  const wait = new Promise((resolve) => { let_go = resolve; });
  const { page } = await atPreview({ preview: [{ body: draftFrom('2027-01-04') }, { body: draftFrom('2028-01-04', 'f2'), wait }] });
  const field = page.all('input[type="date"]')[0];
  fill(page, field, '2028-01-04');
  fill(page, field, '0002-01-04');
  let_go(null);
  await settle();
  assert.equal(field.value, '0002-01-04');
});

test('save as template: without a due date there is no start day', async () => {
  const { page } = await atPreview({ preview: [{ body: draftFrom(null) }] });
  assert.equal(page.all('input[type="date"]').length, 0);
  assert.match(page.text(), /None of these tasks has a due date/);
});

/** Opens the editor of the template `one` from the library. */
async function editing(one: typeof OWN, api: (method: string, at: string) => Reply | undefined = () => undefined) {
  const page = await show(LIBRARY, { role: 'member', api: (method, at) => api(method, at)
    ?? (method === 'PATCH' ? { body: { template: one } } : at === '/api/task-templates' ? { body: { templates: [one] } } : at === '/api/tasks/labels' ? { body: [{ name: 'IT', color: '#0f766e' }, { name: 'Print', color: '#0f766e' }] } : undefined) });
  await press(page, /^Onboarding/);
  await page.click('Edit');
  return { page, box: await dialogOf(page, 'Edit template') as any };
}

test('task templates: one in the old shape can be renamed; an unknown status is dropped and an unknown priority is P2', async () => {
  const old = { ...OWN, tasks: [{ title: 'Laptop', status: 'open', priority: 'urgent', due_offset_days: 2, subtasks: [{ title: 'Order it', status: 'todo', priority: 'high' }] }, { title: 'Meet the team', status: 'done', priority: 'p0' }] };
  const { page, box } = await editing(old as unknown as typeof OWN);
  fill(page, box.querySelector('input'), 'Onboarding, spring');
  await page.until('it can be saved', () => page.button('Save changes', box).disabled === false);
  await page.click('Save changes', box);
  await page.until('it is sent', () => bodies(page, 'PATCH').length === 1);
  const [sent] = bodies(page, 'PATCH');
  assert.equal(sent.name, 'Onboarding, spring');
  assert.deepEqual(sent.tasks, [
    { title: 'Laptop', description: null, priority: 'p2', labels: [], due_offset_days: 2, subtasks: [{ title: 'Order it', description: null, priority: 'p2', labels: [], due_offset_days: null, status: 'todo' }] },
    { title: 'Meet the team', description: null, priority: 'p0', labels: [], due_offset_days: null, status: 'done', subtasks: [] },
  ]);
});

test('task templates: a label that is only typed is a change, and is saved', async () => {
  let answers = 0;
  const { page, box } = await editing(OWN, (method) => method === 'PATCH' && !answers++ ? { status: 500, body: { error: 'Failed to save the template', code: 'INTERNAL_ERROR' } } : undefined);
  assert.equal(page.button('Save changes', box).disabled, true);
  const typed = box.querySelector('[aria-label="Add a label to Meet the team"]');
  fill(page, typed, ' print ');
  await page.until('it can be saved', () => page.button('Save changes', box).disabled === false);
  await page.click('Save changes', box);
  await page.until('the reason', () => box.textContent.includes('Failed to save the template'));
  await page.click('Save changes', box);
  await page.until('it is sent again', () => bodies(page, 'PATCH').length === 2);
  for (const sent of bodies(page, 'PATCH')) assert.deepEqual(sent.tasks.map((task: any) => task.labels), [['IT'], ['Print']]);
});

test('task templates: Enter adds a typed label once, and an empty field is no change', async () => {
  const { page, box } = await editing(OWN);
  const typed = box.querySelector('[aria-label="Add a label to Laptop"]');
  typed.focus(); typed.blur();
  await settle();
  assert.equal(page.button('Save changes', box).disabled, true);
  for (const name of ['it', 'Print']) {
    fill(page, typed, name);
    await settle();
    key(page, typed, 'Enter');
    await page.until('the field is empty', () => typed.value === '');
  }
  await page.click('Save changes', box);
  await page.until('it is sent', () => bodies(page, 'PATCH').length === 1);
  assert.deepEqual(bodies(page, 'PATCH')[0].tasks[0].labels, ['IT', 'Print']);
});

const picker = async (api: (method: string, at: string) => Reply | undefined, role: 'member' | 'guest' = 'member') => {
  const applied: number[] = [];
  const page = await show('components/template-picker-modal.tsx', { named: 'TemplatePickerModal', role, api, props: { projectId: 'p1', onClose: () => {}, onApplied: (count: number) => { applied.push(count); } } });
  return { page, applied };
};

test('template picker: templates are grouped, the chosen one shows its tasks and dates, and pressing twice applies once', async () => {
  let let_go!: (value: unknown) => void;
  const wait = new Promise((resolve) => { let_go = resolve; });
  const { page, applied } = await picker((method, at) => at.endsWith('/apply-template') ? { status: 201, body: { count: 3, labels_not_added: ['IT'] }, wait } : templates(method, at));
  await page.until('the templates', () => page.button(/^Onboarding/));
  assert.deepEqual(page.all('[role="group"]').map((group) => [group.getAttribute('aria-label'), [...group.querySelectorAll('button')].map((button: any) => page.nameOf(button))]), [
    ['Your workspace', ['Onboarding3 tasks', 'Closing the books3 tasks']], ['Built-in', ['Campaign1 task']],
  ]);
  assert.equal(page.button('Apply template').disabled, true, 'not before one is chosen');
  await page.click(/^Onboarding/);
  const field = await page.until('the start date', () => page.all('input[type="date"]')[0]);
  fill(page, field, '');
  await page.until('it asks for a date', () => page.text().includes('Choose a start date.'));
  assert.equal(page.button('Apply template').disabled, true);
  fill(page, field, '2027-01-30');
  await page.until('the dates', () => page.text().includes('3 tasks, due Jan 30, 2027'));
  assert.match(page.all('ol[aria-label="Tasks in this template"]')[0].textContent, /Laptop.*Due Jan 30, 2027.*IT.*Order it.*Meet the team/);
  const apply = page.button('Apply template');
  apply.click(); apply.click();
  await settle();
  let_go(null);
  await page.until('it is applied', () => applied.length === 1);
  assert.deepEqual(applied, [3]);
  assert.match(page.text(), /3 tasks created from “Onboarding”\. Labels left out: IT\./);
  assert.deepEqual(bodies(page, 'POST'), [{ template_id: 'm1', start_date: '2027-01-30' }]);
});

test('template picker: after a lost answer the same request is sent with the same key', async () => {
  let answers = 0;
  const { page, applied } = await picker((method, at) => at.endsWith('/apply-template') ? (answers++ ? { status: 201, body: { count: 1, labels_not_added: [] } } : { status: 0, body: null }) : templates(method, at));
  await page.click(/^Campaign/);
  await page.until('it can be applied', () => page.button('Apply template').disabled === false);
  await page.click('Apply template');
  await page.until('the reason', () => page.text().includes('Check your connection and try again.'));
  assert.deepEqual(applied, []);
  await page.click('Apply template');
  await page.until('it is applied', () => applied.length === 1);
  const posts = page.calls.filter((call) => call.method === 'POST');
  assert.ok(posts[0]!.key);
  assert.equal(posts[1]!.key, posts[0]!.key);
});

test('template picker: a list that does not load says so and can be tried again; an empty one tells a member, not a guest, how to make one', async () => {
  let answers = 0;
  const { page } = await picker((_method, at) => at === '/api/task-templates' ? (answers++ ? { body: { templates: [] } } : { status: 500, body: {} }) : undefined);
  await page.until('the failure', () => page.text().includes('Templates could not be loaded.'));
  assert.doesNotMatch(page.text(), /No templates available/);
  await page.click('Retry');
  await page.until('the empty list', () => page.text().includes('No templates available.'));
  assert.match(page.text(), /choose Save as template/);
  const guest = await picker((_method, at) => at === '/api/task-templates' ? { body: { templates: [] } } : undefined, 'guest');
  await guest.page.until('the empty list', () => guest.page.text().includes('No templates available.'));
  assert.doesNotMatch(guest.page.text(), /Save as template/);
});

const typeKey = async (page: Awaited<ReturnType<typeof show>>, value: string) => {
  const field: any = await page.until('the key field', () => page.document.querySelector('input[type="password"]'));
  Object.getOwnPropertyDescriptor(page.window.HTMLInputElement.prototype, 'value')!.set!.call(field, value);
  field.dispatchEvent(new page.window.Event('input', { bubbles: true }));
};

test('web search: says what leaves Deft, keeps a key only when it works, turns off at once and deletes the key after asking', async () => {
  let state = { enabled: false, has_key: false, searches_today: 0, searches_per_day: 100 };
  let refuse = true;
  const page = await show('components/web-search-setting.tsx', { named: 'WebSearchSetting', api: (method, at) => {
    if (method === 'PUT' && refuse) return { status: 400, body: { error: 'Tavily did not accept this key. Check it and try again.', code: 'KEY_REFUSED' } };
    if (method === 'PUT') state = { ...state, enabled: true, has_key: true, searches_today: 1 };
    if (method === 'PATCH') state = { ...state, enabled: !state.enabled };
    if (method === 'DELETE') state = { ...state, enabled: false, has_key: false };
    return at.startsWith('/api/web-search') ? { body: state } : undefined;
  } });
  await page.until('the setting', () => page.text().includes('Defty sends the words it searches for to Tavily.'));
  assert.equal(page.all('[role="switch"]').length, 0, 'no switch without a key');
  assert.equal((page.button('Save and turn on') as any).disabled, true);
  await typeKey(page, ' tvly-made-up ');
  await page.click('Save and turn on');
  await page.until('the refusal', () => page.document.querySelector('[role="alert"]')?.textContent.includes('did not accept this key'));
  assert.equal(page.document.querySelector('input[type="password"]').value, ' tvly-made-up ', 'what was typed stays');
  refuse = false;
  await page.click('Save and turn on');
  await page.until('the saved key', () => page.text().includes('Tavily key saved. 1 search today.'));
  assert.deepEqual({ ...page.calls.filter((call) => call.method === 'PUT').at(-1)!.body as object }, { api_key: 'tvly-made-up' });
  assert.equal(page.document.querySelector('input[type="password"]'), null);
  const toggle: any = page.document.querySelector('[role="switch"]');
  assert.equal(toggle.getAttribute('aria-checked'), 'true');
  toggle.click();
  await page.until('off', () => page.document.querySelector('[role="switch"]')?.getAttribute('aria-checked') === 'false');
  assert.match(page.document.querySelector('[role="status"]').textContent, /Web search is off/);
  await page.click('Delete key');
  const dialog: any = await page.until('a confirm box', () => page.document.querySelector('[role="dialog"], [role="alertdialog"]'));
  assert.equal(page.calls.filter((call) => call.method === 'DELETE').length, 0);
  await page.click('Delete key', dialog);
  await page.until('the empty field', () => page.button('Save and turn on'));
  assert.deepEqual(page.calls.filter((call) => call.method === 'DELETE').map((call) => call.path), ['/api/web-search/key']);
});

test('web search: a setting that does not load says so and can be tried again', async () => {
  let fail = true;
  const page = await show('components/web-search-setting.tsx', { named: 'WebSearchSetting', api: () => fail
    ? { status: 500, body: {} } : { body: { enabled: false, has_key: false, searches_today: 0, searches_per_day: 100 } } });
  await page.until('the failure', () => page.text().includes('Could not load the web search setting.'));
  fail = false;
  await page.click('Try again');
  await page.until('the setting', () => page.text().includes('Defty can search the web'));
});

test('web search: turning it on after somebody deleted the key says so and asks for a key', async () => {
  let state = { enabled: false, has_key: true, searches_today: 0, searches_per_day: 100 };
  const page = await show('components/web-search-setting.tsx', { named: 'WebSearchSetting', api: (method) => {
    if (method !== 'PATCH') return { body: state };
    state = { ...state, has_key: false };
    return { status: 409, body: { error: 'Add a Tavily key first.', code: 'KEY_REQUIRED' } };
  } });
  const toggle: any = await page.until('the switch', () => page.document.querySelector('[role="switch"]'));
  toggle.click();
  await page.until('the key field', () => page.button('Save and turn on'));
  assert.match(page.document.querySelector('[role="alert"]').textContent, /Add a Tavily key first/);
  assert.doesNotMatch(page.text(), /Web search is on/);
});

const WRITING = { enabled: false, questions_30_days: 0, tokens_30_days: 0, per_person_a_day: 40, per_workspace_a_day: 200 };
const writingCard = 'components/connected-writing-setting.tsx';

test('writing for connected apps: says what it does and costs, and turns on and off with one switch', async () => {
  let state = { ...WRITING };
  const page = await show(writingCard, { named: 'ConnectedWritingSetting', api: (method, at) => {
    if (method === 'PATCH') state = { ...state, enabled: !state.enabled, questions_30_days: 1, tokens_30_days: 12_345 };
    return at === '/api/connected-writing' ? { body: state } : undefined;
  } });
  const toggle: any = await page.until('the switch', () => page.document.querySelector('[role="switch"]'));
  assert.equal(toggle.getAttribute('aria-checked'), 'false');
  for (const words of ['An app that somebody connects to their own account, such as Email, may ask Defty to write from a text it sends along.',
    "It uses this workspace's AI provider and its key, and members see the provider's name.", 'At most 40 times a day for each person, 200 for the workspace.',
    'No questions in the last 30 days.']) assert.ok(page.text().includes(words), words);
  assert.ok(page.document.getElementById(toggle.getAttribute('aria-labelledby')).textContent.includes('Defty can write for connected apps'));
  assert.ok(page.document.getElementById(toggle.getAttribute('aria-describedby')).textContent.includes('such as Email'));
  toggle.click();
  await page.until('on', () => page.document.querySelector('[role="switch"]')?.getAttribute('aria-checked') === 'true');
  assert.deepEqual({ ...page.calls.filter((call) => call.method === 'PATCH').at(-1)!.body as object }, { enabled: true });
  assert.match(page.document.querySelector('[role="status"]').textContent, /Connected apps can ask Defty to write/);
  assert.ok(page.text().includes('1 question in the last 30 days, 12,345 tokens.'));
  page.document.querySelector('[role="switch"]').click();
  await page.until('off', () => /Connected apps cannot ask Defty any more/.test(page.document.querySelector('[role="status"]').textContent));
});

test('writing for connected apps: a refusal says what to do and the switch stays off; a setting that does not load can be tried again', async () => {
  let fail = true;
  const error = 'Defty has no AI provider of this workspace\'s own yet. Add its key or its Ollama address under Providers.';
  const page = await show(writingCard, { named: 'ConnectedWritingSetting', api: (method) => fail ? { status: 500, body: {} }
    : method === 'PATCH' ? { status: 409, body: { error, code: 'NO_PROVIDER' } } : { body: WRITING } });
  await page.until('the failure', () => page.text().includes('Could not load the setting for connected apps.'));
  fail = false;
  await page.click('Try again');
  const toggle: any = await page.until('the switch', () => page.document.querySelector('[role="switch"]'));
  toggle.click();
  await page.until('the refusal', () => page.document.querySelector('[role="alert"]')?.textContent.includes(error));
  assert.equal(page.document.querySelector('[role="switch"]').getAttribute('aria-checked'), 'false');
  assert.equal(page.document.querySelector('[role="switch"]').disabled, false);
});

test('writing for connected apps stands under Web search, and not at all on hosted Deft', async () => {
  const provider = { configured: false, mask: null };
  const config = { api_keys: { anthropic: provider, openai: provider, openrouter: provider, ollama: provider }, ai_models: {}, ollama_url: null, has_provider: false,
    env_fallback: { anthropic: false, openai: false, openrouter: false, ollama: false }, embed: { provider: 'off', base_url: '', model: '', has_key: false }, transcription: { provider: 'local', effective: 'none' } };
  for (const hosted of [false, true]) {
    const page = await show('app/(app)/settings/ai/page.tsx', { api: (_method, at) => at === '/api/connected-writing' ? { body: WRITING }
      : at === '/api/web-search' ? { body: { enabled: false, has_key: false, searches_today: 0, searches_per_day: 100 } } : at.startsWith('/api/org/ai-config') ? { body: { ...config, hosted } } : undefined });
    await page.until('the page', () => page.button('Web search'));
    await page.click('Web search');
    await page.until('web search', () => page.text().includes('Defty can search the web'));
    if (hosted) assert.doesNotMatch(page.text(), /connected apps/i);
    else await page.until('the card', () => page.text().includes('Defty can write for connected apps'));
    assert.equal(page.calls.some((call) => call.path === '/api/connected-writing'), !hosted);
  }
});

const RULE_PAGE = 'app/(app)/settings/workflows/page.tsx';
const RULE = { id: 'r1', name: 'Ship on done', trigger_type: 'task.status_changed', trigger_config: { to_status: 'done' }, action_type: 'notify',
  action_config: { kind: 'notify', user_id: 'u1', title: 'It shipped' }, is_active: true, project_id: 'p1', project_name: 'Launch' };
const ruleApi = (rules: object[]) => (method: string, at: string) => at === '/api/workflows' && method === 'GET' ? { body: rules }
  : at === '/api/projects' ? { body: [{ id: 'p1', name: 'Launch' }, { id: 'p2', name: 'Website' }] }
    : at === '/api/members' ? { body: [{ id: 'u1', name: 'Ada', email: 'ada@example.test' }] }
      : at.startsWith('/api/workflows') ? { body: {} } : undefined;
/** The projects arrive after the form: a choice is there to pick only then. */
const pickOption = async (page: Awaited<ReturnType<typeof show>>, id: string, value: string) => {
  const select: any = await page.until(`the choice "${value}" of ${id}`, () => page.document.querySelector(`#${id} option[value="${value}"]`)?.closest('select'));
  select.value = value;
  select.dispatchEvent(new page.window.Event('change', { bubbles: true }));
};
const written = (page: Awaited<ReturnType<typeof show>>, method: string) => page.calls.filter((call) => call.method === method).map((call) => JSON.parse(JSON.stringify(call.body)));

test('task rules: a rule can start from a new task of one project', async () => {
  const page = await show(RULE_PAGE, { api: ruleApi([]) });
  await page.click('New task rule');
  fill(page, await page.until('the form', () => page.document.querySelector('#task-rule-name')), 'Welcome');
  await pickOption(page, 'task-rule-start', 'task.created');
  await page.until('no status is asked for', () => !page.document.querySelector('[aria-label="Status that starts the rule"]'));
  await pickOption(page, 'task-rule-project', 'p2');
  page.all('input[type="checkbox"]')[0].click();
  fill(page, page.document.querySelector('input[placeholder="Comment text..."]'), 'Hello');
  await page.click('Create task rule');
  await page.until('it is sent', () => written(page, 'POST').length === 1);
  assert.deepEqual(written(page, 'POST')[0], { name: 'Welcome', trigger_type: 'task.created', trigger_config: {}, project_id: 'p2',
    action_type: 'add_comment', action_config: { kind: 'add_comment', template: 'Hello' }, is_active: true });
});

test('task rules: editing one keeps what the form does not show', async () => {
  const page = await show(RULE_PAGE, { api: ruleApi([RULE]) });
  await page.until('what it does, in words', () => page.text().includes('When a task moves to Done in Launch: notify someone'));
  await page.click('Edit Ship on done');
  await page.until('its values', () => (page.document.querySelector('#task-rule-name') as any)?.value === 'Ship on done');
  await pickOption(page, 'task-rule-project', '');
  await page.click('Save task rule');
  await page.until('it is sent', () => written(page, 'PATCH').length === 1);
  assert.deepEqual(written(page, 'PATCH')[0], { name: 'Ship on done', trigger_type: 'task.status_changed', trigger_config: { to_status: 'done' },
    project_id: null, action_type: 'notify', action_config: { kind: 'notify', user_id: 'u1', title: 'It shipped' } });
});

test('task rules: actions the form has no line for stay as they are', async () => {
  const page = await show(RULE_PAGE, { api: ruleApi([{ ...RULE, action_type: 'unblock_dependents', action_config: {} }]) });
  await page.click('Edit Ship on done');
  await page.until('it says so', () => page.text().includes('This rule has actions that can’t be edited here.'));
  await page.click('Save task rule');
  await page.until('it is sent', () => written(page, 'PATCH').length === 1);
  assert.deepEqual(Object.keys(written(page, 'PATCH')[0] as object).sort(), ['name', 'project_id', 'trigger_config', 'trigger_type']);
});

const WEB_RULE = { ...RULE, sends_to_address: true, web_address: { url: 'https://hooks.example.com/deft?key=abc', stopped: null, saved_by_name: 'Ada' } };

test('task rules: a rule that only sends to a web address shows its secret once', async () => {
  const page = await show(RULE_PAGE, {
    api: (method, at) => method === 'POST' && at === '/api/workflows' ? { status: 201, body: { id: 'r9', web_address_secret: 'the-signing-secret' } } : ruleApi([])(method, at),
  });
  await page.click('New task rule');
  fill(page, await page.until('the form', () => page.document.querySelector('#task-rule-name')), 'Tell the shop');
  page.all('input[type="checkbox"]')[4].click();
  await page.until('it asks for the address', () => page.text().includes('To create the rule: enter a web address that starts with https://.'));
  fill(page, page.document.querySelector('input[type="url"]'), 'https://hooks.example.com/deft');
  await page.click('Create task rule');
  await page.until('the secret', () => page.all('input').some((input: any) => input.value === 'the-signing-secret'));
  assert.deepEqual(written(page, 'POST')[0], { name: 'Tell the shop', trigger_type: 'task.status_changed', trigger_config: { to_status: 'done' }, project_id: null,
    action_type: 'send_to_address', action_config: {}, web_address: 'https://hooks.example.com/deft', is_active: true });
  await page.click('I have saved it');
  await page.until('it is gone', () => !page.all('input').some((input: any) => input.value === 'the-signing-secret'));
});

test('task rules: saving without a change to the address does not send it', async () => {
  const page = await show(RULE_PAGE, { api: ruleApi([WEB_RULE]) });
  await page.until('where it sends', () => page.text().includes('notify someone, send to hooks.example.com'));
  await page.click('Edit Ship on done');
  await page.click('Save task rule');
  await page.until('it is sent', () => written(page, 'PATCH').length === 1);
  assert.equal('web_address' in (written(page, 'PATCH')[0] as object), false);
  await page.until('the form is closed', () => !page.document.querySelector('#task-rule-name'));
  await page.click('Edit Ship on done');
  (await page.until('its box', () => page.all('input[type="checkbox"]')[4])).click();
  await page.click('Save task rule');
  await page.until('it is removed', () => written(page, 'PATCH').length === 2);
  assert.equal((written(page, 'PATCH')[1] as any).web_address, null);
});

test('task rules: the last sends say how each went, and a stopped one can be turned on', async () => {
  const at = '2026-12-20T10:00:00.000Z';
  const sends = [
    { id: 's1', kind: 'task.created', time: at, status: 'sent', attempts: 1, response_status: 200, reason: null, task: { key: 'LAU-1', title: 'Paint' } },
    { id: 's2', kind: 'task.created', time: at, status: 'failed', attempts: 5, response_status: null, reason: 'no_answer', task: null },
    { id: 's3', kind: 'test', time: at, status: 'failed', attempts: 1, response_status: 404, reason: null, task: null },
  ];
  const page = await show(RULE_PAGE, {
    api: (method, path) => path === '/api/workflows/r1/sends' ? { body: { sends } }
      : ruleApi([{ ...WEB_RULE, web_address: { ...WEB_RULE.web_address, stopped: 'saver', saved_by_name: 'Bea' } }])(method, path),
  });
  await page.until('why it stopped', () => page.text().includes('Sending stopped: Bea is no longer an owner or admin.'));
  await page.click('Last sends');
  await page.until('the list', () => page.all('li').length >= 3);
  for (const line of ['LAU-1 Paint', 'Arrived', 'A task you can’t open', 'Failed, no answer, 5 tries', 'Failed, answer 404']) assert.ok(page.text().includes(line), line);
  await page.click('Turn sending on');
  await page.until('it is sent', () => written(page, 'PATCH').length === 1);
  assert.deepEqual(written(page, 'PATCH')[0], { web_address_resume: true });
});

test('task rules: a member reads that a rule sends to a web address, not where', async () => {
  const page = await show(RULE_PAGE, { role: 'member', api: ruleApi([{ ...RULE, sends_to_address: true }]) } as never);
  await page.until('the rule', () => page.text().includes('notify someone, send to a web address'));
  for (const name of ['Last sends', 'Send a test', 'New secret']) assert.equal(page.button(name), undefined, name);
});

test('task rules: the project of a rule that was deleted is shown as such, and another can be chosen', async () => {
  const page = await show(RULE_PAGE, { api: ruleApi([{ ...RULE, project_id: 'p9', project_name: 'Old', project_deleted: true }]) });
  await page.click('Edit Ship on done');
  await page.until('its project', () => (page.document.querySelector('#task-rule-project') as any)?.value === 'p9');
  const options = () => [...page.document.querySelectorAll('#task-rule-project option')].map((one) => one.textContent);
  await page.until('the other projects', () => options().length > 2);
  assert.deepEqual(options(), ['All projects', 'Old (deleted)', 'Launch', 'Website']);
  await pickOption(page, 'task-rule-project', 'p2');
  await page.click('Save task rule');
  await page.until('it is sent', () => written(page, 'PATCH').length === 1);
  assert.equal((written(page, 'PATCH')[0] as any).project_id, 'p2');
});

test('task rules: a rule that names a person or label that is gone says so', async () => {
  const several = { ...RULE, id: 'r2', name: 'Hand over', gone_steps: ['assign_to', 'add_label'], action_config: { actions: [{ kind: 'assign_to', user_id: 'u9' }, { kind: 'notify', user_id: 'u1' }, { kind: 'add_label', label_id: 'l9' }] } };
  const page = await show(RULE_PAGE, { api: ruleApi([{ ...RULE, gone_steps: [] }, several]) });
  await page.until('it says so', () => page.text().includes('Part of this rule does nothing: the person it assigns tasks to is no longer in the workspace, and its label was deleted. Edit the rule to choose again.'));
  assert.equal(page.text().split('Part of this rule does nothing').length, 2, 'the other rule is whole');
  // One the form can't show: it is not sent to the form.
  const twice = { ...RULE, id: 'r3', name: 'Tell both', gone_steps: ['notify'], action_config: { actions: [{ kind: 'notify', user_id: 'u1' }, { kind: 'notify', user_id: 'u9' }] } };
  const other = await show(RULE_PAGE, { api: ruleApi([twice]) });
  await other.until('it says so', () => other.text().includes('a person it notifies is no longer in the workspace. Its actions can’t be edited here, so make a new rule and delete this one.'));
});

test('task rules: the page says who a rule acts for', async () => {
  const page = await show(RULE_PAGE, { api: ruleApi([RULE]) });
  await page.until('it says so', () => page.text().includes('A rule acts for the person who saved it last.'));
});

/** Types into a field of React's, or picks in a select. */
function enter(page: Awaited<ReturnType<typeof show>>, field: any, value: string) {
  const proto = field.tagName === 'SELECT' ? page.window.HTMLSelectElement : field.tagName === 'TEXTAREA' ? page.window.HTMLTextAreaElement : page.window.HTMLInputElement;
  Object.getOwnPropertyDescriptor(proto.prototype, 'value')!.set!.call(field, value);
  field.dispatchEvent(new page.window.Event(field.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true }));
}
const labelled = (page: Awaited<ReturnType<typeof show>>, label: string): any =>
  page.all('label').find((element) => element.querySelector('.deft-label')?.textContent === label)?.querySelector('input, textarea, select');

test('mention groups: name, handle and description change in place, and only what changed is sent', async () => {
  let saved = { ...GROUP };
  let taken = true;
  const page = await show(GROUPS, {
    api: (method, at, body) => {
      if (method !== 'PATCH') return at === '/api/groups' ? { body: [saved] } : undefined;
      if (taken) return { status: 409, body: { error: 'Handle already taken', code: 'HANDLE_TAKEN' } };
      saved = { ...saved, ...(body as object) };
      return { body: saved };
    },
  });
  await page.click('Edit Press crew');
  const handle = await page.until('the handle', () => labelled(page, 'Handle'));
  assert.equal(labelled(page, 'Name').value, 'Press crew');
  assert.equal(labelled(page, 'Who can see it'), undefined, 'a mention group has no such choice');
  enter(page, handle, 'Press-Desk');
  await page.until('the word about the old handle', () => page.text().includes('@press will no longer notify this group.'));
  await page.click('Save');
  await page.until('the refusal', () => page.all('[role="alert"]').some((alert) => alert.textContent.includes('Handle already taken')));
  assert.equal(labelled(page, 'Handle').value, 'press-desk', 'what was typed stays');
  taken = false;
  await page.click('Save');
  await page.until('the form closes', () => !labelled(page, 'Handle'));
  assert.ok(page.text().includes('@press-desk') && page.text().includes('2 members'));
  const sent = page.calls.filter((call) => call.method === 'PATCH').map((call) => call.body);
  assert.equal(JSON.stringify(sent), JSON.stringify([{ handle: 'press-desk' }, { handle: 'press-desk' }]));
});

test('teams: an open team is made private after a sentence about who still sees it', async () => {
  let shown = { ...team('ta', 'Alpha'), current_user_role: 'lead' };
  const page = await show(TEAMS, {
    api: (method, at, body) => {
      if (method === 'PATCH') { shown = { ...shown, ...(body as object) }; return { body: shown }; }
      return at === '/api/teams' ? { body: [shown] } : at === '/api/teams/ta' ? { body: { ...teamDetail('ta', 'Alpha'), team: shown } }
        : at.endsWith('/dashboard') ? { status: 500, body: {} } : undefined;
    },
  });
  await page.click('Edit team');
  const who = await page.until('the choice', () => labelled(page, 'Who can see it'));
  const words = 'Only its members and the workspace’s owners and admins will still see this team.';
  assert.ok(!page.text().includes(words));
  enter(page, who, 'private');
  await page.until('the sentence', () => page.text().includes(words));
  enter(page, labelled(page, 'Name'), 'Alpha crew');
  await page.click('Save');
  await page.until('the saved team', () => !labelled(page, 'Name') && page.all('h3[title]').some((title) => title.textContent === 'Alpha crew'));
  const sent = page.calls.filter((call) => call.method === 'PATCH');
  assert.equal(JSON.stringify(sent), JSON.stringify([{ method: 'PATCH', path: '/api/teams/ta', body: { name: 'Alpha crew', visibility: 'private' } }]));
});

test('teams: a member who does not lead the team is not offered to edit it', async () => {
  const page = await show(TEAMS, {
    role: 'member',
    api: (_method, at) => at === '/api/teams' ? { body: TWO_TEAMS } : at === '/api/teams/ta' ? { body: teamDetail('ta', 'Alpha') }
      : at.endsWith('/dashboard') ? { status: 500, body: {} } : undefined,
  });
  await page.until('the team', () => page.all('h3[title]').length === 1);
  assert.equal(page.button('Edit team'), undefined);
});

test('a tag of several words is found by its words, and says when it is added already', async () => {
  const tags = [{ id: 't1', name: 'big-move', color: null }, { id: 't2', name: 'budget', color: null }];
  for (const appliedTags of [[], [tags[0]]]) {
    const page = await show('components/tag-picker.tsx', {
      named: 'TagPicker', props: { entityType: 'task', entityId: 'x', appliedTags, onTagsChange() {} },
      api: (_method, at) => at === '/api/tags' ? { body: tags } : undefined,
    });
    await page.click('Tag');
    const field = await page.until('the field', () => page.document.querySelector('input[aria-label="Search or create tag"]'));
    await page.until('the tags', () => page.button('#budget'));
    enter(page, field, 'Big Move');
    await page.until('the answer', () => !page.button('#budget'));
    if (appliedTags.length) await page.until('the word', () => page.text().includes('#big-move is already added'));
    else assert.ok(page.button('#big-move'));
    assert.ok(!page.button(/^Create/));
    enter(page, field, 'big m');
    await page.until('an offer to make it', () => page.button(/Create/));
    assert.match(page.text(), /Create “#big-m”/);
    enter(page, field, '…');
    await page.until('nothing', () => page.text().includes('No tags found'));
  }
});

const MEMBERS_PAGE = 'app/(app)/settings/members/page.tsx';
test('inviting an address again says it is invited, and sends the invitation again', async () => {
  let refused = true;
  const page = await show(MEMBERS_PAGE, {
    api: (method, at) => {
      if (at === '/api/members/directory') return { body: { members: [], invites: [], summary: {} } };
      if (at === '/api/members/seats') return { body: { hosted: false } };
      if (at === '/api/members/invite') return { status: 409, body: { error: 'Already invited as a guest, and not here yet.', code: 'ALREADY_INVITED', invite_id: 'i1' } };
      if (at === '/api/members/invites/i1/reissue') {
        return refused ? { status: 500, body: { error: 'Failed to reissue invite' } } : { body: { invite_url: 'http://127.0.0.1/invite#token=new', expires_at: null } };
      }
      return method === 'GET' ? { body: {} } : undefined;
    },
  });
  await page.click(/Invite teammate/);
  const field: any = await page.until('the form', () => page.document.querySelector('input[type="email"]'));
  enter(page, field, 'robin@example.test');
  await page.click('Generate');
  await page.until('the answer', () => page.text().includes('Already invited as a guest, and not here yet.'));
  await page.click('Send the invitation again');
  await page.until('the reason', () => page.text().includes('Failed to reissue invite'));
  refused = false;
  await page.click('Send the invitation again');
  await page.until('the new link', () => page.all('input').some((input) => input.value === 'http://127.0.0.1/invite#token=new'));
  assert.ok(page.text().includes('robin@example.test'));
  assert.equal(page.document.querySelector('input[type="email"]'), null, 'the form is done');

  await page.click(/Invite teammate/);
  enter(page, await page.until('the form again', () => page.document.querySelector('input[type="email"]')), 'robin@example.test');
  await page.click('Generate');
  await page.until('the button', () => page.button('Send the invitation again'));
  enter(page, page.document.querySelector('input[type="email"]'), 'ruben@example.test');
  await page.until('nothing is offered for another address', () => !page.button('Send the invitation again'));
});

test('Connect an agent: a saved template is chosen first, and choosing the program after it keeps its words', async () => {
  const builtIn = { id: 'b1', saved: false, role: 'custom', name: 'Built in', system_prompt: '', expertise_description: 'Built-in words' };
  const saved = { id: 's1', saved: true, trust_level: 'standard', role: 'qa_engineer', name: 'Release checker', system_prompt: '', expertise_description: 'Checks every release' };
  const page = await show('app/(app)/settings/agent-employees/create/page.tsx', {
    api: (method, at) => at === '/api/agent-employees/templates' ? { body: [builtIn, saved] } : method === 'POST' ? { status: 400, body: { error: 'Stop here' } } : undefined,
  });
  const field: any = await page.until('the saved templates', () => page.all('select').find((select) => select.textContent.includes('Release checker')));
  assert.ok(!field.textContent.includes('Built in'));
  enter(page, field, 's1');
  await page.click(/Custom Agent/);
  await page.click(/^(?:Connect|Create)(?! an agent$).*/);
  await page.until('the request', () => page.calls.some((call) => call.method === 'POST'));
  const { role, expertise_description, trust_level, runtime_kind } = page.calls.find((call) => call.method === 'POST')!.body as Record<string, string>;
  assert.deepEqual([role, expertise_description, trust_level], ['qa_engineer', 'Checks every release', 'standard']);
  assert.notEqual(runtime_kind, 'claude_code');
  enter(page, field, '');
  await page.until('the start again', () => !page.all('input').some((input) => input.value === 'Checks every release'));
});

test('Bulk invite: an invitation that ran out can get a fresh link, and one that only the owner can send again shows no button', async () => {
  const member = (id: string, email: string) => ({ id, name: email.split('@')[0], email, kind: 'human', role: 'member', is_active: true, lifecycle_status: 'pending', expertise_tags: [], stats: {}, agent: null });
  const invites = [
    { id: 'i-late', email: 'late@example.test', role: 'member', user_id: 'late', status: 'expired', expires_at: '2020-01-01T00:00:00Z', owner_only: false },
    { id: 'i-ada', email: 'ada@example.test', role: 'admin', user_id: 'ada', status: 'pending', expires_at: null, owner_only: true },
  ];
  for (const role of ['admin', 'owner'] as const) {
    const page = await show(MEMBERS_PAGE, {
      role,
      api: (method, at) => {
        if (at === '/api/members/directory') return { body: { members: [member('late', 'late@example.test'), member('ada', 'ada@example.test')], invites, summary: {} } };
        if (at === '/api/members/seats') return { body: { hosted: false } };
        if (at.endsWith('/detail')) return { status: 500, body: {} };
        if (at === '/api/members/invite') return { status: 201, body: { invite_url: 'http://127.0.0.1/invite#token=n', expires_at: null } };
        return method === 'GET' ? { body: {} } : undefined;
      },
    });
    await page.click('Bulk invite');
    const field: any = await page.until('the field', () => page.document.querySelector('[data-testid="bulk-invite-panel"] textarea'));
    enter(page, field, 'late@example.test ada@example.test new@example.test');
    await page.click(/^Review/);
    await page.until('the review', () => page.document.querySelector('[data-testid="bulk-invite-send-btn"]:not([disabled])'));
    assert.equal(page.all('li').filter((line) => line.textContent.includes('Already invited')).length, 2);
    await page.click(/^Send 1 invite/);
    const row = (name: string): any => page.document.querySelector(`[data-testid="bulk-invite-row-${name}@example.test"]`);
    await page.until('the results', () => row('late')?.textContent.includes('Get fresh link'));
    assert.ok(row('ada').textContent.includes('Already invited'));
    assert.equal(row('ada').textContent.includes('Get fresh link'), role === 'owner', role);
  }
});

test('Inviting one person: another address clears what was said about a fresh link', async () => {
  const page = await show(MEMBERS_PAGE, {
    api: (method, at, body) => {
      if (at === '/api/members/directory') return { body: { members: [], invites: [], summary: {} } };
      if (at === '/api/members/seats') return { body: { hosted: false } };
      if (at === '/api/members/invite') return { status: 409, body: { error: 'Already invited as a guest, and not here yet.', code: 'ALREADY_INVITED', invite_id: (body as { email: string }).email } };
      if (at.endsWith('/reissue')) return { status: 500, body: { error: 'Failed to reissue invite' } };
      return method === 'GET' ? { body: {} } : undefined;
    },
  });
  await page.click(/Invite teammate/);
  const field: any = await page.until('the form', () => page.document.querySelector('input[type="email"]'));
  enter(page, field, 'robin@example.test');
  await page.click('Generate');
  await page.click('Send the invitation again');
  await page.until('the reason', () => page.text().includes('Failed to reissue invite'));
  enter(page, field, 'ruben@example.test');
  await page.click('Generate');
  await page.until('the answer for the other address', () => page.button('Send the invitation again'));
  assert.ok(!page.text().includes('Failed to reissue invite'));
});

test('tags: an older name is found as typed and in its new form, and is not offered again in other capitals', async () => {
  const tags = ['Budget', 'Q3.Report_final'].map((name) => ({ id: name, name, color: null }));
  const page = await show('components/tag-picker.tsx', {
    named: 'TagPicker', props: { entityType: 'task', entityId: 'x', appliedTags: [], onTagsChange() {} },
    api: (_method, at) => at === '/api/tags' ? { body: tags } : undefined,
  });
  await page.click('Tag');
  const field = await page.until('the field', () => page.document.querySelector('input[aria-label="Search or create tag"]'));
  await page.until('the tags', () => page.button('#Budget'));
  for (const [typed, found, offered] of [
    ['budget', '#Budget', false], ['Q3.rep', '#Q3.Report_final', true], ['q3report', '#Q3.Report_final', true], ['q3.report_FINAL', '#Q3.Report_final', false],
  ] as const) {
    enter(page, field, typed);
    await page.until(`only ${found} for ${typed}`, () => page.button(found) && tags.filter((tag) => page.button(`#${tag.name}`)).length === 1);
    assert.equal(Boolean(page.button(/Create/)), offered, typed);
  }
});

test('mention groups: @here and @all are refused in both forms, and so is a name of spaces', async () => {
  const words = '@here and @all already tell everyone in a channel.';
  const page = await show(GROUPS, { api: (_method, at) => at === '/api/groups' ? { body: [GROUP, { ...GROUP, id: 'g-old', name: 'Older', handle: 'all' }] } : undefined });
  await page.click('Edit Press crew');
  enter(page, await page.until('the handle', () => labelled(page, 'Handle')), 'all');
  await page.click('Save');
  await page.until('the refusal', () => page.all('[role="alert"]').some((alert) => alert.textContent.includes(words)));
  enter(page, labelled(page, 'Handle'), 'press');
  enter(page, labelled(page, 'Name'), '   ');
  await page.click('Save');
  await page.until('the word about the name', () => page.all('[role="alert"]').some((alert) => alert.textContent.includes('Enter a name.')));
  await page.click('Create');
  enter(page, await page.until('the new form', () => page.document.querySelector('input[placeholder="Group name"]')), 'Here');
  await page.click(/Create group/);
  await page.until('the refusal of the new one', () => page.text().split(words).length > 1);
  assert.equal(page.calls.filter((call) => call.method !== 'GET').length, 0, 'nothing was sent');
  await page.click('Edit Older');
  enter(page, await page.until('the older one', () => labelled(page, 'Name')?.value === 'Older' && labelled(page, 'Name')), 'Older crew');
  await page.click('Save');
  await page.until('the request', () => page.calls.some((call) => call.method === 'PATCH'));
  assert.equal(JSON.stringify(page.calls.find((call) => call.method === 'PATCH')!.body), JSON.stringify({ name: 'Older crew' }));
});

test('mention groups: a save closes its own form only, and the focus goes back after Save or Cancel alone', async () => {
  let let_go = () => {};
  const wait = new Promise<void>((resolve) => { let_go = resolve; });
  const other = { ...GROUP, id: 'g-two', name: 'Second crew', handle: 'second' };
  const page = await show(GROUPS, {
    api: (method, at, body) => at === '/api/groups' ? { body: [GROUP, other] }
      : method === 'PATCH' ? { body: { ...GROUP, ...(body as object) }, ...(at.endsWith(GROUP.id) && { wait }) } : undefined,
  });
  const press = async (name: string) => { (await page.until(name, () => page.button(name)) as any).focus(); await page.click(name); };
  const focused = () => page.document.activeElement as any;
  await press('Edit Press crew');
  enter(page, await page.until('the form', () => labelled(page, 'Name')), 'Press desk');
  await page.click('Save');
  await press('Edit Second crew');
  await page.until('the second form', () => labelled(page, 'Name')?.value === 'Second crew');
  labelled(page, 'Description').focus();
  let_go();
  await page.until('the first is saved', () => page.text().includes('Press desk'));
  assert.equal(labelled(page, 'Name')?.value, 'Second crew', 'the other form stays');
  assert.equal(focused(), labelled(page, 'Description'), 'and keeps the focus');
  await page.click('Cancel');
  await page.until('it closes', () => !labelled(page, 'Name'));
  await page.until('the focus is back', () => focused() === page.button('Edit Second crew'));
  await press('Edit Press desk');
  await page.until('the form again', () => labelled(page, 'Name')?.value === 'Press desk');
  await page.click('Edit Second crew');
  await page.until('the other', () => labelled(page, 'Name')?.value === 'Second crew');
  assert.notEqual(focused(), page.button('Edit Press desk'), 'a form that was only replaced takes no focus');
});

test('Connect an agent: the superintendent is a role to choose, and a role chosen by hand stays when the program changes', async () => {
  const templates = [{ id: 'b1', saved: false, role: 'qa_engineer', name: 'QA', system_prompt: '', expertise_description: 'Built-in words' },
    { id: 's1', saved: true, trust_level: 'standard', role: 'custom', name: 'Release checker', system_prompt: '', expertise_description: 'Checks every release' }];
  const page = await show('app/(app)/settings/agent-employees/create/page.tsx', {
    api: (method, at) => at === '/api/agent-employees/templates' ? { body: templates } : method === 'POST' ? { status: 400, body: { error: 'Stop here' } } : undefined,
  });
  await page.until('the templates', () => page.all('select').some((select) => select.textContent.includes('Release checker')));
  const role: any = await page.until('the roles', () => page.all('select').find((select) => select.textContent.includes('QA Engineer')));
  assert.ok(role.textContent.includes('Superintendent'));
  enter(page, role, 'qa_engineer');
  await page.until('its words', () => page.all('input, textarea').some((input) => input.value === 'Built-in words'));
  await page.click(/Custom Agent/);
  await page.click(/^(?:Connect|Create)(?! an agent$).*/);
  await page.until('the request', () => page.calls.some((call) => call.method === 'POST'));
  const sent = page.calls.find((call) => call.method === 'POST')!.body as Record<string, string>;
  assert.deepEqual([sent.role, sent.expertise_description], ['qa_engineer', 'Built-in words']);
  assert.notEqual(sent.runtime_kind, 'claude_code');
  enter(page, role, 'superintendent');
  await page.until('it is chosen', () => role.value === 'superintendent');
});

test('tool server settings match overrides by originalName rather than full tool name', async () => {
  const tools_cache = [
    { name: 'mcp__odd__mcp__odd__tool', originalName: 'mcp__odd__tool' },
    { name: 'mcp__odd__tool', originalName: 'tool' },
  ];
  const tool_overrides = [
    { id: 'ov-1', tool_name: 'mcp__odd__tool', trust_tier_override: 'auto', is_disabled: true },
  ];
  const page = await show(INTEGRATIONS, {
    api: (_method, at) => {
      if (at === '/api/mcp-connections') return { body: [server({ tools_cache })] };
      if (at === '/api/mcp-connections/c1') return { body: server({ tools_cache, tool_overrides }) };
      return undefined;
    },
  });
  await page.click(/^Zapier MCP/);
  const prefixedSwitch = () => page.document.querySelector('[role="switch"][aria-label="mcp__odd__mcp__odd__tool"]') as any;
  const plainSwitch = () => page.document.querySelector('[role="switch"][aria-label="mcp__odd__tool"]') as any;
  await page.until('both switches', () => prefixedSwitch() && plainSwitch());
  assert.equal(prefixedSwitch().getAttribute('aria-checked'), 'false');
  assert.equal(plainSwitch().getAttribute('aria-checked'), 'true');
  assert.equal((page.document.querySelector('select[aria-label="Approval for mcp__odd__mcp__odd__tool"]') as any).value, 'auto');
  assert.equal((page.document.querySelector('select[aria-label="Approval for mcp__odd__tool"]') as any).value, 'quick');

  // The page says that it sends the tool's own name.
  prefixedSwitch().click();
  await page.until('the change is sent', () => page.calls.some((call) => call.method === 'PUT'));
  assert.deepEqual(page.calls.filter((call) => call.method === 'PUT').map((call) => call.path), ['/api/mcp-connections/c1/tools/mcp__odd__tool']);
  assert.deepEqual(bodies(page, 'PUT'), [{ is_disabled: false, name_is_original: true }]);
});

test('tool server switches reflect both enabled_tools allowlist and overrides across reloads', async () => {
  const tools_cache = [
    { name: 'mcp__odd__mcp__odd__tool', originalName: 'mcp__odd__tool' },
    { name: 'mcp__odd__tool', originalName: 'tool' },
    { name: 'mcp__odd__read_only', originalName: 'read_only' },
    { name: 'mcp__odd__extra', originalName: 'extra' },
  ];
  let enabled_tools: string[] = ['read_only', 'mcp__odd__mcp__odd__tool'];
  let tool_overrides: Array<{ id: string; tool_name: string; trust_tier_override: string | null; is_disabled: boolean }> = [
    { id: 'ov-read', tool_name: 'read_only', trust_tier_override: null, is_disabled: true },
  ];
  const page = await show(INTEGRATIONS, {
    api: (method, at, body) => {
      if (at === '/api/mcp-connections') return { body: [server({ tools_cache, enabled_tools })] };
      if (at === '/api/mcp-connections/c1') return { body: server({ tools_cache, enabled_tools, tool_overrides }) };
      if (method === 'PUT' && at === '/api/mcp-connections/c1/tools/tool') {
        const payload = body as { is_disabled?: boolean; name_is_original?: boolean };
        if (payload.is_disabled === false && !enabled_tools.includes('tool')) enabled_tools = [...enabled_tools, 'tool'];
        tool_overrides = [...tool_overrides, { id: 'ov-tool', tool_name: 'tool', trust_tier_override: null, is_disabled: Boolean(payload.is_disabled) }];
        return { body: tool_overrides[tool_overrides.length - 1] };
      }
      if (method === 'PUT' && at === '/api/mcp-connections/c1/tools/extra') {
        const payload = body as { trust_tier_override?: string | null };
        tool_overrides = [...tool_overrides, { id: 'ov-extra', tool_name: 'extra', trust_tier_override: payload.trust_tier_override ?? null, is_disabled: false }];
        return { body: tool_overrides[tool_overrides.length - 1] };
      }
      return undefined;
    },
  });
  await page.click(/^Zapier MCP/);
  const sw = (name: string) => page.document.querySelector(`[role="switch"][aria-label="${name}"]`) as any;
  const sel = (name: string) => page.document.querySelector(`select[aria-label="Approval for ${name}"]`) as any;
  await page.until('all switches', () => sw('mcp__odd__mcp__odd__tool') && sw('mcp__odd__tool') && sw('mcp__odd__read_only') && sw('mcp__odd__extra'));

  // Allowlisted + no disable override -> ON; allowlisted + disable override -> OFF; excluded by allowlist -> OFF
  assert.equal(sw('mcp__odd__mcp__odd__tool').getAttribute('aria-checked'), 'true');
  assert.equal(sw('mcp__odd__read_only').getAttribute('aria-checked'), 'false');
  assert.equal(sw('mcp__odd__tool').getAttribute('aria-checked'), 'false');
  assert.equal(sw('mcp__odd__extra').getAttribute('aria-checked'), 'false');

  // Enabling excluded plain sibling sends is_disabled: false with name_is_original: true and reflects reload
  sw('mcp__odd__tool').click();
  await page.until('plain tool enabled after reload', () => sw('mcp__odd__tool').getAttribute('aria-checked') === 'true');
  assert.deepEqual(bodies(page, 'PUT'), [{ is_disabled: false, name_is_original: true }]);

  // Approval-only update on an excluded tool keeps its switch OFF after reload
  choose(page, sel('mcp__odd__extra'), 'auto');
  await page.until('approval saved for extra', () => sel('mcp__odd__extra').value === 'auto' && page.calls.filter((call) => call.method === 'PUT').length === 2);
  await page.until('switch ready after reload', () => sw('mcp__odd__extra').getAttribute('aria-disabled') === 'false');
  assert.equal(sw('mcp__odd__extra').getAttribute('aria-checked'), 'false');
  assert.deepEqual(bodies(page, 'PUT')[1], { trust_tier_override: 'auto', name_is_original: true });
});

test('tool server page omits name_is_original when cached tool has no originalName', async () => {
  const tools_cache = [{ name: 'mcp__zapier__search_issues' }];
  const tool_overrides = [{ id: 'ov-1', tool_name: 'search_issues', trust_tier_override: 'auto', is_disabled: true }];
  const page = await show(INTEGRATIONS, {
    api: (method, at) => {
      if (method === 'PUT') return { body: { id: 'ov-1', tool_name: 'search_issues', trust_tier_override: 'auto', is_disabled: false } };
      if (at === '/api/mcp-connections') return { body: [server({ tools_cache, enabled_tools: ['search_issues'] })] };
      if (at === '/api/mcp-connections/c1') return { body: server({ tools_cache, enabled_tools: ['search_issues'], tool_overrides }) };
      return undefined;
    },
  });
  await page.click(/^Zapier MCP/);
  const toggle = () => page.document.querySelector('[role="switch"][aria-label="mcp__zapier__search_issues"]') as any;
  const approval = () => page.document.querySelector('select[aria-label="Approval for mcp__zapier__search_issues"]') as any;
  await page.until('the legacy tool row', () => toggle() && approval());
  assert.equal(toggle().getAttribute('aria-checked'), 'false');
  assert.equal(approval().value, 'auto');

  toggle().click();
  await page.until('the PUT request', () => page.calls.some((call) => call.method === 'PUT'));
  assert.deepEqual(page.calls.filter((call) => call.method === 'PUT').map((call) => call.path), ['/api/mcp-connections/c1/tools/mcp__zapier__search_issues']);
  assert.deepEqual(bodies(page, 'PUT'), [{ is_disabled: false }]);
});

test('tool server refreshes ambiguous names and keeps the choice pending until confirmed', async () => {
  for (const choice of ['enable', 'approval']) {
    const name = 'mcp__zapier__search_issues';
    let refreshes = 0;
    let saved = false;
    const page = await show(INTEGRATIONS, {
      api: (method, at) => {
        if (method === 'POST' && at === '/api/mcp-connections/c1/refresh-tools') {
          refreshes += 1;
          return { body: { success: true } };
        }
        if (method === 'PUT') {
          if (!refreshes) return { status: 409, body: {
            code: 'AMBIGUOUS_TOOL_NAME', error: 'Refresh the list of tools and choose again.',
          } };
          saved = true;
          return { body: {} };
        }
        const row = server({
          tools_cache: refreshes
            ? [{ name, originalName: 'search_issues' }, { name: 'mcp__zapier__' + name, originalName: name }]
            : [{ name }],
          tool_overrides: [{ id: 'ov', tool_name: 'search_issues', is_disabled: !(saved && choice === 'enable'),
            trust_tier_override: saved && choice === 'approval' ? 'full' : 'quick' }],
        });
        if (at === '/api/mcp-connections') return { body: [row] };
        if (at === '/api/mcp-connections/c1') return { body: row };
        return undefined;
      },
    });
    await page.click(/^Zapier MCP/);
    const toggle = () => page.document.querySelector(`[role="switch"][aria-label="${name}"]`) as any;
    const tier = () => page.document.querySelector(`select[aria-label="Approval for ${name}"]`) as any;
    await page.until('legacy settings', () => toggle() && tier());
    if (choice === 'enable') toggle().click();
    else choose(page, tier(), 'full');
    await page.until('refresh and confirmation', () => page.text().includes('Apply choice'));
    assert.equal(refreshes, 1);
    assert.equal(bodies(page, 'PUT').length, 1);
    assert.equal(toggle().getAttribute('aria-checked'), 'false');
    assert.equal(tier().value, 'quick');
    assert.ok(page.text().includes(choice === 'enable' ? 'Enable' : 'Full-review'));
    await page.click('Apply choice');
    await page.until('confirmed choice saved', () => saved && !page.text().includes('Apply choice'));
    const puts = page.calls.filter((call) => call.method === 'PUT');
    assert.deepEqual(puts.map(call => call.path), [
      '/api/mcp-connections/c1/tools/' + name, '/api/mcp-connections/c1/tools/search_issues',
    ]);
    assert.deepEqual(bodies(page, 'PUT')[1], choice === 'enable'
      ? { name_is_original: true, is_disabled: false }
      : { name_is_original: true, trust_tier_override: 'full' });
  }
});

test('tool server never reapplies a pending choice to a similarly named replacement', async () => {
  const name = 'mcp__zapier__search_issues';
  let refreshed = false;
  const page = await show(INTEGRATIONS, {
    api: (method, at) => {
      if (method === 'PUT') return { status: 409, body: { code: 'AMBIGUOUS_TOOL_NAME' } };
      if (method === 'POST' && at.endsWith('/refresh-tools')) {
        refreshed = true;
        return { body: { success: true } };
      }
      const row = server({ tools_cache: [refreshed ? { name: 'mcp__zapier__' + name, originalName: name } : { name }] });
      if (at === '/api/mcp-connections') return { body: [row] };
      if (at === '/api/mcp-connections/c1') return { body: row };
      return undefined;
    },
  });
  await page.click(/^Zapier MCP/);
  const toggle = await page.until('legacy switch', () => page.document.querySelector(`[role="switch"][aria-label="${name}"]`));
  (toggle as HTMLElement).click();
  await page.until('choice kept for manual review', () => page.text().includes('Refresh the list of tools and choose again.'));
  assert.ok(refreshed);
  assert.ok(page.text().includes('Disable'));
  assert.ok(!page.text().includes('Apply choice'));
  assert.equal(bodies(page, 'PUT').length, 1);
});
