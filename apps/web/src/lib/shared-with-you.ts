// "Shared with you" as an Inbox row (Connected Docs B4). The API's
// `document_shared` notices store ids, never names (apps/api/src/lib/
// document-shares.ts `tellShared`, apps/api/src/routes/drives.ts `tell`): the
// row names the sharer through the reader's own members list, and anyone it
// doesn't hold is "A collaborator" (rule C4). The stored title stays the
// fallback: a row written before B4, with no sharer, keeps it.
import type { AttentionItem } from '@/hooks/use-attention';
import { collaboratorName } from './collab-people';
import { ROLE_LABEL, type Role } from './document-copy';

const text = (value: unknown): string => (typeof value === 'string' ? value.trim() : '');
const isRole = (value: unknown): value is Role => typeof value === 'string' && Object.prototype.hasOwnProperty.call(ROLE_LABEL, value);

/**
 * The row for a document or drive shared with the reader, or null to keep the
 * stored title and body: a row written before B4 (no `shared_by` or
 * `added_by`), or any other `document_shared` notice (an admin's change to a
 * drive's members, a handover).
 */
export function sharedWithYouRow(
  item: Pick<AttentionItem, 'title' | 'metadata' | 'link'>,
  names: ReadonlyMap<string, string>,
): { title: string; body: string; cta: 'Open' } | null {
  const metadata = (item.metadata ?? {}) as Record<string, unknown>;
  if (!isRole(metadata.role)) return null;
  const body = ROLE_LABEL[metadata.role];
  const chat = text(metadata.space_name);
  if (metadata.subtype === 'document_share') {
    if (!text(metadata.shared_by)) return null;
    const who = collaboratorName(names, metadata.shared_by);
    const document = text(metadata.document_title) || 'Untitled';
    if (metadata.shared_via === 'space') {
      return { title: `${who} shared ${document} with ${chat ? `#${chat}` : 'a chat you’re in'}`, body, cta: 'Open' };
    }
    return { title: `${who} shared ${document} with you`, body, cta: 'Open' };
  }
  if (metadata.subtype === 'drive_member') {
    if (!text(metadata.added_by)) return null;
    const who = collaboratorName(names, metadata.added_by);
    const drive = text(metadata.drive_name) || 'a drive';
    if (metadata.added_via === 'space') {
      return { title: `${who} added ${chat ? `#${chat}` : 'a chat you’re in'} to ${drive}`, body, cta: 'Open' };
    }
    return { title: `${who} added you to ${drive}`, body, cta: 'Open' };
  }
  return null;
}
