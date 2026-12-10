// "Shared with you" as an Inbox row (Connected Docs B4). The API's
// `document_shared` notices store ids, never names (apps/api/src/lib/
// document-shares.ts `tellShared`, apps/api/src/routes/drives.ts `tell`): the
// row names the sharer through the reader's own members list, and anyone it
// doesn't hold is "A collaborator" (rule C4). A chat is stored as an id only
// and named through the reader's own chat list (fix round 1, ruling 11): one
// it doesn't hold, such as a chat they have left, is "a chat", so they never
// receive its name. The stored title stays the fallback: a row written before
// B4, with no sharer, keeps it.
import type { AttentionItem } from '@/hooks/use-attention';
import { collaboratorName } from './collab-people';
import { ROLE_LABEL, type Role } from './document-copy';

const text = (value: unknown): string => (typeof value === 'string' ? value.trim() : '');
const isRole = (value: unknown): value is Role => typeof value === 'string' && Object.prototype.hasOwnProperty.call(ROLE_LABEL, value);

/**
 * How a row names the chat `spaceId`, from the reader's chat list `chats` (id
 * to name): "#<name>"; "a chat you’re in" for one in the list with no name;
 * "a chat" for one the list doesn't hold.
 */
function chatLabel(chats: ReadonlyMap<string, string>, spaceId: unknown): string {
  if (typeof spaceId !== 'string' || !chats.has(spaceId)) return 'a chat';
  const name = text(chats.get(spaceId));
  return name ? `#${name}` : 'a chat you’re in';
}

/**
 * The row for a document or drive shared with the reader, or null to keep the
 * stored title and body: a row written before B4 (no `shared_by` or
 * `added_by`), or any other `document_shared` notice (an admin's change to a
 * drive's members, a handover). `names` is the reader's members list and
 * `chats` their chat list (id to name).
 */
export function sharedWithYouRow(
  item: Pick<AttentionItem, 'title' | 'metadata' | 'link'>,
  names: ReadonlyMap<string, string>,
  chats: ReadonlyMap<string, string>,
): { title: string; body: string; cta: 'Open' } | null {
  const metadata = (item.metadata ?? {}) as Record<string, unknown>;
  if (!isRole(metadata.role)) return null;
  const body = ROLE_LABEL[metadata.role];
  if (metadata.subtype === 'document_share') {
    if (!text(metadata.shared_by)) return null;
    const who = collaboratorName(names, metadata.shared_by);
    const document = text(metadata.document_title) || 'Untitled';
    if (metadata.shared_via === 'space') {
      return { title: `${who} shared ${document} with ${chatLabel(chats, metadata.shared_via_space_id)}`, body, cta: 'Open' };
    }
    return { title: `${who} shared ${document} with you`, body, cta: 'Open' };
  }
  if (metadata.subtype === 'drive_member') {
    if (!text(metadata.added_by)) return null;
    const who = collaboratorName(names, metadata.added_by);
    const drive = text(metadata.drive_name) || 'a drive';
    if (metadata.added_via === 'space') {
      return { title: `${who} added ${chatLabel(chats, metadata.added_via_space_id)} to ${drive}`, body, cta: 'Open' };
    }
    return { title: `${who} added you to ${drive}`, body, cta: 'Open' };
  }
  return null;
}
