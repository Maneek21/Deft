// Layout checks measure where overlays and screens come to rest, so these pages ask for reduced motion (motion 170).
import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { appHtml, appStyles } from '../../test/mounted/app-styles';
import { PAUSED_READ_MESSAGE } from '../lib/paused-notice';

// Documents in the 170 look, in a real browser:
// - the text is 16 on 26 and a table cell 13 on 18 with a gutter, on a laptop and a phone; the column is 560 px at most;
// - a run of agent edits has one tint without gaps, and lighting it up moves no text;
// - a wide table scrolls by itself, a checklist's boxes are 44 px on touch;
// - paper keeps the sizes it had (a whole page against 169: src/lib/document-page-mounted.test.ts);
// - the chosen line of a list comes into view, and a list that cannot load has its own message and a way to try again;
// - Ctrl or Command with Enter sends a comment once, Enter adds a line, and a comment that failed stays to be sent again.

const web = fileURLToPath(new URL('../..', import.meta.url));
const require = createRequire(path.join(web, 'package.json'));
const { chromium } = require('playwright');
const { build } = require('esbuild');

const ORIGIN = 'http://127.0.0.1';
const NEXT_LINK = "import { createElement } from 'react'; export default function Link({ href, children, prefetch, ...rest }) { return createElement('a', { href, ...rest }, children); }";
const NEXT_DYNAMIC = [
  "import { createElement, lazy, Suspense } from 'react';",
  'export default function dynamic(load, options = {}) {',
  '  const Lazy = lazy(() => load().then((mod) => ({',
  '    default: mod && mod.default ? mod.default : mod,',
  '  })));',
  '  return function Dynamic(props) {',
  '    const fallback = options.loading ? createElement(options.loading) : null;',
  '    return createElement(Suspense, { fallback }, createElement(Lazy, props));',
  '  };',
  '}',
].join('\n');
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
        b.onResolve({ filter: /^next\/dynamic$/ }, (args: any) => ({ path: args.path, namespace: 'next-dynamic' }));
        b.onLoad({ filter: /.*/, namespace: 'next-stub' }, () => ({ contents: NEXT_LINK, loader: 'js', resolveDir: web }));
        b.onLoad({ filter: /.*/, namespace: 'next-dynamic' }, () => ({ contents: NEXT_DYNAMIC, loader: 'js', resolveDir: web }));
      },
    }],
  });
  return result.outputFiles[0].text as string;
}

/** The page at the app's address: a page without one has no `crypto.randomUUID`, which the editor's blocks take their ids from. */
async function show(tab: any, html: string) {
  await tab.route(`${ORIGIN}/page`, (route: any) => route.fulfill({ contentType: 'text/html', body: html }));
  await tab.goto(`${ORIGIN}/page`);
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
  const context = await browser.newContext({ reducedMotion: 'reduce', ...(width === 390
    ? { viewport: { width, height: 844 }, hasTouch: true, isMobile: true } : { viewport: { width, height: 800 } }) });
  const tab = await context.newPage();
  const errors: string[] = [];
  tab.on('pageerror', (error: Error) => errors.push(error.message));
  await show(tab, appHtml({ theme: 'light', css: await appStyles(['src/lib/editor']) }));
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
      blocks: Array.from(document.querySelectorAll<HTMLElement>('.ProseMirror > p, .ProseMirror > h2, .ProseMirror > h3')).filter((el) => el.textContent !== '').map((el): Block => {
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

const BODY = `
import { Editor } from '@tiptap/core';
import { documentSchemaExtensions } from '@deft/doc-schema/extensions';
import { DOCUMENT_BODY_CLASS, DOCUMENT_COLUMN_CLASS } from './src/lib/editor/document-body-class';
const column = document.createElement('div');
column.className = DOCUMENT_COLUMN_CLASS;
document.getElementById('root').append(column);
new Editor({
  element: column, content: window.__content, editable: window.__editable,
  editorProps: { attributes: { class: DOCUMENT_BODY_CLASS } }, extensions: documentSchemaExtensions(),
});`;

async function body(browser: any, width: number, content: unknown, editable = true) {
  const context = await browser.newContext({ reducedMotion: 'reduce', ...(width === 390
    ? { viewport: { width, height: 844 }, hasTouch: true, isMobile: true } : { viewport: { width, height: 800 } }) });
  const tab = await context.newPage();
  await show(tab, appHtml({ theme: 'light', css: await appStyles(['src/lib/editor']) }));
  await tab.evaluate(([json, live]: [unknown, boolean]) => { (window as any).__content = json; (window as any).__editable = live; }, [content, editable]);
  await tab.addScriptTag({ content: await bundleOf(BODY) });
  await tab.locator('.ProseMirror > *').first().waitFor({ state: 'attached' });
  return { context, tab };
}

const inCell = (type: string, text: string) => ({ type, content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] });
const eight = (names: string[]) => ({
  type: 'doc',
  content: [{ type: 'table', content: ['tableHeader', 'tableCell'].map((type) => ({ type: 'tableRow', content: names.map((name) => inCell(type, name)) })) }],
});

test('a table of eight columns scrolls by itself, in the live and the read-only document, and the page never moves sideways', async () => {
  const browser = await launch();
  try {
    const long = eight(['Programme', 'Responsible', 'Department', 'Milestones', 'Dependencies', 'Expenditure', 'Stakeholders', 'Commentary']);
    for (const width of [390, 1280]) for (const editable of [true, false]) {
      const where = `${width}, ${editable ? 'live' : 'read-only'}`;
      const { context, tab } = await body(browser, width, long, editable);
      const box = await tab.locator('table').evaluate((el: HTMLElement) => {
        const column = el.parentElement!.getBoundingClientRect();
        const own = el.getBoundingClientRect();
        el.scrollLeft = 10_000;
        const last = el.querySelector('tr')!.lastElementChild!.getBoundingClientRect();
        return {
          inside: own.left >= column.left - 0.5 && own.right <= column.right + 0.5, scrolls: el.scrollWidth - el.clientWidth, down: el.scrollHeight - el.clientHeight,
          end: last.right <= own.right + 1, page: document.documentElement.scrollWidth - window.innerWidth,
        };
      });
      assert.ok(box.inside, `${where}: the table keeps to its column (${JSON.stringify(box)})`);
      assert.ok(box.scrolls > 40, `${where}: it has more to show (${JSON.stringify(box)})`);
      assert.equal(box.end, true, `${where}: its last column can be reached (${JSON.stringify(box)})`);
      assert.ok(box.down <= 1, `${where}: it never scrolls up and down (${JSON.stringify(box)})`);
      assert.ok(box.page <= 0, `${where}: the page stays (${JSON.stringify(box)})`);
      await context.close();
    }
    // Twenty narrow columns: the least width that the editor writes on a table does not push the page.
    const many = await body(browser, 390, eight(Array.from({ length: 20 }, (_, i) => String(i))));
    const wide = await many.tab.locator('table').evaluate((el: HTMLElement) => ({ width: el.getBoundingClientRect().width, column: el.parentElement!.clientWidth, page: document.documentElement.scrollWidth - window.innerWidth }));
    assert.ok(wide.width <= wide.column + 0.5 && wide.page <= 0, `twenty columns (${JSON.stringify(wide)})`);
    await many.context.close();
    // Short columns take only their own room, so all eight show at once on a phone.
    const { context, tab } = await body(browser, 390, eight(['1', '2', '3', '4', '5', '6', '7', '8']));
    const short = await tab.locator('table').evaluate((el: HTMLElement) => ({ needed: el.scrollWidth, shown: el.clientWidth, page: document.documentElement.scrollWidth - window.innerWidth }));
    assert.ok(short.needed <= short.shown + 1 && short.page <= 0, `short columns fit (${JSON.stringify(short)})`);
    await context.close();
  } finally {
    await browser.close();
  }
});

test('on touch every box of a checklist is 44 px, and none covers the next', async () => {
  const browser = await launch();
  try {
    const item = (text: string) => ({ type: 'taskItem', attrs: { checked: false }, content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] });
    const { context, tab } = await body(browser, 390, { type: 'doc', content: [{ type: 'taskList', content: [item('One'), item('Two'), item('Three')] }] });
    const rows: Array<{ width: number; height: number; top: number; bottom: number; left: number; box: number; text: number; hit: boolean }> = await tab.locator('ul[data-type="taskList"] > li').evaluateAll((items: HTMLElement[]) => items.map((li) => {
      const label = li.querySelector('label')!;
      const area = label.getBoundingClientRect();
      const input = label.querySelector('input')!.getBoundingClientRect();
      const words = document.createRange();
      words.selectNodeContents(li.querySelector('p')!);
      const line = words.getBoundingClientRect();
      return {
        width: area.width, height: area.height, top: area.top, bottom: area.bottom, left: area.left, box: input.top + input.height / 2, text: line.top + line.height / 2,
        hit: label.contains(document.elementFromPoint(area.left + 4, area.top + 4)) && label.contains(document.elementFromPoint(area.right - 4, area.bottom - 4)),
      };
    }));
    assert.equal(rows.length, 3);
    for (const media of ['screen', 'print']) {
      await tab.emulateMedia({ media });
      assert.equal(await tab.locator('ul[data-type="taskList"]').evaluate((el: HTMLElement) => window.getComputedStyle(el.querySelector('li')!).listStyleType), 'none', `${media}: no bullet before a box`);
    }
    for (const [i, row] of rows.entries()) {
      assert.ok(row.width >= 44 - 0.5 && row.height >= 44 - 0.5 && row.left >= 0 && row.hit, `box ${i + 1} (${JSON.stringify(row)})`);
      assert.ok(Math.abs(row.box - row.text) <= 3, `box ${i + 1} stands on its line (${JSON.stringify(row)})`);
      if (i > 0) assert.ok(row.top >= rows[i - 1]!.bottom - 0.5, `box ${i + 1} is clear of the one above`);
    }
    await context.close();
  } finally {
    await browser.close();
  }
});

test('the arrow keys bring the chosen line of the mention list into view, with the shared chosen look', async () => {
  const browser = await launch();
  try {
    const tab = await browser.newPage({ reducedMotion: 'reduce', viewport: { width: 1280, height: 800 } });
    await show(tab, appHtml({ theme: 'light', css: await appStyles(['src/components/editor']) }));
    await tab.addScriptTag({ content: await bundleOf(`
import { createRef } from 'react';
import { createRoot } from 'react-dom/client';
import { NativeMentionPopup } from './src/components/editor/native-mention-popup';
const popup = createRef();
const items = Array.from({ length: 30 }, (_, i) => ({ ref: { resource_type: 'document', resource_id: 'd' + i }, group: 'Documents', label: 'Document ' + i, description: 'Engineering' }));
createRoot(document.getElementById('root')).render(<NativeMentionPopup ref={popup} items={items} command={() => {}} />);
document.addEventListener('keydown', (event) => popup.current.onKeyDown(event));`) });
    await tab.getByRole('option').first().waitFor();
    for (const [key, times, chosen] of [['ArrowDown', 22, 'Document 22'], ['ArrowUp', 21, 'Document 1']] as const) {
      for (let i = 0; i < times; i += 1) await tab.keyboard.press(key);
      const line = tab.locator('[role="option"][aria-selected="true"]');
      const seen = await line.evaluate(async (el: HTMLElement) => {
        // The menu item eases its background in; read it once the change has settled.
        await Promise.all(el.getAnimations().map((motion) => motion.finished));
        const own = el.getBoundingClientRect();
        const list = el.closest('[role="listbox"]')!.getBoundingClientRect();
        // 170: the chosen line is a whole-row fill (--bg-chosen), with no bar on its edge.
        const probe = document.createElement('div');
        probe.style.background = 'var(--bg-chosen)';
        el.parentElement!.appendChild(probe);
        const want = window.getComputedStyle(probe).backgroundColor;
        probe.remove();
        return { text: el.textContent, inside: own.top >= list.top - 0.5 && own.bottom <= list.bottom + 0.5, weight: window.getComputedStyle(el).fontWeight, bar: window.getComputedStyle(el, '::before').content, filled: window.getComputedStyle(el).backgroundColor === want && want !== 'rgba(0, 0, 0, 0)' };
      });
      assert.deepEqual(seen, { text: `${chosen}Engineering`, inside: true, weight: '600', bar: 'none', filled: true });
    }
    await tab.close();
  } finally {
    await browser.close();
  }
});

const DIALOGS = `
import { createRoot } from 'react-dom/client';
import { SWRConfig } from 'swr';
import { DocumentMoveDialog } from './src/components/documents/document-move-dialog';
import { DocumentPicker } from './src/components/documents/document-picker';
const scope = 'org:viewer:session:0';
createRoot(document.getElementById('root')).render(
  <SWRConfig value={{ shouldRetryOnError: false, revalidateOnFocus: false }}>
    {window.__dialog === 'move'
      ? (
        <DocumentMoveDialog
          documentId="doc1"
          scope={scope}
          currentDriveId="d1"
          currentFolderId="f1"
          onMoved={() => {}}
          onClose={() => {}}
        />
      )
      : <DocumentPicker sessionScope={scope} alreadyPicked={[]} onPick={() => {}} onClose={() => {}} max={1} />}
  </SWRConfig>);`;

test('a list that cannot load says so and tries again: explicit root on move tree failure with Retry, and documents to attach', async () => {
  const browser = await launch();
  try {
    const css = await appStyles(['src/components/documents']);
    const js = await bundleOf(DIALOGS);
    for (const dialog of ['move', 'pick']) {
      const tab = await browser.newPage({ reducedMotion: 'reduce', viewport: { width: 1280, height: 800 } });
      let fail = true;
      const moves: unknown[] = [];
      await tab.route('**/*', async (route: any) => {
        const request = route.request();
        const url = new URL(request.url());
        const send = (status: number, value: unknown) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(value) });
        if (url.pathname === '/dialog') return route.fulfill({ contentType: 'text/html', body: appHtml({ theme: 'light', css }) });
        if (url.pathname === '/api/drives') return send(200, { drives: [{ id: 'd1', name: 'Engineering', kind: 'open', role: 'edit', frozen: false, is_mine: false }] });
        if (url.pathname === '/api/drives/d1/tree') {
          if (fail) {
            return send(500, { error: 'Server error', code: 'INTERNAL' });
          }
          return send(200, {
            folders: [{ id: 'f1', name: 'Specs', parent_folder_id: null, position: 0 }],
            documents: [
              { id: 'doc1', title: 'Draft', kind: 'document', icon: null, folder_id: 'f1', parent_document_id: null, position: 0, updated_at: '2026-12-01T00:00:00Z' },
            ],
          });
        }
        if (url.pathname === '/api/documents/recent') return fail ? send(500, { error: 'Server error', code: 'INTERNAL' }) : send(200, { documents: [{ id: 'a', title: 'Alpha', icon: null }, { id: 'b', title: 'Beta', icon: null }] });
        if (url.pathname === '/api/documents/doc1/move') { moves.push(request.postDataJSON()); return send(200, {}); }
        return route.abort();
      });
      await tab.goto(`${ORIGIN}/dialog`);
      const claims = Buffer.from(JSON.stringify({ id: 'viewer', org_id: 'org', sid: 'session', jti: 'v1' })).toString('base64url');
      await tab.evaluate(([access, shown]: [string, string]) => {
        localStorage.setItem('deft-access-token', access);
        localStorage.setItem('deft-refresh-token', access);
        (window as any).__dialog = shown;
      }, [`header.${claims}.signature`, dialog]);
      await tab.addScriptTag({ content: js });
      const alert = tab.getByRole('alert');
      await alert.waitFor();
      if (dialog === 'move') {
        assert.match(await alert.innerText(), /folders and pages of this drive/);
        const moveBtn = tab.getByRole('button', { name: 'Move', exact: true });
        assert.equal(await moveBtn.isEnabled(), false, 'never silently promotes to root on tree failure');
        const placeBtn = tab.getByRole('button', { name: /^Place(?:: |$)/ });
        assert.equal(await placeBtn.isEnabled(), true, 'explicit Top of the drive can be chosen');
        await placeBtn.click();
        assert.deepEqual(await tab.getByRole('menuitemradio').allInnerTexts(), ['Top of the drive']);
        await tab.getByRole('menuitemradio', { name: 'Top of the drive' }).click();
        assert.equal(await moveBtn.isEnabled(), true, 'Move enables once Top of the drive is explicitly chosen');
        fail = false;
        await alert.getByRole('button', { name: 'Retry' }).click();
        await alert.waitFor({ state: 'detached' });
        await placeBtn.click();
        assert.deepEqual(await tab.getByRole('menuitemradio').allInnerTexts(), ['Top of the drive', 'Specs']);
        await tab.keyboard.press('Escape');
        const posted = tab.waitForRequest((req: any) => new URL(req.url()).pathname === '/api/documents/doc1/move' && req.method() === 'POST');
        await moveBtn.click();
        await posted;
        assert.deepEqual(moves, [{ drive_id: 'd1', folder_id: null, parent_document_id: null }]);
      } else {
        const again = alert.getByRole('button', { name: 'Try again' });
        assert.equal(await tab.getByRole('listbox').count(), 0, 'no empty list around the message');
        fail = false;
        await again.click();
        await alert.waitFor({ state: 'detached' });
        const list = tab.getByRole('listbox', { name: 'Documents' });
        await list.getByRole('option', { name: 'Alpha' }).click();
        const other = list.getByRole('option', { name: 'Beta' });
        assert.equal(await other.isDisabled(), true, 'one is the most here');
        assert.equal(await other.evaluate((el: HTMLElement) => window.getComputedStyle(el).opacity), '1', 'its name stays readable');
      }
      await tab.close();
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
      const tab = await browser.newPage({ reducedMotion: 'reduce', viewport: { width: 1280, height: 800 } });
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

test('a version of a sheet that comes without its values shows TODAY() as the date in the workspace', async () => {
  // A zone with another date than UTC, at any hour.
  const zone = new Date().getUTCHours() < 11 ? 'Pacific/Pago_Pago' : 'Pacific/Kiritimati';
  const date = () => new Date().toLocaleDateString('en-CA', { timeZone: zone });
  const browser = await launch();
  try {
    const tab = await browser.newPage({ reducedMotion: 'reduce', viewport: { width: 1000, height: 800 } });
    const sheet = {
      meta: { formatVersion: 1, frozenRows: 0, frozenCols: 0 }, rows: ['r000001'], cols: ['c000001'],
      colMeta: { c000001: { name: 'A', type: 'auto', width: 160 } }, cells: { 'r000001:c000001': '=TEXT(TODAY(),"YYYY-MM-DD")' },
    };
    const computed = { formatVersion: 1, computedAt: '2020-02-03T00:00:00Z', hasVolatile: false, values: {} };
    const version = { id: 'v1', kind: 'named', name: 'Kept', title: null, created_by: null, agent_user_id: null, created_at: '2026-12-01T10:00:00Z', size_bytes: 10 };
    await tab.route(`${ORIGIN}/api/**`, (route: any) => {
      const { pathname } = new URL(route.request().url());
      if (pathname.endsWith('/versions/v1')) return route.fulfill({ json: { version: { ...version, content_json: { format: 'sheet.v1', sheet } } } });
      if (pathname.endsWith('/versions')) return route.fulfill({ json: { versions: [version], next_before: null } });
      return route.fulfill({ json: { sheet: { snapshot: { ...sheet, cells: {} }, computed } } });
    });
    await show(tab, appHtml({ theme: 'light', css: await appStyles(['src/components/documents', 'src/components/sheets']) }));
    await tab.addScriptTag({ content: await bundleOf(`
import { createRoot } from 'react-dom/client';
import { DocumentHistoryPanel } from './src/components/documents/document-history-panel';
createRoot(document.getElementById('root')).render(<DocumentHistoryPanel documentId="d1" scope="s1" names={new Map()} isSpreadsheet timeZone=${JSON.stringify(zone)} />);`) });
    const before = date();
    await tab.getByRole('button', { name: 'View Kept' }).click();
    await tab.getByText(before).first().waitFor({ timeout: 5000 }).catch(() => {});
    const changes = await tab.getByRole('tabpanel').innerText();
    await tab.getByRole('tab', { name: 'Full text' }).click();
    const cell = tab.locator('[data-cell="0:0"]');
    await cell.waitFor();
    const shown = await cell.innerText();
    if (before !== date()) return; // midnight came in between
    assert.ok(changes.includes(before), changes);
    assert.equal(shown.trim(), before);
  } finally {
    await browser.close();
  }
});

const MOVE_HARNESS = `
import { useState } from 'react';
import { createRoot } from 'react-dom/client';
import useSWR, { SWRConfig } from 'swr';
import { DocumentMoveDialog } from './src/components/documents/document-move-dialog';
import { driveTreeListKey, drivesListKey, fetchScopedJson } from './src/components/documents/document-keys';
import { driveTreeKey, fetchJson } from './src/lib/drive-actions';

function TreeListeners({ scope, driveIds }) {
  return (
    <>
      {driveIds.map((id) => (
        <DriveWatcher key={id} scope={scope} driveId={id} />
      ))}
    </>
  );
}

function DriveWatcher({ scope, driveId }) {
  useSWR(driveTreeListKey(scope, driveId), fetchScopedJson);
  useSWR(driveTreeKey(driveId), fetchJson);
  return null;
}

function Harness() {
  const [cfg, setCfg] = useState(() => window.__moveCfg);
  const [open, setOpen] = useState(true);
  const [cache] = useState(() => new Map());
  window.__swrCache = cache;
  window.__drivesCacheKey = (scope) => drivesListKey(scope);
  window.__setMoveOpen = setOpen;
  window.__updateMoveCfg = (patch) => {
    setCfg((prev) => ({ ...prev, ...patch }));
  };
  window.__moveEvents = window.__moveEvents || { moved: [], closed: 0 };
  return (
    <SWRConfig
      value={{
        provider: () => cache,
        shouldRetryOnError: false,
        revalidateOnFocus: false,
        ...(cfg.dedupingInterval !== undefined ? { dedupingInterval: cfg.dedupingInterval } : {}),
      }}
    >
      {cfg.watchDrives ? <TreeListeners scope={cfg.scope} driveIds={cfg.watchDrives} /> : null}
      {open ? (
        <DocumentMoveDialog
          documentId={cfg.documentId}
          scope={cfg.scope}
          currentDriveId={cfg.currentDriveId}
          currentFolderId={cfg.currentFolderId ?? null}
          currentParentDocumentId={cfg.currentParentDocumentId ?? null}
          kind={cfg.kind ?? 'document'}
          paused={Boolean(cfg.paused)}
          onMoved={(linksWorkAgain) => {
            window.__moveEvents.moved.push(linksWorkAgain);
          }}
          onClose={() => {
            window.__moveEvents.closed += 1;
            setOpen(false);
          }}
        />
      ) : (
        <p data-testid="closed">Closed</p>
      )}
    </SWRConfig>
  );
}

createRoot(document.getElementById('root')).render(<Harness />);
`;

const MOVE_SCOPE = 'org:viewer:session:0';
const MOVE_TOKEN = `header.${Buffer.from(JSON.stringify({ id: 'viewer', org_id: 'org', sid: 'session', jti: 'v1' })).toString('base64url')}.signature`;

const MOVE_DRIVES = [
  { id: 'd1', name: 'Engineering', icon: null, kind: 'open', system_key: null, role: 'edit', default_role: 'edit', frozen: false, pinned: false, admin_listed: false, is_member: true, is_mine: false, owner_name: null },
  { id: 'd2', name: 'Archive', icon: null, kind: 'open', system_key: null, role: 'edit', default_role: 'edit', frozen: false, pinned: false, admin_listed: false, is_member: true, is_mine: false, owner_name: null },
];

const MOVE_D1_TREE = {
  folders: [
    { id: 'f-specs', parent_folder_id: null, name: 'Specs', position: 0 },
  ],
  documents: [
    { id: 'doc-launch', title: 'Launch', kind: 'document', icon: null, folder_id: 'f-specs', parent_document_id: null, position: 0, updated_at: '2026-12-01T00:00:00Z' },
    { id: 'doc-budget', title: 'Budget', kind: 'document', icon: null, folder_id: null, parent_document_id: 'doc-launch', position: 0, updated_at: '2026-12-01T00:00:00Z' },
    { id: 'doc-costs', title: 'Costs', kind: 'document', icon: null, folder_id: null, parent_document_id: 'doc-budget', position: 0, updated_at: '2026-12-01T00:00:00Z' },
    { id: 'doc-q1', title: 'Q1', kind: 'document', icon: null, folder_id: null, parent_document_id: 'doc-costs', position: 0, updated_at: '2026-12-01T00:00:00Z' },
    { id: 'doc-roadmap', title: 'Roadmap', kind: 'document', icon: null, folder_id: 'f-specs', parent_document_id: null, position: 1, updated_at: '2026-12-01T00:00:00Z' },
    { id: 'sheet-metrics', title: 'Metrics', kind: 'spreadsheet', icon: null, folder_id: 'f-specs', parent_document_id: null, position: 2, updated_at: '2026-12-01T00:00:00Z' },
  ],
};

const MOVE_D2_TREE = {
  folders: [
    { id: 'f-old', parent_folder_id: null, name: 'Old', position: 0 },
  ],
  documents: [
    { id: 'doc-summary', title: 'Summary', kind: 'document', icon: null, folder_id: 'f-old', parent_document_id: null, position: 0, updated_at: '2026-12-01T00:00:00Z' },
  ],
};

let moveBundleCache: { css: string; js: string } | null = null;
async function getMoveBundle(): Promise<{ css: string; js: string }> {
  if (moveBundleCache) {
    return moveBundleCache;
  }
  const css = await appStyles(['src/components/documents']);
  const js = await bundleOf(MOVE_HARNESS);
  moveBundleCache = { css, js };
  return moveBundleCache;
}

async function mountMoveDialog(
  browser: any,
  {
    width = 1280,
    cfg,
    onRoute,
  }: {
    width?: number;
    cfg: Record<string, unknown>;
    onRoute: (url: URL, method: string, request: any, send: (status: number, body: unknown) => Promise<void>) => Promise<boolean>;
  },
) {
  const { css, js } = await getMoveBundle();
  const isPhone = width < 768;
  const context = await browser.newContext({
    reducedMotion: 'reduce',
    viewport: isPhone ? { width, height: 844 } : { width, height: 800 },
    ...(isPhone ? { hasTouch: true, isMobile: true } : {}),
  });
  const tab = await context.newPage();
  tab.setDefaultTimeout(6000);
  const errors: string[] = [];
  tab.on('pageerror', (err: Error) => errors.push(err.message));

  await tab.route('**/*', async (route: any) => {
    const request = route.request();
    const url = new URL(request.url());
    const send = (status: number, body: unknown) => route.fulfill({
      status,
      contentType: 'application/json',
      body: JSON.stringify(body),
    });
    if (url.origin !== ORIGIN) {
      return route.abort();
    }
    if (url.pathname === '/move-dialog') {
      return route.fulfill({ contentType: 'text/html', body: appHtml({ theme: 'light', css }) });
    }
    if (url.pathname === '/api/auth/refresh' && request.method() === 'POST') {
      return send(200, { accessToken: MOVE_TOKEN, refreshToken: MOVE_TOKEN });
    }
    const handled = await onRoute(url, request.method(), request, send);
    if (!handled) {
      return route.abort();
    }
  });

  await tab.goto(`${ORIGIN}/move-dialog`);
  await tab.evaluate(([access, config]: [string, Record<string, unknown>]) => {
    localStorage.setItem('deft-access-token', access);
    localStorage.setItem('deft-refresh-token', access);
    (window as any).__moveCfg = config;
  }, [MOVE_TOKEN, { scope: MOVE_SCOPE, ...cfg }]);
  await tab.addScriptTag({ content: js });
  return { context, tab, errors };
}

test('Move dialog: preselects nested place, prunes subtree and sheets, switches drives cleanly, handles stale place, and fits desktop & phone', async () => {
  const browser = await launch();
  try {
    for (const width of [1280, 390]) {
      const moves: unknown[] = [];
      const { context, tab, errors } = await mountMoveDialog(browser, {
        width,
        cfg: {
          documentId: 'doc-budget',
          currentDriveId: 'd1',
          currentParentDocumentId: 'doc-launch',
        },
        onRoute: async (url, method, request, send) => {
          if (url.pathname === '/api/drives' && method === 'GET') {
            await send(200, { drives: MOVE_DRIVES });
            return true;
          }
          if (url.pathname === '/api/drives/d1/tree' && method === 'GET') {
            await send(200, MOVE_D1_TREE);
            return true;
          }
          if (url.pathname === '/api/drives/d2/tree' && method === 'GET') {
            await send(200, MOVE_D2_TREE);
            return true;
          }
          if (url.pathname === '/api/documents/doc-budget/move' && method === 'POST') {
            moves.push(request.postDataJSON());
            await send(200, { moved_ids: ['doc-budget', 'doc-costs', 'doc-q1'], links_work_again: false });
            return true;
          }
          return false;
        },
      });

      const dialog = tab.getByRole('dialog', { name: 'Move document' });
      const placeBtn = dialog.getByRole('button', { name: 'Place: Specs / Launch' });
      await placeBtn.waitFor();

      const moveBtn = dialog.getByRole('button', { name: 'Move', exact: true });
      assert.equal(await moveBtn.isEnabled(), false, `${width}: unchanged Move is disabled`);

      const layout = await dialog.evaluate((el: HTMLElement) => ({
        width: el.getBoundingClientRect().width,
        overflow: document.documentElement.scrollWidth - window.innerWidth,
      }));
      assert.ok(layout.overflow <= 0, `${width}: no horizontal overflow (${layout.overflow})`);
      if (width === 390) {
        assert.ok(layout.width <= 359, `phone dialog respects 16px gutters (${layout.width})`);
      }

      // Open Place menu and verify grouped options, check mark, subtree pruning, and sheet exclusion.
      await placeBtn.click();
      const items = tab.getByRole('menuitemradio');
      await items.first().waitFor();
      assert.deepEqual(
        await items.allInnerTexts(),
        ['Top of the drive', 'Specs', 'Specs / Launch', 'Specs / Roadmap'],
        `${width}: omits Budget, Costs, Q1, and Metrics sheet`,
      );
      assert.equal(
        await tab.getByRole('menuitemradio', { name: 'Specs / Launch' }).getAttribute('aria-checked'),
        'true',
        `${width}: current placement is checked`,
      );
      assert.equal(await tab.getByRole('group', { name: 'Folders' }).count(), 1, `${width}: Folders group`);
      assert.equal(await tab.getByRole('group', { name: 'Pages' }).count(), 1, `${width}: Pages group`);
      if (width === 390) {
        const heights: number[] = await items.evaluateAll((els: HTMLElement[]) => els.map((el) => el.getBoundingClientRect().height));
        for (const h of heights) {
          assert.ok(h >= 43.5, `phone sheet row meets 44px floor (${h})`);
        }
      }
      await tab.keyboard.press('Escape');

      // Switch to Archive: resets to visible Top of the drive and enables Move.
      await dialog.getByRole('button', { name: 'Drive: Engineering' }).click();
      await tab.getByRole('menuitemradio', { name: 'Archive', exact: true }).click();
      await dialog.getByRole('button', { name: 'Place: Top of the drive' }).waitFor();
      assert.equal(await moveBtn.isEnabled(), true, `${width}: cross-drive move to root is enabled`);

      // Switch back to Engineering: restores Specs / Launch and disables Move again.
      await dialog.getByRole('button', { name: 'Drive: Archive' }).click();
      await tab.getByRole('menuitemradio', { name: 'Engineering', exact: true }).click();
      await dialog.getByRole('button', { name: 'Place: Specs / Launch' }).waitFor();
      assert.equal(await moveBtn.isEnabled(), false, `${width}: returning restores unchanged placement`);

      // Choose Specs / Roadmap and submit.
      await dialog.getByRole('button', { name: 'Place: Specs / Launch' }).click();
      await tab.getByRole('menuitemradio', { name: 'Specs / Roadmap' }).click();
      assert.equal(await moveBtn.isEnabled(), true, `${width}: choosing new place enables Move`);
      await moveBtn.click();
      await tab.getByTestId('closed').waitFor();
      assert.deepEqual(moves, [{ drive_id: 'd1', folder_id: null, parent_document_id: 'doc-roadmap' }]);
      assert.deepEqual(errors, []);
      await context.close();
    }

    // Stale placement disables Move until the user picks a valid option.
    {
      const { context, tab, errors } = await mountMoveDialog(browser, {
        cfg: {
          documentId: 'doc-budget',
          currentDriveId: 'd1',
          currentParentDocumentId: 'doc-deleted-parent',
        },
        onRoute: async (url, method, _request, send) => {
          if (url.pathname === '/api/drives' && method === 'GET') {
            await send(200, { drives: MOVE_DRIVES });
            return true;
          }
          if (url.pathname === '/api/drives/d1/tree' && method === 'GET') {
            await send(200, MOVE_D1_TREE);
            return true;
          }
          return false;
        },
      });
      const dialog = tab.getByRole('dialog', { name: 'Move document' });
      await dialog.getByText(/no longer available/i).waitFor();
      const moveBtn = dialog.getByRole('button', { name: 'Move', exact: true });
      assert.equal(await moveBtn.isEnabled(), false, 'stale placement keeps Move disabled');
      await dialog.getByRole('button', { name: 'Place', exact: true }).click();
      await tab.getByRole('menuitemradio', { name: 'Specs', exact: true }).click();
      assert.equal(await moveBtn.isEnabled(), true, 'reselecting valid place enables Move');
      assert.deepEqual(errors, []);
      await context.close();
    }

    // Moving a spreadsheet hides the Pages group completely.
    {
      const { context, tab, errors } = await mountMoveDialog(browser, {
        cfg: {
          documentId: 'sheet-metrics',
          currentDriveId: 'd1',
          currentFolderId: 'f-specs',
          kind: 'spreadsheet',
        },
        onRoute: async (url, method, _request, send) => {
          if (url.pathname === '/api/drives' && method === 'GET') {
            await send(200, { drives: MOVE_DRIVES });
            return true;
          }
          if (url.pathname === '/api/drives/d1/tree' && method === 'GET') {
            await send(200, MOVE_D1_TREE);
            return true;
          }
          return false;
        },
      });
      const dialog = tab.getByRole('dialog', { name: 'Move document' });
      const placeBtn = dialog.getByRole('button', { name: 'Place: Specs' });
      await placeBtn.waitFor();
      assert.equal(await dialog.getByRole('button', { name: 'Move', exact: true }).isEnabled(), false);
      await placeBtn.click();
      assert.deepEqual(await tab.getByRole('menuitemradio').allInnerTexts(), ['Top of the drive', 'Specs']);
      assert.equal(await tab.getByRole('group', { name: 'Pages' }).count(), 0);
      assert.deepEqual(errors, []);
      await context.close();
    }
  } finally {
    await browser.close();
  }
});

test('Move dialog: 401/403/404 refusals show clear inline sentences and leave nothing to choose', async () => {
  const browser = await launch();
  try {
    // 1. Drives list 401/403/404 clears all pickers.
    for (const status of [401, 403, 404]) {
      const { context, tab, errors } = await mountMoveDialog(browser, {
        cfg: { documentId: 'doc-budget', currentDriveId: 'd1', currentParentDocumentId: 'doc-launch' },
        onRoute: async (url, method, _request, send) => {
          if (url.pathname === '/api/drives' && method === 'GET') {
            await send(status, { error: `Internal secret-${status}`, code: 'REFUSED' });
            return true;
          }
          return false;
        },
      });
      const dialog = tab.getByRole('dialog', { name: 'Move document' });
      const alert = dialog.getByRole('alert');
      await alert.waitFor();
      const alertText = await alert.innerText();
      assert.match(alertText, status === 401 ? /session expired/i : /don’t have access to your drives/i);
      assert.equal(alertText.includes(`secret-${status}`), false, 'does not leak raw error text');
      assert.equal(await dialog.getByRole('button', { name: /^Drive(?:: |$)/ }).count(), 0);
      assert.equal(await dialog.getByRole('button', { name: /^Place(?:: |$)/ }).count(), 0);
      assert.equal(await dialog.getByRole('button', { name: 'Move', exact: true }).isEnabled(), false);
      if (status === 401) {
        await tab.waitForFunction((scope: string) => {
          const key = (window as any).__drivesCacheKey(scope);
          return (window as any).__swrCache.get(key)?.data === undefined;
        }, MOVE_SCOPE);
      }
      assert.deepEqual(errors, []);
      await context.close();
    }

    // 2. Destination tree 401/403/404 clears BOTH Drive and Place pickers, clears cached drives on 401 without refetching, and revalidates drives on 403/404.
    for (const status of [401, 403, 404]) {
      let drivesRequests = 0;
      let holdNextDrives = false;
      let notifyNextDrivesStarted!: () => void;
      let releaseNextDrives!: () => void;
      const nextDrivesStarted = new Promise<void>((resolve) => {
        notifyNextDrivesStarted = resolve;
      });
      const nextDrivesGate = new Promise<void>((resolve) => {
        releaseNextDrives = resolve;
      });
      const { context, tab, errors } = await mountMoveDialog(browser, {
        cfg: {
          documentId: 'doc-budget',
          currentDriveId: 'd1',
          currentParentDocumentId: 'doc-launch',
          dedupingInterval: 0,
        },
        onRoute: async (url, method, _request, send) => {
          if (url.pathname === '/api/drives' && method === 'GET') {
            drivesRequests += 1;
            if (holdNextDrives) {
              notifyNextDrivesStarted();
              await nextDrivesGate;
              await send(401, { error: 'Session expired', code: 'UNAUTHORIZED' });
              return true;
            }
            await send(200, { drives: drivesRequests > 1 && status !== 401 ? [MOVE_DRIVES[1]] : MOVE_DRIVES });
            return true;
          }
          if (url.pathname === '/api/drives/d1/tree' && method === 'GET') {
            await send(status, { error: `Secret tree-${status}`, code: 'REFUSED' });
            return true;
          }
          return false;
        },
      });
      const dialog = tab.getByRole('dialog', { name: 'Move document' });
      const alert = dialog.getByRole('alert');
      await alert.waitFor();
      const alertText = await alert.innerText();
      assert.match(alertText, status === 401 ? /session expired/i : /don’t have access to this drive/i);
      assert.equal(alertText.includes(`tree-${status}`), false);
      assert.equal(await dialog.getByRole('button', { name: /^Drive(?:: |$)/ }).count(), 0, `${status}: Drive cleared`);
      assert.equal(await dialog.getByRole('button', { name: /^Place(?:: |$)/ }).count(), 0, `${status}: Place cleared`);
      assert.equal(await dialog.getByRole('button', { name: 'Move', exact: true }).isEnabled(), false);
      if (status === 401) {
        await tab.waitForFunction((scope: string) => {
          const key = (window as any).__drivesCacheKey(scope);
          return (window as any).__swrCache.get(key)?.data === undefined;
        }, MOVE_SCOPE);
        assert.equal(drivesRequests, 1, '401 clears cached drives without firing a redundant refetch');

        // Re-opening in the same session scope must not resurface stale cached drives while /api/drives is pending.
        holdNextDrives = true;
        await tab.evaluate(() => {
          (window as any).__setMoveOpen(false);
        });
        await tab.getByTestId('closed').waitFor();
        await tab.evaluate(() => {
          (window as any).__setMoveOpen(true);
        });
        await nextDrivesStarted;
        await dialog.getByRole('status', { name: 'Loading your drives' }).waitFor();
        assert.equal(await dialog.getByRole('button', { name: /^Drive(?:: |$)/ }).count(), 0, '401 reopen has no stale Drive picker');
        assert.equal(await dialog.getByRole('button', { name: /^Place(?:: |$)/ }).count(), 0, '401 reopen has no stale Place picker');
        assert.equal(await dialog.getByRole('button', { name: 'Move', exact: true }).isEnabled(), false);
        const reopenText = await dialog.innerText();
        assert.equal(reopenText.includes('Engineering'), false, '401 reopen never resurfaces stale cached drives');
        assert.equal(reopenText.includes('Archive'), false, '401 reopen never resurfaces stale cached drives');
        releaseNextDrives();
        await dialog.getByRole('alert').waitFor();
      } else {
        const deadline = Date.now() + 3000;
        while (Date.now() < deadline && drivesRequests < 2) {
          await new Promise((resolve) => setTimeout(resolve, 25));
        }
        assert.ok(drivesRequests >= 2, `${status}: revalidates drives list`);
      }
      assert.deepEqual(errors, []);
      await context.close();
    }

    // 3. POST /move 401/403/404 clears Drive and Place choices, disables Move, clears cached drives on 401 without refetching, and revalidates drives on 403/404.
    for (const status of [401, 403, 404]) {
      let drivesRequests = 0;
      let holdNextDrives = false;
      let notifyNextDrivesStarted!: () => void;
      let releaseNextDrives!: () => void;
      const nextDrivesStarted = new Promise<void>((resolve) => {
        notifyNextDrivesStarted = resolve;
      });
      const nextDrivesGate = new Promise<void>((resolve) => {
        releaseNextDrives = resolve;
      });
      const { context, tab, errors } = await mountMoveDialog(browser, {
        cfg: {
          documentId: 'doc-budget',
          currentDriveId: 'd1',
          currentParentDocumentId: 'doc-launch',
          dedupingInterval: 0,
        },
        onRoute: async (url, method, _request, send) => {
          if (url.pathname === '/api/drives' && method === 'GET') {
            drivesRequests += 1;
            if (holdNextDrives) {
              notifyNextDrivesStarted();
              await nextDrivesGate;
              await send(401, { error: 'Session expired', code: 'UNAUTHORIZED' });
              return true;
            }
            await send(200, { drives: MOVE_DRIVES });
            return true;
          }
          if (url.pathname === '/api/drives/d1/tree' && method === 'GET') {
            await send(200, MOVE_D1_TREE);
            return true;
          }
          if (url.pathname === '/api/documents/doc-budget/move' && method === 'POST') {
            await send(status, { error: `Raw move-${status}`, code: 'REFUSED' });
            return true;
          }
          return false;
        },
      });
      const dialog = tab.getByRole('dialog', { name: 'Move document' });
      await dialog.getByRole('button', { name: 'Place: Specs / Launch' }).click();
      await tab.getByRole('menuitemradio', { name: 'Specs / Roadmap' }).click();
      await dialog.getByRole('button', { name: 'Move', exact: true }).click();
      const alert = dialog.getByRole('alert');
      await alert.waitFor();
      const alertText = await alert.innerText();
      if (status === 401) {
        assert.match(alertText, /session expired/i);
      } else if (status === 403) {
        assert.match(alertText, /need edit access/i);
      } else {
        assert.match(alertText, /no longer available/i);
      }
      assert.equal(await dialog.getByRole('button', { name: /^Drive(?:: |$)/ }).count(), 0);
      assert.equal(await dialog.getByRole('button', { name: /^Place(?:: |$)/ }).count(), 0);
      assert.equal(await dialog.getByRole('button', { name: 'Move', exact: true }).isEnabled(), false);
      if (status === 401) {
        await tab.waitForFunction((scope: string) => {
          const key = (window as any).__drivesCacheKey(scope);
          return (window as any).__swrCache.get(key)?.data === undefined;
        }, MOVE_SCOPE);
        assert.equal(drivesRequests, 1, '401 on move clears cached drives without firing a redundant refetch');

        holdNextDrives = true;
        await tab.evaluate(() => {
          (window as any).__setMoveOpen(false);
        });
        await tab.getByTestId('closed').waitFor();
        await tab.evaluate(() => {
          (window as any).__setMoveOpen(true);
        });
        await nextDrivesStarted;
        await dialog.getByRole('status', { name: 'Loading your drives' }).waitFor();
        assert.equal(await dialog.getByRole('button', { name: /^Drive(?:: |$)/ }).count(), 0, '401 reopen has no stale Drive picker');
        assert.equal(await dialog.getByRole('button', { name: /^Place(?:: |$)/ }).count(), 0, '401 reopen has no stale Place picker');
        assert.equal(await dialog.getByRole('button', { name: 'Move', exact: true }).isEnabled(), false);
        const reopenText = await dialog.innerText();
        assert.equal(reopenText.includes('Engineering'), false, '401 reopen never resurfaces stale cached drives');
        assert.equal(reopenText.includes('Archive'), false, '401 reopen never resurfaces stale cached drives');
        releaseNextDrives();
        await dialog.getByRole('alert').waitFor();
      } else {
        const deadline = Date.now() + 3000;
        while (Date.now() < deadline && drivesRequests < 2) {
          await new Promise((resolve) => setTimeout(resolve, 25));
        }
        assert.ok(drivesRequests >= 2, `${status}: revalidates drives list`);
      }
      assert.deepEqual(errors, []);
      await context.close();
    }
  } finally {
    await browser.close();
  }
});

test('Move dialog: 409, FOLDER_NOT_IN_DRIVE, and PARENT_NOT_IN_DRIVE revalidate the tree and ask for a new place', async () => {
  const browser = await launch();
  try {
    const cases = [
      { status: 409, code: 'CONFLICT', target: 'Specs / Roadmap' },
      { status: 400, code: 'FOLDER_NOT_IN_DRIVE', target: 'Specs' },
      { status: 400, code: 'PARENT_NOT_IN_DRIVE', target: 'Specs / Roadmap' },
    ];
    for (const item of cases) {
      let treeLoads = 0;
      let conflictSent = false;
      const moves: unknown[] = [];
      const { context, tab, errors } = await mountMoveDialog(browser, {
        cfg: { documentId: 'doc-budget', currentDriveId: 'd1', currentParentDocumentId: 'doc-launch' },
        onRoute: async (url, method, request, send) => {
          if (url.pathname === '/api/drives' && method === 'GET') {
            await send(200, { drives: MOVE_DRIVES });
            return true;
          }
          if (url.pathname === '/api/drives/d1/tree' && method === 'GET') {
            treeLoads += 1;
            if (!conflictSent) {
              await send(200, MOVE_D1_TREE);
            } else {
              await send(200, {
                folders: [{ id: 'f-fresh', parent_folder_id: null, name: 'Fresh', position: 0 }],
                documents: [
                  { id: 'doc-launch', title: 'Launch', kind: 'document', icon: null, folder_id: null, parent_document_id: null, position: 0, updated_at: '2026-12-01T00:00:00Z' },
                  { id: 'doc-budget', title: 'Budget', kind: 'document', icon: null, folder_id: null, parent_document_id: 'doc-launch', position: 0, updated_at: '2026-12-01T00:00:00Z' },
                ],
              });
            }
            return true;
          }
          if (url.pathname === '/api/documents/doc-budget/move' && method === 'POST') {
            moves.push(request.postDataJSON());
            if (!conflictSent) {
              conflictSent = true;
              await send(item.status, { error: 'Place changed', code: item.code });
            } else {
              await send(200, { moved_ids: ['doc-budget'], links_work_again: false });
            }
            return true;
          }
          return false;
        },
      });

      const dialog = tab.getByRole('dialog', { name: 'Move document' });
      const placeBtn = dialog.getByRole('button', { name: 'Place: Specs / Launch' });
      await placeBtn.waitFor();
      assert.equal(treeLoads, 1);

      await placeBtn.click();
      await tab.getByRole('menuitemradio', { name: item.target, exact: true }).click();
      const reloaded = tab.waitForResponse((res: any) => new URL(res.url()).pathname === '/api/drives/d1/tree' && res.request().method() === 'GET');
      await dialog.getByRole('button', { name: 'Move', exact: true }).click();
      await reloaded;

      assert.ok(treeLoads >= 2, `${item.code}: tree revalidated via SWR mutate`);
      const alert = dialog.getByRole('alert');
      await alert.waitFor();
      assert.match(await alert.innerText(), /choose a new place/i, `${item.code}: asks user to choose a new place`);
      assert.equal(await dialog.getByRole('button', { name: 'Move', exact: true }).isEnabled(), false, `${item.code}: Move disabled until reselected`);

      const emptyPlace = dialog.getByRole('button', { name: 'Place', exact: true });
      await emptyPlace.waitFor();
      await emptyPlace.click();
      assert.deepEqual(
        await tab.getByRole('menuitemradio').allInnerTexts(),
        ['Top of the drive', 'Fresh', 'Launch'],
        `${item.code}: reloaded choices replace stale tree`,
      );
      await tab.getByRole('menuitemradio', { name: 'Fresh', exact: true }).click();
      assert.equal(await dialog.getByRole('button', { name: 'Move', exact: true }).isEnabled(), true);
      await dialog.getByRole('button', { name: 'Move', exact: true }).click();
      await tab.getByTestId('closed').waitFor();
      assert.deepEqual(moves[1], { drive_id: 'd1', folder_id: 'f-fresh', parent_document_id: null });
      assert.deepEqual(errors, []);
      await context.close();
    }
  } finally {
    await browser.close();
  }
});

test('Move dialog: paused workspaces block writes and 503 PAUSED shows the calmed paused sentence', async () => {
  const browser = await launch();
  try {
    // 1. paused=true disables Move even after picking a new place.
    {
      let movePosts = 0;
      const { context, tab, errors } = await mountMoveDialog(browser, {
        cfg: { documentId: 'doc-budget', currentDriveId: 'd1', currentParentDocumentId: 'doc-launch', paused: true },
        onRoute: async (url, method, _request, send) => {
          if (url.pathname === '/api/drives' && method === 'GET') {
            await send(200, { drives: MOVE_DRIVES });
            return true;
          }
          if (url.pathname === '/api/drives/d1/tree' && method === 'GET') {
            await send(200, MOVE_D1_TREE);
            return true;
          }
          if (url.pathname === '/api/documents/doc-budget/move' && method === 'POST') {
            movePosts += 1;
            await send(200, {});
            return true;
          }
          return false;
        },
      });
      const dialog = tab.getByRole('dialog', { name: 'Move document' });
      await dialog.getByText(/workspace is paused/i).waitFor();
      await dialog.getByRole('button', { name: 'Place: Specs / Launch' }).click();
      await tab.getByRole('menuitemradio', { name: 'Specs / Roadmap' }).click();
      assert.equal(await dialog.getByRole('button', { name: 'Move', exact: true }).isEnabled(), false);
      assert.equal(movePosts, 0);
      assert.deepEqual(errors, []);
      await context.close();
    }

    // 2. 503 PAUSED shows the calmed paused sentence and prevents further writes.
    {
      const { context, tab, errors } = await mountMoveDialog(browser, {
        cfg: { documentId: 'doc-budget', currentDriveId: 'd1', currentParentDocumentId: 'doc-launch', paused: false },
        onRoute: async (url, method, _request, send) => {
          if (url.pathname === '/api/drives' && method === 'GET') {
            await send(200, { drives: MOVE_DRIVES });
            return true;
          }
          if (url.pathname === '/api/drives/d1/tree' && method === 'GET') {
            await send(200, MOVE_D1_TREE);
            return true;
          }
          if (url.pathname === '/api/documents/doc-budget/move' && method === 'POST') {
            await send(503, { error: 'Operator maintenance message', code: 'PAUSED' });
            return true;
          }
          return false;
        },
      });
      const dialog = tab.getByRole('dialog', { name: 'Move document' });
      await dialog.getByRole('button', { name: 'Place: Specs / Launch' }).click();
      await tab.getByRole('menuitemradio', { name: 'Specs / Roadmap' }).click();
      await dialog.getByRole('button', { name: 'Move', exact: true }).click();
      const alert = dialog.getByRole('alert');
      await alert.waitFor();
      const text = await alert.innerText();
      assert.match(text, /this workspace is paused/i);
      assert.equal(text.includes('Operator maintenance'), false, 'calms raw operator wording');
      assert.equal(await dialog.getByRole('button', { name: 'Move', exact: true }).isEnabled(), false);
      await dialog.getByRole('button', { name: 'Place: Specs / Roadmap' }).click();
      await tab.getByRole('menuitemradio', { name: 'Top of the drive' }).click();
      assert.equal(await dialog.getByRole('button', { name: 'Move', exact: true }).isEnabled(), false, 'stays disabled after PAUSED');
      assert.deepEqual(errors, []);
      await context.close();
    }

    // 3. Tree GET 503 PAUSED shows the paused sentence, never offers explicit root or Retry, and keeps Move disabled.
    {
      let movePosts = 0;
      const { context, tab, errors } = await mountMoveDialog(browser, {
        cfg: { documentId: 'doc-budget', currentDriveId: 'd1', currentParentDocumentId: 'doc-launch', paused: false },
        onRoute: async (url, method, _request, send) => {
          if (url.pathname === '/api/drives' && method === 'GET') {
            await send(200, { drives: MOVE_DRIVES });
            return true;
          }
          if (url.pathname === '/api/drives/d1/tree' && method === 'GET') {
            await send(503, { error: 'Operator maintenance on tree', code: 'PAUSED' });
            return true;
          }
          if (url.pathname === '/api/documents/doc-budget/move' && method === 'POST') {
            movePosts += 1;
            await send(200, {});
            return true;
          }
          return false;
        },
      });
      const dialog = tab.getByRole('dialog', { name: 'Move document' });
      const alert = dialog.getByRole('alert');
      await alert.waitFor();
      const text = await alert.innerText();
      assert.match(text, /this workspace is paused/i);
      assert.equal(text.includes('Operator maintenance'), false);
      assert.equal(await dialog.getByRole('button', { name: /^Place(?:: |$)/ }).count(), 0, 'no explicit-root Place picker on tree 503 PAUSED');
      assert.equal(await dialog.getByRole('button', { name: 'Retry' }).count(), 0, 'no Retry button on tree 503 PAUSED');
      assert.equal(await dialog.getByRole('button', { name: 'Move', exact: true }).isEnabled(), false);
      assert.equal(movePosts, 0);
      assert.deepEqual(errors, []);
      await context.close();
    }

    // 4. Non-PAUSED 503 (DATABASE_UNAVAILABLE) on tree GET stays transient with Retry + explicit root, and on POST stays retryable.
    {
      let treeFail = true;
      let moveAttempt = 0;
      const { context, tab, errors } = await mountMoveDialog(browser, {
        cfg: { documentId: 'doc-budget', currentDriveId: 'd1', currentParentDocumentId: 'doc-launch', paused: false },
        onRoute: async (url, method, _request, send) => {
          if (url.pathname === '/api/drives' && method === 'GET') {
            await send(200, { drives: MOVE_DRIVES });
            return true;
          }
          if (url.pathname === '/api/drives/d1/tree' && method === 'GET') {
            if (treeFail) {
              await send(503, { error: 'Database unavailable', code: 'DATABASE_UNAVAILABLE' });
            } else {
              await send(200, MOVE_D1_TREE);
            }
            return true;
          }
          if (url.pathname === '/api/documents/doc-budget/move' && method === 'POST') {
            moveAttempt += 1;
            if (moveAttempt === 1) {
              await send(503, { error: 'Database unavailable', code: 'DATABASE_UNAVAILABLE' });
            } else {
              await send(200, { moved_ids: ['doc-budget'], links_work_again: false });
            }
            return true;
          }
          return false;
        },
      });
      const dialog = tab.getByRole('dialog', { name: 'Move document' });
      const alert = dialog.getByRole('alert');
      await alert.waitFor();
      assert.match(await alert.innerText(), /folders and pages of this drive/i, 'non-PAUSED 503 tree stays transient');
      const retryBtn = alert.getByRole('button', { name: 'Retry' });
      await retryBtn.waitFor();
      treeFail = false;
      await retryBtn.click();
      await alert.waitFor({ state: 'detached' });

      await dialog.getByRole('button', { name: 'Place: Specs / Launch' }).click();
      await tab.getByRole('menuitemradio', { name: 'Specs / Roadmap' }).click();
      const moveBtn = dialog.getByRole('button', { name: 'Move', exact: true });
      await moveBtn.click();
      const postAlert = dialog.getByRole('alert');
      await postAlert.waitFor();
      assert.match(await postAlert.innerText(), /Database unavailable/);
      assert.equal(await moveBtn.isEnabled(), true, 'non-PAUSED 503 POST does not lock Move as paused');
      await moveBtn.click();
      await tab.getByTestId('closed').waitFor();
      assert.equal(moveAttempt, 2);
      assert.deepEqual(errors, []);
      await context.close();
    }

    // 5. GET /api/drives 503 PAUSED shows the paused dialog, hides Drive/Place choices, omits Retry, and disables Move.
    {
      let treeGets = 0;
      let movePosts = 0;
      const { context, tab, errors } = await mountMoveDialog(browser, {
        cfg: { documentId: 'doc-budget', currentDriveId: 'd1', currentParentDocumentId: 'doc-launch', paused: false },
        onRoute: async (url, method, _request, send) => {
          if (url.pathname === '/api/drives' && method === 'GET') {
            await send(503, { error: 'Operator maintenance on drives', code: 'PAUSED' });
            return true;
          }
          if (url.pathname === '/api/drives/d1/tree' && method === 'GET') {
            treeGets += 1;
            await send(200, MOVE_D1_TREE);
            return true;
          }
          if (url.pathname === '/api/documents/doc-budget/move' && method === 'POST') {
            movePosts += 1;
            await send(200, {});
            return true;
          }
          return false;
        },
      });
      const dialog = tab.getByRole('dialog', { name: 'Move document' });
      const alert = dialog.getByRole('alert');
      await alert.waitFor();
      const text = await alert.innerText();
      assert.match(text, /this workspace is paused/i);
      assert.equal(text.includes('Operator maintenance'), false);
      assert.equal(await dialog.getByRole('button', { name: /^Drive(?:: |$)/ }).count(), 0, 'hides Drive picker on drives 503 PAUSED');
      assert.equal(await dialog.getByRole('button', { name: /^Place(?:: |$)/ }).count(), 0, 'hides Place picker on drives 503 PAUSED');
      assert.equal(await dialog.getByRole('button', { name: 'Retry' }).count(), 0, 'no Retry button on drives 503 PAUSED');
      assert.equal(await dialog.getByRole('button', { name: 'Move', exact: true }).isEnabled(), false);
      assert.equal(treeGets, 0);
      assert.equal(movePosts, 0);
      assert.deepEqual(errors, []);
      await context.close();
    }

    // 6. GET /api/drives 503 carrying PAUSED_READ_MESSAGE without code PAUSED stays transient and retryable.
    {
      let drivesFail = true;
      let movePosts = 0;
      const { context, tab, errors } = await mountMoveDialog(browser, {
        cfg: { documentId: 'doc-budget', currentDriveId: 'd1', currentParentDocumentId: 'doc-launch', paused: false },
        onRoute: async (url, method, _request, send) => {
          if (url.pathname === '/api/drives' && method === 'GET') {
            if (drivesFail) {
              await send(503, { error: PAUSED_READ_MESSAGE, code: 'DATABASE_UNAVAILABLE' });
            } else {
              await send(200, { drives: MOVE_DRIVES });
            }
            return true;
          }
          if (url.pathname === '/api/drives/d1/tree' && method === 'GET') {
            await send(200, MOVE_D1_TREE);
            return true;
          }
          if (url.pathname === '/api/documents/doc-budget/move' && method === 'POST') {
            movePosts += 1;
            await send(200, { moved_ids: ['doc-budget'], links_work_again: false });
            return true;
          }
          return false;
        },
      });
      const dialog = tab.getByRole('dialog', { name: 'Move document' });
      const alert = dialog.getByRole('alert');
      await alert.waitFor();
      const text = await alert.innerText();
      assert.match(text, /could not load your drives/i, 'message text alone without code PAUSED stays transient');
      assert.doesNotMatch(text, /this workspace is paused/i);
      const retryBtn = alert.getByRole('button', { name: 'Retry' });
      await retryBtn.waitFor();
      assert.equal(await dialog.getByRole('button', { name: 'Move', exact: true }).isEnabled(), false);

      drivesFail = false;
      await retryBtn.click();
      await alert.waitFor({ state: 'detached' });
      const placeBtn = dialog.getByRole('button', { name: 'Place: Specs / Launch' });
      await placeBtn.waitFor();
      await placeBtn.click();
      await tab.getByRole('menuitemradio', { name: 'Specs / Roadmap' }).click();
      const moveBtn = dialog.getByRole('button', { name: 'Move', exact: true });
      assert.equal(await moveBtn.isEnabled(), true, 'recovered drives list does not stay locked as paused');
      await moveBtn.click();
      await tab.getByTestId('closed').waitFor();
      assert.equal(movePosts, 1);
      assert.deepEqual(errors, []);
      await context.close();
    }
  } finally {
    await browser.close();
  }
});

test('Move dialog: ignores close and double-tap while in flight, preserves links_work_again, and refreshes both drives trees', async () => {
  const browser = await launch();
  try {
    let moveRequests = 0;
    let releaseMove!: () => void;
    let notifyMoveStarted!: () => void;
    const moveStarted = new Promise<void>((resolve) => {
      notifyMoveStarted = resolve;
    });
    const moveGate = new Promise<void>((resolve) => {
      releaseMove = resolve;
    });
    const treeFetches: string[] = [];

    const { context, tab, errors } = await mountMoveDialog(browser, {
      cfg: {
        documentId: 'doc-budget',
        currentDriveId: 'd1',
        currentParentDocumentId: 'doc-launch',
        watchDrives: ['d1', 'd2'],
      },
      onRoute: async (url, method, _request, send) => {
        if (url.pathname === '/api/drives' && method === 'GET') {
          await send(200, { drives: MOVE_DRIVES });
          return true;
        }
        if (url.pathname === '/api/drives/d1/tree' && method === 'GET') {
          treeFetches.push('d1');
          await send(200, MOVE_D1_TREE);
          return true;
        }
        if (url.pathname === '/api/drives/d2/tree' && method === 'GET') {
          treeFetches.push('d2');
          await send(200, MOVE_D2_TREE);
          return true;
        }
        if (url.pathname === '/api/documents/doc-budget/move' && method === 'POST') {
          moveRequests += 1;
          notifyMoveStarted();
          await moveGate;
          await send(200, { moved_ids: ['doc-budget'], links_work_again: true });
          return true;
        }
        return false;
      },
    });

    const dialog = tab.getByRole('dialog', { name: 'Move document' });
    await dialog.getByRole('button', { name: 'Place: Specs / Launch' }).waitFor();
    await dialog.getByRole('button', { name: 'Drive: Engineering' }).click();
    await tab.getByRole('menuitemradio', { name: 'Archive', exact: true }).click();
    await dialog.getByRole('button', { name: 'Place: Top of the drive' }).waitFor();

    const beforeRefresh = {
      d1: treeFetches.filter((id) => id === 'd1').length,
      d2: treeFetches.filter((id) => id === 'd2').length,
    };

    // Synchronous double-tap on Move before React re-renders: only one POST fires.
    await dialog.getByRole('button', { name: 'Move', exact: true }).evaluate((el: HTMLButtonElement) => {
      el.click();
      el.click();
    });
    await moveStarted;
    const movingBtn = dialog.getByRole('button', { name: 'Moving…' });
    await movingBtn.waitFor();
    assert.equal(await movingBtn.isEnabled(), false);
    assert.equal(await dialog.getByRole('button', { name: 'Cancel' }).isEnabled(), false);

    // Escape and backdrop click are ignored while in flight.
    await tab.keyboard.press('Escape');
    await tab.locator('.deft-scrim').click({ position: { x: 8, y: 8 }, force: true });
    assert.equal(await dialog.count(), 1, 'dialog stays open while move is in flight');
    assert.equal(moveRequests, 1, 'only one move request sent');

    releaseMove();
    await tab.getByTestId('closed').waitFor();
    const events = await tab.evaluate(() => (window as any).__moveEvents);
    assert.deepEqual(events, { moved: [true], closed: 1 });

    // Wait for both drives' scoped driveTreeListKey and sidebar driveTreeKey to revalidate.
    const deadline = Date.now() + 3000;
    while (
      Date.now() < deadline
      && (treeFetches.filter((id) => id === 'd1').length < beforeRefresh.d1 + 2
        || treeFetches.filter((id) => id === 'd2').length < beforeRefresh.d2 + 2)
    ) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.ok(treeFetches.filter((id) => id === 'd1').length >= beforeRefresh.d1 + 2, 'refreshes source drive scoped + sidebar keys');
    assert.ok(treeFetches.filter((id) => id === 'd2').length >= beforeRefresh.d2 + 2, 'refreshes target drive scoped + sidebar keys');
    assert.deepEqual(errors, []);
    await context.close();
  } finally {
    await browser.close();
  }
});

const DOC_PAGE_MOVE_HARNESS = `
import { createRoot } from 'react-dom/client';
import { SWRConfig } from 'swr';
import { AuthProvider } from './src/lib/auth-context';
import { DocumentPage } from './src/components/documents/document-page';

createRoot(document.getElementById('root')).render(
  <SWRConfig value={{ provider: () => new Map(), shouldRetryOnError: false, revalidateOnFocus: false }}>
    <AuthProvider>
      <DocumentPage documentId="doc-budget" />
    </AuthProvider>
  </SWRConfig>,
);
`;

test('DocumentPage caller: passes place + kind + paused to Move dialog, refreshes breadcrumb, and coexists with Present and Subpages', async () => {
  const browser = await launch();
  try {
    const css = await appStyles(['src/components/documents', 'src/components/controls']);
    const js = await bundleOf(DOC_PAGE_MOVE_HARNESS);
    let moved = false;
    const movePayloads: unknown[] = [];
    const context = await browser.newContext({ reducedMotion: 'reduce', viewport: { width: 1280, height: 800 } });
    const tab = await context.newPage();
    tab.setDefaultTimeout(6000);
    const errors: string[] = [];
    tab.on('pageerror', (err: Error) => errors.push(err.message));

    await tab.route('**/*', async (route: any) => {
      const request = route.request();
      const url = new URL(request.url());
      const send = (status: number, body: unknown) => route.fulfill({
        status,
        contentType: 'application/json',
        body: JSON.stringify(body),
      });
      if (url.origin !== ORIGIN) {
        return route.abort();
      }
      if (url.pathname === '/d/doc-budget') {
        return route.fulfill({ contentType: 'text/html', body: appHtml({ theme: 'light', css }) });
      }
      if (url.pathname === '/api/auth/me') {
        return send(200, {
          user: { id: 'viewer', name: 'Viewer', email: 'viewer@example.test', timezone: 'UTC', role: 'member' },
          org: { id: 'org', name: 'Org', slug: 'org' },
        });
      }
      if (url.pathname === '/api/documents/doc-budget' && request.method() === 'GET') {
        return send(200, {
          document: {
            id: 'doc-budget',
            kind: 'document',
            title: 'Budget',
            icon: null,
            drive: { id: 'd1', name: 'Engineering', kind: 'open' },
            folder_id: null,
            parent_document_id: moved ? 'doc-roadmap' : 'doc-launch',
            breadcrumb: [
              { type: 'drive', id: 'd1', title: 'Engineering' },
              { type: 'folder', id: 'f-specs', title: 'Specs' },
              { type: 'document', id: moved ? 'doc-roadmap' : 'doc-launch', title: moved ? 'Roadmap' : 'Launch' },
              { type: 'document', id: 'doc-budget', title: 'Budget' },
            ],
            role: 'edit',
            last_edited_by: null,
            last_edited_at: null,
            is_template: false,
            live: false,
            content_json: {
              type: 'doc',
              content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Budget plan' }] }],
            },
          },
        });
      }
      if (url.pathname === '/api/drives' && request.method() === 'GET') {
        return send(200, { drives: MOVE_DRIVES });
      }
      if (url.pathname === '/api/drives/d1/tree' && request.method() === 'GET') {
        return send(200, MOVE_D1_TREE);
      }
      if (url.pathname === '/api/documents/doc-budget/move' && request.method() === 'POST') {
        movePayloads.push(request.postDataJSON());
        moved = true;
        return send(200, { moved_ids: ['doc-budget'], links_work_again: true });
      }
      if (url.pathname === '/api/members') return send(200, []);
      if (url.pathname === '/api/documents/capabilities') return send(200, { import_export_enabled: false });
      if (url.pathname === '/api/documents/doc-budget/comments') return send(200, []);
      if (url.pathname === '/api/documents/doc-budget/suggestions') return send(200, { mine: [], others: [] });
      if (url.pathname === '/api/documents/doc-budget/knowledge') return send(200, { pages: [] });
      if (url.pathname === '/api/documents/doc-budget/mentioned-in') return send(200, { mentioned_in: [] });
      return route.abort();
    });

    await tab.goto(`${ORIGIN}/d/doc-budget`);
    await tab.evaluate((access: string) => {
      localStorage.setItem('deft-access-token', access);
      localStorage.setItem('deft-refresh-token', access);
    }, MOVE_TOKEN);
    await tab.addScriptTag({ content: js });

    await tab.getByRole('link', { name: 'Launch' }).waitFor();
    await tab.getByRole('button', { name: 'Subpages' }).waitFor();
    await tab.getByRole('button', { name: 'More actions' }).click();
    await tab.getByRole('menuitem', { name: 'Present' }).waitFor();
    await tab.getByRole('menuitem', { name: 'Move…' }).click();

    const dialog = tab.getByRole('dialog', { name: 'Move document' });
    const placeBtn = dialog.getByRole('button', { name: 'Place: Specs / Launch' });
    await placeBtn.waitFor();
    assert.equal(await dialog.getByRole('button', { name: 'Move', exact: true }).isEnabled(), false);

    await placeBtn.click();
    await tab.getByRole('menuitemradio', { name: 'Specs / Roadmap' }).click();
    await dialog.getByRole('button', { name: 'Move', exact: true }).click();
    await dialog.waitFor({ state: 'detached' });

    assert.deepEqual(movePayloads, [{ drive_id: 'd1', folder_id: null, parent_document_id: 'doc-roadmap' }]);
    await tab.getByRole('link', { name: 'Roadmap' }).waitFor();
    await tab.getByText(/Moved\. Its links for people outside work again\./).waitFor();
    assert.deepEqual(errors, []);
    await context.close();
  } finally {
    await browser.close();
  }
});

test('Move dialog: disables Move during pending Retry, follows live placement updates, and resets cleanly on session scope switch', async () => {
  const browser = await launch();
  try {
    // 1. Clicking Retry after choosing explicit Top of the drive disables Move while Retry is in flight.
    {
      let treeCalls = 0;
      let notifyRetryStarted!: () => void;
      let releaseRetry!: () => void;
      const retryStarted = new Promise<void>((resolve) => {
        notifyRetryStarted = resolve;
      });
      const retryGate = new Promise<void>((resolve) => {
        releaseRetry = resolve;
      });
      const { context, tab, errors } = await mountMoveDialog(browser, {
        cfg: { documentId: 'doc-budget', currentDriveId: 'd1', currentFolderId: 'f-specs' },
        onRoute: async (url, method, _request, send) => {
          if (url.pathname === '/api/drives' && method === 'GET') {
            await send(200, { drives: MOVE_DRIVES });
            return true;
          }
          if (url.pathname === '/api/drives/d1/tree' && method === 'GET') {
            treeCalls += 1;
            if (treeCalls === 1) {
              await send(500, { error: 'Temporary failure', code: 'INTERNAL' });
              return true;
            }
            notifyRetryStarted();
            await retryGate;
            await send(200, MOVE_D1_TREE);
            return true;
          }
          return false;
        },
      });
      const dialog = tab.getByRole('dialog', { name: 'Move document' });
      const alert = dialog.getByRole('alert');
      await alert.waitFor();
      const moveBtn = dialog.getByRole('button', { name: 'Move', exact: true });
      assert.equal(await moveBtn.isEnabled(), false);

      await dialog.getByRole('button', { name: 'Place', exact: true }).click();
      await tab.getByRole('menuitemradio', { name: 'Top of the drive' }).click();
      assert.equal(await moveBtn.isEnabled(), true, 'explicit root enables Move before Retry');

      await alert.getByRole('button', { name: 'Retry' }).click();
      await retryStarted;
      assert.equal(await moveBtn.isEnabled(), false, 'Move is disabled while Retry reload is in flight');
      assert.equal(await dialog.getByRole('button', { name: /^Drive(?:: |$)/ }).isEnabled(), false);
      assert.equal(await dialog.getByRole('button', { name: /^Place(?:: |$)/ }).isEnabled(), false);

      releaseRetry();
      await alert.waitFor({ state: 'detached' });
      assert.equal(await moveBtn.isEnabled(), true, 'Move re-enables once Retry settles');
      assert.deepEqual(errors, []);
      await context.close();
    }

    // 2. Live placement prop update while untouched follows live origin and never silently enables moving back to root.
    {
      const { context, tab, errors } = await mountMoveDialog(browser, {
        cfg: {
          documentId: 'doc-budget',
          currentDriveId: 'd1',
          currentFolderId: null,
          currentParentDocumentId: null,
        },
        onRoute: async (url, method, _request, send) => {
          if (url.pathname === '/api/drives' && method === 'GET') {
            await send(200, { drives: MOVE_DRIVES });
            return true;
          }
          if (url.pathname === '/api/drives/d1/tree' && method === 'GET') {
            await send(200, MOVE_D1_TREE);
            return true;
          }
          return false;
        },
      });
      const dialog = tab.getByRole('dialog', { name: 'Move document' });
      await dialog.getByRole('button', { name: 'Place: Top of the drive' }).waitFor();
      const moveBtn = dialog.getByRole('button', { name: 'Move', exact: true });
      assert.equal(await moveBtn.isEnabled(), false);

      // Another editor moves doc-budget into Specs while this dialog is open.
      await tab.evaluate(() => {
        (window as any).__updateMoveCfg({ currentFolderId: 'f-specs', currentParentDocumentId: null });
      });
      await dialog.getByRole('button', { name: 'Place: Specs' }).waitFor();
      assert.equal(await moveBtn.isEnabled(), false, 'live prop update keeps Move disabled instead of silently targeting root');

      // Explicit choice of Top of the drive now enables Move.
      await dialog.getByRole('button', { name: 'Place: Specs' }).click();
      await tab.getByRole('menuitemradio', { name: 'Top of the drive' }).click();
      assert.equal(await moveBtn.isEnabled(), true);
      assert.deepEqual(errors, []);
      await context.close();
    }

    // 3. Session scope change clears/resets choices immediately with zero stale data from prior session.
    {
      let activeSession: 'alice' | 'bob' = 'alice';
      const aliceDrive = { ...MOVE_DRIVES[0], id: 'd-alice', name: 'Alice Drive' };
      const bobDrive = { ...MOVE_DRIVES[0], id: 'd-bob', name: 'Bob Drive' };
      const { context, tab, errors } = await mountMoveDialog(browser, {
        cfg: {
          scope: 'org:alice:s1:0',
          documentId: 'doc-budget',
          currentDriveId: 'd-alice',
          currentFolderId: null,
        },
        onRoute: async (url, method, _request, send) => {
          if (url.pathname === '/api/drives' && method === 'GET') {
            await send(200, { drives: activeSession === 'alice' ? [aliceDrive] : [bobDrive] });
            return true;
          }
          if (url.pathname === '/api/drives/d-alice/tree' && method === 'GET') {
            await send(200, {
              folders: [{ id: 'f-alice', parent_folder_id: null, name: 'Alice Folder', position: 0 }],
              documents: [],
            });
            return true;
          }
          if (url.pathname === '/api/drives/d-bob/tree' && method === 'GET') {
            await send(200, {
              folders: [{ id: 'f-bob', parent_folder_id: null, name: 'Bob Folder', position: 0 }],
              documents: [],
            });
            return true;
          }
          return false;
        },
      });
      const dialog = tab.getByRole('dialog', { name: 'Move document' });
      await dialog.getByRole('button', { name: 'Drive: Alice Drive' }).waitFor();
      await dialog.getByRole('button', { name: 'Place: Top of the drive' }).click();
      await tab.getByRole('menuitemradio', { name: 'Alice Folder' }).click();
      assert.equal(await dialog.getByRole('button', { name: 'Move', exact: true }).isEnabled(), true);

      // Switch to Bob's session scope.
      activeSession = 'bob';
      await tab.evaluate(() => {
        (window as any).__updateMoveCfg({
          scope: 'org:bob:s2:0',
          currentDriveId: 'd-bob',
          currentFolderId: 'f-bob',
        });
      });
      await dialog.getByRole('button', { name: 'Drive: Bob Drive' }).waitFor();
      await dialog.getByRole('button', { name: 'Place: Bob Folder' }).waitFor();
      const bobText = await dialog.innerText();
      assert.equal(bobText.includes('Alice Drive'), false, 'zero stale drive from prior session');
      assert.equal(bobText.includes('Alice Folder'), false, 'zero stale folder from prior session');
      assert.equal(await dialog.getByRole('button', { name: 'Move', exact: true }).isEnabled(), false);

      // Clear session scope (signed out): leaves nothing selectable.
      await tab.evaluate(() => {
        (window as any).__updateMoveCfg({ scope: null });
      });
      await dialog.getByRole('status', { name: 'Loading your drives' }).waitFor();
      assert.equal(await dialog.getByRole('button', { name: /^Drive(?:: |$)/ }).count(), 0);
      assert.equal(await dialog.getByRole('button', { name: /^Place(?:: |$)/ }).count(), 0);
      assert.equal(await dialog.getByRole('button', { name: 'Move', exact: true }).isEnabled(), false);
      assert.deepEqual(errors, []);
      await context.close();
    }
  } finally {
    await browser.close();
  }
});

test('Move dialog: shows the chat-folder access notice when the chosen drive has a chat-linked folder and hides it otherwise', async () => {
  const browser = await launch();
  const chatNotice = 'A chat has a folder in this drive. Moving into or out of it changes who can open what is inside.';
  try {
    const emptyDrive = {
      ...MOVE_DRIVES[1],
      id: 'd3',
      name: 'Notes',
    };
    const drivesWithThird = [...MOVE_DRIVES, emptyDrive];
    const nestedD1Tree = {
      folders: [
        { id: 'f-specs', parent_folder_id: null, name: 'Specs', position: 0 },
        { id: 'f-chat', parent_folder_id: 'f-specs', name: 'Team chat', position: 0 },
      ],
      documents: [
        { id: 'doc-chat-page', title: 'Meeting notes', kind: 'document', icon: null, folder_id: 'f-chat', parent_document_id: null, position: 0, updated_at: '2026-12-01T00:00:00Z' },
        { id: 'doc-budget', title: 'Budget', kind: 'document', icon: null, folder_id: null, parent_document_id: null, position: 1, updated_at: '2026-12-01T00:00:00Z' },
      ],
    };

    for (const width of [1280, 390]) {
      const contentsCalls: string[] = [];
      const { context, tab, errors } = await mountMoveDialog(browser, {
        width,
        cfg: {
          documentId: 'doc-budget',
          currentDriveId: 'd1',
          currentFolderId: null,
          currentParentDocumentId: null,
        },
        onRoute: async (url, method, _request, send) => {
          if (url.pathname === '/api/drives' && method === 'GET') {
            await send(200, { drives: drivesWithThird });
            return true;
          }
          if (url.pathname === '/api/drives/d1/tree' && method === 'GET') {
            await send(200, nestedD1Tree);
            return true;
          }
          if (url.pathname === '/api/drives/d2/tree' && method === 'GET') {
            await send(200, MOVE_D2_TREE);
            return true;
          }
          if (url.pathname === '/api/drives/d3/tree' && method === 'GET') {
            await send(200, { folders: [], documents: [] });
            return true;
          }
          const contentsMatch = /^\/api\/doc-folders\/([^/]+)\/contents$/.exec(url.pathname);
          if (contentsMatch && method === 'GET') {
            const folderId = decodeURIComponent(contentsMatch[1]!);
            contentsCalls.push(folderId);
            await send(200, {
              contents: { folders: 0, documents: 1, files: 0 },
              chat_folders: {
                inside: folderId === 'f-chat' ? 1 : 0,
                in_drive: folderId === 'f-chat' || folderId === 'f-specs',
              },
            });
            return true;
          }
          return false;
        },
      });

      const dialog = tab.getByRole('dialog', { name: 'Move document' });
      const note = dialog.getByText(chatNotice, { exact: true });
      await note.waitFor();
      assert.deepEqual(contentsCalls, ['f-chat'], `${width}: probes a leaf folder once per drive`);

      const layout = await dialog.evaluate((el: HTMLElement) => ({
        width: el.getBoundingClientRect().width,
        overflow: document.documentElement.scrollWidth - window.innerWidth,
      }));
      assert.ok(layout.overflow <= 0, `${width}: notice causes no horizontal overflow (${layout.overflow})`);
      if (width === 390) {
        assert.ok(layout.width <= 359, `phone dialog keeps gutters with chat-folder notice (${layout.width})`);
      }

      // Choosing the chat folder, a page inside it, or Top of the drive keeps the notice visible without extra /contents calls.
      await dialog.getByRole('button', { name: 'Place: Top of the drive' }).click();
      await tab.getByRole('menuitemradio', { name: 'Specs / Team chat', exact: true }).click();
      assert.equal(await note.isVisible(), true, `${width}: visible when moving into a chat-linked folder`);

      await dialog.getByRole('button', { name: 'Place: Specs / Team chat' }).click();
      await tab.getByRole('menuitemradio', { name: 'Specs / Team chat / Meeting notes', exact: true }).click();
      assert.equal(await note.isVisible(), true, `${width}: visible when moving under a page inside a chat-linked folder`);

      await dialog.getByRole('button', { name: 'Place: Specs / Team chat / Meeting notes' }).click();
      await tab.getByRole('menuitemradio', { name: 'Top of the drive', exact: true }).click();
      assert.equal(await note.isVisible(), true, `${width}: visible when moving back out within the drive`);
      assert.deepEqual(contentsCalls, ['f-chat'], `${width}: changing Place within the same drive does not refetch /contents`);

      // Switching to a drive without chat folders hides the notice.
      const archiveContents = tab.waitForResponse((res: any) => (
        new URL(res.url()).pathname === '/api/doc-folders/f-old/contents' && res.status() === 200
      ));
      await dialog.getByRole('button', { name: 'Drive: Engineering' }).click();
      await tab.getByRole('menuitemradio', { name: 'Archive', exact: true }).click();
      await dialog.getByRole('button', { name: 'Place: Top of the drive' }).waitFor();
      await archiveContents;
      await note.waitFor({ state: 'detached' });
      assert.deepEqual(contentsCalls, ['f-chat', 'f-old']);

      // Switching to a drive with zero folders makes no /contents request and keeps the notice hidden.
      const notesTree = tab.waitForResponse((res: any) => (
        new URL(res.url()).pathname === '/api/drives/d3/tree' && res.status() === 200
      ));
      await dialog.getByRole('button', { name: 'Drive: Archive' }).click();
      await tab.getByRole('menuitemradio', { name: 'Notes', exact: true }).click();
      await notesTree;
      await dialog.getByRole('button', { name: 'Place: Top of the drive' }).waitFor();
      assert.equal(await note.count(), 0);
      assert.deepEqual(contentsCalls, ['f-chat', 'f-old']);

      // Switching back to Engineering shows the notice again.
      await dialog.getByRole('button', { name: 'Drive: Notes' }).click();
      await tab.getByRole('menuitemradio', { name: 'Engineering', exact: true }).click();
      await note.waitFor();
      assert.deepEqual(errors, []);
      await context.close();
    }

    // Advisory /contents failure keeps Move enabled and shows no error alert.
    {
      const moves: unknown[] = [];
      let notifyContentsFailed!: () => void;
      const contentsFailed = new Promise<void>((resolve) => {
        notifyContentsFailed = resolve;
      });
      const { context, tab, errors } = await mountMoveDialog(browser, {
        cfg: {
          documentId: 'doc-budget',
          currentDriveId: 'd1',
          currentFolderId: null,
        },
        onRoute: async (url, method, request, send) => {
          if (url.pathname === '/api/drives' && method === 'GET') {
            await send(200, { drives: MOVE_DRIVES });
            return true;
          }
          if (url.pathname === '/api/drives/d1/tree' && method === 'GET') {
            await send(200, MOVE_D1_TREE);
            return true;
          }
          if (url.pathname === '/api/doc-folders/f-specs/contents' && method === 'GET') {
            await send(500, { error: 'Temporary failure', code: 'INTERNAL' });
            notifyContentsFailed();
            return true;
          }
          if (url.pathname === '/api/documents/doc-budget/move' && method === 'POST') {
            moves.push(request.postDataJSON());
            await send(200, { moved_ids: ['doc-budget'], links_work_again: false });
            return true;
          }
          return false;
        },
      });

      const dialog = tab.getByRole('dialog', { name: 'Move document' });
      await contentsFailed;
      await dialog.getByRole('button', { name: 'Place: Top of the drive' }).click();
      await tab.getByRole('menuitemradio', { name: 'Specs', exact: true }).click();
      assert.equal(await dialog.getByText(chatNotice, { exact: true }).count(), 0);
      assert.equal(await dialog.getByRole('alert').count(), 0);
      const moveBtn = dialog.getByRole('button', { name: 'Move', exact: true });
      assert.equal(await moveBtn.isEnabled(), true);
      await moveBtn.click();
      await tab.getByTestId('closed').waitFor();
      assert.deepEqual(moves, [{ drive_id: 'd1', folder_id: 'f-specs', parent_document_id: null }]);
      assert.deepEqual(errors, []);
      await context.close();
    }
  } finally {
    await browser.close();
  }
});
