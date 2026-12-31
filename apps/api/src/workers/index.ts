import { logId, logJobName, logNumber, logQueueName } from '../lib/log-metadata.js';
// PostgreSQL job workers — poll job_queue and dispatch leased jobs to handlers.
import {
  dequeueJob,
  completeJob,
  deferJob,
  failJob,
  ensureCronJob,
  cleanupStaleJobs,
  pruneFinishedJobs,
  queuesWithDueJobs,
  renewJobLease,
  RetryLaterJobError,
  QUEUE_NAMES,
  type DequeuedJob,
  type QueueName,
} from '../lib/queues.js';
import { sweepExpiredStagedAttachments } from '../lib/attachment-retention.js';
import { APP_AUTOMATIONS_ENABLED, APP_RUNS_ENABLED, isAppAttachmentBrokerEnabled, isAppResourceSyncSchedulerEnabled } from '../lib/env.js';
import { APP_RESOURCE_SYNC_SCAN_CRON, APP_RESOURCE_SYNC_SCAN_JOB, ensureAppResourceSyncScan } from '../lib/app-resource-sync-scanner.js';
import { APP_AUTOMATION_SCAN_CRON, APP_AUTOMATION_SCAN_INTERVAL_MS, APP_AUTOMATION_SCAN_JOB, ensureAppAutomationScan } from '../lib/app-automation-scan-progress.js';
import { MISSED_MAIL_EVERY_MS, MISSED_MAIL_JOB, missedMailDue } from '../lib/missed-mail.js';
import { GITHUB_SYNC_SCAN_JOB, GITHUB_SYNC_SCAN_MS, githubSyncIntervalMs } from './handlers/github-sync-schedule.js';
import { cronTriggerDue } from './handlers/trigger-dispatch.js';
import { appAutomationScanGoesOn, checkUpkeep, SCAN_CRON_KEYS, type RecurringKeys, type UpkeepDue } from './upkeep-check.js';
import type { JobHandler } from './types.js';
import { isPausedStart } from '../lib/paused-start.js';
import { PICTURE_PREVIEW_JOB } from '../lib/picture-preview.js';
import { captureJobError } from '../lib/telemetry/error-reporter.js';
import { QueueFallbackLook, QueuePollDispatcher, QueueWaker, resolveQueueWakeConfig } from '../lib/queue-wake.js';
import { and, inArray } from 'drizzle-orm';
import { jobQueue } from '@deft/db/schema';
import { connectQueueWakeListener, db } from '../lib/db.js';

// ─── Cron re-enqueue delays ───
const CRON_DELAYS: Record<string, number> = {
  'standup-generate': 5 * 60_000, // timezone-aware scan; durable run key prevents duplicates
  'nudge-check': 3600000,         // 1 hour
  'meeting-prep-check': 5 * 60_000, // overlapping 30-minute lookahead
  'people-graph': 86400000,       // 24 hours
  'manager-pulse': 86400000,      // 24 hours
  'burnout-detect': 86400000,     // 24 hours
  'weekly-digest': 604800000,     // 7 days
  'wiki-lint': 86400000,          // 24 hours
  'agent-heartbeat': 60000,       // 60 seconds (legacy — kept for rollout)
  // Single heartbeat scan for BYOA agents. The handler re-derives the
  // per-employee due set from
  // `last_heartbeat_at + heartbeat_interval_min`, so this is _scan_ cadence
  // not _fire_ cadence.
  'heartbeat-native': 5 * 60_000,
  'chat-observation-backfill': 5 * 60_000,
  'chat-knowledge-batch': 30 * 60_000,
  'attention-maintenance': 15 * 60_000,
  'app-automation-scan': 60_000,
  // Not here: the daily 'document-suggestion-expiry', 'document-history-retention'
  // and 'old-records-retention' passes key each day's run on its date
  // (`<job>:<yyyy-mm-dd>`, rule C1), so they schedule themselves (their
  // handlers, handlers/<job>.ts);
  // this map's occurrences reuse one key. reconcileRecurringJobs repairs their chains.
};

const CRON_KEYS: Record<string, string> = {
  'standup-generate': 'cron:standup',
  'nudge-check': 'cron:nudge',
  'meeting-prep-check': 'cron:meeting-prep',
  'people-graph': 'cron:people-graph',
  'manager-pulse': 'cron:manager-pulse',
  'burnout-detect': 'cron:burnout-detect',
  'weekly-digest': 'cron:weekly-digest',
  'wiki-lint': 'cron:wiki-lint',
  'agent-heartbeat': 'agent-heartbeat',
  'heartbeat-native': 'cron:heartbeat-native',
  'chat-observation-backfill': 'cron:chat-observation-backfill',
  'chat-knowledge-batch': 'cron:chat-knowledge-batch',
  'attention-maintenance': 'cron:attention-maintenance',
  'app-automation-scan': 'cron:app-automation-scan',
};

const RECURRING_CRON_JOBS = Object.entries(CRON_KEYS)
  .filter(([jobName]) => jobName !== 'agent-heartbeat' && jobName !== 'app-automation-scan');

/**
 * Scans that run only while they have something to do. The upkeep tick (at
 * most every 60 s) asks the database, or the clock, and queues the scan when
 * its answer is yes, no sooner than `everyMs` after the last one ended: due
 * work is found within the minute, and an idle server queues nothing. The
 * cron key keeps one occurrence active, as for the recurring jobs above.
 */
const ON_DEMAND_SCANS: Record<string, { cronKey: string; everyMs: number; onTheMark?: true; due(upkeep: UpkeepDue | null): boolean }> = {
  // Cron triggers (Task 8.7), once a kind's hour has come.
  'trigger-dispatch': { cronKey: SCAN_CRON_KEYS.cronTriggers, everyMs: 60_000, due: (upkeep) => upkeep?.cronTriggers ?? cronTriggerDue() },
  'ics-sync': { cronKey: SCAN_CRON_KEYS.calendarFeeds, everyMs: 60_000, due: (upkeep) => upkeep?.calendarFeeds ?? true },
  'app-integration-knowledge-repair': {
    cronKey: SCAN_CRON_KEYS.appKnowledge, everyMs: 60_000, due: (upkeep) => upkeep?.appKnowledge ?? true,
  },
  'agent-schedule-scan': { cronKey: SCAN_CRON_KEYS.agentSchedules, everyMs: 10_000, due: (upkeep) => upkeep?.agentSchedules ?? true },
  // On the quarter hour, so that 9:00 is 9:00 in every time zone.
  'app-date-reminders': { cronKey: SCAN_CRON_KEYS.appDateReminders, everyMs: 15 * 60_000, onTheMark: true, due: (upkeep) => upkeep?.appDateReminders ?? true },
  // Off when DEFT_GITHUB_SYNC_INTERVAL_MIN is 0/off.
  [GITHUB_SYNC_SCAN_JOB]: {
    cronKey: SCAN_CRON_KEYS.githubConnections, everyMs: GITHUB_SYNC_SCAN_MS,
    due: (upkeep) => githubSyncIntervalMs() > 0 && (upkeep?.githubConnections ?? true),
  },
  // Hosted workspaces only, once somebody confirmed their address.
  [MISSED_MAIL_JOB]: {
    cronKey: SCAN_CRON_KEYS.missedMail, everyMs: MISSED_MAIL_EVERY_MS, due: (upkeep) => missedMailDue() && (upkeep?.missedMail ?? true),
  },
};
/** When each on-demand scan last ended (performance.now()). */
const scanEndedAt = new Map<string, number>();

/** How long until this scan may run again; `onTheMark`: at the next whole `everyMs` of the clock. */
function scanWaitMs(jobName: string, everyMs: number, onTheMark = false): number {
  const endedAt = scanEndedAt.get(jobName);
  if (onTheMark && endedAt !== undefined) {
    const next = (Math.floor((Date.now() - (performance.now() - endedAt)) / everyMs) + 1) * everyMs;
    return Math.max(0, next - Date.now());
  }
  return endedAt === undefined ? 0 : Math.ceil(Math.max(0, endedAt + everyMs - performance.now()));
}

async function queueDueScans(upkeep: UpkeepDue | null): Promise<void> {
  for (const [jobName, scan] of Object.entries(ON_DEMAND_SCANS)) {
    if (!scan.due(upkeep)) continue;
    await ensureCronJob(QUEUE_NAMES.SCHEDULED_JOBS, jobName, scan.cronKey, {}, scanWaitMs(jobName, scan.everyMs, scan.onTheMark));
  }
  // Its row carries the traversal's progress, so it has its own insert.
  if (!upkeep || upkeep.automations) {
    await ensureAppAutomationScan({ mode: 'startup', delay_ms: scanWaitMs(APP_AUTOMATION_SCAN_JOB, APP_AUTOMATION_SCAN_INTERVAL_MS) });
  }
}

const DEFAULT_JOB_TIMEOUT_MS = 120_000;
const JOB_TIMEOUT_MS = Number.parseInt(process.env.DEFT_JOB_TIMEOUT_MS ?? String(DEFAULT_JOB_TIMEOUT_MS), 10);
const EXPLICIT_WORKER_POLL_INTERVAL = Boolean(process.env.DEFT_WORKER_POLL_INTERVAL_MS?.trim());
const WORKER_POLL_INTERVAL_MS = Math.max(1, Number.parseInt(process.env.DEFT_WORKER_POLL_INTERVAL_MS ?? '1000', 10));
const IDLE_POLL_MAX_INTERVAL_MS = EXPLICIT_WORKER_POLL_INTERVAL
  ? WORKER_POLL_INTERVAL_MS
  : Math.max(WORKER_POLL_INTERVAL_MS, 10_000);
// Wake on the queue's LISTEN channel and known run times, with a slow
// fallback poll (lib/queue-wake.ts). DEFT_WORKER_QUEUE_WAKE=off keeps the
// fixed WORKER_POLL_INTERVAL_MS loop above.
const QUEUE_WAKE = resolveQueueWakeConfig(process.env);
const WORKER_BATCH_SIZE = Math.max(1, Number.parseInt(process.env.DEFT_WORKER_BATCH_SIZE ?? '5', 10));
// Telling others about status changes leaves the database to people's requests.
const TASK_EFFECTS_BATCH_SIZE = 2;
// Each may wait ten seconds for a web address.
const WEB_SENDS_BATCH_SIZE = 2;
const JOB_LEASE_MS = Math.max(
  10_000,
  Number.parseInt(process.env.DEFT_JOB_LEASE_MS ?? '60000', 10),
);
const LEASE_RENEW_INTERVAL_MS = Math.max(1_000, Math.floor(JOB_LEASE_MS / 3));
/** The upkeep tick: at most half a lease, so a lost lease is found as soon. */
const STALE_CLEANUP_INTERVAL_MS = Math.max(5_000, Math.min(60_000, Math.floor(JOB_LEASE_MS / 2)));
/** When inFlight === 0 and the previous upkeep tick had no due work, slow down up to 2x (capped at 120s). */
const IDLE_STALE_CLEANUP_INTERVAL_MS = Math.min(120_000, Math.max(STALE_CLEANUP_INTERVAL_MS * 2, 60_000));
const RETENTION_SWEEP_INTERVAL_MS = Math.max(
  60_000,
  Number.parseInt(process.env.DEFT_JOB_RETENTION_SWEEP_MS ?? '3600000', 10),
);
const JOB_RETENTION_MS = Math.max(
  60_000,
  Number.parseInt(process.env.DEFT_JOB_RETENTION_MS ?? String(7 * 24 * 60 * 60_000), 10),
);
const WORKER_SHUTDOWN_TIMEOUT_MS = Math.max(
  1_000,
  Number.parseInt(process.env.DEFT_WORKER_SHUTDOWN_TIMEOUT_MS ?? '10000', 10),
);
const ATTENTION_PROJECTION_BATCH_SIZE = Math.max(
  WORKER_BATCH_SIZE,
  Number.parseInt(process.env.DEFT_ATTENTION_PROJECTION_BATCH_SIZE ?? '25', 10),
);

type HandlerResolver = (queueName: string, jobName: string) => Promise<JobHandler | null>;

export type WorkerProcessOverrides = {
  resolveHandler?: HandlerResolver;
  timeoutMs?: number;
  leaseMs?: number;
  renewIntervalMs?: number;
  recurrence?: { cronKey: string; delayMs: number } | null;
};

class JobTimeoutError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'JobTimeoutError';
  }
}

const activeControllers = new Map<string, {
  controller: AbortController;
  jobs: number;
  settled: Promise<void>;
  capacityReserved: boolean;
}>();
type TrackExecution = (settled: Promise<void>) => void;

async function runClaimedWork<T>(
  jobs: DequeuedJob[],
  label: string,
  work: (signal: AbortSignal) => Promise<T>,
  overrides?: WorkerProcessOverrides,
  trackExecution?: TrackExecution,
): Promise<T> {
  const configuredTimeoutMs = overrides?.timeoutMs ?? JOB_TIMEOUT_MS;
  // A hung reply must not hold its space forever when general job timeouts
  // are disabled. Other job kinds retain the operator's timeout setting.
  const timeoutMs = jobs.some((job) => job.name === 'agent-reply')
    && (!Number.isFinite(configuredTimeoutMs) || configuredTimeoutMs <= 0)
    ? DEFAULT_JOB_TIMEOUT_MS
    : configuredTimeoutMs;
  const leaseMs = overrides?.leaseMs ?? JOB_LEASE_MS;
  const renewIntervalMs = overrides?.renewIntervalMs
    ?? Math.max(1_000, Math.min(LEASE_RENEW_INTERVAL_MS, Math.floor(leaseMs / 3)));
  const executionId = crypto.randomUUID();
  const controller = new AbortController();
  let renewalSettled: Promise<void> = Promise.resolve();
  // Keep tracking the underlying handler after Promise.race returns. Most
  // handlers are not cancellation-aware yet, so shutdown health must not call
  // an ignored AbortSignal "finished".
  const workPromise = Promise.resolve().then(() => work(controller.signal));
  const settled = workPromise.then(
    () => undefined,
    () => undefined,
  ).finally(() => {
    activeControllers.delete(executionId);
  });
  activeControllers.set(executionId, { controller, jobs: jobs.length, settled, capacityReserved: !!trackExecution });
  trackExecution?.(settled.then(() => renewalSettled));

  let timeout: ReturnType<typeof setTimeout> | undefined;
  let renewalInFlight = false;
  const renewal = setInterval(() => {
    if (renewalInFlight || controller.signal.aborted) return;
    renewalInFlight = true;
    renewalSettled = Promise.all(jobs.map((job) => renewJobLease(job.id, job.lockToken, leaseMs)))
      .then((renewed) => {
        if (renewed.some((owned) => !owned) && !controller.signal.aborted) {
          controller.abort(new Error(`${label} lost its job lease`));
        }
      })
      .catch((err) => {
        console.warn(`[worker] Lease renewal failed for ${logJobName(jobs[0]?.name)} (${logNumber(jobs.length)} jobs)`);
      })
      .finally(() => {
        renewalInFlight = false;
      });
  }, renewIntervalMs);
  renewal.unref?.();

  const aborted = new Promise<never>((_, reject) => {
    controller.signal.addEventListener('abort', () => {
      const reason = controller.signal.reason;
      reject(reason instanceof Error ? reason : new Error(`${label} aborted`));
    }, { once: true });
  });

  if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
    timeout = setTimeout(() => {
      controller.abort(new JobTimeoutError(`${label} timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    timeout.unref?.();
  }

  try {
    return await Promise.race([workPromise, aborted]);
  } finally {
    if (timeout) clearTimeout(timeout);
    clearInterval(renewal);
    // Scanner SQL has server-enforced limits and cooperative transaction
    // rollback. Keep its worker slot until that bounded rollback has settled;
    // otherwise a timed-out scan could overlap with its replacement.
    if (jobs.length > 0 && jobs.every(job => job.name === 'app-automation-scan')) {
      await settled;
    }
  }
}

// ─── Lazy-loaded handler registry ───
async function getAgentJobHandler(jobName: string): Promise<JobHandler | null> {
  switch (jobName) {
    case 'agent-reply': {
      const mod = await import('./handlers/agent-reply.js');
      return mod.handleAgentReply;
    }
    case 'defty-document-notice': {
      const mod = await import('./handlers/defty-document-notice.js');
      return mod.handleDeftyDocumentNotice;
    }
    case 'observe-chat-message': {
      const mod = await import('./handlers/observe-chat-message.js');
      return mod.handleObserveChatMessage;
    }
    case 'task-extract': {
      const mod = await import('./handlers/task-extract.js');
      return mod.handleTaskExtract;
    }
    case 'cross-reference': {
      const mod = await import('./handlers/cross-reference.js');
      return mod.handleCrossReference;
    }
    case 'native-mention-reconcile': {
      const mod = await import('./handlers/native-mentions.js');
      return mod.handleNativeMentionReconcile;
    }
    case 'native-mention-publish': {
      const mod = await import('./handlers/native-mentions.js');
      return mod.handleNativeMentionPublish;
    }
    case 'native-mention-deliver': {
      const mod = await import('./handlers/native-mentions.js');
      return mod.handleNativeMentionDeliver;
    }
    case 'wiki-page-notices': {
      const mod = await import('./handlers/wiki-page-notices.js');
      return mod.handleWikiPageNotices;
    }
    case 'embed-content': {
      const mod = await import('./handlers/embed-content.js');
      return mod.handleEmbedContent;
    }
    case 'document-attachments-reconcile': {
      const mod = await import('./handlers/document-attachments-reconcile.js');
      return mod.handleDocumentAttachmentsReconcile;
    }
    case 'picture-preview': {
      const mod = await import('./handlers/picture-preview.js');
      return mod.handlePicturePreview;
    }
    case 'memory-extract': {
      const mod = await import('./handlers/memory-extract.js');
      return mod.handleMemoryExtract;
    }
    case 'memory-capture': {
      const mod = await import('./handlers/memory-capture.js');
      return mod.handleMemoryCapture;
    }
    case 'chat-knowledge-batch': {
      const mod = await import('./handlers/chat-knowledge-batch.js');
      return mod.handleChatKnowledgeBatch;
    }
    case 'blocked-alert': {
      const mod = await import('./handlers/blocked-alert.js');
      return mod.handleBlockedAlert;
    }
    case 'duplicate-detect': {
      const mod = await import('./handlers/duplicate-detect.js');
      return mod.handleDuplicateDetect;
    }
    case 'clip-process': {
      const mod = await import('./handlers/clip-process.js');
      return mod.handleClipProcess;
    }
    case 'agent-employee-message': {
      const mod = await import('./handlers/agent-employee-message.js');
      return mod.handleAgentEmployeeMessage;
    }
    case 'agent-delivery-line': {
      const mod = await import('../lib/agent-delivery-line.js');
      return async (job) => { await mod.refreshDeliveryLine((job.data as { eventId: string }).eventId); };
    }
    case 'agent-employee-task': {
      const mod = await import('./handlers/agent-employee-task.js');
      return mod.handleAgentEmployeeTask;
    }
    case 'plan-executor': {
      const mod = await import('./handlers/plan-executor.js');
      return mod.handlePlanExecutor;
    }
    case 'agent-employee-trigger': {
      const mod = await import('./handlers/agent-employee-trigger.js');
      return mod.handleAgentEmployeeTrigger;
    }
    case 'employee-trigger': {
      // Phase 6 — synthetic TriggerInvocation dispatcher. Receives cron-
      // and webhook-originated jobs enqueued by existing handlers when
      // an employee subscribes to that trigger kind.
      const mod = await import('./handlers/employee-trigger.js');
      return mod.handleEmployeeTrigger;
    }
    case 'agent-schedule-run': {
      const mod = await import('./handlers/agent-schedule-run.js');
      return mod.handleAgentScheduleRun;
    }
    case 'workflow-execute': {
      // Task 5.7 — basic workflows executor. Runs the actions for a
      // workflow_rule whose trigger matched against a single
      // task.
      const mod = await import('./handlers/workflow-execute.js');
      return mod.handleWorkflowExecute;
    }
    case 'app-run-attempt': {
      const mod = await import('../lib/app-run-worker-handler.js');
      return mod.handleAppRunAttempt;
    }
    case 'app-run-attention': {
      const mod = await import('../lib/app-run-maintenance-attention.js');
      return mod.handleAppRunAttention;
    }
    case 'app-public-ingress': {
      const mod = await import('../lib/app-public-worker-handler.js');
      return mod.handleAppPublicIngress;
    }
    case 'certification-noop': {
      // Synthetic 60-person certification intentionally measures queue claim,
      // completion, and recovery without invoking a product side effect.
      return async () => {};
    }
    default:
      return null;
  }
}

async function getScheduledJobHandler(jobName: string): Promise<JobHandler | null> {
  switch (jobName) {
    case 'app-integration-knowledge':
    case 'app-integration-knowledge-repair': {
      return (await import('../lib/app-integration-capture-service.js')).handleAppIntegrationKnowledge;
    }
    case 'app-resource-sync-scan': {
      const mod = await import('./handlers/app-resource-sync-scan.js');
      return mod.handleAppResourceSyncScan;
    }
    case 'app-automation-scan': {
      const mod = await import('./handlers/app-automation-scan.js');
      return mod.handleAppAutomationScan;
    }
    case 'app-automation-fire': {
      const mod = await import('./handlers/app-automation-fire.js');
      return mod.handleAppAutomationFire;
    }
    case 'chat-knowledge-batch': {
      const mod = await import('./handlers/chat-knowledge-batch.js');
      return mod.handleChatKnowledgeBatch;
    }
    case 'standup-generate': {
      const mod = await import('./handlers/standup-generate.js');
      return mod.handleStandupGenerate;
    }
    case 'nudge-check': {
      const mod = await import('./handlers/nudge-check.js');
      return mod.handleNudgeCheck;
    }
    case 'meeting-prep-check': {
      const mod = await import('./handlers/meeting-prep-check.js');
      return mod.handleMeetingPrepCheck;
    }
    case 'people-graph': {
      const mod = await import('./handlers/people-graph.js');
      return mod.handlePeopleGraph;
    }
    case 'manager-pulse': {
      const mod = await import('./handlers/manager-pulse.js');
      return mod.handleManagerPulse;
    }
    case 'burnout-detect': {
      const mod = await import('./handlers/burnout-detect.js');
      return mod.handleBurnoutDetect;
    }
    case 'weekly-digest': {
      const mod = await import('./handlers/weekly-digest.js');
      return mod.handleWeeklyDigest;
    }
    case 'wiki-lint': {
      const mod = await import('./handlers/wiki-lint.js');
      return mod.handleWikiLint;
    }
    case 'agent-daily-reset': {
      const mod = await import('./handlers/agent-daily-reset.js');
      return mod.handleAgentDailyReset;
    }
    case 'reminder-fire': {
      // Block 0.4 — fires a single reminder row. Enqueued by
      // POST /api/reminders with delay = remind_at - now. Rehydrated at
      // startup for reminders that survived a restart.
      const mod = await import('./handlers/reminder-fire.js');
      return mod.reminderFireHandler;
    }
    case 'event-reminder-fire': {
      const mod = await import('./handlers/event-reminder-fire.js');
      return mod.eventReminderFireHandler;
    }
    case 'event-reminder-zone': {
      const mod = await import('./handlers/event-reminder-fire.js');
      return mod.eventReminderZoneHandler;
    }
    case 'scheduled-message-send': {
      const mod = await import('./handlers/scheduled-message-send.js');
      return mod.handleScheduledMessageSend;
    }
    case 'agent-schedule-scan': {
      const mod = await import('./handlers/agent-schedule-scan.js');
      return mod.handleAgentScheduleScan;
    }
    case 'agent-heartbeat':
    case 'heartbeat-native': {
      // Single heartbeat scan for BYOA agents — queues an
      // `agent_actions` row that the BYOA client picks up via
      // `poll_pending_work`.
      const mod = await import('./handlers/agent-employee-heartbeat.js');
      return mod.handleAgentEmployeeHeartbeat;
    }
    case 'trigger-dispatch': {
      // Task 8.7 — cron/webhook/event fan-out for employees subscribed
      // to a given trigger_kind.
      const mod = await import('./handlers/trigger-dispatch.js');
      return mod.handleTriggerDispatch;
    }
    case 'ics-sync': {
      // ICS calendar feed sync — fetch all due ics_subscriptions, parse,
      // upsert events with source='ics'.
      const mod = await import('./handlers/ics-sync.js');
      return mod.handleIcsSync;
    }
    case 'github-sync-scan': {
      const mod = await import('./handlers/github-sync-schedule.js');
      return mod.handleGitHubSyncScan;
    }
    case 'github-sync-connection': {
      const mod = await import('./handlers/github-sync-schedule.js');
      return mod.handleGitHubSyncConnection;
    }
    case 'chat-observation-backfill': {
      const mod = await import('./handlers/chat-observation-backfill.js');
      return mod.handleChatObservationBackfill;
    }
    case 'attention-maintenance': {
      const mod = await import('./handlers/attention-maintenance.js');
      return mod.handleAttentionMaintenance;
    }
    case 'stopped-agent-work-sweep': {
      const { sweepStoppedAgentWork } = await import('../lib/agent-stopped-work.js');
      return async (job) => {
        const orgId = typeof job.data?.orgId === 'string' && job.data.orgId ? job.data.orgId : undefined;
        await sweepStoppedAgentWork(orgId ? { orgId } : undefined);
      };
    }
    case 'document-suggestion-expiry': {
      const mod = await import('./handlers/document-suggestion-expiry.js');
      return mod.handleDocumentSuggestionExpiry;
    }
    case 'document-history-retention': {
      const mod = await import('./handlers/document-history-retention.js');
      return mod.handleDocumentHistoryRetention;
    }
    case 'old-records-retention': {
      const mod = await import('./handlers/old-records-retention.js');
      return mod.handleOldRecordsRetention;
    }
    case 'deleted-app-erase': {
      const mod = await import('./handlers/deleted-app-erase.js');
      return mod.handleDeletedAppErase;
    }
    case 'document-suggestion-expired-notice': {
      const mod = await import('./handlers/document-suggestion-expired-notice.js');
      return mod.handleDocumentSuggestionExpiredNotice;
    }
    case 'document-notice': {
      const mod = await import('./handlers/document-notice.js');
      return mod.handleDocumentNotice;
    }
    case 'app-integration-notification': {
      const mod = await import('../lib/app-integration-notification-service.js');
      return mod.handleAppIntegrationNotification;
    }
    case 'attention-delivery': {
      const mod = await import('./handlers/attention-delivery.js');
      return mod.handleAttentionDelivery;
    }
    case 'attention-wake': {
      const mod = await import('./handlers/attention-wake.js');
      return mod.handleAttentionWake;
    }
    case 'message-alerts': {
      const mod = await import('./handlers/message-alerts.js');
      return mod.handleMessageAlerts;
    }
    case 'app-date-reminders': {
      const mod = await import('./handlers/app-date-reminders.js');
      return mod.handleAppDateReminders;
    }
    case 'missed-mail': {
      const mod = await import('./handlers/missed-mail.js');
      return mod.handleMissedMail;
    }
    case 'notification-attention-sync': {
      const mod = await import('./handlers/notification-attention-sync.js');
      return mod.handleNotificationAttentionSync;
    }
    default:
      return null;
  }
}

export async function _getScheduledJobHandlerForTest(jobName: string): Promise<JobHandler | null> {
  return getScheduledJobHandler(jobName);
}

export async function _getAgentJobHandlerForTest(jobName: string): Promise<JobHandler | null> {
  return getAgentJobHandler(jobName);
}

async function getHandler(queueName: string, jobName: string): Promise<JobHandler | null> {
  if (queueName === QUEUE_NAMES.AGENT_JOBS) return getAgentJobHandler(jobName);
  if (queueName === QUEUE_NAMES.SCHEDULED_JOBS) return getScheduledJobHandler(jobName);
  if (queueName === QUEUE_NAMES.TASK_EFFECTS && jobName === 'task-status-effects') {
    return (await import('./handlers/task-status-effects.js')).handleTaskStatusEffects;
  }
  if (queueName === QUEUE_NAMES.WEB_SENDS && jobName === 'task-rule-web-send') {
    return (await import('./handlers/task-rule-web-send.js')).handleTaskRuleWebSend;
  }
  return null;
}

async function processDequeuedJob(
  queueName: string,
  job: DequeuedJob,
  overrides?: WorkerProcessOverrides,
  trackExecution?: TrackExecution,
): Promise<void> {
  let settledOwned = false;
  let succeeded = false;
  try {
    const handler = await (overrides?.resolveHandler ?? getHandler)(queueName, job.name);
    if (!handler) {
      const reason = `Unknown ${queueName} job: ${job.name}`;
      const settled = await failJob(job.id, job.lockToken, reason, { terminal: true });
      settledOwned = settled;
      if (settled) console.error(`[worker] Unknown ${logQueueName(queueName)} job ${logJobName(job.name)}; terminal-failed ${logId(job.id.slice(0, 8))}`);
      return;
    }

    await runClaimedWork(
      [job],
      `Job ${job.name} (${job.id.slice(0, 8)})`,
      async (signal) => {
        const runtimeJob = {
          id: job.id,
          name: job.name,
          data: job.data,
          attempts: job.attempts,
          lockToken: job.lockToken,
          leaseExpiresAt: job.lockExpiresAt,
          signal,
          orgId: job.orgId,
          cronKey: job.cronKey,
        };
        await handler(runtimeJob);
      },
      overrides,
      trackExecution,
    );
    const settled = await completeJob(job.id, job.lockToken);
    settledOwned = settled;
    succeeded = settled;
    if (settled) {
      console.log(`[worker] Job ${logJobName(job.name)} (${logId(job.id.slice(0, 8))}) completed`);
    } else {
      console.warn(`[worker] Job ${logJobName(job.name)} (${logId(job.id.slice(0, 8))}) finished after losing its lease`);
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (err instanceof RetryLaterJobError) {
      const settled = await deferJob(job.id, job.lockToken, message, err.delayMs);
      if (settled) console.warn(`[worker] Job ${logJobName(job.name)} deferred:`);
      return;
    }
    // Hosted cells: a scrubbed error event (lib/telemetry). A no-op otherwise.
    captureJobError(job.name, err);
    // Until every handler cooperatively cancels its I/O, retrying immediately
    // after a timeout can overlap with the still-running original promise.
    // Terminal-fail the occurrence; operators can inspect/replay it explicitly.
    const settled = await failJob(job.id, job.lockToken, message, {
      terminal: err instanceof JobTimeoutError,
    });
    settledOwned = settled;
    if (settled) console.error(`[worker] Job ${logJobName(job.name)} failed:`);
  } finally {
    if (job.name === 'app-automation-scan' && job.cronKey === APP_AUTOMATION_SCAN_CRON) {
      if (settledOwned) {
        scanEndedAt.set(job.name, performance.now());
        // With nothing left to scan and its pass finished the chain ends; the upkeep tick starts it again (queueDueScans).
        try {
          if (!succeeded || await appAutomationScanGoesOn(job.id)) {
            await ensureAppAutomationScan({ mode: succeeded ? 'success' : 'failure', completed_job_id: job.id });
          }
        }
        catch { console.warn('[worker] Could not schedule next automation scan'); }
      }
    }
    if (job.name === APP_RESOURCE_SYNC_SCAN_JOB) {
      try { await ensureAppResourceSyncScan(); }
      catch { console.warn('[worker] Could not schedule next resource sync scan'); }
    }
    // A terminally failed occurrence must not stop its recurring chain. If the
    // failure is retryable, the active-cron constraint leaves the retry as the
    // sole occurrence and this insert becomes a no-op.
    if (job.cronKey && ON_DEMAND_SCANS[job.name]) scanEndedAt.set(job.name, performance.now());
    const recurrence = job.name === 'app-automation-scan' && (!APP_AUTOMATIONS_ENABLED || job.cronKey === APP_AUTOMATION_SCAN_CRON)
      ? null
      : overrides?.recurrence !== undefined
      ? overrides.recurrence
      : job.cronKey && CRON_DELAYS[job.name]
        ? { cronKey: job.cronKey, delayMs: CRON_DELAYS[job.name]! }
        : null;
    if (recurrence) {
      try {
        await ensureCronJob(
          queueName as QueueName,
          job.name,
          recurrence.cronKey,
          {},
          recurrence.delayMs,
        );
      } catch (err) {
        console.warn(`[worker] Could not schedule the next ${logJobName(job.name)} occurrence:`);
      }
    }
  }
}

async function processAttentionProjectionGroup(
  queueName: string,
  jobs: DequeuedJob[],
  overrides?: WorkerProcessOverrides,
  trackExecution?: TrackExecution,
): Promise<void> {
  const notificationIds = Array.from(new Set(jobs.flatMap((job) =>
    Array.isArray(job.data?.notificationIds) ? job.data.notificationIds : [],
  )));
  const timestamps = jobs
    .map((job) => typeof job.data?.enqueuedAt === 'string' ? Date.parse(job.data.enqueuedAt) : Number.NaN)
    .filter(Number.isFinite);
  const merged = {
    id: jobs[0]!.id,
    name: 'notification-attention-sync',
    attempts: Math.max(...jobs.map((job) => job.attempts)),
    data: {
      orgId: jobs[0]!.data?.orgId,
      notificationIds,
      enqueuedAt: timestamps.length > 0 ? new Date(Math.min(...timestamps)).toISOString() : undefined,
    },
  };
  try {
    const handler = await (overrides?.resolveHandler ?? getHandler)(queueName, merged.name);
    if (!handler) {
      await Promise.all(jobs.map((job) => failJob(
        job.id,
        job.lockToken,
        `Unknown ${queueName} job: ${merged.name}`,
        { terminal: true },
      )));
      return;
    }

    await runClaimedWork(
      jobs,
      `Job group ${merged.name} (${jobs.length} jobs)`,
      async (signal) => {
        const runtimeJob = { ...merged, signal };
        await handler(runtimeJob);
      },
      overrides,
      trackExecution,
    );
    const settled = await Promise.all(jobs.map((job) => completeJob(job.id, job.lockToken)));
    const settledCount = settled.filter(Boolean).length;
    console.log(`[worker] Job group ${logJobName(merged.name)} settled ${logNumber(settledCount)}/${logNumber(jobs.length)} jobs`);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    captureJobError(merged.name, err);
    await Promise.all(jobs.map((job) => failJob(job.id, job.lockToken, message, {
      terminal: err instanceof JobTimeoutError,
    })));
    console.error(`[worker] Job group ${logJobName(merged.name)} failed:`);
  }
}

const reservedQueueSlots = new Map<QueueName, number>();
/** Picture previews are made one at a time (lib/picture-preview.ts): one runs and
 * the next waits beside it, so they follow each other at once. Any more stay
 * unclaimed in the queue. A preview is also never claimed for the last free
 * slot (see pollQueueBatch), so previews beside one workspace's replies
 * (lib/agent-reply-limit.ts) leave that slot for other work. A preview that
 * already runs when the replies come may finish: it is short. */
const MAX_PREVIEW_SLOTS = Math.max(1, Math.min(2, WORKER_BATCH_SIZE - 1));
let previewSlots = 0;
/** A last-slot claim that left previews out found nothing while none ran: the
 * agent-jobs queue's next claim that may take a preview asks for one first, so
 * the replies of one busy workspace cannot keep a waiting preview out forever. */
let previewTurn = false;
const processingInFlight = new Set<Promise<void>>();

function releaseQueueSlots(queueName: QueueName, count: number): void {
  const remaining = (reservedQueueSlots.get(queueName) ?? 0) - count;
  if (remaining > 0) reservedQueueSlots.set(queueName, remaining);
  else reservedQueueSlots.delete(queueName);
}

function launchClaimedGroup(queueName: QueueName, jobs: DequeuedJob[], grouped: boolean,
  overrides?: WorkerProcessOverrides): Promise<void> {
  const executions: Promise<void>[] = [];
  const track: TrackExecution = settled => { executions.push(settled); };
  const processing = (grouped
    ? processAttentionProjectionGroup(queueName, jobs, overrides, track)
    : processDequeuedJob(queueName, jobs[0]!, overrides, track))
    .catch(error => { console.warn(`[workers] ${logQueueName(queueName)} settlement failed:`); });
  // Timeout may settle a delivery before its handler cooperates. Capacity is
  // retained until BOTH queue settlement and all underlying work settle.
  const lifecycle = processing.then(async () => { await Promise.all(executions); }).finally(() => {
    releaseQueueSlots(queueName, jobs.length);
    if (jobs[0]!.name === PICTURE_PREVIEW_JOB) previewSlots -= 1;
    processingInFlight.delete(lifecycle);
    lastPollAt = new Date();
    // With the wake listener, a freed slot polls only when the queue's last
    // poll stopped at capacity (work may be waiting for it). A reply whose
    // space just freed is woken by its completion's own notice.
    if (queueWaker) pollDispatcher.released(queueName);
  });
  processingInFlight.add(lifecycle);
  return processing;
}

function queueBatchSize(queueName: QueueName): number {
  if (queueName === QUEUE_NAMES.SCHEDULED_JOBS) return ATTENTION_PROJECTION_BATCH_SIZE;
  if (queueName === QUEUE_NAMES.WEB_SENDS) return Math.min(WEB_SENDS_BATCH_SIZE, WORKER_BATCH_SIZE);
  return queueName === QUEUE_NAMES.TASK_EFFECTS ? Math.min(TASK_EFFECTS_BATCH_SIZE, WORKER_BATCH_SIZE) : WORKER_BATCH_SIZE;
}

/** Resolves true when the poll stopped at capacity (work may be waiting), or left previews out (over their limit, or only the last slot free). */
async function pollQueueBatch(
  queueName: QueueName,
  opts?: { claimWhenStopped?: boolean; processOverrides?: WorkerProcessOverrides; backgroundDispatch?: boolean },
): Promise<boolean> {
  const jobs: DequeuedJob[] = [];
  const batchSize = queueBatchSize(queueName);
  const free = batchSize - (reservedQueueSlots.get(queueName) ?? 0);
  if (free <= 0) return true; // Full capacity is not a heartbeat or a dequeue.
  let claimError: unknown;
  let full = true; // until a claim comes back empty
  for (let i = 0; i < free; i += 1) {
    if (!workersRunning && !opts?.claimWhenStopped) { full = false; break; }
    if ((reservedQueueSlots.get(queueName) ?? 0) >= batchSize) break;
    reservedQueueSlots.set(queueName, (reservedQueueSlots.get(queueName) ?? 0) + 1);
    try {
      // The slot reserved above is the last free one: not for a preview, unless it is the only slot there is.
      const lastSlot = batchSize > 1 && (reservedQueueSlots.get(queueName) ?? 0) >= batchSize;
      const previewsFull = previewSlots >= MAX_PREVIEW_SLOTS || lastSlot;
      const leaseMs = opts?.processOverrides?.leaseMs ?? JOB_LEASE_MS;
      let job: DequeuedJob | null = null;
      if (previewTurn && !previewsFull && queueName === QUEUE_NAMES.AGENT_JOBS) {
        previewTurn = false;
        job = await dequeueJob(queueName, { leaseMs, jobName: PICTURE_PREVIEW_JOB });
      }
      job ??= await dequeueJob(queueName, {
        leaseMs,
        ...(previewsFull ? { exceptJobName: PICTURE_PREVIEW_JOB } : {}),
      });
      if (!job) {
        releaseQueueSlots(queueName, 1);
        full = previewsFull && queueName === QUEUE_NAMES.AGENT_JOBS;
        if (full && lastSlot && previewSlots === 0) previewTurn = true;
        break;
      }
      if (job.name === PICTURE_PREVIEW_JOB) previewSlots += 1;
      jobs.push(job);
    } catch (error) {
      releaseQueueSlots(queueName, 1); claimError = error; break;
    }
  }
  if (jobs.length === 0) {
    if (claimError) throw claimError;
    if (workersRunning || opts?.claimWhenStopped) {
      lastPollAt = new Date();
      lastTickAt = lastPollAt;
    }
    return full;
  }
  idlePollIntervalMs = WORKER_POLL_INTERVAL_MS;
  queueWaker?.resetDisconnectedBackoff();
  lastTickAt = new Date();
  const projectionGroups = new Map<string, DequeuedJob[]>();
  const ordinaryJobs: DequeuedJob[] = [];
  for (const job of jobs) {
    // A room message's job says which message it shows (lib/room-notices.ts): it runs by itself, with its own data.
    if (job.name !== 'notification-attention-sync' || job.data?.roomMessage) {
      ordinaryJobs.push(job);
      continue;
    }
    const orgId = typeof job.data?.orgId === 'string' ? job.data.orgId : `invalid:${job.id}`;
    const group = projectionGroups.get(orgId) ?? [];
    group.push(job);
    projectionGroups.set(orgId, group);
  }
  const processing = [
    ...ordinaryJobs.map((job) => launchClaimedGroup(queueName, [job], false, opts?.processOverrides)),
    ...Array.from(projectionGroups.values()).map((group) =>
      launchClaimedGroup(queueName, group, true, opts?.processOverrides)),
  ];
  if (!opts?.backgroundDispatch) await Promise.all(processing);
  if (claimError) throw claimError;
  return full;
}

export async function _processDequeuedJobForTest(
  queueName: QueueName,
  job: DequeuedJob,
  overrides?: WorkerProcessOverrides,
): Promise<void> {
  await processDequeuedJob(queueName, job, overrides);
}

export async function _pollQueueBatchForTest(
  queueName: QueueName,
  overrides?: WorkerProcessOverrides,
  opts?: { backgroundDispatch?: boolean },
): Promise<boolean> {
  let full = false;
  while (pollInFlight.has(queueName)) await pollInFlight.get(queueName);
  const promise = pollQueueBatch(queueName, { ...opts, claimWhenStopped: true, processOverrides: overrides })
    .then((stopped) => { full = stopped; })
    .finally(() => { if (pollInFlight.get(queueName) === promise) pollInFlight.delete(queueName); });
  pollInFlight.set(queueName, promise);
  await promise;
  return full;
}

/** Forgets that a preview is due the next free slot, so one test does not reach into the next. */
export function _resetPreviewTurnForTest(): void {
  previewTurn = false;
}

// ─── Lifecycle ───
let pollingInterval: ReturnType<typeof setTimeout> | null = null;
let queueWaker: QueueWaker | null = null;
let staleCleanupInterval: ReturnType<typeof setTimeout> | null = null;
let retentionInterval: ReturnType<typeof setInterval> | null = null;
let workersRunning = false;
let workerStartedAt: Date | null = null;
let lastPollAt: Date | null = null;
let lastTickAt: Date | null = null;
let idlePollIntervalMs = WORKER_POLL_INTERVAL_MS;
let lastUpkeepIdle = false;
let startingPromise: Promise<void> | null = null;
let stoppingPromise: Promise<void> | null = null;
const pollInFlight = new Map<QueueName, Promise<void>>();
/** Claim polls: one per queue in flight, wakes coalesced, a failed poll
 * retried after 1 s while the waker runs (logged once per failure streak),
 * and a freed slot polls only after a poll that stopped at capacity. */
const pollDispatcher = new QueuePollDispatcher<QueueName>({
  inFlight: pollInFlight,
  run: (queueName) => pollQueueBatch(queueName, { backgroundDispatch: true }),
  isRunning: () => workersRunning,
  retryOnFailure: () => queueWaker !== null,
  onFailing: (queueName) => console.warn(`[workers] ${logQueueName(queueName)} poll failed; retrying until it succeeds`),
  onRecovered: (queueName) => console.log(`[workers] ${logQueueName(queueName)} poll recovered`),
});
/** The wake mode's fallback poll: one read for every queue, then claims only where a job is due. */
const fallbackLook = new QueueFallbackLook<QueueName>({
  look: queuesWithDueJobs,
  poll: (queueName) => dispatchPoll(queueName, true),
  busy: (queueName) => pollInFlight.has(queueName)
    || (reservedQueueSlots.get(queueName) ?? 0) >= queueBatchSize(queueName),
  isRunning: () => workersRunning,
  onLooked: () => {
    lastPollAt = new Date();
    lastTickAt = lastPollAt;
  },
  track: (look) => { void trackBackground(look); },
});
const backgroundInFlight = new Set<Promise<unknown>>();

function trackBackground<T>(promise: Promise<T>): Promise<T> {
  backgroundInFlight.add(promise);
  void promise.finally(() => backgroundInFlight.delete(promise));
  return promise;
}

/** Every key reconcileRecurringJobs keeps queued; with all of them present it changes nothing. */
async function recurringKeys(): Promise<RecurringKeys> {
  const [reset, expiry, retention, oldRecords, deletedApps] = await Promise.all([
    import('./handlers/agent-daily-reset.js'),
    import('./handlers/document-suggestion-expiry.js'),
    import('./handlers/document-history-retention.js'),
    import('./handlers/old-records-retention.js'),
    import('./handlers/deleted-app-erase.js'),
  ]);
  const now = new Date();
  return {
    cron: [
      ...RECURRING_CRON_JOBS.map(([, key]) => key),
      ...(isAppResourceSyncSchedulerEnabled() ? [APP_RESOURCE_SYNC_SCAN_CRON] : []),
      reset.agentDailyResetKey(now),
    ],
    dedupe: [
      expiry.documentSuggestionExpiryKey(expiry.nextDocumentSuggestionExpiryRun(now)),
      retention.documentHistoryRetentionKey(retention.nextDocumentHistoryRetentionRun(now)),
      oldRecords.oldRecordsRetentionKey(oldRecords.nextOldRecordsRetentionRun(now)),
      deletedApps.deletedAppEraseKey(deletedApps.nextDeletedAppEraseRun(now)),
    ],
  };
}

async function reconcileRecurringJobs(): Promise<void> {
  await ensureAppResourceSyncScan();
  await import('./handlers/agent-daily-reset.js').then((mod) => mod.ensureAgentDailyReset());
  // The next day's suggestion expiry pass (its day's key: a no-op once queued).
  await import('./handlers/document-suggestion-expiry.js').then((mod) => mod.ensureDocumentSuggestionExpiry());
  // The next day's history retention pass, likewise.
  await import('./handlers/document-history-retention.js').then((mod) => mod.ensureDocumentHistoryRetention());
  // The next day's clean-up of old notices and logs, likewise.
  await import('./handlers/old-records-retention.js').then((mod) => mod.ensureOldRecordsRetention());
  // The next day's clean-up of deleted apps, likewise.
  await import('./handlers/deleted-app-erase.js').then((mod) => mod.ensureDeletedAppErase());
  await ensureMissingCronJobs(RECURRING_CRON_JOBS);
}

export async function ensureMissingCronJobs(jobs: [string, string][]): Promise<void> {
  // Match the active-cron unique index. A settling worker schedules its successor, and
  // ensureCronJob still handles a concurrent registration between this read and the insert.
  const active = await db.select({ key: jobQueue.cron_key }).from(jobQueue).where(and(
    inArray(jobQueue.cron_key, jobs.map(([, key]) => key)),
    inArray(jobQueue.status, ['pending', 'running']),
  ));
  const present = new Set(active.map((row) => row.key));
  await Promise.all(jobs
    .filter(([, key]) => !present.has(key))
    .map(([jobName, cronKey]) => ensureCronJob(
      QUEUE_NAMES.SCHEDULED_JOBS,
      jobName,
      cronKey,
      {},
      CRON_DELAYS[jobName],
    )));
}

/**
 * One upkeep tick: one read says which passes have something to do
 * (upkeep-check.ts), and only those run. When that read fails or is too slow, all do.
 */
async function runStaleMaintenance(): Promise<void> {
  const due = await checkUpkeep(await recurringKeys()).catch(() => null);
  if (!workersRunning) return;
  if (due) {
    lastTickAt = new Date();
    lastUpkeepIdle = !Object.values(due).some(Boolean);
  } else {
    lastUpkeepIdle = false;
    console.warn('[workers] upkeep check failed; running every upkeep pass');
  }
  await Promise.all([
    (async () => {
      const count = !due || due.staleJobs ? await cleanupStaleJobs() : 0;
      if (count > 0) console.log(`[workers] Recovered ${logNumber(count)} expired job lease(s)`);
      // Repair a recurring occurrence after its durable queue settlement: a
      // recovery may have just ended one for good.
      if (!due || due.recurringJobs || count > 0) await reconcileRecurringJobs();
      await queueDueScans(due);
    })(),
    !due || due.privateState ? import('../lib/app-private-state-retention.js').then(mod => mod.purgeExpiredPrivateAppState()) : Promise.resolve(),
    APP_RUNS_ENABLED && (!due || due.appRuns) ? import('../lib/app-run-maintenance.js').then(mod => mod.runAppRunMaintenance('recovery')) : Promise.resolve(),
    !due || due.approvals
      ? import('../routes/agent.js').then(mod => mod.recoverInterruptedApprovalsNow()).then(() => undefined, (err) => console.warn('[workers] interrupted approval recovery failed:'))
      : Promise.resolve(),
    // Whether the files came near the storage limit (hosted installs only; reads the disk, not the database).
    Promise.all([import('../lib/workspace-limits.js'), import('../lib/uploads-root.js')])
      .then(([limits, root]) => limits.checkStorageUse(root.uploadsRoot())),
  ]);
}

let upkeepRunning = false;

/** The next tick, unless the last one still runs. stopWorkers waits for it. */
function upkeepTick(): Promise<void> {
  if (upkeepRunning) return Promise.resolve();
  upkeepRunning = true;
  const tick = runStaleMaintenance().finally(() => { upkeepRunning = false; });
  void trackBackground(tick.catch(() => undefined));
  return tick;
}

/** One upkeep tick now, for tests. */
export async function _runUpkeepForTest(): Promise<void> {
  const wasRunning = workersRunning;
  workersRunning = true;
  try { await upkeepTick(); } finally { workersRunning = wasRunning; }
}

// Notes saved before note_files existed: their images are linked (and the
// ones still staged kept) by a backfill (lib/note-file-claims.ts). Staged
// uploads are swept only once a backfill has succeeded in this process, so the
// sweep never deletes an image an older note still shows; a failed backfill is
// tried again on the next retention pass.
let noteImagesLinked = false;
let noteImageBackfill: Promise<void> | null = null;

function linkNoteImages(): Promise<void> {
  noteImageBackfill ??= Promise.all([import('../lib/note-file-claims.js'), import('../lib/db.js')])
    .then(([mod, { db: database }]) => mod.backfillNoteFileLinks(database))
    .then((count) => {
      noteImagesLinked = true;
      if (count > 0) console.log(`[workers] Linked ${logNumber(count)} note image(s) to their notes`);
    })
    .catch((err) => console.warn('[workers] note image link backfill failed:'))
    .finally(() => { noteImageBackfill = null; });
  return noteImageBackfill;
}

async function runRetentionMaintenance(): Promise<void> {
  if (!noteImagesLinked) {
    // In the background: start does not wait for the backfill.
    void trackBackground(linkNoteImages()
      .then(async () => { if (noteImagesLinked) reportAttachmentSweep(await sweepExpiredStagedAttachments()); })
      .catch((err) => console.warn('[workers] retention sweep failed:')));
  }
  // In the background: owners hear once about guests in the general room (lib/general-guests.ts).
  void trackBackground(import('../lib/general-guests.js')
    .then((mod) => mod.notifyOwnersOfGeneralGuests())
    .catch(() => console.warn('[workers] general room guests notice failed')));
  const [pruned, attachments] = await Promise.all([
    pruneFinishedJobs(JOB_RETENTION_MS),
    noteImagesLinked ? sweepExpiredStagedAttachments() : Promise.resolve(null),
    APP_RUNS_ENABLED ? import('../lib/app-run-maintenance.js').then(mod => mod.runAppRunMaintenance('retention')) : Promise.resolve(),
    isAppAttachmentBrokerEnabled()?import('../lib/app-attachment-cleanup.js').then(async mod=>{
      const result=await mod.appAttachmentCleanup.run();
      if(result.failed)console.warn(`[app-attachments] ${logNumber(result.failed)} retained stage(s) require purge retry`);
    }):Promise.resolve(),
    runDriveFileMaintenance(),
  ]);
  if (pruned > 0) console.log(`[workers] Pruned ${logNumber(pruned)} expired terminal job(s)`);
  if (attachments) reportAttachmentSweep(attachments);
}

/** When the part files were last swept; at most every DRIVE_PART_SWEEP_EVERY_MS. */
let driveFilePartsSweptAt = -Infinity;
const DRIVE_PART_SWEEP_EVERY_MS = 30 * 60_000;

/**
 * Files in drives (lib/drive-files.ts): every half hour, the part files a
 * crash mid-upload left (only those over an hour old, which no live upload
 * can be: one runs at most 15 minutes) and the links to files that ended
 * (lib/drive-file-links.ts); then, while files in drives are switched on, the
 * files whose trash time (or whose drive's) has run out.
 */
async function runDriveFileMaintenance(): Promise<void> {
  try {
    if (Date.now() - driveFilePartsSweptAt >= DRIVE_PART_SWEEP_EVERY_MS) {
      driveFilePartsSweptAt = Date.now();
      const removed = await (await import('../lib/drive-file-store.js')).sweepStaleDriveFileParts();
      if (removed > 0) console.log(`[workers] Removed ${logNumber(removed)} unfinished drive upload(s)`);
      await (await import('../lib/drive-file-links.js')).sweepEndedFileLinks();
    }
    if (!(await import('../lib/drive-files-flag.js')).driveFilesEnabled()) return;
    const purged = await (await import('../lib/drive-files.js')).purgeExpiredDriveFileTrash();
    if (purged > 0) console.log(`[workers] Deleted ${logNumber(purged)} drive file(s) whose trash time ran out`);
  } catch {
    console.warn('[workers] drive file maintenance failed');
  }
}

function reportAttachmentSweep(attachments: Awaited<ReturnType<typeof sweepExpiredStagedAttachments>>): void {
  if (attachments.deletedRows > 0) {
    console.log(`[workers] Pruned ${logNumber(attachments.deletedRows)} expired staged attachment(s)`);
  }
  if (attachments.orphanedStorageKeys.length > 0) {
    console.warn(`[workers] ${logNumber(attachments.orphanedStorageKeys.length)} attachment storage object(s) need cleanup retry`
    );
  }
}

function dispatchPolls(): void {
  for (const queueName of Object.values(QUEUE_NAMES)) dispatchPoll(queueName, false);
}

/** One claim poll for a queue (queue-wake.ts QueuePollDispatcher). A wake
 * (`coalesce`) that lands while that queue's poll is in flight polls once
 * more when it settles; the fixed loop keeps its old skip. */
function dispatchPoll(queueName: QueueName, coalesce: boolean): void {
  pollDispatcher.dispatch(queueName, coalesce);
}

export type WorkerStatus = {
  running: boolean;
  startedAt: string | null;
  lastPollAt: string | null;
  inFlight: number;
  listenState?: string | null;
  lastPingAt?: string | null;
  lastTickAt?: string | null;
};

function currentInFlightCount(): number {
  return Array.from(reservedQueueSlots.values()).reduce((total, count) => total + count, 0)
    + Array.from(activeControllers.values()).reduce((total, active) => total + (active.capacityReserved ? 0 : active.jobs), 0);
}

export function getWorkerStatus(): WorkerStatus {
  const listenState = queueWaker?.state ?? null;
  const lastPingAt = queueWaker?.lastPongAt?.toISOString() ?? null;
  const lastTickAtIso = lastTickAt?.toISOString() ?? null;
  return {
    running: workersRunning,
    startedAt: workerStartedAt?.toISOString() ?? null,
    lastPollAt: lastPollAt?.toISOString() ?? null,
    inFlight: currentInFlightCount(),
    ...(listenState !== null ? { listenState } : {}),
    ...(lastPingAt !== null ? { lastPingAt } : {}),
    ...(lastTickAtIso !== null ? { lastTickAt: lastTickAtIso } : {}),
  };
}

function scheduleNextUpkeep(opts?: { disableWorkDispatch?: boolean }): void {
  if (!workersRunning) return;
  const idle = currentInFlightCount() === 0 && lastUpkeepIdle;
  const delay = idle ? IDLE_STALE_CLEANUP_INTERVAL_MS : STALE_CLEANUP_INTERVAL_MS;
  staleCleanupInterval = setTimeout(() => {
    staleCleanupInterval = null;
    if (!workersRunning) return;
    if (opts?.disableWorkDispatch) {
      scheduleNextUpkeep(opts);
      return;
    }
    void upkeepTick()
      .catch(() => {
        console.warn('[workers] stale lease maintenance failed:');
      })
      .finally(() => {
        scheduleNextUpkeep(opts);
      });
  }, delay);
  staleCleanupInterval.unref?.();
}

function scheduleNextFallbackPoll(opts?: { disableWorkDispatch?: boolean }): void {
  if (!workersRunning) return;
  const delay = idlePollIntervalMs;
  pollingInterval = setTimeout(() => {
    pollingInterval = null;
    if (!workersRunning) return;
    if (!opts?.disableWorkDispatch) {
      idlePollIntervalMs = Math.min(IDLE_POLL_MAX_INTERVAL_MS, idlePollIntervalMs * 2);
      dispatchPolls();
    }
    scheduleNextFallbackPoll(opts);
  }, delay);
  pollingInterval.unref?.();
}

async function startWorkersInternal(opts?: {
  skipStartupWork?: boolean;
  disableWorkDispatch?: boolean;
}): Promise<void> {
  if (workersRunning) return;
  if (stoppingPromise) await stoppingPromise;

  // Cleanup must finish before server.ts registers cron jobs. Otherwise an
  // exhausted legacy running occurrence can block registration and then be
  // terminal-failed after the scheduler has already moved on.
  if (!opts?.skipStartupWork) {
    const recovered = await cleanupStaleJobs();
    if (recovered > 0) console.log(`[workers] Recovered ${logNumber(recovered)} stale job(s) on startup`);
    // Also starts the note image backfill; staged uploads are swept after it.
    await runRetentionMaintenance();

    const hydrationResults = await Promise.allSettled([
      import('./handlers/reminder-fire.js').then((mod) => mod.rehydratePendingReminders()),
      import('./handlers/scheduled-message-send.js')
        .then((mod) => mod.rehydratePendingScheduledMessages()),
      import('./handlers/event-reminder-fire.js').then((mod) => mod.rehydrateEventReminders()),
    ]);
    for (const result of hydrationResults) {
      if (result.status === 'rejected') {
        console.warn('[workers] scheduled work rehydrate failed:');
      }
    }

    // Older heartbeat ticks copied chat text into stored params; rewrite them
    // (lib/heartbeat-tick-scrub.ts). Runs in the background, never blocks start.
    void trackBackground(import('../lib/heartbeat-tick-scrub.js')
      .then((mod) => mod.scrubLegacyHeartbeatTicks())
      .then((count) => { if (count > 0) console.log(`[workers] Scrubbed ${logNumber(count)} older heartbeat tick(s)`); })
      .catch((err) => console.warn('[workers] heartbeat tick scrub failed:')));
    // Records of Apps without a search block, saved before those were found
    // by title (lib/module-service.ts). In the background, never blocks start.
    void trackBackground(import('../lib/module-service.js')
      .then((mod) => mod.backfillDefaultModuleRecordSearch())
      .then((count) => { if (count > 0) console.log(`[workers] Gave ${logNumber(count)} App record(s) a search title`); })
      .catch(() => console.warn('[workers] App record search title backfill failed:')));
  }

  workersRunning = true;
  workerStartedAt = new Date();
  lastPollAt = null;
  lastTickAt = null;
  lastUpkeepIdle = false;
  idlePollIntervalMs = WORKER_POLL_INTERVAL_MS;

  scheduleNextUpkeep(opts);

  retentionInterval = setInterval(() => {
    if (opts?.disableWorkDispatch) return;
    void trackBackground(runRetentionMaintenance()
      .catch((err) => console.warn('[workers] retention sweep failed:')));
  }, RETENTION_SWEEP_INTERVAL_MS);
  retentionInterval.unref?.();

  if (QUEUE_WAKE.enabled && !opts?.disableWorkDispatch) {
    // Polls every queue now, then on wake notices, run times and the fallback.
    queueWaker = new QueueWaker({
      queues: Object.values(QUEUE_NAMES),
      connect: connectQueueWakeListener,
      poll: (queueName) => dispatchPoll(queueName as QueueName, true),
      pollTogether: (queues) => fallbackLook.run(queues as readonly QueueName[]),
      fallbackMs: QUEUE_WAKE.fallbackMs,
      disconnectedPollMs: QUEUE_WAKE.disconnectedPollMs,
      disconnectedMaxPollMs: IDLE_POLL_MAX_INTERVAL_MS,
    });
    queueWaker.start();
    console.log(`[workers] PostgreSQL job worker started (wakes on enqueue, ${logNumber(QUEUE_WAKE.fallbackMs)}ms fallback, batch ${logNumber(WORKER_BATCH_SIZE)})`
    );
    return;
  }

  if (!opts?.disableWorkDispatch) dispatchPolls();
  scheduleNextFallbackPoll(opts);

  console.log(`[workers] PostgreSQL job poller started (${logNumber(WORKER_POLL_INTERVAL_MS)}ms-${logNumber(IDLE_POLL_MAX_INTERVAL_MS)}ms idle backoff, batch ${logNumber(WORKER_BATCH_SIZE)})`
  );
}

/** Options startWorkers uses: a paused start claims nothing and runs no startup work. */
export function workerStartOptions(): { skipStartupWork: true; disableWorkDispatch: true } | undefined {
  return isPausedStart() ? { skipStartupWork: true, disableWorkDispatch: true } : undefined;
}

export async function startWorkers(): Promise<void> {
  if (workersRunning) return;
  if (!startingPromise) {
    // A paused start (restored or upgraded install) claims nothing and runs no
    // startup work: stale-job recovery would re-queue jobs that were running
    // when the backup was taken, and rehydration would fire reminders again.
    startingPromise = startWorkersInternal(workerStartOptions()).finally(() => {
      startingPromise = null;
    });
  }
  await startingPromise;
}

/** Lifecycle-only seam: starts/clears real timers without touching queue data. */
export async function _startWorkersForTest(): Promise<void> {
  if (workersRunning) return;
  if (!startingPromise) {
    startingPromise = startWorkersInternal({ skipStartupWork: true, disableWorkDispatch: true })
      .finally(() => {
        startingPromise = null;
      });
  }
  await startingPromise;
}

export async function stopWorkers(opts?: { timeoutMs?: number }): Promise<void> {
  if (stoppingPromise) return stoppingPromise;
  if (startingPromise) await startingPromise;
  if (!workersRunning && !pollingInterval && !queueWaker && !staleCleanupInterval && !retentionInterval
    && !pollInFlight.size && !processingInFlight.size && !activeControllers.size && !backgroundInFlight.size) return;

  const timeoutMs = Math.max(1, opts?.timeoutMs ?? WORKER_SHUTDOWN_TIMEOUT_MS);
  stoppingPromise = (async () => {
    workersRunning = false;
    if (APP_RUNS_ENABLED) {
      void trackBackground(import('../lib/app-run-maintenance.js').then(mod => mod.stopAppRunMaintenance()));
      // A gate may have been withdrawn after a cleanup pass started. Stop the
      // existing bounded pass even then; importing does not allocate its pool.
      void trackBackground(import('../lib/app-attachment-cleanup.js').then(mod=>mod.appAttachmentCleanup.stop()));
    }
    if (pollingInterval) clearTimeout(pollingInterval);
    if (queueWaker) {
      void trackBackground(queueWaker.stop());
      queueWaker = null;
    }
    pollDispatcher.stop();
    if (staleCleanupInterval) clearTimeout(staleCleanupInterval);
    if (retentionInterval) clearInterval(retentionInterval);
    pollingInterval = null;
    staleCleanupInterval = null;
    retentionInterval = null;
    lastTickAt = null;
    idlePollIntervalMs = WORKER_POLL_INTERVAL_MS;
    lastUpkeepIdle = false;

    const started = performance.now();
    const drainUntil = async (deadline: number, reason?: Error): Promise<boolean> => {
      // A claim already awaiting SQL can add processing/controllers after
      // shutdown starts. Re-snapshot until everything settles, not just once.
      while (pollInFlight.size || processingInFlight.size || backgroundInFlight.size || activeControllers.size) {
        if (reason) for (const { controller } of activeControllers.values()) controller.abort(reason);
        const remaining = deadline - performance.now();
        if (remaining <= 0) return false;
        let timer: ReturnType<typeof setTimeout> | undefined;
        await Promise.race([
          Promise.allSettled([...pollInFlight.values(), ...processingInFlight.values(),
            ...backgroundInFlight.values(), ...Array.from(activeControllers.values(), active => active.settled)]),
          new Promise<void>(resolve => { timer = setTimeout(resolve, Math.min(20, remaining)); }),
        ]);
        if (timer) clearTimeout(timer);
      }
      return true;
    };
    if (!await drainUntil(started + Math.max(1, Math.floor(timeoutMs * 0.8)))) {
      const reason = new Error(`Worker shutdown exceeded ${timeoutMs}ms`);
      if (!await drainUntil(started + timeoutMs, reason)) {
        console.warn(`[workers] Shutdown deadline reached with ${logNumber(activeControllers.size)} execution(s) and ${logNumber(pollInFlight.size)} claim poll(s) still active`);
      }
    }
    workerStartedAt = null;
  })().finally(() => {
    stoppingPromise = null;
  });

  return stoppingPromise;
}
