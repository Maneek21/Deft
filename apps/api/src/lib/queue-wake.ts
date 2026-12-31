/**
 * Job queue wake-up. Every write that makes a job pending sends `pg_notify`
 * on QUEUE_WAKE_CHANNEL in the same statement or transaction as the write
 * (queue-wake-sql.ts), so the notice is delivered only after the row
 * commits. The worker holds one LISTEN connection, its own client outside
 * every pool, opened only when the server allows at least 21 connections
 * (app-database-pool-budget.ts; otherwise no listener and the old 1 s loop),
 * and keeps ONE next check per queue:
 *
 * - a claim poll that ends empty reports, from the same claim statement
 *   (queues.ts dequeueJob), the queue's nearest database moment: the next
 *   future run time, or the next live lease end (a reply waiting for its
 *   space is claimable then), at most 10 s ahead. The database alone
 *   decides what is claimable; the worker only learns when to look again;
 * - a notice or a report can only bring a queue's next check EARLIER
 *   (min); nothing moves it later, so a wake delivered while a poll is in
 *   flight is never erased. A check that fires is spent; the poll it causes
 *   reports the next one. A due notice (`!`, or a moment already passed)
 *   polls at once;
 * - polls every queue on a FIXED 10 s schedule from start, whatever the
 *   notices, reports or connection state (never reset or postponed), and
 *   every second while not listening. These polls first look at all queues in
 *   one statement (QueueFallbackLook) and claim only from those with a due
 *   job; on (re)connect it LISTENs, then polls
 *   every queue once, which reports each queue's nearest moment again. A
 *   moment at or after the next fallback needs no check of its own;
 * - proves the listener hears: after its LISTENs, and then every 30 s, it
 *   sends a self-ping (NOTIFY on a channel only this process LISTENs on,
 *   through an ordinary pooled connection) and must hear that exact token
 *   within 5 s. Until the first one is heard the 1 s loop runs; a missed one
 *   (a silent socket, a hung send or LISTEN) destroys the session, polls at
 *   once, returns to the 1 s loop and reconnects with backoff. A silent
 *   listener is found within 35 s.
 *
 * Moments are mapped to the timer clock through an offset measured on every
 * report (never larger than the truth, so a check is never early). Holds no
 * per-job or per-lease memory and no lists of moments: one moment per queue.
 * Pure: no database or environment import, tested with fake connections and
 * timers (test/speed-queue-wake.test.ts).
 */

export const QUEUE_WAKE_CHANNEL = 'deft_job_queue_wake';

/** Fallback poll while listening. Under the worker heartbeat (15 s, queue-health.ts). */
export const QUEUE_WAKE_DEFAULT_FALLBACK_MS = 10_000;
const QUEUE_WAKE_MAX_FALLBACK_MS = 12_000;
/** Poll interval while the listener is down: the old fixed loop. */
export const QUEUE_WAKE_DISCONNECTED_POLL_MS = 1_000;
/** A self-ping every 30 s (120 an hour), each heard within 5 s: a silent listener is found within 35 s. */
export const QUEUE_WAKE_LIVENESS_INTERVAL_MS = 30_000;
export const QUEUE_WAKE_LIVENESS_TIMEOUT_MS = 5_000;
/** A connect that has not returned by then is given up (its late connection is released). */
const QUEUE_WAKE_CONNECT_TIMEOUT_MS = 15_000;
/** LISTEN takes an identifier: the self-ping channel must be a plain lower-case one. */
const PING_CHANNEL_PATTERN = /^[a-z_][a-z0-9_]{0,62}$/;

/** Why the waker is not in LISTEN mode; each has one fixed log line. */
type QueueWakeDownReason = 'connect' | 'lost' | 'missed' | 'unavailable';

/**
 * Thrown by the connect function when the listener must not be opened (the
 * server's max_connections is below 21 or could not be read): the waker then
 * keeps the old 1 s loop for the life of the process and never retries.
 */
export class QueueWakeUnavailableError extends Error {
  constructor() {
    super('queue wake listener unavailable');
    this.name = 'QueueWakeUnavailableError';
  }
}

/**
 * When the claim statement was sent and its answer received, on the waker's
 * timer clock (performance.now() in production). The database read its
 * clock between the two, so the true offset (database minus timer clock)
 * lies within [dbNow - receivedAt, dbNow - sentAt].
 */
export type QueueClaimTiming = { sentAt: number; receivedAt: number };

/** A queue's nearest database moment, reported by an empty claim. */
export type QueueNextListener = (queue: string, nextMs: number | null, dbNowMs: number, timing?: QueueClaimTiming) => void;
const nextListeners = new Set<QueueNextListener>();

/** Hear every queue's empty-claim report (the waker; tests). Returns the unsubscribe. */
export function onQueueNext(listener: QueueNextListener): () => void {
  nextListeners.add(listener);
  return () => { nextListeners.delete(listener); };
}

/**
 * Called by dequeueJob when a claim comes back empty, with the queue's
 * nearest moment (epoch ms on the database clock, or null) and the database
 * clock, both read in the claim statement itself, and the statement's own
 * send and receive times. Without timing, the report counts as sent and
 * received when the waker handles it.
 */
export function reportQueueNext(queue: string, nextMs: number | null, dbNowMs: number, timing?: QueueClaimTiming): void {
  for (const listener of nextListeners) {
    try {
      listener(queue, nextMs, dbNowMs, timing);
    } catch {
      // A waker's bookkeeping never fails the claim.
    }
  }
}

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
 * `!` after the moment: the row was already due when written (its run time
 * at or before the writing statement's now()), so it is due on receipt
 * whatever the clock offset says. The previous release's writers also sent
 * `@<id>` / `~<id>` lease moments and `0@<id>` releases; they are still read
 * (a moment brings the next check earlier; a plain release does nothing; a
 * release marked `!` polls now), so mixed versions keep working.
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

/**
 * The listener's liveness check: a NOTIFY of `token` on `channel` (one only
 * this process LISTENs on), sent through an ordinary pooled connection, never
 * the listener itself.
 */
export type QueueWakeSelfPing = {
  channel: string;
  send(token: string): Promise<void>;
};

/** The one connection the waker holds. db.ts adapts a dedicated pg client. */
export type QueueWakeListenClient = {
  query(text: string, values?: unknown[]): Promise<{ rows: Array<Record<string, unknown>> }>;
  onNotification(listener: (payload: string | undefined, channel: string) => void): void;
  /** The connection failed or ended. */
  onLost(listener: (error?: Error) => void): void;
  /** Always destroys the connection: a LISTENing session is never reused. */
  release(reason: Error | true): void;
  selfPing: QueueWakeSelfPing;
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
  /** The fallback's poll of every queue together (QueueFallbackLook). Without it each queue is polled on its own. */
  pollTogether?(queues: readonly string[]): void;
  fallbackMs: number;
  disconnectedPollMs: number;
  /** Optional ceiling for idle exponential backoff (1s -> 2s -> 4s -> 8s -> 10s) when LISTEN is down or unavailable. */
  disconnectedMaxPollMs?: number;
  reconnectMinMs?: number;
  reconnectMaxMs?: number;
  /** Added to every moment so a check never fires before the row is claimable. */
  deadlineSlackMs?: number;
  /** Moments are rounded up to this grain; jobs due together share a poll. */
  deadlineResolutionMs?: number;
  /** Self-ping interval (default 30 s) and how long each may take to be heard (default 5 s). */
  livenessIntervalMs?: number;
  livenessTimeoutMs?: number;
  /** How long a connect may take before it is given up (default 15 s). */
  connectTimeoutMs?: number;
  timers?: QueueWakeTimers;
};

/** 'disconnected': the 1 s loop runs (also while a new session waits for its
 * first self-ping); 'unavailable': no listener for this process, the 1 s loop only. */
export type QueueWakeState = 'stopped' | 'connecting' | 'listening' | 'disconnected' | 'unavailable';

const MAX_TIMER_MS = 2_147_483_647;
/** Numbers each waker of the process, so no two ever send the same self-ping token. */
let wakerSerial = 0;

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
  private readonly disconnectedMaxPollMs: number;
  private disconnectedIntervalMs: number;
  private readonly reconnectMinMs: number;
  private readonly reconnectMaxMs: number;
  private readonly slackMs: number;
  private readonly resolutionMs: number;
  private readonly livenessIntervalMs: number;
  private readonly livenessTimeoutMs: number;
  private readonly connectTimeoutMs: number;
  private current: QueueWakeState = 'stopped';
  /** The self-ping this session must hear next (null: none outstanding). */
  private pingToken: string | null = null;
  private pingSeq = 0;
  private lastPongTimestamp: Date | null = null;
  private readonly serial = ++wakerSerial;
  /** Gives the session up when its LISTENs or its self-ping are not done in time. */
  private livenessDeadline: unknown = null;
  /** The next self-ping. */
  private pingTimer: unknown = null;
  private connectDeadline: unknown = null;
  /** One log line per outage, however many reconnects it takes. */
  private downLogged = false;
  private client: QueueWakeListenClient | null = null;
  private generation = 0;
  private backoffMs: number;
  /** The fixed fallback: its next moment only ever advances by fallbackMs. */
  private fallbackTimer: unknown = null;
  private fallbackAt = 0;
  private disconnectedTimer: unknown = null;
  private reconnectTimer: unknown = null;
  private checkTimer: unknown = null;
  private checkTimerAt = Number.POSITIVE_INFINITY;
  /** Database clock minus timer clock: the lower bound of the sample with the
   * newest send (never larger than the truth). Null until the first report. */
  private offsetMs: number | null = null;
  /** The send time of the sample offsetMs came from; only a strictly newer send replaces it. */
  private offsetSentAt = Number.NEGATIVE_INFINITY;
  /** The one next check per queue (timer clock, rounded up). */
  private readonly next = new Map<string, number>();
  private unsubscribe: (() => void) | null = null;

  constructor(private readonly options: QueueWakerOptions) {
    this.queues = new Set(options.queues);
    this.timers = options.timers ?? realTimers;
    this.disconnectedMaxPollMs = Math.max(
      Math.max(1, options.disconnectedPollMs),
      options.disconnectedMaxPollMs ?? options.disconnectedPollMs,
    );
    this.disconnectedIntervalMs = Math.max(1, options.disconnectedPollMs);
    this.reconnectMinMs = Math.max(1, options.reconnectMinMs ?? 1_000);
    this.reconnectMaxMs = Math.max(this.reconnectMinMs, options.reconnectMaxMs ?? 30_000);
    this.slackMs = Math.max(0, options.deadlineSlackMs ?? 15);
    this.resolutionMs = Math.max(1, options.deadlineResolutionMs ?? 50);
    this.livenessIntervalMs = Math.max(1, options.livenessIntervalMs ?? QUEUE_WAKE_LIVENESS_INTERVAL_MS);
    this.livenessTimeoutMs = Math.max(1, options.livenessTimeoutMs ?? QUEUE_WAKE_LIVENESS_TIMEOUT_MS);
    this.connectTimeoutMs = Math.max(1, options.connectTimeoutMs ?? QUEUE_WAKE_CONNECT_TIMEOUT_MS);
    this.backoffMs = this.reconnectMinMs;
  }

  get state(): QueueWakeState {
    return this.current;
  }

  get lastPongAt(): Date | null {
    return this.lastPongTimestamp;
  }

  /** Reset idle disconnected poll backoff back to disconnectedPollMs when work is observed. */
  resetDisconnectedBackoff(): void {
    this.disconnectedIntervalMs = Math.max(1, this.options.disconnectedPollMs);
  }

  /** The queue's next check, timer clock, or null (test seam). */
  nextCheck(queue: string): number | null {
    return this.next.get(queue) ?? null;
  }

  start(): void {
    if (this.current !== 'stopped') return;
    this.current = 'disconnected';
    this.unsubscribe = onQueueNext((queue, nextMs, dbNowMs, timing) => this.report(queue, nextMs, dbNowMs, timing));
    this.fallbackAt = this.timers.now() + Math.max(1, this.options.fallbackMs);
    this.armFallback();
    this.armDisconnected();
    this.pollAll('start');
    void this.connectOnce();
  }

  async stop(): Promise<void> {
    if (this.current === 'stopped') return;
    this.current = 'stopped';
    this.generation += 1;
    this.unsubscribe?.();
    this.unsubscribe = null;
    for (const timer of [this.fallbackTimer, this.disconnectedTimer, this.reconnectTimer, this.checkTimer, this.connectDeadline]) {
      if (timer !== null) this.timers.clearTimeout(timer);
    }
    this.fallbackTimer = null;
    this.disconnectedTimer = null;
    this.reconnectTimer = null;
    this.checkTimer = null;
    this.connectDeadline = null;
    this.clearLiveness();
    this.checkTimerAt = Number.POSITIVE_INFINITY;
    this.next.clear();
    this.offsetMs = null;
    this.offsetSentAt = Number.NEGATIVE_INFINITY;
    this.lastPongTimestamp = null;
    this.resetDisconnectedBackoff();
    const client = this.client;
    this.client = null;
    if (client) this.destroy(client, true);
  }

  /** A poll request never throws into the waker: its timers stay armed. */
  private poll(queue: string, reason: QueueWakePollReason): void {
    try {
      this.options.poll(queue, reason);
    } catch {
      // Fixed text only: an error message may carry customer content.
      console.warn('[workers] queue wake poll could not be dispatched; the next wake or fallback polls again');
    }
  }

  private pollAll(reason: QueueWakePollReason): void {
    if (reason === 'fallback' && this.options.pollTogether) {
      try {
        this.options.pollTogether([...this.queues]);
        return;
      } catch {
        // Poll each queue on its own instead.
      }
    }
    for (const queue of this.queues) this.poll(queue, reason);
  }

  /** Fixed schedule from start: the next fallback is the previous one plus
   * fallbackMs. Never reset by a notice, a report or a reconnect. */
  private armFallback(): void {
    if (this.current === 'stopped') return;
    const wait = Math.max(0, this.fallbackAt - this.timers.now());
    this.fallbackTimer = this.timers.setTimeout(() => {
      this.fallbackTimer = null;
      if (this.current === 'stopped') return;
      const interval = Math.max(1, this.options.fallbackMs);
      const now = this.timers.now();
      // Skip slots that already passed (a stalled event loop), never drift later.
      this.fallbackAt += interval * Math.max(1, Math.ceil((now - this.fallbackAt + 1) / interval));
      this.armFallback(); // armed before polling: a failing poll cannot stop it
      this.pollAll('fallback');
    }, wait);
  }

  /** While not listening: poll with optional idle exponential backoff up to disconnectedMaxPollMs. */
  private armDisconnected(): void {
    if (this.disconnectedTimer !== null) this.timers.clearTimeout(this.disconnectedTimer);
    this.disconnectedTimer = null;
    if (this.current === 'stopped' || this.current === 'listening') return;
    const delay = this.disconnectedIntervalMs;
    this.disconnectedTimer = this.timers.setTimeout(() => {
      this.disconnectedTimer = null;
      if (this.current === 'stopped' || this.current === 'listening') return;
      this.disconnectedIntervalMs = Math.min(this.disconnectedMaxPollMs, this.disconnectedIntervalMs * 2);
      this.armDisconnected();
      this.pollAll('fallback');
    }, delay);
  }

  private destroy(client: QueueWakeListenClient, reason: Error | true): void {
    try {
      client.release(reason);
    } catch {
      // Already released by the pool's own error handling.
    }
  }

  private async connectOnce(): Promise<void> {
    if (this.current === 'stopped' || this.current === 'unavailable') return;
    const generation = ++this.generation;
    this.armConnectDeadline(generation);
    let client: QueueWakeListenClient;
    try {
      client = await this.options.connect();
    } catch (error) {
      if (generation !== this.generation) return;
      this.clearConnectDeadline();
      if (error instanceof QueueWakeUnavailableError) {
        this.unavailable();
        return;
      }
      this.current = 'disconnected';
      this.warnDown('connect');
      this.armDisconnectedIfIdle();
      this.scheduleReconnect();
      return;
    }
    // stop(), lost() and the connect deadline all move the generation on, so
    // this also covers a stop, or a give-up, while connect() was pending.
    if (generation !== this.generation) {
      this.destroy(client, true);
      return;
    }
    this.clearConnectDeadline();
    this.client = client;
    client.onNotification((payload, channel) => {
      if (this.client === client) this.onNotification(client, payload, channel);
    });
    client.onLost((error) => this.lost(client, error, 'lost'));
    // The same deadline as a self-ping bounds the LISTENs: a query that never
    // returns gives the session up. Nothing else ever queries the listener,
    // and these two run one after the other, so its queries never overlap.
    this.armLivenessDeadline(client);
    try {
      const channel = client.selfPing.channel;
      if (!PING_CHANNEL_PATTERN.test(channel)) throw new Error('queue wake liveness channel is not a plain identifier');
      await client.query(`LISTEN ${QUEUE_WAKE_CHANNEL}`);
      if (this.client !== client) return;
      await client.query(`LISTEN ${channel}`);
    } catch (error) {
      this.lost(client, error instanceof Error ? error : new Error('queue wake listener failed'), 'lost');
      return;
    }
    if (this.client !== client) return;
    // Not listening yet: the 1 s loop runs until this session hears its own
    // self-ping (pong), which turns LISTEN mode on.
    this.sendPing(client);
  }

  private armConnectDeadline(generation: number): void {
    this.clearConnectDeadline();
    this.connectDeadline = this.timers.setTimeout(() => {
      this.connectDeadline = null;
      if (generation !== this.generation || this.current === 'stopped' || this.current === 'unavailable') return;
      this.generation += 1; // the late connection is released when it arrives
      this.current = 'disconnected';
      this.warnDown('connect');
      this.armDisconnectedIfIdle();
      this.scheduleReconnect();
    }, this.connectTimeoutMs);
  }

  private clearConnectDeadline(): void {
    if (this.connectDeadline !== null) this.timers.clearTimeout(this.connectDeadline);
    this.connectDeadline = null;
  }

  /** The listener must not be opened: the old 1 s loop only, for the life of
   * the process (no fallback on top, no run-time checks, no retries). */
  private unavailable(): void {
    this.current = 'unavailable';
    if (this.fallbackTimer !== null) this.timers.clearTimeout(this.fallbackTimer);
    this.fallbackTimer = null;
    if (this.checkTimer !== null) this.timers.clearTimeout(this.checkTimer);
    this.checkTimer = null;
    this.checkTimerAt = Number.POSITIVE_INFINITY;
    this.next.clear();
    this.warnDown('unavailable');
    this.armDisconnectedIfIdle();
  }

  /** Fixed text only (never an error message), once per outage. */
  private warnDown(reason: QueueWakeDownReason): void {
    if (this.downLogged) return;
    this.downLogged = true;
    if (reason === 'connect') {
      console.warn('[workers] queue wake listener could not connect; polling every second until it reconnects');
    } else if (reason === 'lost') {
      console.warn('[workers] queue wake listener lost; polling every second until it reconnects');
    } else if (reason === 'missed') {
      console.warn('[workers] queue wake listener missed its liveness check; polling every second until it reconnects');
    } else {
      console.warn('[workers] queue wake listener not started (the database allows fewer than 21 connections, '
        + 'or its limit could not be read); polling every second');
    }
  }

  /** Sends the next self-ping; the session must hear this exact token in time. */
  private sendPing(client: QueueWakeListenClient): void {
    this.pingTimer = null;
    if (this.client !== client || this.current === 'stopped') return;
    // Unique for the process (waker, session, round): an earlier session's
    // or an earlier round's token can never match the one awaited now.
    const token = `${this.serial}.${this.generation}.${++this.pingSeq}`;
    this.pingToken = token;
    this.armLivenessDeadline(client);
    let sent: Promise<void>;
    try {
      sent = client.selfPing.send(token);
    } catch (error) {
      sent = Promise.reject(error);
    }
    // A failed or hung send is a missed self-ping: the deadline decides.
    sent.catch(() => undefined);
  }

  private armLivenessDeadline(client: QueueWakeListenClient): void {
    if (this.livenessDeadline !== null) this.timers.clearTimeout(this.livenessDeadline);
    this.livenessDeadline = this.timers.setTimeout(() => {
      this.livenessDeadline = null;
      if (this.client !== client) return;
      const wasListening = this.current === 'listening';
      this.lost(client, new Error('queue wake listener missed its liveness check'), 'missed');
      // Notices sent while it was silent are lost: claim now, not in 1 s.
      if (wasListening && this.current === 'disconnected') this.pollAll('fallback');
    }, this.livenessTimeoutMs);
  }

  /** The awaited token came back on this session: it hears. */
  private pong(client: QueueWakeListenClient, payload: string | undefined): void {
    if (this.pingToken === null || payload !== this.pingToken) return; // stale or foreign: never validates
    this.pingToken = null;
    this.lastPongTimestamp = new Date();
    if (this.livenessDeadline !== null) this.timers.clearTimeout(this.livenessDeadline);
    this.livenessDeadline = null;
    if (this.pingTimer !== null) this.timers.clearTimeout(this.pingTimer);
    this.pingTimer = this.timers.setTimeout(() => this.sendPing(client), this.livenessIntervalMs);
    if (this.current === 'listening') return;
    this.current = 'listening';
    this.backoffMs = this.reconnectMinMs;
    this.resetDisconnectedBackoff();
    this.downLogged = false;
    this.armDisconnected(); // listening: the 1 s loop stops
    // Anything committed before LISTEN is found by this poll, whose empty
    // claim reports each queue's nearest moment again.
    this.pollAll('listen');
  }

  private clearLiveness(): void {
    for (const timer of [this.livenessDeadline, this.pingTimer]) {
      if (timer !== null) this.timers.clearTimeout(timer);
    }
    this.livenessDeadline = null;
    this.pingTimer = null;
    this.pingToken = null;
  }

  private armDisconnectedIfIdle(): void {
    if (this.disconnectedTimer === null) this.armDisconnected();
  }

  private lost(client: QueueWakeListenClient, error: Error | undefined, reason: QueueWakeDownReason): void {
    if (this.client !== client) return;
    this.client = null;
    this.generation += 1;
    this.lastPongTimestamp = null;
    this.clearLiveness();
    this.destroy(client, error ?? true);
    if (this.current === 'stopped') return;
    const wasListening = this.current === 'listening';
    this.current = 'disconnected';
    this.warnDown(reason);
    // From LISTEN mode the 1 s loop starts now; a session that never got
    // there keeps the loop already running (same cadence).
    if (wasListening) {
      this.resetDisconnectedBackoff();
      this.armDisconnected();
    } else this.armDisconnectedIfIdle();
    this.scheduleReconnect();
  }

  private scheduleReconnect(): void {
    if (this.current === 'stopped' || this.current === 'unavailable') return;
    if (this.reconnectTimer !== null) this.timers.clearTimeout(this.reconnectTimer);
    const delay = this.backoffMs;
    this.backoffMs = Math.min(this.reconnectMaxMs, this.backoffMs * 2);
    this.reconnectTimer = this.timers.setTimeout(() => {
      this.reconnectTimer = null;
      void this.connectOnce();
    }, delay);
  }

  private onNotification(client: QueueWakeListenClient, payload: string | undefined, channel: string): void {
    if (channel === client.selfPing.channel) {
      this.pong(client, payload);
      return;
    }
    if (channel !== QUEUE_WAKE_CHANNEL) return;
    const notice = parseQueueWakePayload(payload);
    if (!notice || !this.queues.has(notice.queue)) return;
    if (notice.dueMs === 0) {
      // A release (previous writers): only one that saw a reply waiting polls.
      if (notice.dueNow) this.poll(notice.queue, 'notify');
      return;
    }
    // Due when written, already passed, or no clock yet: claim now (the
    // poll's empty claim reports the queue's nearest moment anyway).
    if (notice.dueNow || this.offsetMs === null || this.passed(notice.dueMs)) {
      this.poll(notice.queue, 'notify');
      return;
    }
    this.advance(notice.queue, this.toLocal(notice.dueMs));
  }

  /** An empty claim's report: the queue's nearest moment, read in the claim
   * statement. Only brings the next check earlier. The sample's own lower
   * bound (dbNow - receivedAt, never the time it is handled) maps its own
   * moment; the shared offset moves only to a sample with a strictly newer
   * send, so an answer delayed in transit never drags it back. */
  private report(queue: string, nextMs: number | null, dbNowMs: number, timing?: QueueClaimTiming): void {
    if (this.current === 'stopped' || this.current === 'unavailable' || !this.queues.has(queue)) return;
    if (!Number.isFinite(dbNowMs)) return;
    const handled = this.timers.now();
    const sentAt = timing && Number.isFinite(timing.sentAt) ? timing.sentAt : handled;
    const receivedAt = timing && Number.isFinite(timing.receivedAt) ? Math.max(sentAt, timing.receivedAt) : handled;
    const lowerBound = dbNowMs - receivedAt;
    if (sentAt > this.offsetSentAt) {
      this.offsetMs = lowerBound;
      this.offsetSentAt = sentAt;
    }
    if (nextMs === null || !Number.isFinite(nextMs)) return;
    // Both are lower bounds of the same offset: the larger is the closer, and never early.
    this.advance(queue, this.toLocal(nextMs, Math.max(lowerBound, this.offsetMs ?? lowerBound)));
  }

  private passed(dueMs: number): boolean {
    return dueMs - (this.offsetMs ?? 0) <= this.timers.now();
  }

  /** Database epoch ms to a rounded-up timer-clock moment (never early). */
  private toLocal(dueMs: number, offsetMs = this.offsetMs ?? 0): number {
    const raw = dueMs - offsetMs + this.slackMs;
    return Math.ceil(raw / this.resolutionMs) * this.resolutionMs;
  }

  private advance(queue: string, local: number): void {
    // The fixed fallback polls every queue at fallbackAt anyway, and that
    // poll reports the queue again: a moment at or after it needs no check of
    // its own (the claim's 10 s cap always lands here, so idle costs nothing).
    if (local >= this.fallbackAt) return;
    const current = this.next.get(queue);
    if (current !== undefined && current <= local) return;
    this.next.set(queue, local);
    this.armCheck();
  }

  private armCheck(): void {
    let earliest = Number.POSITIVE_INFINITY;
    for (const at of this.next.values()) if (at < earliest) earliest = at;
    if (earliest === this.checkTimerAt && this.checkTimer !== null) return;
    if (this.checkTimer !== null) this.timers.clearTimeout(this.checkTimer);
    this.checkTimer = null;
    this.checkTimerAt = earliest;
    if (!Number.isFinite(earliest) || this.current === 'stopped') return;
    const wait = Math.min(MAX_TIMER_MS, Math.max(0, earliest - this.timers.now()));
    this.checkTimer = this.timers.setTimeout(() => {
      this.checkTimer = null;
      this.checkTimerAt = Number.POSITIVE_INFINITY;
      this.fireChecks();
    }, wait);
  }

  private fireChecks(): void {
    if (this.current === 'stopped') return;
    const now = this.timers.now();
    const due: string[] = [];
    for (const [queue, at] of this.next) {
      if (at > now) continue;
      this.next.delete(queue); // spent: the poll reports the next one
      due.push(queue);
    }
    this.armCheck();
    for (const queue of due) this.poll(queue, 'deadline');
  }
}

export type QueueFallbackLookOptions<Q extends string> = {
  /** Which of these queues have a due job, read in one statement. */
  look(queues: readonly Q[]): Promise<readonly Q[]>;
  /** A claim poll of one queue; a wake that lands on a poll in flight polls once more after it. */
  poll(queue: Q): void;
  /** The queue is at capacity or a poll of it is in flight: `poll` alone decides. */
  busy(queue: Q): boolean;
  isRunning(): boolean;
  /** The database answered. */
  onLooked?(): void;
  /** Tracks a look for the worker's drain; the promise never rejects. */
  track?(look: Promise<void>): void;
};

/**
 * The fallback poll for all queues: one statement asks which queues have a
 * due job, and only those are claimed from, so an idle server sends one
 * statement per fallback however many queues there are. A failed look polls
 * every queue as if each had one due (a claim poll retries and logs on its
 * own). A fallback that lands while a look is in flight looks once more after
 * it: that look may have read before the new row committed.
 */
export class QueueFallbackLook<Q extends string> {
  private inFlight = false;
  private again: readonly Q[] | null = null;

  constructor(private readonly options: QueueFallbackLookOptions<Q>) {}

  run(queues: readonly Q[]): void {
    if (!this.options.isRunning()) return;
    const quiet: Q[] = [];
    for (const queue of queues) {
      if (this.options.busy(queue)) this.options.poll(queue);
      else quiet.push(queue);
    }
    if (quiet.length === 0) return;
    if (this.inFlight) {
      this.again = queues;
      return;
    }
    this.inFlight = true;
    const settled = this.lookAt(quiet).finally(() => {
      this.inFlight = false;
      const again = this.again;
      this.again = null;
      if (again) this.run(again);
    });
    this.options.track?.(settled);
  }

  private async lookAt(queues: readonly Q[]): Promise<void> {
    let due: readonly Q[] = queues;
    try {
      due = await this.options.look(queues);
      if (this.options.isRunning()) this.options.onLooked?.();
    } catch {
      // Unknown: claim from every queue.
    }
    if (!this.options.isRunning()) return;
    for (const queue of due) this.options.poll(queue);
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
