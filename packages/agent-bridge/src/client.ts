import { randomUUID } from 'node:crypto';

export const AGENT_CHANNEL_PROTOCOL_VERSION = 'deft.agent_channel.v2' as const;

export const AGENT_CHANNEL_REQUIRED_RUNTIME_CAPABILITIES = [
  'renewable_leases',
  'fencing_tokens',
  'terminal_outcomes',
  'runtime_reconciliation_v1',
  'runtime_attestation_v1',
] as const;

export const AGENT_CHANNEL_DEFAULT_LEASE_MS = 120_000;
export const DEFAULT_ADAPTER_VERSION = '@deft/agent-bridge/0.1.0';

export type FetchLike = typeof fetch;

export type AgentChannelAckState =
  | 'received'
  | 'completed'
  | 'needs_human'
  | 'blocked'
  | 'failed'
  | 'cancelled'
  | 'work_completed_handoff_uncertain';

export type AgentChannelReplyOutcome =
  | 'completed'
  | 'needs_human'
  | 'blocked'
  | 'failed'
  | 'cancelled';

export type AgentChannelStatusState =
  | 'idle'
  | 'typing'
  | 'working'
  | 'approval_pending'
  | 'degraded'
  | 'incompatible'
  | 'error'
  | 'offline';

export interface AgentChannelEvent {
  id: string;
  org_id?: string;
  agent_employee_id?: string;
  kind: string;
  source_kind?: string | null;
  source_id?: string | null;
  space_id?: string | null;
  thread_id?: string | null;
  actor_user_id?: string | null;
  payload: Record<string, unknown>;
  status: string;
  claim_token?: string | null;
  claim_owner?: string | null;
  claimed_at?: string | null;
  lease_expires_at?: string | null;
  delivery_count?: number;
  runtime_session_key?: string | null;
  created_at?: string;
  updated_at?: string;
}

export interface ConnectResponse {
  ok: boolean;
  protocol_version: string;
  server_release?: string;
  server_commit?: string;
  schema_head?: string;
  capabilities: string[];
  adapter_mode?: string;
  employee?: {
    id: string;
    slug: string;
    runtime_kind: string;
    trust_level: string;
  };
  connection?: Record<string, unknown> | null;
}

export interface PollEventsOptions {
  limit?: number;
  leaseMs?: number;
  cursor?: string | null;
  signal?: AbortSignal;
}

export interface PollEventsResponse {
  ok: boolean;
  protocol_version: string;
  capabilities: string[];
  adapter_mode?: string;
  cursor: string | null;
  events: AgentChannelEvent[];
}

export interface AckEventOptions {
  eventId: string;
  claimToken: string;
  state?: AgentChannelAckState;
  leaseMs?: number;
  runtimeRequestKey?: string;
  runtimeSessionKey?: string;
  runtimeResponseId?: string;
  detail?: string;
  error?: string;
  signal?: AbortSignal;
}

export interface AckEventResponse {
  ok: boolean;
  event: AgentChannelEvent;
}

export interface RenewLeaseOptions {
  eventId: string;
  claimToken: string;
  leaseMs?: number;
  workerId?: string;
  detail?: string;
  state?: 'working' | 'typing' | 'approval_pending';
  signal?: AbortSignal;
}

export interface ReplyEventOptions {
  eventId: string;
  claimToken: string;
  content: string;
  threadId?: string | null;
  idempotencyKey?: string;
  outcome?: AgentChannelReplyOutcome;
  summary?: string;
  runtimeRequestKey?: string;
  runtimeSessionKey?: string;
  runtimeResponseId?: string;
  signal?: AbortSignal;
}

export interface ReplyEventResponse {
  ok: boolean;
  idempotent?: boolean;
  reconciled?: boolean;
  outcome?: string;
  result: unknown;
}

export interface ReportStatusOptions {
  state: AgentChannelStatusState;
  eventId?: string;
  claimToken?: string;
  leaseMs?: number;
  detail?: string;
  workerId?: string;
  signal?: AbortSignal;
}

export interface ReportStatusResponse {
  ok: boolean;
  state: AgentChannelStatusState;
  detail: string | null;
  connection?: Record<string, unknown> | null;
}

export interface ReconcileUncertainHandoffOptions {
  eventId: string;
  claimToken: string;
  runtimeRequestKey: string;
  detail?: string;
  runtimeSessionKey?: string;
  signal?: AbortSignal;
}

export interface ReconcileRuntimeAttemptOptions {
  eventId: string;
  claimToken: string;
  runtimeRequestKey: string;
  signal?: AbortSignal;
}

export interface RunPrivateProbeOptions {
  timeoutMs?: number;
  pollIntervalMs?: number;
  leaseMs?: number;
  signal?: AbortSignal;
}

export interface PrivateProbeResult {
  ok: true;
  eventId: string;
  nonce: string;
  replyResult: ReplyEventResponse;
}

export interface DeftAgentBridgeClientOptions {
  channelUrl: string;
  channelToken: string;
  workerId?: string;
  adapterVersion?: string;
  capabilities?: readonly string[];
  callerEmployeeSlug?: string;
  fetchImpl?: FetchLike;
}

export class DeftAgentBridgeError extends Error {
  readonly status: number;
  readonly code: string;
  readonly body: unknown;

  constructor(message: string, status: number, code: string, body?: unknown) {
    super(message);
    this.name = 'DeftAgentBridgeError';
    this.status = status;
    this.code = code;
    this.body = body ?? null;
  }
}

export function isClaimOrAuthCutoffError(error: unknown): boolean {
  if (!(error instanceof DeftAgentBridgeError)) return false;
  if (error.status === 401 || error.status === 403 || error.status === 404) return true;
  if (error.status === 409 && error.code === 'STALE_CLAIM') return true;
  return false;
}

export function isTransientBridgeError(error: unknown): boolean {
  if (error instanceof DeftAgentBridgeError) {
    return error.status === 429 || error.status >= 500;
  }
  if (error instanceof Error && error.name === 'AbortError') {
    return false;
  }
  return error instanceof Error;
}

function compactObject(input: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(input)) {
    if (value !== undefined) {
      out[key] = value;
    }
  }
  return out;
}

function sleepWithSignal(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? Object.assign(new Error('Aborted'), { name: 'AbortError' }));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    timer.unref?.();
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason ?? Object.assign(new Error('Aborted'), { name: 'AbortError' }));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export class DeftAgentBridgeClient {
  readonly channelUrl: string;
  readonly workerId: string;
  readonly adapterVersion: string;
  readonly capabilities: readonly string[];
  readonly callerEmployeeSlug?: string;
  readonly #channelToken: string;
  readonly #fetchImpl: FetchLike;

  constructor(options: DeftAgentBridgeClientOptions) {
    const trimmedUrl = options.channelUrl?.trim();
    if (!trimmedUrl) {
      throw new Error('DeftAgentBridgeClient requires a non-empty channelUrl');
    }
    const trimmedToken = options.channelToken?.trim();
    if (!trimmedToken) {
      throw new Error('DeftAgentBridgeClient requires a non-empty channelToken');
    }

    this.channelUrl = trimmedUrl.replace(/\/+$/, '');
    this.#channelToken = trimmedToken;
    this.workerId = options.workerId?.trim() || `deft-bridge-${randomUUID()}`;
    this.adapterVersion = options.adapterVersion?.trim() || DEFAULT_ADAPTER_VERSION;
    this.capabilities = options.capabilities
      ? [...options.capabilities]
      : [...AGENT_CHANNEL_REQUIRED_RUNTIME_CAPABILITIES];
    this.callerEmployeeSlug = options.callerEmployeeSlug?.trim() || undefined;
    this.#fetchImpl = options.fetchImpl ?? globalThis.fetch;

    if (typeof this.#fetchImpl !== 'function') {
      throw new Error('No fetch implementation available; Node 20+ or custom fetchImpl is required');
    }
  }

  async connect(options?: { signal?: AbortSignal }): Promise<ConnectResponse> {
    const query = new URLSearchParams({
      worker_id: this.workerId,
      protocol_version: AGENT_CHANNEL_PROTOCOL_VERSION,
      adapter_version: this.adapterVersion,
      capabilities: this.capabilities.join(','),
    });
    if (this.callerEmployeeSlug) {
      query.set('caller_employee_slug', this.callerEmployeeSlug);
    }
    return this.#requestJson<ConnectResponse>('GET', `/connect?${query.toString()}`, undefined, options?.signal);
  }

  async pollEvents(options?: PollEventsOptions): Promise<PollEventsResponse> {
    const query = new URLSearchParams({
      protocol_version: AGENT_CHANNEL_PROTOCOL_VERSION,
      adapter_version: this.adapterVersion,
      capabilities: this.capabilities.join(','),
      worker_id: this.workerId,
    });
    if (options?.limit !== undefined) {
      query.set('limit', String(options.limit));
    }
    if (options?.leaseMs !== undefined) {
      query.set('lease_ms', String(options.leaseMs));
    }
    if (options?.cursor) {
      query.set('cursor', options.cursor);
    }
    if (this.callerEmployeeSlug) {
      query.set('caller_employee_slug', this.callerEmployeeSlug);
    }
    return this.#requestJson<PollEventsResponse>('GET', `/events?${query.toString()}`, undefined, options?.signal);
  }

  async ackEvent(options: AckEventOptions): Promise<AckEventResponse> {
    const body = compactObject({
      event_id: options.eventId,
      claim_token: options.claimToken,
      state: options.state ?? 'received',
      lease_ms: options.leaseMs,
      runtime_request_key: options.runtimeRequestKey,
      runtime_session_key: options.runtimeSessionKey,
      runtime_response_id: options.runtimeResponseId,
      detail: options.detail,
      error: options.error,
      caller_employee_slug: this.callerEmployeeSlug,
    });
    return this.#requestJson<AckEventResponse>('POST', '/ack', body, options.signal);
  }

  /**
   * Renews an active event lease via POST /status, which invokes
   * `renewAgentChannelEventLease` on the Deft Agent Channel v2 server.
   */
  async renewLease(options: RenewLeaseOptions): Promise<ReportStatusResponse> {
    return this.reportStatus({
      state: options.state ?? 'working',
      eventId: options.eventId,
      claimToken: options.claimToken,
      leaseMs: options.leaseMs,
      workerId: options.workerId ?? this.workerId,
      detail: options.detail,
      signal: options.signal,
    });
  }

  async replyEvent(options: ReplyEventOptions): Promise<ReplyEventResponse> {
    const body = compactObject({
      event_id: options.eventId,
      claim_token: options.claimToken,
      content: options.content,
      ...(Object.prototype.hasOwnProperty.call(options, 'threadId') ? { thread_id: options.threadId ?? null } : {}),
      idempotency_key: options.idempotencyKey,
      outcome: options.outcome ?? 'completed',
      summary: options.summary,
      runtime_request_key: options.runtimeRequestKey,
      runtime_session_key: options.runtimeSessionKey,
      runtime_response_id: options.runtimeResponseId,
      caller_employee_slug: this.callerEmployeeSlug,
    });
    return this.#requestJson<ReplyEventResponse>('POST', '/reply', body, options.signal);
  }

  async reportStatus(options: ReportStatusOptions): Promise<ReportStatusResponse> {
    const body = compactObject({
      state: options.state,
      event_id: options.eventId,
      claim_token: options.claimToken,
      lease_ms: options.leaseMs,
      detail: options.detail,
      worker_id: options.workerId ?? this.workerId,
      caller_employee_slug: this.callerEmployeeSlug,
    });
    return this.#requestJson<ReportStatusResponse>('POST', '/status', body, options.signal);
  }

  async reconcileRuntimeAttempt(options: ReconcileRuntimeAttemptOptions): Promise<Record<string, unknown>> {
    const body = compactObject({
      event_id: options.eventId,
      claim_token: options.claimToken,
      runtime_request_key: options.runtimeRequestKey,
      caller_employee_slug: this.callerEmployeeSlug,
    });
    return this.#requestJson<Record<string, unknown>>('POST', '/reconcile', body, options.signal);
  }

  async reconcileUncertainHandoff(options: ReconcileUncertainHandoffOptions): Promise<AckEventResponse> {
    return this.ackEvent({
      eventId: options.eventId,
      claimToken: options.claimToken,
      state: 'work_completed_handoff_uncertain',
      runtimeRequestKey: options.runtimeRequestKey,
      runtimeSessionKey: options.runtimeSessionKey,
      detail: options.detail,
      signal: options.signal,
    });
  }

  async runPrivateProbe(options?: RunPrivateProbeOptions): Promise<PrivateProbeResult> {
    const timeoutMs = options?.timeoutMs ?? 15_000;
    const pollIntervalMs = options?.pollIntervalMs ?? 250;
    const leaseMs = options?.leaseMs;
    const deadline = Date.now() + timeoutMs;

    while (Date.now() <= deadline) {
      if (options?.signal?.aborted) {
        throw options.signal.reason ?? Object.assign(new Error('Probe aborted'), { name: 'AbortError' });
      }

      const polled = await this.pollEvents({
        limit: 10,
        leaseMs,
        signal: options?.signal,
      });

      const challenge = polled.events.find(
        (event) =>
          event.kind === 'certification.challenge'
          && typeof event.payload?.nonce === 'string'
          && event.payload.nonce.trim().length > 0,
      );

      if (challenge) {
        const nonce = String(challenge.payload.nonce).trim();
        const claimToken = challenge.claim_token;
        if (!claimToken) {
          throw new DeftAgentBridgeError(
            'Certification challenge event did not include a claim_token',
            500,
            'MISSING_CLAIM_TOKEN',
            challenge,
          );
        }

        await this.ackEvent({
          eventId: challenge.id,
          claimToken,
          state: 'received',
          leaseMs,
          detail: 'Certification challenge received by portable bridge probe',
          signal: options?.signal,
        });

        const replyResult = await this.replyEvent({
          eventId: challenge.id,
          claimToken,
          content: `Private channel probe verified: ${nonce}`,
          idempotencyKey: `certification-reply:${challenge.id}:final`,
          outcome: 'completed',
          summary: 'Private channel certification probe succeeded',
          signal: options?.signal,
        });

        return {
          ok: true,
          eventId: challenge.id,
          nonce,
          replyResult,
        };
      }

      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      await sleepWithSignal(Math.min(pollIntervalMs, remaining), options?.signal);
    }

    throw new DeftAgentBridgeError(
      `Timed out after ${timeoutMs}ms waiting for a certification.challenge event`,
      408,
      'PROBE_TIMEOUT',
    );
  }

  async #requestJson<T>(
    method: 'GET' | 'POST',
    path: string,
    body?: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<T> {
    const url = `${this.channelUrl}${path}`;
    const headers: Record<string, string> = {
      Authorization: `Bearer ${this.#channelToken}`,
      Accept: 'application/json',
    };
    let serializedBody: string | undefined;
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
      serializedBody = JSON.stringify(body);
    }

    const response = await this.#fetchImpl(url, {
      method,
      headers,
      body: serializedBody,
      signal,
    });

    const parsed = await response.json().catch(() => null) as Record<string, unknown> | null;
    if (!response.ok) {
      const code = typeof parsed?.code === 'string' && parsed.code.trim().length > 0
        ? parsed.code
        : `HTTP_${response.status}`;
      const message = typeof parsed?.error === 'string' && parsed.error.trim().length > 0
        ? parsed.error
        : `Agent Channel ${method} ${path.split('?')[0]} failed with HTTP ${response.status}`;
      throw new DeftAgentBridgeError(message, response.status, code, parsed);
    }

    return parsed as T;
  }
}
