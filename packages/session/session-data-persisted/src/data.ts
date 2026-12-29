/**
 * Persisted Session data: every event stays in memory; writable data stores
 * them through its persistence write handle when it owns one.
 * @module @deepseek-ai/dsh-session-data-persisted/data
 */

import { replaceEventPrefix, SessionLogOffset } from '@deepseek-ai/dsh-session'
import type { CheckSessionLogResult, SessionEvent, SessionHistoryReduction, SessionId } from '@deepseek-ai/dsh-session'
import { buildForkCreation, ReadonlyArraySessionData } from '@deepseek-ai/dsh-session-data'
import type { SessionData, SessionForkOptions } from '@deepseek-ai/dsh-session-data'
import type { SessionHandle } from '@deepseek-ai/dsh-session-persistence'
import type { PersistedSessionDataService } from './index.ts'

/**
 * Persisted data holding all persisted-data behavior: the bound creating
 * service, an optional persistence write handle with its stored count, and
 * `flush` and `close` serialized in call order (both do nothing without a
 * handle). The inherited `writable` flag alone separates read-only from
 * writable instances: this class is read-only and its `append` throws
 * `HarnessError` with code `SESSION_DATA_READONLY`; the writable
 * {@link PersistedSessionData} only overrides the flag. Capabilities that go
 * through the bound service (fork) attach here.
 * Opened for reading, it is a snapshot taken at open with `persistedEventCount`.
 */
export class ReadonlyPersistedSessionData extends ReadonlyArraySessionData {
  /** Events read from storage, excluding in-memory interrupted-turn closers; only data opened for reading has it. */
  readonly persistedEventCount?: SessionLogOffset
  private readonly handle: SessionHandle | undefined
  private readonly persistence: PersistedSessionDataService
  private storedCount: number
  private queue: Promise<void> = Promise.resolve()
  private closing: Promise<void> | undefined
  private restoring: Promise<void> | undefined

  /**
   * @param log - validated log; the data takes ownership of `log.events`.
   * @param service - the `sessionData` service the data binds: the service that creates or opens it.
   * @param options.handle - owned write handle, released by {@link close}; omitted without a persistence backend or for reading.
   * @param options.storedCount - number of leading events the handle already stores.
   * @param options.persistedEventCount - events read from storage, excluding in-memory interrupted-turn closers; read opens always pass it.
   * @param options.reduction - facts about the content the opened log lacks; omitted for a complete log.
   */
  constructor(
    log: CheckSessionLogResult,
    service: PersistedSessionDataService,
    options: {
      readonly handle?: SessionHandle
      readonly storedCount?: number
      readonly persistedEventCount?: SessionLogOffset
      readonly reduction?: SessionHistoryReduction | undefined
    } = {},
  ) {
    super(log, service, options.reduction)
    this.persistence = service
    this.handle = options.handle
    this.storedCount = options.storedCount ?? 0
    if (options.persistedEventCount !== undefined) this.persistedEventCount = options.persistedEventCount
  }

  /** Events that lost their content in memory are read from storage and not kept. */
  override async readEvents(
    fromSeq: SessionLogOffset = SessionLogOffset(0),
    toSeqExclusive: SessionLogOffset = this.seq,
  ): Promise<readonly SessionEvent[]> {
    const { reduction } = this
    // Taken before the first await, so that later appends stay out.
    // oxlint-disable-next-line typescript/no-deprecated -- Existing Session history read; migration deferred.
    const held = this.snapshotEvents(fromSeq, toSeqExclusive)
    if (reduction === undefined || fromSeq >= reduction.historyStart) return held
    const end = SessionLogOffset(Math.min(toSeqExclusive, reduction.historyStart))
    return Object.freeze(replaceEventPrefix(await reduction.readCompleteHistory(fromSeq, end), held))
  }

  /**
   * Append to the owned handle only the events it has not stored: the seed,
   * inherited or resume markers, and recovery closers buffered before the
   * Session enters the store. Live events committed after entry are stored by
   * the persistence backend's `session/event` listener through the same
   * handle, so flushing after entry can append that batch a second time.
   * Does nothing without a handle.
   * @returns a promise that settles after the buffered prefix reaches the handle.
   */
  override flush(): Promise<void> {
    const handle = this.handle
    if (handle === undefined) return Promise.resolve()
    return this.serial(async () => {
      // oxlint-disable-next-line typescript/no-deprecated -- Existing Session history read; migration deferred.
      const suffix = this.snapshotEvents(SessionLogOffset(this.storedCount))
      if (suffix.length > 0) await handle.append(suffix)
      this.storedCount += suffix.length
    })
  }

  override close(): Promise<void> {
    const handle = this.handle
    if (handle === undefined) return Promise.resolve()
    return this.closing ??= this.serial(() => handle.close())
  }

  /**
   * Create the fork child through the bound `sessionData` service's `create`; the child binds that same service.
   * @throws `HarnessError` with code `SESSION_DATA_SERVICE_UNAVAILABLE` when the bound service has expired; nothing is stored then.
   */
  override async fork(childId: SessionId, options: SessionForkOptions): Promise<SessionData> {
    // The child's log continues the stored history, so it needs the content this data no longer holds.
    const complete = this.reduction === undefined || this.reduction.historyStart === 0
      ? [] : await this.reduction.readCompleteHistory(SessionLogOffset(0), this.reduction.historyStart, options.signal)
    const { header, options: creation } = buildForkCreation(this, childId, options, complete)
    return await this.service.create(header, creation)
  }

  override restoreHistory(): Promise<void> {
    return this.restoring ??= this.readHistoryAgain().finally(() => { this.restoring = undefined })
  }

  private async readHistoryAgain(): Promise<void> {
    const { reduction } = this
    if (reduction === undefined || reduction.historyStart === 0) return
    const complete = await reduction.readCompleteHistory(SessionLogOffset(0), reduction.historyStart)
    // A reduction that replaced this one meanwhile owns the events now.
    if (this.reduction !== reduction) return
    this.replaceHistory(complete, undefined)
    this.persistence.announceHistory(this.header.id)
  }

  /** Run `operation` after every earlier flush or close settles; a failure does not block later ones. */
  private serial(operation: () => Promise<void>): Promise<void> {
    const run = this.queue.then(operation)
    this.queue = run.then(() => undefined, () => undefined)
    return run
  }
}

/** Writable persisted data: {@link ReadonlyPersistedSessionData} with its `writable` flag set. */
export class PersistedSessionData extends ReadonlyPersistedSessionData implements SessionData {
  protected override get writable(): boolean {
    return true
  }
}
