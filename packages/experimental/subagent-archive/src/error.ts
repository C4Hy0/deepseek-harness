/** Expected failures of archiving, for the browser, for tools, and for other Host callers. */
import { HarnessError } from '@deepseek-ai/dsh-error'

/** Failures callers distinguish without parsing a message. */
export type SubagentArchiveErrorCode =
  /** The parent's catalog holds no such subagent. */
  | 'SUBAGENT_NOT_FOUND'
  /** The subagent, or one it created, is still active. */
  | 'SUBAGENT_ACTIVE'
  /** The Session that created the subagent is not live, so its log cannot receive the record. */
  | 'SUBAGENT_CREATOR_INACTIVE'
  /** The calling agent did not create the subagent, directly or through its own subagents. */
  | 'SUBAGENT_NOT_OWNED'

/** An archive or restore operation that changed nothing. */
export class SubagentArchiveError extends HarnessError {
  override readonly code: SubagentArchiveErrorCode

  /**
   * @param message - reason and next step for the caller.
   * @param code - failure class.
   * @param options - original cause.
   */
  constructor(message: string, code: SubagentArchiveErrorCode, options?: ErrorOptions) {
    super(message, code, options)
    this.name = 'SubagentArchiveError'
    this.code = code
  }
}
