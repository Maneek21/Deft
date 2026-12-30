import type { Context, MiddlewareHandler } from 'hono';

const unreadable = new WeakSet<object>();
/** True for the error of a request whose body is empty or is not JSON: no fault of the server (content-free-error-handler.ts). */
export const isUnreadableBody = (error: Error): boolean => unreadable.has(error);
export const unreadableBodyAnswer = (c: Context) => c.json({ error: 'The request has no readable content.', code: 'VALIDATION_ERROR' }, 400);

/**
 * A route that answers an unreadable body with a general 500 of its own answers
 * 400 instead. One that goes on without the body (`c.req.json().catch(...)`),
 * or meets another fault, keeps its answer.
 */
export const invalidJson: MiddlewareHandler = async (c, next) => {
  if (c.req.path.startsWith('/api/mcp/')) return next();

  let failed = false;
  const json = c.req.json.bind(c.req);
  c.req.json = <T>() => {
    let recovered = false;
    const read = json<T>().catch((error: unknown) => {
      if (error instanceof SyntaxError) {
        unreadable.add(error);
        if (!recovered) failed = true;
      }
      throw error;
    });
    // `await` never calls .catch, so whoever does has a fallback for this read.
    const recover = read.catch.bind(read);
    read.catch = (onRejected) => {
      if (onRejected) recovered = true;
      return recover(onRejected);
    };
    return read;
  };

  await next();
  if (failed && !c.error && c.res.status === 500) c.res = unreadableBodyAnswer(c);
};
