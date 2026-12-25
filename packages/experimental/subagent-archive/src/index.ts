/**
 * Archives subagents: an archived one leaves every listing of its parent and
 * frees its name for a new sibling. Archiving only appends records to the
 * parent's log, which stays readable without this plugin.
 * @module @deepseek-ai/dsh-subagent-archive
 */

import { Service, type Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-api-session-controller'
import type { Session, SessionId } from '@deepseek-ai/dsh-session'
import type { ProjectionHandle } from '@deepseek-ai/dsh-session-projection'
import { appendPluginRecord } from '@deepseek-ai/dsh-session-store'
import type { SubagentCatalogEntry, SubagentErrorCode } from '@deepseek-ai/dsh-subagent'
import { Remote, RemoteError, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import { subagentArchiveProjection } from './projection.ts'
import type { SubagentArchiveState } from './projection.ts'
import type { SubagentArchiveRequest } from './types.ts'

export type * from './types.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Archiving of subagents; its methods are the `subagentArchive` Remote namespace. */
    subagentArchive: SubagentArchive
  }
}

/** Host half of subagent archiving. */
export default class SubagentArchive extends TypertRemoteService {
  static inject = ['sessions', 'sessionProjections', 'sessionController', 'subagents']

  private presentation: ProjectionHandle<SubagentArchiveState> | undefined

  /** @param ctx - Host context. */
  constructor(ctx: Context) {
    super(ctx, 'subagentArchive')
  }

  protected async [Service.init](): Promise<void> {
    this.presentation = await this.ctx.sessionProjections.register(subagentArchiveProjection)
    this.ctx.subagents.recordNamesWith((parent, childId, name) => {
      appendPluginRecord(parent, 'plugin:subagent-archive/named', { childId, name })
    })
  }

  /**
   * Remove an inactive subagent, and with it the subagents it created, from its parent's listings. Archiving an
   * archived subagent changes nothing.
   * @param request - the subagent and the Session whose catalog holds it.
   * @throws {RemoteError} `subagentArchive/not-found`, `subagentArchive/active`, or the failure to open the parent.
   */
  @Remote({ name: 'archive', resources: { session: request => request.parentSessionId } })
  async archive(request: SubagentArchiveRequest): Promise<void> {
    const { childSessionId: childId } = request
    const { parent, archived } = await this.locate(request)
    if (archived) return
    try {
      await this.ctx.subagents.whileInactive(childId, () => {
        appendPluginRecord(parent, 'plugin:subagent-archive/archived', { childId })
      })
    } catch (error: unknown) {
      if (!(error instanceof Error) || (error as { code?: SubagentErrorCode }).code !== 'SUBAGENT_ACTIVE') throw error
      throw new RemoteError('subagentArchive/active', error.message, { childSessionId: childId }, { cause: error })
    }
    await this.ctx.sessions.flush(parent)
  }

  /**
   * List an archived subagent again, under a numbered name when a sibling took its name meanwhile. Restoring a
   * listed subagent changes nothing.
   * @param request - the subagent and the Session whose catalog holds it.
   * @throws {RemoteError} `subagentArchive/not-found`, or the failure to open the parent.
   */
  @Remote({ name: 'restore', resources: { session: request => request.parentSessionId } })
  async restore(request: SubagentArchiveRequest): Promise<void> {
    const { childSessionId: childId } = request
    const { parent, archived, shownName } = await this.locate(request)
    if (!archived) return
    const name = this.ctx.subagents.restoredName(parent, childId)
    appendPluginRecord(parent, 'plugin:subagent-archive/restored', {
      childId, ...name === undefined || name === shownName ? {} : { name },
    })
    await this.ctx.sessions.flush(parent)
  }

  /** Open the parent when it is not live, and read the subagent's current state from it. */
  private async locate({ parentSessionId, childSessionId }: SubagentArchiveRequest): Promise<{
    readonly parent: Session
    readonly archived: boolean
    readonly shownName: string | undefined
  }> {
    const parent = this.ctx.sessions.get(parentSessionId) ?? await this.resume(parentSessionId)
    const entry = this.ctx.sessionProjections.getProjections(parent, ['subagentCatalog']).values.subagentCatalog
      ?.find(({ id }) => id === childSessionId)
    const presentation = this.presentation?.stateOf(parent)
    if (entry === undefined || presentation === undefined) {
      throw new RemoteError(
        'subagentArchive/not-found', `session "${parentSessionId}" created no subagent "${childSessionId}"`, { childSessionId },
      )
    }
    return {
      parent,
      archived: presentation.archived.includes(childSessionId),
      shownName: presentation.names[childSessionId] ?? storedName(entry),
    }
  }

  private async resume(sessionId: SessionId): Promise<Session> {
    const resolved = await this.ctx.sessionController.resolveAgent(sessionId)
    if ('error' in resolved) throw resolved.error
    return resolved.agent.session
  }
}

function storedName(entry: SubagentCatalogEntry): string | undefined {
  return 'name' in entry ? entry.name : undefined
}
