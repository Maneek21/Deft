import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {permissionRow,analyzeRow} from '../../../../scripts/headless-bench/analysis.mjs';
import {metricRows,compare} from '../../../../scripts/headless-bench/pair.mjs';
import * as driver from '../../../../scripts/headless-bench/driver.mjs';
const page={authCalls:1,oauthReads:1,reads:1,taskReads:0,authWrites:0,statements:1,rows:1,setupStatements:0,
  poolMs:0,lockStatementMs:0,timedOut:false,status:200,ms:0.01};
const web={id:'one',resource_id:'module_record:one',data:{name:'Sample vendor'}};
const rpc=text=>JSON.stringify({jsonrpc:'2.0',id:1,result:{content:[{type:'text',text}]}});
const moduleRow=(wire,count=s=>s.length)=>permissionRow({...page,wire,web,probe:'module',kind:'point'},count,'sha','member');
const proof=row=>({fixture:'member',schema:'s',invalid:row.valid?[]:['invalid'],metrics:metricRows('member',[row],[])});
test('host latency cannot be reduced by understating route duration',()=>{
  const row=analyzeRow({name:'tools/list',kind:'legacy',profile:'legacy',observedMs:420,observedBatchMs:421,
    request:{jsonrpc:'2.0',method:'tools/list',id:1},pages:[{...page,wire:'{}'}]}, {},()=>1);
  assert.equal(row.ms,420);
  assert.equal(row.routeMs,page.ms);
});
test('independent statement counts and effects reject incomplete worker reports',()=>{
  const snapshot={calls:30,reads:12,hidden:'x',total:51,counter:51,created:[]};
  const after={...snapshot,calls:32,reads:13};
  const check=patch=>driver.verifyDatabase(snapshot,{...after,...patch},{statements:2,reads:1},[]);
  check({});
  for(const patch of [{calls:33},{reads:14},{total:52},{hidden:'changed'},{counter:52}]) assert.throws(()=>check(patch));
});
test('equivalent JSON still costs more when encoded with spaces or escapes',()=>{
  const text=JSON.stringify(web);
  const row=moduleRow(rpc(text));
  for(const wire of [rpc(text)+'   ',rpc(text.replace('Sample','\\u0053ample')),rpc(JSON.stringify(web,null,2))]){
    const larger=moduleRow(wire);
    assert.ok(larger.valid);
    const result=compare(proof(row),proof(larger),[],[],'bench');
    for(const key of ['/bytes','/wireTokens']) assert.ok(result.failures.some(s=>s.endsWith(key)));
  }
});
test('valid oversized module and private catalog supply failing inventory while wrong data stays invalid',()=>{
  const {read}=JSON.parse(readFileSync(new URL('../../../../scripts/headless-bench/catalog.json',import.meta.url)));
  const tools=[...read,'app_private_resource_read','app_private_resource_search','app_private_resource_cite']
    .map(name=>({name,inputSchema:{type:'object'}}));
  const catalog=items=>permissionRow({probe:'privateCatalog',pages:[{...page,wire:JSON.stringify({
    jsonrpc:'2.0',id:1,result:{tools:items}})}]},()=>18001,'sha','member');
  for(const row of [moduleRow(rpc(JSON.stringify(web)),()=>601),catalog(tools)]){
    assert.ok(row.valid);
    const result=compare(proof(row),proof(row),[],[],'bench');
    assert.ok(result.historical.length);
    assert.ok(result.failures.every(f=>f.startsWith('Absolute limit ')) && result.failures.length);
  }
  assert.equal(catalog(tools.slice(1)).valid,false);
  assert.equal(moduleRow(rpc('{}'),()=>601).valid,false);
});

test('a long historical series refreshes outside timing, and a block crossing expiry fails',async()=>{
  let clock=0,primes=0;
  const samples=[];
  await driver.historicalSeries(async()=>{primes++;clock+=70000},async c=>{
    clock+=1300;
    samples.push(c);
  },()=>clock);
  assert.equal(primes,4);
  assert.equal(samples.filter(c=>c===1).length,200);
  assert.equal(samples.filter(c=>c===4).length,50);
  await assert.rejects(driver.historicalSeries(async()=>{},async()=>{clock+=7000},()=>clock),/expiry/);
});

test('a timed sample cannot fall back to the worker clock or hide a route regression',()=>{
  const row=analyzeRow({name:'tools/list',kind:'legacy',profile:'legacy',stage:'warm',
    request:{jsonrpc:'2.0',method:'tools/list',id:1},pages:[{...page,wire:'{}'}]}, {},()=>1);
  assert.ok(row.failures.includes('host timing'));
  const summary=value=>({median:value,limit:150,values:[value,value,value]});
  const data=value=>({fixture:'member',schema:'s',invalid:[],metrics:metricRows('member',[],[{
    name:'task_get',profile:'legacy',concurrency:1,stats:{p50:summary(100),p95:summary(100)},
    routeStats:{p50:summary(value),p95:summary(value)}}])});
  assert.ok(compare(data(50),data(60),[],[],'bench').failures.some(f=>f.includes('route')));
});
