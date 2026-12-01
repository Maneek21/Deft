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
  <div style={{ width: '100%' }}>
    <DocumentHeader title={window.__title} breadcrumb={window.__crumbs} role="edit" presence={[]} status={null} isTemplate={false}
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
          const context = await browser.newContext(phone
            ? { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true }
            : { viewport: { width: 1280, height: 800 } });
          const tab = await context.newPage();
          const errors: string[] = [];
          tab.on('pageerror', (e: Error) => errors.push(e.message));
          await tab.setContent(appHtml({ theme, css }));
          await tab.evaluate(({ title, crumbs }: { title: string; crumbs: unknown }) => {
            (window as any).__title = title;
            (window as any).__crumbs = crumbs;
          }, { title: LONG_TITLE, crumbs: [{ type: 'drive', id: 'd1', title: parent }, { type: 'document', id: 'doc1', title: LONG_TITLE }] });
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
          const current = await nav.locator('[aria-current="page"]').evaluate((el: HTMLElement) => ({ shown: el.clientWidth, needed: el.scrollWidth }));
          assert.ok(current.shown >= 40, `${where}: the title keeps room (${JSON.stringify(current)})`);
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
