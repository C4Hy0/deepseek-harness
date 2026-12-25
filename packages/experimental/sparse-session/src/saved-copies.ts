/**
 * Saved reduced logs: one compressed file per Session in the plugin's own
 * directory. A copy only speeds up opening; the stored Session log stays the
 * source, and a missing, foreign, or damaged copy is ignored.
 * @module @deepseek-ai/dsh-sparse-session/saved-copies
 */

import { createHash } from 'node:crypto'
import { readdir, readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { constants, zstdCompress, zstdDecompress } from 'node:zlib'
import { z } from 'zod'
import { writeFileAtomic } from '@deepseek-ai/dsh-atomic-write'
import { SESSION_FORMAT_VERSION, SessionLogOffset, SessionSeq } from '@deepseek-ai/dsh-session'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { SavedReducedLog, SessionAccess } from '@deepseek-ai/dsh-session-persistence'

const compress = promisify(zstdCompress)
const decompress = promisify(zstdDecompress)
const SUFFIX = '.reduced.zst'

const count = z.number().int().nonnegative()
/** First line of a copy; the encoded event rows follow it. */
const headSchema = z.object({
  /** Release and Session format that produced the copy; another one may fold states differently. */
  producer: z.string(),
  id: z.string(),
  /** Most demanding access the copy suits: `write` when it was taken from a live Session with its Agent's states. */
  access: z.enum(['read', 'write']),
  position: z.object({ eventCount: count, byteLength: count, checksum: count }).strict(),
  reduction: z.object({
    historyStart: count,
    states: z.record(z.string(), z.object({ ver: count, seq: z.number().int().min(-1), val: z.unknown() }).strict()),
    foldableStates: z.array(z.string()),
  }).strict(),
}).strict()

/** The directory of saved copies. */
export class SavedCopies {
  private readonly producer: string
  /** Latest write or removal per Session, so that they take effect in call order. */
  private readonly pending = new Map<SessionId, Promise<void>>()
  /** Access that the copy of each Session suits, as far as this process read or wrote it. */
  private readonly access = new Map<SessionId, SessionAccess>()

  /**
   * @param directory - directory of the copies; created with the first one.
   * @param release - version of this plugin.
   */
  constructor(private readonly directory: string, release: string) {
    this.producer = `${release}/${String(SESSION_FORMAT_VERSION)}`
  }

  /**
   * Read the copy of one Session.
   * @param id - Session to look up.
   * @param access - access the copy must suit.
   * @returns the copy, or undefined when none suits.
   * @throws when the file cannot be read or decompressed.
   */
  async load(id: SessionId, access: SessionAccess): Promise<SavedReducedLog | undefined> {
    await this.pending.get(id)
    let file: Buffer
    try {
      file = await readFile(this.path(id))
    } catch (error: unknown) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
      throw error
    }
    const bytes = await decompress(file)
    const headEnd = bytes.indexOf(0x0A)
    const head = headSchema.parse(JSON.parse(bytes.toString('utf8', 0, headEnd)))
    if (head.producer !== this.producer || head.id !== id) return undefined
    this.access.set(id, head.access)
    if (access === 'write' && head.access !== 'write') return undefined
    const { historyStart, states, foldableStates } = head.reduction
    return {
      position: head.position,
      rows: bytes.subarray(headEnd + 1),
      reduction: {
        historyStart: SessionLogOffset(historyStart),
        states: Object.fromEntries(Object.entries(states).map(([key, { ver, seq, val }]) =>
          [key, { ver, seq: seq === -1 ? -1 : SessionSeq(seq), val }])),
        foldableStates,
      },
    }
  }

  /**
   * Replace the copy of one Session.
   * @param id - Session the copy belongs to.
   * @param access - most demanding access the copy suits.
   * @param copy - reduced rows, the stored prefix they stand for, and their reduction.
   * @returns resolution once the copy is in place.
   */
  save(id: SessionId, access: SessionAccess, copy: SavedReducedLog): Promise<void> {
    return this.enqueue(id, async () => {
      const head = `${JSON.stringify({ producer: this.producer, id, access, position: copy.position, reduction: copy.reduction })}\n`
      const bytes = await compress(Buffer.concat([Buffer.from(head), copy.rows]), { params: { [constants.ZSTD_c_checksumFlag]: 1 } })
      await writeFileAtomic(this.path(id), bytes, { mode: 0o600, dirMode: 0o700 })
      this.access.set(id, access)
    })
  }

  /**
   * Report what the copy of one Session is good for.
   * @param id - Session to look up.
   * @returns the most demanding access, or undefined when this process neither read nor wrote a copy.
   */
  suits(id: SessionId): SessionAccess | undefined {
    return this.access.get(id)
  }

  /**
   * Remove the copy of one Session.
   * @param id - Session whose copy is removed.
   * @returns resolution once no copy is left.
   */
  remove(id: SessionId): Promise<void> {
    this.access.delete(id)
    return this.enqueue(id, () => rm(this.path(id), { force: true }))
  }

  /**
   * Remove files that belong to none of the given Sessions, such as copies of Sessions deleted while the plugin was off.
   * @param ids - every stored Session.
   */
  async prune(ids: Iterable<SessionId>): Promise<void> {
    const known = new Set([...ids].map(id => fileName(id)))
    let names: string[]
    try {
      names = await readdir(this.directory)
    } catch (error: unknown) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
      throw error
    }
    await Promise.all(names.filter(name => !known.has(name)).map(name => rm(join(this.directory, name), { force: true, recursive: true })))
  }

  private path(id: SessionId): string {
    return join(this.directory, fileName(id))
  }

  private enqueue(id: SessionId, operation: () => Promise<void>): Promise<void> {
    const run = (this.pending.get(id) ?? Promise.resolve()).then(operation)
    const settled = run.catch(() => undefined).then(() => {
      if (this.pending.get(id) === settled) this.pending.delete(id)
    })
    this.pending.set(id, settled)
    return run
  }
}

/** File name of one Session's copy; a digest, because Session ids may contain any character. */
function fileName(id: SessionId): string {
  return `${createHash('sha256').update(id).digest('hex').slice(0, 40)}${SUFFIX}`
}
