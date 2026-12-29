/**
 * What a reader knows about a log whose older events lost their content.
 * @module @deepseek-ai/dsh-session/reduction
 */

import type { SessionEvent, SessionLogOffset, SessionSeqCursor } from './types.ts'

/**
 * Facts that accompany a reduced log: a copy of a stored log in which events
 * below {@link historyStart} keep their seq, type, time, and structure but may
 * have lost their content. Such a copy passes the same validation as the
 * stored log and folds to the same surface. The stored log stays complete.
 */
export interface SessionLogReduction {
  /** Seq from which every event is complete; readers do not offer older events as history. */
  readonly historyStart: SessionLogOffset
  /** States folded over the complete log, by state key, for folds that need removed content. */
  readonly states: Readonly<Record<string, {
    /** The definition's `stateVersion` when the state was taken. */
    readonly ver: number
    /** Seq of the last event folded into the state; at least the one before {@link historyStart}. */
    readonly seq: SessionSeqCursor
    readonly val: unknown
  }>>
  /** Keys of unversioned states that fold to the same value over the reduced events. */
  readonly foldableStates: readonly string[]
}

/** A {@link SessionLogReduction} together with access to the complete stored events. */
export interface SessionHistoryReduction extends SessionLogReduction {
  /**
   * Visit the complete stored events below `historyStart` synchronously, for
   * states that need their content and have no usable value in `states`.
   * Events are decoded one at a time and not kept; the event loop is blocked
   * until the last one was visited.
   * @param visit - receives the deeply frozen events from seq 0 on.
   * @throws when storage cannot be read.
   */
  visitCompleteHistory(visit: (event: SessionEvent) => void): void
  /**
   * Read complete stored events below `historyStart`, dividing the work so that the event loop stays responsive.
   * Storage is decoded from seq 0 up to the end of the range.
   * @param fromSeq - inclusive start.
   * @param toSeqExclusive - exclusive end, at most `historyStart`.
   * @param signal - optional cancellation.
   * @returns the deeply frozen events, read from temporary pages when they are used if they are large.
   * @throws when storage cannot supply every event of the range.
   */
  readCompleteHistory(fromSeq: SessionLogOffset, toSeqExclusive: SessionLogOffset, signal?: AbortSignal): Promise<readonly SessionEvent[]>
}
