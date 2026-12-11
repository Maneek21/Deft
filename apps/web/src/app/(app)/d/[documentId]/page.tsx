'use client';

// /d/<documentId>: one document (plan Task F12). Drive pages, chat cards and
// notifications link here. `?review=<suggestion id>` opens that agent
// suggestion's review (M9: the approval card's "Review in document");
// `?comment=<thread id>` opens Comments on that thread (S1's comment notices
// and MCP results; 6b final review I4); `?block=<block id>` scrolls to that
// block (a document mention's link opens at the tag, 168 M4).
import { useParams, useSearchParams } from 'next/navigation';
import { DocumentPage } from '@/components/documents/document-page';

export default function DocumentRoute() {
  const { documentId } = useParams<{ documentId: string }>();
  const params = useSearchParams();
  const review = params.get('review');
  const comment = params.get('comment');
  const block = params.get('block');
  // Keyed by the document only: opening or closing a review, or following a comment link, never reconnects live editing.
  return <DocumentPage key={documentId} documentId={documentId} reviewId={review || null} commentId={comment || null} blockId={block || null} />;
}
