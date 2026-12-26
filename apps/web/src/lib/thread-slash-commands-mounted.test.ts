import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

// A thread's composer (plan Task F16, fix round 3; CONN-A4), the real
// ThreadPanel mounted in Chromium with the API stubbed and no socket server.
// In a thread only `/note` is a command: it creates a document in My drive and
// posts its card back as a reply ("Started a document", marked as a note card
// so no agent wakes), navigates nowhere, and shows the card and the posting
// prompt from the post's answer alone. Every other slash command (`/task x`)
// is posted as the reply it always was, and no document is created.
const web = fileURLToPath(new URL('../..', import.meta.url));
const require = createRequire(path.join(web, 'package.json'));
const { chromium } = require('playwright');
const { build } = require('esbuild');
const postcss = require('postcss');
const tailwind = require('@tailwindcss/postcss');

const NEXT_STUBS: Record<string, string> = {
  'next/navigation': 'export const usePathname = () => window.location.pathname; export const useRouter = () => ({ push(to) { (window.__pushed = window.__pushed || []).push(to); }, replace() {}, refresh() {}, back() {}, prefetch() {} }); export const useSearchParams = () => new URLSearchParams(window.location.search);',
  'next/link': "import { createElement } from 'react'; export default function Link({ href, children, prefetch, ...rest }) { return createElement('a', { href, ...rest }, children); }",
  'next/image': "import { createElement } from 'react'; export default function Image({ priority, ...rest }) { return createElement('img', rest); }",
};

const src = (file: string) => JSON.stringify(path.join(web, 'src', file));
const ENTRY = `import { createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { AuthProvider } from ${src('lib/auth-context.tsx')};
import { ThreadPanel } from ${src('components/thread-panel.tsx')};
import { Toasts } from ${src('components/toast.tsx')};
const parent = { id: 'parent-1', content: 'The parent message', space_id: 'space-1', user_id: 'user-a', user_name: 'Ana', user_avatar: null,
  is_deleted: false, edited_at: null, created_at: '2026-11-26T10:00:00.000Z', reactions: [], metadata: {} };
createRoot(document.getElementById('root')).render(createElement(AuthProvider, null, createElement(ThreadPanel, { parentMessage: parent, spaceId: 'space-1', spaceName: 'team', isDm: false, onClose: () => {} }),
  // The app's layout shows the messages, to the person signed in.
  createElement('div', { style: { position: 'fixed', right: 0, bottom: 0 } }, createElement(Toasts))));`;

function token(claims: Record<string, string>): string {
  return `header.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.signature`;
}
const TOKEN_A = token({ id: 'user-a', org_id: 'org', sid: 'session-a', jti: 'a1' });
const ME = {
  user: { id: 'user-a', name: 'Ana', email: 'user-a@example.test', timezone: 'UTC', role: 'member' },
  org: { id: 'org', name: 'Org', slug: 'org' },
};

let bundled: string | null = null;
async function bundle(): Promise<string> {
  if (bundled) return bundled;
  const result = await build({
    stdin: { contents: ENTRY, resolveDir: web, loader: 'tsx' },
    bundle: true,
    write: false,
    platform: 'browser',
    format: 'iife',
    banner: { js: 'var process = { env: {} };' },
    jsx: 'automatic',
    loader: { '.css': 'empty' },
    alias: { '@': path.join(web, 'src') },
    define: { 'process.env.NODE_ENV': '"test"', 'process.env.NEXT_PUBLIC_API_URL': '"http://127.0.0.1"' },
    plugins: [{
      name: 'next-stubs',
      setup(b: any) {
        b.onResolve({ filter: /^next\/(navigation|link|image)$/ }, (args: any) => ({ path: args.path, namespace: 'next-stub' }));
        b.onLoad({ filter: /.*/, namespace: 'next-stub' }, (args: any) => ({ contents: NEXT_STUBS[args.path], loader: 'js', resolveDir: web }));
      },
    }],
  });
  bundled = result.outputFiles[0].text as string;
  return bundled;
}

let compiledCss: string | null = null;
async function css(): Promise<string> {
  if (compiledCss) return compiledCss;
  const sources = ['src/components/rich-composer.tsx', 'src/components/thread-panel.tsx']
    .map((source) => `@source "${path.join(web, source).replace(/\\/g, '/')}";`).join('\n');
  const result = await postcss([tailwind({ base: web })]).process(`@import "tailwindcss" source(none);\n${sources}\n`,
    { from: path.join(web, 'src/app/thread-slash-commands-test.css') });
  compiledCss = result.css as string;
  return compiledCss;
}

const PAGE = '<!doctype html><html><head></head><body style="margin:0"><div id="root"></div></body></html>';

type Calls = {
  replies: Array<Record<string, unknown>>; mine: number; documents: unknown[]; pushed: string[]; audience: string[];
  /** What the thread shows once it settles: the card's title, the posting prompt, the toast, and how often the card's text appears. */
  seen: { cardTitle: number; prompt: string | null; toast: number; cardText: number };
};

/** Types `text` into the thread's composer, presses Send, and reports what the page asked the API for and shows. */
async function submit(text: string, expectation: 'reply' | 'card'): Promise<Calls> {
  const browser = await chromium.launch({
    headless: true,
    ...(process.env.DEFT_TEST_BROWSER_EXECUTABLE ? { executablePath: process.env.DEFT_TEST_BROWSER_EXECUTABLE } : {}),
  });
  try {
    const tab = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    tab.setDefaultTimeout(6000);
    const calls: Calls = { replies: [], mine: 0, documents: [], pushed: [], audience: [], seen: { cardTitle: 0, prompt: null, toast: 0, cardText: 0 } };
    await tab.route('**/*', (route: any) => {
      const request = route.request();
      const url = new URL(request.url());
      const json = (status: number, body: unknown) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
      if (url.origin !== 'http://127.0.0.1') return route.abort();
      if (url.pathname === '/chat') return route.fulfill({ contentType: 'text/html', body: PAGE });
      if (url.pathname === '/api/auth/me') return json(200, ME);
      if (url.pathname === '/api/messages/parent-1/thread') {
        return json(200, {
          parent: { id: 'parent-1', content: 'The parent message', space_id: 'space-1', user_id: 'user-a', user_name: 'Ana', user_avatar: null,
            is_deleted: false, edited_at: null, created_at: '2026-11-26T10:00:00.000Z', reactions: [], metadata: {} },
          replies: [],
        });
      }
      if (url.pathname === '/api/messages/parent-1/thread-read') return json(200, { success: true });
      if (url.pathname === '/api/agent/actions/pending-by-space') return json(200, []);
      if (url.pathname === '/api/messages/space-1' && request.method() === 'POST') {
        const body = JSON.parse(request.postData() ?? '{}') as { content?: string; document_ids?: string[]; notice?: string };
        calls.replies.push(body);
        // As the API answers: the documents' ids (and a note card's notice) in the metadata, never a title.
        const metadata = body.document_ids ? { documents: body.document_ids.map((id) => ({ id })), ...(body.notice ? { notice: body.notice } : {}) } : {};
        return json(201, { id: 'reply-1', content: body.content ?? '', space_id: 'space-1', parent_id: 'parent-1', user_id: 'user-a', user_name: 'Ana',
          user_avatar: null, is_deleted: false, edited_at: null, created_at: '2026-11-26T10:02:00.000Z', reactions: [], metadata });
      }
      if (url.pathname === '/api/documents/cards' && request.method() === 'POST') {
        const ids = (JSON.parse(request.postData() ?? '{}').ids ?? []) as string[];
        return json(200, { cards: Object.fromEntries(ids.map((id) => [id, id === 'doc-new'
          ? { id, title: 'Title', icon: null, drive_name: 'My drive', role: 'edit' } : null])) });
      }
      if (url.pathname === '/api/documents/doc-new/audience') {
        calls.audience.push(url.searchParams.get('space_id') ?? '');
        return json(200, { cannot_open: 3, guests: 0, can_share: true });
      }
      if (url.pathname === '/api/drives/mine' && request.method() === 'POST') { calls.mine += 1; return json(200, { drive: { id: 'drive-1' } }); }
      if (url.pathname === '/api/documents' && request.method() === 'POST') {
        calls.documents.push(JSON.parse(request.postData() ?? 'null'));
        return json(201, { document: { id: 'doc-new' } });
      }
      return route.abort();
    });
    await tab.goto('http://127.0.0.1/chat?space=space-1&thread=parent-1');
    await tab.evaluate(`localStorage.setItem('deft-access-token', ${JSON.stringify(TOKEN_A)}); localStorage.setItem('deft-refresh-token', ${JSON.stringify(TOKEN_A)});`);
    await tab.addStyleTag({ content: await css() });
    await tab.addScriptTag({ content: await bundle() });

    const editor = tab.locator('.ProseMirror');
    await editor.waitFor();
    await editor.click();
    await tab.keyboard.type(text);
    await tab.getByRole('button', { name: 'Send message from composer toolbar', exact: true }).dispatchEvent('click');
    if (expectation === 'reply') await tab.getByText(text).last().waitFor();
    else await tab.getByTestId('posting-prompt').waitFor();
    // Let any request or navigation that should not happen arrive before looking.
    await new Promise((resolve) => setTimeout(resolve, 300));
    calls.pushed = await tab.evaluate('window.__pushed || []') as string[];
    calls.seen = {
      cardTitle: await tab.getByTestId('document-card').filter({ hasText: 'Title' }).count(),
      prompt: await tab.getByTestId('posting-prompt').count() > 0 ? await tab.getByTestId('posting-prompt').innerText() : null,
      toast: await tab.getByText('Document "Title" posted').count(),
      cardText: await tab.getByText('Started a document', { exact: true }).count(),
    };
    return calls;
  } finally {
    await browser.close();
  }
}

test('/task x in a thread is posted as the reply it always was and creates no document', async () => {
  const calls = await submit('/task x', 'reply');
  assert.equal(calls.replies.length, 1, 'onSend posted one reply');
  assert.match(String(calls.replies[0]!.content ?? ''), /\/task x/);
  assert.equal(calls.mine, 0);
  assert.deepEqual(calls.documents, []);
  assert.deepEqual(calls.pushed, []);
});

test('/note Title in a thread creates a document in My drive, posts its card as a reply, navigates nowhere, and shows the card and the posting prompt with no socket event', async () => {
  const calls = await submit('/note Title', 'card');
  assert.deepEqual(calls.documents, [{ drive_id: 'drive-1', title: 'Title' }]);
  // One reply: the card text, the document, the note-card notice and the thread's parent; never the title.
  assert.deepEqual(calls.replies, [{ content: 'Started a document', document_ids: ['doc-new'], notice: 'note_card', parent_id: 'parent-1' }]);
  assert.deepEqual(calls.pushed, [], 'nothing navigated');
  // No socket server answers here: the reply, its card and the prompt come from the post's answer.
  assert.equal(calls.seen.cardText, 1, 'the reply shows once');
  assert.equal(calls.seen.cardTitle, 1, 'its card shows the document');
  assert.match(calls.seen.prompt ?? '', /3 people in #team can't open this/);
  assert.deepEqual([...new Set(calls.audience)], ['space-1'], 'the prompt asked about this chat');
  assert.equal(calls.seen.toast, 1, 'the poster is told it was posted');
});
