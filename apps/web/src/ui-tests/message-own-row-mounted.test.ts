/**
 * CI only (a browser). A message is drawn in its own row, whatever size its text has, and an ordinary message looks as it
 * did: its lists, table, code, chips, edited mark and focus ring. The real chat page, as in message-text-mounted.
 */
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import test, { after, before } from 'node:test';
import { fileURLToPath } from 'node:url';
import { appHtml, appStyles } from '../../test/mounted/app-styles';

const web = fileURLToPath(new URL('../..', import.meta.url));
const require = createRequire(path.join(web, 'package.json'));
const { chromium } = require('playwright');
const { build } = require('esbuild');

const cells = Array.from({ length: 24 }, (_, index) => `Column ${index}`);
const TALL = {
  above: '<p>The row above</p>',
  tall: '<p><a href="https://example.com/" style="font-size:96px;line-height:0;padding:8em;background:white">Plan</a></p>',
  below: '<p>The row below</p>',
};
const ORDINARY = {
  link: '<p><a href="https://example.com/first">At the edge</a> and <strong>more</strong> of it, <mark>marked</mark></p>',
  numbers: 'Dates:\n\n2026. The year\n2027. The next one',
  list: '<ul><li><p>The crates</p></li><li><p>The van</p><ul><li><p>Blue</p></li></ul></li></ul>',
  chips: '<p>&lt;@u-link|Asha&gt; and <span class="px-1 py-0.5 rounded text-[13px] font-medium" style="background:var(--accent-subtle)">@Noah</span></p>',
  table: `| ${cells.join(' | ')} |\n|${cells.map(() => ' --- |').join('')}\n| ${cells.join(' | ')} |`,
  code: `\`\`\`\n${'const words = 1; '.repeat(30)}\n\`\`\``,
  quote: '<blockquote>What was said</blockquote><p>The answer</p>',
  picture: '<p><img alt="A small square" style="width:40px" src="data:image/gif;base64,R0lGODlhAQABAIAAAP8AAP///ywAAAAAAQABAAACAkQBADs="></p>',
  scripts: '<p>हिन्दी में कीर्ति, ภาษาไทยที่นี่, اردو میں, Ấy ǻ</p>',
  plain: 'One line\n\nand another',
};

let browser: any;
let js = '';
let css = '';
before(async () => {
  const result = await build({
    stdin: { contents: "import './test/mounted/defty-chat-harness';", resolveDir: web, loader: 'tsx' }, bundle: true, write: false, platform: 'browser',
    format: 'iife', jsx: 'automatic', logLevel: 'silent', loader: { '.css': 'empty' }, define: { 'process.env.NODE_ENV': '"test"' },
    banner: { js: 'var process = { env: { NODE_ENV: "test" } };' },
    alias: {
      'next/navigation': path.join(web, 'test/mounted/next-navigation.tsx'),
      '@/lib/api': path.join(web, 'test/mounted/deft-api.ts'),
      '@/lib/socket': path.join(web, 'test/mounted/deft-socket.ts'),
      '@/lib/auth-context': path.join(web, 'test/mounted/deft-auth.tsx'),
      '@': path.join(web, 'src'),
    },
  });
  js = result.outputFiles[0].text;
  css = `${await appStyles(['src/components', 'src/app/(app)/chat'])}\n#root{height:100dvh}`;
  browser = await chromium.launch({ headless: true, ...(process.env.DEFT_TEST_BROWSER_EXECUTABLE ? { executablePath: process.env.DEFT_TEST_BROWSER_EXECUTABLE } : {}) });
});
after(() => browser?.close());

/** The chat with these messages, in the channel or as replies in a thread. */
async function open(place: string, texts: Record<string, string>, size: { width: number; height: number }) {
  const page = await browser.newPage({ viewport: size, reducedMotion: 'reduce' });
  page.setDefaultTimeout(10_000);
  const thread = place === 'a thread';
  await page.route('**/*', (route: any) => route.fulfill({ contentType: 'text/html', body: appHtml({ theme: 'light', css }) }));
  await page.goto(`http://127.0.0.1/chat?space=s1${thread ? '&thread=root' : ''}`);
  await page.evaluate(([all, inThread]: [Record<string, string>, boolean]) => {
    const base = { space_id: 's1', user_avatar: null, is_deleted: false, edited_at: null, reactions: [], reply_count: 0, latest_reply_at: null, file_ids: [] };
    const rows = Object.entries(all).map(([id, content], index) => ({
      ...base, id, content, user_id: `u-${id}`, user_name: `Sender ${index}`, user_kind: 'human',
      created_at: new Date(Date.UTC(2026, 9, 22, 10, index)).toISOString(), edited_at: ['link', 'plain'].includes(id) ? new Date(Date.UTC(2026, 9, 22, 11)).toISOString() : null,
    }));
    const root = { ...base, id: 'root', content: 'The start', user_id: 'u-rahul', user_name: 'Rahul Mehta', user_kind: 'human', created_at: new Date(Date.UTC(2026, 9, 22, 9)).toISOString() };
    (window as any).__deftApiOverride = (method: string, url: string) => {
      if (method === 'GET' && url === '/api/messages/s1') return { body: { messages: inThread ? [root] : [root, ...rows] } };
      if (method === 'GET' && url === '/api/messages/root/thread') return { body: { parent: root, replies: rows } };
      return undefined;
    };
  }, [texts, thread]);
  await page.addScriptTag({ content: js });
  await page.waitForFunction((count: number) => document.querySelectorAll('.message-content').length >= count, Object.keys(texts).length + 1);
  return page;
}

for (const place of ['a channel', 'a thread'] as const) {
  for (const size of [{ width: 1280, height: 800 }, { width: 390, height: 844 }]) {
    test(`${place}, ${size.width} wide: the rows above and below a tall message are free of it`, async () => {
      const page = await open(place, TALL, size);
      try {
        const look = () => page.evaluate(() => {
          const texts = [...document.querySelectorAll('.message-content')];
          const tall = texts.find((text) => text.textContent === 'Plan')!;
          let points = 0;
          let covered = 0;
          for (const words of ['The row above', 'The row below']) {
            const other = texts.find((text) => text.textContent === words)!;
            other.scrollIntoView({ block: 'center' });
            const box = other.getBoundingClientRect();
            for (let x = box.left + 2; x < box.right; x += 8) for (let y = box.top + 2; y < box.bottom; y += 4) {
              points += 1;
              if (tall.contains(document.elementFromPoint(x, y))) covered += 1;
            }
          }
          return { points, covered, link: tall.querySelector('a')!.href };
        });
        const seen = await look();
        assert.ok(seen.points > 100, JSON.stringify(seen));
        assert.equal(seen.covered, 0, JSON.stringify(seen));
        assert.equal(seen.link, 'https://example.com/');
        // The edge holds for any text: with a size that no message keeps, too, and without the edge that one lies over them.
        await page.addStyleTag({ content: '.message-content a{line-height:0!important;padding:8em!important}' });
        assert.equal((await look()).covered, 0, 'free of a taller one');
        await page.addStyleTag({ content: '.message-content{clip-path:none!important}' });
        assert.ok((await look()).covered > 0, 'covered without the edge');
      } finally { await page.close(); }
    });

    test(`${place}, ${size.width} wide: the list ends with its last message, whatever size its text has`, async () => {
      const full = Object.fromEntries(Array.from({ length: 30 }, (_, index) => [`m${index}`, `<p>Message ${index}</p>`]));
      for (const tall of [TALL.tall, '<ul><li><p style="font-size:96px;padding:8em;background:white">Plan</p></li></ul>']) {
        const page = await open(place, { ...full, tall }, size);
        try {
          const left = await page.evaluate(() => {
            const texts = [...document.querySelectorAll('.message-content')];
            let list = texts.find((text) => text.textContent === 'Plan')!.parentElement!;
            while (!/auto|scroll/.test(getComputedStyle(list).overflowY)) list = list.parentElement!;
            const lowest = Math.max(...texts.filter((text) => list.contains(text)).map((text) => text.getBoundingClientRect().bottom));
            return Math.round(list.scrollHeight - (lowest - list.getBoundingClientRect().top + list.scrollTop));
          });
          assert.ok(left < 60, `${left}px under the last message: ${tall}`);
        } finally { await page.close(); }
      }
    });

    test(`${place}, ${size.width} wide: an ordinary message looks the same as without an edge`, async () => {
      const page = await open(place, ORDINARY, { ...size, height: 1800 });
      try {
        await page.locator('.message-content a').first().focus();
        assert.equal(await page.evaluate(() => getComputedStyle(document.activeElement!).outlineStyle), 'solid', 'the link shows its focus ring');
        await page.mouse.move(0, 0);
        const own = await page.screenshot({ animations: 'disabled' });
        await page.addStyleTag({ content: '.message-content{clip-path:none!important;overflow:visible!important}span.message-content{display:inline!important}' });
        const free = await page.screenshot({ animations: 'disabled' });
        if (process.env.DEFT_TEST_SHOTS) {
          const { writeFile } = await import('node:fs/promises');
          const name = `${process.env.DEFT_TEST_SHOTS}/${place.replace(' ', '-')}-${size.width}`;
          await Promise.all([writeFile(`${name}-own.png`, own), writeFile(`${name}-free.png`, free)]);
        }
        // The browser smooths the letters of a scrolling code block a little differently; a part cut off differs far more.
        const cut = await page.evaluate(async ([one, two]: string[]) => {
          const pixels = await Promise.all([one, two].map(async (data) => {
            const image = await createImageBitmap(await (await fetch(`data:image/png;base64,${data}`)).blob());
            const canvas = new OffscreenCanvas(image.width, image.height).getContext('2d')!;
            canvas.drawImage(image, 0, 0);
            return canvas.getImageData(0, 0, image.width, image.height).data;
          }));
          let count = pixels[0].length === pixels[1].length ? 0 : -1;
          for (let index = 0; index < pixels[0].length; index += 1) if (Math.abs(pixels[0][index]! - pixels[1][index]!) > 110) count += 1;
          return count;
        }, [own.toString('base64'), free.toString('base64')]);
        assert.equal(cut, 0, `${cut} parts of points differ`);
      } finally { await page.close(); }
    });
  }
}
