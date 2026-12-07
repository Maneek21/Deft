/**
 * The Browser notifications card as the Profile page shows it (Settings, Profile, "Availability and preferences"),
 * for the mounted layout test. Beside it are three of that page's own elements, with the page's own classes
 * (app/(app)/settings/profile/page.tsx), to measure the card against: the title and the description of a
 * notification row, and one of the buttons right under the card.
 */
import React from 'react';
import { createRoot } from 'react-dom/client';
import { BrowserNotificationSettings } from '../../src/components/browser-notification-settings';

createRoot(document.getElementById('root')!).render(
  <div className="p-4" style={{ background: 'var(--surface)', minHeight: '100vh' }}>
    <div className="grid gap-4" style={{ maxWidth: '44rem' }}>
      <label className="flex items-center justify-between gap-3 rounded-lg px-3 py-3" style={{ background: 'var(--surface-container-low)', border: '1px solid var(--border)' }}>
        <span className="min-w-0">
          <span data-page-row-title className="block text-[13px] font-medium" style={{ color: 'var(--foreground)' }}>Mentions</span>
          <span data-page-row-description className="block text-[11px] leading-5" style={{ color: 'var(--muted)' }}>When someone mentions you by name.</span>
        </span>
      </label>
      <BrowserNotificationSettings />
      <div className="flex flex-wrap gap-2">
        <button data-page-button type="button" className="rounded-lg px-3 py-2 text-[12px] font-medium" style={{ background: 'var(--surface)', color: 'var(--foreground)', border: '1px solid var(--border)' }}>
          Set DND
        </button>
      </div>
    </div>
  </div>,
);
