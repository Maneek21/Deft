/** W1-MEMBERS-003: member profiles must disclose only spaces the viewer can read. */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { Hono } from 'hono';
import pg from 'pg';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const url = safeTestDatabaseUrl();
const org = randomUUID(), otherOrg = randomUUID();
const viewers = {
  member: randomUUID(), owner: randomUUID(), admin: randomUUID(), guest: randomUUID(),
};
const targets = { member: randomUUID(), guest: randomUUID() };
const allUsers = [...Object.values(viewers), ...Object.values(targets)];
const rooms = {
  publicUnjoined: randomUUID(), publicJoined: randomUUID(),
  agentHidden: randomUUID(), privateHidden: randomUUID(), dmHidden: randomUUID(), groupDmHidden: randomUUID(),
  privateShared: randomUUID(), dmShared: randomUUID(), groupDmShared: randomUUID(),
  archivedUnjoined: randomUUID(), archivedJoined: randomUUID(), foreign: randomUUID(),
};
const shared = [rooms.publicJoined, rooms.privateShared, rooms.dmShared, rooms.groupDmShared, rooms.archivedJoined];
const hidden = [rooms.agentHidden, rooms.privateHidden, rooms.dmHidden, rooms.groupDmHidden, rooms.archivedUnjoined, rooms.foreign];
const sorted = (ids: string[]) => [...ids].sort();
const nameOf = (id: string) => `member-space-${id}`;
let client: pg.Client | undefined;
let routes: Hono;

before(async () => {
  if (!url) return;
  // Guard before connecting or importing the real route's database client.
  assert.equal(process.env.DATABASE_URL, url);
  client = new pg.Client({ connectionString: url, connectionTimeoutMillis: 3000 });
  await client.connect();
  await client.query(`INSERT INTO orgs (id, name, slug) VALUES ($1, 'Member space visibility', $2), ($3, 'Other workspace', $4)`,
    [org, `member-space-${org}`, otherOrg, `member-space-${otherOrg}`]);
  for (const [role, id] of [...Object.entries(viewers), ...Object.entries(targets)]) {
    await client.query(`INSERT INTO users (id, email, name, password_hash) VALUES ($1, $2, $3, 'hash')`,
      [id, `${id}@example.test`, nameOf(id)]);
    await client.query(`INSERT INTO org_members (id, org_id, user_id, role, is_active) VALUES ($1, $2, $3, $4, true)`,
      [randomUUID(), org, id, role]);
    await client.query(`INSERT INTO org_members (id, org_id, user_id, role, is_active) VALUES ($1, $2, $3, 'member', true)`,
      [randomUUID(), otherOrg, id]);
  }
  const definitions: Array<[string, 'public' | 'private' | 'dm' | 'group_dm' | 'agent_conversation', boolean]> = [
    [rooms.publicUnjoined, 'public', false], [rooms.publicJoined, 'public', false],
    [rooms.agentHidden, 'agent_conversation', false], [rooms.privateHidden, 'private', false], [rooms.dmHidden, 'dm', false], [rooms.groupDmHidden, 'group_dm', false],
    [rooms.privateShared, 'private', false], [rooms.dmShared, 'dm', false], [rooms.groupDmShared, 'group_dm', false],
    [rooms.archivedUnjoined, 'public', true], [rooms.archivedJoined, 'public', true], [rooms.foreign, 'public', false],
  ];
  for (const [id, type, archived] of definitions) {
    await client.query(`INSERT INTO spaces (id, org_id, name, type, created_by, is_archived) VALUES ($1, $2, $3, $4, $5, $6)`,
      [id, id === rooms.foreign ? otherOrg : org, nameOf(id), type, viewers.owner, archived]);
    // Both targets share the guest's rooms, making personVisibleSql pass.
    // All twelve target memberships fit below the detail route's limit of twelve.
    const members = [...Object.values(targets), ...(shared.includes(id) || id === rooms.foreign ? Object.values(viewers) : [])];
    for (const user of members) {
      await client.query(`INSERT INTO space_members (id, space_id, user_id) VALUES ($1, $2, $3)`, [randomUUID(), id, user]);
    }
  }
  for (const target of Object.values(targets)) {
    for (const [scope, space] of [['user', null], ['org', null], ['space', rooms.privateShared], ['space', rooms.privateHidden]]) {
      const id = randomUUID();
      await client.query(`INSERT INTO wiki_pages(id,org_id,scope,user_id,space_id,type,title,slug,content)
        VALUES($1,$2,$3,$4,$5,'fact',$1,$1,'Member wiki fixture')`, [id, org, scope, target, space]);
    }
  }
  const { memberRoutes } = await import('../src/routes/members.js');
  routes = memberRoutes;
});

after(async () => {
  if (!client) return;
  try {
    await client.query(`DELETE FROM wiki_pages WHERE org_id=$1`, [org]);
    await client.query(`DELETE FROM space_members WHERE space_id IN (SELECT id FROM spaces WHERE org_id = ANY($1::text[]))`, [[org, otherOrg]]);
    await client.query(`DELETE FROM spaces WHERE org_id = ANY($1::text[])`, [[org, otherOrg]]);
    await client.query(`DELETE FROM org_members WHERE org_id = ANY($1::text[])`, [[org, otherOrg]]);
    await client.query(`DELETE FROM users WHERE id = ANY($1::text[])`, [allUsers]);
    await client.query(`DELETE FROM orgs WHERE id = ANY($1::text[])`, [[org, otherOrg]]);
  } finally {
    await client.end();
  }
});

async function get(viewer: string, path: string) {
  const app = new Hono();
  app.use('*', async (c, next) => {
    // As in guest-people-visibility-db: the DB membership, not this session,
    // determines that the guest is a guest.
    c.set('user', { id: viewer, org_id: org, email: `${viewer}@example.test`, sid: 'member-space-test', role: 'member' } as never);
    await next();
  });
  app.route('/api/members', routes);
  const response = await app.request(path);
  const body = await response.json() as any;
  assert.equal(response.status, 200, `${path}: ${JSON.stringify(body)}`);
  return body;
}

for (const [role, viewer] of Object.entries(viewers)) {
  test(`${role}: thirteen newer unreadable memberships cannot crowd out an older readable space`, { skip: !url }, async () => {
    const db = client!;
    const olderReadable = randomUUID();
    const newerHidden = Array.from({ length: 13 }, () => randomUUID());
    const fixtureRooms = [olderReadable, ...newerHidden];
    const hiddenTypes = ['private', 'dm', 'group_dm', 'agent_conversation'];
    try {
      for (const [index, id] of fixtureRooms.entries()) {
        await db.query(`INSERT INTO spaces (id, org_id, name, type, created_by) VALUES ($1, $2, $3, $4, $5)`,
          [id, org, nameOf(id), index === 0 ? 'private' : hiddenTypes[(index - 1) % hiddenTypes.length], viewers.owner]);
        for (const target of Object.values(targets)) {
          await db.query(`INSERT INTO space_members (id, space_id, user_id, joined_at) VALUES ($1, $2, $3, $4)`,
            [randomUUID(), id, target, index === 0 ? '2000-01-01T00:00:00Z' : '2100-01-01T00:00:00Z']);
        }
      }
      await db.query(`INSERT INTO space_members (id, space_id, user_id) VALUES ($1, $2, $3)`,
        [randomUUID(), olderReadable, viewer]);
      const readable = [...shared, ...(role === 'guest' ? [] : [rooms.publicUnjoined]), olderReadable];
      for (const target of Object.values(targets)) {
        const detail = await get(viewer, `/api/members/${target}/detail`);
        const actual = detail.spaces.map((space: { id: string }) => space.id);
        assert.deepEqual(sorted(actual), sorted(readable), 'visibility must be applied before LIMIT 12');
        assert.equal(actual.at(-1), olderReadable, 'oldest readable membership survives thirteen newer hidden ones');
        for (const id of newerHidden) {
          assert.equal(JSON.stringify(detail.spaces).includes(nameOf(id)), false, 'hidden names stay absent');
        }
        assert.equal(detail.member.stats.spaces, readable.length);
        const directory = await get(viewer, '/api/members/directory');
        assert.equal(directory.members.find((m: { id: string }) => m.id === target).stats.spaces, readable.length);
      }
    } finally {
      await db.query(`DELETE FROM space_members WHERE space_id = ANY($1::text[])`, [fixtureRooms]);
      await db.query(`DELETE FROM spaces WHERE id = ANY($1::text[]) AND org_id = $2`, [fixtureRooms, org]);
    }
  });

  test(`${role}: revoked memberships immediately remove private room names and wiki counts`, { skip: !url }, async () => {
    const db = client!;
    const revoked = [rooms.privateShared, rooms.dmShared, rooms.groupDmShared, rooms.archivedJoined];
    const original = await db.query(`DELETE FROM space_members WHERE user_id = $1 AND space_id = ANY($2::text[])
      RETURNING id, space_id, joined_at`, [viewer, revoked]);
    try {
      assert.equal(original.rowCount, revoked.length);
      const readable = role === 'guest' ? [rooms.publicJoined] : [rooms.publicJoined, rooms.publicUnjoined];
      for (const target of Object.values(targets)) {
        const detail = await get(viewer, `/api/members/${target}/detail`);
        assert.deepEqual(sorted(detail.spaces.map((space: { id: string }) => space.id)), sorted(readable));
        for (const id of revoked) {
          assert.equal(JSON.stringify(detail.spaces).includes(nameOf(id)), false, 'revoked names stay absent');
        }
        assert.equal(detail.member.stats.spaces, readable.length);
        const expectedWikiPages = role === 'guest' ? 0 : 1;
        assert.equal(detail.member.stats.wiki_pages, expectedWikiPages, role === 'guest'
          ? 'guest has no readable wiki pages after private membership revocation'
          : 'only org wiki page remains readable after private membership revocation');
        const directory = await get(viewer, '/api/members/directory');
        const entry = directory.members.find((m: { id: string }) => m.id === target);
        assert.ok(entry, 'remaining shared public membership keeps the person visible to a guest');
        assert.equal(entry.stats.spaces, readable.length);
        assert.equal(entry.stats.wiki_pages, expectedWikiPages);
      }
    } finally {
      for (const row of original.rows) {
        await db.query(`INSERT INTO space_members (id, space_id, user_id, joined_at) VALUES ($1, $2, $3, $4)`,
          [row.id, row.space_id, viewer, row.joined_at]);
      }
    }
  });
}

for (const [role, viewer] of Object.entries(viewers)) {
  const readable = role === 'guest' ? shared : [...shared, rooms.publicUnjoined];
  for (const [targetRole, target] of Object.entries(targets)) {
    test(`${role} viewing ${targetRole} detail: retains readable spaces and excludes unreadable names`, { skip: !url }, async () => {
      const body = await get(viewer, `/api/members/${target}/detail`);
      assert.equal(body.member.id, target);
      const actual = body.spaces.map((space: { id: string }) => space.id);
      for (const id of readable) assert.ok(actual.includes(id), `retains readable ${nameOf(id)}`);
      for (const id of [...hidden, ...(role === 'guest' ? [rooms.publicUnjoined] : [])]) {
        assert.equal(actual.includes(id), false, `must exclude unreadable ${nameOf(id)}`);
        assert.equal(body.spaces.some((space: { name: string }) => space.name === nameOf(id)), false, 'no unreadable space name');
      }
      assert.deepEqual(sorted(actual), sorted(readable));
    });

    test(`${role} viewing ${targetRole} detail: stats.spaces counts readable spaces`, { skip: !url }, async () => {
      const body = await get(viewer, `/api/members/${target}/detail`);
      assert.equal(body.member.stats.spaces, readable.length);
    });

    test(`${role} viewing ${targetRole}: detail and directory wiki counts exclude unreadable pages`, { skip: !url }, async () => {
      const expectedWikiPages = role === 'guest' ? 1 : 2;
      const detail = await get(viewer, `/api/members/${target}/detail`);
      assert.equal(detail.member.stats.wiki_pages, expectedWikiPages, role === 'guest'
        ? 'shared-space page only for guest'
        : 'org and shared-space pages only');
      const directory = await get(viewer, '/api/members/directory');
      assert.equal(directory.members.find((m: { id: string }) => m.id === target).stats.wiki_pages, expectedWikiPages);
    });

    test(`${role} viewing ${targetRole} directory entry: stats.spaces counts readable spaces`, { skip: !url }, async () => {
      const body = await get(viewer, '/api/members/directory');
      const entry = body.members.find((member: { id: string }) => member.id === target);
      assert.ok(entry, 'target sharing rooms with the guest remains visible');
      assert.equal(entry.stats.spaces, readable.length);
    });
  }
}
