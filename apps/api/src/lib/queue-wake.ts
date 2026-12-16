/**
 * Job queue wake-up. Every write that makes a job due (or gives it a run
 * time) sends `pg_notify` on QUEUE_WAKE_CHANNEL in the same statement or
 * transaction as the write (queue-wake-sql.ts), so the notice is delivered
 * only after the row commits. The worker holds one LISTEN connection, taken
 * from the ordinary pool (app-database-pool-budget.ts), and:
 *
 * - polls a queue at once when a notice says a job is due now;
 * - arms a timer for a notice's future run time, rounded up so it never
 *   fires before the job is due (retries, deferrals, delayed and scheduled
 *   jobs keep their run time to well within a second);
 * - on every (re)connect: LISTEN, read the upcoming run times already in the
 *   table, then poll every queue, so nothing committed while it was not
 *   listening is missed;
 * - polls every queue on a slow fallback (10 s) while listening, and every
 *   second while it is not, so a lost notice or a lost connection costs at
 *   most the old one-second delay until the listener is back.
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

/** The next pending run times per queue (due ones are taken by the poll that
 * follows). `$1` the queues, `$2` how many per queue. Served by the
 * (status, queue, run_at) poll index. */
export const QUEUE_WAKE_UPCOMING_SQL = `SELECT q.queue, d.delay_ms
FROM unnest($1::text[]) AS q(queue)
CROSS JOIN LATERAL (
  SELECT GREATEST(0, ceil(extract(epoch FROM (job.run_at - clock_timestamp())) * 1000))::bigint AS delay_ms
  FROM job_queue job
  WHERE job.status = 'pending' AND job.queue = q.queue AND job.run_at > clock_timestamp()
  ORDER BY job.run_at
  LIMIT $2
) d`;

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

/** `<queue>:<delay ms>`; a queue name may itself contain colons. */
export function parseQueueWakePayload(payload: string | undefined): { queue: string; delayMs: number } | null {
  if (!payload) return null;
  const at = payload.lastIndexOf(':');
  if (at <= 0) return null;
  const digits = payload.slice(at + 1);
  if (!/^\d{1,15}$/.test(digits)) return null;
  return { queue: payload.slice(0, at), delayMs: Number(digits) };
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
  /** Added to every run time so a timer never fires before the row is due. */
  deadlineSlackMs?: number;
  /** Run times are rounded up to this grain; jobs due together share a poll. */
  deadlineResolutionMs?: number;
  timers?: QueueWakeTimers;
};

export type QueueWakeState = 'stopped' | 'connecting' | 'listening' | 'disconnected';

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
  private deadlineTimerAt = Number.POSITIVE_INFINITY;
  private readonly deadlines = new Map<string, number[]>();
  private readonly truncated = new Set<string>();
  private readonly refilling = new Set<string>();

  constructor(private readonly options: QueueWakerOptions) {
    this.queues = new Set(options.queues);
    this.timers = options.timers ?? realTimers;
    this.reconnectMinMs = Math.max(1, options.reconnectMinMs ?? 1_000);
    this.reconnectMaxMs = Math.max(this.reconnectMinMs, options.reconnectMaxMs ?? 30_000);
    this.maxDeadlines = Math.max(1, options.maxDeadlinesPerQueue ?? 256);
    this.slackMs = Math.max(0, options.deadlineSlackMs ?? 15);
    this.resolutionMs = Math.max(1, options.deadlineResolutionMs ?? 50);
    this.backoffMs = this.reconnectMinMs;
  }

  get state(): QueueWakeState {
    return this.current;
  }

  /** Armed run times for a queue, in timer-clock ms (test seam). */
  pendingDeadlines(queue: string): number[] {
    return [...(this.deadlines.get(queue) ?? [])];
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
    for (const timer of [this.fallbackTimer, this.reconnectTimer, this.deadlineTimer]) {
      if (timer !== null) this.timers.clearTimeout(timer);
    }
    this.fallbackTimer = null;
    this.reconnectTimer = null;
    this.deadlineTimer = null;
    this.deadlineTimerAt = Number.POSITIVE_INFINITY;
    this.deadlines.clear();
    this.truncated.clear();
    const client = this.client;
    this.client = null;
    if (client) this.destroy(client, true);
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
    if (generation !== this.generation || this.current === 'stopped') {
      this.destroy(client, true);
      return;
    }
    this.client = client;
    client.onNotification((payload, channel) => {
      if (this.client === client) this.onNotification(payload, channel);
    });
    client.onLost((error) => this.lost(client, error));
    // Run times are re-read below; nothing is carried over a reconnect.
    this.deadlines.clear();
    this.truncated.clear();
    this.armDeadlineTimer();
    try {
      await client.query(`LISTEN ${QUEUE_WAKE_CHANNEL}`);
      if (this.client !== client) return;
      const upcoming = await client.query(QUEUE_WAKE_UPCOMING_SQL, [[...this.queues], this.maxDeadlines]);
      if (this.client !== client) return;
      this.addUpcoming(upcoming.rows, [...this.queues]);
    } catch (error) {
      this.lost(client, error instanceof Error ? error : new Error('queue wake listener failed'));
      return;
    }
    this.current = 'listening';
    this.backoffMs = this.reconnectMinMs;
    this.armFallback();
    this.pollAll('listen');
  }

  private lost(client: QueueWakeListenClient, error?: Error): void {
    if (this.client !== client) return;
    this.client = null;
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
    if (wake.delayMs === 0) {
      this.options.poll(wake.queue, 'notify');
      return;
    }
    this.addDeadline(wake.queue, wake.delayMs);
    this.armDeadlineTimer();
  }

  private addUpcoming(rows: Array<Record<string, unknown>>, queues: string[]): void {
    const counts = new Map<string, number>();
    for (const row of rows) {
      const queue = typeof row.queue === 'string' ? row.queue : null;
      const delayMs = Number(row.delay_ms);
      if (!queue || !this.queues.has(queue) || !Number.isFinite(delayMs) || delayMs < 0) continue;
      counts.set(queue, (counts.get(queue) ?? 0) + 1);
      this.addDeadline(queue, delayMs);
    }
    for (const queue of queues) {
      if ((counts.get(queue) ?? 0) >= this.maxDeadlines) this.truncated.add(queue);
    }
    this.armDeadlineTimer();
  }

  private addDeadline(queue: string, delayMs: number): void {
    const raw = this.timers.now() + delayMs + this.slackMs;
    const due = Math.ceil(raw / this.resolutionMs) * this.resolutionMs;
    const list = this.deadlines.get(queue) ?? [];
    if (list.includes(due)) return;
    if (list.length >= this.maxDeadlines) {
      this.truncated.add(queue);
      if (due >= list[list.length - 1]!) return;
      list.pop();
    }
    let index = list.length;
    while (index > 0 && list[index - 1]! > due) index -= 1;
    list.splice(index, 0, due);
    this.deadlines.set(queue, list);
  }

  private armDeadlineTimer(): void {
    let earliest = Number.POSITIVE_INFINITY;
    for (const list of this.deadlines.values()) if (list.length > 0 && list[0]! < earliest) earliest = list[0]!;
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
    for (const [queue, list] of this.deadlines) {
      let due = 0;
      while (due < list.length && list[due]! <= now) due += 1;
      if (due === 0) continue;
      list.splice(0, due);
      this.options.poll(queue, 'deadline');
      if (list.length === 0 && this.truncated.has(queue)) {
        this.truncated.delete(queue);
        void this.refill(queue);
      }
    }
    this.armDeadlineTimer();
  }

  /** A capped list drained: read the next run times for that queue. */
  private async refill(queue: string): Promise<void> {
    const client = this.client;
    if (!client || this.refilling.has(queue)) return;
    this.refilling.add(queue);
    try {
      const upcoming = await client.query(QUEUE_WAKE_UPCOMING_SQL, [[queue], this.maxDeadlines]);
      if (this.client === client) this.addUpcoming(upcoming.rows, [queue]);
    } catch (error) {
      this.lost(client, error instanceof Error ? error : new Error('queue wake read failed'));
    } finally {
      this.refilling.delete(queue);
    }
  }
}
