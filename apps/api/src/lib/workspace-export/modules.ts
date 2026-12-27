import { sql } from 'drizzle-orm';
import { digestSupportedModuleManifest, parseSupportedDeftModuleManifest } from '@deft/shared/modules';
import { assertInstallationAccess } from '../module-access-policy.js';
import type { ExportContext } from './scope.js';
import type { Snapshot } from './snapshot.js';
import { assertArchivePath, type ArchiveWriter, type JsonlFile } from './writer.js';
import type { DatasetSummary } from './format.js';

const SAFE_KEY = /^[a-z0-9][a-z0-9_-]{0,63}$/;

/** A module or collection key as an archive file name; a name Windows reserves (con, nul, com1, …) gets a leading underscore. */
function storable(key: string): string {
  try {
    assertArchivePath(key);
    return key;
  } catch {
    return `_${key}`;
  }
}
/** Field types whose values are written from a record's data. Relations and links come from their own tables. */
const DATA_FIELD_TYPES = new Set(['text', 'long_text', 'email', 'url', 'date', 'datetime', 'number', 'boolean',
  'single_select', 'multi_select', 'member', 'tags']);

type Field = { key: string; label: string; type: string; required: boolean; multiple: boolean | null;
  options: { value: string; label: string }[] | null; target_module_id: string | null; target_collection: string | null };
type Collection = { key: string; name: string; fields: Field[] };

const str = (value: unknown) => (typeof value === 'string' ? value : null);

/**
 * Reads a stored manifest's collections and their field definitions, named
 * property by property. Field defaults and anything else are left out.
 */
function collectionsOf(manifest: unknown): Collection[] {
  const raw = (manifest as { collections?: unknown })?.collections;
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((collection): Collection[] => {
    const key = str(collection?.key);
    if (!key || !SAFE_KEY.test(key) || !Array.isArray(collection.fields)) return [];
    const fields = (collection.fields as unknown[]).flatMap((field: any): Field[] => {
      const fieldKey = str(field?.key);
      const type = str(field?.type);
      if (!fieldKey || !type) return [];
      return [{
        key: fieldKey, label: str(field.label) ?? fieldKey, type, required: field.required === true,
        multiple: typeof field.multiple === 'boolean' ? field.multiple : null,
        options: Array.isArray(field.options)
          ? field.options.flatMap((option: any) => (str(option?.value) ? [{ value: option.value, label: str(option.label) ?? option.value }] : []))
          : null,
        // A link to a record of another app names that app; a relation stays within its own.
        target_module_id: str(field.target?.module_id),
        target_collection: str(field.target_collection) ?? str(field.target?.resource_type),
      }];
    });
    return [{ key, name: str(collection.name) ?? key, fields }];
  });
}

/** The manifest when it parses and matches its recorded digest, as module-service.ts verifyManifest requires; otherwise null. */
export async function verifiedManifest(version: { manifest: unknown; manifest_digest: string }): Promise<unknown | null> {
  try {
    const manifest = parseSupportedDeftModuleManifest(version.manifest);
    return (await digestSupportedModuleManifest(manifest)) === version.manifest_digest ? manifest : null;
  } catch {
    return null;
  }
}

type Installation = { id: string; module_id: string; slug: string; source: string; is_enabled: boolean; agent_access: 'none' | 'read' | 'write';
  active_version_id: string | null; version: string | null; created_at: Date };

/**
 * Installed modules (Contacts and any other): each module's collections and
 * fields, its records with only the fields its manifest declares, and its
 * record-to-record relations and links, also to records of other modules, when
 * both records are in the export. The member scope reads a module only when the
 * product would let that member read it (assertInstallationAccess: no
 * guests, no disabled modules).
 */
export async function exportModules(snapshot: Snapshot, writer: ArchiveWriter, ctx: ExportContext): Promise<DatasetSummary[]> {
  const summaries: DatasetSummary[] = [];
  const installations = await snapshot.all<Installation>(sql`SELECT i.id, i.module_id, i.slug, i.source, i.is_enabled, i.agent_access,
      v.id AS active_version_id, v.version, i.created_at
    FROM module_installations i
    LEFT JOIN module_versions v ON v.installation_id = i.id AND v.org_id = i.org_id AND v.is_active = true
    WHERE i.org_id = ${ctx.orgId} AND i.is_deleted = false ORDER BY i.slug, i.id`);
  const members = new Set((await snapshot.all<{ user_id: string }>(sql`SELECT user_id FROM org_members WHERE org_id = ${ctx.orgId}`))
    .map((row) => row.user_id));
  const listed = await writer.jsonl('data/modules.jsonl');
  const exported = new Map<string, string>();
  for (const installation of installations) {
    if (ctx.scope.kind === 'member') {
      try {
        assertInstallationAccess({ kind: 'human', org_id: ctx.orgId, actor_id: ctx.scope.user_id, role: ctx.scope.role, source: 'ui', scopes: [] },
          installation, 'read');
      } catch {
        continue;
      }
    }
    // As the product's record reads: the module needs an active version, and
    // every manifest used must parse and match its recorded digest.
    if (!installation.active_version_id) {
      await writer.omit({ kind: 'module', id: installation.id, reason: 'The module has no active version, so Deft does not show its records.' });
      continue;
    }
    const folder = `data/modules/${storable(SAFE_KEY.test(installation.slug) ? installation.slug : installation.id)}`;
    // Field allowlists per manifest version, since each record was validated against its own version.
    const versions = new Map<string, Map<string, Collection>>();
    let verified = true;
    for (const version of await snapshot.all<{ id: string; manifest: unknown; manifest_digest: string }>(sql`SELECT id, manifest, manifest_digest
        FROM module_versions WHERE org_id = ${ctx.orgId} AND installation_id = ${installation.id}`)) {
      const manifest = await verifiedManifest(version);
      if (!manifest) { verified = false; break; }
      versions.set(version.id, new Map(collectionsOf(manifest).map((collection) => [collection.key, collection])));
    }
    if (!verified || !versions.has(installation.active_version_id)) {
      await writer.omit({ kind: 'module', id: installation.id, reason: 'A stored manifest of this module fails its integrity check, so its records are withheld.' });
      continue;
    }
    const active = [...versions.get(installation.active_version_id)!.values()];
    await writer.writeJson(`${folder}/schema.json`, { module_id: installation.module_id, slug: installation.slug, version: installation.version, collections: active });
    await listed.write({ id: installation.id, module_id: installation.module_id, slug: installation.slug, source: installation.source,
      is_enabled: installation.is_enabled, version: installation.version, folder, created_at: installation.created_at });
    exported.set(installation.id, folder);

    // One collection file open at a time: records arrive ordered by collection.
    const open: { current: { key: string; file: JsonlFile } | null } = { current: null };
    const closeCurrent = async () => {
      if (!open.current) return;
      await open.current.file.close();
      summaries.push({ path: `${folder}/collections/${storable(open.current.key)}.jsonl`, records: open.current.file.records });
      open.current = null;
    };
    for await (const record of snapshot.rows<{ id: string; collection_key: string; validated_version_id: string; data: Record<string, unknown>;
      revision: number; created_at: Date; updated_at: Date }>(sql`SELECT id, collection_key, validated_version_id, data, revision, created_at, updated_at
        FROM module_records WHERE org_id = ${ctx.orgId} AND installation_id = ${installation.id} AND is_deleted = false
        ORDER BY collection_key, created_at, id`)) {
      if (!SAFE_KEY.test(record.collection_key)) {
        await writer.omit({ kind: 'module_record', id: record.id, reason: 'Its collection name cannot be used as a file name.' });
        continue;
      }
      if (open.current?.key !== record.collection_key) {
        await closeCurrent();
        open.current = { key: record.collection_key, file: await writer.jsonl(`${folder}/collections/${storable(record.collection_key)}.jsonl`) };
      }
      const target = open.current!;
      const collection = versions.get(record.validated_version_id)?.get(record.collection_key);
      const fields: Record<string, unknown> = {};
      for (const field of collection?.fields ?? []) {
        if (!DATA_FIELD_TYPES.has(field.type) || !(field.key in record.data)) continue;
        const value = record.data[field.key];
        fields[field.key] = field.type !== 'member' ? value
          : Array.isArray(value) ? value.filter((id) => typeof id === 'string' && members.has(id))
            : typeof value === 'string' && members.has(value) ? value : null;
      }
      await target.file.write({ id: record.id, collection: record.collection_key, revision: record.revision, fields,
        created_at: record.created_at, updated_at: record.updated_at });
    }
    await closeCurrent();

    const relations = await writer.jsonl(`${folder}/relations.jsonl`);
    for await (const relation of snapshot.rows(sql`SELECT r.field_key AS field, r.source_record_id, r.target_record_id, r.position, r.created_at
        FROM module_record_relations r
        JOIN module_records source ON source.id = r.source_record_id AND source.org_id = ${ctx.orgId} AND source.is_deleted = false
        JOIN module_records target ON target.id = r.target_record_id AND target.org_id = ${ctx.orgId} AND target.is_deleted = false
        WHERE r.org_id = ${ctx.orgId} AND r.installation_id = ${installation.id} AND r.is_deleted = false
          AND source.installation_id = ${installation.id} AND target.installation_id = ${installation.id}
        ORDER BY r.source_record_id, r.field_key, r.position, r.id`)) {
      await relations.write(relation);
    }
    await relations.close();
    summaries.push({ path: `${folder}/relations.jsonl`, records: relations.records });
  }
  await listed.close();

  // Links to records of any module, after the loop has settled which modules this export holds. Their positions are
  // counted here: a gap in the stored ones would tell of a link that is left out.
  const held = sql.join([...exported.keys()].map((id) => sql`${id}`), sql`, `);
  for (const [installation, folder] of exported) {
    const links = await writer.jsonl(`${folder}/links.jsonl`);
    for await (const link of snapshot.rows(sql`SELECT s.relation_key AS field, source.id AS source_record_id, i.module_id AS target_module_id,
        target.collection_key AS target_collection, target.id AS target_record_id,
        (row_number() OVER (PARTITION BY s.id ORDER BY e.position, e.id) - 1)::int AS position, e.created_at
        FROM resource_relation_sets s
        JOIN resource_relation_edges e ON e.relation_set_id = s.id AND e.org_id = ${ctx.orgId} AND e.is_deleted = false AND e.target_provider_kind = 'module'
        JOIN module_records source ON source.id = s.source_resource_id AND source.org_id = ${ctx.orgId} AND source.is_deleted = false
          AND source.installation_id = s.source_provider_instance_id AND source.collection_key = s.source_resource_type
        JOIN module_records target ON target.id = e.target_resource_id AND target.org_id = ${ctx.orgId} AND target.is_deleted = false
          AND target.installation_id = e.target_provider_instance_id AND target.collection_key = e.target_resource_type
        JOIN module_installations i ON i.id = target.installation_id AND i.org_id = ${ctx.orgId}
        WHERE s.org_id = ${ctx.orgId} AND s.source_provider_kind = 'module' AND s.source_provider_instance_id = ${installation}
          AND target.installation_id IN (${held})
        ORDER BY source.id, s.relation_key, e.position, e.id`)) {
      await links.write(link);
    }
    await links.close();
    summaries.push({ path: `${folder}/links.jsonl`, records: links.records });
  }
  return [{ path: 'data/modules.jsonl', records: listed.records }, ...summaries];
}
