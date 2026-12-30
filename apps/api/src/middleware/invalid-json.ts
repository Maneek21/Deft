import type { MiddlewareHandler } from 'hono';

export const invalidJson: MiddlewareHandler = async (c, next) => {
  if (c.req.path.startsWith('/api/mcp/')) return next();

  const getResponse = () => c.json({ error: 'The request has no readable content.', code: 'VALIDATION_ERROR' }, 400);
  let unreadable = false;
  const json = c.req.json.bind(c.req);
  c.req.json = <T>() => {
    let recovered = false;
    const read = json<T>().catch((error: unknown) => {
      if (error instanceof SyntaxError) {
        Object.assign(error, { getResponse });
        if (!recovered) unreadable = true;
      }
      throw error;
    });

    // A direct .catch supplies a fallback for this read. Plain await leaves
    // the error to the route's general handler or Hono's getResponse path.
    const recover = read.catch.bind(read);
    read.catch = onRejected => {
      if (onRejected) recovered = true;
      return recover(onRejected);
    };
    return read;
  };

  await next();
  if (unreadable && c.res.status === 500) c.res = getResponse();
};
