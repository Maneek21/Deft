import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { appHtml, appStyles } from '../../test/mounted/app-styles';
import { takes44 } from '../../test/mounted/tap-area';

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
import KnowledgeGraph from './src/app/(app)/knowledge/graph';
import { usePathname } from 'next/navigation';
import { CopyByHand } from './src/components/copy-by-hand';
import { copyOrShow } from './src/lib/copy-text';
window.__copy = copyOrShow;
const at = window.location.pathname;
// The graph by itself, keeping what it was asked to open: the page would leave the graph at the first press.
function GraphAlone() {
  const [data, setData] = React.useState(null);
  React.useEffect(() => { fetch('/api/wiki/graph').then((r) => r.json()).then(setData); }, []);
  return data && <KnowledgeGraph nodes={data.nodes} edges={data.edges} onNodeClick={(slug) => { (window.__opened ||= []).push(slug); }}/>;
}
window.__deftTestParams = { slug: at.split('/')[2] };
// The stand-in's useParams does not re-render by itself; a navigation here does, as it does in the app.
function SkillRoute() { usePathname(); return <SkillPage/>; }
createRoot(document.getElementById('root')).render(<div style={{ height: '100vh', display: 'flex', flexDirection: 'column' }}>
  {at === '/graph' ? <GraphAlone/> : at === '/knowledge' ? <KnowledgePage/> : at === '/panel' ? <KnowledgePanel spaceId="s1" onClose={() => {}}/> : at === '/skills' ? <SkillsPage/> : <SkillRoute/>}
  <CopyByHand/>
</div>);`;

const SOURCES = [
  'src/app/(app)/knowledge', 'src/app/(app)/skills', 'src/components/knowledge-panel.tsx', 'src/components/wiki-marks.tsx',
  'src/components/wiki-filters.tsx', 'src/components/page-header.tsx', 'src/components/segmented-tabs.tsx', 'src/components/overflow-menu.tsx',
  'src/components/confirm-dialog.tsx', 'src/components/native-mention-markdown.tsx', 'src/lib/app-experience-knowledge-citation.tsx',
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
  created_at: '2026-12-01T09:00:00Z', updated_at: new Date(Date.now() - 2 * 24 * 60 * 60 * 1000).toISOString(), link_count: 3,
}));
const DETAIL = { ...PAGES[1], content: 'The service keeps one queue.', linked_pages: [], backlinks: [], citations: [] };
const GRAPH = {
  mode: 'org', scope_label: 'Company',
  nodes: PAGES.slice(0, 3).map(({ id, slug, title, type, confidence }) => ({ id, slug, title, type, confidence })),
  edges: [{ source: 'w0', target: 'w1', context: null }, { source: 'w1', target: 'w2', context: null }],
};
const ENTRY = { id: 'e1', type: 'fact', title: 'The door code changes monthly', content: 'Ask at the desk.', metadata: {}, source_message_id: null, source_space_id: null, created_by: 'u', created_at: '2026-12-01T09:00:00Z', updated_at: '2026-12-01T09:00:00Z', author_name: 'Priya', author_avatar: null, slug: 'door' };
const SKILL = { id: 'k1', org_id: 'org-1', name: 'Release notes', slug: 'notes', description: 'Writes them.', icon: null, source: 'org', version: '1', agent_config: {}, project_config: {}, source_url: null, created_at: '2026-12-01T09:00:00Z' };

type Answer = { status?: number; body?: unknown; raw?: string; abort?: boolean; wait?: Promise<unknown> };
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

async function open(t: any, route: string, { width = 1280, height = 900, touch = false, theme = 'light', answers }: { width?: number; height?: number; touch?: boolean; theme?: 'light' | 'dark'; answers?: Answers } = {}) {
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
    if (!url.pathname.startsWith('/api/')) return request.fulfill({ contentType: 'text/html', body: appHtml({ theme, css }).replace('</body>', '<script src="/bundle.js"></script></body>') });
    calls.push(`${method} ${url.pathname}`);
    const answer = answers?.(method, url) ?? usual(method, url) ?? { body: [] };
    await answer.wait;
    if (answer.abort) return request.abort();
    return request.fulfill({ status: answer.status ?? 200, contentType: 'application/json', body: answer.raw ?? JSON.stringify(answer.body) });
  });
  await page.goto(`${ORIGIN}${route}`);
  return { page, errors, calls };
}
const box = async (locator: any) => (await locator.boundingBox())!;

/**
 * Opens the form for a new page. A dialog takes the cursor with the first frame after it opened, which can be late on a
 * busy computer: words typed before it would go on at its Close button.
 */
const newPage = async (page: any) => {
  await page.getByRole('button', { name: 'New', exact: true }).click();
  await page.getByRole('dialog').locator(':focus').waitFor();
};

for (const width of [390, 360]) test(`${width} px: search has its own line, the two filters share the next, and about five rows show`, async (t) => {
  const { page, errors } = await open(t, '/knowledge?view=pages', { width, height: 844, touch: true });
  await page.getByText('Support hours').waitFor();
  const heading = await box(page.getByRole('heading', { name: 'Knowledge', exact: true }));
  const add = await box(page.getByRole('button', { name: 'New', exact: true }));
  assert.ok(add.y < heading.y + heading.height && add.y + add.height > heading.y, 'New shares the title line');
  const search = await box(page.getByRole('textbox', { name: 'Search Knowledge', exact: true }));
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
  const before = await box(page.getByRole('heading', { name: 'Knowledge', exact: true }));
  await page.locator('[data-wiki-row]').last().scrollIntoViewIfNeeded();
  const after = await box(page.getByRole('heading', { name: 'Knowledge', exact: true }));
  assert.ok(after.y < before.y - 100, 'the title scrolled away');
  assert.deepEqual(errors, []);
});

test('390 x 844: the graph, its totals and its legend all fit, nothing lies over the drawing, labels and lines can be read', async (t) => {
  const { page, errors } = await open(t, '/knowledge?view=graph', { width: 390, height: 844, touch: true });
  await page.locator('svg text').first().waitFor();
  assert.equal(await page.getByRole('textbox', { name: 'Search Knowledge', exact: true }).count(), 0, 'the page filters are for the Pages tab');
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

// A channel map on a phone with the company-memory note over it (Q23 with piece 18's map): a channel name long enough to
// put the select on a row of its own, two linked pages from it, none from outside.
async function openNotedChannelMap(t: any, height: number, lines = true) {
  const channel = { id: 's-long', name: 'customer-success-escalations-europe', type: 'public' };
  const from = (i: number) => ({ id: `c${i}`, slug: `c-${i}`, title: `Channel page ${i}`, type: 'concept', confidence: 0.9, scope: 'space', space_id: channel.id, origin_space_id: channel.id });
  const { page, errors } = await open(t, `/knowledge?view=graph&space=${channel.id}&include_org=false`, {
    width: 390, height, touch: true,
    answers: (method, url) => {
      if (method !== 'GET') return undefined;
      if (url.pathname === '/api/spaces') return { body: [channel] };
      if (url.pathname === '/api/wiki/graph') {
        return { body: { mode: 'space', scope_label: channel.name, space_id: channel.id, include_org: url.searchParams.get('include_org') !== 'false',
          nodes: [from(0), from(1)], edges: lines ? [{ source: 'c0', target: 'c1', context: null }] : [] } };
      }
      return undefined;
    },
  });
  await page.locator('svg text').first().waitFor();
  await page.getByRole('button', { name: 'Include company memory' }).click();
  await page.locator('[data-graph-company-note]').waitFor();
  await page.locator('svg text').first().waitFor();
  const select = await box(page.getByRole('combobox', { name: 'Channel for the graph' }));
  const pills = await box(page.getByRole('button', { name: 'Channel', exact: true }));
  assert.ok(select.y >= pills.y + pills.height - 1, 'the channel select has a row of its own');
  // How far anything on the page is scrolled, the window included.
  const scrolled = () => page.evaluate(() => window.scrollY + [...document.querySelectorAll('*')].reduce((sum, el) => sum + el.scrollTop, 0));
  const zoom = () => page.locator('[data-graph-drawing] svg > g').first().getAttribute('transform');
  // The last legend chip, whole, inside the card and on the screen; the drawing still has its room.
  const legendInView = async (how: string) => {
    const chip = await box(page.locator('[data-graph-legend]').getByText('Dashed ring: low confidence'));
    const card = await box(page.locator('[data-graph-card]'));
    assert.ok(chip.y + chip.height <= card.y + card.height + 0.5, `${how}: the last legend chip is inside the card (${chip.y + chip.height} > ${card.y + card.height})`);
    assert.ok(chip.y >= -0.5 && chip.y + chip.height <= height + 0.5, `${how}: and on the screen (${chip.y}..${chip.y + chip.height} of ${height})`);
    assert.ok((await box(page.locator('[data-graph-drawing]'))).height >= 200, `${how}: the drawing keeps 200 px`);
  };
  return { page, errors, scrolled, zoom, legendInView };
}

// A finger swipe, as the browser gets one from a touch screen: touch down, move up in steps, lift.
async function swipe(page: any, from: { x: number; y: number }, up: number) {
  const cdp = await page.context().newCDPSession(page);
  const at = (y: number) => [{ x: Math.round(from.x), y: Math.round(y), id: 1 }];
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: at(from.y) });
  for (let i = 1; i <= 12; i += 1) {
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: at(from.y - (up * i) / 12) });
    await page.waitForTimeout(16);
  }
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await page.waitForTimeout(300);
}

test('390 x 844: with the company-memory note over a channel map, the whole legend can still be reached', async (t) => {
  const { page, errors, scrolled, zoom, legendInView } = await openNotedChannelMap(t, 844);
  // A wheel on the drawing is the drawing's own zoom: it scrolls nothing around it.
  const drawn = await box(page.locator('[data-graph-drawing]'));
  const before = await zoom();
  await page.mouse.move(drawn.x + drawn.width / 2, drawn.y + Math.min(drawn.height / 2, 60));
  await page.mouse.wheel(0, 200);
  await page.waitForTimeout(150);
  assert.equal(await scrolled(), 0, 'a wheel on the drawing scrolls nothing');
  assert.notEqual(await zoom(), before, 'it zooms the drawing');
  // A wheel with the legend under the pointer (never on the drawing, whose drags pan it).
  const legend = await box(page.locator('[data-graph-legend]'));
  await page.mouse.move(legend.x + legend.width / 2, Math.min(legend.y + 4, 840));
  await page.mouse.wheel(0, 600);
  await page.waitForTimeout(200);
  await legendInView('844, wheel on the legend');
  assert.deepEqual(errors, []);
});

// 640 is the brief's short phone; 616 is about an iPhone's Safari (664 px) less the app's 48 px bar, which this harness has not.
for (const height of [640, 616]) test(`390 x ${height}: on a short phone a wheel or a swipe from the note brings the whole legend up; a swipe on the drawing pans it`, async (t) => {
  const { page, errors, scrolled, zoom, legendInView } = await openNotedChannelMap(t, height);
  // A swipe on the drawing, away from its pages, pans the drawing and scrolls nothing.
  const drawn = await box(page.locator('[data-graph-drawing]'));
  const before = await zoom();
  await swipe(page, { x: drawn.x + 16, y: drawn.y + 16 }, 60);
  assert.equal(await scrolled(), 0, 'a swipe on the drawing scrolls nothing');
  assert.notEqual(await zoom(), before, 'it pans the drawing');
  // A wheel that starts on the note, outside the drawing.
  const note = await box(page.locator('[data-graph-company-note]'));
  await page.mouse.move(note.x + note.width / 2, note.y + note.height / 2);
  await page.mouse.wheel(0, 800);
  await page.waitForTimeout(200);
  await legendInView(`${height}, wheel on the note`);
  // Back to the top, then a finger swipe that starts on the note.
  await page.evaluate(() => { window.scrollTo(0, 0); for (const el of document.querySelectorAll('*')) el.scrollTop = 0; });
  await page.waitForTimeout(100);
  const again = await box(page.locator('[data-graph-company-note]'));
  await swipe(page, { x: again.x + again.width / 2, y: again.y + again.height / 2 }, 500);
  await legendInView(`${height}, swipe from the note`);
  assert.deepEqual(errors, []);
});

test('390 x 844: on a tall phone the company map still fills the screen and nothing scrolls', async (t) => {
  const { page, errors } = await open(t, '/knowledge?view=graph', { width: 390, height: 844, touch: true });
  await page.locator('svg text').first().waitFor();
  const card = await box(page.locator('[data-graph-card]'));
  const drawing = await box(page.locator('[data-graph-drawing]'));
  // The card reaches the bottom of the tab panel (its 16 px padding below it), so the drawing takes the room there is.
  assert.ok(card.y + card.height >= 844 - 16 - 1 && card.y + card.height <= 844 + 0.5, `the card ends at ${card.y + card.height}px`);
  assert.ok(drawing.height > 200, `the drawing fills (${drawing.height}px)`);
  assert.equal(await page.evaluate(() => window.scrollY + [...document.querySelectorAll('*')].reduce((sum, el) => sum + el.scrollTop, 0)), 0);
  assert.ok(await page.evaluate(() => [...document.querySelectorAll('*')].every((el) => el.scrollHeight <= el.clientHeight + 1 || getComputedStyle(el).overflowY === 'hidden' || getComputedStyle(el).overflowY === 'visible')), 'nothing has more to scroll');
  assert.deepEqual(errors, []);
});

test('390 x 616: a channel map with no lines yet, under its notice and the note, still lets the legend be reached', async (t) => {
  const { page, errors, legendInView } = await openNotedChannelMap(t, 616, false);
  const note = await box(page.locator('[data-graph-company-note]'));
  await swipe(page, { x: note.x + note.width / 2, y: note.y + note.height / 2 }, 500);
  await legendInView('616 with no lines, swipe from the note');
  // And back up, with a swipe that starts on the legend.
  const legend = await box(page.locator('[data-graph-legend]'));
  await swipe(page, { x: legend.x + legend.width / 2, y: legend.y + 6 }, -500);
  assert.ok((await box(page.locator('[data-graph-company-note]'))).y >= 0, 'the note is back in view');
  assert.deepEqual(errors, []);
});

test('the graph by keyboard: each page has a name and a ring, and Enter opens it beside the map', async (t) => {
  const { page, errors } = await open(t, '/knowledge?view=graph');
  const node = page.getByRole('button', { name: 'Beacon architecture (Entity, 60% confidence)' });
  await node.waitFor();
  await page.getByRole('button', { name: 'Refresh' }).focus();
  for (let i = 0; i < 12 && !(await node.evaluate((el: Element) => el === document.activeElement)); i += 1) await page.keyboard.press('Tab');
  assert.ok(await node.evaluate((el: Element) => el === document.activeElement), 'Tab reaches it');
  assert.equal(await node.locator('[data-focus-ring]').evaluate((el: Element) => getComputedStyle(el).opacity), '1');
  await page.keyboard.press('Enter');
  await page.locator('aside[data-map-panel]').getByRole('heading', { level: 2, name: 'Beacon architecture' }).waitFor();
  assert.deepEqual(errors, []);
});

test('Skills: a tab with nothing in it says 0', async (t) => {
  const { page } = await open(t, '/skills');
  await page.getByText('Release notes').waitFor();
  assert.equal(await page.getByRole('tab', { name: /Marketplace/ }).innerText().then((words: string) => words.replace(/\s+/g, ' ')), 'Marketplace 0');
});

test('a filter with no match says so and clears; "Create First Page" is only for an empty wiki', async (t) => {
  const { page, errors } = await open(t, '/knowledge?view=pages');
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

test('Ask: a picture from another site in the answer is a link, asked for once it is pressed; a page shows its own picture', async (t) => {
  const { page, errors } = await open(t, '/knowledge?view=pages', {
    answers: (method, url) => (method === 'POST' && url.pathname === '/api/wiki/ask'
      ? { body: { answer: 'One queue ![a queue](https://evil.test/1.png). See [the page](https://pages.test/).', mode: 'answered', model: null, sources: [] } }
      : url.pathname.startsWith('/api/wiki/page-') ? { body: { ...DETAIL, content: 'Page ![drawing](https://people.test/1.png)' } } : undefined),
  });
  const outside: string[] = [];
  page.context().on('request', (request: any) => { if (new URL(request.url()).origin !== ORIGIN) outside.push(request.url()); });
  await page.context().route('https://evil.test/**', (route: any) => route.fulfill({ contentType: 'text/plain', body: '' }));
  const ask = page.getByRole('textbox', { name: 'Ask what the workspace knows' });
  await ask.fill('How many queues?');
  await ask.press('Enter');
  await page.getByText('One queue').waitFor();
  assert.equal(await page.locator('img[src*="evil.test"]').count(), 0);
  const link = page.getByRole('link', { name: '[Image] a queue' });
  assert.deepEqual([await link.getAttribute('href'), await link.getAttribute('target'), await link.getAttribute('rel')], ['https://evil.test/1.png', '_blank', 'noopener noreferrer']);
  assert.equal(await page.getByRole('link', { name: 'the page' }).getAttribute('target'), null, 'any other link stays in the tab');
  assert.equal(await link.evaluate((element: Element) => getComputedStyle(element).textDecorationLine), 'underline', 'it looks like a link');
  await link.hover();
  await link.focus();
  assert.equal(outside.length, 0, 'no other site is asked');
  const [opened] = await Promise.all([page.context().waitForEvent('page'), page.keyboard.press('Enter')]);
  await opened.waitForLoadState();
  assert.deepEqual(outside.filter((url) => !url.endsWith('/favicon.ico')), ['https://evil.test/1.png']);
  await opened.close();
  await page.getByText('Beacon architecture').first().click();
  await page.locator('img[src="https://people.test/1.png"]').waitFor({ state: 'attached' });
  assert.deepEqual(errors, []);
});

test('Ask: Enter asks only when the button could, the answer closes, and channels that did not load say so', async (t) => {
  let channelsUp = false;
  const { page, calls, errors } = await open(t, '/knowledge?view=pages', {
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
  const deletes = () => page.evaluate(() => (window as any).__deftApiCalls?.filter((call: any) => call.method === 'DELETE').length ?? 0);
  const asked = page.getByRole('dialog', { name: 'Delete this entry?' });
  await page.getByRole('button', { name: 'Delete' }).click();
  await asked.getByText(`"${ENTRY.title}" will be deleted for everyone in this chat. This cannot be undone.`).waitFor();
  await asked.getByRole('button', { name: 'Cancel' }).click();
  await asked.waitFor({ state: 'detached' });
  assert.equal(await deletes(), 0, 'nothing is deleted before the answer');
  await page.getByRole('button', { name: 'Delete' }).click();
  await asked.getByRole('button', { name: 'Delete entry' }).click();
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

test('the channel panel: an entry that is being deleted is not deleted twice', async (t) => {
  let release = () => {};
  const held = new Promise<void>((resolve) => { release = resolve; });
  const { page, calls } = await open(t, '/panel', { answers: (method) => (method === 'DELETE' ? { wait: held, body: {} } : undefined) });
  await page.getByText(ENTRY.title).click();
  const asked = page.getByRole('dialog', { name: 'Delete this entry?' });
  await page.getByRole('button', { name: 'Delete' }).click();
  await asked.getByRole('button', { name: 'Delete entry' }).click();
  await asked.waitFor({ state: 'detached' });
  await page.getByRole('button', { name: 'Delete' }).click();
  await page.waitForTimeout(200);
  assert.equal(await asked.count(), 0);
  release();
  await page.waitForTimeout(200);
  assert.equal(calls.filter((call: string) => call.startsWith('DELETE ')).length, 1);
  assert.equal(await page.getByRole('alert').filter({ hasText: 'could not be deleted' }).count(), 0);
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
  const refused = one.page.getByRole('alert').filter({ hasText: 'Check your connection and try again.' });
  await refused.waitFor();
  assert.ok(Math.abs((await box(refused)).y - (await box(remove)).y) < 90, 'beside the button that was pressed');
  assert.deepEqual(one.errors, []);
});

const gate = () => { let open!: () => void; const wait = new Promise<void>((resolve) => { open = resolve; }); return { wait, open }; };
const listOf = (pages: unknown[]): Answers => (method, url) => (method === 'GET' && url.pathname === '/api/wiki' && url.searchParams.get('type') !== 'resource' ? { body: { pages, total: pages.length } } : undefined);

for (const width of [390, 360]) test(`${width} px: Reverse and Re-activate have their own column, and a decision with no summary shows its state and confidence`, async (t) => {
  const bare = { ...PAGES[0], summary: null, created_via: 'manual' };
  const reversed = { ...bare, id: 'w9', slug: 'page-9', title: 'Weekly release train', confidence: 1, tags: ['reversed'] };
  const { page, errors } = await open(t, '/knowledge?view=pages', { width, height: 844, touch: true, answers: listOf([bare, reversed]) });
  await page.getByText('Weekly release train').waitFor();
  for (const [index, state, action] of [[0, 'Active', 'Reverse'], [1, 'Reversed', 'Re-activate']] as const) {
    const row = page.locator('[data-wiki-row]').nth(index);
    const button = await box(row.getByRole('button', { name: action, exact: true }));
    const facts = await box(row.locator('[data-wiki-facts]'));
    assert.ok(facts.x + facts.width <= button.x + 0.5, `${action} does not lie on the facts (${facts.x + facts.width} > ${button.x})`);
    assert.ok(button.width >= 44 && Math.round(button.height) === 32, `a slim button: ${button.width}x${button.height}`);
    assert.ok(await takes44(row.getByRole('button', { name: action, exact: true })), 'and is 44 px to press');
    const sure = await box(row.getByText(/% confidence$/));
    assert.ok(sure.x + sure.width <= facts.x + facts.width + 0.5, 'the confidence is whole');
    const chip = await box(row.locator('span:visible', { hasText: new RegExp(`^${state}$`) }).first());
    assert.ok(chip.x + chip.width <= button.x + 0.5, 'the state is in sight');
  }
  assert.deepEqual(errors, []);
});

for (const width of [390, 1280]) test(`${width} px: a decision is reversed by its tag alone, and the button offers what is left to do`, async (t) => {
  const unsure = { ...PAGES[0], id: 'w8', title: 'Pallets on Mondays', confidence: 0.2, tags: ['infra'] };
  const untagged = { ...unsure, id: 'w9', title: 'Two keys per shift', confidence: 0.4, tags: null };
  const reversed = { ...unsure, id: 'w10', title: 'Weekly release train', confidence: 1, tags: ['reversed'] };
  const sent: string[] = [];
  const answers: Answers = (method, url) => {
    if (method !== 'PATCH' || !url.pathname.startsWith('/api/decisions/')) return listOf([unsure, untagged, reversed])(method, url);
    sent.push(url.pathname);
    return { body: { confidence: 0.2, tags: ['infra', 'reversed'] } };
  };
  const { page, errors } = await open(t, '/knowledge?view=pages', { width, height: 844, answers });
  await page.getByText('Weekly release train').waitFor();
  const shows = async (index: number, state: string, action: string, sure: string) => {
    const row = page.locator('[data-wiki-row]').nth(index);
    await row.getByRole('button', { name: action, exact: true }).waitFor();
    await row.locator('span:visible', { hasText: new RegExp(`^${state}$`) }).first().waitFor();
    await row.getByText(`${sure} confidence`).waitFor();
    assert.equal(await row.getByRole('button', { name: /^(Reverse|Re-activate)$/ }).count(), 1);
  };
  await shows(0, 'Active', 'Reverse', '20%');
  await shows(1, 'Active', 'Reverse', '40%');
  await shows(2, 'Reversed', 'Re-activate', '100%');
  await page.locator('[data-wiki-row]').nth(0).getByRole('button', { name: 'Reverse', exact: true }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Reverse', exact: true }).click();
  await shows(0, 'Reversed', 'Re-activate', '20%');
  assert.deepEqual(sent, ['/api/decisions/w8']);
  assert.deepEqual(errors, []);
});

test('an opened decision says Active or Reversed as in the list: by its tag, not by its confidence', async (t) => {
  const look = (chip: any) => chip.evaluate((el: Element) => { const { color, backgroundColor } = getComputedStyle(el); return [el.className, el.textContent, el.innerHTML, color, backgroundColor]; });
  for (const [state, page0] of [['Active', { ...PAGES[0], confidence: 0.2, tags: ['infra'] }], ['Reversed', { ...PAGES[0], confidence: 1, tags: ['reversed'] }]] as const) {
    const answers: Answers = (method, url) => (url.pathname === '/api/wiki/page-0' ? { body: { ...DETAIL, ...page0 } } : listOf([page0])(method, url));
    const { page, errors } = await open(t, '/knowledge?view=pages', { answers });
    const chip = (place: string) => page.locator(`${place} .deft-chip:visible`, { hasText: new RegExp(`^${state}$`) });
    const inList = await look(chip('[data-wiki-row]'));
    await page.locator('[data-wiki-row]').getByText(page0.title).first().click();
    await chip('[data-wiki-meta]').waitFor();
    assert.deepEqual(await look(chip('[data-wiki-meta]')), inList);
    assert.deepEqual(errors, []);
  }
  const fact = await open(t, '/knowledge?slug=page-1', { answers: (_m, url) => (url.pathname === '/api/wiki/page-1' ? { body: { ...DETAIL, tags: ['reversed'] } } : undefined) });
  await fact.page.locator('[data-wiki-meta]').waitFor();
  assert.equal(await fact.page.locator('[data-wiki-meta]').getByText(/^(Active|Reversed)$/).count(), 0, 'only a decision has a state');
});

const EIGHT = { mode: 'org', scope_label: 'Company', edges: [], nodes: PAGES.map(({ id, slug, title, type, confidence }) => ({ id, slug, title, type, confidence })) };
const eight: Answers = (_method, url) => (url.pathname === '/api/wiki/graph' ? { body: EIGHT } : undefined);
/** The pages of the graph, circle or name, that do not lie inside the drawing. */
const outside = (page: any) => page.evaluate(() => {
  const view = document.querySelector('[data-graph-drawing]')!.getBoundingClientRect();
  return [...document.querySelectorAll('[data-graph-drawing] text, [data-graph-drawing] circle:not([data-hit]):not([data-focus-ring])')].filter((el) => {
    if (getComputedStyle(el).display === 'none') return false;
    const r = el.getBoundingClientRect();
    return r.left < view.left - 0.5 || r.right > view.right + 0.5 || r.top < view.top - 0.5 || r.bottom > view.bottom + 0.5;
  }).length;
});

for (const size of [{ width: 390, height: 844, touch: true }, { width: 1280, height: 800 }]) test(`${size.width} px: the graph's first view shows eight unlinked pages, names included`, async (t) => {
  const { page, errors } = await open(t, '/knowledge?view=graph', { ...size, answers: eight });
  await page.locator('svg text').nth(7).waitFor();
  await page.waitForTimeout(6000); // as long as a layout takes to settle
  assert.equal(await outside(page), 0);
  assert.equal(await page.locator('svg text:visible').count(), 8, 'eight pages have room for eight names');
  const labels: number[] = await page.locator('svg text').evaluateAll((found: Element[]) => found.map((el) => parseFloat(getComputedStyle(el).fontSize) * (el as SVGTextElement).getScreenCTM()!.a));
  for (const label of labels) assert.ok(label >= 11, `a label is ${label}px`);
  if (size.touch) {
    const sizes: number[] = await page.locator('svg [data-hit]').evaluateAll((found: Element[]) => found.map((el) => el.getBoundingClientRect().width));
    assert.equal(sizes.length, 8, 'every page has its press area');
    for (const press of sizes) assert.ok(press >= 43.5, `${press}px to press`);
  }
  assert.deepEqual(errors, []);
});

const LONG = ['Status page colours', 'We answer every beta customer within one working day', 'Customer call summaries', 'Beacon architecture', 'Incident write-ups', 'Glossary', 'Pricing principles', 'Ideal customer', 'On-call', 'How we deploy'];
for (const count of [3, 5, 10]) test(`1280 px: ${count} pages with long names have room for every name at first`, async (t) => {
  const nodes = LONG.slice(0, count).map((title, i) => ({ id: `l${i}`, slug: `l-${i}`, title, type: TYPES[i % TYPES.length]!, confidence: 1 }));
  const { page, errors } = await open(t, '/knowledge?view=graph', { width: 1280, height: 800, answers: (_m, url) => (url.pathname === '/api/wiki/graph' ? { body: { ...EIGHT, nodes } } : undefined) });
  await page.locator('svg text').nth(count - 1).waitFor({ state: 'attached' });
  assert.equal(await page.locator('svg text:visible').count(), count);
  assert.equal(await outside(page), 0);
  assert.deepEqual(errors, []);
});

test('the graph: a page that gets the focus comes into view', async (t) => {
  const { page, errors } = await open(t, '/knowledge?view=graph', { answers: eight });
  await page.locator('svg text').nth(7).waitFor();
  await page.waitForTimeout(6000);
  const drawing = await box(page.locator('[data-graph-drawing]'));
  await page.mouse.move(drawing.x + 8, drawing.y + 8);
  await page.mouse.down();
  await page.mouse.move(drawing.x + 8 + drawing.width * 0.9, drawing.y + 8 + drawing.height * 0.9, { steps: 8 });
  await page.mouse.up();
  assert.ok((await outside(page)) > 0, 'the drawing was dragged away');
  const node = page.getByRole('button', { name: /^Pricing principles \(/ });
  await page.getByRole('button', { name: 'Refresh' }).focus();
  await page.keyboard.press('Tab');
  assert.ok(await node.evaluate((el: Element) => el === document.activeElement), 'the first page has the focus');
  const mark = await box(page.locator('[data-name]').first());
  assert.ok(mark.x >= drawing.x && mark.x + mark.width <= drawing.x + drawing.width && mark.y >= drawing.y && mark.y + mark.height <= drawing.y + drawing.height, `it is in view (${Math.round(mark.x)}, ${Math.round(mark.y)})`);
  assert.deepEqual(errors, []);
});

const DOCTOR = {
  summary: { low_confidence: 1, stale: 0, orphaned: 0, contradictions: 0 },
  issues: { low_confidence: [{ id: 'w3', slug: 'page-3', title: 'How we ship', type: 'procedure', scope: 'org', confidence: 0.3 }], stale: [], orphaned: [], contradictions: [] },
};

test('a screen reader gets the facts of a row one by one, in the list and in Doctor; a zero there is plain ink', async (t) => {
  const list = await open(t, '/knowledge?view=pages');
  await list.page.getByRole('button', { name: /^Beacon architecture .* Entity 60% confidence .*ago Company memory 3 links Captured from chat$/ }).waitFor();

  const doctor = await open(t, '/knowledge?view=doctor', { answers: (_m, url) => (url.pathname === '/api/wiki/doctor' ? { body: DOCTOR } : undefined) });
  await doctor.page.getByRole('button', { name: 'How we ship procedure / org / 30%', exact: true }).waitFor();
  const ink: string[] = await doctor.page.locator('[data-doctor-total]').evaluateAll((found: Element[]) => found.map((el) => getComputedStyle(el).color));
  const plain: string = await doctor.page.getByRole('heading', { name: 'Knowledge', exact: true }).evaluate((el: Element) => getComputedStyle(el).color);
  assert.notEqual(ink[0], plain, 'one page to look at is marked');
  assert.deepEqual(ink.slice(1), [plain, plain, plain], 'nothing to look at is not');
  assert.deepEqual(doctor.errors, []);
});

test('the channel panel and an App source: what is pressed is 44 px on touch, and an empty panel offers Add entry', async (t) => {
  const size = { width: 390, height: 844, touch: true };
  const panel = await open(t, '/panel', size);
  const row = panel.page.getByRole('button', { name: new RegExp(`^${ENTRY.title}`) });
  await row.waitFor();
  assert.ok((await box(row)).height >= 43.5, `a row is ${(await box(row)).height}px`);

  const empty = await open(t, '/panel', { ...size, answers: (_m, url) => (url.pathname === '/api/spaces/s1/knowledge' ? { body: { entries: [] } } : undefined) });
  await empty.page.getByText('No entries yet').waitFor();
  await empty.page.getByRole('button', { name: 'Add entry' }).filter({ hasText: 'Add entry' }).click();
  await empty.page.getByRole('textbox', { name: 'Title' }).waitFor();

  const source = { id: 'c1', source_type: 'app_integration', source_id: 'x', excerpt: null, created_at: '2026-12-01T09:00:00Z', source_url: '/apps/source/01234567-89ab-cdef-0123-456789abcdef', source_label: 'Ticket 12' };
  const cited = await open(t, '/knowledge?slug=page-1', { ...size, answers: (_m, url) => (url.pathname === '/api/wiki/page-1' ? { body: { ...DETAIL, citations: [source] } } : undefined) });
  const link = cited.page.getByRole('link', { name: 'Ticket 12' });
  await link.waitFor();
  assert.ok((await box(link)).height >= 43.5, `the App source is ${(await box(link)).height}px`);
  assert.deepEqual([...panel.errors, ...empty.errors, ...cited.errors], []);
});

test('the channel panel: what was added is read back with the filter chosen while it saved', async (t) => {
  const saving = gate();
  const { page, calls, errors } = await open(t, '/panel', { answers: (method) => (method === 'POST' ? { body: {}, wait: saving.wait } : undefined) });
  await page.getByText(ENTRY.title).waitFor();
  await page.getByRole('button', { name: 'Add entry' }).click();
  await page.getByRole('textbox', { name: 'Title' }).fill('A new one');
  await page.getByRole('button', { name: 'Add', exact: true }).click();
  await page.getByRole('button', { name: 'Decisions' }).click();
  await page.getByText('No pages match these filters').waitFor();
  saving.open();
  await page.getByRole('textbox', { name: 'Title' }).waitFor({ state: 'detached' });
  await page.waitForTimeout(500);
  assert.equal(await page.getByText(ENTRY.title).count(), 0, 'the Decisions list stays');
  assert.equal(calls.filter((call) => call === 'GET /api/spaces/s1/knowledge').length, 3);
  assert.deepEqual(errors, []);
});

test('Ask about a channel needs a channel that is in the loaded list', async (t) => {
  let channelsUp = false;
  let asked: unknown;
  const { page, errors } = await open(t, '/knowledge?view=graph&space_id=gone', {
    answers: (method, url) => (url.pathname === '/api/spaces' && !channelsUp ? { status: 500, body: { error: 'x', code: 'X' } }
      : method === 'POST' && url.pathname === '/api/wiki/ask' ? { body: { answer: 'One queue.', mode: 'answered', model: null, sources: [] } } : undefined),
  });
  page.on('request', (r: any) => { if (r.url().endsWith('/api/wiki/ask')) asked = r.postDataJSON(); });
  await page.getByText('Channels could not be loaded.').waitFor();
  await page.getByRole('tab', { name: 'Pages' }).click();
  await page.getByRole('textbox', { name: 'Ask what the workspace knows' }).fill('How many queues?');
  await page.getByRole('combobox', { name: 'Ask from' }).selectOption('channel');
  const ask = page.getByRole('button', { name: 'Ask', exact: true });
  assert.ok(await ask.isDisabled(), 'a channel that is in no list cannot be asked about');
  channelsUp = true;
  await page.getByRole('button', { name: 'Retry' }).click();
  await page.getByRole('combobox', { name: 'Channel to ask about' }).locator('option', { hasText: 'general' }).waitFor({ state: 'attached' });
  await ask.click();
  await page.getByText('One queue.').waitFor();
  assert.equal((asked as { space_id?: string }).space_id, 's1');
  assert.deepEqual(errors, []);
});

test('the list stands in line with the search, "Saved manually" is on the quiet line, and a phone has a line under the title', async (t) => {
  const wide = await open(t, '/knowledge?view=pages');
  await wide.page.getByText('Support hours').waitFor();
  const search = await box(wide.page.getByRole('textbox', { name: 'Search Knowledge', exact: true }));
  const ask = await box(wide.page.getByRole('textbox', { name: 'Ask what the workspace knows' }).locator('xpath=ancestor::*[contains(@class,"deft-soft-card")][1]'));
  const list = await box(wide.page.locator('[data-wiki-row]').first().locator('xpath=ancestor::*[contains(@class,"deft-soft-card")][1]'));
  assert.ok(Math.abs(ask.x - search.x) < 0.5 && Math.abs(list.x - search.x) < 0.5, `search ${search.x}, Ask ${ask.x}, list ${list.x}`);

  const read = await open(t, '/knowledge?slug=page-1', { answers: (_m, url) => (url.pathname === '/api/wiki/page-1' ? { body: { ...DETAIL, created_via: 'manual' } } : undefined) });
  await read.page.locator('[data-wiki-meta]').getByText('Saved manually').waitFor();

  const phone = await open(t, '/knowledge?view=pages', { width: 360, height: 844, touch: true });
  const line = phone.page.locator('h1 + p');
  await line.waitFor();
  assert.equal((await line.innerText()).trim(), 'What your workspace knows.');
  assert.ok((await box(line)).height <= 20, 'on one line');
});

test('360 px: all three Skills tabs fit, without their icons', async (t) => {
  const views = await open(t, '/knowledge?view=pages', { width: 360, height: 800, touch: true });
  await views.page.getByText('Support hours').waitFor();
  assert.ok(await views.page.getByRole('tablist', { name: 'Knowledge views' }).evaluate((el: Element) => el.scrollWidth <= el.clientWidth), 'so do the five Knowledge views');
  const { page } = await open(t, '/skills', { width: 360, height: 800, touch: true });
  await page.getByText('Release notes').waitFor();
  const track = page.getByRole('tablist', { name: 'Where skills come from' });
  assert.deepEqual(await track.evaluate((el: Element) => [el.scrollWidth <= el.clientWidth, [...el.querySelectorAll('svg')].filter((svg) => svg.getBoundingClientRect().width > 0).length]), [true, 0]);
  const last = await box(page.getByRole('tab', { name: /Your org/ }));
  assert.ok(last.x + last.width <= 360 - 16, `the last tab ends at ${last.x + last.width}`);
});

test('a new page form on a phone has a line above its buttons', async (t) => {
  const { page } = await open(t, '/knowledge', { width: 390, height: 844, touch: true });
  await page.getByRole('button', { name: 'New', exact: true }).click();
  const foot = page.getByRole('dialog').getByRole('button', { name: 'Cancel' }).locator('xpath=..');
  await foot.waitFor();
  // The dialog grows in as it opens (motion 170): measured where it comes to rest.
  await page.getByRole('dialog').evaluate((el: Element) => Promise.all(el.getAnimations().map((run) => run.finished)));
  const [line, width, dialog] = await foot.evaluate((el: Element) => [getComputedStyle(el).borderTopWidth, el.getBoundingClientRect().width, el.closest('[role="dialog"]')!.clientWidth] as const);
  assert.equal(line, '1px');
  assert.ok(width >= dialog - 1, 'from side to side');
});

for (const width of [320, 360]) {
  test(`${width} px: the two scopes of a new page wrap inside the form, and each can be pressed`, async (t) => {
    const { page } = await open(t, '/knowledge', { width, height: 800, touch: true });
    await page.getByRole('button', { name: 'New', exact: true }).click();
    const dialog = page.getByRole('dialog');
    const scope = dialog.getByRole('group', { name: 'Scope' });
    await scope.waitFor();
    const fits = await scope.evaluate((group: Element) => {
      const room = group.closest('[role="dialog"]')!.getBoundingClientRect();
      return [...group.querySelectorAll('button')].map((button) => {
        const at = button.getBoundingClientRect();
        return { name: button.textContent!.trim(), inside: at.left >= room.left - 1 && at.right <= room.right + 1, height: Math.round(at.height) };
      });
    });
    // The form offers the scopes a page can be written in from it (company memory and personal; not a channel's), by the shared names.
    assert.deepEqual(fits.map((one: { name: string }) => one.name), ['Company memory', 'Personal']);
    for (const one of fits) assert.equal(one.inside, true, `${one.name} is inside the form at ${width} px`);
    assert.equal(await dialog.evaluate((el: Element) => el.scrollWidth <= el.clientWidth), true, 'the form does not scroll sideways');
  });
}

test('another skill starts anew: "not found" does not stay, and a late answer is dropped', async (t) => {
  const slow = gate();
  const answers: Answers = (_m, url) => (url.pathname === '/api/skills/gone' ? { status: 404, body: { error: 'x', code: 'X' } }
    : url.pathname === '/api/skills/slow' ? { body: { ...SKILL, slug: 'slow', name: 'The slow one' }, wait: slow.wait } : undefined);
  const { page, errors } = await open(t, '/skills/gone', { answers });
  const go = (slug: string) => page.evaluate((to: string) => { (window as any).__deftTestParams = { slug: to }; (window as any).__deftRouter.push(`/skills/${to}`); }, slug);
  await page.getByText(/not found/i).first().waitFor();
  await go('notes');
  await page.getByRole('heading', { level: 1, name: 'Release notes' }).waitFor();
  await go('slow');
  await page.getByRole('heading', { level: 1, name: 'Release notes' }).waitFor({ state: 'detached' });
  await go('notes');
  await page.getByRole('heading', { level: 1, name: 'Release notes' }).waitFor();
  slow.open();
  await page.waitForTimeout(500);
  assert.equal(await page.getByRole('heading', { level: 1 }).innerText(), 'Release notes');
  assert.deepEqual(errors, []);
});

test('a text the server finds too long is answered in the server\'s own words, and what was written stays', async (t) => {
  const SAID = 'This text is too long. Make it shorter and try again.';
  const refuse: Answers = (method) => (method === 'POST' || method === 'PATCH' ? { status: 400, body: { error: SAID, code: 'TEXT_TOO_LONG' } } : undefined);
  const list = await open(t, '/knowledge?view=pages', { answers: refuse });
  await newPage(list.page);
  const form = list.page.getByRole('dialog');
  await form.getByRole('textbox', { name: 'Title' }).fill('A long one');
  await form.getByRole('textbox', { name: 'Content' }).fill('Words.');
  await form.getByRole('button', { name: 'Create', exact: true }).click();
  await form.getByRole('alert').filter({ hasText: SAID }).waitFor();
  assert.equal(await form.getByRole('textbox', { name: 'Content' }).inputValue(), 'Words.');

  const read = await open(t, '/knowledge?slug=page-1', { answers: refuse });
  await read.page.getByRole('button', { name: 'Edit' }).click();
  await read.page.getByRole('button', { name: 'Save' }).click();
  await read.page.getByRole('alert').filter({ hasText: SAID }).waitFor();

  const panel = await open(t, '/panel', { answers: refuse });
  await panel.page.getByRole('button', { name: 'Add entry' }).click();
  await panel.page.getByRole('textbox', { name: 'Title' }).fill('A long one');
  await panel.page.getByRole('button', { name: 'Add', exact: true }).click();
  await panel.page.getByRole('alert').filter({ hasText: SAID }).waitFor();
  await panel.page.getByRole('button', { name: 'Cancel' }).click();
  await panel.page.getByText(ENTRY.title).click();
  await panel.page.getByRole('button', { name: 'Edit' }).click();
  await panel.page.getByRole('button', { name: 'Save' }).click();
  await panel.page.getByRole('alert').filter({ hasText: SAID }).waitFor();
  assert.deepEqual([...list.errors, ...read.errors, ...panel.errors], []);
});

test('someone else saved the page first: the draft stays, the new version can be read, and "Save mine anyway" sends its version', async (t) => {
  for (const { width, height, touch } of [{ width: 1280, height: 900, touch: false }, { width: 360, height: 640, touch: true }]) {
    let theirs = 2;
    let shown = 1;
    let readable = false;
    const { page, errors } = await open(t, '/knowledge?slug=page-1', { width, height, touch, answers: (method, url) => {
      if (url.pathname !== '/api/wiki/page-1') return undefined;
      if (method === 'PATCH') return shown === theirs ? { body: { success: true } } : { status: 409, body: { error: 'x', code: 'PAGE_CHANGED', current_version: theirs } };
      if (method !== 'GET' || theirs === 2 && shown === 1 && !readable) return undefined;
      if (!readable) return { status: 500, body: {} };
      return { body: { ...DETAIL, version: theirs, title: 'Beacon, by Priya', content: 'The service keeps two queues.' } };
    } });
    const sent: any[] = [];
    // The stand-in server accepts the version it holds now, as the real one does.
    page.on('request', (r: any) => { if (r.method() === 'PATCH') { sent.push(r.postDataJSON()); shown = sent.at(-1).base_version; } });
    await page.getByRole('button', { name: 'Edit', exact: true }).click();
    const text = page.getByRole('textbox', { name: 'Content' });
    await text.fill('My own words.');
    await page.getByRole('button', { name: 'Save', exact: true }).click();
    const notice = page.getByRole('alert').filter({ hasText: 'Someone else saved this page while you were editing. Your text is still here, but it is not saved yet. If you save yours anyway, their text stays in Version History.' });
    await notice.waitFor();
    assert.equal(sent[0].base_version, 1);
    assert.equal(await text.inputValue(), 'My own words.');
    for (const name of ['See the new version', 'Save mine anyway']) {
      const at = await box(notice.getByRole('button', { name }));
      assert.ok(at.x >= 0 && at.x + at.width <= width && at.y + at.height <= height, `${width}px: ${name} is on the screen`);
    }

    // Saved once more in the meantime: what is shown is what "Save mine anyway" replaces.
    theirs = 3;
    await notice.getByRole('button', { name: 'See the new version' }).click();
    const newer = page.getByRole('dialog', { name: 'The new version' });
    await newer.getByRole('alert').filter({ hasText: 'The new version could not be loaded.' }).waitFor();
    assert.ok(await newer.getByRole('button', { name: 'Save mine anyway' }).isDisabled());
    readable = true;
    await newer.getByRole('button', { name: 'Try again' }).click();
    await newer.getByText('The service keeps two queues.').waitFor();
    await newer.getByRole('heading', { name: 'Beacon, by Priya' }).waitFor();
    await newer.getByRole('button', { name: 'Back to my draft' }).click();
    await newer.waitFor({ state: 'detached' });
    assert.equal(await text.inputValue(), 'My own words.');

    await notice.getByRole('button', { name: 'Save mine anyway' }).click();
    await text.waitFor({ state: 'detached' });
    assert.deepEqual(sent.map((body) => body.base_version), [1, 3]);
    assert.equal(sent[1].content, 'My own words.');
    assert.equal(await page.getByText('Someone else saved this page').count(), 0);
    assert.deepEqual(errors, []);
  }
});

test('Cancel after someone else saved the page shows their version, and the next edit starts from it', async (t) => {
  let saved = false;
  const { page } = await open(t, '/knowledge?slug=page-1', { answers: (method, url) => {
    if (url.pathname !== '/api/wiki/page-1') return undefined;
    if (method === 'PATCH') { saved = true; return { status: 409, body: { error: 'x', code: 'PAGE_CHANGED', current_version: 2 } }; }
    return saved ? { body: { ...DETAIL, version: 2, content: 'The service keeps two queues.' } } : undefined;
  } });
  const sent: number[] = [];
  page.on('request', (r: any) => { if (r.method() === 'PATCH') sent.push(r.postDataJSON().base_version); });
  await page.getByRole('button', { name: 'Edit', exact: true }).click();
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await page.getByText('Someone else saved this page').waitFor();
  await page.getByRole('button', { name: 'Cancel' }).click();
  await page.getByText('The service keeps two queues.').waitFor();
  await page.getByRole('button', { name: 'Edit', exact: true }).click();
  assert.equal(await page.getByText('Someone else saved this page').count(), 0);
  assert.equal(await page.getByRole('textbox', { name: 'Content' }).inputValue(), 'The service keeps two queues.');
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await page.getByText('Someone else saved this page').waitFor();
  assert.deepEqual(sent, [1, 2]);
});

/** A graph with one page that `links` others link to, among `count` pages. */
const hub = (count: number, links: number) => ({
  mode: 'org', scope_label: 'Company',
  nodes: Array.from({ length: count }, (_, i) => ({ id: `n${i}`, slug: `n-${i}`, title: i === 0 ? 'Pricing principles' : `Customer call notes ${i}`, type: TYPES[i % TYPES.length]!, confidence: i % 7 === 3 ? 0.4 : 0.9 })),
  edges: Array.from({ length: links }, (_, i) => ({ source: 'n0', target: `n${i + 1}`, context: null })),
});
/** What is drawn: every circle's width and whether it is inside, and every drawn name. */
const drawn = (page: any) => page.evaluate(() => {
  const view = document.querySelector('[data-graph-drawing]')!.getBoundingClientRect();
  // No assigned functions in here: the test runner's compiler would break them in the page.
  const nodes = [...document.querySelectorAll('[data-graph-drawing] [role="button"]')];
  return {
    circles: nodes.map((el) => { const r = el.querySelector('circle')!.getBoundingClientRect(); return { width: r.width, left: r.left, right: r.right, top: r.top, bottom: r.bottom, inside: r.left >= view.left - 0.5 && r.right <= view.right + 0.5 && r.top >= view.top - 0.5 && r.bottom <= view.bottom + 0.5 }; }),
    names: [...document.querySelectorAll('[data-graph-drawing] [data-name]')].filter((el) => getComputedStyle(el).display !== 'none').map((el) => {
      const r = el.getBoundingClientRect();
      return { words: el.textContent, left: r.left, right: r.right, top: r.top, bottom: r.bottom, inside: r.left >= view.left - 0.5 && r.right <= view.right + 0.5 && r.top >= view.top - 0.5 && r.bottom <= view.bottom + 0.5, size: parseFloat(getComputedStyle(el).fontSize) * (el as SVGTextElement).getScreenCTM()!.a };
    }),
    named: nodes.filter((el) => (el.getAttribute('aria-label') ?? '').length > 0).length,
  };
});

for (const [count, links] of [[46, 45], [200, 150]] as const) test(`360 px: a hub with ${links} links among ${count} pages keeps every circle in view, and its names readable and apart`, async (t) => {
  const { page, errors } = await open(t, '/knowledge?view=graph', { width: 360, height: 800, touch: true, answers: (_m, url) => (url.pathname === '/api/wiki/graph' ? { body: hub(count, links) } : undefined) });
  await page.locator('svg [role="button"]').nth(count - 1).waitFor();
  const seen = await drawn(page);
  assert.equal(seen.circles.length, count);
  assert.equal(seen.named, count, 'every page has its name for a screen reader');
  assert.equal(seen.circles.filter((c: any) => !c.inside).length, 0, 'every circle is in view');
  for (const c of seen.circles) assert.ok(c.width >= 11.5 && c.width <= 64.5, `a circle is ${c.width}px wide`);
  assert.ok(seen.names.length > 0 && seen.names.some((n: any) => n.words === 'Pricing principles'), 'the page with the most links is named');
  assert.ok(seen.names.length < count, 'not every name has room');
  for (const n of seen.names) assert.ok(n.size >= 11 && n.inside, `"${n.words}" is ${n.size}px, inside: ${n.inside}`);
  const over = seen.names.flatMap((a: any, i: number) => seen.names.slice(i + 1).filter((b: any) => a.left < b.right - 0.5 && a.right > b.left + 0.5 && a.top < b.bottom - 0.5 && a.bottom > b.top + 0.5).map((b: any) => `${a.words} / ${b.words}`));
  assert.deepEqual(over, []);
  const covering = seen.names.filter((n: any) => n.words !== 'Pricing principles' && seen.circles.some((c: any) => n.left < c.right - 1 && n.right > c.left + 1 && n.top < c.bottom - 1 && n.bottom > c.top + 1));
  assert.deepEqual(covering.map((n: any) => n.words), [], 'no name but the hub\'s lies on a circle');

  // A page without a drawn name shows it when it has the focus, or under the pointer.
  const bare = await page.locator('[data-name]').evaluateAll((found: Element[]) => found.findIndex((el) => getComputedStyle(el).display === 'none'));
  const node = page.locator('svg [role="button"]').nth(bare);
  const name = page.locator('[data-name]').nth(bare);
  await page.getByRole('button', { name: 'Refresh' }).focus();
  await page.keyboard.press('Tab');
  await node.evaluate((el: SVGGElement) => el.focus());
  assert.notEqual(await name.evaluate((el: Element) => getComputedStyle(el).display), 'none', 'named under the focus');
  await node.evaluate((el: SVGGElement) => el.blur());
  assert.equal(await name.evaluate((el: Element) => getComputedStyle(el).display), 'none');
  await node.dispatchEvent('mouseenter');
  assert.notEqual(await name.evaluate((el: Element) => getComputedStyle(el).display), 'none', 'named under the pointer');
  assert.deepEqual(errors, []);
});

test('the graph on a window that changes size is fitted again, and its pages stay where they were', async (t) => {
  const { page, errors } = await open(t, '/knowledge?view=graph', { width: 1280, height: 800, answers: eight });
  await page.locator('svg text').nth(7).waitFor();
  const places = () => page.locator('svg [role="button"]').evaluateAll((found: Element[]) => found.map((el) => el.getAttribute('transform')));
  const before = await places();
  const first = await page.locator('svg [role="button"]').first().elementHandle();
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForTimeout(500);
  assert.deepEqual(await places(), before);
  assert.ok(await first!.evaluate((el: Element) => el.isConnected), 'the drawing is not made again');
  assert.equal(await outside(page), 0, 'and all of it is in view');
  assert.deepEqual(errors, []);
});

for (const width of [360, 320]) test(`${width} px: a decision keeps its whole date; the word before it is what shortens`, async (t) => {
  const old = { ...PAGES[0], summary: null, updated_at: '2025-01-10T09:00:00Z', created_via: 'manual', type: 'decision', confidence: 1, tags: ['reversed'] };
  const { page, errors } = await open(t, '/knowledge?view=pages', { width, height: 844, touch: true, answers: listOf([old]) });
  const row = page.locator('[data-wiki-row]').first();
  await row.waitFor();
  const facts = await box(row.locator('[data-wiki-facts]'));
  for (const words of [/Jan 10/, /% confidence$/]) {
    const part = row.locator('[data-wiki-facts] > span', { hasText: words }).first();
    const at = await box(part);
    assert.ok(at.x + at.width <= facts.x + facts.width + 0.5, `${words} ends at ${at.x + at.width}, the line at ${facts.x + facts.width}`);
    assert.ok(await part.evaluate((el: Element) => el.scrollWidth <= el.clientWidth + 1 || getComputedStyle(el).display === 'inline'), `${words} is not cut`);
  }
  assert.deepEqual(errors, []);
});

test('360 px: among 200 pages a press on the visible centre of each one opens that one', async (t) => {
  const { page, errors } = await open(t, '/graph', { width: 360, height: 800, touch: true, answers: (_m, url) => (url.pathname === '/api/wiki/graph' ? { body: hub(200, 150) } : undefined) });
  await page.locator('svg [role="button"]').nth(199).waitFor();
  const centres: { x: number; y: number }[] = await page.locator('svg [role="button"]').evaluateAll((found: Element[]) => found.map((el) => {
    const r = el.querySelector('circle')!.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  }));
  const covered = centres.flatMap((c, i) => (centres.some((o, j) => j !== i && Math.hypot(o.x - c.x, o.y - c.y) < 7) ? [i] : []));
  assert.deepEqual(covered, [], 'no page\'s centre lies under another page\'s circle');
  const places = () => page.locator('svg [role="button"]').evaluateAll((found: Element[]) => found.map((el) => el.getAttribute('transform')));
  const before = await places();
  // Each press stands alone: taps this quick would else be taken as double presses, which zoom the drawing.
  await page.evaluate(() => { document.addEventListener('dblclick', (e) => e.stopPropagation(), true); });
  for (const { x, y } of centres) await page.touchscreen.tap(x, y);
  const moved = (await places()).filter((place: string | null, i: number) => place !== before[i]).length;
  assert.equal(moved, 0, 'a press moves no page');
  const opened: string[] = await page.evaluate(() => (window as any).__opened ?? []);
  assert.equal(opened.length, centres.length, 'every press opened a page');
  const wrong = opened.flatMap((slug, i) => (slug === `n-${i}` ? [] : [`${i} opened ${slug}`]));
  assert.deepEqual(wrong, []);
  assert.deepEqual(errors, []);
});

test('360 px: where the hub’s name lies over another circle, hover, press and drag all mean that circle’s page', async (t) => {
  const { page, errors } = await open(t, '/graph', { width: 360, height: 800, answers: (_m, url) => (url.pathname === '/api/wiki/graph' ? { body: hub(200, 150) } : undefined) });
  await page.locator('svg [role="button"]').nth(199).waitFor();
  // Two spots on the hub's name: the centre of a circle that lies under it, and a place where no circle does.
  const spots: { under: number; on: { x: number; y: number }; bare: { x: number; y: number } | null } = await page.evaluate(() => {
    const marks = [...document.querySelectorAll('svg [data-mark]')].map((el) => el.getBoundingClientRect());
    const name = document.querySelector('svg [data-name]')!.getBoundingClientRect();
    const under = marks.findIndex((r, i) => i > 0 && r.left + r.width / 2 > name.left + 1 && r.left + r.width / 2 < name.right - 1 && r.top + r.height / 2 > name.top + 1 && r.top + r.height / 2 < name.bottom - 1);
    let bare = null;
    for (let x = name.left + 2; !bare && x < name.right - 2; x += 1) {
      for (const y of [name.top + 3, name.top + name.height / 2, name.bottom - 3]) {
        if (!bare && marks.every((r) => Math.hypot(r.left + r.width / 2 - x, r.top + r.height / 2 - y) > r.width / 2 + 1.5)) bare = { x, y };
      }
    }
    return { under, on: under < 0 ? { x: 0, y: 0 } : { x: marks[under]!.left + marks[under]!.width / 2, y: marks[under]!.top + marks[under]!.height / 2 }, bare };
  });
  assert.ok(spots.under > 0 && spots.bare, 'the hub\'s name lies over a circle, and beside it');
  await page.evaluate(() => { document.addEventListener('dblclick', (e) => e.stopPropagation(), true); });
  for (const [at, meant] of [[spots.bare!, 0], [spots.on, spots.under]] as const) {
    await page.mouse.move(at.x, at.y);
    assert.equal(await page.evaluate(() => [...document.querySelectorAll('svg [data-mark]')].findIndex((el) => el.getAttribute('stroke-width') === '3')), meant, 'hover');
    await page.mouse.down();
    await page.mouse.up();
    assert.equal(await page.evaluate(() => (window as any).__opened.at(-1)), `n-${meant}`, 'press');
  }
  // Last, as dragging moves the drawing: the page under the pointer goes with it.
  await page.mouse.down();
  await page.mouse.move(spots.on.x + 40, spots.on.y + 40, { steps: 4 });
  await page.waitForTimeout(500);
  const dragged = await box(page.locator('svg [data-mark]').nth(spots.under));
  await page.mouse.up();
  const off = Math.hypot(dragged.x + dragged.width / 2 - spots.on.x - 40, dragged.y + dragged.height / 2 - spots.on.y - 40);
  assert.ok(off < 3, `the dragged page is ${off}px from the pointer`);
  assert.deepEqual(errors, []);
});


// The knowledge map (170): Knowledge opens on it, a page opens beside it, and its lines say how and why they are drawn.
const KINDS = {
  ...GRAPH,
  total: 12,
  edges: [
    { source: 'w0', target: 'w1', kind: 'link', reason: 'One page links to the other.', context: null },
    { source: 'w1', target: 'w2', kind: 'same_message', reason: 'Both come from the same message in #launch.', context: null },
  ],
};
const kinds: Answers = (_method, url) => (url.pathname === '/api/wiki/graph' ? { body: KINDS } : undefined);
const BEACON = 'Beacon architecture (Entity, 60% confidence)';
/** The map's zoom and pan, as the drawing holds them. */
const view = (page: any) => page.locator('[data-graph-drawing] svg > g').getAttribute('transform');
/** Contrast of two computed colours, as WCAG counts it. */
const contrast = (a: string, b: string) => {
  const light = (colour: string) => colour.match(/[\d.]+/g)!.slice(0, 3).map(Number).map((v) => v / 255).map((v) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4)).reduce((sum, v, i) => sum + v * [0.2126, 0.7152, 0.0722][i]!, 0);
  const [low, high] = [light(a), light(b)].sort((x, y) => x - y) as [number, number];
  return (high + 0.05) / (low + 0.05);
};

test('Knowledge opens on the map; a page pressed there opens beside it, and Back, its own or the browser\'s, returns to the map', async (t) => {
  const { page, errors } = await open(t, '/knowledge', { width: 1440, height: 900 });
  const node = page.getByRole('button', { name: BEACON });
  await node.waitFor();
  assert.equal(await page.getByRole('tab', { name: 'Graph' }).getAttribute('aria-selected'), 'true');
  assert.equal(await page.getByRole('textbox', { name: 'Search Knowledge' }).count(), 0);
  await node.click();
  const panel = page.locator('aside[data-map-panel]');
  await panel.getByRole('heading', { level: 2, name: 'Beacon architecture' }).waitFor();
  assert.equal(await page.getByRole('heading', { level: 1 }).count(), 1, 'one first-level heading: Knowledge');
  assert.ok(await page.locator('[data-graph-drawing]').isVisible(), 'the map stays');
  await page.waitForFunction(() => window.location.search.includes('slug=page-1'));
  assert.match(await page.evaluate(() => window.location.search), /view=graph/);
  // At 1440 the map keeps 640 px or more beside the page; the page does not lie over it.
  const [map, side] = [await box(page.locator('[data-graph-card]')), await box(panel)];
  assert.ok(map.x + map.width <= side.x && map.width >= 640, `map ${map.width}px, page at ${side.x}`);
  // The open page and its neighbours stand out on the map.
  assert.equal(await page.locator('[data-graph-node="page-1"][data-active]').count(), 1);
  assert.equal(await page.locator('[data-neighbour]').count(), 2);

  await panel.getByRole('button', { name: 'Back to map' }).click();
  await panel.waitFor({ state: 'detached' });
  await page.waitForFunction(() => !window.location.search.includes('slug='));
  assert.ok(await page.locator('[data-graph-drawing]').isVisible());

  await page.getByRole('button', { name: 'Launch plan (Concept, 100% confidence)' }).click();
  await page.locator('aside[data-map-panel]').getByRole('heading', { level: 2 }).waitFor();
  await page.evaluate(() => window.history.back());
  await page.locator('aside[data-map-panel]').waitFor({ state: 'detached' });
  assert.equal(await page.getByRole('tab', { name: 'Graph' }).getAttribute('aria-selected'), 'true');
  assert.deepEqual(errors, []);
});

test('the open page lists every line of it with its reason, a row of 44 px each, and a row opens that page', async (t) => {
  const { page, errors } = await open(t, '/knowledge', { width: 1440, height: 900, answers: kinds });
  await page.getByRole('button', { name: BEACON }).click();
  const list = page.locator('aside [data-map-connections]');
  await list.getByRole('heading', { name: 'On the map (2)' }).waitFor();
  const rows = list.getByRole('button');
  assert.equal(await rows.count(), 2);
  const text = await list.innerText();
  assert.match(text, /Pricing principles\s+One page links to the other\./);
  assert.match(text, /Launch plan\s+Both come from the same message in #launch\./);
  for (const height of await rows.evaluateAll((found: Element[]) => found.map((el) => el.getBoundingClientRect().height))) assert.ok(height >= 44, `a row is ${height}px`);
  await rows.filter({ hasText: 'Launch plan' }).click();
  await page.waitForFunction(() => window.location.search.includes('slug=page-2'));
  assert.deepEqual(errors, []);
});

test('a key press opens the page with the focus on Back to map; Escape and both Backs give the focus to the page again', async (t) => {
  const { page, errors } = await open(t, '/knowledge?view=graph', { width: 1440, height: 900 });
  const node = page.getByRole('button', { name: BEACON });
  await node.waitFor();
  await page.getByRole('button', { name: 'Refresh' }).focus();
  for (let i = 0; i < 12 && !(await node.evaluate((el: Element) => el === document.activeElement)); i += 1) await page.keyboard.press('Tab');
  const focusedIs = (name: string) => page.evaluate((n: string) => (document.activeElement?.getAttribute('aria-label') ?? document.activeElement?.textContent ?? '').includes(n), name);
  const back = page.locator('aside [data-panel-back]');
  const closed = () => page.waitForFunction(() => !window.location.search.includes('slug=') && document.activeElement?.getAttribute('data-graph-node') === 'page-1');

  await page.keyboard.press('Enter');
  await back.waitFor();
  await page.waitForFunction(() => document.activeElement?.hasAttribute('data-panel-back') && window.location.search.includes('slug=page-1'));
  await page.keyboard.press('Enter');
  await back.waitFor({ state: 'detached' });
  await closed();

  await page.keyboard.press('Enter');
  await page.waitForFunction(() => document.activeElement?.hasAttribute('data-panel-back') && window.location.search.includes('slug=page-1'));
  await page.keyboard.press('Escape');
  await back.waitFor({ state: 'detached' });
  await closed();

  await page.keyboard.press('Enter');
  await page.waitForFunction(() => document.activeElement?.hasAttribute('data-panel-back') && window.location.search.includes('slug=page-1'));
  await page.evaluate(() => window.history.back());
  await back.waitFor({ state: 'detached' });
  await closed();
  assert.ok(await focusedIs('Beacon architecture'));

  // While the page is being edited, Escape does not throw the edit away.
  await page.keyboard.press('Enter');
  await page.locator('aside').getByRole('button', { name: 'Edit' }).click();
  await page.locator('aside').getByRole('textbox', { name: 'Content' }).press('Escape');
  assert.equal(await page.locator('aside[data-map-panel]').count(), 1);
  assert.deepEqual(errors, []);
});

test('zoom and pan stay as the person left them when a page opens beside the map and closes, by either Back', async (t) => {
  const { page, errors } = await open(t, '/knowledge?view=graph', { width: 1440, height: 900 });
  await page.getByRole('button', { name: BEACON }).waitFor();
  // Out a little, then a little to the right and down: every page stays in view to be pressed.
  const drawing = await box(page.locator('[data-graph-drawing]'));
  await page.mouse.move(drawing.x + drawing.width / 2, drawing.y + 20);
  await page.mouse.wheel(0, 200);
  await page.waitForTimeout(300);
  await page.mouse.down();
  await page.mouse.move(drawing.x + drawing.width / 2 + 60, drawing.y + 50, { steps: 6 });
  await page.mouse.up();
  await page.waitForTimeout(300);
  const left = await view(page);

  await page.getByRole('button', { name: BEACON }).click();
  await page.locator('aside[data-map-panel]').getByRole('heading', { level: 2 }).waitFor();
  await page.waitForTimeout(300);
  assert.equal(await view(page), left, 'opening the page keeps the view');
  await page.getByRole('button', { name: 'Back to map' }).click();
  await page.locator('aside[data-map-panel]').waitFor({ state: 'detached' });
  await page.waitForTimeout(300);
  assert.equal(await view(page), left, 'Back to map keeps it');

  await page.getByRole('button', { name: BEACON }).click();
  await page.locator('aside[data-map-panel]').getByRole('heading', { level: 2 }).waitFor();
  await page.evaluate(() => window.history.back());
  await page.locator('aside[data-map-panel]').waitFor({ state: 'detached' });
  await page.waitForTimeout(300);
  assert.equal(await view(page), left, 'the browser\'s Back keeps it');
  assert.deepEqual(errors, []);
});

// The harness has no side menu: 1000 px here leaves the map what 1280 px leaves it beside the app's menu.
test('1000 px: where the map would be left under 640 px, the page lies over it and the map behind is out of reach', async (t) => {
  const { page, errors } = await open(t, '/knowledge', { width: 1000, height: 800 });
  await page.getByRole('button', { name: BEACON }).click();
  const panel = page.locator('aside[data-map-panel]');
  await panel.getByRole('heading', { level: 2 }).waitFor();
  assert.equal(await panel.evaluate((el: Element) => getComputedStyle(el).position), 'absolute');
  await page.waitForFunction(() => document.querySelector('[data-graph-card]')?.hasAttribute('inert'));
  await panel.getByRole('button', { name: 'Back to map' }).click();
  await panel.waitFor({ state: 'detached' });
  assert.equal(await page.locator('[data-graph-card]').getAttribute('inert'), null);
  assert.deepEqual(errors, []);
});

test('a tab is a step in the history; a tab pressed with a page open closes it, and the whole page never shows', async (t) => {
  const { page, errors } = await open(t, '/knowledge', { width: 1440, height: 900 });
  await page.getByRole('button', { name: BEACON }).click();
  await page.locator('aside[data-map-panel]').getByRole('heading', { level: 2 }).waitFor();
  await page.evaluate(() => {
    (window as any).__sawWholePage = false;
    new MutationObserver(() => {
      if ([...document.querySelectorAll('button')].some((b) => b.textContent?.includes('Back to Knowledge'))) (window as any).__sawWholePage = true;
    }).observe(document.body, { subtree: true, childList: true });
  });
  await page.getByRole('tab', { name: 'Pages' }).click();
  await page.getByText('Support hours').waitFor();
  assert.match(await page.evaluate(() => window.location.search), /view=pages/);
  assert.doesNotMatch(await page.evaluate(() => window.location.search), /slug=/);
  assert.equal(await page.evaluate(() => (window as any).__sawWholePage), false, 'no flash of the whole page');
  assert.equal(await page.getByRole('tab', { name: 'Pages' }).getAttribute('aria-selected'), 'true');

  await page.evaluate(() => window.history.back());
  await page.waitForFunction(() => document.querySelector('[role="tab"][aria-selected="true"]')?.textContent?.includes('Graph'));
  await page.evaluate(() => window.history.forward());
  await page.waitForFunction(() => document.querySelector('[role="tab"][aria-selected="true"]')?.textContent?.includes('Pages'));
  assert.deepEqual(errors, []);
});

test('a page id shows loading, keeps the rest of the address and takes one step in history', async (t) => {
  const lookup = gate();
  const { page, calls, errors } = await open(t, '/knowledge?view=pages', {
    answers: (_, url) => url.pathname === '/api/wiki/by-id/w1' ? { wait: lookup.wait, body: { slug: 'page-1' } } : undefined,
  });
  const search = page.getByRole('textbox', { name: 'Search Knowledge' });
  await search.waitFor();
  const before = await place(page);
  await page.evaluate(() => (window as any).__deftRouter.push('/knowledge?view=pages&id=w1&type=entity'));
  try {
    await page.getByRole('status', { name: 'Loading page' }).waitFor();
    assert.equal(await search.count(), 0);
  } finally {
    lookup.open();
  }
  await page.getByRole('heading', { level: 1, name: 'Beacon architecture' }).waitFor();
  assert.equal(await at(page), '/knowledge?view=pages&type=entity&slug=page-1');
  assert.equal((await place(page))[1], before[1] + 1);
  await page.goBack();
  await search.waitFor();
  assert.equal(await at(page), '/knowledge?view=pages');
  assert.equal(calls.filter((c) => c === 'GET /api/wiki/by-id/w1').length, 1);
  assert.deepEqual(errors, []);
});

test('an unavailable page id shows the missing page and Back clears the id', async (t) => {
  const { page, calls, errors } = await open(t, '/knowledge?id=gone', {
    answers: (_, url) => url.pathname === '/api/wiki/by-id/gone' ? { status: 404 } : undefined,
  });
  await page.getByRole('heading', { name: 'Page unavailable' }).waitFor();
  assert.equal(await page.getByRole('button', { name: 'Try again' }).count(), 0);
  assert.ok(!calls.includes('GET /api/wiki/graph'));
  await page.getByRole('status').getByRole('button', { name: 'Back to Knowledge' }).click();
  await reached(page, (url) => url === '/knowledge');
  await page.locator('[data-graph-drawing]').waitFor();
  assert.deepEqual(errors, []);
});

test('Back from an unavailable page id goes to the list it was opened from', async (t) => {
  for (const status of [404, 403]) {
    const { page, errors } = await open(t, '/knowledge?view=pages', {
      answers: (_, url) => url.pathname === '/api/wiki/by-id/gone' ? { status } : undefined,
    });
    const search = page.getByRole('textbox', { name: 'Search Knowledge' });
    await search.waitFor();
    const before = await place(page);
    await page.evaluate(() => (window as any).__deftRouter.push('/knowledge?view=pages&id=gone'));
    await page.getByRole('heading', { name: 'Page unavailable' }).waitFor();
    assert.equal(await page.getByRole('button', { name: 'Try again' }).count(), 0);
    await page.getByRole('status').getByRole('button', { name: 'Back to Knowledge' }).click();
    await search.waitFor();
    assert.deepEqual((await place(page)).slice(0, 2), before.slice(0, 2));
    assert.deepEqual(errors, []);
  }
});

test('Back before the address has the slug of a page id shows the list, not the page', async (t) => {
  const { page, errors } = await open(t, '/knowledge?view=pages', {
    answers: (_, url) => url.pathname === '/api/wiki/by-id/w1' ? { body: { slug: 'page-1' } } : undefined,
  });
  const search = page.getByRole('textbox', { name: 'Search Knowledge' });
  await search.waitFor();
  // The address is written late, as after a long transition.
  await page.evaluate(() => {
    const router = (window as any).__deftRouter;
    router.replace = (to: string) => { (window as any).__asked = to; };
    router.push('/knowledge?view=pages&id=w1');
  });
  await page.waitForFunction(() => (window as any).__asked === '/knowledge?view=pages&slug=page-1');
  await page.goBack();
  await search.waitFor();
  assert.equal(await page.getByRole('heading', { name: 'Beacon architecture' }).count(), 0);
  assert.deepEqual(errors, []);
});

test('a failed page id lookup can be tried again and opens beside the map when requested', async (t) => {
  let attempts = 0;
  const { page, errors } = await open(t, '/knowledge?view=graph&id=w1', {
    answers: (_, url) => {
      if (url.pathname === '/api/wiki/by-id/w1') return ++attempts === 1 ? { status: 500 } : { body: { slug: 'page-1' } };
    },
  });
  await page.getByRole('heading', { name: "Couldn't load this page" }).waitFor();
  await page.getByRole('button', { name: 'Try again' }).click();
  await page.locator('aside[data-map-panel]').getByRole('heading', { name: 'Beacon architecture' }).waitFor();
  assert.equal(await at(page), '/knowledge?view=graph&slug=page-1');
  assert.equal(attempts, 2);
  assert.deepEqual(errors, []);
});

test('a slug takes precedence over a page id, including when the page closes', async (t) => {
  const { page, calls, errors } = await open(t, '/knowledge?slug=page-1&id=w2');
  await page.getByRole('heading', { level: 1, name: 'Beacon architecture' }).waitFor();
  await page.getByRole('button', { name: 'Back to Knowledge' }).click();
  await reached(page, (url) => url === '/knowledge');
  assert.ok(!calls.some((c) => c.includes('/by-id/')));
  assert.deepEqual(errors, []);
});

test('a link by page id waits for a draft to be discarded', async (t) => {
  const { page, calls, errors } = await open(t, '/knowledge?slug=page-1', {
    answers: (method, url) => url.pathname === '/api/wiki/by-id/w2' ? { body: { slug: 'page-2' } } : two(method, url),
  });
  await linkBeside(page, '/knowledge?id=w2');
  await page.getByRole('button', { name: 'Edit', exact: true }).click();
  const text = page.getByRole('textbox', { name: 'Content' });
  await text.fill('Two queues now.');
  const link = page.getByRole('link', { name: 'general' });
  const asked = page.getByRole('dialog', DISCARD);
  await link.click();
  await asked.getByRole('button', { name: 'Keep writing' }).click();
  assert.equal(await text.inputValue(), 'Two queues now.');
  assert.ok(!calls.includes('GET /api/wiki/by-id/w2'));
  await link.click();
  await asked.getByRole('button', { name: 'Discard' }).click();
  await page.getByRole('heading', { level: 1, name: 'Launch plan' }).waitFor();
  assert.equal(await at(page), '/knowledge?slug=page-2');
  assert.deepEqual(errors, []);
});

test('links: ?view=graph&slug= opens the page beside the map, ?slug= the whole page, ?type= the list', async (t) => {
  const beside = await open(t, '/knowledge?view=graph&slug=page-1', { width: 1440, height: 900 });
  await beside.page.locator('aside[data-map-panel]').getByRole('heading', { level: 2, name: 'Beacon architecture' }).waitFor();
  await beside.page.locator('[data-graph-drawing]').waitFor();

  const whole = await open(t, '/knowledge?slug=page-1', { width: 1440, height: 900 });
  await whole.page.getByRole('heading', { level: 1, name: 'Beacon architecture' }).waitFor();
  assert.equal(whole.calls.filter((c) => c === 'GET /api/wiki/graph').length, 0, 'the map under the whole page is not fetched');
  assert.equal(whole.calls.filter((c) => c === 'GET /api/wiki').length, 0, 'nor the list');

  const overList = await open(t, '/knowledge?view=pages&slug=page-1', { width: 1440, height: 900 });
  await overList.page.getByRole('heading', { level: 1, name: 'Beacon architecture' }).waitFor();
  await overList.page.waitForTimeout(300);
  assert.equal(overList.calls.filter((c) => c === 'GET /api/wiki').length, 0, 'the list under a whole page is not fetched');

  const list = await open(t, '/knowledge?type=decision', { width: 1440, height: 900 });
  await list.page.getByRole('textbox', { name: 'Search Knowledge' }).waitFor();
  assert.equal(await list.page.getByRole('tab', { name: 'Pages' }).getAttribute('aria-selected'), 'true');
  assert.equal(list.calls.filter((c) => c === 'GET /api/wiki/graph').length, 0, 'the hidden map is not fetched');
  assert.deepEqual([...beside.errors, ...whole.errors, ...overList.errors, ...list.errors], []);
});

test('the map is fetched once, starts as loading, and keeps its channel in the address for the page and Back', async (t) => {
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  const { page, errors, calls } = await open(t, '/knowledge', {
    width: 1440, height: 900,
    answers: (_m, url) => (url.pathname === '/api/wiki/graph' && url.searchParams.get('mode') === 'org' ? { body: GRAPH, wait: held } : undefined),
  });
  await page.getByRole('status', { name: 'Loading graph' }).waitFor();
  assert.equal(await page.getByText('No graph data').count(), 0, 'never empty before the first answer');
  release();
  await page.getByRole('button', { name: BEACON }).waitFor();
  assert.equal(calls.filter((c) => c === 'GET /api/wiki/graph').length, 1, 'the channels loading do not fetch the company map again');
  assert.equal(calls.filter((c) => c === 'GET /api/wiki').length, 0, 'the hidden list is not fetched');

  await page.getByRole('button', { name: 'Channel', exact: true }).click();
  await page.waitForFunction(() => window.location.search.includes('graphMode=space') && window.location.search.includes('space_id=s1'));
  await page.getByRole('button', { name: 'Include company memory' }).click();
  await page.waitForFunction(() => window.location.search.includes('include_org=false'));
  await page.getByRole('button', { name: BEACON }).click();
  await page.waitForFunction(() => window.location.search.includes('slug=page-1'));
  const opened = await page.evaluate(() => window.location.search);
  assert.match(opened, /graphMode=space/);
  assert.match(opened, /space_id=s1/);
  assert.match(opened, /include_org=false/);
  await page.evaluate(() => window.history.back());
  await page.locator('aside[data-map-panel]').waitFor({ state: 'detached' });
  assert.equal(await page.getByRole('button', { name: 'Include company memory' }).getAttribute('aria-pressed'), 'false', 'Back keeps the channel map as it was');
  assert.deepEqual(errors, []);
});

for (const [width, sheet] of [[767, true], [768, false]] as const) test(`${width} px: a page pressed on the map opens in ${sheet ? 'a sheet' : 'a side panel'}`, async (t) => {
  const { page, errors } = await open(t, '/knowledge', { width, height: 900, touch: sheet });
  await page.getByRole('button', { name: BEACON }).click();
  if (sheet) {
    const dialog = page.getByRole('dialog');
    await dialog.getByRole('heading', { level: 2, name: 'Beacon architecture' }).waitFor();
    assert.equal(await page.locator('aside[data-map-panel]').count(), 0);
    await dialog.getByRole('button', { name: 'Back to map' }).click();
    await dialog.waitFor({ state: 'detached' });
  } else {
    await page.locator('aside[data-map-panel]').getByRole('heading', { level: 2, name: 'Beacon architecture' }).waitFor();
    assert.equal(await page.getByRole('dialog').count(), 0);
  }
  assert.ok(await page.locator('[data-graph-drawing]').isVisible());
  assert.deepEqual(errors, []);
});

for (const theme of ['light', 'dark'] as const) test(`${theme}: a made link is solid, a found line dashed, both 3:1; a tap pins a reason until the map is tapped`, async (t) => {
  const { page, errors } = await open(t, '/knowledge', { width: 1280, height: 800, touch: true, theme, answers: kinds });
  await page.locator('line[data-line-kind="same_message"]').waitFor({ state: 'attached' });
  assert.equal(await page.locator('line[data-line-kind="link"]').getAttribute('stroke-dasharray'), null);
  assert.ok(await page.locator('line[data-line-kind="same_message"]').getAttribute('stroke-dasharray'));
  await page.getByText('showing 3 of 12 pages · 2 connections').waitFor();
  const key = await page.locator('[data-graph-legend]').innerText();
  assert.match(key, /Linked by a person or AI/);
  assert.match(key, /Found by Deft/);
  assert.equal(await page.locator('[data-graph-no-lines]').count(), 0);
  assert.equal(await page.locator('line[data-line-spot]').first().getAttribute('stroke-width'), '44', 'a finger gets 44 px on a line');
  await page.getByText('Point at or tap a line, or focus a page, to see its connections.').waitFor();

  const read = await page.evaluate(() => ({
    lines: [...document.querySelectorAll('line[data-line-kind]')].map((el) => ({ stroke: getComputedStyle(el).stroke, opacity: getComputedStyle(el).strokeOpacity })),
    ground: getComputedStyle(document.querySelector('[data-graph-card]')!).backgroundColor,
  }));
  for (const line of read.lines) assert.ok(contrast(line.stroke, read.ground) >= 3 && Number(line.opacity) === 1, `${line.stroke} at ${line.opacity} on ${read.ground}`);
  // Each name has a halo in the card's colour, about 4 px on screen, drawn under its ink: a line passes behind the words.
  const halos = await page.evaluate(() => [...document.querySelectorAll('[data-graph-drawing] text[data-name]')].map((el) => {
    const style = getComputedStyle(el);
    return { stroke: style.stroke, order: style.paintOrder, join: style.strokeLinejoin, width: parseFloat(style.strokeWidth) * (el as SVGTextElement).getScreenCTM()!.a };
  }));
  assert.ok(halos.length > 0);
  for (const halo of halos) {
    assert.equal(halo.stroke, read.ground, 'the halo is the card colour');
    assert.match(halo.order, /^stroke/);
    assert.equal(halo.join, 'round');
    assert.ok(halo.width >= 3.5 && halo.width <= 4.5, `a halo of ${halo.width}px`);
  }

  const spot = await box(page.locator('line[data-line-spot]').nth(1));
  await page.touchscreen.tap(spot.x + spot.width / 2, spot.y + spot.height / 2);
  const reason = page.locator('[data-graph-reason]');
  await reason.getByText(/Both come from the same message in #launch\./).waitFor();
  assert.match(await reason.innerText(), /Beacon architecture and Launch plan/);
  await page.waitForTimeout(400);
  assert.match(await reason.innerText(), /#launch/, 'the reason stays after the finger lifts');
  // The readout has its own strip: it lies over no page.
  const [strip, drawing] = [await box(page.locator('[data-graph-readout]')), await box(page.locator('[data-graph-drawing]'))];
  assert.ok(strip.y >= drawing.y + drawing.height - 1, 'under the drawing, not on it');

  const empty = await box(page.locator('[data-graph-drawing]'));
  await page.touchscreen.tap(empty.x + 6, empty.y + empty.height - 6);
  await page.waitForFunction(() => !document.querySelector('[data-graph-reason]')?.textContent?.includes('#launch'));
  assert.deepEqual(errors, []);
});

test('with a page open, every line stays 3:1 and can be pressed; its own lines are wider', async (t) => {
  const { page, errors } = await open(t, '/knowledge', {
    width: 1440, height: 900,
    answers: (_m, url) => (url.pathname === '/api/wiki/graph' ? { body: hub(12, 11) }
      : url.pathname.startsWith('/api/wiki/n-') ? { body: { ...DETAIL, slug: url.pathname.split('/').at(-1), title: 'Customer call notes' } } : undefined),
  });
  await page.locator('svg [role="button"]').nth(11).waitFor();
  await page.locator('svg [role="button"]').nth(3).click();
  await page.locator('aside[data-map-panel]').waitFor();
  type Read = { lines: { stroke: string; opacity: string; active: boolean; width: number }[]; spots: string[]; ground: string };
  const read: Read = await page.evaluate((): Read => ({
    lines: [...document.querySelectorAll('line[data-line-kind]')].map((el) => ({ stroke: getComputedStyle(el).stroke, opacity: getComputedStyle(el).strokeOpacity, active: el.hasAttribute('data-line-active'), width: parseFloat(getComputedStyle(el).strokeWidth) * (el as SVGLineElement).getScreenCTM()!.a })),
    spots: [...document.querySelectorAll('line[data-line-spot]')].map((el) => getComputedStyle(el).display),
    ground: getComputedStyle(document.querySelector('[data-graph-card]')!).backgroundColor,
  }));
  assert.ok(read.lines.some((l) => l.active) && read.lines.some((l) => !l.active));
  for (const line of read.lines) assert.ok(contrast(line.stroke, read.ground) >= 3 && Number(line.opacity) === 1, `${line.stroke} at ${line.opacity}`);
  const widths = (active: boolean) => read.lines.filter((l) => l.active === active).map((l) => Math.round(l.width * 10) / 10);
  assert.ok(Math.min(...widths(true)) > Math.max(...widths(false)), `its lines ${widths(true)} px, the rest ${widths(false)} px`);
  assert.ok(read.spots.every((d) => d !== 'none'), 'every line can still be pressed');
  assert.deepEqual(errors, []);
});

for (const rests of [false, true]) test(`the map by keyboard: a page with the focus lists its lines, and the focus wins over a line pressed before${rests ? ', with the pointer still resting on it' : ''}`, async (t) => {
  const { page, errors } = await open(t, '/knowledge?view=graph', { answers: kinds });
  const node = page.getByRole('button', { name: BEACON });
  await node.waitFor();
  const spot = await box(page.locator('line[data-line-spot]').nth(1));
  await page.mouse.click(spot.x + spot.width / 2, spot.y + spot.height / 2);
  if (!rests) await page.mouse.move(2, 2);
  await page.locator('[data-graph-reason]').getByText(/Beacon architecture and Launch plan/).waitFor();
  await page.getByRole('button', { name: 'Refresh' }).focus();
  for (let i = 0; i < 12 && !(await node.evaluate((el: Element) => el === document.activeElement)); i += 1) await page.keyboard.press('Tab');
  await page.waitForTimeout(300);
  const said = await page.locator('[data-graph-reason]').innerText();
  assert.doesNotMatch(said, /Beacon architecture and Launch plan/, 'the line under the pointer does not speak over the page');
  assert.match(said, /Pricing principles: One page links to the other\./);
  assert.match(said, /Launch plan: Both come from the same message in #launch\./);
  assert.equal(await page.locator('[data-neighbour]').count(), 2);
  assert.equal(await page.locator('[data-graph-node="page-1"][data-active]').count(), 1, 'the page with the focus is the one shown');
  assert.deepEqual(errors, []);
});

test('360 px: a hub with the focus keeps the names of its 150 neighbours apart', async (t) => {
  const { page, errors } = await open(t, '/knowledge?view=graph', { width: 360, height: 800, touch: true, answers: (_m, url) => (url.pathname === '/api/wiki/graph' ? { body: hub(200, 150) } : undefined) });
  await page.locator('svg [role="button"]').nth(199).waitFor();
  await page.getByRole('button', { name: 'Refresh' }).focus();
  await page.keyboard.press('Tab');
  await page.getByRole('button', { name: /^Pricing principles \(/ }).evaluate((el: SVGGElement) => el.focus());
  await page.waitForTimeout(200);
  const seen = await drawn(page);
  const over = seen.names.flatMap((a: any, i: number) => seen.names.slice(i + 1).filter((b: any) => a.left < b.right - 0.5 && a.right > b.left + 0.5 && a.top < b.bottom - 0.5 && a.bottom > b.top + 0.5).map((b: any) => `${a.words} / ${b.words}`));
  assert.deepEqual(over, [], 'no name over another');
  assert.ok(seen.names.some((n: any) => n.words === 'Pricing principles'), 'the focused page keeps its name');
  assert.deepEqual(errors, []);
});

test('pages with no lines say so plainly', async (t) => {
  const { page, errors } = await open(t, '/knowledge', { answers: eight });
  const note = page.locator('[data-graph-no-lines]');
  await note.getByText('None of these pages are linked yet.').waitFor();
  assert.doesNotMatch(await note.innerText(), /Related pages/);
  assert.equal(await page.getByText(/showing \d+ of/).count(), 0, 'nothing was left out');
  assert.equal(await page.locator('[data-graph-readout]').count(), 0, 'no line, nothing to explain');
  assert.deepEqual(errors, []);
});

const TWO_CHANNELS = [{ id: 's1', name: 'general', type: 'public' }, { id: 's2', name: 'launch', type: 'public' }];
/** Two channels, and every map asked for is noted with its scope. */
const channelsNoted = (asked: string[], more?: Answers): Answers => (method, url) => {
  if (url.pathname === '/api/spaces') return { body: TWO_CHANNELS };
  if (url.pathname === '/api/wiki/graph') asked.push(url.search);
  return more?.(method, url);
};

test('1000 px: after a whole page and Back to Knowledge, a page opened on the map lies over it and the map is out of reach', async (t) => {
  const { page, errors } = await open(t, '/knowledge?slug=page-1', { width: 1000, height: 800 });
  await page.getByRole('heading', { level: 1, name: 'Beacon architecture' }).waitFor();
  await page.getByRole('button', { name: /Back to Knowledge/ }).click();
  await page.getByRole('button', { name: BEACON }).click();
  await page.locator('aside[data-map-panel]').getByRole('heading', { level: 2 }).waitFor();
  await page.waitForFunction(() => document.querySelector('[data-graph-card]')?.hasAttribute('inert'));
  assert.deepEqual(errors, []);
});

test('a link to a channel\'s map asks for that map only, once', async (t) => {
  const asked: string[] = [];
  const { page, errors } = await open(t, '/knowledge?view=graph&graphMode=space&space_id=s2&include_org=false', { width: 1440, height: 900, answers: channelsNoted(asked) });
  await page.getByRole('button', { name: BEACON }).waitFor();
  await page.waitForFunction(() => document.querySelectorAll('select[aria-label="Channel for the graph"] option').length === 2);
  await page.waitForTimeout(300);
  assert.equal(await page.locator('select[aria-label="Channel for the graph"]').inputValue(), 's2');
  assert.deepEqual(asked, ['?mode=space&space_id=s2&include_org=false']);
  assert.deepEqual(errors, []);
});

for (const how of ['Back to map', 'the browser\'s Back'] as const) test(`a channel chosen with a page open beside the map stays chosen after ${how}`, async (t) => {
  const asked: string[] = [];
  const { page, errors } = await open(t, '/knowledge?view=graph&graphMode=space&space_id=s1&include_org=true', { width: 1440, height: 900, answers: channelsNoted(asked) });
  await page.getByRole('button', { name: BEACON }).click();
  const panel = page.locator('aside[data-map-panel]');
  await panel.getByRole('heading', { level: 2 }).waitFor();
  await page.waitForFunction(() => window.location.search.includes('slug=page-1'));
  await page.locator('select[aria-label="Channel for the graph"]').selectOption('s2');
  await page.waitForFunction(() => window.location.search.includes('space_id=s2'));
  await panel.getByRole('heading', { level: 2 }).waitFor();
  if (how === 'Back to map') await panel.getByRole('button', { name: 'Back to map' }).click();
  else await page.evaluate(() => window.history.back());
  await panel.waitFor({ state: 'detached' });
  await page.waitForFunction(() => window.location.search.includes('space_id=s2') && !window.location.search.includes('slug='));
  await page.waitForTimeout(300);
  assert.match(await page.evaluate(() => window.location.search), /space_id=s2/, 'the address keeps the channel chosen');
  assert.equal(await page.locator('select[aria-label="Channel for the graph"]').inputValue(), 's2');
  assert.match(asked.at(-1)!, /space_id=s2/, 'the map shown is the channel chosen');
  assert.equal(asked.filter((q) => q.includes('space_id=s1')).length, 1, 'the first channel is not asked for again');
  assert.deepEqual(errors, []);
});

test('while the map loads again, and after it fails, the open page offers no lines of the old map', async (t) => {
  let release!: () => void;
  let failing = false;
  const { page, errors } = await open(t, '/knowledge', {
    width: 1440, height: 900,
    answers: (_m, url) => {
      if (url.pathname !== '/api/wiki/graph') return undefined;
      if (!failing) return { body: KINDS };
      return { status: 500, body: { error: 'Failed to fetch graph', code: 'INTERNAL_ERROR' }, wait: new Promise<void>((resolve) => { release = resolve; }) };
    },
  });
  await page.getByRole('button', { name: BEACON }).click();
  const list = page.locator('aside [data-map-connections]');
  await list.getByRole('heading', { name: 'On the map (2)' }).waitFor();
  failing = true;
  await page.locator('[data-graph-card]').getByRole('button', { name: 'Refresh' }).click();
  await page.getByRole('status', { name: 'Loading graph' }).waitFor();
  assert.equal(await list.count(), 0, 'no old lines while the map loads');
  release();
  await page.getByText('The graph could not be loaded.').waitFor();
  assert.equal(await list.count(), 0, 'no old lines after it failed');
  assert.ok(await page.locator('aside[data-map-panel]').isVisible(), 'the page itself stays open');
  assert.deepEqual(errors, []);
});

for (const [width, height] of [[1280, 800], [360, 800]] as const) test(`${width} px: a page with many lines: the strip under the map shows what fits and counts the rest, with nothing to scroll`, async (t) => {
  const { page, errors } = await open(t, '/knowledge?view=graph', { width, height, answers: (_m, url) => (url.pathname === '/api/wiki/graph' ? { body: hub(12, 11) } : undefined) });
  await page.locator('svg [role="button"]').nth(11).waitFor();
  const hubNode = page.getByRole('button', { name: /^Pricing principles \(/ });
  await page.getByRole('button', { name: 'Refresh' }).focus();
  for (let i = 0; i < 14 && !(await hubNode.evaluate((el: Element) => el === document.activeElement)); i += 1) await page.keyboard.press('Tab');
  const reason = page.locator('[data-graph-reason]');
  await reason.getByText(/more: open the page to see them all\./).waitFor();
  await page.waitForTimeout(200);
  const strip = await page.locator('[data-graph-readout]').evaluate((el: HTMLElement) => ({ scroll: el.scrollHeight, client: el.clientHeight }));
  assert.ok(strip.scroll <= strip.client + 1, `the strip holds ${strip.scroll}px in ${strip.client}px`);
  assert.match(await reason.innerText(), /Pricing principles/);
  assert.deepEqual(errors, []);
});

test('Ask\'s channel on the Pages tab does not write the map\'s scope into the address', async (t) => {
  const asked: string[] = [];
  const { page, errors } = await open(t, '/knowledge?view=pages', { width: 1440, height: 900, answers: channelsNoted(asked) });
  await page.getByRole('textbox', { name: 'Search Knowledge' }).waitFor();
  await page.getByRole('combobox', { name: 'Ask from' }).selectOption('channel');
  await page.waitForFunction(() => document.querySelectorAll('select[aria-label="Channel to ask about"] option').length === 2);
  await page.getByRole('combobox', { name: 'Channel to ask about' }).selectOption('s2');
  await page.getByRole('button', { name: 'Include company', exact: true }).click();
  await page.waitForTimeout(300);
  assert.equal(await page.evaluate(() => window.location.search), '?view=pages');
  assert.deepEqual(asked, [], 'the hidden map is not fetched');
  assert.deepEqual(errors, []);
});

/** A server that keeps one page for each Idempotency-Key, and can lose its answer after the page is stored. */
async function storingServer(page: any) {
  const stored = new Map<string, any>();
  const state = { lose: false, sent: 0 };
  await page.route('**/api/wiki', async (route: any) => {
    if (route.request().method() !== 'POST') return route.fallback();
    const key = await route.request().headerValue('idempotency-key') ?? `none-${state.sent}`;
    state.sent += 1;
    if (!stored.has(key)) stored.set(key, route.request().postDataJSON());
    if (state.lose) return route.abort();
    return route.fulfill({ status: 201, contentType: 'application/json', body: JSON.stringify({ id: key, slug: 'new' }) });
  });
  return { stored, state };
}

for (const { width, height, touch, theme } of [{ width: 390, height: 844, touch: true, theme: 'light' }, { width: 1440, height: 700, touch: false, theme: 'dark' }] as const) {
  test(`${width} px: a new page whose answer was lost says so above the buttons, and pressing Create again makes no second one`, async (t) => {
    const { page, errors } = await open(t, '/knowledge?view=pages', { width, height, touch, theme });
    const { stored, state } = await storingServer(page);
    for (let round = 1; round <= 5; round += 1) {
      stored.clear();
      state.lose = true;
      await newPage(page);
      const form = page.getByRole('dialog');
      const create = form.getByRole('button', { name: 'Create', exact: true });
      await form.getByRole('textbox', { name: 'Title' }).fill('Desk hours');
      await form.getByRole('textbox', { name: 'Content' }).fill('The desk opens at nine.');
      await form.getByRole('textbox', { name: 'Title' }).scrollIntoViewIfNeeded();
      await create.click();
      const said = form.getByRole('alert').filter({ hasText: 'The page could not be created. What you wrote is still here.' });
      await said.waitFor();
      // Seen without scrolling: nothing lies over its middle, and it ends above the buttons.
      const at = await box(said);
      assert.ok(await said.evaluate((el: Element) => { const r = el.getBoundingClientRect(); const top = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2); return top === el || el.contains(top); }), 'the words are not covered');
      assert.ok(at.y >= 0 && at.y + at.height <= (await box(create)).y + 1, 'they stand above the buttons');
      await create.click();
      await page.waitForFunction(() => !document.querySelector('[role="dialog"] [aria-busy="true"]'));
      assert.equal(stored.size, 1, `round ${round}: the same text is the same request`);

      // A changed text is a new page, and it too is made once.
      await form.getByRole('textbox', { name: 'Content' }).fill('The desk opens at ten.');
      await create.click();
      await page.waitForFunction(() => !document.querySelector('[role="dialog"] [aria-busy="true"]'));
      state.lose = false;
      await create.click();
      await form.waitFor({ state: 'detached' });
      assert.deepEqual([...stored.values()].map((body) => body.content), ['The desk opens at nine.', 'The desk opens at ten.'], `round ${round}`);
      assert.equal(state.sent, 4 * round);
    }
    // Made and answered: the same words written once more are another page.
    await newPage(page);
    await page.getByRole('textbox', { name: 'Title' }).fill('Desk hours');
    await page.getByRole('textbox', { name: 'Content' }).fill('The desk opens at ten.');
    await page.getByRole('dialog').getByRole('button', { name: 'Create', exact: true }).click();
    await page.getByRole('dialog').waitFor({ state: 'detached' });
    assert.equal(stored.size, 3);
    assert.deepEqual(errors, []);
  });
}

/** What Activity, Stats, Doctor and Ask name, each a way to a page. */
const namesPages: Answers = (method, url) => {
  const row = { id: 'w1', slug: 'page-1', title: PAGES[1]!.title, type: 'entity', scope: 'org', confidence: 0.3 };
  if (url.pathname === '/api/wiki/log') return { body: { entries: [{ id: 'l1', operation: 'update', page_title: row.title, page_slug: row.slug, details: null, performed_by: 'u-priya', performed_by_name: 'Priya Shah', created_at: PAGES[1]!.updated_at }] } };
  if (url.pathname === '/api/wiki/stats') return { body: { total: 8, total_links: 2, by_type: {}, by_confidence: {}, recent_ops: {}, needs_review: [row] } };
  if (url.pathname === '/api/wiki/doctor') return { body: { summary: {}, issues: { low_confidence: [row], stale: [], orphaned: [], contradictions: [] } } };
  if (method === 'POST' && url.pathname === '/api/wiki/ask') return { body: { answer: 'One queue [1].', mode: 'answered', model: null, sources: [{ index: 1, source_type: 'wiki_page', source_id: 'w1', title: row.title, excerpt: '', score: 0.9, scope: 'org', confidence: 1, slug: row.slug, type: 'entity', summary: null, space_id: null, origin_space_id: null, origin_message_id: null, created_via: null }] } };
  return undefined;
};

for (const view of ['pages', 'ask', 'activity', 'stats', 'doctor'] as const) test(`a page opened from ${view} has its own address: a reload keeps it, and Back returns to ${view}`, async (t) => {
  const tab = view === 'ask' ? 'pages' : view;
  const { page, errors } = await open(t, `/knowledge?view=${tab}`, { answers: namesPages });
  if (view === 'ask') {
    await page.getByRole('textbox', { name: 'Ask what the workspace knows' }).fill('What about queues?');
    await page.keyboard.press('Enter');
  }
  const way = view === 'pages' ? page.locator('[data-wiki-row]').nth(1).getByRole('button').first()
    : view === 'ask' ? page.locator('.deft-soft-card').getByRole('button', { name: PAGES[1]!.title, exact: true }).first()
    : page.getByRole('button', { name: new RegExp(PAGES[1]!.title) }).first();
  await way.click();
  const heading = page.getByRole('heading', { level: 1, name: PAGES[1]!.title });
  await heading.waitFor();
  const address = () => page.evaluate(() => Object.fromEntries(new URLSearchParams(window.location.search)));
  await page.waitForFunction(() => window.location.search.includes('slug='));
  assert.deepEqual(await address(), { view: tab, slug: 'page-1' });
  await page.reload();
  await heading.waitFor();
  await page.goBack();
  await heading.waitFor({ state: 'detached' });
  assert.deepEqual(await address(), { view: tab });
  assert.equal(await page.getByRole('tab', { selected: true }).innerText(), { pages: 'Pages', activity: 'Activity', stats: 'Stats', doctor: 'Doctor' }[tab]);
  assert.deepEqual(errors, []);
});

test('a page opened from a filtered list and closed again leaves the filter as it was chosen; a linked page is a step of its own', async (t) => {
  const { page, errors } = await open(t, '/knowledge?type=decision', { answers: (_m, url) => (url.pathname === '/api/wiki/page-1'
    ? { body: { ...DETAIL, linked_pages: [{ slug: 'page-2', title: 'Launch plan', type: 'concept', summary: null }] } }
    : url.pathname === '/api/wiki/page-2' ? { body: { ...DETAIL, slug: 'page-2', title: 'Launch plan' } } : undefined) });
  await page.getByRole('button', { name: /^Type:/ }).click();
  await page.getByRole('menu').getByText('Entities').click();
  await page.locator('[data-wiki-row]').nth(1).getByRole('button').first().click();
  await page.getByRole('heading', { level: 1, name: PAGES[1]!.title }).waitFor();
  await page.getByRole('button', { name: /Launch plan/ }).click();
  await page.getByRole('heading', { level: 1, name: 'Launch plan' }).waitFor();
  await page.waitForFunction(() => window.location.search.includes('slug=page-2'));
  await page.goBack();
  await page.getByRole('heading', { level: 1, name: PAGES[1]!.title }).waitFor();
  await page.getByRole('button', { name: 'Back to Knowledge' }).click();
  await page.locator('[data-wiki-row]').first().waitFor();
  assert.match(await page.getByRole('button', { name: /^Type:/ }).innerText(), /Entit/);
  assert.deepEqual(errors, []);
});

test('leaving a page that is being edited asks only when something was typed', async (t) => {
  const { page, errors } = await open(t, '/knowledge?view=pages');
  await page.locator('[data-wiki-row]').nth(1).getByRole('button').first().click();
  const text = page.getByRole('textbox', { name: 'Content' });
  const asked = page.getByRole('dialog', { name: 'Discard what you wrote?' });
  const edit = () => page.getByRole('button', { name: 'Edit', exact: true }).click();
  // Nothing typed, or typed and taken back: it closes at once.
  await edit();
  await text.fill('x');
  await text.fill(DETAIL.content);
  await page.getByRole('button', { name: 'Cancel' }).click();
  await text.waitFor({ state: 'detached' });
  assert.equal(await asked.count(), 0);

  await edit();
  for (const name of ['Cancel', 'Back to Knowledge']) {
    await text.fill('Two queues now.');
    await page.getByRole('button', { name }).click();
    await asked.waitFor();
    assert.ok(await asked.getByRole('button', { name: 'Keep writing' }).evaluate((el: Element) => new Promise((done) => requestAnimationFrame(() => done(el === document.activeElement)))), 'the safe answer has the focus');
    await page.keyboard.press('Escape');
    await asked.waitFor({ state: 'detached' });
    assert.equal(await text.inputValue(), 'Two queues now.', `${name}: the words are still there`);
  }
  await page.getByRole('button', { name: 'Back to Knowledge' }).click();
  await asked.getByRole('button', { name: 'Discard' }).click();
  await page.locator('[data-wiki-row]').first().waitFor();
  assert.deepEqual(errors, []);
});

test('390 px: Escape on the sheet over the map asks before typed words go', async (t) => {
  const { page, errors } = await open(t, '/knowledge?view=graph&slug=page-1', { width: 390, height: 844, touch: true });
  const sheet = page.getByRole('dialog', { name: PAGES[1]!.title });
  await sheet.getByRole('button', { name: 'Edit', exact: true }).click();
  const text = sheet.getByRole('textbox', { name: 'Content' });
  await text.fill('Two queues now.');
  await page.keyboard.press('Escape');
  const asked = page.getByRole('dialog', { name: 'Discard what you wrote?' });
  await asked.getByRole('button', { name: 'Keep writing' }).click();
  await asked.waitFor({ state: 'detached' });
  assert.equal(await text.inputValue(), 'Two queues now.');
  await page.keyboard.press('Escape');
  await asked.getByRole('button', { name: 'Discard' }).click();
  await sheet.waitFor({ state: 'detached' });
  assert.deepEqual(errors, []);
});

test('Activity says who made each change, and has a new one without a reload', async (t) => {
  const at = new Date(Date.now() - 60 * 60 * 1000).toISOString();
  const entry = (id: string, operation: string, more: object) => ({ id, operation, page_title: PAGES[0]!.title, page_slug: 'page-0', details: null, performed_by: 'u1', performed_by_name: 'Priya Shah', created_at: at, ...more });
  const entries = [
    entry('l4', 'reverse', { performed_by_name: 'Jonas Weber' }),
    entry('l3', 'update', { details: { by_agent: true, updated_fields: ['content'] } }),
    entry('l2b', 'update', { performed_by_name: 'Scout', performed_by_kind: 'agent', details: { changed_fields: ['title', 'content'], previous_version: 1, version: 2, source_message_id: null } }),
    entry('l2', 'contradiction', { performed_by: 'system', performed_by_name: null, details: { issue: 'contradiction', page_a: { title: 'Hours' }, description: 'Two pages name other hours.' } }),
    entry('l1', 'create', { performed_by: null, performed_by_name: null, details: { type: 'fact', source_message_id: null } }),
  ];
  const { page, errors } = await open(t, '/knowledge?view=activity', { answers: (method, url) => (url.pathname === '/api/wiki/log' ? { body: { entries } }
    : method === 'POST' && url.pathname === '/api/wiki' ? { status: 201, body: { id: 'n', slug: 'n' } } : undefined) });
  const rows = () => page.locator('#knowledge-view .deft-label.ml-auto').evaluateAll((found: HTMLElement[]) => found.map((who) => who.textContent!.replace(/ · .*$/, '')));
  await page.getByText('Jonas Weber').waitFor();
  assert.deepEqual(await rows(), ['Jonas Weber', 'Priya Shah, through an agent', 'Scout', 'Deft', 'Someone']);
  const said = await page.locator('#knowledge-view').innerText();
  for (const words of ['Changed: text', 'Changed: title, text', 'Two pages name other hours.']) assert.ok(said.includes(words), words);
  assert.doesNotMatch(said, /[{}]|source_message|previous_version/);

  // A page made here is in the list at once.
  entries.unshift(entry('l5', 'create', { page_title: 'Desk hours', performed_by_name: 'Mina Sato' }));
  await newPage(page);
  await page.getByRole('textbox', { name: 'Title' }).fill('Desk hours');
  await page.getByRole('textbox', { name: 'Content' }).fill('At nine.');
  await page.getByRole('dialog').getByRole('button', { name: 'Create', exact: true }).click();
  await page.getByText('Mina Sato').waitFor();
  // So is a change made while a page or another tab was open.
  entries.unshift(entry('l6', 'update', { performed_by_name: 'Noor Haddad' }));
  await page.getByRole('button', { name: PAGES[0]!.title }).first().click();
  await page.getByRole('button', { name: 'Back to Knowledge' }).click();
  await page.getByText('Noor Haddad').waitFor();
  entries.unshift(entry('l7', 'reactivate', { performed_by_name: 'Ravi Menon' }));
  await page.getByRole('tab', { name: 'Pages' }).click();
  await page.getByRole('tab', { name: 'Activity' }).click();
  await page.getByText('Ravi Menon').waitFor();
  assert.deepEqual(errors, []);
});

test('the channel panel: an emptied entry says at the field that it needs a text, and nothing is sent', async (t) => {
  const bare = { ...ENTRY, id: 'e2', title: 'Only a title', content: '' };
  const { page, errors, calls } = await open(t, '/panel', { answers: (method, url) => (method === 'PATCH' ? { body: {} }
    : url.pathname === '/api/spaces/s1/knowledge' ? { body: { entries: [ENTRY, bare] } } : undefined) });
  await page.getByText(ENTRY.title).click();
  await page.getByRole('button', { name: 'Edit' }).click();
  const field = page.getByRole('textbox', { name: 'Details' });
  await field.fill('  ');
  await page.getByRole('button', { name: 'Save' }).click();
  const said = page.getByRole('alert').filter({ hasText: 'Write some text. An entry cannot be emptied.' });
  await said.waitFor();
  assert.equal(await field.getAttribute('aria-invalid'), 'true');
  assert.equal(await field.getAttribute('aria-describedby'), await said.getAttribute('id'));
  assert.ok(await field.evaluate((el: Element) => el === document.activeElement), 'the field has the focus');
  assert.deepEqual(calls.filter((call) => call.startsWith('PATCH')), []);
  await field.fill('Ask Sam.');
  assert.equal(await said.count(), 0);
  await page.getByRole('button', { name: 'Save' }).click();
  await field.waitFor({ state: 'detached' });
  // One that never had a text is saved without one.
  await page.getByText(bare.title).click();
  await page.getByRole('button', { name: 'Edit' }).click();
  await page.getByRole('textbox', { name: 'Title' }).fill('A better title');
  await page.getByRole('button', { name: 'Save' }).click();
  await field.waitFor({ state: 'detached' });
  assert.equal(calls.filter((call) => call.startsWith('PATCH')).length, 2);
  assert.deepEqual(errors, []);
});

/** With a session of its own, as in the app: an unanswered request and the list under an @ belong to one. */
const signedIn = async (page: any) => {
  await page.evaluate(() => localStorage.setItem('deft-access-token', `x.${btoa(JSON.stringify({ id: 'u-priya', org_id: 'org-1', sid: 's', exp: 4102444800 }))}.x`));
  await page.reload();
};
const DISCARD = { name: 'Discard what you wrote?' };
/** Where the tab stands: its address and its place in the history. */
const place = (page: any) => page.evaluate(() => [window.location.href, (window as any).navigation.currentEntry.index, (window as any).navigation.entries().length]);
/** A link beside the page, as the side bar has them: it goes through the app's router. */
const linkBeside = (page: any, href = '/chat?space=s1') => page.evaluate((to: string) => {
  const link = document.createElement('a');
  link.href = to;
  link.textContent = 'general';
  link.style.cssText = 'position:fixed;left:0;bottom:0;z-index:60';
  link.onclick = (event) => { event.preventDefault(); (window as any).__deftRouter.push(to); };
  document.body.append(link);
}, href);
const WAYS: Array<[string, (page: any) => Promise<unknown>, (search: string) => boolean]> = [
  ['another page on the map', (page) => page.getByRole('button', { name: 'Launch plan (Concept, 100% confidence)' }).click(), (at) => at.includes('slug=page-2')],
  ['a tab', (page) => page.getByRole('tab', { name: 'Pages' }).click(), (at) => at.includes('view=pages')],
  // As the browser's own button does it. It answers with the step taken or, when it was stopped, not at all.
  ['the browser\'s Back', async (page) => { void page.goBack({ timeout: 1500 }).catch(() => {}); }, (at) => at.startsWith('/knowledge') && !at.includes('slug=')],
  ['a link beside the page', (page) => page.getByRole('link', { name: 'general' }).click(), (at) => at === '/chat?space=s1'],
];
const two: Answers = (method, url) => (method === 'GET' && url.pathname === '/api/wiki/page-2' ? { body: { ...DETAIL, id: 'w2', slug: 'page-2', title: 'Launch plan' } } : undefined);
const at = (page: any) => page.evaluate(() => window.location.pathname + window.location.search);
const reached = async (page: any, there: (search: string) => boolean) => {
  for (let i = 0; i < 60 && !there(await at(page)); i += 1) await page.waitForTimeout(50);
  assert.ok(there(await at(page)), await at(page));
};

for (const [way, go, there] of WAYS) test(`a page with typed words is left by ${way} only after the person said so`, async (t) => {
  const { page, errors } = await open(t, '/knowledge?view=stats', { width: 1440, height: 900, answers: two });
  await page.getByRole('tab', { name: 'Graph' }).click();
  await linkBeside(page);
  await page.getByRole('button', { name: BEACON }).click();
  const panel = page.locator('aside[data-map-panel]');
  const asked = page.getByRole('dialog', DISCARD);
  const text = panel.getByRole('textbox', { name: 'Content' });
  await panel.getByRole('button', { name: 'Edit', exact: true }).click();
  await text.fill('Two queues now.');
  await reached(page, (search) => search.includes('slug=page-1'));
  const before = await place(page);
  // Twice: the second time it asks as the first.
  for (let round = 0; round < 2; round += 1) {
    await go(page);
    await asked.waitFor();
    await asked.getByRole('button', { name: 'Keep writing' }).click();
    await asked.waitFor({ state: 'detached' });
    await page.waitForTimeout(150);
    assert.deepEqual(await place(page), before, 'the address and the history are as before');
    assert.equal(await text.inputValue(), 'Two queues now.');
    assert.equal(await page.getByRole('tab', { selected: true }).innerText(), 'Graph');
  }
  await go(page);
  await asked.getByRole('button', { name: 'Discard' }).click();
  await reached(page, there);
  await text.waitFor({ state: 'detached' });
  assert.equal(await asked.count(), 0);
  assert.deepEqual(errors, []);
});

/** The form covers the page, so what leaves it is the browser's own button or a link pressed without the pointer. */
const PAST_FORM: typeof WAYS = [WAYS[2]!, ['a link of the app', (page) => page.getByRole('link', { name: 'general' }).evaluate((link: HTMLElement) => link.click()), WAYS[3]![2]]];
for (const [way, go, there] of PAST_FORM) test(`the form for a new page is left by ${way} only after the person said so`, async (t) => {
  const { page, errors } = await open(t, '/knowledge?view=stats', { width: 1440, height: 900, answers: two });
  await page.getByRole('tab', { name: 'Graph' }).click();
  await linkBeside(page);
  await page.getByRole('button', { name: BEACON }).click();
  await reached(page, (search) => search.includes('slug=page-1'));
  const form = page.getByRole('dialog', { name: 'Create page' });
  const asked = page.getByRole('dialog', DISCARD);
  const closing = () => page.evaluate(() => !window.dispatchEvent(new Event('beforeunload', { cancelable: true })));
  const start = () => newPage(page);
  const title = form.getByRole('textbox', { name: 'Title' });
  await start();
  await title.fill('Desk hours');
  await form.getByRole('textbox', { name: 'Content' }).fill('Open from ten.');
  const before = await place(page);
  for (let round = 0; round < 2; round += 1) {
    assert.equal(await closing(), true, 'closing the browser tab asks');
    await go(page);
    await asked.waitFor();
    await page.keyboard.press('Escape');
    await asked.waitFor({ state: 'detached' });
    await page.waitForTimeout(150);
    assert.deepEqual(await place(page), before, 'the address and the history are as before');
    assert.equal(await title.inputValue(), 'Desk hours');
  }
  await go(page);
  await asked.getByRole('button', { name: 'Discard' }).click();
  await reached(page, there);
  await form.waitFor({ state: 'detached' });
  assert.equal(await asked.count(), 0);
  assert.equal(await closing(), false);
  assert.deepEqual(errors, []);
});

test('the form for a new page opens with the cursor in its title', async (t) => {
  const { page } = await open(t, '/knowledge?view=stats', { width: 1440, height: 900, answers: two });
  await newPage(page);
  await page.keyboard.type('Desk hours');
  assert.equal(await page.getByRole('dialog').getByRole('textbox', { name: 'Title' }).inputValue(), 'Desk hours');
});

test('the form for a new page asks nothing while it is untouched, or once the page was made', async (t) => {
  for (const made of [false, true]) for (const [, go, there] of PAST_FORM) {
    const { page, errors } = await open(t, '/knowledge?view=stats', { width: 1440, height: 900, answers: (method, url) => (method === 'POST' && url.pathname === '/api/wiki' ? { status: 201, body: { id: 'n', slug: 'n' } } : two(method, url)) });
    await page.getByRole('tab', { name: 'Graph' }).click();
    await linkBeside(page);
    await page.getByRole('button', { name: BEACON }).click();
    await reached(page, (search) => search.includes('slug=page-1'));
    await newPage(page);
    const form = page.getByRole('dialog', { name: 'Create page' });
    await form.getByRole('textbox', { name: 'Title' }).fill('Desk hours');
    if (made) {
      await form.getByRole('textbox', { name: 'Content' }).fill('Open from ten.');
      await form.getByRole('button', { name: 'Create', exact: true }).click();
      await form.waitFor({ state: 'detached' });
    } else await form.getByRole('textbox', { name: 'Title' }).fill('');
    assert.equal(await page.evaluate(() => !window.dispatchEvent(new Event('beforeunload', { cancelable: true }))), false);
    await go(page);
    await reached(page, there);
    assert.equal(await page.getByRole('dialog', DISCARD).count(), 0);
    assert.deepEqual(errors, []);
    await page.close();
  }
});

test('a page that is being edited is left without a question while nothing was changed, or after it was saved', async (t) => {
  for (const [, go, there] of WAYS) for (const saved of [false, true]) {
    const { page, errors } = await open(t, '/knowledge?view=stats', { width: 1440, height: 900, answers: (method, url) => (method === 'PATCH' ? { body: { success: true } } : two(method, url)) });
    await page.getByRole('tab', { name: 'Graph' }).click();
    await linkBeside(page);
    await page.getByRole('button', { name: BEACON }).click();
    const panel = page.locator('aside[data-map-panel]');
    await panel.getByRole('button', { name: 'Edit', exact: true }).click();
    const text = panel.getByRole('textbox', { name: 'Content' });
    await text.fill('Two queues now.');
    if (saved) {
      await panel.getByRole('button', { name: 'Save', exact: true }).click();
      await text.waitFor({ state: 'detached' });
    } else await text.fill(DETAIL.content);
    await reached(page, (search) => search.includes('slug=page-1'));
    await go(page);
    await reached(page, there);
    assert.equal(await page.getByRole('dialog', DISCARD).count(), 0);
    assert.deepEqual(errors, []);
    await page.close();
  }
});

test('a whole page with typed words: Back asks, also from a page opened out of another; closing the browser tab asks while there are changes', async (t) => {
  const { page, errors } = await open(t, '/knowledge?view=pages');
  await page.locator('[data-wiki-row]').nth(1).getByRole('button').first().click();
  const text = page.getByRole('textbox', { name: 'Content' });
  const asked = page.getByRole('dialog', DISCARD);
  const closing = () => page.evaluate(() => !window.dispatchEvent(new Event('beforeunload', { cancelable: true })));
  await page.getByRole('button', { name: 'Edit', exact: true }).click();
  assert.equal(await closing(), false);
  await text.fill('Two queues now.');
  assert.equal(await closing(), true);
  const before = await place(page);
  // Pressed again while the question stands, Back leaves nothing either.
  await page.evaluate(() => window.history.back());
  await asked.waitFor();
  await page.evaluate(() => window.history.back());
  await page.waitForTimeout(200);
  assert.deepEqual(await place(page), before);
  await asked.getByRole('button', { name: 'Keep writing' }).click();
  assert.equal(await text.inputValue(), 'Two queues now.');
  await text.fill(DETAIL.content);
  assert.equal(await closing(), false);
  await page.evaluate(() => window.history.back());
  await page.locator('[data-wiki-row]').first().waitFor();
  assert.equal(await asked.count(), 0);
  assert.deepEqual(errors, []);
});

for (const beside of [true, false]) test(`Escape in a page that is edited ${beside ? 'beside the map' : 'as a whole'} does what Cancel does, once, and not what a menu, a list or a dialog takes`, async (t) => {
  const { page, errors } = await open(t, beside ? '/knowledge?view=graph&slug=page-1' : '/knowledge?slug=page-1', { width: 1440, height: 900, answers: (_method, url) => (
    url.pathname === '/api/native-mentions/capabilities' ? { body: { enabled: true } }
      : url.pathname === '/api/native-mentions/search' ? { body: { items: [] } } : undefined) });
  await signedIn(page);
  const text = page.getByRole('textbox', { name: 'Content' });
  const asked = page.getByRole('dialog', DISCARD);
  const edit = page.getByRole('button', { name: 'Edit', exact: true });
  // Nothing typed: it closes at once, wherever the focus is. The page itself stays.
  await edit.click();
  await text.waitFor();
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await page.keyboard.press('Escape');
  await text.waitFor({ state: 'detached' });
  await edit.waitFor();
  assert.equal(await asked.count(), 0);

  await edit.click();
  await text.fill('Two queues now.');
  // The Escape that gives up a word of an input method.
  await text.evaluate((box: Element) => box.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', keyCode: 229, bubbles: true, cancelable: true })));
  await page.waitForTimeout(150);
  assert.equal(await asked.count(), 0);
  await text.press('Escape');
  await asked.waitFor();
  await page.waitForTimeout(150);
  assert.equal(await asked.count(), 1);
  // This Escape is the question's own: the words stay, and nothing asks again.
  await page.keyboard.press('Escape');
  await asked.waitFor({ state: 'detached' });
  await page.waitForTimeout(150);
  assert.equal(await asked.count(), 0);
  assert.equal(await text.inputValue(), 'Two queues now.');

  // The list of people under an @ takes its own Escape.
  await text.press('End');
  await text.pressSequentially(' @pri');
  const list = page.getByRole('listbox');
  await list.waitFor();
  await text.press('Escape');
  await list.waitFor({ state: 'detached' });
  assert.equal(await asked.count(), 0);
  if (beside) {
    await page.getByRole('button', { name: 'New', exact: true }).click();
    await page.getByRole('dialog', { name: 'Create page' }).waitFor();
    await page.keyboard.press('Escape');
    await page.getByRole('dialog', { name: 'Create page' }).waitFor({ state: 'detached' });
    assert.equal(await asked.count(), 0);
    await page.getByRole('button', { name: 'More', exact: true }).first().click();
    await page.getByRole('menu').waitFor();
    await page.keyboard.press('Escape');
    await page.getByRole('menu').waitFor({ state: 'detached' });
    assert.equal(await asked.count(), 0);
  }
  await text.press('Escape');
  await asked.getByRole('button', { name: 'Discard' }).click();
  await text.waitFor({ state: 'detached' });
  await page.getByText(DETAIL.content).waitFor();
  assert.deepEqual(errors, []);
});

test('Back to Knowledge goes back to the list that is there already, over every page opened from it', async (t) => {
  for (const pages of [1, 2]) {
    const { page, errors } = await open(t, '/knowledge?view=stats', { answers: (method, url) => (method !== 'GET' ? undefined
      : url.pathname === '/api/wiki/page-1' ? { body: { ...DETAIL, linked_pages: [{ slug: 'page-2', title: 'Launch plan', type: 'concept', summary: null }] } } : two(method, url)) });
    await page.getByRole('tab', { name: 'Pages' }).click();
    await page.locator('[data-wiki-row]').nth(1).getByRole('button').first().click();
    if (pages === 2) {
      await page.getByRole('button', { name: /Launch plan/ }).click();
      await page.getByRole('heading', { level: 1, name: 'Launch plan' }).waitFor();
    }
    await reached(page, (search) => search.includes(`slug=page-${pages}`));
    await page.getByRole('button', { name: 'Back to Knowledge' }).click();
    await page.locator('[data-wiki-row]').first().waitFor();
    await reached(page, (search) => search === '/knowledge?view=pages');
    assert.equal((await place(page))[1], (await page.evaluate(() => (window as any).navigation.entries().findIndex((entry: any) => entry.url.endsWith('view=pages')))));
    // The next step back is what stood before the list.
    await page.evaluate(() => window.history.back());
    await reached(page, (search) => search === '/knowledge?view=stats');
    assert.deepEqual(errors, []);
    await page.close();
  }
  // Opened by a link, there is no list behind it: this entry becomes the list.
  const { page } = await open(t, '/knowledge?slug=page-1&view=pages');
  const [, index] = await place(page);
  await page.getByRole('button', { name: 'Back to Knowledge' }).click();
  await reached(page, (search) => search === '/knowledge?view=pages');
  assert.equal((await place(page))[1], index);
});

test('a new page: when the one made before is deleted meanwhile, the next press makes a new one; closing the window gives the request up', async (t) => {
  const { page, errors } = await open(t, '/knowledge?view=pages');
  await signedIn(page);
  const keys: string[] = [];
  let answer: 'gone' | 'lost' | 'made' | Promise<void> = 'gone';
  await page.route('**/api/wiki', async (route: any) => {
    if (route.request().method() !== 'POST') return route.fallback();
    keys.push(await route.request().headerValue('idempotency-key'));
    if (typeof answer === 'object') { await answer; return route.abort(); }
    if (answer === 'lost') return route.abort();
    if (answer === 'gone') return route.fulfill({ status: 404, contentType: 'application/json', body: JSON.stringify({ error: 'The previously created resource is no longer available', code: 'NOT_FOUND' }) });
    return route.fulfill({ status: 201, contentType: 'application/json', body: JSON.stringify({ id: 'n', slug: 'new' }) });
  });
  const form = page.getByRole('dialog', { name: 'Create page' });
  const create = form.getByRole('button', { name: 'Create', exact: true });
  const said = form.getByText('The page could not be created. What you wrote is still here.');
  const write = async () => {
    await newPage(page);
    await form.getByRole('textbox', { name: 'Title' }).fill('Desk hours');
    await form.getByRole('textbox', { name: 'Content' }).fill('At nine.');
  };
  await write();
  await create.click();
  await said.waitFor();
  answer = 'made';
  await create.click();
  await form.waitFor({ state: 'detached' });
  assert.equal(new Set(keys).size, 2, 'the deleted page is not asked for again');

  for (const name of ['Cancel', 'Close create page']) {
    keys.length = 0;
    answer = 'lost';
    await write();
    await create.click();
    await said.waitFor();
    await form.getByRole('button', { name }).click();
    await write();
    await create.click();
    await said.waitFor();
    assert.equal(new Set(keys).size, 2, `${name}: the same words are a new page`);
    await form.getByRole('button', { name }).click();
  }

  // Closed while its request is still under way: written once more, the same words ask for that same page.
  keys.length = 0;
  let end = () => {};
  answer = new Promise<void>((resolve) => { end = resolve; });
  await write();
  await create.click();
  await page.waitForFunction(() => document.querySelector('[role="dialog"] [aria-busy="true"]'));
  await form.getByRole('button', { name: 'Cancel' }).click();
  // Another window, closed before anything was sent from it, does not give that request up.
  await write();
  await form.getByRole('button', { name: 'Cancel' }).click();
  answer = 'made';
  await write();
  await create.click();
  await form.waitFor({ state: 'detached' });
  end();
  assert.equal(keys.length, 2);
  assert.equal(new Set(keys).size, 1);
  assert.deepEqual(errors, []);
});

test('the answer about a new page closes its own window, not another one that is open by then', async (t) => {
  const { page, errors } = await open(t, '/knowledge?view=pages');
  await signedIn(page);
  let made = () => {};
  const wait = new Promise<void>((resolve) => { made = resolve; });
  await page.route('**/api/wiki', async (route: any) => {
    if (route.request().method() !== 'POST') return route.fallback();
    await wait;
    return route.fulfill({ status: 201, contentType: 'application/json', body: JSON.stringify({ id: 'n', slug: 'new' }) });
  });
  const form = page.getByRole('dialog', { name: 'Create page' });
  const write = async (title: string) => {
    await newPage(page);
    await form.getByRole('textbox', { name: 'Title' }).fill(title);
    await form.getByRole('textbox', { name: 'Content' }).fill('At nine.');
  };
  await write('Desk hours');
  await form.getByRole('button', { name: 'Create', exact: true }).click();
  await page.waitForFunction(() => document.querySelector('[role="dialog"] [aria-busy="true"]'));
  await form.getByRole('button', { name: 'Cancel' }).click();
  await write('Press room');
  const answered = page.waitForResponse((response: any) => response.request().method() === 'POST');
  made();
  await answered;
  await page.waitForTimeout(200);
  assert.equal(await form.getByRole('textbox', { name: 'Title' }).inputValue(), 'Press room');
  await form.getByRole('button', { name: 'Create', exact: true }).click();
  await form.waitFor({ state: 'detached' });
  assert.deepEqual(errors, []);
});

test('the channel panel: when the server says that a text is missing, its words stand at the field', async (t) => {
  const bare = { ...ENTRY, content: '' };
  const SAID = 'Write some text. An entry cannot be emptied.';
  const { page, errors } = await open(t, '/panel', { answers: (method, url) => (method === 'PATCH' ? { status: 400, body: { error: SAID, code: 'TEXT_REQUIRED' } }
    : url.pathname === '/api/spaces/s1/knowledge' ? { body: { entries: [bare] } } : undefined) });
  await page.getByText(ENTRY.title).click();
  await page.getByRole('button', { name: 'Edit' }).click();
  const field = page.getByRole('textbox', { name: 'Details' });
  await page.getByRole('button', { name: 'Save' }).click();
  const said = page.getByRole('alert').filter({ hasText: SAID });
  await said.waitFor();
  assert.equal(await page.getByRole('alert').count(), 1);
  assert.equal(await field.getAttribute('aria-describedby'), await said.getAttribute('id'));
  assert.ok(await field.evaluate((el: Element) => el === document.activeElement), 'the field has the focus');
  assert.deepEqual(errors, []);
});

test('the channel panel: a resource link is shown only when it is a non-blank text, and Edit starts empty otherwise', async (t) => {
  const entries = [
    { ...ENTRY, id: 'r-num', type: 'resource', title: 'Number link', slug: 'r-num', metadata: { url: 42 } },
    { ...ENTRY, id: 'r-obj', type: 'resource', title: 'Object link', slug: 'r-obj', metadata: { url: { href: 'https://example.test' } } },
    { ...ENTRY, id: 'r-blank', type: 'resource', title: 'Blank link', slug: 'r-blank', metadata: { url: '   ' } },
    { ...ENTRY, id: 'r-good', type: 'resource', title: 'Normal link', slug: 'r-good', metadata: { url: 'https://docs.example.test/guide' } },
  ];
  const { page, errors } = await open(t, '/panel', {
    answers: (_method, url) => (url.pathname === '/api/spaces/s1/knowledge' ? { body: { entries } } : undefined),
  });
  for (const title of ['Number link', 'Object link', 'Blank link']) {
    await page.getByText(title).click();
    await page.getByRole('link', { name: 'View in Wiki' }).waitFor();
    assert.equal(await page.locator('a[target="_blank"]').count(), 0, `${title} has no external link`);
  }
  await page.getByText('Normal link').click();
  const link = page.locator('a[target="_blank"]');
  await link.waitFor();
  assert.equal(await link.getAttribute('href'), 'https://docs.example.test/guide');
  // Edit on the entry whose stored url is a number opens with an empty URL field.
  await page.getByText('Number link').click();
  await page.getByRole('button', { name: 'Edit' }).click();
  assert.equal(await page.getByRole('textbox', { name: 'URL' }).inputValue(), '');
  assert.deepEqual(errors, []);
});

test('the channel panel: a stored link that is no web address is shown as text', async (t) => {
  const addresses = ['www.example.test/guide', 'ftp://files.example.test/guide', 'https://docs.example.test@files.example.test/guide', 'Shelf 4, blue folder'];
  const entries = [...addresses, 'https://docs.example.test/The guide.pdf']
    .map((url, n) => ({ ...ENTRY, id: `r-${n}`, type: 'resource', title: `Entry ${n}`, slug: `r-${n}`, metadata: { url } }));
  const { page, errors } = await open(t, '/panel', {
    answers: (_method, url) => (url.pathname === '/api/spaces/s1/knowledge' ? { body: { entries } } : undefined),
  });
  for (const [n, address] of addresses.entries()) {
    await page.getByText(`Entry ${n}`).click();
    await page.getByText(address, { exact: true }).waitFor();
    assert.equal(await page.locator('a[target="_blank"]').count(), 0, address);
  }
  await page.getByText(`Entry ${addresses.length}`).click();
  assert.equal(await page.locator('a[target="_blank"]').getAttribute('href'), 'https://docs.example.test/The guide.pdf');
  assert.deepEqual(errors, []);
});

test('the page of an entry: a stored link that is no web address is shown as text', async (t) => {
  const at = async (url: string) => {
    const { page, errors } = await open(t, '/knowledge?slug=page-1', {
      answers: (_method, asked) => (asked.pathname === '/api/wiki/page-1' ? { body: { ...DETAIL, type: 'resource', metadata: { url } } } : undefined),
    });
    await page.getByText('The service keeps one queue.').waitFor();
    return { page, errors };
  };
  for (const address of ['www.example.test/guide', 'https://docs.example.test@files.example.test/guide', 'Shelf 4, blue folder']) {
    const { page, errors } = await at(address);
    await page.getByText(address, { exact: true }).waitFor();
    assert.equal(await page.locator('a[target="_blank"]').count(), 0, address);
    assert.deepEqual(errors, []);
  }
  const { page, errors } = await at('https://docs.example.test/The guide.pdf');
  assert.equal(await page.locator('a[target="_blank"]').getAttribute('href'), 'https://docs.example.test/The guide.pdf');
  assert.deepEqual(errors, []);
});

test('the channel panel: an entry of another kind saves without a link that is no text, and keeps one that is', async (t) => {
  const entries = [
    { ...ENTRY, id: 'n-num', type: 'note', title: 'Older note', slug: 'n-num', metadata: { url: 42, topic: 'desk' } },
    { ...ENTRY, id: 'n-text', type: 'note', title: 'Newer note', slug: 'n-text', metadata: { url: 'https://docs.example.test/guide' } },
  ];
  const { page, errors } = await open(t, '/panel', { answers: (method, url) => (method === 'PATCH' ? { body: {} }
    : url.pathname === '/api/spaces/s1/knowledge' ? { body: { entries } } : undefined) });
  for (const [title, id, metadata] of [['Older note', 'n-num', { topic: 'desk' }], ['Newer note', 'n-text', { url: 'https://docs.example.test/guide' }]] as const) {
    await page.getByText(title).click();
    await page.getByRole('button', { name: 'Edit' }).click();
    const sent = page.waitForRequest((request: any) => request.method() === 'PATCH');
    await page.getByRole('button', { name: 'Save' }).click();
    const request = await sent;
    assert.ok(request.url().endsWith(`/api/spaces/s1/knowledge/${id}`));
    assert.deepEqual(request.postDataJSON().metadata, metadata, title);
    await page.getByRole('button', { name: 'Save' }).waitFor({ state: 'detached' });
  }
  assert.deepEqual(errors, []);
});

test('a text to copy by hand goes once the open page may not be read any more, and stays while it may', async (t) => {
  for (const status of [200, 500, 403, 404]) {
    let letGo = () => {};
    const wait = new Promise<void>((resolve) => { letGo = resolve; });
    let refused = false;
    const { page } = await open(t, '/knowledge?view=pages&slug=page-1', { answers: (method, url) => {
      if (url.pathname !== '/api/wiki/page-1') return undefined;
      if (method === 'PATCH') { refused = true; return { status: 409, body: { error: 'x', code: 'PAGE_CHANGED', current_version: 2 } }; }
      return refused ? { status, body: status === 200 ? DETAIL : { error: 'x' }, wait } : undefined;
    } });
    await page.getByRole('button', { name: 'Edit', exact: true }).click();
    await page.getByRole('button', { name: 'Save', exact: true }).click();
    await page.getByText('Someone else saved this page').waitFor();
    await page.getByRole('button', { name: 'Cancel', exact: true }).click();
    await page.evaluate(() => {
      document.execCommand = () => false;
      Object.defineProperty(navigator, 'clipboard', { value: undefined });
      const button = document.body.appendChild(document.createElement('button'));
      button.onclick = () => (window as any).__copy('The service keeps one queue.');
      button.click();
    });
    const byHand = page.getByRole('dialog', { name: 'Couldn’t copy' });
    await byHand.waitFor();
    letGo();
    await page.waitForLoadState('networkidle');
    if (status === 403 || status === 404) await byHand.waitFor({ state: 'detached' });
    else { await page.waitForTimeout(200); assert.equal(await byHand.count(), 1, String(status)); }
  }
});
