/**
 * Files that hold Session events in independently compressed pages, so that
 * one event can be read without the others. In memory remain two bytes per
 * event, which tell its type and whether it adds a message, and the position
 * of each page.
 * @module dsh-session-persistence-jsonl/event-pages
 */

import { randomBytes } from 'node:crypto'
import { closeSync, fstatSync, mkdirSync, openSync, readSync, renameSync, rmSync, writeSync } from 'node:fs'
import { join } from 'node:path'
import { constants, zstdCompressSync, zstdDecompressSync } from 'node:zlib'
import { HarnessError } from '@deepseek-ai/dsh-llm'
import type { SessionEvent, SessionEventPages, SessionEventSink, SessionSurfaceCheckpoint } from '@deepseek-ai/dsh-session'

/** `HarnessError` code with which reading an event fails when its page cannot be read back unchanged. */
export const SESSION_EVENT_PAGE_UNREADABLE = 'SESSION_EVENT_PAGE_UNREADABLE'

/** A page ends with the event that reaches either size. */
const PAGE_TEXT_BYTES = 64 * 1024
const PAGE_EVENTS = 512
/** Parsed events take a multiple of their text. */
const PARSED_EVENT_FACTOR = 3
/** Events whose objects are reused while they are read repeatedly. */
const RECENT_EVENTS = 4096
const TRAILER_BYTES = 32
const MAGIC = 'DSHEVP01'
const TEMPORARY = 'tmp-'
const COMPRESS = { params: { [constants.ZSTD_c_checksumFlag]: 1, [constants.ZSTD_c_compressionLevel]: 1 } }

/** Which fields a stored event has; anything but these combinations is parsed at once. */
const FIELDS = { data: 0, append: 1, appendWithSources: 2, replace: 3, replaceWithSources: 4, other: 7 } as const
/** Bits of an index entry that hold its {@link FIELDS}. */
const FIELD_BITS = 3
const FIELD_MASK = 7

/**
 * Closes the file of pages that nothing can read any more. Events and views of a log outlive the open that made them.
 */
const unreachable = new FinalizationRegistry<number>((fd) => { closeSync(fd) })

interface HeldPage {
  readonly text: Buffer
  /** Start of each row, and the end of the last one. */
  readonly offsets: Uint32Array
  readonly rows: (SessionEvent | undefined)[]
  size: number
}

/** Decompressed pages kept for the next read, shared by every open file. */
export class EventPageCache {
  private readonly pages = new Map<number, HeldPage>()
  private size = 0
  private files = 0

  /** @param limit - returns the most text to keep. */
  constructor(private readonly limit: () => number) {}

  /**
   * Number a file.
   * @returns a number that tells its pages from those of other files.
   */
  register(): number { return this.files++ }

  /**
   * Return one page, reading it when it is not held.
   * @param file - number of the file.
   * @param index - position of the page in it.
   * @param read - returns the text of the page.
   * @returns the page.
   */
  page(file: number, index: number, read: () => Buffer): HeldPage {
    const key = file * 2 ** 32 + index
    let page = this.pages.get(key)
    if (page === undefined) {
      const text = read()
      const ends: number[] = [0]
      for (let end = text.indexOf(0x0A); end !== -1; end = text.indexOf(0x0A, end + 1)) ends.push(end + 1)
      page = { text, offsets: Uint32Array.from(ends), rows: [], size: text.length }
      this.size += page.size
    } else {
      this.pages.delete(key)
    }
    this.pages.set(key, page)
    this.evict(page)
    return page
  }

  /**
   * Account for an event parsed from a held page.
   * @param page - the page.
   * @param bytes - estimated size of the event.
   */
  grow(page: HeldPage, bytes: number): void {
    page.size += bytes
    this.size += bytes
    this.evict(page)
  }

  private evict(current: HeldPage): void {
    if (this.size <= this.limit()) return
    for (const [key, page] of this.pages) {
      if (page === current) continue
      this.pages.delete(key)
      this.size -= page.size
      if (this.size <= this.limit()) return
    }
  }
}

/**
 * Freeze one event and everything in it.
 * @param event - acyclic JSON.
 * @returns `event`.
 */
export function freeze(event: SessionEvent): SessionEvent {
  const pending: object[] = [event]
  for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
    Object.freeze(next)
    for (const value of Object.values(next)) if (typeof value === 'object' && value !== null) pending.push(value as object)
  }
  return event
}

/** Consecutive events in one file. Events are added at the end until {@link seal} makes the file a copy that can be opened again. */
export class EventPageFile implements SessionEventPages, SessionEventSink {
  length = 0
  /** Text of all events. */
  textBytes = 0
  surface: SessionSurfaceCheckpoint | undefined
  private readonly key: number
  private readonly names: string[] = []
  private readonly ids = new Map<string, number>()
  /** Type and {@link FIELDS} of each event. */
  private codes = new Uint16Array(1024)
  /** Per page: position of its first event, offset, stored length, and text length. */
  private readonly starts: number[] = []
  private readonly offsets: number[] = []
  private readonly sizes: number[] = []
  private readonly texts: number[] = []
  private readonly recent: (SessionEvent | undefined)[] = []
  private end = 0
  /** The last events, which no complete page holds yet. */
  private open: { events: SessionEvent[]; rows: string[]; bytes: number } = { events: [], rows: [], bytes: 0 }
  /** Events of the page written last, for readers that follow the writer. */
  private written: { readonly from: number; readonly events: readonly SessionEvent[] } = { from: 0, events: [] }

  private constructor(
    private readonly fd: number, private readonly cache: EventPageCache,
    /** Seq of the first event. */
    readonly firstSeq: number,
    /** Present until the file is in its final place. */
    private temporary: string | undefined,
  ) {
    this.key = cache.register()
    unreachable.register(this, fd)
  }

  /**
   * Create an empty file.
   * @param directory - private directory of the file; created when absent.
   * @param cache - holds pages that are read.
   * @param firstSeq - seq of the first event that will be added.
   * @returns the file, which disappears with its last reader unless {@link publish} is called.
   */
  static create(directory: string, cache: EventPageCache, firstSeq = 0): EventPageFile {
    mkdirSync(directory, { recursive: true, mode: 0o700 })
    const path = join(directory, `${TEMPORARY}${String(process.pid)}-${randomBytes(8).toString('hex')}`)
    return new EventPageFile(openSync(path, 'wx+', 0o600), cache, firstSeq, path)
  }

  /**
   * Test whether a directory entry is an unfinished file that a running process writes.
   * @param name - file name.
   * @returns false for other files, and for those that a process left when it ended.
   */
  static isBeingWritten(name: string): boolean {
    if (!name.startsWith(TEMPORARY)) return false
    try {
      return process.kill(Number(name.slice(TEMPORARY.length).split('-')[0]), 0)
    } catch (error: unknown) {
      return (error as NodeJS.ErrnoException).code === 'EPERM'
    }
  }

  /**
   * Open a finished file.
   * @param path - file completed by {@link publish}.
   * @param cache - holds pages that are read.
   * @returns the events with what {@link seal} stored beside them.
   * @throws when the file is incomplete or damaged.
   */
  static open(path: string, cache: EventPageCache): { readonly file: EventPageFile; readonly head: string; readonly state: Buffer } {
    const fd = openSync(path, 'r')
    const file = new EventPageFile(fd, cache, 0, undefined)
    const size = fstatSync(fd).size
    if (size < TRAILER_BYTES) throw file.unreadable()
    const trailer = file.bytes(size - TRAILER_BYTES, TRAILER_BYTES)
    if (trailer.toString('latin1', 0, MAGIC.length) !== MAGIC) throw file.unreadable()
    let end = size - TRAILER_BYTES
    const section = (length: number): Buffer => {
      end -= length
      if (end < 0) throw file.unreadable()
      return file.inflate(end, length)
    }
    const state = section(trailer.readUInt32LE(20))
    const codes = section(trailer.readUInt32LE(16))
    const { head, index } = JSON.parse(section(trailer.readUInt32LE(12)).toString('utf8')) as { head: string; index: FileIndex }
    file.length = index.length
    file.textBytes = index.textBytes
    file.names.push(...index.names)
    for (const start of index.starts) file.starts.push(start)
    for (const offset of index.offsets) file.offsets.push(offset)
    for (const size of index.sizes) file.sizes.push(size)
    for (const text of index.texts) file.texts.push(text)
    file.codes = new Uint16Array(index.length)
    codes.copy(Buffer.from(file.codes.buffer))
    file.end = end
    return { file, head, state }
  }

  /** Add the next event, which must be deeply frozen. */
  push(event: SessionEvent): void {
    const row = JSON.stringify(event)
    const { open } = this
    this.note(event)
    open.events.push(event)
    open.rows.push(row)
    open.bytes += Buffer.byteLength(row) + 1
    if (open.bytes >= PAGE_TEXT_BYTES || open.rows.length === PAGE_EVENTS) this.flush()
  }

  /**
   * Add events of another file.
   * @param other - file whose events continue this one.
   * @param from - position in `other` of the first event to add.
   * @returns steps of the copy; the caller may let other work run between them.
   */
  *append(other: EventPageFile, from: number): Generator<void, void, void> {
    let index = from
    while (index < other.length) {
      const page = other.pageOf(index)
      if (page === undefined || other.starts[page] !== index) {
        this.push(other.eventAt(index))
        index += 1
        continue
      }
      this.flush()
      const [offset, size] = [other.offsets[page] as number, other.sizes[page] as number]
      const next = other.starts[page + 1] ?? other.length - other.open.events.length
      this.starts.push(this.length)
      this.write(other.bytes(offset, size), other.texts[page] as number)
      for (; index < next; index++) {
        const code = other.codes[index] as number
        this.code(this.idOf(other.names[code >>> FIELD_BITS] as string), code & FIELD_MASK)
      }
      yield
    }
  }

  typeAt(index: number): string { return this.names[(this.codes[index] as number) >>> FIELD_BITS] as string }

  eventAt(index: number): SessionEvent {
    const { open } = this
    const held = index - (this.length - open.events.length)
    if (held >= 0) return open.events[held] as SessionEvent
    const written = this.written.events[index - this.written.from]
    if (written !== undefined) return written
    const seq = this.firstSeq + index
    const recent = this.recent[index % RECENT_EVENTS]
    if (recent?.seq === seq) return recent
    const event = this.stored(index, seq)
    this.recent[index % RECENT_EVENTS] = event
    return event
  }

  /**
   * Read a finished file.
   * @returns every event, held in memory.
   */
  readAll(): SessionEvent[] {
    return this.starts.flatMap((_, page) => this.inflate(this.offsets[page] as number, this.sizes[page] as number).toString('utf8')
      .split('\n').slice(0, -1).map(row => freeze(JSON.parse(row) as SessionEvent)))
  }

  /**
   * Finish the file.
   * @param head - text to store beside the events.
   * @param state - binary data to store beside the events.
   */
  seal(head: string, state: Buffer): void {
    this.flush()
    this.written = { from: 0, events: [] }
    const { length, textBytes, names, starts, offsets, sizes, texts } = this
    const index: FileIndex = { length, textBytes, names, starts, offsets, sizes, texts }
    const sections = [
      Buffer.from(JSON.stringify({ head, index })),
      Buffer.from(this.codes.buffer, this.codes.byteOffset, length * 2),
      state,
    ].map(section => zstdCompressSync(section, COMPRESS))
    const trailer = Buffer.alloc(TRAILER_BYTES)
    trailer.write(MAGIC, 0, 'latin1')
    sections.forEach((section, position) => { trailer.writeUInt32LE(section.length, 12 + position * 4) })
    let offset = this.end
    for (const part of [...sections, trailer]) {
      this.writeAt(part, offset)
      offset += part.length
    }
  }

  /**
   * Put a sealed file in its final place, replacing another one there.
   * @param path - final path in the directory of the file.
   */
  publish(path: string): void {
    if (this.temporary === undefined) return
    renameSync(this.temporary, path)
    this.temporary = undefined
  }

  /** Remove the name of an unfinished file; its events stay readable. */
  unlink(): void {
    if (this.temporary !== undefined) rmSync(this.temporary, { force: true })
    this.temporary = undefined
  }

  private stored(index: number, seq: number): SessionEvent {
    const code = this.codes[index] as number
    const type = this.names[code >>> FIELD_BITS] as string
    const row = (): SessionEvent => this.row(index)
    // The common combinations of fields read their page only when one of them is used.
    switch (code & FIELD_MASK) {
      case FIELDS.data:
        return Object.freeze({ type, seq, get time() { return row().time }, get data() { return row().data } }) as object as SessionEvent
      case FIELDS.append:
        return Object.freeze({
          type, seq, get time() { return row().time }, get data() { return row().data }, surfaceOp: 'append',
        }) as object as SessionEvent
      case FIELDS.appendWithSources:
        return Object.freeze({
          type, seq, get time() { return row().time }, get data() { return row().data },
          get sourceEventSeqs() { return row().sourceEventSeqs }, surfaceOp: 'append',
        }) as object as SessionEvent
      case FIELDS.replace:
        return Object.freeze({
          type, seq, get time() { return row().time }, get data() { return row().data }, get surfaceOp() { return row().surfaceOp },
        }) as object as SessionEvent
      case FIELDS.replaceWithSources:
        return Object.freeze({
          type, seq, get time() { return row().time }, get data() { return row().data },
          get sourceEventSeqs() { return row().sourceEventSeqs }, get surfaceOp() { return row().surfaceOp },
        }) as object as SessionEvent
      default:
        return row()
    }
  }

  private row(index: number): SessionEvent {
    const number = this.pageOf(index) as number
    const page = this.cache.page(this.key, number, () => this.inflate(this.offsets[number] as number, this.sizes[number] as number))
    const position = index - (this.starts[number] as number)
    const parsed = page.rows[position]
    if (parsed !== undefined) return parsed
    const [start, end] = [page.offsets[position], page.offsets[position + 1]]
    if (start === undefined || end === undefined) throw this.unreadable()
    const event = freeze(JSON.parse(page.text.toString('utf8', start, end)) as SessionEvent)
    page.rows[position] = event
    this.cache.grow(page, (end - start) * PARSED_EVENT_FACTOR)
    return event
  }

  /** Complete page that holds an event. */
  private pageOf(index: number): number | undefined {
    if (index >= this.length - this.open.events.length) return undefined
    let [low, high] = [0, this.starts.length - 1]
    while (low < high) {
      const middle = (low + high + 1) >>> 1
      if ((this.starts[middle] as number) <= index) low = middle
      else high = middle - 1
    }
    return low
  }

  private note(event: SessionEvent): void {
    const { surfaceOp, sourceEventSeqs }: { readonly surfaceOp?: unknown; readonly sourceEventSeqs?: unknown } = event
    const expected = 4 + (surfaceOp === undefined ? 0 : 1) + (sourceEventSeqs === undefined ? 0 : 1)
    let fields: number = FIELDS.other
    if (Object.keys(event).length === expected && (surfaceOp !== undefined || sourceEventSeqs === undefined)) {
      fields = FIELDS.data
      if (surfaceOp !== undefined) fields = surfaceOp === 'append' ? FIELDS.append : FIELDS.replace
      if (sourceEventSeqs !== undefined) fields += 1
    }
    this.code(this.idOf(event.type), fields)
  }

  private idOf(type: string): number {
    let id = this.ids.get(type)
    if (id === undefined) {
      id = this.names.push(type) - 1
      this.ids.set(type, id)
    }
    return id
  }

  private code(id: number, fields: number): void {
    if (this.length === this.codes.length) {
      const grown = new Uint16Array(this.codes.length * 2)
      grown.set(this.codes)
      this.codes = grown
    }
    this.codes[this.length] = id << FIELD_BITS | fields
    this.length += 1
  }

  private flush(): void {
    const { rows, bytes } = this.open
    if (rows.length === 0) return
    this.starts.push(this.length - rows.length)
    this.written = { from: this.length - rows.length, events: this.open.events }
    this.open = { events: [], rows: [], bytes: 0 }
    this.write(zstdCompressSync(`${rows.join('\n')}\n`, COMPRESS), bytes)
  }

  private write(page: Buffer, textBytes: number): void {
    this.textBytes += textBytes
    this.texts.push(textBytes)
    this.offsets.push(this.end)
    this.sizes.push(page.length)
    this.writeAt(page, this.end)
    this.end += page.length
  }

  private writeAt(bytes: Buffer, offset: number): void {
    for (let done = 0; done < bytes.length;) done += writeSync(this.fd, bytes, done, bytes.length - done, offset + done)
  }

  private inflate(offset: number, length: number): Buffer {
    const stored = this.bytes(offset, length)
    try {
      return zstdDecompressSync(stored)
    } catch (error: unknown) {
      throw this.unreadable(error)
    }
  }

  private bytes(offset: number, length: number): Buffer {
    const bytes = Buffer.allocUnsafe(length)
    try {
      for (let done = 0; done < length;) {
        const count = readSync(this.fd, bytes, done, length - done, offset + done)
        if (count === 0) throw this.unreadable()
        done += count
      }
    } catch (error: unknown) {
      throw error instanceof HarnessError ? error : this.unreadable(error)
    }
    return bytes
  }

  private unreadable(cause?: unknown): HarnessError {
    return new HarnessError(
      'a saved copy of session events cannot be read back; the stored session log is unaffected, reopen the session to read it',
      SESSION_EVENT_PAGE_UNREADABLE, cause === undefined ? undefined : { cause },
    )
  }
}

/** Positions stored with a finished file. */
interface FileIndex {
  readonly length: number
  readonly textBytes: number
  readonly names: readonly string[]
  readonly starts: readonly number[]
  readonly offsets: readonly number[]
  readonly sizes: readonly number[]
  readonly texts: readonly number[]
}
