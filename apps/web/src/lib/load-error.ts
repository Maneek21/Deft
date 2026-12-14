/** A read the server refused. What the page says about it is the page's: the server's words are for developers. */
export class LoadError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.name = 'LoadError';
    this.status = status;
  }
}

/** This person may not read it. Trying again does not help, and what was read before is no longer theirs to see. */
export const isNoAccess = (error: unknown): boolean => error instanceof LoadError && error.status === 403;
