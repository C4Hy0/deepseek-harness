/** Archiving over real storage, the Agent loop, and spawned subagents, including Hosts that do not know the plugin. */
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { createLiveSession, mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import { buildForkSeed, SessionId, SessionLogOffset, SessionSeq } from '@deepseek-ai/dsh-session'
import * as JsonlPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import SubagentRuntime from '@deepseek-ai/dsh-subagent'
import * as SubagentSpawn from '@deepseek-ai/dsh-subagent-spawn-in-process'
import { MockAdapter, textResponse } from '../../../core/agent-loop/tests/mock-adapter.ts'
import { TestSessionQuery } from '../../../subagent/subagent/tests/test-session-query.ts'
import { mountWorkingDirectoryFixture } from '../../../subagent/subagent/tests/working-directory-fixture.ts'
import SubagentArchive from '../src/index.ts'

const cleanups: Array<() => Promise<unknown>> = []
afterEach(async () => {
  vi.restoreAllMocks()
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

const signal = new AbortController().signal
const PARENT = SessionId('parent')
const agentOptions = { provider: 'mock', model: 'mock' }

/** Answers at once, except to an agent whose task contains `hang`, whose turn stays open until it is cancelled. */
class Replies extends MockAdapter {
  constructor() { super([]) }

  override async * stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    if (!JSON.stringify(options.messages).includes('hang')) {
      yield* textResponse('done')
      return
    }
    await new Promise<void>((_resolve, reject) => {
      options.signal?.addEventListener('abort', () => { reject(new Error('aborted')) }, { once: true })
    })
  }
}

async function temporaryRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'dsh-subagent-archive-'))
  cleanups.push(() => rm(root, { recursive: true, force: true }))
  return root
}

/** Session services over `root`, optionally without the archive plugin or session query. */
async function host(root: string, { archive = true, query = true } = {}) {
  const ctx = new Context()
  cleanups.push(() => ctx.fiber.dispose())
  await mountAgentLoopTestDependencies(ctx)
  await ctx.plugin(JsonlPersistence, { root })
  await ctx.plugin(AgentLoop, {})
  if (query) await ctx.plugin(TestSessionQuery)
  await mountWorkingDirectoryFixture(ctx)
  await ctx.plugin(SubagentRuntime, { maxActiveSubagents: 8 })
  await ctx.plugin(SubagentSpawn, { providerName: 'spawn' })
  ctx.llm.registerAdapter(['mock'], new Replies())
  const resumeAgent = async (id: SessionId): Promise<Agent> => (await ctx.agents.resume({ resumeSessionId: id, agentOptions })).agent
  const resolveAgent = vi.fn(async (id: SessionId) => ({ agent: await resumeAgent(id) }))
  ctx.provide('sessionController', { resolveAgent } as never)
  const plugin = archive ? await ctx.plugin(SubagentArchive) : undefined
  return { ctx, plugin, resolveAgent, resumeAgent }
}

/** One Host over `root` with the parent Session. Without the plugin it is what a release that does not know the plugin does. */
async function boot(root: string, { archive = true, resume = false } = {}) {
  const { ctx, plugin, resolveAgent, resumeAgent } = await host(root, { archive })
  const parent = resume ? await resumeAgent(PARENT) : (await ctx.agents.create({ sessionId: PARENT, agentOptions })).agent
  ctx.on('agent/pre-step', async ({ agent }, next) => agent === parent ? { kind: 'reject' } : next())
  return { ctx, parent, plugin, resolveAgent }
}

type Host = Awaited<ReturnType<typeof boot>>

async function start({ ctx }: Host, parent: Agent, name: string | undefined, task = 'task'): Promise<{ id: SessionId; name: string }> {
  const started = await ctx.subagents.startActivation({
    provider: 'spawn', label: `label of ${String(name)}`, ...name === undefined ? {} : { name },
    prompt: [{ type: 'text', text: task }], parent, signal, delivery: 'caller',
  })
  if (task !== 'hang') await settled(ctx, started.childId)
  return { id: started.childId, name: started.name }
}

async function settled(ctx: Context, id: SessionId): Promise<void> {
  await vi.waitFor(() => { expect(ctx.agents.get(id)).toBeUndefined() }, { timeout: 5_000 })
}

const target = (childSessionId: SessionId, parentSessionId = PARENT) => ({ parentSessionId, childSessionId })
const listed = async ({ ctx }: Host, root = PARENT) => (await ctx.subagents.listDescendants(root)).map(({ id, path }) => [id, path])
const send = ({ ctx, parent }: Host, to: SessionId) => ctx.subagents.sendMessage(parent, to, [{ type: 'text', text: 'more' }], { signal })

async function storedNames(host: Host): Promise<(string | undefined)[]> {
  await host.ctx.sessions.flush(host.parent.session)
  await using handle = await host.ctx.sessionPersistence.open(PARENT, 'read')
  return (await handle.read()).events.flatMap(event => event.type === 'subagent/catalog' ? [(event.data as { name?: string }).name] : [])
}

describe('archiving', () => {
  it('removes a subagent and its descendants from listings and name lookups, also after a restart, and changes no child log', async () => {
    const root = await temporaryRoot()
    const host = await boot(root)
    const { ctx, parent } = host
    const worker = await start(host, parent, 'worker')
    const kept = await start(host, parent, 'kept')
    const files = (await readdir(root, { recursive: true })).filter(name => name.includes(worker.id) && name.includes('session.v'))
    const before = await Promise.all(files.map(name => readFile(join(root, name))))
    expect(files.length).toBeGreaterThan(0)

    await ctx.subagentArchive.archive(target(worker.id))
    const { seq } = parent.session
    await ctx.subagentArchive.archive(target(worker.id))
    expect(parent.session.seq).toBe(seq)
    expect(await listed(host)).toEqual([[kept.id, 'kept']])
    await expect(ctx.subagents.resolveName(parent, 'worker', signal)).resolves.toBe('worker')
    expect(await Promise.all(files.map(name => readFile(join(root, name))))).toEqual(before)
    await ctx.fiber.dispose()

    expect(await listed(await boot(root, { resume: true }))).toEqual([[kept.id, 'kept']])
  })

  it('refuses while the subagent or one it created is active, and an unknown subagent', async () => {
    const host = await boot(await temporaryRoot())
    const { ctx, parent } = host
    const busy = await start(host, parent, 'busy', 'hang')
    const { seq } = parent.session
    await expect(ctx.subagentArchive.archive(target(busy.id))).rejects.toMatchObject({ code: 'subagentArchive/active' })
    const child = ctx.agents.get(busy.id)
    if (child === undefined) throw new Error('the child runs')
    const nested = await start(host, child, 'nested', 'hang')
    ctx.subagents.interrupt(busy.id, { kind: 'user' })
    await expect(ctx.subagentArchive.archive(target(busy.id))).rejects.toMatchObject({ code: 'subagentArchive/active' })
    await expect(ctx.subagentArchive.archive(target(SessionId('unknown')))).rejects.toMatchObject({ code: 'subagentArchive/not-found' })
    await expect(ctx.subagentArchive.restore(target(SessionId('unknown')))).rejects.toMatchObject({ code: 'subagentArchive/not-found' })
    expect(parent.session.seq).toBe(seq)
    ctx.subagents.interrupt(nested.id, { kind: 'user' })
  })

  it('refuses messages, prompts, and nothing else, for an archived subagent until it is restored', async () => {
    const host = await boot(await temporaryRoot())
    const { ctx, parent } = host
    const worker = await start(host, parent, 'worker')
    await ctx.subagentArchive.archive(target(worker.id))
    await expect(send(host, worker.id)).rejects.toMatchObject({ code: 'NOT_RESUMABLE', message: expect.stringContaining('is archived') as string })
    expect(ctx.agents.get(worker.id)).toBeUndefined()
    await ctx.subagentArchive.restore(target(worker.id))
    expect(await listed(host)).toEqual([[worker.id, 'worker']])
    await expect(send(host, worker.id)).resolves.toBeTypeOf('string')
    await settled(ctx, worker.id)
  })

  it('opens a stored parent first and reports why it cannot', async () => {
    const { ctx, resolveAgent } = await boot(await temporaryRoot())
    const elsewhere = SessionId('elsewhere')
    const handle = await ctx.agents.create({ sessionId: elsewhere, agentOptions: { provider: 'mock', model: 'mock' } })
    // A historical subagent without a name.
    handle.agent.session.append('subagent/catalog', { version: 0, childId: SessionId('unnamed'), childCreatedAt: 1, mode: 'one-shot' })
    await handle.dispose()
    const unnamed = target(SessionId('unnamed'), elsewhere)
    await ctx.subagentArchive.archive(unnamed)
    expect(resolveAgent).toHaveBeenCalledExactlyOnceWith(elsewhere)
    expect(await ctx.subagents.listDescendants(elsewhere)).toEqual([])
    await ctx.subagentArchive.restore(unnamed)
    expect(await ctx.subagents.listDescendants(elsewhere)).toHaveLength(1)
    resolveAgent.mockResolvedValueOnce({ error: new Error('no such session') } as never)
    await expect(ctx.subagentArchive.archive(target(SessionId('unnamed'), SessionId('missing')))).rejects.toThrow('no such session')
  })

  it('passes on a storage failure instead of reporting the subagent as active', async () => {
    const host = await boot(await temporaryRoot())
    const worker = await start(host, host.parent, 'worker')
    vi.spyOn(Object.getPrototypeOf(host.ctx.subagents) as { whileInactive(): Promise<never> }, 'whileInactive')
      .mockRejectedValue(new Error('disk full'))
    await expect(host.ctx.subagentArchive.archive(target(worker.id))).rejects.toThrow('disk full')
  })

  it('admits one recorder of shown names at a time', async () => {
    const { ctx, plugin } = await boot(await temporaryRoot())
    expect(() => ctx.subagents.recordNamesWith(() => {})).toThrow('already have a recorder')
    await plugin?.dispose()
    const stop = ctx.subagents.recordNamesWith(() => {})
    stop()
    await vi.waitFor(() => { ctx.subagents.recordNamesWith(() => {})() })
    expect(ctx.subagents.restoredName((await createLiveSession(ctx, { id: SessionId('empty') })), SessionId('unknown'))).toBeUndefined()
  })
})

describe('the name of an archived subagent', () => {
  it('goes to a new subagent, while the stored catalog keeps unique names that a Host without the plugin opens', async () => {
    const root = await temporaryRoot()
    const host = await boot(root)
    const { ctx, parent } = host
    const old = await start(host, parent, 'worker')
    await expect(start(host, parent, 'worker')).rejects.toMatchObject({ code: 'DUPLICATE_AGENT_NAME' })
    await ctx.subagentArchive.archive(target(old.id))
    const next = await start(host, parent, 'worker')
    expect(next.name).toBe('worker')
    expect(await ctx.subagents.resolveName(parent, 'worker', signal)).toBe(next.id)
    await expect(start(host, parent, 'worker')).rejects.toMatchObject({ code: 'DUPLICATE_AGENT_NAME' })
    expect(await storedNames(host)).toEqual(['worker', 'worker-2'])

    await ctx.subagentArchive.archive(target(next.id))
    const third = await start(host, parent, 'worker')
    expect(await storedNames(host)).toEqual(['worker', 'worker-2', 'worker-3'])
    await ctx.fiber.dispose()

    const restarted = await boot(root, { resume: true })
    expect(await listed(restarted)).toEqual([[third.id, 'worker']])
    await send(restarted, third.id)
    await settled(restarted.ctx, third.id)
    await restarted.ctx.fiber.dispose()

    const plain = await boot(root, { archive: false, resume: true })
    expect(await listed(plain)).toEqual([[old.id, 'worker'], [next.id, 'worker-2'], [third.id, 'worker-3']])
    await expect(start(plain, plain.parent, 'worker')).rejects.toMatchObject({ code: 'DUPLICATE_AGENT_NAME' })
    const fourth = await start(plain, plain.parent, 'another')
    await plain.ctx.fiber.dispose()
    expect(await listed(await boot(root, { resume: true }))).toEqual([[third.id, 'worker'], [fourth.id, 'another']])
  })

  it('numbers a restored subagent whose name was taken, and keeps the name otherwise', async () => {
    const host = await boot(await temporaryRoot())
    const { ctx, parent } = host
    const old = await start(host, parent, 'worker')
    await ctx.subagentArchive.archive(target(old.id))
    const next = await start(host, parent, 'worker')
    await ctx.subagentArchive.restore(target(old.id))
    // The stored catalog already holds worker-2.
    expect(await listed(host)).toEqual([[old.id, 'worker-3'], [next.id, 'worker']])
    await ctx.subagentArchive.restore(target(old.id))
    expect(await ctx.subagents.resolveName(parent, 'worker-3', signal)).toBe(old.id)
    await send(host, old.id)
    await settled(ctx, old.id)
    await ctx.subagentArchive.archive(target(old.id))
    await ctx.subagentArchive.restore(target(old.id))
    expect(await listed(host)).toEqual([[old.id, 'worker-3'], [next.id, 'worker']])
  })

  it('stays with one of two subagents that start together, and with the starting one when the old one returns meanwhile', async () => {
    const host = await boot(await temporaryRoot())
    const { ctx, parent } = host
    const old = await start(host, parent, 'worker')
    await ctx.subagentArchive.archive(target(old.id))
    const starting = start(host, parent, 'worker')
    await expect(start(host, parent, 'worker')).rejects.toMatchObject({ code: 'DUPLICATE_AGENT_NAME' })
    await ctx.subagentArchive.restore(target(old.id))
    const next = await starting
    expect(await listed(host)).toEqual([[old.id, 'worker-3'], [next.id, 'worker']])
  })

  it('is shortened in the catalog when a number would make it too long', async () => {
    const host = await boot(await temporaryRoot())
    const name = 'a'.repeat(32)
    const old = await start(host, host.parent, name)
    await host.ctx.subagentArchive.archive(target(old.id))
    expect((await start(host, host.parent, name)).name).toBe(name)
    expect(await storedNames(host)).toEqual([name, `${'a'.repeat(30)}-2`])
  })

  it('shows the stored name when the Host stopped before the shown name was recorded', async () => {
    const host = await boot(await temporaryRoot())
    const { ctx, parent } = host
    const old = await start(host, parent, 'worker')
    await ctx.subagentArchive.archive(target(old.id))
    const next = await start(host, parent, 'worker')
    // The log as it was after the catalog fact and before the record that follows it.
    const events = await parent.session.readEvents()
    const cut = events.findLastIndex(event => event.type === 'subagent/catalog')
    const stopped = await createLiveSession(ctx, { id: SessionId('stopped'), seed: events.slice(0, cut + 1) })
    expect(ctx.sessionProjections.getProjections(stopped, ['subagentCatalogPresentation']).values.subagentCatalogPresentation)
      .toEqual({ archived: [old.id], names: {} })
    expect(ctx.sessionProjections.getProjections(stopped, ['subagentCatalog']).values.subagentCatalog?.at(-1))
      .toMatchObject({ id: next.id, name: 'worker-2' })
  })

  it('cannot be reused by a subagent that was starting when the plugin was turned off', async () => {
    const host = await boot(await temporaryRoot())
    const old = await start(host, host.parent, 'worker')
    await host.ctx.subagentArchive.archive(target(old.id))
    const starting = start(host, host.parent, 'worker')
    await host.plugin?.dispose()
    await expect(starting).rejects.toMatchObject({ code: 'DUPLICATE_AGENT_NAME' })
    expect(await storedNames(host)).toEqual(['worker'])
    expect(await listed(host)).toEqual([[old.id, 'worker']])
  })
})

describe('the presentation', () => {
  it('ignores records a fork inherited, malformed records, and records of other plugins', async () => {
    const host = await boot(await temporaryRoot())
    const { ctx, parent } = host
    const old = await start(host, parent, 'worker')
    await ctx.subagentArchive.archive(target(old.id))
    const events = await parent.session.readEvents()
    const fork = await createLiveSession(ctx, {
      id: SessionId('fork'), seed: buildForkSeed(events, SessionSeq(events.length - 1)),
      inheritedEventCount: SessionLogOffset(events.length), meta: { isSeeded: true },
    })
    const view = (session: typeof fork) =>
      ctx.sessionProjections.getProjections(session, ['subagentCatalogPresentation']).values.subagentCatalogPresentation
    expect(view(fork)).toEqual({ archived: [], names: {} })
    for (const [type, data] of [
      ['plugin:subagent-archive/archived', {}], ['plugin:subagent-archive/named', { childId: 'x' }], ['plugin:other/archived', { childId: 'x' }],
    ] as const) (fork.append as (type: string, data: unknown, options: unknown) => unknown)(type, data, { ignorable: true })
    expect(view(fork)).toEqual({ archived: [], names: {} })
  })
})

describe('archived-subagent state', () => {
  it('reports an archived subagent and the subagents it created for a live parent', async () => {
    const host = await boot(await temporaryRoot())
    const { ctx, parent } = host
    const worker = await start(host, parent, 'worker')
    const kept = await start(host, parent, 'kept')
    expect(await ctx.subagentArchive.isArchivedSubagent(worker.id)).toBe(false)
    await ctx.subagentArchive.archive(target(worker.id))
    expect(await ctx.subagentArchive.isArchivedSubagent(worker.id)).toBe(true)
    expect(await ctx.subagentArchive.isArchivedSubagent(kept.id)).toBe(false)
    expect(await ctx.subagentArchive.isArchivedSubagent(PARENT)).toBe(false)

    const nested = await createLiveSession(ctx, {
      id: SessionId('nested-under-archived'),
      meta: { origin: 'subagent', parentSession: worker.id, delegationDepth: 2 },
    })
    expect(await ctx.subagentArchive.isArchivedSubagent(nested.id)).toBe(true)
    await ctx.subagentArchive.restore(target(worker.id))
    expect(await ctx.subagentArchive.isArchivedSubagent(worker.id)).toBe(false)
    expect(await ctx.subagentArchive.isArchivedSubagent(nested.id)).toBe(false)
  })

  it('reads a stored parent from the projection cache or its log without opening an Agent', async () => {
    const root = await temporaryRoot()
    const first = await boot(root)
    const worker = await start(first, first.parent, 'worker')
    await first.ctx.subagentArchive.archive(target(worker.id))
    await first.ctx.fiber.dispose()

    const restarted = await host(root)
    const cached = vi.spyOn(restarted.ctx.sessionProjections, 'getProjectionsFromCache')
      .mockReturnValueOnce({
        asOfSeq: SessionSeq(0), meta: {},
        values: { subagentCatalogPresentation: { archived: [worker.id], names: {} } },
      })
    const observe = vi.spyOn(restarted.ctx.sessionQuery, 'observeSession')
    expect(await restarted.ctx.subagentArchive.isArchivedSubagent(worker.id)).toBe(true)
    expect(cached).toHaveBeenCalledWith(expect.objectContaining({ id: PARENT }), ['subagentCatalogPresentation'])
    expect(observe).not.toHaveBeenCalled()
    expect(await restarted.ctx.subagentArchive.isArchivedSubagent(worker.id)).toBe(true)
    expect(observe).toHaveBeenCalledOnce()
    expect(restarted.resolveAgent).not.toHaveBeenCalled()
  })

  it('reports no archived state when a stored parent cannot be read, and propagates cancellation', async () => {
    const root = await temporaryRoot()
    const first = await boot(root)
    const worker = await start(first, first.parent, 'worker')
    await first.ctx.subagentArchive.archive(target(worker.id))
    await first.ctx.fiber.dispose()

    const restarted = await host(root)
    vi.spyOn(restarted.ctx.sessionQuery, 'observeSession').mockRejectedValue(new Error('unreadable parent'))
    await expect(restarted.ctx.subagentArchive.isArchivedSubagent(worker.id)).resolves.toBe(false)
    vi.spyOn(restarted.ctx.sessionPersistence, 'stat').mockRejectedValueOnce(new Error('disk error'))
    await expect(restarted.ctx.subagentArchive.isArchivedSubagent(SessionId('unknown'))).resolves.toBe(false)
    const stopped = new AbortController()
    stopped.abort(new Error('cancelled'))
    await expect(restarted.ctx.subagentArchive.isArchivedSubagent(worker.id, stopped.signal)).rejects.toThrow('cancelled')

    const orphan = await createLiveSession(restarted.ctx, {
      id: SessionId('orphan'), meta: { origin: 'subagent', parentSession: SessionId('missing-parent') },
    })
    await expect(restarted.ctx.subagentArchive.isArchivedSubagent(orphan.id)).resolves.toBe(false)
  })

  it('treats a stored subagent as unarchived when the query service is absent', async () => {
    const root = await temporaryRoot()
    const first = await boot(root)
    const worker = await start(first, first.parent, 'worker')
    await first.ctx.subagentArchive.archive(target(worker.id))
    await first.ctx.fiber.dispose()

    const withoutQuery = await host(root, { query: false })
    await expect(withoutQuery.ctx.subagentArchive.isArchivedSubagent(worker.id)).resolves.toBe(false)
  })
})
