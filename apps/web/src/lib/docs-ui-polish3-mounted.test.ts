// Layout checks measure where overlays and screens come to rest, so these pages ask for reduced motion (motion 170).
import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { appStyles, appHtml } from '../../test/mounted/app-styles';

// DOCS-UI polish wave 3 (visual review 2, 2 Dec): layout checks at 390 px with touch and at 1280 px, on component
// harnesses (the component alone, with U1's appStyles in appHtml({ theme })).
// - D6: the document header's breadcrumb. With a long title the parent crumb keeps a readable width ("My drive" whole,
//   or at least six characters and an ellipsis), never a sliver, at 390 and at 1280.

const web = fileURLToPath(new URL('../..', import.meta.url));
const require = createRequire(path.join(web, 'package.json'));
const { chromium } = require('playwright');
const { build } = require('esbuild');

const launch = () => chromium.launch({ headless: true, ...(process.env.DEFT_TEST_BROWSER_EXECUTABLE ? { executablePath: process.env.DEFT_TEST_BROWSER_EXECUTABLE } : {}) });

const NEXT_LINK = "import { createElement } from 'react'; export default function Link({ href, children, prefetch, ...rest }) { return createElement('a', { href, ...rest }, children); }";

async function bundleOf(contents: string): Promise<string> {
  const result = await build({
    stdin: { resolveDir: web, loader: 'tsx', contents },
    bundle: true, write: false, platform: 'browser', format: 'iife', jsx: 'automatic',
    banner: { js: 'var process = { env: {} };' },
    alias: { '@': path.join(web, 'src') }, define: { 'process.env.NODE_ENV': '"test"', 'process.env.NEXT_PUBLIC_API_URL': '"http://127.0.0.1"' },
    loader: { '.css': 'empty' },
    plugins: [{
      name: 'next-stubs',
      setup(b: any) {
        b.onResolve({ filter: /^next\/link$/ }, (args: any) => ({ path: args.path, namespace: 'next-stub' }));
        b.onLoad({ filter: /.*/, namespace: 'next-stub' }, () => ({ contents: NEXT_LINK, loader: 'js', resolveDir: web }));
      },
    }],
  });
  return result.outputFiles[0].text as string;
}

type Box = { x: number; y: number; width: number; height: number };

const LONG_TITLE = `UnbrokenLongTitle${'x'.repeat(80)}`;

const CRUMB_HARNESS = `
import React from 'react';
import { createRoot } from 'react-dom/client';
import { DocumentHeader } from './src/components/documents/document-header';
const noop = () => {};
createRoot(document.getElementById('root')).render(
  <div style={{ width: window.__width || '100%' }}>
    <DocumentHeader title={window.__title} breadcrumb={window.__crumbs} titleInBar={window.__inBar !== false} role="edit" guest={false} driveKind="open" presence={[]} status={null} isTemplate={false}
      onHistory={noop} onShare={noop} onCopyLink={noop} onMove={noop} onToggleTemplate={noop} onDelete={noop} />
  </div>);`;

/** The parent crumb's text box: its width, the width its text needs, and the width of its first six characters and "…". */
type CrumbMeasure = { link: Box; text: string; shown: number; needed: number; sixAndEllipsis: number; href: string };

test('polish3 D6: with a long title the parent crumb keeps a readable width (whole, or six characters and "…"), at 390 and 1280', async () => {
  const css = await appStyles(['src/components/documents/document-header.tsx']);
  const js = await bundleOf(CRUMB_HARNESS);
  const browser = await launch();
  try {
    const cases = [
      { parent: 'My drive', whole: true },
      { parent: 'Engineering architecture reviews', whole: false },
    ];
    for (const theme of ['dark', 'light'] as const) {
      for (const phone of [true, false]) {
        for (const { parent, whole } of cases) {
          const context = await browser.newContext({ reducedMotion: 'reduce', ...(phone
            ? { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true }
            : { viewport: { width: 1280, height: 800 } }) });
          const tab = await context.newPage();
          const errors: string[] = [];
          tab.on('pageerror', (e: Error) => errors.push(e.message));
          await tab.setContent(appHtml({ theme, css }));
          // 170: on a phone the place is named while the title is on the page. Once the title is in the bar the place is an
          // arrow (document-page-mounted.test.ts, "on a phone with three people here").
          await tab.evaluate(({ title, crumbs, inBar }: { title: string; crumbs: unknown; inBar: boolean }) => {
            (window as any).__title = title;
            (window as any).__crumbs = crumbs;
            (window as any).__inBar = inBar;
          }, { title: LONG_TITLE, crumbs: [{ type: 'drive', id: 'd1', title: parent }, { type: 'document', id: 'doc1', title: LONG_TITLE }], inBar: !phone });
          await tab.addScriptTag({ content: js });
          const nav = tab.getByRole('navigation', { name: 'Breadcrumb' });
          const link = nav.getByRole('link', { name: parent });
          await link.waitFor();
          const where = `${theme} ${phone ? '390' : '1280'} "${parent}"`;
          const measure: CrumbMeasure = await link.evaluate((el: HTMLElement): CrumbMeasure => {
            const text = el.querySelector('span') as HTMLElement;
            const context2d = document.createElement('canvas').getContext('2d')!;
            context2d.font = window.getComputedStyle(text).font;
            const content = text.textContent ?? '';
            const r = el.getBoundingClientRect();
            return {
              link: { x: r.x, y: r.y, width: r.width, height: r.height },
              text: content,
              shown: text.clientWidth,
              needed: text.scrollWidth,
              sixAndEllipsis: context2d.measureText(`${content.slice(0, 6)}…`).width,
              href: el.getAttribute('href') ?? '',
            };
          });
          assert.equal(measure.href, '/drive/d1', `${where}: the crumb links the parent`);
          if (whole) assert.ok(measure.needed <= measure.shown + 0.5, `${where}: the parent shows whole (${JSON.stringify(measure)})`);
          assert.ok(measure.shown + 0.5 >= measure.sixAndEllipsis, `${where}: at least six characters and "…" (${JSON.stringify(measure)})`);
          if (phone) assert.ok(measure.link.width >= 44 - 0.5 && measure.link.height >= 44 - 0.5, `${where}: a 44 px target (${JSON.stringify(measure.link)})`);
          // The title still gets the rest of the line and truncates; nothing scrolls sideways.
          const current: { shown: number; needed: number } = await nav.locator('[aria-current="page"]')
            .evaluate((el: HTMLElement): { shown: number; needed: number } => ({ shown: el.clientWidth, needed: el.scrollWidth }));
          if (!phone) assert.ok(current.shown >= 40, `${where}: the title keeps room (${JSON.stringify(current)})`);
          assert.ok(await tab.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), `${where}: no sideways scroll`);
          assert.deepEqual(errors, []);
          await context.close();
        }
      }
    }
  } finally {
    await browser.close();
  }
});

// DOCS-UI polish3 P15 (visual review 2, ui-P-agent-labels-1280-light.png): highlighted text sat flush against the bar.
// Highlighted paragraphs and headings get 10 px of inline padding, the tint reaching out into the margin, so the text
// doesn't move when a highlight comes or goes. Polish2's deferred minor: a heading inside a run lost its top margin. The
// block's own spacing now sits inside the run's continuous tint, so the run stays gapless and the heading keeps its
// spacing. A real TipTap editor with the document schema and AgentHighlights, styled by globals.css.
const INSET_HARNESS = `
import * as Y from 'yjs';
import { Editor } from '@tiptap/core';
import { documentSchemaExtensions } from '@deft/doc-schema/extensions';
import { AgentHighlights, AGENT_HIGHLIGHT_MAP, AGENT_HIGHLIGHT_KEY } from './src/lib/editor/agent-highlights';
const ydoc = new Y.Doc();
ydoc.getMap(AGENT_HIGHLIGHT_MAP).set(AGENT_HIGHLIGHT_KEY, window.__highlights);
const paragraph = (id, text) => ({ type: 'paragraph', attrs: { id }, content: [{ type: 'text', text }] });
const heading = (id, text, level = 2) => ({ type: 'heading', attrs: { id, level }, content: [{ type: 'text', text }] });
const root = document.getElementById('root');
root.style.padding = '0 32px';
new Editor({
  element: root,
  content: { type: 'doc', content: [paragraph('p1', 'First block'), heading('h1', 'A heading in the run'), heading('h2', 'A subheading right after it', 3), paragraph('p2', 'Second block'), paragraph('p3', 'Not highlighted')] },
  editorProps: { attributes: { class: 'deft-editor deft-document-editor' } },
  extensions: [...documentSchemaExtensions(), AgentHighlights.configure({ ydoc, nameFor: () => 'Scribe', now: () => Date.parse('2026-12-01T10:00:00Z') })],
});`;

type InsetBlock = { id: string | null; run: string | null; top: number; bottom: number; left: number; textLeft: number; textTop: number; textBottom: number };

test('polish3 P15: highlighted text is inset from the bar without moving; a heading in a run keeps its spacing inside a gapless tint', async () => {
  const css = await appStyles(['src/lib/editor']);
  const js = await bundleOf(INSET_HARNESS);
  const browser = await launch();
  const until = new Date(Date.parse('2026-12-01T10:00:00Z') + 10 * 60_000).toISOString();
  try {
    for (const theme of ['dark', 'light'] as const) {
      for (const width of [1280, 390]) {
        const mount = async (highlights: unknown[]) => {
          const context = await browser.newContext({ reducedMotion: 'reduce', ...(width === 390
            ? { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true }
            : { viewport: { width: 1280, height: 800 } }) });
          const tab = await context.newPage();
          const errors: string[] = [];
          tab.on('pageerror', (e: Error) => errors.push(e.message));
          await tab.setContent(appHtml({ theme, css }));
          await tab.evaluate((h: unknown) => { (window as any).__highlights = h; }, highlights);
          await tab.addScriptTag({ content: js });
          await tab.locator('.ProseMirror p').first().waitFor();
          if (highlights.length > 0) await tab.locator('[data-agent-highlight-label]').first().waitFor();
          const blocks: InsetBlock[] = await tab.evaluate((): InsetBlock[] => Array.from(document.querySelectorAll<HTMLElement>('.ProseMirror > p, .ProseMirror > h2, .ProseMirror > h3')).map((el): InsetBlock => {
            const box = el.getBoundingClientRect();
            const range = document.createRange();
            range.selectNodeContents(el);
            const text = range.getBoundingClientRect();
            return { id: el.getAttribute('data-id'), run: el.getAttribute('data-agent-run'), top: box.top, bottom: box.bottom, left: box.left,
              textLeft: text.left, textTop: text.top, textBottom: text.bottom };
          }));
          await context.close();
          assert.deepEqual(errors, []);
          return blocks;
        };
        const where = `${theme} ${width}`;
        const plain = await mount([]);
        const lit = await mount([{ blockIds: ['p1', 'h1', 'h2', 'p2'], agentUserId: 'u-scribe', askerUserId: 'u-olive', until }]);
        assert.deepEqual(lit.map((b) => b.run), ['start', 'middle', 'middle', 'end', null], `${where}: one run of four blocks`);
        const run = lit.slice(0, 4);
        const p3 = lit[4]!;
        // The inset: 8–12 px between the block's edge (the bar) and its text.
        for (const block of run) {
          const inset = block.textLeft - block.left;
          assert.ok(inset >= 8 && inset <= 12.5, `${where}: ${block.id}'s text is inset from the bar (${inset} px)`);
        }
        // The text doesn't move: it starts where the unhighlighted paragraph's does, and where it did without a highlight.
        for (const block of run) assert.ok(Math.abs(block.textLeft - p3.textLeft) <= 0.5, `${where}: ${block.id} keeps its text's place`);
        assert.ok(Math.abs(run[0]!.textLeft - plain[0]!.textLeft) <= 0.5, `${where}: the same place as without a highlight`);
        // A gapless run.
        for (let i = 1; i < run.length; i += 1) {
          assert.ok(Math.abs(run[i]!.top - run[i - 1]!.bottom) <= 0.5, `${where}: no gap inside the run (${JSON.stringify(lit)})`);
        }
        // The headings keep their spacing, h2 to h3 included (review M2): the gaps between the texts are as without a
        // highlight.
        const gaps = (b: InsetBlock[]): number[] => [1, 2, 3].map((i) => b[i]!.textTop - b[i - 1]!.textBottom);
        const [before, after] = [gaps(plain), gaps(lit)];
        for (let i = 0; i < before.length; i += 1) {
          assert.ok(Math.abs(after[i]! - before[i]!) <= 1,
            `${where}: the headings keep their spacing (plain ${JSON.stringify(before)}, highlighted ${JSON.stringify(after)})`);
        }
        const overflow = width === 390 ? lit.every((b) => b.left >= 0) : true;
        assert.ok(overflow, `${where}: the tint stays on screen`);
      }
    }
  } finally {
    await browser.close();
  }
});
// DOCS-UI polish3 P18 (visual review 2, ui-P-review-sheet-partial-390-dark.png, ui-P-approval-card-chat-390-light.png):
// on a phone the change list's checkboxes sat behind a ~40 px gutter: the review sheet's 16 px row padding plus the
// 44 px target's 13 px of slack around the 18 px box. On touch the target reaches into that slack on the left, so the
// box lines up with the text around it (the card's content edge; 8 px in on the sheet), with the 44 px target kept.
const CHANGES_HARNESS = `
import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { SuggestionChangeList } from './src/components/documents/suggestion-change-list';
const para = (id, text) => ({ type: 'paragraph', attrs: { id }, content: [{ type: 'text', text }] });
const blocks = [
  { block_id: 'b1', before: para('b1', 'Old one.'), after: para('b1', 'New one.'), conflict: false },
  { block_id: 'b2', before: null, after: para('b2', 'A new paragraph.'), conflict: false },
];
function Harness() {
  const [selected, setSelected] = useState(new Set(['b1', 'b2']));
  const toggle = (id) => setSelected((s) => { const n = new Set(s); if (n.has(id)) n.delete(id); else n.add(id); return n; });
  return <div style={{ padding: '16px' }}><div data-list-box="">
    <SuggestionChangeList blocks={blocks} selected={selected} onToggle={toggle} density={window.__density} numbered={window.__density === 'comfortable'} />
  </div></div>;
}
createRoot(document.getElementById('root')).render(<Harness/>);`;

type CheckLook = { listLeft: number; box: { x: number; width: number }; target: { x: number; width: number; height: number } };

test('polish3 P18: on a phone a change list\'s checkbox box lines up with the text, its 44 px target kept; desktop unchanged', async () => {
  const css = await appStyles(['src/components/documents/suggestion-change-list.tsx', 'src/components/controls']);
  const js = await bundleOf(CHANGES_HARNESS);
  const browser = await launch();
  try {
    for (const phone of [true, false]) {
      for (const density of ['comfortable', 'compact'] as const) {
        const context = await browser.newContext({ reducedMotion: 'reduce', ...(phone
          ? { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true }
          : { viewport: { width: 1280, height: 800 } }) });
        const tab = await context.newPage();
        const errors: string[] = [];
        tab.on('pageerror', (e: Error) => errors.push(e.message));
        await tab.setContent(appHtml({ theme: 'dark', css }));
        await tab.evaluate((d: string) => { (window as any).__density = d; }, density);
        await tab.addScriptTag({ content: js });
        const first = tab.locator('label.deft-control').first();
        await first.waitFor();
        const look: CheckLook = await first.evaluate((label: HTMLElement): CheckLook => {
          const list = document.querySelector('[data-list-box]')!.getBoundingClientRect();
          const box = label.querySelector('span[aria-hidden="true"]')!.getBoundingClientRect();
          const target = label.getBoundingClientRect();
          return { listLeft: list.left, box: { x: box.x, width: box.width }, target: { x: target.x, width: target.width, height: target.height } };
        });
        const where = `${phone ? '390' : '1280'} ${density}`;
        const inset = look.box.x - look.listLeft;
        if (phone) {
          assert.ok(look.target.width >= 44 - 0.5 && look.target.height >= 44 - 0.5, `${where}: the target stays 44 px (${JSON.stringify(look)})`);
          assert.ok(look.target.x >= 0, `${where}: the target stays on screen`);
          assert.ok(inset <= (density === 'comfortable' ? 8.5 : 0.5), `${where}: no gutter before the box (${inset} px in; ${JSON.stringify(look)})`);
        } else {
          assert.ok(inset >= (density === 'comfortable' ? 16 : 0) - 0.5, `${where}: the desktop layout is unchanged (${inset} px in)`);
        }
        assert.deepEqual(errors, []);
        await context.close();
      }
    }
  } finally {
    await browser.close();
  }
});
// Polish3 fix round 1 (review I1): a deep or long path at 1280 with the app's navigation reserved (a 1024 px header).
// The title keeps at least 160 px; the shown ancestors (the first and the nearest) keep six characters and "…"; the
// ones between collapse into one "…" menu, which lists them and opens a document from them.
type DeepMeasure = { nav: { client: number; scroll: number }; title: number; crumbs: Array<{ text: string; shown: number; needed: number; six: number }> };
test('polish3 r1 (I1): a deep path at 1280 keeps the title readable and collapses the middle ancestors into one "…" menu', async () => {
  const css = await appStyles(['src/components/documents/document-header.tsx']);
  const js = await bundleOf(CRUMB_HARNESS);
  const browser = await launch();
  try {
    for (const depth of [5, 8]) {
      const crumbs = [
        { type: 'drive', id: 'd1', title: 'Engineering architecture reviews' },
        ...Array.from({ length: depth - 1 }, (_, i) => ({ type: i % 2 ? 'document' : 'folder', id: `a${i}`, title: `Long ancestor number ${i + 1} with a name` })),
        { type: 'document', id: 'doc1', title: 'Checkout redesign retry policy' },
      ];
      const context = await browser.newContext({ reducedMotion: 'reduce', viewport: { width: 1280, height: 800 } });
      const tab = await context.newPage();
      const errors: string[] = [];
      tab.on('pageerror', (e: Error) => errors.push(e.message));
      await tab.setContent(appHtml({ theme: 'dark', css }));
      await tab.evaluate(({ title, list }: { title: string; list: unknown }) => {
        (window as any).__title = title;
        (window as any).__crumbs = list;
        (window as any).__width = '1024px';
      }, { title: 'Checkout redesign retry policy', list: crumbs });
      await tab.addScriptTag({ content: js });
      const nav = tab.getByRole('navigation', { name: 'Breadcrumb' });
      await nav.waitFor();
      const measure: DeepMeasure = await nav.evaluate((el: HTMLElement): DeepMeasure => {
        const context2d = document.createElement('canvas').getContext('2d')!;
        const visible = Array.from(el.querySelectorAll<HTMLElement>('[data-crumb]')).filter((c) => c.getBoundingClientRect().width > 0);
        return {
          nav: { client: el.clientWidth, scroll: el.scrollWidth },
          title: (el.querySelector('[aria-current="page"]') as HTMLElement).clientWidth,
          crumbs: visible.map((c) => {
            const text = (c.querySelector('a span, span') as HTMLElement);
            context2d.font = window.getComputedStyle(text).font;
            const content = text.textContent ?? '';
            return { text: content, shown: text.clientWidth, needed: text.scrollWidth, six: context2d.measureText(`${content.slice(0, 6)}…`).width };
          }),
        };
      });
      const where = `${depth} ancestors`;
      assert.ok(measure.title >= 160, `${where}: the title keeps at least 160 px (${JSON.stringify(measure)})`);
      assert.ok(measure.nav.scroll <= measure.nav.client + 0.5, `${where}: nothing is clipped at the bar's end (${JSON.stringify(measure.nav)})`);
      assert.equal(measure.crumbs.length, 2, `${where}: the first and the nearest ancestors show`);
      for (const crumb of measure.crumbs) assert.ok(crumb.shown + 0.5 >= Math.min(crumb.needed, crumb.six), `${where}: no sliver (${JSON.stringify(crumb)})`);
      // The "…" menu: a button with a name, which lists every hidden ancestor.
      const more = nav.getByRole('button', { name: `Show ${depth - 2} more locations` });
      await more.focus();
      await tab.keyboard.press('Enter');
      const menu = tab.getByRole('menu', { name: 'Path' });
      await menu.waitFor();
      assert.equal(await menu.getByRole('menuitem').count(), depth - 2, `${where}: the menu lists the hidden ancestors`);
      assert.deepEqual(errors, []);
      await context.close();
    }
  } finally {
    await browser.close();
  }
});