import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { agentSetupCode } from '../lib/agent-bridge-setup';

// Screen fixes, batch 1 (170), mounted in Chromium: the real pages inside the real AuthProvider, the network replaced.
// - An agent's Developer page: a key the agent never used is made with words for a first connection; replacing one
//   it has used asks first and says the current key stops working at once, and Cancel sends nothing.
// - The agent list links every agent its viewer may manage to its usage page and marks one at its daily limit; the
//   usage page asks before it resets today's count, and Cancel sends nothing.
// - The import dialog says what a timed-out import means, keeps the file and lets the person try again.
// The owner-only rule is held here too: an admin who is not the owner gets none of these controls for an agent that is
// or was an owner or admin. Made-up names only.
const web = fileURLToPath(new URL('../..', import.meta.url));
const require = createRequire(path.join(web, 'package.json'));
const { chromium } = require('playwright');
const { build } = require('esbuild');

const NEXT_STUBS: Record<string, string> = {
  'next/navigation': 'export const usePathname = () => window.location.pathname; export const useParams = () => window.__params ?? {}; export const useSearchParams = () => new URLSearchParams(window.location.search); export const useRouter = () => ({ push() {}, replace() {}, refresh() {}, back() {}, prefetch() {} }); export const redirect = () => {};',
  'next/link': "import { createElement } from 'react'; export default function Link({ href, children, prefetch, ...rest }) { return createElement('a', { href, ...rest }, children); }",
  'next/image': "import { createElement } from 'react'; export default function Image({ priority, ...rest }) { return createElement('img', rest); }",
};

const token = (claims: Record<string, string>) => `header.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.signature`;

/** `render` is the expression the page is mounted with; `Page` is the module imported from `entry`. */
async function bundle(entry: string, render = 'createElement(Page.default)'): Promise<string> {
  const out = await build({
    stdin: {
      contents: `import { createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { SWRConfig } from 'swr';
import * as Page from ${JSON.stringify(path.join(web, entry))};
import { AuthProvider } from ${JSON.stringify(path.join(web, 'src/lib/auth-context.tsx'))};
createRoot(document.getElementById('root')).render(createElement(SWRConfig, { value: { dedupingInterval: 0, provider: () => new Map() } }, createElement(AuthProvider, null, ${render})));`,
      resolveDir: web,
      loader: 'tsx',
    },
    bundle: true, write: false, platform: 'browser', format: 'iife', jsx: 'automatic', logLevel: 'silent',
    banner: { js: 'var process = { env: {} };' },
    alias: { '@': path.join(web, 'src') },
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

type Viewer = 'admin' | 'owner';
type Answer = { status?: number; body: unknown } | undefined;
type Sent = { method: string; path: string; body: unknown };

let browser: any;
before(async () => {
  browser = await chromium.launch({ headless: true, ...(process.env.DEFT_TEST_BROWSER_EXECUTABLE ? { executablePath: process.env.DEFT_TEST_BROWSER_EXECUTABLE } : {}) });
});
after(async () => { await browser?.close(); });

/** Mounts `script`; `api` answers each request (undefined aborts it). Every write the page sends is kept in `sent`. */
async function mount(script: string, viewer: Viewer, params: Record<string, string>, api: (method: string, pathname: string) => Answer | Promise<Answer>) {
  const tab = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  tab.setDefaultTimeout(8000);
  const errors: string[] = [];
  tab.on('pageerror', (error: Error) => errors.push(error.message));
  const sent: Sent[] = [];
  await tab.route('**/*', async (route: any) => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.origin !== 'http://127.0.0.1') return route.abort();
    if (url.pathname === '/page') return route.fulfill({ contentType: 'text/html', body: '<div id="root"></div>' });
    if (url.pathname === '/api/auth/me') {
      return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ user: { id: 'viewer', name: 'Viewer', email: 'v@example.test', timezone: 'UTC', role: viewer }, org: { id: 'org', name: 'Org', slug: 'org' } }) });
    }
    if (request.method() !== 'GET') {
      let body: unknown = null;
      try { body = request.postDataJSON(); } catch { body = '(binary)'; }
      sent.push({ method: request.method(), path: url.pathname, body });
    }
    const answer = await api(request.method(), url.pathname);
    if (answer === undefined) return route.abort();
    return route.fulfill({ status: answer.status ?? 200, contentType: 'application/json', body: JSON.stringify(answer.body) });
  });
  await tab.goto('http://127.0.0.1/page');
  await tab.evaluate(({ access, p }: { access: string; p: Record<string, string> }) => {
    localStorage.setItem('deft-access-token', access);
    localStorage.setItem('deft-refresh-token', access);
    (window as any).__params = p;
  }, { access: token({ id: 'viewer', org_id: 'org', sid: 'session', jti: 'v1' }), p: params });
  await tab.addScriptTag({ content: script });
  return { tab, sent, errors };
}

const management = (viewer: Viewer, ownerOnly: boolean) => ({ owner_only: ownerOnly, can_manage: viewer === 'owner' || !ownerOnly });

// ── U1: the Developer page's key buttons ─────────────────────────────────────────────────────────────────────────

function developer(viewer: Viewer, { ownerOnly = false, connected = false, employee = {} as Record<string, unknown>, recovery = 'none' } = {}) {
  return {
    management: management(viewer, ownerOnly),
    employee: {
      id: 'e1', slug: 'harbor', name: 'Harbor', runtime_kind: 'custom', certification_status: connected ? 'mcp_reachable' : 'token_issued', is_byoa: true,
      last_mcp_call_at: connected ? '2026-12-10T09:00:00Z' : null, last_heartbeat_at: connected ? '2026-12-10T09:05:00Z' : null, ...employee,
    },
    certification: null,
    runtime_setup: {
      runtime_kind: 'custom', tool_server_name: null, channel_protocol_version: '1', channel_capabilities: [], integration_version: null,
      integration_bundle_url: null, integration_bundle_status: null, integration_bundle_detail: null, mcp_endpoint_url: 'http://127.0.0.1/mcp',
      channel_endpoint_url: 'http://127.0.0.1/channel', tool_name_style: 'bare', tool_call_names: [], setup_steps: [], commands: [],
      config_snippet: null, bridge_script: null, certification_prompt: '', troubleshooting: [],
    },
    onboarding_preflight: null,
    diagnostics: { recent_mcp_calls: [], recent_cooperative_log: [], recent_channel_events: [], activity: [] },
    mcp_endpoint_url: 'http://127.0.0.1/mcp', mcp_token_masked: '********', mcp_token: null,
    channel_endpoint_url: 'http://127.0.0.1/channel', channel_token_masked: 'dch_ab********', channel_token: null,
    channel: {
      protocol_version: '1',
      connection: connected ? { status: 'connected', runtime_kind: 'custom', protocol_version: '1', last_seen_at: '2026-12-10T09:05:00Z' } : null,
      token: { token_prefix: 'dch_ab', created_at: '2026-12-01T00:00:00Z', last_used_at: connected ? '2026-12-10T09:05:00Z' : null },
      queue: { pending: 0, delivered: 0, completed: 0, failed: 0, cancelled: 0 },
      metrics: { sample_count: 0, delivery: { p50_ms: null, p95_ms: null }, acknowledgement: { p50_ms: null, p95_ms: null }, completion: { p50_ms: null, p95_ms: null }, oldest_open_age_ms: null },
      recovery: recovery === 'none'
        ? { state: 'ready', title: 'Ready', detail: 'The channel is ready.', action: 'none' }
        : { state: 'setup_required', title: 'The channel needs a new token', detail: 'Make a new channel token.', action: recovery },
    },
  };
}

const REFUSED = 'You are no longer an admin of this workspace.';
const NEW_KEY = { api_key: 'deft_new_key_for_test', mcp_endpoint_url: 'http://127.0.0.1/mcp', mcp_scopes: [], employee: { id: 'e1', slug: 'harbor' } };
const NEW_CHANNEL_KEY = { channel_key: 'dch_new_key_for_test', channel_endpoint_url: 'http://127.0.0.1/channel', channel_token_prefix: 'dch_nw', employee: { id: 'e1', slug: 'harbor' } };

function developerApi(payload: unknown, { refuse = false } = {}) {
  return (method: string, p: string): Answer => {
    if (method === 'GET' && p === '/api/agent-employees/e1/developer') return { body: payload };
    if (method === 'POST' && p === '/api/agent-employees/e1/regenerate-token') return refuse ? { status: 403, body: { error: REFUSED, code: 'FORBIDDEN' } } : { body: NEW_KEY };
    if (method === 'POST' && p === '/api/agent-employees/e1/regenerate-channel-token') return { body: NEW_CHANNEL_KEY };
    return undefined;
  };
}

let developerScript = '';
const developerPage = async () => (developerScript ||= await bundle('src/app/(app)/settings/agent-employees/[id]/developer/page.tsx'));

test('U1: an agent that never connected is offered a key for its first connection, made without a question', async () => {
  const { tab, sent, errors } = await mount(await developerPage(), 'admin', { id: 'e1' }, developerApi(developer('admin')));
  const mcp = tab.getByRole('button', { name: 'Create connection key', exact: true });
  const channel = tab.getByRole('button', { name: 'Create channel key', exact: true });
  await mcp.waitFor();
  assert.equal(await channel.count(), 1, 'the channel key is offered for a first connection too');
  assert.equal(await tab.getByRole('button', { name: 'Regenerate' }).count(), 0, 'no “Regenerate” for a key never used');
  await mcp.click();
  await tab.getByText('deft_new_key_for_test', { exact: true }).waitFor();
  assert.equal(await tab.getByRole('dialog').count(), 0, 'nothing to confirm: no connection is cut');
  assert.deepEqual(sent.map((s) => s.path), ['/api/agent-employees/e1/regenerate-token']);
  assert.deepEqual(errors, []);
  await tab.close();
});

test('An @claude agent is started from here: a setup code of two new keys, one command, and a question before the old code stops', async () => {
  const payload = developer('admin', { connected: true, employee: { runtime_kind: 'claude_code', slug: 'claude', name: 'Claude' } });
  payload.mcp_endpoint_url = 'http://127.0.0.1/api/mcp/v1';
  payload.channel_endpoint_url = 'http://127.0.0.1/api/agent-channel/v1';
  const keys = { mcp: `deft_${'0f'.repeat(32)}`, channel: `deft_ch_${'k'.repeat(43)}` };
  const { tab, sent, errors } = await mount(await developerPage(), 'admin', { id: 'e1' }, (method, p) => {
    if (method === 'GET') return { body: payload };
    if (p.endsWith('/regenerate-token')) return { body: { ...NEW_KEY, api_key: keys.mcp, mcp_endpoint_url: payload.mcp_endpoint_url } };
    if (p.endsWith('/regenerate-channel-token')) return { body: { ...NEW_CHANNEL_KEY, channel_key: keys.channel, channel_endpoint_url: payload.channel_endpoint_url } };
    return undefined;
  });
  await tab.evaluate("Object.defineProperty(navigator, 'clipboard', { value: { writeText: async (text) => { window.__copied = text; } } })");
  await tab.getByRole('heading', { name: 'Start Claude on your computer' }).waitFor();
  // Both systems' commands are one press away, whichever computer this is.
  await tab.getByRole('tab', { name: 'Mac or Linux' }).click();
  await tab.getByText('npx -y http://127.0.0.1/downloads/deft-agent-bridge-1.2.3.tgz --claude-code --agent claude@127.0.0.1', { exact: true }).waitFor();
  await tab.getByRole('tab', { name: 'Windows' }).click();
  await tab.getByText('npx.cmd -y http://127.0.0.1/downloads/deft-agent-bridge-1.2.3.tgz --claude-code --agent claude@127.0.0.1', { exact: true }).waitFor();
  assert.equal(await tab.getByRole('button', { name: 'Copy setup code' }).count(), 0, 'Deft does not keep the keys, so there is no code to copy yet');

  await tab.getByRole('button', { name: 'Make a new setup code', exact: true }).click();
  const question = tab.getByRole('dialog');
  await question.getByText(/The code Claude uses now stops working at once/).waitFor();
  assert.deepEqual(sent, [] as Sent[], 'nothing happens before the answer');
  await question.getByRole('button', { name: 'Make new code', exact: true }).click();
  const copyCode = tab.getByRole('button', { name: 'Copy setup code', exact: true });
  await copyCode.waitFor();
  assert.deepEqual(sent.map((s) => s.path), ['/api/agent-employees/e1/regenerate-token', '/api/agent-employees/e1/regenerate-channel-token']);
  await tab.waitForFunction(() => document.activeElement?.textContent === 'Copy setup code');
  await copyCode.click();
  assert.equal(await tab.evaluate(() => (window as any).__copied), agentSetupCode({
    kind: 'claude_code', name: 'Claude', slug: 'claude', mcpUrl: payload.mcp_endpoint_url, channelUrl: payload.channel_endpoint_url,
  }, keys));
  assert.deepEqual(errors, []);
  await tab.close();
});

test('U1: replacing a key the agent has used asks first, says it stops working at once, and Cancel sends nothing', async () => {
  const { tab, sent, errors } = await mount(await developerPage(), 'admin', { id: 'e1' }, developerApi(developer('admin', { connected: true })));
  const regenerate = tab.getByRole('button', { name: 'Regenerate', exact: true });
  await regenerate.first().waitFor();
  assert.equal(await regenerate.count(), 2, 'both keys say Regenerate once the agent has connected');
  assert.equal(await tab.getByRole('button', { name: /Create (connection|channel) key/ }).count(), 0);

  // The connection key: Cancel.
  await regenerate.first().click();
  const dialog = tab.getByRole('dialog');
  await dialog.waitFor();
  assert.match(await dialog.textContent(), /Make a new connection key\?/);
  assert.match(await dialog.textContent(), /stops working at once/);
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  await dialog.waitFor({ state: 'detached' });
  await tab.waitForTimeout(200);
  assert.deepEqual(sent, [] as Sent[], 'Cancel sends nothing');
  assert.equal(await tab.getByText('deft_new_key_for_test', { exact: true }).count(), 0, 'and the key shown is unchanged');
  assert.equal(await regenerate.first().evaluate((element: Element) => element === document.activeElement), true, 'after Cancel, focus is back on the button');

  // The channel key: Cancel, then confirm.
  await regenerate.nth(1).click();
  await dialog.waitFor();
  assert.match(await dialog.textContent(), /Make a new channel key\?[^]*stops working at once/);
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  await dialog.waitFor({ state: 'detached' });
  assert.deepEqual(sent, [] as Sent[], 'Cancel sends nothing for the channel key either');
  await regenerate.nth(1).click();
  await dialog.getByRole('button', { name: 'Make new key' }).click();
  await tab.getByText('dch_new_key_for_test', { exact: true }).waitFor();
  assert.deepEqual(sent.map((s) => s.path), ['/api/agent-employees/e1/regenerate-channel-token'], 'confirmed: one request');
  // Made: focus is on its Copy, the next thing to do, not lost with the dialog's disabled button.
  await tab.waitForFunction(() => document.activeElement?.textContent?.trim() === 'Copy');
  await tab.evaluate(() => document.activeElement!.setAttribute('data-focused-before', ''));

  // The connection key: confirm.
  await regenerate.first().click();
  await dialog.getByRole('button', { name: 'Make new key' }).click();
  await tab.getByText('deft_new_key_for_test', { exact: true }).waitFor();
  assert.deepEqual(sent.map((s) => s.path), ['/api/agent-employees/e1/regenerate-channel-token', '/api/agent-employees/e1/regenerate-token']);
  await tab.waitForFunction(() => document.activeElement?.textContent?.trim() === 'Copy' && !document.activeElement.hasAttribute('data-focused-before'));
  assert.deepEqual(sent[1]!.body, { keep_document_access: true }, 'the request is the one the page always sent');
  assert.deepEqual(errors, []);
  await tab.close();
});

test('U1: a refused new key leaves focus on its button, with the reason said', async () => {
  const { tab, sent, errors } = await mount(await developerPage(), 'admin', { id: 'e1' }, developerApi(developer('admin', { connected: true }), { refuse: true }));
  const regenerate = tab.getByRole('button', { name: 'Regenerate', exact: true }).first();
  await regenerate.click();
  await tab.getByRole('dialog').getByRole('button', { name: 'Make new key' }).click();
  await tab.getByRole('alert').filter({ hasText: REFUSED }).waitFor();
  assert.deepEqual(sent.map((s) => s.path), ['/api/agent-employees/e1/regenerate-token']);
  await tab.waitForFunction(() => document.activeElement?.textContent?.trim() === 'Regenerate');
  assert.equal(await regenerate.evaluate((element: Element) => element === document.activeElement), true, 'focus is on the button that was pressed');
  assert.deepEqual(errors, []);
  await tab.close();
});

test('U1: only a call over MCP makes the connection key "used": a heartbeat alone does not, and the status line agrees', async () => {
  // Deft's own heartbeat window, and no call from the agent: a first key, made at once, and "Never connected".
  const beat = await mount(await developerPage(), 'admin', { id: 'e1' }, developerApi(developer('admin', { employee: { last_heartbeat_at: '2026-12-10T09:05:00Z', last_mcp_call_at: null } })));
  const create = beat.tab.getByRole('button', { name: 'Create connection key', exact: true });
  await create.waitFor();
  assert.equal(await beat.tab.getByText('Never connected').count() > 0, true, 'the status line says it never connected');
  assert.equal(await beat.tab.getByText(/Last (call|ping)/).count(), 0);
  await create.click();
  await beat.tab.getByText('deft_new_key_for_test', { exact: true }).waitFor();
  assert.equal(await beat.tab.getByRole('dialog').count(), 0, 'no question');
  assert.deepEqual(beat.sent.map((s) => s.path), ['/api/agent-employees/e1/regenerate-token']);
  assert.deepEqual(beat.errors, []);
  await beat.tab.close();

  // A call over MCP, and no heartbeat: the key is in use, so replacing it asks; the status line says when it called.
  const call = await mount(await developerPage(), 'admin', { id: 'e1' }, developerApi(developer('admin', { employee: { last_heartbeat_at: null, last_mcp_call_at: '2026-12-10T09:00:00Z' } })));
  await call.tab.getByText(/Last call /).first().waitFor();
  assert.equal(await call.tab.getByText('Never connected').count(), 0);
  const regenerate = call.tab.getByRole('button', { name: 'Regenerate', exact: true });
  assert.equal(await regenerate.count(), 1, 'the connection key says Regenerate');
  assert.equal(await call.tab.getByRole('button', { name: 'Create channel key', exact: true }).count(), 1, 'the unused channel key does not');
  await regenerate.click();
  await call.tab.getByRole('dialog').waitFor();
  await call.tab.getByRole('dialog').getByRole('button', { name: 'Cancel' }).click();
  await call.tab.waitForTimeout(200);
  assert.deepEqual(call.sent, [] as Sent[], 'Cancel sends nothing');
  assert.deepEqual(call.errors, []);
  await call.tab.close();
});

test('U1: a key made earlier in this visit counts as used: the second one asks first, without a reload, and Cancel sends nothing', async () => {
  const { tab, sent, errors } = await mount(await developerPage(), 'admin', { id: 'e1' }, developerApi(developer('admin')));
  await tab.getByRole('button', { name: 'Create connection key', exact: true }).click();
  await tab.getByText('deft_new_key_for_test', { exact: true }).waitFor();
  assert.equal(sent.length, 1, 'the first is made at once');
  const again = tab.getByRole('button', { name: 'Regenerate', exact: true });
  assert.equal(await again.count(), 1, 'now it says Regenerate');
  await again.click();
  const dialog = tab.getByRole('dialog');
  await dialog.waitFor();
  assert.match(await dialog.textContent(), /stops working at once/);
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  await dialog.waitFor({ state: 'detached' });
  await tab.waitForTimeout(200);
  assert.equal(sent.length, 1, 'Cancel sends nothing');
  await again.click();
  await dialog.getByRole('button', { name: 'Make new key' }).click();
  await tab.waitForFunction(() => document.activeElement?.textContent?.trim() === 'Copy');
  assert.equal(sent.length, 2, 'confirmed: one more');
  assert.deepEqual(errors, []);
  await tab.close();
});

test('U1: the recovery banner\'s "Generate token" goes through the same question for a channel key in use', async () => {
  const { tab, sent, errors } = await mount(await developerPage(), 'admin', { id: 'e1' }, developerApi(developer('admin', { connected: true, recovery: 'regenerate_channel_token' })));
  const generate = tab.getByRole('button', { name: 'Generate token', exact: true });
  await generate.click();
  const dialog = tab.getByRole('dialog');
  await dialog.waitFor();
  assert.match(await dialog.textContent(), /Make a new channel key\?[^]*stops working at once/);
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  await dialog.waitFor({ state: 'detached' });
  await tab.waitForTimeout(200);
  assert.deepEqual(sent, [] as Sent[], 'Cancel sends nothing');
  await generate.click();
  await dialog.getByRole('button', { name: 'Make new key' }).click();
  await tab.getByText('dch_new_key_for_test', { exact: true }).waitFor();
  assert.deepEqual(sent.map((s) => s.path), ['/api/agent-employees/e1/regenerate-channel-token'], 'confirmed: one request');
  assert.deepEqual(errors, []);
  await tab.close();
});

// Round 3 (H): focus after a new key or a reset goes back only while it is still where the question left it, and to
// the button that asked, by what the request came to.

/** An answer held back until the test lets it go: a slow server. */
function held() {
  let go: () => void = () => {};
  const gate = new Promise<void>((done) => { go = done; });
  return { gate, go: () => go() };
}

test('H: a new key that lands late leaves focus where the person has gone meanwhile: another control, or another question', async () => {
  const slow = held();
  const base = developerApi(developer('admin', { connected: true }));
  const { tab, sent, errors } = await mount(await developerPage(), 'admin', { id: 'e1' }, async (method, p) => {
    if (method === 'POST' && p === '/api/agent-employees/e1/regenerate-token') await slow.gate;
    return base(method, p);
  });
  const regenerate = tab.getByRole('button', { name: 'Regenerate', exact: true });
  await regenerate.first().click();
  await tab.getByRole('dialog').getByRole('button', { name: 'Make new key' }).click();
  await tab.getByRole('dialog').waitFor({ state: 'detached' });
  await tab.waitForFunction(() => document.querySelectorAll('[role="dialog"]').length === 0);
  // While it is on its way, the person goes on: to the page's Back button.
  const back = tab.getByRole('button', { name: '← Back to agents' });
  await back.focus();
  slow.go();
  await tab.getByText('deft_new_key_for_test', { exact: true }).waitFor();
  await tab.waitForTimeout(300);
  assert.equal(await back.evaluate((element: Element) => element === document.activeElement), true, 'focus stays on the control they went to');

  // Again, and this time they open the channel key's question meanwhile: focus stays in that question.
  const slower = held();
  slow.gate = slower.gate;
  await regenerate.first().click();
  await tab.getByRole('dialog').getByRole('button', { name: 'Make new key' }).click();
  await tab.waitForFunction(() => document.querySelectorAll('[role="dialog"]').length === 0);
  await regenerate.nth(1).click();
  const question = tab.getByRole('dialog');
  await question.waitFor();
  await tab.waitForFunction(() => Boolean(document.activeElement?.closest('[role="dialog"]')));
  slower.go();
  // The second key has landed once its button is no longer busy.
  await tab.waitForFunction((button: HTMLButtonElement) => !button.disabled, await regenerate.first().elementHandle());
  await tab.waitForTimeout(400);
  assert.equal(await tab.evaluate(() => Boolean(document.activeElement?.closest('[role="dialog"]'))), true, 'focus stays in the question they opened');
  await question.getByRole('button', { name: 'Cancel' }).click();
  assert.equal(sent.filter((s) => s.path.endsWith('/regenerate-token')).length, 2);
  assert.deepEqual(errors, []);
  await tab.close();
});

test('H: a second new key that is refused puts focus on the button that asked, not on the first key\'s Copy', async () => {
  let calls = 0;
  const base = developerApi(developer('admin', { connected: true }));
  const { tab, errors } = await mount(await developerPage(), 'admin', { id: 'e1' }, (method, p) => {
    if (method === 'POST' && p === '/api/agent-employees/e1/regenerate-token') {
      calls += 1;
      if (calls > 1) return { status: 403, body: { error: REFUSED, code: 'FORBIDDEN' } };
    }
    return base(method, p);
  });
  const regenerate = tab.getByRole('button', { name: 'Regenerate', exact: true }).first();
  await regenerate.click();
  await tab.getByRole('dialog').getByRole('button', { name: 'Make new key' }).click();
  await tab.getByText('deft_new_key_for_test', { exact: true }).waitFor();
  await tab.waitForFunction(() => document.activeElement?.textContent?.trim() === 'Copy');
  // The first key's Copy is still there; the second is refused.
  await regenerate.click();
  await tab.getByRole('dialog').getByRole('button', { name: 'Make new key' }).click();
  await tab.getByRole('alert').filter({ hasText: REFUSED }).waitFor();
  await tab.waitForFunction(() => document.activeElement !== document.body && !document.activeElement?.closest('[role="dialog"]'));
  await tab.waitForTimeout(200);
  const focused = await tab.evaluate(() => document.activeElement!.textContent!.trim());
  assert.equal(focused, 'Regenerate', 'focus is on the button that asked');
  assert.deepEqual(errors, []);
  await tab.close();
});

test('H: Cancel on the recovery banner\'s question puts focus back on the banner\'s "Generate token"', async () => {
  const { tab, sent, errors } = await mount(await developerPage(), 'admin', { id: 'e1' }, developerApi(developer('admin', { connected: true, recovery: 'regenerate_channel_token' })));
  const generate = tab.getByRole('button', { name: 'Generate token', exact: true });
  await generate.click();
  const dialog = tab.getByRole('dialog');
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  await dialog.waitFor({ state: 'detached' });
  await tab.waitForTimeout(200);
  assert.deepEqual(sent, [] as Sent[]);
  assert.equal(await generate.evaluate((element: Element) => element === document.activeElement), true, 'focus is on the banner\'s button, not the channel key\'s');
  assert.deepEqual(errors, []);
  await tab.close();
});

test('U1: the owner-only rule is unchanged: an admin gets the note and disabled key buttons, the owner gets them enabled', async () => {
  for (const connected of [false, true]) {
    for (const viewer of ['admin', 'owner'] as const) {
      const { tab, sent, errors } = await mount(await developerPage(), viewer, { id: 'e1' }, developerApi(developer(viewer, { ownerOnly: true, connected })));
      const keys = tab.getByRole('button', { name: connected ? /^Regenerate$/ : /^Create (connection|channel) key$/ });
      await keys.first().waitFor();
      assert.equal(await keys.count(), 2);
      const locked = viewer === 'admin';
      for (let i = 0; i < 2; i += 1) assert.equal(await keys.nth(i).isDisabled(), locked, `${viewer}, connected ${connected}: key button ${i}`);
      assert.equal(await tab.getByRole('note').filter({ hasText: 'Only the workspace owner can manage this agent' }).count(), locked ? 1 : 0, `${viewer}: owner-only note`);
      if (locked) {
        await keys.first().click({ force: true });
        await tab.waitForTimeout(150);
        assert.equal(await tab.getByRole('dialog').count(), 0, 'a disabled button opens nothing');
        assert.deepEqual(sent, [] as Sent[], 'and sends nothing');
      }
      assert.deepEqual(errors, []);
      await tab.close();
    }
  }
});

// ── F-cap-2: the agent list, the usage page and the reset ─────────────────────────────────────────────────────────

function agent(id: string, name: string, viewer: Viewer, patch: Record<string, unknown> = {}, ownerOnly = false) {
  return {
    id, user_id: `user-${id}`, name, slug: id, role: 'project_manager', is_active: true, is_byoa: true, trust_level: 'standard',
    max_daily_actions: 40, daily_action_count: 3, avatar_url: null, created_at: '2026-11-01T00:00:00Z', last_heartbeat_at: null,
    last_mcp_call_at: null, last_work_outcome_at: null, byoa_model_info: null, heartbeat_enabled: false, heartbeat_interval_min: 30,
    runtime_kind: 'custom', wake_mode: 'poll', certification_status: 'token_issued', unhealthy: false, unhealthy_reason: null,
    management: management(viewer, ownerOnly), ...patch,
  };
}

test('F-cap-2: every agent row its viewer may manage links to its usage page, and one at its daily limit says so', async () => {
  const fleet = await bundle('src/app/(app)/settings/agent-employees/page.tsx');
  for (const viewer of ['admin', 'owner'] as const) {
    const list = [
      agent('capped', 'Capped Agent', viewer, { daily_action_count: 40 }),
      agent('below', 'Below Agent', viewer, { daily_action_count: 39 }),
      agent('stopped', 'Stopped Agent', viewer, { unhealthy: true, unhealthy_reason: 'loop detected' }),
      agent('owners', 'Owners Agent', viewer, { daily_action_count: 40 }, true),
    ];
    const { tab, errors } = await mount(fleet, viewer, {}, (method, p) => (method === 'GET' && p === '/api/agent-employees' ? { body: list } : undefined));
    await tab.getByText('Below Agent').first().waitFor();
    const row = (name: string) => tab.locator('.deft-soft-card').filter({ has: tab.getByText(name, { exact: true }) });
    for (const [id, name] of [['capped', 'Capped Agent'], ['below', 'Below Agent']] as const) {
      const usage = tab.getByRole('link', { name: `Usage for ${name}` });
      assert.ok(await usage.isVisible(), `${viewer}: a visible way to ${name}'s usage`);
      assert.equal(await usage.getAttribute('href'), `/settings/agent-employees/${id}/heartbeats`);
      assert.equal(await usage.textContent(), 'Usage');
    }
    // A stopped agent keeps its recovery link, to the same page.
    assert.equal(await tab.getByRole('link', { name: 'Recovery options for Stopped Agent' }).getAttribute('href'), '/settings/agent-employees/stopped/heartbeats');
    // An agent that is or was an admin: the owner's alone.
    const ownersLinks = await tab.locator('a[href="/settings/agent-employees/owners/heartbeats"]').count();
    assert.equal(ownersLinks, viewer === 'owner' ? 1 : 0, `${viewer}: usage link for an owner-only agent`);

    await row('Capped Agent').getByText('40 of 40 actions today').waitFor();
    assert.equal(await row('Capped Agent').getByText('Daily limit reached', { exact: true }).count(), 1, 'at the limit: marked');
    await row('Below Agent').getByText('39 of 40 actions today').waitFor();
    assert.equal(await row('Below Agent').getByText('Daily limit reached').count(), 0, 'below it: not marked');
    assert.deepEqual(errors, []);
    await tab.close();
  }
});

test('F-cap-2: someone who may not manage an agent gets no usage link and no recovery link for it', async () => {
  const fleet = await bundle('src/app/(app)/settings/agent-employees/page.tsx');
  // As the server says it for a member: not owner-only, and still not theirs to manage.
  const cannot = { management: { owner_only: false, can_manage: false } };
  const list = [
    agent('capped', 'Capped Agent', 'admin', { daily_action_count: 40, ...cannot }),
    agent('stopped', 'Stopped Agent', 'admin', { unhealthy: true, unhealthy_reason: 'loop detected', ...cannot }),
  ];
  const { tab, errors } = await mount(fleet, 'admin', {}, (method, p) => (method === 'GET' && p === '/api/agent-employees' ? { body: list } : undefined));
  await tab.getByText('Capped Agent').first().waitFor();
  await tab.getByText('40 of 40 actions today').waitFor();
  assert.equal(await tab.locator('a[href$="/heartbeats"]').count(), 0, 'no link to either usage page');
  assert.equal(await tab.getByRole('link', { name: /^(Usage|Recovery options) for / }).count(), 0);
  assert.deepEqual(errors, []);
  await tab.close();
});

test('someone who owns an agent and does not manage agents sees its page without the checks, by a link in the list', async () => {
  const fleet = await bundle('src/app/(app)/settings/agent-employees/page.tsx');
  const heartbeats = await bundle('src/app/(app)/settings/agent-employees/[id]/heartbeats/page.tsx');
  const profile = (owner: string) => ({ access_profile: { owner_user_id: owner, owner_name: 'Somebody', preset: 'private' } });
  const cannot = (ownerOnly = false) => ({ management: { owner_only: ownerOnly, can_manage: false } });
  const mine = agent('mine', 'My Agent', 'admin', { daily_action_count: 7, ...cannot(), ...profile('viewer') });
  const list = [
    mine,
    agent('theirs', 'Their Agent', 'admin', { ...cannot(), ...profile('someone-else') }),
    agent('kept', 'Kept Agent', 'admin', { ...cannot(true), ...profile('viewer') }),
  ];
  const listed = await mount(fleet, 'member' as never, {}, (method, p) => (method === 'GET' && p === '/api/agent-employees' ? { body: list } : undefined));
  await listed.tab.getByRole('link', { name: 'Usage for My Agent' }).waitFor();
  assert.deepEqual(await listed.tab.locator('a[href$="/heartbeats"]').evaluateAll((links: HTMLAnchorElement[]) => links.map((link) => link.getAttribute('href'))),
    ['/settings/agent-employees/mine/heartbeats'], 'nobody else’s, and none for the workspace owner only');
  assert.equal(await listed.tab.getByRole('button', { name: /^(Pause|Resume|Delete) My Agent/ }).count(), 0, 'the link brings no controls');
  await listed.tab.close();

  const asked: string[] = [];
  const counts = { actions: 12, waited: 0, refused: 0, failed: 0 };
  const page = await mount(heartbeats, 'member' as never, { id: 'mine' }, (_method, p) => {
    asked.push(p);
    if (p.endsWith('/usage')) return { body: { agent: { ...mine, last_7_days: counts, last_30_days: counts, last_active_at: null }, resets_at: '2026-12-24T00:00:00Z' } };
    if (p.endsWith('/heartbeats')) return { status: 403, body: { error: 'Only people who can manage this agent can see its usage.', code: 'FORBIDDEN' } };
    return p === '/api/agent-employees/mine' ? { body: mine } : undefined;
  });
  await page.tab.getByRole('heading', { level: 1, name: 'Usage for My Agent' }).waitFor();
  await page.tab.locator('[data-agent-usage]').getByText('Last 30 days').waitFor();
  await page.tab.getByText('7 / 40').waitFor();
  assert.equal(asked.filter((p) => p.endsWith('/heartbeats')).length, 0, 'the checks are not asked for');
  assert.equal(await page.tab.getByRole('alert').count(), 0);
  assert.equal(await page.tab.getByRole('combobox', { name: 'Filter by outcome' }).count(), 0);
  assert.doesNotMatch(await page.tab.locator('body').innerText(), /check|Loading/i);
  assert.equal(await page.tab.getByRole('button', { name: /Reset action count|Restart/ }).count(), 0);
  assert.deepEqual(page.errors, []);
  await page.tab.close();

  // Not its owner: the refusal alone, and no numbers above it.
  const refused = await mount(heartbeats, 'member' as never, { id: 'theirs' }, (_method, p) => {
    if (p.endsWith('/heartbeats') || p.endsWith('/usage')) return { status: 403, body: { error: 'Only people who can manage this agent can see its usage.', code: 'FORBIDDEN' } };
    return p === '/api/agent-employees/theirs' ? { body: list[1] } : undefined;
  });
  await refused.tab.getByRole('alert').getByText('Only people who can manage this agent can see its usage.').waitFor();
  assert.equal(await refused.tab.locator('[data-agent-usage]').count(), 0);
  assert.equal(await refused.tab.getByText('No checks yet').count(), 0);
  await refused.tab.close();
});

test('F-cap-2: the usage page marks the limit beside the reset, asks before resetting, and Cancel sends nothing', async () => {
  const heartbeats = await bundle('src/app/(app)/settings/agent-employees/[id]/heartbeats/page.tsx');
  let current = agent('capped', 'Capped Agent', 'admin', { daily_action_count: 40 });
  const api = (method: string, p: string): Answer => {
    if (method === 'GET' && p === '/api/agent-employees/capped/heartbeats') return { body: { turns: [], cost_summary_24h: null } };
    if (method === 'GET' && p === '/api/agent-employees/capped') return { body: current };
    if (method === 'POST' && p === '/api/agent-employees/capped/action-budget/reset') {
      current = { ...current, daily_action_count: 0 };
      return { body: { action_id: 'receipt-1', previous_count: 40, daily_action_count: 0, max_daily_actions: 40 } };
    }
    return undefined;
  };
  const { tab, sent, errors } = await mount(heartbeats, 'admin', { id: 'capped' }, api);
  const reset = tab.getByRole('button', { name: 'Reset action count' });
  await reset.waitFor();
  // Named as the agent list's link names it.
  assert.equal((await tab.getByRole('heading', { level: 1 }).textContent())!.trim(), 'Usage for Capped Agent');
  await tab.getByText('Daily limit reached', { exact: true }).waitFor();
  const card = tab.locator('.deft-soft-card').filter({ hasText: /Today.s usage/ }).first();
  assert.equal(await card.getByText('Daily limit reached', { exact: true }).count(), 1, 'beside the reset, in the usage card');
  assert.match(await card.textContent(), /40 \/ 40/, 'the count as before');

  await reset.click();
  const dialog = tab.getByRole('dialog');
  await dialog.waitFor();
  assert.match(await dialog.textContent(), /Reset today’s count for Capped Agent\? It can use up to 40 more actions today\./);
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  await dialog.waitFor({ state: 'detached' });
  await tab.waitForTimeout(200);
  assert.deepEqual(sent, [] as Sent[], 'Cancel sends nothing');
  assert.equal(await tab.getByText('Daily limit reached', { exact: true }).count(), 1, 'and nothing changed');
  assert.equal(await reset.evaluate((element: Element) => element === document.activeElement), true, 'after Cancel, focus is back on the reset');

  await reset.click();
  await dialog.getByRole('button', { name: 'Reset count' }).click();
  await tab.getByText('Daily limit reached', { exact: true }).waitFor({ state: 'detached' });
  assert.deepEqual(sent.map((s) => `${s.method} ${s.path}`), ['POST /api/agent-employees/capped/action-budget/reset'], 'confirmed: one reset');
  assert.match(await card.textContent(), /0 \/ 40/);
  // Done: focus is on the reset if it is still there to press, else on "Today's usage", never lost.
  await tab.waitForFunction(() => document.activeElement !== document.body);
  const focused = await tab.evaluate(() => ({ text: document.activeElement!.textContent!.trim(), disabled: (document.activeElement as HTMLButtonElement).disabled === true }));
  assert.ok(/^Reset action count$|^Today.s usage/.test(focused.text) && !focused.disabled, JSON.stringify(focused));
  assert.deepEqual(errors, []);
  await tab.close();
});

test('H: a reset that lands late leaves focus where the person has gone meanwhile', async () => {
  const heartbeats = await bundle('src/app/(app)/settings/agent-employees/[id]/heartbeats/page.tsx');
  const slow = held();
  let current = agent('capped', 'Capped Agent', 'admin', { daily_action_count: 40 });
  const { tab, sent, errors } = await mount(heartbeats, 'admin', { id: 'capped' }, async (method, p) => {
    if (method === 'GET' && p === '/api/agent-employees/capped/heartbeats') return { body: { turns: [], cost_summary_24h: null } };
    if (method === 'GET' && p === '/api/agent-employees/capped') return { body: current };
    if (method === 'POST' && p === '/api/agent-employees/capped/action-budget/reset') {
      await slow.gate;
      current = { ...current, daily_action_count: 0 };
      return { body: { action_id: 'receipt-1', previous_count: 40, daily_action_count: 0, max_daily_actions: 40 } };
    }
    return undefined;
  });
  const reset = tab.getByRole('button', { name: 'Reset action count' });
  await reset.click();
  await tab.getByRole('dialog').getByRole('button', { name: 'Reset count' }).click();
  await tab.waitForFunction(() => document.querySelectorAll('[role="dialog"]').length === 0);
  // While it is on its way, the person goes on to the outcome filter.
  const filter = tab.getByRole('combobox', { name: 'Filter by outcome' });
  await filter.focus();
  slow.go();
  await tab.getByText('Daily limit reached', { exact: true }).waitFor({ state: 'detached' });
  await tab.waitForTimeout(300);
  assert.deepEqual(sent.map((s) => s.path), ['/api/agent-employees/capped/action-budget/reset']);
  assert.equal(await filter.evaluate((element: Element) => element === document.activeElement), true, 'focus stays on the filter');
  assert.deepEqual(errors, []);
  await tab.close();
});

test('F-cap-2: a person who may not reset still cannot: no reset for an owner-only agent, and a refusal changes nothing', async () => {
  const heartbeats = await bundle('src/app/(app)/settings/agent-employees/[id]/heartbeats/page.tsx');
  // An admin who is not the owner, for an agent that is or was an admin: no reset at all.
  const locked = await mount(heartbeats, 'admin', { id: 'capped' }, (method, p) => {
    if (p === '/api/agent-employees/capped/heartbeats') return { body: { turns: [], cost_summary_24h: null } };
    if (p === '/api/agent-employees/capped') return { body: agent('capped', 'Capped Agent', 'admin', { daily_action_count: 40 }, true) };
    return undefined;
  });
  await locked.tab.getByText('Owner only').waitFor();
  await locked.tab.getByText('Daily limit reached', { exact: true }).waitFor();
  assert.equal(await locked.tab.getByRole('button', { name: 'Reset action count' }).count(), 0, 'no reset button');
  assert.deepEqual(locked.sent, [] as Sent[]);
  assert.deepEqual(locked.errors, []);
  await locked.tab.close();

  // A member: the server's owner-or-admin check refuses, and the page says so; the count stays.
  let resets = 0;
  const member = await mount(heartbeats, 'admin', { id: 'capped' }, (method, p) => {
    if (method === 'GET' && p === '/api/agent-employees/capped/heartbeats') return { body: { turns: [], cost_summary_24h: null } };
    if (method === 'GET' && p === '/api/agent-employees/capped') return { body: agent('capped', 'Capped Agent', 'admin', { daily_action_count: 40 }) };
    if (method === 'POST' && p === '/api/agent-employees/capped/action-budget/reset') { resets += 1; return { status: 403, body: { error: 'Only workspace owners and admins can do this', code: 'FORBIDDEN' } }; }
    return undefined;
  });
  await member.tab.getByRole('button', { name: 'Reset action count' }).click();
  await member.tab.getByRole('dialog').getByRole('button', { name: 'Reset count' }).click();
  await member.tab.getByRole('alert').filter({ hasText: 'Only workspace owners and admins can do this' }).waitFor();
  assert.equal(resets, 1);
  await member.tab.waitForFunction(() => document.activeElement?.textContent?.trim() === 'Reset action count');
  assert.equal(await member.tab.getByText('Daily limit reached', { exact: true }).count(), 1, 'still at the limit');
  assert.deepEqual(member.errors, []);
  await member.tab.close();
});

// ── U3: a timed-out import ────────────────────────────────────────────────────────────────────────────────────────

test('U3: a timed-out import says nothing was added and to try again, keeps the file, and Import works again', async () => {
  const dialog = await bundle('src/components/documents/document-import-dialog.tsx', `createElement(Page.DocumentImportDialog, {
    open: true, defaultDriveId: 'drive-1', scope: 'mounted-session', onClose() {}, onImported() {},
  })`);
  let imports = 0;
  const { tab, errors } = await mount(dialog, 'admin', {}, (method, p) => {
    if (method === 'GET' && p === '/api/drives') return { body: { drives: [{ id: 'drive-1', name: 'Release files', icon: null, kind: 'open', system_key: null, role: 'edit', default_role: null, frozen: false, pinned: false, admin_listed: false, is_member: true, is_mine: false, owner_name: null }] } };
    if (method === 'GET' && p === '/api/drives/drive-1/tree') return { body: { folders: [] } };
    if (method === 'POST' && p === '/api/documents/import') {
      imports += 1;
      // Twice out of time; then another code, and one that is a name every object has: the server's own words.
      if (imports === 3) return { status: 413, body: { error: 'This file is larger than 5 MB.', code: 'TOO_LARGE' } };
      if (imports === 4) return { status: 400, body: { error: 'The file could not be read.', code: 'constructor' } };
      return { status: 408, body: { error: 'The import timed out; try splitting the file into smaller parts', code: 'IMPORT_TIMEOUT' } };
    }
    return undefined;
  });
  await tab.getByRole('dialog').waitFor();
  await tab.locator('input[type="file"]').setInputFiles({ name: 'Alert checks.md', mimeType: 'text/markdown', buffer: Buffer.from('# Alert checks\n\n- one\n') });
  const importButton = tab.getByRole('button', { name: 'Import', exact: true });
  await importButton.click();
  const callout = tab.getByText('The import took too long and nothing was added. Try again.', { exact: true });
  await callout.waitFor();
  assert.equal(await tab.getByText(/timed out/).count(), 0, 'the old words are gone');
  assert.equal(await tab.getByText('Alert checks.md', { exact: false }).count(), 1, 'the file is kept');
  assert.equal(await importButton.isEnabled(), true, 'Import can be pressed again');
  await importButton.click();
  await tab.waitForFunction(() => document.body.textContent?.includes('nothing was added'));
  await tab.waitForTimeout(200);
  assert.equal(imports, 2, 'and trying again sends the file again');
  await importButton.click();
  await tab.getByText('This file is larger than 5 MB.', { exact: true }).waitFor();
  await importButton.click();
  await tab.getByText('The file could not be read.', { exact: true }).waitFor();
  assert.equal(imports, 4, 'another code keeps the server\u2019s words, also one named like an object\u2019s own');
  assert.deepEqual(errors, []);
  await tab.close();
});

test('importing a zip: a second try asks first, and the report names what was skipped and left out in a list that can be copied', async () => {
  const dialog = await bundle('src/components/documents/document-import-dialog.tsx', `createElement(Page.DocumentImportDialog, {
    open: true, defaultDriveId: 'drive-1', scope: 'mounted-session', onClose() {}, onImported() {},
  })`);
  let imports = 0;
  const { tab, errors } = await mount(dialog, 'admin', {}, (method, p) => {
    if (method === 'GET' && p === '/api/drives') return { body: { drives: [] } };
    if (method === 'GET' && p === '/api/drives/drive-1/tree') return { body: { folders: [] } };
    if (method !== 'POST' || p !== '/api/documents/import') return undefined;
    imports += 1;
    if (imports === 1) return { status: 409, body: { error: 'You already imported this zip into this drive on 3 December 2026. 18 docs from it are still here. Nothing was added now.', code: 'ALREADY_IMPORTED' } };
    const doc = (id: number) => ({ id: `doc-${id}`, title: `Doc ${id}`, drive_id: 'drive-1', folder_id: null, parent_document_id: null, version_id: 'v' });
    return { status: 201, body: { import: {
      format: 'notion_zip', partial: false, drive_id: 'drive-1', container_folder_id: 'folder', documents: Array.from({ length: 18 }, (_, i) => doc(i + 1)),
      folders_created: 1, images_imported: 2, skipped_csvs: ['People.csv'], skipped_other_files: ['Budget.xlsx', 'Offer.pdf'],
      skipped: [{ name: 'Budget.xlsx', reason: 'spreadsheet', detail: 'Excel or other spreadsheet file' }, { name: 'Offer.pdf', reason: 'pdf', detail: 'PDF file' }, { name: 'People.csv', reason: 'csv', detail: 'CSV file' }],
      notes: [{ name: 'Plan.docx', detail: 'Left out: 2 comments' }],
      dropped_unsafe_count: 0, dropped_remote_images: 0, split_documents_count: 0, warnings: [],
    } } };
  });
  const urls: string[] = [];
  tab.on('request', (request: any) => { if (request.method() === 'POST') urls.push(request.url()); });
  await tab.evaluate(`Object.defineProperty(navigator, 'clipboard', { value: { writeText: async (text) => { window.__copied = text; } } })`);
  await tab.getByText('How to get a zip of your docs', { exact: true }).click();
  await tab.getByText('In Google Drive, choose the files or a folder, then Download. Google makes a zip of Word files.', { exact: true }).waitFor();
  await tab.locator('input[type="file"]').setInputFiles({ name: 'Drive.zip', mimeType: 'application/zip', buffer: Buffer.from('PK') });
  await tab.getByRole('button', { name: 'Import', exact: true }).click();
  await tab.getByRole('alert').getByText(/already imported this zip/).waitFor();
  await tab.getByRole('button', { name: 'Import a second copy', exact: true }).click();
  await tab.getByText('18 docs imported, 3 files skipped.', { exact: true }).waitFor();
  assert.deepEqual(urls.map((url) => new URL(url).searchParams.get('again')), [null, '1']);
  const list = tab.getByRole('group', { name: 'Files and reasons' });
  for (const line of ['Budget.xlsx', 'PDF file', 'People.csv', 'Left out: 2 comments']) assert.equal(await list.getByText(line, { exact: false }).count(), 1, line);
  await tab.getByRole('button', { name: 'Copy list', exact: true }).click();
  await tab.getByText('List copied.', { exact: true }).waitFor();
  assert.equal(await tab.evaluate(() => (window as any).__copied), 'Budget.xlsx: Excel or other spreadsheet file\nOffer.pdf: PDF file\nPeople.csv: CSV file\nPlan.docx: Left out: 2 comments');
  assert.deepEqual(errors, []);
  await tab.close();
});

test('importing a zip: an answer without the lists of an older server still shows, and a list the browser does not copy is selected instead', async () => {
  const dialog = await bundle('src/components/documents/document-import-dialog.tsx', `createElement(Page.DocumentImportDialog, {
    open: true, defaultDriveId: 'drive-1', scope: 'mounted-session', onClose() {}, onImported() {},
  })`);
  const older = {
    format: 'notion_zip', partial: false, drive_id: 'drive-1', container_folder_id: null, folders_created: 0, images_imported: 0, skipped_csvs: [], skipped_other_files: [],
    documents: [{ id: 'doc-1', title: 'Doc 1', drive_id: 'drive-1', folder_id: null, parent_document_id: null, version_id: 'v' }],
    dropped_unsafe_count: 0, dropped_remote_images: 0, split_documents_count: 0, warnings: [],
  };
  for (const [report, summary] of [
    [older, '1 doc imported.'],
    [{ ...older, skipped: [{ name: 'Offer.pdf', reason: 'pdf', detail: 'PDF file' }], notes: [] }, '1 doc imported, 1 file skipped.'],
  ] as const) {
    const { tab, errors } = await mount(dialog, 'admin', {}, (method, p) => {
      if (method === 'GET' && p === '/api/drives') return { body: { drives: [] } };
      if (method === 'GET' && p === '/api/drives/drive-1/tree') return { body: { folders: [] } };
      return method === 'POST' && p === '/api/documents/import' ? { status: 201, body: { import: report } } : undefined;
    });
    await tab.evaluate(`Object.defineProperty(navigator, 'clipboard', { value: { writeText: async () => { throw new Error('refused'); } } }); document.execCommand = () => false;`);
    await tab.locator('input[type="file"]').setInputFiles({ name: 'Drive.zip', mimeType: 'application/zip', buffer: Buffer.from('PK') });
    await tab.getByRole('button', { name: 'Import', exact: true }).click();
    await tab.getByText(summary, { exact: true }).waitFor({ timeout: 5_000 });
    const copy = tab.getByRole('button', { name: 'Copy list', exact: true });
    if (report === older) assert.equal(await copy.count(), 0);
    else {
      await copy.click();
      await tab.getByRole('status').getByText('Couldn’t copy it. The list is selected: copy it yourself.', { exact: true }).waitFor();
      assert.match(await tab.evaluate(() => String(window.getSelection())), /Offer\.pdf\s*PDF file/);
    }
    assert.deepEqual(errors, []);
    await tab.close();
  }
});

test('importing a zip: the drive behind the window shows the new documents as soon as they are in', async () => {
  // Beside the window, the drive's tree as the sidebar and the drive page read it.
  const sidebar = JSON.stringify(path.join(web, 'src/components/drive/drive-sidebar.tsx'));
  const dialog = await bundle('src/components/documents/document-import-dialog.tsx', `createElement(() => {
    const tree = require(${sidebar}).useDriveTree('drive-1');
    return createElement('div', null,
      createElement('p', { id: 'tree' }, (tree.data?.folders ?? []).map((folder) => folder.name).join()),
      createElement(Page.DocumentImportDialog, { open: true, defaultDriveId: 'drive-1', scope: 'mounted-session', onClose() {}, onImported() {} }));
  })`);
  let imported = false;
  const { tab, errors } = await mount(dialog, 'admin', {}, (method, p) => {
    if (method === 'GET' && p === '/api/drives') return { body: { drives: [] } };
    if (method === 'GET' && p === '/api/drives/drive-1/tree') return { body: { folders: imported ? [{ id: 'folder', name: 'Handbook', parent_folder_id: null }] : [], documents: [] } };
    if (method !== 'POST' || p !== '/api/documents/import') return undefined;
    imported = true;
    return { status: 201, body: { import: {
      format: 'notion_zip', partial: false, drive_id: 'drive-1', container_folder_id: 'folder', folders_created: 1, images_imported: 0, skipped_csvs: [], skipped_other_files: [],
      documents: [{ id: 'doc-1', title: 'Doc 1', drive_id: 'drive-1', folder_id: 'folder', parent_document_id: null, version_id: 'v' }],
      skipped: [], notes: [], dropped_unsafe_count: 0, dropped_remote_images: 0, split_documents_count: 0, warnings: [],
    } } };
  });
  await tab.locator('input[type="file"]').setInputFiles({ name: 'Drive.zip', mimeType: 'application/zip', buffer: Buffer.from('PK') });
  await tab.getByRole('button', { name: 'Import', exact: true }).click();
  await tab.getByText('1 doc imported.', { exact: true }).waitFor();
  await tab.locator('#tree').getByText('Handbook', { exact: true }).waitFor({ state: 'attached', timeout: 5_000 });
  assert.deepEqual(errors, []);
  await tab.close();
});
