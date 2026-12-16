import test from 'node:test';
import assert from 'node:assert/strict';
import * as observer from './observe.mjs';
import * as verify from '../../../../scripts/headless-bench/verify.mjs';

test('exact quota from v1 and v2, never rounded or unlimited', async () => {
  const { quota } = await import('./quota.mjs');
  assert.equal(quota('small',()=> '12500 200000').valid,true);
  assert.equal(quota('small',()=> '14000 200000').valid,false);
  assert.equal(quota('large',()=> 'max 100000').valid,false);
  assert.equal(quota('large',path=>{
    if(path.endsWith('cpu.max')) throw Error();
    return path.includes('period')?'100000':'25000';
  }).valid,true);
});
test('auth query attribution follows explicit boundaries with four concurrent requests', async () => {
  const app = { async fetch() {
    const query = sql => observer.observeQuery(sql)({});
    query('SET jit = off');
    await observer.authenticate(async () => {
      query('select * from org_members join oauth_grants on true');
      await Promise.resolve();
      query('update oauth_access_tokens set used=true');
      query('select * from org_members');
    });
    query('select * from org_members');
    query('select * from tasks');
    return new Response('ok');
  }};
  for (const stats of await Promise.all(Array.from({length:4},()=>observer.measure(app,'test',{})))) {
    assert.deepEqual([stats.authCalls,stats.setupStatements,stats.statements,stats.oauthReads,stats.authWrites,stats.taskReads],[1,1,5,2,1,2]);
  }
});
test('only generated values vary across identical writes and digest clocks', () => {
  const measure = (name,value) => verify.comparable(name,{content:[{type:'text',text:JSON.stringify(value)}]},52);
  const write = (id,number) => ({id,task_id:id,number,identifier:'ORD-'+number,task_key:'ORD-'+number,title:'Shipment 48'});
  const a = write('11111111-2222-4333-8444-555555555555',99);
  const b = write('bbbbbbbb-2222-4333-8444-555555555555',100);
  assert.deepEqual(measure('task_create',a),measure('task_create',b));
  assert.notDeepEqual(measure('task_create',a),measure('task_create',{...b,extra:true}));
  assert.deepEqual(measure('attention_digest',{generated_at:'2026-12-13T00:00:00.000Z'}),
    measure('attention_digest',{generated_at:'2026-12-16T00:00:00.000Z'}));
});
test('only trusted revision entries change the expected names',()=>{
  const sha = 'a'.repeat(40);
  const overrides = {[sha]:{member:{group:['new_tool']}}};
  verify.checkNames('group','member',['new_tool'],sha,overrides);
  assert.throws(()=>verify.checkNames('group','member',['new_tool'],'b'.repeat(40),overrides));
});
test('a denial must match the entire response and intended error',()=>{
  const rpc = {jsonrpc:'2.0',id:1,result:{isError:true,content:[{type:'text',text:'task_get: task not found'}]}};
  verify.denial(200,rpc,'task_get: task not found');
  assert.throws(()=>verify.denial(200,rpc,'wrong denial'));
  assert.throws(()=>verify.denial(200,{...rpc,extra:'Sample vendor'},'task_get: task not found'));
});

test('App density counts distinct grants and installations', async ()=>{
  const { grantGroups } = await import('./quota.mjs');
  for (const density of [0,10,50]) {
    const groups = grantGroups(density);
    assert.equal(new Set(groups.flat().map(g=>g.name)).size,density);
    assert.ok(groups.every(group=>new Set(group.map(g=>g.store)).size===group.length));
  }
});
test('controlled catalog profiles require their own samples and contribution limit', async ()=>{
  const { metricRows } = await import('../../../../scripts/headless-bench/pair.mjs');
  const row = {name:'tools/list',stage:'warm',profile:'contributed',concurrency:4,logicalBytes:15000,
    logicalTokens:33,pages:[{bytes:15000,tokens:33}],maxBytes:65536,maxTokens:18000};
  assert.throws(()=>metricRows('admin',[row],[]));
  const metrics = metricRows('admin',[row,{...row,profile:'unrelated',logicalBytes:2000}],[]);
  const increment = metrics.find(m=>m.key.endsWith('/increment'));
  assert.equal(increment.value,13000);
  assert.equal(increment.limit,12288);
});

test('permission probes enforce error, response and private catalog page caps',async()=>{
  const { probe } = await import('../../../../scripts/headless-bench/analysis.mjs');
  const wire = JSON.stringify({jsonrpc:'2.0',id:1,result:{content:[{type:'text',text:'ok'}]}});
  assert.ok(probe({wire,status:200,kind:'point'},()=>600).valid);
  assert.equal(probe({wire,status:200,kind:'point'},()=>601).overBudget,true);
  assert.equal(probe({wire,status:200,kind:'denied'},()=>201).valid,false);
  assert.equal(probe({wire,status:200,kind:'legacy'},()=>1).valid,false);
});

test('proof pushes identify independent source revisions and reject malformed targets',async()=>{
  const { select } = await import('../../../../scripts/headless-bench/selection.mjs');
  const a = 'a'.repeat(40), h = 'b'.repeat(40), runner = 'c'.repeat(40);
  assert.deepEqual(select('measure/headless-proof-auth-'+a+'-'+h,runner,runner),
    {base:a,subject:h,owner:'auth'});
  assert.throws(()=>select('measure/headless-proof-auth-'+h,runner,runner));
  assert.deepEqual(select('measure/headless-27',a,h),{base:a,subject:h,owner:'final'});
  assert.deepEqual(select('headless/tasks',a,h),{base:a,subject:h,owner:'tasks'});
});

test('an exact denial cannot hide changed data or another result field', async()=>{
  const { privateRead } = await import('../../../../scripts/headless-bench/verify.mjs');
  const data = {schema_version:'deft.app_private_mcp_record.v1',grant_id:'fixture',
    label:'Private App record',freshness:'unknown',expires_at:'2026-12-16T00:00:00.000Z',data:{body:'Parcel 42'}};
  const body = value=>({jsonrpc:'2.0',id:1,result:{content:[{type:'text',text:JSON.stringify(value)}]}});
  privateRead(body(data),'fixture');
  assert.throws(()=>privateRead(body({...data,other:'secret'}),'fixture'));
  assert.throws(()=>privateRead(body(data),'another'));
  assert.throws(()=>privateRead({...body(data),extra:1},'fixture'));
});
