import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { Hono } from 'hono';

import {
  REMOTE_MCP_AUTHORIZATION_SCOPES,
  REMOTE_MCP_DEFAULT_READ_SCOPES,
  REMOTE_MCP_SCOPES,
  authorizationScopeSelection,
  normalizeScopes,
  profileForScopes,
} from '../src/lib/oauth-mcp.js';
import {
  HUMAN_TOOL_SCOPES,
  humanToolChallengeScope,
  humanToolHasRequiredScope,
  humanToolScopeError,
} from '../src/lib/mcp-tools/human/registry.js';
import {
  humanApprovalApprove,
  humanApprovalReject,
} from '../src/lib/mcp-tools/human/domains/triage.js';
import type { HumanToolContext } from '../src/lib/mcp-tools/human/shared.js';
import {
  createMcpRateLimitKey,
  createMcpRateLimiter,
} from '../src/middleware/rate-limit.js';
import {
  MCP_PROFILE_CAPABILITIES,
  MCP_RECOVERY_HINTS,
  SUPPORTED_MCP_PROFILES,
  buildPersonalMcpDiagnostics,
} from '../src/routes/mcp-access.js';

function makeHumanCtx(scopes: string[]): HumanToolContext {
  return {
    org_id: 'org_test_1',
    user_id: 'user_test_1',
    role: 'member',
    scopes,
    principal_kind: 'oauth',
  };
}

test('approval_approve and approval_reject accept approve:actions or legacy write:workspace and deny unrelated scopes', async () => {
  assert.deepEqual(HUMAN_TOOL_SCOPES.approval_approve, ['approve:actions', 'write:workspace']);
  assert.deepEqual(HUMAN_TOOL_SCOPES.approval_reject, ['approve:actions', 'write:workspace']);

  for (const toolName of ['approval_approve', 'approval_reject'] as const) {
    assert.equal(humanToolHasRequiredScope(['approve:actions'], toolName), true);
    assert.equal(humanToolHasRequiredScope(['write:workspace'], toolName), true);
    assert.equal(humanToolHasRequiredScope(['read:workspace', 'write:tasks'], toolName), false);
    assert.equal(humanToolHasRequiredScope([], toolName), false);
    assert.equal(humanToolChallengeScope(toolName, ['read:workspace']), 'approve:actions');
    assert.equal(humanToolScopeError(toolName), 'Missing MCP scope: one of approve:actions, write:workspace');
  }

  // Handler-level enforcement (zero DB: missing action_id short-circuits right after scope check).
  for (const handler of [humanApprovalApprove, humanApprovalReject]) {
    const denied = await handler({}, makeHumanCtx(['read:workspace', 'write:tasks']));
    assert.equal(denied.isError, true);
    assert.match(denied.content[0]?.text ?? '', /Missing MCP scope/);

    const allowedExplicit = await handler({}, makeHumanCtx(['approve:actions']));
    assert.equal(allowedExplicit.isError, true);
    assert.equal(allowedExplicit.content[0]?.text, 'action_id is required');

    const allowedLegacy = await handler({}, makeHumanCtx(['write:workspace']));
    assert.equal(allowedLegacy.isError, true);
    assert.equal(allowedLegacy.content[0]?.text, 'action_id is required');
  }
});

test('oauth-mcp exposes and normalizes approve:actions without widening default read scopes', () => {
  assert.ok((REMOTE_MCP_SCOPES as readonly string[]).includes('approve:actions'));
  assert.ok((REMOTE_MCP_AUTHORIZATION_SCOPES as readonly string[]).includes('approve:actions'));
  assert.ok(!(REMOTE_MCP_DEFAULT_READ_SCOPES as readonly string[]).includes('approve:actions'));

  assert.deepEqual(normalizeScopes('approve:actions'), ['approve:actions']);
  assert.deepEqual(
    normalizeScopes('read:workspace approve:actions unknown:scope'),
    ['read:workspace', 'approve:actions'],
  );
  assert.deepEqual(
    normalizeScopes(['read:workspace', 'approve:actions', 'approve:actions']),
    ['read:workspace', 'approve:actions'],
  );

  assert.equal(profileForScopes(['approve:actions']), 'task-helper');
  assert.equal(profileForScopes(['read:workspace', 'approve:actions']), 'task-helper');

  const deftChoice = authorizationScopeSelection(undefined, {});
  assert.ok(deftChoice.availableScopes.includes('approve:actions'));
  assert.ok(!deftChoice.scopes.includes('approve:actions'));

  const clientRequested = authorizationScopeSelection('read:workspace approve:actions', {
    scope: 'read:workspace approve:actions',
  });
  assert.deepEqual(clientRequested.scopes, ['read:workspace', 'approve:actions']);
});

test('MCP rate-limit key derivation isolates distinct bearer tokens behind one IP and keys unauthenticated traffic by IP', async () => {
  const sharedIp = '203.0.113.42';
  const deriveKey = createMcpRateLimitKey(() => sharedIp);
  const app = new Hono();
  app.post('/probe', async (c) => c.json({ key: await deriveKey(c) }));

  const tokenA = 'deft_oat_shared_egress_user_alpha_secret';
  const tokenB = 'deft_oat_shared_egress_user_beta_secret';

  const resA = await app.fetch(new Request('http://api.test/probe', {
    method: 'POST',
    headers: { Authorization: `Bearer ${tokenA}` },
  }));
  const resACaseWhitespace = await app.fetch(new Request('http://api.test/probe', {
    method: 'POST',
    headers: { Authorization: `  bearer   ${tokenA}  ` },
  }));
  const resB = await app.fetch(new Request('http://api.test/probe', {
    method: 'POST',
    headers: { Authorization: `Bearer ${tokenB}` },
  }));
  const resAnon = await app.fetch(new Request('http://api.test/probe', {
    method: 'POST',
  }));
  const resBasic = await app.fetch(new Request('http://api.test/probe', {
    method: 'POST',
    headers: { Authorization: 'Basic dXNlcjpwYXNz' },
  }));

  const { key: keyA } = await resA.json() as { key: string };
  const { key: keyANormalized } = await resACaseWhitespace.json() as { key: string };
  const { key: keyB } = await resB.json() as { key: string };
  const { key: keyAnon } = await resAnon.json() as { key: string };
  const { key: keyBasic } = await resBasic.json() as { key: string };

  const expectedHashA = createHash('sha256').update(tokenA).digest('hex');
  const expectedHashB = createHash('sha256').update(tokenB).digest('hex');

  assert.equal(keyA, `bearer:${expectedHashA}`);
  assert.equal(keyANormalized, keyA);
  assert.equal(keyB, `bearer:${expectedHashB}`);
  assert.notEqual(keyA, keyB);
  assert.ok(!keyA.includes(tokenA));
  assert.ok(!keyB.includes(tokenB));
  assert.equal(keyAnon, `ip:${sharedIp}`);
  assert.equal(keyBasic, `ip:${sharedIp}`);
});

test('MCP rate limiter gives shared-IP bearer clients independent budgets while enforcing per-IP limits on unauthenticated and failed-auth traffic', async () => {
  const sharedIp = '198.51.100.77';
  const limiter = createMcpRateLimiter({
    limit: 2,
    failedAuthIpLimit: 2,
    windowMs: 60_000,
    resolveIp: () => sharedIp,
  });

  const app = new Hono();
  app.use('/api/mcp/v1/*', limiter);
  app.post('/api/mcp/v1', (c) => {
    const auth = c.req.header('authorization') ?? '';
    if (auth === 'Bearer valid_token_a' || auth === 'Bearer valid_token_b') {
      return c.json({ ok: true }, 200);
    }
    if (!auth) {
      return c.json({ protocolVersion: '2024-11-05' }, 200);
    }
    return c.json({ error: 'unauthorized' }, 401);
  });

  // Bearer A uses its 2-request budget; 3rd is rate-limited.
  assert.equal((await app.fetch(new Request('http://api.test/api/mcp/v1', { method: 'POST', headers: { Authorization: 'Bearer valid_token_a' } }))).status, 200);
  assert.equal((await app.fetch(new Request('http://api.test/api/mcp/v1', { method: 'POST', headers: { Authorization: 'Bearer valid_token_a' } }))).status, 200);
  assert.equal((await app.fetch(new Request('http://api.test/api/mcp/v1', { method: 'POST', headers: { Authorization: 'Bearer valid_token_a' } }))).status, 429);

  // Bearer B on the exact same shared IP still gets its own full 2-request budget.
  assert.equal((await app.fetch(new Request('http://api.test/api/mcp/v1', { method: 'POST', headers: { Authorization: 'Bearer valid_token_b' } }))).status, 200);
  assert.equal((await app.fetch(new Request('http://api.test/api/mcp/v1', { method: 'POST', headers: { Authorization: 'Bearer valid_token_b' } }))).status, 200);
  assert.equal((await app.fetch(new Request('http://api.test/api/mcp/v1', { method: 'POST', headers: { Authorization: 'Bearer valid_token_b' } }))).status, 429);

  // Unauthenticated requests on the same IP share the IP bucket (2 allowed, 3rd limited).
  assert.equal((await app.fetch(new Request('http://api.test/api/mcp/v1', { method: 'POST' }))).status, 200);
  assert.equal((await app.fetch(new Request('http://api.test/api/mcp/v1', { method: 'POST' }))).status, 200);
  assert.equal((await app.fetch(new Request('http://api.test/api/mcp/v1', { method: 'POST' }))).status, 429);

  // Pre-auth IP protection: rotating distinct invalid bearer tokens from one IP
  // still trips the per-IP failed-auth guard after 2 HTTP 401 responses.
  const attackerIp = '198.51.100.99';
  const bruteForceLimiter = createMcpRateLimiter({
    limit: 10,
    failedAuthIpLimit: 2,
    windowMs: 60_000,
    resolveIp: () => attackerIp,
  });
  const bruteForceApp = new Hono();
  bruteForceApp.use('/api/mcp/v1/*', bruteForceLimiter);
  let authAttempts = 0;
  bruteForceApp.post('/api/mcp/v1', (c) => {
    authAttempts += 1;
    return c.json({ error: 'unauthorized' }, 401);
  });

  assert.equal((await bruteForceApp.fetch(new Request('http://api.test/api/mcp/v1', { method: 'POST', headers: { Authorization: 'Bearer random_guess_1' } }))).status, 401);
  assert.equal((await bruteForceApp.fetch(new Request('http://api.test/api/mcp/v1', { method: 'POST', headers: { Authorization: 'Bearer random_guess_2' } }))).status, 401);
  const blocked = await bruteForceApp.fetch(new Request('http://api.test/api/mcp/v1', { method: 'POST', headers: { Authorization: 'Bearer random_guess_3' } }));
  assert.equal(blocked.status, 429);
  assert.equal(authAttempts, 2);

  // Concurrent pre-auth IP cap: parallel rotated bearer requests beyond maxConcurrentPerIp
  // are rejected with 429 before entering auth work.
  let releasePending!: () => void;
  const gate = new Promise<void>((resolve) => { releasePending = resolve; });
  const concurrentLimiter = createMcpRateLimiter({
    limit: 50,
    failedAuthIpLimit: 50,
    maxConcurrentPerIp: 2,
    windowMs: 60_000,
    resolveIp: () => '203.0.113.77',
  });
  const concurrentApp = new Hono();
  concurrentApp.use('/api/mcp/v1/*', concurrentLimiter);
  let concurrentEntered = 0;
  concurrentApp.post('/api/mcp/v1', async (c) => {
    concurrentEntered += 1;
    await gate;
    return c.json({ ok: true }, 200);
  });

  const p1 = concurrentApp.fetch(new Request('http://api.test/api/mcp/v1', { method: 'POST', headers: { Authorization: 'Bearer parallel_1' } }));
  const p2 = concurrentApp.fetch(new Request('http://api.test/api/mcp/v1', { method: 'POST', headers: { Authorization: 'Bearer parallel_2' } }));
  // Give the first two microtasks a chance to enter the handler.
  await Promise.resolve();
  const p3 = concurrentApp.fetch(new Request('http://api.test/api/mcp/v1', { method: 'POST', headers: { Authorization: 'Bearer parallel_3' } }));
  const res3 = await p3;
  assert.equal(res3.status, 429, '3rd concurrent request from same IP should hit maxConcurrentPerIp');
  assert.equal(concurrentEntered, 2);
  releasePending();
  const [res1, res2] = await Promise.all([p1, p2]);
  assert.equal(res1.status, 200);
  assert.equal(res2.status, 200);
});

test('buildPersonalMcpDiagnostics includes canonical + RFC 9728 URLs and strips all credential material', () => {
  const secretToken = 'deft_mcp_SUPER_SECRET_RAW_TOKEN_VALUE_12345';
  const secretPrefix = 'deft_mcp_SUPER_SEC';
  const secretHeader = `Bearer ${secretToken}`;

  const diagnostics = buildPersonalMcpDiagnostics({
    baseUrl: 'https://deft.example.com///',
    activeTokens: [
      {
        last_used_at: new Date('2026-04-18T10:00:00.000Z'),
        token: secretToken,
        token_prefix: secretPrefix,
        authorization: secretHeader,
      } as { last_used_at: Date },
      {
        last_used_at: null,
      },
    ],
    activeGrants: [
      {
        last_used_at: '2026-04-19T15:30:00.000Z',
        access_token: 'deft_oat_SECRET_OAUTH_TOKEN',
        client_secret: 'super_secret_client_key',
      } as { last_used_at: string },
    ],
  });

  assert.deepEqual(diagnostics, {
    canonical_mcp_url: 'https://deft.example.com/api/mcp/v1',
    focused_core_url: 'https://deft.example.com/api/mcp/v1?profile=core',
    profile_urls: {
      core: 'https://deft.example.com/api/mcp/v1?profile=core',
      work: 'https://deft.example.com/api/mcp/v1?profile=work',
      full: 'https://deft.example.com/api/mcp/v1?profile=full',
    },
    profile_capabilities: MCP_PROFILE_CAPABILITIES.map((entry) => ({
      ...entry,
      includes: [...entry.includes],
      omits: [...entry.omits],
    })),
    recovery_hints: [...MCP_RECOVERY_HINTS],
    protected_resource_metadata_url: 'https://deft.example.com/.well-known/oauth-protected-resource',
    path_protected_resource_metadata_url: 'https://deft.example.com/.well-known/oauth-protected-resource/api/mcp/v1',
    active_token_count: 2,
    active_oauth_grant_count: 1,
    last_used_at: '2026-04-19T15:30:00.000Z',
    supported_profiles: [...SUPPORTED_MCP_PROFILES],
  });
  assert.deepEqual(diagnostics.supported_profiles, ['core', 'work', 'full']);

  const byProfile = new Map(diagnostics.profile_capabilities.map((entry) => [entry.profile, entry]));
  assert.deepEqual([...byProfile.keys()], ['core', 'work', 'full']);

  // Core and work explicitly explain omission of approval decisions and binary Drive uploads.
  for (const compactProfile of ['core', 'work'] as const) {
    const omitsText = byProfile.get(compactProfile)!.omits.join(' ');
    assert.match(omitsText, /\?profile=full/);
    assert.match(omitsText, /approve:actions/);
    assert.match(omitsText, /approval_approve/);
    assert.match(omitsText, /approval_reject/);
    assert.match(omitsText, /write:workspace/);
    assert.match(omitsText, /drive_upload_prepare/);
    assert.match(omitsText, /drive_upload_finalize/);
  }

  // Full explicitly explains approval decisions + approve:actions and Drive uploads + write:workspace.
  const fullIncludesText = byProfile.get('full')!.includes.join(' ');
  assert.match(fullIncludesText, /approve:actions/);
  assert.match(fullIncludesText, /approval_approve/);
  assert.match(fullIncludesText, /approval_reject/);
  assert.match(fullIncludesText, /write:workspace/);
  assert.match(fullIncludesText, /drive_upload_prepare/);
  assert.match(fullIncludesText, /drive_upload_finalize/);

  // Recovery hints cover approvals, Drive uploads, 401/403 re-issuance, and 405 Streamable HTTP POST.
  const recoveryText = diagnostics.recovery_hints.join('\n');
  assert.match(recoveryText, /\?profile=full.*approve:actions|approve:actions.*\?profile=full/);
  assert.match(recoveryText, /\?profile=full.*write:workspace|write:workspace.*\?profile=full/);
  assert.match(recoveryText, /401/);
  assert.match(recoveryText, /403/);
  assert.match(recoveryText, /405/);
  assert.match(recoveryText, /POST/);

  const serialized = JSON.stringify(diagnostics);
  assert.ok(!serialized.includes(secretToken));
  assert.ok(!serialized.includes(secretPrefix));
  assert.ok(!serialized.includes('deft_oat_'));
  assert.ok(!serialized.includes('super_secret_client_key'));
  assert.ok(!serialized.includes('Bearer'));
  assert.ok(!serialized.includes('authorization'));

  const emptyDiagnostics = buildPersonalMcpDiagnostics({
    baseUrl: 'https://user:secret-pass@deft.example.com/subpath/?token=leak#frag',
    activeTokens: [],
    activeGrants: [],
  });
  assert.equal(emptyDiagnostics.canonical_mcp_url, 'https://deft.example.com/subpath/api/mcp/v1');
  assert.deepEqual(emptyDiagnostics.profile_urls, {
    core: 'https://deft.example.com/subpath/api/mcp/v1?profile=core',
    work: 'https://deft.example.com/subpath/api/mcp/v1?profile=work',
    full: 'https://deft.example.com/subpath/api/mcp/v1?profile=full',
  });
  assert.equal(emptyDiagnostics.protected_resource_metadata_url, 'https://deft.example.com/subpath/.well-known/oauth-protected-resource');
  assert.ok(!JSON.stringify(emptyDiagnostics).includes('secret-pass'));
  assert.ok(!JSON.stringify(emptyDiagnostics).includes('token=leak'));
  assert.ok(!JSON.stringify(emptyDiagnostics).includes('#frag'));

  const malformedDiagnostics = buildPersonalMcpDiagnostics({
    baseUrl: 'not a url user:leaked-secret@host?token=bad#frag',
    activeTokens: [],
    activeGrants: [],
  });
  assert.ok(!JSON.stringify(malformedDiagnostics).includes('leaked-secret'));
  assert.ok(!JSON.stringify(malformedDiagnostics).includes('token=bad'));
  assert.ok(!JSON.stringify(malformedDiagnostics).includes('#frag'));
  assert.match(malformedDiagnostics.canonical_mcp_url, /^http:\/\/localhost:\d+\/api\/mcp\/v1$/);
  assert.match(malformedDiagnostics.profile_urls.core, /^http:\/\/localhost:\d+\/api\/mcp\/v1\?profile=core$/);
  assert.match(malformedDiagnostics.profile_urls.work, /^http:\/\/localhost:\d+\/api\/mcp\/v1\?profile=work$/);
  assert.match(malformedDiagnostics.profile_urls.full, /^http:\/\/localhost:\d+\/api\/mcp\/v1\?profile=full$/);
  assert.equal(emptyDiagnostics.active_token_count, 0);
  assert.equal(emptyDiagnostics.active_oauth_grant_count, 0);
  assert.equal(emptyDiagnostics.last_used_at, null);
});

test('Personal AI connections settings page preserves Deft UI hygiene and surfaces profile clarity guidance', () => {
  const pageUrl = new URL('../../web/src/app/(app)/settings/mcp-access/page.tsx', import.meta.url);
  const source = readFileSync(pageUrl, 'utf8');

  // Strict UI hygiene: no raw Tailwind palette utilities, no #hex literals, no blocking browser dialogs.
  const rawTailwindColorPattern = /\b(?:bg|text|border|ring|fill|stroke|from|via|to|divide|outline|shadow)-(?:slate|gray|zinc|neutral|stone|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose)-\d{2,3}\b/g;
  assert.deepEqual(source.match(rawTailwindColorPattern) ?? [], []);

  const hexColorPattern = /#[0-9a-fA-F]{3,8}\b/g;
  assert.deepEqual(source.match(hexColorPattern) ?? [], []);

  const blockingDialogPattern = /\bwindow\.(?:confirm|alert|prompt)\s*\(/g;
  assert.deepEqual(source.match(blockingDialogPattern) ?? [], []);

  // Visible profile clarity, copyable Full profile URL, and approval / Drive upload guidance.
  assert.match(source, /\?profile=full/);
  assert.match(source, /Full profile URL/);
  assert.match(source, /approve:actions/);
  assert.match(source, /or legacy[\s\S]*write:workspace/);
  assert.match(source, /approval_approve/);
  assert.match(source, /approval_reject/);
  assert.match(source, /write:workspace/);
  assert.match(source, /drive_upload_prepare/);
  assert.match(source, /drive_upload_finalize/);
  assert.match(source, /profile_capabilities/);
  assert.match(source, /recovery_hints/);
});
