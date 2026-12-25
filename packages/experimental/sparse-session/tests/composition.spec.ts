/**
 * The bundle's shipped patch composes through the profile patch path and the
 * Loader over real Session storage: the configured directory resolves under the
 * DSH home, defaults apply, and a resumed Session releases its older events.
 */
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { afterEach, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import { bundlePatchPaths, loadOverlayPatches, mountRootInclude } from '@deepseek-ai/dsh-app-boot'
import { dshHomePath } from '@deepseek-ai/dsh-home-paths'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { Session } from '@deepseek-ai/dsh-session'
import PersistedSessionDataService from '@deepseek-ai/dsh-session-data-persisted'
import * as JsonlPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import SessionStore from '@deepseek-ai/dsh-session-store'
import { isOffloaded } from '../src/cold-payloads.ts'
import * as SparseSession from '../src/index.ts'

const PACKAGE_DIR = fileURLToPath(new URL('..', import.meta.url))
const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  vi.unstubAllEnvs()
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

/** The patch files the package manifest ships as its bundle, parsed as the profile composer parses them. */
async function shippedPatches() {
  const manifest = JSON.parse(await readFile(join(PACKAGE_DIR, 'package.json'), 'utf8')) as { dsh: { bundle: { patch: string } } }
  return bundlePatchPaths(PACKAGE_DIR, manifest.dsh.bundle).flatMap(file => loadOverlayPatches('sparse-session spec', file))
}

/** One Host over `home`, composed from a base of Session rows and, when selected, the shipped bundle layer. */
async function boot(home: string, bundle: boolean): Promise<Context> {
  const ctx = new Context()
  cleanups.push(() => ctx.fiber.dispose())
  const configPath = join(home, 'cordis.yml')
  await writeFile(configPath, [
    "- name: '@deepseek-ai/dsh-session-store'",
    "- name: '@deepseek-ai/dsh-session-persistence-jsonl'",
    '  config:',
    `    root: ${JSON.stringify(join(home, 'sessions'))}`,
    "- name: '@deepseek-ai/dsh-session-data-persisted'",
    '',
  ].join('\n'))
  ctx.baseUrl = pathToFileURL(home).href + '/'
  // The application boot provides this helper to row expressions.
  ctx.provide('dshHomePath', dshHomePath)
  await ctx.plugin(Loader)
  const modules = new Map<string, unknown>([
    ['@deepseek-ai/dsh-session-store', { default: SessionStore }],
    ['@deepseek-ai/dsh-session-persistence-jsonl', JsonlPersistence],
    ['@deepseek-ai/dsh-session-data-persisted', { default: PersistedSessionDataService }],
    ['@deepseek-ai/dsh-sparse-session', SparseSession],
  ])
  ctx.loader.internal = {
    version: 'v2',
    import(specifier: string) {
      if (!modules.has(specifier)) return Promise.reject(new Error(`unexpected Loader import: ${specifier}`))
      return Promise.resolve(modules.get(specifier))
    },
  } as never
  await mountRootInclude(ctx, configPath, bundle ? await shippedPatches() : [])
  await ctx.loader.await()
  return ctx
}

async function enter(ctx: Context, mode: 'create' | 'restore'): Promise<{ session: Session; close: () => Promise<void> }> {
  const id = SessionId('composed')
  const data = mode === 'create' ? await ctx.sessionData.create(id, { cwd: '/work' }) : await ctx.sessionData.open(id, { mode: 'write' })
  const session = ctx.sessions.prepare(data, { mode })
  await data.flush()
  const detach = ctx.sessions.enter(session)
  ctx.sessions.announce(session)
  return { session, close: async () => { await ctx.sessions.flush(session); detach(); await data.close() } }
}

it('mounts from the shipped patch with its defaults and releases the older events of a resumed Session', async () => {
  const home = await mkdtemp(join(tmpdir(), 'dsh-sparse-session-home-'))
  cleanups.push(() => rm(home, { recursive: true, force: true }))
  vi.stubEnv('DSH_HOME', home)

  const plain = await boot(home, false)
  const created = await enter(plain, 'create')
  for (let turn = 1; turn <= 200; turn++) {
    created.session.append('turn/start', { turn })
    created.session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: `prompt ${String(turn)} ${'x'.repeat(300)}` }], source: { kind: 'user' },
    }), { surfaceOp: 'append' })
    created.session.append('turn/end', { turn, reason: { kind: 'completed' } })
  }
  const nodes = [...created.session.surface.nodes]
  const [startSeq] = nodes
  const endSeq = nodes.at(-1)
  if (startSeq === undefined || endSeq === undefined) throw new Error('the Session has prompts')
  created.session.append('user/message', createUserMessage({
    content: [{ type: 'text', text: 'summary' }], source: { kind: 'user' },
  }), { surfaceOp: { op: 'replace', startSeq, endSeq }, sourceEventSeqs: nodes })
  const original = await created.session.readEvents()
  await created.close()
  await plain.fiber.dispose()

  const sparse = await boot(home, true)
  const { session, close } = await enter(sparse, 'restore')
  await vi.waitFor(async () => {
    const events = await session.readEvents()
    const recent = events.length - 256
    // By default the small Turn boundary payloads and the latest 256 events stay in memory.
    expect(events.filter(isOffloaded).map(event => event.seq)).toEqual(nodes.filter(seq => seq < recent))
  }, { timeout: 10_000 })
  expect(await readdir(join(home, 'cache', 'sparse-session'))).toEqual([])
  expect((await session.readEvents()).slice(0, original.length)).toEqual(original)
  await close()
}, 30_000)

it('refuses a row without a directory when it loads', () => {
  expect(() => SparseSession.Config({} as never)).toThrow(/directory/u)
})
