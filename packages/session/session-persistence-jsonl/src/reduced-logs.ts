/**
 * Serves reduced logs while a reducer is registered: a saved reduced prefix
 * plus the decoded rest of the file when the prefix still matches the stored
 * bytes, and otherwise the reduction of the complete log.
 * @module
 */

import { createReadStream } from 'node:fs'
import { stat } from 'node:fs/promises'
import { crc32 } from 'node:zlib'
import pLimit from 'p-limit'
import type { SessionEvent, SessionHeader, SessionHistoryReduction, SessionId, SessionLogReduction } from '@deepseek-ai/dsh-session'
import { SessionLogTooLargeError } from '@deepseek-ai/dsh-session-persistence'
import type {
  SavedReducedLog, SessionAccess, SessionHandleReadResult, SessionLogReducer, SessionLogReducerRegistration, StoredLogPosition,
} from '@deepseek-ai/dsh-session-persistence'
import { eventLines, logPath, parseCurrentHeader, type JsonlCompression } from './format.ts'
import type { JsonlSessionHandle } from './storage.ts'
import { DecodedLogLimitError, exceedsDecodedSize, StoredRowReader } from './stored-rows.ts'

/** Reduced logs kept for the open that follows a read of the same Session. */
const REDUCED_LOG_MEMO_MAX_ENTRIES = 2

/** The stored-log fields reduction reads and replaces. */
interface ServedLog extends SessionHandleReadResult {
  readonly meta: SessionHeader
  readonly inheritedEventCount: SessionHistoryReduction['historyStart']
  readonly revision: string
  /** Position the complete events were decoded from, when the file held nothing else. */
  readonly position?: StoredLogPosition | undefined
}

/** Backend operations reduction needs. */
export interface ReducedLogHost<Log extends ServedLog> {
  /** Configured storage root and physical encoding. */
  readonly root: string
  readonly compression: JsonlCompression
  /** Current revision of one file. */
  revisionOf(path: string): Promise<string>
  /**
   * Decode `saved` and the file content after it through the ordinary validation; rejects when they do not fit
   * together, and with {@link DecodedLogLimitError} when they exceed `limit` bytes.
   */
  decodeSaved(path: string, id: SessionId, saved: SavedReducedLog, limit: number, signal?: AbortSignal): Promise<Log>
  /** Turn the failure of a decoder into the error that names the damaged or unsupported file. */
  unreadable(error: unknown, id: SessionId, path: string): Error
  /** Deeply freeze events a reducer produced. */
  freeze(events: readonly SessionEvent[]): Pick<SessionHandleReadResult, 'eventState' | 'events'>
  /** The write handle this process holds for one Session. */
  writerOf(id: SessionId): JsonlSessionHandle | undefined
  /** Report a saved copy or reducer that could not be used. */
  warn(message: string): void
}

/** File that holds the log of one Session. */
interface StoredLogSource {
  readonly path: string
  /** Whether the file has the current format; an older one is migrated in memory. */
  readonly current: boolean
}

/** The registered reducer of one backend and the logs it reduced. */
export class ReducedLogs<Log extends ServedLog> {
  private reducer: SessionLogReducer | undefined
  private readonly memo = new Map<SessionId, { readonly access: SessionAccess; readonly log: Log }>()
  /** Files whose log does not fit the limit, by revision, so that a repeated open does not read them again. */
  private readonly refused = new Map<SessionId, string>()
  /** One decode without a saved copy at a time, so that concurrent opens do not add up to a multiple of the limit. */
  private readonly unsaved = pLimit(1)

  /** @param host - backend operations. */
  constructor(private readonly host: ReducedLogHost<Log>) {}

  /** Whether a reducer is registered. */
  get active(): boolean {
    return this.reducer !== undefined
  }

  /**
   * Register the reducer.
   * @param reducer - the plugin's reducer.
   * @returns the capabilities the reducer uses and the function that ends the registration.
   * @throws when a reducer is registered already.
   */
  register(reducer: SessionLogReducer): Omit<SessionLogReducerRegistration, 'dispose'> & { release(): void } {
    if (this.reducer !== undefined) throw /* plain-error: Two reducers are a composition defect. */ new Error('session persistence already has a log reducer')
    this.reducer = reducer
    return {
      position: id => this.position(id),
      encodeRows: events => Buffer.from(events.length === 0 ? '' : `${eventLines(events)}\n`),
      readable: (header, reduction) => this.readable(header, reduction),
      release: () => {
        this.reducer = undefined
        this.memo.clear()
        this.refused.clear()
      },
    }
  }

  /**
   * Mark one revision so that caches of complete logs do not serve reduced readers, and the reverse. The limit is
   * part of it, because it decides which logs open at all.
   * @param revision - revision of the stored file.
   * @returns the revision readers observe.
   */
  revision(revision: string): string {
    return this.reducer === undefined ? revision : `reduced:${String(this.reducer.limit.bytes)}:${revision}`
  }

  /**
   * Drop what is kept for one Session.
   * @param id - Session whose logs are dropped.
   * @param deleted - whether its stored log was deleted, which ends the saved copy too.
   */
  forget(id: SessionId, deleted = false): void {
    this.memo.delete(id)
    this.refused.delete(id)
    if (deleted) this.reducer?.discard(id, 'deleted')
  }

  /**
   * Serve one log to a handle.
   * @param source - file of the log, and whether it has the current format.
   * @param id - Session the log belongs to.
   * @param access - access of the handle.
   * @param complete - decodes the complete log; rejects with {@link DecodedLogLimitError} when it exceeds the given bytes.
   * @param signal - optional cancellation.
   * @returns the reduced log, or the complete one when nothing is removed.
   * @throws {SessionLogTooLargeError} when the log does not fit the reducer's limit, not even reduced.
   */
  async serve(
    source: StoredLogSource, id: SessionId, access: SessionAccess,
    complete: (limit?: number) => Promise<Log>, signal?: AbortSignal,
  ): Promise<Log> {
    const { reducer } = this
    if (reducer === undefined) return complete()
    const { path, current } = source
    const revision = await this.host.revisionOf(path)
    if (this.refused.get(id) === revision) throw new SessionLogTooLargeError(id, reducer.limit)
    if (!current) {
      // Migration needs the whole log at once, so a log above the limit cannot be converted within it.
      const { limit } = reducer
      const large = await exceedsDecodedSize(path, { compression: this.host.compression, limit: limit.bytes }, signal)
      if (large) {
        this.refused.set(id, revision)
        throw new SessionLogTooLargeError(id, limit)
      }
      return this.unsaved(async () => this.reduceComplete(reducer, id, access, await complete(), undefined, signal))
    }
    const saved = await this.loadSaved(reducer, path, id, access, signal)
    if (saved !== undefined) return saved
    return this.unsaved(async () => {
      signal?.throwIfAborted()
      // An open that waited here may find the result of the one before it.
      const recent = await this.recent(path, id, access)
      if (recent !== undefined) return recent
      let log: Log
      try {
        log = await complete(reducer.limit.bytes)
      } catch (error: unknown) {
        if (!(error instanceof DecodedLogLimitError)) throw error
        return this.serveStreamed(reducer, path, id, access, signal).catch((failure: unknown) => {
          if (failure instanceof SessionLogTooLargeError && this.reducer === reducer) this.refused.set(id, revision)
          throw failure
        })
      }
      return this.reduceComplete(reducer, id, access, log, path, signal)
    })
  }

  private async reduceComplete(
    reducer: SessionLogReducer, id: SessionId, access: SessionAccess, log: Log, path: string | undefined, signal: AbortSignal | undefined,
  ): Promise<Log> {
    // A writer keeps the complete log until its states are folded; the reducer then reduces the live Session.
    if (access === 'write') return log
    const reduced = await reducer.reduce({
      header: log.meta,
      inheritedEventCount: log.inheritedEventCount,
      events: log.events,
      ...log.position === undefined ? {} : { position: log.position },
    })
    signal?.throwIfAborted()
    if (reduced === undefined) return log
    const served: Log = { ...log, ...this.host.freeze(reduced.events), reduction: this.readable(log.meta, reduced.reduction) }
    // A historical generation has no current file whose revision could validate the entry.
    if (path !== undefined && this.reducer === reducer) this.remember(id, access, served)
    return served
  }

  /** Serve a log that is too large to decode at once: make a reduced copy row by row, then open through the copy. */
  private async serveStreamed(
    reducer: SessionLogReducer, path: string, id: SessionId, access: SessionAccess, signal: AbortSignal | undefined,
  ): Promise<Log> {
    if (access === 'write') {
      // Streaming would only make the copy again that readers use.
      const readable = await this.loadSaved(reducer, path, id, 'read', signal)
      if (readable !== undefined) return readable
    }
    const { limit } = reducer
    const rows = StoredRowReader.open(path, { compression: this.host.compression, limit: limit.bytes }, parseCurrentHeader)
    let position: StoredLogPosition | undefined
    let damage: Error | undefined
    let reduced: Awaited<ReturnType<SessionLogReducer['reduceStreamed']>>
    try {
      reduced = await reducer.reduceStreamed({
        header: rows.header,
        read: async (visit) => {
          let visiting = false
          position = await rows.read((event) => {
            visiting = true
            this.host.freeze([event])
            const more = visit(event)
            visiting = false
            return more
          }, signal).catch((error: unknown) => {
            // What the reducer throws while it visits an event says nothing about the file.
            if (!visiting && signal?.aborted !== true && !(error instanceof DecodedLogLimitError)) {
              damage = this.host.unreadable(error, id, path)
            }
            throw error
          })
        },
      })
    } catch (error: unknown) {
      signal?.throwIfAborted()
      if (error instanceof DecodedLogLimitError) throw new SessionLogTooLargeError(id, limit)
      throw damage ?? error
    } finally {
      rows.close()
    }
    signal?.throwIfAborted()
    if (reduced === undefined || position === undefined) throw new SessionLogTooLargeError(id, limit)
    const copy: SavedReducedLog = { position, ...reduced }
    try {
      const log = this.withReduction(await this.host.decodeSaved(path, id, copy, limit.bytes, signal), copy)
      if (this.reducer === reducer) {
        this.remember(id, access, log)
        reducer.store(id, copy)
      }
      return log
    } catch (error: unknown) {
      if (error instanceof DecodedLogLimitError) throw new SessionLogTooLargeError(id, limit)
      throw error
    }
  }

  private withReduction(log: Log, { reduction }: SavedReducedLog): Log {
    return { ...log, reduction: this.readable(log.meta, reduction) }
  }

  private remember(id: SessionId, access: SessionAccess, log: Log): void {
    this.memo.delete(id)
    this.memo.set(id, { access, log })
    for (const oldest of this.memo.keys()) {
      if (this.memo.size <= REDUCED_LOG_MEMO_MAX_ENTRIES) break
      this.memo.delete(oldest)
    }
  }

  private async recent(path: string, id: SessionId, access: SessionAccess): Promise<Log | undefined> {
    const revision = await this.host.revisionOf(path)
    const memoized = this.memo.get(id)
    return memoized?.log.revision === revision && (access === 'read' || memoized.access === 'write') ? memoized.log : undefined
  }

  private async loadSaved(
    reducer: SessionLogReducer, path: string, id: SessionId, access: SessionAccess, signal: AbortSignal | undefined,
  ): Promise<Log | undefined> {
    const recent = await this.recent(path, id, access)
    if (recent !== undefined) return recent
    try {
      const saved = await reducer.load(id, access)
      signal?.throwIfAborted()
      if (saved === undefined) return undefined
      const log = this.withReduction(await this.host.decodeSaved(path, id, saved, reducer.limit.bytes, signal), saved)
      this.remember(id, access, log)
      return log
    } catch (error: unknown) {
      signal?.throwIfAborted()
      // The copy is valid, but too much was appended since it was made.
      if (error instanceof DecodedLogLimitError) return undefined
      this.host.warn(`session "${id}": the saved reduced log is not used, the stored log is decoded completely: ${String(error)}`)
      reducer.discard(id, 'unusable')
      return undefined
    }
  }

  private async position(id: SessionId): Promise<StoredLogPosition | undefined> {
    const writer = this.host.writerOf(id)
    if (writer === undefined) return undefined
    const path = logPath(this.host.root, writer.header.cwd, id, this.host.compression)
    const extent = await writer.storedExtent(async () => (await stat(path)).size)
    if (extent === undefined) return undefined
    // The log only grows, so the measured prefix stays the same while later appends run.
    let checksum = 0
    for await (const chunk of createReadStream(path, { end: extent.byteLength - 1 })) checksum = crc32(chunk as Buffer, checksum)
    return { ...extent, checksum }
  }

  private readable(header: SessionHeader, reduction: SessionLogReduction): SessionHistoryReduction {
    return { ...reduction, visitCompleteHistory: (visit) => { this.visitComplete(header, reduction.historyStart, visit) } }
  }

  private visitComplete(header: SessionHeader, end: number, visit: (event: SessionEvent) => void): void {
    const { root, compression } = this.host
    const rows = StoredRowReader.open(
      logPath(root, header.cwd, header.id, compression), { compression, limit: Number.MAX_SAFE_INTEGER }, parseCurrentHeader,
    )
    let visited = 0
    try {
      if (end > 0) {
        rows.readSync((event) => {
          this.host.freeze([event])
          visit(event)
          visited += 1
          return visited < end
        })
      }
    } finally {
      rows.close()
    }
    if (visited < end) {
      throw /* plain-error: The caller reports it as the failure of one state. */ new Error(
        `session "${header.id}" stores ${String(visited)} events, fewer than the ${String(end)} to read`,
      )
    }
  }
}
