import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { appHtml, appStyles } from '../../test/mounted/app-styles';

// Release 170, piece 24, in a browser on the app's styles: what was a coloured bar on one edge of a box is drawn as a
// fill, a 1px line all round, a dot or an icon, in light and dark. Each box's computed edges are read: no edge is wider
// or of another colour than the rest. Forced colours keep an outline for what is chosen.
const web = fileURLToPath(new URL('../..', import.meta.url));
const require = createRequire(path.join(web, 'package.json'));
const { chromium } = require('playwright');
const { build } = require('esbuild');

const NEXT_LINK = "import { createElement } from 'react'; export default function Link({ href, children, prefetch, ...rest }) { return createElement('a', { href, ...rest }, children); }";
const ORIGIN = 'http://stripes.test';

let css = '';
let js = '';
let browser: any;
before(async () => {
  css = await appStyles(['src/components/calendar', 'src/components/apps/recovered-draft-notice.tsx', 'src/components/documents/suggestion-banner.tsx',
    'src/components/person-avatar.tsx', 'src/components/task-card-unified.tsx', 'src/components/status-mark.tsx', 'src/components/record-key.tsx']);
  const source = (file: string) => JSON.stringify(path.join(web, 'src', file));
  const result = await build({
    stdin: {
      contents: `import { createElement as h } from 'react';
import { createRoot } from 'react-dom/client';
import { WeekView } from ${source('components/calendar/week-view.tsx')};
import { RecoveredDraftNotice } from ${source('components/apps/recovered-draft-notice.tsx')};
import { SuggestionBanner } from ${source('components/documents/suggestion-banner.tsx')};
import { setUserTimezone } from ${source('lib/time.ts')};
setUserTimezone('UTC');
const at = (time) => '2026-12-16T' + time + ':00.000Z';
const event = (id, title, start, end) => ({ id, title, body: null, event_type: 'calendar_event', url: null, timestamp: start, source: 'native', viewer_is_owner: true, documents: [], metadata: { start, end, attendees: [], status: 'confirmed' } });
const bucket = { events: [event('kickoff', 'Kickoff', at('09:00'), at('10:00')), event('sync', 'Quick sync', at('10:30'), at('10:45')),
  event('review', 'Design review', at('13:00'), at('14:00')), event('vendor', 'Vendor call', at('13:30'), at('14:30'))], tasks: [], notes: [], reminders: [] };
const html = (markup) => h('div', { dangerouslySetInnerHTML: { __html: markup } });
createRoot(document.getElementById('root')).render(h('div', { style: { width: window.__width } },
  h('div', { style: { height: '600px', display: 'flex', flexDirection: 'column' } },
    h(WeekView, { anchor: new Date(2026, 11, 16, 12), buckets: new Map([['2026-12-16', bucket]]), selectedDay: '2026-12-17', onSelectDay() {} })),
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
      b.onResolve({ filter: /^next\/link$/ }, (args: any) => ({ path: args.path, namespace: 'next-stub' }));
      b.onLoad({ filter: /.*/, namespace: 'next-stub' }, () => ({ contents: NEXT_LINK, loader: 'js', resolveDir: web }));
    } }],
  });
  js = result.outputFiles[0].text;
  browser = await chromium.launch({ headless: true, ...(process.env.DEFT_TEST_BROWSER_EXECUTABLE ? { executablePath: process.env.DEFT_TEST_BROWSER_EXECUTABLE } : {}) });
});
after(async () => { await browser?.close(); });

async function mount(theme: 'light' | 'dark', width: number, forcedColors: 'active' | 'none' = 'none') {
  const context = await browser.newContext({ viewport: { width, height: 900 }, timezoneId: 'UTC', forcedColors });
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
  await tab.evaluate((w: number) => { (window as any).__width = `${w}px`; }, width);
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
  assert.doesNotMatch(look.shadow, /(?:^|, )(?:rgba?\([^)]*\)|color\([^)]*\)) -?[1-9]\d*px 0px 0px(?! \d)|inset -?[1-9]\d*px 0px 0px/, `${where}: no one-sided shadow (${look.shadow})`);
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
const token = (tab: any, name: string) => tab.evaluate((v: string) => { const p = document.createElement('i'); p.style.backgroundColor = `var(${v})`; document.body.append(p); const c = getComputedStyle(p).backgroundColor; p.remove(); return c; }, name);

for (const theme of ['light', 'dark'] as const) test(`${theme}: every former stripe is a fill, a line all round, a dot or an icon`, async () => {
  const { context, tab, errors } = await mount(theme, 1280);

  // A. The week's events: an hour, 15 minutes and two that overlap. Tint, a line inside every edge, a dot when wide.
  const events = tab.getByTestId('week-event');
  assert.equal(await events.count(), 4);
  for (let i = 0; i < 4; i += 1) {
    const box = events.nth(i);
    const look = await edges(box);
    evenAllRound(look, `event ${i}`);
    assert.match(look.shadow, /inset$|^.*0px 0px 0px 1px inset$/, `event ${i}: a 1px line all round (${look.shadow})`);
    assert.notEqual(look.background, 'rgba(0, 0, 0, 0)');
    const dot = box.locator('[data-cal-dot]');
    if ((await box.boundingBox())!.width >= 116) assert.ok(await dot.isVisible(), `event ${i}: the dot in a wide box`);
  }
  // Two that overlap sit apart, each with its own line.
  const [a, b] = [(await events.nth(2).boundingBox())!, (await events.nth(3).boundingBox())!];
  assert.ok(Math.min(a.x + a.width, b.x + b.width) <= Math.max(a.x, b.x) + 0.5, 'the overlapping pair sit side by side');

  // B. The selected day is the wash, with no bar; today keeps its disc.
  const selected = tab.locator('button[aria-pressed="true"]');
  assert.equal(await edges(selected).then((look) => look.background), await token(tab, '--day-chosen-bg'));
  assert.equal(await selected.locator('span[aria-hidden="true"]').count(), 0, 'no bar element');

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

test('forced colours: a chosen row, a chosen option and a calendar event keep an outline', async () => {
  const { context, tab, errors } = await mount('dark', 1280, 'active');
  for (const target of [tab.getByText('Chosen row', { exact: true }), tab.getByText('Chosen option', { exact: true }), tab.getByTestId('week-event').first()]) {
    assert.equal((await edges(target)).outline, 'solid');
  }
  assert.deepEqual(errors, []);
  await context.close();
});
