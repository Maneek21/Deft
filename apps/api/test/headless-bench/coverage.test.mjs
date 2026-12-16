import test from 'node:test';
import assert from 'node:assert/strict';
import * as verify from '../../../../scripts/headless-bench/verify.mjs';
import * as analysis from '../../../../scripts/headless-bench/analysis.mjs';
import { compare, metricRows } from '../../../../scripts/headless-bench/pair.mjs';

const row = {profile:'legacy',stage:'warm',name:'tools/list',concurrency:4,reads:5,statements:6,
  oauthReads:2,taskReads:3,authWrites:1,logicalBytes:50,logicalTokens:30,maxBytes:200,maxTokens:100,
  pages:[{bytes:28,tokens:18,oauthReads:1},{bytes:26,tokens:17,oauthReads:1}]};
const proof = rows=>({fixture:'a',schema:'b',invalid:[],metrics:metricRows('a',rows,[])});
const fails = (before,after)=>compare(proof(before),proof(after),[],[],'bench').failures;
test('one auth lookup per page, totals and count distributions still cannot increase',()=>{
  assert.deepEqual(fails([row],[row]),[]);
  assert.ok(fails([row],[{...row,oauthReads:3}]).length);
  const costly={...row,reads:7,statements:8};
  assert.ok(fails([row,costly],[costly,costly]).some(f=>f.includes('Regression')));
});
test('concurrent walkers stay concurrent on each continuation',async()=>{
  let active=0;
  const page=(name,nextCursor)=>({status:200,wire:JSON.stringify({result:{tools:[{name}],nextCursor}})});
  const result=await verify.walkCatalogs([page('a','one'),page('a','two')],async(i,cursor)=>{
    active++;
    await new Promise(resolve=>setImmediate(resolve));
    assert.equal(active,2);
    return page(cursor);
  });
  assert.deepEqual(result.map(r=>r.length),[2,2]);
});
test('permission probes participate in strict comparison even under the cap',()=>{
  const input={probe:'hidden',status:200,kind:'denied',authCalls:1,reads:2,statements:3,taskReads:1,
    authWrites:1,oauthReads:1,timedOut:false,ms:2,setupStatements:0,poolMs:0,lockStatementMs:0,rows:1,
    wire:JSON.stringify({jsonrpc:'2.0',id:1,result:{isError:true,content:[{type:'text',text:'task_get: task not found'}]}})};
  const sample=analysis.permissionRow(input,()=>70);
  assert.equal(sample.valid,true);
  for (const key of ['bytes','tokens','reads','statements','taskReads','authWrites','oauthReads']) {
    assert.ok(fails([sample],[{...sample,[key]:sample[key]+1}]).some(f=>f.includes('Regression')));
  }
  assert.equal(analysis.permissionRow({...input,authCalls:0},()=>70).valid,false);
  assert.equal(analysis.permissionRow({...input,timedOut:true},()=>70).valid,false);
});
test('smoke requires all roles and exact source, gate and attempt before the controlled jobs',async()=>{
  const {smoke} = await import('../../../../scripts/headless-bench/inventory.mjs');
  const context={base:'a'.repeat(40),head:'b'.repeat(40),gates:'c'.repeat(40),owner:'bench',run:'1',attempt:'1'};
  const samples=['member/quick/0apps','guest/quick/10apps','admin/quick/50apps'].map(fixture=>({
    ...context,complete:true,fixture,schema:'d'.repeat(64),candidates:[]}));
  smoke(samples,context);
  assert.throws(()=>smoke(samples.slice(1),context));
  assert.throws(()=>smoke(samples,{...context,attempt:'2'}));
});


test('a dense full miss has an exact response and comparison count',()=>{
  const miss={probe:'gatewayMiss',kind:'denied',status:401,authCalls:1,timedOut:false,ms:5000,
    oauthReads:3,taskReads:0,authWrites:0,reads:3,statements:3,population:50,compared:50,
    wire:JSON.stringify({jsonrpc:'2.0',id:1,error:{code:-32001,message:'Invalid bearer token',
      data:{status:401,code:'unauthorized'}}})};
  const check=patch=>analysis.permissionRow({...miss,...patch},()=>50,'sha','admin');
  assert.equal(check({}).valid,true);
  assert.equal(analysis.permissionRow({...miss,compared:49},()=>50,
    '85688a3d3f346ad289042f5b5c48a3d624ae82b7','admin').valid,false);
  for (const patch of [{population:2},{compared:51},{status:200},{wire:'{}'},{ms:Infinity}]) {
    assert.equal(check(patch).valid,false);
  }
  assert.ok(fails([check({compared:49})],[check({})]).some(f=>f.includes('gatewayComparisons')));
});

test('a catalog page without its own auth measurement cannot hide in a valid total',()=>{
  const data={...row,pages:[{...row.pages[0],oauthReads:0},{...row.pages[1],oauthReads:2}]};
  assert.ok(fails([row],[data]).some(f=>f.includes('authReadsPerRpc')));
});

test('a same-maximum distribution change records the actual increased rank',()=>{
  const costly={...row,reads:7,statements:8};
  const change=compare(proof([row,costly]),proof([costly,costly]),[],[],'bench');
  assert.deepEqual(change.deltas.find(d=>d.key.endsWith('/reads')).increase,{rank:1,base:5,head:7});
});


test('permission credentials and their first use remain distinct',()=>{
  const row = (probe,role='guest')=>analysis.permissionRow({probe,kind:'denied',wire:'{}'},()=>50,'sha',role);
  assert.equal(row('hidden').profile,'legacy');
  assert.equal(row('write').profile,'read');
  assert.equal(row('module').profile,'moduleViewer');
  assert.equal(row('module').stage,'permissionCold');
  assert.equal(row('module','admin').profile,'legacy');
  assert.equal(row('privateRead').profile,'private');
  assert.equal(row('other').stage,'permissionCold');
});
test('an extra last-use update after cache expiry remains a strict increase',()=>{
  const cached={...row,batchComparisons:{prefix:0,gateway:0},authWrites:0};
  const expired={...row,batchComparisons:{prefix:1,gateway:0},authWrites:1};
  const changes=fails([cached,expired],[expired,expired]);
  for (const key of ['authWrites','prefixComparisons']) assert.ok(changes.some(c=>c.endsWith('/'+key)));
});
