/**
 * Reads a log event by event and decides what its reduced form keeps,
 * together with the states that can no longer be folded from it.
 * @module @deepseek-ai/dsh-sparse-session/analysis
 */

import { isDeepStrictEqual } from 'node:util'
import { SessionLogOffset } from '@deepseek-ai/dsh-session'
import type { SessionEvent, SessionHeader, SessionLogReduction } from '@deepseek-ai/dsh-session'
import type { SessionDataService, SessionStateFold, SessionStateSnapshot } from '@deepseek-ai/dsh-session-data'
import type { AnalyzedSessionLog, SessionLogAnalysis, SessionLogPlan } from '@deepseek-ai/dsh-session-persistence'
import { HistoryCutFinder, reduceEvent } from './reduce.ts'

/**
 * Start reading one log.
 * @param service - supplies the registered states.
 * @param header - header of the log.
 * @param inheritedEventCount - number of leading events inherited from the fork parent.
 * @param base - copy to continue; omitted to start at seq 0.
 * @returns the analysis, or undefined when a registered state has no usable value in `base`.
 */
export function analyzeLog(
  service: SessionDataService, header: SessionHeader, inheritedEventCount: SessionLogOffset, base?: AnalyzedSessionLog,
): SessionLogAnalysis | undefined {
  const states = service.createStateFold(header, inheritedEventCount, undefined, base?.reduction.states)
  if (base === undefined) return new LogAnalysis(service, header, inheritedEventCount, states)
  // A state folds from the events of the copy that follow its value, but not from events without content.
  const lacksState = Object.values(states.snapshot().meta)
    .some(({ stateVersion, seq, error }) => stateVersion !== undefined && !error && seq < base.reduction.historyStart - 1)
  return lacksState ? undefined : new LogAnalysis(service, header, inheritedEventCount, states, base)
}

class LogAnalysis implements SessionLogAnalysis {
  private readonly finder = new HistoryCutFinder()
  private isStarted = false

  constructor(
    private readonly service: SessionDataService, private readonly header: SessionHeader,
    private readonly inheritedEventCount: SessionLogOffset, private readonly states: SessionStateFold,
    private readonly base?: AnalyzedSessionLog,
  ) {}

  add(event: SessionEvent): void {
    this.start()
    this.finder.add(event)
    this.states.apply(event)
  }

  finish(events: readonly SessionEvent[]): SessionLogPlan {
    this.start()
    const { service, header, inheritedEventCount, base } = this
    const cut = this.finder.finish(events)
    const complete = this.states.snapshot()
    const { historyStart } = cut
    const kept = historyStart === 0 ? base?.reduction.states ?? {} : {}
    return {
      historyStart,
      surface: cut.surface,
      reduce: event => reduceEvent(event, cut),
      describe: () => {
        const unversioned = unversionedStates(complete)
          // A state that did not fold from the events of the copy has no value here to compare with.
          .filter(key => base === undefined || base.reduction.historyStart === 0 || base.reduction.foldableStates.includes(key))
        const replayed = service.createStateFold(header, inheritedEventCount, unversioned)
        let count = 0
        return {
          add: (event) => {
            count += 1
            replayed.apply(event)
          },
          // Without reduced events every state folds from the log as it is.
          finish: () => ({
            ...carryStates(historyStart, complete, kept),
            foldableStates: count === 0 ? unversioned
              : unversioned.filter(key => isDeepStrictEqual(replayed.snapshot().states[key], complete.states[key])),
          }),
        }
      },
    }
  }

  /** Repeat the events of the copy for what it does not store: the surface, and states without a version. */
  private start(): void {
    if (this.isStarted) return
    this.isStarted = true
    for (const event of this.base?.events ?? []) {
      this.finder.add(event)
      this.states.apply(event)
    }
  }
}

/** Keys of the states in a snapshot that cannot be stored, because their definition names no version. */
function unversionedStates({ meta }: SessionStateSnapshot): string[] {
  return Object.entries(meta).filter(([, { stateVersion, error }]) => stateVersion === undefined && !error).map(([key]) => key)
}

/** Collect the versioned states that stay valid for a log whose complete events start at `historyStart`. */
function carryStates(
  historyStart: SessionLogOffset, { states, meta }: SessionStateSnapshot, kept: SessionLogReduction['states'],
): Pick<SessionLogReduction, 'historyStart' | 'states'> {
  // States registered only while an Agent runs stay usable, because later events fold into them.
  const carried: Record<string, SessionLogReduction['states'][string]> = { ...kept }
  for (const [key, { seq, stateVersion, error }] of Object.entries(meta)) {
    if (error || stateVersion === undefined || seq < historyStart - 1) continue
    carried[key] = { ver: stateVersion, seq, val: states[key] }
  }
  return { historyStart, states: carried }
}
