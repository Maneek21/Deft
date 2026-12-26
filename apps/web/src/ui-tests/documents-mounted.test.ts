// Layout checks measure where overlays and screens come to rest, so these pages ask for reduced motion (motion 170).
import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { appHtml, appStyles } from '../../test/mounted/app-styles';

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
      ? <DocumentMoveDialog documentId="doc1" scope={scope} currentDriveId="d1" onMoved={() => {}} onClose={() => {}} />
      : <DocumentPicker sessionScope={scope} alreadyPicked={[]} onPick={() => {}} onClose={() => {}} max={1} />}
  </SWRConfig>);`;

test('a list that cannot load says so and tries again: the folders of a drive, with the top still open to a move, and the documents to attach', async () => {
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
        if (url.pathname === '/api/drives/d1/tree') return fail ? send(500, { error: 'Server error', code: 'INTERNAL' }) : send(200, { folders: [{ id: 'f1', name: 'Specs', parent_folder_id: null }], documents: [] });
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
      const again = alert.getByRole('button', { name: 'Try again' });
      if (dialog === 'move') {
        assert.match(await alert.innerText(), /load the folders of this drive/);
        assert.equal(await tab.getByRole('button', { name: 'Move', exact: true }).isEnabled(), true);
      } else {
        assert.equal(await tab.getByRole('listbox').count(), 0, 'no empty list around the message');
      }
      fail = false;
      await again.click();
      await alert.waitFor({ state: 'detached' });
      if (dialog === 'move') {
        assert.equal(await tab.getByRole('button', { name: /^Folder/ }).isEnabled(), true, 'the folders can be chosen');
        await tab.getByRole('button', { name: 'Move', exact: true }).click();
        for (let i = 0; i < 50 && moves.length === 0; i += 1) await tab.waitForTimeout(50);
        assert.deepEqual(moves, [{ drive_id: 'd1', folder_id: null, parent_document_id: null }]);
      } else {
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
