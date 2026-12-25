/**
 * Moves the payloads of selected events from Session data into
 * {@link ColdPayloads}, and decides which events of a live Session to move.
 * @module @deepseek-ai/dsh-sparse-session/offload
 */

import { SessionLogOffset, SessionSeq } from '@deepseek-ai/dsh-session'
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'
import type { ReadonlySessionData } from '@deepseek-ai/dsh-session-data'
import { ColdPayloads, isOffloaded } from './cold-payloads.ts'
import type { SerializedPayload } from './cold-payloads.ts'

/** Where payloads go and how much stays in memory. */
export interface OffloadLimits {
  /** Directory for the private payload files; keep it off a memory-backed file system. */
  readonly directory: string
  /** Latest events of every Session that stay in memory whether or not the context uses them. */
  readonly recentEvents: number
  /** Serialized payloads shorter than this stay in memory. */
  readonly minPayloadBytes: number
  /** Most serialized bytes of read-back payloads kept in memory per Session. */
  readonly readCacheBytes: number
  /** Serialized bytes written before the events they belong to are released. */
  readonly writeBatchBytes: number
}

/** Consecutive events one read of the Session data returns while candidates are visited. */
const READ_WINDOW_EVENTS = 1024

/** What one offload moved. */
export interface OffloadResult {
  /** Number of events whose payload left memory. */
  readonly events: number
  /** Serialized size of those payloads. */
  readonly bytes: number
}

/**
 * Move payloads out of memory in batches. Each batch is written completely
 * before the data's events are replaced, so a failed write leaves the
 * remaining events in memory. Payloads below the size limit and payloads
 * already offloaded stay as they are, and so does all data that cannot
 * substitute its events.
 * @param data - Session data holding the events.
 * @param payloads - destination owned by the same data.
 * @param seqs - candidate events in ascending order.
 * @param limits - size limit and batch size.
 * @param signal - stops between batches; the moved batches stay moved.
 * @returns the number and size of the moved payloads.
 * @throws the file system error of a failed write.
 */
export async function offloadPayloads(
  data: ReadonlySessionData,
  payloads: ColdPayloads,
  seqs: readonly SessionSeq[],
  limits: OffloadLimits,
  signal: AbortSignal,
): Promise<OffloadResult> {
  if (data.substituteEvents === undefined) return { events: 0, bytes: 0 }
  let events = 0
  let bytes = 0
  let batch: SerializedPayload[] = []
  let batchBytes = 0
  const flush = async (): Promise<void> => {
    if (batch.length === 0) return
    const substitutes = await payloads.store(batch)
    data.substituteEvents?.(substitutes)
    events += batch.length
    bytes += batchBytes
    batch = []
    batchBytes = 0
  }
  let window: readonly SessionEvent[] = []
  let windowStart = 0
  for (const seq of seqs) {
    if (signal.aborted) break
    if (seq >= windowStart + window.length) {
      windowStart = seq
      window = await data.readEvents(SessionLogOffset(seq), SessionLogOffset(Math.min(seq + READ_WINDOW_EVENTS, data.seq)))
    }
    const event = window[seq - windowStart]
    if (event === undefined || isOffloaded(event)) continue
    const json = JSON.stringify(event.data)
    if (json.length < limits.minPayloadBytes) continue
    batch.push({ event, json })
    batchBytes += Buffer.byteLength(json)
    if (batchBytes >= limits.writeBatchBytes) await flush()
  }
  await flush()
  return { events, bytes }
}

/**
 * Offload read-only data completely except its most recent events: no Agent
 * runs over it, so none of it is Agent context.
 * @param data - data opened for reading.
 * @param limits - retained event count, sizes, and directory.
 * @param signal - stops between batches.
 * @returns what was moved.
 */
export function offloadReadonlyData(data: ReadonlySessionData, limits: OffloadLimits, signal: AbortSignal): Promise<OffloadResult> {
  const seqs = Array.from({ length: Math.max(0, data.seq - limits.recentEvents) }, (_, seq) => SessionSeq(seq))
  return offloadPayloads(data, new ColdPayloads(data.header.id, limits.directory, limits.readCacheBytes), seqs, limits, signal)
}

/**
 * Selects the events of one live Session that are neither on its
 * model-visible surface nor recent, and moves their payloads. The surface only
 * gains newly appended events, so an event that left it never returns.
 */
export class LiveSessionOffload {
  private readonly payloads: ColdPayloads
  /** Every event below this offset was examined by an earlier pass. */
  private examined = 0
  /** Examined events that stayed in memory because the surface contained them. */
  private onSurface: SessionSeq[] = []

  /**
   * @param session - live Session whose events are examined.
   * @param limits - retained event count, sizes, and directory.
   */
  constructor(private readonly session: Session, private readonly limits: OffloadLimits) {
    this.payloads = new ColdPayloads(session.id, limits.directory, limits.readCacheBytes)
  }

  /** Number of events appended since the latest pass that are no longer recent. */
  get backlog(): number {
    return this.session.seq - this.limits.recentEvents - this.examined
  }

  /**
   * Run one pass over the events that became eligible since the previous one. Passes must not overlap.
   * @param signal - stops between batches; the next pass does not revisit events a stopped pass skipped.
   * @returns what was moved.
   */
  async run(signal: AbortSignal): Promise<OffloadResult> {
    const surface = new Set(this.session.surface.nodes)
    const end = Math.max(this.examined, this.session.seq - this.limits.recentEvents)
    const candidates: SessionSeq[] = []
    const kept: SessionSeq[] = []
    for (const seq of this.onSurface) (surface.has(seq) ? kept : candidates).push(seq)
    for (let offset = this.examined; offset < end; offset++) {
      const seq = SessionSeq(offset)
      ;(surface.has(seq) ? kept : candidates).push(seq)
    }
    this.examined = end
    this.onSurface = kept
    return offloadPayloads(this.session.readonlyView(), this.payloads, candidates, this.limits, signal)
  }
}
