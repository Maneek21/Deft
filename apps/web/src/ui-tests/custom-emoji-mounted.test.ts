import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test, { after, before, type TestContext } from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { appHtml, appStyles } from '../../test/mounted/app-styles';

// Mounted browser tests for workspace custom emoji picker, management, and protected rendering.
const web = fileURLToPath(new URL('../..', import.meta.url));
const require = createRequire(path.join(web, 'package.json'));
const { chromium } = require('playwright');
const { build } = require('esbuild');

const VALID_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);
const CORRUPT_PNG = Buffer.from('89504e470d0a1a0a00000000deadbeef', 'hex');
const OVERSIZED_PNG = Buffer.concat([VALID_PNG, Buffer.alloc(262_145 - VALID_PNG.length)]);

const FOX_UUID = '11111111-1111-4111-8111-111111111111';
const PARROT_UUID = '22222222-2222-4222-8222-222222222222';
const BAD_SVG_UUID = '33333333-3333-4333-8333-333333333333';
const HUGE_UUID = '44444444-4444-4444-8444-444444444444';
const CORRUPT_UUID = '55555555-5555-4555-8555-555555555555';
const NEW_UUID = '66666666-6666-4666-8666-666666666666';

const FOX_ITEM = { id: 'ce-fox', name: 'party_fox', image_url: `/api/files/emoji/${FOX_UUID}.png`, uploaded_by: 'u-other' };
const PARROT_ITEM = { id: 'ce-parrot', name: 'own_parrot', image_url: `/api/files/emoji/${PARROT_UUID}.png`, uploaded_by: 'u-member' };

const HARNESS = `
import React, { useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { useSWRConfig } from 'swr';
import { AuthContext, AuthProvider, useAuth } from './src/lib/auth-context';
import {
  getActiveSessionCacheScope,
  sessionSWRKey,
  setActiveSessionCacheScope,
  setActiveSessionRole,
} from './src/lib/session-cache';
import { clearSessionLocalData } from './src/lib/session-local-data';
import { displayEmoji } from './src/lib/emoji-data';
import { EmojiPicker } from './src/components/emoji-picker';
import { CustomEmojiReaction } from './src/components/custom-emoji';
import {
  ALLOWED_CUSTOM_EMOJI_TYPE_MAP,
  isValidCustomEmojiImageUrl,
  isValidCustomEmojiName,
  parseCustomEmojiToken,
  resolveAllowedCustomEmojiType,
  searchCustomEmoji,
  useCustomEmoji,
  validateCustomEmojiRows,
} from './src/hooks/use-custom-emoji';

window.__customEmojiHelpers = {
  ALLOWED_CUSTOM_EMOJI_TYPE_MAP,
  isValidCustomEmojiName,
  isValidCustomEmojiImageUrl,
  parseCustomEmojiToken,
  resolveAllowedCustomEmojiType,
  validateCustomEmojiRows,
  searchCustomEmoji,
};

function makeToken(userId, orgId, sid) {
  return 'h.' + btoa(JSON.stringify({ id: userId, org_id: orgId, sid })) + '.s';
}

function ReactionRow({ reactions, onToggle }) {
  const hasCustom = reactions.some((r) => parseCustomEmojiToken(r.emoji) !== null);
  const { byId, sessionCacheScope, role } = useCustomEmoji({ enabled: hasCustom });
  return (
    <div data-testid="reaction-row" className="flex flex-wrap gap-1.5">
      {reactions.map((reaction, idx) => (
        <button
          key={reaction.emoji + '-' + idx}
          type="button"
          className="deft-chip justify-center"
          data-reaction-token={reaction.emoji}
          data-reaction-index={idx}
          onClick={() => onToggle(reaction.emoji)}
        >
          {parseCustomEmojiToken(reaction.emoji) ? (
            <CustomEmojiReaction token={reaction.emoji} customById={byId} size={18} sessionScope={sessionCacheScope} role={role} />
          ) : (
            <span>{displayEmoji(reaction.emoji)}</span>
          )}
          <span className="deft-num">{reaction.count}</span>
        </button>
      ))}
    </div>
  );
}

function ExtraEmojiConsumer({ consumerId }) {
  const { items } = useCustomEmoji({ enabled: true });
  return <span data-extra-consumer={consumerId} data-item-count={items.length} />;
}

function RealAuthInner() {
  const auth = useAuth();
  const { cache } = useSWRConfig();
  const [open, setOpen] = useState(false);
  const triggerRef = useRef(null);
  const authRef = useRef(auth);
  authRef.current = auth;

  window.__realAuth = {
    setOpen(next) {
      setOpen(next);
    },
    refreshUser() {
      return authRef.current.refreshUser();
    },
    replaceUser(nextUser) {
      authRef.current.replaceUser(nextUser);
    },
    getEmojiCacheEntry() {
      const scope = authRef.current.sessionCacheScope;
      const emojiKey = sessionSWRKey(scope, '/api/emoji');
      if (!emojiKey) return undefined;
      return cache.get(emojiKey)?.data;
    },
    getState() {
      return {
        scope: authRef.current.sessionCacheScope,
        role: authRef.current.user?.role ?? null,
        loading: authRef.current.loading,
      };
    },
  };

  return (
    <main data-ready style={{ position: 'relative', height: 844, padding: 16 }}>
      <button ref={triggerRef} type="button" title="React" onClick={() => setOpen((v) => !v)}>
        React
      </button>
      {open && (
        <EmojiPicker
          enableCustomEmoji
          anchorRef={triggerRef}
          onSelect={() => setOpen(false)}
          onClose={() => setOpen(false)}
        />
      )}
    </main>
  );
}

function RealAuthHarness() {
  const initial = window.__initConfig || {};
  const [seeded] = useState(() => {
    const userId = initial.user?.id || 'u-admin';
    const orgId = initial.orgId || 'org-1';
    const sid = initial.sid || 's1';
    const tok = makeToken(userId, orgId, sid);
    localStorage.setItem('deft-access-token', tok);
    localStorage.setItem('deft-refresh-token', tok);
    return true;
  });
  void seeded;
  return (
    <AuthProvider>
      <RealAuthInner />
    </AuthProvider>
  );
}

function Harness() {
  const initial = window.__initConfig || {};
  const [auth, setAuth] = useState(() => {
    const scope = initial.scope ?? 'org-1:u-member:s1:1';
    const user = initial.user ?? { id: 'u-member', name: 'Mira Chen', email: 'mira@deft.test', role: 'member' };
    setActiveSessionCacheScope(scope);
    setActiveSessionRole(user?.role ?? null);
    if (scope && initial.user?.id) {
      localStorage.setItem('deft-access-token', makeToken(initial.user.id, initial.orgId || 'org-1', scope));
    }
    return {
      user,
      org: { id: initial.orgId || 'org-1', name: 'Deft', slug: 'deft' },
      paused: null,
      loading: false,
      sessionCacheScope: scope,
      login: async () => {},
      verifyTwoStep: async () => {},
      signup: async () => {},
      logout: async () => {},
      replaceUser: () => {},
      refreshUser: async () => {},
      updateOrg: () => {},
      sessionTicket: () => ({ generation: 0, identity: null }),
      adoptSession: () => true,
    };
  });
  const [open, setOpen] = useState(false);
  const [showReactions, setShowReactions] = useState(true);
  const [extraConsumers, setExtraConsumers] = useState(initial.extraConsumers ?? 0);
  const [reactions, setReactions] = useState(initial.reactions ?? []);
  const [picked, setPicked] = useState('');
  const [toggled, setToggled] = useState([]);
  const triggerRef = useRef(null);
  const authRef = useRef(auth);
  authRef.current = auth;

  window.__harness = {
    setAuthState(next) {
      const current = authRef.current;
      const nextScope = next.sessionCacheScope !== undefined ? next.sessionCacheScope : current.sessionCacheScope;
      const nextUser = next.user !== undefined ? next.user : current.user;
      setActiveSessionCacheScope(nextScope);
      setActiveSessionRole(nextUser?.role ?? null);
      if (nextScope && nextUser?.id) {
        localStorage.setItem('deft-access-token', makeToken(nextUser.id, next.orgId || 'org-1', nextScope));
      } else if (!nextScope) {
        localStorage.removeItem('deft-access-token');
      }
      setAuth((prev) => ({
        ...prev,
        ...(next.user !== undefined ? { user: next.user } : {}),
        ...(next.sessionCacheScope !== undefined ? { sessionCacheScope: next.sessionCacheScope } : {}),
      }));
    },
    setReactions(next) {
      setReactions(next);
    },
    setShowReactions(next) {
      setShowReactions(next);
    },
    setExtraConsumers(next) {
      setExtraConsumers(next);
    },
    endSession() {
      // Trigger onSessionEnd directly without clearing activeSessionCacheScope first,
      // so the test proves onSessionEnd itself revokes cached object URLs.
      clearSessionLocalData();
    },
    getActiveScope() {
      return getActiveSessionCacheScope();
    },
    getToggled() {
      return toggled;
    },
  };

  return (
    <AuthContext.Provider value={auth}>
      <main data-ready style={{ position: 'relative', height: 844, padding: 16 }}>
        <button ref={triggerRef} type="button" title="React" onClick={() => setOpen((v) => !v)}>React</button>
        {open && (
          <EmojiPicker
            enableCustomEmoji
            anchorRef={triggerRef}
            onSelect={(emoji) => { setPicked(emoji); setOpen(false); }}
            onClose={() => setOpen(false)}
          />
        )}
        {showReactions && (
          <ReactionRow
            reactions={reactions}
            onToggle={(token) => setToggled((prev) => [...prev, token])}
          />
        )}
        {Array.from({ length: extraConsumers }, (_, idx) => (
          <ExtraEmojiConsumer key={idx} consumerId={idx} />
        ))}
        <output id="picked">{picked}</output>
        <output id="toggled">{JSON.stringify(toggled)}</output>
      </main>
    </AuthContext.Provider>
  );
}

const initCfg = window.__initConfig || {};
createRoot(document.getElementById('root')).render(
  initCfg.useRealAuthProvider ? <RealAuthHarness /> : <Harness />,
);
`;

const SPY_INIT_SCRIPT = `
(() => {
  const fetches = [];
  const createdUrls = [];
  const createdBlobMeta = [];
  const revokedUrls = [];
  window.__spies = { fetches, createdUrls, createdBlobMeta, revokedUrls };

  const origFetch = window.fetch.bind(window);
  window.fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof Request ? input.url : String(input);
    const method = (init?.method || (input instanceof Request ? input.method : 'GET')).toUpperCase();
    const headers = new Headers(init?.headers || (input instanceof Request ? input.headers : undefined));
    const record = {
      url,
      method,
      cache: init?.cache ?? null,
      auth: headers.get('authorization'),
      settled: false,
    };
    fetches.push(record);
    try {
      const res = await origFetch(input, init);
      if (window.__stallNextUpload403Body && method === 'POST' && new URL(url, location.href).pathname === '/api/emoji' && res.status === 403) {
        window.__stallNextUpload403Body = false;
        let release;
        const bodyHold = new Promise((resolve) => {
          release = resolve;
        });
        const timer = setTimeout(() => {
          release();
        }, 5000);
        window.__releaseStalled403Body = () => {
          clearTimeout(timer);
          release();
        };
        const origJson = res.json.bind(res);
        res.json = async () => {
          await bodyHold;
          return origJson();
        };
      }
      return res;
    } finally {
      record.settled = true;
    }
  };

  const origCreate = URL.createObjectURL.bind(URL);
  const origRevoke = URL.revokeObjectURL.bind(URL);
  URL.createObjectURL = (obj) => {
    const url = origCreate(obj);
    createdUrls.push(url);
    createdBlobMeta.push({
      url,
      isFile: obj instanceof File,
      type: obj instanceof Blob ? obj.type : null,
      size: obj instanceof Blob ? obj.size : null,
    });
    return url;
  };
  URL.revokeObjectURL = (url) => {
    revokedUrls.push(url);
    return origRevoke(url);
  };
})();
`;

async function withTimeout<T>(promise: Promise<T>, label: string, ms = 5_000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(`Timed out after ${ms}ms waiting for ${label}`)), ms);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

function evalBounded<R>(page: any, fn: () => R | Promise<R>): Promise<R>;
function evalBounded<R, A>(page: any, fn: (arg: A) => R | Promise<R>, arg: A): Promise<R>;
function evalBounded<R, A>(page: any, fn: (arg?: A) => R | Promise<R>, arg?: A): Promise<R> {
  return withTimeout(
    arg === undefined ? page.evaluate(fn) : page.evaluate(fn, arg),
    'page.evaluate',
    5_000,
  );
}

async function waitForFrames(page: any): Promise<void> {
  await evalBounded(
    page,
    () => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))),
  );
}

let browser: any;
let css = '';
let js = '';
let cldrJson = '';

before(async () => {
  css = await appStyles([
    'src/components/emoji-picker.tsx',
    'src/components/custom-emoji.tsx',
    'src/components/custom-emoji-manager.tsx',
  ]);
  cldrJson = readFileSync(path.join(web, 'public/emoji/cldr-en-v1.json'), 'utf8');
  const extraNodePaths = process.env.NODE_PATH
    ? process.env.NODE_PATH.split(path.delimiter).filter(Boolean)
    : undefined;
  const result = await build({
    stdin: { resolveDir: web, loader: 'tsx', contents: HARNESS },
    bundle: true,
    write: false,
    platform: 'browser',
    format: 'iife',
    jsx: 'automatic',
    banner: { js: 'var process = { env: {} };' },
    ...(extraNodePaths && extraNodePaths.length > 0 ? { nodePaths: extraNodePaths } : {}),
    alias: {
      'next/navigation': path.join(web, 'test/mounted/next-navigation.tsx'),
      '@/lib/socket': path.join(web, 'test/mounted/deft-socket.ts'),
      '@': path.join(web, 'src'),
    },
    define: {
      'process.env.NODE_ENV': '"test"',
      'process.env.NEXT_PUBLIC_API_URL': '"http://127.0.0.1"',
    },
  });
  js = result.outputFiles[0].text;
  browser = await chromium.launch({
    headless: true,
    ...(process.env.DEFT_TEST_BROWSER_EXECUTABLE ? { executablePath: process.env.DEFT_TEST_BROWSER_EXECUTABLE } : {}),
  });
});

after(async () => {
  await browser?.close();
});

type MountOptions = {
  viewport?: { width: number; height: number };
  initConfig?: Record<string, unknown>;
  onApiRoute?: (route: any, url: URL) => void | Promise<void>;
  onPageCreated?: (page: any) => void;
  useClock?: boolean;
};

async function mountPage(t: TestContext, options: MountOptions = {}) {
  const context = await browser.newContext({
    viewport: options.viewport ?? { width: 1200, height: 844 },
    reducedMotion: 'reduce',
  });
  t.after(() => context.close());
  await context.addInitScript('globalThis.__name = (value) => value;');
  await context.addInitScript(SPY_INIT_SCRIPT);
  const page = await context.newPage();
  page.setDefaultTimeout(10_000);
  options.onPageCreated?.(page);
  if (options.useClock) {
    await page.clock.install();
  }
  const pageErrors: string[] = [];
  page.on('pageerror', (error: Error) => pageErrors.push(error.message));

  await page.route('**/*', async (route: any) => {
    const url = new URL(route.request().url());
    if (url.pathname === '/') {
      return route.fulfill({ contentType: 'text/html', body: appHtml({ theme: 'light', css }) });
    }
    if (url.pathname === '/emoji/cldr-en-v1.json') {
      return route.fulfill({
        status: 200,
        headers: { 'Content-Type': 'application/json; charset=utf-8' },
        body: cldrJson,
      });
    }
    if (options.onApiRoute) return options.onApiRoute(route, url);
    return route.fulfill({ status: 404, body: '' });
  });

  await page.goto('http://127.0.0.1/');
  if (options.initConfig) {
    await evalBounded(page, (cfg: Record<string, unknown>) => { (window as any).__initConfig = cfg; }, options.initConfig);
  }
  await page.addScriptTag({ content: js });
  await page.locator('[data-ready]').waitFor();
  return { page, pageErrors };
}

test('validators, URL guards, token parsing, and exact-case preservation enforce strict custom emoji rules', async (t) => {
  const { page, pageErrors } = await mountPage(t);
  const check = await evalBounded(page, (foxUuid: string) => {
    const h = (window as any).__customEmojiHelpers;
    return {
      validName: h.isValidCustomEmojiName('Party_Fox_2'),
      badNames: ['', 'party-fox', 'party fox', ':party_fox:', 'fox!'].map((n: string) => h.isValidCustomEmojiName(n)),
      validUrls: ['png', 'jpg', 'jpeg', 'gif', 'webp'].map((ext: string) => h.isValidCustomEmojiImageUrl(`/api/files/emoji/${foxUuid}.${ext}`)),
      badUrls: [
        `https://evil.test/api/files/emoji/${foxUuid}.png`,
        `/api/files/emoji/${foxUuid}.svg`,
        `/api/files/emoji/${foxUuid}.html`,
        `/api/files/emoji/${foxUuid}.png?token=abc`,
        '/api/files/emoji/not-a-uuid.png',
        '/api/files/emoji/../secret.png',
      ].map((u: string) => h.isValidCustomEmojiImageUrl(u)),
      tokens: [
        h.parseCustomEmojiToken('custom:ce-1'),
        h.parseCustomEmojiToken('custom:'),
        h.parseCustomEmojiToken('custom:   '),
        h.parseCustomEmojiToken('👍'),
        h.parseCustomEmojiToken('thumbsup'),
      ],
      validated: h.validateCustomEmojiRows([
        { id: '1', name: 'Party_Fox', image_url: `/api/files/emoji/${foxUuid}.png`, uploaded_by: 'u1' },
        { id: '1', name: 'Dup_Id', image_url: `/api/files/emoji/${foxUuid}.png`, uploaded_by: 'u1' },
        { id: '2', name: 'bad-name', image_url: `/api/files/emoji/${foxUuid}.png`, uploaded_by: 'u1' },
        { id: '3', name: 'bad_url', image_url: 'https://evil.test/x.png', uploaded_by: 'u1' },
        null,
      ]),
      nonArray: h.validateCustomEmojiRows({ bad: true }),
    };
  }, FOX_UUID);

  assert.equal(check.validName, true);
  assert.deepEqual(check.badNames, [false, false, false, false, false]);
  assert.deepEqual(check.validUrls, [true, true, true, true, true]);
  assert.deepEqual(check.badUrls, [false, false, false, false, false, false]);
  assert.deepEqual(check.tokens, ['ce-1', null, null, null, null]);
  assert.deepEqual(check.validated, [{ id: '1', name: 'Party_Fox', image_url: `/api/files/emoji/${FOX_UUID}.png`, uploaded_by: 'u1' }]);
  assert.deepEqual(check.nonArray, []);
  assert.deepEqual(pageErrors, []);
});

test('active member opens picker, searches fox for both Unicode and :party_fox:, picks custom:<id> without writing frequent, and checks phone touch targets', async (t) => {
  let listCalls = 0;
  const { page, pageErrors } = await mountPage(t, {
    viewport: { width: 390, height: 844 },
    onApiRoute: async (route, url) => {
      if (url.pathname === '/api/emoji') {
        listCalls += 1;
        return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([FOX_ITEM]) });
      }
      if (url.pathname === FOX_ITEM.image_url) {
        return route.fulfill({ status: 200, headers: { 'Content-Type': 'image/png', 'Cache-Control': 'private, no-store' }, body: VALID_PNG });
      }
      return route.fulfill({ status: 404, body: '' });
    },
  });

  // Zero catalog fetch while picker is closed and no custom reactions are visible.
  await waitForFrames(page);
  assert.equal(listCalls, 0);

  const emojiLoaded = page.waitForResponse((res: any) => new URL(res.url()).pathname === '/api/emoji', { timeout: 5_000 });
  await page.getByRole('button', { name: 'React' }).click();
  await emojiLoaded;
  const picker = page.getByRole('dialog', { name: 'Emoji' });
  await picker.waitFor();

  // Workspace tab shows 20px image + >=44px phone touch target + Add emoji & Manage.
  const workspaceTab = picker.getByRole('button', { name: 'Workspace', exact: true });
  await workspaceTab.click();
  const foxBtn = picker.getByRole('button', { name: ':party_fox:', exact: true });
  await foxBtn.waitFor();
  await picker.locator('img[alt=":party_fox:"]').waitFor();
  const foxBox = await foxBtn.boundingBox();
  assert.ok(foxBox && foxBox.width >= 44 && foxBox.height >= 44, `phone touch target >=44px, got ${JSON.stringify(foxBox)}`);
  assert.equal(await picker.getByRole('button', { name: 'Add emoji', exact: true }).isVisible(), true);
  assert.equal(await picker.getByRole('button', { name: 'Manage', exact: true }).isVisible(), true);

  // Search "fox" returns both built-in 🦊 and labeled :party_fox:.
  const search = picker.getByRole('textbox', { name: 'Search emoji' });
  await search.fill('fox');
  await page.waitForFunction(() => {
    const dialog = document.querySelector('[role="dialog"][aria-label="Emoji"]');
    if (!dialog) return false;
    const unicode = [...dialog.querySelectorAll('button:not([aria-label])')].map((el) => el.textContent?.trim());
    const custom = dialog.querySelector('button[aria-label=":party_fox:"]');
    return unicode.includes('🦊') && Boolean(custom);
  });

  // Picking custom emoji emits custom:<id> and NEVER writes to deft-frequent-emoji.
  await picker.getByRole('button', { name: ':party_fox:', exact: true }).click();
  await picker.waitFor({ state: 'detached' });
  assert.equal((await page.locator('#picked').textContent())?.trim(), 'custom:ce-fox');
  const frequentRaw = await evalBounded(page, () => localStorage.getItem('deft-frequent-emoji'));
  assert.equal(frequentRaw, null, 'custom pick must not write to deft-frequent-emoji');
  assert.deepEqual(pageErrors, []);
});

test('authenticated blob fetch uses cache no-store, rejects non-raster/oversized/corrupt responses, and revokes blob URLs on unmount, removal, demotion, and session switch', async (t) => {
  const catalog = [
    FOX_ITEM,
    { id: 'ce-svg', name: 'bad_svg', image_url: `/api/files/emoji/${BAD_SVG_UUID}.png`, uploaded_by: 'u-other' },
    { id: 'ce-huge', name: 'too_huge', image_url: `/api/files/emoji/${HUGE_UUID}.png`, uploaded_by: 'u-other' },
    { id: 'ce-corrupt', name: 'corrupt_png', image_url: `/api/files/emoji/${CORRUPT_UUID}.png`, uploaded_by: 'u-other' },
  ];
  let currentCatalog = [...catalog];
  let listStatus = 200;
  let holdScopeAFetch = false;
  let releaseScopeA!: () => void;
  const scopeAHold = new Promise<void>((resolve) => { releaseScopeA = resolve; });
  t.after(() => releaseScopeA());
  let sawHeldScopeA!: () => void;
  const scopeAArrived = new Promise<void>((resolve) => { sawHeldScopeA = resolve; });

  const { page, pageErrors } = await mountPage(t, {
    initConfig: {
      scope: 'org-1:u-member:s1:1',
      user: { id: 'u-member', name: 'Mira Chen', email: 'mira@deft.test', role: 'member' },
      reactions: [
        { emoji: 'custom:ce-fox', count: 1, users: ['u-member'] },
        { emoji: 'custom:ce-svg', count: 1, users: ['u-member'] },
        { emoji: 'custom:ce-huge', count: 1, users: ['u-member'] },
        { emoji: 'custom:ce-corrupt', count: 1, users: ['u-member'] },
      ],
    },
    onApiRoute: async (route, url) => {
      if (url.pathname === '/api/emoji') {
        if (holdScopeAFetch) {
          holdScopeAFetch = false;
          sawHeldScopeA();
          await withTimeout(scopeAHold, 'route hold', 5_000).catch(() => {});
          return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([FOX_ITEM]) }).catch(() => {});
        }
        if (listStatus !== 200) {
          return route.fulfill({ status: listStatus, contentType: 'application/json', body: JSON.stringify({ error: 'Forbidden', code: 'FORBIDDEN' }) });
        }
        return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(currentCatalog) });
      }
      if (url.pathname === `/api/files/emoji/${FOX_UUID}.png`) {
        return route.fulfill({ status: 200, headers: { 'Content-Type': 'image/png', 'Cache-Control': 'private, no-store' }, body: VALID_PNG });
      }
      if (url.pathname === `/api/files/emoji/${BAD_SVG_UUID}.png`) {
        return route.fulfill({ status: 200, headers: { 'Content-Type': 'image/svg+xml' }, body: '<svg xmlns="http://www.w3.org/2000/svg"/>' });
      }
      if (url.pathname === `/api/files/emoji/${HUGE_UUID}.png`) {
        return route.fulfill({ status: 200, headers: { 'Content-Type': 'image/png' }, body: OVERSIZED_PNG });
      }
      if (url.pathname === `/api/files/emoji/${CORRUPT_UUID}.png`) {
        return route.fulfill({ status: 200, headers: { 'Content-Type': 'image/png' }, body: CORRUPT_PNG });
      }
      return route.fulfill({ status: 404, body: '' });
    },
  });

  // Valid fox renders via blob URL (never raw /api/files/emoji/... src); svg, huge, and corrupt fall back to Unavailable emoji.
  const foxImg = page.locator('[data-reaction-token="custom:ce-fox"] img[alt=":party_fox:"]');
  await foxImg.waitFor();
  const foxSrc = await foxImg.getAttribute('src');
  assert.ok(foxSrc?.startsWith('blob:'), `expected blob: URL, got ${foxSrc}`);
  assert.equal(await page.locator('img[src^="/api/files/emoji/"]').count(), 0, 'never uses raw API URL in img src');

  for (const token of ['custom:ce-svg', 'custom:ce-huge', 'custom:ce-corrupt']) {
    await page.locator(`[data-reaction-token="${token}"] [aria-label="Unavailable emoji"]`).waitFor();
  }
  await page.waitForFunction(() => {
    const spies = (window as any).__spies;
    const imgCount = spies.fetches.filter((f: any) => new URL(f.url).pathname.startsWith('/api/files/emoji/')).length;
    return imgCount === 4 && spies.createdUrls.length === 2 && spies.revokedUrls.length === 1;
  });

  // Verify cache: 'no-store' and Authorization header on catalog & image fetches, and corrupt PNG blob URL revoked on decode error.
  const spiesAfterLoad = await evalBounded(page, () => (window as any).__spies);
  const emojiFetches = spiesAfterLoad.fetches.filter((f: any) => new URL(f.url).pathname === '/api/emoji');
  const imageFetches = spiesAfterLoad.fetches.filter((f: any) => new URL(f.url).pathname.startsWith('/api/files/emoji/'));
  assert.ok(emojiFetches.length >= 1 && emojiFetches.every((f: any) => f.cache === 'no-store' && f.auth?.startsWith('Bearer ')));
  assert.ok(imageFetches.length === 4 && imageFetches.every((f: any) => f.cache === 'no-store' && f.auth?.startsWith('Bearer ')));
  // Only valid fox (still live) and corrupt PNG (already revoked by onError) ever created blob URLs.
  assert.equal(spiesAfterLoad.createdUrls.length, 2, 'svg and oversized never create blob URLs');
  assert.equal(spiesAfterLoad.revokedUrls.length, 1, 'corrupt PNG blob URL revoked on decode error');

  // Access loss (403 on focus revalidation) clears stale rows immediately and revokes live blob URLs.
  listStatus = 403;
  const deniedRes = page.waitForResponse((res: any) => new URL(res.url()).pathname === '/api/emoji', { timeout: 5_000 });
  await evalBounded(page, () => window.dispatchEvent(new Event('focus')));
  await deniedRes;
  await page.locator('[data-reaction-token="custom:ce-fox"] [aria-label="Unavailable emoji"]').waitFor();
  await page.waitForFunction(() => (window as any).__spies.revokedUrls.length === (window as any).__spies.createdUrls.length);
  listStatus = 200;
  const restoredRes = page.waitForResponse((res: any) => new URL(res.url()).pathname === '/api/emoji', { timeout: 5_000 });
  await evalBounded(page, () => window.dispatchEvent(new Event('focus')));
  await restoredRes;
  await foxImg.waitFor();

  // Role demotion revokes active blob URL and switches chip to neutral fallback.
  await evalBounded(page, () => (window as any).__harness.setAuthState({ user: { id: 'u-member', name: 'Mira Chen', email: 'mira@deft.test', role: 'guest' } }));
  await page.locator('[data-reaction-token="custom:ce-fox"] [aria-label="Unavailable emoji"]').waitFor();
  await page.waitForFunction(() => (window as any).__spies.revokedUrls.length === (window as any).__spies.createdUrls.length);

  // Restore member role so fox reloads, then verify unmount keeps it warm within idle TTL and remount reuses it.
  await evalBounded(page, () => {
    (window as any).__harness.setAuthState({
      user: { id: 'u-member', name: 'Mira Chen', email: 'mira@deft.test', role: 'member' },
    });
  });
  await foxImg.waitFor();
  const warmFoxSrc = await foxImg.getAttribute('src');
  assert.ok(warmFoxSrc?.startsWith('blob:'));
  const imgFetchCountBeforeUnmount = await evalBounded(page, () => {
    return (window as any).__spies.fetches.filter(
      (f: any) => new URL(f.url).pathname === `/api/files/emoji/${'11111111-1111-4111-8111-111111111111'}.png`,
    ).length;
  });
  await evalBounded(page, () => {
    (window as any).__harness.setShowReactions(false);
  });
  await waitForFrames(page);

  // Remount within TTL reuses cached blob URL without a second fetch; then focus revalidation clearing stale rows revokes immediately.
  const remountListRes = page.waitForResponse((res: any) => new URL(res.url()).pathname === '/api/emoji', { timeout: 5_000 });
  await evalBounded(page, () => {
    (window as any).__harness.setReactions([{ emoji: 'custom:ce-fox', count: 1, users: ['u-member'] }]);
    (window as any).__harness.setShowReactions(true);
  });
  await foxImg.waitFor();
  await remountListRes;
  assert.equal(await foxImg.getAttribute('src'), warmFoxSrc);
  const imgFetchCountAfterRemount = await evalBounded(page, () => {
    return (window as any).__spies.fetches.filter(
      (f: any) => new URL(f.url).pathname === `/api/files/emoji/${'11111111-1111-4111-8111-111111111111'}.png`,
    ).length;
  });
  assert.equal(imgFetchCountAfterRemount, imgFetchCountBeforeUnmount);
  currentCatalog = [];
  const focusRes = page.waitForResponse((res: any) => new URL(res.url()).pathname === '/api/emoji', { timeout: 5_000 });
  await evalBounded(page, () => window.dispatchEvent(new Event('focus')));
  await focusRes;
  await page.locator('[data-reaction-token="custom:ce-fox"] [aria-label="Unavailable emoji"]').waitFor();
  await page.waitForFunction(() => (window as any).__spies.revokedUrls.length === (window as any).__spies.createdUrls.length);

  // Session switch discards in-flight scope-A response and revokes blob URLs.
  currentCatalog = [FOX_ITEM];
  const reloadRes = page.waitForResponse((res: any) => new URL(res.url()).pathname === '/api/emoji', { timeout: 5_000 });
  await evalBounded(page, () => window.dispatchEvent(new Event('focus')));
  await reloadRes;
  await foxImg.waitFor();

  holdScopeAFetch = true;
  await evalBounded(page, () => window.dispatchEvent(new Event('focus')));
  await withTimeout(scopeAArrived, 'held scope-A fetch', 5_000);
  currentCatalog = [];
  const scopeBRes = page.waitForResponse((res: any) => new URL(res.url()).pathname === '/api/emoji', { timeout: 5_000 });
  await evalBounded(page, () => (window as any).__harness.setAuthState({
    sessionCacheScope: 'org-2:u-other:s2:2',
    orgId: 'org-2',
    user: { id: 'u-other', name: 'Other User', email: 'other@deft.test', role: 'member' },
  }));
  await scopeBRes;
  const scopeARes = page.waitForResponse((res: any) => new URL(res.url()).pathname === '/api/emoji', { timeout: 5_000 });
  releaseScopeA();
  await scopeARes;
  await waitForFrames(page);
  await page.locator('[data-reaction-token="custom:ce-fox"] [aria-label="Unavailable emoji"]').waitFor();
  await page.waitForFunction(() => (window as any).__spies.revokedUrls.length === (window as any).__spies.createdUrls.length);
  assert.deepEqual(pageErrors, []);
});

for (const [label, role] of [['guest role', 'guest'], ['unknown role', undefined]] as const) {
  test(`${label} gets Unicode-only picker, zero /api/emoji fetches, and neutral removable Unavailable emoji fallback`, async (t) => {
    let apiCalls = 0;
    const { page, pageErrors } = await mountPage(t, {
      initConfig: {
        scope: 'org-1:u-guest:s1:1',
        user: { id: 'u-guest', name: 'Guest User', email: 'guest@deft.test', ...(role ? { role } : {}) },
        reactions: [
          { emoji: 'custom:ce-fox', count: 1, users: ['u-guest'] },
          { emoji: 'thumbsup', count: 2, users: ['u-other'] },
        ],
      },
      onApiRoute: async (route, url) => {
        if (url.pathname.startsWith('/api/emoji') || url.pathname.startsWith('/api/files/emoji')) apiCalls += 1;
        return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([FOX_ITEM]) });
      },
    });

    const unavailable = page.locator('[data-reaction-token="custom:ce-fox"] [aria-label="Unavailable emoji"]');
    await unavailable.waitFor();
    assert.equal(await page.getByText('party_fox').count(), 0, 'must never recover custom emoji name for guest/unknown role');
    assert.equal((await page.locator('[data-reaction-token="thumbsup"]').textContent())?.trim(), '👍2');

    // Chip stays clickable/removable by its reactor.
    await page.locator('[data-reaction-token="custom:ce-fox"]').click();
    assert.deepEqual(JSON.parse((await page.locator('#toggled').textContent()) || '[]'), ['custom:ce-fox']);

    // Picker shows Unicode only: no Workspace tab, no Add emoji, no Manage.
    await page.getByRole('button', { name: 'React' }).click();
    const picker = page.getByRole('dialog', { name: 'Emoji' });
    await picker.waitFor();
    assert.equal(await picker.getByRole('button', { name: 'Workspace' }).count(), 0);
    assert.equal(await picker.getByRole('button', { name: 'Add emoji' }).count(), 0);
    assert.equal(await picker.getByRole('button', { name: 'Manage' }).count(), 0);
    await waitForFrames(page);
    assert.equal(apiCalls, 0, 'zero /api/emoji or /api/files/emoji requests for guest/unknown role');
    assert.deepEqual(pageErrors, []);
  });
}

test('Add emoji form validates inputs, prevents double submit, retains form on 409/413/503, revokes preview blob, and revalidates on success', async (t) => {
  const catalog: Array<typeof FOX_ITEM> = [];
  let uploadCalls = 0;
  let holdFirstUpload = true;
  let sawFirstUpload!: () => void;
  const firstUploadArrived = new Promise<void>((resolve) => { sawFirstUpload = resolve; });
  let releaseFirstUpload!: () => void;
  const firstUploadHold = new Promise<void>((resolve) => { releaseFirstUpload = resolve; });
  t.after(() => releaseFirstUpload());

  const scriptedErrors: Array<{ status: number; body: Record<string, string> }> = [
    { status: 409, body: { error: 'Emoji name already taken', code: 'NAME_TAKEN' } },
    { status: 413, body: { error: 'Workspace storage is full', code: 'STORAGE_FULL' } },
    { status: 503, body: { error: 'Paused for maintenance', code: 'PAUSED' } },
  ];

  const { page, pageErrors } = await mountPage(t, {
    onApiRoute: async (route, url) => {
      const method = route.request().method();
      if (url.pathname === '/api/emoji' && method === 'GET') {
        return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(catalog) });
      }
      if (url.pathname === '/api/emoji' && method === 'POST') {
        uploadCalls += 1;
        if (holdFirstUpload) {
          holdFirstUpload = false;
          sawFirstUpload();
          await withTimeout(firstUploadHold, 'route hold', 5_000).catch(() => {});
        }
        const scripted = scriptedErrors.shift();
        if (scripted) {
          return route.fulfill({ status: scripted.status, contentType: 'application/json', body: JSON.stringify(scripted.body) });
        }
        const added = { id: 'ce-new', name: 'Party_Fox', image_url: `/api/files/emoji/${NEW_UUID}.png`, uploaded_by: 'u-member' };
        catalog.push(added);
        return route.fulfill({ status: 201, contentType: 'application/json', body: JSON.stringify(added) });
      }
      if (url.pathname === `/api/files/emoji/${NEW_UUID}.png`) {
        return route.fulfill({ status: 200, headers: { 'Content-Type': 'image/png', 'Cache-Control': 'private, no-store' }, body: VALID_PNG });
      }
      return route.fulfill({ status: 404, body: '' });
    },
  });

  await page.getByRole('button', { name: 'React' }).click();
  const picker = page.getByRole('dialog', { name: 'Emoji' });
  await picker.waitFor();
  await picker.getByRole('button', { name: 'Workspace', exact: true }).click();
  await picker.getByText('No workspace emoji yet').waitFor();
  await picker.getByRole('button', { name: 'Add emoji', exact: true }).click();

  const nameInput = picker.getByLabel('Name');
  const fileInput = picker.getByLabel('Choose image');
  const submitBtn = picker.locator('button[type="submit"]');

  // Client validation: invalid name & oversized file send zero uploads.
  await nameInput.fill('party-fox');
  await submitBtn.click();
  await picker.getByRole('alert').filter({ hasText: /letters, numbers, and underscores/i }).waitFor();
  assert.equal(uploadCalls, 0);

  await nameInput.fill('Party_Fox');
  await fileInput.setInputFiles({ name: 'big.png', mimeType: 'image/png', buffer: OVERSIZED_PNG });
  await waitForFrames(page);
  assert.equal(await picker.locator('img[alt="Emoji preview"]').count(), 0, 'oversized file must not render preview');
  assert.equal(await evalBounded(page, () => (window as any).__spies.createdUrls.length), 0);
  await submitBtn.click();
  await picker.getByRole('alert').filter({ hasText: /256 KB/i }).waitFor();
  assert.equal(uploadCalls, 0);

  // Valid file creates 40px preview blob URL and choosing another valid file revokes the previous preview URL.
  await fileInput.setInputFiles({ name: 'fox-first.png', mimeType: 'image/png', buffer: VALID_PNG });
  await picker.locator('img[alt="Emoji preview"]').waitFor();
  const firstPreviewSrc = await picker.locator('img[alt="Emoji preview"]').getAttribute('src');
  assert.ok(firstPreviewSrc?.startsWith('blob:'));
  await fileInput.setInputFiles({ name: 'fox.png', mimeType: 'image/png', buffer: VALID_PNG });
  await page.waitForFunction((prev: string) => {
    const img = document.querySelector('[role="dialog"][aria-label="Emoji"] img[alt="Emoji preview"]');
    const src = img?.getAttribute('src');
    return Boolean(src && src.startsWith('blob:') && src !== prev);
  }, firstPreviewSrc);
  await page.waitForFunction((url: string) => {
    return (window as any).__spies.revokedUrls.includes(url);
  }, firstPreviewSrc);

  // Rapid double-submit sends only ONE POST while first upload is held (tests both disabled button and synchronous submittingRef).
  const firstUploadRes = page.waitForResponse((res: any) => res.request().method() === 'POST' && new URL(res.url()).pathname === '/api/emoji', { timeout: 5_000 });
  await submitBtn.click();
  await withTimeout(firstUploadArrived, 'held upload request', 5_000);
  assert.equal(await submitBtn.isDisabled(), true);
  await evalBounded(page, () => {
    const form = document.querySelector('[role="dialog"][aria-label="Emoji"] form');
    form?.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
  });
  releaseFirstUpload();
  await firstUploadRes;
  assert.equal(uploadCalls, 1, 'synchronous double-submit guard sent exactly one upload');
  await picker.getByRole('alert').filter({ hasText: 'Emoji name already taken' }).waitFor();
  assert.equal(await nameInput.inputValue(), 'Party_Fox', 'form retained name after 409');
  assert.equal(await picker.locator('img[alt="Emoji preview"]').isVisible(), true, 'form retained preview after 409');

  // 413 STORAGE_FULL retains form and shows inline error.
  await submitBtn.click();
  await picker.getByRole('alert').filter({ hasText: 'Workspace storage is full' }).waitFor();
  assert.equal(await nameInput.inputValue(), 'Party_Fox');

  // 503 PAUSED retains form and shows paused notice.
  await submitBtn.click();
  await picker.getByRole('alert').filter({ hasText: /paused/i }).waitFor();
  assert.equal(await nameInput.inputValue(), 'Party_Fox');

  // 201 success revalidates catalog, returns to Workspace tab with :Party_Fox:, and revokes preview blob URL.
  const previewSrc = await picker.locator('img[alt="Emoji preview"]').getAttribute('src');
  assert.ok(previewSrc?.startsWith('blob:'));
  const postSuccessList = page.waitForResponse((res: any) => res.request().method() === 'GET' && new URL(res.url()).pathname === '/api/emoji', { timeout: 5_000 });
  await submitBtn.click();
  await postSuccessList;
  await picker.getByRole('button', { name: ':Party_Fox:', exact: true }).waitFor();
  await picker.locator('img[alt=":Party_Fox:"]').waitFor();
  await page.waitForFunction((url: string) => (window as any).__spies.revokedUrls.includes(url), previewSrc);
  assert.deepEqual(pageErrors, []);
});

test('Manage view gates Delete to creator/owner/admin, confirms Delete :name:?, updates catalog, and leaves deleted reaction chip removable', async (t) => {
  let catalog = [FOX_ITEM, PARROT_ITEM];
  let deleteCalls: string[] = [];
  let holdDelete = true;
  let sawDelete!: () => void;
  const deleteArrived = new Promise<void>((resolve) => { sawDelete = resolve; });
  let releaseDelete!: () => void;
  const deleteHold = new Promise<void>((resolve) => { releaseDelete = resolve; });
  t.after(() => releaseDelete());

  const { page, pageErrors } = await mountPage(t, {
    initConfig: {
      scope: 'org-1:u-member:s1:1',
      user: { id: 'u-member', name: 'Mira Chen', email: 'mira@deft.test', role: 'member' },
      reactions: [{ emoji: 'custom:ce-fox', count: 1, users: ['u-member'] }],
    },
    onApiRoute: async (route, url) => {
      const method = route.request().method();
      if (url.pathname === '/api/emoji' && method === 'GET') {
        return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(catalog) });
      }
      if (url.pathname.startsWith('/api/emoji/') && method === 'DELETE') {
        const id = decodeURIComponent(url.pathname.slice('/api/emoji/'.length));
        deleteCalls.push(id);
        if (holdDelete) {
          holdDelete = false;
          sawDelete();
          await withTimeout(deleteHold, 'route hold', 5_000).catch(() => {});
        }
        catalog = catalog.filter((item) => item.id !== id);
        return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ success: true }) });
      }
      if (url.pathname === FOX_ITEM.image_url || url.pathname === PARROT_ITEM.image_url) {
        return route.fulfill({ status: 200, headers: { 'Content-Type': 'image/png', 'Cache-Control': 'private, no-store' }, body: VALID_PNG });
      }
      return route.fulfill({ status: 404, body: '' });
    },
  });

  // Reaction chip loads :party_fox: image first.
  const foxReactionImg = page.locator('[data-reaction-token="custom:ce-fox"] img[alt=":party_fox:"]');
  await foxReactionImg.waitFor();
  const initialFoxSrc = await foxReactionImg.getAttribute('src');
  assert.ok(initialFoxSrc?.startsWith('blob:'));

  // Member sees Delete ONLY for own_parrot, NOT for party_fox uploaded by u-other.
  await page.getByRole('button', { name: 'React' }).click();
  const picker = page.getByRole('dialog', { name: 'Emoji' });
  await picker.waitFor();
  await picker.getByRole('button', { name: 'Workspace', exact: true }).click();
  await picker.getByRole('button', { name: 'Manage', exact: true }).click();
  await picker.getByRole('button', { name: 'Delete :own_parrot:', exact: true }).waitFor();
  assert.equal(await picker.getByRole('button', { name: 'Delete :party_fox:', exact: true }).count(), 0);

  // Promote to admin -> Delete :party_fox: appears while live shared reaction blob URL stays active.
  await evalBounded(page, () => {
    (window as any).__harness.setAuthState({
      user: { id: 'u-member', name: 'Mira Chen', email: 'mira@deft.test', role: 'admin' },
    });
  });
  const deleteFoxBtn = picker.getByRole('button', { name: 'Delete :party_fox:', exact: true });
  await deleteFoxBtn.waitFor();
  const foxSrcBeforeDelete = await foxReactionImg.getAttribute('src');
  assert.equal(foxSrcBeforeDelete, initialFoxSrc);

  // Inline confirmation Cancel aborts without deleting.
  await deleteFoxBtn.click();
  await picker.getByText('Delete :party_fox:?').waitFor();
  await picker.getByRole('button', { name: 'Cancel', exact: true }).click();
  assert.equal(deleteCalls.length, 0);

  // Confirm Delete (double-click protected & serializes other rows' Trash buttons even across Back -> Manage remount).
  await deleteFoxBtn.click();
  const confirmDelete = picker.getByRole('button', { name: 'Delete', exact: true });
  const deleteParrotBtn = picker.getByRole('button', { name: 'Delete :own_parrot:', exact: true });
  const afterDeleteList = page.waitForResponse((res: any) => res.request().method() === 'GET' && new URL(res.url()).pathname === '/api/emoji', { timeout: 5_000 });
  await confirmDelete.click();
  await withTimeout(deleteArrived, 'held delete request', 5_000);
  assert.equal(await confirmDelete.isDisabled(), true);
  assert.equal(await deleteParrotBtn.isDisabled(), true, 'other row Trash button stays disabled during in-flight deletion');
  await confirmDelete.click({ force: true });
  await deleteParrotBtn.click({ force: true });
  assert.equal(await picker.getByText('Delete :own_parrot:?').count(), 0, 'in-flight delete blocks opening confirm on another row');

  // Unmount and remount Manage view (Back -> Manage) while DELETE is still in flight: Trash buttons stay disabled and no second DELETE fires.
  await picker.getByRole('button', { name: 'Back', exact: true }).click();
  await picker.getByRole('button', { name: 'Manage', exact: true }).click();
  const remountedDeleteParrot = picker.getByRole('button', { name: 'Delete :own_parrot:', exact: true });
  await remountedDeleteParrot.waitFor();
  assert.equal(await remountedDeleteParrot.isDisabled(), true, 'remounted Manage keeps other row Trash disabled during in-flight deletion');
  await remountedDeleteParrot.click({ force: true });
  assert.equal(await picker.getByText('Delete :own_parrot:?').count(), 0);
  assert.deepEqual(deleteCalls, ['ce-fox']);

  releaseDelete();
  await afterDeleteList;

  assert.deepEqual(deleteCalls, ['ce-fox']);
  await picker.getByText(':party_fox:').waitFor({ state: 'detached' });
  await page.waitForFunction(() => {
    const btn = document.querySelector('[role="dialog"][aria-label="Emoji"] button[aria-label="Delete :own_parrot:"]') as HTMLButtonElement | null;
    return Boolean(btn && !btn.disabled);
  }, undefined, { timeout: 5_000 });
  await page.locator('[data-reaction-token="custom:ce-fox"] [aria-label="Unavailable emoji"]').waitFor();
  await page.waitForFunction((url: string) => (window as any).__spies.revokedUrls.includes(url), foxSrcBeforeDelete);
  await page.keyboard.press('Escape');
  await picker.waitFor({ state: 'detached' });

  // Deleted custom reaction chip stays clickable/removable by its reactor.
  await page.locator('[data-reaction-token="custom:ce-fox"]').click();
  assert.deepEqual(JSON.parse((await page.locator('#toggled').textContent()) || '[]'), ['custom:ce-fox']);
  assert.deepEqual(pageErrors, []);
});

test('upload 403 wipes cached catalog immediately, delete survives 500 refresh GET, and transient 503 image recovers on focus', async (t) => {
  let failImageOnce = true;
  let postStatus = 403;
  let failPostDeleteRefresh = true;
  let imageCalls = 0;
  let sawFirstImg503!: () => void;
  const firstImg503Arrived = new Promise<void>((resolve) => { sawFirstImg503 = resolve; });

  const { page, pageErrors } = await mountPage(t, {
    initConfig: {
      scope: 'org-1:u-admin:s1:1',
      user: { id: 'u-admin', name: 'Admin User', email: 'admin@deft.test', role: 'admin' },
      reactions: [{ emoji: 'custom:ce-fox', count: 1, users: ['u-admin'] }],
    },
    onApiRoute: async (route, url) => {
      const method = route.request().method();
      if (url.pathname === '/api/emoji' && method === 'GET') {
        if (failPostDeleteRefresh && !failImageOnce && postStatus === 200) {
          failPostDeleteRefresh = false;
          return route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'Transient error' }) });
        }
        return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([FOX_ITEM, PARROT_ITEM]) });
      }
      if (url.pathname === '/api/emoji' && method === 'POST') {
        return route.fulfill({ status: postStatus, contentType: 'application/json', body: JSON.stringify({ error: 'Guests cannot upload custom emoji', code: 'FORBIDDEN' }) });
      }
      if (url.pathname === '/api/emoji/ce-fox' && method === 'DELETE') {
        postStatus = 200;
        return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ success: true }) });
      }
      if (url.pathname === FOX_ITEM.image_url) {
        imageCalls += 1;
        if (failImageOnce) {
          failImageOnce = false;
          sawFirstImg503();
          return route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ error: 'Unavailable' }) });
        }
        return route.fulfill({ status: 200, headers: { 'Content-Type': 'image/png', 'Cache-Control': 'private, no-store' }, body: VALID_PNG });
      }
      if (url.pathname === PARROT_ITEM.image_url) {
        return route.fulfill({ status: 200, headers: { 'Content-Type': 'image/png', 'Cache-Control': 'private, no-store' }, body: VALID_PNG });
      }
      return route.fulfill({ status: 404, body: '' });
    },
  });

  // Transient 503 on image fetch shows fallback first, then recovers on window focus.
  const foxReactionImg = page.locator('[data-reaction-token="custom:ce-fox"] img[alt=":party_fox:"]');
  await withTimeout(firstImg503Arrived, 'initial 503 image fetch', 5_000);
  await page.locator('[data-reaction-token="custom:ce-fox"] [aria-label="Unavailable emoji"]').waitFor();
  await waitForFrames(page);
  assert.equal(imageCalls, 1);
  const retryImgRes = page.waitForResponse((res: any) => new URL(res.url()).pathname === FOX_ITEM.image_url && res.status() === 200, { timeout: 5_000 });
  await evalBounded(page, () => window.dispatchEvent(new Event('focus')));
  await retryImgRes;
  await foxReactionImg.waitFor();
  const liveFoxSrc = await foxReactionImg.getAttribute('src');
  assert.ok(liveFoxSrc?.startsWith('blob:'));

  // Upload 403 wipes cached catalog immediately BEFORE awaiting a stalled error body.
  await page.getByRole('button', { name: 'React' }).click();
  const picker = page.getByRole('dialog', { name: 'Emoji' });
  await picker.waitFor();
  await picker.getByRole('button', { name: 'Workspace', exact: true }).click();
  await picker.getByRole('button', { name: 'Add emoji', exact: true }).click();
  await picker.getByLabel('Name').fill('new_fox');
  await picker.getByLabel('Choose image').setInputFiles({ name: 'fox.png', mimeType: 'image/png', buffer: VALID_PNG });
  await evalBounded(page, () => { (window as any).__stallNextUpload403Body = true; });
  t.after(async () => { await evalBounded(page, () => { (window as any).__releaseStalled403Body?.(); }).catch(() => {}); });
  const deniedUpload = page.waitForResponse((res: any) => res.request().method() === 'POST' && new URL(res.url()).pathname === '/api/emoji', { timeout: 5_000 });
  await picker.locator('button[type="submit"]').click();
  await deniedUpload;
  // Catalog clears and blob URL revokes while the 403 error body is still stalled.
  await page.locator('[data-reaction-token="custom:ce-fox"] [aria-label="Unavailable emoji"]').waitFor();
  await page.waitForFunction((url: string) => (window as any).__spies.revokedUrls.includes(url), liveFoxSrc);
  assert.equal(await picker.getByRole('alert').count(), 0, '403 error body is still stalled while catalog is already wiped');
  await evalBounded(page, () => { (window as any).__releaseStalled403Body?.(); });
  await picker.getByRole('alert').filter({ hasText: 'Guests cannot upload custom emoji' }).waitFor();

  // Reopen picker to restore catalog, then DELETE succeeds even when follow-up refresh GET returns 500.
  await page.keyboard.press('Escape');
  await picker.waitFor({ state: 'detached' });
  const reloadedCatalog = page.waitForResponse((res: any) => res.request().method() === 'GET' && new URL(res.url()).pathname === '/api/emoji', { timeout: 5_000 });
  await page.getByRole('button', { name: 'React' }).click();
  await reloadedCatalog;
  await picker.waitFor();
  await foxReactionImg.waitFor();
  const foxBeforeDelete = await foxReactionImg.getAttribute('src');
  assert.ok(foxBeforeDelete?.startsWith('blob:'));

  await picker.getByRole('button', { name: 'Workspace', exact: true }).click();
  await picker.getByRole('button', { name: 'Manage', exact: true }).click();
  await picker.getByRole('button', { name: 'Delete :party_fox:', exact: true }).click();
  const failedRefresh = page.waitForResponse((res: any) => res.request().method() === 'GET' && new URL(res.url()).pathname === '/api/emoji' && res.status() === 500, { timeout: 5_000 });
  await picker.getByRole('button', { name: 'Delete', exact: true }).click();
  await failedRefresh;
  await picker.getByText(':party_fox:').waitFor({ state: 'detached' });
  assert.equal(await picker.getByText(':own_parrot:').isVisible(), true);
  await page.locator('[data-reaction-token="custom:ce-fox"] [aria-label="Unavailable emoji"]').waitFor();
  await page.waitForFunction((url: string) => (window as any).__spies.revokedUrls.includes(url), foxBeforeDelete);
  assert.deepEqual(pageErrors, []);
});

test('40 mounted reactions of the same custom emoji share 1 HTTP fetch and 1 blob URL', async (t) => {
  let imageFetches = 0;
  let sawImageFetch!: () => void;
  const imageFetchArrived = new Promise<void>((resolve) => {
    sawImageFetch = resolve;
  });
  let releaseImageFetch!: () => void;
  const imageFetchHold = new Promise<void>((resolve) => {
    releaseImageFetch = resolve;
  });
  t.after(() => {
    releaseImageFetch();
  });

  const fortyReactions = Array.from({ length: 40 }, () => ({
    emoji: 'custom:ce-fox',
    count: 1,
    users: ['u-member'],
  }));

  const { page, pageErrors } = await mountPage(t, {
    initConfig: {
      scope: 'org-1:u-member:s1:1',
      user: { id: 'u-member', name: 'Mira Chen', email: 'mira@deft.test', role: 'member' },
      reactions: fortyReactions,
    },
    onApiRoute: async (route, url) => {
      if (url.pathname === '/api/emoji') {
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify([FOX_ITEM]),
        });
      }
      if (url.pathname === FOX_ITEM.image_url) {
        imageFetches += 1;
        sawImageFetch();
        await withTimeout(imageFetchHold, 'held shared image fetch', 5_000).catch(() => {});
        return route.fulfill({
          status: 200,
          headers: { 'Content-Type': 'image/png', 'Cache-Control': 'private, no-store' },
          body: VALID_PNG,
        });
      }
      return route.fulfill({ status: 404, body: '' });
    },
  });

  await withTimeout(imageFetchArrived, 'shared fox image request', 5_000);
  await waitForFrames(page);
  assert.equal(imageFetches, 1, '40 mounted reactions must start only 1 HTTP fetch');
  releaseImageFetch();

  await page.waitForFunction(() => {
    const imgs = document.querySelectorAll('[data-reaction-token="custom:ce-fox"] img[alt=":party_fox:"]');
    return imgs.length === 40;
  });

  const summary = await evalBounded(page, () => {
    const imgs = [...document.querySelectorAll('[data-reaction-token="custom:ce-fox"] img[alt=":party_fox:"]')];
    const srcs = imgs.map((el) => el.getAttribute('src') ?? '');
    const spies = (window as any).__spies;
    return {
      count: imgs.length,
      uniqueSrcs: [...new Set(srcs)],
      createdCount: spies.createdUrls.length,
      revokedCount: spies.revokedUrls.length,
      imageFetchCount: spies.fetches.filter(
        (f: any) => new URL(f.url).pathname.startsWith('/api/files/emoji/'),
      ).length,
    };
  });

  assert.equal(summary.count, 40);
  assert.equal(summary.uniqueSrcs.length, 1);
  assert.ok(summary.uniqueSrcs[0]?.startsWith('blob:'));
  assert.equal(summary.createdCount, 1);
  assert.equal(summary.revokedCount, 0);
  assert.equal(summary.imageFetchCount, 1);
  assert.equal(imageFetches, 1);
  assert.deepEqual(pageErrors, []);
});

test('reopening picker within idle TTL makes 0 second requests and revokes object URL after idle TTL expires', async (t) => {
  let imageFetches = 0;

  const { page, pageErrors } = await mountPage(t, {
    useClock: true,
    onApiRoute: async (route, url) => {
      if (url.pathname === '/api/emoji') {
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify([FOX_ITEM]),
        });
      }
      if (url.pathname === FOX_ITEM.image_url) {
        imageFetches += 1;
        return route.fulfill({
          status: 200,
          headers: { 'Content-Type': 'image/png', 'Cache-Control': 'private, no-store' },
          body: VALID_PNG,
        });
      }
      return route.fulfill({ status: 404, body: '' });
    },
  });

  const picker = page.getByRole('dialog', { name: 'Emoji' });
  await page.getByRole('button', { name: 'React' }).click();
  await picker.waitFor();
  await picker.getByRole('button', { name: 'Workspace', exact: true }).click();
  const foxImg = picker.locator('img[alt=":party_fox:"]');
  await foxImg.waitFor();
  const firstSrc = await foxImg.getAttribute('src');
  assert.ok(firstSrc?.startsWith('blob:'));
  assert.equal(imageFetches, 1);

  // Close picker and wait 30s (within 45s idle TTL): URL must NOT be revoked.
  await page.keyboard.press('Escape');
  await picker.waitFor({ state: 'detached' });
  await page.clock.fastForward(30_000);
  const revokedBeforeTtl = await evalBounded(page, () => (window as any).__spies.revokedUrls.length);
  assert.equal(revokedBeforeTtl, 0, 'idle URL stays warm before 45s TTL');

  // Reopen picker within TTL: 0 second requests and same blob URL reused.
  await page.getByRole('button', { name: 'React' }).click();
  await picker.waitFor();
  await picker.getByRole('button', { name: 'Workspace', exact: true }).click();
  await foxImg.waitFor();
  assert.equal(await foxImg.getAttribute('src'), firstSrc);
  assert.equal(imageFetches, 1, 'reopening picker within TTL makes 0 second requests');

  // Advancing another 30s while open does not revoke because reopen cancelled the idle timer.
  await page.clock.fastForward(30_000);
  const revokedWhileOpen = await evalBounded(page, () => (window as any).__spies.revokedUrls.length);
  assert.equal(revokedWhileOpen, 0, 'reopening cancelled previous idle timer');

  // Close picker again: still alive at 44s, revoked once 45s TTL expires.
  await page.keyboard.press('Escape');
  await picker.waitFor({ state: 'detached' });
  await page.clock.fastForward(44_000);
  const revokedAt44s = await evalBounded(page, () => (window as any).__spies.revokedUrls.length);
  assert.equal(revokedAt44s, 0);

  await page.clock.fastForward(2_000);
  const revokedAfterTtl = await evalBounded(page, () => [...(window as any).__spies.revokedUrls]);
  assert.deepEqual(revokedAfterTtl, [firstSrc]);

  // Reopening after TTL expiry fetches fresh image.
  await page.getByRole('button', { name: 'React' }).click();
  await picker.waitFor();
  await picker.getByRole('button', { name: 'Workspace', exact: true }).click();
  await foxImg.waitFor();
  assert.equal(imageFetches, 2);
  const secondSrc = await foxImg.getAttribute('src');
  assert.ok(secondSrc?.startsWith('blob:') && secondSrc !== firstSrc);
  assert.deepEqual(pageErrors, []);
});

test('session change, session end, role demotion, deletion, and list removal revoke object URLs immediately before idle TTL', async (t) => {
  let catalog = [FOX_ITEM, PARROT_ITEM];

  const { page, pageErrors } = await mountPage(t, {
    useClock: true,
    initConfig: {
      scope: 'org-1:u-admin:s1:1',
      user: { id: 'u-admin', name: 'Admin User', email: 'admin@deft.test', role: 'admin' },
      reactions: [{ emoji: 'custom:ce-fox', count: 1, users: ['u-admin'] }],
    },
    onApiRoute: async (route, url) => {
      const method = route.request().method();
      if (url.pathname === '/api/emoji' && method === 'GET') {
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify(catalog),
        });
      }
      if (url.pathname.startsWith('/api/emoji/') && method === 'DELETE') {
        const id = decodeURIComponent(url.pathname.slice('/api/emoji/'.length));
        catalog = catalog.filter((item) => item.id !== id);
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ success: true }),
        });
      }
      if (url.pathname === FOX_ITEM.image_url || url.pathname === PARROT_ITEM.image_url) {
        return route.fulfill({
          status: 200,
          headers: { 'Content-Type': 'image/png', 'Cache-Control': 'private, no-store' },
          body: VALID_PNG,
        });
      }
      return route.fulfill({ status: 404, body: '' });
    },
  });

  const foxImg = page.locator('[data-reaction-token="custom:ce-fox"] img[alt=":party_fox:"]');
  await foxImg.waitFor();
  const srcForRemoval = await foxImg.getAttribute('src');
  assert.ok(srcForRemoval?.startsWith('blob:'));

  // 1. Disappearance from workspace list revokes immediately (0ms clock advance).
  catalog = [PARROT_ITEM];
  const removedListRes = page.waitForResponse(
    (res: any) => res.request().method() === 'GET' && new URL(res.url()).pathname === '/api/emoji',
    { timeout: 5_000 },
  );
  await evalBounded(page, () => {
    window.dispatchEvent(new Event('focus'));
  });
  await removedListRes;
  await page.waitForFunction((url: string) => {
    return (window as any).__spies.revokedUrls.includes(url);
  }, srcForRemoval);

  // 2. Deletion revokes immediately (0ms clock advance).
  catalog = [FOX_ITEM, PARROT_ITEM];
  const restoredListRes = page.waitForResponse(
    (res: any) => res.request().method() === 'GET' && new URL(res.url()).pathname === '/api/emoji',
    { timeout: 5_000 },
  );
  await evalBounded(page, () => {
    window.dispatchEvent(new Event('focus'));
  });
  await restoredListRes;
  await foxImg.waitFor();
  const srcForDelete = await foxImg.getAttribute('src');
  assert.ok(srcForDelete?.startsWith('blob:'));

  const picker = page.getByRole('dialog', { name: 'Emoji' });
  await page.getByRole('button', { name: 'React' }).click();
  await picker.waitFor();
  await picker.getByRole('button', { name: 'Workspace', exact: true }).click();
  await picker.getByRole('button', { name: 'Manage', exact: true }).click();
  await picker.getByRole('button', { name: 'Delete :party_fox:', exact: true }).click();
  const afterDeleteList = page.waitForResponse(
    (res: any) => res.request().method() === 'GET' && new URL(res.url()).pathname === '/api/emoji',
    { timeout: 5_000 },
  );
  await picker.getByRole('button', { name: 'Delete', exact: true }).click();
  await afterDeleteList;
  await page.waitForFunction((url: string) => {
    return (window as any).__spies.revokedUrls.includes(url);
  }, srcForDelete);
  await page.locator('[data-reaction-token="custom:ce-fox"] [aria-label="Unavailable emoji"]').waitFor();
  await page.waitForFunction(() => (window as any).__spies.fetches.every((f: any) => f.settled));
  await page.keyboard.press('Escape');
  await picker.waitFor({ state: 'detached' });

  // 3. Role demotion to guest revokes immediately (including idle cached entries).
  catalog = [FOX_ITEM, PARROT_ITEM];
  const reloadBeforeDemote = page.waitForResponse(
    (res: any) => res.request().method() === 'GET' && new URL(res.url()).pathname === '/api/emoji',
    { timeout: 5_000 },
  );
  await evalBounded(page, () => {
    window.dispatchEvent(new Event('focus'));
  });
  await reloadBeforeDemote;
  await foxImg.waitFor();
  const srcForDemotion = await foxImg.getAttribute('src');
  assert.ok(srcForDemotion?.startsWith('blob:'));

  // Demote while reaction is mounted: immediate revoke.
  await evalBounded(page, () => {
    (window as any).__harness.setAuthState({
      user: { id: 'u-admin', name: 'Admin User', email: 'admin@deft.test', role: 'guest' },
    });
  });
  await page.locator('[data-reaction-token="custom:ce-fox"] [aria-label="Unavailable emoji"]').waitFor();
  await page.waitForFunction((url: string) => {
    return (window as any).__spies.revokedUrls.includes(url);
  }, srcForDemotion);

  // 4. Session scope change revokes immediately (even for idle cached entries).
  await evalBounded(page, () => {
    (window as any).__harness.setAuthState({
      user: { id: 'u-admin', name: 'Admin User', email: 'admin@deft.test', role: 'admin' },
    });
  });
  await foxImg.waitFor();
  const srcForScopeChange = await foxImg.getAttribute('src');
  assert.ok(srcForScopeChange?.startsWith('blob:'));
  await evalBounded(page, () => {
    (window as any).__harness.setShowReactions(false);
  });
  await evalBounded(page, () => {
    (window as any).__harness.setAuthState({
      sessionCacheScope: 'org-2:u-other:s2:2',
      orgId: 'org-2',
      user: { id: 'u-other', name: 'Other User', email: 'other@deft.test', role: 'member' },
    });
  });
  await page.waitForFunction((url: string) => {
    return (window as any).__spies.revokedUrls.includes(url);
  }, srcForScopeChange);

  // 5. Session end (onSessionEnd) revokes idle cached entry immediately without changing scope first.
  await evalBounded(page, () => {
    (window as any).__harness.setShowReactions(true);
  });
  await foxImg.waitFor();
  const srcForSessionEnd = await foxImg.getAttribute('src');
  assert.ok(srcForSessionEnd?.startsWith('blob:'));
  await evalBounded(page, () => {
    (window as any).__harness.setShowReactions(false);
  });
  const scopeAfterEnd = await evalBounded(page, () => {
    (window as any).__harness.endSession();
    return (window as any).__harness.getActiveScope();
  });
  assert.equal(scopeAfterEnd, 'org-2:u-other:s2:2', 'scope remained unchanged so onSessionEnd is tested directly');
  await page.waitForFunction((url: string) => {
    return (window as any).__spies.revokedUrls.includes(url);
  }, srcForSessionEnd);
  assert.deepEqual(pageErrors, []);
});

test('failed load is not cached and transient failure retries once on window focus across multiple mounted consumers', async (t) => {
  let foxStatus = 404;
  let foxCalls = 0;
  let parrotStatus = 503;
  let parrotCalls = 0;
  let sawInitialFox404!: () => void;
  const initialFox404Arrived = new Promise<void>((resolve) => {
    sawInitialFox404 = resolve;
  });
  let sawInitialParrot503!: () => void;
  const initialParrot503Arrived = new Promise<void>((resolve) => {
    sawInitialParrot503 = resolve;
  });

  const { page, pageErrors } = await mountPage(t, {
    initConfig: {
      scope: 'org-1:u-member:s1:1',
      user: { id: 'u-member', name: 'Mira Chen', email: 'mira@deft.test', role: 'member' },
      reactions: [
        { emoji: 'custom:ce-fox', count: 1, users: ['u-member'] },
      ],
    },
    onApiRoute: async (route, url) => {
      if (url.pathname === '/api/emoji') {
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify([FOX_ITEM, PARROT_ITEM]),
        });
      }
      if (url.pathname === FOX_ITEM.image_url) {
        foxCalls += 1;
        if (foxStatus !== 200) {
          if (foxCalls === 1) {
            sawInitialFox404();
          }
          return route.fulfill({
            status: foxStatus,
            contentType: 'application/json',
            body: JSON.stringify({ error: 'Not found' }),
          });
        }
        return route.fulfill({
          status: 200,
          headers: { 'Content-Type': 'image/png', 'Cache-Control': 'private, no-store' },
          body: VALID_PNG,
        });
      }
      if (url.pathname === PARROT_ITEM.image_url) {
        parrotCalls += 1;
        if (parrotStatus !== 200) {
          if (parrotCalls === 1) {
            sawInitialParrot503();
          }
          return route.fulfill({
            status: parrotStatus,
            contentType: 'application/json',
            body: JSON.stringify({ error: 'Unavailable' }),
          });
        }
        return route.fulfill({
          status: 200,
          headers: { 'Content-Type': 'image/png', 'Cache-Control': 'private, no-store' },
          body: VALID_PNG,
        });
      }
      return route.fulfill({ status: 404, body: '' });
    },
  });

  // Non-transient 404 waits for the actual 404 response, does not retry on focus, and is NOT cached on remount.
  await withTimeout(initialFox404Arrived, 'initial fox 404 fetch', 5_000);
  await page.locator('[data-reaction-token="custom:ce-fox"] [aria-label="Unavailable emoji"]').waitFor();
  await waitForFrames(page);
  assert.equal(foxCalls, 1);

  const focusListRes = page.waitForResponse(
    (res: any) => new URL(res.url()).pathname === '/api/emoji',
    { timeout: 5_000 },
  );
  await evalBounded(page, () => {
    window.dispatchEvent(new Event('focus'));
  });
  await focusListRes;
  await waitForFrames(page);
  assert.equal(foxCalls, 1, 'non-transient 404 does not auto-retry on focus');

  foxStatus = 200;
  await evalBounded(page, () => {
    (window as any).__harness.setShowReactions(false);
  });
  await evalBounded(page, () => {
    (window as any).__harness.setShowReactions(true);
  });
  await page.locator('[data-reaction-token="custom:ce-fox"] img[alt=":party_fox:"]').waitFor();
  assert.equal(foxCalls, 2, 'remounting after failure retries because failures are never cached');

  // 8 mounted consumers hit transient 503 -> 1 initial fetch, then 1 deduplicated focus retry across all 8.
  const eightParrots = Array.from({ length: 8 }, () => ({
    emoji: 'custom:ce-parrot',
    count: 1,
    users: ['u-member'],
  }));
  await evalBounded(page, (next: typeof eightParrots) => {
    (window as any).__harness.setReactions(next);
  }, eightParrots);

  await withTimeout(initialParrot503Arrived, 'initial parrot 503 fetch', 5_000);
  await page.waitForFunction(() => {
    return document.querySelectorAll('[data-reaction-token="custom:ce-parrot"] [aria-label="Unavailable emoji"]').length === 8;
  });
  await waitForFrames(page);
  assert.equal(parrotCalls, 1, '8 mounted consumers share 1 initial failed fetch');

  parrotStatus = 200;
  const retryParrotRes = page.waitForResponse(
    (res: any) => new URL(res.url()).pathname === PARROT_ITEM.image_url && res.status() === 200,
    { timeout: 5_000 },
  );
  await evalBounded(page, () => {
    window.dispatchEvent(new Event('focus'));
  });
  await retryParrotRes;

  await page.waitForFunction(() => {
    return document.querySelectorAll('[data-reaction-token="custom:ce-parrot"] img[alt=":own_parrot:"]').length === 8;
  });
  await waitForFrames(page);
  assert.equal(parrotCalls, 2, 'window focus triggers exactly 1 retry across all 8 mounted consumers');

  const parrotSrcs = await evalBounded(page, () => {
    const imgs = [...document.querySelectorAll('[data-reaction-token="custom:ce-parrot"] img[alt=":own_parrot:"]')];
    return [...new Set(imgs.map((el) => el.getAttribute('src') ?? ''))];
  });
  assert.equal(parrotSrcs.length, 1);
  assert.ok(parrotSrcs[0]?.startsWith('blob:'));
  assert.deepEqual(pageErrors, []);
});

test('picker with 18 custom emoji caps concurrent image fetches at 6 and cancels queued unstarted loads on close', async (t) => {
  const manyItems = Array.from({ length: 18 }, (_, index) => {
    const suffix = String(index).padStart(12, '0');
    return {
      id: `ce-many-${index}`,
      name: `emoji_${index}`,
      image_url: `/api/files/emoji/aaaaaaaa-aaaa-4aaa-8aaa-${suffix}.png`,
      uploaded_by: 'u-member',
    };
  });

  const requestedPaths: string[] = [];
  const pendingResolvers = new Map<string, () => void>();
  let inFlight = 0;
  let maxInFlight = 0;
  let notifyArrival: (() => void) | null = null;

  const waitForRequestCount = (target: number) =>
    withTimeout(
      new Promise<void>((resolve) => {
        const check = () => {
          if (requestedPaths.length >= target) {
            notifyArrival = null;
            resolve();
          }
        };
        notifyArrival = check;
        check();
      }),
      `request count ${target}`,
      5_000,
    );

  t.after(() => {
    for (const release of pendingResolvers.values()) {
      release();
    }
    pendingResolvers.clear();
  });

  const { page, pageErrors } = await mountPage(t, {
    onApiRoute: async (route, url) => {
      if (url.pathname === '/api/emoji') {
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify(manyItems),
        });
      }
      if (url.pathname.startsWith('/api/files/emoji/')) {
        requestedPaths.push(url.pathname);
        inFlight += 1;
        if (inFlight > maxInFlight) {
          maxInFlight = inFlight;
        }
        notifyArrival?.();
        await new Promise<void>((resolve) => {
          pendingResolvers.set(url.pathname, resolve);
        });
        pendingResolvers.delete(url.pathname);
        inFlight -= 1;
        return route
          .fulfill({
            status: 200,
            headers: { 'Content-Type': 'image/png', 'Cache-Control': 'private, no-store' },
            body: VALID_PNG,
          })
          .catch(() => {});
      }
      return route.fulfill({ status: 404, body: '' });
    },
  });

  const picker = page.getByRole('dialog', { name: 'Emoji' });
  await page.getByRole('button', { name: 'React' }).click();
  await picker.waitFor();
  await picker.getByRole('button', { name: 'Workspace', exact: true }).click();

  // Wait for first 6 concurrent requests and verify cap holds.
  await waitForRequestCount(6);
  await waitForFrames(page);
  assert.equal(requestedPaths.length, 6, 'at most 6 image fetches start initially');
  assert.equal(inFlight, 6);
  assert.equal(maxInFlight, 6);
  assert.deepEqual(
    requestedPaths,
    manyItems.slice(0, 6).map((item) => item.image_url),
  );

  // Release first 2 -> next 2 from FIFO queue start, cap remains 6.
  pendingResolvers.get(manyItems[0]!.image_url)?.();
  pendingResolvers.get(manyItems[1]!.image_url)?.();
  await picker.locator('img[alt=":emoji_0:"]').waitFor();
  await picker.locator('img[alt=":emoji_1:"]').waitFor();
  await waitForRequestCount(8);
  await waitForFrames(page);
  assert.equal(requestedPaths.length, 8);
  assert.equal(maxInFlight, 6);
  assert.deepEqual(
    requestedPaths.slice(6, 8),
    manyItems.slice(6, 8).map((item) => item.image_url),
    'queued loads drain in FIFO order',
  );

  // Close picker while 6 fetches are in flight and 10 are still queued.
  await page.keyboard.press('Escape');
  await picker.waitFor({ state: 'detached' });

  // Release all remaining in-flight routes: zero of the 10 queued unstarted items may start
  // and zero extra blob URLs may be created for aborted in-flight fetches.
  for (const release of [...pendingResolvers.values()]) {
    release();
  }
  await waitForFrames(page);
  assert.equal(requestedPaths.length, 8, 'queued unstarted loads are cancelled cleanly on close');
  assert.equal(maxInFlight, 6);
  const createdAfterClose = await evalBounded(page, () => (window as any).__spies.createdUrls.length);
  assert.equal(
    createdAfterClose,
    2,
    'only the 2 images finished before close create blob URLs; aborted and queued loads create 0',
  );
  assert.deepEqual(pageErrors, []);
});

test('CustomEmojiManager upload preview builds safe blob URL only for allowlisted MIME types and rejects others', async (t) => {
  const { page, pageErrors } = await mountPage(t, {
    onApiRoute: async (route, url) => {
      if (url.pathname === '/api/emoji') {
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify([]),
        });
      }
      return route.fulfill({ status: 404, body: '' });
    },
  });

  // Verify allowlist map and fixed-literal resolver directly.
  const resolverChecks = await evalBounded(page, () => {
    const h = (window as any).__customEmojiHelpers;
    return {
      mapEntries: [...h.ALLOWED_CUSTOM_EMOJI_TYPE_MAP.entries()],
      normalizedPng: h.resolveAllowedCustomEmojiType('IMAGE/PNG; charset=binary'),
      normalizedWebp: h.resolveAllowedCustomEmojiType(' image/webp '),
      rejectedSvg: h.resolveAllowedCustomEmojiType('image/svg+xml'),
      rejectedHtml: h.resolveAllowedCustomEmojiType('text/html'),
      rejectedEmpty: h.resolveAllowedCustomEmojiType(''),
    };
  });
  assert.deepEqual(resolverChecks.mapEntries, [
    ['image/png', 'image/png'],
    ['image/jpeg', 'image/jpeg'],
    ['image/gif', 'image/gif'],
    ['image/webp', 'image/webp'],
  ]);
  assert.equal(resolverChecks.normalizedPng, 'image/png');
  assert.equal(resolverChecks.normalizedWebp, 'image/webp');
  assert.equal(resolverChecks.rejectedSvg, null);
  assert.equal(resolverChecks.rejectedHtml, null);
  assert.equal(resolverChecks.rejectedEmpty, null);

  const picker = page.getByRole('dialog', { name: 'Emoji' });
  await page.getByRole('button', { name: 'React' }).click();
  await picker.waitFor();
  await picker.getByRole('button', { name: 'Workspace', exact: true }).click();
  await picker.getByRole('button', { name: 'Add emoji', exact: true }).click();

  const fileInput = picker.getByLabel('Choose image');
  const previewImg = picker.locator('img[alt="Emoji preview"]');

  // Reject SVG, HTML, empty, and oversized files without creating any blob URL or preview img.
  await fileInput.setInputFiles({
    name: 'evil.svg',
    mimeType: 'image/svg+xml',
    buffer: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>'),
  });
  await waitForFrames(page);
  assert.equal(await previewImg.count(), 0);

  await fileInput.setInputFiles({
    name: 'evil.html',
    mimeType: 'text/html',
    buffer: Buffer.from('<script>alert(1)</script>'),
  });
  await waitForFrames(page);
  assert.equal(await previewImg.count(), 0);

  await fileInput.setInputFiles({
    name: 'empty.png',
    mimeType: 'image/png',
    buffer: Buffer.alloc(0),
  });
  await waitForFrames(page);
  assert.equal(await previewImg.count(), 0);

  await fileInput.setInputFiles({
    name: 'huge.png',
    mimeType: 'image/png',
    buffer: OVERSIZED_PNG,
  });
  await waitForFrames(page);
  assert.equal(await previewImg.count(), 0);

  const createdBeforeValid = await evalBounded(page, () => (window as any).__spies.createdUrls.length);
  assert.equal(createdBeforeValid, 0, 'rejected files must never call URL.createObjectURL');

  // Allowlisted PNG constructs a fresh safe Blob (not raw File) with literal MIME type and blob: URL.
  await fileInput.setInputFiles({
    name: 'safe.png',
    mimeType: 'image/png',
    buffer: VALID_PNG,
  });
  await previewImg.waitFor();
  const safePreviewSrc = await previewImg.getAttribute('src');
  assert.ok(safePreviewSrc?.startsWith('blob:'));

  const blobMeta = await evalBounded(page, () => (window as any).__spies.createdBlobMeta);
  assert.equal(blobMeta.length, 1);
  assert.equal(blobMeta[0].url, safePreviewSrc);
  assert.equal(blobMeta[0].isFile, false, 'preview must construct a fresh safe Blob, never pass raw File');
  assert.equal(blobMeta[0].type, 'image/png');
  assert.equal(blobMeta[0].size, VALID_PNG.length);

  // Switching back to a rejected type clears the preview and revokes the previous safe blob URL immediately.
  await fileInput.setInputFiles({
    name: 'evil-after.svg',
    mimeType: 'image/svg+xml',
    buffer: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>'),
  });
  await previewImg.waitFor({ state: 'detached' });
  await page.waitForFunction((url: string) => {
    return (window as any).__spies.revokedUrls.includes(url);
  }, safePreviewSrc);
  const createdAfterReject = await evalBounded(page, () => (window as any).__spies.createdUrls.length);
  assert.equal(createdAfterReject, 1, 'subsequent rejected file must not create a new blob URL');
  assert.deepEqual(pageErrors, []);
});

test('DELETE 404 immediately revokes cached blob URL before idle TTL and removes deleted emoji from catalog', async (t) => {
  let catalog = [FOX_ITEM, PARROT_ITEM];

  const { page, pageErrors } = await mountPage(t, {
    useClock: true,
    initConfig: {
      scope: 'org-1:u-admin:s1:1',
      user: { id: 'u-admin', name: 'Admin User', email: 'admin@deft.test', role: 'admin' },
      reactions: [{ emoji: 'custom:ce-fox', count: 1, users: ['u-admin'] }],
    },
    onApiRoute: async (route, url) => {
      const method = route.request().method();
      if (url.pathname === '/api/emoji' && method === 'GET') {
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify(catalog),
        });
      }
      if (url.pathname === '/api/emoji/ce-fox' && method === 'DELETE') {
        catalog = [PARROT_ITEM];
        return route.fulfill({
          status: 404,
          contentType: 'application/json',
          body: JSON.stringify({ error: 'Emoji already deleted', code: 'NOT_FOUND' }),
        });
      }
      if (url.pathname === FOX_ITEM.image_url || url.pathname === PARROT_ITEM.image_url) {
        return route.fulfill({
          status: 200,
          headers: { 'Content-Type': 'image/png', 'Cache-Control': 'private, no-store' },
          body: VALID_PNG,
        });
      }
      return route.fulfill({ status: 404, body: '' });
    },
  });

  const foxImg = page.locator('[data-reaction-token="custom:ce-fox"] img[alt=":party_fox:"]');
  await foxImg.waitFor();
  const liveFoxSrc = await foxImg.getAttribute('src');
  assert.ok(liveFoxSrc?.startsWith('blob:'));

  const picker = page.getByRole('dialog', { name: 'Emoji' });
  await page.getByRole('button', { name: 'React' }).click();
  await picker.waitFor();
  await picker.getByRole('button', { name: 'Workspace', exact: true }).click();
  await picker.getByRole('button', { name: 'Manage', exact: true }).click();
  await picker.getByRole('button', { name: 'Delete :party_fox:', exact: true }).click();
  await picker.getByRole('button', { name: 'Delete', exact: true }).click();

  await page.waitForFunction((url: string) => {
    return (window as any).__spies.revokedUrls.includes(url);
  }, liveFoxSrc);
  await page.locator('[data-reaction-token="custom:ce-fox"] [aria-label="Unavailable emoji"]').waitFor();
  await picker.getByText(':party_fox:').waitFor({ state: 'detached' });
  assert.deepEqual(pageErrors, []);
});

test('same-scope role demotion via AuthProvider revokes idle cached blobs and clears scoped /api/emoji SWR cache with all consumers unmounted', async (t) => {
  let serverRole: 'admin' | 'member' | 'guest' = 'admin';
  let holdCatalog = false;
  let sawHeldCatalog!: () => void;
  const heldCatalogArrived = new Promise<void>((resolve) => {
    sawHeldCatalog = resolve;
  });
  let releaseHeldCatalog!: () => void;
  const heldCatalogGate = new Promise<void>((resolve) => {
    releaseHeldCatalog = resolve;
  });
  t.after(() => releaseHeldCatalog());
  const baseUser = {
    id: 'u-admin',
    name: 'Admin User',
    email: 'admin@deft.test',
    avatar_url: null,
    title: null,
    profile_summary: null,
    expertise_tags: null,
    status_emoji: null,
    status_text: null,
    status_expires_at: null,
    timezone: 'UTC',
    notification_keywords: null,
    notification_preferences: null,
    show_read_receipts: true,
  };

  const { page, pageErrors } = await mountPage(t, {
    useClock: true,
    initConfig: {
      useRealAuthProvider: true,
      user: { id: 'u-admin' },
      orgId: 'org-1',
      sid: 's1',
    },
    onApiRoute: async (route, url) => {
      if (url.pathname === '/api/auth/me') {
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            user: { ...baseUser, role: serverRole },
            org: { id: 'org-1', name: 'Deft', slug: 'deft' },
          }),
        });
      }
      if (url.pathname === '/api/emoji') {
        if (holdCatalog) {
          holdCatalog = false;
          sawHeldCatalog();
          await withTimeout(heldCatalogGate, 'held /api/emoji after demotion', 5_000).catch(() => {});
        }
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify([FOX_ITEM]),
        });
      }
      if (url.pathname === FOX_ITEM.image_url) {
        return route.fulfill({
          status: 200,
          headers: { 'Content-Type': 'image/png', 'Cache-Control': 'private, no-store' },
          body: VALID_PNG,
        });
      }
      return route.fulfill({ status: 404, body: '' });
    },
  });

  await page.waitForFunction(() => {
    const state = (window as any).__realAuth?.getState();
    return Boolean(state && !state.loading && state.scope && state.role === 'admin');
  });
  const initialState = await evalBounded(page, () => (window as any).__realAuth.getState());
  assert.ok(initialState.scope);

  // Open picker to load :party_fox:, then close picker so ZERO custom-emoji hooks/components remain mounted.
  const picker = page.getByRole('dialog', { name: 'Emoji' });
  await page.getByRole('button', { name: 'React' }).click();
  await picker.waitFor();
  await picker.getByRole('button', { name: 'Workspace', exact: true }).click();
  const foxImg = picker.locator('img[alt=":party_fox:"]');
  await foxImg.waitFor();
  const idleSrc1 = await foxImg.getAttribute('src');
  assert.ok(idleSrc1?.startsWith('blob:'));

  await evalBounded(page, () => {
    (window as any).__realAuth.setOpen(false);
  });
  await picker.waitFor({ state: 'detached' });
  assert.equal(await evalBounded(page, () => (window as any).__spies.revokedUrls.length), 0);
  const cachedBeforeDemote = await evalBounded(page, () => (window as any).__realAuth.getEmojiCacheEntry());
  assert.equal(Array.isArray(cachedBeforeDemote) && cachedBeforeDemote.length, 1);

  // Demote within the SAME session scope via AuthProvider.refreshUser() while zero consumers are mounted.
  serverRole = 'guest';
  await evalBounded(page, async () => {
    await (window as any).__realAuth.refreshUser();
  });
  const afterRefreshDemote = await evalBounded(page, () => (window as any).__realAuth.getState());
  assert.equal(afterRefreshDemote.scope, initialState.scope, 'session scope must remain identical');
  assert.equal(afterRefreshDemote.role, 'guest');
  await page.waitForFunction((url: string) => {
    return (window as any).__spies.revokedUrls.includes(url);
  }, idleSrc1);
  await page.waitForFunction(() => (window as any).__realAuth.getEmojiCacheEntry() === undefined);

  // Restore member role, open picker while holding GET /api/emoji: zero stale :party_fox: appears before fresh data arrives.
  serverRole = 'member';
  await evalBounded(page, async () => {
    await (window as any).__realAuth.refreshUser();
  });
  holdCatalog = true;
  await evalBounded(page, () => {
    (window as any).__realAuth.setOpen(true);
  });
  await picker.waitFor();
  await withTimeout(heldCatalogArrived, 'held catalog after re-promotion', 5_000);
  await picker.getByRole('button', { name: 'Workspace', exact: true }).click();
  await waitForFrames(page);
  assert.equal(await picker.getByRole('button', { name: ':party_fox:', exact: true }).count(), 0, 'remount must not render stale cached custom emoji names');
  releaseHeldCatalog();
  await foxImg.waitFor();
  const idleSrc2 = await foxImg.getAttribute('src');
  assert.ok(idleSrc2?.startsWith('blob:') && idleSrc2 !== idleSrc1);

  await evalBounded(page, () => {
    (window as any).__realAuth.setOpen(false);
  });
  await picker.waitFor({ state: 'detached' });
  const cachedBeforeReplace = await evalBounded(page, () => (window as any).__realAuth.getEmojiCacheEntry());
  assert.equal(Array.isArray(cachedBeforeReplace) && cachedBeforeReplace.length, 1);

  await evalBounded(page, (demotedUser: Record<string, unknown>) => {
    (window as any).__realAuth.replaceUser(demotedUser);
  }, { ...baseUser, role: 'guest' });
  const afterReplaceDemote = await evalBounded(page, () => (window as any).__realAuth.getState());
  assert.equal(afterReplaceDemote.scope, initialState.scope);
  assert.equal(afterReplaceDemote.role, 'guest');
  await page.waitForFunction((url: string) => {
    return (window as any).__spies.revokedUrls.includes(url);
  }, idleSrc2);
  await page.waitForFunction(() => (window as any).__realAuth.getEmojiCacheEntry() === undefined);
  assert.deepEqual(pageErrors, []);
});

test('in-flight image fetch held across scope change, role demotion, and deletion creates zero blob URLs on late resolution', async (t) => {
  // 1. Held across scope change while the reaction stays mounted.
  {
    let catalog = [FOX_ITEM];
    let sawFetch!: () => void;
    const fetchArrived = new Promise<void>((resolve) => {
      sawFetch = resolve;
    });
    let releaseFetch!: () => void;
    const fetchHold = new Promise<void>((resolve) => {
      releaseFetch = resolve;
    });
    let markFulfillDone!: () => void;
    const fulfillDone = new Promise<void>((resolve) => {
      markFulfillDone = resolve;
    });
    t.after(() => {
      releaseFetch();
    });

    const { page, pageErrors } = await mountPage(t, {
      initConfig: {
        scope: 'org-1:u-admin:s1:1',
        user: { id: 'u-admin', name: 'Admin User', email: 'admin@deft.test', role: 'admin' },
        reactions: [{ emoji: 'custom:ce-fox', count: 1, users: ['u-admin'] }],
      },
      onApiRoute: async (route, url) => {
        if (url.pathname === '/api/emoji') {
          return route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify(catalog),
          });
        }
        if (url.pathname === FOX_ITEM.image_url) {
          sawFetch();
          await withTimeout(fetchHold, 'held scope-change image fetch', 5_000).catch(() => {});
          try {
            await route.fulfill({
              status: 200,
              headers: { 'Content-Type': 'image/png', 'Cache-Control': 'private, no-store' },
              body: VALID_PNG,
            });
          } catch {
            // Request was already aborted in the browser on scope switch.
          } finally {
            markFulfillDone();
          }
          return;
        }
        return route.fulfill({ status: 404, body: '' });
      },
    });

    await withTimeout(fetchArrived, 'in-flight fox fetch before scope change', 5_000);
    // Keep the reaction mounted while switching to org-2 (whose catalog does not contain org-1's emoji).
    catalog = [];
    const scope2CatalogRes = page.waitForResponse(
      (res: any) => new URL(res.url()).pathname === '/api/emoji',
      { timeout: 5_000 },
    );
    await evalBounded(page, () => {
      (window as any).__harness.setAuthState({
        sessionCacheScope: 'org-2:u-other:s2:2',
        orgId: 'org-2',
        user: { id: 'u-other', name: 'Other User', email: 'other@deft.test', role: 'member' },
      });
    });
    await scope2CatalogRes;
    releaseFetch();
    await withTimeout(fulfillDone, 'held scope-change route settlement', 5_000);
    await page.waitForFunction((imagePath: string) => {
      const imgFetches = (window as any).__spies.fetches.filter(
        (f: any) => new URL(f.url, location.href).pathname === imagePath,
      );
      return imgFetches.length === 1 && imgFetches.every((f: any) => f.settled);
    }, FOX_ITEM.image_url);
    await waitForFrames(page);
    const createdCount = await evalBounded(page, () => (window as any).__spies.createdUrls.length);
    assert.equal(createdCount, 0, 'late response after scope change must create 0 blob URLs');
    assert.deepEqual(pageErrors, []);
  }

  // 2. Held across role demotion.
  {
    let sawFetch!: () => void;
    const fetchArrived = new Promise<void>((resolve) => {
      sawFetch = resolve;
    });
    let releaseFetch!: () => void;
    const fetchHold = new Promise<void>((resolve) => {
      releaseFetch = resolve;
    });
    let markFulfillDone!: () => void;
    const fulfillDone = new Promise<void>((resolve) => {
      markFulfillDone = resolve;
    });
    t.after(() => {
      releaseFetch();
    });

    const { page, pageErrors } = await mountPage(t, {
      initConfig: {
        scope: 'org-1:u-admin:s1:1',
        user: { id: 'u-admin', name: 'Admin User', email: 'admin@deft.test', role: 'admin' },
        reactions: [{ emoji: 'custom:ce-fox', count: 1, users: ['u-admin'] }],
      },
      onApiRoute: async (route, url) => {
        if (url.pathname === '/api/emoji') {
          return route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify([FOX_ITEM]),
          });
        }
        if (url.pathname === FOX_ITEM.image_url) {
          sawFetch();
          await withTimeout(fetchHold, 'held demotion image fetch', 5_000).catch(() => {});
          try {
            await route.fulfill({
              status: 200,
              headers: { 'Content-Type': 'image/png', 'Cache-Control': 'private, no-store' },
              body: VALID_PNG,
            });
          } catch {
            // Request was already aborted in the browser on role demotion.
          } finally {
            markFulfillDone();
          }
          return;
        }
        return route.fulfill({ status: 404, body: '' });
      },
    });

    await withTimeout(fetchArrived, 'in-flight fox fetch before demotion', 5_000);
    await evalBounded(page, () => {
      (window as any).__harness.setAuthState({
        user: { id: 'u-admin', name: 'Admin User', email: 'admin@deft.test', role: 'guest' },
      });
    });
    releaseFetch();
    await withTimeout(fulfillDone, 'held demotion route settlement', 5_000);
    await page.waitForFunction((imagePath: string) => {
      const imgFetches = (window as any).__spies.fetches.filter(
        (f: any) => new URL(f.url, location.href).pathname === imagePath,
      );
      return imgFetches.length === 1 && imgFetches.every((f: any) => f.settled);
    }, FOX_ITEM.image_url);
    await waitForFrames(page);
    const createdCount = await evalBounded(page, () => (window as any).__spies.createdUrls.length);
    assert.equal(createdCount, 0, 'late response after role demotion must create 0 blob URLs');
    assert.deepEqual(pageErrors, []);
  }

  // 3. Held across deletion.
  {
    let catalog = [FOX_ITEM];
    let sawFetch!: () => void;
    const fetchArrived = new Promise<void>((resolve) => {
      sawFetch = resolve;
    });
    let releaseFetch!: () => void;
    const fetchHold = new Promise<void>((resolve) => {
      releaseFetch = resolve;
    });
    let markFulfillDone!: () => void;
    const fulfillDone = new Promise<void>((resolve) => {
      markFulfillDone = resolve;
    });
    t.after(() => {
      releaseFetch();
    });

    const { page, pageErrors } = await mountPage(t, {
      initConfig: {
        scope: 'org-1:u-admin:s1:1',
        user: { id: 'u-admin', name: 'Admin User', email: 'admin@deft.test', role: 'admin' },
        reactions: [{ emoji: 'custom:ce-fox', count: 1, users: ['u-admin'] }],
      },
      onApiRoute: async (route, url) => {
        const method = route.request().method();
        if (url.pathname === '/api/emoji' && method === 'GET') {
          return route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify(catalog),
          });
        }
        if (url.pathname === '/api/emoji/ce-fox' && method === 'DELETE') {
          catalog = [];
          return route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({ success: true }),
          });
        }
        if (url.pathname === FOX_ITEM.image_url) {
          sawFetch();
          await withTimeout(fetchHold, 'held deletion image fetch', 5_000).catch(() => {});
          try {
            await route.fulfill({
              status: 200,
              headers: { 'Content-Type': 'image/png', 'Cache-Control': 'private, no-store' },
              body: VALID_PNG,
            });
          } catch {
            // Request was already aborted in the browser on deletion.
          } finally {
            markFulfillDone();
          }
          return;
        }
        return route.fulfill({ status: 404, body: '' });
      },
    });

    await withTimeout(fetchArrived, 'in-flight fox fetch before deletion', 5_000);
    const picker = page.getByRole('dialog', { name: 'Emoji' });
    await page.getByRole('button', { name: 'React' }).click();
    await picker.waitFor();
    await picker.getByRole('button', { name: 'Workspace', exact: true }).click();
    await picker.getByRole('button', { name: 'Manage', exact: true }).click();
    await picker.getByRole('button', { name: 'Delete :party_fox:', exact: true }).click();
    const deleteRes = page.waitForResponse(
      (res: any) => res.request().method() === 'DELETE' && new URL(res.url()).pathname === '/api/emoji/ce-fox',
      { timeout: 5_000 },
    );
    await picker.getByRole('button', { name: 'Delete', exact: true }).click();
    await deleteRes;
    releaseFetch();
    await withTimeout(fulfillDone, 'held deletion route settlement', 5_000);
    await page.waitForFunction((imagePath: string) => {
      const imgFetches = (window as any).__spies.fetches.filter(
        (f: any) => new URL(f.url, location.href).pathname === imagePath,
      );
      return imgFetches.length === 1 && imgFetches.every((f: any) => f.settled);
    }, FOX_ITEM.image_url);
    await waitForFrames(page);
    const createdCount = await evalBounded(page, () => (window as any).__spies.createdUrls.length);
    assert.equal(createdCount, 0, 'late response after deletion must create 0 blob URLs');
    assert.deepEqual(pageErrors, []);
  }
});

test('image fetch passes once: true so network errors make strictly 1 HTTP attempt before focus and 1 on focus retry', async (t) => {
  let foxAttempts = 0;
  let sawFirstFailed!: () => void;
  const firstFailed = new Promise<void>((resolve) => {
    sawFirstFailed = resolve;
  });

  const { page, pageErrors } = await mountPage(t, {
    useClock: true,
    onPageCreated: (createdPage) => {
      createdPage.on('requestfailed', (req: any) => {
        if (new URL(req.url()).pathname === FOX_ITEM.image_url) {
          sawFirstFailed();
        }
      });
    },
    initConfig: {
      scope: 'org-1:u-member:s1:1',
      user: { id: 'u-member', name: 'Mira Chen', email: 'mira@deft.test', role: 'member' },
      reactions: [{ emoji: 'custom:ce-fox', count: 1, users: ['u-member'] }],
    },
    onApiRoute: async (route, url) => {
      if (url.pathname === '/api/emoji') {
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify([FOX_ITEM]),
        });
      }
      if (url.pathname === FOX_ITEM.image_url) {
        foxAttempts += 1;
        if (foxAttempts <= 2) {
          await route.abort('failed');
          return;
        }
        return route.fulfill({
          status: 200,
          headers: { 'Content-Type': 'image/png', 'Cache-Control': 'private, no-store' },
          body: VALID_PNG,
        });
      }
      return route.fulfill({ status: 404, body: '' });
    },
  });

  // Wait for attempt 1 to emit requestfailed and settle in the browser before advancing clock.
  await withTimeout(firstFailed, 'first aborted image fetch', 5_000);
  await page.waitForFunction((imagePath: string) => {
    const imgFetches = (window as any).__spies.fetches.filter(
      (f: any) => new URL(f.url, location.href).pathname === imagePath,
    );
    return imgFetches.length === 1 && imgFetches[0].settled;
  }, FOX_ITEM.image_url);
  await page.locator('[data-reaction-token="custom:ce-fox"] [aria-label="Unavailable emoji"]').waitFor();
  await waitForFrames(page);
  // Advance past api.fetchWithRetry's 1s + 2s backoff timers: with once: true, 0 automatic retries fire.
  await page.clock.fastForward(5_000);
  assert.equal(foxAttempts, 1, 'initial network error must make strictly 1 HTTP attempt');

  // Focus retry also fails with network error: wait for requestfailed + settlement before advancing clock.
  const secondFailed = page.waitForEvent(
    'requestfailed',
    (req: any) => new URL(req.url()).pathname === FOX_ITEM.image_url,
  );
  await evalBounded(page, () => {
    window.dispatchEvent(new Event('focus'));
  });
  await withTimeout(secondFailed, 'second aborted image fetch', 5_000);
  await page.waitForFunction((imagePath: string) => {
    const imgFetches = (window as any).__spies.fetches.filter(
      (f: any) => new URL(f.url, location.href).pathname === imagePath,
    );
    return imgFetches.length === 2 && imgFetches.every((f: any) => f.settled);
  }, FOX_ITEM.image_url);
  await page.locator('[data-reaction-token="custom:ce-fox"] [aria-label="Unavailable emoji"]').waitFor();
  await waitForFrames(page);
  await page.clock.fastForward(5_000);
  assert.equal(foxAttempts, 2, 'focus retry on network error must make strictly 1 HTTP attempt');

  // Next focus retry succeeds and renders the image.
  await evalBounded(page, () => {
    window.dispatchEvent(new Event('focus'));
  });
  await page.locator('[data-reaction-token="custom:ce-fox"] img[alt=":party_fox:"]').waitFor();
  assert.equal(foxAttempts, 3);
  assert.deepEqual(pageErrors, []);
});

test('newly mounted consumer after transient failure adopts existing retry waiters so earlier consumer updates without focus', async (t) => {
  let foxStatus = 503;
  let foxCalls = 0;
  let sawFirst503!: () => void;
  const first503Arrived = new Promise<void>((resolve) => {
    sawFirst503 = resolve;
  });

  const { page, pageErrors } = await mountPage(t, {
    initConfig: {
      scope: 'org-1:u-member:s1:1',
      user: { id: 'u-member', name: 'Mira Chen', email: 'mira@deft.test', role: 'member' },
      reactions: [{ emoji: 'custom:ce-fox', count: 1, users: ['u-member'] }],
    },
    onApiRoute: async (route, url) => {
      if (url.pathname === '/api/emoji') {
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify([FOX_ITEM]),
        });
      }
      if (url.pathname === FOX_ITEM.image_url) {
        foxCalls += 1;
        if (foxStatus !== 200) {
          if (foxCalls === 1) {
            sawFirst503();
          }
          return route.fulfill({
            status: foxStatus,
            contentType: 'application/json',
            body: JSON.stringify({ error: 'Transient error' }),
          });
        }
        return route.fulfill({
          status: 200,
          headers: { 'Content-Type': 'image/png', 'Cache-Control': 'private, no-store' },
          body: VALID_PNG,
        });
      }
      return route.fulfill({ status: 404, body: '' });
    },
  });

  await withTimeout(first503Arrived, 'initial 503 fox fetch', 5_000);
  await page.locator('[data-reaction-index="0"] [aria-label="Unavailable emoji"]').waitFor();
  await waitForFrames(page);
  assert.equal(foxCalls, 1);

  // Server recovers; mount a second consumer WITHOUT firing window focus.
  foxStatus = 200;
  await evalBounded(page, () => {
    (window as any).__harness.setReactions([
      { emoji: 'custom:ce-fox', count: 1, users: ['u-member'] },
      { emoji: 'custom:ce-fox', count: 2, users: ['u-other'] },
    ]);
  });

  // Both the newly mounted consumer AND the earlier failed consumer update immediately without focus.
  const firstImg = page.locator('[data-reaction-index="0"] img[alt=":party_fox:"]');
  const secondImg = page.locator('[data-reaction-index="1"] img[alt=":party_fox:"]');
  await firstImg.waitFor();
  await secondImg.waitFor();
  const src0 = await firstImg.getAttribute('src');
  const src1 = await secondImg.getAttribute('src');
  assert.ok(src0?.startsWith('blob:'));
  assert.equal(src0, src1);
  assert.equal(foxCalls, 2);

  // Subsequent window focus makes 0 extra image fetches because the stale retry waiter bucket was cleared on adoption.
  const focusCatalogRes = page.waitForResponse(
    (res: any) => new URL(res.url()).pathname === '/api/emoji',
    { timeout: 5_000 },
  );
  await evalBounded(page, () => {
    window.dispatchEvent(new Event('focus'));
  });
  await focusCatalogRes;
  await waitForFrames(page);
  assert.equal(foxCalls, 2);
  assert.deepEqual(pageErrors, []);
});

test('401 and 403 image responses immediately clear sibling cached blobs in the same scope', async (t) => {
  let parrotStatus = 403;
  let refreshCalls = 0;
  let parrot401Calls = 0;
  const makeSessionJwt = (extra: Record<string, unknown> = {}) => {
    const payload = Buffer.from(
      JSON.stringify({
        id: 'u-member',
        org_id: 'org-1',
        sid: 'org-1:u-member:s1:1',
        ...extra,
      }),
    ).toString('base64');
    return `h.${payload}.s`;
  };
  const initialRefreshToken = makeSessionJwt({ kind: 'refresh-1' });
  const freshAccessToken = makeSessionJwt({ kind: 'access-2' });
  const freshRefreshToken = makeSessionJwt({ kind: 'refresh-2' });
  let sawSecondParrot401!: () => void;
  const secondParrot401Arrived = new Promise<void>((resolve) => {
    sawSecondParrot401 = resolve;
  });

  const { page, pageErrors } = await mountPage(t, {
    useClock: true,
    initConfig: {
      scope: 'org-1:u-member:s1:1',
      user: { id: 'u-member', name: 'Mira Chen', email: 'mira@deft.test', role: 'member' },
      reactions: [{ emoji: 'custom:ce-fox', count: 1, users: ['u-member'] }],
    },
    onApiRoute: async (route, url) => {
      if (url.pathname === '/api/auth/refresh' && route.request().method() === 'POST') {
        refreshCalls += 1;
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            accessToken: freshAccessToken,
            refreshToken: freshRefreshToken,
          }),
        });
      }
      if (url.pathname === '/api/emoji') {
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify([FOX_ITEM, PARROT_ITEM]),
        });
      }
      if (url.pathname === FOX_ITEM.image_url) {
        return route.fulfill({
          status: 200,
          headers: { 'Content-Type': 'image/png', 'Cache-Control': 'private, no-store' },
          body: VALID_PNG,
        });
      }
      if (url.pathname === PARROT_ITEM.image_url) {
        if (parrotStatus === 401) {
          parrot401Calls += 1;
          if (parrot401Calls === 2) {
            sawSecondParrot401();
          }
        }
        return route.fulfill({
          status: parrotStatus,
          contentType: 'application/json',
          body: JSON.stringify({ error: 'Access denied' }),
        });
      }
      return route.fulfill({ status: 404, body: '' });
    },
  });

  // Load sibling fox image first.
  const foxImg = page.locator('[data-reaction-token="custom:ce-fox"] img[alt=":party_fox:"]');
  await foxImg.waitFor();
  const foxSrc1 = await foxImg.getAttribute('src');
  assert.ok(foxSrc1?.startsWith('blob:'));

  // Mounting parrot triggers 403 -> immediately revokes mounted sibling foxSrc1 before idle TTL.
  const parrot403 = page.waitForResponse(
    (res: any) => new URL(res.url()).pathname === PARROT_ITEM.image_url && res.status() === 403,
    { timeout: 5_000 },
  );
  await evalBounded(page, () => {
    (window as any).__harness.setReactions([
      { emoji: 'custom:ce-fox', count: 1, users: ['u-member'] },
      { emoji: 'custom:ce-parrot', count: 1, users: ['u-member'] },
    ]);
  });
  await parrot403;
  await page.waitForFunction((url: string) => {
    return (window as any).__spies.revokedUrls.includes(url);
  }, foxSrc1);
  await page.locator('[data-reaction-token="custom:ce-fox"] [aria-label="Unavailable emoji"]').waitFor();
  await page.locator('[data-reaction-token="custom:ce-parrot"] [aria-label="Unavailable emoji"]').waitFor();

  // Remount fox fresh to load foxSrc2, seed a valid refresh token, then unmount fox so foxSrc2 sits idle.
  await evalBounded(page, (refreshToken: string) => {
    localStorage.setItem('deft-refresh-token', refreshToken);
    (window as any).__harness.setShowReactions(false);
  }, initialRefreshToken);
  await evalBounded(page, () => {
    (window as any).__harness.setReactions([{ emoji: 'custom:ce-fox', count: 1, users: ['u-member'] }]);
    (window as any).__harness.setShowReactions(true);
  });
  await foxImg.waitFor();
  const foxSrc2 = await foxImg.getAttribute('src');
  assert.ok(foxSrc2?.startsWith('blob:') && foxSrc2 !== foxSrc1);

  // Trigger 401 on parrot: /api/auth/refresh succeeds with a fresh access token, the retry ALSO returns 401,
  // session stays intact (no redirect to /login?expired=1), and the image-specific 401 handler revokes foxSrc2.
  parrotStatus = 401;
  const refreshRes = page.waitForResponse(
    (res: any) => new URL(res.url()).pathname === '/api/auth/refresh' && res.status() === 200,
    { timeout: 5_000 },
  );
  await evalBounded(page, () => {
    (window as any).__harness.setReactions([{ emoji: 'custom:ce-parrot', count: 1, users: ['u-member'] }]);
  });
  await refreshRes;
  await withTimeout(secondParrot401Arrived, 'post-refresh 401 parrot fetch', 5_000);
  await page.waitForFunction((url: string) => {
    return (window as any).__spies.revokedUrls.includes(url);
  }, foxSrc2);
  await page.locator('[data-reaction-token="custom:ce-parrot"] [aria-label="Unavailable emoji"]').waitFor();

  const sessionState = await evalBounded(page, () => ({
    pathname: window.location.pathname,
    search: window.location.search,
    accessToken: localStorage.getItem('deft-access-token'),
    refreshToken: localStorage.getItem('deft-refresh-token'),
    scope: (window as any).__harness.getActiveScope(),
  }));
  assert.equal(refreshCalls, 1, '401 interceptor refreshed once using seeded refresh token');
  assert.equal(parrot401Calls, 2, 'parrot image received 401 before and after token refresh');
  assert.equal(sessionState.pathname, '/', 'must not redirect to /login?expired=1');
  assert.equal(sessionState.search, '', 'must not append ?expired=1');
  assert.equal(sessionState.accessToken, freshAccessToken, 'session access token remained active');
  assert.equal(sessionState.refreshToken, freshRefreshToken, 'session refresh token remained active');
  assert.equal(sessionState.scope, 'org-1:u-member:s1:1', 'session scope remained intact');
  assert.deepEqual(pageErrors, []);
});

for (const [label, viewport, isPhone] of [
  ['desktop 1280x800', { width: 1280, height: 800 }, false],
  ['phone 390x844', { width: 390, height: 844 }, true],
] as const) {
  test(`all 9 category tabs fit inside 300px picker without horizontal scroll or clipping (${label})`, async (t) => {
    const { page, pageErrors } = await mountPage(t, {
      viewport,
      onApiRoute: async (route, url) => {
        if (url.pathname === '/api/emoji') {
          return route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify([FOX_ITEM]),
          });
        }
        if (url.pathname === FOX_ITEM.image_url) {
          return route.fulfill({
            status: 200,
            headers: { 'Content-Type': 'image/png', 'Cache-Control': 'private, no-store' },
            body: VALID_PNG,
          });
        }
        return route.fulfill({ status: 404, body: '' });
      },
    });

    await page.getByRole('button', { name: 'React' }).click();
    const picker = page.getByRole('dialog', { name: 'Emoji' });
    await picker.waitFor();
    await picker.getByRole('button', { name: 'Workspace', exact: true }).click();
    await picker.locator('img[alt=":party_fox:"]').waitFor();
    await waitForFrames(page);

    const geometry = await evalBounded(page, () => {
      const dialog = document.querySelector('[role="dialog"][aria-label="Emoji"]') as HTMLElement | null;
      const tabRow = dialog?.querySelector('[data-emoji-tabs]') as HTMLElement | null;
      if (!dialog || !tabRow) {
        return null;
      }
      const dialogRect = dialog.getBoundingClientRect();
      const rowRect = tabRow.getBoundingClientRect();
      const tabs = [...tabRow.querySelectorAll('button')].map((button) => {
        const rect = button.getBoundingClientRect();
        return {
          label: button.getAttribute('aria-label') ?? '',
          left: rect.left,
          right: rect.right,
          width: rect.width,
          height: rect.height,
        };
      });
      return {
        dialogWidth: dialogRect.width,
        scrollWidth: tabRow.scrollWidth,
        clientWidth: tabRow.clientWidth,
        rowLeft: rowRect.left,
        rowRight: rowRect.right,
        tabs,
      };
    });

    assert.ok(geometry, 'picker tab row must be rendered');
    assert.ok(geometry.dialogWidth <= 300.5, `picker width must stay at 300px, got ${geometry.dialogWidth}`);
    assert.ok(
      geometry.scrollWidth <= geometry.clientWidth,
      `tab row must not scroll sideways: scrollWidth=${geometry.scrollWidth}, clientWidth=${geometry.clientWidth}`,
    );
    assert.equal(geometry.tabs.length, 9, 'expected 8 built-in tabs plus Workspace tab');
    assert.equal(geometry.tabs[8]?.label, 'Workspace');
    assert.ok(
      geometry.tabs[0]!.left >= geometry.rowLeft - 0.5,
      `first tab cut off at left edge: tab.left=${geometry.tabs[0]!.left}, row.left=${geometry.rowLeft}`,
    );
    assert.ok(
      geometry.tabs[8]!.right <= geometry.rowRight + 0.5,
      `Workspace tab cut off at right edge: tab.right=${geometry.tabs[8]!.right}, row.right=${geometry.rowRight}`,
    );
    for (const tab of geometry.tabs) {
      assert.ok(tab.width >= 24, `tab ${tab.label} width must be >= 24px, got ${tab.width}`);
      if (isPhone) {
        assert.ok(tab.height >= 44, `phone tab ${tab.label} height must be >= 44px, got ${tab.height}`);
      }
    }
    assert.deepEqual(pageErrors, []);
  });
}

test('404 on custom emoji file shows neutral fallback without name and immediately revalidates catalog to clear cached blobs and names', async (t) => {
  let catalog = [FOX_ITEM, PARROT_ITEM];
  let catalogCalls = 0;
  let parrotStatus = 404;

  const { page, pageErrors } = await mountPage(t, {
    useClock: true,
    initConfig: {
      scope: 'org-1:u-member:s1:1',
      user: { id: 'u-member', name: 'Mira Chen', email: 'mira@deft.test', role: 'member' },
      reactions: [{ emoji: 'custom:ce-fox', count: 1, users: ['u-member'] }],
    },
    onApiRoute: async (route, url) => {
      if (url.pathname === '/api/emoji') {
        catalogCalls += 1;
        return route.fulfill({
          status: 200,
          headers: { 'Content-Type': 'application/json', 'Cache-Control': 'private, no-store' },
          body: JSON.stringify(catalog),
        });
      }
      if (url.pathname === FOX_ITEM.image_url) {
        return route.fulfill({
          status: 200,
          headers: { 'Content-Type': 'image/png', 'Cache-Control': 'private, no-store' },
          body: VALID_PNG,
        });
      }
      if (url.pathname === PARROT_ITEM.image_url) {
        return route.fulfill({
          status: parrotStatus,
          headers: { 'Content-Type': 'application/json', 'Cache-Control': 'private, no-store' },
          body: JSON.stringify({ error: 'Emoji not found', code: 'NOT_FOUND' }),
        });
      }
      return route.fulfill({ status: 404, body: '' });
    },
  });

  // Member loads :party_fox: first while active.
  const foxImg = page.locator('[data-reaction-token="custom:ce-fox"] img[alt=":party_fox:"]');
  await foxImg.waitFor();
  const foxSrc = await foxImg.getAttribute('src');
  assert.ok(foxSrc?.startsWith('blob:'));
  assert.equal(catalogCalls, 1);

  // Server demotes member while the room stays open: GET /api/emoji now returns [] and uncached file returns 404.
  catalog = [];
  parrotStatus = 404;

  const revalidateRes = page.waitForResponse(
    (res: any) => res.request().method() === 'GET' && new URL(res.url()).pathname === '/api/emoji',
    { timeout: 5_000 },
  );
  await evalBounded(page, () => {
    (window as any).__harness.setReactions([
      { emoji: 'custom:ce-fox', count: 1, users: ['u-member'] },
      { emoji: 'custom:ce-parrot', count: 1, users: ['u-other'] },
    ]);
  });
  await revalidateRes;

  // Both reactions render neutral Unavailable emoji fallback with no custom emoji names anywhere in the DOM.
  await page.locator('[data-reaction-token="custom:ce-parrot"] [aria-label="Unavailable emoji"]').waitFor();
  await page.locator('[data-reaction-token="custom:ce-fox"] [aria-label="Unavailable emoji"]').waitFor();

  // Previously cached sibling blob URL is revoked immediately (0ms clock advance).
  await page.waitForFunction((url: string) => (window as any).__spies.revokedUrls.includes(url), foxSrc);

  const domTextAndAttrs = await evalBounded(page, () => {
    const row = document.querySelector('[data-testid="reaction-row"]');
    return {
      text: row?.textContent ?? '',
      html: row?.innerHTML ?? '',
    };
  });
  assert.equal(domTextAndAttrs.text.includes('party_fox'), false);
  assert.equal(domTextAndAttrs.html.includes('party_fox'), false);
  assert.equal(domTextAndAttrs.text.includes('own_parrot'), false);
  assert.equal(domTextAndAttrs.html.includes('own_parrot'), false);

  // No revalidation loop after the empty catalog settles.
  await waitForFrames(page);
  assert.equal(catalogCalls, 2);
  assert.deepEqual(pageErrors, []);
});

test('multiple simultaneous useCustomEmoji consumers coalesce a 404 image response into strictly 1 catalog refetch', async (t) => {
  let catalog = [FOX_ITEM, PARROT_ITEM];
  let catalogCalls = 0;

  const { page, pageErrors } = await mountPage(t, {
    initConfig: {
      scope: 'org-1:u-member:s1:1',
      user: { id: 'u-member', name: 'Mira Chen', email: 'mira@deft.test', role: 'member' },
      reactions: [{ emoji: 'custom:ce-fox', count: 1, users: ['u-member'] }],
      extraConsumers: 2,
    },
    onApiRoute: async (route, url) => {
      if (url.pathname === '/api/emoji') {
        catalogCalls += 1;
        return route.fulfill({
          status: 200,
          headers: { 'Content-Type': 'application/json', 'Cache-Control': 'private, no-store' },
          body: JSON.stringify(catalog),
        });
      }
      if (url.pathname === FOX_ITEM.image_url) {
        return route.fulfill({
          status: 200,
          headers: { 'Content-Type': 'image/png', 'Cache-Control': 'private, no-store' },
          body: VALID_PNG,
        });
      }
      if (url.pathname === PARROT_ITEM.image_url) {
        return route.fulfill({
          status: 404,
          headers: { 'Content-Type': 'application/json', 'Cache-Control': 'private, no-store' },
          body: JSON.stringify({ error: 'Emoji not found', code: 'NOT_FOUND' }),
        });
      }
      return route.fulfill({ status: 404, body: '' });
    },
  });

  // Wait for all 3 mounted useCustomEmoji consumers (ReactionRow + 2 extra consumers) to finish initial load.
  const foxImg = page.locator('[data-reaction-token="custom:ce-fox"] img[alt=":party_fox:"]');
  await foxImg.waitFor();
  const foxSrc = await foxImg.getAttribute('src');
  assert.ok(foxSrc?.startsWith('blob:'));
  await page.waitForFunction(() => {
    const extras = [...document.querySelectorAll('[data-extra-consumer]')];
    return extras.length === 2 && extras.every((el) => el.getAttribute('data-item-count') === '2');
  });
  await page.waitForFunction(() => {
    const emojiFetches = (window as any).__spies.fetches.filter(
      (f: any) => new URL(f.url, location.href).pathname === '/api/emoji',
    );
    return emojiFetches.length >= 1 && emojiFetches.every((f: any) => f.settled);
  });
  await waitForFrames(page);
  const callsBefore404 = catalogCalls;

  // Trigger a 404 image response while all 3 consumers subscribe to the same scoped key.
  catalog = [];
  const revalidateRes = page.waitForResponse(
    (res: any) => res.request().method() === 'GET' && new URL(res.url()).pathname === '/api/emoji',
    { timeout: 5_000 },
  );
  await evalBounded(page, () => {
    (window as any).__harness.setReactions([
      { emoji: 'custom:ce-fox', count: 1, users: ['u-member'] },
      { emoji: 'custom:ce-parrot', count: 1, users: ['u-other'] },
    ]);
  });
  await revalidateRes;

  await page.locator('[data-reaction-token="custom:ce-parrot"] [aria-label="Unavailable emoji"]').waitFor();
  await page.locator('[data-reaction-token="custom:ce-fox"] [aria-label="Unavailable emoji"]').waitFor();
  await page.waitForFunction((url: string) => (window as any).__spies.revokedUrls.includes(url), foxSrc);
  await page.waitForFunction(() => {
    const extras = [...document.querySelectorAll('[data-extra-consumer]')];
    return extras.length === 2 && extras.every((el) => el.getAttribute('data-item-count') === '0');
  });
  await waitForFrames(page);

  assert.equal(catalogCalls - callsBefore404, 1, '3 simultaneous consumers must coalesce 404 into strictly 1 GET /api/emoji');
  assert.deepEqual(pageErrors, []);
});

test('persistent 404 whose row stays listed in /api/emoji fires at most 1 revalidation and does not loop', async (t) => {
  const catalog = [FOX_ITEM, PARROT_ITEM];
  let catalogCalls = 0;
  let parrotImageCalls = 0;

  const { page, pageErrors } = await mountPage(t, {
    useClock: true,
    initConfig: {
      scope: 'org-1:u-member:s1:1',
      user: { id: 'u-member', name: 'Mira Chen', email: 'mira@deft.test', role: 'member' },
      reactions: [{ emoji: 'custom:ce-fox', count: 1, users: ['u-member'] }],
      extraConsumers: 2,
    },
    onApiRoute: async (route, url) => {
      if (url.pathname === '/api/emoji') {
        catalogCalls += 1;
        return route.fulfill({
          status: 200,
          headers: { 'Content-Type': 'application/json', 'Cache-Control': 'private, no-store' },
          body: JSON.stringify(catalog),
        });
      }
      if (url.pathname === FOX_ITEM.image_url) {
        return route.fulfill({
          status: 200,
          headers: { 'Content-Type': 'image/png', 'Cache-Control': 'private, no-store' },
          body: VALID_PNG,
        });
      }
      if (url.pathname === PARROT_ITEM.image_url) {
        parrotImageCalls += 1;
        return route.fulfill({
          status: 404,
          headers: { 'Content-Type': 'application/json', 'Cache-Control': 'private, no-store' },
          body: JSON.stringify({ error: 'Emoji not found', code: 'NOT_FOUND' }),
        });
      }
      return route.fulfill({ status: 404, body: '' });
    },
  });

  // Wait for initial load to settle across all mounted consumers.
  await page.locator('[data-reaction-token="custom:ce-fox"] img[alt=":party_fox:"]').waitFor();
  await page.waitForFunction(() => {
    const extras = [...document.querySelectorAll('[data-extra-consumer]')];
    return extras.length === 2 && extras.every((el) => el.getAttribute('data-item-count') === '2');
  });
  await page.waitForFunction(() => {
    const emojiFetches = (window as any).__spies.fetches.filter(
      (f: any) => new URL(f.url, location.href).pathname === '/api/emoji',
    );
    return emojiFetches.length >= 1 && emojiFetches.every((f: any) => f.settled);
  });
  await waitForFrames(page);
  const callsBefore404 = catalogCalls;

  // Mount parrot whose image persistently returns 404 while GET /api/emoji continues listing PARROT_ITEM.
  const revalidateRes = page.waitForResponse(
    (res: any) => res.request().method() === 'GET' && new URL(res.url()).pathname === '/api/emoji',
    { timeout: 5_000 },
  );
  await evalBounded(page, () => {
    (window as any).__harness.setReactions([
      { emoji: 'custom:ce-fox', count: 1, users: ['u-member'] },
      { emoji: 'custom:ce-parrot', count: 1, users: ['u-other'] },
    ]);
  });
  await revalidateRes;

  await page.locator('[data-reaction-token="custom:ce-parrot"] [aria-label="Unavailable emoji"]').waitFor();
  await waitForFrames(page);
  await page.clock.fastForward(10_000);
  await waitForFrames(page);

  assert.equal(parrotImageCalls, 1, 'persistent 404 image must not be refetched in a loop');
  assert.equal(catalogCalls - callsBefore404, 1, 'persistent 404 must trigger at most 1 catalog revalidation');
  const parrotHtml = await page.locator('[data-reaction-token="custom:ce-parrot"]').innerHTML();
  assert.equal(parrotHtml.includes('own_parrot'), false, 'fallback must not expose custom emoji name');
  assert.deepEqual(pageErrors, []);
});
