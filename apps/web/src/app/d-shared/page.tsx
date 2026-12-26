import type { Metadata } from 'next';
import { OutsideDocumentPage } from '@/components/documents/outside-document-page';
import { DefaultHighlight } from '@/components/theme-provider';

// /d-shared#<token>: a copy of a doc someone shared outside the workspace. No
// sign-in. The address names no doc, and the title is the same for every link;
// the page asks the API for the copy once it runs. next.config.ts sends it
// with no-referrer, no-store and noindex, and proxy.ts with its own strict
// content policy, whose nonce needs the page made for each request.
export const metadata: Metadata = {
  title: 'Read a doc',
  description: 'A doc shared from Deft',
  robots: { index: false, follow: false },
  referrer: 'no-referrer',
};
export const dynamic = 'force-dynamic';

export default function Page() {
  return (
    <>
      {/* Someone else's page: Deft's own highlight, before it wakes up (globals.css) and after. */}
      <DefaultHighlight />
      <span hidden data-default-highlight />
      <OutsideDocumentPage />
    </>
  );
}
