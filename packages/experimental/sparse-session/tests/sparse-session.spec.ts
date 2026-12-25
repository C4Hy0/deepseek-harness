/**
 * Offloading over real Session storage, compaction, the Agent loop, and
 * subagents. Runs with the plugin are compared with the same runs without it.
 */
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import { BasicCompactionEngine } from '@deepseek-ai/dsh-compaction-basic'
import type { SummaryResult } from '@deepseek-ai/dsh-compaction-basic/src/summarizer.ts'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { SessionId, SessionLogOffset, SessionSeq } from '@deepseek-ai/dsh-session'
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'
import type { ReadonlySessionData } from '@deepseek-ai/dsh-session-data'
import * as JsonlPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import SubagentRuntime from '@deepseek-ai/dsh-subagent'
import * as ForkSubagents from '@deepseek-ai/dsh-subagent-fork-in-process'
import TokenMeter from '@deepseek-ai/dsh-token-meter'
import { MockAdapter, textResponse } from '../../../core/agent-loop/tests/mock-adapter.ts'
import { startTestActivation } from '../../../subagent/subagent/tests/local-activation.ts'
import { mountWorkingDirectoryFixture } from '../../../subagent/subagent/tests/working-directory-fixture.ts'
import { isOffloaded } from '../src/cold-payloads.ts'
import * as SparseSession from '../src/index.ts'
import { offloadReadonlyData } from '../src/offload.ts'

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
  vi.restoreAllMocks()
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

/** Compaction whose summary is fixed, so runs are comparable. */
class FixedSummaryEngine extends BasicCompactionEngine {
  override summarize(): Promise<SummaryResult> {
    return Promise.resolve({ summary: [{ type: 'text', text: 'summary of the older turns' }], provider: 'mock', model: 'mock' })
  }
}

const limits = { recentEvents: 4, minPayloadBytes: 0, readCacheBytes: 0, writeBatchBytes: 512, delayMs: 0 }

async function temporaryRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'dsh-sparse-session-'))
  cleanups.push(() => rm(root, { recursive: true, force: true }))
  return root
}

/** One Host over `root`; `sparse: false` is the same composition without the plugin. */
async function boot(root: string, options: { sparse?: false | Partial<SparseSession.Config>; adapter?: MockAdapter } = {}) {
  const { sparse = {}, adapter = new MockAdapter([]) } = options
  const ctx = new Context()
  cleanups.push(() => ctx.fiber.dispose())
  await mountAgentLoopTestDependencies(ctx)
  await ctx.plugin(JsonlPersistence, { root: join(root, 'sessions'), compression: 'none' })
  await ctx.plugin(AgentLoop, {})
  await ctx.plugin(TokenMeter)
  await mountWorkingDirectoryFixture(ctx)
  await ctx.plugin(SubagentRuntime, { maxActiveSubagents: 2 })
  await ctx.plugin(ForkSubagents, { providerName: 'fork' })
  ctx.llm.registerAdapter(['mock'], adapter)
  const engine = new FixedSummaryEngine(ctx, { auto: false })
  const plugin = sparse === false ? undefined : await mountSparse(ctx, root, sparse)
  return { ctx, adapter, engine, plugin }
}

function mountSparse(ctx: Context, root: string, config: Partial<SparseSession.Config> = {}) {
  return ctx.plugin(SparseSession, { directory: join(root, 'cold'), ...limits, ...config })
}

const agentOptions = { provider: 'mock', model: 'mock' }

async function prompt(agent: Agent, text: string): Promise<void> {
  agent.followup(createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } }))
  await agent.whenIdle()
}

const offloadedSeqs = (events: readonly SessionEvent[]): number[] => events.filter(isOffloaded).map(event => event.seq)

/** Every seq that is neither on the surface nor among the latest events. */
function outsideContext(session: Session): number[] {
  const surface = new Set<number>(session.surface.nodes)
  return Array.from({ length: Math.max(0, session.seq - limits.recentEvents) }, (_, seq) => seq).filter(seq => !surface.has(seq))
}

/** Wait until exactly the events outside the Agent's context are offloaded. */
async function settled(session: Session): Promise<void> {
  await vi.waitFor(async () => {
    expect(outsideContext(session).length).toBeGreaterThan(0)
    expect(offloadedSeqs(await session.readEvents())).toEqual(outsideContext(session))
  })
}

/** Append one deterministic closed turn without a model. */
function appendTurn(session: Session, turn: number): SessionSeq {
  session.append('turn/start', { turn })
  const { seq } = session.append('user/message', {
    ...createUserMessage({ content: [{ type: 'text', text: `prompt ${String(turn)} ${'x'.repeat(64)}` }], source: { kind: 'user' } }),
    id: `message-${String(turn)}` as never,
  }, { surfaceOp: 'append' })
  session.append('turn/end', { turn, reason: { kind: 'completed' } })
  return seq
}

/** Replace everything on the surface after the system prompt with one message, as a compaction does. */
function compactSurface(session: Session, label: string): void {
  const systems = new Set(session.surface.systemNodes.map(node => node.seq))
  const nodes = session.surface.nodes.filter(seq => !systems.has(seq))
  const [startSeq] = nodes
  const endSeq = nodes.at(-1)
  if (startSeq === undefined || endSeq === undefined) throw new Error('the surface is empty')
  session.append('user/message', {
    ...createUserMessage({ content: [{ type: 'text', text: `summary ${label}` }], source: { kind: 'user' } }), id: `summary-${label}` as never,
  }, { surfaceOp: { op: 'replace', startSeq, endSeq }, sourceEventSeqs: nodes })
}

/** Enter a live Session without an Agent; the caller closes it. */
async function enter(ctx: Context, id: string, mode: 'create' | 'restore' = 'create') {
  const sessionId = SessionId(id)
  const data = mode === 'create'
    ? await ctx.sessionData.create(sessionId, { cwd: '/work', createdAt: 1 })
    : await ctx.sessionData.open(sessionId, { mode: 'write' })
  const session = ctx.sessions.prepare(data, { mode })
  await data.flush()
  const detach = ctx.sessions.enter(session)
  ctx.sessions.announce(session)
  return { session, close: async () => { await ctx.sessions.flush(session); detach(); await data.close() } }
}

/** Contents of every stored Session log under `root`, by relative path. */
async function storedLogs(root: string): Promise<Record<string, string>> {
  const entries = await readdir(join(root, 'sessions'), { recursive: true, withFileTypes: true })
  const logs = entries.filter(entry => entry.isFile() && entry.name.endsWith('.jsonl')).map(entry => join(entry.parentPath, entry.name))
  return Object.fromEntries(await Promise.all(logs.map(async log => [log.slice(root.length), await readFile(log, 'utf8')] as const)))
}

/** A stored Session of `turns` closed turns, compacted after the first half, written without the plugin. */
async function storeSession(root: string, id: string, turns = 8): Promise<readonly SessionEvent[]> {
  const { ctx } = await boot(root, { sparse: false })
  const { session, close } = await enter(ctx, id)
  for (let turn = 1; turn <= turns; turn++) {
    appendTurn(session, turn)
    if (turn === turns / 2) compactSurface(session, 'stored')
  }
  const events = await session.readEvents()
  await close()
  await ctx.fiber.dispose()
  return events
}

describe('a compacted Agent', () => {
  const script = () => new MockAdapter(['one', 'two', 'three', 'four'].map(text => textResponse(`${text} ${'reply '.repeat(20)}`)))
  const messages = (adapter: MockAdapter) => adapter.requests
    .map(request => request.messages.map(({ role, content }) => ({ role, content })))

  /** Two turns, a compaction, and two more turns. */
  async function converse(root: string, sparse: boolean) {
    const { ctx, adapter, engine } = await boot(root, { sparse: sparse && {}, adapter: script() })
    const agent = await ctx.agentLoop.create(SessionId('compacted'), agentOptions)
    await prompt(agent, `first ${'older history '.repeat(60)}`)
    await prompt(agent, `second ${'older history '.repeat(60)}`)
    const result = await engine.compactNow(agent, new AbortController().signal)
    expect(result).not.toBeNull()
    if (sparse) await settled(agent.session)
    await prompt(agent, 'third')
    await prompt(agent, 'fourth')
    await ctx.sessions.flush(agent.session)
    return { ctx, adapter, agent }
  }

  it('holds only its context and recent events in memory and sends the same requests', async () => {
    const plain = await converse(await temporaryRoot(), false)
    const sparse = await converse(await temporaryRoot(), true)
    await settled(sparse.agent.session)
    expect(messages(sparse.adapter)).toEqual(messages(plain.adapter))
    expect(messages(sparse.adapter)).toHaveLength(4)

    const events = await sparse.agent.session.readEvents()
    expect(events.map(event => event.type)).toEqual((await plain.agent.session.readEvents()).map(event => event.type))
    const surface = new Set(sparse.agent.session.surface.nodes)
    expect(events.filter(event => surface.has(event.seq)).some(isOffloaded)).toBe(false)
    const summarized = events.find(event => event.type === 'user/message' && JSON.stringify(event.data).includes('first older history'))
    expect(summarized !== undefined && isOffloaded(summarized)).toBe(true)
  })

  it('stores a complete log that equals the events it reads back', async () => {
    const root = await temporaryRoot()
    const { ctx, agent } = await converse(root, true)
    await settled(agent.session)
    const reader = await ctx.sessionPersistence.open(agent.id, 'read')
    try {
      const stored = (await reader.read()).events
      expect(stored.some(isOffloaded)).toBe(false)
      expect(stored).toEqual(await agent.session.readEvents())
      expect(stored.map(event => event.seq)).toEqual(stored.map((_, seq) => seq))
    } finally {
      await reader.close()
    }
  })

  it('forks a subagent from offloaded history, and offloads the running child when its context is compacted', async () => {
    const root = await temporaryRoot()
    const adapter = new MockAdapter([textResponse('one'), textResponse('two'), textResponse('three'), 'hang'])
    const { ctx, engine } = await boot(root, { adapter })
    const parent = await ctx.agentLoop.create(SessionId('parent'), agentOptions)
    await prompt(parent, `first ${'older history '.repeat(60)}`)
    await prompt(parent, `second ${'older history '.repeat(60)}`)
    expect(await engine.compactNow(parent, new AbortController().signal)).not.toBeNull()
    await prompt(parent, 'third')
    await settled(parent.session)

    const run = await startTestActivation(ctx, 'fork', { parent, prompt: [{ type: 'text', text: 'child task' }] })
    await vi.waitFor(() => { expect(adapter.requests).toHaveLength(4) })
    expect(JSON.stringify(adapter.requests[3]?.messages)).toContain('summary of the older turns')
    const child = run.localAgent.session
    await settled(child)
    const inherited = SessionLogOffset(child.inheritedEventCount)
    expect(inherited).toBeGreaterThan(0)
    expect(await child.readEvents(SessionLogOffset(0), inherited)).toEqual(await parent.session.readEvents(SessionLogOffset(0), inherited))

    const beforeCompaction = offloadedSeqs(await child.readEvents()).length
    compactSurface(child, 'child')
    await settled(child)
    expect(offloadedSeqs(await child.readEvents()).length).toBeGreaterThan(beforeCompaction)
    await run.dispose()
    const reopened = await ctx.sessionData.open(run.id, { mode: 'read' })
    expect(await reopened.readEvents()).toEqual(await child.readEvents(SessionLogOffset(0), reopened.persistedEventCount))
  })
})

describe('stored Session logs', () => {
  it('are byte-identical with and without the plugin across compaction, resume, and further turns', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(1_700_000_000_000)
    const logs = await Promise.all([false, true].map(async (sparse) => {
      const root = await temporaryRoot()
      const first = await boot(root, { sparse: sparse && {} })
      const created = await enter(first.ctx, 'identical')
      for (let turn = 1; turn <= 4; turn++) appendTurn(created.session, turn)
      compactSurface(created.session, 'first')
      if (sparse) await settled(created.session)
      appendTurn(created.session, 5)
      await created.close()
      await first.ctx.fiber.dispose()

      const second = await boot(root, { sparse: sparse && {} })
      const restored = await enter(second.ctx, 'identical', 'restore')
      if (sparse) await settled(restored.session)
      appendTurn(restored.session, 6)
      compactSurface(restored.session, 'second')
      if (sparse) await settled(restored.session)
      appendTurn(restored.session, 7)
      await restored.close()
      return await storedLogs(root)
    }))
    expect(Object.keys(logs[0] ?? {})).toHaveLength(1)
    expect(logs[1]).toEqual(logs[0])
  })
})

describe('a restored Session', () => {
  it('releases the history outside its context and keeps every state and read equal', async () => {
    const root = await temporaryRoot()
    const stored = await storeSession(root, 'restored')
    const { ctx } = await boot(root)
    const { session, close } = await enter(ctx, 'restored', 'restore')
    await settled(session)
    expect((await session.readEvents()).slice(0, stored.length)).toEqual(stored)
    expect(session.deriveMessages().map(message => message.id)).toEqual(['summary-stored', 'message-5', 'message-6', 'message-7', 'message-8'])

    // A state registered only now folds the offloaded history.
    await ctx.sessionData.register({
      key: 'promptIds',
      init: (): string[] => [],
      apply: (ids: string[], event) => event.type === 'user/message' ? [...ids, event.data.id] : ids,
    })
    expect(session.readonlyView().getState('promptIds')?.value).toEqual(
      stored.filter(event => event.type === 'user/message').map(event => event.data.id),
    )
    await close()
  })

  it('forks at an offloaded event with the same child log as without the plugin', async () => {
    const root = await temporaryRoot()
    await storeSession(root, 'fork-source')
    const { ctx } = await boot(root)
    const { session, close } = await enter(ctx, 'fork-source', 'restore')
    await settled(session)
    const at = SessionSeq(5)
    const inherited = await session.readEvents(SessionLogOffset(0), SessionLogOffset(at + 1))
    expect(inherited.some(isOffloaded)).toBe(true)
    const child = await session.readonlyView().fork(SessionId('fork-child'), { at })
    expect(await child.readEvents(SessionLogOffset(0), child.inheritedEventCount)).toEqual(inherited)
    await child.close()
    await close()
  })

  it('stays whole in memory while it holds no more than the recent events', async () => {
    const root = await temporaryRoot()
    const { ctx } = await boot(root, { sparse: { recentEvents: 64 } })
    const { session, close } = await enter(ctx, 'short')
    appendTurn(session, 1)
    appendTurn(session, 2)
    compactSurface(session, 'short')
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(offloadedSeqs(await session.readEvents())).toEqual([])
    await expect(readdir(join(root, 'cold'))).rejects.toMatchObject({ code: 'ENOENT' })
    await close()
  })
})

describe('a live Session without a compaction', () => {
  it('releases log-only events as the log grows and keeps small payloads and the surface', async () => {
    const { ctx } = await boot(await temporaryRoot(), { sparse: { minPayloadBytes: 40 } })
    const { session, close } = await enter(ctx, 'growing')
    for (let turn = 1; turn <= 8; turn++) appendTurn(session, turn)
    await vi.waitFor(async () => {
      const events = await session.readEvents()
      const released = events.filter(isOffloaded)
      expect(released.length).toBeGreaterThan(0)
      expect(new Set(released.map(event => event.type))).toEqual(new Set(['turn/end']))
    })
    expect(offloadedSeqs(await session.readEvents()).some(seq => session.surface.nodes.includes(SessionSeq(seq)))).toBe(false)
    await close()
  })

  it('runs one more pass for a compaction that lands while a pass is writing', async () => {
    const { ctx } = await boot(await temporaryRoot(), { sparse: { writeBatchBytes: 1 } })
    const { session, close } = await enter(ctx, 'overlapping')
    for (let turn = 1; turn <= 6; turn++) appendTurn(session, turn)
    await vi.waitFor(async () => { expect(offloadedSeqs(await session.readEvents())).not.toEqual([]) }, { interval: 1 })
    compactSurface(session, 'overlap')
    await settled(session)
    await close()
  })
})

describe('Session data opened for reading', () => {
  it('holds only recent events, reads back equal, and drops the backend copy', async () => {
    const root = await temporaryRoot()
    const stored = await storeSession(root, 'viewed')
    const before = await storedLogs(root)
    const { ctx } = await boot(root)
    const released = vi.spyOn(ctx.sessionPersistence, 'releaseDecodedLog')
    const opened = await ctx.sessionData.open(SessionId('viewed'), { mode: 'read' })
    const events = await opened.readEvents()
    expect(offloadedSeqs(events)).toEqual(Array.from({ length: stored.length - limits.recentEvents }, (_, seq) => seq))
    expect(events).toEqual(stored)
    expect(released).toHaveBeenCalledExactlyOnceWith('viewed')
    expect(await storedLogs(root)).toEqual(before)

    const child = await opened.fork(SessionId('viewed-child'), { at: SessionSeq(5) })
    expect(await child.readEvents(SessionLogOffset(0), child.inheritedEventCount)).toEqual(stored.slice(0, 6))
    await child.close()
  })

  it('folds registered states before the events leave memory', async () => {
    const root = await temporaryRoot()
    const stored = await storeSession(root, 'states')
    const { ctx } = await boot(root)
    const folded: boolean[] = []
    await ctx.sessionData.register({
      key: 'offloadedWhenFolded', init: () => 0, apply: (count: number, event) => { folded.push(isOffloaded(event)); return count + 1 },
    })
    const opened = await ctx.sessionData.open(SessionId('states'), { mode: 'read' })
    expect(opened.getState('offloadedWhenFolded')?.value).toBe(stored.length)
    expect(folded).toEqual(stored.map(() => false))
  })

  it('stays whole in memory when it is short', async () => {
    const root = await temporaryRoot()
    await storeSession(root, 'short-view', 2)
    const { ctx } = await boot(root, { sparse: { recentEvents: 64 } })
    const opened = await ctx.sessionData.open(SessionId('short-view'), { mode: 'read' })
    expect(offloadedSeqs(await opened.readEvents())).toEqual([])
  })
})

describe('Session data that cannot substitute its events', () => {
  it('stays in memory and creates no payload file', async () => {
    const root = await temporaryRoot()
    const stored = await storeSession(root, 'fixed')
    const { ctx } = await boot(root)
    const opened = await ctx.sessionData.open(SessionId('fixed'), { mode: 'read' })
    const fixed = Object.create(opened, { substituteEvents: { value: undefined } }) as ReadonlySessionData
    const directory = join(root, 'unused')
    const result = await offloadReadonlyData(fixed, { ...limits, directory }, new AbortController().signal)
    expect(result).toEqual({ events: 0, bytes: 0 })
    expect(await opened.readEvents()).toEqual(stored)
    await expect(readdir(directory)).rejects.toMatchObject({ code: 'ENOENT' })
  })
})

describe('a directory that cannot hold payloads', () => {
  it('leaves live and opened Sessions in memory, warns once each, and changes no result', async () => {
    const root = await temporaryRoot()
    const stored = await storeSession(root, 'unwritable')
    const directory = join(root, 'blocked')
    await writeFile(directory, 'a file where the directory belongs')
    const { ctx } = await boot(root, { sparse: false })
    const warnings: string[] = []
    vi.spyOn(ctx.logger, 'warn').mockImplementation(() => undefined)
    const plugin = await mountSparse(ctx, root, { directory })
    vi.spyOn(plugin.ctx.logger, 'warn').mockImplementation((message: string) => { warnings.push(message) })

    const opened = await ctx.sessionData.open(SessionId('unwritable'), { mode: 'read' })
    expect(await opened.readEvents()).toEqual(stored)
    expect(offloadedSeqs(await opened.readEvents())).toEqual([])
    const { session, close } = await enter(ctx, 'unwritable', 'restore')
    await vi.waitFor(() => { expect(warnings).toHaveLength(2) })
    compactSurface(session, 'after failure')
    for (let turn = 9; turn <= 14; turn++) appendTurn(session, turn)
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(offloadedSeqs(await session.readEvents())).toEqual([])
    expect(warnings).toEqual([
      expect.stringContaining('opened session "unwritable" keeps its remaining events in memory'),
      expect.stringContaining('session "unwritable" keeps its remaining events in memory'),
    ])
    await close()
  })
})

describe('switching the plugin', () => {
  it('on, offloads Sessions that are already live; off, keeps them readable and leaves new Sessions alone', async () => {
    const root = await temporaryRoot()
    const { ctx } = await boot(root, { sparse: false })
    const { session, close } = await enter(ctx, 'switched')
    for (let turn = 1; turn <= 4; turn++) appendTurn(session, turn)
    compactSurface(session, 'switched')
    const original = structuredClone(await session.readEvents())
    expect(offloadedSeqs(await session.readEvents())).toEqual([])

    const plugin = await mountSparse(ctx, root)
    await settled(session)
    const released = outsideContext(session)
    await plugin.dispose()

    expect(await session.readEvents()).toEqual(original)
    for (let turn = 5; turn <= 9; turn++) appendTurn(session, turn)
    compactSurface(session, 'switched off')
    const other = await enter(ctx, 'after-switch')
    for (let turn = 1; turn <= 4; turn++) appendTurn(other.session, turn)
    compactSurface(other.session, 'after')
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(offloadedSeqs(await session.readEvents())).toEqual(released)
    expect(offloadedSeqs(await other.session.readEvents())).toEqual([])

    // Switched on again, it continues with the events that are still in memory.
    await mountSparse(ctx, root)
    await settled(session)
    expect((await session.readEvents()).slice(0, original.length)).toEqual(original)
    await other.close()
    await close()
  })

  it('on between a Session entering the store and its announcement, covers that Session once', async () => {
    const root = await temporaryRoot()
    await storeSession(root, 'unannounced')
    const { ctx } = await boot(root, { sparse: false })
    const data = await ctx.sessionData.open(SessionId('unannounced'), { mode: 'write' })
    const session = ctx.sessions.prepare(data, { mode: 'restore' })
    await data.flush()
    const detach = ctx.sessions.enter(session)
    const states = vi.spyOn(ctx.sessionData, 'getStates')
    await mountSparse(ctx, root)
    ctx.sessions.announce(session)
    await settled(session)
    // Every pass folds the registered states of the Session it covers once.
    expect(states).toHaveBeenCalledOnce()
    detach()
    await data.close()
  })

  it('off while passes and opens are writing, waits for them and leaves every event readable', async () => {
    const root = await temporaryRoot()
    const stored = await storeSession(root, 'interrupted', 16)
    const { ctx, plugin } = await boot(root, { sparse: { writeBatchBytes: 1 } })
    if (plugin === undefined) throw new Error('the plugin is mounted')
    const { session, close } = await enter(ctx, 'interrupted', 'restore')
    await vi.waitFor(async () => { expect(offloadedSeqs(await session.readEvents())).not.toEqual([]) }, { interval: 1 })
    const opening: Promise<ReadonlySessionData> = ctx.sessionData.open(SessionId('interrupted'), { mode: 'read' })
    await plugin.dispose()
    const count = offloadedSeqs(await session.readEvents()).length
    expect((await session.readEvents()).slice(0, stored.length)).toEqual(stored)
    expect((await (await opening).readEvents()).slice(0, stored.length)).toEqual(stored)
    expect(offloadedSeqs(await session.readEvents())).toHaveLength(count)
    await close()
  })

  it('off or a closed Session cancels a pass that has not started', async () => {
    const root = await temporaryRoot()
    const { ctx } = await boot(root, { sparse: { delayMs: 60_000 } })
    const { session, close } = await enter(ctx, 'cancelled')
    for (let turn = 1; turn <= 4; turn++) appendTurn(session, turn)
    compactSurface(session, 'cancelled')
    await close()
    expect(offloadedSeqs(await session.readEvents())).toEqual([])
  })
})
