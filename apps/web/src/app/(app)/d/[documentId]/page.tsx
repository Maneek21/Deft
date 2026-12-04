'use client';

// /d/<documentId>: one document (plan Task F12). Drive pages, chat cards and
// notifications link here. `?review=<suggestion id>` opens that agent
// suggestion's review (M9: the approval card's "Review in document").
import { useParams, useSearchParams } from 'next/navigation';
import { DocumentPage } from '@/components/documents/document-page';

export default function DocumentRoute() {
  const { documentId } = useParams<{ documentId: string }>();
  const review = useSearchParams().get('review');
  // Keyed by the document only: opening or closing a review never reconnects live editing.
  return <DocumentPage key={documentId} documentId={documentId} reviewId={review || null} />;
}
