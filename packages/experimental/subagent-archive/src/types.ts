/** Records, requests, and Remote failures of subagent archiving, shared by the Host and the browser. */
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type {} from '@deepseek-ai/dsh-typert-protocol'

/** One subagent, addressed through the Session whose catalog holds it. */
export interface SubagentArchiveRequest {
  readonly parentSessionId: SessionId
  readonly childSessionId: SessionId
}

declare module '@deepseek-ai/dsh-session/types' {
  interface PluginRecordMap {
    /** A subagent of the Session carrying the record left its listings. */
    'plugin:subagent-archive/archived': { readonly childId: SessionId }
    /** An archived subagent returned, under `name` when a sibling had taken its previous one. */
    'plugin:subagent-archive/restored': { readonly childId: SessionId; readonly name?: string }
    /** A new subagent is shown under `name`, which an archived sibling holds in the stored catalog. */
    'plugin:subagent-archive/named': { readonly childId: SessionId; readonly name: string }
  }
}

declare module '@deepseek-ai/dsh-typert-protocol' {
  interface RemoteErrorDetailsMap {
    /** The Session's catalog holds no such subagent. */
    'subagentArchive/not-found': { readonly childSessionId: SessionId }
    /** The subagent, or one it created, is still active. */
    'subagentArchive/active': { readonly childSessionId: SessionId }
  }
}
