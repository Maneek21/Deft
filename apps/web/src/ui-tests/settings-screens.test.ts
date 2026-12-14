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
  ...['agent-employee-access-form', 'browser-notification-settings', 'bulk-invite-panel', 'mcp-connection-form',
    'session-turn-card', 'settings-section-nav', 'settings-steps', 'trust-level-control'].map((name) => `components/${name}.tsx`),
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

type Reply = { status?: number; body: unknown };
type Call = { method: string; path: string; body?: unknown };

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
        window.__root.render(createElement('div', null, createElement(Page), createElement(Toasts)));`,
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
          const send = async (method, path, body) => {
            const reply = window.__api(method, path, body);
            if (reply.status === 0) throw new TypeError('Failed to fetch');
            const status = reply.status ?? 200;
            return { ok: status < 300, status, json: async () => reply.body, text: async () => JSON.stringify(reply.body) };
          };
          export const api = {
            get: (path) => send('GET', path), post: (path, body) => send('POST', path, body),
            patch: (path, body) => send('PATCH', path, body), put: (path, body) => send('PUT', path, body),
            delete: (path, body) => send('DELETE', path, body), fetch: (path, init) => send(init?.method ?? 'GET', path),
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
  api: (method: string, path: string) => Reply | undefined;
  role?: 'owner' | 'admin' | 'member';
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
  window.__api = (method: string, full: string, body?: unknown) => {
    const bare = full.split('?')[0]!;
    calls.push({ method, path: bare, body });
    return options.api(method, bare) ?? { body: [] };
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
  for (const [name, word] of [['Forge', null], ['Fern', 'Paused'], ['Finch', 'Stopped'], ['Flint', 'Over budget']] as const) {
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
  assert.deepEqual(main.map((element) => [element.tagName, page.nameOf(element)]), [['A', 'Create Agent']]);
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

test('a runtime that is coming later is plain information, not a button', async () => {
  const page = await show('app/(app)/settings/agent-employees/create/page.tsx', {
    api: (_method, at) => at === '/api/agent-employees/templates' ? { body: [] } : undefined,
  });
  await page.until('the runtimes', () => page.text().includes('I want Deft to manage the runtime'));
  assert.match(page.text(), /Coming later/);
  assert.equal(page.button(/I want Deft to manage the runtime/), undefined);
  assert.ok(page.button(/I have a generic MCP agent/), 'the runtimes that work are still buttons');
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

/** A refused delete leaves the thing on the page and says so. */
const REFUSALS: Array<[string, string, string, object, string[]]> = [
  ['a tool server', 'app/(app)/settings/integrations/page.tsx', '/api/mcp-connections', { id: 'c1', name: 'Zapier MCP', transport: 'sse', is_active: true, last_connected_at: null, connection_error: null, tools_cache: [], default_trust_tier: 'quick' }, ['Delete Zapier MCP', 'Confirm']],
  ['a mention group', 'app/(app)/settings/groups/page.tsx', '/api/groups', { id: 'g1', name: 'Zapier MCP', handle: 'press', description: null, member_count: 0 }, ['Delete Zapier MCP', 'Delete group']],
  ['a task rule', 'app/(app)/settings/workflows/page.tsx', '/api/workflows', { id: 'r1', name: 'Zapier MCP', trigger_config: { to_status: 'done' }, action_type: 'notify', action_config: { kind: 'notify' }, is_active: true }, ['Delete Zapier MCP', 'Delete task rule']],
];

for (const [what, file, list, row, clicks] of REFUSALS) {
  test(`deleting ${what} that is refused keeps it and says so`, async () => {
    const page = await show(file, { api: (method, at) => method === 'DELETE' ? { status: 403, body: { error: 'Only an owner can do that' } } : at === list ? { body: [row] } : undefined });
    for (const name of clicks) await page.click(name);
    await page.until('the refusal', () => /Only an owner can do that/.test(page.text()));
    assert.ok(page.button(clicks[0]!), 'it is still listed');
  });
}
