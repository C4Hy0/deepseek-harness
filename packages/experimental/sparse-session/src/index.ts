/**
 * Keeps only the history an Agent's context uses. The content of older events
 * is dropped from memory and from every read while the plugin is on; stored
 * Session logs stay complete and are never written by this plugin.
 * @see [What is available while the plugin is on](../README.md#what-is-available)
 * @module @deepseek-ai/dsh-sparse-session
 */

import { createRequire } from 'node:module'
import { isDeepStrictEqual } from 'node:util'
import { Context, FiberState } from '@deepseek-ai/cordis'
import Schema from '@deepseek-ai/schemastery'
import { isReplacementSurfaceEvent } from '@deepseek-ai/dsh-session'
import type { Session, SessionEvent, SessionHeader, SessionId, SessionLogReduction } from '@deepseek-ai/dsh-session'
import { ReadonlyArraySessionData } from '@deepseek-ai/dsh-session-data'
import type { ReadonlySessionData } from '@deepseek-ai/dsh-session-data'
import type {
  ReducedSessionLog, ReducibleSessionLog, SessionLogReducerRegistration, StoredLogPosition,
} from '@deepseek-ai/dsh-session-persistence'
import { foldSurface } from '@deepseek-ai/dsh-session-store'
import { findHistoryCut, reduceEvents } from './reduce.ts'
import type { HistoryCut } from './reduce.ts'
import { SavedCopies } from './saved-copies.ts'

/** Plugin name shown by the Loader. */
export const name = 'sparse-session'

/** Services the plugin uses. */
export const inject = ['sessionData', 'sessionPersistence', 'sessions']

/** Where reduced copies are saved and when live Sessions are reduced. */
export interface Config {
  /** Directory for reduced copies that speed up opening; it never holds Session logs. */
  readonly directory: string
  /** Milliseconds between the cause of a reduction and the reduction of a live Session. */
  readonly delayMs: number
  /** Milliseconds a complete log decoded for a reader stays in memory, for an Agent that starts from it. */
  readonly completeLogReuseMs: number
}

/** Validates the plugin configuration. */
export const Config: Schema<Config> = Schema.object({
  directory: Schema.string().required()
    .description('Directory for reduced copies of Session logs, which let large Sessions open faster. Session logs are not stored here.'),
  delayMs: Schema.natural().default(2000)
    .description('Milliseconds between a compaction or a restored Session and the removal of the history the Agent context no longer uses.'),
  completeLogReuseMs: Schema.natural().default(15_000)
    .description('Milliseconds a complete log decoded for a reader stays in memory, so that an Agent started from it decodes it only once.'),
})

const { version: RELEASE } = createRequire(import.meta.url)('../package.json') as { version: string }

/** Reduces logs and saves the results. */
class HistoryReducer {
  readonly copies: SavedCopies
  registration: SessionLogReducerRegistration | undefined
  private readonly releases = new Set<ReturnType<typeof setTimeout>>()

  constructor(private readonly ctx: Context, private readonly config: Config) {
    this.copies = new SavedCopies(config.directory, RELEASE)
  }

  /**
   * Reduce a log and take the values of its registered states, which can no longer be folded from it.
   * @param data - data holding complete events, or events reduced before.
   * @param events - the events of `data`.
   * @param cut - where history starts.
   * @returns the reduced log, or undefined, with a warning, when it would not replay like `events`.
   */
  reduceLog(data: ReadonlySessionData, events: readonly SessionEvent[], cut: HistoryCut): ReducedSessionLog | undefined {
    const { historyStart } = cut
    const reduced = reduceEvents(events, cut)
    try {
      const { nodes } = foldSurface(reduced, this.ctx.sessions.messageProjections)
      if (!isDeepStrictEqual(nodes, cut.surface)) throw /* plain-error: Reported below. */ new Error('its surface differs')
    } catch (error: unknown) {
      this.ctx.logger.warn(`sparse-session: session "${data.header.id}" keeps its complete history, because its reduced log does not replay: ${String(error)}`)
      return undefined
    }
    const { states, meta } = data.getStates()
    const saved: Record<string, SessionLogReduction['states'][string]> = {}
    const unversioned: string[] = []
    for (const [key, { seq, stateVersion, error }] of Object.entries(meta)) {
      if (error || seq < historyStart - 1) continue
      if (stateVersion === undefined) unversioned.push(key)
      else saved[key] = { ver: stateVersion, seq, val: states[key] }
    }
    const replayed = new ReadonlyArraySessionData(
      { header: data.header, inheritedEventCount: data.inheritedEventCount, events: [...reduced] }, this.ctx.sessionData,
    ).getStates(unversioned).states
    return {
      events: reduced,
      reduction: {
        historyStart, states: saved, foldableStates: unversioned.filter(key => isDeepStrictEqual(replayed[key], states[key])),
      },
    }
  }

  /** Reduce a complete stored log for a reader; the copy is saved after the reader has its log. */
  reduce({ header, inheritedEventCount, events, position }: ReducibleSessionLog): ReducedSessionLog | undefined {
    const cut = findHistoryCut(events)
    if (cut === undefined) return undefined
    const data = new ReadonlyArraySessionData({ header, inheritedEventCount, events: [...events] }, this.ctx.sessionData)
    const reduced = this.reduceLog(data, events, cut)
    if (reduced === undefined) return undefined
    const release = setTimeout(() => {
      this.releases.delete(release)
      this.ctx.sessionPersistence.releaseDecodedLog(header.id)
    }, this.config.completeLogReuseMs)
    this.releases.add(release.unref())
    if (position !== undefined) setImmediate(() => { void this.save(header.id, 'read', reduced, position) })
    return reduced
  }

  /**
   * Save a copy; a failure only means that the next open decodes the complete log.
   * @param id - Session of the copy.
   * @param access - most demanding access the copy suits.
   * @param log - reduced log holding at least the events of `position`.
   * @param position - stored prefix the copy stands for.
   */
  async save(id: SessionId, access: 'read' | 'write', log: ReducedSessionLog, position: StoredLogPosition): Promise<void> {
    if (this.registration === undefined) return
    try {
      const rows = this.registration.encodeRows(log.events.slice(0, position.eventCount))
      await this.copies.save(id, access, { position, rows, reduction: log.reduction })
    } catch (error: unknown) {
      this.ctx.logger.warn(`sparse-session: no reduced copy of session "${id}" was saved, so it opens slower: ${String(error)}`)
    }
  }

  dispose(): void {
    for (const release of this.releases) clearTimeout(release)
  }
}

/** Reduces one live Session after its context changed: at most one reduction scheduled or running. */
class LiveSession {
  private readonly stopped = new AbortController()
  private timer: ReturnType<typeof setTimeout> | undefined
  private running: Promise<void> = Promise.resolve()
  /** Whether the next model answer may release messages that left the context before it. */
  private awaitingAnswer = true

  constructor(
    private readonly ctx: Context,
    private readonly session: Session,
    private readonly reducer: HistoryReducer,
    private readonly delayMs: number,
  ) {
    this.schedule()
  }

  /** @param event - the event the Session just committed. */
  observe(event: SessionEvent): void {
    const replaced = isReplacementSurfaceEvent(event)
    if (!replaced && (event.type !== 'assistant/message' || !this.awaitingAnswer)) return
    this.awaitingAnswer = replaced
    this.schedule()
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
        this.ctx.logger.warn(`sparse-session: session "${this.session.id}" keeps its history in memory until its next compaction: ${String(error)}`)
      })
    }, this.delayMs)
    this.timer.unref()
  }

  private async reduce(): Promise<void> {
    const { ctx, session, reducer } = this
    const { registration } = reducer
    const data = session.readonlyView()
    if (registration === undefined || findHistoryCut(await data.readEvents()) === undefined) return
    // Content may leave memory only after storage holds it.
    const position = await ctx.sessions.flush(session) ? await registration.position(session.id) : undefined
    if (position === undefined || this.stopped.signal.aborted) return

    const events = await data.readEvents()
    // States, events, and the cut below belong to one moment: nothing awaits until the events are replaced.
    const cut = findHistoryCut(events)
    /* v8 ignore next 4 -- requires an append or a second compaction within the preceding await. */
    if (cut === undefined || cut.historyStart > position.eventCount || events.length !== session.seq) {
      this.schedule()
      return
    }
    const known = data.reduction?.historyStart
    const reduced = reducer.reduceLog(data, events, cut)
    if (reduced === undefined) return
    const substitutes = reduced.events.filter((event, seq) => event !== events[seq])
    if (substitutes.length === 0 && cut.historyStart === known) return
    data.substituteEvents?.(substitutes, registration.readable(session.header, reduced.reduction))
    ctx.sessionPersistence.releaseDecodedLog(session.id)
    if (cut.historyStart !== known) ctx.emit('session-data/history-changed', session.id)
    await reducer.save(session.id, 'write', reduced, position)
  }
}

/**
 * Reduce stored logs for readers and live Sessions after compaction; restore complete history when the plugin unloads.
 * @param ctx - context providing the injected services.
 * @param config - validated configuration.
 */
export function apply(ctx: Context, config: Config): void {
  const reducer = new HistoryReducer(ctx, config)
  const registration = ctx.sessionPersistence.registerLogReducer({
    load: (id, access) => reducer.copies.load(id, access),
    reduce: log => Promise.resolve(reducer.reduce(log)),
    discard: (id) => {
      reducer.copies.remove(id).catch((error: unknown) => {
        ctx.logger.warn(`sparse-session: the reduced copy of session "${id}" could not be removed: ${String(error)}`)
      })
    },
  })
  if (registration === undefined) {
    ctx.logger.warn('sparse-session: the mounted session persistence cannot leave out older history, so every session keeps it')
    return
  }
  reducer.registration = registration

  const live = new Map<Session, LiveSession>()
  const track = (session: Session): void => {
    // A Session entered before this plugin mounted and announced afterwards arrives here twice.
    if (!live.has(session)) live.set(session, new LiveSession(ctx, session, reducer, config.delayMs))
  }
  ctx.effect(() => async () => {
    reducer.registration = undefined
    reducer.dispose()
    await registration.dispose()
    await Promise.all([...live.values()].map(entry => entry.stop()))
    // A Host that shuts down needs no history back.
    if (ctx[Context.root].fiber.state !== FiberState.ACTIVE) return
    ctx.emit('session-data/history-changed', undefined)
    await restoreHistory(ctx, [...live.keys()])
    // Copies of Sessions deleted while the plugin is off would otherwise stay behind.
    await reducer.copies.prune([])
  }, 'sparse-session: complete history')
  ctx.on('session/created', track)
  ctx.on('session/disposed', (session) => {
    const entry = live.get(session)
    live.delete(session)
    void entry?.stop()
  })
  ctx.on('session/event', (session, event) => { live.get(session)?.observe(event) })
  for (const session of ctx.sessions.list()) track(session)
  ctx.emit('session-data/history-changed', undefined)
  removeForeignCopies(ctx, reducer.copies).catch((error: unknown) => {
    ctx.logger.warn(`sparse-session: reduced copies of deleted sessions could not be removed: ${String(error)}`)
  })
}

/** Read the complete history of live Sessions again, one after the other, because each holds a whole log while it decodes. */
async function restoreHistory(ctx: Context, sessions: readonly Session[]): Promise<void> {
  for (const session of sessions) {
    try {
      await session.readonlyView().restoreHistory?.()
    } catch (error: unknown) {
      ctx.logger.warn(`sparse-session: session "${session.id}" shows its older history only after it is closed and opened again: ${String(error)}`)
    }
  }
}

async function removeForeignCopies(ctx: Context, copies: SavedCopies): Promise<void> {
  await copies.prune((await ctx.sessionPersistence.list()).map(({ header }: { readonly header: SessionHeader }) => header.id))
}
