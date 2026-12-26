/** Page files: what is read back, how little is held, and how damage shows. */
import { randomBytes } from 'node:crypto'
import { mkdtemp, open, readdir, rm, stat, truncate, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createPagedEvents, SessionSeq } from '@deepseek-ai/dsh-session'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { EventPageCache, EventPageFile, SESSION_EVENT_PAGE_UNREADABLE } from '../src/event-pages.ts'

let directory: string
beforeEach(async () => { directory = await mkdtemp(join(tmpdir(), 'dsh-event-pages-')) })
afterEach(async () => { await rm(directory, { recursive: true, force: true }) })

/** Events with each combination of optional fields, and text of very different length. */
const events: SessionEvent[] = Array.from({ length: 2000 }, (_, seq) => {
  const text = randomBytes(seq === 700 ? 200_000 : seq % 97).toString('base64')
  const base = { type: seq % 3 === 0 ? 'user/message' : 'note/kept', seq: SessionSeq(seq), time: 5000 - seq, data: { text, deep: { list: [seq, null] } } }
  if (seq % 3 !== 0) return seq % 5 === 0 ? { ...base, ignorable: true } : base
  return seq % 2 === 0 ? { ...base, surfaceOp: 'append' } : { ...base, sourceEventSeqs: [SessionSeq(0)], surfaceOp: { op: 'replace', startSeq: 0, endSeq: 0 } }
}) as object[] as SessionEvent[]

function written(cache: EventPageCache, from = 0, to = events.length): EventPageFile {
  const file = EventPageFile.create(directory, cache, from)
  for (const event of events.slice(from, to)) file.push(event)
  return file
}

describe('a page file', () => {
  it('returns every event, before and after it was finished and opened again', () => {
    const cache = new EventPageCache(() => 1_000_000)
    const file = written(cache)
    expect(createPagedEvents(file)).toEqual(events)
    file.seal('head', Buffer.from('state'))
    file.publish(join(directory, 'copy'))
    expect(createPagedEvents(file)).toEqual(events)
    const opened = EventPageFile.open(join(directory, 'copy'), cache)
    expect([opened.head, opened.state.toString(), opened.file.length, opened.file.textBytes]).toEqual(['head', 'state', 2000, file.textBytes])
    expect(createPagedEvents(opened.file)).toEqual(events)
    expect(opened.file.readAll()).toEqual(events)
    for (const seq of [0, 3, 5, 9, 700]) {
      const event = opened.file.eventAt(seq)
      expect(Object.isFrozen(event) && Object.isFrozen(event.data)).toBe(true)
      expect(Object.keys(event).sort()).toEqual(Object.keys(events[seq] as SessionEvent).sort())
      expect(structuredClone({ ...event })).toEqual(events[seq])
      expect(opened.file.eventAt(seq)).toBe(event)
    }
  })

  it('knows types without reading, and holds no more text than its cache allows', () => {
    const limit = { bytes: 100_000 }
    const cache = new EventPageCache(() => limit.bytes)
    const file = written(cache)
    file.seal('', Buffer.alloc(0))
    const held = (): number => (cache as object as { size: number }).size
    for (let index = 0; index < file.length; index++) expect(file.typeAt(index)).toBe(events[index]?.type)
    expect(held()).toBe(0)
    for (let index = 0; index < file.length; index++) {
      expect(file.eventAt(index).data).toEqual(events[index]?.data)
      // The page in use stays, however large its event is.
      if (index < 600) expect(held()).toBeLessThan(limit.bytes + 8 * 64 * 1024)
    }
    limit.bytes = 0
    void file.eventAt(0).data
    expect((cache as object as { pages: Map<number, unknown> }).pages.size).toBe(1)
  })

  it('continues another file, from any event on', () => {
    const cache = new EventPageCache(() => 1_000_000)
    const whole = written(cache)
    whole.seal('', Buffer.alloc(0))
    for (const from of [0, 1, 511, 512, 700, 1999, 2000]) {
      const file = written(cache, 0, from)
      for (const _ of file.append(whole, from)) { /* Every step copies one page. */ }
      expect(file.length).toBe(2000)
      file.seal('', Buffer.alloc(0))
      expect(file.readAll()).toEqual(events)
    }
    const tail = written(cache, 1200)
    const joined = written(cache, 0, 1200)
    for (const _ of joined.append(tail, 0)) { /* The last page is still open. */ }
    expect(createPagedEvents(joined)).toEqual(events)
    expect(tail.eventAt(0).seq).toBe(1200)
  })

  it('is an unnamed temporary file until it is published', async () => {
    const cache = new EventPageCache(() => 1_000_000)
    const file = written(cache)
    const [name = ''] = await readdir(directory)
    expect(EventPageFile.isBeingWritten(name)).toBe(true)
    expect(EventPageFile.isBeingWritten(name.replace(String(process.pid), '4194305'))).toBe(false)
    expect(EventPageFile.isBeingWritten('other.pages')).toBe(false)
    file.unlink()
    expect(await readdir(directory)).toEqual([])
    expect(createPagedEvents(file)).toEqual(events)
  })

  it.each([
    ['empty', async (path: string) => { await writeFile(path, '') }],
    ['cut', async (path: string) => { await truncate(path, (await stat(path)).size - 5) }],
    ['foreign', async (path: string) => { await writeFile(path, 'x'.repeat(4000)) }],
    ['changed in its index', async (path: string) => {
      const file = await open(path, 'r+')
      await file.write(Buffer.alloc(40, 1), 0, 40, (await stat(path)).size - 90)
      await file.close()
    }],
  ])('is refused when it is %s', async (_case, damage) => {
    const cache = new EventPageCache(() => 1_000_000)
    const path = join(directory, 'copy')
    const file = written(cache)
    file.seal('head', Buffer.from('state'))
    file.publish(path)
    await damage(path)
    expect(() => EventPageFile.open(path, cache)).toThrow(expect.objectContaining({ code: SESSION_EVENT_PAGE_UNREADABLE }))
  })

  it('reports a page that changed on disk when one of its events is read', async () => {
    const cache = new EventPageCache(() => 1_000_000)
    const path = join(directory, 'copy')
    const file = written(cache)
    file.seal('', Buffer.alloc(0))
    file.publish(path)
    const opened = EventPageFile.open(path, cache).file
    const handle = await open(path, 'r+')
    await handle.write(Buffer.alloc(64, 7), 0, 64, 100)
    await handle.close()
    const event = opened.eventAt(1)
    expect(event.type).toBe('note/kept')
    expect(() => event.data).toThrow(expect.objectContaining({ code: SESSION_EVENT_PAGE_UNREADABLE }))
    expect(opened.eventAt(1999).data).toEqual(events[1999]?.data)
  })
})
