import { personalWorkAllowedSql } from './agent-personal-work.js';
import { ALREADY_DISMISSED_MESSAGE, alreadyApprovedMessage } from './approval-decision-words.js';
import {
  APP_RUN_CONTRACT_VERSIONS,
  AppRunSafeOutcomeSchema,
  type AppRunSubmission,
} from '@deft/shared';
import { agentActions, agentEmployees, appRuns, appVersions } from '@deft/db/schema';
import { and, eq, sql } from 'drizzle-orm';
import { db } from './db.js';
import { AppRunError } from './app-run-errors.js';
import { PostgresAppRunLiveAuthorization } from './app-run-live-authorization.js';
import {
  appRunApproveStep,
  appRunOwnerRefuses,
  appRunRejectStep,
  appRunReviewAuthority,
  type AppRunReviewRow,
} from './app-run-approval-review.js';
import {
  PostgresAppRunRepository,
  type AppRunSafeView,
  type AppRunTransaction,
} from './app-run-repository.js';
import {
  noOpAppRunReceiptWriter,
  type AppRunReceiptWriter,
} from './app-run-receipts.js';
import {
  noOpAppRunAttentionProjector,
  type AppRunAttentionProjector,
} from './app-run-attention.js';
import {
  noOpAppRunAttemptScheduler,
  type AppRunAttemptScheduler,
} from './app-run-scheduler.js';

export const APP_RUN_APPROVAL_ACTION = 'app_run_invoke';

export type AppRunApprovalResolution =
  | { status: 'approved'; message?: string; result?: unknown; decidedElsewhere?: true }
  | { status: 'rejected'; message?: string; decidedElsewhere?: true }
  | { status: 'error'; code: 'NOT_FOUND' | 'INVALID_STATE'; message: string };

export interface AppRunApprovalAdapter {
  create(input: Readonly<{
    tx: AppRunTransaction;
    run: AppRunSafeView;
    submission: AppRunSubmission;
    now: Date;
  }>): Promise<string>;
}

type AppRunApprovalLiveAuthorization = Pick<
  PostgresAppRunLiveAuthorization,
  'authorizeApprovalInTransaction'
> & Partial<Pick<PostgresAppRunLiveAuthorization, 'authorizeApprovalRead'>>;

async function approvalOwnerUserId(
  tx: AppRunTransaction,
  submission: AppRunSubmission,
): Promise<string> {
  if (submission.initiating_actor.actor_type === 'human') {
    return submission.initiating_actor.user_id;
  }
  if (submission.initiating_actor.actor_type === 'app_public'
    && submission.execution_actor.actor_type === 'human'
    && submission.origin.origin_kind === 'app'
    && 'public_endpoint_id' in submission.origin
    && submission.origin.public_endpoint_id === submission.initiating_actor.endpoint_id
    && submission.origin.public_ingress_id === submission.initiating_actor.ingress_id) {
    return submission.execution_actor.user_id;
  }
  if (submission.initiating_actor.actor_type === 'agent_employee') {
    const [employee] = await tx.select({ user_id: agentEmployees.user_id })
      .from(agentEmployees)
      .where(and(
        eq(agentEmployees.org_id, submission.org_id),
        eq(agentEmployees.id, submission.initiating_actor.agent_employee_id),
      )).limit(1);
    if (employee) return employee.user_id;
  }
  throw new Error('APP_RUN_ACCESS_DENIED');
}

export const postgresAppRunApprovalAdapter = Object.freeze<AppRunApprovalAdapter>({
  async create({ tx, run, submission, now }) {
    const actionId = crypto.randomUUID();
    const userId = await approvalOwnerUserId(tx, submission);
    const [created] = await tx.insert(agentActions).values({
      id: actionId,
      org_id: run.org_id,
      user_id: userId,
      agent_employee_id: submission.execution_actor.actor_type === 'agent_employee'
        ? submission.execution_actor.agent_employee_id
        : null,
      source: 'app_run',
      app_run_id: run.id,
      action: APP_RUN_APPROVAL_ACTION,
      params: {
        run_id: run.id,
        capability_label: run.operation_name.slice(0, 200),
        provider_label: run.provider_instance_id.slice(0, 200),
        resource_ids: submission.safe_preview.resource_refs.map((ref) => ref.resource_id),
        safe_preview: submission.safe_preview,
      },
      approval_tier: 'full',
      approval_status: 'pending',
      created_at: now,
      updated_at: now,
    }).returning({ id: agentActions.id });
    if (!created) throw new Error('APP_RUN_ILLEGAL_TRANSITION');
    return created.id;
  },
});

export class PostgresAppRunApprovalResolver {
  constructor(
    private readonly repository = new PostgresAppRunRepository(),
    private readonly liveAuthorization: AppRunApprovalLiveAuthorization = new PostgresAppRunLiveAuthorization(),
    private readonly now: () => Date = () => new Date(),
    private readonly receiptWriter: AppRunReceiptWriter = noOpAppRunReceiptWriter,
    private readonly attention: AppRunAttentionProjector = noOpAppRunAttentionProjector,
    private readonly attemptScheduler: AppRunAttemptScheduler = noOpAppRunAttemptScheduler,
  ) {}

  async approve(
    actionId: string,
    approverUserId: string,
    finalGuard?: (tx: AppRunTransaction) => Promise<void>,
  ): Promise<AppRunApprovalResolution> {
    const result = await db.transaction(tx => this.approveInTransaction(tx, actionId, approverUserId, finalGuard));
    await this.#resolveApprovalAttention(actionId, approverUserId);
    return result;
  }

  /** Internal trusted host composition; the caller owns commit and final authority. */
  async approveInTransaction(tx: AppRunTransaction, actionId: string, approverUserId: string,
    finalGuard?: (tx: AppRunTransaction) => Promise<void>): Promise<AppRunApprovalResolution> {
      const resolve = async (): Promise<AppRunApprovalResolution> => {
      const action = await this.#lockAction(tx, actionId);
      if (!action?.app_run_id || action.action !== APP_RUN_APPROVAL_ACTION) {
        return { status: 'error', code: 'NOT_FOUND', message: 'App Run approval was not found' };
      }
      let run = await this.repository.lockRun(tx, action.org_id, action.app_run_id);
      if (!run) return { status: 'error', code: 'NOT_FOUND', message: 'App Run approval was not found' };
      let requiresWebGuard = false;
      if (run.provider_kind === 'app_runtime') {
        const [version] = await tx.select({ protocol_version: appVersions.protocol_version }).from(appRuns)
          .innerJoin(appVersions, and(eq(appVersions.org_id, appRuns.org_id), eq(appVersions.id, appRuns.origin_app_version_id)))
          .where(and(eq(appRuns.org_id, run.org_id), eq(appRuns.id, run.id))).limit(1);
        requiresWebGuard = version?.protocol_version === '7';
        if (requiresWebGuard && !finalGuard) throw new AppRunError('APP_RUN_ACCESS_DENIED');
      }
      // Reviewed Runtime/native releases belong to their selected human owner.
      // A generic employee release also needs its personal owner's authority.
      const mayDirectEmployee = run.execution_actor_type !== 'agent_employee'
        || Boolean((await tx.select({ id: agentEmployees.id }).from(agentEmployees).where(and(
          eq(agentEmployees.org_id, action.org_id), eq(agentEmployees.id, run.execution_actor_id),
          personalWorkAllowedSql({ kind: 'operator', orgId: action.org_id, employeeId: run.execution_actor_id, actor: approverUserId }),
        )))[0]);
      if (appRunOwnerRefuses('approve', run, action.user_id, approverUserId, mayDirectEmployee)) {
        return { status: 'error', code: 'NOT_FOUND', message: 'App Run approval was not found' };
      }

      if ((run.provider_kind === 'native' || requiresWebGuard)
        && (run.state !== 'pending_approval' || run.execution_release_kind === 'approved')
        && !await this.liveAuthorization.authorizeApprovalInTransaction(tx, run, this.now())) {
        return { status: 'error', code: 'INVALID_STATE', message: 'App Run approval is no longer valid' };
      }
      let approvalTime: Date | undefined;
      const approvalClock = () => approvalTime ??= this.now();
      const step = appRunApproveStep(run, action, approvalClock);
      if (step === 'replay_approved') {
        // A replay keeps the original approver and approval time.
        await this.#markApproved(tx, action.id, action.approved_by_user_id ?? approverUserId, run, action.approved_at ?? undefined);
        await this.#writeApprovalReceipt(
          tx,
          action.id,
          run,
          { actor_type: 'human', user_id: action.approved_by_user_id ?? approverUserId },
          'approved',
          run.execution_released_at ?? this.now(),
        );
        await this.attemptScheduler.scheduleInTransaction(tx, run, this.now());
        return { status: 'approved', decidedElsewhere: true, message: alreadyApprovedMessage(action.approved_by_user_id, approverUserId), result: this.#safeResult(run, true) };
      }
      if (step === 'replay_rejected') {
        await this.#markRejected(tx, action.id);
        return { status: 'rejected', decidedElsewhere: true, message: ALREADY_DISMISSED_MESSAGE };
      }
      if (step === 'terminal') {
        await this.#markExpired(tx, action.id);
        return { status: 'error', code: 'INVALID_STATE', message: 'App Run approval is no longer valid' };
      }
      if (step === 'rejected') {
        return { status: 'rejected', decidedElsewhere: true, message: ALREADY_DISMISSED_MESSAGE };
      }
      if (step === 'expired') {
        return { status: 'error', code: 'INVALID_STATE', message: 'App Run approval is no longer valid' };
      }
      const approvalNow = approvalClock();
      if (
        step === 'stale'
        || !await this.liveAuthorization.authorizeApprovalInTransaction(tx, run, approvalNow)
      ) {
        await this.#expireForAccessChange(tx, action.id, run, approverUserId, approvalNow);
        return { status: 'error', code: 'INVALID_STATE', message: 'App Run authorization changed before approval' };
      }

      run = await this.repository.recordApprovedExecutionRelease(
        tx,
        run,
        { actor_type: 'human', user_id: approverUserId },
        approvalNow,
      );
      await this.#markApproved(tx, action.id, approverUserId, run);
      await this.#writeApprovalReceipt(
        tx,
        action.id,
        run,
        { actor_type: 'human', user_id: approverUserId },
        'approved',
        run.execution_released_at ?? this.now(),
      );
      await this.attemptScheduler.scheduleInTransaction(tx, run, approvalNow);
      return { status: 'approved', result: this.#safeResult(run, true) };
      };
      const resolved = await resolve();
      await finalGuard?.(tx);
      return resolved;
  }

  async reject(
    actionId: string,
    rejecterUserId: string,
  ): Promise<AppRunApprovalResolution> {
    const result = await db.transaction(async (tx): Promise<AppRunApprovalResolution> => {
      const action = await this.#lockAction(tx, actionId);
      if (!action?.app_run_id || action.action !== APP_RUN_APPROVAL_ACTION) {
        return { status: 'error', code: 'NOT_FOUND', message: 'App Run approval was not found' };
      }
      let run = await this.repository.lockRun(tx, action.org_id, action.app_run_id);
      if (!run) return { status: 'error', code: 'NOT_FOUND', message: 'App Run approval was not found' };
      if (appRunOwnerRefuses('reject', run, action.user_id, rejecterUserId)) {
        return { status: 'error', code: 'NOT_FOUND', message: 'App Run approval was not found' };
      }

      const step = appRunRejectStep(run, action);
      if (step === 'replay_approved') {
        await this.#markApproved(tx, action.id, action.approved_by_user_id ?? rejecterUserId, run, action.approved_at ?? undefined);
        return { status: 'approved', decidedElsewhere: true, message: alreadyApprovedMessage(action.approved_by_user_id, rejecterUserId, true), result: this.#safeResult(run, true) };
      }
      if (step === 'replay_rejected') {
        await this.#markRejected(tx, action.id);
        return { status: 'rejected', decidedElsewhere: true, message: ALREADY_DISMISSED_MESSAGE };
      }
      if (step === 'invalid') {
        await this.#markExpired(tx, action.id);
        return { status: 'error', code: 'INVALID_STATE', message: 'App Run approval is no longer valid' };
      }

      const now = this.now();
      await this.#markRejected(tx, action.id);
      run = await this.repository.transition(tx, {
        run,
        state: 'cancelled',
        actor: { actor_type: 'human', user_id: rejecterUserId },
        now,
        event_type: 'approval_resolved',
        error_code: 'APP_RUN_APPROVAL_REJECTED',
        safe_outcome: AppRunSafeOutcomeSchema.parse({
          success: false,
          provider_call_attempted: false,
          result_status: 'unavailable',
          error_code: 'APP_RUN_APPROVAL_REJECTED',
        }),
      });
      await this.#writeApprovalReceipt(
        tx,
        action.id,
        run,
        { actor_type: 'human', user_id: rejecterUserId },
        'rejected',
        run.terminal_at ?? now,
      );
      return { status: 'rejected' };
    });
    await this.#resolveApprovalAttention(actionId, rejecterUserId);
    return result;
  }

  /**
   * The review flags of App Run approvals for one viewer, by the rules this
   * resolver decides with (see `appRunReviewAuthority`). Reads only.
   */
  async reviewAuthority(orgId: string, viewerId: string, rows: readonly AppRunReviewRow[]) {
    const read = this.liveAuthorization.authorizeApprovalRead?.bind(this.liveAuthorization);
    return appRunReviewAuthority(orgId, viewerId, rows, read, this.now);
  }

  async #lockAction(tx: AppRunTransaction, actionId: string) {
    await tx.execute(sql`SELECT id FROM agent_actions WHERE id = ${actionId} FOR UPDATE`);
    const [action] = await tx.select().from(agentActions)
      .where(eq(agentActions.id, actionId)).limit(1);
    return action ?? null;
  }

  async #markApproved(
    tx: AppRunTransaction,
    actionId: string,
    approverUserId: string,
    run: AppRunSafeView,
    approvedAt?: Date,
  ): Promise<void> {
    await tx.update(agentActions).set({
      approval_status: 'approved',
      approved_at: approvedAt ?? this.now(),
      approved_by_user_id: approverUserId,
      result: this.#safeResult(run, true),
      error: null,
      updated_at: this.now(),
    }).where(eq(agentActions.id, actionId));
  }

  async #markRejected(tx: AppRunTransaction, actionId: string): Promise<void> {
    await tx.update(agentActions).set({
      approval_status: 'rejected',
      result: null,
      error: 'App Run approval rejected',
      updated_at: this.now(),
    }).where(eq(agentActions.id, actionId));
  }

  /** The caller holds the pending approval row, in the same order as approve. */
  async expireOnTakeoverInTx(
    tx: AppRunTransaction,
    action: Pick<typeof agentActions.$inferSelect, 'id' | 'org_id' | 'app_run_id'>,
    userId: string,
    reason: string,
  ) {
    const run = action.app_run_id ? await this.repository.lockRun(tx, action.org_id, action.app_run_id) : null;
    await this.#expireForAccessChange(tx, action.id, run, userId, this.now(), reason);
  }

  async #expireForAccessChange(tx: AppRunTransaction, actionId: string, run: AppRunSafeView | null, userId: string, now: Date, reason?: string) {
    await this.#markExpired(tx, actionId, reason);
    if (run?.state !== 'pending_approval') return;
    const actor = { actor_type: 'human', user_id: userId } as const;
    const expired = await this.repository.transition(tx, {
      run,
      state: 'expired',
      actor,
      now,
      event_type: 'approval_resolved',
      error_code: 'APP_RUN_AUTHORIZATION_STALE',
      safe_outcome: AppRunSafeOutcomeSchema.parse({
        success: false,
        provider_call_attempted: false,
        result_status: 'unavailable',
        error_code: 'APP_RUN_AUTHORIZATION_STALE',
      }),
    });
    await this.#writeApprovalReceipt(tx, actionId, expired, actor, 'expired', expired.terminal_at ?? now);
  }

  async #markExpired(tx: AppRunTransaction, actionId: string, reason = 'App Run authorization changed before approval'): Promise<void> {
    await tx.update(agentActions).set({
      approval_status: 'expired',
      result: null,
      error: reason,
      updated_at: this.now(),
    }).where(eq(agentActions.id, actionId));
  }

  #safeResult(run: AppRunSafeView, released: boolean): Record<string, unknown> {
    return {
      schema_version: APP_RUN_CONTRACT_VERSIONS.run,
      run_id: run.id,
      run_state: run.state,
      execution_released: released,
    };
  }

  async #writeApprovalReceipt(
    tx: AppRunTransaction,
    actionId: string,
    run: AppRunSafeView,
    actor: Readonly<{ actor_type: 'human'; user_id: string }>,
    decision: 'approved' | 'rejected' | 'expired',
    occurredAt: Date,
  ): Promise<void> {
    await this.receiptWriter.write(tx, {
      receipt_key: `approval:${actionId}`,
      receipt_kind: 'approval',
      run,
      actor,
      facts: { decision, action_id: actionId },
      occurred_at: occurredAt,
    });
  }

  async #resolveApprovalAttention(actionId: string, actorUserId: string): Promise<void> {
    try {
      const [action] = await db.select({
        org_id: agentActions.org_id,
        approval_status: agentActions.approval_status,
      }).from(agentActions).where(eq(agentActions.id, actionId)).limit(1);
      if (!action || action.approval_status === 'pending') return;
      await this.attention.resolveApproval(
        action.org_id,
        actionId,
        actorUserId,
        action.approval_status,
      );
    } catch (error) {
      console.warn('[app-runs] approval Attention resolution failed:');
    }
  }
}

export const postgresAppRunApprovalResolver = new PostgresAppRunApprovalResolver();
