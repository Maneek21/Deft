import { inspect } from './gates.mjs';
import { checkNames, validateResult } from './verify.mjs';

export function analyzeRow(sample, ids, count) {
  const { stage, name, kind, profile, concurrency, round, request, pages } = sample;
  const catalog = name === 'tools/list';
  const args = { ...request.params?.arguments };
  delete args.idempotency_key;
  const row = { stage, name, kind, profile, concurrency, round, ok:true, timedOut:false, failures:[],
    request: catalog ? { jsonrpc:'2.0',id:1,method:'tools/list',params:{} } :
      { jsonrpc:'2.0',id:1,method:'tools/call',params:{name,arguments:args} },
    pages:[], serverTimingMs:[], bytes:0, tokens:0 };
  const names = [], cursors = new Set();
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
    for (const key of ['ms','poolMs','lockStatementMs','rows','reads','statements','oauthReads','authWrites','taskReads']) {
      if (!Number.isFinite(page[key]) || page[key] < 0 || (key === 'ms' && !page[key])) fail('measurement');
      row[key] = (row[key] ?? 0) + page[key];
    }
    row.serverTimingMs.push(...page.serverTimingMs ?? []);
    if (page.timedOut !== false) { row.timedOut = true; fail('timeout'); }
    if (!metrics.ok) { fail('rpc'); continue; }
    const result = JSON.parse(page.wire).result;
    if (catalog) {
      const cursor = result.nextCursor;
      if (i === pages.length - 1 ? cursor !== undefined :
        !cursor || typeof cursor !== 'string' || cursors.has(cursor)) fail('cursor');
      cursors.add(cursor);
      names.push(...result.tools.map(tool => tool.name));
      row.pages[i].count = result.tools.length;
    } else if (!validateResult(request, result, ids)) fail('fixture result');
    else if (name === 'list_my_tasks') row.returned = args.limit;
  }
  if (catalog) {
    row.toolCount = names.length;
    try { checkNames(profile, ids.role, names); } catch { fail('catalog permissions or coverage'); }
  }
  if (row.maxBytes && row.bytes > row.maxBytes) row.failures.push('bytes');
  if (row.tokens > row.maxTokens) row.failures.push('tokens');
  return row;
}
