/**
 * The Profile settings form: what the account holds, as the form shows it, and
 * which fields the person changed. A save sends only those, so what was set
 * meanwhile in another window, or elsewhere in this one, stays.
 */
export type NotificationChannels = {
  chat: boolean;
  tasks: boolean;
  approvals: boolean;
  calendar: boolean;
  agents: boolean;
};

export type ProfileForm = {
  name: string;
  title: string;
  avatarUrl: string;
  timezone: string;
  profileSummary: string;
  expertiseTags: string;
  notificationKeywords: string;
  notificationChannels: NotificationChannels;
  showReadReceipts: boolean;
  statusEmoji: string;
  statusText: string;
};

export const EMPTY_PROFILE: ProfileForm = {
  name: '', title: '', avatarUrl: '', timezone: 'UTC', profileSummary: '', expertiseTags: '', notificationKeywords: '',
  notificationChannels: { chat: true, tasks: true, approvals: true, calendar: true, agents: true },
  showReadReceipts: true, statusEmoji: '', statusText: '',
};

type Account = {
  name?: string | null;
  title?: string | null;
  avatar_url?: string | null;
  timezone?: string | null;
  profile_summary?: string | null;
  expertise_tags?: string[] | null;
  notification_keywords?: string[] | null;
  notification_preferences?: { keywords?: string[]; channels?: Partial<NotificationChannels> } | null;
  show_read_receipts: boolean;
  status_emoji?: string | null;
  status_text?: string | null;
  status_expires_at?: string | null;
};

export function profileOf(account: Account): ProfileForm {
  const statusOver = !!account.status_expires_at && new Date(account.status_expires_at).getTime() <= Date.now();
  return {
    name: account.name ?? '',
    title: account.title ?? '',
    avatarUrl: account.avatar_url ?? '',
    timezone: account.timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone ?? 'UTC',
    profileSummary: account.profile_summary ?? '',
    expertiseTags: (account.expertise_tags ?? []).join(', '),
    notificationKeywords: (account.notification_preferences?.keywords ?? account.notification_keywords ?? []).join(', '),
    notificationChannels: { ...EMPTY_PROFILE.notificationChannels, ...account.notification_preferences?.channels },
    showReadReceipts: account.show_read_receipts,
    statusEmoji: statusOver ? '' : account.status_emoji ?? '',
    statusText: statusOver ? '' : account.status_text ?? '',
  };
}

function splitList(value: string): string[] {
  return Array.from(new Set(value.split(',').map((item) => item.trim()).filter(Boolean)));
}

function changedChannels(form: ProfileForm, saved: ProfileForm): Partial<NotificationChannels> | null {
  const changed = Object.entries(form.notificationChannels)
    .filter(([key, on]) => saved.notificationChannels[key as keyof NotificationChannels] !== on);
  return changed.length ? Object.fromEntries(changed) : null;
}

const LISTS: ReadonlySet<keyof ProfileForm> = new Set(['expertiseTags', 'notificationKeywords']);

function changed(key: Exclude<keyof ProfileForm, 'notificationChannels'>, form: ProfileForm, saved: ProfileForm): boolean {
  if (LISTS.has(key)) return splitList(form[key] as string).join() !== splitList(saved[key] as string).join();
  const plain = (value: string | boolean) => (typeof value === 'string' ? value.trim() : value);
  return plain(form[key]) !== plain(saved[key]);
}

/** The body for PATCH /api/auth/me, or null when nothing of it changed. */
export function changedProfile(form: ProfileForm, saved: ProfileForm): Record<string, unknown> | null {
  const channels = changedChannels(form, saved);
  const body = {
    ...(changed('name', form, saved) && { name: form.name }),
    ...(changed('title', form, saved) && { title: form.title || null }),
    ...(changed('avatarUrl', form, saved) && { avatar_url: form.avatarUrl || null }),
    ...(changed('timezone', form, saved) && { timezone: form.timezone }),
    ...(changed('profileSummary', form, saved) && { profile_summary: form.profileSummary || null }),
    ...(changed('expertiseTags', form, saved) && { expertise_tags: splitList(form.expertiseTags) }),
    ...(changed('notificationKeywords', form, saved) && { notification_keywords: splitList(form.notificationKeywords) }),
    ...(channels && { notification_preferences: { channels } }),
    ...(changed('showReadReceipts', form, saved) && { show_read_receipts: form.showReadReceipts }),
  };
  return Object.keys(body).length ? body : null;
}

const statusTouched = (form: ProfileForm, saved: ProfileForm) => changed('statusEmoji', form, saved) || changed('statusText', form, saved);

/** The body for PATCH /api/users/status, or null when the status was not touched: all of it as the form shows it, with no end time. */
export function changedStatus(form: ProfileForm, saved: ProfileForm): { emoji: string | null; text: string | null; expires_at: null } | null {
  if (!statusTouched(form, saved)) return null;
  return { emoji: form.statusEmoji.trim() || null, text: form.statusText.trim() || null, expires_at: null };
}

/** The form after the account changed from `saved` to `account`: fields the person has not touched follow it, a status only as a whole. */
export function followAccount(form: ProfileForm, saved: ProfileForm, account: ProfileForm): ProfileForm {
  const next: ProfileForm = { ...form, notificationChannels: { ...form.notificationChannels } };
  const ownStatus = statusTouched(form, saved);
  const follow = <K extends Exclude<keyof ProfileForm, 'notificationChannels'>>(key: K) => {
    if (ownStatus && (key === 'statusEmoji' || key === 'statusText')) return;
    if (!changed(key, form, saved) && changed(key, account, saved)) next[key] = account[key];
  };
  (Object.keys(form) as Array<keyof ProfileForm>).forEach((key) => { if (key !== 'notificationChannels') follow(key); });
  for (const key of Object.keys(form.notificationChannels) as Array<keyof NotificationChannels>) {
    if (form.notificationChannels[key] === saved.notificationChannels[key]) next.notificationChannels[key] = account.notificationChannels[key];
  }
  return next;
}
