import { isDeepStrictEqual } from 'node:util';
import { inspect } from './gates.mjs';
import { checkNames, comparable, validateResult, denial, moduleRead, privateRead } from './verify.mjs';

const originalBase = '85688a3d3f346ad289042f5b5c48a3d624ae82b7';

// Subtract only the cost difference of verified volatile values. Both
// comparison copies compact the inner text, leaving all original encoding
// overhead (including escapes and spacing at either level) in the sample.
function encoded(wire,normalized,count) {
  const raw=JSON.parse(wire);
  const originalModel=JSON.stringify(raw.result);
  const item=raw.result.content[0];
  item.text=JSON.stringify(JSON.parse(item.text));
  const before=JSON.stringify(raw);
  const after=JSON.stringify({...raw,result:normalized});
  return {
    logicalBytes:Buffer.byteLength(wire)-Buffer.byteLength(before)+Buffer.byteLength(after),
    logicalTokens:count(wire)-count(before)+count(after),
    modelTokens:count(originalModel)-count(JSON.stringify(raw.result))+count(JSON.stringify(normalized)),
  };
}

export function analyzeRow(sample, ids, count, sha) {
  const { stage, name, kind, profile, concurrency, round, request, pages } = sample;
  const catalog = name === 'tools/list';
  const args = { ...request.params?.arguments };
  delete args.idempotency_key;
  const row = { stage, name, kind, profile, concurrency, round, ok:true, timedOut:false, failures:[],
    request: catalog ? { jsonrpc:'2.0',id:1,method:'tools/list',params:{} } :
      { jsonrpc:'2.0',id:1,method:'tools/call',params:{name,arguments:args} },
    pages:[], serverTimingMs:[], bytes:0, tokens:0 };
  if (stage==='warm' || stage==='blockPrime' || stage==='reprime') {
    row.block=sample.block;
    row.primeMs=sample.primeMs;
    row.blockElapsedMs=sample.blockElapsedMs;
    if (stage==='blockPrime') row.series=sample.series;
  }
  const tools = [], extensions = [], names = [], cursors = new Set();
  const fail = reason => { row.ok = false; row.failures.push(reason); };
  if (request.id !== 1 || request.jsonrpc !== '2.0' || request.method !== row.request.method ||
      (!catalog && (request.params?.name !== name || pages.length !== 1)) || !pages.length) fail('request');
  for (const [i,page] of pages.entries()) {
    const metrics = inspect(page.wire, page.status, kind, count, catalog);
    row.pages.push({ bytes:metrics.bytes, tokens:metrics.tokens, status:page.status,oauthReads:page.oauthReads });
    row.maxAuthReads = Math.max(row.maxAuthReads ?? 0,page.oauthReads);
    if (!Number.isInteger(page.oauthReads) || page.oauthReads < 1) fail('missing authentication reads');
    row.maxBytes = metrics.maxBytes;
    row.maxTokens = metrics.maxTokens;
    row.bytes += metrics.bytes;
    row.tokens += metrics.tokens;
    if (page.authCalls !== 1) fail('authentication boundary');
    for (const key of ['setupStatements','ms','poolMs','lockStatementMs','rows','reads','statements','oauthReads','authWrites','taskReads']) {
      if (!Number.isFinite(page[key]) || page[key] < 0 || (key === 'ms' && !page[key])) fail('measurement');
      row[key] = (row[key] ?? 0) + page[key];
    }
    row.serverTimingMs.push(...page.serverTimingMs ?? []);
    if (page.timedOut !== false) { row.timedOut = true; fail('timeout'); }
    if (!metrics.ok) { fail('rpc'); continue; }
    const {result,...envelope} = JSON.parse(page.wire);
    if (catalog) {
      const {nextCursor:cursor,tools:items,...extra} = result;
      tools.push(...items);
      for (const key of ['jsonrpc','id']) delete envelope[key];
      if (Object.keys(extra).length || Object.keys(envelope).length) extensions.push({extra,envelope});
      if (i === pages.length - 1 ? cursor !== undefined :
        !cursor || typeof cursor !== 'string' || cursors.has(cursor)) fail('cursor');
      cursors.add(cursor);
      names.push(...result.tools.map(tool => tool.name));
      row.pages[i].count = result.tools.length;
    } else if (!validateResult(request, result, ids)) fail('fixture result');
    else {
      row.logicalTokens=count(page.wire);
      row.modelTokens=metrics.tokens;
      if (name === 'list_my_tasks') row.returned = args.limit;
      if (['task_create','attention_digest'].includes(name)) {
        const number = ids.firstWrite + Number(args.title?.split(' ')[1]) - 1;
        const normalized = comparable(name,result,number);
        Object.assign(row,encoded(page.wire,normalized,count));
      }
    }
  }
  if (catalog) {
    row.toolCount = names.length;
    const logical = JSON.stringify({jsonrpc:'2.0',id:1,result:{tools:tools.sort((a,b)=>a.name.localeCompare(b.name))},
      ...(extensions.length ? {extensions} : {})});
    row.logicalBytes = Buffer.byteLength(logical);
    row.logicalTokens = count(logical);
    try { checkNames(profile, ids.role, names, sha); } catch { fail('catalog permissions or coverage'); }
  }
  if (['gateway','gatewayOAuth'].includes(profile)) row.credential='historical employee';
  if (stage==='warm' && sample.observedBatchMs===undefined) fail('host timing');
  if (sample.observedBatchMs!==undefined) {
    row.observedBatchMs=sample.observedBatchMs;
    row.routeMs=row.ms;
    row.ms=sample.observedMs;
    if (!Number.isFinite(row.ms) || row.ms<=0 || row.routeMs>row.ms+1) fail('host timing');
    if (!Number.isFinite(row.observedBatchMs) || row.observedBatchMs<=0 || row.ms>row.observedBatchMs+1) fail('host timing');
  }
  if (['lookupCold','reprime'].includes(stage)) {
    row.population=({member:2,guest:10,admin:50})[ids.role];
    if (sha===originalBase && !(sample.batchComparisons?.gateway>0)) fail('missing cold lookup');
  }
  if (sample.batchComparisons) {
    const {gateway,prefix} = sample.batchComparisons;
    if (![gateway,prefix].every(n=>Number.isSafeInteger(n) && n>=0)) fail('invalid comparison counters');
    row.batchComparisons = {gateway,prefix};
  }
  if (row.maxBytes && row.pages.some(p=>p.bytes > row.maxBytes)) row.failures.push('bytes');
  if (row.pages.some(p=>p.tokens > row.maxTokens)) {
    row.failures.push('tokens');
  }
  return row;
}

export function probe({probe:name,wire,status,kind},count) {
  const denied = kind === 'denied';
  const metrics = inspect(wire,status,denied ? 'point' : kind,count,true);
  const {bytes,tokens,maxTokens,maxBytes} = metrics;
  return { name,status,bytes,tokens,maxTokens,maxBytes,
    valid:metrics.ok !== denied,overBudget:tokens > maxTokens || Boolean(maxBytes && bytes > maxBytes) };
}


// The raw cap applies before replacing verified fixture identifiers for comparisons.
export function permissionRow(sample,count,sha,role,mode) {
  const {probe:name,wire,status,kind} = sample;
  if (name === 'privateCatalog') {
    const row = analyzeRow({stage:'permissionCold',profile:'private',kind:'legacy',name:'tools/list',
      concurrency:1,request:{jsonrpc:'2.0',id:1,method:'tools/list',params:{}},pages:sample.pages},
      {role:'owner'},count,sha);
    return {...row,probe:name,valid:row.ok,overBudget:row.failures.some(f=>['tokens','bytes'].includes(f))};
  }
  const profile = {hidden:'legacy',write:'read',module:role==='guest'?'moduleViewer':'legacy',
    privateRead:'private',other:'privateOther',gatewayMiss:'gatewayMiss'}[name];
  const cold = (name==='write' && ['small','large'].includes(mode) && sample.round===3) ||
    ['moduleViewer','privateOther','gatewayMiss'].includes(profile);
  const row = {...probe(sample,count),probe:name,stage:cold?'permissionCold':'permission',profile,concurrency:1};
  for (const key of ['oauthReads','reads','statements','authWrites','taskReads']) {
    row[key] = sample[key];
    if (!Number.isSafeInteger(row[key]) || row[key]<0) row.valid=false;
  }
  if (sample.authCalls!==1 || sample.timedOut!==false || !Number.isFinite(sample.ms) || !(sample.ms>0) ||
      !row.oauthReads || row.reads!==row.oauthReads+row.taskReads || row.reads>row.statements) row.valid=false;
  try {
    const rpc = JSON.parse(wire);
    if (name==='gatewayMiss') {
      row.round=sample.round;
      row.ms=sample.ms;
      row.observedBatchMs=sample.observedBatchMs;
      row.compared=sample.compared;
      row.population=sample.population;
      if (status!==401 || sample.population!==({member:2,guest:10,admin:50})[role] ||
          (sha===originalBase && row.compared!==row.population) ||
          !Number.isInteger(row.compared) || row.compared<0 || row.compared>row.population ||
          !isDeepStrictEqual(rpc,{jsonrpc:'2.0',id:1,error:{code:-32001,message:'Invalid bearer token',
            data:{status:401,code:'unauthorized'}}})) row.valid=false;
    } else if ((name==='module' && role!=='guest') || name==='privateRead') {
      if (kind!=='point') row.valid=false;
      const item=rpc.result.content[0];
      const value=JSON.parse(item.text);
      if (name==='privateRead') {
        if (typeof sample.grantId!=='string' || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(sample.grantId)) {
          throw Error('Unexpected grant');
        }
        privateRead(rpc,sample.grantId);
      }
      else {
        moduleRead(rpc,sample.web);
        if (value.data?.name!=='Sample vendor' || value.resource_id!=='module_record:'+value.id) row.valid=false;
      }
      for (const key of ['created_at','updated_at','expires_at']) {
        if (!(key in value) || value[key]===null) continue;
        if (typeof value[key]!=='string' || new Date(value[key]).toISOString()!==value[key]) throw Error('Timestamp');
        value[key]='2026-12-16T00:00:00.000Z';
      }
      for (const key of ['id','grant_id','installation_id','resource_id']) {
        if (key in value) value[key]=value[key].replace(/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/gi,
          '19511a83-34b7-495b-84eb-ad77b902b33a');
      }
      item.text=JSON.stringify(value);
      if (rpc.result.structuredContent) rpc.result.structuredContent=value;
      Object.assign(row,encoded(wire,rpc.result,count));
    } else {
      const reason={hidden:'task_get: task not found',write:'write:tasks',
        module:JSON.stringify({error:'App not found',code:'MODULE_NOT_FOUND'}),
        other:'Private App context is unavailable for this credential.'}[name];
      if (!reason || kind!=='denied') row.valid=false;
      denial(status,rpc,reason);
    }
  } catch { row.valid=false; }
  return row;
}
