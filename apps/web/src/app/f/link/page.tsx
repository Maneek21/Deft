import type { Metadata } from 'next';
import { OutsideFilePage } from '@/components/drive/outside-file-page';
import { DefaultHighlight } from '@/components/theme-provider';

// /f/link#<token>: a file someone shared outside the workspace. No sign-in.
// The address names no file, and the title is the same for every link; the
// page asks the API for the file once it runs (components/drive/outside-file-page.tsx).
// next.config.ts sends it with no-referrer, no-store and noindex.
export const metadata: Metadata = {
  title: 'Download a file',
  description: 'A file shared from Deft',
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
      <OutsideFilePage />
    </>
  );
}
