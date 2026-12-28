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

test('wiki references fail closed and stable page identity takes precedence over links', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const foreignOrg = randomUUID();
  const localId = randomUUID(), foreignId = randomUUID(), deletedId = randomUUID();
  const localSlug = `local-${randomUUID()}`, foreignSlug = `foreign-${randomUUID()}`, deletedSlug = `removed-${randomUUID()}`;
  await q('INSERT INTO orgs(id,name,slug) VALUES($1,$2,$3)', [foreignOrg, 'Foreign wiki fixture', `wiki-notice-${foreignOrg}`]);
  try {
    for (const [id, org, slug] of [[localId, orgId, localSlug], [foreignId, foreignOrg, foreignSlug], [deletedId, orgId, deletedSlug]]) {
      await q("INSERT INTO wiki_pages(id,org_id,scope,type,title,slug,content,created_via) VALUES($1,$2,'org','fact','Reference fixture',$3,'Source','manual')", [id, org, slug]);
    }
    await q('DELETE FROM wiki_pages WHERE id=$1 AND org_id=$2', [deletedId, orgId]);
    const link = `/knowledge?slug=${localSlug}`;
    const cases: Array<{ name: string; metadata: unknown; link: string | null; visible: boolean }> = [
      { name: 'valid legacy control', metadata: {}, link, visible: true },
      { name: 'valid stable id overrides malformed link', metadata: { wiki_page_id: localId }, link: '/bad', visible: true },
      { name: 'missing legacy slug', metadata: {}, link: `/knowledge?slug=absent-${randomUUID()}`, visible: false },
      { name: 'hard-deleted legacy slug', metadata: {}, link: `/knowledge?slug=${deletedSlug}`, visible: false },
      { name: 'missing stable id overrides readable link', metadata: { wiki_page_id: randomUUID() }, link, visible: false },
      { name: 'hard-deleted stable id overrides readable link', metadata: { wiki_page_id: deletedId }, link, visible: false },
      { name: 'foreign stable id overrides readable local link', metadata: { wiki_page_id: foreignId }, link, visible: false },
      { name: 'foreign legacy slug', metadata: {}, link: `/knowledge?slug=${foreignSlug}`, visible: false },
      { name: 'empty stable id cannot fall back', metadata: { wiki_page_id: '' }, link, visible: false },
      { name: 'object stable id cannot fall back', metadata: { wiki_page_id: { id: localId } }, link, visible: false },
      { name: 'numeric stable id cannot fall back', metadata: { wiki_page_id: 123 }, link, visible: false },
      { name: 'absent source', metadata: {}, link: null, visible: false },
      { name: 'null metadata without source', metadata: null, link: null, visible: false },
      { name: 'array metadata without source', metadata: [], link: null, visible: false },
      { name: 'legacy extra query', metadata: {}, link: `${link}&other=1`, visible: false },
      { name: 'legacy fragment', metadata: {}, link: `${link}#fragment`, visible: false },
      { name: 'legacy absolute URL', metadata: {}, link: `https://example.test${link}`, visible: false },
      { name: 'legacy encoded slug', metadata: {}, link: link.replace('local-', 'local%2D'), visible: false },
    ];
    const { syncNotificationToAttention } = await import('../src/lib/attention.js');
    const { humanInboxGet, humanInboxList, humanAttentionList } = await import('../src/lib/mcp-tools/human.js');
    const { emitVisibleNotification } = await import('../src/lib/notification-delivery.js');
    for (const fixture of cases) {
      await t.test(fixture.name, async () => {
        const id = randomUUID(), canary = `CANARY-REFERENCE-${id}`;
        const { rows: [notice] } = await q(`INSERT INTO notifications(id,org_id,user_id,type,title,body,link,metadata)
          VALUES($1,$2,$3,'wiki_update',$4,$4,$5,$6) RETURNING *`,
        [id, orgId, people.memberIn, canary, fixture.link, JSON.stringify(fixture.metadata)]);
        await syncNotificationToAttention(notice, { deliver: false });
        for (const path of ['/api/notifications', '/api/inbox?include_read=1&kind=wiki_update', '/api/attention?limit=100']) {
          assert.equal(JSON.stringify(await json(people.memberIn, path)).includes(canary), fixture.visible, path);
        }
        for (const result of [await humanInboxList({ unread_only: false, limit: 100 }, context(people.memberIn)), await humanAttentionList({ lane: 'all', limit: 100 }, context(people.memberIn))]) {
          assert.notEqual(result.isError, true, JSON.stringify(result));
          assert.equal(JSON.stringify(result).includes(canary), fixture.visible, 'MCP list');
        }
        const result = await humanInboxGet({ notification_id: id }, context(people.memberIn));
        assert.equal(result.isError === true, !fixture.visible, 'MCP single read');
        assert.equal(await emitVisibleNotification(notice), fixture.visible, 'delivery guard');
      });
    }
  } finally {
    await q('DELETE FROM wiki_pages WHERE org_id=$1', [foreignOrg]);
    await q('DELETE FROM orgs WHERE id=$1', [foreignOrg]);
    assert.equal((await q('SELECT id FROM orgs WHERE id=$1', [foreignOrg])).rowCount, 0);
  }
});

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
    await q("DELETE FROM job_queue WHERE org_id=$1 AND name='notification-attention-sync'", [orgId]);
    await q('DELETE FROM wiki_page_versions WHERE page_id IN (SELECT id FROM wiki_pages WHERE org_id=$1)', [orgId]);
    await q('DELETE FROM space_members WHERE space_id=$1', [room]);
    for (const table of ['attention_deliveries', 'attention_events', 'attention_items', 'wiki_citations', 'wiki_links', 'wiki_ops_log', 'wiki_pages', 'notifications', 'spaces', 'org_members']) {
      await q(`DELETE FROM ${table} WHERE org_id=$1`, [orgId]);
    }
    await q('DELETE FROM orgs WHERE id=$1', [orgId]);
    await q('DELETE FROM users WHERE id=ANY($1::text[])', [Object.values(people)]);
    for (const table of ['attention_deliveries', 'attention_events', 'attention_items', 'wiki_citations', 'wiki_links', 'wiki_ops_log', 'wiki_pages', 'notifications', 'spaces', 'org_members']) {
      assert.equal((await q(`SELECT id FROM ${table} WHERE org_id=$1`, [orgId])).rowCount, 0, `${table} fixtures cleaned`);
    }
    assert.equal((await q('SELECT id FROM orgs WHERE id=$1', [orgId])).rowCount, 0, 'org fixture cleaned');
    assert.equal((await q('SELECT id FROM users WHERE id=ANY($1::text[])', [Object.values(people)])).rowCount, 0, 'user fixtures cleaned');
  }
  await client?.end();
  await closeDb();
});

// Poll legacy asynchronous completion when proving red on master. The fixed
// route awaits its notifier; allow a quiet interval for the empty audience.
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
        for (const row of notices) {
          if (method === 'PATCH') assert.equal(row.body, 'Changed: text');
          assert.equal(row.metadata?.wiki_page_id, page.id, 'new notices retain canonical wiki identity');
          assert.equal(row.metadata?.delivery_policy?.channel, 'chat');
        }
      });
    }
  });
}

test('Knowledge notices respect room mute, mentions-only and personal chat preferences', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const actor = people.memberIn, reader = people.guestIn;
  const title = `Room settings ${randomUUID()}`;
  const membership = [room, reader];
  const prefs = (await q('SELECT notification_preferences FROM users WHERE id=$1', [reader])).rows[0].notification_preferences;
  try {
    await q('UPDATE space_members SET is_muted=true WHERE space_id=$1 AND user_id=$2', membership);
    const created = await call(actor, 'POST', '/api/wiki', { title, content: 'First', type: 'fact', scope: 'space', space_id: room });
    assert.equal(created.status, 201);
    const page = await created.json() as { id: string; slug: string };
    const notices = async () => (await q(`SELECT id FROM notifications WHERE org_id=$1 AND user_id=$2
      AND type='wiki_update' AND metadata->>'wiki_page_id'=$3`, [orgId, reader, page.id])).rowCount;
    assert.equal(await notices(), 0, 'muted');
    const edit = async (content: string) => {
      const changed = await call(actor, 'PATCH', `/api/wiki/${page.slug}`, { content });
      assert.equal(changed.status, 200);
    };
    await q("UPDATE space_members SET is_muted=false, notification_level='mentions' WHERE space_id=$1 AND user_id=$2", membership);
    await edit('Second');
    assert.equal(await notices(), 0, 'mentions only');
    await q("UPDATE space_members SET notification_level='all' WHERE space_id=$1 AND user_id=$2", membership);
    await q('UPDATE users SET notification_preferences=$2 WHERE id=$1', [reader, { channels: { chat: false } }]);
    await edit('Third');
    assert.equal(await notices(), 0, 'chat disabled');
    await q('UPDATE users SET notification_preferences=$2 WHERE id=$1', [reader, prefs]);
    await edit('Fourth');
    assert.equal(await notices(), 1, 'ordinary room updates enabled');
  } finally {
    await q("UPDATE space_members SET is_muted=false, notification_level='all' WHERE space_id=$1 AND user_id=$2", membership);
    await q('UPDATE users SET notification_preferences=$2 WHERE id=$1', [reader, prefs]);
  }
});

const context = (user: string) => ({ org_id: orgId, user_id: user, role: roles[user],
  scopes: ['read:workspace', 'write:workspace', 'read:wiki'], principal_kind: 'human' } as any);

for (const format of ['legacy-link', 'metadata'] as const) {
  for (const transition of ['narrowed', 'deleted', 'revoked', 'guest-revoked', 'guest-org-revoked'] as const) {
    test(`${format} wiki notification rechecks ${transition} access on every delivery/read surface`, async (t) => {
      if (unavailable) return t.skip(unavailable);
      const viewer = transition.startsWith('guest-') ? people.guestIn : people.memberIn;
      const spaceScoped = transition === 'revoked' || transition === 'guest-revoked';
      const pageId = randomUUID(), noticeId = randomUUID(), slug = `wiki-notice-${randomUUID()}`;
      const canary = `CANARY-WIKI-${noticeId}`;
      await q('INSERT INTO space_members(id,space_id,user_id) VALUES($1,$2,$3) ON CONFLICT DO NOTHING', [randomUUID(), room, viewer]);
      // A guest reads a company page only when it came out of one of their
      // rooms, so the guest's org page names the room it came from.
      await q(`INSERT INTO wiki_pages(id,org_id,scope,space_id,origin_space_id,user_id,type,title,slug,content,created_via)
        VALUES($1,$2,$3,$4,$5,NULL,'fact',$6,$7,'Wiki source','manual')`,
      [pageId, orgId, spaceScoped ? 'space' : 'org', spaceScoped ? room : null,
        transition === 'guest-org-revoked' ? room : null, canary, slug]);
      const { rows: [notice] } = await q(`INSERT INTO notifications(id,org_id,user_id,type,title,body,link,metadata)
        VALUES($1,$2,$3,'wiki_update',$4,$4,$5,$6) RETURNING *`,
      [noticeId, orgId, viewer, canary, `/knowledge?slug=${slug}`, JSON.stringify(format === 'metadata' ? { wiki_page_id: pageId } : {})]);
      const { syncNotificationToAttention } = await import('../src/lib/attention.js');
      await syncNotificationToAttention(notice, { deliver: false });
      const derived = (await q("SELECT source_type,source_id,kind FROM attention_items WHERE org_id=$1 AND metadata->>'legacy_notification_id'=$2", [orgId, noticeId])).rows;
      assert.equal(derived.length, 1);
      assert.deepEqual(derived[0], { source_type: 'wiki_page', source_id: format === 'metadata' ? pageId : noticeId, kind: 'wiki_update' });
      const { humanInboxList, humanInboxGet, humanAttentionList, humanAttentionDigest } = await import('../src/lib/mcp-tools/human.js');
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
            if (spaceScoped) await q('DELETE FROM space_members WHERE space_id=$1 AND user_id=$2', [room, viewer]);
            if (transition === 'guest-org-revoked') await q('UPDATE org_members SET is_active=false WHERE org_id=$1 AND user_id=$2', [orgId, viewer]);
          }
          const wiki = await call(viewer, 'GET', `/api/wiki/${slug}`);
          // The route harness injects auth directly; organization revocation is
          // checked at notification delivery even without real auth middleware.
          if (transition !== 'guest-org-revoked') assert.equal(wiki.status, visible ? 200 : 404, 'source GET controls visibility');
          for (const path of ['/api/notifications', '/api/inbox?include_read=1&kind=wiki_update', '/api/attention?limit=100']) {
            const body = await json(viewer, path);
            assert.equal(JSON.stringify(body).includes(canary), visible, path);
            if (path === '/api/notifications') {
              assert.equal(body.unread_count, body.notifications.filter((row: any) => !row.is_read).length, 'count equals the visible unread fixture set');
              if (transition.startsWith('guest-') && !visible) {
                // A guest may also lose earlier fixture notifications when
                // leaving the room or organization, so the drop can exceed one.
                assert.ok(body.unread_count < beforeCount, 'guest revocation reduces visible unread count');
                if (transition === 'guest-org-revoked') assert.equal(body.unread_count, 0);
              } else assert.equal(body.unread_count, beforeCount - (visible ? 0 : 1), 'unread count rechecks source');
            }
          }
          for (const result of [await humanInboxList({ unread_only: false }, context(viewer)), await humanAttentionList({ lane: 'all' }, context(viewer))]) {
            assert.notEqual(result.isError, true, JSON.stringify(result));
            assert.equal(JSON.stringify(result).includes(canary), visible, 'MCP does not expose stale wiki text');
          }
          const single = await humanInboxGet({ notification_id: noticeId }, context(viewer));
          assert.equal(single.isError === true, !visible, 'MCP inbox_get rechecks access');
          assert.equal(JSON.stringify(single).includes(canary), visible);
          // Digest is built from messages/tasks/events/approvals, not wiki
          // notifications. Neither visible nor stale wiki text belongs in it.
          const digest = await humanAttentionDigest({ include_recent: true }, context(viewer));
          assert.notEqual(digest.isError, true, JSON.stringify(digest));
          assert.equal(JSON.stringify(digest).includes(canary), false, 'digest excludes wiki notifications by construction');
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
        await q('UPDATE org_members SET is_active=true WHERE org_id=$1 AND user_id=$2', [orgId, viewer]);
      }
    });
  }
}
