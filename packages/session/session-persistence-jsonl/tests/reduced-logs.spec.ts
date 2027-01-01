/** Logs served to a reducer's readers and writers, compared with the same logs without one. */
import { randomBytes } from 'node:crypto'
import { appendFile, mkdir, mkdtemp, open, readdir, readFile, rm, stat, truncate, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { MessageId } from '@deepseek-ai/dsh-llm'
import { isPagedEvents, SessionId, SessionLogOffset, SessionSeq, storedSurface } from '@deepseek-ai/dsh-session'
import type { SessionEvent, SessionHistoryReduction } from '@deepseek-ai/dsh-session'
import type { SessionLogMemory, SessionLogReducer, SessionLogReducerRegistration } from '@deepseek-ai/dsh-session-persistence'
import PersistedSessionDataService from '@deepseek-ai/dsh-session-data-persisted'
import SessionStore, { foldSurface } from '@deepseek-ai/dsh-session-store'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { meta } from '../../session-persistence/tests/contract.ts'
import * as JsonlPersistence from '../src/index.ts'
import { generationLogPath, logPath } from '../src/format.ts'
import { compressZstdFrame } from '../src/zstd.ts'

const header = meta('reduced', '/work')
const START = 700
const HELD: SessionLogMemory = { decodeBytes: 1e9, inlineBytes: 1e9, cacheBytes: 1e6 }
const PAGED: SessionLogMemory = { decodeBytes: 1000, inlineBytes: 0, cacheBytes: 100_000 }

/** Closed turns with one message each; more text than one slice of the file, so that rows and frames cross slices. */
const turns = (from: number, count: number): SessionEvent[] => Array.from({ length: count }, (_, index): SessionEvent[] => {
  const turn = from + index
  return [
    { type: 'turn/start', seq: SessionSeq(turn * 3), time: 1, data: { turn: turn + 1 } },
    {
      type: 'user/message', seq: SessionSeq(turn * 3 + 1), time: 2, surfaceOp: 'append',
      data: {
        role: 'user', id: brandString<MessageId>(`m${String(turn)}`), source: { kind: 'user' },
        content: [{ type: 'text', text: `${String(turn)} ${randomBytes(3000).toString('base64')}` }],
      },
    },
    { type: 'turn/end', seq: SessionSeq(turn * 3 + 2), time: 3, data: { turn: turn + 1, reason: { kind: 'completed' } } },
  ]
}).flat()
const complete = turns(0, 400)
const withoutText = (event: SessionEvent): SessionEvent =>
  event.type === 'user/message' && event.seq < START ? Object.freeze({ ...event, data: { ...event.data, content: [] } }) : event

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
  await ctx.plugin(JsonlPersistence, { root: join(root, 'sessions'), compression })
  return ctx
}

const copies = (): string => join(root, 'copies')
const copyNames = async (): Promise<string[]> => (await readdir(copies()).catch(() => [])).filter(name => name.endsWith('.pages'))

/** A reducer that removes message text before `start`, and counts the events it has to read. */
function reducer(memory: SessionLogMemory, start = START, surface?: SessionSeq[]) {
  const added = vi.fn<(event: SessionEvent) => void>()
  const analyze = vi.fn<SessionLogReducer['analyze']>((_header, _cut, base) => {
    const nodes = [...foldSurface(base?.events ?? []).nodes]
    return {
      add: (event) => {
        added(event)
        if (event.type === 'user/message') nodes.push(event.seq)
      },
      finish: () => ({
        historyStart: SessionLogOffset(start), surface: surface ?? nodes, reduce: withoutText,
        describe: () => ({ add: () => {}, finish: () => ({ historyStart: SessionLogOffset(start), states: {}, foldableStates: ['kept'] }) }),
      }),
    }
  })
  return { directory: copies(), producer: 'spec', memory: () => memory, analyze, added }
}

function register(ctx: Context, plugin: SessionLogReducer): SessionLogReducerRegistration {
  const registration = ctx.sessionPersistence.registerLogReducer(plugin)
  if (registration === undefined) throw new Error('the JSONL backend supports reduction')
  return registration
}

async function store(ctx: Context, events = complete): Promise<void> {
  await using handle = await ctx.sessionPersistence.create(header)
  for (let start = 0; start < events.length; start += 100) await handle.append(events.slice(start, start + 100))
}

async function read(ctx: Context, options: { access?: 'read' | 'write' } = {}) {
  await using handle = await ctx.sessionPersistence.open(header.id, options.access ?? 'read')
  return await handle.read()
}

function completeHistory(reduction: SessionHistoryReduction | undefined): SessionEvent[] {
  const events: SessionEvent[] = []
  reduction?.visitCompleteHistory((event) => { events.push(event) })
  return events
}

describe.each(['none', 'zstd'] as const)('a %s log', (compression) => {
  const path = (): string => logPath(join(root, 'sessions'), '/work', header.id, compression)
  const appended = turns(400, 1)

  describe.each([['held in memory', HELD, false], ['read in pages', PAGED, true]] as const)('%s', (_mode, memory, isPaged) => {
    it('is served reduced to readers with access to its complete history, and its copy later serves readers and writers', async () => {
      const ctx = await backend(compression)
      await store(ctx)
      const before = await readFile(path())
      const plugin = reducer(memory)
      const registration = register(ctx, plugin)
      const first = await read(ctx)
      expect(first.events).toEqual(complete.map(withoutText))
      expect(first.reduction).toMatchObject({ historyStart: START, foldableStates: ['kept'] })
      expect(completeHistory(first.reduction)).toEqual(complete.slice(0, START))
      const older = (from: number, to: number) => first.reduction?.readCompleteHistory(SessionLogOffset(from), SessionLogOffset(to))
      const whole = await older(0, START)
      expect(whole).toEqual(complete.slice(0, START))
      expect(isPagedEvents(whole ?? [])).toBe(isPaged)
      expect(whole?.every(event => Object.isFrozen(event) && Object.isFrozen(event.data))).toBe(true)
      expect(await older(100, 200)).toEqual(complete.slice(100, 200))
      expect(await older(7, 7)).toEqual([])

      await registration.prepare(header.id)
      expect(await copyNames()).toHaveLength(1)
      plugin.added.mockClear()
      ctx.sessionPersistence.releaseDecodedLog(header.id)
      const copied = await read(ctx)
      expect(isPagedEvents(copied.events)).toBe(isPaged)
      expect(copied.events).toEqual(first.events)
      expect(copied.events.every(event => Object.isFrozen(event) && Object.isFrozen(event.data))).toBe(true)
      expect(await registration.prepare(header.id)).toMatchObject({ isRenewed: false, reduction: { historyStart: START } })
      {
        await using writer = await ctx.sessionPersistence.open(header.id, 'write')
        expect((await writer.read()).events).toEqual(first.events)
        await writer.append(appended)
      }
      // What was stored after the copy is read from the log.
      expect((await read(ctx)).events).toEqual([...first.events, ...appended])
      expect(plugin.added).not.toHaveBeenCalled()
      expect((await readFile(path())).subarray(0, before.length).equals(before)).toBe(true)
      expect((await read(await backend(compression))).events).toEqual([...complete, ...appended])
    })

    it('recovers a torn tail like a complete read does, before and after a copy exists', async () => {
      const ctx = await backend(compression)
      await store(ctx)
      const whole = (await stat(path())).size
      await appendFile(path(), (await readFile(path())).subarray(whole - 3000, whole - 1000))
      if (compression === 'zstd') {
        await truncate(path(), whole)
        await using writer = await ctx.sessionPersistence.open(header.id, 'write')
        await writer.append(appended)
        await truncate(path(), (await stat(path())).size - 40)
      }
      const expected = (await read(await backend(compression))).events
      const registration = register(ctx, reducer(memory))
      for (const _round of ['without a copy', 'with a copy']) {
        expect((await read(ctx)).events).toEqual(expected.map(withoutText))
        await registration.prepare(header.id)
        ctx.sessionPersistence.releaseDecodedLog(header.id)
      }
      {
        await using writer = await ctx.sessionPersistence.open(header.id, 'write')
        expect((await writer.read()).events).toEqual(expected.map(withoutText))
        await writer.append(turns(400, 2).slice(expected.length - complete.length))
      }
      const repaired = (await read(await backend(compression))).events
      expect(repaired.slice(0, complete.length)).toEqual(complete)
      expect(repaired).toHaveLength(complete.length + 6)
    })

    it('stays complete when nothing is removed, and when the reduced log would replay to another surface', async () => {
      const ctx = await backend(compression)
      await store(ctx)
      const warn = vi.spyOn(ctx.logger, 'warn').mockImplementation(() => undefined)
      const unreduced = register(ctx, reducer(memory, 0))
      expect((await read(ctx)).events).toEqual(complete)
      await unreduced.prepare(header.id)
      expect((await read(ctx)).reduction?.historyStart ?? 0).toBe(0)
      expect(warn).not.toHaveBeenCalled()
      await unreduced.dispose()

      const wrong = register(ctx, { ...reducer(memory, START, [SessionSeq(1)]), producer: 'wrong' })
      expect((await read(ctx)).events).toEqual(complete)
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('keeps its complete history'))
      const prepared = await wrong.prepare(header.id)
      expect(prepared?.reduction.historyStart).toBe(0)
      expect(prepared?.events).toEqual(complete)
    })

    it.each([
      ['was damaged', async (copy: string) => { await truncate(copy, 300) }],
      ['stands for another log', async (_copy: string) => {
        const file = await open(path(), 'r+')
        await file.write((await readFile(path())).subarray(0, 1), 0, 1, 0)
        await file.close()
        await rm(path())
        await store(await backend(compression), complete.slice(0, 900))
      }],
    ])('is read again when its copy %s', async (_case, damage) => {
      const ctx = await backend(compression)
      await store(ctx)
      const registration = register(ctx, reducer(memory))
      await registration.prepare(header.id)
      const [name = ''] = await copyNames()
      await damage(join(copies(), name))
      const warn = vi.spyOn(ctx.logger, 'warn').mockImplementation(() => undefined)
      const expected = (await read(await backend(compression))).events
      expect((await read(ctx)).events).toEqual(expected.map(withoutText))
      expect(warn).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('is not used, and a new one will be made'))
      await registration.prepare(header.id)
      expect((await registration.prepare(header.id))?.isRenewed).toBe(false)
    })

    it('reports a damaged log like a complete read does, and makes no copy of it', async () => {
      const ctx = await backend(compression)
      await store(ctx)
      const bytes = await readFile(path())
      // Newlines inside a row leave rows that do not parse; inside a frame they break its checksum.
      bytes.fill(0x0A, 500_000, 500_040)
      await writeFile(path(), bytes)
      const expected = { name: 'SessionPersistenceCorruptionError', message: expect.stringContaining(`raw log: ${path()}`) as string }
      await expect(read(await backend(compression))).rejects.toMatchObject(expected)
      const registration = register(ctx, reducer(memory))
      await expect(read(ctx)).rejects.toMatchObject(expected)
      await expect(registration.prepare(header.id)).rejects.toMatchObject(expected)
      expect(await readdir(copies())).toEqual([])
    })

    it('returns complete logs once the reducer is suspended, and as without one once it is gone', async () => {
      const ctx = await backend(compression)
      await store(ctx)
      const registration = register(ctx, reducer(memory))
      const { reduction } = await read(ctx)
      const revision = async (): Promise<unknown> => (await ctx.sessionPersistence.stat(header.id))?.revision
      const reducedRevision = await revision()
      await registration.prepare(header.id)
      registration.suspend()
      const suspended = await read(ctx)
      expect(suspended.events).toEqual(complete)
      expect([suspended.reduction, isPagedEvents(suspended.events)]).toEqual([undefined, isPaged])
      expect(await revision()).not.toBe(reducedRevision)
      await registration.prune([])
      expect(await readdir(copies())).toEqual([])
      await registration.dispose()
      const released = await read(ctx)
      expect([released.events.length, released.reduction, isPagedEvents(released.events)]).toEqual([complete.length, undefined, false])
      // Data that still holds a reduction reads its history without the reducer.
      expect(await reduction?.readCompleteHistory(SessionLogOffset(0), SessionLogOffset(START))).toEqual(complete.slice(0, START))
      // Pages that a reader still holds outlive their file.
      expect(suspended.events[1]?.data).toEqual(complete[1]?.data)
    })
  })

  it('of a fork is checked like a complete read does, also when its parent was compacting at the cut', async () => {
    const ctx = await backend(compression)
    const compacting = { type: 'compaction/start', seq: SessionSeq(9), time: 4, data: { compactionId: 'c', turn: null } } as SessionEvent
    const inherited: SessionEvent[] = [...turns(0, 3), compacting]
    const own: SessionEvent[] = [
      { type: 'session/end-seed', seq: SessionSeq(10), time: 5, data: { inherited: true } },
      { type: 'turn/start', seq: SessionSeq(11), time: 6, data: { turn: 4 } },
      { type: 'turn/end', seq: SessionSeq(12), time: 7, data: { turn: 4, reason: { kind: 'completed' } } },
    ]
    const id = SessionId('fork')
    const seeded = { ...meta('fork', '/work'), isSeeded: true, parentSession: header.id }
    {
      await using handle = await ctx.sessionPersistence.create(seeded, { inheritedEventCount: SessionLogOffset(10) })
      await handle.append([...inherited, ...own])
    }
    const registration = register(ctx, reducer(PAGED, 0))
    for (const _round of ['made on the way', 'present']) {
      await using handle = await ctx.sessionPersistence.open(id, 'read')
      expect(handle.inheritedEventCount).toBe(10)
      const { events } = await handle.read()
      expect(isPagedEvents(events)).toBe(true)
      expect(events).toEqual([...inherited, ...own])
    }
    {
      await using writer = await ctx.sessionPersistence.open(id, 'write')
      await writer.append([{ type: 'turn/start', seq: SessionSeq(13), time: 8, data: { turn: 5 } }])
    }
    expect((await registration.prepare(id, { renew: true }))?.events).toHaveLength(14)
  })

  it('with rows that break its order at the end opens without them, and is refused when a Turn ends after them', async () => {
    const ctx = await backend(compression)
    await store(ctx, complete.slice(0, 900))
    const row = (event: object): string => `${JSON.stringify(event)}\n`
    const append = async (text: string): Promise<void> => {
      await appendFile(path(), compression === 'none' ? text : await compressZstdFrame(text))
    }
    const registration = register(ctx, reducer(PAGED))
    await append(row({ type: 'turn/start', seq: 950, time: 9, data: { turn: 301 } }))
    if (compression === 'none') {
      const expected = (await read(await backend(compression))).events
      expect(expected).toHaveLength(900)
      for (const _round of ['without a copy', 'with a copy']) {
        expect((await read(ctx)).events).toEqual(expected.map(withoutText))
        ctx.sessionPersistence.releaseDecodedLog(header.id)
      }
      await registration.dispose()
      register(ctx, reducer(PAGED))
    }
    await append(row({ type: 'turn/end', seq: 951, time: 9, data: { turn: 301, reason: { kind: 'completed' } } }))
    const damaged = { name: 'SessionPersistenceCorruptionError' }
    await expect(read(await backend(compression))).rejects.toMatchObject(damaged)
    await expect(read(ctx)).rejects.toMatchObject(damaged)
  })

  it('of an older format is migrated in pages to what a complete migration returns, or refused for the same reason', async () => {
    const ctx = await backend(compression)
    const encode = async (events: readonly SessionEvent[]): Promise<Buffer> => {
      const parts = [{ type: 'session', ...header, version: 3, delegationDepth: 0 }, ...events].map(value => `${JSON.stringify(value)}\n`)
      const texts = [parts[0] ?? '', parts.slice(1, 500).join(''), parts.slice(500).join('')]
      return compression === 'none' ? Buffer.from(parts.join('')) : Buffer.concat(await Promise.all(texts.map(text => compressZstdFrame(text))))
    }
    const old = generationLogPath(join(root, 'sessions'), '/work', header.id, 3, compression)
    await mkdir(dirname(old), { recursive: true })
    const source = await encode(complete)
    // The last frame, or row, was not written completely.
    await writeFile(old, source.subarray(0, source.length - 60))
    const expected = [...(await read(await backend(compression))).events]
    expect(expected.length).toBeGreaterThan(1000)
    const registration = register(ctx, reducer(PAGED, 0))
    const paged = (await read(ctx)).events
    expect(isPagedEvents(paged)).toBe(true)
    expect(paged).toEqual(expected)
    // A converted log is complete; only the next copy removes history.
    expect((await registration.prepare(header.id))?.isRenewed).toBe(false)
    expect((await read(ctx, { access: 'write' })).events).toEqual(expected)
    expect((await read(await backend(compression))).events).toEqual(expected)
    await registration.dispose()

    await rm(path())
    const [first] = complete
    await writeFile(old, await encode([...complete, { ...first, seq: SessionSeq(complete.length), data: { turn: 9 } } as SessionEvent]))
    const reason = async (reading: Promise<unknown>): Promise<string> => reading.then(() => 'opened', (error: unknown) => String(error))
    const refused = await reason(read(await backend(compression)))
    expect(refused).toContain('expected turn')
    register(ctx, reducer(PAGED, 0))
    expect(await reason(read(ctx))).toBe(refused)
  })

  it('continues its copy with the events stored since, without reading the others', async () => {
    const ctx = await backend(compression)
    await store(ctx)
    const plugin = reducer(PAGED)
    const registration = register(ctx, plugin)
    await registration.prepare(header.id)
    const more = turns(400, 200)
    {
      await using writer = await ctx.sessionPersistence.open(header.id, 'write')
      for (let start = 0; start < more.length; start += 100) await writer.append(more.slice(start, start + 100))
    }
    plugin.added.mockClear()
    const prepared = await registration.prepare(header.id)
    expect(prepared?.isRenewed).toBe(true)
    expect(plugin.added.mock.calls.map(([event]) => event.seq)).toEqual(more.map(event => event.seq))
    expect(prepared?.events).toEqual([...complete, ...more].map(withoutText))
    expect(storedSurface(prepared?.events ?? [])?.surface.nodes).toEqual(foldSurface([...complete, ...more]).nodes)
    expect(await readdir(copies())).toHaveLength(1)
  })

  it('forks into a child that stores the same events', async () => {
    const ctx = await backend(compression)
    await ctx.plugin(PersistedSessionDataService)
    await store(ctx)
    register(ctx, reducer(PAGED))
    const source = await ctx.sessionData.open(header.id, { mode: 'read' })
    const child = await source.fork(SessionId('child'), { at: SessionSeq(complete.length - 1), meta: { cwd: '/work' } })
    expect(isPagedEvents(await child.readEvents())).toBe(true)
    await child.close()
    await using handle = await (await backend(compression)).sessionPersistence.open(SessionId('child'), 'read')
    const { events } = await handle.read()
    expect(events.slice(0, complete.length)).toEqual(complete)
    expect(events[complete.length]?.type).toBe('session/end-seed')
  })

  it('makes one copy for everyone who needs it, also after a caller gave up', async () => {
    const ctx = await backend(compression)
    await store(ctx)
    const plugin = reducer(PAGED)
    const registration = register(ctx, plugin)
    const abort = new AbortController()
    const abandoned = ctx.sessionPersistence.open(header.id, 'read', { signal: abort.signal })
    const waiting = [registration.prepare(header.id, { isBackground: true }), read(ctx), read(ctx)] as const
    setTimeout(() => { abort.abort(new Error('closed the tab')) }, 5)
    await abandoned.then(handle => handle.close(), (error: unknown) => { expect(String(error)).toContain('closed the tab') })
    const [prepared, ...reads] = await Promise.all(waiting)
    expect(prepared?.events).toEqual(reads[0]?.events)
    expect(reads[1]?.events).toEqual(complete.map(withoutText))
    expect(plugin.analyze.mock.calls.filter(([, , base]) => base === undefined)).toHaveLength(1)
  })

  it('opens as without a reducer when the reducer goes away meanwhile', async () => {
    const ctx = await backend(compression)
    await store(ctx)
    const registration = register(ctx, reducer(PAGED))
    const opening = read(ctx)
    setImmediate(() => { void registration.dispose() })
    expect((await opening).events.length).toBe(complete.length)
    expect((await read(ctx)).events).toEqual(complete)
  })
})

describe('copies', () => {
  it('go to the temporary directory while theirs cannot be used, so that a large log still opens', async () => {
    const ctx = await backend('zstd')
    await store(ctx)
    await writeFile(copies(), 'a file where the directory belongs')
    const warn = vi.spyOn(ctx.logger, 'warn').mockImplementation(() => undefined)
    register(ctx, reducer(PAGED))
    expect((await read(ctx)).events).toEqual(complete.map(withoutText))
    const warnings = warn.mock.calls.map(([message]) => String(message))
    expect(warnings).toEqual(expect.arrayContaining([
      expect.stringContaining('pages go to the temporary directory'), expect.stringContaining('was saved, so it opens slower'),
    ]))
  })

  it('of deleted and unknown Sessions are removed, unlike files that a process is writing', async () => {
    const ctx = await backend('zstd')
    await store(ctx)
    const registration = register(ctx, reducer(PAGED))
    await registration.prepare(header.id)
    const [kept] = await copyNames()
    await writeFile(join(copies(), `tmp-${String(process.pid)}-1`), '')
    await writeFile(join(copies(), 'tmp-4194305-1'), '')
    await writeFile(join(copies(), 'unknown.pages'), '')
    await registration.prune([header.id])
    expect((await readdir(copies())).sort()).toEqual([kept, `tmp-${String(process.pid)}-1`].sort())
    await using reservation = await ctx.sessionPersistence.reserveDeletion(header.id)
    await reservation.delete()
    await vi.waitFor(async () => { expect(await copyNames()).toEqual([]) })
    expect(await registration.prepare(header.id)).toBeUndefined()
  })

  it('of another producer are replaced', async () => {
    const ctx = await backend('zstd')
    await store(ctx)
    const first = register(ctx, reducer(PAGED))
    await first.prepare(header.id)
    await first.dispose()
    const second = register(ctx, { ...reducer(PAGED, 0), producer: 'newer' })
    expect((await second.prepare(header.id))?.isRenewed).toBe(true)
    expect((await read(ctx)).events).toEqual(complete)
  })
})

describe('a reducer registration', () => {
  it('ends with the plugin that made it, and admits only one at a time', async () => {
    const ctx = await backend('zstd')
    await store(ctx)
    const fiber = ctx.use({ name: 'reducer', inject: ['sessionPersistence'], apply: (inner: Context) => { register(inner, reducer(HELD)) } })
    await fiber
    expect(() => register(ctx, reducer(HELD))).toThrow('already has a log reducer')
    expect((await read(ctx)).reduction?.historyStart).toBe(START)
    await fiber.dispose()
    expect((await read(ctx)).events).toEqual(complete)
  })

  it('reports that complete history cannot be read once the file is gone or shorter', async () => {
    const ctx = await backend('none')
    await store(ctx)
    register(ctx, reducer(HELD))
    const { reduction } = await read(ctx)
    const path = logPath(join(root, 'sessions'), '/work', header.id, 'none')
    const text = await readFile(path, 'utf8')
    await writeFile(path, text.split('\n').slice(0, 7).join('\n') + '\n')
    const later = (from: number, to: number, signal?: AbortSignal) =>
      reduction?.readCompleteHistory(SessionLogOffset(from), SessionLogOffset(to), signal)
    expect(() => completeHistory(reduction)).toThrow(`stores 6 events, fewer than the ${String(START)} to read`)
    await expect(later(2, START)).rejects.toMatchObject({ code: 'SESSION_HISTORY_INCOMPLETE' })
    expect(await later(2, 6)).toEqual(complete.slice(2, 6))
    await rm(path)
    expect(() => completeHistory(reduction)).toThrow(expect.objectContaining({ code: 'ENOENT' }))
    await expect(later(2, 6)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('stops reading complete history when the caller gives up', async () => {
    const ctx = await backend('none')
    await store(ctx)
    register(ctx, reducer(HELD))
    const { reduction } = await read(ctx)
    const reason = new Error('no longer needed')
    const reading = reduction?.readCompleteHistory(SessionLogOffset(0), SessionLogOffset(START), AbortSignal.abort(reason))
    await expect(reading).rejects.toBe(reason)
  })
})
