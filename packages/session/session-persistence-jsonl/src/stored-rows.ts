/**
 * Reads of one stored log that hold one slice of the file and one row at a
 * time, for logs that are too large to decode at once.
 * @module dsh-session-persistence-jsonl/stored-rows
 */

import { closeSync, fstatSync, openSync, readSync } from 'node:fs'
import { scheduler } from 'node:timers/promises'
import { crc32 } from 'node:zlib'
import { HarnessError } from '@deepseek-ai/dsh-llm'
import type { SessionEvent, SessionHeader } from '@deepseek-ai/dsh-session'
import type { StoredLogPosition } from '@deepseek-ai/dsh-session-persistence'
import { createRowDecoder } from './format.ts'
import type { JsonlCompression } from './format.ts'
import { createZstdFrameDecoder, zstdFrameEnd } from './zstd.ts'
import type { ZstdByteSource } from './zstd.ts'

/** Bytes of the file that are in memory at once. */
const SLICE_BYTES = 1024 * 1024
/** Milliseconds a cooperative read decodes before it lets other work run. */
const READ_YIELD_INTERVAL_MS = 50

/** Decoding stopped because it would hold more text than the registered reducer allows. */
export class DecodedLogLimitError extends HarnessError {
  /** @param limit - allowed bytes of decoded log text. */
  constructor(readonly limit: number) {
    super(`the decoded log exceeds ${String(limit)} bytes`, 'DECODED_LOG_LIMIT')
    this.name = 'DecodedLogLimitError'
  }
}

/** The first `length` bytes of an open file, read through one slice. */
class FileWindow implements ZstdByteSource {
  private start = 0
  private bytes: Buffer = Buffer.alloc(0)

  /**
   * @param fd - open file.
   * @param length - bytes to expose; later appends stay out of view.
   */
  constructor(private readonly fd: number, readonly length: number) {}

  readUInt8(offset: number): number { return this.at(offset, 1).readUInt8(0) }
  readUInt32LE(offset: number): number { return this.at(offset, 4).readUInt32LE(0) }
  readUIntLE(offset: number, byteLength: number): number { return this.at(offset, byteLength).readUIntLE(0, byteLength) }

  /**
   * Read a range in order.
   * @param start - first byte.
   * @param end - exclusive end.
   * @returns pieces of the range, each valid until the window is used again.
   */
  *slices(start: number, end: number): Generator<Buffer, void, void> {
    for (let offset = start; offset < end;) {
      const piece = this.at(offset, 1).subarray(0, end - offset)
      offset += piece.length
      yield piece
    }
  }

  /** Bytes from `offset` to the end of the window, which holds at least `count` of them. */
  private at(offset: number, count: number): Buffer {
    if (offset < this.start || offset + count > this.start + this.bytes.length) {
      const wanted = Math.min(SLICE_BYTES, this.length - offset)
      const buffer = this.bytes.length === SLICE_BYTES ? this.bytes : Buffer.allocUnsafe(SLICE_BYTES)
      let read = 0
      while (read < wanted) {
        const bytes = readSync(this.fd, buffer, read, wanted - read, offset + read)
        if (bytes === 0) throw /* plain-error: The caller discards what it read. */ new Error('the stored file became shorter while it was read')
        read += bytes
      }
      this.start = offset
      this.bytes = buffer.subarray(0, wanted)
    }
    return this.bytes.subarray(offset - this.start)
  }
}

/** Joins the pieces of rows that cross slice boundaries. */
class LineAssembler {
  private fragments: Buffer[] = []
  private fragmentBytes = 0

  constructor(private readonly limit: number) {}

  /** Whether an incomplete line is held. */
  get pending(): boolean { return this.fragmentBytes > 0 }

  /**
   * Add bytes and report every line they complete.
   * @param chunk - bytes that follow the previous ones.
   * @param line - receives each line without its newline.
   * @throws {DecodedLogLimitError} when one line exceeds the limit.
   */
  write(chunk: Buffer, line: (bytes: Buffer) => void): void {
    let start = 0
    for (let newline = chunk.indexOf(0x0A); newline !== -1; newline = chunk.indexOf(0x0A, start)) {
      const last = chunk.subarray(start, newline)
      start = newline + 1
      if (this.fragments.length === 0) {
        line(last)
        continue
      }
      const whole = Buffer.concat([...this.fragments, last], this.fragmentBytes + last.length)
      this.fragments = []
      this.fragmentBytes = 0
      line(whole)
    }
    if (start === chunk.length) return
    this.fragments.push(Buffer.from(chunk.subarray(start)))
    this.fragmentBytes += chunk.length - start
    if (this.fragmentBytes > this.limit) throw new DecodedLogLimitError(this.limit)
  }
}

/** How rows are read. */
export interface StoredRowOptions {
  readonly compression: JsonlCompression
  /** Largest single row in bytes. */
  readonly limit: number
}

/**
 * Decode the complete rows of an open stored log one after the other. The
 * generator pauses after each slice, so a caller may let other work run.
 * An incomplete end of the file, as a crash leaves it, is not read.
 * @param fd - open file.
 * @param length - bytes of the file to read.
 * @param options - encoding and row limit.
 * @param visit - receives each complete event, not frozen; return false to stop reading.
 * @returns the position after the last complete row.
 * @throws when complete bytes are not a valid current log.
 */
function* decodeRows(
  fd: number, length: number, { compression, limit }: StoredRowOptions, visit: (event: SessionEvent) => boolean,
): Generator<void, StoredLogPosition, void> {
  const file = new FileWindow(fd, length)
  const lines = new LineAssembler(limit)
  let eventCount = 0
  const reading = { stopped: false }
  let decode: ((line: Buffer) => void) | undefined
  const accept = (line: Buffer): void => {
    if (decode === undefined) {
      decode = createRowDecoder(line, (event) => {
        eventCount += 1
        reading.stopped = !visit(event)
      })
    } else if (!reading.stopped) {
      decode(line)
    }
  }
  let byteLength = 0
  let checksum = 0

  if (compression === 'none') {
    // Bytes after the last newline so far belong to the position only once their line is complete.
    let open: Buffer[] = []
    for (const slice of file.slices(0, length)) {
      lines.write(slice, accept)
      const complete = slice.lastIndexOf(0x0A) + 1
      if (complete > 0) {
        for (const bytes of open) checksum = crc32(bytes, checksum)
        checksum = crc32(slice.subarray(0, complete), checksum)
        byteLength += open.reduce((sum, bytes) => sum + bytes.length, 0) + complete
        open = []
      }
      if (complete < slice.length) open.push(Buffer.from(slice.subarray(complete)))
      if (reading.stopped) break
      yield
    }
    return { eventCount, byteLength, checksum }
  }

  const decoder = createZstdFrameDecoder()
  try {
    for (let end = zstdFrameEnd(file, 0); end !== undefined; end = byteLength < length ? zstdFrameEnd(file, byteLength) : undefined) {
      const frame = file.slices(byteLength, end)
      const checked = function* (): Generator<Buffer, void, void> {
        for (const slice of frame) {
          checksum = crc32(slice, checksum)
          yield slice
        }
      }
      for (const plaintext of decoder.decodeSlices(checked())) {
        lines.write(plaintext, accept)
        yield
      }
      if (lines.pending) throw /* plain-error: The caller names the damaged file. */ new Error('corrupt Zstandard session log: complete frame contains a torn JSONL record')
      byteLength = end
      if (reading.stopped) break
    }
    return { eventCount, byteLength, checksum }
  } finally {
    decoder.close()
  }
}

/**
 * Test whether the text of a stored log of any format exceeds a size, without keeping or parsing it.
 * @param path - stored file.
 * @param options - encoding, and the size in bytes as the limit.
 * @param signal - optional cancellation.
 * @returns whether the text is larger than the limit.
 */
export async function exceedsDecodedSize(path: string, options: StoredRowOptions, signal?: AbortSignal): Promise<boolean> {
  const { compression, limit } = options
  const fd = openSync(path, 'r')
  const decoder = createZstdFrameDecoder()
  try {
    const length = fstatSync(fd).size
    if (compression === 'none' || length > limit) return length > limit
    const file = new FileWindow(fd, length)
    let bytes = 0
    let deadline = performance.now() + READ_YIELD_INTERVAL_MS
    for (let start = 0; start < length;) {
      const end = zstdFrameEnd(file, start)
      if (end === undefined) break
      for (const plaintext of decoder.decodeSlices(file.slices(start, end))) {
        bytes += plaintext.length
        if (bytes > limit) return true
        if (performance.now() < deadline) continue
        await scheduler.yield()
        signal?.throwIfAborted()
        deadline = performance.now() + READ_YIELD_INTERVAL_MS
      }
      start = end
    }
    return false
  } finally {
    decoder.close()
    closeSync(fd)
  }
}

/** An open stored log that can be read from its start any number of times; every read covers the same bytes. */
export class StoredRowReader {
  private constructor(
    private readonly fd: number, private readonly length: number, private readonly options: StoredRowOptions,
    /** Header of the log. */
    readonly header: SessionHeader,
  ) {}

  /**
   * Open a stored log of the current format.
   * @param path - stored file.
   * @param options - encoding and row limit.
   * @param parseHeader - interprets the header line, including its newline.
   * @returns the reader, which holds the file open until {@link close}.
   */
  static open(path: string, options: StoredRowOptions, parseHeader: (line: Buffer) => SessionHeader): StoredRowReader {
    const fd = openSync(path, 'r')
    try {
      const length = fstatSync(fd).size
      return new StoredRowReader(fd, length, options, parseHeader(readHeaderUnit(fd, length, options.compression).line))
    } catch (error: unknown) {
      closeSync(fd)
      throw error
    }
  }

  /**
   * Read every complete event, letting other work run in between.
   * @param visit - receives each event in order; return false to stop.
   * @param signal - optional cancellation.
   * @returns the position after the last complete row.
   */
  async read(visit: (event: SessionEvent) => boolean, signal?: AbortSignal): Promise<StoredLogPosition> {
    const rows = decodeRows(this.fd, this.length, this.options, visit)
    try {
      let deadline = performance.now() + READ_YIELD_INTERVAL_MS
      for (let step = rows.next(); ; step = rows.next()) {
        if (step.done === true) return step.value
        if (performance.now() < deadline) continue
        await scheduler.yield()
        signal?.throwIfAborted()
        deadline = performance.now() + READ_YIELD_INTERVAL_MS
      }
    } finally {
      rows.return(undefined as never)
    }
  }

  /**
   * Read events without letting other work run.
   * @param visit - receives each event in order; return false to stop.
   */
  readSync(visit: (event: SessionEvent) => boolean): void {
    for (const _slice of decodeRows(this.fd, this.length, this.options, visit)) { /* The visitor receives the events. */ }
  }

  /** Close the file. */
  close(): void { closeSync(this.fd) }
}

/** The header row and the bytes that store it. */
function readHeaderUnit(fd: number, length: number, compression: JsonlCompression): { readonly line: Buffer; readonly stored: Buffer } {
  const file = new FileWindow(fd, length)
  if (compression === 'zstd') {
    const end = length === 0 ? undefined : zstdFrameEnd(file, 0)
    if (end === undefined) throw /* plain-error: The caller names the damaged file. */ new Error('empty or header-less Zstandard session log')
    const stored = Buffer.concat([...file.slices(0, end)].map(slice => Buffer.from(slice)))
    const decoder = createZstdFrameDecoder()
    try {
      return { stored, line: Buffer.concat([...decoder.decodeSlices([stored])].map(chunk => Buffer.from(chunk))) }
    } finally {
      decoder.close()
    }
  }
  const [first = Buffer.alloc(0)] = file.slices(0, length)
  const line = Buffer.from(first.subarray(0, first.indexOf(0x0A) + 1))
  if (line.length === 0) throw /* plain-error: The caller names the damaged file. */ new Error('empty or header-less session log')
  return { stored: line, line }
}

/**
 * Read what a saved copy of a stored prefix leaves to decode: the header and the bytes after the prefix.
 * @param fd - open stored file.
 * @param length - bytes of the file to consider.
 * @param position - prefix the copy stands for.
 * @param options - encoding and most bytes to read after the prefix.
 * @param signal - optional cancellation.
 * @returns the header unit followed by the rest, and the length of the header unit.
 * @throws when the prefix is not the one the copy stands for.
 * @throws {DecodedLogLimitError} when the rest alone exceeds the limit.
 */
export async function readAfterPrefix(
  fd: number, length: number, position: StoredLogPosition, options: StoredRowOptions, signal?: AbortSignal,
): Promise<{ readonly buffer: Buffer; readonly headerBytes: number }> {
  const { compression, limit } = options
  const mismatch = 'its position does not match the stored file'
  if (position.byteLength > length) throw /* plain-error: The caller discards the copy. */ new Error(mismatch)
  const file = new FileWindow(fd, length)
  let checksum = 0
  let deadline = performance.now() + READ_YIELD_INTERVAL_MS
  for (const slice of file.slices(0, position.byteLength)) {
    checksum = crc32(slice, checksum)
    if (performance.now() < deadline) continue
    await scheduler.yield()
    signal?.throwIfAborted()
    deadline = performance.now() + READ_YIELD_INTERVAL_MS
  }
  if (checksum !== position.checksum) throw /* plain-error: The caller discards the copy. */ new Error(mismatch)
  if (length - position.byteLength > limit) throw new DecodedLogLimitError(limit)
  const { stored } = readHeaderUnit(fd, length, compression)
  const rest = [...file.slices(position.byteLength, length)].map(slice => Buffer.from(slice))
  return { buffer: Buffer.concat([stored, ...rest]), headerBytes: stored.length }
}
