import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';

import {provision} from './worker-quota.mjs';
export {workerQuota} from './worker-quota.mjs';
import { diagnostic,seriesKey,snapshot,verifyDatabase } from './database.mjs';
export {verifyDatabase};

export async function watchdog(work,ms,stop,now=()=>performance.now()) {
  const start=now();
  function timeout() {
    stop();
    return Object.assign(Error('Timeout'),{code:67});
  }
  let timer;
  try {
    const result=await Promise.race([new Promise((_,reject)=>{
      timer=setTimeout(()=>reject(timeout()),ms);
    }),work()]);
    // Synchronous final payload parsing can finish before a due timer runs.
    if (now()-start>=ms) throw timeout();
    return result;
  } finally { clearTimeout(timer); }
}

export async function timedSeries(prime,timed,now=()=>performance.now(),afterBlock=()=>{}) {
  for (const concurrency of [1,4]) for (let offset=0;offset<200;offset+=100) {
    // Start before the cold lookup. The actual cache insertion can only be later.
    const start=now();
    const block=(concurrency===1?1:3)+offset/100;
    await prime(block===1,block);
    const primeMs=now()-start;
    for (let n=0;n<100;n+=concurrency) {
      if (now()-start>=285000) throw Error('Credential expiry');
      await timed(concurrency,block,start,primeMs);
      if (now()-start>=300000) throw Error('Credential expiry');
    }
    afterBlock();
  }
}

const profiles = {
  member:{apps:0,gateways:2,tasks:50,messages:50,history:0},
  guest:{apps:10,gateways:10,tasks:2000,messages:10000,history:100000},
  admin:{apps:50,gateways:50,tasks:2000,messages:10000,history:100000},
};

// A full scan may verify 50 cost-10 hashes on 1/16 CPU. Setup is never a timed sample.
export const deadline = stage => ['miss','lookupCold','reprime'].includes(stage) ? 240000 : 15000;

// Observe the complete batch from outside the container. The route timer excludes IPC.
export function observeBatch({pages,comparisons},size,elapsed) {
  if (!Array.isArray(pages) || pages.length!==size || !Number.isFinite(elapsed) || elapsed<=0 ||
      ![comparisons?.prefix,comparisons?.gateway].every(n=>Number.isSafeInteger(n) && n>=0)) throw Error('Batch');
  for (const group of pages) {
    if (Array.isArray(group) && group.some(p=>p.timedOut)) throw Error('Timeout');
    if (!Array.isArray(group) || !group.length || group.length>128 ||
        group.some(p=>typeof p.wire!=='string' || p.authCalls!==1 || !Number.isFinite(p.ms) || p.ms<=0) ||
        group.reduce((n,p)=>n+p.ms,0)>elapsed+1) throw Error('Measurement');
  }
  return {pages,comparisons,elapsed};
}

let code=64;
export {code as exitStatus};
export async function drive(argv=process.argv.slice(2),launch=spawn,observe=snapshot,configure=provision) {
  code=64;
  const [dir,mode,role,index,...args]=argv;
  const round=Number(index);
  const ids=JSON.parse(readFileSync(dir+'/fixture.json','utf8'));
  const child=launch('docker',args,{stdio:['pipe','pipe','ignore']});
  const exited=once(child,'close');
  child.stdin.on('error',()=>{});
  const messages=createInterface({input:child.stdout,crlfDelay:Infinity})[Symbol.asyncIterator]();
  async function next() {
    for (;;) {
      const {value,done}=await messages.next();
      if (done) throw Error('Worker exited');
      if (!value.startsWith('@bench ')) continue;
      const data=JSON.parse(value.slice(7));
      if (Number.isInteger(data.failure) && data.failure>=51 && data.failure<=71) {
        code=data.failure;
        throw Error('Worker failed');
      }
      return data;
    }
  }
  const stop=()=>{ code=67; child.kill(); };
  const names=['hidden','write','module','privateCatalog','privateRead','other'];
  let sequence=0;
  function call(op,profile,requests,stage) {
    const limit=op==='permissions'?240000:op==='finish'?60000:deadline(stage);
    return watchdog(()=>exchange(op,profile,requests,stage),limit,stop);
  }
  async function exchange(op,profile,requests,stage) {
    const id=++sequence;
    const start=performance.now();
    const prepare=stage==='blockPrime' || stage==='permissionPrime';
    if (prepare) reported.statements++; // one independent fixture update before the RPC
    child.stdin.write(JSON.stringify({id,op,profile,requests,prepare,reset:prepare || stage==='reprime',deadline:deadline(stage)})+'\n');
    if (op==='permissions') {
      for (const probe of names) for (const edge of ['start','end']) {
        const part=await next();
        if (part.id!==id || part.probe!==probe || part.edge!==edge) throw Error('Missing permission boundary');
        checkpoint(edge==='start'?'control/'+probe:'probe/'+probe,null);
        child.stdin.write(JSON.stringify({id,probe,edge})+'\n');
      }
    }
    const observed=[];
    for (let n=0;n<(requests?.length ?? 0);n++) {
      const part=await next();
      const i=part.index;
      if (part.id!==id || !Number.isInteger(i) || i<0 || i>=requests.length || observed[i]!==undefined ||
          Object.keys(part).length!==2) throw Error('Unexpected response');
      observed[i]=performance.now()-start;
      if (observed[i]>=deadline(stage)) { code=67; throw Error('Timeout'); }
    }
    const reply=await next();
    const elapsed=performance.now()-start;
    if (reply.id!==id) throw Error('Unexpected reply');
    if (op!=='batch') return reply;
    try {
      const result=observeBatch(reply,requests.length,elapsed);
      const {pages}=result;
      for (const p of pages.flat()) {
        reported.statements+=p.statements;
        reported.reads+=p.reads;
      }
      return {...result,observed};
    }
    catch (error) {
      if (error.message==='Timeout') code=67;
      throw error;
    }
  }
  let cpu=null,verifyQuota=()=>{};
  if (mode!=='quick') {
    code=55;
    if ((await watchdog(next,60000,stop)).waiting!==true) throw Error('Worker startup');
    verifyQuota=configure(mode,dir+'/worker-'+round+'.cid');
    child.stdin.write('ready\n');
    const data=(await watchdog(next,240000,stop)).cpu;
    const {version,quota,period}=data;
    cpu={version,quota,period};
    writeFileSync(dir+'/cpu-'+round+'.json',JSON.stringify(cpu));
    if (version!==2 || period!==200000 || quota*(mode==='small'?16:4)!==period) throw Error('Quota');
  }
  code=64;
  if ((await watchdog(next,240000,stop)).ready!==true) throw Error('Missing worker');
  const reported={statements:0,reads:0},writes=[],database=[];
  function databaseFailure(phase,counts,actual,error) {
    code=71;
    writeFileSync(dir+'/database-'+round+'.json',JSON.stringify(diagnostic(phase,database.length,counts,actual)));
    throw error;
  }
  function capture() {
    try { return observe(ids); }
    catch (error) { databaseFailure(1,null,null,error); }
  }
  let before=capture();
  function checkpoint(key,counts=reported) {
    const previous=code;
    if (key!=='control/finish') {
      code=55;
      verifyQuota();
    }
    code=71;
    const after=capture();
    try { database.push({key,...verifyDatabase(before,after,counts,writes)}); }
    catch (error) {
      const actual={calls:after.calls-before.calls,reads:after.reads-before.reads};
      databaseFailure(2,counts,actual,error);
    }
    before=after;
    reported.statements=reported.reads=writes.length=0;
    code=previous;
  }
  code=65;
  const save = row => {
    const previous=code;
    code=66;
    appendFileSync(dir+'/samples.ndjson',JSON.stringify(row)+'\n',{mode:0o600});
    code=previous;
  };
  if (round === 1) save({ role, size: profiles[role], mode, cpu,
    boundary:'Host dispatch through each completion signal, plus Hono route through body. Database outside CPU quota.' });
  const startSerial = (round - 1) * 401;
  let serial = startSerial;
  const catalog = (profile = 'legacy') => ({ name: 'tools/list', profile,
    kind: profile === 'unrelated' ? 'read' : ['personal','employee','contributed','gateway','gatewayOAuth'].includes(profile) ? 'legacy' : profile });
  const point = { name: 'task_get', kind: 'point', args: () => ({ task_id: ids.task_id }) };
  const list = limit => ({ name: 'list_my_tasks', kind: 'list', args: () => ({ limit }) });
  const search = { name: 'search', kind: 'search', args: () => ({ query: 'Parcel update', limit: 5 }) };
  const write = { name: 'task_create', kind: 'write', args: () => ({
    project_id: ids.project_id, title: 'Shipment ' + ++serial, idempotency_key: 'shipment-' + serial,
  }) };
  const digest = { name: 'attention_digest', kind: 'search', args: () => ({ limit: 5, since:new Date(ids.day-86400000).toISOString() }) };
  const document = { name: 'document_get', kind: 'document', args: () => ({ document_id: ids.document_id }) };
  const critical = [catalog(), point, list(20), search, digest];
  if (role !== 'guest') critical.push(document, write);

  if (mode !== 'quick') critical.push(catalog('unrelated'),catalog('contributed'),catalog('gateway'),catalog('gatewayOAuth'));

  let warmKey;
  async function batch(tool, stage, concurrency = 1, block, start, series, primeMs) {
    const { name, kind, profile = 'legacy' } = tool;
    const requests = Array.from({length:concurrency}, () => ({
      jsonrpc:'2.0', id:1, method:tool.args ? 'tools/call' : 'tools/list',
      params:tool.args ? { name, arguments:tool.args() } : {},
    }));
    const {pages,comparisons,elapsed,observed}=await call('batch',profile,requests,stage);
    for (const [i,group] of pages.entries()) {
      if (name==='task_create') {
        const {id,number}=JSON.parse(JSON.parse(group[0].wire).result.content[0].text);
        writes.push({title:requests[i].params.arguments.title,id,number,valid:true});
      }
      const sample={stage,block,series,primeMs,blockElapsedMs:start===undefined?undefined:performance.now()-start,name,kind,profile,concurrency,round,request:requests[i],pages:group,
        observedMs:observed[i],observedBatchMs:elapsed,batchComparisons:i===0?comparisons:undefined};
      save(sample);
      if (stage==='warm') warmKey=seriesKey(sample);
      else if (i===pages.length-1) checkpoint(seriesKey(sample));
    }
  }
  if (round===1) {
    await batch(catalog(),'cold');
    for (const profile of ['legacy','read','group','personal','contributed','unrelated']) {
      await batch(catalog(profile),'catalog');
    }
    for (const n of [1,20,50]) await batch(list(n),'growth');
  }
  {
    const miss=await call('batch','gatewayMiss',[{jsonrpc:'2.0',id:1,method:'tools/list',params:{}}],'miss');
    save({...miss.pages[0][0],probe:'gatewayMiss',round,observedBatchMs:miss.elapsed,kind:'denied',compared:miss.comparisons.gateway,
      population:profiles[role].gateways});
    checkpoint('probe/gatewayMiss');
  }
  async function lookup(profile) {
    await batch(catalog(profile),'lookupCold');
    await batch(catalog(profile),'lookupWarm');
  }
  if (mode==='quick') for (const profile of ['gateway','gatewayOAuth']) await lookup(profile);
  for (const tool of critical) {
    if (mode==='quick') {
      await batch(tool,'warmup');
      continue;
    }
    await timedSeries(async(first,block)=>{
      if (['gateway','gatewayOAuth'].includes(tool.profile)) {
        if (first) await lookup(tool.profile);
        else await batch(tool,'reprime',1,block);
      } else {
        await batch(catalog(tool.profile),'blockPrime',1,block,performance.now(),tool.name);
      }
      if (first) await batch(tool,'warmup');
    },(concurrency,block,start,primeMs)=>batch(tool,'warm',concurrency,block,start,undefined,primeMs),undefined,()=>checkpoint(warmKey));
  }
  if (round===3) await batch(catalog(),'permissionPrime');
  const last = mode === 'quick' || round === 3;
  let checks;
  if (last) {
    code=68;
    const reply=await call('permissions');
    if (reply.probes.length!==names.length) throw Error('Incomplete permissions');
    for (const [i,p] of reply.probes.entries()) {
      if (p.probe!==names[i] || p.complete) throw Error('Unexpected probe');
      const totals=database.find(d=>d.key==='probe/'+p.probe);
      const pages=p.probe==='privateCatalog'?p.pages:[p];
      const counts={statements:pages.reduce((n,page)=>n+page.statements,0),reads:pages.reduce((n,page)=>n+page.reads,0)};
      if (totals.calls!==counts.statements || totals.reads!==counts.reads) {
        databaseFailure(3,counts,totals,Error('Permission database mismatch'));
      }
      save({...p,round});
    }
    checks=Object.fromEntries(['hiddenTaskDenied','readOnlyWriteDenied','moduleParity','privateRead',
      'unrelatedCredentialDenied'].map(key=>[key,reply.checks[key]===true]));
    checkpoint('control/employee',null);
    code=65;
    await batch(catalog('employee'),'catalog');
  }
  code=69;
  const result=await call('finish');
  child.stdin.end();
  const [status]=await watchdog(()=>exited,15000,stop);
  if (status!==0 || !result.complete) throw Error('Incomplete worker');
  checkpoint('control/finish',null);
  save({database,round});
  if (last) save({complete:true,writes:role==='guest'?0:serial,checks});
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href===import.meta.url) {
  drive().catch(()=>process.exit(code));
}
