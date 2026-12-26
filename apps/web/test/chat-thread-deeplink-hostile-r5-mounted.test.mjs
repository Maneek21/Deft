import assert from 'node:assert/strict';
import test, {after} from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const web = fileURLToPath(new URL('..', import.meta.url));
const require = createRequire(path.join(web, 'package.json'));
const { build } = require('esbuild');
const { chromium } = require('playwright');

// The real chat page with the REAL ThreadPanel. The panel owns the address:
// opening writes `&thread=` (router.replace) and closing removes it. Only the
// channel is a stand-in, with a reply button that opens a thread the way the
// channel does (setThreadMessage, no navigation of its own). Made-up people.
const CHANNEL = `import React from 'react';
  import {useChatContext} from '@/lib/chat-context';
  import {THREAD_ROOT} from './test/mounted/deft-chat-fixtures';
  export const SpaceChat = ({spaceId, highlightMessageId}) => {
    const {setThreadMessage} = useChatContext();
    return <main data-testid="channel" data-space={spaceId} data-highlight={highlightMessageId}>
      channel {spaceId}
      <button onClick={() => setThreadMessage({...THREAD_ROOT, id: 'root-birch', space_id: spaceId, content: 'Fictional note [root-birch]'})}>Reply in thread</button><button onClick={() => setThreadMessage({...THREAD_ROOT, id: 'root-briar', space_id: spaceId, content: 'Fictional note [root-briar]'})}>Reply to Briar</button>
    </main>;
  };`;

async function bundle() {
  const result = await build({
    stdin: { contents: `import React, {Profiler, useCallback, useState} from 'react';
      import {createRoot} from 'react-dom/client';
      import ChatPage from './src/app/(app)/chat/page';
      import {ChatContext} from '@/lib/chat-context';
      import {navigateClient} from './test/mounted/next-navigation';
      import {THREAD_ROOT} from './test/mounted/deft-chat-fixtures';
      const spaces = ['s1', 's2'].map(id => ({id, name:id, type:'channel', description:null, topic:null, is_default:false}));
      window.real = {writes:[], navigate:navigateClient, hold:new Set(), held:[], urls:[], frames:[], commits:[]};
      window.__deftApiOverride = (method, bare) => {
        if (method !== 'GET' || !bare.startsWith('/api/messages/') || !bare.endsWith('/thread')) return undefined;
        const id = bare.split('/')[3];
        const found = {body:{parent:{...THREAD_ROOT, id, space_id:id.startsWith('s2-')?'s2':'s1', content:'Fictional note ['+id+']'}, replies:[]}};
        // A held thread's read waits until the test lets it go.
        if (!window.real.hold.has(id)) return found;
        return new Promise(resolve => window.real.held.push({id, done:false, release(fail=false) { this.done=true; window.real.hold.delete(id); resolve(fail===true?'network-error':typeof fail==='number'?{status:fail,body:{error:'Fictional unavailable'}}:found); }}));
      };
      for (const method of ['pushState','replaceState']) {
        const original=history[method].bind(history);
        history[method]=(...args)=>{original(...args);window.real.urls.push(location.pathname+location.search);};
      }
      addEventListener('popstate',()=>window.real.urls.push(location.pathname+location.search));
      new MutationObserver(()=>{
        const heading=[...document.querySelectorAll('h1,h2,h3')].find(n=>n.textContent==='Thread');
        if(heading) window.real.frames.push({url:location.pathname+location.search,
          space:document.querySelector('[data-testid=channel]')?.getAttribute('data-space'),text:document.body.textContent});
      }).observe(document.getElementById('root'),{subtree:true,childList:true,characterData:true,attributes:true});
      const noop=()=>{};
      function Harness() {
        const [activeSpaceId, setActiveSpaceId] = useState('s1');
        const [threadMessage, setThread] = useState(null);
        const syncActiveSpaceIdFromUrl = useCallback(id => setActiveSpaceId(id), []);
        const setThreadMessage = useCallback(parent => {
          window.real.writes.push({id: parent?.id ?? null, search: location.search});
          setThread(parent);
        }, []);
        return <ChatContext.Provider value={{spaces, orgMembers:[], activeSpaceId, syncActiveSpaceIdFromUrl,
          setActiveSpaceId:noop, refreshSpaces:noop, openDmWith:noop, threadMessage, setThreadMessage}}>
          <Profiler id="chat" onRender={()=>{const h=[...document.querySelectorAll("h1,h2,h3")].find(n=>n.textContent==="Thread");window.real.commits.push({url:location.pathname+location.search,panel:!!h,text:document.body.textContent});}}><ChatPage /></Profiler>
        </ChatContext.Provider>;
      }
      createRoot(document.getElementById('root')).render(<Harness />);`, resolveDir: web, loader: 'tsx' },
    bundle: true, write: false, platform: 'browser', format: 'iife',
    define: { 'process.env.NODE_ENV': '"test"' },
    banner: { js: 'var process = { env: { NODE_ENV: "test" } };' },
    plugins: [{ name: 'channel-stand-in', setup(b) {
      b.onResolve({ filter: /^@\/components\/space-chat$/ }, args => ({ path: args.path, namespace: 'stub' }));
      b.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({ loader: 'tsx', resolveDir: web, contents: CHANNEL }));
    } }],
    alias: {
      'next/navigation': path.join(web, 'test/mounted/next-navigation.tsx'),
      '@/lib/api': path.join(web, 'test/mounted/deft-api.ts'),
      '@/lib/socket': path.join(web, 'test/mounted/deft-socket.ts'),
      '@/lib/auth-context': path.join(web, 'test/mounted/deft-auth.tsx'),
      '@': path.join(web, 'src'),
    },
  });
  return result.outputFiles[0].text;
}

async function flush(page) {
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(resolve, 0)))));
}

async function at(page, url) {
  await page.waitForFunction(url => {
    const expected=new URL(url,location.href);
    if(location.pathname+location.search===url)return true;
    if(expected.searchParams.get('thread') && expected.searchParams.has('message')){
      expected.searchParams.delete('message');return location.pathname+location.search===expected.pathname+expected.search;
    }
    return false;
  }, url);
  await flush(page);
}

async function navigate(page,url,mode='push') {
  await page.evaluate(({url,mode})=>window.real.navigate(url,mode),{url,mode});
  await at(page, url);
}

const panel = page => page.getByRole('heading', { name: 'Thread', exact: true });

async function open(page, id) {
  await panel(page).waitFor();
  await page.waitForFunction(id => document.body.textContent.includes('Fictional note ['+id+']'), id);
}

async function closed(page) {
  await flush(page);
  assert.equal(await panel(page).count(), 0, 'no thread panel');
}

let bundlePromise, browserPromise;
after(async()=>{if(browserPromise) await (await browserPromise).close();});
function mounted(name, run) {
  for (const [width, height] of [[1280, 800], [390, 844]]) {
    test(`${name} (${width}x${height})`, async () => {
      bundlePromise ??= bundle();
      const js = await bundlePromise;
      browserPromise ??= chromium.launch({headless:true,
        ...(process.env.DEFT_TEST_BROWSER_EXECUTABLE ? {executablePath:process.env.DEFT_TEST_BROWSER_EXECUTABLE} : {})});
      let page;
      try {
        const browser = await browserPromise;
        page = await browser.newPage({ viewport: { width, height } });
        page.setDefaultTimeout(5000);
        const errors = [];
        page.on('pageerror', e => errors.push(e.message));
        // React reports render-phase update problems on the console, not as page errors.
        page.on('console', m => { if (m.type() === 'error' && /Cannot update a component|Maximum update depth|while rendering a different component/.test(m.text())) errors.push(m.text()); });
        await page.route('**/*', route => route.fulfill({contentType:'text/html', body:'<!doctype html><div id="root" style="height:100vh"></div>'}));
        await page.goto('http://127.0.0.1/chat?space=s1');
        await page.evaluate(() => localStorage.setItem('deft-access-token', 'mounted-test'));
        await page.addScriptTag({content:js});
        await page.getByTestId('channel').waitFor();
        await run(page);
        assert.deepEqual(errors, [], 'no browser errors');
      } catch(error) {
        if(page) console.log('FAIL TRACE '+JSON.stringify(await page.evaluate(()=>({url:location.pathname+location.search, urls:window.real.urls, writes:window.real.writes, frames:window.real.frames.map(f=>({url:f.url,space:f.space,thread:/Fictional note \[([^\]]+)\]/.exec(f.text)?.[1]}))}))));
        throw error;
      } finally { if(page) await page.context().close(); }
    });
  }
}


const A='root-birch', B='root-briar', C='root-crocus';
const canon=id=>`/chat?space=s1&thread=${id}`;
const alert=id=>`/chat?space=s1&message=reply-${id}&thread=${id}`;
// A thread opened by a reply button is a step of its own: Back returns to the address under it, here `seed`.
const home='/chat?space=s1', seed=home+'&message=seed', origin='http://127.0.0.1';
async function settle(p){await p.waitForTimeout(150);await flush(p);}
async function reply(p,id=A){
 await p.getByRole('button',{name:id===A?'Reply in thread':'Reply to Briar',exact:true}).click();
 await open(p,id);await at(p,canon(id));await settle(p);
}
async function back(p,url){await p.evaluate(()=>history.back());await at(p,url);await settle(p);}
async function forward(p,url){await p.evaluate(()=>history.forward());await at(p,url);await settle(p);}
async function reset(p){await p.evaluate(()=>{window.real.urls=[];window.real.frames=[];window.real.writes=[];window.real.commits=[];});}
async function hold(p,id){await p.evaluate(id=>window.real.hold.add(id),id);}
async function held(p,id){await p.waitForFunction(id=>window.real.held.some(r=>r.id===id&&!r.done),id);}
async function release(p,id,fail=false){
 await p.evaluate(({id,fail})=>{for(const r of window.real.held.filter(r=>r.id===id&&!r.done))r.release(fail);},{id,fail});await settle(p);
}
async function stableClosed(p,url){
 await settle(p);await closed(p);
 const t=await p.evaluate(()=>({url:location.pathname+location.search,urls:window.real.urls,commits:window.real.commits,writes:window.real.writes}));
 assert.equal(t.url,url,'threadless address remains unchanged');
 assert.deepEqual(t.urls.filter(u=>new URL(u,origin).searchParams.get('thread')),[],'no thread URL resurrected');
 assert.deepEqual(t.commits.filter(c=>c.panel),[],'no panel in any committed render after exit');
 assert.deepEqual(t.writes.filter(w=>w.id),[],'no old parent reopened');
}
async function noStaleCommits(p,id){
 const commits=await p.evaluate(()=>window.real.commits);
 assert.deepEqual(commits.filter(c=>c.panel&&new URL(c.url,origin).searchParams.get('thread')!==id&&c.text.includes('['+id+']')),[],'old panel hidden on first render of different address');
}
mounted('r5 reply then Back then Forward',async p=>{
 await navigate(p,seed);await reply(p);await reset(p);
 await back(p,seed);await stableClosed(p,seed);
 await forward(p,canon(A));await open(p,A);await at(p,canon(A));
});
mounted('r5 reply A then reply B then Back twice',async p=>{
 const prior=home+'&message=prior';await navigate(p,prior);await navigate(p,seed);
 await reply(p);await reply(p,B);await reset(p);
 await back(p,seed);await stableClosed(p,seed);await back(p,prior);await stableClosed(p,prior);
});
mounted('r5 reply then link to same thread then Back twice',async p=>{
 await navigate(p,seed);await reply(p);
 await navigate(p,alert(A));await open(p,A);
 await back(p,canon(A));await open(p,A);await reset(p);
 await back(p,seed);await stableClosed(p,seed);
});
mounted('r5 reply then close panel then Back and Forward',async p=>{
 await navigate(p,seed);await reply(p);
 await p.keyboard.press('Escape');await at(p,seed);await reset(p);
 await back(p,home);await stableClosed(p,home);await forward(p,seed);await stableClosed(p,seed);
});
for(const failure of ['success','network',500,404]) mounted(`r5 reply pending link threadless late ${failure}`,async p=>{
 await reply(p);await hold(p,B);await reset(p);
 await navigate(p,alert(B));await held(p,B);await closed(p);await noStaleCommits(p,A);
 const target=home+'&message=note-dahlia';await reset(p);await navigate(p,target);await stableClosed(p,target);
 // Completion happens after the threadless destination has fully settled; excluded same-tick case is never used.
 await release(p,B,failure==='network'?true:failure==='success'?false:failure);await stableClosed(p,target);
});
mounted('r5 reply pending newer link fails while still addressed',async p=>{
 await reply(p);await hold(p,B);await reset(p);
 await navigate(p,alert(B));await held(p,B);await closed(p);
 await release(p,B,true);await closed(p);await noStaleCommits(p,A);
 assert.equal(await p.evaluate(()=>location.pathname+location.search),alert(B));
});
mounted('r5 reply another thread loads then Back',async p=>{
 await navigate(p,seed);await reply(p);
 await navigate(p,alert(B));await open(p,B);await at(p,canon(B));
 await back(p,canon(A));await open(p,A);await reset(p);
 await back(p,seed);await stableClosed(p,seed);
});
mounted('r5 reply pending link Back twice late failure',async p=>{
 await navigate(p,seed);await reply(p);await hold(p,B);
 await navigate(p,alert(B));await held(p,B);await closed(p);
 await back(p,canon(A));await open(p,A);await reset(p);
 await back(p,seed);await stableClosed(p,seed);await release(p,B,true);await stableClosed(p,seed);
});
mounted('r5 repeated quick pending navigation out of order completions',async p=>{
 await reply(p);await hold(p,B);await hold(p,C);await reset(p);
 await navigate(p,alert(B));await held(p,B);await closed(p);
 await navigate(p,alert(C));await held(p,C);await closed(p);await noStaleCommits(p,A);
 const target=home+'&message=note-fern';await reset(p);await navigate(p,target);await stableClosed(p,target);
 await release(p,C);await stableClosed(p,target);await release(p,B,true);await stableClosed(p,target);
});
mounted('r5 repeated Back Forward cycles',async p=>{
 await navigate(p,seed);await reply(p);
 for(let i=0;i<4;i++){await reset(p);await back(p,seed);await stableClosed(p,seed);await forward(p,canon(A));await open(p,A);}
 await reset(p);await back(p,seed);await stableClosed(p,seed);
});
mounted('r5 queued rapid links cannot resurrect reply thread',async p=>{
 await reply(p);await hold(p,B);await hold(p,C);
 await navigate(p,alert(B));await held(p,B);
 await navigate(p,alert(C));await held(p,C);await reset(p);
 const target=home+'&message=note-gorse';
 await p.evaluate(({b,c,home,target})=>{
   for(const url of [home+'&message=note-iris',b,home,c,target]) window.real.navigate(url,'push');
 },{b:alert(B),c:alert(C),home,target});
 await at(p,target);await settle(p);await closed(p);await noStaleCommits(p,A);
 await reset(p);await release(p,C);await release(p,B);await stableClosed(p,target);
});
mounted('r5 own reply read completes after Back and stays closed',async p=>{
 await navigate(p,seed);await hold(p,A);await p.getByRole('button',{name:'Reply in thread',exact:true}).click();await panel(p).waitFor();await at(p,canon(A));await held(p,A);await reset(p);
 await back(p,seed);await stableClosed(p,seed);await release(p,A);await stableClosed(p,seed);
});

