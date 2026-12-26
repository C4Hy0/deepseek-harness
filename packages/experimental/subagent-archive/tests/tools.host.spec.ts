/** The agent tools over real storage and spawned subagents: whose subagents a caller reaches, and what each refusal says. */
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import { brandString } from '@deepseek-ai/dsh-brand'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import type { ToolCallId } from '@deepseek-ai/dsh-llm/types'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import * as JsonlPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import SubagentRuntime from '@deepseek-ai/dsh-subagent'
import * as SubagentSpawn from '@deepseek-ai/dsh-subagent-spawn-in-process'
import { executeToolFixture } from '@deepseek-ai/dsh-tool-testkit'
import { MockAdapter, textResponse, toolCallResponse } from '../../../core/agent-loop/tests/mock-adapter.ts'
import { TestSessionQuery } from '../../../subagent/subagent/tests/test-session-query.ts'
import { mountWorkingDirectoryFixture } from '../../../subagent/subagent/tests/working-directory-fixture.ts'
import SubagentArchive from '../src/index.ts'

const TOOLS = ['archive_agent', 'list_archived_agents', 'restore_agent']
const signal = new AbortController().signal
const agentOptions = { provider: 'mock', model: 'mock' }

const cleanups: Array<() => Promise<unknown>> = []
afterEach(async () => {
  vi.restoreAllMocks()
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

/** Answers from `answers`, else at once; a task that contains `hang` keeps its turn open until it is cancelled. */
class Replies extends MockAdapter {
  readonly answers: StreamChunk[][] = []

  constructor() { super([]) }

  override async * stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    if (!JSON.stringify(options.messages).includes('hang')) {
      yield* this.answers.shift() ?? textResponse('done')
      return
    }
    await new Promise<void>((_resolve, reject) => {
      options.signal?.addEventListener('abort', () => { reject(new Error('aborted')) }, { once: true })
    })
  }
}

async function boot({ archive = true } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'dsh-subagent-archive-tools-'))
  cleanups.push(() => rm(root, { recursive: true, force: true }))
  const ctx = new Context()
  cleanups.push(() => ctx.fiber.dispose())
  await mountAgentLoopTestDependencies(ctx)
  await ctx.plugin(JsonlPersistence, { root })
  await ctx.plugin(AgentLoop, {})
  await ctx.plugin(TestSessionQuery)
  await mountWorkingDirectoryFixture(ctx)
  await ctx.plugin(SubagentRuntime, { maxActiveSubagents: 8 })
  await ctx.plugin(SubagentSpawn, { providerName: 'spawn' })
  const adapter = new Replies()
  ctx.llm.registerAdapter(['mock'], adapter)
  const resolveAgent = vi.fn()
  ctx.provide('sessionController', { resolveAgent } as never)
  const plugin = archive ? await ctx.plugin(SubagentArchive) : undefined
  // The tools open no Session.
  cleanups.push(() => { expect(resolveAgent).not.toHaveBeenCalled(); return Promise.resolve() })
  const lead = (await ctx.agents.create({ sessionId: SessionId('lead-session'), agentOptions })).agent
  return { ctx, lead, plugin, adapter }
}

/** Start a subagent; a `hang` task keeps it active, any other one is finished when this returns. */
async function start(ctx: Context, parent: Agent, name: string, task: 'hang' | 'task' = 'task'): Promise<SessionId> {
  const { childId } = await ctx.subagents.startActivation({
    provider: 'spawn', label: `label of ${name}`, name, prompt: [{ type: 'text', text: task }], parent, signal, delivery: 'caller',
  })
  if (task === 'task') await vi.waitFor(() => { expect(ctx.agents.get(childId)).toBeUndefined() }, { timeout: 5_000 })
  return childId
}

async function active(ctx: Context, parent: Agent, name: string): Promise<Agent> {
  const agent = ctx.agents.get(await start(ctx, parent, name, 'hang'))
  if (agent === undefined) throw new Error('the subagent is active')
  return agent
}

let calls = 0
async function call(
  ctx: Context, name: string, args: object, agent?: Agent, callSignal = signal,
): Promise<{ text: string; isError: boolean }> {
  const result = await executeToolFixture(ctx, {
    signal: callSignal, callId: brandString<ToolCallId>(`call-${String(++calls)}`), name, arguments: args,
    ...agent === undefined ? {} : { agent },
  })
  return { text: result.content.map(block => block.type === 'text' ? block.text : '').join(''), isError: result.isError }
}

const listed = async (ctx: Context, agent: Agent) => (await ctx.subagents.listDescendants(agent.id)).map(({ path }) => path)
const records = (agent: Agent): Promise<string[]> => agent.session.readEvents()
  .then((events: readonly SessionEvent[]) => events.map((event): string => event.type).filter(type => type.startsWith('plugin:')))

describe('the archive tools', () => {
  it('exist for every agent while the bundle is on, and leave with it', async () => {
    const { ctx, lead, plugin } = await boot()
    const names = (agent?: Agent) => ctx.tools.getAll(agent).map(tool => tool.name).filter(name => TOOLS.includes(name)).sort()
    expect(names(lead)).toEqual(TOOLS)
    expect(names(await active(ctx, lead, 'worker'))).toEqual(TOOLS)
    await plugin?.dispose()
    expect(names(lead)).toEqual([])
    const without = await boot({ archive: false })
    expect(without.ctx.tools.getAll().filter(tool => TOOLS.includes(tool.name))).toEqual([])
  })

  it('archive by name, list what can be restored, and restore under a numbered name when the old one is taken', async () => {
    const { ctx, lead } = await boot()
    expect(await call(ctx, 'list_archived_agents', {}, lead)).toEqual({ text: 'No archived agents.', isError: false })
    const old = await start(ctx, lead, 'worker')
    expect(await call(ctx, 'archive_agent', { agent: 'worker' }, lead))
      .toEqual({ text: `archived agent worker; restore it with id ${old}`, isError: false })
    expect(await listed(ctx, lead)).toEqual([])
    expect((await call(ctx, 'list_archived_agents', {}, lead)).text).toBe(`${old} — worker — label of worker`)
    // Its Session id still names it, and repeating the call records nothing.
    expect((await call(ctx, 'archive_agent', { agent: old }, lead)).isError).toBe(false)
    expect(await records(lead)).toEqual(['plugin:subagent-archive/archived'])

    await start(ctx, lead, 'worker')
    expect((await call(ctx, 'restore_agent', { id: old }, lead)).text).toBe(`restored agent ${old} as worker-3`)
    expect(await listed(ctx, lead)).toEqual(['worker-3', 'worker'])
    expect((await call(ctx, 'restore_agent', { id: old }, lead)).text).toBe(`restored agent ${old} as worker-3`)
    expect((await call(ctx, 'list_archived_agents', {}, lead)).text).toBe('No archived agents.')
  })

  it('refuse an active subagent, and one that created an active subagent, without recording anything', async () => {
    const { ctx, lead } = await boot()
    const worker = await active(ctx, lead, 'worker')
    await start(ctx, worker, 'helper', 'hang')
    for (const agent of ['worker', 'worker/helper']) {
      expect(await call(ctx, 'archive_agent', { agent }, lead)).toEqual({ text: expect.stringContaining('still active') as string, isError: true })
    }
    expect([await records(lead), await records(worker)]).toEqual([[], []])
  })

  it('let the model archive a subagent and give its name to a new one within a turn', async () => {
    const { ctx, lead, adapter } = await boot()
    const old = await start(ctx, lead, 'worker')
    adapter.answers.push(toolCallResponse('archive', 'archive_agent', { agent: 'worker' }), toolCallResponse('list', 'list_archived_agents', {}))
    lead.followup(createUserMessage({ content: [{ type: 'text', text: 'clean up' }], source: { kind: 'user' } }))
    await lead.whenIdle()
    const results = (await lead.session.readEvents()).filter(event => event.type === 'tool/result').map(event => JSON.stringify(event.data))
    expect(results[0]).toContain(`restore it with id ${old}`)
    expect(results[1]).toContain('label of worker')
    await start(ctx, lead, 'worker')
    expect(await listed(ctx, lead)).toEqual(['worker'])
  })
})

describe('whose subagents a caller reaches', () => {
  it('its own children and those below them, never itself, its creator, a sibling, or another tree', async () => {
    const { ctx, lead } = await boot()
    const worker = await active(ctx, lead, 'worker')
    const helper = await start(ctx, worker, 'helper')
    const sibling = await start(ctx, lead, 'sibling')
    const other = (await ctx.agents.create({ sessionId: SessionId('other-session'), agentOptions })).agent
    const foreign = await start(ctx, other, 'foreign')

    for (const agent of ['lead', 'worker', worker.id, 'sibling', sibling, lead.id, foreign, other.id, 'unknown']) {
      expect(await call(ctx, 'archive_agent', { agent }, worker))
        .toEqual({ text: expect.stringContaining('not created by you') as string, isError: true })
    }
    for (const agent of ['lead', 'foreign', foreign, other.id]) {
      expect((await call(ctx, 'archive_agent', { agent }, lead)).isError).toBe(true)
    }
    expect((await call(ctx, 'archive_agent', { agent: 'worker/unknown' }, worker)).text).toContain('was not found in this subagent tree')
    for (const agent of [lead, worker, other]) expect(await records(agent)).toEqual([])

    // A subagent names its own child by the full path that list_agents shows.
    expect(await call(ctx, 'archive_agent', { agent: 'worker/helper' }, worker)).toMatchObject({ isError: false })
    expect((await call(ctx, 'list_archived_agents', {}, worker)).text).toBe(`${helper} — worker/helper — label of helper`)
    expect([await records(worker), await records(lead)]).toEqual([['plugin:subagent-archive/archived'], []])
    // Its creator may restore it; another tree neither sees nor restores it.
    expect((await call(ctx, 'list_archived_agents', {}, other)).text).toBe('No archived agents.')
    expect(await call(ctx, 'restore_agent', { id: helper }, other)).toEqual({ text: expect.stringContaining('no archived subagent of yours') as string, isError: true })
    expect((await call(ctx, 'restore_agent', { id: helper }, lead)).text).toBe(`restored agent ${helper} as worker/helper`)
  })

  it('a sibling archived by the creator stays out of reach of the other subagents', async () => {
    const { ctx, lead } = await boot()
    const worker = await active(ctx, lead, 'worker')
    const sibling = await start(ctx, lead, 'sibling')
    await call(ctx, 'archive_agent', { agent: 'sibling' }, lead)
    expect((await call(ctx, 'list_archived_agents', {}, worker)).text).toBe('No archived agents.')
    for (const [tool, args] of [['restore_agent', { id: sibling }], ['archive_agent', { agent: sibling }]] as const) {
      expect((await call(ctx, tool, args, worker)).isError).toBe(true)
    }
    expect(await records(lead)).toEqual(['plugin:subagent-archive/archived'])
  })

  it('a subagent of an inactive creator only through that creator, and the refusal says so', async () => {
    const { ctx, lead } = await boot()
    const worker = await active(ctx, lead, 'worker')
    await start(ctx, worker, 'helper')
    const archived = await start(ctx, worker, 'archived')
    await call(ctx, 'archive_agent', { agent: 'worker/archived' }, lead)
    ctx.subagents.interrupt(worker.id, { kind: 'user' })
    await vi.waitFor(() => { expect(ctx.agents.get(worker.id)).toBeUndefined() }, { timeout: 5_000 })

    expect(await call(ctx, 'archive_agent', { agent: 'worker/helper' }, lead)).toEqual({
      text: expect.stringContaining('archive worker as a whole, or ask it with send_message to archive worker/helper') as string, isError: true,
    })
    expect((await call(ctx, 'list_archived_agents', {}, lead)).text).toBe('No archived agents.')
    expect((await call(ctx, 'restore_agent', { id: archived }, lead)).isError).toBe(true)
    expect(await call(ctx, 'archive_agent', { agent: 'worker' }, lead)).toMatchObject({ isError: false })
    expect(await listed(ctx, lead)).toEqual([])
  })

  it('a historical subagent without a name by its Session id', async () => {
    const { ctx, lead } = await boot()
    const id = SessionId('unnamed')
    lead.session.append('subagent/catalog', { version: 0, childId: id, childCreatedAt: 1, mode: 'one-shot' })
    expect(await call(ctx, 'archive_agent', { agent: id }, lead)).toMatchObject({ isError: false })
    expect((await call(ctx, 'list_archived_agents', {}, lead)).text).toBe('unnamed — unnamed')
    expect((await call(ctx, 'restore_agent', { id }, lead)).text).toBe('restored agent unnamed as unnamed')
  })

  it('nothing without a live calling agent', async () => {
    const { ctx, lead } = await boot()
    const worker = await active(ctx, lead, 'worker')
    ctx.subagents.interrupt(worker.id, { kind: 'user' })
    await vi.waitFor(() => { expect(ctx.agents.get(worker.id)).toBeUndefined() }, { timeout: 5_000 })
    for (const [tool, args] of [['archive_agent', { agent: 'worker' }], ['list_archived_agents', {}], ['restore_agent', { id: 'x' }]] as const) {
      expect(await call(ctx, tool, args)).toEqual({ text: expect.stringContaining(`${tool} requires a calling agent`) as string, isError: true })
      expect((await call(ctx, tool, args, worker)).isError).toBe(true)
    }
    expect(await records(lead)).toEqual([])
  })
})

describe('a call that waits for the subagent', () => {
  /** Hold the subagent's lock, start the call, change something, and let the call go on. */
  async function whileWaiting(
    host: Awaited<ReturnType<typeof boot>>, id: SessionId, change: () => Promise<void> | void, callSignal = signal,
  ) {
    const { ctx, lead } = host
    const release = Promise.withResolvers<undefined>()
    const entered = Promise.withResolvers<undefined>()
    const holding = ctx.subagents.whileInactive(id, async () => {
      entered.resolve(undefined)
      await release.promise
    })
    await entered.promise
    const waiting = vi.spyOn(ctx.subagents, 'whileInactive')
    const result = call(ctx, 'archive_agent', { agent: 'worker' }, lead, callSignal)
    await vi.waitFor(() => { expect(waiting).toHaveBeenCalled() })
    await change()
    release.resolve(undefined)
    await holding
    return result
  }

  it('records nothing after it was cancelled', async () => {
    const host = await boot()
    const id = await start(host.ctx, host.lead, 'worker')
    const abort = new AbortController()
    await expect(whileWaiting(host, id, () => { abort.abort(new Error('stopped')) }, abort.signal)
      .then(({ isError }) => { expect(isError).toBe(true) }, (error: unknown) => { expect(String(error)).toContain('stopped') })).resolves.toBeUndefined()
    expect(await records(host.lead)).toEqual([])
  })

  it('records once when the user archived the subagent meanwhile', async () => {
    const host = await boot()
    const id = await start(host.ctx, host.lead, 'worker')
    const other = Promise.withResolvers<undefined>()
    expect(await whileWaiting(host, id, () => {
      void host.ctx.subagentArchive.archiveChild(host.lead.session, id).then(() => { other.resolve(undefined) })
    })).toMatchObject({ isError: false })
    await other.promise
    expect(await records(host.lead)).toEqual(['plugin:subagent-archive/archived'])
  })

  it('fails when the creator closed meanwhile', async () => {
    const host = await boot()
    const id = await start(host.ctx, host.lead, 'worker')
    const get = host.ctx.sessions.get.bind(host.ctx.sessions)
    expect(await whileWaiting(host, id, () => {
      vi.spyOn(Object.getPrototypeOf(host.ctx.sessions) as { get(id: SessionId): unknown }, 'get')
        .mockImplementation(sessionId => sessionId === host.lead.id ? undefined : get(sessionId))
    })).toEqual({ text: expect.stringContaining('closed before the change was recorded') as string, isError: true })
    vi.restoreAllMocks()
    expect(await records(host.lead)).toEqual([])
  })
})
