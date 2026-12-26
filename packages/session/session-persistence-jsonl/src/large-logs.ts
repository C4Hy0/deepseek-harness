/**
 * Decoding of stored logs that are too large to hold: the text passes through
 * in slices, and each event goes to a page file as soon as it was checked.
 * @module dsh-session-persistence-jsonl/large-logs
 */

import { closeSync, fstatSync, openSync } from 'node:fs'
import type { BigIntStats } from 'node:fs'
import { crc32 } from 'node:zlib'
import { createPagedEvents, KNOWN_SESSION_EVENT_TYPES, SessionLogOffset } from '@deepseek-ai/dsh-session'
import type { SessionEvent, SessionEventPages, SessionEventSink, SessionHeader, SessionSurfaceCheckpoint } from '@deepseek-ai/dsh-session'
import type { SessionFormatArtifact, SessionFormatEvent } from '@deepseek-ai/dsh-session-format'
import { currentSessionMessageProjections } from '@deepseek-ai/dsh-session-format-catalog/message-projections'
import { assertTransformedV4Event, V4RelationshipFold } from '@deepseek-ai/dsh-session-format-v3-to-v4'
import type { V4RelationshipState } from '@deepseek-ai/dsh-session-format-v3-to-v4'
import { validateStoredEvents } from '@deepseek-ai/dsh-session-persistence'
import type { SessionLocation } from '@deepseek-ai/dsh-session-persistence'
import { SurfaceManager } from '@deepseek-ai/dsh-session-store/surface'
import { freeze } from './event-pages.ts'
import { parseCurrentHeader, SessionLogScanner, type JsonlCompression } from './format.ts'
import type { Pace } from './pace.ts'
import { FileWindow, readHeaderUnit } from './stored-rows.ts'
import { createZstdFrameDecoder, decompressZstdPrefix, zstdFrameEnd } from './zstd.ts'

/** One stored prefix of a log file, identified by its bytes. */
export interface StoredLogPosition {
  readonly eventCount: number
  readonly byteLength: number
  /** CRC-32 of the prefix. */
  readonly checksum: number
}

/** Receives the plaintext of a stored log in order; chunks are valid only during the call. */
export interface PlaintextSink {
  /** @param record - the header row with its newline. */
  header(record: Buffer): void | Promise<void>
  /** @param chunk - plaintext after the header or the previous chunk. */
  write(chunk: Buffer): void
  /** Called after the last complete compressed frame; throws when it ends inside a row. */
  endFrames(): void
}

/** Where the complete part of a stored log ends. */
export interface FedText {
  readonly identity: BigIntStats
  readonly length: number
  /** Bytes up to the last complete frame, or up to the last newline of an uncompressed log. */
  readonly byteLength: number
  readonly checksum: number
  /** Rows that could be recovered from an incomplete last frame. */
  readonly recovered: Buffer | undefined
}

/**
 * Pass the text of a stored log to a reader without holding it.
 * @param path - stored file; what is appended meanwhile stays out of view.
 * @param compression - encoding.
 * @param sink - receives the text.
 * @param pace - divides the work.
 * @param from - prefix to skip, which the caller has compared with the file; the sink still receives the header.
 * @returns the complete part of the file.
 * @throws when complete frames are damaged, and whatever the sink throws.
 */
export async function feedStoredText(
  path: string, compression: JsonlCompression, sink: PlaintextSink, pace: Pace, from?: Omit<StoredLogPosition, 'eventCount'>,
): Promise<FedText> {
  const fd = openSync(path, 'r')
  try {
    const identity = fstatSync(fd, { bigint: true })
    const length = Number(identity.size)
    const file = new FileWindow(fd, length)
    const { line, stored } = readHeaderUnit(fd, length, compression)
    await sink.header(line)
    let byteLength = from?.byteLength ?? stored.length
    let checksum = from?.checksum ?? crc32(stored)
    if (compression === 'none') {
      let open: Buffer[] = []
      for (const slice of file.slices(byteLength, length)) {
        sink.write(slice)
        const complete = slice.lastIndexOf(0x0A) + 1
        if (complete > 0) {
          for (const bytes of open) checksum = crc32(bytes, checksum)
          checksum = crc32(slice.subarray(0, complete), checksum)
          byteLength += open.reduce((sum, bytes) => sum + bytes.length, 0) + complete
          open = []
        }
        if (complete < slice.length) open.push(Buffer.from(slice.subarray(complete)))
        if (pace.isDue) await pace.rest()
      }
      return { identity, length, byteLength, checksum, recovered: undefined }
    }
    const probe = file.probe()
    const decoder = createZstdFrameDecoder()
    try {
      while (byteLength < length) {
        const end = zstdFrameEnd(probe, byteLength)
        if (end === undefined) break
        const checked = function* (): Generator<Buffer, void, void> {
          for (const slice of file.slices(byteLength, end)) {
            checksum = crc32(slice, checksum)
            yield slice
          }
        }
        for (const plaintext of decoder.decodeSlices(checked())) {
          sink.write(plaintext)
          if (pace.isDue) await pace.rest()
        }
        byteLength = end
      }
      sink.endFrames()
    } finally {
      decoder.close()
    }
    if (byteLength === length) return { identity, length, byteLength, checksum, recovered: undefined }
    const torn = Buffer.concat([...file.slices(byteLength, length)].map(slice => Buffer.from(slice)))
    let recovered: Buffer = Buffer.alloc(0)
    try {
      recovered = await decompressZstdPrefix(torn)
    } catch (_incompleteFrame) {
      // The frame may end before the decoder can emit any text; the complete frames before it remain usable.
    }
    return { identity, length, byteLength, checksum, recovered }
  } finally {
    closeSync(fd)
  }
}

/**
 * Compute the checksum of the first bytes of a file.
 * @param path - stored file.
 * @param byteLength - number of bytes.
 * @param pace - divides the work.
 * @returns the CRC-32, or undefined when the file is shorter.
 */
export async function prefixChecksum(path: string, byteLength: number, pace: Pace): Promise<number | undefined> {
  const fd = openSync(path, 'r')
  try {
    if (fstatSync(fd).size < byteLength) return undefined
    let checksum = 0
    for (const slice of new FileWindow(fd, byteLength).slices(0, byteLength)) {
      checksum = crc32(slice, checksum)
      if (pace.isDue) await pace.rest()
    }
    return checksum
  } finally {
    closeSync(fd)
  }
}

/** What a log has to be read with from its first event on. */
export interface IntakeStart {
  readonly header: SessionHeader
  readonly inheritedEventCount: SessionLogOffset
}

/** A checked part of a log that new events continue. */
export interface IntakeBase extends IntakeStart {
  readonly events: readonly SessionEvent[]
  readonly relationships: V4RelationshipState
}

/** Options of a {@link LogIntake}. */
export interface LogIntakeOptions {
  /** Stores the new events; omitted to hold them. */
  readonly file?: SessionEventPages & SessionEventSink
  /** Events that the new ones continue. */
  readonly base?: IntakeBase | undefined
  /** Names the stored log in errors. */
  readonly location: SessionLocation
  /** Whether the events come from a migration, whose result gets the checks that a decoder applies to stored rows. */
  readonly isMigrated?: boolean
  /** Called when the checks begin, which happens again when the inherited cut turns out to be another one. */
  readonly onBegin?: (start: IntakeStart) => void
  /** Receives each new event in order after {@link onBegin}. */
  readonly onEvent?: (event: SessionEvent) => void
}

/**
 * Collects the events of one log and applies the checks that a complete log in memory would get, one event at a time.
 */
export class LogIntake {
  /** Every event so far, from seq 0. A decoder adds events with `push`. */
  readonly events: SessionEvent[]
  /** Position of the last event of a migrated log that marks an inherited cut. */
  lastInheritedMarker: number | undefined
  private surface: SurfaceManager | undefined
  private relationships: V4RelationshipFold | undefined
  private start: IntakeStart | undefined
  private checked: number
  private rejection: { readonly error: unknown } | undefined
  private isUnrelated = false
  private isSurfaceInvalid = false

  /** @param options - where events go and how they are checked. */
  constructor(private readonly options: LogIntakeOptions) {
    const { base, file = new HeldPages() } = options
    this.checked = base?.events.length ?? 0
    this.events = createPagedEvents(file, {
      push: (event) => {
        // Events are checked while they are still in memory.
        if (this.start !== undefined) for (const _ of this.advance()) { /* Every step is short. */ }
        file.push(this.admit(event))
      },
    }, base?.events)
  }

  /**
   * Where the surface fold ended.
   * @returns the checkpoint, or undefined when every reader has to fold the surface, and to report what is wrong with it.
   */
  surfaceCheckpoint(): SessionSurfaceCheckpoint | undefined {
    return this.isSurfaceInvalid ? undefined : this.surface?.checkpoint()
  }

  /**
   * Check events as they arrive from now on. Without this call {@link finish} checks them all.
   * @param start - header and inherited cut.
   */
  begin(start: IntakeStart): void {
    this.start = start
    this.checked = this.options.base?.events.length ?? 0
    this.isUnrelated = false
    this.isSurfaceInvalid = false
    const state = this.options.base?.relationships
    this.relationships = new V4RelationshipFold(this.artifact(start), KNOWN_SESSION_EVENT_TYPES, { state })
    this.surface = new SurfaceManager(this.events, SessionLogOffset(0), currentSessionMessageProjections)
    this.options.onBegin?.(start)
  }

  /**
   * Check the remaining events, and the log as a whole.
   * @param start - header and inherited cut of the complete log.
   * @param pace - divides the work.
   * @returns the state from which the checks can continue.
   * @throws the fault of an invalid log.
   */
  async finish(start: IntakeStart, pace: Pace): Promise<V4RelationshipState> {
    if (this.rejection !== undefined) throw this.rejection.error
    if (this.start?.inheritedEventCount !== start.inheritedEventCount) this.begin(start)
    await pace.run(this.advance())
    if (this.isUnrelated || this.relationships?.isUncertain === true) await pace.run(this.relateAgain(start))
    return (this.relationships as V4RelationshipFold).state()
  }

  private *advance(): Generator<void, void, void> {
    while (this.checked < this.events.length) {
      const event = this.events[this.checked] as SessionEvent
      this.checked += 1
      this.check(event)
      yield
    }
  }

  /** Repeat the relationship checks with all events known, which decides about compactions that an ancestor abandoned. */
  private *relateAgain(start: IntakeStart): Generator<void, void, void> {
    this.relationships = new V4RelationshipFold(this.artifact(start), KNOWN_SESSION_EVENT_TYPES, { isComplete: true })
    for (const event of this.events) {
      this.relationships.accept(event as object as SessionFormatEvent)
      yield
    }
  }

  private check(event: SessionEvent): void {
    if (!this.isUnrelated) {
      try {
        this.relationships?.accept(event as object as SessionFormatEvent)
      } catch (_decidedAgain) {
        // relateAgain reports the fault if it remains once all events are known.
        this.isUnrelated = true
      }
    }
    if (!this.isSurfaceInvalid) {
      try {
        void this.surface?.nodes
      } catch (_reportedByTheReader) {
        // Every reader of the log folds the surface again and reports the fault as it does for a small log.
        this.isSurfaceInvalid = true
      }
    }
    this.options.onEvent?.(event)
  }

  /** Apply the checks of one event by itself, and make it immutable. */
  private admit(event: SessionEvent): SessionEvent {
    if (this.rejection !== undefined) return event
    try {
      const { isMigrated = false, location, base } = this.options
      const { length } = this.events
      if (isMigrated && assertTransformedV4Event(event as object as SessionFormatEvent, length, KNOWN_SESSION_EVENT_TYPES)) {
        this.lastInheritedMarker = length
      }
      const header = this.start?.header ?? base?.header ?? { id: 'stored' } as SessionHeader
      const [admitted] = validateStoredEvents(header, [event], location)
      return freeze(admitted as SessionEvent)
    } catch (error: unknown) {
      this.rejection = { error }
      return event
    }
  }

  private artifact({ header, inheritedEventCount }: IntakeStart): SessionFormatArtifact {
    return { header, inheritedEventCount, events: this.events } as object as SessionFormatArtifact
  }
}

/** Pages that are held, for the few events after a copy. */
class HeldPages implements SessionEventPages, SessionEventSink {
  private readonly events: SessionEvent[] = []
  get length(): number { return this.events.length }
  eventAt(index: number): SessionEvent { return this.events[index] as SessionEvent }
  typeAt(index: number): string { return this.eventAt(index).type }
  push(event: SessionEvent): void { this.events.push(event) }
}

/** A stored log of the current format whose events went to an intake. */
export interface ReadStoredLog extends IntakeStart {
  readonly identity: BigIntStats
  /** The valid prefix that ends with a complete row and frame. */
  readonly position: StoredLogPosition
  /** Offset from which a writer has to replace the file, when the file does not end with a valid row. */
  readonly tornTruncateTo: number | undefined
  /** Valid events after `tornTruncateTo`, which a writer has to store again. */
  readonly recoveredTail: SessionEvent[]
}

/**
 * Decode a stored log of the current format into an intake.
 * @param path - stored file.
 * @param compression - encoding.
 * @param intake - receives the events; {@link LogIntake.finish} is left to the caller.
 * @param pace - divides the work.
 * @param options.base - copy whose events the intake already holds, and the prefix it stands for.
 * @param options.recover - whether to read complete rows of an incomplete last frame.
 * @returns where the valid part of the file ends.
 * @throws when the log is damaged before its end.
 */
export async function readStoredPages(
  path: string, compression: JsonlCompression, intake: LogIntake, pace: Pace,
  options: { readonly base?: (IntakeStart & { readonly position: StoredLogPosition }) | undefined; readonly recover: boolean },
): Promise<ReadStoredLog> {
  const { base, recover } = options
  const reading: { scanner?: SessionLogScanner; header?: SessionHeader; headerBytes: number } = { headerBytes: 0 }
  const scanning = (): SessionLogScanner => reading.scanner as SessionLogScanner
  const text = await feedStoredText(path, compression, {
    header(record) {
      const header = parseCurrentHeader(record)
      reading.header = header
      reading.headerBytes = record.length
      const { events } = intake
      const inheritedEventCount = header.isSeeded ? base?.inheritedEventCount : undefined
      reading.scanner = new SessionLogScanner(record, 'recoverable', {
        events, ...base === undefined ? {} : { prefix: { eventCount: base.position.eventCount, inheritedEventCount } },
      })
      // The cut of a seeded log is the position of its last marker, which only its end reveals.
      if (base !== undefined) intake.begin(base)
      else if (!header.isSeeded) intake.begin({ header, inheritedEventCount: SessionLogOffset(0) })
    },
    write(chunk) { scanning().write(chunk) },
    endFrames() {
      const { committedBytes, inputBytes } = scanning().checkpoint()
      if (committedBytes !== inputBytes) {
        throw /* plain-error: The caller names the damaged file. */ new Error('corrupt Zstandard session log: complete frame contains a torn JSONL record')
      }
    },
  }, pace, base?.position)
  const complete = scanning().checkpoint()
  if (recover && text.recovered !== undefined) scanning().write(text.recovered)
  const { inheritedEventCount } = scanning().finish()
  const found = { header: reading.header as SessionHeader, inheritedEventCount, identity: text.identity }
  if (compression === 'zstd') {
    return {
      ...found,
      position: { eventCount: complete.eventCount, byteLength: text.byteLength, checksum: text.checksum },
      tornTruncateTo: text.byteLength < text.length ? text.byteLength : undefined,
      recoveredTail: intake.events.slice(complete.eventCount),
    }
  }
  // Damaged rows at the end count as torn, so the valid part may end before the last newline.
  const byteLength = complete.committedBytes - reading.headerBytes + (base?.position.byteLength ?? reading.headerBytes)
  const checksum = byteLength === text.byteLength ? text.checksum : await prefixChecksum(path, byteLength, pace)
  if (checksum === undefined) throw /* plain-error: The caller names the damaged file. */ new Error('the stored file became shorter while it was read')
  return {
    ...found,
    position: { eventCount: complete.eventCount, byteLength, checksum },
    tornTruncateTo: byteLength < text.length ? byteLength : undefined,
    recoveredTail: [],
  }
}
