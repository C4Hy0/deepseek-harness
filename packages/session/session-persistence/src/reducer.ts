/**
 * Optional reduction of stored logs for readers: a plugin removes the content
 * of older events from what handles return, and saves reduced copies so a
 * later open decodes only the rest of the log. Stored logs are never changed.
 * @module @deepseek-ai/dsh-session-persistence/reducer
 */

import type { SessionEvent, SessionHeader, SessionHistoryReduction, SessionId, SessionLogOffset, SessionLogReduction } from '@deepseek-ai/dsh-session'
import type { SessionAccess } from './handle.ts'

/** One committed prefix of a stored log file, identified by its bytes. */
export interface StoredLogPosition {
  /** Number of events the prefix stores. */
  readonly eventCount: number
  /** Physical length of the prefix. */
  readonly byteLength: number
  /** CRC-32 of the prefix. */
  readonly checksum: number
}

/** A complete decoded log offered for reduction. */
export interface ReducibleSessionLog {
  readonly header: SessionHeader
  readonly inheritedEventCount: SessionLogOffset
  /** Complete stored events, deeply frozen. */
  readonly events: readonly SessionEvent[]
  /** Position the events were decoded from; absent when a saved copy could not name it. */
  readonly position?: StoredLogPosition
}

/** A reduced log: the same number of events, with content removed as `reduction` describes. */
export interface ReducedSessionLog {
  readonly events: readonly SessionEvent[]
  readonly reduction: SessionLogReduction
}

/** A reduced copy of the stored prefix at `position`, saved by an earlier process or open. */
export interface SavedReducedLog {
  readonly position: StoredLogPosition
  /** Rows of the reduced events, encoded by {@link SessionLogReducerRegistration.encodeRows}. */
  readonly rows: Buffer
  readonly reduction: SessionLogReduction
}

/** A complete stored log that is too large to decode at once; its events are read one at a time. */
export interface StreamedSessionLog {
  readonly header: SessionHeader
  /**
   * Read the complete stored events from seq 0. Every call covers the same events.
   * @param visit - receives each deeply frozen event in order; return false to stop reading.
   * @returns resolution after the last event.
   */
  read(visit: (event: SessionEvent) => boolean): Promise<void>
}

/** Most decoded log text that opening a Session may hold in memory. */
export interface DecodedLogLimit {
  /** Bytes of decoded rows. */
  readonly bytes: number
  /** What a user can do when a Session does not open within the limit, as the end of an error message. */
  readonly advice: string
}

/** Decides what handles return for older events. Registered through {@link SessionPersistence.registerLogReducer}. */
export interface SessionLogReducer {
  /**
   * Limit for opening current-format logs that no saved copy covers, and for what follows a copy. A larger log is
   * offered to {@link reduceStreamed} instead of being decoded at once, and is refused with `SessionLogTooLargeError`
   * when its reduced form exceeds the limit too. Opens that decode without a copy run one after the other.
   */
  readonly limit: DecodedLogLimit
  /**
   * Look up a saved copy. The backend uses it only after its position matches
   * the stored bytes and the combined log passes the ordinary validation.
   * @param id - Session being opened.
   * @param access - access of the handle that will serve the log; a copy may be unsuitable for `write`.
   * @returns the saved copy, or undefined to decode the complete log.
   */
  load(id: SessionId, access: SessionAccess): Promise<SavedReducedLog | undefined>
  /**
   * Reduce a complete log that a `read` handle is about to serve.
   * @param log - decoded log.
   * @returns the reduced log, or undefined when nothing is removed.
   */
  reduce(log: ReducibleSessionLog): Promise<ReducedSessionLog | undefined>
  /**
   * Reduce a log that exceeds {@link limit} without holding its events.
   * @param log - reads the stored events, as often as needed.
   * @returns the rows and reduction for a saved copy of everything read, or undefined when the rows exceed the limit.
   */
  reduceStreamed(log: StreamedSessionLog): Promise<Omit<SavedReducedLog, 'position'> | undefined>
  /**
   * Keep a copy made by {@link reduceStreamed}, after the backend decoded and validated it.
   * @param id - Session the copy belongs to.
   * @param copy - the copy with its position; it suits `read`.
   */
  store(id: SessionId, copy: SavedReducedLog): void
  /**
   * Drop the saved copy of one log.
   * @param id - Session whose copy is dropped.
   * @param reason - `deleted` after the stored Session was deleted, `unusable` when its copy did not match or validate.
   */
  discard(id: SessionId, reason: 'deleted' | 'unusable'): void
}

/** What a backend that supports reduction gives the registered reducer. */
export interface SessionLogReducerRegistration {
  /**
   * Store the accepted events of a Session this process writes and name the resulting prefix.
   * @param id - Session with an open write handle.
   * @returns the position, or undefined without an open writer or a complete stored log.
   */
  position(id: SessionId): Promise<StoredLogPosition | undefined>
  /**
   * Encode events the way the stored log encodes them.
   * @param events - events in seq order.
   * @returns the encoded rows.
   */
  encodeRows(events: readonly SessionEvent[]): Buffer
  /**
   * Attach access to the complete stored events to a reduction.
   * @param header - header of the Session.
   * @param reduction - facts about the reduced log.
   * @returns the reduction for Session data.
   */
  readable(header: SessionHeader, reduction: SessionLogReduction): SessionHistoryReduction
  /**
   * End the registration: handles opened afterwards return complete logs.
   * @returns a promise that resolves when the registration is released.
   */
  dispose(): Promise<void>
}
