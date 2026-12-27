/**
 * Prepares stored Sessions for a fast open while nothing else needs them.
 * @module @deepseek-ai/dsh-sparse-session/background
 */

import { setTimeout as sleep } from 'node:timers/promises'
import type { Context } from '@deepseek-ai/cordis'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { SESSION_COPY_NO_SPACE } from '@deepseek-ai/dsh-session-persistence'
import type { SessionLogReducerRegistration } from '@deepseek-ai/dsh-session-persistence'
import type {} from '@deepseek-ai/dsh-subagent-archive'
import type { MemoryBudget } from './memory.ts'

/** Milliseconds between two Sessions, and between two looks at memory that is short. */
const PAUSE_MS = 20
const SHORTAGE_MS = 10_000
/** Attempts per round for a Session whose log changed or could not be read. */
const ATTEMPTS = 2

/** Works through stored Sessions one after the other until it is stopped. */
export class BackgroundPreparation {
  private readonly stopped = new AbortController()
  /** Sessions waiting for their turn, in the order they will be prepared. */
  private readonly queue: SessionId[] = []
  /** The same Sessions as {@link queue}, for an O(1) duplicate check. */
  private readonly waiting = new Set<SessionId>()
  /** The Session being prepared now, if any. */
  private current: SessionId | undefined
  private running: Promise<void> | undefined

  /**
   * @param ctx - context providing the Session services.
   * @param registration - makes the copies.
   * @param memory - tells when to wait.
   */
  constructor(
    private readonly ctx: Context, private readonly registration: SessionLogReducerRegistration, private readonly memory: MemoryBudget,
  ) {}

  /**
   * Prepare every stored Session that is not archived, newest first.
   * @returns resolution after the round; it does not reject.
   */
  async prepareAll(): Promise<void> {
    const { signal } = this.stopped
    try {
      const stored = await this.ctx.sessionPersistence.list({ signal })
      await this.registration.prune(stored.map(({ header }) => header.id))
      const ids: SessionId[] = []
      for (const { header } of stored.toSorted((left, right) => right.header.createdAt - left.header.createdAt)) {
        if (this.isArchived(header.id)) continue
        // The Subagent Archive plugin owns archived-subagent state. Without that service, every subagent is prepared.
        if (header.origin === 'subagent' && await this.isArchivedSubagent(header.id)) continue
        ids.push(header.id)
      }
      // A Session that a Web open already started keeps its place at the front.
      for (const id of ids) { if (id !== this.current) this.enqueue(id) }
      if (ids.length > 0) this.ctx.logger.info(`sparse-session: preparing ${String(ids.length)} stored sessions in the background`)
      await this.run()
    } catch (error: unknown) {
      if (signal.aborted) return
      this.ctx.logger.warn(`sparse-session: stored sessions are not prepared in the background, so they open slower at first: ${String(error)}`)
    }
  }

  /**
   * Prepare one Session after those already waiting.
   * @param id - stored Session, for example one that was just closed.
   */
  add(id: SessionId): void {
    this.enqueue(id)
    void this.run()
  }

  /**
   * Prepare one Session before those already waiting, such as one a user just opened in the Web UI.
   * @param id - stored Session that was just opened.
   */
  prioritize(id: SessionId): void {
    // An archived Session stays out of background preparation, a live one needs no copy made for a later open, and the
    // copy of the Session being prepared is already what the open waits for.
    if (this.isArchived(id) || this.ctx.sessions.get(id) !== undefined || id === this.current) return
    if (this.waiting.has(id)) {
      const index = this.queue.indexOf(id)
      if (index === 0) {
        void this.run()
        return
      }
      this.queue.splice(index, 1)
    } else {
      this.waiting.add(id)
    }
    this.queue.unshift(id)
    void this.run()
  }

  /**
   * End the work.
   * @returns resolution once nothing runs any more.
   */
  async stop(): Promise<void> {
    this.stopped.abort()
    await this.running
  }

  private run(): Promise<void> {
    return this.running ??= this.work().finally(() => {
      this.running = undefined
      if (this.queue.length > 0 && !this.stopped.signal.aborted) void this.run()
    })
  }

  private async work(): Promise<void> {
    const { signal } = this.stopped
    const counts = { made: 0, present: 0, failed: 0 }
    const attempts = new Map<SessionId, number>()
    const started = performance.now()
    try {
      for (;;) {
        const id = this.queue.shift()
        if (id === undefined) break
        this.waiting.delete(id)
        this.current = id
        try {
          // A Session or subagent may be archived while it waits.
          if (this.isArchived(id)) continue
          if (await this.isArchivedSubagent(id)) continue
          while (!this.memory.hasRoom) await sleep(SHORTAGE_MS, undefined, { signal, ref: false })
          try {
            const prepared = await this.registration.prepare(id, { signal, isBackground: true })
            if (prepared !== undefined) counts[prepared.isRenewed ? 'made' : 'present'] += 1
          } catch (error: unknown) {
            signal.throwIfAborted()
            if ((error as { readonly code?: unknown }).code === SESSION_COPY_NO_SPACE) {
              this.queue.length = 0
              this.waiting.clear()
              this.ctx.logger.warn('sparse-session: no more sessions are prepared, because disk space is short; they open slower at first')
              break
            }
            const attempt = (attempts.get(id) ?? 0) + 1
            attempts.set(id, attempt)
            if (attempt < ATTEMPTS) {
              this.enqueue(id)
            } else {
              counts.failed += 1
              this.ctx.logger.warn(`sparse-session: session "${id}" was not prepared, so it opens like without the plugin: ${String(error)}`)
            }
          }
          await sleep(PAUSE_MS, undefined, { signal, ref: false })
        } finally {
          this.current = undefined
        }
      }
    } catch (error: unknown) {
      if (!signal.aborted) throw error
      return
    }
    if (counts.made + counts.failed === 0) return
    const seconds = ((performance.now() - started) / 1000).toFixed(1)
    this.ctx.logger.info(
      `sparse-session: ${String(counts.made)} sessions prepared in ${seconds} s, ${String(counts.present)} were ready, ${String(counts.failed)} failed`,
    )
  }

  private isArchived(id: SessionId): boolean {
    return this.ctx.get('workspaceRegistry')?.archivedSessionIds.includes(id) === true
  }

  /** Whether the Subagent Archive plugin reports this Session as an archived subagent. */
  private async isArchivedSubagent(id: SessionId): Promise<boolean> {
    const archive = this.ctx.get('subagentArchive')
    return archive !== undefined && await archive.isArchivedSubagent(id, this.stopped.signal)
  }

  /** Put one Session at the end of the waiting list unless it is already there. */
  private enqueue(id: SessionId): void {
    if (this.waiting.has(id)) return
    this.waiting.add(id)
    this.queue.push(id)
  }
}
