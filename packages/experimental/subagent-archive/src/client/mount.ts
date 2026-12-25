/** Mounts the Remote contribution, then registers the row control, the panel section, and the failure notice. */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-api-remote-access/client'
import type {} from '@deepseek-ai/dsh-api-session-controller/client'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import type {} from '@deepseek-ai/dsh-client-ui-layout/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-session-panel/client'
import type {} from '@deepseek-ai/dsh-client-ui-subagent/client'
import type {} from '@deepseek-ai/dsh-subagent-archive/remote'
import type { TypertRemoteContribution } from '@deepseek-ai/dsh-typert-protocol'
import type { SubagentArchiveRequest } from '../types.ts'
import { ArchivedSubagentsSection, ArchiveNotice, ArchiveSubagentAction, type ArchiveActions, type Notice } from './controls.tsx'
import { de, en, es, fr, ja, NS, pt, ru, zh, type SubagentArchiveKey } from './locales.ts'

/** Services the browser half reads. */
export const inject = ['remote', 'slots', 'locale', 'sessions']

/**
 * Mount the generated Remote contribution, then the controls that call it.
 * @param ctx - Client root.
 * @param contribution - generated `subagentArchive` Remote definitions.
 * @returns the disposer that withdraws the controls, then the Remote.
 */
export async function mountSubagentArchive(ctx: Context, contribution: TypertRemoteContribution): Promise<() => Promise<void>> {
  const disposeRemote = await ctx.remote.$mount(contribution)
  const ui = ctx.inject(['remote:subagentArchive', ...inject.slice(1)], registerUi)
  try {
    await ui
  } catch (error) {
    await ui.dispose()
    await disposeRemote()
    throw error
  }
  return async () => {
    await ui.dispose()
    await disposeRemote()
  }
}

function registerUi(ctx: Context): void {
  ctx.effect(() => ctx.locale.register(NS, { zh, en, ja, es, fr, de, ru, pt }), 'subagent-archive: dictionaries')
  const t = ctx.locale.bind(NS)
  const notice = createSnapshotStore<Notice | null>(null)
  const report = (key: SubagentArchiveKey): void => { notice.set({ key, serial: (notice.getSnapshot()?.serial ?? 0) + 1 }) }
  const run = async (operation: 'archive' | 'restore', request: SubagentArchiveRequest): Promise<void> => {
    const result = await ctx.remote.subagentArchive[operation](request)
    if (result.ok) return
    ctx.logger.warn(`subagent-archive: ${operation} failed`, result.error)
    report(result.error.code === 'subagentArchive/active' ? 'failed.active' : `failed.${operation}`)
  }
  const actions = (): ArchiveActions => ({
    archive: (request) => { void run('archive', request) },
    restore: (request) => { void run('restore', request) },
  })
  ctx.effect(() => ctx.slots.inject('conversation.session.panel.subagent.actions', () => ctx.slots.register({
    name: 'conversation.session.panel.subagent.actions', id: 'subagent-archive', order: 0, locale: NS, inject: actions,
  }, ArchiveSubagentAction)), 'subagent-archive: row control')
  ctx.effect(() => ctx.slots.inject('conversation.session.panel.section', () => ctx.slots.register({
    name: 'conversation.session.panel.section', id: 'archived-subagents',
    // After every activity section, since the list only matters to restore one.
    order: 900,
    label: () => t('section'), locale: NS, inject: actions,
  }, ArchivedSubagentsSection)), 'subagent-archive: archived list')
  ctx.effect(() => ctx.slots.inject('shell.overlay', () => ctx.slots.register({
    name: 'shell.overlay', id: 'subagent-archive.notice', locale: NS,
    inject: () => ({ hooks: { notice }, dismiss: () => { notice.set(null) } }),
  }, ArchiveNotice)), 'subagent-archive: failure notice')
}
