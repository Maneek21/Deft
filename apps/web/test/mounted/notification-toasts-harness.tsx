/**
 * The in-app notification pop-ups where the (app) layout puts them: inside the shell's bottom notice column, with
 * the stack kept by the same functions the layout uses (lib/notification-toast.ts). For the mounted test only.
 *
 * window.__toast(notification) delivers a notification as the layout's `notification:new` handler does;
 * window.__opened and window.__more record what a click asked to open.
 */
import React, { useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { BottomNotices } from '../../src/components/bottom-notices';
import { NotificationToasts } from '../../src/components/notification-toasts';
import {
  addNotificationToast,
  dismissNotificationToast,
  EMPTY_NOTIFICATION_TOASTS,
  notificationToastFor,
} from '../../src/lib/notification-toast';

declare global {
  interface Window {
    __toast: (notification: unknown) => void;
    __opened: string[];
    __more: number;
  }
}

function Host() {
  const [stack, setStack] = useState(EMPTY_NOTIFICATION_TOASTS);
  useEffect(() => {
    window.__opened = [];
    window.__more = 0;
    window.__toast = (notification) => {
      const toast = notificationToastFor(notification, {
        userId: 'user-lee', doNotDisturb: false, ownMessageIds: new Set(), visible: true, openRoomId: null,
      });
      if (toast) setStack((current) => addNotificationToast(current, toast));
    };
  }, []);
  return (
    <div style={{ background: 'var(--surface)', minHeight: '100vh' }}>
      <BottomNotices>
        <NotificationToasts
          stack={stack}
          onOpen={(card) => { window.__opened.push(card.href); setStack((current) => dismissNotificationToast(current, card.id)); }}
          onDismiss={(id) => setStack((current) => dismissNotificationToast(current, id))}
          onMore={() => { window.__more += 1; setStack(EMPTY_NOTIFICATION_TOASTS); }}
        />
      </BottomNotices>
    </div>
  );
}

createRoot(document.getElementById('root')!).render(<Host />);
