/** Log reduction in the JSONL backend: saved copies, complete views, revisions, and refused copies. */
import { appendFile, mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { crc32 } from 'node:zlib'
import { Context } from '@deepseek-ai/cordis'
import { SessionLogOffset, SessionSeq } from '@deepseek-ai/dsh-session'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import type { SavedReducedLog, SessionLogReducer, SessionLogReducerRegistration } from '@deepseek-ai/dsh-session-persistence'
import SessionStore from '@deepseek-ai/dsh-session-store'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { meta, oneTurnLog } from '../../session-persistence/tests/contract.ts'
import * as JsonlPersistence from '../src/index.ts'
import { logPath } from '../src/format.ts'

const header = meta('reduced', '/work')
const complete = oneTurnLog()
const REDUCED_TIME = 1000

/** Stands for removed content: the first two events carry another time. */
const reduceTimes = (events: readonly SessionEvent[]): SessionEvent[] =>
  events.map(event => event.seq < 2 ? { ...event, time: REDUCED_TIME + event.seq } : event)
const reduction = { historyStart: SessionLogOffset(2), states: {}, foldableStates: [] }
const times = (events: readonly SessionEvent[]): number[] => events.map(event => event.time)
const secondTurn: SessionEvent[] = [
  { type: 'turn/start', seq: SessionSeq(6), time: 7, data: { turn: 2 } },
  { type: 'turn/end', seq: SessionSeq(7), time: 8, data: { turn: 2, reason: { kind: 'completed' } } },
]

let root: string
let contexts: Context[]
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'dsh-reduced-logs-'))
  contexts = []
})
afterEach(async () => {
  vi.restoreAllMocks()
  for (const ctx of contexts.reverse()) await ctx.fiber.dispose()
  await rm(root, { recursive: true, force: true })
})

async function backend(compression: 'none' | 'zstd'): Promise<Context> {
  const ctx = new Context()
  contexts.push(ctx)
  await ctx.plugin(SessionStore)
  await ctx.plugin(JsonlPersistence, { root, compression })
  return ctx
}

/** A reducer without saved copies. */
function reducer() {
  return {
    load: vi.fn<SessionLogReducer['load']>(() => Promise.resolve(undefined)),
    reduce: vi.fn<SessionLogReducer['reduce']>(({ events }) => Promise.resolve({ events: reduceTimes(events), reduction })),
    discard: vi.fn<SessionLogReducer['discard']>(),
  }
}

function register(ctx: Context, plugin: SessionLogReducer): SessionLogReducerRegistration {
  const registration = ctx.sessionPersistence.registerLogReducer(plugin)
  if (registration === undefined) throw new Error('the JSONL backend supports reduction')
  return registration
}

async function store(ctx: Context, events: readonly SessionEvent[] = complete): Promise<void> {
  await using handle = await ctx.sessionPersistence.create(header)
  await handle.append(events)
}

async function readTimes(ctx: Context, options: { complete?: boolean } = {}): Promise<number[]> {
  await using handle = await ctx.sessionPersistence.open(header.id, 'read', options)
  return times((await handle.read()).events)
}

describe.each(['none', 'zstd'] as const)('a %s log with a registered reducer', (compression) => {
  const path = (): string => logPath(root, '/work', header.id, compression)

  /** The copy a reducer would save of the stored file as it is now. */
  async function savedCopy(registration: SessionLogReducerRegistration, events = complete): Promise<SavedReducedLog> {
    const bytes = await readFile(path())
    return {
      position: { eventCount: events.length, byteLength: bytes.length, checksum: crc32(bytes) },
      rows: registration.encodeRows(reduceTimes(events)), reduction,
    }
  }

  it('serves readers the reduced log, and complete events to an open that asks for them', async () => {
    const ctx = await backend(compression)
    await store(ctx)
    const plugin = reducer()
    register(ctx, plugin)
    await using handle = await ctx.sessionPersistence.open(header.id, 'read')
    const read = await handle.read()
    expect(times(read.events)).toEqual([1000, 1001, 3, 4, 5, 6])
    expect(read.reduction?.historyStart).toBe(2)
    expect(read.reduction?.readCompleteHistory()).toEqual(complete.slice(0, 2))
    expect(plugin.reduce).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      position: { eventCount: 6, byteLength: (await readFile(path())).length, checksum: crc32(await readFile(path())) },
    }))
    expect(await readTimes(ctx, { complete: true })).toEqual(times(complete))
    // The next reader reuses the reduced log.
    await readTimes(ctx)
    expect(plugin.reduce).toHaveBeenCalledOnce()
  })

  it('decodes only the rows after a saved copy, for readers and writers, and appends after them', async () => {
    const ctx = await backend(compression)
    await store(ctx)
    const plugin = reducer()
    plugin.load.mockResolvedValue(await savedCopy(register(ctx, plugin)))
    {
      await using writer = await ctx.sessionPersistence.open(header.id, 'write')
      expect(times((await writer.read()).events)).toEqual([1000, 1001, 3, 4, 5, 6])
      await writer.append(secondTurn)
    }
    expect(await readTimes(ctx)).toEqual([1000, 1001, 3, 4, 5, 6, 7, 8])
    expect(plugin.reduce).not.toHaveBeenCalled()
    expect(await readTimes(await backend(compression))).toEqual([...times(complete), 7, 8])
  })

  it('recovers a torn tail after a saved copy like a complete read does', async () => {
    const ctx = await backend(compression)
    await store(ctx)
    const plugin = reducer()
    plugin.load.mockResolvedValue(await savedCopy(register(ctx, plugin)))
    await appendFile(path(), (await readFile(path())).subarray(0, 25))
    {
      await using writer = await ctx.sessionPersistence.open(header.id, 'write')
      expect((await writer.read()).events).toHaveLength(6)
      await writer.append(secondTurn)
    }
    expect(plugin.reduce).not.toHaveBeenCalled()
    expect(await readTimes(await backend(compression))).toEqual([...times(complete), 7, 8])
  })

  it.each([
    ['its checksum names other bytes', (copy: SavedReducedLog) => ({ ...copy, position: { ...copy.position, checksum: 1 } })],
    ['it is longer than the file', (copy: SavedReducedLog) => ({ ...copy, position: { ...copy.position, byteLength: 1e6 } })],
    ['its rows are incomplete', (copy: SavedReducedLog) => ({ ...copy, rows: copy.rows.subarray(0, copy.rows.indexOf(0x0A) + 1) })],
    ['its rows are not a valid log', (copy: SavedReducedLog) => ({ ...copy, rows: Buffer.from('{"type":"turn/end"}\n') })],
  ])('decodes the complete log and discards the copy when %s', async (_case, damage) => {
    const ctx = await backend(compression)
    await store(ctx)
    const plugin = reducer()
    plugin.load.mockResolvedValue(damage(await savedCopy(register(ctx, plugin))))
    const warn = vi.spyOn(ctx.logger, 'warn').mockImplementation(() => undefined)
    expect(await readTimes(ctx)).toEqual([1000, 1001, 3, 4, 5, 6])
    expect(plugin.reduce).toHaveBeenCalledOnce()
    expect(plugin.discard).toHaveBeenCalledExactlyOnceWith(header.id, 'unusable')
    expect(warn).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('the saved reduced log is not used'))
    // The complete stored log is what a writer gets, too.
    await using writer = await ctx.sessionPersistence.open(header.id, 'write')
    expect(times((await writer.read()).events)).toEqual(times(complete))
  })

  it('names the stored position of an open writer, and none without one', async () => {
    const ctx = await backend(compression)
    const registration = register(ctx, reducer())
    expect(await registration.position(header.id)).toBeUndefined()
    await using writer = await ctx.sessionPersistence.create(header)
    expect(await registration.position(header.id)).toBeUndefined()
    await writer.append(complete)
    const bytes = await readFile(path())
    expect(await registration.position(header.id)).toEqual({ eventCount: 6, byteLength: bytes.length, checksum: crc32(bytes) })
  })

  it('reports that complete history cannot be read once the file is gone or shorter', async () => {
    const ctx = await backend(compression)
    await store(ctx)
    const registration = register(ctx, reducer())
    const readable = registration.readable(header, { ...reduction, historyStart: SessionLogOffset(9) })
    expect(() => readable.readCompleteHistory()).toThrow('stores 6 events, fewer than the 9 to read')
    await rm(path())
    expect(() => readable.readCompleteHistory()).toThrow(expect.objectContaining({ code: 'ENOENT' }))
  })
})

describe('a reducer registration', () => {
  it('changes revisions while it lasts, so caches of complete logs reload', async () => {
    const ctx = await backend('zstd')
    await store(ctx)
    const revision = async (): Promise<unknown[]> => [
      (await ctx.sessionPersistence.stat(header.id))?.revision, (await ctx.sessionPersistence.list())[0]?.revision,
    ]
    const before = await revision()
    const registration = register(ctx, reducer())
    const during = await revision()
    expect(during[0]).toBe(during[1])
    expect(during[0]).not.toBe(before[0])
    await registration.dispose()
    expect(await revision()).toEqual(before)
    expect(await readTimes(ctx)).toEqual(times(complete))
  })

  it('ends with the plugin that made it, and admits only one at a time', async () => {
    const ctx = await backend('zstd')
    await store(ctx)
    const fiber = await ctx.plugin({ name: 'reducing', inject: ['sessionPersistence'], apply: (inner: Context) => { register(inner, reducer()) } })
    expect(() => register(ctx, reducer())).toThrow('already has a log reducer')
    expect(await readTimes(ctx)).toEqual([1000, 1001, 3, 4, 5, 6])
    await fiber.dispose()
    expect(await readTimes(ctx)).toEqual(times(complete))
    register(ctx, reducer())
  })

  it('leaves a log complete when its reducer removes nothing', async () => {
    const ctx = await backend('zstd')
    await store(ctx)
    const plugin = reducer()
    plugin.reduce.mockResolvedValue(undefined)
    register(ctx, plugin)
    await using handle = await ctx.sessionPersistence.open(header.id, 'read')
    expect((await handle.read()).reduction).toBeUndefined()
  })

  it('hears of deleted logs', async () => {
    const ctx = await backend('zstd')
    await store(ctx)
    const plugin = reducer()
    register(ctx, plugin)
    await using reservation = await ctx.sessionPersistence.reserveDeletion(header.id)
    await reservation.delete()
    expect(plugin.discard).toHaveBeenCalledExactlyOnceWith(header.id, 'deleted')
  })
})
