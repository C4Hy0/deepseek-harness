/** Limits derived from free memory. */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { limitsFor, MemoryBudget } from '../src/memory.ts'

const MIB = 1024 * 1024
afterEach(() => { vi.restoreAllMocks() })

describe('limitsFor', () => {
  it.each([
    ['no memory', 0, 2, 1, 4],
    ['a small container', 512, 16, 2, 8],
    ['a laptop', 1536, 48, 6, 24],
    ['a large server', 65_536, 64, 8, 48],
  ])('leaves most of the memory to other work on %s', (_case, available, decode, inline, cache) => {
    expect(limitsFor(available * MIB)).toEqual({ decodeBytes: decode * MIB, inlineBytes: inline * MIB, cacheBytes: cache * MIB })
  })
})

describe('MemoryBudget', () => {
  it('measures again after a moment, and tells when background work has to wait', () => {
    let now = 1000
    vi.spyOn(performance, 'now').mockImplementation(() => now)
    const measure = vi.fn(() => 1024 * MIB)
    const budget = new MemoryBudget(measure)
    expect([budget.limits(), budget.hasRoom]).toEqual([limitsFor(1024 * MIB), true])
    expect(measure).toHaveBeenCalledOnce()
    measure.mockReturnValue(100 * MIB)
    expect(budget.hasRoom).toBe(true)
    now += 1000
    expect([budget.limits(), budget.hasRoom]).toEqual([limitsFor(100 * MIB), false])
  })

  it('takes the smaller of what the system and the heap have left', () => {
    vi.spyOn(process, 'availableMemory').mockReturnValue(64 * MIB)
    expect(new MemoryBudget().limits()).toEqual(limitsFor(64 * MIB))
    vi.spyOn(process, 'availableMemory').mockReturnValue(2 ** 50)
    expect(new MemoryBudget().limits().decodeBytes).toBeLessThanOrEqual(64 * MIB)
  })
})
