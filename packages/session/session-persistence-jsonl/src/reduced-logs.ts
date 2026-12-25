/**
 * Serves reduced logs while a reducer is registered: a saved reduced prefix
 * plus the decoded rest of the file when the prefix still matches the stored
 * bytes, and otherwise the reduction of the complete log.
 * @module
 */

import { createReadStream, readFileSync } from 'node:fs'
import { stat } from 'node:fs/promises'
import { crc32 } from 'node:zlib'
import type { SessionEvent, SessionHeader, SessionHistoryReduction, SessionId, SessionLogReduction } from '@deepseek-ai/dsh-session'
import type {
  SavedReducedLog, SessionAccess, SessionHandleReadResult, SessionLogReducer, SessionLogReducerRegistration, StoredLogPosition,
} from '@deepseek-ai/dsh-session-persistence'
import { eventLines, logPath, SessionLogScanner, type JsonlCompression } from './format.ts'
import type { JsonlSessionHandle } from './storage.ts'
import { createZstdFrameDecoder, scanZstdFrames, type ZstdFrameScan } from './zstd.ts'

/** Reduced logs kept for the open that follows a read of the same Session. */
const REDUCED_LOG_MEMO_MAX_ENTRIES = 2

/** Milliseconds a synchronously decoded complete log stays available to further states of the same Session. */
const COMPLETE_HISTORY_REUSE_MS = 1000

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
  /** Decode `saved` and the file content after it through the ordinary validation; rejects when they do not fit together. */
  decodeSaved(path: string, id: SessionId, saved: SavedReducedLog, signal?: AbortSignal): Promise<Log>
  /** Deeply freeze events a reducer produced. */
  freeze(events: readonly SessionEvent[]): Pick<SessionHandleReadResult, 'eventState' | 'events'>
  /** The write handle this process holds for one Session. */
  writerOf(id: SessionId): JsonlSessionHandle | undefined
  /** Report a saved copy or reducer that could not be used. */
  warn(message: string): void
}

/**
 * Locate the header frame and the complete frames from `offset` on.
 * @param buffer - complete bytes of one Zstandard log.
 * @param offset - end of a frame.
 * @returns the scan with the frames between them left out.
 * @throws when `offset` is not a frame boundary.
 */
export function scanZstdFramesFrom(buffer: Buffer, offset: number): ZstdFrameScan {
  const header = scanZstdFrames(buffer, 1)
  const rest = scanZstdFrames(buffer.subarray(offset))
  return {
    frames: [...header.frames, ...rest.frames.map(({ start, end }) => ({ start: start + offset, end: end + offset }))],
    ...rest.tornStart === undefined ? {} : { tornStart: rest.tornStart + offset },
  }
}

/** The registered reducer of one backend and the logs it reduced. */
export class ReducedLogs<Log extends ServedLog> {
  private reducer: SessionLogReducer | undefined
  private readonly memo = new Map<SessionId, { readonly access: SessionAccess; readonly log: Log }>()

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
      },
    }
  }

  /**
   * Mark one revision so that caches of complete logs do not serve reduced readers, and the reverse.
   * @param revision - revision of the stored file.
   * @returns the revision readers observe.
   */
  revision(revision: string): string {
    return this.reducer === undefined ? revision : `reduced:${revision}`
  }

  /**
   * Drop what is kept for one Session.
   * @param id - Session whose logs are dropped.
   * @param deleted - whether its stored log was deleted, which ends the saved copy too.
   */
  forget(id: SessionId, deleted = false): void {
    this.memo.delete(id)
    if (deleted) this.reducer?.discard(id, 'deleted')
  }

  /**
   * Serve one log to a handle.
   * @param path - current generation file, or undefined when only a historical one exists.
   * @param id - Session the log belongs to.
   * @param access - access of the handle.
   * @param complete - decodes the complete log.
   * @param signal - optional cancellation.
   * @returns the reduced log, or the complete one when nothing is removed.
   */
  async serve(
    path: string | undefined, id: SessionId, access: SessionAccess, complete: () => Promise<Log>, signal?: AbortSignal,
  ): Promise<Log> {
    const { reducer } = this
    if (reducer === undefined) return complete()
    const saved = path === undefined ? undefined : await this.loadSaved(reducer, path, id, access, signal)
    if (saved !== undefined) return saved
    const log = await complete()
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

  private remember(id: SessionId, access: SessionAccess, log: Log): void {
    this.memo.delete(id)
    this.memo.set(id, { access, log })
    for (const oldest of this.memo.keys()) {
      if (this.memo.size <= REDUCED_LOG_MEMO_MAX_ENTRIES) break
      this.memo.delete(oldest)
    }
  }

  private async loadSaved(
    reducer: SessionLogReducer, path: string, id: SessionId, access: SessionAccess, signal: AbortSignal | undefined,
  ): Promise<Log | undefined> {
    const revision = await this.host.revisionOf(path)
    const memoized = this.memo.get(id)
    if (memoized?.log.revision === revision && (access === 'read' || memoized.access === 'write')) return memoized.log
    try {
      const saved = await reducer.load(id, access)
      signal?.throwIfAborted()
      if (saved === undefined) return undefined
      const decoded = await this.host.decodeSaved(path, id, saved, signal)
      const log = { ...decoded, reduction: this.readable(decoded.meta, saved.reduction) }
      this.remember(id, access, log)
      return log
    } catch (error: unknown) {
      signal?.throwIfAborted()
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
    let recent: readonly SessionEvent[] | undefined
    return {
      ...reduction,
      readCompleteHistory: () => {
        if (recent === undefined) {
          recent = this.readCompleteSync(header, reduction.historyStart)
          setTimeout(() => { recent = undefined }, COMPLETE_HISTORY_REUSE_MS).unref()
        }
        return recent
      },
    }
  }

  private readCompleteSync(header: SessionHeader, end: number): readonly SessionEvent[] {
    const buffer = readFileSync(logPath(this.host.root, header.cwd, header.id, this.host.compression))
    const headerEnd = buffer.indexOf(0x0A) + 1
    const decoder = this.host.compression === 'zstd' ? createZstdFrameDecoder() : undefined
    try {
      const rows = (decoder?.decode(buffer, scanZstdFrames(buffer).frames)
        ?? [buffer.subarray(0, headerEnd), buffer.subarray(headerEnd)])[Symbol.iterator]()
      const scanner = new SessionLogScanner(rows.next().value as Buffer)
      for (const plaintext of { [Symbol.iterator]: () => rows }) {
        scanner.write(plaintext)
        if (scanner.checkpoint().eventCount >= end) break
      }
      const { events } = scanner.finish()
      if (events.length < end) {
        throw /* plain-error: The caller reports it as the failure of one state. */ new Error(
          `session "${header.id}" stores ${String(events.length)} events, fewer than the ${String(end)} to read`,
        )
      }
      return this.host.freeze(events.slice(0, end)).events
    } finally {
      decoder?.close()
    }
  }
}
