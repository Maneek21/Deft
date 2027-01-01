import { Hono, type Context } from 'hono';
import { bodyLimit } from '../lib/request-body.js';
import { z } from 'zod';
import {
  MODULE_LIMITS,
  ModuleExpectedRevisionSchema,
  ModuleFieldKeySchema,
  ModuleIdempotencyKeySchema,
  ModuleKeySchema,
  ModuleManifestDigestSchema,
  ModuleRelationPatchSchema,
  ModuleRelationReplaceRequestSchema,
  ModuleRecordDataSchema,
  ModuleRecordQueryRequestSchema,
  ModuleRecordSummaryRequestSchema,
  ModuleSavedViewCreateRequestSchema,
  ModuleSavedViewUpdateRequestSchema,
  ModuleSlugSchema,
  ModuleRecordArchiveRequestSchema,
  ModuleRecordRestoreRequestSchema,
  ModuleArchiveListRequestSchema,
  ModuleDuplicateListRequestSchema,
  ModuleImportPreviewRequestSchema,
  ModuleImportCommitRequestSchema,
} from '@deft/shared/modules';
import type { AuthUser } from '../middleware/auth.js';
import {
  RESOURCE_CONTRACT_VERSIONS,
  ResourceRelationReplaceInputV1Schema,
  type ModuleResourceRefV1,
} from '@deft/shared/resources';
import {
  archiveModuleRecord,
  listArchivedModuleRecords,
  restoreModuleRecord,
  listModuleDuplicateCandidates,
  previewModuleMerge,
  commitModuleMerge,
  listModuleMergeHistory,
  previewModuleImport,
  commitModuleImport,
  createModuleSavedView,
  createModuleRecord,
  deleteModuleSavedView,
  getModuleRecordRelations,
  getModuleRelatedLatest,
  getModuleInstallation,
  getModuleRecord,
  humanModuleActor,
  installBundledModule,
  assertModuleIdentityNotReserved,
  installModuleFromManifest,
  listBundledModuleViews,
  listModuleInstallationsAndUnreadable,
  listModuleNavigation,
  listModuleRecords,
  listIncomingModuleLinks,
  listIncomingModuleRecords,
  listModuleRecordReferences,
  listModuleSavedViews,
  queryModuleRecords,
  summarizeModuleRecords,
  replaceModuleRecordRelations,
  updateBundledModule,
  checkModuleInstallationUpgrade,
  replaceModuleManifest,
  updateModuleInstallation,
  updateModuleRecord,
  updateModuleSavedView,
} from '../lib/module-service.js';
import { createAppDateReminder, deleteAppDateReminder, listAppDateReminders, previewAppDateReminder, stoppedReminders, updateAppDateReminder } from '../lib/app-date-reminders.js';
import { appsWithReminders } from '../lib/app-date-reminder-marks.js';
import { isModuleError, ModuleError } from '../lib/module-errors.js';
import { exportModuleListCsv } from '../lib/module-csv-export.js';
import { csvFileResponse, TASK_EXPORT_RETRY_SECONDS, TaskExportError } from '../lib/task-csv-export.js';
import { parseModuleManifestUpload } from '../lib/module-manifest-upload.js';
import {
  listResourceRelation,
  replaceResourceRelation,
  ResourceRelationError,
} from '../lib/resource-relation-service.js';
import { isResourceAuthorizationError } from '../lib/resource-authorization.js';
import { resolveCandidates } from '../lib/resource-search-service.js';

export const moduleRoutes = new Hono();

const lifecycleSchema = z.strictObject({
  enabled: z.boolean().optional(),
  agent_access: z.enum(['none', 'read', 'write']).optional(),
}).refine(
  (value) => value.enabled !== undefined || value.agent_access !== undefined,
  'At least one app setting is required',
);

const recordInput = ModuleRecordDataSchema.refine(data => Object.values(data).every(value =>
  Array.isArray(value) ? value.every(item => !item.includes('\0')) : typeof value !== 'string' || !value.includes('\0')
), 'Record text cannot contain a null character');

// Keep the shared batch limits and validate each row like a single record.
const importRows = ModuleImportPreviewRequestSchema.shape.rows.pipe(z.array(recordInput));

const createBodySchema = z.strictObject({
  collection_key: ModuleKeySchema,
  data: recordInput,
  relations: ModuleRelationPatchSchema.default({}),
  expected_manifest_digest: ModuleManifestDigestSchema,
  idempotency_key: ModuleIdempotencyKeySchema,
});

// Zod 4 deliberately rejects `.omit()` on a schema with refinements. Keep the
// route body schema explicit so importing this router cannot throw, while
// preserving the shared update contract's cross-field checks.
const updateBodySchema = z
  .strictObject({
    patch: recordInput.default({}),
    unset_fields: z.array(ModuleFieldKeySchema).max(MODULE_LIMITS.fields_per_collection).default([]),
    relations: ModuleRelationPatchSchema.default({}),
    expected_revision: ModuleExpectedRevisionSchema,
    expected_manifest_digest: ModuleManifestDigestSchema,
    idempotency_key: ModuleIdempotencyKeySchema.optional(),
  })
  .superRefine((input, ctx) => {
    if (
      Object.keys(input.patch).length === 0
      && input.unset_fields.length === 0
      && Object.keys(input.relations).length === 0
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['patch'],
        message: 'Update must patch, unset, or replace at least one field',
      });
    }
    const seen = new Set<string>();
    input.unset_fields.forEach((field, index) => {
      if (seen.has(field)) {
        ctx.addIssue({
          code: 'custom',
          path: ['unset_fields', index],
          message: `Unset fields must not contain duplicates: ${field}`,
        });
      }
      seen.add(field);
      if (Object.hasOwn(input.patch, field)) {
        ctx.addIssue({
          code: 'custom',
          path: ['unset_fields', index],
          message: `Field cannot be patched and unset in the same update: ${field}`,
        });
      }
    });
  });
const archiveBodySchema = ModuleRecordArchiveRequestSchema.omit({ record_id: true });
const recordQueryBodySchema = ModuleRecordQueryRequestSchema.omit({ module_id: true });
/**
 * The most a request for a list of records, or for its totals, may hold. These
 * two stay open while the workspace is read-only (lib/paused-start.ts).
 */
const recordReadBodyLimit = bodyLimit({
  maxSize: 1024 * 1024,
  onError: (c) => c.json({ error: 'This request is too large.', code: 'PAYLOAD_TOO_LARGE' }, 413),
});
const resourceRelationReplaceBodySchema = z.strictObject({
  refs: ResourceRelationReplaceInputV1Schema.shape.refs,
  expected_revision: ResourceRelationReplaceInputV1Schema.shape.expected_revision,
  idempotency_key: ResourceRelationReplaceInputV1Schema.shape.idempotency_key,
});

function actorFromContext(c: Context) {
  const user = c.get('user') as AuthUser;
  return humanModuleActor({
    orgId: user.org_id,
    userId: user.id,
    role: user.role ?? 'member',
    source: 'rest',
  });
}

export function moduleManagerFromContext(c: Context) {
  const actor = actorFromContext(c);
  if (actor.kind !== 'human' || (actor.role !== 'owner' && actor.role !== 'admin')) {
    throw new ModuleError(
      'Only workspace owners and admins can manage apps',
      'MODULE_ACCESS_DENIED',
      403,
    );
  }
  return actor;
}

export function moduleFailure(c: Context, error: unknown) {
  if (error instanceof ResourceRelationError) {
    return c.json({ error: error.message, code: error.code }, error.status);
  }
  if (isModuleError(error)) {
    return c.json({
      error: error.message,
      code: error.code,
      ...(error.details ? { details: error.details } : {}),
    }, error.status);
  }
  if (error instanceof z.ZodError) {
    return c.json({
      error: 'Invalid app request',
      code: 'VALIDATION_ERROR',
      details: { issues: error.issues.map((issue) => ({ path: issue.path, message: issue.message })) },
    }, 400);
  }
  console.error('[modules] request failed:');
  return c.json({ error: 'App request failed', code: 'INTERNAL_ERROR' }, 500);
}

function moduleResourceRef(
  installationId: string,
  resourceType: string,
  resourceId: string,
): ModuleResourceRefV1 {
  return {
    schema_version: RESOURCE_CONTRACT_VERSIONS.ref,
    provider: { kind: 'module', provider_instance_id: installationId },
    resource_type: resourceType,
    resource_id: resourceId,
  };
}

moduleRoutes.get('/', async (c) => {
  try {
    const actor = actorFromContext(c);
    const includeDisabled = actor.kind === 'human' && (actor.role === 'owner' || actor.role === 'admin');
    const { modules, unreadable } = await listModuleInstallationsAndUnreadable(actor, { includeDisabled });
    if (!includeDisabled) return c.json({ modules });
    // The way to an app's reminders stays while it has any, also without a date field.
    const reminding = await appsWithReminders(actor.org_id);
    return c.json({ modules: modules.map((module) => reminding.has(module.id) ? { ...module, has_date_reminders: true } : module), unreadable_modules: unreadable });
  } catch (error) {
    return moduleFailure(c, error);
  }
});

moduleRoutes.get('/bundled', async (c) => {
  try {
    return c.json({ modules: await listBundledModuleViews(actorFromContext(c)) });
  } catch (error) {
    return moduleFailure(c, error);
  }
});

moduleRoutes.get('/navigation', async (c) => {
  try {
    return c.json({ modules: await listModuleNavigation(actorFromContext(c)) });
  } catch (error) {
    return moduleFailure(c, error);
  }
});

moduleRoutes.post('/sideload', async (c) => {
  try {
    const actor = moduleManagerFromContext(c);
    const upload = await parseModuleManifestUpload(c.req.raw);
    // An upload never takes a bundled or first-party name, not even as an
    // exact copy: that is what the bundled catalog is for.
    assertModuleIdentityNotReserved(upload.manifest);
    const module = await installModuleFromManifest(actor, upload.manifest, { source: 'sideloaded' });
    return c.json({ module }, 201);
  } catch (error) {
    return moduleFailure(c, error);
  }
});

moduleRoutes.post('/:slug/upgrade', async (c) => {
  try {
    const actor = moduleManagerFromContext(c);
    const slug = ModuleSlugSchema.parse(c.req.param('slug'));
    const upload = await parseModuleManifestUpload(c.req.raw, { requireExpectedActiveDigest: true });
    const { module, replaced } = await replaceModuleManifest(actor, slug, upload.manifest, {
      source: 'sideloaded',
      expected_active_manifest_digest: upload.expected_active_digest,
    });
    return c.json({ module, stopped_reminders: await stoppedReminders(actor.org_id, module, replaced.manifest) });
  } catch (error) {
    return moduleFailure(c, error);
  }
});

/** The same update, tried and taken back: a refusal here is the refusal the update would give. */
moduleRoutes.post('/:slug/upgrade/check', async (c) => {
  try {
    const actor = moduleManagerFromContext(c);
    const slug = ModuleSlugSchema.parse(c.req.param('slug'));
    const upload = await parseModuleManifestUpload(c.req.raw, { requireExpectedActiveDigest: true });
    const replaced = await checkModuleInstallationUpgrade(actor, slug, upload.manifest, {
      source: 'sideloaded',
      expected_active_manifest_digest: upload.expected_active_digest,
    });
    // The update would be saved, and would say which reminders it stops. So does this.
    const stopped = await stoppedReminders(actor.org_id, { id: replaced.id, manifest: upload.manifest }, replaced.manifest);
    return c.json({ ok: true, version: upload.manifest.version, ...(stopped.length > 0 ? { stopped_reminders: stopped } : {}) });
  } catch (error) {
    return moduleFailure(c, error);
  }
});

moduleRoutes.post('/bundled/:slug/install', async (c) => {
  try {
    const slug = ModuleSlugSchema.parse(c.req.param('slug'));
    const module = await installBundledModule(actorFromContext(c), slug);
    return c.json({ module }, 201);
  } catch (error) {
    return moduleFailure(c, error);
  }
});

moduleRoutes.post('/bundled/:slug/update', async (c) => {
  try {
    const slug = ModuleSlugSchema.parse(c.req.param('slug'));
    const actor = actorFromContext(c), { module, replaced } = await updateBundledModule(actor, slug);
    return c.json({ module, stopped_reminders: await stoppedReminders(actor.org_id, module, replaced.manifest) });
  } catch (error) {
    return moduleFailure(c, error);
  }
});

moduleRoutes.get('/:slug/saved-views', async (c) => {
  try {
    const slug = ModuleSlugSchema.parse(c.req.param('slug'));
    const collectionKey = c.req.query('collection_key');
    return c.json({
      views: await listModuleSavedViews(
        actorFromContext(c),
        slug,
        collectionKey ? ModuleKeySchema.parse(collectionKey) : undefined,
      ),
    });
  } catch (error) {
    return moduleFailure(c, error);
  }
});

moduleRoutes.post('/:slug/saved-views', async (c) => {
  try {
    const slug = ModuleSlugSchema.parse(c.req.param('slug'));
    const body = ModuleSavedViewCreateRequestSchema.parse(await c.req.json().catch(() => null));
    return c.json({ view: await createModuleSavedView(actorFromContext(c), slug, body) }, 201);
  } catch (error) {
    return moduleFailure(c, error);
  }
});

moduleRoutes.patch('/:slug/saved-views/:viewId', async (c) => {
  try {
    const slug = ModuleSlugSchema.parse(c.req.param('slug'));
    const body = ModuleSavedViewUpdateRequestSchema.parse(await c.req.json().catch(() => null));
    return c.json({
      view: await updateModuleSavedView(actorFromContext(c), slug, c.req.param('viewId'), body),
    });
  } catch (error) {
    return moduleFailure(c, error);
  }
});

moduleRoutes.delete('/:slug/saved-views/:viewId', async (c) => {
  try {
    const slug = ModuleSlugSchema.parse(c.req.param('slug'));
    await deleteModuleSavedView(actorFromContext(c), slug, c.req.param('viewId'));
    return c.body(null, 204);
  } catch (error) {
    return moduleFailure(c, error);
  }
});

// Reminders for a date field (lib/app-date-reminders.ts). Owners and admins only.
moduleRoutes.get('/:slug/date-reminders', async (c) => {
  try {
    return c.json(await listAppDateReminders(moduleManagerFromContext(c), ModuleSlugSchema.parse(c.req.param('slug'))));
  } catch (error) { return moduleFailure(c, error); }
});
moduleRoutes.post('/:slug/date-reminders', async (c) => {
  try {
    const slug = ModuleSlugSchema.parse(c.req.param('slug'));
    return c.json({ reminder: await createAppDateReminder(moduleManagerFromContext(c), { slug }, await c.req.json().catch(() => null)) }, 201);
  } catch (error) { return moduleFailure(c, error); }
});
moduleRoutes.post('/:slug/date-reminders/preview', async (c) => {
  try {
    const slug = ModuleSlugSchema.parse(c.req.param('slug'));
    return c.json({ names_now: await previewAppDateReminder(moduleManagerFromContext(c), slug, await c.req.json().catch(() => null)) });
  } catch (error) { return moduleFailure(c, error); }
});
moduleRoutes.patch('/:slug/date-reminders/:reminderId', async (c) => {
  try {
    const slug = ModuleSlugSchema.parse(c.req.param('slug'));
    return c.json({ reminder: await updateAppDateReminder(moduleManagerFromContext(c), slug, c.req.param('reminderId'), await c.req.json().catch(() => null)) });
  } catch (error) { return moduleFailure(c, error); }
});
moduleRoutes.delete('/:slug/date-reminders/:reminderId', async (c) => {
  try {
    await deleteAppDateReminder(moduleManagerFromContext(c), ModuleSlugSchema.parse(c.req.param('slug')), c.req.param('reminderId'));
    return c.body(null, 204);
  } catch (error) { return moduleFailure(c, error); }
});

moduleRoutes.get('/:slug/references', async (c) => {
  try {
    const slug = ModuleSlugSchema.parse(c.req.param('slug'));
    const collectionKey = ModuleKeySchema.parse(c.req.query('collection_key'));
    const idsRaw = c.req.query('ids');
    const ids = idsRaw === undefined
      ? undefined
      : ModuleRelationReplaceRequestSchema.shape.record_ids.parse(
        idsRaw.split(',').filter(Boolean),
      );
    return c.json({
      references: await listModuleRecordReferences(
        actorFromContext(c),
        slug,
        collectionKey,
        ids,
      ),
    });
  } catch (error) {
    return moduleFailure(c, error);
  }
});

moduleRoutes.get('/:slug', async (c) => {
  try {
    const slug = ModuleSlugSchema.parse(c.req.param('slug'));
    const module = await getModuleInstallation(
      actorFromContext(c),
      { slug },
      { allowDisabledForAdmin: true },
    );
    return c.json({ module });
  } catch (error) {
    return moduleFailure(c, error);
  }
});

moduleRoutes.patch('/:slug', async (c) => {
  try {
    const slug = ModuleSlugSchema.parse(c.req.param('slug'));
    const body = lifecycleSchema.parse(await c.req.json().catch(() => null));
    return c.json({ module: await updateModuleInstallation(actorFromContext(c), slug, body) });
  } catch (error) {
    return moduleFailure(c, error);
  }
});

moduleRoutes.get('/:slug/records', async (c) => {
  try {
    const actor = actorFromContext(c);
    const slug = ModuleSlugSchema.parse(c.req.param('slug'));
    const collectionKey = ModuleKeySchema.parse(c.req.query('collection_key'));
    const limitRaw = c.req.query('limit');
    const limit = limitRaw === undefined ? 25 : z.coerce.number().int().min(1).max(100).parse(limitRaw);
    const cursor = c.req.query('cursor');
    const installation = await getModuleInstallation(actor, { slug });
    const page = await listModuleRecords(actor, {
      module_id: installation.module_id,
      collection_key: collectionKey,
      limit,
      ...(cursor ? { cursor } : {}),
    });
    return c.json(page);
  } catch (error) {
    return moduleFailure(c, error);
  }
});

moduleRoutes.post('/:slug/records/summary', recordReadBodyLimit, async (c) => {
  try {
    const actor = actorFromContext(c);
    const slug = ModuleSlugSchema.parse(c.req.param('slug'));
    const body = ModuleRecordSummaryRequestSchema.omit({ module_id: true }).parse(await c.req.json().catch(() => null));
    const installation = await getModuleInstallation(actor, { slug });
    return c.json(await summarizeModuleRecords(actor, { module_id: installation.module_id, ...body }));
  } catch (error) {
    return moduleFailure(c, error);
  }
});

moduleRoutes.post('/:slug/records/query', recordReadBodyLimit, async (c) => {
  try {
    const actor = actorFromContext(c);
    const slug = ModuleSlugSchema.parse(c.req.param('slug'));
    const body = recordQueryBodySchema.parse(await c.req.json().catch(() => null));
    const installation = await getModuleInstallation(actor, { slug });
    return c.json(await queryModuleRecords(actor, {
      module_id: installation.module_id,
      ...body,
    }));
  } catch (error) {
    return moduleFailure(c, error);
  }
});

/** The list that the same body asks `/records/query` for, whole, as a CSV file. */
moduleRoutes.post('/:slug/records/export', async (c) => {
  try {
    const actor = actorFromContext(c);
    const slug = ModuleSlugSchema.parse(c.req.param('slug'));
    const body = recordQueryBodySchema.omit({ limit: true, cursor: true }).parse(await c.req.json().catch(() => null));
    const installation = await getModuleInstallation(actor, { slug });
    return csvFileResponse(await exportModuleListCsv(actor, { module_id: installation.module_id, ...body }, c.req.raw.signal));
  } catch (error) {
    if (error instanceof TaskExportError) {
      if (error.status === 503) c.header('Retry-After', String(TASK_EXPORT_RETRY_SECONDS));
      return c.json({ error: error.message, code: error.code }, error.status);
    }
    // The tab was closed or the request was stopped: no failure, and nobody reads this.
    const { signal } = c.req.raw;
    if (signal.aborted && error === signal.reason) return new Response(null, { status: 499 });
    return moduleFailure(c, error);
  }
});

moduleRoutes.post('/:slug/records', async (c) => {
  try {
    const actor = actorFromContext(c);
    const slug = ModuleSlugSchema.parse(c.req.param('slug'));
    const body = createBodySchema.parse(await c.req.json().catch(() => null));
    const installation = await getModuleInstallation(actor, { slug });
    const result = await createModuleRecord(actor, {
      module_id: installation.module_id,
      ...body,
    });
    return c.json(result, result.replayed ? 200 : 201);
  } catch (error) {
    return moduleFailure(c, error);
  }
});

moduleRoutes.get('/:slug/records/:recordId/relations', async (c) => {
  try {
    const actor = actorFromContext(c);
    const slug = ModuleSlugSchema.parse(c.req.param('slug'));
    const installation = await getModuleInstallation(actor, { slug });
    return c.json({
      relations: await getModuleRecordRelations(actor, c.req.param('recordId'), {
        expectedInstallationId: installation.id,
      }),
    });
  } catch (error) {
    return moduleFailure(c, error);
  }
});

moduleRoutes.get('/:slug/records/:recordId/incoming-relations', async (c) => {
  try {
    const actor = actorFromContext(c);
    const slug = ModuleSlugSchema.parse(c.req.param('slug'));
    const installation = await getModuleInstallation(actor, { slug });
    const query = z.strictObject({
      collection_key: ModuleKeySchema,
      field_key: ModuleFieldKeySchema,
      date_field: ModuleFieldKeySchema.optional(),
      limit: z.coerce.number().int().min(1).max(100).default(25),
      cursor: z.string().max(200).optional(),
    }).parse(c.req.query());
    return c.json(await listIncomingModuleRecords(actor, c.req.param('recordId'), {
      ...query,
      expectedInstallationId: installation.id,
    }));
  } catch (error) {
    return moduleFailure(c, error);
  }
});

moduleRoutes.get('/:slug/records/:recordId/incoming-links', async (c) => {
  try {
    const actor = actorFromContext(c);
    const installation = await getModuleInstallation(actor, { slug: ModuleSlugSchema.parse(c.req.param('slug')) });
    const query = z.strictObject({
      limit: z.coerce.number().int().min(1).max(100).default(25),
      cursor: z.string().max(200).optional(),
    }).parse(c.req.query());
    return c.json(await listIncomingModuleLinks(actor, c.req.param('recordId'), { ...query, expectedInstallationId: installation.id }));
  } catch (error) {
    return moduleFailure(c, error);
  }
});

moduleRoutes.put('/:slug/records/:recordId/relations/:fieldKey', async (c) => {
  try {
    const actor = actorFromContext(c);
    const slug = ModuleSlugSchema.parse(c.req.param('slug'));
    const installation = await getModuleInstallation(actor, { slug });
    const fieldKey = ModuleFieldKeySchema.parse(c.req.param('fieldKey'));
    const body = ModuleRelationReplaceRequestSchema.parse(await c.req.json().catch(() => null));
    return c.json({
      relation: await replaceModuleRecordRelations(
        actor,
        c.req.param('recordId'),
        fieldKey,
        body.record_ids,
        {
          expectedInstallationId: installation.id,
          expectedRevision: body.expected_revision,
          expectedManifestDigest: body.expected_manifest_digest,
          idempotencyKey: body.idempotency_key,
        },
      ),
    });
  } catch (error) {
    return moduleFailure(c, error);
  }
});

moduleRoutes.get('/:slug/records/:recordId/resource-relations/:fieldKey', async (c) => {
  try {
    const actor = actorFromContext(c);
    const slug = ModuleSlugSchema.parse(c.req.param('slug'));
    const fieldKey = ModuleFieldKeySchema.parse(c.req.param('fieldKey'));
    const installation = await getModuleInstallation(actor, { slug });
    const record = await getModuleRecord(actor, c.req.param('recordId'));
    if (record.installation_id !== installation.id) {
      throw new ModuleError('Record not found', 'MODULE_RECORD_NOT_FOUND', 404);
    }
    return c.json({
      relation: await listResourceRelation(actor, {
        schema_version: RESOURCE_CONTRACT_VERSIONS.relation,
        source: moduleResourceRef(installation.id, record.collection_key, record.id),
        relation_key: fieldKey,
      }),
    });
  } catch (error) {
    return moduleFailure(c, error);
  }
});

moduleRoutes.get('/:slug/records/:recordId/resource-relations/:fieldKey/options', async (c) => {
  try {
    const actor = actorFromContext(c);
    const slug = ModuleSlugSchema.parse(c.req.param('slug'));
    const fieldKey = ModuleFieldKeySchema.parse(c.req.param('fieldKey'));
    const query = z.string().trim().max(200).default('').parse(c.req.query('q') ?? '');
    // The picker shows 25 at once and 100 at most; the rest are found by name.
    const limit = z.coerce.number().int().min(1).max(100).default(25).parse(c.req.query('limit'));
    const installation = await getModuleInstallation(actor, { slug });
    const record = await getModuleRecord(actor, c.req.param('recordId'));
    if (record.installation_id !== installation.id || installation.manifest.schema_version !== '2') {
      throw new ModuleError('Record not found', 'MODULE_RECORD_NOT_FOUND', 404);
    }
    const collection = installation.manifest.collections.find((item) => item.key === record.collection_key);
    const field = collection?.fields.find((item) => item.key === fieldKey);
    if (!field || field.type !== 'resource_ref') {
      throw new ResourceRelationError('Resource relation field not found', 'RESOURCE_RELATION_NOT_FOUND', 404);
    }
    const target = await getModuleInstallation(actor, { moduleId: field.target.module_id });
    const references = await listModuleRecordReferences(
      actor,
      target.slug,
      field.target.resource_type,
      undefined,
      { search: query, limit: limit + 1 },
    );
    const outcomes = await resolveCandidates(
      { org_id: actor.org_id, actor },
      references.slice(0, limit).map((reference) => moduleResourceRef(target.id, field.target.resource_type, reference.id)),
    );
    const options = outcomes.flatMap((outcome) => {
      if (outcome.ok) return [outcome.projection];
      // Archived or closed since the search a moment ago: left out. A failure is never a short list.
      if (isResourceAuthorizationError(outcome.error) && outcome.error.code !== 'RESOURCE_PROVIDER_FAILURE') return [];
      throw outcome.error;
    });
    return c.json({ options, has_more: references.length > limit });
  } catch (error) {
    return moduleFailure(c, error);
  }
});

moduleRoutes.put('/:slug/records/:recordId/resource-relations/:fieldKey', async (c) => {
  try {
    const actor = actorFromContext(c);
    const slug = ModuleSlugSchema.parse(c.req.param('slug'));
    const fieldKey = ModuleFieldKeySchema.parse(c.req.param('fieldKey'));
    const body = resourceRelationReplaceBodySchema.parse(await c.req.json().catch(() => null));
    const installation = await getModuleInstallation(actor, { slug });
    const record = await getModuleRecord(actor, c.req.param('recordId'));
    if (record.installation_id !== installation.id) {
      throw new ModuleError('Record not found', 'MODULE_RECORD_NOT_FOUND', 404);
    }
    return c.json({
      relation: await replaceResourceRelation(actor, {
        schema_version: RESOURCE_CONTRACT_VERSIONS.relation,
        source: moduleResourceRef(installation.id, record.collection_key, record.id),
        relation_key: fieldKey,
        refs: body.refs,
        expected_revision: body.expected_revision,
        idempotency_key: body.idempotency_key,
      }),
    });
  } catch (error) {
    return moduleFailure(c, error);
  }
});

moduleRoutes.get('/:slug/records/:recordId', async (c) => {
  try {
    const actor = actorFromContext(c);
    const slug = ModuleSlugSchema.parse(c.req.param('slug'));
    const installation = await getModuleInstallation(actor, { slug });
    const record = await getModuleRecord(actor, c.req.param('recordId'));
    if (record.installation_id !== installation.id) {
      throw new ModuleError('Record not found', 'MODULE_RECORD_NOT_FOUND', 404);
    }
    return c.json({ record });
  } catch (error) {
    return moduleFailure(c, error);
  }
});

moduleRoutes.patch('/:slug/records/:recordId', async (c) => {
  try {
    const actor = actorFromContext(c);
    const slug = ModuleSlugSchema.parse(c.req.param('slug'));
    const installation = await getModuleInstallation(actor, { slug });
    const body = updateBodySchema.parse(await c.req.json().catch(() => null));
    return c.json(await updateModuleRecord(
      actor,
      { record_id: c.req.param('recordId'), ...body },
      { expectedInstallationId: installation.id },
    ));
  } catch (error) {
    return moduleFailure(c, error);
  }
});

moduleRoutes.delete('/:slug/records/:recordId', async (c) => {
  try {
    const actor = actorFromContext(c);
    const slug = ModuleSlugSchema.parse(c.req.param('slug'));
    const installation = await getModuleInstallation(actor, { slug });
    const body = archiveBodySchema.parse(await c.req.json().catch(() => null));
    return c.json(await archiveModuleRecord(
      actor,
      { record_id: c.req.param('recordId'), ...body },
      { expectedInstallationId: installation.id },
    ));
  } catch (error) {
    return moduleFailure(c, error);
  }
});

moduleRoutes.get('/:slug/records/:recordId/latest-related', async (c) => {
  try {
    const actor = actorFromContext(c);
    const installation = await getModuleInstallation(actor, { slug: ModuleSlugSchema.parse(c.req.param('slug')) });
    return c.json(await getModuleRelatedLatest(actor, c.req.param('recordId'), installation.id));
  } catch (error) {
    return moduleFailure(c, error);
  }
});


moduleRoutes.post('/:slug/import/preview', async (c) => {
  try {
    const actor = actorFromContext(c);
    const installation = await getModuleInstallation(actor, { slug: ModuleSlugSchema.parse(c.req.param('slug')) });
    const body = ModuleImportPreviewRequestSchema.omit({ module_id: true }).extend({ rows: importRows }).parse(await c.req.json().catch(() => null));
    return c.json(await previewModuleImport(actor, { ...body, module_id: installation.module_id }));
  } catch (error) { return moduleFailure(c, error); }
});
moduleRoutes.post('/:slug/import/commit', async (c) => {
  try {
    const actor = actorFromContext(c);
    const installation = await getModuleInstallation(actor, { slug: ModuleSlugSchema.parse(c.req.param('slug')) });
    const body = ModuleImportCommitRequestSchema.omit({ module_id: true }).extend({ rows: importRows }).parse(await c.req.json().catch(() => null));
    return c.json(await commitModuleImport(actor, { ...body, module_id: installation.module_id }));
  } catch (error) { return moduleFailure(c, error); }
});


moduleRoutes.get('/:slug/archive', async (c) => {
  try {
    const actor = actorFromContext(c);
    const installation = await getModuleInstallation(actor, { slug: ModuleSlugSchema.parse(c.req.param('slug')) });
    return c.json(await listArchivedModuleRecords(actor, installation.id, ModuleArchiveListRequestSchema.parse(c.req.query())));
  } catch (error) { return moduleFailure(c, error); }
});
moduleRoutes.post('/:slug/records/:recordId/restore', async (c) => {
  try {
    const actor = actorFromContext(c);
    const installation = await getModuleInstallation(actor, { slug: ModuleSlugSchema.parse(c.req.param('slug')) });
    const body = ModuleRecordRestoreRequestSchema.omit({ record_id: true }).parse(await c.req.json().catch(() => null));
    return c.json(await restoreModuleRecord(actor, installation.id, { ...body, record_id: c.req.param('recordId') }));
  } catch (error) { return moduleFailure(c, error); }
});

moduleRoutes.get('/:slug/duplicates', async (c) => {
  try {
    const actor = actorFromContext(c);
    const installation = await getModuleInstallation(actor, { slug: ModuleSlugSchema.parse(c.req.param('slug')) });
    return c.json(await listModuleDuplicateCandidates(actor, installation.id, ModuleDuplicateListRequestSchema.parse(c.req.query())));
  } catch (error) { return moduleFailure(c, error); }
});

moduleRoutes.post('/:slug/merge/preview', async (c) => {
  try {
    const actor = actorFromContext(c);
    const installation = await getModuleInstallation(actor, { slug: ModuleSlugSchema.parse(c.req.param('slug')) });
    return c.json(await previewModuleMerge(actor, installation.id, await c.req.json().catch(() => null)));
  } catch (error) { return moduleFailure(c, error); }
});
moduleRoutes.post('/:slug/merge/commit', async (c) => {
  try {
    const actor = actorFromContext(c);
    const installation = await getModuleInstallation(actor, { slug: ModuleSlugSchema.parse(c.req.param('slug')) });
    return c.json(await commitModuleMerge(actor, installation.id, await c.req.json().catch(() => null)));
  } catch (error) { return moduleFailure(c, error); }
});
moduleRoutes.get('/:slug/records/:recordId/merge-history', async (c) => {
  try {
    const actor = actorFromContext(c);
    const installation = await getModuleInstallation(actor, { slug: ModuleSlugSchema.parse(c.req.param('slug')) });
    return c.json(await listModuleMergeHistory(actor, installation.id, c.req.param('recordId'), c.req.query()));
  } catch (error) { return moduleFailure(c, error); }
});
