/**
 * Lets an agent archive and restore subagents below itself. The tools decide
 * which subagents belong to the caller; the archive service owns every rule
 * about the operation itself.
 * @module @deepseek-ai/dsh-subagent-archive/tools
 */

import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { Session, SessionId } from '@deepseek-ai/dsh-session'
import type { SubagentCatalogEntry } from '@deepseek-ai/dsh-subagent'
import { defineTool, ToolContextUnavailableError } from '@deepseek-ai/dsh-tools'
import { SubagentArchiveError } from './error.ts'
import type SubagentArchive from './index.ts'

/** The archive operations the tools use. */
export type ArchiveOperations = Pick<SubagentArchive, 'archivedChildren' | 'archiveChild' | 'restoreChild'>

/** A live Session below the caller, or the caller's own, and the prefix of the names of its children. */
interface Creator {
  readonly session: Session
  /** Full name; `''` for the root, undefined when it or a creator above it has no name. */
  readonly path: string | undefined
}

/** One archived subagent that the caller may restore. */
interface ArchivedAgent {
  readonly creator: Creator
  readonly entry: SubagentCatalogEntry
}

/** Append one name to a creator's full name, as `list_agents` shows it. */
function join(creator: string | undefined, name: string | undefined): string | undefined {
  if (creator === undefined || name === undefined) return undefined
  return creator === '' ? name : `${creator}/${name}`
}

/**
 * Register `archive_agent`, `list_archived_agents`, and `restore_agent`.
 * @param ctx - context carrying the tool registry, the subagent service, and the Session store.
 * @param archive - archive operations over live Sessions.
 */
export function registerArchiveTools(ctx: Context, archive: ArchiveOperations): void {
  /** The caller's full name as a prefix; `rootOf` inside also rejects a caller that is not live. */
  const callerPath = (caller: Agent): string | undefined => {
    const { self } = ctx.subagents.namesOf(caller)
    if (ctx.subagents.rootOf(caller) === caller) return ''
    return self === caller.id ? undefined : self
  }

  /**
   * Find the listed subagents below the caller. The walk follows only the catalogs of the caller and of subagents
   * it reached that way, so each row is proven to have been created under the caller.
   */
  const below = async (caller: Agent, signal: AbortSignal) => {
    const base = callerPath(caller)
    const rows = await ctx.subagents.listDescendants(caller.id, signal)
    const creators = new Map<SessionId, Creator>([[caller.id, { session: caller.session, path: base }]])
    for (const { id, path } of rows) {
      const session = ctx.sessions.get(id)
      if (session !== undefined) creators.set(id, { session, path: join(base, path) })
    }
    return { rows: rows.map(row => ({ ...row, name: join(base, row.path) ?? row.id })), creators }
  }

  const archivedBelow = (creators: ReadonlyMap<SessionId, Creator>): ArchivedAgent[] =>
    [...creators.values()].flatMap(creator => archive.archivedChildren(creator.session).map(entry => ({ creator, entry })))

  const nameOf = ({ creator, entry }: ArchivedAgent): string =>
    join(creator.path, 'name' in entry ? entry.name : undefined) ?? entry.id

  const requireCaller = (agent: Agent | undefined, tool: string): Agent => {
    if (agent !== undefined) return agent
    throw new ToolContextUnavailableError(`${tool} requires a calling agent (exec.agent was undefined)`)
  }

  ctx.tools.register(defineTool({
    name: 'archive_agent',
    host: 'independent',
    description:
      'Archive a subagent whose conversation you no longer need. It and every subagent it created leave list_agents and '
      + 'cannot be messaged, and its name becomes available for a new subagent. Nothing is deleted: restore_agent brings it back. '
      + 'A subagent that is still active, or that created one that is, cannot be archived; wait until it finishes or interrupt it first.',
    parameters: {
      agent: {
        type: 'string',
        required: true,
        description: 'The name of an agent created under you, as shown by list_agents: your direct child or a deeper descendant.',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: { id: { type: 'string', required: true } },
      },
      render: (args, { id }) => [{ type: 'text', text: `archived agent ${args.agent}; restore it with id ${id}` }],
    },
    async execute(args, exec) {
      const caller = requireCaller(exec.agent, 'archive_agent')
      const id = await ctx.subagents.resolveName(caller, args.agent, exec.signal)
      const { rows, creators } = await below(caller, exec.signal)
      const row = rows.find(candidate => candidate.id === id)
      if (row === undefined) {
        if (archivedBelow(creators).some(({ entry }) => entry.id === id)) return { id }
        throw new SubagentArchiveError(
          `agent ${JSON.stringify(args.agent)} was not created by you or your subagents, so you cannot archive it`, 'SUBAGENT_NOT_OWNED',
        )
      }
      const creator = creators.get(row.parentId)
      if (creator === undefined) {
        const name = rows.find(candidate => candidate.id === row.parentId)?.name ?? row.parentId
        throw new SubagentArchiveError(
          `only an active agent's subagents can be archived, and ${name}, which created ${row.name}, is inactive; `
          + `archive ${name} as a whole, or ask it with send_message to archive ${row.name}`,
          'SUBAGENT_CREATOR_INACTIVE',
        )
      }
      await archive.archiveChild(creator.session, id, exec.signal)
      return { id }
    },
  }))

  ctx.tools.register(defineTool({
    name: 'list_archived_agents',
    host: 'independent',
    description:
      'List the archived subagents you can restore: those created by you and by active subagents under you. '
      + 'Rows carry the id that restore_agent takes, the name the subagent had, and its description.',
    parameters: {},
    // The listing reads catalogs and changes nothing.
    isConcurrencySafe: () => true,
    output: {
      schema: {
        type: 'array',
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            id: { type: 'string', required: true },
            name: { type: 'string', required: true },
            description: { type: 'string' },
          },
        },
      },
      render: (_args, agents) => [{
        type: 'text',
        text: agents.length === 0
          ? 'No archived agents.'
          : agents.map(({ id, name, description }) => `${id} — ${name}${description === undefined ? '' : ` — ${description}`}`).join('\n'),
      }],
    },
    async execute(_args, exec) {
      const { creators } = await below(requireCaller(exec.agent, 'list_archived_agents'), exec.signal)
      return archivedBelow(creators).map(agent => ({
        id: agent.entry.id, name: nameOf(agent), ...agent.entry.label ? { description: agent.entry.label } : {},
      }))
    },
  }))

  ctx.tools.register(defineTool({
    name: 'restore_agent',
    host: 'independent',
    description:
      'Bring an archived subagent back with its conversation, so that list_agents shows it and send_message can continue it. '
      + 'If another subagent uses its name now, it returns under a numbered name. Returns the name to address it by.',
    parameters: {
      id: { type: 'string', required: true, description: 'The id shown by list_archived_agents or returned by archive_agent.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: { name: { type: 'string', required: true } },
      },
      render: (args, { name }) => [{ type: 'text', text: `restored agent ${args.id} as ${name}` }],
    },
    async execute(args, exec) {
      const caller = requireCaller(exec.agent, 'restore_agent')
      const { creators } = await below(caller, exec.signal)
      const agent = archivedBelow(creators).find(({ entry }) => entry.id === args.id)
      if (agent !== undefined) {
        exec.signal.throwIfAborted()
        await archive.restoreChild(agent.creator.session, agent.entry.id)
      }
      const restored = (await below(caller, exec.signal)).rows.find(row => row.id === args.id)
      if (restored !== undefined) return { name: restored.name }
      throw new SubagentArchiveError(
        `no archived subagent of yours has the id ${JSON.stringify(args.id)}; use list_archived_agents to see the ids`, 'SUBAGENT_NOT_OWNED',
      )
    },
  }))
}
