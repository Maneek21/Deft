import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import * as Y from 'yjs';

const web = fileURLToPath(new URL('../..', import.meta.url));
const require = createRequire(path.join(web, 'package.json'));
const { chromium } = require('playwright');
const { build } = require('esbuild');

function varUint(n: number): number[] {
  const out: number[] = [];
  while (n > 0x7f) { out.push((n & 0x7f) | 0x80); n = Math.floor(n / 128); }
  out.push(n);
  return out;
}
function concat(...parts: Array<number[] | Uint8Array>): Buffer {
  return Buffer.concat(parts.map((part) => Buffer.from(part)));
}
const varBytes = (bytes: Uint8Array) => concat(varUint(bytes.length), bytes);
const varString = (s: string) => varBytes(new TextEncoder().encode(s));
function readVarUint(bytes: Uint8Array, at: { pos: number }): number {
  let value = 0;
  let shift = 0;
  for (;;) {
    const byte = bytes[at.pos++]!;
    value += (byte & 0x7f) * 2 ** shift;
    if (byte < 0x80) return value;
    shift += 7;
  }
}
function readVarString(bytes: Uint8Array, at: { pos: number }): string {
  const length = readVarUint(bytes, at);
  const text = new TextDecoder().decode(bytes.subarray(at.pos, at.pos + length));
  at.pos += length;
  return text;
}
const emptyYDoc = new Y.Doc();
const emptyState = Y.encodeStateAsUpdate(emptyYDoc);
const emptyVector = Y.encodeStateVector(emptyYDoc);

const ORIGIN = 'http://127.0.0.1';
const NEXT_LINK = "import { createElement } from 'react'; export default function Link({ href, children, prefetch, ...rest }) { return createElement('a', { href, ...rest }, children); }";
const NEXT_DYNAMIC = "import { createElement } from 'react'; export default function dynamic() { return function DynamicStub() { return createElement('div', { 'data-testid': 'editor-stub' }); }; }";

const HARNESS = `
import { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { SWRConfig, useSWRConfig } from 'swr';
import { usePathname } from 'next/navigation';
import { AuthProvider } from '@/lib/auth-context';
import { DocumentPage } from '@/components/documents/document-page';
import { setActiveSessionCacheScope } from '@/lib/session-cache';

(window as any).__deftSetSessionScope = setActiveSessionCacheScope;

function Shell() {
  const pathname = usePathname();
  const { mutate } = useSWRConfig();
  const [bump, setBump] = useState(0);
  const [unkeyedId, setUnkeyedId] = useState<string | null>(null);
  (window as any).__deftRerender = () => setBump((n) => n + 1);
  (window as any).__deftSetUnkeyedDoc = (id: string | null) => setUnkeyedId(id);
  (window as any).__deftRevalidateDocs = () => mutate((key: unknown) => typeof key === 'string' && key.includes('/api/documents/'));

  if (unkeyedId) {
    return (
      <div data-bump={bump}>
        <DocumentPage documentId={unkeyedId} />
      </div>
    );
  }
  const match = pathname.match(/^\\/d\\/([^/?#]+)/);
  if (match) {
    const id = decodeURIComponent(match[1]!);
    return (
      <div data-bump={bump}>
        <DocumentPage key={id} documentId={id} />
      </div>
    );
  }
  return <div data-testid="drive-page">Drive page</div>;
}

createRoot(document.getElementById('root')!).render(
  <SWRConfig value={{ provider: () => new Map(), shouldRetryOnError: false, revalidateOnFocus: false, dedupingInterval: 0 }}>
    <AuthProvider>
      <Shell />
    </AuthProvider>
  </SWRConfig>,
);
`;

function makeToken(userId = 'u1', orgId = 'org1', sid = 's1') {
  return `h.${Buffer.from(JSON.stringify({ id: userId, org_id: orgId, sid })).toString('base64url')}.s`;
}

type DocRecord = {
  id: string;
  kind: 'document' | 'spreadsheet';
  title: string;
  role: 'edit' | 'view';
  live: boolean;
  driveId: string;
  noAccess?: boolean;
};

let browser: any;
let script: string;

before(async () => {
  const built = await build({
    stdin: { resolveDir: web, loader: 'tsx', contents: HARNESS },
    bundle: true,
    write: false,
    platform: 'browser',
    format: 'iife',
    jsx: 'automatic',
    banner: { js: 'var process = { env: {} };' },
    alias: { '@': path.join(web, 'src') },
    define: {
      'process.env.NODE_ENV': '"test"',
      'process.env.NEXT_PUBLIC_API_URL': JSON.stringify(ORIGIN),
      'process.env.NEXT_PUBLIC_WS_URL': JSON.stringify(ORIGIN),
    },
    loader: { '.css': 'empty' },
    plugins: [{
      name: 'next-stubs',
      setup(b: any) {
        b.onResolve({ filter: /^next\/navigation$/ }, () => ({ path: path.join(web, 'test/mounted/next-navigation.tsx') }));
        b.onResolve({ filter: /^next\/link$/ }, (args: any) => ({ path: args.path, namespace: 'next-link' }));
        b.onResolve({ filter: /^next\/dynamic$/ }, (args: any) => ({ path: args.path, namespace: 'next-dynamic' }));
        b.onLoad({ filter: /.*/, namespace: 'next-link' }, () => ({ contents: NEXT_LINK, loader: 'js', resolveDir: web }));
        b.onLoad({ filter: /.*/, namespace: 'next-dynamic' }, () => ({ contents: NEXT_DYNAMIC, loader: 'js', resolveDir: web }));
      },
    }],
  });
  script = built.outputFiles[0].text as string;
  browser = await chromium.launch({
    headless: true,
    ...(process.env.DEFT_TEST_BROWSER_EXECUTABLE ? { executablePath: process.env.DEFT_TEST_BROWSER_EXECUTABLE } : {}),
  });
});

after(async () => {
  if (browser) await browser.close();
});

async function openHarness(docs: Record<string, DocRecord>, options?: { delayPatchMs?: number }) {
  const context = await browser.newContext({ reducedMotion: 'reduce', viewport: { width: 1280, height: 800 } });
  const tab = await context.newPage();
  tab.setDefaultTimeout(6000);
  const errors: string[] = [];
  tab.on('pageerror', (err: Error) => errors.push(err.message));

  const patches: Array<{ id: string; title: string }> = [];
  const token = makeToken();

  await tab.routeWebSocket(/\/collab$/, (ws: any) => {
    ws.onMessage((message: string | Buffer) => {
      if (typeof message === 'string') return;
      const bytes = new Uint8Array(message);
      const at = { pos: 0 };
      const name = readVarString(bytes, at);
      const type = readVarUint(bytes, at);
      if (type === 2) {
        ws.send(concat(varString(name), [2], [2], varString('read-write')));
        return;
      }
      if (type === 0 && readVarUint(bytes, at) === 0) {
        ws.send(concat(varString(name), [0], [1], varBytes(emptyState)));
        ws.send(concat(varString(name), [0], [0], varBytes(emptyVector)));
      }
    });
  });

  await tab.route('**/*', async (route: any) => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.origin !== ORIGIN) return route.abort();
    const send = (status: number, body: unknown) => route.fulfill({
      status,
      contentType: 'application/json',
      body: JSON.stringify(body),
    });

    if (request.resourceType() === 'document') {
      return route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>Deft</title><div id="root"></div>' });
    }
    if (url.pathname === '/api/auth/me') {
      return send(200, {
        user: { id: 'u1', name: 'Ada', email: 'ada@example.test', timezone: 'UTC', role: 'member' },
        org: { id: 'org1', name: 'Org', slug: 'org1' },
      });
    }
    const docMatch = url.pathname.match(/^\/api\/documents\/([^/]+)$/);
    if (docMatch && request.method() === 'GET') {
      const id = decodeURIComponent(docMatch[1]!);
      const record = docs[id];
      if (!record || record.noAccess) return send(403, { error: 'Forbidden', code: 'FORBIDDEN' });
      return send(200, {
        document: {
          id: record.id,
          kind: record.kind,
          title: record.title,
          icon: null,
          drive: { id: record.driveId, name: 'Engineering', kind: 'open' },
          folder_id: null,
          parent_document_id: null,
          breadcrumb: [
            { type: 'drive', id: record.driveId, title: 'Engineering' },
            { type: 'document', id: record.id, title: record.title },
          ],
          role: record.role,
          last_edited_by: null,
          last_edited_at: null,
          is_template: false,
          live: record.live,
          content_json: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Body' }] }] },
        },
      });
    }
    if (docMatch && request.method() === 'PATCH') {
      const id = decodeURIComponent(docMatch[1]!);
      const body = request.postDataJSON() as { title?: string };
      if (typeof body?.title === 'string') {
        patches.push({ id, title: body.title });
        if (options?.delayPatchMs) await new Promise((resolve) => setTimeout(resolve, options.delayPatchMs));
        if (docs[id]) docs[id]!.title = body.title;
      }
      return send(200, { document: { id, title: body?.title ?? docs[id]?.title ?? '' } });
    }
    if (url.pathname === '/api/members') return send(200, []);
    if (url.pathname === '/api/documents/capabilities') return send(200, { import_export_enabled: false });
    if (url.pathname.endsWith('/comments')) return send(200, []);
    if (url.pathname.endsWith('/suggestions')) return send(200, { mine: [], others: [] });
    if (url.pathname.endsWith('/knowledge')) return send(200, { pages: [] });
    if (url.pathname.endsWith('/mentioned-in')) return send(200, { mentioned_in: [] });
    if (url.pathname.endsWith('/subpages')) return send(200, { subpages: [] });
    if (url.pathname.endsWith('/tree') || url.pathname === '/api/drives') return send(200, { drives: [], items: [] });
    return send(200, {});
  });

  await tab.addInitScript((access: string) => {
    localStorage.setItem('deft-access-token', access);
    localStorage.setItem('deft-refresh-token', access);
  }, token);

  await tab.goto(`${ORIGIN}/drive/d1`);
  await tab.addScriptTag({ content: script });
  await tab.getByTestId('drive-page').waitFor();

  const navigateTo = async (id: string) => {
    await tab.evaluate((docId: string) => { (window as any).__deftRouter.push(`/d/${docId}`); }, id);
  };

  const waitForPatchResponse = (id: string, title?: string) => tab.waitForResponse((res: any) => {
    if (res.request().method() !== 'PATCH') return false;
    if (!res.url().endsWith(`/api/documents/${id}`)) return false;
    if (title === undefined) return true;
    const body = res.request().postDataJSON() as { title?: string } | null;
    return body?.title === title;
  });

  return { context, tab, patches, errors, navigateTo, waitForPatchResponse };
}

test('document title: browser Back before blur or Enter saves pending title and reopening shows it', async () => {
  const docs: Record<string, DocRecord> = {
    'doc-1': { id: 'doc-1', kind: 'document', title: 'Original Title', role: 'edit', live: true, driveId: 'd1' },
  };
  const { context, tab, patches, errors, navigateTo, waitForPatchResponse } = await openHarness(docs);
  try {
    await navigateTo('doc-1');
    const titleInput = tab.getByRole('textbox', { name: 'Document title' });
    await titleInput.waitFor();
    await titleInput.click();
    await titleInput.fill('Saved On Back');
    assert.equal(patches.length, 0, 'typing alone does not patch before leaving');

    const saved = waitForPatchResponse('doc-1', 'Saved On Back');
    await tab.goBack();
    await tab.getByTestId('drive-page').waitFor();
    await saved;

    assert.deepEqual(patches, [{ id: 'doc-1', title: 'Saved On Back' }]);

    // Reopen the document and verify the saved title is shown.
    await tab.goForward();
    await titleInput.waitFor();
    assert.equal(await titleInput.inputValue(), 'Saved On Back');
    assert.deepEqual(errors, []);
  } finally {
    await context.close();
  }
});

test('spreadsheet title: browser Back before blur saves pending title and reopening shows it', async () => {
  const docs: Record<string, DocRecord> = {
    'sheet-1': { id: 'sheet-1', kind: 'spreadsheet', title: 'Q1 Budget', role: 'edit', live: true, driveId: 'd1' },
  };
  const { context, tab, patches, errors, navigateTo, waitForPatchResponse } = await openHarness(docs);
  try {
    await navigateTo('sheet-1');
    const titleInput = tab.getByRole('textbox', { name: 'Document title' });
    await titleInput.waitFor();
    await titleInput.click();
    await titleInput.fill('Q2 Budget');

    const saved = waitForPatchResponse('sheet-1', 'Q2 Budget');
    await tab.goBack();
    await tab.getByTestId('drive-page').waitFor();
    await saved;

    assert.deepEqual(patches, [{ id: 'sheet-1', title: 'Q2 Budget' }]);

    await tab.goForward();
    await titleInput.waitFor();
    assert.equal(await titleInput.inputValue(), 'Q2 Budget');
    assert.deepEqual(errors, []);
  } finally {
    await context.close();
  }
});

test('document title: no extra PATCH for unchanged title, adjacent rerenders, IME Enter, or blur then Back', async () => {
  const docs: Record<string, DocRecord> = {
    'doc-1': { id: 'doc-1', kind: 'document', title: 'Initial', role: 'edit', live: true, driveId: 'd1' },
  };
  const { context, tab, patches, errors, navigateTo, waitForPatchResponse } = await openHarness(docs, { delayPatchMs: 120 });
  try {
    await navigateTo('doc-1');
    const titleInput = tab.getByRole('textbox', { name: 'Document title' });
    await titleInput.waitFor();

    // Unchanged title (edited then reverted to original) sends no PATCH on Back.
    await titleInput.click();
    await titleInput.fill('Temp');
    await titleInput.fill('  Initial  ');
    await tab.goBack();
    await tab.getByTestId('drive-page').waitFor();
    await tab.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    assert.deepEqual(patches, []);

    // Reopen, edit, trigger adjacent rerenders, and test IME Enter: no premature PATCH.
    await tab.goForward();
    await titleInput.waitFor();
    await titleInput.click();
    await titleInput.fill('Composing Title');
    await tab.evaluate(() => {
      (window as any).__deftRerender();
      (window as any).__deftRerender();
    });
    await titleInput.evaluate((el: HTMLTextAreaElement) => {
      el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', isComposing: true, bubbles: true, cancelable: true }));
    });
    await tab.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    assert.deepEqual(patches, [], 'adjacent rerenders and IME Enter must not save');

    // Blur saves once; immediate browser Back while PATCH is still in flight must not send a second PATCH.
    const blurSaved = waitForPatchResponse('doc-1', 'Composing Title');
    await titleInput.blur();
    await tab.goBack();
    await tab.getByTestId('drive-page').waitFor();
    await blurSaved;
    await tab.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    assert.deepEqual(patches, [{ id: 'doc-1', title: 'Composing Title' }]);

    // Reopen, type a new title, press Enter (triggers blur/save), then immediately Back: still one PATCH only.
    await tab.goForward();
    await titleInput.waitFor();
    await titleInput.click();
    await titleInput.fill('Saved On Enter');
    const enterSaved = waitForPatchResponse('doc-1', 'Saved On Enter');
    await titleInput.press('Enter');
    await tab.goBack();
    await tab.getByTestId('drive-page').waitFor();
    await enterSaved;
    await tab.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    assert.deepEqual(patches, [
      { id: 'doc-1', title: 'Composing Title' },
      { id: 'doc-1', title: 'Saved On Enter' },
    ]);
    assert.deepEqual(errors, []);
  } finally {
    await context.close();
  }
});

test('document title: changed documentId saves only original doc; lost edit access and scope switch send no PATCH', async () => {
  const docs: Record<string, DocRecord> = {
    'doc-1': { id: 'doc-1', kind: 'document', title: 'First Doc', role: 'edit', live: true, driveId: 'd1' },
    'doc-2': { id: 'doc-2', kind: 'document', title: 'Second Doc', role: 'edit', live: true, driveId: 'd1' },
    'doc-3': { id: 'doc-3', kind: 'document', title: 'Third Doc', role: 'edit', live: true, driveId: 'd1' },
  };
  const { context, tab, patches, errors, waitForPatchResponse } = await openHarness(docs);
  try {
    // 1. Changing documentId prop without unmounting DocumentPage flushes to doc-1 only, never doc-2.
    await tab.evaluate(() => { (window as any).__deftSetUnkeyedDoc('doc-1'); });
    const titleInput = tab.getByRole('textbox', { name: 'Document title' });
    await titleInput.waitFor();
    await titleInput.click();
    await titleInput.fill('First Doc Updated');
    const doc1Saved = waitForPatchResponse('doc-1', 'First Doc Updated');
    await tab.evaluate(() => { (window as any).__deftSetUnkeyedDoc('doc-2'); });
    await tab.waitForFunction(() => {
      const el = document.querySelector('textarea[aria-label="Document title"]') as HTMLTextAreaElement | null;
      return el?.value === 'Second Doc';
    });
    await doc1Saved;
    assert.deepEqual(patches, [{ id: 'doc-1', title: 'First Doc Updated' }]);
    assert.equal(docs['doc-2']!.title, 'Second Doc');

    // 2. Lost edit access (role drops to view) before leaving sends no PATCH.
    await titleInput.click();
    await titleInput.fill('Should Not Save After View');
    docs['doc-2']!.role = 'view';
    await tab.evaluate(() => (window as any).__deftRevalidateDocs());
    await tab.getByRole('heading', { name: 'Second Doc' }).waitFor();
    await tab.evaluate(() => { (window as any).__deftSetUnkeyedDoc('doc-3'); });
    await titleInput.waitFor();
    await tab.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    assert.deepEqual(patches, [{ id: 'doc-1', title: 'First Doc Updated' }], 'lost edit role must not PATCH');

    // 3. Full access revocation (403 -> NoAccessState) sends no PATCH.
    await titleInput.click();
    await titleInput.fill('Should Not Save After 403');
    docs['doc-3']!.noAccess = true;
    await tab.evaluate(() => (window as any).__deftRevalidateDocs());
    await tab.getByText(/don’t have access|don't have access/i).waitFor();
    await tab.evaluate(() => { (window as any).__deftSetUnkeyedDoc(null); });
    await tab.getByTestId('drive-page').waitFor();
    await tab.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    assert.deepEqual(patches, [{ id: 'doc-1', title: 'First Doc Updated' }], '403 access loss must not PATCH');

    // 4. Session/account scope change before unmount sends no PATCH.
    docs['doc-3']!.noAccess = false;
    await tab.evaluate(() => { (window as any).__deftSetUnkeyedDoc('doc-3'); });
    await titleInput.waitFor();
    await titleInput.click();
    await titleInput.fill('Wrong Account Title');
    await tab.evaluate(() => {
      (window as any).__deftSetSessionScope('org1:u2:s2:2');
      (window as any).__deftSetUnkeyedDoc(null);
    });
    await tab.getByTestId('drive-page').waitFor();
    await tab.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    assert.deepEqual(patches, [{ id: 'doc-1', title: 'First Doc Updated' }], 'scope change must not PATCH under another account');
    assert.deepEqual(errors, []);
  } finally {
    await context.close();
  }
});

test('document title: pagehide flushes pending title once and subsequent unmount does not duplicate', async () => {
  const docs: Record<string, DocRecord> = {
    'doc-1': { id: 'doc-1', kind: 'document', title: 'Before Exit', role: 'edit', live: true, driveId: 'd1' },
  };
  const { context, tab, patches, errors, navigateTo, waitForPatchResponse } = await openHarness(docs);
  try {
    await navigateTo('doc-1');
    const titleInput = tab.getByRole('textbox', { name: 'Document title' });
    await titleInput.waitFor();
    await titleInput.click();
    await titleInput.fill('Saved On Pagehide');

    const saved = waitForPatchResponse('doc-1', 'Saved On Pagehide');
    await tab.evaluate(() => { window.dispatchEvent(new Event('pagehide')); });
    await saved;
    await tab.goBack();
    await tab.getByTestId('drive-page').waitFor();
    await tab.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));

    assert.deepEqual(patches, [{ id: 'doc-1', title: 'Saved On Pagehide' }]);
    assert.deepEqual(errors, []);
  } finally {
    await context.close();
  }
});

test('document title: a delayed first save must not erase a second pending title before Back', () => delayedFirstSave(false));
test('document title: a delayed save from before Back keeps a new edit after Forward', () => delayedFirstSave(true));

async function delayedFirstSave(reopen: boolean) {
  const docs: Record<string, DocRecord> = {
    'doc-1': { id: 'doc-1', kind: 'document', title: 'Original', role: 'edit', live: true, driveId: 'd1' },
  };
  const { context, tab, patches, errors, navigateTo, waitForPatchResponse } = await openHarness(docs);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let gatedFirst = false;
  try {
    await navigateTo('doc-1');
    const field = tab.getByRole('textbox', { name: 'Document title' });
    await field.waitFor();
    await tab.route('**/api/documents/doc-1', async (route: any) => {
      if (route.request().method() === 'PATCH' && !gatedFirst) {
        gatedFirst = true;
        await gate;
      }
      await route.fallback();
    });
    const sent = tab.waitForRequest((req: any) => req.method() === 'PATCH');
    await field.fill('First save');
    if (reopen) {
      await tab.goBack();
      await tab.getByTestId('drive-page').waitFor();
      await sent;
      await tab.goForward();
      await field.waitFor();
      assert.equal(await field.inputValue(), 'First save', 'Forward shows the title before the save answers');
      await field.click();
      await field.blur();
    } else {
      await field.blur();
      await sent;
    }
    await field.fill('Second save');
    const refreshed = tab.waitForResponse(async (res: any) =>
      res.url().endsWith('/api/documents/doc-1')
      && res.request().method() === 'GET'
      && (await res.json()).document.title === 'First save');
    release();
    await refreshed;
    await tab.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    assert.equal(await field.inputValue(), 'Second save', 'own previous acknowledgement must keep newer pending edit');

    const secondSaved = waitForPatchResponse('doc-1', 'Second save');
    await tab.goBack();
    await tab.getByTestId('drive-page').waitFor();
    await secondSaved;
    assert.deepEqual(patches.map((p) => p.title), ['First save', 'Second save']);

    await tab.goForward();
    await field.waitFor();
    assert.equal(await field.inputValue(), 'Second save');
    assert.deepEqual(errors, []);
  } finally {
    release();
    await context.close();
  }
}

test('document title: Forward warns when the pending rename fails and allows a retry', async () => {
  const doc: DocRecord = { id: 'doc-1', kind: 'document', title: 'Original', role: 'edit', live: true, driveId: 'd1' };
  const { context, tab, navigateTo, waitForPatchResponse } = await openHarness({ 'doc-1': doc });
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  try {
    await navigateTo(doc.id);
    const field = tab.getByRole('textbox', { name: 'Document title' });
    await field.fill('My rename');
    let first = true;
    await tab.route('**/api/documents/doc-1', async (route: any) => {
      if (first && route.request().method() === 'PATCH') {
        first = false;
        await gate;
        return route.fulfill({ status: 400, json: { error: 'Rename refused', code: 'VALIDATION_ERROR' } });
      }
      return route.fallback();
    });
    const sent = tab.waitForRequest((req: any) => req.method() === 'PATCH');
    await tab.goBack();
    await tab.getByTestId('drive-page').waitFor();
    await sent;
    await tab.goForward();
    assert.equal(await field.inputValue(), 'My rename');
    release();
    await tab.getByText(/Rename refused/).waitFor();
    const saved = waitForPatchResponse(doc.id, 'My rename');
    await field.click();
    await field.blur();
    await saved;
    assert.equal(doc.title, 'My rename');
  } finally {
    release();
    await context.close();
  }
});

test('document title: genuinely external server rename still updates the field and clears local draft', async () => {
  const docs: Record<string, DocRecord> = {
    'doc-1': { id: 'doc-1', kind: 'document', title: 'Original', role: 'edit', live: true, driveId: 'd1' },
  };
  const { context, tab, patches, errors, navigateTo } = await openHarness(docs);
  try {
    await navigateTo('doc-1');
    const field = tab.getByRole('textbox', { name: 'Document title' });
    await field.waitFor();
    await field.fill('Local unsaved draft');

    docs['doc-1']!.title = 'Renamed By Collaborator';
    const refreshed = tab.waitForResponse(async (res: any) =>
      res.url().endsWith('/api/documents/doc-1')
      && res.request().method() === 'GET'
      && (await res.json()).document.title === 'Renamed By Collaborator');
    await tab.evaluate(() => (window as any).__deftRevalidateDocs());
    await refreshed;
    await tab.waitForFunction(() => {
      const el = document.querySelector('textarea[aria-label="Document title"]') as HTMLTextAreaElement | null;
      return el?.value === 'Renamed By Collaborator';
    });

    await tab.goBack();
    await tab.getByTestId('drive-page').waitFor();
    await tab.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    assert.deepEqual(patches, [], 'external rename clears local draft so Back does not overwrite it');
    assert.deepEqual(errors, []);
  } finally {
    await context.close();
  }
});

test('document title: Back during a slow title save preserves the latest edit', async () => {
  const docs: Record<string, DocRecord> = {
    'doc-1': { id: 'doc-1', kind: 'document', title: 'Original', role: 'edit', live: true, driveId: 'd1' },
  };
  const { context, tab, patches, errors, navigateTo, waitForPatchResponse } = await openHarness(docs);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  try {
    await navigateTo('doc-1');
    const field = tab.getByRole('textbox', { name: 'Document title' });
    await field.waitFor();
    await tab.route('**/api/documents/doc-1', async (route: any) => {
      const req = route.request();
      if (req.method() === 'PATCH' && req.postDataJSON().title === 'First save') await gate;
      await route.fallback();
    });
    const sent = tab.waitForRequest((req: any) => req.method() === 'PATCH');
    const first = waitForPatchResponse('doc-1', 'First save');
    const second = waitForPatchResponse('doc-1', 'Second save');
    await field.fill('First save');
    await field.blur();
    await sent;
    await field.fill('Second save');
    await tab.goBack();
    await tab.getByTestId('drive-page').waitFor();
    await tab.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    release();
    await Promise.all([first, second]);
    assert.deepEqual(patches.map((p) => p.title), ['First save', 'Second save']);
    assert.equal(docs['doc-1']!.title, 'Second save');

    await tab.goForward();
    await field.waitFor();
    assert.equal(await field.inputValue(), 'Second save');
    assert.deepEqual(errors, []);
  } finally {
    release();
    await context.close();
  }
});

test('document title: editing resumes with the title already read during a save', async () => {
  const doc: DocRecord = { id: 'doc-1', kind: 'document', title: 'Initial', role: 'edit', live: true, driveId: 'd1' };
  const { context, tab, patches, navigateTo, waitForPatchResponse } = await openHarness({ 'doc-1': doc });
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  try {
    await navigateTo(doc.id);
    const field = tab.getByRole('textbox', { name: 'Document title' });
    const readTitle = (title: string) => tab.waitForFunction((expected: string) =>
      document.querySelector<HTMLTextAreaElement>('textarea[aria-label="Document title"]')?.defaultValue === expected, title);
    // The field shows the new title before the save is done. Let it finish, so that only the second save is held below.
    const firstSaved = waitForPatchResponse(doc.id, 'First');
    await field.fill('First');
    await field.blur();
    await firstSaved;
    await readTitle('First');

    // The document update arrives while the second response is still in transit.
    await tab.route('**/api/documents/doc-1', async (route: any) => {
      if (route.request().method() === 'PATCH') await gate;
      await route.fallback();
    });
    const sent = tab.waitForRequest((req: any) => req.method() === 'PATCH');
    await field.fill('Second');
    await field.blur();
    await sent;
    doc.title = 'Second';
    const refresh = () => tab.evaluate(() => (window as any).__deftRevalidateDocs());
    await refresh();
    await readTitle('Second');
    const saved = waitForPatchResponse(doc.id, 'Second');
    release();
    await saved;
    doc.role = 'view';
    await refresh();
    await tab.getByRole('heading', { name: 'Second' }).waitFor();
    doc.role = 'edit';
    await refresh();
    await field.click();
    assert.equal(await field.inputValue(), 'Second');
    await field.blur();
    await tab.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    assert.deepEqual(patches.map((p) => p.title), ['First', 'Second']);
  } finally {
    release();
    await context.close();
  }
});

test('document title: text typed while a refresh reaches the field is kept', async () => {
  const doc: DocRecord = { id: 'doc-1', kind: 'document', title: 'Initial', role: 'edit', live: true, driveId: 'd1' };
  const { context, tab, navigateTo } = await openHarness({ 'doc-1': doc });
  try {
    await navigateTo(doc.id);
    await tab.getByRole('textbox', { name: 'Document title' }).waitFor();
    await tab.evaluate('globalThis.__name = (f) => f'); // tsx wraps the functions below in this helper
    // Types a few tasks later each time after the saved title was read again, to meet every step of the update.
    // Every other time the field is left at once, which saves the text instead of keeping it as a draft.
    const lost = await tab.evaluate(async () => {
      const field = () => document.querySelector<HTMLTextAreaElement>('textarea[aria-label="Document title"]')!;
      const setValue = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;
      const type = (text: string) => { setValue.call(field(), text); field().dispatchEvent(new InputEvent('input', { bubbles: true })); };
      const blur = () => field().dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
      const pause = (ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms); });
      const nextTask = () => new Promise<void>((resolve) => { const c = new MessageChannel(); c.port1.onmessage = () => resolve(); c.port2.postMessage(0); });
      const send = window.fetch;
      const reads = new Map<string, () => void>();
      window.fetch = async (input, init) => {
        const response = await send(input, init);
        const url = input instanceof Request ? input.url : String(input);
        if ((init?.method ?? 'GET') === 'GET' && url.endsWith('/api/documents/doc-1')) {
          const { document: read } = await response.clone().json() as { document: { title: string } };
          reads.get(read.title)?.();
        }
        return response;
      };
      const readOf = (title: string) => new Promise<void>((resolve) => { reads.set(title, resolve); });
      const gone: string[] = [];
      for (let round = 0; round < 32; round++) {
        const [saved, typed] = [`Saved ${round}`, `Typed ${round}`];
        const savedRead = readOf(saved);
        type(saved);
        blur();
        await savedRead;
        for (let i = 0; i < round % 16 >> 1; i++) await nextTask();
        let done = false;
        const typedRead = readOf(typed).then(() => { done = true; });
        type(typed);
        if (round % 2) blur();
        for (let i = 0; i < 10 && !done; i++) {
          if (field().value !== typed) { gone.push(`${typed} became ${field().value}`); type(typed); }
          await pause(4);
        }
        blur();
        await typedRead;
      }
      return gone;
    });
    assert.deepEqual(lost, []);
    assert.equal(doc.title, 'Typed 31');
  } finally {
    await context.close();
  }
});

test('document title: timing out a stalled save releases the next title and warns for a stalled final save', async () => {
  const doc: DocRecord = { id: 'doc-1', kind: 'document', title: 'Initial', role: 'edit', live: true, driveId: 'd1' };
  const { context, tab, navigateTo, waitForPatchResponse } = await openHarness({ 'doc-1': doc });
  try {
    await navigateTo(doc.id);
    const field = tab.getByRole('textbox', { name: 'Document title' });
    await field.waitFor();
    await tab.evaluate(() => {
      const original = AbortSignal.timeout.bind(AbortSignal);
      AbortSignal.timeout = (ms) => {
        if (ms < 20_000 || ms > 30_000) return original(ms);
        const controller = new AbortController();
        (window as any).__expireTitle = () => controller.abort(new DOMException('Timed out', 'TimeoutError'));
        return controller.signal;
      };
    });
    await tab.route('**/api/documents/doc-1', (route: any) => {
      const req = route.request();
      if (req.method() === 'PATCH' && req.postDataJSON().title === 'Stalled') return;
      return route.fallback();
    });
    const stall = async () => {
      const sent = tab.waitForRequest((req: any) => req.method() === 'PATCH' && req.postDataJSON().title === 'Stalled');
      await field.fill('Stalled');
      await field.blur();
      await sent;
    };
    const expire = () => tab.evaluate(() => (window as any).__expireTitle?.());
    await stall();
    const saved = waitForPatchResponse(doc.id, 'Newest');
    await field.fill('Newest');
    await field.blur();
    await expire();
    await saved;
    assert.equal(doc.title, 'Newest');
    await tab.waitForFunction(() =>
      document.querySelector<HTMLTextAreaElement>('textarea[aria-label="Document title"]')?.defaultValue === 'Newest');
    await stall();
    await expire();
    await tab.getByText('Could not reach the server. Check your connection and try again.', { exact: true }).waitFor();
  } finally {
    await context.close();
  }
});

test('document title: queued title write is dropped if session scope changes before in-flight save settles', async () => {
  const docs: Record<string, DocRecord> = {
    'doc-1': { id: 'doc-1', kind: 'document', title: 'Original', role: 'edit', live: true, driveId: 'd1' },
  };
  const { context, tab, patches, errors, navigateTo, waitForPatchResponse } = await openHarness(docs);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  try {
    await navigateTo('doc-1');
    const field = tab.getByRole('textbox', { name: 'Document title' });
    await field.waitFor();
    await tab.route('**/api/documents/doc-1', async (route: any) => {
      const req = route.request();
      if (req.method() === 'PATCH' && req.postDataJSON().title === 'First save') await gate;
      await route.fallback();
    });
    const sent = tab.waitForRequest((req: any) => req.method() === 'PATCH');
    const first = waitForPatchResponse('doc-1', 'First save');
    await field.fill('First save');
    await field.blur();
    await sent;
    await field.fill('Second save');
    await tab.goBack();
    await tab.getByTestId('drive-page').waitFor();
    await tab.evaluate(() => { (window as any).__deftSetSessionScope('org1:u2:s2:2'); });
    release();
    await first;
    await tab.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    assert.deepEqual(patches.map((p) => p.title), ['First save']);
    assert.equal(docs['doc-1']!.title, 'First save');
    assert.deepEqual(errors, []);
  } finally {
    release();
    await context.close();
  }
});
