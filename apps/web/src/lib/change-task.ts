import { api } from '@/lib/api';
import { isSignedInStill } from './session-writer';
import { sendTaskChange, type TaskChangeAnswer } from './task-change';
import { startTaskChange, thingsOf, type ExpectedValues } from './task-saves';

type Values = Record<string, unknown>;
/** `row`: the task as it was saved. `refusal`: why it was not. Neither: it held this already, or something later counts. */
export type TaskChangeEnd = { row?: Values; refusal?: Extract<TaskChangeAnswer, { ok: false }> };

/**
 * A change of one task's fields on a page that shows the task among other things: in its turn among this person's changes
 * (lib/task-saves.ts), and only in place of what the page knows. `shown`: the values as the person saw them. `ended`
 * hears how it went, also when an older change arrived after it and it is sent once more (`replaces`).
 */
export async function changeShownTask(id: string, change: Values, shown: Values | undefined, ended: (end: TaskChangeEnd) => void, replaces?: ExpectedValues, session = api.getAccessToken()): Promise<void> {
  const again = (values: ExpectedValues) => void changeShownTask(id, change, shown, ended, values, session);
  const own = startTaskChange(id, thingsOf(change), { change, shown, replaces, again });
  const answer = await own.send(async () => {
    if (!isSignedInStill(session)) return undefined;
    return sendTaskChange(() => api.patch(`/api/tasks/${encodeURIComponent(id)}`, { ...change, expected: own.expected(), order: own.order }, { keepalive: true }));
  });
  if (!answer || !isSignedInStill(session)) {
    own.failed(Boolean(answer));
    return;
  }
  if (!answer.ok && !answer.unchanged) {
    const told = own.failed(answer.status === 0 || answer.status >= 500);
    return ended(told && !answer.outdated ? { refusal: answer } : {});
  }
  const row = answer.ok ? answer.data as Values : undefined;
  own.saved({ ...(row ? { row } : { unchanged: true }), fields: Object.fromEntries(Object.entries(change).map(([field, value]) => [field, row && field in row ? row[field] : value])) });
  ended({ row });
}
