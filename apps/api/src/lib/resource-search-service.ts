import {
  RESOURCE_CONTRACT_VERSIONS,
  ResourceHostOrganizationIdSchema,
  ResourceRefV1Schema,
  ResourceSafeProjectionV1Schema,
  type ModuleResourceRefV1,
  type ResourceRefV1,
  type ResourceSafeProjectionV1,
} from '@deft/shared/resources';
import type {
  ModuleActor,
  ModuleRecordSearchRequest,
  ModuleSearchHit,
} from '@deft/shared/modules';
import { searchModuleRecords } from './module-service.js';
import {
  isResourceAuthorizationError,
  ResourceAuthorizationError,
} from './resource-authorization.js';
import { moduleResourceProviderAdapter, resourceAuthorizationService } from './resource-provider-adapters.js';
import { isModuleError } from './module-errors.js';

/** Safe state for callers that can distinguish an unavailable Module read from
 * an authorized search that simply found no records. Never includes a module,
 * record, query, provider, or database error value. */
export type ModuleReadDiagnostic = {
  source: 'modules';
  status: 'forbidden' | 'unavailable';
  code: 'MODULE_READ_FORBIDDEN' | 'MODULE_READ_UNAVAILABLE';
  message: string;
};

export type ModuleRecordSearchOutcome = {
  items: ModuleSearchHit[];
  next_cursor: string | null;
  diagnostic?: ModuleReadDiagnostic;
};

export function moduleReadForbiddenDiagnostic(): ModuleReadDiagnostic {
  return {
    source: 'modules',
    status: 'forbidden',
    code: 'MODULE_READ_FORBIDDEN',
    message: 'Module search is not permitted for this actor.',
  };
}

export function moduleReadFailureDiagnostic(error: unknown): ModuleReadDiagnostic {
  if (isModuleError(error) && (error.code === 'MODULE_ACCESS_DENIED' || error.code === 'MODULE_SCOPE_REQUIRED')) {
    return moduleReadForbiddenDiagnostic();
  }
  return {
    source: 'modules',
    status: 'unavailable',
    code: 'MODULE_READ_UNAVAILABLE',
    message: 'Module search is temporarily unavailable. Retry the search.',
  };
}

/** One answer of resolveCandidates: the projection resourceAuthorizationService.resolve returns, or the error it throws. */
export type CandidateOutcome =
  | Readonly<{ ok: true; projection: ResourceSafeProjectionV1 }>
  | Readonly<{ ok: false; error: unknown }>;

function sameRef(left: ResourceRefV1, right: ResourceRefV1): boolean {
  return (
    left.schema_version === right.schema_version
    && left.provider.kind === right.provider.kind
    && left.provider.provider_instance_id === right.provider.provider_instance_id
    && left.resource_type === right.resource_type
    && left.resource_id === right.resource_id
  );
}

/** The error resourceAuthorizationService.resolve throws for an adapter's error. */
function serviceError(error: unknown): ResourceAuthorizationError {
  return isResourceAuthorizationError(error)
    ? error
    : new ResourceAuthorizationError('Resource provider failed safely', 'RESOURCE_PROVIDER_FAILURE', 500);
}

/**
 * resourceAuthorizationService.resolve for each ref, in order, with one
 * difference: module record refs are resolved together by the module
 * adapter's resolveMany, which shares the owner's reads, instead of one after
 * another. Each answer is the projection resolve returns for that ref or the
 * error it throws: the same context and ref checks, the same live owner
 * checks, the same projection check (a valid projection that names the same
 * ref) and the same error wrapping. Any other ref goes through
 * resourceAuthorizationService.resolve itself.
 */
export async function resolveCandidates(
  context: Readonly<{ org_id: string; actor: ModuleActor }>,
  refs: readonly unknown[],
): Promise<CandidateOutcome[]> {
  if (refs.length === 0) return [];
  const org = ResourceHostOrganizationIdSchema.safeParse(context?.org_id);
  if (!org.success || context?.actor === null || context?.actor === undefined) {
    return refs.map(() => ({
      ok: false,
      error: new ResourceAuthorizationError('Resource authorization context is invalid', 'RESOURCE_CONTEXT_INVALID', 400),
    }));
  }
  const outcomes: Array<CandidateOutcome | undefined> = refs.map(() => undefined);
  const batch: Array<{ index: number; ref: ModuleResourceRefV1 }> = [];
  for (const [index, value] of refs.entries()) {
    const parsed = ResourceRefV1Schema.safeParse(value);
    if (parsed.success && parsed.data.provider.kind === 'module') {
      batch.push({ index, ref: parsed.data as ModuleResourceRefV1 });
      continue;
    }
    try {
      outcomes[index] = { ok: true, projection: await resourceAuthorizationService.resolve(context, value) };
    } catch (error) {
      outcomes[index] = { ok: false, error };
    }
  }
  if (batch.length > 0) {
    let resolved: Awaited<ReturnType<typeof moduleResourceProviderAdapter.resolveMany>>;
    try {
      resolved = await moduleResourceProviderAdapter.resolveMany(
        { org_id: org.data, actor: context.actor },
        batch.map((entry) => entry.ref),
      );
    } catch (error) {
      resolved = batch.map(() => ({ ok: false, error }));
    }
    batch.forEach(({ index, ref }, position) => {
      const outcome = resolved[position]!;
      if (!outcome.ok) {
        outcomes[index] = { ok: false, error: serviceError(outcome.error) };
        return;
      }
      const projection = ResourceSafeProjectionV1Schema.safeParse(outcome.projection);
      outcomes[index] = projection.success && sameRef(ref, projection.data.ref)
        ? { ok: true, projection: projection.data }
        : {
            ok: false,
            error: new ResourceAuthorizationError(
              'Resource provider returned an invalid safe projection',
              'RESOURCE_PROVIDER_FAILURE',
              500,
            ),
          };
    });
  }
  return outcomes.map((outcome) => outcome!);
}

/**
 * Search indexes nominate candidates only. Every returned title/snippet is
 * gated by a live owner resolution immediately before it leaves the service
 * (resolveCandidates: resourceAuthorizationService.resolve, with the module
 * owner's reads shared across the candidates). A candidate the actor may not
 * open, or that is gone, is left out; a provider failure fails the search, at
 * the first candidate that meets one, as before.
 */
export async function searchAuthorizedModuleResources(
  actor: ModuleActor,
  input: ModuleRecordSearchRequest,
): Promise<{ items: ModuleSearchHit[]; next_cursor: string | null }> {
  const candidates = await searchModuleRecords(actor, input);
  const refs: ModuleResourceRefV1[] = candidates.items.map((candidate) => ({
    schema_version: RESOURCE_CONTRACT_VERSIONS.ref,
    provider: { kind: 'module', provider_instance_id: candidate.installation_id },
    resource_type: candidate.collection_key,
    resource_id: candidate.record_id,
  }));
  const outcomes = await resolveCandidates({ org_id: actor.org_id, actor }, refs);
  const items: ModuleSearchHit[] = [];
  for (const [index, candidate] of candidates.items.entries()) {
    const outcome = outcomes[index]!;
    if (outcome.ok) {
      items.push({ ...candidate, title: outcome.projection.label });
      continue;
    }
    const error = outcome.error;
    if (!isResourceAuthorizationError(error) || error.code === 'RESOURCE_PROVIDER_FAILURE') throw error;
  }
  return { items, next_cursor: candidates.next_cursor };
}

/**
 * The result-only search remains the strict operation contract for direct
 * tools. This adapter is for authorized aggregate surfaces which must show a
 * safe unavailable/forbidden state instead of presenting a failed branch as
 * an empty module search.
 */
export async function searchAuthorizedModuleResourcesWithDiagnostics(
  actor: ModuleActor,
  input: ModuleRecordSearchRequest,
): Promise<ModuleRecordSearchOutcome> {
  try {
    return await searchAuthorizedModuleResources(actor, input);
  } catch (error) {
    return {
      items: [],
      next_cursor: null,
      diagnostic: moduleReadFailureDiagnostic(error),
    };
  }
}
