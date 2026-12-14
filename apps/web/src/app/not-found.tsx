import Link from 'next/link';
import { AuthCard, AuthScreen } from '@/components/auth-screen';
import { DefaultHighlight } from '@/components/theme-provider';

export default function NotFound() {
  return (
    <AuthScreen>
      <DefaultHighlight />
      <AuthCard>
        <div className="space-y-2">
          <h1 className="deft-page-title text-[var(--on-surface)]">Page not found</h1>
          <p className="text-[14px] text-[var(--outline)]">
            The page you&apos;re looking for doesn&apos;t exist or has been moved.
          </p>
        </div>
        <Link href="/dashboard" className="deft-btn deft-btn-primary mt-2 w-full">
          Go to Dashboard
        </Link>
      </AuthCard>
    </AuthScreen>
  );
}
