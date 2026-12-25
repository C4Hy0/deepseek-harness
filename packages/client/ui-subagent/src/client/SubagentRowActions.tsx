/** Row-end controls of a subagent row in the Session panel: those of other plugins, then opening it in the right Sidebar. */
import type { SessionListState } from '@deepseek-ai/dsh-api-session-controller/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { SubagentAddress } from '@deepseek-ai/dsh-subagent/client'
import { IconChevronRightOutlineRegular, Tooltip } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { InjectFace, PropsLocale, PropsRenderSlots, PropsRuntime, TranslateNS } from '@deepseek-ai/dsh-client-ui-slots/client'
import type {} from '@deepseek-ai/dsh-client-ui-session-panel/client'
import { describeCatalogEntry, listedEntries } from './SubagentCatalog.tsx'
import type { NS } from './locales.ts'

/** Owner props passed to `conversation.session.panel.subagent.actions` entries. */
export interface SubagentRowActionOwnerProps {
  /** Session whose catalog lists the subagent. */
  readonly parentSessionId: SessionId
  readonly childSessionId: SessionId
  /** The row's name for the subagent. */
  readonly label: string
  /** Whether the subagent is working. */
  readonly running: boolean
}

declare module '@deepseek-ai/dsh-client-ui-slots/client' {
  interface SlotMap {
    /** Further 14px controls of one subagent row in the Session panel, before the built-in one; external tasks included. */
    'conversation.session.panel.subagent.actions': {
      kind: 'list'
      scope: 'session'
      inline: true
      owner: SubagentRowActionOwnerProps
    }
  }
}

/** Business face of the subagent row's controls. */
export type SubagentRowActionsInjected = {
  /**
   * Open a subagent's Conversation in the right Sidebar, in its own pane while there is room.
   * @param address - the subagent to open.
   */
  readonly openChildAside: (address: SubagentAddress) => void
}

/** Full props of the subagent row's controls. */
export type SubagentRowActionsProps =
  PropsRuntime<'conversation.session.panel.activity.item.actions'>
  & PropsRenderSlots<'conversation.session.panel.subagent.actions'>
  & InjectFace<SubagentRowActionsInjected>
  & PropsLocale<typeof NS>

/** The subagent of a row, and the row's name for it. */
interface RowTarget {
  readonly address: Omit<SubagentAddress, 'mode'> & { readonly mode: SubagentAddress['mode'] | 'external' }
  readonly label: string
}

/**
 * Find the held catalog that lists a row's subagent, as the breadcrumb finds a
 * subagent's parent. The panel lists only subagents it reached through these
 * catalogs, so the catalog that lists one is its parent's.
 */
function rowTarget(state: SessionListState, itemId: string, t: TranslateNS<typeof NS>): RowTarget | undefined {
  for (const [parentId, snapshot] of Object.entries(state.projectionsBySession)) {
    const entry = listedEntries(snapshot.values)?.find(candidate => candidate.id === itemId)
    if (entry === undefined) continue
    return {
      address: { parentSessionId: parentId as SessionId, childSessionId: entry.id, mode: entry.mode },
      label: describeCatalogEntry(entry, state.byId[entry.id], t).primaryLabel,
    }
  }
  return undefined
}

function sameTarget(left: RowTarget | undefined, right: RowTarget | undefined): boolean {
  if (left === undefined || right === undefined) return left === right
  return left.label === right.label
    && left.address.parentSessionId === right.address.parentSessionId
    && left.address.childSessionId === right.address.childSessionId
    && left.address.mode === right.address.mode
}

/**
 * Render the controls other plugins add to a subagent row, and offer to open
 * the subagent's Session in the right Sidebar, which closes the panel's
 * overlay. An external task's row has no Session to open.
 * @param props - the row's item id and status, the Session list, the open callback, the child slot, and copy.
 * @returns the controls, or null for a row whose subagent no held catalog lists.
 */
export function SubagentRowActions({
  itemId, status, dismissOverlay, useSessions, openChildAside, renderSlot, t,
}: SubagentRowActionsProps) {
  const target = useSessions(state => rowTarget(state, itemId, t), sameTarget)
  if (target === undefined) return null
  const { label, address: { mode, parentSessionId, childSessionId } } = target
  return (
    <>
      {renderSlot('conversation.session.panel.subagent.actions', {
        parentSessionId, childSessionId, label, running: status === 'running',
      })}
      {mode !== 'external' && (
        <Tooltip label={t('open.sidebar')} delayMs={500} side="bottom" align="end" portal>
          <button
            type="button"
            aria-label={t('open.sidebar.aria', { label })}
            data-subagent-open-aside=""
            onClick={() => {
              openChildAside({ parentSessionId, childSessionId, mode })
              dismissOverlay()
            }}
          >
            <IconChevronRightOutlineRegular size={14} />
          </button>
        </Tooltip>
      )}
    </>
  )
}
