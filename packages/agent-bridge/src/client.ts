import { randomUUID } from 'node:crypto';

export const AGENT_CHANNEL_PROTOCOL_VERSION = 'deft.agent_channel.v2' as const;

export const AGENT_CHANNEL_REQUIRED_RUNTIME_CAPABILITIES = [
  'renewable_leases',
  'fencing_tokens',
  'terminal_outcomes',
  'runtime_reconciliation_v1',
  'runtime_attestation_v1',
] as const;

/**
 * Declared by the program people run for their own @claude or @codex. Deft then
 * gives work to the window started last, and knows that only the owner is answered.
 */
export const PERSONAL_PROGRAM_CAPABILITY = 'personal_program_v1';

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
  /** What was said before this event, as far as the agent may read it. Older servers leave it out. */
  conversation?: AgentChannelConversation | null;
  /** What was decided and what for. Missing on other events, from older servers, and when nobody asked for the work. */
  decision?: AgentChannelDecision | null;
}

export interface AgentChannelConversation {
  title?: string | null;
  author?: string | null;
  author_is_agent?: boolean;
  /** Oldest first. */
  earlier?: AgentChannelSaid[];
  shortened?: boolean;
}

export interface AgentChannelSaid {
  author: string;
  from_you?: boolean;
  text: string;
  attachments?: string[];
}

export type AgentChannelStepState = 'waiting' | 'running' | 'done' | 'failed' | 'rejected' | 'expired';

/** Comes with an `approval.resolved` event when a person's request is behind the proposal. */
export interface AgentChannelDecision {
  /** An earlier delivery of this decision reached a program, and it never said how that ended. */
  started_before?: boolean;
  /** The request the proposal was made for: its kind of event, who asked, and their words. */
  asked: { kind: string; author: string; text: string; attachments?: string[]; title?: string | null; document_id?: string | null };
  /** The rest of that conversation, before the request and from then until the decision. Oldest first. */
  earlier?: AgentChannelSaid[];
  since?: AgentChannelSaid[];
  shortened?: boolean;
  /** `reason`: the error, or why it was rejected. */
  proposal: {
    action: string;
    state: AgentChannelStepState;
    params?: Record<string, unknown>;
    result?: Record<string, unknown> | null;
    reason?: string | null;
  };
  /** What else the agent did or proposed for the same request. Oldest first. */
  other_steps?: Array<{
    action: string;
    state: AgentChannelStepState;
    name?: string | null;
    result?: Record<string, unknown> | null;
    reason?: string | null;
  }>;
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
    owner_user_id?: string | null;
    access_preset?: string | null;
    allowed_user_count?: number;
  };
  connection?: Record<string, unknown> | null;
  /** The program this one took over from, when that one was still running. */
  replaced?: { worker_id: string; since: string | null } | null;
  older_program_running?: boolean;
}

export interface PollEventsOptions {
  limit?: number;
  leaseMs?: number;
  cursor?: string | null;
  kind?: 'certification.challenge';
  signal?: AbortSignal;
}

export interface PollEventsResponse {
  older_program_running?: boolean;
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
  lease_ms?: number;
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

export type PersonalProgramState = 'ready' | 'signed_out' | 'not_installed';

export interface ReportStatusOptions {
  programState?: PersonalProgramState;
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
  lease_ms?: number;
  state: AgentChannelStatusState;
  detail: string | null;
  connection?: Record<string, unknown> | null;
  lease_expires_at?: string | null;
  event?: Partial<AgentChannelEvent>;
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

export type ReconcileOptions = ReconcileRuntimeAttemptOptions;

export interface ReconcileRuntimeAttemptResponse {
  ok: boolean;
  runtime_request_key: string;
  attempt_started_at?: string;
  has_durable_effects: boolean;
  effects?: Record<string, unknown>;
}

export type ReconcileResponse = ReconcileRuntimeAttemptResponse;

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

export function redactSecrets(text: string, extraSecret?: string): string {
  let output = text;
  if (extraSecret && extraSecret.length > 0) {
    output = output.split(extraSecret).join('[REDACTED]');
  }
  output = output.replace(
    /\bBearer\s+(?!token\b|tokens\b|header\b|headers\b|auth\b|authentication\b)[^\s"'`<>]+/gi,
    'Bearer [REDACTED]',
  );
  output = output.replace(/\bdeft_(?:ch|mcp|emp|ag|pat|setup)_[A-Za-z0-9_-]+/g, '[REDACTED]');
  output = output.replace(/\bdeft_[0-9a-f]{32,}\b/gi, '[REDACTED]');
  return output;
}

export function redactMultipleSecrets(
  input: string,
  extraSecrets: readonly (string | undefined | null)[],
): string {
  let output = redactSecrets(input);
  for (const secret of extraSecrets) {
    if (secret && secret.length > 0) {
      output = redactSecrets(output, secret);
    }
  }
  return output;
}

export function redactValue(value: unknown, extraSecret?: string, seen = new WeakSet<object>()): unknown {
  if (typeof value === 'string') {
    return redactSecrets(value, extraSecret);
  }
  if (value === null || typeof value !== 'object') {
    return value;
  }
  if (seen.has(value)) {
    return '[Circular]';
  }
  seen.add(value);
  if (Array.isArray(value)) {
    return value.map((item) => redactValue(item, extraSecret, seen));
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    out[k] = redactValue(v, extraSecret, seen);
  }
  return out;
}

export class DeftAgentBridgeError extends Error {
  readonly status: number;
  readonly code: string;
  readonly body: unknown;

  constructor(message: string, status: number, code: string, body?: unknown) {
    super(redactSecrets(message));
    this.name = 'DeftAgentBridgeError';
    this.status = status;
    this.code = redactSecrets(code);
    this.body = body === undefined ? null : redactValue(body);
  }
}

/** Deft paused this agent: the keys stay good, and work comes again after Resume. */
export const AGENT_PAUSED = 'AGENT_PAUSED';
export const AGENT_UNHEALTHY = 'AGENT_UNHEALTHY';
/** Someone removed this agent from Deft for good. */
export const AGENT_REMOVED = 'AGENT_REMOVED';
/** A program that started later has taken over. */
export const AGENT_STARTED_ELSEWHERE = 'AGENT_STARTED_ELSEWHERE';
export const AGENT_ACCESS_CHANGED = 'AGENT_ACCESS_CHANGED';

export function hasErrorCode(error: unknown, code: string): error is DeftAgentBridgeError {
  return error instanceof DeftAgentBridgeError && error.code === code;
}

export function isClaimOrAuthCutoffError(error: unknown): boolean {
  if (!(error instanceof DeftAgentBridgeError)) return false;
  if (error.status === 401 || error.status === 403 || error.status === 404) return true;
  if (error.status === 409 && error.code === 'STALE_CLAIM') return true;
  return false;
}

export function isTransientBridgeError(error: unknown): boolean {
  if (error instanceof DeftAgentBridgeError) {
    if (error.code === 'RESPONSE_READ_ERROR') return true;
    if (error.code === 'INVALID_RESPONSE') return false;
    if (error.status === 409 && error.code === 'IDEMPOTENCY_IN_PROGRESS') return true;
    return error.status === 429 || error.status >= 500;
  }
  if (error instanceof Error && error.name === 'AbortError') {
    return false;
  }
  return error instanceof Error;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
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
  #supportsProgramState = true;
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

    let end = trimmedUrl.length;
    while (end > 0 && trimmedUrl[end - 1] === '/') end--;
    this.channelUrl = trimmedUrl.slice(0, end);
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

  redact(text: string): string {
    return redactSecrets(text, this.#channelToken);
  }

  async connect(options?: { signal?: AbortSignal; programState?: PersonalProgramState }): Promise<ConnectResponse> {
    const query = new URLSearchParams({
      worker_id: this.workerId,
      protocol_version: AGENT_CHANNEL_PROTOCOL_VERSION,
      adapter_version: this.adapterVersion,
      capabilities: this.capabilities.join(','),
    });
    if (options?.programState) query.set('program_state', options.programState);
    if (this.callerEmployeeSlug) {
      query.set('caller_employee_slug', this.callerEmployeeSlug);
    }
    return this.#requestJson<ConnectResponse>(
      'GET',
      `/connect?${query.toString()}`,
      undefined,
      options?.signal,
      (data) => {
        if (data.ok !== true || typeof data.protocol_version !== 'string' || !Array.isArray(data.capabilities)) {
          return 'expected { ok: true, protocol_version: string, capabilities: array }';
        }
        return null;
      },
    );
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
    if (options?.kind) {
      query.set('kind', options.kind);
    }
    if (this.callerEmployeeSlug) {
      query.set('caller_employee_slug', this.callerEmployeeSlug);
    }
    return this.#requestJson<PollEventsResponse>(
      'GET',
      `/events?${query.toString()}`,
      undefined,
      options?.signal,
      (data) => {
        if (data.ok !== true || !Array.isArray(data.events)) {
          return 'expected { ok: true, events: array }';
        }
        for (const item of data.events) {
          if (
            !isRecord(item)
            || typeof item.id !== 'string'
            || item.id.trim().length === 0
            || typeof item.kind !== 'string'
            || typeof item.status !== 'string'
          ) {
            return 'expected each event in events array to be an object with non-empty string id, kind, and status';
          }
        }
        return null;
      },
    );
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
    return this.#requestJson<AckEventResponse>(
      'POST',
      '/ack',
      body,
      options.signal,
      (data) => {
        if (data.ok !== true || !isRecord(data.event)) {
          return 'expected { ok: true, event: object }';
        }
        return null;
      },
    );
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
    return this.#requestJson<ReplyEventResponse>(
      'POST',
      '/reply',
      body,
      options.signal,
      (data) => {
        if (data.ok !== true) {
          return 'expected { ok: true }';
        }
        return null;
      },
    );
  }

  async reportStatus(options: ReportStatusOptions): Promise<ReportStatusResponse> {
    const body = compactObject({
      state: options.state,
      event_id: options.eventId,
      claim_token: options.claimToken,
      lease_ms: options.leaseMs,
      detail: options.detail,
      worker_id: options.workerId ?? this.workerId,
      program_state: this.#supportsProgramState ? options.programState : undefined,
      caller_employee_slug: this.callerEmployeeSlug,
    });
    const send = () => this.#requestJson<ReportStatusResponse>(
      'POST',
      '/status',
      body,
      options.signal,
      (data) => {
        if (data.ok !== true) {
          return 'expected { ok: true }';
        }
        return null;
      },
    );
    try {
      return await send();
    } catch (error) {
      // Older servers reject unknown status fields before applying the update.
      if (!body.program_state || !hasErrorCode(error, 'VALIDATION_ERROR') || error.status !== 400) throw error;
      this.#supportsProgramState = false;
      delete body.program_state;
      return send();
    }
  }

  async reconcile(options: ReconcileRuntimeAttemptOptions): Promise<ReconcileRuntimeAttemptResponse> {
    const body = compactObject({
      event_id: options.eventId,
      claim_token: options.claimToken,
      runtime_request_key: options.runtimeRequestKey,
      caller_employee_slug: this.callerEmployeeSlug,
    });
    return this.#requestJson<ReconcileRuntimeAttemptResponse>(
      'POST',
      '/reconcile',
      body,
      options.signal,
      (data) => {
        if (data.ok !== true || typeof data.has_durable_effects !== 'boolean') {
          return 'expected { ok: true, has_durable_effects: boolean }';
        }
        return null;
      },
    );
  }

  async reconcileRuntimeAttempt(options: ReconcileRuntimeAttemptOptions): Promise<ReconcileRuntimeAttemptResponse> {
    return this.reconcile(options);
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
        limit: 1,
        leaseMs,
        kind: 'certification.challenge',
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
            redactValue(challenge, this.#channelToken),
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
    validate?: (data: Record<string, unknown>) => string | null,
  ): Promise<T> {
    const endpoint = path.split('?')[0] ?? path;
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

    let response: Response;
    try {
      response = await this.#fetchImpl(url, {
        method,
        headers,
        body: serializedBody,
        signal,
      });
    } catch (error) {
      const rawMessage = error instanceof Error ? error.message : String(error);
      const sanitizedMessage = this.redact(rawMessage);
      if (error instanceof Error && error.name === 'AbortError') {
        const abortErr = new Error(sanitizedMessage);
        abortErr.name = 'AbortError';
        throw abortErr;
      }
      throw new Error(sanitizedMessage);
    }

    let rawText = '';
    try {
      rawText = await response.text();
    } catch (error) {
      const rawMessage = error instanceof Error ? error.message : String(error);
      throw new DeftAgentBridgeError(
        this.redact(`Agent Channel ${method} ${endpoint} failed reading response body: ${rawMessage}`),
        response.status || 502,
        'RESPONSE_READ_ERROR',
        null,
      );
    }

    let parsed: unknown = null;
    let jsonValid = false;
    if (rawText.trim().length > 0) {
      try {
        parsed = JSON.parse(rawText);
        jsonValid = true;
      } catch {
        jsonValid = false;
      }
    }

    if (!response.ok) {
      const parsedObj = isRecord(parsed) ? parsed : null;
      const rawCode = typeof parsedObj?.code === 'string' && parsedObj.code.trim().length > 0
        ? parsedObj.code
        : `HTTP_${response.status}`;
      const rawMessage = typeof parsedObj?.error === 'string' && parsedObj.error.trim().length > 0
        ? parsedObj.error
        : `Agent Channel ${method} ${endpoint} failed with HTTP ${response.status}`;
      const redactedBody = redactValue(jsonValid ? parsed : (rawText || null), this.#channelToken);
      throw new DeftAgentBridgeError(
        this.redact(rawMessage),
        response.status,
        this.redact(rawCode),
        redactedBody,
      );
    }

    if (!jsonValid || !isRecord(parsed)) {
      throw new DeftAgentBridgeError(
        this.redact(`Agent Channel ${method} ${endpoint} returned malformed JSON response`),
        response.status,
        'INVALID_RESPONSE',
        redactValue(jsonValid ? parsed : (rawText || null), this.#channelToken),
      );
    }

    if (validate) {
      const validationError = validate(parsed);
      if (validationError) {
        throw new DeftAgentBridgeError(
          this.redact(`Agent Channel ${method} ${endpoint} returned invalid response shape: ${validationError}`),
          response.status,
          'INVALID_RESPONSE',
          redactValue(parsed, this.#channelToken),
        );
      }
    }

    return parsed as T;
  }
}
