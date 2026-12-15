import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { appHtml, appStyles } from '../../test/mounted/app-styles';
import { EXPERIENCE_RENDERER_CSS } from '../lib/app-experience-renderer';

// Release 170, piece 24, in a browser on the app's styles: what was a coloured bar on one edge of a box is drawn as a
// fill, a 1px line all round, a dot or an icon, in light and dark. Each box's computed edges are read: no edge is wider
// or of another colour than the rest. Forced colours keep an outline for what is chosen.
const web = fileURLToPath(new URL('../..', import.meta.url));
const require = createRequire(path.join(web, 'package.json'));
const { chromium } = require('playwright');
const { build } = require('esbuild');

const NEXT_LINK = "import { createElement } from 'react'; export default function Link({ href, children, prefetch, ...rest }) { return createElement('a', { href, ...rest }, children); }";
const NEXT_NAVIGATION = 'export const usePathname = () => window.location.pathname; export const useRouter = () => ({ push() {}, replace() {}, refresh() {}, back() {}, prefetch() {} }); export const useSearchParams = () => new URLSearchParams(window.location.search);';
const ORIGIN = 'http://stripes.test';
const TODAY_NOON = '2026-12-16T12:00:00.000Z';

let css = '';
let js = '';
let browser: any;
before(async () => {
  css = await appStyles(['src/components/calendar', 'src/components/apps/recovered-draft-notice.tsx', 'src/components/documents/suggestion-banner.tsx',
    'src/components/person-avatar.tsx', 'src/components/task-card-unified.tsx', 'src/components/status-mark.tsx', 'src/components/record-key.tsx',
    'src/components/documents', 'src/components/editor/native-mention-popup.tsx', 'src/lib/editor/document-body-class.ts', 'src/components/ai-badge.tsx']);
  const source = (file: string) => JSON.stringify(path.join(web, 'src', file));
  const result = await build({
    stdin: {
      contents: `import { createElement as h } from 'react';
import { createRoot } from 'react-dom/client';
import { WeekView } from ${source('components/calendar/week-view.tsx')};
import { RecoveredDraftNotice } from ${source('components/apps/recovered-draft-notice.tsx')};
import { SuggestionBanner } from ${source('components/documents/suggestion-banner.tsx')};
import { DayView } from ${source('components/calendar/day-view.tsx')};
import { MonthView } from ${source('components/calendar/month-view.tsx')};
import { DocumentSuggestionCard } from ${source('components/documents/document-suggestion-card.tsx')};
import { documentKey, documentSuggestionKey } from ${source('components/documents/document-keys.ts')};
import { NativeMentionPopup } from ${source('components/editor/native-mention-popup.tsx')};
import { DOCUMENT_BODY_CLASS } from ${source('lib/editor/document-body-class.ts')};
import { AuthContext } from ${source('lib/auth-context.tsx')};
import { SWRConfig } from 'swr';
import { setUserTimezone } from ${source('lib/time.ts')};
setUserTimezone('UTC');
const at = (time) => '2026-12-16T' + time + ':00.000Z';
const event = (id, title, start, end, extra = {}) => ({ id, title, body: null, event_type: 'calendar_event', url: null, timestamp: start, source: 'native', viewer_is_owner: true, documents: [], metadata: { start, end, attendees: [], status: 'confirmed', ...extra } });
const bucket = { events: [event('kickoff', 'Kickoff', at('09:00'), at('10:00')), event('sync', 'Quick sync', at('10:30'), at('10:45')),
  event('review', 'Design review', at('13:00'), at('14:00')), event('vendor', 'Vendor call', at('13:30'), at('14:30'))], tasks: [], notes: [], reminders: [] };
const html = (markup) => h('div', { dangerouslySetInnerHTML: { __html: markup } });
const SCOPE = 'org-1:user-sam:session-a:0';
const paragraph = (id, text) => ({ type: 'paragraph', attrs: { id }, content: [{ type: 'text', text }] });
const REVIEW = { id: 'sug-1', status: 'pending', asker: { id: 'user-sam', name: 'Sam' }, revision: 4, summary: 'Tighten the retry section',
  created_at: at('09:00'), expires_at: at('23:00'),
  blocks: [{ block_id: 'b1', before: paragraph('b1', 'Retries stop after five attempts'), after: paragraph('b1', 'Retries stop after three attempts'), conflict: false }] };
createRoot(document.getElementById('root')).render(h('div', { style: { width: window.__width } },
  h('div', { 'data-fixture': 'week', style: { height: '600px', display: 'flex', flexDirection: 'column' } },
    // The page's clock is fixed at 16 Dec 2026, noon UTC: today is the 16th, and the chosen day the 17th (or today).
    // An all-day event on the 16th brings the all-day band, which the chosen day's wash runs through.
    h(WeekView, { anchor: new Date(2026, 11, 16, 12), selectedDay: window.__chooseToday ? '2026-12-16' : '2026-12-17', onSelectDay() {},
      buckets: new Map([['2026-12-16', { ...bucket, events: [...bucket.events, event('offsite', 'Offsite', '2026-12-16T00:00:00.000Z', '2026-12-17T00:00:00.000Z', { allDay: true })] }]]) })),
  // A. The day view of the same events, and the month's task chip (on a day of tasks only: a cell shows three items).
  h('div', { 'data-fixture': 'day', style: { height: '600px', display: 'flex', flexDirection: 'column' } },
    h(DayView, { anchor: new Date(2026, 11, 16, 12), bucket })),
  h('div', { 'data-fixture': 'month' },
    h(MonthView, { anchor: new Date(2026, 11, 1), selectedDay: window.__chooseToday ? '2026-12-16' : '2026-12-18', onSelectDay() {}, onDrillDown() {},
      buckets: new Map([['2026-12-17', { events: [], notes: [], reminders: [], tasks: [{ id: 't1', number: 3, title: 'Print run', status: 'todo', priority: 'p1', due_date: '2026-12-17', project_prefix: 'FEST', project_color: null }] }],
        // With today chosen, today has an item too: the ring round its disc must clear it.
        ...(window.__chooseToday ? [['2026-12-16', { events: [], notes: [], reminders: [], tasks: [{ id: 't2', number: 4, title: 'Proof the poster', status: 'todo', priority: 'p2', due_date: '2026-12-16', project_prefix: 'FEST', project_color: null }] }]] : [])]) })),
  // E. The suggestion card, its review read from SWR's store.
  h(AuthContext.Provider, { value: { user: { id: 'user-sam', name: 'Sam' }, org: { id: 'org-1' }, sessionCacheScope: SCOPE } },
    h(SWRConfig, { value: { provider: () => new Map(), fallback: {
      [documentSuggestionKey(SCOPE, 'doc-1', 'sug-1')]: { suggestion: REVIEW }, [documentKey(SCOPE, 'doc-1')]: { document: { id: 'doc-1', title: 'Retry policy' } } } } },
      h(DocumentSuggestionCard, { variant: 'compact', canReview: true, scope: SCOPE, busy: false, error: null,
        action: { id: 'act-1', action: 'edit_document', params: { document_id: 'doc-1', suggestion_id: 'sug-1', summary: 'Tighten the retry section' }, created_at: at('09:00'), employee_name: 'Hermes', source: 'mcp', proposer: 'employee' },
        onAcceptAll: async () => undefined, onReject: async () => undefined, onPartiallyAccepted() {}, onRefused() {} }))),
  // An agent's edit on a paragraph, a quote and a code block, in one run; a quote suggested for removal.
  h('div', { className: DOCUMENT_BODY_CLASS, dangerouslySetInnerHTML: { __html: '<p class="deft-agent-edit" data-agent-run="start" data-mark="edit-p">Edited paragraph</p>'
    + '<blockquote class="deft-agent-edit" data-agent-run="middle" data-mark="edit-quote"><p>Edited quote</p></blockquote>'
    + '<pre class="deft-code-block deft-agent-edit" data-agent-run="end" data-mark="edit-code"><code>retry(3)</code></pre>'
    + '<blockquote class="deft-sg-old" data-mark="removed-quote"><p>Removed quote</p></blockquote>' } }),
  // C. A real floating list: its first line is the chosen one.
  h('div', { 'data-fixture': 'mention', style: { position: 'relative' } },
    h(NativeMentionPopup, { items: [0, 1, 2].map((i) => ({ ref: { resource_type: 'document', resource_id: 'd' + i }, group: 'Documents', label: 'Document ' + i, description: 'Engineering' })), command() {} })),
  h('div', { style: { padding: '16px', background: 'var(--surface-container)' } },
    h('button', { type: 'button', className: 'deft-list-row', 'data-selected': '' }, 'Chosen row'),
    h('div', { role: 'option', 'aria-selected': true, className: 'deft-option-chosen' }, 'Chosen option')),
  html('<table class="task-table-grid"><tbody><tr class="task-table-row" data-selected="true"><td data-cell="first">FEST-3</td><td>Print run</td></tr></tbody></table>'),
  h(SuggestionBanner, { suggestions: { mine: [{ id: 's1', status: 'pending', summary: null, created_at: at('09:00'), expires_at: at('23:00'), block_count: 2, agent_user_id: 'u-scribe' }], others: [] },
    names: new Map([['u-scribe', 'Scribe']]), onReview() {} }),
  html('<div class="deft-editor"><div class="deft-callout"><span class="deft-callout-emoji">💡</span><div class="deft-callout-body"><p>Callout</p></div></div><blockquote data-quote="editor">Editor quote</blockquote></div>'),
  // A quote sent before 170 kept its bar inline; the chat's one rule overrules it.
  html('<div class="message-content"><blockquote data-quote="old" style="border-left:3px solid var(--primary-container);padding-left:12px;margin:0 0 8px 0;color:var(--on-surface-variant)">Old quote</blockquote><blockquote class="deft-quote" data-quote="chat">Chat quote</blockquote></div>'),
  h(RecoveredDraftNotice, null, h('p', null, 'Kept edits'))));`,
      resolveDir: web,
      loader: 'tsx',
    },
    bundle: true, write: false, platform: 'browser', format: 'iife', logLevel: 'silent', jsx: 'automatic', loader: { '.css': 'empty' },
    banner: { js: 'var process = { env: {} };' },
    alias: { '@': path.join(web, 'src') },
    define: { 'process.env.NODE_ENV': '"test"', 'process.env.NEXT_PUBLIC_API_URL': JSON.stringify(ORIGIN) },
    plugins: [{ name: 'next-stubs', setup(b: any) {
      b.onResolve({ filter: /^next\/(?:link|navigation)$/ }, (args: any) => ({ path: args.path, namespace: 'next-stub' }));
      b.onLoad({ filter: /.*/, namespace: 'next-stub' }, (args: any) => ({ contents: args.path === 'next/link' ? NEXT_LINK : NEXT_NAVIGATION, loader: 'js', resolveDir: web }));
    } }],
  });
  js = result.outputFiles[0].text;
  browser = await chromium.launch({ headless: true, ...(process.env.DEFT_TEST_BROWSER_EXECUTABLE ? { executablePath: process.env.DEFT_TEST_BROWSER_EXECUTABLE } : {}) });
});
after(async () => { await browser?.close(); });

async function mount(theme: 'light' | 'dark', width: number, forcedColors: 'active' | 'none' = 'none', chooseToday = false) {
  const context = await browser.newContext({ viewport: { width, height: 900 }, timezoneId: 'UTC', forcedColors });
  // One clock and one zone: the fixtures pick days in December 2026, so the page's today is fixed among them.
  await context.clock.setFixedTime(new Date(TODAY_NOON));
  const tab = await context.newPage();
  tab.setDefaultTimeout(6000);
  const errors: string[] = [];
  tab.on('pageerror', (error: Error) => errors.push(error.message));
  await tab.route('**/*', (route: any) => {
    const url: string = route.request().url();
    if (!url.startsWith(`${ORIGIN}/`)) return route.abort();
    if (url.startsWith(`${ORIGIN}/api/`)) return route.fulfill({ contentType: 'application/json', body: '{}' });
    return route.fulfill({ contentType: 'text/html', body: appHtml({ theme, css }) });
  });
  await tab.goto(`${ORIGIN}/`);
  await tab.evaluate(([w, todayChosen]: [number, boolean]) => { (window as any).__width = `${w}px`; (window as any).__chooseToday = todayChosen; }, [width, chooseToday] as [number, boolean]);
  await tab.addScriptTag({ content: js });
  await tab.getByText('Kept edits').waitFor().catch((error: Error) => { throw new Error(`${error.message}\n${errors.join('\n')}`); });
  // Colours ease for 150 ms (the agent tint 0.6 s): read them once they have settled.
  await tab.waitForTimeout(700);
  return { context, tab, errors };
}

type Edges = { widths: string[]; colours: string[]; shadow: string; background: string; radii: string[]; outline: string; before: string };
const edges = (locator: any): Promise<Edges> => locator.evaluate((el: Element) => {
  const s = getComputedStyle(el);
  const sides = ['top', 'right', 'bottom', 'left'];
  return {
    widths: sides.map((side) => s.getPropertyValue(`border-${side}-width`)),
    colours: sides.map((side) => s.getPropertyValue(`border-${side}-color`)),
    shadow: s.boxShadow, background: s.backgroundColor, outline: s.outlineStyle,
    radii: ['top-left', 'top-right', 'bottom-right', 'bottom-left'].map((corner) => s.getPropertyValue(`border-${corner}-radius`)),
    before: getComputedStyle(el, '::before').content,
  };
});
/** No side of the box is drawn apart: every edge the same width and colour, every corner the same. */
function evenAllRound(look: Edges, where: string) {
  assert.equal(new Set(look.widths).size, 1, `${where}: one edge width (${look.widths})`);
  if (look.widths[0] !== '0px') assert.equal(new Set(look.colours).size, 1, `${where}: one edge colour (${look.colours})`);
  assert.equal(new Set(look.radii).size, 1, `${where}: the same corner everywhere (${look.radii})`);
  for (const shadow of shadows(look.shadow)) {
    assert.ok(shadow.blur > 0 || (shadow.x === 0 && shadow.y === 0), `${where}: no hard shadow offset to one side (${look.shadow})`);
  }
}
type Shadow = { x: number; y: number; blur: number; spread: number; inset: boolean };
/** A computed box-shadow list: colour, then x y blur spread, then inset. */
function shadows(value: string): Shadow[] {
  if (!value || value === 'none') return [];
  const list: string[] = [];
  let depth = 0; let part = '';
  for (const ch of value) {
    if (ch === '(') depth += 1;
    if (ch === ')') depth -= 1;
    if (ch === ',' && depth === 0) { list.push(part); part = ''; } else part += ch;
  }
  list.push(part);
  return list.map((one) => {
    const lengths = one.replace(/[a-z-]+\([^)]*\)/gi, '').match(/-?\d+(?:\.\d+)?px/g)!.map(parseFloat);
    const [x = 0, y = 0, blur = 0, spread = 0] = lengths;
    return { x, y, blur, spread, inset: /\binset\b/.test(one) };
  });
}
/** The 1px line a calendar item draws inside its edge: one inset shadow, no offset, no blur, a 1px spread. */
function hairline(value: string, where: string) {
  const list = shadows(value);
  assert.equal(list.length, 1, `${where}: one shadow (${value})`);
  assert.deepEqual({ ...list[0]! }, { x: 0, y: 0, blur: 0, spread: 1, inset: true }, `${where}: a 1px line all round (${value})`);
}
/** An opaque computed colour, rgb(…) or color(srgb …), as 0–255 channels. */
function rgb(value: string): [number, number, number] {
  const srgb = value.match(/^color\(srgb ([\d.]+) ([\d.]+) ([\d.]+)/);
  if (srgb) return [1, 2, 3].map((i) => Number(srgb[i]) * 255) as [number, number, number];
  const plain = value.match(/^rgba?\((\d+), (\d+), (\d+)(?:, 1)?\)$/);
  assert.ok(plain, `an opaque colour (${value})`);
  return [1, 2, 3].map((i) => Number(plain![i])) as [number, number, number];
}
function luminanceRatio(a: [number, number, number], b: [number, number, number]): number {
  const lum = (c: [number, number, number]) => { const [r, g, bl] = c.map((v) => { const s = v / 255; return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4; }); return 0.2126 * r + 0.7152 * g + 0.0722 * bl; };
  const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}
const token = (tab: any, name: string, on?: any) => on ? on.evaluate((el: Element, v: string) => { const p = document.createElement('i'); p.style.backgroundColor = `var(${v})`; el.append(p); const c = getComputedStyle(p).backgroundColor; p.remove(); return c; }, name) : tab.evaluate((v: string) => { const p = document.createElement('i'); p.style.backgroundColor = `var(${v})`; document.body.append(p); const c = getComputedStyle(p).backgroundColor; p.remove(); return c; }, name);

for (const theme of ['light', 'dark'] as const) test(`${theme}: every former stripe is a fill, a line all round, a dot or an icon`, async () => {
  const { context, tab, errors } = await mount(theme, 1280);

  // A. The week's events: an hour, 15 minutes and two that overlap. Tint, a line inside every edge, a dot when wide.
  const events = tab.getByTestId('week-event');
  assert.equal(await events.count(), 4);
  for (let i = 0; i < 4; i += 1) {
    const box = events.nth(i);
    const look = await edges(box);
    evenAllRound(look, `event ${i}`);
    hairline(look.shadow, `event ${i}`);
    assert.notEqual(look.background, 'rgba(0, 0, 0, 0)');
    const dot = box.locator('[data-cal-dot]');
    if ((await box.boundingBox())!.width >= 116) assert.ok(await dot.isVisible(), `event ${i}: the dot in a wide box`);
  }
  // Two that overlap sit apart, each with its own line.
  const [a, b] = [(await events.nth(2).boundingBox())!, (await events.nth(3).boundingBox())!];
  assert.ok(Math.min(a.x + a.width, b.x + b.width) <= Math.max(a.x, b.x) + 0.5, 'the overlapping pair sit side by side');

  // A. The day view's boxes and the month's task chip: the same tint and line all round.
  const dayEvents = tab.locator('[data-fixture="day"] [data-testid="day-event"]');
  assert.ok(await dayEvents.count() >= 3, 'the day view shows the events');
  for (let i = 0; i < await dayEvents.count(); i += 1) {
    const look = await edges(dayEvents.nth(i));
    evenAllRound(look, `day event ${i}`);
    hairline(look.shadow, `day event ${i}`);
    assert.notEqual(look.background, 'rgba(0, 0, 0, 0)');
  }
  const chip = tab.locator('[data-fixture="month"] .deft-cal-task > div > button').first();
  const chipLook = await edges(chip);
  evenAllRound(chipLook, 'month task chip');
  assert.equal(chipLook.widths[0], '1px');
  assert.equal(chipLook.background, await token(tab, '--cal-bg', chip), 'the chip wears the task tint');

  // B. The selected day is the wash, with no bar; today keeps its disc.
  const selected = tab.locator('[data-fixture="week"] button[aria-pressed="true"]');
  assert.equal(await edges(selected).then((look) => look.background), await token(tab, '--day-chosen-bg'));
  assert.equal(await selected.locator('span[aria-hidden="true"]').count(), 0, 'no bar element');
  assert.equal(await tab.locator('[data-day-column="2026-12-17"]').evaluate((el: Element) => getComputedStyle(el).backgroundColor), await token(tab, '--day-chosen-bg'), 'the whole column is washed');
  assert.equal(await selected.locator('.deft-num').evaluate((el: Element) => getComputedStyle(el).fontWeight), '600', 'the chosen date is heavier');
  assert.equal(await tab.locator('[data-fixture="week"] button[aria-pressed="false"]:not([aria-current]) .deft-num').first().evaluate((el: Element) => getComputedStyle(el).fontWeight), '500');
  assert.equal(await tab.locator('[data-fixture="week"] button[aria-current="date"] .deft-num').textContent(), '16', 'the page clock is fixed: today is the 16th');
  assert.equal(await tab.getByTestId('week-all-day-event').count(), 1, 'the all-day band is there');
  assert.equal(await tab.locator('[data-all-day="2026-12-17"]').evaluate((el: Element) => getComputedStyle(el).backgroundColor), await token(tab, '--day-chosen-bg'), 'the wash runs through the all-day band');
  assert.equal(await tab.locator('[data-all-day="2026-12-16"]').evaluate((el: Element) => getComputedStyle(el).backgroundColor), 'rgba(0, 0, 0, 0)', 'only the chosen day\'s');
  // Today not chosen: its disc, and no ring round it, in week and month.
  for (const disc of [tab.locator('[data-fixture="week"] [data-today="true"]'), tab.locator('[data-fixture="month"] [data-today="true"]')]) {
    assert.equal(await disc.evaluate((el: Element) => getComputedStyle(el).outlineStyle), 'none', 'today not chosen: no ring');
  }

  // C. A chosen row and a chosen option: the chosen fill, no ::before bar.
  for (const name of ['Chosen row', 'Chosen option']) {
    const look = await edges(tab.getByText(name, { exact: true }));
    assert.equal(look.before, 'none', `${name}: no bar`);
    assert.equal(look.background, await token(tab, '--bg-chosen'), `${name}: the chosen fill`);
  }

  // D. The task table's selected row: every cell the chosen fill, the first one with no inset bar.
  for (const cell of await tab.locator('.task-table-row td').all()) {
    const look = await edges(cell);
    assert.equal(look.shadow, 'none');
    assert.equal(look.background, await token(tab, '--bg-chosen'));
  }

  // E. The suggestion banner: the agent tint, a 1px line all round in --agent-edit-line, one corner, the agent's square.
  const banner = tab.getByRole('status').filter({ hasText: 'Review changes' });
  const note = await edges(banner);
  evenAllRound(note, 'banner');
  assert.equal(note.widths[0], '1px');
  assert.equal(note.background, await token(tab, '--agent-edit-bg'));
  assert.equal(await banner.locator('[data-avatar="agent"]').count(), 1);
  const card = tab.locator('[data-approval-card]');
  const cardLook = await edges(card);
  evenAllRound(cardLook, 'suggestion card');
  assert.equal(cardLook.widths[0], '1px');
  assert.equal(cardLook.colours[0], await tab.evaluate(() => { const p = document.createElement('i'); p.style.color = 'var(--agent-edit-line)'; document.body.append(p); const c = getComputedStyle(p).color; p.remove(); return c; }));
  assert.equal(cardLook.background, await token(tab, '--agent-edit-bg'));

  // An agent's edit keeps its tint on a quote and a code block; a suggested removal keeps its own; a quote in a run
  // keeps its 8px inside the 14px gap.
  for (const mark of ['edit-p', 'edit-quote', 'edit-code']) {
    assert.equal(await tab.locator(`[data-mark="${mark}"]`).evaluate((el: Element) => getComputedStyle(el).backgroundColor), await token(tab, '--agent-edit-bg'), mark);
  }
  assert.equal(await tab.locator('[data-mark="edit-quote"]').evaluate((el: Element) => getComputedStyle(el).paddingTop), '22px', 'the quote in a run');
  const removed = tab.locator('[data-mark="removed-quote"]');
  assert.equal(await removed.evaluate((el: Element) => getComputedStyle(el).backgroundColor), await token(tab, '--diff-del-bg'));
  assert.equal(await removed.evaluate((el: Element) => getComputedStyle(el).color), await tab.evaluate(() => { const p = document.createElement('i'); p.style.color = 'var(--diff-del-fg)'; document.body.append(p); const c = getComputedStyle(p).color; p.remove(); return c; }));

  // C. A real floating list: the chosen line keeps a fill when hovered (mixed in), and its description the secondary ink.
  const line = tab.locator('[data-fixture="mention"] [role="option"][aria-selected="true"]');
  // Its 12px description keeps 4.5:1 on the chosen fill at rest, hovered and pressed.
  const quietInk = await line.evaluate((el: Element) => { const p = document.createElement('i'); p.style.color = 'var(--quiet-on-chosen)'; el.append(p); const c = getComputedStyle(p).color; p.remove(); return c; });
  const read = async (state: string) => {
    await line.evaluate(async (el: Element) => { await Promise.all(el.getAnimations({ subtree: true }).map((motion) => motion.finished)); });
    const [ink, fill] = await line.evaluate((el: Element) => [getComputedStyle(el.querySelectorAll('span')[1]!).color, getComputedStyle(el).backgroundColor]);
    assert.equal(ink, quietInk, `${state}: the description in the chosen row's quiet ink`);
    const contrast = luminanceRatio(rgb(ink), rgb(fill));
    assert.ok(contrast >= 4.5, `${theme} ${state}: the description at ${contrast.toFixed(2)}:1`);
    return fill;
  };
  const rest = await read('at rest');
  await line.hover();
  const hovered = await read('hovered');
  assert.equal(hovered,
    await tab.evaluate(() => { const p = document.createElement('i'); p.style.backgroundColor = 'color-mix(in srgb, var(--on-surface) 6%, var(--bg-chosen))'; document.body.append(p); const c = getComputedStyle(p).backgroundColor; p.remove(); return c; }),
    'hover mixes into the chosen fill');
  await tab.mouse.down();
  const pressed = await read('pressed');
  assert.notEqual(pressed, rest, 'a press shows');
  assert.notEqual(pressed, hovered, 'a press shows beyond hover');
  assert.equal(pressed,
    await tab.evaluate(() => { const p = document.createElement('i'); p.style.backgroundColor = 'color-mix(in srgb, var(--on-surface) 12%, var(--bg-chosen))'; document.body.append(p); const c = getComputedStyle(p).backgroundColor; p.remove(); return c; }),
    'a press mixes in more');
  await tab.mouse.up();
  await tab.mouse.move(0, 0);

  // F. The callout and H. the quotes: a line all round, or none; never one edge.
  const callout = await edges(tab.locator('.deft-callout'));
  evenAllRound(callout, 'callout');
  assert.equal(callout.widths[0], '1px');
  for (const which of ['editor', 'old', 'chat']) {
    const look = await edges(tab.locator(`[data-quote="${which}"]`));
    evenAllRound(look, `${which} quote`);
    assert.equal(look.widths[0], '0px', `${which} quote: no border at all`);
    assert.equal(look.background, await token(tab, '--quote-bg'), `${which} quote: the soft panel`);
    assert.equal(look.radii[0], '10px', `${which} quote: radius-md`);
  }
  if (theme === 'dark') {
    // The dark quote panel must read against what it sits on. Chat, a thread, a document and Knowledge all sit on
    // the page (--surface), and a chat message has no fill of its own.
    const seen = await tab.evaluate(() => {
      const ground = document.createElement('div');
      ground.style.background = 'var(--surface)';
      ground.innerHTML = '<div class="message-content"><blockquote>Chat</blockquote></div><div class="deft-editor"><blockquote>Document</blockquote></div><blockquote class="deft-quote">Thread</blockquote>';
      document.body.append(ground);
      const out = { ground: getComputedStyle(ground).backgroundColor, quotes: [...ground.querySelectorAll('blockquote')].map((el) => getComputedStyle(el).backgroundColor) };
      ground.remove();
      return out;
    });
    const ground = rgb(seen.ground);
    for (const [i, quote] of seen.quotes.entries()) {
      const contrast = luminanceRatio(rgb(quote), ground);
      assert.ok(contrast >= 1.12, `dark quote ${i}: the panel reads against the page (${contrast.toFixed(3)}:1)`);
    }
  }

  // G. The recovered-draft notice: the warning notice with a line all round and its alert icon.
  const notice = tab.locator('[data-recovered-draft] [role="status"]');
  const warn = await edges(notice);
  evenAllRound(warn, 'recovered notice');
  assert.equal(warn.widths[0], '1px');
  assert.equal(await notice.locator('svg').count(), 1, 'the alert icon');
  assert.equal(await edges(tab.locator('[data-recovered-draft]')).then((look) => look.widths[3]), '0px', 'no red stripe on the group');

  assert.deepEqual(errors, []);
  await context.close();
});

test('a phone-narrow week: the dot gives its room to the title', async () => {
  const { context, tab, errors } = await mount('light', 700);
  const events = tab.getByTestId('week-event');
  for (let i = 0; i < await events.count(); i += 1) {
    const box = events.nth(i);
    if ((await box.boundingBox())!.width < 110) assert.equal(await box.locator('[data-cal-dot]').isVisible(), false, `event ${i}: no dot when narrow`);
  }
  assert.deepEqual(errors, []);
  await context.close();
});

test('today, when chosen, gets a ring all round its disc in week and month, apart from keyboard focus', async () => {
  const { context, tab, errors } = await mount('light', 1280, 'none', true);
  const ring = (target: any) => target.evaluate((el: Element) => { const s = getComputedStyle(el); return `${s.outlineStyle} ${s.outlineWidth} ${s.outlineOffset}`; });
  const header = tab.locator('[data-fixture="week"] button[aria-pressed="true"]');
  assert.equal(await header.getAttribute('aria-current'), 'date', 'the chosen day is today');
  await tab.locator('body').focus();
  for (const disc of [header.locator('[data-today="true"]'), tab.locator('[data-fixture="month"] [data-day-chosen="true"] [data-today="true"]')]) {
    assert.equal(await ring(disc), 'solid 2px 1px', 'a ring clear of the disc');
    assert.equal(await disc.evaluate((el: Element) => getComputedStyle(el).outlineColor), await disc.evaluate((el: Element) => { const p = document.createElement('i'); p.style.color = 'var(--on-surface)'; el.append(p); const c = getComputedStyle(p).color; p.remove(); return c; }), 'in the main ink');
    assert.ok(await disc.evaluate((el: Element) => parseFloat(getComputedStyle(el).borderTopLeftRadius) >= el.getBoundingClientRect().height / 2), 'round, all the way');
  }
  // The ring (2px, 1px clear of the disc) clears today's first item in the month.
  const cell = tab.locator('[data-fixture="month"] [data-day-chosen="true"]');
  const [discBottom, chipTop] = await cell.evaluate((el: Element) => [el.querySelector('[data-today]')!.getBoundingClientRect().bottom, el.querySelector('.deft-cal-task')!.getBoundingClientRect().top]);
  assert.ok(chipTop - discBottom >= 3, `the ring clears the first item: ${chipTop - discBottom}px`);
  // Keyboard focus rings the whole header button; the today ring stays on the disc and looks the same with focus gone.
  const before = await ring(header);
  await tab.keyboard.press('Shift');
  await header.focus();
  const focused = await ring(header);
  assert.notEqual(focused, before, 'focus shows on the button');
  assert.notEqual(focused, await ring(header.locator('[data-today="true"]')), 'and differs from the today ring');
  await header.blur();
  assert.equal(await ring(header.locator('[data-today="true"]')), 'solid 2px 1px', 'the ring after focus has left');
  assert.deepEqual(errors, []);
  await context.close();
});

test('forced colours: a chosen row, a chosen option and a calendar event keep an outline', async () => {
  const { context, tab, errors } = await mount('dark', 1280, 'active');
  for (const target of [tab.getByText('Chosen row', { exact: true }), tab.getByText('Chosen option', { exact: true }), tab.getByTestId('week-event').first()]) {
    assert.equal((await edges(target)).outline, 'solid');
  }
  // A focused event: a thicker ring than its neighbours' resting line.
  const outline = (target: any) => target.evaluate((el: Element) => { const s = getComputedStyle(el); return `${s.outlineStyle} ${s.outlineWidth} ${s.outlineOffset}`; });
  const [first, second] = [tab.getByTestId('week-event').nth(0), tab.getByTestId('week-event').nth(1)];
  await tab.keyboard.press('Shift');
  await first.focus();
  assert.equal(await outline(first), 'solid 3px -3px', 'the focused event');
  assert.equal(await outline(second), 'solid 1px -1px', 'its neighbour');

  // The chosen day, with focus moved away: a dashed outline on its header and its month cell, apart from today's disc.
  await tab.locator('body').focus();
  await first.blur();
  for (const chosen of [tab.locator('[data-fixture="week"] button[aria-pressed="true"]'), tab.locator('[data-fixture="month"] [data-day-chosen="true"]')]) {
    assert.equal(await outline(chosen), 'dashed 2px -3px');
  }
  assert.deepEqual(errors, []);
  await context.close();
});

test('forced colours: the chosen list item of an installed App keeps its outline, and keyboard focus on it is a thicker ring', async () => {
  const { context, tab, errors } = await mount('dark', 1280, 'active');
  await tab.addStyleTag({ content: EXPERIENCE_RENDERER_CSS });
  await tab.evaluate(() => {
    const app = document.createElement('div');
    app.className = 'deft-experience';
    app.setAttribute('data-fixture', 'app');
    app.innerHTML = '<button type="button" class="ex-button-list" aria-pressed="false"><span class="ex-button-label">Acme</span></button>'
      + '<button type="button" class="ex-button-list" aria-pressed="true"><span class="ex-button-label">Northwind</span></button>';
    document.body.prepend(app);
  });
  const ring = (target: any) => target.evaluate((el: Element) => { const s = getComputedStyle(el); return `${s.outlineStyle} ${s.outlineWidth} ${s.outlineOffset}`; });
  const [other, chosen] = [tab.locator('[data-fixture="app"] button').nth(0), tab.locator('[data-fixture="app"] button').nth(1)];
  assert.equal(await ring(chosen), 'solid 2px -2px', 'before: the chosen outline');
  await tab.keyboard.press('Shift');
  await other.focus();
  await tab.keyboard.press('Tab');
  assert.equal(await chosen.evaluate((el: Element) => el === document.activeElement && el.matches(':focus-visible')), true, 'keyboard focus is on the chosen item');
  assert.equal(await ring(chosen), 'solid 3px -3px', 'during: a thicker ring');
  await tab.keyboard.press('Tab');
  assert.equal(await ring(chosen), 'solid 2px -2px', 'after: the chosen outline again');
  assert.deepEqual(errors, []);
  await context.close();
});

test('forced colours: today, when chosen, still reads as chosen (a dashed outline, and its disc ringed double, with focus too)', async () => {
  const { context, tab, errors } = await mount('light', 1280, 'active', true);
  const chosen = tab.locator('[data-fixture="week"] button[aria-pressed="true"]');
  assert.equal(await chosen.getAttribute('aria-current'), 'date', 'the chosen day is today');
  const ring = (target: any) => target.evaluate((el: Element) => { const s = getComputedStyle(el); return `${s.outlineStyle} ${s.outlineWidth} ${s.outlineOffset}`; });
  await tab.locator('body').focus();
  assert.equal(await chosen.evaluate((el: Element) => getComputedStyle(el).outlineStyle), 'dashed');
  // Today's disc has a solid ring of its own in forced colours; chosen, it turns double, in week and month.
  for (const disc of [chosen.locator('[data-today]'), tab.locator('[data-fixture="month"] [data-day-chosen="true"] [data-today]')]) {
    assert.equal(await ring(disc), 'double 4px 0px', 'chosen today: a double ring');
  }
  // With keyboard focus on the chosen header, the dashed outline gives way to focus; the double ring still says chosen.
  await tab.keyboard.press('Shift');
  await chosen.focus();
  assert.equal(await chosen.evaluate((el: Element) => el.matches(':focus-visible')), true, 'keyboard focus is on the header');
  assert.notEqual(await chosen.evaluate((el: Element) => getComputedStyle(el).outlineStyle), 'dashed', 'focus, not the dashed outline, on the header');
  assert.equal(await ring(chosen.locator('[data-today]')), 'double 4px 0px', 'the double ring shows with focus on the header');
  await chosen.blur();
  // The ring clears today's first item in the month.
  const cell = tab.locator('[data-fixture="month"] [data-day-chosen="true"]');
  const [discBottom, chipTop] = await cell.evaluate((el: Element) => [el.querySelector('[data-today]')!.getBoundingClientRect().bottom, el.querySelector('.deft-cal-task')!.getBoundingClientRect().top]);
  assert.ok(chipTop - discBottom >= 4, `the double ring (4px) clears the first item: ${chipTop - discBottom}px`);
  assert.deepEqual(errors, []);
  await context.close();
});
