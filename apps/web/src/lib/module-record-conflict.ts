import { initialModuleRelationValues } from './module-form-relations';
import { initialModuleRecordValues, moduleRecordPayload, type ModuleCollection, type ModuleField, type ModuleRecord } from './modules';

/** A field two people changed. `choice` stays null until the person picks: nothing is overwritten for them. */
export type ModuleRecordConflict = { key: string; mine: unknown; theirs: unknown; choice: 'mine' | 'theirs' | null };

/** What the edit form holds for a saved record. */
export function moduleRecordFormValues(collection: ModuleCollection, record: ModuleRecord): Record<string, unknown> {
  return { ...initialModuleRecordValues(collection, record), ...initialModuleRelationValues(collection, record.relations) };
}

/** Chosen from a list: the order they were ticked in says nothing. The order of links is kept by the server. */
const unordered = (field: ModuleField) => field.type === 'multi_select' || (field.type === 'member' && field.multiple);

/** Whether the form holds something else than it was opened with. A choice taken back is no change. */
export function moduleFormChanged(collection: ModuleCollection, opened: Record<string, unknown>, values: Record<string, unknown>): boolean {
  const held = (field: ModuleField, value: unknown) => {
    // A box that was never ticked looks like one that was unticked, and a time may still be half typed.
    if (field.type === 'boolean') return Boolean(value);
    if (field.type === 'datetime') return value;
    const sent = field.type === 'relation' ? value : moduleRecordPayload({ ...collection, fields: [field] }, { [field.key]: value })[field.key];
    return unordered(field) && Array.isArray(sent) ? [...sent].sort() : sent;
  };
  return collection.fields.some((field) => JSON.stringify(held(field, opened[field.key])) !== JSON.stringify(held(field, values[field.key])));
}

/**
 * Somebody else saved the record while this person was editing it. Their
 * changes to other fields are taken over; a field both changed is a conflict
 * that keeps what was typed until the person picks. `base` is the version the
 * form started from (or the last one it was brought up to), `latest` the one
 * saved now. `yours` are the fields for which the person already chose their
 * own value: it stays, also where the form shows the same text for both.
 */
export function mergeModuleRecordEdit(
  collection: ModuleCollection,
  base: ModuleRecord,
  latest: ModuleRecord,
  values: Record<string, unknown>,
  touched: ReadonlySet<string>,
  yours: ReadonlySet<string> = new Set(),
): { values: Record<string, unknown>; changed: Set<string>; conflicts: ModuleRecordConflict[]; updated: string[] } {
  const relations = new Set(collection.fields.filter((field) => field.type === 'relation').map((field) => field.key));
  const anyOrder = new Set(collection.fields.filter(unordered).map((field) => field.key));
  // As they would be sent, so that two ways to write one value are the same value.
  const comparable = (data: Record<string, unknown>, links = data) => {
    const sent = moduleRecordPayload(collection, data);
    return (key: string) => {
      const value = relations.has(key) ? links[key] ?? [] : sent[key];
      return JSON.stringify(anyOrder.has(key) && Array.isArray(value) ? [...value].sort() : value);
    };
  };
  const [opened, newest] = [moduleRecordFormValues(collection, base), moduleRecordFormValues(collection, latest)];
  // The form holds less than what is saved (a time without its seconds), so what is saved is compared in full, and
  // whether this person changed anything is asked of the form.
  const [mine, shown, before, now] = [comparable(values), comparable(opened), comparable(base.data, opened), comparable(latest.data, newest)];
  const next = { ...values };
  const changed = new Set<string>();
  const conflicts: ModuleRecordConflict[] = [];
  const updated: string[] = [];
  for (const { key, type } of collection.fields) {
    if (type === 'resource_ref') continue;
    const theirsChanged = before(key) !== now(key);
    const mineChanged = touched.has(key) && (yours.has(key) || mine(key) !== shown(key));
    if (mineChanged && mine(key) !== now(key)) {
      changed.add(key);
      if (theirsChanged || yours.has(key)) conflicts.push({ key, mine: values[key], theirs: newest[key], choice: theirsChanged ? null : 'mine' });
    } else {
      next[key] = newest[key];
      if (theirsChanged && !mineChanged) updated.push(key);
    }
  }
  return { values: next, changed, conflicts, updated };
}
