/**
 * Phase 4 Task 4.13 — /api/skills library + marketplace import.
 *
 * Scopes:
 *   - `bundled`     — first-party skills, org_id NULL, visible to every org
 *   - `marketplace` — imported from clawhub.ai / similar, org_id NULL,
 *                     also visible to every org but install requires an
 *                     explicit security prompt (handled in the UI).
 *   - `org`         — user-authored custom skills, scoped to the caller's org.
 *
 * Route shape (mounted at /api/skills by index.ts):
 *   GET    /                    — list (optional ?source filter)
 *   POST   /                    — create org skill
 *   POST   /import              — import a marketplace skill from a URL
 *   GET    /:slug               — single skill by slug (org > bundled > marketplace)
 *   GET    /:slug/stats         — install + project-attach counts
 *   PATCH  /:id                 — edit org skill (by id; org skills only)
 *   DELETE /:id                 — soft delete org skill
 */
import { Hono, type Context } from 'hono';
import { z } from 'zod';
import { eq, and, or, isNull, ne, desc, sql } from 'drizzle-orm';
import { db } from '../lib/db.js';
import { AgentSetGrew, type AgentManagementRefusal, type AgentManagementTx, manageAgents, type ManagementActor, PERSONAL_AGENT_CHANGE_REFUSAL } from '../lib/agent-management.js';
import { skillNamedSql } from '../lib/guest-names.js';
import { peopleViewer, personVisibleSql } from '../lib/people-visibility.js';
import { applySkillTextRulesToWrite, sanitizeSkillForRead } from '../lib/skill-sanitizer.js';
import {
  skills,
  agentEmployees,
  agentEmployeeSkills,
} from '@deft/db/schema';
export const skillsRoutes = new Hono();

/**
 * Organisation skills are written by the workspace's own people. A guest
 * cannot create, edit or delete one, nor read one (lib/guest-names.ts).
 * `user.role` is the caller's live org role (lib/web-sessions.ts verifyWebAccess).
 */
function refuseGuestSkillWrite(c: Context): Response | null {
  const user = c.get('user') as { role?: string } | undefined;
  if (user?.role === 'guest') {
    return c.json({ error: 'Guests cannot create, edit or delete skills', code: 'FORBIDDEN' }, 403);
  }
  return null;
}

// ─── Schemas ──────────────────────────────────────────────────────────
const createSchema = z.object({
  name: z.string().min(1).max(120),
  slug: z.string().min(1).max(120).optional(),
  description: z.string().max(2000).nullable().optional(),
  icon: z.string().max(64).nullable().optional(),
  agent_config: z.record(z.string(), z.unknown()).optional(),
});

const patchSchema = z.object({
  name: z.string().min(1).max(120).optional(),
  description: z.string().max(2000).nullable().optional(),
  icon: z.string().max(64).nullable().optional(),
  agent_config: z.record(z.string(), z.unknown()).optional(),
  version: z.string().max(32).optional(),
});

function toSlug(input: string): string {
  return input
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/(^-|-$)/g, '');
}

// ─── GET / — list skills visible to this org ─────────────────────────
skillsRoutes.get('/', async (c) => {
  try {
    const user = c.get('user');
    const sourceFilter = c.req.query('source');

    // Visibility: bundled + marketplace (org_id NULL) plus rows for this org.
    const visibility = or(
      isNull(skills.org_id),
      eq(skills.org_id, user.org_id),
    );
    const named = skillNamedSql(await peopleViewer(user.org_id, user.id));

    // Always exclude marketplace skills — self-hosted v1 only exposes bundled + org.
    const noMarketplace = ne(skills.source, 'marketplace');

    const where = sourceFilter
      ? and(
          visibility,
          noMarketplace,
          eq(skills.source, sourceFilter as 'bundled' | 'org'),
          eq(skills.is_deleted, false),
          named,
        )
      : and(visibility, noMarketplace, eq(skills.is_deleted, false), named);

    const rows = await db
      .select()
      .from(skills)
      .where(where)
      .orderBy(desc(skills.created_at));

    return c.json(rows.map(sanitizeSkillForRead));
  } catch (err) {
    console.error('Failed to list skills:');
    return c.json({ error: 'Failed to list skills', code: 'INTERNAL_ERROR' }, 500);
  }
});

// ─── POST / — create org skill ────────────────────────────────────────
skillsRoutes.post('/', async (c) => {
  const refused = refuseGuestSkillWrite(c);
  if (refused) return refused;
  try {
    const user = c.get('user');
    const body = await c.req.json().catch(() => ({}));
    const parsed = createSchema.safeParse(body);
    if (!parsed.success) {
      return c.json(
        { error: 'Invalid input', code: 'VALIDATION_ERROR', details: parsed.error.flatten() },
        400,
      );
    }

    const textRules = applySkillTextRulesToWrite({
      description: parsed.data.description,
      agent_config: parsed.data.agent_config,
    });
    if (!textRules.ok) {
      return c.json({ error: textRules.error, code: 'VALIDATION_ERROR' }, 400);
    }

    const data = {
      ...parsed.data,
      description: textRules.description,
      agent_config: textRules.agent_config,
    };
    const slug = (data.slug ?? toSlug(data.name)).trim();
    if (!slug) {
      return c.json({ error: 'Invalid slug', code: 'VALIDATION_ERROR' }, 400);
    }

    // Prevent dupes within this org.
    const [existing] = await db
      .select({ id: skills.id })
      .from(skills)
      .where(
        and(
          eq(skills.source, 'org'),
          eq(skills.org_id, user.org_id),
          eq(skills.slug, slug),
          eq(skills.is_deleted, false),
        ),
      )
      .limit(1);
    if (existing) {
      return c.json(
        { error: 'Slug already in use for your org', code: 'CONFLICT' },
        409,
      );
    }

    const [created] = await db
      .insert(skills)
      .values({
        org_id: user.org_id,
        name: data.name,
        slug,
        description: data.description ?? null,
        icon: data.icon ?? null,
        source: 'org',
        version: '1.0.0',
        agent_config: data.agent_config ?? {},
        created_by: user.id,
      })
      .returning();

    return c.json(created ? sanitizeSkillForRead(created) : created, 201);
  } catch (err) {
    console.error('Failed to create skill:');
    return c.json({ error: 'Failed to create skill', code: 'INTERNAL_ERROR' }, 500);
  }
});

// POST /import retired alongside the ClawHub surface — self-hosted v1 only
// exposes bundled + org-authored skills. A fresh marketplace import path will
// land when the cooperative knowledge stack returns.

// ─── GET /:slug — single skill (org > bundled > marketplace) ──────────
// Also accepts a skill id for cases where the UI has the id already.
skillsRoutes.get('/:slug', async (c) => {
  try {
    const user = c.get('user');
    const slugOrId = c.req.param('slug');

    const visibilityAndNotMarketplace = and(
      or(isNull(skills.org_id), eq(skills.org_id, user.org_id)),
      ne(skills.source, 'marketplace'),
      skillNamedSql(await peopleViewer(user.org_id, user.id)),
    );

    // Try id match first (cheap if it isn't one).
    const [byId] = await db
      .select()
      .from(skills)
      .where(
        and(
          eq(skills.id, slugOrId),
          eq(skills.is_deleted, false),
          visibilityAndNotMarketplace,
        ),
      )
      .limit(1);
    if (byId) return c.json(sanitizeSkillForRead(byId));

    // Slug fallback with source precedence: org > bundled.
    const candidates = await db
      .select()
      .from(skills)
      .where(
        and(
          eq(skills.slug, slugOrId),
          eq(skills.is_deleted, false),
          visibilityAndNotMarketplace,
        ),
      );

    const order: Array<'org' | 'bundled'> = ['org', 'bundled'];
    for (const src of order) {
      const hit = candidates.find((s) => s.source === src);
      if (hit) return c.json(sanitizeSkillForRead(hit));
    }

    return c.json({ error: 'Skill not found', code: 'NOT_FOUND' }, 404);
  } catch (err) {
    console.error('Failed to get skill:');
    return c.json({ error: 'Failed to get skill', code: 'INTERNAL_ERROR' }, 500);
  }
});

// ─── GET /:slug/stats — install counts across the junctions ──────────
skillsRoutes.get('/:slug/stats', async (c) => {
  try {
    const user = c.get('user');
    const slugOrId = c.req.param('slug');
    const viewer = await peopleViewer(user.org_id, user.id);

    // Resolve to a single skill (same precedence as GET /:slug). Marketplace hidden in v1.
    const candidates = await db
      .select({ id: skills.id, source: skills.source })
      .from(skills)
      .where(
        and(
          or(eq(skills.id, slugOrId), eq(skills.slug, slugOrId)),
          eq(skills.is_deleted, false),
          or(isNull(skills.org_id), eq(skills.org_id, user.org_id)),
          ne(skills.source, 'marketplace'),
          skillNamedSql(viewer),
        ),
      );
    const order: Array<'org' | 'bundled'> = ['org', 'bundled'];
    let target: { id: string; source: string } | undefined;
    for (const src of order) {
      const hit = candidates.find((s) => s.source === src);
      if (hit) {
        target = hit;
        break;
      }
    }
    if (!target) {
      return c.json({ error: 'Skill not found', code: 'NOT_FOUND' }, 404);
    }

    const [agentRow] = await db
      .select({ cnt: sql<number>`count(*)::int` })
      .from(agentEmployeeSkills)
      .innerJoin(agentEmployees, eq(agentEmployees.id, agentEmployeeSkills.agent_employee_id))
      .where(and(eq(agentEmployeeSkills.skill_id, target.id), eq(agentEmployees.org_id, user.org_id), eq(agentEmployees.is_deleted, false),
        personVisibleSql(viewer, agentEmployees.user_id)));

    return c.json({
      installed_on_agents: Number(agentRow?.cnt ?? 0),
      attached_to_projects: 0, // project_skills table retired in Task 14
    });
  } catch (err) {
    console.error('Failed to get skill stats:');
    return c.json({ error: 'Failed to get skill stats', code: 'INTERNAL_ERROR' }, 500);
  }
});

// v1 self-hosted reframe: install / install/marketplace / secrets /
// detach routes removed — skills-as-installable-artifacts is gone.
// `agent_employee_skills` junction may return as a capability-scoping
// feature; when it does it lives behind its own focused endpoint.

/**
 * A write to an org skill, holding every agent it is installed on. Installed
 * config is read live for triggers and heartbeat instructions, so the write
 * manages each of those agents, even a paused one.
 */
async function manageInstalledAgents<T>(actor: ManagementActor, skillId: string, work: (tx: AgentManagementTx) => Promise<T>) {
  const installed = async (reader: Pick<typeof db, 'select'>) => (await reader
    .select({ id: agentEmployees.id })
    .from(agentEmployeeSkills)
    .innerJoin(agentEmployees, eq(agentEmployees.id, agentEmployeeSkills.agent_employee_id))
    .where(and(eq(agentEmployeeSkills.skill_id, skillId), eq(agentEmployees.org_id, actor.orgId),
      eq(agentEmployees.is_deleted, false))))
    .map((row) => row.id);
  let employeeIds = await installed(db);
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await manageAgents(actor, employeeIds, async (tx) => {
        // Serialize with installs before rechecking the complete set.
        await tx.select({ id: skills.id }).from(skills)
          .where(and(eq(skills.id, skillId), eq(skills.org_id, actor.orgId))).for('update');
        const current = await installed(tx);
        if (current.some((employeeId) => !employeeIds.includes(employeeId))) {
          throw new AgentSetGrew([...employeeIds, ...current]);
        }
        return work(tx);
      });
    } catch (err) {
      if (!(err instanceof AgentSetGrew) || attempt >= 3) throw err;
      employeeIds = err.employeeIds;
    }
  }
}

/** An agent that has the skill refused: the person is looking at the skill, so say which agent and why. */
function installedAgentRefusal(refused: AgentManagementRefusal, act: 'change' | 'delete'): string {
  if (refused.code === 'OWNER_LEFT') return 'This skill is installed on an agent whose owner has left. An owner or admin of the workspace has to take that agent over first.';
  if (refused.error === PERSONAL_AGENT_CHANGE_REFUSAL) return `This skill is installed on someone’s personal agent. Only that agent’s owner can ${act} it.`;
  return refused.error;
}

// ─── PATCH /:id — edit (org skills only, must be caller's org) ────────
skillsRoutes.patch('/:id', async (c) => {
  const refused = refuseGuestSkillWrite(c);
  if (refused) return refused;
  try {
    const user = c.get('user');
    const id = c.req.param('id');
    const body = await c.req.json().catch(() => ({}));
    const parsed = patchSchema.safeParse(body);
    if (!parsed.success) {
      return c.json(
        { error: 'Invalid input', code: 'VALIDATION_ERROR', details: parsed.error.flatten() },
        400,
      );
    }
    const textRules = applySkillTextRulesToWrite({
      description: parsed.data.description,
      agent_config: parsed.data.agent_config,
    });
    if (!textRules.ok) {
      return c.json({ error: textRules.error, code: 'VALIDATION_ERROR' }, 400);
    }
    const data = {
      ...parsed.data,
      description: textRules.description,
      agent_config: textRules.agent_config,
    };

    const [existing] = await db
      .select()
      .from(skills)
      .where(and(eq(skills.id, id), or(isNull(skills.org_id), eq(skills.org_id, user.org_id))))
      .limit(1);
    if (!existing || existing.is_deleted) {
      return c.json({ error: 'Skill not found', code: 'NOT_FOUND' }, 404);
    }
    if (existing.source !== 'org' || existing.org_id !== user.org_id) {
      return c.json(
        {
          error: 'Only org-authored skills can be edited',
          code: 'FORBIDDEN',
        },
        403,
      );
    }

    const updates: Record<string, unknown> = {};
    if (data.name !== undefined) updates.name = data.name;
    if (data.description !== undefined)
      updates.description = data.description;
    if (data.icon !== undefined) updates.icon = data.icon;
    if (data.agent_config !== undefined)
      updates.agent_config = data.agent_config;
    if (data.version !== undefined) updates.version = data.version;

    if (Object.keys(updates).length === 0) {
      return c.json(sanitizeSkillForRead(existing));
    }

    const managed = await manageInstalledAgents({
      userId: user.id, orgId: user.org_id, changes: { skill: updates },
      memberAccess: data.agent_config === undefined ? 'skillMetadata' : 'skill',
      requiresOwner: data.agent_config !== undefined,
    }, id, async (tx) => {
      const [updated] = await tx.update(skills).set(updates)
        .where(and(eq(skills.id, id), eq(skills.org_id, user.org_id))).returning();
      return updated;
    });
    if (!managed.ok) return c.json({ error: installedAgentRefusal(managed, 'change'), code: managed.code }, managed.status);
    return c.json(managed.value ? sanitizeSkillForRead(managed.value) : managed.value);
  } catch (err) {
    console.error('Failed to update skill:');
    return c.json({ error: 'Failed to update skill', code: 'INTERNAL_ERROR' }, 500);
  }
});

// ─── DELETE /:id — soft delete (org skills only) ──────────────────────
skillsRoutes.delete('/:id', async (c) => {
  const refused = refuseGuestSkillWrite(c);
  if (refused) return refused;
  try {
    const user = c.get('user');
    const id = c.req.param('id');

    const [existing] = await db
      .select()
      .from(skills)
      .where(and(eq(skills.id, id), or(isNull(skills.org_id), eq(skills.org_id, user.org_id))))
      .limit(1);
    if (!existing || existing.is_deleted) {
      return c.json({ error: 'Skill not found', code: 'NOT_FOUND' }, 404);
    }
    if (existing.source !== 'org' || existing.org_id !== user.org_id) {
      return c.json(
        {
          error: 'Only org-authored skills can be deleted',
          code: 'FORBIDDEN',
        },
        403,
      );
    }

    // Any member deletes one, as they edit its name; deleting it takes it from
    // every agent it is installed on, so a personal agent's owner decides.
    const managed = await manageInstalledAgents({
      userId: user.id, orgId: user.org_id, changes: { skill: { is_deleted: true } }, memberAccess: 'skillMetadata',
    }, id, (tx) => tx.update(skills).set({ is_deleted: true }).where(and(eq(skills.id, id), eq(skills.org_id, user.org_id))));
    if (!managed.ok) return c.json({ error: installedAgentRefusal(managed, 'delete'), code: managed.code }, managed.status);

    return c.json({ success: true });
  } catch (err) {
    console.error('Failed to delete skill:');
    return c.json({ error: 'Failed to delete skill', code: 'INTERNAL_ERROR' }, 500);
  }
});
