/**
 * Reads of one stored log that hold one slice of the file and one row at a
 * time, for logs that are too large to decode at once.
 * @module dsh-session-persistence-jsonl/stored-rows
 */

import { closeSync, fstatSync, openSync, readSync } from 'node:fs'
import { HarnessError } from '@deepseek-ai/dsh-llm'
import type { SessionEvent, SessionHeader } from '@deepseek-ai/dsh-session'
import { freeze } from './event-pages.ts'
import { createRowDecoder } from './format.ts'
import type { JsonlCompression } from './format.ts'
import type { Pace } from './pace.ts'
import { createZstdFrameDecoder, zstdFrameEnd } from './zstd.ts'
import type { ZstdByteSource } from './zstd.ts'

/** Bytes of the file that are in memory at once. */
const SLICE_BYTES = 1024 * 1024
/** Bytes read at once to find the end of a frame, which skips most of them. */
const PROBE_BYTES = 4096

/** Decoding stopped because it would hold more text than the registered reducer allows. */
export class DecodedLogLimitError extends HarnessError {
  /** @param limit - allowed bytes of decoded log text. */
  constructor(readonly limit: number) {
    super(`the decoded log exceeds ${String(limit)} bytes`, 'DECODED_LOG_LIMIT')
    this.name = 'DecodedLogLimitError'
  }
}

/** The first `length` bytes of an open file, read through one slice. */
export class FileWindow implements ZstdByteSource {
  private start = 0
  private bytes: Buffer = Buffer.alloc(0)

  /**
   * @param fd - open file.
   * @param length - bytes to expose; later appends stay out of view.
   * @param sliceBytes - bytes read at once.
   */
  constructor(private readonly fd: number, readonly length: number, private readonly sliceBytes = SLICE_BYTES) {}

  /**
   * Open a second window for finding frame ends.
   * @returns a window over the same bytes that reads less at once.
   */
  probe(): FileWindow { return new FileWindow(this.fd, this.length, PROBE_BYTES) }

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
      const wanted = Math.min(this.sliceBytes, this.length - offset)
      const buffer = this.bytes.length === this.sliceBytes ? this.bytes : Buffer.allocUnsafe(this.sliceBytes)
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

  /**
   * Add bytes and report every line they complete.
   * @param chunk - bytes that follow the previous ones.
   * @param line - receives each line without its newline.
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
  }
}

/** What to measure. */
export interface StoredRowOptions {
  readonly compression: JsonlCompression
  /** Bytes of text. */
  readonly limit: number
}

/**
 * Decode the complete rows of an open stored log one after the other. The
 * generator pauses after each slice, so a caller may let other work run.
 * An incomplete end of the file, as a crash leaves it, is not read.
 * @param fd - open file.
 * @param length - bytes of the file to read.
 * @param compression - encoding.
 * @param visit - receives each complete event; return false to stop reading.
 * @throws when complete bytes are not a valid current log.
 */
function* decodeRows(
  fd: number, length: number, compression: JsonlCompression, visit: (event: SessionEvent) => boolean,
): Generator<void, void, void> {
  const file = new FileWindow(fd, length)
  const lines = new LineAssembler()
  const reading = { stopped: false }
  let decode: ((line: Buffer) => void) | undefined
  const accept = (line: Buffer): void => {
    if (decode === undefined) decode = createRowDecoder(line, (event) => { reading.stopped = !visit(freeze(event)) })
    else if (!reading.stopped) decode(line)
  }
  if (compression === 'none') {
    for (const slice of file.slices(0, length)) {
      lines.write(slice, accept)
      if (reading.stopped) return
      yield
    }
    return
  }
  const probe = file.probe()
  const decoder = createZstdFrameDecoder()
  try {
    let offset = 0
    while (offset < length && !reading.stopped) {
      const end = zstdFrameEnd(probe, offset)
      if (end === undefined) return
      for (const plaintext of decoder.decodeSlices(file.slices(offset, end))) {
        lines.write(plaintext, accept)
        yield
      }
      offset = end
    }
  } finally {
    decoder.close()
  }
}

/**
 * Test whether the text of a stored log of any format exceeds a size, without keeping or parsing it.
 * @param path - stored file.
 * @param options - encoding, and the size in bytes as the limit.
 * @param pace - divides the work.
 * @returns whether the text is larger than the limit.
 */
export async function exceedsDecodedSize(path: string, options: StoredRowOptions, pace: Pace): Promise<boolean> {
  const { compression, limit } = options
  const fd = openSync(path, 'r')
  const decoder = createZstdFrameDecoder()
  try {
    const length = fstatSync(fd).size
    if (compression === 'none' || length > limit) return length > limit
    const file = new FileWindow(fd, length)
    const probe = file.probe()
    let bytes = 0
    for (let start = 0; start < length;) {
      const end = zstdFrameEnd(probe, start)
      if (end === undefined) break
      for (const plaintext of decoder.decodeSlices(file.slices(start, end))) {
        bytes += plaintext.length
        if (bytes > limit) return true
        if (pace.isDue) await pace.rest()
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
    private readonly fd: number, private readonly length: number, private readonly compression: JsonlCompression,
    /** Header of the log. */
    readonly header: SessionHeader,
  ) {}

  /**
   * Open a stored log of the current format.
   * @param path - stored file.
   * @param compression - encoding.
   * @param parseHeader - interprets the header line, including its newline.
   * @returns the reader, which holds the file open until {@link close}.
   */
  static open(path: string, compression: JsonlCompression, parseHeader: (line: Buffer) => SessionHeader): StoredRowReader {
    const fd = openSync(path, 'r')
    try {
      const length = fstatSync(fd).size
      return new StoredRowReader(fd, length, compression, parseHeader(readHeaderUnit(fd, length, compression).line))
    } catch (error: unknown) {
      closeSync(fd)
      throw error
    }
  }

  /**
   * Read events without letting other work run.
   * @param visit - receives each event in order; return false to stop.
   */
  readSync(visit: (event: SessionEvent) => boolean): void {
    for (const _slice of decodeRows(this.fd, this.length, this.compression, visit)) { /* The visitor receives the events. */ }
  }

  /**
   * Read events in steps between which other work may run.
   * @param visit - receives each event in order; return false to stop.
   * @param pace - divides the work.
   */
  async read(visit: (event: SessionEvent) => boolean, pace: Pace): Promise<void> {
    await pace.run(decodeRows(this.fd, this.length, this.compression, visit))
  }

  /** Close the file. */
  close(): void { closeSync(this.fd) }
}

/**
 * Read the header of a stored log.
 * @param fd - open stored file.
 * @param length - bytes of the file.
 * @param compression - encoding.
 * @returns the header row with its newline, and the bytes that store it.
 * @throws when the file holds no complete header.
 */
export function readHeaderUnit(
  fd: number, length: number, compression: JsonlCompression,
): { readonly line: Buffer; readonly stored: Buffer } {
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
