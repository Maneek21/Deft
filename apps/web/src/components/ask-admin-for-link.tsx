import Link from 'next/link';
import { AuthCard, AuthScreen } from '@/components/auth-screen';

/** Forgot password where Deft sends no email: whom to ask. */
export function AskAdminForLink() {
  return (
    <AuthScreen>
      <AuthCard>
        <h1 className="deft-page-title text-[var(--on-surface)]">Ask your admin for a recovery link</h1>

        <p className="text-[14px] leading-relaxed text-[var(--on-surface-variant)]">
          Deft doesn't send password emails. To reset your password, ask any owner or admin in your workspace to open <strong className="text-[var(--on-surface)]">Settings → People</strong>, open your name, choose <strong className="text-[var(--on-surface)]">Recovery link</strong> under Admin actions, and share the link it generates.
        </p>

        <p className="text-[13px] leading-relaxed text-[var(--on-surface-variant)]">
          Recovery links expire after 24 hours and work once. You'll be asked to set a new password before signing in.
        </p>

        <Link href="/login" className="deft-btn deft-btn-primary mt-2 w-full">
          Back to sign in
        </Link>
      </AuthCard>
    </AuthScreen>
  );
}
