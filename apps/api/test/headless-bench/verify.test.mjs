import test from 'node:test';
import assert from 'node:assert/strict';
import { validateResult, catalogPages, checkNames } from '../../../../scripts/headless-bench/verify.mjs';
import { observe, measure } from './observe.mjs';

test('parsed identity, scope and records reject echo and wrong tasks', () => {
  const ids = { task_id: 'a', project_id: 'p', user_id: 'u', assigned: ['a'] };
  const request = { params: { name: 'task_get', arguments: { task_id: 'a' } } };
  const valid = { id: 'a', title: 'Parcel 0', assignee_id: 'u', project_id: 'p' };
  const check = data => validateResult(request, { content: [{ type:'text', text: JSON.stringify(data) }] }, ids);
  assert.ok(check({ task: valid }));
  for (const data of [request.params, { task: { ...valid, id: 'b' } }, { task: { ...valid, assignee_id: 'v' } },
    { task: { ...valid, project_id: 'q' } }, { task: valid, status:'failed' }]) assert.ok(!check(data));
});
test('created task summary uses matching task references and the stored creator is checked separately', () => {
  const request = {params:{name:'task_create',arguments:{title:'Shipment 1',project_id:'p'}}};
  const summary = { id:'a',task_id:'a',project_id:'p',number:52,identifier:'ORD-52',task_key:'ORD-52',
    title:'Shipment 1',status:'backlog',priority:'p2',assignee_id:null };
  const check = patch => validateResult(request, { content:[{ type:'text',text:JSON.stringify({...summary,...patch}) }] },
    { project_id:'p',user_id:'u' });
  assert.equal(check({}),true);
  for (const patch of [{ task_id:'b' }, { identifier:'ORD-53' }, { status:'done' }]) assert.equal(check(patch),false);
});
test('catalog traverses cursors and refuses repeats, absent names and excess grants', async () => {
  const page = (name, nextCursor) => ({ wire: JSON.stringify({ result: { tools: [{ name }], nextCursor } }) });
  assert.equal((await catalogPages(cursor => cursor ? page('b') : page('a','2'))).length, 2);
  await assert.rejects(catalogPages(() => page('same', 'again')));
  await assert.rejects(catalogPages(cursor => cursor ? page('a') : page('a','2')));
  assert.throws(() => checkNames('read', 'member', ['task_get', 'task_create']));
  assert.throws(() => checkNames('group', 'admin', ['task_get', 'app_private_resource_read']));
  assert.throws(() => checkNames('legacy', 'guest', ['module_record_create']));
  const { read } = JSON.parse((await import('node:fs')).readFileSync(new URL('../../../../scripts/headless-bench/catalog.json',import.meta.url)));
  const extra = Array.from({length:10},(_,i) => 'parcel_catalog_' + i);
  checkNames('contributed','guest',[...read,...extra]);
  assert.throws(() => checkNames('unrelated','guest',[...read,...extra]));
  assert.throws(() => checkNames('contributed','admin',[...read,...extra]));
});
test('observer preserves callbacks, synchronous overloads and rejection, flags genuine timeout', async () => {
  const marker = {};
  const fake = { query(x, cb) { if (cb) return cb(null, x); if (x === 1) return Promise.reject(Error('db')); return marker; } };
  let finishes = 0;
  observe(fake, 'query', () => () => { finishes++; });
  const app = { async fetch() {
    assert.equal(fake.query(0), marker);
    assert.equal(fake.query(3, (_, x) => x), 3);
    await assert.rejects(fake.query(1), /db/);
    return new Response('ok');
  }};
  assert.equal((await measure(app,'test',{})).status, 200);
  assert.equal(finishes, 3);
  await assert.rejects(measure({ fetch: () => new Promise(() => {}) }, 'test', {}, 2),{code:'BENCH_TIMEOUT'});
});

test('guest task samples omit hidden parents, their titles and other members’ addresses',()=>{
  const ids={role:'guest',task_id:'a',assigned:['a'],owner:'owner',project_id:'p',user_id:'u',hidden:'private-id'};
  const request={params:{name:'task_get',arguments:{task_id:'a'}}};
  const task={id:'a',title:'Parcel 0',assignee_id:'u',project_id:'p'};
  const check=extra=>validateResult(request,{content:[{type:'text',text:JSON.stringify({task,...extra})}]},ids);
  assert.ok(check({}));
  for (const field of ['private-id','Restricted shipment','owner@example.test']) assert.ok(!check({comments:[{field}]}));
});
