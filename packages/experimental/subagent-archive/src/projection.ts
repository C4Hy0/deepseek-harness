/** Folds a parent's archive records into the presentation of its subagent catalog. */
import { pluginRecordOf } from '@deepseek-ai/dsh-session-store'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { SessionEvent, SessionHeader, SessionId, SessionLogOffset } from '@deepseek-ai/dsh-session'
import type { ProjectionDefinition } from '@deepseek-ai/dsh-session-projection'
import { z } from 'zod'

const childIdSchema = z.string().min(1).transform(value => brandString<SessionId>(value))
const nameSchema = z.string().min(1)
const records = z.discriminatedUnion('type', [
  z.object({ type: z.literal('plugin:subagent-archive/archived'), data: z.object({ childId: childIdSchema }) }),
  z.object({ type: z.literal('plugin:subagent-archive/restored'), data: z.object({ childId: childIdSchema, name: nameSchema.exactOptional() }) }),
  z.object({ type: z.literal('plugin:subagent-archive/named'), data: z.object({ childId: childIdSchema, name: nameSchema }) }),
])

const viewSchema = z.object({ archived: z.array(childIdSchema), names: z.record(z.string(), nameSchema) })
const stateSchema = viewSchema.extend({ inheritedEventCount: z.number().int().nonnegative() })

/** Archived subagents and shown names from a Session's own records; a fork owns no subagents and ignores inherited ones. */
export type SubagentArchiveState = z.output<typeof stateSchema>

/** Projection of {@link SubagentArchiveState}; a malformed or unknown record changes nothing. */
export const subagentArchiveProjection = {
  key: 'subagentCatalogPresentation',
  stateVersion: 1,
  stateSchema,
  init: (_header: SessionHeader, inheritedEventCount: SessionLogOffset): SubagentArchiveState =>
    ({ archived: [], names: {}, inheritedEventCount }),
  apply: (state: SubagentArchiveState, event: SessionEvent): SubagentArchiveState => {
    if (event.seq < state.inheritedEventCount) return state
    const record = records.safeParse(pluginRecordOf(event))
    if (!record.success) return state
    const { type, data: { childId, ...rest } } = record.data
    const { name }: { name?: string } = rest
    const names = name === undefined ? state.names : { ...state.names, [childId]: name }
    if (type === 'plugin:subagent-archive/named') return { ...state, names }
    const others = state.archived.filter(id => id !== childId)
    return { ...state, names, archived: type === 'plugin:subagent-archive/archived' ? [...others, childId] : others }
  },
  wire: { viewSchema, view: ({ archived, names }: SubagentArchiveState) => ({ archived, names }) },
} satisfies ProjectionDefinition<'subagentCatalogPresentation', SubagentArchiveState>
