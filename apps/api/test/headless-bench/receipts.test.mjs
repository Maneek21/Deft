import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync,mkdirSync,mkdtempSync,rmSync,writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import * as driver from '../../../../scripts/headless-bench/driver.mjs';
import { permissionRow } from '../../../../scripts/headless-bench/analysis.mjs';
import { metricRows } from '../../../../scripts/headless-bench/pair.mjs';
import { walkCatalogs } from '../../../../scripts/headless-bench/verify.mjs';

test('only absolute failures can accompany a complete inventory or smoke receipt',t=>{
  const cli=fileURLToPath(new URL('../../../../scripts/headless-bench/compare.mjs',import.meta.url));
  for(const mode of ['small','quick']) for(const issue of ['absolute','regression','structure']){
    const dir=mkdtempSync(join(tmpdir(),'mcp-receipts-'));
    t.after(()=>rmSync(dir,{recursive:true,force:true}));
    const file=join(dir,'candidate.json');
    writeFileSync(file,'[]');
    const fixture='member/'+mode+'/0apps';
    for(const sha of ['base','head']){
      mkdirSync(join(dir,sha));
      const key=fixture+(sha==='head' && issue==='structure'?'/other':'/bytes');
      const value=sha==='head' && issue==='regression'?12:11;
      writeFileSync(join(dir,sha,'proof.json'),JSON.stringify({fixture,sha,schema:'s',invalid:[],
        metrics:[{key,value,limit:10,owner:'platform'}]}));
    }
    const result=spawnSync(process.execPath,[cli,dir,file,'bench','base','head','member',mode],{env:{...process.env,RUNNER_TEMP:dir}});
    assert.equal(result.status,1);
    assert.equal(existsSync(join(dir,'comparison.json')),true);
    assert.equal(existsSync(join(dir,'inventory.json')),issue==='absolute',issue);
    assert.equal(existsSync(join(dir,'smoke.json')),issue==='absolute' && mode==='quick');
  }
});
test('read credential first used for denial in controlled round three stays cold',()=>{
  const row=mode=>permissionRow({probe:'write',kind:'denied',wire:'{}',round:3},()=>1,'sha','guest',mode);
  assert.equal(row('small').stage,'permissionCold');
  assert.equal(row('large').stage,'permissionCold');
  assert.equal(row('quick').stage,'permission');
  const cap=mode=>metricRows('fixture',[row(mode)],[]).find(m=>m.key.endsWith('/oauthReads')).limit;
  assert.equal(cap('small'),null);
  assert.equal(cap('quick'),1);
});
test('host watchdog terminates a silent worker with status 67',async()=>{
  let stopped=false;
  await assert.rejects(driver.watchdog(()=>new Promise(()=>{}),5,()=>{stopped=true}),{code:67});
  assert.ok(stopped);
});
test('each continuation gets only the remaining deadline',async()=>{
  const page=(name,nextCursor)=>({status:200,wire:JSON.stringify({result:{tools:[{name}],nextCursor}})});
  await walkCatalogs([page('one','next')],(_,cursor,left)=>{
    assert.equal(left,75);return page('two');
  },100,()=>25);
  await assert.rejects(walkCatalogs([page('one','next')],()=>page('two'),100,()=>101),{code:'BENCH_TIMEOUT'});
});
test('every timed series gets four fresh bounded blocks with host elapsed evidence',async()=>{
  for(const profile of ['legacy','contributed','unrelated','gateway','gatewayOAuth']){
    let now=0;
    const primes=[];
    await driver.timedSeries(async(first,block)=>{primes.push(block);now+=20},async(c,block,start)=>{
      assert.equal(block,primes.length);
      assert.ok(now-start<300000);
      now+=1300;
    },()=>now);
    assert.deepEqual(primes,[1,2,3,4],profile);
  }
});
