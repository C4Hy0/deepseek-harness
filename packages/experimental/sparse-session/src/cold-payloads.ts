/**
 * Private temporary storage for event payloads that left memory: a file per
 * Session data object, and events whose `data` property reads from it.
 * @module @deepseek-ai/dsh-sparse-session/cold-payloads
 */

import { randomUUID } from 'node:crypto'
import { closeSync, mkdirSync, openSync, readSync, unlinkSync, write } from 'node:fs'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { crc32 } from 'node:zlib'
import { HarnessError } from '@deepseek-ai/dsh-error'
import type { SessionEvent, SessionId, SessionSeq } from '@deepseek-ai/dsh-session'
import { deepFreeze } from '@deepseek-ai/dsh-util-values'

/** `HarnessError` code with which reading `data` of an offloaded event fails when its stored bytes cannot be read back unchanged. */
export const SPARSE_SESSION_PAYLOAD_UNREADABLE = 'SPARSE_SESSION_PAYLOAD_UNREADABLE'

const writeAt = promisify(write)

/**
 * Closes a payload file once nothing can read it any more. Offloaded events
 * outlive the plugin and the Session's close, because every view of Session
 * data stays readable, so only collection of the last reader ends the file.
 */
const unreachableFiles = new FinalizationRegistry<number>((fd) => { closeSync(fd) })

/** One payload to store: the event it belongs to and its serialized `data`. */
export interface SerializedPayload {
  readonly event: SessionEvent
  readonly json: string
}

/** Position and checksum of one stored payload. */
interface StoredPayload {
  readonly offset: number
  readonly length: number
  readonly checksum: number
}

/** Numbers the index keeps per seq: offset, byte length, and checksum. */
const INDEX_FIELDS = 3

/** Payload positions by seq in one numeric array. */
class PayloadIndex {
  private fields = new Float64Array(0)

  /** Read the position of a stored payload; only events built after {@link set} ask for theirs. */
  get(seq: SessionSeq): StoredPayload {
    const base = seq * INDEX_FIELDS
    return { offset: this.fields[base] as number, length: this.fields[base + 1] as number, checksum: this.fields[base + 2] as number }
  }

  set(seq: SessionSeq, payload: StoredPayload): void {
    const base = seq * INDEX_FIELDS
    if (base >= this.fields.length) {
      const grown = new Float64Array(Math.max(base + INDEX_FIELDS, this.fields.length * 2))
      grown.set(this.fields)
      this.fields = grown
    }
    this.fields.set([payload.offset, payload.length, payload.checksum], base)
  }
}

/**
 * Whether an event's payload is already read on demand instead of held in memory.
 * @param event - any committed Session event.
 * @returns true for an event {@link ColdPayloads.store} returned.
 */
export function isOffloaded(event: SessionEvent): boolean {
  return Object.getOwnPropertyDescriptor(event, 'data')?.get !== undefined
}

/**
 * The offloaded payloads of one Session data object. The backing file is
 * created on the first store and unlinked before a payload is written, so its
 * content is reachable only through this process and disappears with it. It
 * holds copies: the stored Session log is neither read nor written here.
 */
export class ColdPayloads {
  /** Descriptor of the file; set by the first {@link store}, before any event reads from it. */
  private fd: number | undefined
  private end = 0
  private readonly index = new PayloadIndex()
  /** Recently read payloads in least-recently-used order, bounded by `readCacheBytes` of serialized size. */
  private readonly recent = new Map<SessionSeq, { readonly data: SessionEvent['data']; readonly length: number }>()
  private recentBytes = 0
  /** The `data` property every offloaded event of this object shares. */
  private readonly property: PropertyDescriptor

  /**
   * @param sessionId - Session named in read failures.
   * @param directory - directory the file is created in; created when absent.
   * @param readCacheBytes - most serialized bytes of read payloads kept in memory; the latest one always stays.
   */
  constructor(
    private readonly sessionId: SessionId,
    private readonly directory: string,
    private readonly readCacheBytes: number,
  ) {
    const read = (seq: SessionSeq): SessionEvent['data'] => this.read(seq)
    this.property = {
      enumerable: true,
      get(this: SessionEvent) { return read(this.seq) },
    }
  }

  /**
   * Store payloads and build the events that read them back. Calls must not
   * overlap. A failed call stores nothing that an event refers to.
   * @param payloads - committed events with their serialized `data`.
   * @returns one deeply frozen event per payload, equal to the original in every property.
   * @throws the file system error when the file cannot be created or written.
   */
  async store(payloads: readonly SerializedPayload[]): Promise<SessionEvent[]> {
    const fd = this.fd ??= this.createFile()
    const chunks = payloads.map(({ json }) => Buffer.from(json, 'utf8'))
    const bytes = Buffer.concat(chunks)
    for (let written = 0; written < bytes.length;) {
      const { bytesWritten } = await writeAt(fd, bytes, written, bytes.length - written, this.end + written)
      written += bytesWritten
    }
    return payloads.map(({ event }, position) => {
      // oxlint-disable-next-line typescript/no-non-null-assertion -- one chunk per payload
      const chunk = chunks[position]!
      this.index.set(event.seq, { offset: this.end, length: chunk.length, checksum: crc32(chunk) })
      this.end += chunk.length
      return this.eventReadingFromFile(event)
    })
  }

  /** Create the file under a random name readable by this user only and remove the name again. */
  private createFile(): number {
    mkdirSync(this.directory, { recursive: true, mode: 0o700 })
    const path = join(this.directory, `${randomUUID()}.payloads`)
    const fd = openSync(path, 'wx+', 0o600)
    unreachableFiles.register(this, fd)
    unlinkSync(path)
    return fd
  }

  /** Copy the envelope in property order, with `data` read on demand. */
  private eventReadingFromFile(event: SessionEvent): SessionEvent {
    const copy = {}
    for (const [key, property] of Object.entries(Object.getOwnPropertyDescriptors(event))) {
      Object.defineProperty(copy, key, key === 'data' ? this.property : property)
    }
    return Object.freeze(copy) as SessionEvent
  }

  private read(seq: SessionSeq): SessionEvent['data'] {
    const cached = this.recent.get(seq)
    if (cached !== undefined) {
      this.recent.delete(seq)
      this.recent.set(seq, cached)
      return cached.data
    }
    const { data, length } = this.load(seq)
    this.recent.set(seq, { data, length })
    this.recentBytes += length
    for (const [oldest, entry] of this.recent) {
      if (this.recentBytes <= this.readCacheBytes || oldest === seq) break
      this.recent.delete(oldest)
      this.recentBytes -= entry.length
    }
    return data
  }

  /** Read, verify, and parse one payload; the caller gets the value it stored or an error, never different content. */
  private load(seq: SessionSeq): { data: SessionEvent['data']; length: number } {
    const stored = this.index.get(seq)
    const bytes = Buffer.allocUnsafe(stored.length)
    try {
      for (let done = 0; done < stored.length;) {
        const count = readSync(this.fd as number, bytes, done, stored.length - done, stored.offset + done)
        if (count === 0) throw this.unreadable(seq)
        done += count
      }
    } catch (error: unknown) {
      throw error instanceof HarnessError ? error : this.unreadable(seq, error)
    }
    if (crc32(bytes) !== stored.checksum) throw this.unreadable(seq)
    return { data: deepFreeze(JSON.parse(bytes.toString('utf8')) as SessionEvent['data']), length: stored.length }
  }

  private unreadable(seq: SessionSeq, cause?: unknown): HarnessError {
    return new HarnessError(
      `sparse-session: the offloaded payload of event ${String(seq)} in session "${this.sessionId}" cannot be read back; `
      + 'the stored session log is unaffected, reopen the session to read it',
      SPARSE_SESSION_PAYLOAD_UNREADABLE,
      cause === undefined ? undefined : { cause },
    )
  }
}
