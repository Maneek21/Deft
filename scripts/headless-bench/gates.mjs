export const budgets = {
  // small and large p50/p95 in ms, target and maximum tokens
  point: [90, 300, 45, 150, 250, 600],
  list: [140, 450, 70, 240, 700, 1500],
  write: [200, 700, 100, 350, 300, 750],
  search: [300, 1000, 150, 500, 1000, 2000],
  preview: [350, 1200, 175, 600, 600, 1200],
  document: [220, 800, 110, 400, 1500, 3000],
};
const catalogs = { starter: [24, 5000], read: [28, 7000], group: [48, 12000], legacy: [64, 18000] };

export function quantile(values, p) {
  if (!values.length || values.some(x => !Number.isFinite(x) || x < 0)) throw Error('Invalid sample');
  return [...values].sort((a, b) => a - b)[Math.ceil(values.length * p / 100) - 1];
}

export function growth(counts) {
  return counts.length !== 3 || counts.some(n => !Number.isInteger(n) || n < 1)
    || counts[1] > counts[0] || counts[2] > counts[0];
}

export function evaluate(runs, kind, quota, base) {
  const failures = [];
  const complete = sets => sets.length === 3 && sets.every(rows => rows.length === 200 &&
    rows.every(row => row.ok && Number.isFinite(row.ms) && row.ms > 0));
  if (!complete(runs) || (base !== undefined && !complete(base))) return { failures: ['incomplete'] };
  const budget = budgets[catalogs[kind] ? 'list' : kind];
  const stats = {};
  for (const [index, p] of [50, 95, 99].entries()) {
    const name = 'p' + p;
    const times = sets => sets.map(rows => quantile(rows.map(row => row.ms), p));
    const values = times(runs);
    const median = quantile(values, 50);
    const limit = index < 2 ? budget[(quota === 'small' ? 0 : 2) + index] : null;
    stats[name] = { values, median, limit };
    if (limit === null) continue;
    if (median > limit) failures.push(name);
    if (base) {
      const prior = times(base);
      if (median > quantile(prior, 50) * 1.1 ||
          values.filter((v, i) => v > prior[i] * 1.1).length >= 2) failures.push('regression-' + name);
    }
  }
  return { stats, failures };
}

function objectSchema(value) {
  if (value?.type !== 'object') return false;
  const { properties = {}, required = [] } = value;
  return properties !== null && typeof properties === 'object' && !Array.isArray(properties) &&
    Array.isArray(required) && new Set(required).size === required.length &&
    required.every(key => typeof key === 'string' && Object.hasOwn(properties, key));
}

export function inspect(wire, status, kind, count, paged = false) {
  let rpc;
  try { rpc = JSON.parse(wire); } catch { rpc = null; }
  const result = rpc?.result;
  const catalog = catalogs[kind];
  const tools = result?.tools;
  const valid = catalog
    ? Array.isArray(tools) && tools.length > 0 && (paged || !result.nextCursor) &&
      tools.every(t => typeof t?.name === 'string' && t.name && objectSchema(t.inputSchema) &&
        (t.outputSchema === undefined || objectSchema(t.outputSchema))) &&
      new Set(tools.map(t => t.name)).size === tools.length
    : Array.isArray(result?.content) && result.content.length > 0 &&
      result.content.every(c => c?.type === 'text' && typeof c.text === 'string' && c.text.length);
  const ok = Boolean(status === 200 && rpc?.jsonrpc === '2.0' && rpc.id === 1 &&
    !rpc.error && !result?.isError && result?.structuredContent?.status !== 'failed' && valid);
  const bytes = Buffer.byteLength(wire);
  // Count both text and structured content. No transport compression or provider discounts.
  const tokens = count(catalog || !ok ? wire : JSON.stringify(result));
  const maxTokens = !ok ? 200 : catalog?.[1] ?? budgets[kind][5];
  const maxBytes = catalog ? catalog[0] * 1024 : null;
  const failures = ok ? [] : ['rpc'];
  if (tokens > maxTokens) failures.push('tokens');
  if (maxBytes && bytes > maxBytes) failures.push('bytes');
  return { ok, bytes, tokens, maxTokens, maxBytes, target: budgets[kind]?.[4], failures };
}
