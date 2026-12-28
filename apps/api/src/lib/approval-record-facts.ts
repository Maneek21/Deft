// What the card of a change to an app record names: the record and its app, and
// the people and linked records that the change holds by id. Read as the person
// who looks at the card may read them, so an app that is closed to them, or a
// record that is gone, is not named here.
import { projectModuleRecordDisplayTitle, projectModuleRecordSearch, type ModuleActor, type ModuleRecord } from '@deft/shared/modules';
import { logId, logNumber } from './log-metadata.js';
import { isModuleError } from './module-errors.js';
import { getModuleInstallation, getModuleRecords, humanModuleActor, type ModuleInstallationView } from './module-service.js';

type Params = Record<string, unknown>;
type Manifest = ModuleInstallationView['manifest'];
type Row = { id: string; action: string; params: unknown; approval_status: string };

type FieldWords = { label: string; type: string; options?: Array<{ value: string; label: string }> };

export type RecordActionFacts = {
  /**
   * The app and the record that is changed or archived; null when this reader may not read it. For a new record the app
   * alone, with an empty id and no name when it is not named, so the card knows that something has no name here.
   */
  target: { kind: 'place'; id: string; name: string | null; record?: string } | null;
  record_facts: {
    /** What each id of a person or a linked record is called; null when this reader is not told. */
    names: Record<string, string | null>;
    /** The present value of each field that a waiting update changes or clears. */
    before?: Params;
    /** What the app calls each field of the change, for a reader of the app, and those of its choices that the change or `before` holds. */
    fields?: Record<string, FieldWords>;
  };
};

const RECORD_ACTIONS: ReadonlySet<string> = new Set(['module_record_create', 'module_record_update', 'module_record_archive']);
const LOOKS_LIKE_AN_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const object = (value: unknown): Params => value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Params : {};
const strings = (value: unknown): string[] => [value].flat().filter((item): item is string => typeof item === 'string' && item !== '');

function titleOf(manifest: Manifest, record: ModuleRecord): string {
  const collection = manifest.collections.find((candidate) => candidate.key === record.collection_key);
  return projectModuleRecordSearch(manifest, record.collection_key, record.data)?.title
    || projectModuleRecordDisplayTitle(manifest, record.collection_key, record.data)
    || `${collection?.singular_name ?? collection?.name ?? 'Record'} ${record.id.slice(0, 8)}`;
}

export async function recordActionFacts(
  viewer: { id: string; org_id: string; role: string | null },
  rows: readonly Row[],
  peopleNames: (ids: string[]) => Promise<ReadonlyMap<string, string>>,
): Promise<Map<string, RecordActionFacts>> {
  const changes = rows.filter((row) => RECORD_ACTIONS.has(row.action)).map((row) => {
    const params = object(row.params);
    return {
      id: row.id, waits: row.approval_status === 'pending', creates: row.action === 'module_record_create', params,
      recordId: row.action === 'module_record_create' ? null : strings(params.record_id)[0] ?? null,
      fields: object(row.action === 'module_record_create' ? params.data : params.patch),
      cleared: row.action === 'module_record_update' ? strings(params.unset_fields) : [],
      relations: object(params.relations),
    };
  });
  if (changes.length === 0) return new Map();
  const mayRead = viewer.role === 'owner' || viewer.role === 'admin' || viewer.role === 'member';
  const actor: ModuleActor | null = mayRead
    ? humanModuleActor({ orgId: viewer.org_id, userId: viewer.id, role: viewer.role as 'owner' | 'admin' | 'member', source: 'ui' })
    : null;

  // An app whose stored file cannot be read, or whose record has no title that can be made, is not named. The other cards are.
  const failed = new Set<string>();
  const manifests = new Map<string, Manifest | null>();
  const manifestOf = async (moduleId: string, askedFor: string): Promise<Manifest | null> => {
    if (!manifests.has(moduleId)) {
      manifests.set(moduleId, actor && await getModuleInstallation(actor, { moduleId }).then((found) => found.manifest, (error: unknown) => {
        if (!isModuleError(error)) failed.add(askedFor);
        return null;
      }));
    }
    return manifests.get(moduleId)!;
  };
  const records = new Map<string, ModuleRecord>();
  const read = async (ids: string[]) => {
    const wanted = [...new Set(ids)].filter((id) => !records.has(id));
    if (!actor || wanted.length === 0) return;
    // When one record fails the read of all of them, each is read alone.
    const answers = await getModuleRecords(actor, wanted).catch(() => Promise.all(wanted.map((id) => getModuleRecords(actor, [id])
      .then(([answer]) => answer!, (error: unknown) => ({ ok: false as const, error })))));
    for (const [index, answer] of answers.entries()) {
      if (answer.ok) records.set(answer.record.id, answer.record);
      else if (!isModuleError(answer.error)) failed.add(wanted[index]!);
    }
  };
  const title = (manifest: Manifest, record: ModuleRecord): string | null => {
    try {
      return titleOf(manifest, record);
    } catch {
      failed.add(record.id);
      return null;
    }
  };

  await read(changes.flatMap((change) => [...strings(change.recordId), ...Object.values(change.relations).flatMap(strings)]));
  const drafts: Array<{ change: (typeof changes)[number]; target: RecordActionFacts['target']; before: Params; fields: Record<string, FieldWords>; people: string[]; notNamed: string[]; linked: string[] }> = [];
  for (const change of changes) {
    const record = change.recordId ? records.get(change.recordId) : undefined;
    const moduleId = record?.module_id ?? (change.recordId ? undefined : strings(change.params.module_id)[0]);
    // eslint-disable-next-line no-await-in-loop -- one read for each app, kept for the next card
    const manifest = moduleId ? await manifestOf(moduleId, change.id) : null;
    const collection = manifest?.collections.find((candidate) => candidate.key === (record?.collection_key ?? change.params.collection_key));
    const before: Params = record && change.waits
      ? Object.fromEntries([
        ...[...Object.keys(change.fields), ...change.cleared].map((key) => [key, record.data[key]] as const),
        ...Object.keys(change.relations).map((key) => [key, record.relations.find((group) => group.field_key === key)?.records.map(({ id }) => id)] as const),
      ].filter(([, value]) => value !== undefined))
      : {};
    const values = [...Object.keys(change.fields), ...change.cleared].map((key) => ({ key, ids: [...strings(change.fields[key]), ...strings(before[key])] }));
    const people = values.flatMap(({ key, ids }) => collection?.fields.find((field) => field.key === key)?.type === 'member' ? ids : []);
    // Without the app's file nobody can say which field holds a person, so whatever looks like an id is not named, and not looked up.
    const notNamed = collection ? [] : values.flatMap(({ ids }) => ids.filter((id) => LOOKS_LIKE_AN_ID.test(id)));
    const fields = Object.fromEntries([...new Set([...values.map(({ key }) => key), ...Object.keys(change.relations)])].flatMap((key): Array<[string, FieldWords]> => {
      const field = collection?.fields.find((candidate) => candidate.key === key);
      if (!field) return [];
      const held = [change.fields[key], before[key]].flat();
      const options = 'options' in field ? field.options.filter(({ value }) => held.includes(value)).map(({ value, label }) => ({ value, label })) : [];
      return [[key, { label: field.label, type: field.type, ...(options.length > 0 ? { options } : {}) }]];
    }));
    const recordTitle = record && manifest ? title(manifest, record) : null;
    const changed: RecordActionFacts['target'] = record && manifest && recordTitle !== null
      ? { kind: 'place', id: record.id, name: manifest.name, record: recordTitle } : null;
    const place: RecordActionFacts['target'] = moduleId && manifest ? { kind: 'place', id: moduleId, name: manifest.name } : { kind: 'place', id: '', name: null };
    drafts.push({
      change, before, fields, people, notNamed,
      target: change.creates ? place : changed,
      linked: Object.entries(change.relations).flatMap(([key, value]) => [...strings(value), ...strings(before[key])]),
    });
  }
  await read(drafts.flatMap(({ linked }) => linked));
  const people = await peopleNames([...new Set(drafts.flatMap((draft) => draft.people))]);
  const linkedName = async (id: string): Promise<string | null> => {
    const record = records.get(id);
    const manifest = record ? await manifestOf(record.module_id, id) : null;
    return record && manifest ? title(manifest, record) : null;
  };
  const facts = new Map(await Promise.all(drafts.map(async ({ change, target, before, fields, people: named, notNamed, linked }) => [change.id, {
    target,
    record_facts: {
      names: Object.fromEntries([
        ...notNamed.map((id) => [id, null] as const),
        ...named.map((id) => [id, people.get(id) ?? null] as const),
        ...await Promise.all(linked.map(async (id) => [id, await linkedName(id)] as const)),
      ]),
      ...(Object.keys(before).length > 0 ? { before } : {}),
      ...(Object.keys(fields).length > 0 ? { fields } : {}),
    },
  }] as const)));
  if (failed.size > 0) {
    console.warn(`[approvals] ${logNumber(failed.size)} app files or titles of records could not be read, the first for ${logId([...failed][0])}; not named on the card`);
  }
  return facts;
}
