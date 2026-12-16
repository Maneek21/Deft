// Retain sanitized entries only. A lost acknowledgement retries the same primary key.
// This is bounded in-process recovery. Durable delivery requires a transactional outbox.
export class RecordRecovery<T> {
  private pending = new Set<T>();
  private scheduled = false;
  private delay = 1000;
  private window = 0;
  private throttles = 0;

  constructor(
    private readonly persist: (entry:T)=>Promise<void>,
    private readonly schedule: (run:()=>Promise<void>,delay:number)=>void =
      (run,delay)=>{setTimeout(run,delay).unref();},
    private readonly capacity = 1024,
  ) {}

  async write(entry:T, throttled=false) {
    if (throttled) {
      const now = Date.now();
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
    this.pending.add(entry);
    this.arm();
    return true;
  }

  private arm() {
    if (this.scheduled || !this.pending.size) return;
    this.scheduled = true;
    this.schedule(async()=>{
      let failed = false;
      for (const entry of Array.from(this.pending).slice(0,8)) {
        try { await this.persist(entry); this.pending.delete(entry); }
        catch {
          failed = true;
          this.pending.delete(entry);
          this.pending.add(entry);
        }
      }
      this.delay = failed ? Math.min(60000,this.delay*2) : 1000;
      this.scheduled = false;
      this.arm();
    },this.delay);
  }
}
