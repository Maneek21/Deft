type Insert = {state:'busy'|'saved'|'failed'};
type Retry = {due:number;delay:number;insert?:Insert};
// Retain sanitized entries only. A lost acknowledgement retries the same primary key.
// This is bounded in-process recovery. Durable delivery requires a transactional outbox.
export class RecordRecovery<T> {
  private pending = new Map<T,Retry>();
  private cancel?:()=>void;
  private scheduledFor = Infinity;
  private draining = false;
  private window = 0;
  private throttles = 0;

  constructor(
    private readonly persist: (entry:T)=>Promise<void>,
    private readonly schedule: (run:()=>Promise<void>,delay:number)=>unknown =
      (run,delay)=>{const timer=setTimeout(run,delay).unref();return ()=>clearTimeout(timer);},
    private readonly capacity = 1024,
    private readonly clock = ()=>Date.now(),
    private readonly timeoutMs=1000,
  ) {}

  async write(entry:T, throttled=false) {
    if (throttled) {
      const now = this.clock();
      if (now >= this.window) {
        this.window = now + 1000;
        this.throttles = 0;
      }
      if (++this.throttles > 8) return this.enqueue(entry);
    }
    for (let attempt=0; attempt<2; attempt++) {
      const insert=await this.start(entry);
      if(insert.state==='saved')return true;
      if(insert.state==='busy')return this.enqueue(entry,insert);
    }
    return this.enqueue(entry);
  }

  // A timeout bounds the caller, not the underlying driver. Keep tracking the
  // original insert and never submit a concurrent copy of it.
  private async start(entry:T):Promise<Insert>{
    const insert:Insert={state:'busy'};
    const result=Promise.resolve().then(()=>this.persist(entry)).then(
      ()=>{insert.state='saved';},()=>{insert.state='failed';});
    let timer:ReturnType<typeof setTimeout>|undefined;
    try {
      await Promise.race([result,new Promise<void>(resolve=>{timer=setTimeout(resolve,this.timeoutMs);})]);
    } finally {clearTimeout(timer);}
    return insert;
  }

  private enqueue(entry:T,insert?:Insert) {
    if (this.pending.size >= this.capacity) return false;
    this.pending.set(entry,{due:this.clock()+1000,delay:1000,insert});
    this.arm();
    return true;
  }

  private arm() {
    if (this.draining || !this.pending.size) return;
    const due=Math.min(...Array.from(this.pending.values(),row=>row.due));
    if (this.scheduledFor<=due) return;
    this.cancel?.();
    this.scheduledFor=due;
    const cancel=this.schedule(async()=>{
      // A newer record can bring the next wake forward during a long backoff.
      if(this.scheduledFor!==due)return;
      this.cancel=undefined;
      this.scheduledFor=Infinity;
      this.draining=true;
      const now=Math.max(due,this.clock());
      try {
        const ready=Array.from(this.pending).filter(([,state])=>state.due<=now);
        const fresh=ready.filter(([,s])=>s.delay<60000);
        const isolated=ready.filter(([,s])=>s.delay>=60000);
        // Reserve progress for old failures without consuming every fresh slot.
        const batch=[...fresh.slice(0,isolated.length?7:8),...isolated].slice(0,8);
        await Promise.all(batch.map(async ([entry,state])=>{
          const insert=state.insert??await this.start(entry);
          this.pending.delete(entry);
          if(insert.state==='saved')return;
          const delay=Math.min(60000,state.delay*2);
          this.pending.set(entry,{delay,due:this.clock()+delay,insert:insert.state==='busy'?insert:undefined});
        }));
      } finally {this.draining=false;}
      this.arm();
    },Math.max(1000,due-this.clock()));
    this.cancel=typeof cancel==='function'?()=>cancel():undefined;
  }
}
