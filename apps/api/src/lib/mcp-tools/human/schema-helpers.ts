export const personalMentionGuidance = 'Search one person, agent, task, wiki page or document at a time. Tasks require read:tasks and wiki pages require read:wiki in addition to read:workspace. Confirm the match, insert the exact returned token unchanged in supported content, then verify the saved mention against the returned ref. A display name alone does not tag anyone.';

export const personalMentionQuery = 'One person or agent name, task key or title, wiki title or document title. Search each target separately. An empty query returns a limited selection.';

export const personalRetryKey = 'Use a new key for each intent. Reuse it only when retrying that same write.';

export const personalDueDateGuidance = 'Use task_bulk_update with task_ids: [task_id] and updates.due_date to set a date or clear it with null.';

export const read = (name: string, title: string, description: string, properties: Record<string, unknown> = {}, required?: string[]) => ({
  name, title, description, annotations: { readOnlyHint: true },
  inputSchema: { type: 'object', properties, ...(required ? { required } : {}) },
});

export const write = (name: string, title: string, description: string, properties: Record<string, unknown> = {}, required?: string[]) => ({
  name, title, description: `${description} Reuse idempotency_key when retrying the same intent.`,
  annotations: { readOnlyHint: false, destructiveHint: false },
  inputSchema: { type: 'object', properties: { ...properties, idempotency_key: { type: 'string', description: 'Stable retry key.' } }, ...(required ? { required } : {}) },
});

export const id = (description: string) => ({ type: 'string', description });

export const limit = () => ({ type: 'integer', minimum: 1, maximum: 100 });

export const iso = (description: string) => ({ type: 'string', description });
