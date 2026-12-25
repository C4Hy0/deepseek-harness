/** Log reduction in the JSONL backend: saved copies, complete views, revisions, and refused copies. */
import { randomBytes } from 'node:crypto'
import { appendFile, mkdtemp, readFile, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { crc32 } from 'node:zlib'
import { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { MessageId } from '@deepseek-ai/dsh-llm'
import { SessionLogOffset, SessionSeq } from '@deepseek-ai/dsh-session'
import type { SessionEvent, SessionHistoryReduction } from '@deepseek-ai/dsh-session'
import type { SavedReducedLog, SessionLogReducer, SessionLogReducerRegistration } from '@deepseek-ai/dsh-session-persistence'
import SessionStore from '@deepseek-ai/dsh-session-store'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { meta, oneTurnLog } from '../../session-persistence/tests/contract.ts'
import * as JsonlPersistence from '../src/index.ts'
import { logPath } from '../src/format.ts'
import { scanZstdFrames } from '../src/zstd.ts'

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
    limit: { bytes: 1024 * 1024, advice: 'raise the limit' },
    load: vi.fn<SessionLogReducer['load']>(() => Promise.resolve(undefined)),
    reduce: vi.fn<SessionLogReducer['reduce']>(({ events }) => Promise.resolve({ events: reduceTimes(events), reduction })),
    reduceStreamed: vi.fn<SessionLogReducer['reduceStreamed']>(() => Promise.resolve(undefined)),
    store: vi.fn<SessionLogReducer['store']>(),
    discard: vi.fn<SessionLogReducer['discard']>(),
  }
}

function register(ctx: Context, plugin: SessionLogReducer): SessionLogReducerRegistration {
  const registration = ctx.sessionPersistence.registerLogReducer(plugin)
  if (registration === undefined) throw new Error('the JSONL backend supports reduction')
  return registration
}

function completeHistory(reduction: SessionHistoryReduction | undefined): SessionEvent[] {
  const events: SessionEvent[] = []
  reduction?.visitCompleteHistory((event) => { events.push(event) })
  return events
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
    expect(completeHistory(read.reduction)).toEqual(complete.slice(0, 2))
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
    expect(() => completeHistory(readable)).toThrow('stores 6 events, fewer than the 9 to read')
    await rm(path())
    expect(() => completeHistory(readable)).toThrow(expect.objectContaining({ code: 'ENOENT' }))
  })
})

describe.each(['none', 'zstd'] as const)('a %s log above the limit', (compression) => {
  const TURNS = 400
  /** More text than one slice of the file, so that rows and frames cross slice boundaries. */
  const long: SessionEvent[] = Array.from({ length: TURNS }, (_, turn): SessionEvent[] => [
    { type: 'turn/start', seq: SessionSeq(turn * 3), time: 1, data: { turn: turn + 1 } },
    {
      type: 'user/message', seq: SessionSeq(turn * 3 + 1), time: 2, surfaceOp: 'append',
      data: {
        role: 'user', id: brandString<MessageId>(`m${String(turn)}`), source: { kind: 'user' },
        content: [{ type: 'text', text: `${String(turn)} ${randomBytes(3000).toString('base64')}` }],
      },
    },
    { type: 'turn/end', seq: SessionSeq(turn * 3 + 2), time: 3, data: { turn: turn + 1, reason: { kind: 'completed' } } },
  ]).flat()
  const path = (): string => logPath(root, '/work', header.id, compression)
  const withoutText = (event: SessionEvent): SessionEvent => event.type === 'user/message' && event.seq < 1000
    ? { ...event, data: { ...event.data, content: [] } } : event
  const longReduction = { historyStart: SessionLogOffset(1000), states: {}, foldableStates: [] }

  async function storeLong(ctx: Context): Promise<void> {
    await using handle = await ctx.sessionPersistence.create(header)
    for (let start = 0; start < long.length; start += 100) await handle.append(long.slice(start, start + 100))
  }

  /** A reducer whose limit is below the stored log but above its reduced rows. */
  function streaming(registered: { current?: SessionLogReducerRegistration }, bytes = 900_000) {
    const plugin = { ...reducer(), limit: { bytes, advice: 'raise the limit' } }
    plugin.reduceStreamed.mockImplementation(async (log) => {
      const events: SessionEvent[] = []
      await log.read((event) => {
        expect(Object.isFrozen(event)).toBe(true)
        events.push(withoutText(event))
        return true
      })
      const rows = registered.current?.encodeRows(events) ?? Buffer.alloc(0)
      return rows.length > bytes ? undefined : { rows, reduction: longReduction }
    })
    return plugin
  }

  it('is reduced row by row, stored as a copy, and opened through it without decoding it at once', async () => {
    const ctx = await backend(compression)
    await storeLong(ctx)
    const registered: { current?: SessionLogReducerRegistration } = {}
    const plugin = streaming(registered)
    registered.current = register(ctx, plugin)
    await using handle = await ctx.sessionPersistence.open(header.id, 'read')
    const read = await handle.read()
    expect(read.events).toEqual(long.map(withoutText))
    expect(read.reduction?.historyStart).toBe(1000)
    expect(completeHistory(read.reduction)).toEqual(long.slice(0, 1000))
    expect(plugin.reduce).not.toHaveBeenCalled()
    const bytes = await readFile(path())
    expect(plugin.store).toHaveBeenCalledExactlyOnceWith(header.id, expect.objectContaining({
      position: { eventCount: long.length, byteLength: bytes.length, checksum: crc32(bytes) },
    }))
    // The next reader reuses the result.
    await using again = await ctx.sessionPersistence.open(header.id, 'read')
    expect((await again.read()).events).toHaveLength(long.length)
    expect(plugin.reduceStreamed).toHaveBeenCalledOnce()
  })

  it('serves a writer the reduced log and repairs a torn tail before it appends', async () => {
    const ctx = await backend(compression)
    await storeLong(ctx)
    await appendFile(path(), (await readFile(path())).subarray(0, 25))
    const registered: { current?: SessionLogReducerRegistration } = {}
    registered.current = register(ctx, streaming(registered))
    const next: SessionEvent = { type: 'turn/start', seq: SessionSeq(long.length), time: 4, data: { turn: TURNS + 1 } }
    {
      await using writer = await ctx.sessionPersistence.open(header.id, 'write')
      expect((await writer.read()).reduction?.historyStart).toBe(1000)
      await writer.append([next])
    }
    await using plain = await (await backend(compression)).sessionPersistence.open(header.id, 'read')
    expect((await plain.read()).events).toEqual([...long, next])
  })

  it('is refused when its reduced form exceeds the limit too, without a trace, and opens after the limit is gone', async () => {
    const ctx = await backend(compression)
    await storeLong(ctx)
    const before = await readFile(path())
    const plugin = { ...reducer(), limit: { bytes: 10_000, advice: 'raise the limit' } }
    const registration = register(ctx, plugin)
    for (const access of ['read', 'write'] as const) {
      await expect(ctx.sessionPersistence.open(header.id, access)).rejects.toMatchObject({
        name: 'SessionLogTooLargeError', code: 'SESSION_LOG_TOO_LARGE', sessionId: header.id,
        message: expect.stringMatching(/exceeds the memory limit .*; raise the limit$/u) as string,
      })
    }
    expect(plugin.store).not.toHaveBeenCalled()
    // The second open remembers the first; a changed file is read again.
    expect(plugin.reduceStreamed).toHaveBeenCalledOnce()
    const later = new Date(Date.now() + 5000)
    await utimes(path(), later, later)
    await expect(ctx.sessionPersistence.open(header.id, 'read')).rejects.toMatchObject({ code: 'SESSION_LOG_TOO_LARGE' })
    expect(plugin.reduceStreamed).toHaveBeenCalledTimes(2)
    expect((await readFile(path())).equals(before)).toBe(true)
    // An operation that needs the stored history itself is not limited.
    await using full = await ctx.sessionPersistence.open(header.id, 'read', { complete: true })
    expect((await full.read()).events).toHaveLength(long.length)
    await registration.dispose()
    await using writer = await ctx.sessionPersistence.open(header.id, 'write')
    expect((await writer.read()).events).toEqual(long)
  })

  it('is refused when one row alone exceeds the limit', async () => {
    const ctx = await backend(compression)
    const [start, message, end] = long
    if (start === undefined || message?.type !== 'user/message' || end === undefined) throw new Error('the log starts with a turn')
    await store(ctx, [start, { ...message, data: { ...message.data, content: [{ type: 'text', text: 'x'.repeat(2_500_000) }] } }, end])
    const registered: { current?: SessionLogReducerRegistration } = {}
    registered.current = register(ctx, streaming(registered, 1_000_000))
    await expect(ctx.sessionPersistence.open(header.id, 'read')).rejects.toMatchObject({ code: 'SESSION_LOG_TOO_LARGE' })
  })

  it('is reduced again when more than the limit was appended after its copy', async () => {
    const ctx = await backend(compression)
    await storeLong(ctx)
    const registered: { current?: SessionLogReducerRegistration } = {}
    const plugin = streaming(registered)
    registered.current = register(ctx, plugin)
    await using handle = await ctx.sessionPersistence.create(meta('unrelated', '/work'))
    expect(handle.access).toBe('write')
    // The copy stands for the header alone.
    const whole = await readFile(path())
    const headerBytes = compression === 'none' ? whole.indexOf(0x0A) + 1 : scanZstdFrames(whole, 1).frames[0]?.end ?? 0
    plugin.load.mockResolvedValue({
      position: { eventCount: 0, byteLength: headerBytes, checksum: crc32(whole.subarray(0, headerBytes)) },
      rows: Buffer.alloc(0), reduction: longReduction,
    })
    await using reader = await ctx.sessionPersistence.open(header.id, 'read')
    expect((await reader.read()).events).toEqual(long.map(withoutText))
    expect(plugin.reduceStreamed).toHaveBeenCalledOnce()
    expect(plugin.discard).not.toHaveBeenCalled()
  })

  it('reports damage instead of a limit, and stops when the open is cancelled', async () => {
    const ctx = await backend(compression)
    await storeLong(ctx)
    const registered: { current?: SessionLogReducerRegistration } = {}
    registered.current = register(ctx, streaming(registered))
    const abort = new AbortController()
    const opening = ctx.sessionPersistence.open(header.id, 'read', { signal: abort.signal })
    abort.abort(new Error('closed the tab'))
    await expect(opening).rejects.toThrow('closed the tab')
    const bytes = await readFile(path())
    // Newlines inside a row leave rows that do not parse; inside a frame they break its checksum.
    bytes.fill(0x0A, 500_000, 500_040)
    await writeFile(path(), bytes)
    await expect(ctx.sessionPersistence.open(header.id, 'read')).rejects.toMatchObject({
      name: 'SessionPersistenceCorruptionError', message: expect.stringContaining(`raw log: ${path()}`) as string,
    })
  })

  it('shares one decode at a time among Sessions opened together', async () => {
    const ctx = await backend(compression)
    await storeLong(ctx)
    const other = meta('second', '/work')
    await using handle = await ctx.sessionPersistence.create(other)
    await handle.append(long)
    const registered: { current?: SessionLogReducerRegistration } = {}
    const plugin = streaming(registered)
    let running = 0
    const stream = plugin.reduceStreamed.getMockImplementation()
    plugin.reduceStreamed.mockImplementation(async (log) => {
      expect(++running).toBe(1)
      try { return await stream?.(log) } finally { running -= 1 }
    })
    registered.current = register(ctx, plugin)
    const opened = await Promise.all([header.id, other.id].map(id => ctx.sessionPersistence.open(id, 'read')))
    for (const reader of opened) await reader.close()
    expect(plugin.reduceStreamed).toHaveBeenCalledTimes(2)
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

  it('makes the limit part of the revision, so that a Session refused before is read again', async () => {
    const ctx = await backend('zstd')
    await store(ctx)
    const first = register(ctx, reducer())
    const revision = async (): Promise<unknown> => (await ctx.sessionPersistence.stat(header.id))?.revision
    const before = await revision()
    await first.dispose()
    register(ctx, { ...reducer(), limit: { bytes: 5, advice: '' } })
    expect(await revision()).not.toBe(before)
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
