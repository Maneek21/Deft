import { createHash } from 'node:crypto';
import {
  AGENT_CHANNEL_DEFAULT_LEASE_MS,
  AGENT_PAUSED,
  AGENT_UNHEALTHY,
  AGENT_REMOVED,
  AGENT_STARTED_ELSEWHERE,
  AGENT_ACCESS_CHANGED,
  DeftAgentBridgeClient,
  DeftAgentBridgeError,
  hasErrorCode,
  isClaimOrAuthCutoffError,
  isTransientBridgeError,
  type AgentChannelEvent,
  type AgentChannelReplyOutcome,
} from './client.js';

export interface AgentBridgeHandlerContext {
  signal: AbortSignal;
  runtimeRequestKey: string;
  reportProgress(detail: string): Promise<void>;
}

export interface AgentBridgeHandlerResult {
  replyContent?: string;
  content?: string;
  skipReply?: boolean;
  outcome?: AgentChannelReplyOutcome;
  summary?: string;
  detail?: string;
  threadId?: string | null;
  runtimeSessionKey?: string;
  runtimeResponseId?: string;
}

export type WorkerResult = AgentBridgeHandlerResult;

export interface UnresolvedHandoffRecord {
  eventId: string;
  replyContent: string;
  idempotencyKey: string;
  outcome: AgentChannelReplyOutcome;
  summary?: string;
  threadId?: string | null;
  hasExplicitThreadId: boolean;
  runtimeSessionKey?: string;
  runtimeResponseId?: string;
  createdAt: number;
  lastError: string;
}

export type AgentBridgeEventHandler = (
  event: AgentChannelEvent,
  ctx: AgentBridgeHandlerContext,
) => Promise<AgentBridgeHandlerResult | void> | AgentBridgeHandlerResult | void;

export type DeftAgentBridgeWorkerState =
  | 'idle'
  | 'connecting'
  | 'running'
  /** Paused in Deft: it keeps asking, and runs again by itself after Resume. */
  | 'paused'
  | 'unhealthy'
  /** Ended: Deft does not accept the key. */
  | 'reconnect_required'
  /** Ended: the agent was started somewhere else. */
  | 'replaced'
  | 'access_changed'
  /** Ended: the agent was removed from Deft. */
  | 'removed'
  | 'stopped';

type EndState = 'reconnect_required' | 'replaced' | 'access_changed' | 'removed';

export interface DeftAgentBridgeWorkerOptions {
  client: DeftAgentBridgeClient;
  handler: AgentBridgeEventHandler;
  leaseMs?: number;
  pollIntervalMs?: number;
  /** How often to ask while the agent is paused in Deft (default: ten times the poll interval). */
  pausedPollIntervalMs?: number;
  maxPollBackoffMs?: number;
  connectRetryBaseDelayMs?: number;
  maxConnectBackoffMs?: number;
  pollLimit?: number;
  replyMaxAttempts?: number;
  replyRetryBaseDelayMs?: number;
  maxUnresolvedHandoffs?: number;
  connectOnStart?: boolean;
  onOlderProgram?: () => void;
  /** Wait for local sign-in without claiming a question. */
  readyToPoll?: (signal: AbortSignal) => Promise<boolean>;
  onError?: (error: unknown, context: { phase: string; eventId?: string }) => void;
  onStateChange?: (state: DeftAgentBridgeWorkerState, error?: unknown) => void;
  onLeaseRenewed?: (eventId: string) => void;
  onUnresolvedHandoff?: (record: UnresolvedHandoffRecord) => void;
}

function deterministicKey(prefix: string, eventId: string, claimToken: string): string {
  const digest = createHash('sha256')
    .update(`${eventId}\0${claimToken}`)
    .digest('hex')
    .slice(0, 32);
  return `${prefix}:${eventId.slice(0, 96)}:${digest}`;
}

function parseLeaseExpiresAtMs(value: string | null | undefined, fallbackMs: number): number {
  if (typeof value === 'string' && value.trim().length > 0) {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) {
      return parsed;
    }
  }
  return fallbackMs;
}

function delayWithSignal(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError';
}

export function isAuthRefusalError(error: unknown): error is DeftAgentBridgeError {
  return error instanceof DeftAgentBridgeError && (error.status === 401 || error.status === 403);
}

/** The refusals that end the loop; a pause does not. */
function endStateFor(error: unknown): EndState | null {
  if (hasErrorCode(error, AGENT_PAUSED) || hasErrorCode(error, AGENT_UNHEALTHY)) return null;
  if (hasErrorCode(error, AGENT_ACCESS_CHANGED)) return 'access_changed';
  if (hasErrorCode(error, AGENT_STARTED_ELSEWHERE)) return 'replaced';
  if (hasErrorCode(error, AGENT_REMOVED)) return 'removed';
  return isAuthRefusalError(error) ? 'reconnect_required' : null;
}

/** Often enough that Deft can tell a program that crashed from one that is busy. */
const MAX_RENEW_INTERVAL_MS = 20_000;
const renewIntervalFor = (leaseMs: number) => Math.max(10, Math.min(MAX_RENEW_INTERVAL_MS, Math.floor(leaseMs / 2)));

function computeExponentialBackoffMs(baseDelayMs: number, maxBackoffMs: number, attempt: number): number {
  if (baseDelayMs <= 0 || maxBackoffMs <= 0) {
    return 0;
  }
  const exponent = Math.min(attempt, 30);
  return Math.min(maxBackoffMs, baseDelayMs * (2 ** exponent));
}

interface QueuedEventKeeper {
  stop: () => Promise<void>;
  isCutOff: () => boolean;
}

export const AGENT_CHANNEL_MAX_LEASE_MS = 600_000;

export class DeftAgentBridgeWorker {
  readonly #client: DeftAgentBridgeClient;
  readonly #handler: AgentBridgeEventHandler;
  readonly #leaseMs: number;
  readonly #pollIntervalMs: number;
  readonly #pausedPollIntervalMs: number;
  readonly #maxPollBackoffMs: number;
  readonly #connectRetryBaseDelayMs: number;
  readonly #maxConnectBackoffMs: number;
  readonly #pollLimit: number;
  readonly #replyMaxAttempts: number;
  readonly #replyRetryBaseDelayMs: number;
  readonly #maxUnresolvedHandoffs: number;
  readonly #connectOnStart: boolean;
  readonly #onOlderProgram?: () => void;
  readonly #readyToPoll?: DeftAgentBridgeWorkerOptions['readyToPoll'];
  readonly #onError?: (error: unknown, context: { phase: string; eventId?: string }) => void;
  readonly #onStateChange?: (state: DeftAgentBridgeWorkerState, error?: unknown) => void;
  readonly #onLeaseRenewed?: (eventId: string) => void;
  readonly #onUnresolvedHandoff?: (record: UnresolvedHandoffRecord) => void;

  readonly #unresolvedHandoffs = new Map<string, UnresolvedHandoffRecord>();

  #running = false;
  #state: DeftAgentBridgeWorkerState = 'idle';
  #reconnectRequiredError: DeftAgentBridgeError | null = null;
  #stopController: AbortController | null = null;
  #loopPromise: Promise<void> | null = null;

  constructor(options: DeftAgentBridgeWorkerOptions) {
    this.#client = options.client;
    this.#handler = options.handler;
    this.#leaseMs = Math.max(
      1,
      Math.min(options.leaseMs ?? AGENT_CHANNEL_DEFAULT_LEASE_MS, AGENT_CHANNEL_MAX_LEASE_MS),
    );
    this.#pollIntervalMs = Math.max(0, options.pollIntervalMs ?? 1_000);
    this.#pausedPollIntervalMs = Math.max(0, options.pausedPollIntervalMs ?? this.#pollIntervalMs * 10);
    this.#maxPollBackoffMs = Math.max(0, options.maxPollBackoffMs ?? 30_000);
    this.#connectRetryBaseDelayMs = Math.max(0, options.connectRetryBaseDelayMs ?? this.#pollIntervalMs);
    this.#maxConnectBackoffMs = Math.max(0, options.maxConnectBackoffMs ?? this.#maxPollBackoffMs);
    this.#pollLimit = Math.max(1, options.pollLimit ?? 1);
    this.#replyMaxAttempts = Math.max(1, options.replyMaxAttempts ?? 3);
    this.#replyRetryBaseDelayMs = Math.max(0, options.replyRetryBaseDelayMs ?? 100);
    this.#maxUnresolvedHandoffs = Math.max(1, options.maxUnresolvedHandoffs ?? 500);
    this.#connectOnStart = options.connectOnStart ?? false;
    this.#onOlderProgram = options.onOlderProgram;
    this.#readyToPoll = options.readyToPoll;
    this.#onError = options.onError;
    this.#onStateChange = options.onStateChange;
    this.#onLeaseRenewed = options.onLeaseRenewed;
    this.#onUnresolvedHandoff = options.onUnresolvedHandoff;
  }

  get isRunning(): boolean {
    return this.#running;
  }

  get state(): DeftAgentBridgeWorkerState {
    return this.#state;
  }

  get isReconnectRequired(): boolean {
    return this.#state === 'reconnect_required';
  }

  get reconnectRequiredError(): DeftAgentBridgeError | null {
    return this.#reconnectRequiredError;
  }

  get unresolvedHandoffCount(): number {
    return this.#unresolvedHandoffs.size;
  }

  getUnresolvedHandoff(eventId: string): UnresolvedHandoffRecord | undefined {
    return this.#unresolvedHandoffs.get(eventId);
  }

  start(): Promise<void> {
    if (this.#running && this.#loopPromise) {
      return this.#loopPromise;
    }
    this.#running = true;
    this.#reconnectRequiredError = null;
    const controller = new AbortController();
    this.#stopController = controller;
    this.#setState(this.#connectOnStart ? 'connecting' : 'running');
    const loopPromise = this.#runLoop(controller.signal).finally(() => {
      if (this.#loopPromise === loopPromise) {
        this.#loopPromise = null;
      }
      if (this.#stopController === controller) {
        this.#stopController = null;
      }
    });
    this.#loopPromise = loopPromise;
    return loopPromise;
  }

  async stop(): Promise<void> {
    this.#running = false;
    if (this.#stopController && !this.#stopController.signal.aborted) {
      this.#stopController.abort(new Error('Worker stopped'));
    }
    const pendingLoop = this.#loopPromise;
    if (pendingLoop) {
      await pendingLoop.catch(() => {});
      if (this.#loopPromise === pendingLoop) {
        this.#loopPromise = null;
      }
    }
    this.#stopController = null;
  }

  #setState(next: DeftAgentBridgeWorkerState, error?: unknown): void {
    if (this.#state === next) {
      return;
    }
    this.#state = next;
    this.#onStateChange?.(next, error);
  }

  /** True when `error` ends the loop for good. */
  #endOn(error: unknown, phase: 'connect' | 'poll'): boolean {
    const end = endStateFor(error);
    if (!end) return false;
    this.#running = false;
    if (end === 'reconnect_required') {
      this.#reconnectRequiredError = error as DeftAgentBridgeError;
    }
    this.#setState(end, error);
    if (end === 'reconnect_required') this.#onError?.(error, { phase });
    return true;
  }

  async runOnce(signal?: AbortSignal): Promise<number> {
    const polled = await this.#client.pollEvents({
      limit: this.#pollLimit,
      leaseMs: this.#leaseMs,
      signal,
    });
    if (polled.older_program_running) this.#onOlderProgram?.();
    if (this.#state === 'paused' || this.#state === 'unhealthy') this.#setState('running');
    if (polled.events.length <= 1) {
      for (const event of polled.events) {
        if (signal?.aborted) break;
        await this.processEvent(event, signal);
      }
      return polled.events.length;
    }

    // Maintain background lease renewals for queued events in a multi-event batch
    // so no waiting event's lease expires unattended while earlier events run.
    const queuedKeepers = new Map<string, QueuedEventKeeper>();
    for (let i = 1; i < polled.events.length; i += 1) {
      const queuedEvent = polled.events[i];
      if (queuedEvent?.claim_token) {
        queuedKeepers.set(queuedEvent.id, this.#startQueuedEventLeaseKeeper(queuedEvent, signal));
      }
    }

    try {
      for (const event of polled.events) {
        if (signal?.aborted) break;
        const keeper = queuedKeepers.get(event.id);
        if (keeper) {
          queuedKeepers.delete(event.id);
          await keeper.stop();
          if (keeper.isCutOff()) {
            continue;
          }
        }
        await this.processEvent(event, signal);
      }
    } finally {
      for (const keeper of queuedKeepers.values()) {
        await keeper.stop();
      }
      queuedKeepers.clear();
    }

    return polled.events.length;
  }

  #startQueuedEventLeaseKeeper(event: AgentChannelEvent, outerSignal?: AbortSignal): QueuedEventKeeper {
    const claimToken = event.claim_token!;
    const renewIntervalMs = renewIntervalFor(this.#leaseMs);
    const keeperAbort = new AbortController();
    let active = true;
    let cutOff = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let inFlight: Promise<void> | null = null;

    const onOuterAbort = () => {
      active = false;
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      if (!keeperAbort.signal.aborted) {
        keeperAbort.abort(outerSignal?.reason ?? new Error('Worker stopped'));
      }
    };
    if (outerSignal) {
      if (outerSignal.aborted) {
        onOuterAbort();
      } else {
        outerSignal.addEventListener('abort', onOuterAbort, { once: true });
      }
    }

    const schedule = () => {
      if (!active || keeperAbort.signal.aborted) return;
      timer = setTimeout(() => {
        timer = null;
        if (!active || keeperAbort.signal.aborted) return;
        const renewStartedAt = Date.now();
        inFlight = (async () => {
          try {
            const resp = await this.#client.renewLease({
              eventId: event.id,
              claimToken,
              leaseMs: this.#leaseMs,
              detail: 'Queued in bridge batch',
              signal: keeperAbort.signal,
            });
            const nextExpiryMs = parseLeaseExpiresAtMs(
              resp.lease_expires_at ?? resp.event?.lease_expires_at,
              renewStartedAt + this.#leaseMs,
            );
            event.lease_expires_at = new Date(nextExpiryMs).toISOString();
            this.#onLeaseRenewed?.(event.id);
          } catch (error) {
            if (!active || keeperAbort.signal.aborted || isAbortError(error)) {
              return;
            }
            if (isClaimOrAuthCutoffError(error)) {
              cutOff = true;
              active = false;
              this.#onError?.(error, { phase: 'queued_lease_renew_cutoff', eventId: event.id });
              return;
            }
            this.#onError?.(error, { phase: 'queued_lease_renew', eventId: event.id });
          } finally {
            inFlight = null;
          }
          schedule();
        })();
      }, renewIntervalMs);
    };

    schedule();

    return {
      stop: async () => {
        active = false;
        if (timer !== null) {
          clearTimeout(timer);
          timer = null;
        }
        outerSignal?.removeEventListener('abort', onOuterAbort);
        if (!keeperAbort.signal.aborted) {
          keeperAbort.abort(new Error('Dequeued for processing'));
        }
        if (inFlight) {
          await inFlight.catch(() => {});
        }
      },
      isCutOff: () => cutOff,
    };
  }

  async processEvent(event: AgentChannelEvent, outerSignal?: AbortSignal): Promise<void> {
    const claimToken = event.claim_token;
    if (!claimToken) {
      this.#onError?.(new Error(`Claimed event ${event.id} is missing claim_token`), {
        phase: 'claim',
        eventId: event.id,
      });
      return;
    }

    const runtimeRequestKey = deterministicKey('req', event.id, claimToken);
    const replyIdempotencyKey = event.source_kind === 'certification'
      ? `certification-reply:${event.id}:final`
      : deterministicKey('reply', event.id, claimToken);

    // Measure from before the request, using the duration Deft granted.
    // Laptop and server wall clocks can be minutes apart.
    const ackStartedAt = performance.now();
    let leaseExpiresAtMs: number;
    try {
      const ackResponse = await this.#client.ackEvent({
        eventId: event.id,
        claimToken,
        state: 'received',
        leaseMs: this.#leaseMs,
        runtimeRequestKey,
        detail: 'Event claimed by agent bridge worker',
        signal: outerSignal,
      });
      leaseExpiresAtMs = ackStartedAt + (ackResponse.lease_ms ?? this.#leaseMs);
    } catch (error) {
      this.#onError?.(error, { phase: 'ack_received', eventId: event.id });
      return;
    }

    const executionAbort = new AbortController();
    let cutoffError: unknown = null;
    const onOuterAbort = () => {
      if (!executionAbort.signal.aborted) {
        executionAbort.abort(outerSignal?.reason ?? new Error('Worker stopped'));
      }
    };
    if (outerSignal) {
      if (outerSignal.aborted) {
        onOuterAbort();
      } else {
        outerSignal.addEventListener('abort', onOuterAbort, { once: true });
      }
    }

    const renewIntervalMs = renewIntervalFor(this.#leaseMs);
    let leaseTimer: ReturnType<typeof setTimeout> | null = null;
    let expiryTimer: ReturnType<typeof setTimeout> | null = null;
    let leaseLoopActive = true;

    const clearLeaseTimers = () => {
      leaseLoopActive = false;
      if (leaseTimer !== null) {
        clearTimeout(leaseTimer);
        leaseTimer = null;
      }
      if (expiryTimer !== null) {
        clearTimeout(expiryTimer);
        expiryTimer = null;
      }
    };

    const refreshExpiryWatchdog = () => {
      if (expiryTimer !== null) {
        clearTimeout(expiryTimer);
        expiryTimer = null;
      }
      if (!leaseLoopActive || executionAbort.signal.aborted) return;
      const remainingMs = Math.max(0, leaseExpiresAtMs - performance.now());
      expiryTimer = setTimeout(() => {
        expiryTimer = null;
        if (!leaseLoopActive || executionAbort.signal.aborted) return;
        const expiredError = new DeftAgentBridgeError(
          `Confirmed lease expired for event ${event.id} before renewal succeeded`,
          409,
          'LEASE_EXPIRED',
        );
        cutoffError = expiredError;
        clearLeaseTimers();
        if (!executionAbort.signal.aborted) {
          executionAbort.abort(expiredError);
        }
        this.#onError?.(expiredError, { phase: 'lease_expired', eventId: event.id });
      }, remainingMs);
    };

    const scheduleLeaseRenewal = (delayOverrideMs?: number) => {
      if (!leaseLoopActive || executionAbort.signal.aborted) return;
      const nextDelayMs = delayOverrideMs ?? renewIntervalMs;
      leaseTimer = setTimeout(() => {
        leaseTimer = null;
        void (async () => {
          if (!leaseLoopActive || executionAbort.signal.aborted) return;
          const renewStartedAt = performance.now();
          let nextDelay: number | undefined;
          try {
            const renewResponse = await this.#client.renewLease({
              eventId: event.id,
              claimToken,
              leaseMs: this.#leaseMs,
              signal: executionAbort.signal,
            });
            leaseExpiresAtMs = renewStartedAt + (renewResponse.lease_ms ?? this.#leaseMs);
            refreshExpiryWatchdog();
            this.#onLeaseRenewed?.(event.id);
          } catch (error) {
            if (executionAbort.signal.aborted || isAbortError(error)) {
              return;
            }
            if (isClaimOrAuthCutoffError(error)) {
              cutoffError = error;
              clearLeaseTimers();
              if (!executionAbort.signal.aborted) {
                executionAbort.abort(error);
              }
              this.#onError?.(error, { phase: 'lease_renew_cutoff', eventId: event.id });
              return;
            }
            this.#onError?.(error, { phase: 'lease_renew', eventId: event.id });
            const timeLeftMs = Math.max(0, leaseExpiresAtMs - performance.now());
            nextDelay = Math.max(10, Math.min(renewIntervalMs, Math.floor(timeLeftMs / 2)));
          }
          scheduleLeaseRenewal(nextDelay);
        })();
      }, nextDelayMs);
    };

    refreshExpiryWatchdog();
    scheduleLeaseRenewal();

    const reportProgress = async (detail: string): Promise<void> => {
      const progressStartedAt = performance.now();
      try {
        const statusResponse = await this.#client.reportStatus({
          state: 'working',
          eventId: event.id,
          claimToken,
          leaseMs: this.#leaseMs,
          detail,
          signal: executionAbort.signal,
        });
        leaseExpiresAtMs = progressStartedAt + (statusResponse.lease_ms ?? this.#leaseMs);
        refreshExpiryWatchdog();
      } catch (error) {
        if (isClaimOrAuthCutoffError(error)) {
          cutoffError = error;
          clearLeaseTimers();
          if (!executionAbort.signal.aborted) {
            executionAbort.abort(error);
          }
        }
        throw error;
      }
    };

    try {
      // If a previous delivery already executed the handler for this event but
      // could not complete reply handoff or confirm durable effects, replay the
      // retained reply directly on redelivery without re-invoking the handler.
      const pendingHandoff = this.#unresolvedHandoffs.get(event.id);
      if (pendingHandoff) {
        if (cutoffError || executionAbort.signal.aborted) {
          return;
        }
        await this.#deliverReplyWithRecovery({
          event,
          claimToken,
          replyContent: pendingHandoff.replyContent,
          idempotencyKey: pendingHandoff.idempotencyKey,
          outcome: pendingHandoff.outcome,
          summary: pendingHandoff.summary,
          threadId: pendingHandoff.threadId,
          hasExplicitThreadId: pendingHandoff.hasExplicitThreadId,
          runtimeRequestKey,
          runtimeSessionKey: pendingHandoff.runtimeSessionKey,
          runtimeResponseId: pendingHandoff.runtimeResponseId,
          signal: executionAbort.signal,
        });
        return;
      }

      let handlerResult: AgentBridgeHandlerResult | void;
      try {
        handlerResult = await this.#handler(event, {
          signal: executionAbort.signal,
          runtimeRequestKey,
          reportProgress,
        });
      } catch (handlerError) {
        clearLeaseTimers();
        if (cutoffError || executionAbort.signal.aborted) {
          return;
        }
        this.#onError?.(handlerError, { phase: 'handler', eventId: event.id });
        const rawMessage = handlerError instanceof Error ? handlerError.message : String(handlerError);
        const safeMessage = this.#client.redact(rawMessage).slice(0, 4000);
        try {
          await this.#client.ackEvent({
            eventId: event.id,
            claimToken,
            state: 'failed',
            runtimeRequestKey,
            error: safeMessage,
            signal: executionAbort.signal,
          });
        } catch (ackError) {
          this.#onError?.(ackError, { phase: 'ack_failed', eventId: event.id });
        }
        return;
      }

      if (cutoffError || executionAbort.signal.aborted) {
        return;
      }

      const outcome: AgentChannelReplyOutcome = handlerResult?.outcome ?? 'completed';
      const replyContent = handlerResult?.skipReply
        ? undefined
        : (handlerResult?.replyContent ?? handlerResult?.content)?.trim();
      const detail = handlerResult?.detail ?? handlerResult?.summary;

      if (replyContent) {
        await this.#deliverReplyWithRecovery({
          event,
          claimToken,
          replyContent,
          idempotencyKey: replyIdempotencyKey,
          outcome,
          summary: detail,
          threadId: handlerResult?.threadId,
          hasExplicitThreadId: Boolean(handlerResult && Object.prototype.hasOwnProperty.call(handlerResult, 'threadId')),
          runtimeRequestKey,
          runtimeSessionKey: handlerResult?.runtimeSessionKey,
          runtimeResponseId: handlerResult?.runtimeResponseId,
          signal: executionAbort.signal,
        });
      } else {
        try {
          await this.#client.ackEvent({
            eventId: event.id,
            claimToken,
            state: outcome,
            runtimeRequestKey,
            runtimeSessionKey: handlerResult?.runtimeSessionKey,
            runtimeResponseId: handlerResult?.runtimeResponseId,
            detail,
            signal: executionAbort.signal,
          });
        } catch (ackError) {
          this.#onError?.(ackError, { phase: 'ack_terminal', eventId: event.id });
        }
      }
    } finally {
      clearLeaseTimers();
      outerSignal?.removeEventListener('abort', onOuterAbort);
    }
  }

  #retainUnresolvedHandoff(
    params: {
      event: AgentChannelEvent;
      replyContent: string;
      idempotencyKey: string;
      outcome: AgentChannelReplyOutcome;
      summary?: string;
      threadId?: string | null;
      hasExplicitThreadId: boolean;
      runtimeSessionKey?: string;
      runtimeResponseId?: string;
    },
    error: unknown,
  ): UnresolvedHandoffRecord {
    const rawError = error instanceof Error ? error.message : String(error ?? 'Unknown error');
    const record: UnresolvedHandoffRecord = {
      eventId: params.event.id,
      replyContent: params.replyContent,
      idempotencyKey: params.idempotencyKey,
      outcome: params.outcome,
      summary: params.summary,
      threadId: params.threadId,
      hasExplicitThreadId: params.hasExplicitThreadId,
      runtimeSessionKey: params.runtimeSessionKey,
      runtimeResponseId: params.runtimeResponseId,
      createdAt: Date.now(),
      lastError: this.#client.redact(rawError),
    };
    if (this.#unresolvedHandoffs.has(params.event.id)) {
      this.#unresolvedHandoffs.delete(params.event.id);
    }
    while (this.#unresolvedHandoffs.size >= this.#maxUnresolvedHandoffs) {
      const oldestKey = this.#unresolvedHandoffs.keys().next().value;
      if (oldestKey === undefined) break;
      this.#unresolvedHandoffs.delete(oldestKey);
    }
    this.#unresolvedHandoffs.set(params.event.id, record);
    this.#onUnresolvedHandoff?.(record);
    return record;
  }

  async #deliverReplyWithRecovery(params: {
    event: AgentChannelEvent;
    claimToken: string;
    replyContent: string;
    idempotencyKey: string;
    outcome: AgentChannelReplyOutcome;
    summary?: string;
    threadId?: string | null;
    hasExplicitThreadId: boolean;
    runtimeRequestKey: string;
    runtimeSessionKey?: string;
    runtimeResponseId?: string;
    signal: AbortSignal;
  }): Promise<void> {
    let lastError: unknown = null;

    for (let attempt = 1; attempt <= this.#replyMaxAttempts; attempt += 1) {
      if (params.signal.aborted) {
        this.#retainUnresolvedHandoff(params, params.signal.reason ?? lastError ?? new Error('Aborted before reply'));
        return;
      }

      try {
        await this.#client.replyEvent({
          eventId: params.event.id,
          claimToken: params.claimToken,
          content: params.replyContent,
          ...(params.hasExplicitThreadId ? { threadId: params.threadId ?? null } : {}),
          idempotencyKey: params.idempotencyKey,
          outcome: params.outcome,
          summary: params.summary,
          runtimeRequestKey: params.runtimeRequestKey,
          runtimeSessionKey: params.runtimeSessionKey,
          runtimeResponseId: params.runtimeResponseId,
          signal: params.signal,
        });
        this.#unresolvedHandoffs.delete(params.event.id);
        return;
      } catch (error) {
        lastError = error;
        if (params.signal.aborted || isAbortError(error)) {
          this.#retainUnresolvedHandoff(params, error);
          return;
        }
        if (isClaimOrAuthCutoffError(error)) {
          if (error instanceof DeftAgentBridgeError && error.status === 409 && error.code === 'STALE_CLAIM') {
            this.#retainUnresolvedHandoff(params, error);
          }
          this.#onError?.(error, { phase: 'reply', eventId: params.event.id });
          return;
        }
        const isIdempotencyInProgress = error instanceof DeftAgentBridgeError
          && error.status === 409
          && error.code === 'IDEMPOTENCY_IN_PROGRESS';
        if (!isIdempotencyInProgress && !isTransientBridgeError(error)) {
          this.#onError?.(error, { phase: 'reply', eventId: params.event.id });
          return;
        }
        this.#onError?.(error, { phase: 'reply_retry', eventId: params.event.id });
        if (attempt < this.#replyMaxAttempts) {
          const backoffMs = this.#replyRetryBaseDelayMs * (2 ** (attempt - 1));
          await delayWithSignal(backoffMs, params.signal);
          if (params.signal.aborted) {
            this.#retainUnresolvedHandoff(params, params.signal.reason ?? error);
            return;
          }
        }
      }
    }

    if (params.signal.aborted) {
      this.#retainUnresolvedHandoff(params, params.signal.reason ?? lastError ?? new Error('Aborted before reconcile'));
      return;
    }

    // All transient /reply retries were exhausted after the handler already ran
    // with `runtimeRequestKey`: check POST /reconcile first so we only record
    // `work_completed_handoff_uncertain` when durable effects exist (or when an
    // older server does not expose /reconcile and accepts the ack directly).
    const submitUncertainHandoff = async (): Promise<void> => {
      if (params.signal.aborted) {
        this.#retainUnresolvedHandoff(params, params.signal.reason ?? lastError);
        return;
      }
      try {
        await this.#client.reconcileUncertainHandoff({
          eventId: params.event.id,
          claimToken: params.claimToken,
          runtimeRequestKey: params.runtimeRequestKey,
          runtimeSessionKey: params.runtimeSessionKey,
          detail: params.summary
            ?? `Reply handoff uncertain after ${this.#replyMaxAttempts} attempts: ${
              this.#client.redact(lastError instanceof Error ? lastError.message : String(lastError))
            }`,
          signal: params.signal,
        });
        this.#unresolvedHandoffs.delete(params.event.id);
      } catch (ackError) {
        if (params.signal.aborted || isAbortError(ackError)) {
          this.#retainUnresolvedHandoff(params, ackError);
          return;
        }
        if (ackError instanceof DeftAgentBridgeError && ackError.status === 409 && ackError.code === 'NO_DURABLE_EFFECTS') {
          this.#retainUnresolvedHandoff(params, ackError);
          this.#onError?.(ackError, { phase: 'unresolved_handoff', eventId: params.event.id });
          return;
        }
        this.#retainUnresolvedHandoff(params, ackError);
        this.#onError?.(ackError, { phase: 'reconcile_uncertain_handoff', eventId: params.event.id });
      }
    };

    try {
      const reconciliation = await this.#client.reconcile({
        eventId: params.event.id,
        claimToken: params.claimToken,
        runtimeRequestKey: params.runtimeRequestKey,
        signal: params.signal,
      });

      if (reconciliation.has_durable_effects) {
        await submitUncertainHandoff();
        return;
      }

      const noDurableEffectsError = new DeftAgentBridgeError(
        `Reply handoff unresolved for event ${params.event.id} and no durable Deft effects were recorded`,
        409,
        'NO_DURABLE_EFFECTS',
        reconciliation,
      );
      this.#retainUnresolvedHandoff(params, noDurableEffectsError);
      this.#onError?.(noDurableEffectsError, { phase: 'unresolved_handoff', eventId: params.event.id });
    } catch (reconcileError) {
      if (params.signal.aborted || isAbortError(reconcileError)) {
        this.#retainUnresolvedHandoff(params, reconcileError);
        return;
      }
      if (reconcileError instanceof DeftAgentBridgeError && reconcileError.status === 404) {
        await submitUncertainHandoff();
        return;
      }
      this.#retainUnresolvedHandoff(params, reconcileError);
      this.#onError?.(reconcileError, { phase: 'unresolved_handoff', eventId: params.event.id });
    }
  }

  async #runLoop(signal: AbortSignal): Promise<void> {
    try {
      if (this.#connectOnStart) {
        let connectErrors = 0;
        let connected = false;

        while (this.#running && !signal.aborted) {
          try {
            await this.#client.connect({ signal });
            connected = true;
            break;
          } catch (error) {
            if (!this.#running || signal.aborted) {
              return;
            }
            if (this.#endOn(error, 'connect')) return;
            if (hasErrorCode(error, AGENT_PAUSED) || hasErrorCode(error, AGENT_UNHEALTHY)) {
              this.#setState(error.code === AGENT_UNHEALTHY ? 'unhealthy' : 'paused', error);
              await delayWithSignal(this.#pausedPollIntervalMs, signal);
              continue;
            }
            this.#onError?.(error, { phase: 'connect' });
            const backoffMs = computeExponentialBackoffMs(
              this.#connectRetryBaseDelayMs,
              this.#maxConnectBackoffMs,
              connectErrors,
            );
            connectErrors += 1;
            await delayWithSignal(backoffMs, signal);
          }
        }

        if (!connected || !this.#running || signal.aborted) {
          return;
        }
        this.#setState('running');
      }

      let consecutiveErrors = 0;

      while (this.#running && !signal.aborted) {
        try {
          if (this.#readyToPoll && !(await this.#readyToPoll(signal))) {
            await delayWithSignal(Math.min(this.#pausedPollIntervalMs, 15_000), signal);
            continue;
          }
          const count = await this.runOnce(signal);
          consecutiveErrors = 0;
          if (count === 0 && this.#running && !signal.aborted) {
            await delayWithSignal(this.#pollIntervalMs, signal);
          }
        } catch (error) {
          if (!this.#running || signal.aborted) {
            break;
          }
          if (this.#endOn(error, 'poll')) return;
          if (hasErrorCode(error, AGENT_PAUSED) || hasErrorCode(error, AGENT_UNHEALTHY)) {
            consecutiveErrors = 0;
            this.#setState(error.code === AGENT_UNHEALTHY ? 'unhealthy' : 'paused', error);
            await delayWithSignal(this.#pausedPollIntervalMs, signal);
            continue;
          }
          this.#onError?.(error, { phase: 'poll' });
          const backoffMs = computeExponentialBackoffMs(
            this.#pollIntervalMs,
            this.#maxPollBackoffMs,
            consecutiveErrors,
          );
          consecutiveErrors += 1;
          await delayWithSignal(backoffMs, signal);
        }
      }
    } finally {
      this.#running = false;
      if (this.#state !== 'reconnect_required' && this.#state !== 'replaced' && this.#state !== 'access_changed' && this.#state !== 'removed') {
        this.#setState('stopped');
      }
    }
  }
}
