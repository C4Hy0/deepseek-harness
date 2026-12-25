/**
 * Web check of the optional sparse Session bundle: the plugin manager switches
 * it on and off in a running Host while an Agent is resident, the Agent keeps
 * running, its Session releases the history outside its context, the stored log
 * stays byte-identical, and the browser still pages back to the first message.
 */
import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium, type Browser } from 'playwright'
import { expect, it, onTestFailed, vi } from 'vitest'
import { SESSION_FORMAT_VERSION } from '@deepseek-ai/dsh-session'
import type { SessionEvent, SessionId } from '@deepseek-ai/dsh-session'
import { isOffloaded } from '../../../packages/experimental/sparse-session/src/cold-payloads.ts'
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

const offloaded = (events: readonly SessionEvent[]): number => events.filter(isOffloaded).length

it('switches on and off in a running Host without disturbing an Agent, its stored log, or its visible history', async () => {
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
    expect(offloaded(await agent.session.readEvents())).toBe(0)

    expect(await ctx.pluginManager.setBundleEnabled(BUNDLE, true)).toMatchObject({ application: 'applied', enabled: true })
    expect(ctx.agents.get(sessionId)).toBe(agent)
    await vi.waitFor(async () => { expect(offloaded(await agent.session.readEvents())).toBeGreaterThan(50) }, { timeout: 20_000 })
    const surface = new Set(agent.session.surface.nodes)
    expect((await agent.session.readEvents()).filter(event => surface.has(event.seq)).some(isOffloaded)).toBe(false)

    browser = await chromium.launch()
    const page = await newEnglishPage(browser)
    const tripwire = watchConsole(page)
    onTestFailed(() => saveFailureShot(page, 'web-e2e-sparse-session'))
    await page.goto(scaffold.authenticatedUrl, { waitUntil: 'load' })
    await page.locator('[role="treeitem"]').first().click()
    await page.locator('[role="treeitem"]').nth(1).click()
    await page.getByText(prompt(TURNS).slice(0, 24)).first().waitFor({ timeout: 20_000 })
    // Older pages load as the reader approaches the start of the loaded history.
    await page.getByText(prompt(TURNS).slice(0, 24)).first().hover()
    const first = page.getByText(prompt(1).slice(0, 24)).first()
    await expect.poll(async () => {
      await page.mouse.wheel(0, -20_000)
      return await first.count()
    }, { timeout: 60_000, interval: 250 }).toBeGreaterThan(0)
    expect(tripwire.pageErrors).toEqual([])

    expect(await ctx.pluginManager.setBundleEnabled(BUNDLE, false)).toMatchObject({ application: 'applied', enabled: false })
    expect(ctx.agents.get(sessionId)).toBe(agent)
    expect(await agent.session.readEvents()).toEqual(original)
    expect(await storedLog(scaffold.persistenceRoot, sessionId)).toEqual(stored)
  } finally {
    try {
      await browser?.close()
    } finally {
      await scaffold.close()
    }
  }
}, 240_000)
