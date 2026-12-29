/**
 * Checkpoint rows in the State Map of `ctx.sessionData`: rows a provider hands
 * to `restoreFromCheckpoint` seed the cells of opened data through the
 * registered definitions, and the base service decodes no rows without a log.
 */
import { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import { MemorySessionDataService } from '@deepseek-ai/dsh-agent-loop-testkit'
import { buildSessionHeader, SessionLogOffset, SessionSeq } from '@deepseek-ai/dsh-session'
import type { SessionEvent, SessionHistoryReduction, SessionId } from '@deepseek-ai/dsh-session'
import type { SessionData, SessionStateRegistration, SessionStoredStateRows } from '@deepseek-ai/dsh-session-data'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { z } from 'zod'

const id = (raw: string): SessionId => brandString<SessionId>(raw)

function turnStart(seq: number): SessionEvent {
  return { type: 'turn/start', seq: SessionSeq(seq), time: seq, data: { turn: seq + 1 } }
}

/** Counts every event from `start`, persisted at `stateVersion` 1. */
function counting(key: string, start = 0): SessionStateRegistration<string, number> {
  return { key, init: () => start, apply: state => state + 1, stateVersion: 1, stateSchema: z.number().int() }
}

async function memoryContext(): Promise<Context> {
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  await ctx.use(MemorySessionDataService)
  return ctx
}

/** The Memory provider of `ctx`, for decoded-log replays. */
function provider(ctx: Context): MemorySessionDataService {
  const service = ctx.get('sessionData')
  if (!(service instanceof MemorySessionDataService)) throw new Error('Memory provider is not mounted')
  return service
}

/** Replay `turns` turn starts under `raw`, seeding the cells from `checkpoint` as a read open does. */
function replay(ctx: Context, raw: string, turns: number, checkpoint: SessionStoredStateRows): SessionData {
  return provider(ctx).replayDecodedLog({
    header: buildSessionHeader(id(raw)),
    events: Array.from({ length: turns }, (_, seq) => turnStart(seq)),
    inheritedEventCount: SessionLogOffset(0),
    eventState: 'detached',
  }, { checkpoint })
}

const rows = (seq: number, val: unknown, ver = 1): SessionStoredStateRows => ({ 'test/restored': { ver, seq: SessionSeq(seq), val } })

describe('checkpoint rows', () => {
  it('seed the cell from a row of the live generation and fold only the events past it', async () => {
    const ctx = await memoryContext()
    const apply = vi.fn((state: number, _event: SessionEvent) => state + 1)
    await ctx.sessionData.register({ ...counting('test/restored'), apply })
    const data = replay(ctx, 'rows-seeded', 5, rows(2, 100))
    // The row folded to the log end during the restore; the read serves the cell without folding again.
    expect(apply.mock.calls.map(([, event]) => event.seq)).toEqual([3, 4])
    expect(data.getState('test/restored')).toEqual({ value: 102, meta: { seq: 4, stateVersion: 1, registered: true, error: false } })
    expect(apply).toHaveBeenCalledTimes(2)
    // A row at the log end seeds the cell as it is.
    expect(replay(ctx, 'rows-current', 3, rows(2, 100)).getState('test/restored')?.value).toBe(100)
    expect(apply).toHaveBeenCalledTimes(2)
  })

  it('skip a row whose version differs, whose state fails the schema, whose key is not live, or whose key has no schema', async () => {
    const ctx = await memoryContext()
    await ctx.sessionData.register(counting('test/restored'))
    const released = await ctx.sessionData.register(counting('test/released'))
    await released.dispose()
    const unpersisted = vi.fn((state: number, _event: SessionEvent) => state + 1)
    await ctx.sessionData.register({ key: 'test/unpersisted', init: () => 0, apply: unpersisted })
    const data = replay(ctx, 'rows-skipped', 3, {
      ...rows(2, 100, 2),
      'test/released': { ver: 1, seq: SessionSeq(2), val: 100 },
      'test/unknown': { ver: 1, seq: SessionSeq(2), val: 100 },
      'test/unpersisted': { ver: 1, seq: SessionSeq(2), val: 100 },
    })
    // Every skipped key folds from init on its first read; the released key has no live generation at all.
    expect(unpersisted).not.toHaveBeenCalled()
    expect(data.getState('test/restored')?.value).toBe(3)
    expect(data.getState('test/released')).toBeUndefined()
    expect(data.getState('test/unpersisted')?.value).toBe(3)
    expect(unpersisted).toHaveBeenCalledTimes(3)
    const drifted = replay(ctx, 'rows-drifted', 3, rows(2, 'not a number'))
    expect(drifted.getState('test/restored')?.value).toBe(3)
  })

  it('skip a row past the log end', async () => {
    const ctx = await memoryContext()
    const apply = vi.fn((state: number, _event: SessionEvent) => state + 1)
    await ctx.sessionData.register({ ...counting('test/restored'), apply })
    const overreaching = replay(ctx, 'rows-overreach', 2, rows(5, 100))
    expect(apply).not.toHaveBeenCalled()
    expect(overreaching.getState('test/restored')).toEqual({ value: 2, meta: { seq: 1, stateVersion: 1, registered: true, error: false } })
    expect(apply.mock.calls.map(([, event]) => event.seq)).toEqual([0, 1])
  })

  it('drop a row its key cannot fold through the log, key by key, and refold that key from init on its first read', async () => {
    const ctx = await memoryContext()
    const poisoned = new Error('poisoned row')
    // Folding from the stored `-1` state throws; folding from `init` does not.
    const apply = vi.fn((state: number, _event: SessionEvent) => {
      if (state < 0) throw poisoned
      return state + 1
    })
    await ctx.sessionData.register({ ...counting('test/restored'), apply })
    const other = vi.fn((state: number, _event: SessionEvent) => state + 1)
    await ctx.sessionData.register({ ...counting('test/other'), apply: other })
    const data = replay(ctx, 'rows-poisoned', 3, {
      ...rows(1, -1),
      'test/other': { ver: 1, seq: SessionSeq(1), val: 50 },
    })
    // The restore met the failure at seq 2 and dropped the row; the other key kept its seeded cell.
    expect(apply.mock.calls.map(([state, event]) => [state, event.seq])).toEqual([[-1, 2]])
    expect(other.mock.calls.map(([, event]) => event.seq)).toEqual([2])
    expect(data.getStates(['test/restored', 'test/other'])).toEqual({
      asOfSeq: 2,
      states: { 'test/restored': 3, 'test/other': 51 },
      meta: {
        'test/restored': { seq: 2, stateVersion: 1, registered: true, error: false },
        'test/other': { seq: 2, stateVersion: 1, registered: true, error: false },
      },
    })
    expect(apply.mock.calls.map(([state, event]) => [state, event.seq])).toEqual([[-1, 2], [0, 0], [1, 1], [2, 2]])
  })

  it('leave a key whose fold from init throws to report the failure on its read, with or without a row', async () => {
    const ctx = await memoryContext()
    const failure = new Error('cannot fold')
    await ctx.sessionData.register({ ...counting('test/restored'), apply: () => { throw failure } })
    for (const [raw, checkpoint] of [['rows-broken', rows(0, 9)], ['rows-broken-bare', {}]] as const) {
      const data = replay(ctx, raw, 2, checkpoint)
      expect(data.getState('test/restored')).toEqual({
        value: 0, meta: { seq: -1, stateVersion: 1, registered: true, error: true }, error: failure,
      })
    }
  })

  it('decode nothing without a log on the base service', async () => {
    const ctx = await memoryContext()
    await ctx.sessionData.register(counting('test/restored'))
    expect(ctx.sessionData.getStatesFromCache(buildSessionHeader(id('cached-none')))).toBeUndefined()
    expect(ctx.sessionData.getStatesFromCache(buildSessionHeader(id('cached-none')), ['test/restored'], { acceptLowerFormatVersion: true }))
      .toBeUndefined()
  })
})

describe('states over a reduced log', () => {
  const HISTORY = 3
  /** Data of five turns whose first three lost their content: the reduced turns all read 0. */
  function reducedData(
    ctx: Context, raw: string, reduction: Partial<SessionHistoryReduction> = {}, checkpoint: SessionStoredStateRows = {},
  ) {
    const complete = Array.from({ length: HISTORY }, (_, seq) => turnStart(seq))
    const visitCompleteHistory = vi.fn((visit: (event: SessionEvent) => void) => { for (const event of complete) visit(event) })
    const data = provider(ctx).replayDecodedLog({
      header: buildSessionHeader(id(raw)),
      events: Array.from({ length: 5 }, (_, seq) =>
        seq < HISTORY ? { ...turnStart(seq), data: { turn: 0 } } as SessionEvent : turnStart(seq)),
      inheritedEventCount: SessionLogOffset(0),
      eventState: 'detached',
    }, {
      checkpoint,
      reduction: {
        historyStart: SessionLogOffset(HISTORY), states: {}, foldableStates: [],
        visitCompleteHistory, readCompleteHistory: () => Promise.resolve([]), ...reduction,
      },
    })
    return { data, visitCompleteHistory }
  }
  /** Sums turn numbers, so a fold over reduced turns gives another value. */
  const summing: SessionStateRegistration<string, number> = {
    key: 'test/sum', init: () => 0, apply: (sum, event) => event.type === 'turn/start' ? sum + event.data.turn : sum,
    stateVersion: 1, stateSchema: z.number(),
  }

  it('continue from the value the reduction carries', async () => {
    const ctx = await memoryContext()
    await ctx.sessionData.register(summing)
    const { data, visitCompleteHistory } = reducedData(ctx, 'carried', { states: { 'test/sum': { ver: 1, seq: SessionSeq(2), val: 6 } } })
    expect(data.getState('test/sum')).toMatchObject({ value: 15, meta: { seq: 4 } })
    expect(visitCompleteHistory).not.toHaveBeenCalled()
  })

  it.each([
    ['is missing', {}],
    ['has another version', { 'test/sum': { ver: 2, seq: SessionSeq(2), val: 6 } }],
    ['fails its schema', { 'test/sum': { ver: 1, seq: SessionSeq(2), val: 'six' } }],
  ] as const)('fold the complete stored history when the carried value %s', async (_case, states) => {
    const ctx = await memoryContext()
    await ctx.sessionData.register(summing)
    const { data, visitCompleteHistory } = reducedData(ctx, 'uncarried', { states })
    expect(data.getState('test/sum')?.value).toBe(15)
    expect(visitCompleteHistory).toHaveBeenCalledOnce()
  })

  it('fold the reduced events themselves when the reduction names the state as foldable', async () => {
    const ctx = await memoryContext()
    await ctx.sessionData.register(counting('test/count'))
    const { data, visitCompleteHistory } = reducedData(ctx, 'foldable', { foldableStates: ['test/count'] })
    expect(data.getState('test/count')?.value).toBe(5)
    expect(visitCompleteHistory).not.toHaveBeenCalled()
  })

  it('read the complete stored history once for all states that need it', async () => {
    const ctx = await memoryContext()
    const failing = { ...summing, key: 'test/failing', apply: () => { throw new Error('cannot fold') } }
    for (const state of [summing, { ...summing, key: 'test/other-sum' }, failing]) await ctx.sessionData.register(state)
    const { data, visitCompleteHistory } = reducedData(ctx, 'shared-read')
    expect(data.getState('test/sum')?.value).toBe(15)
    expect(data.getState('test/other-sum')?.value).toBe(15)
    expect(data.getState('test/failing')?.meta).toMatchObject({ seq: -1, error: true })
    expect(visitCompleteHistory).toHaveBeenCalledOnce()
  })

  it('fold from events supplied one at a time to the same values and failures as from a log in memory', async () => {
    const ctx = await memoryContext()
    const late = { ...summing, key: 'test/late', apply: (sum: number, event: SessionEvent) => {
      if (event.seq === 2) throw new Error('cannot fold')
      return sum + 1
    } }
    for (const state of [summing, late, counting('test/count')]) await ctx.sessionData.register(state)
    const data = replay(ctx, 'streamed', 5, {})
    const fold = ctx.sessionData.createStateFold(data.header, data.inheritedEventCount)
    expect(fold.snapshot()).toMatchObject({ asOfSeq: -1, states: { 'test/sum': 0 } })
    for (const event of await data.readEvents()) fold.apply(event)
    const { error: _error, ...expected } = data.getStates()
    expect(fold.snapshot()).toEqual(expected)
    const selected = ctx.sessionData.createStateFold(data.header, data.inheritedEventCount, ['test/count'])
    expect(Object.keys(selected.snapshot().states)).toEqual(['test/count'])
  })

  it('skip events a state declares irrelevant only in long folds, with the same result', async () => {
    const ctx = await memoryContext()
    const apply = vi.fn((sum: number, event: SessionEvent) => event.type === 'turn/start' ? sum + event.data.turn : sum)
    const eventTypes = new Set(['turn/start'])
    const data = replay(ctx, 'typed', 300, {})
    const failing = { ...summing, key: 'test/typed-failing', eventTypes, apply: (sum: number, event: SessionEvent) => {
      if (event.seq === 280) throw new Error('cannot fold')
      return sum + 1
    } }
    // States registered later fold the whole log at once.
    for (const state of [summing, { ...summing, key: 'test/typed', apply, eventTypes }, failing]) await ctx.sessionData.register(state)
    expect(data.getState('test/typed')).toMatchObject({ value: data.getState('test/sum')?.value, meta: { seq: 299, error: false } })
    expect(data.getState('test/typed-failing')).toMatchObject({ value: 280, meta: { seq: 279, error: true } })
    data.append([turnStart(300)])
    expect(data.getState('test/typed')?.value).toBe(data.getState('test/sum')?.value)
  })

  it('continue a fold over supplied events from stored values', async () => {
    const ctx = await memoryContext()
    for (const state of [summing, counting('test/count')]) await ctx.sessionData.register(state)
    const data = replay(ctx, 'continued', 5, {})
    const rows = { 'test/sum': { ver: 1, seq: SessionSeq(2), val: 6 } }
    const fold = ctx.sessionData.createStateFold(data.header, data.inheritedEventCount, undefined, rows)
    expect(fold.snapshot().meta['test/sum']).toMatchObject({ seq: 2 })
    for (const event of await data.readEvents()) fold.apply(event)
    expect(fold.snapshot().states).toEqual(data.getStates().states)
  })

  it('report a storage failure as the failure of the state, not of the other states', async () => {
    const ctx = await memoryContext()
    await ctx.sessionData.register(summing)
    await ctx.sessionData.register(counting('test/count'))
    const failure = new Error('storage is gone')
    const { data } = reducedData(ctx, 'unreadable', { foldableStates: ['test/count'], visitCompleteHistory: () => { throw failure } })
    expect(data.getState('test/sum')).toMatchObject({ value: 0, meta: { seq: -1, error: true }, error: failure })
    expect(data.getState('test/count')?.value).toBe(5)
  })

  it('keep the value a state had reached before the reduction', async () => {
    const ctx = await memoryContext()
    await ctx.sessionData.register(summing)
    const data = replay(ctx, 'live', 5, {})
    expect(data.getState('test/sum')?.value).toBe(15)
    data.replaceHistory?.([{ ...turnStart(0), data: { turn: 0 } } as SessionEvent], {
      historyStart: SessionLogOffset(1), states: {}, foldableStates: [],
      visitCompleteHistory: () => {}, readCompleteHistory: () => Promise.resolve([]),
    })
    data.append([turnStart(5)])
    expect(data.getState('test/sum')?.value).toBe(21)
  })

  it('ignore a checkpoint row older than the removed content', async () => {
    const ctx = await memoryContext()
    await ctx.sessionData.register(summing)
    const carried = { states: { 'test/sum': { ver: 1, seq: SessionSeq(2), val: 6 } } }
    const older = reducedData(ctx, 'older-row', carried, { 'test/sum': { ver: 1, seq: SessionSeq(0), val: 1 } })
    expect(older.data.getState('test/sum')?.value).toBe(15)
    const newer = reducedData(ctx, 'newer-row', carried, { 'test/sum': { ver: 1, seq: SessionSeq(3), val: 100 } })
    expect(newer.data.getState('test/sum')?.value).toBe(105)
  })
})
