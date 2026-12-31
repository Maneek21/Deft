import { after, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { Hono } from 'hono';
import pg from 'pg';
import { dashboardRoutes } from '../src/routes/dashboard.js';
import { spaceRoutes } from '../src/routes/spaces.js';
import { calendarRoutes } from '../src/routes/calendar.js';
import { managerRoutes } from '../src/routes/manager.js';
import { generateManagerPulse } from '../src/services/manager-pulse.js';
import { DEFTY_EMAIL } from '../src/lib/defty-identity.js';
import { env } from '../src/lib/env.js';
import { closeDb } from '../src/lib/db.js';

after(closeDb);

const DATABASE_URL = process.env.DATABASE_URL || 'postgres://postgres:postgres@localhost:5432/deft';

const uid = (prefix: string) => `${prefix}-${crypto.randomUUID().slice(0, 8)}`;

type AuthUser = { id: string; org_id: string; email: string; role: string };

function mountApp(user: AuthUser) {
  const app = new Hono();
  app.use('*', async (c, next) => {
    c.set('user' as never, user as never);
    await next();
  });
  app.route('/api/dashboard', dashboardRoutes);
  app.route('/api/spaces', spaceRoutes);
  app.route('/api/calendar', calendarRoutes);
  app.route('/api/manager', managerRoutes);
  return app;
}

async function withPg<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
  const c = new pg.Client({ connectionString: DATABASE_URL });
  await c.connect();
  try {
    return await fn(c);
  } finally {
    await c.end();
  }
}

describe('PR 2 dashboard truth API contracts', () => {
  test('2f: dashboard unread count excludes thread replies and matches sidebar unread', async () => {
    await withPg(async (c) => {
      const orgId = uid('org-unread');
      const viewerId = uid('u-viewer');
      const senderId = uid('u-sender');
      const spaceMixed = uid('sp-mixed');
      const spaceThreadOnly = uid('sp-thread');
      const topMsgId = uid('msg-top');
      const reply1Id = uid('msg-r1');
      const reply2Id = uid('msg-r2');
      const readParentId = uid('msg-read-parent');
      const threadOnlyReplyId = uid('msg-thread-only');

      const t0 = new Date(Date.now() - 60_000);
      const t1 = new Date(Date.now() - 40_000);
      const t2 = new Date(Date.now() - 30_000);
      const t3 = new Date(Date.now() - 20_000);
      const t4 = new Date(Date.now() - 10_000);

      await c.query(`INSERT INTO orgs (id, name, slug) VALUES ($1, $2, $3)`, [orgId, 'Unread Org', orgId]);
      await c.query(
        `INSERT INTO users (id, email, name) VALUES ($1, $2, 'Viewer'), ($3, $4, 'Sender')`,
        [viewerId, `${viewerId}@test.local`, senderId, `${senderId}@test.local`],
      );
      await c.query(
        `INSERT INTO org_members (id, org_id, user_id, role, is_active) VALUES ($1, $2, $3, 'member', true), ($4, $2, $5, 'member', true)`,
        [uid('om'), orgId, viewerId, uid('om'), senderId],
      );
      await c.query(
        `INSERT INTO spaces (id, org_id, name, type, created_by) VALUES ($1, $2, 'general', 'public', $3), ($4, $2, 'threads-only', 'public', $3)`,
        [spaceMixed, orgId, viewerId, spaceThreadOnly],
      );
      // Viewer read spaceMixed at t0 (before topMsg), and read spaceThreadOnly at t2 (after readParent, before threadOnlyReply).
      await c.query(
        `INSERT INTO space_members (id, space_id, user_id, last_read_at) VALUES
          ($1, $2, $3, $4),
          ($5, $2, $6, $4),
          ($7, $8, $3, $9),
          ($10, $8, $6, $9)`,
        [uid('sm'), spaceMixed, viewerId, t0, uid('sm'), senderId, uid('sm'), spaceThreadOnly, t2, uid('sm')],
      );
      // spaceMixed: 1 top-level message + 2 thread replies after last_read_at
      await c.query(
        `INSERT INTO messages (id, org_id, space_id, user_id, content, parent_id, created_at) VALUES
          ($1, $2, $3, $4, 'Top level msg', NULL, $5),
          ($6, $2, $3, $4, 'Reply one', $1, $7),
          ($8, $2, $3, $4, 'Reply two', $1, $9)`,
        [topMsgId, orgId, spaceMixed, senderId, t1, reply1Id, t2, reply2Id, t3],
      );
      // spaceThreadOnly: parent read before t2, only a thread reply at t4
      await c.query(
        `INSERT INTO messages (id, org_id, space_id, user_id, content, parent_id, created_at) VALUES
          ($1, $2, $3, $4, 'Old parent', NULL, $5),
          ($6, $2, $3, $4, 'New reply only', $1, $7)`,
        [readParentId, orgId, spaceThreadOnly, senderId, t1, threadOnlyReplyId, t4],
      );

      try {
        const app = mountApp({ id: viewerId, org_id: orgId, email: `${viewerId}@test.local`, role: 'member' });
        const [dashRes, sidebarRes] = await Promise.all([
          app.request('/api/dashboard'),
          app.request('/api/spaces/unread'),
        ]);
        assert.equal(dashRes.status, 200);
        assert.equal(sidebarRes.status, 200);

        const dash = await dashRes.json() as { unread_spaces: Array<{ space_id: string; unread_count: number; last_message: string | null }> };
        const sidebar = await sidebarRes.json() as Array<{ space_id: string; unread: number }>;

        const sidebarMixed = sidebar.find((s) => s.space_id === spaceMixed);
        assert.equal(sidebarMixed?.unread, 1, 'sidebar counts only top-level unread message');

        const dashMixed = dash.unread_spaces.find((s) => s.space_id === spaceMixed);
        assert.ok(dashMixed, 'spaceMixed should appear in dashboard unread_spaces');
        assert.equal(dashMixed!.unread_count, 1, 'dashboard unread_count must exclude thread replies and match sidebar');
        assert.equal(dashMixed!.last_message, 'Top level msg', 'preview should show top-level message, not a thread reply');

        const dashThreadOnly = dash.unread_spaces.find((s) => s.space_id === spaceThreadOnly);
        assert.equal(dashThreadOnly, undefined, 'space with only unread thread replies must not appear in dashboard unread_spaces');
      } finally {
        await c.query(`DELETE FROM messages WHERE org_id = $1`, [orgId]);
        await c.query(`DELETE FROM space_members WHERE space_id IN ($1, $2)`, [spaceMixed, spaceThreadOnly]);
        await c.query(`DELETE FROM spaces WHERE org_id = $1`, [orgId]);
        await c.query(`DELETE FROM org_members WHERE org_id = $1`, [orgId]);
        await c.query(`DELETE FROM users WHERE id IN ($1, $2)`, [viewerId, senderId]);
        await c.query(`DELETE FROM orgs WHERE id = $1`, [orgId]);
      }
    });
  });

  test('2h: GET /api/calendar excludes tasks from soft-deleted and archived projects', async () => {
    await withPg(async (c) => {
      const orgId = uid('org-cal');
      const userId = uid('u-cal');
      const projActive = uid('proj-act');
      const projDeleted = uid('proj-del');
      const projArchived = uid('proj-arc');
      const taskActive = uid('t-act');
      const taskDeleted = uid('t-del');
      const taskArchived = uid('t-arc');

      const now = new Date();
      const due = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), 12, 0, 0));
      const from = new Date(due.getTime() - 2 * 86_400_000).toISOString();
      const to = new Date(due.getTime() + 2 * 86_400_000).toISOString();

      await c.query(`INSERT INTO orgs (id, name, slug) VALUES ($1, $2, $3)`, [orgId, 'Cal Org', orgId]);
      await c.query(`INSERT INTO users (id, email, name) VALUES ($1, $2, 'Cal User')`, [userId, `${userId}@test.local`]);
      await c.query(`INSERT INTO org_members (id, org_id, user_id, role, is_active) VALUES ($1, $2, $3, 'member', true)`, [uid('om'), orgId, userId]);
      await c.query(
        `INSERT INTO projects (id, org_id, name, prefix, is_deleted, is_archived) VALUES
          ($1, $2, 'Active Proj', 'ACT', false, false),
          ($3, $2, 'Deleted Proj', 'DEL', true, false),
          ($4, $2, 'Archived Proj', 'ARC', false, true)`,
        [projActive, orgId, projDeleted, projArchived],
      );
      await c.query(
        `INSERT INTO tasks (id, org_id, project_id, number, title, status, assignee_id, created_by, due_date, is_deleted) VALUES
          ($1, $2, $3, 1, 'Visible active task', 'todo', $4, $4, $5, false),
          ($6, $2, $7, 1, 'Hidden deleted project task', 'todo', $4, $4, $5, false),
          ($8, $2, $9, 1, 'Hidden archived project task', 'todo', $4, $4, $5, false)`,
        [taskActive, orgId, projActive, userId, due, taskDeleted, projDeleted, taskArchived, projArchived],
      );

      try {
        const app = mountApp({ id: userId, org_id: orgId, email: `${userId}@test.local`, role: 'member' });
        const res = await app.request(`/api/calendar?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`);
        assert.equal(res.status, 200);
        const data = await res.json() as { tasks: Array<{ id: string; title: string }> };
        const ids = data.tasks.map((t) => t.id);

        assert.ok(ids.includes(taskActive), 'active project task should appear on calendar');
        assert.ok(!ids.includes(taskDeleted), 'task in soft-deleted project must NOT appear on calendar');
        assert.ok(!ids.includes(taskArchived), 'task in archived project must NOT appear on calendar');
      } finally {
        await c.query(`DELETE FROM tasks WHERE org_id = $1`, [orgId]);
        await c.query(`DELETE FROM projects WHERE org_id = $1`, [orgId]);
        await c.query(`DELETE FROM org_members WHERE org_id = $1`, [orgId]);
        await c.query(`DELETE FROM users WHERE id = $1`, [userId]);
        await c.query(`DELETE FROM orgs WHERE id = $1`, [orgId]);
      }
    });
  });

  test('2c + 2i: team health excludes agents/Defty and 1:1 preps include real report_name', async () => {
    const originalKey = env.ANTHROPIC_API_KEY;
    env.ANTHROPIC_API_KEY = '';

    try {
      await withPg(async (c) => {
        const orgId = uid('org-team');
        const managerId = uid('u-mgr');
        const humanId = uid('u-human');
        const agentUserId = uid('u-agent');
        const agentEmpId = uid('emp-agent');
        const prepId = uid('prep-1');
        const snapId = uid('snap-1');

        await c.query(`INSERT INTO orgs (id, name, slug) VALUES ($1, $2, $3)`, [orgId, 'Team Org', orgId]);
        await c.query(
          `INSERT INTO users (id, email, name, kind, is_agent, password_hash, email_verified) VALUES
            ($1, $2, 'Manager Maya', 'human', false, 'hash', true),
            ($3, $4, 'Priya Nair', 'human', false, 'hash', true),
            ($5, $6, 'Ops Bot', 'agent', true, NULL, true)`,
          [managerId, `${managerId}@test.local`, humanId, `${humanId}@test.local`, agentUserId, `${agentUserId}@test.local`],
        );

        // Reuse or insert canonical Defty user
        let deftyUserId: string;
        const existingDefty = await c.query<{ id: string }>(`SELECT id FROM users WHERE email = $1 LIMIT 1`, [DEFTY_EMAIL]);
        let insertedDefty = false;
        if (existingDefty.rows[0]) {
          deftyUserId = existingDefty.rows[0].id;
        } else {
          deftyUserId = uid('u-defty');
          insertedDefty = true;
          await c.query(
            `INSERT INTO users (id, email, name, kind, is_agent) VALUES ($1, $2, 'Defty', 'agent', true)`,
            [deftyUserId, DEFTY_EMAIL],
          );
        }

        await c.query(
          `INSERT INTO org_members (id, org_id, user_id, role, is_active) VALUES
            ($1, $2, $3, 'admin', true),
            ($4, $2, $5, 'member', true),
            ($6, $2, $7, 'member', true),
            ($8, $2, $9, 'member', true)`,
          [uid('om'), orgId, managerId, uid('om'), humanId, uid('om'), agentUserId, uid('om'), deftyUserId],
        );
        await c.query(
          `INSERT INTO agent_employees (id, org_id, user_id, name, slug, role, system_prompt, is_active, is_deleted, created_by)
           VALUES ($1, $2, $3, 'Ops Bot', $4, 'custom', 'prompt', true, false, $5)`,
          [agentEmpId, orgId, agentUserId, uid('ops-bot'), managerId],
        );

        const teamData = {
          healthCards: [
            { userId: humanId, name: 'Priya Nair', status: 'green', insight: 'On track', activeTasks: 2, overdueTasks: 0, messageCount: 4, blockers: [] },
            { userId: agentUserId, name: 'Ops Bot', status: 'green', insight: 'Bot', activeTasks: 0, overdueTasks: 0, messageCount: 1, blockers: [] },
            { userId: deftyUserId, name: 'Defty', status: 'green', insight: 'System', activeTasks: 0, overdueTasks: 0, messageCount: 1, blockers: [] },
          ],
          actionItems: [
            { userId: humanId, name: 'Priya Nair', action: 'Check in', urgency: 'low' },
            { userId: agentUserId, name: 'Ops Bot', action: 'Bot item', urgency: 'low' },
          ],
          wins: ['Priya Nair shipped docs', 'Ops Bot posted update', 'Defty posted standup'],
          summary: 'Team summary',
        };

        await c.query(
          `INSERT INTO team_health_snapshots (id, org_id, snapshot_date, generated_by, team_data) VALUES ($1, $2, NOW(), $3, $4::jsonb)`,
          [snapId, orgId, managerId, JSON.stringify(teamData)],
        );
        await c.query(
          `INSERT INTO oneone_preps (id, org_id, manager_id, report_id, prep_content, status)
           VALUES ($1, $2, $3, $4, $5::jsonb, 'generated')`,
          [prepId, orgId, managerId, humanId, JSON.stringify({ summary: 'Good week', wins: ['Shipped API'] })],
        );

        try {
          const app = mountApp({ id: managerId, org_id: orgId, email: `${managerId}@test.local`, role: 'admin' });

          // 1. GET /api/manager/team-health excludes bots/Defty from stored snapshots and includes created_at
          const healthRes = await app.request('/api/manager/team-health');
          assert.equal(healthRes.status, 200);
          const healthBody = await healthRes.json() as {
            snapshot: { created_at: string; team_data: { healthCards: Array<{ userId: string; name: string }> } } | null;
          };
          assert.ok(healthBody.snapshot, 'snapshot should be returned');
          assert.ok(healthBody.snapshot!.created_at, 'snapshot should expose created_at');
          assert.deepEqual(
            healthBody.snapshot!.team_data.healthCards.map((card) => card.userId),
            [humanId],
            'team health must include only human members, excluding agent employees and Defty',
          );

          // 2. generateManagerPulse generates cards for humans only
          const generated = await generateManagerPulse(managerId, orgId);
          assert.deepEqual(
            generated.healthCards.map((card) => card.userId),
            [humanId],
            'generateManagerPulse must exclude agent employees and Defty',
          );

          // 3. GET /api/manager/oneone-preps includes report_name from users table
          const prepsRes = await app.request('/api/manager/oneone-preps');
          assert.equal(prepsRes.status, 200);
          const prepsBody = await prepsRes.json() as { preps: Array<{ id: string; report_name?: string }> };
          const found = prepsBody.preps.find((p) => p.id === prepId);
          assert.ok(found, 'seeded prep should be returned');
          assert.equal(found!.report_name, 'Priya Nair', '1:1 prep must return the report real name');
        } finally {
          await c.query(`DELETE FROM oneone_preps WHERE org_id = $1`, [orgId]);
          await c.query(`DELETE FROM team_health_snapshots WHERE org_id = $1`, [orgId]);
          await c.query(`DELETE FROM agent_employees WHERE org_id = $1`, [orgId]);
          await c.query(`DELETE FROM org_members WHERE org_id = $1`, [orgId]);
          await c.query(`DELETE FROM users WHERE id IN ($1, $2, $3)`, [managerId, humanId, agentUserId]);
          if (insertedDefty) {
            await c.query(`DELETE FROM users WHERE id = $1`, [deftyUserId]);
          }
          await c.query(`DELETE FROM orgs WHERE id = $1`, [orgId]);
        }
      });
    } finally {
      env.ANTHROPIC_API_KEY = originalKey;
    }
  });
});
