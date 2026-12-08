import dotenv from 'dotenv';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { validateAppRunKeyringEnvironment } from './app-run-keyrings.js';
import { isHostedMode } from './hosted-mode.js';
import { validateHostedModeEnvironment } from './hosted-settings.js';
import { validateSetupTokenEnvironment } from './setup-token.js';
import { validateSeatEnvironment } from './seat-settings.js';
import { validateWorkspaceLimitEnvironment } from './workspace-limits.js';
import { testFailureSwitchesEnabled, validateTestFailureSwitchesEnvironment } from './test-failure-switches.js';

// Resolve .env from the repo root via the source file's location, NOT
// process.cwd() — when this module loads under tsx / pnpm --filter / docker /
// a heartbeat worker, cwd is unpredictable. Anchor to the file path instead so
// `pnpm db:seed`, `pnpm dev`, and the production runner all see the same .env.
const __dirname = dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: resolve(__dirname, '..', '..', '..', '..', '.env') });
// Fallback to CWD-relative .env (no-ops if absent).
dotenv.config();

// Same fallback the db package uses: if DATABASE_URL is unset or still carries
// the .env.example placeholder, construct it from POSTGRES_PASSWORD — the value
// docker-compose actually boots Postgres with.
function resolveDatabaseUrl(): string {
  const explicit = process.env.DATABASE_URL;
  if (explicit && !explicit.includes('CHANGE_ME')) return explicit;

  if (process.env.NODE_ENV !== 'production') {
    const dockerUrl = resolveDockerDatabaseUrl();
    if (dockerUrl) return dockerUrl;
  }

  const pw = process.env.POSTGRES_PASSWORD || 'postgres';
  const port = process.env.POSTGRES_PORT || '5432';
  return `postgres://postgres:${pw}@localhost:${port}/deft`;
}

function resolveDockerDatabaseUrl(): string | null {
  try {
    const portOutput = execFileSync('docker', ['port', 'deft-codex-pg', '5432/tcp'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    const portMatch = portOutput.match(/(?:127\.0\.0\.1|0\.0\.0\.0|\[::\]):(\d+)/);
    const hostPort = portMatch?.[1];
    if (!hostPort) return null;

    const password = execFileSync('docker', ['exec', 'deft-codex-pg', 'printenv', 'POSTGRES_PASSWORD'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim() || 'postgres';
    const dbName = execFileSync('docker', ['exec', 'deft-codex-pg', 'printenv', 'POSTGRES_DB'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim() || 'deft';

    return `postgres://postgres:${encodeURIComponent(password)}@localhost:${hostPort}/${dbName}`;
  } catch {
    return null;
  }
}

export const DEVELOPMENT_ENCRYPTION_KEY = 'deft-dev-encryption-key-32ch';

export function resolveEncryptionKey(
  configured?: string,
  nodeEnv = process.env.NODE_ENV,
): string {
  // An explicit `undefined` must remain distinguishable from an omitted
  // argument so callers validating supplied production configuration cannot
  // accidentally fall back to a key inherited from the parent process.
  const resolved = arguments.length === 0 ? process.env.ENCRYPTION_KEY : configured;
  const value = resolved?.trim();
  const insecure = !value
    || value === DEVELOPMENT_ENCRYPTION_KEY
    || value.includes('CHANGE_ME')
    || value.length < 32;
  if (nodeEnv === 'production' && insecure) {
    throw new Error('ENCRYPTION_KEY must be a non-default secret of at least 32 characters in production');
  }
  return value || DEVELOPMENT_ENCRYPTION_KEY;
}

const DEV_JWT_SECRET = 'dev-jwt-secret-change-me';
const DEV_JWT_REFRESH_SECRET = 'dev-refresh-secret-change-me';
const templateIdentity = (value: string) => value.toLowerCase().replace(/[-_\s]+/g, '');
const JWT_SECRET_TEMPLATES = new Set([
  DEV_JWT_SECRET, DEV_JWT_REFRESH_SECRET,
  'change-me-to-a-random-string', 'change-me-to-another-random-string',
  'CHANGE_ME_JWT_SECRET', 'CHANGE_ME_JWT_REFRESH_SECRET',
  'CHANGE_ME_WITH_AT_LEAST_32_RANDOM_CHARACTERS',
].map(templateIdentity));

export function resolveJwtSecret(
  configured: string | undefined,
  devDefault: string,
  name: string,
  nodeEnv = process.env.NODE_ENV,
): string {
  // Preserve existing development/test defaults and exact configured bytes.
  if (nodeEnv !== 'production') return configured || devDefault;
  if (!configured || configured !== configured.trim() || configured.length < 32
    || JWT_SECRET_TEMPLATES.has(templateIdentity(configured))) {
    throw new Error(`${name} must be a non-template secret of at least 32 characters without surrounding whitespace in production`);
  }
  return configured;
}

export function resolveJwtSecrets(access?: string, refresh?: string, nodeEnv = process.env.NODE_ENV) {
  const JWT_SECRET = resolveJwtSecret(access, DEV_JWT_SECRET, 'JWT_SECRET', nodeEnv);
  const JWT_REFRESH_SECRET = resolveJwtSecret(refresh, DEV_JWT_REFRESH_SECRET, 'JWT_REFRESH_SECRET', nodeEnv);
  if (nodeEnv === 'production' && JWT_SECRET === JWT_REFRESH_SECRET) {
    throw new Error('JWT_SECRET and JWT_REFRESH_SECRET must be different in production');
  }
  return { JWT_SECRET, JWT_REFRESH_SECRET };
}

const jwtSecrets = resolveJwtSecrets(process.env.JWT_SECRET, process.env.JWT_REFRESH_SECRET);

export const env = {
  DATABASE_URL: resolveDatabaseUrl(),
  ...jwtSecrets,
  RESEND_API_KEY: process.env.RESEND_API_KEY || '',
  API_PORT: parseInt(process.env.API_PORT || '3001'),
  NEXT_PUBLIC_APP_URL: process.env.NEXT_PUBLIC_APP_URL || 'http://localhost:3000',
  NEXT_PUBLIC_API_URL: process.env.NEXT_PUBLIC_API_URL || `http://localhost:${process.env.API_PORT || '3001'}`,
  DEFT_PUBLIC_URL: process.env.DEFT_PUBLIC_URL || '',
  ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY || '',
  OPENAI_API_KEY: process.env.OPENAI_API_KEY || '',
  OPENROUTER_API_KEY: process.env.OPENROUTER_API_KEY || '',
  // Empty by default so a copied .env.example does not make fresh installs
  // look AI-ready when no local Ollama server is actually running.
  OLLAMA_URL: process.env.OLLAMA_URL || '',
  ENCRYPTION_KEY: resolveEncryptionKey(),
  GITHUB_CLIENT_ID: process.env.GITHUB_CLIENT_ID || '',
  GITHUB_CLIENT_SECRET: process.env.GITHUB_CLIENT_SECRET || '',
  GITHUB_WEBHOOK_SECRET: process.env.GITHUB_WEBHOOK_SECRET || '',
  // Transcription. Default to local Whisper so self-hosted Deft never
  // pings a paid API for voice clips out of the box. Operators who want
  // OpenAI Whisper or Deepgram override via env or per-org config.
  TRANSCRIPTION_PROVIDER: (process.env.TRANSCRIPTION_PROVIDER || 'local') as 'local' | 'openai' | 'deepgram',
  WHISPER_URL: process.env.WHISPER_URL || 'http://localhost:9000', // local whisper container
  // 'openai' provider: point it at any OpenAI-compatible endpoint (LiteLLM,
  // Groq, a self-hosted gateway). Empty = api.openai.com, whisper-1, OPENAI_API_KEY.
  TRANSCRIPTION_OPENAI_BASE_URL: process.env.TRANSCRIPTION_OPENAI_BASE_URL || '',
  TRANSCRIPTION_OPENAI_MODEL: process.env.TRANSCRIPTION_OPENAI_MODEL || '',
  TRANSCRIPTION_OPENAI_API_KEY: process.env.TRANSCRIPTION_OPENAI_API_KEY || '',
  DEEPGRAM_API_KEY: process.env.DEEPGRAM_API_KEY || '',
  // Phase 10 — Prometheus scraper bearer token. Unset = /api/metrics returns 503.
  METRICS_SCRAPE_TOKEN: process.env.METRICS_SCRAPE_TOKEN || '',
  VAPID_PUBLIC_KEY: process.env.VAPID_PUBLIC_KEY || '',
  VAPID_PRIVATE_KEY: process.env.VAPID_PRIVATE_KEY || '',
  VAPID_SUBJECT: process.env.VAPID_SUBJECT || '',
  PUSH_MESSAGE_PREVIEWS_ENABLED: process.env.PUSH_MESSAGE_PREVIEWS_ENABLED === 'true',
};

// The hosted-mode switch must be spelled exactly, and a hosted-only setting
// must not be present with hosted mode off. Either mistake would let a hosted
// cell start as a self-hosted install that its first visitor could claim, so
// both stop the API at startup. See lib/hosted-settings.ts.
validateHostedModeEnvironment(isHostedMode());

// Hosted mode: a malformed setup-token hash or expiry stops the API at
// startup. A missing hash is not a startup error — signup refuses instead
// (routes/auth.ts).
validateSetupTokenEnvironment(
  isHostedMode(),
  process.env.DEFT_SETUP_TOKEN_SHA256,
  process.env.DEFT_SETUP_TOKEN_EXPIRES_AT,
);

// Hosted mode: all four seat settings must be present and usable, or the API
// does not start. Without them the cell could never learn its seat limit and
// would refuse every new member (lib/seat-settings.ts).
validateSeatEnvironment(isHostedMode());
validateWorkspaceLimitEnvironment(isHostedMode());

// Test failure switches (check 13) are operator-only and off unless
// DEFT_TEST_FAILURE_SWITCHES names this install exactly; a wrong value stops
// the API. See lib/test-failure-switches.ts.
validateTestFailureSwitchesEnvironment(isHostedMode());
if (testFailureSwitchesEnabled()) {
  console.warn('[env] DEFT_TEST_FAILURE_SWITCHES is on: approvals and assistant replies carrying a test marker will fail or hang on purpose. Test installs only.');
}

/**
 * A bulk import a person proposed with their own MCP token is approved only by
 * a person signed in to the Deft web app, never over MCP, so an assistant
 * holding that token cannot propose and approve it on its own. On unless
 * DEFT_MCP_BULK_IMPORT_APPROVAL_WEB_ONLY is exactly "false". Read at call time.
 */
export function isMcpBulkImportApprovalWebOnly(): boolean {
  return process.env.DEFT_MCP_BULK_IMPORT_APPROVAL_WEB_ONLY !== 'false';
}

// App Protocol v0 is opt-in while the first vertical slice is certified.
// Absence and every value except the exact string "true" fail closed.
export const APPS_ENABLED = process.env.DEFT_APPS_ENABLED === 'true';
export const APP_DEVELOPER_PAIRING_ENABLED =
  APPS_ENABLED && process.env.DEFT_APP_DEVELOPER_PAIRING_ENABLED === 'true';

// Governed App Runs remain a disabled-by-default, independent opt-in.
// Exact "true" plus valid purpose-separated keyrings is required. A normal
// legacy self-host boot never needs or parses the new secret document.
export const APP_RUNS_ENABLED = process.env.DEFT_APP_RUNS_ENABLED === 'true';
export const APP_RUN_LEGACY_MCP_CUTOVER_ENABLED =
  process.env.DEFT_APP_RUN_LEGACY_MCP_CUTOVER_ENABLED === 'true';
export const APP_RUN_APP_ORIGIN_ENABLED =
  process.env.DEFT_APP_RUN_APP_ORIGIN_ENABLED === 'true';
// Keep the channel's combined rollout decision beside the Run flags. The
// independent channel switch may be disabled without reopening Run composition.
export function isAppRuntimeChannelEnabled(): boolean {
  return APP_RUNS_ENABLED && APP_RUN_APP_ORIGIN_ENABLED
    && process.env.DEFT_APP_RUNTIME_CHANNEL_ENABLED === 'true';
}
// Candidate resource sync is a distinct credential audience and rollout.
// Enabling v1 actions never enables v2 sync work.
export function isAppResourceSyncChannelEnabled(): boolean {
  return APPS_ENABLED && APP_RUNS_ENABLED && APP_RUN_APP_ORIGIN_ENABLED
    && process.env.DEFT_APP_RESOURCE_SYNC_CHANNEL_ENABLED === 'true';
}
// Unattended scheduling requires a separate explicit host opt-in.
export function isAppResourceSyncSchedulerEnabled(): boolean {
  return isAppResourceSyncChannelEnabled()
    && process.env.DEFT_APP_RESOURCE_SYNC_SCHEDULER_ENABLED === 'true';
}
// Saved-private-data delivery to independent App author code requires its own
// explicit consent and separate host opt-in. Existing sync grants never enable it.
export function isAppExperienceResourceExposureEnabled(): boolean {
  return isAppResourceSyncChannelEnabled()
    && process.env.DEFT_APP_EXPERIENCE_RESOURCE_EXPOSURE_ENABLED === 'true';
}
// Protocol-v5 governed effects require a separate explicit host opt-in.
export function isAppV5RuntimeActionsEnabled(): boolean {
  return isAppRuntimeChannelEnabled()
    && process.env.DEFT_APP_V5_RUNTIME_ACTIONS_ENABLED === 'true';
}
// Binary custody is an independent protocol7/channel3 opt-in. Legacy sync,
// Runtime and Calendar flags never initialize this broker's keyring or storage.
export function isAppAttachmentBrokerEnabled(): boolean {
  return isAppResourceSyncChannelEnabled()
    && process.env.DEFT_APP_ATTACHMENT_BROKER_ENABLED === 'true';
}
// Native Calendar uses its own host consent and atomic Run executor.
export function isAppNativeCalendarEnabled(): boolean {
  return APPS_ENABLED && APP_RUNS_ENABLED && APP_RUN_APP_ORIGIN_ENABLED
    && process.env.DEFT_APP_NATIVE_CALENDAR_ENABLED === 'true';
}
// Track A automation is an independent, deny-by-default privileged plane.
export const APP_AUTOMATIONS_ENABLED =
  process.env.DEFT_APP_AUTOMATIONS_ENABLED === 'true';

export function validateAppRunRolloutConfiguration(
  appRunsEnabled: boolean,
  legacyMcpCutoverEnabled: boolean,
  appOriginEnabled = false,
  appsEnabled = false,
  appAutomationsEnabled = false,
): void {
  if (legacyMcpCutoverEnabled && !appRunsEnabled) {
    throw Object.assign(new Error(
      'DEFT_APP_RUN_LEGACY_MCP_CUTOVER_ENABLED=true requires DEFT_APP_RUNS_ENABLED=true',
    ), { code: 'APP_RUN_LEGACY_ROLLOUT_INVALID' });
  }
  if (appOriginEnabled && (!appRunsEnabled || !appsEnabled)) {
    throw Object.assign(new Error(
      'DEFT_APP_RUN_APP_ORIGIN_ENABLED=true requires DEFT_APP_RUNS_ENABLED=true and DEFT_APPS_ENABLED=true',
    ), { code: 'APP_RUN_ORIGIN_ROLLOUT_INVALID' });
  }
  if (appAutomationsEnabled && (!appsEnabled || !appRunsEnabled || !appOriginEnabled)) {
    throw Object.assign(new Error(
      'DEFT_APP_AUTOMATIONS_ENABLED=true requires DEFT_APPS_ENABLED=true, DEFT_APP_RUNS_ENABLED=true, and DEFT_APP_RUN_APP_ORIGIN_ENABLED=true',
    ), { code: 'APP_AUTOMATION_ROLLOUT_INVALID' });
  }
}

validateAppRunRolloutConfiguration(
  APP_RUNS_ENABLED,
  APP_RUN_LEGACY_MCP_CUTOVER_ENABLED,
  APP_RUN_APP_ORIGIN_ENABLED,
  APPS_ENABLED,
  APP_AUTOMATIONS_ENABLED,
);
validateAppRunKeyringEnvironment(APP_RUNS_ENABLED, process.env.DEFT_APP_RUN_KEYRINGS);

// Private App state is independent, dormant, and never enabled by sync alone.
export function isAppPrivateStateEnabled(): boolean {
  return isAppExperienceResourceExposureEnabled() && process.env.DEFT_APP_PRIVATE_STATE_ENABLED === 'true';
}

// Reviewed owner connections are a separate default-off deployment boundary.
export function isAppOwnerConnectionsEnabled(): boolean {
  return isAppAttachmentBrokerEnabled() && process.env.DEFT_APP_OWNER_CONNECTIONS_ENABLED === 'true';
}
