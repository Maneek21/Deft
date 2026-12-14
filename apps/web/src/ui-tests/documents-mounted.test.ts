import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { appHtml, appStyles } from '../../test/mounted/app-styles';

// Documents in the 170 look, in a real browser:
// - the text is 16 on 26 and a table cell 13 on 18 with a gutter, on a laptop and a phone; the column is 560 px at most;
// - a run of agent edits has one tint without gaps, and lighting it up moves no text;
// - paper keeps the sizes it had;
// - Ctrl or Command with Enter sends a comment once, Enter adds a line, and a comment that failed stays to be sent again.

const web = fileURLToPath(new URL('../..', import.meta.url));
const require = createRequire(path.join(web, 'package.json'));
const { chromium } = require('playwright');
const { build } = require('esbuild');

const ORIGIN = 'http://127.0.0.1';
const NEXT_LINK = "import { createElement } from 'react'; export default function Link({ href, children, prefetch, ...rest }) { return createElement('a', { href, ...rest }, children); }";
const launch = () => chromium.launch({ headless: true, ...(process.env.DEFT_TEST_BROWSER_EXECUTABLE ? { executablePath: process.env.DEFT_TEST_BROWSER_EXECUTABLE } : {}) });

async function bundleOf(contents: string): Promise<string> {
  const result = await build({
    stdin: { resolveDir: web, loader: 'tsx', contents },
    bundle: true, write: false, platform: 'browser', format: 'iife', jsx: 'automatic',
    banner: { js: 'var process = { env: {} };' },
    alias: { '@': path.join(web, 'src') },
    define: { 'process.env.NODE_ENV': '"test"', 'process.env.NEXT_PUBLIC_API_URL': JSON.stringify(ORIGIN), 'process.env.NEXT_PUBLIC_WS_URL': JSON.stringify(ORIGIN) },
    loader: { '.css': 'empty' },
    plugins: [{
      name: 'next-stubs',
      setup(b: any) {
        b.onResolve({ filter: /^next\/navigation$/ }, () => ({ path: path.join(web, 'test/mounted/next-navigation.tsx') }));
        b.onResolve({ filter: /^next\/link$/ }, (args: any) => ({ path: args.path, namespace: 'next-stub' }));
        b.onLoad({ filter: /.*/, namespace: 'next-stub' }, () => ({ contents: NEXT_LINK, loader: 'js', resolveDir: web }));
      },
    }],
  });
  return result.outputFiles[0].text as string;
}

const LONG = 'The team ships the redesign in three steps, and each step has one owner who says when it is ready for everyone else to use. '.repeat(3);
const READING = `
import * as Y from 'yjs';
import { Editor } from '@tiptap/core';
import { documentSchemaExtensions } from '@deft/doc-schema/extensions';
import { AgentHighlights, AGENT_HIGHLIGHT_MAP, AGENT_HIGHLIGHT_KEY } from './src/lib/editor/agent-highlights';
import { DOCUMENT_BODY_CLASS, DOCUMENT_COLUMN_CLASS } from './src/lib/editor/document-body-class';
const ydoc = new Y.Doc();
ydoc.getMap(AGENT_HIGHLIGHT_MAP).set(AGENT_HIGHLIGHT_KEY, window.__highlights);
const text = (value) => [{ type: 'text', text: value }];
const paragraph = (id, value) => ({ type: 'paragraph', attrs: { id }, content: text(value) });
const heading = (id, value, level) => ({ type: 'heading', attrs: { id, level }, content: text(value) });
const cell = (type, value) => ({ type, content: [{ type: 'paragraph', content: text(value) }] });
const column = document.createElement('div');
column.className = DOCUMENT_COLUMN_CLASS;
document.getElementById('root').append(column);
new Editor({
  element: column,
  content: { type: 'doc', content: [
    paragraph('p1', ${JSON.stringify(LONG)}), heading('h1', 'A section', 2), heading('h2', 'A part right after it', 3), paragraph('p2', 'Second block'), paragraph('p3', 'Third block'),
    { type: 'table', content: [
      { type: 'tableRow', content: [cell('tableHeader', 'Plan'), cell('tableHeader', 'Owner')] },
      { type: 'tableRow', content: [cell('tableCell', 'Launch'), cell('tableCell', 'Ana')] },
    ] },
  ] },
  editorProps: { attributes: { class: window.__plain ? 'deft-editor deft-document-editor' : DOCUMENT_BODY_CLASS } },
  extensions: [...documentSchemaExtensions(), AgentHighlights.configure({ ydoc, nameFor: () => 'Scribe', now: () => Date.parse('2026-12-01T10:00:00Z') })],
});`;

type Block = { run: string | null; top: number; bottom: number; left: number; textTop: number; textBottom: number; textLeft: number };
type Reading = {
  paragraph: { size: string; line: string; width: number }; sizes: string[]; cell: { size: string; line: string; left: number };
  blocks: Block[]; overflow: number;
};

async function reading(browser: any, { width, highlights = [], plain = false, print = false }: { width: number; highlights?: unknown[]; plain?: boolean; print?: boolean }): Promise<Reading> {
  const context = await browser.newContext(width === 390
    ? { viewport: { width, height: 844 }, hasTouch: true, isMobile: true } : { viewport: { width, height: 800 } });
  const tab = await context.newPage();
  const errors: string[] = [];
  tab.on('pageerror', (error: Error) => errors.push(error.message));
  await tab.setContent(appHtml({ theme: 'light', css: await appStyles(['src/lib/editor']) }));
  if (print) await tab.emulateMedia({ media: 'print' });
  await tab.evaluate(([lit, bare]: [unknown[], boolean]) => { (window as any).__highlights = lit; (window as any).__plain = bare; }, [highlights, plain]);
  await tab.addScriptTag({ content: await bundleOf(READING) });
  await tab.locator('.ProseMirror table').waitFor({ state: 'attached' });
  if (highlights.length > 0) await tab.locator('[data-agent-highlight-label]').first().waitFor();
  const result: Reading = await tab.evaluate((): Reading => {
    const first = document.querySelector('.ProseMirror > p') as HTMLElement;
    const style = window.getComputedStyle(first);
    const td = document.querySelector('.ProseMirror td') as HTMLElement;
    const inCell = window.getComputedStyle(td.querySelector('p') ?? td);
    const words = document.createRange();
    words.selectNodeContents(first);
    return {
      paragraph: { size: style.fontSize, line: style.lineHeight, width: words.getBoundingClientRect().width },
      sizes: Array.from(document.querySelectorAll('.ProseMirror > h2, .ProseMirror > h3')).map((el) => window.getComputedStyle(el).fontSize),
      cell: { size: inCell.fontSize, line: inCell.lineHeight, left: parseFloat(window.getComputedStyle(td).paddingLeft) },
      blocks: Array.from(document.querySelectorAll<HTMLElement>('.ProseMirror > p, .ProseMirror > h2, .ProseMirror > h3')).map((el): Block => {
        const box = el.getBoundingClientRect();
        const range = document.createRange();
        range.selectNodeContents(el);
        const inner = range.getBoundingClientRect();
        return { run: el.getAttribute('data-agent-run'), top: box.top, bottom: box.bottom, left: box.left, textTop: inner.top, textBottom: inner.bottom, textLeft: inner.left };
      }),
      overflow: document.documentElement.scrollWidth - window.innerWidth,
    };
  });
  await context.close();
  assert.deepEqual(errors, []);
  return result;
}

test('a document reads at 16 on 26 in a column of 560 px, and a table at 13 on 18 with a gutter, on a laptop and a phone', async () => {
  const browser = await launch();
  try {
    for (const width of [1280, 390]) {
      const page = await reading(browser, { width });
      assert.deepEqual([page.paragraph.size, page.paragraph.line], ['16px', '26px'], `${width}: the text`);
      assert.ok(page.paragraph.width <= 560.5, `${width}: the column is ${page.paragraph.width} px`);
      if (width === 1280) assert.ok(page.paragraph.width > 480, `the text fills its column (${page.paragraph.width} px)`);
      assert.deepEqual(page.sizes, ['20px', '16px'], `${width}: the headings`);
      assert.deepEqual([page.cell.size, page.cell.line], ['13px', '18px'], `${width}: a table cell`);
      assert.ok(page.cell.left >= 8, `${width}: a cell's gutter is ${page.cell.left} px`);
      assert.ok(page.overflow <= 0, `${width}: nothing past the window (${page.overflow} px)`);
    }
  } finally {
    await browser.close();
  }
});

test('a run of agent edits in a document has one tint without gaps, and lighting it up moves no text', async () => {
  const browser = await launch();
  const until = new Date(Date.parse('2026-12-01T10:00:00Z') + 10 * 60_000).toISOString();
  try {
    for (const width of [1280, 390]) {
      const plain = (await reading(browser, { width })).blocks;
      const lit = (await reading(browser, { width, highlights: [{ blockIds: ['p1', 'h1', 'h2', 'p2'], agentUserId: 'u-scribe', askerUserId: 'u-olive', until }] })).blocks;
      assert.deepEqual(lit.map((block) => block.run), ['start', 'middle', 'middle', 'end', null], `${width}: one run of four blocks`);
      for (let i = 1; i < 4; i += 1) {
        assert.ok(Math.abs(lit[i]!.top - lit[i - 1]!.bottom) <= 0.5, `${width}: no gap before block ${i} (${JSON.stringify(lit)})`);
        const [before, after] = [plain, lit].map((blocks) => blocks[i]!.textTop - blocks[i - 1]!.textBottom);
        assert.ok(Math.abs(after! - before!) <= 1, `${width}: block ${i} keeps its distance (${before} and ${after} px)`);
      }
      for (const [i, block] of lit.entries()) assert.ok(Math.abs(block.textLeft - plain[i]!.textLeft) <= 0.5, `${width}: block ${i} keeps its place`);
    }
  } finally {
    await browser.close();
  }
});

test('paper keeps the sizes a document had', async () => {
  const browser = await launch();
  try {
    const before = await reading(browser, { width: 1280, plain: true, print: true });
    const now = await reading(browser, { width: 1280, print: true });
    assert.deepEqual([now.paragraph.size, now.paragraph.line, ...now.sizes, now.cell], [before.paragraph.size, before.paragraph.line, ...before.sizes, before.cell]);
    const gaps = (page: Reading) => page.blocks.slice(1).map((block, i) => Math.round(block.top - page.blocks[i]!.bottom));
    assert.deepEqual(gaps(now), gaps(before), 'the distances between blocks');
  } finally {
    await browser.close();
  }
});

const COMMENTS = `
import { createRoot } from 'react-dom/client';
import { CommentsPanel } from './src/components/documents/comments-panel';
createRoot(document.getElementById('root')).render(
  <div style={{ width: 340 }}>
    <CommentsPanel documentId="doc1" scope="org:viewer:session:0" role="comment" selfId="viewer"
      draft={{ block_id: 'b1', anchor: { from: 'AQ==', to: 'Ag==', quote: 'Ship the redesign' } }} onDraftDone={() => {}} activeId={null} onActivate={() => {}} />
  </div>);`;

test('Ctrl or Command with Enter sends a comment once, Enter adds a line, and a failed comment stays to be sent again', async () => {
  const browser = await launch();
  try {
    const css = await appStyles(['src/components/documents']);
    const js = await bundleOf(COMMENTS);
    for (const modifier of ['Control', 'Meta']) {
      const tab = await browser.newPage({ viewport: { width: 1280, height: 800 } });
      const errors: string[] = [];
      tab.on('pageerror', (error: Error) => errors.push(error.message));
      const posts: unknown[] = [];
      await tab.route('**/*', async (route: any) => {
        const request = route.request();
        const url = new URL(request.url());
        const send = (status: number, body: unknown) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
        if (url.origin !== ORIGIN) return route.abort();
        if (url.pathname === '/comments') return route.fulfill({ contentType: 'text/html', body: appHtml({ theme: 'light', css }) });
        if (url.pathname === '/api/documents/doc1/comments' && request.method() === 'POST') {
          posts.push(request.postDataJSON());
          // Slow enough for a second press to land while the first is on its way. The first one fails.
          await new Promise((resolve) => { setTimeout(resolve, 300); });
          return posts.length === 1 ? send(500, { error: 'Server error', code: 'INTERNAL' }) : send(201, { id: 't-new' });
        }
        if (url.pathname === '/api/documents/doc1/comments') return send(200, []);
        if (url.pathname === '/api/members' || url.pathname === '/api/groups') return send(200, []);
        if (url.pathname === '/api/native-mentions/capabilities') return send(200, { enabled: false });
        return route.abort();
      });
      await tab.goto(`${ORIGIN}/comments`);
      const claims = Buffer.from(JSON.stringify({ id: 'viewer', org_id: 'org', sid: 'session', jti: 'v1' })).toString('base64url');
      await tab.evaluate((access: string) => {
        localStorage.setItem('deft-access-token', access);
        localStorage.setItem('deft-refresh-token', access);
      }, `header.${claims}.signature`);
      await tab.addScriptTag({ content: js });
      const field = tab.getByRole('textbox', { name: 'Add a comment' });
      await field.click();
      await tab.keyboard.type('First line');
      await tab.keyboard.press('Enter');
      await tab.keyboard.type('second line');
      assert.equal(await field.inputValue(), 'First line\nsecond line', `${modifier}: Enter adds a line`);
      assert.equal(posts.length, 0, `${modifier}: Enter sends nothing`);
      await tab.keyboard.press(`${modifier}+Enter`);
      await tab.keyboard.press(`${modifier}+Enter`);
      await tab.getByRole('alert').first().waitFor();
      assert.equal(posts.length, 1, `${modifier}: two presses send one comment`);
      assert.equal(await field.inputValue(), 'First line\nsecond line', `${modifier}: the text that failed is still there`);
      await field.click();
      await tab.keyboard.press(`${modifier}+Enter`);
      for (let i = 0; i < 50 && posts.length < 2; i += 1) await tab.waitForTimeout(100);
      assert.equal(posts.length, 2, `${modifier}: the shortcut sends it again`);
      assert.deepEqual(errors, []);
      await tab.close();
    }
  } finally {
    await browser.close();
  }
});
