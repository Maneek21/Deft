'use client';

import { MailLinkAction } from '@/components/mail-link-action';

export default function ConfirmEmailPage() {
  return (
    <MailLinkAction
      endpoint="/api/auth/email/confirm"
      words={{
        title: 'Confirm your email',
        body: 'Press the button to confirm that this email address is yours.',
        button: 'Confirm my email',
        busy: 'Confirming…',
        doneTitle: 'Email confirmed',
        done: 'Your email address is confirmed.',
        dead: 'This link no longer works. Links last 24 hours and work once. You can send a new one from Settings → Profile.',
      }}
    />
  );
}
