import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const web = fileURLToPath(new URL('..', import.meta.url));
const require = createRequire(path.join(web, 'package.json'));
const { build } = require('esbuild');
const { chromium } = require('playwright');
const postcss = require('postcss');
const tailwind = require('@tailwindcss/postcss');

// Compile-only callers can take the source above the TESTS marker and call this
// function. Neither building assets nor importing dependencies starts a browser.
export async function buildR2Assets(kind) {
  const contents = kind === 'sidebar' ? `
    import React, {useState} from 'react';
    import {createRoot} from 'react-dom/client';
    import {R2ChatSidebarContent} from './src/components/sidebar';
    import {api} from '@/lib/api';
    const originalGet = api.get;
    api.get = async url => url.startsWith('/api/agent-employees')
      ? new Response('[]', {headers: {'content-type':'application/json'}}) : originalGet(url);
    const spaces = [
      {id:'vault', name:'Hidden Fern', type:'private', is_muted:true},
      {id:'square', name:'Open Fern', type:'public'},
      {id:'whisper', name:'Whisper', type:'dm', member_ids:['u-r2-peer']},
      {id:'circle', name:'Circle', type:'group_dm', member_ids:['u-r2-peer', 'u-r2-other']},
    ].map(s => ({description:null, is_default:false, ...s}));
    window.spaceClicks = [];
    function Harness() {
      const [active, setActive] = useState('square');
      const [privateType, setPrivateType] = useState('private');
      window.changePrivacy = type => setPrivateType(type);
      return <R2ChatSidebarContent spaces={spaces.map(s => s.id === 'vault' ? {...s, type:privateType} : s)}
        activeSpaceId={active} presence={new Map()} onOpenCreateSpace={() => {}}
        onSpaceClick={id => {window.spaceClicks.push(id); setActive(id);}} />;
    }
    createRoot(document.getElementById('root')).render(<Harness />);
  ` : `
    import React, {useState} from 'react';
    import {createRoot} from 'react-dom/client';
    import {HuddleOverlay} from './src/components/huddle-overlay';
    window.huddleEvents = [];
    function Harness() {
      const [muted,setMuted] = useState(false), [expanded,setExpanded] = useState(true), [left,setLeft] = useState(false);
      if (left) return <p>Fern call ended</p>;
      return <HuddleOverlay huddleId="fern-call" spaceId="s1" duration={42} expanded={expanded} muted={muted}
        participants={[{user_id:'u-r2-peer',user_name:'Vela Reed',muted:false}]} speakingMap={new Map()} connection="connected" selfUserId={null} cameraOn={false} localVideo={null} remoteVideos={new Map()} onToggleCamera={() => {}}
        onToggleMute={() => {window.huddleEvents.push('mute');setMuted(v => !v);}}
        onToggleExpanded={() => {window.huddleEvents.push('expand');setExpanded(v => !v);}}
        onLeave={() => {window.huddleEvents.push('leave');setLeft(true);}} />;
    }
    createRoot(document.getElementById('root')).render(<Harness />);
  `;
  const result = await build({
    stdin:{contents, resolveDir:web, loader:'tsx'}, bundle:true, write:false,
    platform:'browser', format:'iife', define:{'process.env.NODE_ENV':'"test"'},
    banner:{js:'var process = {env:{NODE_ENV:"test"}};'},
    plugins:[{name:'r2-boundaries', setup(b) {
      b.onResolve({filter:/^@\/lib\/chat-context$/}, () => ({path:'context', namespace:'r2'}));
      b.onResolve({filter:/^next\/link$/}, () => ({path:'link', namespace:'r2'}));
      // Expose the real, unmodified private component only in this bundle;
      // testing its actual markup avoids stubbing the behavior under test.
      b.onLoad({filter:/[\\/]components[\\/]sidebar\.tsx$/}, async args => ({loader:'tsx',
        contents:await readFile(args.path,'utf8') + '\nexport {ChatSidebarContent as R2ChatSidebarContent};'}));
      b.onLoad({filter:/.*/, namespace:'r2'}, args => ({loader:'tsx', resolveDir:web, contents:args.path === 'link'
        ? `import React from 'react'; export default function Link({children,onClick,...props}) {
            return <a {...props} onClick={e => {onClick?.(e);e.preventDefault();}}>{children}</a>;
          }`
        : `const context = {spaces:[{id:'s1',name:'fern',type:'public'}],
            orgMembers:[{id:'u-r2-peer',name:'Vela Reed'},{id:'u-r2-other',name:'Sora Vale'}],
            unreadCounts:new Map([['vault',3]]),mentionCounts:new Map(),activeHuddles:new Map(),
            huddleBusy:false,openDmWith:()=>{},joinHuddleBySpace:()=>{}};
          export const useChatContext = () => context;`}));
    }}],
    alias:{
      'next/navigation':path.join(web,'test/mounted/next-navigation.tsx'),
      '@/lib/api':path.join(web,'test/mounted/deft-api.ts'),
      '@/lib/socket':path.join(web,'test/mounted/deft-socket.ts'),
      '@/lib/auth-context':path.join(web,'test/mounted/deft-auth.tsx'),
      '@':path.join(web,'src'),
    },
  });
  const source = (await readFile(path.join(web,'src/app/globals.css'),'utf8'))
    .replace('@import "tailwindcss";', `@import "tailwindcss" source(none);
      @source "../components/sidebar.tsx";
      @source "../components/huddle-overlay.tsx";
      @source "../components/rich-composer.tsx";`);
  const css = await postcss([tailwind({base:web})]).process(source,{from:path.join(web,'src/app/globals.css')});
  return {js:result.outputFiles[0].text, css:css.css};
}

// TESTS: compile-only harness excludes everything below this marker.
const assets = new Map();
async function run(t, kind, scenario, check) {
  if (!assets.has(kind)) assets.set(kind, buildR2Assets(kind));
  const bundle = await assets.get(kind);
  const browser = await chromium.launch({headless:true,
    ...(process.env.DEFT_TEST_BROWSER_EXECUTABLE ? {executablePath:process.env.DEFT_TEST_BROWSER_EXECUTABLE} : {})});
  try {
    for (const width of [1280,390]) await t.test(`${width}px`, async () => {
      const page = await browser.newPage({viewport:{width,height:844}});
      page.setDefaultTimeout(8000);
      const errors = [], external = [];
      page.on('pageerror', e => errors.push(e.message));
      await page.route('**/*', route => {
        if (route.request().url().includes('untrusted.invalid')) external.push(route.request().url());
        return route.fulfill({contentType:'text/html',body:'<!doctype html><html><body style="margin:0"><div id="root" style="height:100vh"></div></body></html>'});
      });
      try {
        await page.goto('http://127.0.0.1/chat?space=s1&thread=t1');
        await page.evaluate(value => {window.r2Case = value;}, scenario);
        await page.addStyleTag({content:bundle.css});
        await page.addScriptTag({content:bundle.js});
        await check(page,width);
        assert.deepEqual(errors, [], 'no uncaught runtime errors');
        assert.deepEqual(external, [], 'requirement 2: never request the supplied raw attachment URL');
      } finally {await page.close();}
    });
  } finally {await browser.close();}
}

async function press(page,locator,key='Enter') {await locator.focus();await page.keyboard.press(key);}
test('requirement 1: private lock survives active/unread/muted states and privacy changes; public and DM icons stay distinct', t =>
  run(t,'sidebar','icons',async page => {
    const secret = page.locator('a[href="/chat?space=vault"]');
    const publicLink = page.locator('a[href="/chat?space=square"]');
    await secret.getByRole('img',{name:'Private channel',exact:true}).waitFor();
    assert.equal(await secret.locator('svg.lucide-hash').count(),0);
    assert.equal(await publicLink.locator('svg.lucide-hash').count(),1);
    for (const id of ['whisper','circle']) {
      const dm = page.locator(`a[href="/chat?space=${id}"]`);
      await dm.waitFor();
      assert.equal(await dm.locator('svg.lucide-lock, svg.lucide-hash').count(),0,'DMs do not acquire channel icons');
    }
    await press(page,secret);
    await page.waitForFunction(() => window.spaceClicks.includes('vault'));
    assert.equal(await secret.getByRole('img',{name:'Private channel',exact:true}).count(),1);
    await page.evaluate(() => window.changePrivacy('public'));
    await secret.locator('svg.lucide-hash').waitFor();
    assert.equal(await secret.getByRole('img',{name:'Private channel'}).count(),0);
    await page.evaluate(() => window.changePrivacy('private'));
    await secret.getByRole('img',{name:'Private channel',exact:true}).waitFor();
    await press(page,page.locator('a[href="/chat?space=whisper"]'));
    await page.waitForFunction(() => window.spaceClicks.includes('whisper'));
  }));

test('requirement 5: resizing an expanded muted huddle preserves keyboard controls across desktop and phone', t =>
  run(t,'huddle','resize',async (page,width) => {
    const panel = w => w < 768 ? page.getByRole('dialog',{name:'Huddle in #fern'})
      : page.locator('[data-huddle-view="panel-laptop"]');
    const muteName = w => w < 768 ? 'Mute' : 'Mute huddle microphone';
    const unmuteName = w => w < 768 ? 'Unmute' : 'Unmute huddle microphone';
    await panel(width).getByRole('button',{name:muteName(width),exact:true}).waitFor();
    await press(page,panel(width).getByRole('button',{name:muteName(width),exact:true}),'Space');
    await panel(width).getByRole('button',{name:unmuteName(width),exact:true}).waitFor();
    const nextWidth = width === 390 ? 1280 : 390;
    await page.setViewportSize({width:nextWidth,height:844});
    const unmute = panel(nextWidth).getByRole('button',{name:unmuteName(nextWidth),exact:true});
    await unmute.waitFor();
    assert.equal(await page.getByRole('button',{name:/coming soon|screen share|invite|^Share$|^Add$/i}).count(),0);
    await press(page,unmute);
    await panel(nextWidth).getByRole('button',{name:muteName(nextWidth),exact:true}).waitFor();
    await press(page,panel(nextWidth).getByRole('button',{name:'Minimize huddle',exact:true}),'Space');
    const expand = page.getByRole('button',{name:nextWidth < 768 ? 'Open huddle in fern' : 'Expand huddle',exact:true});
    await expand.waitFor();
    await press(page,expand,'Space');
    const leave = panel(nextWidth).getByRole('button',{name:'Leave huddle',exact:true});
    await leave.waitFor();
    await press(page,leave,'Space');
    await page.getByText('Fern call ended',{exact:true}).waitFor();
    assert.deepEqual(await page.evaluate(() => window.huddleEvents),['mute','mute','expand','expand','leave']);
  }));
