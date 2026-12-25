/**
 * Decides where the readable history of a log starts and removes the content
 * of older events while keeping everything log validation and replay read.
 * @module @deepseek-ai/dsh-sparse-session/reduce
 */

import { createHash } from 'node:crypto'
import { isSurfaceEvent, SessionLogOffset, SessionSeq, TOOL_NOT_STARTED } from '@deepseek-ai/dsh-session'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { deepFreeze } from '@deepseek-ai/dsh-util-values'

/** Where history starts, and what older events keep. */
export interface HistoryCut {
  /** Seq from which every event stays complete and readable. */
  readonly historyStart: SessionLogOffset
  /** Older events that stay complete in memory, such as the system prompt; readers do not offer them. */
  readonly kept: ReadonlySet<SessionSeq>
  /** Older results and prompts whose replacement stays complete; validation compares everything but their content. */
  readonly rewritten: ReadonlySet<SessionSeq>
  /** Surface of the complete log, which the reduced log has to replay to. */
  readonly surface: readonly SessionSeq[]
}

/** Longest string outside message text that a message or tool event keeps; longer ones are content, not metadata. */
const MAX_METADATA_LENGTH = 64
/** Property names of identifiers, which other events repeat. */
const IDENTIFIER = /(?:^id|Id)$/u
/** Events whose long strings are content even outside text blocks, such as a diff in the metadata of a tool result. */
const CONTENT_EVENT = /^(?:user|assistant|developer|system|tool|compaction)\//u

/**
 * Finds the history an Agent context no longer uses: everything before the
 * oldest message after which no message left the surface. Messages the latest
 * model answer was based on stay complete in memory until the next answer,
 * because token accounting compares the current surface with them. The finder
 * keeps the type of each event and the surface, never an event.
 */
export class HistoryCutFinder {
  private readonly surface: SessionSeq[] = []
  /** A result or system prompt rewritten in place did not leave the context: replacement seq to original seq. */
  private readonly originals = new Map<SessionSeq, SessionSeq>()
  private answered: readonly SessionSeq[] = []
  private lastLeft = -1
  private readonly types: string[] = []
  /** One shared string per type, so that a parsed event's own copy is not kept. */
  private readonly names = new Map<string, string>()

  /**
   * Take the next event into account.
   * @param event - event of the log, complete or already reduced.
   */
  add(event: SessionEvent): void {
    const name = this.names.get(event.type) ?? event.type
    this.names.set(name, name)
    this.types.push(name)
    if (isSurfaceEvent(event)) {
      const { surface } = this
      const { surfaceOp } = event
      if (surfaceOp === 'append') {
        surface.push(event.seq)
      } else {
        const start = surface.indexOf(surfaceOp.startSeq)
        const removed = surface.splice(start, surface.indexOf(surfaceOp.endSeq) - start + 1, event.seq)
        const [only] = removed
        if (removed.length === 1 && only !== undefined && (event.type === 'tool/result' || event.type === 'system/message')) {
          this.originals.set(event.seq, only)
        } else {
          for (const seq of removed) this.lastLeft = Math.max(this.lastLeft, seq)
        }
      }
    }
    if (event.type === 'assistant/message') this.answered = [...this.surface]
  }

  /**
   * Find the cut after the events added so far.
   * @returns the cut, or undefined when no message left the context.
   */
  finish(): HistoryCut | undefined {
    const { surface, answered, originals, types } = this
    let start = this.lastLeft + 1
    if (start === 0) return undefined
    // The end markers of the step and turn whose messages are gone would open the history without their start.
    while (types[start] === 'step/end' || types[start] === 'turn/end') start++

    const kept = new Set([...surface, ...answered].filter(seq => seq < start))
    // Validation and tool review match a complete model message with the records of its calls.
    let inKeptStep = false
    for (let index = 0; index < start; index++) {
      const type = types[index] as string
      const seq = SessionSeq(index)
      if (type === 'assistant/message') inKeptStep = kept.has(seq)
      else if (type === 'step/end') inKeptStep = false
      else if (inKeptStep && type.startsWith('tool/') && type !== 'tool/result') kept.add(seq)
    }
    const rewritten = new Set<SessionSeq>()
    for (const replacement of originals.keys()) {
      if (replacement < start && !kept.has(replacement)) continue
      for (let seq = originals.get(replacement); seq !== undefined; seq = originals.get(seq)) {
        if (seq < start && !kept.has(seq)) rewritten.add(seq)
      }
    }
    return { historyStart: SessionLogOffset(start), kept, rewritten, surface: [...surface] }
  }
}

/**
 * Find the cut of a log in memory.
 * @param events - contiguous events from seq 0, complete or already reduced.
 * @returns the cut, or undefined when no message left the context.
 */
export function findHistoryCut(events: readonly SessionEvent[]): HistoryCut | undefined {
  const finder = new HistoryCutFinder()
  for (const event of events) finder.add(event)
  return finder.finish()
}

/** Replace one long string by a short digest, so equal values stay equal and nonempty while the text is gone. */
function digest(value: string): string {
  return createHash('sha256').update(value).digest('base64url').slice(0, 22)
}

/** Remove content below one payload value; returns the value itself when it holds none. `key` names the property that holds it. */
function strip(value: unknown, key: string, longStrings: boolean): unknown {
  if (typeof value === 'string') {
    if (key === 'text' || key === 'content') return ''
    if (key === 'arguments') return '{}'
    // A path decides where a restored Session works.
    return longStrings && value.length > MAX_METADATA_LENGTH && key !== 'cwd' && !IDENTIFIER.test(key) ? digest(value) : value
  }
  if (typeof value !== 'object' || value === null) return value
  if (key === 'arguments') return Object.keys(value).length === 0 ? value : {}
  if (Array.isArray(value)) {
    if (key === 'stream') return value.length === 0 ? value : []
    const items = value.map(item => strip(item, key === 'content' ? '' : key, longStrings))
    return items.some((item, index) => item !== value[index]) ? items : value
  }
  const entries = Object.entries(value).map(([name, item]) => [name, strip(item, name, longStrings)] as const)
  return entries.some(([name, item]) => item !== (value as Record<string, unknown>)[name]) ? Object.fromEntries(entries) : value
}

/**
 * Remove the content of one event: message text, reasoning, tool arguments and
 * results, streams, and summaries. Its seq, type, time, surface metadata,
 * identifiers, and short metadata stay.
 * @param event - committed event.
 * @returns a deeply frozen event, or `event` itself when it holds no content.
 */
export function stripContent(event: SessionEvent): SessionEvent {
  // Later tool updates refer to the definitions; the text of a not-started result is fixed and validated.
  if (event.type === 'request/header' || (event.type === 'tool/result' && event.data.error?.code === TOOL_NOT_STARTED)) return event
  const data = strip(event.data, '', CONTENT_EVENT.test(event.type))
  return data === event.data ? event : deepFreeze({ ...event, data } as SessionEvent)
}

/** Remove only the message content of a result or system prompt that a complete event replaced. */
function stripMessageContent(event: SessionEvent<'tool/result' | 'system/message'>): SessionEvent {
  const content = strip(event.data.message.content, 'content', false)
  if (content === event.data.message.content) return event
  return deepFreeze({ ...event, data: { ...event.data, message: { ...event.data.message, content } } } as SessionEvent)
}

/**
 * Remove the content of one event unless the cut keeps it.
 * @param event - event of the log the cut was found in.
 * @param cut - result of {@link HistoryCutFinder}.
 * @returns the reduced event, or `event` itself when nothing is removed.
 */
export function reduceEvent(event: SessionEvent, cut: HistoryCut): SessionEvent {
  if (event.seq >= cut.historyStart || cut.kept.has(event.seq)) return event
  return cut.rewritten.has(event.seq)
    ? stripMessageContent(event as SessionEvent<'tool/result' | 'system/message'>)
    : stripContent(event)
}

/**
 * Remove the content of every event before a cut, except what the cut keeps.
 * @param events - contiguous events from seq 0.
 * @param cut - result of {@link findHistoryCut} for the same events.
 * @returns the same number of events; unchanged events are the same objects.
 */
export function reduceEvents(events: readonly SessionEvent[], cut: HistoryCut): SessionEvent[] {
  return events.map(event => reduceEvent(event, cut))
}
