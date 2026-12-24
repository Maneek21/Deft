import { useCallback, useEffect, useRef, useState } from 'react';
import { createNativeCreateIntent } from './native-create-intent';
import { applyTemplate, type Applied, type TaskTemplate } from './task-templates';

/**
 * Applies a template once, however often the button is pressed: a second
 * press while it runs does nothing, and a try after a lost answer carries the
 * same key, so the server gives back the tasks it already made.
 */
export function useApplyTemplate() {
  const [applying, setApplying] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const running = useRef(false);
  const intent = useRef(createNativeCreateIntent('apply-template'));
  useEffect(() => () => { if (!running.current) intent.current.cancel(); }, []);

  const apply = useCallback(async (projectId: string, template: TaskTemplate, start: string): Promise<Applied | null> => {
    if (running.current) return null;
    running.current = true;
    setApplying(true);
    setError(null);
    try {
      const body = { template_id: template.id, start_date: start };
      const key = await intent.current.keyFor({ project_id: projectId, ...body });
      const answer = await applyTemplate(projectId, body, key);
      if (!answer.ok) { setError(answer.reason); return null; }
      intent.current.acknowledgeSuccess(key);
      return answer.data;
    } catch (err) {
      setError(err instanceof Error ? err.message : 'The template could not be applied. Try again.');
      return null;
    } finally {
      running.current = false;
      setApplying(false);
    }
  }, []);
  return { apply, applying, error, clearError: useCallback(() => setError(null), []) };
}
