import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Hono } from 'hono';
import pg from 'pg';
import { oauthPublicRoutes } from '../src/routes/oauth-mcp.js';
import { issueTokensForGrant, metadataUrls, resolveOAuthAccessToken, revokeGrant } from '../src/lib/oauth-mcp.js';

const c = new pg.Client({ connectionString: process.env.DATABASE_URL });
const run = randomUUID().slice(0, 8);
const orgId = randomUUID();
const userId = randomUUID();
const clientId = `ct-client-${run}`;

const app = new Hono();
app.route('/oauth', oauthPublicRoutes);

async function postOAuth(path: string, body: Record<string, unknown>) {
  const res = await app.request(path, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  const json = await res.json().catch(() => null);
  return { status: res.status, json };
}

async function createGrant() {
  const grantId = randomUUID();
  await c.query(
    `INSERT INTO oauth_grants (id, org_id, user_id, client_id, app_name, connector_profile, scopes)
     VALUES ($1, $2, $3, $4, 'Test App', 'knowledge', ARRAY['read:workspace']::text[])`,
    [grantId, orgId, userId, clientId],
  );
  const tokens = await issueTokensForGrant(grantId, orgId, userId, clientId, metadataUrls().resource, ['read:workspace']);
  return { grantId, tokens };
}

async function grantState(grantId: string) {
  const [grant] = (await c.query(`SELECT revoked_at FROM oauth_grants WHERE id = $1`, [grantId])).rows;
  const [access] = (await c.query(`SELECT count(*)::int AS total, count(*) FILTER (WHERE revoked_at IS NULL)::int AS live FROM oauth_access_tokens WHERE grant_id = $1`, [grantId])).rows;
  const [refresh] = (await c.query(`SELECT count(*)::int AS total, count(*) FILTER (WHERE revoked_at IS NULL)::int AS live FROM oauth_refresh_tokens WHERE grant_id = $1`, [grantId])).rows;
  const [audits] = (await c.query(`SELECT count(*)::int AS n FROM oauth_audit_events WHERE org_id = $1 AND event = 'grant_revoked' AND metadata->>'grant_id' = $2`, [orgId, grantId])).rows;
  return {
    revoked: grant?.revoked_at !== null,
    accessTotal: Number(access!.total),
    accessLive: Number(access!.live),
    refreshTotal: Number(refresh!.total),
    refreshLive: Number(refresh!.live),
    revokeAudits: Number(audits!.n),
  };
}

let untouchedGrantId: string;
let untouchedAccess: string;

before(async () => {
  await c.connect();
  await c.query(`INSERT INTO orgs (id, name, slug) VALUES ($1, 'Connection Tokens', $2)`, [orgId, `ct-${run}`]);
  await c.query(
    `INSERT INTO users (id, email, name, kind, is_agent, password_hash) VALUES ($1, $2, 'CT User', 'human', false, 'hash')`,
    [userId, `ct-${run}@test.local`],
  );
  await c.query(
    `INSERT INTO org_members (id, org_id, user_id, role, is_active) VALUES (gen_random_uuid()::text, $1, $2, 'member', true)`,
    [orgId, userId],
  );
  await c.query(
    `INSERT INTO oauth_clients (id, client_id, client_name, redirect_uris, grant_types, response_types, token_endpoint_auth_method)
     VALUES (gen_random_uuid()::text, $1, 'Test App', ARRAY['https://app.example.test/cb']::text[], ARRAY['authorization_code','refresh_token']::text[], ARRAY['code']::text[], 'none')`,
    [clientId],
  );
  const other = await createGrant();
  untouchedGrantId = other.grantId;
  untouchedAccess = other.tokens.access_token;
});

after(async () => {
  await c.query(`DELETE FROM oauth_refresh_tokens WHERE grant_id IN (SELECT id FROM oauth_grants WHERE org_id = $1)`, [orgId]);
  await c.query(`DELETE FROM oauth_access_tokens WHERE org_id = $1`, [orgId]);
  await c.query(`DELETE FROM oauth_grants WHERE org_id = $1`, [orgId]);
  await c.query(`DELETE FROM oauth_audit_events WHERE org_id = $1`, [orgId]);
  await c.query(`DELETE FROM oauth_clients WHERE client_id = $1`, [clientId]);
  await c.query(`DELETE FROM org_members WHERE org_id = $1`, [orgId]);
  await c.query(`DELETE FROM users WHERE id = $1`, [userId]);
  await c.query(`DELETE FROM orgs WHERE id = $1`, [orgId]);
  await c.end();
});

test('eight concurrent renewals of one refresh token: one 200, seven 400 invalid_grant, two pairs stored', async () => {
  const { grantId, tokens } = await createGrant();
  const answers = await Promise.all(Array.from({ length: 8 }, () => postOAuth('/oauth/token', {
    grant_type: 'refresh_token',
    client_id: clientId,
    refresh_token: tokens.refresh_token,
  })));
  const ok = answers.filter((a) => a.status === 200);
  const bad = answers.filter((a) => a.status === 400 && a.json?.error === 'invalid_grant');
  assert.equal(ok.length, 1, 'exactly one renewal succeeds');
  assert.equal(bad.length, 7, 'seven renewals fail with 400 invalid_grant');

  const state = await grantState(grantId);
  assert.equal(state.accessTotal, 2, 'two access tokens stored');
  assert.equal(state.refreshTotal, 2, 'two refresh tokens stored');
  assert.equal(state.refreshLive, 1, 'one live refresh token remains');
});

test('a refused renewal keeps the refresh token usable once membership is active again', async () => {
  const { tokens } = await createGrant();
  await c.query(`UPDATE org_members SET is_active = false WHERE org_id = $1 AND user_id = $2`, [orgId, userId]);
  try {
    const refused = await postOAuth('/oauth/token', {
      grant_type: 'refresh_token',
      client_id: clientId,
      refresh_token: tokens.refresh_token,
    });
    assert.equal(refused.status, 400);
    assert.equal(refused.json?.error, 'invalid_grant');
  } finally {
    await c.query(`UPDATE org_members SET is_active = true WHERE org_id = $1 AND user_id = $2`, [orgId, userId]);
  }
  const resumed = await postOAuth('/oauth/token', {
    grant_type: 'refresh_token',
    client_id: clientId,
    refresh_token: tokens.refresh_token,
  });
  assert.equal(resumed.status, 200, 'same refresh token still works after membership is active again');
});

test('revoking with a live refresh token ends the connection once and refuses the access token', async () => {
  const { grantId, tokens } = await createGrant();
  const first = await postOAuth('/oauth/revoke', { token: tokens.refresh_token });
  assert.equal(first.status, 200);
  assert.deepEqual(first.json, { ok: true });

  await assert.rejects(() => resolveOAuthAccessToken(tokens.access_token));
  const state = await grantState(grantId);
  assert.equal(state.revoked, true, 'grant is ended');
  assert.equal(state.revokeAudits, 1, 'one grant_revoked audit event written');

  const second = await postOAuth('/oauth/revoke', { token: tokens.refresh_token });
  assert.equal(second.status, 200);
  assert.deepEqual(second.json, { ok: true });
  assert.equal((await grantState(grantId)).revokeAudits, 1, 'no second audit event');
});

test('revoking with the current access token ends the connection and refuses the refresh token', async () => {
  const { grantId, tokens } = await createGrant();
  const revoked = await postOAuth('/oauth/revoke', { token: tokens.access_token });
  assert.equal(revoked.status, 200);
  assert.deepEqual(revoked.json, { ok: true });

  const state = await grantState(grantId);
  assert.equal(state.revoked, true, 'grant is ended');
  assert.equal(state.revokeAudits, 1);

  const refreshAttempt = await postOAuth('/oauth/token', {
    grant_type: 'refresh_token',
    client_id: clientId,
    refresh_token: tokens.refresh_token,
  });
  assert.equal(refreshAttempt.status, 400);
  assert.equal(refreshAttempt.json?.error, 'invalid_grant');
});

test('revoking an earlier access token or a spent refresh token leaves the renewed pair working; unknown token is 200; other connection untouched', async () => {
  const { grantId, tokens: first } = await createGrant();
  const renewed = await postOAuth('/oauth/token', {
    grant_type: 'refresh_token',
    client_id: clientId,
    refresh_token: first.refresh_token,
  });
  assert.equal(renewed.status, 200);
  const second = renewed.json as { access_token: string; refresh_token: string };

  // Revoke earlier access token: old access fails, new pair keeps working.
  assert.equal((await postOAuth('/oauth/revoke', { token: first.access_token })).status, 200);
  await assert.rejects(() => resolveOAuthAccessToken(first.access_token));
  assert.equal((await resolveOAuthAccessToken(second.access_token)).grant_id, grantId);
  assert.equal((await grantState(grantId)).revoked, false);

  // Revoke spent refresh token: new pair keeps working.
  assert.equal((await postOAuth('/oauth/revoke', { token: first.refresh_token })).status, 200);
  assert.equal((await resolveOAuthAccessToken(second.access_token)).grant_id, grantId);
  const third = await postOAuth('/oauth/token', {
    grant_type: 'refresh_token',
    client_id: clientId,
    refresh_token: second.refresh_token,
  });
  assert.equal(third.status, 200);

  // Unknown token returns 200.
  const unknown = await postOAuth('/oauth/revoke', { token: `unknown-${randomUUID()}` });
  assert.equal(unknown.status, 200);
  assert.deepEqual(unknown.json, { ok: true });

  // Another connection of the same person and app stayed untouched throughout.
  assert.equal((await grantState(untouchedGrantId)).revoked, false);
  assert.equal((await resolveOAuthAccessToken(untouchedAccess)).grant_id, untouchedGrantId);
});

test('ending with the access token of a renewed pair ends the connection', async () => {
  const { grantId, tokens } = await createGrant();
  const renewed = await renew(tokens.refresh_token);
  assert.equal(renewed.status, 200);
  assert.equal((await postOAuth('/oauth/revoke', { token: renewed.json.access_token })).status, 200);
  assert.deepEqual(await ended(grantId), [true, 0, 0, 1]);
});

test('a pair stored in two steps, the refresh token a moment later, ends as one', async () => {
  const { grantId, tokens } = await createGrant();
  await c.query(`UPDATE oauth_refresh_tokens SET created_at = created_at + interval '5 milliseconds' WHERE grant_id = $1`, [grantId]);
  assert.equal((await postOAuth('/oauth/revoke', { token: tokens.access_token })).status, 200);
  assert.deepEqual(await ended(grantId), [true, 0, 0, 1]);
});

for (const kind of ['refresh_token', 'access_token'] as const) {
  test(`ending with the ${kind.replace('_', ' ')} while the connection renews ends the new pair too`, async () => {
    const { grantId, tokens } = await createGrant();
    const holder = await holding(`SELECT id FROM oauth_grants WHERE id = $1 FOR UPDATE`, [grantId]);
    try {
      const renewing = renew(tokens.refresh_token);
      await holder.untilWaiting(1);
      const ending = postOAuth('/oauth/revoke', { token: tokens[kind] });
      await holder.untilWaiting(2);
      await holder.letGo();
      assert.deepEqual([(await renewing).status, (await ending).status], [200, 200]);
      assert.deepEqual(await ended(grantId), [true, 0, 0, 1]);
    } finally { await holder.letGo(); }
  });
}

for (const [way, end] of [
  ['the app', (_grantId: string, token: string) => postOAuth('/oauth/revoke', { token }).then((answer) => answer.status === 200)],
  ['Settings', (grantId: string) => revokeGrant(grantId, orgId, userId)],
] as const) {
  test(`ending by ${way} waits for a change of the person's role and then goes through`, async () => {
    const { grantId, tokens } = await createGrant();
    // The order of a role change (lib/membership-guard.ts): the account, then the connections.
    const change = await holding(`SELECT id FROM users WHERE id = $1 FOR UPDATE`, [userId]);
    try {
      const ending = end(grantId, tokens.refresh_token).catch((error: Error) => error.message);
      await change.untilWaiting(1);
      await change.query(`UPDATE oauth_grants SET updated_at = now() WHERE id = $1`, [grantId]);
      await change.letGo();
      assert.equal(await ending, true);
      assert.deepEqual(await ended(grantId), [true, 0, 0, 1]);
    } finally { await change.letGo(); }
  });
}

function renew(refreshToken: string) {
  return postOAuth('/oauth/token', { grant_type: 'refresh_token', client_id: clientId, refresh_token: refreshToken });
}

/** Whether the connection ended, how many of its tokens still work, and how often its end was written down. */
async function ended(grantId: string) {
  const state = await grantState(grantId);
  return [state.revoked, state.accessLive, state.refreshLive, state.revokeAudits];
}

/** A second session that holds what `text` locks, until it lets go. */
async function holding(text: string, values: unknown[]) {
  const session = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await session.connect();
  const pid = (await session.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
  await session.query('BEGIN');
  await session.query(text, values);
  let open = true;
  return {
    query: (more: string, moreValues: unknown[]) => session.query(more, moreValues),
    /** Until this many sessions wait for it, or for one that waits for it. */
    async untilWaiting(count: number) {
      for (let tries = 0; tries < 200; tries++) {
        const { rows } = await c.query(`WITH first AS (SELECT pid FROM pg_locks WHERE NOT granted AND $1 = ANY(pg_blocking_pids(pid)))
          SELECT DISTINCT pid FROM pg_locks WHERE NOT granted AND pg_blocking_pids(pid) && (SELECT array_agg(pid) || $1::int FROM first)`, [pid]);
        if (rows.length >= count) return;
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      throw new Error(`fewer than ${count} wait`);
    },
    async letGo() {
      if (!open) return;
      open = false;
      await session.query('COMMIT').catch(() => {});
      await session.end();
    },
  };
}
