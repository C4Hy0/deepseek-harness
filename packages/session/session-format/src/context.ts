import type {
  SessionFormatEvent,
  SessionFormatEventRun,
  SessionFormatMigrationContext,
} from './types.ts'

/** Migration output context that expands compact runs into retained events. */
export class SessionFormatEventCollector implements SessionFormatMigrationContext {
  /** @param values - receives the events in source order. */
  constructor(readonly values: SessionFormatEvent[] = []) {}

  /**
   * Retain one settled event.
   * @param event - settled event emitted by the upstream stage.
   */
  emitEvent(event: SessionFormatEvent): void {
    this.values.push(event)
  }

  /**
   * Expand one compact run directly into retained events.
   * @param run - compact event run emitted by the upstream stage.
   */
  emitRun(run: SessionFormatEventRun): void {
    for (const event of run.expand()) this.values.push(event)
  }
}
