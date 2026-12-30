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
import { AuthContext } from './src/lib/auth-context';
import { setActiveSessionCacheScope } from './src/lib/session-cache';
import { displayEmoji } from './src/lib/emoji-data';
import { EmojiPicker } from './src/components/emoji-picker';
import { CustomEmojiReaction } from './src/components/custom-emoji';
import {
  isValidCustomEmojiImageUrl,
  isValidCustomEmojiName,
  parseCustomEmojiToken,
  searchCustomEmoji,
  useCustomEmoji,
  validateCustomEmojiRows,
} from './src/hooks/use-custom-emoji';

window.__customEmojiHelpers = {
  isValidCustomEmojiName,
  isValidCustomEmojiImageUrl,
  parseCustomEmojiToken,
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
      {reactions.map((reaction) => (
        <button
          key={reaction.emoji}
          type="button"
          className="deft-chip justify-center"
          data-reaction-token={reaction.emoji}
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

function Harness() {
  const initial = window.__initConfig || {};
  const [auth, setAuth] = useState(() => {
    const scope = initial.scope ?? 'org-1:u-member:s1:1';
    setActiveSessionCacheScope(scope);
    if (scope && initial.user?.id) {
      localStorage.setItem('deft-access-token', makeToken(initial.user.id, initial.orgId || 'org-1', scope));
    }
    return {
      user: initial.user ?? { id: 'u-member', name: 'Mira Chen', email: 'mira@deft.test', role: 'member' },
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
      setActiveSessionCacheScope(nextScope);
      const nextUser = next.user !== undefined ? next.user : current.user;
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
    setReactions(next) { setReactions(next); },
    setShowReactions(next) { setShowReactions(next); },
    getToggled() { return toggled; },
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
        <output id="picked">{picked}</output>
        <output id="toggled">{JSON.stringify(toggled)}</output>
      </main>
    </AuthContext.Provider>
  );
}

createRoot(document.getElementById('root')).render(<Harness />);
`;

const SPY_INIT_SCRIPT = `
(() => {
  const fetches = [];
  const createdUrls = [];
  const revokedUrls = [];
  window.__spies = { fetches, createdUrls, revokedUrls };

  const origFetch = window.fetch.bind(window);
  window.fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof Request ? input.url : String(input);
    const method = (init?.method || (input instanceof Request ? input.method : 'GET')).toUpperCase();
    const headers = new Headers(init?.headers || (input instanceof Request ? input.headers : undefined));
    fetches.push({
      url,
      method,
      cache: init?.cache ?? null,
      auth: headers.get('authorization'),
    });
    const res = await origFetch(input, init);
    if (window.__stallNextUpload403Body && method === 'POST' && new URL(url, location.href).pathname === '/api/emoji' && res.status === 403) {
      window.__stallNextUpload403Body = false;
      let release;
      const bodyHold = new Promise((resolve) => { release = resolve; });
      const timer = setTimeout(() => release(), 5000);
      window.__releaseStalled403Body = () => { clearTimeout(timer); release(); };
      const origJson = res.json.bind(res);
      res.json = async () => { await bodyHold; return origJson(); };
    }
    return res;
  };

  const origCreate = URL.createObjectURL.bind(URL);
  const origRevoke = URL.revokeObjectURL.bind(URL);
  URL.createObjectURL = (obj) => {
    const url = origCreate(obj);
    createdUrls.push(url);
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
  const result = await build({
    stdin: { resolveDir: web, loader: 'tsx', contents: HARNESS },
    bundle: true,
    write: false,
    platform: 'browser',
    format: 'iife',
    jsx: 'automatic',
    banner: { js: 'var process = { env: {} };' },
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

  // Restore member role so fox reloads, then test unmount revocation.
  await evalBounded(page, () => (window as any).__harness.setAuthState({ user: { id: 'u-member', name: 'Mira Chen', email: 'mira@deft.test', role: 'member' } }));
  await foxImg.waitFor();
  await evalBounded(page, () => (window as any).__harness.setShowReactions(false));
  await page.waitForFunction(() => (window as any).__spies.revokedUrls.length === (window as any).__spies.createdUrls.length);

  // Remount, verify focus revalidation clearing stale rows when server returns empty catalog (removal revokes blob URL).
  await evalBounded(page, () => {
    (window as any).__harness.setReactions([{ emoji: 'custom:ce-fox', count: 1, users: ['u-member'] }]);
    (window as any).__harness.setShowReactions(true);
  });
  await foxImg.waitFor();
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
  await submitBtn.click();
  await picker.getByRole('alert').filter({ hasText: /256 KB/i }).waitFor();
  assert.equal(uploadCalls, 0);

  // Valid file creates 40px preview blob URL and revokes previous preview URL.
  await fileInput.setInputFiles({ name: 'fox.png', mimeType: 'image/png', buffer: VALID_PNG });
  await picker.locator('img[alt="Emoji preview"]').waitFor();
  await page.waitForFunction(() => (window as any).__spies.revokedUrls.length >= 1);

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

  // Promote to admin -> Delete :party_fox: appears; capture live reaction blob URL after role update.
  await evalBounded(page, () => (window as any).__harness.setAuthState({
    user: { id: 'u-member', name: 'Mira Chen', email: 'mira@deft.test', role: 'admin' },
  }));
  const deleteFoxBtn = picker.getByRole('button', { name: 'Delete :party_fox:', exact: true });
  await deleteFoxBtn.waitFor();
  await page.waitForFunction((prev: string) => {
    const src = document.querySelector('[data-reaction-token="custom:ce-fox"] img[alt=":party_fox:"]')?.getAttribute('src');
    return Boolean(src && src.startsWith('blob:') && src !== prev);
  }, initialFoxSrc);
  const foxSrcBeforeDelete = await foxReactionImg.getAttribute('src');
  assert.ok(foxSrcBeforeDelete?.startsWith('blob:') && foxSrcBeforeDelete !== initialFoxSrc);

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
