import { isDeepStrictEqual } from 'node:util';

export function subset(previous, current) {
  for (const entries of [previous, current]) {
    if (!Array.isArray(entries) || new Set(entries.map(e => e.key)).size !== entries.length ||
        entries.some(e => !e.key || !Number.isFinite(e.value) || !Number.isFinite(e.limit) ||
          e.value <= e.limit || !e.owner)) throw Error('Invalid KR1 inventory');
  }
  const accepted = new Map(previous.map(entry => [entry.key, entry]));
  for (const entry of current) {
    if (!isDeepStrictEqual(accepted.get(entry.key), entry)) throw Error('KR1 can only shrink');
  }
}

export function metricRows(fixture, rows, timing) {
  const metrics = [];
  const seen = new Map();
  for (const row of rows) {
    const prefix = [fixture, row.profile, row.name, row.stage, row.concurrency, row.round ?? 0,
      row.request?.params?.arguments?.limit ?? 0].join('/');
    const index = seen.get(prefix) ?? 0;
    seen.set(prefix, index + 1);
    const oauth = ['legacy','group','read'].includes(row.profile);
    const limits = { tokens: row.maxTokens, bytes: row.maxBytes,
      oauthReads: oauth && row.stage !== 'cold' ? 1 : null, taskReads: row.name === 'task_get' ? 2 : null };
    const add = (name, value, limit = null) => {
      const owner = name === 'oauthReads' ? 'auth' : row.name === 'tools/list' ? 'platform' :
        row.name === 'document_get' ? 'docs' : row.name === 'attention_digest' ? 'digest' :
        row.name === 'task_create' ? 'tasks' : 'parity';
      metrics.push({ key: prefix + '/' + index + '/' + name, value, limit, owner });
    };
    for (const key of ['bytes','tokens','reads','statements','oauthReads','taskReads','authWrites']) {
      add(key, row[key], limits[key]);
    }
    for (const [i, page] of (row.pages ?? []).entries()) {
      add('page-' + i + '-bytes', page.bytes, row.maxBytes);
      add('page-' + i + '-tokens', page.tokens, row.maxTokens);
    }
  }
  for (const { name, concurrency, stats } of timing) {
    if (!stats) continue;
    for (const p of ['p50','p95']) {
      const { median, limit, values } = stats[p];
      metrics.push({ key: [fixture, 'legacy', name, 'warm', concurrency, p].join('/'),
        value: median, limit, values, owner: name === 'tools/list' ? 'platform' :
          name === 'document_get' ? 'docs' : name === 'attention_digest' ? 'digest' :
          name === 'task_create' ? 'tasks' : 'parity' });
    }
  }
  return metrics;
}

export function compare(base, head, previous, current, owner) {
  subset(previous, current);
  const failures = [], absolute = [], deltas = [], removed = [], historical = [];
  const prior = new Map(previous.map(e => [e.key, e]));
  const active = new Map(current.map(e => [e.key, e]));
  if (owner === 'final' && current.length) failures.push('Final proof requires empty KR1');
  if (current.some(e => e.owner === owner)) failures.push('Owner must close every assigned KR1 row');
  if (!base.fixture || base.fixture !== head.fixture || !base.schema || base.schema !== head.schema) failures.push('Fixture mismatch');
  const index = proof => {
    const map = new Map();
    if (!proof.metrics?.length || !Array.isArray(proof.invalid) || proof.invalid.length) failures.push('Invalid evidence');
    for (const m of proof.metrics ?? []) {
      if (map.has(m.key) || !Number.isFinite(m.value) || m.value < 0 ||
          (m.limit !== null && !Number.isFinite(m.limit))) failures.push('Invalid metric ' + m.key);
      map.set(m.key, m);
    }
    return map;
  };
  const before = index(base), after = index(head);
  if (before.size !== after.size) failures.push('Metric count mismatch');
  for (const [key, a] of before) {
    const b = after.get(key);
    if (!b || a.limit !== b.limit || a.owner !== b.owner) {
      failures.push('Missing or changed metric ' + key);
      continue;
    }
    const timing = /\/p(50|95)$/.test(key);
    if (timing && [a,b].some(m => !Array.isArray(m.values) || m.values.length !== 3 ||
        m.values.some(v => !Number.isFinite(v) || v <= 0))) {
      failures.push('Incomplete timing ' + key);
      continue;
    }
    const regression = timing ? b.value > a.value * 1.1 ||
      b.values.filter((v,i) => v > a.values[i] * 1.1).length >= 2 : b.value > a.value;
    if (a.value !== b.value || regression) deltas.push({ key, base: a.value, head: b.value, regression });
    if (regression) failures.push('Regression ' + key);
    const entry = { key, value: a.value, limit: a.limit, owner: a.owner };
    const known = isDeepStrictEqual(active.get(key), entry);
    if (a.limit !== null && a.value > a.limit) historical.push(entry);
    if (b.limit !== null && b.value > b.limit) {
      absolute.push({ ...entry, head: b.value, known });
      if (!known || b.value > a.value) failures.push('Absolute limit ' + key);
    }
  }
  for (const [key, entry] of prior) {
    if (!key.startsWith(base.fixture + '/') || active.has(key)) continue;
    const result = after.get(key);
    if (!result || entry.owner !== owner || result.limit !== entry.limit ||
        result.owner !== entry.owner || result.value > result.limit) failures.push('Unverified removal ' + key);
    else removed.push({ ...entry, head: result.value, sha: head.sha });
  }
  return { failures, absolute, deltas, historical, removed };
}
