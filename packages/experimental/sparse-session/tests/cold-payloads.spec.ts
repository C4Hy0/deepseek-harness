/** Offloaded payloads: equality with the original event, the private file, the read cache, and read failures. */
import { fstatSync, readdirSync, writeFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setImmediate as nextTask } from 'node:timers/promises'
import { setFlagsFromString } from 'node:v8'
import { runInNewContext } from 'node:vm'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { SessionId, SessionSeq } from '@deepseek-ai/dsh-session'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { deepFreeze, snapshotJsonValue } from '@deepseek-ai/dsh-util-values'
import { ColdPayloads, isOffloaded, SPARSE_SESSION_PAYLOAD_UNREADABLE } from '../src/cold-payloads.ts'

type ReadSync = (fd: number, buffer: NodeJS.ArrayBufferView, ...rest: unknown[]) => number
const disk = vi.hoisted(() => ({
  /** Descriptors passed to `readSync`, in call order. */
  reads: [] as number[],
  /** Replaces the outcome of `readSync`; undefined reads the file. */
  fault: undefined as undefined | ((read: () => number, buffer: Uint8Array) => number),
  /** Most bytes one `write` stores; undefined writes everything. */
  writeLimit: undefined as number | undefined,
}))
vi.mock('node:fs', async (original) => {
  const fs = await original<typeof import('node:fs')>()
  const readSync = fs.readSync as ReadSync
  return {
    ...fs,
    readSync: (fd: number, buffer: Uint8Array, ...rest: unknown[]) => {
      disk.reads.push(fd)
      const read = (): number => readSync(fd, buffer, ...rest)
      return disk.fault === undefined ? read() : disk.fault(read, buffer)
    },
    // The descriptors carry the symbol that makes `promisify` resolve to `{ bytesWritten }`.
    write: Object.defineProperties((...args: unknown[]) => {
      if (disk.writeLimit !== undefined) args[3] = Math.min(Number(args[3]), disk.writeLimit)
      ;(fs.write as (...args: unknown[]) => void)(...args)
    }, Object.getOwnPropertyDescriptors(fs.write)),
  }
})

let directory: string
beforeEach(async () => {
  directory = join(await mkdtemp(join(tmpdir(), 'dsh-sparse-session-')), 'nested')
  disk.reads = []
  disk.fault = undefined
  disk.writeLimit = undefined
})
afterEach(async () => {
  await rm(join(directory, '..'), { recursive: true, force: true })
})

/** A committed event with an arbitrary JSON payload; the store reads only the envelope and `data`. */
function committed(seq: number, data: unknown, rest: object = {}): SessionEvent {
  return deepFreeze({ type: 'turn/start', seq: SessionSeq(seq), time: 1_700_000_000_000 + seq, data, ...rest } as SessionEvent)
}

const payloads = (readCacheBytes = 1024): ColdPayloads => new ColdPayloads(SessionId('payloads'), directory, readCacheBytes)

async function offload(store: ColdPayloads, ...events: SessionEvent[]): Promise<SessionEvent[]> {
  return await store.store(events.map(event => ({ event, json: JSON.stringify(event.data) })))
}

describe('an offloaded event', () => {
  it('equals its original in properties, order, and every copy consumers make', async () => {
    const original = committed(3, {
      text: 'plain, 中文, 🙂, and a lone surrogate \ud800',
      nested: [{ zero: 0, negative: -1.5, none: null, flag: false }, []],
      ['__proto__']: { own: true },
    }, { surfaceOp: { op: 'replace', startSeq: 0, endSeq: 2 }, sourceEventSeqs: [0, 1, 2], ignorable: true })
    const [event] = await offload(payloads(), original)
    if (event === undefined) throw new Error('one payload was stored')

    expect([isOffloaded(original), isOffloaded(event)]).toEqual([false, true])
    expect(Object.keys(event)).toEqual(Object.keys(original))
    expect(JSON.stringify(event)).toBe(JSON.stringify(original))
    expect(event).toEqual(original)
    expect(structuredClone(event)).toEqual(original)
    expect(snapshotJsonValue(event)).toEqual(original)
    expect({ ...event }).toEqual(original)
    expect(Object.isFrozen(event)).toBe(true)
    expect(deepFreeze(event)).toBe(event)
    expect(() => { (event.data as { nested: unknown[] }).nested.push(1) }).toThrow(TypeError)
  })

  it('does not read the file until its payload is used', async () => {
    const [event] = await offload(payloads(), committed(0, { turn: 1 }))
    expect([event?.type, event?.seq, event?.time]).toEqual(['turn/start', 0, 1_700_000_000_000])
    expect(disk.reads).toEqual([])
    expect(event?.data).toEqual({ turn: 1 })
    expect(disk.reads).toHaveLength(1)
  })
})

describe('the payload file', () => {
  it('has no name once it holds payloads, and none before the first store', async () => {
    const store = payloads()
    expect(() => readdirSync(directory)).toThrow(expect.objectContaining({ code: 'ENOENT' }))
    const [first] = await offload(store, committed(0, { turn: 1 }))
    const [second] = await offload(store, committed(700, { turn: 2 }))
    expect(readdirSync(directory)).toEqual([])
    expect([first?.data, second?.data]).toEqual([{ turn: 1 }, { turn: 2 }])
  })

  it('stores a batch the file system accepts only in parts', async () => {
    disk.writeLimit = 5
    const originals = [committed(0, { text: 'first payload' }), committed(1, { text: 'second payload' })]
    expect(await offload(payloads(), ...originals)).toEqual(originals)
  })

  it('reports a directory that cannot be created', async () => {
    writeFileSync(directory, 'a file where the directory belongs')
    await expect(offload(payloads(), committed(0, { turn: 1 }))).rejects.toMatchObject({ code: 'EEXIST' })
  })

  it('closes after the last event that reads from it becomes unreachable', async () => {
    let held: SessionEvent[] | undefined = await offload(payloads(0), committed(0, { turn: 1 }))
    expect(held[0]?.data).toEqual({ turn: 1 })
    const [fd] = disk.reads
    if (fd === undefined) throw new Error('reading the payload used the file')
    setFlagsFromString('--expose_gc')
    const collect = runInNewContext('gc') as () => void
    const { ino } = fstatSync(fd)
    collect()
    await nextTask()
    expect(fstatSync(fd).ino).toBe(ino)

    held = undefined
    await vi.waitFor(() => {
      collect()
      let current: number | undefined
      try {
        current = fstatSync(fd).ino
      } catch {
        // EBADF: the descriptor is closed and not reused.
        current = undefined
      }
      expect(current).not.toBe(ino)
    })
    expect(held).toBeUndefined()
  })
})

describe('the read cache', () => {
  it('keeps the least recently used payloads out once their serialized size exceeds the limit', async () => {
    const size = JSON.stringify({ turn: 0 }).length
    const [a, b, c] = await offload(payloads(size * 2), committed(0, { turn: 0 }), committed(1, { turn: 1 }), committed(2, { turn: 2 }))
    const first = a?.data
    void b?.data
    expect(a?.data).toBe(first)
    expect(disk.reads).toHaveLength(2)
    void c?.data
    expect(a?.data).toBe(first)
    expect(disk.reads).toHaveLength(3)
    expect(b?.data).toEqual({ turn: 1 })
    expect(disk.reads).toHaveLength(4)
  })

  it('keeps the latest payload even when it alone exceeds the limit', async () => {
    const [a, b] = await offload(payloads(0), committed(0, { turn: 0 }), committed(1, { turn: 1 }))
    expect(a?.data).toBe(a?.data)
    expect(disk.reads).toHaveLength(1)
    void b?.data
    expect(a?.data).toEqual({ turn: 0 })
    expect(disk.reads).toHaveLength(3)
  })
})

describe('a payload that cannot be read back', () => {
  const ioError = Object.assign(new Error('EIO: i/o error, read'), { code: 'EIO' })
  it.each([
    ['its bytes changed', (read: () => number, buffer: Uint8Array) => { const count = read(); buffer[1] = 0x21; return count }, undefined],
    ['the file is shorter', () => 0, undefined],
    ['the read fails', () => { throw ioError }, ioError],
  ] as const)('fails the read instead of returning different content when %s', async (_case, fault, cause) => {
    const [event] = await offload(payloads(), committed(4, { turn: 1 }))
    disk.fault = fault
    expect(() => event?.data).toThrow(expect.objectContaining({
      code: SPARSE_SESSION_PAYLOAD_UNREADABLE,
      message: expect.stringContaining('event 4 in session "payloads"') as string,
      ...cause === undefined ? {} : { cause },
    }))
    disk.fault = undefined
    expect(event?.data).toEqual({ turn: 1 })
  })
})
