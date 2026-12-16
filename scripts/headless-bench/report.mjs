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
  const expected = 9 + tools.length * (full ? 1201 : 1);
  if (!end?.complete || rows.length !== expected) failures.add('incomplete');
  const writes = info.role === 'guest' ? 0 : full ? 1201 : 1;
  if (end?.writes !== writes) failures.add('unverified writes');
  for (const row of rows) {
    for (const f of row.failures) failures.add(row.name + '/' + f);
    if (row.timedOut) failures.add('timeout');
    if (!row.statements || !row.reads) failures.add('missing database measurements');
    if (!['personal', 'employee'].includes(row.profile) && row.stage !== 'cold' && row.oauthReads !== 1) failures.add('OAuth query count');
    if (row.name === 'task_get' && (row.taskReads < 1 || row.taskReads > 2)) failures.add('point query count');
  }
  const catalogs = rows.filter(row => row.stage === 'catalog');
  for (const profile of ['legacy', 'read', 'group', 'personal', 'employee']) {
    if (!catalogs.some(row => row.profile === profile)) failures.add('missing catalog ' + profile);
  }
  const pages = rows.filter(row => row.stage === 'growth');
  if (growth(pages.map(row => row.reads)) || pages.some((row, i) =>
    row.returned !== [1, 20, 50][i] || row.returned !== row.request.params.arguments.limit)) {
    failures.add('list query count or cardinality');
  }
  const timing = [];
  for (const name of tools) {
    if (!rows.some(row => row.stage === 'warmup' && row.name === name)) failures.add('missing ' + name);
    if (!full) continue;
    for (const concurrency of [1, 4]) {
      const series = samples => [1, 2, 3].map(round => samples.filter(row => row.name === name &&
        row.stage === 'warm' && row.concurrency === concurrency && row.round === round));
      const runs = series(rows);
      const result = evaluate(runs, runs[0][0]?.kind, info.mode, baseline && series(baseline));
      timing.push({ name, concurrency, ...result });
      for (const failure of result.failures) failures.add(name + '/' + concurrency + '/' + failure);
    }
  }
  return { ...info, writes: end?.writes, samples: rows.length, catalogs, timing, failures: [...failures] };
}
