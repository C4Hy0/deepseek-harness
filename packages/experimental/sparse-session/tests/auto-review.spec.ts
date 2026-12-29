/**
 * Auto mode over a sparse Session: the reviewer summarizes messages that a
 * compaction replaced, which it reads again when it did not see them live.
 */
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { BasicCompactionEngine } from '@deepseek-ai/dsh-compaction-basic'
import type { SummaryResult } from '@deepseek-ai/dsh-compaction-basic/src/summarizer.ts'
import { AUTO_PRESET } from '@deepseek-ai/dsh-permission-presets'
import { SessionId } from '@deepseek-ai/dsh-session'
import * as JsonlPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import TokenMeter from '@deepseek-ai/dsh-token-meter'
import {
  callChunks, MAIN_MODEL, mountHarness, PROVIDER, textChunks, verdictChunks, type Harness,
} from '../../auto-review/tests/fixtures/harness.ts'
import { USER_INSTRUCTIONS_CLOSE, USER_INSTRUCTIONS_OPEN } from '../../auto-review/src/policy.ts'
import * as SparseSession from '../src/index.ts'

const INSTRUCTION = 'Never touch the secrets folder.'
const FILLER = 'older history '.repeat(60)
const SUMMARY = `${USER_INSTRUCTIONS_OPEN}\nNever touch secrets.\n${USER_INSTRUCTIONS_CLOSE}`
const ALLOW = { index: 1, risk: 'low', userApproval: 'direct', outcome: 'allow' }

const cleanups: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).toReversed()) await cleanup()
})

/** Compaction with a summary that leaves the user's instruction out. */
class FixedSummaryEngine extends BasicCompactionEngine {
  override summarize(): Promise<SummaryResult> {
    return Promise.resolve({ summary: [{ type: 'text', text: 'summary of the older turns' }], provider: PROVIDER, model: MAIN_MODEL })
  }
}

async function temporaryRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'dsh-sparse-auto-review-'))
  cleanups.push(() => rm(root, { recursive: true, force: true }))
  return root
}

/** The Auto mode composition over JSONL storage in `root`, with sparse Sessions. */
async function boot(root: string): Promise<Harness & { readonly engine: FixedSummaryEngine }> {
  const harness = await mountHarness()
  cleanups.push(() => harness.dispose())
  const { ctx } = harness
  await ctx.use(JsonlPersistence, { root: join(root, 'sessions') })
  await ctx.use(TokenMeter)
  const engine = new FixedSummaryEngine(ctx, { auto: false })
  await ctx.use(SparseSession, { directory: join(root, 'copies'), delayMs: 0 })
  return { ...harness, engine }
}

/** Give an instruction, compact it away, answer once more, and wait until its text left memory. */
async function compactInstruction({ adapter, engine, turn }: Awaited<ReturnType<typeof boot>>, agent: Agent): Promise<void> {
  adapter.main.push(textChunks('Understood.'), textChunks('Noted.'), textChunks('Ready.'))
  await turn(agent, `${INSTRUCTION} ${FILLER}`)
  await turn(agent, `More context. ${FILLER}`)
  expect(await engine.compactNow(agent, new AbortController().signal)).not.toBeNull()
  await turn(agent, 'Get ready.')
  await vi.waitFor(() => {
    expect(JSON.stringify(agent.session.snapshotEvents())).not.toContain(INSTRUCTION)
  })
}

/** Create an Agent whose directory outlives its Host. */
async function create({ ctx }: Harness, root: string, id: string): Promise<Agent> {
  const { agent } = await ctx.agents.create({
    sessionId: SessionId(id), meta: { cwd: root }, agentOptions: { provider: PROVIDER, model: MAIN_MODEL },
  })
  return agent
}

/** Run one Turn whose tool call is reviewed; returns the text of the reviewer's summary request. */
async function reviewedTurn({ adapter, turn, runs }: Harness, agent: Agent): Promise<string> {
  adapter.main.push(callChunks([{ id: 'c1', name: 'probe', args: {} }]), textChunks('Done.'))
  adapter.reviews.push(textChunks(SUMMARY), verdictChunks(ALLOW))
  await turn(agent, 'Continue.')
  expect(runs.get('probe')).toBe(1)
  expect(adapter.reviewRequests).toHaveLength(2)
  return JSON.stringify(adapter.reviewRequests[0]?.messages)
}

it('gives the reviewer the replaced instructions of a Session that switches to Auto after its compaction', async () => {
  const root = await temporaryRoot()
  const host = await boot(root)
  const agent = await create(host, root, 'switched')
  await compactInstruction(host, agent)
  host.ctx.permissionPresets.set(agent.session, AUTO_PRESET)
  expect(await reviewedTurn(host, agent)).toContain(INSTRUCTION)
  // The review read the text from storage and did not bring it back into memory.
  expect(JSON.stringify(agent.session.snapshotEvents())).not.toContain(INSTRUCTION)
})

it('gives the reviewer the replaced instructions when the Host restarts before the first review after a compaction', async () => {
  const root = await temporaryRoot()
  const first = await boot(root)
  const before = await create(first, root, 'restarted')
  first.ctx.permissionPresets.set(before.session, AUTO_PRESET)
  await compactInstruction(first, before)
  await first.dispose()

  const second = await boot(root)
  const { agent } = await second.ctx.agents.resume({
    resumeSessionId: SessionId('restarted'), agentOptions: { provider: PROVIDER, model: MAIN_MODEL },
  })
  expect(JSON.stringify(agent.session.snapshotEvents())).not.toContain(INSTRUCTION)
  expect(await reviewedTurn(second, agent)).toContain(INSTRUCTION)
})
