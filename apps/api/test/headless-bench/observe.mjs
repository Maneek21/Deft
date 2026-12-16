import pg from 'pg';
import { AsyncLocalStorage } from 'node:async_hooks';

const active = new AsyncLocalStorage();

// Observe both callback and promise calls without retaining query text or parameters.
export function observe(prototype, method, onStart) {
  const original = prototype[method];
  prototype[method] = function (...args) {
    const context = active.getStore();
    if (!context) return original.apply(this, args);
    const finish = onStart(context, args[0]);
    let done = false;
    const complete = value => {
      if (!done) finish(value);
      done = true;
    };
    try {
      if (typeof args.at(-1) === 'function') {
        const callback = args.pop();
        args.push(function (...values) {
          complete(values[1]);
          return active.run(context, () => callback.apply(this, values));
        });
        return original.apply(this, args);
      }
      const result = original.apply(this, args);
      if (typeof result?.then === 'function') return result.then(value => {
        complete(value);
        return value;
      }, error => { complete(); throw error; });
      complete(result);
      return result;
    } catch (error) { complete(); throw error; }
  };
}

observe(pg.Pool.prototype, 'connect', stats => {
  const start = performance.now();
  return () => { stats.poolMs += performance.now() - start; };
});
observe(pg.Client.prototype, 'query', (stats, query) => {
  const sql = typeof query === 'string' ? query : query?.text ?? '';
  const start = performance.now();
  stats.statements++;
  if (/^\s*(select|with)\b/i.test(sql)) {
    stats.reads++;
    if (!stats.domain && /\b(mcp_tokens|oauth_access_tokens|oauth_grants|org_members|agent_employees)\b/i.test(sql)) {
      stats.oauthReads++;
      if (/\borg_members\b/i.test(sql)) stats.domain = true;
    } else {
      stats.domain = true;
      stats.taskReads++;
    }
  } else if (/update\s+"?(oauth_access_tokens|mcp_tokens)"?/i.test(sql)) {
    stats.authWrites++;
    stats.domain = true;
  }
  const locking = /pg_advisory|for (no key )?update/i.test(sql);
  return result => {
    stats.rows += result?.rowCount ?? 0;
    if (locking) stats.lockStatementMs += performance.now() - start;
  };
});

export function measure(app, token, request, deadline = 15000) {
  const stats = { poolMs: 0, lockStatementMs: 0, statements: 0, rows: 0, reads: 0, oauthReads: 0, taskReads: 0, authWrites: 0 };
  const req = new Request('http://localhost/api/mcp/v1', {
    method: 'POST', headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
    body: JSON.stringify(request),
  });
  return active.run(stats, async () => {
    const start = performance.now();
    let timer, expired = false;
    try {
      const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => { expired = true; reject(Error('timeout')); }, deadline);
      });
      const response = await Promise.race([app.fetch(req), timeout]);
      const wire = await Promise.race([response.text(), timeout]);
      const ms = performance.now() - start;
      const timing = response.headers.get('server-timing') ?? '';
      const serverTimingMs = Array.from(timing.matchAll(/\bdur=([\d.]+)/g), m => Number(m[1]));
      return { ...stats, ms, status: response.status, wire, serverTimingMs, timedOut: ms >= deadline };
    } catch {
      const ms = performance.now() - start;
      return { ...stats, ms, status: 0, wire: '', timedOut: expired || ms >= deadline };
    } finally {
      clearTimeout(timer);
    }
  });
}
