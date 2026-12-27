import { parseModuleRecordData } from '@deft/shared/modules';
import { resolveSampleData } from './sample-dates';
import { dateKeyInUserTimezone } from './time';
import type { AppTemplate } from './app-templates';
import { getModuleRecordTitle, type ModuleManifest, type ModuleRecord } from './modules';

/** A starter's sample records as the board and the table show them, before anything is installed. */
export function sampleModuleRecords(template: AppTemplate, manifest: ModuleManifest): ModuleRecord[] {
  const byRef = new Map<string, { id: string; collectionKey: string; label: string }>();
  const today = dateKeyInUserTimezone(new Date());
  return template.samples.map((sample, index) => {
    const record: ModuleRecord = {
      id: `sample-${index + 1}`,
      resourceId: `sample-${index + 1}`,
      collectionKey: sample.collection,
      // As the server does when the record is made: a field that is left out gets its default.
      data: parseModuleRecordData(template.manifest, sample.collection, resolveSampleData(template.manifest, sample.collection, sample.data, today)),
      relations: Object.entries(sample.links ?? {}).map(([fieldKey, refs]) => ({
        fieldKey,
        records: (Array.isArray(refs) ? refs : [refs]).flatMap((ref) => byRef.get(ref) ?? []),
      })),
      members: [],
      revision: 1,
      createdAt: null,
      updatedAt: null,
    };
    const collection = manifest.collections.find((item) => item.key === sample.collection);
    if (sample.ref && collection) byRef.set(sample.ref, { id: record.id, collectionKey: sample.collection, label: getModuleRecordTitle(record, collection) });
    return record;
  });
}
