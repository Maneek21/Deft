import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

// When the server refuses a message for being too long, the real channel and
// thread composers show the server's words and keep the draft, and an edit
// refused for length stays open with its text and shows why. The network,
// socket and auth boundaries are replaced (see test/mounted). Made-up people.
const web = fileURLToPath(new URL('..', import.meta.url));
const require = createRequire(path.join(web, 'package.json'));
const { chromium } = require('playwright');
const { build } = require('esbuild');

const TOO_LONG = 'This message is too long. Messages can be up to 10,000 characters, including formatting. Shorten it or split it into parts.';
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

/** Opens the real chat page; every message post and edit is refused the way the server refuses a long message. */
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
    window.__deftEdits = 0;
    window.__deftApiOverride = (method, bare) => {
      if (method === 'POST' && bare === '/api/messages/s1') window.__deftPosts += 1;
      else if (method === 'PATCH' && bare === '/api/messages/m2') window.__deftEdits += 1;
      else return undefined;
      return { status: 400, body: { error, code: 'MESSAGE_TOO_LONG' } };
    };
  }, TOO_LONG);
  await page.addScriptTag({ content: await bundle() });
  return { page, errors };
}

async function sendAndExpectRefusal(page, editor, draft) {
  await editor.click();
  await page.keyboard.type(draft);
  await page.keyboard.press('Enter');
  const alert = page.getByRole('alert').filter({ hasText: TOO_LONG });
  await alert.waitFor();
  assert.equal((await alert.innerText()).trim(), `${TOO_LONG} Your draft and attachments are still here.`);
  assert.equal(await page.evaluate(() => window.__deftPosts), 1, 'one post was attempted');
  assert.match(await editor.innerText(), new RegExp(draft), 'the draft is still in the composer');
}


async function beginEdit(page) {
  const composer = page.locator('.deft-editor').first();
  await composer.waitFor(); await composer.click(); await page.keyboard.press('ArrowUp');
  const box = page.locator('[aria-label="Edit message"]'); await box.waitFor(); return box;
}
async function replaceEdit(page, box, text) {
  await box.click(); await page.keyboard.press('ControlOrMeta+A'); await page.keyboard.insertText(text);
}
async function outcome(page, status, error = TOO_LONG) {
  await page.evaluate(({status,error}) => {
    window.__deftApiOverride = (method, bare) => method === 'PATCH' && bare.startsWith('/api/messages/')
      ? { status, body: status < 300 ? {id:'m2'} : {error, code:'TEST_ERROR'} } : undefined;
  }, { status,error });
}
for (const width of [1280,390]) {
  test(`r2 corrected edit saves exact HTML then clears error (${width})`, async () => {
    const {page,errors} = await open('/chat?space=s1',width);
    try {
      const box = await beginEdit(page);
      const long = 'x'.repeat(9994);
      await replaceEdit(page,box,long);
      await page.getByRole('button',{name:'Save message',exact:true}).click();
      const alert = page.getByRole('alert').filter({hasText:TOO_LONG}); await alert.waitFor();
      assert.equal(await box.textContent(),long);
      assert.equal(await page.evaluate(() => window.__r2Bodies.at(-1).body.content.length),10001);
      await replaceEdit(page,box,'??'.repeat(4996)+'x');
      await outcome(page,200);
      await page.getByRole('button',{name:'Save message',exact:true}).click();
      await box.waitFor({state:'detached'}); assert.equal(await alert.count(),0);
      assert.equal(await page.evaluate(() => window.__r2Bodies.at(-1).body.content),'<p>'+'??'.repeat(4996)+'x</p>');
      await beginEdit(page); assert.equal(await page.getByRole('alert').count(),0);
      await page.getByRole('button',{name:'Cancel editing',exact:true}).click();
      assert.deepEqual(errors,[]);
    } finally {await page.close();}
  });
  for (const status of [400,403,500]) test(`r2 ${status} refused edit cancelled and reopened clears error (${width})`, async () => {
    const {page,errors} = await open('/chat?space=s1',width);
    try {
      const error = status === 400 ? TOO_LONG : 'The Cedar service refused this edit.';
      await outcome(page,status,error); let box = await beginEdit(page);
      await replaceEdit(page,box,'Cedar revised text'); await page.keyboard.press('Enter');
      const alert = page.getByRole('alert').filter({hasText:error}); await alert.waitFor();
      assert.equal(await box.textContent(),'Cedar revised text'); assert.equal((await alert.innerText()).trim(),error);
      const bounds = await alert.boundingBox(); assert.ok(bounds && bounds.x >= 0 && bounds.x < width);
      await page.getByRole('button',{name:'Cancel editing',exact:true}).click(); await box.waitFor({state:'detached'});
      assert.equal(await alert.count(),0); box = await beginEdit(page);
      assert.equal(await box.textContent(),'Destination message from Priya'); assert.equal(await page.getByRole('alert').count(),0);
      await page.keyboard.press('Escape'); assert.deepEqual(errors,[]);
    } finally {await page.close();}
  });
  test(`r2 unchanged edit can save and close (${width})`, async () => {
    const {page,errors} = await open('/chat?space=s1',width);
    try {
      await outcome(page,200); const box = await beginEdit(page);
      await page.getByRole('button',{name:'Save message',exact:true}).click(); await box.waitFor({state:'detached'});
      assert.equal(await page.getByRole('alert').count(),0); assert.deepEqual(errors,[]);
    } finally {await page.close();}
  });
  test(`r2 two quick saves: stale refusal cannot poison next edit (${width})`, async () => {
    const {page} = await open('/chat?space=s1',width);
    try {
      let box = await beginEdit(page); await replaceEdit(page,box,'x'.repeat(9994));
      await page.evaluate(() => {
        window.__r2Pending = [];
        window.__deftApiOverride = (method,bare) => method === 'PATCH' && bare === '/api/messages/m2'
          ? new Promise(resolve => window.__r2Pending.push(resolve)) : undefined;
      });
      await page.getByRole('button',{name:'Save message',exact:true}).click(); await replaceEdit(page,box,'Cedar corrected revision'); await page.getByRole('button',{name:'Save message',exact:true}).click();
      await page.waitForFunction(() => window.__r2Pending.length > 0);
      const count = await page.evaluate(() => window.__r2Pending.length);
      await page.evaluate(() => window.__r2Pending.at(-1)({status:200,body:{id:'m2'}}));
      await box.waitFor({state:'detached'}); box = await beginEdit(page);
      if (count > 1) await page.evaluate(error => window.__r2Pending[0]({status:400,body:{error,code:'MESSAGE_TOO_LONG'}}), TOO_LONG);
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      assert.equal(await page.getByRole('alert').count(),0,'a response for a closed edit must not appear in a newly opened edit');
    } finally {await page.close();}
  });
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
  test(`r2 refusal cancelled then editing another message has no old error (${width})`,async () => {
    const {page} = await open('/chat?space=s1',width);
    try {
      let box = await beginEdit(page); await replaceEdit(page,box,'Cedar rejected appendix');
      await page.getByRole('button',{name:'Save message',exact:true}).click();
      await page.getByRole('alert').filter({hasText:TOO_LONG}).waitFor();
      await page.getByRole('button',{name:'Cancel editing',exact:true}).click(); await box.waitFor({state:'detached'});
      const other = page.locator('[data-message-id="t1"]'); await other.hover();
      await other.getByRole('button',{name:'Open message actions',exact:true}).click();
      await page.getByRole('button',{name:'Edit',exact:true}).click();
      box = page.locator('[aria-label="Edit message"]'); await box.waitFor();
      assert.match(await box.textContent(),/Launch is Friday/); assert.equal(await page.getByRole('alert').count(),0);
    } finally {await page.close();}
  });
  test(`r2 response after cancel must not close newly opened edit (${width})`,async () => {
    const {page} = await open('/chat?space=s1',width);
    try {
      let box = await beginEdit(page); await replaceEdit(page,box,'Cedar pending first edit');
      await page.evaluate(() => {
        window.__deftApiOverride = (method,bare) => method === 'PATCH' && bare === '/api/messages/m2'
          ? new Promise(resolve => {window.__r2Resolve = resolve;}) : undefined;
      });
      await page.getByRole('button',{name:'Save message',exact:true}).click(); await page.waitForFunction(() => !!window.__r2Resolve);
      await page.getByRole('button',{name:'Cancel editing',exact:true}).click(); await box.waitFor({state:'detached'});
      box = await beginEdit(page); await replaceEdit(page,box,'Cedar unsaved second draft');
      await page.evaluate(() => window.__r2Resolve({status:200,body:{id:'m2'}}));
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      assert.equal(await box.count(),1,'success for a cancelled edit must not close a new edit');
      assert.equal(await box.textContent(),'Cedar unsaved second draft');
    } finally {await page.close();}
  });
}


