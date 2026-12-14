import Link from 'next/link';
import { Logo } from '@/components/brand/logo';
import { DefaultHighlight } from '@/components/theme-provider';

export default function NotFound() {
  return (
    <div
      className="min-h-screen flex flex-col items-center justify-center gap-8 p-4"
      style={{ background: 'var(--surface-lowest)' }}
    >
      <DefaultHighlight />
      <Logo variant="wordmark" className="h-10 w-auto" priority />

      <div className="text-center space-y-2">
        <h1 className="deft-page-title" style={{ color: 'var(--on-surface)' }}>
          Page not found
        </h1>
        <p className="text-[0.875rem]" style={{ color: 'var(--outline)' }}>
          The page you&apos;re looking for doesn&apos;t exist or has been moved.
        </p>
      </div>

      <Link href="/dashboard" className="deft-btn deft-btn-primary">
        Go to Dashboard
      </Link>
    </div>
  );
}
