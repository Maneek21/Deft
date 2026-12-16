import test from 'node:test';
import assert from 'node:assert/strict';
import * as driver from '../../../../scripts/headless-bench/driver.mjs';
import * as database from '../../../../scripts/headless-bench/database.mjs';
import {quota} from './quota.mjs';
import {analyzeRow} from '../../../../scripts/headless-bench/analysis.mjs';
import {metricRows,compare} from '../../../../scripts/headless-bench/pair.mjs';

test('correct the hosted 14000/200000 rounding only on the named worker and read back the exact ratio',()=>{
  const id='a'.repeat(64),group='/system.slice/docker-'+id+'.scope';
  let raw='14000 200000';
  const writes=[];
  const provision=(path=group,write=(file,value)=>{writes.push(file);raw=value})=>
    driver.workerQuota('small',id,'0::'+path,()=>raw,write);
  assert.equal(quota('small',()=>raw).valid,false);
  for (const path of ['/','/system.slice',group+'/child',group.replace(id,'b'.repeat(64))]) {
    assert.throws(()=>provision(path));
  }
  assert.deepEqual(writes,[]);
  assert.throws(()=>provision(group,()=>{}));
  const verify=provision();
  assert.deepEqual(writes,['/sys/fs/cgroup'+group+'/cpu.max']);
  assert.equal(quota('small',()=>raw).valid,true);
  verify();
  raw='14000 200000';
  assert.throws(verify);
  for(const value of ['max 200000','10000 200000','12500 100000']) {
    raw=value;
    assert.throws(()=>provision());
  }
  raw='50000 200000';
  driver.workerQuota('large',id,'0::'+group,()=>raw,()=>assert.fail())();
});

test('snapshot failures and count mismatches expose only numeric diagnostics',()=>{
  const safe=database.diagnostic(3,12,{statements:9,reads:7,sql:'omit'},{calls:10,reads:8,private:'omit'});
  assert.deepEqual(safe,[3,12,9,7,10,8]);
  assert.deepEqual(database.diagnostic(1,0,null,new Error('omit')),[1,0,-1,-1,-1,-1]);
});

function digest(stamp,spaces=0) {
  const message={id:'m',user_id:'o',space_id:'s'};
  const data={generated_at:stamp,workspace:{user:{id:'u'},org:{id:'org'}},assigned_tasks:[{id:'t'}],
    unread_messages:[message],mentions:[message]};
  const text=JSON.stringify(data)+' '.repeat(spaces);
  const wire=JSON.stringify({jsonrpc:'2.0',id:1,result:{content:[{type:'text',text}]}});
  const page={wire,status:200,authCalls:1,oauthReads:1,reads:1,taskReads:0,authWrites:0,statements:1,rows:1,
    setupStatements:0,poolMs:0,lockStatementMs:0,timedOut:false,ms:1};
  const count=s=>2100+s.length+Number(s.includes('01.000Z'));
  const row=analyzeRow({stage:'warmup',kind:'search',profile:'legacy',name:'attention_digest',concurrency:1,
    request:{jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'attention_digest',arguments:{limit:1}}},pages:[page]},
    {user_id:'u',org_id:'org',task_id:'t',assigned:['t'],messages:['m'],owner:'o',space_id:'s'},count);
  assert.ok(row.ok);
  return row;
}
const proof=row=>({fixture:'member',schema:'s',invalid:[],metrics:metricRows('member',[row],[])});
test('volatile over-budget digest retains a single miss without a false delta',()=>{
  const a=digest('2026-12-16T00:00:00.000Z'),b=digest('2026-12-16T00:00:01.000Z');
  assert.notEqual(a.tokens,b.tokens);
  const result=compare(proof(a),proof(b),[],[],'bench');
  assert.equal(result.historical.length,1);
  assert.equal(result.absolute.length,1);
  assert.deepEqual(result.deltas,[]);
  assert.deepEqual(compare(proof(a),proof(b),result.historical,result.historical,'bench').failures,[]);
  const padded=digest('2026-12-16T00:00:01.000Z',4);
  assert.ok(padded.modelTokens>b.modelTokens);
  for(const key of ['tokens','wireTokens','bytes']) assert.ok(compare(proof(a),proof(padded),[],[],'bench')
    .failures.some(f=>f.startsWith('Regression ') && f.endsWith('/'+key)));
});
test('a new raw breach fails even if the normalized count does not change',()=>{
  const a={...digest('2026-12-16T00:00:00.000Z'),tokens:2000,modelTokens:1999};
  const b={...a,tokens:2001};
  const result=compare(proof(a),proof(b),[],[],'bench');
  assert.ok(result.failures.some(f=>f.startsWith('Regression ')));
  assert.equal(result.absolute.length,1);
  const inventory=compare(proof(b),proof(b),[],[],'bench').historical;
  assert.equal(inventory.length,1);
  assert.ok(compare(proof(b),proof(b),inventory,[],'digest').failures.length);
});

test('raw-only misses retain the measured maximum and freeze the comparable count',()=>{
  const a={...digest('2026-12-16T00:00:00.000Z'),tokens:2002,modelTokens:1999};
  const b={...a,tokens:2003};
  const result=compare(proof(a),proof(b),[],[],'bench');
  assert.deepEqual(result.deltas,[]);
  assert.equal(result.historical[0].rawMax,2002);
  assert.equal(result.historical[0].value,1999);
  assert.equal(result.absolute[0].headRawMax,2003);
  assert.deepEqual(compare(proof(a),proof(b),result.historical,result.historical,'bench').failures,[]);
});
