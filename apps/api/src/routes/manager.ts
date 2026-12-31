// Routes: Manager tools — 1:1 prep, team health, manager settings
import { Hono } from 'hono';
import { z } from 'zod';
import { DrizzleQueryError, eq, and, desc, sql } from 'drizzle-orm';
import { db } from '../lib/db.js';
import {
  oneonePreps,
  managerSettings,
  teamHealthSnapshots,
  users,
  orgMembers,
} from '@deft/db/schema';
import { generateOneOnePrep } from '../services/oneone-prep.js';
import { DEFTY_EMAIL } from '../lib/ensure-defty-membership.js';
import { peopleViewer } from '../lib/people-visibility.js';
import { isManager } from '../middleware/privacy-guard.js';
import { teamCard } from '../lib/team-workload.js';
import { logRouteFailure } from '../lib/log-metadata.js';
import { postgresTextSchema } from '../lib/input-text.js';

export const managerRoutes = new Hono();

const updateOneOnePrepSchema = z.object({
  status: z.enum(['generated', 'reviewed', 'completed', 'archived']).optional(),
  notes: postgresTextSchema.max(20000).optional(),
});

function humanManagerMemberForOrg() {
  return sql`
    (
      ${users.kind} <> 'agent'
      AND ${users.is_agent} = false
      AND ${users.email} <> ${DEFTY_EMAIL}
      AND ${users.password_hash} IS NOT NULL
      AND ${users.email_verified} = true
    )
  `;
}

async function sanitizeTeamHealthSnapshot(snapshot: typeof teamHealthSnapshots.$inferSelect, orgId: string) {
  const teamData = (snapshot.team_data ?? {}) as any;
  const cards = Array.isArray(teamData.healthCards) ? teamData.healthCards : [];
  if (cards.length === 0) return snapshot;

  const visibleRows = await db
    .select({ id: users.id, name: users.name })
    .from(orgMembers)
    .innerJoin(users, eq(orgMembers.user_id, users.id))
    .where(and(
      eq(orgMembers.org_id, orgId),
      eq(orgMembers.is_active, true),
      humanManagerMemberForOrg(),
    ));
  const visibleIds = new Set(visibleRows.map((row) => row.id));
  const visibleNames = new Set(visibleRows.map((row) => row.name).filter(Boolean));

  const filteredCards = cards.filter((card: any) => visibleIds.has(card.userId));
  const hiddenNames = new Set(
    cards
      .filter((card: any) => !visibleIds.has(card.userId) && typeof card.name === 'string')
      .map((card: any) => card.name),
  );

  const wins = Array.isArray(teamData.wins)
    ? teamData.wins.filter((win: unknown) => {
        if (typeof win !== 'string') return false;
        for (const name of hiddenNames) {
          if (win.startsWith(`${name} `)) return false;
        }
        return [...visibleNames].some((name) => win.startsWith(`${name} `));
      })
    : [];
  const actionItems = Array.isArray(teamData.actionItems)
    ? teamData.actionItems.filter((item: any) => visibleIds.has(item.userId))
    : [];
  const green = filteredCards.filter((card: any) => card.status === 'green').length;
  const yellow = filteredCards.filter((card: any) => card.status === 'yellow').length;
  const red = filteredCards.filter((card: any) => card.status === 'red').length;

  return {
    ...snapshot,
    team_data: {
      ...teamData,
      healthCards: filteredCards,
      wins,
      actionItems,
      summary: `Filtered to ${filteredCards.length} active team member(s): ${green} green, ${yellow} yellow, ${red} red.`,
    },
  };
}

// POST /api/manager/oneone-prep — generate a 1:1 prep for a report
managerRoutes.post('/oneone-prep', async (c) => {
  try {
    const user = c.get('user');
    const body = await c.req.json<{ report_id?: unknown }>().catch(() => null);

    if (!body || typeof body !== 'object' || !body.report_id || typeof body.report_id !== 'string') {
      return c.json({ error: 'report_id is required', code: 'VALIDATION_ERROR' }, 400);
    }

    // Managers only (active owners and admins, read from org_members), with
    // the refusal Defty gives for the same request (lib/agent-context.ts prep_oneone).
    if (!(await isManager(user.id, user.org_id))) {
      return c.json({ error: 'Manager role required. Only org owners and admins can generate 1:1 preps.', code: 'FORBIDDEN' }, 403);
    }

    // The report must be an active member of this workspace (never a person
    // of another one), and a guest, who is no one's manager, gets the same
    // answer as for an unknown report (lib/people-visibility.ts).
    const viewer = await peopleViewer(user.org_id, user.id);
    const [report] = viewer.guest ? [] : await db.select({ id: orgMembers.user_id })
      .from(orgMembers)
      .where(and(eq(orgMembers.org_id, user.org_id), eq(orgMembers.user_id, body.report_id), eq(orgMembers.is_active, true)))
      .limit(1);
    if (!report) return c.json({ error: 'Member not found', code: 'NOT_FOUND' }, 404);

    const result = await generateOneOnePrep(user.id, body.report_id, user.org_id);
    return c.json(result);
  } catch (err) {
    console.error('Failed to generate 1:1 prep:');
    return c.json({ error: 'Failed to generate 1:1 prep', code: 'INTERNAL_ERROR' }, 500);
  }
});

// GET /api/manager/oneone-preps — list preps for current user as manager
managerRoutes.get('/oneone-preps', async (c) => {
  try {
    const user = c.get('user');
    if (!(await isManager(user.id, user.org_id))) {
      return c.json({ error: 'Manager role required', code: 'FORBIDDEN' }, 403);
    }

    const prepRows = await db
      .select({
        id: oneonePreps.id,
        org_id: oneonePreps.org_id,
        manager_id: oneonePreps.manager_id,
        report_id: oneonePreps.report_id,
        meeting_date: oneonePreps.meeting_date,
        prep_content: oneonePreps.prep_content,
        status: oneonePreps.status,
        created_at: oneonePreps.created_at,
        updated_at: oneonePreps.updated_at,
        report_name: users.name,
      })
      .from(oneonePreps)
      .leftJoin(users, eq(oneonePreps.report_id, users.id))
      .where(
        and(
          eq(oneonePreps.org_id, user.org_id),
          eq(oneonePreps.manager_id, user.id),
        ),
      )
      .orderBy(desc(oneonePreps.created_at))
      .limit(50);

    return c.json({ preps: prepRows });
  } catch (err) {
    console.error('Failed to list 1:1 preps:');
    return c.json({ error: 'Failed to list 1:1 preps', code: 'INTERNAL_ERROR' }, 500);
  }
});

// PATCH /api/manager/oneone-preps/:id — update status or add notes
managerRoutes.patch('/oneone-preps/:id', async (c) => {
  try {
    const user = c.get('user');
    if (!(await isManager(user.id, user.org_id))) {
      return c.json({ error: 'Manager role required', code: 'FORBIDDEN' }, 403);
    }

    const prepId = c.req.param('id');
    const parsed = updateOneOnePrepSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) {
      return c.json({ error: 'Invalid 1:1 prep update', code: 'VALIDATION_ERROR' }, 400);
    }
    const body = parsed.data;

    // Verify ownership
    const [existing] = await db
      .select()
      .from(oneonePreps)
      .where(
        and(
          eq(oneonePreps.id, prepId),
          eq(oneonePreps.manager_id, user.id),
          eq(oneonePreps.org_id, user.org_id),
        ),
      )
      .limit(1);

    if (!existing) {
      return c.json({ error: 'Prep not found', code: 'NOT_FOUND' }, 404);
    }

    const updateData: Partial<typeof oneonePreps.$inferInsert> = {};
    if (body.status !== undefined) {
      updateData.status = body.status;
    }
    if (body.notes !== undefined) {
      // Merge notes into existing prep_content
      const currentContent = (existing.prep_content as Record<string, unknown> | null) ?? {};
      updateData.prep_content = { ...currentContent, manager_notes: body.notes };
    }

    if (Object.keys(updateData).length === 0) {
      return c.json({ error: 'No update fields provided', code: 'VALIDATION_ERROR' }, 400);
    }
    updateData.updated_at = new Date();

    const [updated] = await db
      .update(oneonePreps)
      .set(updateData)
      .where(
        and(
          eq(oneonePreps.id, prepId),
          eq(oneonePreps.manager_id, user.id),
          eq(oneonePreps.org_id, user.org_id),
        ),
      )
      .returning();

    return c.json({ prep: updated });
  } catch (err) {
    console.error('Failed to update 1:1 prep:');
    return c.json({ error: 'Failed to update 1:1 prep', code: 'INTERNAL_ERROR' }, 500);
  }
});

// GET /api/manager/settings — get manager settings for current user
managerRoutes.get('/settings', async (c) => {
  try {
    const user = c.get('user');
    if (!(await isManager(user.id, user.org_id))) {
      return c.json({ error: 'Manager role required', code: 'FORBIDDEN' }, 403);
    }

    const [settings] = await db
      .select()
      .from(managerSettings)
      .where(
        and(
          eq(managerSettings.user_id, user.id),
          eq(managerSettings.org_id, user.org_id),
        ),
      )
      .limit(1);

    if (!settings) {
      // Return defaults
      return c.json({
        settings: {
          team_pulse_frequency: 'daily',
          oneone_prep_enabled: true,
          burnout_alerts_enabled: true,
          overload_threshold: 6,
          blocked_threshold_hours: 24,
          weekly_digest_enabled: true,
        },
      });
    }

    return c.json({ settings });
  } catch (err) {
    console.error('Failed to get manager settings:');
    return c.json({ error: 'Failed to get manager settings', code: 'INTERNAL_ERROR' }, 500);
  }
});

const managerSettingsSchema = z.object({
  team_pulse_frequency: z.string().min(1).max(32).optional(),
  oneone_prep_enabled: z.boolean().optional(),
  burnout_alerts_enabled: z.boolean().optional(),
  overload_threshold: z.number().int().min(0).max(1000).optional(),
  blocked_threshold_hours: z.number().int().min(0).max(8760).optional(),
  weekly_digest_enabled: z.boolean().optional(),
});

// PATCH /api/manager/settings — update manager settings
managerRoutes.patch('/settings', async (c) => {
  try {
    const user = c.get('user');
    if (!(await isManager(user.id, user.org_id))) {
      return c.json({ error: 'Manager role required', code: 'FORBIDDEN' }, 403);
    }

    const parsed = managerSettingsSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) {
      return c.json({ error: 'Invalid manager settings', code: 'VALIDATION_ERROR' }, 400);
    }
    const body = parsed.data;

    const now = new Date();
    const updateFields: Partial<typeof managerSettings.$inferInsert> = { updated_at: now };
    if (body.team_pulse_frequency !== undefined) updateFields.team_pulse_frequency = body.team_pulse_frequency;
    if (body.oneone_prep_enabled !== undefined) updateFields.oneone_prep_enabled = body.oneone_prep_enabled;
    if (body.burnout_alerts_enabled !== undefined) updateFields.burnout_alerts_enabled = body.burnout_alerts_enabled;
    if (body.overload_threshold !== undefined) updateFields.overload_threshold = body.overload_threshold;
    if (body.blocked_threshold_hours !== undefined) updateFields.blocked_threshold_hours = body.blocked_threshold_hours;
    if (body.weekly_digest_enabled !== undefined) updateFields.weekly_digest_enabled = body.weekly_digest_enabled;

    const [settings] = await db
      .insert(managerSettings)
      .values({
        user_id: user.id,
        org_id: user.org_id,
        team_pulse_frequency: body.team_pulse_frequency ?? 'daily',
        oneone_prep_enabled: body.oneone_prep_enabled ?? true,
        burnout_alerts_enabled: body.burnout_alerts_enabled ?? true,
        overload_threshold: body.overload_threshold ?? 6,
        blocked_threshold_hours: body.blocked_threshold_hours ?? 24,
        weekly_digest_enabled: body.weekly_digest_enabled ?? true,
        updated_at: now,
      })
      .onConflictDoUpdate({
        target: [managerSettings.user_id, managerSettings.org_id],
        set: updateFields,
      })
      .returning();

    return c.json({ settings });
  } catch (err) {
    console.error('Failed to update manager settings:');
    return c.json({ error: 'Failed to update manager settings', code: 'INTERNAL_ERROR' }, 500);
  }
});

// GET /api/manager/team-health — get latest team health snapshot
managerRoutes.get('/team-health', async (c) => {
  try {
    const user = c.get('user');
    if (!(await isManager(user.id, user.org_id))) {
      return c.json({ error: 'Manager role required', code: 'FORBIDDEN' }, 403);
    }

    const [snapshot] = await db
      .select()
      .from(teamHealthSnapshots)
      .where(
        and(
          eq(teamHealthSnapshots.org_id, user.org_id),
          eq(teamHealthSnapshots.generated_by, user.id),
        ),
      )
      .orderBy(desc(teamHealthSnapshots.created_at))
      .limit(1);

    if (!snapshot) {
      return c.json({ snapshot: null });
    }

    return c.json({ snapshot: await sanitizeTeamHealthSnapshot(snapshot, user.org_id) });
  } catch (err) {
    console.error('Failed to get team health:');
    return c.json({ error: 'Failed to get team health', code: 'INTERNAL_ERROR' }, 500);
  }
});

// GET /api/manager/team-workload — each person's active, overdue and due-this-week tasks, as they are now
managerRoutes.get('/team-workload', async (c) => {
  try {
    const user = c.get('user');
    if (!(await isManager(user.id, user.org_id))) {
      return c.json({ error: 'Only owners and admins can see the team’s tasks', code: 'FORBIDDEN' }, 403);
    }
    return c.json(await teamCard(user.org_id, user.id));
  } catch (err) {
    const failure = err instanceof DrizzleQueryError ? err.cause : err;
    // Only words written here are logged: the database's own can hold values of the query.
    if (failure instanceof Error && failure.message === 'canceling statement due to statement timeout') {
      console.error('Failed to get team workload:', logRouteFailure('GET', '/api/manager/team-workload', err), 'canceling statement due to statement timeout');
    } else console.error('Failed to get team workload:', logRouteFailure('GET', '/api/manager/team-workload', err));
    return c.json({ error: 'Failed to get team workload', code: 'INTERNAL_ERROR' }, 500);
  }
});
