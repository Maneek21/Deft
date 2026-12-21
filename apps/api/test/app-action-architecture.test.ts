import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const sourceRoot = fileURLToPath(new URL('../src/', import.meta.url));

async function typescriptFiles(directory: string): Promise<string[]> {
  const entries = await readdir(directory, { withFileTypes: true });
  const nested = await Promise.all(entries.map(async (entry) => {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) return typescriptFiles(path);
    return entry.isFile() && entry.name.endsWith('.ts') ? [path] : [];
  }));
  return nested.flat();
}

async function surfaceAdapterFiles(): Promise<string[]> {
  const routes = await typescriptFiles(join(sourceRoot, 'routes'));
  const libFiles = await typescriptFiles(join(sourceRoot, 'lib'));
  return [...routes, ...libFiles.filter((path) => {
    const sourcePath = relative(sourceRoot, path).replaceAll('\\', '/');
    return (
      (/^lib\/agent(?:-|\.)/.test(sourcePath) && !sourcePath.includes('/test/'))
      || sourcePath === 'lib/mcp-tools.ts'
      || sourcePath.startsWith('lib/mcp-tools/')
      || sourcePath === 'lib/app-action-operations.ts'
      || sourcePath === 'lib/app-service.ts'
      || sourcePath === 'lib/app-review-service.ts'
    );
  })];
}

function schemaImportBlocks(source: string): string[] {
  return [...source.matchAll(
    /import\s*\{([\s\S]*?)\}\s*from\s*['"]@deft\/db\/schema['"]/g,
  )].map((match) => match[1] ?? '');
}

test('AppActionService composes authorization, discovery, relation, and App Run preparation without effects', async () => {
  const service = await readFile(join(sourceRoot, 'lib/app-action-service.ts'), 'utf8');

  assert.match(service, /resourceAuthorizationService\.resolve\s*\(/);
  assert.match(service, /listResourceRelation\s*\(/);
  assert.match(service, /private readonly capability:\s*AppActionCapabilityPort\s*=\s*lazyCapability/);
  assert.match(service, /await import\(['"]\.\/capability-service\.js['"]\)/);
  assert.match(service, /this\.capability\.discover\s*\(/);
  assert.match(service, /getAppRunRuntime\s*\(/);
  assert.match(service, /inputPreparation\.protect\s*\(/);
  assert.match(service, /inputPreparation\.open\s*\(/);
  assert.match(service, /service\.submitPreparedApp\s*\(/);

  const prepareStart = service.indexOf('async prepare(');
  const prepareResolve = service.indexOf('const resolved = await this.#resolve', prepareStart);
  const firstFieldRead = service.indexOf('this.fieldReader.read', prepareStart);
  assert.ok(prepareStart >= 0 && prepareResolve > prepareStart && firstFieldRead > prepareResolve);

  const resolveStart = service.indexOf('async #resolve(');
  const resolveContext = service.indexOf('loadActionContext(', resolveStart);
  const resolveResource = service.indexOf('resourceAuthorizationService.resolve', resolveStart);
  assert.ok(resolveStart >= 0 && resolveContext > resolveStart && resolveResource > resolveContext);

  const invokeStart = service.indexOf('async invoke(');
  const invokeEnd = service.indexOf('\n  /** Host-only', invokeStart);
  const invokeSource = service.slice(invokeStart, invokeEnd);
  const invokeRevalidate = invokeSource.indexOf('await this.#revalidatePrepared');
  const invokeSubmit = invokeSource.indexOf('this.runs.submitPreparedApp');
  assert.ok(
    invokeStart >= 0
      && invokeEnd > invokeStart
      && invokeRevalidate >= 0
      && invokeSubmit > invokeRevalidate,
  );
  assert.match(invokeSource.slice(invokeSubmit), /current\.input_candidate/);

  const contextStart = service.indexOf('async function loadActionContext(');
  const contextEnd = service.indexOf('\nfunction assertPlacement(', contextStart);
  const contextSource = service.slice(contextStart, contextEnd);
  assert.match(contextSource, /installation\.active_grant_snapshot_id !== binding\.grant_snapshot_id/);
  assert.match(contextSource, /connection\.app_run_authorization_version !== binding\.connector_authorization_version/);
  assert.match(contextSource, /dependencyInstallation\.lifecycle_epoch !== lock\.dependency_lifecycle_epoch/);
  assert.match(contextSource, /await assertGrantAuthoritySurface\s*\(/);

  assert.doesNotMatch(service, /\bmcpClientManager\b/);
  assert.doesNotMatch(service, /\.executeTool\s*\(/);
  assert.doesNotMatch(service, /(?:PinnedMcp)?AppRunProviderExecutor|capability-providers\/mcp/);
  assert.doesNotMatch(service, /capabilityService\.invoke\s*\(/);
  assert.doesNotMatch(service, /(?:AppRunService|appRunService|\.service)\.submit\s*\(/);
  assert.doesNotMatch(service, /\.insert\s*\(\s*(?:appRuns|agentActions)\s*\)/);
});

test('generic App action owners use the closed interface registry without domain branches or provider loaders', async () => {
  const genericOwners = [
    'lib/app-action-service.ts',
    'lib/app-review-service.ts',
    'routes/app-actions.ts',
    'routes/app-runs.ts',
  ] as const;
  const domainBranch = /SandboxEmail|sandboxEmail|CONNECTED_APP_SANDBOX_OPERATION_NAME|['"]send_email['"]|\b(?:Contacts?|Campaigns?)\b/;
  for (const sourcePath of genericOwners) {
    const source = await readFile(join(sourceRoot, sourcePath), 'utf8');
    assert.doesNotMatch(source, domainBranch, `${sourcePath} must remain interface-driven`);
  }

  const actionService = await readFile(join(sourceRoot, 'lib/app-action-service.ts'), 'utf8');
  const reviewService = await readFile(join(sourceRoot, 'lib/app-review-service.ts'), 'utf8');
  for (const source of [actionService, reviewService]) {
    assert.match(source, /getConnectedAppPrivateInterface/);
    assert.match(source, /connectedAppActionBindingMatches/);
    assert.match(source, /connectedAppOperationMatches/);
  }
  assert.doesNotMatch(
    reviewService,
    /binding\.input_key\s*===\s*['"](?:to|subject|body_text)['"]/,
    'App review must read field-type constraints from the code-owned interface descriptor',
  );

  for (const sourcePath of [
    'lib/app-connected-contract.ts',
    'lib/app-action-service.ts',
    'lib/app-review-service.ts',
    'lib/app-run-provider-executor.ts',
    'lib/capability-service.ts',
  ]) {
    const source = await readFile(join(sourceRoot, sourcePath), 'utf8');
    for (const match of source.matchAll(/\bimport\s*\(\s*([^)]+)\)/g)) {
      assert.match(
        match[1]?.trim() ?? '',
        /^(['"])[^'"]+\1$/,
        `${sourcePath} may lazy-load only a fixed code-owned module`,
      );
    }
    assert.doesNotMatch(
      source,
      /\b(?:module_path|import_specifier|provider_loader|callback)\s*:/i,
      `${sourcePath} must not declare executable provider-loading metadata`,
    );
  }
});

test('routes, agent, MCP, and App lifecycle code cannot bypass the AppActionService authority seam', async () => {
  const appAuthorityTables = [
    'appInstallations',
    'appVersions',
    'appModuleBindings',
    'appGrantSnapshots',
    'appDependencyLocks',
    'appActionBindings',
    'appRuns',
  ] as const;
  const allowedAuthorityImports = new Map<string, ReadonlySet<string>>([
    // The connector management route must prevent deletion of a connector
    // retained by an immutable reviewed App binding.
    ['routes/mcp-connections.ts', new Set(['appActionBindings'])],
    // Approval carries immutable participant locators into the governed final
    // authority fence; attachment invoke checks protocol/operator after capture.
    ['routes/agent.ts', new Set(['appRuns', 'appVersions'])],
    ['routes/app-attachments.ts', new Set(['appVersions'])],
  ]);
  const authorityImportViolations: string[] = [];
  const appActionBypassViolations: string[] = [];
  const reviewManagementConsumers: string[] = [];

  for (const path of await surfaceAdapterFiles()) {
    const sourcePath = relative(sourceRoot, path).replaceAll('\\', '/');
    const source = await readFile(path, 'utf8');
    const appLifecycleOwner = sourcePath === 'lib/app-service.ts'
      || sourcePath === 'lib/app-review-service.ts';
    const importedSchema = schemaImportBlocks(source).join('\n');
    for (const table of appAuthorityTables) {
      if (
        !appLifecycleOwner
        && new RegExp(`\\b${table}\\b`).test(importedSchema)
        && !allowedAuthorityImports.get(sourcePath)?.has(table)
      ) authorityImportViolations.push(`${sourcePath}:${table}`);
    }

    if (!appLifecycleOwner && /app-review-service\.js['"]/.test(source)) {
      reviewManagementConsumers.push(sourcePath);
    }

    if (/\.submitPreparedApp\s*\(/.test(source)) {
      appActionBypassViolations.push(`${sourcePath}:submitPreparedApp`);
    }

    // Existing legacy/native Capability Service and agent_actions paths remain
    // out of scope. Once an adapter names AppActionService, it must not also
    // compose any lower-level App action execution or persistence boundary.
    if (!appLifecycleOwner && !/app-action-service\.js['"]|\bappActionService\b/.test(source)) continue;
    const forbidden = [
      /\bmcpClientManager\b/,
      /\.executeTool\s*\(/,
      /capabilityService\.invoke\s*\(/,
      /(?:PinnedMcp)?AppRunProviderExecutor|capability-providers\/mcp/,
      /(?:AppRunService|appRunService|\.service)\.submit\s*\(/,
      /\.submitPreparedApp\s*\(/,
      /\.insert\s*\(\s*(?:appRuns|agentActions)\s*\)/,
    ];
    for (const pattern of forbidden) {
      if (pattern.test(source)) appActionBypassViolations.push(`${sourcePath}:${pattern.source}`);
    }
  }

  for (const path of ['routes/agent.ts', 'routes/app-attachments.ts']) {
    const source = await readFile(join(sourceRoot, path), 'utf8');
    assert.doesNotMatch(source, /\.(?:insert|update|delete)\s*\(\s*(?:appRuns|appVersions)\b/,
      `${path} may locate authority but cannot create or mutate it`);
    assert.match(source, /eq\(appRuns\.org_id, user\.org_id\)|eq\(appRuntimeBindings\.org_id,actor\.org_id\)/);
    assert.match(source, /attachmentFinalAuthorityIsCurrent/);
    assert.match(source, /(?:nativeGuard|guard)[\s\S]*?attachmentFinalAuthorityIsCurrent/);
  }
  assert.deepEqual(authorityImportViolations, []);
  assert.deepEqual(appActionBypassViolations, []);
  assert.deepEqual(reviewManagementConsumers, ['routes/apps.ts']);
});

test('App Run approve and reject routes stay on the governed approval resolver', async () => {
  const routes = await readFile(join(sourceRoot, 'routes/agent.ts'), 'utf8');
  const uses = routes.match(/if \(isApprovalResolverAction\(action\.action\)\)/g) ?? [];
  assert.equal(uses.length, 2, 'approve and reject must share the App Run-aware resolver predicate');

  const resolver = await readFile(join(sourceRoot, 'lib/agent-approval-resolver.ts'), 'utf8');
  assert.match(
    resolver,
    /return action === 'email_send' \|\| action === 'app_record_mirror_nominate' \|\| action === APP_RUN_APPROVAL_ACTION \|\| action === DOCUMENT_EDIT_ACTION \|\| action === EXTERNAL_DECISION_ACTION \|\| MCP_ACTION_KINDS\.has\(action\);/,
  );
  // An agent's document edit suggestion (M6) is routed here and decided by its asker alone: no owner, admin or internal fallback.
  const suggestions = await readFile(join(sourceRoot, 'lib/document-suggestions.ts'), 'utf8');
  assert.match(suggestions, /export const DOCUMENT_EDIT_ACTION = 'edit_document';/);
  assert.match(
    resolver,
    /if \(row\.action === DOCUMENT_EDIT_ACTION\) \{\r?\n    const asker = options\.requesterId \?\? await loadActionRequesterId\(row\);\r?\n    return membership !== null && asker === userId \? null : 'only the person who asked may review this suggestion';\r?\n  \}/,
  );
  // Historical native proposals remain routable to a denial, never a new Send.
  assert.match(resolver, /if\(row\.source==='native_email'\|\|row\.action==='email_send'\)return \{status:'error',code:'UNSUPPORTED_ACTION',message:'The built-in mailbox action is retired'\}/);
  assert.doesNotMatch(resolver, /executeNativeEmailAction|completeNativeEmailConnection/);
});

test('automation worker cutover is host-only and reuses AppAction plus AppRun without a second executor', async () => {
  const service = await readFile(join(sourceRoot, 'lib/app-action-service.ts'), 'utf8');
  const start = service.indexOf('async invokeApprovedAutomation(');
  const firstVerification = service.indexOf('this.automationVerification.load', start);
  const prepare = service.indexOf('await this.prepare(', firstVerification);
  const protect = service.indexOf('this.preparedInput.protect', prepare);
  const secondVerification = service.indexOf('this.automationVerification.load', protect);
  const submit = service.indexOf('this.runs.submitPreparedApp', secondVerification);
  assert.ok(
    start >= 0
      && firstVerification > start
      && prepare > firstVerification
      && protect > prepare
      && secondVerification > protect
      && submit > secondVerification,
  );
  const automationSource = service.slice(start, service.indexOf('\n  async inspectRun(', start));
  assert.doesNotMatch(automationSource, /capabilityService\.invoke|\.executeTool\s*\(|\.insert\s*\(\s*appRuns/);
  assert.match(automationSource, /automation_claim_token: input\.claim_token/);
  assert.match(
    automationSource,
    /captureForPreparation\([\s\S]*?allow_automation_execution: true/,
    'the host automation seam must recapture the automation actor and policy before sealing the Run',
  );
  assert.equal(
    (service.match(/allow_automation_execution:\s*true/g) ?? []).length,
    1,
    'only invokeApprovedAutomation may opt into automation preparation authority',
  );

  const runService = await readFile(join(sourceRoot, 'lib/app-run-service.ts'), 'utf8');
  assert.match(runService, /expected_claim_token: automationClaimToken!/);
  const automationRepository = await readFile(
    join(sourceRoot, 'lib/app-automation-repository.ts'),
    'utf8',
  );
  assert.match(automationRepository, /eq\(appAutomationFires\.claim_token, input\.expected_claim_token\)/);
  assert.match(automationRepository, /gt\(appAutomationFires\.lease_expires_at, input\.terminal_at\)/);

  const consumers: string[] = [];
  for (const path of await typescriptFiles(sourceRoot)) {
    const sourcePath = relative(sourceRoot, path).replaceAll('\\', '/');
    if (sourcePath === 'lib/app-action-service.ts') continue;
    if (/\.invokeApprovedAutomation\s*\(/.test(await readFile(path, 'utf8'))) consumers.push(sourcePath);
  }
  assert.deepEqual(consumers, ['lib/app-automation-runtime.ts']);
  const runtime = await readFile(join(sourceRoot, 'lib/app-automation-runtime.ts'), 'utf8');
  assert.doesNotMatch(runtime, /capabilityService\.invoke|\.executeTool\s*\(|\.insert\s*\(\s*appRuns/);
  assert.match(runtime, /enqueueOrRearmFailed/);
  assert.match(runtime, /attempt:\$\{fire\.attempt_count\}/);
  const reconcile = runtime.slice(runtime.indexOf('const reconcileFire ='),
    runtime.indexOf('const result = await scanAppAutomationSlice'));
  assert.match(runtime, /appAutomationScanDatabase\(\)\.transaction\(run, scanSignal, deadline\)/);
  assert.match(runtime, /deliverFire: reconcileFire/);
  assert.match(reconcile, /await transaction\(async tx =>/);
  assert.match(reconcile, /enqueueOrRearmFailed\([\s\S]*?executor: tx[\s\S]*?chargeFailedAppAutomationFireDeliveryWithExecutor\(tx/,
    'queue rearm and attempt charging use the same bounded transaction');
  assert.match(reconcile, /getAppAutomationDefinitionWithExecutor\(tx,[\s\S]*?lock: true/);
  assert.match(reconcile, /getAppAutomationFireWithExecutor\(tx,[\s\S]*?lock: true/);
  assert.match(reconcile, /if \(currentTime\(\) >= definition\.valid_until \|\| catchUpExpired\(\)\) \{\s*throw/,
    'a queue-lock wait must not commit delivery after authority expiry');
  const queues = await readFile(join(sourceRoot, 'lib/queues.ts'), 'utf8');
  assert.match(queues, /export async function enqueueOrRearmFailed/);
  assert.match(queues, /AND status = 'failed'/);
  const routes: string[] = [];
  for (const path of await typescriptFiles(join(sourceRoot, 'routes'))) {
    if (/invokeApprovedAutomation/.test(await readFile(path, 'utf8'))) routes.push(path);
  }
  assert.equal(routes.length, 0, 'automation execution must not gain a public route');
});

test('automation authoring and management stay generic and derive resource pins on the host', async () => {
  const management = await readFile(
    join(sourceRoot, 'lib/app-automation-management-service.ts'),
    'utf8',
  );
  const routes = await readFile(join(sourceRoot, 'routes/apps.ts'), 'utf8');
  assert.doesNotMatch(management, /campaign|contact|newsletter/i);
  assert.doesNotMatch(management, /capabilityService\.invoke|\.executeTool\s*\(/);
  assert.match(
    management,
    /appActionService\.prepare\(\{\s*actor: interactiveAutomationActionActor\(actor\),?\s*\}/,
    'managed review must adapt the interactive REST transport to established human:ui App Action authority',
  );
  assert.match(management, /keep the original actor for approval\/audit/);
  assert.doesNotMatch(management, /source:\s*'rest'\s*\}\s*,\s*\{/);
  assert.match(
    management,
    /expected_review_digest:\s*expectedReviewDigest[\s\S]*?accept_code_owned_policy:\s*acceptCodeOwnedPolicy[\s\S]*?\.\.\.reviewRequest[\s\S]*?resolveReviewInput\(actor, appInstallationId, reviewRequest\)/,
    'create-only proof fields must be removed before strict review-request validation',
  );
  assert.match(management, /digestAppGrantValue\(record\.data\)/);
  assert.match(management, /prepareAppAutomationDefinitionReview/);
  assert.match(management, /createReviewedAppAutomationDefinition/);
  assert.match(management, /retry:[\s\S]*?eligible: false/);
  assert.doesNotMatch(management, /authorization_vector:[\s\S]*?projectDefinition/);
  assert.match(routes, /managerFromContext\(c\)[\s\S]*?automations/);
  assert.match(routes, /automations\/review/);
  assert.match(routes, /automations\/:definitionId\/pause/);
  assert.match(routes, /automations\/:definitionId\/resume/);
});
