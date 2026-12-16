import { inspect } from './gates.mjs';
import { checkNames, comparable, validateResult } from './verify.mjs';

export function analyzeRow(sample, ids, count, sha) {
  const { stage, name, kind, profile, concurrency, round, request, pages } = sample;
  const catalog = name === 'tools/list';
  const args = { ...request.params?.arguments };
  delete args.idempotency_key;
  const row = { stage, name, kind, profile, concurrency, round, ok:true, timedOut:false, failures:[],
    request: catalog ? { jsonrpc:'2.0',id:1,method:'tools/list',params:{} } :
      { jsonrpc:'2.0',id:1,method:'tools/call',params:{name,arguments:args} },
    pages:[], serverTimingMs:[], bytes:0, tokens:0 };
  const tools = [], extensions = [], names = [], cursors = new Set();
  const fail = reason => { row.ok = false; row.failures.push(reason); };
  if (request.id !== 1 || request.jsonrpc !== '2.0' || request.method !== row.request.method ||
      (!catalog && (request.params?.name !== name || pages.length !== 1)) || !pages.length) fail('request');
  for (const [i,page] of pages.entries()) {
    const metrics = inspect(page.wire, page.status, kind, count, catalog);
    row.pages.push({ bytes:metrics.bytes, tokens:metrics.tokens, status:page.status });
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
      if (name === 'list_my_tasks') row.returned = args.limit;
      if (['task_create','attention_digest'].includes(name)) {
        const number = ids.firstWrite + Number(args.title?.split(' ')[1]) - 1;
        const normalized = comparable(name,result,number);
        row.logicalTokens = count(JSON.stringify(normalized));
        row.logicalBytes = Buffer.byteLength(JSON.stringify({...envelope,result:normalized}));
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
  if (row.maxBytes && row.pages.some(p=>p.bytes > row.maxBytes)) row.failures.push('bytes');
  if (row.pages.some(p=>p.tokens > row.maxTokens)) {
    row.failures.push('tokens');
    if (!catalog && row.logicalTokens <= row.maxTokens) fail('raw token limit');
  }
  return row;
}

export function probe({probe:name,wire,status,kind},count) {
  const denied = kind === 'denied';
  const metrics = inspect(wire,status,denied ? 'point' : kind,count,true);
  const {bytes,tokens,maxTokens,maxBytes} = metrics;
  return { name,status,bytes,tokens,maxTokens,maxBytes,
    valid:metrics.ok !== denied && tokens <= maxTokens && (!maxBytes || bytes <= maxBytes) };
}
