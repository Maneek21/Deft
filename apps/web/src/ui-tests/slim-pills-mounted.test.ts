import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { appHtml, appStyles } from '../../test/mounted/app-styles';
import { takes44, tapFaults } from '../../test/mounted/tap-area';

// Slim pills (170): on a phone or tablet a pill shows 32 px high and still takes a tap over 44 by 44 px, from an unseen
// ::after, and so does every other button with round ends. Measured in the browser, on the shared components and on the
// class strings the pages use. Rows, fields, square choices and round icon buttons keep the 44 px box, and a laptop keeps its sizes.
const web = fileURLToPath(new URL('../..', import.meta.url));
const require = createRequire(path.join(web, 'package.json'));
const { chromium } = require('playwright');
const { build } = require('esbuild');

const HARNESS = `
import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { History, Smile, SmilePlus } from 'lucide-react';
import { AgentMessageBlocks } from './src/components/agent-message-blocks';
import { SegmentedTabs } from './src/components/segmented-tabs';
import { SpaceChatHeader } from './src/components/space-chat-header';
import { LabelPicker } from './src/components/label-picker';
import { TagPicker } from './src/components/tag-picker';

const LONG = 'WWWWWWWW MMMMMMMM WWWWWWWW MMMMMMMM WWWWWWWW to the end';
const SOURCES = ['Beacon 2.0 launch brief', 'Launch blog post', LONG, 'DNS', 'Pricing answers', 'Status page plan', 'Beta teams list', 'Open questions']
  .map((title, i) => ({ type: 'page', id: 'p' + i, title, url: '/knowledge?page=p' + i }));
const count = (name) => () => { window.__taps = { ...window.__taps, [name]: (window.__taps?.[name] || 0) + 1 }; };

function Harness() {
  const [tab, setTab] = useState('needs_you');
  return <main data-ready style={{ padding: 16 }}>
    <section aria-label="Header"><SpaceChatHeader isDm={false} name="beacon-2-launch" topic="" activeTab="chat" onTab={() => {}} pinCount={2} memberCount={6}
      onMembers={() => {}} notifyLevel="all" onNotifyLevel={() => {}} onCatchUp={() => {}} showKnowledge={false} onToggleKnowledge={() => {}}
      huddle={<button className="deft-pill" aria-label="Start a huddle"><History size={14} /><span className="hidden md:inline">Huddle</span></button>} /></section>
    <section aria-label="Answer" style={{ marginTop: 24 }}>
      <p>Everything else in the launch brief is done.</p>
      <AgentMessageBlocks blocks={[{ type: 'tool_use', id: 't1', name: 'search_tasks', input: { q: 'launch' } }]} citations={SOURCES} />
    </section>
    <section aria-label="Reactions" style={{ marginTop: 24 }}>
      <div className="flex flex-wrap gap-1.5 mt-1.5">
        {['👍 2', '🎉 1', '👀 3', '🚀 1', '✅ 4', '🙏 1', '🔥 2', '💯 1'].map((r) => <button key={r} type="button" aria-pressed={r === '👍 2'} className="deft-chip justify-center">{r}</button>)}
        <div className="relative"><button type="button" aria-label="Add reaction" className="deft-chip h-6 justify-center"><Smile size={14} /></button></div>
      </div>
    </section>
    <section aria-label="Card reactions" style={{ marginTop: 24, width: 150 }}>
      <div className="flex flex-wrap items-center gap-1">
        {['👍', '❤️', '🎉', '👀', '🚀'].map((r) => <button key={r} type="button" className="deft-chip justify-center border-transparent bg-transparent px-2 py-0">{r}</button>)}
        <button type="button" aria-label="Add card reaction" className="deft-chip min-h-5 justify-center px-2 py-0"><SmilePlus size={13} /></button>
      </div>
    </section>
    <section aria-label="Lists" style={{ marginTop: 24 }}>
      <SegmentedTabs label="Notifications lists" value={tab} onChange={setTab} items={[{ id: 'needs_you', label: 'Needs you', count: 4 }, { id: 'updates', label: 'Updates', count: 12 }, { id: 'activity', label: 'Activity', icon: <History size={14} /> }]} />
    </section>
    <section aria-label="Filters" style={{ marginTop: 24 }}>
      <div className="flex flex-wrap gap-2">
        {['Everything', 'Decisions', 'Resources', 'Procedures', 'Facts', 'Concepts', 'Entities', 'Preferences', 'Mine', 'Org'].map((name, i) =>
          <button key={name} type="button" className="deft-pill" data-active={i === 0 ? 'true' : undefined} onClick={count(name)}>{name}</button>)}
      </div>
    </section>
    <section aria-label="Type row" style={{ marginTop: 24 }}>
      <div className="no-scrollbar mb-2 flex items-center gap-1.5 overflow-x-auto max-[721px]:py-1.5 pointer-coarse:py-1.5">
        {['Decision', 'Resource', 'Procedure', 'Fact', 'Concept', 'Entity', 'Preference'].map((name) => <button key={name} type="button" className="deft-chip">{name}</button>)}
      </div>
    </section>
    <section aria-label="Task filters" style={{ marginTop: 24 }}>
      <div className="no-scrollbar flex flex-shrink-0 items-center gap-1.5 overflow-x-auto border-b border-[var(--ghost-border)] px-4 pb-2.5 pt-1 max-[721px]:pt-1.5 pointer-coarse:pt-1.5">
        {['Assignee', 'Priority', 'Label', 'Due date', 'Status'].map((name) => <button key={name} type="button" className="deft-pill">{name}</button>)}
      </div>
    </section>
    <section aria-label="Choices" style={{ marginTop: 24 }}>
      <div role="radiogroup" className="flex flex-wrap gap-2">
        {['Light', 'Dark', 'System'].map((name) => <label key={name} className="group relative inline-flex cursor-pointer">
          <input type="radio" className="peer sr-only" name="mode" value={name} />
          <span className="deft-slim flex min-h-11 items-center gap-2 rounded-full border border-[var(--input-border)] px-4 text-[13px]">{name}</span>
        </label>)}
      </div>
    </section>
    <section aria-label="Card" style={{ marginTop: 24 }}>
      <div className="flex flex-wrap items-center gap-2">
        <button type="button" className="deft-btn deft-btn-primary">Review</button>
        <button type="button" className="deft-btn deft-btn-secondary">Dismiss</button>
        <button type="button" className="deft-btn deft-btn-ghost deft-slim" onClick={count('Details')}>Details</button>
      </div>
    </section>
    <section aria-label="Unchanged" style={{ marginTop: 24, display: 'flex', flexDirection: 'column', gap: 12, alignItems: 'flex-start' }}>
      <button type="button" className="deft-btn deft-btn-primary">Create task</button>
      <button type="button" className="deft-btn deft-btn-secondary deft-btn-sm">Mark seen</button>
      <button type="button" className="deft-list-row">A list row</button>
      <button type="button" className="deft-nav-row">A nav row</button>
      <button type="button" className="deft-icon-button" aria-label="An icon">*</button>
      <button type="button" className="deft-btn deft-btn-primary h-9 w-9 rounded-full !p-0" aria-label="Send it">*</button>
      <input className="deft-input" aria-label="A field" />
    </section>
    <section aria-label="Labels" style={{ marginTop: 24 }}>
      <LabelPicker taskId="t1" onLabelsChange={() => {}} appliedLabels={[{ id: 'l1', name: 'UX', color: '#3B82F6' }, { id: 'l2', name: 'Launch', color: '#EC4899' }, { id: 'l3', name: 'QA', color: '#10B981' }]} />
    </section>
    <section aria-label="Tags" style={{ marginTop: 24 }}>
      <TagPicker entityType="task" entityId="t1" onTagsChange={() => {}} appliedTags={[{ id: 'g1', name: 'ops', color: '#F59E0B' }, { id: 'g2', name: 'venue', color: '#6366F1' }]} />
    </section>
    <section aria-label="People" style={{ marginTop: 24 }}>
      <div className="flex flex-wrap items-center gap-1.5">
        {['Ana', 'Ravi'].map((name) => <span key={name} className="deft-chip" style={{ paddingRight: 2 }}><span className="min-w-0 truncate">{name}</span>
          <button type="button" aria-label={'Remove ' + name} className="deft-control flex h-5 w-5 flex-shrink-0 items-center justify-center rounded-full">x</button></span>)}
      </div>
    </section>
    <section aria-label="Statuses" style={{ marginTop: 24 }}>
      <div className="flex gap-2">{['Doing', 'Done'].map((name) => <button key={name} type="button" aria-pressed={name === 'Doing'} className="deft-slim rounded-full border px-3">{name}</button>)}</div>
    </section>
    <section aria-label="Author gaps" style={{ marginTop: 24 }}>
      <div className="flex flex-wrap gap-4"><button type="button" className="deft-pill">One</button><button type="button" className="deft-pill">Two</button></div>
    </section>
    <div style={{ height: 600 }} />
  </main>;
}
createRoot(document.getElementById('root')).render(<Harness/>);`;

/** Every slim control on the page: the shared classes, the opt-in one and the rounded button. */
const PILLS = '.deft-pill, .deft-tab, button.deft-chip, a.deft-chip, .deft-slim, .deft-btn:not(.p-0, .px-0, .\\!p-0, .\\!px-0)';
const PHONE = { width: 390, height: 844, touch: true };
const TABLET = { width: 820, height: 1180, touch: true };
const LAPTOP = { width: 1440, height: 900, touch: false };

let css = '';
let js = '';
let browser: any;
before(async () => {
  css = await appStyles(['src/components/agent-message-blocks.tsx', 'src/components/segmented-tabs.tsx', 'src/components/space-chat-header.tsx', 'src/components/label-picker.tsx', 'src/components/tag-picker.tsx', 'src/components/task-label-chip.tsx', 'src/ui-tests/slim-pills-mounted.test.ts']);
  const result = await build({
    stdin: { resolveDir: web, loader: 'tsx', contents: HARNESS },
    bundle: true, write: false, platform: 'browser', format: 'iife', jsx: 'automatic', loader: { '.css': 'empty' },
    banner: { js: 'var process = { env: {} };' }, define: { 'process.env.NODE_ENV': '"test"' },
    alias: { '@/lib/auth-context': path.join(web, 'test/mounted/deft-auth.tsx'), '@': path.join(web, 'src') },
  });
  js = result.outputFiles[0].text;
  browser = await chromium.launch({ headless: true, ...(process.env.DEFT_TEST_BROWSER_EXECUTABLE ? { executablePath: process.env.DEFT_TEST_BROWSER_EXECUTABLE } : {}) });
});
after(async () => { await browser?.close(); });

async function open(t: any, size: { width: number; height: number; touch: boolean }, { theme = 'dark', ...options }: { theme?: 'light' | 'dark'; forcedColors?: 'active'; reducedMotion?: 'reduce' } = {}) {
  const context = await browser.newContext({ viewport: { width: size.width, height: size.height }, hasTouch: size.touch, isMobile: size.touch, ...options });
  t.after(() => context.close());
  const page = await context.newPage();
  page.setDefaultTimeout(8000);
  const errors: string[] = [];
  page.on('pageerror', (e: Error) => errors.push(e.message));
  await page.setContent(appHtml({ theme, css }));
  await page.addScriptTag({ content: js });
  await page.locator('[data-ready]').waitFor();
  return { page, errors };
}

/** Each shown pill: its box, and which of the four points just inside the 44 px area around its middle do not reach it. */
const measure = (page: any) => page.evaluate((selector: string) => [...document.querySelectorAll<HTMLElement>(selector)]
  .filter((el) => el.getClientRects().length > 0 && getComputedStyle(el).visibility !== 'hidden')
  .map((el) => {
    el.scrollIntoView({ block: 'center', inline: 'center' });
    const box = el.getBoundingClientRect();
    const x = box.left + box.width / 2, y = box.top + box.height / 2;
    const halfWidth = Math.max(box.width, 44) / 2 - 1, halfHeight = Math.max(box.height, 44) / 2 - 1;
    const points = { top: [x, y - halfHeight], bottom: [x, y + halfHeight], left: [x - halfWidth, y], right: [x + halfWidth, y] };
    // The whole area is asked for: a side that a scrolling row cuts off is a miss.
    const missed = Object.entries(points).filter(([, [px, py]]) => {
      const hit = document.elementFromPoint(px!, py!);
      return !(hit && el.contains(hit));
    }).map(([side]) => side);
    return { name: el.textContent || el.getAttribute('aria-label') || el.tagName, width: box.width, height: box.height, missed };
  }), PILLS);

/** Pairs of pills, in one section, whose tap areas cross another line's or reach into the other's visible box. */
const collisions = (page: any) => page.evaluate((selector: string) => {
  const found: string[] = [];
  for (const section of document.querySelectorAll('section')) {
    const pills = [...section.querySelectorAll<HTMLElement>(selector)].filter((el) => el.getClientRects().length > 0).map((el) => {
      const b = el.getBoundingClientRect();
      const w = Math.max(b.width, 44), h = Math.max(b.height, 44);
      const x = b.left + b.width / 2, y = b.top + b.height / 2;
      return { name: el.textContent || el.getAttribute('aria-label'), b, tap: { left: x - w / 2, right: x + w / 2, top: y - h / 2, bottom: y + h / 2 } };
    });
    for (const [i, one] of pills.entries()) for (const two of pills.slice(i + 1)) {
      const otherLine = Math.abs(one.b.top - two.b.top) > 8;
      const [reaches, reached, lines] = [[one.tap, two.b], [two.tap, one.b], [one.tap, two.tap]].map(([a, c]: any[]) => a.left < c.right - 0.5 && c.left < a.right - 0.5 && a.top < c.bottom - 0.5 && c.top < a.bottom - 0.5);
      if (reaches || reached || (otherLine && lines)) found.push(`${section.getAttribute('aria-label')}: ${one.name} / ${two.name}`);
    }
  }
  return found;
}, PILLS);

const height = async (locator: any) => Math.round((await locator.boundingBox())!.height);

for (const [name, size] of [['phone 390x844', PHONE], ['tablet 820x1180', TABLET]] as const) {
  test(`${name}: every pill shows 32 px high and takes a tap over 44 by 44`, async (t) => {
    const { page, errors } = await open(t, size);
    const pills = await measure(page);
    assert.ok(pills.length > 40, `${pills.length} pills measured`);
    for (const label of ['Search Tasks', 'Launch blog post', 'Needs you4', 'Details', 'Decisions', 'Light']) assert.ok(pills.some((p: any) => p.name === label), label);
    assert.deepEqual(pills.filter((p: any) => Math.abs(p.height - 32) > 0.5).map((p: any) => `${p.name} ${p.width}x${p.height}`), []);
    assert.deepEqual(pills.filter((p: any) => p.missed.length).map((p: any) => `${p.name} (${p.width}x${p.height}) missed ${p.missed}`), []);
    assert.deepEqual(errors, []);
  });

  test(`${name}: no pill's tap area reaches into another pill, and lines of pills keep their tap areas apart`, async (t) => {
    const { page } = await open(t, size);
    const filters = page.getByRole('region', { name: 'Filters' }).getByRole('button');
    if (size === PHONE) assert.ok(new Set(await filters.evaluateAll((els: Element[]) => els.map((el) => el.getBoundingClientRect().top))).size > 1, 'the filters wrap');
    assert.deepEqual(await collisions(page), []);
  });

  test(`${name}: a tap 5 px above or below a pill's edge works it`, async (t) => {
    const { page } = await open(t, size);
    for (const [region, button] of [['Filters', 'Decisions'], ['Card', 'Details']] as const) {
      const target = page.getByRole('region', { name: region }).getByRole('button', { name: button });
      await target.scrollIntoViewIfNeeded();
      const box = (await target.boundingBox())!;
      await page.touchscreen.tap(box.x + box.width / 2, box.y - 5);
      await page.touchscreen.tap(box.x + box.width / 2, box.y + box.height + 5);
      assert.equal(await page.evaluate((key: string) => (window as any).__taps?.[key], button), 2, button);
    }
    const tool = page.getByRole('button', { name: 'Search Tasks' });
    await tool.scrollIntoViewIfNeeded();
    const box = (await tool.boundingBox())!;
    await page.touchscreen.tap(box.x + box.width / 2, box.y - 5);
    await page.locator('button[aria-expanded="true"]', { hasText: 'Search Tasks' }).waitFor();
  });

  test(`${name}: rounded buttons are slim; rows, fields, icon buttons and a round icon keep their 44 px box`, async (t) => {
    const { page } = await open(t, size);
    const part = page.getByRole('region', { name: 'Unchanged' });
    for (const control of [part.getByRole('button', { name: 'A list row' }), part.getByRole('button', { name: 'A nav row' }), part.getByRole('button', { name: 'An icon' }),
      part.getByRole('textbox', { name: 'A field' }), part.getByRole('button', { name: 'Send it' })]) assert.equal(await height(control), 44);
    for (const control of [part.getByRole('button', { name: 'Create task' }), part.getByRole('button', { name: 'Mark seen' }),
      page.getByRole('region', { name: 'Card' }).getByRole('button', { name: 'Review' })]) assert.equal(await height(control), 32);
  });
}

test('phone: the tabs\' track is 44 px tall and painted 40 px, with the same 4 px round its tabs as on a laptop', async (t) => {
  const { page } = await open(t, PHONE);
  const track = page.getByRole('tablist', { name: 'Notifications lists' });
  await track.scrollIntoViewIfNeeded();
  const box = (await track.boundingBox())!;
  assert.equal(Math.round(box.height), 44);
  assert.equal(await height(track.getByRole('tab').first()), 32);
  // Down a column between the track's left end and its middle: the page's ground for 2 px, then the track.
  const shot = (await page.screenshot({ clip: { x: box.x + 40, y: box.y - 2, width: 1, height: box.height + 4 } })).toString('base64');
  const column: string[] = await page.evaluate(async (data: string) => {
    const image = new Image();
    image.src = 'data:image/png;base64,' + data;
    await image.decode();
    const canvas = Object.assign(document.createElement('canvas'), { width: image.width, height: image.height });
    const context = canvas.getContext('2d')!;
    context.drawImage(image, 0, 0);
    return Array.from({ length: image.height }, (_, y) => context.getImageData(0, y, 1, 1).data.slice(0, 3).join(','));
  }, shot);
  const scale = column.length / (box.height + 4);
  const at = (y: number) => column[Math.floor((y + 2) * scale)];
  // A gradient is dithered by a step or two, so colours are compared by distance.
  const fromGround = (y: number) => Math.max(...at(y)!.split(',').map((part, i) => Math.abs(Number(part) - Number(at(-1)!.split(',')[i]))));
  assert.ok(fromGround(3.5) > 8 && fromGround(box.height - 3.5) > 8, 'the track is painted 2 px in');
  assert.ok(fromGround(1) <= 3 && fromGround(box.height - 1) <= 3, 'and not in its top and bottom 2 px');
});

test('laptop 1440: pills, chips, tabs and the opt-in buttons keep their sizes, with no extra tap area', async (t) => {
  const { page } = await open(t, LAPTOP);
  const filters = page.getByRole('region', { name: 'Filters' }).getByRole('button', { name: 'Decisions' });
  assert.equal(await height(filters), 30);
  // A source chip stretches to the 28 px of the "+2 more" button on its line, as before.
  assert.equal(await height(page.getByRole('link', { name: 'Launch blog post' })), 28);
  assert.equal(await height(page.getByRole('button', { name: 'Search Tasks' })), 24);
  assert.equal(await height(page.getByRole('tab', { name: /Needs you/ })), 28);
  assert.equal(await height(page.getByRole('tablist', { name: 'Notifications lists' })), 36);
  assert.equal(await height(page.getByRole('button', { name: 'Details' })), 32);
  assert.equal(await height(page.getByRole('region', { name: 'Choices' }).locator('span.deft-slim').first()), 44);
  const extra = await page.evaluate((selector: string) => [...document.querySelectorAll(selector)]// (A tab and the alerts picker are positioned on a laptop too.)
    .filter((el) => getComputedStyle(el, '::after').content !== 'none' || (getComputedStyle(el).position !== 'static' && !el.matches('.deft-tab, .relative'))).map((el) => el.textContent), PILLS);
  assert.deepEqual(extra, []);
});

test('phone: the keyboard\'s ring has its room in every row that scrolls', async (t) => {
  const { page } = await open(t, PHONE);
  const cut = await page.evaluate((selector: string) => [...document.querySelectorAll<HTMLElement>(selector)].flatMap((el) => {
    const row = el.closest('.overflow-x-auto, .deft-tabs');
    if (!row || el.getClientRects().length === 0) return [];
    const a = el.getBoundingClientRect(), b = row.getBoundingClientRect();
    return a.top - 4 >= b.top - 0.5 && a.bottom + 4 <= b.bottom + 0.5 ? [] : [`${el.textContent} ${a.top - b.top}/${b.bottom - a.bottom}`];
  }), PILLS);
  assert.deepEqual(cut, []);
  // Nothing in those rows can be scrolled up or down by the tap areas.
  assert.deepEqual(await page.evaluate(() => [...document.querySelectorAll('.overflow-x-auto, .deft-tabs')].filter((row) => row.scrollHeight > row.clientHeight).map((row) => row.textContent)), []);
});

test('phone, forced colours and reduced motion: a pill keeps its outline, the tap area draws nothing and nothing in it moves', async (t) => {
  const { page } = await open(t, PHONE, { forcedColors: 'active', reducedMotion: 'reduce' });
  const pill = page.getByRole('region', { name: 'Filters' }).getByRole('button', { name: 'Decisions' });
  const seen = await pill.evaluate((el: Element) => {
    const own = getComputedStyle(el), after = getComputedStyle(el, '::after');
    return { border: `${own.borderTopWidth} ${own.borderTopStyle}`, borderColor: own.borderTopColor, afterBorder: after.borderTopWidth, afterFill: after.backgroundColor, animation: after.animationName, transition: after.transitionDuration };
  });
  assert.equal(seen.border, '1px solid');
  assert.doesNotMatch(seen.borderColor, /rgba\(.*, 0\)|transparent/);
  assert.deepEqual([seen.afterBorder, seen.animation, seen.transition], ['0px', 'none', '0s']);
  assert.match(seen.afterFill, /^rgba\(\d+, \d+, \d+, 0\)$/, 'no fill');
  assert.equal(await page.getByRole('tablist', { name: 'Notifications lists' }).evaluate((el: Element) => getComputedStyle(el).backgroundImage), 'none');
});

test('phone: the ring of the first and last pill of a sideways row is drawn inside the row', async (t) => {
  const { page, errors } = await open(t, PHONE);
  const chips = page.getByRole('region', { name: 'Type row' }).getByRole('button');
  for (const chip of [chips.first(), chips.last()]) {
    await chip.focus();
    const over = await chip.evaluate((el: HTMLElement) => {
      el.scrollIntoView({ block: 'center', inline: 'nearest' });
      const style = getComputedStyle(el), box = el.getBoundingClientRect(), row = el.closest('.overflow-x-auto')!.getBoundingClientRect();
      const reach = style.outlineStyle === 'none' ? Number.NaN : parseFloat(style.outlineOffset) + parseFloat(style.outlineWidth);
      return { name: el.textContent, left: row.left - (box.left - reach), right: box.right + reach - row.right };
    });
    assert.ok(over.left <= 0.5 && over.right <= 0.5, JSON.stringify(over));
  }
  assert.deepEqual(errors, []);
});

for (const [name, size] of [['phone 390x844', PHONE], ['tablet 820x1180', TABLET]] as const) {
  test(`${name}: a chip that can be removed is 32 px high, and its small remove button takes 44 by 44 without reaching the next`, async (t) => {
    const { page } = await open(t, size);
    for (const region of ['Labels', 'Tags', 'People']) {
      const part = page.getByRole('region', { name: region });
      const chips = part.locator('.deft-chip:has(> button)');
      await chips.first().waitFor();
      assert.deepEqual(await chips.evaluateAll((all: HTMLElement[]) => all.map((el) => Math.round(el.getBoundingClientRect().height))), Array(await chips.count()).fill(32), region);
      const removes = part.locator('.deft-chip > button');
      assert.deepEqual(await removes.evaluateAll((all: HTMLElement[]) => all.map((el) => Math.round(el.getBoundingClientRect().width))), Array(await removes.count()).fill(24), region);
      assert.deepEqual(await tapFaults(part.getByRole('button')), [], region);
    }
  });

  test(`${name}: a long source title stays on one line with an ellipsis, keeps its whole name and its tap area`, async (t) => {
    const { page } = await open(t, size);
    const link = page.getByRole('region', { name: 'Answer' }).getByRole('link', { name: /^WWWWWWWW MMMMMMMM .* to the end$/ });
    assert.equal(await height(link), 32);
    assert.ok(await takes44(link), 'it takes a tap over 44 by 44');
    if (size === PHONE) assert.ok(await link.locator('span').last().evaluate((el: HTMLElement) => el.scrollWidth > el.clientWidth && getComputedStyle(el).textOverflow === 'ellipsis'), 'cut with an ellipsis');
  });
}

test('phone: a wider gap an author gave stays, and the chat header is not made taller', async (t) => {
  const { page } = await open(t, PHONE);
  const gaps = (locator: any) => locator.evaluate((el: Element) => [getComputedStyle(el).rowGap, getComputedStyle(el).columnGap]);
  assert.deepEqual(await gaps(page.getByRole('region', { name: 'Author gaps' }).locator('div')), ['16px', '16px']);
  const [row, column] = await gaps(page.locator('[data-chat-header]'));
  assert.ok(row !== '12px' && column !== '8px', `the header keeps its own gaps: ${row} ${column}`);
});

test('phone, forced colours: a pressed slim button keeps its selected line and underline, with and without the focus on it', async (t) => {
  const { page } = await open(t, PHONE, { forcedColors: 'active' });
  const part = page.getByRole('region', { name: 'Statuses' });
  const pressed = part.getByRole('button', { name: 'Doing' });
  const drawn = (locator: any) => locator.evaluate((el: Element) => { const s = getComputedStyle(el); return [s.outlineStyle, s.outlineOffset, s.textDecorationLine]; });
  assert.deepEqual(await drawn(pressed), ['solid', '-2px', 'underline']);
  assert.notEqual((await drawn(part.getByRole('button', { name: 'Done' })))[2], 'underline');
  await pressed.focus();
  const [outline, , line] = await drawn(pressed);
  assert.equal(line, 'underline', 'the underline stays under the focus ring');
  assert.notEqual(outline, 'none', 'the focus is drawn');
});

test('phone: a tap area that a scrolling row cuts off is not counted as there', async (t) => {
  const { page } = await open(t, PHONE);
  // A 36 px pill at the very start of a row that scrolls: the 4 px of its tap area left of it are outside the row.
  await page.evaluate(() => {
    const row = document.createElement('div');
    row.className = 'overflow-x-auto';
    row.style.cssText = 'display:flex;width:200px;margin-left:40px;padding:8px 0';
    row.innerHTML = '<button type="button" class="deft-pill" style="width:36px;padding:0" aria-label="Cut off">x</button>';
    document.querySelector('main')!.prepend(row);
  });
  assert.equal(await takes44(page.getByRole('button', { name: 'Cut off' })), false);
});
