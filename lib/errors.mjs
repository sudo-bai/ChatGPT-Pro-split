// Only these messages, never raw upstream errors, are returned to API clients.
export class SplitError extends Error {
  constructor(code, message, status = 503, retry = 0) {
    super(message)
    this.code = code
    this.status = status
    this.retry = retry
  }
}
