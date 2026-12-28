import type {
  ModuleCollection,
  ModuleField,
  ModuleRecordSort,
  ModuleView,
} from '@/lib/modules';
import { getModuleTimelineFields, moduleCollectionHref } from './modules';

export type ModuleQueryFilter = {
  field: string;
  operator: 'eq' | 'neq' | 'contains' | 'gt' | 'gte' | 'lt' | 'lte' | 'in' | 'is_empty' | 'date_relative';
  value: string | number | boolean | string[];
};

/** What a date can be narrowed to beside a fixed day, in the order offered (MODULE_RELATIVE_DATE_PERIODS on the server). */
export const MODULE_RELATIVE_DATE_CHOICES = [
  { value: 'past', label: 'Past' },
  { value: 'today', label: 'Today' },
  { value: 'next_7_days', label: 'Next 7 days' },
  { value: 'next_30_days', label: 'Next 30 days' },
];

export const isModuleRelativeDate = (value: unknown): value is string => MODULE_RELATIVE_DATE_CHOICES.some((choice) => choice.value === value);

export type ModuleQuerySort = {
  field: string;
  direction: 'asc' | 'desc';
};

type ModuleSavedViewConfigBase = {
  fields: string[];
  filters: ModuleQueryFilter[];
  sort?: ModuleQuerySort;
};

export type ModuleSavedViewConfig =
  | (ModuleSavedViewConfigBase & { type: 'table' })
  | (ModuleSavedViewConfigBase & { type: 'board'; group_by: string; summary?: { value_field: string; unit_field: string } })
  | (ModuleSavedViewConfigBase & {
      type: 'timeline';
      start_field: string;
      end_field?: string;
    });

export type ModuleSavedView = {
  id: string;
  installationId: string;
  moduleId: string;
  collectionKey: string;
  ownerUserId: string;
  name: string;
  config: ModuleSavedViewConfig;
  createdAt: string | null;
  updatedAt: string | null;
};

export type ModuleFieldFilter = { fieldKey: string; value: string } | null;

type UnknownRecord = Record<string, unknown>;

function asRecord(value: unknown): UnknownRecord {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as UnknownRecord
    : {};
}

function asString(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function normalizeFilter(value: unknown): ModuleQueryFilter | null {
  const row = asRecord(value);
  const field = asString(row.field);
  const operator = asString(row.operator);
  const filterValue = row.value;
  if (
    !field
    || !operator
    || !['eq', 'neq', 'contains', 'gt', 'gte', 'lt', 'lte', 'in', 'is_empty', 'date_relative'].includes(operator)
    || !(
      typeof filterValue === 'string'
      || typeof filterValue === 'number'
      || typeof filterValue === 'boolean'
      || (Array.isArray(filterValue) && filterValue.every((item) => typeof item === 'string'))
    )
  ) return null;
  return {
    field,
    operator: operator as ModuleQueryFilter['operator'],
    value: Array.isArray(filterValue) ? [...filterValue] : filterValue,
  };
}

function normalizeSort(value: unknown): ModuleQuerySort | undefined {
  const row = asRecord(value);
  const field = asString(row.field);
  if (!field || (row.direction !== 'asc' && row.direction !== 'desc')) return undefined;
  return { field, direction: row.direction };
}

function normalizeConfig(value: unknown): ModuleSavedViewConfig | null {
  const row = asRecord(value);
  const type = asString(row.type);
  const fields = Array.isArray(row.fields)
    ? row.fields.filter((field): field is string => typeof field === 'string' && Boolean(field.trim()))
    : [];
  if (fields.length === 0) return null;
  const filters = Array.isArray(row.filters)
    ? row.filters.map(normalizeFilter).filter((filter): filter is ModuleQueryFilter => Boolean(filter))
    : [];
  const sort = normalizeSort(row.sort);
  const common = { fields, filters, ...(sort ? { sort } : {}) };
  if (type === 'table') return { ...common, type };
  if (type === 'board') {
    const groupBy = asString(row.group_by) ?? asString(row.groupBy);
    const summaryRow = asRecord(row.summary);
    const valueField = asString(summaryRow.value_field);
    const unitField = asString(summaryRow.unit_field);
    return groupBy ? { ...common, type, group_by: groupBy, ...(valueField && unitField ? { summary: { value_field: valueField, unit_field: unitField } } : {}) } : null;
  }
  if (type === 'timeline') {
    const startField = asString(row.start_field) ?? asString(row.startField);
    const endField = asString(row.end_field) ?? asString(row.endField);
    return startField
      ? { ...common, type, start_field: startField, ...(endField ? { end_field: endField } : {}) }
      : null;
  }
  return null;
}

export function normalizeModuleSavedViewsResponse(value: unknown): ModuleSavedView[] {
  const body = asRecord(value);
  const rows = Array.isArray(value) ? value : Array.isArray(body.views) ? body.views : [];
  return rows.flatMap((candidate) => {
    const row = asRecord(candidate);
    const id = asString(row.id);
    const installationId = asString(row.installation_id) ?? asString(row.installationId);
    const moduleId = asString(row.module_id) ?? asString(row.moduleId);
    const collectionKey = asString(row.collection_key) ?? asString(row.collectionKey);
    const ownerUserId = asString(row.owner_user_id) ?? asString(row.ownerUserId);
    const name = asString(row.name);
    const config = normalizeConfig(row.config);
    if (!id || !installationId || !moduleId || !collectionKey || !ownerUserId || !name || !config) return [];
    return [{
      id,
      installationId,
      moduleId,
      collectionKey,
      ownerUserId,
      name,
      config,
      createdAt: asString(row.created_at) ?? asString(row.createdAt),
      updatedAt: asString(row.updated_at) ?? asString(row.updatedAt),
    }];
  });
}

export function moduleFieldFilterToQuery(
  collection: ModuleCollection,
  filter: ModuleFieldFilter,
): ModuleQueryFilter[] {
  if (!filter?.fieldKey || !filter.value) return [];
  const field = collection.fields.find((candidate) => candidate.key === filter.fieldKey);
  if (!field) return [];
  if (['__empty__', '__present__'].includes(filter.value) && !['relation', 'resource_ref'].includes(field.type)) {
    return [{ field: field.key, operator: 'is_empty', value: filter.value === '__empty__' }];
  }
  if (field.type === 'boolean') {
    if (filter.value !== 'true' && filter.value !== 'false') return [];
    return [{ field: field.key, operator: 'eq', value: filter.value === 'true' }];
  }
  if (field.type === 'single_select') {
    if (!field.options.some((option) => option.value === filter.value)) return [];
    return [{ field: field.key, operator: 'eq', value: filter.value }];
  }
  if (field.type === 'date' && isModuleRelativeDate(filter.value)) return [{ field: field.key, operator: 'date_relative', value: filter.value }];
  return [];
}

export function moduleQueryFilterToFieldFilter(
  collection: ModuleCollection,
  filters: ModuleQueryFilter[],
): ModuleFieldFilter {
  const filter = filters.length === 1 && ['eq', 'is_empty', 'date_relative'].includes(filters[0]?.operator ?? '') ? filters[0] : null;
  if (!filter) return null;
  const field = collection.fields.find((candidate) => candidate.key === filter.field);
  if (field && filter.operator === 'is_empty' && typeof filter.value === 'boolean' && !['relation', 'resource_ref'].includes(field.type)) {
    return { fieldKey: field.key, value: filter.value ? '__empty__' : '__present__' };
  }
  if (filter.operator === 'date_relative') {
    return field?.type === 'date' && isModuleRelativeDate(filter.value) ? { fieldKey: field.key, value: filter.value } : null;
  }
  if (!field || !['single_select', 'boolean'].includes(field.type)) return null;
  if (field.type === 'boolean' && typeof filter.value === 'boolean') {
    return { fieldKey: field.key, value: filter.value ? 'true' : 'false' };
  }
  if (field.type === 'single_select' && typeof filter.value === 'string') {
    return { fieldKey: field.key, value: filter.value };
  }
  return null;
}

export function moduleSavedViewToView(savedView: ModuleSavedView): ModuleView {
  const { config } = savedView;
  return {
    key: `personal:${savedView.id}`,
    name: savedView.name,
    type: config.type,
    fields: [...config.fields],
    groupBy: config.type === 'board' ? config.group_by : null,
    ...(config.type === 'board' && config.summary ? { summary: { valueField: config.summary.value_field, unitField: config.summary.unit_field } } : {}),
    startField: config.type === 'timeline' ? config.start_field : null,
    endField: config.type === 'timeline' ? config.end_field ?? null : null,
  };
}

export function resolveModuleViewLayoutKey(activeView: ModuleView, candidates: ModuleView[]): string | null {
  if (candidates.some((candidate) => candidate.key === activeView.key)) return activeView.key;
  if (!activeView.key.startsWith('personal:')) return null;
  const sameLayout = candidates.find((candidate) => candidate.type === activeView.type
    && candidate.groupBy === activeView.groupBy
    && candidate.startField === activeView.startField
    && candidate.endField === activeView.endField
    && candidate.fields.join('\0') === activeView.fields.join('\0'));
  return sameLayout?.key ?? candidates.find((candidate) => candidate.type === activeView.type)?.key ?? null;
}

export function buildModuleSavedViewConfig(input: {
  collection: ModuleCollection;
  view: ModuleView;
  filter?: ModuleFieldFilter;
  filters?: ModuleQueryFilter[];
  sort?: ModuleRecordSort | null;
  querySort?: ModuleQuerySort;
}): ModuleSavedViewConfig {
  const { collection, view } = input;
  const allowedKeys = new Set(collection.fields.map((field) => field.key));
  const fields = view.fields.filter((field) => allowedKeys.has(field));
  const normalizedFields = fields.length > 0 ? fields : collection.fields.map((field) => field.key);
  const filters = input.filters ?? moduleFieldFilterToQuery(collection, input.filter ?? null);
  const candidateSort = input.querySort ?? (input.sort
    ? { field: input.sort.fieldKey, direction: input.sort.direction }
    : undefined);
  const sortField = candidateSort?.field;
  const sort = sortField && (sortField === 'created_at' || sortField === 'updated_at' || allowedKeys.has(sortField))
    ? { field: sortField, direction: candidateSort!.direction }
    : undefined;
  const common = { fields: normalizedFields, filters, ...(sort ? { sort } : {}) };

  if (view.type === 'board') {
    const requestedGroup = view.groupBy
      ? collection.fields.find((field) => field.key === view.groupBy)
      : undefined;
    const groupBy = requestedGroup && isBoardField(requestedGroup)
      ? requestedGroup.key
      : collection.fields.find(isBoardField)?.key;
    if (groupBy) return { ...common, type: 'board', group_by: groupBy, ...(view.summary ? { summary: { value_field: view.summary.valueField, unit_field: view.summary.unitField } } : {}) };
  }
  if (view.type === 'timeline') {
    const dateFields = collection.fields.filter(isDateField);
    const requestedStart = view.startField
      ? collection.fields.find((field) => field.key === view.startField)
      : undefined;
    const requestedEnd = view.endField
      ? collection.fields.find((field) => field.key === view.endField)
      : undefined;
    const startField = requestedStart && isDateField(requestedStart)
      ? requestedStart.key
      : dateFields[0]?.key;
    const endField = requestedEnd && isDateField(requestedEnd) ? requestedEnd.key : undefined;
    if (startField) {
      return {
        ...common,
        type: 'timeline',
        start_field: startField,
        ...(endField ? { end_field: endField } : {}),
      };
    }
  }
  return { ...common, type: 'table' };
}

/** What the server refuses to sort by: a value that is a list, or a link to something else. */
const refusesSort = (field: ModuleField): boolean => field.type === 'tags' || field.type === 'multi_select'
  || field.type === 'relation' || field.type === 'resource_ref' || (field.type === 'member' && field.multiple);

/** The two orders of a field, in words that fit what it holds; null for one the list is not sorted by. */
export function moduleSortLabels(field: ModuleField): Record<'asc' | 'desc', string> | null {
  if (refusesSort(field) || field.type === 'long_text') return null;
  switch (field.type) {
    case 'date':
    case 'datetime': return { asc: 'oldest first', desc: 'newest first' };
    case 'number': return { asc: 'lowest first', desc: 'highest first' };
    case 'boolean': return { asc: 'no first', desc: 'yes first' };
    // People are kept by an id, not by name: the same person's records come together.
    case 'member': return { asc: 'by person', desc: 'by person, reversed' };
    default: return { asc: 'A–Z', desc: 'Z–A' };
  }
}

/** An order that the server would refuse, or by a field the app no longer has, is left out: the list still opens. */
export function usableModuleSort(collection: ModuleCollection | null, sort: ModuleQuerySort | undefined): ModuleQuerySort | undefined {
  // Before the app is read nothing is known about its fields.
  if (!collection || !sort || sort.field === 'created_at' || sort.field === 'updated_at') return sort;
  const field = collection.fields.find((candidate) => candidate.key === sort.field);
  return field && !refusesSort(field) ? sort : undefined;
}

/**
 * The order of a list whose person chose none: a timeline stands by its start date, the earliest first, and the server
 * puts records without a date last. Any other layout keeps the usual order.
 */
export function moduleViewOwnSort(collection: ModuleCollection | null, view: ModuleView | null): ModuleQuerySort | undefined {
  const start = collection && view?.type === 'timeline' ? getModuleTimelineFields(collection, view).start : null;
  return start && moduleSortLabels(start) ? { field: start.key, direction: 'asc' } : undefined;
}

export function moduleSavedViewSortToRecordSort(
  sort: ModuleQuerySort | undefined,
): ModuleRecordSort | null {
  if (!sort || sort.field === 'created_at' || sort.field === 'updated_at') return null;
  return { fieldKey: sort.field, direction: sort.direction };
}

export function modulePersonalViewHref(
  slug: string,
  collectionKey: string,
  savedViewId: string,
): string {
  return `${moduleCollectionHref(slug, collectionKey)}?saved=${encodeURIComponent(savedViewId)}`;
}

function isBoardField(field: ModuleField): boolean {
  return field.type === 'single_select' || field.type === 'member' || field.type === 'tags';
}

function isDateField(field: ModuleField): boolean {
  return field.type === 'date' || field.type === 'datetime';
}
