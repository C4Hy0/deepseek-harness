/**
 * Web check of the optional subagent archive bundle: archiving a subagent from
 * its Session panel row removes the row and lists it under archived subagents,
 * where restoring brings the row back, also after a reload. The agent of the
 * Session has the archive tools exactly while the bundle is on.
 */
import { fileURLToPath } from 'node:url'
import { chromium, type Browser } from 'playwright'
import { expect, it, onTestFailed } from 'vitest'
import { SESSION_FORMAT_VERSION } from '@deepseek-ai/dsh-session'
import { launchWebScaffold, seedSession, watchConsole } from './scaffold.ts'
import { newEnglishPage, saveFailureShot, showSessionPanel } from './support.ts'

const BUNDLE = '@deepseek-ai/dsh-subagent-archive'
const BUNDLE_DIR = fileURLToPath(new URL('../../../packages/experimental/subagent-archive', import.meta.url))

/** A Session with two external subagents, whose rows need no child Session. */
function parentLog(): string {
  const child = (name: string) => ({
    type: 'subagent/catalog',
    data: { version: 3, childId: `external-${name}`, childCreatedAt: 0, mode: 'external', label: `Task of ${name}`, name },
  })
  return [
    { version: SESSION_FORMAT_VERSION, isSeeded: false, createdAt: 0, cwd: '{{cwd}}', delegationDepth: 0, type: 'session', id: '{{session:1}}' },
    { type: 'turn/start', data: { turn: 1 } },
    {
      type: 'user/message', surfaceOp: 'append',
      data: { content: [{ type: 'text', text: 'Start two subagents' }], source: { kind: 'user' }, role: 'user', id: '{{message:1}}' },
    },
    child('worker'), child('reviewer'),
    { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
  ].map(line => JSON.stringify(line)).join('\n') + '\n'
}

it('archives a subagent from its row and restores it from the archived list', async () => {
  const scaffold = await launchWebScaffold({ profile: { packages: [{ dir: BUNDLE_DIR, enabled: true }] } })
  let browser: Browser | undefined
  try {
    const sessionId = await seedSession(scaffold, parentLog(), 'subagent-archive')
    browser = await chromium.launch()
    const page = await newEnglishPage(browser)
    const tripwire = watchConsole(page)
    onTestFailed(() => saveFailureShot(page, 'web-e2e-subagent-archive'))
    const open = async (): Promise<void> => {
      await page.goto(scaffold.authenticatedUrl, { waitUntil: 'load' })
      const items = page.locator('[role="treeitem"]')
      await items.first().waitFor()
      if (await page.getByText('Start two subagents').count() === 0) {
        if (await items.count() < 2) await items.first().click()
        await items.nth(1).click()
      }
      await page.getByText('Start two subagents').first().waitFor({ timeout: 20_000 })
      await showSessionPanel(page)
    }
    await open()
    const row = page.locator('[data-activity-row="external-worker"]')
    const archived = page.locator('[data-archived-subagent="external-worker"]')
    await row.waitFor({ timeout: 20_000 })
    expect(await archived.count()).toBe(0)

    await row.hover()
    await page.getByRole('button', { name: 'Archive subagent Task of worker' }).click()
    await archived.waitFor({ timeout: 20_000 })
    await expect.poll(() => row.count()).toBe(0)
    expect(await page.locator('[data-activity-row="external-reviewer"]').count()).toBe(1)
    if (process.env.DSH_ARCHIVE_SHOT !== undefined) await page.screenshot({ path: process.env.DSH_ARCHIVE_SHOT })

    await open()
    await archived.waitFor({ timeout: 20_000 })
    expect(await row.count()).toBe(0)
    await page.getByRole('button', { name: 'Restore subagent Task of worker' }).click()
    await row.waitFor({ timeout: 20_000 })
    await expect.poll(() => archived.count()).toBe(0)
    expect(tripwire.pageErrors).toEqual([])

    const { ctx } = scaffold
    const resolved = await ctx.sessionController.resolveAgent(sessionId)
    if ('error' in resolved) throw resolved.error
    const tools = () => ctx.tools.getAll(resolved.agent).map(tool => tool.name).filter(name => /archive|restore_agent/u.test(name)).sort()
    expect(tools()).toEqual(['archive_agent', 'list_archived_agents', 'restore_agent'])
    expect(await ctx.pluginManager.setBundleEnabled(BUNDLE, false)).toMatchObject({ application: 'applied', enabled: false })
    expect(tools()).toEqual([])
  } finally {
    try {
      await browser?.close()
    } finally {
      await scaffold.close()
    }
  }
}, 180_000)
