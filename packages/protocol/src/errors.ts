/**
 * Error vocabulary shared by every Trident package.
 *
 * @module @trident/protocol/errors
 */

/** Stable, machine-readable failure classes. Never remove a member. */
export type TridentErrorCode =
  | 'agent_unavailable'
  | 'session_not_found'
  | 'session_busy'
  | 'bad_request'
  | 'adapter_failed'
  | 'not_supported'
  | 'timeout'
  | 'cancelled'
  | 'internal'
  /** The caller's place in the org chart does not allow this. */
  | 'forbidden'
  | 'task_not_found'
  /** The task is not in a state that allows this action. */
  | 'invalid_transition'
  /** The project's working tree cannot take the change, e.g. a patch that no longer applies. */
  | 'conflict'
  /** A member's budget for the day is spent. */
  | 'budget_exhausted'

/** HTTP status each error code maps to at the REST boundary. */
export const ERROR_HTTP_STATUS: Record<TridentErrorCode, number> = {
  agent_unavailable: 503,
  session_not_found: 404,
  session_busy: 409,
  bad_request: 400,
  adapter_failed: 502,
  not_supported: 501,
  timeout: 504,
  cancelled: 499,
  internal: 500,
  forbidden: 403,
  task_not_found: 404,
  invalid_transition: 409,
  conflict: 409,
  budget_exhausted: 429,
}

/** The only error type Trident throws across a package boundary. */
export class TridentError extends Error {
  override readonly name = 'TridentError'

  constructor(
    readonly code: TridentErrorCode,
    message: string,
    readonly detail?: unknown,
  ) {
    super(message)
  }

  /** Wire form used by the REST layer and the MCP layer alike. */
  toJSON(): { error: { code: TridentErrorCode; message: string; detail?: unknown } } {
    return { error: { code: this.code, message: this.message, detail: this.detail } }
  }

  /** Coerce anything thrown into a TridentError without losing the original. */
  static from(err: unknown, fallback: TridentErrorCode = 'internal'): TridentError {
    if (err instanceof TridentError) return err
    if (err instanceof Error) return new TridentError(fallback, err.message, { stack: err.stack })
    return new TridentError(fallback, String(err))
  }
}
