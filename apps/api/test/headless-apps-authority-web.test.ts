import {createRequire,registerHooks} from 'node:module';
import {pathToFileURL} from 'node:url';
import {resolve} from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';

test('mounted settings distinguish a denied context from an outage and retry only the read',async t=>{
 const web=createRequire(new URL('../../web/package.json',import.meta.url));
 const {Window}=createRequire(new URL('../../../packages/doc-schema/package.json',import.meta.url))('happy-dom');
 const window=new Window({settings:{disableJavaScriptFileLoading:true,disableCSSFileLoading:true}});
 const React=web('react');
 let status=503,reads=0;
 Object.assign(globalThis,{window,document:window.document,React,IS_REACT_ACT_ENVIRONMENT:true,
  webFixture:{fetch:async(_:string,options:RequestInit)=>{
   assert.equal(options.method??'GET','GET');reads++;
   if(status===0)throw new TypeError('offline');
   return new Response('{}',{status});
  }}});
 const root=web.resolve('./package.json');
 const src=(path:string)=>pathToFileURL(resolve(root,'../src',path)).href;
 const {readFileSync}=await import('node:fs');
 const {default:ts}=await import('typescript');
 const consent=src('components/apps/experience-data-consent.tsx');
 const settings=src('components/apps/integrations/integration-access-settings.tsx');
 const notice=src('components/apps/app-request-notice.tsx');
 const apiUrl=src('lib/api.ts')+'?mounted-settings';
 const mockedApi=web('./src/lib/api.ts').api;
 const bindings=new Map<string,unknown>();
 const fixture=(globalThis as any).webFixture;
 Object.assign(fixture,{api:mockedApi,bindings});
 const hook=registerHooks({resolve(name,ctx,next){
  if(name==='@/lib/api'&&(ctx.parentURL===consent||ctx.parentURL===settings))return {shortCircuit:true,url:apiUrl};
  if((ctx.parentURL===consent&&name==='./app-request-notice')||
     (ctx.parentURL===settings&&name==='../app-request-notice'))return {shortCircuit:true,url:notice};
  if(ctx.parentURL===import.meta.url&&(name==='../../web/src/components/apps/experience-data-consent.js'||
    name==='../../web/src/components/apps/integrations/integration-access-settings.js')){
   return {shortCircuit:true,url:new URL(name.replace(/\.js$/,'.tsx'),import.meta.url).href};
  }
  if(name==='@/lib/api')return {shortCircuit:true,url:src('lib/api.ts')};
  if(name.startsWith('@/lib/'))return next(src(name.slice(2)+'.ts'),ctx);
  if(name==='./record-access-status-row'||name==='@/components/overlay-primitives')return {shortCircuit:true,url:src('components/overlay-primitives.tsx')};
  return next(name,ctx);
 },load(url,ctx,next){
  if(url===apiUrl)return {shortCircuit:true,format:'module',source:'export const api=globalThis.webFixture.api;'};
  if(url.endsWith('/overlay-primitives.tsx'))return {shortCircuit:true,format:'commonjs',source:'exports.RecordAccessStatusRow=exports.AppDialog=()=>null'};
  if(url===consent||url===settings||url===notice){
   const {outputText}=ts.transpileModule(readFileSync(new URL(url),'utf8'),{
    fileName:new URL(url).pathname,
    compilerOptions:{jsx:ts.JsxEmit.React,target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.ESNext},
   });
   // Observe the imported binding inside each real component module.
   const observe=url===notice?'':'\nglobalThis.webFixture.bindings.set(import.meta.url,api);';
   return {shortCircuit:true,format:'module',source:outputText+observe};
  }
  return next(url,ctx);
 }});
 t.after(()=>{hook.deregister();delete fixture.api;delete fixture.bindings;window.close();});
 t.mock.method(mockedApi,'fetch',fixture.fetch);
 const {createRoot}=web('react-dom/client');
 for(const [component,denial] of [
  ['ExperienceDataConsent','Connect an account to use private records.'],
  ['CurrentIntegrationAccessSettings','Review account access to manage notifications and assistant permissions.'],
 ] as const){
  const view=component==='ExperienceDataConsent'
   ?(await import('../../web/src/components/apps/experience-data-consent.js')).ExperienceDataConsent
   :(await import('../../web/src/components/apps/integrations/integration-access-settings.js')).CurrentIntegrationAccessSettings;
  assert.strictEqual(bindings.get(component==='ExperienceDataConsent'?consent:settings),mockedApi);
  for(status of [503,408,429,0,200,403]){
   const host=window.document.createElement('div'),root=createRoot(host);
   reads=0;
   await React.act(async()=>{root.render(React.createElement(view,{installationId:'i',targetKey:'t',scopeKey:'s',storeKeys:['k'],showEnabled:true}));});
   assert.equal(reads,1,component+' '+status+' '+host.innerHTML);
   if(status!==403){
    assert.match(host.querySelector('[role=alert]')?.textContent??'',/unavailable/i);
    assert.ok(!host.textContent.includes(denial));
    const retry=host.querySelector('button');
    assert.equal(retry.textContent,'Retry');
    status=403;
    await React.act(async()=>{retry.click();});
    assert.equal(reads,2);
   }
   assert.equal(host.textContent.trim(),denial);
   assert.equal(host.querySelector('button'),null);
   await React.act(async()=>root.unmount());
  }
 }
});
