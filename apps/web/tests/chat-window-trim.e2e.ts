/**
 * Web check of a conversation that stays on screen while many Turns run: the
 * page drops older Turns between two Turns as long as the reader follows the
 * tail, and reads them again when the reader scrolls up.
 */
import { chromium, type Browser } from 'playwright'
import { expect, it, onTestFailed } from 'vitest'
import { createLiveSession } from '@deepseek-ai/dsh-agent-loop-testkit'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import { launchWebScaffold, watchConsole } from './scaffold.ts'
import { newEnglishPage, saveFailureShot } from './support.ts'

const prompt = (turn: number): string => `Trimmed window prompt ${String(turn).padStart(3, '0')}`

it('keeps a bounded number of Turns on the page while the reader follows the tail', async () => {
  const scaffold = await launchWebScaffold()
  let browser: Browser | undefined
  try {
    const { ctx } = scaffold
    const session = await createLiveSession(ctx, { id: SessionId('trimmed-window'), meta: { cwd: scaffold.workspaceCwd } })
    const run = (turn: number): void => {
      ctx.emit('api-session/status', session.id, true)
      session.append('turn/start', { turn })
      session.append('user/message', createUserMessage({
        content: [{ type: 'text', text: prompt(turn) }], source: { kind: 'user' },
      }), { surfaceOp: 'append' })
      session.append('turn/end', { turn, reason: { kind: 'completed' } })
      ctx.emit('api-session/status', session.id, false)
    }
    run(1)
    await ctx.sessions.flush(session)

    browser = await chromium.launch()
    const page = await newEnglishPage(browser)
    const tripwire = watchConsole(page)
    onTestFailed(() => saveFailureShot(page, 'web-e2e-chat-window-trim'))
    await page.goto(scaffold.authenticatedUrl, { waitUntil: 'load' })
    await page.locator('[role="treeitem"]').first().click()
    await page.locator('[role="treeitem"]').nth(1).click()
    // The Session title repeats the first prompt outside the transcript.
    const transcript = page.locator('[data-chat-flow]')
    const prompts = transcript.getByText(/^Trimmed window prompt \d{3}$/u)
    const message = (turn: number) => transcript.getByText(prompt(turn), { exact: true }).first()
    await message(1).waitFor({ timeout: 20_000 })

    for (let turn = 2; turn <= 230; turn++) {
      run(turn)
      if (turn % 10 === 0) await message(turn).waitFor({ timeout: 20_000 })
    }
    await expect.poll(() => prompts.count(), { timeout: 20_000 }).toBeLessThan(200)
    expect(await message(230).isVisible()).toBe(true)
    expect(await message(1).count()).toBe(0)

    await message(230).hover()
    await expect.poll(async () => {
      await page.mouse.wheel(0, -20_000)
      return await message(1).count()
    }, { timeout: 60_000, interval: 250 }).toBe(1)
    expect(tripwire.pageErrors).toEqual([])
  } finally {
    try {
      await browser?.close()
    } finally {
      await scaffold.close()
    }
  }
}, 180_000)
