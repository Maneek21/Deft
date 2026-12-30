import type { MiddlewareHandler } from 'hono';

export const invalidJson: MiddlewareHandler = async (c, next) => {
  if (c.req.path.startsWith('/api/mcp/')) return next();

  let unreadable = false;
  const json = c.req.json.bind(c.req);
  c.req.json = async <T>() => {
    try {
      return await json<T>();
    } catch (error) {
      if (error instanceof SyntaxError) unreadable = true;
      throw error;
    }
  };

  // Let routes recover or return their own errors before checking the final response.
  await next();
  if (unreadable && c.res.status === 500) {
    c.res = c.json({ error: 'The request has no readable content.', code: 'VALIDATION_ERROR' }, 400);
  }
};
