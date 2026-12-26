/**
 * Sparse Sessions over real storage, compaction, the Agent loop, queries, and
 * subagents. Runs with the plugin are compared with the same runs without it.
 */
import { randomBytes } from 'node:crypto'
import { appendFile, cp, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context, Service } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import { BasicCompactionEngine } from '@deepseek-ai/dsh-compaction-basic'
import type { SummaryResult } from '@deepseek-ai/dsh-compaction-basic/src/summarizer.ts'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { SessionId, SessionSeq } from '@deepseek-ai/dsh-session'
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'
import type { SessionLogReducer } from '@deepseek-ai/dsh-session-persistence'
import * as JsonlPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import SqliteSessionQuery from '@deepseek-ai/dsh-session-query-sqlite'
import SubagentRuntime from '@deepseek-ai/dsh-subagent'
import * as ForkSubagents from '@deepseek-ai/dsh-subagent-fork-in-process'
import TokenMeter from '@deepseek-ai/dsh-token-meter'
import { MockAdapter, textResponse, toolCallResponse } from '../../../core/agent-loop/tests/mock-adapter.ts'
import { startTestActivation } from '../../../subagent/subagent/tests/local-activation.ts'
import { mountWorkingDirectoryFixture } from '../../../subagent/subagent/tests/working-directory-fixture.ts'
import * as SparseSession from '../src/index.ts'

/** Drops the last events of every reduced log while set, so that it replays to another surface. */
const fault = vi.hoisted(() => ({ dropped: 0 }))
vi.mock('../src/reduce.ts', async (original) => {
  const reduce = await original<typeof import('../src/reduce.ts')>()
  return {
    ...reduce,
    reduceEvents: (...args: Parameters<typeof reduce.reduceEvents>) => {
      const events = reduce.reduceEvents(...args)
      return events.slice(0, events.length - fault.dropped)
    },
  }
})

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
  vi.restoreAllMocks()
  fault.dropped = 0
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
  await ctx.plugin(JsonlPersistence, { root: join(root, 'sessions'), compression })
  await ctx.plugin(AgentLoop, {})
  await ctx.plugin(TokenMeter)
  await mountWorkingDirectoryFixture(ctx)
  await ctx.plugin(SubagentRuntime, { maxActiveSubagents: 2 })
  await ctx.plugin(ForkSubagents, { providerName: 'fork' })
  await ctx.plugin(SqliteSessionQuery, { path: join(root, 'search.sqlite') })
  ctx.tools.register({
    name: 'look', description: 'look at something',
    parameters: { type: 'object', properties: { at: { type: 'string' } }, additionalProperties: false },
    output: { schema: { type: 'string' }, render: (_args: unknown, value: string) => [{ type: 'text', text: value }] },
    execute: () => Promise.resolve(`${SECRET} result`),
  } as never)
  ctx.llm.registerAdapter(['mock'], adapter)
  const engine = new FixedSummaryEngine(ctx, { auto: false })
  const plugin = sparse ? await mountSparse(ctx, root) : undefined
  return { ctx, adapter, engine, plugin }
}

function mountSparse(ctx: Context, root: string, maxDecodedLogBytes = 64 * 1024 * 1024) {
  return ctx.plugin(SparseSession, { directory: join(root, 'copies'), delayMs: 0, completeLogReuseMs: 20, maxDecodedLogBytes })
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
    expect(JSON.stringify(await session.readEvents())).not.toContain(SECRET)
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
    await vi.waitFor(async () => { expect(await readdir(join(root, 'copies'))).toHaveLength(1) })
    await prompt(agent, 'after the copy')
    const nodes = agent.session.surface.nodes
    await dispose()
    // A shutdown keeps the copies.
    await host.ctx.fiber.dispose()
    const before = await storedLogs(root)

    const { ctx } = await boot(root, { compression, adapter: new MockAdapter([textResponse('resumed')]) })
    const encode = vi.spyOn(SparseSessionReducer(ctx), 'reduce')
    const warnings = vi.spyOn(ctx.logger, 'warn').mockImplementation(() => undefined)
    const opened = await ctx.sessionData.open(SessionId('copied'), { mode: 'read' })
    expect(encode).not.toHaveBeenCalled()
    expect(warnings).not.toHaveBeenCalled()
    expect(opened.reduction?.historyStart).toBe(start)
    expect(JSON.stringify(await opened.readEvents())).toContain('after the copy')
    expect(JSON.stringify(await opened.readEvents())).not.toContain(SECRET)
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
      expect(data.reduction !== undefined).toBe(sparse)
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
    expect(JSON.stringify(await agent.session.readEvents())).not.toContain(SECRET)
  })

  it.each([
    ['damaged', async (copy: string) => { await writeFile(copy, 'not a copy') }],
    ['cut short', async (copy: string) => { await writeFile(copy, (await readFile(copy)).subarray(0, 200)) }],
  ])('decodes the complete log and replaces the copy when it is %s', async (_case, damage) => {
    const root = await temporaryRoot()
    await (await converse(root, true)).ctx.fiber.dispose()
    const [name] = await readdir(join(root, 'copies'))
    if (name === undefined) throw new Error('the live Session saved a copy')
    const copy = join(root, 'copies', name)
    await damage(copy)
    const damaged = await readFile(copy)

    const { ctx } = await boot(root)
    const warn = vi.spyOn(ctx.logger, 'warn').mockImplementation(() => undefined)
    const opened = await ctx.sessionData.open(SessionId('conversation'), { mode: 'read' })
    expect(opened.reduction?.historyStart).toBeGreaterThan(0)
    expect(JSON.stringify(await opened.readEvents())).not.toContain(SECRET)
    expect(warn).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('the saved reduced log is not used'))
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
    vi.spyOn(ctx.sessionPersistence.constructor.prototype as { open(): Promise<never> }, 'open').mockRejectedValue(new Error('disk error'))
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
    const plugin = await host.ctx.plugin(SparseSession, { directory: join(root, 'copies'), delayMs: 60_000, completeLogReuseMs: 0, maxDecodedLogBytes: 64 * 1024 * 1024 })
    const { agent, dispose } = await compacted(host, 'cancelled')
    await dispose()
    await plugin.dispose()
    expect(JSON.stringify(await agent.session.readEvents())).toContain(SECRET)
  })
})

describe('a stored Session above the memory limit', () => {
  /** Bytes between the reduced and the complete text of the conversation. */
  const LIMIT = 24_000

  async function openedWith(root: string, limit: number) {
    const { ctx } = await boot(root, { sparse: false })
    const plugin = await mountSparse(ctx, root, limit)
    const data = await ctx.sessionData.open(SessionId('conversation'), { mode: 'read' })
    return { ctx, plugin, data }
  }

  /** The conversation with enough older text to exceed the limit, stored by a Host without the plugin. */
  async function largeConversation(root: string): Promise<void> {
    const host = await boot(root, { sparse: false, adapter: script() })
    const { agent } = await host.ctx.agents.create({ sessionId: SessionId('conversation'), agentOptions })
    await prompt(agent, `${SECRET} question ${randomBytes(30_000).toString('base64')}`)
    await prompt(agent, `second ${'older history '.repeat(60)}`)
    expect(await host.engine.compactNow(agent, new AbortController().signal)).not.toBeNull()
    await prompt(agent, 'third')
    await host.ctx.fiber.dispose()
  }

  it('opens reduced to the same events and states as one below it, and later from the saved copy', async () => {
    const root = await temporaryRoot()
    await largeConversation(root)
    const stored = await storedLogs(root)
    const small = await openedWith(root, 64 * 1024 * 1024)
    const [events, states] = [await small.data.readEvents(), small.data.getStates()]
    await small.plugin.dispose()
    await small.ctx.fiber.dispose()

    const large = await openedWith(root, LIMIT)
    expect(large.data.reduction?.historyStart).toBe(small.data.reduction?.historyStart ?? events.length)
    expect(await large.data.readEvents()).toEqual(events)
    expect(large.data.getStates()).toEqual(states)
    // The checkpoint, which quotes recent messages, comes after the history start.
    expect(JSON.stringify(events.slice(0, small.data.reduction?.historyStart))).not.toContain(SECRET)
    await vi.waitFor(async () => { expect(await readdir(join(root, 'copies'))).toHaveLength(1) })
    await large.ctx.fiber.dispose()

    const again = await boot(root, { sparse: false })
    await mountSparse(again.ctx, root, LIMIT)
    const streamed = vi.spyOn(SparseSessionReducer(again.ctx), 'reduceStreamed')
    expect(await (await again.ctx.sessionData.open(SessionId('conversation'), { mode: 'read' })).readEvents()).toEqual(events)
    expect(streamed).not.toHaveBeenCalled()
    expect(await storedLogs(root)).toEqual(stored)
  })

  it('resumes an Agent that sends the same requests, saves a copy for the next resume, and stores a complete log', async () => {
    const answers = () => new MockAdapter([textResponse('resumed')])
    const roots = [await temporaryRoot(), await temporaryRoot()] as const
    await largeConversation(roots[0])
    await cp(join(roots[0], 'sessions'), join(roots[1], 'sessions'), { recursive: true })
    const [plain, sparse] = [answers(), answers()]
    for (const [root, adapter, limited] of [[roots[0], plain, false], [roots[1], sparse, true]] as const) {
      const { ctx } = await boot(root, { sparse: false, adapter })
      if (limited) await mountSparse(ctx, root, LIMIT)
      const { agent } = await ctx.agents.resume({ resumeSessionId: SessionId('conversation'), agentOptions })
      expect(historyStart(agent.session) > 0).toBe(limited)
      await prompt(agent, 'continue')
      if (limited) {
        const copies = SparseSessionReducer(ctx)
        await vi.waitFor(async () => { expect(await copies.load(agent.id, 'write')).toBeDefined() })
      }
      await ctx.sessions.flush(agent.session)
      await ctx.fiber.dispose()
    }
    expect(requests(sparse)).toEqual(requests(plain))
    const [expected, stored] = [await storedEvents(roots[0], 'conversation'), await storedEvents(roots[1], 'conversation')]
    expect(stored.map(event => event.type)).toEqual(expected.map(event => event.type))
    expect(JSON.stringify(stored)).toContain(`${SECRET} question`)
  })

  it('is refused while even its available history is too large, leaves everything as it was, and opens after either remedy', async () => {
    const root = await temporaryRoot()
    await largeConversation(root)
    const stored = await storedLogs(root)
    const { ctx } = await boot(root, { sparse: false, adapter: new MockAdapter([textResponse('resumed')]) })
    const refusing = await mountSparse(ctx, root, 500)
    const refusal = { code: 'SESSION_LOG_TOO_LARGE', message: expect.stringContaining('raise maxDecodedLogBytes') as string }
    await expect(ctx.sessionData.open(SessionId('conversation'), { mode: 'read' })).rejects.toMatchObject(refusal)
    await expect(ctx.agents.resume({ resumeSessionId: SessionId('conversation'), agentOptions })).rejects.toMatchObject(refusal)
    await expect(ctx.sessionQuery.readSession(SessionId('conversation'))).rejects.toMatchObject({
      code: 'SESSION_QUERY_LOG_TOO_LARGE', message: expect.stringContaining('raise maxDecodedLogBytes') as string,
    })
    // One Session that does not open must not disable search in the others.
    const other = (await ctx.agents.create({ sessionId: SessionId('other'), agentOptions })).agent
    other.session.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'findable' }], source: { kind: 'user' } }), { surfaceOp: 'append' })
    expect((await ctx.sessionQuery.searchSessions({ query: 'findable' })).items).toHaveLength(1)
    expect([ctx.sessions.get(SessionId('conversation')), ctx.agents.get(SessionId('conversation'))]).toEqual([undefined, undefined])
    const files = await storedLogs(root)
    for (const [name, content] of Object.entries(stored)) expect(files[name]).toBe(content)
    expect(await readdir(join(root, 'copies')).catch(() => [])).toEqual([])

    await refusing.dispose()
    const raised = await mountSparse(ctx, root, LIMIT)
    expect((await ctx.sessionData.open(SessionId('conversation'), { mode: 'read' })).reduction).toBeDefined()
    expect((await ctx.sessionQuery.searchSessions({ query: 'third' })).items).toHaveLength(1)
    await raised.dispose()
    const { agent } = await ctx.agents.resume({ resumeSessionId: SessionId('conversation'), agentOptions })
    expect(JSON.stringify(await agent.session.readEvents())).toContain(`${SECRET} question`)
    await prompt(agent, 'continue')
  })

  it('is refused when it was never compacted, because its whole history is in use', async () => {
    const root = await temporaryRoot()
    const host = await boot(root, { sparse: false, adapter: new MockAdapter([textResponse('one')]) })
    const agent = (await host.ctx.agents.create({ sessionId: SessionId('conversation'), agentOptions })).agent
    await prompt(agent, randomBytes(30_000).toString('base64'))
    await host.ctx.fiber.dispose()
    await expect(openedWith(root, LIMIT)).rejects.toMatchObject({ code: 'SESSION_LOG_TOO_LARGE' })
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
    await vi.waitFor(() => { expect(warnings.some(warning => warning.includes('so it opens slower'))).toBe(true) })
    const opened = await ctx.sessionData.open(agent.id, { mode: 'read' })
    expect(opened.reduction?.historyStart).toBe(historyStart(agent.session))
  })
})

describe('a reduction that cannot be trusted or stored', () => {
  it('leaves live and stored Sessions complete when the reduced log replays to another surface', async () => {
    const root = await temporaryRoot()
    fault.dropped = 12
    const host = await boot(root, { adapter: script() })
    const { ctx } = host
    const warn = vi.spyOn(ctx.logger, 'warn').mockImplementation(() => undefined)
    const { agent } = await compacted(host, 'unreplayable')
    await prompt(agent, 'third')
    await vi.waitFor(() => { expect(warn).toHaveBeenCalledWith(expect.stringContaining('keeps its complete history')) })
    expect(historyStart(agent.session)).toBe(0)
    const opened = await ctx.sessionData.open(agent.id, { mode: 'read' })
    expect(opened.reduction).toBeUndefined()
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

  it('drops the complete decoded log some time after a reader received the reduced one', async () => {
    const root = await temporaryRoot()
    await (await converse(root, false)).ctx.fiber.dispose()
    const { ctx } = await boot(root, { sparse: false })
    await ctx.plugin(SparseSession, { directory: join(root, 'copies'), delayMs: 0, completeLogReuseMs: 500, maxDecodedLogBytes: 64 * 1024 * 1024 })
    const release = vi.spyOn(ctx.sessionPersistence, 'releaseDecodedLog')
    await ctx.sessionData.open(SessionId('conversation'), { mode: 'read' })
    expect(release).not.toHaveBeenCalled()
    await vi.waitFor(() => { expect(release).toHaveBeenCalledExactlyOnceWith('conversation') })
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
    await ctx.plugin(PlainPersistence)
    const warn = vi.spyOn(ctx.logger, 'warn').mockImplementation(() => undefined)
    await ctx.plugin(SparseSession, { directory: join(await temporaryRoot(), 'copies'), delayMs: 0, completeLogReuseMs: 0, maxDecodedLogBytes: 64 * 1024 * 1024 })
    expect(warn).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('cannot leave out older history'))
  })
})

/** The reducer the plugin registered with the backend of `ctx`. */
function SparseSessionReducer(ctx: Context): SessionLogReducer {
  const backend = ctx.sessionPersistence as object as { reducedLogs: { reducer: SessionLogReducer } }
  return backend.reducedLogs.reducer
}
