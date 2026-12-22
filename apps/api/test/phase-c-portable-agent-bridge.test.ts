import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import {
  AGENT_CHANNEL_PROTOCOL_VERSION,
  AGENT_CHANNEL_REQUIRED_RUNTIME_CAPABILITIES,
  DeftAgentBridgeClient,
  DeftAgentBridgeError,
  DeftAgentBridgeWorker,
  createPersonalCliHandler,
  redactMultipleSecrets,
  redactSecrets,
  runCli,
  type AgentChannelEvent,
  type DeftAgentBridgeWorkerState,
  type FetchLike,
  type SpawnLike,
  type UnresolvedHandoffRecord,
} from '../../../packages/agent-bridge/src/index.js';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { PassThrough } from 'node:stream';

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
  onConnect?: (req: RecordedRequest, callIndex: number) => Response | Promise<Response> | null;
  onStatus?: (req: RecordedRequest, callIndex: number) => Response | null;
  onAck?: (req: RecordedRequest, callIndex: number) => Response | null;
  onReply?: (req: RecordedRequest, callIndex: number, commitReply: () => Response) => Response | Promise<Response> | null;
  onReconcile?: (req: RecordedRequest, callIndex: number) => Response | null;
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
    source_id: item.source_id !== undefined ? item.source_id : `src-${item.id}`,
    space_id: item.space_id !== undefined ? item.space_id : 'space-1',
    thread_id: item.thread_id ?? null,
    actor_user_id: item.actor_user_id ?? null,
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
  let connectCalls = 0;
  let pollCalls = 0;
  let ackCalls = 0;
  let statusCalls = 0;
  let replyCalls = 0;
  let reconcileCalls = 0;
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
    const routePath = url.pathname.slice('/api/agent-channel/v1'.length);
    const query = Object.fromEntries(url.searchParams.entries());
    const recorded: RecordedRequest = { method, path: routePath, query, body, authorization };
    requests.push(recorded);

    if (revoked || authorization !== `Bearer ${validToken}`) {
      return jsonResponse({ error: 'Invalid channel bearer token', code: 'UNAUTHORIZED' }, 401);
    }
    if (paused) {
      return jsonResponse({ error: 'Agent employee is inactive, deleted, or missing', code: 'FORBIDDEN' }, 403);
    }

    if (method === 'GET' && routePath === '/connect') {
      connectCalls += 1;
      if (options.onConnect) {
        const custom = await options.onConnect(recorded, connectCalls);
        if (custom) return custom;
      }
      return jsonResponse({
        ok: true,
        protocol_version: AGENT_CHANNEL_PROTOCOL_VERSION,
        capabilities: [...AGENT_CHANNEL_REQUIRED_RUNTIME_CAPABILITIES],
        adapter_mode: 'supervised_runtime',
      });
    }

    if (method === 'GET' && routePath === '/events') {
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
      if (query.kind && query.kind !== 'certification.challenge') {
        return jsonResponse({ error: 'Unsupported kind filter', code: 'VALIDATION_ERROR' }, 400);
      }

      options.onEventsPoll?.(pollCalls, events);

      const limit = Number.parseInt(query.limit ?? '25', 10);
      const leaseMs = Number.parseInt(query.lease_ms ?? '120000', 10);
      const now = Date.now();
      const claimToken = randomUUID();
      const claimed: AgentChannelEvent[] = [];

      for (const ev of events) {
        if (claimed.length >= limit) break;
        if (query.kind && ev.kind !== query.kind) continue;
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

    if (method === 'POST' && routePath === '/ack') {
      ackCalls += 1;
      const ackOverride = options.onAck?.(recorded, ackCalls);
      if (ackOverride) return ackOverride;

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

    if (method === 'POST' && routePath === '/reconcile') {
      reconcileCalls += 1;
      const override = options.onReconcile?.(recorded, reconcileCalls);
      if (override) return override;
      return jsonResponse({ error: 'Unhandled route POST /reconcile', code: 'NOT_FOUND' }, 404);
    }

    if (method === 'POST' && routePath === '/status') {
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

    if (method === 'POST' && routePath === '/reply') {
      replyCalls += 1;
      const commitReply = (): Response => {
        const eventId = String(body?.event_id ?? '');
        const claimToken = String(body?.claim_token ?? '');
        const content = String(body?.content ?? '');
        const outcome = String(body?.outcome ?? 'completed');
        const event = events.find((e) => e.id === eventId);
        if (!event) return jsonResponse({ error: 'Channel event not found', code: 'NOT_FOUND' }, 404);
        const hasInPlaceTarget =
          (event.source_kind === 'task' || event.source_kind === 'document_comment')
          && typeof event.source_id === 'string'
          && event.source_id.trim().length > 0;
        if (!event.space_id && !hasInPlaceTarget) {
          return jsonResponse({ error: 'Channel event has no Deft reply target', code: 'NO_REPLY_TARGET' }, 409);
        }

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

    return jsonResponse({ error: `Unhandled route ${method} ${routePath}`, code: 'NOT_FOUND' }, 404);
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

test('compiled dist/ ESM entrypoint, package exports/bin, shebang, and referenced lifecycle timers', async () => {
  const thisDir = path.dirname(fileURLToPath(import.meta.url));
  const pkgRoot = path.resolve(thisDir, '../../../packages/agent-bridge');
  const pkgJson = JSON.parse(await readFile(path.join(pkgRoot, 'package.json'), 'utf8')) as {
    main: string;
    types: string;
    exports: Record<string, { types: string; import: string }>;
    bin: Record<string, string>;
    files: string[];
  };

  assert.equal(pkgJson.main, './dist/index.js');
  assert.equal(pkgJson.types, './dist/index.d.ts');
  assert.deepEqual(pkgJson.exports['.'], { types: './dist/index.d.ts', import: './dist/index.js' });
  assert.deepEqual(pkgJson.exports['./cli'], { types: './dist/cli.d.ts', import: './dist/cli.js' });
  assert.equal(pkgJson.bin['deft-agent-bridge'], './dist/cli.js');
  assert.ok(pkgJson.files.includes('dist'));

  const distCli = await readFile(path.join(pkgRoot, 'dist/cli.js'), 'utf8');
  assert.ok(distCli.startsWith('#!/usr/bin/env node'), 'dist/cli.js must begin with #!/usr/bin/env node shebang');

  // Verify no lifecycle timers are unref()d so standalone Node processes stay alive during polling/handling.
  const distClient = await readFile(path.join(pkgRoot, 'dist/client.js'), 'utf8');
  const distWorker = await readFile(path.join(pkgRoot, 'dist/worker.js'), 'utf8');
  assert.equal(distClient.includes('.unref('), false, 'client.js must not call .unref() on lifecycle timers');
  assert.equal(distWorker.includes('.unref('), false, 'worker.js must not call .unref() on lifecycle timers');
});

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
    channelUrl: `${BASE_URL}${'/'.repeat(32_768)}`,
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
  assert.equal(pollReq.query.limit, '1', 'Default pollLimit must be 1');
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

test('expiry watchdog aborts ctx.signal when transient renewal errors exceed confirmed lease expiry', async () => {
  const server = createFakeAgentChannelServer({
    initialEvents: [
      {
        id: 'evt-expire-watchdog-1',
        kind: 'message.created',
        payload: { content: 'Renewal keeps returning 503 until lease expires' },
      },
    ],
    onStatus: () => jsonResponse({ error: 'Temporary outage', code: 'SERVICE_UNAVAILABLE' }, 503),
  });

  const client = new DeftAgentBridgeClient({
    channelUrl: BASE_URL,
    channelToken: EXPECTED_TOKEN,
    workerId: 'portable-worker-watchdog',
    fetchImpl: server.fetchImpl,
  });

  const phases: string[] = [];
  let abortReason: unknown = null;
  let elapsedMs = 0;

  const worker = new DeftAgentBridgeWorker({
    client,
    leaseMs: 70,
    onError: (_err, ctx) => phases.push(ctx.phase),
    handler: async (_event, ctx) => {
      const started = Date.now();
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 2_000);
        ctx.signal.addEventListener('abort', () => {
          abortReason = ctx.signal.reason;
          elapsedMs = Date.now() - started;
          clearTimeout(timer);
          resolve();
        }, { once: true });
      });
      return { replyContent: 'Must never be posted after lease expiry' };
    },
  });

  await worker.runOnce();

  assert.ok(abortReason instanceof DeftAgentBridgeError, 'Expected DeftAgentBridgeError lease-expired abort reason');
  assert.equal(abortReason.code, 'LEASE_EXPIRED');
  assert.ok(elapsedMs < 400, `Expected watchdog abort near lease expiry, took ${elapsedMs}ms`);
  assert.ok(phases.includes('lease_expired'), 'Expected lease_expired error phase');
  assert.equal(server.postedReplies.length, 0, 'Worker must NOT post /reply after confirmed lease expired');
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

test('409 IDEMPOTENCY_IN_PROGRESS on /reply is retried idempotently without re-running handler', async () => {
  const seenKeys: string[] = [];
  const server = createFakeAgentChannelServer({
    initialEvents: [
      {
        id: 'evt-idemp-in-progress-1',
        kind: 'message.created',
        payload: { content: 'Concurrent reply in progress' },
      },
    ],
    onReply: (req, callIndex, commitReply) => {
      seenKeys.push(String(req.body?.idempotency_key ?? ''));
      if (callIndex === 1) {
        return jsonResponse({
          error: 'The reply attempt is currently in progress; retry shortly',
          code: 'IDEMPOTENCY_IN_PROGRESS',
        }, 409);
      }
      return commitReply();
    },
  });

  const client = new DeftAgentBridgeClient({
    channelUrl: BASE_URL,
    channelToken: EXPECTED_TOKEN,
    workerId: 'portable-worker-in-progress',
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
      return { replyContent: 'Completed after in-progress retry', outcome: 'completed' };
    },
  });

  await worker.runOnce();

  assert.equal(handlerInvocations, 1, 'Handler must run exactly once on 409 IDEMPOTENCY_IN_PROGRESS');
  assert.equal(seenKeys.length, 2, 'Worker must retry /reply after 409 IDEMPOTENCY_IN_PROGRESS');
  assert.equal(seenKeys[0], seenKeys[1], 'Retry must use the exact same idempotency_key');
  assert.equal(server.postedReplies.length, 1);
  assert.equal(server.events[0]?.status, 'completed');
});

test('abort signal stops /reply retries immediately without calling /reconcile or uncertain handoff', async () => {
  const abortController = new AbortController();
  const server = createFakeAgentChannelServer({
    initialEvents: [
      {
        id: 'evt-abort-reply-retry-1',
        kind: 'message.created',
        payload: { content: 'Abort during reply retry backoff' },
      },
    ],
    onReply: (_req, callIndex) => {
      if (callIndex === 1) {
        setTimeout(() => abortController.abort(new Error('Shutdown requested')), 15);
      }
      return jsonResponse({ error: 'Upstream unavailable', code: 'INTERNAL_ERROR' }, 503);
    },
  });

  const client = new DeftAgentBridgeClient({
    channelUrl: BASE_URL,
    channelToken: EXPECTED_TOKEN,
    workerId: 'portable-worker-abort-retry',
    fetchImpl: server.fetchImpl,
  });

  const worker = new DeftAgentBridgeWorker({
    client,
    leaseMs: 5_000,
    replyMaxAttempts: 5,
    replyRetryBaseDelayMs: 500,
    handler: async () => ({ replyContent: 'Done before shutdown', outcome: 'completed' }),
  });

  const started = Date.now();
  await worker.runOnce(abortController.signal);
  const elapsed = Date.now() - started;

  assert.ok(elapsed < 350, `Expected immediate abort during reply retry backoff, took ${elapsed}ms`);
  const replyReqs = server.requests.filter((r) => r.method === 'POST' && r.path === '/reply');
  const reconcileReqs = server.requests.filter((r) => r.method === 'POST' && r.path === '/reconcile');
  const uncertainAcks = server.requests.filter(
    (r) => r.method === 'POST' && r.path === '/ack' && r.body?.state === 'work_completed_handoff_uncertain',
  );
  assert.equal(replyReqs.length, 1, 'Must not continue /reply retries after abort');
  assert.equal(reconcileReqs.length, 0, 'Must not call /reconcile after abort');
  assert.equal(uncertainAcks.length, 0, 'Must not call uncertain handoff ack after abort');
});

test('persistent 5xx on /reply checks /reconcile and marks work_completed_handoff_uncertain when durable effects exist', async () => {
  const server = createFakeAgentChannelServer({
    initialEvents: [
      {
        id: 'evt-uncertain-1',
        kind: 'task.assigned',
        source_kind: 'task',
        space_id: 'space-eng',
        payload: { title: 'External write with failing reply transport' },
      },
    ],
    onReply: () => jsonResponse({ error: 'Upstream gateway timeout', code: 'INTERNAL_ERROR' }, 503),
    onReconcile: (req) => jsonResponse({
      ok: true,
      runtime_request_key: String(req.body?.runtime_request_key ?? ''),
      has_durable_effects: true,
      effects: { agent_actions: { count: 1, ids: ['act-1'] } },
    }),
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
  const reconcileReq = server.requests.find((r) => r.method === 'POST' && r.path === '/reconcile');
  assert.ok(reconcileReq, 'Worker must call POST /reconcile before submitting uncertain handoff');
  assert.equal(reconcileReq.body?.runtime_request_key, capturedRequestKey);

  const uncertainAck = server.requests.find(
    (r) => r.method === 'POST' && r.path === '/ack' && r.body?.state === 'work_completed_handoff_uncertain',
  );
  assert.ok(uncertainAck, 'Worker must reconcile uncertain handoff via POST /ack when durable effects exist');
  assert.equal(uncertainAck.body?.event_id, 'evt-uncertain-1');
  assert.equal(uncertainAck.body?.runtime_request_key, capturedRequestKey);
  assert.equal(server.runtimeAttempts.get(capturedRequestKey)?.status, 'work_completed_handoff_uncertain');
  assert.equal(worker.unresolvedHandoffCount, 0);
});

test('POST /reconcile with has_durable_effects=false retains unresolved handoff and replays on redelivery without re-running handler', async () => {
  let failReplies = true;
  const seenKeys: string[] = [];

  const server = createFakeAgentChannelServer({
    initialEvents: [
      {
        id: 'evt-no-durable-1',
        kind: 'message.created',
        space_id: 'space-eng',
        payload: { content: 'Answer without prior Deft mutations' },
      },
    ],
    onReply: (req, _callIndex, commitReply) => {
      seenKeys.push(String(req.body?.idempotency_key ?? ''));
      if (failReplies) {
        return jsonResponse({ error: 'Temporary 503', code: 'INTERNAL_ERROR' }, 503);
      }
      return commitReply();
    },
    onReconcile: (req) => jsonResponse({
      ok: true,
      runtime_request_key: String(req.body?.runtime_request_key ?? ''),
      has_durable_effects: false,
      effects: {},
    }),
  });

  const client = new DeftAgentBridgeClient({
    channelUrl: BASE_URL,
    channelToken: EXPECTED_TOKEN,
    workerId: 'portable-worker-unresolved',
    fetchImpl: server.fetchImpl,
  });

  let handlerInvocations = 0;
  const unresolvedRecords: UnresolvedHandoffRecord[] = [];
  const errorPhases: string[] = [];

  const worker = new DeftAgentBridgeWorker({
    client,
    leaseMs: 1_000,
    replyMaxAttempts: 2,
    replyRetryBaseDelayMs: 5,
    onUnresolvedHandoff: (rec) => unresolvedRecords.push(rec),
    onError: (_err, ctx) => errorPhases.push(ctx.phase),
    handler: async () => {
      handlerInvocations += 1;
      return { replyContent: 'Computed answer once', outcome: 'completed' };
    },
  });

  await worker.runOnce();

  assert.equal(handlerInvocations, 1);
  const uncertainAck = server.requests.find(
    (r) => r.method === 'POST' && r.path === '/ack' && r.body?.state === 'work_completed_handoff_uncertain',
  );
  assert.equal(uncertainAck, undefined, 'Must NOT submit work_completed_handoff_uncertain when has_durable_effects=false');
  assert.equal(worker.unresolvedHandoffCount, 1);
  assert.equal(unresolvedRecords.length, 1);
  assert.equal(unresolvedRecords[0]?.eventId, 'evt-no-durable-1');
  assert.ok(errorPhases.includes('unresolved_handoff'));
  assert.notEqual(server.events[0]?.status, 'completed', 'Event must NOT be falsely marked complete');

  // Simulate lease expiry + redelivery when transport recovers: worker must replay without re-running handler.
  failReplies = false;
  server.events[0]!.lease_expires_at = new Date(Date.now() - 10).toISOString();

  await worker.runOnce();

  assert.equal(handlerInvocations, 1, 'Redelivery must replay retained reply WITHOUT re-invoking handler');
  assert.equal(seenKeys.length, 3);
  assert.equal(seenKeys[0], seenKeys[2], 'Redelivery replay must reuse the original idempotency_key');
  assert.equal(server.postedReplies.length, 1);
  assert.equal(server.postedReplies[0]?.content, 'Computed answer once');
  assert.equal(server.events[0]?.status, 'completed');
  assert.equal(worker.unresolvedHandoffCount, 0);
});

test('404 /reconcile fallback handles 409 NO_DURABLE_EFFECTS gracefully and replays on redelivery', async () => {
  let failReplies = true;
  const server = createFakeAgentChannelServer({
    initialEvents: [
      {
        id: 'evt-legacy-409-1',
        kind: 'message.created',
        space_id: 'space-eng',
        payload: { content: 'Legacy server without /reconcile' },
      },
    ],
    onReply: (_req, _callIndex, commitReply) => {
      if (failReplies) {
        return jsonResponse({ error: 'Upstream timeout', code: 'INTERNAL_ERROR' }, 503);
      }
      return commitReply();
    },
    onAck: (req) => {
      if (req.body?.state === 'work_completed_handoff_uncertain') {
        return jsonResponse({
          error: 'No durable Deft effects support an uncertain-completed outcome',
          code: 'NO_DURABLE_EFFECTS',
        }, 409);
      }
      return null;
    },
  });

  const client = new DeftAgentBridgeClient({
    channelUrl: BASE_URL,
    channelToken: EXPECTED_TOKEN,
    workerId: 'portable-worker-legacy-409',
    fetchImpl: server.fetchImpl,
  });

  let handlerInvocations = 0;
  const errorPhases: string[] = [];
  const worker = new DeftAgentBridgeWorker({
    client,
    leaseMs: 1_000,
    replyMaxAttempts: 2,
    replyRetryBaseDelayMs: 5,
    onError: (_err, ctx) => errorPhases.push(ctx.phase),
    handler: async () => {
      handlerInvocations += 1;
      return { replyContent: 'Legacy recovery reply', outcome: 'completed' };
    },
  });

  await worker.runOnce();

  assert.equal(handlerInvocations, 1);
  assert.ok(errorPhases.includes('unresolved_handoff'));
  assert.equal(worker.unresolvedHandoffCount, 1);

  failReplies = false;
  server.events[0]!.lease_expires_at = new Date(Date.now() - 10).toISOString();
  await worker.runOnce();

  assert.equal(handlerInvocations, 1, 'Redelivery must replay without re-running handler after 409 NO_DURABLE_EFFECTS');
  assert.equal(server.postedReplies.length, 1);
  assert.equal(server.events[0]?.status, 'completed');
  assert.equal(worker.unresolvedHandoffCount, 0);
});

test('CLI --echo settles truly targetless events (space_id: null, source_id: null) via terminal POST /ack instead of POST /reply', async () => {
  const stopController = new AbortController();
  const server = createFakeAgentChannelServer({
    initialEvents: [
      {
        id: 'evt-targetless-task-1',
        kind: 'system.notice',
        source_kind: 'system',
        source_id: null,
        space_id: null,
        payload: { title: 'Targetless notification with no chat space or task/doc anchor' },
      },
    ],
    onAck: (req) => {
      if (req.body?.state === 'completed') {
        setTimeout(() => stopController.abort(), 5);
      }
      return null;
    },
  });

  const stdoutLines: string[] = [];
  const stderrLines: string[] = [];
  const exitCode = await runCli(
    ['--echo'],
    {
      DEFT_CHANNEL_URL: BASE_URL,
      DEFT_CHANNEL_TOKEN: EXPECTED_TOKEN,
      DEFT_LEASE_MS: '1000',
      DEFT_POLL_INTERVAL_MS: '20',
    },
    {
      stdout: (line) => stdoutLines.push(line),
      stderr: (line) => stderrLines.push(line),
      fetchImpl: server.fetchImpl,
      signal: stopController.signal,
    },
  );

  assert.equal(exitCode, 0);
  assert.equal(stderrLines.length, 0, `Unexpected stderr: ${stderrLines.join('\n')}`);
  const replyReqs = server.requests.filter((r) => r.method === 'POST' && r.path === '/reply');
  assert.equal(replyReqs.length, 0, 'Targetless events must NOT call POST /reply');
  const completedAck = server.requests.find(
    (r) => r.method === 'POST' && r.path === '/ack' && r.body?.state === 'completed',
  );
  assert.ok(completedAck, 'Targetless event in --echo must settle via terminal POST /ack state=completed');
  assert.equal(completedAck.body?.event_id, 'evt-targetless-task-1');
  assert.equal(server.events[0]?.status, 'completed');
});

test('CLI --echo posts POST /reply for task and document_comment events that carry source_id', async () => {
  for (const scenario of [
    { id: 'evt-task-assigned-1', kind: 'task.assigned', source_kind: 'task', source_id: 'task-101' },
    { id: 'evt-task-commented-1', kind: 'task.commented', source_kind: 'task', source_id: 'task-101' },
    { id: 'evt-doc-commented-1', kind: 'document.commented', source_kind: 'document_comment', source_id: 'doc-comment-55' },
  ]) {
    const stopController = new AbortController();
    const server = createFakeAgentChannelServer({
      initialEvents: [
        {
          id: scenario.id,
          kind: scenario.kind,
          source_kind: scenario.source_kind,
          source_id: scenario.source_id,
          space_id: null,
          payload: { title: `Event ${scenario.kind}` },
        },
      ],
      onReply: () => {
        setTimeout(() => stopController.abort(), 5);
        return null;
      },
    });

    const exitCode = await runCli(
      ['--echo'],
      {
        DEFT_CHANNEL_URL: BASE_URL,
        DEFT_CHANNEL_TOKEN: EXPECTED_TOKEN,
        DEFT_LEASE_MS: '1000',
        DEFT_POLL_INTERVAL_MS: '20',
      },
      {
        stdout: () => {},
        stderr: () => {},
        fetchImpl: server.fetchImpl,
        signal: stopController.signal,
      },
    );

    assert.equal(exitCode, 0);
    const replyReqs = server.requests.filter((r) => r.method === 'POST' && r.path === '/reply');
    assert.equal(replyReqs.length, 1, `--echo must call POST /reply for ${scenario.kind} with source_id`);
    assert.equal(replyReqs[0]!.body?.event_id, scenario.id);
  }
});

test('runPrivateProbe sends kind=certification.challenge&limit=1 and never claims unrelated workspace events', async () => {
  const nonce = 'cert-nonce-a1b2c3d4e5';
  const server = createFakeAgentChannelServer({
    initialEvents: [
      {
        id: 'evt-ordinary-msg-1',
        kind: 'message.created',
        source_kind: 'message',
        space_id: 'space-general',
        payload: { content: 'Do NOT claim me during probe!' },
      },
    ],
    onEventsPoll: (callIndex, events) => {
      // Deliver the challenge on the second poll to verify polling loop behavior.
      if (callIndex === 2 && !events.some((e) => e.kind === 'certification.challenge')) {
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

  const pollReqs = server.requests.filter((r) => r.method === 'GET' && r.path === '/events');
  assert.ok(pollReqs.length >= 2);
  for (const req of pollReqs) {
    assert.equal(req.query.kind, 'certification.challenge', 'Probe must pass kind=certification.challenge');
    assert.equal(req.query.limit, '1', 'Probe must pass limit=1');
  }
  const ordinaryEvent = server.events.find((e) => e.id === 'evt-ordinary-msg-1');
  assert.equal(ordinaryEvent?.status, 'pending', 'Ordinary workspace event must remain unclaimed by probe');
  assert.equal(ordinaryEvent?.claim_token, null);
  assert.equal(ordinaryEvent?.delivery_count, 0);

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

test('token redaction scrubs channelToken, Bearer headers, and deft_ch_* from error bodies, fetch errors, and CLI output', async () => {
  const customToken = 'custom_non_prefix_secret_xyz_999';

  assert.equal(
    redactSecrets(`Authorization: Bearer ${customToken} token=${EXPECTED_TOKEN}`, customToken).includes(customToken),
    false,
  );
  assert.equal(
    redactSecrets(`Authorization: Bearer ${customToken} token=${EXPECTED_TOKEN}`, customToken).includes(EXPECTED_TOKEN),
    false,
  );

  // 1. Server error body echoing token
  const errorBodyClient = new DeftAgentBridgeClient({
    channelUrl: BASE_URL,
    channelToken: customToken,
    fetchImpl: async () => jsonResponse({
      error: `Rejected Authorization: Bearer ${customToken} and ${EXPECTED_TOKEN}`,
      code: 'UNAUTHORIZED',
      debug: { header: `Bearer ${customToken}`, raw: customToken, other: EXPECTED_TOKEN },
    }, 401),
  });

  await assert.rejects(
    () => errorBodyClient.connect(),
    (error: unknown) => {
      assert.ok(error instanceof DeftAgentBridgeError);
      assert.equal(error.message.includes(customToken), false, 'Error message must redact channelToken');
      assert.equal(error.message.includes(EXPECTED_TOKEN), false, 'Error message must redact deft_ch_* token');
      const serializedBody = JSON.stringify(error.body);
      assert.equal(serializedBody.includes(customToken), false, 'Error body must redact channelToken');
      assert.equal(serializedBody.includes(EXPECTED_TOKEN), false, 'Error body must redact deft_ch_* token');
      return true;
    },
  );

  // 2. Fetch exception echoing token
  const fetchThrowClient = new DeftAgentBridgeClient({
    channelUrl: BASE_URL,
    channelToken: customToken,
    fetchImpl: async () => {
      throw new TypeError(`Proxy failed sending Bearer ${customToken} / ${EXPECTED_TOKEN}`);
    },
  });

  await assert.rejects(
    () => fetchThrowClient.pollEvents(),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.equal(error.message.includes(customToken), false, 'Fetch error must redact channelToken');
      assert.equal(error.message.includes(EXPECTED_TOKEN), false, 'Fetch error must redact deft_ch_* token');
      return true;
    },
  );

  // 3. CLI output redaction on error
  const stdoutLines: string[] = [];
  const stderrLines: string[] = [];
  const code = await runCli(
    ['--probe'],
    {
      DEFT_CHANNEL_URL: BASE_URL,
      DEFT_CHANNEL_TOKEN: customToken,
      DEFT_PROBE_TIMEOUT_MS: '500',
    },
    {
      stdout: (line) => stdoutLines.push(line),
      stderr: (line) => stderrLines.push(line),
      fetchImpl: async () => jsonResponse({
        error: `Leaked Bearer ${customToken} ${EXPECTED_TOKEN}`,
        code: 'UNAUTHORIZED',
      }, 401),
    },
  );

  assert.equal(code, 1);
  const allOutput = [...stdoutLines, ...stderrLines].join('\n');
  assert.equal(allOutput.includes(customToken), false, 'CLI output must never contain channelToken');
  assert.equal(allOutput.includes(EXPECTED_TOKEN), false, 'CLI output must never contain deft_ch_* token');
});

test('malformed JSON and invalid { ok: false } server responses throw INVALID_RESPONSE', async () => {
  const malformedClient = new DeftAgentBridgeClient({
    channelUrl: BASE_URL,
    channelToken: EXPECTED_TOKEN,
    fetchImpl: async () => new Response('<html>bad gateway</html>', {
      status: 200,
      headers: { 'content-type': 'text/html' },
    }),
  });

  await assert.rejects(
    () => malformedClient.pollEvents(),
    (error: unknown) => error instanceof DeftAgentBridgeError && error.code === 'INVALID_RESPONSE',
  );

  const okFalseClient = new DeftAgentBridgeClient({
    channelUrl: BASE_URL,
    channelToken: EXPECTED_TOKEN,
    fetchImpl: async () => jsonResponse({ ok: false, events: [] }, 200),
  });

  await assert.rejects(
    () => okFalseClient.pollEvents(),
    (error: unknown) => error instanceof DeftAgentBridgeError && error.code === 'INVALID_RESPONSE',
  );
  await assert.rejects(
    () => okFalseClient.ackEvent({ eventId: 'e1', claimToken: 'c1' }),
    (error: unknown) => error instanceof DeftAgentBridgeError && error.code === 'INVALID_RESPONSE',
  );
  await assert.rejects(
    () => okFalseClient.reportStatus({ state: 'idle' }),
    (error: unknown) => error instanceof DeftAgentBridgeError && error.code === 'INVALID_RESPONSE',
  );
  await assert.rejects(
    () => okFalseClient.replyEvent({ eventId: 'e1', claimToken: 'c1', content: 'hi' }),
    (error: unknown) => error instanceof DeftAgentBridgeError && error.code === 'INVALID_RESPONSE',
  );
  await assert.rejects(
    () => okFalseClient.reconcile({ eventId: 'e1', claimToken: 'c1', runtimeRequestKey: 'rk1' }),
    (error: unknown) => error instanceof DeftAgentBridgeError && error.code === 'INVALID_RESPONSE',
  );

  const missingEventsArrayClient = new DeftAgentBridgeClient({
    channelUrl: BASE_URL,
    channelToken: EXPECTED_TOKEN,
    fetchImpl: async () => jsonResponse({ ok: true, events: 'not-an-array' }, 200),
  });
  await assert.rejects(
    () => missingEventsArrayClient.pollEvents(),
    (error: unknown) => error instanceof DeftAgentBridgeError && error.code === 'INVALID_RESPONSE',
  );
});

test('batch pollLimit > 1 renews queued event leases in background while earlier event runs', async () => {
  const server = createFakeAgentChannelServer({
    initialEvents: [
      {
        id: 'evt-batch-1',
        kind: 'message.created',
        space_id: 'space-eng',
        payload: { content: 'First slow event' },
      },
      {
        id: 'evt-batch-2',
        kind: 'message.created',
        space_id: 'space-eng',
        payload: { content: 'Second queued event' },
      },
    ],
  });

  const client = new DeftAgentBridgeClient({
    channelUrl: BASE_URL,
    channelToken: EXPECTED_TOKEN,
    workerId: 'portable-worker-batch',
    fetchImpl: server.fetchImpl,
  });

  const renewedByEvent = new Map<string, number>();
  const worker = new DeftAgentBridgeWorker({
    client,
    leaseMs: 80,
    pollLimit: 2,
    onLeaseRenewed: (eventId) => {
      renewedByEvent.set(eventId, (renewedByEvent.get(eventId) ?? 0) + 1);
    },
    handler: async (event) => {
      if (event.id === 'evt-batch-1') {
        await new Promise((resolve) => setTimeout(resolve, 130));
      }
      return {
        content: `Processed ${event.id}`,
        outcome: 'completed',
      };
    },
  });

  const count = await worker.runOnce();
  assert.equal(count, 2);
  assert.ok(
    (renewedByEvent.get('evt-batch-2') ?? 0) >= 1,
    'Queued event evt-batch-2 must have its lease renewed while evt-batch-1 executes',
  );
  assert.equal(server.postedReplies.length, 2);
  assert.equal(server.events[0]?.status, 'completed');
  assert.equal(server.events[1]?.status, 'completed');
});

test('truncated response body read failure on /reply is retried as transient without re-running handler', async () => {
  let replyCalls = 0;
  let handlerCalls = 0;
  const server = createFakeAgentChannelServer({
    initialEvents: [
      {
        id: 'evt-truncated-reply-1',
        kind: 'message.created',
        space_id: 'space-eng',
        payload: { content: 'Truncated body test' },
      },
    ],
    onReply: (_req, callIndex) => {
      replyCalls = callIndex;
      if (callIndex === 1) {
        return {
          ok: true,
          status: 200,
          text: async () => {
            throw new Error('socket hang up while reading body');
          },
        } as unknown as Response;
      }
      return undefined;
    },
  });

  const client = new DeftAgentBridgeClient({
    channelUrl: BASE_URL,
    channelToken: EXPECTED_TOKEN,
    workerId: 'portable-worker-truncated',
    fetchImpl: server.fetchImpl,
  });

  const worker = new DeftAgentBridgeWorker({
    client,
    leaseMs: 5_000,
    replyMaxAttempts: 3,
    replyRetryBaseDelayMs: 5,
    handler: async () => {
      handlerCalls += 1;
      return { content: 'Delivered cleanly after truncated first read', outcome: 'completed' };
    },
  });

  await worker.runOnce();
  assert.equal(handlerCalls, 1, 'Handler must not re-run after truncated reply response');
  assert.equal(replyCalls, 2, 'Client must retry /reply after RESPONSE_READ_ERROR');
  assert.equal(server.postedReplies.length, 1);
  assert.equal(server.events[0]?.status, 'completed');
});

test('pollEvents rejects malformed event entries such as { ok: true, events: [null] } with INVALID_RESPONSE', async () => {
  const client = new DeftAgentBridgeClient({
    channelUrl: BASE_URL,
    channelToken: EXPECTED_TOKEN,
    workerId: 'portable-worker-bad-entry',
    fetchImpl: async () => jsonResponse({ ok: true, events: [null] }),
  });

  await assert.rejects(
    () => client.pollEvents(),
    (error: unknown) => (
      error instanceof DeftAgentBridgeError
      && error.code === 'INVALID_RESPONSE'
    ),
  );
});

test('worker clamps requested leaseMs to the 600,000 ms server maximum', async () => {
  const seenLeaseParams: string[] = [];
  const server = createFakeAgentChannelServer({
    initialEvents: [],
  });
  const wrappedFetch: typeof fetch = async (input, init) => {
    const url = new URL(typeof input === 'string' ? input : input.toString());
    if (url.pathname.endsWith('/events')) {
      seenLeaseParams.push(url.searchParams.get('lease_ms') ?? '');
    }
    return server.fetchImpl(input, init);
  };
  const client = new DeftAgentBridgeClient({
    channelUrl: BASE_URL,
    channelToken: EXPECTED_TOKEN,
    workerId: 'portable-worker-clamp',
    fetchImpl: wrappedFetch,
  });
  const worker = new DeftAgentBridgeWorker({
    client,
    leaseMs: 9_999_999,
    handler: async () => ({ content: 'ok' }),
  });
  await worker.runOnce();
  assert.deepEqual(seenLeaseParams, ['600000']);
});

test('connectOnStart retries transient /connect failures with exponential backoff before polling /events', async () => {
  const connectAttemptTimestamps: number[] = [];
  let connectAttempts = 0;
  let workerRef: DeftAgentBridgeWorker | null = null;

  const server = createFakeAgentChannelServer({
    initialEvents: [
      {
        id: 'evt-after-connect-1',
        kind: 'message.created',
        space_id: 'space-eng',
        payload: { content: 'Arrived after handshake succeeded' },
      },
    ],
    onConnect: (_req, callIndex) => {
      connectAttempts = callIndex;
      connectAttemptTimestamps.push(Date.now());
      if (callIndex === 1) {
        return jsonResponse({ error: 'Upstream unavailable', code: 'SERVICE_UNAVAILABLE' }, 503);
      }
      if (callIndex === 2) {
        throw new TypeError('fetch failed: ECONNREFUSED');
      }
      if (callIndex === 3) {
        return jsonResponse({ error: 'Too many requests', code: 'RATE_LIMITED' }, 429);
      }
      return null;
    },
  });

  const client = new DeftAgentBridgeClient({
    channelUrl: BASE_URL,
    channelToken: EXPECTED_TOKEN,
    workerId: 'portable-worker-connect-retry',
    fetchImpl: server.fetchImpl,
  });

  const states: DeftAgentBridgeWorkerState[] = [];
  const errorPhases: string[] = [];

  const worker = new DeftAgentBridgeWorker({
    client,
    connectOnStart: true,
    pollIntervalMs: 15,
    connectRetryBaseDelayMs: 20,
    maxConnectBackoffMs: 200,
    onStateChange: (state) => {
      states.push(state);
    },
    onError: (_err, ctx) => {
      errorPhases.push(ctx.phase);
    },
    handler: async () => {
      setTimeout(() => {
        void workerRef?.stop();
      }, 5);
      return { content: 'Handled after reconnect', outcome: 'completed' };
    },
  });
  workerRef = worker;

  await worker.start();

  assert.equal(connectAttempts, 4, 'Expected 3 failed /connect attempts followed by 1 successful handshake');
  assert.deepEqual(errorPhases, ['connect', 'connect', 'connect']);
  assert.deepEqual(states, ['connecting', 'running', 'stopped']);
  assert.equal(worker.state, 'stopped');
  assert.equal(worker.reconnectRequiredError, null);
  assert.equal(worker.isRunning, false);

  const firstEventsIndex = server.requests.findIndex((r) => r.method === 'GET' && r.path === '/events');
  const lastConnectIndex = server.requests.map((r) => r.path).lastIndexOf('/connect');
  assert.ok(firstEventsIndex > lastConnectIndex, 'Worker must NOT call /events before /connect succeeds');
  assert.equal(
    server.requests.slice(0, lastConnectIndex + 1).every((r) => r.path === '/connect'),
    true,
    'Every request before successful handshake must be /connect',
  );

  // Verify exponential backoff increased between connect attempts (20ms -> 40ms -> 80ms).
  const gap1 = connectAttemptTimestamps[1]! - connectAttemptTimestamps[0]!;
  const gap2 = connectAttemptTimestamps[2]! - connectAttemptTimestamps[1]!;
  const gap3 = connectAttemptTimestamps[3]! - connectAttemptTimestamps[2]!;
  assert.ok(gap1 >= 10, `Expected first backoff delay >= 10ms, got ${gap1}ms`);
  assert.ok(gap3 >= gap1, `Expected exponential backoff to grow (gap1=${gap1}ms, gap2=${gap2}ms, gap3=${gap3}ms)`);
  assert.equal(server.postedReplies.length, 1);
  assert.equal(server.events[0]?.status, 'completed');
});

test('stop() aborts /connect retry backoff immediately without polling /events', async () => {
  const server = createFakeAgentChannelServer({
    onConnect: () => jsonResponse({ error: 'Temporary outage', code: 'SERVICE_UNAVAILABLE' }, 503),
  });

  const client = new DeftAgentBridgeClient({
    channelUrl: BASE_URL,
    channelToken: EXPECTED_TOKEN,
    workerId: 'portable-worker-connect-abort',
    fetchImpl: server.fetchImpl,
  });

  const states: DeftAgentBridgeWorkerState[] = [];
  const worker = new DeftAgentBridgeWorker({
    client,
    connectOnStart: true,
    connectRetryBaseDelayMs: 5_000,
    maxConnectBackoffMs: 30_000,
    onStateChange: (state) => states.push(state),
    handler: async () => ({ content: 'unused' }),
  });

  const started = Date.now();
  const loopPromise = worker.start();
  await new Promise((resolve) => setTimeout(resolve, 25));
  await worker.stop();
  await loopPromise;
  const elapsed = Date.now() - started;

  assert.ok(elapsed < 500, `Expected stop() to interrupt /connect backoff immediately, took ${elapsed}ms`);
  const connectReqs = server.requests.filter((r) => r.method === 'GET' && r.path === '/connect');
  const eventReqs = server.requests.filter((r) => r.method === 'GET' && r.path === '/events');
  assert.equal(connectReqs.length, 1, 'Must not retry /connect after stop()');
  assert.equal(eventReqs.length, 0, 'Must never poll /events when /connect did not succeed');
  assert.deepEqual(states, ['connecting', 'stopped']);
  assert.equal(worker.state, 'stopped');
  assert.equal(worker.isRunning, false);
});

test('terminal 401 and 403 on /connect transition to reconnect_required with zero /events calls and idempotent stop()', async () => {
  for (const status of [401, 403] as const) {
    const server = createFakeAgentChannelServer({});
    if (status === 401) {
      server.setRevoked(true);
    } else {
      server.setPaused(true);
    }

    const client = new DeftAgentBridgeClient({
      channelUrl: BASE_URL,
      channelToken: EXPECTED_TOKEN,
      workerId: `portable-worker-connect-${status}`,
      fetchImpl: server.fetchImpl,
    });

    const stateTransitions: Array<{ state: DeftAgentBridgeWorkerState; error?: unknown }> = [];
    const errors: Array<{ error: unknown; phase: string }> = [];

    const worker = new DeftAgentBridgeWorker({
      client,
      connectOnStart: true,
      connectRetryBaseDelayMs: 10,
      pollIntervalMs: 10,
      onStateChange: (state, error) => stateTransitions.push({ state, error }),
      onError: (error, ctx) => errors.push({ error, phase: ctx.phase }),
      handler: async () => ({ content: 'should never run' }),
    });

    await worker.start();

    const connectReqs = server.requests.filter((r) => r.method === 'GET' && r.path === '/connect');
    const eventReqs = server.requests.filter((r) => r.method === 'GET' && r.path === '/events');
    assert.equal(connectReqs.length, 1, `HTTP ${status} on /connect must not retry`);
    assert.equal(eventReqs.length, 0, `HTTP ${status} on /connect must never call /events`);

    assert.equal(worker.state, 'reconnect_required');
    assert.equal(worker.isReconnectRequired, true);
    assert.equal(worker.isRunning, false);
    assert.ok(worker.reconnectRequiredError instanceof DeftAgentBridgeError);
    assert.equal(worker.reconnectRequiredError.status, status);

    assert.equal(stateTransitions.length, 2);
    assert.equal(stateTransitions[0]?.state, 'connecting');
    assert.equal(stateTransitions[1]?.state, 'reconnect_required');
    assert.equal(stateTransitions[1]?.error, worker.reconnectRequiredError);

    assert.equal(errors.length, 1, `onError must fire exactly once for HTTP ${status} on /connect`);
    assert.equal(errors[0]?.phase, 'connect');
    assert.equal(errors[0]?.error, worker.reconnectRequiredError);

    // Calling stop() repeatedly from reconnect_required must remain idempotent and preserve state.
    await worker.stop();
    await worker.stop();
    assert.equal(worker.state, 'reconnect_required');
    assert.equal(worker.isRunning, false);
    assert.equal(worker.reconnectRequiredError?.status, status);
    assert.equal(stateTransitions.length, 2, 'stop() from reconnect_required must not emit duplicate state transitions');
    assert.equal(errors.length, 1, 'stop() from reconnect_required must not emit duplicate errors');
  }
});

test('terminal 401 and 403 during /events polling stop the loop and transition to reconnect_required', async () => {
  for (const status of [401, 403] as const) {
    let pollAttempt = 0;
    const server = createFakeAgentChannelServer({
      onEventsPoll: (callIndex) => {
        pollAttempt = callIndex;
        // Succeed on first empty poll, then revoke token or pause employee before second poll.
        if (callIndex === 1) {
          if (status === 401) {
            server.setRevoked(true);
          } else {
            server.setPaused(true);
          }
        }
      },
    });

    const client = new DeftAgentBridgeClient({
      channelUrl: BASE_URL,
      channelToken: EXPECTED_TOKEN,
      workerId: `portable-worker-poll-${status}`,
      fetchImpl: server.fetchImpl,
    });

    const stateTransitions: Array<{ state: DeftAgentBridgeWorkerState; error?: unknown }> = [];
    const errors: Array<{ error: unknown; phase: string }> = [];

    const worker = new DeftAgentBridgeWorker({
      client,
      connectOnStart: true,
      pollIntervalMs: 10,
      maxPollBackoffMs: 50,
      onStateChange: (state, error) => stateTransitions.push({ state, error }),
      onError: (error, ctx) => errors.push({ error, phase: ctx.phase }),
      handler: async () => ({ content: 'should never run' }),
    });

    await worker.start();

    assert.equal(pollAttempt, 1, 'Only the first /events poll should succeed before auth refusal');
    const eventReqs = server.requests.filter((r) => r.method === 'GET' && r.path === '/events');
    assert.equal(eventReqs.length, 2, `Worker must stop immediately after HTTP ${status} on /events without retrying`);

    assert.equal(worker.state, 'reconnect_required');
    assert.equal(worker.isReconnectRequired, true);
    assert.equal(worker.isRunning, false);
    assert.ok(worker.reconnectRequiredError instanceof DeftAgentBridgeError);
    assert.equal(worker.reconnectRequiredError.status, status);

    assert.deepEqual(
      stateTransitions.map((entry) => entry.state),
      ['connecting', 'running', 'reconnect_required'],
    );
    assert.equal(stateTransitions[2]?.error, worker.reconnectRequiredError);

    assert.equal(errors.length, 1, `onError must fire exactly once for HTTP ${status} on /events`);
    assert.equal(errors[0]?.phase, 'poll');
    assert.equal(errors[0]?.error, worker.reconnectRequiredError);

    // Wait briefly to confirm no background poll timers keep firing after exiting into reconnect_required.
    await new Promise((resolve) => setTimeout(resolve, 40));
    const eventReqsAfterWait = server.requests.filter((r) => r.method === 'GET' && r.path === '/events');
    assert.equal(eventReqsAfterWait.length, 2);

    await worker.stop();
    await worker.stop();
    assert.equal(worker.state, 'reconnect_required');
    assert.equal(worker.reconnectRequiredError?.status, status);
    assert.equal(stateTransitions.length, 3);
    assert.equal(errors.length, 1);
  }
});

// ---------------------------------------------------------------------------
// Personal CLI runners (--claude-code and --codex)
// ---------------------------------------------------------------------------

interface FakeSpawnRecord {
  command: string;
  args: string[];
  env: Record<string, string | undefined>;
  stdin: string;
  mcpConfigSnapshot: string | null;
  tempPaths: string[];
  killed: boolean;
}

function createFakeSpawn(options: {
  stdout?: string;
  stderr?: string;
  exitCode?: number;
  writeCodexOutput?: string;
  hangMs?: number;
  captureTempPaths?: boolean;
}) {
  const records: FakeSpawnRecord[] = [];
  const spawnImpl: SpawnLike = (command, args, spawnOpts) => {
    const child = new EventEmitter() as ReturnType<SpawnLike>;
    const stdinStream = new PassThrough();
    const stdoutStream = new PassThrough();
    const stderrStream = new PassThrough();
    let stdinBuf = '';
    stdinStream.on('data', (chunk) => { stdinBuf += chunk.toString(); });

    const argList = [...args];
    let mcpConfigSnapshot: string | null = null;
    const tempPaths: string[] = [];
    const mcpIdx = argList.indexOf('--mcp-config');
    if (mcpIdx >= 0 && argList[mcpIdx + 1]) {
      const cfgPath = argList[mcpIdx + 1]!;
      tempPaths.push(cfgPath);
      if (existsSync(cfgPath)) mcpConfigSnapshot = readFileSync(cfgPath, 'utf8');
    }
    const outIdx = argList.indexOf('-o');
    const outPath = outIdx >= 0 ? argList[outIdx + 1] : null;
    if (outPath) tempPaths.push(outPath);

    const record: FakeSpawnRecord = {
      command,
      args: argList,
      env: { ...(spawnOpts.env as Record<string, string | undefined>) },
      stdin: '',
      mcpConfigSnapshot,
      tempPaths,
      killed: false,
    };
    records.push(record);

    (child as unknown as { stdin: PassThrough }).stdin = stdinStream;
    (child as unknown as { stdout: PassThrough }).stdout = stdoutStream;
    (child as unknown as { stderr: PassThrough }).stderr = stderrStream;
    (child as unknown as { killed: boolean }).killed = false;
    (child as unknown as { exitCode: number | null }).exitCode = null;
    (child as unknown as { signalCode: NodeJS.Signals | null }).signalCode = null;
    (child as unknown as { kill: () => boolean }).kill = () => {
      record.killed = true;
      (child as unknown as { killed: boolean }).killed = true;
      setImmediate(() => {
        (child as unknown as { signalCode: NodeJS.Signals | null }).signalCode = 'SIGTERM';
        stdoutStream.end();
        stderrStream.end();
        child.emit('close', null);
      });
      return true;
    };

    const finish = () => {
      if (record.killed) return;
      record.stdin = stdinBuf;
      if (outPath && options.writeCodexOutput !== undefined) {
        import('node:fs').then(({ writeFileSync }) => {
          try { writeFileSync(outPath, options.writeCodexOutput!, 'utf8'); } catch {}
          if (options.stdout) stdoutStream.write(options.stdout);
          if (options.stderr) stderrStream.write(options.stderr);
          stdoutStream.end();
          stderrStream.end();
          child.emit('close', options.exitCode ?? 0);
        });
        return;
      }
      if (options.stdout) stdoutStream.write(options.stdout);
      if (options.stderr) stderrStream.write(options.stderr);
      stdoutStream.end();
      stderrStream.end();
      child.emit('close', options.exitCode ?? 0);
    };

    stdinStream.on('finish', () => {
      if (options.hangMs && options.hangMs > 0) {
        const t = setTimeout(finish, options.hangMs);
        if (typeof t.unref === 'function') t.unref();
      } else {
        setImmediate(finish);
      }
    });

    return child;
  };
  return { spawnImpl, records };
}

test('createPersonalCliHandler (claude-code): passes prompt via stdin, keeps secrets out of argv, cleans temp MCP config, and strips CLAUDECODE', async () => {
  const mcpSecret = 'deft_mcp_super_secret_token_abc123';
  const fake = createFakeSpawn({ stdout: `42 is the answer (leak check: ${mcpSecret} ${EXPECTED_TOKEN})` });
  const handler = createPersonalCliHandler({
    kind: 'claude-code',
    ownerUserId: 'user-owner',
    employeeName: 'Claude',
    employeeSlug: 'claude',
    executable: '/usr/local/bin/claude',
    model: 'sonnet',
    mcpUrl: 'https://deft.local/api/mcp/v1',
    mcpToken: mcpSecret,
    channelToken: EXPECTED_TOKEN,
    env: { PATH: '/usr/local/bin', CLAUDECODE: '1', DEFT_CHANNEL_TOKEN: EXPECTED_TOKEN, DEFT_MCP_TOKEN: mcpSecret, DEFT_MCP_BEARER_TOKEN: 'stale-bearer-secret' },
    platform: 'linux',
    spawnImpl: fake.spawnImpl,
  });

  const progress: string[] = [];
  const res = await handler(
    {
      id: 'ev-claude-1',
      kind: 'message.created',
      source_kind: 'message',
      space_id: 'space-eng',
      actor_user_id: 'user-owner',
      payload: { content: '<p>@Claude compute 17 + 25; &amp; $(echo injection)</p>', space_name: 'eng' },
      status: 'delivered',
    },
    {
      signal: new AbortController().signal,
      runtimeRequestKey: 'req-1',
      reportProgress: async (detail) => { progress.push(detail); },
    },
  );

  assert.equal(progress.length, 1);
  assert.equal(fake.records.length, 1);
  const rec = fake.records[0]!;
  assert.equal(rec.command, '/usr/local/bin/claude');
  assert.ok(rec.args.includes('--print'));
  assert.ok(rec.args.includes('--no-session-persistence'));
  assert.ok(rec.args.includes('--model') && rec.args.includes('sonnet'));
  assert.equal(rec.args.includes('--permission-mode'), false);
  assert.ok(rec.args.includes('--strict-mcp-config'));
  assert.equal(rec.args.join(' ').includes(mcpSecret), false, 'MCP token must never appear in argv');
  assert.equal(rec.args.join(' ').includes('injection'), false, 'Untrusted message must never appear in argv');
  assert.match(rec.stdin, /compute 17 \+ 25/);
  assert.equal(rec.env.CLAUDECODE, undefined);
  assert.equal(rec.env.DEFT_CHANNEL_TOKEN, undefined);
  assert.equal(rec.env.DEFT_MCP_TOKEN, undefined);
  // A forced stop leaves the file behind, so the key is only in the environment of the program itself.
  assert.ok(rec.mcpConfigSnapshot);
  assert.equal(rec.mcpConfigSnapshot.includes(mcpSecret), false, 'the key must never be written to a file');
  const server = JSON.parse(rec.mcpConfigSnapshot).mcpServers.deft;
  assert.equal(server.url, 'https://deft.local/api/mcp/v1');
  assert.equal(server.headers.Authorization, 'Bearer ${DEFT_MCP_BEARER_TOKEN}');
  assert.equal(rec.env.DEFT_MCP_BEARER_TOKEN, mcpSecret);
  assert.equal(existsSync(rec.tempPaths[0]!), false, 'Temp MCP config file must be deleted after exit');

  assert.equal(res?.outcome, 'completed');
  assert.ok(res?.replyContent?.includes('42 is the answer'));
  assert.equal(res?.replyContent?.includes(mcpSecret), false);
  assert.equal(res?.replyContent?.includes(EXPECTED_TOKEN), false);
});

test('createPersonalCliHandler (codex): passes prompt on stdin, passes MCP token via env var, reads -o file, and cleans temp file', async () => {
  const mcpSecret = 'deft_mcp_codex_secret_xyz789';
  const fake = createFakeSpawn({ writeCodexOutput: 'Checked tests: all green.' });
  const handler = createPersonalCliHandler({
    kind: 'codex',
    ownerUserId: 'user-owner',
    employeeName: 'Codex',
    employeeSlug: 'codex',
    executable: '/usr/local/bin/codex',
    mcpUrl: 'https://deft.local/api/mcp/v1',
    mcpToken: mcpSecret,
    channelToken: EXPECTED_TOKEN,
    env: { PATH: '/usr/local/bin', DEFT_CHANNEL_TOKEN: EXPECTED_TOKEN, DEFT_MCP_TOKEN: mcpSecret },
    platform: 'linux',
    spawnImpl: fake.spawnImpl,
  });

  const res = await handler(
    {
      id: 'ev-codex-1',
      kind: 'message.created',
      source_kind: 'message',
      space_id: 'space-eng',
      actor_user_id: 'user-owner',
      payload: { content: 'Check test status' },
      status: 'delivered',
    },
    {
      signal: new AbortController().signal,
      runtimeRequestKey: 'req-2',
      reportProgress: async () => {},
    },
  );

  assert.equal(fake.records.length, 1);
  const rec = fake.records[0]!;
  assert.equal(rec.args[0], 'exec');
  assert.ok(rec.args.includes('--ephemeral'));
  assert.ok(rec.args.includes('--sandbox') && rec.args.includes('read-only'));
  assert.equal(rec.args.at(-1), '-');
  assert.equal(rec.args.join(' ').includes(mcpSecret), false, 'MCP token must never appear in argv');
  assert.equal(rec.env.DEFT_MCP_BEARER_TOKEN, mcpSecret);
  assert.equal(rec.env.DEFT_CHANNEL_TOKEN, undefined);
  assert.equal(rec.env.DEFT_MCP_TOKEN, undefined);
  assert.match(rec.stdin, /Check test status/);
  assert.equal(existsSync(rec.tempPaths[0]!), false, 'Temp Codex -o file must be deleted after exit');
  assert.equal(res?.replyContent, 'Checked tests: all green.');
  assert.equal(res?.outcome, 'completed');
});

test('createPersonalCliHandler enforces fail-closed owner-only guard and handles certification probes safely', async () => {
  const fake = createFakeSpawn({ stdout: 'should not spawn' });
  const handler = createPersonalCliHandler({
    kind: 'claude-code',
    ownerUserId: 'user-owner',
    ownerOnly: true,
    platform: 'linux',
    spawnImpl: fake.spawnImpl,
  });

  // Non-owner trigger refused without spawning CLI
  const nonOwnerRes = await handler(
    { id: 'ev-1', kind: 'message.created', actor_user_id: 'user-bob', payload: { content: 'hi' }, status: 'delivered' },
    { signal: new AbortController().signal, runtimeRequestKey: 'r1', reportProgress: async () => {} },
  );
  assert.equal(nonOwnerRes?.skipReply, true);
  assert.equal(nonOwnerRes?.outcome, 'cancelled');
  assert.equal(fake.records.length, 0);

  // Missing actor_user_id refused without spawning CLI
  const missingActorRes = await handler(
    { id: 'ev-2', kind: 'message.created', actor_user_id: null, payload: { content: 'hi' }, status: 'delivered' },
    { signal: new AbortController().signal, runtimeRequestKey: 'r2', reportProgress: async () => {} },
  );
  assert.equal(missingActorRes?.skipReply, true);
  assert.equal(missingActorRes?.outcome, 'cancelled');
  assert.equal(fake.records.length, 0);

  // Certification challenge replies with nonce without spawning CLI
  const certRes = await handler(
    { id: 'ev-3', kind: 'certification.challenge', actor_user_id: 'user-system', payload: { nonce: 'nonce-123' }, status: 'delivered' },
    { signal: new AbortController().signal, runtimeRequestKey: 'r3', reportProgress: async () => {} },
  );
  assert.equal(certRes?.outcome, 'completed');
  assert.match(certRes?.replyContent ?? '', /nonce-123/);
  assert.equal(fake.records.length, 0);

  // Missing ownerUserId fails closed
  const noOwnerHandler = createPersonalCliHandler({
    kind: 'codex',
    ownerUserId: null,
    ownerOnly: true,
    platform: 'linux',
    spawnImpl: fake.spawnImpl,
  });
  const noOwnerRes = await noOwnerHandler(
    { id: 'ev-4', kind: 'message.created', actor_user_id: 'user-owner', payload: { content: 'hi' }, status: 'delivered' },
    { signal: new AbortController().signal, runtimeRequestKey: 'r4', reportProgress: async () => {} },
  );
  assert.equal(noOwnerRes?.skipReply, true);
  assert.equal(noOwnerRes?.outcome, 'cancelled');
  assert.equal(fake.records.length, 0);
});

test('createPersonalCliHandler handles non-zero exit, timeout, and rejects unsafe flags', async () => {
  assert.throws(
    () => createPersonalCliHandler({ kind: 'claude-code', model: 'sonnet;rm -rf /' }),
    /Invalid DEFT_CLI_MODEL/,
  );

  const notices: string[] = [];
  const onNotice = (line: string) => { notices.push(line); };
  const failing = createFakeSpawn({ exitCode: 1, stderr: `auth failed ${EXPECTED_TOKEN}` });
  const failHandler = createPersonalCliHandler({
    onNotice,
    kind: 'claude-code',
    ownerUserId: 'owner-1',
    channelToken: EXPECTED_TOKEN,
    platform: 'linux',
    spawnImpl: failing.spawnImpl,
  });
  const failRes = await failHandler(
    { id: 'ev-fail', kind: 'message.created', space_id: 'space-eng', actor_user_id: 'owner-1', payload: { content: 'hi' }, status: 'delivered' },
    { signal: new AbortController().signal, runtimeRequestKey: 'rf', reportProgress: async () => {} },
  );
  assert.equal(failRes?.replyContent, 'I could not finish this: Claude Code stopped with an error. Mention me again to retry.');
  assert.equal(failRes?.outcome, 'failed');
  assert.match(notices[0] ?? '', /auth failed/);
  assert.equal(notices[0]?.includes(EXPECTED_TOKEN), false);

  const hanging = createFakeSpawn({ hangMs: 10_000 });
  const timeoutHandler = createPersonalCliHandler({
    onNotice,
    kind: 'claude-code',
    ownerUserId: 'owner-1',
    timeoutMs: 1_000,
    platform: 'linux',
    spawnImpl: hanging.spawnImpl,
  });
  const timeoutRes = await timeoutHandler(
    { id: 'ev-to', kind: 'message.created', space_id: 'space-eng', actor_user_id: 'owner-1', payload: { content: 'hi' }, status: 'delivered' },
    { signal: new AbortController().signal, runtimeRequestKey: 'rt', reportProgress: async () => {} },
  );
  assert.equal(timeoutRes?.replyContent, 'I could not finish this: it took longer than 1 second. Mention me again to retry.');
  assert.equal(timeoutRes?.outcome, 'failed');
  assert.match(notices[1] ?? '', /timed out/);
});

test('runCli --claude-code connects, warns when agent is not Private, posts reply, and redacts secrets', async () => {
  const mcpSecret = 'deft_mcp_cli_secret_456';
  const server = createFakeAgentChannelServer({
    initialEvents: [
      {
        id: 'ev-cli-owner',
        kind: 'message.created',
        space_id: 'space-eng',
        actor_user_id: 'owner-alice',
        payload: { content: '@Claude summarize status' },
      },
    ],
    onConnect: () => jsonResponse({
      ok: true,
      protocol_version: AGENT_CHANNEL_PROTOCOL_VERSION,
      capabilities: [...AGENT_CHANNEL_REQUIRED_RUNTIME_CAPABILITIES],
      employee: {
        id: 'emp-1',
        slug: 'claude',
        runtime_kind: 'claude_code',
        trust_level: 'conservative',
        owner_user_id: 'owner-alice',
        access_preset: 'workspace',
        allowed_user_count: 0,
      },
    }),
  });
  const fake = createFakeSpawn({ stdout: 'Status looks healthy.' });
  const controller = new AbortController();
  const safetyTimer = setTimeout(() => controller.abort(new Error('test timeout')), 3000);
  if (typeof safetyTimer.unref === 'function') safetyTimer.unref();
  const stdoutLines: string[] = [];
  const stderrLines: string[] = [];

  const originalFetch = server.fetchImpl;
  const wrappingFetch: FetchLike = async (input, init) => {
    const res = await originalFetch(input, init);
    const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    if (urlStr.endsWith('/reply')) {
      clearTimeout(safetyTimer);
      setImmediate(() => controller.abort(new Error('done')));
    }
    return res;
  };

  const exitCode = await runCli(
    ['--claude-code'],
    {
      DEFT_CHANNEL_URL: BASE_URL,
      DEFT_CHANNEL_TOKEN: EXPECTED_TOKEN,
      DEFT_MCP_URL: 'https://deft.local/api/mcp/v1',
      DEFT_MCP_TOKEN: mcpSecret,
      DEFT_POLL_INTERVAL_MS: '10',
    },
    {
      stdout: (line) => stdoutLines.push(line),
      stderr: (line) => stderrLines.push(line),
      fetchImpl: wrappingFetch,
      spawnImpl: fake.spawnImpl,
      signal: controller.signal,
    },
  );

  assert.equal(exitCode, 0);
  clearTimeout(safetyTimer);
  assert.ok(stderrLines.some((line) => line.includes('answers only you')));
  assert.equal(server.postedReplies.length, 1);
  assert.equal(server.postedReplies[0]?.content, 'Status looks healthy.');
  assert.equal([...stdoutLines, ...stderrLines].join('\n').includes(EXPECTED_TOKEN), false);
  assert.equal([...stdoutLines, ...stderrLines].join('\n').includes(mcpSecret), false);
  assert.equal(redactMultipleSecrets(`a=${EXPECTED_TOKEN} b=${mcpSecret}`, [EXPECTED_TOKEN, mcpSecret]).includes(mcpSecret), false);
});

test('createPersonalCliHandler skips targetless events, starts npm and pnpm .cmd shims directly, and refuses .cmd files that need a shell', async () => {
  // 1. Targetless events must never spawn the local CLI
  const noopFake = createFakeSpawn({ stdout: 'must not run' });
  const targetlessHandler = createPersonalCliHandler({
    kind: 'claude-code',
    ownerUserId: 'owner-1',
    platform: 'linux',
    spawnImpl: noopFake.spawnImpl,
  });
  const targetlessRes = await targetlessHandler(
    {
      id: 'ev-targetless',
      kind: 'system.notice',
      source_kind: 'system',
      source_id: null,
      space_id: null,
      actor_user_id: 'owner-1',
      payload: { title: 'No chat or task anchor' },
      status: 'delivered',
    },
    { signal: new AbortController().signal, runtimeRequestKey: 'rt-none', reportProgress: async () => {} },
  );
  assert.equal(targetlessRes?.skipReply, true);
  assert.equal(targetlessRes?.outcome, 'completed');
  assert.equal(noopFake.records.length, 0);

  // 2. DEFT_MCP_BEARER_TOKEN in parent env is stripped for claude-code even without MCP config
  const stripFake = createFakeSpawn({ stdout: 'clean' });
  const stripHandler = createPersonalCliHandler({
    kind: 'claude-code',
    ownerUserId: 'owner-1',
    env: { PATH: '/usr/local/bin', DEFT_MCP_BEARER_TOKEN: 'parent-bearer-leak' },
    platform: 'linux',
    spawnImpl: stripFake.spawnImpl,
  });
  await stripHandler(
    { id: 'ev-strip', kind: 'message.created', space_id: 'space-eng', actor_user_id: 'owner-1', payload: { content: 'hi' }, status: 'delivered' },
    { signal: new AbortController().signal, runtimeRequestKey: 'rt-strip', reportProgress: async () => {} },
  );
  assert.equal(stripFake.records[0]?.env.DEFT_MCP_BEARER_TOKEN, undefined);

  // 3. Real temp npm .cmd shim spawns process.execPath directly without cmd.exe (even with MCP -c flags)
  const tempRoot = mkdtempSync(path.join(tmpdir(), 'deft-shim-test-'));
  try {
    const jsDir = path.join(tempRoot, 'node_modules', '@openai', 'codex', 'bin');
    mkdirSync(jsDir, { recursive: true });
    const targetJs = path.join(jsDir, 'codex.js');
    writeFileSync(targetJs, '// fake codex entry\n', 'utf8');
    const npmShim = path.join(tempRoot, 'codex.cmd');
    writeFileSync(
      npmShim,
      `@ECHO off\r\nendLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\@openai\\codex\\bin\\codex.js" %*\r\n`,
      'utf8',
    );
    const mcpSecret = 'deft_mcp_shim_secret_001';
    const shimFake = createFakeSpawn({ writeCodexOutput: 'shim-ok' });
    const shimHandler = createPersonalCliHandler({
      kind: 'codex',
      ownerUserId: 'owner-1',
      executable: npmShim,
      mcpUrl: 'https://deft.local/api/mcp/v1',
      mcpToken: mcpSecret,
      platform: 'win32',
      spawnImpl: shimFake.spawnImpl,
    });
    const shimRes = await shimHandler(
      { id: 'ev-shim', kind: 'message.created', space_id: 'space-eng', actor_user_id: 'owner-1', payload: { content: 'ping' }, status: 'delivered' },
      { signal: new AbortController().signal, runtimeRequestKey: 'rt-shim', reportProgress: async () => {} },
    );
    assert.equal(shimRes?.outcome, 'completed');
    assert.equal(shimRes?.replyContent, 'shim-ok');
    assert.equal(shimFake.records[0]?.command, process.execPath);
    assert.equal(path.resolve(shimFake.records[0]?.args[0] ?? ''), path.resolve(targetJs));
    assert.ok(shimFake.records[0]?.args.includes("mcp_servers.deft.url='https://deft.local/api/mcp/v1'"));
    assert.ok(shimFake.records[0]?.args.includes("mcp_servers.deft.bearer_token_env_var='DEFT_MCP_BEARER_TOKEN'"));
    assert.equal(shimFake.records[0]?.env.DEFT_MCP_BEARER_TOKEN, mcpSecret);

    // 4. pnpm shim, and an argument that a command shell would misread
    const oddUrl = 'https://deft.local/api/mcp/v1?a=R&D=%25PATH%25';
    const pnpmShim = path.join(tempRoot, 'pnpm-codex.cmd');
    writeFileSync(
      pnpmShim,
      '@SETLOCAL\r\n@IF EXIST "%~dp0\\node.exe" (\r\n  "%~dp0\\node.exe"  "%~dp0\\node_modules\\@openai\\codex\\bin\\codex.js" %*\r\n) ELSE (\r\n  @SET PATHEXT=%PATHEXT:;.JS;=;%\r\n  node  "%~dp0\\node_modules\\@openai\\codex\\bin\\codex.js" %*\r\n)\r\n',
      'utf8',
    );
    const pnpmFake = createFakeSpawn({ writeCodexOutput: 'pnpm-ok' });
    const pnpmRes = await createPersonalCliHandler({
      kind: 'codex',
      ownerUserId: 'owner-1',
      executable: pnpmShim,
      mcpUrl: oddUrl,
      mcpToken: mcpSecret,
      platform: 'win32',
      spawnImpl: pnpmFake.spawnImpl,
    })(
      { id: 'ev-pnpm', kind: 'message.created', space_id: 'space-eng', actor_user_id: 'owner-1', payload: { content: 'ping' }, status: 'delivered' },
      { signal: new AbortController().signal, runtimeRequestKey: 'rt-pnpm', reportProgress: async () => {} },
    );
    assert.equal(pnpmRes?.replyContent, 'pnpm-ok');
    assert.equal(pnpmFake.records[0]?.command, process.execPath);
    assert.equal(path.resolve(pnpmFake.records[0]?.args[0] ?? ''), path.resolve(targetJs));
    assert.ok(pnpmFake.records[0]?.args.includes(`mcp_servers.deft.url='${oddUrl}'`));

    // 5. A .cmd file whose program cannot be read is refused; cmd.exe never sees the arguments
    const genericShim = path.join(tempRoot, 'custom-codex.cmd');
    writeFileSync(genericShim, '@ECHO off\r\necho generic\r\n', 'utf8');
    const missingTargetShim = path.join(tempRoot, 'missing-codex.cmd');
    writeFileSync(missingTargetShim, '@ECHO off\r\n"%_prog%"  "%dp0%\\node_modules\\gone.js" %*\r\n', 'utf8');
    for (const executable of [genericShim, missingTargetShim]) {
      const refusedFake = createFakeSpawn({ stdout: 'must not run' });
      const notices: string[] = [];
      const refused = await createPersonalCliHandler({
        onNotice: (line) => notices.push(line),
        kind: 'codex',
        ownerUserId: 'owner-1',
        executable,
        env: { ComSpec: 'C:\\Windows\\System32\\cmd.exe' },
        platform: 'win32',
        spawnImpl: refusedFake.spawnImpl,
      })(
        { id: 'ev-refused', kind: 'message.created', space_id: 'space-eng', actor_user_id: 'owner-1', payload: { content: 'ping' }, status: 'delivered' },
        { signal: new AbortController().signal, runtimeRequestKey: 'rt-refused', reportProgress: async () => {} },
      );
      assert.equal(refused?.replyContent, 'I could not finish this: Codex could not run on the computer I run on. Mention me again to retry.');
      assert.equal(refused?.outcome, 'failed');
      assert.match(notices[0] ?? '', /without a command shell.*DEFT_CODEX_BIN/);
      assert.equal(refusedFake.records.length, 0);
    }

    // 6. Redact additional Deft token prefixes
    assert.equal(redactSecrets('tok=deft_mcp_abc123 deft_emp_xyz789 deft_ag_111 deft_pat_222'), 'tok=[REDACTED] [REDACTED] [REDACTED] [REDACTED]');
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('createPersonalCliHandler redacts real deft_<64 hex> tokens before truncating stderr and surfaces notices', async () => {
  const realStyleEmpKey = `deft_${'a1b2c3d4'.repeat(8)}`;
  assert.equal(realStyleEmpKey.length, 69);
  const stderr = `${'x'.repeat(585)} ${realStyleEmpKey} trailing`;
  const notices: string[] = [];
  const failing = createFakeSpawn({ exitCode: 1, stderr });
  const handler = createPersonalCliHandler({
    kind: 'claude-code',
    ownerUserId: 'owner-1',
    platform: 'linux',
    spawnImpl: failing.spawnImpl,
    onNotice: (line) => notices.push(line),
  });

  const res = await handler(
    { id: 'ev-hex-tok', kind: 'message.created', space_id: 'space-eng', actor_user_id: 'owner-1', payload: { content: 'hi' }, status: 'delivered' },
    { signal: new AbortController().signal, runtimeRequestKey: 'rt-hex', reportProgress: async () => {} },
  );
  assert.equal(res?.outcome, 'failed');
  assert.equal(notices.length, 1);
  assert.equal(notices[0]?.includes('deft_a1b2'), false, 'No prefix of hex employee token may leak across truncation boundary');
  assert.match(notices[0] ?? '', /\[REDACTED\]/);
  assert.doesNotMatch(JSON.stringify(res), /xxx|deft_|REDACTED/, 'Nothing the program printed reaches Deft');
});

test('createPersonalCliHandler surfaces sync spawn errors without TDZ ReferenceError and resolves .exe npm shims', async () => {
  const throwingSpawn: SpawnLike = () => {
    throw new Error('spawn UNKNOWN');
  };
  const notices: string[] = [];
  const errHandler = createPersonalCliHandler({
    onNotice: (line) => notices.push(line),
    kind: 'claude-code',
    ownerUserId: 'owner-1',
    platform: 'win32',
    spawnImpl: throwingSpawn,
  });
  const errRes = await errHandler(
    { id: 'ev-sync-throw', kind: 'message.created', space_id: 'space-eng', actor_user_id: 'owner-1', payload: { content: 'hi' }, status: 'delivered' },
    { signal: new AbortController().signal, runtimeRequestKey: 'rt-sync', reportProgress: async () => {} },
  );
  assert.match(errRes?.replyContent ?? '', /Claude Code did not start on the computer I run on/);
  assert.equal(errRes?.outcome, 'failed');
  assert.match(notices[0] ?? '', /Failed to start Claude Code CLI: spawn UNKNOWN/);
  assert.doesNotMatch(notices[0] ?? '', /Cannot access 'timer'/);

  const tempRoot = mkdtempSync(path.join(tmpdir(), 'deft-exe-shim-'));
  try {
    const binDir = path.join(tempRoot, 'node_modules', '@anthropic-ai', 'claude-code', 'bin');
    mkdirSync(binDir, { recursive: true });
    const targetExe = path.join(binDir, 'claude.exe');
    writeFileSync(targetExe, 'MZ', 'utf8');
    const exeShim = path.join(tempRoot, 'claude.cmd');
    writeFileSync(
      exeShim,
      `@ECHO off\r\n"%dp0%\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe" %*\r\n`,
      'utf8',
    );
    const exeFake = createFakeSpawn({ stdout: 'exe-ok' });
    const exeHandler = createPersonalCliHandler({
      kind: 'claude-code',
      ownerUserId: 'owner-1',
      executable: exeShim,
      platform: 'win32',
      spawnImpl: exeFake.spawnImpl,
    });
    const exeRes = await exeHandler(
      { id: 'ev-exe-shim', kind: 'message.created', space_id: 'space-eng', actor_user_id: 'owner-1', payload: { content: 'hi' }, status: 'delivered' },
      { signal: new AbortController().signal, runtimeRequestKey: 'rt-exe', reportProgress: async () => {} },
    );
    assert.equal(exeRes?.outcome, 'completed');
    assert.equal(exeRes?.replyContent, 'exe-ok');
    assert.equal(path.resolve(exeFake.records[0]?.command ?? ''), path.resolve(targetExe));
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('createPersonalCliHandler triggers process-tree kill without racing child.kill and settles within closeGraceMs when child never closes', async () => {
  const killedPids: Array<{ pid: number; platform: NodeJS.Platform; immediateKillCallsAtTreeKill: number }> = [];
  let immediateKillCalls = 0;
  const stubbornSpawn: SpawnLike = () => {
    const child = new EventEmitter() as ReturnType<SpawnLike>;
    const stdinStream = new PassThrough();
    const stdoutStream = new PassThrough();
    const stderrStream = new PassThrough();
    (child as unknown as { stdin: PassThrough }).stdin = stdinStream;
    (child as unknown as { stdout: PassThrough }).stdout = stdoutStream;
    (child as unknown as { stderr: PassThrough }).stderr = stderrStream;
    (child as unknown as { pid: number }).pid = 424242;
    (child as unknown as { killed: boolean }).killed = false;
    (child as unknown as { exitCode: number | null }).exitCode = null;
    (child as unknown as { signalCode: NodeJS.Signals | null }).signalCode = null;
    (child as unknown as { kill: () => boolean }).kill = () => {
      immediateKillCalls += 1;
      return true; // Ignores kill and never emits 'close'
    };
    return child;
  };

  // Timeout path
  const timeoutHandler = createPersonalCliHandler({
    kind: 'codex',
    ownerUserId: 'owner-1',
    timeoutMs: 1_000,
    closeGraceMs: 100,
    platform: 'win32',
    spawnImpl: stubbornSpawn,
    killProcessTreeImpl: (pid, plat) => {
      killedPids.push({ pid, platform: plat, immediateKillCallsAtTreeKill: immediateKillCalls });
    },
  });
  const startTimeout = Date.now();
  const timeoutRes = await timeoutHandler(
    { id: 'ev-stubborn-to', kind: 'message.created', space_id: 'space-eng', actor_user_id: 'owner-1', payload: { content: 'hang' }, status: 'delivered' },
    { signal: new AbortController().signal, runtimeRequestKey: 'rt-stub-to', reportProgress: async () => {} },
  );
  assert.equal(timeoutRes?.outcome, 'failed');
  assert.match(timeoutRes?.replyContent ?? '', /it took longer than 1 second\./);
  assert.ok(Date.now() - startTimeout < 2_500, 'Must settle within closeGraceMs instead of hanging');
  assert.ok(killedPids.some((k) => k.pid === 424242 && k.platform === 'win32'));
  assert.equal(killedPids[0]?.immediateKillCallsAtTreeKill, 0, 'child.kill must NOT run before win32 tree kill');
  assert.equal(immediateKillCalls, 0, 'child.kill must NOT race win32 tree kill before 1500ms force timer');

  // Abort path
  killedPids.length = 0;
  immediateKillCalls = 0;
  const abortController = new AbortController();
  const abortTimer = setTimeout(() => abortController.abort(new Error('lease lost')), 80);
  const startAbort = Date.now();
  const abortRes = await timeoutHandler(
    { id: 'ev-stubborn-ab', kind: 'message.created', space_id: 'space-eng', actor_user_id: 'owner-1', payload: { content: 'hang' }, status: 'delivered' },
    { signal: abortController.signal, runtimeRequestKey: 'rt-stub-ab', reportProgress: async () => {} },
  );
  clearTimeout(abortTimer);
  assert.equal(abortRes, undefined);
  assert.ok(Date.now() - startAbort < 1_500, 'Abort must settle within closeGraceMs instead of hanging');
  assert.ok(killedPids.some((k) => k.pid === 424242 && k.platform === 'win32'));
  assert.equal(immediateKillCalls, 0, 'child.kill must NOT race win32 tree kill on abort');

  // The program already exited but its output pipes are still held open: settle without killing a
  // process id that Windows may have given to something else.
  killedPids.length = 0;
  const exitedRes = await createPersonalCliHandler({
    kind: 'codex',
    ownerUserId: 'owner-1',
    timeoutMs: 1_000,
    closeGraceMs: 100,
    platform: 'win32',
    spawnImpl: (...args) => {
      const child = stubbornSpawn(...args);
      (child as unknown as { exitCode: number }).exitCode = 0;
      return child;
    },
    killProcessTreeImpl: (pid, plat) => {
      killedPids.push({ pid, platform: plat, immediateKillCallsAtTreeKill: immediateKillCalls });
    },
  })(
    { id: 'ev-exited', kind: 'message.created', space_id: 'space-eng', actor_user_id: 'owner-1', payload: { content: 'hang' }, status: 'delivered' },
    { signal: new AbortController().signal, runtimeRequestKey: 'rt-exited', reportProgress: async () => {} },
  );
  assert.equal(exitedRes?.outcome, 'failed');
  assert.equal(killedPids.length, 0);
  assert.equal(immediateKillCalls, 0);
});

test('a real CLI timeout also ends the processes that CLI started', async () => {
  const windows = process.platform === 'win32';
  const tempRoot = mkdtempSync(path.join(tmpdir(), 'deft-tree-kill-'));
  const pidFile = path.join(tempRoot, 'grandchild.pid');
  let grandchildPid = 0;
  const isAlive = (pid: number) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch (error) {
      return (error as NodeJS.ErrnoException).code !== 'ESRCH';
    }
  };
  try {
    // The grandchild ignores SIGTERM and holds none of the CLI's pipes, so only a kill of the whole
    // tree (Windows) or of the process group (elsewhere) ends it.
    const grandchild = path.join(tempRoot, 'grandchild.cjs');
    writeFileSync(
      grandchild,
      "process.on('SIGTERM', () => {}); require('node:fs').writeFileSync(require('node:path').join(__dirname, 'grandchild.pid'), String(process.pid)); setInterval(() => {}, 1000);\n",
      'utf8',
    );
    const script = path.join(tempRoot, 'cli.js');
    writeFileSync(
      script,
      `#!${process.execPath}\nrequire('node:child_process').spawn(process.execPath, [require('node:path').join(__dirname, 'grandchild.cjs')], { stdio: 'ignore' }); setInterval(() => {}, 1000);\n`,
      { encoding: 'utf8', mode: 0o755 },
    );
    const shim = path.join(tempRoot, 'claude.cmd');
    writeFileSync(shim, '@ECHO off\r\n"%_prog%"  "%dp0%\\cli.js" %*\r\n', 'utf8');

    const res = await createPersonalCliHandler({
      kind: 'claude-code',
      ownerUserId: 'owner-1',
      executable: windows ? shim : script,
      timeoutMs: 3_000,
      closeGraceMs: 2_500,
    })(
      { id: 'ev-real-tree', kind: 'message.created', space_id: 'space-eng', actor_user_id: 'owner-1', payload: { content: 'wait' }, status: 'delivered' },
      { signal: new AbortController().signal, runtimeRequestKey: 'rt-real-tree', reportProgress: async () => {} },
    );
    assert.equal(res?.outcome, 'failed');
    assert.match(res?.replyContent ?? '', /it took longer than 3 seconds\./);
    assert.equal(existsSync(pidFile), true, 'Expected the grandchild to have started');
    grandchildPid = Number.parseInt(readFileSync(pidFile, 'utf8'), 10);
    assert.ok(grandchildPid > 0);
    const deadline = Date.now() + 5_000;
    while (isAlive(grandchildPid) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.equal(isAlive(grandchildPid), false, `Expected grandchild ${grandchildPid} to be gone`);
  } finally {
    if (grandchildPid > 0) {
      try { process.kill(grandchildPid, 'SIGKILL'); } catch {}
    }
    rmSync(tempRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('an unclosed "<" in long document text does not slow the prompt down', async () => {
  const fake = createFakeSpawn({ stdout: 'ok' });
  const handler = createPersonalCliHandler({ kind: 'claude-code', ownerUserId: 'owner-1', platform: 'linux', spawnImpl: fake.spawnImpl });
  const event = (id: string, html: string) => handler(
    {
      id,
      kind: 'document.commented',
      source_kind: 'document_comment',
      source_id: 'comment-1',
      actor_user_id: 'owner-1',
      payload: { content: html },
      status: 'delivered',
    },
    { signal: new AbortController().signal, runtimeRequestKey: id, reportProgress: async () => {} },
  );
  await event('ev-tags', '<p>keep <b>this</b> and 1 <> 2, and 3 < 5 > 4</p>');
  assert.match(fake.records[0]?.stdin ?? '', /keep this and 1 <> 2, and 3 < 5 > 4/);
  const started = Date.now();
  await event('ev-long', '<'.repeat(200_000));
  await event('ev-long-open', '<a'.repeat(200_000));
  assert.ok(Date.now() - started < 2_000, 'Tag removal must stay linear');
});

test('createPersonalCliHandler routes event kinds explicitly and skips decisions without a request, terminal statuses, empty, and unknown events', async () => {
  const fake = createFakeSpawn({ stdout: 'ack-ok' });
  const handler = createPersonalCliHandler({
    kind: 'claude-code',
    ownerUserId: 'owner-1',
    platform: 'linux',
    spawnImpl: fake.spawnImpl,
  });
  const ctx = { signal: new AbortController().signal, runtimeRequestKey: 'rt-kind', reportProgress: async () => {} };

  // Skipped without spawning
  for (const skippedEvent of [
    { id: 'ev-app', kind: 'approval.resolved', space_id: 'space-eng', actor_user_id: 'owner-1', payload: { decision: 'approved' }, status: 'delivered' },
    { id: 'ev-done', kind: 'task.status_changed', source_kind: 'task', source_id: 'task-1', actor_user_id: 'owner-1', payload: { title: 'Ship', old_status: 'in_progress', new_status: 'done' }, status: 'delivered' },
    { id: 'ev-cancel', kind: 'task.status_changed', source_kind: 'task', source_id: 'task-2', actor_user_id: 'owner-1', payload: { title: 'Drop', old_status: 'todo', new_status: 'cancelled' }, status: 'delivered' },
    { id: 'ev-unk', kind: 'heartbeat.tick', space_id: 'space-eng', actor_user_id: 'owner-1', payload: { content: 'tick' }, status: 'delivered' },
    { id: 'ev-empty-msg', kind: 'message.created', space_id: 'space-eng', actor_user_id: 'owner-1', payload: { content: '<p>   </p>' }, status: 'delivered' },
    { id: 'ev-empty-task', kind: 'task.assigned', source_kind: 'task', source_id: 'task-3', actor_user_id: 'owner-1', payload: {}, status: 'delivered' },
    { id: 'ev-empty-tsc', kind: 'task.status_changed', source_kind: 'task', source_id: 'task-4', actor_user_id: 'owner-1', payload: {}, status: 'delivered' },
    { id: 'ev-blank-new-status', kind: 'task.status_changed', source_kind: 'task', source_id: 'task-5', actor_user_id: 'owner-1', payload: { new_status: '   ', status: 'todo', title: 'Stale' }, status: 'delivered' },
  ] satisfies AgentChannelEvent[]) {
    const res = await handler(skippedEvent, ctx);
    assert.equal(res?.skipReply, true, `Expected skipReply for ${skippedEvent.kind}/${skippedEvent.id}`);
    assert.equal(res?.outcome, 'completed');
  }
  assert.equal(fake.records.length, 0, 'Skipped event kinds must never spawn the local CLI');

  // task.assigned includes full metadata
  await handler(
    {
      id: 'ev-ta',
      kind: 'task.assigned',
      source_kind: 'task',
      source_id: 'task-99',
      actor_user_id: 'owner-1',
      payload: { task_key: 'ENG-99', task_id: 'task-99', title: 'Audit logs', description: 'Check rotation', status: 'todo', priority: 'p1' },
      status: 'delivered',
    },
    ctx,
  );
  assert.match(fake.records.at(-1)?.stdin ?? '', /ENG-99/);
  assert.match(fake.records.at(-1)?.stdin ?? '', /Check rotation/);
  assert.match(fake.records.at(-1)?.stdin ?? '', /Priority: p1/);

  // task.status_changed (non-terminal) includes old -> new
  await handler(
    {
      id: 'ev-tsc',
      kind: 'task.status_changed',
      source_kind: 'task',
      source_id: 'task-99',
      actor_user_id: 'owner-1',
      payload: { task_key: 'ENG-99', title: 'Audit logs', old_status: 'todo', new_status: 'in_progress' },
      status: 'delivered',
    },
    ctx,
  );
  assert.match(fake.records.at(-1)?.stdin ?? '', /todo -> in_progress/);

  // task.commented includes comment
  await handler(
    {
      id: 'ev-tc',
      kind: 'task.commented',
      source_kind: 'task',
      source_id: 'task-99',
      actor_user_id: 'owner-1',
      payload: { task_key: 'ENG-99', title: 'Audit logs', commenter_name: 'Alice', content: 'Please double-check EU region' },
      status: 'delivered',
    },
    ctx,
  );
  assert.match(fake.records.at(-1)?.stdin ?? '', /Please double-check EU region/);

  // document.commented includes document_id, anchor_quote, and text
  await handler(
    {
      id: 'ev-dc',
      kind: 'document.commented',
      source_kind: 'document_comment',
      source_id: 'cmt-7',
      actor_user_id: 'owner-1',
      payload: { document_id: 'doc-42', comment_id: 'cmt-7', anchor_quote: 'Launch window is Monday', text: 'Verify freeze time' },
      status: 'delivered',
    },
    ctx,
  );
  assert.match(fake.records.at(-1)?.stdin ?? '', /doc-42/);
  assert.match(fake.records.at(-1)?.stdin ?? '', /Launch window is Monday/);
  assert.match(fake.records.at(-1)?.stdin ?? '', /Verify freeze time/);
  assert.equal(fake.records.length, 4);
});

test('createPersonalCliHandler enforces model/URL allowlists, case-insensitive env stripping, and server owner precedence', async () => {
  assert.throws(() => createPersonalCliHandler({ kind: 'claude-code', model: '--dangerously-skip-permissions' }), /Invalid DEFT_CLI_MODEL/);
  assert.throws(() => createPersonalCliHandler({ kind: 'claude-code', mcpUrl: 'https://user:pass@deft.local/api/mcp/v1' }), /credential-bearing/);
  assert.throws(() => createPersonalCliHandler({ kind: 'claude-code', mcpUrl: 'http://deft.example.com/api/mcp/v1' }), /loopback/);
  assert.doesNotThrow(() => createPersonalCliHandler({ kind: 'claude-code', mcpUrl: 'http://127.0.0.1:3001/api/mcp/v1' }));

  const envFake = createFakeSpawn({ stdout: 'ok' });
  const envHandler = createPersonalCliHandler({
    kind: 'claude-code',
    ownerUserId: 'owner-1',
    env: {
      PATH: '/usr/local/bin',
      deft_channel_token: 'lower-ch',
      Deft_Mcp_Token: 'mixed-mcp',
      deft_mcp_bearer_token: 'lower-bearer',
      claudecode: '1',
    },
    platform: 'win32',
    spawnImpl: envFake.spawnImpl,
  });
  await envHandler(
    { id: 'ev-env', kind: 'message.created', space_id: 'space-eng', actor_user_id: 'owner-1', payload: { content: 'hi' }, status: 'delivered' },
    { signal: new AbortController().signal, runtimeRequestKey: 'rt-env', reportProgress: async () => {} },
  );
  assert.equal(envFake.records[0]?.env.deft_channel_token, undefined);
  assert.equal(envFake.records[0]?.env.Deft_Mcp_Token, undefined);
  assert.equal(envFake.records[0]?.env.deft_mcp_bearer_token, undefined);
  assert.equal(envFake.records[0]?.env.claudecode, undefined);

  // Conflicting DEFT_OWNER_USER_ID vs server owner_user_id -> warns and enforces server owner
  const server = createFakeAgentChannelServer({
    initialEvents: [
      { id: 'ev-spoof-env', kind: 'message.created', space_id: 'space-eng', actor_user_id: 'env-impostor', payload: { content: 'try' } },
    ],
    onConnect: () => jsonResponse({
      ok: true,
      protocol_version: AGENT_CHANNEL_PROTOCOL_VERSION,
      capabilities: [...AGENT_CHANNEL_REQUIRED_RUNTIME_CAPABILITIES],
      employee: {
        id: 'emp-1',
        slug: 'claude',
        runtime_kind: 'claude_code',
        trust_level: 'conservative',
        owner_user_id: '  real-server-owner  ',
        access_preset: 'private',
        allowed_user_count: 0,
      },
    }),
  });
  const cliFake = createFakeSpawn({ stdout: 'should not run' });
  const controller = new AbortController();
  const safetyTimer = setTimeout(() => controller.abort(new Error('done')), 2500);
  if (typeof safetyTimer.unref === 'function') safetyTimer.unref();
  const stderrLines: string[] = [];
  const originalFetch = server.fetchImpl;
  const wrappingFetch: FetchLike = async (input, init) => {
    const res = await originalFetch(input, init);
    const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    if (urlStr.endsWith('/ack') && typeof init?.body === 'string' && init.body.includes('"cancelled"')) {
      clearTimeout(safetyTimer);
      setImmediate(() => controller.abort(new Error('done')));
    }
    return res;
  };
  await runCli(
    ['--claude-code'],
    {
      DEFT_CHANNEL_URL: BASE_URL,
      DEFT_CHANNEL_TOKEN: EXPECTED_TOKEN,
      DEFT_OWNER_USER_ID: 'env-impostor',
      DEFT_POLL_INTERVAL_MS: '10',
    },
    {
      stdout: () => {},
      stderr: (line) => stderrLines.push(line),
      fetchImpl: wrappingFetch,
      spawnImpl: cliFake.spawnImpl,
      signal: controller.signal,
    },
  );
  clearTimeout(safetyTimer);
  assert.ok(stderrLines.some((l) => l.includes('differs from DEFT_OWNER_USER_ID')));
  assert.equal(cliFake.records.length, 0, 'Conflicting DEFT_OWNER_USER_ID must not override server owner_user_id');
});
