import Link from 'next/link';
import { ArrowLeft, ExternalLink } from 'lucide-react';
import { AuthCard, AuthScreen } from '@/components/auth-screen';

export const metadata = { title: 'License and source' };
export const dynamic = 'force-dynamic';

const DEFAULT_SOURCE_URL = 'https://github.com/Maneek21/Deft';

function resolveSourceUrl(value: string | undefined) {
  if (!value) return DEFAULT_SOURCE_URL;
  try {
    const parsed = new URL(value);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:'
      ? parsed.toString()
      : DEFAULT_SOURCE_URL;
  } catch {
    return DEFAULT_SOURCE_URL;
  }
}

// Flat on the card: a well, not a card inside a card.
const well = 'flex items-center justify-between gap-3 rounded-lg border border-[var(--ghost-border)] bg-[var(--surface-container-low)] p-4 text-[13px] font-semibold';

export default function LicensePage() {
  const sourceUrl = resolveSourceUrl(
    process.env.DEFT_SOURCE_CODE_URL || process.env.DEFT_BUILD_SOURCE_URL,
  );

  return (
    <AuthScreen width="2xl">
      <AuthCard>
        <div>
          <p className="deft-label">Free software</p>
          <h1 className="deft-page-title mt-2 text-[var(--on-surface)]">License and source</h1>
        </div>
        <p className="text-[14px] leading-6 text-[var(--on-surface-variant)]">
          Deft is Copyright © 2026 Maneek Mohan and Deft contributors and is licensed under the GNU Affero General Public License, version 3 only (AGPL-3.0-only).
        </p>
        <p className="text-[14px] leading-6 text-[var(--on-surface-variant)]">
          Deft is provided without warranty. You may run, study, modify, and redistribute it under the license terms. If this server runs a modified version, the source link below is the operator&apos;s offer of the Corresponding Source required by AGPL section 13.
        </p>

        <div className="grid gap-3 sm:grid-cols-2">
          <a
            href={sourceUrl}
            target="_blank"
            rel="noreferrer"
            className={well}
          >
            Corresponding source <ExternalLink size={15} aria-hidden="true" />
          </a>
          <a
            href="https://www.gnu.org/licenses/agpl-3.0.html"
            target="_blank"
            rel="noreferrer"
            className={well}
          >
            GNU AGPL v3 terms <ExternalLink size={15} aria-hidden="true" />
          </a>
        </div>
      </AuthCard>

      <Link href="/dashboard" className="inline-flex min-h-11 items-center gap-2 self-start text-[13px] font-medium text-[var(--primary)]">
        <ArrowLeft size={15} aria-hidden="true" /> Back to Deft
      </Link>
    </AuthScreen>
  );
}
