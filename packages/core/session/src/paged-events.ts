/**
 * Event arrays whose leading events are read from storage when they are used.
 * They behave like ordinary event arrays, so code that indexes, walks, or
 * slices a log works unchanged; only events appended to them are held.
 * @module @deepseek-ai/dsh-session/paged-events
 */

import type { SessionEvent, SessionSeq } from './types.ts'

/** Where the surface fold of a complete log ended, for a log without message projections. */
export interface SessionSurfaceCheckpoint {
  readonly nodes: readonly SessionSeq[]
  readonly replaceGeneration: number
  readonly contentGeneration: number
}

/** Random access to stored events that passed the validation of a Session log. */
export interface SessionEventPages {
  readonly length: number
  /**
   * Read one event. Reading `type` or `seq` of the result needs no storage access; other fields may be read on first use.
   * @param index - position below {@link length}.
   * @returns the deeply frozen event; equal positions may return different objects.
   */
  eventAt(index: number): SessionEvent
  /**
   * Read the type of one event without reading storage.
   * @param index - position below {@link length}.
   * @returns its `type`.
   */
  typeAt(index: number): string
  /** Surface after the last event; absent when a reader has to fold it. */
  readonly surface?: SessionSurfaceCheckpoint | undefined
}

/** Stores the events pushed to a paged array instead of holding them. */
export interface SessionEventSink {
  /** @param event - the event at the end of the array. */
  push(event: SessionEvent): void
}

interface PageRange {
  readonly pages: SessionEventPages
  readonly start: number
  end: number
}

const LIST = Symbol('paged session events')

/** Position an array property name stands for. */
function arrayIndex(key: string): number | undefined {
  const first = key.charCodeAt(0)
  if (first < 48 || first > 57) return undefined
  const index = Number(key)
  return Number.isSafeInteger(index) && String(index) === key ? index : undefined
}

/** Clamp one bound of `Array.prototype.slice`. */
function sliceBound(value: number | undefined, length: number, fallback: number): number {
  if (value === undefined) return fallback
  return value < 0 ? Math.max(0, length + value) : Math.min(value, length)
}

/** Contents and behavior of one paged array; `target` only carries its length and whether it is frozen. */
class PagedEventList implements ProxyHandler<SessionEvent[]> {
  private readonly target: SessionEvent[] = []
  /** Events in `ranges`. */
  private stored: number

  private constructor(
    readonly ranges: readonly PageRange[], private readonly tail: SessionEvent[], private readonly sink: SessionEventSink | undefined,
  ) {
    this.stored = ranges.reduce((sum, { start, end }) => sum + end - start, 0)
    this.target.length = this.stored + tail.length
  }

  static create(ranges: readonly PageRange[], tail: SessionEvent[], sink?: SessionEventSink): SessionEvent[] {
    const list = new PagedEventList(ranges, tail, sink)
    return new Proxy(list.target, list)
  }

  get(target: SessionEvent[], key: string | symbol, receiver: unknown): unknown {
    if (typeof key === 'symbol') return key === LIST ? this : Reflect.get(target, key, receiver)
    const index = arrayIndex(key)
    if (index !== undefined) return index < target.length ? this.eventAt(index) : undefined
    switch (key) {
      case 'push': return this.push
      case 'slice': return this.slice
      case 'concat': return this.concat
      default: {
        const value: unknown = Reflect.get(target, key, receiver)
        return value
      }
    }
  }

  set(target: SessionEvent[], key: string | symbol, value: unknown): boolean {
    const index = typeof key === 'string' ? arrayIndex(key) : undefined
    if (index === undefined || Object.isFrozen(target)) return key === 'length' && value === target.length
    if (index === target.length) {
      this.push(value as SessionEvent)
      return true
    }
    if (index < this.stored || index > target.length) return false
    this.tail[index - this.stored] = value as SessionEvent
    return true
  }

  has(target: SessionEvent[], key: string | symbol): boolean {
    const index = typeof key === 'string' ? arrayIndex(key) : undefined
    return index === undefined ? Reflect.has(target, key) : index < target.length
  }

  ownKeys(target: SessionEvent[]): ArrayLike<string | symbol> {
    // A frozen target may not report keys it does not hold.
    if (!Object.isExtensible(target)) return Reflect.ownKeys(target)
    return [...Array.from({ length: target.length }, (_, index) => String(index)), 'length']
  }

  getOwnPropertyDescriptor(target: SessionEvent[], key: string | symbol): PropertyDescriptor | undefined {
    const index = typeof key === 'string' ? arrayIndex(key) : undefined
    if (index === undefined || index >= target.length || !Object.isExtensible(target)) return Reflect.getOwnPropertyDescriptor(target, key)
    return { value: this.eventAt(index), writable: true, enumerable: true, configurable: true }
  }

  defineProperty(target: SessionEvent[], key: string | symbol, descriptor: PropertyDescriptor): boolean {
    return key === 'length' && Reflect.defineProperty(target, key, descriptor)
  }

  deleteProperty(): boolean { return false }

  private eventAt(index: number): SessionEvent {
    let offset = index
    for (const { pages, start, end } of this.ranges) {
      if (offset < end - start) return pages.eventAt(start + offset)
      offset -= end - start
    }
    return this.tail[offset] as SessionEvent
  }

  /** Walk the events of some types; the others are not even made. */
  *ofTypes(types: ReadonlySet<string>, isNewestFirst: boolean): Generator<SessionEvent, void, void> {
    const parts = [...this.ranges, { pages: new HeldEvents(this.tail), start: 0, end: this.tail.length }]
    for (const { pages, start, end } of isNewestFirst ? parts.toReversed() : parts) {
      for (let step = 0; step < end - start; step++) {
        const index = isNewestFirst ? end - 1 - step : start + step
        if (types.has(pages.typeAt(index))) yield pages.eventAt(index)
      }
    }
  }

  private readonly push = (...events: SessionEvent[]): number => {
    if (Object.isFrozen(this.target)) throw /* plain-error: Like any frozen array. */ new TypeError('cannot add to a frozen event array')
    for (const event of events) {
      if (this.sink === undefined) {
        this.tail.push(event)
      } else {
        this.sink.push(event)
        ;(this.ranges.at(-1) as PageRange).end += 1
        this.stored += 1
      }
      this.target.length += 1
    }
    return this.target.length
  }

  private readonly slice = (from?: number, to?: number): SessionEvent[] => {
    const { length } = this.target
    const start = sliceBound(from, length, 0)
    const end = Math.max(start, sliceBound(to, length, length))
    const ranges: PageRange[] = []
    let offset = 0
    for (const range of this.ranges) {
      const count = range.end - range.start
      const [first, last] = [Math.max(start - offset, 0), Math.min(end - offset, count)]
      if (first < last) ranges.push({ pages: range.pages, start: range.start + first, end: range.start + last })
      offset += count
    }
    return PagedEventList.create(ranges, this.tail.slice(Math.max(start - this.stored, 0), Math.max(end - this.stored, 0)))
  }

  private readonly concat = (...others: (readonly SessionEvent[] | SessionEvent)[]): SessionEvent[] => {
    const joined = this.slice()
    for (const other of others) joined.push(...Array.isArray(other) ? other as readonly SessionEvent[] : [other as SessionEvent])
    return joined
  }
}

function listOf(events: readonly SessionEvent[]): PagedEventList | undefined {
  return (events as { readonly [LIST]?: PagedEventList })[LIST]
}

/**
 * Make an array of stored events.
 * @param pages - stored events; the array covers those present now.
 * @param sink - receives appended events, which `pages` then has to return; omitted to hold them in memory.
 * @param before - events that `pages` continues.
 * @returns the array. Its `slice` returns another paged array; other methods that build arrays hold what they return.
 */
export function createPagedEvents(pages: SessionEventPages, sink?: SessionEventSink, before: readonly SessionEvent[] = []): SessionEvent[] {
  return PagedEventList.create([...rangesOf(before), { pages, start: 0, end: pages.length }], [], sink)
}

/**
 * Test whether reading an array may read storage.
 * @param events - any event array.
 * @returns whether it was made from stored pages.
 */
export function isPagedEvents(events: readonly SessionEvent[]): boolean {
  return listOf(events) !== undefined
}

/**
 * Walk the events of some types.
 * @param events - any event array, which must not change during the walk.
 * @param types - wanted types.
 * @param order - whether to start at the first event, which is the default, or at the last one.
 * @returns the matching events in that order; storage is read only for them.
 */
export function* eventsOfTypes(
  events: readonly SessionEvent[], types: ReadonlySet<string>, order: 'oldest-first' | 'newest-first' = 'oldest-first',
): Generator<SessionEvent, void, void> {
  const isNewestFirst = order === 'newest-first'
  const list = listOf(events)
  if (list !== undefined) {
    yield* list.ofTypes(types, isNewestFirst)
    return
  }
  for (let step = 0; step < events.length; step++) {
    const event = events[isNewestFirst ? events.length - 1 - step : step] as SessionEvent
    if (types.has(event.type)) yield event
  }
}

/**
 * Count the leading events that were validated when they became part of a paged array.
 * @param events - a log from seq 0.
 * @returns the count; 0 for an ordinary array.
 */
export function storedEventCount(events: readonly SessionEvent[]): number {
  const count = (listOf(events)?.ranges ?? []).reduce((sum, { start, end }) => sum + end - start, 0)
  // A slice that starts later or leaves a gap is not the start of a log.
  return count > 0 && events[0]?.seq === 0 && events[count - 1]?.seq === count - 1 ? count : 0
}

/**
 * Read where the surface fold over the stored part of a log ended.
 * @param events - a log from seq 0.
 * @returns the checkpoint and the number of events it covers, or undefined when the surface has to be folded from seq 0.
 */
export function storedSurface(
  events: readonly SessionEvent[],
): { readonly surface: SessionSurfaceCheckpoint; readonly eventCount: number } | undefined {
  const [first] = listOf(events)?.ranges ?? []
  if (first?.pages.surface === undefined || first.start !== 0 || first.end !== first.pages.length) return undefined
  return { surface: first.pages.surface, eventCount: first.end }
}

/**
 * Replace the first events of a log.
 * @param prefix - the new first events.
 * @param events - the log.
 * @returns a new array holding `prefix` and the events of `events` that follow; paged when either is.
 */
export function replaceEventPrefix(prefix: readonly SessionEvent[], events: readonly SessionEvent[]): SessionEvent[] {
  const rest = events.slice(prefix.length)
  if (!isPagedEvents(prefix) && !isPagedEvents(rest)) return [...prefix, ...rest]
  const ranges = [...rangesOf(prefix), ...rangesOf(rest)]
  // Events after the last stored one stay in the part of the array that may grow and change.
  const last = ranges.findLastIndex(({ pages }) => !(pages instanceof HeldEvents))
  const tail = ranges.slice(last + 1).flatMap(({ pages, start, end }) =>
    Array.from({ length: end - start }, (_, index) => pages.eventAt(start + index)))
  return PagedEventList.create(ranges.slice(0, last + 1), tail)
}

/** Describe any event array as ranges of pages. */
function rangesOf(events: readonly SessionEvent[]): PageRange[] {
  const stored = (listOf(events)?.ranges ?? []).map(range => ({ ...range }))
  const held = events.slice(stored.reduce((sum, { start, end }) => sum + end - start, 0))
  return held.length === 0 ? stored : [...stored, { pages: new HeldEvents([...held]), start: 0, end: held.length }]
}

/** Events in memory between stored ones. */
class HeldEvents implements SessionEventPages {
  constructor(private readonly events: readonly SessionEvent[]) {}
  get length(): number { return this.events.length }
  eventAt(index: number): SessionEvent { return this.events[index] as SessionEvent }
  typeAt(index: number): string { return this.eventAt(index).type }
}

/**
 * Select the events that decide how an interrupted final turn is closed, without reading the turns before it.
 * @param events - a log from seq 0.
 * @returns the start of the open turn followed by the events from the end of its last finished step on, or nothing when
 *   no turn is open.
 */
export function openTurnEvents(events: readonly SessionEvent[]): readonly SessionEvent[] {
  let from = events.length
  let finished = false
  for (let index = events.length - 1; index >= 0; index--) {
    const event = events[index] as SessionEvent
    if (event.type === 'turn/end') return []
    if (!finished) from = index
    if (event.type === 'step/end') finished = true
    if (event.type === 'turn/start') return from === index ? events.slice(index) : [event, ...events.slice(from)]
  }
  return []
}
