/**
 * A failure that belongs to normal use, such as a node that is offline. Whoever made the
 * request sees its message. For any other error they only get a request ID, because its
 * text could contain something private.
 */
export class ExpectedError extends Error {
  /**
   * @param statusCode For the response. 502 means that an agent, a node or another program
   * failed, and 503 that it is offline and trying again later can help.
   */
  constructor(message: string, readonly statusCode: number) {
    super(message);
    this.name = new.target.name;
  }
}

export function notFound(what: string, id: string): ExpectedError {
  return new ExpectedError(`${what} not found: ${id}`, 404);
}
