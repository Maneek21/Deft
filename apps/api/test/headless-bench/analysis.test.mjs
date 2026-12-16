import test from 'node:test';
import assert from 'node:assert/strict';
import { analyzeRow } from '../../../../scripts/headless-bench/analysis.mjs';
import { readFileSync } from 'node:fs';
const { group } = JSON.parse(readFileSync(new URL('../../../../scripts/headless-bench/catalog.json',import.meta.url)));
const page = (names, nextCursor) => ({ status:200, ms:1, statements:2, reads:1, rows:1,
  authCalls:1, setupStatements:0, poolMs:0, lockStatementMs:0, oauthReads:1, authWrites:1, taskReads:0, timedOut:false, serverTimingMs:[],
  wire: JSON.stringify({ jsonrpc:'2.0',id:1,result:{tools:names.map(name=>({name,inputSchema:{type:'object'}})),nextCursor} }) });
const sample = { stage:'catalog', kind:'group', name:'tools/list', profile:'group',
  request:{ method:'tools/list', id:1,jsonrpc:'2.0',params:{} } };
test('checks every page, totals, missing names, timeout and private cursor removal', () => {
  const pages = [page(group.slice(0,5),'opaque'), page(group.slice(5))];
  const check = pages => analyzeRow({...sample, pages}, {role:'admin'}, () => 6500);
  const row = check(pages);
  assert.equal(row.bytes, pages.reduce((n,p)=>n+Buffer.byteLength(p.wire),0));
  assert.equal(row.tokens,13000);
  assert.ok(!row.failures.includes('tokens'));
  assert.equal(row.logicalBytes,check([page(group)]).logicalBytes);
  assert.ok(analyzeRow({...sample,pages},{role:'admin'},()=>12001).failures.includes('tokens'));
  assert.equal(check([{...page(group),authCalls:0}]).ok,false);
  assert.equal(row.statements,4);
  assert.equal(row.toolCount,group.length);
  assert.ok(!JSON.stringify(row).includes('opaque'));
  assert.equal(check(pages.slice(0,1)).ok,false);
  assert.equal(check([page(group.slice(1))]).ok,false);
  assert.equal(check([{...page(group),timedOut:true}]).ok,false);
});
test('malformed fixture request is not a sample', () => {
  assert.equal(analyzeRow({...sample,request:{method:'other'},pages:[page(group)]},{role:'member'},()=>1).ok,false);
});
