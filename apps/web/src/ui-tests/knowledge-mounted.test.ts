import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { appHtml, appStyles } from '../../test/mounted/app-styles';

// Knowledge and Skills (170) in a browser: what fits on a phone, where the graph's legend and totals stand, the graph
// by keyboard, and what the screen says when a request is refused. knowledge.test.tsx holds the marks and the words.
const web = fileURLToPath(new URL('../..', import.meta.url));
const require = createRequire(path.join(web, 'package.json'));
const { chromium } = require('playwright');
const { build } = require('esbuild');
const ORIGIN = 'http://127.0.0.1';

const HARNESS = `
import React from 'react';
import { createRoot } from 'react-dom/client';
import KnowledgePage from './src/app/(app)/knowledge/page';
import SkillsPage from './src/app/(app)/skills/page';
import SkillPage from './src/app/(app)/skills/[slug]/page';
import { KnowledgePanel } from './src/components/knowledge-panel';
const at = window.location.pathname;
window.__deftTestParams = { slug: at.split('/')[2] };
createRoot(document.getElementById('root')).render(<div style={{ height: '100vh', display: 'flex', flexDirection: 'column' }}>
  {at === '/knowledge' ? <KnowledgePage/> : at === '/panel' ? <KnowledgePanel spaceId="s1" onClose={() => {}}/> : at === '/skills' ? <SkillsPage/> : <SkillPage/>}
</div>);`;

const SOURCES = [
  'src/app/(app)/knowledge', 'src/app/(app)/skills', 'src/components/knowledge-panel.tsx', 'src/components/wiki-marks.tsx',
  'src/components/wiki-filters.tsx', 'src/components/page-header.tsx', 'src/components/segmented-tabs.tsx', 'src/components/overflow-menu.tsx',
  'src/components/confirm-dialog.tsx', 'src/components/native-mention-markdown.tsx',
];

let css = '';
let js = '';
let browser: any;
before(async () => {
  css = await appStyles(SOURCES);
  const result = await build({
    stdin: { resolveDir: web, loader: 'tsx', contents: HARNESS },
    bundle: true, write: false, platform: 'browser', format: 'iife', jsx: 'automatic',
    banner: { js: 'var process = { env: {} };' }, loader: { '.css': 'empty' },
    alias: {
      '@/lib/auth-context': path.join(web, 'test/mounted/deft-auth.tsx'),
      '@/lib/socket': path.join(web, 'test/mounted/deft-socket.ts'),
      'next/navigation': path.join(web, 'test/mounted/next-navigation.tsx'),
      '@': path.join(web, 'src'),
    },
    define: { 'process.env.NODE_ENV': '"test"', 'process.env.NEXT_PUBLIC_API_URL': JSON.stringify(ORIGIN) },
  });
  js = result.outputFiles[0].text;
  browser = await chromium.launch({ headless: true, ...(process.env.DEFT_TEST_BROWSER_EXECUTABLE ? { executablePath: process.env.DEFT_TEST_BROWSER_EXECUTABLE } : {}) });
});
after(async () => { await browser?.close(); });

const TYPES = ['decision', 'entity', 'concept', 'procedure', 'preference', 'resource', 'fact', 'fact'];
const PAGES = TYPES.map((type, i) => ({
  id: `w${i}`, type, scope: 'org', title: ['Pricing principles', 'Beacon architecture', 'Launch plan', 'How we ship', 'Plain words', 'Status board', 'Office days', 'Support hours'][i],
  slug: `page-${i}`, summary: 'What the team agreed and where it applies, in enough words to need a second line on a phone.',
  confidence: [0.92, 0.6, 1, 0.3, 0.9, 0.85, 0.79, 0.8][i], tags: [], version: 1, space_id: null, created_via: 'memory_extract',
  created_at: '2026-12-01T09:00:00Z', updated_at: '2026-12-12T09:00:00Z', link_count: 3,
}));
const DETAIL = { ...PAGES[1], content: 'The service keeps one queue.', linked_pages: [], backlinks: [], citations: [] };
const GRAPH = {
  mode: 'org', scope_label: 'Company',
  nodes: PAGES.slice(0, 3).map(({ id, slug, title, type, confidence }) => ({ id, slug, title, type, confidence })),
  edges: [{ source: 'w0', target: 'w1', context: null }, { source: 'w1', target: 'w2', context: null }],
};
const ENTRY = { id: 'e1', type: 'fact', title: 'The door code changes monthly', content: 'Ask at the desk.', metadata: {}, source_message_id: null, source_space_id: null, created_by: 'u', created_at: '2026-12-01T09:00:00Z', updated_at: '2026-12-01T09:00:00Z', author_name: 'Priya', author_avatar: null, slug: 'door' };
const SKILL = { id: 'k1', org_id: 'org-1', name: 'Release notes', slug: 'notes', description: 'Writes them.', icon: null, source: 'org', version: '1', agent_config: {}, project_config: {}, source_url: null, created_at: '2026-12-01T09:00:00Z' };

type Answer = { status?: number; body?: unknown; raw?: string; abort?: boolean };
type Answers = (method: string, url: URL) => Answer | undefined;

const usual: Answers = (method, url) => {
  const at = url.pathname;
  if (at === '/api/native-mentions/backlinks') return { body: { backlinks: [], limited: false } };
  if (method !== 'GET') return undefined;
  if (at === '/api/wiki') return { body: url.searchParams.get('type') === 'resource' ? { pages: [], total: 0 } : { pages: PAGES, total: PAGES.length } };
  if (at === '/api/wiki/graph') return { body: GRAPH };
  if (at.startsWith('/api/wiki/page-')) return { body: DETAIL };
  if (at === '/api/spaces') return { body: [{ id: 's1', name: 'general', type: 'public' }] };
  if (at === '/api/spaces/s1/knowledge') return { body: { entries: url.searchParams.get('type') === 'decision' ? [] : [ENTRY] } };
  if (at === '/api/skills') return { body: [{ ...SKILL, source: 'bundled' }] };
  if (at === '/api/skills/notes') return { body: SKILL };
  if (at.endsWith('/stats')) return { body: { installed_on_agents: 1, attached_to_projects: 0 } };
  return undefined;
};

async function open(t: any, route: string, { width = 1280, height = 900, touch = false, answers }: { width?: number; height?: number; touch?: boolean; answers?: Answers } = {}) {
  const context = await browser.newContext({ viewport: { width, height }, hasTouch: touch, isMobile: touch });
  t.after(() => context.close());
  const page = await context.newPage();
  page.setDefaultTimeout(8000);
  const errors: string[] = [];
  const calls: string[] = [];
  page.on('pageerror', (e: Error) => errors.push(e.message));
  await page.route('**/*', async (request: any) => {
    const url = new URL(request.request().url()), method = request.request().method();
    if (url.origin !== ORIGIN) return request.abort();
    if (url.pathname === '/bundle.js') return request.fulfill({ contentType: 'text/javascript', body: js });
    if (!url.pathname.startsWith('/api/')) return request.fulfill({ contentType: 'text/html', body: appHtml({ theme: 'light', css }).replace('</body>', '<script src="/bundle.js"></script></body>') });
    calls.push(`${method} ${url.pathname}`);
    const answer = answers?.(method, url) ?? usual(method, url) ?? { body: [] };
    if (answer.abort) return request.abort();
    return request.fulfill({ status: answer.status ?? 200, contentType: 'application/json', body: answer.raw ?? JSON.stringify(answer.body) });
  });
  await page.goto(`${ORIGIN}${route}`);
  return { page, errors, calls };
}
const box = async (locator: any) => (await locator.boundingBox())!;

for (const width of [390, 360]) test(`${width} px: search has its own line, the two filters share the next, and about five rows show`, async (t) => {
  const { page, errors } = await open(t, '/knowledge', { width, height: 844, touch: true });
  await page.getByText('Support hours').waitFor();
  const heading = await box(page.getByRole('heading', { name: 'Knowledge Wiki' }));
  const add = await box(page.getByRole('button', { name: 'New', exact: true }));
  assert.ok(add.y < heading.y + heading.height && add.y + add.height > heading.y, 'New shares the title line');
  const search = await box(page.getByRole('textbox', { name: 'Search wiki' }));
  const type = await box(page.getByRole('button', { name: /^Type:/ }));
  const scope = await box(page.getByRole('button', { name: /^Scope:/ }));
  assert.ok(search.y + search.height <= type.y + 1, 'the filters are under the search');
  assert.ok(Math.abs(type.y - scope.y) < 2, 'the two filters are on one line');
  assert.ok(scope.x + scope.width <= width, 'and fit');
  const rows = await page.locator('[data-wiki-row]').evaluateAll((found: Element[]) => found.map((row) => { const r = row.getBoundingClientRect(); return { top: r.top, height: r.height, words: (row as HTMLElement).innerText }; }));
  assert.equal(rows.length, PAGES.length);
  for (const row of rows) {
    assert.ok(row.height <= 92, `a row is a title and two lines at most (${row.height}px: ${row.words})`);
    assert.doesNotMatch(row.words, /Updated/);
  }
  assert.equal(await page.locator('[data-confidence-bar]:visible').count(), 0, 'no bar on a phone');
  // 116 px of the screen belong to the app's top bar and tab bar, which are not mounted here.
  const shown = rows.filter((row: { top: number; height: number }) => row.top + row.height <= 844 - 116).length;
  assert.ok(shown >= 4 && rows[4]!.top < 844 - 116, `about five rows in view: ${shown} whole, the fifth at ${rows[4]!.top}px`);
  // A decision's row keeps its state and its confidence in sight beside Reverse.
  const sure = await box(page.locator('[data-wiki-row]').first().getByText('92% confidence'));
  assert.ok(sure.x + sure.width <= width - 16, 'the confidence is not cut off');
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), 'no sideways scroll');
  // What stands above the list goes with it.
  const before = await box(page.getByRole('heading', { name: 'Knowledge Wiki' }));
  await page.locator('[data-wiki-row]').last().scrollIntoViewIfNeeded();
  const after = await box(page.getByRole('heading', { name: 'Knowledge Wiki' }));
  assert.ok(after.y < before.y - 100, 'the title scrolled away');
  assert.deepEqual(errors, []);
});

test('390 x 844: the graph, its totals and its legend all fit, nothing lies over the drawing, labels and lines can be read', async (t) => {
  const { page, errors } = await open(t, '/knowledge?view=graph', { width: 390, height: 844, touch: true });
  await page.locator('svg text').first().waitFor();
  assert.equal(await page.getByRole('textbox', { name: 'Search wiki' }).count(), 0, 'the page filters are for the Pages tab');
  const totals = await box(page.getByText(/3 pages · 2 connections/));
  const legend = await box(page.locator('[data-graph-legend]'));
  const drawing = await box(page.locator('[data-graph-drawing]'));
  assert.ok(totals.y + totals.height <= drawing.y + 1, 'the totals are above the drawing');
  assert.ok(legend.y >= drawing.y + drawing.height - 1, 'the legend is under it');
  assert.ok(legend.y + legend.height <= 844, 'and in view');
  assert.ok(drawing.height >= 200, `there is room to draw (${drawing.height}px)`);
  const read = await page.evaluate(() => ({
    labels: [...document.querySelectorAll('svg text')].map((el) => parseFloat(getComputedStyle(el).fontSize) * (el as SVGTextElement).getScreenCTM()!.a),
    stroke: getComputedStyle(document.querySelector('svg line')!).stroke,
    opacity: document.querySelector('svg line')!.getAttribute('stroke-opacity'),
    ground: getComputedStyle(document.querySelector('[data-graph-card]')!).backgroundColor,
  }));
  for (const size of read.labels) assert.ok(size >= 11, `a label is ${size}px`);
  const light = (colour: string) => colour.match(/[\d.]+/g)!.slice(0, 3).map(Number).map((v) => v / 255).map((v) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4)).reduce((sum, v, i) => sum + v * [0.2126, 0.7152, 0.0722][i]!, 0);
  const [low, high] = [light(read.stroke), light(read.ground)].sort((a, b) => a - b) as [number, number];
  assert.ok((high + 0.05) / (low + 0.05) >= 3 && Number(read.opacity) === 1, `lines are ${read.stroke} at ${read.opacity} on ${read.ground}`);
  assert.deepEqual(errors, []);
});

test('the graph by keyboard: each page has a name and a ring, and Enter opens it', async (t) => {
  const { page, errors } = await open(t, '/knowledge?view=graph');
  const node = page.getByRole('button', { name: 'Beacon architecture (Entity, 60% confidence)' });
  await node.waitFor();
  await page.getByRole('button', { name: 'Refresh' }).focus();
  for (let i = 0; i < 12 && !(await node.evaluate((el: Element) => el === document.activeElement)); i += 1) await page.keyboard.press('Tab');
  assert.ok(await node.evaluate((el: Element) => el === document.activeElement), 'Tab reaches it');
  assert.equal(await node.locator('[data-focus-ring]').evaluate((el: Element) => getComputedStyle(el).opacity), '1');
  await page.keyboard.press('Enter');
  await page.getByRole('heading', { level: 1, name: 'Beacon architecture' }).waitFor();
  assert.deepEqual(errors, []);
});

test('Skills: a tab with nothing in it says 0', async (t) => {
  const { page } = await open(t, '/skills');
  await page.getByText('Release notes').waitFor();
  assert.equal(await page.getByRole('tab', { name: /Marketplace/ }).innerText().then((words: string) => words.replace(/\s+/g, ' ')), 'Marketplace 0');
});

test('a filter with no match says so and clears; "Create First Page" is only for an empty wiki', async (t) => {
  const { page, errors } = await open(t, '/knowledge');
  await page.getByText('Support hours').waitFor();
  await page.getByRole('button', { name: /^Type:/ }).click();
  await page.getByRole('menu').getByText('Resources').click();
  await page.getByText('No pages match these filters').waitFor();
  assert.equal(await page.getByRole('button', { name: 'Create First Page' }).count(), 0);
  await page.getByRole('button', { name: 'Clear filters' }).click();
  await page.getByText('Support hours').waitFor();
  assert.deepEqual(errors, []);
});

test('reading a page: 16 on 26, a column of about 640 px, no box round it, one quiet line under the title', async (t) => {
  const { page, errors } = await open(t, '/knowledge?slug=page-1');
  const body = page.locator('[data-wiki-body]');
  await body.getByText('The service keeps one queue.').waitFor();
  const read = await body.evaluate((el: Element) => { const s = getComputedStyle(el.querySelector('p')!.parentElement!); const own = getComputedStyle(el); return { size: s.fontSize, leading: s.lineHeight, width: el.getBoundingClientRect().width, border: own.borderTopWidth, shadow: own.boxShadow }; });
  assert.deepEqual([read.size, read.leading, read.border, read.shadow], ['16px', '26px', '0px', 'none']);
  assert.ok(read.width <= 640, `${read.width}px`);
  const title = await box(page.getByRole('heading', { level: 1 }));
  const meta = await box(page.locator('[data-wiki-meta]'));
  assert.ok(meta.y >= title.y + title.height - 1, 'the facts are under the title');
  assert.ok(meta.height <= 30, `on one line (${meta.height}px)`);
  assert.deepEqual(errors, []);
});

test('a refused delete says so beside the button and the page stays', async (t) => {
  const { page } = await open(t, '/knowledge?slug=page-1', { answers: (method) => (method === 'DELETE' ? { status: 403, body: { error: 'No', code: 'FORBIDDEN' } } : undefined) });
  await page.getByRole('button', { name: 'Delete' }).click();
  await page.getByRole('button', { name: 'Delete' }).last().click();
  await page.getByRole('alert').filter({ hasText: 'This page could not be deleted.' }).waitFor();
  assert.ok(await page.getByRole('heading', { level: 1, name: 'Beacon architecture' }).isVisible());
});

test('Ask: Enter asks only when the button could, the answer closes, and channels that did not load say so', async (t) => {
  let channelsUp = false;
  const { page, calls, errors } = await open(t, '/knowledge', {
    answers: (method, url) => (method === 'POST' && url.pathname === '/api/wiki/ask'
      ? { body: { answer: 'One queue.', mode: 'answered', model: null, sources: [] } }
      : url.pathname === '/api/spaces' && !channelsUp ? { status: 500, body: { error: 'x', code: 'X' } } : undefined),
  });
  const ask = page.getByRole('textbox', { name: 'Ask what the workspace knows' });
  await ask.fill('How many queues?');
  await page.getByRole('combobox', { name: 'Ask from' }).selectOption('channel');
  await page.getByText('Channels could not be loaded.').waitFor();
  assert.equal(await page.getByText('No channels').count(), 0);
  await ask.press('Enter');
  assert.ok(!calls.includes('POST /api/wiki/ask'), 'no channel, no question');
  channelsUp = true;
  await page.getByRole('button', { name: 'Retry' }).click();
  await page.getByRole('combobox', { name: 'Channel to ask about' }).locator('option', { hasText: 'general' }).waitFor({ state: 'attached' });
  await ask.press('Enter');
  await page.getByText('One queue.').waitFor();
  await page.getByRole('button', { name: 'Close answer' }).click();
  assert.equal(await page.getByText('One queue.').count(), 0);
  assert.deepEqual(errors, []);
});

test('the channel panel: a row leaves only when the server agreed, and nothing stays on "Saving"', async (t) => {
  const { page, errors } = await open(t, '/panel', {
    answers: (method) => (method === 'DELETE' ? { status: 500, body: { error: 'x', code: 'X' } } : method === 'POST' || method === 'PATCH' ? { abort: true } : undefined),
  });
  await page.getByText(ENTRY.title).click();
  await page.getByRole('button', { name: 'Delete' }).click();
  await page.getByRole('alert').filter({ hasText: 'The entry could not be deleted.' }).waitFor();
  assert.ok(await page.getByText(ENTRY.title).isVisible(), 'the row is still there');
  await page.getByRole('button', { name: 'Edit' }).click();
  await page.getByRole('button', { name: 'Save' }).click();
  await page.getByText('The entry could not be saved. Your edit is still open.').waitFor();
  assert.ok(await page.getByRole('button', { name: 'Save' }).isEnabled());
  await page.getByRole('button', { name: 'Add entry' }).click();
  await page.getByRole('textbox', { name: 'Title' }).first().fill('A new one');
  await page.getByRole('button', { name: 'Add', exact: true }).click();
  await page.getByText('The entry could not be added. What you wrote is still here.').waitFor();
  assert.ok(await page.getByRole('button', { name: 'Add', exact: true }).isEnabled());
  await page.getByRole('button', { name: 'Decisions' }).click();
  await page.getByText('No pages match these filters').waitFor();
  await page.getByRole('button', { name: 'Clear filters' }).click();
  await page.getByText(ENTRY.title).waitFor();
  assert.deepEqual(errors, []);
});

test('Skills: a fork that fails says so by its button; a skill opens without its numbers; a refused delete stands by Delete', async (t) => {
  const list = await open(t, '/skills', { answers: (method) => (method === 'POST' ? { abort: true } : undefined) });
  await list.page.getByRole('button', { name: 'Fork' }).click();
  await list.page.locator('[data-skill-card]').getByRole('alert').filter({ hasText: 'Fork failed' }).waitFor();
  assert.ok(await list.page.getByRole('button', { name: 'Fork' }).isEnabled());
  assert.deepEqual(list.errors, []);

  const one = await open(t, '/skills/notes', {
    answers: (method, url) => (url.pathname.endsWith('/stats') ? { raw: 'not json' } : method === 'DELETE' || method === 'PATCH' ? { abort: true } : undefined),
  });
  await one.page.getByRole('heading', { level: 1, name: 'Release notes' }).waitFor();
  assert.equal(await one.page.getByText('Could not load').count(), 2);
  await one.page.getByRole('button', { name: 'Save' }).click();
  await one.page.getByRole('alert').filter({ hasText: 'Failed to save' }).waitFor();
  assert.ok(await one.page.getByRole('button', { name: 'Save' }).isEnabled());
  const remove = one.page.getByRole('button', { name: 'Delete' });
  await remove.click();
  await one.page.getByRole('dialog').getByRole('button', { name: 'Delete' }).click();
  const refused = one.page.getByRole('alert').filter({ hasText: 'This skill could not be deleted.' });
  await refused.waitFor();
  assert.ok(Math.abs((await box(refused)).y - (await box(remove)).y) < 90, 'beside the button that was pressed');
  assert.deepEqual(one.errors, []);
});
