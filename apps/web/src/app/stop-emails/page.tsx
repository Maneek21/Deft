'use client';

import { MailLinkAction } from '@/components/mail-link-action';

export default function StopEmailsPage() {
  return (
    <MailLinkAction
      endpoint="/api/auth/email/missed-off"
      words={{
        title: 'Stop emails about missed messages',
        body: 'Press the button to stop getting emails about messages you missed. Everything else stays as it is.',
        button: 'Stop these emails',
        busy: 'Stopping…',
        doneTitle: 'These emails are off',
        done: 'You will get no more emails about missed messages. You can turn them on again in Settings → Profile.',
        dead: 'This link no longer works. You can turn these emails off in Settings → Profile.',
      }}
    />
  );
}
