'use client';

import { useRef, useEffect, useMemo, useState } from 'react';
import { flushSync } from 'react-dom';
import Link from 'next/link';
import { api } from '@/lib/api';
import { avatarDataUrl } from '@/lib/avatar-image';
import { PersonAvatar } from '@/components/person-avatar';
import { useAuth } from '@/lib/auth-context';
import { CheckCircle2, Clock, KeyRound, Loader2, Save, X } from 'lucide-react';
import { useLogOutQuestion } from '@/components/log-out-question';
import { SettingsSectionNav } from '@/components/settings-section-nav';
import { BrowserNotificationSettings } from '@/components/browser-notification-settings';
import { EmailAddressField } from '@/components/confirm-email';
import { MissedMailSetting } from '@/components/missed-mail-setting';
import { DO_NOT_DISTURB } from '@/hooks/use-own-status';
import { withdrawToast } from '@/components/toast';
import { TwoStepSettings } from '@/components/two-step-settings';
import { SignIns } from '@/components/sign-ins';
import { firstWholeCharacters } from '@/lib/whole-characters';
import { changedProfile, changedStatus, EMPTY_PROFILE, followAccount, profileOf, type NotificationChannels, type ProfileForm } from '@/lib/profile-form';

const COMMON_TIMEZONES = [
  'UTC',
  'America/Los_Angeles',
  'America/New_York',
  'Europe/London',
  'Europe/Berlin',
  'Asia/Calcutta',
  'Asia/Singapore',
  'Asia/Tokyo',
  'Australia/Sydney',
];

const AVATAR_OPTIONS = [
  '/avatars/avatar-01-human-purple.png',
  '/avatars/avatar-02-human-coral.png',
  '/avatars/avatar-03-elder-cyan.png',
  '/avatars/avatar-04-elder-gold.png',
  '/avatars/avatar-05-alien-teal.png',
  '/avatars/avatar-06-mascot-purple.png',
  '/avatars/avatar-07-wizard.png',
  '/avatars/avatar-08-elf.png',
  '/avatars/avatar-09-fairy.png',
  '/avatars/avatar-10-vampire.png',
  '/avatars/avatar-11-dragon.png',
  '/avatars/avatar-12-unicorn.png',
  '/avatars/avatar-13-genie.png',
  '/avatars/avatar-14-ghost.png',
  '/avatars/avatar-15-mascot-red.png',
  '/avatars/avatar-16-pixel-alien.png',
  '/avatars/avatar-17-cloud.png',
  '/avatars/avatar-18-lava.png',
  '/avatars/avatar-19-cactus.png',
  '/avatars/avatar-20-mushroom.png',
  '/avatars/avatar-21-mascot-blue.png',
  '/avatars/avatar-22-skeleton.png',
];

const NOTIFICATION_CHANNELS: Array<{
  key: keyof NotificationChannels;
  label: string;
  description: string;
}> = [
  { key: 'chat', label: 'Chat', description: 'Messages, mentions, and replies in spaces you follow.' },
  { key: 'tasks', label: 'Tasks', description: 'Assignments, status changes, comments, and due-date updates.' },
  { key: 'approvals', label: 'Approvals', description: 'Agent actions and governance items waiting on review.' },
  { key: 'calendar', label: 'Calendar', description: 'Invitations, meeting prep, and connected calendar changes. A reminder you set always comes.' },
  { key: 'agents', label: 'Agents', description: 'Agent activity, handoffs, health, and completion receipts.' },
];

export default function ProfileSettingsPage() {
  const [section, setSection] = useState<'identity' | 'preferences' | 'security'>('identity');
  const { user, refreshUser, replaceUser, logout } = useAuth();
  const preferencesHeading = useRef<HTMLHeadingElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  // What the form shows, and what the account held when it was last heard of: a save sends the difference.
  const [{ form, saved }, setProfile] = useState({ form: EMPTY_PROFILE, saved: EMPTY_PROFILE });
  const { name, title, avatarUrl, timezone, profileSummary, expertiseTags, notificationKeywords, notificationChannels, showReadReceipts, statusEmoji, statusText } = form;
  const set = <K extends keyof ProfileForm>(key: K) => (value: ProfileForm[K]) =>
    setProfile((current) => ({ ...current, form: { ...current.form, [key]: value } }));
  const [setName, setTitle, setAvatarUrl, setTimezone] = [set('name'), set('title'), set('avatarUrl'), set('timezone')];
  const [setProfileSummary, setExpertiseTags, setNotificationKeywords] = [set('profileSummary'), set('expertiseTags'), set('notificationKeywords')];
  const [setShowReadReceipts, setStatusEmoji, setStatusText] = [set('showReadReceipts'), set('statusEmoji'), set('statusText')];
  const setNotificationChannels = set('notificationChannels');
  // A chosen photo is still being made smaller: nothing to save or replace yet.
  const [readingAvatar, setReadingAvatar] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saveMessage, setSaveMessage] = useState('');
  const [error, setError] = useState('');
  const [hydratedUserId, setHydratedUserId] = useState<string | null>(null);

  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [passwordMessage, setPasswordMessage] = useState('');
  const [passwordError, setPasswordError] = useState('');
  const [passwordSaving, setPasswordSaving] = useState(false);
  /** Two-step set-ups finished here: each ends the other sign-ins, so their list is read again. */
  const [enrolments, setEnrolments] = useState(0);

  const timezoneOptions = useMemo(() => {
    const browserTz = typeof Intl !== 'undefined' ? Intl.DateTimeFormat().resolvedOptions().timeZone : '';
    const supported = typeof Intl !== 'undefined'
      ? ((Intl as unknown as { supportedValuesOf?: (key: string) => string[] }).supportedValuesOf?.('timeZone') ?? [])
      : [];
    return Array.from(new Set([browserTz, timezone, ...COMMON_TIMEZONES, ...supported].filter(Boolean))).sort();
  }, [timezone]);

  const localTime = useMemo(() => {
    try {
      return new Date().toLocaleTimeString([], { hour: 'numeric', minute: '2-digit', timeZone: timezone || 'UTC' });
    } catch {
      return 'Invalid timezone';
    }
  }, [timezone]);

  useEffect(() => {
    if (!user) return;
    const account = profileOf(user);
    // Later news of the same account, from here or another window: a field the person has not touched follows it.
    setProfile((current) => hydratedUserId === user.id
      ? { form: followAccount(current.form, current.saved, account), saved: account }
      : { form: account, saved: account });
    setHydratedUserId(user.id);
  }, [hydratedUserId, user]);

  const handleSave = async (event: React.FormEvent) => {
    event.preventDefault();
    setSaving(true);
    setSaveMessage('');
    setError('');
    try {
      const profile = changedProfile(form, saved);
      if (profile) {
        const profileRes = await api.patch('/api/auth/me', profile);
        const profileBody = await profileRes.json().catch(() => ({}));
        if (!profileRes.ok) throw new Error(profileBody.error || 'Failed to save profile');
        if (profileBody.user) {
          replaceUser(profileBody.user);
        }
      }

      const status = changedStatus(form, saved);
      if (status) {
        const statusRes = await api.patch('/api/users/status', status);
        const statusBody = await statusRes.json().catch(() => ({}));
        if (!statusRes.ok) throw new Error(statusBody.error || 'Failed to save status');
        withdrawToast('own-status');
      }

      await refreshUser();
      setSaveMessage('Profile saved');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save profile');
    } finally {
      setSaving(false);
    }
  };

  const handleDnd = async () => {
    const res = await api.patch('/api/users/dnd', { enabled: true });
    if (res.ok) {
      withdrawToast('own-status');
      setStatusEmoji(DO_NOT_DISTURB.status_emoji ?? '');
      setStatusText(DO_NOT_DISTURB.status_text ?? '');
      await refreshUser();
      setSaveMessage('DND enabled');
    }
  };

  const handleClearStatus = async () => {
    const res = await api.delete('/api/users/status');
    if (res.ok) {
      withdrawToast('own-status');
      setStatusEmoji('');
      setStatusText('');
      await refreshUser();
      setSaveMessage('Status cleared');
    }
  };

  const handleAvatarUpload = async (file: File | null) => {
    if (!file) return;
    setReadingAvatar(true);
    try {
      setAvatarUrl(await avatarDataUrl(file));
      setError('');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not read that image.');
    } finally {
      setReadingAvatar(false);
    }
  };

  const changePassword = async () => {
    setPasswordSaving(true);
    setPasswordMessage('');
    setPasswordError('');
    try {
      const res = await api.patch('/api/auth/password', {
        current_password: currentPassword,
        new_password: newPassword,
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(body.error || 'Failed to change password');
      setCurrentPassword('');
      setNewPassword('');
      setPasswordMessage('Password changed. Sign in again with your new password.');
      await logout({ revokeServer: false, destination: '/login?reason=password-changed' });
    } catch (err) {
      setPasswordError(err instanceof Error ? err.message : 'Failed to change password');
    } finally {
      setPasswordSaving(false);
    }
  };

  // The change ends every sign-in, this one too: nothing could be saved after it.
  const { choose: choosePasswordChange, question: passwordQuestion } = useLogOutQuestion(() => { void changePassword(); }, {
    title: 'Change your password without saving?', result: 'Changing your password logs you out, and you may lose what is not saved.', confirmLabel: 'Change password anyway',
  });
  const handlePasswordChange = () => {
    if (passwordSaving || !currentPassword || newPassword.length < 8) return;
    choosePasswordChange();
  };

  // /settings/profile#notifications opens them (components/push-off-notice.tsx).
  useEffect(() => {
    const follow = () => { if (window.location.hash === '#notifications') setSection('preferences'); };
    follow();
    window.addEventListener('hashchange', follow);
    return () => window.removeEventListener('hashchange', follow);
  }, []);
  useEffect(() => {
    if (section === 'preferences' && window.location.hash === '#notifications') document.getElementById('notifications')?.scrollIntoView({ block: 'center' });
  }, [section]);

  // The pressed link is gone with its section, so the focus goes on at the one that opens.
  const openNotifications = () => {
    flushSync(() => setSection('preferences'));
    preferencesHeading.current?.focus();
  };

  return (
    <div className="h-full overflow-y-auto">
      <div className="mx-auto max-w-4xl px-4 py-6 md:px-6 md:py-8">
        <div className="mb-6 flex flex-col gap-2 border-b pb-6 md:flex-row md:items-end md:justify-between" style={{ borderColor: 'var(--border)' }}>
          <div>
            <h1 className="deft-page-title text-[var(--on-surface)] [overflow-wrap:anywhere]">
              Profile
            </h1>
            <p className="mt-2 max-w-2xl text-[14px] leading-6" style={{ color: 'var(--foreground-secondary)' }}>
              Shape how teammates understand your role, availability, and collaboration preferences.
            </p>
          </div>
        </div>

        <SettingsSectionNav
          label="Profile settings sections"
          sections={[{ id: 'identity', label: 'Identity' }, { id: 'preferences', label: 'Availability & notifications' }, { id: 'security', label: 'Security' }]}
          value={section}
          onChange={setSection}
        />
        <div hidden={section === 'security'}>
        <form onSubmit={handleSave} className="grid min-w-0 gap-5 xl:grid-cols-[minmax(0,1fr)_240px]">
          <section className="min-w-0 space-y-5">
            <div hidden={section !== 'identity'} className="deft-soft-card min-w-0 p-5">
              <h2 className="mb-4 deft-section-title">
                Work identity
              </h2>
              <div className="grid min-w-0 gap-4 md:grid-cols-2">
                <label className="space-y-1.5">
                  <span className="text-[12px] font-medium" style={{ color: 'var(--muted)' }}>Name</span>
                  <input value={name} onChange={(e) => setName(e.target.value)} className="deft-input w-full" />
                </label>
                <label className="space-y-1.5">
                  <span className="text-[12px] font-medium" style={{ color: 'var(--muted)' }}>Title</span>
                  <input value={title} onChange={(e) => setTitle(e.target.value)} placeholder="Founder, Head Grower, Ops Lead..." className="deft-input w-full" />
                </label>
                <EmailAddressField />
                <div className="min-w-0 space-y-2 md:col-span-2">
                  <div className="text-[12px] font-medium" style={{ color: 'var(--muted)' }}>Avatar</div>
                  <div className="-mx-1 flex w-full max-w-full gap-2 overflow-x-auto px-1 pb-2">
                    {AVATAR_OPTIONS.map((avatar, index) => {
                      const selected = avatarUrl === avatar;
                      return (
                        <button
                          key={avatar}
                          type="button"
                          onClick={() => setAvatarUrl(avatar)}
                          disabled={readingAvatar}
                          aria-label={`Choose avatar option ${index + 1}`}
                          title={`Avatar option ${index + 1}`}
                          className="flex h-20 w-20 shrink-0 items-center justify-center rounded-xl p-2 transition hover:scale-[1.02]"
                          style={{
                            background: selected ? 'var(--bg-active)' : 'var(--surface)',
                            border: selected ? '1px solid var(--primary-container)' : '1px solid var(--border)',
                          }}
                        >
                          <img src={avatar} alt="" className="h-16 w-16 rounded-full object-cover" />
                        </button>
                      );
                    })}
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    <input
                      ref={fileInputRef}
                      type="file"
                      accept="image/png,image/jpeg,image/webp,image/gif"
                      className="hidden"
                      onChange={(e) => handleAvatarUpload(e.target.files?.[0] ?? null)}
                    />
                    <button
                      type="button"
                      onClick={() => fileInputRef.current?.click()}
                      disabled={readingAvatar}
                      className="deft-btn deft-btn-secondary"
                    >
                      Upload image
                    </button>
                    {avatarUrl && (
                      <button
                        type="button"
                        onClick={() => setAvatarUrl('')}
                        disabled={readingAvatar}
                        className="deft-btn deft-btn-secondary"
                      >
                        Remove avatar
                      </button>
                    )}
                    <span className="text-[11px]" style={{ color: 'var(--muted)' }}>PNG, JPG, WebP, or GIF under 20MB. Larger photos are cropped to a square.</span>
                  </div>
                </div>
                <label className="space-y-1.5 md:col-span-2">
                  <span className="text-[12px] font-medium" style={{ color: 'var(--muted)' }}>Profile summary</span>
                  <textarea value={profileSummary} onChange={(e) => setProfileSummary(e.target.value)} rows={4} placeholder="What should teammates know before working with you?" className="deft-input w-full resize-none" />
                </label>
                <label className="space-y-1.5 md:col-span-2">
                  <span className="text-[12px] font-medium" style={{ color: 'var(--muted)' }}>Expertise tags</span>
                  <input value={expertiseTags} onChange={(e) => setExpertiseTags(e.target.value)} placeholder="pricing, greenhouse ops, buyer calls" className="deft-input w-full" />
                  <p className="text-[11px]" style={{ color: 'var(--muted)' }}>Comma separated. These are self-declared and separate from inferred expertise.</p>
                </label>
              </div>
            </div>

            <div hidden={section !== 'preferences'} className="deft-soft-card p-5">
              <h2 ref={preferencesHeading} tabIndex={-1} className="mb-4 deft-section-title outline-none">
                Availability and preferences
              </h2>
              <div className="grid gap-4 md:grid-cols-2">
                <label className="space-y-1.5">
                  <span className="text-[12px] font-medium" style={{ color: 'var(--muted)' }}>Timezone</span>
                  <select value={timezone} onChange={(e) => setTimezone(e.target.value)} className="deft-input w-full">
                    {timezoneOptions.map((tz) => <option key={tz} value={tz}>{tz}</option>)}
                  </select>
                </label>
                <div className="flex items-end">
                  <div className="flex w-full items-center gap-2 rounded-lg px-3 py-2 text-[13px]" style={{ background: 'var(--surface-container-low)', color: 'var(--foreground)', border: '1px solid var(--border)' }}>
                    <Clock size={15} />
                    Local time: {localTime}
                  </div>
                </div>
                <label className="space-y-1.5">
                  <span className="text-[12px] font-medium" style={{ color: 'var(--muted)' }}>Status marker</span>
                  <input value={statusEmoji} onChange={(e) => setStatusEmoji(firstWholeCharacters(e.target.value, 2))} placeholder="Optional short marker" className="deft-input w-full" />
                </label>
                <label className="space-y-1.5">
                  <span className="text-[12px] font-medium" style={{ color: 'var(--muted)' }}>Status text</span>
                  <input value={statusText} onChange={(e) => setStatusText(e.target.value)} placeholder="In field checks until 2pm" className="deft-input w-full" />
                </label>
                <div className="space-y-3 md:col-span-2">
                  <div>
                    <h3 className="text-[13px] font-semibold" style={{ color: 'var(--foreground)' }}>Notifications</h3>
                    <p className="mt-1 text-[11px] leading-5" style={{ color: 'var(--muted)' }}>
                      Choose the work surfaces that can interrupt you.
                    </p>
                  </div>
                  <div className="grid gap-2">
                    {NOTIFICATION_CHANNELS.map((channel) => (
                      <label
                        key={channel.key}
                        className="flex items-center justify-between gap-3 rounded-lg px-3 py-3"
                        style={{ background: 'var(--surface-container-low)', border: '1px solid var(--border)' }}
                      >
                        <span className="min-w-0">
                          <span className="block text-[13px] font-medium" style={{ color: 'var(--foreground)' }}>{channel.label}</span>
                          <span className="block text-[11px] leading-5" style={{ color: 'var(--muted)' }}>{channel.description}</span>
                        </span>
                        <input
                          type="checkbox"
                          checked={notificationChannels[channel.key]}
                          onChange={(e) => setNotificationChannels({ ...notificationChannels, [channel.key]: e.target.checked })}
                          className="h-4 w-4 shrink-0"
                        />
                      </label>
                    ))}
                  </div>
                  <label className="block space-y-1.5">
                    <span className="text-[12px] font-medium" style={{ color: 'var(--muted)' }}>Keyword alerts</span>
                    <input value={notificationKeywords} onChange={(e) => setNotificationKeywords(e.target.value)} placeholder="launch, buyer, blocker, invoice" className="deft-input w-full" />
                    <span className="block text-[11px]" style={{ color: 'var(--muted)' }}>Comma separated. A message in a channel you're in that uses one of these words or phrases alerts you. Muted channels stay silent.</span>
                  </label>
                  <div id="notifications"><BrowserNotificationSettings /></div>
                  <MissedMailSetting />
                </div>
                <p className="min-w-0 text-[12px] md:col-span-2">
                  <Link href="/settings/documents#agent-edits" className="font-medium underline-offset-2 hover:underline" style={{ color: 'var(--primary)' }}>
                    Agent edits to shared documents moved to Settings › Documents.
                  </Link>
                </p>
                <label className="flex items-center justify-between gap-3 rounded-lg px-3 py-3 md:col-span-2" style={{ background: 'var(--surface-container-low)', border: '1px solid var(--border)' }}>
                  <span>
                    <span className="block text-[13px] font-medium" style={{ color: 'var(--foreground)' }}>Show read receipts</span>
                    <span className="block text-[11px]" style={{ color: 'var(--muted)' }}>Let teammates see when you have read messages where receipts are supported.</span>
                  </span>
                  <input type="checkbox" checked={showReadReceipts} onChange={(e) => setShowReadReceipts(e.target.checked)} className="h-4 w-4" />
                </label>
              </div>
              <div className="mt-4 flex flex-wrap gap-2">
                <button type="button" onClick={handleDnd} className="deft-btn deft-btn-secondary">
                  Set DND
                </button>
                <button type="button" onClick={handleClearStatus} className="deft-btn deft-btn-secondary">
                  <X size={13} />
                  Clear status
                </button>
              </div>
            </div>
          </section>

          <aside className="min-w-0 space-y-5">
            <div className="deft-soft-card p-5">
              <h2 className="mb-3 deft-section-title">
                Preview
              </h2>
              <div className="flex items-start gap-3">
                <PersonAvatar name={name} avatarUrl={avatarUrl} size={48} />
                <div className="min-w-0">
                  <div className="truncate text-[14px] font-semibold" style={{ color: 'var(--foreground)' }}>{name || 'Unnamed'}</div>
                  <div className="truncate text-[12px]" style={{ color: 'var(--muted)' }}>{title || 'No title set'}</div>
                  {(statusEmoji || statusText) && (
                    <div className="mt-1 text-[12px]" style={{ color: 'var(--foreground-secondary)' }}>
                      {statusEmoji} {statusText}
                    </div>
                  )}
                </div>
              </div>
            </div>
          </aside>

          <div className="border-t pt-5 xl:col-span-2" style={{ borderColor: 'var(--border)' }}>
            {error && <div className="mb-3 text-[13px]" style={{ color: 'var(--status-red)' }}>{error}</div>}
            {saveMessage && (
              <div role="status" className="mb-3 flex items-center gap-1.5 text-[13px]" style={{ color: 'var(--status-done-fg)' }}>
                <CheckCircle2 size={14} className="shrink-0" aria-hidden="true" />
                {saveMessage}
              </div>
            )}
            <button type="submit" disabled={saving || readingAvatar || !name.trim()} className="deft-btn deft-btn-primary">
              {saving ? <Loader2 size={15} className="animate-spin" /> : <Save size={15} />}
              Save profile & preferences
            </button>
          </div>
        </form>
        </div>
        <section hidden={section !== 'security'} aria-label="Account security">
            <div className="deft-soft-card p-5">
              <h2 className="mb-3 flex items-center gap-2 deft-section-title">
                <KeyRound size={16} />
                Password
              </h2>
              <form onSubmit={(event) => { event.preventDefault(); handlePasswordChange(); }} className="space-y-3">
                {passwordQuestion}
                {/* Tells a password manager whose password this is. */}
                <input type="text" name="username" autoComplete="username" value={user?.email ?? ''} readOnly hidden />
                <input type="password" autoComplete="current-password" value={currentPassword} onChange={(e) => setCurrentPassword(e.target.value)} placeholder="Current password" className="deft-input w-full" />
                <input type="password" autoComplete="new-password" value={newPassword} onChange={(e) => setNewPassword(e.target.value)} placeholder="New password" className="deft-input w-full" />
                {passwordError && <div className="text-[12px]" style={{ color: 'var(--status-red)' }}>{passwordError}</div>}
                {passwordMessage && <div className="text-[12px]" style={{ color: 'var(--status-green)' }}>{passwordMessage}</div>}
                <button type="submit" disabled={passwordSaving || !currentPassword || newPassword.length < 8} className="deft-btn deft-btn-secondary w-full">
                  {passwordSaving && <Loader2 size={13} className="animate-spin" />}
                  Change password
                </button>
              </form>
            </div>
            {section === 'security' && <TwoStepSettings onEnrolled={() => setEnrolments((count) => count + 1)} />}
            {section === 'security' && <SignIns key={enrolments} onOpenNotifications={openNotifications} />}
        </section>
      </div>
    </div>
  );
}
