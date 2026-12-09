import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

// Round 3: control response ordering against the real channel edit surface.
// Network, socket and auth boundaries use existing mounted fixtures. Made-up people.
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

const FALLBACK = 'Your edit was not saved. Try again.';
const boxFor = page => page.locator('[aria-label="Edit message"]');
const save = page => page.getByRole('button', {name: 'Save message', exact: true}).click();
const cancel = page => page.getByRole('button', {name: 'Cancel editing', exact: true}).click();

// Promise resolvers are indexed by request, never by response order.
// The existing boundary records exact PATCH bodies as __r2Bodies.
async function open(width) {
  const page = await browser.newPage({viewport: {width, height: 844}});
  page.setDefaultTimeout(8000);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.route('**/*', route => route.request().url().startsWith('http://127.0.0.1/')
    ? route.fulfill({contentType:'text/html', body:PAGE_HTML}) : route.abort());
  await page.goto('http://127.0.0.1/chat?space=s1');
  await page.evaluate(() => {
    window.__r3Pending = [];
    window.__deftApiOverride = (method, bare) =>
      method === 'PATCH' && bare.startsWith('/api/messages/')
        ? new Promise(resolve => window.__r3Pending.push({path:bare, resolve}))
        : undefined;
  });
  await page.addScriptTag({content: await bundle()});
  await page.locator('.deft-editor').first().waitFor();
  return {page, errors};
}
async function begin(page, id = 'm2') {
  if (id === 'm2') {
    await page.locator('.deft-editor').last().click();
    await page.keyboard.press('ArrowUp');
  } else {
    const row = page.locator('[data-message-id="t1"]');
    await row.hover();
    await row.getByRole('button', {name:'Open message actions', exact:true}).click();
    await page.getByRole('button', {name:'Edit', exact:true}).click();
  }
  await boxFor(page).waitFor();
}
async function replace(page, text) {
  await boxFor(page).click();
  await page.keyboard.press('ControlOrMeta+A');
  await page.keyboard.insertText(text);
}
async function waitRequests(page, n) {
  await page.waitForFunction(n => window.__r3Pending.length === n, n);
}
async function settle(page) {
  await page.evaluate(() => new Promise(resolve =>
    requestAnimationFrame(() => requestAnimationFrame(resolve))));
}
async function answer(page, index, status, body) {
  await page.evaluate(({index,status,body}) =>
    window.__r3Pending[index].resolve({status,body}), {index,status,body});
  await settle(page);
}
async function expectOpen(page, text, error = null, id = 'm2') {
  assert.equal(await boxFor(page).count(), 1, 'the newer edit must stay open');
  assert.equal(await boxFor(page).textContent(), text, 'the newer draft must be intact');
  assert.equal(await page.locator('[data-message-id="'+id+'"] [aria-label="Edit message"]').count(), 1);
  const alerts = page.getByRole('alert');
  assert.equal(await alerts.count(), error === null ? 0 : 1);
  if (error !== null) assert.equal((await alerts.innerText()).trim(), error);
}
const payload = (status, text) => status === 200
  ? {id:'m2'} : {error:text,code:'MESSAGE_TOO_LONG'};

for (const width of [1280,390]) {
  for (const order of [[0,1],[1,0]]) {
    for (const first of [200,400]) for (const second of [200,403]) {
      test('r3 two saves '+first+'/'+second+' response order '+order.join(',')+' ('+width+')', async () => {
        const {page,errors} = await open(width);
        try {
          await begin(page);
          await replace(page,'Cedar first submitted version');
          await save(page); await waitRequests(page,1);
          await replace(page,'Cedar corrected second version');
          await save(page); await waitRequests(page,2);
          assert.deepEqual(await page.evaluate(() => window.__r2Bodies
            .filter(c => c.method === 'PATCH').map(c => c.body.content)),
            ['<p>Cedar first submitted version</p>','<p>Cedar corrected second version</p>']);
          for (const index of order) {
            const status = index === 0 ? first : second;
            await answer(page,index,status,payload(status,index === 0 ? TOO_LONG : 'Cedar edit permission denied.'));
            // T1 is stale immediately when T2 is sent, even if T1 answers first.
            if (index === 0 && order[0] === 0) {
              await expectOpen(page,'Cedar corrected second version');
            } else if (index === 0 && second === 200) {
              await expectOpen(page,'Cedar third unsaved draft');
            } else if (second === 200) {
              await boxFor(page).waitFor({state:'detached'});
              assert.equal(await page.getByRole('alert').count(),0);
              // A subsequent open edit must survive the remaining late T1 answer.
              if (order[0] === 1) {
                await begin(page);
                await replace(page,'Cedar third unsaved draft');
              }
            } else {
              await expectOpen(page,'Cedar corrected second version','Cedar edit permission denied.');
            }
          }
          assert.deepEqual(errors,[]);
        } finally {await page.close();}
      });
    }
  }

  for (const target of ['closed','m2','t1']) for (const status of [200,400,500]) {
    test('r3 late '+status+' after cancellation, target '+target+' ('+width+')', async () => {
      const {page,errors} = await open(width);
      try {
        await begin(page); await replace(page,'Cedar abandoned request');
        await save(page); await waitRequests(page,1);
        await cancel(page); await boxFor(page).waitFor({state:'detached'});
        if (target !== 'closed') {
          await begin(page,target); await replace(page,'Cedar private replacement draft');
        }
        await answer(page,0,status,payload(status,TOO_LONG));
        if (target === 'closed') {
          assert.equal(await boxFor(page).count(),0);
          assert.equal(await page.getByRole('alert').count(),0);
        } else {
          await expectOpen(page,'Cedar private replacement draft',null,target);
        }
        assert.deepEqual(errors,[]);
      } finally {await page.close();}
    });
  }

  for (const [label,status,body,expected] of [
    ['length text',400,{error:TOO_LONG,code:'MESSAGE_TOO_LONG'},TOO_LONG],
    ['forbidden text',403,{error:'Cedar denies this edit.'},'Cedar denies this edit.'],
    ['server text',500,{error:'Cedar could not store this edit.'},'Cedar could not store this edit.'],
    ['missing error',500,{},FALLBACK],
    ['message without error',500,{message:'Cedar internal transport detail.'},FALLBACK],
    ['null body',503,null,FALLBACK],
    ['empty error',400,{error:''},FALLBACK],
  ]) test('r3 refused edit '+label+' keeps draft and original, corrected save clears error ('+width+')', async () => {
    const {page,errors} = await open(width);
    try {
      await begin(page); await replace(page,'Cedar refused draft');
      await save(page); await waitRequests(page,1); await answer(page,0,status,body);
      await expectOpen(page,'Cedar refused draft',expected);
      await cancel(page); await boxFor(page).waitFor({state:'detached'});
      assert.equal(await page.getByRole('alert').count(),0);
      assert.match(await page.locator('[data-message-id="m2"]').innerText(),/Destination message from Priya/);
      await begin(page);
      await expectOpen(page,'Destination message from Priya');
      await replace(page,'Cedar corrected draft');
      await save(page); await waitRequests(page,2);
      await answer(page,1,200,{id:'m2'});
      await boxFor(page).waitFor({state:'detached'});
      assert.equal(await page.getByRole('alert').count(),0);
      assert.deepEqual(errors,[]);
    } finally {await page.close();}
  });

  test('r3 changing to another message clears an existing refusal ('+width+')', async () => {
    const {page,errors} = await open(width);
    try {
      await begin(page); await replace(page,'Cedar refused first message');
      await save(page); await waitRequests(page,1);
      await answer(page,0,400,payload(400,TOO_LONG));
      await expectOpen(page,'Cedar refused first message',TOO_LONG);
      // Switch directly, without cancelling the old edit first.
      await begin(page,'t1');
      assert.match(await boxFor(page).textContent(),/Launch is Friday/);
      assert.equal(await page.getByRole('alert').count(),0);
      assert.deepEqual(errors,[]);
    } finally {await page.close();}
  });
}


