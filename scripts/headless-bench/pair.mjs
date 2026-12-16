import { isDeepStrictEqual } from 'node:util';

// Compare canonical token magnitudes and raw cap crossings separately on the
// same metric. Volatile IDs may change the raw count without changing either.
function missed(metric) {
  return metric.limit!==null && (metric.value>metric.limit ||
    (metric.key.endsWith('/tokens') && Number.isSafeInteger(metric.rawBreaches) && metric.rawBreaches>0 &&
      Number.isSafeInteger(metric.rawMax) && metric.rawMax>metric.limit));
}

export function subset(previous, current) {
  for (const entries of [previous, current]) {
    if (!Array.isArray(entries) || new Set(entries.map(e => e.key)).size !== entries.length ||
        entries.some(e => !e.key || !Number.isFinite(e.value) || !Number.isFinite(e.limit) ||
          e.value<0 || !missed(e) || !e.owner)) throw Error('Invalid KR1 inventory');
  }
  const accepted = new Map(previous.map(entry => [entry.key, entry]));
  for (const entry of current) {
    if (!isDeepStrictEqual(accepted.get(entry.key), entry)) throw Error('KR1 can only shrink');
  }
}

export function metricRows(fixture, rows, timing) {
  const metrics = [];
  const maxima = new Map();
  const distributions = new Map();
  for (const row of rows) {
    const prefix = [fixture, row.profile, row.name, row.stage, row.concurrency,
      row.series ?? row.request?.params?.arguments?.limit ?? 0].join('/');
    const oauth = ['legacy','group','read'].includes(row.profile);
    const limits = { tokens: row.maxTokens, bytes: row.maxBytes,
      oauthReads: oauth && !['cold','lookupCold','permissionCold'].includes(row.stage) ? 1 : null, taskReads: row.name === 'task_get' ? 2 : null };
    const add = (name, value, limit = null, rawBreach=false) => {
      const owner = ['oauthReads','authReadsPerRpc'].includes(name) ? 'auth' : row.name === 'tools/list' ? 'platform' :
        row.name === 'document_get' ? 'docs' : row.name === 'attention_digest' ? 'digest' :
        row.name === 'task_create' ? 'tasks' : 'parity';
      const key = prefix + '/' + name;
      const previous = maxima.get(key);
      if (previous && previous.limit !== limit) throw Error('Inconsistent budget');
      if (!distributions.has(key)) distributions.set(key,[]);
      distributions.get(key).push(value);
      const metric={key,value:Math.max(previous?.value ?? 0,value),limit,owner};
      if (rawBreach || previous?.rawBreaches) {
        metric.rawBreaches=(previous?.rawBreaches??0)+Number(rawBreach);
        metric.rawMax=Math.max(previous?.rawMax??0,row.tokens);
      }
      maxima.set(key,metric);
    };
    const perPage = row.name === 'tools/list' && row.pages.every(p=>Number.isInteger(p.oauthReads));
    for (const key of ['reads','statements','oauthReads','taskReads','authWrites']) {
      add(key,row[key],perPage && key==='oauthReads' ? null : limits[key]);
    }
    if (row.compared !== undefined) add('gatewayComparisons',row.compared);
    if (row.batchComparisons) {
      const count=row.batchComparisons.gateway;
      if (['lookupCold','reprime'].includes(row.stage) && ['gateway','gatewayOAuth'].includes(row.profile)) {
        // SQL has no ordering guarantee. Record the observed position in samples,
        // and require the search to stop within one pass over the fixture.
        if (!Number.isSafeInteger(row.population) || row.population<1 ||
            !Number.isSafeInteger(count) || count<0 || count>row.population) throw Error('Invalid cold scan');
        add('gatewayComparisonBound',row.population,row.population);
      } else add('gatewayComparisons',count);
      add('prefixComparisons',row.batchComparisons.prefix);
    }
    if (perPage) {
      add('authReadsPerRpc',Math.max(...row.pages.map(p=>p.oauthReads)),limits.oauthReads);
    }
    if (row.name === 'tools/list') {
      add('bytes',row.logicalBytes);
      add('tokens',row.logicalTokens);
      add('wireBytes',row.pages.reduce((n,page)=>n+page.bytes,0));
      add('wireTokens',row.pages.reduce((n,page)=>n+page.tokens,0));
      for (const page of row.pages) {
        add('pageBytes',page.bytes,row.maxBytes);
        add('pageTokens',page.tokens,row.maxTokens);
      }
    } else {
      add('bytes',row.logicalBytes ?? row.bytes,limits.bytes);
      if (row.logicalTokens!==undefined) {
        add('wireTokens',row.logicalTokens);
        add('tokens',row.modelTokens ?? row.logicalTokens,limits.tokens,row.tokens>limits.tokens);
      } else add('tokens',row.tokens,limits.tokens);
    }
  }
  for (const [key,metric] of maxima) {
    if (!key.includes('/contributed/tools/list/') || !key.endsWith('/bytes')) continue;
    const control = maxima.get(key.replace('/contributed/','/unrelated/'));
    if (!control) throw Error('Missing unrelated catalog');
    metrics.push({...metric,key:key+'/increment',limit:12*1024,value:Math.max(0,metric.value-control.value)});
  }
  for (const [key,values] of distributions) {
    if (values.length > 1) maxima.get(key).distribution = values.sort((a,b)=>a-b);
  }
  metrics.push(...maxima.values());
  for (const { name, profile, concurrency, stats,routeStats } of timing) {
    if (!stats) continue;
    for (const p of ['p50','p95']) {
      for (const [stage,series] of [['warm',stats],['route',routeStats]]) {
        if (!series) continue;
        const { median, limit, values } = series[p];
        metrics.push({ key: [fixture, profile, name, stage, concurrency, p].join('/'),
          value: median, limit, values, owner: name === 'tools/list' ? 'platform' :
            name === 'document_get' ? 'docs' : name === 'attention_digest' ? 'digest' :
            name === 'task_create' ? 'tasks' : 'parity' });
      }
    }
  }
  return metrics;
}

function increased(a,b,paired = true) {
  if ((b.rawBreaches??0)>(a.rawBreaches??0)) return true;
  if (!/\/p(50|95)$/.test(a.key)) return b.value > a.value;
  if (!Array.isArray(a.values) || a.values.length !== 3 ||
      a.values.some(v => !Number.isFinite(v) || v <= 0) || b.value > a.value * 1.1) return true;
  // Historical round numbers have no relation to this run's scheduling.
  const order = values=>paired ? values : [...values].sort((x,y)=>x-y);
  const reference = order(a.values);
  return order(b.values).filter((v,i) => v > reference[i] * 1.1).length >= 2;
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
    const lengths = [a,b].map(metric=>metric.distribution?.length ?? 1);
    const comparable = lengths[0] === lengths[1];
    if (!comparable && !/\/page(Bytes|Tokens)$/.test(key)) failures.push('Unequal sample counts ' + key);
    const index = comparable ? a.distribution?.findIndex((v,i)=>b.distribution?.[i] > v) ?? -1 : -1;
    const increase = index<0 ? undefined :
      {rank:index+1,base:a.distribution[index],head:b.distribution[index]};
    const regression = increased(a,b) || index>=0;
    if (a.value !== b.value || regression) deltas.push({ key, base: a.value, head: b.value, regression, increase });
    if (regression) failures.push('Regression ' + key);
    const entry = { key, value: a.value, limit: a.limit, owner: a.owner };
    if (timing) entry.values = a.values;
    if (a.rawBreaches) Object.assign(entry,{rawBreaches:a.rawBreaches,rawMax:a.rawMax});
    const frozen = active.get(key);
    const known = !!frozen && frozen.owner === a.owner && frozen.limit === a.limit && missed(a) &&
      !increased(frozen,a,false) && !increased(frozen,b,false) && !regression;
    if (frozen && (frozen.owner !== a.owner || frozen.limit !== a.limit || increased(frozen,a,false))) {
      failures.push('Frozen baseline drift ' + key);
    }
    if (missed(a)) historical.push(entry);
    if (missed(b)) {
      absolute.push({ ...entry, head: b.value, known, headRawBreaches:b.rawBreaches,headRawMax:b.rawMax });
      if (!known) failures.push('Absolute limit ' + key);
    }
  }
  for (const [key, entry] of prior) {
    if (!key.startsWith(base.fixture + '/')) continue;
    if (!before.has(key) || !after.has(key)) failures.push('Unmeasured KR1 row ' + key);
    if (active.has(key)) continue;
    const result = after.get(key);
    if (!result || entry.owner !== owner || result.limit !== entry.limit ||
        result.owner !== entry.owner || missed(result)) failures.push('Unverified removal ' + key);
    else removed.push({ ...entry, head: result.value, sha: head.sha });
  }
  return { failures, absolute, deltas, historical, removed };
}
