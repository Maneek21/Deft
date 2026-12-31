import { constants } from 'node:os';

// Runtime validation matters here: even typed job records can originate in a
// database or external runtime. Never stringify arbitrary values or errors.
export function logNumber(value: unknown): number | '<redacted>' {
  return typeof value === 'number' && Number.isFinite(value) ? value : '<redacted>';
}

export function logId(value: unknown): string {
  return typeof value === 'string'
    && /^(?:[a-f0-9]{8}|[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12})$/i.test(value)
    ? value : '<redacted>';
}

const JOB_NAMES = new Set([
  'agent-reply', 'defty-document-notice', 'observe-chat-message', 'task-extract', 'cross-reference',
  'native-mention-reconcile', 'native-mention-publish', 'native-mention-deliver',
  'wiki-page-notices', 'embed-content', 'document-attachments-reconcile', 'picture-preview', 'memory-extract', 'memory-capture', 'chat-knowledge-batch',
  'blocked-alert', 'duplicate-detect', 'clip-process', 'agent-employee-message', 'agent-delivery-line',
  'agent-employee-task', 'plan-executor', 'agent-employee-trigger', 'employee-trigger',
  'workflow-execute', 'task-status-effects', 'task-rule-web-send', 'app-run-attempt', 'app-run-attention', 'app-public-ingress',
  'certification-noop', 'app-integration-knowledge', 'app-integration-knowledge-repair',
  'app-resource-sync-scan', 'app-automation-scan', 'app-automation-fire',
  'standup-generate', 'nudge-check', 'meeting-prep-check', 'people-graph',
  'manager-pulse', 'burnout-detect', 'weekly-digest', 'wiki-lint', 'agent-daily-reset',
  'reminder-fire', 'event-reminder-fire', 'event-reminder-zone', 'scheduled-message-send', 'agent-schedule-scan', 'agent-schedule-run', 'agent-heartbeat', 'heartbeat-native',
  'trigger-dispatch', 'ics-sync', 'github-sync-scan', 'github-sync-connection',
  'chat-observation-backfill', 'attention-maintenance', 'stopped-agent-work-sweep', 'document-suggestion-expiry', 'document-suggestion-expired-notice', 'document-notice', 'document-history-retention', 'old-records-retention', 'deleted-app-erase',
  'app-integration-notification',
  'attention-delivery', 'attention-wake', 'notification-attention-sync', 'message-alerts', 'missed-mail', 'app-date-reminders',
]);

export function logJobName(value: unknown): string {
  return typeof value === 'string' && JOB_NAMES.has(value) ? value : 'unknown-job';
}

export function logQueueName(value: unknown): string {
  return value === 'agent-jobs' || value === 'scheduled-jobs' || value === 'task-effects' || value === 'web-sends' ? value : 'unknown-queue';
}

export function logSignal(value: unknown): string {
  return typeof value === 'string' && Object.hasOwn(constants.signals, value) ? value : 'unknown-signal';
}

const CAPACITY_FIELDS = {
  notification_fanout: ['requested', 'allowed', 'policy_read_ms', 'notification_insert_ms',
    'attention_sync_ms', 'attention_enqueue_ms', 'total_ms'],
  attention_projection: ['notifications', 'projected_items', 'queue_delay_ms', 'projection_ms', 'end_to_end_ms'],
} as const;

/** Fixed field names, finite measurements and a closed delivery mode only. */
export function logCapacityProfile(event: keyof typeof CAPACITY_FIELDS, measurements: Record<string, unknown>): string {
  if (event !== 'notification_fanout' && event !== 'attention_projection') {
    return '[capacity-profile] {"event":"unknown"}';
  }
  const output: Record<string, string | number | null> = { event };
  for (const key of CAPACITY_FIELDS[event]) {
    const value = measurements[key];
    if (value === null || (typeof value === 'number' && Number.isFinite(value))) output[key] = value;
  }
  if (event === 'notification_fanout'
    && (measurements.attention_mode === 'queued' || measurements.attention_mode === 'synchronous_fallback')) {
    output.attention_mode = measurements.attention_mode;
  }
  return `[capacity-profile] ${JSON.stringify(output)}`;
}

// Only code-defined remediation strings are emitted; never the original
// message, environment value, path, or a free-form system error code.
const STARTUP_HINTS: ReadonlyArray<readonly [string, string]> = [
  ['DEFT_HOSTED must be exactly', 'Invalid DEFT_HOSTED: use exactly true or false, or leave it unset.'],
  ['DEFT_PAUSED_START must be exactly', 'Invalid DEFT_PAUSED_START: use exactly true or false, or leave it unset.'],
  ['Hosted workspace limits are invalid', 'Invalid DEFT_HOSTED_LIMIT_* setting: each must be a whole number in its range (see docs/self-hosting.md), or unset for the default.'],
  ['DEFT_PAUSED_REASON must be one of', 'Invalid DEFT_PAUSED_REASON: use exactly restore_review, billing or emergency_stop, or leave it unset.'],
  ['JWT_SECRET and JWT_REFRESH_SECRET must be different', 'JWT_SECRET and JWT_REFRESH_SECRET must be different in production.'],
  ['JWT_SECRET must be', 'Invalid JWT_SECRET: use a non-template secret of at least 32 characters without surrounding whitespace.'],
  ['JWT_REFRESH_SECRET must be', 'Invalid JWT_REFRESH_SECRET: use a non-template secret of at least 32 characters without surrounding whitespace.'],
  ['ENCRYPTION_KEY must be', 'Invalid ENCRYPTION_KEY: use a non-default secret of at least 32 characters in production.'],
  ['DEFT_SETUP_TOKEN_SHA256 must be', 'Invalid DEFT_SETUP_TOKEN_SHA256: use a SHA-256 hash in 64 lowercase hex characters.'],
  ['DEFT_SETUP_TOKEN_EXPIRES_AT must be', 'Invalid DEFT_SETUP_TOKEN_EXPIRES_AT: use a real ISO 8601 timestamp with a zone.'],
  ['DEFT_SETUP_TOKEN_EXPIRES_AT is required', 'DEFT_SETUP_TOKEN_EXPIRES_AT is required when DEFT_SETUP_TOKEN_SHA256 is set.'],
  ['DEFT_DATABASE_POOL_MAX_LIFETIME_SECONDS must be', 'Invalid DEFT_DATABASE_POOL_MAX_LIFETIME_SECONDS: use a whole number of seconds from 30 to 86400, or leave it unset.'],
  ['DEFT_DATABASE_POOL_IDLE_TIMEOUT_SECONDS must be', 'Invalid DEFT_DATABASE_POOL_IDLE_TIMEOUT_SECONDS: use a whole number of seconds from 1 to 3600, or leave it unset.'],
  ['Hosted mode needs a usable seat statement setup:', 'Invalid hosted seat setup: check DEFT_CELL_ID, DEFT_SEAT_PUBLIC_KEYS, DEFT_SEAT_STATEMENT_URL, DEFT_SEAT_FETCH_TOKEN and DEFT_HOSTED_SEATS_URL.'],
];

export function logStartupHint(error: unknown): string {
  try {
    if (error && typeof error === 'object' && 'code' in error) {
      if (error.code === 'EADDRINUSE') return 'EADDRINUSE: API listen port is already in use; check PORT or API_PORT.';
      if (error.code === 'EACCES') return 'EACCES: access denied; check the API listen port and filesystem permissions.';
      if (error.code === 'APP_RUN_KEYRING_INVALID') return 'Invalid App Run keyring configuration; check the App Run keyring setting.';
      if (error.code === 'APP_RUN_LEGACY_ROLLOUT_INVALID') return 'Legacy MCP cutover needs Run execution enabled.';
      if (error.code === 'APP_RUN_ORIGIN_ROLLOUT_INVALID') return 'App-origin Run intake needs Run execution and Apps enabled.';
      if (error.code === 'APP_AUTOMATION_ROLLOUT_INVALID') return 'App automations need Apps, Run execution and app-origin intake enabled.';
    }
    const message = error instanceof Error ? error.message : undefined;
    if (typeof message !== 'string') return 'Unclassified fatal error';
    for (const [prefix, hint] of STARTUP_HINTS) if (message.startsWith(prefix)) return hint;
    if (message.includes('hosted-only setting')) return 'Hosted-only settings require DEFT_HOSTED=true; otherwise remove DEFT_SETUP_TOKEN_*, DEFT_SEAT_* / DEFT_CELL_ID, DEFT_HOSTED_SEATS_URL, DEFT_HOSTED_MAIL and DEFT_HOSTED_LIMIT_* settings.';
  } catch { /* Malformed error objects must not break the fatal handler. */ }
  return 'Unclassified fatal error';
}

const FAILURE_METHODS = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']);
/** Error classes worth telling apart in a 500; anything else is "Error" (a custom class name could be anything). */
const FAILURE_CLASSES = new Set(['Error', 'TypeError', 'RangeError', 'SyntaxError', 'ReferenceError', 'AggregateError',
  'DrizzleError', 'DrizzleQueryError', 'TransactionRollbackError', 'DatabaseError']);
const FAILURE_DOM_NAMES = new Set(['AbortError', 'TimeoutError', 'NotFoundError', 'InvalidStateError', 'DataCloneError', 'NetworkError']);
/** Node system and stream codes. */
const FAILURE_CODES = new Set(['ENOENT', 'EACCES', 'EPERM', 'EISDIR', 'ENOTDIR', 'EIO', 'EMFILE', 'ENFILE', 'ENOSPC', 'EBUSY',
  'EEXIST', 'EPIPE', 'ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'EAI_AGAIN', 'ABORT_ERR', 'ERR_STREAM_PREMATURE_CLOSE',
  'ERR_INVALID_STATE', 'UND_ERR_SOCKET']);
/**
 * Postgres SQLSTATEs worth telling apart in a 500, as a closed list: a five-character code
 * of the right shape could still be a word from a file (Sol tester, 8 Dec), so the shape alone
 * is not enough. Any other code is "?".
 */
const FAILURE_SQLSTATES = new Set(['08000', '08003', '08006', '08P01', '22001', '22003', '22007', '22P02', '23502',
  '23503', '23505', '23514', '25P02', '40001', '40P01', '42703', '42P01', '53100', '53200', '53300', '55P03',
  '57014', '57P01', '57P03', '58030', 'XX000']);

/**
 * A request that failed with a 500: its method, its route template (code, never
 * the request's path) and the error's class and code, each from a closed list
 * (an unknown class is "Error", an unknown code "?"). The code is searched
 * through the error's causes, as database errors arrive wrapped. Never the
 * message, which can carry a file name or content. Each value is read once and
 * the value checked is the value logged: a getter can't answer the check with
 * one value and the log with another.
 */
export function logRouteFailure(method: unknown, route: unknown, error: unknown): string {
  try {
    const verb = typeof method === 'string' && FAILURE_METHODS.has(method) ? method : '?';
    const where = typeof route === 'string' && /^\/[A-Za-z0-9_/:.-]{0,200}$/.test(route) ? route : '(no route)';
    let kind: string;
    if (error instanceof DOMException) {
      const name: unknown = error.name;
      kind = `DOMException ${typeof name === 'string' && FAILURE_DOM_NAMES.has(name) ? name : '?'}`;
    } else if (error instanceof Error) {
      const made: unknown = error.constructor;
      const name: unknown = made !== null && (typeof made === 'function' || typeof made === 'object') ? (made as { name?: unknown }).name : undefined;
      kind = typeof name === 'string' && FAILURE_CLASSES.has(name) ? name : 'Error';
    } else kind = typeof error;
    let code: unknown;
    // A DOMException is named by its name; its numeric legacy code says nothing more.
    for (let current: unknown = error instanceof DOMException ? null : error, depth = 0;
      current && typeof current === 'object' && depth < 4 && code === undefined; depth += 1) {
      const own = (current as { code?: unknown }).code;
      if (typeof own === 'string') code = own;
      current = (current as { cause?: unknown }).cause;
    }
    const known = typeof code === 'string' && (FAILURE_CODES.has(code) || FAILURE_SQLSTATES.has(code));
    return `${verb} ${where} ${kind}${code === undefined ? '' : ` code=${known ? code : '?'}`}`;
  } catch {
    return 'unclassified failure';
  }
}
