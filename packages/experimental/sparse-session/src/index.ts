/**
 * Keeps only the history an Agent's context uses, prepares stored Sessions so
 * that they open fast, and opens those that are too large for memory page by
 * page. Stored Session logs stay complete and are never written by this plugin.
 * @see [What is available while the plugin is on](../README.md#what-is-available)
 * @module @deepseek-ai/dsh-sparse-session
 */

import { createRequire } from 'node:module'
import { Context, FiberState } from '@deepseek-ai/cordis'
import Schema from '@deepseek-ai/schemastery'
import { isPagedEvents, isReplacementSurfaceEvent, SESSION_FORMAT_VERSION } from '@deepseek-ai/dsh-session'
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'
import type { SessionLogReducerRegistration } from '@deepseek-ai/dsh-session-persistence'
import type {} from '@deepseek-ai/dsh-api-session-controller'
import type {} from '@deepseek-ai/dsh-workspace'
import { analyzeLog } from './analysis.ts'
import { BackgroundPreparation } from './background.ts'
import { MemoryBudget } from './memory.ts'

/** Plugin name shown by the Loader. */
export const name = 'sparse-session'

/** Services the plugin uses. */
export const inject = ['sessionData', 'sessionPersistence', 'sessions']

/** Where copies are saved and when live Sessions are reduced. */
export interface Config {
  /** Directory for copies that Sessions are opened from; it never holds Session logs. */
  readonly directory: string
  /** Milliseconds between the cause of a reduction and the reduction of a live Session. */
  readonly delayMs: number
}

/** Validates the plugin configuration. */
export const Config: Schema<Config> = Schema.object({
  directory: Schema.string().required()
    .description('Directory for copies of Session logs, from which Sessions open faster and with little memory. Session logs are not stored here.'),
  delayMs: Schema.natural().default(2000)
    .description('Milliseconds between a compaction or a restored Session and the removal of the history the Agent context no longer uses.'),
})

const { version: RELEASE } = createRequire(import.meta.url)('../package.json') as { version: string }

/** Milliseconds between two checks whether a live Session should leave memory because it is short. */
const SHORTAGE_CHECK_MS = 30_000

/** Follows one live Session: at most one reduction scheduled or running. */
class LiveSession {
  private readonly stopped = new AbortController()
  private timer: ReturnType<typeof setTimeout> | undefined
  private running: Promise<void> = Promise.resolve()
  /** Whether the next model answer may release messages that left the context before it. */
  private awaitingAnswer = true
  /** Whether the context changed since the last reduction. */
  private isChanged = false
  /** Whether memory is short, so that the events should be read from the copy. */
  private isShort = false
  private checkedAt = performance.now()

  constructor(
    private readonly ctx: Context, private readonly session: Session, private readonly registration: SessionLogReducerRegistration,
    private readonly memory: MemoryBudget, private readonly delayMs: number,
  ) {
    this.schedule()
  }

  /** @param event - the event the Session just committed. */
  observe(event: SessionEvent): void {
    const isReplaced = isReplacementSurfaceEvent(event)
    if (isReplaced || (event.type === 'assistant/message' && this.awaitingAnswer)) {
      this.awaitingAnswer = isReplaced
      // While no history was released, an answer releases nothing either.
      if (!isReplaced && (this.session.readonlyView().reduction?.historyStart ?? 0) === 0) return
      this.isChanged = true
      this.schedule()
    } else if (event.type === 'step/end' && performance.now() - this.checkedAt >= SHORTAGE_CHECK_MS) {
      this.checkedAt = performance.now()
      if (this.memory.hasRoom) return
      this.isShort = true
      this.schedule()
    }
  }

  /**
   * Prevent further reductions.
   * @returns resolution once none is running.
   */
  async stop(): Promise<void> {
    this.stopped.abort()
    clearTimeout(this.timer)
    await this.running
  }

  private schedule(): void {
    if (this.timer !== undefined || this.stopped.signal.aborted) return
    this.timer = setTimeout(() => {
      this.timer = undefined
      this.running = this.running.then(() => this.reduce()).catch((error: unknown) => {
        if (this.stopped.signal.aborted) return
        this.ctx.logger.warn(`sparse-session: session "${this.session.id}" keeps its history in memory until its next compaction: ${String(error)}`)
      })
    }, this.delayMs)
    this.timer.unref()
  }

  private async reduce(): Promise<void> {
    const { ctx, session, registration } = this
    const { signal } = this.stopped
    const data = session.readonlyView()
    // Content may leave memory only after storage holds it.
    if (signal.aborted || !await ctx.sessions.flush(session)) return
    const renew = this.isChanged || (this.isShort && !isPagedEvents(await data.readEvents()))
    this.isChanged = false
    this.isShort = false
    const prepared = await registration.prepare(session.id, { signal, isBackground: true, renew })
    signal.throwIfAborted()
    if (prepared === undefined) return
    const { reduction, events } = prepared
    const known = data.reduction?.historyStart ?? 0
    if (isPagedEvents(events)) {
      data.replaceHistory?.(events, reduction)
    } else if (reduction.historyStart > 0 && (prepared.isRenewed || reduction.historyStart !== known)) {
      data.replaceHistory?.(events.slice(0, reduction.historyStart), reduction)
    } else {
      return
    }
    ctx.sessionPersistence.releaseDecodedLog(session.id)
    if (reduction.historyStart !== known) ctx.emit('session-data/history-changed', session.id)
  }
}

/**
 * Serve reduced logs, prepare stored Sessions in the background, and release history of live Sessions after compaction;
 * restore complete history when the plugin unloads.
 * @param ctx - context providing the injected services.
 * @param config - validated configuration.
 */
export function apply(ctx: Context, config: Config): void {
  const memory = new MemoryBudget()
  const registration = ctx.sessionPersistence.registerLogReducer({
    directory: config.directory,
    producer: `${RELEASE}/${String(SESSION_FORMAT_VERSION)}`,
    memory: () => memory.limits(),
    analyze: (header, inheritedEventCount, base) => analyzeLog(ctx.sessionData, header, inheritedEventCount, base),
  })
  if (registration === undefined) {
    ctx.logger.warn('sparse-session: the mounted session persistence cannot leave out older history, so every session keeps it')
    return
  }

  const background = new BackgroundPreparation(ctx, registration, memory)
  const live = new Map<Session, LiveSession>()
  const track = (session: Session): void => {
    // A Session entered before this plugin mounted and announced afterwards arrives here twice.
    if (!live.has(session)) live.set(session, new LiveSession(ctx, session, registration, memory, config.delayMs))
  }
  ctx.effect(() => async () => {
    registration.suspend()
    await Promise.all([background.stop(), ...[...live.values()].map(entry => entry.stop())])
    // A Host that shuts down needs no history back.
    if (ctx[Context.root].fiber.state === FiberState.ACTIVE) {
      ctx.emit('session-data/history-changed', undefined)
      await restoreHistory(ctx, [...live.keys()])
      // Copies of Sessions deleted while the plugin is off would otherwise stay behind.
      await registration.prune([])
    }
    await registration.dispose()
  }, 'sparse-session: complete history')
  ctx.on('session/created', track)
  ctx.on('session/disposed', (session) => {
    const entry = live.get(session)
    live.delete(session)
    void entry?.stop()
    background.add(session.id)
  })
  ctx.on('session/event', (session, event) => { live.get(session)?.observe(event) })
  ctx.on('api-session/opened', (sessionId) => { background.prioritize(sessionId) })
  // The Session leaves the archive after the listeners, which is long before its turn comes.
  ctx.on('workspace/session-unarchiving', ({ sessionId }) => { setImmediate(() => { background.add(sessionId) }) })
  for (const session of ctx.sessions.list()) track(session)
  ctx.emit('session-data/history-changed', undefined)
  // Whatever is starting together with this plugin comes first.
  const start = setTimeout(() => { void background.prepareAll() }, config.delayMs)
  ctx.effect(() => () => { clearTimeout(start) }, 'sparse-session: background preparation')
}

/** Read the complete history of live Sessions again, one after the other, because each decodes a whole log. */
async function restoreHistory(ctx: Context, sessions: readonly Session[]): Promise<void> {
  for (const session of sessions) {
    try {
      await session.readonlyView().restoreHistory?.()
    } catch (error: unknown) {
      ctx.logger.warn(`sparse-session: session "${session.id}" shows its older history only after it is closed and opened again: ${String(error)}`)
    }
  }
}
