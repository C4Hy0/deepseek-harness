/**
 * Optional reduction of stored logs: a plugin removes the content of older
 * events from what handles return. The backend keeps copies in the plugin's
 * directory, so that a later open reads only the rest of a log, and reads
 * large logs from them page by page. Stored logs are never changed.
 * @module @deepseek-ai/dsh-session-persistence/reducer
 */

import type { SessionEvent, SessionHeader, SessionHistoryReduction, SessionId, SessionLogOffset, SessionLogReduction, SessionSeq } from '@deepseek-ai/dsh-session'

/** How much decoded log text the process can hold at the moment. */
export interface SessionLogMemory {
  /** Most text of a log without a copy, or after its copy, that is decoded at once; a larger one goes to pages on disk first. */
  readonly decodeBytes: number
  /** Most text of a copy whose events are all held; a larger one is read page by page. */
  readonly inlineBytes: number
  /** Most text of the pages kept for the next read, for all Sessions together. */
  readonly cacheBytes: number
}

/** What to keep of one log, decided after its last event. */
export interface SessionLogPlan {
  /** Seq from which every event stays complete; 0 keeps the complete log. */
  readonly historyStart: SessionLogOffset
  /** Surface of the complete log, to which the reduced log has to replay. */
  readonly surface: readonly SessionSeq[]
  /**
   * Reduce one event.
   * @param event - complete or already reduced event of the log.
   * @returns a deeply frozen event with the same seq, type, and time, or `event` itself.
   */
  reduce(event: SessionEvent): SessionEvent
  /** @returns a fold that describes the reduced log after it received every reduced event in order. */
  describe(): { add(event: SessionEvent): void; finish(): SessionLogReduction }
}

/** Reads one complete log event by event and keeps none of them. */
export interface SessionLogAnalysis {
  /** @param event - next event, deeply frozen: from seq 0, or after the last event of the copy this analysis continues. */
  add(event: SessionEvent): void
  /**
   * Decide what to keep.
   * @param events - every event of the log, for further reads.
   */
  finish(events: readonly SessionEvent[]): SessionLogPlan
}

/** The copy an analysis continues. */
export interface AnalyzedSessionLog {
  readonly reduction: SessionLogReduction
  /** Events of the copy, from seq 0. */
  readonly events: readonly SessionEvent[]
}

/** Decides what handles return for older events. Registered through {@link SessionPersistence.registerLogReducer}. */
export interface SessionLogReducer {
  /** Private directory for copies and temporary pages; created when needed. */
  readonly directory: string
  /** Names the code that made a copy; the backend ignores copies made by another one. */
  readonly producer: string
  /** @returns the current memory limits; called for each open and each page read, so it has to be cheap. */
  memory(): SessionLogMemory
  /**
   * Start reading one log.
   * @param header - header of the log.
   * @param inheritedEventCount - number of leading events inherited from the fork parent.
   * @param base - copy to continue; omitted to read the log from seq 0.
   * @returns the analysis, or undefined when `base` lacks something that only the complete log supplies.
   */
  analyze(header: SessionHeader, inheritedEventCount: SessionLogOffset, base?: AnalyzedSessionLog): SessionLogAnalysis | undefined
}

/** `HarnessError` code with which background preparation refuses a copy that would leave too little disk space for Session logs. */
export const SESSION_COPY_NO_SPACE = 'SESSION_COPY_NO_SPACE'

/** Options of {@link SessionLogReducerRegistration.prepare}. */
export interface PrepareSessionLogOptions {
  readonly signal?: AbortSignal
  /** Rest between short periods of work, so that the process stays responsive; an open that needs the copy ends the rests. */
  readonly isBackground?: boolean
  /** Make a new copy even when the present one covers the stored log. */
  readonly renew?: boolean
}

/** A log as its copy represents it. */
export interface PreparedSessionLog {
  /** Whether this call made the copy; false when the present one was sufficient. */
  readonly isRenewed: boolean
  /** Stored events from seq 0 on, deeply frozen; read from the copy when they are used if the log is large. */
  readonly events: readonly SessionEvent[]
  readonly reduction: SessionHistoryReduction
}

/** What a backend that supports reduction gives the registered reducer. */
export interface SessionLogReducerRegistration {
  /**
   * Make sure that a stored log has a copy to open from. Takes no write ownership; events that a writer stores
   * meanwhile stay out of the copy. Calls for the same Session join.
   * @param id - stored Session.
   * @param options - cancellation, pace, and whether to replace a sufficient copy.
   * @returns the log, or undefined when nothing is stored.
   * @throws when the log cannot be read or the copy cannot be written, and with code {@link SESSION_COPY_NO_SPACE} when
   *   a background copy would leave too little disk space.
   */
  prepare(id: SessionId, options?: PrepareSessionLogOptions): Promise<PreparedSessionLog | undefined>
  /**
   * Remove copies and temporary files that belong to none of the given Sessions.
   * @param ids - Sessions whose copies stay.
   */
  prune(ids: Iterable<SessionId>): Promise<void>
  /** Return complete logs from now on, still without holding large ones in memory. */
  suspend(): void
  /**
   * End the registration: handles opened afterwards read logs as if there never was a reducer.
   * @returns a promise that resolves when the registration is released.
   */
  dispose(): Promise<void>
}
