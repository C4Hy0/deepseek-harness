/** Archive control of a subagent row, the panel section that restores archived subagents, and the failure notice. */
import { useMemo, type ReactNode } from 'react'
import type { SessionListState } from '@deepseek-ai/dsh-api-session-controller/client'
import type { ObservableSnapshot } from '@deepseek-ai/dsh-client-store'
import {
  IconAgentsOutlineRegular, IconArchiveOutlineRegular, IconUnarchiveOutlineRegular, Toast, Tooltip,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import type {} from '@deepseek-ai/dsh-client-ui-session-panel/client'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import type {} from '@deepseek-ai/dsh-client-ui-subagent/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { SubagentArchiveRequest } from '../types.ts'
import type { NS, SubagentArchiveKey } from './locales.ts'
import css from './controls.module.css'

/** Operations of the controls; a failure shows as a notice. */
export type ArchiveActions = {
  readonly archive: (request: SubagentArchiveRequest) => void
  readonly restore: (request: SubagentArchiveRequest) => void
}

/** One failure notice; `serial` distinguishes repeats of the same text. */
export interface Notice {
  readonly key: SubagentArchiveKey
  readonly serial: number
}

/** Full props of the row control. */
export type ArchiveSubagentActionProps =
  PropsRuntime<'conversation.session.panel.subagent.actions'> & InjectFace<ArchiveActions> & PropsLocale<typeof NS>

/**
 * Offer to archive an inactive subagent.
 * @param props - the row's subagent, the archive operation, and copy.
 * @returns the control, or null while the subagent works or the Peer may not archive it.
 */
export function ArchiveSubagentAction({
  parentSessionId, childSessionId, label, running, archive, useSessionAccess, t,
}: ArchiveSubagentActionProps): ReactNode {
  const allowed = useSessionAccess(parentSessionId, 'subagentArchive/archive')
  if (running || !allowed) return null
  return (
    <Tooltip label={t('archive')} delayMs={500} side="bottom" align="end" portal>
      <button type="button" aria-label={t('archive.aria', { label })} onClick={() => { archive({ parentSessionId, childSessionId }) }}>
        <IconArchiveOutlineRegular size={14} />
      </button>
    </Tooltip>
  )
}

interface ArchivedSubagent extends SubagentArchiveRequest {
  readonly label: string
}

/**
 * Collect the archived subagents of a Session and of the subagents it lists.
 * @param state - Session list holding the catalogs the Client has read.
 * @param sessionId - Session the panel shows.
 * @returns archived subagents, each parent's before those of its children.
 */
export function archivedSubagents(state: Pick<SessionListState, 'projectionsBySession' | 'byId'>, sessionId: SessionId): ArchivedSubagent[] {
  const found: ArchivedSubagent[] = []
  const visited = new Set<SessionId>()
  const parents = [sessionId]
  for (const parentSessionId of parents) {
    if (visited.has(parentSessionId)) continue
    visited.add(parentSessionId)
    const { subagentCatalog = [], subagentCatalogPresentation: presentation } = state.projectionsBySession[parentSessionId]?.values ?? {}
    for (const entry of subagentCatalog) {
      if (presentation?.archived.includes(entry.id) !== true) {
        parents.push(entry.id)
        continue
      }
      const name = presentation.names[entry.id] ?? ('name' in entry ? entry.name : undefined)
      found.push({ parentSessionId, childSessionId: entry.id, label: entry.label || state.byId[entry.id]?.title || name || entry.id })
    }
  }
  return found
}

/** Full props of the panel section. */
export type ArchivedSubagentsSectionProps =
  PropsRuntime<'conversation.session.panel.section'> & InjectFace<ArchiveActions> & PropsLocale<typeof NS>

/**
 * List archived subagents with a control that restores each.
 * @param props - the Session, the Session list, the restore operation, and copy.
 * @returns the rows, or null without archived subagents, which hides the section.
 */
export function ArchivedSubagentsSection({
  sessionId, useSessions, useSessionAccess, restore, t,
}: ArchivedSubagentsSectionProps): ReactNode {
  const allowed = useSessionAccess(sessionId, 'subagentArchive/restore')
  const projectionsBySession = useSessions(state => state.projectionsBySession)
  const byId = useSessions(state => state.byId)
  const archived = useMemo(() => archivedSubagents({ projectionsBySession, byId }, sessionId), [projectionsBySession, byId, sessionId])
  if (archived.length === 0) return null
  return archived.map(({ parentSessionId, childSessionId, label }) => (
    <div key={childSessionId} data-session-panel-row="" data-archived-subagent={childSessionId}>
      <span data-row-part="body">
        <span data-row-part="icon" aria-hidden="true"><IconAgentsOutlineRegular size={16} /></span>
        <span data-row-part="content">{label}</span>
      </span>
      {allowed && (
        <span data-row-part="trailing">
          <Tooltip label={t('restore')} delayMs={500} side="bottom" align="end" portal>
            <button
              type="button"
              className={css.restore}
              aria-label={t('restore.aria', { label })}
              onClick={() => { restore({ parentSessionId, childSessionId }) }}
            >
              <IconUnarchiveOutlineRegular size={14} />
            </button>
          </Tooltip>
        </span>
      )}
    </div>
  ))
}

/** Business face of the failure notice. */
export type ArchiveNoticeInjected = {
  readonly hooks: { readonly notice: ObservableSnapshot<Notice | null> }
  readonly dismiss: () => void
}

/**
 * Show why an operation changed nothing.
 * @param props - the pending notice, its dismissal, and copy.
 * @returns the toast, or null without a notice.
 */
export function ArchiveNotice({
  useNotice, dismiss, t,
}: PropsRuntime<'shell.overlay'> & InjectFace<ArchiveNoticeInjected> & PropsLocale<typeof NS>): ReactNode {
  const notice = useNotice(value => value)
  if (notice === null) return null
  return <Toast key={notice.serial} text={t(notice.key)} onDone={dismiss} />
}
