import {
  MODULE_LIMITS,
  moduleCollectionTitleFieldKey,
  digestSupportedModuleManifest as digestModuleManifest,
  parseSupportedDeftModuleManifest as parseDeftModuleManifest,
  parseSupportedDeftModuleManifestJson as parseDeftModuleManifestJson,
  type DeftModuleManifest,
} from '@deft/shared/modules';
import { askForAccess } from './agent-access';
import {
  cleanIssueText,
  describeRecordIssue,
  formatManifestError,
  limitIssueLines,
  type ReadableIssueReport,
} from '@deft/shared/module-issues';
import { secureAddressNeeded } from './secure-address';
import { getUserTimezone, userWallTimeOrLaterToIso, wallTimePartsInUserTimezone } from './time';

/** A manifest the browser refused, explained in at most three plain lines. */
export class ModuleManifestError extends Error {
  readonly lines: string[];

  constructor(report: ReadableIssueReport) {
    super(report.message);
    this.name = 'ModuleManifestError';
    this.lines = report.lines;
  }
}

// Server text is shown as plain text; markup characters never reach the page.
const MARKUP = /[<>`]/g;

function readableManifestReport(error: unknown, source?: string): ReadableIssueReport {
  let input: unknown;
  if (typeof source === 'string') {
    try { input = JSON.parse(source) as unknown; } catch { input = undefined; }
  }
  return formatManifestError(error, { input, source, subject: 'App file' });
}

/**
 * Readable text, at most three lines joined with a newline, for anything a
 * manifest parse throws. Pass the JSON text as `source` to name collections
 * and fields in paths and to find the line of a JSON syntax error.
 */
export function formatModuleManifestError(error: unknown, source?: string): string {
  if (error instanceof ModuleManifestError) return error.message;
  return readableManifestReport(error, source).message;
}

/** Server error lines (`details.lines`) as at most three plain lines, or null. */
export function readableErrorLines(body: unknown): string | null {
  if (!body || typeof body !== 'object') return null;
  const details = (body as { details?: unknown }).details;
  const lines = details && typeof details === 'object' ? (details as { lines?: unknown }).lines : undefined;
  if (!Array.isArray(lines)) return null;
  const clean = lines
    .slice(0, 20)
    .filter((line): line is string => typeof line === 'string')
    .map((line) => cleanIssueText(line.replace(MARKUP, '')))
    .filter((line) => line.length > 0 && !/\[\s*\{|\{\s*"/.test(line));
  return clean.length > 0 ? limitIssueLines(clean).join('\n') : null;
}

/** The server's `error` text, unless it is missing or looks like raw JSON. */
export function readableErrorText(body: unknown): string | null {
  if (!body || typeof body !== 'object') return null;
  const error = (body as { error?: unknown }).error;
  if (typeof error !== 'string') return null;
  const lines = error.split('\n').map((line) => cleanIssueText(line.replace(MARKUP, ''))).filter(Boolean);
  if (lines.length === 0 || lines.some((line) => /\[\s*\{|\{\s*"/.test(line))) return null;
  return limitIssueLines(lines).join('\n');
}

export type ModuleFieldType =
  | 'text'
  | 'long_text'
  | 'number'
  | 'boolean'
  | 'date'
  | 'datetime'
  | 'email'
  | 'url'
  | 'single_select'
  | 'multi_select'
  | 'member'
  | 'tags'
  | 'relation'
  | 'resource_ref';

export type ModuleFieldOption = {
  value: string;
  label: string;
  color?: string | null;
};

export type ModuleField = {
  key: string;
  label: string;
  type: ModuleFieldType;
  required: boolean;
  description: string | null;
  options: ModuleFieldOption[];
  defaultValue?: unknown;
  multiple: boolean;
  targetCollection: string | null;
  targetModuleId: string | null;
  targetResourceType: string | null;
};

export type ModuleCollection = {
  hasRelatedLatest?: boolean;
  key: string;
  name: string;
  singularName: string;
  description: string | null;
  fields: ModuleField[];
  titleField: string | null;
  subtitleFields: string[];
  views: ModuleView[];
};

export type ModuleViewType = 'table' | 'board' | 'timeline' | 'form' | 'detail';

export type ModuleView = {
  quickFilters?: { key: string; name: string; filters: import('./module-saved-views').ModuleQueryFilter[] }[];
  summary?: { valueField: string; unitField: string };
  key: string;
  name: string;
  type: ModuleViewType;
  fields: string[];
  groupBy: string | null;
  startField: string | null;
  endField: string | null;
};

export type ModuleNavigation = {
  defaultCollection: string;
  defaultView: string | null;
};

export type ModuleManifest = {
  schemaVersion: string | number | null;
  moduleId: string | null;
  slug: string;
  name: string;
  description: string | null;
  version: string | null;
  icon: string | null;
  collections: ModuleCollection[];
  navigation: ModuleNavigation | null;
  raw: Record<string, unknown>;
};

export type ModuleInstallation = {
  id: string;
  slug: string;
  moduleId: string;
  source: string;
  enabled: boolean;
  agentAccess: 'none' | 'read' | 'write';
  activeVersionId: string | null;
  manifestDigest: string | null;
  owningAppInstallationId: string | null;
  /** It has reminders for a date field, on or off; said to owners and admins in the list of apps. */
  hasDateReminders?: boolean;
  manifest: ModuleManifest;
};

export type BundledModule = {
  slug: string;
  moduleId: string;
  name: string;
  description: string | null;
  version: string | null;
  icon: string | null;
  installed: boolean;
  installedVersion: string | null;
  updateAvailable: boolean;
  /** The deleted copy of this app that can still be brought back; only owners and admins hear of it. */
  recentlyDeletedId?: string;
};

export type ModuleManifestPreview = {
  manifest: DeftModuleManifest;
  moduleId: string;
  slug: string;
  name: string;
  version: string;
  digest: string;
  collections: Array<{ key: string; name: string }>;
};

export type ModuleManifestUploadDecision =
  | { mode: 'install'; target: null }
  | { mode: 'upgrade'; target: ModuleInstallation };

export const MODULE_MANIFEST_MAX_BYTES = MODULE_LIMITS.manifest_bytes;

export type ModuleRecord = {
  id: string;
  resourceId: string;
  collectionKey: string;
  data: Record<string, unknown>;
  relations: ModuleRelationGroup[];
  members: ModuleMemberGroup[];
  revision: number;
  createdAt: string | null;
  updatedAt: string | null;
};

export type ModuleRecordPage = {
  records: ModuleRecord[];
  nextCursor: string | null;
};

export type ModuleRecordRelation = {
  subtitle?: string;
  id: string;
  collectionKey: string;
  label: string;
};

export type ModuleRelationGroup = {
  fieldKey: string;
  records: ModuleRecordRelation[];
};

export type ModuleRecordMember = {
  id: string;
  label: string;
};

export type ModuleMemberGroup = {
  fieldKey: string;
  members: ModuleRecordMember[];
};

export type ModuleRelationReplacePayload = {
  record_ids: string[];
  expected_revision: number;
  expected_manifest_digest: string;
  idempotency_key: string;
};

export type ResourceRef = {
  schemaVersion: 'deft.resource_ref.v1';
  providerKind: 'module' | 'core';
  providerInstanceId: string;
  resourceType: string;
  resourceId: string;
};

export type ResourceProjection = {
  ref: ResourceRef;
  label: string;
  href: string | null;
  revision: string | null;
  updatedAt: string | null;
};

export type ResourceRelationItem = {
  state: 'available' | 'unavailable';
  ref: ResourceRef;
  resource: ResourceProjection | null;
};

export type ResourceRelation = {
  revision: number;
  items: ResourceRelationItem[];
};

export type ModuleRecordActivity = {
  id: string;
  action: string;
  actorType: string | null;
  actorId: string | null;
  actorName: string | null;
  metadata: Record<string, unknown>;
  createdAt: string | null;
};

export type ModuleMember = {
  id: string;
  name: string;
  email: string | null;
  avatarUrl: string | null;
  isGuest: boolean;
  /** An agent this person may not use: whom to ask. */
  askForAccess?: string;
};

export type ModuleRecordSort = {
  fieldKey: string;
  direction: 'asc' | 'desc';
};

type UnknownRecord = Record<string, unknown>;

function asRecord(value: unknown): UnknownRecord {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as UnknownRecord
    : {};
}

function asString(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function asBoolean(value: unknown, fallback = false): boolean {
  return typeof value === 'boolean' ? value : fallback;
}

function parseManifestValue(value: unknown): DeftModuleManifest {
  if (typeof value !== 'string') return parseDeftModuleManifest(value);
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    throw new Error('Invalid app file: expected valid JSON.');
  }
  return parseDeftModuleManifest(parsed);
}

export function normalizeModuleManifest(value: unknown, _fallbackSlug = ''): ModuleManifest {
  const manifest = parseManifestValue(value);
  const raw = manifest as unknown as Record<string, unknown>;
  const collections = manifest.collections.map((collection) => {
    return {
      key: collection.key,
      name: collection.name,
      singularName: collection.singular_name ?? collection.name,
      description: collection.description ?? null,
      fields: collection.fields.map((field) => {
        const rawField = field as unknown as UnknownRecord;
        return {
          key: field.key,
          label: field.label,
          type: field.type as ModuleFieldType,
          required: field.required,
          description: field.description ?? null,
          options: 'options' in field
            ? field.options.map((option) => ({ value: option.value, label: option.label }))
            : [],
          defaultValue: 'default' in field ? field.default : undefined,
          multiple: asBoolean(rawField.multiple),
          targetCollection: asString(rawField.target_collection),
          targetModuleId: asString(asRecord(rawField.target).module_id),
          targetResourceType: asString(asRecord(rawField.target).resource_type),
        };
      }),
      titleField: moduleCollectionTitleFieldKey(collection),
      subtitleFields: collection.search?.subtitle_fields ?? [],
      ...(collection.latest_related?.length ? { hasRelatedLatest: true } : {}),
      views: (collection.views ?? []).map((view) => {
        const rawView = view as unknown as UnknownRecord;
        return {
          key: view.key,
          name: view.name,
          type: view.type as ModuleViewType,
          fields: [...view.fields],
          ...(view.quick_filters ? { quickFilters: view.quick_filters } : {}),
          groupBy: asString(rawView.group_by),
          ...(view.type === 'board' && view.summary ? { summary: { valueField: view.summary.value_field, unitField: view.summary.unit_field } } : {}),
          startField: asString(rawView.start_field),
          endField: asString(rawView.end_field),
        };
      }),
    };
  });
  const rawNavigation = asRecord(raw.navigation);
  const defaultCollection = asString(rawNavigation.default_collection);
  return {
    schemaVersion: manifest.schema_version,
    moduleId: manifest.id,
    slug: manifest.slug,
    name: manifest.name,
    description: manifest.description ?? null,
    version: manifest.version,
    icon: manifest.icon ?? null,
    collections,
    navigation: defaultCollection
      ? {
          defaultCollection,
          defaultView: asString(rawNavigation.default_view),
        }
      : null,
    raw,
  };
}

export function normalizeModuleInstallation(value: unknown): ModuleInstallation | null {
  const row = asRecord(value);
  const slug = asString(row.slug) ?? asString(row.module_slug);
  const id = asString(row.id) ?? asString(row.installation_id);
  if (!slug || !id) return null;
  const manifest = normalizeModuleManifest(row.manifest, slug);
  return {
    id,
    slug,
    moduleId: asString(row.module_id) ?? manifest.moduleId ?? slug,
    source: asString(row.source) ?? 'unknown',
    enabled: typeof row.enabled === 'boolean' ? row.enabled : asBoolean(row.is_enabled, true),
    agentAccess: row.agent_access === 'read' || row.agent_access === 'write' ? row.agent_access : 'none',
    activeVersionId: asString(row.active_version_id),
    manifestDigest: asString(row.manifest_digest),
    owningAppInstallationId: asString(row.owning_app_installation_id),
    ...(row.has_date_reminders === true ? { hasDateReminders: true } : {}),
    manifest,
  };
}

export function moduleOwningAppHref(module: ModuleInstallation): string | null {
  return module.owningAppInstallationId
    ? `/settings/apps/${encodeURIComponent(module.owningAppInstallationId)}`
    : null;
}

export function normalizeInstalledModulesResponse(value: unknown): ModuleInstallation[] {
  const body = asRecord(value);
  const rows = Array.isArray(value)
    ? value
    : Array.isArray(body.modules)
      ? body.modules
      : Array.isArray(body.installed)
        ? body.installed
        : [];
  return rows.map(normalizeModuleInstallation).filter((module): module is ModuleInstallation => Boolean(module));
}

/** The installed apps whose stored file the server cannot use; it says so to owners and admins only. */
export function unreadableModules(value: unknown): Array<{ id: string | null; slug: string }> {
  const rows = asRecord(value).unreadable_modules;
  return (Array.isArray(rows) ? rows : []).flatMap((row) => {
    const slug = asString(asRecord(row).slug);
    return slug ? [{ id: asString(asRecord(row).id), slug }] : [];
  });
}

export function normalizeBundledModule(value: unknown): BundledModule | null {
  const row = asRecord(value);
  const slug = asString(row.slug) ?? asString(row.module_slug);
  if (!slug) return null;
  const deletedId = asString(asRecord(row.recently_deleted).id);
  return {
    slug,
    moduleId: asString(row.module_id) ?? slug,
    name: asString(row.name) ?? asString(row.title) ?? humanizeIdentifier(slug),
    description: asString(row.description),
    version: asString(row.version),
    icon: asString(row.icon),
    installed: asBoolean(row.installed) || asBoolean(row.is_installed),
    installedVersion: asString(row.installed_version),
    updateAvailable: asBoolean(row.update_available),
    ...(deletedId ? { recentlyDeletedId: deletedId } : {}),
  };
}

export function normalizeBundledModulesResponse(value: unknown): BundledModule[] {
  const body = asRecord(value);
  const rows = Array.isArray(value)
    ? value
    : Array.isArray(body.modules)
      ? body.modules
      : Array.isArray(body.bundled)
        ? body.bundled
        : [];
  return rows.map(normalizeBundledModule).filter((module): module is BundledModule => Boolean(module));
}

export async function previewModuleManifestJson(value: string): Promise<ModuleManifestPreview> {
  const byteLength = new TextEncoder().encode(value).byteLength;
  if (byteLength > MODULE_MANIFEST_MAX_BYTES) {
    throw new Error(`The app file must be ${MODULE_MANIFEST_MAX_BYTES} bytes or smaller.`);
  }
  let manifest: DeftModuleManifest;
  try {
    manifest = parseDeftModuleManifestJson(value);
  } catch (error) {
    throw new ModuleManifestError(readableManifestReport(error, value));
  }
  const insecure = secureAddressNeeded('Checking an app file needs');
  if (insecure) throw new Error(insecure);
  return {
    manifest,
    moduleId: manifest.id,
    slug: manifest.slug,
    name: manifest.name,
    version: manifest.version,
    digest: await digestModuleManifest(manifest),
    collections: manifest.collections.map((collection) => ({
      key: collection.key,
      name: collection.name,
    })),
  };
}

export function resolveModuleManifestUpload(
  preview: ModuleManifestPreview,
  installed: ModuleInstallation[],
  requestedTargetId?: string | null,
): ModuleManifestUploadDecision {
  const requested = requestedTargetId
    ? installed.find((module) => module.id === requestedTargetId)
    : undefined;
  if (requestedTargetId && !requested) throw new Error('The selected app is no longer installed.');

  const collisions = installed.filter((module) => (
    module.moduleId === preview.moduleId || module.slug === preview.slug
  ));
  const target = requested ?? collisions.find((module) => (
    module.moduleId === preview.moduleId && module.slug === preview.slug
  ));
  if (collisions.some((module) => (
    module.moduleId !== preview.moduleId || module.slug !== preview.slug
  ))) {
    throw new Error('The app file id or slug is already used by another installed app.');
  }
  if (!target) return { mode: 'install', target: null };
  if (target.moduleId !== preview.moduleId || target.slug !== preview.slug) {
    throw new Error('The selected app file does not match this app id and slug.');
  }
  if (target.source !== 'sideloaded') {
    throw new Error('Apps that ship with Deft can only be updated from the built-in list.');
  }
  if (!target.manifestDigest) {
    throw new Error('The installed app is missing its current app file digest. Refresh and try again.');
  }
  return { mode: 'upgrade', target };
}

export function normalizeModuleRecord(value: unknown): ModuleRecord | null {
  const row = asRecord(value);
  const id = asString(row.id);
  const collectionKey = asString(row.collection_key) ?? asString(row.collectionKey);
  if (!id || !collectionKey) return null;
  return {
    id,
    resourceId: asString(row.resource_id) ?? asString(row.resourceId) ?? `module_record:${id}`,
    collectionKey,
    data: asRecord(row.data),
    relations: normalizeModuleRelationsResponse({ relations: row.relations }),
    members: normalizeModuleMemberGroupsResponse({ members: row.members }),
    revision: typeof row.revision === 'number' && Number.isFinite(row.revision) ? row.revision : 1,
    createdAt: asString(row.created_at) ?? asString(row.createdAt),
    updatedAt: asString(row.updated_at) ?? asString(row.updatedAt),
  };
}

export function normalizeModuleRecordPage(value: unknown): ModuleRecordPage {
  const body = asRecord(value);
  const rows = Array.isArray(value)
    ? value
    : Array.isArray(body.records)
      ? body.records
      : Array.isArray(body.items)
        ? body.items
        : [];
  return {
    records: rows.map(normalizeModuleRecord).filter((record): record is ModuleRecord => Boolean(record)),
    nextCursor: asString(body.next_cursor) ?? asString(body.nextCursor),
  };
}

export function normalizeModuleRecordResponse(value: unknown): ModuleRecord | null {
  const body = asRecord(value);
  return normalizeModuleRecord(body.record ?? value);
}

export function normalizeModuleRelationsResponse(value: unknown): ModuleRelationGroup[] {
  const body = asRecord(value);
  const rows = Array.isArray(body.relations) ? body.relations : [];
  return rows.flatMap((entry) => {
    const relation = asRecord(entry);
    const fieldKey = asString(relation.field_key) ?? asString(relation.fieldKey);
    if (!fieldKey) return [];
    const records = Array.isArray(relation.records)
      ? relation.records.flatMap((candidate) => {
          const record = asRecord(candidate);
          const id = asString(record.id);
          const collectionKey = asString(record.collection_key) ?? asString(record.collectionKey);
          if (!id || !collectionKey) return [];
          return [{
            id,
            collectionKey,
            label: asString(record.label) ?? `Record ${id.slice(0, 8)}`,
            ...(asString(record.subtitle) ? { subtitle: asString(record.subtitle)! } : {}),
          }];
        })
      : [];
    return [{ fieldKey, records }];
  });
}

function normalizeResourceRef(value: unknown): ResourceRef | null {
  const row = asRecord(value);
  const provider = asRecord(row.provider);
  const kind = provider.kind;
  const providerInstanceId = asString(provider.provider_instance_id);
  const resourceType = asString(row.resource_type);
  const resourceId = asString(row.resource_id);
  if (
    row.schema_version !== 'deft.resource_ref.v1'
    || (kind !== 'module' && kind !== 'core')
    || !providerInstanceId
    || !resourceType
    || !resourceId
  ) return null;
  return {
    schemaVersion: 'deft.resource_ref.v1',
    providerKind: kind,
    providerInstanceId,
    resourceType,
    resourceId,
  };
}

function normalizeResourceProjection(value: unknown): ResourceProjection | null {
  const row = asRecord(value);
  const ref = normalizeResourceRef(row.ref);
  const label = asString(row.label);
  if (!ref || !label) return null;
  return {
    ref,
    label,
    href: asString(row.href),
    revision: asString(row.revision),
    updatedAt: asString(row.updated_at),
  };
}

export function normalizeResourceRelationResponse(value: unknown): ResourceRelation {
  const body = asRecord(value);
  const relation = asRecord(body.relation ?? value);
  const revision = typeof relation.revision === 'number' && relation.revision >= 0
    ? relation.revision
    : 0;
  const items = Array.isArray(relation.items) ? relation.items.flatMap((candidate) => {
    const item = asRecord(candidate);
    const ref = normalizeResourceRef(item.ref);
    if (!ref || (item.state !== 'available' && item.state !== 'unavailable')) return [];
    const resource = item.state === 'available' ? normalizeResourceProjection(item.resource) : null;
    if (item.state === 'available' && !resource) return [];
    return [{ state: item.state, ref, resource } satisfies ResourceRelationItem];
  }) : [];
  return { revision, items };
}

/** A record of an app that links to the record on the page. */
export type IncomingModuleLink = { id: string; title: string; appName: string; recordType: string; fieldLabel: string; href: string };

export function normalizeIncomingLinksPage(value: unknown): { links: IncomingModuleLink[]; nextCursor: string | null } {
  const body = asRecord(value);
  const links = Array.isArray(body.links) ? body.links.flatMap((entry) => {
    const row = asRecord(entry);
    const id = asString(row.id);
    const title = asString(row.title);
    const href = asString(row.href);
    if (!id || !title || !href) return [];
    return [{ id, title, href, appName: asString(row.app_name) ?? '', recordType: asString(row.record_type) ?? '', fieldLabel: asString(row.field_label) ?? '' }];
  }) : [];
  return { links, nextCursor: asString(body.next_cursor) };
}

export function normalizeResourceOptionsResponse(value: unknown): ResourceProjection[] {
  const body = asRecord(value);
  const options = Array.isArray(body.options) ? body.options : [];
  return options.map(normalizeResourceProjection).filter(
    (option): option is ResourceProjection => Boolean(option),
  );
}

export function resourceRefPayload(ref: ResourceRef): Record<string, unknown> {
  return {
    schema_version: ref.schemaVersion,
    provider: {
      kind: ref.providerKind,
      provider_instance_id: ref.providerInstanceId,
    },
    resource_type: ref.resourceType,
    resource_id: ref.resourceId,
  };
}

export function resourceRefKey(ref: ResourceRef): string {
  return [ref.providerKind, ref.providerInstanceId, ref.resourceType, ref.resourceId].join(':');
}

export function normalizeModuleMemberGroupsResponse(value: unknown): ModuleMemberGroup[] {
  const body = asRecord(value);
  const rows = Array.isArray(body.members) ? body.members : [];
  return rows.flatMap((entry) => {
    const group = asRecord(entry);
    const fieldKey = asString(group.field_key) ?? asString(group.fieldKey);
    if (!fieldKey) return [];
    const members = Array.isArray(group.members)
      ? group.members.flatMap((candidate) => {
          const member = asRecord(candidate);
          const id = asString(member.id);
          if (!id) return [];
          return [{ id, label: asString(member.label) ?? `Member ${id.slice(0, 8)}` }];
        })
      : [];
    return [{ fieldKey, members }];
  });
}

export function formatModuleRecordFieldValue(record: ModuleRecord, field: ModuleField): string {
  if (field.type === 'relation') {
    const labels = record.relations
      .find((group) => group.fieldKey === field.key)
      ?.records.map((reference) => reference.label) ?? [];
    return labels.length > 0 ? labels.join(', ') : '—';
  }
  if (field.type === 'member') {
    const labels = record.members
      .find((group) => group.fieldKey === field.key)
      ?.members.map((reference) => reference.label) ?? [];
    return labels.length > 0 ? labels.join(', ') : '—';
  }
  if (field.type === 'resource_ref') return '—';
  return formatModuleFieldValue(record.data[field.key], field);
}

export function buildModuleRelationReplacePayload(input: {
  recordIds: string[];
  expectedRevision: number;
  expectedManifestDigest: string;
  idempotencyKey: string;
}): ModuleRelationReplacePayload {
  return {
    record_ids: [...input.recordIds],
    expected_revision: input.expectedRevision,
    expected_manifest_digest: input.expectedManifestDigest,
    idempotency_key: input.idempotencyKey,
  };
}

export function normalizeModuleActivityResponse(value: unknown): ModuleRecordActivity[] {
  const body = asRecord(value);
  const rows = Array.isArray(value)
    ? value
    : Array.isArray(body.events)
      ? body.events
      : Array.isArray(body.activity)
        ? body.activity
        : [];
  return rows.flatMap((candidate) => {
    const event = asRecord(candidate);
    const id = asString(event.id);
    const action = asString(event.action);
    if (!id || !action) return [];
    return [{
      id,
      action,
      actorType: asString(event.actor_type) ?? asString(event.actorType),
      actorId: asString(event.actor_id) ?? asString(event.actorId),
      actorName: asString(event.actor_name) ?? asString(event.actorName),
      metadata: asRecord(event.metadata),
      createdAt: asString(event.created_at) ?? asString(event.createdAt),
    }];
  });
}

export function normalizeModuleMembersResponse(value: unknown): ModuleMember[] {
  const body = asRecord(value);
  const rows = Array.isArray(value) ? value : Array.isArray(body.members) ? body.members : [];
  return rows.flatMap((candidate) => {
    const member = asRecord(candidate);
    const id = asString(member.id);
    if (!id) return [];
    const ask = askForAccess({ agent_can_invoke: member.agent_can_invoke === false ? false : undefined, agent_ask_for_access: asString(member.agent_ask_for_access) });
    return [{
      id,
      name: asString(member.name) ?? asString(member.email) ?? 'Unnamed member',
      email: asString(member.email),
      avatarUrl: asString(member.avatar_url) ?? asString(member.avatarUrl),
      isGuest: asString(member.role) === 'guest',
      ...(ask ? { askForAccess: ask } : {}),
    }];
  });
}

/** Who a person field offers: everyone but guests, plus a guest the saved record already names there (`stored`). */
export function selectableModuleMembers(members: ModuleMember[], stored: unknown): ModuleMember[] {
  const kept = new Set(Array.isArray(stored) ? stored : [stored]);
  return members.filter((member) => !member.isGuest || kept.has(member.id));
}

export function humanizeIdentifier(value: string): string {
  const text = value
    .replace(/[._-]+/g, ' ')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/\s+/g, ' ')
    .trim();
  return text ? text.charAt(0).toUpperCase() + text.slice(1) : 'Untitled';
}

export function findModuleCollection(manifest: ModuleManifest, key: string): ModuleCollection | null {
  return manifest.collections.find((collection) => collection.key === key) ?? null;
}

export function getDefaultModuleCollection(manifest: ModuleManifest): ModuleCollection | null {
  const configured = manifest.navigation?.defaultCollection;
  return (configured ? findModuleCollection(manifest, configured) : null)
    ?? manifest.collections[0]
    ?? null;
}

export function getModuleCollectionViews(collection: ModuleCollection): ModuleView[] {
  const browsable = collection.views.filter((view) => (
    view.type === 'table' || view.type === 'board' || view.type === 'timeline'
  ));
  if (browsable.length > 0) return browsable;
  return [{
    key: 'table',
    name: 'Table',
    type: 'table',
    fields: collection.fields.map((field) => field.key),
    groupBy: null,
    startField: null,
    endField: null,
  }];
}

export function resolveModuleView(
  manifest: ModuleManifest,
  collection: ModuleCollection,
  requestedKey?: string | null,
): ModuleView {
  const views = getModuleCollectionViews(collection);
  const configuredDefault = manifest.navigation?.defaultCollection === collection.key
    ? manifest.navigation.defaultView
    : null;
  return views.find((view) => view.key === requestedKey)
    ?? views.find((view) => view.key === configuredDefault)
    ?? views[0];
}

export function getModuleCollectionFields(
  collection: ModuleCollection,
  viewType: ModuleView['type'],
): ModuleField[] {
  const view = collection.views.find((candidate) => candidate.type === viewType);
  if (!view) return collection.fields;
  const byKey = new Map(collection.fields.map((field) => [field.key, field]));
  return view.fields.map((key) => byKey.get(key)).filter((field): field is ModuleField => Boolean(field));
}

export function getModuleCreatePrimaryFields(fields: ModuleField[]): ModuleField[] {
  return fields.slice(0, 8);
}

export function getModuleViewFields(collection: ModuleCollection, view: ModuleView): ModuleField[] {
  const byKey = new Map(collection.fields.map((field) => [field.key, field]));
  const configured = view.fields
    .map((key) => byKey.get(key))
    .filter((field): field is ModuleField => Boolean(field));
  return configured.length > 0 ? configured : collection.fields;
}

export function getModuleBoardGroupField(collection: ModuleCollection, view: ModuleView): ModuleField | null {
  if (view.groupBy) {
    const configured = collection.fields.find((field) => field.key === view.groupBy);
    if (configured) return configured;
  }
  return collection.fields.find((field) => field.type === 'single_select' || field.type === 'boolean') ?? null;
}

export function getModuleTimelineFields(
  collection: ModuleCollection,
  view: ModuleView,
): { start: ModuleField | null; end: ModuleField | null } {
  const dateFields = collection.fields.filter((field) => field.type === 'date' || field.type === 'datetime');
  const start = (view.startField
    ? collection.fields.find((field) => field.key === view.startField)
    : null) ?? dateFields[0] ?? null;
  const end = (view.endField
    ? collection.fields.find((field) => field.key === view.endField)
    : null) ?? dateFields.find((field) => field.key !== start?.key) ?? null;
  return { start, end };
}

export function filterAndSortModuleRecords(
  records: ModuleRecord[],
  collection: ModuleCollection,
  query: string,
  sort: ModuleRecordSort | null,
  fieldFilter?: { fieldKey: string; value: string } | null,
): ModuleRecord[] {
  const needle = query.trim().toLocaleLowerCase();
  const matching = records.filter((record) => {
    if (fieldFilter?.fieldKey && fieldFilter.value) {
      const value = record.data[fieldFilter.fieldKey];
      const entries = Array.isArray(value) ? value.map(String) : [String(value ?? '')];
      if (!entries.includes(fieldFilter.value)) return false;
    }
    if (!needle) return true;
    const haystack = [
      getModuleRecordTitle(record, collection),
      getModuleRecordSubtitle(record, collection),
      ...Object.values(record.data).flatMap((value) => Array.isArray(value) ? value : [value]).map(String),
    ].join(' ').toLocaleLowerCase();
    return haystack.includes(needle);
  });
  if (!sort) return matching;
  const field = collection.fields.find((candidate) => candidate.key === sort.fieldKey);
  if (!field) return matching;
  const direction = sort.direction === 'desc' ? -1 : 1;
  return matching
    .map((record, index) => ({ record, index }))
    .sort((left, right) => {
      const leftValue = left.record.data[field.key];
      const rightValue = right.record.data[field.key];
      const comparison = compareModuleValues(leftValue, rightValue, field);
      // Empty values come last in both directions, as the server sorts them.
      const turned = isEmptyModuleValue(leftValue) || isEmptyModuleValue(rightValue) ? 1 : direction;
      return comparison === 0 ? left.index - right.index : comparison * turned;
    })
    .map(({ record }) => record);
}

export function getModuleRecordTitle(record: ModuleRecord, collection: ModuleCollection): string {
  const titleKey = collection.titleField ?? collection.fields[0]?.key;
  const titleField = titleKey ? collection.fields.find((field) => field.key === titleKey) : undefined;
  const title = titleField ? formatModuleRecordFieldValue(record, titleField) : '';
  return title && title !== '—' ? title : `Record ${record.id.slice(0, 8)}`;
}

export function getModuleRecordSubtitle(record: ModuleRecord, collection: ModuleCollection): string {
  const keys = collection.subtitleFields.length > 0
    ? collection.subtitleFields
    : collection.fields.filter((field) => field.key !== collection.titleField).slice(0, 2).map((field) => field.key);
  return keys
    .map((key) => collection.fields.find((field) => field.key === key))
    .filter((field): field is ModuleField => Boolean(field))
    .map((field) => formatModuleRecordFieldValue(record, field))
    .filter((value) => value && value !== '—')
    .join(' · ');
}

export function formatModuleNumberValue(value: string | number): string {
  const raw = String(value);
  const match = /^([+-]?)(\d+)(\.\d+)?$/.exec(raw);
  if (!match) return raw;
  const [, sign, integer, fraction = ''] = match;
  return `${sign}${integer!.replace(/\B(?=(\d{3})+(?!\d))/g, ',')}${fraction}`;
}

/** The people a list of records names, by id, from the "members" of its answer. */
export function moduleMemberNames(members: ReadonlyArray<{ id: string; label: string }> | undefined): ReadonlyMap<string, string> {
  return new Map((members ?? []).map((member) => [member.id, member.label]));
}

/** `names` are the people the workspace knows, by id. Without them a person is shown as stored. */
export function formatModuleFieldValue(value: unknown, field?: Pick<ModuleField, 'type' | 'options'>, names?: ReadonlyMap<string, string>): string {
  if (value === null || value === undefined || value === '') return '—';
  if (Array.isArray(value) && value.length === 0) return '—';
  if (field?.type === 'member' && names) {
    return (Array.isArray(value) ? value : [value]).map((id) => names.get(String(id)) ?? 'Former member').join(', ');
  }
  if (Array.isArray(value)) {
    return value.map((item) => optionLabel(String(item), field?.options ?? [])).join(', ');
  }
  if (typeof value === 'boolean') return value ? 'Yes' : 'No';
  if ((field?.type === 'date' || field?.type === 'datetime') && typeof value === 'string') {
    if (field.type === 'date' && /^\d{4}-\d{2}-\d{2}$/.test(value)) {
      const [year, month, day] = value.split('-').map(Number);
      return new Date(year, month - 1, day).toLocaleDateString();
    }
    const parsed = new Date(value);
    if (Number.isFinite(parsed.getTime())) {
      return field.type === 'date'
        ? parsed.toLocaleDateString()
        : parsed.toLocaleString(undefined, { timeZone: getUserTimezone() });
    }
  }
  if (field?.type === 'single_select') return optionLabel(String(value), field.options);
  if (field?.type === 'number' && (typeof value === 'string' || typeof value === 'number')) return formatModuleNumberValue(value);
  if (typeof value === 'object') return JSON.stringify(value);
  return String(value);
}

function optionLabel(value: string, options: ModuleFieldOption[]): string {
  return options.find((option) => option.value === value)?.label ?? value;
}

export function initialModuleRecordValues(collection: ModuleCollection, record?: ModuleRecord | null, initialData?: Record<string, unknown>): Record<string, unknown> {
  const values: Record<string, unknown> = {};
  for (const field of collection.fields) {
    const current = record ? record.data[field.key] : initialData?.[field.key];
    if (current !== undefined && current !== null) {
      values[field.key] = field.type === 'datetime' && typeof current === 'string'
        ? toDatetimeLocalValue(current)
        : current;
      continue;
    }
    if (field.defaultValue !== undefined) {
      values[field.key] = field.defaultValue;
    } else if (field.type === 'boolean') {
      values[field.key] = field.required ? false : undefined;
    } else if (field.type === 'multi_select' || field.type === 'tags' || (field.type === 'member' && field.multiple)) {
      values[field.key] = [];
    } else {
      values[field.key] = '';
    }
  }
  return values;
}

export function validateModuleRecordValues(
  collection: ModuleCollection,
  values: Record<string, unknown>,
): Record<string, string> {
  const errors: Record<string, string> = {};
  for (const field of collection.fields) {
    const value = values[field.key];
    const missing = value === null
      || value === undefined
      || value === ''
      || (Array.isArray(value) && value.length === 0)
      || (field.type === 'tags' && typeof value === 'string' && value.split(',').every((tag) => !tag.trim()));
    if (field.required && missing) {
      errors[field.key] = `${field.label} is required.`;
      continue;
    }
    if (missing) continue;
    if (field.type === 'number' && !Number.isFinite(Number(value))) {
      errors[field.key] = `${field.label} must be a number.`;
    } else if (field.type === 'email' && typeof value === 'string' && !/^\S+@\S+\.\S+$/.test(value)) {
      errors[field.key] = `${field.label} must be a valid email address.`;
    } else if (field.type === 'url' && typeof value === 'string') {
      try {
        const url = new URL(value);
        if (!['http:', 'https:'].includes(url.protocol)) throw new Error('Unsupported protocol');
      } catch {
        errors[field.key] = `${field.label} must be a valid http or https URL.`;
      }
    }
  }
  return errors;
}

export function moduleRecordPayload(
  collection: ModuleCollection,
  values: Record<string, unknown>,
): Record<string, unknown> {
  const payload: Record<string, unknown> = {};
  for (const field of collection.fields) {
    if (field.type === 'relation' || field.type === 'resource_ref') continue;
    const value = values[field.key];
    if (field.type === 'number') {
      if (value !== '' && value !== null && value !== undefined) payload[field.key] = Number(value);
    } else if (field.type === 'datetime') {
      if (typeof value === 'string' && value) payload[field.key] = fromDatetimeLocalValue(value);
    } else if (field.type === 'date') {
      if (typeof value === 'string' && value) payload[field.key] = value;
    } else if (field.type === 'multi_select' || field.type === 'tags' || (field.type === 'member' && field.multiple)) {
      const selected = Array.isArray(value)
        ? value.map(String)
        : field.type === 'tags' && typeof value === 'string'
          ? value.split(',').map((tag) => tag.trim()).filter(Boolean)
          : [];
      const normalized = field.type === 'tags' ? [...new Set(selected)] : selected;
      if (field.required || normalized.length > 0) payload[field.key] = normalized;
    } else if (field.type === 'boolean') {
      if (value !== undefined && value !== null) payload[field.key] = Boolean(value);
    } else {
      if (value !== '' && value !== undefined && value !== null) payload[field.key] = value;
    }
  }
  return payload;
}

export function diffModuleRecordUpdate(
  previous: Record<string, unknown>,
  next: Record<string, unknown>,
  changedKeys?: Iterable<string>,
): { patch: Record<string, unknown>; unsetFields: string[] } {
  const patch: Record<string, unknown> = {};
  const unsetFields: string[] = [];
  const keys = changedKeys
    ? new Set(changedKeys)
    : new Set([...Object.keys(previous), ...Object.keys(next)]);
  for (const key of keys) {
    const hadPrevious = Object.prototype.hasOwnProperty.call(previous, key);
    const hasNext = Object.prototype.hasOwnProperty.call(next, key);
    if (hadPrevious && !hasNext) {
      unsetFields.push(key);
    } else if (hasNext && JSON.stringify(previous[key]) !== JSON.stringify(next[key])) {
      patch[key] = next[key];
    }
  }
  return { patch, unsetFields };
}

/** A refused request: what to say, and what the server said about it. */
export class ModuleRequestError extends Error {
  constructor(
    message: string,
    readonly code: string | null,
    readonly status: number,
    /** Why a field was refused, by field key. */
    readonly fieldErrors: Record<string, string> = {},
    /** What the page shows is out of date: loading it again is the way on. */
    readonly refresh = false,
  ) {
    super(message);
    this.name = 'ModuleRequestError';
  }
}

/** The answer about an app that is turned off. Whoever gets it may know that much, and nothing else about the app. */
export function isModuleOffError(error: unknown): boolean {
  return error instanceof ModuleRequestError && error.code === 'MODULE_DISABLED';
}

/** The answer about an app that is not there: it was deleted, or there never was one at this address. */
export function isModuleGoneError(error: unknown): boolean {
  return error instanceof ModuleRequestError && error.code === 'MODULE_NOT_FOUND';
}

/** Why an app's page can no longer be shown, for somebody who is still editing on it. */
export function modulePageTrouble(error: unknown, off = false): string {
  if (off || isModuleOffError(error)) return 'This app was turned off. Nothing can be saved until a workspace owner or admin turns it on again.';
  if (isModuleGoneError(error)) return 'This app is not there any more. Nothing can be saved.';
  if (error instanceof ModuleRequestError) {
    if (error.code === 'MODULE_RECORD_NOT_FOUND') return 'This record is no longer available. Someone may have archived it.';
    if (error.status === 403 || error.status === 404) return 'This app is no longer available to you.';
  }
  return error ? 'The newest version could not be loaded.' : 'This app was changed, and this page no longer fits it.';
}

/** Said about a 409 that no fresh read clears: a reserved name and a version that is not higher name what to change instead. */
const NOT_CLEARED_BY_REFRESH = new Set(['MODULE_SAVED_VIEW_CONFLICT', 'MODULE_IDENTITY_RESERVED', 'MODULE_UPDATE_NOT_AVAILABLE', 'MODULE_DISABLED', 'MODULE_RECENTLY_DELETED']);
const needsRefresh = (status: number, body: { code?: unknown }) => status === 409 && !NOT_CLEARED_BY_REFRESH.has(String(body.code));

function moduleErrorMessage(status: number, body: { code?: unknown }, fallback: string): string {
  const lines = readableErrorLines(body);
  if (lines) return lines;
  const detail = readableErrorText(body) ?? fallback;
  const sentence = /[.!?]$/.test(detail) ? detail : `${detail}.`;
  if (status === 409 && body.code === 'MODULE_SAVED_VIEW_CONFLICT') return `${sentence} Choose a different name.`;
  if (!needsRefresh(status, body)) return detail;
  return /\brefresh\b/i.test(detail) ? detail : `${sentence} Refresh and try again.`;
}

/** The server's reasons for refusing a record, by the field each is about ('' for the record as a whole). */
function recordIssueMessages(body: unknown, collection: ModuleCollection, sent: Record<string, unknown>): Map<string, string> {
  const details = asRecord(asRecord(body).details);
  const reasons = new Map<string, string>();
  for (const entry of Array.isArray(details.issues) ? details.issues : []) {
    const issue = asRecord(entry);
    // The record check names the field; the request check gives the way to it (data or patch, then the field).
    const path = Array.isArray(issue.path) ? issue.path : [];
    // An import has rows; the only thing the request check refuses in a cell is a list that is too long.
    if (path[0] === 'rows' && typeof path[1] === 'number') {
      const cell = collection.fields.find((field) => field.key === path[2]);
      reasons.set(path.join('.'), `Row ${path[1] + 1}: ${cell?.label ?? 'A value'} has too many values. ${MODULE_LIMITS.relation_values_per_field} is the most.`);
      continue;
    }
    const key = asString(issue.field) ?? asString(path[1]) ?? '';
    const field = collection.fields.find((candidate) => candidate.key === key);
    // The one thing the request check refuses about a whole field of links is their number.
    if (path[0] === 'relations' && path.length === 2 && field) {
      reasons.set(key, `${field.label} has too many links. ${MODULE_LIMITS.relation_values_per_field} is the most.`);
      continue;
    }
    if (!key && issue.code !== 'record_too_large') continue;
    if (!reasons.has(key)) reasons.set(key, describeRecordIssue(field, { ...issue, field: key }, sent[key]));
  }
  const linked = collection.fields.find((field) => field.key === details.invalid_relation_field);
  if (linked) reasons.set(linked.key, `${linked.label} links to a record that is no longer available. Choose another one.`);
  return reasons;
}

export async function moduleRequestError(
  response: Response,
  fallback: string,
  /** The record that was sent, to say which of its fields was refused. */
  record?: { collection: ModuleCollection; data: Record<string, unknown> },
): Promise<ModuleRequestError> {
  const raw = await response.json().catch(() => null) as unknown;
  const body = asRecord(raw);
  const message = moduleErrorMessage(response.status, body, fallback);
  const reasons = record ? recordIssueMessages(body, record.collection, record.data) : new Map<string, string>();
  const people = asRecord(body.details).invalid_member_fields;
  const fieldErrors = Object.fromEntries([
    ...(Array.isArray(people) ? people.map((key) => [String(key), people.length === 1 ? message : 'Clear or replace the people named here.']) : []),
    ...[...reasons].filter(([key]) => key),
  ]) as Record<string, string>;
  return new ModuleRequestError(reasons.size > 0 ? [...reasons.values()].join('\n') : message, asString(body.code), response.status, fieldErrors, needsRefresh(response.status, body));
}

/** What to show about an action that failed, and whether a Refresh button belongs beside it. */
export type ModuleActionFailure = { message: string; refresh: boolean };

export function moduleActionFailure(reason: unknown, fallback: string): ModuleActionFailure {
  return { message: reason instanceof Error ? reason.message : fallback, refresh: reason instanceof ModuleRequestError && reason.refresh };
}

export async function moduleApiError(response: Response, fallback: string): Promise<string> {
  return (await moduleRequestError(response, fallback)).message;
}

/**
 * Why an update of an installed app was refused, for Check, Save and an
 * uploaded new version alike. When what is already in the app stands in the
 * way, it says that the file is fine and what to do.
 */
export async function moduleUpdateError(response: Response, fallback: string): Promise<string> {
  const body = await response.clone().json().catch(() => null) as { code?: unknown; details?: { record_count?: unknown } } | null;
  if (body?.code !== 'MODULE_VALIDATION_ERROR') return moduleApiError(response, fallback);
  const count = body.details?.record_count;
  const misfits = typeof count === 'number'
    ? `${count} record${count === 1 ? '' : 's'} in this app ${count === 1 ? 'does' : 'do'}`
    : 'what is already in this app does';
  return [
    `The file is fine, but ${misfits} not fit it:`,
    readableErrorLines(body) ?? readableErrorText(body) ?? fallback,
    'Nothing was saved. Fix that in the app first, in archived records too, or change the file so that it fits.',
  ].join('\n');
}

export function moduleRecordHref(slug: string, collectionKey: string, recordId: string): string {
  return `/modules/${encodeURIComponent(slug)}/${encodeURIComponent(collectionKey)}/${encodeURIComponent(recordId)}`;
}

export function moduleCollectionHref(slug: string, collectionKey: string, viewKey?: string | null): string {
  const base = `/modules/${encodeURIComponent(slug)}/${encodeURIComponent(collectionKey)}`;
  return viewKey ? `${base}?view=${encodeURIComponent(viewKey)}` : base;
}

const isEmptyModuleValue = (value: unknown): boolean => value === null || value === undefined || value === '';

function compareModuleValues(left: unknown, right: unknown, field: ModuleField): number {
  const emptyLeft = isEmptyModuleValue(left);
  const emptyRight = isEmptyModuleValue(right);
  if (emptyLeft || emptyRight) return emptyLeft === emptyRight ? 0 : emptyLeft ? 1 : -1;
  if (field.type === 'number') return Number(left) - Number(right);
  if (field.type === 'date' || field.type === 'datetime') {
    const leftTime = new Date(String(left)).getTime();
    const rightTime = new Date(String(right)).getTime();
    if (Number.isFinite(leftTime) && Number.isFinite(rightTime)) return leftTime - rightTime;
  }
  return formatModuleFieldValue(left, field).localeCompare(
    formatModuleFieldValue(right, field),
    undefined,
    { numeric: true, sensitivity: 'base' },
  );
}

function toDatetimeLocalValue(value: string): string {
  const parsed = new Date(value);
  if (!Number.isFinite(parsed.getTime())) return value;
  const { date, time } = wallTimePartsInUserTimezone(parsed);
  return `${date}T${time}`;
}

/** What is typed in a form has no time zone: it is a time of the person's own zone, as it is shown. A saved time names its zone. */
function fromDatetimeLocalValue(value: string): string {
  const typed = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2})(?::(\d{2}))?$/.exec(value);
  if (!typed) return new Date(value).toISOString();
  try {
    return new Date(Date.parse(userWallTimeOrLaterToIso(typed[1]!, typed[2]!)) + Number(typed[3] ?? 0) * 1000).toISOString();
  } catch {
    return new Date(value).toISOString();
  }
}
