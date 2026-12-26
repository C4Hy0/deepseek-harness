/**
 * Divides long synchronous work into short periods.
 * @module dsh-session-persistence-jsonl/pace
 */

import { scheduler, setTimeout as sleep } from 'node:timers/promises'

/** Milliseconds of work between two chances for other work to run. */
const FOREGROUND_MS = 25
const BACKGROUND_MS = 8
/** Rest after background work, as a multiple of the work. */
const BACKGROUND_REST = 1.5

/** Decides when work has to pause, and for how long. */
export class Pace {
  private started = performance.now()

  /**
   * @param isBackground - tells whether nobody waits for the work; may change while it runs.
   * @param signal - ends the work at its next pause.
   */
  constructor(private readonly isBackground: () => boolean = () => false, private readonly signal?: AbortSignal) {}

  /** Whether the caller should await {@link rest} now. */
  get isDue(): boolean {
    return performance.now() - this.started >= (this.isBackground() ? BACKGROUND_MS : FOREGROUND_MS)
  }

  /** Throw when the work was cancelled. */
  check(): void { this.signal?.throwIfAborted() }

  /**
   * Let other work run.
   * @returns resolution when the work may go on; rejects once it was cancelled.
   */
  async rest(): Promise<void> {
    this.signal?.throwIfAborted()
    if (this.isBackground()) await sleep((performance.now() - this.started) * BACKGROUND_REST)
    else await scheduler.yield()
    this.signal?.throwIfAborted()
    this.started = performance.now()
  }

  /**
   * Run work that is divided into steps.
   * @param steps - the work.
   * @returns the result of the last step.
   */
  async run<Result>(steps: Generator<void, Result, void>): Promise<Result> {
    for (let step = steps.next(); ; step = steps.next()) {
      if (step.done === true) return step.value
      if (this.isDue) await this.rest()
    }
  }
}
