import { createHash } from 'node:crypto';
import {
  AGENT_CHANNEL_DEFAULT_LEASE_MS,
  DeftAgentBridgeClient,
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
  outcome?: 'completed' | 'needs_human' | 'blocked' | 'failed';
  summary?: string;
  threadId?: string | null;
  runtimeSessionKey?: string;
  runtimeResponseId?: string;
}

export type AgentBridgeEventHandler = (
  event: AgentChannelEvent,
  ctx: AgentBridgeHandlerContext,
) => Promise<AgentBridgeHandlerResult | void> | AgentBridgeHandlerResult | void;

export interface DeftAgentBridgeWorkerOptions {
  client: DeftAgentBridgeClient;
  handler: AgentBridgeEventHandler;
  leaseMs?: number;
  pollIntervalMs?: number;
  maxPollBackoffMs?: number;
  pollLimit?: number;
  replyMaxAttempts?: number;
  replyRetryBaseDelayMs?: number;
  connectOnStart?: boolean;
  onError?: (error: unknown, context: { phase: string; eventId?: string }) => void;
  onLeaseRenewed?: (eventId: string) => void;
}

function deterministicKey(prefix: string, eventId: string, claimToken: string): string {
  const digest = createHash('sha256')
    .update(`${eventId}\0${claimToken}`)
    .digest('hex')
    .slice(0, 32);
  return `${prefix}:${eventId.slice(0, 96)}:${digest}`;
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
    timer.unref?.();
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export class DeftAgentBridgeWorker {
  readonly #client: DeftAgentBridgeClient;
  readonly #handler: AgentBridgeEventHandler;
  readonly #leaseMs: number;
  readonly #pollIntervalMs: number;
  readonly #maxPollBackoffMs: number;
  readonly #pollLimit: number;
  readonly #replyMaxAttempts: number;
  readonly #replyRetryBaseDelayMs: number;
  readonly #connectOnStart: boolean;
  readonly #onError?: (error: unknown, context: { phase: string; eventId?: string }) => void;
  readonly #onLeaseRenewed?: (eventId: string) => void;

  #running = false;
  #stopController: AbortController | null = null;
  #loopPromise: Promise<void> | null = null;

  constructor(options: DeftAgentBridgeWorkerOptions) {
    this.#client = options.client;
    this.#handler = options.handler;
    this.#leaseMs = options.leaseMs ?? AGENT_CHANNEL_DEFAULT_LEASE_MS;
    this.#pollIntervalMs = options.pollIntervalMs ?? 1_000;
    this.#maxPollBackoffMs = options.maxPollBackoffMs ?? 30_000;
    this.#pollLimit = options.pollLimit ?? 1;
    this.#replyMaxAttempts = Math.max(1, options.replyMaxAttempts ?? 3);
    this.#replyRetryBaseDelayMs = Math.max(0, options.replyRetryBaseDelayMs ?? 100);
    this.#connectOnStart = options.connectOnStart ?? false;
    this.#onError = options.onError;
    this.#onLeaseRenewed = options.onLeaseRenewed;
  }

  get isRunning(): boolean {
    return this.#running;
  }

  start(): Promise<void> {
    if (this.#running && this.#loopPromise) {
      return this.#loopPromise;
    }
    this.#running = true;
    this.#stopController = new AbortController();
    this.#loopPromise = this.#runLoop(this.#stopController.signal);
    return this.#loopPromise;
  }

  async stop(): Promise<void> {
    this.#running = false;
    if (this.#stopController && !this.#stopController.signal.aborted) {
      this.#stopController.abort(new Error('Worker stopped'));
    }
    if (this.#loopPromise) {
      await this.#loopPromise.catch(() => {});
      this.#loopPromise = null;
    }
    this.#stopController = null;
  }

  async runOnce(signal?: AbortSignal): Promise<number> {
    const polled = await this.#client.pollEvents({
      limit: this.#pollLimit,
      leaseMs: this.#leaseMs,
      signal,
    });
    for (const event of polled.events) {
      if (signal?.aborted) break;
      await this.processEvent(event, signal);
    }
    return polled.events.length;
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

    try {
      await this.#client.ackEvent({
        eventId: event.id,
        claimToken,
        state: 'received',
        leaseMs: this.#leaseMs,
        runtimeRequestKey,
        detail: 'Event claimed by agent bridge worker',
        signal: outerSignal,
      });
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

    const renewIntervalMs = Math.max(10, Math.floor(this.#leaseMs / 2));
    let leaseTimer: ReturnType<typeof setTimeout> | null = null;
    let leaseLoopActive = true;

    const clearLeaseTimer = () => {
      leaseLoopActive = false;
      if (leaseTimer !== null) {
        clearTimeout(leaseTimer);
        leaseTimer = null;
      }
    };

    const scheduleLeaseRenewal = () => {
      if (!leaseLoopActive || executionAbort.signal.aborted) return;
      leaseTimer = setTimeout(() => {
        void (async () => {
          if (!leaseLoopActive || executionAbort.signal.aborted) return;
          try {
            await this.#client.renewLease({
              eventId: event.id,
              claimToken,
              leaseMs: this.#leaseMs,
              signal: executionAbort.signal,
            });
            this.#onLeaseRenewed?.(event.id);
          } catch (error) {
            if (isClaimOrAuthCutoffError(error)) {
              cutoffError = error;
              clearLeaseTimer();
              if (!executionAbort.signal.aborted) {
                executionAbort.abort(error);
              }
              this.#onError?.(error, { phase: 'lease_renew_cutoff', eventId: event.id });
              return;
            }
            if (!executionAbort.signal.aborted) {
              this.#onError?.(error, { phase: 'lease_renew', eventId: event.id });
            }
          }
          scheduleLeaseRenewal();
        })();
      }, renewIntervalMs);
      leaseTimer.unref?.();
    };

    scheduleLeaseRenewal();

    const reportProgress = async (detail: string): Promise<void> => {
      try {
        await this.#client.reportStatus({
          state: 'working',
          eventId: event.id,
          claimToken,
          leaseMs: this.#leaseMs,
          detail,
          signal: executionAbort.signal,
        });
      } catch (error) {
        if (isClaimOrAuthCutoffError(error)) {
          cutoffError = error;
          clearLeaseTimer();
          if (!executionAbort.signal.aborted) {
            executionAbort.abort(error);
          }
        }
        throw error;
      }
    };

    try {
      let handlerResult: AgentBridgeHandlerResult | void;
      try {
        handlerResult = await this.#handler(event, {
          signal: executionAbort.signal,
          runtimeRequestKey,
          reportProgress,
        });
      } catch (handlerError) {
        clearLeaseTimer();
        if (cutoffError || executionAbort.signal.aborted) {
          return;
        }
        this.#onError?.(handlerError, { phase: 'handler', eventId: event.id });
        const message = handlerError instanceof Error ? handlerError.message : String(handlerError);
        try {
          await this.#client.ackEvent({
            eventId: event.id,
            claimToken,
            state: 'failed',
            runtimeRequestKey,
            error: message.slice(0, 4000),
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
      const replyContent = handlerResult?.replyContent?.trim();

      if (replyContent) {
        await this.#deliverReplyWithRecovery({
          event,
          claimToken,
          replyContent,
          idempotencyKey: replyIdempotencyKey,
          outcome,
          summary: handlerResult?.summary,
          threadId: handlerResult?.threadId,
          hasExplicitThreadId: Boolean(handlerResult && Object.prototype.hasOwnProperty.call(handlerResult, 'threadId')),
          runtimeRequestKey,
          runtimeSessionKey: handlerResult?.runtimeSessionKey,
          runtimeResponseId: handlerResult?.runtimeResponseId,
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
            detail: handlerResult?.summary,
          });
        } catch (ackError) {
          this.#onError?.(ackError, { phase: 'ack_terminal', eventId: event.id });
        }
      }
    } finally {
      clearLeaseTimer();
      outerSignal?.removeEventListener('abort', onOuterAbort);
    }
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
  }): Promise<void> {
    let lastError: unknown = null;

    for (let attempt = 1; attempt <= this.#replyMaxAttempts; attempt += 1) {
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
        });
        return;
      } catch (error) {
        lastError = error;
        if (isClaimOrAuthCutoffError(error) || !isTransientBridgeError(error)) {
          this.#onError?.(error, { phase: 'reply', eventId: params.event.id });
          return;
        }
        this.#onError?.(error, { phase: 'reply_retry', eventId: params.event.id });
        if (attempt < this.#replyMaxAttempts) {
          const backoffMs = this.#replyRetryBaseDelayMs * (2 ** (attempt - 1));
          await delayWithSignal(backoffMs);
        }
      }
    }

    // All transient /reply retries were exhausted after the handler already ran
    // with `runtimeRequestKey`: reconcile uncertain handoff instead of re-running.
    try {
      await this.#client.reconcileUncertainHandoff({
        eventId: params.event.id,
        claimToken: params.claimToken,
        runtimeRequestKey: params.runtimeRequestKey,
        runtimeSessionKey: params.runtimeSessionKey,
        detail: params.summary
          ?? `Reply handoff uncertain after ${this.#replyMaxAttempts} attempts: ${
            lastError instanceof Error ? lastError.message : String(lastError)
          }`,
      });
    } catch (reconcileError) {
      this.#onError?.(reconcileError, { phase: 'reconcile_uncertain_handoff', eventId: params.event.id });
    }
  }

  async #runLoop(signal: AbortSignal): Promise<void> {
    if (this.#connectOnStart) {
      try {
        await this.#client.connect({ signal });
      } catch (error) {
        if (!signal.aborted) {
          this.#onError?.(error, { phase: 'connect' });
        }
      }
    }

    let consecutiveErrors = 0;

    while (this.#running && !signal.aborted) {
      try {
        const count = await this.runOnce(signal);
        consecutiveErrors = 0;
        if (count === 0 && this.#running && !signal.aborted) {
          await delayWithSignal(this.#pollIntervalMs, signal);
        }
      } catch (error) {
        if (!this.#running || signal.aborted) {
          break;
        }
        this.#onError?.(error, { phase: 'poll' });
        const backoffMs = Math.min(
          this.#maxPollBackoffMs,
          this.#pollIntervalMs * (2 ** consecutiveErrors),
        );
        consecutiveErrors += 1;
        await delayWithSignal(backoffMs, signal);
      }
    }
  }
}
