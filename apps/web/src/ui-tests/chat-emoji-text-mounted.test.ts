import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test, { after, before, type TestContext } from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { appHtml, appStyles } from '../../test/mounted/app-styles';

// Mounted browser tests for composer :shortcode: insertion and safe inline custom emoji rendering.
const web = fileURLToPath(new URL('../..', import.meta.url));
const require = createRequire(path.join(web, 'package.json'));
const { chromium } = require('playwright');
const { build } = require('esbuild');

const VALID_PNG_A = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);
const VALID_PNG_B = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64',
);

const FOX_V1_UUID = '11111111-1111-4111-8111-111111111111';
const FOX_V2_UUID = '22222222-2222-4222-8222-222222222222';
const PARROT_UUID = '33333333-3333-4333-8333-333333333333';

const FOX_V1 = { id: 'ce-fox-v1', name: 'party_fox', image_url: `/api/files/emoji/${FOX_V1_UUID}.png`, uploaded_by: 'u-other' };
const FOX_V2 = { id: 'ce-fox-v2', name: 'party_fox', image_url: `/api/files/emoji/${FOX_V2_UUID}.png`, uploaded_by: 'u-member' };
const PARROT = { id: 'ce-parrot', name: 'own_parrot', image_url: `/api/files/emoji/${PARROT_UUID}.png`, uploaded_by: 'u-member' };

const NEXT_STUBS: Record<string, string> = {
  'next/link': "import { createElement } from 'react'; export default function Link({ href, children, prefetch, ...rest }) { return createElement('a', { href, ...rest }, children); }",
  'next/image': "import { createElement } from 'react'; export default function Image({ priority, fill, ...rest }) { return createElement('img', rest); }",
  'next/dynamic': 'export default function dynamic() { return function Dynamic() { return null; }; }',
};

const HARNESS = `
import React, { StrictMode, useMemo, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { AuthContext } from './src/lib/auth-context';
import {
  setActiveSessionCacheScope,
  setActiveSessionRole,
} from './src/lib/session-cache';
import { clearSessionLocalData } from './src/lib/session-local-data';
import { messageSender } from './src/lib/message-sender';
import { decorateSpaceChatHtml } from './src/lib/chat-links';
import { parseCustomEmojiToken, useCustomEmoji } from './src/hooks/use-custom-emoji';
import { CustomEmojiReaction } from './src/components/custom-emoji';
import { RichComposer } from './src/components/rich-composer';
import { NativeMentionContent } from './src/components/native-mention-content';
import { NativeMentionMarkdown } from './src/components/native-mention-markdown';
import { ThreadMessageContent } from './src/components/thread-panel';
import {
  CUSTOM_SHORTCODE_RE,
  MAX_INLINE_CUSTOM_EMOJI_PER_MESSAGE,
  buildCustomEmojiByName,
  hasCustomShortcodeCandidate,
  isEligibleCustomEmojiMessage,
  renderCustomEmojiChildren,
  splitCustomEmojiText,
} from './src/components/chat-emoji-text';

window.__emojiTextHelpers = {
  CUSTOM_SHORTCODE_RE,
  MAX_INLINE_CUSTOM_EMOJI_PER_MESSAGE,
  hasCustomShortcodeCandidate,
  buildCustomEmojiByName,
  splitCustomEmojiText,
  isEligibleCustomEmojiMessage,
};

function makeToken(userId, orgId, sid) {
  return 'h.' + btoa(JSON.stringify({ id: userId, org_id: orgId, sid })) + '.s';
}

function ChatSurface({ roomKey, messages, reactions, showComposer, composerCustomEmoji, showDirectChildren, onSent }) {
  const deftyUserId = 'u-defty';
  const hasCustomReaction = useMemo(
    () => reactions.some((r) => parseCustomEmojiToken(r.emoji) !== null),
    [reactions],
  );
  const hasCustomShortcode = useMemo(
    () =>
      messages.some(
        (m) =>
          isEligibleCustomEmojiMessage(m, messageSender(m, deftyUserId)) &&
          hasCustomShortcodeCandidate(m.content),
      ),
    [messages],
  );
  const { byId, items, canUse, sessionCacheScope, role } = useCustomEmoji({
    enabled: hasCustomReaction || hasCustomShortcode,
  });
  const customEmojiContext = useMemo(
    () =>
      canUse && sessionCacheScope && items.length > 0
        ? {
            byName: buildCustomEmojiByName(items),
            sessionScope: sessionCacheScope,
            role,
          }
        : null,
    [canUse, sessionCacheScope, items, role],
  );
  const none = () => {};

  return (
    <div data-room-key={roomKey} style={{ fontSize: '16px', lineHeight: '24px' }}>
      <div data-testid="messages">
        {messages.map((msg) => {
          const sender = messageSender(msg, deftyUserId);
          const eligible = isEligibleCustomEmojiMessage(msg, sender) ? customEmojiContext : null;
          const htmlInput = msg.decorate ? decorateSpaceChatHtml(msg.content, true) : msg.content;
          return (
            <article key={msg.id} data-msg-id={msg.id} style={{ fontSize: '16px', lineHeight: '24px' }}>
              {msg.mode === 'html' ? (
                <NativeMentionContent html={htmlInput} customEmoji={eligible} />
              ) : msg.mode === 'markdown' ? (
                <NativeMentionMarkdown content={msg.content} chat linkifyTasks broadcasts asTyped={msg.asTyped !== false} customEmoji={eligible} />
              ) : (
                <ThreadMessageContent
                  content={msg.content}
                  metadata={msg.metadata}
                  asTyped={sender.kind === 'human'}
                  fromDefty={sender.isDefty}
                  customEmoji={msg.forceContext ? customEmojiContext : eligible}
                />
              )}
            </article>
          );
        })}
      </div>

      {reactions.length > 0 && (
        <div data-testid="reactions" className="mt-2 flex gap-1.5">
          {reactions.map((r) => (
            <button key={r.emoji} type="button" className="deft-chip" data-reaction-token={r.emoji}>
              <CustomEmojiReaction token={r.emoji} customById={byId} size={18} sessionScope={sessionCacheScope} role={role} />
              <span>{r.count}</span>
            </button>
          ))}
        </div>
      )}

      {showDirectChildren && (
        <div data-testid="direct-children">
          {renderCustomEmojiChildren(
            <>
              <span data-mention-id="u1">{':party_fox:'.repeat(10)}</span>
              <span data-mention-name="">{':party_fox:'.repeat(10)}</span>
              <span data-deft-display="mention">@user :party_fox:</span>
              <span data-deft-ref-kind="person">@ref :party_fox:</span>
              <code>:party_fox:</code>
              <a href="https://example.test">:party_fox:</a>
              <blockquote>:party_fox:</blockquote>
              <span>Direct {':party_fox:'.repeat(24)}</span>
            </>,
            customEmojiContext,
          )}
        </div>
      )}

      {showComposer && (
        <div data-testid="composer-wrap" className="mt-4">
          <RichComposer
            spaceId="space-1"
            placeholder="Message #launch"
            draftKey={null}
            enableCustomEmoji={composerCustomEmoji}
            pendingFiles={[]}
            onRemovePendingFile={none}
            onFileSelect={none}
            onPaste={none}
            uploading={false}
            uploadProgress={0}
            onSend={async (html, text, turn) => {
              await turn.come();
              onSent({ html, text });
            }}
          />
        </div>
      )}
    </div>
  );
}

function Harness() {
  const initial = window.__initConfig || {};
  const [auth, setAuth] = useState(() => {
    const scope = initial.scope ?? 'org-1:u-member:s1:1';
    const user = initial.user ?? { id: 'u-member', name: 'Mira Chen', email: 'mira@deft.test', role: 'member' };
    setActiveSessionCacheScope(scope);
    setActiveSessionRole(user?.role ?? null);
    if (scope && user?.id) {
      localStorage.setItem('deft-access-token', makeToken(user.id, initial.orgId || 'org-1', scope));
    }
    return {
      user,
      org: { id: initial.orgId || 'org-1', name: 'Deft', slug: 'deft', defty_user_id: 'u-defty' },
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
  const [roomKey, setRoomKey] = useState(initial.roomKey ?? 'space-1');
  const [messages, setMessages] = useState(initial.messages ?? []);
  const [reactions, setReactions] = useState(initial.reactions ?? []);
  const [sent, setSent] = useState([]);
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
    endSession() {
      clearSessionLocalData();
    },
    setRoomKey(next) {
      setRoomKey(next);
    },
    setMessages(next) {
      setMessages(next);
    },
    setReactions(next) {
      setReactions(next);
    },
  };

  return (
    <AuthContext.Provider value={auth}>
      <main data-ready style={{ position: 'relative', minHeight: 844, padding: 16 }}>
        <ChatSurface
          key={roomKey}
          roomKey={roomKey}
          messages={messages}
          reactions={reactions}
          showComposer={Boolean(initial.showComposer)}
          composerCustomEmoji={initial.composerCustomEmoji !== false}
          showDirectChildren={Boolean(initial.showDirectChildren)}
          onSent={(entry) => setSent((prev) => [...prev, entry])}
        />
        <output id="sent">{JSON.stringify(sent)}</output>
      </main>
    </AuthContext.Provider>
  );
}

const rootEl = window.__initConfig?.strictMode ? <StrictMode><Harness /></StrictMode> : <Harness />;
const reactRoot = createRoot(document.getElementById('root'));
window.__unmountRoot = () => reactRoot.unmount();
reactRoot.render(rootEl);
`;

const SPY_INIT_SCRIPT = `
(() => {
  const fetches = [];
  const abortedFetches = [];
  const createdUrls = [];
  const revokedUrls = [];
  let unavailableAppearances = 0;
  const recordUnavailable = (node) => {
    if (!(node instanceof Element)) return;
    if (node.getAttribute('aria-label') === 'Unavailable emoji') unavailableAppearances += 1;
    unavailableAppearances += node.querySelectorAll('[aria-label="Unavailable emoji"]').length;
  };
  const observer = new MutationObserver((mutations) => {
    for (const m of mutations) {
      if (m.type === 'attributes') {
        if (m.target instanceof Element && m.target.getAttribute('aria-label') === 'Unavailable emoji') unavailableAppearances += 1;
      } else {
        for (const added of m.addedNodes) recordUnavailable(added);
      }
    }
  });
  const startObserving = () => {
    if (document.documentElement) observer.observe(document.documentElement, { childList: true, subtree: true, attributes: true, attributeFilter: ['aria-label'] });
  };
  if (document.documentElement) startObserving();
  else document.addEventListener('DOMContentLoaded', startObserving, { once: true });
  window.__spies = {
    fetches,
    abortedFetches,
    createdUrls,
    revokedUrls,
    getUnavailableAppearances: () => unavailableAppearances,
  };

  const origFetch = window.fetch.bind(window);
  window.fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof Request ? input.url : String(input);
    const method = (init?.method || (input instanceof Request ? input.method : 'GET')).toUpperCase();
    const headers = new Headers(init?.headers || (input instanceof Request ? input.headers : undefined));
    const signal = init?.signal || (input instanceof Request ? input.signal : undefined);
    if (signal) {
      if (signal.aborted) abortedFetches.push(url);
      else signal.addEventListener('abort', () => abortedFetches.push(url), { once: true });
    }
    fetches.push({
      url,
      method,
      cache: init?.cache ?? null,
      auth: headers.get('authorization'),
    });
    return origFetch(input, init);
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

const keyType = (page: any, text: string) => withTimeout(page.keyboard.type(text), `keyboard.type(${text})`, 5_000);
const keyPress = (page: any, key: string) => withTimeout(page.keyboard.press(key), `keyboard.press(${key})`, 5_000);
const countBounded = (locator: any) => withTimeout<number>(locator.count(), 'locator.count', 5_000);
const textContentBounded = (locator: any) => withTimeout<string | null>(locator.textContent(), 'locator.textContent', 5_000);
const fulfillBounded = (route: any, opts: Record<string, unknown>) =>
  withTimeout(route.fulfill(opts), 'route.fulfill', 5_000).catch(() => {});
const abortBounded = (route: any, errorCode?: string) =>
  withTimeout(errorCode ? route.abort(errorCode) : route.abort(), 'route.abort', 5_000).catch(() => {});
const wrapRoute = (route: any) => new Proxy(route, {
  get(target, prop, receiver) {
    if (prop === 'fulfill') return (opts: Record<string, unknown>) => fulfillBounded(target, opts);
    if (prop === 'abort') return (errorCode?: string) => abortBounded(target, errorCode);
    const value = Reflect.get(target, prop, receiver);
    return typeof value === 'function' ? value.bind(target) : value;
  },
});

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
  css = await withTimeout(
    appStyles([
      'src/components/chat-emoji-text.tsx',
      'src/components/custom-emoji.tsx',
      'src/components/custom-emoji-manager.tsx',
      'src/components/emoji-picker.tsx',
      'src/components/rich-composer.tsx',
      'src/components/native-mention-content.tsx',
      'src/components/native-mention-markdown.tsx',
      'src/components/editor',
      'src/components/task-autocomplete.tsx',
      'src/components/mention-autocomplete.tsx',
    ]),
    'appStyles',
    30_000,
  );
  cldrJson = readFileSync(path.join(web, 'public/emoji/cldr-en-v1.json'), 'utf8');
  const extraNodePaths = process.env.NODE_PATH
    ? process.env.NODE_PATH.split(path.delimiter).filter(Boolean)
    : undefined;
  const result = await withTimeout<any>(
    build({
      stdin: { resolveDir: web, loader: 'tsx', contents: HARNESS },
      bundle: true,
      write: false,
      platform: 'browser',
      format: 'iife',
      jsx: 'automatic',
      logLevel: 'silent',
      loader: { '.css': 'empty' },
      banner: { js: 'var process = { env: {} };' },
      ...(extraNodePaths && extraNodePaths.length > 0 ? { nodePaths: extraNodePaths } : {}),
      alias: {
        'next/navigation': path.join(web, 'test/mounted/next-navigation.tsx'),
        '@/lib/socket': path.join(web, 'test/mounted/deft-socket.ts'),
        '@': path.join(web, 'src'),
      },
      plugins: [{
        name: 'next-stubs',
        setup(b: any) {
          b.onResolve({ filter: /^next\/(link|image|dynamic)$/ }, (args: { path: string }) => ({ path: args.path, namespace: 'stub' }));
          b.onLoad({ filter: /.*/, namespace: 'stub' }, (args: { path: string }) => ({
            loader: 'js',
            resolveDir: web,
            contents: NEXT_STUBS[args.path]!,
          }));
        },
      }],
      define: {
        'process.env.NODE_ENV': '"test"',
        'process.env.NEXT_PUBLIC_API_URL': '"http://127.0.0.1"',
      },
    }),
    'esbuild',
    30_000,
  );
  js = result.outputFiles.find((output: { path: string }) => !output.path.endsWith('.css')).text;
  browser = await withTimeout(
    chromium.launch({
      headless: true,
      ...(process.env.DEFT_TEST_BROWSER_EXECUTABLE ? { executablePath: process.env.DEFT_TEST_BROWSER_EXECUTABLE } : {}),
    }),
    'chromium.launch',
    30_000,
  );
});

after(async () => {
  if (browser) await withTimeout(browser.close(), 'browser.close', 10_000).catch(() => {});
});

type MountOptions = {
  viewport?: { width: number; height: number };
  initConfig?: Record<string, unknown>;
  onApiRoute?: (route: any, url: URL) => void | Promise<void>;
  useClock?: boolean;
};

async function mountPage(t: TestContext, options: MountOptions = {}) {
  const context = await withTimeout<any>(
    browser.newContext({
      viewport: options.viewport ?? { width: 1200, height: 844 },
      reducedMotion: 'reduce',
    }),
    'browser.newContext',
    10_000,
  );
  t.after(async () => { await withTimeout(context.close(), 'context.close', 10_000).catch(() => {}); });
  await withTimeout(context.addInitScript('globalThis.__name = (value) => value;'), 'addInitScript(__name)', 5_000);
  await withTimeout(context.addInitScript(SPY_INIT_SCRIPT), 'addInitScript(spy)', 5_000);
  const page = await withTimeout<any>(context.newPage(), 'context.newPage', 10_000);
  t.after(async () => { if (!page.isClosed()) await withTimeout(page.close(), 'page.close', 10_000).catch(() => {}); });
  page.setDefaultTimeout(10_000);
  const FIXED_CLOCK_TIME = Date.UTC(2026, 0, 1, 0, 0, 0);
  if (options.useClock) {
    await page.clock.install({ time: FIXED_CLOCK_TIME });
    // Pause ahead of the page's own clock; if the runner was slower than the lead, read the clock again and lead further.
    for (let lead = 250; ; lead *= 2) {
      const now = await evalBounded(page, () => Date.now());
      try {
        await page.clock.pauseAt(now + lead);
        break;
      } catch (error) {
        if (!/past/i.test(String(error)) || lead >= 32_000) {
          throw error;
        }
      }
    }
  }
  const pageErrors: string[] = [];
  page.on('pageerror', (error: Error) => pageErrors.push(error.message));

  await withTimeout(
    page.route('**/*', async (route: any) => {
      const boundedRoute = wrapRoute(route);
      const url = new URL(boundedRoute.request().url());
      if (url.pathname === '/') {
        return fulfillBounded(route, { contentType: 'text/html', body: appHtml({ theme: 'light', css }) });
      }
      if (url.pathname === '/emoji/cldr-en-v1.json') {
        return fulfillBounded(route, {
          status: 200,
          headers: { 'Content-Type': 'application/json; charset=utf-8' },
          body: cldrJson,
        });
      }
      if (url.pathname === '/api/native-mentions/capabilities') {
        return fulfillBounded(route, { status: 200, contentType: 'application/json', body: JSON.stringify({ enabled: true }) });
      }
      if (url.pathname === '/api/native-mentions/resolve') {
        const body = boundedRoute.request().postDataJSON?.() as { refs?: unknown[] } | null;
        const items = (body?.refs ?? []).map((ref) => ({ ref, state: 'available', label: 'Jonah :party_fox:', group: 'People' }));
        return fulfillBounded(route, { status: 200, contentType: 'application/json', body: JSON.stringify({ items }) });
      }
      if (options.onApiRoute) return options.onApiRoute(boundedRoute, url);
      return fulfillBounded(route, { status: 404, body: '' });
    }),
    'page.route',
    5_000,
  );

  await withTimeout(page.goto('http://127.0.0.1/', { timeout: 10_000 }), 'page.goto', 10_000);
  if (options.initConfig) {
    await evalBounded(page, (cfg: Record<string, unknown>) => { (window as any).__initConfig = cfg; }, options.initConfig);
  }
  await withTimeout(page.addScriptTag({ content: js }), 'page.addScriptTag', 10_000);
  await withTimeout(page.locator('[data-ready]').waitFor({ timeout: 10_000 }), 'waitFor([data-ready])', 10_000);
  return { page, pageErrors };
}

test('shortcode helpers enforce word boundaries, exact-case matching, max cap, and human non-forwarded eligibility', async (t) => {
  const { page, pageErrors } = await mountPage(t);
  const res = await evalBounded(page, (fox: typeof FOX_V1) => {
    const h = (window as any).__emojiTextHelpers;
    const byName = h.buildCustomEmojiByName([fox]);
    return {
      maxCap: h.MAX_INLINE_CUSTOM_EMOJI_PER_MESSAGE,
      matches: [':party_fox:', 'hi :party_fox:!', '(:party_fox:)', ':a::b:'].map((s: string) => h.hasCustomShortcodeCandidate(s)),
      nonMatches: ['foo:party_fox:bar', 'https://example.test:8080:foo', '[[file:f1:a.png:image/png:1:/x]]', '[[deft:person:p1]]', ':bad-name:'].map((s: string) => h.hasCustomShortcodeCandidate(s)),
      exactLookup: [byName.has('party_fox'), byName.has('Party_Fox')],
      split: h.splitCustomEmojiText('hi :party_fox: and :Party_Fox: and :missing_emoji:!', byName).map((p: any) => (p.type === 'text' ? p.value : `E:${p.item.id}`)),
      capped: h.splitCustomEmojiText(':party_fox::party_fox::party_fox:', byName, 2).map((p: any) => (p.type === 'text' ? p.value : `E:${p.item.id}`)),
      eligible: {
        human: h.isEligibleCustomEmojiMessage({ content: '<p>:party_fox:</p>' }, { kind: 'human', isAgent: false, isDefty: false }),
        agentKind: h.isEligibleCustomEmojiMessage({ content: ':party_fox:' }, { kind: 'agent', isAgent: true, isDefty: false }),
        agentFlag: h.isEligibleCustomEmojiMessage({ content: ':party_fox:', is_agent: true }, { kind: 'human', isAgent: false, isDefty: false }),
        agentMeta: h.isEligibleCustomEmojiMessage({ content: ':party_fox:', metadata: { is_agent_reply: true } }, { kind: 'human', isAgent: false, isDefty: false }),
        webhook: h.isEligibleCustomEmojiMessage({ content: ':party_fox:' }, { kind: 'system', isAgent: false, isDefty: false }),
        forwardedMeta: h.isEligibleCustomEmojiMessage({ content: '<p>:party_fox:</p>', metadata: { forwarded: true } }, { kind: 'human', isAgent: false, isDefty: false }),
        forwardedMd: h.isEligibleCustomEmojiMessage({ content: '<blockquote>:party_fox:</blockquote><p><em>Forwarded from #general</em></p>' }, { kind: 'human', isAgent: false, isDefty: false }),
        deleted: h.isEligibleCustomEmojiMessage({ content: ':party_fox:', is_deleted: true }, { kind: 'human', isAgent: false, isDefty: false }),
      },
    };
  }, FOX_V1);

  assert.equal(res.maxCap, 24);
  assert.deepEqual(res.matches, [true, true, true, true]);
  assert.deepEqual(res.nonMatches, [false, false, false, false, false]);
  assert.deepEqual(res.exactLookup, [true, false]);
  assert.deepEqual(res.split, ['hi ', 'E:ce-fox-v1', ' and :Party_Fox: and :missing_emoji:!']);
  assert.deepEqual(res.capped, ['E:ce-fox-v1', 'E:ce-fox-v1', ':party_fox:']);
  assert.deepEqual(res.eligible, {
    human: true,
    agentKind: false,
    agentFlag: false,
    agentMeta: false,
    webhook: false,
    forwardedMeta: false,
    forwardedMd: false,
    deleted: false,
  });
  assert.deepEqual(pageErrors, []);
});

test('composer picker with enableCustomEmoji inserts plain :party_fox: text at caret without writing deft-frequent-emoji, while default composer stays Unicode-only', async (t) => {
  let listCalls = 0;
  const { page, pageErrors } = await mountPage(t, {
    initConfig: { showComposer: true, composerCustomEmoji: true },
    onApiRoute: async (route, url) => {
      if (url.pathname === '/api/emoji') {
        listCalls += 1;
        return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([FOX_V1]) });
      }
      if (url.pathname === FOX_V1.image_url) {
        return route.fulfill({ status: 200, headers: { 'Content-Type': 'image/png', 'Cache-Control': 'private, no-store' }, body: VALID_PNG_A });
      }
      return route.fulfill({ status: 404, body: '' });
    },
  });

  const editor = page.locator('.deft-composer-editor');
  await editor.waitFor();
  await waitForFrames(page);
  assert.equal(listCalls, 0, 'zero /api/emoji fetch before picker opens');

  await editor.click();
  await keyType(page, 'Ready !');
  await keyPress(page, 'ArrowLeft');

  const emojiLoaded = page.waitForResponse((res: any) => new URL(res.url()).pathname === '/api/emoji', { timeout: 5_000 });
  await page.locator('[data-testid="composer-wrap"] button[title="Emoji"]').click();
  await emojiLoaded;
  const picker = page.getByRole('dialog', { name: 'Emoji' });
  await picker.waitFor();
  await picker.getByRole('button', { name: 'Workspace', exact: true }).click();
  await picker.locator('img[alt=":party_fox:"]').waitFor();
  await picker.getByRole('button', { name: ':party_fox:', exact: true }).click();
  await picker.waitFor({ state: 'detached' });

  // Inserted as plain text at caret (zero img inside editor), and never written to deft-frequent-emoji.
  assert.equal((await textContentBounded(editor))?.trim(), 'Ready :party_fox:!');
  assert.equal(await countBounded(editor.locator('img')), 0);
  const frequentRaw = await evalBounded(page, () => localStorage.getItem('deft-frequent-emoji'));
  assert.equal(frequentRaw, null, 'shortcode pick must never write to deft-frequent-emoji');

  // Sending keeps plain :party_fox: text in both text and HTML.
  await page.getByRole('button', { name: 'Send message from composer toolbar' }).click();
  await page.waitForFunction(() => JSON.parse(document.getElementById('sent')?.textContent || '[]').length === 1);
  const sent = await evalBounded(page, () => JSON.parse(document.getElementById('sent')?.textContent || '[]'));
  assert.equal(sent[0].text, 'Ready :party_fox:!');
  assert.ok(sent[0].html.includes(':party_fox:') && !sent[0].html.includes('<img'), `expected plain HTML, got ${sent[0].html}`);
  assert.deepEqual(pageErrors, []);

  // Default composer (enableCustomEmoji=false) makes zero /api/emoji fetches and shows no Workspace tab.
  let defaultListCalls = 0;
  const { page: defaultPage, pageErrors: defaultErrors } = await mountPage(t, {
    initConfig: { showComposer: true, composerCustomEmoji: false },
    onApiRoute: async (route, url) => {
      if (url.pathname === '/api/emoji') defaultListCalls += 1;
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([FOX_V1]) });
    },
  });
  await defaultPage.locator('.deft-composer-editor').waitFor();
  await defaultPage.locator('[data-testid="composer-wrap"] button[title="Emoji"]').click();
  const defaultPicker = defaultPage.getByRole('dialog', { name: 'Emoji' });
  await defaultPicker.waitFor();
  assert.equal(await countBounded(defaultPicker.getByRole('button', { name: 'Workspace' })), 0);
  await waitForFrames(defaultPage);
  assert.equal(defaultListCalls, 0);
  assert.deepEqual(defaultErrors, []);

  // Guest role with enableCustomEmoji=true gets Unicode-only picker and zero /api/emoji fetches.
  let guestListCalls = 0;
  const { page: guestPage, pageErrors: guestErrors } = await mountPage(t, {
    initConfig: {
      showComposer: true,
      composerCustomEmoji: true,
      user: { id: 'u-guest', name: 'Guest User', email: 'guest@deft.test', role: 'guest' },
    },
    onApiRoute: async (route, url) => {
      if (url.pathname === '/api/emoji') guestListCalls += 1;
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([FOX_V1]) });
    },
  });
  await guestPage.locator('.deft-composer-editor').waitFor();
  await guestPage.locator('[data-testid="composer-wrap"] button[title="Emoji"]').click();
  const guestPicker = guestPage.getByRole('dialog', { name: 'Emoji' });
  await guestPicker.waitFor();
  assert.equal(await countBounded(guestPicker.getByRole('button', { name: 'Workspace' })), 0);
  await waitForFrames(guestPage);
  assert.equal(guestListCalls, 0);
  assert.deepEqual(guestErrors, []);
});

test('HTML and Markdown render exact-case :party_fox: inline via deduplicated authenticated no-store blob at 1em baseline and skip code, pre, links, quotes, mentions, and reference chips', async (t) => {
  const htmlContent = [
    '<p>Prose :party_fox: wrong :Party_Fox: unknown :missing_emoji: chip <span data-deft-ref-kind="person" data-deft-ref-id="p-jonah">@Person</span></p>',
    '<p>Inline <code>:party_fox:</code> and <a href="https://example.test">link <strong>:party_fox:</strong></a></p>',
    '<pre><code>block :party_fox:</code></pre>',
    '<blockquote><p>quote :party_fox:</p></blockquote>',
  ].join('');
  const mdContent = [
    'Prose :party_fox: **bold :party_fox:** *italic :party_fox:* wrong :Party_Fox: unknown :missing_emoji:',
    '',
    '- list :party_fox:',
    '',
    '| Col :party_fox: |',
    '| --- |',
    '| Cell :party_fox: |',
    '',
    'Inline `:party_fox:` link [:party_fox:](https://example.test) stronglink [**:party_fox:**](https://example.test) mention <@u-1|Alice :party_fox:> ref [[deft:person:p-jonah]]',
    '',
    '```',
    'fenced :party_fox:',
    '```',
    '',
    '> quoted :party_fox:',
    '> **quoted bold :party_fox:**',
  ].join('\n');

  const { page, pageErrors } = await mountPage(t, {
    initConfig: {
      showDirectChildren: true,
      messages: [
        { id: 'm-html', mode: 'html', user_id: 'u-member', user_kind: 'human', content: htmlContent },
        { id: 'm-md', mode: 'markdown', user_id: 'u-member', user_kind: 'human', content: mdContent },
      ],
    },
    onApiRoute: async (route, url) => {
      if (url.pathname === '/api/emoji') {
        return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([FOX_V1]) });
      }
      if (url.pathname === FOX_V1.image_url) {
        return route.fulfill({ status: 200, headers: { 'Content-Type': 'image/png', 'Cache-Control': 'private, no-store' }, body: VALID_PNG_A });
      }
      return route.fulfill({ status: 404, body: '' });
    },
  });

  // Wait for exact-case inline foxes (1 in HTML prose, 6 in Markdown prose, 24 in direct-children) + resolved native reference chips.
  await page.waitForFunction(() => {
    const htmlImgs = document.querySelectorAll('[data-msg-id="m-html"] img[alt=":party_fox:"]');
    const mdImgs = document.querySelectorAll('[data-msg-id="m-md"] img[alt=":party_fox:"]');
    const directImgs = document.querySelectorAll('[data-testid="direct-children"] img[alt=":party_fox:"]');
    const refs = document.querySelectorAll('[data-deft-ref-kind="person"]');
    return htmlImgs.length === 1
      && mdImgs.length === 6
      && directImgs.length === 24
      && [...htmlImgs, ...mdImgs, ...directImgs].every((img) => img.getAttribute('src')?.startsWith('blob:'))
      && [...refs].every((el) => el.textContent?.includes('@Jonah :party_fox:') || el.textContent === '@ref :party_fox:');
  });

  const inspection = await evalBounded(page, () => {
    const inspect = (msgId: string) => {
      const root = document.querySelector(`[data-msg-id="${msgId}"]`)!;
      const wrappers = [...root.querySelectorAll<HTMLElement>('[data-custom-emoji="party_fox"]')];
      const imgs = [...root.querySelectorAll<HTMLImageElement>('img[alt=":party_fox:"]')];
      const skippedImgs = root.querySelectorAll('code img, pre img, a img, blockquote img, [data-deft-ref-kind] img').length;
      const firstWrap = wrappers[0]!;
      const firstImg = imgs[0]!;
      const wrapStyle = getComputedStyle(firstWrap);
      const imgStyle = getComputedStyle(firstImg);
      return {
        imgCount: imgs.length,
        rawUrlImgs: root.querySelectorAll('img[src^="/api/files/emoji/"]').length,
        skippedImgs,
        text: root.textContent || '',
        codeText: [...root.querySelectorAll('code')].map((el) => el.textContent),
        linkText: [...root.querySelectorAll('a')].map((el) => el.textContent),
        quoteText: [...root.querySelectorAll('blockquote')].map((el) => el.textContent),
        refText: [...root.querySelectorAll('[data-deft-ref-kind]')].map((el) => el.textContent),
        wrapFontSize: wrapStyle.fontSize,
        wrapWidth: wrapStyle.width,
        wrapHeight: wrapStyle.height,
        wrapAlign: wrapStyle.verticalAlign,
        imgWidth: imgStyle.width,
        imgHeight: imgStyle.height,
        imgAlign: imgStyle.verticalAlign,
      };
    };
    const spies = (window as any).__spies;
    const direct = document.querySelector('[data-testid="direct-children"]')!;
    const allSrcs = [...document.querySelectorAll<HTMLImageElement>('img[alt=":party_fox:"]')].map((img) => img.getAttribute('src'));
    return {
      html: inspect('m-html'),
      md: inspect('m-md'),
      directImgs: direct.querySelectorAll('img[alt=":party_fox:"]').length,
      directSkippedImgs: direct.querySelectorAll('[data-mention-id] img, [data-mention-name] img, [data-deft-display] img, [data-deft-ref-kind] img, code img, a img, blockquote img').length,
      directMentionIdText: direct.querySelector('[data-mention-id]')?.textContent || '',
      directMentionNameText: direct.querySelector('[data-mention-name]')?.textContent || '',
      directDisplayText: direct.querySelector('[data-deft-display]')?.textContent || '',
      uniqueSrcs: [...new Set(allSrcs)],
      createdUrlsCount: spies.createdUrls.length,
      emojiFetches: spies.fetches.filter((f: any) => new URL(f.url).pathname === '/api/emoji'),
      imageFetches: spies.fetches.filter((f: any) => new URL(f.url).pathname.startsWith('/api/files/emoji/')),
    };
  });

  // HTML checks.
  assert.equal(inspection.html.imgCount, 1);
  assert.equal(inspection.html.rawUrlImgs, 0);
  assert.equal(inspection.html.skippedImgs, 0);
  assert.ok(inspection.html.text.includes(':Party_Fox:') && inspection.html.text.includes(':missing_emoji:'));
  assert.deepEqual(inspection.html.codeText, [':party_fox:', 'block :party_fox:']);
  assert.deepEqual(inspection.html.linkText, ['link :party_fox:']);
  assert.deepEqual(inspection.html.quoteText, ['quote :party_fox:']);
  assert.deepEqual(inspection.html.refText, ['@Jonah :party_fox:']);
  assert.equal(inspection.html.wrapWidth, inspection.html.wrapFontSize, 'HTML inline wrapper width is 1em');
  assert.equal(inspection.html.wrapHeight, inspection.html.wrapFontSize, 'HTML inline wrapper height is 1em');
  assert.equal(inspection.html.wrapAlign, 'baseline', 'HTML inline wrapper is baseline aligned');
  assert.equal(inspection.html.imgWidth, inspection.html.wrapFontSize, 'HTML inline img width is 1em');
  assert.equal(inspection.html.imgHeight, inspection.html.wrapFontSize, 'HTML inline img height is 1em');

  // Markdown checks.
  assert.equal(inspection.md.imgCount, 6);
  assert.equal(inspection.md.rawUrlImgs, 0);
  assert.equal(inspection.md.skippedImgs, 0);
  assert.ok(inspection.md.text.includes(':Party_Fox:') && inspection.md.text.includes(':missing_emoji:') && inspection.md.text.includes('@Alice :party_fox:'));
  assert.ok(inspection.md.codeText.some((t: string) => t.includes(':party_fox:')) && inspection.md.codeText.some((t: string) => t.includes('fenced :party_fox:')));
  assert.deepEqual(inspection.md.linkText, [':party_fox:', ':party_fox:']);
  assert.ok(inspection.md.quoteText[0]?.includes('quoted :party_fox:') && inspection.md.quoteText[0]?.includes('quoted bold :party_fox:'));
  assert.deepEqual(inspection.md.refText, ['@Jonah :party_fox:']);
  assert.equal(inspection.md.wrapWidth, inspection.md.wrapFontSize, 'Markdown inline wrapper width is 1em');
  assert.equal(inspection.md.wrapHeight, inspection.md.wrapFontSize, 'Markdown inline wrapper height is 1em');
  assert.equal(inspection.md.wrapAlign, 'baseline', 'Markdown inline wrapper is baseline aligned');

  // Direct renderCustomEmojiChildren skips data-mention-id, data-mention-name, data-deft-display, data-deft-ref-kind, code, a, blockquote without burning the 24-emoji budget.
  assert.equal(inspection.directImgs, 24);
  assert.equal(inspection.directSkippedImgs, 0);
  assert.equal(inspection.directMentionIdText, ':party_fox:'.repeat(10));
  assert.equal(inspection.directMentionNameText, ':party_fox:'.repeat(10));
  assert.equal(inspection.directDisplayText, '@user :party_fox:');

  // Shared room scope deduplicates all 31 mounts to 1 authenticated no-store fetch and 1 shared blob URL.
  assert.ok(inspection.emojiFetches.length >= 1 && inspection.emojiFetches.every((f: any) => f.cache === 'no-store' && f.auth?.startsWith('Bearer ')));
  assert.equal(inspection.imageFetches.length, 1, 'all mounts for same image_url share 1 fetch in room scope');
  assert.equal(inspection.imageFetches[0].cache, 'no-store');
  assert.ok(inspection.imageFetches[0].auth?.startsWith('Bearer '));
  assert.equal(inspection.uniqueSrcs.length, 1);
  assert.equal(inspection.createdUrlsCount, 1);
  assert.deepEqual(pageErrors, []);
});

test('agent and forwarded messages leave :party_fox: literal and trigger zero /api/emoji or image fetches', async (t) => {
  let apiHits = 0;
  let imageHits = 0;
  const baseMessages = [
    { id: 'm-defty', mode: 'thread', forceContext: true, user_id: 'u-defty', user_kind: 'agent', content: 'Agent reply :party_fox:' },
    { id: 'm-agent', mode: 'thread', forceContext: true, user_id: 'u-bot', user_kind: 'agent', content: '<p>Connected agent :party_fox:</p>', metadata: { is_agent_reply: true } },
    { id: 'm-fwd-human', mode: 'thread', forceContext: true, user_id: 'u-member', user_kind: 'human', content: '<blockquote><p>Human :party_fox:</p></blockquote><p><em>Forwarded from #general</em></p>', metadata: { forwarded: true } },
    { id: 'm-fwd-answer', mode: 'thread', forceContext: true, user_id: 'u-member', user_kind: 'human', content: '<blockquote>Answer :party_fox:</blockquote><p><em>Forwarded from Defty</em></p>', metadata: { forwarded: true, forwarded_answer: true } },
  ];
  const { page, pageErrors } = await mountPage(t, {
    initConfig: { messages: baseMessages },
    onApiRoute: async (route, url) => {
      if (url.pathname === '/api/emoji') {
        apiHits += 1;
        return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([FOX_V1]) });
      }
      if (url.pathname === FOX_V1.image_url) {
        imageHits += 1;
        return route.fulfill({ status: 200, headers: { 'Content-Type': 'image/png', 'Cache-Control': 'private, no-store' }, body: VALID_PNG_A });
      }
      return route.fulfill({ status: 404, body: '' });
    },
  });

  await waitForFrames(page);
  assert.equal(apiHits, 0, 'zero catalog fetches for agent and forwarded messages');
  assert.equal(imageHits, 0, 'zero image fetches for agent and forwarded messages');
  const check = await evalBounded(page, () => ({
    imgs: document.querySelectorAll('[data-testid="messages"] img').length,
    texts: ['m-defty', 'm-agent', 'm-fwd-human', 'm-fwd-answer'].map((id) => document.querySelector(`[data-msg-id="${id}"]`)?.textContent || ''),
  }));
  assert.equal(check.imgs, 0);
  for (const text of check.texts) assert.ok(text.includes(':party_fox:'), `expected literal :party_fox: in "${text}"`);

  // Even when a human message loads the catalog into the room, agent & forwarded ThreadMessageContent rows still stay literal with zero image fetches of their own.
  await evalBounded(page, (msgs: unknown[]) => (window as any).__harness.setMessages(msgs), [
    ...baseMessages,
    { id: 'm-human', mode: 'thread', user_id: 'u-member', user_kind: 'human', content: '<p>Human :party_fox:</p>' },
  ]);
  await page.locator('[data-msg-id="m-human"] img[alt=":party_fox:"]').waitFor();
  await waitForFrames(page);
  assert.equal(imageHits, 1, 'only the single human message fetched the emoji image');
  const afterMixed = await evalBounded(page, () =>
    ['m-defty', 'm-agent', 'm-fwd-human', 'm-fwd-answer'].map((id) => ({
      id,
      imgs: document.querySelectorAll(`[data-msg-id="${id}"] img`).length,
      text: document.querySelector(`[data-msg-id="${id}"]`)?.textContent || '',
    })),
  );
  for (const row of afterMixed) {
    assert.equal(row.imgs, 0, `${row.id} renders zero images`);
    assert.ok(row.text.includes(':party_fox:'), `${row.id} keeps :party_fox: literal`);
  }
  assert.deepEqual(pageErrors, []);
});

test('deleting :party_fox:, demoting role to guest, or switching session unmounts portals, revokes blob URLs, restores literal :party_fox:, and keeps NativeReferenceChip intact', async (t) => {
  let catalog = [FOX_V1, PARROT];
  let holdScopeAFetch = false;
  let sawScopeA!: () => void;
  const scopeAArrived = new Promise<void>((resolve) => { sawScopeA = resolve; });
  let releaseScopeA!: () => void;
  const scopeAHold = new Promise<void>((resolve) => { releaseScopeA = resolve; });
  t.after(() => releaseScopeA());

  const { page, pageErrors } = await mountPage(t, {
    initConfig: {
      scope: 'org-1:u-member:s1:1',
      user: { id: 'u-member', name: 'Mira Chen', email: 'mira@deft.test', role: 'member' },
      messages: [
        { id: 'm-html', mode: 'html', user_id: 'u-member', user_kind: 'human', content: '<p>See <span data-deft-ref-kind="person" data-deft-ref-id="p-jonah">@Person</span> with :party_fox: today</p>' },
        { id: 'm-md', mode: 'markdown', user_id: 'u-member', user_kind: 'human', content: 'See [[deft:person:p-jonah]] with :party_fox: today' },
      ],
    },
    onApiRoute: async (route, url) => {
      if (url.pathname === '/api/emoji') {
        if (holdScopeAFetch) {
          holdScopeAFetch = false;
          sawScopeA();
          await withTimeout(scopeAHold, 'scope-A hold', 5_000).catch(() => {});
          return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([FOX_V1]) }).catch(() => {});
        }
        return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(catalog) });
      }
      if (url.pathname === FOX_V1.image_url) {
        return route.fulfill({ status: 200, headers: { 'Content-Type': 'image/png', 'Cache-Control': 'private, no-store' }, body: VALID_PNG_A });
      }
      return route.fulfill({ status: 404, body: '' });
    },
  });

  const waitInlineLoaded = () => page.waitForFunction(() => {
    const imgs = [...document.querySelectorAll('[data-testid="messages"] img[alt=":party_fox:"]')];
    const refs = [...document.querySelectorAll('[data-testid="messages"] [data-deft-ref-kind="person"]')];
    return imgs.length === 2 && imgs.every((i) => i.getAttribute('src')?.startsWith('blob:')) && refs.every((r) => r.textContent?.includes('@Jonah :party_fox:'));
  });
  const assertRestoredAndRevoked = async (label: string, expectedRefLabels: readonly string[] = ['@Jonah :party_fox:']) => {
    const expectedTexts = expectedRefLabels.map((ref) => `See ${ref} with :party_fox: today`);
    await page.waitForFunction((expected: string[]) => {
      const imgs = document.querySelectorAll('[data-testid="messages"] img[alt=":party_fox:"]').length;
      const mounts = document.querySelectorAll('[data-testid="messages"] [data-custom-emoji]').length;
      const htmlText = document.querySelector('[data-msg-id="m-html"]')?.textContent || '';
      const mdText = document.querySelector('[data-msg-id="m-md"]')?.textContent || '';
      const spies = (window as any).__spies;
      return imgs === 0
        && mounts === 0
        && expected.includes(htmlText)
        && expected.includes(mdText)
        && spies.createdUrls.length > 0
        && spies.revokedUrls.length === spies.createdUrls.length;
    }, expectedTexts);
    const refCount = await evalBounded(page, () => document.querySelectorAll('[data-testid="messages"] [data-deft-ref-kind="person"]').length);
    assert.equal(refCount, 2, `${label}: NativeReferenceChip spans preserved`);
  };

  await waitInlineLoaded();

  // 1. Delete :party_fox: while another emoji remains in catalog (context stays non-null, only party_fox removed).
  catalog = [PARROT];
  const partialDelRes = page.waitForResponse((res: any) => new URL(res.url()).pathname === '/api/emoji', { timeout: 5_000 });
  await evalBounded(page, () => window.dispatchEvent(new Event('focus')));
  await partialDelRes;
  await assertRestoredAndRevoked('partial catalog delete');

  // 2. Restore :party_fox:, then delete entire catalog (context becomes null).
  catalog = [FOX_V1];
  const restoreRes1 = page.waitForResponse((res: any) => new URL(res.url()).pathname === '/api/emoji', { timeout: 5_000 });
  await evalBounded(page, () => window.dispatchEvent(new Event('focus')));
  await restoreRes1;
  await waitInlineLoaded();

  catalog = [];
  const emptyDelRes = page.waitForResponse((res: any) => new URL(res.url()).pathname === '/api/emoji', { timeout: 5_000 });
  await evalBounded(page, () => window.dispatchEvent(new Event('focus')));
  await emptyDelRes;
  await assertRestoredAndRevoked('empty catalog delete');

  // 3. Restore :party_fox:, then demote role to guest.
  catalog = [FOX_V1];
  const restoreRes2 = page.waitForResponse((res: any) => new URL(res.url()).pathname === '/api/emoji', { timeout: 5_000 });
  await evalBounded(page, () => window.dispatchEvent(new Event('focus')));
  await restoreRes2;
  await waitInlineLoaded();

  await evalBounded(page, () => (window as any).__harness.setAuthState({
    user: { id: 'u-member', name: 'Mira Chen', email: 'mira@deft.test', role: 'guest' },
  }));
  await assertRestoredAndRevoked('guest demotion');

  // 4. Restore member role, start held scope-A fetch, switch session to scope-B with empty catalog, then release stale scope-A response.
  await evalBounded(page, () => (window as any).__harness.setAuthState({
    user: { id: 'u-member', name: 'Mira Chen', email: 'mira@deft.test', role: 'member' },
  }));
  await waitInlineLoaded();

  holdScopeAFetch = true;
  await evalBounded(page, () => window.dispatchEvent(new Event('focus')));
  await withTimeout(scopeAArrived, 'scope-A arrived', 5_000);
  catalog = [];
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
  await assertRestoredAndRevoked('session switch', ['@…', '@Jonah :party_fox:']);
  assert.deepEqual(pageErrors, []);
});

test('name reuse (party_fox pointing to a new UUID) updates inline art while custom:<old-id> reaction stays unavailable', async (t) => {
  let catalog = [FOX_V1];
  const { page, pageErrors } = await mountPage(t, {
    initConfig: {
      messages: [
        { id: 'm-html', mode: 'html', user_id: 'u-member', user_kind: 'human', content: '<p>Hi :party_fox:</p>' },
        { id: 'm-md', mode: 'markdown', user_id: 'u-member', user_kind: 'human', content: 'Hi :party_fox:' },
      ],
      reactions: [{ emoji: 'custom:ce-fox-v1', count: 1, users: ['u-member'] }],
    },
    onApiRoute: async (route, url) => {
      if (url.pathname === '/api/emoji') {
        return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(catalog) });
      }
      if (url.pathname === FOX_V1.image_url) {
        return route.fulfill({ status: 200, headers: { 'Content-Type': 'image/png', 'Cache-Control': 'private, no-store' }, body: VALID_PNG_A });
      }
      if (url.pathname === FOX_V2.image_url) {
        return route.fulfill({ status: 200, headers: { 'Content-Type': 'image/png', 'Cache-Control': 'private, no-store' }, body: VALID_PNG_B });
      }
      return route.fulfill({ status: 404, body: '' });
    },
  });

  await page.waitForFunction(() => {
    const htmlImg = document.querySelector('[data-msg-id="m-html"] img[alt=":party_fox:"]')?.getAttribute('src');
    const mdImg = document.querySelector('[data-msg-id="m-md"] img[alt=":party_fox:"]')?.getAttribute('src');
    const rxImg = document.querySelector('[data-reaction-token="custom:ce-fox-v1"] img[alt=":party_fox:"]')?.getAttribute('src');
    return Boolean(htmlImg?.startsWith('blob:') && mdImg?.startsWith('blob:') && rxImg?.startsWith('blob:'));
  });

  const before = await evalBounded(page, () => ({
    htmlSrc: document.querySelector('[data-msg-id="m-html"] img[alt=":party_fox:"]')?.getAttribute('src') || '',
    mdSrc: document.querySelector('[data-msg-id="m-md"] img[alt=":party_fox:"]')?.getAttribute('src') || '',
    rxSrc: document.querySelector('[data-reaction-token="custom:ce-fox-v1"] img[alt=":party_fox:"]')?.getAttribute('src') || '',
  }));
  assert.equal(before.htmlSrc, before.mdSrc, 'inline HTML and Markdown share scoped blob URL');
  assert.equal(before.htmlSrc, before.rxSrc, 'inline emoji and reaction share scoped blob URL');

  // Replace party_fox with a brand-new ID & UUID.
  catalog = [FOX_V2];
  const reuseRes = page.waitForResponse((res: any) => new URL(res.url()).pathname === '/api/emoji', { timeout: 5_000 });
  await evalBounded(page, () => window.dispatchEvent(new Event('focus')));
  await reuseRes;

  await page.waitForFunction((prev: { htmlSrc: string; mdSrc: string; rxSrc: string }) => {
    const htmlSrc = document.querySelector('[data-msg-id="m-html"] img[alt=":party_fox:"]')?.getAttribute('src');
    const mdSrc = document.querySelector('[data-msg-id="m-md"] img[alt=":party_fox:"]')?.getAttribute('src');
    const rxUnavailable = Boolean(document.querySelector('[data-reaction-token="custom:ce-fox-v1"] [aria-label="Unavailable emoji"]'));
    const spies = (window as any).__spies;
    const v2Fetches = spies.fetches.filter((f: any) => new URL(f.url).pathname.includes('22222222-2222-4222-8222-222222222222'));
    return Boolean(
      htmlSrc?.startsWith('blob:') && htmlSrc !== prev.htmlSrc
      && mdSrc === htmlSrc
      && rxUnavailable
      && v2Fetches.length === 1
      && spies.revokedUrls.includes(prev.htmlSrc),
    );
  }, before);

  assert.deepEqual(pageErrors, []);
});

test('per-message cap of 24 across HTML/Markdown deduplicates to 1 fetch, preserves budget across excluded zones, retries 429 once on focus, and reuses across rooms while revoking on session switch', async (t) => {
  let imageStatus = 429;
  let imageFetches = 0;
  let holdInitial429 = true;
  let holdTimedOutError: Error | null = null;
  let sawInitial429!: () => void;
  const initial429Arrived = new Promise<void>((resolve) => {
    sawInitial429 = resolve;
  });
  let releaseInitial429!: () => void;
  const initial429Hold = new Promise<void>((resolve) => {
    releaseInitial429 = resolve;
  });
  t.after(() => {
    releaseInitial429();
  });
  const adjacent60 = ':party_fox:'.repeat(60);
  const html30Paras = Array.from({ length: 30 }, () => '<p>:party_fox:</p>').join('');
  const md30Paras = Array.from({ length: 30 }, () => ':party_fox:').join('\n\n');
  const htmlExcludedFirst = `<p><code>${':party_fox:'.repeat(10)}</code> <a href="https://example.test">${':party_fox:'.repeat(10)}</a></p><blockquote><p>${':party_fox:'.repeat(10)}</p></blockquote><p>${':party_fox:'.repeat(24)}</p>`;
  const mdExcludedFirst = `\`${':party_fox:'.repeat(10)}\` [${':party_fox:'.repeat(10)}](https://example.test)\n\n> ${':party_fox:'.repeat(10)}\n\n${':party_fox:'.repeat(24)}`;

  const messages = [
    { id: 'html-60', mode: 'html', user_id: 'u-member', user_kind: 'human', content: `<p>${adjacent60}</p>` },
    { id: 'md-60', mode: 'markdown', user_id: 'u-member', user_kind: 'human', content: adjacent60 },
    { id: 'html-30p', mode: 'html', user_id: 'u-member', user_kind: 'human', content: html30Paras },
    { id: 'md-30p', mode: 'markdown', asTyped: false, user_id: 'u-member', user_kind: 'human', content: md30Paras },
    { id: 'html-excl', mode: 'html', user_id: 'u-member', user_kind: 'human', content: htmlExcludedFirst },
    { id: 'md-excl', mode: 'markdown', user_id: 'u-member', user_kind: 'human', content: mdExcludedFirst },
  ];

  const { page, pageErrors } = await mountPage(t, {
    initConfig: { roomKey: 'space-cap-1', messages },
    onApiRoute: async (route, url) => {
      if (url.pathname === '/api/emoji') {
        return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([FOX_V1]) });
      }
      if (url.pathname === FOX_V1.image_url) {
        imageFetches += 1;
        if (imageStatus === 429) {
          if (holdInitial429) {
            holdInitial429 = false;
            sawInitial429();
            try {
              await withTimeout(initial429Hold, 'initial 429 hold until all 144 subscribers mount', 5_000);
            } catch (error) {
              holdTimedOutError = error instanceof Error ? error : new Error(String(error));
              throw holdTimedOutError;
            }
          }
          return route.fulfill({ status: 429, contentType: 'application/json', body: JSON.stringify({ error: 'Too many requests' }) });
        }
        return route.fulfill({ status: 200, headers: { 'Content-Type': 'image/png', 'Cache-Control': 'private, no-store' }, body: VALID_PNG_A });
      }
      return route.fulfill({ status: 404, body: '' });
    },
  });

  // Wait until the single initial fetch is in flight and all 144 Markdown + HTML portal <CustomEmojiImage> subscribers have mounted and run effects.
  await withTimeout(initial429Arrived, 'initial 429 image request', 5_000);
  await page.waitForFunction(() => document.querySelectorAll('[data-testid="messages"] [data-custom-emoji="party_fox"] > span[aria-hidden="true"]').length === 144);
  await waitForFrames(page);
  const initial429Res = page.waitForResponse((res: any) => new URL(res.url()).pathname === FOX_V1.image_url && res.status() === 429, { timeout: 5_000 });
  releaseInitial429();
  await initial429Res;
  if (holdTimedOutError) {
    throw holdTimedOutError;
  }

  // Initial 429: exactly 24 capped slots per message (144 total), all showing Unavailable emoji, with ONLY 1 fetch.
  await page.waitForFunction(() => document.querySelectorAll('[data-testid="messages"] [aria-label="Unavailable emoji"]').length === 144);
  await waitForFrames(page);
  assert.equal(imageFetches, 1, '144 mounts share 1 initial fetch on 429');

  // Focus retries ONCE for all 144 subscribers (NOT 24 or 144 retries).
  imageStatus = 200;
  const retryRes = page.waitForResponse((res: any) => new URL(res.url()).pathname === FOX_V1.image_url, { timeout: 5_000 });
  await evalBounded(page, () => window.dispatchEvent(new Event('focus')));
  await retryRes;
  await page.waitForFunction(() => {
    const imgs = [...document.querySelectorAll<HTMLImageElement>('[data-testid="messages"] img[alt=":party_fox:"]')];
    return imgs.length === 144 && imgs.every((img) => img.getAttribute('src')?.startsWith('blob:'));
  });
  await waitForFrames(page);
  assert.equal(imageFetches, 2, 'focus retry issued exactly 1 retry fetch across all 144 mounts');

  const stats = await evalBounded(page, () => {
    const perMsg = ['html-60', 'md-60', 'html-30p', 'md-30p', 'html-excl', 'md-excl'].map((id) => {
      const root = document.querySelector(`[data-msg-id="${id}"]`)!;
      return {
        id,
        imgs: root.querySelectorAll('img[alt=":party_fox:"]').length,
        literalCount: ((root.textContent || '').match(/:party_fox:/g) ?? []).length,
        excludedImgs: root.querySelectorAll('code img, a img, blockquote img').length,
      };
    });
    const spies = (window as any).__spies;
    return { perMsg, created: spies.createdUrls.length, revoked: spies.revokedUrls.length };
  });

  assert.deepEqual(stats.perMsg, [
    { id: 'html-60', imgs: 24, literalCount: 36, excludedImgs: 0 },
    { id: 'md-60', imgs: 24, literalCount: 36, excludedImgs: 0 },
    { id: 'html-30p', imgs: 24, literalCount: 6, excludedImgs: 0 },
    { id: 'md-30p', imgs: 24, literalCount: 6, excludedImgs: 0 },
    { id: 'html-excl', imgs: 24, literalCount: 30, excludedImgs: 0 },
    { id: 'md-excl', imgs: 24, literalCount: 30, excludedImgs: 0 },
  ]);
  assert.equal(stats.created, 1, 'exactly 1 shared blob URL created');
  assert.equal(stats.revoked, 0);

  // Switching rooms within the same session unmounts/remounts ChatSurface and reuses the shared session blob URL with 0 extra fetches.
  const firstBlob = await evalBounded(page, () => (window as any).__spies.createdUrls[0]);
  const prevRoomElTag = await evalBounded(page, () => {
    const el = document.querySelector('[data-room-key="space-cap-1"]') as (Element & { __roomMarker?: boolean }) | null;
    if (el) {
      el.__roomMarker = true;
    }
    return Boolean(el);
  });
  assert.equal(prevRoomElTag, true);
  await evalBounded(page, () => {
    (window as any).__harness.setRoomKey('space-cap-2');
  });
  await page.waitForFunction(() => {
    const room = document.querySelector('[data-room-key="space-cap-2"]') as (Element & { __roomMarker?: boolean }) | null;
    if (!room || room.__roomMarker) {
      return false;
    }
    const imgs = [...room.querySelectorAll<HTMLImageElement>('[data-testid="messages"] img[alt=":party_fox:"]')];
    return imgs.length === 144 && imgs.every((img) => img.getAttribute('src')?.startsWith('blob:'));
  });
  await waitForFrames(page);
  const afterRoomSwitch = await evalBounded(page, () => {
    const imgs = [...document.querySelectorAll<HTMLImageElement>('[data-room-key="space-cap-2"] [data-testid="messages"] img[alt=":party_fox:"]')];
    const spies = (window as any).__spies;
    return {
      count: imgs.length,
      uniqueSrcs: [...new Set(imgs.map((img) => img.getAttribute('src') ?? ''))],
      revokedCount: spies.revokedUrls.length,
    };
  });
  assert.equal(afterRoomSwitch.count, 144);
  assert.deepEqual(afterRoomSwitch.uniqueSrcs, [firstBlob]);
  assert.equal(afterRoomSwitch.revokedCount, 0);
  assert.equal(imageFetches, 2, 'switching rooms in the same session makes 0 extra image fetches');

  // Switching session scope immediately revokes the previous session blob URL and loads fresh in the new scope.
  const nextScopeFetch = page.waitForResponse((res: any) => new URL(res.url()).pathname === FOX_V1.image_url, { timeout: 5_000 });
  await evalBounded(page, () => {
    (window as any).__harness.setAuthState({
      sessionCacheScope: 'org-2:u-other:s2:2',
      orgId: 'org-2',
      user: { id: 'u-other', name: 'Other User', email: 'other@deft.test', role: 'member' },
    });
  });
  await nextScopeFetch;
  await page.waitForFunction((prev: string) => {
    const spies = (window as any).__spies;
    const imgs = [...document.querySelectorAll<HTMLImageElement>('[data-testid="messages"] img[alt=":party_fox:"]')];
    return (
      spies.revokedUrls.includes(prev) &&
      imgs.length === 144 &&
      imgs.every((img) => img.getAttribute('src') && img.getAttribute('src') !== prev)
    );
  }, firstBlob);

  // Unmounting all messages and ending the session immediately revokes the active shared blob URL.
  await evalBounded(page, () => {
    (window as any).__harness.setMessages([]);
    (window as any).__harness.endSession();
  });
  await page.waitForFunction(() => {
    const spies = (window as any).__spies;
    return spies.createdUrls.length === 2 && spies.revokedUrls.length === 2;
  });
  assert.deepEqual(pageErrors, []);
});

test('React StrictMode holds initial image fetch with zero Unavailable flashes, renders shared blob on release, and revokes blob on session end after root.unmount()', async (t) => {
  let imageFetches = 0;
  let sawImage!: () => void;
  const imageArrived = new Promise<void>((resolve) => {
    sawImage = resolve;
  });
  let releaseImage!: () => void;
  const imageHold = new Promise<void>((resolve) => {
    releaseImage = resolve;
  });
  t.after(() => {
    releaseImage();
  });

  const { page, pageErrors } = await mountPage(t, {
    initConfig: {
      strictMode: true,
      roomKey: 'space-strict-hold',
      messages: [
        { id: 'sm-html', mode: 'html', user_id: 'u-member', user_kind: 'human', content: '<p>Strict :party_fox: :party_fox:</p>' },
        { id: 'sm-md', mode: 'markdown', user_id: 'u-member', user_kind: 'human', content: 'Strict :party_fox: :party_fox:' },
      ],
    },
    onApiRoute: async (route, url) => {
      if (url.pathname === '/api/emoji') {
        return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([FOX_V1]) });
      }
      if (url.pathname === FOX_V1.image_url) {
        imageFetches += 1;
        sawImage();
        await withTimeout(imageHold, 'strict-mode image hold', 5_000).catch(() => {});
        return route.fulfill({ status: 200, headers: { 'Content-Type': 'image/png', 'Cache-Control': 'private, no-store' }, body: VALID_PNG_A });
      }
      return route.fulfill({ status: 404, body: '' });
    },
  });

  // While the single initial fetch is held pending: zero Unavailable flashes, zero aborted fetches.
  await withTimeout(imageArrived, 'strict-mode image request', 5_000);
  await waitForFrames(page);
  const whilePending = await evalBounded(page, () => {
    const spies = (window as any).__spies;
    return {
      unavailableAppearances: spies.getUnavailableAppearances(),
      abortedImages: spies.abortedFetches.filter((u: string) => new URL(u).pathname.startsWith('/api/files/emoji/')),
      created: spies.createdUrls.length,
    };
  });
  assert.equal(imageFetches, 1, 'StrictMode issued exactly 1 non-aborted image fetch');
  assert.equal(whilePending.unavailableAppearances, 0, 'zero Unavailable emoji flashes while held request is pending');
  assert.deepEqual(whilePending.abortedImages, [], 'StrictMode replay aborted zero image fetches');
  assert.equal(whilePending.created, 0);

  // Release held 200 PNG -> all 4 slots render the single shared blob URL with zero Unavailable flashes.
  const imgRes = page.waitForResponse((res: any) => new URL(res.url()).pathname === FOX_V1.image_url, { timeout: 5_000 });
  releaseImage();
  await imgRes;
  await page.waitForFunction(() => {
    const imgs = [...document.querySelectorAll<HTMLImageElement>('[data-testid="messages"] img[alt=":party_fox:"]')];
    return imgs.length === 4 && imgs.every((img) => img.getAttribute('src')?.startsWith('blob:'));
  });
  const afterLoad = await evalBounded(page, () => {
    const spies = (window as any).__spies;
    const srcs = [...document.querySelectorAll<HTMLImageElement>('[data-testid="messages"] img[alt=":party_fox:"]')].map((img) => img.getAttribute('src'));
    return {
      unavailableAppearances: spies.getUnavailableAppearances(),
      abortedImages: spies.abortedFetches.filter((u: string) => new URL(u).pathname.startsWith('/api/files/emoji/')),
      createdUrls: [...spies.createdUrls],
      uniqueSrcs: [...new Set(srcs)],
    };
  });
  assert.equal(imageFetches, 1);
  assert.equal(afterLoad.unavailableAppearances, 0);
  assert.deepEqual(afterLoad.abortedImages, []);
  assert.equal(afterLoad.createdUrls.length, 1);
  assert.deepEqual(afterLoad.uniqueSrcs, afterLoad.createdUrls);
  const blobUrl = afterLoad.createdUrls[0]!;

  // Unmount React root and end session -> blobUrl is revoked immediately and exactly once.
  await evalBounded(page, () => {
    (window as any).__unmountRoot();
    (window as any).__harness.endSession();
  });
  await page.waitForFunction((url: string) => (window as any).__spies.revokedUrls.includes(url), blobUrl);
  await waitForFrames(page);
  const afterUnmount = await evalBounded(page, () => ({
    revokedUrls: [...(window as any).__spies.revokedUrls],
  }));
  assert.deepEqual(afterUnmount.revokedUrls, [blobUrl], 'session end after unmount revokes the shared blob URL exactly once');
  assert.deepEqual(pageErrors, []);
});

test('React StrictMode recovers after transient 429 with 1 focus retry and revokes blob on session end after root.unmount()', async (t) => {
  let imageStatus = 429;
  let imageFetches = 0;
  let holdInitial429 = true;
  let holdTimedOutError: Error | null = null;
  let sawInitial429!: () => void;
  const initial429Arrived = new Promise<void>((resolve) => {
    sawInitial429 = resolve;
  });
  let releaseInitial429!: () => void;
  const initial429Hold = new Promise<void>((resolve) => {
    releaseInitial429 = resolve;
  });
  t.after(() => {
    releaseInitial429();
  });
  const { page, pageErrors } = await mountPage(t, {
    initConfig: {
      strictMode: true,
      roomKey: 'space-strict-429',
      messages: [
        { id: 'sm-html', mode: 'html', user_id: 'u-member', user_kind: 'human', content: '<p>Strict :party_fox: :party_fox:</p>' },
        { id: 'sm-md', mode: 'markdown', user_id: 'u-member', user_kind: 'human', content: 'Strict :party_fox: :party_fox:' },
      ],
    },
    onApiRoute: async (route, url) => {
      if (url.pathname === '/api/emoji') {
        return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([FOX_V1]) });
      }
      if (url.pathname === FOX_V1.image_url) {
        imageFetches += 1;
        if (imageStatus === 429) {
          if (holdInitial429) {
            holdInitial429 = false;
            sawInitial429();
            try {
              await withTimeout(initial429Hold, 'initial StrictMode 429 hold until all 4 subscribers mount', 5_000);
            } catch (error) {
              holdTimedOutError = error instanceof Error ? error : new Error(String(error));
              throw holdTimedOutError;
            }
          }
          return route.fulfill({ status: 429, contentType: 'application/json', body: JSON.stringify({ error: 'Too many requests' }) });
        }
        return route.fulfill({ status: 200, headers: { 'Content-Type': 'image/png', 'Cache-Control': 'private, no-store' }, body: VALID_PNG_A });
      }
      return route.fulfill({ status: 404, body: '' });
    },
  });

  // Wait until the single initial fetch is in flight and all 4 Markdown + HTML portal <CustomEmojiImage> subscribers have mounted and run StrictMode effects.
  await withTimeout(initial429Arrived, 'initial StrictMode 429 image request', 5_000);
  await page.waitForFunction(() => document.querySelectorAll('[data-testid="messages"] [data-custom-emoji="party_fox"] > span[aria-hidden="true"]').length === 4);
  await waitForFrames(page);
  const initial429Res = page.waitForResponse((res: any) => new URL(res.url()).pathname === FOX_V1.image_url && res.status() === 429, { timeout: 5_000 });
  releaseInitial429();
  await initial429Res;
  if (holdTimedOutError) {
    throw holdTimedOutError;
  }

  // StrictMode replay must NOT abort or duplicate the initial fetch; all 4 slots enter Unavailable emoji after 1 fetch.
  await page.waitForFunction(() => document.querySelectorAll('[data-testid="messages"] [aria-label="Unavailable emoji"]').length === 4);
  await waitForFrames(page);
  const after429 = await evalBounded(page, () => {
    const spies = (window as any).__spies;
    return {
      abortedImages: spies.abortedFetches.filter((u: string) => new URL(u).pathname.startsWith('/api/files/emoji/')),
      created: spies.createdUrls.length,
    };
  });
  assert.equal(imageFetches, 1, 'StrictMode issued exactly 1 initial image fetch');
  assert.deepEqual(after429.abortedImages, [], 'StrictMode replay aborted zero image fetches');
  assert.equal(after429.created, 0);

  // Focus retry recovers cleanly with 1 fetch across all 4 slots and 1 shared blob URL.
  imageStatus = 200;
  const retryRes = page.waitForResponse((res: any) => new URL(res.url()).pathname === FOX_V1.image_url, { timeout: 5_000 });
  await evalBounded(page, () => window.dispatchEvent(new Event('focus')));
  await retryRes;
  await page.waitForFunction(() => {
    const imgs = [...document.querySelectorAll<HTMLImageElement>('[data-testid="messages"] img[alt=":party_fox:"]')];
    return imgs.length === 4 && imgs.every((img) => img.getAttribute('src')?.startsWith('blob:'));
  });
  await waitForFrames(page);
  const afterRecover = await evalBounded(page, () => {
    const spies = (window as any).__spies;
    const srcs = [...document.querySelectorAll<HTMLImageElement>('[data-testid="messages"] img[alt=":party_fox:"]')].map((img) => img.getAttribute('src'));
    return {
      abortedImages: spies.abortedFetches.filter((u: string) => new URL(u).pathname.startsWith('/api/files/emoji/')),
      createdUrls: [...spies.createdUrls],
      uniqueSrcs: [...new Set(srcs)],
    };
  });
  assert.equal(imageFetches, 2, '1 initial 429 + 1 focus retry under StrictMode');
  assert.deepEqual(afterRecover.abortedImages, []);
  assert.equal(afterRecover.createdUrls.length, 1);
  assert.equal(afterRecover.uniqueSrcs.length, 1);
  const blobUrl = afterRecover.createdUrls[0]!;

  // Unmount React root and end session -> blobUrl is revoked immediately and exactly once.
  await evalBounded(page, () => {
    (window as any).__unmountRoot();
    (window as any).__harness.endSession();
  });
  await page.waitForFunction((url: string) => (window as any).__spies.revokedUrls.includes(url), blobUrl);
  await waitForFrames(page);
  const afterUnmount = await evalBounded(page, () => ({
    revokedUrls: [...(window as any).__spies.revokedUrls],
  }));
  assert.deepEqual(afterUnmount.revokedUrls, [blobUrl]);
  assert.deepEqual(pageErrors, []);
});

test('decorateSpaceChatHtml marks legacy HTML <@id|name> mentions including HTML entities, preserves <pre><code> verbatim, and sanitizes XSS while NativeMentionContent leaves mention labels literal', async (t) => {
  let imageHits = 0;
  const { page, pageErrors } = await mountPage(t, {
    initConfig: {
      messages: [
        {
          id: 'm-legacy-mentions',
          mode: 'html',
          decorate: true,
          user_id: 'u-member',
          user_kind: 'human',
          content:
            '<p><@u1|Alice :party_fox:> and &lt;@u2|Tom &amp; Co :party_fox:&gt; and &lt;@u3|Bob :party_fox:&gt; hi :party_fox:</p>' +
            '<pre><code>&lt;@u4|Code :party_fox:&gt;</code></pre>' +
            '<script>window.__xssFired = true;</script>' +
            '<p><img src="javascript:alert(1)" onerror="window.__xssFired = true"><a href="javascript:alert(1)">:party_fox:</a></p>',
        },
      ],
    },
    onApiRoute: async (route, url) => {
      if (url.pathname === '/api/emoji') {
        return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([FOX_V1]) });
      }
      if (url.pathname === FOX_V1.image_url) {
        imageHits += 1;
        return route.fulfill({ status: 200, headers: { 'Content-Type': 'image/png', 'Cache-Control': 'private, no-store' }, body: VALID_PNG_A });
      }
      return route.fulfill({ status: 404, body: '' });
    },
  });

  await page.locator('[data-msg-id="m-legacy-mentions"] img[alt=":party_fox:"]').waitFor();
  await waitForFrames(page);
  const res = await evalBounded(page, () => {
    const root = document.querySelector('[data-msg-id="m-legacy-mentions"]')!;
    return {
      imgs: root.querySelectorAll('img[alt=":party_fox:"]').length,
      jsImgs: root.querySelectorAll('img[src^="javascript:"]').length,
      mentionImgs: root.querySelectorAll('[data-mention-name] img').length,
      mentionTexts: [...root.querySelectorAll('[data-mention-name]')].map((el) => el.textContent),
      codeText: root.querySelector('pre code')?.textContent || '',
      codeMentions: root.querySelectorAll('pre [data-mention-name], code [data-mention-name]').length,
      codeImgs: root.querySelectorAll('pre img, code img').length,
      scripts: root.querySelectorAll('script').length,
      onerrorCount: root.querySelectorAll('[onerror]').length,
      jsLinks: root.querySelectorAll('a[href^="javascript:"]').length,
      xssFired: Boolean((window as any).__xssFired),
      fullText: root.textContent || '',
    };
  });

  assert.equal(imageHits, 1);
  assert.equal(res.imgs, 1, 'only prose hi :party_fox: renders an image');
  assert.equal(res.jsImgs, 0, 'javascript: img src is stripped');
  assert.equal(res.mentionImgs, 0, 'legacy HTML mentions render zero custom emoji images');
  assert.deepEqual(res.mentionTexts, ['@Alice :party_fox:', '@Tom & Co :party_fox:', '@Bob :party_fox:']);
  assert.equal(res.codeText, '<@u4|Code :party_fox:>', '<pre><code> preserves raw mention syntax verbatim');
  assert.equal(res.codeMentions, 0, '<pre><code> never wraps mentions into spans');
  assert.equal(res.codeImgs, 0, '<pre><code> renders zero custom emoji images');
  assert.equal(res.scripts, 0);
  assert.equal(res.onerrorCount, 0);
  assert.equal(res.jsLinks, 0);
  assert.equal(res.xssFired, false);
  assert.ok(res.fullText.includes('@Alice :party_fox:') && res.fullText.includes('@Tom & Co :party_fox:') && res.fullText.includes('@Bob :party_fox:'));
  assert.deepEqual(pageErrors, []);
});

test('40 inline custom emoji messages and composer shortcode picker share 1 HTTP fetch and revoke immediately on 403, deletion, role demotion, and scope change', async (t) => {
  let catalog = [FOX_V1];
  let foxFetches = 0;
  let parrotStatus = 403;
  let guestApiCalls = 0;
  let trackGuestCalls = false;

  const fortyMessages = Array.from({ length: 40 }, (_, index) => ({
    id: `m-shared-${index}`,
    mode: index % 2 === 0 ? 'html' : 'markdown',
    user_id: 'u-admin',
    user_kind: 'human',
    content: index % 2 === 0 ? `<p>Message ${index} :party_fox:</p>` : `Message ${index} :party_fox:`,
  }));

  const { page, pageErrors } = await mountPage(t, {
    useClock: true,
    initConfig: {
      scope: 'org-1:u-admin:s1:1',
      user: { id: 'u-admin', name: 'Admin User', email: 'admin@deft.test', role: 'admin' },
      showComposer: true,
      composerCustomEmoji: true,
      messages: fortyMessages,
    },
    onApiRoute: async (route, url) => {
      const method = route.request().method();
      if (trackGuestCalls && (url.pathname.startsWith('/api/emoji') || url.pathname.startsWith('/api/files/emoji/'))) {
        guestApiCalls += 1;
      }
      if (url.pathname === '/api/emoji' && method === 'GET') {
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify(catalog),
        });
      }
      if (url.pathname === `/api/emoji/${FOX_V1.id}` && method === 'DELETE') {
        catalog = catalog.filter((item) => item.id !== FOX_V1.id);
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ success: true }),
        });
      }
      if (url.pathname === FOX_V1.image_url) {
        foxFetches += 1;
        return route.fulfill({
          status: 200,
          headers: { 'Content-Type': 'image/png', 'Cache-Control': 'private, no-store' },
          body: VALID_PNG_A,
        });
      }
      if (url.pathname === PARROT.image_url) {
        if (parrotStatus !== 200) {
          return route.fulfill({
            status: parrotStatus,
            contentType: 'application/json',
            body: JSON.stringify({ error: 'Forbidden' }),
          });
        }
        return route.fulfill({
          status: 200,
          headers: { 'Content-Type': 'image/png', 'Cache-Control': 'private, no-store' },
          body: VALID_PNG_B,
        });
      }
      return route.fulfill({ status: 404, body: '' });
    },
  });

  // 1. All 40 inline messages (20 HTML + 20 Markdown) share 1 HTTP fetch and 1 blob URL (clock paused at 0ms elapsed).
  const pausedClockStart = await evalBounded(page, () => Date.now());
  await page.waitForFunction(() => {
    const imgs = [...document.querySelectorAll<HTMLImageElement>('[data-testid="messages"] img[alt=":party_fox:"]')];
    return imgs.length === 40 && imgs.every((img) => img.getAttribute('src')?.startsWith('blob:'));
  }, undefined, { polling: 50 });
  const initialSummary = await evalBounded(page, () => {
    const imgs = [...document.querySelectorAll<HTMLImageElement>('[data-testid="messages"] img[alt=":party_fox:"]')];
    return {
      count: imgs.length,
      uniqueSrcs: [...new Set(imgs.map((img) => img.getAttribute('src') ?? ''))],
    };
  });
  assert.equal(initialSummary.count, 40);
  assert.equal(initialSummary.uniqueSrcs.length, 1);
  assert.equal(foxFetches, 1, '40 inline messages start exactly 1 HTTP fetch');
  const sharedSrc1 = initialSummary.uniqueSrcs[0]!;

  // 2. Composer shortcode picker (Workspace tab + search) reuses the EXACT SAME blob URL with 0 extra fetches.
  await page.locator('[data-testid="composer-wrap"] button[title="Emoji"]').click();
  const picker = page.getByRole('dialog', { name: 'Emoji' });
  await picker.waitFor();
  await picker.getByRole('button', { name: 'Workspace', exact: true }).click();
  const pickerFoxImg = picker.locator('img[alt=":party_fox:"]');
  await pickerFoxImg.waitFor();
  assert.equal(await pickerFoxImg.getAttribute('src'), sharedSrc1, 'Workspace tab shares exact blob URL with 40 inline messages');
  assert.equal(foxFetches, 1, 'opening Workspace tab makes 0 extra HTTP fetches for :party_fox:');

  await picker.getByRole('textbox', { name: 'Search emoji' }).fill('party_fox');
  await pickerFoxImg.waitFor();
  assert.equal(await pickerFoxImg.getAttribute('src'), sharedSrc1, 'composer shortcode search shares exact blob URL with 40 inline messages');
  assert.equal(foxFetches, 1, 'searching :party_fox: in composer picker makes 0 extra HTTP fetches');

  await keyPress(page, 'Escape');
  await picker.waitFor({ state: 'detached' });

  // 3. 403 on a sibling custom emoji image immediately (0ms paused clock) revokes the shared :party_fox: blob URL across all 40 messages.
  catalog = [FOX_V1, PARROT];
  await page.clock.fastForward(1);
  const catalogWithParrot = page.waitForResponse(
    (res: any) => res.request().method() === 'GET' && new URL(res.url()).pathname === '/api/emoji',
    { timeout: 5_000 },
  );
  await evalBounded(page, () => {
    window.dispatchEvent(new Event('focus'));
  });
  await page.clock.runFor(0);
  await catalogWithParrot;
  const clockBefore403 = await evalBounded(page, () => Date.now());
  const parrot403 = page.waitForResponse(
    (res: any) => new URL(res.url()).pathname === PARROT.image_url && res.status() === 403,
    { timeout: 5_000 },
  );
  await evalBounded(page, (msgs: unknown[]) => {
    (window as any).__harness.setMessages(msgs);
  }, [
    ...fortyMessages,
    { id: 'm-parrot-403', mode: 'markdown', user_id: 'u-admin', user_kind: 'human', content: 'Denied :own_parrot:' },
  ]);
  await parrot403;
  await page.waitForFunction((url: string) => (window as any).__spies.revokedUrls.includes(url), sharedSrc1, { polling: 50 });
  await page.waitForFunction(() => document.querySelectorAll('[data-testid="messages"] [aria-label="Unavailable emoji"]').length === 41, undefined, { polling: 50 });
  assert.equal(await evalBounded(page, () => Date.now()), clockBefore403, '403 revocation happened at 0ms elapsed clock time');

  // 4. Reload cleanly, then DELETE :party_fox: via Manage view -> immediately (0ms paused clock) revokes blob URL and restores literal :party_fox:.
  parrotStatus = 200;
  await evalBounded(page, (msgs: unknown[]) => {
    (window as any).__harness.setMessages(msgs);
  }, fortyMessages);
  const reloadRes = page.waitForResponse(
    (res: any) => new URL(res.url()).pathname === FOX_V1.image_url && res.status() === 200,
    { timeout: 5_000 },
  );
  await evalBounded(page, () => {
    (window as any).__harness.setAuthState({
      sessionCacheScope: 'org-1:u-admin:s1:2',
      user: { id: 'u-admin', name: 'Admin User', email: 'admin@deft.test', role: 'admin' },
    });
  });
  await reloadRes;
  await page.waitForFunction((prev: string) => {
    const imgs = [...document.querySelectorAll<HTMLImageElement>('[data-testid="messages"] img[alt=":party_fox:"]')];
    return imgs.length === 40 && imgs.every((img) => {
      const src = img.getAttribute('src');
      return Boolean(src && src.startsWith('blob:') && src !== prev);
    });
  }, sharedSrc1, { polling: 50 });
  const sharedSrc2 = await evalBounded(page, () => document.querySelector<HTMLImageElement>('[data-testid="messages"] img[alt=":party_fox:"]')?.getAttribute('src') || '');
  const clockBeforeDelete = await evalBounded(page, () => Date.now());

  await page.locator('[data-testid="composer-wrap"] button[title="Emoji"]').click();
  await picker.waitFor();
  await picker.getByRole('button', { name: 'Workspace', exact: true }).click();
  await picker.getByRole('button', { name: 'Manage', exact: true }).click();
  await picker.getByRole('button', { name: 'Delete :party_fox:', exact: true }).click();
  const deleteRes = page.waitForResponse(
    (res: any) => res.request().method() === 'DELETE' && new URL(res.url()).pathname === `/api/emoji/${FOX_V1.id}`,
    { timeout: 5_000 },
  );
  await picker.getByRole('button', { name: 'Delete', exact: true }).click();
  await deleteRes;
  await page.waitForFunction((url: string) => (window as any).__spies.revokedUrls.includes(url), sharedSrc2, { polling: 50 });
  await page.waitForFunction(() => {
    const imgs = document.querySelectorAll('[data-testid="messages"] img[alt=":party_fox:"]').length;
    const firstText = document.querySelector('[data-msg-id="m-shared-0"]')?.textContent || '';
    return imgs === 0 && firstText === 'Message 0 :party_fox:';
  }, undefined, { polling: 50 });
  assert.equal(await evalBounded(page, () => Date.now()), clockBeforeDelete, 'deletion revocation happened at 0ms elapsed clock time');
  await keyPress(page, 'Escape');
  await picker.waitFor({ state: 'detached' });

  // 5. Restore catalog, then demote role to guest -> immediate revocation (0ms paused clock), literal text, zero guest requests even when opening composer picker.
  catalog = [FOX_V1, PARROT];
  await page.clock.fastForward(1);
  const restoreRes = page.waitForResponse((res: any) => new URL(res.url()).pathname === FOX_V1.image_url, { timeout: 5_000 });
  await evalBounded(page, () => {
    window.dispatchEvent(new Event('focus'));
  });
  await page.clock.runFor(0);
  await restoreRes;
  await page.waitForFunction(() => document.querySelectorAll('[data-testid="messages"] img[alt=":party_fox:"]').length === 40, undefined, { polling: 50 });
  const sharedSrc3 = await evalBounded(page, () => document.querySelector<HTMLImageElement>('[data-testid="messages"] img[alt=":party_fox:"]')?.getAttribute('src') || '');
  const clockBeforeGuestDemote = await evalBounded(page, () => Date.now());

  trackGuestCalls = true;
  await evalBounded(page, () => {
    (window as any).__harness.setAuthState({
      user: { id: 'u-admin', name: 'Admin User', email: 'admin@deft.test', role: 'guest' },
    });
  });
  await page.waitForFunction((url: string) => (window as any).__spies.revokedUrls.includes(url), sharedSrc3, { polling: 50 });
  await page.waitForFunction(() => {
    const imgs = document.querySelectorAll('[data-testid="messages"] img[alt=":party_fox:"]').length;
    const firstText = document.querySelector('[data-msg-id="m-shared-0"]')?.textContent || '';
    return imgs === 0 && firstText === 'Message 0 :party_fox:';
  }, undefined, { polling: 50 });
  assert.equal(await evalBounded(page, () => Date.now()), clockBeforeGuestDemote, 'guest demotion revocation happened at 0ms elapsed clock time');
  await page.locator('[data-testid="composer-wrap"] button[title="Emoji"]').click();
  await picker.waitFor();
  assert.equal(await countBounded(picker.getByRole('button', { name: 'Workspace' })), 0, 'guest sees no Workspace tab');
  await page.clock.runFor(50);
  assert.equal(guestApiCalls, 0, 'guest triggers zero /api/emoji or /api/files/emoji/* fetches');
  await keyPress(page, 'Escape');
  await picker.waitFor({ state: 'detached' });
  trackGuestCalls = false;

  // 6. Restore admin role, then switch session scope -> immediate revocation (0ms paused clock) and literal text when org-2 has empty catalog.
  const restoreCatalogAgain = page.waitForResponse((res: any) => new URL(res.url()).pathname === '/api/emoji', { timeout: 5_000 });
  const restoreAgain = page.waitForResponse((res: any) => new URL(res.url()).pathname === FOX_V1.image_url, { timeout: 5_000 });
  await evalBounded(page, () => {
    (window as any).__harness.setAuthState({
      user: { id: 'u-admin', name: 'Admin User', email: 'admin@deft.test', role: 'admin' },
    });
  });
  await page.clock.runFor(50);
  await restoreCatalogAgain;
  await restoreAgain;
  await page.waitForFunction(() => document.querySelectorAll('[data-testid="messages"] img[alt=":party_fox:"]').length === 40, undefined, { polling: 50 });
  const sharedSrc4 = await evalBounded(page, () => document.querySelector<HTMLImageElement>('[data-testid="messages"] img[alt=":party_fox:"]')?.getAttribute('src') || '');
  const clockBeforeScopeSwitch = await evalBounded(page, () => Date.now());

  catalog = [];
  const scopeSwitchCatalog = page.waitForResponse((res: any) => new URL(res.url()).pathname === '/api/emoji', { timeout: 5_000 });
  await evalBounded(page, () => {
    (window as any).__harness.setAuthState({
      sessionCacheScope: 'org-2:u-other:s2:3',
      orgId: 'org-2',
      user: { id: 'u-other', name: 'Other User', email: 'other@deft.test', role: 'member' },
    });
  });
  await scopeSwitchCatalog;
  await page.waitForFunction((url: string) => (window as any).__spies.revokedUrls.includes(url), sharedSrc4, { polling: 50 });
  await page.waitForFunction(() => {
    const imgs = document.querySelectorAll('[data-testid="messages"] img[alt=":party_fox:"]').length;
    const firstText = document.querySelector('[data-msg-id="m-shared-0"]')?.textContent || '';
    return imgs === 0 && firstText === 'Message 0 :party_fox:';
  }, undefined, { polling: 50 });
  const finalClock = await evalBounded(page, () => Date.now());
  assert.equal(finalClock, clockBeforeScopeSwitch, 'scope switch revocation happened at 0ms elapsed clock time');
  assert.ok(finalClock - pausedClockStart < 1_000, 'total fake clock time stayed well below the 45s idle TTL');
  assert.deepEqual(pageErrors, []);
});

test('unrelated catalog refresh while HTML inline emoji image fetch is in flight does not abort or duplicate the fetch, while matched updates still apply immediately', async (t) => {
  let catalog = [FOX_V1];
  let foxV1Fetches = 0;
  let foxV2Fetches = 0;
  let sawFoxV1!: () => void;
  const foxV1Arrived = new Promise<void>((resolve) => {
    sawFoxV1 = resolve;
  });
  let releaseFoxV1!: () => void;
  const foxV1Hold = new Promise<void>((resolve) => {
    releaseFoxV1 = resolve;
  });
  t.after(() => {
    releaseFoxV1();
  });

  const { page, pageErrors } = await mountPage(t, {
    initConfig: {
      messages: [
        {
          id: 'm-html-only',
          mode: 'html',
          user_id: 'u-member',
          user_kind: 'human',
          content: '<p>In flight :party_fox: and code <code>:own_parrot:</code></p>',
        },
      ],
    },
    onApiRoute: async (route, url) => {
      if (url.pathname === '/api/emoji') {
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify(catalog),
        });
      }
      if (url.pathname === FOX_V1.image_url) {
        foxV1Fetches += 1;
        sawFoxV1();
        await withTimeout(foxV1Hold, 'held HTML inline emoji fetch', 5_000).catch(() => {});
        return route.fulfill({
          status: 200,
          headers: { 'Content-Type': 'image/png', 'Cache-Control': 'private, no-store' },
          body: VALID_PNG_A,
        });
      }
      if (url.pathname === FOX_V2.image_url) {
        foxV2Fetches += 1;
        return route.fulfill({
          status: 200,
          headers: { 'Content-Type': 'image/png', 'Cache-Control': 'private, no-store' },
          body: VALID_PNG_B,
        });
      }
      return route.fulfill({ status: 404, body: '' });
    },
  });

  // Wait for the HTML portal to mount and start the single in-flight fetch for :party_fox:.
  await withTimeout(foxV1Arrived, 'initial HTML fox image request', 5_000);
  await page.waitForFunction(() => Boolean(document.querySelector('[data-msg-id="m-html-only"] [data-custom-emoji="party_fox"]')));
  await evalBounded(page, () => {
    const span = document.querySelector('[data-msg-id="m-html-only"] [data-custom-emoji="party_fox"]') as (Element & { __samePortal?: boolean }) | null;
    if (span) {
      span.__samePortal = true;
    }
  });

  // Trigger an unrelated catalog update (adding :own_parrot:) while :party_fox: image fetch is still in flight.
  catalog = [FOX_V1, PARROT];
  const unrelatedRefresh = page.waitForResponse(
    (res: any) => new URL(res.url()).pathname === '/api/emoji' && res.status() === 200,
    { timeout: 5_000 },
  );
  await evalBounded(page, () => {
    window.dispatchEvent(new Event('focus'));
  });
  await unrelatedRefresh;
  await waitForFrames(page);

  const duringFlight = await evalBounded(page, () => {
    const span = document.querySelector('[data-msg-id="m-html-only"] [data-custom-emoji="party_fox"]') as (Element & { __samePortal?: boolean }) | null;
    const spies = (window as any).__spies;
    return {
      samePortalNode: Boolean(span?.__samePortal),
      abortedImages: spies.abortedFetches.filter((u: string) => new URL(u).pathname.startsWith('/api/files/emoji/')),
      unavailableAppearances: spies.getUnavailableAppearances(),
      foxFetches: spies.fetches.filter((f: any) => new URL(f.url).pathname === '/api/files/emoji/11111111-1111-4111-8111-111111111111.png').length,
    };
  });
  assert.equal(duringFlight.samePortalNode, true, 'unrelated catalog update keeps the existing HTML emoji portal span mounted');
  assert.deepEqual(duringFlight.abortedImages, [], 'unrelated catalog update does not abort the in-flight image fetch');
  assert.equal(duringFlight.unavailableAppearances, 0, 'unrelated catalog update causes zero Unavailable flashes');
  assert.equal(duringFlight.foxFetches, 1, 'unrelated catalog update does not start a duplicate image fetch');
  assert.equal(foxV1Fetches, 1);

  // Release the held fetch -> renders the single shared blob URL cleanly.
  const foxV1Res = page.waitForResponse((res: any) => new URL(res.url()).pathname === FOX_V1.image_url, { timeout: 5_000 });
  releaseFoxV1();
  await foxV1Res;
  await page.waitForFunction(() => {
    const img = document.querySelector<HTMLImageElement>('[data-msg-id="m-html-only"] img[alt=":party_fox:"]');
    return Boolean(img?.getAttribute('src')?.startsWith('blob:'));
  });
  const v1Src = await evalBounded(page, () => document.querySelector<HTMLImageElement>('[data-msg-id="m-html-only"] img[alt=":party_fox:"]')?.getAttribute('src') || '');
  assert.equal(foxV1Fetches, 1);

  // When :party_fox: itself changes to a new id/image_url, the HTML portal updates immediately and revokes the old blob.
  catalog = [FOX_V2, PARROT];
  const v2Fetch = page.waitForResponse((res: any) => new URL(res.url()).pathname === FOX_V2.image_url, { timeout: 5_000 });
  await evalBounded(page, () => {
    window.dispatchEvent(new Event('focus'));
  });
  await v2Fetch;
  await page.waitForFunction((prev: string) => {
    const img = document.querySelector<HTMLImageElement>('[data-msg-id="m-html-only"] img[alt=":party_fox:"]');
    const src = img?.getAttribute('src');
    const spies = (window as any).__spies;
    return Boolean(src && src.startsWith('blob:') && src !== prev && spies.revokedUrls.includes(prev));
  }, v1Src);
  const v2Src = await evalBounded(page, () => document.querySelector<HTMLImageElement>('[data-msg-id="m-html-only"] img[alt=":party_fox:"]')?.getAttribute('src') || '');
  assert.equal(foxV2Fetches, 1);

  // When :party_fox: is removed from the catalog, the HTML message restores literal :party_fox: and revokes v2Src.
  catalog = [PARROT];
  const removeRefresh = page.waitForResponse((res: any) => new URL(res.url()).pathname === '/api/emoji', { timeout: 5_000 });
  await evalBounded(page, () => {
    window.dispatchEvent(new Event('focus'));
  });
  await removeRefresh;
  await page.waitForFunction((prev: string) => {
    const root = document.querySelector('[data-msg-id="m-html-only"]');
    const spies = (window as any).__spies;
    return (
      Boolean(root) &&
      root!.querySelectorAll('img').length === 0 &&
      root!.textContent === 'In flight :party_fox: and code :own_parrot:' &&
      spies.revokedUrls.includes(prev)
    );
  }, v2Src);
  assert.deepEqual(pageErrors, []);
});

test('composer shortcode pick inserts word-boundary spaces around adjacent word characters while keeping spaced and Unicode picks unchanged', async (t) => {
  const { page, pageErrors } = await mountPage(t, {
    initConfig: { showComposer: true, composerCustomEmoji: true },
    onApiRoute: async (route, url) => {
      if (url.pathname === '/api/emoji') {
        return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([FOX_V1]) });
      }
      if (url.pathname === FOX_V1.image_url) {
        return route.fulfill({ status: 200, headers: { 'Content-Type': 'image/png', 'Cache-Control': 'private, no-store' }, body: VALID_PNG_A });
      }
      return route.fulfill({ status: 404, body: '' });
    },
  });

  const editor = page.locator('.deft-composer-editor');
  await editor.waitFor();

  const pickPartyFox = async () => {
    await page.locator('[data-testid="composer-wrap"] button[title="Emoji"]').click();
    const picker = page.getByRole('dialog', { name: 'Emoji' });
    await picker.waitFor();
    await picker.getByRole('button', { name: 'Workspace', exact: true }).click();
    await picker.getByRole('button', { name: ':party_fox:', exact: true }).click();
    await picker.waitFor({ state: 'detached' });
  };
  const clearEditor = async () => {
    await editor.click();
    await keyPress(page, 'ControlOrMeta+a');
    await keyPress(page, 'Backspace');
    await page.waitForFunction(() => (document.querySelector('.deft-composer-editor')?.textContent || '') === '');
  };

  // 1. After "hi" -> prepends space -> "hi :party_fox:"
  await editor.click();
  await keyType(page, 'hi');
  await pickPartyFox();
  assert.equal(await textContentBounded(editor), 'hi :party_fox:');

  // 2. Between "hi" and "there" -> pads both sides -> "hi :party_fox: there"
  await clearEditor();
  await keyType(page, 'hithere');
  for (let i = 0; i < 5; i += 1) await keyPress(page, 'ArrowLeft');
  await pickPartyFox();
  assert.equal(await textContentBounded(editor), 'hi :party_fox: there');

  // 3. After "Hello " -> no extra space -> "Hello :party_fox:"
  await clearEditor();
  await keyType(page, 'Hello ');
  await pickPartyFox();
  assert.equal(await textContentBounded(editor), 'Hello :party_fox:');

  // 4. Unicode emoji pick after "hi" stays unchanged ("hi🚀") and still records frequent (while shortcode never did).
  await clearEditor();
  await keyType(page, 'hi');
  await page.locator('[data-testid="composer-wrap"] button[title="Emoji"]').click();
  const picker = page.getByRole('dialog', { name: 'Emoji' });
  await picker.waitFor();
  await picker.getByRole('textbox', { name: 'Search emoji' }).fill('rocket');
  const rocket = picker.locator('button:not([aria-label])').first();
  await rocket.waitFor();
  await rocket.click();
  await picker.waitFor({ state: 'detached' });
  assert.equal(await textContentBounded(editor), 'hi🚀');

  const frequent = await evalBounded(page, () => JSON.parse(localStorage.getItem('deft-frequent-emoji') || '{}'));
  assert.deepEqual(frequent, { '🚀': 1 }, 'Unicode pick recorded in frequent while custom shortcodes were never written');
  assert.deepEqual(pageErrors, []);
});
