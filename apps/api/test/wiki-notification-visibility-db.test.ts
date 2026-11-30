import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import test, { after, before, mock } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { Hono } from 'hono';
import pg from 'pg';
import { closeDb } from '../src/lib/db.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const url = safeTestDatabaseUrl();
const unavailable = url ? '' : 'Set matching DATABASE_URL and DEFT_TEST_DATABASE_URL to a disposable test database';
const orgId = randomUUID();
const room = randomUUID();
const people = {
  owner: randomUUID(), memberIn: randomUUID(), memberOut: randomUUID(),
  guestIn: randomUUID(), guestOut: randomUUID(), inactive: randomUUID(),
};
const roles: Record<string, string> = Object.fromEntries(Object.entries(people).map(([name, id]) =>
  [id, name === 'owner' ? 'owner' : name.startsWith('guest') ? 'guest' : 'member']));
let client: pg.Client | undefined;
let seeded = false;
let routes: Hono;
const q = (text: string, values: unknown[] = []) => client!.query(text, values);

async function call(user: string, method: string, path: string, body?: unknown) {
  const app = new Hono();
  app.use('*', async (c, next) => {
    c.set('user', { id: user, org_id: orgId, role: roles[user], email: `${user}@example.test` } as any);
    await next();
  });
  app.route('/', routes);
  return app.request(path, { method, ...(body === undefined ? {} : {
    headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  }) });
}

async function json(user: string, path: string) {
  const response = await call(user, 'GET', path);
  assert.equal(response.status, 200, await response.clone().text());
  return response.json() as Promise<any>;
}

before(async () => {
  if (unavailable) return;
  client = new pg.Client({ connectionString: url, connectionTimeoutMillis: 3000 });
  await client.connect();
  await q('INSERT INTO orgs(id,name,slug) VALUES($1,$2,$3)', [orgId, 'Wiki notice visibility', `wiki-notice-${orgId}`]);
  seeded = true;
  for (const [name, id] of Object.entries(people)) {
    await q("INSERT INTO users(id,email,name,kind,is_agent) VALUES($1,$2,$3,'human',false)", [id, `${id}@example.test`, name]);
    await q('INSERT INTO org_members(id,org_id,user_id,role,is_active) VALUES($1,$2,$3,$4,$5)',
      [randomUUID(), orgId, id, roles[id], id !== people.inactive]);
  }
  await q("INSERT INTO spaces(id,org_id,name,type,created_by) VALUES($1,$2,'Wiki private room','private',$3)", [room, orgId, people.memberIn]);
  // Owner remains outside: role must not silently broaden the wiki GET rule.
  for (const user of [people.memberIn, people.guestIn]) {
    await q('INSERT INTO space_members(id,space_id,user_id) VALUES($1,$2,$3)', [randomUUID(), room, user]);
  }
  routes = new Hono();
  routes.route('/api/wiki', (await import('../src/routes/wiki.js')).wikiRoutes);
  routes.route('/api/notifications', (await import('../src/routes/notifications.js')).notificationRoutes);
  routes.route('/api/inbox', (await import('../src/routes/inbox.js')).inboxRoutes);
  routes.route('/api/attention', (await import('../src/routes/attention.js')).attentionRoutes);
});

after(async () => {
  if (seeded) {
    await q('DELETE FROM wiki_page_versions WHERE page_id IN (SELECT id FROM wiki_pages WHERE org_id=$1)', [orgId]);
    await q('DELETE FROM space_members WHERE space_id=$1', [room]);
    for (const table of ['attention_deliveries', 'attention_events', 'attention_items', 'wiki_citations', 'wiki_links', 'wiki_ops_log', 'wiki_pages', 'notifications', 'spaces', 'org_members']) {
      await q(`DELETE FROM ${table} WHERE org_id=$1`, [orgId]);
    }
    await q('DELETE FROM orgs WHERE id=$1', [orgId]);
    await q('DELETE FROM users WHERE id=ANY($1::text[])', [Object.values(people)]);
  }
  await client?.end();
  await closeDb();
});

// The route intentionally does not await its notifier. Poll observable completion,
// and allow a quiet interval for the legitimately empty personal-page audience.
async function recipients(title: string, expectsAny: boolean) {
  const deadline = Date.now() + 3000;
  let rows: any[] = [];
  do {
    rows = (await q('SELECT * FROM notifications WHERE org_id=$1 AND title=$2', [orgId, title])).rows;
    if (rows.length || !expectsAny && Date.now() > deadline - 2500) break;
    await delay(25);
  } while (Date.now() < deadline);
  return rows;
}

for (const scope of ['user', 'space', 'org'] as const) {
  test(`POST and PATCH ${scope} wiki recipients equal the actual GET audience minus the actor`, async (t) => {
    if (unavailable) return t.skip(unavailable);
    const title = `Wiki audience ${scope} ${randomUUID()}`;
    const actor = people.memberIn;
    const created = await call(actor, 'POST', '/api/wiki', { title, content: 'Recipient contract', type: 'fact', scope,
      ...(scope === 'space' ? { space_id: room } : {}),
    });
    assert.equal(created.status, 201, await created.clone().text());
    const page = await created.json() as { id: string; slug: string };
    const expected: string[] = [];
    for (const viewer of Object.values(people).filter(id => id !== people.inactive)) {
      const read = await call(viewer, 'GET', `/api/wiki/${page.slug}`);
      assert.ok([200, 404].includes(read.status), `GET audience returned ${read.status}`);
      if (read.status === 200 && viewer !== actor) expected.push(viewer);
    }
    for (const method of ['POST', 'PATCH']) {
      await t.test(method, async () => {
        if (method === 'PATCH') {
          const changed = await call(actor, 'PATCH', `/api/wiki/${page.slug}`, { content: 'Updated recipient contract' });
          assert.equal(changed.status, 200, await changed.clone().text());
        }
        const notices = await recipients(method === 'POST' ? `New wiki page: ${title}` : `Wiki updated: ${title}`, expected.length > 0);
        assert.deepEqual(notices.map(row => row.user_id).sort(), expected.sort(), `${method} ${scope} recipient set`);
        for (const row of notices) assert.equal(row.metadata?.wiki_page_id, page.id, 'new notices retain canonical wiki identity');
      });
    }
  });
}

const context = (user: string) => ({ org_id: orgId, user_id: user, role: roles[user],
  scopes: ['read:workspace', 'write:workspace', 'read:wiki'], principal_kind: 'human' } as any);

for (const format of ['legacy-link', 'metadata'] as const) {
  for (const transition of ['narrowed', 'deleted', 'revoked'] as const) {
    test(`${format} wiki notification rechecks ${transition} access on every delivery/read surface`, async (t) => {
      if (unavailable) return t.skip(unavailable);
      const viewer = people.memberIn;
      const pageId = randomUUID(), noticeId = randomUUID(), slug = `wiki-notice-${randomUUID()}`;
      const canary = `CANARY-WIKI-${noticeId}`;
      await q('INSERT INTO space_members(id,space_id,user_id) VALUES($1,$2,$3) ON CONFLICT DO NOTHING', [randomUUID(), room, viewer]);
      await q(`INSERT INTO wiki_pages(id,org_id,scope,space_id,user_id,type,title,slug,content,created_via)
        VALUES($1,$2,$3,$4,NULL,'fact',$5,$6,'Wiki source','manual')`,
      [pageId, orgId, transition === 'revoked' ? 'space' : 'org', transition === 'revoked' ? room : null, canary, slug]);
      const { rows: [notice] } = await q(`INSERT INTO notifications(id,org_id,user_id,type,title,body,link,metadata)
        VALUES($1,$2,$3,'wiki_update',$4,$4,$5,$6) RETURNING *`,
      [noticeId, orgId, viewer, canary, `/knowledge?slug=${slug}`, JSON.stringify(format === 'metadata' ? { wiki_page_id: pageId } : {})]);
      const { syncNotificationToAttention } = await import('../src/lib/attention.js');
      await syncNotificationToAttention(notice, { deliver: false });
      const { humanInboxList, humanAttentionList } = await import('../src/lib/mcp-tools/human.js');
      const { emitVisibleNotification } = await import('../src/lib/notification-delivery.js');
      const { setupSocket } = await import('../src/socket.js');
      const io = setupSocket(createServer());
      const emitted: string[] = [];
      const stub = mock.method(io, 'to', () => ({ emit: (_event: string, value: unknown) => emitted.push(JSON.stringify(value)) }) as any);
      try {
        const beforeCount = (await json(viewer, '/api/notifications')).unread_count;
        for (const visible of [true, false]) {
          if (!visible) {
            if (transition === 'narrowed') await q("UPDATE wiki_pages SET scope='user',user_id=$2 WHERE id=$1", [pageId, people.owner]);
            if (transition === 'deleted') await q('UPDATE wiki_pages SET is_deleted=true WHERE id=$1', [pageId]);
            if (transition === 'revoked') await q('DELETE FROM space_members WHERE space_id=$1 AND user_id=$2', [room, viewer]);
          }
          const wiki = await call(viewer, 'GET', `/api/wiki/${slug}`);
          assert.equal(wiki.status, visible ? 200 : 404, 'source GET controls visibility');
          for (const path of ['/api/notifications', '/api/inbox?include_read=1&kind=wiki_update', '/api/attention?limit=100']) {
            const body = await json(viewer, path);
            assert.equal(JSON.stringify(body).includes(canary), visible, path);
            if (path === '/api/notifications') assert.equal(body.unread_count, beforeCount - (visible ? 0 : 1), 'unread count rechecks source');
          }
          for (const result of [await humanInboxList({ unread_only: false }, context(viewer)), await humanAttentionList({ lane: 'all' }, context(viewer))]) {
            assert.notEqual(result.isError, true, JSON.stringify(result));
            assert.equal(JSON.stringify(result).includes(canary), visible, 'MCP does not expose stale wiki text');
          }
          emitted.length = 0;
          assert.equal(await emitVisibleNotification(notice), visible, 'socket delivery reloads source authorization');
          assert.equal(emitted.join('').includes(canary), visible, 'socket payload');
        }
        assert.equal((await call(viewer, 'PATCH', `/api/notifications/${noticeId}/read`)).status, 404, 'hidden notification cannot be acknowledged');
        await call(viewer, 'POST', '/api/notifications/read-all');
        assert.equal((await q('SELECT is_read FROM notifications WHERE id=$1', [noticeId])).rows[0].is_read, false, 'bulk acknowledgement also leaves hidden rows untouched');
      } finally {
        stub.mock.restore();
        await new Promise<void>(resolve => io.close(() => resolve()));
        await q('INSERT INTO space_members(id,space_id,user_id) VALUES($1,$2,$3) ON CONFLICT DO NOTHING', [randomUUID(), room, viewer]);
      }
    });
  }
}
