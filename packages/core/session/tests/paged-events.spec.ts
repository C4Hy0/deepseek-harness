/** Paged event arrays compared with ordinary arrays of the same events. */
import { describe, expect, it, vi } from 'vitest'
import {
  checkSessionLog, createPagedEvents, eventsOfTypes, interruptedTurnClosers, isPagedEvents, openTurnEvents, replaceEventPrefix, SessionId,
  SessionLogOffset, SessionSeq, storedEventCount, storedSurface,
} from '../src/index.ts'
import type { SessionEvent, SessionEventPages } from '../src/index.ts'

const turnEvent = (seq: number): SessionEvent => (seq % 2 === 0
  ? { type: 'turn/start', seq: SessionSeq(seq), time: seq, data: { turn: seq / 2 + 1 } }
  : { type: 'turn/end', seq: SessionSeq(seq), time: seq, data: { turn: (seq + 1) / 2, reason: { kind: 'completed' } } })
const log = (count: number): SessionEvent[] => Array.from({ length: count }, (_, seq) => turnEvent(seq))

/** Pages over an array, which count the events that are read. */
function pagesOf(events: SessionEvent[]) {
  const read = vi.fn((index: number) => events[index] as SessionEvent)
  const typeAt = (index: number): string => (events[index] as SessionEvent).type
  const pages: SessionEventPages = { get length() { return events.length }, eventAt: read, typeAt }
  return { pages, read }
}

describe('a paged event array', () => {
  const events = log(10)
  const paged = (): SessionEvent[] => {
    const array = createPagedEvents(pagesOf(events.slice(0, 7)).pages)
    array.push(...events.slice(7))
    return array
  }

  it('answers like an ordinary array with the same events', () => {
    const array = paged()
    expect(Array.isArray(array)).toBe(true)
    expect(array).toHaveLength(10)
    expect(array).toEqual(events)
    expect([...array]).toEqual(events)
    expect(array[10]).toBeUndefined()
    expect(array.at(-1)).toBe(events[9])
    expect([6 in array, 10 in array, 'length' in array]).toEqual([true, false, true])
    expect(Object.keys(array)).toEqual(Object.keys(events))
    expect(array.map(event => event.seq)).toEqual(events.map(event => event.seq))
    expect(array.findLast(event => event.type === 'turn/start')).toBe(events[8])
    expect(JSON.stringify(array)).toBe(JSON.stringify(events))
    expect(array.concat(turnEvent(10), [turnEvent(11)])).toEqual(log(12))
    expect(array).toHaveLength(10)
  })

  it.each([[0, 10], [2, 5], [6, 9], [8, 10], [-3, undefined], [3, -2], [5, 5], [7, 2], [0, 99]])('slices from %s to %s without reading events', (from, to) => {
    const { pages, read } = pagesOf(events.slice(0, 7))
    const array = createPagedEvents(pages)
    array.push(...events.slice(7))
    const slice = array.slice(from, to)
    expect(isPagedEvents(slice)).toBe(true)
    expect(read).not.toHaveBeenCalled()
    expect(slice).toEqual(events.slice(from, to))
    expect(slice.slice(1)).toEqual(events.slice(from, to).slice(1))
  })

  it('grows at its end alone, and never when it is frozen', () => {
    const array = paged()
    const slice = array.slice()
    array[10] = turnEvent(10)
    array[9] = { ...turnEvent(9), time: 99 }
    expect(array.map(event => event.time)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 99, 10])
    expect(slice).toEqual(events)
    expect(() => { array[2] = turnEvent(2) }).toThrow(TypeError)
    expect(() => { array[20] = turnEvent(20) }).toThrow(TypeError)
    expect(() => { array.length = 3 }).toThrow(TypeError)
    expect(Reflect.deleteProperty(array, 9)).toBe(false)
    const frozen = Object.freeze(array.slice())
    expect(Object.isFrozen(frozen)).toBe(true)
    expect(() => (frozen as SessionEvent[]).push(turnEvent(11))).toThrow(TypeError)
    expect([frozen.length, frozen[3], frozen.slice(3, 4)]).toEqual([11, events[3], [events[3]]])
  })

  it('stores what is added when it has a sink, also after events of another log', () => {
    const stored: SessionEvent[] = []
    const { pages } = pagesOf(stored)
    const array = createPagedEvents(pages, { push: (event) => { stored.push(event) } }, events.slice(0, 4))
    array.push(...events.slice(4, 6))
    array.push(...events.slice(6))
    expect(stored).toEqual(events.slice(4))
    expect(array).toEqual(events)
  })

  it('finds events by type without reading the others', () => {
    const { pages, read } = pagesOf(events)
    const array = createPagedEvents(pages)
    array.push(turnEvent(10))
    const types = new Set(['turn/start'])
    expect([...eventsOfTypes(array, types)].map(event => event.seq)).toEqual([0, 2, 4, 6, 8, 10])
    expect(read).toHaveBeenCalledTimes(5)
    expect([...eventsOfTypes(events, types)]).toHaveLength(5)
    for (const log of [array, events]) {
      const [newest] = eventsOfTypes(log, types, 'newest-first')
      expect([newest?.seq, [...eventsOfTypes(log, types, 'newest-first')].toReversed()]).toEqual([log === array ? 10 : 8, [...eventsOfTypes(log, types)]])
    }
  })
})

describe('replacing the first events of a log', () => {
  const events = log(9)
  const isStored = (count: number): SessionEvent[] => createPagedEvents(pagesOf(events.slice(0, count)).pages)

  it.each([
    ['ordinary by ordinary', events.slice(0, 4), events, false],
    ['ordinary by stored', isStored(4), events, true],
    ['stored by ordinary', events.slice(0, 4), isStored(9), true],
    ['stored by stored', isStored(4), isStored(9), true],
    ['part of the stored ones', events.slice(0, 2), isStored(6).concat(events.slice(6)), true],
    ['all', isStored(9), events, true],
  ])('%s events keeps the others', (_case, prefix, held, paged) => {
    const result = replaceEventPrefix(prefix, held)
    expect(isPagedEvents(result)).toBe(paged)
    expect(result).toEqual(events)
    result.push(turnEvent(9))
    expect(result).toEqual(log(10))
    expect(held).toHaveLength(9)
  })
})

describe('checks of a stored log', () => {
  const header = { version: 4, id: SessionId('paged'), createdAt: 1, isSeeded: false, delegationDepth: 0 } as never

  it('read only what storage did not validate, and copy nothing', () => {
    const unread = log(6).map(({ type, seq }) => ({ type, seq, get data(): never { throw new Error('read from storage') } }) as object as SessionEvent)
    const events = createPagedEvents(pagesOf(unread).pages)
    events.push({ ...turnEvent(6), data: { turn: 4 } } as SessionEvent)
    expect(storedEventCount(events)).toBe(6)
    const checked = checkSessionLog(SessionId('paged'), header, events, SessionLogOffset(0), 'snapshot')
    expect(isPagedEvents(checked.events)).toBe(true)
    expect(checked.events).not.toBe(events)
    expect(Object.isFrozen(checked.events[6])).toBe(true)
    events.push({ ...turnEvent(9) })
    expect(() => checkSessionLog(SessionId('paged'), header, events, SessionLogOffset(0), 'snapshot')).toThrow('at index 7 has seq 9')
    expect(storedEventCount(log(3))).toBe(0)
    expect(storedEventCount(events.slice(2))).toBe(0)
  })

  it('offer the surface of the stored part only to a log that has all of it', () => {
    const surface = { nodes: [], replaceGeneration: 0, contentGeneration: 0 }
    const events = createPagedEvents({ ...pagesOf(log(6)).pages, length: 6, surface })
    expect(storedSurface(events)).toEqual({ surface, eventCount: 6 })
    expect(storedSurface(events.slice(0, 5))).toBeUndefined()
    expect(storedSurface(events.slice(1))).toBeUndefined()
    expect(storedSurface(createPagedEvents(pagesOf(log(6)).pages))).toBeUndefined()
    expect(storedSurface(log(2))).toBeUndefined()
  })

  it('close an interrupted turn like a log in memory, from its last step', () => {
    const at = (type: SessionEvent['type'], seq: number, data: object): SessionEvent =>
      ({ type, seq: SessionSeq(seq), time: seq, data }) as SessionEvent
    const interrupted = [
      at('turn/start', 0, { turn: 1 }), at('turn/end', 1, { turn: 1, reason: { kind: 'completed' } }), at('turn/start', 2, { turn: 2 }),
      at('step/start', 3, { turn: 2, step: 1 }), at('step/end', 4, { turn: 2, step: 1 }), at('step/start', 5, { turn: 2, step: 2 }),
      { ...at('assistant/message', 6, {
        turn: 2, step: 2, stream: [],
        message: { role: 'assistant', id: 'a', source: { kind: 'model', provider: 'p', model: 'm' }, content: [{ type: 'tool-call', id: 'c', name: 'n', arguments: '{}' }] },
      }), surfaceOp: 'append' } as SessionEvent,
      at('tool/call', 7, { turn: 2, step: 2, callId: 'c', name: 'n', arguments: '{}' }),
    ]
    for (let length = 0; length <= interrupted.length; length++) {
      const events = interrupted.slice(0, length)
      expect(interruptedTurnClosers(createPagedEvents(pagesOf(events).pages))).toEqual(interruptedTurnClosers(events))
    }
    expect(openTurnEvents(interrupted).map(event => event.seq)).toEqual([2, 4, 5, 6, 7])
    expect(openTurnEvents([])).toEqual([])
  })
})
