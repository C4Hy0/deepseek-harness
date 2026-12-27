/**
 * Archives subagents: an archived one leaves every listing of its parent and
 * frees its name for a new sibling. Archiving only appends records to the
 * parent's log, which stays readable without this plugin.
 * @module @deepseek-ai/dsh-subagent-archive
 */

import { Service, type Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-api-session-controller'
import type { Session, SessionHeader, SessionId } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-session-persistence'
import type { ProjectionHandle } from '@deepseek-ai/dsh-session-projection'
import type {} from '@deepseek-ai/dsh-session-query'
import { appendPluginRecord } from '@deepseek-ai/dsh-session-store'
import type {
  SubagentCatalogEntry, SubagentCatalogPresentation, SubagentErrorCode,
} from '@deepseek-ai/dsh-subagent'
import { Remote, RemoteError, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import { SubagentArchiveError } from './error.ts'
import { subagentArchiveProjection } from './projection.ts'
import type { SubagentArchiveState } from './projection.ts'
import { registerArchiveTools } from './tools.ts'
import type { SubagentArchiveRequest } from './types.ts'

export { SubagentArchiveError, type SubagentArchiveErrorCode } from './error.ts'
export type * from './types.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Archiving of subagents; its Remote methods are the `subagentArchive` namespace. */
    subagentArchive: SubagentArchive
  }
}

/** Host half of subagent archiving. */
export default class SubagentArchive extends TypertRemoteService {
  static inject = ['sessions', 'sessionProjections', 'sessionController', 'subagents']

  private static readonly PRESENTATION_KEYS = ['subagentCatalogPresentation'] as const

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
    this.ctx.inject(['tools'], (inner: Context) => { registerArchiveTools(inner, this) })
  }

  /**
   * Remove an inactive subagent, and with it the subagents it created, from its parent's listings. Archiving an
   * archived subagent changes nothing.
   * @param request - the subagent and the Session whose catalog holds it; a stored Session is opened first.
   * @throws {RemoteError} `subagentArchive/not-found`, `subagentArchive/active`, or the failure to open the parent.
   */
  @Remote({ name: 'archive', resources: { session: request => request.parentSessionId } })
  async archive(request: SubagentArchiveRequest): Promise<void> {
    const parent = await this.open(request.parentSessionId)
    await this.archiveChild(parent, request.childSessionId).catch((error: unknown) => remoteFailure(error, request))
  }

  /**
   * List an archived subagent again, under a numbered name when a sibling took its name meanwhile. Restoring a
   * listed subagent changes nothing.
   * @param request - the subagent and the Session whose catalog holds it; a stored Session is opened first.
   * @throws {RemoteError} `subagentArchive/not-found`, or the failure to open the parent.
   */
  @Remote({ name: 'restore', resources: { session: request => request.parentSessionId } })
  async restore(request: SubagentArchiveRequest): Promise<void> {
    const parent = await this.open(request.parentSessionId)
    await this.restoreChild(parent, request.childSessionId).catch((error: unknown) => remoteFailure(error, request))
  }

  /**
   * List the archived subagents of one live Session. Host callers authorize access to the Session themselves.
   * @param parent - live Session whose catalog holds the subagents.
   * @returns catalog entries in creation order, under the names they were last shown under.
   */
  archivedChildren(parent: Session): readonly SubagentCatalogEntry[] {
    const { archived, names } = this.stateOf(parent)
    return this.catalogOf(parent).filter(({ id }) => archived.includes(id)).map((entry) => {
      const name = names[entry.id]
      return name === undefined || !('name' in entry) ? entry : { ...entry, name }
    })
  }

  /**
   * Report whether a subagent is archived, including through an archived creator. The check reads each creator's state
   * from the live Session, the projection cache, or a read-only observation of its log, without opening an Agent. It
   * starts at the topmost creator, so it never reads the log of an archived subagent. A Session that is not a
   * subagent, or whose state cannot be read, is reported as not archived.
   * @param subagentId - Session to check.
   * @param signal - cancellation for stored reads.
   * @returns whether the subagent, or one of its creators, is archived.
   */
  async isArchivedSubagent(subagentId: SessionId, signal?: AbortSignal): Promise<boolean> {
    try {
      signal?.throwIfAborted()
      const links: { creator: SessionHeader; childId: SessionId }[] = []
      let header = await this.headerOf(subagentId, signal)
      const visited = new Set<SessionId>()
      while (header?.origin === 'subagent' && header.parentSession !== undefined && !visited.has(header.id)) {
        visited.add(header.id)
        const creator = await this.headerOf(header.parentSession, signal)
        if (creator !== undefined) links.push({ creator, childId: header.id })
        header = creator
      }
      for (const { creator, childId } of links.reverse()) {
        if ((await this.presentationOf(creator, signal))?.archived.includes(childId) === true) return true
      }
      return false
    } catch (error: unknown) {
      if (signal?.aborted) throw error
      return false
    }
  }

  /**
   * Archive a subagent of one live Session, as {@link archive} does. Host callers authorize access to the Session
   * themselves.
   * @param parent - live Session whose catalog holds the subagent.
   * @param childId - subagent to archive.
   * @param signal - cancellation before the record is written.
   * @throws {SubagentArchiveError} `SUBAGENT_NOT_FOUND`, `SUBAGENT_ACTIVE`, or `SUBAGENT_CREATOR_INACTIVE`.
   */
  async archiveChild(parent: Session, childId: SessionId, signal?: AbortSignal): Promise<void> {
    this.requireChild(parent, childId)
    try {
      await this.ctx.subagents.whileInactive(childId, () => {
        // Waiting for the subagent's lock may outlive the parent, the caller, or another archive operation.
        signal?.throwIfAborted()
        this.requireLive(parent)
        if (this.stateOf(parent).archived.includes(childId)) return
        appendPluginRecord(parent, 'plugin:subagent-archive/archived', { childId })
      })
    } catch (error: unknown) {
      if (!(error instanceof Error) || (error as { code?: SubagentErrorCode }).code !== 'SUBAGENT_ACTIVE') throw error
      throw new SubagentArchiveError(error.message, 'SUBAGENT_ACTIVE', { cause: error })
    }
    await this.ctx.sessions.flush(parent)
  }

  /**
   * Restore a subagent of one live Session, as {@link restore} does. Host callers authorize access to the Session
   * themselves.
   * @param parent - live Session whose catalog holds the subagent.
   * @param childId - subagent to list again.
   * @throws {SubagentArchiveError} `SUBAGENT_NOT_FOUND` or `SUBAGENT_CREATOR_INACTIVE`.
   */
  async restoreChild(parent: Session, childId: SessionId): Promise<void> {
    const entry = this.requireChild(parent, childId)
    this.requireLive(parent)
    const { archived, names } = this.stateOf(parent)
    if (!archived.includes(childId)) return
    const name = this.ctx.subagents.restoredName(parent, childId)
    const shownName = names[childId] ?? ('name' in entry ? entry.name : undefined)
    appendPluginRecord(parent, 'plugin:subagent-archive/restored', {
      childId, ...name === undefined || name === shownName ? {} : { name },
    })
    await this.ctx.sessions.flush(parent)
  }

  private catalogOf(parent: Session): readonly SubagentCatalogEntry[] {
    return this.ctx.sessionProjections.getProjections(parent, ['subagentCatalog']).values.subagentCatalog ?? []
  }

  private stateOf(parent: Session): Pick<SubagentArchiveState, 'archived' | 'names'> {
    return this.presentation?.stateOf(parent) ?? { archived: [], names: {} }
  }

  private async headerOf(sessionId: SessionId, signal: AbortSignal | undefined): Promise<SessionHeader | undefined> {
    const live = this.ctx.sessions.get(sessionId)
    if (live !== undefined) return live.header
    return (await this.ctx.get('sessionPersistence')?.stat(sessionId, signal === undefined ? {} : { signal }))?.header
  }

  private async presentationOf(
    header: SessionHeader, signal: AbortSignal | undefined,
  ): Promise<SubagentCatalogPresentation | undefined> {
    const live = this.ctx.sessions.get(header.id)
    if (live !== undefined) {
      return this.ctx.sessionProjections.getProjections(live, SubagentArchive.PRESENTATION_KEYS)
        .values.subagentCatalogPresentation
    }
    const cached = this.ctx.sessionProjections.getProjectionsFromCache(header, SubagentArchive.PRESENTATION_KEYS)
    if (cached?.values.subagentCatalogPresentation !== undefined) return cached.values.subagentCatalogPresentation
    const query = this.ctx.get('sessionQuery')
    if (query === undefined) return undefined
    using observation = await query.observeSession(header.id, {
      projectionMode: 'all',
      ...signal === undefined ? {} : { signal },
    })
    return observation.projections?.values.subagentCatalogPresentation
  }

  private requireChild(parent: Session, childId: SessionId): SubagentCatalogEntry {
    const entry = this.catalogOf(parent).find(({ id }) => id === childId)
    if (entry !== undefined) return entry
    throw new SubagentArchiveError(`session "${parent.id}" created no subagent "${childId}"`, 'SUBAGENT_NOT_FOUND')
  }

  private requireLive(parent: Session): void {
    if (this.ctx.sessions.get(parent.id) === parent) return
    throw new SubagentArchiveError(`session "${parent.id}" closed before the change was recorded`, 'SUBAGENT_CREATOR_INACTIVE')
  }

  private async open(sessionId: SessionId): Promise<Session> {
    const live = this.ctx.sessions.get(sessionId)
    if (live !== undefined) return live
    const resolved = await this.ctx.sessionController.resolveAgent(sessionId)
    if ('error' in resolved) throw resolved.error
    return resolved.agent.session
  }
}

/** Translate an expected failure for the browser; any other error passes unchanged. */
function remoteFailure(error: unknown, { childSessionId }: SubagentArchiveRequest): never {
  if (error instanceof SubagentArchiveError) {
    if (error.code === 'SUBAGENT_NOT_FOUND') {
      throw new RemoteError('subagentArchive/not-found', error.message, { childSessionId }, { cause: error })
    }
    if (error.code === 'SUBAGENT_ACTIVE') {
      throw new RemoteError('subagentArchive/active', error.message, { childSessionId }, { cause: error })
    }
  }
  throw error
}
