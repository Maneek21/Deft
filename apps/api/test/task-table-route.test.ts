import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { after, before, test } from 'node:test';
import pg from 'pg';
import { Hono } from 'hono';

import { encodeTaskTableCursor } from '../src/lib/task-table-query.js';
import { queryCompactTasks } from '../src/lib/task-compact-query.js';
import { taskRoutes } from '../src/routes/tasks.js';

const DATABASE_URL = process.env.DATABASE_URL!;
const ORG_ID = crypto.randomUUID();
const OTHER_ORG_ID = crypto.randomUUID();
const USER_ID = crypto.randomUUID();
const OTHER_USER_ID = crypto.randomUUID();
const PROJECT_ID = crypto.randomUUID();
const OTHER_PROJECT_ID = crypto.randomUUID();

const app = new Hono();
app.use('*', async (c, next) => {
  c.set('user', { id: USER_ID, org_id: ORG_ID, email: 'table-route@test.local', name: 'Table Route User' });
  await next();
});
app.route('/api/tasks', taskRoutes);

async function withClient<T>(fn: (client: pg.Client) => Promise<T>) {
  const client = new pg.Client({ connectionString: DATABASE_URL });
  await client.connect();
  try { return await fn(client); } finally { await client.end(); }
}

before(async () => {
  await withClient(async (client) => {
    await client.query(
      `INSERT INTO orgs (id, name, slug) VALUES ($1, 'Table Route Org', $2), ($3, 'Other Table Org', $4)`,
      [ORG_ID, `table-${ORG_ID}`, OTHER_ORG_ID, `table-${OTHER_ORG_ID}`],
    );
    await client.query(
      `INSERT INTO users (id, email, name, email_verified) VALUES
       ($1, $2, 'Table User', true), ($3, $4, 'Other Table User', true)`,
      [USER_ID, `table-${USER_ID}@test.local`, OTHER_USER_ID, `table-${OTHER_USER_ID}@test.local`],
    );
    await client.query(
      `INSERT INTO org_members (id, org_id, user_id, role, is_active) VALUES
       ($1, $2, $3, 'owner', true), ($4, $5, $6, 'owner', true)`,
      [crypto.randomUUID(), ORG_ID, USER_ID, crypto.randomUUID(), OTHER_ORG_ID, OTHER_USER_ID],
    );
    await client.query(
      `INSERT INTO projects (id, org_id, name, prefix, lead_id, task_counter) VALUES
       ($1, $2, 'Table Project', 'TBL', $3, 6), ($4, $5, 'Other Project', 'OTH', $6, 1)`,
      [PROJECT_ID, ORG_ID, USER_ID, OTHER_PROJECT_ID, OTHER_ORG_ID, OTHER_USER_ID],
    );
    await client.query(
      `INSERT INTO tasks (id, org_id, project_id, number, title, status, priority, created_by, is_deleted)
       SELECT gen_random_uuid()::text, $1, $2, n, 'Table task ' || n,
         CASE WHEN n % 2 = 0 THEN 'todo'::task_status ELSE 'in_progress'::task_status END,
         CASE WHEN n % 3 = 0 THEN 'p0'::task_priority ELSE 'p2'::task_priority END,
         $3, false
       FROM generate_series(1, 6) n`,
      [ORG_ID, PROJECT_ID, USER_ID],
    );
    await client.query(
      `UPDATE tasks SET due_date = CASE number
        WHEN 1 THEN current_date - interval '1 day'
        WHEN 2 THEN current_date
        WHEN 3 THEN current_date + interval '1 day'
        WHEN 4 THEN current_date + interval '10 days'
        WHEN 6 THEN current_date - interval '2 days'
        ELSE NULL END
       WHERE project_id = $1`,
      [PROJECT_ID],
    );
  });
});

after(async () => {
  await withClient(async (client) => {
    await client.query(`DELETE FROM tasks WHERE project_id IN ($1, $2)`, [PROJECT_ID, OTHER_PROJECT_ID]);
    await client.query(`DELETE FROM projects WHERE id IN ($1, $2)`, [PROJECT_ID, OTHER_PROJECT_ID]);
    await client.query(`DELETE FROM org_members WHERE org_id IN ($1, $2)`, [ORG_ID, OTHER_ORG_ID]);
    await client.query(`DELETE FROM users WHERE id IN ($1, $2)`, [USER_ID, OTHER_USER_ID]);
    await client.query(`DELETE FROM orgs WHERE id IN ($1, $2)`, [ORG_ID, OTHER_ORG_ID]);
  });
});

test('table route paginates deterministically without duplicate or skipped tasks', async () => {
  const first = await app.request(`/api/tasks/table?project_id=${PROJECT_ID}&sort=number:desc:last&page_size=2`);
  assert.equal(first.status, 200);
  const firstBody = await first.json() as { data: Array<{ id: string; number: number }>; total: number; next_cursor: string };
  assert.equal(firstBody.total, 6);
  assert.deepEqual(firstBody.data.map((task) => task.number), [6, 5]);

  const second = await app.request(`/api/tasks/table?project_id=${PROJECT_ID}&sort=number:desc:last&page_size=2&cursor=${encodeURIComponent(firstBody.next_cursor)}`);
  assert.equal(second.status, 200);
  const secondBody = await second.json() as { data: Array<{ id: string; number: number }> };
  assert.deepEqual(secondBody.data.map((task) => task.number), [4, 3]);
  assert.equal(new Set([...firstBody.data, ...secondBody.data].map((task) => task.id)).size, 4);
});

test('table cursor is rejected when the query order changes', async () => {
  const first = await app.request(`/api/tasks/table?project_id=${PROJECT_ID}&sort=number:desc:last&page_size=2`);
  const body = await first.json() as { next_cursor: string };
  const changed = await app.request(`/api/tasks/table?project_id=${PROJECT_ID}&sort=title:asc:last&page_size=2&cursor=${encodeURIComponent(body.next_cursor)}`);
  assert.equal(changed.status, 400);
});

test('table route keeps database-computed due-date groups stable across pages', async () => {
  const first = await app.request(`/api/tasks/table?project_id=${PROJECT_ID}&group=due_date:asc&page_size=3`);
  const firstBody = await first.json() as { data: Array<{ id: string; number: number }>; next_cursor: string };
  assert.deepEqual(firstBody.data.map((task) => task.number), [6, 1, 2]);

  const second = await app.request(`/api/tasks/table?project_id=${PROJECT_ID}&group=due_date:asc&page_size=3&cursor=${encodeURIComponent(firstBody.next_cursor)}`);
  const secondBody = await second.json() as { data: Array<{ id: string; number: number }> };
  assert.deepEqual(secondBody.data.map((task) => task.number), [3, 4, 5]);
  assert.equal(new Set([...firstBody.data, ...secondBody.data].map((task) => task.id)).size, 6);
});

test('table route rejects a project outside the active organization', async () => {
  const response = await app.request(`/api/tasks/table?project_id=${OTHER_PROJECT_ID}`);
  assert.equal(response.status, 404);
});

test('table route paginates size-ordered estimations in both directions with nulls, ties, legacy values, and multi-key sorts', async () => {
  const estProjectId = crypto.randomUUID();
  const fixtures: Array<{ number: number; title: string; estimation: string | null }> = [
    { number: 1, title: 'T-xs', estimation: 'xs' },
    { number: 2, title: 'T-s', estimation: 's' },
    { number: 3, title: 'T-m-upper', estimation: 'M' },
    { number: 4, title: 'T-m-lower', estimation: 'm' },
    { number: 5, title: 'T-l', estimation: 'l' },
    { number: 6, title: 'T-xl', estimation: 'XL' },
    { number: 7, title: 'T-2', estimation: '2' },
    { number: 8, title: 'T-02', estimation: '02' },
    { number: 9, title: 'T-alpha', estimation: 'alpha' },
    { number: 10, title: 'T-beta', estimation: 'Beta' },
    { number: 11, title: 'T-none-1', estimation: null },
    { number: 12, title: 'T-none-2', estimation: null },
  ];
  await withClient(async (client) => {
    await client.query(
      `INSERT INTO projects (id, org_id, name, prefix, lead_id, task_counter) VALUES ($1, $2, 'Size Project', 'SIZ', $3, $4)`,
      [estProjectId, ORG_ID, USER_ID, fixtures.length],
    );
    for (const item of fixtures) {
      await client.query(
        `INSERT INTO tasks (id, org_id, project_id, number, title, status, priority, estimation, created_by, is_deleted)
         VALUES ($1, $2, $3, $4, $5, 'todo', 'p2', $6, $7, false)`,
        [crypto.randomUUID(), ORG_ID, estProjectId, item.number, item.title, item.estimation, USER_ID],
      );
    }
  });
  const paginate = async (sort: string, pageSize = 3) => {
    const rows: Array<{ id: string; number: number; title: string; estimation: string | null }> = [];
    let cursor: string | null = null;
    let pages = 0;
    for (let step = 0; step < 20; step += 1) {
      const qs = cursor ? `&cursor=${encodeURIComponent(cursor)}` : '';
      const res = await app.request(`/api/tasks/table?project_id=${estProjectId}&sort=${encodeURIComponent(sort)}&page_size=${pageSize}${qs}`);
      assert.equal(res.status, 200, `${sort} page ${step + 1}`);
      const body = await res.json() as {
        data: Array<{ id: string; number: number; title: string; estimation: string | null }>;
        total: number;
        next_cursor: string | null;
      };
      assert.equal(body.total, fixtures.length);
      rows.push(...body.data);
      pages += 1;
      cursor = body.next_cursor;
      if (!cursor) break;
    }
    assert.equal(cursor, null, `${sort} finished`);
    assert.ok(pages >= 4, `${sort} spans multiple pages`);
    assert.equal(new Set(rows.map((r) => r.id)).size, fixtures.length, `${sort} visits every task once`);
    return rows;
  };
  try {
    const ascKnownThenOther = ['xs', 's', 'm', 'm', 'l', 'xl', '02', '2', 'alpha', 'beta'];
    const descKnownThenOther = ['xl', 'l', 'm', 'm', 's', 'xs', 'beta', 'alpha', '2', '02'];
    const norm = (rows: Array<{ estimation: string | null }>) => rows.map((r) => (r.estimation ? r.estimation.toLowerCase() : null));

    assert.deepEqual(norm(await paginate('estimation:asc:last')), [...ascKnownThenOther, null, null], 'asc:last');
    assert.deepEqual(norm(await paginate('estimation:desc:last')), [...descKnownThenOther, null, null], 'desc:last');
    assert.deepEqual(norm(await paginate('estimation:asc:first')), [null, null, ...ascKnownThenOther], 'asc:first');
    assert.deepEqual(norm(await paginate('estimation:desc:first')), [null, null, ...descKnownThenOther], 'desc:first');

    for (const direction of ['asc', 'desc'] as const) {
      const compact = await queryCompactTasks({
        project_id: estProjectId, sort: { field: 'estimation', direction },
      }, { orgId: ORG_ID, userId: USER_ID });
      const table = await paginate('estimation:' + direction + ':last');
      assert.deepEqual(compact.map((row) => row.id), table.map((row) => row.id), 'compact size order ' + direction);
    }
    // Equal sizes use the next sort field across page boundaries.
    const repeated = await paginate('estimation:asc:last,estimation:desc:last', 1);
    assert.deepEqual(norm(repeated), [...ascKnownThenOther, null, null], 'a repeated field cannot change its own ties');
    const multiDesc = await paginate('estimation:desc:last,number:asc:last', 2);
    assert.deepEqual(
      multiDesc.map((r) => r.title),
      ['T-xl', 'T-l', 'T-m-upper', 'T-m-lower', 'T-s', 'T-xs', 'T-beta', 'T-alpha', 'T-2', 'T-02', 'T-none-1', 'T-none-2'],
      'multi-key desc:last,number:asc:last preserves stable tie order',
    );
    const multiAsc = await paginate('estimation:asc:first,number:desc:last', 2);
    assert.deepEqual(
      multiAsc.map((r) => r.title),
      ['T-none-2', 'T-none-1', 'T-xs', 'T-s', 'T-m-lower', 'T-m-upper', 'T-l', 'T-xl', 'T-02', 'T-2', 'T-alpha', 'T-beta'],
      'multi-key asc:first,number:desc:last preserves stable tie order',
    );
    const multiTitle = await paginate('estimation:asc:last,title:asc:last', 2);
    assert.deepEqual(
      multiTitle.map((r) => r.title),
      ['T-xs', 'T-s', 'T-m-lower', 'T-m-upper', 'T-l', 'T-xl', 'T-02', 'T-2', 'T-alpha', 'T-beta', 'T-none-1', 'T-none-2'],
      'multi-key estimation + title paginates cleanly across mixed text collations',
    );
  } finally {
    await withClient(async (client) => {
      await client.query(`DELETE FROM tasks WHERE project_id = $1`, [estProjectId]);
      await client.query(`DELETE FROM projects WHERE id = $1`, [estProjectId]);
    });
  }
});

test('pre-change estimation cursor returns INVALID_CURSOR while other sort cursors remain valid', async () => {
  const sig = (keys: Array<{ field: string; direction: string; nulls: string }>, extra: Record<string, unknown> = {}) => JSON.stringify({
    projectId: PROJECT_ID,
    mine: false,
    personId: null,
    assigneeIds: [],
    priorities: [],
    statuses: [],
    labelIds: [],
    due: null,
    dateFrom: null,
    dateTo: null,
    keys,
    days: null,
    ...extra,
  });

  const estKeys = [{ field: 'estimation', direction: 'asc', nulls: 'last' }, { field: 'id', direction: 'asc', nulls: 'last' }];
  for (const staleCursor of [
    encodeTaskTableCursor(sig(estKeys), [null, '00000000-0000-0000-0000-000000000000']),
    encodeTaskTableCursor(sig(estKeys, { estimationText: true }), ['m', '00000000-0000-0000-0000-000000000000']),
  ]) {
    const estRes = await app.request(`/api/tasks/table?project_id=${PROJECT_ID}&sort=estimation:asc:last&page_size=2&cursor=${encodeURIComponent(staleCursor)}`);
    assert.equal(estRes.status, 400);
    assert.equal(((await estRes.json()) as { code: string }).code, 'INVALID_CURSOR');
  }

  const numCursor = encodeTaskTableCursor(
    sig([{ field: 'number', direction: 'desc', nulls: 'last' }, { field: 'id', direction: 'asc', nulls: 'last' }]),
    [5, 'zzzzzzzz-zzzz-zzzz-zzzz-zzzzzzzzzzzz'],
  );
  const numRes = await app.request(`/api/tasks/table?project_id=${PROJECT_ID}&sort=number:desc:last&page_size=2&cursor=${encodeURIComponent(numCursor)}`);
  assert.equal(numRes.status, 200);
  const numBody = await numRes.json() as { data: Array<{ number: number }> };
  assert.deepEqual(numBody.data.map((task) => task.number), [4, 3]);
});

test('table route paginates 250 identical microsecond timestamps across updated_at, start_date, and due_date without repeats or skips', async () => {
  const tsProjectId = crypto.randomUUID();
  const count = 250;
  const sameTs = '2026-06-15 10:20:30.123456';
  await withClient(async (client) => {
    await client.query(
      `INSERT INTO projects (id, org_id, name, prefix, lead_id, task_counter) VALUES ($1, $2, 'Micro Project', 'MIC', $3, $4)`,
      [tsProjectId, ORG_ID, USER_ID, count],
    );
    await client.query(
      `INSERT INTO tasks (id, org_id, project_id, number, title, status, priority, start_date, due_date, updated_at, created_by, is_deleted)
       SELECT gen_random_uuid()::text, $1, $2, n, 'Micro ' || n, 'todo'::task_status, 'p2'::task_priority,
         $4::timestamp, $4::timestamp, $4::timestamp, $3, false
       FROM generate_series(1, $5) n`,
      [ORG_ID, tsProjectId, USER_ID, sameTs, count],
    );
  });
  try {
    const expectedIds = await withClient(async (client) =>
      (await client.query(`SELECT id FROM tasks WHERE project_id = $1 ORDER BY id ASC`, [tsProjectId])).rows.map((r) => r.id as string),
    );
    for (const field of ['updated_at', 'start_date', 'due_date'] as const) {
      for (const direction of ['asc', 'desc'] as const) {
        const sort = `${field}:${direction}:last`;
        const seen: string[] = [];
        let cursor: string | null = null;
        let pages = 0;
        for (let step = 0; step < 10; step += 1) {
          const qs = cursor ? `&cursor=${encodeURIComponent(cursor)}` : '';
          const res = await app.request(`/api/tasks/table?project_id=${tsProjectId}&sort=${encodeURIComponent(sort)}&page_size=50${qs}`);
          assert.equal(res.status, 200, `${sort} page ${step + 1}`);
          const body = await res.json() as {
            data: Array<Record<string, unknown> & { id: string }>;
            total: number;
            next_cursor: string | null;
          };
          assert.equal(body.total, count);
          for (const row of body.data) {
            assert.equal('timestamp_cursor_values' in row, false, `${sort} strips internal timestamp cursor key`);
            assert.equal(typeof row[field], 'string', `${sort} preserves response timestamp field ${field}`);
          }
          seen.push(...body.data.map((r) => r.id));
          pages += 1;
          cursor = body.next_cursor;
          if (!cursor) break;
        }
        assert.equal(cursor, null, `${sort} finished cleanly`);
        assert.equal(pages, 5, `${sort} spans 5 pages of 50`);
        assert.equal(seen.length, count, `${sort} returned all ${count} tasks`);
        assert.equal(new Set(seen).size, count, `${sort} has no duplicate tasks`);
        assert.deepEqual(seen, expectedIds, `${sort} matches tie-break id order`);
      }
    }
  } finally {
    await withClient(async (client) => {
      await client.query(`DELETE FROM tasks WHERE project_id = $1`, [tsProjectId]);
      await client.query(`DELETE FROM projects WHERE id = $1`, [tsProjectId]);
    });
  }
});

test('table route paginates timestamps one microsecond apart with nulls and mixed due_date group + secondary sort', async () => {
  const usProjectId = crypto.randomUUID();
  const rows: Array<{
    number: number;
    title: string;
    start: string | null;
    due: string | null;
    updated: string;
  }> = [
    { number: 1, title: 'U-1', start: '2026-06-15 10:20:30.123455', due: '2026-06-15 10:20:30.123455', updated: '2026-06-15 10:20:30.123455' },
    { number: 2, title: 'U-2a', start: '2026-06-15 10:20:30.123456', due: '2026-06-15 10:20:30.123456', updated: '2026-06-15 10:20:30.123456' },
    { number: 3, title: 'U-2b', start: '2026-06-15 10:20:30.123456', due: '2026-06-15 10:20:30.123456', updated: '2026-06-15 10:20:30.123456' },
    { number: 4, title: 'U-3', start: '2026-06-15 10:20:30.123457', due: '2026-06-15 10:20:30.123457', updated: '2026-06-15 10:20:30.123457' },
    { number: 5, title: 'U-4', start: '2026-06-15 10:20:30.123458', due: '2026-06-15 10:20:30.123458', updated: '2026-06-15 10:20:30.123458' },
    { number: 6, title: 'U-null-1', start: null, due: null, updated: '2026-06-15 10:20:30.123459' },
    { number: 7, title: 'U-null-2', start: null, due: null, updated: '2026-06-15 10:20:30.123459' },
  ];
  await withClient(async (client) => {
    await client.query(
      `INSERT INTO projects (id, org_id, name, prefix, lead_id, task_counter) VALUES ($1, $2, 'OneUs Project', 'OUS', $3, $4)`,
      [usProjectId, ORG_ID, USER_ID, rows.length],
    );
    for (const r of rows) {
      await client.query(
        `INSERT INTO tasks (id, org_id, project_id, number, title, status, priority, start_date, due_date, updated_at, created_by, is_deleted)
         VALUES ($1, $2, $3, $4, $5, 'todo', 'p2', $6::timestamp, $7::timestamp, $8::timestamp, $9, false)`,
        [crypto.randomUUID(), ORG_ID, usProjectId, r.number, r.title, r.start, r.due, r.updated, USER_ID],
      );
    }
  });
  const paginate = async (queryStr: string, pageSize = 2) => {
    const out: Array<{ id: string; number: number; title: string }> = [];
    let cursor: string | null = null;
    for (let step = 0; step < 15; step += 1) {
      const qs = cursor ? `&cursor=${encodeURIComponent(cursor)}` : '';
      const res = await app.request(`/api/tasks/table?project_id=${usProjectId}&${queryStr}&page_size=${pageSize}${qs}`);
      assert.equal(res.status, 200, `${queryStr} page ${step + 1}`);
      const body = await res.json() as {
        data: Array<{ id: string; number: number; title: string }>;
        total: number;
        next_cursor: string | null;
      };
      assert.equal(body.total, rows.length);
      out.push(...body.data);
      cursor = body.next_cursor;
      if (!cursor) break;
    }
    assert.equal(cursor, null, `${queryStr} finished`);
    assert.equal(out.length, rows.length, `${queryStr} visits all rows`);
    assert.equal(new Set(out.map((r) => r.id)).size, rows.length, `${queryStr} has no repeats`);
    return out;
  };
  try {
    // start_date and due_date: 1 us apart + ties + nulls first/last in both directions.
    for (const field of ['start_date', 'due_date'] as const) {
      assert.deepEqual(
        (await paginate(`sort=${encodeURIComponent(`${field}:asc:last,number:asc:last`)}`)).map((r) => r.title),
        ['U-1', 'U-2a', 'U-2b', 'U-3', 'U-4', 'U-null-1', 'U-null-2'],
        `${field} asc:last`,
      );
      assert.deepEqual(
        (await paginate(`sort=${encodeURIComponent(`${field}:desc:last,number:asc:last`)}`)).map((r) => r.title),
        ['U-4', 'U-3', 'U-2a', 'U-2b', 'U-1', 'U-null-1', 'U-null-2'],
        `${field} desc:last`,
      );
      assert.deepEqual(
        (await paginate(`sort=${encodeURIComponent(`${field}:asc:first,number:desc:last`)}`)).map((r) => r.title),
        ['U-null-2', 'U-null-1', 'U-1', 'U-2b', 'U-2a', 'U-3', 'U-4'],
        `${field} asc:first`,
      );
      assert.deepEqual(
        (await paginate(`sort=${encodeURIComponent(`${field}:desc:first,number:asc:last`)}`)).map((r) => r.title),
        ['U-null-1', 'U-null-2', 'U-4', 'U-3', 'U-2a', 'U-2b', 'U-1'],
        `${field} desc:first`,
      );
    }

    // updated_at: 1 us apart + ties in both directions.
    assert.deepEqual(
      (await paginate(`sort=${encodeURIComponent('updated_at:asc:last,number:asc:last')}`)).map((r) => r.title),
      ['U-1', 'U-2a', 'U-2b', 'U-3', 'U-4', 'U-null-1', 'U-null-2'],
      'updated_at asc:last',
    );
    assert.deepEqual(
      (await paginate(`sort=${encodeURIComponent('updated_at:desc:last,number:asc:last')}`)).map((r) => r.title),
      ['U-null-1', 'U-null-2', 'U-4', 'U-3', 'U-2a', 'U-2b', 'U-1'],
      'updated_at desc:last',
    );

    // Mixed group (due_date bucket) + secondary timestamp sort (updated_at:desc:last,number:asc:last).
    // Dated rows (all in same bucket) come before null due_date bucket; within each bucket, updated_at desc breaks by number asc.
    const mixed = await paginate(`group=due_date:asc&sort=${encodeURIComponent('updated_at:desc:last,number:asc:last')}`, 2);
    assert.deepEqual(
      mixed.map((r) => r.title),
      ['U-4', 'U-3', 'U-2a', 'U-2b', 'U-1', 'U-null-1', 'U-null-2'],
      'mixed due_date group + updated_at desc secondary sort',
    );
  } finally {
    await withClient(async (client) => {
      await client.query(`DELETE FROM tasks WHERE project_id = $1`, [usProjectId]);
      await client.query(`DELETE FROM projects WHERE id = $1`, [usProjectId]);
    });
  }
});

test('pre-change timestamp cursors return INVALID_CURSOR while unaffected group, size, and number cursors stay valid', async () => {
  const sig = (
    keys: Array<{ field: string; direction: string; nulls: string; group?: boolean }>,
    days: unknown = null,
    extra: Record<string, unknown> = {},
  ) => JSON.stringify({
    projectId: PROJECT_ID,
    mine: false,
    personId: null,
    assigneeIds: [],
    priorities: [],
    statuses: [],
    labelIds: [],
    due: null,
    dateFrom: null,
    dateTo: null,
    keys,
    days,
    ...extra,
  });

  // Old timestamp cursors (without microsecond cursor precision marker) cleanly restart with INVALID_CURSOR.
  for (const field of ['updated_at', 'start_date', 'due_date'] as const) {
    const oldTsCursor = encodeTaskTableCursor(
      sig([{ field, direction: 'desc', nulls: 'last' }, { field: 'id', direction: 'asc', nulls: 'last' }]),
      ['2026-06-15T10:20:30.123Z', '00000000-0000-0000-0000-000000000000'],
    );
    const res = await app.request(`/api/tasks/table?project_id=${PROJECT_ID}&sort=${field}:desc:last&page_size=2&cursor=${encodeURIComponent(oldTsCursor)}`);
    assert.equal(res.status, 400, `old ${field} cursor rejected`);
    assert.equal(((await res.json()) as { code: string }).code, 'INVALID_CURSOR');
  }

  // Malformed timestamp value with current signature also returns clean 400 INVALID_CURSOR.
  const updatedSignature = sig(
    [{ field: 'updated_at', direction: 'desc', nulls: 'last' }, { field: 'id', direction: 'asc', nulls: 'last' }],
    null,
    { timestampCursorPrecision: 'us' },
  );
  const badTsCursor = encodeTaskTableCursor(
    updatedSignature,
    ['2026-02-31T10:20:30.123456', '00000000-0000-0000-0000-000000000000'],
  );
  const badTsRes = await app.request(`/api/tasks/table?project_id=${PROJECT_ID}&sort=updated_at:desc:last&page_size=2&cursor=${encodeURIComponent(badTsCursor)}`);
  assert.equal(badTsRes.status, 400, 'invalid calendar timestamp cursor rejected cleanly');
  assert.equal(((await badTsRes.json()) as { code: string }).code, 'INVALID_CURSOR');

  const earlyDate = encodeTaskTableCursor(
    updatedSignature,
    ['0096-02-29T10:20:30.123456', '00000000-0000-0000-0000-000000000000'],
  );
  const earlyRes = await app.request(`/api/tasks/table?project_id=${PROJECT_ID}&sort=updated_at:desc:last&page_size=2&cursor=${encodeURIComponent(earlyDate)}`);
  assert.equal(earlyRes.status, 200, 'valid leap day in a year below 100');

  // Unaffected size cursor (with estimationOrder: 'size_v1') remains valid.
  const sizeCursor = encodeTaskTableCursor(
    sig(
      [{ field: 'estimation', direction: 'asc', nulls: 'last' }, { field: 'id', direction: 'asc', nulls: 'last' }],
      null,
      { estimationOrder: 'size_v1' },
    ),
    ['0:00', '00000000-0000-0000-0000-000000000000'],
  );
  const sizeRes = await app.request(`/api/tasks/table?project_id=${PROJECT_ID}&sort=estimation:asc:last&page_size=2&cursor=${encodeURIComponent(sizeCursor)}`);
  assert.equal(sizeRes.status, 200, 'existing size cursor remains valid');

  // Unaffected grouped due_date cursor (uses bucket, not timestamp) keeps its exact prior signature and stays valid.
  const groupFirst = await app.request(`/api/tasks/table?project_id=${PROJECT_ID}&group=due_date:asc&tz=UTC&page_size=3`);
  assert.equal(groupFirst.status, 200);
  const groupFirstBody = await groupFirst.json() as { next_cursor: string };
  const decodedGroup = JSON.parse(Buffer.from(groupFirstBody.next_cursor, 'base64url').toString('utf8')) as {
    signature: string;
    values: Array<string | number | null>;
  };
  const parsedGroupSig = JSON.parse(decodedGroup.signature) as Record<string, unknown>;
  assert.equal('timestampCursorPrecision' in parsedGroupSig, false, 'grouped due_date alone does not change signature');
  const legacyGroupCursor = encodeTaskTableCursor(
    sig(
      [
        { field: 'due_date', direction: 'asc', nulls: 'last', group: true },
        { field: 'number', direction: 'desc', nulls: 'last' },
        { field: 'id', direction: 'asc', nulls: 'last' },
      ],
      parsedGroupSig.days,
    ),
    decodedGroup.values,
  );
  const groupRes = await app.request(`/api/tasks/table?project_id=${PROJECT_ID}&group=due_date:asc&tz=UTC&page_size=3&cursor=${encodeURIComponent(legacyGroupCursor)}`);
  assert.equal(groupRes.status, 200, 'grouped due_date cursor keeps prior signature');
});
