import { performance } from 'node:perf_hooks';
import type { Context, Hono, MiddlewareHandler } from 'hono';
import type { ServerResponse } from 'node:http';

type Finish = () => Promise<void>;
const callbacks = new WeakMap<Request,(finish:Finish)=>void>();
const pending = new Set<Promise<void>>();

export async function drainResponseWork() {
  while(pending.size) await Promise.all([...pending]);
}

function observeResponse(request:Request, outgoing?:ServerResponse) {
  // Fetch-only hosts have no flush event. Leave the hook absent for inline delivery.
  if(!outgoing?.once || callbacks.has(request))return;
  let done=false, registered=false, finish:Finish|undefined;
  const deliver=()=>{
    if(!done||!finish)return;
    const work=finish;
    finish=undefined;
    const completion=Promise.resolve().then(work).catch(()=>{
      console.warn('[mcp-v1] response completion failed');
    }).finally(()=>pending.delete(completion));
    pending.add(completion);
  };
  const end=()=>{
    done=true;
    outgoing.off('finish',end);
    outgoing.off('close',end);
    deliver();
  };
  outgoing.once('finish',end);
  outgoing.once('close',end);
  if(outgoing.destroyed||outgoing.writableFinished||outgoing.closed)end();
  callbacks.set(request,work=>{
    if(registered)throw Error('Response completion already registered');
    registered=true;
    finish=work;
    deliver();
  });
}

export function responseHook(c:Context) {
  return callbacks.get(c.req.raw);
}

const ingress = new WeakMap<Request, number>();

// installRequestGate wraps fetch itself, outside Hono's middleware chain.
export function timeRequestGate(app: Hono) {
  const gatedFetch = app.fetch;
  app.fetch = async (request, ...rest) => {
    ingress.set(request, performance.now());
    try {
      observeResponse(request,(rest[0] as {outgoing?:ServerResponse}|undefined)?.outgoing);
      return await gatedFetch(request, ...rest);
    } finally {
      ingress.delete(request);
      callbacks.delete(request);
    }
  };
}

// Mounted routes reuse the outer Context. Preserve the earliest server timestamp.
const starts = new WeakMap<Context, number>();

export const captureRequestStart: MiddlewareHandler = async (c, next) => {
  if (!starts.has(c)) starts.set(c, ingress.get(c.req.raw) ?? performance.now());
  observeResponse(c.req.raw,c.env?.outgoing);
  await next();
};

export function requestStart(c: Context): number {
  const start = starts.get(c);
  if (start === undefined) throw new Error('Missing request start');
  return start;
}
