/**
 * The Browser notifications card where the Profile page puts it (Settings, Profile, "Availability and
 * preferences"), for the mounted layout test.
 *
 * Around it are the page's real surroundings, because they decide the card's sizes:
 * - the Settings area's own stylesheet (settings.module.css, applied by settings/layout.tsx), which gives every
 *   input in Settings a 40px minimum height;
 * - the containers the page wraps the card in, with their paddings and borders, which decide how much width the
 *   card has at a phone width.
 * Beside it are three of the page's own elements to measure against: the title and the description of a
 * notification row, and one of the buttons right under the section.
 *
 * The containers and the three elements are copied from app/(app)/settings/profile/page.tsx by hand, class for
 * class. If that page changes they can drift; the evidence pack for this card measures on the real page.
 */
import React from 'react';
import { createRoot } from 'react-dom/client';
import styles from '../../src/app/(app)/settings/settings.module.css';
import { BrowserNotificationSettings } from '../../src/components/browser-notification-settings';

createRoot(document.getElementById('root')!).render(
  <div className={styles.settings}>
    <div className="h-full overflow-y-auto" style={{ background: 'var(--surface)', minHeight: '100vh' }}>
      <div className="mx-auto max-w-4xl px-4 py-6 md:px-6 md:py-8">
        <div className="grid min-w-0 gap-5 xl:grid-cols-[minmax(0,1fr)_240px]">
          <section className="min-w-0 space-y-5">
            <div className="rounded-xl p-5" data-page-section style={{ background: 'var(--card-bg)', border: '1px solid var(--border)' }}>
              <div className="grid gap-4 md:grid-cols-2">
                <div className="space-y-3 md:col-span-2">
                  <div className="grid gap-2">
                    <label className="flex items-center justify-between gap-3 rounded-lg px-3 py-3" style={{ background: 'var(--surface-container-low)', border: '1px solid var(--border)' }}>
                      <span className="min-w-0">
                        <span data-page-row-title className="block text-[13px] font-medium" style={{ color: 'var(--foreground)' }}>Mentions</span>
                        <span data-page-row-description className="block text-[11px] leading-5" style={{ color: 'var(--muted)' }}>When someone mentions you by name.</span>
                      </span>
                    </label>
                  </div>
                  <BrowserNotificationSettings />
                </div>
              </div>
              <div className="mt-4 flex flex-wrap gap-2">
                <button data-page-button type="button" className="rounded-full px-3 py-2 text-[12px] font-medium" style={{ background: 'var(--surface)', color: 'var(--foreground)', border: '1px solid var(--border)' }}>
                  Set DND
                </button>
              </div>
            </div>
          </section>
        </div>
      </div>
    </div>
  </div>,
);
