import assert from 'node:assert/strict';
import test, { after, afterEach, before } from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

// Setting up a person's own @claude or @codex, mounted in Chromium: the real pages, the network replaced.
// - The setup window and the Developer page say that the agent works as soon as it does, and open its direct message.
// - Neither shows the words of a check these agents never take.
// - The Access page offers no sharing for them, unless one was shared before.
// Made-up names only.
const web = fileURLToPath(new URL('../..', import.meta.url));
const require = createRequire(path.join(web, 'package.json'));
const { chromium } = require('playwright');
const { build } = require('esbuild');

const NEXT_STUBS: Record<string, string> = {
  'next/navigation': 'export const usePathname = () => window.location.pathname; export const useParams = () => window.__params ?? {}; export const useSearchParams = () => new URLSearchParams(window.location.search); export const useRouter = () => ({ push(to) { (window.__went ??= []).push(to); }, replace() {}, refresh() {}, back() {}, prefetch() {} }); export const redirect = () => {};',
  'next/link': "import { createElement } from 'react'; export default function Link({ href, children, prefetch, ...rest }) { return createElement('a', { href, ...rest }, children); }",
  'next/image': "import { createElement } from 'react'; export default function Image({ priority, ...rest }) { return createElement('img', rest); }",
};

const pages = ['[id]/developer', '[id]/access', 'create', 'list'] as const;
type PageName = (typeof pages)[number];

async function bundle(): Promise<string> {
  const imports = pages.map((name, i) => {
    const entry = path.join(web, 'src/app/(app)/settings/agent-employees', name === 'list' ? '' : name, 'page.tsx');
    return `import Page${i} from ${JSON.stringify(entry)};`;
  });
  const out = await build({
    stdin: {
      contents: `import { createElement, useContext } from 'react';
import { createRoot } from 'react-dom/client';
${imports.join('\n')}
import { AuthProvider } from ${JSON.stringify(path.join(web, 'src/lib/auth-context.tsx'))};
import { ChatContext } from ${JSON.stringify(path.join(web, 'src/lib/chat-context.tsx'))};
import { getSocket } from ${JSON.stringify(path.join(web, 'src/lib/socket.ts'))};
window.disconnect = () => {
  for (const receive of getSocket(localStorage.getItem('deft-access-token')).listeners('agent:presence')) {
    receive({ employee_id: 'e1', status: 'disconnected', last_seen_at: new Date().toISOString() });
  }
};
window.memberRefreshes = 0;
function Chat({ children }) {
  const chat = useContext(ChatContext);
  return createElement(ChatContext.Provider, { value: {
    ...chat,
    refreshOrgMembers: () => { window.memberRefreshes++; },
    openDmWith: async (id, name) => { window.__dm = [id, name]; return true; },
  } }, children);
}
const Page = [${pages.map((_, i) => 'Page' + i).join(', ')}][window.__page];
createRoot(document.getElementById('root')).render(createElement(AuthProvider, null, createElement(Chat, null, createElement(Page))));`,
      resolveDir: web,
      loader: 'tsx',
    },
    bundle: true, write: false, platform: 'browser', format: 'iife', jsx: 'automatic', logLevel: 'silent',
    banner: { js: 'var process = { env: {} };' },
    // Use the packaged icons in one file. Resolving every icon separately dominates these small page bundles on Windows.
    alias: { '@': path.join(web, 'src'), 'lucide-react': require.resolve('lucide-react') },
    define: { 'process.env.NODE_ENV': '"test"', 'process.env.NEXT_PUBLIC_API_URL': '"http://127.0.0.1"', 'process.env.NEXT_PUBLIC_AGENT_BRIDGE_FILE': '"deft-agent-bridge-1.2.3.tgz"' },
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

type Answer = { status?: number; body: unknown } | undefined;

let browser: any;
before(async () => {
  browser = await chromium.launch({ headless: true, ...(process.env.DEFT_TEST_BROWSER_EXECUTABLE ? { executablePath: process.env.DEFT_TEST_BROWSER_EXECUTABLE } : {}) });
});
afterEach(async () => {
  for (const context of browser?.contexts() ?? []) await context.close();
});
after(async () => { await browser?.close(); });

const token = `header.${Buffer.from(JSON.stringify({ id: 'viewer', org_id: 'org', sid: 'session', jti: 'v1' })).toString('base64url')}.signature`;

async function mount(script: string, params: Record<string, string>, api: (method: string, pathname: string) => Answer, role = 'admin', manualChecks = false) {
  const tab = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  tab.setDefaultTimeout(9000);
  const errors: string[] = [];
  tab.on('pageerror', (error: Error) => errors.push(error.message));
  await tab.route('**/*', async (route: any) => {
    const url = new URL(route.request().url());
    if (url.origin !== 'http://127.0.0.1') return route.abort();
    if (url.pathname === '/page') return route.fulfill({ contentType: 'text/html', body: '<div id="root"></div>' });
    const answer = url.pathname === '/api/auth/me'
      ? { body: { user: { id: 'viewer', name: 'Viewer', email: 'v@example.test', timezone: 'UTC', role }, org: { id: 'org', name: 'Org', slug: 'org' } } }
      : api(route.request().method(), url.pathname);
    if (answer === undefined) return route.abort();
    return route.fulfill({ status: 'status' in answer ? answer.status : 200, contentType: 'application/json', body: JSON.stringify(answer.body) });
  });
  await tab.goto('http://127.0.0.1/page');
  await tab.evaluate(({ access, p }: { access: string; p: Record<string, string> }) => {
    localStorage.setItem('deft-access-token', access);
    localStorage.setItem('deft-refresh-token', access);
    (window as any).__params = p;
  }, { access: token, p: params });
  if (manualChecks) await controlChecks(tab);
  await tab.addScriptTag({ content: script });
  return { tab, errors };
}

const WAITING = { state: 'setup_required', title: 'Casey is not connected', detail: 'Follow the steps below on your computer. This page tells you when it works.', action: 'none' };
const WORKS = { state: 'ready', title: 'Casey is connected', detail: 'Mention @casey in a room it is in, or say hello in a direct message.', action: 'none' };

/** What GET /api/agent-employees/e1/developer says of a Claude Code agent; `over` replaces parts of it. */
function developer(recovery: { state: string; title: string; detail: string; action: string }, over: Record<string, unknown> = {}) {
  const seen = recovery.state === 'ready' ? '2026-12-10T09:05:00Z' : null;
  return {
    management: { owner_only: false, can_manage: true },
    employee: {
      id: 'e1', slug: 'casey', user_id: 'u-casey', name: 'Casey', runtime_kind: 'claude_code', wake_mode: 'polling', is_byoa: true,
      certification_status: seen ? 'mcp_reachable' : 'token_issued', last_mcp_call_at: null, last_heartbeat_at: null,
    },
    certification: null,
    runtime_setup: {
      runtime_kind: 'claude_code', tool_server_name: 'deft', channel_protocol_version: '2', channel_capabilities: [], integration_version: null,
      integration_bundle_url: null, integration_bundle_status: null, integration_bundle_detail: null, mcp_endpoint_url: 'http://127.0.0.1/api/mcp/v1',
      channel_endpoint_url: 'http://127.0.0.1/api/agent-channel/v1', tool_name_style: 'bare', tool_call_names: ['ping_alive'], setup_steps: ['Use a computer'],
      commands: [], config_snippet: null, bridge_script: null, certification_prompt: 'Run the certification', troubleshooting: ['If Claude Code is signed out, sign in again.'],
    },
    onboarding_preflight: null,
    diagnostics: { recent_mcp_calls: [], recent_cooperative_log: [], recent_channel_events: [], activity: [] },
    mcp_endpoint_url: 'http://127.0.0.1/api/mcp/v1', mcp_token_masked: '********', mcp_token: null,
    channel_endpoint_url: 'http://127.0.0.1/api/agent-channel/v1', channel_token_masked: 'dch_ab********', channel_token: null,
    viewer_can_use: true,
    channel: {
      protocol_version: '2',
      connection: seen ? { status: 'connected', runtime_kind: 'claude_code', protocol_version: '2', last_seen_at: seen } : null,
      token: { token_prefix: 'dch_ab', created_at: '2026-12-01T00:00:00Z', last_used_at: seen },
      queue: { pending: 0, delivered: 0, completed: 0, failed: 0, cancelled: 0 },
      metrics: { sample_count: 0, delivery: { p50_ms: null, p95_ms: null }, acknowledgement: { p50_ms: null, p95_ms: null }, completion: { p50_ms: null, p95_ms: null }, oldest_open_age_ms: null },
      recovery,
    },
    ...over,
  };
}

let script: Promise<string> | undefined;
async function page(name: PageName) {
  return `window.__page = ${pages.indexOf(name)};\n${await (script ??= bundle())}`;
}

test('the Developer page says it works as soon as it does, and "Say hello" opens the direct message', async () => {
  let recovery = WAITING;
  const { tab, errors } = await mount(await page('[id]/developer'), { id: 'e1' }, (method, p) =>
    method === 'GET' && p === '/api/agent-employees/e1/developer' ? { body: developer(recovery) } : undefined);
  const note = tab.getByRole('status').filter({ hasText: 'Casey' });
  await note.getByText('Casey is not connected', { exact: true }).waitFor();
  assert.equal(await tab.getByRole('button', { name: 'Say hello' }).count(), 0);

  recovery = WORKS; // The person started it in the other window; nobody reloads this page.
  await note.getByText('Casey is connected', { exact: true }).waitFor();
  assert.doesNotMatch(await tab.locator('#root').innerText(), /Not started yet|Token issued, not connected yet/);
  await tab.getByRole('button', { name: 'Say hello', exact: true }).click();
  await tab.waitForFunction(() => (window as any).__dm !== undefined);
  assert.deepEqual(await tab.evaluate(() => (window as any).__dm), ['u-casey', 'Casey']);
  assert.deepEqual(errors, []);
  await tab.close();
});

test('the Developer page of a Claude Code agent has none of the words of a check it never takes', async () => {
  const { tab, errors } = await mount(await page('[id]/developer'), { id: 'e1' }, () => ({ body: developer(WORKS) }));
  await tab.getByText('Casey is connected', { exact: true }).waitFor();
  const words = await tab.locator('#root').innerText();
  assert.doesNotMatch(words, /certif|hermes|attestation|restart proof|memory probe|never connected|channel test|runtime signal/i);
  assert.match(words, /If something goes wrong/);
  assert.doesNotMatch(words, /claude_code|\/ polling/);
  assert.deepEqual(errors, []);
  await tab.close();

  // A company may put such an agent through the check, running it its own way: then the check stays on its page.
  const checked = developer(WORKS);
  checked.employee.certification_status = 'verified';
  const other = await mount(await page('[id]/developer'), { id: 'e1' }, () => ({ body: checked }));
  await other.tab.getByText('Certification', { exact: true }).first().waitFor();
  await other.tab.close();
});

test('someone the agent does not answer is told so, and is offered no direct message', async () => {
  const only = { ...WORKS, detail: 'It answers only Dana Reyes.' };
  const { tab, errors } = await mount(await page('[id]/developer'), { id: 'e1' }, () => ({ body: developer(only, { viewer_can_use: false }) }));
  await tab.getByText('It answers only Dana Reyes.', { exact: true }).waitFor();
  assert.doesNotMatch(await tab.getByRole('status').filter({ hasText: 'Dana' }).getAttribute('class'), /status-done-bg/);
  assert.doesNotMatch(await tab.locator('#root').innerText(), /Questions\s+\d+ waiting|Channel latency/);
  assert.equal(await tab.getByRole('button', { name: 'Say hello' }).count(), 0);
  assert.deepEqual(errors, []);
  await tab.close();
});

/** Answers the create page: `connection` is what the new agent's page would say. */
function createApi(connection: () => unknown) {
  return (method: string, p: string): Answer => {
    if (method === 'GET' && p === '/api/agent-employees/templates') return { body: [] };
    if (method === 'GET' && p === '/api/agent-employees/e1/developer') return { body: connection() };
    if (method === 'POST' && p === '/api/agent-employees') {
      return { status: 201, body: {
        employee: { id: 'e1', name: 'Casey', slug: 'casey' }, api_key: `deft_${'0f'.repeat(32)}`, channel_key: `deft_ch_${'k'.repeat(43)}`,
        canonical_mcp_url: 'http://127.0.0.1/api/mcp/v1', channel_endpoint_url: 'http://127.0.0.1/api/agent-channel/v1',
      } };
    }
    return undefined;
  };
}

test('only a successful Create refreshes chat members and opens setup after a retry', async () => {
  const create = createApi(() => developer(WAITING));
  let refused = true;
  const { tab, errors } = await mount(await page('create'), {}, (method, path) => {
    if (refused && method === 'POST' && path === '/api/agent-employees') {
      return { status: 409, body: { error: 'Please try again.' } };
    }
    return create(method, path);
  });
  const button = tab.getByRole('button', { name: 'Create', exact: true });
  const setup = tab.getByRole('dialog', { name: 'Start Casey' });
  await button.click();
  await tab.getByRole('alert').filter({ hasText: 'Please try again.' }).waitFor();
  assert.equal(await setup.count(), 0);
  assert.equal(await tab.evaluate(() => (window as any).memberRefreshes), 0);
  refused = false;
  await button.click();
  await setup.waitFor();
  assert.equal(await tab.evaluate(() => (window as any).memberRefreshes), 1);
  assert.deepEqual(errors, []);
});

test('the setup window says it works while it is still open', async () => {
  let recovery = WAITING;
  const { tab, errors } = await mount(await page('create'), {}, createApi(() => developer(recovery)));
  await tab.getByRole('button', { name: 'Create', exact: true }).click();
  const dialog = tab.getByRole('dialog', { name: 'Start Casey' });
  await dialog.getByText('Casey is not connected', { exact: true }).waitFor();
  recovery = WORKS;
  await dialog.getByText('Casey is connected', { exact: true }).waitFor();
  await dialog.getByRole('button', { name: 'Say hello', exact: true }).click();
  await tab.waitForFunction(() => (window as any).__dm !== undefined);
  assert.deepEqual(errors, []);
  await tab.close();
});

test('the Developer page of a removed agent says it was removed, on opening and when a key is asked for', async () => {
  const gone = { status: 404, body: { error: 'This agent was removed from Deft.', code: 'AGENT_REMOVED' } };
  const opened = await mount(await page('[id]/developer'), { id: 'e1' }, () => gone);
  await opened.tab.getByText('This agent was removed from Deft.', { exact: true }).waitFor();
  assert.equal(await opened.tab.getByRole('link', { name: 'Back to agents' }).getAttribute('href'), '/settings/agent-employees');
  assert.doesNotMatch(await opened.tab.locator('#root').innerText(), /HTTP|404/);
  await opened.tab.close();

  // Somebody else removes it while the page is open.
  const { tab, errors } = await mount(await page('[id]/developer'), { id: 'e1' }, (method) => (method === 'GET' ? { body: developer(WAITING) } : gone));
  await tab.getByRole('button', { name: 'Make setup code', exact: true }).click();
  await tab.getByText('This agent was removed from Deft.', { exact: true }).waitFor();
  assert.equal(await tab.getByRole('button', { name: 'Make setup code' }).count(), 0);
  assert.deepEqual(errors, []);
  await tab.close();
});

test('someone who may not connect an agent is told whom to ask, and fills in nothing', async () => {
  const people = [
    { id: 'viewer', name: 'Viewer', kind: 'human', role: 'member' },
    { id: 'u2', name: 'Kofi Mensah', kind: 'human', role: 'admin' }, { id: 'u3', name: 'Robin', kind: 'agent', role: 'admin' },
    { id: 'u1', name: 'Dana Reyes', kind: 'human', role: 'owner' },
  ];
  const { tab, errors } = await mount(await page('create'), {}, (method, p) => (p === '/api/members' ? { body: people } : createApi(() => null)(method, p)), 'member');
  await tab.getByText(/Only owners and admins can connect an agent/).waitFor();
  assert.match(await tab.locator('#root').innerText(), /Ask Dana Reyes or Kofi Mensah\./);
  assert.equal(await tab.getByRole('textbox').count(), 0);
  assert.equal(await tab.getByRole('button', { name: 'Create', exact: true }).count(), 0);
  assert.deepEqual(errors, []);
  await tab.close();

  const alone = await mount(await page('create'), {}, () => undefined, 'member');
  await alone.tab.getByText('Only owners and admins can connect an agent. Ask one of them.', { exact: true }).waitFor();
  await alone.tab.close();
});

test('the steps give the command first and the code after it, as the program asks for them', async () => {
  const { tab, errors } = await mount(await page('create'), {}, createApi(() => developer(WAITING)));
  await tab.getByRole('button', { name: 'Create', exact: true }).click();
  const steps = tab.getByRole('dialog', { name: 'Start Casey' }).getByRole('listitem');
  await steps.nth(1).getByRole('button', { name: 'Copy command', exact: true }).waitFor();
  await steps.nth(2).getByRole('button', { name: 'Copy setup code', exact: true }).waitFor();
  assert.deepEqual(errors, []);
  await tab.close();
});

/** Answers the Access page of an agent of `kind` that Dana Reyes owns, shared as `preset` says. */
function accessApi(kind: string, preset: 'private' | 'team' | 'workspace', over: Record<string, unknown> = {}) {
  return (method: string, p: string): Answer => {
    if (method !== 'GET') return undefined;
    if (p !== '/api/agent-employees/e1') return { body: [] };
    return { body: {
      id: 'e1', name: 'Casey', runtime_kind: kind, disabled_tools: [], space_ids: null, project_ids: null, is_deleted: false,
      heartbeat_overrides: { access_policy: { preset } }, management: { owner_only: false, can_manage: true },
      access_profile: {
        preset, owner_user_id: 'u-dana', owner_name: 'Dana Reyes', allowed_user_ids: [], allowed_team_ids: [], pickup_mode: 'listener',
        legacy_broad_project_access: true, last_verified_at: null, invoke_summary: 'Only the owner', resource_summary: 'All projects and the chats it has joined',
      },
      ...over,
    } };
  };
}

test("the Access page offers no sharing for someone's own Claude, and says why in one line", async () => {
  const { tab, errors } = await mount(await page('[id]/access'), { id: 'e1' }, accessApi('claude_code', 'private'));
  // The rest of the page is there, and only the agent's owner may change it.
  await tab.getByText('Its owner manages this agent. Others can only pause it.', { exact: true }).waitFor();
  assert.equal(await tab.getByRole('button', { name: 'Save', exact: true }).count(), 0);
  const who = tab.getByRole('region', { name: 'Who can use this agent' });
  await who.getByText('Only Dana Reyes can use it, because it runs on Dana Reyes’s own Claude plan.', { exact: true }).waitFor();
  assert.equal(await who.getByRole('radio').count() + await who.getByRole('checkbox').count() + await who.getByRole('button').count(), 0);
  await tab.getByRole('button', { name: /Back to agents/ }).click();
  assert.deepEqual(await tab.evaluate(() => (window as any).__went), ['/settings/agent-employees']);
  assert.deepEqual(errors, []);
  await tab.close();
});

test('an own Codex that was shared before keeps its setting, and the page says whom our program answers', async () => {
  const { tab, errors } = await mount(await page('[id]/access'), { id: 'e1' }, accessApi('codex', 'team'));
  await tab.getByRole('note').getByText(/it answers only Dana Reyes, whatever is chosen here, because it runs on Dana Reyes’s own ChatGPT plan/).waitFor();
  const kept = tab.getByRole('region', { name: 'Who can use this agent' });
  await kept.getByText('Its owner manages this agent. Others can only pause it.', { exact: true }).waitFor();
  assert.equal(await kept.locator('[data-current-preset="team"]').count(), 1);
  assert.deepEqual(errors, []);
  await tab.close();

  const other = await mount(await page('[id]/access'), { id: 'e1' }, accessApi('hermes', 'private'));
  const choices = other.tab.getByRole('region', { name: 'Who can use this agent' }).getByRole('radio');
  await choices.nth(2).waitFor();
  assert.equal(await other.tab.getByRole('note').count(), 0);
  await other.tab.close();
});

test('the Access page of a removed agent says it was removed', async () => {
  const reads: string[] = [];
  const read = accessApi('claude_code', 'private', { is_deleted: true });
  const { tab, errors } = await mount(await page('[id]/access'), { id: 'e1' }, (method, path) => {
    reads.push(path);
    return read(method, path);
  });
  await tab.getByText('This agent was removed from Deft.', { exact: true }).waitFor();
  assert.equal(await tab.getByRole('button', { name: /Save/ }).count(), 0);
  assert.deepEqual(reads.filter((path) => /^\/api\/(members|teams|spaces)$/.test(path)), []);
  assert.deepEqual(errors, []);
  await tab.close();
});

test('the list shows just the answer for this viewer, even beside a recent heartbeat', async () => {
  const cases = [
    ['paused', 'Paused', 'Casey is paused', 'It takes no new work.'],
    ['setup_required', 'Not started', 'Casey is not connected', 'Follow the steps on the Developer page.'],
    ['offline', 'Offline', 'Casey is not running', 'Start it again.'],
    ['signed_out', 'Signed out', 'Claude Code is signed out', 'Sign in again.'],
    ['not_installed', 'Not installed', 'Claude Code is not installed', 'Install Claude Code.'],
    ['posting_only', 'Post messages only', 'Casey only posts messages.', 'It does not answer questions.'],
    ['daily_limit', 'Daily limit reached', 'Casey reached its daily limit', 'It starts again tomorrow.'],
    // A state this page has no words for, from an older server: its text is not shown.
    ['over_budget', 'Status unavailable', 'Casey is over budget', 'Open the Developer page for details.'],
    ['restricted', 'Private', 'Casey is connected', 'It answers only Dana.'],
    ['restricted', 'Private', 'Casey is connected', 'It answers Dana and 1 other person.'],
    ['backlogged', 'Waiting', '1 question is waiting for Casey', 'It answers one question at a time.'],
  ] as const;
  const list = cases.map(([state, , title, detail], i) => ({
    id: `agent-${i}`, name: `Example ${i}`, runtime_kind: 'claude_code', wake_mode: 'polling', is_active: state !== 'paused',
    channel_status: 'connected', last_heartbeat_at: new Date().toISOString(), last_mcp_call_at: new Date().toISOString(),
    program_status: { state, title, detail }, management: { can_manage: true }, max_daily_actions: 20,
    daily_action_count: state === 'daily_limit' ? 20 : 0,
  }));
  const { tab, errors } = await mount(await page('list'), {}, (_, p) => p === '/api/agent-employees' ? { body: list } : undefined);
  await tab.getByText('Example 0', { exact: true }).waitFor();
  for (const [i, [state, label, , detail]] of cases.entries()) {
    const row = tab.locator(`a[href="/settings/agent-employees/agent-${i}/developer"]`);
    assert.equal(await row.getByText(label, { exact: true }).count(), 1, state);
    if (state === 'setup_required' || state === 'offline') assert.match(await row.innerText(), /Open the Developer page/);
    else assert.ok((await row.innerText()).includes(detail), state);
    assert.doesNotMatch(await row.innerText(), /Connected|Never connected|Online|say hello|polling/);
  }
  assert.deepEqual(errors, []);
  await tab.close();
});

test('MCP contact alone never fills in Last seen, and a refused key says who can replace it', async () => {
  const data = developer(WAITING);
  const { tab, errors } = await mount(await page('[id]/developer'), { id: 'e1' }, (method) => method === 'GET'
    ? { body: { ...data, employee: { ...data.employee, last_mcp_call_at: new Date().toISOString() } } }
    : { status: 403, body: { code: 'FORBIDDEN', error: 'Only the owner can manage an agent that is or was an owner or admin' } });
  await tab.getByRole('button', { name: 'Create channel key' }).click();
  await tab.getByRole('alert').waitFor();
  assert.match(await tab.getByRole('alert').innerText(), /Only the (workspace )?owner can/);
  assert.match(await tab.locator('#root').innerText(), /Not started yet/);
  assert.deepEqual(errors, []);
  await tab.close();
});

test('Save access retires the Developer page if somebody removed the agent', async () => {
  const { tab, errors } = await mount(await page('[id]/developer'), { id: 'e1' }, (method) => method === 'PATCH'
    ? { status: 404, body: { code: 'NOT_FOUND', error: 'Agent employee not found' } }
    : { body: developer(WORKS, { document_access: { token: true, read: false, write: false } }) });
  await tab.getByRole('checkbox', { name: 'Can read workspace documents' }).check();
  await tab.getByRole('button', { name: 'Save access' }).click();
  await tab.getByText(/This agent was removed from Deft|Agent employee not found/).waitFor();
  assert.match(await tab.locator('#root').innerText(), /This agent was removed from Deft/);
  assert.equal(await tab.getByRole('button', { name: 'Say hello' }).count(), 0);
  assert.deepEqual(errors, []);
  await tab.close();
});

const listed = {
  id: 'e1', name: 'Casey', runtime_kind: 'claude_code', is_active: true, program_status: WORKS,
  daily_action_count: 32, max_daily_actions: 50, management: { can_manage: true },
  access_profile: { preset: 'workspace', owner_name: 'Dana' },
};

test('access stays accurate for a team and a paused personal program, without private usage', async () => {
  const rows = [
    { ...listed, viewer_can_use: false, program_access: 'team', access_profile: { preset: 'team' },
      program_status: { state: 'restricted', title: 'Casey', detail: 'Ask Dana for access.' } },
    { ...listed, id: 'e2', name: 'Sam', is_active: false, program_access: 'private', viewer_can_use: false,
      program_status: { state: 'paused', title: 'Sam is paused', detail: 'It takes no new work.' } },
  ];
  const { tab } = await mount(await page('list'), {}, () => ({ body: rows }));
  await tab.getByText('Casey', { exact: true }).waitFor();
  const team = tab.locator('a[href$="/e1/developer"]');
  assert.match(await team.innerText(), /Team/);
  assert.match(await team.innerText(), /Ask Dana for access/);
  assert.doesNotMatch(await team.innerText(), /Private|32 of 50/);
  const personal = await tab.locator('a[href$="/e2/developer"]').innerText();
  assert.match(personal, /Private/);
  assert.doesNotMatch(personal, /Workspace|32 of 50/);
});

test('a member sees who to ask for help with an offline agent', async () => {
  const row = { ...listed, management: { can_manage: false }, program_status: {
    state: 'offline', title: 'Casey is not running', detail: 'Start it again with the command on its Developer page.',
  } };
  const { tab } = await mount(await page('list'), {}, () => ({ body: [row] }), 'member');
  await tab.getByText('Casey', { exact: true }).waitFor();
  const words = await tab.locator('#root').innerText();
  assert.match(words, /Ask Dana/);
  assert.doesNotMatch(words, /Developer page/);
  assert.equal(await tab.locator('a[href$="/e1/developer"]').count(), 0);
});

test('a burst of disconnects refreshes the server status once, and none while hidden', async () => {
  let reads = 0;
  const offline = { state: 'offline', title: 'Casey is not running', detail: 'Start it again.' };
  const { tab } = await mount(await page('list'), {}, (_, p) => p === '/api/agent-employees'
    ? { body: [{ ...listed, program_status: ++reads === 1 ? WORKS : offline }] } : undefined, 'admin', true);
  await tab.getByText('Online', { exact: true }).waitFor();
  await tab.evaluate(() => { (window as any).disconnect(); (window as any).disconnect(); });
  await tab.getByText('Offline', { exact: true }).waitFor({ timeout: 3000 });
  await tab.waitForFunction(() => (window as any).checks.size === 1);
  assert.equal(reads, 2);
  await tab.evaluate(() => { (window as any).visible(false); (window as any).disconnect(); });
  assert.equal(await tab.evaluate(() => (window as any).checks.size), 0);
  await tab.evaluate(() => (window as any).visible(true));
  await tab.waitForFunction(() => (window as any).checks.size === 1);
  assert.equal(reads, 3);
});

test('a status request started before Save access cannot undo the save', async () => {
  const data = developer(WORKS, { document_access: { token: true, read: false, write: false } });
  const { tab } = await mount(await page('[id]/developer'), { id: 'e1' }, method => method === 'PATCH'
    ? { body: { document_access: { token: true, read: true, write: false } } }
    : { body: data }, 'admin', true);
  await tab.waitForFunction(() => (window as any).checks.size === 1);
  await tab.evaluate((stale: unknown) => {
    const w = window as any;
    const original = w.fetch;
    w.fetch = (url: string, init: RequestInit) => String(url).endsWith('/developer')
      ? new Promise(resolve => { w.finish = () => resolve(Response.json(stale)); })
      : original(url, init);
    w.tick();
  }, data);
  await tab.waitForFunction(() => !!(window as any).finish);
  const read = tab.getByRole('checkbox', { name: 'Can read workspace documents' });
  await read.check();
  await tab.getByRole('button', { name: 'Save access' }).click();
  await tab.getByText('Document access saved.').waitFor();
  await tab.evaluate(() => (window as any).finish());
  await tab.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  assert.equal(await read.isChecked(), true);
});

for (const name of ['create', '[id]/developer'] as const) {
  test(`a refused status read closes ${name} and hides keys`, async () => {
    const initial = createApi(() => developer(WORKS));
    let reads = 0;
    const { tab } = await mount(await page(name), { id: 'e1' }, (method, path) => {
      if (path.endsWith('/developer') && ++reads > 1) return { status: 403, body: { code: 'FORBIDDEN' } };
      return initial(method, path);
    }, 'admin', true);
    if (name === 'create') await tab.getByRole('button', { name: 'Create', exact: true }).click();
    await tab.getByRole('button', { name: 'Say hello' }).waitFor();
    await tab.waitForFunction(() => (window as any).checks.size === 1);
    await tab.evaluate(() => (window as any).tick());
    await tab.getByText(/access has ended|Trying again/).waitFor();
    const words = await tab.locator('body').innerText();
    assert.match(words, /access has ended/);
    assert.doesNotMatch(words, /Trying again|Copy setup code|Bearer token|endpoint URL|Say hello/);
    assert.equal(await tab.evaluate(() => { (window as any).visible(true); return (window as any).checks.size; }), 0);
    assert.equal(reads, 2);
  });
}

/** Drive only the status timers, leaving the page and its network requests intact. */
async function controlChecks(tab: any) {
  await tab.evaluate(() => {
    const w = window as any;
    const schedule = window.setTimeout.bind(window);
    const cancel = window.clearTimeout.bind(window);
    const checks = new Map<number, () => void>();
    w.setTimeout = (fn: () => void, delay: number, ...rest: unknown[]) => {
      if (delay !== 5000 && delay !== 15000) return schedule(fn, delay, ...rest);
      const id = schedule(() => {}, 60000);
      checks.set(id, fn);
      return id;
    };
    w.clearTimeout = (id: number) => { checks.delete(id); cancel(id); };
    w.checks = checks;
    w.visible = (visible: boolean) => {
      Object.defineProperty(document, 'hidden', { value: !visible, configurable: true });
      document.dispatchEvent(new Event('visibilitychange'));
    };
    w.tick = () => {
      for (const [id, check] of [...checks]) { clearTimeout(id); check(); }
    };
  });
}

test('a hidden setup window sleeps, then checks once on return and cancels a pending check on close', async () => {
  let calls = 0;
  const { tab, errors } = await mount(await page('create'), {}, createApi(() => { calls++; return developer(WAITING); }));
  await tab.getByRole('button', { name: 'Create', exact: true }).waitFor();
  await controlChecks(tab);
  await tab.getByRole('button', { name: 'Create', exact: true }).click();
  await tab.getByText('Casey is not connected', { exact: true }).waitFor();
  await tab.waitForFunction(() => (window as any).checks.size === 1);
  const timers = await tab.evaluate(() => {
    const w = window as any;
    w.visible(false);
    return w.checks.size;
  });
  assert.equal(timers, 0);
  assert.equal(calls, 1);
  await tab.evaluate(() => {
    const w = window as any;
    const original = w.fetch;
    w.pending = [];
    w.fetch = (url: string, init: RequestInit) => {
      if (!String(url).endsWith('/developer')) return original(url, init);
      w.pending.push(init.signal);
      return new Promise((_, reject) => init.signal?.addEventListener('abort', () => reject(init.signal?.reason)));
    };
    w.visible(true);
    w.visible(true);
  });
  await tab.waitForFunction(() => (window as any).pending.length > 0);
  await tab.getByRole('button', { name: 'Done', exact: true }).click();
  await tab.waitForFunction(() => (window as any).pending[0].aborted);
  assert.equal(await tab.evaluate(() => (window as any).pending.length), 1);
  assert.deepEqual(errors, []);
  await tab.close();
});

for (const name of ['create', '[id]/developer'] as const) {
  test(`removal replaces the open ${name} page, with no next check`, async () => {
    const initial = createApi(() => developer(WORKS));
    let reads = 0;
    const { tab, errors } = await mount(await page(name), { id: 'e1' }, (method, path) => {
      if (path.endsWith('/developer') && ++reads > 1) return { status: 404, body: { code: 'AGENT_REMOVED' } };
      return initial(method, path);
    }, 'admin', true);
    if (name === 'create') await tab.getByRole('button', { name: 'Create', exact: true }).click();
    await tab.getByRole('button', { name: 'Say hello' }).waitFor();
    await tab.waitForFunction(() => (window as any).checks.size === 1);
    await tab.evaluate(() => (window as any).tick());
    await tab.waitForFunction(() => document.body.textContent?.includes('This agent was removed') || (window as any).checks.size > 0);
    assert.match(await tab.locator('#root').innerText(), /This agent was removed from Deft/);
    assert.equal(await tab.getByRole('button', { name: /Say hello|Copy setup code/ }).count(), 0);
    assert.equal(await tab.evaluate(() => { (window as any).visible(true); return (window as any).checks.size; }), 0);
    assert.equal(reads, 2);
    assert.deepEqual(errors, []);
    await tab.close();
  });
}

const RECORDS_BOX = 'Can change records in apps';
const RECORDS_NOTE = 'Only in apps that are set to Read and write for agents. Its trust level decides what waits for approval.';
const COMMENT_NOTE = 'When read access is off, comments that mention the agent arrive without the document title or quoted passage.';

test('Connect an agent offers the right to change records in apps, off at first', async () => {
  const { tab, errors } = await mount(await page('create'), {}, createApi(() => developer(WAITING)));
  const sent: any[] = [];
  tab.on('request', (request: any) => { if (request.method() === 'POST') sent.push(request.postDataJSON()); });
  const box = tab.getByRole('checkbox', { name: RECORDS_BOX });
  assert.equal(await box.isChecked(), false);
  await tab.getByText(RECORDS_NOTE).waitFor();
  assert.ok((await tab.locator('#root').innerText()).includes(COMMENT_NOTE));
  await box.check();
  await tab.getByRole('button', { name: 'Create', exact: true }).click();
  await tab.getByRole('dialog', { name: 'Start Casey' }).waitFor();
  assert.deepEqual(sent.map((body) => body.mcp_resource_scopes), [['write:modules']]);
  assert.deepEqual(errors, []);
});

test('the Developer page saves that right on the key in use, and a new key says what it kept', async () => {
  let saved = { document_access: { token: true, read: true, write: false }, change_app_records: false };
  const { tab, errors } = await mount(await page('[id]/developer'), { id: 'e1' }, (method, path) => {
    if (method === 'PATCH') { saved = { ...saved, change_app_records: true }; return { body: saved }; }
    if (path.endsWith('/regenerate-token')) return { body: { api_key: 'deft_new_key', mcp_endpoint_url: 'http://127.0.0.1/api/mcp/v1', mcp_scopes: ['read:modules', 'read:workspace', 'write:modules'] } };
    return { body: developer(WORKS, saved) };
  });
  const sent: Array<[string, any]> = [];
  tab.on('request', (request: any) => { if (request.method() !== 'GET') sent.push([request.method(), request.postDataJSON()]); });
  const box = tab.getByRole('checkbox', { name: RECORDS_BOX });
  assert.equal(await box.isChecked(), false);
  await tab.getByText(RECORDS_NOTE).waitFor();
  await tab.getByText(/A new token keeps every right the agent has\./).waitFor();
  await box.check();
  await tab.getByRole('button', { name: 'Save access' }).click();
  await tab.getByText('Access saved.', { exact: true }).waitFor();
  assert.equal(await box.isChecked(), true);
  await tab.getByRole('button', { name: /^(Create connection key|Regenerate)$/ }).first().click();
  const confirm = tab.getByRole('dialog').getByRole('button', { name: 'Make new key' });
  await Promise.race([confirm.waitFor(), tab.getByText('deft_new_key', { exact: true }).waitFor()]);
  if (await confirm.isVisible()) await confirm.click();
  await tab.getByText('deft_new_key', { exact: true }).waitFor();
  assert.equal(await box.isChecked(), true, 'the new key can still change records');
  assert.deepEqual(sent, [['PATCH', { change_app_records: true }], ['POST', { keep_access: true }]]);
  assert.deepEqual(errors, []);
});

test('the Developer page sends only the boxes that the person changed, also when somebody else changed another meanwhile', async () => {
  let saved = { document_access: { token: true, read: true, write: true }, change_app_records: false };
  const { tab, errors } = await mount(await page('[id]/developer'), { id: 'e1' }, (method) => {
    if (method === 'PATCH') { saved = { document_access: { token: true, read: false, write: false }, change_app_records: true }; return { body: saved }; }
    return { body: developer(WORKS, saved) };
  });
  const sent: any[] = [];
  tab.on('request', (request: any) => { if (request.method() === 'PATCH') sent.push(request.postDataJSON()); });
  const box = (name: string) => tab.getByRole('checkbox', { name });
  const save = tab.getByRole('button', { name: 'Save access' });
  const [read, write] = [box('Can read workspace documents'), box('Can edit workspace documents')];
  // Changed and changed back is not changed.
  await write.uncheck();
  assert.ok((await tab.locator('#root').innerText()).includes(COMMENT_NOTE));
  await write.check();
  assert.equal(await save.isDisabled(), true);
  await box(RECORDS_BOX).check();
  await save.click();
  await tab.getByText('Access saved.', { exact: true }).waitFor();
  // The answer says what the keys hold now: the documents that were taken away stay away.
  assert.deepEqual([await read.isChecked(), await write.isChecked(), await box(RECORDS_BOX).isChecked()], [false, false, true]);
  // Edit ticks read with it: both boxes changed.
  await write.check();
  await save.click();
  await tab.getByText('Document access saved.', { exact: true }).waitFor();
  assert.deepEqual(sent, [{ change_app_records: true }, { read: true, write: true }]);
  assert.deepEqual(errors, []);
});

test('a member’s own Claude or Codex, which works with no app, is not offered that right', async () => {
  const data = developer(WORKS, { document_access: { token: true, read: false, write: false }, change_app_records: false });
  const { tab } = await mount(await page('[id]/developer'), { id: 'e1' }, () => ({ body: { ...data, employee: { ...data.employee, can_have_schedules: false } } }));
  await tab.getByRole('checkbox', { name: 'Can read workspace documents' }).waitFor();
  assert.equal(await tab.getByRole('checkbox', { name: RECORDS_BOX }).count(), 0);
});
