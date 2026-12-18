import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import {
  AGENT_CHANNEL_PROTOCOL_VERSION,
  AGENT_CHANNEL_REQUIRED_RUNTIME_CAPABILITIES,
  DeftAgentBridgeClient,
  DeftAgentBridgeWorker,
  runCli,
  type AgentChannelEvent,
  type FetchLike,
} from '../../../packages/agent-bridge/src/index.js';

const EXPECTED_TOKEN = 'deft_ch_test_secret_token_do_not_log_987654321';
const BASE_URL = 'https://deft.local/api/agent-channel/v1';

const ALLOWED_STATUS_KEYS = new Set([
  'state',
  'event_id',
  'claim_token',
  'lease_ms',
  'detail',
  'worker_id',
  'attestation',
  'caller_employee_slug',
]);

interface RecordedRequest {
  method: string;
  path: string;
  query: Record<string, string>;
  body: Record<string, unknown> | null;
  authorization: string | null;
}

interface FakeServerOptions {
  token?: string;
  initialEvents?: Array<Partial<AgentChannelEvent> & { id: string; kind: string }>;
  onStatus?: (req: RecordedRequest, callIndex: number) => Response | null;
  onReply?: (req: RecordedRequest, callIndex: number, commitReply: () => Response) => Response | Promise<Response> | null;
  onEventsPoll?: (callIndex: number, events: AgentChannelEvent[]) => void;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function createFakeAgentChannelServer(options: FakeServerOptions = {}) {
  const validToken = options.token ?? EXPECTED_TOKEN;
  const events: AgentChannelEvent[] = (options.initialEvents ?? []).map((item) => ({
    id: item.id,
    kind: item.kind,
    source_kind: item.source_kind ?? 'message',
    source_id: item.source_id ?? `src-${item.id}`,
    space_id: item.space_id ?? 'space-1',
    thread_id: item.thread_id ?? null,
    payload: item.payload ?? {},
    status: item.status ?? 'pending',
    claim_token: item.claim_token ?? null,
    claim_owner: item.claim_owner ?? null,
    claimed_at: item.claimed_at ?? null,
    lease_expires_at: item.lease_expires_at ?? null,
    delivery_count: item.delivery_count ?? 0,
  }));

  const requests: RecordedRequest[] = [];
  const runtimeAttempts = new Map<string, { eventId: string; status: string }>();
  const replyIdempotency = new Map<string, { eventId: string; messageId: string; content: string }>();
  const postedReplies: Array<{ eventId: string; content: string; idempotencyKey: string; outcome: string }> = [];
  let pollCalls = 0;
  let statusCalls = 0;
  let replyCalls = 0;
  let leaseRenewals = 0;
  let revoked = false;
  let paused = false;

  const fetchImpl: FetchLike = async (input, init) => {
    const rawUrl = typeof input === 'string'
      ? input
      : input instanceof URL
        ? input.toString()
        : input.url;
    const url = new URL(rawUrl);
    const method = (init?.method ?? 'GET').toUpperCase();
    const headers = new Headers(init?.headers);
    const authorization = headers.get('authorization');
    const body = typeof init?.body === 'string' && init.body.length > 0
      ? JSON.parse(init.body) as Record<string, unknown>
      : null;

    assert.ok(url.pathname.startsWith('/api/agent-channel/v1/'), `Unexpected path: ${url.pathname}`);
    const path = url.pathname.slice('/api/agent-channel/v1'.length);
    const query = Object.fromEntries(url.searchParams.entries());
    const recorded: RecordedRequest = { method, path, query, body, authorization };
    requests.push(recorded);

    if (revoked || authorization !== `Bearer ${validToken}`) {
      return jsonResponse({ error: 'Invalid channel bearer token', code: 'UNAUTHORIZED' }, 401);
    }
    if (paused) {
      return jsonResponse({ error: 'Agent employee is inactive, deleted, or missing', code: 'FORBIDDEN' }, 403);
    }

    if (method === 'GET' && path === '/events') {
      pollCalls += 1;
      const protocolVersion = query.protocol_version ?? '';
      const adapterVersion = query.adapter_version ?? '';
      const workerId = query.worker_id ?? '';
      const capabilities = (query.capabilities ?? '').split(',').map((v) => v.trim()).filter(Boolean);
      const missing = AGENT_CHANNEL_REQUIRED_RUNTIME_CAPABILITIES.filter((cap) => !capabilities.includes(cap));

      if (protocolVersion !== AGENT_CHANNEL_PROTOCOL_VERSION || !adapterVersion || missing.length > 0) {
        return jsonResponse({
          error: 'Agent Channel runtime is incompatible',
          code: 'INCOMPATIBLE_CHANNEL',
          protocol_version: AGENT_CHANNEL_PROTOCOL_VERSION,
          required_runtime_capabilities: [...AGENT_CHANNEL_REQUIRED_RUNTIME_CAPABILITIES],
        }, 426);
      }
      if (!workerId) {
        return jsonResponse({ error: 'worker_id is required', code: 'VALIDATION_ERROR' }, 400);
      }

      options.onEventsPoll?.(pollCalls, events);

      const limit = Number.parseInt(query.limit ?? '25', 10);
      const leaseMs = Number.parseInt(query.lease_ms ?? '120000', 10);
      const now = Date.now();
      const claimToken = randomUUID();
      const claimed: AgentChannelEvent[] = [];

      for (const ev of events) {
        if (claimed.length >= limit) break;
        const leaseExpired = !ev.lease_expires_at || Date.parse(ev.lease_expires_at) <= now;
        const claimableStatus = ['pending', 'delivered', 'acknowledged', 'running', 'approval_pending'].includes(ev.status);
        if (claimableStatus && (!ev.claim_token || leaseExpired)) {
          ev.status = ev.status === 'pending' ? 'delivered' : ev.status;
          ev.claim_token = claimToken;
          ev.claim_owner = workerId;
          ev.claimed_at = new Date(now).toISOString();
          ev.lease_expires_at = new Date(now + leaseMs).toISOString();
          ev.delivery_count = (ev.delivery_count ?? 0) + 1;
          claimed.push({ ...ev, payload: { ...ev.payload } });
        }
      }

      return jsonResponse({
        ok: true,
        protocol_version: AGENT_CHANNEL_PROTOCOL_VERSION,
        capabilities: [...AGENT_CHANNEL_REQUIRED_RUNTIME_CAPABILITIES],
        adapter_mode: 'supervised_runtime',
        cursor: claimed.at(-1)?.id ?? null,
        events: claimed,
      });
    }

    if (method === 'POST' && path === '/ack') {
      const eventId = String(body?.event_id ?? '');
      const claimToken = String(body?.claim_token ?? '');
      const state = String(body?.state ?? 'received');
      const event = events.find((e) => e.id === eventId);
      if (!event) return jsonResponse({ error: 'Channel event not found', code: 'NOT_FOUND' }, 404);
      if (!event.claim_token || event.claim_token !== claimToken) {
        return jsonResponse({ error: 'Claim is stale', code: 'STALE_CLAIM' }, 409);
      }

      if (state === 'received') {
        const reqKey = typeof body?.runtime_request_key === 'string' ? body.runtime_request_key : null;
        if (reqKey) {
          runtimeAttempts.set(reqKey, { eventId: event.id, status: 'started' });
        }
        const leaseMs = typeof body?.lease_ms === 'number' ? body.lease_ms : 120_000;
        event.status = 'acknowledged';
        event.lease_expires_at = new Date(Date.now() + leaseMs).toISOString();
        return jsonResponse({ ok: true, event: { ...event } });
      }

      if (state === 'work_completed_handoff_uncertain') {
        const reqKey = typeof body?.runtime_request_key === 'string' ? body.runtime_request_key : null;
        if (!reqKey) {
          return jsonResponse({ error: 'runtime_request_key required', code: 'RUNTIME_REQUEST_KEY_REQUIRED' }, 409);
        }
        const attempt = runtimeAttempts.get(reqKey);
        if (!attempt || attempt.eventId !== event.id) {
          return jsonResponse({ error: 'No runtime attempt found', code: 'RUNTIME_ATTEMPT_NOT_FOUND' }, 409);
        }
        attempt.status = 'work_completed_handoff_uncertain';
        event.status = 'completed';
        event.lease_expires_at = null;
        return jsonResponse({ ok: true, event: { ...event } });
      }

      event.status = state === 'failed' ? 'failed' : state === 'cancelled' ? 'cancelled' : 'completed';
      event.lease_expires_at = null;
      return jsonResponse({ ok: true, event: { ...event } });
    }

    if (method === 'POST' && path === '/status') {
      statusCalls += 1;
      for (const key of Object.keys(body ?? {})) {
        if (!ALLOWED_STATUS_KEYS.has(key)) {
          return jsonResponse({ error: `Unrecognized key: ${key}`, code: 'VALIDATION_ERROR' }, 400);
        }
      }
      const override = options.onStatus?.(recorded, statusCalls);
      if (override) return override;

      const eventId = typeof body?.event_id === 'string' ? body.event_id : null;
      const state = String(body?.state ?? 'idle');
      if (eventId && (state === 'working' || state === 'typing' || state === 'approval_pending')) {
        const event = events.find((e) => e.id === eventId);
        if (!event) return jsonResponse({ error: 'Agent Channel event not found', code: 'NOT_FOUND' }, 404);
        const claimToken = typeof body?.claim_token === 'string' ? body.claim_token : null;
        if (!claimToken || event.claim_token !== claimToken) {
          return jsonResponse({ error: 'Claim is stale', code: 'STALE_CLAIM' }, 409);
        }
        const leaseMs = typeof body?.lease_ms === 'number' ? body.lease_ms : 120_000;
        event.status = state === 'approval_pending' ? 'approval_pending' : 'running';
        event.lease_expires_at = new Date(Date.now() + leaseMs).toISOString();
        leaseRenewals += 1;
      }

      return jsonResponse({
        ok: true,
        state,
        detail: typeof body?.detail === 'string' ? body.detail : null,
        connection: { status: 'connected' },
      });
    }

    if (method === 'POST' && path === '/reply') {
      replyCalls += 1;
      const commitReply = (): Response => {
        const eventId = String(body?.event_id ?? '');
        const claimToken = String(body?.claim_token ?? '');
        const content = String(body?.content ?? '');
        const outcome = String(body?.outcome ?? 'completed');
        const event = events.find((e) => e.id === eventId);
        if (!event) return jsonResponse({ error: 'Channel event not found', code: 'NOT_FOUND' }, 404);

        const idempotencyKey = event.source_kind === 'certification'
          ? `certification-reply:${event.id}:final`
          : String(body?.idempotency_key ?? `reply:${event.id}:${content}`);

        const existing = replyIdempotency.get(idempotencyKey);
        if (existing) {
          return jsonResponse({
            ok: true,
            idempotent: true,
            outcome,
            result: { message_id: existing.messageId, content: existing.content },
          });
        }

        if (!event.claim_token || event.claim_token !== claimToken) {
          return jsonResponse({ error: 'Claim is stale', code: 'STALE_CLAIM' }, 409);
        }

        const messageId = `msg-${randomUUID()}`;
        replyIdempotency.set(idempotencyKey, { eventId: event.id, messageId, content });
        postedReplies.push({ eventId: event.id, content, idempotencyKey, outcome });
        event.status = outcome === 'failed' ? 'failed' : outcome === 'cancelled' ? 'cancelled' : 'completed';
        event.lease_expires_at = null;

        return jsonResponse({
          ok: true,
          idempotent: false,
          outcome,
          result: { message_id: messageId, content },
        });
      };

      if (options.onReply) {
        const custom = await options.onReply(recorded, replyCalls, commitReply);
        if (custom) return custom;
      }
      return commitReply();
    }

    return jsonResponse({ error: `Unhandled route ${method} ${path}`, code: 'NOT_FOUND' }, 404);
  };

  return {
    fetchImpl,
    events,
    requests,
    runtimeAttempts,
    postedReplies,
    get leaseRenewals() {
      return leaseRenewals;
    },
    setRevoked(value: boolean) {
      revoked = value;
    },
    setPaused(value: boolean) {
      paused = value;
    },
  };
}

test('full poll -> ack -> handler -> reply happy path speaks exact deft.agent_channel.v2 wire contract', async () => {
  const server = createFakeAgentChannelServer({
    initialEvents: [
      {
        id: 'evt-happy-1',
        kind: 'message.created',
        space_id: 'space-eng',
        payload: { content: 'Deploy status?' },
      },
    ],
  });

  // Pass a trailing slash to verify normalization and verify token never leaks.
  const client = new DeftAgentBridgeClient({
    channelUrl: `${BASE_URL}///`,
    channelToken: EXPECTED_TOKEN,
    workerId: 'portable-worker-1',
    fetchImpl: server.fetchImpl,
  });

  assert.equal(client.channelUrl, BASE_URL);
  assert.equal(JSON.stringify(client).includes(EXPECTED_TOKEN), false);

  const receivedContexts: Array<{ runtimeRequestKey: string; aborted: boolean }> = [];
  const worker = new DeftAgentBridgeWorker({
    client,
    leaseMs: 1_000,
    handler: async (event, ctx) => {
      receivedContexts.push({ runtimeRequestKey: ctx.runtimeRequestKey, aborted: ctx.signal.aborted });
      await ctx.reportProgress('Checking deployment status');
      return {
        replyContent: `All green for: ${String(event.payload.content)}`,
        outcome: 'completed',
        summary: 'Reported green deploy status',
      };
    },
  });

  const processed = await worker.runOnce();
  assert.equal(processed, 1);

  // Verify GET /events declared protocol_version=deft.agent_channel.v2 + all required capabilities + worker_id.
  const pollReq = server.requests.find((r) => r.method === 'GET' && r.path === '/events');
  assert.ok(pollReq);
  assert.equal(pollReq.query.protocol_version, AGENT_CHANNEL_PROTOCOL_VERSION);
  assert.equal(pollReq.query.worker_id, 'portable-worker-1');
  assert.ok(pollReq.query.adapter_version.length > 0);
  const declaredCaps = pollReq.query.capabilities.split(',');
  for (const required of AGENT_CHANNEL_REQUIRED_RUNTIME_CAPABILITIES) {
    assert.ok(declaredCaps.includes(required), `Missing required capability: ${required}`);
  }

  // Verify POST /ack was sent with state='received' and runtime_request_key before handler finished.
  const ackReq = server.requests.find((r) => r.method === 'POST' && r.path === '/ack');
  assert.ok(ackReq);
  assert.equal(ackReq.body?.event_id, 'evt-happy-1');
  assert.equal(ackReq.body?.state, 'received');
  assert.equal(ackReq.body?.runtime_request_key, receivedContexts[0]?.runtimeRequestKey);
  assert.ok(typeof ackReq.body?.claim_token === 'string' && ackReq.body.claim_token.length > 0);

  // Verify POST /status progress update used strict schema and claim_token.
  const statusReq = server.requests.find((r) => r.method === 'POST' && r.path === '/status');
  assert.ok(statusReq);
  assert.equal(statusReq.body?.state, 'working');
  assert.equal(statusReq.body?.detail, 'Checking deployment status');
  assert.equal(statusReq.body?.claim_token, ackReq.body?.claim_token);

  // Verify POST /reply completed the event with matching claim_token & runtime_request_key.
  assert.equal(server.postedReplies.length, 1);
  assert.equal(server.postedReplies[0]?.content, 'All green for: Deploy status?');
  assert.equal(server.events[0]?.status, 'completed');
});

test('long-running job automatically renews its lease at least once before completing', async () => {
  const server = createFakeAgentChannelServer({
    initialEvents: [
      {
        id: 'evt-long-1',
        kind: 'task.assigned',
        source_kind: 'task',
        payload: { title: 'Run nightly analysis' },
      },
    ],
  });

  const client = new DeftAgentBridgeClient({
    channelUrl: BASE_URL,
    channelToken: EXPECTED_TOKEN,
    workerId: 'portable-worker-long',
    fetchImpl: server.fetchImpl,
  });

  const renewedEvents: string[] = [];
  const worker = new DeftAgentBridgeWorker({
    client,
    leaseMs: 80, // renewal fires every 40ms
    onLeaseRenewed: (eventId) => renewedEvents.push(eventId),
    handler: async (_event, ctx) => {
      await new Promise((resolve) => setTimeout(resolve, 145));
      assert.equal(ctx.signal.aborted, false);
      return {
        replyContent: 'Nightly analysis complete',
        outcome: 'completed',
      };
    },
  });

  await worker.runOnce();

  assert.ok(server.leaseRenewals >= 2, `Expected >= 2 automatic lease renewals, got ${server.leaseRenewals}`);
  assert.ok(renewedEvents.length >= 2);
  assert.equal(server.postedReplies.length, 1);
  assert.equal(server.events[0]?.status, 'completed');
});

test('409 STALE_CLAIM during lease renewal aborts ctx.signal immediately and skips reply', async () => {
  const server = createFakeAgentChannelServer({
    initialEvents: [
      {
        id: 'evt-stale-1',
        kind: 'message.created',
        payload: { content: 'Long task that gets reclaimed' },
      },
    ],
    onStatus: () => jsonResponse({
      error: 'The Agent Channel claim is missing, expired, or owned by another worker',
      code: 'STALE_CLAIM',
    }, 409),
  });

  const client = new DeftAgentBridgeClient({
    channelUrl: BASE_URL,
    channelToken: EXPECTED_TOKEN,
    workerId: 'portable-worker-stale',
    fetchImpl: server.fetchImpl,
  });

  let signalAborted = false;
  let elapsedMs = 0;

  const worker = new DeftAgentBridgeWorker({
    client,
    leaseMs: 50, // renewal fires after ~25ms
    handler: async (_event, ctx) => {
      const started = Date.now();
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 2_000);
        ctx.signal.addEventListener('abort', () => {
          signalAborted = true;
          elapsedMs = Date.now() - started;
          clearTimeout(timer);
          resolve();
        }, { once: true });
      });
      return { replyContent: 'Should never be sent after STALE_CLAIM' };
    },
  });

  await worker.runOnce();

  assert.equal(signalAborted, true, 'ctx.signal must abort immediately on 409 STALE_CLAIM');
  assert.ok(elapsedMs < 500, `Expected immediate abort on STALE_CLAIM, took ${elapsedMs}ms`);
  assert.equal(server.postedReplies.length, 0, 'Worker must NOT post /reply after claim cutoff');
});

test('403 FORBIDDEN during lease renewal aborts ctx.signal immediately (paused / revoked cutoff)', async () => {
  const server = createFakeAgentChannelServer({
    initialEvents: [
      {
        id: 'evt-paused-1',
        kind: 'message.created',
        payload: { content: 'Work interrupted by operator pause' },
      },
    ],
  });

  const client = new DeftAgentBridgeClient({
    channelUrl: BASE_URL,
    channelToken: EXPECTED_TOKEN,
    workerId: 'portable-worker-paused',
    fetchImpl: server.fetchImpl,
  });

  let signalAborted = false;

  const worker = new DeftAgentBridgeWorker({
    client,
    leaseMs: 50,
    handler: async (_event, ctx) => {
      // Simulate operator pausing the employee mid-run.
      server.setPaused(true);
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 2_000);
        ctx.signal.addEventListener('abort', () => {
          signalAborted = true;
          clearTimeout(timer);
          resolve();
        }, { once: true });
      });
      return { replyContent: 'Should never be sent while paused' };
    },
  });

  await worker.runOnce();

  assert.equal(signalAborted, true, 'ctx.signal must abort immediately on 403 FORBIDDEN');
  assert.equal(server.postedReplies.length, 0, 'Worker must NOT post /reply after 403 cutoff');
});

test('lost-response network error on /reply retries idempotently without re-invoking the handler', async () => {
  const seenReplyIdempotencyKeys: string[] = [];

  const server = createFakeAgentChannelServer({
    initialEvents: [
      {
        id: 'evt-lost-reply-1',
        kind: 'message.created',
        payload: { content: 'Run once only' },
      },
    ],
    onReply: (req, callIndex, commitReply) => {
      seenReplyIdempotencyKeys.push(String(req.body?.idempotency_key ?? ''));
      if (callIndex === 1) {
        // Commit on server, then simulate dropped TCP connection before client receives 200.
        commitReply();
        throw new TypeError('fetch failed: ECONNRESET after server commit');
      }
      return commitReply();
    },
  });

  const client = new DeftAgentBridgeClient({
    channelUrl: BASE_URL,
    channelToken: EXPECTED_TOKEN,
    workerId: 'portable-worker-idempotent',
    fetchImpl: server.fetchImpl,
  });

  let handlerInvocations = 0;
  const worker = new DeftAgentBridgeWorker({
    client,
    leaseMs: 1_000,
    replyMaxAttempts: 3,
    replyRetryBaseDelayMs: 10,
    handler: async () => {
      handlerInvocations += 1;
      return {
        replyContent: 'Side effect completed once',
        outcome: 'completed',
      };
    },
  });

  await worker.runOnce();

  assert.equal(handlerInvocations, 1, 'Handler must NEVER be re-invoked on lost /reply response');
  assert.equal(seenReplyIdempotencyKeys.length, 2, 'Client should retry /reply once');
  assert.equal(
    seenReplyIdempotencyKeys[0],
    seenReplyIdempotencyKeys[1],
    'Retry must reuse the exact same deterministic idempotency_key',
  );
  assert.equal(server.postedReplies.length, 1, 'Server must deduplicate reply to a single durable message');
  assert.equal(server.events[0]?.status, 'completed');
});

test('persistent 5xx on /reply falls back to work_completed_handoff_uncertain reconciliation without re-running handler', async () => {
  const server = createFakeAgentChannelServer({
    initialEvents: [
      {
        id: 'evt-uncertain-1',
        kind: 'task.assigned',
        source_kind: 'task',
        payload: { title: 'External write with failing reply transport' },
      },
    ],
    onReply: () => jsonResponse({ error: 'Upstream gateway timeout', code: 'INTERNAL_ERROR' }, 503),
  });

  const client = new DeftAgentBridgeClient({
    channelUrl: BASE_URL,
    channelToken: EXPECTED_TOKEN,
    workerId: 'portable-worker-reconcile',
    fetchImpl: server.fetchImpl,
  });

  let handlerInvocations = 0;
  let capturedRequestKey = '';

  const worker = new DeftAgentBridgeWorker({
    client,
    leaseMs: 1_000,
    replyMaxAttempts: 2,
    replyRetryBaseDelayMs: 10,
    handler: async (_event, ctx) => {
      handlerInvocations += 1;
      capturedRequestKey = ctx.runtimeRequestKey;
      return {
        replyContent: 'Done on external system',
        outcome: 'completed',
        summary: 'Completed external write',
      };
    },
  });

  await worker.runOnce();

  assert.equal(handlerInvocations, 1, 'Handler must run exactly once even when /reply keeps returning 503');
  const uncertainAck = server.requests.find(
    (r) => r.method === 'POST' && r.path === '/ack' && r.body?.state === 'work_completed_handoff_uncertain',
  );
  assert.ok(uncertainAck, 'Worker must reconcile uncertain handoff via POST /ack');
  assert.equal(uncertainAck.body?.event_id, 'evt-uncertain-1');
  assert.equal(uncertainAck.body?.runtime_request_key, capturedRequestKey);
  assert.equal(server.runtimeAttempts.get(capturedRequestKey)?.status, 'work_completed_handoff_uncertain');
});

test('runPrivateProbe and CLI --probe complete certification.challenge nonce round-trip cleanly without logging token', async () => {
  const nonce = 'cert-nonce-a1b2c3d4e5';
  const server = createFakeAgentChannelServer({
    onEventsPoll: (callIndex, events) => {
      // Deliver the challenge on the second poll to verify polling loop behavior.
      if (callIndex === 2 && events.length === 0) {
        events.push({
          id: 'evt-cert-1',
          kind: 'certification.challenge',
          source_kind: 'certification',
          source_id: 'conv-cert-1',
          space_id: 'conv-cert-1',
          payload: {
            nonce,
            is_dm: true,
            parent_id: null,
            expected_reply_contains: nonce,
          },
          status: 'pending',
          claim_token: null,
          claim_owner: null,
          claimed_at: null,
          lease_expires_at: null,
          delivery_count: 0,
        });
      }
    },
  });

  const client = new DeftAgentBridgeClient({
    channelUrl: BASE_URL,
    channelToken: EXPECTED_TOKEN,
    workerId: 'portable-probe-worker',
    fetchImpl: server.fetchImpl,
  });

  const probe = await client.runPrivateProbe({ timeoutMs: 2_000, pollIntervalMs: 15 });
  assert.equal(probe.ok, true);
  assert.equal(probe.eventId, 'evt-cert-1');
  assert.equal(probe.nonce, nonce);
  assert.equal(probe.replyResult.ok, true);
  assert.equal(server.postedReplies.length, 1);
  assert.ok(server.postedReplies[0]?.content.includes(nonce));
  assert.equal(server.events[0]?.status, 'completed');

  // Also verify CLI --probe path and guarantee channel token never hits stdout/stderr.
  const cliNonce = 'cert-nonce-cli-999';
  const cliServer = createFakeAgentChannelServer({
    initialEvents: [
      {
        id: 'evt-cert-cli',
        kind: 'certification.challenge',
        source_kind: 'certification',
        space_id: 'conv-cert-cli',
        payload: { nonce: cliNonce },
      },
    ],
  });
  const stdoutLines: string[] = [];
  const stderrLines: string[] = [];
  const exitCode = await runCli(
    ['--probe'],
    {
      DEFT_CHANNEL_URL: BASE_URL,
      DEFT_CHANNEL_TOKEN: EXPECTED_TOKEN,
      DEFT_PROBE_TIMEOUT_MS: '2000',
    },
    {
      stdout: (line) => stdoutLines.push(line),
      stderr: (line) => stderrLines.push(line),
      fetchImpl: cliServer.fetchImpl,
    },
  );

  assert.equal(exitCode, 0);
  assert.equal(stderrLines.length, 0);
  const parsed = JSON.parse(stdoutLines.join('\n')) as { ok: boolean; eventId: string; nonce: string };
  assert.equal(parsed.ok, true);
  assert.equal(parsed.eventId, 'evt-cert-cli');
  assert.equal(parsed.nonce, cliNonce);
  assert.equal(stdoutLines.join('\n').includes(EXPECTED_TOKEN), false);
  assert.equal(stderrLines.join('\n').includes(EXPECTED_TOKEN), false);
});
