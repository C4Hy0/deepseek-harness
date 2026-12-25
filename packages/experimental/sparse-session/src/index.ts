/**
 * Keeps in memory only the Session events an Agent's context uses. Payloads of
 * other events move to a private temporary file and are read back on demand;
 * the stored Session log is never read or written by this plugin.
 * @see [What stays in memory](../README.md#what-stays-in-memory)
 * @module @deepseek-ai/dsh-sparse-session
 */

import type { Context } from '@deepseek-ai/cordis'
import Schema from '@deepseek-ai/schemastery'
import { isReplacementSurfaceEvent } from '@deepseek-ai/dsh-session'
import type { Session, SessionEvent, SessionId } from '@deepseek-ai/dsh-session'
import type { ReadonlySessionData } from '@deepseek-ai/dsh-session-data'
import type {} from '@deepseek-ai/dsh-session-persistence'
import { LiveSessionOffload, offloadReadonlyData } from './offload.ts'
import type { OffloadLimits, OffloadResult } from './offload.ts'

/** Plugin name shown by the Loader. */
export const name = 'sparse-session'

/** Services the plugin observes. */
export const inject = ['sessionData', 'sessions']

/** Where payloads go, how much stays in memory, and when live Sessions are examined. */
export interface Config extends OffloadLimits {
  /** Milliseconds between the cause of a pass over a live Session and the pass. */
  readonly delayMs: number
}

/** Validates the plugin configuration. */
export const Config: Schema<Config> = Schema.object({
  directory: Schema.string().required()
    .description('Directory for the private temporary files that hold offloaded payloads; keep it off a memory-backed file system.'),
  recentEvents: Schema.natural().default(256)
    .description('Latest events of every Session that stay in memory whether or not the Agent context uses them.'),
  minPayloadBytes: Schema.natural().default(256)
    .description('Event payloads whose serialized length is below this stay in memory.'),
  readCacheBytes: Schema.natural().default(1024 * 1024)
    .description('Most serialized bytes of read-back payloads kept in memory per Session.'),
  writeBatchBytes: Schema.natural().min(1).default(1024 * 1024)
    .description('Serialized bytes written to the temporary file before the matching events are released from memory.'),
  delayMs: Schema.natural().default(2000)
    .description('Milliseconds between a compaction, a restored Session, or enough new events and the pass that offloads payloads.'),
})

/** One live Session's passes: at most one scheduled or running, and at most one more requested meanwhile. */
class LiveSessionPasses {
  private readonly offload: LiveSessionOffload
  private readonly stopped = new AbortController()
  private timer: ReturnType<typeof setTimeout> | undefined
  private running: Promise<void> | undefined
  private requested = false

  constructor(private readonly ctx: Context, private readonly session: Session, private readonly config: Config) {
    this.offload = new LiveSessionOffload(session, config)
  }

  /** Schedule the first pass when the Session already holds events that are no longer recent. */
  start(): void {
    if (this.offload.backlog > 0) this.request()
  }

  /**
   * Schedule a pass after an event that changed the context or let enough events age. Without a surface replacement, a
   * pass waits for as many events as the recent range holds, so its cost stays proportional to the log's growth.
   * @param event - the event the Session just committed.
   */
  observe(event: SessionEvent): void {
    if (isReplacementSurfaceEvent(event) || this.offload.backlog > this.config.recentEvents) this.request()
  }

  /** Run a pass after the configured delay; requests made before it starts share it. */
  private request(): void {
    if (this.stopped.signal.aborted || this.timer !== undefined) return
    if (this.running !== undefined) {
      this.requested = true
      return
    }
    this.timer = setTimeout(() => {
      this.timer = undefined
      this.running = this.pass().finally(() => {
        this.running = undefined
        if (!this.requested) return
        this.requested = false
        this.request()
      })
    }, this.config.delayMs)
    this.timer.unref()
  }

  /**
   * Prevent further passes and wait for a running one to finish its batch.
   * @returns resolution once no pass touches the Session.
   */
  async stop(): Promise<void> {
    this.stopped.abort()
    clearTimeout(this.timer)
    await this.running
  }

  /** One pass; a failure leaves the remaining events in memory and ends offloading for this Session. */
  private async pass(): Promise<void> {
    const { ctx, session } = this
    try {
      foldStates(ctx, session.readonlyView())
      report(ctx, session.id, await this.offload.run(this.stopped.signal))
      ctx.get('sessionPersistence')?.releaseDecodedLog(session.id)
    } catch (error: unknown) {
      this.stopped.abort()
      ctx.logger.warn(`sparse-session: session "${session.id}" keeps its remaining events in memory: ${String(error)}`)
    }
  }
}

/** Bring every registered state to the log end while the events it folds are still in memory. */
function foldStates(ctx: Context, data: ReadonlySessionData): void {
  ctx.sessionData.getStates(data)
}

function report(ctx: Context, id: SessionId, { events, bytes }: OffloadResult): void {
  if (events === 0) return
  ctx.logger.debug(`sparse-session: session "${id}" released ${String(events)} event payloads (${String(bytes)} serialized bytes)`)
}

/**
 * Offload live Sessions after compaction, restoration, and log growth, and read-only data as it opens.
 * @param ctx - context providing `sessionData` and `sessions`.
 * @param config - validated limits.
 */
export function apply(ctx: Context, config: Config): void {
  const live = new Map<Session, LiveSessionPasses>()
  const opening = new Set<Promise<void>>()
  const stopping = new AbortController()

  const track = (session: Session): void => {
    // A Session entered before this plugin mounted and announced afterwards arrives here twice.
    if (live.has(session)) return
    const passes = new LiveSessionPasses(ctx, session, config)
    live.set(session, passes)
    passes.start()
  }

  const offloadOpened = async (data: ReadonlySessionData): Promise<void> => {
    const { id } = data.header
    if (data.seq <= config.recentEvents) return
    try {
      foldStates(ctx, data)
      report(ctx, id, await offloadReadonlyData(data, config, stopping.signal))
      ctx.get('sessionPersistence')?.releaseDecodedLog(id)
    } catch (error: unknown) {
      ctx.logger.warn(`sparse-session: opened session "${id}" keeps its remaining events in memory: ${String(error)}`)
    }
  }

  ctx.effect(() => async () => {
    stopping.abort()
    await Promise.all([...[...live.values()].map(passes => passes.stop()), ...opening])
  }, 'sparse-session: running passes')
  ctx.on('session/created', track)
  ctx.on('session/disposed', (session) => {
    const passes = live.get(session)
    live.delete(session)
    void passes?.stop()
  })
  ctx.on('session/event', (session, event) => { live.get(session)?.observe(event) })
  ctx.on('session-data/opened', async (data) => {
    const running = offloadOpened(data)
    opening.add(running)
    try {
      await running
    } finally {
      opening.delete(running)
    }
  })
  for (const session of ctx.sessions.list()) track(session)
}
