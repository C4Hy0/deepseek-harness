/**
 * Sparse Sessions over real storage, compaction, the Agent loop, queries, and
 * subagents. Runs with the plugin are compared with the same runs without it.
 */
import { randomBytes } from 'node:crypto'
import { appendFile, cp, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context, Service } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { createLiveSession, mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import type {} from '@deepseek-ai/dsh-api-session-controller'
import { BasicCompactionEngine } from '@deepseek-ai/dsh-compaction-basic'
import type { SummaryResult } from '@deepseek-ai/dsh-compaction-basic/src/summarizer.ts'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { isPagedEvents, SessionId, SessionLogOffset, SessionSeq } from '@deepseek-ai/dsh-session'
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'
import type { SessionLogMemory } from '@deepseek-ai/dsh-session-persistence'
import * as JsonlPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import SqliteSessionQuery from '@deepseek-ai/dsh-session-query-sqlite'
import SubagentRuntime from '@deepseek-ai/dsh-subagent'
import SubagentArchive from '@deepseek-ai/dsh-subagent-archive'
import * as ForkSubagents from '@deepseek-ai/dsh-subagent-fork-in-process'
import TokenMeter from '@deepseek-ai/dsh-token-meter'
import { MockAdapter, textResponse, toolCallResponse } from '../../../core/agent-loop/tests/mock-adapter.ts'
import { startTestActivation } from '../../../subagent/subagent/tests/local-activation.ts'
import { mountWorkingDirectoryFixture } from '../../../subagent/subagent/tests/working-directory-fixture.ts'
import * as SparseSession from '../src/index.ts'

/** While `drops`, reduced messages lose their place in the context, so that a reduced log replays to another surface. */
const fault = vi.hoisted(() => ({ drops: false }))
vi.mock('../src/reduce.ts', async (original) => {
  const reduce = await original<typeof import('../src/reduce.ts')>()
  return {
    ...reduce,
    reduceEvent: (...args: Parameters<typeof reduce.reduceEvent>) => {
      const event = reduce.reduceEvent(...args)
      const { surfaceOp: _place, ...rest } = event
      return fault.drops && event.type === 'user/message' ? Object.freeze(rest) as SessionEvent : event
    },
  }
})

/** Replaces the measured memory while set. */
const memory = vi.hoisted(() => ({ available: undefined as number | undefined, limits: undefined as SessionLogMemory | undefined }))
vi.mock('../src/memory.ts', async (original) => {
  const actual = await original<typeof import('../src/memory.ts')>()
  return {
    ...actual,
    MemoryBudget: class extends actual.MemoryBudget {
      override limits(): SessionLogMemory { return memory.limits ?? super.limits() }
      override get hasRoom(): boolean { return memory.available === undefined ? super.hasRoom : memory.available > 0 }
    },
  }
})
/** Replaces the free disk space while set. */
const disk = vi.hoisted(() => ({ free: undefined as number | undefined }))
vi.mock('node:fs/promises', async (original) => {
  const actual = await original<typeof import('node:fs/promises')>()
  const statfs = async (path: string) => disk.free === undefined ? actual.statfs(path) : { bavail: disk.free, bsize: 1 }
  return { ...actual, statfs, default: { ...actual, statfs } }
})

/** Limits under which nothing but pages is used. */
const PAGED: SessionLogMemory = { decodeBytes: 1000, inlineBytes: 0, cacheBytes: 100_000 }

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
  vi.restoreAllMocks()
  fault.drops = false
  memory.available = undefined
  disk.free = undefined
  memory.limits = undefined
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

/** Compaction whose summary is fixed, so runs are comparable. */
class FixedSummaryEngine extends BasicCompactionEngine {
  override summarize(): Promise<SummaryResult> {
    return Promise.resolve({ summary: [{ type: 'text', text: 'summary of the older turns' }], provider: 'mock', model: 'mock' })
  }
}

const SECRET = 'offloaded secret'
const agentOptions = { provider: 'mock', model: 'mock' }

async function temporaryRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'dsh-sparse-session-'))
  cleanups.push(() => rm(root, { recursive: true, force: true }))
  return root
}

/** One Host over `root`; `sparse: false` is the same composition without the plugin. */
async function boot(root: string, options: { sparse?: boolean; adapter?: MockAdapter; compression?: 'zstd' | 'none' } = {}) {
  const { sparse = true, adapter = new MockAdapter([]), compression = 'zstd' } = options
  const ctx = new Context()
  cleanups.push(() => ctx.fiber.dispose())
  await mountAgentLoopTestDependencies(ctx)
  await ctx.use(JsonlPersistence, { root: join(root, 'sessions'), compression })
  await ctx.use(AgentLoop, {})
  await ctx.use(TokenMeter)
  await mountWorkingDirectoryFixture(ctx)
  await ctx.use(SubagentRuntime, { maxActiveSubagents: 2 })
  await ctx.use(ForkSubagents, { providerName: 'fork' })
  await ctx.use(SqliteSessionQuery, { path: join(root, 'search.sqlite') })
  ctx.tools.register({
    name: 'look', description: 'look at something',
    parameters: { type: 'object', properties: { at: { type: 'string' } }, additionalProperties: false },
    output: { schema: { type: 'string' }, render: (_args: unknown, value: string) => [{ type: 'text', text: value }] },
    execute: () => Promise.resolve(`${SECRET} result`),
  } as never)
  ctx.llm.registerAdapter(['mock'], adapter)
  const engine = new FixedSummaryEngine(ctx, { auto: false })
  const plugin = sparse ? mountSparse(ctx, root) : undefined
  await plugin
  return { ctx, adapter, engine, plugin }
}

function mountSparse(ctx: Context, root: string) {
  return ctx.use(SparseSession, { directory: join(root, 'copies'), delayMs: 0 })
}

async function prompt(agent: Agent, text: string): Promise<void> {
  agent.followup(createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } }))
  await agent.whenIdle()
}

/** A first Turn with a tool call, a second Turn, a compaction, and one more Turn. */
const script = (): MockAdapter => new MockAdapter([
  toolCallResponse('call-1', 'look', { at: `${SECRET} place` }), textResponse(`${SECRET} answer`), textResponse('two'),
  textResponse('three'), textResponse('four'), textResponse('five'),
])

/** Two Turns followed by a compaction, whose checkpoint quotes only the second prompt. */
async function compacted({ ctx, engine }: { ctx: Context; engine: FixedSummaryEngine }, id: string) {
  const handle = await ctx.agents.create({ sessionId: SessionId(id), agentOptions })
  const { agent } = handle
  await prompt(agent, `${SECRET} question ${'older history '.repeat(60)}`)
  await prompt(agent, `second ${'older history '.repeat(60)}`)
  expect(await engine.compactNow(agent, new AbortController().signal)).not.toBeNull()
  return { agent, dispose: () => handle.dispose() }
}

async function converse(root: string, sparse: boolean, id = 'conversation', adapter = script()) {
  const host = await boot(root, { sparse, adapter })
  const { agent } = await compacted(host, id)
  await prompt(agent, 'third')
  if (sparse) await reduced(agent.session)
  await host.ctx.sessions.flush(agent.session)
  return { ...host, agent }
}

const historyStart = (session: Session): number => session.readonlyView().reduction?.historyStart ?? 0

/** Wait until the history before the summary left memory. */
async function reduced(session: Session): Promise<void> {
  await vi.waitFor(async () => {
    expect(historyStart(session)).toBeGreaterThan(0)
    expect(JSON.stringify(session.snapshotEvents())).not.toContain(SECRET)
  })
}

/** Contents of every stored Session log under `root`. */
async function storedLogs(root: string): Promise<Record<string, string>> {
  const entries = await readdir(join(root, 'sessions'), { recursive: true, withFileTypes: true })
  const logs = entries.filter(entry => entry.isFile() && entry.name.startsWith('session.v')).map(entry => join(entry.parentPath, entry.name))
  return Object.fromEntries(await Promise.all(logs.map(async log => [log.slice(root.length), (await readFile(log)).toString('base64')] as const)))
}

/** The complete stored events of one Session, read by a Host without the plugin. */
async function storedEvents(root: string, id: string): Promise<readonly SessionEvent[]> {
  const { ctx } = await boot(root, { sparse: false })
  const data = await ctx.sessionData.open(SessionId(id), { mode: 'read' })
  const events = (await data.readEvents()).slice(0, data.persistedEventCount)
  await ctx.fiber.dispose()
  return events
}

const requests = (adapter: MockAdapter) => adapter.requests
  .map(request => request.messages.map(({ role, content }) => ({ role, content })))

describe('an Agent whose context was compacted', () => {
  it('sends the same requests, measures the same tokens, and stores the same events as without the plugin', async () => {
    const roots = [await temporaryRoot(), await temporaryRoot()] as const
    const plain = await converse(roots[0], false)
    const sparse = await converse(roots[1], true)
    const [expectedTokens, tokens] = [plain, sparse].map(({ ctx, agent }) => ctx.tokenMeter.measure(agent.session).totalTokens)
    expect(tokens).toBe(expectedTokens)
    await prompt(plain.agent, 'fourth')
    await prompt(sparse.agent, 'fourth')
    expect(requests(sparse.adapter)).toEqual(requests(plain.adapter))
    expect(requests(sparse.adapter)).toHaveLength(5)
    await plain.ctx.fiber.dispose()
    await sparse.ctx.fiber.dispose()

    const [expected, stored] = [await storedEvents(roots[0], 'conversation'), await storedEvents(roots[1], 'conversation')]
    expect(stored.map(event => event.type)).toEqual(expected.map(event => event.type))
    expect(stored.map(event => event.seq)).toEqual(stored.map((_, seq) => seq))
    expect(JSON.stringify(stored).split(SECRET)).toHaveLength(JSON.stringify(expected).split(SECRET).length)
  })

  it('offers no older history to any query, and the current context to all of them', async () => {
    const { ctx, agent } = await converse(await temporaryRoot(), true)
    const { session } = agent
    const start = historyStart(session)
    expect(JSON.stringify(session.snapshotEvents())).not.toContain(SECRET)

    const query = ctx.sessionQuery
    await expect(query.readEvent({ sessionId: session.id, seq: SessionSeq(start - 1) })).rejects.toMatchObject({ code: 'SESSION_QUERY_EVENT_NOT_FOUND' })
    await expect(query.traceEvent({ sessionId: session.id, seq: SessionSeq(start - 1) })).rejects.toMatchObject({ code: 'SESSION_QUERY_EVENT_NOT_FOUND' })
    const window = await query.readEvent({ sessionId: session.id, seq: SessionSeq(start), before: 20, after: 0 })
    expect(window.startSeq).toBe(start)
    expect((await query.readSession(session.id)).historyStart).toBe(start)
    expect((await query.searchSessions({ query: 'secret' })).items).toEqual([])
    expect((await query.searchSessions({ query: 'third' })).items).toHaveLength(1)
    expect(JSON.stringify((await query.readSurface(session.id)).events)).toContain('summary of the older turns')
  })

  it('leaves the content of older messages in memory until the model has answered, but hides them at once', async () => {
    const { agent } = await compacted(await boot(await temporaryRoot(), { adapter: script() }), 'unanswered')
    await vi.waitFor(() => { expect(historyStart(agent.session)).toBeGreaterThan(0) })
    const hidden = historyStart(agent.session)
    expect(JSON.stringify(await agent.session.readEvents())).toContain(SECRET)
    await prompt(agent, 'next')
    await reduced(agent.session)
    expect(historyStart(agent.session)).toBe(hidden)
  })

  it('appends valid events after its history was released, and compacts again', async () => {
    const root = await temporaryRoot()
    const { ctx, agent, engine } = await converse(root, true)
    const first = historyStart(agent.session)
    await prompt(agent, `fourth ${'newer history '.repeat(60)}`)
    expect(await engine.compactNow(agent, new AbortController().signal)).not.toBeNull()
    await prompt(agent, 'fifth')
    await vi.waitFor(() => { expect(historyStart(agent.session)).toBeGreaterThan(first) })
    await ctx.sessions.flush(agent.session)
    const live = agent.session.surface.nodes
    await ctx.fiber.dispose()

    const events = await storedEvents(root, 'conversation')
    expect(JSON.stringify(events)).toContain(`${SECRET} question`)
    expect(JSON.stringify(events)).toContain('fourth newer history')
    expect(events.at(-1)?.type).toBe('turn/end')
    const { ctx: next } = await boot(root)
    const resumed = await next.agents.resume({ resumeSessionId: SessionId('conversation'), agentOptions })
    expect(resumed.agent.session.surface.nodes).toEqual(live)
  })
})

describe('a stored Session', () => {
  it.each(['zstd', 'none'] as const)('opens from its saved copy without decoding the older rows (%s)', async (compression) => {
    const root = await temporaryRoot()
    const host = await boot(root, { adapter: script(), compression })
    const { agent, dispose } = await compacted(host, 'copied')
    await prompt(agent, 'third')
    await reduced(agent.session)
    const start = historyStart(agent.session)
    await copied(root, 1)
    await prompt(agent, 'after the copy')
    const nodes = agent.session.surface.nodes
    await dispose()
    // A shutdown keeps the copies.
    await host.ctx.fiber.dispose()
    const before = await storedLogs(root)

    const { ctx } = await boot(root, { compression, adapter: new MockAdapter([textResponse('resumed')]) })
    const warnings = vi.spyOn(ctx.logger, 'warn').mockImplementation(() => undefined)
    const opened = await ctx.sessionData.open(SessionId('copied'), { mode: 'read' })
    expect(warnings).not.toHaveBeenCalled()
    expect(opened.reduction?.historyStart).toBe(start)
    expect(JSON.stringify(await opened.readEvents())).toContain('after the copy')
    expect(JSON.stringify(opened.snapshotEvents())).not.toContain(SECRET)
    expect(await storedLogs(root)).toEqual(before)

    const { agent: resumed } = await ctx.agents.resume({ resumeSessionId: SessionId('copied'), agentOptions })
    expect(historyStart(resumed.session)).toBe(start)
    expect(resumed.session.surface.nodes).toEqual(nodes)
    await prompt(resumed, 'continue')
    await ctx.sessions.flush(resumed.session)
    await ctx.fiber.dispose()
    const { ctx: plain } = await boot(root, { sparse: false, compression })
    const complete = JSON.stringify(await (await plain.sessionData.open(SessionId('copied'), { mode: 'read' })).readEvents())
    for (const text of [`${SECRET} question`, `${SECRET} result`, 'after the copy', 'continue', 'resumed']) expect(complete).toContain(text)
  })

  it('restores every registered state to the value the complete log folds to', async () => {
    const root = await temporaryRoot()
    await (await converse(root, true)).ctx.fiber.dispose()
    const states = await Promise.all([false, true].map(async (sparse) => {
      const { ctx } = await boot(root, { sparse })
      const data = await ctx.sessionData.open(SessionId('conversation'), { mode: 'read' })
      expect((data.reduction?.historyStart ?? 0) > 0).toBe(sparse)
      return data.getStates().states
    }))
    expect(Object.keys(states[0] ?? {}).length).toBeGreaterThan(8)
    expect(states[1]).toEqual(states[0])
  })

  it('folds a state registered later from the stored events', async () => {
    const { ctx, agent } = await converse(await temporaryRoot(), true)
    await ctx.sessionData.register({
      key: 'promptText', init: () => '',
      apply: (text: string, event) => event.type === 'user/message' ? `${text}|${JSON.stringify(event.data.content)}` : text,
    })
    expect(agent.session.readonlyView().getState('promptText')?.value).toContain(`${SECRET} question`)
    expect(JSON.stringify(agent.session.snapshotEvents())).not.toContain(SECRET)
  })

  it.each([
    ['damaged', async (copy: string) => { await writeFile(copy, 'not a copy') }],
    ['cut short', async (copy: string) => { await writeFile(copy, (await readFile(copy)).subarray(0, 200)) }],
  ])('decodes the complete log and replaces the copy when it is %s', async (_case, damage) => {
    const root = await temporaryRoot()
    await (await converse(root, true)).ctx.fiber.dispose()
    const [name] = await copyNames(root)
    if (name === undefined) throw new Error('the live Session saved a copy')
    const copy = join(root, 'copies', name)
    await damage(copy)
    const damaged = await readFile(copy)

    const { ctx } = await boot(root)
    const warn = vi.spyOn(ctx.logger, 'warn').mockImplementation(() => undefined)
    const opened = await ctx.sessionData.open(SessionId('conversation'), { mode: 'read' })
    expect(opened.reduction?.historyStart).toBeGreaterThan(0)
    expect(JSON.stringify(opened.snapshotEvents())).not.toContain(SECRET)
    expect(warn).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('is not used, and a new one will be made'))
    await vi.waitFor(async () => { expect(await readFile(copy).catch(() => damaged)).not.toEqual(damaged) })
  })

  it('ignores a copy whose stored log was replaced, and drops the copy of a deleted Session', async () => {
    const root = await temporaryRoot()
    await (await converse(root, true, 'first')).ctx.fiber.dispose()
    await (await converse(await temporaryRoot(), true)).ctx.fiber.dispose()
    const { ctx } = await boot(root)
    await using reservation = await ctx.sessionPersistence.reserveDeletion(SessionId('first'))
    await reservation.delete()
    await vi.waitFor(async () => { expect(await readdir(join(root, 'copies'))).toEqual([]) })
    await expect(ctx.sessionData.open(SessionId('first'), { mode: 'read' })).rejects.toMatchObject({ name: 'SessionPersistenceNotFoundError' })
  })

  it('opens a log that ends in a torn write through its copy, and repairs it on the next append', async () => {
    const root = await temporaryRoot()
    await (await converse(root, true)).ctx.fiber.dispose()
    const [log] = Object.keys(await storedLogs(root))
    if (log === undefined) throw new Error('the Session is stored')
    const count = (await storedEvents(root, 'conversation')).length
    await appendFile(join(root, log), (await readFile(join(root, log))).subarray(0, 30))

    const { ctx } = await boot(root, { adapter: new MockAdapter([textResponse('repaired')]) })
    const { agent } = await ctx.agents.resume({ resumeSessionId: SessionId('conversation'), agentOptions })
    expect(historyStart(agent.session)).toBeGreaterThan(0)
    await prompt(agent, 'after the torn write')
    await ctx.sessions.flush(agent.session)
    await ctx.fiber.dispose()
    const events = await storedEvents(root, 'conversation')
    expect(events.length).toBeGreaterThan(count)
    expect(JSON.stringify(events)).toContain(`${SECRET} question`)
  })
})

describe('forks', () => {
  it('give a subagent the complete stored history, and release it again in the child', async () => {
    const root = await temporaryRoot()
    const entries = [
      toolCallResponse('call-1', 'look', { at: `${SECRET} place` }), textResponse(`${SECRET} answer`), textResponse('two'), textResponse('three'),
    ]
    const { ctx, agent, adapter } = await converse(root, true, 'conversation', new MockAdapter([...entries, 'hang']))
    const run = await startTestActivation(ctx, 'fork', { parent: agent, prompt: [{ type: 'text', text: 'child task' }] })
    await vi.waitFor(() => { expect(adapter.requests).toHaveLength(entries.length + 1) })
    expect(JSON.stringify(requests(adapter).at(-1))).toContain('summary of the older turns')
    expect(JSON.stringify(requests(adapter).at(-1))).not.toContain(SECRET)
    const child = run.localAgent.session
    await reduced(child)
    const { inheritedEventCount } = child
    await run.dispose()
    await ctx.fiber.dispose()
    const parentEvents = await storedEvents(root, 'conversation')
    const childEvents = await storedEvents(root, run.id)
    expect(childEvents.slice(0, inheritedEventCount)).toEqual(parentEvents.slice(0, inheritedEventCount))
    expect(JSON.stringify(childEvents)).toContain(`${SECRET} question`)
  })
})

describe('switching the plugin', () => {
  it('off restores the complete history of live and stored Sessions from the untouched log; on releases it again', async () => {
    const root = await temporaryRoot()
    const { ctx, agent, plugin } = await converse(root, true)
    const { session } = agent
    const start = historyStart(session)
    const before = await storedLogs(root)
    const changed: unknown[] = []
    ctx.on('session-data/history-changed', (id) => { changed.push(id) })

    await plugin?.dispose()
    expect(changed).toEqual([undefined, session.id])
    expect(session.readonlyView().reduction).toBeUndefined()
    expect(ctx.agents.get(session.id)).toBe(agent)
    const restored = await session.readEvents()
    expect(await storedLogs(root)).toEqual(before)
    expect(restored).toEqual((await (await ctx.sessionPersistence.open(session.id, 'read')).read()).events)
    expect(JSON.stringify(restored)).toContain(`${SECRET} question`)
    expect((await ctx.sessionQuery.searchSessions({ query: 'secret' })).items).toHaveLength(1)
    expect((await ctx.sessionQuery.readEvent({ sessionId: session.id, seq: SessionSeq(0) })).target.seq).toBe(0)
    await expect(readdir(join(root, 'copies'))).resolves.toEqual([])

    await prompt(agent, 'while off')
    expect(historyStart(session)).toBe(0)
    await mountSparse(ctx, root)
    await reduced(session)
    expect(historyStart(session)).toBe(start)
    expect((await ctx.sessionQuery.searchSessions({ query: 'secret' })).items).toEqual([])
  })

  it('off keeps a Session usable when its history cannot be read back', async () => {
    const { ctx, agent, plugin } = await converse(await temporaryRoot(), true)
    const { reduction } = agent.session.readonlyView()
    if (reduction === undefined) throw new Error('the Session is reduced')
    vi.spyOn(reduction, 'readCompleteHistory').mockRejectedValue(new Error('disk error'))
    const warn = vi.spyOn(ctx.logger, 'warn').mockImplementation(() => undefined)
    await plugin?.dispose()
    expect(warn).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('shows its older history only after it is closed and opened again'))
    vi.restoreAllMocks()
    await prompt(agent, 'still working')
    expect(agent.session.deriveMessages().length).toBeGreaterThan(2)
  })

  it('off, or closing a Session, cancels a reduction that has not started', async () => {
    const root = await temporaryRoot()
    const host = await boot(root, { sparse: false, adapter: script() })
    const plugin = host.ctx.use(SparseSession, { directory: join(root, 'copies'), delayMs: 60_000 })
    await plugin
    const { agent, dispose } = await compacted(host, 'cancelled')
    await dispose()
    await plugin.dispose()
    expect(JSON.stringify(await agent.session.readEvents())).toContain(SECRET)
  })
})

describe('a stored Session that should not be held in memory', () => {
  /** Conversations as an older Host stored them: one compacted, one never. */
  async function largeConversations(root: string): Promise<void> {
    const adapter = new MockAdapter([
      toolCallResponse('call-1', 'look', { at: `${SECRET} place` }), textResponse(`${SECRET} answer`), textResponse('two'), textResponse('three'),
      toolCallResponse('call-2', 'look', { at: 'whole' }), textResponse('one'),
    ])
    const host = await boot(root, { sparse: false, adapter })
    const { agent } = await host.ctx.agents.create({ sessionId: SessionId('compacted'), agentOptions })
    await prompt(agent, `${SECRET} question ${randomBytes(30_000).toString('base64')}`)
    await prompt(agent, `second ${'older history '.repeat(60)}`)
    expect(await host.engine.compactNow(agent, new AbortController().signal)).not.toBeNull()
    await prompt(agent, 'third')
    const whole = await host.ctx.agents.create({ sessionId: SessionId('whole'), agentOptions })
    await prompt(whole.agent, `kept question ${randomBytes(30_000).toString('base64')}`)
    await host.ctx.fiber.dispose()
  }

  it.each(['compacted', 'whole'])('opens to the same events, states, and search results as one in memory, and again from its copy (%s)', async (id) => {
    const root = await temporaryRoot()
    await largeConversations(root)
    const stored = await storedLogs(root)
    const view = async (limits: SessionLogMemory | undefined) => {
      memory.limits = limits
      const { ctx } = await boot(root)
      const data = await ctx.sessionData.open(SessionId(id), { mode: 'read' })
      const events = await data.readEvents()
      const results = {
        isPaged: isPagedEvents(events), start: data.reduction?.historyStart ?? 0, events: [...events], states: data.getStates().states,
        found: (await ctx.sessionQuery.searchSessions({ query: 'question' })).items.map(item => item.header.id).sort(),
        read: (await ctx.sessionQuery.readSession(SessionId(id))).events.length,
      }
      await ctx.fiber.dispose()
      await rm(join(root, 'search.sqlite'), { force: true })
      return results
    }
    const { isPaged, ...held } = await view(undefined)
    expect(isPaged).toBe(false)
    expect(held.found).toEqual(['whole'])
    expect(held.start > 0).toBe(id === 'compacted')
    await rm(join(root, 'copies'), { recursive: true, force: true })
    for (const _round of ['made on the way', 'present']) {
      const { isPaged: isPagedNow, ...paged } = await view(PAGED)
      expect(isPagedNow).toBe(true)
      expect(paged).toEqual(held)
    }
    expect(await storedLogs(root)).toEqual(stored)
  })

  it.each(['compacted', 'whole'])('resumes an Agent that sends the same requests, measures the same tokens, and stores the same events (%s)', async (id) => {
    const roots = [await temporaryRoot(), await temporaryRoot()] as const
    await largeConversations(roots[0])
    await cp(join(roots[0], 'sessions'), join(roots[1], 'sessions'), { recursive: true })
    const runs = []
    for (const [root, sparse] of [[roots[0], false], [roots[1], true]] as const) {
      memory.limits = PAGED
      const { ctx, adapter, engine } = await boot(root, {
        sparse, adapter: new MockAdapter([textResponse('resumed'), textResponse('and on'), textResponse('after')]),
      })
      const { agent } = await ctx.agents.resume({ resumeSessionId: SessionId(id), agentOptions })
      expect(isPagedEvents(await agent.session.readEvents())).toBe(sparse)
      const { totalTokens, nodes } = ctx.tokenMeter.measure(agent.session)
      await prompt(agent, 'continue')
      expect(await engine.compactNow(agent, new AbortController().signal)).not.toBeNull()
      await prompt(agent, 'go on')
      if (sparse) await vi.waitFor(() => { expect(historyStart(agent.session)).toBeGreaterThan(0) })
      await prompt(agent, 'last')
      runs.push({ totalTokens, nodes, requests: requests(adapter), surface: agent.session.surface.nodes })
      await ctx.sessions.flush(agent.session)
      await ctx.fiber.dispose()
    }
    expect(runs[1]).toEqual(runs[0])
    const [expected, stored] = [await storedEvents(roots[0], id), await storedEvents(roots[1], id)]
    expect(stored.map(event => event.type)).toEqual(expected.map(event => event.type))
    expect(JSON.stringify(stored)).toContain('question')
  })

  it('moves the events of a live Session to its copy while memory is short', async () => {
    const root = await temporaryRoot()
    const { ctx, agent } = await converse(root, true, 'live', new MockAdapter([
      toolCallResponse('call-1', 'look', { at: `${SECRET} place` }), textResponse('one'), textResponse('two'), textResponse('three'),
      toolCallResponse('call-2', 'look', { at: 'short' }), textResponse('four'), textResponse('five'),
    ]))
    const { session } = agent
    expect(isPagedEvents(await session.readEvents())).toBe(false)
    const before = await session.readEvents(SessionLogOffset(historyStart(session)))
    memory.available = 0
    memory.limits = PAGED
    const now = performance.now.bind(performance)
    vi.spyOn(performance, 'now').mockImplementation(() => now() + 60_000)
    await prompt(agent, 'while memory is short')
    await vi.waitFor(async () => { expect(isPagedEvents(await session.readEvents())).toBe(true) })
    const after = await session.readEvents(SessionLogOffset(historyStart(session)))
    expect(after.slice(0, before.length)).toEqual(before)
    await prompt(agent, 'still working')
    expect(session.deriveMessages().at(-1)).toMatchObject({ content: [{ type: 'text', text: 'five' }] })
    await ctx.sessions.flush(session)
    await ctx.fiber.dispose()
    expect((await storedEvents(root, 'live')).slice(historyStart(session)).slice(0, before.length)).toEqual(before)
  })
})

describe('background preparation', () => {
  /** Stored Sessions with these ids, each with one Turn, made by a Host without the plugin. */
  async function stored(root: string, ids: readonly string[]): Promise<void> {
    const { ctx } = await boot(root, { sparse: false, adapter: new MockAdapter(ids.map(id => textResponse(`answer ${id}`))) })
    for (const id of ids) await prompt((await ctx.agents.create({ sessionId: SessionId(id), agentOptions })).agent, `prompt ${id}`)
    await ctx.fiber.dispose()
  }

  /** Stands for the workspace registry, which owns the archive. */
  async function mountArchive(ctx: Context, archivedSessionIds: SessionId[]) {
    await ctx.use(class extends Service {
      constructor(inner: Context) { super(inner, 'workspaceRegistry') }
      get archivedSessionIds(): readonly SessionId[] { return archivedSessionIds }
    })
  }

  /** A stored parent with one archived subagent, its child, and one unarchived subagent. */
  async function archivedTree(root: string): Promise<Record<'parent' | 'archived' | 'nested' | 'kept', SessionId>> {
    const { ctx } = await boot(root, { sparse: false })
    ctx.provide('sessionController', { resolveAgent: vi.fn() } as never)
    await ctx.use(SubagentArchive)
    const addTurn = (session: Session, text: string): void => {
      session.append('turn/start', { turn: 1 })
      session.append('user/message', createUserMessage({
        content: [{ type: 'text', text }], source: { kind: 'user' },
      }), { surfaceOp: 'append' })
      session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    }
    const parent = await createLiveSession(ctx, { id: SessionId('tree-parent') })
    const archived = await createLiveSession(ctx, {
      id: SessionId('tree-archived'),
      meta: { origin: 'subagent', parentSession: parent.id, delegationDepth: 1 },
    })
    const nested = await createLiveSession(ctx, {
      id: SessionId('tree-nested'),
      meta: { origin: 'subagent', parentSession: archived.id, delegationDepth: 2 },
    })
    const kept = await createLiveSession(ctx, {
      id: SessionId('tree-kept'),
      meta: { origin: 'subagent', parentSession: parent.id, delegationDepth: 1 },
    })
    for (const [session, text] of [[parent, 'parent prompt'], [archived, 'archived prompt'], [nested, 'nested prompt'], [kept, 'kept prompt']] as const) {
      addTurn(session, text)
    }
    parent.append('subagent/catalog', {
      version: 3, childId: archived.id, childCreatedAt: archived.header.createdAt, mode: 'continuable', label: 'archived', name: 'archived',
    })
    parent.append('subagent/catalog', {
      version: 3, childId: kept.id, childCreatedAt: kept.header.createdAt, mode: 'continuable', label: 'kept', name: 'kept',
    })
    archived.append('subagent/catalog', {
      version: 3, childId: nested.id, childCreatedAt: nested.header.createdAt, mode: 'continuable', label: 'nested', name: 'nested',
    })
    await ctx.subagentArchive.archiveChild(parent, archived.id)
    await ctx.fiber.dispose()
    return { parent: parent.id, archived: archived.id, nested: nested.id, kept: kept.id }
  }

  /** Record the Sessions whose background copies were requested, and those whose logs the reducer analyzed. */
  function recordPreparation(ctx: Context): { prepared: SessionId[]; analyzed: Set<SessionId> } {
    const prepared: SessionId[] = []
    const analyzed = new Set<SessionId>()
    const original = ctx.sessionPersistence.registerLogReducer.bind(ctx.sessionPersistence)
    vi.spyOn(ctx.sessionPersistence, 'registerLogReducer').mockImplementation((reducer) => {
      const registration = original({
        ...reducer,
        analyze(header, inheritedEventCount, base) {
          analyzed.add(header.id)
          return reducer.analyze(header, inheritedEventCount, base)
        },
      })
      if (registration === undefined) throw new Error('JSONL persistence registers a reducer')
      return {
        ...registration,
        async prepare(id, options) {
          prepared.push(id)
          return registration.prepare(id, options)
        },
      }
    })
    return { prepared, analyzed }
  }

  it('makes no copies of archived subagents or the subagents they created, and does not read their logs', async () => {
    const root = await temporaryRoot()
    const ids = await archivedTree(root)
    const { ctx } = await boot(root, { sparse: false, adapter: new MockAdapter([textResponse('late answer')]) })
    const resolveAgent = vi.fn()
    ctx.provide('sessionController', { resolveAgent } as never)
    await ctx.use(SubagentArchive)
    const { prepared, analyzed } = recordPreparation(ctx)
    const messages: string[] = []
    vi.spyOn(ctx.logger, 'info').mockImplementation((message: string) => { messages.push(message) })
    await mountSparse(ctx, root)
    // Reading a creator's state can save its copy first, so how many were already ready is not fixed.
    await vi.waitFor(() => {
      expect(messages).toContainEqual(expect.stringMatching(/sessions prepared in [\d.]+ s, \d were ready, 0 failed$/u))
    })
    expect(messages[0]).toContain('preparing 2 stored sessions')
    await copied(root, 2)
    expect(prepared.toSorted()).toEqual([ids.parent, ids.kept].toSorted())
    expect(analyzed).toEqual(new Set([ids.parent, ids.kept]))

    // A Web open of an archived subagent is checked again when its turn comes.
    const lateId = SessionId('tree-late')
    const late = await ctx.agents.create({ sessionId: lateId, agentOptions })
    await prompt(late.agent, 'late prompt')
    ctx.emit('api-session/opened', ids.archived)
    await late.dispose()
    await copied(root, 3)
    // A live Session asks for its copy too, before or after it closes.
    expect(new Set(prepared)).toEqual(new Set([ids.parent, ids.kept, lateId]))
    expect(analyzed).toEqual(new Set([ids.parent, ids.kept, lateId]))
    expect(resolveAgent).not.toHaveBeenCalled()
  })

  it('prepares archived subagents when the Subagent Archive plugin is not available', async () => {
    const root = await temporaryRoot()
    const ids = await archivedTree(root)
    const { ctx } = await boot(root, { sparse: false })
    const { prepared } = recordPreparation(ctx)
    const messages: string[] = []
    vi.spyOn(ctx.logger, 'info').mockImplementation((message: string) => { messages.push(message) })
    await mountSparse(ctx, root)
    await copied(root, 4)
    await vi.waitFor(() => {
      expect(messages).toContainEqual(expect.stringMatching(/^sparse-session: 4 sessions prepared in /u))
    })
    expect(prepared.toSorted()).toEqual([ids.parent, ids.archived, ids.nested, ids.kept].toSorted())
  })

  it('makes copies of stored Sessions but not of archived ones, says so, and opens use them', async () => {
    const root = await temporaryRoot()
    await stored(root, ['one', 'two', 'archived'])
    const before = await storedLogs(root)
    const { ctx } = await boot(root, { sparse: false })
    const archived = [SessionId('archived')]
    await mountArchive(ctx, archived)
    const messages: string[] = []
    vi.spyOn(ctx.logger, 'info').mockImplementation((message: string) => { messages.push(message) })
    const plugin = mountSparse(ctx, root)
    await plugin
    await copied(root, 2)
    await vi.waitFor(() => {
      expect(messages).toEqual([
        expect.stringContaining('preparing 2 stored sessions'), expect.stringMatching(/2 sessions prepared in [\d.]+ s, 0 were ready, 0 failed/u),
      ])
    })
    const prepared = await copyTimes(root)
    for (const id of ['one', 'two']) {
      expect(JSON.stringify(await (await ctx.sessionData.open(SessionId(id), { mode: 'read' })).readEvents())).toContain(`answer ${id}`)
    }
    expect(await copyTimes(root)).toEqual(prepared)
    expect(await storedLogs(root)).toEqual(before)
    // A Web open of an archived Session does not prepare it either.
    ctx.emit('api-session/opened', SessionId('archived'))
    await new Promise((resolve) => { setTimeout(resolve, 200) })
    expect(await copyNames(root)).toHaveLength(2)

    // A Session that leaves the archive is prepared then.
    await ctx.parallel('workspace/session-unarchiving', { sessionId: SessionId('archived') })
    archived.pop()
    await copied(root, 3)
    await plugin.dispose()
    expect(await readdir(join(root, 'copies'))).toEqual([])
    await mountSparse(ctx, root)
    await copied(root, 3)
  })

  it('prepares the Session a Web client opened before those already waiting', async () => {
    const root = await temporaryRoot()
    await stored(root, ['one', 'two', 'three'])
    const { ctx } = await boot(root, { sparse: false })
    const listed = await ctx.sessionPersistence.list()
    const [newest, middle, opened] = listed
      .toSorted((left, right) => right.header.createdAt - left.header.createdAt)
      .map(({ header }) => header.id)
    if (newest === undefined || middle === undefined || opened === undefined) throw new Error('three stored Sessions')
    const prepared: SessionId[] = []
    const first = Promise.withResolvers<undefined>()
    const release = Promise.withResolvers<undefined>()
    const original = ctx.sessionPersistence.registerLogReducer.bind(ctx.sessionPersistence)
    vi.spyOn(ctx.sessionPersistence, 'registerLogReducer').mockImplementation((reducer) => {
      const registration = original(reducer)
      if (registration === undefined) throw new Error('JSONL persistence registers a reducer')
      return {
        ...registration,
        async prepare(id, options) {
          prepared.push(id)
          if (prepared.length === 1) {
            first.resolve(undefined)
            await release.promise
          }
          return registration.prepare(id, options)
        },
      }
    })
    const plugin = mountSparse(ctx, root)
    await plugin
    await first.promise
    ctx.emit('api-session/opened', opened)
    release.resolve(undefined)
    await copied(root, 3)
    expect(prepared).toEqual([newest, opened, middle])
    await plugin.dispose()
  })

  it('finds present copies sufficient, and replaces those of another release', async () => {
    const root = await temporaryRoot()
    await stored(root, ['one', 'two'])
    await (await bootPrepared(root, 2)).fiber.dispose()
    const [first = '', second = ''] = await copyNames(root)
    const [times] = [await copyTimes(root)]
    await writeFile(join(root, 'copies', first), await readFile(join(root, 'copies', second)))
    const ctx = await bootPrepared(root, 2)
    await vi.waitFor(async () => {
      expect((await readFile(join(root, 'copies', first))).equals(await readFile(join(root, 'copies', second)))).toBe(false)
    })
    expect((await copyTimes(root))[second]).toBe(times[second])
    await ctx.fiber.dispose()
  })

  async function bootPrepared(root: string, count: number): Promise<Context> {
    const { ctx } = await boot(root)
    await copied(root, count)
    return ctx
  }

  it('goes on after a Session it cannot read, and reports it once', async () => {
    const root = await temporaryRoot()
    await stored(root, ['one', 'broken', 'two'])
    const log = Object.keys(await storedLogs(root)).find(name => name.includes('broken')) ?? ''
    const bytes = await readFile(join(root, log))
    await writeFile(join(root, log), bytes.fill(0xFF, bytes.length - 200, bytes.length - 100))
    const { ctx } = await boot(root, { sparse: false })
    const warn = vi.spyOn(ctx.logger, 'warn').mockImplementation(() => undefined)
    await mountSparse(ctx, root)
    await copied(root, 2)
    await vi.waitFor(() => { expect(warn).toHaveBeenCalledWith(expect.stringContaining('session "broken" was not prepared')) })
    expect(warn).toHaveBeenCalledOnce()
  })

  it('stops before it takes the disk space that Session logs need, while an open still makes the copy it needs', async () => {
    const root = await temporaryRoot()
    await stored(root, ['one', 'two'])
    disk.free = 1024 ** 3
    const { ctx } = await boot(root, { sparse: false })
    const warn = vi.spyOn(ctx.logger, 'warn').mockImplementation(() => undefined)
    await mountSparse(ctx, root)
    await vi.waitFor(() => { expect(warn).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('disk space is short')) })
    expect(await copyNames(root)).toEqual([])
    memory.limits = PAGED
    expect(isPagedEvents(await (await ctx.sessionData.open(SessionId('one'), { mode: 'read' })).readEvents())).toBe(true)
    expect(await copyNames(root)).toHaveLength(1)
  })

  it('makes no second copy of a live Session whose context only grows', async () => {
    const root = await temporaryRoot()
    await stored(root, ['growing'])
    const { ctx } = await boot(root, { adapter: new MockAdapter([textResponse('a'), textResponse('b')]) })
    await copied(root, 1)
    const { agent } = await ctx.agents.resume({ resumeSessionId: SessionId('growing'), agentOptions })
    await prompt(agent, 'first')
    await prompt(agent, 'second')
    const times = await copyTimes(root)
    await new Promise((resolve) => { setTimeout(resolve, 200) })
    expect(await copyTimes(root)).toEqual(times)
  })

  it('waits while memory is short, and ends with the plugin', async () => {
    const root = await temporaryRoot()
    await stored(root, ['one'])
    memory.available = 0
    const { ctx, plugin } = await boot(root)
    await new Promise((resolve) => { setTimeout(resolve, 200) })
    expect(await copyNames(root)).toEqual([])
    // Whoever opens the Session does not wait.
    expect((await ctx.sessionData.open(SessionId('one'), { mode: 'read' })).seq).toBeGreaterThan(0)
    await plugin?.dispose()
    expect(JSON.stringify(await (await ctx.sessionData.open(SessionId('one'), { mode: 'read' })).readEvents())).toContain('answer one')
  })

  it('warns when stored Sessions cannot be listed', async () => {
    const { ctx } = await boot(await temporaryRoot(), { sparse: false })
    vi.spyOn(ctx.sessionPersistence.constructor.prototype as { list(): Promise<never> }, 'list').mockRejectedValue(new Error('disk error'))
    const warn = vi.spyOn(ctx.logger, 'warn').mockImplementation(() => undefined)
    await mountSparse(ctx, await temporaryRoot())
    await vi.waitFor(() => { expect(warn).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('not prepared in the background')) })
  })

  it('leaves a Session that was closed ready to open', async () => {
    const root = await temporaryRoot()
    const { ctx } = await boot(root, { adapter: new MockAdapter([textResponse('answer')]) })
    const closed = await ctx.agents.create({ sessionId: SessionId('closed'), agentOptions })
    await prompt(closed.agent, `long prompt ${randomBytes(200_000).toString('base64')}`)
    await closed.dispose()
    await copied(root, 1)
    memory.limits = PAGED
    const opened = await ctx.sessionData.open(SessionId('closed'), { mode: 'read' })
    expect(isPagedEvents(await opened.readEvents())).toBe(true)
    expect(JSON.stringify(await opened.readEvents())).toContain('answer')
  })
})

describe('a directory that cannot hold copies', () => {
  it('still releases history, warns, and opens the complete log each time', async () => {
    const root = await temporaryRoot()
    await writeFile(join(root, 'copies'), 'a file where the directory belongs')
    const host = await boot(root, { sparse: false, adapter: script() })
    const { ctx } = host
    const warnings: string[] = []
    vi.spyOn(ctx.logger, 'warn').mockImplementation((message: string) => { warnings.push(message) })
    await mountSparse(ctx, root)
    const { agent } = await compacted(host, 'uncopied')
    await prompt(agent, 'third')
    await reduced(agent.session)
    await vi.waitFor(() => { expect(warnings.some(warning => warning.includes('go to the temporary directory'))).toBe(true) })
    const opened = await ctx.sessionData.open(agent.id, { mode: 'read' })
    expect(opened.reduction?.historyStart).toBe(historyStart(agent.session))
  })
})

describe('a reduction that cannot be trusted or stored', () => {
  it('leaves live and stored Sessions complete when the reduced log replays to another surface', async () => {
    const root = await temporaryRoot()
    fault.drops = true
    const host = await boot(root, { adapter: script() })
    const { ctx } = host
    const warn = vi.spyOn(ctx.logger, 'warn').mockImplementation(() => undefined)
    const { agent } = await compacted(host, 'unreplayable')
    await prompt(agent, 'third')
    await vi.waitFor(() => { expect(warn).toHaveBeenCalledWith(expect.stringContaining('keeps its complete history')) })
    expect(historyStart(agent.session)).toBe(0)
    const opened = await ctx.sessionData.open(agent.id, { mode: 'read' })
    expect(opened.reduction?.historyStart ?? 0).toBe(0)
    expect(JSON.stringify(await opened.readEvents())).toContain(SECRET)
  })

  it('leaves a live Session complete until storage holds its events', async () => {
    const root = await temporaryRoot()
    const host = await boot(root, { adapter: script() })
    const { ctx } = host
    const warn = vi.spyOn(ctx.logger, 'warn').mockImplementation(() => undefined)
    const flush = vi.spyOn(Object.getPrototypeOf(ctx.sessions) as { flush(): Promise<boolean> }, 'flush')
    flush.mockResolvedValue(false)
    const { agent } = await compacted(host, 'unstored')
    await vi.waitFor(() => { expect(flush).toHaveBeenCalled() })
    expect(historyStart(agent.session)).toBe(0)
    flush.mockRejectedValueOnce(new Error('disk full'))
    await prompt(agent, 'third')
    await vi.waitFor(() => { expect(warn).toHaveBeenCalledWith(expect.stringContaining('until its next compaction: Error: disk full')) })
    expect(historyStart(agent.session)).toBe(0)
  })
})

describe('a persistence backend without reduction', () => {
  it('keeps every Session complete and says so once', async () => {
    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx)
    class PlainPersistence extends Service {
      constructor(inner: Context) { super(inner, 'sessionPersistence') }
      registerLogReducer(): undefined { return undefined }
    }
    await ctx.use(PlainPersistence)
    const warn = vi.spyOn(ctx.logger, 'warn').mockImplementation(() => undefined)
    await ctx.use(SparseSession, { directory: join(await temporaryRoot(), 'copies'), delayMs: 0 })
    expect(warn).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('cannot leave out older history'))
  })
})

async function copyNames(root: string): Promise<string[]> {
  return (await readdir(join(root, 'copies')).catch(() => [])).filter(name => name.endsWith('.pages')).sort()
}

async function copyTimes(root: string): Promise<Record<string, number>> {
  return Object.fromEntries(await Promise.all((await copyNames(root)).map(async name =>
    [name, (await stat(join(root, 'copies', name))).mtimeMs] as const)))
}

/** Wait until `count` Sessions have a copy. */
async function copied(root: string, count: number): Promise<void> {
  await vi.waitFor(async () => { expect(await copyNames(root)).toHaveLength(count) }, { timeout: 5000 })
}
