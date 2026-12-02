import { describe, expect, it } from '@effect/vitest'

import { availableParallelism } from 'node:os'

import { checkThreadBudget, threadBudget, threadBudgetEnvironment } from './thread-budget'

describe('threadBudget', () => {
  it('splits the cores evenly between the Runner’s slots', () => {
    expect(threadBudget(24, 8)).toBe(3)
    expect(threadBudget(25, 8)).toBe(3)
  })

  it('never gives an attempt fewer than two threads', () => {
    expect(threadBudget(4, 8)).toBe(2)
    expect(threadBudget(1, 1)).toBe(2)
  })

  it('sets each thread pool variable to the budget', () => {
    expect(threadBudgetEnvironment(3)).toEqual({
      GOMAXPROCS: '3',
      RAYON_NUM_THREADS: '3',
      UV_THREADPOOL_SIZE: '3',
      VITEST_MAX_WORKERS: '3'
    })
  })

  it('sets no variable without a budget, so tools size their own pools', () => {
    expect(threadBudgetEnvironment(undefined)).toEqual({})
  })

  it('gives checks no budget unless the settings cap Verifications, then splits the cores by that cap', () => {
    expect(checkThreadBudget({ concurrency: 16, verificationConcurrency: 32 })).toBeUndefined()
    expect(checkThreadBudget({ concurrency: 16, verificationConcurrency: 16 })).toBeUndefined()
    expect(checkThreadBudget({ concurrency: 16, verificationConcurrency: 2 })).toBe(
      threadBudget(availableParallelism(), 2)
    )
  })
})
