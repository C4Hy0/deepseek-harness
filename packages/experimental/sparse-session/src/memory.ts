/**
 * Decides from the memory that is free now how much log text may be held.
 * @module @deepseek-ai/dsh-sparse-session/memory
 */

import { getHeapStatistics } from 'node:v8'
import type { SessionLogMemory } from '@deepseek-ai/dsh-session-persistence'

const MEBIBYTE = 1024 * 1024
/** Milliseconds for which one measurement is used. */
const MEASUREMENT_MS = 250
/** Below this much free memory, work that nobody waits for has to wait. */
const BACKGROUND_FLOOR = 256 * MEBIBYTE

/** Shares of the free memory. Decoded events take three to four times their text; pages count with their parsed events. */
const SHARES = {
  decodeBytes: { part: 32, least: 2 * MEBIBYTE, most: 64 * MEBIBYTE },
  inlineBytes: { part: 256, least: MEBIBYTE, most: 8 * MEBIBYTE },
  cacheBytes: { part: 64, least: 4 * MEBIBYTE, most: 48 * MEBIBYTE },
} as const

/**
 * Derive the limits from free memory.
 * @param available - bytes the process can still allocate.
 * @returns the limits, which leave most of the memory to everything else the process does.
 */
export function limitsFor(available: number): SessionLogMemory {
  const share = ({ part, least, most }: typeof SHARES[keyof typeof SHARES]): number =>
    Math.min(most, Math.max(least, Math.floor(available / part)))
  return { decodeBytes: share(SHARES.decodeBytes), inlineBytes: share(SHARES.inlineBytes), cacheBytes: share(SHARES.cacheBytes) }
}

/** Measures free memory: what the system or the container of the process has left, and what the JavaScript heap may still grow by. */
export class MemoryBudget {
  private measured = { at: -Infinity, available: 0, limits: limitsFor(0) }

  /** @param measure - returns the bytes the process can still allocate; replaced by tests. */
  constructor(private readonly measure: () => number = availableMemory) {}

  /**
   * Read the limits.
   * @returns the limits for the memory that is free now.
   */
  limits(): SessionLogMemory { return this.current().limits }

  /** Whether there is room for work that nobody waits for. */
  get hasRoom(): boolean { return this.current().available >= BACKGROUND_FLOOR }

  private current(): { readonly available: number; readonly limits: SessionLogMemory } {
    const now = performance.now()
    if (now - this.measured.at >= MEASUREMENT_MS) {
      const available = this.measure()
      this.measured = { at: now, available, limits: limitsFor(available) }
    }
    return this.measured
  }
}

function availableMemory(): number {
  const { heap_size_limit: limit, used_heap_size: used } = getHeapStatistics()
  // The system value covers swap-free memory and the limit of the control group, if there is one.
  return Math.max(0, Math.min(process.availableMemory(), limit - used))
}
