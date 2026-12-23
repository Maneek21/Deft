import { db } from './db.js';
import { auditLog } from '@deft/db/schema';

/**
 * Writes an audit entry. On its own it never fails its caller: a failed entry
 * is only reported. With `executor`, the caller's transaction, the entry is
 * part of it: both are kept or neither, so a failed entry throws.
 */
export async function logAuditEvent(params: {
  orgId: string;
  /** 'someone_with_a_link': a download through a file link (lib/drive-file-links.ts) or an opening of a link to a copy of a document (lib/document-outside-links.ts); actorId is the link's id. */
  actorType: 'user' | 'agent' | 'someone_with_a_link';
  actorId: string;
  action: string;
  entityType: string;
  entityId: string;
  beforeState?: any;
  afterState?: any;
  metadata?: any;
}, executor?: Pick<typeof db, 'insert'>): Promise<void> {
  try {
    await (executor ?? db).insert(auditLog).values({
      org_id: params.orgId,
      actor_type: params.actorType,
      actor_id: params.actorId,
      action: params.action,
      entity_type: params.entityType,
      entity_id: params.entityId,
      before_state: params.beforeState ?? null,
      after_state: params.afterState ?? null,
      metadata: params.metadata ?? null,
    });
  } catch (err) {
    if (executor) throw err;
    console.error('[audit] Failed to log audit event:');
  }
}
