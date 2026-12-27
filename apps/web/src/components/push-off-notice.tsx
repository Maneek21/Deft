'use client';

import { useEffect } from 'react';
import { useRouter } from 'next/navigation';
import { useAuth } from '@/lib/auth-context';
import { takePushOffNotice } from '@/lib/browser-push';
import { useToast } from './toast';

/** Says once after a sign-in that this browser has no notifications of the person, whose setting is on. */
export function PushOffNotice() {
  const { user } = useAuth();
  const toast = useToast();
  const router = useRouter();
  const wanted = user?.notification_preferences?.push?.enabled === true;
  useEffect(() => {
    if (!wanted) return;
    void takePushOffNotice().then((off) => {
      if (!off) return;
      toast({
        once: 'push-off',
        message: 'Notifications are off in this browser.',
        action: {
          label: 'Turn on',
          run: async () => {
            // On that page already: only the part of it changes.
            if (window.location.pathname === '/settings/profile') window.location.hash = 'notifications';
            else router.push('/settings/profile#notifications');
          },
        },
      });
    }).catch(() => {});
  }, [wanted, toast, router]);
  return null;
}
