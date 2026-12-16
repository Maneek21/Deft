import test from 'node:test';
import assert from 'node:assert/strict';
import * as database from '../../../../scripts/headless-bench/database.mjs';
import * as verify from '../../../../scripts/headless-bench/verify.mjs';

test('staggered calls signal completion before encoding groups or parsing receipts',async()=>{
  const events=[];
  const requests=[0,1,2];
  const finish=[];
  const pending=verify.finishBatch(7,requests,async i=>{
    await new Promise(resolve=>finish[i]=resolve);
    return [{toJSON(){events.push('encode '+i);return {wire:'x'.repeat(50000)}}}];
  },async msg=>events.push(JSON.stringify(msg)),(_,index)=>events.push('receipt '+index));
  for (const i of [2,0,1]) {
    finish[i]();
    await new Promise(resolve=>setImmediate(resolve));
    assert.deepEqual(events.slice(0,3),[2,0,1].slice(0,Math.min(events.length,3)).map(index=>JSON.stringify({id:7,index})));
  }
  const pages=await pending;
  assert.equal(pages.length,3);
  JSON.stringify(pages);
  assert.deepEqual(events.slice(3),['receipt 0','receipt 1','receipt 2','encode 0','encode 1','encode 2']);
});

test('one tool cannot cancel another tool SQL discrepancy, including growth and permission calls',()=>{
  const row=(name,stage,statements,limit)=>({name,stage,profile:'legacy',concurrency:1,statements,reads:1,
    request:{params:{arguments:{limit}}}});
  const rows=[row('task_get','warm',2),row('tools/list','warm',4),
    row('list_my_tasks','growth',2,1),row('list_my_tasks','growth',4,20)];
  const probes=[{probe:'hidden',statements:2,reads:1},{probe:'module',statements:4,reads:1}];
  const entries=[...rows,...probes].map(r=>({key:database.seriesKey(r),calls:r.statements,reads:r.reads}));
  database.verifySeries(entries,rows,probes);
  for(const i of [0,2,4]){
    const bad=structuredClone(entries);
    bad[i].calls++;
    bad[i+1].calls--;
    assert.throws(()=>database.verifySeries(bad,rows,probes));
  }
  assert.throws(()=>database.verifySeries(entries.slice(1),rows,probes));
});

test('statistics eviction invalidates even matching statement counts',()=>{
  const snapshot={calls:10,reads:5,hidden:'x',total:1,counter:1,created:[],evictions:0};
  assert.throws(()=>database.verifyDatabase(snapshot,{...snapshot,evictions:1},{statements:0,reads:0},[]));
});
test('warm OAuth setup still enforces one read per request',async()=>{
  const {metricRows}=await import('../../../../scripts/headless-bench/pair.mjs');
  for(const stage of ['blockPrime','permissionPrime']){
    const row={stage,profile:'legacy',name:'tools/list',pages:[{bytes:1,tokens:1,oauthReads:2}]};
    assert.equal(metricRows('x',[row],[]).find(m=>m.key.endsWith('/authReadsPerRpc')).limit,1);
  }
});

test('missing and mismatched database rounds produce safe invalid summaries',()=>{
  const rows=[{round:1,name:'task_get',statements:2,reads:1}];
  const entry={key:database.seriesKey(rows[0]),calls:2,reads:1};
  const check=records=>database.databaseFailures(records,1,rows,[]);
  assert.deepEqual(check([{round:1,database:[entry]}]),[]);
  for (const records of [[],[{round:1}],[{round:1,database:null}]]) {
    assert.deepEqual(check(records),['Incomplete database evidence']);
  }
  for (const entries of [[],[null],[{...entry,calls:3}]]) {
    assert.deepEqual(check([{round:1,database:entries}]),['Invalid database series in round 1']);
  }
});
