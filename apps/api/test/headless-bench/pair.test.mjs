import test from 'node:test';
import assert from 'node:assert/strict';
import { compare, subset, metricRows } from '../../../../scripts/headless-bench/pair.mjs';
import { evaluate } from '../../../../scripts/headless-bench/gates.mjs';

const row = { key: 'member/quick/sparse/legacy/tools-list/catalog/1/tokens', value: 21, limit: 18, owner: 'platform' };
const proof = metrics => ({ metrics, invalid: [], fixture: 'member/quick/sparse', schema: 'same' });
const check = (value, entries = [row], owner = 'split', prior = [row], base = row) =>
  compare(proof([base]), proof([{ ...row, value }]), prior, entries, owner);

test('only exact unchanged known misses can remain, and only off-owner', () => {
  assert.deepEqual(check(20).failures, []);
  assert.ok(check(22).failures.length);
  assert.ok(check(20, [], 'split').failures.length);
  assert.ok(check(20, [row], 'platform').failures.length);
  assert.ok(check(18, [row], 'platform').failures.length);
  assert.equal(check(18, [], 'platform').removed.length, 1);
  assert.ok(check(20, [row], 'final').failures.length);
  assert.ok(check(20, [row], 'split', [row], { ...row, value: 22 }).failures.length);
  assert.ok(check(15, [], 'split', [], { ...row, value: 14 }).failures.length);
  for (const change of [{ limit: 19 }, { key: 'other' }, { value: 22 }, { owner: 'auth' }]) {
    assert.throws(() => subset([row], [{ ...row, ...change }]));
  }
  assert.throws(() => subset([row], [row, row]));
});
test('bad base or missing, incomparable or nonfinite measurements are fatal', () => {
  for (const changes of [{ invalid: ['wrong record'] }, { schema: 'other' }, { fixture: 'other' },
    { metrics: [] }, { metrics: [{ ...row, value: NaN }] }, { metrics: [row, row] }]) {
    assert.ok(compare({ ...proof([row]), ...changes }, proof([row]), [row], [row], 'split').failures.length);
  }
});
test('compare every quick byte, token and query count even under budget', () => {
  const make = values => metricRows('member/quick/sparse', [{ name: 'task_get', stage: 'warmup',
    profile: 'legacy', concurrency: 1, bytes: 21, tokens: 9, maxTokens: 600, reads: 3,
    statements: 5, oauthReads: 1, taskReads: 2, authWrites: 1, ...values }], []);
  for (const key of ['bytes','tokens','reads','statements','oauthReads','taskReads','authWrites']) {
    assert.ok(compare(proof(make({})), proof(make({ [key]: 25 })), [], [], 'auth').failures.length);
  }
});
test('median regression fails even when only one pair regresses', () => {
  const runs = values => values.map(ms => Array.from({length:200}, () => ({ ok:true, ms })));
  assert.ok(evaluate(runs([10, 40, 40]), 'point', 'small', runs([10, 20, 40])).failures.includes('regression-p50'));
});

test('a frozen ceiling admits partial progress but never new breaches or increases', () => {
  assert.deepEqual(check(19,[row],'split',[row],{...row,value:20}).failures,[]);
  assert.ok(check(21,[row],'split',[row],{...row,value:20}).failures.length);
  assert.ok(check(19,[row],'split',[row],{...row,value:18}).failures.length);
});
test('known timing misses allow noise but reject drift and repeatable changes', () => {
  const frozen = {...row,key:row.key+'/p95',value:100,limit:90,values:[100,100,100]};
  const sample = values => proof([{...frozen,values,value:[...values].sort((a,b)=>a-b)[1]}]);
  const run = (a,b) => compare(sample(a),sample(b),[frozen],[frozen],'split').failures;
  assert.deepEqual(run([101,102,103],[104,103,102]),[]);
  assert.ok(run([112,113,100],[101,101,100]).length);
  assert.ok(run([93,100,110],[104,100,122]).length);
});
test('use one strict maximum per stage across repeated requests and pages', () => {
  const make = round => ({round,stage:'warm',profile:'legacy',name:'tools/list',concurrency:4,
    bytes:45,tokens:33,logicalBytes:40,logicalTokens:30,reads:2,statements:3,taskReads:1,oauthReads:1,
    authWrites:1,maxBytes:100,maxTokens:90,pages:[{bytes:20,tokens:16},{bytes:25,tokens:17}]});
  const metrics = metricRows('fixture',[make(1),make(2)],[]);
  assert.equal(metrics.filter(m=>m.key.endsWith('/bytes')).length,1);
  assert.equal(metrics.find(m=>m.key.endsWith('/bytes')).value,40);
  assert.equal(metrics.find(m=>m.key.endsWith('/pageBytes')).value,25);
});

test('both historical formats keep strict cold and warm counts without OAuth caps',()=>{
  for (const profile of ['gateway','gatewayOAuth']) for (const stage of ['lookupCold','lookupWarm']) {
    const row = {profile,stage,name:'tools/list',pages:[{bytes:1,tokens:1}],concurrency:1,oauthReads:3};
    const reads = metricRows('member',[row],[]).find(m=>m.key.endsWith('/oauthReads'));
    assert.equal(reads.limit,null);
  }
});

test('timing noise cannot compound across a frozen ceiling',()=>{
  const metric = value=>({...row,key:row.key+'/p50',value,limit:90,values:[value,value,value]});
  const frozen = [metric(100)];
  assert.ok(compare(proof([metric(108)]),proof([metric(116)]),frozen,frozen,'split').failures.length);
});


test('only contemporaneous runs are paired by round number',()=>{
  const metric = values=>({...row,key:row.key+'/p50',value:[...values].sort((a,b)=>a-b)[1],limit:90,values});
  const frozen = [metric([100,120,150])];
  const run = (base,head)=>compare(proof([metric(base)]),proof([metric(head)]),frozen,frozen,'split').failures;
  for (const order of [[120,150,100],[150,100,120],[100,150,120]]) assert.deepEqual(run(order,order),[]);
  assert.ok(run([100,120,150],[120,150,100]).some(f=>f.startsWith('Regression')));
  assert.ok(run([113,134,150],[113,134,150]).length);
});
