import { Hono, type Context } from 'hono';
import { z } from 'zod';
import { boundedTextIdSchema } from '../lib/input-text.js';
import {
  VerifyExternalOutcomeSchema,
  verifyExternalDecisionOutcome,
  type ExternalDecisionDeps,
} from '../lib/external-decisions.js';
import {
  DEFAULT_WORK_RECORD_LIST_LIMIT,
  MAX_WORK_RECORD_LIST_LIMIT,
  WORK_RECORD_ANCHOR_KINDS,
  WORK_RECORD_OWNER_KINDS,
  WORK_RECORD_STATUSES,
  WorkRecordError,
  canUserReconcileWorkRecord,
  canUserSeeWorkRecordAnchor,
  countUnresolvedExternalOps,
  createRequestScopedWorkRecordDeps,
  getWorkRecord,
  hasUnresolvedExternalOps,
  listWorkRecords,
  projectWorkRecordForViewer,
  reconcileWorkRecordExternalOp,
  takeoverWorkRecord,
  type WorkRecordDeps,
  type WorkRecordV1,
} from '../lib/agent-work-records.js';

const listQuerySchema = z.object({
  anchor_kind: z.enum(WORK_RECORD_ANCHOR_KINDS).optional(),
  anchor_id: boundedTextIdSchema.optional(),
  owner_kind: z.enum(WORK_RECORD_OWNER_KINDS).optional(),
  owner_id: boundedTextIdSchema.optional(),
  status: z.enum(WORK_RECORD_STATUSES).optional(),
  has_unresolved_external_ops: z.enum(['true', 'false']).optional(),
  limit: z.coerce.number().int().min(1).max(MAX_WORK_RECORD_LIST_LIMIT).optional(),
  offset: z.coerce.number().int().min(0).optional(),
});

const takeoverBodySchema = z.object({
  next_owner_kind: z.enum(WORK_RECORD_OWNER_KINDS),
  next_owner_id: boundedTextIdSchema,
  reason: z.string().max(1000).optional(),
  expected_version: z.number().int().positive().optional(),
});

const reconcileBodySchema = z.object({
  state: z.enum(['resolved', 'cancelled']),
  external_id: z.string().max(500).nullable().optional(),
  detail: z.string().max(2000).nullable().optional(),
  expected_version: z.number().int().positive().optional(),
});

const verifyExternalDecisionBodySchema = VerifyExternalOutcomeSchema.omit({
  decision_id: true,
});

type AuthedCaller = {
  id: string;
  org_id: string;
  role?: string;
};

function requireCaller(c: Context): { ok: true; user: AuthedCaller } | { ok: false; response: Response } {
  const user = c.get('user') as Partial<AuthedCaller> | undefined;
  if (!user?.id || !user.org_id) {
    return {
      ok: false,
      response: c.json({ error: 'Authentication required', code: 'NO_TOKEN' }, 401),
    };
  }
  return {
    ok: true,
    user: { id: user.id, org_id: user.org_id, role: user.role },
  };
}

function handleWorkRecordError(c: Context, err: unknown): Response {
  if (err instanceof WorkRecordError) {
    return c.json({ error: err.message, code: err.code }, err.status);
  }
  return c.json({ error: 'Internal server error', code: 'INTERNAL_ERROR' }, 500);
}

export function createWorkRecordRoutes(
  deps?: WorkRecordDeps,
  externalDecisionDeps?: ExternalDecisionDeps,
): Hono {
  const routes = new Hono();

  routes.post('/external-decisions/:decisionId/verify', async (c) => {
    const auth = requireCaller(c);
    if (!auth.ok) return auth.response;

    const decisionId = c.req.param('decisionId');
    if (!boundedTextIdSchema.safeParse(decisionId).success) {
      return c.json({ error: 'Invalid decision id', code: 'VALIDATION_ERROR' }, 400);
    }

    const rawBody = await c.req.json().catch(() => null);
    const parsed = verifyExternalDecisionBodySchema.safeParse(rawBody);
    if (!parsed.success) {
      return c.json({ error: 'Invalid verification payload', code: 'VALIDATION_ERROR' }, 400);
    }

    let liveMember: { role: string; isActive: boolean } | null = null;
    try {
      if (deps?.findHumanMember) {
        const member = await deps.findHumanMember(auth.user.org_id, auth.user.id);
        if (member) {
          liveMember = { role: member.role, isActive: member.isActive };
        }
      } else {
        const [{ db }, { orgMembers }, { and, eq }] = await Promise.all([
          import('../lib/db.js'),
          import('@deft/db/schema'),
          import('drizzle-orm'),
        ]);
        const [member] = await db
          .select({ role: orgMembers.role, is_active: orgMembers.is_active })
          .from(orgMembers)
          .where(and(eq(orgMembers.org_id, auth.user.org_id), eq(orgMembers.user_id, auth.user.id)))
          .limit(1);
        if (member) {
          liveMember = { role: member.role, isActive: member.is_active };
        }
      }
    } catch {
      liveMember = null;
    }

    if (!liveMember || !liveMember.isActive) {
      return c.json(
        {
          error: 'Only active workspace owners, admins, or the original reviewer may verify this external outcome',
          code: 'FORBIDDEN',
        },
        403,
      );
    }

    const isAdminOrOwner = liveMember.role === 'owner' || liveMember.role === 'admin';
    if (!isAdminOrOwner) {
      const store = externalDecisionDeps?.store;
      let allowed = false;
      if (store) {
        const existing = await store.getById(auth.user.org_id, decisionId);
        allowed = Boolean(existing && existing.approved_by_user_id === auth.user.id);
      } else {
        const [{ db }, { agentActions }, { and, eq }] = await Promise.all([
          import('../lib/db.js'),
          import('@deft/db/schema'),
          import('drizzle-orm'),
        ]);
        const [existing] = await db
          .select({ approved_by_user_id: agentActions.approved_by_user_id })
          .from(agentActions)
          .where(and(eq(agentActions.org_id, auth.user.org_id), eq(agentActions.id, decisionId)))
          .limit(1);
        allowed = Boolean(existing && existing.approved_by_user_id === auth.user.id);
      }
      if (!allowed) {
        return c.json(
          {
            error: 'Only active workspace owners, admins, or the original reviewer may verify this external outcome',
            code: 'FORBIDDEN',
          },
          403,
        );
      }
    }

    const verified = await verifyExternalDecisionOutcome(
      {
        orgId: auth.user.org_id,
        decisionId,
        verifiedByUserId: auth.user.id,
        verificationSource: parsed.data.verification_source,
        verificationNote: parsed.data.verification_note,
        externalId: parsed.data.external_id,
        externalUrl: parsed.data.external_url,
      },
      externalDecisionDeps,
    );
    if (!verified.ok) {
      const status = verified.code === 'DECISION_NOT_FOUND' ? 404
        : verified.code === 'VALIDATION_ERROR' ? 400
          : 409;
      return c.json({ error: verified.reason, code: verified.code, state: verified.state }, status);
    }
    return c.json(verified);
  });

  routes.get('/', async (c) => {
    const auth = requireCaller(c);
    if (!auth.ok) return auth.response;

    const rawQuery = {
      anchor_kind: c.req.query('anchor_kind') || undefined,
      anchor_id: c.req.query('anchor_id') || undefined,
      owner_kind: c.req.query('owner_kind') || undefined,
      owner_id: c.req.query('owner_id') || undefined,
      status: c.req.query('status') || undefined,
      has_unresolved_external_ops: c.req.query('has_unresolved_external_ops') || undefined,
      limit: c.req.query('limit') || undefined,
      offset: c.req.query('offset') || undefined,
    };

    const parsed = listQuerySchema.safeParse(rawQuery);
    if (!parsed.success) {
      return c.json(
        { error: 'Invalid query parameters', code: 'VALIDATION_ERROR' },
        400,
      );
    }

    try {
      const limit = parsed.data.limit ?? DEFAULT_WORK_RECORD_LIST_LIMIT;
      const offset = parsed.data.offset ?? 0;
      const filters = {
        anchor_kind: parsed.data.anchor_kind,
        anchor_id: parsed.data.anchor_id,
        owner_kind: parsed.data.owner_kind,
        owner_id: parsed.data.owner_id,
        status: parsed.data.status,
        has_unresolved_external_ops: parsed.data.has_unresolved_external_ops === undefined
          ? undefined
          : parsed.data.has_unresolved_external_ops === 'true',
        limit,
        offset,
      };

      const records = await listWorkRecords(auth.user.org_id, filters, deps);
      const requestDeps = createRequestScopedWorkRecordDeps(deps);
      const visibleRecords: Array<WorkRecordV1 & {
        requires_external_reconciliation: boolean;
        unresolved_external_op_count: number;
      }> = [];

      for (const record of records) {
        const canSeeAnchor = await canUserSeeWorkRecordAnchor(
          auth.user.org_id,
          auth.user.id,
          record,
          requestDeps,
        );
        if (!canSeeAnchor) continue;

        const projectedRecord = await projectWorkRecordForViewer(
          auth.user.org_id,
          'human',
          auth.user.id,
          record,
          requestDeps,
        );

        visibleRecords.push({
          ...projectedRecord,
          requires_external_reconciliation: hasUnresolvedExternalOps(projectedRecord.unresolved_external_ops),
          unresolved_external_op_count: countUnresolvedExternalOps(projectedRecord.unresolved_external_ops),
        });
      }

      return c.json({ work_records: visibleRecords, limit, offset });
    } catch (err) {
      return handleWorkRecordError(c, err);
    }
  });

  routes.get('/:id', async (c) => {
    const auth = requireCaller(c);
    if (!auth.ok) return auth.response;

    const id = c.req.param('id');
    if (!boundedTextIdSchema.safeParse(id).success) {
      return c.json({ error: 'Invalid work record id', code: 'VALIDATION_ERROR' }, 400);
    }

    try {
      const record = await getWorkRecord(auth.user.org_id, id, deps);
      if (!record) {
        return c.json({ error: 'Work record not found', code: 'WORK_RECORD_NOT_FOUND' }, 404);
      }

      const requestDeps = createRequestScopedWorkRecordDeps(deps);
      const canSeeAnchor = await canUserSeeWorkRecordAnchor(
        auth.user.org_id,
        auth.user.id,
        record,
        requestDeps,
      );
      if (!canSeeAnchor) {
        return c.json({ error: 'Work record not found', code: 'WORK_RECORD_NOT_FOUND' }, 404);
      }

      const projectedRecord = await projectWorkRecordForViewer(
        auth.user.org_id,
        'human',
        auth.user.id,
        record,
        requestDeps,
      );

      return c.json({
        work_record: projectedRecord,
        requires_external_reconciliation: hasUnresolvedExternalOps(projectedRecord.unresolved_external_ops),
        unresolved_external_op_count: countUnresolvedExternalOps(projectedRecord.unresolved_external_ops),
      });
    } catch (err) {
      return handleWorkRecordError(c, err);
    }
  });

  routes.post('/:id/takeover', async (c) => {
    const auth = requireCaller(c);
    if (!auth.ok) return auth.response;

    const id = c.req.param('id');
    if (!boundedTextIdSchema.safeParse(id).success) {
      return c.json({ error: 'Invalid work record id', code: 'VALIDATION_ERROR' }, 400);
    }

    const rawBody = await c.req.json().catch(() => null);
    const parsed = takeoverBodySchema.safeParse(rawBody);
    if (!parsed.success) {
      return c.json({ error: 'Invalid takeover request', code: 'VALIDATION_ERROR' }, 400);
    }

    try {
      const existing = await getWorkRecord(auth.user.org_id, id, deps);
      if (!existing) {
        return c.json({ error: 'Work record not found', code: 'WORK_RECORD_NOT_FOUND' }, 404);
      }

      const canSeeAnchor = await canUserSeeWorkRecordAnchor(
        auth.user.org_id,
        auth.user.id,
        existing,
        deps,
      );
      if (!canSeeAnchor) {
        return c.json({ error: 'Work record not found', code: 'WORK_RECORD_NOT_FOUND' }, 404);
      }

      if (parsed.data.next_owner_kind === 'human') {
        const isSelf = parsed.data.next_owner_id === auth.user.id;
        const isAdminOrOwner = auth.user.role === 'owner' || auth.user.role === 'admin';
        if (!isSelf && !isAdminOrOwner) {
          return c.json(
            {
              error: 'Only workspace owners or admins can assign a takeover to another member',
              code: 'FORBIDDEN',
            },
            403,
          );
        }
      }

      const result = await takeoverWorkRecord(
        {
          org_id: auth.user.org_id,
          work_record_id: id,
          next_owner_kind: parsed.data.next_owner_kind,
          next_owner_id: parsed.data.next_owner_id,
          initiated_by_user_id: auth.user.id,
          reason: parsed.data.reason,
          expected_version: parsed.data.expected_version ?? existing.version,
          expected_owner_kind: existing.owner_kind,
          expected_owner_id: existing.owner_id,
        },
        deps,
      );

      const projectedRecord = await projectWorkRecordForViewer(
        auth.user.org_id,
        'human',
        auth.user.id,
        result.record,
        deps,
      );

      return c.json({
        work_record: projectedRecord,
        permitted_sources: projectedRecord.permitted_sources,
        revoked_source_count: result.revoked_sources.length,
        requires_external_reconciliation: result.requires_external_reconciliation,
      });
    } catch (err) {
      return handleWorkRecordError(c, err);
    }
  });

  routes.post('/:id/external-ops/:opId/reconcile', async (c) => {
    const auth = requireCaller(c);
    if (!auth.ok) return auth.response;

    const id = c.req.param('id');
    const opId = c.req.param('opId');
    if (
      !boundedTextIdSchema.safeParse(id).success
      || !boundedTextIdSchema.safeParse(opId).success
    ) {
      return c.json({ error: 'Invalid work record or operation id', code: 'VALIDATION_ERROR' }, 400);
    }

    const rawBody = await c.req.json().catch(() => null);
    const parsed = reconcileBodySchema.safeParse(rawBody);
    if (!parsed.success) {
      return c.json({ error: 'Invalid reconcile request', code: 'VALIDATION_ERROR' }, 400);
    }

    try {
      const existing = await getWorkRecord(auth.user.org_id, id, deps);
      if (!existing) {
        return c.json({ error: 'Work record not found', code: 'WORK_RECORD_NOT_FOUND' }, 404);
      }

      const canSeeAnchor = await canUserSeeWorkRecordAnchor(
        auth.user.org_id,
        auth.user.id,
        existing,
        deps,
      );
      if (!canSeeAnchor) {
        return c.json({ error: 'Work record not found', code: 'WORK_RECORD_NOT_FOUND' }, 404);
      }

      const reconcileAuth = await canUserReconcileWorkRecord(
        auth.user.org_id,
        auth.user,
        existing,
        deps,
      );
      if (!reconcileAuth.allowed) {
        return c.json({ error: reconcileAuth.message, code: reconcileAuth.code }, 403);
      }

      const result = await reconcileWorkRecordExternalOp(
        {
          org_id: auth.user.org_id,
          work_record_id: id,
          op_id_or_key: opId,
          state: parsed.data.state,
          external_id: parsed.data.external_id,
          detail: parsed.data.detail,
          expected_version: parsed.data.expected_version ?? existing.version,
          expected_owner_kind: existing.owner_kind,
          expected_owner_id: existing.owner_id,
        },
        deps,
      );

      const projectedRecord = await projectWorkRecordForViewer(
        auth.user.org_id,
        'human',
        auth.user.id,
        result.record,
        deps,
      );

      return c.json({
        work_record: projectedRecord,
        op: result.op,
        idempotent_replay: result.idempotent_replay,
        requires_external_reconciliation: result.requires_external_reconciliation,
      });
    } catch (err) {
      return handleWorkRecordError(c, err);
    }
  });

  return routes;
}

export const workRecordRoutes = createWorkRecordRoutes();
