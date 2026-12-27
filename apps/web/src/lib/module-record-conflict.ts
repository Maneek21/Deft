import { initialModuleRelationValues } from './module-form-relations';
import { initialModuleRecordValues, moduleRecordPayload, type ModuleCollection, type ModuleRecord } from './modules';

/** A field two people changed. `choice` stays null until the person picks: nothing is overwritten for them. */
export type ModuleRecordConflict = { key: string; mine: unknown; theirs: unknown; choice: 'mine' | 'theirs' | null };

/** What the edit form holds for a saved record. */
export function moduleRecordFormValues(collection: ModuleCollection, record: ModuleRecord): Record<string, unknown> {
  return { ...initialModuleRecordValues(collection, record), ...initialModuleRelationValues(collection, record.relations) };
}

/**
 * Somebody else saved the record while this person was editing it. Their
 * changes to other fields are taken over; a field both changed is a conflict
 * that keeps what was typed until the person picks. `base` is the version the
 * form started from (or the last one it was brought up to), `latest` the one
 * saved now.
 */
export function mergeModuleRecordEdit(
  collection: ModuleCollection,
  base: ModuleRecord,
  latest: ModuleRecord,
  values: Record<string, unknown>,
  touched: ReadonlySet<string>,
): { values: Record<string, unknown>; changed: Set<string>; conflicts: ModuleRecordConflict[]; updated: string[] } {
  const relations = new Set(collection.fields.filter((field) => field.type === 'relation').map((field) => field.key));
  // As they would be sent, so that two ways to write one value are the same value.
  const comparable = (from: Record<string, unknown>) => {
    const sent = moduleRecordPayload(collection, from);
    return (key: string) => JSON.stringify(relations.has(key) ? from[key] ?? [] : sent[key]);
  };
  const newest = moduleRecordFormValues(collection, latest);
  const [mine, before, now] = [comparable(values), comparable(moduleRecordFormValues(collection, base)), comparable(newest)];
  const next = { ...values };
  const changed = new Set<string>();
  const conflicts: ModuleRecordConflict[] = [];
  const updated: string[] = [];
  for (const { key, type } of collection.fields) {
    if (type === 'resource_ref') continue;
    const theirsChanged = before(key) !== now(key);
    const mineChanged = touched.has(key) && mine(key) !== before(key);
    if (mineChanged && mine(key) !== now(key)) {
      changed.add(key);
      if (theirsChanged) conflicts.push({ key, mine: values[key], theirs: newest[key], choice: null });
    } else {
      next[key] = newest[key];
      if (theirsChanged && mine(key) !== now(key)) updated.push(key);
    }
  }
  return { values: next, changed, conflicts, updated };
}
