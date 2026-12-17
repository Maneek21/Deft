import test from 'node:test';
import assert from 'node:assert/strict';
import { project, summarize } from '../../../../scripts/headless-bench/report.mjs';

test('only fixture data is retained, even in nested response text', () => {
  const wire = JSON.stringify({ jsonrpc: '2.0', id: 1, result: {
    content: [{ type: 'text', text: JSON.stringify({ title: 'Parcel 42', email: 'omit', link: 'omit', cursor: 'omit' }) }],
    structuredContent: { title: 'omit' }, extra: 'omit',
  } });
  const result = JSON.stringify(project(wire));
  assert.match(result, /Parcel 42/);
  assert.doesNotMatch(result, /omit/);
  assert.equal(project('unparsed'), null);
});

test('missing observations fail even with a completion marker', () => {
  const report = summarize({ role: 'member', mode: 'small' }, [], { complete: true }, []);
  assert.ok(report.failures.length);
  assert.ok(summarize({ role: 'guest', mode: 'quick' }, [], null).failures.length);
});

test('a complete small check requires all profiles, page sizes and verified writes', () => {
  const info = { role: 'member', mode: 'quick' };
  const row = { ok: true, failures: [], statements: 4, reads: 3, taskReads: 2, oauthReads: 1, profile: 'legacy', round:1, concurrency:1 };
  const rows = [
    ...['gateway','gatewayOAuth'].flatMap(profile=>['lookupCold','lookupWarm'].map(stage=>({...row,profile,stage,name:'tools/list',batchComparisons:{gateway:0,prefix:0}}))),
    { ...row, stage: 'cold', name: 'tools/list' },
    ...['legacy', 'read', 'group', 'personal', 'employee'].map(profile => ({ ...row, stage: 'catalog', profile, name: 'tools/list' })),
    ...[1, 20, 50].map(limit => ({ ...row, name: 'list_my_tasks', stage: 'growth',
      request: { params: { arguments: { limit } } }, returned: limit })),
    ...['tools/list', 'task_get', 'list_my_tasks', 'search', 'task_create', 'attention_digest', 'document_get']
      .map(name => ({ ...row, name, stage: 'warmup' })),
    ...['unrelated','contributed'].map(profile => ({ ...row, stage:'catalog', profile, name:'tools/list' })),
  ];
  const checks = { hiddenTaskDenied:true, readOnlyWriteDenied:true, moduleParity:true, privateRead:true, unrelatedCredentialDenied:true };
  const check = writes => summarize(info, rows, { complete: true, writes, checks }).failures;
  assert.deepEqual(check(1), []);
  assert.ok(summarize(info, rows, { complete:true, writes:1 }).invalid.length);
  rows[4].stage = 'catalog';
  assert.ok(check(1).length);
  rows[4].stage = 'cold';
  assert.ok(check(0).length);
  rows[12].returned = 0;
  assert.ok(check(1).length);
  rows[12].returned = 50;
  rows[12].reads = 51;
  assert.ok(check(1).length);
});

test('all nine cells require the correct timed catalog profiles and permission receipts', () => {
  for (const mode of ['quick','small','large']) for (const role of ['member','guest','admin']) {
    const info = {mode,role};
    const rows = [];
    const add = (name,stage,profile='legacy',round=1,concurrency=1,extra={}) =>
      rows.push({name,stage,profile,round,concurrency,ok:true,failures:[],ms:1,routeMs:1,reads:2,taskReads:1,
        statements:3,oauthReads:1,kind:'legacy',...extra});
    for (const r of mode==='quick'?[1]:[1,2,3]) for (const p of ['gateway','gatewayOAuth']) for (const stage of ['lookupCold','lookupWarm']) add('tools/list',stage,p,r);
    if (mode!=='quick') add('tools/list','permissionPrime','legacy',3);
    add('tools/list','cold');
    for (const p of ['legacy','read','group','personal','employee','contributed','unrelated']) add('tools/list','catalog',p);
    for (const limit of [1,20,50]) add('list_my_tasks','growth','legacy',1,1,{returned:limit,request:{params:{arguments:{limit}}}});
    const tools = ['tools/list','task_get','list_my_tasks','attention_digest','search'];
    if (role!=='guest') tools.push('document_get','task_create');
    const pairs = tools.map(t=>[t,'legacy']);
    if (mode!=='quick') pairs.push(['tools/list','contributed'],['tools/list','unrelated'],['tools/list','gateway'],['tools/list','gatewayOAuth']);
    for (const [tool,p] of pairs) for (let r=1;r<=(mode==='quick'?1:3);r++) {
      add(tool,'warmup',p,r);
      if (mode!=='quick' && !p.startsWith('gateway')) for (let block=1;block<=4;block++) add('tools/list','blockPrime',p,r,1,{block,series:tool});
      if (p.startsWith('gateway')) for (let i=0;i<3;i++) add(tool,'reprime',p,r);
      if (mode!=='quick') for (const c of [1,4]) for (let i=0;i<200;i++) add(tool,'warm',p,r,c,{block:(c===1?1:3)+Math.floor(i/100),blockElapsedMs:i+1,primeMs:0.5});
    }
    const checks = {hiddenTaskDenied:true,readOnlyWriteDenied:true,moduleParity:true,privateRead:true,unrelatedCredentialDenied:true};
    const end = {complete:true,writes:role==='guest'?0:mode==='quick'?1:1203,checks};
    for (const row of rows.filter(r=>r.profile.startsWith('gateway'))) {
      row.oauthReads=3;
      row.reads=row.statements=4;
      if (row.concurrency===1 || rows.indexOf(row)%4===0) row.batchComparisons={gateway:0,prefix:0};
    }
    assert.deepEqual(summarize(info,rows,end).failures,[]);
    if (mode!=='quick') {
      if (mode==='small' && role==='member') {
        const prior=rows.map(row=>({...row,routeMs:0.5}));
        assert.ok(summarize(info,rows,end,prior).failures.some(f=>f.includes('/route/1/regression-p95')));
      }
      const sample=rows.find(row=>row.stage==='warm' && row.round===3 && row.profile==='legacy');
      sample.blockElapsedMs=300001;
      assert.ok(summarize(info,rows,end).invalid.length);
      sample.blockElapsedMs=1;
      delete sample.primeMs;
      assert.ok(summarize(info,rows,end).invalid.length);
      sample.primeMs=0.5;
    }
    delete rows[1].batchComparisons;
    assert.ok(summarize(info,rows,end).invalid.length);
    rows[1].batchComparisons={gateway:0,prefix:0};
    rows[1].stage = 'lookupCold';
    assert.ok(summarize(info,rows,end).invalid.length);
    rows[1].stage = 'lookupWarm';
    rows.at(-1).profile='wrong';
    assert.ok(summarize(info,rows,end).invalid.length);
  }
});
