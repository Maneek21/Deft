'use client';

// "Send to a web address" of a task rule: what is sent, the signing secret
// shown once, and for each rule its last sends, a test, a new secret and why
// it stopped. Owners and admins only (the API refuses everyone else).
import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { ChevronDown, ChevronRight, KeyRound, Loader2, Send } from 'lucide-react';
import { api } from '@/lib/api';
import { bringIntoView, read, send } from '@/lib/settings-request';
import { sendResultText, stoppedText, webAddressHost, type TaskRule, type WebSend } from '@/lib/task-rules';
import { formatDateTime } from '@/lib/time';
import ConfirmDialog from '@/components/confirm-dialog';
import { Callout } from '@/components/controls/callout';
import { CopyOnce } from '@/components/copy-once';
import { LoadFailed } from '@/components/load-failed';
import { useToast } from '@/components/toast';

/** What a rule sends, for whoever sets up the other side. */
export function WhatIsSent() {
  const [open, setOpen] = useState(false);
  const [example, setExample] = useState<string | null>(null);
  const [failed, setFailed] = useState<{ refused: boolean } | null>(null);
  const id = useId();
  const load = useCallback(async () => {
    setFailed(null);
    const answer = await read<object>(api.get('/api/workflows/web-address-example'));
    if (answer.ok) setExample(JSON.stringify(answer.data, null, 2));
    else setFailed({ refused: answer.refused });
  }, []);
  const toggle = () => {
    setOpen(!open);
    if (!open && !example) void load();
  };
  return (
    <div className="mt-2">
      <button type="button" onClick={toggle} aria-expanded={open} aria-controls={id} className="deft-btn deft-btn-ghost">
        {open ? <ChevronDown size={14} /> : <ChevronRight size={14} />} What is sent
      </button>
      <div id={id} hidden={!open} className="mt-2 space-y-2 text-[12px] leading-relaxed text-[var(--on-surface-variant)]">
        <p>One message for each task, without its description, comments, files or anyone’s email address:</p>
        {example ? (
          <pre tabIndex={0} aria-label="Example message" className="max-h-96 overflow-auto rounded-lg border border-[var(--ghost-border)] bg-[var(--surface-container-low)] p-3 text-[11px] text-[var(--on-surface)]">{example}</pre>
        ) : failed ? (
          <LoadFailed what="the example" refused={failed.refused} onRetry={() => void load()} />
        ) : (
          <p role="status">Loading...</p>
        )}
        <p>
          The <code>id</code> is the same when a message is sent again. To check that it comes from Deft, compute HMAC-SHA256 with the signing secret
          over the header <code>x-deft-webhook-timestamp</code>, a dot and the message as it arrived, and compare it with <code>x-deft-webhook-signature</code>.
        </p>
        <p>Answer with a 2xx status within 10 seconds. After no answer, a 429 or a 5xx, Deft tries again, five times in about an hour.</p>
      </div>
    </div>
  );
}

/** The signing secret, right after it was made. It can't be shown again. */
export function WebAddressSecret({ ruleName, secret, onDone }: { ruleName: string; secret: string; onDone: () => void }) {
  return (
    <section ref={bringIntoView} aria-label={`Signing secret for ${ruleName}`} className="deft-soft-card mb-6 p-4">
      <CopyOnce label={`Signing secret for “${ruleName}”`} value={secret}
        helpText="Shown only now. Keep it where the messages arrive, to check that they come from Deft." />
      <div className="flex justify-end">
        <button type="button" onClick={onDone} className="deft-btn deft-btn-secondary">I have saved it</button>
      </div>
    </section>
  );
}

/** How long the page waits for a test's result. */
const TEST_WAIT_MS = 20_000;
const TEST_LOOK_MS = 1_000;

export function RuleWebAddress({ rule, onSecret, onChanged }: { rule: TaskRule; onSecret: (secret: string) => void; onChanged: () => void }) {
  const address = rule.web_address!;
  const host = webAddressHost(address.url);
  const toast = useToast();
  const listId = useId();
  const [open, setOpen] = useState(false);
  const [sends, setSends] = useState<WebSend[] | null>(null);
  const [failed, setFailed] = useState<{ refused: boolean } | null>(null);
  const [busy, setBusy] = useState<'test' | 'secret' | 'resume' | null>(null);
  const [askSecret, setAskSecret] = useState(false);
  const here = useRef(true);
  useEffect(() => { here.current = true; return () => { here.current = false; }; }, []);

  const load = useCallback(async () => {
    const answer = await read<{ sends: WebSend[] }>(api.get(`/api/workflows/${rule.id}/sends`));
    if (!here.current) return null;
    setFailed(answer.ok ? null : { refused: answer.refused });
    if (!answer.ok) return null;
    setSends(answer.data.sends);
    return answer.data.sends;
  }, [rule.id]);

  const toggle = () => {
    setOpen(!open);
    if (!open) void load();
  };

  const test = async () => {
    setBusy('test');
    const asked = await read<{ id: string }>(api.post(`/api/workflows/${rule.id}/web-address/test`, {}));
    if (!asked.ok) toast({ message: `Could not send a test. ${asked.reason}`, tone: 'error' });
    else {
      setOpen(true);
      const until = Date.now() + TEST_WAIT_MS;
      for (;;) {
        const sent = (await load())?.find((one) => one.id === asked.data.id);
        if (!here.current) return;
        if (sent && sent.status !== 'waiting') {
          toast(sent.status === 'sent' ? { message: `The test reached ${host}.`, tone: 'info' }
            : { message: `The test did not reach ${host}: ${sendResultText(sent)}.`, tone: 'error' });
          break;
        }
        if (Date.now() > until) {
          toast({ message: 'The test is still on its way. Its result will be in the list.', tone: 'info' });
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, TEST_LOOK_MS));
      }
    }
    if (here.current) setBusy(null);
  };

  const renew = async () => {
    setAskSecret(false);
    setBusy('secret');
    const made = await read<{ web_address_secret: string }>(api.post(`/api/workflows/${rule.id}/web-address/secret`, {}));
    if (!here.current) return;
    setBusy(null);
    if (made.ok) onSecret(made.data.web_address_secret);
    else toast({ message: `Could not make a new secret. ${made.reason}`, tone: 'error' });
  };

  const resume = async () => {
    setBusy('resume');
    const done = await send(api.patch(`/api/workflows/${rule.id}`, { web_address_resume: true }));
    if (!here.current) return;
    setBusy(null);
    if (done.ok) onChanged();
    else toast({ message: `Could not turn sending on. ${done.reason}`, tone: 'error' });
  };

  return (
    <div className="mt-3 border-t border-[var(--ghost-border)] pt-3">
      {address.stopped && (
        <div className="mb-3">
          <Callout tone="warn">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="min-w-0 flex-1 basis-56">{stoppedText(address)}</span>
              <button type="button" onClick={() => void resume()} disabled={busy !== null} className="deft-btn deft-btn-secondary">Turn sending on</button>
            </div>
          </Callout>
        </div>
      )}
      <div className="flex flex-wrap items-center gap-2">
        <button type="button" onClick={toggle} aria-expanded={open} aria-controls={listId} className="deft-btn deft-btn-ghost">
          {open ? <ChevronDown size={14} /> : <ChevronRight size={14} />} Last sends
        </button>
        <button type="button" onClick={() => void test()} disabled={busy !== null} className="deft-btn deft-btn-ghost">
          {busy === 'test' ? <Loader2 size={14} className="animate-spin" /> : <Send size={14} />} Send a test
        </button>
        <button type="button" onClick={() => setAskSecret(true)} disabled={busy !== null} className="deft-btn deft-btn-ghost">
          <KeyRound size={14} /> New secret
        </button>
      </div>
      <div id={listId} hidden={!open} className="mt-2">
        {failed ? (
          <LoadFailed what="the last sends" refused={failed.refused} onRetry={() => void load()} />
        ) : sends === null ? (
          <p role="status" className="px-1 text-[12px] text-[var(--on-surface-variant)]">Loading...</p>
        ) : sends.length === 0 ? (
          <p className="px-1 text-[12px] text-[var(--on-surface-variant)]">Nothing has been sent yet.</p>
        ) : (
          <ul aria-label={`Last sends of ${rule.name}`} className="divide-y divide-[var(--ghost-border)]">
            {sends.map((one) => (
              <li key={one.id} className="flex flex-wrap items-baseline gap-x-3 gap-y-0.5 px-1 py-2 text-[12px]">
                <time dateTime={one.time} className="shrink-0 text-[var(--on-surface-variant)] sm:w-40">{formatDateTime(one.time)}</time>
                <span className="min-w-0 flex-1 basis-40 text-[var(--on-surface)] [overflow-wrap:anywhere]">
                  {one.task ? `${one.task.key} ${one.task.title}` : one.kind === 'test' ? 'Test' : 'A task you can’t open'}
                </span>
                <span className={`[overflow-wrap:anywhere] ${one.status === 'failed' ? 'text-[var(--error)]' : 'text-[var(--on-surface-variant)]'}`}>{sendResultText(one)}</span>
              </li>
            ))}
          </ul>
        )}
      </div>
      {askSecret && (
        <ConfirmDialog
          title="Make a new signing secret?"
          message={`Messages of “${rule.name}” are signed with the new secret from now on. Change it at ${host} too.`}
          confirmLabel="Make a new secret"
          onCancel={() => setAskSecret(false)}
          onConfirm={() => void renew()}
        />
      )}
    </div>
  );
}
