/** Browser plugin: archive controls on subagent rows and the Session panel's list of archived subagents. */
import type { Context } from '@deepseek-ai/cordis'
import remote from '@deepseek-ai/dsh-subagent-archive/remote'
import { mountSubagentArchive } from './mount.ts'

export { inject } from './mount.ts'
export type {} from './locales.ts'
export type {} from '../types.ts'

/**
 * Mount the `subagentArchive` Remote and its controls for this plugin's lifetime.
 * @param ctx - Client root.
 * @returns the disposer that withdraws the controls, then the Remote.
 */
export async function apply(ctx: Context): Promise<() => Promise<void>> {
  return await mountSubagentArchive(ctx, remote)
}
