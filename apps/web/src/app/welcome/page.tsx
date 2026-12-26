'use client';

import { useState, useEffect, useRef } from 'react';
import { useRouter } from 'next/navigation';
import { useAuth } from '@/lib/auth-context';
import { api } from '@/lib/api';
import { createNativeCreateIntent } from '@/lib/native-create-intent';
import { Logo } from '@/components/brand/logo';
import { AuthAlert, AuthCard, AuthScreen } from '@/components/auth-screen';
import { PersonAvatar } from '@/components/person-avatar';
import { TimeZonePicker } from '@/components/time-zone-picker';
import { browserZone } from '@/lib/time-zones';
import { MessageSquare, ListChecks, Users, ArrowRight, Check } from 'lucide-react';

type StepKey = 'welcome' | 'profile' | 'tour' | 'agent' | 'first_message';

const STEP_ORDER: StepKey[] = ['welcome', 'profile', 'tour', 'agent', 'first_message'];

export default function WelcomePage() {
  const { user, org, refreshUser } = useAuth();
  const router = useRouter();
  const [stepIdx, setStepIdx] = useState(0);
  const [name, setName] = useState(user?.name ?? '');
  const [timezone, setTimezone] = useState((user as { timezone?: string | null } | null)?.timezone ?? '');
  const [savingProfile, setSavingProfile] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [firstMessage, setFirstMessage] = useState('Hi team — happy to be here!');
  const [posting, setPosting] = useState(false);
  const [postError, setPostError] = useState<string | null>(null);
  // One Idempotency-Key per hello, kept across retries, as in the chat composer:
  // a retry after a lost answer cannot post the hello twice.
  const helloIntent = useRef<ReturnType<typeof createNativeCreateIntent> | null>(null);

  // Redirect to login if no auth, dashboard if already done
  useEffect(() => {
    if (!user) return;
    if (!name) setName(user.name);
    api.get('/api/auth/onboarding').then(async (r) => {
      if (!r.ok) return;
      const state = await r.json();
      if (state?.completed) router.replace('/dashboard');
    });
  }, [user, router]); // eslint-disable-line react-hooks/exhaustive-deps

  // A guest starts in no space, #general included, so there is nowhere to say hello.
  const steps = user?.role === 'guest' ? STEP_ORDER.filter((key) => key !== 'first_message') : STEP_ORDER;
  const step = steps[stepIdx]!;

  const advance = () => {
    if (stepIdx < steps.length - 1) setStepIdx(stepIdx + 1);
    else void finish();
  };

  const finish = async () => {
    await api.patch('/api/auth/onboarding', { completed: true }).catch(() => {});
    router.push('/dashboard');
  };

  const skip = async () => {
    await api.patch('/api/auth/onboarding', { completed: true }).catch(() => {});
    router.push('/dashboard');
  };

  const saveProfile = async () => {
    setSavingProfile(true);
    setError(null);
    const saved = await api.patch('/api/auth/me', { name, timezone: timezone || browserZone() }).catch(() => null);
    if (!saved?.ok) {
      setSavingProfile(false);
      setError(`Your name and time zone were not saved. ${saved?.status === 400 ? 'Check them and try again' : 'Try again'}, or continue without saving.`);
      return;
    }
    await api.patch('/api/auth/onboarding', { profile_set: true }).catch(() => {});
    await refreshUser().catch(() => {});
    setSavingProfile(false);
    advance();
  };

  const postFirstMessage = async () => {
    if (!firstMessage.trim()) {
      advance();
      return;
    }
    setPosting(true);
    setPostError(null);
    let failure: string | null = "Your hello wasn't posted. Try again, or skip and say hello in #general later.";
    try {
      const spacesRes = await api.get('/api/spaces');
      if (spacesRes.ok) {
        const spaces: { id: string; is_default: boolean; name: string }[] = await spacesRes.json();
        // Only #general: never another space the person happens to be in.
        const target = spaces.find((s) => s.is_default) ?? spaces.find((s) => s.name === 'general');
        if (!target) {
          failure = "There's no #general to post in. Skip, and say hello in a space later.";
        } else {
          const body = { content: firstMessage };
          helloIntent.current ??= createNativeCreateIntent('welcome-hello');
          const key = await helloIntent.current.keyFor({ space_id: target.id, ...body });
          const res = await api.post(`/api/messages/${encodeURIComponent(target.id)}`, body, { headers: { 'Idempotency-Key': key } });
          if (res.ok) {
            helloIntent.current.acknowledgeSuccess(key);
            failure = null;
          }
        }
      }
    } catch {
      // No answer: the message above, and a retry reuses the key.
    }
    if (failure) {
      setPosting(false);
      setPostError(failure);
      return;
    }
    // Posted: the button stays disabled until onboarding is finished.
    await api.patch('/api/auth/onboarding', { first_message_sent: true }).catch(() => {});
    await finish();
  };

  if (!user) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-[var(--surface-lowest)]">
        <Logo variant="icon" className="h-9 w-auto" />
      </div>
    );
  }

  const orgName = org?.name ?? 'your workspace';

  return (
    <AuthScreen width="lg">
      {/* Progress dots */}
      <div className="flex items-center gap-2">
        {steps.map((_, i) => (
          <div
            key={i}
            className={`h-1.5 rounded-full transition-all ${i === stepIdx ? 'w-6' : 'w-2'} ${i <= stepIdx ? 'bg-[var(--primary-container)]' : 'bg-[var(--outline-variant)]'}`}
          />
        ))}
      </div>

      <AuthCard>
        {step === 'welcome' && (
          <>
            <div className="flex flex-col gap-3">
              <h1 className="deft-page-title text-[var(--on-surface)] [overflow-wrap:anywhere]">
                Welcome to {orgName}, {user.name.split(' ')[0]}
              </h1>
              <p className="text-[14px] leading-relaxed text-[var(--on-surface-variant)]">
                Deft is the team workspace where chat, tasks, and your AI agent live in one place. We'll walk you through it in under a minute.
              </p>
            </div>
            <FeatureRow icon={<MessageSquare size={16} />} title="Talk in spaces" body="Team channels and DMs. Your team is here." />
            <FeatureRow icon={<ListChecks size={16} />} title="Track tasks" body="Kanban, list, calendar — pick the view, the data follows." />
            <FeatureRow mark={<PersonAvatar isDefty name="Defty" size={32} />} title="Defty, your built-in agent" body="Mention @defty anywhere to ask questions or kick off work." />
            <button onClick={advance} className="deft-btn deft-btn-primary mt-2 self-end">
              Let's go <ArrowRight size={14} />
            </button>
          </>
        )}

        {step === 'profile' && (
          <>
            <div className="flex flex-col gap-1.5">
              <h2 className="deft-page-title text-[var(--on-surface)]">Make it yours</h2>
              <p className="text-[14px] leading-relaxed text-[var(--on-surface-variant)]">
                Confirm your display name and time zone — these show up on messages and tasks.
              </p>
            </div>

            <div className="flex flex-col gap-1.5">
              <label htmlFor="welcome-name" className="deft-label">Display name</label>
              <input id="welcome-name" type="text" value={name} onChange={(e) => setName(e.target.value)}
                className="deft-input" />
            </div>

            <div className="flex flex-col gap-1.5">
              <label htmlFor="welcome-timezone" className="deft-label">Time zone</label>
              <TimeZonePicker id="welcome-timezone" value={timezone || browserZone()} onChange={setTimezone}
                disabled={savingProfile} describedBy="welcome-timezone-note" />
              <p id="welcome-timezone-note" className="text-[12px] text-[var(--on-surface-variant)]">
                We auto-detect this from your browser. Leave it as-is unless it's wrong.
              </p>
            </div>
            {error && <AuthAlert role="alert">{error}</AuthAlert>}

            <StepActions skip={skip}>
              <div className="ml-auto flex flex-wrap justify-end gap-2">
                {error && (
                  <button onClick={advance} disabled={savingProfile} className="deft-btn deft-btn-secondary">
                    Continue without saving
                  </button>
                )}
                <button onClick={saveProfile} disabled={savingProfile} aria-busy={savingProfile}
                  className="deft-btn deft-btn-primary">
                  {savingProfile ? 'Saving…' : <>Save and continue <ArrowRight size={14} /></>}
                </button>
              </div>
            </StepActions>
          </>
        )}

        {step === 'tour' && (
          <>
            <div className="flex flex-col gap-1.5">
              <h2 className="deft-page-title text-[var(--on-surface)]">How Deft is laid out</h2>
              <p className="text-[14px] leading-relaxed text-[var(--on-surface-variant)]">
                Three surfaces and one sidebar. The sidebar is where you live; everything else opens from there.
              </p>
            </div>
            <FeatureRow icon={<MessageSquare size={16} />} title="Chat" body="Public spaces, private spaces, and DMs. Threads keep the noise low." />
            <FeatureRow icon={<ListChecks size={16} />} title="Tasks" body="Every project has a board. Tasks can be created from chat with @defty create task." />
            <FeatureRow icon={<Users size={16} />} title="Knowledge" body="A wiki, decisions log, and notes. Defty pulls from these to answer questions." />
            <p className="text-[13px] leading-relaxed text-[var(--on-surface-variant)]">
              Use <kbd className="deft-key rounded-sm bg-[var(--surface-container-high)] px-1.5 py-0.5">Cmd/Ctrl + K</kbd> to jump anywhere.
            </p>
            <StepActions skip={skip}>
              <button onClick={advance} className="deft-btn deft-btn-primary ml-auto">
                Continue <ArrowRight size={14} />
              </button>
            </StepActions>
          </>
        )}

        {step === 'agent' && (
          <>
            <div className="flex flex-col gap-1.5">
              <h2 className="deft-page-title text-[var(--on-surface)]">Meet Defty</h2>
              <p className="text-[14px] leading-relaxed text-[var(--on-surface-variant)]">
                Defty is the agent built into your workspace. It reads your team's data directly — chat, tasks, decisions, the wiki — and can take action on your behalf.
              </p>
            </div>
            <div className="rounded-lg border border-[var(--ghost-border)] bg-[var(--surface-container-low)] p-4">
              <p className="mb-2 text-[13px] font-semibold text-[var(--on-surface)]">Try Defty by:</p>
              <ul className="space-y-1.5 text-[13px] leading-relaxed text-[var(--on-surface-variant)]">
                <li>• Mentioning <code className="text-[var(--on-surface)]">@defty</code> in any space</li>
                <li>• Asking it to summarize a thread or draft a task</li>
                <li>• Letting it nudge stalled tasks for you</li>
              </ul>
            </div>
            <p className="text-[12px] leading-relaxed text-[var(--on-surface-variant)]">
              Defty's autonomy level is set per workspace by your admin — by default it asks before doing anything outside chat.
            </p>
            <StepActions skip={skip}>
              <button
                onClick={() => { api.patch('/api/auth/onboarding', { agent_tried: true }).catch(() => {}); advance(); }}
                className="deft-btn deft-btn-primary ml-auto">
                Got it <ArrowRight size={14} />
              </button>
            </StepActions>
          </>
        )}

        {step === 'first_message' && (
          <>
            <div className="flex flex-col gap-1.5">
              <h2 id="welcome-first-message" className="deft-page-title text-[var(--on-surface)]">Say hello in #general</h2>
              <p className="text-[14px] leading-relaxed text-[var(--on-surface-variant)]">
                Post a quick intro so your team knows you're here. You can always edit or delete it later.
              </p>
            </div>
            <textarea
              aria-labelledby="welcome-first-message"
              value={firstMessage}
              onChange={(e) => setFirstMessage(e.target.value)}
              rows={3}
              className="deft-input resize-none"
              placeholder="Hi team — excited to be here!"
            />
            {postError && <AuthAlert role="alert">{postError}</AuthAlert>}
            <StepActions skip={finish} skipLabel="Skip — finish onboarding" short>
              <button onClick={postFirstMessage} disabled={posting} aria-busy={posting} className="deft-btn deft-btn-primary ml-auto">
                {posting ? 'Posting…' : <>Post and finish <Check size={14} /></>}
              </button>
            </StepActions>
          </>
        )}
      </AuthCard>
    </AuthScreen>
  );
}

/** The quiet way out on the left, what the step does on the right; they wrap on a narrow phone. */
function StepActions({ skip, skipLabel = 'Skip onboarding', short = false, children }: { skip: () => void; skipLabel?: string; short?: boolean; children: React.ReactNode }) {
  return (
    <div className="mt-2 flex flex-wrap items-center justify-between gap-2">
      <button onClick={skip} aria-label={skipLabel} className="deft-btn deft-btn-ghost -ml-4">
        {/* On a phone a long way out would push the step's button onto its own line. */}
        {short ? <><span className="sm:hidden">Skip</span><span className="max-sm:hidden">{skipLabel}</span></> : skipLabel}
      </button>
      {children}
    </div>
  );
}

/** One thing Deft does: an icon in a well, or a mark of its own such as Defty's square. */
function FeatureRow({ icon, mark, title, body }: { icon?: React.ReactNode; mark?: React.ReactNode; title: string; body: string }) {
  return (
    <div className="flex items-start gap-3">
      {mark ?? (
        <div className="flex h-8 w-8 flex-shrink-0 items-center justify-center rounded-lg bg-[var(--surface-container-low)] text-[var(--primary)]">
          {icon}
        </div>
      )}
      <div className="flex-1">
        <p className="text-[14px] font-semibold leading-tight text-[var(--on-surface)]">{title}</p>
        <p className="mt-0.5 text-[13px] leading-relaxed text-[var(--on-surface-variant)]">{body}</p>
      </div>
    </div>
  );
}
