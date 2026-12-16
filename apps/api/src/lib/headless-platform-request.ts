import { performance } from 'node:perf_hooks';
import type { Context, Hono, MiddlewareHandler } from 'hono';

const ingress = new WeakMap<Request, number>();

// installRequestGate wraps fetch itself, outside Hono's middleware chain.
export function timeRequestGate(app: Hono) {
  const gatedFetch = app.fetch;
  app.fetch = async (request, ...rest) => {
    ingress.set(request, performance.now());
    try {
      return await gatedFetch(request, ...rest);
    } finally {
      ingress.delete(request);
    }
  };
}

// Mounted routes reuse the outer Context. Preserve the earliest server timestamp.
const starts = new WeakMap<Context, number>();

export const captureRequestStart: MiddlewareHandler = async (c, next) => {
  if (!starts.has(c)) starts.set(c, ingress.get(c.req.raw) ?? performance.now());
  await next();
};

export function requestStart(c: Context): number {
  const start = starts.get(c);
  if (start === undefined) throw new Error('Missing request start');
  return start;
}
