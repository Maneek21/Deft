import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import nextConfig from '../../next.config';
import { api, sendFile, SessionRefreshUnavailableError } from '@/lib/api';
import { AIProviderBanner, bannerFromAiConfig } from '@/components/ai-provider-banner';
import { AuthContext } from '@/lib/auth-context';
import { TimeZonePicker } from '@/components/time-zone-picker';
import { currentZoneName, findZones, timeZones } from '@/lib/time-zones';

const webSrc = fileURLToPath(new URL('..', import.meta.url));
const webDir = path.resolve(webSrc, '..');
const { Window } = createRequire(path.join(webDir, '../../packages/doc-schema/package.json'))('happy-dom') as {
  Window: new (opts?: { url?: string }) => any;
};
const readSrc = (rel: string) => readFileSync(path.join(webSrc, rel), 'utf8').replace(/\r\n/g, '\n');

function jwtToken(id: string, sid: string, tag: string): string {
  const payload = Buffer.from(JSON.stringify({ id, org_id: 'org-1', sid, tag })).toString('base64url');
  return `hdr.${payload}.sig`;
}

class MemoryStorage {
  private readonly map = new Map<string, string>();
  get length() { return this.map.size; }
  clear() { this.map.clear(); }
  getItem(k: string) { return this.map.has(k) ? this.map.get(k)! : null; }
  key(i: number) { return [...this.map.keys()][i] ?? null; }
  removeItem(k: string) { this.map.delete(k); }
  setItem(k: string, v: string) { this.map.set(k, String(v)); }
}

function installSendFileEnv(t: test.TestContext, initialHref = '/drive') {
  const local = new MemoryStorage();
  const session = new MemoryStorage();
  const location = { href: initialHref, pathname: initialHref.split('?')[0] };
  const prevWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const prevLocal = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  const prevSession = Object.getOwnPropertyDescriptor(globalThis, 'sessionStorage');
  const prevXhr = Object.getOwnPropertyDescriptor(globalThis, 'XMLHttpRequest');
  const prevFetch = globalThis.fetch;

  const fakeWindow = {
    location,
    localStorage: local,
    sessionStorage: session,
    navigator: {},
    dispatchEvent: () => true,
  };
  Object.defineProperty(globalThis, 'window', { configurable: true, value: fakeWindow });
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: local });
  Object.defineProperty(globalThis, 'sessionStorage', { configurable: true, value: session });
  t.mock.method(console, 'warn', () => {});

  t.after(() => {
    globalThis.fetch = prevFetch;
    if (prevWindow) Object.defineProperty(globalThis, 'window', prevWindow);
    else delete (globalThis as Record<string, unknown>).window;
    if (prevLocal) Object.defineProperty(globalThis, 'localStorage', prevLocal);
    else delete (globalThis as Record<string, unknown>).localStorage;
    if (prevSession) Object.defineProperty(globalThis, 'sessionStorage', prevSession);
    else delete (globalThis as Record<string, unknown>).sessionStorage;
    if (prevXhr) Object.defineProperty(globalThis, 'XMLHttpRequest', prevXhr);
    else delete (globalThis as Record<string, unknown>).XMLHttpRequest;
  });

  return { local, session, location };
}

function installHappyDom(t: test.TestContext, url: string) {
  const win = new Window({ url });
  const keys = ['window', 'self', 'document', 'HTMLElement', 'InputEvent', 'Event', 'sessionStorage', 'localStorage'] as const;
  const prev = Object.fromEntries(keys.map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)]));
  Object.defineProperty(globalThis, 'window', { configurable: true, value: win });
  Object.defineProperty(globalThis, 'self', { configurable: true, value: win });
  Object.defineProperty(globalThis, 'document', { configurable: true, value: win.document });
  Object.defineProperty(globalThis, 'HTMLElement', { configurable: true, value: win.HTMLElement });
  Object.defineProperty(globalThis, 'InputEvent', { configurable: true, value: win.InputEvent });
  Object.defineProperty(globalThis, 'Event', { configurable: true, value: win.Event });
  Object.defineProperty(globalThis, 'sessionStorage', { configurable: true, value: win.sessionStorage });
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: win.localStorage });
  t.after(async () => {
    for (const [key, desc] of Object.entries(prev)) {
      if (desc) Object.defineProperty(globalThis, key, desc);
      else delete (globalThis as Record<string, unknown>)[key];
    }
    await win.happyDOM.close();
  });
  return win;
}

// ── L-2.8: sendFile session lifecycle parity ─────────────────────────────────

test('L-2.8: sendFile clears tokens and redirects to login when reactive refresh is denied', async (t) => {
  const { local, location } = installSendFileEnv(t, '/drive');
  const aliceAccess = jwtToken('alice', 's-alice', 'a1');
  const aliceRefresh = jwtToken('alice', 's-alice', 'r1');
  api.setTokens(aliceAccess, aliceRefresh);

  class Xhr401 {
    status = 401;
    responseText = JSON.stringify({ error: 'Expired', code: 'INVALID_TOKEN' });
    upload: Record<string, unknown> = {};
    onload = () => {};
    onerror = () => {};
    onabort = () => {};
    ontimeout = () => {};
    open() {}
    setRequestHeader() {}
    send() { setImmediate(() => this.onload()); }
  }
  Object.defineProperty(globalThis, 'XMLHttpRequest', { configurable: true, value: Xhr401 });
  globalThis.fetch = (async () =>
    new Response(JSON.stringify({ error: 'Invalid token', code: 'INVALID_TOKEN' }), {
      status: 401,
      headers: { 'Content-Type': 'application/json' },
    })) as typeof fetch;

  const result = await sendFile('/api/drive-files', new Blob(['data']));
  assert.equal(result.status, 401);
  assert.equal(local.getItem('deft-access-token'), null);
  assert.equal(local.getItem('deft-refresh-token'), null);
  assert.equal(location.href, '/login?expired=1');
});

test('L-2.8: sendFile aborts reactive refresh when another tab signs in as another user mid-upload', async (t) => {
  const { local, location } = installSendFileEnv(t, '/drive');
  const aliceAccess = jwtToken('alice', 's-alice', 'a1');
  const aliceRefresh = jwtToken('alice', 's-alice', 'r1');
  const bobAccess = jwtToken('bob', 's-bob', 'b1');
  const bobRefresh = jwtToken('bob', 's-bob', 'br1');
  api.setTokens(aliceAccess, aliceRefresh);

  const refreshCalls: string[] = [];
  globalThis.fetch = (async (_input, init) => {
    refreshCalls.push(String(init?.body ?? ''));
    return new Response(JSON.stringify({ accessToken: jwtToken('bob', 's-bob', 'b2'), refreshToken: jwtToken('bob', 's-bob', 'br2') }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  }) as typeof fetch;

  class XhrSwitchSession {
    status = 401;
    responseText = '';
    upload: Record<string, unknown> = {};
    onload = () => {};
    onerror = () => {};
    onabort = () => {};
    ontimeout = () => {};
    open() {}
    setRequestHeader() {}
    send() {
      // Simulate another tab signing in as Bob while Alice's XHR is in flight.
      local.setItem('deft-access-token', bobAccess);
      local.setItem('deft-refresh-token', bobRefresh);
      setImmediate(() => this.onload());
    }
  }
  Object.defineProperty(globalThis, 'XMLHttpRequest', { configurable: true, value: XhrSwitchSession });

  const result = await sendFile('/api/drive-files', new Blob(['data']));
  assert.equal(result.status, 401);
  assert.deepEqual(refreshCalls, [], 'must not refresh Bob session on Alice 401');
  assert.equal(local.getItem('deft-access-token'), bobAccess);
  assert.equal(local.getItem('deft-refresh-token'), bobRefresh);
  assert.equal(location.href, '/drive', 'must not redirect Bob to login');
});

test('L-2.8: sendFile cold load preserves SessionRefreshUnavailableError on transient 502 without sending unauthenticated XHR', async (t) => {
  const { local, location } = installSendFileEnv(t, '/drive');
  const aliceRefresh = jwtToken('alice', 's-alice', 'r1');
  api.clearTokens();
  local.setItem('deft-refresh-token', aliceRefresh);

  let xhrSent = 0;
  class XhrSpy {
    status = 401;
    responseText = '';
    upload: Record<string, unknown> = {};
    onload = () => {};
    open() {}
    setRequestHeader() {}
    send() { xhrSent += 1; setImmediate(() => this.onload()); }
  }
  Object.defineProperty(globalThis, 'XMLHttpRequest', { configurable: true, value: XhrSpy });
  globalThis.fetch = (async () => new Response('Bad Gateway', { status: 502 })) as typeof fetch;

  await assert.rejects(() => sendFile('/api/drive-files', new Blob(['data'])), SessionRefreshUnavailableError);
  assert.equal(xhrSent, 0, 'no unauthenticated file upload should be sent when proactive refresh fails transiently');
  assert.equal(local.getItem('deft-refresh-token'), aliceRefresh, 'transient failure must not clear tokens');
  assert.equal(location.href, '/drive');
});

test('L-2.8: sendFile cold load retries cleanly with proactively refreshed access token', async (t) => {
  const { local } = installSendFileEnv(t, '/drive');
  const aliceRefresh = jwtToken('alice', 's-alice', 'r1');
  const aliceFreshAccess = jwtToken('alice', 's-alice', 'a2');
  const aliceFreshRefresh = jwtToken('alice', 's-alice', 'r2');
  api.clearTokens();
  local.setItem('deft-refresh-token', aliceRefresh);

  const authHeaders: Array<string | undefined> = [];
  class Xhr201 {
    status = 201;
    responseText = JSON.stringify({ file: { id: 'f1' } });
    upload: Record<string, unknown> = {};
    onload = () => {};
    private auth?: string;
    open() {}
    setRequestHeader(name: string, value: string) { if (name === 'Authorization') this.auth = value; }
    send() { authHeaders.push(this.auth); setImmediate(() => this.onload()); }
  }
  Object.defineProperty(globalThis, 'XMLHttpRequest', { configurable: true, value: Xhr201 });
  globalThis.fetch = (async () =>
    new Response(JSON.stringify({ accessToken: aliceFreshAccess, refreshToken: aliceFreshRefresh }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    })) as typeof fetch;

  const result = await sendFile('/api/drive-files', new Blob(['data']));
  assert.equal(result.status, 201);
  assert.deepEqual(authHeaders, [`Bearer ${aliceFreshAccess}`]);
});

// ── L-3.1: /dashboard standup unread refresh & header separator ──────────────

test('L-3.1: Dashboard refreshes core on standup generation and ChatContext unreadCounts changes, and renders separator in standup dialog header', () => {
  const dashboardPage = readSrc('app/(app)/dashboard/page.tsx');
  const dataProvider = readSrc('app/(app)/dashboard/lib/data-provider.tsx');

  // Standup generation calls refreshCore() so UnreadWidget stays consistent with Sidebar/Hero.
  const standupStart = dashboardPage.indexOf('const handleStandup =');
  const standupEnd = dashboardPage.indexOf('setStandupHandler(() =>', standupStart);
  const standupBlock = dashboardPage.slice(standupStart, standupEnd);
  assert.match(standupBlock, /void refreshCore\(\);/);

  // DataProvider subscribes to ChatContext unreadCounts and debounces a core reload on change.
  assert.match(dataProvider, /useChatContext\(\)/);
  assert.match(dataProvider, /unreadSignature/);
  assert.match(dataProvider, /getDashboardCoreResult\(\)/);

  // Standup dialog header inserts explicit middle-dot separator with whitespace between time and generator label.
  const modalHeader = dashboardPage.slice(
    dashboardPage.indexOf('id="dashboard-standup-title"'),
    dashboardPage.indexOf('aria-label="Close daily standup"'),
  );
  assert.match(modalHeader, /<span aria-hidden="true" className="deft-label">·<\/span>/);
  assert.match(modalHeader, /formatMessageTime\(core\.standup\.date\)/);
  assert.match(modalHeader, /Basic activity summary/);
});

// ── L-3.2: /dashboard AIProviderBanner inline mode & no widget occlusion ─────

test('L-3.2: AIProviderBanner renders inline when preloaded (not portaled into #deft-bottom-notices) and /dashboard hides it in edit mode', async (t) => {
  assert.deepEqual(bannerFromAiConfig(null), null);
  assert.deepEqual(bannerFromAiConfig({ has_provider: true, has_reason_provider: true }), null);
  assert.equal(bannerFromAiConfig({ has_provider: false })?.title, 'AI features are off');
  assert.equal(bannerFromAiConfig({ has_provider: true, has_reason_provider: false })?.title, 'Defty needs a reasoning model');

  const win = installHappyDom(t, 'http://127.0.0.1/dashboard');
  const bottomSlot = win.document.createElement('div');
  bottomSlot.id = 'deft-bottom-notices';
  win.document.body.appendChild(bottomSlot);
  const host = win.document.createElement('div');
  win.document.body.appendChild(host);

  let aiConfigFetches = 0;
  const origGet = api.get.bind(api);
  api.get = (async (p: string) => {
    if (p === '/api/org/ai-config') aiConfigFetches += 1;
    return new Response(JSON.stringify({ has_provider: false }), { status: 200 });
  }) as typeof api.get;
  t.after(() => { api.get = origGet; });

  const { createRoot } = await import('react-dom/client');
  const { act } = await import('react');
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  const root = createRoot(host);
  await act(async () => {
    root.render(
      <AuthContext.Provider
        value={{
          user: { id: 'u1', name: 'Alice', email: 'alice@example.test', role: 'owner', avatar_url: null } as any,
          org: null,
          loading: false,
          login: async () => ({ ok: true }),
          signup: async () => ({ ok: true }),
          logout: async () => {},
          refreshUser: async () => {},
          replaceUser: () => {},
        } as any}
      >
        <AIProviderBanner inline initialConfig={{ has_provider: false }} />
      </AuthContext.Provider>,
    );
  });

  assert.equal(aiConfigFetches, 0, 'inline preloaded banner must not issue a duplicate /api/org/ai-config fetch');
  assert.equal(bottomSlot.querySelector('[role="status"]'), null, 'inline banner must not portal into #deft-bottom-notices');
  const inlineStatus = host.querySelector('[role="status"]');
  assert.ok(inlineStatus, 'inline banner renders inside dashboard flow');
  assert.match(inlineStatus.textContent ?? '', /AI features are off/);

  await act(async () => {
    (inlineStatus.querySelector('button[aria-label="Dismiss"]') as HTMLElement).click();
  });
  assert.equal(host.querySelector('[role="status"]'), null);
  assert.equal(win.sessionStorage.getItem('deft-ai-banner-dismissed'), '1');
  await act(async () => { root.unmount(); });

  const dashboardPage = readSrc('app/(app)/dashboard/page.tsx');
  const dataProvider = readSrc('app/(app)/dashboard/lib/data-provider.tsx');
  assert.match(dataProvider, /\/api\/org\/ai-config/);
  assert.match(dashboardPage, /\{!editMode && <AIProviderBanner inline initialConfig=\{aiConfig \?\? null\} \/>\}/);
});

// ── L-3.3: /dashboard Customize edit-mode resize handle CSS reset ────────────

test('L-3.3: East and south resize handles reset upstream react-grid-layout transforms, margins, and ::after borders', () => {
  const dashboardPage = readSrc('app/(app)/dashboard/page.tsx');
  const eastHandle = dashboardPage.slice(
    dashboardPage.indexOf('.dashboard4-grid .react-grid-item > .react-resizable-handle-e {'),
    dashboardPage.indexOf('/* South edge'),
  );
  const southHandle = dashboardPage.slice(
    dashboardPage.indexOf('.dashboard4-grid .react-grid-item > .react-resizable-handle-s {'),
    dashboardPage.indexOf('/* While resizing'),
  );

  for (const [name, css] of [['east', eastHandle], ['south', southHandle]] as const) {
    assert.match(css, /transform:\s*none\s*!important;/, `${name} resets transform`);
    assert.match(css, /margin:\s*0\s*!important;/, `${name} resets margin`);
    assert.match(css, /border:\s*0\s*!important;/, `${name} ::after resets border`);
  }
});

// ── L-3.4: Settings sidebar auto-scrolls active item clear of fade mask ──────

test('L-3.4: SettingsSidebarContent auto-scrolls active [aria-current="page"] link with 28px scroll margin', () => {
  const sidebar = readSrc('components/sidebar.tsx');
  const start = sidebar.indexOf('function SettingsSidebarContent(');
  const end = sidebar.indexOf('function NavigationCount(', start);
  const fn = sidebar.slice(start, end);

  assert.match(fn, /querySelector<HTMLElement>\('\[aria-current="page"\]'\)/);
  assert.match(fn, /scrollIntoView\?\.\(\{\s*block:\s*'nearest'\s*\}\)/);
  assert.match(fn, /\bscroll-my-7\b/, 'scroll-margin clears 24px ScrollFadeArea mask');
  assert.match(fn, /\bpb-7\b/, 'bottom padding clears 24px fade mask for bottom-most settings links');
});

// ── L-3.5: TimeZonePicker synthetic input fallback & Profile timezone parity ─

test('L-3.5: TimeZonePicker handles non-InputEvent synthetic input while closed and Profile uses TimeZonePicker without Asia/Calcutta', async (t) => {
  const zones = timeZones();
  assert.deepEqual(findZones(zones, 'America/Los_Angeles'), ['America/Los_Angeles']);
  assert.deepEqual(findZones(zones, 'America/Los Angeles'), ['America/Los_Angeles']);
  assert.equal(currentZoneName('Asia/Calcutta'), 'Asia/Kolkata');

  const win = installHappyDom(t, 'http://127.0.0.1/settings/profile');
  const { createRoot } = await import('react-dom/client');
  const { act } = await import('react');
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  const host = win.document.createElement('div');
  win.document.body.appendChild(host);
  const picked: string[] = [];
  const root = createRoot(host);
  await act(async () => {
    root.render(
      React.createElement(
        'label',
        { htmlFor: 'tz-test' },
        React.createElement('span', null, 'Timezone'),
        React.createElement(TimeZonePicker, {
          id: 'tz-test',
          value: 'UTC',
          onChange: (zone: string) => picked.push(zone),
        }),
      ),
    );
  });

  const input = host.querySelector('#tz-test') as unknown as HTMLInputElement;
  assert.ok(input);
  assert.equal(input.getAttribute('role'), 'combobox');

  // Dispatch a plain Event('input') (not an InputEvent) while the combobox is closed.
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(win.HTMLInputElement.prototype, 'value')!.set!;
    setter.call(input, 'America/Los_Angeles');
    input.dispatchEvent(new win.Event('input', { bubbles: true }));
  });

  const options = [...host.querySelectorAll('[role="option"]')];
  assert.equal(options.length, 1, 'synthetic input should filter to the single Los Angeles option instead of discarding to empty string');
  assert.match(options[0]!.textContent ?? '', /America\/Los Angeles/);

  // Clicking the option inside a wrapping <label> should pick canonical IANA ID and close the listbox.
  await act(async () => {
    (options[0] as unknown as HTMLElement).click();
  });
  assert.deepEqual(picked, ['America/Los_Angeles']);
  assert.equal(host.querySelector('[role="listbox"]'), null, 'listbox stays closed after clicking an option inside a label');

  await act(async () => { root.unmount(); });

  const profileSrc = readSrc('app/(app)/settings/profile/page.tsx');
  assert.match(profileSrc, /<TimeZonePicker\b/);
  assert.doesNotMatch(profileSrc, /Asia\/Calcutta/);
  assert.doesNotMatch(profileSrc, /<select value=\{timezone\}/);
});

// ── L-3.6: HTTP 307 redirects for /approvals & /library + canonical link ─────

test('L-3.6: next.config.ts defines HTTP 307 redirects for /approvals and /library and settings/agent links directly to /inbox?tab=approvals', async () => {
  assert.equal(typeof nextConfig.redirects, 'function', 'next.config.ts defines redirects()');
  const redirects = await nextConfig.redirects!();
  assert.ok(
    redirects.some((r) => r.source === '/approvals' && r.destination === '/inbox?tab=approvals' && r.permanent === false),
    'redirects /approvals -> /inbox?tab=approvals (307)',
  );
  assert.ok(
    redirects.some((r) => r.source === '/library' && r.destination === '/settings/library' && r.permanent === false),
    'redirects /library -> /settings/library (307)',
  );

  const agentSettings = readSrc('app/(app)/settings/agent/page.tsx');
  assert.doesNotMatch(agentSettings, /href="\/approvals"/);
  assert.match(agentSettings, /href="\/inbox\?tab=approvals"/);
});

// ── L-3.7: /reminders nav, <title> metadata templates, neutral placeholders ──

function walk(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walk(full));
    else out.push(full);
  }
  return out;
}

test('L-3.7: nested layouts with child metadata preserve template "%s — Deft" and top-level pages declare metadata.title', () => {
  const appDir = path.join(webSrc, 'app');
  const allFiles = walk(appDir);
  const layouts = allFiles.filter((f) => path.basename(f) === 'layout.tsx');

  for (const layoutFile of layouts) {
    const dir = path.dirname(layoutFile);
    if (dir === appDir) continue;
    const src = readFileSync(layoutFile, 'utf8');
    if (!/export const metadata\b/.test(src)) continue;

    const hasChildMetadata = allFiles.some((candidate) => {
      if (candidate === layoutFile) return false;
      if (!candidate.startsWith(dir + path.sep)) return false;
      const base = path.basename(candidate);
      if (base !== 'page.tsx' && base !== 'layout.tsx') return false;
      return /export const metadata\b/.test(readFileSync(candidate, 'utf8'));
    });

    if (hasChildMetadata) {
      assert.match(
        src,
        /template:\s*['"]%s — Deft['"]/,
        `${path.relative(webSrc, layoutFile)} has child routes with metadata and must preserve template: '%s — Deft'`,
      );
    }
  }

  for (const rel of [
    'app/(app)/notes/layout.tsx',
    'app/welcome/layout.tsx',
    'app/setup/layout.tsx',
    'app/setup-ai/layout.tsx',
    'app/two-step-setup/layout.tsx',
    'app/invite/layout.tsx',
    'app/oauth/authorize/layout.tsx',
  ]) {
    const full = path.join(webSrc, rel);
    assert.ok(existsSync(full), `${rel} exists`);
    assert.match(readFileSync(full, 'utf8'), /export const metadata\s*=\s*\{\s*title:/, `${rel} exports metadata.title`);
  }
});

test('L-3.7: /reminders is discoverable in CommandPalette and Sidebar user menu, and /settings/profile uses domain-neutral placeholders', () => {
  const palette = readSrc('components/command-palette.tsx');
  assert.match(palette, /label:\s*'Go to Reminders'[\s\S]*?go\('\/reminders'\)/);

  const sidebar = readSrc('components/sidebar.tsx');
  assert.match(sidebar, /label:\s*'Reminders'[\s\S]*?go\('\/reminders'\)/);

  const profile = readSrc('app/(app)/settings/profile/page.tsx');
  assert.doesNotMatch(profile, /Head Grower|greenhouse ops|In field checks/);

  const markup = renderToStaticMarkup(
    React.createElement(TimeZonePicker, { id: 'ssr-tz', value: 'America/Los_Angeles', onChange: () => {} }),
  );
  assert.match(markup, /value="America\/Los Angeles"/);
});
