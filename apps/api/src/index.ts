import { workerStartup } from './lib/worker-startup.js';
import { setStorageUseNotifier, setWorkspaceLimitNotifier } from './lib/workspace-limits.js';
import { noticeStorageUse, noticeWorkspaceAdmins } from './lib/workspace-limit-notice.js';
import {createNativeAdoptionSourceRoutes} from './routes/email-native-adoption-source.js';
import {appIntegrationToolRoutes} from './routes/app-integration-tools.js';
import {appLocalJobRoutes} from './routes/app-local-jobs.js';
import 'dotenv/config';
import { Hono } from 'hono';
import { cors } from 'hono/cors';
import { requestLogger } from './lib/request-logger.js';
import { contentFreeErrorHandler } from './lib/content-free-error-handler.js';
import { secureHeaders } from 'hono/secure-headers';
import { compress } from 'hono/compress';
import { sql } from 'drizzle-orm';
import { db } from './lib/db.js';
import {
  AGENT_CHANNEL_PROTOCOL_VERSION,
  DEFT_BUILD_COMMIT,
  DEFT_RELEASE_VERSION,
  DEFT_SCHEMA_HEAD,
} from './lib/agent-channel.js';
import { authRoutes } from './routes/auth.js';
import { twoStepRoutes } from './routes/two-step.js';
import { accountMailRoutes } from './routes/account-mail.js';
import { signInRoutes } from './routes/sign-ins.js';
import { spaceRoutes } from './routes/spaces.js';
import { messageRoutes } from './routes/messages.js';
import { notificationRoutes } from './routes/notifications.js';
import { inboxRoutes } from './routes/inbox.js';
import { attentionRoutes } from './routes/attention.js';
import { pushRoutes } from './routes/push.js';
import { huddleRoutes } from './routes/huddles.js';
import { orgRoutes } from './routes/org.js';
import { storageRoutes } from './routes/storage.js';
import { usageRoutes } from './routes/usage.js';
import { icsRoutes, icsPublicRoutes } from './routes/ics.js';
import { inviteRoutes } from './routes/invites.js';
import { uploadRoutes, fileServingRoutes } from './routes/upload.js';
import { avatarRoutes } from './routes/avatars.js';
import { workspaceRoutes } from './routes/workspace.js';
import { webSearchRoutes } from './routes/web-search.js';
import { connectedWritingRoutes } from './routes/connected-writing.js';
import { addressAppRoutes } from './routes/address-apps.js';
import { memberRoutes } from './routes/members.js';
import { projectRoutes } from './routes/projects.js';
import { taskRoutes } from './routes/tasks.js';
import { taskImportRoutes } from './routes/task-imports.js';
import { timeRoutes } from './routes/time.js';
import { taskSignOffRoutes } from './routes/task-sign-offs.js';
import { memberExportDownloadRoutes, memberExportRoutes } from './routes/member-exports.js';
import { agentRoutes } from './routes/agent.js';
import { dashboardRoutes } from './routes/dashboard.js';
import { searchRoutes } from './routes/search.js';
import { connectionRoutes } from './routes/connections.js';
import { pinRoutes } from './routes/pins.js';
import { scheduledRoutes } from './routes/scheduled.js';
import { agentScheduleRoutes } from './routes/agent-schedules.js';
import { reminderRoutes } from './routes/reminders.js';
import { recapRoutes } from './routes/recap.js';
import { canvasRoutes } from './routes/canvas.js';
import { aiTransformRoutes } from './routes/ai-transform.js';
import { userStatusRoutes } from './routes/user-status.js';
import { knowledgeRoutes, knowledgeAggRoutes } from './routes/knowledge.js';
import { bookmarkRoutes } from './routes/bookmarks.js';
import { groupRoutes } from './routes/groups.js';
import { teamRoutes } from './routes/teams.js';
import { emojiRoutes, emojiFileRoutes } from './routes/emoji.js';
import { workflowRoutes } from './routes/workflows.js';
import { crossReferenceRoutes } from './routes/cross-references.js';
import { nativeMentionRoutes } from './routes/native-mentions.js';
import { auditRoutes } from './routes/audit.js';
import { decisionRoutes } from './routes/decisions.js';
import { managerRoutes } from './routes/manager.js';
import { clipRoutes } from './routes/clips.js';
import { dailyNoteRoutes } from './routes/daily-notes.js';
import { driveRoutes } from './routes/drives.js';
import { driveFileRoutes, mcpDriveUploadRoutes } from './routes/drive-files.js';
import { createPublicFileLinkRoutes, driveFileLinkRoutes, fileLinkAdminRoutes } from './routes/drive-file-links.js';
import { documentOutsideLinkRoutes } from './routes/document-outside-links.js';
import { docFolderRoutes } from './routes/doc-folders.js';
import { linkedDocumentRoutes } from './routes/linked-documents.js';
import { documentRoutes, documentSettingsRoutes, documentTemplateRoutes } from './routes/documents.js';
import { taskViewRoutes } from './routes/task-views.js';
import { documentCommentRoutes } from './routes/document-comments.js';
import { documentAccessRequestRoutes } from './routes/document-access-requests.js';
import { hideDisabledSpreadsheetsMiddleware } from './lib/sheets-flag.js';
import { tagRoutes } from './routes/tags.js';
import { calendarRoutes } from './routes/calendar.js';
import { eventRoutes } from './routes/events.js';
import { wikiRoutes } from './routes/wiki.js';
import { agentEmployeeRoutes } from './routes/agent-employees.js';
import { personalAgentRoutes } from './routes/personal-agents.js';
import { projectHealthRoutes, projectUpdateRoutes } from './routes/project-updates.js';
import { mcpConnectionRoutes } from './routes/mcp-connections.js';
import { mcpAccessRoutes } from './routes/mcp-access.js';
import { agentChannelRoutes } from './routes/agent-channel.js';
import { oauthProtectedRoutes, oauthPublicRoutes, oauthWellKnownRoutes } from './routes/oauth-mcp.js';
import { apiKeyRoutes } from './routes/api-keys.js';
import { retiredMcpRoutes } from './routes/mcp-retired.js';
import {
  HERMES_MCP_ENDPOINT_PATH,
  mcpServerV1Routes,
} from './routes/mcp-server-v1.js';
import { agentPlanRoutes } from './routes/agent-plans.js';
import { metricsRoutes, requireMetricsBearer } from './routes/metrics.js';
import { skillsRoutes } from './routes/skills.js';
import { taskTemplateRoutes } from './routes/task-templates.js';
import { taskTemplateLibraryRoutes } from './routes/task-template-library.js';
import { workIntentRoutes } from './routes/work-intents.js';
import { workRecordRoutes } from './routes/work-records.js';
import { moduleRoutes } from './routes/modules.js';
import { moduleInstallationRoutes } from './routes/module-installations.js';
import { spaceSectionRoutes } from './routes/space-sections.js';
import { resourceRoutes } from './routes/resources.js';
import { appRoutes } from './routes/apps.js';
import { appActionRoutes } from './routes/app-actions.js';
import { appRunRoutes } from './routes/app-runs.js';
import { appDeveloperRoutes } from './routes/app-developer.js';
import { appRuntimeChannelRoutes } from './routes/app-runtime-channel.js';
import { appAttachmentSyncChannelRoutes } from './routes/app-attachment-sync-channel.js';
import { appResourceSyncChannelRoutes } from './routes/app-resource-sync-channel.js';
import { appResourceSyncLimits } from './middleware/app-resource-sync-limits.js';
import { appRuntimeManagementRoutes } from './routes/app-runtime-management.js';
import { appConnectionSessionRoutes } from './routes/app-connection-sessions.js';
import {createAppConnectionFormRoutes} from './routes/app-connection-forms.js';
import { appDataRoutes } from './routes/app-data.js';
import { appResourceObservationRoutes } from './routes/app-resource-observations.js';
import { appDataActionRoutes } from './routes/app-data-actions.js';
import { appResourceSyncManagementRoutes } from './routes/app-resource-sync-management.js';
import { appResourceAccessRoutes } from './routes/app-resource-access.js';
import { appAttachmentOwnerRoutes } from './routes/app-attachments.js';
import { appPrivateMcpRoutes } from './routes/app-private-mcp.js';
import { appPrivateDeftyRoutes } from './routes/app-private-defty.js';
import { appResourcePrivateReadRoutes } from './routes/app-resource-private-read.js';
import { appResourcePrivateReadLimits, appResourceSyncManagementLimits, createAppResourcePrivateReadLimits } from './middleware/app-resource-private-limits.js';
import { appRuntimeReviewRoutes } from './routes/app-runtime-review.js';
import { appRuntimeActionRoutes } from './routes/app-runtime-actions.js';
import { appExperienceRoutes } from './routes/app-experiences.js';
import {appIntegrationDestinationRoutes} from './routes/app-integration-destinations.js';
import {appIntegrationNotificationRoutes} from './routes/app-integration-notifications.js';
import {appIntegrationPreparationRoutes} from './routes/app-integration-preparations.js';
import {appIntegrationPermissionRoutes} from './routes/app-integration-permissions.js';
import {resourceSyncMemberAuthority} from './lib/app-resource-sync-web-authority.js';
import { appOwnerConnectionRoutes } from './routes/app-owner-connections.js';
import { createAppActionBatchRoutes } from './routes/app-action-batches.js';
import { createExperienceHumanActionRoutes } from './lib/app-experience-human-action-routes.js';
import { AppActionPayloadCapture } from './lib/app-action-payload-capture.js';
import { AppExperienceHumanActionService } from './lib/app-experience-human-action-service.js';
import { AppExperienceExposureService } from './lib/app-experience-exposure.js';
import { getAppRunRuntime } from './lib/app-run-runtime.js';
import { createAppPublicRoutes } from './routes/app-public.js';
import { AppPublicClaimService } from './lib/app-public-service.js';
import { appPublicManagementRoutes } from './routes/app-public-management.js';
import {createMountedAppIntegrationCaptureRoutes} from './routes/app-integration-capture-mounted.js';
import { APPS_ENABLED, APP_DEVELOPER_PAIRING_ENABLED } from './lib/env.js';
import { moduleTaskLinkRoutes } from './routes/module-task-links.js';
import { authMiddleware, authenticateWebRequest, releaseWebRequest } from './middleware/auth.js';
import { installRequestGate, isPublicApiRequest } from './middleware/request-gate.js';
import { PAUSED_ERROR, isPausedStart, isRefusedWhilePaused } from './lib/paused-start.js';
import { getSchemaApplied } from './lib/schema-applied.js';
import {
  authLimiter,
  authRefreshLimiter,
  forgotPasswordLimiter,
  inviteLimiter,
  appRuntimeLimiter,
  loginIpLimiter,
  agentRouteLimiter,
  agentChannelLimiter,
  mcpLimiter,
  registerUploadLimits,
  uploadLimiter,
  avatarLimiter,
  defaultLimiter,
  webhookLimiter,
  channelHookIpLimiter,
} from './middleware/rate-limit.js';
import { githubWebhookRoutes } from './routes/webhooks/github.js';
import { telemetryRoutes } from './routes/telemetry.js';
import { supportRoutes } from './routes/support.js';
import { telemetryResponseCapture } from './lib/telemetry/http-capture.js';
import { setApiRouteTemplates } from './lib/telemetry/route-templates.js';
import { corsAllowedWebOrigins } from './lib/web-origins.js';

// The admins' notice when a hosted workspace reaches a limit (workspace-limits.ts does not import it: see there).
setWorkspaceLimitNotifier(noticeWorkspaceAdmins);
setStorageUseNotifier(noticeStorageUse);

const app = new Hono();
app.onError(contentFreeErrorHandler);

const corsPolicy = cors({
  // Self-hosted: the configured web address plus the two local addresses.
  // Hosted: only the configured web address (lib/web-origins.ts).
  origin: (origin) => (corsAllowedWebOrigins().includes(origin) ? origin : null),
  credentials: true,
  allowHeaders: [
    'X-Email-Filename',
    // A drive file's name on upload (routes/drive-files.ts), percent-encoded.
    'X-Deft-File-Name',
    // Asks for a picture's small preview (routes/upload.ts); in the answer, the full picture's size.
    'X-Deft-Picture',
    'X-Email-Draft-Revision',
    'Idempotency-Key',
    'Content-Type',
    'Authorization',
    'x-deft-audit-token',
    'MCP-Protocol-Version',
    'Mcp-Method',
    'Mcp-Name',
    // The version of an uploaded app that an update of it replaces (routes/modules.ts).
    'If-Match',
  ],
  allowMethods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  // Retry-After: the web app waits as a 429 asks (lib/api.ts refresh back-off).
  // WWW-Authenticate & Mcp-Session-Id: allow MCP clients to inspect OAuth challenges and headers.
  exposeHeaders: [
    'Content-Disposition',
    'X-Content-Type-Options',
    'X-Deft-Error-Reference',
    'X-Deft-Picture',
    // Which showing of an app a file or a picture belongs to (routes/app-experiences.ts); the web app keeps no other.
    'X-Deft-Exposure-Id',
    'X-Deft-Exposure-Epoch',
    'Retry-After',
    'WWW-Authenticate',
    'Mcp-Session-Id',
  ],
});

// Task 4 (private-alpha): security headers. Browsers loading API responses
// cross-origin only see JSON — no script-src needed here. xFrameOptions
// blocks the API itself from being iframed even though there's no HTML;
// defense in depth.
const securityHeaders = secureHeaders({
  xFrameOptions: 'DENY',
  xContentTypeOptions: 'nosniff',
  referrerPolicy: 'strict-origin-when-cross-origin',
  strictTransportSecurity: 'max-age=31536000; includeSubDomains',
});
// Also applied to responses the request gate produces before routing.
const edgeMiddleware = [requestLogger, corsPolicy, securityHeaders];
for (const middleware of edgeMiddleware) app.use('*', middleware);
const gzipCompress = compress();
const COMPRESS_SKIP_PREFIXES = [
  '/api/mcp/v1',
  '/api/agent-channel/v1',
  '/api/agent/stream',
  '/api/app-runtime',
];
app.use('*', async (c, next) => {
  const accept = c.req.header('accept') ?? '';
  const path = c.req.path;
  if (
    accept.includes('text/event-stream')
    || COMPRESS_SKIP_PREFIXES.some((prefix) => path.startsWith(prefix))
  ) {
    return next();
  }
  return gzipCompress(c, next);
});
// Hosted cells: any other 5xx answer becomes a scrubbed error event (lib/telemetry).
app.use('*', telemetryResponseCapture);

// Public routes
app.route('/.well-known', oauthWellKnownRoutes);
app.route('/oauth', oauthPublicRoutes);
// Keep credential-changing auth endpoints under the strict brute-force limiter,
// but let read-only session checks use the normal app budget. UI-heavy pages
// can call /auth/me repeatedly during navigation; treating those like login
// attempts makes a valid session look expired after a short local demo sweep.
app.use('/api/auth/login', loginIpLimiter);
app.use('/api/auth/signup', authLimiter);
// Refresh is limited per session with a broad address ceiling, so a whole
// office behind one address can refresh at once (middleware/rate-limit.ts).
app.use('/api/auth/refresh', authRefreshLimiter);
app.use('/api/auth/logout', authLimiter);
app.use('/api/auth/forgot-password', forgotPasswordLimiter);
app.use('/api/auth/reset-password', authLimiter);
app.use('/api/auth/has-workspace', defaultLimiter);
app.use('/api/auth/me', defaultLimiter);
app.use('/api/auth/me/appearance', defaultLimiter);
app.use('/api/auth/onboarding', defaultLimiter);
// Two-step verification. The network-address limiter is only a coarse outer
// guard; wrong codes are limited per account (lib/two-step-service.ts).
app.use('/api/auth/two-step/*', loginIpLimiter);
app.route('/api/auth/two-step', twoStepRoutes);
// A person's own emails on a hosted workspace; each kind has its own limits (lib/account-mail.ts).
// The web app reports use here all day, so it never spends the budget of sign-in.
app.use('/api/auth/email/*', defaultLimiter);
app.route('/api/auth/email', accountMailRoutes);
// Where a person is signed in; ending sign-ins has its own limit (middleware/rate-limit.ts).
app.use('/api/auth/sign-ins/*', defaultLimiter);
app.route('/api/auth/sign-ins', signInRoutes);
app.route('/api/auth', authRoutes);

// The old MCP address: switched off, names the current one
app.use('/mcp/*', mcpLimiter);
app.route('/mcp', retiredMcpRoutes);

// Phase 3 MCP server v1 — Gateway bearer auth, mounted before authMiddleware
app.use('/api/mcp/v1/*', mcpLimiter);
app.route('/api/mcp/v1', mcpServerV1Routes);
app.use(`${HERMES_MCP_ENDPOINT_PATH}/*`, mcpLimiter);
app.route(HERMES_MCP_ENDPOINT_PATH, mcpServerV1Routes);
app.use('/api/agent-channel/v1/*', agentChannelLimiter);
app.route('/api/agent-channel/v1', agentChannelRoutes);

// Phase 10 — Prometheus metrics export, own bearer scheme, mounted before
// authMiddleware so scrapers don't need a JWT.
app.route('/api/metrics', metricsRoutes);

// Task 8.7 — external webhook endpoints (GitHub). Verified via provider-
// specific HMAC header (GITHUB_WEBHOOK_SECRET), not JWT — mounted before
// authMiddleware.
app.use('/api/webhooks/*', webhookLimiter);
app.route('/api/webhooks', githubWebhookRoutes);

// Block 3.3 — per-agent external webhooks. POST with secret in header,
// no JWT. Management routes under /api/agent-webhooks are JWT-gated and
// mounted AFTER authMiddleware below.
const { publicAgentWebhookRoutes, agentWebhookRoutes } = await import('./routes/agent-webhooks.js');
app.use('/api/agent-webhooks/*', webhookLimiter);
app.route('/api/agent-webhooks', publicAgentWebhookRoutes);

// Incoming channel webhooks: POST /api/hooks/:id/:token, the token in the
// path is the credential (request-gate.ts exempts only this POST). The
// owner and admin routes under /api/spaces/:spaceId/hooks are mounted after
// authMiddleware below.
const { publicChannelHookRoutes, channelHookAdminRoutes } = await import('./routes/channel-hooks.js');
app.use('/api/hooks/*', channelHookIpLimiter);
app.route('/api/hooks', publicChannelHookRoutes);

// Public ICS calendar feed. The publish token in the URL is the only
// credential; mounted before authMiddleware so calendar clients can
// subscribe without a JWT. Carries its own failed-lookup per-IP and
// per-token rate limits (routes/ics.ts).
app.route('/api/ics', icsPublicRoutes);

// Public invite preview/accept. The token travels in the POST body (the link
// carries it after `#`); the legacy GET preview path is redacted in the
// request log. Admin shares link out-of-band per "Email: none" design.
// Mounted before authMiddleware and before the default limiter, so it carries
// its own per-IP limiter.
app.use('/api/invites/*', inviteLimiter);
app.route('/api/invites', inviteRoutes);

// Download links for files in drives: whoever has the token opens the link and
// downloads its file with no session. The token travels in the POST body, never
// in a URL. The same for links to a copy of a document. Exactly these four
// POSTs are open (request-gate.ts), with their own limits per client address
// and per link; the routes to manage links are mounted after authMiddleware
// below.
app.route('/api/file-links', createPublicFileLinkRoutes());

// A person's download of their own data: the browser sends a form with a pass
// that works once (routes/member-exports.ts). Exactly this POST is open.
app.on('POST', '/api/member-exports/download', defaultLimiter);
app.route('/api/member-exports', memberExportDownloadRoutes);

// Browser errors, reported by the web app to its own cell, signed in or not.
// Hosted cells scrub and forward them; every other install keeps nothing.
// Its own limits per session and per client address (routes/telemetry.ts).
app.route('/api/telemetry', telemetryRoutes);

// Protected routes
if (APP_DEVELOPER_PAIRING_ENABLED) {
  app.use('/api/app-developer/*', authLimiter);
  app.route('/api/app-developer', appDeveloperRoutes);
}
// Runtime credentials have a separate audience; never accept browser cookies.
if (APPS_ENABLED) {
  app.use('/api/app-runtime/channel/*', appRuntimeLimiter);
  app.route('/api/app-runtime/channel', appRuntimeChannelRoutes);
  app.use('/api/app-resource-sync/channel/*', appResourceSyncLimits);
  app.use('/api/app-resource-sync-channel/v3/*',appResourceSyncLimits);
  app.route('/api/app-resource-sync-channel/v3',appAttachmentSyncChannelRoutes);
  app.route('/api/app-resource-sync/channel', appResourceSyncChannelRoutes);
  // Owner controls and private reads verify a live web SID themselves. Employee
  // and Runtime credentials must never reach these human-only surfaces.
  app.use('/api/app-resource-sync-management/*', appResourceSyncManagementLimits);
  app.route('/api/app-resource-sync-management', appResourceSyncManagementRoutes);
  app.use('/api/app-resource-private/*', appResourcePrivateReadLimits);
  app.use('/api/private-resources/*',appResourcePrivateReadLimits);
  app.route('/api/private-resources',appAttachmentOwnerRoutes);
  app.route('/api/app-resource-private', appResourcePrivateReadRoutes);
  app.use('/api/app-resource-access/*', createAppResourcePrivateReadLimits());
  app.route('/api/app-resource-access', appResourceAccessRoutes);
  app.use('/api/app-private-mcp/*', createAppResourcePrivateReadLimits());
  app.route('/api/app-private-mcp', appPrivateMcpRoutes);
  app.use('/api/apps/private-defty/*', createAppResourcePrivateReadLimits());
  app.route('/api/apps/private-defty', appPrivateDeftyRoutes);
}
if (APPS_ENABLED && process.env.DEFT_APP_PUBLIC_INGRESS_ENABLED === 'true') {
  app.route('/api/public/apps', createAppPublicRoutes(new AppPublicClaimService({ enabled: true })));
}
// Each connection route authenticates its own purpose: exact human web SID for
// owner operations, distinct admitted operator credential for introspection.
app.route('/api/app-connection-sessions', appConnectionSessionRoutes);
app.route('/api/app-connection-forms', createAppConnectionFormRoutes());
app.route('/api/app-local-jobs',appLocalJobRoutes);
app.route('/api/app-data', appDataRoutes);
app.route('/api/app-integration-tools',appIntegrationToolRoutes);
app.route('/api/app-resource-observations', appResourceObservationRoutes);
app.route('/api/app-data', appDataActionRoutes);
// Pre-session ticket-authenticated binary staging for MCP Drive uploads
// (HMAC-SHA256 single-use X-Deft-Upload-Token issued by drive_upload_prepare).
app.use('/api/mcp-drive-upload/*', uploadLimiter);
app.route('/api/mcp-drive-upload', mcpDriveUploadRoutes);
// A list of many people reads one small picture each: their own budget, so they never use up the app's.
app.use('/api/avatars/*', authMiddleware, avatarLimiter);
app.route('/api/avatars', avatarRoutes);
app.use('/api/*', authMiddleware);
app.use('/api/*', defaultLimiter);
app.use('/api/agent/*', agentRouteLimiter);
registerUploadLimits(app);
app.route('/api/agent-webhooks', agentWebhookRoutes);
app.route('/api/spaces', channelHookAdminRoutes);
app.route('/api/spaces', spaceRoutes);
app.route('/api/messages', messageRoutes);
app.route('/api/notifications', notificationRoutes);
app.route('/api/inbox', inboxRoutes);
app.route('/api/attention', attentionRoutes);
app.route('/api/push', pushRoutes);
app.route('/api/huddles', huddleRoutes);
app.route('/api/org', orgRoutes);
app.route('/api/storage', storageRoutes);
app.route('/api/usage', usageRoutes);
app.route('/api/workspace', workspaceRoutes);
app.route('/api/web-search', webSearchRoutes);
app.route('/api/connected-writing', connectedWritingRoutes);
app.route('/api/address-apps', addressAppRoutes);
app.route('/api/ics', icsRoutes);
app.route('/api/upload', uploadRoutes);
app.route('/api/files/emoji', emojiFileRoutes);
app.route('/api/files', fileServingRoutes);
app.route('/api/members', memberRoutes);
app.route('/api/support', supportRoutes);
app.route('/api/projects', projectRoutes);
app.route('/api/tasks', taskRoutes);
app.route('/api/task-imports', taskImportRoutes);
app.route('/api/time', timeRoutes);
app.route('/api/tasks', taskSignOffRoutes);
app.route('/api/agent', agentRoutes);
app.route('/api/dashboard', dashboardRoutes);
app.route('/api/search', searchRoutes);
app.route('/api/connections', connectionRoutes);
app.route('/api/spaces', pinRoutes);
app.route('/api/spaces', recapRoutes);
app.route('/api/spaces', canvasRoutes);
app.route('/api/ai', aiTransformRoutes);
app.route('/api/scheduled-messages', scheduledRoutes);
app.route('/api/agent-schedules', agentScheduleRoutes);
app.route('/api/reminders', reminderRoutes);
app.route('/api/users', userStatusRoutes);
app.route('/api/spaces', knowledgeRoutes);
app.route('/api/knowledge', knowledgeAggRoutes);
app.route('/api/wiki', wikiRoutes);
app.route('/api/bookmarks', bookmarkRoutes);
app.route('/api/groups', groupRoutes);
app.route('/api/teams', teamRoutes);
app.route('/api/emoji', emojiRoutes);
app.route('/api/workflows', workflowRoutes);
app.route('/api', crossReferenceRoutes);
app.route('/api/native-mentions', nativeMentionRoutes);
app.route('/api', moduleTaskLinkRoutes);
app.route('/api/audit', auditRoutes);
app.route('/api/decisions', decisionRoutes);
app.route('/api/manager', managerRoutes);
app.route('/api/clips', clipRoutes);
app.route('/api/daily-notes', dailyNoteRoutes);
app.route('/api/drives', driveRoutes);
app.route('/api/drive-files', driveFileLinkRoutes);
app.route('/api/drive-files', driveFileRoutes);
app.route('/api/file-links', fileLinkAdminRoutes);
app.route('/api/doc-folders', docFolderRoutes);
// Sheets off switch: fail-closed 404 on any spreadsheet ID across all /api/documents/:id* routes when disabled.
app.use('/api/documents/:id', hideDisabledSpreadsheetsMiddleware);
app.use('/api/documents/:id/*', hideDisabledSpreadsheetsMiddleware);
// A project's Docs tab and a task's linked docs: /api/projects/:id/documents, /api/tasks/:id/documents.
app.route('/api', linkedDocumentRoutes);
// S1: a document's comments, before the document routes so /:id/comments is theirs.
app.route('/api/documents/:id/comments', documentCommentRoutes);
// B3: requests for access to a document, before the document routes too.
app.route('/api/documents/:id/access-requests', documentAccessRequestRoutes);
// Links to a copy of a document, before the document routes too.
app.route('/api/documents/:id/outside-links', documentOutsideLinkRoutes);
app.route('/api/documents', documentRoutes);
// Drives S4: a document's live task view, its rows read for each viewer.
app.route('/api/task-views', taskViewRoutes);
app.route('/api/document-templates', documentTemplateRoutes);
app.route('/api/document-settings', documentSettingsRoutes);
app.route('/api/tags', tagRoutes);
app.route('/api/calendar', calendarRoutes);
app.route('/api/events', eventRoutes);
app.route('/api/agent-employees', agentEmployeeRoutes);
app.route('/api/personal-agents', personalAgentRoutes);
app.route('/api/member-exports', memberExportRoutes);
app.route('/api/mcp-connections', mcpConnectionRoutes);
app.route('/api/mcp-access', mcpAccessRoutes);
app.route('/api/oauth', oauthProtectedRoutes);
app.route('/api/api-keys', apiKeyRoutes);
app.route('/api/agent-plans', agentPlanRoutes);
app.route('/api/skills', skillsRoutes);
// Task 4.11 — /api/projects/:id/apply-template (template bulk-create)
app.route('/api/projects', taskTemplateRoutes);
// How a project is doing: /api/projects/:id/updates, and the mark of each project
app.route('/api/projects', projectUpdateRoutes);
app.route('/api/project-health', projectHealthRoutes);
// /api/task-templates — the workspace's own templates (make, change, delete), then list + detail
app.route('/api/task-templates', taskTemplateLibraryRoutes);
app.route('/api/task-templates', taskTemplateRoutes);
app.route('/api/work-intents', workIntentRoutes);
app.route('/api/work-records', workRecordRoutes);
app.route('/api/modules', moduleRoutes);
app.route('/api/module-installations', moduleInstallationRoutes);
app.route('/api/space-sections', spaceSectionRoutes);
if (APPS_ENABLED) {
  app.route('/api/resources', resourceRoutes);
  app.route('/api/apps/public', appPublicManagementRoutes);
  app.route('/api/apps/runtime', appRuntimeManagementRoutes);
  app.route('/api/app-runtime-review', appRuntimeReviewRoutes);
  app.route('/api/app-runtime-actions', appRuntimeActionRoutes);
  app.route('/api/app-experiences', appExperienceRoutes);
  const integrationHuman=async(c:import('hono').Context)=>{const auth=await resourceSyncMemberAuthority(c.req.header('authorization'));return {kind:'human' as const,org_id:auth.actor.org_id,user_id:auth.actor.actor_id,principal_id:auth.web_session.sid,access_expires_at:auth.web_session.expires_at};};
  app.route('/api/app-integrations/destinations',appIntegrationDestinationRoutes(integrationHuman));
  app.route('/api/app-integrations/notifications',appIntegrationNotificationRoutes(integrationHuman));
  app.route('/api/app-integrations/permissions',appIntegrationPermissionRoutes(async c=>{const caller=await integrationHuman(c);return {org_id:caller.org_id,user_id:caller.user_id,sid:caller.principal_id,access_expires_at:caller.access_expires_at};}));
  app.route('/api/app-integrations/preparations',appIntegrationPreparationRoutes(async c=>{const caller=await integrationHuman(c);return {org_id:caller.org_id,user_id:caller.user_id,sid:caller.principal_id,access_expires_at:caller.access_expires_at};}));
  app.route('/api/app-owner-connections', appOwnerConnectionRoutes);
  app.route('/api/app-action-batches', createAppActionBatchRoutes());
  app.route('/api/app-integrations/knowledge', createMountedAppIntegrationCaptureRoutes());
  app.route('/api/email-adoption',createNativeAdoptionSourceRoutes());
  app.route('/api/app-experiences', createExperienceHumanActionRoutes(async () => {
    const runtime = await getAppRunRuntime();
    return new AppExperienceHumanActionService(new AppExperienceExposureService(runtime.keys), runtime,
      () => new Date(), new AppActionPayloadCapture(runtime.keys));
  }));
  app.route('/api/apps', appRoutes);
  app.route('/api/app-actions', appActionRoutes);
  app.route('/api/app-runs', appRunRoutes);
}

// schema_head is what this release expects; schema_applied is the newest row
// of the upgrade ledger (cached), and schema_applied_state says whether it was
// read (`ok`), the ledger is missing (`no_ledger`), or the database could not
// be read in time (`unavailable`, last known value or null). /health/ready
// reports an unreachable database.
app.get('/health', async (c) => {
  const applied = await getSchemaApplied();
  return c.json({
    status: 'ok',
    release: DEFT_RELEASE_VERSION,
    commit: DEFT_BUILD_COMMIT,
    schema_head: DEFT_SCHEMA_HEAD,
    schema_applied: applied.value,
    schema_applied_state: applied.state,
    agent_channel_protocol: AGENT_CHANNEL_PROTOCOL_VERSION,
    paused: isPausedStart(),
  });
});

app.get('/health/ready', async (c) => {
  try {
    const result = await db.execute(sql`
      SELECT
        (
          SELECT COUNT(*)::int
          FROM pg_attribute
          WHERE attrelid = to_regclass('public.agent_channel_events')
            AND attnum > 0
            AND NOT attisdropped
            AND attname IN ('claim_token', 'claim_owner', 'lease_expires_at')
        ) AS channel_column_count,
        (to_regclass('public.wiki_memory_syncs') IS NOT NULL) AS has_memory_sync
    `);
    const rows = Array.isArray(result) ? result : ('rows' in result ? result.rows : []);
    const row = rows[0] as { channel_column_count?: number; has_memory_sync?: boolean } | undefined;
    const ready = Number(row?.channel_column_count ?? 0) === 3 && row?.has_memory_sync === true && workerStartup.isReady();
    return c.json({
      status: ready ? 'ready' : 'not_ready',
      release: DEFT_RELEASE_VERSION,
      commit: DEFT_BUILD_COMMIT,
      schema_head: DEFT_SCHEMA_HEAD,
      agent_channel_protocol: AGENT_CHANNEL_PROTOCOL_VERSION,
      paused: isPausedStart(),
      checks: {
        agent_channel_v2_schema: Number(row?.channel_column_count ?? 0) === 3,
        wiki_memory_sync: row?.has_memory_sync === true,
        job_workers: workerStartup.isReady(),
      },
    }, ready ? 200 : 503);
  } catch (err) {
    return c.json({
      status: 'not_ready',
      error: 'Database readiness check failed',
      code: 'DATABASE_NOT_READY',
      paused: isPausedStart(),
    }, 503);
  }
});

app.get('/health/queue', async (c) => {
  const authError = requireMetricsBearer(c);
  if (authError) return authError;

  try {
    const [{ getQueueHealthSnapshot }, { getWorkerStatus }] = await Promise.all([
      import('./lib/queue-health.js'),
      import('./workers/index.js'),
    ]);
    return c.json(await getQueueHealthSnapshot(getWorkerStatus()));
  } catch (err) {
    return c.json({ error: 'Failed to query queue health', code: 'INTERNAL_ERROR' }, 500);
  }
});

// Browser reports of failed API calls are matched against these templates.
setApiRouteTemplates(app.routes);

// Path and session checks that run before routing, for every request.
installRequestGate(app, {
  isPublic: isPublicApiRequest,
  authenticate: authenticateWebRequest,
  release: releaseWebRequest,
  edgeMiddleware,
  // Paused start: refuse every change except login, refresh and logout, on
  // every route (MCP, OAuth, webhooks, App Runtime, uploads included).
  refuse: (method, path) => (isRefusedWhilePaused(method, path) ? { ...PAUSED_ERROR, status: 503 } : null),
});

export { app };
export default app;
