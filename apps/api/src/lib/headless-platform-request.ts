import { performance } from 'node:perf_hooks';
import type { Context, Hono, MiddlewareHandler } from 'hono';
import type { ServerResponse } from 'node:http';

type Finish = () => Promise<void>;
const callbacks = new WeakMap<Context,(finish:Finish)=>void>();
const pending = new Set<Promise<void>>();
const ingress = new WeakMap<Request,number>();

export async function drainResponseWork() {
  while(pending.size) await Promise.all([...pending]);
}

// Only the clock crosses the pre-routing request gate.
export function timeRequestGate(app:Hono) {
  const gatedFetch=app.fetch;
  app.fetch=(request,env,executionCtx)=>{
    ingress.set(request,performance.now());
    return gatedFetch(request,env,executionCtx);
  };
}

export const captureRequestStart: MiddlewareHandler=(c,next)=>{
  const request=c.req.raw;
  if(!ingress.has(request))ingress.set(request,performance.now());
  return next();
};

export function requestStart(c:Context):number {
  const start=ingress.get(c.req.raw);
  if(start===undefined)throw Error('Missing request start');
  return start;
}

export function responseHook(c:Context) {
  return callbacks.get(c);
}

// Only MCP POSTs can register deferred delivery. At capacity the hook stays
// absent and the caller retains ownership through inline completion.
export const observeMcpResponse: MiddlewareHandler=async(c,next)=>{
  const outgoing:ServerResponse|undefined=c.env?.outgoing;
  if(c.req.method!=='POST'||!outgoing?.once||pending.size>=128)return next();
  let settled=false,ended=false,registered=false,finished=false;
  let finish:Finish|undefined;
  let release!:()=>void;
  const tracked=new Promise<void>(resolve=>{release=resolve;});
  pending.add(tracked);
  const detach=()=>{
    outgoing.off('finish',end);
    outgoing.off('close',end);
    outgoing.off('error',end);
  };
  const complete=()=>{
    pending.delete(tracked);
    release();
  };
  const deliver=()=>{
    if(!settled||finished||(!ended&&finish))return;
    finished=true;
    detach();
    if(!finish){complete();return;}
    void Promise.resolve().then(finish).catch(()=>{
      console.warn('[mcp-v1] response completion failed');
    }).finally(complete);
  };
  function end(){ended=true;detach();deliver();}
  try{
    outgoing.once('finish',end);
    outgoing.once('close',end);
    outgoing.once('error',end);
    if(outgoing.errored||outgoing.destroyed||outgoing.writableFinished||outgoing.closed)end();
    callbacks.set(c,work=>{
      if(registered||settled)throw Error('Response completion unavailable');
      registered=true;
      finish=work;
    });
    await next();
  }finally{
    callbacks.delete(c);
    settled=true;
    deliver();
  }
};
