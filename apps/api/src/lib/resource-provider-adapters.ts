import { and, eq, inArray } from 'drizzle-orm';
import { projects, tasks } from '@deft/db/schema';
import {
  RESOURCE_CONTRACT_VERSIONS,
  RESOURCE_LIMITS,
  type ModuleResourceRefV1,
  type ResourceProviderAdapter,
  type ResourceResolveInput,
  type ResourceSafeProjectionV1,
  type TaskResourceRefV1,
} from '@deft/shared/resources';
import type {
  ModuleActor,
  ModuleRecord,
  ModuleRecordReference,
  ModuleRelationGroup,
} from '@deft/shared/modules';
import { db } from './db.js';
import {
  getModuleInstallation,
  getModuleRecord,
  getModuleRecordProjections,
  getModuleRecords,
  isUnreadableAppFileError,
  listModuleRecordReferences,
} from './module-service.js';
import { isModuleError, type ModuleError } from './module-errors.js';
import {
  employeeProjectAccessAllows,
  loadEmployeeProjectAccess,
  type EmployeeProjectAccess,
} from './mcp-tools/employee-project-access.js';
import {
  ResourceAuthorizationError,
  ResourceAuthorizationService,
  UnreadableAppResourceError,
} from './resource-authorization.js';
import { visibleTaskCondition } from './task-visibility.js';

type ModuleOwner = Readonly<{
  getRecord: typeof getModuleRecord;
  /** getRecord for several records at once (resolveMany); without it, resolveMany asks getRecord for each. */
  getRecords?: typeof getModuleRecords;
  /** Lightweight projection for resolve/resolveMany avoiding relation joins and redundant fetches. */
  getRecordProjections?: typeof getModuleRecordProjections;
  getInstallation: typeof getModuleInstallation;
  listReferences: typeof listModuleRecordReferences;
}>;

/** One answer of resolveMany: the projection resolve() returns for that ref, or the error it throws. */
export type ModuleResolveOutcome =
  | Readonly<{ ok: true; projection: ResourceSafeProjectionV1 }>
  | Readonly<{ ok: false; error: unknown }>;

type TaskProjectionRow = Readonly<{
  id: string;
  project_id: string;
  title: string;
  updated_at: Date;
}>;

type TaskOwner = Readonly<{
  getEmployeeAccess(input: Readonly<{
    org_id: string;
    employee_id: string;
  }>): Promise<EmployeeProjectAccess>;
  findVisible(input: Readonly<{
    org_id: string;
    task_id: string;
    user_id: string;
    project_ids: readonly string[] | null;
  }>): Promise<TaskProjectionRow | null>;
}>;

const defaultModuleOwner: ModuleOwner = {
  getRecord: getModuleRecord,
  getRecords: getModuleRecords,
  getRecordProjections: getModuleRecordProjections,
  getInstallation: getModuleInstallation,
  listReferences: listModuleRecordReferences,
};

const defaultTaskOwner: TaskOwner = {
  getEmployeeAccess: loadEmployeeProjectAccess,
  async findVisible(input) {
    const conditions = [
      eq(tasks.id, input.task_id),
      eq(tasks.org_id, input.org_id),
      eq(tasks.is_deleted, false),
      visibleTaskCondition(input.user_id)!,
    ];
    if (input.project_ids) {
      if (input.project_ids.length === 0) return null;
      conditions.push(inArray(tasks.project_id, [...input.project_ids]));
    }
    const [row] = await db
      .select({
        id: tasks.id,
        project_id: tasks.project_id,
        title: tasks.title,
        updated_at: tasks.updated_at,
      })
      .from(tasks)
      .innerJoin(projects, and(
        eq(projects.id, tasks.project_id),
        eq(projects.org_id, tasks.org_id),
      ))
      .where(and(...conditions))
      .limit(1);
    return row ?? null;
  },
};

function assertActorOrganization(actor: ModuleActor, orgId: string): void {
  if (actor.org_id !== orgId) {
    throw new ResourceAuthorizationError(
      'Resource authorization context is invalid',
      'RESOURCE_CONTEXT_INVALID',
      400,
    );
  }
}

function safeLabel(value: string, fallback: string): string {
  const normalized = value
    .replace(/[\u0000-\u001f\u007f]/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim();
  const selected = normalized || fallback;
  return Array.from(selected).slice(0, RESOURCE_LIMITS.label_chars).join('');
}

function moduleError(error: ModuleError): ResourceAuthorizationError {
  switch (error.code) {
    case 'MODULE_ACCESS_DENIED':
    case 'MODULE_SCOPE_REQUIRED':
      return new ResourceAuthorizationError(
        'Resource access denied',
        'RESOURCE_ACCESS_DENIED',
        403,
      );
    case 'MODULE_DISABLED':
      return new ResourceAuthorizationError(
        'Resource is unavailable',
        'RESOURCE_UNAVAILABLE',
        409,
      );
    case 'MODULE_NOT_FOUND':
    case 'MODULE_RECORD_NOT_FOUND':
      return new ResourceAuthorizationError(
        'Resource not found',
        'RESOURCE_NOT_FOUND',
        404,
      );
    default:
      return new ResourceAuthorizationError(
        'Resource provider failed safely',
        'RESOURCE_PROVIDER_FAILURE',
        500,
      );
  }
}

function moduleHref(slug: string, collectionKey: string, recordId: string): string {
  return `/modules/${encodeURIComponent(slug)}/${encodeURIComponent(collectionKey)}/${encodeURIComponent(recordId)}`;
}

function moduleProjection(
  ref: ModuleResourceRefV1,
  record: ModuleRecord,
  reference: ModuleRecordReference,
  slug: string,
): ResourceSafeProjectionV1 {
  return {
    schema_version: RESOURCE_CONTRACT_VERSIONS.safe_projection,
    ref,
    label: safeLabel(reference.label, record.id),
    href: moduleHref(slug, record.collection_key, record.id),
    revision: String(record.revision),
    updated_at: record.updated_at,
  };
}

/**
 * Read-only Module adapter. ModuleService remains the owner of installation,
 * actor, record, manifest, and agent-access authorization.
 */
export class ModuleResourceProviderAdapter implements ResourceProviderAdapter<
  ModuleActor,
  ModuleResourceRefV1
> {
  readonly adapter_id = 'module' as const;

  constructor(private readonly owner: ModuleOwner = defaultModuleOwner) {}

  async resolve(
    input: ResourceResolveInput<ModuleActor, ModuleResourceRefV1>,
  ): Promise<ResourceSafeProjectionV1> {
    assertActorOrganization(input.context.actor, input.context.org_id);
    try {
      if (this.owner.getRecordProjections) {
        const [lookup] = await this.owner.getRecordProjections(input.context.actor, [input.ref.resource_id]);
        if (!lookup) {
          throw new ResourceAuthorizationError('Resource not found', 'RESOURCE_NOT_FOUND', 404);
        }
        if (!lookup.ok) throw lookup.error;
        const projected = lookup.projection;
        if (
          projected.installation_id !== input.ref.provider.provider_instance_id
          || projected.collection_key !== input.ref.resource_type
        ) {
          throw new ResourceAuthorizationError('Resource not found', 'RESOURCE_NOT_FOUND', 404);
        }
        return {
          schema_version: RESOURCE_CONTRACT_VERSIONS.safe_projection,
          ref: input.ref,
          label: safeLabel(projected.label, projected.id),
          href: moduleHref(projected.slug, projected.collection_key, projected.id),
          revision: String(projected.revision),
          updated_at: projected.updated_at,
        };
      }
      const record = await this.owner.getRecord(input.context.actor, input.ref.resource_id);
      if (
        record.installation_id !== input.ref.provider.provider_instance_id
        || record.collection_key !== input.ref.resource_type
      ) {
        throw new ResourceAuthorizationError(
          'Resource not found',
          'RESOURCE_NOT_FOUND',
          404,
        );
      }
      const installation = await this.owner.getInstallation(input.context.actor, {
        moduleId: record.module_id,
      });
      if (installation.id !== input.ref.provider.provider_instance_id) {
        throw new ResourceAuthorizationError(
          'Resource not found',
          'RESOURCE_NOT_FOUND',
          404,
        );
      }
      const references = await this.owner.listReferences(
        input.context.actor,
        installation.slug,
        input.ref.resource_type,
        [input.ref.resource_id],
      );
      const reference = references.find((candidate) => candidate.id === input.ref.resource_id);
      if (!reference) {
        throw new ResourceAuthorizationError(
          'Resource not found',
          'RESOURCE_NOT_FOUND',
          404,
        );
      }
      return moduleProjection(input.ref, record, reference, installation.slug);
    } catch (error) {
      if (error instanceof ResourceAuthorizationError) throw error;
      if (isModuleError(error)) throw moduleError(error);
      if (isUnreadableAppFileError(error)) throw new UnreadableAppResourceError();
      throw error;
    }
  }

  /**
   * resolve() for several refs of one context: one outcome per ref, in order,
   * each the projection resolve() returns for it or the error it throws, from
   * the same checks in the same order. Only the owner's reads are shared: the
   * records are read together (getRecordProjections or getRecords), the
   * installation once per module and the references once per installation and
   * record type, for the refs still standing at that step. A ref that fails a
   * step is not asked about in the later ones, as resolve() stops there.
   * Nothing is kept after the call.
   */
  async resolveMany(
    context: ResourceResolveInput<ModuleActor, ModuleResourceRefV1>['context'],
    refs: readonly ModuleResourceRefV1[],
  ): Promise<ModuleResolveOutcome[]> {
    const outcomes: Array<ModuleResolveOutcome | undefined> = refs.map(() => undefined);
    const fail = (index: number, error: unknown) => {
      outcomes[index] = { ok: false, error: ownerError(error) };
    };
    try {
      assertActorOrganization(context.actor, context.org_id);
    } catch (error) {
      return refs.map(() => ({ ok: false, error: ownerError(error) }));
    }

    if (this.owner.getRecordProjections) {
      let projectedLookups: Awaited<ReturnType<typeof getModuleRecordProjections>>;
      try {
        projectedLookups = await this.owner.getRecordProjections(context.actor, refs.map((ref) => ref.resource_id));
      } catch (error) {
        return refs.map(() => ({ ok: false, error: ownerError(error) }));
      }
      for (const [index, ref] of refs.entries()) {
        try {
          const lookup = projectedLookups[index];
          if (!lookup) throw new ResourceAuthorizationError('Resource not found', 'RESOURCE_NOT_FOUND', 404);
          if (!lookup.ok) throw lookup.error;
          const projected = lookup.projection;
          if (
            projected.installation_id !== ref.provider.provider_instance_id
            || projected.collection_key !== ref.resource_type
          ) {
            throw new ResourceAuthorizationError('Resource not found', 'RESOURCE_NOT_FOUND', 404);
          }
          outcomes[index] = {
            ok: true,
            projection: {
              schema_version: RESOURCE_CONTRACT_VERSIONS.safe_projection,
              ref,
              label: safeLabel(projected.label, projected.id),
              href: moduleHref(projected.slug, projected.collection_key, projected.id),
              revision: String(projected.revision),
              updated_at: projected.updated_at,
            },
          };
        } catch (error) {
          fail(index, error);
        }
      }
      return outcomes.map((outcome) => outcome!);
    }

    // Step 1: each ref's record (getRecord), and that it is the record the ref names.
    const records: Array<ModuleRecord | undefined> = refs.map(() => undefined);
    let lookups: Awaited<ReturnType<typeof getModuleRecords>> | null = null;
    if (this.owner.getRecords) {
      try {
        lookups = await this.owner.getRecords(context.actor, refs.map((ref) => ref.resource_id));
      } catch (error) {
        // A failed shared read is what each resolve() would have thrown.
        return refs.map(() => ({ ok: false, error: ownerError(error) }));
      }
    }
    for (const [index, ref] of refs.entries()) {
      try {
        let record: ModuleRecord;
        if (lookups) {
          const lookup = lookups[index]!;
          if (!lookup.ok) throw lookup.error;
          record = lookup.record;
        } else {
          record = await this.owner.getRecord(context.actor, ref.resource_id);
        }
        if (
          record.installation_id !== ref.provider.provider_instance_id
          || record.collection_key !== ref.resource_type
        ) {
          throw new ResourceAuthorizationError('Resource not found', 'RESOURCE_NOT_FOUND', 404);
        }
        records[index] = record;
      } catch (error) {
        fail(index, error);
      }
    }

    // Step 2: the record's installation (getInstallation), once per module, and that it is the ref's.
    type Installation = Awaited<ReturnType<typeof getModuleInstallation>>;
    const installations = new Map<string, Settled<Installation>>();
    const installationOf: Array<Installation | undefined> = refs.map(() => undefined);
    for (const [index, ref] of refs.entries()) {
      const record = records[index];
      if (!record) continue;
      try {
        let settled = installations.get(record.module_id);
        if (!settled) {
          settled = await settle(() => this.owner.getInstallation(context.actor, { moduleId: record.module_id }));
          installations.set(record.module_id, settled);
        }
        if (!settled.ok) throw settled.error;
        const installation = settled.value;
        if (installation.id !== ref.provider.provider_instance_id) {
          throw new ResourceAuthorizationError('Resource not found', 'RESOURCE_NOT_FOUND', 404);
        }
        installationOf[index] = installation;
      } catch (error) {
        fail(index, error);
      }
    }

    // Step 3: the references (listReferences), once per installation and record type, for the refs still standing.
    const groups = new Map<string, { slug: string; resourceType: string; ids: string[] }>();
    for (const [index, ref] of refs.entries()) {
      const installation = installationOf[index];
      if (!installation) continue;
      const key = `${installation.slug}\u0000${ref.resource_type}`;
      const group = groups.get(key) ?? { slug: installation.slug, resourceType: ref.resource_type, ids: [] };
      if (!group.ids.includes(ref.resource_id)) group.ids.push(ref.resource_id);
      groups.set(key, group);
    }
    const references = new Map<string, Settled<ModuleRecordReference[]>>();
    for (const [key, group] of groups) {
      references.set(key, await settle(async () => {
        const found: ModuleRecordReference[] = [];
        // listReferences answers at most 100 ids at a time.
        for (let start = 0; start < group.ids.length; start += 100) {
          found.push(...await this.owner.listReferences(context.actor, group.slug, group.resourceType, group.ids.slice(start, start + 100)));
        }
        return found;
      }));
    }
    for (const [index, ref] of refs.entries()) {
      const installation = installationOf[index];
      const record = records[index];
      if (!installation || !record) continue;
      try {
        const listed = references.get(`${installation.slug}\u0000${ref.resource_type}`)!;
        if (!listed.ok) throw listed.error;
        const reference = listed.value.find((candidate) => candidate.id === ref.resource_id);
        if (!reference) {
          throw new ResourceAuthorizationError('Resource not found', 'RESOURCE_NOT_FOUND', 404);
        }
        outcomes[index] = { ok: true, projection: moduleProjection(ref, record, reference, installation.slug) };
      } catch (error) {
        fail(index, error);
      }
    }
    return outcomes.map((outcome) => outcome!);
  }
}

type Settled<T> = { ok: true; value: T } | { ok: false; error: unknown };

async function settle<T>(work: () => Promise<T>): Promise<Settled<T>> {
  try {
    return { ok: true, value: await work() };
  } catch (error) {
    return { ok: false, error };
  }
}

/** The error resolve() throws for an error from the module owner. */
function ownerError(error: unknown): unknown {
  if (error instanceof ResourceAuthorizationError) return error;
  if (isModuleError(error)) return moduleError(error);
  if (isUnreadableAppFileError(error)) return new UnreadableAppResourceError();
  return error;
}

async function taskActorBoundary(
  actor: ModuleActor,
  owner: TaskOwner,
): Promise<Readonly<{ user_id: string; project_ids: readonly string[] | null }>> {
  if (actor.kind === 'system') {
    throw new ResourceAuthorizationError(
      'Resource access denied',
      'RESOURCE_ACCESS_DENIED',
      403,
    );
  }
  if (actor.kind !== 'agent_employee') {
    return { user_id: actor.actor_id, project_ids: null };
  }
  const access = await owner.getEmployeeAccess({
    org_id: actor.org_id,
    employee_id: actor.actor_id,
  });
  if (!access.resolved) {
    throw new ResourceAuthorizationError(
      'Resource access denied',
      'RESOURCE_ACCESS_DENIED',
      403,
    );
  }
  return {
    user_id: access.userId,
    project_ids: access.unrestricted ? null : access.projectIds,
  };
}

/**
 * Read-only Task adapter. Task visibility and live employee project scope stay
 * in their existing owner seams; no Task mutation or relationship storage is
 * generalized here.
 */
export class TaskResourceProviderAdapter implements ResourceProviderAdapter<
  ModuleActor,
  TaskResourceRefV1
> {
  readonly adapter_id = 'core/tasks' as const;

  constructor(private readonly owner: TaskOwner = defaultTaskOwner) {}

  async resolve(
    input: ResourceResolveInput<ModuleActor, TaskResourceRefV1>,
  ): Promise<ResourceSafeProjectionV1> {
    assertActorOrganization(input.context.actor, input.context.org_id);
    const boundary = await taskActorBoundary(input.context.actor, this.owner);
    const task = await this.owner.findVisible({
      org_id: input.context.org_id,
      task_id: input.ref.resource_id,
      user_id: boundary.user_id,
      project_ids: boundary.project_ids,
    });
    if (!task) {
      throw new ResourceAuthorizationError(
        'Resource not found',
        'RESOURCE_NOT_FOUND',
        404,
      );
    }
    if (boundary.project_ids && !employeeProjectAccessAllows({
      resolved: true,
      userId: boundary.user_id,
      unrestricted: false,
      projectIds: [...boundary.project_ids],
    }, task.project_id)) {
      throw new ResourceAuthorizationError(
        'Resource not found',
        'RESOURCE_NOT_FOUND',
        404,
      );
    }
    return {
      schema_version: RESOURCE_CONTRACT_VERSIONS.safe_projection,
      ref: input.ref,
      label: safeLabel(task.title, task.id),
      href: `/tasks?task=${encodeURIComponent(task.id)}`,
      updated_at: task.updated_at.toISOString(),
    };
  }
}

export type ModuleV1ResourceRelationGroup = Readonly<{
  field_key: string;
  refs: ModuleResourceRefV1[];
}>;

/** Byte-preserving compatibility view over existing same-installation rows. */
export function projectModuleV1Relations(
  installationId: string,
  groups: readonly ModuleRelationGroup[],
): ModuleV1ResourceRelationGroup[] {
  return groups.map((group) => ({
    field_key: group.field_key,
    refs: group.records.map((record) => ({
      schema_version: RESOURCE_CONTRACT_VERSIONS.ref,
      provider: {
        kind: 'module',
        provider_instance_id: installationId,
      },
      resource_type: record.collection_key,
      resource_id: record.id,
    })),
  }));
}

export const moduleResourceProviderAdapter = new ModuleResourceProviderAdapter();
export const taskResourceProviderAdapter = new TaskResourceProviderAdapter();

export const resourceAuthorizationService = new ResourceAuthorizationService<ModuleActor>({
  module: moduleResourceProviderAdapter,
  tasks: taskResourceProviderAdapter,
});
