import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

// When the server refuses a message for being too long, the real channel and
// thread composers show the server's words and keep the draft and its
// attachment. The network, socket and auth boundaries are replaced (see
// test/mounted). Made-up people.
const web = fileURLToPath(new URL('..', import.meta.url));
const require = createRequire(path.join(web, 'package.json'));
const { chromium } = require('playwright');
const { build } = require('esbuild');

const TOO_LONG = 'Message is too long (10,000 characters max).';
const LAYOUT_CSS = `
html, body, #root { height: 100%; margin: 0; }
.fixed { position: fixed; } .inset-0 { top: 0; right: 0; bottom: 0; left: 0; } .z-50 { z-index: 50; }
.flex { display: flex; } .flex-col { flex-direction: column; } .flex-1 { flex: 1 1 0%; }
.flex-shrink-0 { flex-shrink: 0; } .h-full { height: 100%; } .min-w-0 { min-width: 0; }
.overflow-y-auto { overflow-y: auto; } .hidden { display: none; } .relative { position: relative; }
.w-\\[400px\\] { width: 400px; }
`;
const PAGE_HTML = `<!doctype html><html><head><meta charset="utf-8"><style>${LAYOUT_CSS}</style></head><body><div id="root"></div></body></html>`;

let bundled;
function bundle() {
  bundled ??= build({
    stdin: { contents: `import ${JSON.stringify(path.join(web, 'test/mounted/defty-chat-harness.tsx'))};`, resolveDir: web, loader: 'ts' },
    bundle: true, write: false, platform: 'browser', format: 'iife', logLevel: 'silent',
    define: { 'process.env.NODE_ENV': '"test"' },
    banner: { js: 'var process = { env: { NODE_ENV: "test" } };' },
    alias: {
      'next/navigation': path.join(web, 'test/mounted/next-navigation.tsx'),
      '@/lib/api': path.join(web, 'test/mounted/deft-api-hostile-r2.ts'),
      '@/lib/socket': path.join(web, 'test/mounted/deft-socket.ts'),
      '@/lib/auth-context': path.join(web, 'test/mounted/deft-auth.tsx'),
      '@': path.join(web, 'src'),
    },
  }).then(result => result.outputFiles.find(file => file.path.endsWith('.js'))?.text ?? result.outputFiles[0].text);
  return bundled;
}

let browser;
test.before(async () => {
  browser = await chromium.launch({
    headless: true,
    ...(process.env.DEFT_TEST_BROWSER_EXECUTABLE ? { executablePath: process.env.DEFT_TEST_BROWSER_EXECUTABLE } : {}),
  });
});
test.after(async () => { await browser?.close(); });

/** Opens the real chat page; every message post is refused the way the server refuses a long message. */
async function open(url, width) {
  const page = await browser.newPage({ viewport: { width, height: 844 } });
  page.setDefaultTimeout(8000);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.route('**/*', route => route.request().url().startsWith('http://127.0.0.1/')
    ? route.fulfill({ contentType: 'text/html', body: PAGE_HTML })
    : route.abort());
  await page.goto(`http://127.0.0.1${url}`);
  await page.evaluate((error) => {
    window.__deftPosts = 0;
    window.__deftApiOverride = (method, bare) => {
      if (method === 'POST' && bare === '/api/messages/s1') window.__deftPosts += 1;
      else return undefined;
      return { status: 400, body: { error, code: 'MESSAGE_TOO_LONG' } };
    };
  }, TOO_LONG);
  await page.addScriptTag({ content: await bundle() });
  return { page, errors };
}

for (const width of [1280,390]) {
  for (const thread of [false,true]) test(`r2 ${thread?'thread':'channel'} refusal preserves long draft and attachment (${width})`,async () => {
    const {page,errors} = await open(`/chat?space=s1${thread?'&thread=t1':''}`,width);
    try {
      await page.evaluate(error => {
        window.__deftApiOverride = (method,bare) => {
          if(method === 'POST' && bare === '/api/upload') return {body:{id:'r2-file',name:'cedar-r2.txt',url:'/uploads/cedar-r2.txt',type:'text/plain',size:4}};
          if(method === 'POST' && bare === '/api/messages/s1') return {status:400,body:{error,code:'MESSAGE_TOO_LONG'}};
        };
      },TOO_LONG);
      if(thread) await page.getByRole('heading',{name:'Thread'}).waitFor();
      const box = thread ? page.locator('.deft-editor').last() : page.locator('.deft-editor').first();
      await box.waitFor(); await box.click(); const draft = 'x'+'??'.repeat(5000); await page.keyboard.insertText(draft);
      const input = thread ? page.locator('input[type=file]').last() : page.locator('input[type=file]').first();
      await input.setInputFiles({name:'cedar-r2.txt',mimeType:'text/plain',buffer:Buffer.from('note')});
      const attachment = page.getByRole('button',{name:'Remove cedar-r2.txt',exact:true}); await attachment.waitFor();
      await box.click(); await page.keyboard.press('Enter');
      const alert = page.getByRole('alert').filter({hasText:TOO_LONG}); await alert.waitFor();
      assert.equal((await alert.innerText()).trim(),TOO_LONG+' Your draft and attachments are still here.');
      assert.equal(await box.textContent(),draft); assert.equal(await attachment.isVisible(),true);
      const sent = await page.evaluate(() => window.__r2Bodies.filter(c => c.method === 'POST' && c.path === '/api/messages/s1').at(-1));
      assert.equal(sent.body.content,'<p>'+draft+'</p>'); assert.deepEqual(errors,[]);
    } finally {await page.close();}
  });
}
