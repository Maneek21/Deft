import { evaluate, growth } from './gates.mjs';

function fixtureData(value) {
  if (Array.isArray(value)) return value.map(fixtureData);
  if (value && typeof value === 'object') {
    const allowed = ['task', 'title', 'number', 'status', 'data', 'items', 'results', 'priority', 'type', 'task_key'];
    return Object.fromEntries(Object.entries(value).filter(([key]) => allowed.includes(key))
      .map(([key, v]) => [key, fixtureData(v)]));
  }
  if (typeof value === 'number' || /^(Parcel \d+|Shipment \d+|ORD-\d+|todo|ok|p[0-3]|task|message)$/.test(value)) return value;
  return null;
}

export function project(wire) {
  let rpc;
  try { rpc = JSON.parse(wire); } catch { return null; }
  if (rpc?.error) return { error: { code: Number(rpc.error.code) } };
  const result = rpc?.result;
  if (!result) return null;
  const safe = { isError: Boolean(result.isError) };
  if (Array.isArray(result.tools)) {
    safe.tools = result.tools.map(t => ({ name: /^[a-z][a-z0-9_]{0,63}$/.test(t?.name) ? t.name : null,
      objectSchema: t?.inputSchema?.type === 'object' }));
  }
  if (Array.isArray(result.content)) safe.content = result.content.map(item => {
    try { return { type: 'text', data: fixtureData(JSON.parse(item.text)) }; } catch { return null; }
  });
  if (result.structuredContent) safe.structuredContent = fixtureData(result.structuredContent);
  return { jsonrpc: '2.0', id: Number(rpc.id), result: safe };
}

export function summarize(info, rows, end, baseline) {
  const failures = new Set();
  const tools = ['tools/list', 'task_get', 'list_my_tasks', 'search', 'attention_digest'];
  if (info.role !== 'guest') tools.push('document_get', 'task_create');
  const full = info.mode !== 'quick';
  const required = ['hiddenTaskDenied','readOnlyWriteDenied','moduleParity'];
  required.push('privateRead','unrelatedCredentialDenied');
  if (required.some(key => end?.checks?.[key] !== true)) failures.add('unverified permissions');
  if (rows.filter(row => row.stage === 'cold' && row.name === 'tools/list' && row.profile === 'legacy').length !== 1) failures.add('missing cold request');
  const pairs = tools.map(name=>[name,'legacy']);
  if (full) pairs.push(['tools/list','contributed'],['tools/list','unrelated'],['tools/list','gateway'],['tools/list','gatewayOAuth']);
  for (const profile of ['gateway','gatewayOAuth']) {
    const historical = rows.filter(row=>row.profile === profile);
    const lookups = historical.filter(row=>row.stage.startsWith('lookup'));
    const batches = historical.filter(row=>row.batchComparisons);
    const rounds = full ? 3 : 1;
    if (batches.length !== rounds * (full ? 256 : 2) ||
        historical.some(row=>row.concurrency===1 && !row.batchComparisons)) {
      failures.add('missing historical comparison counters');
    }
    for (let round=1;round<=rounds;round++) {
      if (historical.filter(row=>row.round===round && row.stage==='reprime').length!==(full?3:0)) failures.add('missing historical refresh');
    }
    if (lookups.length !== 2*rounds || lookups.some((row,i)=>row.name !== 'tools/list' || row.round!==Math.floor(i/2)+1 ||
        row.stage !== ['lookupCold','lookupWarm'][i%2])) failures.add('missing gateway lookup');
  }
  if (full && rows.filter(row=>row.stage==='permissionPrime' && row.round===3 &&
      row.profile==='legacy' && row.name==='tools/list').length!==1) failures.add('missing permission setup');
  const expected = (full ? 42+12*(pairs.length-2) : 15) + pairs.length * (full ? 1203 : 1);
  if (!end?.complete || rows.length !== expected) failures.add('incomplete');
  const writes = info.role === 'guest' ? 0 : full ? 1203 : 1;
  if (end?.writes !== writes) failures.add('unverified writes');
  for (const row of rows) {
    for (const f of row.failures) failures.add(row.name + '/' + f);
    if (row.timedOut) failures.add('timeout');
    if (!row.statements || !row.reads) failures.add('missing database measurements');
    const oauth = ['read','group','legacy'].includes(row.profile);
    const historical = ['gateway','gatewayOAuth'].includes(row.profile);
    if (row.reads > row.statements || (!row.oauthReads && (oauth || historical)) ||
        row.name === 'task_get' && !row.taskReads) failures.add('incomplete query accounting');
    if (oauth && !['cold','lookupCold','permissionCold'].includes(row.stage) && (row.maxAuthReads ?? row.oauthReads) !== 1) failures.add('OAuth query count');
    if (row.name === 'task_get' && (row.taskReads < 1 || row.taskReads > 2)) failures.add('point query count');
  }
  const catalogs = rows.filter(row => row.stage === 'catalog');
  for (const profile of ['legacy', 'read', 'group', 'personal', 'employee', 'unrelated','contributed']) {
    if (!catalogs.some(row => row.profile === profile)) failures.add('missing catalog ' + profile);
  }
  const pages = rows.filter(row => row.stage === 'growth');
  if (growth(pages.map(row => row.reads)) || growth(pages.map(row => row.statements)) || pages.some((row, i) =>
    row.returned !== [1, 20, 50][i] || row.returned !== row.request.params.arguments.limit)) {
    failures.add('list query count or cardinality');
  }
  const timing = [];
  for (const [name,profile] of pairs) {
    for (const round of full ? [1,2,3] : [1]) {
      if (full && !['gateway','gatewayOAuth'].includes(profile)) {
        const setup=rows.filter(row=>row.stage==='blockPrime' && row.round===round &&
          row.profile===profile && row.series===name && row.name==='tools/list');
        if (setup.length!==4 || setup.some((row,i)=>row.block!==i+1)) failures.add('missing credential setup');
      }
      if (rows.filter(row => row.stage === 'warmup' && row.name === name && row.profile === profile && row.round === round).length !== 1) failures.add('missing ' + name);
    }
    if (!full) continue;
    for (const concurrency of [1, 4]) {
      const series = samples => [1, 2, 3].map(round => samples.filter(row => row.name === name && row.profile === profile &&
        row.stage === 'warm' && row.concurrency === concurrency && row.round === round));
      const runs = series(rows);
      for (const run of runs) if (run.some((row,i)=>row.block!==(concurrency===1?1:3)+Math.floor(i/100) ||
          !Number.isFinite(row.primeMs) || row.primeMs<=0 || row.primeMs>row.blockElapsedMs ||
          !Number.isFinite(row.blockElapsedMs) || row.blockElapsedMs<=0 || row.blockElapsedMs>=300000)) {
        failures.add('invalid credential window');
      }
      const result = evaluate(runs, runs[0][0]?.kind, info.mode, baseline && series(baseline));
      const routes=sets=>sets.map(run=>run.map(row=>({...row,ms:row.routeMs})));
      const route=evaluate(routes(runs),runs[0][0]?.kind,info.mode,baseline && routes(series(baseline)));
      timing.push({ name, profile, concurrency, ...result,routeStats:route.stats });
      for (const failure of route.failures) failures.add(name + '/route/' + concurrency + '/' + failure);
      for (const failure of result.failures) failures.add(name + '/' + concurrency + '/' + failure);
    }
  }
  const invalid = [];
  for (const f of failures) {
    if (f === 'OAuth query count' || f === 'point query count' || /\/(bytes|tokens|p50|p95)$/.test(f)) continue;
    invalid.push(f);
  }
  const errors = rows.filter(r => !r.ok).length;
  const timeouts = rows.filter(r => r.timedOut).length;
  if (errors || timeouts) invalid.push('request failures');
  const totals = {};
  for (const field of ['rows','setupStatements','statements','poolMs','lockStatementMs','authWrites']) {
    totals[field] = rows.reduce((sum,r) => sum + (r[field] ?? 0), 0);
  }
  totals.serverTimingValues = rows.reduce((n,r) => n + (r.serverTimingMs?.length ?? 0), 0);
  return { ...info, writes: end?.writes, samples: rows.length, catalogs, timing, failures: [...failures],
    invalid, errors, timeouts, totals, cold: rows.find(r => r.stage === 'cold'), checks:end?.checks };
}
