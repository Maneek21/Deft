/**
 * Guests see only the spaces they are members of, on every surface: the
 * personal MCP tools, team context, the assistant's tools and room resolver,
 * the reader audience helpers, native mention sources and attention items.
 * Owners, admins and members keep their current results; another workspace's
 * public space is invisible to everyone outside it. The role is read from the
 * database, never from the caller's context.
 *
 * Run:
 *   DATABASE_URL=... DEFT_TEST_DATABASE_URL=... pnpm --filter @deft/api test test/guest-space-visibility-db.test.ts
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import pg from 'pg';
import { Hono } from 'hono';
import { sql } from 'drizzle-orm';
import { closeDb, db } from '../src/lib/db.js';
import {
  humanAttentionDigest, humanFetch, humanMessagePost, humanProjectGet, humanMessagesRecent, humanMessagesSearch, humanResolveSpace, humanSearch,
  humanSpaceGet, humanSpaceList, humanThreadFetch, type HumanToolContext,
} from '../src/lib/mcp-tools/human.js';
import { getTeamContext } from '../src/lib/mcp-tools/team-context.js';
import { executeToolCall } from '../src/lib/agent-context.js';
import { resolveReadableRoom } from '../src/lib/retrieve-context.js';
import { currentUserSpaceAuthoritySql } from '../src/lib/agent-channel-authority.js';
import { nativeSourceAccessSql } from '../src/lib/native-mention-visibility.js';
import { filterVisibleAttentionItems, visibleAttentionCondition } from '../src/lib/attention.js';

const DATABASE_URL = process.env.DATABASE_URL || 'postgres://postgres:postgres@localhost:5432/deft';
// Fixed ids and timestamps so a member's results can be compared byte for byte across runs.
const ORG = 'gvis-org-a';
const ORG_B = 'gvis-org-b';
const U = { owner: 'gvis-owner', member: 'gvis-member', guest: 'gvis-guest', outsider: 'gvis-outsider', agent: 'gvis-agent' };
const S = { pub: 'gvis-s-pub', joined: 'gvis-s-joined', priv: 'gvis-s-priv', foreign: 'gvis-s-foreign' };
const M = { pub: 'gvis-m-pub', pubReply: 'gvis-m-pub-reply', joined: 'gvis-m-joined', priv: 'gvis-m-priv', foreign: 'gvis-m-foreign' };
const TEAM = 'gvis-team';
const PROJECT = 'gvis-project';
const TOKEN = 'gvistoken';
const AT = '2026-11-01T10:00:00.000Z';
const SINCE = '2026-10-01T00:00:00.000Z';
const NAMES: Record<string, string> = {
  [S.pub]: `${TOKEN} Pubroom`, [S.joined]: `${TOKEN} Joinedroom`, [S.priv]: `${TOKEN} Privroom`, [S.foreign]: `${TOKEN} Foreignroom`,
};
const ALL_SCOPES = ['read:messages', 'write:messages', 'read:workspace', 'read:wiki'];

async function withClient<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
  const c = new pg.Client({ connectionString: DATABASE_URL });
  await c.connect();
  try { return await fn(c); } finally { await c.end(); }
}

async function cleanup(c: pg.Client) {
  await c.query(`DELETE FROM attention_items WHERE org_id = ANY($1)`, [[ORG, ORG_B]]).catch(() => undefined);
  await c.query(`DELETE FROM team_resources WHERE team_id = $1`, [TEAM]).catch(() => undefined);
  await c.query(`DELETE FROM teams WHERE id = $1`, [TEAM]).catch(() => undefined);
  await c.query(`DELETE FROM project_spaces WHERE project_id = $1`, [PROJECT]).catch(() => undefined);
  await c.query(`DELETE FROM projects WHERE id = $1`, [PROJECT]).catch(() => undefined);
  await c.query(`DELETE FROM messages WHERE org_id = ANY($1)`, [[ORG, ORG_B]]);
  await c.query(`DELETE FROM space_members WHERE space_id = ANY($1)`, [Object.values(S)]);
  await c.query(`DELETE FROM spaces WHERE org_id = ANY($1)`, [[ORG, ORG_B]]);
  await c.query(`DELETE FROM org_members WHERE org_id = ANY($1)`, [[ORG, ORG_B]]);
  await c.query(`DELETE FROM users WHERE id = ANY($1)`, [Object.values(U)]);
  await c.query(`DELETE FROM orgs WHERE id = ANY($1)`, [[ORG, ORG_B]]);
}

before(async () => {
  await withClient(async (c) => {
    await cleanup(c);
    for (const org of [ORG, ORG_B]) await c.query(`INSERT INTO orgs (id, name, slug) VALUES ($1, $1, $1)`, [org]);
    // The guest of org A is a member of org B; an agent user given the guest role keeps the agent rules.
    const people: Array<[string, string, string, string]> = [
      [U.owner, ORG, 'owner', 'human'], [U.member, ORG, 'member', 'human'], [U.guest, ORG, 'guest', 'human'],
      [U.outsider, ORG_B, 'member', 'human'], [U.agent, ORG, 'guest', 'agent'],
    ];
    for (const [uid, org, role, kind] of people) {
      await c.query(`INSERT INTO users (id, email, name, kind, is_agent, created_at, updated_at) VALUES ($1, $2, $1, $3, $4, $5, $5)`, [uid, `${uid}@test.local`, kind, kind === 'agent', AT]);
      await c.query(`INSERT INTO org_members (id, org_id, user_id, role, created_at, updated_at, joined_at) VALUES ($1, $2, $3, $4, $5, $5, $5)`, [`om-${uid}`, org, uid, role, AT]);
    }
    await c.query(`INSERT INTO org_members (id, org_id, user_id, role, created_at, updated_at, joined_at) VALUES ('om-gvis-guest-b', $1, $2, 'member', $3, $3, $3)`, [ORG_B, U.guest, AT]);
    const spaces: Array<[string, string, string, string[], string]> = [
      [S.pub, ORG, 'public', [U.owner], M.pub],
      [S.joined, ORG, 'public', [U.guest, U.member], M.joined],
      [S.priv, ORG, 'private', [U.owner], M.priv],
      [S.foreign, ORG_B, 'public', [U.outsider], M.foreign],
    ];
    // Distinct message times so every ordered listing is deterministic.
    let minute = 0;
    const msgAt = () => `2026-11-01T10:${String(++minute).padStart(2, '0')}:00.000Z`;
    for (const [sid, org, type, members, mid] of spaces) {
      const author = org === ORG ? members[0]! : U.outsider;
      await c.query(
        `INSERT INTO spaces (id, org_id, name, description, topic, type, created_by, created_at, updated_at) VALUES ($1, $2, $3, $4, 'topic', $5, $6, $7, $7)`,
        [sid, org, NAMES[sid], `${TOKEN} desc ${sid}`, type, author, AT],
      );
      for (const m of members) await c.query(`INSERT INTO space_members (id, space_id, user_id, joined_at) VALUES ($1, $2, $3, $4)`, [`sm-${sid}-${m}`, sid, m, AT]);
      await c.query(
        `INSERT INTO messages (id, org_id, space_id, user_id, content, created_at, updated_at) VALUES ($1, $2, $3, $4, $5, $6, $6)`,
        [mid, org, sid, author, `${TOKEN} message ${mid} for gvis-guest gvis-member`, msgAt()],
      );
    }
    await c.query(
      `INSERT INTO messages (id, org_id, space_id, user_id, content, parent_id, created_at, updated_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $7)`,
      [M.pubReply, ORG, S.pub, U.owner, `${TOKEN} reply ${M.pubReply}`, M.pub, msgAt()],
    );
    await c.query(`INSERT INTO projects (id, org_id, name, prefix, created_at, updated_at) VALUES ($1, $2, 'Gvis Project', 'GVIS', $3, $3)`, [PROJECT, ORG, AT]);
    for (const sid of [S.pub, S.joined]) await c.query(`INSERT INTO project_spaces (id, project_id, space_id) VALUES ($1, $2, $3)`, [`ps-${sid}`, PROJECT, sid]);
    await c.query(
      `INSERT INTO teams (id, org_id, name, handle, visibility, created_at, updated_at) VALUES ($1, $2, 'Gvis Team', 'gvis-team', 'org', $3, $3)`,
      [TEAM, ORG, AT],
    );
    for (const sid of [S.pub, S.joined]) {
      await c.query(
        `INSERT INTO team_resources (id, org_id, team_id, resource_type, resource_id, label, created_at) VALUES ($1, $2, $3, 'space', $4, $5, $6)`,
        [`tr-${sid}`, ORG, TEAM, sid, `label ${sid}`, AT],
      );
    }
  });
});

after(async () => {
  await withClient(cleanup).catch(() => undefined);
  await closeDb();
});

// The context role is deliberately 'member' for everyone: visibility must come from the database.
const ctx = (user: string, org = ORG): HumanToolContext => ({ org_id: org, user_id: user, role: 'member', scopes: ALL_SCOPES, principal_kind: 'human' });
const text = (r: { content: Array<{ text: string }> }) => r.content.map((c) => c.text).join('\n');

async function restTeam(user: string, org: string): Promise<string> {
  const app = new Hono();
  app.use('*', async (c, next) => {
    c.set('user', { id: user, org_id: org, email: `${user}@test.local`, role: 'member' } as any);
    await next();
  });
  app.route('/api/teams', (await import('../src/routes/teams.js')).teamRoutes);
  const res = await app.request(`/api/teams/${TEAM}`);
  return `${res.status} ${await res.text()}`;
}

/** Every read surface for one viewer, as text. */
async function readAll(user: string, org = ORG): Promise<Record<string, string>> {
  const c = ctx(user, org);
  const out: Record<string, string> = {};
  out.space_list = text(await humanSpaceList({}, c));
  out.space_list_query = text(await humanSpaceList({ query: TOKEN }, c));
  out.resolve_space_pub = text(await humanResolveSpace({ query: NAMES[S.pub] }, c));
  out.space_get_pub = text(await humanSpaceGet({ space_id: S.pub }, c));
  out.space_get_joined = text(await humanSpaceGet({ space_id: S.joined }, c));
  out.messages_recent_all = text(await humanMessagesRecent({ since: SINCE }, c));
  out.messages_recent_pub_id = text(await humanMessagesRecent({ space_id: S.pub, since: SINCE }, c));
  out.messages_recent_pub_name = text(await humanMessagesRecent({ space_name: NAMES[S.pub], since: SINCE }, c));
  out.messages_search = text(await humanMessagesSearch({ query: TOKEN }, c));
  out.search = text(await humanSearch({ query: TOKEN }, c));
  out.thread_fetch_pub = text(await humanThreadFetch({ parent_message_id: M.pub }, c));
  out.fetch_pub = text(await humanFetch({ id: `message:${M.pub}` }, c));
  out.fetch_joined = text(await humanFetch({ id: `message:${M.joined}` }, c));
  out.project_get = text(await humanProjectGet({ project_id: PROJECT }, c));
  out.attention_digest = text(await humanAttentionDigest({ since: SINCE, include_recent: true, include_calendar: false }, c))
    .replace(/"generated_at":"[^"]+"/, '"generated_at":"<now>"');
  out.assistant_search_blockers = JSON.stringify((await executeToolCall('search_blockers', { query: TOKEN, days: 3650 }, org, user)).result);
  out.rest_team = await restTeam(user, org);
  out.team_context = JSON.stringify(await getTeamContext({ org_id: org, user_id: user, role: 'member', can_read_messages: true }, { team_id: TEAM }));
  out.assistant_list_spaces = JSON.stringify((await executeToolCall('list_spaces', {}, org, user)).result);
  out.assistant_search_messages = JSON.stringify((await executeToolCall('search_messages', { query: TOKEN }, org, user)).result);
  out.assistant_search_pub_room = JSON.stringify((await executeToolCall('search_messages', { query: TOKEN, space_name: NAMES[S.pub] }, org, user)).result);
  out.room_resolver_pub = JSON.stringify(await resolveReadableRoom({ orgId: org, userId: user, name: NAMES[S.pub], includePublic: true }));
  for (const sid of Object.values(S)) {
    const rows: any = await db.execute(sql`SELECT ${currentUserSpaceAuthoritySql(sql`${org}`, sql`${user}`, sql`${sid}`)} AS ok`);
    out[`reader_authority_${sid}`] = String((rows.rows ?? rows)[0].ok);
  }
  for (const mid of Object.values(M)) {
    const rows: any = await db.execute(sql`SELECT ${nativeSourceAccessSql(user, sql`'message'`, sql`${mid}`, sql`${org}`)} AS ok`);
    out[`native_source_${mid}`] = String((rows.rows ?? rows)[0].ok);
  }
  return out;
}

const PUB_MARKERS = [S.pub, M.pub, M.pubReply, NAMES[S.pub]!];
// These surfaces are asked for the room by name, so the name may be echoed back in a "not found" answer.
const ASKED_BY_NAME = new Set(['resolve_space_pub', 'messages_recent_pub_name', 'assistant_search_pub_room', 'room_resolver_pub']);
const contains = (s: string, markers: string[], surface = '') =>
  markers.filter((m) => s.includes(m) && !(ASKED_BY_NAME.has(surface) && Object.values(NAMES).includes(m)));

test('a guest sees nothing of a public space they have not joined, on any surface', async () => {
  const out = await readAll(U.guest);
  for (const [surface, value] of Object.entries(out)) {
    if (surface.startsWith('reader_authority_') || surface.startsWith('native_source_')) continue;
    assert.deepEqual(contains(value, PUB_MARKERS.filter((m) => !((surface === 'team_context' || surface === 'rest_team') && m === S.pub)), surface), [], `${surface} shows the unjoined public space: ${value}`);
    assert.deepEqual(contains(value, [NAMES[S.foreign]!, M.foreign, S.foreign], surface), [], `${surface} shows another workspace's space`);
    assert.ok(!value.includes(M.priv), `${surface} shows a private space`);
  }
  // Team context keeps the linked id but marks it restricted, as for any space the viewer cannot read.
  const team = JSON.parse(out.team_context!);
  const pubResource = team.resources.find((r: any) => r.resource_id === S.pub);
  assert.equal(pubResource.access, 'restricted');
  assert.equal(pubResource.metadata?.name, undefined);
  const restPub = JSON.parse(out.rest_team!.slice(4)).resources.find((r: any) => r.resource_id === S.pub);
  assert.ok(out.rest_team!.startsWith('200 '), out.rest_team);
  assert.equal(restPub.access, 'restricted');
  assert.equal(restPub.label, null);
  assert.equal(JSON.parse(out.rest_team!.slice(4)).resources.find((r: any) => r.resource_id === S.joined).access, 'visible');
  assert.equal(out[`reader_authority_${S.pub}`], 'false');
  assert.equal(out[`reader_authority_${S.foreign}`], 'false');
  assert.equal(out[`native_source_${M.pub}`], 'false');
  assert.equal(out[`native_source_${M.pubReply}`], 'false');
});

test('a guest still sees the spaces they are a member of', async () => {
  const out = await readAll(U.guest);
  assert.ok(out.space_list!.includes(S.joined));
  assert.ok(out.space_get_joined!.includes(NAMES[S.joined]!));
  assert.ok(out.messages_recent_all!.includes(M.joined));
  assert.ok(out.messages_search!.includes(M.joined));
  assert.ok(out.search!.includes(M.joined));
  assert.ok(out.fetch_joined!.includes(M.joined));
  assert.ok(out.project_get!.includes(S.joined));
  assert.ok(out.assistant_search_blockers!.includes(M.joined));
  assert.ok(out.assistant_list_spaces!.includes(S.joined));
  assert.ok(out.assistant_search_messages!.includes(M.joined));
  const team = JSON.parse(out.team_context!);
  assert.equal(team.resources.find((r: any) => r.resource_id === S.joined).access, 'visible');
  assert.equal(out[`reader_authority_${S.joined}`], 'true');
  assert.equal(out[`native_source_${M.joined}`], 'true');
});

test('a guest cannot post into a public space they have not joined, and learns only "not found"', async t => {
  const { issuePersonalMcpToken } = await import('../src/lib/mcp-token.js');
  const guest = { ...ctx(U.guest), role: 'guest' as const };
  const { tokenId } = await issuePersonalMcpToken({
    orgId: ORG, userId: U.guest, createdBy: U.guest, scopes: guest.scopes, name: 'Guest visibility',
  });
  t.after(async () => { await withClient(c => c.query('DELETE FROM mcp_tokens WHERE org_id=$1 AND id=$2', [ORG, tokenId])); });
  const effects = () => withClient(async c => (await c.query(`SELECT
    (SELECT count(*) FROM messages WHERE org_id=$1) AS posts,
    (SELECT count(*) FROM job_queue WHERE org_id=$1) AS jobs,
    (SELECT count(*) FROM notifications WHERE org_id=$1) AS notices,
    (SELECT count(*) FROM oauth_audit_events WHERE org_id=$1) AS history`, [ORG])).rows);
  const before = await effects();
  const input = { space_id: S.pub, content: `${TOKEN} guest post` };
  assert.deepEqual(await humanMessagePost({ ...input, space_id: S.joined }, guest),
    { isError: true, content: [{ type: 'text', text: 'FORBIDDEN: Invalid connection' }] });
  assert.deepEqual(await effects(), before);
  const res = await humanMessagePost(input, { ...guest, token_id: tokenId });
  assert.deepEqual(await effects(), before);
  assert.equal(text(res), 'message_post: space not found or not visible to user');
  assert.equal(res.isError, true);
  assert.match(text(res), /not found or not visible/);
  const n = await withClient(async (c) => (await c.query(`SELECT count(*)::int AS n FROM messages WHERE space_id = $1 AND user_id = $2`, [S.pub, U.guest])).rows[0].n);
  assert.equal(n, 0);
});

test('attention items from an unjoined public space are hidden from a guest, kept for a member', async () => {
  const rows = await withClient(async (c) => {
    const insert = async (id: string, user: string, sourceType: string, sourceId: string) => (await c.query(
      `INSERT INTO attention_items (id, org_id, user_id, kind, lane, source_type, source_id, title, dedupe_key)
       VALUES ($1, $2, $3, 'mention', 'fyi', $4, $5, 'gvis', $1) RETURNING *`, [id, ORG, user, sourceType, sourceId])).rows[0];
    return {
      guest: [await insert('gvis-att-g-m', U.guest, 'message', M.pub), await insert('gvis-att-g-s', U.guest, 'space', S.pub), await insert('gvis-att-g-j', U.guest, 'space', S.joined)],
      member: [await insert('gvis-att-m-m', U.member, 'message', M.pub), await insert('gvis-att-m-s', U.member, 'space', S.pub)],
    };
  });
  const sqlVisible = async (user: string) => ((await db.execute(sql`SELECT id FROM attention_items
    WHERE user_id = ${user} AND id LIKE 'gvis-att-%' AND ${visibleAttentionCondition(user, 'all')} ORDER BY id`)) as any).rows.map((r: any) => r.id);
  assert.deepEqual(await sqlVisible(U.guest), ['gvis-att-g-j']);
  assert.deepEqual(await sqlVisible(U.member), ['gvis-att-m-m', 'gvis-att-m-s']);
  const guestVisible = await filterVisibleAttentionItems(U.guest, rows.guest as any);
  assert.deepEqual(guestVisible.map((r) => r.id), ['gvis-att-g-j']);
  const memberVisible = await filterVisibleAttentionItems(U.member, rows.member as any);
  assert.deepEqual(memberVisible.map((r) => r.id), ['gvis-att-m-m', 'gvis-att-m-s']);
});

test('owners and members keep seeing joined and unjoined public spaces; other workspaces stay hidden', async () => {
  const snapshot: Record<string, Record<string, string>> = {};
  for (const user of [U.owner, U.member, U.agent]) {
    snapshot[user] = await readAll(user);
  }
  snapshot[`${U.guest}@${ORG_B}`] = await readAll(U.guest, ORG_B);
  snapshot[U.outsider] = await readAll(U.outsider, ORG_B);
  // Byte-for-byte comparison across a base run and a change run.
  if (process.env.GVIS_SNAPSHOT_OUT) writeFileSync(process.env.GVIS_SNAPSHOT_OUT, JSON.stringify(snapshot, null, 2));
  for (const user of [U.owner, U.member]) {
    const out = snapshot[user]!;
    for (const [surface, value] of Object.entries(out)) {
      if (surface.startsWith('reader_authority_') || surface.startsWith('native_source_')) continue;
      assert.deepEqual(contains(value, [NAMES[S.foreign]!, M.foreign, S.foreign], surface), [], `${surface} shows another workspace's space`);
    }
    assert.ok(out.space_list!.includes(S.pub) && out.space_list!.includes(S.joined), out.space_list);
    assert.ok(out.messages_search!.includes(M.pub), out.messages_search);
    assert.ok(out.project_get!.includes(S.pub), out.project_get);
    assert.ok(out.rest_team!.startsWith('200 '), out.rest_team);
    const restResources = JSON.parse(out.rest_team!.slice(4)).resources;
    for (const sid of [S.pub, S.joined]) assert.equal(restResources.find((r: any) => r.resource_id === sid).access, 'visible');
    assert.ok(out.assistant_search_blockers!.includes(M.pub), out.assistant_search_blockers);
    assert.ok(out.thread_fetch_pub!.includes(M.pubReply), out.thread_fetch_pub);
    assert.ok(out.assistant_list_spaces!.includes(S.pub));
    assert.equal(out[`reader_authority_${S.pub}`], 'true');
    assert.equal(out[`native_source_${M.pub}`], 'true');
  }
  for (const [surface, value] of Object.entries(snapshot[U.outsider]!)) {
    if (surface.startsWith('reader_authority_') || surface.startsWith('native_source_')) continue;
    assert.deepEqual(contains(value, [S.pub, S.joined, M.pub, M.joined, NAMES[S.pub]!, NAMES[S.joined]!], surface), [], `${surface} shows org A spaces to org B`);
  }
  for (const sid of [S.pub, S.joined, S.priv]) assert.equal(snapshot[U.outsider]![`reader_authority_${sid}`], 'false');
  for (const mid of [M.pub, M.joined]) assert.equal(snapshot[U.outsider]![`native_source_${mid}`], 'false');
  // Role is per workspace: the org-A guest is a member of org B and sees its public space there.
  assert.ok(snapshot[`${U.guest}@${ORG_B}`]!.space_list!.includes(S.foreign));
  assert.equal(snapshot[`${U.guest}@${ORG_B}`]![`reader_authority_${S.foreign}`], 'true');
  // An agent user keeps public-space visibility whatever its org role.
  assert.equal(snapshot[U.agent]![`reader_authority_${S.pub}`], 'true');
});
