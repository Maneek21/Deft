/**
 * Job queue wake-up. Every write that makes a job pending (or that changes
 * when a waiting job may run) sends `pg_notify` on QUEUE_WAKE_CHANNEL in the
 * same statement or transaction as the write (queue-wake-sql.ts), so the
 * notice is delivered only after the row commits. A notice carries the
 * absolute moment, on the database clock, when the job becomes claimable:
 * its run time, or the lease expiry of a reply that holds its space. The
 * worker holds one LISTEN connection, taken from the ordinary pool
 * (app-database-pool-budget.ts), and:
 *
 * - maps a notice's moment to its own clock through an offset it measures on
 *   every read (never early: the offset is taken at the end of the read), so
 *   a notice delivered late, after a long transaction, still polls at once
 *   when its job is already due;
 * - polls a queue at once when that moment has passed, otherwise arms a
 *   timer for it, rounded up;
 * - reads the upcoming run times and blocking leases on every (re)connect,
 *   after LISTEN, then polls every queue, so nothing committed while it was
 *   not listening is missed;
 * - keeps at most `maxDeadlinesPerQueue` moments per queue. When a read or
 *   the cap cuts the list, the last kept moment becomes the queue's horizon:
 *   later notices are left to the read that runs when the horizon passes;
 * - polls every queue on a slow fallback (10 s) while listening, and every
 *   second while it is not listening. A notice lost while listening (which
 *   PostgreSQL does not do on a live session) would wait for the fallback.
 *
 * Pure: no database or environment import, so it is tested with a fake
 * connection and fake timers (test/speed-queue-wake.test.ts).
 */

export const QUEUE_WAKE_CHANNEL = 'deft_job_queue_wake';

/** Fallback poll while listening. Under the worker heartbeat (15 s, queue-health.ts). */
export const QUEUE_WAKE_DEFAULT_FALLBACK_MS = 10_000;
const QUEUE_WAKE_MAX_FALLBACK_MS = 12_000;
/** Poll interval while the listener is down: the old fixed loop. */
export const QUEUE_WAKE_DISCONNECTED_POLL_MS = 1_000;

/**
 * The database clock, plus per queue the next pending run times (at most
 * `$2`, kind 'run') and the lease expiries of running replies that hold a
 * space a pending reply waits for (at most `$2`, kind 'lease', with the
 * reply's job id: a snapshot, read as an advisory check only). Always one row at least,
 * for the clock. Moments are epoch ms, the column read as the claim query's
 * `run_at <= now()` reads it. Served by the (status, queue, run_at) index.
 */
export const QUEUE_WAKE_UPCOMING_SQL = `SELECT floor(extract(epoch FROM clock_timestamp()) * 1000)::bigint AS db_now_ms,
  u.queue, u.due_ms, u.kind, u.lease_id
FROM (SELECT 1) AS clock
LEFT JOIN LATERAL (
  SELECT q.queue, d.due_ms, d.kind, d.lease_id
  FROM unnest($1::text[]) AS q(queue)
  CROSS JOIN LATERAL (
    SELECT runs.due_ms, 'run' AS kind, NULL::text AS lease_id FROM (
      SELECT ceil(extract(epoch FROM job.run_at::timestamptz) * 1000)::bigint AS due_ms
      FROM job_queue job
      WHERE job.status = 'pending' AND job.queue = q.queue AND job.run_at > clock_timestamp()
      ORDER BY job.run_at
      LIMIT $2
    ) runs
    UNION ALL
    SELECT leases.due_ms, 'lease', leases.lease_id FROM (
      SELECT ceil(extract(epoch FROM holder.lock_expires_at::timestamptz) * 1000)::bigint AS due_ms, holder.id AS lease_id
      FROM job_queue holder
      WHERE holder.status = 'running' AND holder.queue = q.queue AND holder.name = 'agent-reply'
        AND holder.lock_expires_at > clock_timestamp()
        AND EXISTS (
          SELECT 1 FROM job_queue waiting
          WHERE waiting.status = 'pending' AND waiting.queue = holder.queue AND waiting.name = 'agent-reply'
            AND waiting.org_id = holder.org_id AND waiting.data->>'spaceId' = holder.data->>'spaceId'
        )
      ORDER BY holder.lock_expires_at
      LIMIT $2
    ) leases
  ) d
) u ON true`;

export type QueueWakeConfig = {
  enabled: boolean;
  fallbackMs: number;
  disconnectedPollMs: number;
};

function positiveMs(value: string | undefined): number | null {
  if (value === undefined || value.trim() === '') return null;
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

/**
 * - `DEFT_WORKER_QUEUE_WAKE=off` (or 0/false/no): no listener, the fixed
 *   `DEFT_WORKER_POLL_INTERVAL_MS` loop exactly as before.
 * - `DEFT_WORKER_POLL_INTERVAL_MS` set: an operator's explicit interval is
 *   kept as the poll interval in every state; the listener only adds wakes.
 * - `DEFT_WORKER_FALLBACK_POLL_MS`: the fallback while listening (default
 *   10 s, at most 12 s so the worker heartbeat stays fresh).
 */
export function resolveQueueWakeConfig(env: Readonly<Record<string, string | undefined>>): QueueWakeConfig {
  const enabled = !/^(?:0|off|false|no)$/i.test((env.DEFT_WORKER_QUEUE_WAKE ?? '').trim());
  const explicit = positiveMs(env.DEFT_WORKER_POLL_INTERVAL_MS);
  if (explicit !== null) return { enabled, fallbackMs: explicit, disconnectedPollMs: explicit };
  const fallback = positiveMs(env.DEFT_WORKER_FALLBACK_POLL_MS) ?? QUEUE_WAKE_DEFAULT_FALLBACK_MS;
  return {
    enabled,
    fallbackMs: Math.min(QUEUE_WAKE_MAX_FALLBACK_MS, fallback),
    disconnectedPollMs: QUEUE_WAKE_DISCONNECTED_POLL_MS,
  };
}

export type QueueWakeNotice = { queue: string; dueMs: number; dueNow?: true; leaseId?: string; hint?: true };

/**
 * `<queue>:<epoch ms on the database clock>`; a queue name may contain colons.
 * - `!` after the moment: the row was already due when written (its run time
 *   at or before the writing statement's now()), so it is due on receipt
 *   whatever the clock offset says.
 * - `@<job id>`: the running reply's own lease end, from its claim, renewal
 *   or settlement. The latest replaces any earlier one for that job, and
 *   `<queue>:0@<job id>` (a release) cancels it.
 * - `~<job id>`: a waiting reply's view of that holder's lease end (a hint,
 *   read in the waiter's snapshot, maybe older than a renewal already seen).
 *   It never shortens a known end and never revives a released holder.
 */
export function parseQueueWakePayload(payload: string | undefined): QueueWakeNotice | null {
  if (!payload) return null;
  const at = payload.lastIndexOf(':');
  if (at <= 0) return null;
  const match = /^(\d{1,15})(!)?(?:([@~])([A-Za-z0-9-]{1,64}))?$/.exec(payload.slice(at + 1));
  if (!match) return null;
  const notice: QueueWakeNotice = { queue: payload.slice(0, at), dueMs: Number(match[1]) };
  if (match[2] !== undefined) notice.dueNow = true;
  if (match[4] !== undefined) {
    notice.leaseId = match[4];
    if (match[3] === '~') {
      if (notice.dueMs === 0) return null; // only the holder itself releases
      notice.hint = true;
    }
  }
  return notice;
}

/** The one connection the waker holds. db.ts adapts a pooled pg client. */
export type QueueWakeListenClient = {
  query(text: string, values?: unknown[]): Promise<{ rows: Array<Record<string, unknown>> }>;
  onNotification(listener: (payload: string | undefined, channel: string) => void): void;
  /** The connection failed or ended. */
  onLost(listener: (error?: Error) => void): void;
  /** Always destroys the connection: a LISTENing session is never pooled again. */
  release(reason: Error | true): void;
};

export type QueueWakeTimers = {
  now(): number;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
};

export type QueueWakePollReason = 'start' | 'listen' | 'notify' | 'deadline' | 'fallback';

export type QueueWakerOptions = {
  queues: readonly string[];
  connect(): Promise<QueueWakeListenClient>;
  /** Fire and forget; the worker coalesces a poll already in flight. */
  poll(queue: string, reason: QueueWakePollReason): void;
  fallbackMs: number;
  disconnectedPollMs: number;
  reconnectMinMs?: number;
  reconnectMaxMs?: number;
  maxDeadlinesPerQueue?: number;
  /** Added to every moment so a timer never fires before the row is claimable. */
  deadlineSlackMs?: number;
  /** Moments are rounded up to this grain; jobs due together share a poll. */
  deadlineResolutionMs?: number;
  /** While listening, read every queue again this often (clock resync). */
  resyncMs?: number;
  timers?: QueueWakeTimers;
};

export type QueueWakeState = 'stopped' | 'connecting' | 'listening' | 'disconnected';

/** One listener's read queue: requests made while a read runs wait for it
 * and are merged into the next read; nothing of it outlives the listener. */
type QueueWakeReader = {
  client: QueueWakeListenClient;
  pending: Set<string>;
  /** Queues polled after their read (a horizon refill). */
  pollAfter: Set<string>;
  running: boolean;
};

const MAX_TIMER_MS = 2_147_483_647;

const realTimers: QueueWakeTimers = {
  now: () => performance.now(),
  setTimeout: (fn, ms) => {
    const handle = setTimeout(fn, ms);
    handle.unref?.();
    return handle;
  },
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

export class QueueWaker {
  private readonly queues: ReadonlySet<string>;
  private readonly timers: QueueWakeTimers;
  private readonly reconnectMinMs: number;
  private readonly reconnectMaxMs: number;
  private readonly maxDeadlines: number;
  private readonly slackMs: number;
  private readonly resolutionMs: number;
  private current: QueueWakeState = 'stopped';
  private client: QueueWakeListenClient | null = null;
  private generation = 0;
  private backoffMs: number;
  private fallbackTimer: unknown = null;
  private reconnectTimer: unknown = null;
  private deadlineTimer: unknown = null;
  private resyncTimer: unknown = null;
  private readonly resyncMs: number;
  private deadlineTimerAt = Number.POSITIVE_INFINITY;
  /** Database clock minus timer clock, measured at the end of a read: never
   * larger than the truth, so a mapped moment is never early. Null until the
   * first read of a connection. */
  private offsetMs: number | null = null;
  /** Notices that arrived before this connection's first read. */
  private early: QueueWakeNotice[] = [];
  /** Per running reply (job id): its queue and lease end (timer clock), set
   * ONLY by the holder's own claim or renewal notices (commit order: the
   * latest is the truth, shorter or longer) and removed by its release. A
   * hint or a read never changes it: they only add advisory checks (plain
   * moments), so the true end stays armed whatever they say. */
  private readonly leases = new Map<string, { queue: string; local: number }>();
  /** Advisory checks per holder (job id), from hints and reads: polls at
   * `next`, then again at `last` if later. Never a lease end: they only add
   * checks, and the holder's release removes them. Bounded (overflow becomes
   * a plain moment). */
  private readonly advisory = new Map<string, { queue: string; next: number; last: number }>();
  /** Holders a reply is known to wait for (hints, reads; bounded, oldest
   * dropped): their release polls at once. Losing one costs only speed. */
  private readonly waitedOn = new Set<string>();
  /** Replies released on this connection (bounded): a later hint or read of
   * one adds no advisory check (it could only be a wasted poll). */
  private readonly released = new Set<string>();
  /** Notices dropped because the early buffer was full: read again. */
  private earlyOverflow = false;
  /** Counts horizon cuts; a read keeps a cut made after it was sent. */
  private cuts = 0;
  private readonly cutAt = new Map<string, number>();
  /** Per queue: armed moments (timer clock, rounded up, sorted, unique). */
  private readonly deadlines = new Map<string, number[]>();
  /** Per queue: moments after this were cut; a read runs when it passes. */
  private readonly horizons = new Map<string, number>();
  /** Reads (horizon refills, resync) of the current listener, one at a time. */
  private reader: QueueWakeReader | null = null;

  constructor(private readonly options: QueueWakerOptions) {
    this.queues = new Set(options.queues);
    this.timers = options.timers ?? realTimers;
    this.reconnectMinMs = Math.max(1, options.reconnectMinMs ?? 1_000);
    this.reconnectMaxMs = Math.max(this.reconnectMinMs, options.reconnectMaxMs ?? 30_000);
    this.maxDeadlines = Math.max(1, options.maxDeadlinesPerQueue ?? 256);
    this.slackMs = Math.max(0, options.deadlineSlackMs ?? 15);
    this.resolutionMs = Math.max(1, options.deadlineResolutionMs ?? 50);
    this.resyncMs = Math.max(1_000, options.resyncMs ?? 600_000);
    this.backoffMs = this.reconnectMinMs;
  }

  get state(): QueueWakeState {
    return this.current;
  }

  /** Armed moments for a queue, in timer-clock ms (test seam). */
  pendingDeadlines(queue: string): number[] {
    return [...(this.deadlines.get(queue) ?? [])];
  }

  /** Advisory checks held by holder (test seam). */
  pendingAdvisory(): number {
    return this.advisory.size;
  }

  /** Reply lease ends held by job (test seam). */
  pendingLeases(): number {
    return this.leases.size;
  }

  /** Whether a reply's lease end is held (test seam). */
  hasLease(jobId: string): boolean {
    return this.leases.has(jobId);
  }

  /** The queue's horizon, if its list was cut (test seam). */
  horizon(queue: string): number | null {
    return this.horizons.get(queue) ?? null;
  }

  start(): void {
    if (this.current !== 'stopped') return;
    this.current = 'disconnected';
    this.pollAll('start');
    this.armFallback();
    void this.connectOnce();
  }

  async stop(): Promise<void> {
    if (this.current === 'stopped') return;
    this.current = 'stopped';
    this.generation += 1;
    this.reader = null;
    for (const timer of [this.fallbackTimer, this.reconnectTimer, this.deadlineTimer, this.resyncTimer]) {
      if (timer !== null) this.timers.clearTimeout(timer);
    }
    this.resyncTimer = null;
    this.fallbackTimer = null;
    this.reconnectTimer = null;
    this.deadlineTimer = null;
    this.deadlineTimerAt = Number.POSITIVE_INFINITY;
    this.resetMoments();
    const client = this.client;
    this.client = null;
    if (client) this.destroy(client, true);
  }

  private resetMoments(): void {
    this.deadlines.clear();
    this.leases.clear();
    this.advisory.clear();
    this.waitedOn.clear();
    this.released.clear();
    this.horizons.clear();
    this.cutAt.clear();
    this.earlyOverflow = false;
    this.offsetMs = null;
    this.early = [];
  }

  private pollAll(reason: QueueWakePollReason): void {
    for (const queue of this.queues) this.options.poll(queue, reason);
  }

  private armFallback(): void {
    if (this.fallbackTimer !== null) this.timers.clearTimeout(this.fallbackTimer);
    this.fallbackTimer = null;
    if (this.current === 'stopped') return;
    const interval = this.current === 'listening' ? this.options.fallbackMs : this.options.disconnectedPollMs;
    this.fallbackTimer = this.timers.setTimeout(() => {
      this.fallbackTimer = null;
      if (this.current === 'stopped') return;
      this.pollAll('fallback');
      this.armFallback();
    }, Math.max(1, interval));
  }

  private destroy(client: QueueWakeListenClient, reason: Error | true): void {
    try {
      client.release(reason);
    } catch {
      // Already released by the pool's own error handling.
    }
  }

  private async connectOnce(): Promise<void> {
    if (this.current === 'stopped') return;
    const generation = ++this.generation;
    this.current = 'connecting';
    let client: QueueWakeListenClient;
    try {
      client = await this.options.connect();
    } catch {
      if (generation !== this.generation) return;
      this.current = 'disconnected';
      console.warn('[workers] queue wake listener could not connect; polling every second');
      this.scheduleReconnect();
      return;
    }
    // stop() and lost() both move the generation on, so this also covers a
    // stop while connect() was pending.
    if (generation !== this.generation) {
      this.destroy(client, true);
      return;
    }
    this.client = client;
    // Moments are re-read below; nothing is carried over a reconnect.
    this.resetMoments();
    this.armDeadlineTimer();
    client.onNotification((payload, channel) => {
      if (this.client === client) this.onNotification(payload, channel);
    });
    client.onLost((error) => this.lost(client, error));
    try {
      await client.query(`LISTEN ${QUEUE_WAKE_CHANNEL}`);
      if (this.client !== client) return;
      const sentAt = this.cuts;
      const upcoming = await client.query(QUEUE_WAKE_UPCOMING_SQL, [[...this.queues], this.maxDeadlines]);
      if (this.client !== client) return;
      this.applyRead(upcoming.rows, [...this.queues], sentAt);
    } catch (error) {
      this.lost(client, error instanceof Error ? error : new Error('queue wake listener failed'));
      return;
    }
    this.reader = { client, pending: new Set(), pollAfter: new Set(), running: false };
    const early = this.early;
    const overflow = this.earlyOverflow;
    this.early = [];
    this.earlyOverflow = false;
    for (const notice of early) this.onNotice(notice);
    // Some were dropped: what they named is committed, so a read finds it.
    if (overflow) this.requestRead([...this.queues], true);
    this.current = 'listening';
    this.backoffMs = this.reconnectMinMs;
    this.armFallback();
    this.armResync(client);
    this.pollAll('listen');
  }

  /** The offset is measured on every read; a slow periodic read keeps it
   * true over days of listening (and re-reads anything a cap cut). */
  private armResync(client: QueueWakeListenClient): void {
    if (this.resyncTimer !== null) this.timers.clearTimeout(this.resyncTimer);
    this.resyncTimer = this.timers.setTimeout(() => {
      this.resyncTimer = null;
      if (this.client !== client || this.current !== 'listening') return;
      this.armResync(client);
      this.requestRead([...this.queues], false);
    }, this.resyncMs);
  }

  private lost(client: QueueWakeListenClient, error?: Error): void {
    if (this.client !== client) return;
    this.client = null;
    this.reader = null;
    this.generation += 1;
    this.destroy(client, error ?? true);
    if (this.current === 'stopped') return;
    this.current = 'disconnected';
    console.warn('[workers] queue wake listener lost; polling every second until it reconnects');
    this.armFallback();
    this.scheduleReconnect();
  }

  private scheduleReconnect(): void {
    if (this.current === 'stopped') return;
    if (this.reconnectTimer !== null) this.timers.clearTimeout(this.reconnectTimer);
    const delay = this.backoffMs;
    this.backoffMs = Math.min(this.reconnectMaxMs, this.backoffMs * 2);
    this.reconnectTimer = this.timers.setTimeout(() => {
      this.reconnectTimer = null;
      void this.connectOnce();
    }, delay);
  }

  private onNotification(payload: string | undefined, channel: string): void {
    if (channel !== QUEUE_WAKE_CHANNEL) return;
    const wake = parseQueueWakePayload(payload);
    if (!wake || !this.queues.has(wake.queue)) return;
    if (this.offsetMs === null) {
      // Before this connection's first read: the read that follows sees the
      // row anyway; keep the notice so its moment is armed with the offset.
      if (this.early.length < this.maxDeadlines * this.queues.size) this.early.push(wake);
      else this.earlyOverflow = true;
      return;
    }
    this.onNotice(wake);
  }

  private onNotice(notice: QueueWakeNotice): void {
    if (notice.leaseId === undefined) this.onMoment(notice.queue, notice.dueMs, notice.dueNow === true);
    else if (notice.hint) {
      this.onAdvisoryLease(notice.queue, notice.leaseId, notice.dueMs);
      this.armDeadlineTimer();
    } else this.onLease(notice.queue, notice.leaseId, notice.dueMs, notice.dueNow === true);
  }

  private passed(dueMs: number): boolean {
    return dueMs - (this.offsetMs ?? 0) <= this.timers.now();
  }

  /** The holder's own lease end (claim or renewal: replaces any earlier one
   * for that job, shorter or longer), or its release (0). Notices arrive in
   * commit order and only the current attempt sends them (its token guards
   * every settle and renewal), so the latest is the truth. A passed end
   * polls at once; a release polls when it carries a wake (it saw a reply
   * waiting) or a reply is known to wait for this holder. */
  private onLease(queue: string, leaseId: string, dueMs: number, dueNow: boolean): void {
    this.leases.delete(leaseId);
    if (dueMs === 0) {
      this.advisory.delete(leaseId);
      this.remember(this.released, leaseId);
      const waited = this.waitedOn.delete(leaseId);
      if (dueNow || waited) this.options.poll(queue, 'notify');
    } else {
      this.released.delete(leaseId); // a new attempt of the same job
      if (this.passed(dueMs)) this.options.poll(queue, 'notify');
      else if (this.leases.size < this.maxDeadlines * this.queues.size) this.leases.set(leaseId, { queue, local: this.toLocal(dueMs) });
      else this.addDeadline(queue, this.toLocal(dueMs)); // never lost: an advisory check at the end
    }
    this.armDeadlineTimer();
  }

  /** A waiting reply's view of a holder's lease end (a hint) or a read's
   * lease row: a snapshot, maybe older or newer than the holder's latest.
   * It marks that a reply waits, and adds an advisory check at that moment
   * unless the holder's own end is known (that end is the truth) or the
   * holder was released. It never changes a lease end. */
  private onAdvisoryLease(queue: string, leaseId: string, dueMs: number): void {
    if (this.released.has(leaseId)) return;
    this.remember(this.waitedOn, leaseId);
    if (this.leases.has(leaseId) || this.passed(dueMs)) return;
    const local = this.toLocal(dueMs);
    const existing = this.advisory.get(leaseId);
    if (existing) {
      existing.next = Math.min(existing.next, local);
      existing.last = Math.max(existing.last, local);
    } else if (this.advisory.size < this.maxDeadlines * this.queues.size) {
      this.advisory.set(leaseId, { queue, next: local, last: local });
    } else {
      this.addDeadline(queue, local);
    }
  }

  private remember(set: Set<string>, id: string): void {
    set.delete(id);
    set.add(id);
    if (set.size > this.maxDeadlines * this.queues.size) {
      const oldest = set.values().next().value;
      if (oldest !== undefined) set.delete(oldest);
    }
  }

  /** A claimable moment from a notice: poll now if it has passed, else arm it. */
  private onMoment(queue: string, dueMs: number, dueNow: boolean): void {
    // Due when written: due now. Otherwise the offset is never larger than
    // the truth, so a moment that maps to now or earlier has passed on the
    // database clock too: claim at once.
    if (dueNow || this.passed(dueMs)) {
      this.options.poll(queue, 'notify');
      return;
    }
    this.addDeadline(queue, this.toLocal(dueMs));
    this.armDeadlineTimer();
  }

  /** Database epoch ms to a rounded-up timer-clock moment. */
  private toLocal(dueMs: number): number {
    const raw = dueMs - (this.offsetMs ?? 0) + this.slackMs;
    return Math.ceil(raw / this.resolutionMs) * this.resolutionMs;
  }

  /** `sentAt`: the cut count when the read was sent; a cut made after it
   * (by notices that arrived while it ran) is kept. */
  private applyRead(rows: Array<Record<string, unknown>>, queues: string[], sentAt: number): void {
    const receivedAt = this.timers.now();
    const dbNow = Number(rows[0]?.db_now_ms);
    if (Number.isFinite(dbNow)) this.offsetMs = dbNow - receivedAt;
    const runs = new Map<string, number[]>();
    const leases = new Map<string, number[]>();
    const leaseRows: Array<{ queue: string; leaseId: string; dueMs: number }> = [];
    for (const row of rows) {
      const queue = typeof row.queue === 'string' ? row.queue : null;
      const dueMs = Number(row.due_ms);
      if (!queue || !this.queues.has(queue) || !Number.isFinite(dueMs)) continue;
      if (row.kind === 'lease' && typeof row.lease_id === 'string') {
        leaseRows.push({ queue, leaseId: row.lease_id, dueMs });
        continue;
      }
      const into = row.kind === 'lease' ? leases : runs;
      const list = into.get(queue) ?? [];
      list.push(this.toLocal(dueMs));
      into.set(queue, list);
    }
    for (const queue of queues) {
      const queueRuns = runs.get(queue) ?? [];
      // A full read was cut by its LIMIT: what lies past its last run time is
      // read again when that moment passes.
      // A cut made while it ran (notices it did not see) stays: the lower
      // horizon wins, so nothing past either is left unread.
      const read = queueRuns.length >= this.maxDeadlines ? Math.max(...queueRuns) : undefined;
      const kept = (this.cutAt.get(queue) ?? -1) >= sentAt ? this.horizons.get(queue) : undefined;
      const horizon = read === undefined ? kept : kept === undefined ? read : Math.min(read, kept);
      if (horizon === undefined) this.horizons.delete(queue);
      else this.horizons.set(queue, horizon);
      for (const local of [...queueRuns, ...(leases.get(queue) ?? [])]) this.addDeadline(queue, local);
    }
    for (const lease of leaseRows) this.onAdvisoryLease(lease.queue, lease.leaseId, lease.dueMs);
    this.armDeadlineTimer();
  }

  private addDeadline(queue: string, local: number): void {
    const horizon = this.horizons.get(queue);
    if (horizon !== undefined && local > horizon) return; // the next read covers it
    const list = this.deadlines.get(queue) ?? [];
    if (list.includes(local)) return;
    let index = list.length;
    while (index > 0 && list[index - 1]! > local) index -= 1;
    list.splice(index, 0, local);
    if (list.length > this.maxDeadlines) {
      list.pop();
      this.horizons.set(queue, list[list.length - 1]!);
      this.cutAt.set(queue, ++this.cuts);
    }
    this.deadlines.set(queue, list);
  }

  private armDeadlineTimer(): void {
    let earliest = Number.POSITIVE_INFINITY;
    for (const list of this.deadlines.values()) if (list.length > 0 && list[0]! < earliest) earliest = list[0]!;
    for (const lease of this.leases.values()) if (lease.local < earliest) earliest = lease.local;
    for (const check of this.advisory.values()) if (check.next < earliest) earliest = check.next;
    if (earliest === this.deadlineTimerAt && this.deadlineTimer !== null) return;
    if (this.deadlineTimer !== null) this.timers.clearTimeout(this.deadlineTimer);
    this.deadlineTimer = null;
    this.deadlineTimerAt = earliest;
    if (!Number.isFinite(earliest) || this.current === 'stopped') return;
    const wait = Math.min(MAX_TIMER_MS, Math.max(0, earliest - this.timers.now()));
    this.deadlineTimer = this.timers.setTimeout(() => {
      this.deadlineTimer = null;
      this.deadlineTimerAt = Number.POSITIVE_INFINITY;
      this.fireDeadlines();
    }, wait);
  }

  private fireDeadlines(): void {
    if (this.current === 'stopped') return;
    const now = this.timers.now();
    const polled = new Set<string>();
    const poll = (queue: string) => {
      if (polled.has(queue)) return;
      polled.add(queue);
      this.options.poll(queue, 'deadline');
    };
    for (const [leaseId, lease] of this.leases) {
      if (lease.local > now) continue;
      this.leases.delete(leaseId);
      poll(lease.queue);
    }
    for (const [leaseId, check] of this.advisory) {
      if (check.next > now) continue;
      poll(check.queue);
      if (check.last > now) check.next = check.last;
      else this.advisory.delete(leaseId);
    }
    for (const [queue, list] of this.deadlines) {
      let due = 0;
      while (due < list.length && list[due]! <= now) due += 1;
      if (due > 0) {
        list.splice(0, due);
        if (!polled.has(queue)) {
          polled.add(queue);
          this.options.poll(queue, 'deadline');
        }
      }
      const horizon = this.horizons.get(queue);
      if (horizon !== undefined && horizon <= now) {
        this.horizons.delete(queue);
        this.refill(queue);
      }
    }
    this.armDeadlineTimer();
  }

  /** The horizon passed: read the queue's next run times and leases, then
   * poll it (a run time that passed between the horizon poll and the read is
   * in neither). Disconnected: the reconnect reads every queue again. */
  private refill(queue: string): void {
    this.requestRead([queue], true);
  }

  /** Queue a read on the current listener. Reads never overlap: a request
   * made while one runs is merged into the next. */
  private requestRead(queues: string[], pollAfter: boolean): void {
    const reader = this.reader;
    if (!reader) return;
    for (const queue of queues) {
      reader.pending.add(queue);
      if (pollAfter) reader.pollAfter.add(queue);
    }
    if (reader.running) return;
    reader.running = true;
    void this.drain(reader);
  }

  private async drain(reader: QueueWakeReader): Promise<void> {
    try {
      await Promise.resolve(); // requests made in the same turn share the read
      while (this.reader === reader && reader.pending.size > 0) {
        const queues = [...reader.pending];
        reader.pending.clear();
        const polls = queues.filter((queue) => reader.pollAfter.delete(queue));
        await this.read(reader.client, queues);
        // A lost listener's read is dropped whole: the new one reads again.
        if (this.reader !== reader) return;
        for (const queue of polls) this.options.poll(queue, 'deadline');
      }
    } finally {
      reader.running = false;
    }
  }

  private async read(client: QueueWakeListenClient, queues: string[]): Promise<void> {
    try {
      const sentAt = this.cuts;
      const upcoming = await client.query(QUEUE_WAKE_UPCOMING_SQL, [queues, this.maxDeadlines]);
      if (this.client === client) this.applyRead(upcoming.rows, queues, sentAt);
    } catch (error) {
      this.lost(client, error instanceof Error ? error : new Error('queue wake read failed'));
    }
  }
}

export type QueuePollDispatcherOptions<Q extends string> = {
  /** The worker's in-flight claim polls by queue (shared with its drain). */
  inFlight: Map<Q, Promise<void>>;
  /** One claim poll; `retry` is true for the poll a failure scheduled.
   * Resolves true when it stopped at capacity: work may be waiting. */
  run(queue: Q, retry: boolean): Promise<boolean | void>;
  isRunning(): boolean;
  /** Wake mode: no fixed loop polls again, so a failed poll is retried. */
  retryOnFailure(): boolean;
  /** Delay before a failed poll is retried (default 1 s, the old cadence). */
  retryMs?: number;
  timers?: QueueWakeTimers;
  /** Once per failure streak of a queue. */
  onFailing?(queue: Q): void;
  /** Once when a failing queue polls successfully again. */
  onRecovered?(queue: Q): void;
};

/**
 * One claim poll per queue at a time. A wake that lands while its queue's
 * poll is in flight polls once more after it (the poll may have read before
 * the new row committed); a fixed-loop tick keeps the old skip. A poll that
 * fails (a lost database connection, say) is retried after 1 s while the
 * waker runs, with one timer per queue however many polls fail, and logged
 * once per failure streak. Other wakes (fallback, notices) still poll during
 * a streak; any success ends it and cancels the retry. A finished job polls
 * its queue again (released) only when the queue's last poll stopped at
 * capacity, so work may be waiting for that slot; otherwise new work arrives
 * by its own notice, a run time or the fallback.
 */
export class QueuePollDispatcher<Q extends string> {
  private readonly again = new Set<Q>();
  private readonly failing = new Set<Q>();
  private readonly retryTimers = new Map<Q, unknown>();
  /** Queues whose last poll stopped at capacity. */
  private readonly full = new Set<Q>();
  /** Queues where a slot freed while their poll was still in flight. */
  private readonly freedInFlight = new Set<Q>();
  private readonly timers: QueueWakeTimers;
  private readonly retryMs: number;

  constructor(private readonly options: QueuePollDispatcherOptions<Q>) {
    this.timers = options.timers ?? realTimers;
    this.retryMs = Math.max(1, options.retryMs ?? 1_000);
  }

  dispatch(queue: Q, coalesce: boolean, retry = false): void {
    if (!this.options.isRunning()) return;
    const { inFlight } = this.options;
    if (inFlight.has(queue)) {
      if (coalesce) this.again.add(queue);
      return;
    }
    let started: Promise<boolean | void>;
    try {
      started = this.options.run(queue, retry);
    } catch (error) {
      started = Promise.reject(error);
    }
    let promise!: Promise<void>;
    // One reaction settles the poll: it leaves the in-flight map, reports,
    // and drains a coalesced wake in the same microtask, so a release can
    // never land between the report and the in-flight removal.
    const settle = (ok: boolean, full: boolean): void => {
      if (inFlight.get(queue) === promise) inFlight.delete(queue);
      if (!this.options.isRunning()) {
        this.forget(queue); // settled after stop: no log, no retry, no marks
        return;
      }
      try {
        if (ok) this.succeeded(queue, full);
        else this.failed(queue);
      } finally {
        if (this.again.delete(queue)) this.dispatch(queue, true);
      }
    };
    promise = started.then((full) => settle(true, full === true), () => settle(false, false));
    inFlight.set(queue, promise);
  }

  /** A slot of the queue freed (a job finished): poll only if the last poll
   * stopped at capacity. */
  released(queue: Q): void {
    if (this.options.inFlight.has(queue)) {
      // The poll that claimed this job may not have reported yet: decide
      // when it does (it polls again only if it stopped at capacity).
      this.freedInFlight.add(queue);
      return;
    }
    if (!this.full.delete(queue)) return;
    this.dispatch(queue, true);
  }

  private forget(queue: Q): void {
    this.again.delete(queue);
    this.failing.delete(queue);
    this.full.delete(queue);
    this.freedInFlight.delete(queue);
    const timer = this.retryTimers.get(queue);
    if (timer !== undefined) this.timers.clearTimeout(timer);
    this.retryTimers.delete(queue);
  }

  /** Clears the retry timers, coalesced wakes and capacity marks (worker stop). */
  stop(): void {
    for (const timer of this.retryTimers.values()) this.timers.clearTimeout(timer);
    this.retryTimers.clear();
    this.again.clear();
    this.failing.clear();
    this.full.clear();
    this.freedInFlight.clear();
  }

  private succeeded(queue: Q, full: boolean): void {
    const freed = this.freedInFlight.delete(queue);
    if (full && freed) {
      this.full.delete(queue);
      this.again.add(queue); // a slot already freed: poll again when this one ends
    } else if (full) this.full.add(queue);
    else this.full.delete(queue);
    const timer = this.retryTimers.get(queue);
    if (timer !== undefined) {
      this.timers.clearTimeout(timer);
      this.retryTimers.delete(queue);
    }
    if (this.failing.delete(queue)) this.options.onRecovered?.(queue);
  }

  private failed(queue: Q): void {
    this.freedInFlight.delete(queue);
    if (!this.failing.has(queue)) {
      this.failing.add(queue);
      this.options.onFailing?.(queue);
    }
    if (!this.options.isRunning() || !this.options.retryOnFailure() || this.retryTimers.has(queue)) return;
    this.retryTimers.set(queue, this.timers.setTimeout(() => {
      this.retryTimers.delete(queue);
      this.dispatch(queue, true, true);
    }, this.retryMs));
  }
}
