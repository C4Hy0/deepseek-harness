/** Which events a cut hides, what the hidden ones keep, and that the result still validates and replays. */
import { describe, expect, it } from 'vitest'
import { SessionSeq } from '@deepseek-ai/dsh-session'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { foldSurface } from '@deepseek-ai/dsh-session-store'
import { HistoryCutFinder, reduceEvent, stripContent } from '../src/reduce.ts'
import type { HistoryCut } from '../src/reduce.ts'

const LONG = 'content '.repeat(20)

/** Builds a log of model steps; each step has one tool call. */
class Log {
  readonly events: SessionEvent[] = []

  push(type: string, data: unknown, rest: object = {}): SessionSeq {
    const seq = SessionSeq(this.events.length)
    this.events.push({ type, seq, time: seq, data, ...rest } as SessionEvent)
    return seq
  }

  user(text = LONG): SessionSeq {
    return this.push('user/message', { role: 'user', id: `u${this.events.length}`, source: { kind: 'user' }, content: [{ type: 'text', text }] }, { surfaceOp: 'append' })
  }

  step(step: number): { answer: SessionSeq; call: SessionSeq; result: SessionSeq } {
    const id = `call-${String(step)}`
    this.push('step/start', { turn: 1, step })
    const answer = this.push('assistant/message', {
      turn: 1, step, stream: [{ type: 'chunk' }],
      message: { role: 'assistant', id: `a${String(step)}`, source: { kind: 'model' }, content: [{ type: 'tool-call', id, name: 'bash', arguments: `{"command":"${LONG}"}` }] },
    }, { surfaceOp: 'append' })
    const call = this.push('tool/call', { turn: 1, step, callId: id, name: 'bash', arguments: `{"command":"${LONG}"}` })
    const result = this.push('tool/result', this.resultData(step), { surfaceOp: 'append' })
    this.push('step/end', { turn: 1, step })
    return { answer, call, result }
  }

  resultData(step: number, text = LONG) {
    const callId = `call-${String(step)}`
    return {
      turn: 1, step, meta: { cwd: `/${'deep/'.repeat(20)}`, diff: LONG },
      message: { role: 'tool', id: `t${String(step)}`, toolCallId: callId, source: { kind: 'tool', callId }, content: [{ type: 'text', text }] },
    }
  }

  replace(startSeq: SessionSeq, endSeq: SessionSeq, type = 'user/message', data?: unknown): SessionSeq {
    return this.push(type, data ?? { role: 'user', id: `s${this.events.length}`, source: { kind: 'user' }, content: [{ type: 'text', text: 'summary' }] },
      { surfaceOp: { op: 'replace', startSeq, endSeq }, sourceEventSeqs: foldSurface(this.events).nodes })
  }

  reduced(): SessionEvent[] {
    const cut = cutOf(this.events)
    if (cut === undefined) throw new Error('no message left the context')
    const events = this.events.map(event => reduceEvent(event, cut))
    expect(foldSurface(events).nodes).toEqual(foldSurface(this.events).nodes)
    return events
  }
}

const isComplete = (log: Log, events: readonly SessionEvent[], seq: SessionSeq): boolean => events[seq] === log.events[seq]

function cutOf(events: readonly SessionEvent[]): HistoryCut {
  const finder = new HistoryCutFinder()
  for (const event of events) finder.add(event)
  return finder.finish(events)
}

describe('HistoryCutFinder', () => {
  it('finds none while every message is in the context, also after a result was shortened in place', () => {
    const log = new Log()
    log.user()
    const { result } = log.step(1)
    expect(cutOf(log.events).historyStart).toBe(0)
    log.replace(result, result, 'tool/result', log.resultData(1, 'short'))
    expect(cutOf(log.events).historyStart).toBe(0)
  })

  it('starts the history after the last message that left, past the end markers of its step and turn', () => {
    const log = new Log()
    const first = log.user()
    const { result } = log.step(1)
    log.push('turn/end', { turn: 1, reason: { kind: 'completed' } })
    const start = log.push('compaction/start', { compactionId: 'c' })
    log.replace(first, result)
    log.step(2)
    expect(cutOf(log.events).historyStart).toBe(start)
  })

  it('keeps a retained tail readable and the messages of the latest answer in memory until the next one', () => {
    const log = new Log()
    const first = log.user()
    const old = log.step(1)
    const tail = log.user('kept by the compaction')
    const summary = log.replace(first, old.result)
    const pending = log.reduced()
    expect(cutOf(log.events).historyStart).toBe(tail)
    // The latest answer was based on the prompt before it, so token accounting still reads both.
    expect([first, old.answer, old.call].map(seq => isComplete(log, pending, seq))).toEqual([true, true, true])
    expect(JSON.stringify(pending[old.result])).not.toContain(LONG)
    log.step(2)
    const answered = log.reduced()
    expect(JSON.stringify(answered.slice(0, tail))).not.toContain(LONG)
    expect([tail, summary].map(seq => isComplete(log, answered, seq))).toEqual([true, true])
  })

  it('keeps the call records of a complete model message, and everything but the content of a rewritten result', () => {
    const log = new Log()
    const head = log.step(1)
    const shortened = log.replace(head.result, head.result, 'tool/result', log.resultData(1, 'short'))
    const middle = log.user()
    const later = log.step(2)
    log.replace(middle, later.result)
    log.step(3)
    const events = log.reduced()
    expect([head.answer, head.call, shortened].map(seq => isComplete(log, events, seq))).toEqual([true, true, true])
    const original = events[head.result]
    expect(original?.data).toEqual({ ...log.resultData(1), message: { ...log.resultData(1).message, content: [{ type: 'text', text: '' }] } })
    expect(JSON.stringify([events[later.answer], events[later.call], events[later.result]])).not.toContain(LONG)
  })
})

describe('stripContent', () => {
  const eventOf = (type: string, data: unknown): SessionEvent => ({ type, seq: 0, time: 0, data }) as never
  const strip = (type: string, data: unknown): unknown => stripContent(eventOf(type, data)).data

  it('removes text and long metadata of a message but keeps identifiers, paths, and short fields', () => {
    const callId = `call-${'x'.repeat(100)}`
    expect(strip('tool/result', {
      turn: 1, meta: { cwd: `/${LONG}`, diff: LONG, kind: 'edit' },
      message: { role: 'tool', toolCallId: callId, content: [{ type: 'text', text: LONG }, { type: 'image', attachmentId: 'i' }] },
    })).toEqual({
      turn: 1, meta: { cwd: `/${LONG}`, diff: expect.stringMatching(/^[\w-]{22}$/) as string, kind: 'edit' },
      message: { role: 'tool', toolCallId: callId, content: [{ type: 'text', text: '' }, { type: 'image', attachmentId: 'i' }] },
    })
  })

  it('keeps long strings of other events, whose meaning it cannot know', () => {
    expect(strip('session/title', { title: LONG, messageSeqs: [1] })).toEqual({ title: LONG, messageSeqs: [1] })
    expect(strip('todo/write', { todos: [{ content: LONG, status: 'pending' }] })).toEqual({ todos: [{ content: '', status: 'pending' }] })
  })

  it('returns the same event when nothing is left to remove', () => {
    for (const [type, data] of [
      ['turn/start', { turn: 1 }],
      ['request/header', { header: { tools: [{ name: 'bash', description: LONG }] } }],
      ['tool/result', { error: { code: 'TOOL_NOT_STARTED' }, message: { content: [{ type: 'text', text: LONG }] } }],
    ] as const) {
      const event = eventOf(type, data)
      expect(stripContent(event)).toBe(event)
    }
    const once = stripContent(eventOf('tool/ptc-dispatch', { arguments: { a: LONG }, name: 'x' }))
    expect(once.data).toEqual({ arguments: {}, name: 'x' })
    expect(stripContent(once)).toBe(once)
  })
})
