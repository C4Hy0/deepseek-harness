/**
 * Serves stored logs while a reducer is registered: from a copy in pages when
 * one stands for the stored bytes, from memory when the log is small, and
 * otherwise through a copy made on the way, so that no log has to fit into
 * memory.
 * @module
 */

import { statSync } from 'node:fs'
import { mkdir, readdir, rm, stat, statfs } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { deserialize, serialize } from 'node:v8'
import pLimit from 'p-limit'
import { HarnessError } from '@deepseek-ai/dsh-llm'
import { createPagedEvents, isPagedEvents, SESSION_FORMAT_VERSION, SessionLogOffset } from '@deepseek-ai/dsh-session'
import type {
  SessionEvent, SessionHeader, SessionHistoryReduction, SessionId, SessionLogReduction, SessionSeq, SessionSurfaceCheckpoint,
} from '@deepseek-ai/dsh-session'
import { currentSessionMessageProjections } from '@deepseek-ai/dsh-session-format-catalog/message-projections'
import type { V4RelationshipState } from '@deepseek-ai/dsh-session-format-v3-to-v4'
import { SESSION_COPY_NO_SPACE } from '@deepseek-ai/dsh-session-persistence'
import type {
  PreparedSessionLog, PrepareSessionLogOptions, SessionLogAnalysis, SessionLogMemory, SessionLogPlan, SessionLogReducer,
  SessionLogReducerRegistration, SessionLocation,
} from '@deepseek-ai/dsh-session-persistence'
import { SurfaceManager } from '@deepseek-ai/dsh-session-store/surface'
import { EventPageCache, EventPageFile } from './event-pages.ts'
import { logPath, parseCurrentHeader, type JsonlCompression } from './format.ts'
import { verifyPagedGeneration, type JsonlPhysicalIdentity, type PrepareJsonlMigrationOptions } from './generation.ts'
import { LogIntake, prefixChecksum, readStoredPages } from './large-logs.ts'
import type { IntakeStart, StoredLogPosition } from './large-logs.ts'
import { verifyCurrentGenerationInWorker } from './migration-verifier.ts'
import { Pace } from './pace.ts'
import type { StoredLogView } from './storage.ts'
import { DecodedLogLimitError, exceedsDecodedSize, StoredRowReader } from './stored-rows.ts'

/** Logs kept for the open that follows a read of the same Session. */
const MEMO_MAX_ENTRIES = 2
/** A copy is sufficient while at most this much, or this share of the stored log, was appended after it. */
const SUFFICIENT_TAIL_BYTES = 64 * 1024
const SUFFICIENT_TAIL_SHARE = 1 / 16
/** Disk space that background copies leave to everything else, beside twice the size of the log for temporary pages. */
const RESERVED_DISK_BYTES = 2 * 1024 ** 3
/** Compressed text after a copy is assumed to grow by this factor. */
const EXPANSION = 8
const SUFFIX = '.pages'
/** Limits for Sessions that outlive the reducer they were opened with. */
const RELEASED_MEMORY: SessionLogMemory = { decodeBytes: 0, inlineBytes: 1024 * 1024, cacheBytes: 4 * 1024 * 1024 }

/** The stored-log fields that readers and writers use. */
export interface ServedLog {
  readonly meta: SessionHeader
  readonly eventState: 'shared-frozen'
  readonly events: readonly SessionEvent[]
  readonly tornTruncateTo: number | undefined
  readonly recoveredTail: SessionEvent[]
  readonly inheritedEventCount: SessionLogOffset
  /** Revision of the stored file. */
  readonly revision: string
  readonly reduction?: SessionHistoryReduction
}

/** A stored log opened through its copy. */
export interface CopiedLog extends ServedLog {
  readonly status: 'copied'
  /** Whether the stored file has an older format, so that reading it again needs the migration. */
  readonly isHistorical: boolean
}

/** File that holds the log of one Session. */
export interface LogSource {
  readonly path: string
  readonly version: number
  /** Digest of everything beside the file that its migration reads; absent for the current format. */
  readonly related?: string
}

/** Where a migration puts a log that should not be held in memory. */
export interface PagedMigrationTarget {
  readonly intake: LogIntake
  readonly pace: Pace
}

/** What the reduction needs from its backend. */
export interface ReducedLogHost<Log extends ServedLog> {
  readonly root: string
  readonly compression: JsonlCompression
  /** Find the file of one Session in a format that can be read. */
  findSource(id: SessionId, signal?: AbortSignal): Promise<LogSource | undefined>
  /** Migrate a log of an older format into pages, with the same checks as in memory. */
  migrate(id: SessionId, target: PagedMigrationTarget, signal: AbortSignal): Promise<Log>
  /** Wait until events that a writer of this process accepted are stored. */
  settle(id: SessionId): Promise<void>
  /** Drop a complete log that was decoded for a reader. */
  forgetDecoded(id: SessionId): void
  /** Turn the failure of a decoder into the error that names the damaged or unsupported file. */
  unreadable(error: unknown, id: SessionId, path: string): Error
  revisionOf(stats: JsonlPhysicalIdentity): string
  warn(message: string): void
}

/** Facts stored beside the events of a copy. */
interface CopyHead {
  readonly producer: string
  readonly id: SessionId
  /** Name of the stored file, which contains its format version. */
  readonly source: string
  readonly related?: string
  /** Revision of the file when the copy was made; while it is the same, its bytes need not be compared. */
  readonly revision: string
  readonly position: StoredLogPosition
  readonly header: SessionHeader
  readonly inheritedEventCount: SessionLogOffset
  readonly reduction: SessionLogReduction
  readonly surface?: SessionSurfaceCheckpoint | undefined
}

/** A copy whose stored prefix was compared with the file. */
interface LogCopy {
  readonly file: EventPageFile
  readonly head: CopyHead
  /** Serialized {@link V4RelationshipState}, because each continuation changes its own. */
  readonly relationships: Buffer
}

/** One copy being made. */
class CopyJob {
  readonly controller = new AbortController()
  private running: Promise<LogCopy> | undefined

  /**
   * @param make - makes the copy.
   * @param isBackground - whether nobody waits for it.
   */
  constructor(private readonly make: (job: CopyJob) => Promise<LogCopy>, public isBackground: boolean) {}

  /**
   * End the work.
   * @param reason - message for whoever still waits.
   */
  stop(reason: string): void { this.controller.abort(new HarnessError(reason, 'SESSION_COPY_CANCELLED')) }

  /** @returns the copy; every caller receives the same one. */
  run(): Promise<LogCopy> { return this.running ??= this.make(this) }
}

/** The registered reducer of one backend, its copies, and the logs opened through them. */
export class ReducedLogs<Log extends ServedLog> {
  private reducer: SessionLogReducer | undefined
  private isSuspended = false
  private memory: () => SessionLogMemory = () => RELEASED_MEMORY
  private readonly cache = new EventPageCache(() => this.memory().cacheBytes)
  private readonly memo = new Map<SessionId, { readonly view: StoredLogView; readonly log: Log | CopiedLog }>()
  private readonly jobs = new Map<SessionId, CopyJob>()
  /** One log decoded in memory at a time, so that concurrent opens do not add up. */
  private readonly held = pLimit(1)
  private readonly foreground = pLimit(1)
  private readonly background = pLimit(1)
  /** Changes of a copy's file per Session, in call order. */
  private readonly changes = new Map<SessionId, Promise<void>>()

  /** @param host - backend operations. */
  constructor(private readonly host: ReducedLogHost<Log>) {}

  /** Whether a reducer is registered. */
  get active(): boolean { return this.reducer !== undefined }

  /**
   * Register the reducer.
   * @param reducer - reducer to use.
   * @returns the operations offered to it and its release.
   */
  register(reducer: SessionLogReducer): Omit<SessionLogReducerRegistration, 'dispose'> & { release(): void } {
    if (this.reducer !== undefined) throw /* plain-error: Two reducers are a composition defect. */ new Error('session persistence already has a log reducer')
    this.reducer = reducer
    this.isSuspended = false
    this.memory = () => reducer.memory()
    return {
      prepare: (id, options) => this.prepare(reducer, id, options),
      prune: ids => this.prune(reducer.directory, ids),
      suspend: () => {
        this.isSuspended = true
        this.memo.clear()
      },
      release: () => {
        this.reducer = undefined
        this.memory = () => RELEASED_MEMORY
        this.memo.clear()
        for (const job of this.jobs.values()) job.stop('the reduction of stored session logs ended')
      },
    }
  }

  /**
   * Mark one revision so that caches of complete logs do not serve reduced readers, and the reverse.
   * @param revision - revision of the stored log.
   * @returns the revision readers see.
   */
  revision(revision: string): string {
    return this.reducer === undefined || this.isSuspended ? revision : `reduced:${revision}`
  }

  /**
   * Drop what is held of one log.
   * @param id - Session to forget.
   * @param deleted - whether the stored log is gone, so that its copy has to go too.
   */
  forget(id: SessionId, deleted = false): void {
    this.memo.delete(id)
    const { reducer } = this
    if (!deleted || reducer === undefined) return
    this.jobs.get(id)?.stop('the stored session was deleted')
    this.change(id, () => rm(copyPath(reducer.directory, id), { force: true })).catch((error: unknown) => {
      this.host.warn(`the copy of session "${id}" could not be removed: ${String(error)}`)
    })
  }

  /**
   * Serve one log to a handle.
   * @param id - Session the log belongs to.
   * @param source - its file.
   * @param view - what the handle needs.
   * @param complete - decodes the complete log in memory; rejects with {@link DecodedLogLimitError} when it exceeds the given bytes.
   * @param signal - optional cancellation.
   * @returns the log; its events are read from pages when they are used if it is large.
   */
  async serve(
    id: SessionId, source: LogSource, view: StoredLogView, complete: (limit?: number) => Promise<Log>, signal?: AbortSignal,
  ): Promise<Log | CopiedLog> {
    const { reducer } = this
    if (reducer === undefined) return complete()
    try {
      return await this.serveBounded(reducer, id, source, this.isSuspended && view === 'read' ? 'complete' : view, complete, signal)
    } catch (error: unknown) {
      // The reducer went away while this open used it.
      if (this.reducer !== reducer && signal?.aborted !== true) return complete()
      throw error
    }
  }

  private async serveBounded(
    reducer: SessionLogReducer, id: SessionId, source: LogSource, view: StoredLogView,
    complete: (limit?: number) => Promise<Log>, signal: AbortSignal | undefined,
  ): Promise<Log | CopiedLog> {
    const isCurrent = source.version === SESSION_FORMAT_VERSION
    const isWhole = view === 'complete' || this.isSuspended
    const recent = await this.recent(id, source, view)
    if (recent !== undefined) return recent
    const pace = new Pace(() => false, signal)
    // A writer converts an older log, which needs the migrated events themselves.
    const canCopy = isCurrent || view === 'read'
    const copy = canCopy ? await this.load(reducer, id, source, pace) : undefined
    if (copy !== undefined && (!isWhole || copy.head.reduction.historyStart === 0)) {
      const log = await this.open(copy, id, source, pace)
      if (log !== undefined) return this.remember(id, view, log)
    }
    const held = await this.held(async (): Promise<Log | CopiedLog | undefined> => {
      signal?.throwIfAborted()
      // An open that waited here may find the result of the one before it.
      const waited = await this.recent(id, source, view)
      if (waited !== undefined) return waited
      const { decodeBytes } = reducer.memory()
      if (!isCurrent) {
        const isLarge = await exceedsDecodedSize(source.path, { compression: this.host.compression, limit: decodeBytes }, pace)
        return isLarge ? undefined : complete()
      }
      let log: Log
      try {
        log = await complete(decodeBytes)
      } catch (error: unknown) {
        if (!(error instanceof DecodedLogLimitError)) throw error
        return undefined
      }
      return view === 'read' && !isWhole ? this.reduceHeld(reducer, id, log, pace) : log
    })
    if (held !== undefined) return held
    if (!canCopy) return this.migrateIntoPages(reducer, id, pace, signal)
    if (isWhole && isCurrent) return this.readIntoPages(reducer, id, source, pace)
    const made = await waitFor(this.make(reducer, id, false), signal)
    const log = await this.open(made, id, source, pace)
    // Only a log that grows faster than it is read gets here.
    return log === undefined ? this.readIntoPages(reducer, id, source, pace) : this.remember(id, view, log)
  }

  /** Make sure that a copy exists; see {@link SessionLogReducerRegistration.prepare}. */
  private async prepare(
    reducer: SessionLogReducer, id: SessionId, options: PrepareSessionLogOptions = {},
  ): Promise<PreparedSessionLog | undefined> {
    const { signal, isBackground = false, renew = false } = options
    await this.host.settle(id)
    const source = await this.host.findSource(id, signal)
    if (source === undefined || this.reducer !== reducer) return undefined
    const pace = new Pace(() => isBackground, signal)
    const present = renew ? undefined : await this.load(reducer, id, source, pace)
    const isSufficient = present !== undefined && this.isSufficient(reducer, present, source)
    const copy = isSufficient ? present : await waitFor(this.make(reducer, id, isBackground, renew), signal)
    const { inlineBytes } = reducer.memory()
    return {
      isRenewed: !isSufficient,
      get events() { return copy.file.textBytes <= inlineBytes ? copy.file.readAll() : createPagedEvents(copy.file) },
      reduction: this.readable(copy.head),
    }
  }

  /** Whether little was stored after a copy, and it has every state that is registered now. */
  private isSufficient(reducer: SessionLogReducer, { file, head }: LogCopy, source: LogSource): boolean {
    const { byteLength } = head.position
    if (statSync(source.path).size - byteLength > Math.max(SUFFICIENT_TAIL_BYTES, byteLength * SUFFICIENT_TAIL_SHARE)) return false
    const base = { reduction: head.reduction, events: createPagedEvents(file) }
    return reducer.analyze(head.header, head.inheritedEventCount, base) !== undefined
  }

  /** Find the copy of one log and compare the prefix it stands for with the stored file. */
  private async load(reducer: SessionLogReducer, id: SessionId, source: LogSource, pace: Pace): Promise<LogCopy | undefined> {
    await this.changes.get(id)
    const path = copyPath(reducer.directory, id)
    try {
      const { file, head: text, state } = EventPageFile.open(path, this.cache)
      const head = JSON.parse(text) as CopyHead
      const isOfReducer = head.producer === reducer.producer && head.id === id
      if (!isOfReducer || head.source !== basename(source.path) || head.related !== source.related) return undefined
      if (this.host.revisionOf(await stat(source.path, { bigint: true })) !== head.revision) {
        // An older log is not appended to, so a changed file is another log.
        const isPrefix = source.version === SESSION_FORMAT_VERSION
          && await prefixChecksum(source.path, head.position.byteLength, pace) === head.position.checksum
        if (!isPrefix) throw /* plain-error: Reported below. */ new Error('it stands for other bytes than the stored file')
      }
      file.surface = head.surface
      return { file, head, relationships: state }
    } catch (error: unknown) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
      pace.check()
      this.host.warn(`the copy of session "${id}" is not used, and a new one will be made: ${String(error)}`)
      await rm(path, { force: true }).catch((_unreadableCopyStays: unknown) => { /* The next copy replaces it. */ })
      return undefined
    }
  }

  /**
   * Continue a copy with what the file stores after it.
   * @returns the log, or undefined when too much follows the copy.
   */
  private async open(copy: LogCopy, id: SessionId, source: LogSource, pace: Pace): Promise<CopiedLog | undefined> {
    const { file, head, relationships } = copy
    const { inlineBytes, decodeBytes } = this.memory()
    const stats = await stat(source.path, { bigint: true })
    const events = file.textBytes <= inlineBytes ? file.readAll() : createPagedEvents(file)
    const shared = {
      status: 'copied', meta: head.header, eventState: 'shared-frozen', inheritedEventCount: head.inheritedEventCount,
      revision: this.host.revisionOf(stats), isHistorical: source.version !== SESSION_FORMAT_VERSION,
      ...this.isSuspended ? {} : { reduction: this.readable(head) },
    } as const
    const rest = Number(stats.size) - head.position.byteLength
    if (rest === 0 || shared.isHistorical) return { ...shared, events, tornTruncateTo: undefined, recoveredTail: [] }
    if (rest * (this.host.compression === 'zstd' ? EXPANSION : 1) > Math.max(decodeBytes, SUFFICIENT_TAIL_BYTES * EXPANSION)) return undefined
    const intake = new LogIntake({
      location: this.location(source),
      base: { ...startOf(head), events, relationships: deserialize(relationships) as V4RelationshipState },
    })
    const read = await this.reading(id, source, async () => {
      const found = await readStoredPages(source.path, this.host.compression, intake, pace, {
        base: { ...startOf(head), position: head.position }, recover: true,
      })
      await intake.finish(found, pace)
      return found
    })
    return {
      ...shared,
      events: isPagedEvents(events) ? intake.events : [...intake.events],
      inheritedEventCount: read.inheritedEventCount, revision: this.host.revisionOf(read.identity),
      tornTruncateTo: read.tornTruncateTo, recoveredTail: read.recoveredTail,
    }
  }

  /** Make a copy, joining a job for the same Session unless the caller needs what was stored after it began. */
  private make(reducer: SessionLogReducer, id: SessionId, isBackground: boolean, renew = false): Promise<LogCopy> {
    const present = this.jobs.get(id)
    if (present !== undefined) {
      if (renew) return present.run().then(() => undefined, () => undefined).then(() => this.make(reducer, id, isBackground))
      // Whoever waits for a background job needs it now.
      if (!isBackground) present.isBackground = false
      return isBackground ? present.run() : this.foreground(() => present.run())
    }
    const job = new CopyJob(async (self) => {
      try {
        return await this.copy(reducer, id, self)
      } finally {
        this.jobs.delete(id)
      }
    }, isBackground)
    this.jobs.set(id, job)
    const run = (isBackground ? this.background : this.foreground)(() => job.run())
    run.catch((_reportedToEveryCaller: unknown) => { /* A caller may have stopped waiting. */ })
    return run
  }

  private async copy(reducer: SessionLogReducer, id: SessionId, job: CopyJob, canContinue = true): Promise<LogCopy> {
    const { signal } = job.controller
    const pace = new Pace(() => job.isBackground, signal)
    const source = await this.host.findSource(id, signal)
    if (source === undefined) throw /* plain-error: The caller found the log a moment ago. */ new Error(`session "${id}" is not stored any more`)
    if (job.isBackground) await assertDiskSpace(reducer.directory, id, (await stat(source.path)).size)
    const isCurrent = source.version === SESSION_FORMAT_VERSION
    const found = isCurrent && canContinue ? await this.load(reducer, id, source, pace) : undefined
    const foundEvents = found === undefined ? [] : createPagedEvents(found.file)
    const continued = found === undefined ? undefined
      : reducer.analyze(found.head.header, found.head.inheritedEventCount, { reduction: found.head.reduction, events: foundEvents })
    const base = continued === undefined ? undefined : found
    const reading: { analysis: SessionLogAnalysis | undefined } = { analysis: continued }
    const rest = this.createFile(reducer, base?.head.position.eventCount)
    try {
      const intake = new LogIntake({
        file: rest,
        isMigrated: !isCurrent,
        location: this.location(source),
        base: base === undefined ? undefined
          : { ...startOf(base.head), events: foundEvents, relationships: deserialize(base.relationships) as V4RelationshipState },
        onBegin: ({ header, inheritedEventCount }) => {
          if (base === undefined) reading.analysis = reducer.analyze(header, inheritedEventCount)
        },
        onEvent: (event) => { reading.analysis?.add(event) },
      })
      const { start, relationships, position, revision } = await this.take(id, source, intake, pace, signal, base?.head)
      if (reading.analysis === undefined) throw /* plain-error: A reducer analyzes every complete log. */ new Error('the reducer did not analyze the log')
      const plan = reading.analysis.finish(intake.events)
      const surface = intake.surfaceCheckpoint()
      const reduced = isCurrent && surface !== undefined && plan.historyStart > 0
        ? await this.writeReduced(reducer, id, plan, intake.events, base?.file, rest, pace) : undefined
      if (reduced === undefined && (base?.head.reduction.historyStart ?? 0) > 0) return await this.copy(reducer, id, job, false)
      const file = reduced?.file ?? await this.joined(reducer, base?.file, rest, pace)
      const reduction = reduced?.reduction ?? { ...plan.describe().finish(), historyStart: SessionLogOffset(0) }
      file.surface = reduced?.surface ?? surface
      const head: CopyHead = {
        producer: reducer.producer, id, source: basename(source.path), revision, position, reduction, surface: file.surface,
        header: start.header, inheritedEventCount: start.inheritedEventCount,
        ...source.related === undefined ? {} : { related: source.related },
      }
      const copy: LogCopy = { file, head, relationships: serialize(relationships) }
      file.seal(JSON.stringify(head), copy.relationships)
      signal.throwIfAborted()
      await this.publish(reducer, id, file)
      return copy
    } finally {
      rest.unlink()
    }
  }

  /** Read the stored events that a copy does not have into an intake. */
  private async take(
    id: SessionId, source: LogSource, intake: LogIntake, pace: Pace, signal: AbortSignal, base: CopyHead | undefined,
  ): Promise<{ start: IntakeStart; relationships: V4RelationshipState; position: StoredLogPosition; revision: string }> {
    if (source.version !== SESSION_FORMAT_VERSION) {
      const stats = await stat(source.path, { bigint: true })
      const { meta, inheritedEventCount } = await this.host.migrate(id, { intake, pace }, signal)
      const start = { header: meta, inheritedEventCount }
      return {
        start, relationships: await intake.finish(start, pace), revision: this.host.revisionOf(stats),
        position: { eventCount: intake.events.length, byteLength: Number(stats.size), checksum: 0 },
      }
    }
    return this.reading(id, source, async () => {
      const found = await readStoredPages(source.path, this.host.compression, intake, pace, {
        base: base === undefined ? undefined : { ...startOf(base), position: base.position }, recover: false,
      })
      return {
        start: { header: found.header, inheritedEventCount: found.inheritedEventCount },
        relationships: await intake.finish(found, pace), position: found.position, revision: this.host.revisionOf(found.identity),
      }
    })
  }

  /**
   * Write the reduced log to a new file, and check that it replays to the surface of the complete one.
   * @returns the file, or undefined, with a warning, when the log has to stay complete.
   */
  private async writeReduced(
    reducer: SessionLogReducer, id: SessionId, plan: SessionLogPlan, events: readonly SessionEvent[],
    base: EventPageFile | undefined, rest: EventPageFile, pace: Pace,
  ): Promise<{ file: EventPageFile; reduction: SessionLogReduction; surface: SessionSurfaceCheckpoint | undefined } | undefined> {
    const file = this.createFile(reducer)
    try {
      for (let seq = 0; seq < plan.historyStart; seq++) {
        file.push(plan.reduce(events[seq] as SessionEvent))
        if (pace.isDue) await pace.rest()
      }
      await pace.run(appendFrom(file, base, rest))
      const description = plan.describe()
      const replayed = createPagedEvents(
        { length: 0, eventAt: index => file.eventAt(index), typeAt: index => file.typeAt(index) }, { push: () => {} },
      )
      const surface = new SurfaceManager(replayed, SessionLogOffset(0), currentSessionMessageProjections)
      for (let seq = 0; seq < file.length; seq++) {
        const event = file.eventAt(seq)
        replayed.push(event)
        // Reading the surface folds it up to the last event.
        void surface.nodes
        description.add(event)
        if (pace.isDue) await pace.rest()
      }
      if (!equalSeqs(surface.nodes, plan.surface)) throw /* plain-error: Reported below. */ new Error('its surface differs')
      return { file, reduction: description.finish(), surface: surface.checkpoint() }
    } catch (error: unknown) {
      file.unlink()
      pace.check()
      if ((error as NodeJS.ErrnoException).code !== undefined) throw error
      this.host.warn(`session "${id}" keeps its complete history, because its reduced log does not replay: ${String(error)}`)
      return undefined
    }
  }

  /** The complete events of a base and what follows it, in one file. */
  private async joined(
    reducer: SessionLogReducer, base: EventPageFile | undefined, rest: EventPageFile, pace: Pace,
  ): Promise<EventPageFile> {
    if (base === undefined) return rest
    const file = this.createFile(reducer)
    try {
      await pace.run(appendFrom(file, base, rest))
      return file
    } catch (error: unknown) {
      file.unlink()
      throw error
    }
  }

  private async publish(reducer: SessionLogReducer, id: SessionId, file: EventPageFile): Promise<void> {
    try {
      // A reducer that went away meanwhile has removed its copies.
      const publish = (): Promise<void> => {
        file.publish(copyPath(reducer.directory, id))
        return Promise.resolve()
      }
      if (this.reducer === reducer) await this.change(id, publish)
    } catch (error: unknown) {
      this.host.warn(`no copy of session "${id}" was saved, so it opens slower: ${String(error)}`)
    } finally {
      file.unlink()
    }
  }

  /** Reduce a log that is held in memory, and leave its copy to a background job. */
  private async reduceHeld(reducer: SessionLogReducer, id: SessionId, log: Log, pace: Pace): Promise<Log> {
    const analysis = reducer.analyze(log.meta, log.inheritedEventCount)
    if (analysis === undefined) return log
    for (const event of log.events) {
      analysis.add(event)
      if (pace.isDue) await pace.rest()
    }
    const plan = analysis.finish(log.events)
    this.make(reducer, id, true).catch((error: unknown) => {
      if (this.reducer !== reducer || (error as { readonly code?: unknown }).code === SESSION_COPY_NO_SPACE) return
      this.host.warn(`no copy of session "${id}" was made, so it opens slower: ${String(error)}`)
    })
    if (plan.historyStart === 0) return log
    const events: SessionEvent[] = []
    const surface = new SurfaceManager(events, SessionLogOffset(0), currentSessionMessageProjections)
    const description = plan.describe()
    try {
      for (const event of log.events) {
        const reduced = plan.reduce(event)
        surface.validateNext(reduced)
        events.push(reduced)
        description.add(reduced)
        if (pace.isDue) await pace.rest()
      }
      if (!equalSeqs(surface.nodes, plan.surface)) throw /* plain-error: Reported below. */ new Error('its surface differs')
    } catch (error: unknown) {
      pace.check()
      this.host.warn(`session "${id}" keeps its complete history, because its reduced log does not replay: ${String(error)}`)
      return log
    }
    Object.freeze(events)
    this.host.forgetDecoded(id)
    return this.remember(id, 'read', { ...log, events, reduction: this.readable({ header: log.meta, reduction: description.finish() }) })
  }

  /** Decode a complete log into pages that disappear with their last reader. */
  private async readIntoPages(reducer: SessionLogReducer, id: SessionId, source: LogSource, pace: Pace): Promise<CopiedLog> {
    const file = this.createFile(reducer)
    file.unlink()
    const intake = new LogIntake({ file, location: this.location(source) })
    const read = await this.reading(id, source, async () => {
      const found = await readStoredPages(source.path, this.host.compression, intake, pace, { recover: true })
      await intake.finish(found, pace)
      return found
    })
    file.surface = intake.surfaceCheckpoint()
    return {
      status: 'copied', meta: read.header, eventState: 'shared-frozen', events: intake.events, isHistorical: false,
      tornTruncateTo: read.tornTruncateTo, recoveredTail: read.recoveredTail,
      inheritedEventCount: read.inheritedEventCount, revision: this.host.revisionOf(read.identity),
    }
  }

  /** Migrate a large log for a writer, which publishes the result. */
  private async migrateIntoPages(reducer: SessionLogReducer, id: SessionId, pace: Pace, signal: AbortSignal | undefined): Promise<Log> {
    const file = this.createFile(reducer)
    file.unlink()
    const intake = new LogIntake({ file, isMigrated: true, location: { kind: 'jsonl', path: '' } })
    const log = await this.host.migrate(id, { intake, pace }, signal ?? new AbortController().signal)
    file.surface = intake.surfaceCheckpoint()
    return log
  }

  /** Run a decoder and name the stored file in its failure. */
  private async reading<Result>(id: SessionId, source: LogSource, read: () => Promise<Result>): Promise<Result> {
    try {
      return await read()
    } catch (error: unknown) {
      const isIoError = (error as NodeJS.ErrnoException).syscall !== undefined
      if (isIoError || (error instanceof Error && error.name === 'AbortError') || this.reducer === undefined) throw error
      throw this.host.unreadable(error, id, source.path)
    }
  }

  /**
   * Offer a place for a log that a migration reads beside the one it converts.
   * @param path - stored file of any format.
   * @param signal - cancellation of the migration.
   * @returns an array that stores what is added, or undefined when the log is small enough to hold.
   */
  readonly spool = async (
    path: string, signal: AbortSignal,
  ): Promise<{ readonly events: SessionEvent[]; readonly pace: Pace } | undefined> => {
    const { reducer } = this
    if (reducer === undefined) return undefined
    const pace = new Pace(() => false, signal)
    const limit = reducer.memory().decodeBytes
    if (!await exceedsDecodedSize(path, { compression: this.host.compression, limit }, pace)) return undefined
    const file = this.createFile(reducer)
    file.unlink()
    return { events: createPagedEvents(file, file), pace }
  }

  /** Verify a migrated generation in pages; see {@link verifyPagedGeneration}. */
  readonly verifyGeneration: PrepareJsonlMigrationOptions['verifyCurrentFile'] = async (path, compression, id, eventCount, prefix, signal) => {
    const { reducer } = this
    if (reducer === undefined) return verifyCurrentGenerationInWorker(path, compression, id, eventCount, prefix, signal)
    const file = this.createFile(reducer)
    file.unlink()
    const intake = new LogIntake({ file, location: { kind: 'jsonl', path } })
    return verifyPagedGeneration(path, compression, id, eventCount, prefix, intake, new Pace(() => false, signal))
  }

  private createFile(reducer: SessionLogReducer | undefined, firstSeq = 0): EventPageFile {
    try {
      if (reducer !== undefined) return EventPageFile.create(reducer.directory, this.cache, firstSeq)
    } catch (error: unknown) {
      this.host.warn(`the directory of session copies cannot be used, so pages go to the temporary directory: ${String(error)}`)
    }
    return EventPageFile.create(join(tmpdir(), 'dsh-session-pages'), this.cache, firstSeq)
  }

  private async recent(id: SessionId, source: LogSource, view: StoredLogView): Promise<Log | CopiedLog | undefined> {
    const entry = this.memo.get(id)
    if (entry === undefined || entry.view !== view || source.version !== SESSION_FORMAT_VERSION) return undefined
    return entry.log.revision === this.host.revisionOf(await stat(source.path, { bigint: true })) ? entry.log : undefined
  }

  private remember<Served extends Log | CopiedLog>(id: SessionId, view: StoredLogView, log: Served): Served {
    this.memo.delete(id)
    if (this.reducer !== undefined) this.memo.set(id, { view, log })
    for (const oldest of this.memo.keys()) {
      if (this.memo.size <= MEMO_MAX_ENTRIES) break
      this.memo.delete(oldest)
    }
    return log
  }

  private change(id: SessionId, operation: () => Promise<void>): Promise<void> {
    const run = (this.changes.get(id) ?? Promise.resolve()).then(operation)
    const settled = run.catch(() => undefined).then(() => {
      if (this.changes.get(id) === settled) this.changes.delete(id)
    })
    this.changes.set(id, settled)
    return run
  }

  private async prune(directory: string, ids: Iterable<SessionId>): Promise<void> {
    const known = new Set([...ids].map(id => fileName(id)))
    let names: string[]
    try {
      names = await readdir(directory)
    } catch (error: unknown) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
      throw error
    }
    for (const name of names) {
      if (known.has(name) || EventPageFile.isBeingWritten(name)) continue
      await rm(join(directory, name), { force: true, recursive: true })
    }
  }

  private location({ path }: LogSource): SessionLocation { return { kind: 'jsonl', path } }

  private readable({ header, reduction }: Pick<CopyHead, 'header' | 'reduction'>): SessionHistoryReduction {
    return {
      ...reduction,
      visitCompleteHistory: (visit) => {
        const { historyStart: end } = reduction
        if (end === 0) return
        const range = new RangeVisitor(header.id, 0, end, visit)
        const rows = this.openRows(header)
        try {
          rows.readSync(range.accept)
        } finally {
          rows.close()
        }
        range.finish()
      },
      readCompleteHistory: (from, to, signal) => this.readHistory(header, from, to, signal),
    }
  }

  private async readHistory(
    header: SessionHeader, from: SessionLogOffset, to: SessionLogOffset, signal: AbortSignal | undefined,
  ): Promise<readonly SessionEvent[]> {
    signal?.throwIfAborted()
    if (from >= to) return []
    let held: SessionEvent[] = []
    let heldLength = 0
    let file: EventPageFile | undefined
    const { inlineBytes } = this.memory()
    const range = new RangeVisitor(header.id, from, to, (event) => {
      if (file !== undefined) {
        file.push(event)
        return
      }
      held.push(event)
      heldLength += JSON.stringify(event).length
      if (heldLength <= inlineBytes) return
      file = this.createFile(this.reducer, from)
      file.unlink()
      for (const each of held) file.push(each)
      held = []
    })
    const rows = this.openRows(header)
    try {
      await rows.read(range.accept, new Pace(() => false, signal))
    } finally {
      rows.close()
    }
    range.finish()
    return file === undefined ? held : createPagedEvents(file)
  }

  private openRows({ cwd, id }: SessionHeader): StoredRowReader {
    const { root, compression } = this.host
    return StoredRowReader.open(logPath(root, cwd, id, compression), compression, parseCurrentHeader)
  }
}

/** Passes on the events of one range and tells the reader when to stop. */
class RangeVisitor {
  private count = 0

  constructor(
    private readonly id: SessionId, private readonly from: number, private readonly to: number,
    private readonly visit: (event: SessionEvent) => void,
  ) {}

  readonly accept = (event: SessionEvent): boolean => {
    if (this.count >= this.from) this.visit(event)
    this.count += 1
    return this.count < this.to
  }

  /** Throw when the log ended before the range did. */
  finish(): void {
    if (this.count >= this.to) return
    throw new HarnessError(
      `session "${this.id}" stores ${String(this.count)} events, fewer than the ${String(this.to)} to read`, 'SESSION_HISTORY_INCOMPLETE',
    )
  }
}

/** Refuse work that nobody waits for before it could take the disk space that Session logs need. */
async function assertDiskSpace(directory: string, id: SessionId, size: number): Promise<void> {
  // Pages go to the temporary directory while this one cannot be used.
  const used = await mkdir(directory, { recursive: true, mode: 0o700 }).then(() => directory, () => tmpdir())
  const { bavail, bsize } = await statfs(used)
  if (bavail * bsize >= RESERVED_DISK_BYTES + 2 * size) return
  throw new HarnessError(`a copy of session "${id}" would leave too little disk space`, SESSION_COPY_NO_SPACE)
}

/** Steps that add the events of a base, and what follows it, to a file that holds the first ones. */
function* appendFrom(file: EventPageFile, base: EventPageFile | undefined, rest: EventPageFile): Generator<void, void, void> {
  if (base !== undefined && file.length < base.length) yield* file.append(base, file.length)
  yield* file.append(rest, file.length - rest.firstSeq)
}

function startOf({ header, inheritedEventCount }: CopyHead): IntakeStart {
  return { header, inheritedEventCount }
}

function equalSeqs(left: readonly SessionSeq[], right: readonly SessionSeq[]): boolean {
  return left.length === right.length && left.every((seq, index) => seq === right[index])
}

/** File name of one Session's copy; a digest, because Session ids may contain any character. */
function fileName(id: SessionId): string {
  return `${createHash('sha256').update(id).digest('hex').slice(0, 40)}${SUFFIX}`
}

function copyPath(directory: string, id: SessionId): string {
  return join(directory, fileName(id))
}

/** Wait for shared work until the caller gives up; the work goes on. */
function waitFor<Result>(work: Promise<Result>, signal: AbortSignal | undefined): Promise<Result> {
  if (signal === undefined) return work
  signal.throwIfAborted()
  const { promise, resolve, reject } = Promise.withResolvers<Result>()
  const stop = (): void => { reject(signal.reason as Error) }
  signal.addEventListener('abort', stop, { once: true })
  work.then(resolve, reject).finally(() => { signal.removeEventListener('abort', stop) })
  return promise
}
