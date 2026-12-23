// Layout checks measure where overlays and screens come to rest, so these pages ask for reduced motion (motion 170).
import assert from 'node:assert/strict';
import test, { before } from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { appHtml, appStyles } from '../../test/mounted/app-styles';
import { takes44, tapSize } from '../../test/mounted/tap-area';

// Documents in chat (plan Task F13), mounted in Chromium.
// - With the app's Tailwind utilities, at a phone width (375 px) and a
//   desktop width (1280 px): a document card, the card a viewer who can't
//   open the document sees, and the posting prompt. Nothing may overflow the
//   viewport, a long title is cut short inside its card, and the prompt's
//   controls stay on screen. Share sends F9's POST /api/documents/:id/shares
//   for the chat at the role chosen; "Don't share" only closes the prompt.
// - Inside the real AuthProvider: when one person signs out and another
//   signs in in the same tab, the second never sees the first's card title,
//   not even before their own cards arrive (rule C4; fix round 1, I1).
// - The thread panel shows the document cards of the thread's parent and of
//   its replies (I3).
// - The composer can't schedule a message while documents are attached
//   (scheduled messages don't carry them yet).
// - Plan Task U14 (component harnesses, never the whole chat; every page is
//   U1's appHtml({ theme: 'dark' }) with appStyles: globals.css, its tokens and
//   component classes, the controls):
//   (a)/(b) a locked card's next step: "Ask {author} for access" under a
//   person's message, which opens a DM with them (the messages harness stubs
//   ChatContext's openDmWith onto window.__dmCalls; the real provider needs
//   the whole layout), and the plain line under the viewer's own or an
//   agent's message; (c) a pasted /d/<id> link unfurls only through the
//   viewer-scoped POST /api/documents/cards (rule C4); (d)/(e) the Docs tab's
//   two-line rows, named only through /api/members, and its 390 px targets.
// - DOCS-UI polish: a locked card whose author isn't in the members list
//   offers no DM; the Docs tab names Defty through org.defty_user_id (an
//   AuthContext harness, docsTabDefty); at 390 px a long Docs-tab title wraps
//   and the role pill sits under the detail line, at 1280 px it's cut short.
// - CONN-A4: `/note` in the chat (the real chat page with SpaceChat, on the
//   test/mounted boundaries) shows its card and the posting prompt from the
//   post's answer, with no socket event; a later message:new adds nothing.
const web = fileURLToPath(new URL('../..', import.meta.url));
const require = createRequire(path.join(web, 'package.json'));
const { chromium } = require('playwright');
const { build } = require('esbuild');

const NEXT_STUBS: Record<string, string> = {
  'next/navigation': 'export const usePathname = () => window.location.pathname; export const useRouter = () => ({ push() {}, replace() {}, refresh() {}, back() {}, prefetch() {} }); export const useSearchParams = () => new URLSearchParams(window.location.search);',
  'next/link': "import { createElement } from 'react'; export default function Link({ href, children, prefetch, ...rest }) { return createElement('a', { href, ...rest }, children); }",
  'next/image': "import { createElement } from 'react'; export default function Image({ priority, ...rest }) { return createElement('img', rest); }",
};

const src = (file: string) => JSON.stringify(path.join(web, 'src', file));
const LONG_TITLE = 'Checkout redesign: the complete specification for payments, refunds, retries and every edge case we found in review';

function token(claims: Record<string, string>): string {
  return `header.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.signature`;
}
const TOKEN_A = token({ id: 'user-a', org_id: 'org', sid: 'session-a', jti: 'a1' });
const TOKEN_B = token({ id: 'user-b', org_id: 'org', sid: 'session-b', jti: 'b1' });
const me = (id: string) => ({
  user: { id, name: id === 'user-a' ? 'Ana' : 'Ben', email: `${id}@example.test`, timezone: 'UTC', role: 'member' },
  org: { id: 'org', name: 'Org', slug: 'org' },
});

const ENTRIES: Record<string, string> = {
  // The card and the posting prompt, for the layout test. The session scope is set as AuthProvider sets it.
  layout: `import { createElement, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { SWRConfig } from 'swr';
import { setActiveSessionCacheScope } from ${src('lib/session-cache.ts')};
import { DocumentCard } from ${src('components/documents/document-card.tsx')};
import { PostingPrompt } from ${src('components/documents/posting-prompt.tsx')};
setActiveSessionCacheScope('scope-a');
function Harness() {
  const [open, setOpen] = useState(true);
  return createElement(SWRConfig, { value: { dedupingInterval: 0 } },
    createElement('div', { style: { padding: '16px' }, id: 'harness' },
      createElement('div', { 'data-testid': 'message-body' },
        createElement('p', null, 'Spec is ready for a look'),
        createElement(DocumentCard, { card: { id: 'doc-1', title: ${JSON.stringify(LONG_TITLE)}, icon: null, drive_name: 'Engineering', role: 'comment' } }),
        createElement(DocumentCard, { card: null, documentId: 'doc-2' }),
        open ? createElement(PostingPrompt, { sessionScope: 'scope-a', documentId: 'doc-1', spaceId: 'space-1', spaceName: 'design-and-research', isDm: false, onClose: () => setOpen(false) })
          : createElement('p', { 'data-testid': 'prompt-closed' }, 'closed'))));
}
createRoot(document.getElementById('root')).render(createElement(Harness));`,
  // A message's cards inside the real AuthProvider, with a button that signs in as someone else.
  switching: `import { createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { AuthProvider, useAuth } from ${src('lib/auth-context.tsx')};
import { MessageDocuments } from ${src('components/documents/document-card.tsx')};
function Harness() {
  const { user, sessionCacheScope, login } = useAuth();
  return createElement('div', null,
    createElement('p', { 'data-testid': 'who' }, user ? user.id : 'nobody'),
    createElement('button', { type: 'button', onClick: () => { void login('ben@example.test', 'password').catch(() => {}); } }, 'Sign in as Ben'),
    createElement(MessageDocuments, { metadata: { documents: [{ id: 'doc-1' }] }, sessionScope: sessionCacheScope, spaceId: 'space-1', spaceName: 'design', isDm: false }));
}
createRoot(document.getElementById('root')).render(createElement(AuthProvider, null, createElement(Harness)));`,
  // The Drive sidebar's own list (useDrives: the unscoped /api/drives key) inside the real AuthProvider, shown only
  // while someone is signed in (as the app's shell gates it), with Sign out and Sign in as Ben (final review I6).
  driveSwitch: `import { createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { AuthProvider, useAuth } from ${src('lib/auth-context.tsx')};
import { useDrives } from ${src('components/drive/drive-sidebar.tsx')};
function Drives() {
  const { data } = useDrives();
  return createElement('ul', { 'data-testid': 'drives' }, (data?.drives ?? []).map((drive) => createElement('li', { key: drive.id }, drive.name)));
}
function Harness() {
  const { user, login, logout } = useAuth();
  return createElement('div', null,
    createElement('p', { 'data-testid': 'who' }, user ? user.id : 'nobody'),
    createElement('button', { type: 'button', onClick: () => { void logout(); } }, 'Sign out'),
    createElement('button', { type: 'button', onClick: () => { void login('ben@example.test', 'password').catch(() => {}); } }, 'Sign in as Ben'),
    user ? createElement(Drives) : null);
}
createRoot(document.getElementById('root')).render(createElement(AuthProvider, null, createElement(Harness)));`,
  // The real thread panel, inside the real AuthProvider.
  thread: `import { createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { AuthProvider } from ${src('lib/auth-context.tsx')};
import { ThreadPanel } from ${src('components/thread-panel.tsx')};
const parent = { id: 'parent-1', content: 'The parent message', space_id: 'space-1', user_id: 'user-a', user_name: 'Ana', user_avatar: null,
  is_deleted: false, edited_at: null, created_at: '2026-11-26T10:00:00.000Z', reactions: [], metadata: { documents: [{ id: 'doc-parent' }] } };
createRoot(document.getElementById('root')).render(createElement(AuthProvider, null, createElement(ThreadPanel, { parentMessage: parent, spaceId: 'space-1', spaceName: 'design', isDm: false, onClose: () => {} })));`,
  // The composer, with documents attached until the test clears them.
  composer: `import { createElement, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { RichComposer } from ${src('components/rich-composer.tsx')};
function Harness() {
  const [count, setCount] = useState(1);
  return createElement('div', { style: { padding: '16px' } },
    createElement('button', { type: 'button', 'data-testid': 'clear-documents', onClick: () => setCount(0) }, 'Clear documents'),
    createElement(RichComposer, {
      placeholder: window.__placeholder || 'Message #design', onSend: async () => {}, onScheduleSend: async () => {}, pendingFiles: [], onRemovePendingFile: () => {},
      onFileSelect: () => {}, onPaste: () => {}, uploading: false, uploadProgress: 0, onAttachDocument: () => {}, pendingDocuments: Array.from({ length: count }, (_, i) => ({ id: 'doc-' + i })),
    }));
}
createRoot(document.getElementById('root')).render(createElement(Harness));`,
  // Messages with documents, each rendered as the chat renders them (MessageDocuments with the message's text, its
  // author through messageAuthor and the members list, and the viewer's id). ChatContext is the default one with
  // the members, and an openDmWith that records its arguments on window.__dmCalls.
  messages: `import { createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { setActiveSessionCacheScope } from ${src('lib/session-cache.ts')};
import { ChatContext, useChatContext } from ${src('lib/chat-context.tsx')};
import { MessageDocuments, messageAuthor, messageLinkPreviews } from ${src('components/documents/document-card.tsx')};
setActiveSessionCacheScope('scope-a');
window.__dmCalls = [];
// The link previews the server sent for each message (message:link_previews), drawn as SpaceChat draws them:
// through messageLinkPreviews (final review I4), one preview element each.
const previews = {
  'm-link': [
    { url: 'http://127.0.0.1/d/doc-9', title: 'Deft', description: null, image: null, favicon: null, siteName: 'Deft' },
    { url: 'https://example.com/post', title: 'An outside post', description: null, image: null, favicon: null, siteName: 'Example' },
  ],
};
const members = [
  { id: 'user-a', name: 'Ana Ruiz', email: 'a@example.test', avatar_url: null, kind: 'human' },
  { id: 'user-sam', name: 'Sam Lee', email: 'sam@example.test', avatar_url: null, kind: 'human' },
  { id: 'user-defty', name: 'Defty', email: 'deft-agent@system.local', avatar_url: null, kind: 'agent' },
  { id: 'user-ben', name: 'Ben Ode', email: 'ben@example.test', avatar_url: null, kind: 'human' },
];
const messages = [
  { id: 'm-sam', user_id: 'user-sam', user_name: 'Sam Lee', content: 'Have a look', metadata: { documents: [{ id: 'doc-locked-sam' }] } },
  { id: 'm-self', user_id: 'user-a', user_name: 'Ana Ruiz', content: 'Mine', metadata: { documents: [{ id: 'doc-locked-self' }] } },
  { id: 'm-agent', user_id: 'user-defty', user_name: 'Defty', content: 'From the agent', metadata: { is_agent_reply: true, documents: [{ id: 'doc-locked-agent' }] } },
  { id: 'm-link', user_id: 'user-ben', user_name: 'Ben Ode', content: '<p>Spec: <a href="http://127.0.0.1/d/doc-9">http://127.0.0.1/d/doc-9</a></p>', metadata: null },
  // Polish: someone the viewer's members list doesn't hold (left, or hidden from this viewer).
  { id: 'm-absent', user_id: 'user-gone', user_name: 'Gale Moss', content: 'Old one', metadata: { documents: [{ id: 'doc-locked-absent' }] } },
];
function Harness() {
  const chat = useChatContext();
  const value = { ...chat, orgMembers: members, openDmWith: async (id, name) => { window.__dmCalls.push([id, name]); return true; } };
  return createElement(ChatContext.Provider, { value },
    createElement('div', { style: { padding: '16px' } }, messages.map((msg) => createElement('div', { key: msg.id, 'data-testid': 'message-' + msg.id },
      createElement('p', null, msg.user_name + ': ' + msg.id),
      ...messageLinkPreviews(previews[msg.id], msg.metadata, msg.content).map((preview, index) =>
        createElement('a', { key: 'lp-' + index, href: preview.url, 'data-testid': 'link-preview' }, preview.title)),
      createElement(MessageDocuments,{ metadata: msg.metadata, sessionScope: 'scope-a', text: msg.content, author: messageAuthor(msg, members), selfId: 'user-a' })))));
}
createRoot(document.getElementById('root')).render(createElement(Harness));`,
  // A chat's Docs tab, read under a session scope as AuthProvider sets it, inside an AuthContext whose org
  // carries no Defty id (so Defty's id is unknown), with the toast column the (app) layout renders.
  // window.__docsTab names the chat (whether it is a DM, and whether it is a public channel: by default when not a DM) when a test sets it.
  // A 'docs-tab-toggle' event on window switches to another tab and back: the Docs tab unmounts and mounts again
  // in the same SWR cache, as space-chat.tsx does when the chat's Chat tab is opened.
  docsTab: `import { createElement, useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { setActiveSessionCacheScope } from ${src('lib/session-cache.ts')};
import { AuthContext } from ${src('lib/auth-context.tsx')};
import { Toasts } from ${src('components/toast.tsx')};
import { SpaceDocsTab } from ${src('components/documents/space-docs-tab.tsx')};
setActiveSessionCacheScope('scope-a');
const chat = window.__docsTab || { spaceName: 'design', isDm: false };
const auth = {
  user: { id: 'user-a', name: 'Ana', email: 'user-a@example.test', timezone: 'UTC', role: 'member' },
  org: { id: 'org', name: 'Org', slug: 'org' },
  paused: null, loading: false, sessionCacheScope: 'scope-a',
};
function Docs() {
  const [shown, setShown] = useState(true);
  useEffect(() => {
    const toggle = () => setShown((value) => !value);
    window.addEventListener('docs-tab-toggle', toggle);
    return () => window.removeEventListener('docs-tab-toggle', toggle);
  }, []);
  return shown
    ? createElement(SpaceDocsTab, { sessionScope: 'scope-a', spaceId: 'space-1', spaceName: chat.spaceName, isDm: chat.isDm, isPublic: chat.isPublic ?? !chat.isDm })
    : createElement('div', { 'data-testid': 'docs-tab-away' }, 'Chat');
}
createRoot(document.getElementById('root')).render(createElement(AuthContext.Provider, { value: auth },
  createElement('div', { style: { display: 'flex', flexDirection: 'column', height: '100vh' } }, createElement(Docs)),
  createElement(Toasts)));`,
  // The same Docs tab inside an AuthContext whose org carries Defty's id (as GET /api/auth/me gives it, M9).
  docsTabDefty: `import { createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { setActiveSessionCacheScope } from ${src('lib/session-cache.ts')};
import { AuthContext } from ${src('lib/auth-context.tsx')};
import { SpaceDocsTab } from ${src('components/documents/space-docs-tab.tsx')};
setActiveSessionCacheScope('scope-a');
const auth = {
  user: { id: 'user-a', name: 'Ana', email: 'user-a@example.test', timezone: 'UTC', role: 'member' },
  org: { id: 'org', name: 'Org', slug: 'org', defty_user_id: 'user-defty' },
  paused: null, loading: false, sessionCacheScope: 'scope-a',
};
createRoot(document.getElementById('root')).render(createElement(AuthContext.Provider, { value: auth },
  createElement('div', { style: { display: 'flex', flexDirection: 'column', height: '100vh' } },
    createElement(SpaceDocsTab, { sessionScope: 'scope-a', spaceId: 'space-1', spaceName: 'design', isDm: false, isPublic: true }))));`,
};

const bundled = new Map<string, string>();
async function bundle(name: keyof typeof ENTRIES): Promise<string> {
  const cached = bundled.get(name);
  if (cached) return cached;
  const result = await build({
    stdin: { contents: ENTRIES[name], resolveDir: web, loader: 'tsx' },
    bundle: true,
    write: false,
    platform: 'browser',
    format: 'iife',
    banner: { js: 'var process = { env: {} };' },
    jsx: 'automatic',
    loader: { '.css': 'empty' },
    alias: { '@': path.join(web, 'src') },
    define: {
      'process.env.NODE_ENV': '"test"',
      'process.env.NEXT_PUBLIC_API_URL': '"http://127.0.0.1"',
    },
    plugins: [{
      name: 'next-stubs',
      setup(b: any) {
        b.onResolve({ filter: /^next\/(navigation|link|image)$/ }, (args: any) => ({ path: args.path, namespace: 'next-stub' }));
        b.onLoad({ filter: /.*/, namespace: 'next-stub' }, (args: any) => ({ contents: NEXT_STUBS[args.path], loader: 'js', resolveDir: web }));
      },
    }],
  });
  const js = result.outputFiles[0].text as string;
  bundled.set(name, js);
  return js;
}

/**
 * The page every test mounts into: U1's appHtml in the dark theme, with the app styles (globals.css with its
 * tokens and component classes, and the Tailwind utilities for the components these tests mount and the controls).
 */
let PAGE = '';
before(async () => {
  PAGE = appHtml({
    theme: 'dark',
    css: await appStyles(['src/components/documents', 'src/components/rich-composer.tsx', 'src/components/thread-panel.tsx', 'src/components/controls']),
  });
});

async function launch() {
  return chromium.launch({ headless: true, ...(process.env.DEFT_TEST_BROWSER_EXECUTABLE ? { executablePath: process.env.DEFT_TEST_BROWSER_EXECUTABLE } : {}) });
}

/** Opens the page, signs in with `access` when given, and runs the `name` bundle. `before` runs in the page first. */
async function mount(tab: any, name: keyof typeof ENTRIES, access: string | null, before?: string) {
  await tab.goto('http://127.0.0.1/chat');
  if (access) {
    await tab.evaluate(`localStorage.setItem('deft-access-token', ${JSON.stringify(access)}); localStorage.setItem('deft-refresh-token', ${JSON.stringify(access)});`);
  }
  if (before) await tab.evaluate(before);
  await tab.addScriptTag({ content: await bundle(name) });
}

/** Measures the mounted page: the viewport, each element's box, and whether the long title is cut short. */
const MEASURE = `(() => {
  const box = (el) => {
    if (!el) throw new Error('missing element');
    const r = el.getBoundingClientRect();
    return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width };
  };
  const card = document.querySelector('[data-testid="document-card"]');
  const title = card ? card.querySelector('span span') : null;
  const prompt = document.querySelector('[data-testid="posting-prompt"]');
  const buttons = prompt ? Array.from(prompt.querySelectorAll('button')) : [];
  const button = (text) => buttons.find((b) => (b.textContent || '').trim() === text) || null;
  return {
    overflow: document.documentElement.scrollWidth,
    viewport: window.innerWidth,
    card: box(card),
    title: box(title),
    hidden: box(document.querySelector('[data-testid="document-card-hidden"]')),
    prompt: box(prompt),
    controls: { role: box(prompt ? prompt.querySelector('button[aria-haspopup="menu"]') : null), share: box(button('Share')), dontShare: box(button("Don't share")) },
    noSelect: !prompt || prompt.querySelector('select') === null,
    titleTruncated: !!title && title.scrollWidth > title.clientWidth,
    sentence: prompt ? prompt.textContent || '' : '',
  };
})()`;

type Box = { left: number; right: number; top: number; bottom: number; width: number };
type Seen = {
  overflow: number; viewport: number;
  card: Box; title: Box; hidden: Box; prompt: Box; controls: Record<string, Box>;
  titleTruncated: boolean; sentence: string; noSelect: boolean;
};

async function mountAt(browser: any, width: number): Promise<{ seen: Seen; shares: unknown[]; closed: boolean }> {
  const tab = await browser.newPage({ reducedMotion: 'reduce', viewport: { width, height: 800 } });
  tab.setDefaultTimeout(6000);
  const shares: unknown[] = [];
  await tab.route('**/*', (route: any) => {
    const request = route.request();
    const url = new URL(request.url());
    const json = (status: number, body: unknown) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
    if (url.origin !== 'http://127.0.0.1') return route.abort();
    if (url.pathname === '/chat') return route.fulfill({ contentType: 'text/html', body: PAGE });
    if (url.pathname === '/api/documents/doc-1/audience' && url.searchParams.get('space_id') === 'space-1') {
      return json(200, { cannot_open: 8, guests: 1, can_share: true });
    }
    if (url.pathname === '/api/documents/doc-1/shares' && request.method() === 'POST') {
      shares.push(JSON.parse(request.postData() ?? 'null'));
      return json(201, { share: { id: 'share-1' }, shared_subpages: 0, skipped_subpages: 0 });
    }
    return route.abort();
  });
  await mount(tab, 'layout', null);
  await tab.getByText(/people in #design-and-research can't open this/).waitFor();

  // Plain JavaScript, sent as text: tsx's helpers (`__name`) don't exist in the page.
  const seen: Seen = await tab.evaluate(MEASURE);

  // The role picker is the shared MenuSelect (U14): open it and pick "Can edit".
  await tab.getByRole('button', { name: 'Role for #design-and-research' }).click();
  await tab.getByRole('menuitemradio', { name: 'Can edit' }).click();
  await tab.getByRole('button', { name: 'Share', exact: true }).click();
  await tab.getByText(/Shared with #design-and-research/).waitFor();
  // A second prompt run: "Don't share" closes it and sends nothing.
  await tab.reload();
  await tab.addScriptTag({ content: await bundle('layout') });
  await tab.getByRole('button', { name: "Don't share" }).click();
  await tab.getByTestId('prompt-closed').waitFor();
  const closed = await tab.getByTestId('posting-prompt').count() === 0;
  await tab.close();
  return { seen, shares, closed };
}

for (const width of [375, 1280]) {
  test(`documents in chat at ${width} px: cards and the posting prompt fit, and Share sends the chosen role`, async () => {
    const browser = await launch();
    try {
      const { seen, shares, closed } = await mountAt(browser, width);
      assert.ok(seen.overflow <= seen.viewport, `no horizontal scroll: page ${seen.overflow} px wide in a ${seen.viewport} px viewport`);
      for (const [name, box] of Object.entries({ card: seen.card, hidden: seen.hidden, prompt: seen.prompt, ...seen.controls })) {
        assert.ok(box.left >= 0 && box.right <= seen.viewport, `${name} stays on screen: ${JSON.stringify(box)}`);
        assert.ok(box.width > 0, `${name} is drawn`);
      }
      assert.ok(seen.card.width <= 360, `a card is at most 360 px wide: ${seen.card.width}`);
      assert.ok(seen.title.right <= seen.card.right, 'the title stays inside its card');
      assert.equal(seen.titleTruncated, true, 'a long title is cut short');
      for (const name of ['role', 'share', 'dontShare']) {
        const box = seen.controls[name]!;
        assert.ok(box.right <= seen.prompt.right + 0.5 && box.bottom <= seen.prompt.bottom + 0.5, `${name} sits inside the prompt`);
        assert.ok(box.bottom - box.top >= 32, `${name} is big enough to tap: ${box.bottom - box.top} px`);
      }
      assert.match(seen.sentence, /8 people in #design-and-research can't open this, including 1 guest\./);
      assert.equal(seen.noSelect, true, 'the prompt has no native select');
      assert.deepEqual(shares, [{ principal_type: 'space', principal_id: 'space-1', role: 'edit' }]);
      assert.equal(closed, true, "Don't share closes the prompt");
    } finally {
      await browser.close();
    }
  });
}

test('signing in as someone else in the same tab never shows them the previous person’s card title', async () => {
  const browser = await launch();
  try {
    const tab = await browser.newPage({ reducedMotion: 'reduce', viewport: { width: 1280, height: 800 } });
    tab.setDefaultTimeout(6000);
    let heldForB: any = null;
    let releaseB: (() => void) | null = null;
    const bAsked = new Promise<void>((resolve) => { releaseB = resolve; });
    await tab.route('**/*', (route: any) => {
      const request = route.request();
      const url = new URL(request.url());
      const auth = request.headers()['authorization'] ?? '';
      const json = (body: unknown) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
      if (url.origin !== 'http://127.0.0.1') return route.abort();
      if (url.pathname === '/chat') return route.fulfill({ contentType: 'text/html', body: PAGE });
      if (url.pathname === '/api/auth/me') return json(me(auth.endsWith(TOKEN_B) ? 'user-b' : 'user-a'));
      if (url.pathname === '/api/auth/login') return json({ accessToken: TOKEN_B, refreshToken: TOKEN_B });
      if (url.pathname === '/api/auth/logout') return json({ success: true });
      if (url.pathname === '/api/documents/cards') {
        if (auth.endsWith(TOKEN_B)) { heldForB = route; releaseB!(); return undefined; }
        return json({ cards: { 'doc-1': { id: 'doc-1', title: 'Only Ana may read this title', icon: null, drive_name: 'Ana’s drive', role: 'edit' } } });
      }
      return route.abort();
    });
    await mount(tab, 'switching', TOKEN_A);
    await tab.getByText('Only Ana may read this title').waitFor();

    await tab.getByRole('button', { name: 'Sign in as Ben' }).click();
    // Watch the page until Ben's own cards request arrives, and a little after while it is held.
    const sightings: string[] = [];
    const watchUntil = Date.now() + 4000;
    const watch = { askedAt: null as number | null };
    void bAsked.then(() => { watch.askedAt = Date.now(); });
    while (Date.now() < watchUntil && (watch.askedAt === null || Date.now() - watch.askedAt < 400)) {
      const text = await tab.evaluate('document.body.innerText') as string;
      if (text.includes('Only Ana may read this title')) sightings.push(text.replace(/\s+/g, ' ').slice(0, 120));
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.deepEqual(sightings, [], 'Ben never saw Ana’s title');
    assert.ok(heldForB, 'Ben’s own cards were asked for');
    assert.equal(await tab.getByTestId('who').textContent(), 'user-b');

    await heldForB.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ cards: { 'doc-1': null } }) });
    await tab.getByText("You can't open this document.").waitFor();
    assert.equal(await tab.getByText('Only Ana may read this title').count(), 0);
  } finally {
    await browser.close();
  }
});

test('final review I6: after a sign-out, the next person signed in in the same tab never sees the previous person\'s cached drives', async () => {
  const browser = await launch();
  try {
    const tab = await browser.newPage({ reducedMotion: 'reduce', viewport: { width: 1280, height: 800 } });
    tab.setDefaultTimeout(6000);
    let heldForB: any = null;
    let releaseB: (() => void) | null = null;
    const bAsked = new Promise<void>((resolve) => { releaseB = resolve; });
    await tab.route('**/*', (route: any) => {
      const request = route.request();
      const url = new URL(request.url());
      const auth = request.headers()['authorization'] ?? '';
      const json = (body: unknown) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
      if (url.origin !== 'http://127.0.0.1') return route.abort();
      if (url.pathname === '/chat') return route.fulfill({ contentType: 'text/html', body: PAGE });
      if (url.pathname === '/api/auth/me') return json(me(auth.endsWith(TOKEN_B) ? 'user-b' : 'user-a'));
      if (url.pathname === '/api/auth/login') return json({ accessToken: TOKEN_B, refreshToken: TOKEN_B });
      if (url.pathname === '/api/auth/logout') return json({ success: true });
      if (url.pathname === '/api/drives') {
        if (auth.endsWith(TOKEN_B)) {
          if (!heldForB) { heldForB = route; releaseB!(); return undefined; }
          return json({ drives: [{ id: 'drive-b', name: 'Ben’s own drive', kind: 'private', role: 'full', frozen: false }] });
        }
        return json({ drives: [{ id: 'drive-a', name: 'Only Ana may see this drive', kind: 'private', role: 'full', frozen: false }] });
      }
      return route.abort();
    });
    await mount(tab, 'driveSwitch', TOKEN_A);
    await tab.getByText('Only Ana may see this drive').waitFor();

    await tab.getByRole('button', { name: 'Sign out' }).click();
    await tab.waitForFunction(() => document.querySelector('[data-testid="who"]')?.textContent === 'nobody');
    await tab.getByRole('button', { name: 'Sign in as Ben' }).click();
    // Watch the page until Ben's own drives request arrives, and a little after while it is held.
    const sightings: string[] = [];
    const watchUntil = Date.now() + 4000;
    const watch = { askedAt: null as number | null };
    void bAsked.then(() => { watch.askedAt = Date.now(); });
    while (Date.now() < watchUntil && (watch.askedAt === null || Date.now() - watch.askedAt < 400)) {
      const text = await tab.evaluate('document.body.innerText') as string;
      if (text.includes('Only Ana may see this drive')) sightings.push(text.replace(/\s+/g, ' ').slice(0, 120));
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.deepEqual(sightings, [], 'Ben never saw Ana’s drive');
    assert.ok(heldForB, 'Ben’s own drives were asked for');
    assert.equal(await tab.getByTestId('who').textContent(), 'user-b');

    await heldForB.fulfill({ status: 200, contentType: 'application/json',
      body: JSON.stringify({ drives: [{ id: 'drive-b', name: 'Ben’s own drive', kind: 'private', role: 'full', frozen: false }] }) });
    await tab.getByText('Ben’s own drive').waitFor();
    assert.equal(await tab.getByText('Only Ana may see this drive').count(), 0);
  } finally {
    await browser.close();
  }
});

test('the thread panel shows the document cards of the parent message and of its replies', async () => {
  const browser = await launch();
  try {
    const tab = await browser.newPage({ reducedMotion: 'reduce', viewport: { width: 1280, height: 800 } });
    tab.setDefaultTimeout(6000);
    const asked: string[] = [];
    await tab.route('**/*', (route: any) => {
      const request = route.request();
      const url = new URL(request.url());
      const json = (body: unknown) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
      if (url.origin !== 'http://127.0.0.1') return route.abort();
      if (url.pathname === '/chat') return route.fulfill({ contentType: 'text/html', body: PAGE });
      if (url.pathname === '/api/auth/me') return json(me('user-a'));
      if (url.pathname === '/api/messages/parent-1/thread') {
        return json({
          parent: { id: 'parent-1', content: 'The parent message', space_id: 'space-1', user_id: 'user-a', user_name: 'Ana', user_avatar: null,
            is_deleted: false, edited_at: null, created_at: '2026-11-26T10:00:00.000Z', reactions: [], metadata: { documents: [{ id: 'doc-parent' }] } },
          replies: [{ id: 'reply-1', content: 'A reply with a document', space_id: 'space-1', parent_id: 'parent-1', user_id: 'user-b', user_name: 'Ben',
            user_avatar: null, is_deleted: false, edited_at: null, created_at: '2026-11-26T10:01:00.000Z', reactions: [], metadata: { documents: [{ id: 'doc-reply' }] } }],
        });
      }
      if (url.pathname === '/api/messages/parent-1/thread-read') return json({ success: true });
      if (url.pathname === '/api/agent/actions/pending-by-space') return json([]);
      if (url.pathname === '/api/documents/cards') {
        const ids = (JSON.parse(request.postData() ?? '{}').ids ?? []) as string[];
        asked.push(...ids);
        const cards: Record<string, unknown> = {};
        for (const id of ids) {
          cards[id] = id === 'doc-parent' ? { id, title: 'The parent’s document', icon: null, drive_name: 'Design', role: 'edit' } : null;
        }
        return json({ cards });
      }
      return route.abort();
    });
    await mount(tab, 'thread', TOKEN_A);
    await tab.getByText('A reply with a document').waitFor();
    await tab.getByText('The parent’s document').waitFor();
    await tab.getByText("You can't open this document.").waitFor();
    assert.deepEqual([...new Set(asked)].sort(), ['doc-parent', 'doc-reply']);
  } finally {
    await browser.close();
  }
});

test('the composer can’t schedule a message while documents are attached', async () => {
  const browser = await launch();
  try {
    const tab = await browser.newPage({ reducedMotion: 'reduce', viewport: { width: 1280, height: 800 } });
    tab.setDefaultTimeout(6000);
    await tab.route('**/*', (route: any) => {
      const url = new URL(route.request().url());
      if (url.origin === 'http://127.0.0.1' && url.pathname === '/chat') return route.fulfill({ contentType: 'text/html', body: PAGE });
      return route.abort();
    });
    await mount(tab, 'composer', null);
    const schedule = tab.locator('button:has(svg.lucide-clock)');
    await schedule.waitFor();
    assert.equal(await schedule.isDisabled(), true, 'scheduling is off while a document is attached');
    assert.equal(await schedule.getAttribute('title'), 'Scheduling doesn’t support attached documents yet');

    // With text and no documents, scheduling is back.
    await tab.locator('.ProseMirror').click();
    await tab.keyboard.type('See you tomorrow');
    await tab.getByTestId('clear-documents').click();
    assert.equal(await schedule.isDisabled(), false);
    assert.equal(await schedule.getAttribute('title'), 'Schedule send');
  } finally {
    await browser.close();
  }
});

// DOCS-UI polish3 P14 (visual review 2, ui-P-chat-header-390-dark.png): with a long channel name the phone composer's
// placeholder wrapped and its second line was cut in half. It stays on one line, ending in an ellipsis.
type PlaceholderLook = { whiteSpace: string; textOverflow: string; position: string; lineHeight: number; paragraph: number; box: { scroll: number; client: number } };
test('polish3 P14: at 390 px a long composer placeholder stays on one line with an ellipsis', async () => {
  const browser = await launch();
  try {
    const tab = await browser.newPage({ reducedMotion: 'reduce', viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
    tab.setDefaultTimeout(6000);
    await tab.route('**/*', (route: any) => {
      const url = new URL(route.request().url());
      if (url.origin === 'http://127.0.0.1' && url.pathname === '/chat') return route.fulfill({ contentType: 'text/html', body: PAGE });
      return route.abort();
    });
    await tab.goto('http://127.0.0.1/chat');
    await tab.evaluate(() => { (window as any).__placeholder = 'Message #docs-ui-long-channel-name-for-release-planning-and-engineering-discussions'; });
    await tab.addScriptTag({ content: await bundle('composer') });
    const paragraph = tab.locator('.ProseMirror p.is-empty');
    await paragraph.waitFor();
    const look: PlaceholderLook = await paragraph.evaluate((p: HTMLElement): PlaceholderLook => {
      const before = window.getComputedStyle(p, '::before');
      const box = p.closest('.ProseMirror')!.parentElement!.parentElement as HTMLElement;
      return {
        whiteSpace: before.whiteSpace, textOverflow: before.textOverflow, position: before.position,
        lineHeight: Number.parseFloat(window.getComputedStyle(p).lineHeight),
        paragraph: p.getBoundingClientRect().height,
        box: { scroll: box.scrollHeight, client: box.clientHeight },
      };
    });
    assert.equal(look.whiteSpace, 'nowrap', `one line (${JSON.stringify(look)})`);
    assert.equal(look.textOverflow, 'ellipsis', 'ends in an ellipsis');
    assert.ok(look.paragraph <= look.lineHeight + 1, `the empty line stays one line tall (${JSON.stringify(look)})`);
    assert.ok(look.box.scroll <= look.box.client + 1, `nothing is cut in the composer box (${JSON.stringify(look)})`);
    const overflow: number = await tab.evaluate((): number => document.documentElement.scrollWidth - window.innerWidth);
    assert.ok(overflow <= 0, `nothing past the viewport (overflow ${overflow}px)`);
  } finally {
    await browser.close();
  }
});

// ── Plan Task U14 ───────────────────────────────────────────────────────────

/** Mounts the messages harness. `doc9` is what the cards endpoint answers for the linked doc-9. Every request path is kept. */
async function mountMessages(browser: any, doc9: 'card' | 'null', options: { touch?: boolean } = {}) {
  const context = await browser.newContext({ reducedMotion: 'reduce',
    viewport: options.touch ? { width: 390, height: 844 } : { width: 1280, height: 800 },
    ...(options.touch ? { hasTouch: true, isMobile: true } : {}),
  });
  const tab = await context.newPage();
  tab.setDefaultTimeout(6000);
  const asked: string[] = [];
  const paths: string[] = [];
  await tab.route('**/*', (route: any) => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.origin !== 'http://127.0.0.1') return route.abort();
    paths.push(`${request.method()} ${url.pathname}`);
    if (url.pathname === '/chat') return route.fulfill({ contentType: 'text/html', body: PAGE });
    if (url.pathname === '/api/documents/cards' && request.method() === 'POST') {
      const ids = (JSON.parse(request.postData() ?? '{}').ids ?? []) as string[];
      asked.push(...ids);
      const cards: Record<string, unknown> = {};
      for (const id of ids) {
        cards[id] = id === 'doc-9' && doc9 === 'card' ? { id, title: 'Linked spec', icon: null, drive_name: 'Engineering', role: 'comment' } : null;
      }
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ cards }) });
    }
    return route.abort();
  });
  await mount(tab, 'messages', null);
  return { context, tab, asked, paths };
}

/** A locked card's own buttons (Connected Docs B3): Request access and the role it asks for. */
const LOCKED_CARD_BUTTONS = ['Request access', 'Access to ask for: Can view'];

/** The accessible names of the buttons in `scope`, in order. */
async function buttonNames(scope: any): Promise<string[]> {
  const buttons = scope.getByRole('button');
  const names: string[] = [];
  for (let at = 0; at < await buttons.count(); at += 1) {
    const button = buttons.nth(at);
    names.push(((await button.getAttribute('aria-label')) ?? (await button.innerText())).trim());
  }
  return names;
}

test('U14 (a): a locked card under Sam’s message offers "Ask Sam Lee for access", which opens a DM with Sam; 44×44 at 390 px with touch', async () => {
  const browser = await launch();
  try {
    const { tab } = await mountMessages(browser, 'card', { touch: true });
    const sam = tab.getByTestId('message-m-sam');
    await sam.getByText("You can't open this document.").waitFor();
    const ask = sam.getByRole('button', { name: 'Ask Sam Lee for access' });
    await ask.waitFor();
    const box = await ask.boundingBox();
    assert.ok(box && box.width >= 44 && box.height >= 44, `the button is at least 44×44: ${JSON.stringify(box)}`);
    assert.equal(await sam.getByText('Ask whoever posted it to share it with you.').count(), 0);
    await ask.click();
    assert.deepEqual(await tab.evaluate('window.__dmCalls'), [['user-sam', 'Sam Lee']], 'openDmWith gets Sam’s id and name');
    const width = await tab.evaluate('document.documentElement.scrollWidth') as number;
    assert.ok(width <= 390, `no sideways scroll: ${width}`);
  } finally {
    await browser.close();
  }
});

test('U14 (b): under the viewer’s own message, or an agent’s, a locked card offers no DM, only the "whoever posted it" line', async () => {
  const browser = await launch();
  try {
    const { tab } = await mountMessages(browser, 'card');
    for (const id of ['m-self', 'm-agent']) {
      const message = tab.getByTestId(`message-${id}`);
      await message.getByText("You can't open this document.").waitFor();
      await message.getByText('Ask whoever posted it to share it with you.').waitFor();
      assert.deepEqual(await buttonNames(message), LOCKED_CARD_BUTTONS, `${id}: Request access and its role menu only, no DM button`);
      assert.equal(await message.getByText(/for access/).count(), 0, `${id}: no "Ask … for access"`);
    }
    assert.deepEqual(await tab.evaluate('window.__dmCalls'), []);
  } finally {
    await browser.close();
  }
});

test('U14 (c): a pasted /d/<id> link unfurls through the viewer-scoped cards endpoint; with null, the locked card and no title', async () => {
  const browser = await launch();
  try {
    const shown = await mountMessages(browser, 'card');
    const linked = shown.tab.getByTestId('message-m-link');
    await linked.getByText('Linked spec').waitFor();
    assert.equal(await linked.locator('a[data-testid="document-card"]').getAttribute('href'), '/d/doc-9');
    // Polish2 P7: the role reads as it does everywhere else ("Can comment", "Full access"), not in lower case.
    await linked.getByText('Engineering · Can comment', { exact: true }).waitFor();
    assert.equal(await linked.locator('[data-testid="document-card"], [data-testid="document-card-hidden"]').count(), 1, 'one card for the link');
    assert.ok(shown.asked.includes('doc-9'), `POST /api/documents/cards asked for doc-9: ${JSON.stringify(shown.asked)}`);
    // Final review I4: the server's generic "Deft" preview of the same /d/ link is not drawn too; only the card shows.
    // A preview of another site stays.
    const linkPreviews = linked.getByTestId('link-preview');
    assert.deepEqual(await linkPreviews.allInnerTexts(), ['An outside post']);
    assert.equal(await linked.locator('[data-testid="link-preview"][href*="/d/"]').count(), 0, 'no preview for the document link');
    await shown.context.close();

    const hidden = await mountMessages(browser, 'null');
    const locked = hidden.tab.getByTestId('message-m-link');
    await locked.getByText("You can't open this document.").waitFor();
    assert.equal(await hidden.tab.getByText('Linked spec').count(), 0, 'no title');
    assert.equal(await locked.locator('[data-testid="document-card"]').count(), 0, 'no link to the document');
    assert.deepEqual(await locked.getByTestId('link-preview').allInnerTexts(), ['An outside post'], 'the locked card, and no "Deft" preview');
    assert.ok(hidden.asked.includes('doc-9'));
    // Only the viewer-scoped cards endpoint was asked: nothing read the document itself.
    assert.deepEqual(hidden.paths.filter((entry) => entry.includes('/api/') && entry !== 'POST /api/documents/cards'), []);
  } finally {
    await browser.close();
  }
});

const HOUR = 60 * 60 * 1000;

/** The drives GET /api/drives lists for the Docs tab: the Workspace drive (edit), a shared drive and a private one (full), a frozen one. */
const DOCS_DRIVES = [
  { id: 'drive-ws', name: 'Workspace', kind: 'open', system_key: 'workspace', role: 'edit', default_role: 'edit', frozen: false, is_member: false, is_mine: false, owner_name: null },
  { id: 'drive-1', name: 'Engineering', kind: 'open', system_key: null, role: 'full', default_role: 'view', frozen: false, is_member: true, is_mine: false, owner_name: null },
  { id: 'drive-2', name: 'Leadership', kind: 'private', system_key: null, role: 'full', default_role: null, frozen: false, is_member: true, is_mine: false, owner_name: null },
  { id: 'drive-3', name: 'Old team', kind: 'private', system_key: null, role: 'full', default_role: null, frozen: true, is_member: true, is_mine: false, owner_name: null },
];
/** The chat's folder as GET /api/spaces/:id/documents gives it once "Create folder and link" has run. */
const LINKED_FOLDER = { link_id: 'link-g', id: 'folder-g', name: 'general', drive_id: 'drive-ws', drive_name: 'Workspace', role: 'edit', can_unlink: true, can_create: true };
/** The viewer's own drive, as POST /api/drives/mine makes it. */
const MY_DRIVE = { id: 'drive-mine', name: 'Ana', kind: 'personal', system_key: null, role: 'full', default_role: null, frozen: false, is_member: true, is_mine: true, owner_name: 'Ana' };

/**
 * Mounts the Docs tab; `/api/members` answers `members`. Resolves `membersRead` once the members list was served.
 * `entry` picks the harness (docsTabDefty adds an AuthContext with Defty's id); `editor` is doc-1's last editor.
 * With `linked`, the chat has a linked drive (Design, one document in its tree) and nothing more to link. With
 * `empty`, nothing is shared into the chat. With `folder`, the chat starts with its folder; otherwise a POST to
 * /api/spaces/space-1/folder-link links it. `chat` names the chat; `width` and `theme` override the viewport and page.
 * Every POST and DELETE is kept in `writes`. `state` changes the answers while the test runs.
 */
/** Answers a Docs-tab test may change after mounting (mountDocsTab). */
type DocsTabState = {
  /** GET /api/spaces/space-1/documents answers this refusal. */
  documentsStatus?: number;
  /** How many times the documents were read. */
  documentReads?: number;
  /** GET …/folder-link/tree answers this refusal. */
  treeStatus?: number;
  /** The next tree reads answer these, in order (0: the folder), before `treeStatus` applies. */
  treeSequence?: number[];
  /** The tree's `folder`, when set: the folder as the server sees it now (the tab may still name an older one). */
  treeFolder?: Record<string, unknown>;
  /** DELETE …/folder-link answers 404; with `goneOnUnlink`, the folder is gone too (someone else unlinked it). */
  unlinkStatus?: 404; goneOnUnlink?: boolean;
  /** POST …/folder-link waits for this. */
  holdLink?: Promise<void>;
  /** POST /api/drives/mine waits for this, then answers `mineStatus` when it is set (a failure). */
  holdMine?: Promise<void>; mineStatus?: number;
  /** The next read of the documents finds this link instead (someone replaced the chat's folder). */
  swapFolder?: typeof LINKED_FOLDER;
};

async function mountDocsTab(
  browser: any, members: Array<{ id: string; name: string }>,
  options: {
    touch?: boolean; entry?: 'docsTab' | 'docsTabDefty'; editor?: string; linked?: boolean; empty?: boolean; folder?: boolean;
    chat?: { spaceName: string; isDm: boolean; isPublic?: boolean }; width?: number; theme?: 'light' | 'dark';
    /** Read by the routes on every request, so a test may change them after mounting. */
    state?: DocsTabState;
  } = {},
) {
  const width = options.width ?? (options.touch ? 390 : 1280);
  const context = await browser.newContext({ reducedMotion: 'reduce',
    viewport: { width, height: options.touch ? 844 : 800 },
    ...(options.touch ? { hasTouch: true, isMobile: true } : {}),
  });
  const tab = await context.newPage();
  tab.setDefaultTimeout(6000);
  let served: () => void = () => {};
  const membersRead = new Promise<void>((resolve) => { served = resolve; });
  const editedAt = new Date(Date.now() - 2 * HOUR - 5 * 60 * 1000).toISOString();
  const writes: Array<{ method: string; path: string; body: unknown }> = [];
  let folder = options.folder ? LINKED_FOLDER : null;
  const state: DocsTabState = options.state ?? {};
  const drives: any[] = [...DOCS_DRIVES];
  const page = options.theme === 'light' ? PAGE.replace('<html class="dark">', '<html class="light">') : PAGE;
  await tab.route('**/*', (route: any) => {
    const request = route.request();
    const url = new URL(request.url());
    const json = (body: unknown, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
    if (url.origin !== 'http://127.0.0.1') return route.abort();
    if (url.pathname === '/chat') return route.fulfill({ contentType: 'text/html', body: page });
    const method = request.method();
    if (method === 'POST' || method === 'DELETE') writes.push({ method, path: url.pathname, body: request.postDataJSON?.() ?? null });
    if (url.pathname === '/api/spaces/space-1/documents') {
      state.documentReads = (state.documentReads ?? 0) + 1;
      if (state.swapFolder) { folder = state.swapFolder; state.swapFolder = undefined; }
      if (state.documentsStatus) return json({ error: 'Not a member of this space', code: 'FORBIDDEN' }, state.documentsStatus);
      return json({
        linked_drive: options.linked ? { id: 'drive-9', name: 'Design', role: 'edit' } : null,
        linked_folder: folder,
        can_link: !options.linked && !folder,
        shared: options.empty ? [] : [
          { id: 'doc-1', title: 'Checkout spec', home: { drive_name: 'Engineering', folder_name: null }, role: 'edit',
            last_edited_at: editedAt, last_edited_by: options.editor ?? 'user-ana' },
          { id: 'doc-2', title: LONG_TITLE, home: { drive_name: null, folder_name: null }, role: 'view',
            last_edited_at: null, last_edited_by: null },
        ],
        next_cursor: null,
      });
    }
    if (url.pathname === '/api/spaces/space-1/folder-link' && method === 'POST') {
      return (state.holdLink ?? Promise.resolve()).then(() => {
        folder = LINKED_FOLDER;
        return json({ linked_folder: folder }, 201);
      });
    }
    if (url.pathname === '/api/spaces/space-1/folder-link' && method === 'DELETE') {
      if (state.unlinkStatus === 404) {
        if (state.goneOnUnlink) folder = null;
        return json({ error: 'This chat has no linked folder', code: 'NOT_FOUND' }, 404);
      }
      folder = null;
      return json({ success: true });
    }
    if (url.pathname === '/api/drives/mine' && method === 'POST') {
      return (state.holdMine ?? Promise.resolve()).then(() => {
        if (state.mineStatus) return json({ error: 'Could not make your drive', code: 'INTERNAL' }, state.mineStatus);
        if (!drives.some((drive) => drive.id === MY_DRIVE.id)) drives.push(MY_DRIVE);
        return json({ drive: MY_DRIVE });
      });
    }
    if (url.pathname === '/api/spaces/space-1/folder-link/tree') {
      const next = state.treeSequence?.length ? state.treeSequence.shift()! : state.treeStatus;
      if (next) return json({ error: next === 500 ? 'Internal error' : 'This chat has no linked folder', code: next === 500 ? 'INTERNAL' : 'NOT_FOUND' }, next);
      return json({
        folder: state.treeFolder ?? folder ?? LINKED_FOLDER,
        folders: [{ id: 'folder-sub', name: 'Specs', parent_folder_id: null, position: 0 }],
        documents: [
          { id: 'doc-f1', title: 'Kickoff notes', icon: null, folder_id: null, parent_document_id: null, position: 0, updated_at: editedAt },
          { id: 'doc-f2', title: 'API spec', icon: null, folder_id: 'folder-sub', parent_document_id: null, position: 0, updated_at: editedAt },
        ],
        files: [{ id: 'file-1', drive_id: 'drive-ws', folder_id: 'folder-sub', name: 'diagram.png', size_bytes: 2048, mime_type: 'image/png',
          kind: 'image', version_count: 1, preview: 'image', download_only: false }],
      });
    }
    if (url.pathname === '/api/members') { served(); return json(members); }
    if (url.pathname === '/api/drives') return json({ drives });
    if (url.pathname === '/api/drives/drive-9/tree') {
      return json({ folders: [], documents: [{ id: 'doc-t', title: 'Tree doc', icon: null, folder_id: null, parent_document_id: null,
        position: 0, updated_at: editedAt }] });
    }
    return route.abort();
  });
  await mount(tab, options.entry ?? 'docsTab', null, options.chat ? `window.__docsTab = ${JSON.stringify(options.chat)};` : undefined);
  if (options.empty) await tab.getByTestId(options.folder || options.linked ? 'space-docs-empty-line' : 'space-docs-empty').waitFor();
  else await tab.getByText('Checkout spec').waitFor();
  return { context, tab, membersRead, writes };
}

test('U14 (d): Docs tab rows read "Edited {relative} by {name}" with the name from /api/members, and drop "by" when it doesn’t name them', async () => {
  const browser = await launch();
  try {
    const named = await mountDocsTab(browser, [{ id: 'user-ana', name: 'Ana Ruiz' }]);
    await named.tab.getByText('Engineering · Edited 2h ago by Ana Ruiz').waitFor();
    const rows = named.tab.getByTestId('space-docs-row');
    assert.equal(await rows.count(), 2);
    assert.match(await rows.nth(0).innerText(), /Can edit/, 'the role pill');
    const second = await rows.nth(1).innerText();
    assert.match(second, /Shared with you/);
    assert.doesNotMatch(second, /Edited/, 'no "Edited" before the first edit');
    assert.match(second, /Can view/);
    await named.context.close();

    const absent = await mountDocsTab(browser, [{ id: 'user-sam', name: 'Sam Lee' }]);
    await absent.membersRead;
    await absent.tab.getByText('Engineering · Edited 2h ago').waitFor();
    await absent.tab.waitForTimeout(250);
    const first = await absent.tab.getByTestId('space-docs-row').nth(0).innerText();
    assert.match(first, /Edited 2h ago/);
    assert.doesNotMatch(first, / by /, 'no "by" for someone the members list doesn’t name');
    assert.doesNotMatch(first, /user-ana/, 'never the id');
  } finally {
    await browser.close();
  }
});

test('U14 (e): the Docs tab at 390×844 with touch: rows at least 52 px, the link-drive pickers and buttons at least 44×44, no sideways scroll', async () => {
  const browser = await launch();
  try {
    const { tab } = await mountDocsTab(browser, [{ id: 'user-ana', name: 'Ana Ruiz' }], { touch: true });
    const rows = tab.getByTestId('space-docs-row');
    for (let i = 0; i < await rows.count(); i += 1) {
      const box = await rows.nth(i).boundingBox();
      assert.ok(box && box.height >= 52, `row ${i} is at least 52 px tall: ${JSON.stringify(box)}`);
      assert.ok(box.x >= 0 && box.x + box.width <= 390, `row ${i} stays on screen`);
    }
    // The "Link a folder or drive" trigger meets the 44 px floor too (final review I5).
    const trigger = tab.getByRole('button', { name: 'Link a folder or drive' });
    const triggerBox = await trigger.boundingBox();
    assert.ok(triggerBox && triggerBox.height >= 44, `the trigger is at least 44 px tall: ${JSON.stringify(triggerBox)}`);
    await trigger.click();
    const form = tab.getByTestId('link-drive-form');
    await form.waitFor();
    assert.equal(await form.locator('select').count(), 0, 'no native select');
    const targets = {
      linkTo: form.getByRole('button', { name: 'Link to' }),
      folderGoesIn: form.getByRole('button', { name: 'Folder goes in' }),
      folderName: form.getByRole('textbox', { name: 'Folder name' }),
      role: form.getByRole('button', { name: 'Chat members can' }),
      create: form.getByRole('button', { name: 'Create folder and link' }),
      cancel: form.getByRole('button', { name: 'Cancel' }),
    };
    for (const [name, target] of Object.entries(targets)) {
      const box = await target.boundingBox();
      const size = await tapSize(target);
      assert.ok(box && size.width >= 44 && size.height >= 44, `${name} takes at least 44×44: ${JSON.stringify(box)}`);
      assert.ok(box.x >= 0 && box.x + box.width <= 390, `${name} stays on screen`);
    }
    const width = await tab.evaluate('document.documentElement.scrollWidth') as number;
    assert.ok(width <= 390, `no sideways scroll: ${width}`);
  } finally {
    await browser.close();
  }
});

test('Final review I5: the linked drive\'s toggle and tree rows are 44 px on touch and 32 px on desktop', async () => {
  const browser = await launch();
  try {
    for (const touch of [true, false]) {
      const { context, tab } = await mountDocsTab(browser, [{ id: 'user-ana', name: 'Ana Ruiz' }], { touch, linked: true });
      const toggle = tab.getByRole('button', { name: 'Collapse Design' });
      const row = tab.getByRole('link', { name: 'Tree doc' });
      await row.waitFor();
      const toggleBox = (await toggle.boundingBox())!;
      const rowBox = (await row.boundingBox())!;
      if (touch) {
        assert.ok(toggleBox.width >= 44 && toggleBox.height >= 44, `the toggle is at least 44×44: ${JSON.stringify(toggleBox)}`);
        assert.ok(rowBox.height >= 44, `a tree row is at least 44 px tall: ${JSON.stringify(rowBox)}`);
      } else {
        assert.equal(Math.round(toggleBox.width), 32, `the toggle is 32 px on desktop: ${JSON.stringify(toggleBox)}`);
        assert.equal(Math.round(toggleBox.height), 32);
        assert.equal(Math.round(rowBox.height), 32, `a tree row is 32 px on desktop: ${JSON.stringify(rowBox)}`);
      }
      await context.close();
    }
  } finally {
    await browser.close();
  }
});

// ── Release 170, piece 20: the compact link card and a folder for the chat ──

/** Measures the link card and the Docs tab around it: boxes, the empty message's centre, and sideways scroll. */
const CARD_MEASURE = `(() => {
  const box = (el) => { const r = el.getBoundingClientRect(); return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height }; };
  const card = document.querySelector('[data-testid="link-drive-form"]');
  const empty = document.querySelector('[data-testid="space-docs-empty"]');
  const label = (text) => Array.from(card.querySelectorAll('span,label')).find((el) => (el.textContent || '').trim() === text);
  const control = (name) => card.querySelector('[aria-label^="' + name + ':"]');
  const buttons = Array.from(card.querySelectorAll('button')).filter((b) => ['Cancel', 'Create folder and link', 'Link drive'].includes((b.textContent || '').trim()));
  return {
    viewport: window.innerWidth, overflow: document.documentElement.scrollWidth,
    card: box(card), empty: empty ? box(empty) : null,
    linkToLabel: box(label('Link to')), linkTo: box(control('Link to')),
    roleLabel: box(label('Chat members can')), role: box(control('Chat members can')),
    buttons: buttons.map(box),
    background: getComputedStyle(card).backgroundColor,
  };
})()`;

test('170 piece 20: the empty Docs tab opens a compact card centred under its message, labels above controls, buttons on their own row (1280, 768, 390; light and dark)', async () => {
  const browser = await launch();
  try {
    for (const theme of ['dark', 'light'] as const) {
      for (const width of [1280, 768, 390]) {
        const touch = width === 390;
        const { context, tab } = await mountDocsTab(browser, [{ id: 'user-ana', name: 'Ana Ruiz' }], { empty: true, width, theme, touch });
        await tab.getByRole('button', { name: 'Link a folder or drive' }).click();
        await tab.getByTestId('link-drive-form').waitFor();
        const m = await tab.evaluate(CARD_MEASURE) as any;
        const at = `${theme} ${width}`;
        assert.ok(m.card.width <= 400 && m.card.width >= Math.min(320, width - 64), `${at}: the card is compact: ${m.card.width}`);
        const centre = (m.card.left + m.card.right) / 2;
        const emptyCentre = (m.empty.left + m.empty.right) / 2;
        assert.ok(Math.abs(centre - emptyCentre) <= 2, `${at}: the card is centred under the message: ${centre} vs ${emptyCentre}`);
        assert.ok(m.card.top >= m.empty.top, `${at}: the card is inside the empty message`);
        assert.ok(m.linkToLabel.bottom <= m.linkTo.top + 1, `${at}: "Link to" sits above its control`);
        assert.ok(m.roleLabel.bottom <= m.role.top + 1, `${at}: "Chat members can" sits above its control`);
        assert.ok(Math.round(m.linkTo.width) === Math.round(m.role.width), `${at}: the controls fill the card`);
        assert.equal(m.buttons.length, 2, `${at}: two buttons`);
        const lowest = Math.max(m.role.bottom, m.linkTo.bottom);
        for (const button of m.buttons) assert.ok(button.top >= lowest, `${at}: the buttons are on their own row under the controls`);
        if (touch) {
          for (const button of m.buttons) {
            // Slim under a finger (170): 32 px to the eye; the taps over 44 are checked below.
            assert.ok(Math.abs(button.width - m.role.width) < 1 && Math.round(button.height) === 32, `${at}: full-width slim buttons: ${JSON.stringify(button)}`);
          }
          for (const name of ['Cancel', /^(Create folder and link|Link drive)$/]) {
            assert.ok(await takes44(tab.getByTestId('link-drive-form').getByRole('button', { name, exact: true })), `${at}: ${name} takes a tap over 44 by 44`);
          }
        } else {
          const right = Math.max(...m.buttons.map((b: any) => b.right));
          assert.ok(Math.abs(right - (m.card.right - 16)) <= 2, `${at}: the buttons end at the card's right: ${right} vs ${m.card.right}`);
          assert.ok(Math.abs(m.buttons[0].top - m.buttons[1].top) < 1, `${at}: the buttons share a row`);
        }
        assert.ok(m.overflow <= width, `${at}: no sideways scroll: ${m.overflow}`);
        assert.notEqual(m.background, 'rgba(0, 0, 0, 0)', `${at}: the card has its own surface`);
        await context.close();
      }
    }
  } finally {
    await browser.close();
  }
});

test('170 piece 20: with documents, the card opens left-aligned in the column at the same compact width', async () => {
  const browser = await launch();
  try {
    const { tab } = await mountDocsTab(browser, [{ id: 'user-ana', name: 'Ana Ruiz' }]);
    await tab.getByRole('button', { name: 'Link a folder or drive' }).click();
    const form = tab.getByTestId('link-drive-form');
    await form.waitFor();
    const card = (await form.boundingBox())!;
    const row = (await tab.getByTestId('space-docs-row').nth(0).boundingBox())!;
    assert.ok(card.width <= 400, `compact: ${card.width}`);
    assert.ok(Math.abs(card.x - row.x) <= 2, `left-aligned with the rows: ${card.x} vs ${row.x}`);
  } finally {
    await browser.close();
  }
});

test('170 piece 20: "New folder for #general" comes first and is chosen, in the Workspace drive, named after the chat; drive options say their kind', async () => {
  const browser = await launch();
  try {
    const { tab, writes } = await mountDocsTab(browser, [{ id: 'user-ana', name: 'Ana Ruiz' }], { empty: true, chat: { spaceName: 'general', isDm: false } });
    await tab.getByRole('button', { name: 'Link a folder or drive' }).click();
    const form = tab.getByTestId('link-drive-form');
    await form.waitFor();
    assert.match(await form.getByRole('button', { name: 'Link to' }).innerText(), /New folder for #general/);
    assert.match(await form.getByRole('button', { name: 'Folder goes in' }).innerText(), /Workspace/);
    assert.equal(await form.getByRole('textbox', { name: 'Folder name' }).inputValue(), 'general');
    assert.match(await form.getByRole('button', { name: 'Chat members can' }).innerText(), /Can edit/);
    // Who can already open the drive, said plainly; a public channel in an open drive needs no warning.
    assert.equal(await form.getByTestId('link-drive-audience').innerText(), 'Everyone in the workspace can already open this drive and can edit, whatever this chat gets.');
    assert.equal(await form.getByTestId('link-drive-warning').count(), 0);
    assert.match(await form.innerText(), /Give this chat a folder or drive/);
    assert.doesNotMatch(await form.innerText(), /only its members/i, 'no promise of more privacy than the drive gives');

    // The options: grouped, the new folder first, each drive with its kind on a second line; no frozen drive,
    // no drive the viewer can't link whole (the Workspace drive is edit only, so it is only where a folder goes).
    await form.getByRole('button', { name: 'Link to' }).click();
    const menu = tab.getByRole('menu', { name: 'Link to' });
    await menu.waitFor();
    const items = menu.getByRole('menuitemradio');
    const texts = await items.allInnerTexts();
    // The second line is drawn from data-description (overlay-primitives), so it is read from there.
    const lines = await menu.locator('[data-description]').evaluateAll((els: Element[]) => els.map((el) => el.getAttribute('data-description')));
    assert.equal(texts.length, 3, `three options: ${JSON.stringify(texts)}`);
    assert.match(texts[0]!, /New folder for #general/);
    assert.match(texts[1]!, /Engineering/);
    assert.match(texts[2]!, /Leadership/);
    assert.deepEqual(lines, ['Its members get this folder, nothing else of its drive', 'Shared drive · all members can view', 'Private drive · members only']);
    const second = (await items.nth(1).boundingBox())!;
    assert.ok(second.height >= 44, `an option with a second line is two lines tall: ${second.height}`);
    const menuText = await menu.innerText();
    assert.match(menuText, /This chat/i);
    assert.match(menuText, /Other drives/i);
    assert.ok(menuText.search(/This chat/i) < menuText.search(/Other drives/i), 'this chat first');
    assert.doesNotMatch(menuText, /Old team/, 'no frozen drive');
    await tab.keyboard.press('Escape');

    await form.getByRole('button', { name: 'Folder goes in' }).click();
    const where = tab.getByRole('menu', { name: 'Folder goes in' });
    await where.waitFor();
    const whereText = await where.innerText();
    const whereLines = await where.locator('[data-description]').evaluateAll((els: Element[]) => els.map((el) => el.getAttribute('data-description')));
    assert.deepEqual(whereLines, ['Workspace drive · everyone in the workspace can edit', 'Shared drive · all members can view', 'Private drive · members only']);
    assert.match(whereText, /Workspace drive/i);
    assert.match(whereText, /Other drives/i);
    assert.ok(whereText.search(/Workspace drive/i) < whereText.search(/Other drives/i), 'the Workspace drive group first');
    await tab.keyboard.press('Escape');

    // One click makes the folder and links it; the tab then shows it as the chat's home.
    await form.getByRole('button', { name: 'Create folder and link' }).click();
    await tab.getByTestId('space-docs-folder').waitFor();
    const post = writes.find((write) => write.path === '/api/spaces/space-1/folder-link');
    assert.deepEqual(post?.body, { drive_id: 'drive-ws', name: 'general', role: 'edit' });
    await tab.getByText('Folder linked to #general').waitFor();
    assert.equal(await tab.getByTestId('link-drive-form').count(), 0, 'the card closed');
  } finally {
    await browser.close();
  }
});

test('170 piece 20: in a DM the option reads "New folder for this conversation" and the name comes from the other people', async () => {
  const browser = await launch();
  try {
    const { tab } = await mountDocsTab(browser, [{ id: 'user-ana', name: 'Ana Ruiz' }], { empty: true, chat: { spaceName: 'Ana, Sam Lee', isDm: true } });
    await tab.getByRole('button', { name: 'Link a folder or drive' }).click();
    const form = tab.getByTestId('link-drive-form');
    await form.waitFor();
    assert.match(await form.getByRole('button', { name: 'Link to' }).innerText(), /New folder for this conversation/);
    assert.equal(await form.getByRole('textbox', { name: 'Folder name' }).inputValue(), 'Documents with Sam Lee');
    // A conversation's folder goes in the viewer's own drive, made for them when they had none.
    await form.getByRole('button', { name: 'Folder goes in' }).filter({ hasText: 'My drive' }).waitFor();
    assert.equal(await form.getByTestId('link-drive-audience').innerText(), 'Only you and the people you share your drive with, plus the chat’s members through this folder.');
    assert.equal(await form.getByTestId('link-drive-warning').count(), 0);
  } finally {
    await browser.close();
  }
});

test('170 piece 20: a chat with a folder shows it as home: "Folder", its name, its drive, the role, its documents and subfolders; New document and Unlink', async () => {
  const browser = await launch();
  try {
    const { tab, writes } = await mountDocsTab(browser, [{ id: 'user-ana', name: 'Ana Ruiz' }], { folder: true, chat: { spaceName: 'general', isDm: false } });
    const home = tab.getByTestId('space-docs-folder');
    await home.waitFor();
    assert.equal(await tab.getByText('Linked drive', { exact: true }).count(), 0, 'no "Linked drive" heading');
    await tab.getByText('Folder', { exact: true }).waitFor();
    const text = await home.innerText();
    assert.match(text, /general/);
    assert.match(text, /in Workspace/);
    assert.match(text, /Chat members can edit/);
    await home.getByRole('link', { name: 'Kickoff notes' }).waitFor();
    await home.getByText('Specs').waitFor();
    // A drive file under the folder is listed and opens its page.
    assert.equal(await home.getByRole('link', { name: 'diagram.png' }).getAttribute('href'), '/f/file-1');
    assert.equal(await tab.getByRole('button', { name: 'Link a folder or drive' }).count(), 0, 'nothing more to link');

    await home.getByRole('button', { name: 'New document' }).click();
    await tab.waitForTimeout(300);
    const created = writes.find((write) => write.path === '/api/documents');
    assert.deepEqual(created?.body, { drive_id: 'drive-ws', folder_id: 'folder-g' }, 'a new document lands in the chat\'s folder');

    // Unlink asks first, and names the link it saw.
    await home.getByRole('button', { name: 'Unlink general' }).click();
    const confirm = tab.getByRole('dialog', { name: 'Unlink general?' });
    await confirm.waitFor();
    assert.ok(!writes.some((write) => write.method === 'DELETE'), 'nothing is removed before the confirmation');
    await confirm.getByRole('button', { name: 'Unlink', exact: true }).click();
    await tab.getByText('Folder unlinked from #general').waitFor();
    const unlink = writes.find((write) => write.method === 'DELETE' && write.path === '/api/spaces/space-1/folder-link');
    assert.deepEqual(unlink?.body, { link_id: 'link-g' });
    await tab.getByTestId('space-docs-folder').waitFor({ state: 'detached' });
  } finally {
    await browser.close();
  }
});

test('170 piece 20 r2: a private channel’s folder defaults to the viewer’s own drive; put in an open drive, the card warns in one line', async () => {
  const browser = await launch();
  try {
    let release: () => void = () => {};
    const state: DocsTabState = { holdMine: new Promise<void>((resolve) => { release = resolve; }) };
    const { tab, writes } = await mountDocsTab(browser, [{ id: 'user-ana', name: 'Ana Ruiz' }],
      { empty: true, state, chat: { spaceName: 'secret-plans', isDm: false, isPublic: false } });
    await tab.getByRole('button', { name: 'Link a folder or drive' }).click();
    const form = tab.getByTestId('link-drive-form');
    await form.waitFor();
    const goesIn = form.getByRole('button', { name: 'Folder goes in' });
    // While the viewer's own drive is being made, nothing else stands in for it and nothing can be submitted.
    await form.getByTestId('link-drive-preparing').waitFor({ state: 'attached' });
    assert.match(await goesIn.innerText(), /Preparing your drive…/);
    const widths = await form.getByText('Preparing your drive…', { exact: true }).evaluateAll((els: Element[]) => els.map((el) => el.getBoundingClientRect().width));
    assert.equal(widths.filter((width: number) => width > 1).length, 1, 'said once on screen, by the picker; the live status is screen-reader only');
    assert.equal(await form.getByTestId('link-drive-preparing').evaluate((el: Element) => el.getBoundingClientRect().width <= 1), true);
    assert.equal(await goesIn.isDisabled(), true);
    assert.equal(await form.getByRole('button', { name: 'Create folder and link' }).isDisabled(), true);
    assert.equal(await form.getByTestId('link-drive-warning').count(), 0);
    await form.getByRole('textbox', { name: 'Folder name' }).press('Enter');
    assert.ok(!writes.some((write) => write.path === '/api/spaces/space-1/folder-link'), 'Enter submits nothing either');
    release();
    await goesIn.filter({ hasText: 'My drive' }).waitFor();
    assert.equal(await form.getByRole('button', { name: 'Create folder and link' }).isDisabled(), false);
    assert.ok(writes.some((write) => write.method === 'POST' && write.path === '/api/drives/mine'), 'the viewer’s own drive is made first');
    assert.equal(await form.getByTestId('link-drive-audience').innerText(), 'Only you and the people you share your drive with, plus the chat’s members through this folder.');
    assert.equal(await form.getByTestId('link-drive-warning').count(), 0);
    // The viewer's own drive leads the list for a private chat.
    await goesIn.click();
    const menu = tab.getByRole('menu', { name: 'Folder goes in' });
    await menu.waitFor();
    const groups = await menu.getByRole('group').evaluateAll((els: Element[]) => els.map((el) => el.getAttribute('aria-labelledby') && document.getElementById(el.getAttribute('aria-labelledby')!)?.textContent));
    assert.deepEqual(groups, ['Your drive', 'Workspace drive', 'Other drives']);
    await menu.getByRole('menuitemradio', { name: 'Workspace' }).click();
    assert.equal(await form.getByTestId('link-drive-audience').innerText(), 'Everyone in the workspace can already open this drive and can edit, whatever this chat gets.');
    const warning = form.getByTestId('link-drive-warning');
    assert.equal(await warning.innerText(), 'This chat is private, but everyone who can open this drive will see the folder’s name and documents.');
    const box = (await warning.boundingBox())!;
    assert.ok(box.height <= 40, `the warning is short: ${box.height}`);
  } finally {
    await browser.close();
  }
});

test('170 piece 20 r2: Cancel is off while a link is on its way; Cancel returns the focus to the trigger, a link moves it to the new home', async () => {
  const browser = await launch();
  try {
    let release: () => void = () => {};
    const state: DocsTabState = { holdLink: new Promise<void>((resolve) => { release = resolve; }) };
    const { tab } = await mountDocsTab(browser, [{ id: 'user-ana', name: 'Ana Ruiz' }], { empty: true, state, chat: { spaceName: 'general', isDm: false } });
    const trigger = tab.getByRole('button', { name: 'Link a folder or drive' });
    await trigger.click();
    const form = tab.getByTestId('link-drive-form');
    await form.getByRole('button', { name: 'Cancel' }).click();
    await form.waitFor({ state: 'detached' });
    await tab.waitForFunction('document.activeElement && document.activeElement.textContent === "Link a folder or drive"');

    await tab.getByRole('button', { name: 'Link a folder or drive' }).click();
    await form.getByRole('button', { name: 'Create folder and link' }).click();
    await form.getByRole('button', { name: 'Creating…' }).waitFor();
    assert.equal(await form.getByRole('button', { name: 'Cancel' }).isDisabled(), true, 'no Cancel while the link is on its way');
    release();
    await tab.getByTestId('space-docs-folder').waitFor();
    await tab.waitForFunction('document.activeElement && document.activeElement.textContent === "Folder"');
  } finally {
    await browser.close();
  }
});

/** Reads the tree again: collapse and open the folder, past SWR's 2 s window that would reuse the last read. */
async function rereadFolderTree(tab: any, name: string) {
  await tab.waitForTimeout(2100);
  const home = tab.getByTestId('space-docs-folder');
  await home.getByRole('button', { name: `Collapse ${name}` }).click();
  await home.getByRole('button', { name: `Expand ${name}` }).click();
}

test('170 piece 20 r3: a folder tree the server refuses hides the whole home (names, role, Unlink, New document, an open dialog) and reads the tab again', async () => {
  const browser = await launch();
  try {
    const state: DocsTabState = {};
    const { tab, writes } = await mountDocsTab(browser, [{ id: 'user-ana', name: 'Ana Ruiz' }], { folder: true, state, chat: { spaceName: 'general', isDm: false } });
    const home = tab.getByTestId('space-docs-folder');
    await home.getByRole('link', { name: 'Kickoff notes' }).waitFor();
    state.treeStatus = 404;
    const reads = state.documentReads ?? 0;
    await rereadFolderTree(tab, 'general');
    await home.getByTestId('space-docs-folder-gone').waitFor();
    assert.equal(await home.innerText(), 'This folder is no longer available.', 'nothing of the cached home');
    for (const name of ['Unlink general', 'New document', 'Collapse general', 'Expand general']) {
      assert.equal(await tab.getByRole('button', { name }).count(), 0, `no ${name}`);
    }
    assert.equal(await tab.getByTestId('space-docs-folder-name').count(), 0, 'no folder name');
    assert.equal(await tab.getByTestId('space-docs-folder-meta').count(), 0, 'no drive or role');
    await tab.waitForTimeout(300);
    assert.ok((state.documentReads ?? 0) > reads, 'the tab is read again');
    assert.ok(!writes.some((write) => write.method === 'DELETE'), 'nothing was unlinked');
  } finally {
    await browser.close();
  }
});

/** Waits for the next tree read the server answers with `status`. */
function treeAnswer(tab: any, status: number) {
  return tab.waitForResponse((response: any) => response.url().includes('/folder-link/tree') && response.status() === status);
}

/** Waits for the next read of the tab's documents the server answers with `status`. */
function documentsAnswer(tab: any, status: number) {
  return tab.waitForResponse((response: any) => new URL(response.url()).pathname === '/api/spaces/space-1/documents' && response.status() === status);
}

/** Lets the page take in what it was sent: two frames. */
async function frames(tab: any) {
  await tab.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve(null)))));
}

/** Switches to the chat and back: the Docs tab unmounts and mounts again, in the same SWR cache. */
async function remountDocsTab(tab: any) {
  await tab.evaluate(() => { window.dispatchEvent(new Event('docs-tab-toggle')); });
  await tab.getByTestId('docs-tab-away').waitFor();
  await tab.evaluate(() => { window.dispatchEvent(new Event('docs-tab-toggle')); });
  await tab.getByTestId('space-docs-tab').waitFor();
}

/** Reads everything mounted again, now (SWR's reconnect), past its 2 s window that would reuse the last read. */
async function readAllAgain(tab: any) {
  await tab.waitForTimeout(2100);
  await tab.evaluate(() => { window.dispatchEvent(new Event('online')); });
}

test('170 piece 20 r5: a refused tree stays hidden through failed rereads and a remount of the tab, until the tree answers for this folder again', async () => {
  const browser = await launch();
  try {
    const state: DocsTabState = {};
    const { tab, writes } = await mountDocsTab(browser, [{ id: 'user-ana', name: 'Ana Ruiz' }], { folder: true, state, chat: { spaceName: 'general', isDm: false } });
    const home = tab.getByTestId('space-docs-folder');
    await home.getByRole('link', { name: 'Kickoff notes' }).waitFor();
    await home.getByRole('button', { name: 'Unlink general' }).click();
    const dialog = tab.getByRole('dialog', { name: 'Unlink general?' });
    await dialog.waitFor();
    const hidden = async (when: string) => {
      assert.equal(await tab.getByTestId('space-docs-folder').innerText(), 'This folder is no longer available.', `${when}: nothing of the cached home`);
      for (const name of ['Unlink general', 'New document']) assert.equal(await tab.getByRole('button', { name }).count(), 0, `${when}: no ${name}`);
      assert.equal(await tab.getByRole('link', { name: 'Kickoff notes' }).count(), 0, `${when}: no cached rows`);
      assert.ok(!writes.some((write) => write.method === 'DELETE'), `${when}: nothing was unlinked`);
    };

    // The tree is refused; the tab's reread fails (so the tab keeps the old link) and the tree's reread answers 500.
    state.documentsStatus = 500;
    state.treeSequence = [404, 500];
    state.treeStatus = 500;
    await tab.waitForTimeout(5200); // SWR answers a focus only 5 s after mounting
    const refusedRead = treeAnswer(tab, 404);
    const failedRead = treeAnswer(tab, 500);
    await tab.evaluate(() => { window.dispatchEvent(new Event('focus')); });
    await refusedRead;
    await home.getByTestId('space-docs-folder-gone').waitFor();
    await dialog.waitFor({ state: 'detached' });
    await failedRead;
    await frames(tab);
    assert.equal(state.treeSequence.length, 0, 'the 404 and then the 500 were both served');
    await hidden('after the 500');

    // To the chat and back while every read still fails: the new tab starts from the cache, and the refusal is in it.
    const remountRead = treeAnswer(tab, 500);
    await remountDocsTab(tab);
    await tab.getByTestId('space-docs-folder-gone').waitFor();
    await remountRead;
    await frames(tab);
    await hidden('after the remount');

    // The tree answers for this folder again: the home is back.
    state.treeStatus = undefined;
    state.documentsStatus = undefined;
    const recovered = treeAnswer(tab, 200);
    await readAllAgain(tab);
    await recovered;
    await tab.getByTestId('space-docs-folder').getByRole('link', { name: 'Kickoff notes' }).waitFor();
    await tab.getByRole('button', { name: 'Unlink general' }).waitFor();
    assert.equal(await tab.getByTestId('space-docs-folder-gone').count(), 0);
  } finally {
    await browser.close();
  }
});

test('170 piece 20 r5: on recovery the home shows what the tree says now: with the tab still failing, a withheld drive name and actions stay withheld, collapsed or expanded', async () => {
  const browser = await launch();
  try {
    const state: DocsTabState = {};
    const { tab } = await mountDocsTab(browser, [{ id: 'user-ana', name: 'Ana Ruiz' }], { folder: true, state, chat: { spaceName: 'general', isDm: false } });
    const home = tab.getByTestId('space-docs-folder');
    await home.getByRole('link', { name: 'Kickoff notes' }).waitFor();
    assert.equal(await home.getByTestId('space-docs-folder-meta').innerText(), 'in Workspace · Chat members can edit');
    assert.equal(await home.getByRole('button', { name: 'Unlink general' }).count(), 1);
    assert.equal(await home.getByRole('button', { name: 'New document' }).count(), 1);

    // Refused, then the tab keeps failing (it still names the drive and offers both actions), and the tree,
    // for the same folder and link, now withholds the drive's name and both actions.
    state.documentsStatus = 500;
    state.treeSequence = [404];
    state.treeStatus = 500;
    state.treeFolder = { ...LINKED_FOLDER, drive_name: null, can_unlink: false, can_create: false };
    await tab.waitForTimeout(5200); // SWR answers a focus only 5 s after mounting
    const refusedRead = treeAnswer(tab, 404);
    await tab.evaluate(() => { window.dispatchEvent(new Event('focus')); });
    await refusedRead;
    await home.getByTestId('space-docs-folder-gone').waitFor();

    state.treeStatus = undefined;
    const recovered = treeAnswer(tab, 200);
    const tabFailed = documentsAnswer(tab, 500);
    await readAllAgain(tab);
    await recovered;
    await tabFailed; // the tab was read again in this round, and failed: it still names the drive and offers both actions
    await home.getByRole('link', { name: 'Kickoff notes' }).waitFor();
    await frames(tab);
    const withheld = async (when: string) => {
      assert.equal(await home.getByTestId('space-docs-folder-meta').innerText(), 'Chat members can edit', `${when}: no drive name`);
      assert.equal(await tab.getByRole('button', { name: 'Unlink general' }).count(), 0, `${when}: no Unlink`);
      assert.equal(await tab.getByRole('button', { name: 'New document' }).count(), 0, `${when}: no New document`);
    };
    await withheld('recovered');

    // Collapsed (the tab still failing), the header keeps following the tree; expanding reads the tree again.
    await home.getByRole('button', { name: 'Collapse general' }).click();
    await home.getByRole('button', { name: 'Expand general' }).waitFor();
    await frames(tab);
    assert.equal(await home.getByRole('link', { name: 'Kickoff notes' }).count(), 0, 'collapsed: no rows');
    await withheld('collapsed');
    const expandRead = treeAnswer(tab, 200);
    await home.getByRole('button', { name: 'Expand general' }).click();
    await expandRead;
    await home.getByRole('link', { name: 'Kickoff notes' }).waitFor();
    await frames(tab);
    await withheld('expanded');
  } finally {
    await browser.close();
  }
});

test('170 piece 20 r6: a refusal that lands while the folder is collapsed hides the home too', async () => {
  const browser = await launch();
  try {
    const state: DocsTabState = {};
    const { tab, writes } = await mountDocsTab(browser, [{ id: 'user-ana', name: 'Ana Ruiz' }], { folder: true, state, chat: { spaceName: 'general', isDm: false } });
    const home = tab.getByTestId('space-docs-folder');
    await home.getByRole('link', { name: 'Kickoff notes' }).waitFor();
    await home.getByRole('button', { name: 'Collapse general' }).click();
    await home.getByRole('button', { name: 'Expand general' }).waitFor();
    assert.equal(await home.getByTestId('space-docs-folder-meta').innerText(), 'in Workspace · Chat members can edit');

    // The tree is refused while collapsed (and stays refused when the tab reads it again).
    state.treeSequence = [404];
    state.treeStatus = 500;
    const refusedRead = treeAnswer(tab, 404);
    await readAllAgain(tab);
    await refusedRead;
    await home.getByTestId('space-docs-folder-gone').waitFor();
    await frames(tab);
    assert.equal(await home.innerText(), 'This folder is no longer available.', 'nothing of the cached home');
    for (const name of ['Unlink general', 'Expand general', 'Collapse general', 'New document']) {
      assert.equal(await tab.getByRole('button', { name }).count(), 0, `no ${name}`);
    }
    assert.ok(!writes.some((write) => write.method === 'DELETE'), 'nothing was unlinked');
  } finally {
    await browser.close();
  }
});

test('170 piece 20 r4: under a linked folder with nothing shared, one plain line stands for the empty card', async () => {
  const browser = await launch();
  try {
    const { tab } = await mountDocsTab(browser, [{ id: 'user-ana', name: 'Ana Ruiz' }], { folder: true, empty: true, chat: { spaceName: 'general', isDm: false } });
    await tab.getByTestId('space-docs-folder').getByRole('link', { name: 'Kickoff notes' }).waitFor();
    assert.equal(await tab.getByTestId('space-docs-empty').count(), 0, 'no empty card under the folder');
    assert.equal(await tab.getByTestId('space-docs-empty-line').innerText(), 'No documents shared into #general yet.');
  } finally {
    await browser.close();
  }
});

test('170 piece 20 r3: a tree that answers for another folder hides the home too, and its New document never targets the old one', async () => {
  const browser = await launch();
  try {
    const state: DocsTabState = {};
    const { tab, writes } = await mountDocsTab(browser, [{ id: 'user-ana', name: 'Ana Ruiz' }], { folder: true, state, chat: { spaceName: 'general', isDm: false } });
    const home = tab.getByTestId('space-docs-folder');
    await home.getByRole('link', { name: 'Kickoff notes' }).waitFor();
    // The tree's next answer is another link's folder, while the tab (cached) still names link-g.
    await tab.route('**/api/spaces/space-1/folder-link/tree*', (route: any) => route.fulfill({ status: 200, contentType: 'application/json',
      body: JSON.stringify({ folder: { ...LINKED_FOLDER, id: 'folder-x', link_id: 'link-x' }, folders: [], documents: [], files: [] }) }));
    await rereadFolderTree(tab, 'general');
    await home.getByTestId('space-docs-folder-gone').waitFor();
    assert.equal(await tab.getByRole('button', { name: 'New document' }).count(), 0);
    assert.ok(!writes.some((write) => write.path === '/api/documents'), 'no document was made');
  } finally {
    await browser.close();
  }
});

test('170 piece 20 r2: a refused tab (the viewer left the chat) shows nothing it had cached', async () => {
  const browser = await launch();
  try {
    const state: DocsTabState = {};
    const { tab } = await mountDocsTab(browser, [{ id: 'user-ana', name: 'Ana Ruiz' }], { folder: true, state, chat: { spaceName: 'general', isDm: false } });
    const home = tab.getByTestId('space-docs-folder');
    await home.getByRole('link', { name: 'Kickoff notes' }).waitFor();
    state.documentsStatus = 403;
    state.unlinkStatus = 404;
    await home.getByRole('button', { name: 'Unlink general' }).click();
    await tab.getByRole('dialog', { name: 'Unlink general?' }).getByRole('button', { name: 'Unlink', exact: true }).click();
    await tab.getByTestId('space-docs-gone').waitFor();
    assert.equal(await tab.getByText('Checkout spec').count(), 0, 'no cached shared documents');
    assert.equal(await tab.getByTestId('space-docs-folder').count(), 0, 'no cached folder');
  } finally {
    await browser.close();
  }
});

test('170 piece 20 r3: the unlink dialog belongs to the link it opened on: replaced while open, it closes and sends nothing', async () => {
  const browser = await launch();
  try {
    const state: DocsTabState = {};
    const { tab, writes } = await mountDocsTab(browser, [{ id: 'user-ana', name: 'Ana Ruiz' }], { folder: true, state, chat: { spaceName: 'general', isDm: false } });
    const home = tab.getByTestId('space-docs-folder');
    await home.getByRole('link', { name: 'Kickoff notes' }).waitFor();
    await home.getByRole('button', { name: 'Unlink general' }).click();
    const dialog = tab.getByRole('dialog', { name: 'Unlink general?' });
    await dialog.waitFor();
    // Someone links another folder meanwhile; the tab reads it when the window regains the focus (SWR answers a
    // focus only 5 s after the tab mounted: its focusThrottleInterval starts then).
    await tab.waitForTimeout(5200);
    state.swapFolder = { ...LINKED_FOLDER, link_id: 'link-h', id: 'folder-h', name: 'general-2' };
    await tab.evaluate(() => { window.dispatchEvent(new Event('focus')); });
    await tab.getByTestId('space-docs-folder-name').filter({ hasText: 'general-2' }).waitFor();
    await dialog.waitFor({ state: 'detached' });
    assert.equal(await tab.getByRole('dialog').count(), 0, 'no dialog for the new link either');
    assert.ok(!writes.some((write) => write.method === 'DELETE'), 'nothing was unlinked');
  } finally {
    await browser.close();
  }
});

test('170 piece 20 r3: a private chat whose own drive can’t be made: the card says so, offers Retry, and waits for a chosen drive', async () => {
  const browser = await launch();
  try {
    const state: DocsTabState = { mineStatus: 500 };
    const { tab, writes } = await mountDocsTab(browser, [{ id: 'user-ana', name: 'Ana Ruiz' }],
      { empty: true, state, chat: { spaceName: 'secret-plans', isDm: false, isPublic: false } });
    await tab.getByRole('button', { name: 'Link a folder or drive' }).click();
    const form = tab.getByTestId('link-drive-form');
    const failed = form.getByTestId('link-drive-mine-failed');
    await failed.waitFor();
    const goesIn = form.getByRole('button', { name: 'Folder goes in' });
    assert.match(await goesIn.innerText(), /Choose a drive/, 'no drive stands in for it');
    const submit = form.getByRole('button', { name: 'Create folder and link' });
    assert.equal(await submit.isDisabled(), true);
    assert.equal(await form.getByTestId('link-drive-warning').count(), 0);

    // An explicit choice of the open Workspace drive: allowed, with the warning, and the failure line goes.
    await goesIn.click();
    await tab.getByRole('menu', { name: 'Folder goes in' }).getByRole('menuitemradio', { name: 'Workspace' }).click();
    assert.equal(await submit.isDisabled(), false);
    await form.getByTestId('link-drive-warning').waitFor();
    await failed.waitFor({ state: 'detached' });

    // Another time, Retry asks again; once the drive is made it is the place, and the failure line goes.
    const retryState: DocsTabState = { mineStatus: 500 };
    const again = await mountDocsTab(browser, [{ id: 'user-ana', name: 'Ana Ruiz' }],
      { empty: true, state: retryState, chat: { spaceName: 'secret-plans', isDm: false, isPublic: false } });
    await again.tab.getByRole('button', { name: 'Link a folder or drive' }).click();
    const againForm = again.tab.getByTestId('link-drive-form');
    const againFailed = againForm.getByTestId('link-drive-mine-failed');
    await againFailed.waitFor();
    retryState.mineStatus = undefined;
    await againFailed.getByRole('button', { name: 'Retry' }).click();
    await againFailed.waitFor({ state: 'detached' });
    assert.equal(again.writes.filter((write) => write.path === '/api/drives/mine').length, 2);
    await againForm.getByRole('button', { name: 'Folder goes in' }).filter({ hasText: 'My drive' }).waitFor();
  } finally {
    await browser.close();
  }
});

test('170 piece 20 r2: unlinking a folder someone else already unlinked says so, after reading the tab again', async () => {
  const browser = await launch();
  try {
    const state: DocsTabState = { unlinkStatus: 404, goneOnUnlink: true };
    const { tab } = await mountDocsTab(browser, [{ id: 'user-ana', name: 'Ana Ruiz' }], { folder: true, state, chat: { spaceName: 'general', isDm: false } });
    await tab.getByTestId('space-docs-folder').getByRole('button', { name: 'Unlink general' }).click();
    await tab.getByRole('dialog', { name: 'Unlink general?' }).getByRole('button', { name: 'Unlink', exact: true }).click();
    await tab.getByText('The folder was already unlinked from #general').waitFor();
    await tab.getByTestId('space-docs-folder').waitFor({ state: 'detached' });
    assert.equal(await tab.getByText('Folder unlinked from #general').count(), 0);
  } finally {
    await browser.close();
  }
});

test('170 piece 20 r3: after a 404 on unlink, a tab that can’t be read again says the unlink failed, not that it was done', async () => {
  const browser = await launch();
  try {
    const state: DocsTabState = { unlinkStatus: 404 };
    const { tab } = await mountDocsTab(browser, [{ id: 'user-ana', name: 'Ana Ruiz' }], { folder: true, state, chat: { spaceName: 'general', isDm: false } });
    await tab.getByTestId('space-docs-folder').getByRole('button', { name: 'Unlink general' }).click();
    state.documentsStatus = 500;
    await tab.getByRole('dialog', { name: 'Unlink general?' }).getByRole('button', { name: 'Unlink', exact: true }).click();
    await tab.getByText('Could not unlink the folder').waitFor();
    assert.equal(await tab.getByText('The folder was already unlinked from #general').count(), 0);
  } finally {
    await browser.close();
  }
});

test('170 piece 20 r2: on a phone (360 and 390 px) the folder’s drive and role go on a second line and Unlink never squeezes the name', async () => {
  const browser = await launch();
  try {
    for (const width of [360, 390]) {
      const { context, tab } = await mountDocsTab(browser, [{ id: 'user-ana', name: 'Ana Ruiz' }],
        { folder: true, touch: true, width, chat: { spaceName: 'general', isDm: false } });
      const home = tab.getByTestId('space-docs-folder');
      await home.waitFor();
      const name = (await home.getByTestId('space-docs-folder-name').boundingBox())!;
      const meta = (await home.getByTestId('space-docs-folder-meta').boundingBox())!;
      const unlink = (await home.getByRole('button', { name: 'Unlink general' }).boundingBox())!;
      assert.ok(meta.y >= name.y + name.height - 1, `${width}: the drive and role sit under the name: ${JSON.stringify({ name, meta })}`);
      assert.ok(Math.abs((unlink.y + unlink.height / 2) - (name.y + name.height / 2)) <= 8, `${width}: Unlink is on the name's line`);
      assert.ok(unlink.x >= name.x + name.width, `${width}: Unlink comes after the name`);
      const press = await tapSize(home.getByRole('button', { name: 'Unlink general' }));
      assert.ok(press.width >= 44 && press.height >= 44, `${width}: Unlink takes at least 44×44: ${JSON.stringify(unlink)}`);
      assert.equal(await home.getByTestId('space-docs-folder-name').evaluate((el: HTMLElement) => el.scrollWidth > el.clientWidth), false, `${width}: the name is not cut`);
      const overflow = await tab.evaluate('document.documentElement.scrollWidth') as number;
      assert.ok(overflow <= width, `${width}: no sideways scroll: ${overflow}`);
      await context.close();
    }
    // From 640 px the line is one: the drive and role sit on the name's line.
    const { tab } = await mountDocsTab(browser, [{ id: 'user-ana', name: 'Ana Ruiz' }], { folder: true, width: 1280, chat: { spaceName: 'general', isDm: false } });
    const home = tab.getByTestId('space-docs-folder');
    const name = (await home.getByTestId('space-docs-folder-name').boundingBox())!;
    const meta = (await home.getByTestId('space-docs-folder-meta').boundingBox())!;
    assert.ok(Math.abs((meta.y + meta.height / 2) - (name.y + name.height / 2)) <= 4, 'one line on a desktop');
  } finally {
    await browser.close();
  }
});

test('170 piece 20 r2: a menu’s headings name their items (role="group"), and the keys move across groups, Escape closes and returns the focus', async () => {
  const browser = await launch();
  try {
    const { tab } = await mountDocsTab(browser, [{ id: 'user-ana', name: 'Ana Ruiz' }], { empty: true, chat: { spaceName: 'general', isDm: false } });
    await tab.getByRole('button', { name: 'Link a folder or drive' }).click();
    const form = tab.getByTestId('link-drive-form');
    const linkTo = form.getByRole('button', { name: 'Link to' });
    await linkTo.click();
    const menu = tab.getByRole('menu', { name: 'Link to' });
    await menu.waitFor();
    assert.equal(await menu.getByRole('group', { name: 'This chat' }).getByRole('menuitemradio').count(), 1);
    assert.equal(await menu.getByRole('group', { name: 'Other drives' }).getByRole('menuitemradio').count(), 2);
    // The menu moves the focus in a frame after a key (and after it opens, motion 170): wait for it to land.
    const focusOn = async (pattern: RegExp, message = `the focus is on ${pattern.source}`) => {
      await tab.waitForFunction((source: string) => new RegExp(source).test(document.activeElement?.textContent ?? ''), pattern.source, { timeout: 2000 })
        .catch(() => undefined);
      assert.match(await tab.evaluate('document.activeElement && document.activeElement.textContent') as string, pattern, message);
    };
    await focusOn(/New folder/);
    // The menu focuses its first item in a frame after it opens; let those frames pass before the first key.
    await frames(tab);
    await frames(tab);
    await tab.keyboard.press('ArrowDown');
    await focusOn(/Engineering/, 'down crosses into the next group');
    await tab.keyboard.press('End');
    await focusOn(/Leadership/);
    await tab.keyboard.press('ArrowDown');
    await focusOn(/New folder/, 'and wraps');
    await tab.keyboard.press('ArrowUp');
    await focusOn(/Leadership/);
    await tab.keyboard.press('Escape');
    await menu.waitFor({ state: 'detached' });
    // The menu gives the focus back in the frame after it closes (useReturnFocus), so wait for it rather than read at once.
    const linkToLabel = await linkTo.getAttribute('aria-label');
    await tab.waitForFunction((label: string | null) => document.activeElement?.getAttribute('aria-label') === label, linkToLabel);
    assert.equal(await tab.evaluate('document.activeElement && document.activeElement.getAttribute("aria-label")') as string | null,
      linkToLabel, 'the focus is back on "Link to"');
  } finally {
    await browser.close();
  }
});

// ── DOCS-UI polish batch ────────────────────────────────────────────────────

test('Polish (U14 a): a locked card whose author is absent from /api/members offers no "Ask … for access", only the plain line', async () => {
  const browser = await launch();
  try {
    const { tab } = await mountMessages(browser, 'card');
    const message = tab.getByTestId('message-m-absent');
    await message.getByText("You can't open this document.").waitFor();
    await message.getByText('Ask whoever posted it to share it with you.').waitFor();
    assert.deepEqual(await buttonNames(message), LOCKED_CARD_BUTTONS, 'Request access and its role menu only, no DM button');
    assert.equal(await message.getByText(/for access/).count(), 0, 'no "Ask … for access"');
    assert.deepEqual(await tab.evaluate('window.__dmCalls'), [], 'no DM opened');
  } finally {
    await browser.close();
  }
});

test('Polish (U14 b): the Docs tab names Defty as the last editor through org.defty_user_id, not through /api/members', async () => {
  const browser = await launch();
  try {
    // The members list doesn't hold Defty: the name comes from the org's defty_user_id.
    const named = await mountDocsTab(browser, [{ id: 'user-ana', name: 'Ana Ruiz' }], { entry: 'docsTabDefty', editor: 'user-defty' });
    await named.membersRead;
    await named.tab.getByText('Engineering · Edited 2h ago by Defty').waitFor();
    assert.doesNotMatch(await named.tab.getByTestId('space-docs-row').nth(0).innerText(), /user-defty/, 'never the id');
    await named.context.close();

    // The control: without Defty's id (no AuthContext), the same row has no "by".
    const unnamed = await mountDocsTab(browser, [{ id: 'user-ana', name: 'Ana Ruiz' }], { editor: 'user-defty' });
    await unnamed.membersRead;
    await unnamed.tab.getByText('Engineering · Edited 2h ago').waitFor();
    await unnamed.tab.waitForTimeout(250);
    const first = await unnamed.tab.getByTestId('space-docs-row').nth(0).innerText();
    assert.doesNotMatch(first, / by /, 'no "by" when Defty’s id is unknown');
    assert.doesNotMatch(first, /user-defty/, 'never the id');
  } finally {
    await browser.close();
  }
});

// DOCS-UI polish3 P16 (visual review 2, ui-V9-1280-dark.png): on a desktop the Docs tab's access chip floated about
// 650 px from a short title, at the row's right edge. It now sits right after the title, on the title's line; the
// detail line stays under the title, aligned with it. A long title still cuts short with the chip after it.
test('polish3 P16: at 1280 px the Docs tab\'s access chip sits next to the title; the detail line stays aligned under it', async () => {
  const browser = await launch();
  try {
    const desktop = await mountDocsTab(browser, [{ id: 'user-ana', name: 'Ana Ruiz' }]);
    const parts = async (text: string) => {
      const row = desktop.tab.getByTestId('space-docs-row').filter({ hasText: text });
      const box = async (locator: any) => (await locator.boundingBox()) as { x: number; y: number; width: number; height: number };
      // The title's text (not its box, which can be wider than the text).
      const textRight: number = await row.getByTestId('space-docs-row-title').evaluate((el: HTMLElement) => {
        const range = document.createRange();
        range.selectNodeContents(el);
        return Math.min(range.getBoundingClientRect().right, el.getBoundingClientRect().right);
      });
      return {
        row: await box(row),
        title: await box(row.getByTestId('space-docs-row-title')),
        textRight,
        detail: await box(row.getByTestId('space-docs-row-detail')),
        role: await box(row.getByTestId('space-docs-row-role')),
      };
    };
    const short = await parts('Checkout spec');
    const gap = short.role.x - short.textRight;
    assert.ok(gap >= 0 && gap <= 16, `the chip sits next to the title (${gap} px; ${JSON.stringify(short)})`);
    assert.ok(Math.abs((short.role.y + short.role.height / 2) - (short.title.y + short.title.height / 2)) <= 3, 'on the title\'s line');
    assert.ok(Math.abs(short.detail.x - short.title.x) <= 0.5, 'the detail line lines up with the title');
    assert.ok(short.detail.y >= short.title.y + short.title.height - 0.5, 'the detail line is under the title');
    const long = await parts('Checkout redesign');
    assert.ok(long.role.x >= long.title.x + long.title.width - 0.5, 'a long title: the chip follows it');
    assert.ok(long.role.x + long.role.width <= long.row.x + long.row.width + 0.5, 'and stays in the row');
    assert.ok(Math.abs(long.detail.x - long.title.x) <= 0.5, 'a long title: the detail line lines up with it');
    await desktop.context.close();
  } finally {
    await browser.close();
  }
});

/** The long-title row's title, detail line and role pill: their boxes, and whether the title is cut short. */
async function docsRowParts(tab: any) {
  const row = tab.getByTestId('space-docs-row').filter({ hasText: 'Checkout redesign' });
  const title = row.getByTestId('space-docs-row-title');
  const box = async (locator: any) => {
    const b = await locator.boundingBox();
    assert.ok(b, 'drawn');
    return b as { x: number; y: number; width: number; height: number };
  };
  return {
    row: await box(row),
    title: await box(title),
    detail: await box(row.getByTestId('space-docs-row-detail')),
    role: await box(row.getByTestId('space-docs-row-role')),
    cut: await title.evaluate((el: HTMLElement) => el.scrollWidth > el.clientWidth) as boolean,
    /** How the title is set to be cut short: true for one line with an ellipsis, whatever the font's width. */
    truncates: await title.evaluate((el: HTMLElement) => {
      const style = getComputedStyle(el);
      return style.whiteSpace === 'nowrap' && style.textOverflow === 'ellipsis' && style.overflowX === 'hidden';
    }) as boolean,
  };
}

test('Polish (U14 c): at 390 px a long Docs-tab title wraps and the role pill moves under the detail line; at 1280 px the title is cut short with the pill on the right', async () => {
  const browser = await launch();
  try {
    const phone = await mountDocsTab(browser, [{ id: 'user-ana', name: 'Ana Ruiz' }], { touch: true });
    const p = await docsRowParts(phone.tab);
    assert.equal(p.cut, false, 'the title is not cut short');
    assert.ok(p.title.height >= p.detail.height * 1.8, `the title wraps onto more than one line: ${p.title.height} vs ${p.detail.height}`);
    assert.ok(p.role.y >= p.detail.y + p.detail.height - 0.5, `the pill is under the detail line: ${JSON.stringify(p)}`);
    assert.ok(Math.abs(p.role.x - p.title.x) <= 1, 'the pill lines up with the text');
    assert.ok(p.row.x >= 0 && p.row.x + p.row.width <= 390, 'the row stays on screen');
    assert.ok(p.role.x + p.role.width <= p.row.x + p.row.width, 'the pill stays in its row');
    const width = await phone.tab.evaluate('document.documentElement.scrollWidth') as number;
    assert.ok(width <= 390, `no sideways scroll: ${width}`);
    await phone.context.close();

    const desktop = await mountDocsTab(browser, [{ id: 'user-ana', name: 'Ana Ruiz' }]);
    const d = await docsRowParts(desktop.tab);
    // Final review M10: font-robust. The title is set to cut short on one line (nowrap, ellipsis, hidden overflow),
    // which holds whatever the fallback font's width; whether this title overflows 760 px depends on that font.
    assert.equal(d.truncates, true, 'the title is cut short with an ellipsis on one line');
    assert.equal(p.truncates, false, 'at 390 px the title is not set to cut short');
    assert.ok(d.title.height < d.detail.height * 1.8, 'one line');
    assert.ok(d.role.x >= d.title.x + d.title.width, 'the pill is to the right of the text');
    assert.ok(d.role.y < d.detail.y + d.detail.height, 'the pill is not under the detail line');
  } finally {
    await browser.close();
  }
});

// `/note` in the chat itself (CONN-A4 r2). The real chat page, with SpaceChat in it, bundled with the
// mounted chat boundaries of test/mounted: a fake api client that answers what window.__deftApiOverride
// chooses, an in-memory socket the test delivers events on (window.__deftDeliver), and the mocked auth
// and router. scoped-chat-harness.tsx makes the mocked session the active cache scope, so cards load.
const MOUNTED = path.join(web, 'test/mounted');
let chatBundle: Promise<string> | null = null;
function bundleChat(): Promise<string> {
  if (chatBundle) return chatBundle;
  // `build` comes from require() untyped: the promise is typed here, once, as bundle()'s result is.
  const built: Promise<string> = build({
    stdin: { contents: `import ${JSON.stringify(path.join(MOUNTED, 'scoped-chat-harness.tsx'))};`, resolveDir: web, loader: 'ts' },
    bundle: true,
    write: false,
    platform: 'browser',
    format: 'iife',
    logLevel: 'silent',
    define: { 'process.env.NODE_ENV': '"test"' },
    banner: { js: 'var process = { env: { NODE_ENV: "test" } };' },
    alias: {
      'next/navigation': path.join(MOUNTED, 'next-navigation.tsx'),
      '@/lib/api': path.join(MOUNTED, 'deft-api.ts'),
      '@/lib/socket': path.join(MOUNTED, 'deft-socket.ts'),
      '@/lib/auth-context': path.join(MOUNTED, 'deft-auth.tsx'),
      '@': path.join(web, 'src'),
    },
  }).then((result: any) => (result.outputFiles.find((file: any) => file.path.endsWith('.js')) ?? result.outputFiles[0]).text as string);
  chatBundle = built;
  return built;
}

// Only the layout the chat page needs to show; no `md:` styles, so the composer's own Send button is the one shown.
const CHAT_PAGE = `<!doctype html><html><head><meta charset="utf-8"><style>
html, body, #root { height: 100%; margin: 0; }
.fixed { position: fixed; } .inset-0 { top: 0; right: 0; bottom: 0; left: 0; } .z-50 { z-index: 50; }
.flex { display: flex; } .flex-col { flex-direction: column; } .flex-1 { flex: 1 1 0%; }
.flex-shrink-0 { flex-shrink: 0; } .h-full { height: 100%; } .min-w-0 { min-width: 0; }
.overflow-y-auto { overflow-y: auto; } .hidden { display: none; } .relative { position: relative; }
</style></head><body><div id="root"></div></body></html>`;

// The card's post as the API answers it: the document's id and the notice in the metadata, never its title.
const NOTE_CARD = {
  id: 'note-card-1', space_id: 's1', parent_id: null, content: 'Started a document', user_id: 'u-priya', user_name: 'Priya Shah',
  user_avatar: null, is_deleted: false, edited_at: null, created_at: '2026-10-22T11:00:00.000Z', reactions: [],
  metadata: { documents: [{ id: 'doc-new' }], notice: 'note_card' },
};
// The API for `/note Launch notes` in #launch: My drive, the new document, the card's post, the card, and the
// audience the posting prompt reads. Everything else is the mounted fixtures' answer.
const NOTE_API = `(() => {
  const card = ${JSON.stringify(NOTE_CARD)};
  window.__noteCard = card;
  window.__deftApiOverride = (method, path) => {
    if (method === 'POST' && path === '/api/drives/mine') return { body: { drive: { id: 'drive-1' } } };
    if (method === 'POST' && path === '/api/documents') return { status: 201, body: { document: { id: 'doc-new' } } };
    if (method === 'POST' && path === '/api/messages/s1') return { status: 201, body: card };
    if (method === 'POST' && path === '/api/documents/cards') {
      return { body: { cards: { 'doc-new': { id: 'doc-new', title: 'Launch notes', icon: null, drive_name: 'My drive', role: 'full' } } } };
    }
    if (method === 'GET' && path === '/api/documents/doc-new/audience') return { body: { cannot_open: 3, guests: 0, can_share: true } };
    return undefined;
  };
})()`;

test('CONN-A4 r2: /note in the chat shows its card and the posting prompt from the post\'s answer with no socket event, and a later message:new for it adds nothing', async () => {
  const browser = await launch();
  try {
    const tab = await browser.newPage({ reducedMotion: 'reduce', viewport: { width: 1280, height: 844 } });
    tab.setDefaultTimeout(8000);
    const errors: string[] = [];
    tab.on('pageerror', (error: Error) => errors.push(error.message));
    await tab.route('**/*', (route: any) => (route.request().url().startsWith('http://127.0.0.1/')
      ? route.fulfill({ contentType: 'text/html', body: CHAT_PAGE }) : route.abort()));
    await tab.goto('http://127.0.0.1/chat?space=s1');
    await tab.evaluate(NOTE_API);
    await tab.addScriptTag({ content: await bundleChat() });

    await tab.getByText('Destination message from Priya').first().waitFor();
    await tab.locator('.ProseMirror').first().click();
    await tab.keyboard.type('/note Launch notes');
    await tab.getByRole('button', { name: 'Send message', exact: true }).first().dispatchEvent('click');

    // No socket event has been delivered: the card and the prompt come from the post's answer.
    await tab.getByTestId('posting-prompt').waitFor();
    assert.match(await tab.getByTestId('posting-prompt').innerText(), /3 people in #launch can't open this/);
    assert.equal(await tab.getByText('Started a document', { exact: true }).count(), 1, 'the card\'s message shows once');
    assert.equal(await tab.getByTestId('document-card').filter({ hasText: 'Launch notes' }).count(), 1, 'its card shows the document');
    await tab.getByText('Document "Launch notes" posted').waitFor();
    const posts = await tab.evaluate("window.__deftApiCalls.filter((c) => c.method === 'POST').map((c) => c.path)") as string[];
    assert.deepEqual(posts.filter((p) => p !== '/api/documents/cards'), ['/api/drives/mine', '/api/documents', '/api/messages/s1']);

    // The socket's message:new for the same message arrives later: the chat still shows it once.
    await tab.evaluate("window.__deftDeliver('message:new', JSON.parse(JSON.stringify(window.__noteCard)))");
    await tab.waitForTimeout(300);
    assert.equal(await tab.getByText('Started a document', { exact: true }).count(), 1, 'the socket event added no second message');
    assert.equal(await tab.getByTestId('document-card').filter({ hasText: 'Launch notes' }).count(), 1, 'nor a second card');
    assert.equal(await tab.getByTestId('posting-prompt').count(), 1, 'nor a second prompt');
    assert.equal(await tab.evaluate('window.location.pathname + window.location.search'), '/chat?space=s1', 'nothing navigated');
    assert.deepEqual(errors, [], 'the chat must not throw');
  } finally {
    await browser.close();
  }
});
