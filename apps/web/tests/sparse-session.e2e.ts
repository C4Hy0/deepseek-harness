/**
 * Web check of the optional sparse Session bundle: the plugin manager switches
 * it on and off in a running Host while an Agent is resident and a page shows
 * its Session. While it is on, the page offers no message from before the
 * context; after it is off, the page reaches the first message again. The
 * Agent keeps running and the stored log stays byte-identical throughout.
 */
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium, type Browser, type Locator } from 'playwright'
import { expect, it, onTestFailed, onTestFinished, vi } from 'vitest'
import { SESSION_FORMAT_VERSION } from '@deepseek-ai/dsh-session'
import type { SessionId } from '@deepseek-ai/dsh-session'
import * as SparseSession from '../../../packages/experimental/sparse-session/src/index.ts'
import { launchWebScaffold, seedSession, watchConsole } from './scaffold.ts'
import { newEnglishPage, saveFailureShot } from './support.ts'

const BUNDLE_DIR = fileURLToPath(new URL('../../../packages/experimental/sparse-session', import.meta.url))
const BUNDLE = '@deepseek-ai/dsh-sparse-session'
const TURNS = 160
const prompt = (turn: number): string => `Long history prompt ${String(turn).padStart(3, '0')} ${'with enough text to leave memory '.repeat(12)}`

/** Closed Turns whose first half one message replaces, as a compaction does; each line omits `seq` and `time`. */
function longHistory(): string {
  const lines: object[] = [
    { version: SESSION_FORMAT_VERSION, isSeeded: false, createdAt: 0, cwd: '{{cwd}}', delegationDepth: 0, type: 'session', id: '{{session:1}}' },
  ]
  const prompts: number[] = []
  let message = 0
  const user = (text: string): object => ({
    content: [{ type: 'text', text }], source: { kind: 'user' }, role: 'user', id: `{{message:${String(++message)}}}`,
  })
  for (let turn = 1; turn <= TURNS; turn++) {
    lines.push({ type: 'turn/start', data: { turn } })
    prompts.push(lines.length - 1)
    lines.push({ type: 'user/message', surfaceOp: 'append', data: user(prompt(turn)) })
    if (turn === TURNS / 2) {
      const [startSeq] = prompts
      lines.push({
        type: 'user/message', surfaceOp: { op: 'replace', startSeq, endSeq: prompts.at(-1) },
        sourceEventSeqs: [...prompts], data: user('Summary of the first half'),
      })
    }
    lines.push({ type: 'turn/end', data: { turn, reason: { kind: 'completed' } } })
  }
  return lines.map(line => JSON.stringify(line)).join('\n') + '\n'
}

/** Bytes of the stored logs that belong to one Session. */
async function storedLog(root: string, id: SessionId): Promise<Record<string, string>> {
  const entries = await readdir(root, { recursive: true, withFileTypes: true })
  const files = entries.filter(entry => entry.isFile() && entry.name.startsWith('session.v') && entry.parentPath.endsWith(id))
  return Object.fromEntries(await Promise.all(files.map(async file => [
    file.name, (await readFile(join(file.parentPath, file.name))).toString('base64'),
  ] as const)))
}

it('hides older messages from an open page while it is on and shows them again once it is off', async () => {
  const scaffold = await launchWebScaffold({ profile: { packages: [{ dir: BUNDLE_DIR, enabled: false }] } })
  let browser: Browser | undefined
  try {
    const { ctx } = scaffold
    const sessionId = await seedSession(scaffold, longHistory(), 'sparse-long-history')
    const resolved = await ctx.sessionController.resolveAgent(sessionId)
    if ('error' in resolved) throw resolved.error
    const { agent } = resolved
    await ctx.sessions.flush(agent.session)
    const original = structuredClone(await agent.session.readEvents())
    const stored = await storedLog(scaffold.persistenceRoot, sessionId)
    expect(Object.keys(stored)).toHaveLength(1)

    browser = await chromium.launch()
    const page = await newEnglishPage(browser)
    const tripwire = watchConsole(page)
    onTestFailed(() => saveFailureShot(page, 'web-e2e-sparse-session'))
    await page.goto(scaffold.authenticatedUrl, { waitUntil: 'load' })
    await page.locator('[role="treeitem"]').first().click()
    await page.locator('[role="treeitem"]').nth(1).click()
    const message = (turn: number) => page.getByText(prompt(turn).slice(0, 24)).first()
    /** Scroll up until a message shows; older pages load as the reader approaches the start of the loaded history. */
    const scrollUpTo = async (target: Locator): Promise<void> => {
      await message(TURNS).waitFor({ timeout: 20_000 })
      await message(TURNS).hover()
      await expect.poll(async () => {
        await page.mouse.wheel(0, -20_000)
        return await target.count()
      }, { timeout: 60_000, interval: 250 }).toBeGreaterThan(0)
    }
    await scrollUpTo(message(1))

    expect(await ctx.pluginManager.setBundleEnabled(BUNDLE, true)).toMatchObject({ application: 'applied', enabled: true })
    await vi.waitFor(() => { expect(agent.session.readonlyView().reduction).toBeDefined() }, { timeout: 20_000 })
    expect(JSON.stringify(agent.session.snapshotEvents())).not.toContain(prompt(1))
    // The open page drops the messages it already showed.
    await expect.poll(() => message(1).count(), { timeout: 20_000 }).toBe(0)
    const unavailable = page.getByRole('button', { name: 'Older messages are unavailable' })
    await scrollUpTo(unavailable)
    expect(await unavailable.isDisabled()).toBe(true)
    expect(await message(TURNS / 2 + 1).count()).toBe(1)
    expect(await message(TURNS / 2 - 1).count()).toBe(0)
    const find = async (turn: number): Promise<number> =>
      (await ctx.sessionSearch.searchSession({ sessionId, query: prompt(turn).slice(0, 23) })).items.length
    expect([await find(3), await find(TURNS)]).toEqual([0, 1])

    expect(await ctx.pluginManager.setBundleEnabled(BUNDLE, false)).toMatchObject({ application: 'applied', enabled: false })
    await vi.waitFor(() => { expect(agent.session.readonlyView().reduction).toBeUndefined() }, { timeout: 20_000 })
    await expect.poll(() => unavailable.count(), { timeout: 20_000 }).toBe(0)
    expect(await find(3)).toBe(1)
    await scrollUpTo(message(1))
    expect(await agent.session.readEvents()).toEqual(original)
    expect(ctx.agents.get(sessionId)).toBe(agent)
    expect(await storedLog(scaffold.persistenceRoot, sessionId)).toEqual(stored)
    expect(tripwire.pageErrors).toEqual([])
  } finally {
    try {
      await browser?.close()
    } finally {
      await scaffold.close()
    }
  }
}, 240_000)

it('shows Sessions from the copies that the plugin prepared in the background', async () => {
  const scaffold = await launchWebScaffold({ profile: { packages: [] } })
  let browser: Browser | undefined
  try {
    const { ctx } = scaffold
    const sessionId = await seedSession(scaffold, longHistory(), 'sparse-prepared-history')
    const stored = await storedLog(scaffold.persistenceRoot, sessionId)
    const directory = await mkdtemp(join(tmpdir(), 'dsh-web-sparse-session-'))
    onTestFinished(() => rm(directory, { recursive: true, force: true }))
    const plugin = ctx.use(SparseSession, { directory, delayMs: 0 })
    await plugin
    await vi.waitFor(async () => {
      expect((await readdir(directory).catch(() => [])).filter(name => name.endsWith('.pages'))).toHaveLength(1)
    }, { timeout: 20_000 })

    browser = await chromium.launch()
    const page = await newEnglishPage(browser)
    const tripwire = watchConsole(page)
    onTestFailed(() => saveFailureShot(page, 'web-e2e-sparse-session-prepared'))
    await page.goto(scaffold.authenticatedUrl, { waitUntil: 'load' })
    await page.locator('[role="treeitem"]').first().click()
    await page.locator('[role="treeitem"]').nth(1).click()
    await page.getByText(prompt(TURNS).slice(0, 24)).first().waitFor({ timeout: 20_000 })
    // Only the last page is loaded, and the turn rail already leaves out the turns that cannot be shown. The summary
    // keeps the last replaced turn.
    expect(await page.getByRole('button', { name: 'Load earlier' }).count()).toBe(1)
    const marks = page.getByRole('navigation', { name: 'Turn navigation' }).getByRole('button')
    await marks.first().waitFor({ timeout: 20_000 })
    const firstMark = async (): Promise<string | null> => {
      await marks.first().evaluate((mark) => {
        for (let node = mark.parentElement; node !== null && node.tagName !== 'NAV'; node = node.parentElement) node.scrollTop = 0
      })
      return await marks.first().getAttribute('aria-label')
    }
    await expect.poll(firstMark, { timeout: 20_000 }).toBe(`Load and jump to turn ${String(TURNS / 2)}`)

    await plugin.dispose()
    expect(await readdir(directory)).toEqual([])
    // Opening resumes the Session, which appends to its log as it always does.
    const [before = '', after = ''] = [stored, await storedLog(scaffold.persistenceRoot, sessionId)].map(files => Object.values(files)[0])
    const bytes = Buffer.from(before, 'base64')
    expect(Buffer.from(after, 'base64').subarray(0, bytes.length).equals(bytes)).toBe(true)
    expect(tripwire.pageErrors).toEqual([])
  } finally {
    try {
      await browser?.close()
    } finally {
      await scaffold.close()
    }
  }
}, 180_000)
