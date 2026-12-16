// Retain sanitized entries only. A lost acknowledgement retries the same primary key.
// This is bounded in-process recovery. Durable delivery requires a transactional outbox.
export class RecordRecovery<T> {
  private pending = new Map<T,{due:number;delay:number}>();
  private scheduledFor = Infinity;
  private draining = false;
  private window = 0;
  private throttles = 0;

  constructor(
    private readonly persist: (entry:T)=>Promise<void>,
    private readonly schedule: (run:()=>Promise<void>,delay:number)=>void =
      (run,delay)=>{setTimeout(run,delay).unref();},
    private readonly capacity = 1024,
    private readonly clock = ()=>Date.now(),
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
      try { await this.persist(entry); return true; }
      catch { /* No exception details or input in logs. */ }
    }
    return this.enqueue(entry);
  }

  private enqueue(entry:T) {
    if (this.pending.size >= this.capacity) return false;
    this.pending.set(entry,{due:this.clock()+1000,delay:1000});
    this.arm();
    return true;
  }

  private arm() {
    if (this.draining || !this.pending.size) return;
    const due=Math.min(...Array.from(this.pending.values(),row=>row.due));
    if (this.scheduledFor<=due) return;
    this.scheduledFor=due;
    this.schedule(async()=>{
      // A newer record can bring the next wake forward during a long backoff.
      if(this.scheduledFor!==due)return;
      this.scheduledFor=Infinity;
      this.draining=true;
      const now=Math.max(due,this.clock());
      const ready=Array.from(this.pending).filter(([,state])=>state.due<=now).slice(0,8);
      for(const [entry,state] of ready){
        try { await this.persist(entry); this.pending.delete(entry); }
        catch {
          const delay=Math.min(60000,state.delay*2);
          this.pending.delete(entry);
          this.pending.set(entry,{delay,due:this.clock()+delay});
        }
      }
      this.draining=false;
      this.arm();
    },Math.max(1000,due-this.clock()));
  }
}
